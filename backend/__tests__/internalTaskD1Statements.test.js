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
});
