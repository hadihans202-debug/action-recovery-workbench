import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const id = '95c61611-c587-4f10-af53-0cc9e87bdbef';
const proposal = { tenant: 'demo', reference: 'r-4', kind: 'refund', target: 'order-1', amountMinor: 400, provider: 'keyed' };
const rpc = (method, params, id) => ({ jsonrpc: '2.0', id, method, params });
const call = (name, args, id) => rpc('tools/call', { name, arguments: args }, id);
const handshake = [
  rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, 1),
  rpc('notifications/initialized'),
];

async function run(port, lines, expectedCode = 0) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../mcp.mjs', import.meta.url))], {
    env: { ...process.env, WORKBENCH_PORT: String(port) }, windowsHide: true, timeout: 10000,
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  const closed = once(child, 'close');
  child.stdin.end(lines.map(line => typeof line === 'string' ? line : JSON.stringify(line)).join('\n') + '\n');
  assert.equal((await closed)[0], expectedCode, stderr);
  if (!expectedCode) assert.equal(stderr, '');
  assert.doesNotMatch(stdout + stderr, /hidden-secret/);
  return stdout ? stdout.trimEnd().split('\n').map(line => JSON.parse(line)) : [];
}

async function backend(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

test('stdio negotiates two tools and projects only status fields from the loopback API', async t => {
  const requests = [];
  const status = { id, state: 'pending_approval', version: 1, attemptCount: 0 };
  const port = await backend(t, async (req, res) => {
    let body = '';
    for await (const data of req) body += data;
    requests.push([req.method, req.url, body && JSON.parse(body)]);
    res.end(JSON.stringify({ ...status, key: 'hidden-secret', effects: [] }));
  });
  const replies = await run(port, [
    ...handshake, rpc('ping', {}, 2), rpc('tools/list', {}, 3),
    call('propose_action', proposal, 4), call('get_action_status', { id }, 'five'),
  ]);
  assert.deepEqual(replies.map(r => r.id), [1, 2, 3, 4, 'five']);
  assert.equal(replies[0].result.protocolVersion, '2025-11-25');
  assert.deepEqual(replies[1].result, {});
  assert.deepEqual(replies[2].result.tools.map(tool => tool.name), ['propose_action', 'get_action_status']);
  for (const { result } of replies.slice(3)) {
    assert.deepEqual(result.structuredContent, status);
    assert.deepEqual(JSON.parse(result.content[0].text), status);
  }
  assert.deepEqual(requests, [['POST', '/api/actions', proposal], ['GET', '/api/actions/' + id, '']]);
});

test('malformed messages, unauthorized tools and extra arguments cannot hit HTTP', async t => {
  let count = 0;
  const port = await backend(t, (_, res) => { count++; res.end(); });
  const blocked = [
    ...['approve', 'reject', 'dispatch', 'recover', 'reconcile', 'replay'].map(name => call(name, { id }, name)),
    call('get_action_status', { id: id + '/dispatch' }, 5),
    call('get_action_status', { id, url: 'hidden-secret' }, 6),
    ...[{ scenario: 'legacy_timeout' }, { amountMinor: 0 }, { amountMinor: 1.5 }, { kind: 'notification' },
      { target: 'x'.repeat(321) }, { tenant: '   ' }, { approved: true }, { provider: 'external' },
      { amountMinor: undefined }].map((extra, i) => call('propose_action', { ...proposal, ...extra }, i + 7)),
  ];
  const replies = await run(port, [
    '{', [], rpc('tools/list', {}, 0), ...handshake, rpc('unknown', {}, 2),
    call('propose_action', proposal), ...blocked,
  ]);
  assert.deepEqual(replies.slice(0, 5).map(r => r.error?.code), [-32700, -32600, -32002, undefined, -32601]);
  assert.equal(replies.length, blocked.length + 5);
  assert.ok(replies.slice(5).every(reply => reply.error.code === -32602));
  assert.equal(count, 0);
});

test('HTTP errors remain tool errors, with no backend body or redirect following', async t => {
  let count = 0;
  const port = await backend(t, (_, res) => {
    res.writeHead([404, 409, 307, 500][count++] ?? 500, { location: '/api/actions/' + id + '/dispatch' });
    res.end('hidden-secret');
  });
  const replies = await run(port, [
    ...handshake, call('get_action_status', { id }, 2),
    ...[3, 4, 5].map(n => call('propose_action', proposal, n)),
  ]);
  assert.equal(count, 4);
  for (const [i, code] of [404, 409, 307, 500].entries()) {
    assert.equal(replies[i + 1].result.isError, true);
    assert.match(replies[i + 1].result.content[0].text, new RegExp('HTTP ' + code));
  }
});

test('invalid port fails before initialization without echoing configuration', async () => {
  for (const value of ['3860@hidden-secret', '0', '65536']) assert.deepEqual(await run(value, [], 2), []);
});
