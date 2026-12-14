import { createHash, randomUUID } from 'node:crypto';

const MAX_ATTEMPTS = 3;
const LEASE_MS = 30_000;
const STATES = ['pending_approval', 'ready', 'in_flight', 'unknown', 'retryable',
  'applied', 'rejected', 'failed', 'conflict'];

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function required(value, field, limit = 160) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit) {
    fail(400, `${field} must contain 1 to ${limit} characters`);
  }
  return value.trim();
}

function normalize(input) {
  const { tenant, kind, reference, provider, target, amountMinor = null, scenario = 'success' } = input ?? {};
  if (!['refund', 'crm_update', 'notification'].includes(kind)) fail(400, 'Invalid action kind');
  if (!['keyed', 'legacy'].includes(provider)) fail(400, 'Invalid provider');
  if (kind === 'refund' || amountMinor !== null) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor < 1) fail(400, 'Expected positive integer amountMinor');
  }
  if (typeof scenario !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(scenario)) fail(400, 'Invalid scenario');
  const request = {
    tenant: required(tenant, 'tenant'), kind, reference: required(reference, 'reference'),
    provider, target: required(target, 'target', 320), amountMinor,
  };
  const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex');
  return { ...request, scenario, fingerprint };
}

// A broken adapter or unreadable response is never evidence of non-delivery.
async function invoke(call, outcomes, fallback) {
  try {
    const value = await call();
    if (!outcomes.includes(value?.outcome)) throw new Error('Invalid provider response');
    if (['applied', 'present'].includes(value.outcome) &&
        (typeof value.receipt !== 'string' || !value.receipt.trim())) {
      throw new Error('Provider did not supply a valid receipt');
    }
    return {
      outcome: value.outcome, reason: value.reason ?? null, receipt: value.receipt ?? null,
      authoritative: value.authoritative,
    };
  } catch (error) {
    return { outcome: fallback, reason: String(error?.message ?? error), receipt: null };
  }
}

export function createRecovery(ledger, providers, { now = Date.now } = {}) {
  const clock = () => new Date(now()).toISOString();
  const get = id => ledger.get(id) ?? fail(404, 'Action not found');

  function summary(action) {
    const { state, attemptCount, maxAttempts, provider, leaseUntil } = action;
    const idempotent = providers[provider]?.idempotent === true;
    return {
      ...action, idempotent,
      canDispatch: attemptCount < maxAttempts &&
        (state === 'ready' || state === 'retryable' || (state === 'unknown' && idempotent)),
      canReconcile: state === 'unknown',
      canRecover: state === 'in_flight' && clock() >= leaseUntil,
    };
  }
  const full = action => ({
    ...summary(action), attempts: ledger.attempts(action.id), events: ledger.events(action.id),
  });
  const detail = id => ledger.transaction(() => full(get(id)), false);
  const list = () => ledger.list().map(summary);
  function counts(items = ledger.list()) {
    const values = Object.fromEntries(STATES.map(state => [state, 0]));
    for (const action of items) values[action.state]++;
    return values;
  }

  function record(action, type, details, time, attempt) {
    action.updatedAt = time;
    action.version++;
    ledger.save(action, { version: action.version, type, details, time }, attempt);
    return full(action);
  }

  function propose(input) {
    const request = normalize(input);
    return ledger.transaction(() => {
      const existing = ledger.find(request);
      if (existing) {
        if (existing.fingerprint !== request.fingerprint) fail(409, 'Reference belongs to a different request');
        return full(existing);
      }
      const time = clock();
      const state = request.kind === 'refund' ? 'pending_approval' : 'ready';
      return record({
        ...request, id: randomUUID(), key: randomUUID(), createdAt: time, state, version: 0,
        attemptCount: 0, maxAttempts: MAX_ATTEMPTS, approval: null, reason: null,
        receipt: null, leaseUntil: null,
      }, 'proposed', { state, fingerprint: request.fingerprint }, time);
    });
  }

  function check(id, version) {
    if (!Number.isSafeInteger(version) || version < 1) fail(400, 'A positive version is required');
    const action = get(id);
    if (version !== action.version) fail(409, 'Stale version. Reload the action');
    return action;
  }

  function decide(id, options, decision) {
    return ledger.transaction(() => {
      const action = check(id, options?.version);
      if (action.state !== 'pending_approval') fail(409, 'Action is not awaiting approval');
      const time = clock();
      const actor = required(options.actor, 'actor');
      const reason = required(options.reason, 'reason', 500);
      action.approval = { decision, actor, reason, time };
      action.state = decision === 'approved' ? 'ready' : 'rejected';
      if (decision === 'rejected') action.reason = reason;
      return record(action, decision, { actor, reason }, time);
    });
  }

  function finish(action, result, type, previouslyUnknown = false) {
    const time = clock();
    const { outcome, reason, receipt } = result;
    const attempt = ledger.attempts(action.id).at(-1);
    Object.assign(attempt, { outcome, reason, receipt, finishedAt: time });
    action.leaseUntil = null;
    action.reason = reason;
    if (outcome === 'applied') {
      action.state = 'applied';
      action.receipt = receipt;
    } else if (outcome === 'unknown' || previouslyUnknown) {
      // A failed replay cannot rule out success of an earlier timed-out send.
      action.state = 'unknown';
      if (outcome !== 'unknown') action.reason = 'An earlier attempt remains unverified';
    } else {
      action.state = outcome === 'not_applied' && action.attemptCount < action.maxAttempts
        ? 'retryable' : 'failed';
    }
    return record(action, type, { number: attempt.number, outcome, receipt, reason, state: action.state }, time, attempt);
  }

  async function dispatch(id, options) {
    const { claim, previouslyUnknown } = ledger.transaction(() => {
      const action = check(id, options?.version);
      if (!summary(action).canDispatch) fail(409, 'Dispatch is unsafe or attempt budget exhausted');
      const previouslyUnknown = action.state === 'unknown';
      const time = clock();
      const number = ++action.attemptCount;
      action.state = 'in_flight';
      action.leaseUntil = new Date(Date.parse(time) + LEASE_MS).toISOString();
      action.reason = null;
      const attempt = { number, time, outcome: 'in_flight', receipt: null, reason: null, finishedAt: null };
      const claim = record(action, 'dispatch_started', { number, leaseUntil: action.leaseUntil }, time, attempt);
      return { claim, previouslyUnknown };
    });
    const { version, attemptCount } = claim;
    const result = await invoke(() => providers[claim.provider].send(claim, attemptCount),
      ['applied', 'unknown', 'not_applied', 'rejected'], 'unknown');
    // The version check fences local callbacks only. A lease cannot cancel a remote send.
    return ledger.transaction(() => finish(check(id, version), result, 'dispatch_finished', previouslyUnknown));
  }

  function recover(id, options) {
    return ledger.transaction(() => {
      const action = check(id, options?.version);
      if (!summary(action).canRecover) fail(409, 'No expired dispatch lease');
      return finish(action, { outcome: 'unknown', reason: 'Dispatch lease expired', receipt: null }, 'recovered');
    });
  }

  async function reconcile(id, options) {
    const before = check(id, options?.version);
    if (!summary(before).canReconcile) fail(409, 'Only unknown actions can be reconciled');
    const { version } = before;
    const result = await invoke(() => providers[before.provider].lookup(before),
      ['present', 'absent', 'unavailable', 'conflict'], 'unavailable');
    return ledger.transaction(() => {
      const action = check(id, version);
      const { outcome, authoritative, reason, receipt } = result;
      action.reason = reason;
      if (outcome === 'present' && authoritative === true) {
        action.state = 'applied';
        action.receipt = receipt;
      } else if (outcome === 'absent' && authoritative === true) {
        // The adapter must rule out both committed effects and pending requests
        // that could still commit, even if the worker lost its local lease.
        action.state = action.attemptCount < action.maxAttempts ? 'retryable' : 'failed';
      } else if (outcome === 'conflict') {
        action.state = 'conflict';
      } else {
        action.reason ??= 'Provider could not verify the write';
      }
      return record(action, 'reconciled', { ...result, state: action.state }, clock());
    });
  }

  return {
    propose, detail, list, counts, dispatch, reconcile, recover,
    approve: (id, options) => decide(id, options, 'approved'),
    reject: (id, options) => decide(id, options, 'rejected'),
  };
}
