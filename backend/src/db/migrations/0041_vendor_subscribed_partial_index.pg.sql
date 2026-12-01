-- 0041_vendor_subscribed_partial_index.pg.sql
--
-- PostgreSQL counterpart of 0041_vendor_subscribed_partial_index.d1.sql.
CREATE INDEX IF NOT EXISTS idx_vendors_subscribed ON vendors (created_at DESC)
  WHERE ((raw->>'subscriptionPlan' IS NOT NULL AND lower(raw->>'subscriptionPlan') NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR (raw->>'subscribedPlan' IS NOT NULL AND lower(raw->>'subscribedPlan') NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR (raw->>'plan' IS NOT NULL AND lower(raw->>'plan') NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR raw->>'isSubscribed' = 'true');
