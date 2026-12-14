import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { benchmarkHtml, evidenceMarkdown, evidenceOtlp, makeEvidence } from './evidence.mjs';

const publicFiles = new Map([
  ['/', { name: 'index.html', type: 'text/html' }],
  ['/console.css', { name: 'console.css', type: 'text/css' }],
  ['/console.mjs', { name: 'console.mjs', type: 'text/javascript' }],
]);
const headers = {
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

function send(response, status, body, type = 'application/json', extra = {}) {
  response.writeHead(status, { ...headers, 'content-type': type + '; charset=utf-8', ...extra });
  response.end(type === 'application/json' ? JSON.stringify(body) + '\n' : body);
}

function exportFile(response, output, type, name) {
  return send(response, 200, output, type, { 'content-disposition': 'attachment; filename="' + name + '"' });
}

function requestError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function readJson(request) {
  const limit = 16 * 1024;
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw requestError(415, 'Use application/json');
  }
  if (Number(request.headers['content-length']) > limit) throw requestError(413, 'Request body is too large');
  let total = 0;
  const buffers = [];
  for await (const buffer of request.iterator({ destroyOnReturn: false })) {
    total += buffer.length;
    if (total > limit) throw requestError(413, 'Request body is too large');
    buffers.push(buffer);
  }
  try {
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers)));
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw requestError(422, 'Provide a JSON object');
    }
    return input;
  } catch (error) {
    if (error.status) throw error;
    throw requestError(422, 'Invalid UTF-8 JSON body');
  }
}

function localUrl(request) {
  const host = request.headers.host;
  if (!/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(host ?? '') ||
      !/^\/(?!\/)/.test(request.url ?? '')) throw requestError(403, 'Use the local workbench address');
  const origin = 'http://' + host;
  if (request.headers.origin && request.headers.origin !== origin) {
    throw requestError(403, 'Cross-origin requests are disabled');
  }
  try {
    const url = new URL(request.url, origin);
    if (url.origin !== new URL(origin).origin) throw new Error('Origin mismatch');
    return url;
  } catch {
    throw requestError(400, 'Invalid local request URL');
  }
}

export async function createWorkbenchServer({ service, sandbox, scenarios, runScenario, runBenchmark, onError = console.error }) {
  const assets = new Map(await Promise.all([...publicFiles].map(async ([path, asset]) => [
    path, { ...asset, body: await readFile(new URL('../public/' + asset.name, import.meta.url)) },
  ])));
  const details = action => ({ ...action, effects: sandbox.effects(action) });
  const scenarioIds = new Set(scenarios.map(item => item.id));
  let benchmark;
  function loadBenchmark() {
    benchmark ??= Promise.resolve().then(runBenchmark).catch(error => {
      benchmark = undefined;
      throw error;
    });
    return benchmark;
  }

  return createServer({ requestTimeout: 20000, headersTimeout: 10000 }, async (request, response) => {
    try {
      const url = localUrl(request);
      const path = url.pathname;

      if (request.method === 'GET') {
        const asset = assets.get(path);
        if (asset) return send(response, 200, asset.body, asset.type);
        if (path === '/api/actions') {
          const items = service.list();
          return send(response, 200, { items, counts: service.counts(items) });
        }
        if (path === '/api/scenarios') return send(response, 200, { items: scenarios });
        if (path === '/api/benchmark') return send(response, 200, await loadBenchmark());
        if (path === '/api/benchmark/export') {
          return exportFile(response, benchmarkHtml(await loadBenchmark()), 'text/html', 'Action-Recovery-Fault-Drills.html');
        }
        const actionPath = /^\/api\/actions\/([A-Za-z0-9-]{1,80})(\/export)?$/.exec(path);
        if (actionPath) {
          const action = service.detail(actionPath[1]);
          if (!actionPath[2]) return send(response, 200, details(action));
          const evidence = makeEvidence(action, sandbox.effects(action));
          const format = url.searchParams.get('format') ?? 'markdown';
          if (format === 'json') return exportFile(response, evidence, 'application/json', 'action-evidence.json');
          if (format === 'otlp') return exportFile(response, evidenceOtlp(evidence), 'application/json', 'action-trace.otlp.json');
          if (format === 'markdown') {
            return exportFile(response, evidenceMarkdown(evidence), 'text/markdown', 'action-evidence.md');
          }
          throw requestError(422, 'Choose markdown, json, or otlp');
        }
      }

      if (request.method === 'POST') {
        if (path === '/api/actions') {
          const input = await readJson(request);
          if (input.scenario && input.scenario !== 'success' && !scenarioIds.has(input.scenario)) {
            throw requestError(422, 'Choose a listed fault drill');
          }
          return send(response, 200, details(await service.propose(input)));
        }
        const scenarioPath = /^\/api\/scenarios\/([a-z0-9_-]+)\/run$/.exec(path);
        if (scenarioPath && scenarioIds.has(scenarioPath[1])) {
          await readJson(request);
          const action = await runScenario(service, scenarioPath[1]);
          return send(response, 200, { action: details(action), scenario: scenarioPath[1] });
        }
        const commandPath = /^\/api\/actions\/([A-Za-z0-9-]{1,80})\/(approve|reject|dispatch|reconcile|recover)$/.exec(path);
        if (commandPath) {
          const input = await readJson(request);
          const action = await service[commandPath[2]](commandPath[1], input);
          return send(response, 200, details(action));
        }
      }
      throw requestError(404, 'Endpoint not found');
    } catch (error) {
      if (response.destroyed) return;
      if (error.status >= 400 && error.status < 500) {
        if (error.status === 413) response.setHeader('connection', 'close');
        return send(response, error.status, { error: error.message });
      }
      onError(error);
      return send(response, 500, { error: 'The workbench could not complete the request' });
    }
  });
}
