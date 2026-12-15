// routes.js — all HTTP routes: pages, auth, and the JSON sync API.
// Money arrives from forms/API in DOLLARS and is stored as INTEGER cents.

'use strict';

const express = require('express');
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const db = require('./db');
const auth = require('./auth');
const AZ = require('./analyze');
const perf = require('./performance');
const pay = require('./pay');
const RC = require('./ratecon');
const FACT = require('./factoring');
const AG = require('./agents');
const v = require('./views');
const D = require('./dates');
const { fmtNum } = require('./dates');

const router = express.Router();

// ---------- document uploads (rate confirmations + PODs) ----------
// Files live on disk under UPLOAD_DIR. On Railway, add a Volume mounted at
// /data/uploads and set UPLOAD_DIR=/data/uploads so files survive redeploys.
// Local default is ./data/uploads (never committed to the repo).
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, '..', 'data', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED_DOCS = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
};
const ALLOWED_EXTS = ['.pdf', '.jpg', '.jpeg', '.png'];
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10MB per file

const docStorage = multer.diskStorage({
  destination(req, file, cb) {
    const dir = path.join(UPLOAD_DIR, 'load_' + req.params.id);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(req, file, cb) {
    const ext = ALLOWED_DOCS[file.mimetype] ||
      ALLOWED_EXTS.find(e => e === path.extname(file.originalname).toLowerCase()) || '.bin';
    cb(null, crypto.randomBytes(16).toString('hex') + ext);
  },
});

function docFileFilter(req, file, cb) {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ALLOWED_DOCS[file.mimetype] && ALLOWED_EXTS.includes(ext)) return cb(null, true);
  cb(new Error('Only PDF, JPG, and PNG files are allowed (max 10MB each).'));
}

const uploadDocs = multer({
  storage: docStorage,
  fileFilter: docFileFilter,
  limits: { fileSize: MAX_FILE_BYTES, files: 10 },
}).array('files', 10);

// Stream a stored file after auth + ownership checks (never a public directory).
function serveDocument(res, doc, { download = false } = {}) {
  if (!doc.stored_path || !fs.existsSync(doc.stored_path)) {
    return res.status(404).send('File missing on disk.');
  }
  const safeName = String(doc.original_name).replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'document';
  res.setHeader('Content-Type', doc.mime);
  res.setHeader('Content-Length', doc.size_bytes);
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${safeName}"`);
  fs.createReadStream(doc.stored_path).pipe(res);
}

// "$1,234.56" / 1234.56 / "" -> cents (integer)
function toCents(x) {
  if (x == null || x === '') return 0;
  const n = Number(String(x).replace(/[$,]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}
function toNum(x, fb = 0) {
  const n = Number(x);
  return Number.isFinite(n) ? n : fb;
}
const T = () => db.TENANT;
// Settlement-week input from a form/query: any real date snaps to its
// week's Friday, anything else falls back to the current week — so no
// route can address or create a bogus non-Friday settlement week.
const weekInput = (x) => D.normalizeWeekStart(x) || D.weekStartOf(D.todayStr());

// ---------- public ----------
router.get('/', (req, res) => {
  if (db.userCount() === 0) return res.redirect('/setup');
  if (!req.user) return res.redirect('/login');
  return res.redirect(req.user.role === 'driver' ? '/driver' : '/dashboard');
});

router.get('/setup', (req, res) => {
  if (db.userCount() > 0) return res.redirect('/login');
  res.send(v.setupPage());
});

router.post('/setup', express.urlencoded({ extended: false }), (req, res) => {
  if (db.userCount() > 0) return res.redirect('/login');
  const email = String(req.body.email || '').trim().toLowerCase();
  const pw = String(req.body.password || '');
  if (!email.includes('@') || pw.length < 8) {
    return res.status(400).send(v.setupPage());
  }
  const id = db.createUser({
    email, passwordHash: auth.hashPassword(pw), role: 'owner',
  });
  auth.startSession(res, db.findUserById(id));
  res.redirect('/dashboard');
});

router.get('/login', (req, res) => {
  if (req.user) return res.redirect('/');
  res.send(v.loginPage(req.query));
});

router.post('/login', express.urlencoded({ extended: false }), (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const u = db.findUserByEmail(T(), email);
  if (!u || !u.active || !auth.verifyPassword(String(req.body.password || ''), u.password_hash)) {
    db.recordFailedLogin(email, T());
    return res.status(401).send(v.loginPage({ err: 'Wrong email or password.' }));
  }
  db.recordLogin(u.id);
  auth.startSession(res, db.findUserById(u.id));
  res.redirect(u.role === 'driver' ? '/driver' : '/dashboard');
});

router.get('/logout', (req, res) => {
  auth.endSession(req, res);
  res.redirect('/login');
});

router.get('/api/v1/health', (req, res) => res.json({ ok: true }));

// ---------- JSON sync API (X-API-Key; NOT behind session login) ----------
function apiAuth(req, res, next) {
  const key = req.get('X-API-Key');
  const tenantId = key && db.findTenantByApiKey(key);
  if (!tenantId) return res.status(401).json({ ok: false, error: 'bad api key' });
  req.tenantId = tenantId;
  next();
}

function resolveDriverId(tenantId, ref) {
  if (!ref) return null;
  if (/^\d+$/.test(String(ref))) {
    const d = db.getDriver(Number(ref), tenantId);
    return d ? d.id : null;
  }
  const d = db.findDriverByName(String(ref).trim(), tenantId);
  return d ? d.id : null;
}
// Unit strings that mean a registered unit under a different spelling.
// '2020' is Donte Murrill's AL2020 from before the AL-prefix convention —
// every historical payload that says '2020' is a Donte/AL2020 load.
const TRUCK_UNIT_ALIASES = { '2020': 'AL2020' };
function normalizeUnit(ref) {
  const up = String(ref).trim().toUpperCase();
  return TRUCK_UNIT_ALIASES[up] || up;
}
function resolveTruckId(tenantId, ref) {
  if (ref == null || ref === '') return null;
  const s = String(ref).trim();
  if (/^\d+$/.test(s)) {
    const t = db.getTruck(Number(s), tenantId);
    if (t) return t.id;
    // Unit numbers are numeric too ('5107', '5105', ...). The old code
    // returned null here without trying the unit match, so every load
    // synced with a unit string landed truck-less (blank Truck Weeks).
    // Fall through to the unit-number lookup.
  }
  const unit = normalizeUnit(s);
  const t = db.findTruckByUnit(unit, tenantId) || db.findTruckByUnit(s, tenantId);
  if (t) return t.id;
  // No truck row carries this unit number yet (5105, 5103, AL2020, AL2021
  // were never registered), so the load used to land truck-less and the
  // unit never appeared on Truck Weeks at all. Register a minimal unit
  // row on first sight so the load attaches and the unit shows up; the
  // row can be enriched (year/make/VIN) or merged later in Trucks, and
  // /api/v1/trucks/upsert matched by unit_number updates this same row.
  // A failure here must never block the load itself — fall back to null.
  try {
    if (unit.length >= 2 && unit.length <= 32) {
      return db.saveTruck({
        unit_number: unit, type: 'tractor', status: 'active',
        notes: 'Auto-registered by the sync API: this unit was named on a '
          + 'load/expense before the truck was registered. Add year/make/VIN in Trucks.',
      }, tenantId);
    }
  } catch (e) { /* fall through — load still saves, truck-less */ }
  return null;
}

router.post('/api/v1/loads/upsert', apiAuth, express.json(), (req, res) => {
  const b = req.body || {};
  if (!b.date || !/^\d{4}-\d{2}-\d{2}$/.test(b.date)) {
    return res.status(400).json({ ok: false, error: 'date is required (YYYY-MM-DD)' });
  }
  const r = db.upsertLoad({
    external_id: b.external_id || null,
    date: b.date,
    origin: b.origin || null,
    destination: b.destination || null,
    loaded_miles: toNum(b.loaded_miles),
    empty_miles: toNum(b.empty_miles),
    linehaul_cents: toCents(b.linehaul),
    fsc_cents: toCents(b.fuel_surcharge),
    // Detention/accessorial capture (factoring): undefined = preserve.
    detention_cents: b.detention !== undefined && b.detention !== null ? toCents(b.detention) : undefined,
    accessorial_cents: b.accessorial !== undefined && b.accessorial !== null ? toCents(b.accessorial) : undefined,
    accessorial_notes: b.accessorial_notes !== undefined ? (b.accessorial_notes || null) : undefined,
    broker: b.broker || null,
    // Book of Brokers: undefined = leave stored contact info untouched.
    broker_contact_name: b.broker_contact_name !== undefined ? (b.broker_contact_name || null) : undefined,
    broker_contact_email: b.broker_contact_email !== undefined ? (b.broker_contact_email || null) : undefined,
    broker_contact_phone: b.broker_contact_phone !== undefined ? (b.broker_contact_phone || null) : undefined,
    driver_id: resolveDriverId(req.tenantId, b.driver ?? b.driver_id),
    truck_id: resolveTruckId(req.tenantId, b.truck ?? b.truck_id),
    status: b.status || 'delivered',
    // Notes omitted = preserve what's stored (GET /api/v1/loads does not
    // return notes); explicit null/'' in the payload still clears them.
    notes: b.notes !== undefined ? (b.notes || null) : undefined,
    // Settlement fields (Nov 22 2026): undefined = preserve what's stored.
    delivery_date: b.delivery_date !== undefined ? (b.delivery_date || null) : undefined,
    pay_override_cents: b.pay_override !== undefined && b.pay_override !== null
      ? toCents(b.pay_override) : undefined,
  }, req.tenantId);
  // Factoring auto-draft hook: a load that lands delivered may be ready
  // to invoice (drafts only when a POD is already attached).
  FACT.ensureDraftOnDelivery(r.id, req.tenantId);
  // Tell the caller where the load landed for settlements (read back the
  // STORED row: preserve-on-undefined fields may differ from the payload).
  // No delivery_date on file -> settlement_week null, never guessed.
  const info = pay.settlementInfoForLoad(db.getLoad(r.id, req.tenantId), req.tenantId);
  res.json({ ok: true, id: r.id, updated: r.updated, ...info });
});

// Factoring write-back (X-API-Key): Merlin's factoring runs record RTS
// status here instead of in chat notes. Body identifies the invoice by
// id, load_external_id or invoice_number; action:'draft' creates a draft.
router.post('/api/v1/factoring/upsert', apiAuth, express.json(), (req, res) => {
  const r = FACT.upsertFromApi(req.body || {}, req.tenantId);
  if (!r.ok) return res.status(400).json(r);
  res.json({ ok: true, invoice: r.invoice });
});

// Agent proposals (X-API-Key): an agent files a proposal into the
// approvals queue. Filing is not applying — the executor below is the
// only path to 'applied', and it refuses anything not owner-approved.
router.post('/api/v1/agents/propose', apiAuth, express.json(), (req, res) => {
  const b = req.body || {};
  const r = AG.propose({
    agent: b.agent, kind: b.kind, summary: b.summary,
    payload: b.payload || {}, evidence: b.evidence || null,
  }, req.tenantId);
  if (!r.ok) return res.status(400).json(r);
  res.json({ ok: true, id: r.action.id, status: r.action.status });
});

// Agent executor (X-API-Key): applies APPROVED actions only — one by
// action_id, or every approved action when no id is given.
router.post('/api/v1/agents/execute', apiAuth, express.json(), (req, res) => {
  const b = req.body || {};
  if (b.action_id) {
    const r = AG.execute(Number(b.action_id), req.tenantId);
    return res.json({ ok: r.ok, error: r.error || undefined, action: r.action || undefined });
  }
  const results = AG.executeApproved(req.tenantId);
  res.json({ ok: true, executed: results.length, results });
});

router.post('/api/v1/expenses/upsert', apiAuth, express.json(), (req, res) => {
  const b = req.body || {};
  const cats = ['fuel', 'maintenance', 'insurance', 'tolls', 'other'];
  if (!b.date || !/^\d{4}-\d{2}-\d{2}$/.test(b.date)) {
    return res.status(400).json({ ok: false, error: 'date is required (YYYY-MM-DD)' });
  }
  if (b.amount == null || !Number.isFinite(Number(b.amount))) {
    return res.status(400).json({ ok: false, error: 'amount is required' });
  }
  const r = db.upsertExpense({
    external_id: b.external_id || null,
    date: b.date,
    truck_id: resolveTruckId(req.tenantId, b.truck ?? b.truck_id),
    category: cats.includes(b.category) ? b.category : 'other',
    amount_cents: toCents(b.amount),
    notes: b.notes || null,
    gallons: b.gallons != null ? Number(b.gallons) : null,
    fuel_state: b.fuel_state || b.state || null,
  }, req.tenantId);
  res.json({ ok: true, id: r.id, updated: r.updated });
});

// Motive snapshot positions (X-API-Key). One row per vehicle; each snapshot
// replaces that vehicle's previous row. recorded_at is the as-of time.
// NOTE: this must stay above the "everything below needs a login" guard,
// like the other sync endpoints — session auth would redirect API callers.
router.post('/api/v1/positions/upsert', apiAuth, express.json(), (req, res) => {
  const b = req.body || {};
  const rows = Array.isArray(b.positions) ? b.positions : (b.unit ? [b] : []);
  if (!rows.length) return res.status(400).json({ ok: false, error: 'positions[] with unit is required' });
  let n = 0;
  for (const p of rows) {
    if (!p.unit) continue;
    db.upsertMotivePosition({
      unit: String(p.unit),
      driver_name: p.driver_name || null,
      place: p.place || null,
      lat: p.lat, lon: p.lon,
      speed_mph: p.speed_mph,
      recorded_at: p.recorded_at || null,
      source: p.source || 'Motive snapshot',
    }, req.tenantId);
    n++;
  }
  res.json({ ok: true, upserted: n });
});

// ---------- fleet-admin sync API (X-API-Key): drivers, trucks, brokers ----------
// Same auth pattern as the loads/expenses/positions sync above. Upserts merge
// with the existing row (matched by driver name / truck unit / broker
// company+contact) so a partial payload never wipes known fields.
router.get('/api/v1/drivers', apiAuth, (req, res) => {
  res.json({ ok: true, drivers: db.listDrivers(req.tenantId) });
});
router.post('/api/v1/drivers/upsert', apiAuth, express.json(), (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ ok: false, error: 'name is required' });
  const ex = db.findDriverByName(name, req.tenantId);
  const id = db.saveDriver({
    id: ex ? ex.id : undefined,
    name,
    phone: b.phone !== undefined ? b.phone : (ex ? ex.phone : null),
    pay_pct: b.pay_pct !== undefined ? toNum(b.pay_pct, 30) : (ex ? ex.pay_pct : 30),
    pay_type: b.pay_type || (ex ? ex.pay_type : 'percent'),
    pay_rate: b.pay_rate !== undefined ? toNum(b.pay_rate, null) : (ex ? ex.pay_rate : null),
    status: b.status || (ex ? ex.status : 'active'),
    notes: b.notes !== undefined ? b.notes : (ex ? ex.notes : null),
  }, req.tenantId);
  res.json({ ok: true, id, updated: !!ex, driver: db.getDriver(id, req.tenantId) });
});
router.post('/api/v1/drivers/delete', apiAuth, express.json(), (req, res) => {
  const b = req.body || {};
  const d = b.id ? db.getDriver(Number(b.id), req.tenantId)
    : (b.name ? db.findDriverByName(String(b.name).trim(), req.tenantId) : null);
  if (!d) return res.status(404).json({ ok: false, error: 'driver not found' });
  db.deleteDriver(d.id, req.tenantId);
  res.json({ ok: true, deleted: d.id, name: d.name });
});

router.get('/api/v1/trucks', apiAuth, (req, res) => {
  res.json({ ok: true, trucks: db.listTrucks(req.tenantId) });
});
router.post('/api/v1/trucks/upsert', apiAuth, express.json(), (req, res) => {
  const b = req.body || {};
  let ex = null;
  if (b.id) ex = db.getTruck(Number(b.id), req.tenantId);
  else if (b.unit_number) ex = db.findTruckByUnit(String(b.unit_number).trim(), req.tenantId);
  if (!ex && !b.unit_number) {
    return res.status(400).json({ ok: false, error: 'unit_number (or id) is required' });
  }
  const pick = (k, fb) => (b[k] !== undefined ? b[k] : (ex ? ex[k] : fb));
  const id = db.saveTruck({
    id: ex ? ex.id : undefined,
    unit_number: pick('unit_number', null),
    year: pick('year', null), make: pick('make', null), model: pick('model', null),
    vin: pick('vin', null), type: pick('type', 'tractor'),
    trailer_desc: pick('trailer_desc', null),
    status: pick('status', 'active'), notes: pick('notes', null),
  }, req.tenantId);
  res.json({ ok: true, id, updated: !!ex, truck: db.getTruck(id, req.tenantId) });
});
router.post('/api/v1/trucks/delete', apiAuth, express.json(), (req, res) => {
  const b = req.body || {};
  const t = b.id ? db.getTruck(Number(b.id), req.tenantId)
    : (b.unit_number ? db.findTruckByUnit(String(b.unit_number).trim(), req.tenantId) : null);
  if (!t) return res.status(404).json({ ok: false, error: 'truck not found' });
  db.deleteTruck(t.id, req.tenantId);
  res.json({ ok: true, deleted: t.id });
});
router.get('/api/v1/trucks/weekly', apiAuth, (req, res) => {
  res.json({ ok: true, trucks: truckWeeklyRollup() });
});
router.get('/api/v1/positions', apiAuth, (req, res) => {
  res.json({ ok: true, positions: db.listMotivePositions(req.tenantId) });
});

// ---------- fuel stops API (X-API-Key) — Best Fuel Stops, Nov 29 2026 ----------
// Ingest a priced stop feed and read matches back. Multi-source by
// design: body.network names the price source ('RXO' today; 'PILOT' if
// priced Pilot data ever exists — Pilot has NO price feed today and no
// Pilot price may ever be invented; see src/fuelplan.js). A new feed
// replaces that network's stops only. Stops may carry lat/lon; without
// them the server geocodes from city/state (city-level placement, the
// same approximation the web upload has always used).
router.post('/api/v1/fuel-stops/upsert', apiAuth, express.json({ limit: '10mb' }), (req, res) => {
  const b = req.body || {};
  const feedDate = String(b.feed_date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(feedDate)) {
    return res.status(400).json({ ok: false, error: 'feed_date is required (YYYY-MM-DD)' });
  }
  const network = String(b.network || 'RXO').trim().toUpperCase();
  if (!/^[A-Z0-9 _-]{2,20}$/.test(network)) {
    return res.status(400).json({ ok: false, error: 'bad network' });
  }
  const rows = Array.isArray(b.stops) ? b.stops : [];
  if (!rows.length) return res.status(400).json({ ok: false, error: 'stops[] is required' });
  const { geocodeCity } = require('./geocode');
  const FP = require('./fuelplan');
  const stops = [];
  let skipped = 0;
  for (const r of rows) {
    const name = String(r.name || '').trim();
    const city = String(r.city || '').trim();
    const state = String(r.state || '').trim().toUpperCase();
    const pump = Number(r.pump_price != null ? r.pump_price : r.pump);
    const price = Number(r.cust_price != null ? r.cust_price : r.price);
    if (!name || !state || !Number.isFinite(pump) || !Number.isFinite(price)) { skipped++; continue; }
    let lat = Number(r.lat), lon = Number(r.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      const ll = geocodeCity(city, state);
      if (!ll) { skipped++; continue; }
      lat = ll[0]; lon = ll[1];
    }
    const sav = Number(r.savings);
    stops.push({
      name, location: String(r.location || '').trim() || null, city: city || null, state,
      pump, price,
      savings: Number.isFinite(sav) ? sav : Math.round((pump - price) * 10000) / 10000,
      lat, lon, brand: r.brand || FP.brandFromName(name),
    });
  }
  if (!stops.length) {
    return res.status(400).json({ ok: false, error: 'no usable stops in payload', skipped });
  }
  const n = db.replaceFuelStops(stops, feedDate, b.source || `${network} price feed (API)`, req.tenantId, network);
  res.json({ ok: true, network, feed_date: feedDate, inserted: n, skipped });
});

// Best stops per truck from each truck's latest Motive position.
// ?truck=<unit> limits to one unit. Trucks with no position (or no
// stops near) come back with an honest note and an empty stop list.
router.get('/api/v1/fuel-stops/best', apiAuth, (req, res) => {
  const FP = require('./fuelplan');
  const only = req.query.truck ? String(req.query.truck).trim().toUpperCase() : null;
  const positions = db.listMotivePositions(req.tenantId)
    .filter(p => !only || String(p.unit).toUpperCase() === only);
  const trucks = positions.map(p => FP.bestForTruck(db, req.tenantId, p));
  if (only && !trucks.length) {
    trucks.push({
      unit: only, driver_name: null, place: null, recorded_at: null,
      position: null, stops: [], note: 'No position has been reported for this unit.',
    });
  }
  res.json({ ok: true, feed: db.fuelFeedInfo(req.tenantId), trucks });
});

// Route fuel plan for one load (?load=<id or external_id>): best stop
// near the pickup, cheapest corridor stops spaced along the route, best
// stop near the delivery. plan.available=false carries the reason when
// the load has no usable lane or no stops price the corridor.
router.get('/api/v1/fuel-stops/route', apiAuth, (req, res) => {
  const ref = String(req.query.load || '').trim();
  if (!ref) return res.status(400).json({ ok: false, error: 'load is required (id or external_id)' });
  const load = /^\d+$/.test(ref)
    ? db.getLoad(Number(ref), req.tenantId)
    : db.findLoadByExternalId(ref, req.tenantId);
  if (!load) return res.status(404).json({ ok: false, error: 'load not found' });
  const FP = require('./fuelplan');
  const plan = FP.routeFuelPlan(db, req.tenantId, load);
  res.json({
    ok: true,
    load: {
      id: load.id, external_id: load.external_id, origin: load.origin,
      destination: load.destination, loaded_miles: load.loaded_miles, status: load.status,
    },
    plan,
  });
});
// Open phone-tracking trips (what the fleet map draws as driver pins).
// (Added 2026-11-23 to clear stale pins, e.g. a trip left open after a run.)
router.get('/api/v1/trips', apiAuth, (req, res) => {
  res.json({ ok: true, trips: db.fleetSnapshot(req.tenantId) });
});
// End ALL open trips for one driver (clears a stale map pin). Body:
// {driver_name} or {driver_id}.
router.post('/api/v1/trips/end', apiAuth, express.json(), (req, res) => {
  const b = req.body || {};
  const d = b.driver_id ? db.getDriver(Number(b.driver_id), req.tenantId)
    : (b.driver_name ? db.findDriverByName(String(b.driver_name).trim(), req.tenantId) : null);
  if (!d) return res.status(404).json({ ok: false, error: 'driver not found' });
  const ended = [];
  let id = db.endTrip(d.id, req.tenantId);
  while (id) { ended.push(id); id = db.endTrip(d.id, req.tenantId); }
  res.json({ ok: true, driver: d.name, ended_trip_ids: ended });
});
router.get('/api/v1/expenses', apiAuth, (req, res) => {
  res.json({ ok: true, expenses: db.listExpenses(req.tenantId, { limit: 2000 }) });
});

router.get('/api/v1/brokers', apiAuth, (req, res) => {
  res.json({ ok: true, brokers: db.brokerBook(req.tenantId) });
});
router.post('/api/v1/brokers/upsert', apiAuth, express.json(), (req, res) => {
  const b = req.body || {};
  if (!String(b.company || '').trim()) {
    return res.status(400).json({ ok: false, error: 'company is required' });
  }
  const r = db.upsertBroker({
    company: b.company,
    contact_name: b.contact_name !== undefined ? b.contact_name : (b.name || null),
    email: b.email || null, phone: b.phone || null, notes: b.notes || null,
  }, req.tenantId);
  res.json({ ok: true, id: r.id, updated: r.updated });
});

// ---------- settlements + loads read API (X-API-Key, Dec 11 2026) ----------
// Read-only reconciliation surface. Drafts compute live through src/pay.js
// (payable lines + the separate pending projection), so a load added by
// the sync API shows here on the next read with nothing to refresh.
// ?week= accepts any date in the week and snaps to its Friday; omitted =
// the current week; a malformed date is a 400, never a silent guess.
router.get('/api/v1/settlements', apiAuth, (req, res) => {
  let week = D.weekStartOf(D.todayStr());
  if (req.query.week !== undefined) {
    week = D.normalizeWeekStart(String(req.query.week));
    if (!week) return res.status(400).json({ ok: false, error: 'week must be a real YYYY-MM-DD date' });
  }
  const settlements = db.listDrivers(req.tenantId)
    .filter(d => d.status === 'active')
    .map(d => {
      const s = pay.buildSettlement(d.id, week, req.tenantId);
      // Adjustment rows carry tenant_id; nothing internal leaves the API.
      s.adjustments = s.adjustments.map(a => { const { tenant_id, ...rest } = a; return rest; });
      return s;
    });
  res.json({ ok: true, week_start: week, week_end: D.weekRange(week)[1], settlements });
});

// Loads for reconciliation, explicit field list only: no broker contact
// email/phone, no notes, no tenant or credential fields. Optional
// ?from=&to= (YYYY-MM-DD) range on delivery_date, falling back to the
// pickup date ONLY when delivery_date is missing, so a load with no
// delivery date still surfaces in its pickup window instead of vanishing
// (its delivery_date reads null and settlement_status says excluded).
router.get('/api/v1/loads', apiAuth, (req, res) => {
  const from = req.query.from === undefined ? null : String(req.query.from);
  const to = req.query.to === undefined ? null : String(req.query.to);
  if ((from && !D.validYmd(from)) || (to && !D.validYmd(to))) {
    return res.status(400).json({ ok: false, error: 'from/to must be real YYYY-MM-DD dates' });
  }
  if (from && to && from > to) {
    return res.status(400).json({ ok: false, error: 'from must not be after to' });
  }
  let sql = `SELECT l.id, l.external_id, l.date AS pickup_date, l.delivery_date,
      l.status, l.driver_id, d.name AS driver_name,
      l.truck_id, t.unit_number AS truck_unit,
      l.origin, l.destination, l.broker,
      l.loaded_miles, l.empty_miles, l.linehaul_cents, l.fsc_cents,
      (l.linehaul_cents + l.fsc_cents) AS gross_cents,
      l.detention_cents, l.accessorial_cents,
      l.pay_override_cents, l.settlement_id
    FROM loads l
    LEFT JOIN drivers d ON d.id = l.driver_id
    LEFT JOIN trucks t ON t.id = l.truck_id
    WHERE l.tenant_id = ?`;
  const params = [req.tenantId];
  if (from) { sql += ' AND COALESCE(l.delivery_date, l.date) >= ?'; params.push(from); }
  if (to) { sql += ' AND COALESCE(l.delivery_date, l.date) <= ?'; params.push(to); }
  sql += ' ORDER BY COALESCE(l.delivery_date, l.date), l.id';
  const loads = db.db.prepare(sql).all(...params)
    .map(l => ({ ...l, ...pay.settlementInfoForLoad(l, req.tenantId) }));
  res.json({ ok: true, from, to, loads });
});

// Historical revenue aggregates, read-only: documented gross that
// predates load-level records (Eddie Miles Feb-July 2026). Not loads --
// nothing here feeds settlements, factoring, or dispatch.
router.get('/api/v1/historical-revenue', apiAuth, (req, res) => {
  const rows = db.listHistoricalRevenue(req.tenantId)
    .map(({ tenant_id, ...r }) => r);
  res.json({ ok: true, historical_revenue: rows });
});

// ---------- everything below needs a login ----------
router.use(auth.requireAuth, auth.scopeGuard);

// ----- dashboard (owner/editor/viewer) -----
function revenueBetween(from, to, driverId = null) {
  let sql = `SELECT COUNT(*) AS loads,
      COALESCE(SUM(loaded_miles + empty_miles),0) AS miles,
      COALESCE(SUM(loaded_miles),0) AS loaded_miles,
      COALESCE(SUM(linehaul_cents + fsc_cents),0) AS revenue
    FROM loads WHERE tenant_id = ? AND date >= ? AND date <= ?`;
  const p = [T(), from, to];
  if (driverId) { sql += ' AND driver_id = ?'; p.push(driverId); }
  return db.db.prepare(sql).get(...p);
}

function dashboardData(monthYm) {
  const today = D.todayStr();
  const ws = D.weekStartOf(today);
  const [w0, w1] = D.weekRange(ws);
  const y0 = D.yearStart(today);
  const ytd = revenueBetween(y0, today);
  // Historical aggregates (Eddie Miles Feb-July 2026) belong in YTD
  // revenue, never in today/week/month cards, load counts, miles, or the
  // per-truck/per-driver load tables below. revenueBetween stays loads
  // only, so weekly/monthly sums and driver pages are untouched.
  const historicalYtd = db.historicalRevenueForRange(y0, today, {}, T());
  ytd.loadRevenue = ytd.revenue;
  ytd.historicalRevenue = historicalYtd.revenue;
  ytd.revenue += historicalYtd.revenue;
  const months = D.recentMonths(12);
  if (!monthYm || !/^\d{4}-\d{2}$/.test(monthYm)) monthYm = months[0];
  const [m0, m1] = D.monthRange(monthYm);
  const month = revenueBetween(m0, m1);
  const monthExpenses = db.db.prepare(
    `SELECT COALESCE(SUM(amount_cents),0) AS total FROM expenses
     WHERE tenant_id = ? AND date >= ? AND date <= ?`
  ).get(T(), m0, m1).total;

  const trucks = db.db.prepare(
    `SELECT COALESCE(t.unit_number, (t.year || ' ' || t.make || ' ' || t.model)) AS label,
      COALESCE((SELECT SUM(l.linehaul_cents + l.fsc_cents) FROM loads l
        WHERE l.tenant_id = t.tenant_id AND l.truck_id = t.id AND l.date >= ?),0) AS revenue,
      COALESCE((SELECT SUM(e.amount_cents) FROM expenses e
        WHERE e.tenant_id = t.tenant_id AND e.truck_id = t.id AND e.date >= ?),0) AS expenses
    FROM trucks t WHERE t.tenant_id = ? AND t.type = 'tractor' ORDER BY revenue DESC`
  ).all(y0, y0, T());

  const drivers = db.db.prepare(
    `SELECT d.id, d.name, d.pay_pct,
      COUNT(l.id) AS loads,
      COALESCE(SUM(l.loaded_miles + l.empty_miles),0) AS miles,
      COALESCE(SUM(l.linehaul_cents + l.fsc_cents),0) AS gross
    FROM drivers d LEFT JOIN loads l
      ON l.driver_id = d.id AND l.tenant_id = d.tenant_id AND l.date >= ?
    WHERE d.tenant_id = ? GROUP BY d.id ORDER BY gross DESC`
  ).all(y0, T());
  // Pay from the one engine (src/pay.js), per load, on each driver's own
  // basis — the old shortcut paid every percent driver on gross.
  const payLoads = db.db.prepare(
    `SELECT driver_id, date, delivery_date, loaded_miles, linehaul_cents, fsc_cents, pay_override_cents
     FROM loads WHERE tenant_id = ? AND driver_id IS NOT NULL AND date >= ?`
  ).all(T(), y0);
  const payByDriver = new Map();
  for (const l of payLoads) {
    const profile = pay.profileFor(l.driver_id, l.delivery_date || l.date, T());
    const res = pay.payForLoad(profile, l);
    if (!res.exception) payByDriver.set(l.driver_id, (payByDriver.get(l.driver_id) || 0) + res.pay_cents);
  }
  drivers.forEach(x => { x.pay = payByDriver.get(x.id) || 0; });

  const expCats = db.db.prepare(
    `SELECT category, SUM(amount_cents) AS total FROM expenses
     WHERE tenant_id = ? AND date >= ? GROUP BY category ORDER BY total DESC`
  ).all(T(), y0);
  const expTrucks = db.db.prepare(
    `SELECT COALESCE(t.unit_number, (t.year || ' ' || t.make || ' ' || t.model), 'Unassigned') AS label,
      SUM(e.amount_cents) AS total
     FROM expenses e LEFT JOIN trucks t ON t.id = e.truck_id
     WHERE e.tenant_id = ? AND e.date >= ? GROUP BY e.truck_id ORDER BY total DESC`
  ).all(T(), y0);

  return {
    today: revenueBetween(today, today),
    week: revenueBetween(w0, w1),
    month, monthYm, months, monthExpenses,
    ytd, historical: historicalYtd.rows, trucks, drivers, expCats, expTrucks,
  };
}

router.get('/dashboard', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  res.send(v.dashboardPage(req.user, dashboardData(req.query.month)));
});

// ----- dashboard · weekly tab -----
// Week-to-week view inside one month. Same basis as the dashboard Month
// card: loads by pickup date (loads.date), gross = linehaul + FSC, via
// revenueBetween. Weeks are the TMS Fri–Thu weeks; a week that straddles
// a month boundary counts only its days inside the selected month, so
// the weekly rows sum exactly to the dashboard Month total.
function shiftMonth(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function weeklyDashboardData(monthYm) {
  const months = D.recentMonths(12);
  if (!monthYm || !/^\d{4}-\d{2}$/.test(monthYm)) monthYm = months[0];
  const [m0, m1] = D.monthRange(monthYm);
  const weeks = [];
  for (let ws = D.weekStartOf(m0); ws <= m1; ws = D.addDaysStr(ws, 7)) {
    const [w0full, w1full] = D.weekRange(ws);
    const from = w0full < m0 ? m0 : w0full;
    const to = w1full > m1 ? m1 : w1full;
    const r = revenueBetween(from, to);
    weeks.push({ weekStart: ws, from, to, loads: r.loads, revenue: r.revenue, miles: r.miles });
  }
  return {
    monthYm, months,
    prevMonth: shiftMonth(monthYm, -1),
    nextMonth: shiftMonth(monthYm, 1),
    weeks,
    month: revenueBetween(m0, m1),
  };
}

router.get('/dashboard/weekly', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  res.send(v.dashboardWeeklyPage(req.user, weeklyDashboardData(req.query.month)));
});

// ----- loads -----
router.get('/loads', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : null;
  let loads = db.listLoads();
  if (month) {
    const [m0, m1] = D.monthRange(month);
    loads = loads.filter(l => l.date >= m0 && l.date <= m1);
  }
  res.send(v.loadsPage(req.user, loads, db.listDrivers(), db.listTrucks(), req.query, docCounts(T()), month));
});
router.get('/loads/new', auth.canEdit, (req, res) => {
  res.send(v.layout({ title: 'Add load', user: req.user, active: '/loads',
    body: v.loadForm({}, db.listDrivers(), db.listTrucks(), req.query, false) }));
});
router.post('/loads/new', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const b = req.body;
  const id = db.saveLoad({
    date: b.date, origin: b.origin, destination: b.destination,
    loaded_miles: toNum(b.loaded_miles), empty_miles: toNum(b.empty_miles),
    linehaul_cents: toCents(b.linehaul), fsc_cents: toCents(b.fsc),
    detention_cents: b.detention === '' || b.detention == null ? null : toCents(b.detention),
    accessorial_cents: b.accessorial === '' || b.accessorial == null ? null : toCents(b.accessorial),
    accessorial_notes: b.accessorial_notes || null,
    broker: b.broker, external_id: b.external_id,
    driver_id: b.driver_id || null, truck_id: b.truck_id || null,
    status: b.status, notes: b.notes,
    delivery_date: b.delivery_date || null,
    pay_override_cents: b.pay_override === '' || b.pay_override == null ? null : toCents(b.pay_override),
  });
  FACT.ensureDraftOnDelivery(id);
  res.redirect('/loads?ok=Load+saved.');
});
router.get('/loads/:id/edit', auth.canEdit, (req, res) => {
  const l = db.getLoad(req.params.id);
  if (!l) return res.status(404).send('Not found');
  res.send(v.layout({ title: 'Edit load', user: req.user, active: '/loads',
    body: v.loadForm(l, db.listDrivers(), db.listTrucks(), req.query, true) }));
});
router.post('/loads/:id/edit', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const b = req.body;
  db.saveLoad({
    id: Number(req.params.id), date: b.date, origin: b.origin, destination: b.destination,
    loaded_miles: toNum(b.loaded_miles), empty_miles: toNum(b.empty_miles),
    linehaul_cents: toCents(b.linehaul), fsc_cents: toCents(b.fsc),
    detention_cents: b.detention === '' || b.detention == null ? null : toCents(b.detention),
    accessorial_cents: b.accessorial === '' || b.accessorial == null ? null : toCents(b.accessorial),
    accessorial_notes: b.accessorial_notes || null,
    broker: b.broker, driver_id: b.driver_id || null, truck_id: b.truck_id || null,
    status: b.status, notes: b.notes,
    delivery_date: b.delivery_date || null,
    pay_override_cents: b.pay_override === '' || b.pay_override == null ? null : toCents(b.pay_override),
  });
  FACT.ensureDraftOnDelivery(Number(req.params.id));
  res.redirect('/loads?ok=Load+updated.');
});
router.post('/loads/:id/delete', auth.canEdit, (req, res) => {
  db.deleteLoad(req.params.id);
  res.redirect('/loads?ok=Load+deleted.');
});

// ----- load detail + documents (owner/editor/viewer) -----
function docCounts(tenantId) {
  const rows = db.db.prepare(
    'SELECT load_id, COUNT(*) AS c FROM documents WHERE tenant_id = ? GROUP BY load_id'
  ).all(tenantId);
  const m = {};
  for (const r of rows) m[r.load_id] = r.c;
  return m;
}

function loadDetailContext(id) {
  const load = db.getLoad(id);
  if (!load) return null;
  const drv = load.driver_id ? db.getDriver(load.driver_id) : null;
  const trk = load.truck_id ? db.getTruck(load.truck_id) : null;
  load.driver_name = drv ? drv.name : null;
  load.truck_label = trk
    ? (trk.unit_number || [trk.year, trk.make, trk.model].filter(Boolean).join(' '))
    : null;
  return { load, docs: db.listDocumentsByLoad(load.id) };
}

router.get('/loads/:id', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  const ctx = loadDetailContext(req.params.id);
  if (!ctx) return res.status(404).send('Not found');
  const fact = FACT.getInvoiceByLoad(ctx.load.id);
  if (fact) fact.scope = FACT.scopeForDriverName(ctx.load.driver_name);
  // Route fuel plan (Nov 29 2026): best stops along this load's lane
  // from the current price feed. Unavailable plans carry their reason —
  // the view shows it plainly instead of a fabricated plan.
  let fuelPlan = null;
  try { fuelPlan = require('./fuelplan').routeFuelPlan(db, T(), ctx.load); } catch (e) { fuelPlan = null; }
  res.send(v.loadDetailPage(req.user, ctx.load, ctx.docs, req.query, fact, fuelPlan));
});

router.post('/loads/:id/documents', auth.canEdit, (req, res) => {
  const load = db.getLoad(req.params.id);
  if (!load) return res.status(404).send('Load not found');
  uploadDocs(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE'
        ? 'A file was over the 10MB limit.'
        : (err.message || 'Upload failed.');
      return res.redirect(`/loads/${load.id}?err=${encodeURIComponent(msg)}`);
    }
    if (!req.files || !req.files.length) {
      return res.redirect(`/loads/${load.id}?err=${encodeURIComponent('No files received — pick at least one file.')}`);
    }
    const docType = req.body.doc_type === 'pod' ? 'pod' : 'ratecon';
    for (const f of req.files) {
      db.createDocument({
        load_id: load.id,
        doc_type: docType,
        original_name: String(f.originalname).slice(0, 200),
        stored_path: f.path,
        mime: f.mimetype,
        size_bytes: f.size,
        uploaded_by: req.user.id,
      });
    }
    // A POD landing on a delivered load may complete the factoring packet.
    if (docType === 'pod') FACT.ensureDraftOnDelivery(load.id);
    res.redirect(`/loads/${load.id}?ok=${encodeURIComponent(req.files.length + ' document(s) uploaded.')}`);
  });
});

router.post('/documents/:id/delete', auth.canEdit, (req, res) => {
  const doc = db.deleteDocument(req.params.id);
  if (!doc) return res.status(404).send('Not found');
  try { fs.unlinkSync(doc.stored_path); } catch (e) { /* already gone */ }
  res.redirect(`/loads/${doc.load_id}?ok=${encodeURIComponent('Document deleted.')}`);
});

// Staff view/download of a document (owner/editor/viewer). Auth + tenant
// scoping happen here; files are never served from a public directory.
router.get('/documents/:id', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  const doc = db.getDocument(req.params.id);
  const load = doc && db.getLoad(doc.load_id);
  if (!doc || !load) return res.status(404).send('Not found');
  serveDocument(res, doc, { download: req.query.download === '1' });
});

// ----- expenses -----
router.get('/expenses', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  res.send(v.expensesPage(req.user, db.listExpenses(), req.query));
});
router.get('/expenses/new', auth.canEdit, (req, res) => {
  res.send(v.layout({ title: 'Add expense', user: req.user, active: '/expenses',
    body: v.expenseForm({}, db.listTrucks(), req.query, false) }));
});
router.post('/expenses/new', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const b = req.body;
  db.saveExpense({
    date: b.date, truck_id: b.truck_id || null, category: b.category,
    amount_cents: toCents(b.amount), notes: b.notes, external_id: b.external_id,
    gallons: b.gallons || null, fuel_state: b.fuel_state || null,
  });
  res.redirect('/expenses?ok=Expense+saved.');
});
router.get('/expenses/:id/edit', auth.canEdit, (req, res) => {
  const e = db.getExpense(req.params.id);
  if (!e) return res.status(404).send('Not found');
  res.send(v.layout({ title: 'Edit expense', user: req.user, active: '/expenses',
    body: v.expenseForm(e, db.listTrucks(), req.query, true) }));
});
router.post('/expenses/:id/edit', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const b = req.body;
  db.saveExpense({
    id: Number(req.params.id), date: b.date, truck_id: b.truck_id || null,
    category: b.category, amount_cents: toCents(b.amount), notes: b.notes,
    gallons: b.gallons || null, fuel_state: b.fuel_state || null,
  });
  res.redirect('/expenses?ok=Expense+updated.');
});
router.post('/expenses/:id/delete', auth.canEdit, (req, res) => {
  db.deleteExpense(req.params.id);
  res.redirect('/expenses?ok=Expense+deleted.');
});

// ----- settlements (Fri–Thu weeks, by DELIVERY date) -----
// All pay math lives in src/pay.js (the one pay engine). This page reads
// buildSettlement() per active driver: drafts compute live from payable
// loads; finalized weeks read back frozen. YTD = finalized settlements.
function settlementWeek(weekStart) {
  return db.listDrivers(T()).filter(d => d.status === 'active').map(d => {
    const s = pay.buildSettlement(d.id, weekStart, T());
    return {
      id: d.id, name: d.name,
      loads: s.loads, miles: s.miles, loaded_miles: s.loaded_miles,
      gross: s.gross_cents, pay: s.pay_cents, pay_basis: s.pay_basis,
      ytd_pay: s.ytd_pay_cents, ytd_loads: s.ytd_loads,
      escrow_withheld: s.escrow_cents, escrow_balance: s.escrow_balance_cents,
      adjustments: s.adjustments_cents, net: s.net_cents,
      status: s.status, exceptions: s.exceptions,
      pending_lines: s.pending_lines, pending_loads: s.pending_loads,
      pending_gross: s.pending_gross_cents, pending_pay: s.pending_pay_cents,
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

function recentWeekStarts(n = 26) {
  const out = [];
  let ws = D.weekStartOf(D.todayStr());
  for (let i = 0; i < n; i++) { out.push(ws); ws = D.addDaysStr(ws, -7); }
  return out;
}

router.get('/settlements', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  const week = weekInput(req.query.week);
  res.send(v.settlementsPage(req.user, week, recentWeekStarts(), settlementWeek(week), req.query));
});

// Freeze one driver's week (or every active driver's, when no driver_id
// is posted). A finalized settlement never recomputes — its loads are
// stamped so they can never be paid twice.
router.post('/settlements/finalize', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const week = weekInput(req.body.week);
  const one = req.body.driver_id ? Number(req.body.driver_id) : null;
  const drivers = db.listDrivers(T()).filter(d => d.status === 'active' && (!one || d.id === one));
  const done = [], skipped = [];
  for (const d of drivers) {
    const r = pay.finalizeSettlement(d.id, week, T());
    if (r.error) skipped.push(`${d.name}: ${r.error}`);
    else if (!r.already) done.push(d.name);
  }
  const q = new URLSearchParams({ week });
  if (done.length) q.set('ok', `Finalized: ${done.join(', ')}.`);
  if (skipped.length) q.set('err', skipped.join(' '));
  res.redirect('/settlements?' + q.toString());
});

// Record an advance / deduction / reimbursement / carryover against a
// driver's settlement week. Signed dollars: enter deductions and advances
// as negative amounts. A finalized week is frozen — corrections must land
// in a later week (that is exactly how Robert's $293 true-up is handled).
router.post('/settlements/adjustments', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const b = req.body;
  const week = weekInput(b.week);
  const driverId = Number(b.driver_id);
  const kind = ['advance', 'deduction', 'reimbursement', 'carryover'].includes(b.kind) ? b.kind : null;
  const cents = Math.round(Number(b.amount) * 100);
  const back = '/settlements?week=' + week;
  if (!driverId || !db.getDriver(driverId, T())) return res.redirect(back + '&err=Pick+a+driver.');
  if (!kind) return res.redirect(back + '&err=Pick+an+adjustment+type.');
  if (!Number.isFinite(cents) || cents === 0) return res.redirect(back + '&err=Enter+a+non-zero+amount+(negative+for+deductions).');
  const fin = pay.getSettlement(driverId, week, T());
  if (fin && fin.status === 'finalized') {
    return res.redirect(back + '&err=' + encodeURIComponent('That week is finalized and frozen — put the correction in a later week.'));
  }
  pay.createAdjustment({ driverId, weekStart: week, kind, amountCents: cents,
    notes: (b.notes || '').trim() || null }, T());
  res.redirect(back + '&ok=Adjustment+recorded.');
});

// ---------- performance report + fuel dashboard (owner/editor/viewer) ----------
function reportPresets() {
  const today = D.todayStr();
  return [
    { label: 'This month', from: today.slice(0, 7) + '-01', to: today },
    { label: 'Last 30 days', from: D.addDaysStr(today, -29), to: today },
    { label: 'Last 90 days', from: D.addDaysStr(today, -89), to: today },
    { label: 'Year to date', from: D.yearStart(today), to: today },
    { label: 'All time', from: '2024-01-01', to: today },
  ];
}

router.get('/performance', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  const d = perf.performanceReport(req.query);
  res.send(v.performancePage(req.user, d, req.query, db.listDrivers(), db.listTrucks(), reportPresets()));
});

// Book of Brokers (Tree, Nov 10 2026): every broker company + the individual
// contacts who gave us loads, with load counts. Carrier-packet references
// and broker outreach pull from here; the book updates itself whenever a
// load is saved with contact info (see db.recordBrokerContact).
router.get('/brokers', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  res.send(v.brokersPage(req.user, db.brokerBook(T())));
});

router.get('/fuel-dashboard', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  const d = perf.fuelDashboard(req.query);
  res.send(v.fuelDashboardPage(req.user, d, req.query, reportPresets()));
});

// ---------- reports hub: P&L, expenses by category, finalized pay summary ---
const reports = require('./reports');
router.get('/reports', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  const d = reports.reportsData(req.query);
  res.send(v.reportsPage(req.user, d, req.query, reportPresets()));
});

// ---------- money page: business totals / expenses / payments (read-only) --
const money = require('./money');
function moneyPresets() {
  const today = D.todayStr();
  const [wFrom, wTo] = D.weekRange(D.weekStartOf(today));
  const lmEnd = D.addDaysStr(today.slice(0, 7) + '-01', -1); // last day of last month
  const [lmFrom, lmTo] = D.monthRange(lmEnd.slice(0, 7));
  return [
    { label: 'This week (Fri–Thu)', from: wFrom, to: wTo },
    { label: 'This month', from: today.slice(0, 7) + '-01', to: today },
    { label: 'Last month', from: lmFrom, to: lmTo },
    { label: 'Year to date', from: D.yearStart(today), to: today },
  ];
}
router.get('/money', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  const d = money.moneyData(req.query);
  res.send(v.moneyPage(req.user, d, req.query, db.listTrucks(), moneyPresets()));
});

// ----- factoring board (Phase A) -----
router.get('/factoring', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  res.send(v.factoringPage(req.user, FACT.boardData(), req.query));
});
// Submit confirm screen BEFORE /factoring/:id so 'submit' isn't an id.
router.get('/factoring/submit', auth.ownerOnly, (req, res) => {
  const account = req.query.account === 'QAP' ? 'QAP' : 'NONRECOURSE';
  res.send(v.factoringSubmitPage(req.user, account, FACT.submitBatchPreview(account), req.query));
});
router.post('/factoring/submit-batch', auth.ownerOnly, express.urlencoded({ extended: false }), (req, res) => {
  const account = req.body.account === 'QAP' ? 'QAP' : 'NONRECOURSE';
  const batch = FACT.submitBatch(account);
  res.redirect('/factoring?ok=' + encodeURIComponent(
    batch.length
      ? `${batch.length} ${account} invoice(s) recorded as submitted. Record each RTS purchase/funding on its invoice as the portal reports it.`
      : `No ready ${account} invoices in scope — nothing was submitted.`));
});
router.post('/factoring/prime', auth.ownerOnly, express.urlencoded({ extended: false }), (req, res) => {
  const saved = FACT.setPrimeRate(req.body.prime);
  res.redirect('/factoring?' + (saved != null
    ? 'ok=' + encodeURIComponent(`US Prime rate saved: ${saved.toFixed(2)}%. Expected fees now use a ${(Math.max(0, saved - 6.75)).toFixed(2)}% adder.`)
    : 'err=' + encodeURIComponent('Prime rate not saved — enter a number like 7.00.')));
});
router.get('/factoring/:id', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  const inv = FACT.getInvoice(req.params.id);
  if (!inv) return res.status(404).send('Not found');
  inv.scope = FACT.scopeForDriverName(inv.driver_name);
  res.send(v.factoringDetailPage(req.user, inv, FACT.loadDocs(inv.load_id), req.query));
});
router.post('/factoring/:id/po', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const inv = FACT.setPo(req.params.id, req.body.po_number);
  if (!inv) return res.status(404).send('Not found');
  res.redirect(`/factoring/${inv.id}?ok=` + encodeURIComponent('PO # saved.'));
});
router.post('/factoring/:id/approve', auth.ownerOnly, (req, res) => {
  const r = FACT.approve(req.params.id);
  if (!r.ok) return res.redirect(`/factoring/${req.params.id}?err=` + encodeURIComponent(r.error));
  res.redirect(`/factoring/${r.invoice.id}?ok=` + encodeURIComponent('Approved — invoice is ready to submit.'));
});
router.post('/factoring/:id/status', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const b = req.body;
  const r = FACT.recordStatus(req.params.id, {
    status: b.status,
    funded_cents: b.funded === '' || b.funded == null ? null : toCents(b.funded),
    actual_fee_cents: b.actual_fee === '' || b.actual_fee == null ? null : toCents(b.actual_fee),
    hold_reason: b.status === 'held' ? (b.hold_reason || null) : undefined,
  });
  if (!r.ok) return res.redirect(`/factoring/${req.params.id}?err=` + encodeURIComponent(r.error));
  res.redirect(`/factoring/${r.invoice.id}?ok=` + encodeURIComponent('Status recorded.'));
});

// ----- AI agents: approvals queue + shift log (owner only) -----
router.get('/agents', auth.ownerOnly, (req, res) => {
  const pending = AG.listActions({ status: 'proposed', limit: 100 });
  const recent = AG.listActions({ limit: 200 })
    .filter(a => a.status !== 'proposed').slice(0, 25);
  const knownKinds = [...new Set([
    ...Object.keys(AG.autoApplyKinds()),
    ...AG.listActions({ limit: 200 }).map(a => a.kind),
    'invoice_draft', 'pod_flag', 'ratecon_entry', 'log_annotation', 'safety_task',
    ...AG.HARD_GATED_KINDS,
  ])].sort();
  res.send(v.agentsPage(req.user, {
    agentsMeta: AG.AGENTS, pending, recent,
    enabled: AG.agentsEnabled(), autoApply: AG.autoApplyKinds(),
    hardGated: AG.HARD_GATED_KINDS, knownKinds,
  }, req.query));
});
router.get('/agents/log', auth.ownerOnly, (req, res) => {
  res.send(v.agentsLogPage(req.user,
    AG.listLog({ agent: req.query.agent || null, limit: 300 }), req.query));
});
router.post('/agents/run/:agent', auth.ownerOnly, (req, res) => {
  const agent = String(req.params.agent || '');
  if (!AG.AGENTS[agent]) return res.status(404).send('Unknown agent');
  const r = AG.runScan(agent);
  if (r.error) return res.redirect('/agents?err=' + encodeURIComponent(r.error));
  res.redirect('/agents?ok=' + encodeURIComponent(
    `${AG.AGENTS[agent].label} scan ran: ${r.proposed} new proposal(s), ${r.alreadyPending || 0} already pending${r.stub ? ' (stub — framework only in Phase 1)' : ''}.`));
});
// "Run scans" on the approvals queue (Tree, Dec 12 2026): existing Finance
// + Safety scans only. Propose-only, deduped, kill-switch gated in agents.js.
router.post('/agents/run-scans', auth.ownerOnly, (req, res) => {
  const r = AG.runAllScans(req.user.email);
  if (!r.ok) return res.redirect('/agents?err=' + encodeURIComponent(r.error));
  const msg = `Scans ran: Finance ${r.results.finance.proposed} new / ${r.results.finance.alreadyPending || 0} already pending, `
    + `Safety ${r.results.safety.proposed} new / ${r.results.safety.alreadyPending || 0} already pending. `
    + 'Nothing approved or applied — new proposals are waiting below.'
    + (r.errors.length ? ` Errors: ${r.errors.join('; ')}` : '');
  res.redirect('/agents?' + (r.errors.length ? 'err=' : 'ok=') + encodeURIComponent(msg));
});
// Bulk decisions (Tree, Dec 12 2026): Approve all, or select. First post
// renders the confirmation page (count + skips); only the confirmed post
// decides, through the same per-proposal gate in agents.js.
router.post('/agents/actions/bulk', auth.ownerOnly, express.urlencoded({ extended: false }), (req, res) => {
  const action = String(req.body.action || '');
  const ids = req.body.ids;
  if (req.body.confirmed !== '1') {
    const plan = AG.bulkPlan(action, ids);
    if (!plan.ok) return res.redirect('/agents?err=' + encodeURIComponent(plan.error));
    return res.send(v.agentsBulkConfirmPage(req.user, plan));
  }
  const r = AG.bulkDecide(action, ids, req.user.email);
  if (!r.ok) return res.redirect('/agents?err=' + encodeURIComponent(r.error));
  const msg = `Bulk done: approved ${r.approved}, rejected ${r.rejected}, skipped ${r.skipped.length}`
    + (r.skipped.length ? ` (${r.skipped.map(x => `#${x.id} ${x.reason}`).join('; ')})` : '')
    + (r.approved ? '. Approved is not executed — execute from the queue when ready.' : '.');
  res.redirect('/agents?ok=' + encodeURIComponent(msg));
});
router.post('/agents/actions/:id/approve', auth.ownerOnly, (req, res) => {
  const r = AG.approve(req.params.id, req.user.email);
  res.redirect('/agents?' + (r.ok ? 'ok=' + encodeURIComponent('Proposal approved. Execute it from the queue when ready.')
    : 'err=' + encodeURIComponent(r.error)));
});
router.post('/agents/actions/:id/reject', auth.ownerOnly, (req, res) => {
  const r = AG.reject(req.params.id, req.user.email);
  res.redirect('/agents?' + (r.ok ? 'ok=' + encodeURIComponent('Proposal rejected.')
    : 'err=' + encodeURIComponent(r.error)));
});
router.post('/agents/actions/:id/execute', auth.ownerOnly, (req, res) => {
  const r = AG.execute(req.params.id);
  res.redirect('/agents?' + (r.ok ? 'ok=' + encodeURIComponent('Executed: ' + (r.action.result || 'applied.'))
    : 'err=' + encodeURIComponent(r.error || 'Execution failed.')));
});
router.post('/agents/toggle', auth.ownerOnly, express.urlencoded({ extended: false }), (req, res) => {
  const on = req.body.on === '1';
  AG.setAgentsEnabled(on);
  AG.logEvent('finance', 'note', `Agents ${on ? 'ENABLED' : 'DISABLED'} by owner (kill switch).`);
  res.redirect('/agents?ok=' + encodeURIComponent(on ? 'Agents enabled.' : 'Agents disabled — the executor now refuses everything.'));
});
router.post('/agents/autoapply', auth.ownerOnly, express.urlencoded({ extended: false }), (req, res) => {
  const r = AG.setAutoApply(String(req.body.kind || ''), req.body.on === '1');
  res.redirect('/agents?' + (r.ok ? 'ok=' + encodeURIComponent('Auto-apply setting saved.')
    : 'err=' + encodeURIComponent(r.error)));
});

// ----- drivers -----
router.get('/drivers', auth.canEdit, (req, res) => {
  // Active drivers only (Tree, Nov 10 2026): former drivers keep their rows
  // and load history but no longer show in the portal's driver list.
  const drivers = db.listDrivers().filter(d => d.status === 'active')
    .map(d => ({ ...d, escrow_balance: db.escrowBalance(d.id),
      safety: db.latestSafetyScore(d.id) }));
  res.send(v.driversPage(req.user, drivers, req.query));
});
router.get('/drivers/new', auth.canEdit, (req, res) => {
  res.send(v.layout({ title: 'Add driver', user: req.user, active: '/drivers',
    body: v.driverForm({}, req.query, false) }));
});
router.post('/drivers/new', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const b = req.body;
  db.saveDriver({ name: b.name.trim(), phone: b.phone, pay_pct: toNum(b.pay_pct, 30),
    pay_type: b.pay_type, pay_rate: toNum(b.pay_rate, null),
    status: b.status, notes: b.notes });
  res.redirect('/drivers?ok=Driver+added.');
});
router.get('/drivers/:id/edit', auth.canEdit, (req, res) => {
  const d = db.getDriver(req.params.id);
  if (!d) return res.status(404).send('Not found');
  res.send(v.layout({ title: 'Edit driver', user: req.user, active: '/drivers',
    body: v.driverForm(d, req.query, true) }));
});
router.post('/drivers/:id/edit', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const b = req.body;
  db.saveDriver({ id: Number(req.params.id), name: b.name.trim(), phone: b.phone,
    pay_pct: toNum(b.pay_pct, 30), pay_type: b.pay_type, pay_rate: toNum(b.pay_rate, null),
    status: b.status, notes: b.notes });
  res.redirect('/drivers?ok=Driver+updated.');
});
router.post('/drivers/:id/delete', auth.canEdit, (req, res) => {
  const d = db.getDriver(req.params.id);
  if (!d) return res.status(404).send('Not found');
  db.deleteDriver(d.id);
  res.redirect('/drivers?ok=Driver+removed.');
});

// ----- driver escrow ledger -----
router.get('/drivers/:id/escrow', auth.canEdit, (req, res) => {
  const d = db.getDriver(Number(req.params.id));
  if (!d) return res.status(404).send('Driver not found');
  res.send(v.escrowPage(req.user, d, db.listEscrowEntries(d.id), db.escrowBalance(d.id), req.query));
});
router.post('/drivers/:id/escrow', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const id = Number(req.params.id);
  const d = db.getDriver(id);
  if (!d) return res.status(404).send('Driver not found');
  const b = req.body;
  const type = ['withholding', 'deduction', 'release', 'adjustment'].includes(b.entry_type) ? b.entry_type : 'withholding';
  let cents = Math.round(Number(b.amount) * 100);
  if (!Number.isFinite(cents) || cents <= 0) return res.redirect(`/drivers/${id}/escrow?err=Enter+a+positive+amount.`);
  if (type === 'deduction' || type === 'release') cents = -cents;   // draw the balance down
  db.createEscrowEntry({ driver_id: id, date: b.date || D.todayStr(), amount_cents: cents,
    entry_type: type, notes: (b.notes || '').trim() || null });
  res.redirect(`/drivers/${id}/escrow?ok=Escrow+entry+recorded.`);
});
// one-click $100 weekly withholding for every active driver. Still fully
// manual (nothing auto-withholds), but the form now defaults the date to
// the SELECTED week's Friday and carries that week back: defaulting to
// today meant a Friday click dated the withholding into the NEXT week
// (Friday starts a week), so it never showed on the week being paid.
router.post('/escrow/withhold-weekly', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const week = D.normalizeWeekStart(req.body.week);
  const date = D.validYmd(req.body.date) ? req.body.date : (week || D.todayStr());
  const drivers = db.listDrivers().filter(d => d.status === 'active');
  let n = 0;
  for (const d of drivers) {
    db.createEscrowEntry({ driver_id: d.id, date, amount_cents: 10000,
      entry_type: 'withholding', notes: 'Weekly $100 escrow withholding' });
    n++;
  }
  const q = new URLSearchParams({ ok: `${n} drivers withheld $100 escrow.` });
  if (week) q.set('week', week);
  res.redirect('/settlements?' + q.toString());
});

// ----- trucks -----
// Per-truck weekly rollup + year-to-date totals, with net (read-only).
// A load belongs to the settlement week (Fri–Thu) of its pickup date
// (loads.date); the week math lives in dates.js. Gross = linehaul + FSC.
// Net = gross − driver pay − fuel − insurance − maintenance − factoring −
// dispatch ("what's left for ALGO" per truck), where:
//  - driver pay is per load from the ONE pay engine (src/pay.js): the
//    driver's pay profile in effect on the load's delivery date — % of
//    gross, % of linehaul, or per-mile × loaded miles. A load with no
//    driver (or a load the engine flags, e.g. no FSC split on file for a
//    %-of-linehaul driver) counts $0 pay and flags the truck-week's net
//    as partial.
//  - fuel is the truck's recorded fuel expenses for the week, or — when a
//    truck-week has none recorded — an estimate at total miles ÷ 6.5 mpg ×
//    $5.50/gal, flagged 'estimated';
//  - insurance is Tree's $3,000/mo per-truck allocation = $692.31/week;
//  - maintenance is the truck's recorded maintenance expenses ($0 if none);
//  - factoring is per load at RTS rates: TQL broker → QAP 2.0% of gross,
//    every other broker → NONRECOURSE 2.7% of gross. An explicit account
//    marker in the load's notes (QAP / NONRECOURSE / not factored) wins
//    over this routing default;
//  - dispatch is per load from the dispatcher the record identifies:
//    Erica / JB Solutions (incl. every dispatch-sheet load) 7% of gross,
//    Hybrid Trucking 3%, otherwise 0% (Tree-booked, RXO dedicated, or no
//    dispatcher recorded).
// YTD sums the truck's weeks that contain at least one current-year pickup.
function loadPayAndFees(l) {
  const gross = (l.linehaul_cents || 0) + (l.fsc_cents || 0);
  const notes = l.notes || '';

  let pay_cents = 0, pay_unknown = false;
  if (!l.driver_id) pay_unknown = true;
  else {
    const profile = pay.profileFor(l.driver_id, l.delivery_date || l.date, T());
    const res = pay.payForLoad(profile, l);
    if (res.exception) pay_unknown = true;
    else pay_cents = res.pay_cents;
  }

  const isTQL = (l.broker || '').trim().toUpperCase() === 'TQL';
  const hasQAP = /\bqap\b/i.test(notes);
  const hasNR = /nonrecourse/i.test(notes);
  const notFactored = /not factored|no factoring|direct[- ]bill/i.test(notes);
  let factoring_acct, factoring_marker = false;
  if (notFactored) { factoring_acct = 'none'; factoring_marker = true; }
  else if (hasQAP !== hasNR) { factoring_acct = hasQAP ? 'qap' : 'nonrec'; factoring_marker = true; }
  else factoring_acct = isTQL ? 'qap' : 'nonrec';
  const factoring_cents = factoring_acct === 'qap' ? Math.round(gross * 0.02)
    : factoring_acct === 'nonrec' ? Math.round(gross * 0.027) : 0;

  let dispatch_bucket = 'none';
  if (/hybrid/i.test(notes)) dispatch_bucket = 'hybrid';
  else if (/^dispatch sheet/i.test(notes)
    || /dispatch\w*\s*:?\s*erica/i.test(notes)
    || /erica[^.]{0,40}\b(dispatch|booked)\b/i.test(notes)
    || /\bbooked by erica\b/i.test(notes)) dispatch_bucket = 'erica';
  const dispatch_cents = dispatch_bucket === 'erica' ? Math.round(gross * 0.07)
    : dispatch_bucket === 'hybrid' ? Math.round(gross * 0.03) : 0;

  return { gross_cents: gross, pay_cents, pay_unknown,
    factoring_cents, factoring_acct, factoring_marker,
    dispatch_cents, dispatch_bucket };
}

function truckWeeklyRollup() {
  const today = D.todayStr();
  const ytdStart = D.yearStart(today);
  const INS_WEEK_CENTS = 69231; // $3,000/mo allocation: 3000 × 12 / 52 = $692.31/wk
  const blank = () => ({ loads: 0, loaded_miles: 0, empty_miles: 0, gross_cents: 0,
    pay_cents: 0, pay_unknown_loads: 0, fuel_cents: 0, fuel_rows: 0, maintenance_cents: 0,
    factoring_cents: 0, factoring_marker_loads: 0, factoring_default_loads: 0,
    factoring_accts: { qap: 0, nonrec: 0, none: 0 },
    dispatch_cents: 0,
    dispatch_buckets: { erica: { loads: 0, gross_cents: 0 }, hybrid: { loads: 0, gross_cents: 0 }, none: { loads: 0, gross_cents: 0 } } });
  const groups = new Map();
  const groupFor = (t) => {
    if (!groups.has(t.id)) {
      groups.set(t.id, {
        id: t.id,
        label: t.unit_number || [t.year, t.make, t.model].filter(Boolean).join(' ') || `Unit ${t.id}`,
        desc: t.unit_number ? [t.year, t.make, t.model].filter(Boolean).join(' ') : '',
        type: t.type, status: t.status, insured: true,
        weeks: new Map(), ytdWeeks: new Set(),
        todayLoads: 0, todayGross: 0, monthLoads: 0, monthGross: 0,
      });
    }
    return groups.get(t.id);
  };
  // Only ACTIVE trucks get a rollup card (Tree, Nov 10 2026). Loads/expenses
  // for an inactive or removed truck fall into the Unassigned bucket below —
  // never silently dropped.
  for (const t of db.listTrucks(T())) if (t.status === 'active') groupFor(t);
  const unassigned = { id: null, label: 'Unassigned', desc: '', type: 'tractor', status: '',
    insured: false, weeks: new Map(), ytdWeeks: new Set(),
    todayLoads: 0, todayGross: 0, monthLoads: 0, monthGross: 0 };
  let hasUnassigned = false;

  const loads = db.db.prepare(
    `SELECT l.truck_id, l.date, l.delivery_date, l.loaded_miles, l.empty_miles,
       l.linehaul_cents, l.fsc_cents, l.pay_override_cents,
       l.broker, l.notes,
       d.id AS driver_id
     FROM loads l LEFT JOIN drivers d
       ON d.id = l.driver_id AND d.tenant_id = l.tenant_id
     WHERE l.tenant_id = ?`
  ).all(T());
  for (const l of loads) {
    const g = (l.truck_id != null && groups.get(l.truck_id)) || unassigned;
    if (g === unassigned) hasUnassigned = true;
    const f = loadPayAndFees(l);
    // Day / calendar-month gross counters (Tree, Nov 12): the page shows
    // what each truck did today and this month alongside week + YTD.
    if (l.date === today) { g.todayLoads += 1; g.todayGross += f.gross_cents; }
    if (l.date && l.date.slice(0, 7) === today.slice(0, 7)) {
      g.monthLoads += 1; g.monthGross += f.gross_cents;
    }
    const ws = D.weekStartOf(l.date);
    const w = g.weeks.get(ws) || { week_start: ws, ...blank() };
    w.loads += 1; w.loaded_miles += l.loaded_miles || 0; w.empty_miles += l.empty_miles || 0;
    w.gross_cents += f.gross_cents; w.pay_cents += f.pay_cents;
    if (f.pay_unknown) w.pay_unknown_loads += 1;
    w.factoring_cents += f.factoring_cents;
    if (f.factoring_marker) w.factoring_marker_loads += 1; else w.factoring_default_loads += 1;
    w.factoring_accts[f.factoring_acct] += 1;
    w.dispatch_cents += f.dispatch_cents;
    w.dispatch_buckets[f.dispatch_bucket].loads += 1;
    w.dispatch_buckets[f.dispatch_bucket].gross_cents += f.gross_cents;
    g.weeks.set(ws, w);
    if (l.date >= ytdStart) g.ytdWeeks.add(ws);
  }

  // Recorded fuel + maintenance expenses merge into weeks that have loads.
  const expRows = db.db.prepare(
    `SELECT truck_id, date, category,
       COALESCE(SUM(amount_cents),0) AS amt_cents, COUNT(*) AS n
     FROM expenses WHERE tenant_id = ? AND truck_id IS NOT NULL
       AND category IN ('fuel','maintenance')
     GROUP BY truck_id, date, category`
  ).all(T());
  for (const r of expRows) {
    const g = groups.get(r.truck_id) || unassigned;
    const w = g.weeks.get(D.weekStartOf(r.date));
    if (!w) continue; // expense in a week with no loads for this truck
    if (g === unassigned) hasUnassigned = true;
    if (r.category === 'fuel') { w.fuel_cents += r.amt_cents; w.fuel_rows += r.n; }
    else w.maintenance_cents += r.amt_cents;
  }

  const finishWeek = (g, w) => {
    const total_miles = w.loaded_miles + w.empty_miles;
    const estimated = w.fuel_rows === 0;
    const fuel_cents = estimated ? Math.round(total_miles / 6.5 * 550) : w.fuel_cents;
    const insurance_cents = g.insured ? INS_WEEK_CENTS : 0;
    return {
      week_start: w.week_start, loads: w.loads,
      loaded_miles: w.loaded_miles, empty_miles: w.empty_miles, total_miles,
      gross_cents: w.gross_cents, pay_cents: w.pay_cents,
      pay_unknown_loads: w.pay_unknown_loads, net_partial: w.pay_unknown_loads > 0,
      fuel_cents, fuel_basis: estimated ? 'estimated' : 'actual',
      insurance_cents, maintenance_cents: w.maintenance_cents,
      factoring_cents: w.factoring_cents,
      factoring_marker_loads: w.factoring_marker_loads,
      factoring_default_loads: w.factoring_default_loads,
      factoring_accts: w.factoring_accts,
      dispatch_cents: w.dispatch_cents, dispatch_buckets: w.dispatch_buckets,
      net_cents: w.gross_cents - w.pay_cents - fuel_cents - insurance_cents
        - w.maintenance_cents - w.factoring_cents - w.dispatch_cents,
    };
  };
  const finish = (g) => {
    const weeks = [...g.weeks.values()].map(w => finishWeek(g, w))
      .sort((a, b) => (a.week_start < b.week_start ? 1 : -1));
    const ytdWeeks = weeks.filter(w => g.ytdWeeks.has(w.week_start));
    const sum = (k) => ytdWeeks.reduce((s, w) => s + w[k], 0);
    const bases = new Set(ytdWeeks.map(w => w.fuel_basis));
    const buckets = { erica: { loads: 0, gross_cents: 0 }, hybrid: { loads: 0, gross_cents: 0 }, none: { loads: 0, gross_cents: 0 } };
    const accts = { qap: 0, nonrec: 0, none: 0 };
    for (const w of ytdWeeks) {
      for (const k of Object.keys(buckets)) {
        buckets[k].loads += w.dispatch_buckets[k].loads;
        buckets[k].gross_cents += w.dispatch_buckets[k].gross_cents;
      }
      for (const k of Object.keys(accts)) accts[k] += w.factoring_accts[k];
    }
    const ytd = {
      year: today.slice(0, 4),
      loads: sum('loads'), loaded_miles: sum('loaded_miles'), empty_miles: sum('empty_miles'),
      total_miles: sum('total_miles'), gross_cents: sum('gross_cents'),
      pay_cents: sum('pay_cents'), pay_unknown_loads: sum('pay_unknown_loads'),
      net_partial: ytdWeeks.some(w => w.net_partial),
      fuel_cents: sum('fuel_cents'),
      fuel_basis: bases.size > 1 ? 'mixed' : (bases.size === 1 ? [...bases][0] : 'none'),
      insurance_cents: sum('insurance_cents'), maintenance_cents: sum('maintenance_cents'),
      factoring_cents: sum('factoring_cents'),
      factoring_marker_loads: sum('factoring_marker_loads'),
      factoring_default_loads: sum('factoring_default_loads'),
      factoring_accts: accts,
      dispatch_cents: sum('dispatch_cents'), dispatch_buckets: buckets,
      net_cents: sum('net_cents'),
    };
    // Day / week / month / YTD gross at a glance (Tree, Nov 12). The week
    // figure reuses the finished current-week row so its net matches the
    // table below exactly; a truck with no loads this week shows zeros.
    const curWeekStart = D.weekStartOf(today);
    const curWeek = weeks.find(w => w.week_start === curWeekStart);
    const periods = {
      today: { date: today, loads: g.todayLoads, gross_cents: g.todayGross },
      week: { week_start: curWeekStart,
        loads: curWeek ? curWeek.loads : 0,
        gross_cents: curWeek ? curWeek.gross_cents : 0,
        net_cents: curWeek ? curWeek.net_cents : 0 },
      month: { month: today.slice(0, 7), loads: g.monthLoads, gross_cents: g.monthGross },
      ytd: { year: ytd.year, loads: ytd.loads, gross_cents: ytd.gross_cents },
    };
    return { id: g.id, label: g.label, desc: g.desc, type: g.type, status: g.status, weeks, ytd, periods };
  };
  const out = [...groups.values()].map(finish)
    .sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }));
  if (hasUnassigned) out.push(finish(unassigned));
  return out;
}

router.get('/trucks/weekly', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  res.send(v.truckWeeklyPage(req.user, truckWeeklyRollup()));
});
router.get('/trucks/weekly/data', auth.requireRoles('owner', 'editor', 'viewer'), (req, res) => {
  res.json({ ok: true, trucks: truckWeeklyRollup() });
});

router.get('/trucks', auth.canEdit, (req, res) => {
  res.send(v.trucksPage(req.user, db.listTrucks(), req.query));
});
router.get('/trucks/new', auth.canEdit, (req, res) => {
  res.send(v.layout({ title: 'Add unit', user: req.user, active: '/trucks',
    body: v.truckForm({ type: 'tractor' }, req.query, false) }));
});
router.post('/trucks/new', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const b = req.body;
  db.saveTruck({ unit_number: b.unit_number, year: toNum(b.year) || null, make: b.make,
    model: b.model, vin: b.vin, type: b.type, trailer_desc: b.trailer_desc,
    status: b.status, notes: b.notes });
  res.redirect('/trucks?ok=Unit+added.');
});
router.get('/trucks/:id/edit', auth.canEdit, (req, res) => {
  const t = db.getTruck(req.params.id);
  if (!t) return res.status(404).send('Not found');
  res.send(v.layout({ title: 'Edit unit', user: req.user, active: '/trucks',
    body: v.truckForm(t, req.query, true) }));
});
router.post('/trucks/:id/edit', auth.canEdit, express.urlencoded({ extended: false }), (req, res) => {
  const b = req.body;
  db.saveTruck({ id: Number(req.params.id), unit_number: b.unit_number,
    year: toNum(b.year) || null, make: b.make, model: b.model, vin: b.vin,
    type: b.type, trailer_desc: b.trailer_desc, status: b.status, notes: b.notes });
  res.redirect('/trucks?ok=Unit+updated.');
});

// ----- users + API keys (owner) -----
router.get('/users', auth.ownerOnly, (req, res) => {
  res.send(v.usersPage(req.user, db.listUsers(), db.listDrivers(), req.query, req.query.key));
});
router.post('/users/new', auth.ownerOnly, express.urlencoded({ extended: false }), (req, res) => {
  const b = req.body;
  const email = String(b.email || '').trim().toLowerCase();
  const role = b.role;
  if (!email.includes('@') || !['owner', 'editor', 'viewer', 'driver'].includes(role)) {
    return res.redirect('/users?err=Check+the+form.');
  }
  if (role === 'driver' && !b.driver_id) {
    return res.redirect('/users?err=Pick+the+driver+this+login+belongs+to.');
  }
  if (db.findUserByEmail(T(), email)) {
    return res.redirect('/users?err=That+email+already+has+a+login.');
  }
  db.createUser({
    email, passwordHash: auth.hashPassword(String(b.password || '')),
    role, driverId: b.driver_id || null,
  });
  res.redirect('/users?ok=Login+created.');
});
router.post('/users/:id/toggle', auth.ownerOnly, (req, res) => {
  const u = db.findUserById(req.params.id);
  if (u && u.id !== req.user.id) db.setUserActive(u.id, !u.active);
  res.redirect('/users');
});
router.post('/api-keys', auth.ownerOnly, express.urlencoded({ extended: false }), (req, res) => {
  const key = db.createApiKey(T(), String(req.body.name || 'sync').slice(0, 60));
  res.redirect('/users?key=' + encodeURIComponent(key) + '&ok=Key+created+-+copy+it+now.');
});
router.post('/api-keys/:id/delete', auth.ownerOnly, (req, res) => {
  db.deleteApiKey(req.params.id, T());
  res.redirect('/api-docs?ok=Key+deleted.');
});
router.get('/api-docs', auth.ownerOnly, (req, res) => {
  res.send(v.apiDocsPage(req.user, db.listApiKeys(), req.query));
});

// ----- driver self-service (driver role only; own data enforced) -----
function driverStats(driverId) {
  const drv = db.getDriver(driverId);
  const today = D.todayStr();
  const ws = D.weekStartOf(today);
  const [w0, w1] = D.weekRange(ws);
  const y0 = D.yearStart(today);
  const week = revenueBetween(w0, w1, driverId);
  const ytd = revenueBetween(y0, today, driverId);
  const payPct = (drv && drv.pay_pct) || 0;
  // Pay from the one engine: this week's settlement build (delivery-date
  // basis, driver's own profile) and YTD from finalized settlements.
  const weekBuild = pay.buildSettlement(driverId, ws, T());
  const recent = db.listLoads(T(), { driverId, limit: 10 });
  const openLoads = db.listLoads(T(), { driverId, limit: 50 })
    .filter(l => l.status === 'booked' || l.status === 'in_transit');
  return {
    weekStart: ws,
    week: { ...week, pay: weekBuild.pay_cents },
    ytd: { ...ytd, pay: weekBuild.ytd_pay_cents },
    recent, payPct,
    safety: db.latestSafetyScore(driverId, T()),
    trip: db.activeTrip(driverId, T()),
    openLoads,
  };
}

router.get('/driver', auth.requireRoles('driver'), (req, res) => {
  if (!req.user.driver_id) return res.status(403).send('No driver linked to this login.');
  // Tracking is automatic: opening the driver home starts a positioning
  // trip when none is active, so every mile is recorded while the page is
  // open — no Start button needed. Pickup/delivery times come from the
  // rate con, POD, and dispatch sheet, not from trip taps.
  if (!db.activeTrip(req.user.driver_id, T())) db.startTrip(req.user.driver_id, null, T());
  res.send(v.driverHome(req.user, driverStats(req.user.driver_id)));
});
router.get('/driver/loads', auth.requireRoles('driver'), (req, res) => {
  if (!req.user.driver_id) return res.status(403).send('No driver linked to this login.');
  res.send(v.driverLoads(req.user, db.listLoads(T(), { driverId: req.user.driver_id })));
});
router.get('/driver/settlements', auth.requireRoles('driver'), (req, res) => {
  if (!req.user.driver_id) return res.status(403).send('No driver linked to this login.');
  // Same engine as the owner Settlements page (src/pay.js): delivery-date
  // weeks, the driver's own pay profile, finalized weeks frozen.
  const weeks = recentWeekStarts(26).map(weekStart => {
    const s = pay.buildSettlement(req.user.driver_id, weekStart, T());
    return { weekStart, loads: s.loads, miles: s.miles, gross: s.gross_cents,
      pay: s.pay_cents, pay_basis: s.pay_basis, net: s.net_cents,
      status: s.status, escrow_withheld: s.escrow_cents };
  }).filter(w => w.loads > 0 || w.status === 'finalized');
  const escrow_balance = db.escrowBalance(req.user.driver_id);
  res.send(v.driverSettlements(req.user, weeks, escrow_balance));
});

// ----- live trip tracking (driver phone GPS) -----
// Driver starts a trip; the phone posts positions while the page is open.
router.post('/driver/trip/start', auth.requireRoles('driver'), express.urlencoded({ extended: false }), (req, res) => {
  if (!req.user.driver_id) return res.status(403).send('No driver linked to this login.');
  const loadId = req.body.load_id ? Number(req.body.load_id) : null;
  const id = db.startTrip(req.user.driver_id, loadId, T());
  res.redirect('/driver?ok=Trip+started.+Keep+this+page+open+while+driving.');
});
router.post('/driver/trip/end', auth.requireRoles('driver'), express.urlencoded({ extended: false }), (req, res) => {
  if (!req.user.driver_id) return res.status(403).send('No driver linked to this login.');
  db.endTrip(req.user.driver_id, T());
  res.redirect('/driver?ok=Tracking+stopped.+It+restarts+automatically+next+time+you+open+the+app.');
});
// Link a load to the active tracking trip (lane shown on the fleet map).
router.post('/driver/trip/load', auth.requireRoles('driver'), express.urlencoded({ extended: false }), (req, res) => {
  if (!req.user.driver_id) return res.status(403).send('No driver linked to this login.');
  const loadId = req.body.load_id ? Number(req.body.load_id) : null;
  if (!loadId || !db.attachTripLoad(req.user.driver_id, loadId, T())) {
    return res.redirect('/driver?err=Could+not+link+that+load.');
  }
  res.redirect('/driver?ok=Load+linked+to+tracking.');
});
router.post('/driver/position', auth.requireRoles('driver'), express.json(), (req, res) => {
  if (!req.user.driver_id) return res.status(403).json({ ok: false });
  const b = req.body || {};
  // Phones report speed in meters/second; store mph.
  const mph = b.speed != null && Number.isFinite(Number(b.speed)) ? Number(b.speed) * 2.23694 : null;
  const id = db.addPosition(req.user.driver_id,
    { lat: b.lat, lon: b.lon, accuracy: b.accuracy, speed: mph, heading: b.heading }, T());
  res.json({ ok: !!id });
});

// ----- rate-con upload (loads not on Erica's sheet) -----
const rateconTmp = multer.diskStorage({
  destination(req, file, cb) {
    const dir = path.join(UPLOAD_DIR, 'ratecon_tmp');
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(req, file, cb) {
    const ext = ALLOWED_DOCS[file.mimetype] ||
      ALLOWED_EXTS.find(e => e === path.extname(file.originalname).toLowerCase()) || '.bin';
    cb(null, crypto.randomBytes(16).toString('hex') + ext);
  },
});
const uploadRatecon = multer({
  storage: rateconTmp, fileFilter: docFileFilter, limits: { fileSize: MAX_FILE_BYTES },
});
router.get('/ratecon', auth.requireRoles('owner', 'editor'), (req, res) => {
  res.send(v.rateconPage(req.user, db.listDrivers(T()), req.query, {}, null));
});

// Step 1 of the upload flow: read the file, fill the form from it. The file
// is kept in ratecon_tmp and carried through as a hidden field, so the save
// step still attaches it to the load. Typed values win over parsed ones.
router.post('/ratecon/parse', auth.requireRoles('owner', 'editor'),
  uploadRatecon.single('ratecon'), async (req, res) => {
  const b = req.body || {};
  if (!req.file) return res.redirect('/ratecon?err=Pick+the+rate+con+file+first.');
  const values = {
    load_number: b.load_number || '', driver_id: b.driver_id || '',
    date: b.date || '', delivery_date: b.delivery_date || '',
    origin: b.origin || '', destination: b.destination || '',
    loaded_miles: b.loaded_miles || '', empty_miles: b.empty_miles || '',
    linehaul: b.linehaul || '', fsc: b.fsc || '', broker: b.broker || '',
    status: b.status || 'booked',
  };
  let parsed = { filled: [], fileName: req.file.originalname,
    parsed_file: path.basename(req.file.path), parsed_name: req.file.originalname, note: null };
  try {
    if (/\.pdf$/i.test(req.file.originalname) || req.file.mimetype === 'application/pdf') {
      const pdf = require('pdf-parse');
      const data = await pdf(fs.readFileSync(req.file.path));
      const out = RC.parseRateconText(data.text);
      for (const [k, v] of Object.entries(out.fields)) {
        if (!values[k]) values[k] = v;
      }
      parsed.filled = out.filled;
      if (!out.filled.length) parsed.note = 'Could not read any fields from this PDF — fill in by hand below. The file is still kept for the save step.';
    } else {
      parsed.note = 'Photos and images cannot be read automatically — fill in by hand below. The file is still kept for the save step.';
    }
  } catch (e) {
    parsed.note = 'Could not read this file — fill in by hand below. The file is still kept for the save step.';
  }
  res.send(v.rateconPage(req.user, db.listDrivers(T()), req.query, values, parsed));
});

router.post('/ratecon', auth.requireRoles('owner', 'editor'),
  uploadRatecon.single('ratecon'), (req, res) => {
  const b = req.body || {};
  const loadNumber = String(b.load_number || '').trim();
  if (!loadNumber) return res.redirect('/ratecon?err=Load+number+is+required.');
  if (!req.file && !b.parsed_file) return res.redirect('/ratecon?err=Attach+the+rate+con+file.');
  const loadedMiles = Number(b.loaded_miles) || 0;
  let linehaulC = toCents(b.linehaul);
  let fscC = b.fsc === '' || b.fsc == null ? null : toCents(b.fsc);
  // Fallback split (Tree, Nov 13 2026: $0.50/mi — was $0.65 until the
  // Nov 22 2026 fix): blank FSC + miles + a stated total -> carve the
  // FSC out of the total at the driver's profile rate. A stated FSC wins.
  const driverId = b.driver_id ? Number(b.driver_id) : null;
  if (fscC == null && loadedMiles > 0 && linehaulC > 0) {
    const split = pay.splitFallback(linehaulC, loadedMiles, pay.fscRateFor(driverId, T()));
    fscC = split.fsc_cents;
    linehaulC = split.linehaul_cents;
  }
  // This form has no notes field: on an existing load, omit notes so the
  // stored dispatch/factoring markers survive (delivery_date is stored
  // in its own column either way). Only a brand-new load gets the
  // generated 'Deliver <date>' note, as before.
  const existingLoad = db.findLoadByExternalId('load-' + loadNumber, T());
  const r = db.upsertLoad({
    external_id: 'load-' + loadNumber,
    date: b.date || D.todayStr(),
    origin: b.origin || null, destination: b.destination || null,
    loaded_miles: loadedMiles, empty_miles: Number(b.empty_miles) || 0,
    linehaul_cents: linehaulC, fsc_cents: fscC || 0,
    broker: b.broker || null,
    driver_id: driverId,
    status: b.status || 'booked',
    notes: existingLoad ? undefined
      : (b.delivery_date ? ('Deliver ' + b.delivery_date) : null),
    delivery_date: b.delivery_date || null,
  }, T());
  if (req.file) {
    const dir = path.join(UPLOAD_DIR, 'load_' + r.id);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, path.basename(req.file.path));
    fs.renameSync(req.file.path, dest);
    db.createDocument({
      load_id: r.id, doc_type: 'ratecon',
      original_name: req.file.originalname,
      stored_path: path.join('load_' + r.id, path.basename(dest)),
      mime: req.file.mimetype, size_bytes: req.file.size,
      uploaded_by: req.user.id,
    }, T());
  } else if (b.parsed_file && /^[A-Za-z0-9._-]+$/.test(b.parsed_file)) {
    // File carried over from the "Read rate con" step.
    const tmpPath = path.join(UPLOAD_DIR, 'ratecon_tmp', b.parsed_file);
    if (fs.existsSync(tmpPath)) {
      const dir = path.join(UPLOAD_DIR, 'load_' + r.id);
      fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, b.parsed_file);
      fs.renameSync(tmpPath, dest);
      const ext = path.extname(b.parsed_name || '').toLowerCase();
      db.createDocument({
        load_id: r.id, doc_type: 'ratecon',
        original_name: b.parsed_name || b.parsed_file,
        stored_path: path.join('load_' + r.id, b.parsed_file),
        mime: ext === '.pdf' ? 'application/pdf' : 'application/octet-stream',
        size_bytes: fs.statSync(dest).size,
        uploaded_by: req.user.id,
      }, T());
    }
  }
  res.redirect('/loads/' + r.id + (r.updated ? '?ok=Load+updated+with+rate+con.' : '?ok=Load+created+from+rate+con.'));
});

// ----- fleet map (owner/editor) -----
router.get('/fleet', auth.requireRoles('owner', 'editor'), (req, res) => {
  res.send(v.fleetPage(req.user));
});
router.get('/fleet/data', auth.requireRoles('owner', 'editor'), (req, res) => {
  res.json({ ok: true, trips: db.fleetSnapshot(T()), motive: db.listMotivePositions(T()) });
});

// ----- fuel discounts (RXO feed): best stops near a location -----
router.get('/fuel/near', (req, res) => {
  if (!req.user) return res.status(401).json({ ok: false, error: 'Not signed in.' });
  const lat = Number(req.query.lat), lon = Number(req.query.lon);
  const radius = Math.min(Math.max(Number(req.query.radius) || 60, 5), 150);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return res.status(400).json({ ok: false, error: 'Bad coordinates.' });
  }
  const info = db.fuelFeedInfo(T());
  if (!info.count) return res.json({ ok: true, feed_date: null, stops: [] });
  const stops = db.nearestFuelStops(lat, lon, radius, 5, T());
  res.json({ ok: true, feed_date: info.feed_date, stops });
});

router.get('/fuel', auth.requireRoles('owner', 'editor'), (req, res) => {
  const info = db.fuelFeedInfo(T());
  const FP = require('./fuelplan');
  // One card per truck: every tractor on the roster, matched against its
  // latest Motive position. Trucks with no position still get a card —
  // with an honest "no position" note instead of invented stops.
  const posByUnit = new Map(db.listMotivePositions(T()).map(p => [String(p.unit).toUpperCase(), p]));
  const seen = new Set();
  const cards = [];
  for (const t of db.listTrucks(T())) {
    if (!t.unit_number || t.type === 'trailer') continue;
    if (t.status && t.status !== 'active') continue;
    const key = String(t.unit_number).toUpperCase();
    seen.add(key);
    const p = posByUnit.get(key);
    cards.push(p ? FP.bestForTruck(db, T(), p) : {
      unit: t.unit_number, driver_name: null, place: null, recorded_at: null,
      position: null, stops: [], note: 'No current position for this truck — cannot match stops.',
    });
  }
  for (const [key, p] of posByUnit) {
    if (!seen.has(key)) cards.push(FP.bestForTruck(db, T(), p));
  }
  cards.sort((a, b) => String(a.unit).localeCompare(String(b.unit), undefined, { numeric: true }));
  // ALGO's own fuel purchase record (reconciles against Pilot's later
  // rebate/credit — Pilot has issued no discounts yet). Brand is read
  // from the expense notes where the note names one; null = not stated.
  const purchases = db.listFuelPurchases(T(), 200)
    .map(e => ({ ...e, brand: FP.brandFromNotes(e.notes) }));
  res.send(v.fuelPage(req.user, info, cards, req.query, purchases));
});

const fuelUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });router.post('/fuel/upload', auth.requireRoles('owner', 'editor'), fuelUpload.single('feed'), (req, res) => {
  if (!req.file) return res.redirect('/fuel?err=' + encodeURIComponent('No file chosen.'));
  let XLSX;
  try { XLSX = require('xlsx'); } catch (e) {
    return res.redirect('/fuel?err=' + encodeURIComponent('Spreadsheet parser unavailable on the server.'));
  }
  let rows;
  try {
    const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
  } catch (e) {
    return res.redirect('/fuel?err=' + encodeURIComponent('Could not read that spreadsheet.'));
  }
  const { geocodeCity } = require('./geocode');
  const stops = [];
  let feedDate = null, skipped = 0;
  for (const r of rows) {
    const name = String(r.TSName || r.Name || '').trim();
    const city = String(r.City || '').trim();
    const state = String(r.State || '').trim().toUpperCase();
    const pump = Number(r.PumpPrice), price = Number(r.CustomerPrice);
    if (!name || !state || !Number.isFinite(pump) || !Number.isFinite(price)) { skipped++; continue; }
    const ll = geocodeCity(city, state);
    if (!ll) { skipped++; continue; }
    const sav = Number(r.Savings);
    stops.push({
      name, location: String(r.Location || '').trim(), city, state,
      pump, price, savings: Number.isFinite(sav) ? sav : Math.round((pump - price) * 10000) / 10000,
      lat: ll[0], lon: ll[1],
    });
    let d = null;
    if (r.Date instanceof Date && !isNaN(r.Date)) d = r.Date;
    else if (Number.isFinite(Number(r.Date)) && Number(r.Date) > 20000) {
      d = new Date(Date.UTC(1899, 11, 30) + Number(r.Date) * 86400000); // Excel serial
    }
    if (d) feedDate = d.toISOString().slice(0, 10);
  }
  if (!stops.length) {
    return res.redirect('/fuel?err=' + encodeURIComponent('No usable stops found in that file — nothing was changed.'));
  }
  if (!feedDate) feedDate = new Date().toISOString().slice(0, 10);
  const n = db.replaceFuelStops(stops, feedDate, 'RXO price feed (uploaded)', T());
  res.redirect('/fuel?ok=' + encodeURIComponent(
    `Fuel feed updated: ${n} stops priced as of ${feedDate}${skipped ? ` (${skipped} rows skipped — unrecognized place or bad data)` : ''}.`));
});

// ----- load analyzer (owner/editor) -----
router.get('/analyzer', auth.requireRoles('owner', 'editor'), (req, res) => {
  res.send(v.analyzerPage(req.user, db.listDrivers(), req.query));
});

router.get('/analyzer/data', auth.requireRoles('owner', 'editor'), async (req, res) => {
  const q = req.query;
  const driver = q.driver_id ? db.getDriver(Number(q.driver_id)) : null;
  const ctx = {
    driver: driver || null,
    fuelNear: (lat, lon) => db.nearestFuelStops(lat, lon, 60, 1, T())[0] || null,
    historyLoads: db.deliveredLoadsLite(T()),
  };
  const out = await AZ.analyze({
    origin: q.origin, destination: q.destination, rate: q.rate,
    truckFrom: q.truckFrom, deadheadOverride: q.deadheadOverride,
    mpg: q.mpg, fuelPrice: q.fuelPrice, fixedPerDay: q.fixedPerDay,
    backhaulRate: q.backhaulRate, pickupDate: q.pickupDate, deliveryDate: q.deliveryDate,
  }, ctx);
  res.json(out);
});

router.post('/analyzer/create', auth.requireRoles('owner', 'editor'),
  express.urlencoded({ extended: false }), (req, res) => {
    const b = req.body;
    const id = db.saveLoad({
      date: b.date || new Date().toISOString().slice(0, 10),
      origin: b.origin || null, destination: b.destination || null,
      loaded_miles: Number(b.loaded_miles) || 0, empty_miles: Number(b.empty_miles) || 0,
      linehaul_cents: Math.round((Number(b.linehaul) || 0) * 100),
      fsc_cents: Math.round((Number(b.fsc) || 0) * 100),
      broker: b.broker || null,
      driver_id: b.driver_id ? Number(b.driver_id) : null,
      truck_id: null, status: 'booked',
      notes: b.notes || 'Created from Load Analyzer.',
    }, T());
    res.redirect(`/loads/${id}?ok=` + encodeURIComponent('Load created from analyzer.'));
  });

// ----- driver load analyzer (driver role; own pay terms, own history) -----
// Drivers who book their own loads run the numbers before they take one.
// Pay math always uses the logged-in driver's own terms — the request's
// driver_id, if any, is ignored. No load creation from this page.
router.get('/driver/analyzer', auth.requireRoles('driver'), (req, res) => {
  if (!req.user.driver_id) return res.status(403).send('No driver linked to this login.');
  res.send(v.driverAnalyzerPage(req.user, req.query));
});

router.get('/driver/analyzer/data', auth.requireRoles('driver'), async (req, res) => {
  if (!req.user.driver_id) return res.status(403).json({ ok: false, error: 'No driver linked to this login.' });
  const q = req.query;
  const ctx = {
    driver: db.getDriver(req.user.driver_id) || null,
    fuelNear: (lat, lon) => db.nearestFuelStops(lat, lon, 60, 1, T())[0] || null,
    historyLoads: db.deliveredLoadsLite(T(), req.user.driver_id),
  };
  const out = await AZ.analyze({
    origin: q.origin, destination: q.destination, rate: q.rate,
    truckFrom: q.truckFrom, deadheadOverride: q.deadheadOverride,
    mpg: q.mpg, fuelPrice: q.fuelPrice, fixedPerDay: q.fixedPerDay,
    backhaulRate: q.backhaulRate, pickupDate: q.pickupDate, deliveryDate: q.deliveryDate,
  }, ctx);
  res.json(out);
});

// Driver load detail — own loads only, with their documents.
router.get('/driver/loads/:id', auth.requireRoles('driver'), (req, res) => {
  if (!req.user.driver_id) return res.status(403).send('No driver linked to this login.');
  const load = db.getLoad(req.params.id);
  if (!load || load.driver_id !== req.user.driver_id) {
    return res.status(404).send('Not found');
  }
  res.send(v.driverLoadDetail(req.user, load, db.listDocumentsByLoad(load.id)));
});

// Driver document view/download — ONLY documents on the driver's own loads.
// 404 (not 403) so one driver can never confirm another driver's docs exist.
router.get('/driver/documents/:id', auth.requireRoles('driver'), (req, res) => {
  if (!req.user.driver_id) return res.status(403).send('No driver linked to this login.');
  const doc = db.getDocument(req.params.id);
  const load = doc && db.getLoad(doc.load_id);
  if (!doc || !load || load.driver_id !== req.user.driver_id) {
    return res.status(404).send('Not found');
  }
  serveDocument(res, doc, { download: req.query.download === '1' });
});

module.exports = router;
