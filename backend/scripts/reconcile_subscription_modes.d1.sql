-- =============================================================================
-- Dynamic Subscription Plan <-> Sourcing Mode Reconciliation (Cloudflare D1)
-- =============================================================================
-- ZERO hardcoded IDs, emails, or organization names.
-- Strictly scoped per primary key (buyer_accounts.id, organization.uuid,
-- "user".org_uuid / "user".uuid). Never joins or updates by email or org name.
--
-- Usage:
--   1. Run Section 1 (read-only drift detection) FIRST to inspect all mismatches.
--   2. Only after reviewing the output, run Section 2 (idempotent UPDATEs).
--   3. Re-run Section 1 to confirm 0 mismatched rows remain.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- SECTION 1: Read-Only Drift Detection (Safe for Monitoring / Dry-Run)
-- -----------------------------------------------------------------------------
SELECT
  b.id AS buyer_account_id,
  json_extract(b.raw, '$.organizationId') AS org_uuid,
  json_extract(b.raw, '$.organizationName') AS organization_name,
  lower(COALESCE(json_extract(b.raw, '$.subscriptionPlan'), '')) AS plan,
  b.mode AS buyer_mode,
  b.subscription_mode AS buyer_sub_mode,
  json_extract(b.raw, '$.sourcingMode') AS raw_sourcing_mode,
  CASE lower(COALESCE(json_extract(b.raw, '$.subscriptionPlan'), ''))
    WHEN 'version_1' THEN 'Mode 1' WHEN 'v1' THEN 'Mode 1'
    WHEN 'version_2' THEN 'Mode 2' WHEN 'v2' THEN 'Mode 2'
    WHEN 'version_3' THEN 'Mode 3' WHEN 'v3' THEN 'Mode 3'
  END AS expected_mode,
  CASE lower(COALESCE(json_extract(b.raw, '$.subscriptionPlan'), ''))
    WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
    WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
    WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3'
  END AS expected_sub_mode,
  (SELECT pl.id FROM payment_links pl
    WHERE pl.payer_type = 'buyer'
      AND pl.buyer_account_id = b.id
      AND pl.status = 'PAID'
      AND COALESCE(json_extract(pl.raw, '$.activated'), 0) = 1
    ORDER BY pl.updated_at DESC, pl.created_at DESC
    LIMIT 1) AS latest_paid_link_id
FROM buyer_accounts b
WHERE lower(COALESCE(json_extract(b.raw, '$.subscriptionPlan'), '')) IN ('version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3')
  AND (
    COALESCE(b.mode, '') <> CASE lower(json_extract(b.raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'Mode 1' WHEN 'v1' THEN 'Mode 1'
      WHEN 'version_2' THEN 'Mode 2' WHEN 'v2' THEN 'Mode 2'
      WHEN 'version_3' THEN 'Mode 3' WHEN 'v3' THEN 'Mode 3' END
    OR COALESCE(b.subscription_mode, '') <> CASE lower(json_extract(b.raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
      WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
      WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3' END
    OR COALESCE(json_extract(b.raw, '$.sourcingMode'), '') <> CASE lower(json_extract(b.raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
      WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
      WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3' END
    OR COALESCE(json_extract(b.raw, '$.mode'), '') <> CASE lower(json_extract(b.raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'Mode 1' WHEN 'v1' THEN 'Mode 1'
      WHEN 'version_2' THEN 'Mode 2' WHEN 'v2' THEN 'Mode 2'
      WHEN 'version_3' THEN 'Mode 3' WHEN 'v3' THEN 'Mode 3' END
    OR COALESCE(json_extract(b.raw, '$.subscriptionMode'), '') <> CASE lower(json_extract(b.raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
      WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
      WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3' END
  );

-- -----------------------------------------------------------------------------
-- SECTION 2: Idempotent Dynamic Set-Based Reconciliation (EXECUTE AFTER REVIEW)
-- -----------------------------------------------------------------------------
-- 2a. Sync buyer_accounts (columns + JSON) from canonical paid subscriptionPlan
UPDATE buyer_accounts
SET
  mode = CASE lower(json_extract(raw, '$.subscriptionPlan'))
    WHEN 'version_1' THEN 'Mode 1' WHEN 'v1' THEN 'Mode 1'
    WHEN 'version_2' THEN 'Mode 2' WHEN 'v2' THEN 'Mode 2'
    WHEN 'version_3' THEN 'Mode 3' WHEN 'v3' THEN 'Mode 3'
  END,
  subscription_mode = CASE lower(json_extract(raw, '$.subscriptionPlan'))
    WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
    WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
    WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3'
  END,
  raw = json_set(
    raw,
    '$.mode', CASE lower(json_extract(raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'Mode 1' WHEN 'v1' THEN 'Mode 1'
      WHEN 'version_2' THEN 'Mode 2' WHEN 'v2' THEN 'Mode 2'
      WHEN 'version_3' THEN 'Mode 3' WHEN 'v3' THEN 'Mode 3' END,
    '$.subscriptionMode', CASE lower(json_extract(raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
      WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
      WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3' END,
    '$.sourcingMode', CASE lower(json_extract(raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
      WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
      WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3' END
  ),
  updated_at = CURRENT_TIMESTAMP
WHERE lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) IN ('version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3')
  AND (
    COALESCE(mode, '') <> CASE lower(json_extract(raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'Mode 1' WHEN 'v1' THEN 'Mode 1'
      WHEN 'version_2' THEN 'Mode 2' WHEN 'v2' THEN 'Mode 2'
      WHEN 'version_3' THEN 'Mode 3' WHEN 'v3' THEN 'Mode 3' END
    OR COALESCE(subscription_mode, '') <> CASE lower(json_extract(raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
      WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
      WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3' END
    OR COALESCE(json_extract(raw, '$.sourcingMode'), '') <> CASE lower(json_extract(raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
      WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
      WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3' END
    OR COALESCE(json_extract(raw, '$.mode'), '') <> CASE lower(json_extract(raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'Mode 1' WHEN 'v1' THEN 'Mode 1'
      WHEN 'version_2' THEN 'Mode 2' WHEN 'v2' THEN 'Mode 2'
      WHEN 'version_3' THEN 'Mode 3' WHEN 'v3' THEN 'Mode 3' END
    OR COALESCE(json_extract(raw, '$.subscriptionMode'), '') <> CASE lower(json_extract(raw, '$.subscriptionPlan'))
      WHEN 'version_1' THEN 'mode_1' WHEN 'v1' THEN 'mode_1'
      WHEN 'version_2' THEN 'mode_2' WHEN 'v2' THEN 'mode_2'
      WHEN 'version_3' THEN 'mode_3' WHEN 'v3' THEN 'mode_3' END
  );

-- 2b. Sync organization strictly by organization.uuid = buyer_accounts.raw.organizationId
UPDATE organization
SET
  mode = (
    SELECT b.mode FROM buyer_accounts b
    WHERE json_extract(b.raw, '$.organizationId') = organization.uuid
      AND lower(COALESCE(json_extract(b.raw, '$.subscriptionPlan'), '')) IN ('version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3')
    ORDER BY b.updated_at DESC
    LIMIT 1
  ),
  subscription_mode = (
    SELECT b.subscription_mode FROM buyer_accounts b
    WHERE json_extract(b.raw, '$.organizationId') = organization.uuid
      AND lower(COALESCE(json_extract(b.raw, '$.subscriptionPlan'), '')) IN ('version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3')
    ORDER BY b.updated_at DESC
    LIMIT 1
  ),
  last_modified_ts = CURRENT_TIMESTAMP
WHERE uuid IN (
  SELECT json_extract(raw, '$.organizationId')
  FROM buyer_accounts
  WHERE json_extract(raw, '$.organizationId') IS NOT NULL
    AND lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) IN ('version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3')
)
AND (
  COALESCE(mode, '') <> COALESCE((
    SELECT b.mode FROM buyer_accounts b
    WHERE json_extract(b.raw, '$.organizationId') = organization.uuid
      AND lower(COALESCE(json_extract(b.raw, '$.subscriptionPlan'), '')) IN ('version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3')
    ORDER BY b.updated_at DESC
    LIMIT 1
  ), COALESCE(mode, ''))
  OR COALESCE(subscription_mode, '') <> COALESCE((
    SELECT b.subscription_mode FROM buyer_accounts b
    WHERE json_extract(b.raw, '$.organizationId') = organization.uuid
      AND lower(COALESCE(json_extract(b.raw, '$.subscriptionPlan'), '')) IN ('version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3')
    ORDER BY b.updated_at DESC
    LIMIT 1
  ), COALESCE(subscription_mode, ''))
);

-- 2c. Sync "user" strictly by "user".org_uuid = organization.uuid (NEVER by email)
UPDATE "user"
SET
  mode = (
    SELECT o.mode FROM organization o
    WHERE o.uuid = "user".org_uuid
    LIMIT 1
  ),
  subscription_mode = (
    SELECT o.subscription_mode FROM organization o
    WHERE o.uuid = "user".org_uuid
    LIMIT 1
  ),
  last_modified_ts = CURRENT_TIMESTAMP
WHERE org_uuid IN (
  SELECT json_extract(raw, '$.organizationId')
  FROM buyer_accounts
  WHERE json_extract(raw, '$.organizationId') IS NOT NULL
    AND lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) IN ('version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3')
)
AND (
  COALESCE(mode, '') <> COALESCE((SELECT o.mode FROM organization o WHERE o.uuid = "user".org_uuid LIMIT 1), COALESCE(mode, ''))
  OR COALESCE(subscription_mode, '') <> COALESCE((SELECT o.subscription_mode FROM organization o WHERE o.uuid = "user".org_uuid LIMIT 1), COALESCE(subscription_mode, ''))
);
