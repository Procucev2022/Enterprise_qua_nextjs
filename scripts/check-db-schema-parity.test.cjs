const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  compareRequiredAccessPaths,
  compareSchemas,
  hasIndexPrefix,
  parseIndexFiles,
  parseSchemaFiles,
  stripSqlComments,
} = require('./check-db-schema-parity.cjs');

test('comment removal preserves comment markers inside SQL string literals', () => {
  const sql = "SELECT '-- retained', '/* retained */'; -- removed\nSELECT 1 /* removed */;";
  const result = stripSqlComments(sql);
  assert.match(result, /'-- retained'/);
  assert.match(result, /'\/\* retained \*\/'/);
  assert.doesNotMatch(result, /removed/);
});

test('schema parser finds quoted tables, top-level columns, and later additions', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'db-parity-'));
  const schemaFile = path.join(directory, 'schema.sql');
  try {
    fs.writeFileSync(schemaFile, `
      -- CREATE TABLE comment_only (bad TEXT)
      CREATE TABLE IF NOT EXISTS "sample_table" (
        id TEXT PRIMARY KEY,
        label TEXT DEFAULT 'a,b',
        payload TEXT DEFAULT json_object('key', 'value'),
        CONSTRAINT sample_check CHECK (length(label) > 0)
      );
      ALTER TABLE sample_table ADD COLUMN IF NOT EXISTS created_at TEXT;
      ALTER TABLE sample_table
        ADD COLUMN root_hash TEXT NOT NULL DEFAULT '',
        ADD COLUMN entry_count BIGINT NOT NULL DEFAULT 0;
    `);
    const schema = parseSchemaFiles([schemaFile]);
    assert.deepEqual([...schema.get('sample_table')].sort(), [
      'created_at', 'entry_count', 'id', 'label', 'payload', 'root_hash',
    ]);
    assert.equal(schema.has('comment_only'), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('index inventory honors expression columns and later index drops', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'db-index-parity-'));
  const baselineFile = path.join(directory, 'schema.d1.sql');
  const migrationFile = path.join(directory, '0014_indexes.d1.sql');
  try {
    fs.writeFileSync(baselineFile, `
      CREATE INDEX IF NOT EXISTS idx_user_name ON "user" (username);
      CREATE INDEX IF NOT EXISTS idx_user_lookup ON "user" (lower(username), phone);
      CREATE INDEX IF NOT EXISTS idx_org_old ON organization (org_type_uuid);
    `);
    fs.writeFileSync(migrationFile, `
      DROP INDEX IF EXISTS idx_user_name;
      DROP INDEX IF EXISTS idx_org_old;
    `);
    const indexes = parseIndexFiles([baselineFile, migrationFile]);
    assert.equal(indexes.has('idx_user_name'), false);
    assert.equal(indexes.has('idx_org_old'), false);
    assert.equal(hasIndexPrefix(indexes, {
      table: 'user',
      columns: ['lower(username)'],
    }), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('critical access path comparison accepts a composite leftmost prefix and reports missing paths', () => {
  const postgresIndexes = new Map([
    ['org_name_type', { table: 'organization', columns: ['organization_name', 'org_type_uuid'] }],
    ['user_lower_phone', { table: 'user', columns: ['lower(username)', 'phone'] }],
    ['org_category_user', { table: 'org_division_category', columns: ['user_id', 'is_active', 'division', 'category'] }],
    ['org_category_org', { table: 'org_division_category', columns: ['organization_id', 'is_active', 'division', 'category'] }],
    ['vendor_buyer_id', { table: 'vendors', columns: ["lower(raw->>'buyerid')"] }],
    ['vendor_buyer_account', { table: 'vendors', columns: ["lower(raw->>'buyeraccountid')"] }],
    ['vendor_buyer_email', { table: 'vendors', columns: ["lower(raw->>'buyeremail')"] }],
    ['buyer_account_email', { table: 'buyer_accounts', columns: ['lower(corporate_email)'] }],
    ['rfq_buyer_account', { table: 'rfqs', columns: ["(raw->>'buyeraccountid')"] }],
    ['rfq_buyer_id', { table: 'rfqs', columns: ["(raw->>'buyerid')"] }],
    ['upload_history_created', { table: 'vendor_upload_history', columns: ['created_atdesc'] }],
    ['vendor_phone', { table: 'vendors', columns: ["(raw->>'phone')"] }],
    ['vendor_source_created', { table: 'vendors', columns: ['source', 'created_atdesc'] }],
    ['rfq_status_created', { table: 'rfqs', columns: ['status', 'created_atdesc'] }],
    ['chaser_channel_created', { table: 'chaser_queue', columns: ['channel', 'created_at'] }],
    ['chaser_vendor_created', { table: 'chaser_queue', columns: ['vendor_id', 'created_atdesc'] }],
    ['obd_rfq_vendor_created', { table: 'obd_call_campaigns', columns: ['rfq_number', 'vendor_id', 'created_atdesc'] }],
    ['vmr_email_lower', { table: 'vendor_master_records', columns: ['lower(email)'] }],
    ['vdir_email_lower_login', { table: 'vendor_directory_sessions', columns: ['lower(email)', 'login_atdesc'] }],
    ['notif_recipient_id_created', { table: 'notifications', columns: ['recipient_id', 'created_atdesc'] }],
    ['outbox_status_lease', { table: 'event_outbox', columns: ['status', 'lease_until'] }],
    ['buyer_raw_user_id', { table: 'buyer_accounts', columns: ["(raw->>'userid')"] }],
    ['buyer_raw_org_id', { table: 'buyer_accounts', columns: ["(raw->>'organizationid')"] }],
    ['buyer_raw_org_name', { table: 'buyer_accounts', columns: ["lower(raw->>'organizationname')"] }],
    ['user_created_ts', { table: 'user', columns: ['created_tsdesc', 'uuidasc'] }],
    ['user_full_name_lower', { table: 'user', columns: ['lower(full_name)'] }],
    ['audit_logs_actor_created', { table: 'audit_logs', columns: ['lower(user_email)', 'created_atdesc'] }],
    ['rfqs_buyer_account_created', { table: 'rfqs', columns: ["(raw->>'buyeraccountid')", 'created_atdesc'] }],
    ['rfqs_buyer_id_created', { table: 'rfqs', columns: ["(raw->>'buyerid')", 'created_atdesc'] }],
    ['rfqs_buyer_acct_status_cat_created', { table: 'rfqs', columns: ["(raw->>'buyeraccountid')", 'status', 'category', 'created_atdesc'] }],
    ['vmr_org_session_updated', { table: 'vendor_master_records', columns: ['organization_id', 'session_id', 'updated_atdesc'] }],
    ['rfqs_buyer_id_status_cat_created', { table: 'rfqs', columns: ["(raw->>'buyerid')", 'status', 'category', 'created_atdesc'] }],
    ['user_phone_digits', { table: 'user', columns: ['phone_digits'] }],
    ['user_phone_last10', { table: 'user', columns: ['phone_last10'] }],
    ['user_email_lower', { table: 'user', columns: ['lower(email)'] }],
    ['org_name_lower', { table: 'organization', columns: ['lower(organization_name)'] }],
    ['buyer_eval_usage_scope_period', { table: 'buyer_vendor_evaluation_usage', columns: ['buyer_scope_id', 'period_key'] }],
  ]);
  const d1Indexes = new Map([
    ['org_name_type', { table: 'organization', columns: ['organization_name', 'org_type_uuid'] }],
    ['user_lower_phone', { table: 'user', columns: ['lower(username)', 'phone'] }],
    ['org_category_user', { table: 'org_division_category', columns: ['user_id', 'is_active', 'division', 'category'] }],
    ['org_category_org', { table: 'org_division_category', columns: ['organization_id', 'is_active', 'division', 'category'] }],
    ['vendor_buyer_id', { table: 'vendors', columns: ["lower(json_extract(raw,'$.buyerid'))"] }],
    ['vendor_buyer_account', { table: 'vendors', columns: ["lower(json_extract(raw,'$.buyeraccountid'))"] }],
    ['vendor_buyer_email', { table: 'vendors', columns: ["lower(json_extract(raw,'$.buyeremail'))"] }],
    ['buyer_account_email', { table: 'buyer_accounts', columns: ['lower(corporate_email)'] }],
    ['rfq_buyer_account', { table: 'rfqs', columns: ["json_extract(raw,'$.buyeraccountid')"] }],
    ['rfq_buyer_id', { table: 'rfqs', columns: ["json_extract(raw,'$.buyerid')"] }],
    ['upload_history_created', { table: 'vendor_upload_history', columns: ['created_atdesc'] }],
    ['vendor_phone', { table: 'vendors', columns: ["json_extract(raw,'$.phone')"] }],
    ['vendor_category_created', { table: 'vendors', columns: ['major_categorycollatenocase', 'created_atdesc'] }],
    ['vendor_source_created', { table: 'vendors', columns: ['source', 'created_atdesc'] }],
    ['rfq_status_created', { table: 'rfqs', columns: ['status', 'created_atdesc'] }],
    ['chaser_channel_created', { table: 'chaser_queue', columns: ['channel', 'created_at'] }],
    ['chaser_vendor_created', { table: 'chaser_queue', columns: ['vendor_id', 'created_atdesc'] }],
    ['obd_rfq_vendor_created', { table: 'obd_call_campaigns', columns: ['rfq_number', 'vendor_id', 'created_atdesc'] }],
    ['vmr_email_lower', { table: 'vendor_master_records', columns: ['lower(email)'] }],
    ['vdir_email_lower_login', { table: 'vendor_directory_sessions', columns: ['lower(email)', 'login_atdesc'] }],
    ['notif_recipient_id_created', { table: 'notifications', columns: ['recipient_id', 'created_atdesc'] }],
    ['outbox_status_lease', { table: 'event_outbox', columns: ['status', 'lease_until'] }],
    ['search_text_vendor', { table: 'vendor_search_text', columns: ['vendor_id'] }],
    ['buyer_raw_user_id', { table: 'buyer_accounts', columns: ["json_extract(raw,'$.userid')"] }],
    ['buyer_raw_org_id', { table: 'buyer_accounts', columns: ["json_extract(raw,'$.organizationid')"] }],
    ['buyer_raw_org_name', { table: 'buyer_accounts', columns: ["lower(json_extract(raw,'$.organizationname'))"] }],
    ['user_created_ts', { table: 'user', columns: ['created_tsdesc', 'uuidasc'] }],
    ['user_full_name_nocase', { table: 'user', columns: ['full_namecollatenocase'] }],
    ['audit_logs_actor_created', { table: 'audit_logs', columns: ['user_emailcollatenocase', 'created_atdesc'] }],
    ['rfqs_buyer_account_created', { table: 'rfqs', columns: ["json_extract(raw,'$.buyeraccountid')", 'created_atdesc'] }],
    ['rfqs_buyer_id_created', { table: 'rfqs', columns: ["json_extract(raw,'$.buyerid')", 'created_atdesc'] }],
    ['rfqs_buyer_acct_status_cat_created', { table: 'rfqs', columns: ["json_extract(raw,'$.buyeraccountid')", 'status', 'category', 'created_atdesc'] }],
    ['vmr_org_session_updated', { table: 'vendor_master_records', columns: ['organization_id', 'session_id', 'updated_atdesc'] }],
    ['rfqs_buyer_id_status_cat_created', { table: 'rfqs', columns: ["json_extract(raw,'$.buyerid')", 'status', 'category', 'created_atdesc'] }],
    ['user_phone_digits', { table: 'user', columns: ['phone_digits'] }],
    ['user_phone_last10', { table: 'user', columns: ['phone_last10'] }],
    ['user_email_nocase', { table: 'user', columns: ['emailcollatenocase'] }],
    ['org_name_nocase', { table: 'organization', columns: ['organization_namecollatenocase'] }],
    ['buyer_eval_usage_scope_period', { table: 'buyer_vendor_evaluation_usage', columns: ['buyer_scope_id', 'period_key'] }],
  ]);

  assert.deepEqual(compareRequiredAccessPaths(postgresIndexes, d1Indexes), { postgres: [], d1: [] });
  d1Indexes.delete('org_category_user');
  const result = compareRequiredAccessPaths(postgresIndexes, d1Indexes);
  assert.deepEqual(result.postgres, []);
  assert.equal(result.d1.length, 1);
  assert.equal(result.d1[0].query, 'buyer category reads and ordering by user');
});

test('schema comparison reports missing tables and unapproved columns while listing approved legacy drift', () => {
  const postgres = new Map([
    ['auth_otp_codes', new Set(['otp_key', 'code'])],
    ['vendors', new Set(['id', 'email'])],
    ['postgres_only', new Set(['id'])],
  ]);
  const d1 = new Map([
    ['auth_otp_codes', new Set(['otp_key', 'code', 'id'])],
    ['vendors', new Set(['id', 'email', 'unexpected_column'])],
    ['d1_only', new Set(['id'])],
    ['schema_migration_locks', new Set(['name'])],
  ]);

  const result = compareSchemas(postgres, d1);
  assert.deepEqual(result.missingFromD1, ['postgres_only']);
  assert.deepEqual(result.missingFromPostgres, ['d1_only']);
  assert.deepEqual(result.columnDifferences, [{
    table: 'vendors',
    postgresOnly: [],
    d1Only: ['unexpected_column'],
  }]);
  assert.deepEqual(result.allowedColumnDifferences[0], {
    table: 'auth_otp_codes',
    columns: [{
      column: 'id',
      reason: 'Legacy D1 row identifier; OTP operations key by otp_key.',
    }],
  });
});

test('schema comparison accepts matching tables and an explicitly dialect-specific lock table', () => {
  const tables = new Map([['vendors', new Set(['id', 'email'])]]);
  const d1 = new Map([
    ['vendors', new Set(['id', 'email'])],
    ['schema_migration_locks', new Set(['name'])],
  ]);
  const result = compareSchemas(tables, d1);
  assert.equal(result.tableCount, 1);
  assert.deepEqual(result.missingFromD1, []);
  assert.deepEqual(result.missingFromPostgres, []);
  assert.deepEqual(result.columnDifferences, []);
});
