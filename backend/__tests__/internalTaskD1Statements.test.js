// Internal task statements that failed or read too much on D1 (test environment logs, 2026-12-05),
// run against the real D1 schema (schema.d1.sql plus every migration) in node:sqlite with no
// ANALYZE statistics, as on D1.
//  - The approval sync after a credit task decision matched on approvals.internal_task_id, a column
//    approvals does not have ("no such column: internal_task_id"), so the linked request stayed Pending.
//  - The assignee list scanned every user (225,740 rows read per call) to find a few staff accounts.
const { DatabaseSync, createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
const { queryCache } = require('../src/db/queryCache');
const internalTaskQueries = require('../src/db/internalTaskQueries');
const { logger } = require('../src/services/loggerService');

const describeWithSqlite = DatabaseSync ? describe : describe.skip;

const ACTOR = { uuid: 'cm-1', name: 'Category Manager One', email: 'cm1@procucev.com' };

function insertTask(db, { id, status = 'Pending', approvalStatus = 'PENDING', accountId = 'buyer-1', quantity = 5 }) {
  db.prepare(`INSERT INTO internal_tasks (
      id, task_number, title, task_category, task_type, status, priority, approval_status,
      related_entity_type, related_entity_id, credit_account_type, credit_account_id, credit_quantity, raw
    ) VALUES (?, ?, ?, 'CREDIT_MANAGEMENT', 'Credit Addition', ?, 'High', ?, 'BUYER', ?, 'BUYER', ?, ?, '{}')`).run(
    id, `TSK-${id}`, `Credit request ${id}`, status, approvalStatus, accountId, accountId, quantity
  );
}

function insertApproval(db, { id, taskId, status = 'Pending' }) {
  db.prepare(`INSERT INTO approvals (id, request_number, module, status, raw)
    VALUES (?, ?, 'CREDITS', ?, ?)`).run(id, `REQ-${id}`, status, JSON.stringify({ request_type: 'Credit Addition', internal_task_id: taskId }));
}

const approvalRow = (db, id) => db.prepare('SELECT status, approver_name, approver_remarks FROM approvals WHERE id = ?').get(id);

describeWithSqlite('internal task statements on the D1 schema', () => {
  const previousEnv = globalThis.__CF_ENV__;
  let db;
  let statements;

  beforeEach(() => {
    db = createD1SqliteDatabase();
    statements = installD1Binding(db);
    queryCache.clear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    globalThis.__CF_ENV__ = previousEnv;
    queryCache.clear();
    db.close();
  });

  test('rejecting a credit task rejects only the approval request linked to it', async () => {
    insertTask(db, { id: 'tsk-r' });
    insertApproval(db, { id: 'appr-linked', taskId: 'tsk-r' });
    insertApproval(db, { id: 'appr-other', taskId: 'tsk-other' });
    insertApproval(db, { id: 'appr-decided', taskId: 'tsk-r', status: 'Approved' });
    const warn = jest.spyOn(logger, 'warn');

    const task = await internalTaskQueries.rejectCreditTask('tsk-r', ACTOR, 'Budget not approved');

    expect(task).toEqual(expect.objectContaining({ id: 'tsk-r', status: 'Closed', approval_status: 'REJECTED' }));
    expect(approvalRow(db, 'appr-linked')).toEqual({
      status: 'Rejected',
      approver_name: 'Category Manager One',
      approver_remarks: 'Budget not approved',
    });
    expect(approvalRow(db, 'appr-other').status).toBe('Pending');
    expect(approvalRow(db, 'appr-decided').status).toBe('Approved');
    expect(warn).not.toHaveBeenCalledWith('Internal task rejected but approvals sync failed', expect.anything(), 'INTERNAL_TASK_APPROVAL');
    // The pending requests are found through the status index, not by reading every approval.
    const sync = statements.find((s) => s.sql.startsWith('UPDATE approvals SET'));
    expect(sync.plan.join(' | ')).toContain('idx_approvals_status (status=?)');
  });

  test('approving a credit task credits the buyer and approves the approval request linked to it', async () => {
    db.prepare(`INSERT INTO buyer_accounts (id, corporate_email, status, is_active, raw)
      VALUES ('buyer-1', 'buyer@corp.test', 'ACTIVE_VERIFIED', 1, ?)`).run(JSON.stringify({ creditBalance: 10 }));
    insertTask(db, { id: 'tsk-a', quantity: 5 });
    insertApproval(db, { id: 'appr-linked', taskId: 'tsk-a' });
    insertApproval(db, { id: 'appr-other', taskId: 'tsk-other' });
    const warn = jest.spyOn(logger, 'warn');

    const task = await internalTaskQueries.approveCreditTask('tsk-a', ACTOR, 'Verified payment');

    expect(task).toEqual(expect.objectContaining({ id: 'tsk-a', approval_status: 'APPROVED' }));
    const balance = JSON.parse(db.prepare("SELECT raw FROM buyer_accounts WHERE id = 'buyer-1'").get().raw).creditBalance;
    expect(balance).toBe(15);
    expect(approvalRow(db, 'appr-linked')).toEqual({
      status: 'Approved',
      approver_name: 'Category Manager One',
      approver_remarks: 'Verified payment',
    });
    expect(approvalRow(db, 'appr-other').status).toBe('Pending');
    expect(warn).not.toHaveBeenCalledWith('Internal task approved but approvals sync failed', expect.anything(), 'INTERNAL_TASK_APPROVAL');
  });

  test('approving a seller credit deletion deducts vendor balance, updates connect quota, and records negative ledger entry on real D1 schema', async () => {
    const storeService = require('../src/services/storeService');
    const { reconcileVendorCreditLedger } = require('../src/services/vendorCreditLedgerService');
    jest.spyOn(storeService, 'getVendorById').mockReturnValue({
      id: 'vendor-connect-1',
      subscriptionPlan: 'connect',
      rfqDownloadsUsed: 11,
      bonusRfqCredits: 0,
    });
    const updateVendorSpy = jest.spyOn(storeService, 'updateVendor').mockImplementation(() => {});
    db.prepare(`INSERT INTO vendors (id, email, status, source, raw)
      VALUES ('vendor-connect-1', 'veera@vendor.test', 'VERIFIED', 'procucev_network', ?)`).run(
      JSON.stringify({ subscriptionPlan: 'connect', rfqDownloadsUsed: 11, bonusRfqCredits: 0, freeQuotationCredits: 0 })
    );
    db.prepare(`INSERT INTO vendor_credit_transactions (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key)
      VALUES ('vtx-init-1', 'vendor-connect-1', NULL, 'INITIAL_ALLOCATION', 50, 50, 'init-vendor-connect-1')`).run();
    for (let i = 1; i <= 11; i += 1) {
      db.prepare(`INSERT INTO vendor_credit_transactions (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key)
        VALUES (?, 'vendor-connect-1', ?, 'RFQ_UNLOCK', -1, ?, ?)`).run(
        `tx-unlock-${i}`, `rfq-${i}`, 50 - i, `unlock-vendor-connect-1-${i}`
      );
    }
    db.prepare(`INSERT INTO internal_tasks (
      id, task_number, title, task_category, task_type, status, priority, approval_status,
      related_entity_type, related_entity_id, credit_account_type, credit_account_id, credit_quantity, raw
    ) VALUES ('tsk-v-del', 'TSK-VDEL', 'Quote Credit Deduction Request: 10 Credits', 'CREDIT_MANAGEMENT', 'Credit Deletion', 'Pending Approval', 'High', 'PENDING', 'SELLER', 'vendor-connect-1', 'seller', 'vendor-connect-1', 10, ?)`).run(
      JSON.stringify({ request_type: 'Seller Credit Deletion' })
    );
    db.prepare(`INSERT INTO approvals (id, request_number, module, status, raw)
      VALUES ('appr-v-del', 'REQ-VDEL', 'Seller Credit Deletion', 'Pending', ?)`).run(
      JSON.stringify({ request_type: 'Seller Credit Deletion', internal_task_id: 'tsk-v-del' })
    );

    const task = await internalTaskQueries.approveCreditTask('tsk-v-del', ACTOR, 'Approved deduction');

    expect(task).toEqual(expect.objectContaining({
      id: 'tsk-v-del',
      status: 'Closed',
      approval_status: 'APPROVED',
      current_account_credits: 29,
    }));
    expect(updateVendorSpy).toHaveBeenCalledWith(
      'vendor-connect-1',
      expect.objectContaining({
        freeQuotationCredits: 29,
        rfqDownloadsUsed: 21,
        bonusRfqCredits: 0,
      }),
      { persist: false }
    );
    const vendorRaw = JSON.parse(db.prepare("SELECT raw FROM vendors WHERE id = 'vendor-connect-1'").get().raw);
    expect(vendorRaw.freeQuotationCredits).toBe(29);
    expect(vendorRaw.rfqDownloadsUsed).toBe(21);
    expect(vendorRaw.bonusRfqCredits).toBe(0);

    const txRows = db.prepare("SELECT * FROM vendor_credit_transactions WHERE vendor_id = 'vendor-connect-1'").all();
    const dedTx = txRows.find((r) => r.idempotency_key === 'task-approval-tsk-v-del');
    expect(dedTx).toEqual(expect.objectContaining({
      transaction_type: 'CREDIT_DEDUCTION',
      amount: -10,
      balance_after: 29,
    }));

    const ledger = reconcileVendorCreditLedger(txRows);
    expect(ledger).toEqual(expect.objectContaining({
      totalCreditsAllocated: 50,
      totalCreditsConsumed: 21,
      availableCredits: 29,
    }));
    expect(approvalRow(db, 'appr-v-del').status).toBe('Approved');
  });

  test('approving a seller credit addition on a connect vendor updates bonus quota when rfqDownloadsUsed is small on real D1 schema', async () => {
    const storeService = require('../src/services/storeService');
    const { reconcileVendorCreditLedger } = require('../src/services/vendorCreditLedgerService');
    jest.spyOn(storeService, 'getVendorById').mockReturnValue({
      id: 'vendor-connect-2',
      subscriptionPlan: 'connect',
      rfqDownloadsUsed: 2,
      bonusRfqCredits: 0,
    });
    const updateVendorSpy = jest.spyOn(storeService, 'updateVendor').mockImplementation(() => {});
    db.prepare(`INSERT INTO vendors (id, email, status, source, raw)
      VALUES ('vendor-connect-2', 'veera2@vendor.test', 'VERIFIED', 'procucev_network', ?)`).run(
      JSON.stringify({ subscriptionPlan: 'connect', rfqDownloadsUsed: 2, bonusRfqCredits: 0, freeQuotationCredits: 0 })
    );
    db.prepare(`INSERT INTO internal_tasks (
      id, task_number, title, task_category, task_type, status, priority, approval_status,
      related_entity_type, related_entity_id, credit_account_type, credit_account_id, credit_quantity, raw
    ) VALUES ('tsk-v-add', 'TSK-VADD', 'Quote Credit Allocation Request: 10 Credits', 'CREDIT_MANAGEMENT', 'Add Credits', 'Pending Approval', 'High', 'PENDING', 'SELLER', 'vendor-connect-2', 'seller', 'vendor-connect-2', 10, ?)`).run(
      JSON.stringify({ request_type: 'Seller Credit Addition' })
    );

    const task = await internalTaskQueries.approveCreditTask('tsk-v-add', ACTOR, 'Bonus credits');

    expect(task).toEqual(expect.objectContaining({
      id: 'tsk-v-add',
      approval_status: 'APPROVED',
      current_account_credits: 58,
    }));
    expect(updateVendorSpy).toHaveBeenCalledWith(
      'vendor-connect-2',
      expect.objectContaining({
        freeQuotationCredits: 58,
        rfqDownloadsUsed: 0,
        bonusRfqCredits: 8,
      }),
      { persist: false }
    );
    const vendorRaw = JSON.parse(db.prepare("SELECT raw FROM vendors WHERE id = 'vendor-connect-2'").get().raw);
    expect(vendorRaw.freeQuotationCredits).toBe(58);
    expect(vendorRaw.rfqDownloadsUsed).toBe(0);
    expect(vendorRaw.bonusRfqCredits).toBe(8);

    const txRows = db.prepare("SELECT * FROM vendor_credit_transactions WHERE vendor_id = 'vendor-connect-2'").all();
    const ledger = reconcileVendorCreditLedger(txRows);
    expect(ledger).toEqual(expect.objectContaining({
      totalCreditsAllocated: 58,
      totalCreditsConsumed: 0,
      availableCredits: 58,
    }));
  });

  test('the assignee list reads the staff roles first and their users through the role index', async () => {
    const insertUser = db.prepare(`INSERT INTO "user" (uuid, username, email, password, full_name, role_uuid)
      VALUES (?, ?, ?, 'x', ?, ?)`);
    for (let i = 0; i < 300; i += 1) {
      insertUser.run(`u-vendor-${i}`, `vendor${i}@vendors.test`, `vendor${i}@vendors.test`, `Vendor ${i}`, 'role-vendor');
    }
    insertUser.run('u-cm', 'cm@procucev.com', 'cm@procucev.com', 'Asha CM', 'role-category-manager');
    insertUser.run('u-admin', 'admin@procucev.com', 'admin@procucev.com', 'Ravi Admin', 'role-superuser');
    db.prepare(`INSERT INTO internal_tasks (id, task_number, title, status, assigned_to_user_id, assigned_to_name, raw)
      VALUES ('tsk-n', 'TSK-N', 'Call vendor', 'Open', 'u-ext', 'Former Staff', '{}')`).run();

    const assignees = await internalTaskQueries.getInternalAssignees();

    const names = assignees.map((assignee) => assignee.name).sort();
    expect(names).toEqual(expect.arrayContaining(['Asha CM', 'Ravi Admin', 'Former Staff']));
    expect(names.some((name) => name.startsWith('Vendor '))).toBe(false);
    const staffPlan = statements.find((s) => s.sql.includes('FROM "user" u')).plan.join(' | ');
    expect(staffPlan).toContain('SCAN role');
    expect(staffPlan).toMatch(/SEARCH u USING (COVERING )?INDEX idx_user_role_\w+ \(role_uuid=\?\)/);
    expect(staffPlan).not.toMatch(/(^| \| )SCAN u( |$)/);
  });

  test('approving vendor Trial Period and Discounts on D1 updates trial/discount fields without corrupting credits', async () => {
    const storeService = require('../src/services/storeService');
    jest.spyOn(storeService, 'updateVendor').mockImplementation(() => {});
    jest.spyOn(storeService, 'updateBuyerAccount').mockImplementation(() => {});

    db.prepare(`INSERT INTO vendors (id, email, status, source, raw)
      VALUES ('vendor-trial-1', 'vtrial@vendor.test', 'VERIFIED', 'procucev_network', ?)`).run(
      JSON.stringify({ subscriptionPlan: 'free_tier', rfqDownloadsUsed: 3, bonusRfqCredits: 0, freeQuotationCredits: 5 })
    );
    db.prepare(`INSERT INTO internal_tasks (
      id, task_number, title, task_category, task_type, status, priority, approval_status,
      related_entity_type, related_entity_id, credit_account_type, credit_account_id, credit_quantity, raw
    ) VALUES ('tsk-v-trial', 'TSK-VTRL', 'Trial Period Request: 30 Days', 'ONBOARDING', 'Trial Period', 'Pending Approval', 'High', 'PENDING', 'SELLER', 'vendor-trial-1', 'seller', 'vendor-trial-1', 30, ?)`).run(
      JSON.stringify({ request_type: 'Trial Period', duration_days: 30, selected_mode: 'Select Model', start_date: '2026-12-01', end_date: '2026-12-31' })
    );

    await internalTaskQueries.approveCreditTask('tsk-v-trial', ACTOR, 'Approved vendor trial');

    const vTrialRaw = JSON.parse(db.prepare("SELECT raw FROM vendors WHERE id = 'vendor-trial-1'").get().raw);
    expect(vTrialRaw.isTrialActive).toBe(true);
    expect(vTrialRaw.trialPeriodDays).toBe(30);
    expect(vTrialRaw.trialTier).toBe('Select Model');
    expect(vTrialRaw.trialStartDate).toBe('2026-11-30T18:30:00.000Z');
    expect(vTrialRaw.trialEndDate).toBe('2026-12-31T18:29:59.999Z');
    expect(vTrialRaw.rfqDownloadsUsed).toBe(3);
    expect(vTrialRaw.bonusRfqCredits).toBe(0);
    expect(vTrialRaw.freeQuotationCredits).toBe(5);
    const vTrialTx = db.prepare("SELECT * FROM vendor_credit_transactions WHERE idempotency_key = 'task-approval-tsk-v-trial'").get();
    expect(vTrialTx).toEqual(expect.objectContaining({
      transaction_type: 'TRIAL_GRANTED',
      amount: 0,
      balance_after: 5,
    }));

    // Discounts on Buyer and Vendor persist discountPercentage/subscriptionDiscount without adding free credits
    db.prepare(`INSERT INTO buyer_accounts (id, corporate_email, status, is_active, raw)
      VALUES ('buyer-disc-1', 'bdisc@corp.test', 'ACTIVE_VERIFIED', 1, ?)`).run(
      JSON.stringify({ creditBalance: 10, remainingFreeRFQs: 10 })
    );
    db.prepare(`INSERT INTO internal_tasks (
      id, task_number, title, task_category, task_type, status, priority, approval_status,
      related_entity_type, related_entity_id, credit_account_type, credit_account_id, credit_quantity, raw
    ) VALUES ('tsk-b-disc', 'TSK-BDISC', 'Discount Approval Request: 20%', 'CREDIT_MANAGEMENT', 'Discounts', 'Pending Approval', 'High', 'PENDING', 'BUYER', 'buyer-disc-1', 'buyer', 'buyer-disc-1', 20, ?)`).run(
      JSON.stringify({ request_type: 'Discounts', discount_percentage: 20 })
    );
    await internalTaskQueries.approveCreditTask('tsk-b-disc', ACTOR, 'Approved 20% discount');

    const bDiscRaw = JSON.parse(db.prepare("SELECT raw FROM buyer_accounts WHERE id = 'buyer-disc-1'").get().raw);
    expect(bDiscRaw.discountPercentage).toBe(20);
    expect(bDiscRaw.subscriptionDiscount).toBe('20%');
    expect(bDiscRaw.creditBalance).toBe(10);
    const bDiscTx = db.prepare("SELECT * FROM buyer_credit_transactions WHERE idempotency_key = 'task-approval-tsk-b-disc'").get();
    expect(bDiscTx).toEqual(expect.objectContaining({
      transaction_type: 'DISCOUNT_APPROVED',
      credits_added: 0,
      credits_consumed: 0,
      previous_balance: 10,
      updated_balance: 10,
    }));

    db.prepare(`INSERT INTO internal_tasks (
      id, task_number, title, task_category, task_type, status, priority, approval_status,
      related_entity_type, related_entity_id, credit_account_type, credit_account_id, credit_quantity, raw
    ) VALUES ('tsk-v-disc', 'TSK-VDISC', 'Discount Approval Request: 15%', 'CREDIT_MANAGEMENT', 'Discount', 'Pending Approval', 'High', 'PENDING', 'SELLER', 'vendor-trial-1', 'seller', 'vendor-trial-1', 15, ?)`).run(
      JSON.stringify({ request_type: 'Discount', discount_percentage: 15, selected_mode: 'Select Model' })
    );
    await internalTaskQueries.approveCreditTask('tsk-v-disc', ACTOR, 'Approved 15% seller discount');
    const vDiscRaw = JSON.parse(db.prepare("SELECT raw FROM vendors WHERE id = 'vendor-trial-1'").get().raw);
    expect(vDiscRaw.discountPercentage).toBe(15);
    expect(vDiscRaw.subscriptionDiscount).toBe('15%');
    expect(vDiscRaw.discountMode).toBe('Select Model');
    expect(vDiscRaw.freeQuotationCredits).toBe(5);
    const vDiscTx = db.prepare("SELECT * FROM vendor_credit_transactions WHERE idempotency_key = 'task-approval-tsk-v-disc'").get();
    expect(vDiscTx).toEqual(expect.objectContaining({
      transaction_type: 'DISCOUNT_APPROVED',
      amount: 0,
    }));
  });
});
