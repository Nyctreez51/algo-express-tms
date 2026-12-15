// db.js — SQLite storage (Node's built-in node:sqlite), schema, seed data, queries.
// Money is stored as INTEGER cents everywhere. Dates are TEXT 'YYYY-MM-DD'.
// Every business table carries tenant_id so the app can one day serve many
// fleets (Tree's resale goal). Today exactly one tenant is seeded: 'algo'.

'use strict';

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'tms.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS companies (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  mc_number   TEXT,
  usdot_number TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     TEXT NOT NULL,
  email         TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('owner','editor','viewer','driver')),
  driver_id     INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, email)
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trucks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   TEXT NOT NULL,
  unit_number TEXT,
  year        INTEGER,
  make        TEXT,
  model       TEXT,
  vin         TEXT,
  type        TEXT NOT NULL DEFAULT 'tractor' CHECK (type IN ('tractor','trailer')),
  trailer_desc TEXT,
  status      TEXT NOT NULL DEFAULT 'active',
  notes       TEXT
);

CREATE TABLE IF NOT EXISTS drivers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   TEXT NOT NULL,
  name        TEXT NOT NULL,
  phone       TEXT,
  pay_pct     REAL NOT NULL DEFAULT 30,   -- percent of gross paid to driver
  pay_type    TEXT NOT NULL DEFAULT 'percent', -- 'percent' | 'per_mile'
  pay_rate    REAL,                        -- dollars per loaded mile when pay_type='per_mile'
  status      TEXT NOT NULL DEFAULT 'active',
  notes       TEXT
);

CREATE TABLE IF NOT EXISTS loads (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      TEXT NOT NULL,
  external_id    TEXT,                     -- id from Erica's sheet; upsert key
  date           TEXT NOT NULL,            -- YYYY-MM-DD
  origin         TEXT,
  destination    TEXT,
  loaded_miles   REAL NOT NULL DEFAULT 0,
  empty_miles    REAL NOT NULL DEFAULT 0,
  linehaul_cents INTEGER NOT NULL DEFAULT 0,
  fsc_cents      INTEGER NOT NULL DEFAULT 0,
  broker         TEXT,
  broker_contact_name  TEXT,               -- individual at the broker who gave us the load
  broker_contact_email TEXT,
  broker_contact_phone TEXT,
  driver_id      INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
  truck_id       INTEGER REFERENCES trucks(id) ON DELETE SET NULL,
  status         TEXT NOT NULL DEFAULT 'delivered',
  notes          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, external_id)
);

-- Book of Brokers (Tree, Nov 10 2026): one row per broker company +
-- individual contact. Carrier-packet references and broker outreach pull
-- from here. Loads saved with contact info upsert a row automatically
-- (see recordBrokerContact), so the book stays current on every upload.
CREATE TABLE IF NOT EXISTS brokers (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  company      TEXT NOT NULL,
  contact_name TEXT,
  email        TEXT,
  phone        TEXT,
  notes        TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Live trip tracking (driver phone GPS; Path 1: web-based, while page is open).
CREATE TABLE IF NOT EXISTS trips (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  TEXT NOT NULL,
  driver_id  INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  load_id    INTEGER REFERENCES loads(id) ON DELETE SET NULL,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at   TEXT,                       -- NULL = trip currently active
  start_lat  REAL, start_lon REAL,
  end_lat    REAL, end_lon REAL
);
CREATE TABLE IF NOT EXISTS positions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   TEXT NOT NULL,
  trip_id     INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  lat         REAL NOT NULL,
  lon         REAL NOT NULL,
  accuracy    REAL,                       -- meters, as reported by the phone
  speed       REAL,                       -- mph (converted from m/s at ingest)
  heading     REAL,                       -- degrees, as reported by the phone
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_trips_driver ON trips(tenant_id, driver_id, started_at);
CREATE INDEX IF NOT EXISTS idx_positions_trip ON positions(tenant_id, trip_id, recorded_at);

-- Motive snapshot positions — last-known position per vehicle. Fed by
-- snapshots (signed-in browser session today, Motive API when the key
-- lands). NOT live ELD tracking: every row carries its as-of time and the
-- fleet map labels it as a snapshot. lat/lon are NULL when only a place
-- name is known — those rows show in the list, with no map pin.
CREATE TABLE IF NOT EXISTS motive_positions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   TEXT NOT NULL,
  unit        TEXT NOT NULL,
  driver_name TEXT,
  place       TEXT,
  lat         REAL,
  lon         REAL,
  speed_mph   REAL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
  source      TEXT NOT NULL DEFAULT 'Motive snapshot',
  UNIQUE (tenant_id, unit)
);

CREATE TABLE IF NOT EXISTS expenses (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  external_id  TEXT,
  date         TEXT NOT NULL,              -- YYYY-MM-DD
  truck_id     INTEGER REFERENCES trucks(id) ON DELETE SET NULL,
  category     TEXT NOT NULL CHECK (category IN ('fuel','maintenance','insurance','tolls','other')),
  amount_cents INTEGER NOT NULL,
  notes        TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, external_id)
);

CREATE TABLE IF NOT EXISTS api_keys (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  TEXT NOT NULL,
  name       TEXT NOT NULL,
  key_hash   TEXT NOT NULL,                -- sha256 of the key; plaintext shown once
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS documents (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     TEXT NOT NULL,
  load_id       INTEGER NOT NULL REFERENCES loads(id) ON DELETE CASCADE,
  doc_type      TEXT NOT NULL CHECK (doc_type IN ('ratecon','pod')),
  original_name TEXT NOT NULL,              -- filename as uploaded, for display/download
  stored_path   TEXT NOT NULL,              -- absolute path on disk
  mime          TEXT NOT NULL,
  size_bytes    INTEGER NOT NULL,
  uploaded_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_documents_load ON documents(tenant_id, load_id);

-- driver escrow ledger: +withholding builds the balance, -deduction/-release draw it down
CREATE TABLE IF NOT EXISTS escrow_entries (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL,
  driver_id    INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  date         TEXT NOT NULL,              -- YYYY-MM-DD
  amount_cents INTEGER NOT NULL,           -- +withholding, -deduction/release
  entry_type   TEXT NOT NULL CHECK (entry_type IN ('withholding','deduction','release','adjustment')),
  notes        TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_escrow_driver ON escrow_entries(tenant_id, driver_id, date);

-- fuel discount feed (RXO daily price feed today; multi-source since
-- Nov 29 2026: the network column is the price source — RXO | PILOT | ...
-- — and brand is the chain on the sign, so Pilot/Flying J stops can join
-- the same table later with no schema change)
CREATE TABLE IF NOT EXISTS fuel_stops (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  TEXT NOT NULL,
  feed_date  TEXT NOT NULL,
  name       TEXT NOT NULL,
  location   TEXT,
  city       TEXT,
  state      TEXT,
  pump_price REAL NOT NULL,
  cust_price REAL NOT NULL,
  savings    REAL NOT NULL,
  lat        REAL NOT NULL,
  lon        REAL NOT NULL,
  network    TEXT NOT NULL DEFAULT 'RXO',
  brand      TEXT
);
CREATE INDEX IF NOT EXISTS idx_fuel_stops_geo ON fuel_stops(tenant_id, lat, lon);

CREATE INDEX IF NOT EXISTS idx_loads_tenant_date ON loads(tenant_id, date);
CREATE INDEX IF NOT EXISTS idx_loads_driver ON loads(tenant_id, driver_id);
CREATE INDEX IF NOT EXISTS idx_expenses_tenant_date ON expenses(tenant_id, date);
CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id);

-- Driver pay profiles (Settlements pay-basis fix, Nov 22 2026): the ONE
-- source of truth for how a driver is paid. Effective-dated so a rate
-- change never rewrites history — the pay engine (src/pay.js) picks, per
-- load, the profile in effect on that load's DELIVERY date. pay_type is
-- 'percent_gross' | 'percent_linehaul' | 'per_mile'. New drivers are
-- seeded at 25–30% (percent_gross or percent_linehaul) tiered by
-- experience (Tree, Nov 22 2026). drivers.pay_pct/pay_type/pay_rate stay
-- as a denormalized cache of the CURRENT profile for older screens.
CREATE TABLE IF NOT EXISTS driver_pay_profiles (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     TEXT NOT NULL,
  driver_id     INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  pay_type      TEXT NOT NULL CHECK (pay_type IN ('percent_gross','percent_linehaul','per_mile')),
  pay_pct       REAL,              -- percent drivers: 35, 25, 30, 86 ...
  pay_rate      REAL,              -- per-mile drivers: dollars per loaded mile
  fsc_rate      REAL NOT NULL DEFAULT 0.50,  -- fallback FSC $/loaded mi for the LH split
  effective_from TEXT NOT NULL,    -- YYYY-MM-DD, first delivery date this profile governs
  effective_to   TEXT,             -- NULL = current
  notes         TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pay_profiles_driver
  ON driver_pay_profiles(tenant_id, driver_id, effective_from);

-- Settlements (Nov 22 2026): a finalized settlement is FROZEN — its lines
-- and totals never recompute. Corrections land as adjustments in a later
-- week (settlement_adjustments). loads.settlement_id is the double-pay
-- lock: a stamped load is never picked up by another settlement run.
CREATE TABLE IF NOT EXISTS settlements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL, driver_id INTEGER NOT NULL REFERENCES drivers(id),
  week_start TEXT NOT NULL,              -- Friday of the pay week
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','finalized')),
  gross_cents INTEGER NOT NULL DEFAULT 0, pay_cents INTEGER NOT NULL DEFAULT 0,
  escrow_cents INTEGER NOT NULL DEFAULT 0, adjustments_cents INTEGER NOT NULL DEFAULT 0,
  net_cents INTEGER NOT NULL DEFAULT 0,
  finalized_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, driver_id, week_start)
);
CREATE TABLE IF NOT EXISTS settlement_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  settlement_id INTEGER NOT NULL REFERENCES settlements(id) ON DELETE CASCADE,
  load_id INTEGER NOT NULL REFERENCES loads(id),
  pay_type TEXT NOT NULL,                -- basis actually applied, copied from the profile
  loaded_miles REAL NOT NULL DEFAULT 0,
  gross_cents INTEGER NOT NULL, linehaul_cents INTEGER NOT NULL, fsc_cents INTEGER NOT NULL,
  pay_cents INTEGER NOT NULL,
  rolled_in INTEGER NOT NULL DEFAULT 0   -- 1 = delivered before this week, paid now
);
CREATE TABLE IF NOT EXISTS settlement_adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL, driver_id INTEGER NOT NULL REFERENCES drivers(id),
  week_start TEXT NOT NULL,              -- settlement week the adjustment lands in
  kind TEXT NOT NULL CHECK (kind IN ('advance','deduction','reimbursement','carryover')),
  amount_cents INTEGER NOT NULL,         -- signed: deductions/advances negative, reimbursements positive
  notes TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_settle_adj_driver
  ON settlement_adjustments(tenant_id, driver_id, week_start);

-- Factoring invoices (MorPro update, Nov 28 2026 — FACTORING-DESIGN.md):
-- one row per load, drafted automatically on delivery + POD, approved by
-- the owner, then tracked Submitted -> Purchased -> Funded against RTS.
-- This table is also the receivables record AR aging will read later.
CREATE TABLE IF NOT EXISTS factoring_invoices (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     TEXT NOT NULL,
  load_id       INTEGER NOT NULL REFERENCES loads(id) ON DELETE CASCADE,
  invoice_number TEXT NOT NULL,            -- = load number
  broker        TEXT,
  account       TEXT NOT NULL CHECK (account IN ('QAP','NONRECOURSE')),
  po_number     TEXT,
  amount_cents  INTEGER NOT NULL,          -- LH + FSC (+ detention/accessorial when captured)
  status        TEXT NOT NULL DEFAULT 'draft'
                CHECK (status IN ('draft','ready','submitted','purchased','funded','held','void')),
  payout_method TEXT,                      -- e.g. 'Standard ACH to PNC ••••6335' (Tree's standing choice)
  expected_fee_cents INTEGER,
  actual_fee_cents   INTEGER,
  funded_cents       INTEGER,
  hold_reason   TEXT,
  submitted_at  TEXT, purchased_at TEXT, funded_at TEXT,
  advanced      INTEGER NOT NULL DEFAULT 0, -- 1 = paid on settlement before funding
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, load_id)
);
CREATE INDEX IF NOT EXISTS idx_factinv_status ON factoring_invoices(tenant_id, status);

-- AI agents framework (MorPro update, Nov 28 2026 — AGENTS-DESIGN.md):
-- agents PROPOSE, Tree APPROVES. agent_actions is the approvals queue;
-- agent_shift_log is the append-only audit trail of every run, proposal,
-- decision and execution. No agent writes anywhere else directly.
CREATE TABLE IF NOT EXISTS agent_actions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   TEXT NOT NULL,
  agent       TEXT NOT NULL,        -- 'finance' | 'safety' | 'operations' | 'fuel_ifta' | 'loads'
  kind        TEXT NOT NULL,        -- 'invoice_draft' | 'settlement_draft' | 'log_annotation'
                                    -- | 'ratecon_entry' | 'pod_flag' | 'safety_task' | ...
  summary     TEXT NOT NULL,        -- one line, phone-readable
  payload     TEXT NOT NULL,        -- JSON: the exact change proposed (shown verbatim pre-approval)
  evidence    TEXT,                 -- JSON: links/ids the proposal rests on (load #, POD doc id, log id)
  status      TEXT NOT NULL DEFAULT 'proposed'
              CHECK (status IN ('proposed','approved','rejected','applied','failed')),
  decided_by  TEXT, decided_at TEXT,
  applied_at  TEXT, result TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_actions_status ON agent_actions(tenant_id, status, created_at);

CREATE TABLE IF NOT EXISTS agent_shift_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  TEXT NOT NULL,
  agent      TEXT NOT NULL,
  event      TEXT NOT NULL,         -- 'run_started' | 'proposed' | 'approved' | 'rejected' | 'applied' | 'error' | 'note'
  detail     TEXT,
  action_id  INTEGER REFERENCES agent_actions(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_log ON agent_shift_log(tenant_id, created_at);

-- Historical revenue aggregates (Tree, Dec 12 2026): documented gross for a
-- period that predates load-level TMS records. Deliberately NOT a load, so
-- it can never enter settlements, factoring, dispatch, load counts, miles,
-- per-mile math, or profit nets (its period costs are incomplete). Revenue
-- totals include a record only when the selected range fully covers its
-- period -- an aggregate is never allocated across weeks or months.
-- period_start/period_end are reporting boundaries; period_label is what
-- the source actually states when exact days are unknown.
CREATE TABLE IF NOT EXISTS historical_revenue (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id             TEXT NOT NULL,
  external_key          TEXT NOT NULL,
  driver_name           TEXT NOT NULL,
  truck_id              INTEGER REFERENCES trucks(id) ON DELETE SET NULL,
  truck_unit            TEXT,
  carrier               TEXT,
  period_label          TEXT NOT NULL,
  period_start          TEXT NOT NULL,
  period_end            TEXT NOT NULL,
  amount_cents          INTEGER NOT NULL,
  pay_pct               REAL,
  computed_pay_cents    INTEGER,
  source                TEXT,
  notes                 TEXT,
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at            TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, external_key)
);
CREATE INDEX IF NOT EXISTS idx_historical_revenue_period
  ON historical_revenue(tenant_id, period_start, period_end);
`;

db.exec(SCHEMA);

// ---- Seed: company, drivers, equipment (facts only — no financials) ----
const TENANT = 'algo';

function seed() {
  const hasCompany = db.prepare('SELECT 1 FROM companies WHERE tenant_id = ?').get(TENANT);
  if (hasCompany) return;

  db.prepare(
    'INSERT INTO companies (tenant_id, name, mc_number, usdot_number) VALUES (?,?,?,?)'
  ).run(TENANT, 'ALGO Express LLC', 'MC-1656363', '4266729');

  // Drivers — from Tree, Oct 2026. Phones unknown; pay default 30% of gross.
  const drivers = [
    'Trion Thomas',
    'Jason Clark',
    'Donte Murrill',
    'Shdermon Hammond',
    'Michael Parker',
  ];
  const insD = db.prepare(
    'INSERT INTO drivers (tenant_id, name, pay_pct, status) VALUES (?,?,30,?)'
  );
  for (const name of drivers) insD.run(TENANT, name, 'active');

  // Equipment — scheduled on the 10/18/2026 GEICO COI (verified VINs).
  // NOTE: the COI spells the trailer maker "FONTEIN"; correct spelling used here.
  const units = [
    // year, make, model, vin, type, primary?
    [2025, 'Freightliner', 'Cascadia', '3AKJHHDR7SSVS9058', 'tractor', 'Primary unit — 2025 Freightliner + 53\' Fontaine step deck'],
    [2020, 'International', 'LT625', '3HSDZAPR0LN869265', 'tractor', null],
    [2021, 'International', 'LT625', '3HSDZAPR5MN233135', 'tractor', null],
    [2020, 'International', 'LT625', '3HSDZAPR8LN121301', 'tractor', null],
    [2022, 'Freightliner', 'Cascadia', '3AKJHHDR7NSMY4904', 'tractor', null],
    [2022, 'International', 'MV607', '3HAEUMML4NL457972', 'tractor', null],
    [2021, 'International', 'LT625', '3HSDZAPR9MN104556', 'tractor', null],
    [2022, 'Peterbilt', '579', '1XPBD49X1ND813981', 'tractor', null],
    [2026, 'Fontaine', "53' step deck", '13N2532C3T1576257', 'trailer', 'Primary trailer — pairs with 2025 Cascadia'],
    [2014, 'Utility', '3000R reefer', '1UYVS253XEM057418', 'trailer', null],
  ];
  const insT = db.prepare(
    'INSERT INTO trucks (tenant_id, year, make, model, vin, type, notes, status) VALUES (?,?,?,?,?,?,?,?)'
  );
  for (const [year, make, model, vin, type, notes] of units) {
    insT.run(TENANT, year, make, model, vin, type, notes, 'active');
  }
}
seed();

// ---- one-time migrations for databases created before a schema change ----
// TMS display bands for safety scores (not Motive's own labels;
// Motive rates 85–95 GOOD for the fleet period).
function safetyGrade(score) {
  if (score >= 90) return 'Excellent';
  if (score >= 85) return 'Good';
  if (score >= 80) return 'Needs Improvement';
  return 'Priority Coaching';
}

function migrate() {
  db.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`);
  const cols = db.prepare(`PRAGMA table_info(drivers)`).all().map(c => c.name);
  if (!cols.includes('pay_type')) db.exec(`ALTER TABLE drivers ADD COLUMN pay_type TEXT NOT NULL DEFAULT 'percent'`);
  if (!cols.includes('pay_rate')) db.exec(`ALTER TABLE drivers ADD COLUMN pay_rate REAL`);
  // IFTA fuel fields on expenses (gallons + purchase state).
  const ecols = db.prepare(`PRAGMA table_info(expenses)`).all().map(c => c.name);
  if (!ecols.includes('gallons')) db.exec(`ALTER TABLE expenses ADD COLUMN gallons REAL`);
  if (!ecols.includes('fuel_state')) db.exec(`ALTER TABLE expenses ADD COLUMN fuel_state TEXT`);
  // Driver login visibility (Oct 25, 2026): last successful login + failed
  // tries per user, so the owner can see who has actually been logging in.
  // Failed logins are counts only — no passwords or attempt details stored.
  const ucols = db.prepare(`PRAGMA table_info(users)`).all().map(c => c.name);
  if (!ucols.includes('last_login_at')) db.exec(`ALTER TABLE users ADD COLUMN last_login_at TEXT`);
  if (!ucols.includes('failed_login_count')) db.exec(`ALTER TABLE users ADD COLUMN failed_login_count INTEGER NOT NULL DEFAULT 0`);
  if (!ucols.includes('last_failed_at')) db.exec(`ALTER TABLE users ADD COLUMN last_failed_at TEXT`);
  // Broker contact fields on loads (Book of Brokers, Nov 10 2026).
  const lcols = db.prepare(`PRAGMA table_info(loads)`).all().map(c => c.name);
  if (!lcols.includes('broker_contact_name')) db.exec(`ALTER TABLE loads ADD COLUMN broker_contact_name TEXT`);
  if (!lcols.includes('broker_contact_email')) db.exec(`ALTER TABLE loads ADD COLUMN broker_contact_email TEXT`);
  if (!lcols.includes('broker_contact_phone')) db.exec(`ALTER TABLE loads ADD COLUMN broker_contact_phone TEXT`);
  // Settlement fields on loads (pay-basis fix, Nov 22 2026): delivery_date
  // is the pay-week membership key (Fri–Thu by DELIVERY date, Tree Nov 20);
  // pay_override_cents is a flat-fee pay (e.g. a $150 TONU) that wins over
  // every computed basis; settlement_id is the double-pay lock, stamped
  // when a load is included in a FINALIZED settlement.
  if (!lcols.includes('delivery_date')) db.exec(`ALTER TABLE loads ADD COLUMN delivery_date TEXT`);
  if (!lcols.includes('pay_override_cents')) db.exec(`ALTER TABLE loads ADD COLUMN pay_override_cents INTEGER`);
  if (!lcols.includes('settlement_id')) db.exec(`ALTER TABLE loads ADD COLUMN settlement_id INTEGER`);
  // Detention/accessorial capture (factoring design, Nov 28 2026): billed
  // to the broker/factor on the invoice. Capture only in this phase — the
  // 60/40 driver split in the settlement engine is a separate, later
  // golden-test change and pay.js is NOT touched here.
  if (!lcols.includes('detention_cents')) db.exec(`ALTER TABLE loads ADD COLUMN detention_cents INTEGER`);
  if (!lcols.includes('accessorial_cents')) db.exec(`ALTER TABLE loads ADD COLUMN accessorial_cents INTEGER`);
  if (!lcols.includes('accessorial_notes')) db.exec(`ALTER TABLE loads ADD COLUMN accessorial_notes TEXT`);
  // Fuel stops multi-source (Nov 29 2026): network = price source (RXO
  // today; PILOT if priced Pilot data ever exists — see src/fuelplan.js),
  // brand = the chain on the sign (Pilot, Love's, TA, ...). Existing rows
  // are all RXO-feed rows, so the 'RXO' default is truthful for them.
  const fcols = db.prepare(`PRAGMA table_info(fuel_stops)`).all().map(c => c.name);
  if (fcols.length && !fcols.includes('network')) db.exec(`ALTER TABLE fuel_stops ADD COLUMN network TEXT NOT NULL DEFAULT 'RXO'`);
  if (fcols.length && !fcols.includes('brand')) db.exec(`ALTER TABLE fuel_stops ADD COLUMN brand TEXT`);
  const scols = db.prepare(`PRAGMA table_info(sessions)`).all().map(c => c.name);
  // NOTE: plain nullable column on purpose — SQLite's ALTER TABLE rejects
  // expression defaults like (datetime('now')) on some builds, which crashed
  // the live boot on the first deploy of this change. createSession always
  // writes created_at explicitly, so nullable is safe.
  if (!scols.includes('created_at')) db.exec(`ALTER TABLE sessions ADD COLUMN created_at TEXT`);
  // Owner-confirmed driver pay terms, Oct 18 2026. Runs once; never overwrites
  // values the owner later changes in the UI.
  const done = db.prepare(`SELECT v FROM meta WHERE k='payterms-2026-10-18'`).get();
  if (!done) {
    db.prepare(`UPDATE drivers SET pay_type='per_mile', pay_rate=0.65
      WHERE tenant_id=? AND name IN ('Donte Murrill','Shdermon Hammond')`).run(TENANT);
    db.prepare(`UPDATE drivers SET pay_pct=35 WHERE tenant_id=? AND name='Michael Parker'`).run(TENANT);
    db.prepare(`UPDATE drivers SET pay_pct=25 WHERE tenant_id=? AND name='Jason Clark'`).run(TENANT);
    db.prepare(`INSERT INTO meta (k,v) VALUES ('payterms-2026-10-18','1')`).run();
  }
  // Safety scores (Motive) — one row per driver per period.
  db.exec(`CREATE TABLE IF NOT EXISTS safety_scores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    score INTEGER NOT NULL,
    grade TEXT NOT NULL,
    focus TEXT,
    miles REAL,
    events_per_1k REAL,
    speeding_pct REAL,
    source TEXT NOT NULL DEFAULT 'Motive',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  // One-time seed: Motive safety scores, period Sep 21 – Oct 18, 2026.
  // Drivers without a TMS row are skipped — their scores attach once the
  // driver entry exists. Devin Jackson is deliberately excluded: he is not
  // on the TMS.
  const safetyDone = db.prepare(`SELECT v FROM meta WHERE k='safety-scores-2026-10-25'`).get();
  if (!safetyDone) {
    const seedScores = [
      // name, score, miles, events/1k, speeding %, focus
      ['Donte Murrill', 96, 11528.30, 3.0, 0.5,
       "Keep it up — lowest event rate on the fleet and lowest speeding. Watch following distance, the fleet's top score drag."],
      ['Shdermon Hammond', 91, 8049.86, 5.7, 1.0,
       "Smooth braking and following distance — the fleet's two biggest score drags."],
      ['Tyler Carter', 87, 643.74, 45.0, 7.5,
       'Speed control first — highest speeding rate on the fleet (7.5%). Bring the event rate down.'],
      ['Michael Parker', 83, 3780.42, 11.9, 1.8,
       'Full stops at stop signs (Millen, Waynesboro), smooth braking (Oxford), and safe parking (Marietta).'],
      ['Jason Clark', 80, 9431.79, 51.0, 3.8,
       'Following distance (Baton Rouge) and safe parking (Metairie, Grosse Tete). Highest event rate on the fleet — bring it down.'],
    ];
    const insS = db.prepare(`INSERT INTO safety_scores
      (tenant_id, driver_id, period_start, period_end, score, grade, focus, miles, events_per_1k, speeding_pct, source)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    for (const [name, score, miles, ev, spd, focus] of seedScores) {
      const drv = findDriverByName(name, TENANT);
      if (drv) insS.run(TENANT, drv.id, '2026-09-21', '2026-10-18', score, safetyGrade(score), focus, miles, ev, spd, 'Motive');
    }
    db.prepare(`INSERT INTO meta (k,v) VALUES ('safety-scores-2026-10-25','1')`).run();
  }
  // Pay profiles (Nov 22 2026): seed the recorded deals for any driver who
  // has none yet. Idempotent — a driver with profiles is never re-seeded,
  // so owner edits in the data are safe.
  seedPayProfiles(TENANT);
  seedHistoricalRevenue(TENANT);
}

// Eddie Miles, February-July 2026 (Tree, Dec 12 2026; aggregate also in the
// Oct 18 2026 reconciliation handoff): ALGO's first driver, truck AL2021
// leased to HILCO Liquid Transportation, 35% payroll. Computed pay is
// 35% of the aggregate, rounded half up in cents
// (13,756,170c x 35% = 4,814,659.5c -> 4,814,660c) -- a computed figure,
// NOT a settlement. No driver row is created: Eddie is historical, and a
// drivers row would surface him in dispatch/settlement screens. No escrow,
// FSC split, miles, or load dates are guessed. Exact start/end days were
// not stated (Oct 18 records note July 10 from Tree vs July 31 in an older
// backup), so the label stays February-July and the dates are only the
// reporting boundaries. Upsert on external_key: every boot is idempotent,
// and the truck link attaches whenever unit AL2021 exists.
function seedHistoricalRevenue(tenantId = TENANT) {
  if (tenantId !== TENANT) return;
  const amount = 13756170;
  const truck = findTruckByUnit('AL2021', tenantId);
  db.prepare(`INSERT INTO historical_revenue
      (tenant_id, external_key, driver_name, truck_id, truck_unit, carrier,
       period_label, period_start, period_end, amount_cents, pay_pct,
       computed_pay_cents, source, notes)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT (tenant_id, external_key) DO UPDATE SET
      driver_name=excluded.driver_name,
      truck_id=COALESCE(excluded.truck_id, historical_revenue.truck_id),
      truck_unit=excluded.truck_unit, carrier=excluded.carrier,
      period_label=excluded.period_label, period_start=excluded.period_start,
      period_end=excluded.period_end, amount_cents=excluded.amount_cents,
      pay_pct=excluded.pay_pct, computed_pay_cents=excluded.computed_pay_cents,
      source=excluded.source, notes=excluded.notes,
      updated_at=datetime('now')`)
    .run(tenantId, 'eddie-miles-2026-02-07-hilco-al2021', 'Eddie Miles',
      truck ? truck.id : null, 'AL2021', 'HILCO Liquid Transportation',
      'February-July 2026', '2026-02-01', '2026-07-31', amount, 35,
      Math.round(amount * 35 / 100),
      'Tree, Dec 12 2026; Oct 18 2026 reconciliation handoff',
      'Historical aggregate, not load-level records. AL2021 leased to HILCO Liquid Transportation. Computed driver pay at 35% of the aggregate; not a settlement. Exact start/end days not stated; no escrow, FSC split, miles, or period costs on file, so excluded from settlements, factoring, dispatch, load counts, per-mile figures, and profit nets.');
}

function listHistoricalRevenue(tenantId = TENANT) {
  return db.prepare(`SELECT * FROM historical_revenue
    WHERE tenant_id = ? ORDER BY period_start, id`).all(tenantId);
}

// Records a range may count: only aggregates the range FULLY covers.
// A partial overlap counts nothing, because allocating an aggregate
// across weeks/months would invent dates. truckId narrows to that unit
// (by link, or by unit spelling when the link has not attached yet).
function historicalRevenueForRange(from, to, { truckId = null } = {}, tenantId = TENANT) {
  let rows = listHistoricalRevenue(tenantId)
    .filter(r => r.period_start >= from && r.period_end <= to);
  if (truckId) {
    const truck = getTruck(truckId, tenantId);
    rows = rows.filter(r => r.truck_id === truckId
      || (truck && truck.unit_number && r.truck_unit === truck.unit_number));
  }
  return {
    rows,
    revenue: rows.reduce((n, r) => n + r.amount_cents, 0),
    computedPay: rows.reduce((n, r) => n + (r.computed_pay_cents || 0), 0),
  };
}

// Keep the drivers-row pay fields as a cache of the driver's CURRENT
// profile (the newest effective_from with no effective_to, else the
// latest). Older screens read the cache; the pay engine reads profiles.
function syncDriverPayCache(driverId, tenantId = TENANT) {
  const p = db.prepare(`SELECT * FROM driver_pay_profiles
    WHERE tenant_id = ? AND driver_id = ?
    ORDER BY (effective_to IS NULL) DESC, effective_from DESC, id DESC LIMIT 1`)
    .get(tenantId, driverId);
  if (!p) return;
  if (p.pay_type === 'per_mile') {
    db.prepare(`UPDATE drivers SET pay_type='per_mile', pay_rate=?, pay_pct=COALESCE(pay_pct, pay_pct)
      WHERE id=? AND tenant_id=?`).run(p.pay_rate, driverId, tenantId);
  } else {
    db.prepare(`UPDATE drivers SET pay_type='percent', pay_pct=?, pay_rate=NULL
      WHERE id=? AND tenant_id=?`).run(p.pay_pct, driverId, tenantId);
  }
}

// Seed pay profiles from the deals on record (Nov 22 2026). Dates are
// settlement-effective per Tree's directions; see the roadmap spec
// (settlements-pay-basis-fix-spec-2026-11-22.md §3.1) plus Tree's Nov 22
// updates: ALL drivers move to percentage going forward (new drivers
// 25–30% percent_gross/percent_linehaul by experience); per-mile survives
// only for Hammond (until his truck switch, date TBD — no future profile
// created yet) and, historically, for Donte Murrill, whose departure
// moved up to before Nov 29 2026 — his profile ends 2026-11-28.
// NOTE on Parker/Thompson: the gross basis starts 2026-11-12, not 11-13,
// because the Nov 20 settlement paid the two loads DELIVERED Nov 12
// (Trident 1172674, Quantam 10639) at 35% of gross — the golden test
// (§5.2 of the spec) requires the profile in effect on those delivery
// dates to be the gross basis.
function seedPayProfiles(tenantId = TENANT) {
  const seeds = [
    // name, [pay_type, pay_pct, pay_rate, effective_from, effective_to, notes]
    ['Michael Parker', [
      ['percent_linehaul', 35, null, '2026-01-01', '2026-11-11', 'Original terms: 35% of linehaul after the FSC carve-out'],
      ['percent_gross', 35, null, '2026-11-12', null, "Tree, Nov 19 2026: 'we struck a deal' — 35% of GROSS flat, no carve-out, effective the Nov 20, 2026 settlement (covers the Nov 12 roll-in loads paid in that settlement)"],
    ]],
    ['Jerimiah Thompson', [
      ['percent_linehaul', 35, null, '2026-01-01', '2026-11-11', 'Original terms: 35% of linehaul after the FSC carve-out'],
      ['percent_gross', 35, null, '2026-11-12', null, "Tree, Nov 19 2026: 'we struck a deal' — 35% of GROSS flat, no carve-out, effective the Nov 20, 2026 settlement (covers the Nov 12 roll-in load paid in that settlement)"],
    ]],
    ['Robert Davis Jr', [
      ['percent_linehaul', 30, null, '2026-11-01', '2026-11-20', 'Hire terms: 30% of linehaul after the 50c FSC carve-out'],
      ['percent_linehaul', 25, null, '2026-11-21', null, 'Tree, Nov 21 2026: rate cut to 25% of linehaul (experience tier). The paid Nov 20 week is NOT recomputed — the $293.00 difference is recovered via scheduled settlement deductions ($97.67 / $97.67 / $97.66 on the Nov 27, Dec 4, Dec 11 settlements)'],
    ]],
    ['Donte Murrill', [
      ['per_mile', null, 0.65, '2026-01-01', '2026-11-28', 'Solo $0.65/loaded mi. Departure moved up (Tree, Nov 22 2026): leaving before Nov 29, 2026 — profile ends Nov 28. Percentage terms to be set by Tree if he returns.'],
    ]],
    ['Shdermon Hammond', [
      ['per_mile', null, 0.65, '2026-01-01', null, '$0.65/loaded mi — the ONLY per-mile deal that survives (Tree, Nov 22 2026), and only until his truck switch (date TBD); his percentage profile (25% or 30%) is created when Tree picks it.'],
    ]],
    ['Tyler Carter', [
      ['per_mile', null, 0.60, '2026-01-01', null, 'Solo $0.60/loaded mi (inactive — leave of absence since Nov 13, 2026). Percentage terms to be set by Tree if he returns, per the Nov 22 all-percentage policy.'],
    ]],
    ['Anthony Abbott', [
      ['percent_gross', 86, null, '2026-01-01', null, 'Owner-operator agreement: 86% of gross (Amazon Relay only)'],
    ]],
  ];
  const ins = db.prepare(`INSERT INTO driver_pay_profiles
    (tenant_id, driver_id, pay_type, pay_pct, pay_rate, fsc_rate, effective_from, effective_to, notes)
    VALUES (?,?,?,?,?,0.50,?,?,?)`);
  const count = db.prepare(`SELECT COUNT(*) AS n FROM driver_pay_profiles
    WHERE tenant_id = ? AND driver_id = ?`);
  for (const [name, profiles] of seeds) {
    const drv = findDriverByName(name, tenantId);
    if (!drv) continue;                       // driver not in this database
    if (count.get(tenantId, drv.id).n > 0) continue;  // already seeded/edited
    for (const [payType, pct, rate, from, to, notes] of profiles) {
      ins.run(tenantId, drv.id, payType, pct, rate, from, to, notes);
    }
    syncDriverPayCache(drv.id, tenantId);
  }
}
migrate();

// ---- fuel discount feed ----
function fuelFeedInfo(tenantId = TENANT) {
  const total = db.prepare('SELECT COUNT(*) AS n FROM fuel_stops WHERE tenant_id = ?').get(tenantId).n;
  const latest = db.prepare(
    'SELECT feed_date FROM fuel_stops WHERE tenant_id = ? ORDER BY feed_date DESC LIMIT 1').get(tenantId);
  const src = db.prepare(`SELECT v FROM meta WHERE k = 'fuel_feed_source'`).get();
  // Latest feed per price network (RXO today; PILOT joins here if priced
  // Pilot data ever exists — no schema change needed).
  const networks = db.prepare(
    `SELECT s.network AS network, s.feed_date AS feed_date, COUNT(*) AS n FROM fuel_stops s
     WHERE s.tenant_id = ? AND s.feed_date = (
       SELECT MAX(feed_date) FROM fuel_stops WHERE tenant_id = s.tenant_id AND network = s.network)
     GROUP BY s.network, s.feed_date ORDER BY s.network`).all(tenantId);
  return {
    feed_date: latest ? latest.feed_date : null,
    count: total,
    source: src ? src.v : null,
    networks,
  };
}

// Replace ONE network's stops with a new feed set. Other networks' rows
// are untouched, so an RXO refresh can never wipe Pilot rows (or the
// reverse) once a second priced source exists.
function replaceFuelStops(stops, feedDate, source, tenantId = TENANT, network = 'RXO') {
  const net = String(network || 'RXO').toUpperCase();
  const del = db.prepare('DELETE FROM fuel_stops WHERE tenant_id = ? AND network = ?');
  const ins = db.prepare(`INSERT INTO fuel_stops
    (tenant_id, feed_date, name, location, city, state, pump_price, cust_price, savings, lat, lon, network, brand)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  db.exec('BEGIN');
  try {
    del.run(tenantId, net);
    for (const s of stops) {
      ins.run(tenantId, feedDate, s.name, s.location || null, s.city || null, s.state || null,
        s.pump, s.price, s.savings, s.lat, s.lon,
        String(s.network || net).toUpperCase(), s.brand || null);
    }
    db.prepare(`INSERT INTO meta (k,v) VALUES ('fuel_feed_source',?)
      ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run(source || '');
    db.prepare(`INSERT INTO meta (k,v) VALUES (?,?)
      ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run('fuel_feed_source_' + net, source || '');
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return stops.length;
}

// Every priced stop in the current feeds (all networks) — the route-plan
// corridor math in src/fuelplan.js works over this set.
function listFuelStops(tenantId = TENANT) {
  return db.prepare(
    `SELECT name, location, city, state, pump_price, cust_price, savings, lat, lon, network, brand, feed_date
     FROM fuel_stops WHERE tenant_id = ?`).all(tenantId);
}

function findLoadByExternalId(externalId, tenantId = TENANT) {
  return db.prepare('SELECT * FROM loads WHERE tenant_id = ? AND external_id = ?')
    .get(tenantId, externalId);
}

// Recorded fuel purchases (expenses, category 'fuel') newest first, with
// the truck label joined. This is ALGO's own running purchase record —
// the record that reconciles against Pilot's later rebate/credit (Pilot
// account 908241 has issued no discounts yet; see src/fuelplan.js).
function listFuelPurchases(tenantId = TENANT, limit = 200) {
  return db.prepare(`SELECT e.*,
      COALESCE(t.unit_number, t.year || ' ' || t.make || ' ' || t.model) AS truck_label
    FROM expenses e LEFT JOIN trucks t ON t.id = e.truck_id
    WHERE e.tenant_id = ? AND e.category = 'fuel'
    ORDER BY e.date DESC, e.id DESC LIMIT ?`).all(tenantId, limit);
}

// One-time seed from the bundled RXO feed snapshot (data/rxo-seed.json) so the
// feature works before the first manual upload. Skips when stops already exist.
function seedFuelStops() {
  const n = db.prepare('SELECT COUNT(*) AS n FROM fuel_stops WHERE tenant_id = ?').get(TENANT).n;
  if (n > 0) return;
  try {
    const seedPath = path.join(__dirname, '..', 'data', 'rxo-seed.json');
    const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    if (seed && Array.isArray(seed.stops) && seed.stops.length) {
      replaceFuelStops(seed.stops, seed.feed_date, seed.source || 'seed');
      console.log(`[fuel] seeded ${seed.stops.length} stops from ${seed.feed_date}`);
    }
  } catch (e) { console.log('[fuel] seed skipped: ' + e.message); }
}
seedFuelStops();

// Light list of delivered loads for lane-history analysis.
// Pass a driverId to scope the history to one driver's own loads.
function deliveredLoadsLite(tenantId = TENANT, driverId = null) {
  if (driverId) {
    return db.prepare(
      `SELECT origin, destination, loaded_miles, linehaul_cents, fsc_cents, date
       FROM loads WHERE tenant_id = ? AND driver_id = ? AND status = 'delivered'`).all(tenantId, driverId);
  }
  return db.prepare(
    `SELECT origin, destination, loaded_miles, linehaul_cents, fsc_cents, date
     FROM loads WHERE tenant_id = ? AND status = 'delivered'`).all(tenantId);
}

function haversineMi(lat1, lon1, lat2, lon2) {
  const R = 3958.8, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Best-value stops near a point. Score = customer price + $0.004/gal per mile
// of distance (detour cost on a ~150-gal fill), so a slightly pricier stop
// next door can beat a cheaper one 40 miles away.
function nearestFuelStops(lat, lon, radiusMi = 60, limit = 5, tenantId = TENANT) {
  const dLat = radiusMi / 69.0, dLon = radiusMi / 53.0; // generous bbox; haversine filters exactly
  const rows = db.prepare(
    `SELECT name, location, city, state, pump_price, cust_price, savings, lat, lon, network, brand
     FROM fuel_stops WHERE tenant_id = ? AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?`)
    .all(tenantId, lat - dLat, lat + dLat, lon - dLon, lon + dLon);
  const scored = [];
  for (const r of rows) {
    const dist = haversineMi(lat, lon, r.lat, r.lon);
    if (dist > radiusMi) continue;
    scored.push({ ...r, distance_mi: Math.round(dist * 10) / 10, score: r.cust_price + 0.004 * dist });
  }
  scored.sort((a, b) => a.score - b.score);
  return scored.slice(0, limit);
}

// ---- meta key/value (settings: kill switches, US prime rate, ...) ----
function getMeta(k) {
  const r = db.prepare('SELECT v FROM meta WHERE k = ?').get(k);
  return r ? r.v : null;
}
function setMeta(k, v) {
  db.prepare(`INSERT INTO meta (k, v) VALUES (?, ?)
    ON CONFLICT(k) DO UPDATE SET v = excluded.v`).run(k, v == null ? null : String(v));
}

// ---- Query helpers ----
function userCount(tenantId = TENANT) {
  return db.prepare('SELECT COUNT(*) AS c FROM users WHERE tenant_id = ?').get(tenantId).c;
}

function findUserByEmail(tenantId, email) {
  return db.prepare('SELECT * FROM users WHERE tenant_id = ? AND email = ? COLLATE NOCASE')
    .get(tenantId, email);
}

function findUserById(id) {
  return db.prepare(
    `SELECT u.*, d.name AS driver_name FROM users u
     LEFT JOIN drivers d ON d.id = u.driver_id WHERE u.id = ?`
  ).get(id);
}

function createUser({ tenantId = TENANT, email, passwordHash, role, driverId = null }) {
  const r = db.prepare(
    'INSERT INTO users (tenant_id, email, password_hash, role, driver_id) VALUES (?,?,?,?,?)'
  ).run(tenantId, email, passwordHash, role, driverId);
  return r.lastInsertRowid;
}

function listUsers(tenantId = TENANT) {
  return db.prepare(
    `SELECT u.id, u.email, u.role, u.active, u.created_at, d.name AS driver_name
     FROM users u LEFT JOIN drivers d ON d.id = u.driver_id
     WHERE u.tenant_id = ? ORDER BY u.created_at`
  ).all(tenantId);
}

function setUserActive(id, active) {
  db.prepare('UPDATE users SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
}

function newSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

function createSession(token, userId, days) {
  const exp = new Date(Date.now() + days * 864e5).toISOString();
  db.prepare(`INSERT INTO sessions (token, user_id, created_at, expires_at)
    VALUES (?,?,datetime('now'),?)`).run(token, userId, exp);
}

// Last successful login (resets the failed-tries count). Called on login.
function recordLogin(userId) {
  db.prepare(`UPDATE users SET last_login_at = datetime('now'), failed_login_count = 0
    WHERE id = ?`).run(userId);
}

// Failed-login count only — no password or attempt details are stored.
// No-ops for unknown emails (never reveals whether an email exists).
function recordFailedLogin(email, tenantId = TENANT) {
  db.prepare(`UPDATE users SET failed_login_count = failed_login_count + 1,
    last_failed_at = datetime('now') WHERE tenant_id = ? AND email = ?`)
    .run(tenantId, String(email || '').trim().toLowerCase());
}

function getSession(token) {
  db.prepare("DELETE FROM sessions WHERE expires_at < datetime('now')").run();
  const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!s) return null;
  return findUserById(s.user_id);
}

function deleteSession(token) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

function getCompany(tenantId = TENANT) {
  return db.prepare('SELECT * FROM companies WHERE tenant_id = ?').get(tenantId);
}

// ---- Trucks ----
function listTrucks(tenantId = TENANT) {
  return db.prepare('SELECT * FROM trucks WHERE tenant_id = ? ORDER BY type, year DESC').all(tenantId);
}
function getTruck(id, tenantId = TENANT) {
  return db.prepare('SELECT * FROM trucks WHERE id = ? AND tenant_id = ?').get(id, tenantId);
}
function saveTruck(t, tenantId = TENANT) {
  if (t.id) {
    db.prepare(`UPDATE trucks SET unit_number=?, year=?, make=?, model=?, vin=?,
      type=?, trailer_desc=?, status=?, notes=? WHERE id=? AND tenant_id=?`)
      .run(t.unit_number || null, t.year || null, t.make || null, t.model || null,
        t.vin || null, t.type || 'tractor', t.trailer_desc || null,
        t.status || 'active', t.notes || null, t.id, tenantId);
    return t.id;
  }
  const r = db.prepare(`INSERT INTO trucks
    (tenant_id, unit_number, year, make, model, vin, type, trailer_desc, status, notes)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(tenantId, t.unit_number || null, t.year || null, t.make || null, t.model || null,
      t.vin || null, t.type || 'tractor', t.trailer_desc || null,
      t.status || 'active', t.notes || null);
  return r.lastInsertRowid;
}
function findTruckByUnit(unitNumber, tenantId = TENANT) {
  return db.prepare('SELECT * FROM trucks WHERE tenant_id = ? AND unit_number = ?')
    .get(tenantId, unitNumber);
}
function deleteTruck(id, tenantId = TENANT) {
  // loads/expenses keep their history — their truck_id goes NULL (FK SET NULL).
  db.prepare('DELETE FROM trucks WHERE id = ? AND tenant_id = ?').run(id, tenantId);
}

// ---- Drivers ----
function listDrivers(tenantId = TENANT) {
  return db.prepare('SELECT * FROM drivers WHERE tenant_id = ? ORDER BY name').all(tenantId);
}
function getDriver(id, tenantId = TENANT) {
  return db.prepare('SELECT * FROM drivers WHERE id = ? AND tenant_id = ?').get(id, tenantId);
}
function findDriverByName(name, tenantId = TENANT) {
  return db.prepare('SELECT * FROM drivers WHERE tenant_id = ? AND name = ? COLLATE NOCASE')
    .get(tenantId, name);
}
function saveDriver(d, tenantId = TENANT) {
  const payType = d.pay_type === 'per_mile' ? 'per_mile' : 'percent';
  const payRate = payType === 'per_mile' ? (Number(d.pay_rate) || null) : null;
  if (d.id) {
    db.prepare(`UPDATE drivers SET name=?, phone=?, pay_pct=?, pay_type=?, pay_rate=?, status=?, notes=?
      WHERE id=? AND tenant_id=?`)
      .run(d.name, d.phone || null, d.pay_pct ?? 30, payType, payRate,
        d.status || 'active', d.notes || null, d.id, tenantId);
    return d.id;
  }
  const r = db.prepare(
    'INSERT INTO drivers (tenant_id, name, phone, pay_pct, pay_type, pay_rate, status, notes) VALUES (?,?,?,?,?,?,?,?)'
  ).run(tenantId, d.name, d.phone || null, d.pay_pct ?? 30, payType, payRate, d.status || 'active', d.notes || null);
  return r.lastInsertRowid;
}

function deleteDriver(id, tenantId = TENANT) {
  // History is preserved by the schema: loads.driver_id goes NULL (FK SET
  // NULL) while escrow entries, trips and safety scores cascade-delete with
  // the driver, and user accounts keep their row with driver_id NULL.
  db.prepare('DELETE FROM drivers WHERE id = ? AND tenant_id = ?').run(id, tenantId);
}

// ---- Driver safety scores (Motive) ----
function latestSafetyScore(driverId, tenantId = TENANT) {
  return db.prepare(`SELECT * FROM safety_scores
    WHERE tenant_id = ? AND driver_id = ? ORDER BY period_end DESC, id DESC LIMIT 1`)
    .get(tenantId, driverId) || null;
}
function saveSafetyScore(s, tenantId = TENANT) {
  const r = db.prepare(`INSERT INTO safety_scores
    (tenant_id, driver_id, period_start, period_end, score, grade, focus, miles, events_per_1k, speeding_pct, source)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(tenantId, s.driver_id, s.period_start, s.period_end, s.score, s.grade || safetyGrade(s.score),
      s.focus || null, s.miles || null, s.events_per_1k || null, s.speeding_pct || null, s.source || 'Motive');
  return r.lastInsertRowid;
}

// ---- Loads ----
function listLoads(tenantId = TENANT, { driverId = null, limit = 500 } = {}) {
  let sql = `SELECT l.*, d.name AS driver_name,
      COALESCE(t.unit_number, t.year || ' ' || t.make || ' ' || t.model) AS truck_label
    FROM loads l LEFT JOIN drivers d ON d.id = l.driver_id
    LEFT JOIN trucks t ON t.id = l.truck_id
    WHERE l.tenant_id = ?`;
  const params = [tenantId];
  if (driverId) { sql += ' AND l.driver_id = ?'; params.push(driverId); }
  sql += ' ORDER BY l.date DESC, l.id DESC LIMIT ?';
  params.push(limit);
  return db.prepare(sql).all(...params);
}
function getLoad(id, tenantId = TENANT) {
  return db.prepare('SELECT * FROM loads WHERE id = ? AND tenant_id = ?').get(id, tenantId);
}
function saveLoad(l, tenantId = TENANT) {
  // Broker contact fields: callers that don't know about them (web forms)
  // leave them undefined on updates — preserve what's already stored then,
  // so editing a load in the UI never wipes contact info the API recorded.
  // Same preserve-on-undefined rule for the settlement fields
  // (delivery_date / pay_override_cents / settlement_id): a caller that
  // doesn't pass them must never clear a delivery date or unlock a paid
  // load by accident. Pass an explicit null to clear one.
  let bcName = l.broker_contact_name, bcEmail = l.broker_contact_email, bcPhone = l.broker_contact_phone;
  let deliveryDate = l.delivery_date, payOverride = l.pay_override_cents, settlementId = l.settlement_id;
  // Detention/accessorial (factoring capture): same preserve-on-undefined
  // rule — a caller that doesn't pass them must never zero a billed charge.
  let detC = l.detention_cents, accC = l.accessorial_cents, accN = l.accessorial_notes;
  // Notes: same rule (Dec 15 2026). GET /api/v1/loads omits notes, so an
  // upsert reconstructed from it (e.g. a deadhead-only backfill) must not
  // wipe the dispatch/factoring markers stored there. Undefined = preserve
  // on update; an explicit null or '' still clears, as the web edit form
  // (which always submits its notes textarea) expects.
  let notes = l.notes;
  if (l.id && (bcName === undefined || bcEmail === undefined || bcPhone === undefined
    || deliveryDate === undefined || payOverride === undefined || settlementId === undefined
    || detC === undefined || accC === undefined || accN === undefined
    || notes === undefined)) {
    const ex = db.prepare(`SELECT broker_contact_name, broker_contact_email, broker_contact_phone,
        delivery_date, pay_override_cents, settlement_id,
        detention_cents, accessorial_cents, accessorial_notes, notes
        FROM loads WHERE id = ? AND tenant_id = ?`)
      .get(l.id, tenantId);
    if (ex) {
      if (bcName === undefined) bcName = ex.broker_contact_name;
      if (bcEmail === undefined) bcEmail = ex.broker_contact_email;
      if (bcPhone === undefined) bcPhone = ex.broker_contact_phone;
      if (deliveryDate === undefined) deliveryDate = ex.delivery_date;
      if (payOverride === undefined) payOverride = ex.pay_override_cents;
      if (settlementId === undefined) settlementId = ex.settlement_id;
      if (detC === undefined) detC = ex.detention_cents;
      if (accC === undefined) accC = ex.accessorial_cents;
      if (accN === undefined) accN = ex.accessorial_notes;
      if (notes === undefined) notes = ex.notes;
    }
  }
  let id;
  if (l.id) {
    db.prepare(`UPDATE loads SET date=?, origin=?, destination=?, loaded_miles=?, empty_miles=?,
      linehaul_cents=?, fsc_cents=?, broker=?, broker_contact_name=?, broker_contact_email=?,
      broker_contact_phone=?, driver_id=?, truck_id=?, status=?, notes=?,
      delivery_date=?, pay_override_cents=?, settlement_id=?,
      detention_cents=?, accessorial_cents=?, accessorial_notes=?
      WHERE id=? AND tenant_id=?`)
      .run(l.date, l.origin || null, l.destination || null, l.loaded_miles || 0,
        l.empty_miles || 0, l.linehaul_cents || 0, l.fsc_cents || 0, l.broker || null,
        bcName || null, bcEmail || null, bcPhone || null,
        l.driver_id || null, l.truck_id || null, l.status || 'delivered', notes || null,
        deliveryDate || null, payOverride != null ? payOverride : null,
        settlementId != null ? settlementId : null,
        detC != null ? detC : null, accC != null ? accC : null, accN || null,
        l.id, tenantId);
    id = l.id;
  } else {
    const r = db.prepare(`INSERT INTO loads
      (tenant_id, external_id, date, origin, destination, loaded_miles, empty_miles,
       linehaul_cents, fsc_cents, broker, broker_contact_name, broker_contact_email,
       broker_contact_phone, driver_id, truck_id, status, notes,
       delivery_date, pay_override_cents, settlement_id,
       detention_cents, accessorial_cents, accessorial_notes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(tenantId, l.external_id || null, l.date, l.origin || null, l.destination || null,
        l.loaded_miles || 0, l.empty_miles || 0, l.linehaul_cents || 0, l.fsc_cents || 0,
        l.broker || null, bcName || null, bcEmail || null, bcPhone || null,
        l.driver_id || null, l.truck_id || null,
        l.status || 'delivered', notes || null,
        deliveryDate || null, payOverride != null ? payOverride : null,
        settlementId != null ? settlementId : null,
        detC != null ? detC : null, accC != null ? accC : null, accN || null);
    id = r.lastInsertRowid;
  }
  // Book of Brokers auto-update: a load saved with an individual contact
  // keeps that contact's book entry current (new company, new person at a
  // known company, or fresher email/phone).
  recordBrokerContact({ broker: l.broker, broker_contact_name: bcName,
    broker_contact_email: bcEmail, broker_contact_phone: bcPhone }, tenantId);
  return id;
}
function upsertLoad(l, tenantId = TENANT) {
  if (l.external_id) {
    const ex = db.prepare('SELECT id FROM loads WHERE tenant_id = ? AND external_id = ?')
      .get(tenantId, l.external_id);
    if (ex) { l.id = ex.id; return { id: saveLoad(l, tenantId), updated: true }; }
  }
  return { id: saveLoad(l, tenantId), updated: false };
}
function deleteLoad(id, tenantId = TENANT) {
  db.prepare('DELETE FROM loads WHERE id = ? AND tenant_id = ?').run(id, tenantId);
}

// ---- Book of Brokers ----
// Company matching is deliberately forgiving (broker strings on loads vary:
// "Falcon Transportation" vs "Falcon Transportation LLC"): normalize case and
// punctuation, then match exact or one-side-prefix. Counts come from loads
// only — a contact's load count counts loads whose record names that person.
function normCompany(s) {
  return String(s || '').toLowerCase().replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
function sameCompany(a, b) {
  const x = normCompany(a), y = normCompany(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const shorter = x.length <= y.length ? x : y;
  const longer = x.length <= y.length ? y : x;
  return shorter.length >= 4 && longer.startsWith(shorter + ' ');
}
function listBrokers(tenantId = TENANT) {
  return db.prepare('SELECT * FROM brokers WHERE tenant_id = ? ORDER BY company, contact_name')
    .all(tenantId);
}
function findBroker(company, contactName, tenantId = TENANT) {
  return db.prepare(`SELECT * FROM brokers WHERE tenant_id = ?
    AND LOWER(company) = LOWER(?) AND LOWER(COALESCE(contact_name, '')) = LOWER(?)`)
    .get(tenantId, String(company || '').trim(), String(contactName || '').trim());
}
function upsertBroker(b, tenantId = TENANT) {
  const company = String(b.company || '').trim();
  if (!company) return null;
  const name = b.contact_name != null ? (String(b.contact_name).trim() || null) : null;
  const ex = findBroker(company, name, tenantId);
  if (ex) {
    // Merge: a later sighting fills gaps but never erases known details.
    db.prepare(`UPDATE brokers SET email = COALESCE(?, email), phone = COALESCE(?, phone),
      notes = COALESCE(?, notes) WHERE id = ? AND tenant_id = ?`)
      .run(b.email || null, b.phone || null, b.notes || null, ex.id, tenantId);
    return { id: ex.id, updated: true };
  }
  const r = db.prepare(`INSERT INTO brokers (tenant_id, company, contact_name, email, phone, notes)
    VALUES (?,?,?,?,?,?)`)
    .run(tenantId, company, name, b.email || null, b.phone || null, b.notes || null);
  return { id: r.lastInsertRowid, updated: false };
}
// Called from saveLoad: keep the book current whenever a load names the
// individual who gave us the load.
function recordBrokerContact(l, tenantId = TENANT) {
  const company = String(l.broker || '').trim();
  const name = String(l.broker_contact_name || '').trim();
  if (!company || !name) return;
  upsertBroker({ company, contact_name: name,
    email: l.broker_contact_email || null, phone: l.broker_contact_phone || null }, tenantId);
}
// The book as the Brokers page / API present it: every company from the
// brokers table plus every broker string on loads, with per-company load
// counts and per-contact counts (only where load records name the person).
function brokerBook(tenantId = TENANT) {
  const rows = listBrokers(tenantId);
  const loadRows = db.prepare(
    `SELECT broker, broker_contact_name, COUNT(*) AS n FROM loads
     WHERE tenant_id = ? AND broker IS NOT NULL AND TRIM(broker) <> ''
     GROUP BY broker, broker_contact_name`).all(tenantId);
  const companies = [];
  const groupFor = (display) => {
    let g = companies.find(c => sameCompany(c.company, display));
    if (!g) { g = { company: display, loads: 0, contacts: [] }; companies.push(g); }
    return g;
  };
  for (const r of rows) {
    const g = groupFor(r.company);
    if (r.contact_name && !g.contacts.some(c => c.contact_name
      && c.contact_name.toLowerCase() === r.contact_name.toLowerCase())) {
      g.contacts.push({ id: r.id, contact_name: r.contact_name, email: r.email,
        phone: r.phone, notes: r.notes, loads: 0, in_book: true });
    }
  }
  for (const lr of loadRows) {
    const g = groupFor(lr.broker);
    g.loads += lr.n;
    if (lr.broker_contact_name) {
      let c = g.contacts.find(x => x.contact_name
        && x.contact_name.toLowerCase() === lr.broker_contact_name.toLowerCase());
      if (!c) {
        c = { id: null, contact_name: lr.broker_contact_name, email: null, phone: null,
          notes: null, loads: 0, in_book: false };
        g.contacts.push(c);
      }
      c.loads += lr.n;
    }
  }
  for (const g of companies) {
    g.contacts.sort((a, b) => String(a.contact_name).localeCompare(String(b.contact_name)));
  }
  companies.sort((a, b) => a.company.localeCompare(b.company, 'en', { numeric: true }));
  return companies;
}

// ---- Expenses ----
function listExpenses(tenantId = TENANT, { limit = 500 } = {}) {
  return db.prepare(`SELECT e.*,
      COALESCE(t.unit_number, t.year || ' ' || t.make || ' ' || t.model) AS truck_label
    FROM expenses e LEFT JOIN trucks t ON t.id = e.truck_id
    WHERE e.tenant_id = ? ORDER BY e.date DESC, e.id DESC LIMIT ?`).all(tenantId, limit);
}
function getExpense(id, tenantId = TENANT) {
  return db.prepare('SELECT * FROM expenses WHERE id = ? AND tenant_id = ?').get(id, tenantId);
}
function saveExpense(e, tenantId = TENANT) {
  const gallons = e.gallons != null && Number.isFinite(Number(e.gallons)) ? Number(e.gallons) : null;
  const fuelState = e.fuel_state ? String(e.fuel_state).toUpperCase().slice(0, 2) : null;
  if (e.id) {
    db.prepare(`UPDATE expenses SET date=?, truck_id=?, category=?, amount_cents=?, notes=?,
      gallons=?, fuel_state=? WHERE id=? AND tenant_id=?`)
      .run(e.date, e.truck_id || null, e.category, e.amount_cents, e.notes || null,
        gallons, fuelState, e.id, tenantId);
    return e.id;
  }
  const r = db.prepare(`INSERT INTO expenses
    (tenant_id, external_id, date, truck_id, category, amount_cents, notes, gallons, fuel_state)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(tenantId, e.external_id || null, e.date, e.truck_id || null, e.category,
      e.amount_cents, e.notes || null, gallons, fuelState);
  return r.lastInsertRowid;
}

// ---------- live trip tracking ----------
function activeTrip(driverId, tenantId = TENANT) {
  return db.prepare(`SELECT t.*, d.name AS driver_name,
      (SELECT COUNT(*) FROM positions p WHERE p.trip_id = t.id AND p.tenant_id = t.tenant_id) AS fixes
    FROM trips t JOIN drivers d ON d.id = t.driver_id
    WHERE t.tenant_id = ? AND t.driver_id = ? AND t.ended_at IS NULL
    ORDER BY t.started_at DESC LIMIT 1`).get(tenantId, driverId);
}
function startTrip(driverId, loadId, tenantId = TENANT) {
  db.prepare(`UPDATE trips SET ended_at = datetime('now')
    WHERE tenant_id = ? AND driver_id = ? AND ended_at IS NULL`).run(tenantId, driverId);
  const r = db.prepare(`INSERT INTO trips (tenant_id, driver_id, load_id) VALUES (?,?,?)`)
    .run(tenantId, driverId, loadId || null);
  return r.lastInsertRowid;
}
function endTrip(driverId, tenantId = TENANT) {
  const t = activeTrip(driverId, tenantId);
  if (!t) return null;
  db.prepare(`UPDATE trips SET ended_at = datetime('now') WHERE id = ? AND tenant_id = ?`)
    .run(t.id, tenantId);
  return t.id;
}
// Link a load to the driver's active tracking trip. The load must belong
// to this driver — otherwise nothing changes.
function attachTripLoad(driverId, loadId, tenantId = TENANT) {
  const t = activeTrip(driverId, tenantId);
  if (!t) return null;
  const load = db.prepare(`SELECT id FROM loads WHERE id = ? AND tenant_id = ? AND driver_id = ?`)
    .get(loadId, tenantId, driverId);
  if (!load) return null;
  db.prepare(`UPDATE trips SET load_id = ? WHERE id = ? AND tenant_id = ?`).run(loadId, t.id, tenantId);
  return t.id;
}
// Miles driven on a trip from its GPS breadcrumbs. Segments implying
// impossible speed (>100 mph) are skipped as GPS glitches.
function tripMiles(tripId, tenantId = TENANT) {
  const pts = db.prepare(`SELECT lat, lon, recorded_at FROM positions
    WHERE trip_id = ? AND tenant_id = ? ORDER BY recorded_at, id`).all(tripId, tenantId);
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const d = haversineMi(a.lat, a.lon, b.lat, b.lon);
    const dtH = (new Date(b.recorded_at.replace(' ', 'T') + 'Z') - new Date(a.recorded_at.replace(' ', 'T') + 'Z')) / 3600000;
    if (dtH > 0 && d / dtH > 100) continue;
    if (dtH <= 0 && d > 0.5) continue;
    total += d;
  }
  return Math.round(total * 10) / 10;
}
function addPosition(driverId, pos, tenantId = TENANT) {
  const t = activeTrip(driverId, tenantId);
  if (!t) return null;
  const lat = Number(pos.lat), lon = Number(pos.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  db.prepare(`INSERT INTO positions
    (tenant_id, trip_id, lat, lon, accuracy, speed, heading) VALUES (?,?,?,?,?,?,?)`)
    .run(tenantId, t.id, lat, lon,
      pos.accuracy != null ? Number(pos.accuracy) : null,
      pos.speed != null ? Number(pos.speed) : null,
      pos.heading != null ? Number(pos.heading) : null);
  if (t.fixes === 0) {
    db.prepare(`UPDATE trips SET start_lat = ?, start_lon = ? WHERE id = ?`).run(lat, lon, t.id);
  }
  return t.id;
}
// Active trips with latest fix — for the owner's fleet map.
function fleetSnapshot(tenantId = TENANT) {
  const trips = db.prepare(
    `SELECT t.id AS trip_id, t.driver_id, d.name AS driver_name, t.load_id,
      l.origin, l.destination, t.started_at,
      p.lat, p.lon, p.speed, p.recorded_at,
      (SELECT COUNT(*) FROM positions WHERE trip_id = t.id) AS fixes
    FROM trips t
    JOIN drivers d ON d.id = t.driver_id
    LEFT JOIN loads l ON l.id = t.load_id
    LEFT JOIN positions p ON p.id = (
      SELECT id FROM positions WHERE trip_id = t.id AND tenant_id = t.tenant_id
      ORDER BY recorded_at DESC LIMIT 1)
    WHERE t.tenant_id = ? AND t.ended_at IS NULL
    ORDER BY d.name`).all(tenantId);
  return trips.map(t => ({ ...t, miles: t.fixes > 1 ? tripMiles(t.trip_id, tenantId) : 0 }));
}
// Motive snapshot positions — one row per vehicle, replaced on each snapshot.
function upsertMotivePosition(p, tenantId = TENANT) {
  const lat = p.lat != null && Number.isFinite(Number(p.lat)) ? Number(p.lat) : null;
  const lon = p.lon != null && Number.isFinite(Number(p.lon)) ? Number(p.lon) : null;
  // recorded_at is stored as UTC "YYYY-MM-DD HH:MM:SS" — the fleet map's
  // age display appends "Z" itself, so an ISO string with Z would break it.
  const m = String(p.recorded_at || '').match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/);
  const recordedAt = m ? `${m[1]} ${m[2]}` : new Date().toISOString().replace('T', ' ').slice(0, 19);
  const ex = db.prepare(`SELECT id FROM motive_positions WHERE tenant_id = ? AND unit = ?`).get(tenantId, p.unit);
  if (ex) {
    db.prepare(`UPDATE motive_positions SET driver_name = ?, place = ?, lat = ?, lon = ?,
      speed_mph = ?, recorded_at = ?, source = ? WHERE id = ?`)
      .run(p.driver_name || null, p.place || null, lat, lon,
        p.speed_mph != null ? Number(p.speed_mph) : null,
        recordedAt, p.source || 'Motive snapshot', ex.id);
    return ex.id;
  }
  return db.prepare(`INSERT INTO motive_positions
    (tenant_id, unit, driver_name, place, lat, lon, speed_mph, recorded_at, source)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(tenantId, p.unit, p.driver_name || null, p.place || null, lat, lon,
      p.speed_mph != null ? Number(p.speed_mph) : null,
      recordedAt, p.source || 'Motive snapshot').lastInsertRowid;
}
function listMotivePositions(tenantId = TENANT) {
  return db.prepare(`SELECT unit, driver_name, place, lat, lon, speed_mph, recorded_at, source
    FROM motive_positions WHERE tenant_id = ? ORDER BY unit`).all(tenantId);
}
function upsertExpense(e, tenantId = TENANT) {
  if (e.external_id) {
    const ex = db.prepare('SELECT id FROM expenses WHERE tenant_id = ? AND external_id = ?')
      .get(tenantId, e.external_id);
    if (ex) { e.id = ex.id; return { id: saveExpense(e, tenantId), updated: true }; }
  }
  return { id: saveExpense(e, tenantId), updated: false };
}
function deleteExpense(id, tenantId = TENANT) {
  db.prepare('DELETE FROM expenses WHERE id = ? AND tenant_id = ?').run(id, tenantId);
}

// ---- Driver escrow ledger ----
function createEscrowEntry(e, tenantId = TENANT) {
  const r = db.prepare(`INSERT INTO escrow_entries
    (tenant_id, driver_id, date, amount_cents, entry_type, notes)
    VALUES (?,?,?,?,?,?)`)
    .run(tenantId, e.driver_id, e.date, e.amount_cents, e.entry_type, e.notes || null);
  return r.lastInsertRowid;
}
function listEscrowEntries(driverId, tenantId = TENANT) {
  return db.prepare(`SELECT * FROM escrow_entries
    WHERE tenant_id = ? AND driver_id = ? ORDER BY date DESC, id DESC`).all(tenantId, driverId);
}
function escrowBalance(driverId, tenantId = TENANT) {
  const r = db.prepare(`SELECT COALESCE(SUM(amount_cents),0) AS bal FROM escrow_entries
    WHERE tenant_id = ? AND driver_id = ?`).get(tenantId, driverId);
  return r.bal;
}
function escrowWithheld(driverId, w0, w1, tenantId = TENANT) {
  const r = db.prepare(`SELECT COALESCE(SUM(amount_cents),0) AS amt FROM escrow_entries
    WHERE tenant_id = ? AND driver_id = ? AND date >= ? AND date <= ?
    AND entry_type = 'withholding'`).get(tenantId, driverId, w0, w1);
  return r.amt;
}

// ---- Documents (rate confirmations + PODs attached to loads) ----
function listDocumentsByLoad(loadId, tenantId = TENANT) {
  return db.prepare(`SELECT d.*, u.email AS uploaded_by_email
    FROM documents d LEFT JOIN users u ON u.id = d.uploaded_by
    WHERE d.load_id = ? AND d.tenant_id = ? ORDER BY d.uploaded_at`)
    .all(loadId, tenantId);
}
function getDocument(id, tenantId = TENANT) {
  return db.prepare('SELECT * FROM documents WHERE id = ? AND tenant_id = ?')
    .get(id, tenantId);
}
function createDocument(doc, tenantId = TENANT) {
  const r = db.prepare(`INSERT INTO documents
    (tenant_id, load_id, doc_type, original_name, stored_path, mime, size_bytes, uploaded_by)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(tenantId, doc.load_id, doc.doc_type, doc.original_name, doc.stored_path,
      doc.mime, doc.size_bytes, doc.uploaded_by || null);
  return r.lastInsertRowid;
}
function deleteDocument(id, tenantId = TENANT) {
  const d = getDocument(id, tenantId);
  if (d) db.prepare('DELETE FROM documents WHERE id = ? AND tenant_id = ?').run(id, tenantId);
  return d; // caller removes the file from disk
}

// ---- API keys ----
function createApiKey(tenantId, name) {
  const key = 'tms_' + crypto.randomBytes(24).toString('hex');
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  db.prepare('INSERT INTO api_keys (tenant_id, name, key_hash) VALUES (?,?,?)')
    .run(tenantId, name, hash);
  return key; // plaintext returned ONCE
}
function findTenantByApiKey(key) {
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  const row = db.prepare('SELECT tenant_id FROM api_keys WHERE key_hash = ?').get(hash);
  return row ? row.tenant_id : null;
}
function listApiKeys(tenantId = TENANT) {
  return db.prepare('SELECT id, name, created_at FROM api_keys WHERE tenant_id = ? ORDER BY id')
    .all(tenantId);
}
function deleteApiKey(id, tenantId = TENANT) {
  db.prepare('DELETE FROM api_keys WHERE id = ? AND tenant_id = ?').run(id, tenantId);
}

module.exports = {
  TENANT,
  db,
  userCount, findUserByEmail, findUserById, createUser, listUsers, setUserActive,
  newSessionToken, createSession, getSession, deleteSession,
  getCompany,
  listTrucks, getTruck, saveTruck, findTruckByUnit, deleteTruck,
  listDrivers, getDriver, findDriverByName, saveDriver, deleteDriver,
  listBrokers, findBroker, upsertBroker, recordBrokerContact, brokerBook,
  safetyGrade, latestSafetyScore, saveSafetyScore,
  listLoads, getLoad, saveLoad, upsertLoad, deleteLoad,
  listExpenses, getExpense, saveExpense, upsertExpense, deleteExpense,
  createEscrowEntry, listEscrowEntries, escrowBalance, escrowWithheld,
  seedPayProfiles, syncDriverPayCache,
  seedHistoricalRevenue, listHistoricalRevenue, historicalRevenueForRange,
  listDocumentsByLoad, getDocument, createDocument, deleteDocument,
  createApiKey, findTenantByApiKey, listApiKeys, deleteApiKey,
  activeTrip, startTrip, endTrip, addPosition, attachTripLoad, tripMiles, fleetSnapshot,
  recordLogin, recordFailedLogin,
  upsertMotivePosition, listMotivePositions,
  fuelFeedInfo, replaceFuelStops, nearestFuelStops, deliveredLoadsLite,
  listFuelStops, findLoadByExternalId, listFuelPurchases, haversineMi,
  getMeta, setMeta,
};
