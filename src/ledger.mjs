import { DatabaseSync } from 'node:sqlite';

// The current snapshot, attempt history and event stream change in one commit.
// Every mutation runs synchronously. Never await a provider under a DB lock.
export function openLedger(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS actions (
      id TEXT PRIMARY KEY,
      tenant TEXT NOT NULL, kind TEXT NOT NULL, reference TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      UNIQUE (tenant, kind, reference)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS attempts (
      action_id TEXT REFERENCES actions(id), number INTEGER, record TEXT NOT NULL,
      PRIMARY KEY (action_id, number)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS events (
      action_id TEXT REFERENCES actions(id), version INTEGER, record TEXT NOT NULL,
      PRIMARY KEY (action_id, version)
    ) STRICT;
  `);

  function transaction(fn, write = true) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = fn();
      if (result?.then) throw new Error('Ledger transactions must be synchronous');
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  const read = (query, ...args) => {
    const row = db.prepare(query).get(...args);
    return row && JSON.parse(row.snapshot);
  };
  const records = (query, id) => db.prepare(query).all(id).map(row => JSON.parse(row.record));

  return {
    close: () => db.close(),
    transaction,
    get: id => read('SELECT snapshot FROM actions WHERE id = ?', id),
    find: ({ tenant, kind, reference }) => read(
      'SELECT snapshot FROM actions WHERE tenant = ? AND kind = ? AND reference = ?',
      tenant, kind, reference),
    list: () => db.prepare('SELECT snapshot FROM actions ORDER BY rowid DESC')
      .all().map(row => JSON.parse(row.snapshot)),
    attempts: id => records('SELECT record FROM attempts WHERE action_id = ? ORDER BY number', id),
    events: id => records('SELECT record FROM events WHERE action_id = ? ORDER BY version', id),
    save(action, event, attempt) {
      const { id, tenant, kind, reference, version } = action;
      db.prepare(`INSERT INTO actions VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot`)
        .run(id, tenant, kind, reference, JSON.stringify(action));
      if (attempt) {
        db.prepare(`INSERT INTO attempts VALUES (?, ?, ?)
          ON CONFLICT(action_id, number) DO UPDATE SET record = excluded.record`)
          .run(id, attempt.number, JSON.stringify(attempt));
      }
      db.prepare('INSERT INTO events VALUES (?, ?, ?)')
        .run(id, version, JSON.stringify(event));
    },
  };
}
