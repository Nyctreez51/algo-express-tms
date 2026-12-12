// agents-bulk-scans.js — bulk approvals + Run scans (Tree, Dec 12 2026).
// Isolated database, synthetic proposals only. Proves:
//  - Approve all / approve selected / reject selected go through the same
//    per-proposal gate, with a server-rendered confirmation count first
//  - hard-gated kinds (settlement drafts, factoring submits, outbound
//    messages, WEST SAFETY posts) are skipped in bulk approval and stay
//    pending for individual review; approving never executes
//  - idempotency: already-decided proposals are never re-decided
//  - owner-only routes; shift log per proposal plus a bulk summary
//  - Run scans: existing Finance + Safety scans, propose-only even when a
//    kind is configured auto-apply, deduped, kill switch refuses
// Exit 0 = pass, 1 = fail. Run: node test/agents-bulk-scans.js
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tms-agents-'));
process.env.DB_PATH = path.join(tmp, 'test.db');

const db = require('../src/db');
const AG = require('../src/agents');
const T = db.TENANT;

let failures = 0;
function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: ${actual}${ok ? '' : ` (expected ${expected})`}`);
}
const status = id => AG.getAction(id, T).status;
const mk = (agent, kind, summary) =>
  AG.propose({ agent, kind, summary, payload: {} }, T).action.id;

// ---------- approve all: gated skipped, nothing executed ----------
const a = mk('finance', 'pod_flag', 'A pod flag');
const b = mk('safety', 'safety_task', 'B safety task');
const c = mk('finance', 'settlement_draft', 'C settlement draft');
const d = mk('operations', 'outbound_message', 'D outbound message');

let plan = AG.bulkPlan('approve_all', [], T);
check('approve_all plan targets', plan.targets.map(x => x.id).join(','), `${a},${b}`);
check('approve_all plan skips both gated', plan.skipped.length, 2);
check('gated skip reason names the gate',
  /approval-required forever/.test(plan.skipped[0].reason), true);

let r = AG.bulkDecide('approve_all', plan.ids, 'owner@example.com', T);
check('approve_all approved', r.approved, 2);
check('approve_all skipped', r.skipped.length, 2);
check('A approved, NOT applied (execution is separate)', status(a), 'approved');
check('B approved', status(b), 'approved');
check('C settlement draft still pending', status(c), 'proposed');
check('D outbound still pending', status(d), 'proposed');

// ---------- idempotency ----------
r = AG.bulkDecide('approve_all', plan.ids, 'owner@example.com', T);
check('repeat bulk approves nothing', r.approved, 0);
check('repeat bulk skips all four', r.skipped.length, 4);
check('A unchanged', status(a), 'approved');

// ---------- select: approve selected, reject selected ----------
const e = mk('finance', 'pod_flag', 'E');
const f = mk('safety', 'safety_task', 'F');
const g = mk('operations', 'log_annotation', 'G');
r = AG.bulkDecide('approve_selected', [e, g, g, 'x', 99999], 'owner@example.com', T);
check('approve_selected approved (dupes/garbage ignored)', r.approved, 2);
check('approve_selected missing id skipped', r.skipped.length, 1);
check('F untouched by selection', status(f), 'proposed');
r = AG.bulkDecide('reject_selected', [f, c], 'owner@example.com', T);
check('reject_selected rejected (gated reject is safe)', r.rejected, 2);
check('F rejected', status(f), 'rejected');
check('C rejected', status(c), 'rejected');
check('empty selection refused', AG.bulkPlan('approve_selected', [], T).ok, false);
check('unknown action refused', AG.bulkPlan('execute_all', [a], T).ok, false);

// Gated kinds still work the individual way — bulk added a safeguard,
// it did not remove Tree's own approval.
check('gated D individually approvable', AG.approve(d, 'owner@example.com', T).ok, true);

// Shift log: per-proposal decisions plus bulk summaries.
const log = AG.listLog({ limit: 300 }, T);
check('per-proposal approved log for A',
  log.some(x => x.action_id === a && x.event === 'approved'), true);
check('bulk summary logged',
  log.some(x => /Bulk approve_all .*approved 2, rejected 0, skipped 2/.test(x.detail || '')), true);

// ---------- UI ----------
const h = mk('finance', 'pod_flag', 'H waiting');
{
  const v = require('../src/views');
  const html = v.agentsPage({ role: 'owner', email: 'o@example.com' }, {
    agentsMeta: AG.AGENTS, pending: AG.listActions({ status: 'proposed' }, T),
    recent: [], enabled: true, autoApply: {}, hardGated: AG.HARD_GATED_KINDS,
    knownKinds: ['pod_flag'],
  }, {});
  check('UI Run scans button', html.includes('action="/agents/run-scans"') && html.includes('>Run scans</button>'), true);
  check('UI Approve all with count', html.includes('Approve all (1)'), true);
  check('UI approve/reject selected', html.includes('Approve selected') && html.includes('Reject selected'), true);
  check('UI checkbox for H', html.includes(`type="checkbox" name="ids" value="${h}"`), true);
  check('UI individual buttons via formaction', html.includes(`formaction="/agents/actions/${h}/approve"`), true);
}

// ---------- routes: owner-only, confirmation first, scans ----------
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
  const session = (email, role) => {
    const id = db.createUser({ email, passwordHash: 'x', role });
    const token = db.newSessionToken();
    db.createSession(token, id, 1);
    return `tms_session=${token}`;
  };
  const owner = session('owner@example.com', 'owner');
  const editor = session('editor@example.com', 'editor');
  const post = (p, cookie, body) => fetch(base + p, {
    method: 'POST', redirect: 'manual',
    headers: { cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body ? body.toString() : '',
  });
  try {
    check('non-owner bulk: 403',
      (await post('/agents/actions/bulk', editor, new URLSearchParams({ action: 'approve_all', confirmed: '1' }))).status, 403);
    check('non-owner run-scans: 403', (await post('/agents/run-scans', editor)).status, 403);
    check('H untouched by non-owner', status(h), 'proposed');

    // Confirmation page first: count shown, nothing decided.
    let res = await post('/agents/actions/bulk', owner, new URLSearchParams({ action: 'approve_all' }));
    const html = await res.text();
    check('confirm page shows count', html.includes('Approve 1 proposal?'), true);
    check('confirm page lists H', html.includes('H waiting'), true);
    check('nothing decided before confirm', status(h), 'proposed');

    const body = new URLSearchParams({ action: 'approve_all', confirmed: '1' });
    body.append('ids', String(h));
    res = await post('/agents/actions/bulk', owner, body);
    check('confirmed bulk redirects with result',
      decodeURIComponent(res.headers.get('location') || '').includes('approved 1, rejected 0, skipped 0'), true);
    check('H approved via route', status(h), 'approved');

    // Run scans: a delivered load with no POD and no delivery date.
    db.db.prepare(`INSERT INTO loads (tenant_id, external_id, date, origin, destination,
      loaded_miles, empty_miles, linehaul_cents, fsc_cents, broker, status, delivery_date)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL)`)
      .run(T, 'load-SCAN-1', '2026-12-10', 'A', 'B', 100, 0, 100000, 0, 'Test Broker', 'delivered');
    AG.setAutoApply('pod_flag', true); // scan must STILL only propose
    res = await post('/agents/run-scans', owner);
    check('run-scans result counts',
      decodeURIComponent(res.headers.get('location') || '')
        .includes('Finance 1 new / 0 already pending, Safety 1 new / 0 already pending'), true);
    const scanRows = AG.listActions({ status: 'proposed' }, T);
    check('scan proposals pending, none auto-applied', scanRows.length, 2);
    check('pod_flag proposed despite auto-apply config',
      scanRows.some(x => x.kind === 'pod_flag'), true);

    res = await post('/agents/run-scans', owner);
    check('second scan deduped',
      decodeURIComponent(res.headers.get('location') || '')
        .includes('Finance 0 new / 1 already pending, Safety 0 new / 1 already pending'), true);
    check('still exactly two pending', AG.listActions({ status: 'proposed' }, T).length, 2);
    check('run scans shift-logged',
      AG.listLog({ limit: 300 }, T).some(x => /Run scans by owner@example.com/.test(x.detail || '')), true);

    // Kill switch refuses scans (bulk button and per-agent alike).
    AG.setAgentsEnabled(false);
    res = await post('/agents/run-scans', owner);
    check('kill switch: run-scans refused',
      decodeURIComponent(res.headers.get('location') || '').includes('kill switch'), true);
    check('kill switch: per-agent scan refused', !!AG.runScan('finance', T).error, true);
    check('kill switch: no new proposals', AG.listActions({ status: 'proposed' }, T).length, 2);
    AG.setAgentsEnabled(true);
    AG.setAutoApply('pod_flag', false);
  } finally {
    server.close();
  }
}

httpTests().then(() => {
  console.log(failures ? `\n*** AGENTS BULK/SCANS TEST FAILED: ${failures} check(s) ***`
    : '\n*** AGENTS BULK/SCANS TEST PASSED — all checks ***');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failures ? 1 : 0);
}).catch(e => { console.error(e); process.exit(1); });
