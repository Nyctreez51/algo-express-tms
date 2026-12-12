// historical-revenue.js — Eddie Miles February-July 2026 aggregate
// (Tree, Dec 12 2026). Isolated database, one synthetic delivered load.
//
// Proves the aggregate is NOT a load:
//  - seeded once, idempotent on every boot, 35% computed pay rounded
//    half up in cents, no driver row created
//  - YTD / Reports / Money revenue rises by exactly the aggregate when
//    the range fully covers the period, and by nothing on a partial
//    overlap (an aggregate is never allocated across months)
//  - settlements, factoring, load counts, miles, per-mile figures and
//    profit nets are byte-identical with and without it
//  - the record is visible on Reports and through the read API
// Exit 0 = pass, 1 = fail. Run: node test/historical-revenue.js
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tms-historical-'));
process.env.DB_PATH = path.join(tmp, 'test.db');

const db = require('../src/db');
const pay = require('../src/pay');
const reports = require('../src/reports');
const money = require('../src/money');
const FACT = require('../src/factoring');
const T = db.TENANT;
const AMOUNT = 13756170;          // $137,561.70
const COMPUTED_PAY = 4814660;     // 35%: 4,814,659.5c rounded half up
const YTD = { from: '2026-01-01', to: '2026-12-12' };

let failures = 0;
function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: ${actual}${ok ? '' : ` (expected ${expected})`}`);
}

// Boot seed landed before any test data.
check('boot seeds exactly one record', db.listHistoricalRevenue(T).length, 1);

// Synthetic fleet: AL2021, one active driver, one delivered load, one expense.
const truckId = Number(db.saveTruck({ unit_number: 'AL2021', type: 'tractor', status: 'active' }, T));
const otherTruck = Number(db.saveTruck({ unit_number: '5105', type: 'tractor', status: 'active' }, T));
const driverId = Number(db.saveDriver({ name: 'Test Driver', pay_pct: 30, status: 'active' }, T));
db.db.prepare(`INSERT INTO driver_pay_profiles
  (tenant_id, driver_id, pay_type, pay_pct, effective_from) VALUES (?,?,?,?, '2026-01-01')`)
  .run(T, driverId, 'percent_gross', 30);
db.db.prepare(`INSERT INTO loads
  (tenant_id, external_id, date, origin, destination, loaded_miles, empty_miles,
   linehaul_cents, fsc_cents, broker, driver_id, truck_id, status, delivery_date)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  .run(T, 'load-HIST-1', '2026-10-12', 'A', 'B', 500, 0, 90000, 10000,
    'Test Broker', driverId, truckId, 'delivered', '2026-10-13');
db.db.prepare(`INSERT INTO expenses (tenant_id, date, truck_id, category, amount_cents)
  VALUES (?,?,?,?,?)`).run(T, '2026-10-13', truckId, 'fuel', 20000);

// Baseline with the aggregate removed (isolated DB only), then re-seed.
db.db.prepare('DELETE FROM historical_revenue WHERE tenant_id = ?').run(T);
const week = '2026-10-09'; // Friday week holding the Oct 13 delivery
const before = {
  pl: reports.profitAndLoss(YTD),
  money: money.moneyData(YTD).summary,
  settlement: JSON.stringify(pay.buildSettlement(driverId, week, T)),
  factoring: FACT.listInvoices(T).length,
  loads: db.db.prepare('SELECT COUNT(*) AS n FROM loads WHERE tenant_id = ?').get(T).n,
};

db.seedHistoricalRevenue(T);
db.seedHistoricalRevenue(T); // second boot
const rows = db.listHistoricalRevenue(T);
check('idempotent: still one record', rows.length, 1);
const r = rows[0];
check('driver', r.driver_name, 'Eddie Miles');
check('truck unit', r.truck_unit, 'AL2021');
check('truck linked', r.truck_id, truckId);
check('carrier', r.carrier, 'HILCO Liquid Transportation');
check('period label', r.period_label, 'February-July 2026');
check('amount cents', r.amount_cents, AMOUNT);
check('pay rate', r.pay_pct, 35);
check('computed pay cents (half up)', r.computed_pay_cents, COMPUTED_PAY);
check('no Eddie driver row', !!db.findDriverByName('Eddie Miles', T), false);

// Revenue totals: exactly the aggregate, nothing else moves.
const pl = reports.profitAndLoss(YTD);
check('Reports gross += aggregate exactly', pl.gross - before.pl.gross, AMOUNT);
check('Reports load gross unchanged', pl.loadGross, before.pl.gross);
check('Reports historical line', pl.historicalRevenue, AMOUNT);
check('Reports computed pay memo', pl.historicalComputedPay, COMPUTED_PAY);
check('Reports load count unchanged', pl.loads, before.pl.loads);
check('Reports driver pay unchanged', pl.driverPay, before.pl.driverPay);
check('Reports net after pay unchanged', pl.netAfterPay, before.pl.netAfterPay);
check('Reports operating net unchanged', pl.netAfterAll, before.pl.netAfterAll);

const m = money.moneyData(YTD).summary;
check('Money revenue += aggregate exactly', m.revenue - before.money.revenue, AMOUNT);
check('Money loads unchanged', m.loads, before.money.loads);
check('Money miles unchanged', m.miles, before.money.miles);
check('Money revenue/mile unchanged', m.revenuePerMile, before.money.revenuePerMile);
check('Money cost/mile unchanged', m.costPerMile, before.money.costPerMile);
check('Money profit/mile unchanged', m.profitPerMile, before.money.profitPerMile);
check('Money net unchanged', m.net, before.money.net);
check('Money margin unchanged', m.marginPct, before.money.marginPct);
check('Money AL2021 filter includes it',
  money.moneyData({ ...YTD, truck: String(truckId) }).summary.historicalRevenue, AMOUNT);
check('Money other-truck filter excludes it',
  money.moneyData({ ...YTD, truck: String(otherTruck) }).summary.historicalRevenue, 0);

// Partial overlap counts nothing: no invented monthly allocation.
check('February alone counts nothing',
  db.historicalRevenueForRange('2026-02-01', '2026-02-28', {}, T).revenue, 0);
check('range ending inside period counts nothing',
  db.historicalRevenueForRange('2026-01-01', '2026-07-30', {}, T).revenue, 0);
check('exact period counts it once',
  db.historicalRevenueForRange('2026-02-01', '2026-07-31', {}, T).revenue, AMOUNT);
check('later year counts nothing',
  db.historicalRevenueForRange('2027-01-01', '2027-12-31', {}, T).revenue, 0);

// Settlements / factoring / dispatch records untouched.
check('settlement identical', JSON.stringify(pay.buildSettlement(driverId, week, T)), before.settlement);
check('factoring invoices unchanged', FACT.listInvoices(T).length, before.factoring);
check('load rows unchanged',
  db.db.prepare('SELECT COUNT(*) AS n FROM loads WHERE tenant_id = ?').get(T).n, before.loads);
check('no settlement rows created',
  db.db.prepare('SELECT COUNT(*) AS n FROM settlements WHERE tenant_id = ?').get(T).n, 0);

// UI + API
async function httpTests() {
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const auth = require('../src/auth');
  const app = express();
  app.use(cookieParser());
  app.use(auth.loadSession);
  app.use('/', require('../src/routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(x => server.on('listening', x));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const id = db.createUser({ email: 'owner@example.com', passwordHash: 'x', role: 'owner' });
    const token = db.newSessionToken();
    db.createSession(token, id, 1);
    const cookie = `tms_session=${token}`;
    const html = await (await fetch(
      `${base}/reports?from=${YTD.from}&to=${YTD.to}`, { headers: { cookie } })).text();
    check('Reports shows Eddie', html.includes('Eddie Miles'), true);
    check('Reports shows AL2021 / HILCO',
      html.includes('AL2021') && html.includes('HILCO Liquid Transportation'), true);
    check('Reports labels it not a settlement', html.includes('not a settlement'), true);
    check('Reports shows gross and computed pay',
      html.includes('$137,561.70') && html.includes('$48,146.60'), true);

    // Dashboard YTD card carries it while 2026 is the current year.
    const today = require('../src/dates').todayStr();
    if (today >= '2026-07-31' && today <= '2026-12-31') {
      const dash = await (await fetch(`${base}/dashboard`, { headers: { cookie } })).text();
      check('Dashboard YTD incl. historical', dash.includes('incl. $137,561.70 historical'), true);
      check('Dashboard shows Eddie record', dash.includes('Eddie Miles'), true);
    }

    const key = db.createApiKey(T, 'test');
    const unauth = await fetch(`${base}/api/v1/historical-revenue`);
    check('API requires key', unauth.status, 401);
    const api = await (await fetch(`${base}/api/v1/historical-revenue`,
      { headers: { 'X-API-Key': key } })).json();
    check('API returns one record', api.historical_revenue.length, 1);
    check('API amount', api.historical_revenue[0].amount_cents, AMOUNT);
    check('API carries no tenant field', 'tenant_id' in api.historical_revenue[0], false);
  } finally {
    server.close();
  }
}

httpTests().then(() => {
  console.log(failures ? `\n*** HISTORICAL REVENUE TEST FAILED: ${failures} check(s) ***`
    : '\n*** HISTORICAL REVENUE TEST PASSED — all checks ***');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failures ? 1 : 0);
}).catch(e => { console.error(e); process.exit(1); });
