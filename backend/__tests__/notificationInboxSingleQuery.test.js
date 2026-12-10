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
const { queryCache } = require('../src/db/queryCache');

const NOTIFICATION_INDEX_SQL = fs.readFileSync(
  path.resolve(__dirname, '../src/db/migrations/0040_notifications_and_category_indexes.d1.sql'),
  'utf8'
);

function setupNotificationDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY,
      recipient_type TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      rfq_id TEXT,
      is_read INTEGER NOT NULL DEFAULT 0,
      sequence INTEGER,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      raw TEXT NOT NULL
    );
    CREATE INDEX idx_notifications_recipient ON notifications (recipient_type, recipient_id);
    CREATE INDEX idx_notifications_sequence ON notifications (sequence);
    CREATE TABLE org_division_category (id TEXT PRIMARY KEY, user_id TEXT, organization_id TEXT, is_active INTEGER);
    ${NOTIFICATION_INDEX_SQL}
  `);
  const insert = db.prepare(
    'INSERT INTO notifications (id, recipient_type, recipient_id, kind, is_read, raw) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const add = (id, type, recipientId, isRead) => insert.run(
    id,
    type,
    recipientId,
    'rfq_invite',
    isRead,
    JSON.stringify({ id, recipientType: type, recipientId, kind: 'rfq_invite', read: Boolean(isRead) })
  );
  add('n-1', 'vendor', 'v-1', 1);
  add('n-2', 'vendor', 'v-1', 0);
  add('n-3', 'vendor', 'v-1', 0);
  add('n-other', 'vendor', 'v-2', 0);
  add('n-buyer', 'buyer', 'v-1', 0);
  return db;
}

describeWithSqlite('notification inbox reads its page and unread count in one D1 statement', () => {
  const previousPool = pool.pool;
  const previousEnv = globalThis.__CF_ENV__;
  let db;
  let statements;

  beforeEach(() => {
    db = setupNotificationDb();
    statements = [];
    pool.pool = null;
    globalThis.__CF_ENV__ = {
      DB: {
        prepare(sql) {
          return {
            bind: (...args) => ({
              async all() {
                statements.push({
                  sql,
                  args,
                  plan: db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail),
                });
                return { results: db.prepare(sql).all(...args), success: true, meta: {} };
              },
            }),
          };
        },
      },
    };
  });

  afterEach(() => {
    pool.pool = previousPool;
    globalThis.__CF_ENV__ = previousEnv;
    queryCache.clear();
    db.close();
  });

  test('returns the newest notifications first with the recipient-wide unread count', async () => {
    const inbox = await domainQueries.getNotificationsForRecipientFromDB('vendor', 'v-1', 2);

    expect(inbox.data.map((notification) => notification.id)).toEqual(['n-3', 'n-2']);
    // Counted across the recipient's whole inbox, not only the two rows on this page.
    expect(inbox.unreadCount).toBe(2);
    expect(statements).toHaveLength(1);
    // The repeated $1/$2 placeholders are expanded to one positional value per use.
    expect(statements[0].args).toEqual(['vendor', 'v-1', 'vendor', 'v-1', 2]);
    expect(statements[0].plan.some((step) => /^SCAN notifications\b/.test(step))).toBe(false);
  });

  test('an empty inbox reports zero unread notifications', async () => {
    const inbox = await domainQueries.getNotificationsForRecipientFromDB('buyer', 'b-none', 50);

    expect(inbox).toEqual({ data: [], unreadCount: 0 });
    expect(statements).toHaveLength(1);
  });
});
