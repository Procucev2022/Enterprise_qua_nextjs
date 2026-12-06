-- 0054_drop_outreach_account_type_index.d1.sql
--
-- Migration 0053 added this index for the directory KPI outreach analytics, which read every
-- payment_dues_communications row on each buyer and seller KPI request. No screen showed those
-- figures, so that query is removed. No other query uses the index: the communications list
-- filters on account_type OR metadata.entityType, which SQLite cannot answer from it. Dropping it
-- removes an index write from every recorded communication.
DROP INDEX IF EXISTS idx_payment_dues_comm_account_type_lower;
