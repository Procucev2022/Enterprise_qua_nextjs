const fs = require('fs');
const path = require('path');
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  // node:sqlite requires Node 22+
}
const describeWithSqlite = DatabaseSync ? describe : describe.skip;
const pool = require('../src/db/pool');
const domainQueries = require('../src/db/domainQueries');
const eventOutboxQueries = require('../src/db/eventOutboxQueries');
const { queryCache } = require('../src/db/queryCache');
const { EVENT_OUTBOX_DEFERRED_STATUS, EVENT_OUTBOX_TYPES } = require('../src/config/constants');

const MIGRATIONS_DIR = path.resolve(__dirname, '../src/db/migrations');
const readMigration = (fileName) => fs.readFileSync(path.join(MIGRATIONS_DIR, fileName), 'utf8');
const BUYER_ACCOUNTS_REBUILD_SQL = readMigration('0047_buyer_accounts_drop_corporate_email_unique.d1.sql');
const EMAIL_LOWER_INDEX_SQL = readMigration('0048_buyer_accounts_corporate_email_lower_index.d1.sql');
const EVENT_OUTBOX_SQL = readMigration('0012_event_outbox.d1.sql');
const ONBOARDING_OUTBOX_SQL = readMigration('0024_buyer_quote_onboarding_outbox.d1.sql');
const NEW_INDEX = 'idx_buyer_accounts_corporate_email_lower';
const NOISE_ACCOUNTS = 300;

function setupDatabase({ withLowerIndex }) {
  const db = new DatabaseSync(':memory:');
  // The pre-0047 table shape, so the 0047 rebuild runs exactly as it does in production.
  db.exec(`
    CREATE TABLE buyer_accounts (
      id TEXT PRIMARY KEY,
      corporate_email TEXT UNIQUE,
      status TEXT,
      is_active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      raw TEXT NOT NULL
    );
    ${BUYER_ACCOUNTS_REBUILD_SQL}
    ${EVENT_OUTBOX_SQL}
    ${ONBOARDING_OUTBOX_SQL}
  `);
  if (withLowerIndex) db.exec(EMAIL_LOWER_INDEX_SQL);

  const insert = db.prepare(
    'INSERT INTO buyer_accounts (id, corporate_email, status, is_active, created_at, updated_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const account = (id, email, isActive, updatedAt, extra = {}) => insert.run(
    id,
    email,
    'active',
    isActive,
    '2026-11-01T00:00:00Z',
    updatedAt,
    JSON.stringify({ id, corporateEmail: email, organizationName: `Org ${id}`, ...extra })
  );
  account('b-older', 'Procurement@Acme.example', 0, '2026-11-02T00:00:00Z');
  account('b-active', 'procurement@acme.example', 1, '2026-11-01T00:00:00Z', {
    onboardingRequired: false,
    profileVerified: true,
    phone: '9876543210',
  });
  for (let i = 0; i < NOISE_ACCOUNTS; i += 1) {
    account(`b-noise-${i}`, `buyer${i}@noise-${i}.example`, 0, '2026-10-01T00:00:00Z');
  }
  db.exec('ANALYZE');
  return db;
}

/** A D1 binding double that executes against node:sqlite and records each statement's query plan. */
function createRecordingBinding(db, plans) {
  const run = (sql, args) => {
    plans.push({ sql, plan: db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail) });
    return { results: db.prepare(sql).all(...args), success: true, meta: {} };
  };
  return {
    prepare(sql) {
      return {
        bind: (...args) => ({ all: async () => run(sql, args) }),
        all: async () => run(sql, []),
      };
    },
  };
}

function buyerAccountSteps(plans) {
  return plans
    .filter((entry) => /buyer_accounts/.test(entry.sql))
    .flatMap((entry) => entry.plan);
}

describeWithSqlite('buyer_accounts lower(corporate_email) expression index (migration 0048)', () => {
  const previousPool = pool.pool;
  const previousEnv = globalThis.__CF_ENV__;
  let db;
  let plans;

  function useDatabase(options) {
    db = setupDatabase(options);
    plans = [];
    pool.pool = null;
    globalThis.__CF_ENV__ = { DB: createRecordingBinding(db, plans) };
  }

  afterEach(() => {
    pool.pool = previousPool;
    globalThis.__CF_ENV__ = previousEnv;
    queryCache.clear();
    if (db) db.close();
    db = null;
  });

  test('without the index, an email lookup scans the whole buyer_accounts table', async () => {
    useDatabase({ withLowerIndex: false });

    const account = await domainQueries.getBuyerAccountByEmailFromDB('PROCUREMENT@acme.example', { fresh: true });

    expect(account.id).toBe('b-active');
    expect(buyerAccountSteps(plans)).toContain('SCAN buyer_accounts');
  });

  test('single, multi-row and snapshot email lookups search the new index instead of scanning', async () => {
    useDatabase({ withLowerIndex: true });

    const single = await domainQueries.getBuyerAccountByEmailFromDB('PROCUREMENT@acme.example', { fresh: true });
    const all = await domainQueries.getBuyerAccountsByEmailFromDB('procurement@ACME.example', { fresh: true });
    const snapshot = await domainQueries.getBuyerAccountSnapshotByEmailFromDB('Procurement@Acme.Example');

    // Case-insensitive matching and the active-first ordering are unchanged by the index.
    expect(single.id).toBe('b-active');
    expect(all.map((row) => row.id)).toEqual(['b-active', 'b-older']);
    expect(snapshot.id).toBe('b-active');

    const steps = buyerAccountSteps(plans);
    const indexedSearch = new RegExp(`^SEARCH buyer_accounts USING (COVERING )?INDEX ${NEW_INDEX}\\b`);
    expect(plans).toHaveLength(3);
    expect(steps.filter((step) => indexedSearch.test(step))).toHaveLength(3);
    expect(steps.some((step) => step.startsWith('SCAN buyer_accounts'))).toBe(false);
  });

  test('the per-minute onboarding outbox release probes buyer_accounts through the index', async () => {
    useDatabase({ withLowerIndex: true });
    db.prepare('INSERT INTO event_outbox (id, event_type, raw, status) VALUES (?, ?, ?, ?)').run(
      'evt-ready',
      EVENT_OUTBOX_TYPES.RFQ_QUOTE_RECEIVED_EMAIL,
      JSON.stringify({ recipientEmail: 'PROCUREMENT@ACME.EXAMPLE' }),
      EVENT_OUTBOX_DEFERRED_STATUS.BUYER_ONBOARDING
    );
    db.prepare('INSERT INTO event_outbox (id, event_type, raw, status) VALUES (?, ?, ?, ?)').run(
      'evt-unknown-buyer',
      EVENT_OUTBOX_TYPES.RFQ_QUOTE_RECEIVED_EMAIL,
      JSON.stringify({ recipientEmail: 'nobody@nowhere.example' }),
      EVENT_OUTBOX_DEFERRED_STATUS.BUYER_ONBOARDING
    );

    const released = await eventOutboxQueries.releaseReadyOnboardingQuoteNotificationsInDB(10);

    expect(released.map((row) => row.id)).toEqual(['evt-ready']);
    const steps = plans.flatMap((entry) => entry.plan);
    // Newer SQLite builds print the semi-join as "SEARCH b EXISTS USING ...", older ones omit EXISTS.
    const indexedProbe = new RegExp(`^SEARCH b\\b.*USING (COVERING )?INDEX ${NEW_INDEX}\\b`);
    expect(steps.some((step) => indexedProbe.test(step))).toBe(true);
    expect(steps.some((step) => /^SCAN b\b/.test(step))).toBe(false);
  });
});
