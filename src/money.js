// Money page aggregations (PackMule-style "Your business totals", Nov 30 2026).
// READ-ONLY reporting math. Revenue = gross (linehaul + FSC) on DELIVERED
// loads, the same basis as the Reports hub (src/performance.js). Expenses =
// recorded expense rows. Payments = FINALIZED settlements only (frozen
// truth, as paid). This module never computes driver pay and never touches
// src/pay.js or any settlement logic.
'use strict';

const db = require('./db');
const perf = require('./performance');

const T = () => db.TENANT;

function moneyData(q) {
  const { from, to } = perf.resolveRange(q);
  const truckId = /^\d+$/.test(q.truck || '') ? Number(q.truck) : null;
  // truckId is regex-validated numeric before interpolation (same pattern
  // as performance.js); null means "all trucks".
  const truckSql = truckId ? ` AND truck_id = ${truckId}` : '';
  const truckSqlE = truckId ? ` AND e.truck_id = ${truckId}` : '';

  // Revenue + per-mile base from delivered loads in range. Loads with no
  // miles recorded are excluded from the per-mile base only — their gross
  // still counts in Total Revenue — and the coverage is reported so the
  // view can footnote it.
  const lr = db.db.prepare(
    `SELECT COUNT(*) AS loads,
       COALESCE(SUM(linehaul_cents + fsc_cents),0) AS gross,
       COALESCE(SUM(CASE WHEN (loaded_miles + empty_miles) > 0 THEN 1 ELSE 0 END),0) AS loads_with_miles,
       COALESCE(SUM(CASE WHEN (loaded_miles + empty_miles) > 0
                     THEN loaded_miles + empty_miles ELSE 0 END),0) AS miles
     FROM loads
     WHERE tenant_id = ? AND status = 'delivered' AND date >= ? AND date <= ?${truckSql}`
  ).get(T(), from, to);

  const expTotal = db.db.prepare(
    `SELECT COALESCE(SUM(amount_cents),0) AS total FROM expenses
     WHERE tenant_id = ? AND date >= ? AND date <= ?${truckSql}`
  ).get(T(), from, to).total;

  // Historical aggregates count in Total Revenue only when the range
  // fully covers their period (and the truck filter matches). Net,
  // margin and every per-mile figure stay on delivered loads: the
  // aggregate has no miles and its period costs are incomplete, so
  // putting it in profit or per-mile math would invent margin.
  const historical = db.historicalRevenueForRange(from, to, { truckId }, T());
  const loadRevenue = lr.gross || 0;
  const revenue = loadRevenue + historical.revenue;
  const net = loadRevenue - expTotal;
  const miles = lr.miles || 0;
  const summary = {
    loads: lr.loads || 0,
    loadRevenue,
    historicalRevenue: historical.revenue,
    historicalRows: historical.rows,
    revenue,
    expenses: expTotal,
    net,
    marginPct: loadRevenue > 0 ? (net / loadRevenue) * 100 : 0,
    miles,
    loadsWithMiles: lr.loads_with_miles || 0,
    revenuePerMile: miles > 0 ? loadRevenue / miles / 100 : 0,
    costPerMile: miles > 0 ? expTotal / miles / 100 : 0,
    profitPerMile: miles > 0 ? net / miles / 100 : 0,
  };

  // Expenses tab: every recorded expense row in the filtered range/truck.
  const expenseRows = db.db.prepare(
    `SELECT e.*, COALESCE(t.unit_number, (t.year || ' ' || t.make || ' ' || t.model)) AS truck_label
     FROM expenses e LEFT JOIN trucks t ON t.id = e.truck_id
     WHERE e.tenant_id = ? AND e.date >= ? AND e.date <= ?${truckSqlE}
     ORDER BY e.date DESC, e.id DESC`
  ).all(T(), from, to);

  // Payments tab: finalized settlements whose pay week (Friday week_start)
  // starts in range — same basis as the Reports pay summary. Settlements
  // are per driver, not per truck, so the truck filter does not apply.
  const paymentRows = db.db.prepare(
    `SELECT s.*, d.name AS driver_name
     FROM settlements s JOIN drivers d ON d.id = s.driver_id
     WHERE s.tenant_id = ? AND s.status = 'finalized'
       AND s.week_start >= ? AND s.week_start <= ?
     ORDER BY s.week_start DESC, d.name`
  ).all(T(), from, to);
  const paymentsTotal = paymentRows.reduce((s, r) => s + (r.net_cents || 0), 0);

  return {
    from, to, truckId, summary, expenseRows,
    payments: { rows: paymentRows, totalNet: paymentsTotal },
  };
}

module.exports = { moneyData };
