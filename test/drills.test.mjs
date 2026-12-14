import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runBenchmark, runScenario, scenarios } from '../src/drills.mjs';
import { openLedger } from '../src/ledger.mjs';
import { createRecovery } from '../src/recovery.mjs';
import { openSandbox } from '../src/sandbox.mjs';

function setup(t) {
  const ledger = openLedger(':memory:');
  const sandbox = openSandbox(':memory:');
  t.after(() => { sandbox.close(); ledger.close(); });
  return { service: createRecovery(ledger, sandbox.providers), sandbox };
}

test('independent provider receipts survive closing both databases and reopening them', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'recovery-drill-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const open = () => {
    const ledger = openLedger(join(folder, 'ledger.sqlite'));
    const sandbox = openSandbox(join(folder, 'provider.sqlite'));
    return { sandbox, service: createRecovery(ledger, sandbox.providers), close() { sandbox.close(); ledger.close(); } };
  };
  const first = open();
  let action, receipt;
  try {
    action = await runScenario(first.service, 'legacy_timeout');
    assert.equal(action.state, 'unknown');
    assert.equal(action.receipt, null);
    receipt = first.sandbox.effects(action)[0].receipt;
  } finally {
    first.close();
  }
  const second = open();
  try {
    const verified = await second.service.reconcile(action.id, { version: action.version });
    assert.equal(verified.receipt, receipt);
    assert.equal(verified.attemptCount, 1);
    assert.equal(second.sandbox.effects().length, 1);
  } finally {
    second.close();
  }
});

test('keyed retry preserves original receipt and rejects reuse with changed target', async t => {
  const { service, sandbox } = setup(t);
  const action = await runScenario(service, 'keyed_timeout');
  const [original] = sandbox.effects(action);
  const replay = await service.dispatch(action.id, { version: action.version });
  assert.equal(replay.receipt, original.receipt);
  const changed = await sandbox.providers.keyed.send({ ...action, target: 'another' }, 3);
  assert.equal(changed.outcome, 'rejected');
  assert.deepEqual(sandbox.effects(action), [original]);
});

test('legacy adapter reports multiple matching receipts after an unsafe manual replay', async t => {
  const { service, sandbox } = setup(t);
  const action = await runScenario(service, 'legacy_timeout');
  await sandbox.providers.legacy.send(action, 2);
  assert.equal(new Set(sandbox.effects(action).map(row => row.receipt)).size, 2);
  assert.equal((await service.reconcile(action.id, { version: action.version })).state, 'conflict');
});

test('only authoritative absence opens a legacy retry', async t => {
  const { service, sandbox } = setup(t);
  for (const id of ['absent', 'stale', 'unavailable', 'conflict']) {
    const action = await runScenario(service, id);
    assert.equal(action.state, 'unknown');
    assert.equal(action.canDispatch, false);
    const read = await service.reconcile(action.id, { version: action.version });
    assert.equal(read.canDispatch, id === 'absent');
    assert.equal(sandbox.effects(action).length, id === 'absent' ? 0 : 1);
    if (id !== 'absent') {
      await assert.rejects(service.dispatch(action.id, { version: read.version }), { status: 409 });
    }
  }
});

test('approval drill opens without writing and each run has its own reference', async t => {
  const { service, sandbox } = setup(t);
  const a = await runScenario(service, 'approval');
  const b = await runScenario(service, 'approval');
  assert.notEqual(a.reference, b.reference);
  assert.equal(a.state, 'pending_approval');
  assert.equal(sandbox.effects().length, 0);
  const ready = service.approve(a.id, { actor: 'reviewer', reason: 'Verified order', version: a.version });
  await service.dispatch(a.id, { version: ready.version });
  assert.equal(sandbox.effects(a)[0].amountMinor, a.amountMinor);
  assert.equal(sandbox.effects(b).length, 0);
  await assert.rejects(runScenario(service, 'missing'), { status: 400 });
  assert.equal(service.list().length, 2);
});

test('isolated benchmark repeats exactly and measures real provider writes', async () => {
  const report = await runBenchmark();
  assert.deepEqual(await runBenchmark(), report);
  assert.deepEqual(report.summary, { total: 9, passed: 9, guardedDuplicates: 0, naiveDuplicates: 4 });
  assert.deepEqual(report.scenarios.map(row => row.id), scenarios.map(row => row.id));
  const rows = Object.fromEntries(report.scenarios.map(row => [row.id, row]));
  assert.equal(rows.legacy_timeout.naive.effects, 2);
  assert.equal(rows.keyed_timeout.naive.effects, 1);
  assert.equal(rows.stale.guarded.state, 'unknown');
  assert.equal(rows.approval.naive.effects, 1);
  assert.equal(rows.approval.guarded.effects, 0);
  assert.equal(rows.conflict.guarded.state, 'conflict');
});
