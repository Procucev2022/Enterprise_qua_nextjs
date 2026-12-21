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
const vendorUploadHistoryQueries = require('../src/db/vendorUploadHistoryQueries');
const { queryCache } = require('../src/db/queryCache');

const MIGRATIONS_DIR = path.resolve(__dirname, '../src/db/migrations');
const readMigration = (fileName) => fs.readFileSync(path.join(MIGRATIONS_DIR, fileName), 'utf8');
const UPLOAD_HISTORY_SQL = readMigration('0041_user_preferences_and_upload_history.d1.sql');
const RECORD_EMAILS_SQL = readMigration('0050_vendor_upload_history_record_emails.d1.sql');

describeWithSqlite('vendor upload history record emails (migration 0050)', () => {
  const previousPool = pool.pool;
  const previousEnv = globalThis.__CF_ENV__;
  let db;
  let statements;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec(UPLOAD_HISTORY_SQL);
    statements = [];
    pool.pool = null;
    globalThis.__CF_ENV__ = {
      DB: {
        prepare(sql) {
          const run = (args) => {
            statements.push({ sql, plan: db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail) });
            return { results: db.prepare(sql).all(...args), success: true, meta: {} };
          };
          return { bind: (...args) => ({ all: async () => run(args) }), all: async () => run([]) };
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

  function insertLegacyBatch(id, ownerKey, createdAt, records) {
    db.prepare(`INSERT INTO vendor_upload_history (id, owner_key, buyer_id, role, file_name, records_json, created_at)
      VALUES (?, ?, ?, 'buyer', ?, ?, ?)`).run(id, ownerKey, `buyer-${ownerKey}`, `${id}.xlsx`, records, createdAt);
  }

  test('backfills existing batches with their distinct, lower-cased record emails', () => {
    insertLegacyBatch('up-1', 'org-a', '2026-11-01 10:00:00', JSON.stringify([
      { email: ' One@Supplier.com ' }, { email: 'one@supplier.com' }, { email: '' }, { name: 'no email' }, 'text', { email: 7 },
    ]));
    insertLegacyBatch('up-2', 'org-b', '2026-11-01 11:00:00', '{not json');
    insertLegacyBatch('up-3', 'org-c', '2026-11-01 12:00:00', null);

    db.exec(RECORD_EMAILS_SQL);

    const emails = Object.fromEntries(
      db.prepare('SELECT id, record_emails FROM vendor_upload_history').all().map((row) => [row.id, JSON.parse(row.record_emails)])
    );
    expect(emails).toEqual({ 'up-1': ['one@supplier.com'], 'up-2': [], 'up-3': [] });
  });

  test('new batches store their emails, and the bootstrap read uses the created_at index without loading records', async () => {
    db.exec(RECORD_EMAILS_SQL);
    insertLegacyBatch('up-legacy', 'org-old', '2026-11-01 09:00:00', JSON.stringify([{ email: 'Old@Supplier.com' }]));
    db.prepare('UPDATE vendor_upload_history SET record_emails = NULL WHERE id = ?').run('up-legacy');

    await vendorUploadHistoryQueries.upsertUploadHistory({
      id: 'up-new',
      ownerKey: 'ORG-NEW',
      buyerId: 'Buyer-New',
      fileName: 'new.xlsx',
      records: [{ email: 'New@Supplier.com', name: 'New Supplier' }, { email: 'new@supplier.com' }],
    });
    expect(JSON.parse(db.prepare("SELECT record_emails FROM vendor_upload_history WHERE id = 'up-new'").get().record_emails))
      .toEqual(['new@supplier.com']);

    statements.length = 0;
    const entries = await vendorUploadHistoryQueries.listRecentUploadRecordEmails(200);

    expect(entries).toEqual([
      { ownerKey: 'org-new', buyerId: 'buyer-new', role: 'buyer', emails: ['new@supplier.com'] },
      { ownerKey: 'org-old', buyerId: 'buyer-org-old', role: 'buyer', emails: ['old@supplier.com'] },
    ]);
    expect(statements).toHaveLength(1);
    expect(statements[0].plan.some((step) => step.includes('idx_vendor_upload_history_created_at'))).toBe(true);
    expect(statements[0].plan.some((step) => step.includes('TEMP B-TREE'))).toBe(false);
  });

  test("a buyer's own history is looked up through the lower() indexes instead of a scan", async () => {
    db.exec(RECORD_EMAILS_SQL);
    insertLegacyBatch('up-own', 'org-own', '2026-11-01 09:00:00', '[]');

    const history = await vendorUploadHistoryQueries.listUploadHistory({ ownerKeys: ['ORG-OWN'], buyerIds: ['buyer-org-own'] });

    expect(history.map((entry) => entry.id)).toEqual(['up-own']);
    const plan = statements[statements.length - 1].plan;
    expect(plan).toContain('MULTI-INDEX OR');
    expect(plan.some((step) => step.includes('idx_vendor_upload_history_owner_lower'))).toBe(true);
    expect(plan.some((step) => step.includes('idx_vendor_upload_history_buyer_lower'))).toBe(true);
  });

  test('before migration 0050 batches still save and the read falls back to the records', async () => {
    await vendorUploadHistoryQueries.upsertUploadHistory({
      id: 'up-pre-0050',
      ownerKey: 'org-pre',
      fileName: 'pre.xlsx',
      records: [{ email: 'Pre@Supplier.com' }],
    });

    const entries = await vendorUploadHistoryQueries.listRecentUploadRecordEmails(10);

    expect(entries).toEqual([{ ownerKey: 'org-pre', buyerId: '', role: 'buyer', emails: ['pre@supplier.com'] }]);
  });

  test('supplements upload history from vendor_ingestion_sessions and vendor_master_records using indexes', async () => {
    db.exec(RECORD_EMAILS_SQL);
    db.exec(`
      CREATE TABLE IF NOT EXISTS vendor_ingestion_sessions (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        created_by_email TEXT,
        status TEXT NOT NULL DEFAULT 'DRAFT',
        vendor_master_file_name TEXT,
        vendor_master_row_count INTEGER DEFAULT 0,
        po_file_name TEXT,
        po_row_count INTEGER DEFAULT 0,
        matched_vendor_count INTEGER DEFAULT 0,
        unmatched_vendor_count INTEGER DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_vendor_ingestion_sessions_org ON vendor_ingestion_sessions (organization_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS vendor_master_records (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        source_row_number INTEGER,
        vendor_code TEXT,
        company_name TEXT NOT NULL,
        contact_person TEXT,
        email TEXT,
        phone TEXT,
        address TEXT,
        gstin TEXT,
        rating REAL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        raw TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_vendor_master_records_session ON vendor_master_records (session_id);
    `);

    insertLegacyBatch('up-existing', 'org-veera', '2026-12-02 10:00:00', JSON.stringify([{ name: 'Existing Co' }]));
    db.prepare(`
      INSERT INTO vendor_ingestion_sessions (
        id, organization_id, created_by_email, status, vendor_master_file_name,
        vendor_master_row_count, po_file_name, po_row_count, matched_vendor_count,
        unmatched_vendor_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'vis-veera-1',
      'org-veera',
      'veera@veerasolutions.in',
      'COMPLETED',
      'veera_master.xlsx',
      0,
      'veera_po.xlsx',
      15,
      11,
      4,
      '2026-12-01 09:00:00'
    );
    db.prepare(`
      INSERT INTO vendor_master_records (
        id, session_id, organization_id, source_row_number, vendor_code, company_name,
        contact_person, email, phone, address, gstin, rating, raw
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'vmr-1',
      'vis-veera-1',
      'org-veera',
      1,
      'VC-101',
      'Govardhan Solutions pvt LTD',
      'Govardhan',
      'govardhan.kilari@procucev.com',
      '+91 9966766905',
      'Bengaluru',
      '29AAMCP4349L1Z0',
      3.4,
      JSON.stringify({ minorCategories: ['Customised Parts'], state: 'KA', pincode: '560038' })
    );
    db.prepare(`
      INSERT INTO vendor_master_records (
        id, session_id, organization_id, source_row_number, vendor_code, company_name,
        contact_person, email, phone, address, gstin, rating, raw
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'vmr-2',
      'vis-veera-1',
      'org-veera',
      2,
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      null,
      '{bad-json'
    );

    statements.length = 0;
    const batches = await vendorUploadHistoryQueries.listUploadHistory({
      ownerKeys: ['org-veera', 'veera@veerasolutions.in'],
      buyerIds: ['buyer-veera'],
      orgIds: ['org-veera'],
      limit: 10,
    });

    expect(batches.map((b) => b.fileName)).toEqual(['up-existing.xlsx', 'veera_master.xlsx', 'veera_po.xlsx']);
    const masterBatch = batches.find((b) => b.id === 'vis-vis-veera-1-master');
    expect(masterBatch).toBeTruthy();
    expect(masterBatch.imported).toBe(2);
    expect(masterBatch.records).toHaveLength(2);
    expect(masterBatch.records[0].category).toBe('Customised Parts');

    for (const stmt of statements) {
      const joined = stmt.plan.join(' | ');
      expect(joined).not.toMatch(/\bSCAN vendor_ingestion_sessions\b/i);
      expect(joined).not.toMatch(/\bSCAN vendor_master_records\b/i);
      expect(joined).toMatch(/USING.*INDEX/i);
    }

    // Error resilience when session fallback query throws or master records table is absent
    expect(await vendorUploadHistoryQueries.listUploadHistory({ orgIds: ['   '] })).toEqual([]);
    db.exec('DROP TABLE vendor_master_records');
    queryCache.clear();
    const withoutRecordsTable = await vendorUploadHistoryQueries.listUploadHistory({
      orgIds: ['org-veera'],
      limit: 10,
    });
    expect(withoutRecordsTable.some((b) => b.fileName === 'veera_master.xlsx')).toBe(true);

    db.exec('DROP TABLE vendor_ingestion_sessions');
    queryCache.clear();
    expect(await vendorUploadHistoryQueries.listUploadHistory({ orgIds: ['org-veera'], limit: 10 })).toEqual([]);
  });
});
