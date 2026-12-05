-- 0054_drop_outreach_account_type_index.pg.sql
--
-- PostgreSQL parity with 0054_drop_outreach_account_type_index.d1.sql. Migration 0053 added this
-- index for the directory KPI outreach analytics query, which is removed; no other query uses it.
DROP INDEX IF EXISTS idx_payment_dues_comm_account_type_lower;
