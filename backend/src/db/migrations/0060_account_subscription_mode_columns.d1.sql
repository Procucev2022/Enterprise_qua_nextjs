-- 0060_account_subscription_mode_columns.d1.sql
--
-- Persist explicit normalized `mode` (e.g. 'Mode 1', 'Mode 2', 'Mode 3', 'Connect Model', 'Select Model')
-- and `subscription_mode` (e.g. 'mode_1', 'mode_2', 'mode_3', 'connect', 'select') columns across
-- account tables so buyer, seller/vendor, dual/hybrid, and organization parent/sub-account views
-- read and update live subscription mode atomically without scanning or parsing raw JSON blobs.

ALTER TABLE buyer_accounts ADD COLUMN mode TEXT;
ALTER TABLE buyer_accounts ADD COLUMN subscription_mode TEXT;

ALTER TABLE vendors ADD COLUMN mode TEXT;
ALTER TABLE vendors ADD COLUMN subscription_mode TEXT;

ALTER TABLE organization ADD COLUMN mode TEXT;
ALTER TABLE organization ADD COLUMN subscription_mode TEXT;

ALTER TABLE "user" ADD COLUMN mode TEXT;
ALTER TABLE "user" ADD COLUMN subscription_mode TEXT;

UPDATE buyer_accounts
   SET mode = CASE
         WHEN lower(coalesce(json_extract(raw, '$.mode'), json_extract(raw, '$.sourcingMode'), json_extract(raw, '$.subscriptionPlan'), '')) IN ('mode_3', 'mode 3', 'version_3', 'premium') THEN 'Mode 3'
         WHEN lower(coalesce(json_extract(raw, '$.mode'), json_extract(raw, '$.sourcingMode'), json_extract(raw, '$.subscriptionPlan'), '')) IN ('mode_2', 'mode 2', 'version_2') THEN 'Mode 2'
         WHEN lower(coalesce(json_extract(raw, '$.mode'), json_extract(raw, '$.sourcingMode'), json_extract(raw, '$.subscriptionPlan'), '')) IN ('mode_1', 'mode 1', 'version_1') THEN 'Mode 1'
         WHEN lower(coalesce(json_extract(raw, '$.mode'), json_extract(raw, '$.sourcingMode'), json_extract(raw, '$.subscriptionPlan'), '')) IN ('mode_0', 'mode 0', 'free_trial') THEN 'Mode 0'
         ELSE mode
       END,
       subscription_mode = CASE
         WHEN lower(coalesce(json_extract(raw, '$.subscriptionMode'), json_extract(raw, '$.sourcingMode'), json_extract(raw, '$.subscriptionPlan'), json_extract(raw, '$.mode'), '')) IN ('mode_3', 'mode 3', 'version_3', 'premium') THEN 'mode_3'
         WHEN lower(coalesce(json_extract(raw, '$.subscriptionMode'), json_extract(raw, '$.sourcingMode'), json_extract(raw, '$.subscriptionPlan'), json_extract(raw, '$.mode'), '')) IN ('mode_2', 'mode 2', 'version_2') THEN 'mode_2'
         WHEN lower(coalesce(json_extract(raw, '$.subscriptionMode'), json_extract(raw, '$.sourcingMode'), json_extract(raw, '$.subscriptionPlan'), json_extract(raw, '$.mode'), '')) IN ('mode_1', 'mode 1', 'version_1') THEN 'mode_1'
         WHEN lower(coalesce(json_extract(raw, '$.subscriptionMode'), json_extract(raw, '$.sourcingMode'), json_extract(raw, '$.subscriptionPlan'), json_extract(raw, '$.mode'), '')) IN ('mode_0', 'mode 0', 'free_trial') THEN 'mode_0'
         ELSE subscription_mode
       END
 WHERE mode IS NULL OR subscription_mode IS NULL;
