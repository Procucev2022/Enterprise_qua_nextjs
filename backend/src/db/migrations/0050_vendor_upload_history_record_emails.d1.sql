-- 0050_vendor_upload_history_record_emails.d1.sql
--
-- Every buyer bootstrap hid vendors that other buyers uploaded by reading the
-- 200 newest upload batches with their full records_json (up to 100 vendor
-- records each), only to collect the record emails. With no created_at index,
-- that read also sorted the whole table.
--
-- record_emails keeps each batch's distinct, lower-cased record emails as a JSON
-- array, written with the batch by upsertUploadHistory. The UPDATE backfills
-- existing batches once. The bootstrap now reads owner keys and these short lists
-- instead of the batches.
--
-- The lower() indexes serve listUploadHistory's lower(owner_key) / lower(buyer_id)
-- IN (...) scope filter, which the plain-column indexes cannot.
ALTER TABLE vendor_upload_history ADD COLUMN record_emails TEXT;
UPDATE vendor_upload_history
SET record_emails = (
  SELECT json_group_array(email) FROM (
    SELECT DISTINCT lower(trim(json_extract(r.value, '$.email'))) AS email
    FROM json_each(
      CASE WHEN json_valid(vendor_upload_history.records_json) AND json_type(vendor_upload_history.records_json) = 'array'
        THEN vendor_upload_history.records_json ELSE '[]' END
    ) r
    WHERE r.type = 'object' AND json_type(r.value, '$.email') = 'text'
  )
  WHERE email <> ''
)
WHERE record_emails IS NULL;
CREATE INDEX IF NOT EXISTS idx_vendor_upload_history_created_at
  ON vendor_upload_history (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vendor_upload_history_owner_lower
  ON vendor_upload_history (lower(owner_key), created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vendor_upload_history_buyer_lower
  ON vendor_upload_history (lower(buyer_id), created_at DESC);
