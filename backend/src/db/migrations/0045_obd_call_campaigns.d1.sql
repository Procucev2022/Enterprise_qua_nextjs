-- 0045_obd_call_campaigns.d1.sql
--
-- One row per OBD (outbound voice) campaign placed for one vendor on one RFQ.
-- The ICS gateway reports call results per campaign, so this table ties each
-- result back to its RFQ and vendor instead of guessing from the phone number.
-- obdCallQueries.js also creates the table on first use.

CREATE TABLE IF NOT EXISTS obd_call_campaigns (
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
);

CREATE INDEX IF NOT EXISTS idx_obd_call_campaigns_phone_created
  ON obd_call_campaigns (phone, created_at);
