import { createRecovery } from './recovery.mjs';
import { openLedger } from './ledger.mjs';
import { openSandbox } from './sandbox.mjs';
import { scenarios } from './drills.mjs';
import { makeEvidence } from './evidence.mjs';

const operations = ['approve', 'reject', 'dispatch', 'reconcile'];
const states = ['pending_approval', 'ready', 'in_flight', 'unknown', 'retryable',
  'applied', 'rejected', 'failed', 'conflict'];

function validateExpectation(expect, label) {
  const count = value => Number.isSafeInteger(value) && value >= 0;
  if (expect?.blocked === true && Object.keys(expect).length === 1) return;
  if (!states.includes(expect?.state) || !count(expect.attempts) || !count(expect.effects) ||
      Object.keys(expect).some(key => !['state', 'attempts', 'effects'].includes(key))) {
    throw new Error(label + ' must assert state, attempts and effects, or blocked: true');
  }
}

export async function rehearse(plan) {
  if (plan?.schemaVersion !== 1 || typeof plan.name !== 'string' ||
      !plan.name.trim() || plan.name.length > 120 ||
      !Array.isArray(plan.steps) || !plan.steps.length || plan.steps.length > 30) {
    throw new Error('Expected schemaVersion 1, a name of up to 120 characters, and 1–30 steps');
  }
  const scenario = plan.action?.scenario ?? 'success';
  if (scenario !== 'success' && !scenarios.some(item => item.id === scenario)) {
    throw new Error('Unknown simulated provider scenario: ' + scenario);
  }
  for (const [index, step] of plan.steps.entries()) {
    const label = 'Step ' + (index + 1);
    if (!operations.includes(step?.op)) throw new Error(label + ' has an unknown operation');
    if (['approve', 'reject'].includes(step.op) &&
        (typeof step.actor !== 'string' || !step.actor.trim() || step.actor.trim().length > 160 ||
         typeof step.reason !== 'string' || !step.reason.trim() || step.reason.trim().length > 500)) {
      throw new Error(label + ' needs actor (1–160 chars) and reason (1–500 chars)');
    }
    validateExpectation(step.expect, label);
  }
  const ledger = openLedger(':memory:');
  let sandbox;
  try {
    sandbox = openSandbox(':memory:');
    const service = createRecovery(ledger, sandbox.providers);
    let action = service.propose({ ...plan.action, tenant: 'rehearsal', reference: 'plan', scenario });
    const steps = [];
    for (const step of plan.steps) {
      let blocked = false;
      let message;
      try {
        action = await service[step.op](action.id, {
          version: action.version, actor: step.actor, reason: step.reason,
        });
      } catch (error) {
        if (error.status !== 409) throw error;
        blocked = true;
        message = error.message;
        action = service.detail(action.id);
      }
      const actual = { state: action.state, attempts: action.attemptCount, effects: sandbox.effects(action).length };
      const passed = step.expect.blocked === true
        ? blocked
        : !blocked && Object.entries(step.expect).every(([key, value]) => actual[key] === value);
      steps.push({ op: step.op, expected: step.expect, actual, blocked, message, passed });
      if (!passed) break;
    }
    return {
      schemaVersion: 1,
      name: plan.name.trim(),
      passed: steps.length === plan.steps.length && steps.every(step => step.passed),
      steps,
      evidence: makeEvidence(action, sandbox.effects(action)),
    };
  } finally {
    sandbox?.close();
    ledger.close();
  }
}
