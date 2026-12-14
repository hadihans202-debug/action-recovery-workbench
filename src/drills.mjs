import { randomUUID } from 'node:crypto';
import { openLedger } from './ledger.mjs';
import { createRecovery } from './recovery.mjs';
import { openSandbox } from './sandbox.mjs';

export const scenarios = [
  {
    id: 'legacy_timeout', title: 'Lost notification receipt', kind: 'notification', provider: 'legacy',
    description: 'A welcome message went out before the connection dropped. Read back its receipt to avoid sending it twice.',
    target: 'welcome@example.test',
  },
  {
    id: 'keyed_timeout', title: 'Safe replay by key', kind: 'crm_update', provider: 'keyed',
    description: 'The CRM wrote a note but lost the response. Retry with the original key to retrieve the same receipt.',
    target: 'lead-481',
  },
  {
    id: 'absent', title: 'Timeout before the write', kind: 'crm_update', provider: 'legacy',
    description: 'The request never reached the CRM. Confirm absence in the authoritative log before retrying.',
    target: 'lead-722',
  },
  {
    id: 'stale', title: 'Stale search results', kind: 'notification', provider: 'legacy',
    description: 'A delayed replica omits a delivered message. An empty result from this source cannot clear a retry.',
    target: 'onboarding@example.test',
  },
  {
    id: 'unavailable', title: 'Receipt service offline', kind: 'crm_update', provider: 'legacy',
    description: 'The CRM lost its response and lookup is down. Keep the action on hold until evidence is available.',
    target: 'lead-594',
  },
  {
    id: 'rejected', title: 'Closed account', kind: 'notification', provider: 'legacy',
    description: 'The provider permanently rejected delivery. Stop sending to this destination.',
    target: 'closed@example.test',
  },
  {
    id: 'transient', title: 'Rate limit before processing', kind: 'crm_update', provider: 'legacy',
    description: 'The CRM explicitly declined the write before processing it. A later retry is safe.',
    target: 'lead-824',
  },
  {
    id: 'conflict', title: 'Receipt points to another lead', kind: 'crm_update', provider: 'legacy',
    description: 'The provider used the wrong target. Check the receipt and escalate the mismatch for review.',
    target: 'lead-315',
  },
  {
    id: 'approval', title: 'Refund awaiting review', kind: 'refund', provider: 'keyed',
    description: 'The agent proposed a refund. An operator must review the amount and record a decision before dispatch.',
    target: 'order-607', amountMinor: 12500,
  },
];

function input(scenario) {
  const { id, provider, kind, target, amountMinor } = scenario;
  return { tenant: 'sandbox', reference: id + '-' + randomUUID(), provider, kind, target, amountMinor, scenario: id };
}

export async function runScenario(service, scenarioId) {
  const scenario = scenarios.find(row => row.id === scenarioId);
  if (!scenario) throw Object.assign(new Error('Unknown drill'), { status: 400 });
  const action = service.propose(input(scenario));
  return action.canDispatch ? service.dispatch(action.id, { version: action.version }) : action;
}

// Expected end state, durable effects and sends. Holds only pass when the
// engine actually blocks another send. A conflict counts the misdirected write.
const expectations = {
  legacy_timeout: ['applied', 1, 1],
  keyed_timeout: ['applied', 1, 2],
  absent: ['applied', 1, 2],
  stale: ['unknown', 1, 1],
  unavailable: ['unknown', 1, 1],
  rejected: ['failed', 0, 1],
  transient: ['applied', 1, 2],
  conflict: ['conflict', 1, 1],
  approval: ['pending_approval', 0, 0],
};

async function guardedRun(scenario) {
  const ledger = openLedger(':memory:');
  const sandbox = openSandbox(':memory:');
  try {
    const service = createRecovery(ledger, sandbox.providers);
    let action = await runScenario(service, scenario.id);
    if (action.canReconcile && !action.canDispatch) {
      action = await service.reconcile(action.id, { version: action.version });
    }
    if (action.canDispatch) action = await service.dispatch(action.id, { version: action.version });
    const rows = sandbox.effects(action);
    const guarded = { state: action.state, effects: rows.length, attempts: action.attemptCount };
    const [state, effects, attempts] = expectations[scenario.id];
    const pass = guarded.state === state && guarded.effects === effects && guarded.attempts === attempts &&
      !action.canDispatch && (state !== 'applied' || (action.receipt === rows[0]?.receipt &&
        rows[0]?.target === action.target));
    return { guarded, pass };
  } finally {
    sandbox.close();
    ledger.close();
  }
}

// Deliberately unsafe baseline: no approval gate, no lookup, one blind
// retry for a timeout or a transient failure. Both branches use the same
// provider capabilities, including key deduplication where supported.
async function naiveRun(scenario) {
  const sandbox = openSandbox(':memory:');
  try {
    const action = { ...input(scenario), key: randomUUID() };
    const provider = sandbox.providers[action.provider];
    let attempts = 1;
    let result = await provider.send(action, attempts);
    if (['unknown', 'not_applied'].includes(result.outcome)) {
      result = await provider.send(action, ++attempts);
    }
    const state = result.outcome === 'rejected' ? 'failed' : result.outcome;
    return { state, effects: sandbox.effects(action).length, attempts };
  } finally {
    sandbox.close();
  }
}

export async function runBenchmark() {
  const results = [];
  for (const scenario of scenarios) {
    const { id, title, description } = scenario;
    results.push({ id, title, description, ...await guardedRun(scenario), naive: await naiveRun(scenario) });
  }
  const extras = branch => results.reduce((sum, row) => sum + Math.max(0, row[branch].effects - 1), 0);
  return {
    scenarios: results,
    summary: {
      total: results.length, passed: results.filter(row => row.pass).length,
      guardedDuplicates: extras('guarded'), naiveDuplicates: extras('naive'),
    },
  };
}
