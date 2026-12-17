const {
  hasUnlimitedQuoteAccess,
  hasUnlimitedDownloadAccess,
} = require('../src/config/constants');
const {
  reconcileVendorCreditLedger,
  reconcileCreditsSnapshotWithLedger,
} = require('../src/services/vendorCreditLedgerService');
const {
  makeD1UnlockStatements,
} = require('../src/db/vendorRfqUnlockQueries');
const {
  makeD1VendorQuoteCreditStatements,
} = require('../src/db/vendorQuoteCreditQueries');
const {
  buildVendorReconciliationPlan,
  runReconciliation,
} = require('../scripts/reconcileVendorCredits');

describe('Vendor RFQ Credit Sync, Unlimited Tier, & Reconciliation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('UNLIMITED plan tier grants unlimited quote and download access without 0-credit blocking', async () => {
    const unlimitedVendor = { id: 'v-unlim-1', subscriptionPlan: 'UNLIMITED', freeQuotationCredits: 0 };
    const lowerUnlimitedVendor = { id: 'v-unlim-2', subscriptionPlan: 'unlimited', freeQuotationCredits: 0 };
    const freeVendor = { id: 'v-free-1', subscriptionPlan: 'premium', freeQuotationCredits: 0 };

    expect(hasUnlimitedQuoteAccess(unlimitedVendor)).toBe(true);
    expect(hasUnlimitedDownloadAccess(unlimitedVendor)).toBe(true);
    expect(hasUnlimitedQuoteAccess(lowerUnlimitedVendor)).toBe(true);
    expect(hasUnlimitedDownloadAccess(lowerUnlimitedVendor)).toBe(true);
    expect(hasUnlimitedQuoteAccess(freeVendor)).toBe(false);
    expect(hasUnlimitedDownloadAccess(freeVendor)).toBe(false);

    // D1 unlock and quote credit statements include subscriptionPlan = 'unlimited' check
    const unlockPlan = makeD1UnlockStatements({
      vendorId: 'v-unlim-1',
      rfqId: 'rfq-1',
      unlockId: 'ul-1',
      transactionId: 'tx-1',
      idempotencyKey: 'idem-1',
    });
    expect(unlockPlan.statements[3].text).toContain("lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) = 'unlimited'");

    const quoteCreditPlan = makeD1VendorQuoteCreditStatements({
      vendorId: 'v-unlim-1',
      rfqId: 'rfq-1',
      transactionId: 'tx-2',
      idempotencyKey: 'idem-2',
    });
    expect(quoteCreditPlan.statements[2].text).toContain("lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) = 'unlimited'");

    const reconciled = await reconcileCreditsSnapshotWithLedger(
      'v-unlim-1',
      { subscriptionPlan: 'UNLIMITED', freeCreditsRemaining: 0 },
      {
        pool: { hasStorage: () => true },
        domainQueries: { getVendorCreditTransactionsFromDB: async () => [] },
        logger: { warn: jest.fn() },
      }
    );
    expect(reconciled.isUnlimited).toBe(true);
    expect(reconciled.hasUnlimitedDownloads).toBe(true);
    expect(reconciled.isSubscribed).toBe(true);
  });

  test('top-up (+100, +1000) and deduction (-1, 0) keep navbar, billing summary, ledger, and approval task balances strictly equal', async () => {
    const pool = require('../src/db/pool');
    const storeService = require('../src/services/storeService');
    const domainQueries = require('../src/db/domainQueries');
    const vendorController = require('../src/controllers/vendorController');
    const vendorDossierExtensions = require('../src/controllers/vendorDossierExtensions');
    const internalTaskQueries = require('../src/db/internalTaskQueries');

    const vendor = {
      id: 'v-sync-1',
      email: 'sync@procucev.com',
      subscriptionPlan: 'UNLIMITED',
      rfqDownloadsUsed: 22, // intentionally stale snapshot counter
      freeCreditsUsed: 22,
      freeQuotationCredits: 1081,
    };

    const ledgerRows = [
      { id: 'vtx-add-1', transaction_type: 'CREDIT_GRANT', amount: 100, created_at: '2026-12-16T08:00:00Z' },
      { id: 'tx-d1', transaction_type: 'RFQ_UNLOCK', rfq_id: 'rfq-1', amount: -1, created_at: '2026-12-16T09:00:00Z' },
      { id: 'tx-d2', transaction_type: 'RFQ_UNLOCK', rfq_id: 'rfq-2', amount: -1, created_at: '2026-12-16T10:00:00Z' },
      { id: 'tx-q0', transaction_type: 'RFQ_QUOTE', rfq_id: 'rfq-2', amount: 0, created_at: '2026-12-16T10:05:00Z' },
      { id: 'vtx-add-2', transaction_type: 'CREDIT_GRANT', amount: 1000, created_at: '2026-12-16T11:00:00Z' },
    ];

    const expectedLedger = reconcileVendorCreditLedger(ledgerRows);
    expect(expectedLedger.totalCreditsAllocated).toBe(1100);
    expect(expectedLedger.totalCreditsConsumed).toBe(2);
    expect(expectedLedger.availableCredits).toBe(1098);

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendor);
    jest.spyOn(storeService, 'getVendorRfqCredits').mockReturnValue({
      vendorId: vendor.id,
      freeCreditsAllocated: 3,
      freeCreditsUsed: 22,
      freeCreditsRemaining: 1081,
      isSubscribed: true,
      hasUnlimitedDownloads: true,
      subscriptionPlan: 'UNLIMITED',
      unlockedRfqIds: [],
    });
    jest.spyOn(domainQueries, 'getVendorCreditTransactionsFromDB').mockResolvedValue(ledgerRows);
    jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);

    const navRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await vendorController.getVendorRfqCredits(
      { params: { id: vendor.id }, user: { role: 'vendor', email: vendor.email } },
      navRes,
      jest.fn()
    );
    const navData = navRes.json.mock.calls[0][0].data;

    const histRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await vendorDossierExtensions.getCreditHistory(
      { params: { id: vendor.id }, user: { role: 'vendor', email: vendor.email } },
      histRes,
      jest.fn()
    );
    const histBody = histRes.json.mock.calls[0][0];

    expect(navData.freeCreditsRemaining).toBe(1098);
    expect(histBody.summary.currentCreditBalance).toBe(1098);
    expect(histBody.summary.totalCreditsAllocated).toBe(1100);
    expect(histBody.summary.totalCreditsConsumed).toBe(2);
    expect(histBody.transactions[0].updatedBalance).toBe(1098);

    // Internal task lookup reads ledger_balance (1098) rather than stale vendors.credits
    jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (sql.includes('FROM internal_tasks')) {
        return {
          rows: [{
            id: 'task-1',
            task_number: 'TASK-1',
            title: 'Add Credits',
            status: 'New',
            approval_status: 'PENDING',
            credit_account_type: 'SELLER',
            credit_account_id: vendor.id,
            credit_quantity: 100,
            raw: JSON.stringify({}),
          }],
        };
      }
      if (sql.includes('FROM internal_task_activities')) return { rows: [] };
      if (sql.includes('FROM vendor_credit_transactions')) {
        return { rows: [{ ledger_count: 5, ledger_balance: 1098 }] };
      }
      if (sql.includes('FROM vendors')) {
        return { rows: [{ credits: 1081 }] };
      }
      return { rows: [] };
    });

    const task = await internalTaskQueries.getInternalTaskById('task-1');
    expect(task.current_account_credits).toBe(1098);

    // Also cover approved task snapshot hydration & empty-ledger fallback in getInternalTaskById
    jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (sql.includes('FROM internal_tasks')) {
        return {
          rows: [{
            id: 'task-2',
            task_number: 'TASK-2',
            title: 'Add Credits',
            status: 'Closed',
            approval_status: 'APPROVED',
            credit_account_type: 'SELLER',
            credit_account_id: vendor.id,
            credit_quantity: 100,
            raw: JSON.stringify({ approval_previous_balance: 81, approval_updated_balance: 181 }),
          }],
        };
      }
      if (sql.includes('FROM internal_task_activities')) return { rows: [] };
      if (sql.includes('FROM vendor_credit_transactions')) return { rows: [{ ledger_count: 0, ledger_balance: 0 }] };
      if (sql.includes('FROM vendors')) return { rows: [{ credits: 181 }] };
      return { rows: [] };
    });

    const approvedTask = await internalTaskQueries.getInternalTaskById('task-2');
    expect(approvedTask.current_account_credits).toBe(181);
    expect(approvedTask.approval_previous_balance).toBe(81);
    expect(approvedTask.approval_updated_balance).toBe(181);

    // Cover ledger query failure fallback in getInternalTaskById
    jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (sql.includes('FROM internal_tasks')) {
        return {
          rows: [{
            id: 'task-3',
            task_number: 'TASK-3',
            title: 'Add Credits',
            status: 'New',
            approval_status: 'PENDING',
            credit_account_type: 'VENDOR',
            credit_account_id: vendor.id,
            credit_quantity: 50,
            raw: '{}',
          }],
        };
      }
      if (sql.includes('FROM internal_task_activities')) return { rows: [] };
      if (sql.includes('FROM vendor_credit_transactions')) throw new Error('ledger table missing');
      if (sql.includes('FROM vendors')) return { rows: [{ credits: 42 }] };
      return { rows: [] };
    });
    const fallbackTask = await internalTaskQueries.getInternalTaskById('task-3');
    expect(fallbackTask.current_account_credits).toBe(42);
  });

  test('approveCreditTask uses vendor ledger balance on Postgres path and falls back if ledger query fails', async () => {
    const pool = require('../src/db/pool');
    const d1Bridge = require('../src/db/d1Bridge');
    const domainQueries = require('../src/db/domainQueries');
    const storeService = require('../src/services/storeService');
    const internalTaskQueries = require('../src/db/internalTaskQueries');

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(storeService, 'getVendorRfqCredits').mockReturnValue({ freeCreditsRemaining: 10 });
    jest.spyOn(storeService, 'updateVendor').mockImplementation(() => {});
    jest.spyOn(domainQueries, 'recordCreditTransactionInDB').mockResolvedValue({ id: 'vtx-1' });

    const makeClient = (ledgerBehavior) => ({
      query: jest.fn(async (sql) => {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
        if (sql.includes('FROM vendors WHERE id')) {
          return { rows: [{ id: 'v-pg-1', raw: JSON.stringify({ freeQuotationCredits: 10 }) }] };
        }
        if (sql.includes('FROM vendor_credit_transactions')) {
          if (ledgerBehavior === 'throw') throw new Error('ledger err');
          return { rows: [{ ledger_count: 2, ledger_balance: 75 }] };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    });

    jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (sql.includes('FROM internal_tasks')) {
        return {
          rows: [{
            id: 'task-pg-1',
            task_number: 'TASK-PG-1',
            title: 'Add Credits',
            status: 'New',
            approval_status: 'PENDING',
            credit_account_type: 'VENDOR',
            credit_account_id: 'v-pg-1',
            credit_quantity: 25,
            raw: '{}',
          }],
        };
      }
      return { rows: [] };
    });

    const origPool = pool.pool;
    try {
      const clientLedger = makeClient('ok');
      pool.pool = { connect: jest.fn().mockResolvedValueOnce(clientLedger) };
      await internalTaskQueries.approveCreditTask('task-pg-1', { id: 'adm-1', name: 'Admin' }, 'ok');
      expect(domainQueries.recordCreditTransactionInDB).toHaveBeenCalledWith(
        expect.objectContaining({ balanceAfter: 100 })
      );

      const clientErr = makeClient('throw');
      pool.pool = { connect: jest.fn().mockResolvedValueOnce(clientErr) };
      await internalTaskQueries.approveCreditTask('task-pg-1', { id: 'adm-1', name: 'Admin' }, 'fallback');
      expect(domainQueries.recordCreditTransactionInDB).toHaveBeenCalledWith(
        expect.objectContaining({ balanceAfter: 35 })
      );
    } finally {
      pool.pool = origPool;
    }
  });

  test('reconcileVendorCredits builds safe repair plan for positive-amount deductions and drifted balances', async () => {
    const plan = buildVendorReconciliationPlan(
      {
        id: 'v-drift-1',
        credits: 50,
        raw: JSON.stringify({ freeQuotationCredits: 50, freeCreditsAllocated: 100, freeCreditsUsed: 0 }),
      },
      [
        { id: 'tx-1', transaction_type: 'CREDIT_GRANT', amount: 100, balance_after: 100, created_at: '2026-12-01T00:00:00Z' },
        { id: 'tx-2', transaction_type: 'CREDIT_DEDUCTION', amount: 5, balance_after: 105, created_at: '2026-12-02T00:00:00Z' },
      ]
    );
    expect(plan.targetBalance).toBe(95);
    expect(plan.targetAllocated).toBe(100);
    expect(plan.targetUsed).toBe(5);
    expect(plan.txUpdates).toEqual([{ id: 'tx-2', amount: -5, balanceAfter: 95, signFixed: true }]);
    expect(plan.vendorNeedsUpdate).toBe(true);

    const mockPool = {
      hasStorage: () => true,
      query: jest.fn(async (sql) => {
        if (sql.includes('FROM vendors ORDER BY')) {
          return { rows: [{ id: 'v-drift-1', credits: 50, raw: '{}' }] };
        }
        if (sql.includes('FROM vendor_credit_transactions WHERE vendor_id')) {
          return {
            rows: [
              { id: 'tx-1', transaction_type: 'CREDIT_GRANT', amount: 100, balance_after: 100, created_at: '2026-12-01T00:00:00Z' },
              { id: 'tx-2', transaction_type: 'CREDIT_DEDUCTION', amount: 5, balance_after: 105, created_at: '2026-12-02T00:00:00Z' },
            ],
          };
        }
        return { rows: [] };
      }),
    };

    const dryRes = await runReconciliation({ pool: mockPool, apply: false, logger: { info: jest.fn() } });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.vendorsUpdated).toBe(0);
    expect(dryRes.plans).toHaveLength(1);

    const applyRes = await runReconciliation({ pool: mockPool, apply: true, logger: { info: jest.fn() } });
    expect(applyRes.dryRun).toBe(false);
    expect(applyRes.vendorsUpdated).toBe(1);
    expect(applyRes.transactionsUpdated).toBe(1);
  });
});
