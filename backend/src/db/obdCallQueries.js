const pool = require('./pool');
const { logger } = require('../services/loggerService');

// One row per OBD (outbound voice) call placed for one vendor on one RFQ.
// One ICS campaign can call several vendors; each call's row key is then
// "<ICS campaign ID>:<phone>" (older rows use the bare campaign ID).
// The ICS gateway reports call results by campaign, so this table is what ties
// a result back to the RFQ and vendor it belongs to. Without it the webhook
// would have to guess from the phone number across every customer's RFQs.
//
// The table is created on first use (like user_preferences) so a deploy works
// before the 0045 migration has been applied to an environment.

const PG_CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS obd_call_campaigns (
  campaign_id VARCHAR(64) PRIMARY KEY,
  rfq_id VARCHAR(128) NOT NULL,
  rfq_number VARCHAR(64),
  vendor_id VARCHAR(128),
  vendor_name VARCHAR(255),
  phone VARCHAR(16) NOT NULL,
  buyer_account_id VARCHAR(128),
  source VARCHAR(32) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'queued',
  duration INTEGER,
  dtmf VARCHAR(32),
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  completed_at VARCHAR(40)
)`;

const D1_CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS obd_call_campaigns (
  campaign_id TEXT PRIMARY KEY,
  rfq_id TEXT NOT NULL,
  rfq_number TEXT,
  vendor_id TEXT,
  vendor_name TEXT,
  phone TEXT NOT NULL,
  buyer_account_id TEXT,
  source TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  duration INTEGER,
  dtmf TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
)`;

const INDEX_SQL = 'CREATE INDEX IF NOT EXISTS idx_obd_call_campaigns_phone_created ON obd_call_campaigns (phone, created_at)';
const RFQ_VENDOR_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS idx_obd_call_campaigns_rfq_vendor_created ON obd_call_campaigns (rfq_number, vendor_id, created_at DESC)';

const SELECT_COLUMNS = `campaign_id, rfq_id, rfq_number, vendor_id, vendor_name, phone, buyer_account_id,
  source, status, duration, dtmf, created_at, updated_at, completed_at`;

function isMissingTableError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return err?.code === '42P01' || msg.includes('no such table') || msg.includes('does not exist');
}

async function ensureTable() {
  await pool.query(PG_CREATE_TABLE_SQL, [], { d1: true, d1Text: D1_CREATE_TABLE_SQL });
  await pool.query(INDEX_SQL, [], { d1: true });
  await pool.query(RFQ_VENDOR_INDEX_SQL, [], { d1: true });
}

async function runWithTableRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    logger.info('Creating obd_call_campaigns table on first access', {}, 'OBD_CALL_QUERIES');
    await ensureTable();
    return fn();
  }
}

/**
 * Records a campaign the gateway accepted. Returns false when no database is
 * configured, so callers can tell the result could not be stored.
 */
async function insertCallCampaign(record) {
  if (!pool.hasStorage()) return false;
  const now = new Date().toISOString();
  await runWithTableRetry(() => pool.query(
    `INSERT INTO obd_call_campaigns
       (campaign_id, rfq_id, rfq_number, vendor_id, vendor_name, phone, buyer_account_id, source, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'queued', $9, $9)
     ON CONFLICT (campaign_id) DO NOTHING`,
    [
      String(record.campaignId),
      String(record.rfqId),
      record.rfqNumber || null,
      record.vendorId || null,
      record.vendorName || null,
      String(record.phone),
      record.buyerAccountId || null,
      record.source || 'manual',
      now,
    ],
    { d1: true }
  ));
  return true;
}

async function getCallCampaign(campaignId) {
  if (!pool.hasStorage() || !campaignId) return null;
  const result = await runWithTableRetry(() => pool.query(
    `SELECT ${SELECT_COLUMNS} FROM obd_call_campaigns WHERE campaign_id = $1`,
    [String(campaignId)],
    { d1: true }
  ));
  return result?.rows?.[0] || null;
}

/**
 * Every call stored for one ICS campaign. A campaign can call several numbers;
 * each call is stored as "<campaign ID>:<phone>".
 */
async function getCallsForCampaign(campaignId) {
  if (!pool.hasStorage() || !campaignId) return [];
  const result = await runWithTableRetry(() => pool.query(
    `SELECT ${SELECT_COLUMNS} FROM obd_call_campaigns
      WHERE campaign_id = $1 OR campaign_id LIKE $2
      LIMIT 500`,
    [String(campaignId), `${String(campaignId)}:%`],
    { d1: true }
  ));
  return result?.rows || [];
}

/**
 * The campaigns still waiting for a result on one phone number, newest first.
 * Used only when the gateway's callback carries a phone number but no
 * campaign ID; the caller decides whether the match is unambiguous.
 */
async function getOpenCallCampaignsForPhone(phone, sinceIso) {
  if (!pool.hasStorage() || !phone) return [];
  const result = await runWithTableRetry(() => pool.query(
    `SELECT ${SELECT_COLUMNS} FROM obd_call_campaigns
      WHERE phone = $1 AND status = 'queued' AND created_at >= $2
      ORDER BY created_at DESC LIMIT 5`,
    [String(phone), sinceIso],
    { d1: true }
  ));
  return result?.rows || [];
}

/** Keys and times of every call placed since a time (to count ICS campaigns), oldest first. */
async function getCallsCreatedSince(sinceIso) {
  if (!pool.hasStorage() || !sinceIso) return [];
  const result = await runWithTableRetry(() => pool.query(
    `SELECT campaign_id, created_at FROM obd_call_campaigns
      WHERE created_at >= $1
      ORDER BY created_at ASC LIMIT 5000`,
    [sinceIso],
    { d1: true }
  ));
  return result?.rows || [];
}

/** Every call placed to one phone number since a time (any RFQ, any result), newest first. */
async function getCallsForPhoneSince(phone, sinceIso) {
  if (!pool.hasStorage() || !phone || !sinceIso) return [];
  const result = await runWithTableRetry(() => pool.query(
    `SELECT ${SELECT_COLUMNS} FROM obd_call_campaigns
      WHERE phone = $1 AND created_at >= $2
      ORDER BY created_at DESC LIMIT 20`,
    [String(phone), sinceIso],
    { d1: true }
  ));
  return result?.rows || [];
}

/** The newest campaign placed for one vendor on one RFQ, or null. */
async function getLatestCallCampaignForVendor(rfqNumber, vendorId) {
  if (!pool.hasStorage() || !rfqNumber || !vendorId) return null;
  const result = await runWithTableRetry(() => pool.query(
    `SELECT ${SELECT_COLUMNS} FROM obd_call_campaigns
      WHERE rfq_number = $1 AND vendor_id = $2
      ORDER BY created_at DESC LIMIT 1`,
    [String(rfqNumber), String(vendorId)],
    { d1: true }
  ));
  return result?.rows?.[0] || null;
}

async function completeCallCampaign(campaignId, { status, duration, dtmf } = {}) {
  if (!pool.hasStorage() || !campaignId) return false;
  const now = new Date().toISOString();
  await runWithTableRetry(() => pool.query(
    `UPDATE obd_call_campaigns
        SET status = $2, duration = $3, dtmf = $4, completed_at = $5, updated_at = $5
      WHERE campaign_id = $1`,
    [
      String(campaignId),
      String(status || 'completed').slice(0, 32),
      Number.isFinite(Number(duration)) ? Math.round(Number(duration)) : null,
      dtmf ? String(dtmf).slice(0, 32) : null,
      now,
    ],
    { d1: true }
  ));
  return true;
}

module.exports = {
  insertCallCampaign,
  getCallCampaign,
  getCallsForCampaign,
  getOpenCallCampaignsForPhone,
  getCallsForPhoneSince,
  getCallsCreatedSince,
  getLatestCallCampaignForVendor,
  completeCallCampaign,
  ensureTable,
  isMissingTableError,
};
