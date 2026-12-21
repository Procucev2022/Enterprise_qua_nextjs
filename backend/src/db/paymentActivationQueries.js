const pool = require('./pool');
const d1Bridge = require('./d1Bridge');
const { queryCache } = require('./queryCache');
const { logger } = require('../services/loggerService');
const { BUYER_FREE_TRIAL_RFQ_CREDITS, VENDOR_PLAN_RFQ_QUOTA, parseCanonicalSubscriptionMode } = require('../config/constants');

function parseRaw(value) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (cause) {
      const error = new Error('Persisted payment record contains invalid JSON.');
      error.code = 'INVALID_PERSISTED_RECORD';
      error.cause = cause;
      throw error;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function payerConfig(link) {
  const payerType = link.payerType === 'buyer' ? 'buyer' : 'vendor';
  if (payerType === 'buyer') {
    return { table: 'buyer_accounts', id: link.buyerAccountId || null, cacheTag: 'buyer_accounts', payerType };
  }
  return { table: 'vendors', id: link.vendorId || null, cacheTag: 'vendors', payerType };
}

function activationError(message, code = 'PAYMENT_ACTIVATION_CONFLICT') {
  const error = new Error(message);
  error.statusCode = 409;
  error.code = code;
  return error;
}

function isConnectToSelectUpgrade(existingVendor, link) {
  return (
    link?.payerType !== 'buyer' &&
    String(existingVendor?.subscriptionPlan || '').toLowerCase() === 'connect' &&
    link?.planId === 'select'
  );
}

function computeVendorCarryoverCredits(existingVendor) {
  const prevPlan = String(existingVendor?.subscriptionPlan || '').toLowerCase();
  const prevBaseQuota = VENDOR_PLAN_RFQ_QUOTA[prevPlan];
  if (prevBaseQuota === undefined) return 0;
  const prevBonus = Math.max(0, Number(existingVendor?.bonusRfqCredits) || 0);
  const prevUsed = Math.max(0, Number(existingVendor?.rfqDownloadsUsed) || 0);
  return Math.max(0, prevBaseQuota + prevBonus - prevUsed);
}

function resolveCanonicalPlanMode(link) {
  return parseCanonicalSubscriptionMode(link?.planId || null);
}

function updatedPayer(payer, link) {
  const parsedMode = resolveCanonicalPlanMode(link);
  if (link.payerType === 'buyer') {
    return {
      ...payer,
      subscriptionPlan: link.planId,
      ...(parsedMode
        ? {
            mode: parsedMode.mode,
            subscriptionMode: parsedMode.subscriptionMode,
            sourcingMode: parsedMode.sourcingMode,
          }
        : {}),
      ...(link.billingDuration ? { billingDuration: link.billingDuration } : {}),
      ...(link.planId === 'free_trial' ? { remainingFreeRFQs: BUYER_FREE_TRIAL_RFQ_CREDITS } : {}),
    };
  }
  const prevBonus = Math.max(0, Number(payer?.bonusRfqCredits) || 0);
  const prevUsed = Math.max(0, Number(payer?.rfqDownloadsUsed) || 0);
  const modeFields = parsedMode
    ? {
        mode: parsedMode.mode,
        subscriptionMode: parsedMode.subscriptionMode,
      }
    : {};
  if (isConnectToSelectUpgrade(payer, link)) {
    const prevBaseQuota = VENDOR_PLAN_RFQ_QUOTA.connect;
    return {
      ...payer,
      subscriptionPlan: link.planId,
      ...modeFields,
      rfqDownloadsUsed: Math.min(prevUsed, prevBaseQuota + prevBonus),
      bonusRfqCredits: prevBonus,
    };
  }
  const carryover = computeVendorCarryoverCredits(payer);
  return {
    ...payer,
    subscriptionPlan: link.planId,
    ...modeFields,
    rfqDownloadsUsed: 0,
    bonusRfqCredits: carryover,
  };
}

function updatedLink(link, rawResponse, activated) {
  return {
    ...link,
    status: 'PAID',
    rawResponse: rawResponse || link.rawResponse || null,
    activated,
    updatedAt: new Date().toISOString(),
  };
}

async function activateInPostgres(paymentLinkId, rawResponse) {
  return pool.withTransaction(async (client) => {
    const linkResult = await client.query('SELECT raw FROM payment_links WHERE id = $1 FOR UPDATE', [paymentLinkId]);
    if (!linkResult.rows?.[0]) return null;
    const link = parseRaw(linkResult.rows[0].raw);
    const payer = payerConfig(link);
    if (!payer.id || !link.planId) throw activationError('The paid link is missing its payer or subscription plan.');

    const payerResult = await client.query(`SELECT raw FROM ${payer.table} WHERE id = $1 FOR UPDATE`, [payer.id]);
    if (!payerResult.rows?.[0]) throw activationError('The paid subscription owner no longer exists.', 'PAYMENT_OWNER_NOT_FOUND');
    const existingPayer = parseRaw(payerResult.rows[0].raw);
    if (link.activated) {
      return { link, payer: existingPayer, payerType: payer.payerType, activated: false, replayed: true };
    }

    const parsedMode = resolveCanonicalPlanMode(link);
    const savedPayer = updatedPayer(existingPayer, link);
    const savedLink = updatedLink(link, rawResponse, true);
    const payerWrite = parsedMode
      ? await client.query(
          `UPDATE ${payer.table} SET raw = $2, mode = $3, subscription_mode = $4, updated_at = now() WHERE id = $1 RETURNING raw`,
          [payer.id, JSON.stringify(savedPayer), parsedMode.mode, parsedMode.subscriptionMode]
        )
      : await client.query(
          `UPDATE ${payer.table} SET raw = $2, updated_at = now() WHERE id = $1 RETURNING raw`,
          [payer.id, JSON.stringify(savedPayer)]
        );
    const linkWrite = await client.query(
      'UPDATE payment_links SET status = $2, raw = $3, updated_at = now() WHERE id = $1 RETURNING raw',
      [paymentLinkId, savedLink.status, JSON.stringify(savedLink)]
    );
    if (!payerWrite.rows?.[0] || !linkWrite.rows?.[0]) throw new Error('Payment activation transaction did not persist both rows.');
    if (parsedMode) {
      const targetOrgId = existingPayer.organizationId || (payer.payerType === 'buyer' ? payer.id : null);
      if (targetOrgId) {
        await client.query(
          'UPDATE organization SET mode = $2, subscription_mode = $3, last_modified_ts = now() WHERE uuid = $1',
          [targetOrgId, parsedMode.mode, parsedMode.subscriptionMode]
        );
        await client.query(
          'UPDATE "user" SET mode = $2, subscription_mode = $3, last_modified_ts = now() WHERE org_uuid = $1',
          [targetOrgId, parsedMode.mode, parsedMode.subscriptionMode]
        );
      } else if (existingPayer.userId) {
        await client.query(
          'UPDATE "user" SET mode = $2, subscription_mode = $3, last_modified_ts = now() WHERE uuid = $1',
          [existingPayer.userId, parsedMode.mode, parsedMode.subscriptionMode]
        );
      }
    }
    const planQuota = payer.payerType !== 'buyer' ? VENDOR_PLAN_RFQ_QUOTA[link.planId] : undefined;
    if (planQuota !== undefined) {
      const prevPlan = String(existingPayer.subscriptionPlan || '').toLowerCase();
      const prevQuota = VENDOR_PLAN_RFQ_QUOTA[prevPlan];
      const txType = prevQuota !== undefined ? 'SUBSCRIPTION_UPGRADE' : 'SUBSCRIPTION_PURCHASE';
      const creditDelta = isConnectToSelectUpgrade(existingPayer, link)
        ? Math.max(0, planQuota - prevQuota)
        : planQuota;
      await client.query(
        `INSERT INTO vendor_credit_transactions
          (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at)
         VALUES (
           $1, $2, NULL, $3, $4,
           GREATEST(0, COALESCE((SELECT SUM(amount) FROM vendor_credit_transactions WHERE vendor_id = $2), 0) + $4),
           $5, now()
         )
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [`vtx-sub-${link.id}`, payer.id, txType, creditDelta, `sub-activate-${link.id}`]
      );
    }
    return {
      link: parseRaw(linkWrite.rows[0].raw),
      payer: parseRaw(payerWrite.rows[0].raw),
      payerType: payer.payerType,
      activated: true,
      replayed: false,
    };
  });
}

function buyerUpdateStatement(link, payer) {
  const parsedMode = resolveCanonicalPlanMode(link);
  const assignments = ["'$.subscriptionPlan'", '$4'];
  const params = [link.id, payer.id, 'buyer', link.planId];
  let columnSetSql = '';
  if (link.billingDuration) {
    assignments.push("'$.billingDuration'", `$${params.length + 1}`);
    params.push(link.billingDuration);
  }
  if (link.planId === 'free_trial') {
    assignments.push("'$.remainingFreeRFQs'", `$${params.length + 1}`);
    params.push(BUYER_FREE_TRIAL_RFQ_CREDITS);
  }
  if (parsedMode) {
    const modeIdx = params.length + 1;
    const subModeIdx = params.length + 2;
    const sourcingIdx = params.length + 3;
    assignments.push(
      "'$.mode'", `$${modeIdx}`,
      "'$.subscriptionMode'", `$${subModeIdx}`,
      "'$.sourcingMode'", `$${sourcingIdx}`
    );
    params.push(parsedMode.mode, parsedMode.subscriptionMode, parsedMode.sourcingMode);
    columnSetSql = `, mode = $${modeIdx}, subscription_mode = $${subModeIdx}`;
  }
  const jsonSet = `json_set(raw, ${assignments.join(', ')})`;
  return {
    text: `UPDATE buyer_accounts
      SET raw = ${jsonSet}${columnSetSql}, updated_at = CURRENT_TIMESTAMP
      WHERE id = $2 AND EXISTS (
        SELECT 1 FROM payment_links
        WHERE id = $1 AND buyer_account_id = $2 AND payer_type = $3
          AND COALESCE(json_extract(raw, '$.activated'), 0) <> 1
      )
      RETURNING raw`,
    params,
  };
}

function vendorUpdateStatement(link, payer) {
  const parsedMode = resolveCanonicalPlanMode(link);
  const isUpgradeFromConnectSql = `($4 = 'select' AND lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) = 'connect')`;
  const rfqDownloadsUsedExpr = `CASE
    WHEN ${isUpgradeFromConnectSql}
      THEN MIN(
        MAX(0, COALESCE(CAST(json_extract(raw, '$.rfqDownloadsUsed') AS INTEGER), 0)),
        ${VENDOR_PLAN_RFQ_QUOTA.connect} + MAX(0, COALESCE(CAST(json_extract(raw, '$.bonusRfqCredits') AS INTEGER), 0))
      )
    ELSE 0
  END`;
  const carryoverExpr = `CASE
    WHEN ${isUpgradeFromConnectSql}
      THEN MAX(0, COALESCE(CAST(json_extract(raw, '$.bonusRfqCredits') AS INTEGER), 0))
    WHEN lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) = 'select'
      THEN MAX(0, ${VENDOR_PLAN_RFQ_QUOTA.select} + COALESCE(CAST(json_extract(raw, '$.bonusRfqCredits') AS INTEGER), 0) - COALESCE(CAST(json_extract(raw, '$.rfqDownloadsUsed') AS INTEGER), 0))
    WHEN lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) = 'connect'
      THEN MAX(0, ${VENDOR_PLAN_RFQ_QUOTA.connect} + COALESCE(CAST(json_extract(raw, '$.bonusRfqCredits') AS INTEGER), 0) - COALESCE(CAST(json_extract(raw, '$.rfqDownloadsUsed') AS INTEGER), 0))
    ELSE 0
  END`;
  const params = [link.id, payer.id, 'vendor', link.planId];
  let modeJsonArgs = '';
  let columnSetSql = '';
  if (parsedMode) {
    modeJsonArgs = `, '$.mode', $5, '$.subscriptionMode', $6`;
    columnSetSql = ', mode = $5, subscription_mode = $6';
    params.push(parsedMode.mode, parsedMode.subscriptionMode);
  }
  return {
    text: `UPDATE vendors
      SET raw = json_set(raw, '$.subscriptionPlan', $4, '$.rfqDownloadsUsed', ${rfqDownloadsUsedExpr}, '$.bonusRfqCredits', ${carryoverExpr}${modeJsonArgs})${columnSetSql},
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $2 AND EXISTS (
        SELECT 1 FROM payment_links
        WHERE id = $1 AND vendor_id = $2 AND payer_type = $3
          AND COALESCE(json_extract(raw, '$.activated'), 0) <> 1
      )
      RETURNING raw`,
    params,
  };
}

function identityModeSyncStatements(link, payer, existingPayer) {
  const parsedMode = resolveCanonicalPlanMode(link);
  if (!parsedMode) return [];
  const targetOrgId = existingPayer?.organizationId || (payer.payerType === 'buyer' ? payer.id : null);
  const ownerColumn = payer.payerType === 'buyer' ? 'buyer_account_id' : 'vendor_id';
  const guardSql = `EXISTS (
        SELECT 1 FROM payment_links
        WHERE id = $1 AND ${ownerColumn} = $2 AND payer_type = $3
          AND COALESCE(json_extract(raw, '$.activated'), 0) <> 1
      )`;
  const statements = [];
  if (targetOrgId) {
    statements.push({
      text: `UPDATE organization
        SET mode = $4, subscription_mode = $5, last_modified_ts = CURRENT_TIMESTAMP
        WHERE uuid = $6 AND ${guardSql}`,
      params: [link.id, payer.id, payer.payerType, parsedMode.mode, parsedMode.subscriptionMode, targetOrgId],
    });
    statements.push({
      text: `UPDATE "user"
        SET mode = $4, subscription_mode = $5, last_modified_ts = CURRENT_TIMESTAMP
        WHERE org_uuid = $6 AND ${guardSql}`,
      params: [link.id, payer.id, payer.payerType, parsedMode.mode, parsedMode.subscriptionMode, targetOrgId],
    });
  } else if (existingPayer?.userId) {
    statements.push({
      text: `UPDATE "user"
        SET mode = $4, subscription_mode = $5, last_modified_ts = CURRENT_TIMESTAMP
        WHERE uuid = $6 AND ${guardSql}`,
      params: [link.id, payer.id, payer.payerType, parsedMode.mode, parsedMode.subscriptionMode, existingPayer.userId],
    });
  }
  return statements;
}

function vendorCreditTransactionStatement(link, payer, existingVendor = null) {
  const planQuota = VENDOR_PLAN_RFQ_QUOTA[link.planId];
  if (planQuota === undefined) return null;
  const prevPlan = String(existingVendor?.subscriptionPlan || '').toLowerCase();
  const prevQuota = VENDOR_PLAN_RFQ_QUOTA[prevPlan];
  const isUpgradeFromConnect = isConnectToSelectUpgrade(existingVendor, link);
  const creditDelta = isUpgradeFromConnect ? Math.max(0, planQuota - prevQuota) : planQuota;
  const txTypeExpr = prevQuota !== undefined
    ? `'SUBSCRIPTION_UPGRADE'`
    : `CASE WHEN COALESCE(CAST(json_extract(raw, '$.bonusRfqCredits') AS INTEGER), 0) > 0 THEN 'SUBSCRIPTION_UPGRADE' ELSE 'SUBSCRIPTION_PURCHASE' END`;
  return {
    text: `INSERT INTO vendor_credit_transactions
        (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at)
      SELECT $4, $2, NULL, ${txTypeExpr}, $5,
        MAX(0, COALESCE((SELECT SUM(amount) FROM vendor_credit_transactions WHERE vendor_id = $2), 0) + $5),
        $6, CURRENT_TIMESTAMP
      FROM vendors
      WHERE id = $2 AND changes() > 0
      ON CONFLICT (idempotency_key) DO NOTHING`,
    params: [link.id, payer.id, 'vendor', `vtx-sub-${link.id}`, creditDelta, `sub-activate-${link.id}`],
  };
}

function paymentLinkUpdateStatement(link, payer, rawResponse) {
  return {
    text: `UPDATE payment_links
      SET status = 'PAID',
          raw = json_set(raw, '$.status', 'PAID', '$.rawResponse', json($4),
            '$.activated', json('true'), '$.updatedAt', $5),
          updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND ${payer.payerType === 'buyer' ? 'payer_type = $3 AND buyer_account_id = $2' : 'payer_type = $3 AND vendor_id = $2'}
        AND COALESCE(json_extract(raw, '$.activated'), 0) <> 1
        AND EXISTS (SELECT 1 FROM ${payer.table} WHERE id = $2)
      RETURNING raw`,
    params: [link.id, payer.id, payer.payerType, JSON.stringify(rawResponse || link.rawResponse || null), new Date().toISOString()],
  };
}

async function activateInD1(paymentLinkId, rawResponse, binding) {
  const linkSql = 'SELECT raw FROM payment_links WHERE id = $1 LIMIT 1';
  const linkResult = await pool.query(linkSql, [paymentLinkId], {
    d1: true,
    d1Text: linkSql,
    useCache: false,
  });
  if (!linkResult.rows?.[0]) return null;
  const link = parseRaw(linkResult.rows[0].raw);
  const payer = payerConfig(link);
  if (!payer.id || !link.planId) throw activationError('The paid link is missing its payer or subscription plan.');

  let existingVendor = null;
  let existingPayer = null;
  if (link.payerType === 'buyer') {
    const buyerSql = 'SELECT raw FROM buyer_accounts WHERE id = $1 LIMIT 1';
    const buyerResult = await pool.query(buyerSql, [payer.id], {
      d1: true,
      d1Text: buyerSql,
      useCache: false,
    });
    existingPayer = buyerResult.rows?.[0] ? parseRaw(buyerResult.rows[0].raw) : null;
  } else if (link.planId === 'select') {
    const vendorSql = 'SELECT raw FROM vendors WHERE id = $1 LIMIT 1';
    const vendorResult = await pool.query(vendorSql, [payer.id], {
      d1: true,
      d1Text: vendorSql,
      useCache: false,
    });
    existingVendor = vendorResult.rows?.[0] ? parseRaw(vendorResult.rows[0].raw) : null;
    existingPayer = existingVendor;
  }

  const payerUpdate = link.payerType === 'buyer' ? buyerUpdateStatement(link, payer) : vendorUpdateStatement(link, payer);
  const vendorCreditTx = link.payerType === 'buyer' ? null : vendorCreditTransactionStatement(link, payer, existingVendor);
  const identityUpdates = identityModeSyncStatements(link, payer, existingPayer);
  const batch = [
    payerUpdate,
    ...(vendorCreditTx ? [vendorCreditTx] : []),
    ...identityUpdates,
    paymentLinkUpdateStatement(link, payer, rawResponse),
    { text: 'SELECT raw FROM payment_links WHERE id = $1 LIMIT 1', params: [paymentLinkId] },
    { text: `SELECT raw FROM ${payer.table} WHERE id = $1 LIMIT 1`, params: [payer.id] },
  ];
  const startedAt = Date.now();
  const results = await d1Bridge.batchD1(binding, batch);
  const durationMs = Date.now() - startedAt;
  pool.queryAuditor.auditQuery(batch.map((statement) => statement.text).join('; '), [], durationMs, false);
  const linkOffset = (vendorCreditTx ? 1 : 0) + identityUpdates.length;
  const finalLink = results[2 + linkOffset]?.rows?.[0] ? parseRaw(results[2 + linkOffset].rows[0].raw) : null;
  const finalPayer = results[3 + linkOffset]?.rows?.[0] ? parseRaw(results[3 + linkOffset].rows[0].raw) : null;
  if (!finalLink) return null;
  return {
    link: finalLink,
    payer: finalPayer,
    payerType: payer.payerType,
    activated: Boolean(results[1 + linkOffset]?.rowCount),
    replayed: Boolean(finalLink.activated && !results[1 + linkOffset]?.rowCount),
  };
}

async function activatePaymentLinkSubscriptionInDB({ paymentLinkId, rawResponse }) {
  if (!pool.hasStorage()) return null;
  const binding = d1Bridge.getD1Binding();
  const httpAdapter = binding ? null : d1Bridge.getD1HttpClient();
  if (httpAdapter) {
    const error = new Error('Payment activation requires an atomic D1 batch; the HTTP adapter cannot guarantee it.');
    error.statusCode = 503;
    error.code = 'ATOMIC_D1_BATCH_REQUIRED';
    logger.error('Payment activation rejected by the non-atomic D1 HTTP adapter', { error, paymentLinkId }, 'PAYMENT_ACTIVATION');
    throw error;
  }
  if (binding) {
    const result = await activateInD1(paymentLinkId, rawResponse, binding);
    if (result) {
      queryCache.invalidate('payment_links');
      queryCache.invalidate(result.payerType === 'buyer' ? 'buyer_accounts' : 'vendors');
      queryCache.invalidate('user');
      queryCache.invalidate('organization');
    }
    logger.info('Atomic D1 payment activation completed', {
      paymentLinkId,
      payerType: result?.payerType,
      activated: result?.activated,
      replayed: result?.replayed,
    }, 'PAYMENT_ACTIVATION');
    return result;
  }

  const result = await activateInPostgres(paymentLinkId, rawResponse);
  if (result) {
    queryCache.invalidate('payment_links');
    queryCache.invalidate(result.payerType === 'buyer' ? 'buyer_accounts' : 'vendors');
    queryCache.invalidate('user');
    queryCache.invalidate('organization');
  }
  logger.info('Atomic PostgreSQL payment activation completed', {
    paymentLinkId,
    payerType: result?.payerType,
    activated: result?.activated,
    replayed: result?.replayed,
  }, 'PAYMENT_ACTIVATION');
  return result;
}

async function updatePaymentLinkStatusInDB(paymentLinkId, updates) {
  if (!pool.hasStorage() || !paymentLinkId || !updates || !updates.status) return null;

  const updatedAt = new Date().toISOString();
  const rawResponse = JSON.stringify(updates.rawResponse === undefined ? null : updates.rawResponse);
  const params = [paymentLinkId, updates.status, rawResponse, updatedAt];
  const sql = `UPDATE payment_links
    SET status = $2,
        raw = jsonb_set(
          jsonb_set(
            jsonb_set(raw, '{status}', to_jsonb($2::text), true),
            '{rawResponse}', $3::jsonb, true
          ),
          '{updatedAt}', to_jsonb($4::text), true
        ),
        updated_at = now()
    WHERE id = $1
      AND (COALESCE(raw->>'activated', 'false') <> 'true' OR lower($2) = 'paid')
    RETURNING raw`;
  const d1Text = `UPDATE payment_links
    SET status = $2,
        raw = json_set(raw, '$.status', $2, '$.rawResponse', json($3), '$.updatedAt', $4),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = $1
      AND (COALESCE(json_extract(raw, '$.activated'), 0) <> 1 OR LOWER($2) = 'paid')
    RETURNING raw`;

  const result = await pool.query(sql, params, {
    d1: true,
    d1Text,
    useCache: false,
    tag: 'payment_links',
  });
  queryCache.invalidate('payment_links');
  return result.rows?.[0] ? parseRaw(result.rows[0].raw) : null;
}

module.exports = {
  activatePaymentLinkSubscriptionInDB,
  updatePaymentLinkStatusInDB,
  parseRaw,
  payerConfig,
  updatedPayer,
  updatedLink,
  buyerUpdateStatement,
  vendorUpdateStatement,
  identityModeSyncStatements,
  resolveCanonicalPlanMode,
  paymentLinkUpdateStatement,
  activateInPostgres,
  activateInD1,
};
