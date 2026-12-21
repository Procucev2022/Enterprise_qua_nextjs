const crypto = require('crypto');
const pool = require('./pool');
const { logger } = require('../services/loggerService');
const { VENDOR_UPLOAD_HISTORY_CONFIG } = require('../config/constants');

const PG_CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS vendor_upload_history (
  id VARCHAR(64) PRIMARY KEY,
  owner_key VARCHAR(320) NOT NULL,
  buyer_id VARCHAR(64),
  buyer_email VARCHAR(320),
  role VARCHAR(32) NOT NULL DEFAULT 'buyer',
  file_name VARCHAR(512) NOT NULL,
  total_count INTEGER NOT NULL DEFAULT 0,
  imported_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  onboarding_failed_count INTEGER NOT NULL DEFAULT 0,
  onboarding_skipped_count INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'COMPLETED',
  records_json JSONB,
  record_emails JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`;

const D1_CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS vendor_upload_history (
  id TEXT PRIMARY KEY,
  owner_key TEXT NOT NULL,
  buyer_id TEXT,
  buyer_email TEXT,
  role TEXT NOT NULL DEFAULT 'buyer',
  file_name TEXT NOT NULL,
  total_count INTEGER NOT NULL DEFAULT 0,
  imported_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  onboarding_failed_count INTEGER NOT NULL DEFAULT 0,
  onboarding_skipped_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'COMPLETED',
  records_json TEXT,
  record_emails TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
)`;

function isMissingTableError(err) {
  const msg = String(err?.message || '').toLowerCase();
  if (msg.includes('record_emails')) return false;
  return err?.code === '42P01' || msg.includes('no such table') || msg.includes('does not exist');
}

/** SQLite ("no such column" / "has no column named") and PostgreSQL ("column ... does not exist") wording. */
function isMissingRecordEmailsColumnError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('record_emails') && (msg.includes('no such column') || msg.includes('no column named') || msg.includes('does not exist'));
}

async function runWithTableRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    logger.info('Creating vendor_upload_history table on first access', {}, 'VENDOR_UPLOAD_HISTORY_QUERIES');
    await pool.query(PG_CREATE_TABLE_SQL, [], { d1: true, d1Text: D1_CREATE_TABLE_SQL });
    return fn();
  }
}

function parseRecordsJson(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * The distinct, lower-cased emails of a batch's vendor records. Stored with the batch as
 * record_emails, so readers that only need the emails never load the records (migration 0050
 * backfills older batches with the same rule).
 */
function recordEmailsOf(records) {
  const emails = new Set();
  for (const record of Array.isArray(records) ? records : []) {
    const email = record && typeof record === 'object' && typeof record.email === 'string'
      ? record.email.trim().toLowerCase()
      : '';
    if (email) emails.add(email);
  }
  return Array.from(emails);
}

function parseRecordEmails(raw) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mapRowToHistoryEntry(row) {
  const createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || '');
  return {
    id: row.id,
    fileName: row.file_name,
    timestamp: createdAt,
    createdAt,
    total: Number(row.total_count) || 0,
    imported: Number(row.imported_count) || 0,
    duplicates: Number(row.duplicate_count) || 0,
    failed: Number(row.failed_count) || 0,
    onboardingFailed: Number(row.onboarding_failed_count) || 0,
    onboardingSkipped: Number(row.onboarding_skipped_count) || 0,
    status: row.status || 'COMPLETED',
    ...(row.owner_key ? { ownerKey: row.owner_key } : {}),
    ...(row.buyer_id ? { buyerId: row.buyer_id } : {}),
    ...(row.buyer_email ? { buyerEmail: row.buyer_email } : {}),
    role: row.role || 'buyer',
    records: parseRecordsJson(row.records_json),
  };
}

function normalizeScopeList(values) {
  return Array.from(
    new Set(
      (Array.isArray(values) ? values : [])
        .map((v) => String(v || '').trim().toLowerCase())
        .filter(Boolean)
    )
  );
}

async function fetchMasterRecordsForSession(sessionId, organizationId) {
  if (!sessionId || !organizationId) return [];
  try {
    const sql = `SELECT vendor_code, company_name, contact_person, email, phone, address, gstin, rating, raw
                   FROM vendor_master_records
                  WHERE session_id = $1 AND organization_id = $2
                  ORDER BY source_row_number ASC, created_at ASC
                  LIMIT $3`;
    const res = await pool.query(
      sql,
      [sessionId, organizationId, VENDOR_UPLOAD_HISTORY_CONFIG.MAX_RECORDS_PER_BATCH],
      { d1: true, useCache: true, tag: 'vendor_upload_history', ttlMs: 30000 }
    );
    return (res?.rows || []).map((r) => {
      let meta = {};
      if (r.raw && typeof r.raw === 'object') {
        meta = r.raw;
      } else if (typeof r.raw === 'string' && r.raw.trim()) {
        try {
          meta = JSON.parse(r.raw);
        } catch {
          meta = {};
        }
      }
      const minors = Array.isArray(meta.minorCategories)
        ? meta.minorCategories.filter(Boolean).join(', ')
        : '';
      return {
        vendorCode: r.vendor_code || meta.vendorCode || '',
        name: r.company_name || meta.companyName || meta.name || '',
        contactPerson: r.contact_person || meta.contactPerson || '',
        email: r.email || meta.email || '',
        phone: r.phone || meta.phone || '',
        city: meta.city || r.address || '',
        state: meta.state || '',
        pincode: meta.pincode || '',
        gstin: r.gstin || meta.gstin || meta.gstNumber || '',
        category: minors || meta.majorCategory || '',
        rating: r.rating ?? meta.rating ?? null,
        status: meta.status || 'IMPORTED',
      };
    });
  } catch {
    return [];
  }
}

async function listSessionUploadFallbacks(orgIds = [], existingEntries = [], limit = 20) {
  const cleanOrgIds = Array.from(
    new Set((Array.isArray(orgIds) ? orgIds : []).map((v) => String(v || '').trim()).filter(Boolean))
  );
  if (cleanOrgIds.length === 0) return [];
  try {
    const placeholders = cleanOrgIds.map((_, idx) => `$${idx + 1}`).join(', ');
    const limitParam = `$${cleanOrgIds.length + 1}`;
    const sql = `SELECT id, organization_id, created_by_email, status,
                        vendor_master_file_name, vendor_master_row_count,
                        po_file_name, po_row_count, matched_vendor_count,
                        unmatched_vendor_count, created_at, updated_at
                   FROM vendor_ingestion_sessions
                  WHERE organization_id IN (${placeholders})
                    AND (vendor_master_file_name IS NOT NULL OR po_file_name IS NOT NULL)
                  ORDER BY created_at DESC
                  LIMIT ${limitParam}`;
    const res = await pool.query(sql, [...cleanOrgIds, Math.min(Math.max(Number(limit) || 10, 1), 30)], {
      d1: true,
      useCache: true,
      tag: 'vendor_upload_history',
      ttlMs: 30000,
    });
    const sessionRows = Array.isArray(res?.rows) ? res.rows : [];
    if (sessionRows.length === 0) return [];

    const existingNames = new Set(
      existingEntries
        .map((e) => String(e?.fileName || '').trim().toLowerCase())
        .filter(Boolean)
    );
    const results = [];
    for (const s of sessionRows) {
      const createdAt = s.created_at instanceof Date ? s.created_at.toISOString() : String(s.created_at || '');
      const vmFile = String(s.vendor_master_file_name || '').trim();
      const vmCount = Number(s.vendor_master_row_count) || 0;
      if (vmFile && !existingNames.has(vmFile.toLowerCase())) {
        existingNames.add(vmFile.toLowerCase());
        const records = await fetchMasterRecordsForSession(s.id, s.organization_id);
        const count = vmCount || records.length;
        results.push({
          id: `vis-${s.id}-master`,
          fileName: vmFile,
          timestamp: createdAt,
          createdAt,
          total: count,
          imported: count,
          duplicates: 0,
          failed: 0,
          onboardingFailed: 0,
          onboardingSkipped: 0,
          status: 'COMPLETED',
          buyerId: s.organization_id,
          ...(s.created_by_email ? { buyerEmail: s.created_by_email } : {}),
          role: 'buyer',
          records,
        });
      }
      const poFile = String(s.po_file_name || '').trim();
      const poCount = Number(s.po_row_count) || 0;
      if (poFile && !existingNames.has(poFile.toLowerCase())) {
        existingNames.add(poFile.toLowerCase());
        const matched = Number(s.matched_vendor_count) || 0;
        results.push({
          id: `vis-${s.id}-po`,
          fileName: poFile,
          timestamp: createdAt,
          createdAt,
          total: poCount,
          imported: matched || poCount,
          duplicates: 0,
          failed: 0,
          onboardingFailed: 0,
          onboardingSkipped: Number(s.unmatched_vendor_count) || 0,
          status: 'COMPLETED',
          buyerId: s.organization_id,
          ...(s.created_by_email ? { buyerEmail: s.created_by_email } : {}),
          role: 'buyer',
          records: [],
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

async function listUploadHistory({
  ownerKeys = [],
  buyerIds = [],
  orgIds = [],
  limit = VENDOR_UPLOAD_HISTORY_CONFIG.DEFAULT_LIMIT,
} = {}) {
  if (!pool.hasStorage()) return [];
  const normalizedOwners = normalizeScopeList(ownerKeys);
  const normalizedBuyers = normalizeScopeList(buyerIds);
  const cleanOrgIds = Array.from(
    new Set((Array.isArray(orgIds) ? orgIds : []).map((v) => String(v || '').trim()).filter(Boolean))
  );
  if (normalizedOwners.length === 0 && normalizedBuyers.length === 0 && cleanOrgIds.length === 0) return [];

  const safeLimit = Math.min(
    Math.max(Number(limit) || VENDOR_UPLOAD_HISTORY_CONFIG.DEFAULT_LIMIT, 1),
    VENDOR_UPLOAD_HISTORY_CONFIG.MAX_LIMIT
  );

  let entries = [];
  if (normalizedOwners.length > 0 || normalizedBuyers.length > 0) {
    const params = [];
    const predicates = [];
    if (normalizedOwners.length > 0) {
      const start = params.length + 1;
      params.push(...normalizedOwners);
      const placeholders = normalizedOwners.map((_, idx) => `$${start + idx}`).join(', ');
      predicates.push(`lower(owner_key) IN (${placeholders})`);
    }
    if (normalizedBuyers.length > 0) {
      const start = params.length + 1;
      params.push(...normalizedBuyers);
      const placeholders = normalizedBuyers.map((_, idx) => `$${start + idx}`).join(', ');
      predicates.push(`lower(buyer_id) IN (${placeholders})`);
    }
    const limitParam = `$${params.length + 1}`;
    params.push(safeLimit);

    const sql = `SELECT id, owner_key, buyer_id, buyer_email, role, file_name,
                        total_count, imported_count, duplicate_count, failed_count,
                        onboarding_failed_count, onboarding_skipped_count, status,
                        records_json, created_at, updated_at
                   FROM vendor_upload_history
                  WHERE ${predicates.join(' OR ')}
                  ORDER BY created_at DESC
                  LIMIT ${limitParam}`;

    const result = await runWithTableRetry(() => pool.query(sql, params, {
      d1: true,
      useCache: true,
      tag: 'vendor_upload_history',
      ttlMs: 30000,
    }));
    entries = (result?.rows || []).map(mapRowToHistoryEntry);
  }

  if (cleanOrgIds.length > 0 && entries.length < safeLimit) {
    const sessionEntries = await listSessionUploadFallbacks(cleanOrgIds, entries, safeLimit - entries.length);
    if (sessionEntries.length > 0) {
      entries = [...entries, ...sessionEntries]
        .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')))
        .slice(0, safeLimit);
    }
  }

  return entries;
}

async function upsertUploadHistory(entry) {
  if (!pool.hasStorage() || !entry || !entry.ownerKey || !entry.fileName) return null;
  const id = String(entry.id || `up-${crypto.randomUUID()}`).slice(0, 64);
  const ownerKey = String(entry.ownerKey).trim().toLowerCase();
  const buyerId = entry.buyerId ? String(entry.buyerId).trim() : null;
  const buyerEmail = entry.buyerEmail ? String(entry.buyerEmail).trim().toLowerCase() : null;
  const role = String(entry.role || 'buyer').trim();
  const fileName = String(entry.fileName).trim().slice(0, VENDOR_UPLOAD_HISTORY_CONFIG.MAX_FILENAME_LENGTH);
  const totalCount = Math.max(0, Number(entry.total) || 0);
  const importedCount = Math.max(0, Number(entry.imported) || 0);
  const duplicateCount = Math.max(0, Number(entry.duplicates) || 0);
  const failedCount = Math.max(0, Number(entry.failed) || 0);
  const onboardingFailed = Math.max(0, Number(entry.onboardingFailed) || 0);
  const onboardingSkipped = Math.max(0, Number(entry.onboardingSkipped) || 0);
  const status = String(entry.status || 'COMPLETED').trim().slice(0, 32);
  const boundedRecords = Array.isArray(entry.records)
    ? entry.records.slice(0, VENDOR_UPLOAD_HISTORY_CONFIG.MAX_RECORDS_PER_BATCH)
    : [];
  const recordsJson = JSON.stringify(boundedRecords);
  const recordEmailsJson = JSON.stringify(recordEmailsOf(boundedRecords));

  const params = [
    id,
    ownerKey,
    buyerId,
    buyerEmail,
    role,
    fileName,
    totalCount,
    importedCount,
    duplicateCount,
    failedCount,
    onboardingFailed,
    onboardingSkipped,
    status,
    recordsJson,
    recordEmailsJson,
  ];

  // Without the record_emails column (a database migration 0050 has not reached yet) the batch is
  // saved in its earlier shape rather than not at all.
  const writeBatch = (withRecordEmails) => {
    const emailsColumn = withRecordEmails ? ', record_emails' : '';
    return pool.query(
      `INSERT INTO vendor_upload_history
         (id, owner_key, buyer_id, buyer_email, role, file_name,
          total_count, imported_count, duplicate_count, failed_count,
          onboarding_failed_count, onboarding_skipped_count, status, records_json${emailsColumn},
          created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb${withRecordEmails ? ', $15::jsonb' : ''}, now(), now())
       ON CONFLICT (id)
       DO UPDATE SET
         file_name = EXCLUDED.file_name,
         total_count = EXCLUDED.total_count,
         imported_count = EXCLUDED.imported_count,
         duplicate_count = EXCLUDED.duplicate_count,
         failed_count = EXCLUDED.failed_count,
         onboarding_failed_count = EXCLUDED.onboarding_failed_count,
         onboarding_skipped_count = EXCLUDED.onboarding_skipped_count,
         status = EXCLUDED.status,
         records_json = EXCLUDED.records_json,${withRecordEmails ? '\n         record_emails = EXCLUDED.record_emails,' : ''}
         updated_at = now()
       RETURNING *`,
      withRecordEmails ? params : params.slice(0, -1),
      {
        d1: true,
        d1Text: `INSERT INTO vendor_upload_history
         (id, owner_key, buyer_id, buyer_email, role, file_name,
          total_count, imported_count, duplicate_count, failed_count,
          onboarding_failed_count, onboarding_skipped_count, status, records_json${emailsColumn},
          created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14${withRecordEmails ? ', $15' : ''}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT (id)
       DO UPDATE SET
         file_name = excluded.file_name,
         total_count = excluded.total_count,
         imported_count = excluded.imported_count,
         duplicate_count = excluded.duplicate_count,
         failed_count = excluded.failed_count,
         onboarding_failed_count = excluded.onboarding_failed_count,
         onboarding_skipped_count = excluded.onboarding_skipped_count,
         status = excluded.status,
         records_json = excluded.records_json,${withRecordEmails ? '\n         record_emails = excluded.record_emails,' : ''}
         updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      }
    );
  };
  const result = await runWithTableRetry(async () => {
    try {
      return await writeBatch(true);
    } catch (err) {
      if (!isMissingRecordEmailsColumnError(err)) throw err;
      logger.warn('vendor_upload_history has no record_emails column; saving the batch without it until migration 0050 is applied', {
        error: err,
      }, 'VENDOR_UPLOAD_HISTORY_QUERIES');
      return writeBatch(false);
    }
  });

  if (result?.rows?.[0]) {
    return mapRowToHistoryEntry(result.rows[0]);
  }
  return {
    id,
    fileName,
    timestamp: new Date().toISOString(),
    total: totalCount,
    imported: importedCount,
    duplicates: duplicateCount,
    failed: failedCount,
    onboardingFailed,
    onboardingSkipped,
    status,
    ...(buyerId ? { buyerId } : {}),
    ...(buyerEmail ? { buyerEmail } : {}),
    role,
    records: boundedRecords,
  };
}

async function deleteUploadHistory({ id, fileName, ownerKeys = [], buyerIds = [] } = {}) {
  if (!pool.hasStorage() || (!id && !fileName)) return 0;
  const normalizedOwners = normalizeScopeList(ownerKeys);
  const normalizedBuyers = normalizeScopeList(buyerIds);
  if (normalizedOwners.length === 0 && normalizedBuyers.length === 0) return 0;

  const params = [];
  const scopePredicates = [];
  if (normalizedOwners.length > 0) {
    const start = params.length + 1;
    params.push(...normalizedOwners);
    const placeholders = normalizedOwners.map((_, idx) => `$${start + idx}`).join(', ');
    scopePredicates.push(`lower(owner_key) IN (${placeholders})`);
  }
  if (normalizedBuyers.length > 0) {
    const start = params.length + 1;
    params.push(...normalizedBuyers);
    const placeholders = normalizedBuyers.map((_, idx) => `$${start + idx}`).join(', ');
    scopePredicates.push(`lower(buyer_id) IN (${placeholders})`);
  }

  const targetPredicates = [];
  if (id) {
    params.push(String(id).trim());
    targetPredicates.push(`id = $${params.length}`);
  }
  if (fileName) {
    params.push(String(fileName).trim());
    targetPredicates.push(`file_name = $${params.length}`);
  }

  const sql = `DELETE FROM vendor_upload_history
                WHERE (${scopePredicates.join(' OR ')})
                  AND (${targetPredicates.join(' OR ')})`;
  const result = await runWithTableRetry(() => pool.query(sql, params, {
    d1: true,
  }));
  return result?.rowCount || 0;
}

async function listAllUploadHistory(limit = 500) {
  if (!pool.hasStorage()) return [];
  const safeLimit = Math.min(
    Math.max(Number(limit) || VENDOR_UPLOAD_HISTORY_CONFIG.DEFAULT_LIMIT, 1),
    500
  );
  const sql = `SELECT id, owner_key, buyer_id, buyer_email, role, file_name,
                      total_count, imported_count, duplicate_count, failed_count,
                      onboarding_failed_count, onboarding_skipped_count, status,
                      records_json, created_at, updated_at
                 FROM vendor_upload_history
                ORDER BY created_at DESC
                LIMIT $1`;
  const result = await runWithTableRetry(() => pool.query(sql, [safeLimit], { d1: true }));
  return (result?.rows || []).map(mapRowToHistoryEntry);
}

/**
 * Who uploaded which vendor emails, for the newest `limit` batches of every owner.
 *
 * The buyer bootstrap hides vendors that other buyers uploaded and needs only each batch's
 * owner and record emails. Reading the batches themselves sent up to 100 full vendor records
 * per batch on every buyer bootstrap. A batch written before migration 0050 has no
 * record_emails; for that batch the records are read and its emails derived here.
 */
async function listRecentUploadRecordEmails(limit = 200) {
  if (!pool.hasStorage()) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || VENDOR_UPLOAD_HISTORY_CONFIG.DEFAULT_LIMIT, 1), 500);
  const selectRecent = (columns) => pool.query(
    `SELECT owner_key, buyer_id, role, ${columns}
       FROM vendor_upload_history
      ORDER BY created_at DESC
      LIMIT $1`,
    [safeLimit],
    { d1: true, useCache: true, tag: 'vendor_upload_history', ttlMs: 30000 }
  );
  const result = await runWithTableRetry(async () => {
    try {
      return await selectRecent('record_emails, CASE WHEN record_emails IS NULL THEN records_json END AS records_json');
    } catch (err) {
      if (!isMissingRecordEmailsColumnError(err)) throw err;
      // Before migration 0050 every batch is read in full, as it used to be.
      return selectRecent('records_json');
    }
  });
  return (result?.rows || []).map((row) => ({
    ownerKey: String(row.owner_key || '').trim().toLowerCase(),
    buyerId: String(row.buyer_id || '').trim().toLowerCase(),
    role: row.role || 'buyer',
    emails: row.record_emails === null || row.record_emails === undefined
      ? recordEmailsOf(parseRecordsJson(row.records_json))
      : parseRecordEmails(row.record_emails),
  }));
}

module.exports = {
  listUploadHistory,
  listAllUploadHistory,
  listRecentUploadRecordEmails,
  upsertUploadHistory,
  deleteUploadHistory,
};
