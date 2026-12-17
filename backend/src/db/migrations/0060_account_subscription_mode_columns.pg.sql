-- 0060_account_subscription_mode_columns.pg.sql
--
-- PostgreSQL counterpart of 0060_account_subscription_mode_columns.d1.sql.

ALTER TABLE buyer_accounts ADD COLUMN IF NOT EXISTS mode VARCHAR(64);
ALTER TABLE buyer_accounts ADD COLUMN IF NOT EXISTS subscription_mode VARCHAR(64);

ALTER TABLE vendors ADD COLUMN IF NOT EXISTS mode VARCHAR(64);
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS subscription_mode VARCHAR(64);

ALTER TABLE organization ADD COLUMN IF NOT EXISTS mode VARCHAR(64);
ALTER TABLE organization ADD COLUMN IF NOT EXISTS subscription_mode VARCHAR(64);

ALTER TABLE "user" ADD COLUMN IF NOT EXISTS mode VARCHAR(64);
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS subscription_mode VARCHAR(64);

UPDATE buyer_accounts
   SET mode = CASE
         WHEN lower(coalesce(raw->>'mode', raw->>'sourcingMode', raw->>'subscriptionPlan', '')) IN ('mode_3', 'mode 3', 'version_3', 'premium') THEN 'Mode 3'
         WHEN lower(coalesce(raw->>'mode', raw->>'sourcingMode', raw->>'subscriptionPlan', '')) IN ('mode_2', 'mode 2', 'version_2') THEN 'Mode 2'
         WHEN lower(coalesce(raw->>'mode', raw->>'sourcingMode', raw->>'subscriptionPlan', '')) IN ('mode_1', 'mode 1', 'version_1') THEN 'Mode 1'
         WHEN lower(coalesce(raw->>'mode', raw->>'sourcingMode', raw->>'subscriptionPlan', '')) IN ('mode_0', 'mode 0', 'free_trial') THEN 'Mode 0'
         ELSE mode
       END,
       subscription_mode = CASE
         WHEN lower(coalesce(raw->>'subscriptionMode', raw->>'sourcingMode', raw->>'subscriptionPlan', raw->>'mode', '')) IN ('mode_3', 'mode 3', 'version_3', 'premium') THEN 'mode_3'
         WHEN lower(coalesce(raw->>'subscriptionMode', raw->>'sourcingMode', raw->>'subscriptionPlan', raw->>'mode', '')) IN ('mode_2', 'mode 2', 'version_2') THEN 'mode_2'
         WHEN lower(coalesce(raw->>'subscriptionMode', raw->>'sourcingMode', raw->>'subscriptionPlan', raw->>'mode', '')) IN ('mode_1', 'mode 1', 'version_1') THEN 'mode_1'
         WHEN lower(coalesce(raw->>'subscriptionMode', raw->>'sourcingMode', raw->>'subscriptionPlan', raw->>'mode', '')) IN ('mode_0', 'mode 0', 'free_trial') THEN 'mode_0'
         ELSE subscription_mode
       END
 WHERE mode IS NULL OR subscription_mode IS NULL;
