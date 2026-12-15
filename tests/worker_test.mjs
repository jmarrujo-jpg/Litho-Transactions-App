// Backend tests: real worker.js against the in-memory fake Sheets, with injected failures.
import { makeFake, makeKey } from './fakesheets.mjs';

const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, Math.ceil((ms || 0) / 50), ...a);   // speed up backoff

const W = await import(new URL('../worker.js', import.meta.url).href);
const worker = W.default;
const KEY = makeKey();
const SID = 'sheet1';

const MASTER_H = ['Ticket', 'Skid ID', 'Status', 'QTY/LOAD', 'Weight', 'Litho', 'Job ID', 'Row', 'Litho Notes', 'Spoilage',
  'First Coated At', 'First Coated By', 'Last Updated At', 'Last Updated By', 'Comments', 'System Notes', 'Split Of',
  'End Use', 'BW', 'TC', 'TM', 'Length', 'Width', 'Mill', 'C/S', 'Used At', 'Used Via'];
const TX_H = ['Timestamp', 'Ticket', 'Pass Number', 'Operator', 'Group', 'Sub-Variant', 'Item', 'Chem Code', 'Application Cost',
  'Line Cost', 'Pass Total Cost', 'Running Total After Pass', 'Notes', 'Job Name', 'Skid ID', 'Op ID', 'Job ID'];
const RATE_H = ['Group', 'Sub-Variant', 'BB Per Hour', 'Item', 'Chem Code', 'Application Cost', 'Line Cost', 'Total Cost'];
const JOBS_H = ['Job ID', 'Created At', 'Created By', 'Description', 'Coatings', 'Coatings JSON', 'Ticket Count', 'Status', 'Notes', 'Approved At', 'Approved By', 'Op ID'];

function skid(t, id, status, qty, weight, extra) {
  const o = Object.assign({ 'Ticket': t, 'Skid ID': id, 'Status': status, 'QTY/LOAD': qty, 'Weight': weight, 'Litho': '' }, extra || {});
  return MASTER_H.map((h) => (o[h] == null ? '' : o[h]));
}
function fresh() {
  const fake = makeFake({ [SID]: {
    'Steel Tickets': [MASTER_H,
      skid('100', 'SKD-000001', 'Current', 1000, 5000),
      skid('101', 'SKD-000002', 'Current', 800, 4000),
      skid('102', 'SKD-000003', 'WIP', 500, 2500, { 'Litho': 10 }),
      skid('103', 'SKD-000004', 'Current', 400, 2000),
      skid('104', 'SKD-000005', 'Current', 300, 1500),
      skid('C-1', 'SKD-000006', 'Current', '', 20000, { 'C/S': 'C', 'Mill': 'M77' }),
    ],
    'Transactions': [TX_H],
    'Litho Rate Table': [RATE_H,
      ['603X408', '10-OUT', '', 'SIZE', 'CH1', 1, 1.5, 2.5],
      ['603X408', '10-OUT', '', 'VARNISH', 'CH2', 2, 2, 4],
      ['603X408', '10-OUT', '', 'WHITE', 'CH3', 3, 3, 6],
    ],
    'Litho Jobs': [JOBS_H],
  } });
  globalThis.fetch = fake.fetchImpl;
  return fake;
}
const envBase = { GCP_SA_EMAIL: 'sa@x.iam', GCP_SA_PRIVATE_KEY: KEY, SHEET_ID: SID };
async function call(fn, args, env) {
  const req = new Request('https://w/', { method: 'POST', body: JSON.stringify({ fn, args }) });
  const waits = [];
  const res = await worker.fetch(req, env || envBase, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  return res.json();
}
let pass = 0, fail = 0;
function ok(name, cond, extra) { if (cond) pass++; else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); } }
const txFor = (fake, id) => fake.rows(SID, 'Transactions').filter((r) => r['Skid ID'] === id);
const skidRow = (fake, id) => fake.rows(SID, 'Steel Tickets').filter((r) => r['Skid ID'] === id)[0];
const isTxAppend = (r) => r.kind === 'append' && r.decoded.includes('/values/Transactions:append');
const isTxAppendWith = (s) => (r) => isTxAppend(r) && r.body.includes(s);
const isMasterStamp = (r) => r.kind === 'write' && r.decoded.includes('/values:batchUpdate') && r.body.includes('Steel Tickets');

// 1. Happy path coating
{ const f = fresh();
  const r = await call('applyCoating', ['SKD-000001', '603X408', '10-OUT', 'SIZE', 'Ann', '', '', false, '', '', 'op-1-a']);
  ok('coating ok', r.ok, r);
  ok('litho = 2.5', Number(skidRow(f, 'SKD-000001')['Litho']) === 2.5, skidRow(f, 'SKD-000001'));
  ok('status WIP', skidRow(f, 'SKD-000001')['Status'] === 'WIP');
  ok('one coating tx', txFor(f, 'SKD-000001').length === 1);
  const again = await call('applyCoating', ['SKD-000001', '603X408', '10-OUT', 'SIZE', 'Ann', '', '', false, '', '', 'op-1-a']);
  ok('same opId again -> duplicate', again.ok && again.result.duplicate, again);
  ok('still litho 2.5 after dup', Number(skidRow(f, 'SKD-000001')['Litho']) === 2.5);
}

// 2. Re-coat dies before its log row -> retry resumes, cost NOT doubled
{ const f = fresh();
  f.faults.push({ match: isTxAppend, mode: 'before', status: 503, times: 50 });
  const r1 = await call('applyCoating', ['SKD-000003', '603X408', '10-OUT', 'VARNISH', 'Ann', '', '', false, '', '', 'op-2-a']);
  ok('re-coat attempt 1 fails', !r1.ok, r1);
  ok('cost applied once (14)', Number(skidRow(f, 'SKD-000003')['Litho']) === 14, skidRow(f, 'SKD-000003')['Litho']);
  f.faults.length = 0;
  const r2 = await call('applyCoating', ['SKD-000003', '603X408', '10-OUT', 'VARNISH', 'Ann', '', '', false, '', '', 'op-2-a']);
  ok('retry ok', r2.ok, r2);
  ok('cost still 14 (not 18)', Number(skidRow(f, 'SKD-000003')['Litho']) === 14, skidRow(f, 'SKD-000003')['Litho']);
  ok('exactly one coating tx', txFor(f, 'SKD-000003').filter((t) => t['Item'] === 'VARNISH').length === 1);
}

// 3. Ambiguous append (Google saved it, then 503) -> no duplicate log row
{ const f = fresh();
  f.faults.push({ match: isTxAppend, mode: 'after', status: 503, times: 1 });
  const r = await call('applyCoating', ['SKD-000002', '603X408', '10-OUT', 'SIZE', 'Ann', '', '', false, '', '', 'op-3-a']);
  ok('ambiguous append -> ok', r.ok, r);
  ok('only one tx row', txFor(f, 'SKD-000002').length === 1, txFor(f, 'SKD-000002').length);
}

// 4. Partial split: dies after making the leftover, before updating the coated skid
{ const f = fresh();
  f.faults.push({ match: isMasterStamp, mode: 'before', status: 503, times: 4 });   // exhausts the 4 tries of one stamp
  const r1 = await call('applyCoating', ['SKD-000002', '603X408', '10-OUT', 'SIZE', 'Ann', '', 300, true, '', '', 'op-4-a', '101-LR1']);
  ok('split attempt 1 fails', !r1.ok, r1);
  const rems1 = f.rows(SID, 'Steel Tickets').filter((o) => o['Split Of'] === 'SKD-000002');
  ok('leftover created once', rems1.length === 1, rems1.length);
  f.faults.length = 0;
  const r2 = await call('applyCoating', ['SKD-000002', '603X408', '10-OUT', 'SIZE', 'Ann', '', 300, true, '', '', 'op-4-a', '101-LR1']);
  ok('split retry ok', r2.ok, r2);
  const rems = f.rows(SID, 'Steel Tickets').filter((o) => o['Split Of'] === 'SKD-000002');
  ok('still ONE leftover', rems.length === 1, rems.length);
  ok('leftover has 500 sheets, ticket 101', rems[0] && Number(rems[0]['QTY/LOAD']) === 500 && rems[0]['Ticket'] === '101', rems[0]);
  const c = skidRow(f, 'SKD-000002');
  ok('coated piece 300 sheets as 101-LR1, WIP', Number(c['QTY/LOAD']) === 300 && c['Ticket'] === '101-LR1' && c['Status'] === 'WIP', c);
  ok('one split log + one coating log', txFor(f, 'SKD-000002').length === 1 && f.rows(SID, 'Transactions').filter((t) => t['Item'] === 'SPLIT REMAINDER CREATED').length === 1);
  ok('result reports remainder', r2.result.remainderTicket === '101' && r2.result.remainderSheets === 500, r2.result);
}

// 4b. Partial split dies after the coated skid was updated (before its log) -> resume logs only
{ const f = fresh();
  f.faults.push({ match: isTxAppendWith('"SIZE"'), mode: 'before', status: 503, times: 50 });
  const r1 = await call('applyCoating', ['SKD-000002', '603X408', '10-OUT', 'SIZE', 'Ann', '', 300, true, '', '', 'op-4b-a', '101-LR1']);
  ok('4b attempt 1 fails', !r1.ok);
  f.faults.length = 0;
  const r2 = await call('applyCoating', ['SKD-000002', '603X408', '10-OUT', 'SIZE', 'Ann', '', 300, true, '', '', 'op-4b-a', '101-LR1']);
  ok('4b retry ok', r2.ok, r2);
  ok('4b one leftover', f.rows(SID, 'Steel Tickets').filter((o) => o['Split Of'] === 'SKD-000002').length === 1);
  ok('4b coated 300, litho 2.5', Number(skidRow(f, 'SKD-000002')['QTY/LOAD']) === 300 && Number(skidRow(f, 'SKD-000002')['Litho']) === 2.5, skidRow(f, 'SKD-000002'));
  ok('4b one coating tx', txFor(f, 'SKD-000002').filter((t) => t['Item'] === 'SIZE').length === 1);
  ok('4b result says partial', r2.result.isPartial && r2.result.remainderTicket === '101', r2.result);
}

// 5. Mark Used dies on skid 3 of 4 -> retry finishes 3-4, no "AGAIN" entries
{ const f = fresh();
  f.faults.push({ match: isTxAppendWith('SKD-000004'), mode: 'before', status: 503, times: 50 });
  const ids = ['SKD-000001', 'SKD-000002', 'SKD-000004', 'SKD-000005'];
  const r1 = await call('markUsedDirect', [ids, '2026-09-29', 'op-5-a']);
  ok('mark used attempt 1 fails', !r1.ok, r1);
  f.faults.length = 0;
  const r2 = await call('markUsedDirect', [ids, '2026-09-29', 'op-5-a']);
  ok('retry ok', r2.ok, r2);
  ok('all 4 Used', ids.every((id) => skidRow(f, id)['Status'] === 'Used'));
  const tx = f.rows(SID, 'Transactions');
  ok('4 log rows, none AGAIN', tx.length === 4 && !tx.some((t) => /AGAIN/.test(t['Item'])), tx.map((t) => t['Item']));
  const r3 = await call('markUsedDirect', [ids, '2026-09-29', 'op-5-a']);
  ok('third call: nothing new', r3.ok && f.rows(SID, 'Transactions').length === 4, f.rows(SID, 'Transactions').length);
}

// 6. Job with 2-coat recipe: second coat's log fails -> retry finishes it, cost = 2.5 + 4
{ const f = fresh();
  const j = await call('createJob', ['J1', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }, { group: '603X408', sub: '10-OUT', item: 'VARNISH' }], '', 'op-6-j']);
  ok('job created', j.ok && j.result.jobId, j);
  const dup = await call('createJob', ['J1', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }], '', 'op-6-j']);
  ok('createJob retry returns the jobId', dup.ok && dup.result.jobId === j.result.jobId, dup);
  ok('still one job', f.rows(SID, 'Litho Jobs').length === 1);
  const jid = j.result.jobId;
  f.faults.push({ match: isTxAppendWith('"VARNISH"'), mode: 'before', status: 503, times: 50 });
  const a1 = await call('jobAddTicket', [jid, 'SKD-000001', '', false, '', 'Bob', 'op-6-a', '']);
  ok('add attempt 1 fails', !a1.ok, a1);
  f.faults.length = 0;
  const a2 = await call('jobAddTicket', [jid, 'SKD-000001', '', false, '', 'Bob', 'op-6-a', '']);
  ok('add retry ok (not "already on job")', a2.ok, a2);
  ok('litho = 6.5', Number(skidRow(f, 'SKD-000001')['Litho']) === 6.5, skidRow(f, 'SKD-000001')['Litho']);
  ok('2 coat rows', txFor(f, 'SKD-000001').length === 2, txFor(f, 'SKD-000001').map((t) => t['Item']));
  ok('pending on job', skidRow(f, 'SKD-000001')['Status'] === 'Pending' && skidRow(f, 'SKD-000001')['Job ID'] === jid);
  ok('operator logged is Bob', txFor(f, 'SKD-000001').every((t) => t['Operator'] === 'Bob'));
  const a3 = await call('jobAddTicket', [jid, 'SKD-000001', '', false, '', 'Bob', 'op-6-a', '']);
  ok('3rd call ok with result', a3.ok && a3.result.skidId === 'SKD-000001', a3);
  ok('still 6.5', Number(skidRow(f, 'SKD-000001')['Litho']) === 6.5);

  // 7. Add coating to job: retry doesn't add it to the recipe twice or coat twice
  await call('jobAddTicket', [jid, 'SKD-000002', '', false, '', 'Bob', 'op-6-b', '']);
  f.faults.push({ match: isTxAppendWith('SKD-000002'), mode: 'before', status: 503, times: 50 });
  const c1 = await call('addCoatingToJob', [jid, { group: '603X408', sub: '10-OUT', item: 'WHITE' }, 'Ann', 'op-7-a']);
  ok('add coating attempt 1 fails', !c1.ok, c1);
  f.faults.length = 0;
  const c2 = await call('addCoatingToJob', [jid, { group: '603X408', sub: '10-OUT', item: 'WHITE' }, 'Ann', 'op-7-a']);
  ok('add coating retry ok', c2.ok, c2);
  const recipe = JSON.parse(f.rows(SID, 'Litho Jobs')[0]['Coatings JSON']);
  ok('recipe has 3 coats (not 4)', recipe.length === 3, recipe);
  ok('skid 1 litho 12.5', Number(skidRow(f, 'SKD-000001')['Litho']) === 12.5, skidRow(f, 'SKD-000001')['Litho']);
  ok('skid 2 litho 12.5', Number(skidRow(f, 'SKD-000002')['Litho']) === 12.5, skidRow(f, 'SKD-000002')['Litho']);

  // Pending on another job is refused
  const j2 = await call('createJob', ['J2', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }], '', 'op-6-j2']);
  const x = await call('jobAddTicket', [j2.result.jobId, 'SKD-000001', '', false, '', 'Bob', 'op-6-x', '']);
  ok('pending-on-other-job refused', !x.ok && /another job/.test(x.error), x);

  // approve: retry-safe and complete
  f.faults.push({ match: isTxAppendWith('JOB APPROVED') , mode: 'before', status: 503, times: 50 });
  const ap1 = await call('approveJob', [jid, 'Ann', 'op-ap-1']);
  ok('approve attempt 1 fails', !ap1.ok);
  f.faults.length = 0;
  const ap2 = await call('approveJob', [jid, 'Ann', 'op-ap-1']);
  ok('approve retry ok', ap2.ok, ap2);
  ok('both WIP', skidRow(f, 'SKD-000001')['Status'] === 'WIP' && skidRow(f, 'SKD-000002')['Status'] === 'WIP');
  ok('2 approval log rows', f.rows(SID, 'Transactions').filter((t) => t['Item'] === 'JOB APPROVED').length === 2);
}

// 8. Coil cut dies after 2 of 3 children -> retry makes only the 3rd
{ const f = fresh();
  let writes = 0;
  f.faults.push({ match: (r) => r.kind === 'write' && /\/values\/'Steel Tickets'!A\d+ /.test(r.decoded) && (++writes === 3), mode: 'before', status: 503, times: 1 });
  f.faults.push({ match: (r) => r.kind === 'write' && /\/values\/'Steel Tickets'!A\d+ /.test(r.decoded) && writes >= 3, mode: 'before', status: 503, times: 3 });
  const kids = [{ weight: 5000, qty: 100 }, { weight: 6000, qty: 110 }, { weight: 7000, qty: 120 }];
  const r1 = await call('cutCoil', ['SKD-000006', '2026-09-29', 1, kids, true, 'op-8-a']);
  ok('cut attempt 1 fails', !r1.ok, r1);
  ok('2 children after failure', f.rows(SID, 'Steel Tickets').filter((o) => o['Split Of'] === 'SKD-000006').length === 2, f.rows(SID, 'Steel Tickets').filter((o) => o['Split Of'] === 'SKD-000006').map((o) => o['Ticket']).concat([writes]));
  f.faults.length = 0;
  const r2 = await call('cutCoil', ['SKD-000006', '2026-09-29', 1, kids, true, 'op-8-a']);
  ok('cut retry ok', r2.ok, r2);
  const ch = f.rows(SID, 'Steel Tickets').filter((o) => o['Split Of'] === 'SKD-000006');
  ok('exactly 3 children', ch.length === 3, ch.map((c) => c['Ticket']));
  ok('tickets 092926-100..102 (the day starts at 00)', ch.map((c) => c['Ticket']).join(',') === '092926-100,092926-101,092926-102', ch.map((c) => c['Ticket']));
  ok('unique skid ids', new Set(ch.map((c) => c['Skid ID'])).size === 3);
  ok('coil Used', skidRow(f, 'SKD-000006')['Status'] === 'Used');
  ok('result lists 3', r2.result.created === 3, r2.result);
  const r3 = await call('cutCoil', ['SKD-000006', '2026-09-29', 1, kids, true, 'op-8-a']);
  ok('dup cut reports 3 made', r3.ok && r3.result.duplicate && r3.result.created === 3, r3);
}

// 9. Edit coating dies before the VOID -> retry: new cost once, old pass voided once
{ const f = fresh();
  await call('applyCoating', ['SKD-000001', '603X408', '10-OUT', 'SIZE', 'Ann', '', '', false, '', '', 'op-9-a']);
  const pass = Number(txFor(f, 'SKD-000001')[0]['Pass Number']);
  f.faults.push({ match: isTxAppendWith('VOID'), mode: 'before', status: 503, times: 50 });
  const e1 = await call('editTicketCoating', ['SKD-000001', pass, '603X408', '10-OUT', 'WHITE', 'Ann', 'op-9-e']);
  ok('edit attempt 1 fails', !e1.ok, e1);
  f.faults.length = 0;
  const e2 = await call('editTicketCoating', ['SKD-000001', pass, '603X408', '10-OUT', 'WHITE', 'Ann', 'op-9-e']);
  ok('edit retry ok', e2.ok, e2);
  ok('litho = 6 (not 9.5)', Number(skidRow(f, 'SKD-000001')['Litho']) === 6, skidRow(f, 'SKD-000001')['Litho']);
  ok('one WHITE row, one VOID row', txFor(f, 'SKD-000001').filter((t) => t['Item'] === 'WHITE').length === 1 && txFor(f, 'SKD-000001').filter((t) => /VOID/.test(t['Item'])).length === 1);
  ok('card shows only WHITE active', e2.result.coatings.length === 1 && e2.result.coatings[0].item === 'WHITE', e2.result.coatings);

  f.faults.push({ match: isTxAppendWith('REMOVED (VOID)'), mode: 'before', status: 503, times: 50 });
  const wp = e2.result.coatings[0].passNumber;
  const d1 = await call('removeTicketCoating', ['SKD-000001', wp, 'Ann', 'op-9-r']);
  ok('remove attempt 1 fails', !d1.ok);
  f.faults.length = 0;
  const d2 = await call('removeTicketCoating', ['SKD-000001', wp, 'Ann', 'op-9-r']);
  ok('remove retry ok', d2.ok, d2);
  ok('litho = 0 (not -6)', Number(skidRow(f, 'SKD-000001')['Litho']) === 0, skidRow(f, 'SKD-000001')['Litho']);
}

// 10. WIP litho cost validation
{ const f = fresh();
  const a = await call('updateWipLithoCost', ['SKD-000003', '', 'Ann', '', 'op-10-a']);
  ok('blank cost rejected', !a.ok && /number/.test(a.error), a);
  ok('cost untouched', Number(skidRow(f, 'SKD-000003')['Litho']) === 10);
  const b = await call('updateWipLithoCost', ['SKD-000003', '1,234.50', 'Ann', '', 'op-10-b']);
  ok('"1,234.50" accepted', b.ok && Number(skidRow(f, 'SKD-000003')['Litho']) === 1234.5, b);
  const c = await call('updateWipLithoCost', ['SKD-000003', 'abc', 'Ann', '', 'op-10-c']);
  ok('junk rejected', !c.ok);
  const d = await call('updateTicketDetails', ['SKD-000003', { 'Weight': '2,600' }, 'Ann', 'op-10-d']);
  ok('weight "2,600" accepted', d.ok && Number(skidRow(f, 'SKD-000003')['Weight']) === 2600, d);
}

// 11. Manual ticket with no number: retry after the log failed doesn't add a second skid
{ const f = fresh();
  f.faults.push({ match: isTxAppendWith('MANUAL TICKET'), mode: 'before', status: 503, times: 50 });
  const m1 = await call('createManualTicket', ['', { 'QTY/LOAD': 50 }, 'Ann', 'op-11-a']);
  ok('manual attempt 1 fails', !m1.ok);
  f.faults.length = 0;
  const m2 = await call('createManualTicket', ['', { 'QTY/LOAD': 50 }, 'Ann', 'op-11-a']);
  ok('manual retry ok', m2.ok, m2);
  ok('still 7 skids', f.rows(SID, 'Steel Tickets').length === 7, f.rows(SID, 'Steel Tickets').length);
}

// 12. Concurrent writes are serialized: 5 blank manual tickets at once get 5 different Skid IDs
async function concurrency(env, label) {
  const f = fresh();
  const rs = await Promise.all([1, 2, 3, 4, 5].map((i) => call('createManualTicket', ['', { 'QTY/LOAD': i }, 'Ann', 'op-12-' + i], env)));
  ok(label + ': all ok', rs.every((r) => r.ok), rs.filter((r) => !r.ok));
  const ids = f.rows(SID, 'Steel Tickets').map((o) => o['Skid ID']);
  ok(label + ': 11 rows, all unique IDs', ids.length === 11 && new Set(ids).size === 11, ids);
}
await concurrency(envBase, 'in-worker lock');
{ // with a Durable Object binding (fake namespace calling the real WriteLock class)
  let inst = null;
  const ns = { idFromName: (n) => n, get: () => ({ fetch: (url, init) => { inst = inst || new W.WriteLock({}, envDO); return inst.fetch(new Request(url, init)); } }) };
  const envDO = Object.assign({}, envBase, { WRITE_LOCK: ns });
  await concurrency(envDO, 'durable object lock');
  const h = await (await worker.fetch(new Request('https://w/', { method: 'GET' }), envDO, {})).json();
  ok('health reports lock', h.writeLock === true && !!h.build, h);
}

// 13. deleteJob: a row that shifted is not deleted by position
{ const f = fresh();
  const j1 = await call('createJob', ['A', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }], '', 'op-13-1']);
  const j2 = await call('createJob', ['B', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }], '', 'op-13-2']);
  const del = await call('deleteJob', [j1.result.jobId, 'Ann', 'op-13-d']);
  ok('delete ok', del.ok, del);
  const left = f.rows(SID, 'Litho Jobs').map((r) => r['Job ID']);
  ok('only job B left', left.length === 1 && left[0] === j2.result.jobId, left);
}

// 14. Sheets retry rules
{ const f = fresh();
  f.faults.push({ match: (r) => r.kind === 'read', mode: 'before', status: 503, times: 2 });
  const r = await call('getAllTickets', []);
  ok('reads retry past 503s', r.ok && r.result.length === 6, r);
  f.faults.push({ match: (r) => r.kind === 'read', mode: 'html', times: 1 });
  const r2 = await call('getAllTickets', []);
  ok('HTML 502 page is retried', r2.ok, r2);
  f.faults.push({ match: (r) => r.kind === 'struct' && r.body.includes('deleteDimension'), mode: 'after', status: 503, times: 1 });
  const j = await call('createJob', ['X', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }], '', 'op-14-j']);
  const n0 = f.log.filter((x) => x.body && x.body.includes('deleteDimension')).length;
  const d = await call('deleteJob', [j.result.jobId, 'Ann', 'op-14-d']);
  const n1 = f.log.filter((x) => x.body && x.body.includes('deleteDimension')).length;
  ok('row delete sent once, never re-sent', n1 - n0 === 1, n1 - n0);
  ok('ambiguous delete reported as error', !d.ok, d);
}

// 15. Snapshot still works (reads through the lock-free path)
{ const f = fresh();
  f.book('snap');
  f.books.snap.tabs = {}; f.books.snap.order = [];
  const env = Object.assign({}, envBase, { SNAPSHOT_SHEET_ID: 'snap' });
  f.faults.push({ match: (r) => r.kind === 'struct' && r.body.includes('addSheet'), mode: 'after', status: 503, times: 1 });
  const s = await call('snapshotCurrentWip', ['op-15'], env);
  ok('snapshot ok despite ambiguous addSheet', s.ok && s.result.total === 6, s);
  ok('one dated tab', f.books.snap.order.length === 1, f.books.snap.order);
}

// 15. Per-request read cache: a job coating stays under the Workers Free 50-calls-per-request cap,
//     and a read after this request's own write sees the new data (not the cached copy).
{ const f = fresh();
  const extra = [];
  for (let i = 7; i <= 12; i++) extra.push(skid(String(200 + i), 'SKD-' + String(i).padStart(6, '0'), 'Current', 100, 500));
  f.book(SID).tabs['Steel Tickets'].rows.push(...extra);
  const j = await call('createJob', ['cache test', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }], '', 'op-15-a']);
  for (let i = 7; i <= 12; i++) await call('jobAddTicket', [j.result.jobId, 'SKD-' + String(i).padStart(6, '0'), 100, false, '', 'Ann', 'op-15-t' + i, '']);
  const n0 = f.log.length;
  const r = await call('addCoatingToJob', [j.result.jobId, { group: '603X408', sub: '10-OUT', item: 'VARNISH' }, 'Ann', 'op-15-c']);
  const used = f.log.length - n0;
  ok('6-ticket job coating ok', r.ok, r);
  ok('6-ticket job coating under 50 Google calls', used < 50, used);
  const rateReads = f.log.slice(n0).filter((q) => q.kind === 'read' && q.decoded.includes('Litho Rate Table')).length;
  ok('rate table read once per request', rateReads === 1, rateReads);
  ok('each skid got both coats (reads saw own writes)', [7, 8, 9, 10, 11, 12].every((i) => Number(skidRow(f, 'SKD-' + String(i).padStart(6, '0'))['Litho']) === 6.5),
    [7, 12].map((i) => skidRow(f, 'SKD-' + String(i).padStart(6, '0'))['Litho']));
  ok('job detail returned lists 6 tickets', r.result && r.result.tickets && r.result.tickets.length === 6, r.result && r.result.tickets && r.result.tickets.length);
}

// 16. Tested BW: saved on the skid (column added on first use), bad values refused, retry-safe
{ const f = fresh();
  const j = await call('createJob', ['bw test', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }], '', 'op-16-a']);
  const jid = j.result.jobId;
  const bad = await call('jobAddTicket', [jid, 'SKD-000001', '', false, '', 'Ann', 'op-16-bad', '', 'abc']);
  ok('non-number Tested BW refused', !bad.ok && /Tested BW/.test(bad.error), bad);
  ok('refused add changed nothing', skidRow(f, 'SKD-000001')['Status'] === 'Current' && txFor(f, 'SKD-000001').length === 0);
  const r = await call('jobAddTicket', [jid, 'SKD-000001', '', false, '', 'Ann', 'op-16-b', '', '75.2']);
  ok('add with Tested BW ok', r.ok, r);
  ok('server confirms the saved Tested BW', r.result && r.result.testedBw === 75.2, r.result && r.result.testedBw);
  ok('Tested BW column created and set', String(skidRow(f, 'SKD-000001')['Tested BW']) === '75.2', skidRow(f, 'SKD-000001'));
  ok('nominal BW untouched', String(skidRow(f, 'SKD-000001')['BW']) === '', skidRow(f, 'SKD-000001')['BW']);
  const again = await call('jobAddTicket', [jid, 'SKD-000001', '', false, '', 'Ann', 'op-16-b', '', '75.2']);
  ok('retry of the same add is fine', again.ok && txFor(f, 'SKD-000001').length === 1, [again, txFor(f, 'SKD-000001').length]);
  const blank = await call('jobAddTicket', [jid, 'SKD-000002', '', false, '', 'Ann', 'op-16-c', '', '']);
  ok('blank Tested BW allowed, left empty', blank.ok && String(skidRow(f, 'SKD-000002')['Tested BW'] || '') === '', skidRow(f, 'SKD-000002'));
  const part = await call('jobAddTicket', [jid, 'SKD-000004', 100, true, '', 'Ann', 'op-16-d', '', '74.9']);
  ok('partial add ok', part.ok, part);
  const rem = f.rows(SID, 'Steel Tickets').filter((o) => o['Split Of'] === 'SKD-000004')[0];
  ok('partial: Tested BW on the coated skid in the job', String(skidRow(f, 'SKD-000004')['Tested BW']) === '74.9' && skidRow(f, 'SKD-000004')['Job ID'] === jid);
  ok('partial: remainder left blank', rem && String(rem['Tested BW'] || '') === '', rem);
  const d = await call('getJobDetail', [jid]);
  const t1 = d.result.tickets.filter((t) => t.skidId === 'SKD-000001')[0];
  ok('job detail reports Tested BW', t1 && String(t1.testedBw) === '75.2', t1);
  const all = await call('getAllTickets', []);
  ok('ticket list reports Tested BW', String(all.result.filter((t) => t.skidId === 'SKD-000001')[0].testedBw) === '75.2');
}

// 17. Move To WIP: the foreman's batch — every ticket gets the recipe and goes straight to WIP,
//     in a fixed handful of Google calls, retry-safe, with ineligible tickets skipped.
{ const f = fresh();
  const extra = [];
  for (let i = 7; i <= 46; i++) extra.push(skid(String(300 + i), 'SKD-' + String(i).padStart(6, '0'), 'Current', 100, 500));
  extra.push(skid('USED-1', 'SKD-000047', 'Used', 100, 500));
  f.book(SID).tabs['Steel Tickets'].rows.push(...extra);
  const recipe = [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }, { group: '603X408', sub: '10-OUT', item: 'VARNISH' }];
  const noName = await call('moveToWip', ['', 'Ann', recipe, ['SKD-000001'], 'op-17-x']);
  ok('job/customer name required', !noName.ok && /name/i.test(noName.error), noName);
  const noCoat = await call('moveToWip', ['Acme', 'Ann', [], ['SKD-000001'], 'op-17-y']);
  ok('a coating is required', !noCoat.ok, noCoat);
  const noneOk = await call('moveToWip', ['Acme', 'Ann', recipe, ['SKD-000047', 'SKD-999999'], 'op-17-z']);
  ok('batch with nothing movable refused', !noneOk.ok && /USED-1/.test(noneOk.error), noneOk);
  ok('refused batch made no job', f.rows(SID, 'Litho Jobs').length === 0, f.rows(SID, 'Litho Jobs'));
  // A Pending skid (on another job) is skipped, not taken.
  const j = await call('createJob', ['other job', 'Ann', [recipe[0]], '', 'op-17-j']);
  await call('jobAddTicket', [j.result.jobId, 'SKD-000002', '', false, '', 'Ann', 'op-17-p', '', '']);

  const ids = ['SKD-000001', 'SKD-000002', 'SKD-000003', 'SKD-000047'];
  for (let i = 7; i <= 46; i++) ids.push('SKD-' + String(i).padStart(6, '0'));
  // The log append fails outright the first time: nothing is lost, the retry finishes the job.
  f.faults.push({ match: isTxAppend, mode: 'before', status: 400, times: 1 });
  const first = await call('moveToWip', ['Acme Cans', 'Joel', recipe, ids, 'op-17-m']);
  ok('failed log append reported', !first.ok, first);
  const n0 = f.log.length;
  const r = await call('moveToWip', ['Acme Cans', 'Joel', recipe, ids, 'op-17-m']);
  ok('move ok', r.ok, r);
  const used = f.log.length - n0;
  ok('42-ticket batch well under 50 Google calls', used < 20, used);
  ok('42 moved', r.result.moved.length === 42, r.result.moved.length);
  ok('Pending and Used tickets skipped with reasons', r.result.skipped.length === 2
    && r.result.skipped.some((x) => x.skidId === 'SKD-000002' && /Pending/.test(x.reason))
    && r.result.skipped.some((x) => x.skidId === 'SKD-000047' && x.reason === 'Used'), r.result.skipped);
  const jid = r.result.jobId;
  const s1 = skidRow(f, 'SKD-000001');
  ok('Current ticket -> WIP with the recipe cost', s1['Status'] === 'WIP' && Number(s1['Litho']) === 6.5 && s1['Job ID'] === jid && s1['First Coated By'] === 'Joel', s1);
  const s3 = skidRow(f, 'SKD-000003');
  ok('WIP ticket gets the coats on top', s3['Status'] === 'WIP' && Number(s3['Litho']) === 16.5 && !s3['First Coated By'], s3);
  ok('Pending ticket left on its job', skidRow(f, 'SKD-000002')['Job ID'] === j.result.jobId && skidRow(f, 'SKD-000002')['Status'] === 'Pending');
  ok('sheet count untouched', Number(s1['QTY/LOAD']) === 1000, s1['QTY/LOAD']);
  const tx1 = txFor(f, 'SKD-000001');
  ok('two coating rows, passes 1 and 2, running total', tx1.length === 2 && tx1.map((t) => Number(t['Pass Number'])).join() === '1,2'
    && Number(tx1[1]['Running Total After Pass']) === 6.5 && tx1[0]['Job Name'] === 'Acme Cans' && tx1[0]['Job ID'] === jid, tx1);
  ok('80+2 coating rows written once', f.rows(SID, 'Transactions').filter((t) => t['Job ID'] === jid).length === 84, f.rows(SID, 'Transactions').filter((t) => t['Job ID'] === jid).length);
  const job = f.rows(SID, 'Litho Jobs').filter((x) => x['Job ID'] === jid);
  ok('one Approved job row', job.length === 1 && job[0]['Status'] === 'Approved' && job[0]['Description'] === 'Acme Cans' && job[0]['Approved By'] === 'Joel', job);
  ok('job ticket count', Number(job[0]['Ticket Count']) === 42, job[0] && job[0]['Ticket Count']);
  const again = await call('moveToWip', ['Acme Cans', 'Joel', recipe, ids, 'op-17-m']);
  ok('retry of a finished batch changes nothing', again.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 6.5 && txFor(f, 'SKD-000001').length === 2
    && f.rows(SID, 'Litho Jobs').filter((x) => x['Description'] === 'Acme Cans').length === 1, [again, skidRow(f, 'SKD-000001')['Litho']]);
  const d = await call('getJobDetail', [jid]);
  ok('job detail lists the moved tickets', d.ok && d.result.tickets.length === 42 && d.result.coatings.length === 2, d.result && d.result.tickets.length);
  const open = await call('getOpenJobs', []);
  ok('moved batch is not an open job', open.ok && !open.result.some((x) => x.jobId === jid));
  // An unclear failure after the log rows landed: the check sees them, nothing is doubled.
  f.faults.push({ match: isTxAppend, mode: 'after', status: 503, times: 1 });
  const r2 = await call('moveToWip', ['Beta', '', [recipe[1]], ['SKD-000004'], 'op-17-n']);
  ok('no name given: recorded as Foreman', r2.ok && skidRow(f, 'SKD-000004')['First Coated By'] === 'Foreman', skidRow(f, 'SKD-000004'));
  ok('ambiguous log append: ok, one row', r2.ok && txFor(f, 'SKD-000004').length === 1 && Number(skidRow(f, 'SKD-000004')['Litho']) === 4, [r2, txFor(f, 'SKD-000004').length]);
}

// 18. Reports carry the product trace: mill, specs, every coating with its chem code, the job /
//     customer, and — for a cut pallet — the same for each source skid it was cut from.
{ const f = fresh();
  const rows = f.book(SID).tabs['Steel Tickets'].rows;
  rows[1][MASTER_H.indexOf('Mill')] = 'M-111'; rows[1][MASTER_H.indexOf('BW')] = '75';
  rows[2][MASTER_H.indexOf('Mill')] = 'M-222';
  const j = await call('createJob', ['Acme Cans', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }], '', 'op-18-j']);
  await call('jobAddTicket', [j.result.jobId, 'SKD-000001', '', false, '', 'Ann', 'op-18-a', '', '75.2']);
  await call('approveJob', [j.result.jobId, 'Alex', 'op-18-ap']);
  // SKD-000002: on a job, taken off it (coats voided), then moved to WIP with VARNISH only.
  const j2 = await call('createJob', ['Mistake', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'WHITE' }], '', 'op-18-j2']);
  await call('jobAddTicket', [j2.result.jobId, 'SKD-000002', '', false, '', 'Ann', 'op-18-b', '', '']);
  await call('removeTicketFromJob', [j2.result.jobId, 'SKD-000002', 'Ann', 'op-18-rm']);
  await call('moveToWip', ['Beta Foods', '', [{ group: '603X408', sub: '10-OUT', item: 'VARNISH' }], ['SKD-000002'], 'op-18-mw']);
  const d = new Date(); const ymdNow = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const r = await call('getDepartmentReport', ['2000-01-01', '2099-12-31', 'litho']);
  ok('litho report ok', r.ok, r);
  const lit = r.result.sections[0].rows;
  const a = lit.filter((x) => x.skidId === 'SKD-000001')[0];
  ok('trace: job / customer and job id', a && a.customer === 'Acme Cans' && a.jobId === j.result.jobId, a);
  ok('trace: mill, BW and tested BW', a && a.mill === 'M-111' && String(a.bw) === '75' && String(a.testedBw) === '75.2', a);
  ok('trace: coating with chem code, date and who', a && a.coatings.length === 1 && a.coatings[0].item === 'SIZE' && a.coatings[0].chemCode === 'CH1' && a.coatings[0].by === 'Ann' && /^\d{4}-\d\d-\d\d$/.test(a.coatings[0].date), a && a.coatings);
  ok('trace: sheets and status', a && Number(a.qty) === 1000 && a.status === 'WIP', a);
  const b = lit.filter((x) => x.skidId === 'SKD-000002')[0];
  ok('coats voided by leaving a job are not in the trace', b && b.coatings.map((c) => c.item).join() === 'VARNISH' && b.customer === 'Beta Foods', b && b.coatings);
  const card = await call('getTicketCard', ['SKD-000002']);
  ok('ticket card agrees (only the live coat)', card.ok && card.result.coatings.map((c) => c.item).join() === 'VARNISH', card.result && card.result.coatings);

  // Cut pallet: its sources carry their own trace.
  const sess = await call('createSlitterSession', ['Slitter', 'S1', 'Ann', '', 'op-18-s']);
  const ld = await call('slitterLoadSkid', [sess.result.sessionId, 'SKD-000001', 'Ann', 'op-18-l']);
  const fin = await call('slitterFinishPallet', [sess.result.sessionId, 40, 'lot 7', 'Ann', 'op-18-f']);
  ok('slitter pallet made', sess.ok && ld.ok && fin.ok, [sess, ld, fin]);
  const rs = await call('getDepartmentReport', ['2000-01-01', '2099-12-31', 'slitter']);
  const pal = rs.ok && rs.result.sections[0].rows[0];
  ok('pallet lists its source skid', pal && pal.sources && pal.sources.length === 1 && pal.sources[0].skidId === 'SKD-000001', pal);
  ok('source carries mill, coatings and customer', pal && pal.sources[0].mill === 'M-111' && pal.sources[0].coatings[0].chemCode === 'CH1' && pal.sources[0].customer === 'Acme Cans', pal && pal.sources);
  const all = await call('getDepartmentReport', [ymdNow, ymdNow, 'all']);
  ok('all-departments report still ok', all.ok && all.result.sections.length >= 5, all);
}

// 19. Taking a coat off a WIP ticket (Move To WIP drop-down), then another pass
{ const f = fresh();
  const recipe = [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }, { group: '603X408', sub: '10-OUT', item: 'VARNISH' }];
  await call('moveToWip', ['Acme', '', recipe, ['SKD-000001'], 'op-19-a']);
  const c0 = await call('getTicketCard', ['SKD-000001']);
  const varnish = c0.result.coatings.filter((c) => c.item === 'VARNISH')[0];
  const r = await call('removeTicketCoating', ['SKD-000001', varnish.passNumber, 'Foreman', 'op-19-r']);
  ok('coat removed from a WIP ticket', r.ok && r.result.coatings.map((c) => c.item).join() === 'SIZE' && Number(r.result.litho) === 2.5, r.result);
  ok('ticket stays in WIP', skidRow(f, 'SKD-000001')['Status'] === 'WIP');
  const again = await call('removeTicketCoating', ['SKD-000001', varnish.passNumber, 'Foreman', 'op-19-r']);
  ok('retrying the removal does not subtract twice', again.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 2.5, skidRow(f, 'SKD-000001')['Litho']);
  const m = await call('moveToWip', ['Acme 2', '', [{ group: '603X408', sub: '10-OUT', item: 'WHITE' }], ['SKD-000001'], 'op-19-b']);
  ok('another pass after the removal', m.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 8.5, skidRow(f, 'SKD-000001')['Litho']);
  const c1 = await call('getTicketCard', ['SKD-000001']);
  ok('card shows SIZE + WHITE, no VARNISH', c1.result.coatings.map((c) => c.item).join() === 'SIZE,WHITE', c1.result.coatings);
}

// 20. Move To WIP with marked removals: taken off in the same batch as the new coats
{ const f = fresh();
  const R2 = [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }, { group: '603X408', sub: '10-OUT', item: 'VARNISH' }];
  await call('moveToWip', ['First', '', R2, ['SKD-000001', 'SKD-000004'], 'op-20-a']);   // litho 6.5 each
  const c0 = await call('getTicketCard', ['SKD-000001']);
  const vp = c0.result.coatings.filter((c) => c.item === 'VARNISH')[0].passNumber;
  const c4 = await call('getTicketCard', ['SKD-000004']);
  const vp4 = c4.result.coatings.filter((c) => c.item === 'VARNISH')[0].passNumber;
  const n0 = f.log.length;
  f.faults.push({ match: isTxAppend, mode: 'before', status: 400, times: 1 });
  const bad = await call('moveToWip', ['Second', '', [{ group: '603X408', sub: '10-OUT', item: 'WHITE' }], ['SKD-000001'], 'op-20-b', { 'SKD-000001': [vp], 'SKD-000004': [vp4] }]);
  ok('failed log append reported', !bad.ok, bad);
  const n1 = f.log.length;
  const r = await call('moveToWip', ['Second', '', [{ group: '603X408', sub: '10-OUT', item: 'WHITE' }], ['SKD-000001'], 'op-20-b', { 'SKD-000001': [vp], 'SKD-000004': [vp4] }]);
  const used20 = f.log.length - n1;
  ok('move with a removal ok', r.ok && r.result.moved[0].removed.join() === 'VARNISH', r);
  ok('cost: 6.5 - 4 + 6 = 8.5', Number(skidRow(f, 'SKD-000001')['Litho']) === 8.5, skidRow(f, 'SKD-000001')['Litho']);
  const c1 = await call('getTicketCard', ['SKD-000001']);
  ok('card: SIZE + WHITE', c1.result.coatings.map((c) => c.item).join() === 'SIZE,WHITE', c1.result.coatings);
  ok('removal for a ticket not in the batch is ignored', Number(skidRow(f, 'SKD-000004')['Litho']) === 6.5 && c4.result.coatings.length === 2
    && (await call('getTicketCard', ['SKD-000004'])).result.coatings.length === 2);
  const again = await call('moveToWip', ['Second', '', [{ group: '603X408', sub: '10-OUT', item: 'WHITE' }], ['SKD-000001'], 'op-20-b', { 'SKD-000001': [vp], 'SKD-000004': [vp4] }]);
  ok('retry changes nothing', again.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 8.5
    && txFor(f, 'SKD-000001').filter((t) => t['Item'] === 'COATING REMOVED (VOID)').length === 1, skidRow(f, 'SKD-000001')['Litho']);
  ok('batch with a removal still a few calls', used20 < 20, used20); void n0;
}

// 21. Database Master sheet: move between Current / WIP / Used and take coatings off, saved at once
{ const f = fresh();
  await call('moveToWip', ['Acme', '', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }, { group: '603X408', sub: '10-OUT', item: 'VARNISH' }], ['SKD-000001'], 'op-21-a']);
  const j = await call('createJob', ['Pend', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }], '', 'op-21-j']);
  await call('jobAddTicket', [j.result.jobId, 'SKD-000005', '', false, '', 'Ann', 'op-21-p', '', '']);
  await call('markUsedDirect', [['SKD-000004'], '2026-09-01', 'op-21-u']);
  const ms = await call('getMasterSheet', []);
  ok('master sheet loads', ms.ok, ms);
  const m1 = ms.result.rows.filter((x) => x.skidId === 'SKD-000001')[0];
  ok('master sheet row has live coatings with pass numbers', m1 && m1.status === 'WIP' && m1.coatings.map((c) => c.item).join() === 'SIZE,VARNISH' && m1.coatings[1].passNumber > 0, m1);
  ok('master sheet includes Current, Used and Pending', ['SKD-000002', 'SKD-000004', 'SKD-000005'].every((id) => ms.result.rows.some((x) => x.skidId === id)));
  const vp = m1.coatings[1].passNumber;
  const changes = [
    { skidId: 'SKD-000001', removePasses: [vp], status: 'Current', from: 'WIP' },
    { skidId: 'SKD-000002', status: 'Used', from: 'Current' },
    { skidId: 'SKD-000004', status: 'WIP', from: 'Used' },
    { skidId: 'SKD-000005', status: 'Current', from: 'Pending' },
  ];
  f.faults.push({ match: isTxAppend, mode: 'before', status: 400, times: 1 });
  const bad = await call('masterEdit', [changes, '', 'op-21-e']);
  ok('failed log append reported', !bad.ok, bad);
  const r = await call('masterEdit', [changes, '', 'op-21-e']);
  ok('master edit ok', r.ok, r);
  ok('WIP -> Current with VARNISH off', skidRow(f, 'SKD-000001')['Status'] === 'Current' && Number(skidRow(f, 'SKD-000001')['Litho']) === 2.5, skidRow(f, 'SKD-000001'));
  const s1 = skidRow(f, 'SKD-000001');
  ok('back to Current: leaves its job, coated/approved stamps cleared', !s1['Job ID'] && !s1['First Coated At'] && !s1['First Coated By'] && !s1['Approved By'], s1);
  ok('status log names the job it left', txFor(f, 'SKD-000001').some((t) => t['Item'] === 'STATUS CHANGED (DATABASE)' && /left job JOB-/.test(t['Notes'])));
  const s2 = skidRow(f, 'SKD-000002');
  ok('Current -> Used stamps today, via Database', s2['Status'] === 'Used' && /^\d{4}-\d\d-\d\d$/.test(s2['Used At']) && s2['Used Via'] === 'Database', s2);
  const s4 = skidRow(f, 'SKD-000004');
  ok('Used -> WIP clears the used date', s4['Status'] === 'WIP' && !s4['Used At'] && !s4['Used Via'], s4);
  ok('Pending ticket refused with a reason', skidRow(f, 'SKD-000005')['Status'] === 'Pending' && r.result.skipped.some((x) => x.skidId === 'SKD-000005' && /Foreman Review/.test(x.reason)), r.result.skipped);
  const log1 = txFor(f, 'SKD-000001');
  ok('status change and removal logged once each (after the retry)', log1.filter((t) => t['Item'] === 'STATUS CHANGED (DATABASE)').length === 1
    && log1.filter((t) => t['Item'] === 'COATING REMOVED (VOID)').length === 1 && log1.some((t) => /WIP → Current/.test(t['Notes'])), log1.map((t) => [t['Item'], t['Notes']]));
  const again = await call('masterEdit', [changes, '', 'op-21-e']);
  ok('retry of a saved batch changes nothing', again.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 2.5 && txFor(f, 'SKD-000001').length === log1.length, again);
  const card = await call('getTicketCard', ['SKD-000001']);
  ok('card: only SIZE left', card.result.coatings.map((c) => c.item).join() === 'SIZE');
  const mj = (await call('getJobDetail', [skidRow(f, 'SKD-000004')['Job ID'] || txFor(f, 'SKD-000001').filter((t) => t['Job ID'])[0]['Job ID']])).result;
  ok('the old job no longer lists it', mj && !mj.tickets.some((t) => t.skidId === 'SKD-000001'), mj && mj.tickets);
  const rec = await call('moveToWip', ['Re-run', '', [{ group: '603X408', sub: '10-OUT', item: 'WHITE' }], ['SKD-000001'], 'op-21-rc']);
  const s1b = skidRow(f, 'SKD-000001');
  ok('re-coat fills it all in fresh', rec.ok && s1b['Job ID'] === rec.result.jobId && s1b['First Coated By'] === 'Foreman' && Number(s1b['Litho']) === 8.5, s1b);
  const none = await call('masterEdit', [[{ skidId: 'SKD-000002', status: 'Used', from: 'Used' }], '', 'op-21-n']);
  ok('no real change: refused, nothing written', !none.ok && /nothing to change/.test(none.error), none);
}

// 22. Ticket history: every logged event plus counts, loads cut from it, parent and pieces
{ const f = fresh();
  await call('moveToWip', ['Acme', '', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }, { group: '603X408', sub: '10-OUT', item: 'VARNISH' }], ['SKD-000001'], 'op-22-a']);
  const ms = await call('getMasterSheet', []);
  const vp = ms.result.rows.filter((x) => x.skidId === 'SKD-000001')[0].coatings[1].passNumber;
  await call('masterEdit', [[{ skidId: 'SKD-000001', removePasses: [vp], from: 'WIP' }], '', 'op-22-e']);
  await call('setSkidsCounted', [['SKD-000001'], true, 'Cora', 'op-22-c']);
  const sess = await call('createSlitterSession', ['Slitter', 'S1', 'Ann', '', 'op-22-s']);
  await call('slitterLoadSkid', [sess.result.sessionId, 'SKD-000001', 'Ann', 'op-22-l']);
  await call('slitterFinishPallet', [sess.result.sessionId, 40, '', 'Ann', 'op-22-f']);
  const j = await call('createJob', ['Part job', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }], '', 'op-22-j']);
  await call('jobAddTicket', [j.result.jobId, 'SKD-000004', 100, true, '', 'Ann', 'op-22-p', '', '']);
  const h = await call('getSkidHistory', ['SKD-000001']);
  ok('history loads', h.ok, h);
  const ev = h.ok ? h.result.events : [];
  const find = (w) => ev.filter((e) => e.what === w)[0];
  ok('live coat listed with chem code', find('Coated: SIZE') && find('Coated: SIZE').chemCode === 'CH1' && !find('Coated: SIZE').voided, find('Coated: SIZE'));
  ok('removed coat shown as voided, plus the removal', find('Coated: VARNISH') && find('Coated: VARNISH').voided && ev.some((e) => e.what === 'COATING REMOVED (VOID)' && e.kind === 'void'), ev.map((e) => e.what));
  ok('count shown (from the row)', ev.some((e) => e.what === 'COUNTED (steel count)' && e.by === 'Cora'), ev.map((e) => e.what));
  ok('slitter load cut from it', ev.some((e) => /^CUT INTO LOAD/.test(e.what)) && h.result.loads.length === 1 && h.result.loads[0].used === 40, h.result.loads);
  ok('newest first', ev.length > 3 && ev[0].when >= ev[ev.length - 1].when, ev.map((e) => e.when));
  ok('summary carries the trace', h.result.skid.customer === 'Acme' && h.result.skid.ticket === '100' && h.result.skid.coatings.length === 1, h.result.skid);
  const rem = f.rows(SID, 'Steel Tickets').filter((o) => o['Split Of'] === 'SKD-000004')[0];
  const hp = await call('getSkidHistory', ['SKD-000004']);
  ok('partial: pieces made from it listed', hp.ok && hp.result.children.some((c) => c.skidId === rem['Skid ID']), hp.result && hp.result.children);
  const hr = await call('getSkidHistory', [rem['Skid ID']]);
  ok('leftover: knows its parent', hr.ok && hr.result.parent && hr.result.parent.skidId === 'SKD-000004' && hr.result.events.some((e) => e.what === 'SPLIT REMAINDER CREATED'), hr.result && [hr.result.parent, hr.result.events.map((e) => e.what)]);
  const miss = await call('getSkidHistory', ['SKD-999999']);
  ok('unknown skid: clear error', !miss.ok && /not found/.test(miss.error));
}

// 23. Receivers: numbered R-00001.., attached to tickets through the Master sheet save, inherited
//     by pieces cut from a ticket, shown in the trace / history, retry-safe, delete only when empty.
{ const f = fresh();
  const bad = await call('saveReceiver', [{ date: '2026-10-01', supplier: '' }, '', 'op-23-x']);
  ok('supplier required', !bad.ok && /supplier/i.test(bad.error), bad);
  const badLink = await call('saveReceiver', [{ supplier: 'TCC', link: 'drive/abc' }, '', 'op-23-y']);
  ok('link must be a web address', !badLink.ok && /https/.test(badLink.error), badLink);
  const a = await call('saveReceiver', [{ date: '2026-10-01', supplier: ' tcc ', pos: '7974-DC, 7976-DC; 7974-dc', link: 'https://drive.google.com/file/d/abc/view', notes: '3 bills' }, 'Jo', 'op-23-a']);
  ok('first receiver is R-00001', a.ok && a.result.id === 'R-00001', a);
  ok('file name YY-MM-DD--SUPPLIER--R-number', a.ok && a.result.name === '26-10-01--TCC--R-00001', a.result);
  ok('POs tidied (duplicate dropped)', a.ok && a.result.pos === '7974-DC, 7976-DC', a.result);
  const a2 = await call('saveReceiver', [{ date: '2026-10-01', supplier: 'TCC' }, 'Jo', 'op-23-a']);
  ok('retry of the create returns the same receiver', a2.ok && a2.result.id === 'R-00001' && f.rows(SID, 'Receivers').length === 1, a2);
  const b = await call('saveReceiver', [{ supplier: 'Reynolds' }, 'Jo', 'op-23-b']);
  ok('second is R-00002, no date', b.ok && b.result.id === 'R-00002' && b.result.name === 'NO-DATE--REYNOLDS--R-00002', b.result);
  const e = await call('saveReceiver', [{ id: 'R-00002', date: '2026-09-01', supplier: 'REY', pos: '8780-DC' }, 'Jo', 'op-23-e']);
  ok('edit renames it', e.ok && f.rows(SID, 'Receivers').filter((r) => r['Receiver ID'] === 'R-00002')[0]['File Name'] === '26-09-01--REY--R-00002', f.rows(SID, 'Receivers'));
  // Attach (also an Used/WIP ticket) + one unknown receiver; first try loses the ticket write.
  const changes = [{ skidId: 'SKD-000001', receiver: 'R-00001', from: 'Current' }, { skidId: 'SKD-000003', receiver: 'r-00001', from: 'WIP' },
    { skidId: 'SKD-000004', receiver: 'R-00001', from: 'Current' }, { skidId: 'SKD-000005', receiver: 'R-00099', from: 'Current' }];
  f.faults.push({ match: isMasterStamp, mode: 'before', status: 400, times: 1 });
  const fail1 = await call('masterEdit', [changes, '', 'op-23-m']);
  ok('attach: failed write reported', !fail1.ok && !skidRow(f, 'SKD-000001')['Receiver'], fail1);
  const m = await call('masterEdit', [changes, '', 'op-23-m']);
  ok('attach saved', m.ok && skidRow(f, 'SKD-000001')['Receiver'] === 'R-00001' && skidRow(f, 'SKD-000003')['Receiver'] === 'R-00001', m);
  ok('unknown receiver skipped with a reason', m.ok && m.result.skipped.some((x) => x.skidId === 'SKD-000005' && /R-00099/.test(x.reason)) && !skidRow(f, 'SKD-000005')['Receiver'], m.result && m.result.skipped);
  ok('status untouched by a receiver-only change', skidRow(f, 'SKD-000003')['Status'] === 'WIP' && skidRow(f, 'SKD-000001')['Status'] === 'Current');
  ok('receiver changes are not written to Transactions', !f.rows(SID, 'Transactions').some((t) => /^RECEIVER/.test(t['Item'] || '')), f.rows(SID, 'Transactions'));
  const again = await call('masterEdit', [changes, '', 'op-23-m']);
  ok('the same save again (retry after it landed) changes nothing', again.ok && skidRow(f, 'SKD-000001')['Receiver'] === 'R-00001' && f.rows(SID, 'Receivers').filter((r) => r['Receiver ID'] === 'R-00001')[0]['Tickets'].split(', ').length === 3, again);
  const same = await call('masterEdit', [[{ skidId: 'SKD-000001', receiver: 'R-00001' }], '', 'op-23-s']);
  ok('already on it: nothing saved', !same.ok && /already on R-00001/.test(same.error), same);
  // A piece cut from a ticket inherits its receiver.
  const j = await call('createJob', ['Part job', 'Ann', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }], '', 'op-23-j']);
  await call('jobAddTicket', [j.result.jobId, 'SKD-000004', 100, true, '', 'Ann', 'op-23-p', '', '']);
  const rem = f.rows(SID, 'Steel Tickets').filter((o) => o['Split Of'] === 'SKD-000004')[0];
  const hr = await call('getSkidHistory', [rem['Skid ID']]);
  ok('leftover piece keeps the receiver (copied with the row)', hr.ok && hr.result.skid.receiver === 'R-00001' && rem['Receiver'] === 'R-00001', hr.result && hr.result.skid);
  // A piece with no receiver of its own takes it from the skid it was split from.
  f.books[SID].tabs['Steel Tickets'].rows.push(skid('103-MR1', 'SKD-000050', 'Current', 10, 50, { 'Split Of': rem['Skid ID'] }));
  const hi = await call('getSkidHistory', ['SKD-000050']);
  ok('piece without its own receiver inherits it', hi.ok && hi.result.skid.receiver === 'R-00001' && hi.result.skid.receiverFrom === '103', hi.result && hi.result.skid);
  const h1 = await call('getSkidHistory', ['SKD-000001']);
  ok('history: receiver in the summary', h1.ok && h1.result.skid.receiverName === '26-10-01--TCC--R-00001' && /drive\.google/.test(h1.result.skid.receiverLink), h1.result && h1.result.skid);
  const g = await call('getReceivers', []);
  const r1 = g.ok && g.result.receivers.filter((r) => r.id === 'R-00001')[0];
  ok('list: ticket count and newest first', r1 && r1.ticketCount === 4 && g.result.receivers[0].id === 'R-00002', g.result && g.result.receivers);
  ok('list: tickets carry own / inherited receiver', g.ok && g.result.tickets.some((t) => t.skidId === 'SKD-000050' && !t.receiver && t.via === 'R-00001')
    && g.result.suppliers.indexOf('TCC') !== -1, g.result && g.result.tickets);
  const ms = await call('getMasterSheet', []);
  ok('master sheet lists receivers and each row\'s', ms.ok && ms.result.receivers.length === 2 && ms.result.rows.filter((x) => x.skidId === 'SKD-000001')[0].receiverOwn === 'R-00001', ms.result && ms.result.receivers);
  await call('moveToWip', ['Acme', '', [{ group: '603X408', sub: '10-OUT', item: 'SIZE' }], ['SKD-000001'], 'op-23-w']);
  const rep = await call('getDepartmentReport', ['2000-01-01', '2099-12-31', 'litho']);
  const lrow = rep.ok && rep.result.sections.flatMap((x) => x.rows).filter((x) => x.skidId === 'SKD-000001')[0];
  ok('report trace carries the receiver', lrow && lrow.receiver === 'R-00001', lrow);
  // Delete: refused while tickets are on it; allowed after they come off.
  const d1 = await call('deleteReceiver', ['R-00001', '', 'op-23-d']);
  ok('delete refused while in use', !d1.ok && /4 ticket/.test(d1.error), d1);
  const off = await call('masterEdit', [['SKD-000001', 'SKD-000003', 'SKD-000004', rem['Skid ID']].map((id) => ({ skidId: id, receiver: '' })), '', 'op-23-o']);
  ok('take off: cleared (not logged)', off.ok && !skidRow(f, 'SKD-000001')['Receiver'] && !txFor(f, 'SKD-000001').some((t) => /^RECEIVER/.test(t['Item'] || '')), off);
  const d2 = await call('deleteReceiver', ['R-00001', '', 'op-23-d2']);
  ok('delete when empty', d2.ok && !f.rows(SID, 'Receivers').some((r) => r['Receiver ID'] === 'R-00001') && f.rows(SID, 'Receivers').length === 1, d2);
  const d3 = await call('deleteReceiver', ['R-00001', '', 'op-23-d2']);
  ok('delete again: already gone', d3.ok && d3.result.alreadyGone, d3);
  const c = await call('saveReceiver', [{ supplier: 'CMD' }, '', 'op-23-c']);
  ok('numbers are not reused after a delete', c.ok && c.result.id === 'R-00003', c.result);
}

// 24. Receivers keep their tickets' mill / ticket numbers, so a wipe of Steel Tickets (Fresh Import)
//     puts each ticket back on the right receiver — by mill, then ticket number, never guessing.
{ const f = fresh();
  const tab = (name) => f.books[SID].tabs[name];
  const addTab = (name, rows) => { f.books[SID].tabs[name] = { id: 900 + f.books[SID].order.length, rows, rowCount: 1000, colCount: 40 }; f.books[SID].order.push(name); };
  const setCell = (name, keyCol, key, col, v) => {
    const t = tab(name), h = t.rows[0], ki = h.indexOf(keyCol), ci = h.indexOf(col);
    const row = t.rows.filter((r) => r[ki] === key)[0];
    while (row.length <= ci) row.push('');
    row[ci] = v;
  };
  const rcvRow = (id) => f.rows(SID, 'Receivers').filter((r) => r['Receiver ID'] === id)[0];
  tab('Steel Tickets').rows.push(
    skid('200', 'SKD-000060', 'Current', 10, 50, { 'Mill': 'MA1' }),
    skid('201', 'SKD-000061', 'WIP', 10, 50, { 'Mill': 'ma2 ' }),
    skid('202', 'SKD-000062', 'Current', 10, 50),
    skid('203', 'SKD-000063', 'Current', 10, 50, { 'Mill': 'MB1' }),
    skid('204', 'SKD-000064', 'Current', 10, 50, { 'Mill': 'MZ' }));
  await call('saveReceiver', [{ date: '2026-10-01', supplier: 'TCC' }, '', 'op-24-a']);
  await call('saveReceiver', [{ date: '2026-10-02', supplier: 'CMD' }, '', 'op-24-b']);
  const m = await call('masterEdit', [[['SKD-000060', 'R-00001'], ['SKD-000061', 'R-00001'], ['SKD-000062', 'R-00001'], ['SKD-000063', 'R-00002']]
    .map((x) => ({ skidId: x[0], receiver: x[1] })), '', 'op-24-m']);
  ok('kept: attached', m.ok && m.result.saved.length === 4, m);
  ok('kept: mills and tickets written on the receiver', rcvRow('R-00001')['Mill Numbers'] === 'MA1, MA2' && rcvRow('R-00001')['Tickets'] === '200, 201, 202'
    && rcvRow('R-00002')['Mill Numbers'] === 'MB1' && rcvRow('R-00002')['Tickets'] === '203', f.rows(SID, 'Receivers'));
  const mv = await call('masterEdit', [[{ skidId: 'SKD-000061', receiver: 'R-00002' }], '', 'op-24-mv']);
  ok('kept: moving a ticket moves its numbers', mv.ok && rcvRow('R-00001')['Mill Numbers'] === 'MA1' && rcvRow('R-00001')['Tickets'] === '200, 202'
    && rcvRow('R-00002')['Mill Numbers'] === 'MB1, MA2' && rcvRow('R-00002')['Tickets'] === '203, 201', f.rows(SID, 'Receivers'));
  // A ticket put on a receiver before keeping existed (Receiver typed in the sheet).
  setCell('Steel Tickets', 'Skid ID', 'SKD-000001', 'Receiver', 'R-00002');
  const g1 = await call('getReceivers', []);
  ok('kept: not-yet-saved numbers counted', g1.ok && g1.result.receivers.filter((r) => r.id === 'R-00002')[0].unkept === 1, g1.result && g1.result.receivers);
  const k = await call('keepReceiverNumbers', ['', 'op-24-k']);
  ok('kept: Save them now', k.ok && k.result.changed === 1 && rcvRow('R-00002')['Tickets'] === '203, 201, 100', k);
  const k2 = await call('keepReceiverNumbers', ['', 'op-24-k2']);
  ok('kept: running it again changes nothing', k2.ok && k2.result.changed === 0, k2);
  // MZ kept on both receivers -> never guessed.
  setCell('Receivers', 'Receiver ID', 'R-00001', 'Mill Numbers', 'MA1, MZ');
  setCell('Receivers', 'Receiver ID', 'R-00002', 'Mill Numbers', 'MB1, MA2, MZ');
  const g2 = await call('getReceivers', []);
  const t204 = g2.ok && g2.result.tickets.filter((t) => t.skidId === 'SKD-000064')[0];
  ok('kept: a mill on two receivers is a conflict, not a match', t204 && !t204.match && t204.matchConflict, t204);
  // Wipe & re-import: same tickets come back with new Skid IDs, one with a new ticket number.
  addTab('Current', [['Ticket', 'QTY/LOAD', 'Mill'], ['202', 10, ''], ['999', 5, 'MB1'], ['300', 5, 'MZ'], ['200', 10, 'MA1']]);
  addTab('WIP', [['Ticket', 'QTY/LOAD', 'Mill'], ['201', 10, 'MA2']]);
  // The sheet's data reaches its very last row, under a frozen header (Sheets then refuses to delete every row).
  { const g = f.grid(SID, 'Steel Tickets'); g.rowCount = g.rows.length; g.frozen = 1; }
  const imp = await call('importStaging', ['op-24-i']);
  ok('import ok', imp.ok && imp.result.total === 5, imp);
  ok('import: a tab full to its last row still wipes', f.grid(SID, 'Steel Tickets').rowCount >= 6, f.grid(SID, 'Steel Tickets').rowCount);
  ok('import: every imported ticket is already in Access', f.rows(SID, 'Steel Tickets').every((r) => r['Sent to Access'] === 'Already in Access'));
  const byT = (t) => f.rows(SID, 'Steel Tickets').filter((r) => r['Ticket'] === t)[0];
  ok('import: back on by mill', byT('200')['Receiver'] === 'R-00001' && byT('201')['Receiver'] === 'R-00002' && byT('999')['Receiver'] === 'R-00002',
    f.rows(SID, 'Steel Tickets').map((r) => [r['Ticket'], r['Skid ID'], r['Receiver']]));
  ok('import: no mill -> back on by ticket number', byT('202')['Receiver'] === 'R-00001', byT('202'));
  ok('import: two-receiver mill left blank and reported', !byT('300')['Receiver'] && imp.result.receiverConflicts.indexOf('300') !== -1, imp.result);
  ok('import: count put back', imp.result.receiversRestored === 4, imp.result);
  // 203's mill came back as ticket 999 (same coil, new number) so it counts as back; 100 isn't in the import.
  ok('import: tickets that didn\'t come back are named', imp.result.receiversNotBack.join() === '100 (R-00002)' && imp.result.receiversNotBackCount === 1, imp.result);
  ok('import: receivers and their numbers untouched', f.rows(SID, 'Receivers').length === 2 && /203/.test(rcvRow('R-00002')['Tickets']), f.rows(SID, 'Receivers'));
  // Lost again by hand (Receiver cell cleared): the Receivers screen finds it by mill.
  setCell('Steel Tickets', 'Ticket', '999', 'Receiver', '');
  const g3 = await call('getReceivers', []);
  const t999 = g3.ok && g3.result.tickets.filter((t) => t.ticket === '999')[0];
  ok('found by a kept number', t999 && t999.match === 'R-00002' && t999.matchBy === 'mill', t999);
  // A receiver that still remembers numbers can't be deleted.
  const d = await call('deleteReceiver', ['R-00001', '', 'op-24-d']);
  ok('delete refused while numbers are kept', !d.ok, d);
  const off = await call('masterEdit', [[{ skidId: byT('200')['Skid ID'], receiver: '' }, { skidId: byT('202')['Skid ID'], receiver: '' }], '', 'op-24-o']);
  setCell('Receivers', 'Receiver ID', 'R-00001', 'Mill Numbers', '');
  ok('taking tickets off drops their numbers', off.ok && rcvRow('R-00001')['Tickets'] === '', rcvRow('R-00001'));
  const d2 = await call('deleteReceiver', ['R-00001', '', 'op-24-d2']);
  ok('delete once nothing is kept', d2.ok && !rcvRow('R-00001'), d2);
}

// 25. Fresh Import dies after the wipe, before the rows are written: the retry still puts the
//     receivers back (from the numbers kept on the Receivers tab, saved before the wipe).
{ const f = fresh();
  const tab = (name) => f.books[SID].tabs[name];
  tab('Steel Tickets').rows.push(skid('200', 'SKD-000060', 'Current', 10, 50, { 'Mill': 'MA1' }));
  await call('saveReceiver', [{ date: '2026-10-01', supplier: 'TCC' }, '', 'op-25-a']);
  await call('masterEdit', [[{ skidId: 'SKD-000060', receiver: 'R-00001' }], '', 'op-25-m']);
  for (const [name, rows] of [['Current', [['Ticket', 'Mill'], ['200', 'MA1']]], ['WIP', [['Ticket', 'Mill']]]]) {
    f.books[SID].tabs[name] = { id: 950 + f.books[SID].order.length, rows, rowCount: 1000, colCount: 40 }; f.books[SID].order.push(name);
  }
  f.faults.push({ match: (r) => r.kind === 'write' && r.decoded.includes("Steel Tickets'!A2"), mode: 'before', status: 503, times: 50 });
  const i1 = await call('importStaging', ['op-25-i']);
  ok('import attempt 1 fails after the wipe', !i1.ok && !f.rows(SID, 'Steel Tickets').length, i1);
  f.faults.length = 0;
  const i2 = await call('importStaging', ['op-25-i']);
  const r200 = f.rows(SID, 'Steel Tickets').filter((r) => r['Ticket'] === '200')[0];
  ok('retry puts the receiver back from the kept numbers', i2.ok && r200 && r200['Receiver'] === 'R-00001' && i2.result.receiversRestored === 1, [i2, r200]);
}

// 26. Find in Drive: search unassigned tickets' mill numbers in the shared scans, review by file,
//     approve = new receiver + copy into the receivers folder + attach. Retry-safe; quota fallback.
{ const f = fresh();
  const DEST = '18PRmpTAcNgjmcjQ3_hELRHcsPkYGND98';
  f.books[SID].tabs['Steel Tickets'].rows.push(
    skid('300', 'SKD-000070', 'Current', 10, 50, { 'Mill': '3045220' }),
    skid('301', 'SKD-000071', 'WIP', 10, 50, { 'Mill': '3045214' }),
    skid('302', 'SKD-000072', 'Current', 10, 50, { 'Mill': '9999999' }),
    skid('303', 'SKD-000073', 'Current', 10, 50, { 'Mill': '3044661' }),
    skid('304', 'SKD-000074', 'Current', 10, 50, { 'Mill': 'A / B' }));
  const ARCH = '1wFGdaTg9Rep-ac6DM3rC9x6FA3HLh--_', FOLDER = 'application/vnd.google-apps.folder';
  f.drive.files.push(
    { id: ARCH, name: 'Raw Metal Packing Slip Archive', mimeType: FOLDER, parents: ['root'] },
    { id: DEST, name: 'Raw Metal Packing Slips', mimeType: FOLDER, parents: [ARCH] },
    { id: 'fold-tcc', name: '2026 TCC Steel', mimeType: FOLDER, parents: [ARCH] },
    { id: 'fold-tcc-sep', name: 'September', mimeType: FOLDER, parents: ['fold-tcc'] },
    { id: 'out-1', name: 'Steel report.pdf', mimeType: 'application/pdf', parents: ['mine'], text: '3045220 3044661 9999999' },
    { id: 'fold-rey', name: '2025 Reynolds', mimeType: FOLDER, parents: [ARCH] },
    { id: 'src-1', name: 'Container Supply_20251028_121716.pdf', mimeType: 'application/pdf', parents: ['fold-rey'], createdTime: '2025-10-28T16:58:38Z', text: 'P.O.#: 7730-DC 1 3045220 85 T-5 2 3045214/ 85' },
    { id: 'src-2', name: 'Container Supply_20251014.pdf', mimeType: 'application/pdf', parents: ['fold-rey'], createdTime: '2025-10-14T10:00:00Z', text: '3044661 v' },
    { id: 'dst-1', name: '25-10-14--RN--R-00001.pdf', mimeType: 'application/pdf', parents: [DEST], createdTime: '2026-10-01T10:00:00Z', text: '3044661' },
    { id: 'fold-prod', name: 'Production Slips', mimeType: FOLDER, parents: [ARCH] },
    { id: 'prod-1', name: 'scan_0601.pdf', mimeType: 'application/pdf', parents: ['fold-prod'], text: '3045220 3044661' },
    { id: 'prod-2', name: 'Production Slips 2025-10.pdf', mimeType: 'application/pdf', parents: ['fold-rey'], text: '3045220' },
    { id: 'xls-1', name: '26-09-30 Current.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', parents: ['mine'], text: '3045220 3044661' });
  await call('saveReceiver', [{ date: '2025-10-14', supplier: 'RN' }, '', 'op-26-r1']);
  // A search logged before the archive limit (no Scope) doesn't count.
  f.books[SID].tabs['Drive Search'] = { id: 990, rows: [['Mill', 'File ID', 'File Name', 'File Link', 'Folder ID', 'Folder Name', 'File Date', 'Searched At'],
    ['3045220', 'out-1', 'Steel report.pdf', 'x', 'mine', '', '', '2026-01-01 00:00:00'],
    ['3044661', 'prod-1', 'scan_0601.pdf', 'x', 'fold-prod', 'Production Slips', '', '2026-01-02 00:00:00', ARCH]], rowCount: 1000, colCount: 40 };
  f.books[SID].order.push('Drive Search');
  const s1 = await call('driveSearchMills', [false]);
  ok('drive: searched every unassigned mill once', s1.ok && s1.result.searched === 5 && s1.result.remaining === 0 && s1.result.found === 3, s1);
  const s2 = await call('driveSearchMills', [false]);
  ok('drive: nothing left to search', s2.ok && s2.result.searched === 0, s2);
  const g = await call('getDriveMatches', []);
  const gr = g.ok ? g.result.groups : [];
  const gid = (id) => gr.filter((x) => x.fileId === id)[0];
  ok('drive: the copy in the receivers folder comes first, pointing at its receiver', gr[0] && gr[0].fileId === 'dst-1' && gr[0].receiver === 'R-00001' && gr[0].tickets[0].ticket === '303', gr);
  ok('drive: a scan groups its tickets, with folder and suggested supplier / PO', gid('src-1') && gid('src-1').tickets.length === 2 && gid('src-1').folderName === '2025 Reynolds'
    && gid('src-1').mills.join() === '3045214,3045220', gid('src-1'));
  ok('drive: an original already copied points to the copy', gid('src-2') && gid('src-2').coveredBy.join() === 'R-00001', gid('src-2'));
  ok('drive: spreadsheets are not searched', !gid('xls-1'));
  ok('drive: nothing titled Production Slips (file or folder)', !gid('prod-1') && !gid('prod-2'), gr.map((x) => x.fileId));
  ok('drive: only scans inside the archive folder', !gid('out-1'), gr.map((x) => x.fileId));
  ok('drive: not found and not searchable listed', g.result.misses.map((x) => x.mill).join() === '9999999,M77' && g.result.noMill >= 1 && g.result.unsearched === 0, g.result);
  // Approve the scan: new receiver, copy, attach (first try loses the attach's log append).
  const rec = { fileId: 'src-1', date: '2025-10-28', supplier: 'rn', pos: '7730-DC', notes: '', skidIds: ['SKD-000070', 'SKD-000071'] };
  f.faults.push({ match: isMasterStamp, mode: 'before', status: 400, times: 1 });
  const a1 = await call('approveDriveMatch', [rec, 'Jo', 'op-26-a']);
  ok('drive approve: failed attach reported', !a1.ok, a1);
  const a2 = await call('approveDriveMatch', [rec, 'Jo', 'op-26-a']);
  const copies = f.drive.files.filter((x) => (x.parents || []).includes(DEST) && /R-00002/.test(x.name));
  ok('drive approve: one receiver, one copy named for it', a2.ok && a2.result.receiver === 'R-00002' && f.rows(SID, 'Receivers').length === 2 && copies.length === 1 && copies[0].name === '25-10-28--RN--R-00002.pdf', [a2, copies]);
  const r2 = f.rows(SID, 'Receivers').filter((x) => x['Receiver ID'] === 'R-00002')[0];
  ok('drive approve: linked to the copy, source remembered', r2['Drive Link'] === 'https://drive.google.com/file/d/' + copies[0].id + '/view' && r2['Source File ID'] === 'src-1', r2);
  ok('drive approve: tickets on it, numbers kept', skidRow(f, 'SKD-000070')['Receiver'] === 'R-00002' && skidRow(f, 'SKD-000071')['Receiver'] === 'R-00002' && r2['Mill Numbers'] === '3045214, 3045220', r2);
  const a3 = await call('approveDriveMatch', [rec, 'Jo', 'op-26-a']);
  ok('drive approve: again with the same op changes nothing', a3.ok && f.rows(SID, 'Receivers').length === 2 && f.drive.files.filter((x) => /R-00002/.test(x.name)).length === 1
    && skidRow(f, 'SKD-000070')['Receiver'] === 'R-00002', a3);
  const a4 = await call('approveDriveMatch', [{ receiverId: 'R-00001', skidIds: ['SKD-000073'] }, 'Jo', 'op-26-b']);
  ok('drive: attach to the receiver already in the folder', a4.ok && !a4.result.created && skidRow(f, 'SKD-000073')['Receiver'] === 'R-00001', a4);
  // A My Drive folder: Google refuses the service account's copy -> linked to the original.
  f.books[SID].tabs['Steel Tickets'].rows.push(skid('305', 'SKD-000075', 'Current', 10, 50, { 'Mill': '5550001' }));
  f.drive.files.push({ id: 'src-3', name: 'TCC_0915.pdf', mimeType: 'application/pdf', parents: ['fold-tcc-sep'], createdTime: '2026-09-15T08:00:00Z', text: '5550001' });
  f.drive.quota = true;
  await call('driveSearchMills', [false]);
  const gq = await call('getDriveMatches', []);
  ok('drive: a folder two levels down is searched too', gq.ok && gq.result.groups.some((x) => x.fileId === 'src-3' && x.folderName === 'September'), gq.result && gq.result.groups.map((x) => [x.fileId, x.folderName]));
  const q = await call('approveDriveMatch', [{ fileId: 'src-3', date: '2026-09-15', supplier: 'TCC', skidIds: ['SKD-000075'] }, 'Jo', 'op-26-q']);
  const r3 = f.rows(SID, 'Receivers').filter((x) => x['Receiver ID'] === 'R-00003')[0];
  ok('drive: copy refused -> receiver still made, linked to the original, told why', q.ok && q.result.copy && !q.result.copy.copied && /My Drive/.test(q.result.copy.copyError)
    && q.result.copy.copyName === '26-09-15--TCC--R-00003.pdf' && r3 && r3['Drive Link'] === 'https://drive.google.com/file/d/src-3/view' && skidRow(f, 'SKD-000075')['Receiver'] === 'R-00003', [q, r3]);
  f.drive.quota = false;
  // Search again finds a scan added later for a mill that wasn't found.
  f.drive.files.push({ id: 'src-4', name: 'late.pdf', mimeType: 'application/pdf', parents: ['fold-tcc'], text: '9999999' });
  const ag = await call('driveSearchMills', [true]);
  ok('drive: search again only re-searches the misses', ag.ok && ag.result.searched === 2 && ag.result.found === 1, ag);
  const ag2 = await call('driveSearchMills', [ag.result.cutoff]);
  ok('drive: ...once', ag2.ok && ag2.result.searched === 0, ag2);
  const g2 = await call('getDriveMatches', []);
  ok('drive: approved files drop off the list; the late scan shows', g2.ok && !g2.result.groups.some((x) => x.fileId === 'src-1' || x.fileId === 'dst-1') && g2.result.groups.some((x) => x.fileId === 'src-4')
    && g2.result.misses.map((x) => x.mill).join() === 'M77', g2.result && g2.result.groups);
  const bad = await call('approveDriveMatch', [{ fileId: 'src-4', supplier: 'TCC', skidIds: [] }, 'Jo', 'op-26-x']);
  ok('drive: approve needs a ticket', !bad.ok && /ticket/.test(bad.error), bad);
  f.books[SID].tabs['Steel Tickets'].rows.push(skid('306', 'SKD-000076', 'Current', 10, 50, { 'Mill': '7770001' }));
  const ns = await call('driveSearchMills', [false], Object.assign({}, envBase, { RECEIVER_SOURCE_FOLDER: 'not-shared' }));
  ok('drive: archive folder not shared -> says to share it', !ns.ok && /Share it with the service account/.test(ns.error), ns);
}

// 27. Fresh Import with a "Used In Production" tab (any capitals): each ticket comes in once as Used,
//     dated the last day it was used, the other days in System Notes; a ticket still on Current / WIP
//     stays open with its used days noted; bad / future dates are reported.
{ const f = fresh();
  const addTab = (name, rows) => { f.books[SID].tabs[name] = { id: 960 + f.books[SID].order.length, rows, rowCount: 1000, colCount: 40 }; f.books[SID].order.push(name); };
  addTab('Current', [['Ticket', 'QTY/LOAD', 'Mill'], ['500', 10, 'M5']]);
  addTab('WIP', [['Ticket', 'QTY/LOAD', 'Mill'], ['101425-005', 975, '467268']]);
  const U = ['Date Used', 'Ticket', 'Row', 'Supplier', 'Weight', 'Cost', 'Litho', 'Mill', 'QTY/LOAD', 'PO Number'];
  addTab('Used In Production', [U,
    ['260918-002', '081826-007', 'M-001', 'RN', '4,570.00', '$71.62', '', '3076992', 1568, '8474-DC'],
    ['260916-005', '081826-007', 'M-001', 'RN', '4,570.00', '$71.62', '', '3076992', 1568, '8474-DC'],
    ['260924-004', '081826-007', 'M-001', 'RN', '4,570.00', '$71.62', '', '3076992', 368, '8474-DC'],
    ['260605-001', '031626-100', 'M-001', 'KG', '5,435.00', '$84.63', '19.38', 'DOK0298C01', 1300, '7756-DC'],
    ['290918-001', '091126-012', '', 'RN', '2,565.00', '$72.37', '0', '3082865', 1031, '8780-DC'],
    ['261340-001', '091126-013', '', 'RN', '10', '$1', '', 'X1', 1, ''],
    ['260720-005', '101425-005', 'W-013', 'LS', '3,897.00', '$78.85', '9.69', '467268', 527, '7323-DC'],
    ['', '', '', '', '', '', '', '', '', '']]);
  const imp = await call('importStaging', ['op-27-i']);
  const st = f.rows(SID, 'Steel Tickets');
  const used = st.filter((r) => r['Status'] === 'Used');
  const row = (t) => st.filter((r) => r['Ticket'] === t);
  ok('used import: counts (one Used row per ticket)', imp.ok && imp.result.current === 1 && imp.result.wip === 1 && imp.result.used === 4 && imp.result.usedLines === 7
    && imp.result.total === 6 && imp.result.usedTab === 'Used In Production', imp);
  ok('used import: Used rows after Current / WIP with new Skid IDs', used.length === 4 && used[0]['Skid ID'] === 'SKD-000003', used.map((r) => r['Skid ID']));
  const kg = row('031626-100')[0];
  ok('used import: date used recorded, every column carried', kg['Used At'] === '2026-06-05' && kg['Used Via'] === 'Import' && kg['Date Used'] === '260605-001'
    && kg['Row'] === 'M-001' && kg['Supplier'] === 'KG' && kg['Mill'] === 'DOK0298C01' && kg['PO Number'] === '7756-DC' && !kg['System Notes'], kg);
  const md = row('081826-007');
  ok('used import: used on several days -> one row, the last day, every day noted', md.length === 1 && md[0]['Used At'] === '2026-09-24' && md[0]['QTY/LOAD'] === '368'
    && md[0]['Date Used'] === '260916-005, 260918-002, 260924-004'
    && md[0]['System Notes'] === 'Used in production on 3 days: 2026-09-16 (QTY 1568), 2026-09-18 (QTY 1568), 2026-09-24 (QTY 368)'
    && imp.result.usedMultiDay.join() === '081826-007 (3 days)', [md, imp.result.usedMultiDay]);
  const op = row('101425-005');
  ok('used import: still on WIP -> stays one WIP skid, the used day noted', op.length === 1 && op[0]['Status'] === 'WIP' && !op[0]['Used At']
    && op[0]['System Notes'] === 'Used in production 2026-07-20 (QTY 527) (from Access)' && imp.result.usedAlsoOpen.join() === '101425-005', [op, imp.result.usedAlsoOpen]);
  ok('used import: a bad date is blank and reported', !row('091126-013')[0]['Used At'] && imp.result.usedBadDate.join() === '091126-013 (261340-001)', imp.result);
  ok('used import: a future date is kept but reported', row('091126-012')[0]['Used At'] === '2029-09-18' && imp.result.usedFutureDate.join() === '091126-012 (290918-001)', imp.result);
  ok('used import: logged', /Used 4\)/.test(f.rows(SID, 'Transactions').filter((r) => r['Item'] === 'FRESH IMPORT')[0]['Notes'] || ''), f.rows(SID, 'Transactions'));
  // "$84.63" reads as 84.63 (not 0) in the reports; a multi-day ticket is counted once.
  const rp = await call('getDepartmentReport', ['2026-06-01', '2026-09-30', 'direct']);
  const rows = rp.ok ? (rp.result.sections || []).filter((x) => x.key === 'direct')[0].rows : [];
  ok('used import: in the used report once each, with cost', rows.length === 2 && rows.filter((r) => r.ticket === '031626-100')[0].cost === 84.63
    && rows.filter((r) => r.ticket === '081826-007').length === 1, rows);
  // No Used tab: Current / WIP only, as before.
  delete f.books[SID].tabs['Used In Production']; f.books[SID].order = f.books[SID].order.filter((n) => n !== 'Used In Production');
  const imp2 = await call('importStaging', ['op-27-j']);
  ok('used import: no tab -> skipped', imp2.ok && imp2.result.used === 0 && imp2.result.usedTab === '' && imp2.result.total === 2 && !f.rows(SID, 'Steel Tickets').filter((r) => r['Ticket'] === '101425-005')[0]['System Notes'], imp2);
}

// 28. Begin trace: steel of a size (End Use diameter) used on the production days around a date.
{ const f = fresh();
  const H = ['Ticket', 'Skid ID', 'Status', 'Supplier', 'Mill', 'End Use', 'PO Number', 'QTY/LOAD', 'Used At', 'Used Via', 'Date Used', 'System Notes', 'Receiver'];
  const row = (o) => H.map((h) => (o[h] == null ? '' : o[h]));
  f.books[SID].tabs['Steel Tickets'].rows = [H,
    row({ 'Ticket': '061226-006', 'Skid ID': 'SKD-1', 'Status': 'Used', 'Supplier': 'RN', 'Mill': '3069131', 'End Use': '401 ENDS', 'Used At': '2026-07-24', 'Date Used': '260714-002, 260724-003' }),
    row({ 'Ticket': '061226-007', 'Skid ID': 'SKD-2', 'Status': 'Used', 'Supplier': 'RN', 'Mill': '3069132', 'End Use': '401X400', 'Used At': '2026-07-14 09:30:00', 'Receiver': 'R-00001' }),
    row({ 'Ticket': '040626-013', 'Skid ID': 'SKD-3', 'Status': 'Used', 'Supplier': 'RN', 'Mill': '3059113', 'End Use': '401 ENDS', 'Used At': '2026-07-10' }),
    row({ 'Ticket': '101425-005', 'Skid ID': 'SKD-4', 'Status': 'WIP', 'Supplier': 'LS', 'Mill': '467268', 'End Use': '401X411', 'System Notes': 'Used in production 2026-07-14 (QTY 527) (from Access)' }),
    row({ 'Ticket': '020926-102', 'Skid ID': 'SKD-5', 'Status': 'Used', 'Supplier': 'KG', 'Mill': 'DOK0768C03', 'End Use': '603X700', 'Used At': '2026-07-14' }),
    row({ 'Ticket': '070626-015', 'Skid ID': 'SKD-6', 'Status': 'Used', 'Supplier': 'RN', 'Mill': '1613011041', 'End Use': '401X400', 'Used At': '2026-07-31' }),
    row({ 'Ticket': '100000-001', 'Skid ID': 'SKD-7', 'Status': 'Current', 'Supplier': 'RN', 'Mill': 'X', 'End Use': '401X400' }),
    row({ 'Ticket': '050526-003', 'Skid ID': 'SKD-8', 'Status': 'Used', 'Supplier': 'RN', 'Mill': '3060537', 'End Use': '211 OIL', 'Used At': '2026-07-14' })];
  await call('saveReceiver', [{ date: '2026-06-12', supplier: 'RN' }, '', 'op-28-r']);
  const sz = await call('getUseTrace', ['2026-07-14', '', 1]);
  ok('trace: what was used ON that day, by line — bodies of every height together, ends apart, odd ones alone', sz.ok
    && sz.result.sizes.map((z) => z.key + '=' + z.label + ':' + z.count).join() === '211 OIL=211 OIL:1,401 BODIES=401 Bodies:2,401 ENDS=401 Ends:1,603 BODIES=603 Bodies:1'
    && sz.result.sizes[1].endUses.map((e) => e.endUse).join() === '401X400,401X411' && sz.result.dayCount === 5, sz.result && sz.result.sizes);
  const sz0 = await call('getUseTrace', ['2026-07-12', '', 1]);
  ok('trace: a day with nothing used offers the nearest production days', sz0.ok && !sz0.result.sizes.length && sz0.result.prevDay === '2026-07-10' && sz0.result.nextDay === '2026-07-14', sz0.result);
  const t = await call('getUseTrace', ['2026-07-14', '401', 1]);
  const dl = t.ok ? t.result.dayList : [];
  ok('trace: the calendar day before / of / after', dl.map((x) => x.rel + x.offset + ' ' + x.date + ' ' + x.tickets.length).join() === 'before1 2026-07-13 0,on0 2026-07-14 3,after1 2026-07-15 0', dl.map((x) => [x.rel, x.date, x.tickets.length]));
  const on = dl[1] ? dl[1].tickets : [];
  ok('trace: the day of lists every 401 ticket used that day (multi-day, partial, timestamped)', on.map((x) => x.ticket).join() === '101425-005,061226-006,061226-007', on.map((x) => x.ticket));
  const t7 = on.filter((x) => x.ticket === '061226-007')[0], t6 = on.filter((x) => x.ticket === '061226-006')[0], t4 = on.filter((x) => x.ticket === '101425-005')[0];
  ok('trace: each ticket has supplier, mill and receiver', t7 && t7.supplier === 'RN' && t7.mill === '3069132' && t7.receiver === 'R-00001' && /R-00001/.test(t7.receiverName), t7);
  ok('trace: multi-day and partly used tickets flagged', t6 && t6.daysCount === 2 && t6.usedDays.join() === '2026-07-14,2026-07-24' && t4 && t4.stillOpen && t4.status === 'WIP', [t6, t4]);
  ok('trace: other sizes left out', !on.some((x) => x.ticket === '020926-102'));
  const tb = await call('getUseTrace', ['2026-07-14', '401 BODIES', 1]);
  ok('trace: 401 Bodies = every 401 height (a changeover is covered), no ends', tb.ok && tb.result.label === '401 Bodies' && tb.result.dayList[1].tickets.map((y) => y.ticket).join() === '101425-005,061226-007', tb.result && tb.result.dayList[1].tickets.map((y) => y.ticket));
  const ta = await call('getUseTrace', ['2026-07-14', 'ALL', 1]);
  ok('trace: all steel used that day', ta.ok && ta.result.label === 'All steel' && ta.result.dayList[1].tickets.length === 5, ta.result && ta.result.dayList[1].tickets.map((y) => y.ticket));
  ok('trace: each ticket says who it was for and whether it was coated', tb.ok && 'litho' in tb.result.dayList[1].tickets[0] && 'comments' in tb.result.dayList[1].tickets[0]);
  const te = await call('getUseTrace', ['2026-07-14', '401 ends', 1]);
  ok('trace: by one end use — only its tickets', te.ok && te.result.label === '401 Ends' && te.result.dayList.map((x) => x.date + ':' + x.tickets.map((y) => y.ticket).join('+')).join() === '2026-07-13:,2026-07-14:061226-006,2026-07-15:', te.result && te.result.dayList.map((x) => [x.date, x.tickets.map((y) => y.ticket)]));
  const t2 = await call('getUseTrace', ['2026-07-14', '401', 2]);
  ok('trace: 2 days each side', t2.ok && t2.result.dayList.map((x) => x.rel + x.offset + ' ' + x.date).join() === 'before2 2026-07-12,before1 2026-07-13,on0 2026-07-14,after1 2026-07-15,after2 2026-07-16', t2.result && t2.result.dayList.map((x) => x.date));
  const t5 = await call('getUseTrace', ['2026-07-11', '401', 1]);
  ok('trace: across a month / the steel on the day after', t5.ok && t5.result.dayList.map((x) => x.date + ' ' + x.tickets.length).join() === '2026-07-10 1,2026-07-11 0,2026-07-12 0', t5.result && t5.result.dayList);
  const tm = await call('getUseTrace', ['2026-08-01', '401', 1]);
  ok('trace: month boundary', tm.ok && tm.result.dayList.map((x) => x.date + ' ' + x.tickets.length).join() === '2026-07-31 1,2026-08-01 0,2026-08-02 0', tm.result && tm.result.dayList);
  const t3 = await call('getUseTrace', ['2026-07-12', '401', 1]);
  ok('trace: a day with nothing used still shows, with its neighbours', t3.ok && t3.result.dayList.map((x) => x.rel + ' ' + x.date + ' ' + x.tickets.length).join() === 'before 2026-07-11 0,on 2026-07-12 0,after 2026-07-13 0', t3.result && t3.result.dayList.map((x) => [x.rel, x.date, x.tickets.length]));
  const bad = await call('getUseTrace', ['', '401', 1]);
  ok('trace: needs a date', !bad.ok && /date/.test(bad.error), bad);
}

// 29. A Liner is a press: its runs land in the Press report, not Metal Lines
{ const f = fresh();
  const run = await call('createRun', ['A Liner', 'Ann', '', 'op-29-r']);
  ok('run on A Liner', run.ok && run.result.machine === 'A Liner', run);
  const id = run.result.runId;
  const add = await call('runAddSkid', [id, 'SKD-000001', 'Ann', 'op-29-a']);
  ok('skid loaded', add.ok, add);
  const sub = await call('submitRun', [id, 'Ann', 'op-29-s']);
  ok('submitted', sub.ok, sub);
  const fin = await call('finishRun', [id, { 'SKD-000001': 1000 }, 'Ann', 'op-29-f']);
  ok('finished', fin.ok && skidRow(f, 'SKD-000001')['Status'] === 'Used', fin);
  const d0 = '2000-01-01', d1 = '2100-01-01';
  const rep = await call('getDepartmentReport', [d0, d1, 'all']);
  const sec = (k) => ((rep.result && rep.result.sections) || []).filter((x) => x.key === k)[0] || { rows: [] };
  ok('A Liner run is in the Press report', rep.ok && sec('press').rows.some((r) => r.machine === 'A Liner'), rep.ok ? sec('press') : rep);
  ok('and not in Metal Lines', !sec('lines').rows.some((r) => r.machine === 'A Liner'));
}

// 30. Coil changeover: two coils back to back, the skid across the change carries both mills
{ const fake2 = makeFake({ [SID]: { 'Steel Tickets': [MASTER_H,
    skid('C-1', 'SKD-000006', 'Current', '', 20000, { 'C/S': 'C', 'Mill': 'M77', 'End Use': '603X700' }),
    skid('C-2', 'SKD-000007', 'Current', '', 18000, { 'C/S': 'C', 'Mill': 'M88', 'End Use': '603X700' }),
  ], 'Transactions': [TX_H] } });
  globalThis.fetch = fake2.fetchImpl;
  const skids = [{ weight: 1000, qty: 250, coils: [0] }, { weight: 900, coils: [0, 1], parts: [175, 1125] }, { weight: 1100, qty: 260, coils: [1] }];
  const info = { operator: 'Giovanni', start: '08:00', end: '14:30', spoilage: [15, 10] };
  const r = await call('cutCoil', [['SKD-000006', 'SKD-000007'], '2026-10-07', 1, skids, false, 'op-30-c', info]);
  ok('changeover cut ok', r.ok && r.result.created === 3, r);
  const kids = fake2.rows(SID, 'Steel Tickets').filter((o) => /^100726-1/.test(o['Ticket']));
  ok('3 skids, tickets in order', kids.map((o) => o['Ticket']).join() === '100726-100,100726-101,100726-102', kids.map((o) => o['Ticket']));
  ok('changeover skid = the two coils\' sheets added up', kids[1]['QTY/LOAD'] == 1300 && /175 sheets from C-1 \[mill M77\] and 1125 from C-2 \[mill M88\]/.test(kids[1]['System Notes']), [kids[1]['QTY/LOAD'], kids[1]['System Notes']]);
  ok('operator on the skids', kids.every((o) => o['Last Updated By'] === 'Giovanni'));
  ok('mills: first coil, both, second coil', kids.map((o) => o['Mill']).join('|') === 'M77|M77 / M88|M88', kids.map((o) => o['Mill']));
  ok('changeover skid links both coils', kids[1]['Split Of'] === 'SKD-000006' && kids[1]['Also Cut From'] === 'SKD-000007' && /changeover/i.test(kids[1]['System Notes']), kids[1]);
  ok('skid after the change belongs to the second coil', kids[2]['Split Of'] === 'SKD-000007' && !kids[2]['Also Cut From']);
  const c1 = fake2.rows(SID, 'Steel Tickets').filter((o) => o['Skid ID'] === 'SKD-000006')[0];
  const c2 = fake2.rows(SID, 'Steel Tickets').filter((o) => o['Skid ID'] === 'SKD-000007')[0];
  ok('first coil ran out -> Used; last coil left open', c1['Status'] === 'Used' && c1['Used Via'] === 'Coil' && c2['Status'] === 'Current', [c1['Status'], c2['Status']]);
  const txs = fake2.rows(SID, 'Transactions');
  ok('a history row for each coil, naming the changeover', txs.length === 2 && txs.every((t) => /changeover with/.test(t['Notes'])), txs.map((t) => t['Notes']));
  ok('each coil\'s row says how many sheets of the changeover were its own, who ran it and when', /100726-101 \(175 of 1300, changeover with C-2\)/.test(txs[0]['Notes']) && /100726-101 \(1125 of 1300, changeover with C-1\)/.test(txs[1]['Notes'])
    && /by Giovanni \(08:00–14:30\)/.test(txs[0]['Notes']) && /spoilage 15/.test(txs[0]['Notes']) && txs[0]['Operator'] === 'Giovanni', txs.map((t) => t['Notes']));
  ok('spoilage saved on each coil', c1['Spoilage'] == 15 && c2['Spoilage'] == 10, [c1['Spoilage'], c2['Spoilage']]);
  const again = await call('cutCoil', [['SKD-000006', 'SKD-000007'], '2026-10-07', 1, skids, false, 'op-30-c']);
  ok('retry makes nothing new', again.ok && again.result.duplicate && fake2.rows(SID, 'Steel Tickets').length === 5 && fake2.rows(SID, 'Transactions').length === 2, again);
  const h = await call('getSkidHistory', ['SKD-000007']);
  ok('second coil\'s history lists the changeover skid and its own', h.ok && h.result.children.map((c) => c.ticket).sort().join() === '100726-101,100726-102', h.ok ? h.result.children : h);
  const h2 = await call('getSkidHistory', [kids[1]['Skid ID']]);
  ok('changeover skid shows both coils it came from', h2.ok && h2.result.parent.skidId === 'SKD-000006' && h2.result.alsoParent.skidId === 'SKD-000007', h2.ok ? [h2.result.parent, h2.result.alsoParent] : h2);
  const bad = await call('cutCoil', [['SKD-000006', 'SKD-000007'], '2026-10-07', 1, [{ weight: 1, qty: 1, coils: [0, 2] }], true, 'op-30-x']);
  ok('a changeover must join coils next to each other', !bad.ok && /next to each other/.test(bad.error), bad);
  const more = await call('cutCoil', ['SKD-000007', '2026-10-07', 1, [{ weight: 500, qty: 100 }], false, 'op-30-m']);
  const single = await call('cutCoil', ['SKD-000007', '2026-10-08', 1, [{ weight: 500, qty: 100 }], true, 'op-30-s']);
  ok('more cut the same day continues the numbering', more.ok && more.result.tickets[0].ticket === '100726-103', more.ok ? more.result.tickets : more);
  ok('a single coil still cuts as before', single.ok && single.result.created === 1 && fake2.rows(SID, 'Steel Tickets').filter((o) => o['Skid ID'] === 'SKD-000007')[0]['Status'] === 'Used', single);
}

// 31. An unfinished skid at the end of a run is finished by the next run and takes its first number
{ const fk = makeFake({ [SID]: { 'Steel Tickets': [MASTER_H,
    skid('C-3', 'SKD-000010', 'Current', '', 13000, { 'C/S': 'C', 'Mill': '26HCD20181', 'End Use': '603 ENDS' }),
    skid('C-4', 'SKD-000011', 'Current', '', 13000, { 'C/S': 'C', 'Mill': '26HCD20190', 'End Use': '603 ENDS' }),
    skid('C-5', 'SKD-000012', 'Current', '', 13000, { 'C/S': 'C', 'Mill': '26HCD20200', 'End Use': '603 ENDS' }),
    skid('C-6', 'SKD-000013', 'Current', '', 13000, { 'C/S': 'C', 'Mill': '26HCD20210', 'End Use': '603 ENDS' }),
  ], 'Transactions': [TX_H] } });
  globalThis.fetch = fk.fetchImpl;
  const row = (id) => fk.rows(SID, 'Steel Tickets').filter((o) => o['Skid ID'] === id)[0];
  // Day 1: -200, -201 off coil 3, which runs out with 925 sheets on a skid that isn't full.
  const d1 = await call('cutCoil', [['SKD-000010'], '2026-09-10', 2, [{ qty: 1300, coils: [0] }, { qty: 1300, coils: [0] }], true, 'op-31-a', { operator: 'Giovanni', carryOut: 925 }]);
  ok('day 1: 2 skids, the unfinished one isn\'t made yet', d1.ok && d1.result.tickets.map((t) => t.ticket).join() === '091026-200,091026-201', d1);
  ok('day 1: coil 3 is FIN (Used) and holds the 925 for line 2', row('SKD-000010')['Status'] === 'Used' && row('SKD-000010')['Carry Over'] == 925 && row('SKD-000010')['Carry Over Line'] == 2 && row('SKD-000010')['Carry Over Date'] === '2026-09-10', row('SKD-000010'));
  const all = await call('getAllTickets', []);
  ok('the page sees the carry-over', all.ok && all.result.filter((t) => t.skidId === 'SKD-000010')[0].carryOver === 925);
  // Day 2: a new coil's first 375 finish it as the day's -200, then -201 off the new coil.
  const d2 = await call('cutCoil', [['SKD-000010', 'SKD-000011'], '2026-09-11', 2,
    [{ coils: [0, 1], parts: [925, 375] }, { qty: 1300, coils: [1] }], false, 'op-31-b', { operator: 'Giovanni', carryIn: { skidId: 'SKD-000010' } }]);
  ok('day 2 ok', d2.ok, d2);
  const k2 = fk.rows(SID, 'Steel Tickets').filter((o) => /^091126-2/.test(o['Ticket']));
  ok('day 2: -200 is 925 + 375 with both mills', k2[0] && k2[0]['Ticket'] === '091126-200' && k2[0]['QTY/LOAD'] == 1300 && k2[0]['Mill'] === '26HCD20181 / 26HCD20190'
    && k2[0]['Split Of'] === 'SKD-000010' && k2[0]['Also Cut From'] === 'SKD-000011' && /925 sheets from C-3/.test(k2[0]['System Notes']), k2[0]);
  ok('day 2: -201 off the new coil', k2[1] && k2[1]['Ticket'] === '091126-201' && k2[1]['Mill'] === '26HCD20190');
  ok('yesterday\'s coil keeps its Used date; its carry is cleared', row('SKD-000010')['Used At'] === '2026-09-10' && !row('SKD-000010')['Carry Over'], row('SKD-000010'));
  ok('the new coil stays open', row('SKD-000011')['Status'] === 'Current');
  const tx = fk.rows(SID, 'Transactions').filter((t) => t['Skid ID'] === 'SKD-000010');
  ok('coil 3 history: cut on day 1 (925 left), finished on day 2', tx.length === 2 && /925 sheets on an unfinished skid/.test(tx[0]['Notes']) && tx[1]['Item'] === 'UNFINISHED SKID FINISHED'
    && /091126-200 \(925 of 1300/.test(tx[1]['Notes']) && /left unfinished on 2026-09-10/.test(tx[1]['Notes']), tx.map((t) => t['Item'] + ': ' + t['Notes']));
  const again = await call('cutCoil', [['SKD-000010', 'SKD-000011'], '2026-09-11', 2,
    [{ coils: [0, 1], parts: [925, 375] }, { qty: 1300, coils: [1] }], false, 'op-31-b', { operator: 'Giovanni', carryIn: { skidId: 'SKD-000010' } }]);
  ok('retry makes nothing new', again.ok && again.result.duplicate && fk.rows(SID, 'Steel Tickets').length === 8, again);
  const twice = await call('cutCoil', [['SKD-000010', 'SKD-000012'], '2026-09-12', 2, [{ coils: [0, 1], parts: [925, 375] }], true, 'op-31-c', { carryIn: { skidId: 'SKD-000010' } }]);
  ok('it can\'t be finished twice', !twice.ok && /already finished/.test(twice.error), twice);
  // Same coil both days: left open with 500 on a skid; the next run continues on that coil.
  const d3 = await call('cutCoil', [['SKD-000011'], '2026-09-12', 1, [], false, 'op-31-d', { carryOut: 500 }]);
  ok('a run can end with only the unfinished skid', d3.ok && d3.result.created === 0 && row('SKD-000011')['Carry Over'] == 500 && row('SKD-000011')['Status'] === 'Current', d3);
  const d4 = await call('cutCoil', [['SKD-000011'], '2026-09-13', 1, [{ qty: 1300, coils: [0] }], true, 'op-31-e', { carryIn: { skidId: 'SKD-000011' } }]);
  const d5 = await call('cutCoil', [['SKD-000012'], '2026-09-14', 1, [{ qty: 1000, coils: [0] }], false, 'op-31-f', { carryOut: 300 }]);
  const d6 = await call('cutCoil', [['SKD-000012', 'SKD-000013'], '2026-09-15', 1, [{ coils: [0, 1], parts: [300, 1000] }], false, 'op-31-g', { carryIn: { skidId: 'SKD-000012', only: true } }]);
  ok('an open coil whose skid is finished on another coil stays open', d5.ok && d6.ok && row('SKD-000012')['Status'] === 'Current' && !row('SKD-000012')['Used At'] && !row('SKD-000012')['Carry Over'], [d6, row('SKD-000012')]);
  const d7 = await call('cutCoil', [['SKD-000013'], '2026-09-16', 2, [{ qty: 1300, coils: [0] }], true, 'op-31-h', { carryOut: 725 }]);
  const dd = await call('discardCoilCarry', ['SKD-000013', 'Jonathan', 'op-31-x']);
  ok('discard: the unfinished skid is dropped, the coil stays Used', d7.ok && dd.ok && dd.result.discarded === 725 && !row('SKD-000013')['Carry Over'] && row('SKD-000013')['Status'] === 'Used', [dd, row('SKD-000013')]);
  const dtx = fk.rows(SID, 'Transactions').filter((t) => t['Item'] === 'UNFINISHED SKID DISCARDED');
  ok('discard: history says how many sheets', dtx.length === 1 && /725 sheets on the unfinished skid left on 2026-09-16 \(coil line 2\) were discarded/.test(dtx[0]['Notes']) && dtx[0]['Operator'] === 'Jonathan', dtx.map((t) => t['Notes']));
  const dd2 = await call('discardCoilCarry', ['SKD-000013', 'Jonathan', 'op-31-x']);
  ok('discard: retry is a no-op', dd2.ok && dd2.result.duplicate && fk.rows(SID, 'Transactions').filter((t) => t['Item'] === 'UNFINISHED SKID DISCARDED').length === 1, dd2);
  const dd3 = await call('discardCoilCarry', ['SKD-000013', 'Jonathan', 'op-31-y']);
  ok('discard: nothing left to discard', !dd3.ok && /already finished or discarded/.test(dd3.error), dd3);
  ok('same coil: the next run finishes it as -100, and the coil is FIN', d4.ok && d4.result.tickets[0].ticket === '091326-100' && row('SKD-000011')['Status'] === 'Used' && !row('SKD-000011')['Carry Over'], d4);
}

// 32. A coil-changeover skid shows both coils' receivers
{ const RH = ['Receiver ID', 'File Name', 'Date Received', 'Supplier', 'POs', 'Drive Link', 'Source File ID', 'Notes', 'Mill Numbers', 'Tickets', 'Created At', 'Created By', 'Last Updated At', 'Op ID'];
  const H = MASTER_H.concat(['Receiver']);
  const sk = (t, id, status, extra) => { const o = Object.assign({ 'Ticket': t, 'Skid ID': id, 'Status': status }, extra); return H.map((h) => (o[h] == null ? '' : o[h])); };
  const fk = makeFake({ [SID]: { 'Steel Tickets': [H,
    sk('C-7', 'SKD-000020', 'Current', { 'C/S': 'C', 'Mill': 'MA', 'End Use': '603 ENDS', 'Receiver': 'R-00011', 'Supplier': 'TCC' }),
    sk('C-8', 'SKD-000021', 'Current', { 'C/S': 'C', 'Mill': 'MB', 'End Use': '603 ENDS', 'Receiver': 'R-00118', 'Supplier': 'TCC' }),
    sk('C-9', 'SKD-000022', 'Current', { 'C/S': 'C', 'Mill': 'MC', 'End Use': '603 ENDS', 'Supplier': 'TCC' }),
    sk('C-10', 'SKD-000023', 'Current', { 'C/S': 'C', 'Mill': 'MD', 'End Use': '603 ENDS', 'Receiver': 'R-00200', 'Supplier': 'TCC' }),
  ], 'Transactions': [TX_H], 'Receivers': [RH,
    ['R-00011', '26-01-01--KG--R-00011', '2026-01-01', 'KG', '', 'https://drive/r11', '', '', '', '', '', '', '', ''],
    ['R-00118', '26-06-12--TCC--R-00118', '2026-06-12', 'TCC', '', 'https://drive/r118', '', '', '', '', '', '', '', ''],
    ['R-00200', '26-07-01--TCC--R-00200', '2026-07-01', 'TCC', '', '', '', '', '', '', '', '', '', ''],
  ] } });
  globalThis.fetch = fk.fetchImpl;
  const c1 = await call('cutCoil', [['SKD-000020', 'SKD-000021'], '2026-09-16', 1, [{ qty: 1300, coils: [0] }, { coils: [0, 1], parts: [175, 1125] }, { qty: 1300, coils: [1] }], true, 'op-32-a']);
  const c2 = await call('cutCoil', [['SKD-000022', 'SKD-000023'], '2026-09-17', 1, [{ coils: [0, 1], parts: [500, 800] }], true, 'op-32-b']);
  ok('cuts ok', c1.ok && c2.ok, [c1, c2]);
  const tk = (t) => fk.rows(SID, 'Steel Tickets').filter((o) => o['Ticket'] === t)[0];
  const h = await call('getSkidHistory', [tk('091626-101')['Skid ID']]);
  ok('changeover skid: first coil\'s receiver, then the second\'s', h.ok && h.result.skid.receiver === 'R-00011'
    && h.result.skid.moreReceivers.length === 1 && h.result.skid.moreReceivers[0].receiver === 'R-00118' && h.result.skid.moreReceivers[0].receiverFrom === 'C-8'
    && h.result.skid.moreReceivers[0].receiverLink === 'https://drive/r118', h.ok ? h.result.skid : h);
  const h0 = await call('getSkidHistory', [tk('091626-100')['Skid ID']]);
  ok('a skid off one coil: one receiver', h0.ok && h0.result.skid.receiver === 'R-00011' && h0.result.skid.moreReceivers.length === 0);
  const h2 = await call('getSkidHistory', [tk('091726-100')['Skid ID']]);
  ok('first coil has no receiver: the second coil\'s is shown', h2.ok && h2.result.skid.receiver === 'R-00200' && h2.result.skid.moreReceivers.length === 0, h2.ok ? h2.result.skid : h2);
  const rc = await call('getReceivers', []);
  const t1 = rc.ok && rc.result.tickets.filter((t) => t.ticket === '091626-101')[0];
  ok('Receivers screen: the changeover skid takes both', t1 && (t1.receiver || t1.via) === 'R-00011' && t1.alsoVia.map((a) => a.receiver).join() === 'R-00118', t1);
  const ms = await call('getMasterSheet', []);
  const m1 = ms.ok && ms.result.rows.filter((t) => t.ticket === '091626-101')[0];
  ok('Master sheet: both receivers', m1 && m1.receiver === 'R-00011' && m1.moreReceivers[0].receiver === 'R-00118', m1);
  await call('markUsedDirect', [[tk('091626-101')['Skid ID']], '2026-09-18', 'op-32-u']);
  const tr = await call('getUseTrace', ['2026-09-18', 'ALL', 1]);
  const row = tr.ok && tr.result.dayList[1].tickets.filter((t) => t.ticket === '091626-101')[0];
  ok('Begin trace shows both receivers', row && row.receiver === 'R-00011' && row.moreReceivers.map((r) => r.receiver).join() === 'R-00118', tr.ok ? tr.result.dayList[1] : tr);
}

// 33. Back out of a work session: Delete puts its skids back; a skid marked Used by mistake can be loaded
{ const f = fresh();
  const run = await call('createRun', ['Press 13', 'Ann', '', 'op-33-r']);
  const id = run.result.runId;
  await call('runAddSkid', [id, 'SKD-000001', 'Ann', 'op-33-a']);
  await call('runAddSkid', [id, 'SKD-000003', 'Ann', 'op-33-b']);
  ok('two skids on the run', skidRow(f, 'SKD-000001')['Status'] === 'In Production' && skidRow(f, 'SKD-000003')['Status'] === 'In Production');
  const d = await call('deleteRun', [id, 'Ann', 'op-33-d']);
  ok('deleted: both skids back', d.ok && d.result.returned === 2 && skidRow(f, 'SKD-000001')['Status'] === 'Current' && skidRow(f, 'SKD-000003')['Status'] === 'WIP'
    && !skidRow(f, 'SKD-000001')['Run ID'], d);
  const runRow = f.rows(SID, 'Production Runs').filter((r) => r['Run ID'] === id)[0];
  ok('the run is marked Deleted and leaves the open list', runRow['Status'] === 'Deleted');
  const open = await call('getProductionRuns', ['', 'open']);
  ok('not listed as open', open.ok && !open.result.some((r) => r.runId === id));
  const txs = f.rows(SID, 'Transactions').filter((r) => /deleted/.test(r['Notes'] || ''));
  ok('each skid logs why it came off', txs.length === 2, txs.length);
  const d2 = await call('deleteRun', [id, 'Ann', 'op-33-d']);
  ok('a retry is harmless', d2.ok && f.rows(SID, 'Transactions').filter((r) => /deleted/.test(r['Notes'] || '')).length === 2, d2);

  const run2 = await call('createRun', ['Press 13', 'Ann', '', 'op-33-r2']);
  const id2 = run2.result.runId;
  await call('runAddSkid', [id2, 'SKD-000002', 'Ann', 'op-33-c']);
  await call('submitRun', [id2, 'Ann', 'op-33-s']);
  const d3 = await call('deleteRun', [id2, 'Ann', 'op-33-d3']);
  ok('a submitted run can\'t be deleted', !d3.ok && /submitted/.test(d3.error) && skidRow(f, 'SKD-000002')['Status'] === 'In Production', d3);

  const run3 = await call('createRun', ['Press 14', 'Ann', '', 'op-33-r3']);
  const id3 = run3.result.runId;
  await call('runAddSkid', [id3, 'SKD-000004', 'Ann', 'op-33-e']);
  await call('runSkidPartial', [id3, 'SKD-000004', 100, 'Ann', 'op-33-p']);
  const d4 = await call('deleteRun', [id3, 'Ann', 'op-33-d4']);
  ok('a run with a partial already split off can\'t be deleted', !d4.ok && /partial/.test(d4.error), d4);

  await call('markUsedDirect', [['SKD-000005'], '2026-10-01', 'op-33-u']);
  const run4 = await call('createRun', ['Press 15', 'Ann', '', 'op-33-r4']);
  const id4 = run4.result.runId;
  const n1 = await call('runAddSkid', [id4, 'SKD-000005', 'Ann', 'op-33-f']);
  ok('a Used skid needs the screen to say so', !n1.ok && /already marked Used/.test(n1.error), n1);
  const n2 = await call('runAddSkid', [id4, 'SKD-000005', 'Ann', 'op-33-g', true]);
  const r5 = skidRow(f, 'SKD-000005');
  ok('"Not used — load it": back on the run, the Used mark cleared and noted', n2.ok && r5['Status'] === 'In Production' && r5['Run ID'] === id4 && !r5['Used At'] && !r5['Used Via']
    && /Was marked Used 2026-10-01 but wasn't used/.test(r5['System Notes'] || ''), r5);
  ok('and logged', txFor(f, 'SKD-000005').some((r) => r['Item'] === 'USED UNDONE — ADDED TO PRODUCTION'));
  await call('cutCoil', ['SKD-000006', '2026-10-01', 1, [{ qty: 1300, weight: 5000 }], true, 'op-33-k']);
  const n3 = await call('runAddSkid', [id4, 'SKD-000006', 'Ann', 'op-33-h', true]);
  ok('a cut coil can\'t come back', !n3.ok && /coil line/.test(n3.error), n3);
  const all = await call('getAllTickets', []);
  ok('tickets carry the day they were used', all.ok && all.result.filter((t) => t.skidId === 'SKD-000006')[0].usedOn === '2026-10-01', all.ok && all.result.filter((t) => t.skidId === 'SKD-000006')[0]);
}

// 34. A slitter / scroll LOAD keeps every receiver of the skids it was cut from
{ const RH = ['Receiver ID', 'File Name', 'Date Received', 'Supplier', 'POs', 'Drive Link', 'Source File ID', 'Notes', 'Mill Numbers', 'Tickets', 'Created At', 'Created By', 'Last Updated At', 'Op ID'];
  const H = MASTER_H.concat(['Receiver', 'Also Cut From', 'Split Of']);
  const sk = (t, id, status, extra) => { const o = Object.assign({ 'Ticket': t, 'Skid ID': id, 'Status': status, 'QTY/LOAD': 500 }, extra); return H.map((h) => (o[h] == null ? '' : o[h])); };
  const fk = makeFake({ [SID]: { 'Steel Tickets': [H,
    sk('A-1', 'SKD-000030', 'Current', { 'Mill': 'MA', 'Receiver': 'R-00011' }),
    sk('B-1', 'SKD-000031', 'Current', { 'Mill': 'MB', 'Receiver': 'R-00118' }),
    sk('X-1', 'SKD-000032', 'Current', { 'Mill': 'MX / MY', 'Receiver': 'R-00011', 'Also Cut From': 'SKD-000033' }),   // a coil-changeover skid
    sk('Y-1', 'SKD-000033', 'Used', { 'Mill': 'MY', 'Receiver': 'R-00200' }),
    sk('W-1', 'SKD-000034', 'WIP', { 'Mill': 'MW', 'Litho': 12 }),
    sk('1001', 'SKD-000040', 'Cut', { 'Mill': 'MA / MB', 'Cut Type': 'Slit', 'Load #': 1001 }),   // an older load: sources only in Slitter Pallets
  ], 'Transactions': [TX_H], 'Receivers': [RH,
    ['R-00011', '26-01-01--KG--R-00011', '2026-01-01', 'KG', '', 'https://drive/r11', '', '', '', '', '', '', '', ''],
    ['R-00118', '26-06-12--TCC--R-00118', '2026-06-12', 'TCC', '', 'https://drive/r118', '', '', '', '', '', '', '', ''],
    ['R-00200', '26-07-01--TCC--R-00200', '2026-07-01', 'TCC', '', '', '', '', '', '', '', '', '', ''],
  ], 'Slitter Pallets': [['Pallet ID', 'Session ID', 'Created On', 'Output Count', 'Composition', 'Skid ID', 'Load #', 'Notes', 'Op ID'],
    ['PAL-00001', 'SLT-00001', '2026-10-01', 50, JSON.stringify([{ skidId: 'SKD-000030', ticket: 'A-1', mill: 'MA', strips: 20 }, { skidId: 'SKD-000031', ticket: 'B-1', mill: 'MB', strips: 30 }]), 'SKD-000040', 1001, '', 'op-x'],
  ] } });
  globalThis.fetch = fk.fetchImpl;
  const h = await call('getSkidHistory', ['SKD-000040']);
  ok('older load: both source skids\' receivers', h.ok && h.result.skid.receiver === 'R-00011' && h.result.skid.receiverFrom === 'A-1'
    && h.result.skid.moreReceivers.map((r) => r.receiver + '<' + r.receiverFrom).join() === 'R-00118<B-1', h.ok ? h.result.skid : h);
  // A new load cut from B-1, then (mid-pallet) the changeover skid X-1: three receivers in all.
  const sess = await call('createSlitterSession', ['Scroll', '2 SS', 'Ann', '', 'op-34-s']);
  const sid = sess.result.sessionId;
  await call('slitterLoadSkid', [sid, 'SKD-000031', 'Ann', 'op-34-l']);
  await call('slitterSwitchSkid', [sid, 20, 'SKD-000032', 'Ann', 'op-34-w']);
  const fin = await call('slitterFinishPallet', [sid, 50, '', 'Ann', 'op-34-f']);
  ok('pallet made', fin.ok && fin.result.newLoadNo, fin);
  const load = fk.rows(SID, 'Steel Tickets').filter((o) => o['Cut Type'] && o['Skid ID'] !== 'SKD-000040')[0];
  ok('the new load records what it was cut from', load && load['Cut From'] === 'SKD-000031, SKD-000032', load);
  const h2 = await call('getSkidHistory', [load['Skid ID']]);
  const all = h2.ok ? [h2.result.skid.receiver].concat(h2.result.skid.moreReceivers.map((r) => r.receiver)) : [];
  ok('new load: every receiver, the changeover skid\'s two included', all.join() === 'R-00118,R-00011,R-00200', h2.ok ? h2.result.skid : h2);
  const rc = await call('getReceivers', []);
  const t = rc.ok && rc.result.tickets.filter((x) => x.skidId === load['Skid ID'])[0];
  ok('Receivers screen: the load sits under all three', t && t.via === 'R-00118' && t.alsoVia.map((a) => a.receiver).join() === 'R-00011,R-00200', t);
  ok('a load cut from raw steel is Current', load['Status'] === 'Current', load['Status']);
  await call('slitterSwitchSkid', [sid, 10, 'SKD-000034', 'Ann', 'op-34-w2']);
  await call('slitterFinishPallet', [sid, 40, '', 'Ann', 'op-34-f2']);
  const load2 = fk.rows(SID, 'Steel Tickets').filter((o) => o['Cut Type'] && o['Skid ID'] !== 'SKD-000040' && o['Skid ID'] !== load['Skid ID'])[0];
  ok('a load with coated (WIP) steel in it is WIP', load2 && load2['Status'] === 'WIP' && load2['Cut From'] === 'SKD-000032, SKD-000034', load2);
  const run = await call('createRun', ['Press 2', 'Ann', '', 'op-34-r']);
  await call('runAddSkid', [run.result.runId, load2['Skid ID'], 'Ann', 'op-34-a']);
  await call('deleteRun', [run.result.runId, 'Ann', 'op-34-d']);
  ok('off a run, a load goes back to its own status', fk.rows(SID, 'Steel Tickets').filter((o) => o['Skid ID'] === load2['Skid ID'])[0]['Status'] === 'WIP');
}

// 35. A new load's weight is estimated from the spec sheet (CanSpecs / EndSpecs), highest #OUT wins
{ const SPEC = '1NVCx-n9_Zha9u1HPyi3hGLBQ4EyWHx7AbA4zs36hbYc';
  const H = MASTER_H.concat(['Cut From']);
  const sk = (t, id, extra) => { const o = Object.assign({ 'Ticket': t, 'Skid ID': id, 'Status': 'Current', 'QTY/LOAD': 1000 }, extra); return H.map((h) => (o[h] == null ? '' : o[h])); };
  const CH = ['Can Size', 'Customer', 'Sheet Dia', 'Coil Width', '#OUT', 'Blank Dia', 'Blank Height', 'Basis Weight'];
  const EH = ['End Size', 'Customer', 'Sheet Dim 1', 'Sheet Dim 2', '#OUT', 'Strip Length (in)', 'Cut Edge (in)', 'Strip Width (in)'];
  const fk = makeFake({ [SID]: { 'Steel Tickets': [H,
      sk('A-1', 'SKD-000050', { 'End Use': '603X700', 'Width': 36, 'Length': 38.281, 'Weight': 5000 }),
      sk('B-1', 'SKD-000051', { 'End Use': '603 ENDS', 'Width': 30.6875, 'Length': 34.005, 'Weight': 2500 }),
      sk('C-1', 'SKD-000052', { 'End Use': '401X508', 'Width': 34, 'Length': 97.093, 'Weight': 3600 }),
      sk('D-1', 'SKD-000053', { 'End Use': '211 DIA', 'Width': 32.125, 'Length': 32.75, 'Weight': 4000 }),
    ], 'Transactions': [TX_H] },
    [SPEC]: {
      'CanSpecs': [['CAN BODY SCRAP — all sizes & sheet combinations'], ['Body blanks are rectangles'], CH,
        ['603X700 S/S', 'ALL', 38.281, 36, 10, 19.015, 7.165, '85-100'],
        ['603X700 S/S', 'OTHER', 38.281, 36, 9, 19.015, 7.165, '85-100'],
        ['603X700 S/S 8-OUT', 'ALL', 38.281, 28.87, 8, 19.015, 7.165, '85-100'],
        ['401X508 S/S', 'COFFEE', 37.093, 34, 18, 12.282, 5.645, '75']],
      'EndSpecs': [['CAN END SCRAP — all sizes & sheet combinations'], ['Offset (in):', 0.339], EH,
        ['603 END RECT.', 'STOCK', 27.75, 34.005, 20, 34.005, 6.769, 6.869],
        ['603 END SCROLL', 'STOCK', 34.005, 30.6875, 25, 34.005, 6.769, 6.869],
        ['401 END SCROLL', 'STOCK', 32.163, 32.6875, 56, 32.163, 4.540, 8.600]],
    } });
  globalThis.fetch = fk.fetchImpl;
  const loadOf = (r) => fk.rows(SID, 'Steel Tickets').filter((o) => String(o['Ticket']) === String(r.result.newLoadNo))[0];
  const s1 = await call('createSlitterSession', ['Slitter', '9 A', 'Ann', '', 'op-35-s1']);
  await call('slitterLoadSkid', [s1.result.sessionId, 'SKD-000050', 'Ann', 'op-35-l1']);
  const p1 = await call('slitterFinishPallet', [s1.result.sessionId, 300, '', 'Ann', 'op-35-f1']);
  ok('body blanks: 300 × (5 lb a sheet ÷ 10 out, the higher of the 36" rows) = 150 lb', p1.ok && p1.result.newLoadWeight === 150 && loadOf(p1)['Weight'] === 150 && loadOf(p1)['Weight Basis'] === 'Estimated from spec', p1.ok ? loadOf(p1) : p1);
  const s2 = await call('createSlitterSession', ['Scroll', '2 SS', 'Ann', '', 'op-35-s2']);
  await call('slitterLoadSkid', [s2.result.sessionId, 'SKD-000051', 'Ann', 'op-35-l2']);
  const p2 = await call('slitterFinishPallet', [s2.result.sessionId, 600, '', 'Ann', 'op-35-f2']);
  ok('scroll strips: 25 ends ÷ 5 a strip = 5 strips a sheet; 600 × 2.5 ÷ 5 = 300 lb', p2.ok && p2.result.newLoadWeight === 300, p2.ok ? loadOf(p2) : p2);
  await call('slitterLoadSkid', [s1.result.sessionId, 'SKD-000052', 'Ann', 'op-35-l3']);
  const p3 = await call('slitterFinishPallet', [s1.result.sessionId, 100, '', 'Ann', 'op-35-f3']);
  ok('sheet size not on the spec: highest #OUT for that End Use (100 × 3.6 ÷ 18 = 20 lb), and it says so', p3.ok && p3.result.newLoadWeight === 20 && /not on spec/.test(loadOf(p3)['Weight Basis']), p3.ok ? loadOf(p3) : p3);
  await call('slitterLoadSkid', [s1.result.sessionId, 'SKD-000053', 'Ann', 'op-35-l4']);
  const p4 = await call('slitterFinishPallet', [s1.result.sessionId, 50, '', 'Ann', 'op-35-f4']);
  ok('End Use not on the spec sheet: no weight, and the reason is saved', p4.ok && !p4.result.newLoadWeight && /211 DIA not on the spec sheet/.test(loadOf(p4)['Weight Basis']), p4.ok ? loadOf(p4) : p4);
  // A pallet that ran out mid-way: each skid's share adds up (A-1 for 100, then B-1 for 50 more).
  await call('slitterLoadSkid', [s2.result.sessionId, 'SKD-000050', 'Ann', 'op-35-l5']);
  await call('slitterSwitchSkid', [s2.result.sessionId, 100, 'SKD-000051', 'Ann', 'op-35-w5']);
  const p5 = await call('slitterFinishPallet', [s2.result.sessionId, 150, '', 'Ann', 'op-35-f5']);
  ok('a two-skid pallet: 100 × 0.5 + 50 × 0.5 = 75 lb', p5.ok && p5.result.newLoadWeight === 75, p5.ok ? loadOf(p5) : p5);
}
// 35b. The spec sheet not shared with the Worker: pallets still save, just without a weight
{ const f = fresh();
  const s1 = await call('createSlitterSession', ['Slitter', '9 A', 'Ann', '', 'op-35b-s']);
  await call('slitterLoadSkid', [s1.result.sessionId, 'SKD-000001', 'Ann', 'op-35b-l']);
  const p = await call('slitterFinishPallet', [s1.result.sessionId, 40, '', 'Ann', 'op-35b-f']);
  ok('no spec sheet: the pallet is still made', p.ok && p.result.newLoadNo && !p.result.newLoadWeight, p);
}

// 35c. A load carries its source skids' PO numbers
{ const H = MASTER_H.concat(['PO Number']);
  const sk = (t, id, po) => { const o = { 'Ticket': t, 'Skid ID': id, 'Status': 'Current', 'QTY/LOAD': 1000, 'Weight': 5000, 'PO Number': po }; return H.map((h) => (o[h] == null ? '' : o[h])); };
  const fk = makeFake({ [SID]: { 'Steel Tickets': [H, sk('P-1', 'SKD-000070', '7730-DC'), sk('P-2', 'SKD-000071', '22025-GZ'), sk('P-3', 'SKD-000072', '7730-DC')], 'Transactions': [TX_H] } });
  globalThis.fetch = fk.fetchImpl;
  const loadOf = (r) => fk.rows(SID, 'Steel Tickets').filter((o) => String(o['Ticket']) === String(r.result.newLoadNo))[0];
  const s1 = await call('createSlitterSession', ['Slitter', '9 A', 'Ann', '', 'op-35c-s']);
  await call('slitterLoadSkid', [s1.result.sessionId, 'SKD-000070', 'Ann', 'op-35c-l']);
  const p1 = await call('slitterFinishPallet', [s1.result.sessionId, 100, '', 'Ann', 'op-35c-f1']);
  ok('a load gets its source skid\'s PO number', p1.ok && loadOf(p1)['PO Number'] === '7730-DC', p1.ok ? loadOf(p1) : p1);
  await call('slitterSwitchSkid', [s1.result.sessionId, 40, 'SKD-000071', 'Ann', 'op-35c-w']);
  await call('slitterSwitchSkid', [s1.result.sessionId, 70, 'SKD-000072', 'Ann', 'op-35c-w2']);
  const p2 = await call('slitterFinishPallet', [s1.result.sessionId, 100, '', 'Ann', 'op-35c-f2']);
  ok('a load from skids on two POs lists both, once each', p2.ok && loadOf(p2)['PO Number'] === '7730-DC / 22025-GZ', p2.ok ? loadOf(p2) : p2);
}
// 36. Database warnings: skids that look mis-typed against the spec sheet (display only)
{ const SPEC = '1NVCx-n9_Zha9u1HPyi3hGLBQ4EyWHx7AbA4zs36hbYc';
  const H = MASTER_H.concat(['BW', 'C/S', 'Cut Type', 'End Use', 'Width', 'Length', 'Weight', 'QTY/LOAD'].filter((h) => MASTER_H.indexOf(h) === -1));
  const sk = (t, id, extra) => { const o = Object.assign({ 'Ticket': t, 'Skid ID': id, 'Status': 'Current' }, extra); return H.map((h) => (o[h] == null ? '' : o[h])); };
  const CH = ['Can Size', 'Customer', 'Sheet Dia', 'Coil Width', '#OUT'];
  const EH = ['End Size', 'Customer', 'Sheet Dim 1', 'Sheet Dim 2', '#OUT', 'Strip Length (in)', 'Cut Edge (in)', 'Strip Width (in)'];
  // 34 × 37.093 × 1000 sheets × BW 75 ÷ 31,360 ≈ 3,016 lb
  const good = { 'End Use': '401X508', 'Width': 34, 'Length': 37.093, 'QTY/LOAD': 1000, 'BW': 75, 'Weight': 3000 };
  const fk = makeFake({ [SID]: { 'Steel Tickets': [H,
      sk('OK-1', 'SKD-000060', good),
      sk('SZ-1', 'SKD-000061', Object.assign({}, good, { 'Length': 97.093, 'Weight': 3000 })),
      sk('EU-1', 'SKD-000062', Object.assign({}, good, { 'End Use': '211 DIA' })),
      sk('WT-1', 'SKD-000063', Object.assign({}, good, { 'Weight': 13830 })),
      sk('OK-2', 'SKD-000064', Object.assign({}, good, { 'Width': 37.093, 'Length': 34, 'Weight': 3300 })),   // turned round, +9%
      sk('CO-1', 'SKD-000065', Object.assign({}, good, { 'C/S': 'C', 'End Use': '211 DIA' })),
      sk('US-1', 'SKD-000066', Object.assign({}, good, { 'Status': 'Used', 'End Use': '211 DIA' })),
      sk('LD-1', 'SKD-000067', Object.assign({}, good, { 'Cut Type': 'Slit', 'QTY/LOAD': 9000 })),
      sk('EN-1', 'SKD-000068', { 'End Use': '603 ENDS', 'Width': 34.005, 'Length': 30.6875, 'QTY/LOAD': 1000, 'BW': 85, 'Weight': 2830 }),
    ], 'Transactions': [TX_H] },
    [SPEC]: {
      'CanSpecs': [['CAN BODY SCRAP'], CH, ['401X508 S/S', 'COFFEE', 37.093, 34, 18]],
      'EndSpecs': [['CAN END SCRAP'], EH, ['603 END SCROLL', 'STOCK', 34.005, 30.6875, 25, 34.005, 6.769, 6.869]],
    } });
  globalThis.fetch = fk.fetchImpl;
  const ms = await call('getMasterSheet', []);
  const w = (t) => ((ms.result.rows.filter((r) => r.ticket === t)[0] || {}).warn) || [];
  ok('a skid matching the spec, with a weight that fits, has no warning', ms.ok && !w('OK-1').length && !w('OK-2').length && !w('EN-1').length, ms.ok ? [w('OK-1'), w('OK-2'), w('EN-1')] : ms);
  ok('sheet size not on the spec for its End Use is flagged, with the spec sizes', w('SZ-1').some((m) => /Sheet size 34 × 97\.093 isn't on the spec sheet for 401X508 \(spec sizes: 37\.093 × 34\)/.test(m)), w('SZ-1'));
  ok('End Use not on the spec sheet is flagged', w('EU-1').length === 1 && /End Use "211 DIA" isn't on the spec sheet/.test(w('EU-1')[0]), w('EU-1'));
  ok('a weight that does not fit the sheet count is flagged with the expected weight', w('WT-1').length === 1 && /Weight 13,830 lb .* about 3,016 lb/.test(w('WT-1')[0]), w('WT-1'));
  ok('coils, Used skids and slitter / scroll loads are not checked', !w('CO-1').length && !w('US-1').length && !w('LD-1').length, [w('CO-1'), w('US-1'), w('LD-1')]);
  const raw = await call('getRawTable', ['steel']);
  const rw = (t) => (raw.result.rows.filter((r) => r['Ticket'] === t)[0] || {}).__warn;
  ok('the Steel Tickets table carries the same warnings', raw.ok && rw('SZ-1') && rw('SZ-1').length === 2 && !rw('OK-1'), raw.ok ? [rw('SZ-1'), rw('OK-1')] : raw);
  ok('size: says what was likely meant (the spec size sharing a side; the weight fits it)', /Likely meant: Length 37\.093 \(so 34 × 37\.093\) — the weight fits that size, not the one typed/.test(w('SZ-1')[0]), w('SZ-1'));
  ok('End Use: names the End Use whose spec sheet is this size', /Likely meant: 401X508 \(the 401X508 S\/S sheet\)/.test(w('EU-1')[0]), w('EU-1'));
  ok('weight: the weight that fits, and the sheet count that fits the weight', /Likely meant: Weight about 3,016 lb; or QTY\/LOAD about 4,585 sheets/.test(w('WT-1')[0]), w('WT-1'));
  const tx = await call('getRawTable', ['tx']);
  ok('the Transactions table is not checked', tx.ok && !tx.result.rows.some((r) => r.__warn), tx);
}
// 36b. No spec sheet: only the weight check runs
{ const f = fresh();
  const ms = await call('getMasterSheet', []);
  ok('no spec sheet: the Master sheet still loads', ms.ok && ms.result.rows.every((r) => Array.isArray(r.warn) && !r.warn.some((m) => /spec sheet/.test(m))), ms);
}

// 37. Materials: receive a delivery by lot (one new receiver), edit, delete; retry-safe
{ const f = fresh();
  const none = await call('getMaterials', []);
  ok('no Materials tab yet: empty list, the four types', none.ok && none.result.materials.length === 0 && none.result.types.join() === 'Compound,Powder,Copper,Ink,Make-Up,Solution/Grease,Litho Coating,Litho Ink' && none.result.typeInfo[6].department === 'Litho', none);
  const noSup = await call('receiveMaterials', [{ supplier: '' }, [{ lot: 'A1', type: 'Compound', product: 'WB-2100' }], 'Jo', 'op-37-x']);
  ok('needs a supplier', !noSup.ok && /supplier/.test(noSup.error), noSup);
  const noProd = await call('receiveMaterials', [{ supplier: 'DSM' }, [{ lot: 'A1', type: 'Compound', product: '' }], 'Jo', 'op-37-y']);
  ok('needs a product name', !noProd.ok && /product/.test(noProd.error), noProd);
  const badExp = await call('receiveMaterials', [{ supplier: 'DSM' }, [{ lot: 'A1', type: 'Compound', product: 'P', expiration: 'soon' }], 'Jo', 'op-37-z']);
  ok('a bad expiration date is refused', !badExp.ok && /expiration date must be a date/.test(badExp.error), badExp);
  ok('nothing saved by the refused tries', !f.rows(SID, 'Material Receivers').length);
  ok('the steel Receivers tab is never touched', !f.rows(SID, 'Receivers').length);
  // Lost answer: the rows land but the reply fails; the retry must not add them twice.
  f.faults.push({ match: (r) => r.kind === 'append' && r.decoded.includes('Materials'), mode: 'after', status: 503, times: 1 });
  const lots = [{ lot: '24A0915', type: 'compound', product: 'WB-2100', qty: 1, expiration: '2027-04-01', container: 'Pail' },
    { lot: '24A0915', type: 'Compound', product: 'WB-2100', qty: 1 },
    { lot: '24A0922', type: 'Compound', product: 'WB-2100', qty: 4, container: 'Pail' },
    { lot: 'PW-77', type: 'Powder', product: 'Stripe 9', qty: 2 }];
  const a = await call('receiveMaterials', [{ date: '2026-10-13', supplier: 'dsm', po: '7731-DC', comments: 'dock 2' }, lots, 'Jo', 'op-37-a']);
  const a2 = await call('receiveMaterials', [{ date: '2026-10-13', supplier: 'dsm', po: '7731-DC', comments: 'dock 2' }, lots, 'Jo', 'op-37-a']);
  const m = f.rows(SID, 'Materials');
  ok('the same lot scanned twice is one row with 2 containers', a.ok && m.length === 3 && m[0]['Lot #'] === '24A0915' && String(m[0]['Qty Received']) === '2' && String(m[0]['Qty On Hand']) === '2', m);
  ok('type spelled the app\'s way; expiration and container kept', m[0]['Type'] === 'Compound' && m[0]['Expiration Date'] === '2027-04-01' && m[0]['Container'] === 'Pail' && m[2]['Type'] === 'Powder', m[0]);
  ok('one new receiver for the delivery, every lot on it with the PO', f.rows(SID, 'Material Receivers').length === 1 && m.every((r) => r['Receiver'] === 'MR-00001' && r['PO #'] === '7731-DC' && r['Supplier'] === 'DSM'), [f.rows(SID, 'Material Receivers'), m]);
  ok('the receiver notes say what came on it', /^Compound, Powder$/.test(f.rows(SID, 'Material Receivers')[0]['Notes']), f.rows(SID, 'Material Receivers')[0]);
  ok('a material receiver, not a steel one', !f.rows(SID, 'Receivers').length && f.rows(SID, 'Material Receivers')[0]['Supplier'] === 'DSM', f.rows(SID, 'Material Receivers'));
  ok('the retry adds nothing (no second receiver or lots)', a2.ok && a2.result.duplicate && f.rows(SID, 'Material Receivers').length === 1 && f.rows(SID, 'Materials').length === 3, a2);
  ok('numbered M-00001.. and In Stock', m.map((r) => r['Material ID']).join() === 'M-00001,M-00002,M-00003' && m.every((r) => r['Status'] === 'In Stock'), m.map((r) => r['Material ID']));
  // A second delivery onto an existing receiver
  const b = await call('receiveMaterials', [{ supplier: 'Elektrisola', receiver: 'mr-00001' }, [{ lot: 'K88213', type: 'Copper', product: '0.059 wire', container: 'Gaylord' }], 'Jo', 'op-37-b']);
  ok('onto a picked receiver: no new receiver', b.ok && f.rows(SID, 'Material Receivers').length === 1 && f.rows(SID, 'Materials')[3]['Receiver'] === 'MR-00001', b);
  const bad = await call('receiveMaterials', [{ supplier: 'X', receiver: 'R-09999' }, [{ lot: 'Z', type: 'Ink', product: 'Blue' }], 'Jo', 'op-37-c']);
  ok('an unknown receiver is refused', !bad.ok && /R-09999 not found/.test(bad.error), bad);
  const g = await call('getMaterials', []);
  ok('product names offered per type', g.ok && g.result.products.Compound.join() === 'WB-2100' && g.result.products.Powder.join() === 'Stripe 9' && g.result.products.Copper.join() === '0.059 wire', g.result && g.result.products);
  ok('newest lot first; receivers listed to pick', g.result.materials[0].id === 'M-00004' && g.result.receivers[0].id === 'MR-00001' && g.result.containers.join() === 'Gaylord,Pail', g.result);
  // Edit
  const e1 = await call('updateMaterial', ['M-00001', { 'Qty On Hand': 0 }, 'Jo', 'op-37-e']);
  ok('on hand 0 -> Used', e1.ok && f.rows(SID, 'Materials')[0]['Status'] === 'Used' && String(f.rows(SID, 'Materials')[0]['Qty On Hand']) === '0', f.rows(SID, 'Materials')[0]);
  const e2 = await call('updateMaterial', ['M-00001', { 'Qty On Hand': 1, 'Expiration Date': '', 'Product': 'WB-2200' }, 'Jo', 'op-37-f']);
  ok('on hand back above 0 -> In Stock; expiration cleared; product changed', e2.ok && f.rows(SID, 'Materials')[0]['Status'] === 'In Stock' && f.rows(SID, 'Materials')[0]['Expiration Date'] === '' && f.rows(SID, 'Materials')[0]['Product'] === 'WB-2200', f.rows(SID, 'Materials')[0]);
  const e3 = await call('updateMaterial', ['M-00001', { 'Qty On Hand': -1 }, 'Jo', 'op-37-g']);
  ok('a negative count is refused', !e3.ok && /whole number/.test(e3.error), e3);
  // The receiver can't be deleted while lots are on it; its list counts them
  const rc = await call('getMatReceivers', []);
  ok('the Material Receivers list counts lots', rc.ok && rc.result.receivers[0].id === 'MR-00001' && rc.result.receivers[0].lotCount === 4 && /--DSM--MR-00001$/.test(rc.result.receivers[0].name), rc.result && rc.result.receivers);
  const dr = await call('deleteMatReceiver', ['MR-00001', '', 'op-37-h']);
  ok('a receiver with lots on it can\'t be deleted', !dr.ok && /4 lot/.test(dr.error), dr);
  const sr = await call('getReceivers', []);
  ok('the steel Receivers list does not show it', sr.ok && !sr.result.receivers.length, sr.result && sr.result.receivers);
  // Delete a lot
  const d = await call('deleteMaterial', ['M-00002', 'Jo', 'op-37-i']);
  const d2 = await call('deleteMaterial', ['M-00002', 'Jo', 'op-37-i']);
  ok('delete a lot; again is harmless', d.ok && d2.ok && d2.result.alreadyGone && f.rows(SID, 'Materials').map((r) => r['Material ID']).join() === 'M-00001,M-00003,M-00004', f.rows(SID, 'Materials').map((r) => r['Material ID']));
  const n = await call('receiveMaterials', [{ supplier: 'DSM', receiver: 'MR-00001' }, [{ lot: 'NEW', type: 'Ink', product: 'Blue' }], 'Jo', 'op-37-j']);
  ok('a deleted M-number is not reused', n.ok && n.result.saved[0].id === 'M-00005', n.result && n.result.saved);
}

// 38. Material List: names already received are added; add / edit / rename (lots follow) / inactive / delete
{ const f = fresh();
  await call('receiveMaterials', [{ supplier: 'dsm' }, [{ lot: 'A1', type: 'Compound', product: 'WB-2100', container: 'Pail' }, { lot: 'A2', type: 'Compound', product: 'WB-2100' }], 'Jo', 'op-38-a']);
  const l = f.rows(SID, 'Material List');
  ok('a received product is put on the Material List', l.length === 1 && l[0]['Item ID'] === 'MI-00001' && l[0]['Name'] === 'WB-2100' && l[0]['Supplier'] === 'DSM' && l[0]['Created By'] === 'From received lots', l);
  const g = await call('getMaterials', []);
  ok('getMaterials returns the list and container defaults', g.ok && g.result.items.length === 1 && g.result.items[0].active && g.result.containerFor.Copper === 'Gaylord', g.result && g.result.items);
  const noName = await call('saveMaterialItem', [{ name: ' ', type: 'Ink' }, 'Jo', 'op-38-b']);
  ok('a blank name is refused', !noName.ok && /name/.test(noName.error), noName);
  const a = await call('saveMaterialItem', [{ name: 'Blue 286', type: 'ink', supplier: 'sun', partNo: 'B-286', notes: 'keep warm' }, 'Jo', 'op-38-d']);
  const a2 = await call('saveMaterialItem', [{ name: 'Blue 286', type: 'ink', supplier: 'sun' }, 'Jo', 'op-38-d']);
  const row = f.rows(SID, 'Material List')[1];
  ok('add an item: type spelled the app\'s way, container from the type', a.ok && row['Item ID'] === 'MI-00002' && row['Type'] === 'Ink' && row['Container'] === 'Cartridge' && row['Part #'] === 'B-286' && row['Supplier'] === 'SUN', row);
  ok('the retry adds nothing', a2.ok && a2.result.duplicate && f.rows(SID, 'Material List').length === 2, a2);
  const dup = await call('saveMaterialItem', [{ name: 'blue 286', type: 'Ink' }, 'Jo', 'op-38-e']);
  ok('the same name and type twice is refused', !dup.ok && /already on the Material List/.test(dup.error), dup);
  const nt = await call('saveMaterialItem', [{ name: 'Acetone', type: 'Solvent', container: 'Drum' }, 'Jo', 'op-38-f']);
  const nt2 = await call('saveMaterialItem', [{ name: 'MEK', type: 'solvent' }, 'Jo', 'op-38-g']);
  const g2 = await call('getMaterials', []);
  ok('a new type can be added, and is matched after that', nt.ok && nt2.ok && nt2.result.item.type === 'Solvent' && g2.result.types.join() === 'Compound,Powder,Copper,Ink,Make-Up,Solution/Grease,Litho Coating,Litho Ink,Solvent', g2.result && g2.result.types);
  // Rename WB-2100: its lots follow
  const rn = await call('saveMaterialItem', [{ id: 'MI-00001', name: 'WB-2100 Gold', type: 'Compound', supplier: 'DSM' }, 'Jo', 'op-38-h']);
  const lots = f.rows(SID, 'Materials');
  ok('renaming an item renames its lots', rn.ok && rn.result.renamedLots === 2 && lots.every((r) => r['Product'] === 'WB-2100 Gold') && f.rows(SID, 'Material List').length === 4, { rn, lots });
  const g3 = await call('getMaterials', []);
  ok('no leftover entry for the old name', g3.result.items.filter((i) => /WB-2100/.test(i.name)).length === 1, g3.result.items);
  // Inactive: kept, but not offered when receiving
  const off = await call('saveMaterialItem', [{ id: 'MI-00003', name: 'Acetone', type: 'Solvent', container: 'Drum', active: false }, 'Jo', 'op-38-i']);
  const g4 = await call('getMaterials', []);
  ok('an inactive item stays on the list but not in the pick list', off.ok && f.rows(SID, 'Material List')[2]['Active'] === 'No' && g4.result.items.some((i) => i.name === 'Acetone' && !i.active) && !(g4.result.products.Solvent || []).includes('Acetone'), g4.result.products);
  // Delete: refused while lots use it; fine for one never received
  const d1 = await call('deleteMaterialItem', ['MI-00001', 'Jo', 'op-38-j']);
  ok('an item with lots can\'t be deleted', !d1.ok && /2 lot/.test(d1.error) && /Active/.test(d1.error), d1);
  const d2 = await call('deleteMaterialItem', ['MI-00004', 'Jo', 'op-38-k']);
  const d3 = await call('deleteMaterialItem', ['MI-00004', 'Jo', 'op-38-k']);
  ok('delete an unused item; again is harmless', d2.ok && d3.ok && d3.result.alreadyGone && f.rows(SID, 'Material List').map((r) => r['Item ID']).join() === 'MI-00001,MI-00002,MI-00003', f.rows(SID, 'Material List').map((r) => r['Item ID']));
  // A lot edited to a product that isn't on the list puts it on the list
  await call('updateMaterial', ['M-00002', { 'Product': 'WB-9000' }, 'Jo', 'op-38-l']);
  ok('a lot edited to a new product adds it to the list', f.rows(SID, 'Material List').some((r) => r['Name'] === 'WB-9000' && r['Supplier'] === 'DSM'), f.rows(SID, 'Material List'));
}

// 38b. Lots received before the Material List existed show on it right away, and are written on the first save
{ const f = fresh();
  await call('receiveMaterials', [{ supplier: 'DSM' }, [{ lot: 'A1', type: 'Powder', product: 'P-1', container: 'Box' }], 'Jo', 'op-38b-a']);
  const b = f.book(SID); delete b.tabs['Material List']; b.order = b.order.filter((x) => x !== 'Material List');
  const g = await call('getMaterials', []);
  ok('a received product not saved on the list yet still shows (no id)', g.ok && g.result.items.length === 1 && g.result.items[0].name === 'P-1' && g.result.items[0].id === '', g.result && g.result.items);
  const s = await call('saveMaterialItem', [{ name: 'P-1', type: 'Powder', supplier: 'DSM', notes: 'keep dry' }, 'Jo', 'op-38b-b']);
  ok('saving that entry fills it in instead of refusing it as a duplicate', s.ok && f.rows(SID, 'Material List').length === 1 && f.rows(SID, 'Material List')[0]['Notes'] === 'keep dry', { s, rows: f.rows(SID, 'Material List') });
}

// 39. Loading materials onto a machine: takes containers (oldest delivery first), one line per lot, Used at 0; undo; retry-safe
{ const f = fresh();
  await call('receiveMaterials', [{ supplier: 'DSM' }, [{ lot: 'A1', type: 'Compound', product: 'WB-2100', qty: 2 }, { lot: 'B7', type: 'Powder', product: 'Stripe 9', qty: 1 }], 'Jo', 'op-39-a']);
  await call('receiveMaterials', [{ supplier: 'DSM' }, [{ lot: 'A1', type: 'Compound', product: 'WB-2100', qty: 3 }, { lot: 'X9', type: 'Ink', product: 'Blue', qty: 1 }, { lot: 'X9', type: 'Powder', product: 'Red', qty: 1 }], 'Jo', 'op-39-b']);
  // M-00001 A1 x2, M-00002 B7 x1, M-00003 A1 x3, M-00004 X9 Blue, M-00005 X9 Red
  const noM = await call('loadMaterials', [{ machine: ' ' }, [{ lot: 'A1' }], 'Sam', 'op-39-c']);
  ok('the machine is required', !noM.ok && /machine/.test(noM.error), noM);
  const bad = await call('loadMaterials', [{ machine: 'Press 3' }, [{ lot: 'A1' }, { lot: 'NOPE' }], 'Sam', 'op-39-d']);
  ok('a lot not in inventory stops the whole save', !bad.ok && /NOPE is not in inventory/.test(bad.error) && !f.rows(SID, 'Material Loads').length && String(f.rows(SID, 'Materials')[0]['Qty On Hand']) === '2', bad);
  const amb = await call('loadMaterials', [{ machine: 'Press 3' }, [{ lot: 'X9' }], 'Sam', 'op-39-e']);
  ok('a lot number on two materials asks which', !amb.ok && /more than one material \(Blue, Red\)/.test(amb.error), amb);
  const many = await call('loadMaterials', [{ machine: 'Press 3' }, [{ lot: 'B7', qty: 2 }], 'Sam', 'op-39-f']);
  ok('more containers than are left is refused', !many.ok && /only 1 container/.test(many.error), many);
  // 3 of A1: 2 from the first delivery (now Used), 1 from the second; B7 used up; X9 Red picked
  f.faults.push({ match: (r) => r.kind === 'write' && String(r.body || '').includes("'Materials'!"), mode: 'after', status: 503, times: 1 });
  const scans = [{ lot: 'a1' }, { lot: 'A1', qty: 2 }, { lot: 'B7' }, { lot: 'X9', product: 'red' }];
  const a = await call('loadMaterials', [{ machine: 'Press 3', notes: 'start of shift' }, scans, 'Sam', 'op-39-g']);
  const a2 = a.ok ? a : await call('loadMaterials', [{ machine: 'Press 3', notes: 'start of shift' }, scans, 'Sam', 'op-39-g']);
  const m = f.rows(SID, 'Materials'), L = f.rows(SID, 'Material Loads');
  ok('oldest delivery first; 0 left -> Used', String(m[0]['Qty On Hand']) === '0' && m[0]['Status'] === 'Used' && String(m[2]['Qty On Hand']) === '2' && m[2]['Status'] === 'In Stock'
    && String(m[1]['Qty On Hand']) === '0' && m[1]['Status'] === 'Used' && String(m[4]['Qty On Hand']) === '0' && String(m[3]['Qty On Hand']) === '1', m.map((r) => [r['Material ID'], r['Qty On Hand'], r['Status']]));
  ok('one line per lot taken from, with machine, date, who, what\'s left', L.length === 4 && L[0]['Load ID'] === 'L-000001' && L[0]['Machine'] === 'Press 3' && L[0]['Material ID'] === 'M-00001' && String(L[0]['Qty']) === '2'
    && String(L[0]['Left After']) === '0' && L[1]['Material ID'] === 'M-00003' && String(L[1]['Qty']) === '1' && String(L[1]['Left After']) === '2' && L[0]['Loaded By'] === 'Sam' && L[0]['Notes'] === 'start of shift'
    && /^\d{4}-\d\d-\d\d$/.test(L[0]['Date']) && L[3]['Product'] === 'Red', L);
  ok('(the count write did fail once)', f.faults.every((x) => x.times === 0), f.faults);
  ok('the retry after a failed count write takes nothing twice', a2.ok && a2.result.containers === 5 && a2.result.usedUp.join() === 'A1,B7,X9', a2);
  const a3 = await call('loadMaterials', [{ machine: 'Press 3' }, scans, 'Sam', 'op-39-g']);
  ok('the same save again changes nothing', a3.ok && a3.result.duplicate && f.rows(SID, 'Material Loads').length === 4 && String(f.rows(SID, 'Materials')[2]['Qty On Hand']) === '2', a3);
  const used = await call('loadMaterials', [{ machine: 'Press 3' }, [{ lot: 'B7' }], 'Sam', 'op-39-h']);
  ok('a used-up lot says so', !used.ok && /B7 is used up/.test(used.error), used);
  await call('loadMaterials', [{ machine: 'Liner 1', date: '2026-01-05' }, [{ lot: 'A1' }], 'Sam', 'op-39-i']);
  // History
  const today = (await call('getMaterialLoads', [{}])).result;
  ok('history: today by default, newest first; machines listed', today.loads.length === 4 && today.machines.join() === 'Liner 1,Press 3', today);
  const old = (await call('getMaterialLoads', [{ from: '2026-01-05', machine: 'liner 1' }])).result;
  ok('history: a day and a machine', old.loads.length === 1 && old.loads[0].lot === 'A1' && old.loads[0].left === 1, old);
  const mrep = (await call('getDepartmentReport', ['2026-01-05', '2026-01-05', 'materials'])).result;
  ok('report: materials loaded that day, by machine', mrep.sections.length === 1 && mrep.sections[0].key === 'materials' && mrep.sections[0].rows.length === 1
    && mrep.sections[0].rows[0].machine === 'Liner 1' && mrep.sections[0].rows[0].lot === 'A1' && mrep.sections[0].rows[0].containers === 1 && mrep.sections[0].rows[0].by === 'Sam', mrep);
  const mall = (await call('getDepartmentReport', [today.from, today.from, 'all'])).result;
  const msec = mall.sections.filter((x) => x.key === 'materials')[0];
  ok('report: All departments includes today\'s 4 load lines', msec && msec.rows.length === 4 && msec.rows.every((r) => r.machine === 'Press 3'), msec);
  const g = await call('getMaterials', []);
  ok('getMaterials lists the machines used', g.result.machines.join() === 'Liner 1,Press 3', g.result.machines);
  // Undo the B7 line: back in stock; retry-safe
  f.faults.push({ match: (r) => r.kind === 'struct' && r.decoded.includes('deleteDimension'), mode: 'after', status: 503, times: 1 });
  const u = await call('undoMaterialLoad', ['L-000003', 'Sam', 'op-39-j']);
  const u2 = u.ok && !f.rows(SID, 'Material Loads').some((r) => r['Load ID'] === 'L-000003') ? u : await call('undoMaterialLoad', ['L-000003', 'Sam', 'op-39-j']);
  const b7 = f.rows(SID, 'Materials')[1];
  ok('(the line delete did fail once)', f.faults.every((x) => x.times === 0), f.faults);
  ok('undo puts the container back once and removes the line', u2.ok && String(b7['Qty On Hand']) === '1' && b7['Status'] === 'In Stock' && !f.rows(SID, 'Material Loads').some((r) => r['Load ID'] === 'L-000003'), { u, u2, b7 });
  const u3 = await call('undoMaterialLoad', ['L-000003', 'Sam', 'op-39-k']);
  ok('undo again is harmless', u3.ok && u3.result.alreadyGone && String(f.rows(SID, 'Materials')[1]['Qty On Hand']) === '1', u3);
}

// 40. Setup from the count sheets: materials (unit / per container / reorder / location), machines, START lots; again changes nothing
{ const f = fresh();
  await call('receiveMaterials', [{ supplier: 'DSM', location: 'Pallet Area' }, [{ lot: 'A1', type: 'Compound', product: '9307G', qty: 1 }], 'Jo', 'op-40-a']);
  ok('receiving keeps the storage location', f.rows(SID, 'Materials')[0]['Location'] === 'Pallet Area', f.rows(SID, 'Materials')[0]);
  const seed = { date: '2026-10-12',
    items: [{ name: '9307G', type: 'Compound', unit: 'lbs', perContainer: 549, reorder: 1098, location: 'Pallet Area' },
      { name: 'New Copper', type: 'Copper', unit: 'lbs', perContainer: 3800, reorder: '15,000', location: 'Cage' },
      { name: 'MK-20', type: 'Make-Up', unit: 'btl', reorder: 4, location: 'Line 6', container: 'Bottle' }],
    machines: [{ name: 'Press 13', positions: ['Barrel 1', 'Barrel 2'], materials: ['9307G'] }, { name: 'Line 6', materials: ['New Copper', 'MK-20'] }],
    stock: [{ name: '9307G', type: 'Compound', qty: 3, location: 'Pallet Area' }, { name: 'New Copper', type: 'Copper', qty: 6 }, { name: 'MK-20', type: 'Make-Up', qty: 6 }] };
  const a = await call('setupMaterials', [seed, 'Jo', 'op-40-b']);
  const L = f.rows(SID, 'Material List'), M = f.rows(SID, 'Machines'), lots = f.rows(SID, 'Materials');
  ok('setup: adds the missing materials and fills blanks on the one already there', a.ok && a.result.itemsAdded === 2 && a.result.itemsFilled === 1 && L.length === 3
    && L[0]['Name'] === '9307G' && String(L[0]['Per Container']) === '549' && String(L[0]['Reorder Point']) === '1098' && L[0]['Container'] === 'Barrel'
    && String(L[1]['Reorder Point']) === '15000' && L[1]['Container'] === 'Gaylord' && L[2]['Container'] === 'Bottle' && L[2]['Unit'] === 'btl', { a, L });
  ok('setup: machines with their barrels and materials', M.length === 2 && M[0]['Positions'] === 'Barrel 1, Barrel 2' && M[1]['Materials'] === 'New Copper, MK-20', M);
  ok('setup: the starting stock as START lots, at their locations', lots.length === 4 && lots[1]['Lot #'] === 'START' && String(lots[1]['Qty On Hand']) === '3' && lots[1]['Date Received'] === '2026-10-12'
    && lots[2]['Location'] === 'Cage' && lots[3]['Location'] === 'Line 6' && lots[3]['Container'] === 'Bottle' && /Starting count/.test(lots[1]['Comments']), lots);
  const b = await call('setupMaterials', [seed, 'Jo', 'op-40-c']);
  ok('setup again changes nothing', b.ok && b.result.itemsAdded + b.result.itemsFilled + b.result.machinesAdded + b.result.lotsAdded === 0 && f.rows(SID, 'Materials').length === 4 && f.rows(SID, 'Machines').length === 2, b);
  const g = await call('getMaterials', []);
  ok('getMaterials: items carry unit / per container / reorder; machines with their barrels', g.result.items.some((i) => i.name === 'New Copper' && i.perContainer === 3800 && i.reorder === 15000 && i.unit === 'lbs')
    && g.result.machineInfo.some((m) => m.name === 'Press 13' && m.positions.join() === 'Barrel 1,Barrel 2' && m.materials.join() === '9307G') && g.result.machines.join() === 'Line 6,Press 13', g.result);
  const bad = await call('setupMaterials', [{ stock: [{ name: 'Nope', type: 'Ink', qty: 1 }] }, 'Jo', 'op-40-d']);
  ok('starting stock for a material not on the list is refused', !bad.ok && /not on the Material List/.test(bad.error), bad);
  // Load: the machine's spelling from the list, the barrel; a new machine is added
  const ld = await call('loadMaterials', [{ machine: 'press 13', position: 'Barrel 2' }, [{ lot: 'START', product: '9307G' }], 'Sam', 'op-40-e']);
  const line = f.rows(SID, 'Material Loads')[0];
  ok('load: the machine as listed, and the barrel', ld.ok && line['Machine'] === 'Press 13' && line['Position'] === 'Barrel 2' && String(f.rows(SID, 'Materials')[1]['Qty On Hand']) === '2', line);
  await call('loadMaterials', [{ machine: 'Press 99' }, [{ lot: 'START', product: 'MK-20' }], 'Sam', 'op-40-f']);
  ok('a machine typed for the first time is added to the Machines tab', f.rows(SID, 'Machines').some((r) => r['Machine'] === 'Press 99' && r['Active'] === 'Yes'), f.rows(SID, 'Machines'));
  // Item fields
  const sv = await call('saveMaterialItem', [{ id: 'MI-00002', name: 'New Copper', type: 'Copper', unit: 'lbs', perContainer: 'lots', reorder: '' }, 'Jo', 'op-40-g']);
  ok('per container must be a number', !sv.ok && /per container must be a number/.test(sv.error), sv);
}

// 41. Add Lots (the walk-around): one lot at a time, no receiver / PO; on a machine = Loaded; same lot again adds a container; supplier remembered; remove START lots
{ const f = fresh();
  await call('setupMaterials', [{ date: '2026-10-12', items: [{ name: '9307G', type: 'Compound', unit: 'lbs', perContainer: 549 }],
    machines: [{ name: 'Press 13', positions: ['Barrel 1', 'Barrel 2'] }], stock: [{ name: '9307G', type: 'Compound', qty: 3, location: 'Pallet Area' }] }, 'Jo', 'op-41-a']);
  const noLoc = await call('addMaterialLot', [{ type: 'Compound', product: '9307G', lot: 'L1' }, 'Jo', 'op-41-b']);
  ok('where it is is required', !noLoc.ok && /where it is/.test(noLoc.error), noLoc);
  const noLot = await call('addMaterialLot', [{ type: 'Compound', product: '9307G', location: 'Pallet Area' }, 'Jo', 'op-41-c']);
  ok('the lot number is required', !noLot.ok && /lot number/.test(noLot.error), noLot);
  const a = await call('addMaterialLot', [{ type: 'compound', product: '9307g', supplier: 'dow', lot: 'L1', expiration: '2027-03-01', location: 'pallet area' }, 'Jo', 'op-41-d']);
  const a2 = await call('addMaterialLot', [{ type: 'compound', product: '9307g', supplier: 'dow', lot: 'L1', expiration: '2027-03-01', location: 'pallet area' }, 'Jo', 'op-41-d']);
  let m = f.rows(SID, 'Materials');
  ok('a lot in storage: In Stock, no receiver / PO, material spelled as listed', a.ok && m.length === 2 && m[1]['Lot #'] === 'L1' && m[1]['Product'] === '9307G' && m[1]['Status'] === 'In Stock'
    && m[1]['Receiver'] === '' && m[1]['PO #'] === '' && m[1]['Supplier'] === 'DOW' && m[1]['Expiration Date'] === '2027-03-01' && m[1]['Container'] === 'Barrel' && m[1]['Location'] === 'pallet area', m[1]);
  ok('the retry adds nothing', a2.ok && a2.result.duplicate && f.rows(SID, 'Materials').length === 2, a2);
  ok('the supplier is remembered on the Material List', f.rows(SID, 'Material List')[0]['Supplier'] === 'DOW', f.rows(SID, 'Material List')[0]);
  const b = await call('addMaterialLot', [{ type: 'Compound', product: '9307G', lot: 'l1', location: 'Pallet Area' }, 'Jo', 'op-41-e']);
  const b2 = await call('addMaterialLot', [{ type: 'Compound', product: '9307G', lot: 'l1', location: 'Pallet Area' }, 'Jo', 'op-41-e']);
  m = f.rows(SID, 'Materials');
  ok('the same lot again at the same place adds a container (once on a retry)', b.ok && !b.result.added && b2.result.duplicate && m.length === 2 && String(m[1]['Qty On Hand']) === '2' && String(m[1]['Qty Received']) === '2', m[1]);
  const c = await call('addMaterialLot', [{ type: 'Compound', product: '9307G', supplier: 'DOW', lot: 'L2', location: 'press 13', position: 'Barrel 1' }, 'Jo', 'op-41-f']);
  m = f.rows(SID, 'Materials');
  ok('on a machine: Loaded, the machine as listed, the barrel', c.ok && m[2]['Status'] === 'Loaded' && m[2]['Location'] === 'Press 13' && m[2]['Position'] === 'Barrel 1', m[2]);
  const ld = await call('loadMaterials', [{ machine: 'Press 13' }, [{ lot: 'L2' }], 'Sam', 'op-41-g']);
  ok('a Loaded lot can\'t be loaded again', !ld.ok && /used up|0 left|only/.test(ld.error), ld);
  const u = await call('updateMaterial', ['M-00003', { 'Status': 'Used' }, 'Jo', 'op-41-h']);
  ok('Used up: Used with 0 left', u.ok && f.rows(SID, 'Materials')[2]['Status'] === 'Used' && String(f.rows(SID, 'Materials')[2]['Qty On Hand']) === '0', f.rows(SID, 'Materials')[2]);
  const nw = await call('addMaterialLot', [{ type: 'Ink', product: 'V411-D', supplier: 'VIDEOJET', lot: 'X1', location: 'Line 4 cabinet' }, 'Jo', 'op-41-i']);
  ok('a material not on the list yet goes on it', nw.ok && f.rows(SID, 'Material List').some((r) => r['Name'] === 'V411-D' && r['Supplier'] === 'VIDEOJET'), f.rows(SID, 'Material List'));
  const rs = await call('removeStartLots', ['Jo', 'op-41-j']);
  const rs2 = await call('removeStartLots', ['Jo', 'op-41-k']);
  ok('remove the START lots; again is harmless', rs.ok && rs.result.removed === 1 && rs.result.remaining === 0 && rs2.result.removed === 0 && !f.rows(SID, 'Materials').some((r) => r['Lot #'] === 'START') && f.rows(SID, 'Materials').length === 3, f.rows(SID, 'Materials').map((r) => r['Lot #']));
}

// 42. Add Lots, a section of several lots: one save; a lot scanned twice adds up; retry-safe; a new machine is added
{ const f = fresh();
  await call('setupMaterials', [{ items: [{ name: '9307G', type: 'Compound' }], machines: [{ name: 'Press 13' }] }, 'Jo', 'op-42-a']);
  const sec = { type: 'Compound', product: '9307G', supplier: 'DOW', location: 'Pallet Area' };
  const lots = [{ lot: 'A1', expiration: '2027-01-01' }, { lot: 'A2', expiration: '2027-02-01', qty: 2 }, { lot: 'a1' }];
  f.faults.push({ match: (r) => r.kind === 'append' && r.decoded.includes('Materials'), mode: 'after', status: 503, times: 1 });
  const a = await call('addMaterialLots', [sec, lots, 'Jonathan', 'op-42-b']);
  const a2 = await call('addMaterialLots', [sec, lots, 'Jonathan', 'op-42-b']);
  let m = f.rows(SID, 'Materials');
  ok('a section of lots: one line per lot, a lot twice adds up, Received By', a.ok && m.length === 2 && m[0]['Lot #'] === 'A1' && String(m[0]['Qty On Hand']) === '2' && m[1]['Lot #'] === 'A2' && String(m[1]['Qty On Hand']) === '2'
    && m[1]['Expiration Date'] === '2027-02-01' && m[0]['Received By'] === 'Jonathan' && m[0]['Status'] === 'In Stock', m);
  ok('the retry adds nothing', a2.ok && a2.result.duplicate && f.rows(SID, 'Materials').length === 2, a2);
  const b = await call('addMaterialLots', [sec, [{ lot: 'A2' }, { lot: 'A3' }], 'Jonathan', 'op-42-c']);
  m = f.rows(SID, 'Materials');
  ok('an existing lot at the same place gets the containers; a new one gets a line', b.ok && m.length === 3 && String(m[1]['Qty On Hand']) === '3' && m[2]['Lot #'] === 'A3', m);
  const c = await call('addMaterialLots', [{ type: 'Compound', product: '9307G', location: 'Press 22', onMachine: true, position: 'Barrel 1' }, [{ lot: 'A9' }], 'Jonathan', 'op-42-d']);
  m = f.rows(SID, 'Materials');
  ok('a new machine: Loaded, and added to the Machines tab', c.ok && m[3]['Status'] === 'Loaded' && m[3]['Location'] === 'Press 22' && f.rows(SID, 'Machines').some((r) => r['Machine'] === 'Press 22' && r['Positions'] === 'Barrel 1'), { m: m[3], machines: f.rows(SID, 'Machines') });
  const none = await call('addMaterialLots', [sec, [{ lot: ' ' }], 'Jonathan', 'op-42-e']);
  ok('no lot numbers is refused', !none.ok && /lot number/.test(none.error), none);
}

// 43. Pass-by-pass litho job: pass 1 with its line and lots, scan tickets, change lots mid-pass,
// pass 2 re-scans tickets, each coating row carries the pass and lots; lots load onto the line.
{ const f = fresh();
  await call('addMaterialLots', [{ type: 'Litho Coating', product: 'Clear Size', location: 'Coater Room' }, [{ lot: 'CS1' }, { lot: 'CS2' }], 'Jonathan', 'op-43-m']);
  const p1 = { group: '603X408', sub: '10-OUT', item: 'SIZE', line: 'Litho Line 3', lots: [{ lot: 'CS1' }, { lot: 'NEW9', product: 'Thinner X' }] };
  const j = await call('createJob', ['Pass job', 'Ann', [p1], '', 'op-43-j']);
  const jid = j.result && j.result.jobId;
  let m = f.rows(SID, 'Materials');
  ok('pass 1: an In Stock lot is loaded onto the line, a new lot is added Loaded there', j.ok && j.result.passMode
    && f.rows(SID, 'Material Loads').some((r) => r['Lot #'] === 'CS1' && r['Machine'] === 'Litho Line 3')
    && m.some((r) => r['Lot #'] === 'NEW9' && r['Status'] === 'Loaded' && r['Location'] === 'Litho Line 3' && r['Type'] === 'Litho Coating'), { j, m });
  const a = await call('jobAddTicket', [jid, 'SKD-000001', '', false, '', 'Bob', 'op-43-a', '']);
  ok('a ticket in pass 1 gets the pass and lots on its row', a.ok && a.result.jobPass === 1 && txFor(f, 'SKD-000001').some((r) => String(r['Job Pass']) === '1' && /CS1 \(Clear Size\)/.test(r['Material Lots']) && /NEW9/.test(r['Material Lots'])), txFor(f, 'SKD-000001'));
  const a2 = await call('jobAddTicket', [jid, 'SKD-000001', '', false, '', 'Bob', 'op-43-a2', '']);
  ok('the same ticket twice in a pass is refused', !a2.ok && /already in pass 1/.test(a2.error), a2);
  const ch = await call('setJobPassLots', [jid, [{ lot: 'CS2' }], 'Bob', 'op-43-c']);
  const ch2 = await call('setJobPassLots', [jid, [{ lot: 'CS2' }], 'Bob', 'op-43-c']);
  ok('change lots mid-pass (retry adds no second change)', ch.ok && ch2.ok && ch2.result.passes[0].changes.length === 2 && ch2.result.passes[0].lots[0].lot === 'CS2', ch2);
  await call('jobAddTicket', [jid, 'SKD-000002', '', false, '', 'Bob', 'op-43-b', '']);
  ok('tickets after the change get the new lot', txFor(f, 'SKD-000002').some((r) => /^CS2/.test(r['Material Lots'])), txFor(f, 'SKD-000002'));
  const p2 = { group: '603X408', sub: '10-OUT', item: 'VARNISH', lots: [{ lot: 'CS1' }] };
  const s2 = await call('startJobPass', [jid, p2, 'Ann', 'op-43-p2']);
  const s2b = await call('startJobPass', [jid, p2, 'Ann', 'op-43-p2']);
  ok('pass 2 starts once; the line carries over; a lot already on the line is not loaded again', s2.ok && s2b.ok && s2b.result.passes.length === 2 && s2b.result.passes[1].line === 'Litho Line 3'
    && f.rows(SID, 'Material Loads').filter((r) => r['Lot #'] === 'CS1').length === 1, { s2b, loads: f.rows(SID, 'Material Loads') });
  const b = await call('jobAddTicket', [jid, 'SKD-000001', '', false, '', 'Bob', 'op-43-d', '']);
  const d = await call('getJobDetail', [jid]);
  ok('re-scanning a ticket in pass 2 adds pass 2 only', b.ok && b.result.jobPass === 2 && Number(skidRow(f, 'SKD-000001')['Litho']) === 6.5
    && d.result.passes[0].tickets.length === 2 && d.result.passes[1].tickets.length === 1 && d.result.passes[1].tickets[0].skidId === 'SKD-000001', d.result && d.result.passes);
  const old = await call('addCoatingToJob', [jid, { group: '603X408', sub: '10-OUT', item: 'WHITE' }, 'Ann', 'op-43-x']);
  ok('Add Coating is refused on a pass job', !old.ok && /pass by pass/.test(old.error), old);
  const s3 = await call('startJobPass', [jid, { group: '603X408', sub: '10-OUT', item: 'WHITE', line: 'Litho Line 1' }, 'Ann', 'op-43-p3']);
  const dr = await call('dropJobPass', [jid, 3, 'Ann', 'op-43-dr']);
  const dr2 = await call('dropJobPass', [jid, 3, 'Ann', 'op-43-dr']);
  const dr1 = await call('dropJobPass', [jid, 2, 'Ann', 'op-43-dr1']);
  ok('an empty last pass can be taken off (once); one with tickets cannot', s3.ok && s3.result.passes[2].line === 'Litho Line 1' && dr.ok && dr2.ok && dr2.result.passes.length === 2 && !dr1.ok && /remove them first/.test(dr1.error), { dr2, dr1 });
  const unk = await call('startJobPass', [jid, { group: '603X408', sub: '10-OUT', item: 'WHITE', lots: [{ lot: 'ZZZ' }] }, 'Ann', 'op-43-u']);
  ok('an unknown lot with no material is refused', !unk.ok && /pick or type its material/.test(unk.error), unk);
  const ap = await call('approveJob', [jid, 'Fore', 'op-43-ap']);
  ok('the job approves as usual', ap.ok && skidRow(f, 'SKD-000001')['Status'] === 'WIP', ap);
}

// 44. Foreman sets up every pass at once (one line); scans go to the pass running now; the line
// changing over starts the next pass (in order, once); lots can be set on a later pass.
{ const f = fresh();
  await call('addMaterialLots', [{ type: 'Litho Coating', product: 'White W', location: 'Ink Room' }, [{ lot: 'W1' }], 'Jonathan', 'op-44-m']);
  const passes = [{ group: '603X408', sub: '10-OUT', item: 'SIZE', line: 'Litho Line 1' }, { group: '603X408', sub: '10-OUT', item: 'WHITE' }, { group: '603X408', sub: '10-OUT', item: 'VARNISH' }];
  const j = await call('createJob', ['All passes', 'Fore', passes, '', 'op-44-j']);
  const jid = j.result && j.result.jobId;
  let d = await call('getJobDetail', [jid]);
  ok('three passes on one line; pass 1 running, the others not started', d.ok && d.result.passes.length === 3 && d.result.passes.every((p) => p.line === 'Litho Line 1')
    && d.result.currentPass === 1 && !!d.result.passes[0].started && !d.result.passes[1].started && !d.result.passes[2].started, d.result);
  await call('jobAddTicket', [jid, 'SKD-000001', '', false, '', 'Bob', 'op-44-a', '']);
  const twice = await call('jobAddTicket', [jid, 'SKD-000001', '', false, '', 'Bob', 'op-44-a2', '']);
  ok('a scan goes to the running pass; scanning it again does not move it on', !twice.ok && /already in pass 1/.test(twice.error) && txFor(f, 'SKD-000001').filter((r) => r['Job Pass']).length === 1, twice);
  const skip = await call('nextJobPass', [jid, 3, 'Bob', 'op-44-n0']);
  ok('passes start in order', !skip.ok && /Pass 2 comes next/.test(skip.error), skip);
  const lots3 = await call('setJobPassLots', [jid, [{ lot: 'W1' }], 'Fore', 'op-44-l', 3]);
  ok('lots can be put on a later pass', lots3.ok && lots3.result.passes[2].lots[0].lot === 'W1' && lots3.result.passes[0].lots.length === 0, lots3.result && lots3.result.passes);
  const n2 = await call('nextJobPass', [jid, 2, 'Bob', 'op-44-n']);
  const n2b = await call('nextJobPass', [jid, 2, 'Amy', 'op-44-n2']);
  ok('the line changed over: pass 2 is running (again is harmless)', n2.ok && n2b.ok && n2b.result.currentPass === 2, n2b);
  const b = await call('jobAddTicket', [jid, 'SKD-000001', '', false, '', 'Bob', 'op-44-b', '']);
  ok('the next day the job is still on pass 2; the ticket goes in pass 2', b.ok && b.result.jobPass === 2, b);
  const add = await call('addJobPass', [jid, { group: '603X408', sub: '10-OUT', item: 'SIZE' }, 'Fore', 'op-44-p']);
  const add2 = await call('addJobPass', [jid, { group: '603X408', sub: '10-OUT', item: 'SIZE' }, 'Fore', 'op-44-p']);
  ok('the foreman adds a pass at the end (once), not started, same line', add2.ok && add2.result.passes.length === 4 && !add2.result.passes[3].started && add2.result.passes[3].line === 'Litho Line 1' && add2.result.currentPass === 2, add2.result && add2.result.passes);
  const dr = await call('dropJobPass', [jid, 4, 'Fore', 'op-44-d']);
  ok('a pass not started can be taken off', dr.ok && dr.result.passes.length === 3 && dr.result.currentPass === 2, dr);
}

// 45. Departments: Metals / Plastics / Litho on materials and machines; lots take their material's;
// machines can be added, edited and renamed (lots on it move with it).
{ const f = fresh();
  await call('setupMaterials', [{ items: [{ name: '9307G', type: 'Compound' }], machines: [{ name: 'Press 13' }] }, 'Jo', 'op-45-a']);
  const pi = await call('saveMaterialItem', [{ name: 'PP Resin 1', type: 'Resin', department: 'plastics' }, 'Jo', 'op-45-b']);
  ok('a Plastics material', pi.ok && pi.result.item.department === 'Plastics' && f.rows(SID, 'Material List').some((r) => r['Name'] === 'PP Resin 1' && r['Department'] === 'Plastics'), pi);
  const m1 = await call('saveMachine', [{ name: 'Injection 1', positions: ['Hopper'], department: 'Plastics' }, 'Jo', 'op-45-c']);
  const m1b = await call('saveMachine', [{ name: 'Injection 1', department: 'Plastics' }, 'Jo', 'op-45-c']);
  ok('a Plastics machine (adding it again hands it back)', m1.ok && m1.result.created && m1b.ok && m1b.result.duplicate && f.rows(SID, 'Machines').filter((r) => r['Machine'] === 'Injection 1').length === 1, { m1, m1b });
  await call('addMaterialLots', [{ type: 'Resin', product: 'PP Resin 1', location: 'Injection 1', onMachine: true }, [{ lot: 'R1' }], 'Jo', 'op-45-d']);
  await call('addMaterialLots', [{ type: 'Masterbatch', product: 'Blue MB', location: 'Bin 4', department: 'Plastics' }, [{ lot: 'B1' }], 'Jo', 'op-45-e']);
  const g = await call('getMaterials', []);
  const dep = (lot) => g.result.materials.filter((m) => m.lot === lot)[0].department;
  ok('lots take their material\'s department; a new material from Add Lots keeps the one picked', g.ok && dep('R1') === 'Plastics' && dep('B1') === 'Plastics'
    && g.result.items.filter((i) => i.name === '9307G')[0].department === 'Metals' && g.result.departments.join() === 'Metals,Plastics,Litho', g.result.items);
  ok('machines carry a department', g.result.machineInfo.filter((m) => m.name === 'Injection 1')[0].department === 'Plastics' && g.result.machineInfo.filter((m) => m.name === 'Press 13')[0].department === 'Metals', g.result.machineInfo);
  const rn = await call('saveMachine', [{ oldName: 'Injection 1', name: 'Injection 01', positions: 'Hopper, Side', department: 'Plastics' }, 'Jo', 'op-45-f']);
  ok('renaming a machine moves its lots', rn.ok && rn.result.movedLots === 1 && f.rows(SID, 'Materials').filter((r) => r['Lot #'] === 'R1')[0]['Location'] === 'Injection 01'
    && f.rows(SID, 'Machines').some((r) => r['Machine'] === 'Injection 01' && r['Positions'] === 'Hopper, Side'), { rn, m: f.rows(SID, 'Machines') });
  const cl = await call('saveMachine', [{ oldName: 'Injection 01', name: 'Press 13' }, 'Jo', 'op-45-g']);
  ok('renaming onto another machine is refused', !cl.ok && /already on the Machines list/.test(cl.error), cl);
}

// 46. fillDepartments: the Department column is added and every blank row gets one; again changes nothing
{ const f = fresh();
  await call('setupMaterials', [{ items: [{ name: '9307G', type: 'Compound' }], machines: [{ name: 'Press 13' }, { name: 'Litho Line 3' }] }, 'Jo', 'op-46-a']);
  // (setup now writes it; blank it out to look like rows from before)
  ok('setup writes the department itself', f.rows(SID, 'Machines').every((r) => r['Department'] === (/Litho/.test(r['Machine']) ? 'Litho' : 'Metals'))
    && f.rows(SID, 'Material List').every((r) => r['Department'] === 'Metals'), f.rows(SID, 'Machines'));
  for (const tab of ['Machines', 'Material List']) {
    const t = f.book(SID).tabs[tab], c = t.rows[0].indexOf('Department');
    t.rows.slice(1).forEach((r) => { r[c] = ''; });
  }
  const a = await call('fillDepartments', ['Jo', 'op-46-b']);
  const m = f.rows(SID, 'Machines'), l = f.rows(SID, 'Material List');
  ok('blanks filled: Press 13 Metals, Litho Line 3 Litho, 9307G Metals', a.ok && m.filter((r) => r['Machine'] === 'Press 13')[0]['Department'] === 'Metals'
    && m.filter((r) => r['Machine'] === 'Litho Line 3')[0]['Department'] === 'Litho' && l.filter((r) => r['Name'] === '9307G')[0]['Department'] === 'Metals', { a, m, l });
  await call('saveMachine', [{ oldName: 'Press 13', name: 'Press 13', department: 'Plastics' }, 'Jo', 'op-46-c']);
  const b = await call('fillDepartments', ['Jo', 'op-46-d']);
  ok('again: nothing to fill, a set department is kept', b.ok && b.result.items === 0 && b.result.machines === 0 && f.rows(SID, 'Machines').filter((r) => r['Machine'] === 'Press 13')[0]['Department'] === 'Plastics', b);
  const g = await call('getMaterials', []);
  ok('rows now say their department is written', g.result.machineInfo.every((x) => x.deptSet) && g.result.items.every((x) => x.deptSet), g.result.machineInfo);
}

// 47. Material Types (with departments) and Material Receivers kept apart from steel
{ const f = fresh();
  const p = await call('saveMaterialType', [{ name: 'Resin', department: 'plastics', container: 'Bag' }, 'Jo', 'op-47-a']);
  const p2 = await call('saveMaterialType', [{ name: 'resin', department: 'Plastics' }, 'Jo', 'op-47-b']);
  ok('add a Plastics type; adding it again hands it back', p.ok && p.result.created && p2.ok && p2.result.duplicate && f.rows(SID, 'Material Types').length === 1
    && f.rows(SID, 'Material Types')[0]['Department'] === 'Plastics' && f.rows(SID, 'Material Types')[0]['Container'] === 'Bag', f.rows(SID, 'Material Types'));
  const it = await call('saveMaterialItem', [{ name: 'PP 5520', type: 'resin' }, 'Jo', 'op-47-c']);
  ok('a material of that type takes its department', it.ok && it.result.item.type === 'Resin' && f.rows(SID, 'Material List')[0]['Department'] === 'Plastics', f.rows(SID, 'Material List'));
  const r = await call('receiveMaterials', [{ supplier: 'Braskem', po: 'P-1', department: 'Plastics' }, [{ lot: 'BR1', type: 'Resin', product: 'PP 5520', qty: 3 }], 'Jo', 'op-47-d']);
  const mr = f.rows(SID, 'Material Receivers');
  ok('receiving makes MR-00001 for Plastics; steel Receivers untouched', r.ok && r.result.receiver === 'MR-00001' && mr.length === 1 && mr[0]['Department'] === 'Plastics'
    && !f.rows(SID, 'Receivers').length, { r, mr });
  const g = await call('getMaterials', []);
  ok('the lot is Plastics; the type list says so', g.result.materials[0].department === 'Plastics' && g.result.typeInfo.filter((x) => x.name === 'Resin')[0].department === 'Plastics'
    && g.result.typeInfo.filter((x) => x.name === 'Compound')[0].saved === false, g.result.typeInfo);
  // fillDepartments puts the usual types (and any in use) on the Material Types tab
  const fd = await call('fillDepartments', ['Jo', 'op-47-e']);
  const tt = f.rows(SID, 'Material Types');
  ok('fillDepartments adds the missing types once', fd.ok && fd.result.types === 8 && tt.length === 9 && tt.filter((x) => x['Type'] === 'Litho Ink')[0]['Department'] === 'Litho'
    && tt.filter((x) => x['Type'] === 'Compound')[0]['Container'] === 'Barrel', tt);
  const fd2 = await call('fillDepartments', ['Jo', 'op-47-f']);
  ok('again adds nothing', fd2.ok && fd2.result.types === 0 && f.rows(SID, 'Material Types').length === 9, fd2);
  // Rename a type: the material and the lot follow
  const rn = await call('saveMaterialType', [{ oldName: 'Resin', name: 'Pellets', department: 'Plastics' }, 'Jo', 'op-47-g']);
  ok('renaming a type renames it on the material and its lots', rn.ok && rn.result.renamed === 2 && f.rows(SID, 'Material List')[0]['Type'] === 'Pellets'
    && f.rows(SID, 'Materials')[0]['Type'] === 'Pellets' && f.rows(SID, 'Material Types').filter((x) => x['Type'] === 'Resin').length === 0, rn);
  const cl = await call('saveMaterialType', [{ oldName: 'Pellets', name: 'Compound' }, 'Jo', 'op-47-h']);
  ok('renaming onto another type is refused', !cl.ok && /already on the Types list/.test(cl.error), cl);
  const off = await call('saveMaterialType', [{ oldName: 'Make-Up', name: 'Make-Up', department: 'Metals', active: false }, 'Jo', 'op-47-i']);
  const g2 = await call('getMaterials', []);
  ok('an inactive type is left off the list to pick from', off.ok && g2.result.types.indexOf('Make-Up') === -1 && g2.result.typeInfo.some((x) => x.name === 'Make-Up' && !x.active), g2.result.types);
  // Material receivers: edit, list, delete only when empty
  const nr = await call('saveMatReceiver', [{ supplier: 'dow', date: '2026-10-14', department: 'Plastics' }, 'Jo', 'op-47-j']);
  const nr2 = await call('saveMatReceiver', [{ supplier: 'dow', date: '2026-10-14', department: 'Plastics' }, 'Jo', 'op-47-j']);
  ok('a new material receiver is MR-00002; the retry hands it back', nr.ok && nr.result.id === 'MR-00002' && nr2.result.duplicate && f.rows(SID, 'Material Receivers').length === 2, nr2);
  const ed = await call('saveMatReceiver', [{ id: 'MR-00002', supplier: 'Dow', date: '2026-10-15', pos: 'P-9', department: 'Plastics' }, 'Jo', 'op-47-k']);
  ok('edit a material receiver', ed.ok && f.rows(SID, 'Material Receivers')[1]['POs'] === 'P-9' && f.rows(SID, 'Material Receivers')[1]['File Name'] === '26-10-15--DOW--MR-00002', f.rows(SID, 'Material Receivers')[1]);
  const lst = await call('getMatReceivers', []);
  ok('listed newest first with lot counts', lst.ok && lst.result.receivers.map((x) => x.id + ':' + x.lotCount).join() === 'MR-00002:0,MR-00001:1', lst.result);
  const dl = await call('deleteMatReceiver', ['MR-00002', 'Jo', 'op-47-l']);
  ok('an empty material receiver can be deleted', dl.ok && f.rows(SID, 'Material Receivers').length === 1, dl);
  // A lot still on an old steel receiver keeps it, and it's shown (not offered for new deliveries)
  await call('saveReceiver', [{ supplier: 'DSM', date: '2026-01-02' }, 'Jo', 'op-47-m']);
  const up = await call('updateMaterial', ['M-00001', { 'Receiver': 'R-00001' }, 'Jo', 'op-47-n']);
  const g3 = await call('getMaterials', []);
  ok('an old R- receiver still works on a lot and is listed as old', up.ok && g3.result.receivers.some((x) => x.id === 'R-00001' && x.old) && g3.result.receivers.some((x) => x.id === 'MR-00001' && !x.old), g3.result.receivers);
  const bad = await call('updateMaterial', ['M-00001', { 'Receiver': 'MR-00077' }, 'Jo', 'op-47-o']);
  ok('an unknown material receiver is refused', !bad.ok && /MR-00077 not found/.test(bad.error), bad);
}

// 48. Litho Costs: change prices (old coatings keep theirs), every size at once, add a coating, logged
{ const f = fresh();
  const rt = f.book(SID).tabs['Litho Rate Table'].rows;
  rt.push(['401X400', '21-OUT', 120.674, 'SIZE', 'CH1', 1, 3.5, 4.5], ['401X400', '21-OUT', 120.674, 'WHITE', 'CH3', 3, 7, 10],
    ['Specialty / Low Volume / Setup', '', '', 'WAX ONLY', '', 0, 0, 7.68]);
  await call('applyCoating', ['SKD-000001', '603X408', '10-OUT', 'SIZE', 'Ann', '', '', false, '', '', 'op-48-a']);
  const g = await call('getRateTable', []);
  ok('the rate table in sheet order with rows', g.ok && g.result.rows.length === 6 && g.result.rows[0].row === 2 && g.result.rows[3].bbph === 120.674 && g.result.rows[5].totalCost === 7.68, g.result);
  const sz = g.result.rows[0];
  const a = await call('saveRates', [[{ row: sz.row, group: sz.group, sub: sz.sub, item: sz.item, chemCode: 'CH1B', appCost: '1.25', lineCost: 1.5, allSizes: true }], 'Jo', 'op-48-b']);
  const r = f.rows(SID, 'Litho Rate Table');
  ok('Application changed here and on every size; Total = App + Line', a.ok && r[0]['Application Cost'] === 1.25 && r[0]['Total Cost'] === 2.75 && r[0]['Chem Code'] === 'CH1B'
    && r[3]['Application Cost'] === 1.25 && r[3]['Total Cost'] === 4.75 && r[3]['Line Cost'] === 3.5 && r[3]['Chem Code'] === 'CH1', r);
  const log = f.rows(SID, 'Litho Rate Changes');
  ok('each change logged with old and new', log.length === 5 && log.some((x) => x['Item'] === 'SIZE' && x['What'] === 'Total' && String(x['Old']) === '2.5' && String(x['New']) === '2.75' && x['Operator'] === 'Jo'), log);
  const a2 = await call('saveRates', [[{ row: sz.row, group: sz.group, sub: sz.sub, item: sz.item, chemCode: 'CH1B', appCost: '1.25', lineCost: 1.5, allSizes: true }], 'Jo', 'op-48-b']);
  ok('a retry changes and logs nothing more', a2.ok && a2.result.duplicate && f.rows(SID, 'Litho Rate Changes').length === 5, a2);
  ok('the ticket coated before keeps its old cost', Number(skidRow(f, 'SKD-000001')['Litho']) === 2.5 && Number(txFor(f, 'SKD-000001')[0]['Pass Total Cost']) === 2.5, skidRow(f, 'SKD-000001'));
  await call('applyCoating', ['SKD-000002', '603X408', '10-OUT', 'SIZE', 'Ann', '', '', false, '', '', 'op-48-c']);
  ok('a ticket coated after gets the new cost', Number(skidRow(f, 'SKD-000002')['Litho']) === 2.75, skidRow(f, 'SKD-000002'));
  const rm = await call('removeTicketCoating', ['SKD-000001', 1, 'Ann', 'op-48-d']);
  ok('taking off an old coating takes off what was charged', rm.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 0, [rm, skidRow(f, 'SKD-000001')]);
  const wx = g.result.rows[5];
  await call('saveRates', [[{ row: wx.row, group: wx.group, sub: '', item: wx.item, totalCost: '$8.00' }], 'Jo', 'op-48-e']);
  ok('a flat-rate item: just its price', f.rows(SID, 'Litho Rate Table')[5]['Total Cost'] === 8 && f.rows(SID, 'Litho Rate Table')[5]['Application Cost'] === 0);
  const moved = await call('saveRates', [[{ row: 2, group: '603X408', sub: '10-OUT', item: 'WHITE', appCost: 9, lineCost: 9 }], 'Jo', 'op-48-f']);
  ok('a row that moved is refused', !moved.ok && /moved/.test(moved.error), moved);
  const bad = await call('saveRates', [[{ row: sz.row, group: sz.group, sub: sz.sub, item: sz.item, appCost: 'abc', lineCost: 1 }], 'Jo', 'op-48-g']);
  ok('a non-number is refused', !bad.ok && /dollar amount/.test(bad.error), bad);
  // Add a coating
  const n1 = await call('addRate', [{ group: '603X408', sub: '10-OUT', item: 'gold epoxy', chemCode: '6356069', appCost: 7.27, passes: 1, allSizes: true }, 'Jo', 'op-48-h']);
  const r2 = f.rows(SID, 'Litho Rate Table');
  const gold = r2.filter((x) => x['Item'] === 'GOLD EPOXY');
  ok('added to every size, Line from that size\'s one-pass line cost', n1.ok && gold.length === 2 && gold[0]['Line Cost'] === 1.5 && gold[0]['Total Cost'] === 8.77
    && gold[1]['Group'] === '401X400' && gold[1]['Line Cost'] === 3.5 && gold[1]['BB Per Hour'] === 120.674, gold);
  const n2 = await call('addRate', [{ group: '401X400', sub: '21-OUT', item: 'DBL WHITE', appCost: 6, passes: 2 }, 'Jo', 'op-48-i']);
  ok('two passes: twice the line cost, this size only', n2.ok && f.rows(SID, 'Litho Rate Table').filter((x) => x['Item'] === 'DBL WHITE').map((x) => x['Group'] + ':' + x['Line Cost']).join() === '401X400:7', n2);
  const dup = await call('addRate', [{ group: '401X400', sub: '21-OUT', item: 'dbl white', appCost: 6 }, 'Jo', 'op-48-j']);
  ok('the same coating twice on a size is refused', !dup.ok && /already on/.test(dup.error), dup);
  const tree = await call('getRateTree', []);
  ok('the new coating can be picked for a job', tree.result.tree['603X408'].items['10-OUT'].some((x) => x.item === 'GOLD EPOXY' && x.totalCost === 8.77));
  const h = await call('getRateHistory', []);
  ok('price history: every change, oldest first, with who and when', h.ok && h.result.log.length === f.rows(SID, 'Litho Rate Changes').length && h.result.log[0].item === 'SIZE'
    && h.result.log[0].by === 'Jo' && /^\d{4}-\d\d-\d\d/.test(h.result.since) && h.result.log.some((x) => x.what === 'Added' && x.item === 'GOLD EPOXY'), h.result);
}

// 49. Remove a machine: not while lots are loaded on it; again is harmless
{ const f = fresh();
  await call('saveMachine', [{ name: 'Injection 1', department: 'Plastics' }, 'Jo', 'op-49-a']);
  await call('saveMachine', [{ name: 'Injection 2', department: 'Plastics' }, 'Jo', 'op-49-b']);
  await call('addMaterialLots', [{ type: 'Resin', product: 'PP', location: 'Injection 1', onMachine: true, department: 'Plastics' }, [{ lot: 'R1', qty: 1 }], 'Jo', 'op-49-c']);
  const no = await call('deleteMachine', ['Injection 1', 'Jo', 'op-49-d']);
  ok('a machine with lots loaded on it can\'t be removed', !no.ok && /1 lot\(s\) are loaded on Injection 1/.test(no.error), no);
  const yes = await call('deleteMachine', ['injection 2', 'Jo', 'op-49-e']);
  const again = await call('deleteMachine', ['Injection 2', 'Jo', 'op-49-e']);
  ok('an empty one is removed; again is harmless', yes.ok && again.ok && again.result.alreadyGone && f.rows(SID, 'Machines').map((r) => r['Machine']).join() === 'Injection 1', f.rows(SID, 'Machines'));
}

// 50. Department-specific materials: several suppliers, where it goes, expiration required when
// receiving, the department on every lot / load line, loading refuses another department's lot
{ const f = fresh();
  await call('saveMachine', [{ name: 'Injection 1', department: 'Plastics', positions: 'Hopper' }, 'Jo', 'op-50-a']);
  await call('saveMachine', [{ name: 'Injection 2', department: 'Plastics' }, 'Jo', 'op-50-b']);
  await call('saveMaterialType', [{ name: 'Resin', department: 'Plastics' }, 'Jo', 'op-50-c']);
  const it = await call('saveMaterialItem', [{ name: 'PP 5520', type: 'Resin', department: 'Plastics', suppliers: ['lyb', 'Braskem', 'LYB'], expRequired: true, machines: ['Injection 1'] }, 'Jo', 'op-50-d']);
  const row = f.rows(SID, 'Material List')[0];
  ok('a material with two suppliers, expiration required, and where it goes', it.ok && row['Supplier'] === 'LYB, BRASKEM' && row['Expiration Required'] === 'Yes'
    && it.result.item.suppliers.join() === 'LYB,BRASKEM' && it.result.item.expRequired === true && row['Goes To'] === 'Injection 1', [row, f.rows(SID, 'Machines')]);
  const g0 = await call('getMaterials', []);
  ok('the machine knows what runs on it from the material', g0.result.machineInfo.filter((m) => m.name === 'Injection 1')[0].materials.join() === 'PP 5520'
    && !g0.result.machineInfo.filter((m) => m.name === 'Injection 2')[0].materials.length, g0.result.machineInfo);
  const mv = await call('saveMaterialItem', [{ id: 'MI-00001', name: 'PP 5520 Natural', type: 'Resin', department: 'Plastics', suppliers: 'LYB', expRequired: true, machines: ['Injection 2'] }, 'Jo', 'op-50-e']);
  ok('changing where it goes', mv.ok && f.rows(SID, 'Material List')[0]['Goes To'] === 'Injection 2', f.rows(SID, 'Material List')[0]);
  const other = await call('saveMaterialItem', [{ name: 'PP 5520 Natural', type: 'Resin', department: 'Metals' }, 'Jo', 'op-50-f']);
  ok('another department can have a material with the same name', other.ok && f.rows(SID, 'Material List').length === 2, other);
  // Receiving
  const noExp = await call('receiveMaterials', [{ supplier: 'LYB', department: 'Plastics' }, [{ lot: 'B1', type: 'Resin', product: 'PP 5520 Natural' }], 'Jo', 'op-50-g']);
  ok('a material that needs an expiration date: refused without one', !noExp.ok && /B1: enter the expiration date — PP 5520 Natural needs one/.test(noExp.error) && !f.rows(SID, 'Materials').length, noExp);
  const rc = await call('receiveMaterials', [{ supplier: 'LYB', department: 'Plastics', po: 'P-7' }, [
    { lot: 'B1', type: 'Resin', product: 'PP 5520 Natural', expiration: '2027-01-01', location: 'Silo', qty: 2 },
    { lot: 'B2', type: 'Resin', product: 'PP 5520 Natural', expiration: '2027-02-01', location: 'Injection 1', loaded: true, position: 'Hopper' }], 'Jo', 'op-50-h']);
  const lots = f.rows(SID, 'Materials');
  ok('received: every lot says Plastics; one stored, one loaded onto its machine', rc.ok && lots.length === 2 && lots.every((r) => r['Department'] === 'Plastics')
    && lots[0]['Status'] === 'In Stock' && lots[0]['Location'] === 'Silo' && lots[1]['Status'] === 'Loaded' && lots[1]['Location'] === 'Injection 1' && lots[1]['Position'] === 'Hopper', lots);
  const ad = await call('addMaterialLots', [{ type: 'Resin', product: 'PP 5520 Natural', location: 'Silo', department: 'Plastics' }, [{ lot: 'OLD1', qty: 1 }], 'Jo', 'op-50-i']);
  ok('Add Lots (stock on hand) doesn\'t need the expiration; the lot says Plastics', ad.ok && f.rows(SID, 'Materials')[2]['Department'] === 'Plastics', ad);
  // Loading
  const wrong = await call('loadMaterials', [{ machine: 'Line 4', department: 'Metals' }, [{ lot: 'B1' }], 'Jo', 'op-50-j']);
  ok('loading in Metals refuses a Plastics lot', !wrong.ok && /B1 belongs to Plastics, not Metals/.test(wrong.error), wrong);
  const right = await call('loadMaterials', [{ machine: 'Injection 1', department: 'Plastics' }, [{ lot: 'B1' }], 'Jo', 'op-50-k']);
  ok('loading in Plastics works; the load line says Plastics', right.ok && f.rows(SID, 'Material Loads')[0]['Department'] === 'Plastics', [right, f.rows(SID, 'Material Loads')]);
  // Older rows without a department get one
  const lt = f.book(SID).tabs['Materials'], c = lt.rows[0].indexOf('Department');
  lt.rows.slice(1).forEach((r) => { r[c] = ''; });
  const ld = f.book(SID).tabs['Material Loads'], c2 = ld.rows[0].indexOf('Department');
  ld.rows.slice(1).forEach((r) => { r[c2] = ''; });
  const fd = await call('fillDepartments', ['Jo', 'op-50-l']);
  ok('fillDepartments gives every lot and load line its department', fd.ok && fd.result.lots === 3 && fd.result.loads === 1
    && f.rows(SID, 'Materials').every((r) => r['Department'] === 'Plastics') && f.rows(SID, 'Material Loads')[0]['Department'] === 'Plastics', [fd, f.rows(SID, 'Materials').map((r) => r['Department'])]);
  const g = await call('getMaterials', []);
  ok('getMaterials: lots carry their own department, materials their suppliers', g.result.materials.every((m) => m.dept === 'Plastics' && m.department === 'Plastics')
    && g.result.items.filter((i) => i.department === 'Plastics')[0].suppliers.join() === 'LYB' && g.result.suppliers.indexOf('LYB') !== -1, g.result.items);
}

// 51. Where a material goes is on the material: machine renamed / removed follows; the old lists move over
{ const f = fresh();
  await call('saveMachine', [{ name: 'Line 4', department: 'Metals', materials: 'WB-2100, 9307G' }, 'Jo', 'op-51-a']);   // an old-style list on the machine
  await call('saveMachine', [{ name: 'Line 5', department: 'Metals' }, 'Jo', 'op-51-b']);
  await call('saveMaterialItem', [{ name: 'WB-2100', type: 'Compound', department: 'Metals' }, 'Jo', 'op-51-c']);
  await call('saveMaterialItem', [{ name: '9307G', type: 'Compound', department: 'Metals' }, 'Jo', 'op-51-d']);
  const g = await call('getMaterials', []);
  ok('before moving over: the old machine list still counts, and says it needs moving', g.result.machineInfo.filter((m) => m.name === 'Line 4')[0].materials.join() === '9307G,WB-2100'
    && g.result.items.every((i) => i.goesLegacy === true), g.result.items);
  const fd = await call('fillDepartments', ['Jo', 'op-51-e']);
  ok('fillDepartments moves it onto each material', fd.result.goesTo === 2 && f.rows(SID, 'Material List').every((r) => r['Goes To'] === 'Line 4'), f.rows(SID, 'Material List'));
  const it = await call('saveMaterialItem', [{ id: 'MI-00001', name: 'WB-2100', type: 'Compound', department: 'Metals', machines: ['line 4', 'Line 5'] }, 'Jo', 'op-51-f']);
  ok('a material on two lines (spelled as on the list); it comes off the machine\'s old list', it.ok && f.rows(SID, 'Material List')[0]['Goes To'] === 'Line 4, Line 5'
    && f.rows(SID, 'Machines')[0]['Materials'] === '9307G', [f.rows(SID, 'Material List')[0], f.rows(SID, 'Machines')[0]]);
  const g2 = await call('getMaterials', []);
  ok('…so a line runs several materials', g2.result.machineInfo.filter((m) => m.name === 'Line 4')[0].materials.join() === '9307G,WB-2100'
    && g2.result.machineInfo.filter((m) => m.name === 'Line 5')[0].materials.join() === 'WB-2100', g2.result.machineInfo);
  await call('saveMachine', [{ oldName: 'Line 4', name: 'Line 4A', department: 'Metals' }, 'Jo', 'op-51-g']);
  ok('renaming a machine renames it on the materials (and keeps its old list untouched)', f.rows(SID, 'Material List').map((r) => r['Goes To']).join('|') === 'Line 4A, Line 5|Line 4A'
    && f.rows(SID, 'Machines')[0]['Materials'] === '9307G', f.rows(SID, 'Material List'));
  await call('deleteMachine', ['Line 5', 'Jo', 'op-51-h']);
  ok('removing a machine takes it off the materials', f.rows(SID, 'Material List')[0]['Goes To'] === 'Line 4A', f.rows(SID, 'Material List')[0]);
}

// Copy new tickets for Access: one-time setup, Access's columns, numbers as stored, mark sent / skip
{ const H = ['Ticket', 'Skid ID', 'Status', 'Row', 'Supplier', 'B/C', 'BW', 'TM', 'TC', 'C/S', 'Width', 'Length', 'Weight', 'Cost', 'Litho',
    'Mill', 'End Use', 'Comments', 'QTY/LOAD', 'PO Number', 'Split Of'];
  const r = (o) => H.map((h) => (o[h] == null ? '' : o[h]));
  const f = makeFake({ [SID]: { 'Steel Tickets': [H,
    r({ 'Ticket': '100', 'Skid ID': 'SKD-000001', 'Status': 'Used' }),
    r({ 'Ticket': '101', 'Skid ID': 'SKD-000002', 'Status': 'Current' }),
    r({ 'Ticket': '121318-001', 'Skid ID': 'SKD-000003', 'Status': 'Current', 'Row': 'W-034', 'Supplier': 'RN', 'B/C': 'D', 'BW': 75, 'TM': 'T-5', 'TC': '.20', 'C/S': 'S',
      'Width': 31.531, 'Length': 27.75, 'Weight': 2255, 'Mill': 1561222, 'End Use': '404 ENDS', 'Comments': '401 ENDS', 'QTY/LOAD': 1031, 'PO Number': '8813-DC' }),
    r({ 'Ticket': '121318-001-LR1', 'Skid ID': 'SKD-000004', 'Status': 'Current', 'Width': 32.6875, 'Comments': 'a\tb', 'Split Of': 'SKD-000003' }),
  ], 'Transactions': [TX_H] } });
  globalThis.fetch = f.fetchImpl;
  const f0 = (await call('getAccessExport', ['121318'])).result;
  ok('access find: works before setup; every ticket starting with it; no marking yet', !f0.setup && f0.canMark === false && f0.rows.map((x) => x.ticket).join() === '121318-001,121318-001-LR1'
    && f0.rows[0].cells[8] === '31.531', f0);
  const f1 = (await call('getAccessExport', ['100, 121318-001-lr1'])).result;
  ok('access find: several starts / whole numbers, any case', f1.rows.map((x) => x.ticket).join() === '100,121318-001-LR1', f1.rows);
  const wt = await call('writeAccessTab', [['SKD-000004', 'SKD-000003']]);
  const tab = f.rows(SID, 'For Access');
  ok('access tab: made with Access\'s column names and one row per ticket, values as text', wt.ok && wt.result.written === 2 && tab.length === 2
    && tab[0]['Ticket'] === '121318-001' && tab[0]['TC'] === '.20' && String(tab[0]['Width']) === '31.531' && tab[0]['PO Number'] === '8813-DC' && String(tab[1]['Width']) === '32.6875'
    && Object.keys(tab[0]).indexOf('Allocation') !== -1, tab);
  await call('writeAccessTab', [['SKD-000001']]);
  ok('access tab: pressing again replaces what was there', f.rows(SID, 'For Access').map((r) => r['Ticket']).join() === '100', f.rows(SID, 'For Access'));
  ok('access tab: nothing picked is refused', !(await call('writeAccessTab', [[]])).ok);
  const s0 = (await call('getAccessExport', [])).result;
  ok('access: first time asks what is already in Access, newest first', s0.setup && s0.recent.map((x) => x.skidId).join() === 'SKD-000004,SKD-000003,SKD-000002,SKD-000001' && s0.total === 4, s0);
  const bad = await call('setupAccessExport', ['', 'Jo']);
  ok('access: setup needs a ticket', !bad.ok, bad);
  const su = await call('setupAccessExport', ['SKD-000002', 'Jo']);
  ok('access: setup marks that skid and the ones before it', su.ok && su.result.marked === 2 && f.rows(SID, 'Steel Tickets')[1]['Sent to Access'] === 'Already in Access'
    && f.rows(SID, 'Steel Tickets')[2]['Sent to Access'] === '', f.rows(SID, 'Steel Tickets'));
  const ex = (await call('getAccessExport', [])).result;
  const c = ex.rows[0].cells;
  ok('access: the two after it are listed, oldest first', !ex.setup && ex.rows.map((x) => x.ticket).join() === '121318-001,121318-001-LR1' && ex.rows[1].splitOf === 'SKD-000003', ex.rows);
  ok('access: 34 columns in Access order, extras blank', ex.columns.length === 34 && ex.columns[17] === 'PO Number' && ex.columns[33] === 'Allocation' && c.length === 34 && c.slice(18).every((x) => x === ''), ex.columns);
  ok('access: values as stored — no commas, no padding, width/length exact, TC as text, PO as typed',
    c.slice(0, 18).join('|') === '121318-001|W-034|RN|D|75|T-5|.20|S|31.531|27.75|2255|||1561222|404 ENDS|401 ENDS|1031|8813-DC', c);
  ok('access: 32.6875 not rounded; a tab inside a value can\'t split the row', ex.rows[1].cells[8] === '32.6875' && ex.rows[1].cells[15] === 'a b', ex.rows[1].cells);
  const m = await call('markSentToAccess', [['SKD-000003'], false, 'Jo']);
  ok('access: mark sent stamps the date and who', m.ok && m.result.marked === 1 && /^Sent \d{4}-\d\d-\d\d by Jo$/.test(f.rows(SID, 'Steel Tickets')[2]['Sent to Access']), f.rows(SID, 'Steel Tickets')[2]);
  const sk = await call('markSentToAccess', [['skd-000004'], true, '']);
  ok('access: skip takes it off too', sk.ok && /^Skipped /.test(f.rows(SID, 'Steel Tickets')[3]['Sent to Access']) && (await call('getAccessExport', [])).result.rows.length === 0, f.rows(SID, 'Steel Tickets')[3]);
  const f2 = (await call('getAccessExport', ['121318'])).result;
  ok('access find: lists sent ones too, with when', f2.canMark && f2.rows.length === 2 && /^Sent /.test(f2.rows[0].sent) && /^Skipped /.test(f2.rows[1].sent), f2.rows);
  const again = await call('setupAccessExport', ['ALL', 'Jo']);
  ok('access: setup again changes nothing', again.ok && again.result.already && /^Sent /.test(f.rows(SID, 'Steel Tickets')[2]['Sent to Access']), again);
}

// ---- Double Seamer: pallets of ends onto a line, traced to the steel pressed the day they were made
{ const f = makeFake({ [SID]: {
    'Steel Tickets': [MASTER_H.concat(['Run ID']),
      skid('102826-001', 'SKD-000001', 'Used', 900, 4000, { 'End Use': '401 ENDS', 'Mill': 'M1', 'Used At': '2026-10-28 09:00:00' }).concat(['RUN-000001']),
      skid('102826-002', 'SKD-000002', 'Used', 900, 4000, { 'End Use': '401 END', 'Mill': 'M2', 'Used At': '2026-10-28 13:00:00' }).concat(['RUN-000001']),
      skid('102826-003', 'SKD-000003', 'Used', 900, 4000, { 'End Use': '603 ENDS', 'Mill': 'M3', 'Used At': '2026-10-28 10:00:00' }).concat(['RUN-000002']),
      skid('102726-001', 'SKD-000004', 'Used', 900, 4000, { 'End Use': '401 ENDS', 'Mill': 'M4', 'Used At': '2026-10-27 10:00:00' }).concat(['RUN-000003']),
      skid('102826-004', 'SKD-000005', 'Used', 900, 4000, { 'End Use': '401X411', 'Mill': 'M5', 'Used At': '2026-10-28 10:00:00' }).concat(['RUN-000004']),
    ],
    'Transactions': [TX_H], 'Litho Jobs': [JOBS_H],
    'Production Runs': [['Run ID', 'Created On', 'Operator', 'Machine', 'Status'], ['RUN-000001', '2026-10-28', 'P', 'Press 13', 'Finished'],
      ['RUN-000002', '2026-10-28', 'P', 'Press 14', 'Finished'], ['RUN-000003', '2026-10-27', 'P', 'Press 13', 'Finished'], ['RUN-000004', '2026-10-28', 'P', 'Line 6', 'Finished']],
  }, '1GNw1gAnB1jI9L6PdUoUeQAlOKCHlPJ1f0-kxcQroI9U': {
    'Ends_Lookup': [['Label Code', 'Description', 'Per Pallet', 'Boxes Per Pallet', 'Weight', 'Type', 'Linked to'],
      ['E401A', 'Odd code', 1000, 24, 75, '0.20', ''], ['603 E FE CL', '603 E FE CL 75# .20', 480, '', 75, '0.20', ''],
      ['243807', 'S-1 or S-3?, "1"(S-1), "3"(S-3)', '', '', '', 'Check Value', ''], ['243807 1', '401 E PROFILE S-1', '', '', '', '', ''],
      ['24711 HOLE', 'HD HI VIS WHT "HOLE"', '', '', '', 'Lid', ''], ['603 R ISE CL', '', '', '', '', '', ''], ['6375AATFS', '', '', '', '', '', ''],
      ['401 SNAPCVR WHT', '', '', '', '', '', ''], ['507 P SF', '', '', '', '', '', '']],
  } });
  globalThis.fetch = f.fetchImpl;
  const e0 = await call('getSeamerEnds', ['6', '2026-11-02']);
  ok('seamer: empty day before any tab exists', e0.ok && e0.result.entries.length === 0 && e0.result.line === 'Line 6' && e0.result.products.length === 0, e0);
  const bad = await call('logSeamerEnds', [{ line: '6', code: 'E401A', made: '2026-11-05', date: '2026-11-02', operator: 'Ana' }, 'op-s0']);
  ok('seamer: a made date after the day seamed is refused', !bad.ok && /after 2026-11-02/.test(bad.error), bad);
  ok('seamer: the day comes with the Ends list', e0.result.lookup.length === 9 && e0.result.lookup[2].type === 'Check Value' && !e0.result.lookupError, e0.result.lookup);
  const notOn = await call('logSeamerEnds', [{ line: '6', code: '401 E NOPE', made: '2026-10-28', date: '2026-11-02', operator: 'Ana' }, 'op-sx']);
  ok('seamer: a code not on the Ends list is refused', !notOn.ok && /401 E NOPE is not a product on the Ends list/.test(notOn.error) && !f.rows(SID, 'Seamer Ends').length, notOn);
  const bare = await call('logSeamerEnds', [{ line: '6', code: '243807', made: '2026-10-28', date: '2026-11-02', operator: 'Ana' }, 'op-sy']);
  ok('seamer: a Check Value code needs its answer', !bare.ok && /needs one more answer/.test(bare.error), bare);
  const noName = await call('logSeamerEnds', [{ line: '6', code: 'E401A', made: '2026-10-28', date: '2026-11-02' }, 'op-s0']);
  ok('seamer: needs a name', !noName.ok && /name/.test(noName.error), noName);
  const noSize = await call('logSeamerEnds', [{ code: 'e401a', made: '2026-10-28', date: '2026-11-02', operator: 'Ana' }, 'op-s1']);
  ok('seamer: a code with no known size is refused until the size is picked', !noSize.ok && /Pick the end size for E401A/.test(noSize.error) && !f.rows(SID, 'Seamer Ends').length, noSize);
  const a = await call('logSeamerEnds', [{ line: '6', code: 'e401a', size: '401', lot: '10/28/26 01', made: '2026-10-28', shift: '01', scan: 'E401A | 10/28/26 01', date: '2026-11-02', operator: 'Ana' }, 'op-s1']);
  ok('seamer: logged (code as the Ends list writes it), the line comes from the size (401 = Line 4, whatever line was sent)', a.ok && a.result.entry.id === 'SE-00001' && a.result.entry.code === 'E401A' && a.result.entry.line === 'Line 4' && a.result.entry.size === '401', a);
  const a2 = await call('logSeamerEnds', [{ code: 'E401A', made: '2026-10-28', date: '2026-11-02', operator: 'Ana' }, 'op-s1']);
  ok('seamer: a retry with the same op adds nothing', a2.ok && a2.result.duplicate && f.rows(SID, 'Seamer Ends').length === 1, f.rows(SID, 'Seamer Ends'));
  const row = f.rows(SID, 'Seamer Ends')[0];
  ok('seamer: row has the label', row['Product Code'] === 'E401A' && row['Made Date'] === '2026-10-28' && row['Shift'] === '01' && row['Date'] === '2026-11-02' && row['Operator'] === 'Ana' && row['End Size'] === '401' && row['Line'] === 'Line 4' && row['Lot #'] === '10/28/26 01' && row['Description'] === 'Odd code', row);
  ok('seamer: the picked size is remembered on End Products', f.rows(SID, 'End Products').length === 1 && f.rows(SID, 'End Products')[0]['End Size'] === '401', f.rows(SID, 'End Products'));
  const sz = await call('setEndProductSize', ['E401A', '401', 'Ana']);
  ok('seamer: product code size already saved', sz.ok && sz.result.already, sz);
  const badSz = await call('setEndProductSize', ['E401A', '40', 'Ana']);
  ok('seamer: size must be 3 numbers', !badSz.ok, badSz);
  const b = await call('logSeamerEnds', [{ code: 'e401a', made: '2026-10-27', date: '2026-11-02', operator: 'Ana', pallet: '0007' }, 'op-s2']);
  ok('seamer: a known code (any case) gets its size and line, no question', b.ok && b.result.entry.size === '401' && b.result.entry.line === 'Line 4' && f.rows(SID, 'Seamer Ends')[1]['End Size'] === '401', b);
  const c = await call('logSeamerEnds', [{ line: '3', code: '603 E FE CL', made: '2026-10-28', date: '2026-11-02', operator: 'Bo' }, 'op-s3']);
  ok('seamer: 603 E … is 603 ends by its name -> Line 6', c.ok && c.result.entry.size === '603' && c.result.entry.line === 'Line 6' && f.rows(SID, 'End Products').length === 1, c);
  const cv = await call('logSeamerEnds', [{ code: '243807 1', baseCode: '243807', made: '2026-10-28', date: '2026-11-02', operator: 'Bo' }, 'op-s5']);
  ok('seamer: Check Value answer that lands on a real row (size from its description)', cv.ok && cv.result.entry.code === '243807 1' && cv.result.entry.size === '401' && cv.result.entry.line === 'Line 4' && cv.result.entry.description === '401 E PROFILE S-1', cv);
  const cv2 = await call('logSeamerEnds', [{ code: '243807 3', baseCode: '243807', size: '401', made: '2026-10-28', date: '2026-11-02', operator: 'Bo' }, 'op-s6']);
  ok('seamer: Check Value answer without its own row is still taken', cv2.ok && cv2.result.entry.code === '243807 3' && cv2.result.entry.description === '', cv2);
  const fake = await call('logSeamerEnds', [{ code: '603 E FE CL 9', baseCode: '603 E FE CL', made: '2026-10-28', date: '2026-11-02', operator: 'Bo' }, 'op-s7']);
  ok('seamer: an answer only counts for a code that asks for one', !fake.ok && /not a product/.test(fake.error), fake);
  const odd = await call('logSeamerEnds', [{ code: '24711 HOLE', size: '999', made: '2026-10-28', date: '2026-11-02', operator: 'Bo' }, 'op-s9']);
  ok('seamer: a size no line runs is refused', !odd.ok && /No line runs 999 ends/.test(odd.error), odd);
  const hole = await call('logSeamerEnds', [{ code: '24711 HOLE', size: '211', made: '2026-10-28', date: '2026-11-02', operator: 'Bo' }, 'op-s8']);
  ok('seamer: quotes in a normal description ask nothing; 211 -> Line 2', hole.ok && hole.result.entry.code === '24711 HOLE' && hole.result.entry.line === 'Line 2', hole);
  const ln = { '610': 'Line 3', '502': 'Line 3', '404': 'Line 5', '307': 'Line 5' };
  for (const k of Object.keys(ln)) {
    const r = await call('logSeamerEnds', [{ code: '24711 HOLE', size: k, made: '2026-10-28', date: '2026-11-01', operator: 'Bo' }, 'op-ln' + k]);
    ok('seamer: ' + k + ' ends -> ' + ln[k], r.ok && r.result.entry.line === ln[k], r);
  }
  const ring = await call('logSeamerEnds', [{ code: '603 R ISE CL', made: '2026-10-28', date: '2026-10-31', operator: 'Bo' }, 'op-r1']);
  ok('seamer: 603 rings go on the Hand-Line', ring.ok && ring.result.entry.size === '603' && ring.result.entry.line === 'Hand-Line', ring);
  const num = await call('logSeamerEnds', [{ code: '6375aatfs', made: '2026-10-28', date: '2026-10-31', operator: 'Bo' }, 'op-r2']);
  ok('seamer: 6375AATFS is 603 ends (6-3) -> Line 6, no size asked', num.ok && num.result.entry.size === '603' && num.result.entry.line === 'Line 6', num);
  for (const nc of ['401 SNAPCVR WHT', '507 P SF']) {
    const r = await call('logSeamerEnds', [{ code: nc, size: '401', made: '2026-10-28', date: '2026-10-31', operator: 'Bo' }, 'op-n' + nc]);
    ok('seamer: ' + nc + ' never goes on a seamer', !r.ok && /doesn.t go on a seamer/.test(r.error), r);
  }
  const d6 = await call('getSeamerEnds', ['6', '2026-11-02']);
  ok('seamer: the day on Line 6 only', d6.ok && d6.result.entries.length === 1 && d6.result.entries[0].id === 'SE-00003', d6.result);
  const d = await call('getSeamerEnds', ['', '2026-11-02']);
  ok('seamer: the whole day, every line, newest first', d.ok && d.result.entries.length === 6 && d.result.entries[0].id === 'SE-00006' && d.result.entries[5].id === 'SE-00001' && d.result.products.length === 3, d.result);
  const rep = await call('getDepartmentReport', ['2026-11-02', '2026-11-02', 'seamer']);
  const sec = rep.result.sections[0], byId = {}; sec.rows.forEach((r) => { byId[r.entryId] = r; });
  ok('seamer report: one section, a row per pallet', rep.ok && sec.key === 'seamer' && sec.rows.length === 6 && byId['SE-00001'].lot === '10/28/26 01', rep);
  const t1 = byId['SE-00001'].sources.map((t) => t.ticket + '@' + t.used).sort();
  ok('seamer report: 401 ends made 10/28 -> the 401 ENDS steel used 10/28, with its press', t1.join() === '102826-001@Press 13,102826-002@Press 13', t1);
  ok('seamer report: 10/27 -> that day\'s 401 ENDS only', byId['SE-00002'].sources.map((t) => t.ticket).join() === '102726-001' && byId['SE-00002'].pallet === '0007', byId['SE-00002']);
  ok('seamer report: 603 -> 603 ENDS, never bodies', byId['SE-00003'].sources.map((t) => t.ticket).join() === '102826-003' && byId['SE-00003'].machine === 'Line 6', byId['SE-00003']);
  ok('seamer report: steel carries its mill', byId['SE-00001'].sources[0].mill === 'M1' && /102826-001 \[mill M1\] \(Press 13\)/.test(byId['SE-00001'].from), byId['SE-00001'].from);
  const none = await call('getDepartmentReport', ['2026-11-03', '2026-11-03', 'seamer']);
  ok('seamer report: other days empty', none.ok && none.result.sections[0].rows.length === 0, none);
  const rm = await call('removeSeamerEnds', ['se-00002']);
  ok('seamer: remove a wrong scan', rm.ok && f.rows(SID, 'Seamer Ends').length === 11 && !f.rows(SID, 'Seamer Ends').some((r) => r['Entry ID'] === 'SE-00002'), f.rows(SID, 'Seamer Ends'));
  const rm2 = await call('removeSeamerEnds', ['SE-00002']);
  ok('seamer: removing again is fine', rm2.ok && rm2.result.alreadyGone, rm2);
  const e = await call('logSeamerEnds', [{ line: '6', code: 'E401A', made: '2026-10-28', date: '2026-11-02', operator: 'Ana' }, 'op-s4']);
  ok('seamer: new ids keep counting up', e.ok && e.result.entry.id === 'SE-00013', e.result && e.result.entry);
}

// ---- Coil line labels: the next numbers per line + day, never printed twice ----
{
  const f = makeFake({ [SID]: {
    'Steel Tickets': [MASTER_H,
      skid('121126-100', 'SKD-000001', 'Current', 900, 4000),
      skid('121126-101', 'SKD-000002', 'Current', 900, 4000),
      skid('121126-205', 'SKD-000003', 'Current', 900, 4000),
      skid('121026-150', 'SKD-000004', 'Current', 900, 4000),
    ],
    'Transactions': [TX_H], 'Litho Jobs': [JOBS_H],
  } });
  globalThis.fetch = f.fetchImpl;
  const n0 = await call('getCoilLabelNext', [1, '2026-12-11']);
  ok('labels: next on line 1 follows the coil line tickets already made that day', n0.ok && n0.result.next === '121126-102' && n0.result.lastUsed === '121126-101' && n0.result.batches.length === 0 && n0.result.left === 98, n0);
  const bad = await call('getCoilLabelNext', [3, '2026-12-11']);
  ok('labels: only coil line 1 or 2', !bad.ok && /line 1 or 2/.test(bad.error), bad);
  const p1 = await call('printCoilLabels', ['Line 1', '2026-12-11', 5, 'Joel', 'op-lab1']);
  ok('labels: a batch takes the next numbers', p1.ok && p1.result.tickets.join() === '121126-102,121126-103,121126-104,121126-105,121126-106' && p1.result.first === '121126-102' && p1.result.last === '121126-106', p1);
  const rows1 = f.rows(SID, 'Label Prints');
  ok('labels: the batch is remembered on Label Prints', rows1.length === 1 && rows1[0]['Date'] === '2026-12-11' && String(rows1[0]['Coil Line']) === '1' && rows1[0]['First'] === '121126-102' && rows1[0]['Last'] === '121126-106' && String(rows1[0]['Count']) === '5' && rows1[0]['Printed By'] === 'Joel', rows1);
  const p1b = await call('printCoilLabels', [1, '2026-12-11', 5, 'Joel', 'op-lab1']);
  ok('labels: a retry gives the same numbers and adds nothing', p1b.ok && p1b.result.duplicate && p1b.result.tickets.join() === p1.result.tickets.join() && f.rows(SID, 'Label Prints').length === 1, p1b);
  const p2 = await call('printCoilLabels', [1, '2026-12-11', 3, 'Joel', 'op-lab2']);
  ok('labels: a second batch carries on after the first, even though none were used yet', p2.ok && p2.result.tickets.join() === '121126-107,121126-108,121126-109', p2);
  const l2 = await call('printCoilLabels', [2, '2026-12-11', 2, 'Joel', 'op-lab3']);
  ok('labels: line 2 counts in the 200s, after its own tickets', l2.ok && l2.result.tickets.join() === '121126-206,121126-207', l2);
  const other = await call('printCoilLabels', [1, '2026-12-12', 2, 'Joel', 'op-lab4']);
  ok('labels: a new day starts at -100', other.ok && other.result.tickets.join() === '121226-100,121226-101', other);
  const n1 = await call('getCoilLabelNext', [1, '2026-12-11']);
  ok('labels: the day shows both batches with their numbers', n1.ok && n1.result.next === '121126-110' && n1.result.batches.length === 2 &&
    n1.result.batches[0].tickets.length === 5 && n1.result.batches[1].tickets.join() === '121126-107,121126-108,121126-109' && n1.result.left === 90, n1);
  const tooMany = await call('printCoilLabels', [1, '2026-12-11', 91, 'Joel', 'op-lab5']);
  ok('labels: refused past -199 (says how many are left)', !tooMany.ok && /only has 90 numbers left/.test(tooMany.error) && f.rows(SID, 'Label Prints').length === 4, tooMany);
  const zero = await call('printCoilLabels', [1, '2026-12-11', 0, 'Joel', 'op-lab6']);
  ok('labels: at least one', !zero.ok && /between 1 and 99/.test(zero.error), zero);
  const cut = await call('cutCoil', ['SKD-000004', '2026-12-11', 1, [{ weight: 1000, qty: 100 }], 'used', 'op-cut-lab']);
  ok('labels: the coil line report still numbers by its own count (-102 = the first label printed)', cut.ok && f.rows(SID, 'Steel Tickets').some((r) => r['Ticket'] === '121126-102'), cut);
}

// ===== Litho passes: the line's coating runs and Foreman Review =====
const MASTER_P = MASTER_H.concat(['Tested BW', 'Approved At', 'Approved By']);
const RATE_P = [RATE_H,
  ['603X408,409,410,700,812', '5-OUT', '', 'OUTSIDE SIZE COAT', '51S28AA', 2, 3, 5],
  ['603X408,409,410,700,812', '10-OUT', '', 'OUTSIDE SIZE COAT', '51S28AA', 1, 2, 3],
  ['603X408,409,410,700,812', '10-OUT', '', 'OUTSIDE CLEAR BODY VARNISH', '51S01AB', 2, 2, 4],
  ['603X408,409,410,700,812', '10-OUT', '', 'OUTSIDE CLEAR END ENAMEL', '51S01AB', 1, 1, 2],
  ['401 & 404 ENDS', '', '', 'OUTSIDE CLEAR END ENAMEL', '51S01AB', 0.5, 1, 1.5],
  ['211 Diameter', '28-OUT', '', 'OUTSIDE SIZE COAT', '51S28AA', 0.5, 0.75, 1.25],
  ['Specialty / Low Volume / Setup', '', '', 'WAX ONLY', '', 3, 4, 7],
  ['Specialty / Low Volume / Setup', '', '', 'LITHO PRINT SINGLE COLOR - ONE', '', 4, 5, 9],
  ['Specialty / Low Volume / Setup', '', '', 'LITHO PRINT TWO COLOR - ONE', '', 5, 7, 12],
  ['Specialty / Low Volume / Setup', '', '', 'LITHO PRINT TWO COLOR - TWO', '', 8, 12.5, 20.5],
  ['Specialty / Low Volume / Setup', '', '', 'LITHO PRINT TWO COLOR - THREE', '', 10, 20, 30],
  ['Specialty / Low Volume / Setup', '', '', 'LITHO PRINT TWO COLOR - FOUR', '', 16, 30.32, 46.32],
  ['Specialty / Low Volume / Setup', '', '', 'LITHO PRINT TWO COLOR - FIVE', '', 20, 30, 50],
  ['Specialty / Low Volume / Setup', '', '', 'LITHO PRINT TWO COLOR - SIX', '', 20, 40, 60],
];
function pskid(t, id, status, endUse, bw, extra) {
  const o = Object.assign({ 'Ticket': t, 'Skid ID': id, 'Status': status, 'QTY/LOAD': 500, 'Weight': 2500, 'Litho': '', 'End Use': endUse, 'BW': bw }, extra || {});
  return MASTER_P.map((h) => (o[h] == null ? '' : o[h]));
}
function freshPasses() {
  const fake = makeFake({ [SID]: {
    'Steel Tickets': [MASTER_P,
      pskid('100', 'SKD-000001', 'Current', '603X700', 75),
      pskid('101', 'SKD-000002', 'Current', '603X408', 80, { 'Tested BW': 79.5 }),
      pskid('102', 'SKD-000003', 'WIP', 'MISC', 70, { 'Litho': 10 }),
      pskid('103', 'SKD-000004', 'Current', '404 ENDS', 65),
      pskid('104', 'SKD-000005', 'Used', '603X408', 80),
      pskid('105', 'SKD-000006', 'Pending', '603X408', 80, { 'Job ID': 'JOB-000001' }),
      pskid('106', 'SKD-000007', 'Current', '211 OIL', 90),
      pskid('107', 'SKD-000008', 'Current', '603X408', 75),
    ],
    'Transactions': [TX_H],
    'Litho Rate Table': RATE_P,
    'Litho Jobs': [JOBS_H, ['JOB-000001', '2026-12-01 08:00:00', 'Alex', 'Old run', 'SIZE', '[]', 1, 'Open', '', '', '', '']],
  } });
  globalThis.fetch = fake.fetchImpl;
  return fake;
}
const passRow = (fake, id) => fake.rows(SID, 'Litho Jobs').filter((j) => j['Job ID'] === id)[0];
const tkOf = (r, id) => (r && r.result && r.result.pass ? r.result.pass.tickets.filter((t) => t.skidId === id)[0] : null) || {};

// P1. Start a pass, scan tickets (Tested BW once, prices by size), another line, customers, undo,
// approve (WIP once every pass is approved), fix the pass / one ticket, remove.
{ const f = freshPasses();
  const L3 = 'Litho Line 3', L1 = 'Litho Line 1';
  const e0 = await call('getLithoLine', [L3]);
  ok('pass: a line with no pass yet', e0.ok && e0.result.line === L3 && e0.result.pass === null && e0.result.customers.length === 0, e0);
  const badLine = await call('getLithoLine', ['Line 9']);
  ok('pass: only the litho lines', !badLine.ok && /Pick the line/.test(badLine.error), badLine);
  const noCust = await call('createLithoPass', [L3, { item: 'OUTSIDE SIZE COAT' }, '  ', 'Ann', 'op-pc0']);
  ok('pass: the customer is required', !noCust.ok && /Enter the customer/.test(noCust.error), noCust);
  const gp = await call('createLithoPass', [L3, { item: 'OUTSIDE SIZE COAT' }, 'G/P', 'Ann', 'op-pc0b']);
  ok('pass: never G/P', !gp.ok && /not G\/P/.test(gp.error), gp);
  const noItem = await call('createLithoPass', [L3, { item: 'PAINT' }, 'Acme Foods', 'Ann', 'op-pc0c']);
  ok('pass: the coating must be in the rate table', !noItem.ok && /no coating called PAINT/.test(noItem.error), noItem);
  const noOp = await call('createLithoPass', [L3, { item: 'OUTSIDE SIZE COAT' }, 'Acme Foods', '', 'op-pc0d']);
  ok('pass: needs who is running it', !noOp.ok && /Pick your name/.test(noOp.error), noOp);
  ok('pass: nothing saved by the refused ones', f.rows(SID, 'Litho Jobs').length === 1);
  const c1 = await call('createLithoPass', [L3, { item: 'OUTSIDE SIZE COAT' }, '  Acme   Foods ', 'Ann', 'op-pc1']);
  const P1 = c1.ok && c1.result.pass && c1.result.pass.passId;
  ok('pass: started (chem code from the rate table, customer tidied)', c1.ok && P1 === 'PASS-000001' && c1.result.pass.status === 'Running' && c1.result.pass.item === 'OUTSIDE SIZE COAT'
    && c1.result.pass.chemCode === '51S28AA' && c1.result.pass.customer === 'Acme Foods' && c1.result.pass.tickets.length === 0 && c1.result.pass.line === L3, c1);
  const prow = passRow(f, P1);
  ok('pass: saved on Litho Jobs as a Pass', prow && prow['Kind'] === 'Pass' && prow['Line'] === L3 && prow['Status'] === 'Running' && prow['Description'] === 'Acme Foods'
    && prow['Created By'] === 'Ann' && prow['Coatings'] === 'OUTSIDE SIZE COAT (51S28AA)', prow);
  const c1b = await call('createLithoPass', [L3, { item: 'OUTSIDE SIZE COAT' }, 'Acme Foods', 'Ann', 'op-pc1']);
  ok('pass: a retry starts no second pass', c1b.ok && c1b.result.pass.passId === P1 && f.rows(SID, 'Litho Jobs').length === 2, c1b);
  const oj = await call('getOpenJobs', []);
  ok('pass: not listed with the old jobs', oj.ok && oj.result.length === 1 && oj.result[0].jobId === 'JOB-000001', oj);
  const nf = await call('lithoPassScan', ['PASS-000099', 'SKD-000001', {}, 'Ann', 'op-nf']);
  ok('scan: unknown pass refused', !nf.ok && /Pass not found/.test(nf.error), nf);

  const a1 = await call('lithoPassScan', [P1, 'SKD-000001', {}, 'Ann', 'op-s1']);
  ok('scan: the first scan asks for the Tested BW (and saves nothing)', a1.ok && a1.result.ask === 'testedBw' && String(a1.result.bw) === '75'
    && skidRow(f, 'SKD-000001')['Status'] === 'Current' && txFor(f, 'SKD-000001').length === 0, a1);
  const a1bad = await call('lithoPassScan', [P1, 'SKD-000001', { testedBw: 'abc' }, 'Ann', 'op-s1']);
  ok('scan: Tested BW must be a number', !a1bad.ok && /Tested BW must be a number/.test(a1bad.error), a1bad);
  const s1 = await call('lithoPassScan', [P1, 'SKD-000001', { testedBw: '74.8' }, 'Ann', 'op-s1']);
  const k1 = skidRow(f, 'SKD-000001');
  ok('scan: coated now, Pending, on the pass, for its customer', s1.ok && k1['Status'] === 'Pending' && k1['Job ID'] === P1 && Number(k1['Litho']) === 3
    && k1['Customer'] === 'Acme Foods' && String(k1['Tested BW']) === '74.8' && k1['First Coated By'] === 'Ann', k1);
  ok('scan: priced by its size at the highest #OUT', s1.ok && s1.result.group === '603X408,409,410,700,812' && s1.result.sub === '10-OUT' && s1.result.cost === 3
    && !s1.result.unpriced && !s1.result.approved && s1.result.item === 'OUTSIDE SIZE COAT' && s1.result.customer === 'Acme Foods', s1.result);
  const t1 = txFor(f, 'SKD-000001');
  ok('scan: one coating row on the pass', t1.length === 1 && t1[0]['Job ID'] === P1 && t1[0]['Job Name'] === 'Acme Foods' && Number(t1[0]['Pass Total Cost']) === 3
    && t1[0]['Chem Code'] === '51S28AA' && /Tested BW 74.8 entered/.test(t1[0]['Notes']) && t1[0]['Op ID'] === 'op-s1', t1);
  const dup = await call('lithoPassScan', [P1, 'SKD-000001', { testedBw: '74.8' }, 'Ann', 'op-s1']);
  ok('scan: a retry adds nothing', dup.ok && dup.result.duplicate && txFor(f, 'SKD-000001').length === 1 && Number(skidRow(f, 'SKD-000001')['Litho']) === 3, dup);
  const again = await call('lithoPassScan', [P1, 'SKD-000001', {}, 'Ann', 'op-s1b']);
  ok('scan: scanned twice -> already in the pass', again.ok && again.result.already && txFor(f, 'SKD-000001').length === 1, again);
  const s2 = await call('lithoPassScan', [P1, 'SKD-000002', { testedBw: '81' }, 'Ann', 'op-s2']);
  ok('scan: the Tested BW is taken once (the first one stays)', s2.ok && s2.result.testedBwKept && String(skidRow(f, 'SKD-000002')['Tested BW']) === '79.5' && s2.result.cost === 3, s2);
  ok('scan: no Tested BW note when none was entered', !/Tested BW/.test(txFor(f, 'SKD-000002')[0]['Notes']), txFor(f, 'SKD-000002'));
  const s3 = await call('lithoPassScan', [P1, 'SKD-000003', { testedBw: 70 }, 'Ann', 'op-s3']);
  const k3 = skidRow(f, 'SKD-000003');
  ok('scan: size not clear -> no price yet ($0, flagged)', s3.ok && s3.result.unpriced && s3.result.group === 'NEEDS SIZE' && s3.result.cost === 0
    && Number(k3['Litho']) === 10 && k3['Status'] === 'Pending', [s3, k3]);
  ok('scan: the $0 coating says why', /No price yet/.test(txFor(f, 'SKD-000003')[0]['Notes']), txFor(f, 'SKD-000003'));
  const s5 = await call('lithoPassScan', [P1, 'SKD-000005', { testedBw: 80 }, 'Ann', 'op-s5']);
  ok('scan: a Used ticket is refused', !s5.ok && /is Used/.test(s5.error), s5);
  const s6 = await call('lithoPassScan', [P1, 'SKD-000006', { testedBw: 80 }, 'Ann', 'op-s6']);
  ok('scan: a ticket waiting on an old job is refused', !s6.ok && /old job JOB-000001/.test(s6.error), s6);
  const s7 = await call('lithoPassScan', [P1, 'SKD-000007', { testedBw: 90 }, 'Ann', 'op-s7']);
  ok('scan: a diameter-only size prices too', s7.ok && s7.result.group === '211 Diameter' && s7.result.sub === '28-OUT' && s7.result.cost === 1.25, s7);
  const l3 = await call('getLithoLine', [L3]);
  ok('line: the running pass with its tickets, newest scan first', l3.ok && l3.result.pass.passId === P1 && l3.result.pass.tickets.length === 4
    && l3.result.pass.tickets[0].skidId === 'SKD-000007' && l3.result.customers.join() === 'Acme Foods', l3);
  ok('line: the ticket count is kept on the pass', String(passRow(f, P1)['Ticket Count']) === '4', passRow(f, P1));
  const rv1 = await call('getLithoReview', []);
  const rp1 = rv1.ok && rv1.result.passes[0];
  ok('review: the pass is waiting (count, $0 ones, cost)', rv1.ok && rv1.result.passes.length === 1 && rp1.passId === P1 && rp1.count === 4 && rp1.waiting === 4
    && rp1.unpriced === 1 && rp1.cost === 7.25 && rp1.line === L3 && rp1.customer === 'Acme Foods', rv1);
  ok('review: old jobs still waiting are listed', rv1.ok && rv1.result.oldJobs.length === 1 && rv1.result.oldJobs[0].jobId === 'JOB-000001', rv1.result.oldJobs);

  // Line 1 runs its own pass; a ticket for another customer asks first; Undo.
  const c2 = await call('createLithoPass', [L1, { item: 'OUTSIDE CLEAR END ENAMEL', chemCode: '51S01AB' }, 'Bolt Co', 'Joe', 'op-pc2']);
  const P2 = c2.ok && c2.result.pass.passId;
  ok('pass: another line keeps its own pass running', c2.ok && P2 === 'PASS-000002' && passRow(f, P1)['Status'] === 'Running', c2);
  const e4 = await call('lithoPassScan', [P2, 'SKD-000004', { testedBw: 65 }, 'Joe', 'op-s4']);
  ok('scan: ends price by diameter', e4.ok && e4.result.group === '401 & 404 ENDS' && e4.result.sub === '' && e4.result.cost === 1.5 && skidRow(f, 'SKD-000004')['Customer'] === 'Bolt Co', e4);
  const ask = await call('lithoPassScan', [P2, 'SKD-000001', {}, 'Joe', 'op-s8']);
  ok('scan: a ticket for another customer asks first (and saves nothing)', ask.ok && ask.result.ask === 'customer' && ask.result.current === 'Acme Foods'
    && ask.result.customer === 'Bolt Co' && txFor(f, 'SKD-000001').length === 1, ask);
  const yes = await call('lithoPassScan', [P2, 'SKD-000001', { customerOk: true }, 'Joe', 'op-s8']);
  const k1b = skidRow(f, 'SKD-000001');
  ok('scan: changed to the new customer, a second coating added', yes.ok && k1b['Customer'] === 'Bolt Co' && Number(k1b['Litho']) === 5 && k1b['Job ID'] === P2
    && k1b['Status'] === 'Pending' && String(k1b['Tested BW']) === '74.8' && yes.result.cost === 2, k1b);
  const undo = await call('removeFromLithoPass', [P2, 'SKD-000001', 'Joe', 'op-u1']);
  const k1c = skidRow(f, 'SKD-000001');
  ok('undo: back to its first pass (litho, pass, customer)', undo.ok && Number(k1c['Litho']) === 3 && k1c['Job ID'] === P1 && k1c['Customer'] === 'Acme Foods'
    && k1c['Status'] === 'Pending' && String(k1c['Tested BW']) === '74.8', k1c);
  ok('undo: logged as a void of that coating', txFor(f, 'SKD-000001').filter((t) => t['Item'] === 'COATING REMOVED (VOID)').length === 1, txFor(f, 'SKD-000001'));
  const undo2 = await call('removeFromLithoPass', [P2, 'SKD-000001', 'Joe', 'op-u1']);
  ok('undo: a retry does nothing more', undo2.ok && undo2.result.duplicate && txFor(f, 'SKD-000001').length === 3, undo2);
  const undo3 = await call('removeFromLithoPass', [P2, 'SKD-000001', 'Joe', 'op-u2']);
  ok('undo: not in the pass any more', !undo3.ok && /not in this pass/.test(undo3.error), undo3);
  ok('undo: the pass count goes back down', String(passRow(f, P2)['Ticket Count']) === '1', passRow(f, P2));
  const yes2 = await call('lithoPassScan', [P2, 'SKD-000001', { customerOk: true }, 'Joe', 'op-s9']);
  ok('scan: scanned into the second pass again', yes2.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 5 && skidRow(f, 'SKD-000001')['Job ID'] === P2, yes2);

  // Approve: WIP once none of the ticket's passes is waiting.
  const ap1 = await call('approveLithoPass', [P1, 'Alex', 'op-a1']);
  ok('approve: tickets in no other waiting pass go to WIP', ap1.ok && ap1.result.tickets === 4 && ap1.result.wip === 3 && ap1.result.waitingElsewhere === 1, ap1);
  ok('approve: WIP, stamped with who approved it', ['SKD-000002', 'SKD-000003', 'SKD-000007'].every((id) => skidRow(f, id)['Status'] === 'WIP' && skidRow(f, id)['Approved By'] === 'Alex'),
    ['SKD-000002', 'SKD-000003', 'SKD-000007'].map((id) => skidRow(f, id)));
  ok('approve: a ticket still in a waiting pass stays Pending', skidRow(f, 'SKD-000001')['Status'] === 'Pending', skidRow(f, 'SKD-000001'));
  ok('approve: the pass row says who approved it', passRow(f, P1)['Approved By'] === 'Alex' && !!passRow(f, P1)['Approved At'], passRow(f, P1));
  const apRows = () => f.rows(SID, 'Transactions').filter((t) => t['Item'] === 'PASS APPROVED');
  ok('approve: one approval row per ticket', apRows().length === 4 && apRows().every((t) => t['Job ID'] === P1 && /^APPROVED#\d+:/.test(t['Notes']) && Number(t['Pass Total Cost']) === 0), apRows());
  const ap1b = await call('approveLithoPass', [P1, 'Alex', 'op-a1']);
  ok('approve: a retry adds nothing', ap1b.ok && apRows().length === 4, ap1b);
  const rv2 = await call('getLithoReview', []);
  ok('review: an approved pass leaves the list', rv2.ok && rv2.result.passes.map((p) => p.passId).join() === P2, rv2);
  const ap2 = await call('approveLithoPass', [P2, 'Alex', 'op-a2']);
  ok('approve: its last waiting pass sends it to WIP', ap2.ok && skidRow(f, 'SKD-000001')['Status'] === 'WIP' && skidRow(f, 'SKD-000004')['Status'] === 'WIP' && ap2.result.wip === 2, ap2);
  const rv3 = await call('getLithoReview', []);
  ok('review: nothing waiting', rv3.ok && rv3.result.passes.length === 0, rv3);
  const card = await call('getTicketCard', ['SKD-000001']);
  ok('card: both pass coatings live, approved', card.ok && card.result.coatings.length === 2 && card.result.coatings.every((c) => c.approved && /^PASS-/.test(c.jobId)), card.ok && card.result.coatings);

  // A new pass ends the line's last; fix the pass and one ticket.
  const c3 = await call('createLithoPass', [L3, { item: 'OUTSIDE SIZE COAT' }, 'Cora Bev', 'Ann', 'op-pc3']);
  const P3 = c3.ok && c3.result.pass.passId;
  ok('pass: a new pass ends the line\'s last one', c3.ok && P3 === 'PASS-000003' && passRow(f, P1)['Status'] === 'Ended' && passRow(f, P2)['Status'] === 'Running', c3);
  const ended = await call('lithoPassScan', [P1, 'SKD-000008', { testedBw: 76 }, 'Ann', 'op-s10']);
  ok('scan: not into a pass that ended', !ended.ok && /ended/.test(ended.error), ended);
  const s11 = await call('lithoPassScan', [P3, 'SKD-000002', { customerOk: true }, 'Ann', 'op-s11']);
  const s12 = await call('lithoPassScan', [P3, 'SKD-000007', { customerOk: true }, 'Ann', 'op-s12']);
  ok('scan: an approved WIP ticket coated again waits for review again', s11.ok && s12.ok && skidRow(f, 'SKD-000002')['Status'] === 'Pending'
    && Number(skidRow(f, 'SKD-000002')['Litho']) === 6 && Number(skidRow(f, 'SKD-000007')['Litho']) === 2.5, [s11, s12]);
  const mw = await call('moveToWip', ['X Co', 'Alex', [{ group: '603X408,409,410,700,812', sub: '10-OUT', item: 'OUTSIDE SIZE COAT' }], ['SKD-000002'], 'op-mw1']);
  ok('Move To WIP leaves a ticket waiting for Foreman Review alone', !mw.ok && /101 \(waiting for Foreman Review\)/.test(mw.error) && skidRow(f, 'SKD-000002')['Status'] === 'Pending', mw);
  const me = await call('masterEdit', [[{ skidId: 'SKD-000002', status: 'WIP' }], 'Alex', 'op-me1']);
  ok('Database edit leaves a ticket waiting for Foreman Review alone', !me.ok && /101 \(waiting for Foreman Review\)/.test(me.error) && skidRow(f, 'SKD-000002')['Status'] === 'Pending', me);
  const fx1 = await call('fixLithoPass', [P3, { item: 'OUTSIDE CLEAR BODY VARNISH' }, 'Alex', 'op-f1']);
  ok('fix: the pass coating changed (same size, its price)', fx1.ok && fx1.result.pass.item === 'OUTSIDE CLEAR BODY VARNISH' && fx1.result.pass.chemCode === '51S01AB'
    && tkOf(fx1, 'SKD-000002').item === 'OUTSIDE CLEAR BODY VARNISH' && tkOf(fx1, 'SKD-000002').cost === 4 && Number(skidRow(f, 'SKD-000002')['Litho']) === 7, fx1);
  ok('fix: no price for it on that size -> no price yet', tkOf(fx1, 'SKD-000007').unpriced && Number(skidRow(f, 'SKD-000007')['Litho']) === 1.25, fx1.ok && fx1.result.pass.tickets);
  const t2 = txFor(f, 'SKD-000002');
  ok('fix: logged as a change (void + the new coating, by who ran it)', t2.filter((t) => t['Item'] === 'COATING CHANGED (VOID)').length === 1
    && t2.filter((t) => t['Item'] === 'OUTSIDE CLEAR BODY VARNISH' && t['Operator'] === 'Ann' && t['Job ID'] === P3).length === 1, t2);
  ok('fix: the pass row has the new coating', passRow(f, P3)['Coatings'] === 'OUTSIDE CLEAR BODY VARNISH (51S01AB)', passRow(f, P3));
  const n2 = f.rows(SID, 'Transactions').length;
  const fx1b = await call('fixLithoPass', [P3, { item: 'OUTSIDE CLEAR BODY VARNISH' }, 'Alex', 'op-f1']);
  ok('fix: a retry changes nothing', fx1b.ok && f.rows(SID, 'Transactions').length === n2 && Number(skidRow(f, 'SKD-000002')['Litho']) === 7, fx1b);
  const fx2 = await call('fixLithoPass', [P3, { customer: 'Cora Beverages' }, 'Alex', 'op-f2']);
  ok('fix: the customer changed on the pass and its tickets', fx2.ok && fx2.result.pass.customer === 'Cora Beverages' && passRow(f, P3)['Description'] === 'Cora Beverages'
    && skidRow(f, 'SKD-000002')['Customer'] === 'Cora Beverages' && skidRow(f, 'SKD-000007')['Customer'] === 'Cora Beverages', fx2);
  const fx2b = await call('fixLithoPass', [P3, { customer: 'GP' }, 'Alex', 'op-f2b']);
  ok('fix: not to G/P', !fx2b.ok && /not G\/P/.test(fx2b.error), fx2b);
  const fx3 = await call('fixLithoPassTicket', [P3, 'SKD-000007', { group: '603X408,409,410,700,812', sub: '10-OUT' }, 'Alex', 'op-f3']);
  ok('fix ticket: its size, priced again', fx3.ok && tkOf(fx3, 'SKD-000007').cost === 4 && !tkOf(fx3, 'SKD-000007').unpriced && Number(skidRow(f, 'SKD-000007')['Litho']) === 5.25, fx3);
  const fx4 = await call('fixLithoPassTicket', [P3, 'SKD-000007', { group: '401 & 404 ENDS', sub: '' }, 'Alex', 'op-f4']);
  ok('fix ticket: no price on that size -> refused', !fx4.ok && /No price for/.test(fx4.error), fx4);
  const fx5 = await call('fixLithoPassTicket', [P3, 'SKD-000007', { testedBw: '91', customer: 'Dell Foods' }, 'Alex', 'op-f5']);
  ok('fix ticket: Tested BW and customer', fx5.ok && String(skidRow(f, 'SKD-000007')['Tested BW']) === '91' && skidRow(f, 'SKD-000007')['Customer'] === 'Dell Foods', fx5);
  const fx6 = await call('fixLithoPassTicket', [P3, 'SKD-000007', { customer: 'g.p.' }, 'Alex', 'op-f6']);
  ok('fix ticket: not to G/P', !fx6.ok && /not G\/P/.test(fx6.error), fx6);
  const all = await call('getAllTickets', []);
  const at2 = all.ok && all.result.filter((t) => t.skidId === 'SKD-000002')[0];
  ok('ticket list: carries its customer and pass', at2 && at2.customer === 'Cora Beverages' && at2.jobId === P3, at2);
  const g1 = await call('approveJob', [P3, 'Alex', 'op-g1']);
  ok('old job screens refuse a pass', !g1.ok && /litho pass/.test(g1.error), g1);
  const g2 = await call('jobAddTicket', [P3, 'SKD-000008', '', false, '', 'Ann', 'op-g2']);
  ok('old job add refuses a pass', !g2.ok && /litho pass/.test(g2.error), g2);

  // Undo of a ticket's only coating: back to Current, and its Tested BW is asked again.
  const c4 = await call('createLithoPass', [L1, { item: 'WAX ONLY' }, 'cora BEVERAGES', 'Joe', 'op-pc4']);
  const P4 = c4.ok && c4.result.pass.passId;
  ok('pass: a known customer keeps its spelling', c4.ok && c4.result.pass.customer === 'Cora Beverages' && passRow(f, P2)['Status'] === 'Ended'
    && c4.result.customers.filter((x) => /cora bev/i.test(x)).length === 1, c4);
  const w8 = await call('lithoPassScan', [P4, 'SKD-000008', { testedBw: 76 }, 'Joe', 'op-s13']);
  ok('scan: a flat-rate coating prices on any size', w8.ok && w8.result.group === 'Specialty / Low Volume / Setup' && w8.result.cost === 7, w8);
  const u8 = await call('removeFromLithoPass', [P4, 'SKD-000008', 'Joe', 'op-u3']);
  const k8 = skidRow(f, 'SKD-000008');
  ok('undo: its only coating -> back to Current, as if never scanned', u8.ok && u8.result.status === 'Current' && k8['Status'] === 'Current' && !k8['Litho'] && !k8['Job ID']
    && !k8['Customer'] && !k8['First Coated At'], k8);
  ok('undo: the Tested BW that scan entered goes too', !k8['Tested BW'], k8);
  const again8 = await call('lithoPassScan', [P4, 'SKD-000008', {}, 'Joe', 'op-s14']);
  ok('undo: the next scan asks for the Tested BW again', again8.ok && again8.result.ask === 'testedBw', again8);
  const r3 = await call('removeFromLithoPass', [P1, 'SKD-000003', 'Alex', 'op-u4']);
  const k3b = skidRow(f, 'SKD-000003');
  ok('remove: litho from before the app keeps it WIP', r3.ok && k3b['Status'] === 'WIP' && Number(k3b['Litho']) === 10 && !k3b['Job ID'] && !k3b['Customer'], k3b);
  const det = await call('getLithoPassDetail', [P1]);
  ok('detail: the removed ticket is gone from the pass', det.ok && det.result.pass.tickets.length === 3 && !det.result.pass.tickets.some((t) => t.skidId === 'SKD-000003')
    && det.result.customers.indexOf('Acme Foods') !== -1, det);
}

// P2. Retries after a failure part-way: scan, approve and fix finish without doing anything twice.
{ const f = freshPasses();
  const c = await call('createLithoPass', ['Litho Line 3', { item: 'OUTSIDE SIZE COAT' }, 'Acme Foods', 'Ann', 'op-h1']);
  const P = c.ok && c.result.pass.passId;
  f.faults.push({ match: isTxAppend, mode: 'before', status: 503, times: 50 });
  const r1 = await call('lithoPassScan', [P, 'SKD-000001', { testedBw: 75 }, 'Ann', 'op-h2']);
  ok('scan retry: attempt 1 fails at the log', !r1.ok, r1);
  ok('scan retry: the ticket was changed once', Number(skidRow(f, 'SKD-000001')['Litho']) === 3 && skidRow(f, 'SKD-000001')['Last Op ID'] === 'op-h2', skidRow(f, 'SKD-000001'));
  f.faults.length = 0;
  const r2 = await call('lithoPassScan', [P, 'SKD-000001', { testedBw: 75 }, 'Ann', 'op-h2']);
  ok('scan retry: finishes without charging twice', r2.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 3 && txFor(f, 'SKD-000001').length === 1
    && /Tested BW 75 entered/.test(txFor(f, 'SKD-000001')[0]['Notes']), [r2, txFor(f, 'SKD-000001')]);
  await call('lithoPassScan', [P, 'SKD-000002', {}, 'Ann', 'op-h3']);
  f.faults.push({ match: isMasterStamp, mode: 'before', status: 503, times: 50 });
  const a1 = await call('approveLithoPass', [P, 'Alex', 'op-h4']);
  ok('approve retry: attempt 1 fails after the log', !a1.ok, a1);
  f.faults.length = 0;
  const a2 = await call('approveLithoPass', [P, 'Alex', 'op-h4']);
  ok('approve retry: finishes, one approval row each', a2.ok && f.rows(SID, 'Transactions').filter((t) => t['Item'] === 'PASS APPROVED').length === 2
    && skidRow(f, 'SKD-000001')['Status'] === 'WIP' && skidRow(f, 'SKD-000002')['Status'] === 'WIP', a2);
  const c2 = await call('createLithoPass', ['Litho Line 3', { item: 'OUTSIDE SIZE COAT' }, 'Bolt Co', 'Ann', 'op-h5']);
  const P2 = c2.ok && c2.result.pass.passId;
  await call('lithoPassScan', [P2, 'SKD-000001', { customerOk: true }, 'Ann', 'op-h6']);
  ok('fix retry: set up', Number(skidRow(f, 'SKD-000001')['Litho']) === 6, skidRow(f, 'SKD-000001'));
  f.faults.push({ match: isTxAppend, mode: 'before', status: 503, times: 50 });
  const x1 = await call('fixLithoPass', [P2, { item: 'OUTSIDE CLEAR BODY VARNISH' }, 'Alex', 'op-h7']);
  ok('fix retry: attempt 1 fails at the log', !x1.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 7, [x1, skidRow(f, 'SKD-000001')['Litho']]);
  f.faults.length = 0;
  const x2 = await call('fixLithoPass', [P2, { item: 'OUTSIDE CLEAR BODY VARNISH' }, 'Alex', 'op-h7']);
  ok('fix retry: finishes without charging twice', x2.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 7
    && txFor(f, 'SKD-000001').filter((t) => t['Item'] === 'COATING CHANGED (VOID)').length === 1 && tkOf(x2, 'SKD-000001').cost === 4, [x2, txFor(f, 'SKD-000001')]);
  const x3 = await call('fixLithoPass', [P2, { item: 'OUTSIDE CLEAR BODY VARNISH' }, 'Alex', 'op-h7']);
  ok('fix retry: a third try changes nothing', x3.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 7 && txFor(f, 'SKD-000001').filter((t) => t['Item'] === 'COATING CHANGED (VOID)').length === 1, x3);
}

// P3. The ticket card's Change / Remove on a pass coating keep the pass right.
{ const f = freshPasses();
  const c = await call('createLithoPass', ['Litho Line 3', { item: 'OUTSIDE SIZE COAT' }, 'Acme Foods', 'Ann', 'op-k1']);
  const P = c.ok && c.result.pass.passId;
  await call('lithoPassScan', [P, 'SKD-000001', { testedBw: 75 }, 'Ann', 'op-k2']);
  await call('lithoPassScan', [P, 'SKD-000002', {}, 'Ann', 'op-k3']);
  await call('approveLithoPass', [P, 'Alex', 'op-k4']);
  const c2 = await call('createLithoPass', ['Litho Line 3', { item: 'OUTSIDE SIZE COAT' }, 'Bolt Co', 'Ann', 'op-k5']);
  const P2 = c2.ok && c2.result.pass.passId;
  await call('lithoPassScan', [P2, 'SKD-000001', { customerOk: true }, 'Ann', 'op-k6']);
  const card = await call('getTicketCard', ['SKD-000001']);
  const p1coat = card.ok && card.result.coatings.filter((x) => x.jobId === P)[0];
  ok('card: set up (approved in the first pass, waiting in the second)', p1coat && p1coat.approved && skidRow(f, 'SKD-000001')['Status'] === 'Pending' && skidRow(f, 'SKD-000001')['Job ID'] === P2, card);
  const ed = await call('editTicketCoating', ['SKD-000001', p1coat.passNumber, '603X408,409,410,700,812', '10-OUT', 'OUTSIDE CLEAR BODY VARNISH', 'Alex', 'op-k7']);
  const after = (ed.ok && ed.result.coatings) || [];
  ok('card change: the coating stays in its own pass, still approved', ed.ok && after.some((x) => x.jobId === P && x.item === 'OUTSIDE CLEAR BODY VARNISH' && x.approved && x.cost === 4)
    && after.some((x) => x.jobId === P2 && !x.approved) && Number(skidRow(f, 'SKD-000001')['Litho']) === 7, after);
  ok('card change: the ticket still waits for its other pass', skidRow(f, 'SKD-000001')['Status'] === 'Pending' && skidRow(f, 'SKD-000001')['Job ID'] === P2, skidRow(f, 'SKD-000001'));
  const ed2 = await call('editTicketCoating', ['SKD-000001', p1coat.passNumber, '603X408,409,410,700,812', '10-OUT', 'OUTSIDE CLEAR BODY VARNISH', 'Alex', 'op-k7']);
  ok('card change: a retry adds nothing', ed2.ok && ed2.result.duplicate && f.rows(SID, 'Transactions').filter((t) => t['Item'] === 'PASS APPROVED' && /corrected/.test(t['Notes'])).length === 1, ed2);
  const p2coat = after.filter((x) => x.jobId === P2)[0] || {};
  const rm = await call('removeTicketCoating', ['SKD-000001', p2coat.passNumber, 'Alex', 'op-k8']);
  const k1 = skidRow(f, 'SKD-000001');
  ok('card remove: out of the pass, WIP again, its customer back', rm.ok && k1['Status'] === 'WIP' && k1['Job ID'] === P && k1['Customer'] === 'Acme Foods' && Number(k1['Litho']) === 4, [rm, k1]);
  ok('card remove: the pass count follows', String(passRow(f, P2)['Ticket Count']) === '0', passRow(f, P2));
  const rv = await call('getLithoReview', []);
  ok('card: nothing left waiting in Foreman Review', rv.ok && rv.result.passes.length === 0, rv);
}


// P4. Size-first passes: priced on the pass's size / #OUT. Print passes: 1-2 colors a pass, the
// ticket charged by its colors in all (TWO COLOR - N), each pass adding the difference.
{ const f = freshPasses();
  const SZ = '603X408,409,410,700,812';
  const L3 = 'Litho Line 3', L1 = 'Litho Line 1';
  const badSize = await call('createLithoPass', [L3, { group: 'NOPE', sub: '5-OUT', item: 'OUTSIDE SIZE COAT' }, 'Acme Foods', 'Ann', 'op-z0']);
  ok('size pass: the size must be in the rate table', !badSize.ok && /no size NOPE/.test(badSize.error), badSize);
  const badSub = await call('createLithoPass', [L3, { group: SZ, sub: '99-OUT', item: 'OUTSIDE SIZE COAT' }, 'Acme Foods', 'Ann', 'op-z0b']);
  ok('size pass: the #OUT must be on that size', !badSub.ok && /no 99-OUT/.test(badSub.error), badSub);
  const notOn = await call('createLithoPass', [L3, { group: '401 & 404 ENDS', sub: '', item: 'OUTSIDE SIZE COAT' }, 'Acme Foods', 'Ann', 'op-z0c']);
  ok('size pass: the coating must have a price on that size', !notOn.ok && /no price on 401 & 404 ENDS/.test(notOn.error), notOn);
  const c1 = await call('createLithoPass', [L3, { group: SZ, sub: '10-OUT', item: 'OUTSIDE SIZE COAT' }, 'Acme Foods', 'Ann', 'op-z1']);
  const P1 = c1.ok && c1.result.pass.passId;
  ok('size pass: started with its size and #OUT', c1.ok && c1.result.pass.group === SZ && c1.result.pass.sub === '10-OUT' && c1.result.pass.chemCode === '51S28AA'
    && passRow(f, P1)['Coatings'] === 'OUTSIDE SIZE COAT (51S28AA) on ' + SZ + ' 10-OUT', [c1, passRow(f, P1)]);
  const s1 = await call('lithoPassScan', [P1, 'SKD-000007', { testedBw: 90 }, 'Ann', 'op-z2']);
  ok('size pass: priced on the pass size, not the End Use', s1.ok && Number(skidRow(f, 'SKD-000007')['Litho']) === 3, [s1, skidRow(f, 'SKD-000007')]);
  const t1 = f.rows(SID, 'Transactions').filter((t) => t['Job ID'] === P1);
  ok('size pass: the coating row has the pass size', t1.length === 1 && t1[0]['Group'] === SZ && t1[0]['Sub-Variant'] === '10-OUT' && Number(t1[0]['Pass Total Cost']) === 3, t1);
  const wax = await call('createLithoPass', [L1, { group: SZ, sub: '10-OUT', item: 'WAX ONLY' }, 'Acme Foods', 'Ann', 'op-z3']);
  ok('size pass: an add-on is fine on any size', wax.ok && wax.result.pass.item === 'WAX ONLY', wax);

  const none = await call('createLithoPass', [L3, { group: SZ, sub: '10-OUT', item: 'LITHO PRINT TWO COLOR', colors: [] }, 'Acme Foods', 'Ann', 'op-z4']);
  ok('print: needs a color', !none.ok && /Pick the color/.test(none.error), none);
  const three = await call('createLithoPass', [L3, { group: SZ, sub: '10-OUT', item: 'LITHO PRINT TWO COLOR', colors: ['Red', 'Blue', 'Green'] }, 'Acme Foods', 'Ann', 'op-z5']);
  ok('print: at most 2 colors a pass', !three.ok && /at most 2 colors/.test(three.error), three);
  const pr1 = await call('createLithoPass', [L3, { group: SZ, sub: '10-OUT', item: 'LITHO PRINT TWO COLOR', colors: [' Red ', 'Blue', 'red'] }, 'Acme Foods', 'Ann', 'op-z6']);
  const PR1 = pr1.ok && pr1.result.pass.passId;
  ok('print: started with its colors (tidied, no repeats)', pr1.ok && pr1.result.pass.colors.join() === 'Red,Blue' && /— Red, Blue$/.test(passRow(f, PR1)['Coatings']), [pr1, passRow(f, PR1)]);
  const a = await call('lithoPassScan', [PR1, 'SKD-000001', { testedBw: 75 }, 'Ann', 'op-z7']);
  const ta = f.rows(SID, 'Transactions').filter((t) => t['Job ID'] === PR1);
  ok('print: 2 colors = TWO COLOR - TWO at its full price', a.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 20.5 && ta.length === 1 && ta[0]['Item'] === 'LITHO PRINT TWO COLOR - TWO'
    && Number(ta[0]['Pass Total Cost']) === 20.5 && /Colors: Red, Blue \(2 in all\)/.test(ta[0]['Notes']), [a, ta]);
  const lineNow = await call('getLithoLine', [L3]);
  ok('print: the line remembers the colors', lineNow.ok && lineNow.result.colors.join() === 'Red,Blue', lineNow.result && lineNow.result.colors);
  const pr2 = await call('createLithoPass', [L3, { group: SZ, sub: '10-OUT', item: 'LITHO PRINT TWO COLOR', colors: ['Green'] }, 'Acme Foods', 'Ann', 'op-z8']);
  const PR2 = pr2.ok && pr2.result.pass.passId;
  const b = await call('lithoPassScan', [PR2, 'SKD-000001', {}, 'Ann', 'op-z9']);
  const tb = f.rows(SID, 'Transactions').filter((t) => t['Job ID'] === PR2);
  ok('print: a 3rd color makes it TWO COLOR - THREE, adding only the difference', b.ok && tb.length === 1 && tb[0]['Item'] === 'LITHO PRINT TWO COLOR - THREE'
    && Number(tb[0]['Pass Total Cost']) === 9.5 && Number(tb[0]['Application Cost']) === 2 && Number(skidRow(f, 'SKD-000001')['Litho']) === 30 && /3 in all, was 2/.test(tb[0]['Notes']), [b, tb]);
  const early = await call('removeFromLithoPass', [PR1, 'SKD-000001', 'Alex', 'op-z10']);
  ok('print: the earlier print pass can\'t be taken out first', !early.ok && /later print pass/.test(early.error) && Number(skidRow(f, 'SKD-000001')['Litho']) === 30, early);
  const pr3 = await call('createLithoPass', [L3, { group: SZ, sub: '10-OUT', item: 'LITHO PRINT TWO COLOR', colors: ['Gold', 'Black'] }, 'Acme Foods', 'Ann', 'op-z11']);
  const PR3 = pr3.ok && pr3.result.pass.passId;
  const c = await call('lithoPassScan', [PR3, 'SKD-000001', {}, 'Ann', 'op-z12']);
  ok('print: 5 colors = FIVE in all', c.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 50, [c, skidRow(f, 'SKD-000001')]);
  const pr4 = await call('createLithoPass', [L3, { group: SZ, sub: '10-OUT', item: 'LITHO PRINT TWO COLOR', colors: ['White', 'Pink'] }, 'Acme Foods', 'Ann', 'op-z13']);
  const PR4 = pr4.ok && pr4.result.pass.passId;
  const nTx = f.rows(SID, 'Transactions').length;
  const d = await call('lithoPassScan', [PR4, 'SKD-000001', {}, 'Ann', 'op-z14']);
  ok('print: past SIX colors refused, nothing saved', !d.ok && /already has 5 color/.test(d.error) && f.rows(SID, 'Transactions').length === nTx && Number(skidRow(f, 'SKD-000001')['Litho']) === 50, d);
  const u = await call('removeFromLithoPass', [PR3, 'SKD-000001', 'Ann', 'op-z15']);
  ok('print: undo drops it back to THREE', u.ok && Number(skidRow(f, 'SKD-000001')['Litho']) === 30, [u, skidRow(f, 'SKD-000001')]);
  const e = await call('lithoPassScan', [PR4, 'SKD-000001', {}, 'Ann', 'op-z16']);
  const te = f.rows(SID, 'Transactions').filter((t) => t['Job ID'] === PR4);
  ok('print: then 2 more = FIVE again', e.ok && te[0]['Item'] === 'LITHO PRINT TWO COLOR - FIVE' && Number(skidRow(f, 'SKD-000001')['Litho']) === 50, te);
  const recolor = await call('fixLithoPass', [PR4, { item: 'OUTSIDE SIZE COAT' }, 'Alex', 'op-z17']);
  ok('print: the foreman can\'t turn a print pass into a coating', !recolor.ok && /print pass can't be changed/.test(recolor.error), recolor);
  const toPrint = await call('fixLithoPass', [P1, { item: 'LITHO PRINT TWO COLOR - TWO' }, 'Alex', 'op-z18']);
  ok('print: nor a coating pass into a print', !toPrint.ok && /print pass can't be changed/.test(toPrint.error), toPrint);
  const resize = await call('fixLithoPassTicket', [PR4, 'SKD-000001', { group: SZ, sub: '5-OUT' }, 'Alex', 'op-z19']);
  ok('print: no size change on a print', !resize.ok && /priced by its colors/.test(resize.error), resize);
  const fixCust = await call('fixLithoPassTicket', [PR4, 'SKD-000001', { customer: 'Bolt Co' }, 'Alex', 'op-z20']);
  ok('print: the ticket customer can still be fixed', fixCust.ok && skidRow(f, 'SKD-000001')['Customer'] === 'Bolt Co', fixCust);
}


// P5. 2 colors, then 1, then 1: the ticket ends at TWO COLOR - FOUR, each pass adding the difference.
{ const f = freshPasses();
  const SZ = '603X408,409,410,700,812', costs = [];
  for (const [i, colors] of [['Red', 'Blue'], ['Green'], ['Gold']].entries()) {
    const c = await call('createLithoPass', ['Litho Line 3', { group: SZ, sub: '10-OUT', item: 'LITHO PRINT TWO COLOR', colors: [].concat(colors) }, 'Acme Foods', 'Ann', 'op-q' + i]);
    const s = await call('lithoPassScan', [c.result.pass.passId, 'SKD-000008', { testedBw: 75 }, 'Ann', 'op-qs' + i]);
    const tx = f.rows(SID, 'Transactions').filter((t) => t['Job ID'] === c.result.pass.passId)[0] || {};
    costs.push([tx['Item'], Number(tx['Pass Total Cost']), Number(skidRow(f, 'SKD-000008')['Litho']), s.ok]);
  }
  ok('print 2+1+1: TWO (20.5), then THREE (+9.5), then FOUR (+16.32) = 46.32', JSON.stringify(costs) === JSON.stringify([
    ['LITHO PRINT TWO COLOR - TWO', 20.5, 20.5, true], ['LITHO PRINT TWO COLOR - THREE', 9.5, 30, true], ['LITHO PRINT TWO COLOR - FOUR', 16.32, 46.32, true]]), costs);
}


// S1. A new size table: Line cost = set-up charge ÷ BB per hour × passes, Total = App + Line.
{ const f = makeFake({ [SID]: {
    'Litho Rate Table': [RATE_H,
      ['603X408', '10-OUT', 131.184, 'FULL ENAMEL BPANI', '31S46AM', 11.8, 6.44, 18.24],
      ['Specialty / Low Volume / Setup', '', '', 'WAX ONLY', '', 0, 0, 7.68],
      ['Specialty / Low Volume / Setup', '', '', 'SET UP CHARGE FOR COATING (per hour)', '', 0, 0, 422.26]],
  } });
  globalThis.fetch = f.fetchImpl;
  const spec = { group: ' 300x407 ', sub: '12', bbph: '131.184', rows: [
    { item: 'Full Enamel BPANI', chemCode: '31S46AM / 9372535', appCost: 11.8, passes: 2 },
    { item: 'OUTSIDE SIZE COAT', chemCode: '51S28AA', appCost: '2.49', passes: 1 }] };
  const a = await call('addSizeTable', [spec, 'Jo', 'op-s1']);
  const r = f.rows(SID, 'Litho Rate Table').filter((x) => x['Group'] === '300X407');
  ok('size table: added with #OUT tidied (12 -> 12-OUT) and BB per hour on every row', a.ok && a.result.added === 2 && r.length === 2 && r.every((x) => x['Sub-Variant'] === '12-OUT' && x['BB Per Hour'] === 131.184), [a, r]);
  ok('size table: Line = 422.26 ÷ 131.184 × passes (6.44 for two, 3.22 for one), Total = App + Line',
    r[0]['Item'] === 'FULL ENAMEL BPANI' && r[0]['Line Cost'] === 6.44 && r[0]['Total Cost'] === 18.24 && r[0]['Chem Code'] === '31S46AM / 9372535'
    && r[1]['Line Cost'] === 3.22 && r[1]['Application Cost'] === 2.49 && r[1]['Total Cost'] === 5.71, r);
  ok('size table: each coating logged as Added', f.rows(SID, 'Litho Rate Changes').filter((x) => x['What'] === 'Added' && x['Group'] === '300X407').length === 2);
  const again = await call('addSizeTable', [spec, 'Jo', 'op-s1']);
  ok('size table: a retry adds nothing', again.ok && again.result.duplicate && f.rows(SID, 'Litho Rate Table').filter((x) => x['Group'] === '300X407').length === 2, again);
  const dup = await call('addSizeTable', [spec, 'Jo', 'op-s2']);
  ok('size table: the same size and #OUT twice is refused', !dup.ok && /already in the Litho Rate Table/.test(dup.error), dup);
  const other = await call('addSizeTable', [Object.assign({}, spec, { sub: '15-OUT' }), 'Jo', 'op-s3']);
  ok('size table: the same size with another #OUT is fine', other.ok && other.result.rows[0].lineCost === 6.44, other);
  const bad = [
    [{ group: '', bbph: 100, rows: spec.rows }, /Enter the size/],
    [{ group: 'X', sub: 'abc', bbph: 100, rows: spec.rows }, /look like 12-OUT/],
    [{ group: 'X', bbph: 0, rows: spec.rows }, /BB per hour/],
    [{ group: 'X', bbph: 'abc', rows: spec.rows }, /BB per hour/],
    [{ group: 'X', bbph: 100, rows: [] }, /at least one coating/],
    [{ group: 'X', bbph: 100, rows: [{ item: 'A', appCost: 1 }, { item: 'a', appCost: 1 }] }, /twice/],
    [{ group: 'X', bbph: 100, rows: [{ item: 'A', appCost: -1 }] }, /dollar amount/],
    [{ group: 'Specialty / Low Volume / Setup', bbph: 100, rows: spec.rows }, /specialty/],
  ];
  let allRefused = true;
  for (const [i, [sp, re]] of bad.entries()) { const x = await call('addSizeTable', [sp, 'Jo', 'op-sb' + i]); if (x.ok || !re.test(x.error)) { allRefused = false; console.log(sp, x); } }
  ok('size table: missing or wrong entries are refused with a clear message', allRefused && !f.rows(SID, 'Litho Rate Table').some((x) => x['Group'] === 'X'));
  const tree = await call('getRateTree', []);
  ok('size table: the new size can be picked for a pass', tree.result.groups.includes('300X407') && tree.result.tree['300X407'].subs.join() === '12-OUT,15-OUT');
  const f2 = makeFake({ [SID]: { 'Litho Rate Table': [RATE_H, ['603X408', '10-OUT', 131.184, 'SIZE', '', 1, 1, 2]] } });
  globalThis.fetch = f2.fetchImpl;
  const noSetup = await call('addSizeTable', [spec, 'Jo', 'op-s4']);
  ok('size table: refused when there is no set-up charge to work from', !noSetup.ok && /SET UP CHARGE FOR COATING/.test(noSetup.error), noSetup);
}

// S2. The specialty / low volume hourly rate: added once as a specialty price, raised with the
// other specialty prices, never offered as a coating on the floor.
{ const f = makeFake({ [SID]: {
    'Litho Rate Table': [RATE_H,
      ['603X408', '10-OUT', 131.184, 'FULL ENAMEL BPANI', '31S46AM', 11.8, 6.44, 18.24],
      ['Specialty / Low Volume / Setup', '', '', 'WAX ONLY', '', 0, 0, 7.68]],
  } });
  globalThis.fetch = f.fetchImpl;
  const a = await call('addRate', [{ group: 'Specialty / Low Volume / Setup', sub: '', item: 'SPECIALTY AND LOW VOLUME CANS PER HOUR', chemCode: '', totalCost: 387.39 }, '', 'op-h1']);
  const again = await call('addRate', [{ group: 'Specialty / Low Volume / Setup', sub: '', item: 'SPECIALTY AND LOW VOLUME CANS PER HOUR', chemCode: '', totalCost: 387.39 }, '', 'op-h2']);
  const hr = f.rows(SID, 'Litho Rate Table').filter((x) => x['Item'] === 'SPECIALTY AND LOW VOLUME CANS PER HOUR');
  ok('hourly rate: added once as a specialty price ($387.39), not twice', a.ok && !again.ok && hr.length === 1 && hr[0]['Total Cost'] === 387.39 && hr[0]['Group'] === 'Specialty / Low Volume / Setup', [a, again, hr]);
  const tbl = await call('getRateTable', []);
  ok('hourly rate: on the Litho Costs price list', tbl.result.rows.some((x) => x.item === 'SPECIALTY AND LOW VOLUME CANS PER HOUR' && x.totalCost === 387.39));
  const row = tbl.result.rows.filter((x) => x.item === 'SPECIALTY AND LOW VOLUME CANS PER HOUR')[0];
  const up = await call('saveRates', [[{ row: row.row, group: row.group, sub: '', item: row.item, chemCode: '', appCost: 0, lineCost: 0, totalCost: 433.88 }], 'Jo', 'op-h3']);
  ok('hourly rate: a raise saves like any specialty price (387.39 -> 433.88)', up.ok && f.rows(SID, 'Litho Rate Table').filter((x) => x['Item'] === 'SPECIALTY AND LOW VOLUME CANS PER HOUR')[0]['Total Cost'] === 433.88, up);
  const tree = await call('getRateTree', []);
  const all = [];
  Object.keys(tree.result.tree).forEach((g) => Object.keys(tree.result.tree[g].items).forEach((s) => tree.result.tree[g].items[s].forEach((it) => all.push(it.item))));
  ok('hourly rate: never offered as a coating on the floor', all.includes('WAX ONLY') && !all.includes('SPECIALTY AND LOW VOLUME CANS PER HOUR'), all);
}

console.log((fail ? '✗' : '✓') + ' worker_test: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
