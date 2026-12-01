-- 0041_vendor_subscribed_partial_index.d1.sql
--
-- Partial index covering only paid/subscribed vendors so seller directory KPI
-- stats and subscriptionOnly vendor listings count/fetch subscribed suppliers
-- without scanning all 600k+ rows in the vendors table.
-- The WHERE predicate matches PAID_VENDOR_SQL_D1 in directoryKPIQueries.js.
CREATE INDEX IF NOT EXISTS idx_vendors_subscribed ON vendors (created_at DESC)
  WHERE ((json_extract(raw, '$.subscriptionPlan') IS NOT NULL AND lower(json_extract(raw, '$.subscriptionPlan')) NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR (json_extract(raw, '$.subscribedPlan') IS NOT NULL AND lower(json_extract(raw, '$.subscribedPlan')) NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR (json_extract(raw, '$.plan') IS NOT NULL AND lower(json_extract(raw, '$.plan')) NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR json_extract(raw, '$.isSubscribed') = 1 OR json_extract(raw, '$.isSubscribed') = 'true');
