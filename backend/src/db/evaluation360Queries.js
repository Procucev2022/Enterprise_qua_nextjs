const pool = require('./pool');
const { clearDummyPanFields } = require('../config/constants');

function parseVendorRow(rawValue) {
  let vendor = rawValue;
  if (typeof vendor === 'string') {
    try {
      vendor = JSON.parse(vendor);
    } catch {
      return null;
    }
  }
  if (!vendor || typeof vendor !== 'object' || Array.isArray(vendor)) {
    return null;
  }
  delete vendor.tempPassword;
  clearDummyPanFields(vendor);
  const resolvedGstin = String(vendor.gstin || vendor.gst || vendor.gstNumber || '').trim().toUpperCase();
  if (resolvedGstin) {
    vendor.gstin = resolvedGstin;
    vendor.gst = resolvedGstin;
  }
  return vendor;
}

/**
 * Fetches vendor records that have an active or completed 360 evaluation request
 * from either PostgreSQL (`vendors.raw`) or Cloudflare D1.
 */
async function getEvaluationRequestedVendorsFromDB(limit = 500) {
  if (!pool.hasStorage()) return [];
  const parsedLimit = Number.parseInt(limit, 10);
  const safeLimit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 1000) : 500;
  const pgSql = `SELECT raw FROM vendors
     WHERE (raw->>'evaluationRequested')::boolean IS TRUE
        OR COALESCE(raw->>'evaluationRequestedAt', '') <> ''
        OR upper(COALESCE(status, raw->>'status', '')) = 'PENDING EVALUATION'
     ORDER BY COALESCE(NULLIF(raw->>'evaluationRequestedAt', ''), updated_at::text) DESC
     LIMIT $1`;
  // D1 repeats migration 0053's partial index idx_vendors_evaluation_requested term-for-term
  // so SQLite scans only evaluation-requested rows instead of all ~630k vendors.
  const d1Sql = `SELECT raw FROM vendors
     WHERE json_extract(raw, '$.evaluationRequested') IN (1, 'true', 'TRUE')
        OR COALESCE(json_extract(raw, '$.evaluationRequestedAt'), '') <> ''
        OR upper(COALESCE(status, json_extract(raw, '$.status'), '')) = 'PENDING EVALUATION'
     ORDER BY COALESCE(NULLIF(json_extract(raw, '$.evaluationRequestedAt'), ''), updated_at) DESC
     LIMIT $1`;
  const result = await pool.query(pgSql, [safeLimit], {
    d1: true,
    d1Text: d1Sql,
    useCache: true,
    tag: 'vendors',
    ttlMs: 30000,
  });
  return (result.rows || []).map((row) => parseVendorRow(row && row.raw)).filter(Boolean);
}

module.exports = {
  getEvaluationRequestedVendorsFromDB,
};
