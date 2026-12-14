import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { rehearse } from '../src/rehearsal.mjs';
import { verifyEvidence } from '../src/evidence.mjs';

const fixture = async () => JSON.parse(await readFile(new URL('../examples/lost-receipt.json', import.meta.url)));

test('lost receipt rehearsal verifies hold, original write and evidence', async () => {
  const plan = await fixture();
  const result = await rehearse(plan);
  assert.equal(result.passed, true);
  assert.equal(result.steps[1].blocked, true);
  assert.deepEqual(result.steps[2].actual, {state: 'applied', attempts: 1, effects: 1});
  assert.equal(verifyEvidence(result.evidence), true);
  const repeated = await rehearse(plan);
  assert.deepEqual(repeated.steps, result.steps);
});

test('a mismatch stops execution and invalid expectations are rejected', async () => {
  const plan = await fixture();
  plan.steps[0].expect.effects = 0;
  const result = await rehearse(plan);
  assert.equal(result.passed, false);
  assert.equal(result.steps.length, 1);
  plan.steps[2].expect = { blocked: true, state: 'unknown' };
  await assert.rejects(rehearse(plan), /Step 3 must assert/);
});
