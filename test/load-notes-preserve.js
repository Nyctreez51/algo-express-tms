// load-notes-preserve.js — preserve-on-omitted notes (Dec 15 2026).
// Isolated database, synthetic loads only.
//
// GET /api/v1/loads intentionally omits notes, so an upsert reconstructed
// from it (e.g. a deadhead-only backfill) must not wipe the dispatch /
// factoring markers stored in notes. Proves:
//   - API upsert with notes OMITTED preserves stored notes (and the other
//     preserve-on-undefined fields) while still updating empty_miles
//   - API upsert with a new notes string replaces them
//   - explicit null and explicit '' still clear notes
//   - db.saveLoad directly: undefined preserves, '' clears (the web edit
//     form always submits its notes textarea, '' when emptied)
// Exit 0 = pass, 1 = fail. Run: node test/load-notes-preserve.js
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tms-notes-'));
process.env.DB_PATH = path.join(tmp, 'test.db');

const db = require('../src/db');
const T = db.TENANT;

let failures = 0;
function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: ${actual}${ok ? '' : ` (expected ${expected})`}`);
}

const MARKER = 'Dispatch: Erica. NONRECOURSE factored.';

// ---- db.saveLoad directly (web-form shapes) ----
{
  const r = db.upsertLoad({
    external_id: 'load-NOTES-DB', date: '2026-12-10', origin: 'A', destination: 'B',
    loaded_miles: 500, empty_miles: 0, linehaul_cents: 100000, fsc_cents: 10000,
    broker: 'Test Broker', status: 'delivered', notes: MARKER,
    delivery_date: '2026-12-11',
  }, T);
  const base = {
    id: r.id, date: '2026-12-10', origin: 'A', destination: 'B',
    loaded_miles: 500, empty_miles: 77, linehaul_cents: 100000, fsc_cents: 10000,
    broker: 'Test Broker', status: 'delivered',
  };
  db.saveLoad({ ...base }, T); // notes undefined
  check('saveLoad undefined notes preserves', db.getLoad(r.id, T).notes, MARKER);
  check('saveLoad undefined notes still updates empty_miles', db.getLoad(r.id, T).empty_miles, 77);
  db.saveLoad({ ...base, notes: '' }, T); // emptied web textarea
  check("saveLoad '' notes clears", db.getLoad(r.id, T).notes, null);
  db.saveLoad({ ...base, notes: MARKER }, T);
  db.saveLoad({ ...base, notes: null }, T);
  check('saveLoad null notes clears', db.getLoad(r.id, T).notes, null);
  // A brand-new load with no notes at all inserts cleanly with null notes.
  const n = db.upsertLoad({
    external_id: 'load-NOTES-NEW', date: '2026-12-10', origin: 'A', destination: 'B',
    loaded_miles: 10, empty_miles: 0, linehaul_cents: 1000, fsc_cents: 0,
    broker: 'Test Broker', status: 'booked',
  }, T);
  check('insert with omitted notes is null', db.getLoad(n.id, T).notes, null);
}

// ---- API route: POST /api/v1/loads/upsert ----
async function apiTests() {
  const express = require('express');
  const app = express();
  app.use('/', require('../src/routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = db.createApiKey(T, 'test');
  const upsert = async (body) => (await fetch(base + '/api/v1/loads/upsert', {
    method: 'POST',
    headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })).json();
  const payload = (extra) => ({
    external_id: 'load-NOTES-API', date: '2026-12-10',
    origin: 'Atlanta, GA', destination: 'Savannah, GA',
    loaded_miles: 250, empty_miles: 0, linehaul: 1000, fuel_surcharge: 100,
    broker: 'Test Broker', status: 'delivered', ...extra,
  });
  const stored = () => db.findLoadByExternalId('load-NOTES-API', T);
  try {
    let r = await upsert(payload({
      notes: MARKER, delivery_date: '2026-12-11', detention: 50,
      broker_contact_name: 'Test Contact',
    }));
    check('API insert ok', r.ok, true);
    check('API insert notes stored', stored().notes, MARKER);

    // The deadhead-backfill shape: everything GET returns, new
    // empty_miles, and NO notes / contacts / delivery_date / detention keys.
    r = await upsert(payload({ empty_miles: 123 }));
    check('API omitted-notes upsert updated', r.updated, true);
    check('API omitted notes preserved', stored().notes, MARKER);
    check('API omitted-notes upsert set empty_miles', stored().empty_miles, 123);
    check('API omitted delivery_date preserved', stored().delivery_date, '2026-12-11');
    check('API omitted detention preserved', stored().detention_cents, 5000);
    check('API omitted broker contact preserved', stored().broker_contact_name, 'Test Contact');

    r = await upsert(payload({ empty_miles: 123, notes: 'Replacement note.' }));
    check('API new notes replace', stored().notes, 'Replacement note.');
    r = await upsert(payload({ empty_miles: 124 }));
    check('API omitted notes preserve the replacement', stored().notes, 'Replacement note.');

    r = await upsert(payload({ empty_miles: 124, notes: null }));
    check('API explicit null notes clear', stored().notes, null);
    r = await upsert(payload({ empty_miles: 124, notes: MARKER }));
    r = await upsert(payload({ empty_miles: 124, notes: '' }));
    check("API explicit '' notes clear", stored().notes, null);
  } finally {
    server.close();
  }
}

apiTests().then(() => {
  console.log(failures ? `\n*** LOAD-NOTES TEST FAILED: ${failures} check(s) ***`
    : '\n*** LOAD-NOTES TEST PASSED — all checks ***');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failures ? 1 : 0);
}).catch(e => { console.error(e); process.exit(1); });
