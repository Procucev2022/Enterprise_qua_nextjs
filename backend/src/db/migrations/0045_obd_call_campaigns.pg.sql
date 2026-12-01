-- 0045_obd_call_campaigns.pg.sql
--
-- One row per OBD (outbound voice) campaign placed for one vendor on one RFQ.
-- The ICS gateway reports call results per campaign, so this table ties each
-- result back to its RFQ and vendor instead of guessing from the phone number.
-- obdCallQueries.js also creates the table on first use.

CREATE TABLE IF NOT EXISTS obd_call_campaigns (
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
);

CREATE INDEX IF NOT EXISTS idx_obd_call_campaigns_phone_created
  ON obd_call_campaigns (phone, created_at);
