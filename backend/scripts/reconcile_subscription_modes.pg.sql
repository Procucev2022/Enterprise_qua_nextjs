-- =============================================================================
-- Dynamic Subscription Plan <-> Sourcing Mode Reconciliation (PostgreSQL)
-- =============================================================================
-- PostgreSQL counterpart of reconcile_subscription_modes.d1.sql.
-- ZERO hardcoded IDs, emails, or organization names.
-- Strictly scoped per primary key (buyer_accounts.id, organization.uuid,
-- "user".org_uuid). Never joins or updates by email or organization name.
-- =============================================================================

-- SECTION 1: Read-Only Drift Detection
SELECT
  b.id AS buyer_account_id,
  b.raw->>'organizationId' AS org_uuid,
  b.raw->>'organizationName' AS organization_name,
  lower(COALESCE(b.raw->>'subscriptionPlan', '')) AS plan,
  b.mode AS buyer_mode,
  b.subscription_mode AS buyer_sub_mode,
  b.raw->>'sourcingMode' AS raw_sourcing_mode,
  CASE lower(COALESCE(b.raw->>'subscriptionPlan', ''))
    WHEN 'version_1' THEN 'Mode 1' WHEN 'v1' THEN 'Mode 1'
    WHEN 'version_2' THEN 'Mode 2' WHEN 'v2' THEN 'Mode 2'
    WHEN 'version_3' THEN 'Mode 3' WHEN 'v3' THEN 'Mode 3'
  END AS expected_mode,
  CASE lower(COALESCE(b.raw->>'subscriptionPlan', ''))
    WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
    WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
    WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3'
  END AS expected_sub_mode
FROM buyer_accounts b
WHERE lower(COALESCE(b.raw->>'subscriptionPlan', '')) IN ('version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3')
  AND (
    COALESCE(b.mode, '') <> CASE lower(b.raw->>'subscriptionPlan')
      WHEN 'version_1' THEN 'Mode 1' WHEN 'v1' THEN 'Mode 1'
      WHEN 'version_2' THEN 'Mode 2' WHEN 'v2' THEN 'Mode 2'
      WHEN 'version_3' THEN 'Mode 3' WHEN 'v3' THEN 'Mode 3' END
    OR COALESCE(b.subscription_mode, '') <> CASE lower(b.raw->>'subscriptionPlan')
      WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
      WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
      WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3' END
    OR COALESCE(b.raw->>'sourcingMode', '') <> CASE lower(b.raw->>'subscriptionPlan')
      WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
      WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
      WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3' END
  );

-- SECTION 2: Idempotent Dynamic Set-Based Reconciliation (EXECUTE AFTER REVIEW)
WITH target_buyers AS (
  SELECT
    id,
    raw->>'organizationId' AS org_uuid,
    CASE lower(raw->>'subscriptionPlan')
      WHEN 'version_1' THEN 'Mode 1' WHEN 'v1' THEN 'Mode 1'
      WHEN 'version_2' THEN 'Mode 2' WHEN 'v2' THEN 'Mode 2'
      WHEN 'version_3' THEN 'Mode 3' WHEN 'v3' THEN 'Mode 3'
    END AS expected_mode,
    CASE lower(raw->>'subscriptionPlan')
      WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
      WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
      WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3'
    END AS expected_sub_mode
  FROM buyer_accounts
  WHERE lower(COALESCE(raw->>'subscriptionPlan', '')) IN ('version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3')
)
UPDATE buyer_accounts b
SET
  mode = t.expected_mode,
  subscription_mode = t.expected_sub_mode,
  raw = jsonb_set(
    jsonb_set(
      jsonb_set(b.raw, '{mode}', to_jsonb(t.expected_mode::text), true),
      '{subscriptionMode}', to_jsonb(t.expected_sub_mode::text), true
    ),
    '{sourcingMode}', to_jsonb(t.expected_sub_mode::text), true
  ),
  updated_at = now()
FROM target_buyers t
WHERE b.id = t.id
  AND (
    COALESCE(b.mode, '') <> t.expected_mode
    OR COALESCE(b.subscription_mode, '') <> t.expected_sub_mode
    OR COALESCE(b.raw->>'sourcingMode', '') <> t.expected_sub_mode
    OR COALESCE(b.raw->>'mode', '') <> t.expected_mode
    OR COALESCE(b.raw->>'subscriptionMode', '') <> t.expected_sub_mode
  );

UPDATE organization o
SET
  mode = b.mode,
  subscription_mode = b.subscription_mode,
  last_modified_ts = now()
FROM (
  SELECT DISTINCT ON (raw->>'organizationId')
    raw->>'organizationId' AS org_uuid,
    mode,
    subscription_mode
  FROM buyer_accounts
  WHERE raw->>'organizationId' IS NOT NULL
    AND lower(COALESCE(raw->>'subscriptionPlan', '')) IN ('version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3')
  ORDER BY raw->>'organizationId', updated_at DESC
) b
WHERE o.uuid = b.org_uuid
  AND (
    COALESCE(o.mode, '') <> COALESCE(b.mode, '')
    OR COALESCE(o.subscription_mode, '') <> COALESCE(b.subscription_mode, '')
  );

UPDATE "user" u
SET
  mode = o.mode,
  subscription_mode = o.subscription_mode,
  last_modified_ts = now()
FROM organization o
WHERE u.org_uuid = o.uuid
  AND o.uuid IN (
    SELECT raw->>'organizationId'
    FROM buyer_accounts
    WHERE raw->>'organizationId' IS NOT NULL
      AND lower(COALESCE(raw->>'subscriptionPlan', '')) IN ('version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3')
  )
  AND (
    COALESCE(u.mode, '') <> COALESCE(o.mode, '')
    OR COALESCE(u.subscription_mode, '') <> COALESCE(o.subscription_mode, '')
  );
