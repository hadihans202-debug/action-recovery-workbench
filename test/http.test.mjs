import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createRecovery } from '../src/recovery.mjs';
import { openLedger } from '../src/ledger.mjs';
import { createWorkbenchServer } from '../src/http.mjs';
import { openSandbox } from '../src/sandbox.mjs';
import { scenarios, runScenario, runBenchmark } from '../src/drills.mjs';
import { makeEvidence, verifyEvidence } from '../src/evidence.mjs';

async function fixture(context, onList = () => {}) {
  const ledger = openLedger(':memory:');
  const list = ledger.list;
  ledger.list = () => { onList(); return list(); };
  const sandbox = openSandbox(':memory:');
  const service = createRecovery(ledger, sandbox.providers);
  const server = await createWorkbenchServer({ service, sandbox, scenarios, runScenario, runBenchmark,
    onError(error) { assert.fail(error); } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    sandbox.close();
    ledger.close();
  });
  return 'http://127.0.0.1:' + server.address().port;
}

const post = (address, path, input) => fetch(address + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
});

test('HTTP ownership gate prevents dispatch, records approval, then proves provider effect', async context => {
  const address = await fixture(context);
  const payload = {
    tenant: 'sandbox', kind: 'refund', reference: 'private-ref-107', provider: 'legacy',
    target: 'private-account-14', amountMinor: 65505, scenario: 'legacy_timeout',
  };
  const pending = await (await post(address, '/api/actions', payload)).json();
  const endpoint = '/api/actions/' + pending.id;
  assert.equal(pending.state, 'pending_approval');
  assert.equal((await post(address, endpoint + '/dispatch', { version: pending.version })).status, 409);
  const approved = await (await post(address, endpoint + '/approve', {
    version: pending.version, actor: 'private-operator', reason: 'private approval note',
  })).json();
  const unknown = await (await post(address, endpoint + '/dispatch', { version: approved.version })).json();
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.effects.length, 1);
  assert.equal((await post(address, endpoint + '/dispatch', { version: unknown.version })).status, 409);
  const applied = await (await post(address, endpoint + '/reconcile', { version: unknown.version })).json();
  assert.equal(applied.state, 'applied');
  assert.equal(applied.effects.length, 1);
  assert.ok(applied.events.some(event => event.type === 'reconciled'));
  assert.equal((await post(address, '/api/actions', { ...payload, amountMinor: 25590 })).status, 409);

  const response = await fetch(address + endpoint + '/export?format=json');
  assert.match(response.headers.get('content-disposition'), /action-evidence.json/);
  const evidence = await response.json();
  assert.equal(verifyEvidence(evidence), true);
  assert.equal(evidence.payload.state, 'applied');
  assert.doesNotMatch(JSON.stringify(evidence), /private-|65505/);

  const otlp = await (await fetch(address + endpoint + '/export?format=otlp')).json();
  const spans = otlp.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 2);
  assert.equal(spans[1].parentSpanId, spans[0].spanId);
  assert.equal(spans[0].events.find(event => event.name === 'reconciled').name, 'reconciled');
  assert.doesNotMatch(JSON.stringify(otlp), /private-/);
});

test('loopback interface serves drill results and an offline report', async context => {
  const address = await fixture(context);
  const root = await fetch(address);
  assert.equal(root.status, 200);
  assert.match(root.headers.get('content-security-policy'), /connect-src 'self'/);
  assert.equal((await fetch(address + '/console.mjs')).status, 200);
  const presets = await (await fetch(address + '/api/scenarios')).json();
  assert.equal(presets.items.length, 9);
  const launched = await (await post(address, '/api/scenarios/legacy_timeout/run', {})).json();
  assert.equal(launched.action.state, 'unknown');
  assert.equal(launched.action.effects.length, 1);
  const result = await (await fetch(address + '/api/benchmark')).json();
  assert.deepEqual(result.summary, { total: 9, passed: 9, guardedDuplicates: 0, naiveDuplicates: 4 });
  const report = await fetch(address + '/api/benchmark/export');
  assert.match(report.headers.get('content-disposition'), /Action-Recovery-Fault-Drills.html/);
  assert.match(await report.text(), /9\/9/);
});

test('HTTP rejects cross-origin, invalid input, and uncontrolled fault names', async context => {
  const address = await fixture(context);
  assert.equal((await fetch(address + '/api/actions', {
    method: 'POST', headers: { origin: 'https://outside.example', 'content-type': 'application/json' }, body: '{}',
  })).status, 403);
  assert.equal((await fetch(address + '/api/actions', { method: 'POST', body: '{}' })).status, 415);
  assert.equal((await post(address, '/api/actions', { scenario: 'unlisted' })).status, 422);
});

test('canonical evidence checksum survives key order but rejects message changes', () => {
  const bundle = makeEvidence({
    id: 'internal-4', key: 'operation-4', kind: 'refund', provider: 'legacy', state: 'unknown', version: 3,
    createdAt: '2026-12-14T06:00:00Z', updatedAt: '2026-12-14T06:01:00Z',
  }, []);
  const changed = { ...bundle, payload: { ...bundle.payload, state: 'applied' } };
  const reordered = { ...bundle, payload: Object.fromEntries(Object.entries(bundle.payload).reverse()) };
  assert.equal(verifyEvidence(bundle), true);
  assert.equal(verifyEvidence(changed), false);
  assert.equal(verifyEvidence(reordered), true);
  assert.equal(verifyEvidence({ ...bundle, digest: 'wrong' }), false);
});


test('action collection uses one ledger scan and counts the returned snapshot', async context => {
  let scans = 0;
  const address = await fixture(context, () => scans++);
  await post(address, '/api/scenarios/approval/run', {});
  scans = 0;
  const result = await (await fetch(address + '/api/actions')).json();
  assert.equal(scans, 1);
  assert.equal(result.items.length, 1);
  assert.equal(result.counts.pending_approval, 1);
});

test('matching checksum is insufficient when recovery evidence is missing', () => {
  const digest = 'sha256:' + createHash('sha256').update('{}').digest('hex');
  assert.equal(verifyEvidence({ schema: 'action-recovery-evidence/v1', payload: {}, digest }), false);
});
