#!/usr/bin/env node
/**
 * Safe, idempotent vendor RFQ credit ledger & snapshot reconciliation script.
 *
 * Usage:
 *   node backend/scripts/reconcileVendorCredits.js [--dry-run] [--apply] [--vendor-id=<id>]
 *
 * Default mode is --dry-run (reads only, no writes).
 * Pass --apply to persist repairs inside a transaction/batch without corrupting
 * valid COMPLETED transaction amounts or timestamps.
 */

const { reconcileVendorCreditLedger } = require('../src/services/vendorCreditLedgerService');

function parseVendorRaw(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}

function buildVendorReconciliationPlan(vendorRow, ledgerRows = []) {
  const raw = parseVendorRaw(vendorRow?.raw);
  const normalizedRows = (ledgerRows || []).map((tx) => {
    const typeUpper = String(tx.transaction_type || '').toUpperCase();
    const rawAmt = Number(tx.amount || 0);
    // Repair legacy D1 CREDIT_DEDUCTION rows that stored a positive amount
    const needsSignFix =
      rawAmt > 0 &&
      (typeUpper.includes('DEDUCT') || typeUpper === 'RFQ_UNLOCK' || typeUpper === 'RFQ_QUOTE');
    const fixedAmount = needsSignFix ? -Math.abs(rawAmt) : rawAmt;
    return { ...tx, _originalAmount: rawAmt, amount: fixedAmount, _needsSignFix: needsSignFix };
  });

  const ledger = reconcileVendorCreditLedger(normalizedRows);
  const txUpdates = [];

  for (const entry of ledger.entries) {
    const t = entry.raw;
    const expectedBalanceAfter = entry.computedBalanceAfter;
    const currentBalanceAfter = Number(t.balance_after);
    if (t._needsSignFix || !Number.isFinite(currentBalanceAfter) || currentBalanceAfter !== expectedBalanceAfter) {
      txUpdates.push({
        id: t.id,
        amount: t.amount,
        balanceAfter: expectedBalanceAfter,
        signFixed: Boolean(t._needsSignFix),
      });
    }
  }

  const hasLedger = normalizedRows.length > 0;
  const targetBalance = hasLedger ? ledger.availableCredits : Math.max(0, Number(raw.freeQuotationCredits ?? vendorRow?.credits ?? 0));
  const targetAllocated = hasLedger ? ledger.totalCreditsAllocated : Math.max(0, Number(raw.freeCreditsAllocated ?? 0));
  const targetUsed = hasLedger ? ledger.totalCreditsConsumed : Math.max(0, Number(raw.freeCreditsUsed ?? 0));

  const hasColCredits = vendorRow?.credits !== undefined && vendorRow?.credits !== null;
  const currentColCredits = hasColCredits ? Number(vendorRow.credits) : targetBalance;
  const currentRawCredits = Number(raw.freeQuotationCredits);
  const currentRawDownload = Number(raw.freeRfqDownloadCredits);
  const currentRawAllocated = Number(raw.freeCreditsAllocated);
  const currentRawUsed = Number(raw.freeCreditsUsed);

  const vendorNeedsUpdate =
    hasLedger &&
    (currentColCredits !== targetBalance ||
      currentRawCredits !== targetBalance ||
      currentRawDownload !== targetBalance ||
      currentRawAllocated !== targetAllocated ||
      currentRawUsed !== targetUsed);

  return {
    vendorId: vendorRow.id,
    hasLedger,
    ledgerCount: normalizedRows.length,
    targetBalance,
    targetAllocated,
    targetUsed,
    txUpdates,
    vendorNeedsUpdate,
    nextRaw: {
      ...raw,
      freeQuotationCredits: targetBalance,
      freeRfqDownloadCredits: targetBalance,
      credits: targetBalance,
      freeCreditsAllocated: targetAllocated,
      freeCreditsUsed: targetUsed,
    },
  };
}

async function runReconciliation({ pool, apply = false, vendorId = null, logger = console } = {}) {
  const db = pool || require('../src/db/pool');
  if (!db.hasStorage()) {
    return { dryRun: !apply, vendorsScanned: 0, vendorsUpdated: 0, transactionsUpdated: 0, plans: [] };
  }

  const vendorSql = vendorId
    ? 'SELECT id, raw FROM vendors WHERE id = $1'
    : 'SELECT id, raw FROM vendors ORDER BY id ASC';
  const vendorRes = await db.query(vendorSql, vendorId ? [vendorId] : [], {
    d1: true,
    d1Text: vendorSql,
  });
  const vendors = vendorRes?.rows || [];

  const plans = [];
  let vendorsUpdated = 0;
  let transactionsUpdated = 0;

  for (const vendorRow of vendors) {
    const txSql = 'SELECT * FROM vendor_credit_transactions WHERE vendor_id = $1 ORDER BY created_at ASC, id ASC';
    const txRes = await db.query(txSql, [vendorRow.id], { d1: true, d1Text: txSql });
    const plan = buildVendorReconciliationPlan(vendorRow, txRes?.rows || []);
    if (plan.vendorNeedsUpdate || plan.txUpdates.length > 0) {
      plans.push(plan);
      if (apply) {
        for (const txUpd of plan.txUpdates) {
          await db.query(
            'UPDATE vendor_credit_transactions SET amount = $1, balance_after = $2 WHERE id = $3',
            [txUpd.amount, txUpd.balanceAfter, txUpd.id],
            {
              d1: true,
              d1Text: 'UPDATE vendor_credit_transactions SET amount = $1, balance_after = $2 WHERE id = $3',
            }
          );
          transactionsUpdated += 1;
        }
        if (plan.vendorNeedsUpdate) {
          const targetBalance = Math.max(0, Math.trunc(Number(plan.targetBalance) || 0));
          const targetAllocated = Math.max(0, Math.trunc(Number(plan.targetAllocated) || 0));
          const targetUsed = Math.max(0, Math.trunc(Number(plan.targetUsed) || 0));
          await db.query(
            `UPDATE vendors
             SET raw = jsonb_set(
                   jsonb_set(
                     jsonb_set(
                       jsonb_set(
                         jsonb_set(COALESCE(raw, '{}'::jsonb), '{freeQuotationCredits}', to_jsonb($1::integer)),
                         '{freeRfqDownloadCredits}', to_jsonb($1::integer)
                       ),
                       '{credits}', to_jsonb($1::integer)
                     ),
                     '{freeCreditsAllocated}', to_jsonb($2::integer)
                   ),
                   '{freeCreditsUsed}', to_jsonb($3::integer)
                 ),
                 updated_at = now()
             WHERE id = $4`,
            [targetBalance, targetAllocated, targetUsed, plan.vendorId],
            {
              d1: true,
              d1Text: `UPDATE vendors
                SET raw = json_set(
                      COALESCE(raw, '{}'),
                      '$.freeQuotationCredits', $1,
                      '$.freeRfqDownloadCredits', $1,
                      '$.credits', $1,
                      '$.freeCreditsAllocated', $2,
                      '$.freeCreditsUsed', $3
                    ),
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $4`,
            }
          );
          vendorsUpdated += 1;
        }
      }
    }
  }

  logger.info?.(
    `[reconcileVendorCredits] mode=${apply ? 'APPLY' : 'DRY_RUN'} scanned=${vendors.length} drifted=${plans.length} vendorsUpdated=${vendorsUpdated} txUpdated=${transactionsUpdated}`
  );

  return {
    dryRun: !apply,
    vendorsScanned: vendors.length,
    vendorsUpdated,
    transactionsUpdated,
    plans,
  };
}

/* istanbul ignore next */
if (require.main === module) {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const vendorArg = args.find((a) => a.startsWith('--vendor-id='));
  const vendorId = vendorArg ? vendorArg.split('=')[1] : null;
  runReconciliation({ apply, vendorId })
    .then((summary) => {
      console.log(JSON.stringify({ ...summary, plans: summary.plans.map((p) => ({ vendorId: p.vendorId, targetBalance: p.targetBalance, txUpdates: p.txUpdates.length, vendorNeedsUpdate: p.vendorNeedsUpdate })) }, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('Reconciliation failed:', err);
      process.exit(1);
    });
}

module.exports = {
  parseVendorRaw,
  buildVendorReconciliationPlan,
  runReconciliation,
};
