import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../src/ledger.mjs';
import { createRecovery } from '../src/recovery.mjs';
import { openSandbox } from '../src/sandbox.mjs';

const request = {
  tenant: 'demo', kind: 'notification', reference: 'ticket-14',
  target: 'contact-7', provider: 'legacy',
};
const decision = { actor: 'reviewer', reason: 'Duplicate charge verified' };
const conflict = { status: 409 };

function setup(t) {
  const ledger = openLedger(':memory:');
  const sandbox = openSandbox(':memory:');
  t.after(() => { ledger.close(); sandbox.close(); });
  return { ...createRecovery(ledger, sandbox.providers), ...sandbox };
}

function disk(t) {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-'));
  const open = () => openLedger(join(dir, 'ledger.db'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return open;
}

test('business identity isolates tenants and kinds and binds the original request', t => {
  const api = setup(t);
  const refund = { ...request, kind: 'refund', amountMinor: 1999 };
  const a = api.propose(refund);
  assert.deepEqual(api.propose({ ...refund, scenario: 'stale' }), a);
  for (const change of [{ amountMinor: 2000 }, { target: 'other' }, { provider: 'keyed' }]) {
    assert.throws(() => api.propose({ ...refund, ...change }), conflict);
  }
  assert.notEqual(api.propose({ ...refund, tenant: 'second' }).key, a.key);
  assert.notEqual(api.propose(request).id, a.id);
  assert.equal(api.counts().pending_approval, 2);
  assert.equal(api.list().length, 3);
});

test('invalid amounts and empty identifiers never reach the ledger', t => {
  const api = setup(t);
  for (const amountMinor of [null, 0, '11', -1, 0.5, 2 ** 53]) {
    assert.throws(() => api.propose({ ...request, kind: 'refund', amountMinor }), { status: 400 });
  }
  assert.throws(() => api.propose({ ...request, reference: ' ' }), { status: 400 });
  assert.deepEqual(api.list(), []);
});

test('an approval binds one refund version and stale decisions cannot override it', async t => {
  const api = setup(t);
  const a = api.propose({ ...request, kind: 'refund', amountMinor: 7800 });
  await assert.rejects(api.dispatch(a.id, a), conflict);
  assert.throws(() => api.approve(a.id, a), { status: 400 });
  const ready = await api.approve(a.id, { ...a, ...decision });
  assert.equal(ready.approval.actor, decision.actor);
  assert.throws(() => api.reject(a.id, { ...a, ...decision }), conflict);
  const done = await api.dispatch(a.id, ready);
  assert.equal(done.state, 'applied');
  assert.equal(done.events.length, done.version);
  assert.equal(done.attempts[0].receipt, api.effects(a)[0].receipt);
  await assert.rejects(api.dispatch(done.id, done), conflict);
});

test('operator rejection is final without any provider attempt', async t => {
  const api = setup(t);
  const a = api.propose({ ...request, kind: 'refund', amountMinor: 10 });
  const denied = await api.reject(a.id, { ...a, actor: 'reviewer', reason: 'Already refunded' });
  assert.equal(denied.state, 'rejected');
  assert.equal(denied.attemptCount, 0);
  await assert.rejects(api.dispatch(a.id, denied), conflict);
});

test('two connections see a committed claim before the provider returns', async t => {
  const open = disk(t);
  const first = open(), second = open();
  const gate = Promise.withResolvers();
  let calls = 0;
  const providers = { legacy: { send() { calls++; return gate.promise; } } };
  const api = createRecovery(first, providers);
  const rival = createRecovery(second, providers);
  try {
    const a = api.propose(request);
    const pending = api.dispatch(a.id, a);
    const claim = rival.detail(a.id);
    assert.equal(claim.state, 'in_flight');
    assert.equal(claim.events.at(-1).type, 'dispatch_started');
    assert.equal(claim.attempts[0].outcome, 'in_flight');
    await assert.rejects(rival.dispatch(a.id, a), conflict);
    await assert.rejects(rival.dispatch(a.id, claim), conflict);
    assert.equal(calls, 1);
    gate.resolve({ outcome: 'applied', receipt: 'r1' });
    assert.equal((await pending).receipt, 'r1');
  } finally {
    first.close();
    second.close();
  }
});

test('restart after commit before acknowledgement requires explicit lease recovery', async t => {
  const open = disk(t);
  let millis = 0;
  const options = { now: () => millis };
  const providers = { legacy: {
    send: () => new Promise(() => {}),
    lookup: async () => ({ outcome: 'present', receipt: 'settled', authoritative: true }),
  } };
  const first = open();
  const worker = createRecovery(first, providers, options);
  const a = worker.propose(request);
  void worker.dispatch(a.id, a);
  first.close();
  const second = open();
  try {
    const api = createRecovery(second, providers, options);
    const claim = api.detail(a.id);
    assert.throws(() => api.recover(a.id, claim), conflict);
    millis += 30_001;
    const recovered = api.recover(a.id, claim);
    assert.equal(recovered.attempts[0].outcome, 'unknown');
    assert.equal(recovered.key, a.key);
    await assert.rejects(api.dispatch(a.id, recovered), conflict);
    const done = await api.reconcile(a.id, recovered);
    assert.equal(done.receipt, 'settled');
    assert.equal(done.attemptCount, 1);
  } finally {
    second.close();
  }
});

test('a late callback cannot overwrite reconciliation after lease expiration', async t => {
  const ledger = openLedger(':memory:');
  t.after(() => ledger.close());
  const gate = Promise.withResolvers();
  let millis = 0;
  const api = createRecovery(ledger, { legacy: {
    send: () => gate.promise, lookup: async () => ({ outcome: 'conflict' }),
  } }, { now: () => millis });
  const a = api.propose(request);
  const pending = api.dispatch(a.id, a);
  millis += 31_000;
  const recovered = api.recover(a.id, api.detail(a.id));
  const resolved = await api.reconcile(a.id, recovered);
  gate.resolve({ outcome: 'applied', receipt: 'late' });
  await assert.rejects(pending, conflict);
  assert.deepEqual(api.detail(a.id), resolved);
});

for (const [scenario, state] of [
  ['legacy_timeout', 'applied'], ['stale', 'unknown'], ['unavailable', 'unknown'],
  ['conflict', 'conflict'], ['absent', 'retryable'],
]) {
  test(`legacy timeout with ${scenario} read-back resolves to ${state}`, async t => {
    const api = setup(t);
    const a = api.propose({ ...request, scenario });
    const uncertain = await api.dispatch(a.id, a);
    assert.equal(uncertain.state, 'unknown');
    await assert.rejects(api.dispatch(a.id, uncertain), conflict);
    const checked = await api.reconcile(a.id, uncertain);
    assert.equal(checked.state, state);
    if (scenario === 'absent') {
      assert.equal(api.effects(a).length, 0);
      assert.equal((await api.dispatch(a.id, checked)).state, 'applied');
    } else {
      await assert.rejects(api.dispatch(a.id, checked), conflict);
    }
    assert.equal(api.effects(a).length, 1);
  });
}

test('keyed timeout can replay the same key for the original receipt', async t => {
  const api = setup(t);
  const a = api.propose({ ...request, provider: 'keyed', scenario: 'keyed_timeout' });
  const uncertain = await api.dispatch(a.id, a);
  const done = await api.dispatch(a.id, uncertain);
  assert.equal(done.key, a.key);
  assert.equal(api.effects(a).length, 1);
  assert.equal(done.receipt, api.effects(a)[0].receipt);
  assert.deepEqual(done.attempts.map(x => x.outcome), ['unknown', 'applied']);
});

test('malformed acknowledgements and unverified receipts leave legacy writes on hold', async t => {
  const api = setup(t);
  api.providers.legacy.send = async () => ({ outcome: 'applied' });
  let a = api.propose(request);
  a = await api.dispatch(a.id, a);
  assert.equal(a.state, 'unknown');
  for (const response of [
    { outcome: 'present', authoritative: true },
    { outcome: 'present', authoritative: true, receipt: '   ' },
    { outcome: 'present', authoritative: true, receipt: {} },
    { outcome: 'present', receipt: 'maybe' },
    { outcome: 'present', authoritative: false, receipt: 'stale' },
    { outcome: 'absent' },
    null,
  ]) {
    api.providers.legacy.lookup = async () => response;
    a = await api.reconcile(a.id, a);
    assert.equal(a.state, 'unknown');
    assert.equal(a.receipt, null);
    assert.equal(a.canDispatch, false);
  }
});

test('confirmed transient failure permits retry and provider rejection is terminal', async t => {
  const api = setup(t);
  const a = api.propose({ ...request, scenario: 'transient' });
  const retry = await api.dispatch(a.id, a);
  assert.equal(retry.state, 'retryable');
  assert.equal((await api.dispatch(a.id, retry)).state, 'applied');
  const b = api.propose({ ...request, reference: 'other', scenario: 'rejected' });
  const failed = await api.dispatch(b.id, b);
  assert.equal(failed.state, 'failed');
  await assert.rejects(api.dispatch(b.id, failed), conflict);
});

test('exhausted keyed retries retain uncertainty when an earlier send threw', async t => {
  const api = setup(t);
  api.providers.keyed.send = async (_, number) => {
    if (number === 1) throw new Error('transport disconnected');
    return { outcome: 'not_applied' };
  };
  let a = api.propose({ ...request, provider: 'keyed' });
  for (let i = 0; i < 3; i++) a = await api.dispatch(a.id, a);
  assert.equal(a.state, 'unknown');
  await assert.rejects(api.dispatch(a.id, a), conflict);
  const checked = await api.reconcile(a.id, a);
  assert.equal(checked.state, 'failed');
  await assert.rejects(api.dispatch(a.id, checked), conflict);
});
