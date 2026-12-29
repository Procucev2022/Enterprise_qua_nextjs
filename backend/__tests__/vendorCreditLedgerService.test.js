const {
  reconcileVendorCreditLedger,
  classifyTransaction,
  formatTransactionDescription,
  compareAsc,
  compareDesc,
} = require('../src/services/vendorCreditLedgerService');

describe('vendorCreditLedgerService', () => {
  test('computes running balance_after in created_at ASC, id ASC order and sorts output DESC', () => {
    const txs = [
      { id: 'tx-3', transaction_type: 'RFQ_QUOTE', rfq_id: 'rfq-2', amount: 0, created_at: '2026-12-03T10:00:00.000Z' },
      { id: 'tx-2', transaction_type: 'RFQ_UNLOCK', rfq_id: 'rfq-1', amount: -1, created_at: '2026-12-02T10:00:00.000Z' },
      { id: 'tx-1', transaction_type: 'SUBSCRIPTION_PURCHASE', amount: 50, created_at: '2026-12-01T10:00:00.000Z' },
      { id: 'tx-4', transaction_type: 'SUBSCRIPTION_UPGRADE', amount: 100, created_at: '2026-12-04T10:00:00.000Z' },
      { id: 'tx-5', transaction_type: 'RFQ_QUOTE', rfq_id: 'rfq-3', amount: -1, created_at: '2026-12-04T10:00:00.000Z' },
    ];

    const result = reconcileVendorCreditLedger(txs);

    expect(result.totalCreditsAllocated).toBe(150);
    expect(result.totalCreditsConsumed).toBe(2);
    expect(result.availableCredits).toBe(148);
    expect(result.purchasedCredits).toBe(150);
    expect(result.availableCredits).toBe(result.totalCreditsAllocated - result.totalCreditsConsumed);

    // Display order: created_at DESC, id DESC (tx-5 then tx-4 on same timestamp)
    expect(result.entries.map((e) => e.raw.id)).toEqual(['tx-5', 'tx-4', 'tx-3', 'tx-2', 'tx-1']);
    expect(result.entries.map((e) => e.computedBalanceAfter)).toEqual([148, 149, 49, 49, 50]);

    // 0-credit RFQ_QUOTE must never be labelled "Credit top-up (0 Credits)"
    const zeroRfqEntry = result.entries.find((e) => e.raw.id === 'tx-3');
    expect(zeroRfqEntry.isDeduction).toBe(true);
    expect(zeroRfqEntry.description).toBe('Quotation Submission (0 Credits)');
    expect(zeroRfqEntry.description).not.toContain('Credit top-up');
  });

  test('covers all classification, description, and comparator edge cases', () => {
    expect(compareAsc({ created_at: null, id: 'a' }, { created_at: 'invalid-date', id: 'b' })).toBeLessThan(0);
    expect(compareDesc({ created_at: '2026-12-01T00:00:00Z', id: 'a' }, { created_at: '2026-12-02T00:00:00Z', id: 'b' })).toBeGreaterThan(0);

    const init = classifyTransaction({ transaction_type: 'INITIAL_ALLOCATION', amount: 5 });
    expect(formatTransactionDescription({}, init)).toBe('Initial Credit Allocation (5 Credits)');

    const refund = classifyTransaction({ transaction_type: 'RFQ_REFUND', amount: 1 });
    expect(formatTransactionDescription({}, refund)).toBe('RFQ Credit Refund (+1 Credit)');

    const topup = classifyTransaction({ transaction_type: 'MANUAL_TOPUP', amount: 10 });
    expect(formatTransactionDescription({}, topup)).toBe('Credit top-up (10 Credits)');

    const custom = formatTransactionDescription({ description: 'Custom Note' }, topup);
    expect(custom).toBe('Custom Note');

    const ledger = reconcileVendorCreditLedger([
      { id: 't1', transaction_type: 'INITIAL_ALLOCATION', amount: 5, created_at: '2026-12-01T00:00:00Z' },
      { id: 't2', transaction_type: 'RFQ_REFUND', rfq_id: 'r1', amount: 1, created_at: '2026-12-02T00:00:00Z' },
    ]);
    expect(ledger.adjustedCredits).toBe(1);
    expect(ledger.totalCreditsAllocated).toBe(6);
    expect(ledger.availableCredits).toBe(6);
    expect(reconcileVendorCreditLedger(null).entries).toEqual([]);

    const { formatCreditHistoryEntries } = require('../src/services/vendorCreditLedgerService');
    expect(formatCreditHistoryEntries(null)).toEqual([]);
    const formatted = formatCreditHistoryEntries(
      reconcileVendorCreditLedger([
        { id: 'f1', amount: -1, rfq_id: 'rfq-1', created_at: '2026-12-01T00:00:00Z' },
        { id: 'f2', amount: 2, notes: 'bonus', created_at: '2026-12-02T00:00:00Z' },
      ]),
      new Map([['rfq-1', 'RFQ-001']])
    );
    expect(formatted[0]).toMatchObject({ transactionType: 'Credits Added', notes: 'bonus', creditsAdded: 2 });
    expect(formatted[1]).toMatchObject({ transactionType: 'Credits Consumed', relatedRfqId: 'RFQ-001', creditsConsumed: 1 });
  });

  test('keeps exact signed running balance_after so allocated - consumed === available === latest balanceAfter', () => {
    const ledger = reconcileVendorCreditLedger([
      { id: 'd1', transaction_type: 'RFQ_UNLOCK', rfq_id: 'r1', amount: -1, created_at: '2026-11-18T05:41:55Z' },
      { id: 'd2', transaction_type: 'CREDIT_DEDUCTION', amount: 3, created_at: '2026-11-22T03:45:55Z' },
      { id: 'd3', transaction_type: 'RFQ_QUOTE', rfq_id: 'r2', amount: -1, created_at: '2026-11-26T05:25:00Z' },
      { id: 'sub1', transaction_type: 'SUBSCRIPTION_UPGRADE', amount: 50, created_at: '2026-12-07T10:00:50Z' },
    ]);
    // Early deductions (-1, -3, -1 = -5) are preserved instead of floored to 0, preventing the +5 drift.
    expect(ledger.totalCreditsAllocated).toBe(50);
    expect(ledger.totalCreditsConsumed).toBe(5);
    expect(ledger.availableCredits).toBe(45);
    expect(ledger.entries[0].computedBalanceAfter).toBe(ledger.availableCredits);
    expect(ledger.entries.map((e) => e.computedBalanceAfter)).toEqual([45, -5, -4, -1]);
  });

  test('vendorController.getVendorRfqCredits reconciles header credits from ledger and falls back on DB error', async () => {
    const pool = require('../src/db/pool');
    const storeService = require('../src/services/storeService');
    const domainQueries = require('../src/db/domainQueries');
    const vendorController = require('../src/controllers/vendorController');

    const vendor = { id: 'v-hdr-1', email: 'hdr@test.com', subscriptionPlan: 'select', rfqDownloadsUsed: 0 };
    jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendor);
    jest.spyOn(storeService, 'getVendorRfqCredits').mockImplementation(() => ({
      vendorId: 'v-hdr-1',
      freeCreditsAllocated: 100,
      freeCreditsUsed: 0,
      freeCreditsRemaining: 100,
      isSubscribed: true,
      subscriptionPlan: 'select',
      unlockedRfqIds: [],
    }));
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'getVendorCreditTransactionsFromDB')
      .mockResolvedValueOnce([
        { id: 't-p1', transaction_type: 'SUBSCRIPTION_PURCHASE', amount: 50, created_at: '2026-12-01T00:00:00Z' },
        { id: 't-u1', transaction_type: 'SUBSCRIPTION_UPGRADE', amount: 100, created_at: '2026-12-02T00:00:00Z' },
        { id: 't-q1', transaction_type: 'RFQ_QUOTE', rfq_id: 'r-1', amount: -2, created_at: '2026-12-03T00:00:00Z' },
      ])
      .mockRejectedValueOnce(new Error('ledger read failed'));

    const resOk = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await vendorController.getVendorRfqCredits(
      { params: { id: 'v-hdr-1' }, user: { role: 'vendor', email: 'hdr@test.com' } },
      resOk,
      jest.fn()
    );
    expect(resOk.json).toHaveBeenCalledWith({
      success: true,
      data: expect.objectContaining({
        freeCreditsAllocated: 150,
        freeCreditsUsed: 2,
        freeCreditsRemaining: 148,
      }),
    });

    const resErr = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await vendorController.getVendorRfqCredits(
      { params: { id: 'v-hdr-1' }, user: { role: 'vendor', email: 'hdr@test.com' } },
      resErr,
      jest.fn()
    );
    expect(resErr.json).toHaveBeenCalledWith({
      success: true,
      data: expect.objectContaining({ freeCreditsRemaining: 100 }),
    });
  });

  test('vendorDossierExtensions.getCreditHistory maps SUBSCRIPTION_PURCHASE to Subscription Upgrade', async () => {
    const storeService = require('../src/services/storeService');
    const domainQueries = require('../src/db/domainQueries');
    const vendorDossierExtensions = require('../src/controllers/vendorDossierExtensions');

    const vendor = { id: 'v-pur-1', email: 'pur@test.com', subscriptionPlan: 'select' };
    jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendor);
    jest.spyOn(storeService, 'getVendorRfqCredits').mockReturnValue({
      vendorId: 'v-pur-1',
      freeCreditsAllocated: 50,
      freeCreditsUsed: 0,
      freeCreditsRemaining: 50,
      isSubscribed: false,
      subscriptionPlan: 'select',
      unlockedRfqIds: [],
    });
    jest.spyOn(domainQueries, 'getVendorCreditTransactionsFromDB').mockResolvedValueOnce([
      { id: 'tx-alloc', transaction_type: 'CREDIT_ALLOCATION', amount: 5, created_at: '2026-11-30T00:00:00Z' },
      { id: 'tx-p1', transaction_type: 'SUBSCRIPTION_PURCHASE', amount: 50, created_at: '2026-12-01T00:00:00Z' },
    ]);

    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await vendorDossierExtensions.getCreditHistory(
      { params: { id: 'v-pur-1' }, user: { role: 'admin', email: 'admin@procucev.com' } },
      res,
      jest.fn()
    );
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        summary: expect.objectContaining({ isSubscribed: true, totalCreditsAllocated: 55 }),
        transactions: expect.arrayContaining([
          expect.objectContaining({ id: 'tx-p1', creditSource: 'Subscription Upgrade', creditsAdded: 50, updatedBalance: 55 }),
          expect.objectContaining({ id: 'tx-alloc', creditSource: 'Free Tier Allocation', creditsAdded: 5, updatedBalance: 5 }),
        ]),
      })
    );

    const mockRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });
    const res401 = mockRes();
    expect(vendorDossierExtensions.assertCategoryManagerOrAdmin({ user: null }, res401)).toBe(false);
    expect(res401.status).toHaveBeenCalledWith(401);

    const res403 = mockRes();
    expect(vendorDossierExtensions.assertCategoryManagerOrAdmin({ user: { role: 'vendor' } }, res403)).toBe(false);
    expect(res403.status).toHaveBeenCalledWith(403);

    jest.spyOn(storeService, 'getVendorById').mockImplementationOnce(() => {
      throw Object.assign(new Error('db down'), { code: 'PERSISTENCE_UNAVAILABLE' });
    });
    const res503 = mockRes();
    await vendorDossierExtensions.getCreditHistory(
      { params: { id: 'v-err' }, user: { role: 'admin', email: 'admin@procucev.com' } },
      res503,
      jest.fn()
    );
    expect(res503.status).toHaveBeenCalledWith(503);

    // Connect plan fallback + getRFQByIdAsync error fallback + getRFQById sync fallback
    jest.spyOn(storeService, 'getVendorById').mockReturnValue({ id: 'v-conn-1', name: 'Conn', subscriptionPlan: 'connect' });
    jest.spyOn(storeService, 'getVendorRfqCredits').mockReturnValue({
      vendorId: 'v-conn-1',
      freeCreditsAllocated: 50,
      freeCreditsUsed: 1,
      freeCreditsRemaining: 49,
      isSubscribed: false,
      subscriptionPlan: 'connect',
      unlockedRfqIds: [],
    });
    jest.spyOn(domainQueries, 'getVendorCreditTransactionsFromDB').mockResolvedValueOnce([
      { id: 'tx-c1', transaction_type: 'RFQ_UNLOCK', rfq_id: 'rfq-err', amount: -1, created_at: '2026-12-01T00:00:00Z' },
    ]);
    jest.spyOn(storeService, 'getRFQByIdAsync').mockRejectedValueOnce(new Error('rfq lookup err'));
    const resConn = mockRes();
    await vendorDossierExtensions.getCreditHistory(
      { params: { id: 'v-conn-1' }, user: { role: 'admin', email: 'admin@procucev.com' } },
      resConn,
      jest.fn()
    );
    expect(resConn.json).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: expect.objectContaining({ isSubscribed: true }),
        transactions: [expect.objectContaining({ relatedRfqId: 'rfq-err' })],
      })
    );

    const origAsync = storeService.getRFQByIdAsync;
    storeService.getRFQByIdAsync = undefined;
    jest.spyOn(storeService, 'getRFQById').mockReturnValueOnce({ id: 'rfq-sync', rfqNumber: 'RFQ-SYNC-1' });
    jest.spyOn(domainQueries, 'getVendorCreditTransactionsFromDB').mockResolvedValueOnce([
      { id: 'tx-c2', transaction_type: 'RFQ_UNLOCK', rfq_id: 'rfq-sync', amount: -1, created_at: '2026-12-01T00:00:00Z' },
    ]);
    const resSync = mockRes();
    try {
      await vendorDossierExtensions.getCreditHistory(
        { params: { id: 'v-conn-1' }, user: { role: 'admin', email: 'admin@procucev.com' } },
        resSync,
        jest.fn()
      );
      expect(resSync.json).toHaveBeenCalledWith(
        expect.objectContaining({
          transactions: [expect.objectContaining({ relatedRfqId: 'RFQ-SYNC-1' })],
        })
      );
    } finally {
      storeService.getRFQByIdAsync = origAsync;
    }

    const zohoReconciliationService = require('../src/services/zohoReconciliationService');
    jest.spyOn(storeService, 'getPaymentLinksForVendor').mockResolvedValue([{ id: 'pl-no-plan' }]);
    jest.spyOn(zohoReconciliationService, 'reconcilePendingLinks').mockResolvedValueOnce(1);
    const resPayHist = mockRes();
    await vendorDossierExtensions.getVendorPaymentHistory(
      { params: { id: 'v-conn-1' }, user: { role: 'admin', email: 'admin@procucev.com' } },
      resPayHist,
      jest.fn()
    );
    expect(resPayHist.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

    // Cover getSellerDirectoryKPIStats catch branch and 404 on getVendorPaymentHistory
    const directoryKPIQueries = require('../src/db/directoryKPIQueries');
    jest.spyOn(directoryKPIQueries, 'getSellerDirectoryKPIStatsFromDB').mockRejectedValueOnce(new Error('kpi err'));
    const nextKpi = jest.fn();
    await vendorDossierExtensions.getSellerDirectoryKPIStats(
      { user: { role: 'admin', email: 'admin@procucev.com' } },
      mockRes(),
      nextKpi
    );
    expect(nextKpi).toHaveBeenCalled();

    jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce(null);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce(null);
    const res404Pay = mockRes();
    await vendorDossierExtensions.getVendorPaymentHistory(
      { params: { id: 'v-missing' }, user: { role: 'admin', email: 'admin@procucev.com' } },
      res404Pay,
      jest.fn()
    );
    expect(res404Pay.status).toHaveBeenCalledWith(404);
  });

  test('reconcileCreditsSnapshotWithLedger is strictly read-only and preserves carryover stacking', async () => {
    const {
      reconcileCreditsSnapshotWithLedger,
      ensureInitialAllocationIfMissing,
    } = require('../src/services/vendorCreditLedgerService');

    const mockDomainQueries = {
      getVendorCreditTransactionsFromDB: jest.fn().mockResolvedValue([
        { id: 'tx-1', transaction_type: 'RFQ_UNLOCK', rfq_id: 'rfq-1', amount: -1, created_at: '2026-12-28T06:00:00Z' },
        { id: 'tx-2', transaction_type: 'SUBSCRIPTION_PURCHASE', amount: 50, created_at: '2026-12-28T07:00:00Z' },
        { id: 'tx-3', transaction_type: 'SUBSCRIPTION_UPGRADE', amount: 50, created_at: '2026-12-29T07:00:00Z' },
      ]),
      recordCreditTransactionInDB: jest.fn(),
    };

    const result = await reconcileCreditsSnapshotWithLedger(
      'v-conn-stack-1',
      { subscriptionPlan: 'connect', freeCreditsAllocated: 50, freeCreditsRemaining: 49, isSubscribed: true },
      { pool: { hasStorage: () => true }, domainQueries: mockDomainQueries, logger: { warn: jest.fn() } }
    );

    // Zero writes on GET/reconciliation path, and Connect renewal stacking (>50) is NOT clamped.
    expect(mockDomainQueries.recordCreditTransactionInDB).not.toHaveBeenCalled();
    expect(result.freeCreditsAllocated).toBe(100);
    expect(result.freeCreditsUsed).toBe(1);
    expect(result.freeCreditsRemaining).toBe(99);
    expect(result.totalCreditsAllocated).toBe(100);
    expect(result.totalCreditsConsumed).toBe(1);
    expect(result.availableCredits).toBe(99);

    // ensureInitialAllocationIfMissing is also strictly read-only even when rows lack INITIAL_ALLOCATION
    const seeded = await ensureInitialAllocationIfMissing(
      'v-new-1',
      [{ id: 'tx-1', transaction_type: 'RFQ_UNLOCK', rfq_id: 'rfq-1', amount: -1, created_at: '2026-12-28T06:00:00Z' }],
      5,
      mockDomainQueries,
      { isSubscribed: false }
    );
    expect(mockDomainQueries.recordCreditTransactionInDB).not.toHaveBeenCalled();
    expect(seeded).toHaveLength(2);
    expect(seeded[0]).toMatchObject({ transaction_type: 'INITIAL_ALLOCATION', amount: 5 });

    // Unlimited, empty, already-initialized, subscribed without pre-sub deduction, or 0-allocated skips backfill
    expect(await ensureInitialAllocationIfMissing('', [])).toEqual([]);
    expect(await ensureInitialAllocationIfMissing('v-init', [{ transactionType: 'INITIAL_ALLOCATION', amount: 5 }], 5)).toHaveLength(1);
    expect(await ensureInitialAllocationIfMissing('v-u', [{ amount: -1 }], 5, null, { isUnlimited: true })).toHaveLength(1);
    expect(await ensureInitialAllocationIfMissing('v-sub', [{ amount: 50, created_at: '2026-12-01T00:00:00Z' }, { amount: -1, created_at: '2026-12-02T00:00:00Z' }], 5, null, { isSubscribed: true })).toHaveLength(2);
    expect(await ensureInitialAllocationIfMissing('v-0', [{ amount: -1 }], 0, null, { isSubscribed: false })).toHaveLength(1);
  });
});
