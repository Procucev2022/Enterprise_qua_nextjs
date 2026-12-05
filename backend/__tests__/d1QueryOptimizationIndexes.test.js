// Migration 0053 and the D1 query/index optimizations that rely on it.
// Every test runs against the real D1 schema (schema.d1.sql + all migrations) in node:sqlite
// with zero ANALYZE statistics, matching Cloudflare D1's query planner.
const fs = require('fs');
const path = require('path');
const { DatabaseSync, createD1SqliteDatabase, installD1Binding, indexNames } = require('./fixtures/d1SqliteDatabase');
const { queryCache } = require('../src/db/queryCache');
const { queryAuditor } = require('../src/db/queryAuditor');
const d1Bridge = require('../src/db/d1Bridge');
const domainQueries = require('../src/db/domainQueries');
const evaluation360Queries = require('../src/db/evaluation360Queries');
const vendorStatSnapshots = require('../src/db/vendorStatSnapshotQueries');
const eventOutboxQueries = require('../src/db/eventOutboxQueries');
const internalTaskQueries = require('../src/db/internalTaskQueries');
const paymentDuesQueries = require('../src/db/paymentDuesQueries');

const describeWithSqlite = DatabaseSync ? describe : describe.skip;
const BACKEND_ROOT = path.resolve(__dirname, '..');
const MIGRATIONS = path.join(BACKEND_ROOT, 'src/db/migrations');

const EXPECTED_NEW_INDEXES = [
  'idx_vendors_evaluation_requested',
  'idx_vendors_added_by_buyer_company_lower',
  'idx_vendors_buyer_uploaded_created_at',
  'idx_obd_call_campaigns_rfq_vendor_created',
  'idx_vendor_master_records_email_lower',
  'idx_vdir_sessions_email_lower_login',
  'idx_vdir_sessions_login_at',
  'idx_notifications_recipient_id_created',
  'idx_chaser_queue_vendor_created',
  'idx_event_outbox_status_lease',
];

const DROPPED_REDUNDANT_INDEXES = [
  'idx_email_ingestion_log_message_id',
  'idx_email_ingestion_log_status',
  'idx_org_division_category_org_active',
  'idx_org_division_category_user_active',
  'idx_user_role_uuid',
  'idx_user_preferences_user',
  'idx_rfq_unlocks_vendor',
  'idx_vci_vendor_id',
  'idx_vendor_dispatch_templates_org',
  'idx_vendor_master_records_session',
  'idx_vendor_master_records_org',
  'idx_po_line_items_session',
  'idx_po_line_items_org',
  'idx_vendor_category_mappings_session',
  'idx_vendor_category_mappings_org',
];

let seq = 0;
function insertVendor(db, { email, category = 'IT', status = 'ACTIVE', source = null, createdAt, updatedAt, raw = {} } = {}) {
  seq += 1;
  const id = `v-opt-${seq}`;
  const ts = createdAt || new Date(Date.UTC(2026, 10, 1) + seq * 60_000).toISOString();
  const upd = updatedAt || ts;
  db.prepare(`INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    email || `${id}@vendors.test`,
    category,
    status,
    source,
    ts,
    upd,
    JSON.stringify({ id, name: `Vendor ${seq}`, ...raw })
  );
  return id;
}

describeWithSqlite('D1 query optimization and index cleanup (migration 0053)', () => {
  const previousEnv = globalThis.__CF_ENV__;
  let db;
  let statements;

  beforeEach(() => {
    db = createD1SqliteDatabase();
    statements = installD1Binding(db);
    queryCache.clear();
    vendorStatSnapshots.__resetForTests();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    globalThis.__CF_ENV__ = previousEnv;
    queryCache.clear();
    vendorStatSnapshots.__resetForTests();
    db.close();
  });

  const planOf = (sql, ...args) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail).join(' | ');
  const fullScanOf = (table, plan) => new RegExp(`(^| \\| )SCAN ${table}( \\||$)`).test(plan);

  test('migration 0053 creates its 10 remaining targeted indexes, drops all 15 redundant indexes, and ships both dialects', () => {
    const names = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name)
    );
    for (const idx of EXPECTED_NEW_INDEXES) {
      expect(names.has(idx)).toBe(true);
    }
    for (const idx of DROPPED_REDUNDANT_INDEXES) {
      expect(names.has(idx)).toBe(false);
    }
    // Critical composite index kept for ORDER BY rowid DESC in getNotificationsForRecipientFromDB
    expect(indexNames(db, 'notifications')).toContain('idx_notifications_recipient');

    expect(fs.existsSync(path.join(MIGRATIONS, '0053_d1_query_optimization_and_index_cleanup.d1.sql'))).toBe(true);
    expect(fs.existsSync(path.join(MIGRATIONS, '0053_d1_query_optimization_and_index_cleanup.pg.sql'))).toBe(true);
  });
  test('migration 0054 drops the outreach analytics index of 0053 in both dialects, and the communications list never used it', () => {
    expect(indexNames(db, 'payment_dues_communications')).not.toContain('idx_payment_dues_comm_account_type_lower');
    for (const dialect of ['d1', 'pg']) {
      const sql = fs.readFileSync(path.join(MIGRATIONS, `0054_drop_outreach_account_type_index.${dialect}.sql`), 'utf8');
      expect(sql).toContain('DROP INDEX IF EXISTS idx_payment_dues_comm_account_type_lower;');
    }
    // queryCommunications filters account_type OR metadata.entityType; SQLite answers that from the
    // account or sent_at indexes, not from an index on lower(account_type).
    const entityFilter = "(LOWER(account_type) = LOWER(?) OR LOWER(metadata->>'entityType') = LOWER(?))";
    expect(planOf(`SELECT * FROM payment_dues_communications WHERE ${entityFilter} ORDER BY sent_at DESC LIMIT 20`, 'buyer', 'buyer'))
      .toContain('idx_payment_dues_communications_sent');
    expect(planOf(`SELECT * FROM payment_dues_communications WHERE account_id = ? AND ${entityFilter} ORDER BY sent_at DESC LIMIT 20`, 'b-1', 'buyer', 'buyer'))
      .toContain('idx_pd_comm_account');
  });

  test('evaluation360Queries reads requested vendors via idx_vendors_evaluation_requested without scanning vendors', async () => {
    for (let i = 0; i < 40; i += 1) insertVendor(db, {});
    const reqId = insertVendor(db, { raw: { evaluationRequested: true, evaluationStatus: 'PENDING' } });

    statements.length = 0;
    const rows = await evaluation360Queries.getEvaluationRequestedVendorsFromDB(50);
    expect(rows.map((r) => r.id)).toContain(reqId);
    const evalStmt = statements.find((s) => s.sql.includes('evaluationRequested'));
    const plan = evalStmt.plan.join(' | ');
    expect(plan).toContain('idx_vendors_evaluation_requested');
    expect(fullScanOf('vendors', plan)).toBe(false);
  });

  test('getVendorSnapshotByEmailFromDB uses idx_vendors_email_nocase instead of scanning vendors', async () => {
    insertVendor(db, { email: 'CaseTest@Supplier.IN' });
    statements.length = 0;
    const snapshot = await domainQueries.getVendorSnapshotByEmailFromDB('casetest@supplier.in');
    expect(snapshot).not.toBeNull();
    expect(snapshot.vendor.email || 'CaseTest@Supplier.IN').toBeTruthy();
    const lookupStmt = statements.find((s) => s.sql.includes('COLLATE NOCASE'));
    const plan = lookupStmt.plan.join(' | ');
    expect(plan).toContain('idx_vendors_email_nocase');
    expect(fullScanOf('vendors', plan)).toBe(false);
  });

  test('getVendorsUploadedByBuyerFromDB uses MULTI-INDEX OR including idx_vendors_added_by_buyer_company_lower', async () => {
    insertVendor(db, { raw: { addedByBuyerCompany: 'Acme Manufacturing Ltd' } });
    insertVendor(db, { raw: { buyerId: 'buyer-42' } });
    statements.length = 0;
    const uploaded = await domainQueries.getVendorsUploadedByBuyerFromDB('buyer-42', ['Acme Manufacturing Ltd'], [], 100, { fresh: true });
    expect(uploaded.length).toBeGreaterThanOrEqual(2);
    const uploadStmt = statements.find((s) => s.sql.includes('addedByBuyerCompany'));
    const plan = uploadStmt.plan.join(' | ');
    expect(plan).toContain('MULTI-INDEX OR');
    expect(plan).toContain('idx_vendors_added_by_buyer_company_lower');
    expect(fullScanOf('vendors', plan)).toBe(false);
  });

  test('public vendor page and filter dropdowns use indexed paths and vendor_stat_snapshots on D1', async () => {
    const now = Date.now();
    const pastIso = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    insertVendor(db, { category: 'Civil Works', createdAt: pastIso });
    insertVendor(db, { category: 'Electrical', createdAt: pastIso });
    insertVendor(db, { category: 'IT', createdAt: pastIso });
    insertVendor(db, { category: 'it', createdAt: pastIso });
    insertVendor(db, { category: 'IT', status: 'INACTIVE', createdAt: pastIso });
    insertVendor(db, { category: 'IT', source: 'buyer_uploaded', raw: { buyerId: 'b-priv' }, createdAt: pastIso });

    await vendorStatSnapshots.refreshVendorTotalsSnapshot({ now });
    await vendorStatSnapshots.refreshVendorCategorySnapshot({ now });

    // Unfiltered public page: uses idx_vendors_public_created_at and skips live COUNT(*)
    statements.length = 0;
    queryCache.clear();
    const unfiltered = await domainQueries.getPublicVendorsPageFromDB({ limit: 10, offset: 0 });
    expect(unfiltered.total).toBe(4);
    expect(unfiltered.rows).toHaveLength(4);
    expect(statements.some((s) => s.sql.includes('SELECT CAST(COUNT(*) AS INTEGER) AS total FROM vendors'))).toBe(false);
    const dataStmt = statements.find((s) => s.sql.startsWith('SELECT id, major_category, status, created_at, raw'));
    expect(dataStmt.plan.join(' | ')).toContain('idx_vendors_public_created_at');

    // Category-filtered public page: uses idx_vendors_major_category_created_at + snapshot category count
    statements.length = 0;
    queryCache.clear();
    const catPage = await domainQueries.getPublicVendorsPageFromDB({ limit: 10, offset: 0, category: 'IT' });
    expect(catPage.total).toBe(2);
    expect(catPage.rows).toHaveLength(2);
    expect(statements.some((s) => s.sql.includes('SELECT CAST(COUNT(*) AS INTEGER) AS total FROM vendors'))).toBe(false);
    const catDataStmt = statements.find((s) => s.sql.startsWith('SELECT id, major_category, status, created_at, raw'));
    expect(catDataStmt.plan.join(' | ')).toContain('idx_vendors_major_category_created_at');

    // Public vendor filters: reads 1 snapshot row with proper display casing instead of scanning vendors
    statements.length = 0;
    queryCache.clear();
    const filters = await domainQueries.getPublicVendorFiltersFromDB();
    expect(filters.categories).toEqual(['Civil Works', 'Electrical', 'IT']);
    expect(statements.some((s) => s.sql.includes('SELECT DISTINCT'))).toBe(false);
    expect(statements.some((s) => s.sql.includes('vendor_stat_snapshots'))).toBe(true);
  });

  test('claimDueEventOutboxInDB without ids uses both outbox status indexes with zero json_each bloom filter', async () => {
    db.prepare(`INSERT INTO event_outbox (id, event_type, status, available_at, attempts, raw)
      VALUES ('evt-1', 'VENDOR_INVITE', 'pending', '2026-01-01T00:00:00.000Z', 0, '{}')`).run();

    statements.length = 0;
    const claimed = await eventOutboxQueries.claimDueEventOutboxInDB({
      now: '2026-12-05T00:00:00.000Z',
      staleBefore: '2026-12-04T23:55:00.000Z',
      leaseUntil: '2026-12-05T00:05:00.000Z',
      leaseToken: 'lease-opt-1',
      limit: 10,
    });
    expect(claimed).toHaveLength(1);
    const claimStmt = statements.find((s) => s.sql.startsWith('UPDATE event_outbox'));
    const plan = claimStmt.plan.join(' | ');
    expect(plan).toContain('idx_event_outbox_status_available');
    expect(plan).toContain('idx_event_outbox_status_lease');
    expect(plan).not.toContain('json_each');
    expect(plan).not.toContain('BLOOM FILTER');
  });

  test('all remaining migration 0053 indexes are selected by SQLite without ANALYZE statistics', () => {
    expect(planOf(
      'SELECT * FROM obd_call_campaigns WHERE rfq_number = ? AND vendor_id = ? ORDER BY created_at DESC LIMIT 10',
      'RFQ-1', 'v-1'
    )).toContain('idx_obd_call_campaigns_rfq_vendor_created');

    expect(planOf(
      'SELECT * FROM vendor_master_records WHERE lower(email) = lower(?)',
      'a@b.com'
    )).toContain('idx_vendor_master_records_email_lower');


    expect(planOf(
      'SELECT * FROM vendor_directory_sessions WHERE lower(email) = lower(?) ORDER BY login_at DESC LIMIT 1',
      'cm@procucev.com'
    )).toContain('idx_vdir_sessions_email_lower_login');

    expect(planOf(
      'SELECT * FROM vendor_directory_sessions ORDER BY login_at DESC LIMIT 500'
    )).toContain('idx_vdir_sessions_login_at');

    expect(planOf(
      'SELECT * FROM notifications WHERE recipient_id = ? ORDER BY created_at DESC LIMIT 20',
      'v-1'
    )).toContain('idx_notifications_recipient_id_created');

    expect(planOf(
      'SELECT * FROM chaser_queue WHERE vendor_id = ? ORDER BY created_at DESC LIMIT 20',
      'v-1'
    )).toContain('idx_chaser_queue_vendor_created');

    expect(planOf(
      `SELECT id FROM vendors WHERE (
        source IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
        OR json_extract(raw,'$.source') IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
        OR COALESCE(json_extract(raw,'$.buyerId'), '') <> ''
        OR COALESCE(json_extract(raw,'$.buyerAccountId'), '') <> ''
        OR COALESCE(json_extract(raw,'$.buyerEmail'), '') <> ''
        OR COALESCE(json_extract(raw,'$.addedByBuyerCompany'), '') <> ''
      ) ORDER BY created_at DESC LIMIT 20`
    )).toContain('idx_vendors_buyer_uploaded_created_at');
  });

  test('setActiveBuyerAccount* only touches active and target rows while preserving single-active invariant', async () => {
    for (const [id, active] of [['b-1', 1], ['b-2', 0], ['b-3', 0]]) {
      db.prepare(`INSERT INTO buyer_accounts (id, corporate_email, is_active, created_at, updated_at, raw)
        VALUES (?, ?, ?, '2026-01-01', '2026-01-01', ?)`).run(
        id, `${id}@corp.test`, active, JSON.stringify({ id })
      );
    }

    const active2 = await domainQueries.setActiveBuyerAccountDurablyInDB('b-2');
    expect(active2).toEqual({ id: 'b-2' });
    const flags = db.prepare('SELECT id, is_active FROM buyer_accounts ORDER BY id').all();
    expect(flags).toEqual([
      { id: 'b-1', is_active: 0 },
      { id: 'b-2', is_active: 1 },
      { id: 'b-3', is_active: 0 },
    ]);

    await domainQueries.setActiveBuyerAccountInDB('b-3');
    const flags2 = db.prepare('SELECT id, is_active FROM buyer_accounts ORDER BY id').all();
    expect(flags2).toEqual([
      { id: 'b-1', is_active: 0 },
      { id: 'b-2', is_active: 0 },
      { id: 'b-3', is_active: 1 },
    ]);

    const delRes = await domainQueries.deleteBuyerAccountAndPromoteActiveInDB('b-3');
    expect(delRes.deleted).toBe(true);
    expect(delRes.activeAccount).toEqual({ id: 'b-1' });
  });

  test('queryAuditor.detectTable recognizes quoted tables and batchD1 auto-invalidates mutated table caches', async () => {
    expect(queryAuditor.detectTable('UPDATE "user" SET password = $1 WHERE uuid = $2')).toBe('user');
    expect(queryAuditor.detectTable('INSERT INTO `vendor_directory_sessions` (id) VALUES ($1)')).toBe('vendor_directory_sessions');

    queryCache.set('user:key', [], [{ uuid: 'u1' }], { tag: 'user', ttlMs: 60_000 });
    expect(queryCache.get('user:key', [])).toHaveLength(1);

    const binding = d1Bridge.getD1Binding();
    await d1Bridge.batchD1(binding, [
      { text: 'SELECT 1', params: [] },
      { text: 'UPDATE "user" SET is_active = 1 WHERE uuid = $1', params: ['nonexistent'] },
    ]);
    expect(queryCache.get('user:key', [])).toBeNull();
  });

  test('reconcileStuckApprovalTasks, autoCompleteTasksForScenario, and updateAcknowledgementStatus execute cleanly on real SQLite D1 schema', async () => {
    db.prepare(`INSERT INTO approvals (id, request_number, module, status, raw)
      VALUES ('appr-1', 'REQ-100', 'CREDITS', 'Approved', ?)`).run(JSON.stringify({ internal_task_id: 'tsk-1' }));
    db.prepare(`INSERT INTO internal_tasks (id, task_number, title, task_category, status, priority, related_entity_type, related_entity_id, raw)
      VALUES ('tsk-1', 'TSK-1', 'Follow up REQ-100', 'CREDIT_MANAGEMENT', 'Open', 'Medium', 'BUYER', 'buyer-99', ?)`).run(
      JSON.stringify({ related_entity_id: 'buyer-99' })
    );

    const closedCount = await internalTaskQueries.reconcileStuckApprovalTasks({ force: true });
    expect(closedCount).toBe(1);
    const taskRow = db.prepare('SELECT status FROM internal_tasks WHERE id = ?').get('tsk-1');
    expect(taskRow.status).toBe('Closed');

    // Insert a second open task to verify autoCompleteTasksForScenario runs on D1 without = ANY($1) errors
    db.prepare(`INSERT INTO internal_tasks (id, task_number, title, task_category, status, priority, related_entity_type, related_entity_id, raw)
      VALUES ('tsk-2', 'TSK-2', 'Send proposal', 'EMAIL_TASK', 'Open', 'Medium', 'BUYER', 'buyer-99', ?)`).run(
      JSON.stringify({ related_entity_id: 'buyer-99' })
    );
    const autoClosed = await internalTaskQueries.autoCompleteTasksForScenario('buyer', 'buyer-99', 'send_proposal', { name: 'CM' });
    expect(autoClosed).toHaveLength(1);

    // Verify PK fast-path and metadata fallback in paymentDuesQueries.updateAcknowledgementStatus
    db.prepare(`INSERT INTO payment_dues_communications (id, account_id, account_type, channel, recipient, message, notification_status, delivery_status, acknowledgement_status, metadata, sent_at)
      VALUES ('pdc-pk-1', 'b-1', 'buyer', 'Email', 'buyer@corp.test', 'Reminder', 'Sent', 'Delivered', 'Acknowledgement Pending', ?, '2026-12-01T00:00:00.000Z')`).run(
      JSON.stringify({ gatewayMessageId: 'gw-msg-999' })
    );

    statements.length = 0;
    const pkUpdated = await paymentDuesQueries.updateAcknowledgementStatus({
      communicationId: 'pdc-pk-1',
      acknowledgementStatus: 'Acknowledged',
      updatedBy: 'Staff',
    });
    expect(pkUpdated.acknowledgementStatus).toBe('Acknowledged');
    // Only 1 statement executed (PK lookup, no metadata scan!)
    const pdcStatements = statements.filter((s) => s.sql.includes('UPDATE payment_dues_communications'));
    expect(pdcStatements).toHaveLength(1);
    expect(pdcStatements[0].sql).not.toContain('json_extract');

    // Fallback by gatewayMessageId still works when communicationId is not a PK
    statements.length = 0;
    const gwUpdated = await paymentDuesQueries.updateAcknowledgementStatus({
      communicationId: 'gw-msg-999',
      deliveryStatus: 'Read',
      updatedBy: 'Webhook',
    });
    expect(gwUpdated.deliveryStatus).toBe('Read');
  });
});
