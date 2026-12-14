import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

// A provider commits independently of the caller's ledger. The recovery engine
// only sees send/lookup responses. effects() is the simulator's ground truth.
export function openSandbox(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS effects (
      receipt TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      provider TEXT NOT NULL,
      kind TEXT NOT NULL,
      target TEXT NOT NULL,
      amountMinor INTEGER,
      attempt INTEGER NOT NULL,
      createdAt TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS once_per_key ON effects(key) WHERE provider = 'keyed';
    CREATE INDEX IF NOT EXISTS by_action ON effects(key, provider);
  `);

  const record = db.prepare(`
    INSERT INTO effects VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) WHERE provider = 'keyed' DO NOTHING
  `);
  const byKey = db.prepare('SELECT * FROM effects WHERE key = ? AND provider = ? ORDER BY rowid');
  const all = db.prepare('SELECT * FROM effects ORDER BY rowid');
  const effects = action => action ? byKey.all(action.key, action.provider) : all.all();

  function matches(row, action) {
    return row.kind === action.kind && row.target === action.target &&
      row.amountMinor === (action.amountMinor ?? null);
  }

  function adapter(provider) {
    return {
      idempotent: provider === 'keyed',
      async send(action, attempt) {
        const first = attempt === 1;
        const fault = action.scenario;
        const timeout = { outcome: 'unknown', reason: 'Timed out waiting for acknowledgement.' };
        if (fault === 'rejected') {
          return { outcome: 'rejected', reason: 'The destination account is closed.' };
        }
        if (first && fault === 'transient') {
          return { outcome: 'not_applied', reason: 'Rate limit reached before processing.' };
        }
        if (first && fault === 'absent') return timeout;

        const receipt = 'sim-' + randomUUID();
        const target = first && fault === 'conflict' ? 'other-' + action.target : action.target;
        const result = record.run(receipt, action.key, provider, action.kind, target,
          action.amountMinor ?? null, attempt, new Date().toISOString());
        if (!result.changes) {
          const [existing] = byKey.all(action.key, provider);
          return matches(existing, action)
            ? { outcome: 'applied', receipt: existing.receipt }
            : { outcome: 'rejected', reason: 'Key already used with different parameters.' };
        }
        if (first && ['legacy_timeout', 'keyed_timeout', 'stale', 'unavailable', 'conflict'].includes(fault)) {
          return timeout;
        }
        return { outcome: 'applied', receipt };
      },

      async lookup(action) {
        if (action.scenario === 'unavailable') {
          return { outcome: 'unavailable', reason: 'Provider receipt service offline.' };
        }
        if (action.scenario === 'stale') {
          return { outcome: 'absent', authoritative: false, reason: 'Replica is behind the write log.' };
        }
        const rows = byKey.all(action.key, provider);
        if (!rows.length) return { outcome: 'absent', authoritative: true, reason: 'No settled or pending write.' };
        if (rows.length > 1) return { outcome: 'conflict', reason: 'Multiple receipts match this key.' };
        if (!matches(rows[0], action)) return { outcome: 'conflict', reason: 'Receipt parameters differ from intent.' };
        return { outcome: 'present', authoritative: true, receipt: rows[0].receipt };
      },
    };
  }

  return {
    providers: { keyed: adapter('keyed'), legacy: adapter('legacy') },
    effects,
    close: () => db.close(),
  };
}
