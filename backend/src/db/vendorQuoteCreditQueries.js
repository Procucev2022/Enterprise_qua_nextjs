const pool = require('./pool');
const d1Bridge = require('./d1Bridge');
const { queryCache } = require('./queryCache');
const { logger } = require('../services/loggerService');
const { RFQ_MODES, normalizeSourcingMode } = require('../config/constants');

function normalizeRfqIdentifier(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim().toLowerCase();
}

function listContainsRfq(list, rfqId, rfqNumber = null) {
  if (!Array.isArray(list) || list.length === 0) return false;
  const normId = normalizeRfqIdentifier(rfqId);
  const normNum = normalizeRfqIdentifier(rfqNumber);
  return list.some((entry) => {
    const normalizedEntry = normalizeRfqIdentifier(entry);
    return Boolean(
      normalizedEntry &&
      ((normId && normalizedEntry === normId) || (normNum && normalizedEntry === normNum))
    );
  });
}

function resolveModeCreditPolicy(sourcingMode) {
  const mode = normalizeSourcingMode(sourcingMode);
  const isMode0 = mode === RFQ_MODES.MODE_0;
  const isMode2 = mode === RFQ_MODES.MODE_2;
  const isMode3 = mode === RFQ_MODES.MODE_3;
  return {
    mode: mode || RFQ_MODES.MODE_1,
    isMode0,
    isMode2,
    isMode3,
    chargeSubscribedVendors: isMode0 || isMode2 || isMode3,
    ignoreBuyerMapping: isMode0,
    ignoreInvitations: isMode0 || isMode2 || isMode3,
  };
}
const {
  VENDOR_FREE_CREDITS_LIMIT,
  VENDOR_PLAN_RFQ_QUOTA,
  hasUnlimitedQuoteAccess,
  clearDummyPanFields,
} = require('../config/constants');

function parseVendorRaw(raw) {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        delete parsed.tempPassword;
        clearDummyPanFields(parsed);
        return parsed;
      }
      return {};
    } catch (error) {
      const parseError = new Error('Persisted vendor profile contains invalid JSON.');
      parseError.code = 'INVALID_VENDOR_RECORD';
      parseError.cause = error;
      throw parseError;
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const normalized = { ...raw };
    delete normalized.tempPassword;
    clearDummyPanFields(normalized);
    return normalized;
  }
  return {};
}

function evaluateQuoteCreditState(vendor, isBuyerMapped, isResubmission = false, alreadyUnlocked, options = {}) {
  const policy = resolveModeCreditPolicy(options.sourcingMode);
  const effectiveBuyerMapped = policy.ignoreBuyerMapping ? false : Boolean(isBuyerMapped);
  const plan = String(vendor.subscriptionPlan || 'premium').trim().toLowerCase();
  const unlimited = hasUnlimitedQuoteAccess(vendor);
  const basePlanQuota = unlimited ? undefined : VENDOR_PLAN_RFQ_QUOTA[plan];
  const planQuota = basePlanQuota !== undefined
    ? basePlanQuota + Math.max(0, Number(vendor.bonusRfqCredits) || 0)
    : undefined;
  const downloadsUsed = Math.max(0, Number(vendor.rfqDownloadsUsed) || 0);
  const isGenericSubscribed = Boolean(
    vendor.isSubscribed === true ||
    vendor.subscriptionStatus === 'active'
  );
  const isNonCapped = planQuota === undefined && (unlimited || isGenericSubscribed);

  const rawCurrent = Number(vendor.freeQuotationCredits ?? vendor.freeRfqDownloadCredits ?? VENDOR_FREE_CREDITS_LIMIT);
  const freeBalance = Number.isFinite(rawCurrent) ? Math.max(0, rawCurrent) : 0;

  let balance;
  if (unlimited) {
    balance = 999999;
  } else if (planQuota !== undefined) {
    balance = Math.max(0, planQuota - downloadsUsed);
  } else {
    balance = freeBalance;
  }

  const resolvedUnlocked = alreadyUnlocked !== undefined
    ? Boolean(alreadyUnlocked)
    : (options.rfqId ? listContainsRfq(vendor.unlockedRfqIds, options.rfqId, options.rfqNumber) : undefined);
  const alreadySatisfied = Boolean(isResubmission || options.alreadyQuoted || resolvedUnlocked === true);
  const isExemptSubscription = !policy.chargeSubscribedVendors && (unlimited || isGenericSubscribed);

  let shouldCharge;
  if (effectiveBuyerMapped || alreadySatisfied || isExemptSubscription) {
    shouldCharge = false;
  } else if (planQuota !== undefined) {
    // For Connect/Select plans: charge 1 quota credit if not already unlocked.
    // If alreadyUnlocked is not passed (and no rfqId to check unlockedRfqIds), do not charge.
    shouldCharge = resolvedUnlocked === false;
  } else {
    shouldCharge = true;
  }

  const hasSufficientBalance = planQuota !== undefined
    ? balance > 0
    : (isNonCapped || freeBalance > 0);
  const eligible = Boolean(effectiveBuyerMapped || alreadySatisfied || hasSufficientBalance);

  return {
    balance,
    freeBalance,
    downloadsUsed,
    plan,
    planQuota,
    unlimited,
    isGenericSubscribed,
    isNonCapped,
    effectiveBuyerMapped,
    alreadyUnlocked: Boolean(resolvedUnlocked),
    alreadySatisfied,
    eligible,
    shouldCharge,
    mode: policy.mode,
    chargeSubscribedVendors: policy.chargeSubscribedVendors,
  };
}

function quoteCreditState(vendor, isBuyerMapped, isResubmission = false, alreadyUnlocked, options = {}) {
  const { balance, shouldCharge } = evaluateQuoteCreditState(
    vendor,
    isBuyerMapped,
    isResubmission,
    alreadyUnlocked,
    options
  );
  return { balance, shouldCharge };
}

function includesId(values, id) {
  return listContainsRfq(values, id, null);
}

function buildQuotedVendor(vendor, { rfqId, rfqNumber, charged, effectiveBalance = null, sourcingMode = null }) {
  const quotedRfqIds = Array.isArray(vendor.quotedRfqIds) ? [...vendor.quotedRfqIds] : [];
  if (!includesId(quotedRfqIds, rfqId)) quotedRfqIds.push(String(rfqId));
  const unlockedRfqIds = Array.isArray(vendor.unlockedRfqIds) ? [...vendor.unlockedRfqIds] : [];
  if (!includesId(unlockedRfqIds, rfqId)) unlockedRfqIds.push(String(rfqId));
  if (rfqNumber && !includesId(unlockedRfqIds, rfqNumber)) unlockedRfqIds.push(String(rfqNumber));

  const state = evaluateQuoteCreditState(vendor, false, false, false, { sourcingMode, rfqId, rfqNumber });
  const updated = {
    ...vendor,
    quotedRfqIds,
    unlockedRfqIds,
  };

  if (state.planQuota !== undefined) {
    const downloadsUsed = Math.max(0, Number(vendor.rfqDownloadsUsed) || 0) + (charged ? 1 : 0);
    updated.rfqDownloadsUsed = downloadsUsed;
  } else if (state.isNonCapped) {
    if (charged) {
      updated.rfqDownloadsUsed = (Number(vendor.rfqDownloadsUsed) || 0) + 1;
      updated.freeCreditsUsed = (Number(vendor.freeCreditsUsed) || 0) + 1;
      if (vendor.freeQuotationCredits !== undefined || vendor.freeRfqDownloadCredits !== undefined) {
        const baseBalance = effectiveBalance !== null ? effectiveBalance : state.freeBalance;
        const nextBalance = Math.max(0, baseBalance - 1);
        updated.freeQuotationCredits = nextBalance;
        updated.freeRfqDownloadCredits = nextBalance;
      }
    }
  } else {
    const baseBalance = effectiveBalance !== null ? effectiveBalance : state.balance;
    const nextBalance = Math.max(0, baseBalance - (charged ? 1 : 0));
    updated.freeQuotationCredits = nextBalance;
    updated.freeRfqDownloadCredits = nextBalance;
    if (charged) {
      updated.freeCreditsUsed = (Number(vendor.freeCreditsUsed) || 0) + 1;
      updated.rfqDownloadsUsed = (Number(vendor.rfqDownloadsUsed) || 0) + 1;
    }
  }
  return updated;
}

async function recordVendorQuoteCreditInPostgres(options) {
  const { vendorId, rfqId, rfqNumber, transactionId, idempotencyKey, isBuyerMapped, sourcingMode } = options;
  return pool.withTransaction(async (client) => {
    const vendorResult = await client.query(
      `SELECT raw,
         (SELECT COUNT(*) FROM vendor_credit_transactions WHERE vendor_id = $1) AS ledger_count,
         (SELECT COALESCE(SUM(amount), 0) FROM vendor_credit_transactions WHERE vendor_id = $1) AS ledger_balance
       FROM vendors WHERE id = $1 FOR UPDATE`,
      [vendorId]
    );
    if (!vendorResult.rows?.[0]) return null;
    const vendorRow = vendorResult.rows[0];
    const vendor = parseVendorRaw(vendorRow.raw);
    const existingLedger = await client.query(
      'SELECT * FROM vendor_credit_transactions WHERE idempotency_key = $1 LIMIT 1',
      [idempotencyKey]
    );
    if (existingLedger.rows?.[0] || listContainsRfq(vendor.quotedRfqIds, rfqId, rfqNumber)) {
      return { vendor, alreadyQuoted: true, creditCharged: 0 };
    }

    const alreadyUnlocked = listContainsRfq(vendor.unlockedRfqIds, rfqId, rfqNumber);
    const state = evaluateQuoteCreditState(vendor, isBuyerMapped, options.isResubmission, alreadyUnlocked, {
      sourcingMode,
      rfqId,
      rfqNumber,
    });
    let effectiveBalance = state.balance;
    let ledgerBalance = null;
    if (state.shouldCharge && state.planQuota === undefined && !state.isNonCapped) {
      if (Number(vendorRow.ledger_count || 0) > 0) {
        ledgerBalance = Math.max(0, Number(vendorRow.ledger_balance) || 0);
        effectiveBalance = ledgerBalance;
      }
    }
    if (state.shouldCharge && !state.isNonCapped && effectiveBalance <= 0) {
      return { vendor, creditsExhausted: true, freeCreditsRemaining: 0 };
    }
    const creditCharged = state.shouldCharge ? 1 : 0;
    const updatedVendor = buildQuotedVendor(vendor, {
      rfqId,
      rfqNumber,
      charged: creditCharged,
      effectiveBalance: ledgerBalance,
      sourcingMode,
    });
    const savedVendorResult = await client.query(
      'UPDATE vendors SET raw = $2::jsonb, updated_at = now() WHERE id = $1 RETURNING raw',
      [vendorId, JSON.stringify(updatedVendor)]
    );
    if (!savedVendorResult.rows?.[0]) throw new Error('Vendor quote credit update returned no persisted row.');
    const savedVendor = parseVendorRaw(savedVendorResult.rows[0].raw);
    const shouldSeedInitial = Boolean(
      creditCharged && state.planQuota === undefined && !state.isNonCapped && Number(vendorRow.ledger_count || 0) === 0
    );
    const initialAlloc = Math.max(0, Number(VENDOR_FREE_CREDITS_LIMIT));
    const ledgerResult = shouldSeedInitial && initialAlloc > 0
      ? await client.query(
          `WITH seed_init AS (
             INSERT INTO vendor_credit_transactions
               (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at)
             SELECT $6, $2, NULL, 'INITIAL_ALLOCATION', $7, $7, $6,
               COALESCE(v.created_at, now() - interval '1 second')
             FROM vendors v
             WHERE v.id = $2
               AND NOT EXISTS (SELECT 1 FROM vendor_credit_transactions WHERE vendor_id = $2 AND transaction_type = 'INITIAL_ALLOCATION')
             ON CONFLICT (idempotency_key) DO NOTHING
           )
           INSERT INTO vendor_credit_transactions
             (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at)
           VALUES (
             $1, $2, $3, 'RFQ_QUOTE', $4,
             GREATEST(0, COALESCE((SELECT SUM(amount) FROM vendor_credit_transactions WHERE vendor_id = $2), 0) + $4),
             $5, now()
           )
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING *`,
          [transactionId, vendorId, rfqId, -creditCharged, idempotencyKey, `init-${vendorId}`, initialAlloc]
        )
      : await client.query(
          `INSERT INTO vendor_credit_transactions
            (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at)
           VALUES (
             $1, $2, $3, 'RFQ_QUOTE', $4,
             GREATEST(0, COALESCE((SELECT SUM(amount) FROM vendor_credit_transactions WHERE vendor_id = $2), 0) + $4),
             $5, now()
           )
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING *`,
          [transactionId, vendorId, rfqId, -creditCharged, idempotencyKey]
        );
    if (!ledgerResult.rows?.[0]) throw new Error('Vendor quote credit ledger was not recorded with the balance update.');
    return { vendor: savedVendor, transaction: ledgerResult.rows[0], alreadyQuoted: false, creditCharged };
  });
}

const D1_UNLIMITED_QUOTES = `(
  COALESCE(json_extract(raw, '$.unlimitedQuoteSubmissions'), 0) = 1 OR
  COALESCE(json_extract(raw, '$.unlimitedQuotes'), 0) = 1 OR
  COALESCE(json_extract(raw, '$.unlimitedAccess'), 0) = 1 OR
  COALESCE(json_extract(raw, '$.isUnlimited'), 0) = 1 OR
  lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) = 'unlimited'
)`;
const D1_GENERIC_SUBSCRIBED = `(
  lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) NOT IN ('connect', 'select') AND (
    COALESCE(json_extract(raw, '$.isSubscribed'), 0) = 1 OR
    lower(COALESCE(json_extract(raw, '$.subscriptionStatus'), '')) = 'active'
  )
)`;
const D1_NON_CAPPED = `(${D1_UNLIMITED_QUOTES} OR ${D1_GENERIC_SUBSCRIBED})`;
const D1_BALANCE = `CASE
  WHEN lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) = 'select' THEN MAX(0, 100 + COALESCE(CAST(json_extract(raw, '$.bonusRfqCredits') AS INTEGER), 0) - CAST(COALESCE(json_extract(raw, '$.rfqDownloadsUsed'), 0) AS INTEGER))
  WHEN lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) = 'connect' THEN MAX(0, 50 + COALESCE(CAST(json_extract(raw, '$.bonusRfqCredits') AS INTEGER), 0) - CAST(COALESCE(json_extract(raw, '$.rfqDownloadsUsed'), 0) AS INTEGER))
  ELSE MAX(0, CAST(COALESCE(
    json_extract(raw, '$.freeQuotationCredits'),
    json_extract(raw, '$.freeRfqDownloadCredits'),
    ${VENDOR_FREE_CREDITS_LIMIT}
  ) AS INTEGER))
END`;
const D1_EFFECTIVE_BALANCE = `(CASE
  WHEN lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) IN ('connect', 'select') THEN ${D1_BALANCE}
  WHEN EXISTS (SELECT 1 FROM vendor_credit_transactions WHERE vendor_id = $1)
    THEN MAX(0, COALESCE((SELECT SUM(amount) FROM vendor_credit_transactions WHERE vendor_id = $1), 0))
  ELSE ${D1_BALANCE}
END)`;
const D1_ALREADY_UNLOCKED = `EXISTS (
  SELECT 1 FROM json_each(CASE
    WHEN json_type(raw, '$.unlockedRfqIds') = 'array' THEN json_extract(raw, '$.unlockedRfqIds')
    ELSE '[]'
  END) unlocked WHERE lower(trim(CAST(unlocked.value AS TEXT))) = lower(trim(CAST($2 AS TEXT))) OR ($3 IS NOT NULL AND lower(trim(CAST(unlocked.value AS TEXT))) = lower(trim(CAST($3 AS TEXT))))
)`;
const D1_ALREADY_QUOTED = `EXISTS (
  SELECT 1 FROM json_each(CASE
    WHEN json_type(raw, '$.quotedRfqIds') = 'array' THEN json_extract(raw, '$.quotedRfqIds')
    ELSE '[]'
  END) quoted WHERE lower(trim(CAST(quoted.value AS TEXT))) = lower(trim(CAST($2 AS TEXT))) OR ($3 IS NOT NULL AND lower(trim(CAST(quoted.value AS TEXT))) = lower(trim(CAST($3 AS TEXT))))
)`;
const D1_CHARGE = `(CASE WHEN $6 = 1 OR $7 = 1 OR ($8 = 0 AND ${D1_NON_CAPPED}) OR ${D1_ALREADY_UNLOCKED} OR ${D1_ALREADY_QUOTED} THEN 0 ELSE 1 END)`;

function makeD1VendorQuoteCreditStatements(options) {
  const { vendorId, rfqId, rfqNumber, transactionId, idempotencyKey, isBuyerMapped, sourcingMode } = options;
  const policy = resolveModeCreditPolicy(sourcingMode);
  const effectiveBuyerMappedFlag = policy.ignoreBuyerMapping ? 0 : (isBuyerMapped ? 1 : 0);
  const chargeSubscribedFlag = policy.chargeSubscribedVendors ? 1 : 0;
  const params = [vendorId, rfqId, rfqNumber || null, transactionId, idempotencyKey, effectiveBuyerMappedFlag, options.isResubmission ? 1 : 0, chargeSubscribedFlag];
  return {
    params,
    statements: [
      { text: 'SELECT raw FROM vendors WHERE id = $1 LIMIT 1', params },
      { text: 'SELECT * FROM vendor_credit_transactions WHERE idempotency_key = $5 LIMIT 1', params },
      {
        text: `UPDATE vendors SET raw = json_set(
          raw,
          '$.freeQuotationCredits', CASE
            WHEN ${D1_CHARGE} = 1 AND lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) NOT IN ('connect', 'select') THEN
              CASE
                WHEN ${D1_NON_CAPPED} AND json_extract(raw, '$.freeQuotationCredits') IS NULL AND json_extract(raw, '$.freeRfqDownloadCredits') IS NULL THEN json_extract(raw, '$.freeQuotationCredits')
                WHEN ${D1_NON_CAPPED} THEN MAX(0, CAST(COALESCE(json_extract(raw, '$.freeQuotationCredits'), json_extract(raw, '$.freeRfqDownloadCredits'), 0) AS INTEGER) - 1)
                ELSE MAX(0, ${D1_EFFECTIVE_BALANCE} - 1)
              END
            WHEN lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) NOT IN ('connect', 'select') AND NOT ${D1_NON_CAPPED} THEN ${D1_EFFECTIVE_BALANCE}
            ELSE json_extract(raw, '$.freeQuotationCredits')
          END,
          '$.freeRfqDownloadCredits', CASE
            WHEN ${D1_CHARGE} = 1 AND lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) NOT IN ('connect', 'select') THEN
              CASE
                WHEN ${D1_NON_CAPPED} AND json_extract(raw, '$.freeQuotationCredits') IS NULL AND json_extract(raw, '$.freeRfqDownloadCredits') IS NULL THEN json_extract(raw, '$.freeRfqDownloadCredits')
                WHEN ${D1_NON_CAPPED} THEN MAX(0, CAST(COALESCE(json_extract(raw, '$.freeQuotationCredits'), json_extract(raw, '$.freeRfqDownloadCredits'), 0) AS INTEGER) - 1)
                ELSE MAX(0, ${D1_EFFECTIVE_BALANCE} - 1)
              END
            WHEN lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) NOT IN ('connect', 'select') AND NOT ${D1_NON_CAPPED} THEN ${D1_EFFECTIVE_BALANCE}
            ELSE json_extract(raw, '$.freeRfqDownloadCredits')
          END,
          '$.rfqDownloadsUsed', COALESCE(CAST(json_extract(raw, '$.rfqDownloadsUsed') AS INTEGER), 0) + CASE WHEN ${D1_CHARGE} = 1 THEN 1 ELSE 0 END,
          '$.quotedRfqIds', json(CASE
            WHEN json_type(raw, '$.quotedRfqIds') = 'array' THEN (
              SELECT json_group_array(value) FROM (
                SELECT value FROM json_each(json_extract(raw, '$.quotedRfqIds'))
                UNION SELECT $2
              )
            )
            ELSE json_array($2)
          END),
          '$.unlockedRfqIds', json(CASE
            WHEN json_type(raw, '$.unlockedRfqIds') = 'array' THEN (
              SELECT json_group_array(value) FROM (
                SELECT value FROM json_each(json_extract(raw, '$.unlockedRfqIds'))
                UNION SELECT $2
                UNION SELECT $3 WHERE $3 IS NOT NULL
              )
            )
            WHEN $3 IS NULL THEN json_array($2)
            ELSE json_array($2, $3)
          END)
        ), updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
          AND NOT EXISTS (SELECT 1 FROM vendor_credit_transactions WHERE idempotency_key = $5)
          AND NOT (${D1_ALREADY_QUOTED})
          AND (${D1_CHARGE} = 0 OR ${D1_NON_CAPPED} OR ${D1_EFFECTIVE_BALANCE} > 0)
        RETURNING raw`, params,
      },
      {
        text: `INSERT INTO vendor_credit_transactions
          (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at)
         SELECT $4, $1, $2, 'RFQ_QUOTE',
           CASE WHEN ${D1_CHARGE} = 1 THEN -1 ELSE 0 END,
           MAX(0, COALESCE((SELECT SUM(amount) FROM vendor_credit_transactions WHERE vendor_id = $1), 0) + CASE WHEN ${D1_CHARGE} = 1 THEN -1 ELSE 0 END),
           $5, CURRENT_TIMESTAMP
         FROM vendors WHERE id = $1 AND changes() > 0
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING *`, params,
      },
      { text: 'SELECT raw FROM vendors WHERE id = $1 LIMIT 1', params },
      { text: 'SELECT * FROM vendor_credit_transactions WHERE idempotency_key = $5 LIMIT 1', params },
      {
        text: `INSERT INTO vendor_credit_transactions
          (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at)
         SELECT 'init-' || $1, $1, NULL, 'INITIAL_ALLOCATION',
           ${VENDOR_FREE_CREDITS_LIMIT},
           ${VENDOR_FREE_CREDITS_LIMIT},
           'init-' || $1,
           COALESCE(created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 second'))
         FROM vendors
         WHERE id = $1
           AND ${D1_CHARGE} = 1
           AND NOT ${D1_NON_CAPPED}
           AND lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) NOT IN ('connect', 'select')
           AND NOT EXISTS (SELECT 1 FROM vendor_credit_transactions WHERE vendor_id = $1 AND transaction_type = 'INITIAL_ALLOCATION')
           AND EXISTS (SELECT 1 FROM vendor_credit_transactions WHERE idempotency_key = $5)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        params,
      },
    ],
  };
}

async function recordVendorQuoteCreditInD1(options, binding) {
  const { statements } = makeD1VendorQuoteCreditStatements(options);
  const startedAt = Date.now();
  const results = await d1Bridge.batchD1(binding, statements);
  const durationMs = Date.now() - startedAt;
  pool.queryAuditor.auditQuery('SELECT vendor quote credit state; UPDATE vendors; INSERT vendor_credit_transactions', [], durationMs, false);

  const initialVendorRow = results[0]?.rows?.[0];
  if (!initialVendorRow) return null;
  const initialVendor = parseVendorRaw(initialVendorRow.raw);
  if (results[1]?.rows?.[0] || listContainsRfq(initialVendor.quotedRfqIds, options.rfqId, options.rfqNumber)) {
    return { vendor: initialVendor, alreadyQuoted: true, creditCharged: 0 };
  }
  const savedRow = results[2]?.rows?.[0];
  const finalVendor = parseVendorRaw(results[4]?.rows?.[0]?.raw || savedRow?.raw || initialVendor);
  if (!savedRow) {
    const state = evaluateQuoteCreditState(finalVendor, options.isBuyerMapped, options.isResubmission, undefined, {
      sourcingMode: options.sourcingMode,
      rfqId: options.rfqId,
      rfqNumber: options.rfqNumber,
    });
    if (state.shouldCharge && !state.isNonCapped && state.balance <= 0) {
      return { vendor: finalVendor, creditsExhausted: true, freeCreditsRemaining: state.balance };
    }
    if (results[5]?.rows?.[0] || listContainsRfq(finalVendor.quotedRfqIds, options.rfqId, options.rfqNumber)) {
      return { vendor: finalVendor, alreadyQuoted: true, creditCharged: 0 };
    }
    throw new Error('D1 vendor quote credit update did not return a persisted row.');
  }
  const transaction = results[3]?.rows?.[0] || results[5]?.rows?.[0];
  if (!transaction) throw new Error('D1 vendor quote credit ledger was not recorded with the balance update.');
  return { vendor: finalVendor, transaction, alreadyQuoted: false, creditCharged: Number(transaction.amount) < 0 ? 1 : 0 };
}

async function recordVendorQuoteCreditInDB(options) {
  if (!pool.hasStorage()) return null;
  const required = ['vendorId', 'rfqId', 'transactionId', 'idempotencyKey'];
  if (!options || required.some((key) => !options[key])) {
    const error = new Error('Vendor quote credit requires vendor, RFQ, and idempotency identifiers.');
    error.statusCode = 400;
    error.code = 'INVALID_VENDOR_QUOTE_CREDIT';
    throw error;
  }
  const binding = d1Bridge.getD1Binding();
  if (binding) {
    try {
      const result = await recordVendorQuoteCreditInD1(options, binding);
      queryCache.invalidate('vendor_credits');
      queryCache.invalidate('vendors');
      return result;
    } catch (error) {
      logger.error('Atomic D1 vendor quotation credit update failed', { error, vendorId: options.vendorId, rfqId: options.rfqId }, 'VENDOR_QUOTE_CREDIT');
      throw error;
    }
  }
  if (d1Bridge.getD1HttpClient()) {
    const error = new Error('Vendor quotation credits require PostgreSQL transactions or a Workers D1 atomic batch.');
    error.statusCode = 503;
    error.code = 'ATOMIC_PERSISTENCE_REQUIRED';
    logger.error('Vendor quote credit update rejected by the non-atomic D1 HTTP adapter', { error, vendorId: options.vendorId, rfqId: options.rfqId }, 'VENDOR_QUOTE_CREDIT');
    throw error;
  }
  try {
    const startedAt = Date.now();
    const result = await recordVendorQuoteCreditInPostgres(options);
    const durationMs = Date.now() - startedAt;
    pool.queryAuditor.auditQuery('SELECT vendors FOR UPDATE; UPDATE vendors; INSERT vendor_credit_transactions', [], durationMs, false);
    queryCache.invalidate('vendor_credits');
    queryCache.invalidate('vendors');
    logger.info('PostgreSQL vendor quotation credit transaction completed', { vendorId: options.vendorId, rfqId: options.rfqId, durationMs }, 'VENDOR_QUOTE_CREDIT');
    return result;
  } catch (error) {
    logger.error('Atomic PostgreSQL vendor quotation credit update failed', { error, vendorId: options.vendorId, rfqId: options.rfqId }, 'VENDOR_QUOTE_CREDIT');
    throw error;
  }
}

module.exports = {
  recordVendorQuoteCreditInDB,
  makeD1VendorQuoteCreditStatements,
  quoteCreditState,
  evaluateQuoteCreditState,
  parseVendorRaw,
  buildQuotedVendor,
  resolveModeCreditPolicy,
  listContainsRfq,
};
