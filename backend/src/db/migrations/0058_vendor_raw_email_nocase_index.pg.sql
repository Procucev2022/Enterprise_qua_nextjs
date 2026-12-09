-- 0058_vendor_raw_email_nocase_index.pg.sql
--
-- PostgreSQL counterpart of 0058_vendor_raw_email_nocase_index.d1.sql.
CREATE INDEX IF NOT EXISTS idx_vendors_raw_email_lower ON vendors (lower(raw->>'email'));
