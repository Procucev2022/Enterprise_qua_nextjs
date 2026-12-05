-- 0050_vendor_upload_history_record_emails.pg.sql
--
-- PostgreSQL counterpart of 0050_vendor_upload_history_record_emails.d1.sql.
ALTER TABLE vendor_upload_history ADD COLUMN IF NOT EXISTS record_emails JSONB;
UPDATE vendor_upload_history h
SET record_emails = COALESCE((
  SELECT jsonb_agg(DISTINCT lower(btrim(r->>'email')))
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(h.records_json) = 'array' THEN h.records_json ELSE '[]'::jsonb END
  ) r
  WHERE jsonb_typeof(r) = 'object' AND jsonb_typeof(r->'email') = 'string' AND btrim(r->>'email') <> ''
), '[]'::jsonb)
WHERE record_emails IS NULL;
CREATE INDEX IF NOT EXISTS idx_vendor_upload_history_created_at
  ON vendor_upload_history (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vendor_upload_history_owner_lower
  ON vendor_upload_history (lower(owner_key), created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vendor_upload_history_buyer_lower
  ON vendor_upload_history (lower(buyer_id), created_at DESC);
