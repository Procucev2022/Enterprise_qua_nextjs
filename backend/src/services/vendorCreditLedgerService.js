/**
 * Single source of truth for vendor RFQ credit ledger calculations.
 *
 * All credit summary figures (Header badge, Billing Summary cards, and
 * Ledger `balance_after` values) derive from `vendor_credit_transactions`
 * using signed arithmetic:
 *   Available = Allocated - Consumed = SUM(signed amounts)
 */

function toTimestampMs(value) {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function compareAsc(a, b) {
  const diff = toTimestampMs(a?.created_at || a?.transactionDate) - toTimestampMs(b?.created_at || b?.transactionDate);
  if (diff !== 0) return diff;
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

function compareDesc(a, b) {
  return compareAsc(b, a);
}

function classifyTransaction(tx) {
  const rawAmt = Number(tx?.amount || 0);
  const typeStr = String(tx?.transaction_type || tx?.transactionType || '').toUpperCase();
  const isRfqLinked =
    Boolean(tx?.rfq_id || tx?.relatedRfqId) ||
    typeStr.includes('RFQ') ||
    typeStr.includes('UNLOCK') ||
    typeStr.includes('DEDUCT') ||
    typeStr.includes('CONSUM') ||
    typeStr.includes('DELETE');
  const isRefund = typeStr.includes('REFUND');
  const isExplicitDeductionType =
    typeStr.includes('UNLOCK') ||
    typeStr.includes('DEDUCT') ||
    typeStr.includes('CONSUM') ||
    typeStr.includes('DELETE');
  const isDeduction = rawAmt < 0 || isExplicitDeductionType || (rawAmt === 0 && isRfqLinked && !isRefund);
  const signedAmount = isDeduction ? -Math.abs(rawAmt) : Math.abs(rawAmt);
  return { rawAmt, typeStr, isRfqLinked, isRefund, isDeduction, signedAmount };
}

function formatTransactionDescription(tx, classification) {
  if (tx?.description) return tx.description;
  const { typeStr, isDeduction, isRefund, signedAmount } = classification;
  const absAmt = Math.abs(signedAmount);
  const unit = absAmt === 1 ? 'Credit' : 'Credits';

  if (typeStr.includes('INITIAL') || typeStr.includes('ALLOCATION')) {
    return `Initial Credit Allocation (${absAmt} ${unit})`;
  }
  if (typeStr.includes('PURCHASE')) {
    return `Subscription Credit Purchase (+${absAmt} ${unit})`;
  }
  if (typeStr.includes('UPGRADE')) {
    return `Subscription Upgrade Credits (+${absAmt} ${unit})`;
  }
  if (isRefund) {
    return `RFQ Credit Refund (+${absAmt} ${unit})`;
  }
  if (isDeduction && absAmt === 0) {
    return 'Quotation Submission (0 Credits)';
  }
  if (isDeduction) {
    return `Quotation Unlock / Deduction (-${absAmt} ${unit})`;
  }
  return `Credit top-up (${absAmt} ${unit})`;
}

function resolveCreditSource(typeStr) {
  if (typeStr.includes('INITIAL') || typeStr.includes('ALLOCATION')) return 'Free Tier Allocation';
  if (typeStr.includes('SUBSCRIPTION') || typeStr.includes('UPGRADE') || typeStr.includes('PURCHASE')) return 'Subscription Upgrade';
  return 'Qua Quotation Engine';
}

/**
 * Compute running `balance_after` in chronological (`created_at ASC, id ASC`)
 * order and return summary totals + entries sorted `created_at DESC, id DESC`.
 */
function reconcileVendorCreditLedger(transactions = []) {
  const list = Array.isArray(transactions) ? transactions.slice() : [];
  list.sort(compareAsc);

  let runningBalance = 0;
  let totalAllocated = 0;
  let totalConsumed = 0;
  let purchasedCredits = 0;
  let adjustedCredits = 0;

  const computed = list.map((t) => {
    const classification = classifyTransaction(t);
    const { typeStr, isDeduction, isRefund, signedAmount } = classification;
    const absAmt = Math.abs(signedAmount);

    if (signedAmount > 0) {
      totalAllocated += signedAmount;
      if (/PURCHASE|UPGRADE/.test(typeStr)) {
        purchasedCredits += signedAmount;
      } else if (isRefund || typeStr.includes('ADJUSTMENT')) {
        adjustedCredits += signedAmount;
      }
    } else if (signedAmount < 0) {
      totalConsumed += absAmt;
    }

    const previousBalance = runningBalance;
    runningBalance = Math.max(0, runningBalance + signedAmount);

    return {
      raw: t,
      classification,
      signedAmount,
      absAmt,
      previousBalance,
      computedBalanceAfter: runningBalance,
      isDeduction,
      creditSource: resolveCreditSource(typeStr),
      description: formatTransactionDescription(t, classification),
    };
  });

  // Sort DESC for display (created_at DESC, id DESC)
  computed.sort((a, b) => compareDesc(a.raw, b.raw));

  const available = Math.max(0, totalAllocated - totalConsumed);

  return {
    totalCreditsAllocated: totalAllocated,
    totalCreditsConsumed: totalConsumed,
    availableCredits: available,
    purchasedCredits,
    adjustedCredits,
    entries: computed,
  };
}

function formatCreditHistoryEntries(ledger, rfqNumberMap = new Map()) {
  return (ledger?.entries || []).map((entry) => {
    const t = entry.raw;
    const { isDeduction } = entry.classification;
    const absAmt = entry.absAmt;
    const txType = t.transaction_type || (isDeduction ? 'Credits Consumed' : 'Credits Added');
    const resolvedRfqId = t.rfq_id ? (rfqNumberMap.get(String(t.rfq_id)) || t.rfq_id) : null;

    return {
      id: t.id,
      transactionId: t.id,
      transactionDate: t.created_at || null,
      transactionType: txType,
      creditSource: entry.creditSource,
      creditsAdded: isDeduction ? 0 : absAmt,
      creditsConsumed: isDeduction ? absAmt : 0,
      previousBalance: entry.previousBalance,
      updatedBalance: entry.computedBalanceAfter,
      relatedRfqId: resolvedRfqId,
      status: 'COMPLETED',
      notes: t.notes || null,
      description: entry.description,
    };
  });
}

async function ensureInitialAllocationIfMissing(vendorId, ledgerRows, defaultAllocated, domainQueries, { isSubscribed = false, isUnlimited = false } = {}) {
  const rows = Array.isArray(ledgerRows) ? ledgerRows.slice() : [];
  if (!vendorId || rows.length === 0 || isUnlimited) return rows;

  const hasInitialAllocation = rows.some((r) => {
    const t = String(r?.transaction_type || r?.transactionType || '').toUpperCase();
    return t.includes('INITIAL') || t.includes('ALLOCATION');
  });
  if (hasInitialAllocation) return rows;

  const sortedAsc = rows.slice().sort(compareAsc);
  const firstPositiveIdx = sortedAsc.findIndex((r) => Number(r?.amount) > 0);
  const firstNegativeIdx = sortedAsc.findIndex((r) => Number(r?.amount) < 0);
  const hadFreeTierDeductionBeforeSub = firstNegativeIdx !== -1 && firstPositiveIdx !== -1 && firstNegativeIdx < firstPositiveIdx;
  if (isSubscribed && !hadFreeTierDeductionBeforeSub) return rows;

  const alloc = Math.max(0, Number(defaultAllocated || 0));
  if (alloc <= 0) return rows;

  const earliestMs = sortedAsc[0]?.created_at ? Date.parse(sortedAsc[0].created_at) : Date.now();
  const seedCreatedAt = new Date((Number.isFinite(earliestMs) ? earliestMs : Date.now()) - 1000).toISOString();
  const seedRow = {
    id: `init-${vendorId}`,
    vendor_id: vendorId,
    rfq_id: null,
    transaction_type: 'INITIAL_ALLOCATION',
    amount: alloc,
    balance_after: alloc,
    idempotency_key: `init-${vendorId}`,
    created_at: seedCreatedAt,
  };

  if (domainQueries && typeof domainQueries.recordCreditTransactionInDB === 'function') {
    try {
      await domainQueries.recordCreditTransactionInDB({
        id: seedRow.id,
        vendorId,
        rfqId: null,
        transactionType: 'INITIAL_ALLOCATION',
        amount: alloc,
        balanceAfter: alloc,
        idempotencyKey: seedRow.idempotency_key,
        createdAt: seedCreatedAt,
      });
    } catch {
      // Non-fatal: still include the initial allocation in the reconciled snapshot
    }
  }

  return [seedRow, ...rows];
}

/**
 * Reconcile a vendor credit snapshot object against `vendor_credit_transactions`
 * when database storage is active. Falls back to the provided snapshot on error
 * or when no ledger rows exist yet.
 */
async function reconcileCreditsSnapshotWithLedger(vendorId, creditsInfo, deps = {}) {
  const info = creditsInfo ? { ...creditsInfo } : {};
  const pool = deps.pool || require('../db/pool');
  const domainQueries = deps.domainQueries || require('../db/domainQueries');
  const logger = deps.logger || require('./loggerService').logger;
  const { VENDOR_FREE_CREDITS_LIMIT, VENDOR_PLAN_RFQ_QUOTA } = require('../config/constants');
  const isUnlimited = Boolean(
    info.isUnlimited ||
    info.hasUnlimitedDownloads ||
    String(info.subscriptionPlan || '').trim().toLowerCase() === 'unlimited'
  );
  if (isUnlimited) {
    info.isUnlimited = true;
    info.hasUnlimitedDownloads = true;
    info.isSubscribed = true;
  }
  const normalizedPlan = String(info.subscriptionPlan || '').trim().toLowerCase();
  const enforceConnectCanonicalCap = () => {
    if (!isUnlimited && normalizedPlan === 'connect' && VENDOR_PLAN_RFQ_QUOTA?.connect !== undefined) {
      const canonicalCap = VENDOR_PLAN_RFQ_QUOTA.connect;
      if (Number(info.freeCreditsAllocated) > canonicalCap) {
        const usedCount = Math.max(0, Number(info.freeCreditsUsed) || 0);
        info.freeCreditsAllocated = canonicalCap;
        info.freeCreditsUsed = Math.min(usedCount, canonicalCap);
        info.freeCreditsRemaining = Math.max(0, canonicalCap - info.freeCreditsUsed);
      }
    }
  };
  if (!vendorId || !pool.hasStorage() || typeof domainQueries.getVendorCreditTransactionsFromDB !== 'function') {
    enforceConnectCanonicalCap();
    return info;
  }
  try {
    let ledgerRows = await domainQueries.getVendorCreditTransactionsFromDB(vendorId, 1000);
    if (Array.isArray(ledgerRows) && ledgerRows.length > 0) {
      ledgerRows = await ensureInitialAllocationIfMissing(
        vendorId,
        ledgerRows,
        info.freeCreditsAllocated ?? VENDOR_FREE_CREDITS_LIMIT,
        domainQueries,
        { isSubscribed: Boolean(info.isSubscribed), isUnlimited }
      );
      const ledger = reconcileVendorCreditLedger(ledgerRows);
      info.freeCreditsAllocated = ledger.totalCreditsAllocated;
      info.freeCreditsUsed = ledger.totalCreditsConsumed;
      info.freeCreditsRemaining = ledger.availableCredits;
    }
  } catch (ledgerErr) {
    logger.warn(
      'Failed to reconcile vendor credits from ledger; using vendor snapshot',
      { vendorId, error: ledgerErr?.message },
      'VENDOR_CREDIT_LEDGER'
    );
  }
  enforceConnectCanonicalCap();
  return info;
}

module.exports = {
  reconcileVendorCreditLedger,
  reconcileCreditsSnapshotWithLedger,
  ensureInitialAllocationIfMissing,
  formatCreditHistoryEntries,
  classifyTransaction,
  formatTransactionDescription,
  compareAsc,
  compareDesc,
};
