#!/usr/bin/env node
import { request } from 'node:http';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const port = process.env.WORKBENCH_PORT ?? '3860';
if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
  process.stderr.write('WORKBENCH_PORT must be a decimal TCP port from 1 to 65535.\n');
  process.exit(2);
}

const info = {
  protocolVersion: '2025-11-25',
  capabilities: { tools: {} },
  serverInfo: { name: 'action-recovery-workbench', version: '1.0.0' },
};
const idPattern = '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
const bounded = maxLength => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' });
const tools = [
  {
    name: 'propose_action',
    description: 'Record a local simulated proposal without dispatch. Reuse the same reference for the same intent. Supply amountMinor only for refunds.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      required: ['tenant', 'kind', 'reference', 'provider', 'target'],
      properties: {
        tenant: bounded(160), reference: bounded(160), target: bounded(320),
        kind: { type: 'string', enum: ['refund', 'crm_update', 'notification'] },
        provider: { type: 'string', enum: ['keyed', 'legacy'] },
        amountMinor: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      },
      if: { properties: { kind: { const: 'refund' } } },
      then: { required: ['amountMinor'] }, else: { not: { required: ['amountMinor'] } },
    },
  },
  {
    name: 'get_action_status',
    description: 'Read the current state of one local proposal using its returned UUID.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: { id: { type: 'string', pattern: idPattern, maxLength: 36 } },
    },
  },
];

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && value.length === 36 && new RegExp(idPattern).test(value);
function validArguments(tool, input) {
  if (!object(input)) return false;
  const { properties, required } = tool.inputSchema;
  if (!required.every(key => Object.hasOwn(input, key))) return false;
  if (tool.name === 'propose_action' && (input.kind === 'refund') !== Object.hasOwn(input, 'amountMinor')) return false;
  return Object.entries(input).every(([key, value]) => {
    if (!Object.hasOwn(properties, key)) return false;
    const field = properties[key];
    if (key === 'id') return validId(value);
    if (field.enum) return field.enum.includes(value);
    if (key === 'amountMinor') return Number.isSafeInteger(value) && value >= 1;
    return typeof value === 'string' && value.length <= field.maxLength && value.trim().length > 0;
  });
}

const toolError = text => ({ isError: true, content: [{ type: 'text', text }] });

// Direct loopback socket only. No proxy agent, redirect following, caller URL,
// arbitrary request headers, or backend error text in the model context.
async function callLocal(name, args) {
  const propose = name === 'propose_action';
  const req = request({
    hostname: '127.0.0.1', port: Number(port), agent: false,
    method: propose ? 'POST' : 'GET',
    path: propose ? '/api/actions' : '/api/actions/' + args.id,
    headers: propose ? { 'content-type': 'application/json' } : {},
    signal: AbortSignal.timeout(5000),
  });
  try {
    const waiting = once(req, 'response');
    req.end(propose ? JSON.stringify(args) : undefined);
    const [response] = await waiting;
    if (response.statusCode !== 200) {
      const reason = { 404: 'Action not found', 409: 'Reference conflict', 422: 'Invalid proposal' };
      return toolError((reason[response.statusCode] ?? 'Workbench request failed') + ' (HTTP ' + response.statusCode + ')');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) return toolError('Workbench response too large');
      chunks.push(chunk);
    }
    const { id, state, version, attemptCount } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!validId(id) || (!propose && id !== args.id) ||
        !['pending_approval', 'ready', 'in_flight', 'unknown', 'retryable', 'applied', 'rejected', 'failed', 'conflict'].includes(state) ||
        !Number.isSafeInteger(version) || version < 1 || !Number.isSafeInteger(attemptCount) || attemptCount < 0) {
      return toolError('Invalid workbench response');
    }
    const structuredContent = { id, state, version, attemptCount };
    return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
  } catch {
    return toolError('Local workbench unavailable or invalid response');
  } finally {
    req.destroy();
  }
}

let phase = 'new';
const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(line) {
  let message;
  try { message = JSON.parse(line); }
  catch { return error(null, -32700, 'Parse error'); }
  if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
      ('id' in message && !Number.isSafeInteger(message.id) && typeof message.id !== 'string')) {
    return error(null, -32600, 'Invalid Request');
  }
  const { id, method, params = {} } = message;
  if (id === undefined) {
    if (phase === 'starting' && method === 'notifications/initialized' && object(params)) phase = 'ready';
    return;
  }
  const ok = result => ({ jsonrpc: '2.0', id, result });
  const invalid = () => error(id, -32602, 'Invalid params');
  if (!object(params)) return invalid();
  if (method === 'ping') return ok({});
  if (method === 'initialize') {
    if (phase !== 'new') return error(id, -32600, 'Already initialized');
    if (typeof params.protocolVersion !== 'string' || !object(params.capabilities) ||
        typeof params.clientInfo?.name !== 'string' || typeof params.clientInfo?.version !== 'string') return invalid();
    phase = 'starting';
    return ok(info);
  }
  if (phase !== 'ready') return error(id, -32002, 'Server not initialized');
  if (method === 'tools/list') return ok({ tools });
  if (method !== 'tools/call') return error(id, -32601, 'Method not found');
  const tool = tools.find(item => item.name === params.name);
  if (!tool || !validArguments(tool, params.arguments)) return invalid();
  return ok(await callLocal(tool.name, params.arguments));
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
for await (const line of input) {
  let reply;
  try { reply = await handle(line); }
  catch { reply = error(null, -32603, 'Internal error'); }
  if (reply && !process.stdout.write(JSON.stringify(reply) + '\n')) await once(process.stdout, 'drain');
}
