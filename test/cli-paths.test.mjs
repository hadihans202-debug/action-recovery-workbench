import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('rehearsal preserves its plan on an output collision', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-paths-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'fixture.json');
  const cli = fileURLToPath(new URL('../workbench.mjs', import.meta.url));
  await copyFile(new URL('../examples/lost-receipt.json', import.meta.url), input);
  const original = await readFile(input, 'utf8');
  const run = promisify(execFile);
  await assert.rejects(run(process.execPath, [cli, 'rehearse', '--file', input, '--out', input]), {
    code: 2, stderr: /Output must use a different file/,
  });
  assert.equal(await readFile(input, 'utf8'), original);
  await run(process.execPath, [cli, 'rehearse', '--file', input, '--out', join(dir, 'report.json')]);
});
