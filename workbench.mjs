#!/usr/bin/env node
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openLedger } from './src/ledger.mjs';
import { createRecovery } from './src/recovery.mjs';
import { openSandbox } from './src/sandbox.mjs';
import { scenarios, runBenchmark, runScenario } from './src/drills.mjs';
import { benchmarkHtml, evidenceMarkdown, evidenceOtlp, makeEvidence, verifyEvidence } from './src/evidence.mjs';
import { checkOutputPaths } from './src/paths.mjs';
import { rehearse } from './src/rehearsal.mjs';
import { createWorkbenchServer } from './src/http.mjs';

const usage = `Action Recovery Workbench

  node workbench.mjs serve [--port 3860] [--data DIR] [--seed] [--memory]
  node workbench.mjs benchmark [--format json|html] [--out FILE]
  node workbench.mjs rehearse --file FILE [--out FILE]
  node workbench.mjs verify EVIDENCE_JSON
  node workbench.mjs export ACTION_ID [--data DIR] [--format json|markdown|otlp] [--out FILE]
`;

function json(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

async function output(value, filename) {
  if (filename) await writeFile(filename, value);
  else process.stdout.write(value);
}

async function withDatabases(data, task, memory = false) {
  const directory = resolve(data ?? './data');
  if (!memory) await mkdir(directory, { recursive: true });
  const ledger = openLedger(memory ? ':memory:' : join(directory, 'ledger.sqlite'));
  let sandbox;
  try {
    sandbox = openSandbox(memory ? ':memory:' : join(directory, 'provider.sqlite'));
    await task(createRecovery(ledger, sandbox.providers), sandbox);
  } finally {
    sandbox?.close();
    ledger.close();
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean' }, seed: { type: 'boolean' }, memory: { type: 'boolean' },
      port: { type: 'string' }, data: { type: 'string' }, format: { type: 'string' }, out: { type: 'string' }, file: { type: 'string' },
    },
  });
  const [command, argument, extra] = positionals;
  if (values.help || command === 'help' || !command) {
    console.log(usage);
    return;
  }
  if (extra || (!['verify', 'export'].includes(command) && argument)) throw new Error('Unexpected argument. Use --help.');

  if (command === 'benchmark') {
    const format = values.format ?? 'json';
    if (!['json', 'html'].includes(format)) throw new Error('Choose json or html');
    const result = await runBenchmark();
    await output(format === 'html' ? benchmarkHtml(result) : json(result), values.out);
    if (result.summary.passed !== result.summary.total) process.exitCode = 1;
    return;
  }

  if (command === 'rehearse') {
    if (!values.file) throw new Error('Pass a rehearsal plan via --file');
    await checkOutputPaths([values.file], [values.out]);
    const plan = JSON.parse((await readFile(values.file, 'utf8')).replace(/^\uFEFF/, ''));
    const result = await rehearse(plan);
    await output(json(result), values.out);
    if (!result.passed) process.exitCode = 1;
    return;
  }

  if (command === 'verify') {
    if (!argument) throw new Error('Pass an evidence JSON filename');
    const bundle = JSON.parse(await readFile(argument, 'utf8'));
    const good = verifyEvidence(bundle);
    console.log(good ? 'Evidence checksum verified.' : 'Invalid evidence checksum or bundle schema.');
    if (!good) process.exitCode = 1;
    return;
  }

  if (command === 'export') {
    if (!argument) throw new Error('Pass an action ID');
    const format = values.format ?? 'json';
    if (!['json', 'markdown', 'otlp'].includes(format)) throw new Error('Choose json, markdown, or otlp');
    const directory = resolve(values.data ?? './data');
    const databases = ['ledger.sqlite', 'provider.sqlite'].flatMap(file =>
      ['', '-wal', '-shm', '-journal'].map(suffix => join(directory, file + suffix)));
    await withDatabases(directory, async (service, sandbox) => {
      await checkOutputPaths(databases, [values.out]);
      const action = service.detail(argument);
      const evidence = makeEvidence(action, sandbox.effects(action));
      const rendered = format === 'markdown' ? evidenceMarkdown(evidence)
        : json(format === 'otlp' ? evidenceOtlp(evidence) : evidence);
      await output(rendered, values.out);
    });
    return;
  }

  if (command !== 'serve') throw new Error('Unknown command. Use --help.');
  const port = Number(values.port ?? 3860);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Use a valid TCP port');
  await withDatabases(values.data, async (service, sandbox) => {
    if (values.seed && !service.list().length) {
      for (const id of ['legacy_timeout', 'unavailable', 'approval', 'transient']) {
        if (scenarios.some(scenario => scenario.id === id)) await runScenario(service, id);
      }
    }
    const server = await createWorkbenchServer({ service, sandbox, scenarios, runScenario, runBenchmark });
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    const close = () => server.close();
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    console.log('Action Recovery Workbench · http://127.0.0.1:' + server.address().port);
    try {
      await once(server, 'close');
    } finally {
      process.off('SIGINT', close);
      process.off('SIGTERM', close);
    }
  }, values.memory);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 2;
});
