const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { toD1Sql } = require('../src/db/d1Bridge');

function extractTableBlock(schemaSql, tableName) {
  const startPattern = new RegExp(`CREATE TABLE IF NOT EXISTS ${tableName}\\s*\\([\\s\\S]*?\\);`, 'i');
  const match = schemaSql.match(startPattern);
  if (!match) {
    throw new Error(`Could not find table definition for ${tableName} in schema.d1.sql`);
  }
  return match[0];
}

describe('Zoho D1 SQLite schema & toD1Sql parity', () => {
  let db;

  beforeEach(() => {
    const schemaPath = path.resolve(__dirname, '../src/db/schema.d1.sql');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    db = new DatabaseSync(':memory:');
    db.exec(extractTableBlock(schemaSql, 'zoho_oauth_token'));
    db.exec(extractTableBlock(schemaSql, 'payment_links'));
  });

  afterEach(() => {
    if (db) db.close();
  });

  test('zoho_oauth_token supports insert, ON CONFLICT update, last_updated, and RETURNING via toD1Sql', () => {
    const selectSql = toD1Sql("SELECT access_token, expiry_time FROM zoho_oauth_token WHERE id = 'default'");
    const upsertSql = toD1Sql(`
      INSERT INTO zoho_oauth_token (id, access_token, expiry_time, last_updated)
      VALUES ('default', $1, $2, CURRENT_TIMESTAMP)
      ON CONFLICT (id) DO UPDATE SET
        access_token = EXCLUDED.access_token,
        expiry_time = EXCLUDED.expiry_time,
        last_updated = CURRENT_TIMESTAMP
      RETURNING access_token, expiry_time
    `);

    const columns = db.prepare('PRAGMA table_info(zoho_oauth_token)').all().map((c) => c.name);
    expect(columns).toEqual(['id', 'access_token', 'expiry_time', 'last_updated']);

    const first = db.prepare(upsertSql).all('tok-1', '2027-01-03T00:00:00.000Z');
    expect(first).toEqual([{ access_token: 'tok-1', expiry_time: '2027-01-03T00:00:00.000Z' }]);

    const second = db.prepare(upsertSql).all('tok-2', '2027-01-04T00:00:00.000Z');
    expect(second).toEqual([{ access_token: 'tok-2', expiry_time: '2027-01-04T00:00:00.000Z' }]);

    const rows = db.prepare(selectSql).all();
    expect(rows).toEqual([{ access_token: 'tok-2', expiry_time: '2027-01-04T00:00:00.000Z' }]);

    const meta = db.prepare("SELECT last_updated FROM zoho_oauth_token WHERE id = 'default'").get();
    expect(meta.last_updated).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  test('payment_links supports insert, ON CONFLICT update, buyer lookup, and enforces NOT NULL status', () => {
    const upsertSql = toD1Sql(`
      INSERT INTO payment_links (id, zoho_payment_link_id, vendor_id, buyer_account_id, payer_type, status, raw, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
      ON CONFLICT (id) DO UPDATE SET
        zoho_payment_link_id = EXCLUDED.zoho_payment_link_id,
        vendor_id = EXCLUDED.vendor_id,
        buyer_account_id = EXCLUDED.buyer_account_id,
        payer_type = EXCLUDED.payer_type,
        status = EXCLUDED.status,
        raw = EXCLUDED.raw,
        updated_at = CURRENT_TIMESTAMP
      RETURNING raw
    `);
    const selectByBuyerSql = toD1Sql(
      'SELECT raw FROM payment_links WHERE buyer_account_id = $1 ORDER BY created_at DESC LIMIT $2'
    );

    const inserted = db.prepare(upsertSql).all(
      'pl-gold-1',
      'zp-gold-1',
      null,
      'buyer-1',
      'buyer',
      'active',
      JSON.stringify({ id: 'pl-gold-1', planId: 'version_2', amount: 106185.84, status: 'active' })
    );
    expect(JSON.parse(inserted[0].raw)).toMatchObject({ planId: 'version_2', amount: 106185.84 });

    const updated = db.prepare(upsertSql).all(
      'pl-gold-1',
      'zp-gold-1',
      null,
      'buyer-1',
      'buyer',
      'PAID',
      JSON.stringify({ id: 'pl-gold-1', planId: 'version_2', amount: 106185.84, status: 'PAID', activated: true })
    );
    expect(JSON.parse(updated[0].raw)).toMatchObject({ status: 'PAID', activated: true });

    const byBuyer = db.prepare(selectByBuyerSql).all('buyer-1', 50);
    expect(byBuyer).toHaveLength(1);
    expect(JSON.parse(byBuyer[0].raw).status).toBe('PAID');

    expect(() =>
      db.prepare(upsertSql).all('pl-bad', 'zp-bad', null, 'buyer-1', 'buyer', null, '{}')
    ).toThrow(/NOT NULL constraint failed: payment_links\.status/);
  });
});
