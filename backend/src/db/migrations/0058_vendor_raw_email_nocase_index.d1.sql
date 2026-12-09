-- 0058_vendor_raw_email_nocase_index.d1.sql
--
-- Index json_extract(raw, '$.email') COLLATE NOCASE on vendors so D1 email
-- lookups in getVendorsPageFromDB find vendors whose top-level email column
-- is NULL or out of sync with raw.email in O(log N) without scanning rows.
CREATE INDEX IF NOT EXISTS idx_vendors_raw_email_nocase ON vendors (json_extract(raw, '$.email') COLLATE NOCASE);
