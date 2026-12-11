// settlement-auto-update.js — pending (booked / in-transit) loads on
// draft settlements, Dec 11 2026. Isolated database, synthetic drivers.
//
// Proves, through src/pay.js and the X-API-Key routes:
//   - a booked load appears as PENDING with projected pay, never in
//     gross / pay / net / YTD, and the page/API need no refresh step
//   - delivering it moves it to payable
//   - a pending exception (no FSC split) shows $0 + reason and does NOT
//     block finalizing; finalizing stamps payable lines only
//   - a finalized week is frozen with no pending, and a stamped load
//     never rolls into a later week
//   - cancelled / no-delivery-date / other-week loads are excluded
//   - week input snaps to Friday; the API requires the key and returns
//     no contact/notes/credential fields
// Exit 0 = pass, 1 = fail. Run: node test/settlement-auto-update.js
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tms-auto-'));
process.env.DB_PATH = path.join(tmp, 'test.db');

const db = require('../src/db');
const pay = require('../src/pay');
const D = require('../src/dates');
const T = db.TENANT;

let failures = 0;
function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: ${actual}${ok ? '' : ` (expected ${expected})`}`);
}

// Week under test: Friday 2026-12-11 through Thursday 2026-12-17.
const WEEK = '2026-12-11', NEXT = '2026-12-18';

function makeDriver(name, payType, pct) {
  const id = Number(db.saveDriver({ name, pay_pct: pct, pay_type: 'percent', status: 'active' }, T));
  db.db.prepare(`INSERT INTO driver_pay_profiles
    (tenant_id, driver_id, pay_type, pay_pct, effective_from) VALUES (?,?,?,?, '2026-01-01')`)
    .run(T, id, payType, pct);
  return id;
}
const a = makeDriver('Test Gross Driver', 'percent_gross', 30);
const b = makeDriver('Test Linehaul Driver', 'percent_linehaul', 25);
const c = makeDriver('Test Pending Only Driver', 'percent_gross', 30);

const insLoad = db.db.prepare(`INSERT INTO loads
  (tenant_id, external_id, date, origin, destination, loaded_miles, empty_miles,
   linehaul_cents, fsc_cents, broker, driver_id, status, delivery_date)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
function load(driverId, ext, pickup, delivery, lh, fsc, status) {
  return Number(insLoad.run(T, 'load-' + ext, pickup, 'A', 'B', 500, 0, lh, fsc,
    'Test Broker', driverId, status, delivery).lastInsertRowid);
}
const setStatus = (id, s) => db.db.prepare('UPDATE loads SET status = ? WHERE id = ?').run(s, id);

// ---------- week normalization ----------
check('Thursday snaps to its Friday', D.normalizeWeekStart('2026-12-17'), WEEK);
check('Friday stays itself', D.normalizeWeekStart(WEEK), WEEK);
check('Impossible date rejected', D.normalizeWeekStart('2026-02-31'), null);
check('Garbage rejected', D.normalizeWeekStart('next friday'), null);

// ---------- booked = pending, not net ----------
load(a, 'A-DELIVERED', '2026-12-12', '2026-12-14', 100000, 0, 'delivered');
const aBooked = load(a, 'A-BOOKED', '2026-12-15', '2026-12-16', 200000, 0, 'booked');
load(a, 'A-NEXT-WEEK', '2026-12-17', '2026-12-18', 300000, 0, 'in_transit');
load(a, 'A-CANCELLED', '2026-12-12', '2026-12-15', 999900, 0, 'cancelled');
load(a, 'A-CANCELED', '2026-12-12', '2026-12-15', 999900, 0, 'canceled');
const aNoDate = load(a, 'A-NO-DATE', '2026-12-12', null, 500000, 0, 'booked');
load(a, 'A-STALE', '2026-12-08', '2026-12-10', 500000, 0, 'booked'); // prior week, undelivered

let s = pay.buildSettlement(a, WEEK, T);
check('A payable loads', s.loads, 1);
check('A gross excludes pending', s.gross_cents, 100000);
check('A pay excludes pending', s.pay_cents, 30000);
check('A NET excludes pending', s.net_cents, 30000);
check('A YTD excludes pending', s.ytd_pay_cents, 30000);
check('A pending count (booked only)', s.pending_loads, 1);
check('A pending gross', s.pending_gross_cents, 200000);
check('A pending projected pay (30% of gross)', s.pending_pay_cents, 60000);
check('A pending line status', s.pending_lines[0].status, 'booked');
check('A exceptions empty', s.exceptions.length, 0);

let info = pay.settlementInfoForLoad(db.getLoad(aBooked, T), T);
check('Booked load info: status', info.settlement_status, 'pending');
check('Booked load info: week', info.settlement_week, WEEK);
info = pay.settlementInfoForLoad(db.getLoad(aNoDate, T), T);
check('No delivery_date: excluded', info.settlement_status, 'excluded');
check('No delivery_date: week never guessed', info.settlement_week, null);

// ---------- delivered moves pending -> payable ----------
setStatus(aBooked, 'delivered');
s = pay.buildSettlement(a, WEEK, T);
check('A after delivery: payable loads', s.loads, 2);
check('A after delivery: NET', s.net_cents, 90000);
check('A after delivery: pending empty', s.pending_loads, 0);
info = pay.settlementInfoForLoad(db.getLoad(aBooked, T), T);
check('Delivered load info: payable', info.settlement_status, 'payable');

// ---------- pending exception never blocks finalize ----------
const bDelivered = load(b, 'B-DELIVERED', '2026-12-13', '2026-12-15', 400000, 100000, 'delivered');
const bBooked = load(b, 'B-BOOKED-NOSPLIT', '2026-12-15', '2026-12-16', 100000, 0, 'booked');
s = pay.buildSettlement(b, WEEK, T);
check('B pay (25% of linehaul)', s.pay_cents, 100000);
check('B pending count', s.pending_loads, 1);
check('B pending gross still shown', s.pending_gross_cents, 100000);
check('B pending projected pay $0 on exception', s.pending_pay_cents, 0);
check('B pending reason', s.pending_lines[0].exception, 'no FSC split on file');
check('B payable exceptions empty', s.exceptions.length, 0);

const fin = pay.finalizeSettlement(b, WEEK, T);
check('B finalize succeeds despite pending exception', !!fin.settlement && !fin.error, true);
s = pay.buildSettlement(b, WEEK, T);
check('B finalized status', s.status, 'finalized');
check('B finalized NET unchanged', s.net_cents, 100000);
check('B finalized pending frozen empty', s.pending_loads, 0);
check('B delivered load stamped', db.getLoad(bDelivered, T).settlement_id != null, true);
check('B booked load NOT stamped', db.getLoad(bBooked, T).settlement_id, null);
info = pay.settlementInfoForLoad(db.getLoad(bDelivered, T), T);
check('Stamped load info: excluded', info.settlement_status, 'excluded');
check('Stamped load info: paid week', info.settlement_week, WEEK);

// ---------- finalized load never rolls; undelivered is not lost ----------
s = pay.buildSettlement(b, NEXT, T);
check('B next week: stamped load never rolls in', s.lines.length, 0);
check('B next week: stale undelivered not pending', s.pending_loads, 0);
setStatus(bBooked, 'delivered'); // delivers late, still no split
s = pay.buildSettlement(b, NEXT, T);
check('B next week: late delivery surfaces as payable exception', s.exceptions.length, 1);
check('B next week: exception load not paid', s.lines.length, 0);

// ---------- pending alone is not finalizable ----------
load(c, 'C-BOOKED', '2026-12-14', '2026-12-16', 100000, 0, 'booked');
check('C finalize refused (nothing payable)', !!pay.finalizeSettlement(c, WEEK, T).error, true);
check('C still draft with pending', pay.buildSettlement(c, WEEK, T).pending_loads, 1);

// ---------- UI: pending labeled, escrow date defaults to the week ----------
{
  const v = require('../src/views');
  const html = v.settlementsPage({ role: 'owner', email: 't@example.com' }, WEEK, [WEEK], [{
    id: c, name: 'Test Pending Only Driver', loads: 0, miles: 0, gross: 0, pay: 0,
    pay_basis: '30% of gross', ytd_pay: 0, escrow_withheld: 0, escrow_balance: 0,
    adjustments: 0, net: 0, status: 'draft', exceptions: [],
    pending_loads: 1, pending_gross: 100000, pending_pay: 30000,
    pending_lines: [{ load_id: 1, external_id: 'load-C-BOOKED', status: 'booked',
      delivery_date: '2026-12-16', exception: null }],
  }], {});
  check('UI pending column labeled not in net due', html.includes('Pending (not in net due)'), true);
  check('UI shows pending count + projected pay',
    html.includes('1 load(s)') && html.includes('projected pay $300.00'), true);
  check('UI escrow date defaults to selected Friday',
    html.includes(`type="date" name="date" value="${WEEK}"`), true);
}

// ---------- API: auth, normalization, auto-update, field list ----------
async function apiTests() {
  const express = require('express');
  const app = express();
  app.use('/', require('../src/routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = db.createApiKey(T, 'test');
  const get = (p, k) => fetch(base + p, { headers: k ? { 'X-API-Key': k } : {} });
  try {
    check('API without key: 401', (await get('/api/v1/settlements')).status, 401);
    check('API bad week: 400', (await get('/api/v1/settlements?week=2026-02-31', key)).status, 400);

    let r = await (await get('/api/v1/settlements?week=2026-12-17', key)).json();
    check('API Thursday week snaps to Friday', r.week_start, WEEK);
    check('API week_end', r.week_end, '2026-12-17');
    check('API C pending before upsert',
      r.settlements.find(x => x.driver_id === c).pending_loads, 1);

    // A load added through the sync API shows up on the very next read.
    const up = await (await fetch(base + '/api/v1/loads/upsert', {
      method: 'POST',
      headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        external_id: 'load-C-API-BOOKED', date: '2026-12-15',
        delivery_date: '2026-12-17', status: 'booked',
        driver: 'Test Pending Only Driver', linehaul: 1000, fuel_surcharge: 0,
        loaded_miles: 400, origin: 'A', destination: 'B', broker: 'Test Broker',
      }),
    })).json();
    check('Upsert response: settlement_status', up.settlement_status, 'pending');
    check('Upsert response: settlement_week', up.settlement_week, WEEK);
    r = await (await get('/api/v1/settlements?week=' + WEEK, key)).json();
    const cs = r.settlements.find(x => x.driver_id === c);
    check('API C pending auto-updated', cs.pending_loads, 2);
    check('API C net still $0 (nothing delivered)', cs.net_cents, 0);

    const loads = await (await get('/api/v1/loads?from=2026-12-11&to=2026-12-17', key)).json();
    const row = loads.loads.find(l => l.external_id === 'load-C-API-BOOKED');
    check('Loads API returns the booked load', !!row, true);
    check('Loads API gross_cents', row.gross_cents, 100000);
    check('Loads API settlement_status', row.settlement_status, 'pending');
    check('Loads API: no notes field', 'notes' in row, false);
    check('Loads API: no broker contact email', 'broker_contact_email' in row, false);
    check('Loads API: no tenant field', 'tenant_id' in row, false);
    check('Loads API: cancelled load marked excluded',
      loads.loads.find(l => l.external_id === 'load-A-CANCELLED').settlement_status, 'excluded');
    check('Loads API bad range: 400',
      (await get('/api/v1/loads?from=2026-12-17&to=2026-12-11', key)).status, 400);
  } finally {
    server.close();
  }
}

apiTests().then(() => {
  console.log(failures ? `\n*** AUTO-UPDATE TEST FAILED: ${failures} check(s) ***`
    : '\n*** AUTO-UPDATE TEST PASSED — all checks ***');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failures ? 1 : 0);
}).catch(e => { console.error(e); process.exit(1); });
