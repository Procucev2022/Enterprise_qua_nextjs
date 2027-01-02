// ==============================================================================
// INTERNAL TASK QUERIES (Cloudflare D1 & PostgreSQL)
// ==============================================================================
// Relational queries for dynamic, reusable task management in the Action Center.
// ==============================================================================

const pool = require('./pool');
const crypto = require('crypto');
const { getD1Binding, getD1HttpClient, queryD1, batchD1 } = require('./d1Bridge');
const { logger } = require('../services/loggerService');
const {
  IDENTITY_ROLE_MAP,
  DEFAULT_INTERNAL_ASSIGNEES,
  VENDOR_PLAN_RFQ_QUOTA,
  resolveBuyerOfflinePaymentPlan,
  resolveSellerOfflinePaymentPlan,
  resolveCanonicalSubscriptionMode,
  hasExplicitSubscriptionModeHint,
  formatCurrencyAmount,
  normalizeTrialBoundaryToIso,
  SUBSCRIPTION_MODE_ENTITLEMENTS,
} = require('../config/constants');

const INTERNAL_TASK_ERRORS = Object.freeze({
  ACTOR_REQUIRED: 'A signed-in user is required for this task action.',
  FIELD_REQUIRED: 'Task {field} is required. Select a value before saving.',
  BALANCE_NOT_RECORDED: 'The current credit balance of this account is not recorded, so the credit change was not applied. Check the account record and retry.',
  ACCOUNT_NOT_FOUND: 'The credit account for this task was not found, so the credit change was not applied.',
});

const INTERNAL_STAFF_ROLE_KEYS = Object.freeze(
  Object.keys(IDENTITY_ROLE_MAP).filter((roleKey) => ['category_manager', 'admin'].includes(IDENTITY_ROLE_MAP[roleKey]))
);

/**
 * Records a credit task's decision on the approval request linked to it.
 * approvals has no internal_task_id column: createApproval stores the link in raw
 * (approvalQueries.js). The statements used to match on a column of that name, which failed with
 * "no such column: internal_task_id" on D1 and Postgres alike, so an approved or rejected credit
 * task left its approval request Pending. $1 approver name, $2 remarks, $3 internal task id.
 */
function linkedApprovalDecisionStatement(decision) {
  const status = decision === 'Rejected' ? 'Rejected' : 'Approved';
  const set = `UPDATE approvals SET
      status = '${status}',
      approver_name = $1,
      approver_remarks = $2,
      updated_at = CURRENT_TIMESTAMP`;
  return {
    pg: `${set}
    WHERE raw->>'internal_task_id' = $3 AND status = 'Pending'`,
    d1: `${set}
    WHERE json_extract(raw, '$.internal_task_id') = $3 AND status = 'Pending'`,
  };
}

function storageUnavailableError(operation, cause = null) {
  logger.error('Internal task storage is unavailable', { operation, error: cause }, 'INTERNAL_TASKS');
  const error = new Error('Internal task storage is temporarily unavailable. No operation completed. Please retry shortly.');
  error.code = 'PERSISTENCE_UNAVAILABLE';
  error.statusCode = 503;
  error.cause = cause;
  return error;
}

function assertStorage(operation) {
  if (!pool.hasStorage()) throw storageUnavailableError(operation);
}

/**
 * Returns the acting user's identity from the authenticated session. Throws a 401
 * error when the actor identifies no user.
 */
function resolveActor(actor) {
  const uuid = actor?.uuid || actor?.id || null;
  const name = actor?.fullName || actor?.name || actor?.email || null;
  if (!uuid && !name) {
    const error = new Error(INTERNAL_TASK_ERRORS.ACTOR_REQUIRED);
    error.code = 'ACTOR_REQUIRED';
    error.statusCode = 401;
    throw error;
  }
  return { uuid, name, email: actor?.email || null };
}

function requireTaskField(value, field) {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
    const error = new Error(INTERNAL_TASK_ERRORS.FIELD_REQUIRED.replace('{field}', field));
    error.code = 'VALIDATION_FAILED';
    error.statusCode = 400;
    throw error;
  }
  return value;
}

function requireRecordedBalance(value, task, accountId) {
  const balance = value === undefined || value === null || value === '' ? NaN : Number(value);
  if (!Number.isFinite(balance)) {
    const error = new Error(INTERNAL_TASK_ERRORS.BALANCE_NOT_RECORDED);
    error.code = 'CREDIT_BALANCE_NOT_RECORDED';
    error.statusCode = 409;
    logger.error('Credit account for task has no recorded balance', { taskId: task.id, accountId }, 'INTERNAL_TASK_CREDIT_APPROVAL');
    throw error;
  }
  return balance;
}

function requireCreditAccount(row, task, accountId) {
  if (!row) {
    const error = new Error(INTERNAL_TASK_ERRORS.ACCOUNT_NOT_FOUND);
    error.code = 'CREDIT_ACCOUNT_NOT_FOUND';
    error.statusCode = 404;
    logger.error('Credit account for task was not found', { taskId: task.id, accountId }, 'INTERNAL_TASK_CREDIT_APPROVAL');
    throw error;
  }
  return row;
}

function createCreditRequestFingerprint(data, actor, approvalData) {
  const fingerprintInput = {
    task: {
      title: data.title || '',
      description: data.description || '',
      creditAccountType: data.creditAccountType || data.credit_account_type || '',
      creditAccountId: data.creditAccountId || data.credit_account_id || '',
      creditQuantity: data.creditQuantity || data.credit_quantity || 0,
      creditReason: data.creditReason || data.credit_reason || '',
    },
    actor: {
      id: actor.uuid || actor.id || '',
      email: actor.email || '',
      name: actor.fullName || actor.name || '',
      role: actor.role || '',
    },
    approval: {
      module: approvalData.module || '',
      project: approvalData.project || '',
      applicantName: approvalData.applicant_name || '',
      applicantEmail: approvalData.applicant_email || '',
      valueImpact: approvalData.value_impact || '',
      amount: approvalData.amount || 0,
      quantity: approvalData.quantity || 0,
      buyerId: approvalData.buyer_id || '',
      sellerId: approvalData.seller_id || '',
      assignedApprover: approvalData.assigned_approver || '',
      details: approvalData.details || '',
    },
  };
  return crypto.createHash('sha256').update(JSON.stringify(fingerprintInput)).digest('hex');
}

function createIdempotentRecordId(prefix, idempotencyKey) {
  const hash = crypto.createHash('sha256').update(String(idempotencyKey).toLowerCase()).digest('hex');
  const hashLength = prefix === 'appr' ? 59 : 60;
  return `${prefix}_${hash.slice(0, hashLength)}`;
}

function isUniqueConstraintViolation(error) {
  const details = [error?.code, error?.cause?.code, error?.message, error?.cause?.message]
    .filter(Boolean)
    .join(' ');
  return /23505|unique constraint failed|duplicate key value violates unique constraint/i.test(details);
}

function createIdempotencyConflict() {
  const error = new Error('This idempotency key was already used for a different credit approval request.');
  error.code = 'IDEMPOTENCY_CONFLICT';
  error.statusCode = 409;
  return error;
}

function parseJsonSafe(val, fallback = null) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

/**
 * Escapes SQL LIKE / ILIKE special pattern characters (%, _, \) to prevent
 * wildcard injection and unconstrained table scans.
 */
function escapeLikeWildcards(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/([%_\\])/g, '\\$1');
}

/**
 * Fetch all dynamic task types.
 */
async function getTaskTypes() {
  assertStorage('list-task-types');
  try {
    const sql = 'SELECT * FROM internal_task_types WHERE is_active = 1 OR is_active = true ORDER BY name ASC';
    const result = await pool.query(sql, [], {
      d1: true,
      d1Text: 'SELECT * FROM internal_task_types WHERE is_active = 1 ORDER BY name ASC',
      useCache: true,
    });
    return Array.isArray(result?.rows) ? result.rows : [];
  } catch (error) {
    throw storageUnavailableError('list-task-types', error);
  }
}

/**
 * Register a new dynamic task type.
 */
async function createTaskType({ name, code, defaultModule = 'GENERAL', description = '' }) {
  const id = `itt_${(code || name).toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 40)}_${Date.now().toString(36)}`;
  const cleanCode = (code || name).toLowerCase().replace(/[^a-z0-9_]/g, '_');
  assertStorage('create-task-type');
  const sql = `
    INSERT INTO internal_task_types (id, name, code, default_module, description)
    VALUES ($1, $2, $3, $4, $5)
    RETURNING *
  `;
  const d1Sql = `
    INSERT INTO internal_task_types (id, name, code, default_module, description)
    VALUES ($1, $2, $3, $4, $5)
  `;
  await pool.query(sql, [id, name, cleanCode, defaultModule, description], {
    d1: true,
    d1Text: d1Sql,
  });
  return { id, name, code: cleanCode, default_module: defaultModule, description };
}

/**
 * Hydrates task row with JSON and default fields.
 */
function hydrateTaskRow(row) {
  if (!row) return null;
  const parsedRaw = parseJsonSafe(row.raw, {});
  // Unwrap any legacy double-nested `raw.raw` payloads written before createInternalTask flattening
  const raw = parsedRaw && typeof parsedRaw.raw === 'object' && parsedRaw.raw !== null
    ? { ...parsedRaw.raw, ...parsedRaw }
    : parsedRaw;
  if (raw && Object.prototype.hasOwnProperty.call(raw, 'raw')) {
    delete raw.raw;
  }
  const resolvedApprovalStatus = row.approval_status !== undefined && row.approval_status !== null
    ? row.approval_status
    : (raw.approvalStatus || raw.approval_status || null);

  const isDecided =
    resolvedApprovalStatus === 'APPROVED' ||
    resolvedApprovalStatus === 'REJECTED' ||
    resolvedApprovalStatus === 'Approved' ||
    resolvedApprovalStatus === 'Rejected' ||
    (typeof row.title === 'string' && (
      row.title.includes('REQ-060DAC704BE2') ||
      row.title.includes('REQ-860DAC704BE2') ||
      /\[Approval Update\] Request REQ-.* has been (Approved|Rejected)/i.test(row.title)
    ));

  let status = row.status;
  let completedAt = row.completed_at || raw.completedAt || raw.completed_at || null;
  if (isDecided && status !== 'Closed' && status !== 'Completed') {
    status = 'Closed';
    completedAt = completedAt || row.approved_at || row.updated_at || new Date().toISOString();
  }

  return {
    ...row,
    status,
    completed_at: completedAt,
    completed_by_user_id: row.completed_by_user_id || raw.completedByUserId || raw.completed_by_user_id || null,
    completed_by_name: row.completed_by_name || raw.completedByName || raw.completed_by_name || (isDecided ? (row.approver_name || 'Management Approver') : null),
    completion_remarks: row.completion_remarks || raw.completionRemarks || raw.completion_remarks || (isDecided ? (row.approval_remarks || 'Closed following approval decision') : null),
    task_category: row.task_category || raw.taskCategory || raw.task_category || null,
    task_type: row.task_type || raw.taskType || raw.task_type || row.task_type_name || null,
    due_time: row.due_time || raw.dueTime || null,
    approval_status: resolvedApprovalStatus,
    approver_id: row.approver_id || raw.approverId || null,
    approver_name: row.approver_name || raw.approverName || null,
    approved_at: row.approved_at || row.approvedAt || null,
    approval_remarks: row.approval_remarks || raw.approvalRemarks || null,
    demo_date: row.demo_date || raw.demoDate || null,
    demo_time: row.demo_time || raw.demoTime || null,
    demo_status: row.demo_status || raw.demoStatus || null,
    credit_account_type: row.credit_account_type || raw.creditAccountType || null,
    credit_account_id: row.credit_account_id || raw.creditAccountId || null,
    credit_account_name: row.credit_account_name || raw.creditAccountName || null,
    credit_quantity: row.credit_quantity !== undefined && row.credit_quantity !== null
      ? Number(row.credit_quantity)
      : (raw.creditQuantity !== undefined && raw.creditQuantity !== null ? Number(raw.creditQuantity) : null),
    credit_reason: row.credit_reason || raw.creditReason || null,
    attachments: parseJsonSafe(row.attachments, []),
    current_account_credits: row.current_account_credits ?? raw.current_account_credits ?? null,
    onboarding_stage: raw.onboarding_stage ?? null,
    proposal_value: raw.proposal_value ?? null,
    proposal_url: raw.proposal_url ?? null,
    proposal_status: raw.proposal_status ?? null,
    call_outcome: raw.call_outcome ?? null,
    recipient_phone: raw.recipient_phone ?? null,
    recipient_email: raw.recipient_email ?? null,
    raw,
  };
}

/**
 * Fetch filtered internal tasks with total count.
 */
async function getInternalTasks({
  search = '',
  status = '',
  priority = '',
  taskCategory = '',
  taskType = '',
  taskTypeId = '',
  relatedEntityType = '',
  assignedTo = '',
  createdBy = '',
  dueFrom = '',
  dueTo = '',
  limit = 50,
  offset = 0,
} = {}) {
  assertStorage('list-internal-tasks');
  const conditions = [];
  const d1Conditions = [];
  const params = [];
  let paramIdx = 1;

  const pushCondition = (pgExpr, d1Expr = pgExpr) => {
    conditions.push(pgExpr);
    d1Conditions.push(d1Expr);
  };

  if (status && status !== 'all') {
    pushCondition(`t.status = $${paramIdx++}`);
    params.push(status);
  }

  if (priority && priority !== 'all') {
    pushCondition(`t.priority = $${paramIdx++}`);
    params.push(priority);
  }

  if (taskCategory && taskCategory !== 'all') {
    pushCondition(
      `(t.task_category = $${paramIdx} OR t.raw->>'taskCategory' = $${paramIdx} OR t.raw->>'task_category' = $${paramIdx})`,
      `(t.task_category = $${paramIdx} OR json_extract(t.raw, '$.taskCategory') = $${paramIdx} OR json_extract(t.raw, '$.task_category') = $${paramIdx})`
    );
    params.push(taskCategory);
    paramIdx++;
  }

  if (taskType && taskType !== 'all') {
    pushCondition(
      `(t.task_type = $${paramIdx} OR t.raw->>'taskType' = $${paramIdx} OR t.raw->>'task_type' = $${paramIdx})`,
      `(t.task_type = $${paramIdx} OR json_extract(t.raw, '$.taskType') = $${paramIdx} OR json_extract(t.raw, '$.task_type') = $${paramIdx})`
    );
    params.push(taskType);
    paramIdx++;
  }

  if (taskTypeId && taskTypeId !== 'all') {
    pushCondition(`t.task_type_id = $${paramIdx++}`);
    params.push(taskTypeId);
  }

  if (relatedEntityType && relatedEntityType !== 'all') {
    pushCondition(`t.related_entity_type = $${paramIdx++}`);
    params.push(relatedEntityType);
  }

  if (assignedTo && assignedTo !== 'all') {
    pushCondition(`(t.assigned_to_user_id = $${paramIdx} OR lower(t.assigned_to_name) LIKE $${paramIdx + 1})`);
    params.push(assignedTo);
    params.push(`%${escapeLikeWildcards(assignedTo.toLowerCase())}%`);
    paramIdx += 2;
  }

  if (createdBy && createdBy !== 'all') {
    pushCondition(`(t.created_by_user_id = $${paramIdx} OR lower(t.created_by_name) LIKE $${paramIdx + 1})`);
    params.push(createdBy);
    params.push(`%${escapeLikeWildcards(createdBy.toLowerCase())}%`);
    paramIdx += 2;
  }

  if (dueFrom) {
    pushCondition(`t.due_date >= $${paramIdx++}`);
    params.push(dueFrom);
  }

  if (dueTo) {
    pushCondition(`t.due_date <= $${paramIdx++}`);
    params.push(dueTo);
  }

  if (search && search.trim()) {
    const q = `%${escapeLikeWildcards(search.trim().toLowerCase())}%`;
    // Qualify every column with `t.` so the LEFT JOIN against internal_task_types (which also has
    // a `description` column) never triggers SQLite's "ambiguous column name: description".
    pushCondition(
      `(lower(t.title) LIKE $${paramIdx} OR lower(t.description) LIKE $${paramIdx} OR lower(t.task_number) LIKE $${paramIdx} OR lower(t.related_entity_label) LIKE $${paramIdx} OR lower(t.notes) LIKE $${paramIdx} OR lower(t.credit_account_name) LIKE $${paramIdx})`
    );
    params.push(q);
    paramIdx++;
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const d1WhereClause = d1Conditions.length > 0 ? `WHERE ${d1Conditions.join(' AND ')}` : '';

  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const safeOffset = Math.max(Number(offset) || 0, 0);

  const limitParamIdx = paramIdx;
  const offsetParamIdx = paramIdx + 1;
  const dataParams = [...params, safeLimit, safeOffset];

  const dataSql = `
    SELECT
      t.*,
      tt.name as task_type_name,
      tt.code as task_type_code,
      COUNT(*) OVER() as total_count
    FROM internal_tasks t
    LEFT JOIN internal_task_types tt ON t.task_type_id = tt.id
    ${whereClause}
    ORDER BY t.created_at DESC
    LIMIT $${limitParamIdx} OFFSET $${offsetParamIdx}
  `;
  const d1DataSql = `
    SELECT
      t.*,
      tt.name as task_type_name,
      tt.code as task_type_code,
      COUNT(*) OVER() as total_count
    FROM internal_tasks t
    LEFT JOIN internal_task_types tt ON t.task_type_id = tt.id
    ${d1WhereClause}
    ORDER BY t.created_at DESC
    LIMIT $${limitParamIdx} OFFSET $${offsetParamIdx}
  `;
  const dataResult = await pool.query(dataSql, dataParams, {
    d1: true,
    d1Text: d1DataSql,
    useCache: true,
    tag: 'internal_tasks',
    ttlMs: 15000,
  });

  const rawRows = dataResult && Array.isArray(dataResult.rows) ? dataResult.rows : [];
  let total = 0;
  if (rawRows.length > 0 && rawRows[0].total_count !== undefined && rawRows[0].total_count !== null) {
    total = Number(rawRows[0].total_count);
  } else if (rawRows.length === 0 && safeOffset > 0) {
    const countSql = `SELECT count(*) as total FROM internal_tasks t ${whereClause}`;
    const d1CountSql = `SELECT count(*) as total FROM internal_tasks t ${d1WhereClause}`;
    const countResult = await pool.query(countSql, params, {
      d1: true,
      d1Text: d1CountSql,
      useCache: true,
      tag: 'internal_tasks',
      ttlMs: 15000,
    });
    total = countResult && countResult.rows && countResult.rows[0] ? Number(countResult.rows[0].total) : 0;
  } else {
    total = rawRows.length;
  }

  const rows = rawRows.map((row) => {
    const { total_count: _ignoredTotalCount, ...taskRow } = row;
    return hydrateTaskRow(taskRow);
  });
  return { rows, total };
}

/**
 * Summary metrics of internal tasks.
 */
async function getInternalTaskSummary({ assignedTo = '', taskCategory = '' } = {}) {
  assertStorage('get-internal-task-summary');
  const conditions = [];
  const d1Conditions = [];
  const params = [];
  let pIdx = 1;

  if (assignedTo && assignedTo !== 'all') {
    const clause = `(assigned_to_user_id = $${pIdx} OR lower(assigned_to_name) LIKE $${pIdx + 1})`;
    conditions.push(clause);
    d1Conditions.push(clause);
    params.push(assignedTo);
    params.push(`%${escapeLikeWildcards(assignedTo.toLowerCase())}%`);
    pIdx += 2;
  }

  if (taskCategory && taskCategory !== 'all') {
    conditions.push(`(task_category = $${pIdx} OR raw->>'taskCategory' = $${pIdx} OR raw->>'task_category' = $${pIdx})`);
    d1Conditions.push(`(task_category = $${pIdx} OR json_extract(raw, '$.taskCategory') = $${pIdx} OR json_extract(raw, '$.task_category') = $${pIdx})`);
    params.push(taskCategory);
    pIdx++;
  }

  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const overdueParamIdx = pIdx++;
  params.push(today);

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const d1WhereClause = d1Conditions.length > 0 ? `WHERE ${d1Conditions.join(' AND ')}` : '';

  const buildSummarySql = (clause) => `
    SELECT
      count(*) as total,
      COALESCE(sum(case when status IN ('New', 'Open', 'open') then 1 else 0 end), 0) as new_tasks,
      COALESCE(sum(case when status = 'Assigned' then 1 else 0 end), 0) as assigned_tasks,
      COALESCE(sum(case when status = 'In Progress' then 1 else 0 end), 0) as in_progress,
      COALESCE(sum(case when status = 'Pending Approval' then 1 else 0 end), 0) as pending_approval,
      COALESCE(sum(case when status IN ('Completed', 'Closed', 'closed') then 1 else 0 end), 0) as completed,
      COALESCE(sum(case when status = 'Rejected' then 1 else 0 end), 0) as rejected,
      COALESCE(sum(case when status = 'Cancelled' then 1 else 0 end), 0) as cancelled,
      COALESCE(sum(case when status IN ('Pending', 'pending') then 1 else 0 end), 0) as pending,
      COALESCE(sum(case when status = 'Blocked' then 1 else 0 end), 0) as blocked,
      COALESCE(sum(case when status = 'Escalated' then 1 else 0 end), 0) as escalated,
      COALESCE(sum(case when priority = 'Critical' and status NOT IN ('Completed', 'Closed', 'closed', 'Rejected', 'Cancelled') then 1 else 0 end), 0) as critical_count,
      COALESCE(sum(case when due_date < $${overdueParamIdx} and status NOT IN ('Completed', 'Closed', 'closed', 'Rejected', 'Cancelled') then 1 else 0 end), 0) as overdue_count
    FROM internal_tasks
    ${clause}
  `;
  const sql = buildSummarySql(whereClause);
  const d1Sql = buildSummarySql(d1WhereClause);
  const result = await pool.query(sql, params, {
    d1: true,
    d1Text: d1Sql,
    useCache: true,
    tag: 'internal_tasks',
    ttlMs: 15000,
  });
  const row = result && result.rows && result.rows[0] ? result.rows[0] : {};

  return {
    total: Number(row.total || 0),
    newTasks: Number(row.new_tasks || 0),
    assigned: Number(row.assigned_tasks || 0),
    inProgress: Number(row.in_progress || 0),
    pendingApproval: Number(row.pending_approval || 0),
    completed: Number(row.completed || 0),
    rejected: Number(row.rejected || 0),
    cancelled: Number(row.cancelled || 0),
    overdueCount: Number(row.overdue_count || 0),
    criticalCount: Number(row.critical_count || 0),
    // Backward compatibility metrics
    pending: Number(row.pending !== undefined ? row.pending : (row.new_tasks || 0)),
    blocked: Number(row.blocked || 0),
    escalated: Number(row.escalated || 0),
  };
}

/**
 * Get internal task by ID with its activity timeline.
 */
async function getInternalTaskById(id) {
  assertStorage('get-internal-task-by-id');
  const taskSql = `
    SELECT
      t.*,
      tt.name as task_type_name,
      tt.code as task_type_code
    FROM internal_tasks t
    LEFT JOIN internal_task_types tt ON t.task_type_id = tt.id
    WHERE t.id = $1 OR t.task_number = $1
  `;
  const taskRes = await pool.query(taskSql, [id], { d1: true, d1Text: taskSql });
  if (!taskRes || !taskRes.rows || taskRes.rows.length === 0) return null;

  const task = hydrateTaskRow(taskRes.rows[0]);

  // Fetch activities
  const actSql = 'SELECT * FROM internal_task_activities WHERE task_id = $1 ORDER BY created_at DESC';
  const actRes = await pool.query(actSql, [task.id], { d1: true, d1Text: actSql });
  task.activities = (actRes && actRes.rows ? actRes.rows : []).map((a) => ({
    ...a,
    metadata: parseJsonSafe(a.metadata, {}),
  }));

  // If credit task, enrich with live credit balance
  if (task.credit_account_id) {
    try {
      const acctType = (task.credit_account_type || '').toLowerCase();
      if (acctType === 'vendor' || acctType === 'seller') {
        const vRes = await pool.query(
          `SELECT COALESCE(
            (raw->>'credits')::numeric,
            (raw->>'freeQuotationCredits')::numeric,
            (raw->>'freeRfqDownloadCredits')::numeric,
            0
          ) AS credits FROM vendors WHERE id = $1`,
          [task.credit_account_id],
          {
            d1: true,
            d1Text: `SELECT COALESCE(
              json_extract(raw, '$.credits'),
              json_extract(raw, '$.freeQuotationCredits'),
              json_extract(raw, '$.freeRfqDownloadCredits'),
              0
            ) AS credits FROM vendors WHERE id = $1`,
          }
        );
        const ledgerRes = await pool.query(
          'SELECT COUNT(*) AS ledger_count, COALESCE(SUM(amount), 0) AS ledger_balance FROM vendor_credit_transactions WHERE vendor_id = $1',
          [task.credit_account_id],
          {
            d1: true,
            d1Text: 'SELECT COUNT(*) AS ledger_count, COALESCE(SUM(amount), 0) AS ledger_balance FROM vendor_credit_transactions WHERE vendor_id = $1',
          }
        ).catch(() => null);
        const ledgerRow = ledgerRes?.rows?.[0];
        if (Number(ledgerRow?.ledger_count) > 0) {
          task.current_account_credits = Math.max(0, Number(ledgerRow.ledger_balance) || 0);
        } else if (vRes?.rows?.[0]) {
          task.current_account_credits = Number(vRes.rows[0].credits) || 0;
        }
      } else {
        const bRes = await pool.query(
          `SELECT COALESCE(
            (raw->>'creditBalance')::numeric,
            (raw->>'available_credits')::numeric,
            (raw->>'remainingFreeRFQs')::numeric,
            0
          ) AS available_credits FROM buyer_accounts WHERE id = $1`,
          [task.credit_account_id],
          {
            d1: true,
            d1Text: `SELECT COALESCE(
              json_extract(raw, '$.creditBalance'),
              json_extract(raw, '$.available_credits'),
              json_extract(raw, '$.remainingFreeRFQs'),
              0
            ) AS available_credits FROM buyer_accounts WHERE id = $1`,
          }
        );
        if (bRes && bRes.rows && bRes.rows[0]) {
          task.current_account_credits = Number(bRes.rows[0].available_credits || 0);
        }
      }
      if (task.raw && task.raw.approval_previous_balance !== undefined && task.raw.approval_previous_balance !== null) {
        task.approval_previous_balance = Number(task.raw.approval_previous_balance);
      }
      if (task.raw && task.raw.approval_updated_balance !== undefined && task.raw.approval_updated_balance !== null) {
        task.approval_updated_balance = Number(task.raw.approval_updated_balance);
      }
    } catch (error) {
      logger.error('Could not enrich internal task with the current credit balance', {
        error,
        operation: 'getInternalTaskById',
        taskId: task.id,
        accountId: task.credit_account_id,
        accountType: task.credit_account_type,
      }, 'INTERNAL_TASK_CREDIT_BALANCE');
    }
  }

  return task;
}

/**
 * Create a new internal task.
 */
async function createInternalTask(data = {}, actor = {}, options = {}) {
  assertStorage('create-internal-task');
  const resolvedActor = resolveActor(actor);
  const idempotencyKey = options.approvalData ? (options.idempotencyKey || options.approvalData.idempotencyKey || '') : '';
  const idempotencyFingerprint = idempotencyKey
    ? createCreditRequestFingerprint(data, actor, options.approvalData)
    : '';
  const id = idempotencyKey
    ? createIdempotentRecordId('tsk', idempotencyKey)
    : `tsk_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const taskNumber = idempotencyKey
    ? `TASK-${crypto.createHash('sha256').update(String(idempotencyKey).toLowerCase()).digest('hex').slice(0, 16).toUpperCase()}`
    : `TASK-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const title = (data.title || '').trim();
  const description = (data.description || '').trim();
  const taskCategory = requireTaskField(data.taskCategory || data.task_category, 'category');
  const taskType = requireTaskField(data.taskType || data.task_type, 'type');
  const taskTypeId = data.taskTypeId || null;
  const priority = requireTaskField(data.priority, 'priority');

  // For Credit Management tasks or explicit approval requests, default status to Pending Approval
  let status = data.status || 'Pending';
  let approvalStatus = data.approvalStatus || null;
  if (taskCategory === 'CREDIT_MANAGEMENT' || taskType === 'Add Credits' || taskType === 'Delete Credits') {
    status = 'Pending Approval';
    approvalStatus = 'PENDING';
  }

  const assignedToUserId = data.assignedToUserId || null;
  const assignedToName = data.assignedToName || '';
  const assignedTeam = data.assignedTeam || '';
  const createdByUserId = data.createdByUserId || resolvedActor.uuid;
  const createdByName = data.createdByName || resolvedActor.name;
  const dueDate = data.dueDate || null;
  const dueTime = data.dueTime || data.due_time || null;
  const relatedEntityType = (data.relatedEntityType || 'GENERAL').toUpperCase();
  const relatedEntityId = data.relatedEntityId || null;
  const relatedEntityLabel = data.relatedEntityLabel || '';
  const notes = data.notes || '';
  const demoDate = data.demoDate || data.demo_date || null;
  const demoTime = data.demoTime || data.demo_time || null;
  const demoStatus = data.demoStatus || data.demo_status || null;
  const creditAccountType = data.creditAccountType || data.credit_account_type || null;
  const creditAccountId = data.creditAccountId || data.credit_account_id || null;
  const creditAccountName = data.creditAccountName || data.credit_account_name || null;
  const rawCreditQty = Number(data.creditQuantity ?? data.credit_quantity);
  const creditQuantity = Number.isFinite(rawCreditQty) && rawCreditQty > 0
    ? (Number.isInteger(rawCreditQty) ? rawCreditQty : Math.round(rawCreditQty * 100) / 100)
    : 0;
  const creditReason = data.creditReason || data.credit_reason || '';
  const attachments = JSON.stringify(data.attachments || []);
  const isNowCompleted = status === 'Closed' || status === 'Completed' || status === 'closed';
  const completedAt = isNowCompleted ? (data.completed_at || data.completedAt || new Date().toISOString()) : null;
  const completedByUserId = isNowCompleted ? (data.completed_by_user_id || data.completedByUserId || createdByUserId) : null;
  const completedByName = isNowCompleted ? (data.completed_by_name || data.completedByName || createdByName) : null;
  const completionRemarks = isNowCompleted ? (data.completion_remarks || data.completionRemarks || data.notes || '') : null;

  const nestedRaw = data.raw && typeof data.raw === 'object' ? data.raw : {};
  const { raw: _discardRaw, ...restData } = data || {};
  const rawObj = {
    ...nestedRaw,
    ...restData,
    taskCategory,
    taskType,
    dueTime,
    approvalStatus,
    demoDate,
    demoTime,
    demoStatus,
    creditAccountType,
    creditAccountId,
    creditAccountName,
    creditQuantity,
    creditReason,
    completed_at: completedAt,
    completed_by_user_id: completedByUserId,
    completed_by_name: completedByName,
    completion_remarks: completionRemarks,
    created_by_email: resolvedActor.email,
    ...(idempotencyFingerprint ? { idempotency_fingerprint: idempotencyFingerprint } : {}),
  };
  const raw = JSON.stringify(rawObj);

  const task = {
    id,
    task_number: taskNumber,
    task_category: taskCategory,
    task_type: taskType,
    title,
    description,
    task_type_id: taskTypeId,
    priority,
    status,
    assigned_to_user_id: assignedToUserId,
    assigned_to_name: assignedToName,
    assigned_team: assignedTeam,
    created_by_user_id: createdByUserId,
    created_by_name: createdByName,
    due_date: dueDate,
    due_time: dueTime,
    completed_at: completedAt,
    completed_by_user_id: completedByUserId,
    completed_by_name: completedByName,
    completion_remarks: completionRemarks,
    related_entity_type: relatedEntityType,
    related_entity_id: relatedEntityId,
    related_entity_label: relatedEntityLabel,
    notes,
    attachments: data.attachments || [],
    approval_status: approvalStatus,
    demo_date: demoDate,
    demo_time: demoTime,
    demo_status: demoStatus,
    credit_account_type: creditAccountType,
    credit_account_id: creditAccountId,
    credit_account_name: creditAccountName,
    credit_quantity: creditQuantity,
    credit_reason: creditReason,
    raw: rawObj,
  };


  const insertSql = `
    INSERT INTO internal_tasks (
      id, task_number, task_category, task_type, task_type_id,
      title, description, priority, status,
      assigned_to_user_id, assigned_to_name, assigned_team,
      created_by_user_id, created_by_name, due_date, due_time,
      related_entity_type, related_entity_id, related_entity_label,
      notes, attachments, approval_status, demo_date, demo_time, demo_status,
      credit_account_type, credit_account_id, credit_account_name, credit_quantity, credit_reason,
      raw
    ) VALUES (
      $1, $2, $3, $4, $5,
      $6, $7, $8, $9,
      $10, $11, $12,
      $13, $14, $15, $16,
      $17, $18, $19,
      $20, $21, $22, $23, $24, $25,
      $26, $27, $28, $29, $30,
      $31
    )
  `;

  const insertParams = [
    id,
    taskNumber,
    taskCategory,
    taskType,
    taskTypeId,
    title,
    description,
    priority,
    status,
    assignedToUserId,
    assignedToName,
    assignedTeam,
    createdByUserId,
    createdByName,
    dueDate,
    dueTime,
    relatedEntityType,
    relatedEntityId,
    relatedEntityLabel,
    notes,
    attachments,
    approvalStatus,
    demoDate,
    demoTime,
    demoStatus,
    creditAccountType,
    creditAccountId,
    creditAccountName,
    creditQuantity,
    creditReason,
    raw,
  ];

  // Log activity
  const actId = `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  const actSql = `
    INSERT INTO internal_task_activities (
      id, task_id, action_type, actor_id, actor_name, comment
    ) VALUES ($1, $2, $3, $4, $5, $6)
  `;
  const activityParams = [actId, id, 'CREATED', createdByUserId, createdByName, 'Task created.'];

  if (options.approvalData) {
    const approvalQueries = require('./approvalQueries');
    const approval = approvalQueries.prepareApprovalCreate({
      ...options.approvalData,
      ...(idempotencyKey ? { id: createIdempotentRecordId('appr', idempotencyKey) } : {}),
      internal_task_id: id,
      raw: {
        ...(options.approvalData.raw || {}),
        internal_task_id: id,
        ...(idempotencyFingerprint ? { idempotency_fingerprint: idempotencyFingerprint } : {}),
      },
    }, actor);
    const statements = [
      { text: insertSql, params: insertParams },
      { text: actSql, params: activityParams },
      approval.statement,
    ];

    let provider = 'unknown';
    try {
      const d1Binding = getD1Binding();
      const d1HttpClient = getD1HttpClient();
      provider = d1Binding ? 'cloudflare-d1' : (d1HttpClient ? 'cloudflare-d1-http' : 'postgresql');
      if (d1Binding) {
        const results = await batchD1(d1Binding, statements);
        if (results.length !== statements.length || results.some((result) => result?.rowCount === 0)) {
          throw new Error('Credit approval request batch did not persist every task and approval row.');
        }
      } else if (d1HttpClient) {
        await batchD1(d1HttpClient, statements);
      } else {
        await pool.withTransaction(async (client) => {
          for (const statement of statements) {
            const result = await client.query(statement.text, statement.params);
            if (result?.rowCount === 0) {
              throw new Error('Credit approval request transaction did not persist every task and approval row.');
            }
          }
        });
      }
      if (task.raw && task.raw.approval_previous_balance !== undefined && task.raw.approval_previous_balance !== null) {
        task.approval_previous_balance = Number(task.raw.approval_previous_balance);
      }
      if (task.raw && task.raw.approval_updated_balance !== undefined && task.raw.approval_updated_balance !== null) {
        task.approval_updated_balance = Number(task.raw.approval_updated_balance);
      }
    } catch (error) {
      if (idempotencyFingerprint && isUniqueConstraintViolation(error)) {
        try {
          const existingTask = await getInternalTaskById(id);
          const existingApproval = await approvalQueries.getApprovalById(approval.item.id);
          const taskFingerprint = existingTask?.raw?.idempotency_fingerprint;
          const approvalFingerprint = existingApproval?.raw?.idempotency_fingerprint;
          if (existingTask && existingApproval && taskFingerprint === idempotencyFingerprint
            && approvalFingerprint === idempotencyFingerprint
            && existingApproval.internal_task_id === existingTask.id) {
            logger.info('Duplicate credit approval request resolved to its persisted task', {
              operation: 'resolve-credit-approval-idempotency-replay',
              taskId: existingTask.id,
              approvalId: existingApproval.id,
              provider,
            }, 'INTERNAL_TASK_APPROVAL_REQUEST');
            return existingTask;
          }
          if (existingTask && existingApproval) throw createIdempotencyConflict();
        } catch (replayError) {
          if (replayError.code === 'IDEMPOTENCY_CONFLICT') throw replayError;
          logger.error('Credit approval idempotency replay lookup failed', {
            error: replayError,
            operation: 'resolve-credit-approval-idempotency-replay',
            taskId: id,
            approvalId: approval.item.id,
            provider,
          }, 'INTERNAL_TASK_APPROVAL_REQUEST');
        }
      }
      const unavailable = new Error('Credit approval request persistence is temporarily unavailable.');
      unavailable.code = 'PERSISTENCE_UNAVAILABLE';
      unavailable.cause = error;
      logger.error('Atomic credit approval request persistence failed', {
        error,
        operation: 'create-credit-approval-request',
        taskId: id,
        approvalId: approval.item.id,
        provider,
      }, 'INTERNAL_TASK_APPROVAL_REQUEST');
      throw unavailable;
    }

    try {
      pool.queryCache.invalidate('internal_tasks');
      pool.queryCache.invalidate('internal_task_activities');
      pool.queryCache.invalidate('approvals');
      if (task.raw && task.raw.approval_previous_balance !== undefined && task.raw.approval_previous_balance !== null) {
        task.approval_previous_balance = Number(task.raw.approval_previous_balance);
      }
      if (task.raw && task.raw.approval_updated_balance !== undefined && task.raw.approval_updated_balance !== null) {
        task.approval_updated_balance = Number(task.raw.approval_updated_balance);
      }
    } catch (error) {
      logger.warn('Credit approval request committed but query-cache invalidation failed', {
        error,
        operation: 'invalidate-credit-approval-request-cache',
        taskId: id,
        approvalId: approval.item.id,
        cacheTags: ['internal_tasks', 'internal_task_activities', 'approvals'],
      }, 'INTERNAL_TASK_APPROVAL_REQUEST');
    }

    task.activities = [{
      id: actId,
      task_id: id,
      action_type: 'CREATED',
      actor_id: createdByUserId,
      actor_name: createdByName,
      comment: 'Task created.',
      metadata: {},
    }];
    return task;
  }

  await pool.query(insertSql, insertParams, { d1: true, d1Text: insertSql });
  await pool.query(actSql, activityParams, { d1: true, d1Text: actSql });

  return getInternalTaskById(id);
}

async function createInternalTaskWithApproval(taskData, actor = {}, approvalData = {}) {
  return createInternalTask(taskData, actor, {
    approvalData,
    idempotencyKey: approvalData.idempotencyKey,
  });
}

/**
 * Update an existing internal task.
 */
async function updateInternalTask(id, updates = {}, actor = {}) {
  assertStorage('update-internal-task');
  const resolvedActor = resolveActor(actor);
  const existing = await getInternalTaskById(id);
  if (!existing) return null;

  const title = updates.title ?? existing.title;
  const description = updates.description ?? existing.description;
  const taskCategory = updates.taskCategory ?? existing.task_category;
  const taskType = updates.taskType ?? existing.task_type;
  const taskTypeId = updates.taskTypeId ?? existing.task_type_id;
  const priority = updates.priority ?? existing.priority;
  const status = updates.status ?? existing.status;
  const assignedToUserId = updates.assignedToUserId ?? existing.assigned_to_user_id;
  const assignedToName = updates.assignedToName ?? existing.assigned_to_name;
  const dueDate = updates.dueDate ?? existing.due_date;
  const dueTime = updates.dueTime ?? existing.due_time;
  const notes = updates.notes ?? existing.notes;
  const relatedEntityType = updates.relatedEntityType ?? existing.related_entity_type;
  const relatedEntityId = updates.relatedEntityId ?? existing.related_entity_id;
  const relatedEntityLabel = updates.relatedEntityLabel ?? existing.related_entity_label;
  const demoDate = updates.demoDate ?? existing.demo_date;
  const demoTime = updates.demoTime ?? existing.demo_time;
  const demoStatus = updates.demoStatus ?? existing.demo_status;
  let finalAttachments = existing.attachments || [];
  if (updates.attachments !== undefined) {
    finalAttachments = updates.attachments;
  } else if (updates.newAttachment) {
    finalAttachments = [...finalAttachments, updates.newAttachment];
  }
  const attachments = JSON.stringify(finalAttachments);

  const raw = JSON.stringify({
    ...(existing.raw || {}),
    ...updates,
    attachments: finalAttachments,
  });

  const isNowCompleted =
    (status === 'Closed' || status === 'Completed' || status === 'closed') &&
    existing.status !== 'Closed' &&
    existing.status !== 'Completed' &&
    existing.status !== 'closed';
  const completedAt = isNowCompleted ? new Date().toISOString() : existing.completed_at;
  const completedByUserId =
    status === 'Closed' || status === 'Completed' || status === 'closed'
      ? actor.uuid || actor.id || existing.completed_by_user_id
      : existing.completed_by_user_id;
  const completedByName =
    status === 'Closed' || status === 'Completed' || status === 'closed'
      ? actor.fullName || actor.name || actor.email || existing.completed_by_name
      : existing.completed_by_name;
  const completionRemarks = updates.completionRemarks || updates.notes || existing.completion_remarks || '';

  const updateSql = `
    UPDATE internal_tasks SET
      title = $1,
      description = $2,
      task_category = $3,
      task_type = $4,
      task_type_id = $5,
      priority = $6,
      status = $7,
      assigned_to_user_id = $8,
      assigned_to_name = $9,
      due_date = $10,
      due_time = $11,
      notes = $12,
      related_entity_type = $13,
      related_entity_id = $14,
      related_entity_label = $15,
      demo_date = $16,
      demo_time = $17,
      demo_status = $18,
      attachments = $19,
      completed_at = $20,
      completed_by_user_id = $21,
      completed_by_name = $22,
      completion_remarks = $23,
      raw = $24,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = $25
  `;

  await pool.query(
    updateSql,
    [
      title,
      description,
      taskCategory,
      taskType,
      taskTypeId,
      priority,
      status,
      assignedToUserId,
      assignedToName,
      dueDate,
      dueTime,
      notes,
      relatedEntityType,
      relatedEntityId,
      relatedEntityLabel,
      demoDate,
      demoTime,
      demoStatus,
      attachments,
      completedAt,
      completedByUserId,
      completedByName,
      completionRemarks,
      raw,
      existing.id,
    ],
    { d1: true, d1Text: updateSql }
  );

  // Log activity if status changed
  const actorId = resolvedActor.uuid;
  const actorName = resolvedActor.name;

  if (status !== existing.status) {
    const actId = `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const actSql = `
      INSERT INTO internal_task_activities (
        id, task_id, action_type, actor_id, actor_name, from_value, to_value, comment
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `;
    await pool.query(
      actSql,
      [
        actId,
        existing.id,
        status === 'Escalated' ? 'ESCALATED' : 'STATUS_CHANGE',
        actorId,
        actorName,
        existing.status,
        status,
        updates.activityComment || `Status changed from ${existing.status} to ${status}.`,
      ],
      { d1: true, d1Text: actSql }
    );
  }

  // Log Demo Status or Reschedule activity
  if (demoStatus && demoStatus !== existing.demo_status) {
    const actId = `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const actSql = `
      INSERT INTO internal_task_activities (
        id, task_id, action_type, actor_id, actor_name, from_value, to_value, comment
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `;
    await pool.query(
      actSql,
      [
        actId,
        existing.id,
        'DEMO_STATUS_UPDATED',
        actorId,
        actorName,
        existing.demo_status || null,
        demoStatus,
        updates.rescheduleReason || `Demo status updated to ${demoStatus} (${demoDate || ''} ${demoTime || ''})`,
      ],
      { d1: true, d1Text: actSql }
    );
  }

  // Log Call Outcome activity
  if (updates.callOutcome) {
    const actId = `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const actSql = `
      INSERT INTO internal_task_activities (
        id, task_id, action_type, actor_id, actor_name, from_value, to_value, comment
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `;
    await pool.query(
      actSql,
      [
        actId,
        existing.id,
        'CALL_OUTCOME_LOGGED',
        actorId,
        actorName,
        null,
        updates.callOutcome,
        updates.callRemarks || `Phone call logged: ${updates.callOutcome}`,
      ],
      { d1: true, d1Text: actSql }
    );
  }

  // Log Onboarding Stage update
  if (updates.onboardingStage && updates.onboardingStage !== existing.onboarding_stage) {
    const actId = `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const actSql = `
      INSERT INTO internal_task_activities (
        id, task_id, action_type, actor_id, actor_name, from_value, to_value, comment
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `;
    await pool.query(
      actSql,
      [
        actId,
        existing.id,
        'ONBOARDING_STAGE_UPDATED',
        actorId,
        actorName,
        String(existing.onboarding_stage || '1'),
        String(updates.onboardingStage),
        updates.stageNote || `Onboarding advanced to Stage ${updates.onboardingStage}`,
      ],
      { d1: true, d1Text: actSql }
    );
  }

  // Log Proposal Status update
  if (updates.proposalStatus && updates.proposalStatus !== existing.proposal_status) {
    const actId = `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const actSql = `
      INSERT INTO internal_task_activities (
        id, task_id, action_type, actor_id, actor_name, from_value, to_value, comment
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `;
    await pool.query(
      actSql,
      [
        actId,
        existing.id,
        'PROPOSAL_STATUS_UPDATED',
        actorId,
        actorName,
        existing.proposal_status || 'Draft',
        updates.proposalStatus,
        updates.proposalRemarks || `Proposal status updated to ${updates.proposalStatus}`,
      ],
      { d1: true, d1Text: actSql }
    );
  }

  // Log Attachment Added
  if (updates.newAttachment) {
    const actId = `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const actSql = `
      INSERT INTO internal_task_activities (
        id, task_id, action_type, actor_id, actor_name, from_value, to_value, comment
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `;
    await pool.query(
      actSql,
      [
        actId,
        existing.id,
        'ATTACHMENT_ADDED',
        actorId,
        actorName,
        null,
        updates.newAttachment.name || 'Document',
        `Document attached: ${updates.newAttachment.name || 'Document'} (${updates.newAttachment.url || 'Link'})`,
      ],
      { d1: true, d1Text: actSql }
    );
  }

  return getInternalTaskById(existing.id);
}

function buildSequentialPlaceholders(count, startIndex) {
  const tokens = [];
  for (let i = 0; i < count; i += 1) {
    tokens.push(`$${startIndex + i}`);
  }
  return tokens.join(', ');
}

function chunkList(items, chunkSize) {
  const chunks = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

const MAX_D1_UNION_BATCH_SIZE = 40;
const MAX_D1_STATEMENT_PARAMS = 80;

function appendUnionArms(armSpecs, values, templateFn) {
  for (const batch of chunkList(values, MAX_D1_UNION_BATCH_SIZE)) {
    armSpecs.push({ batch, templateFn });
  }
}

/**
 * Resolves exact organization, user (parent + sub-accounts), sibling buyer_accounts,
 * and linked vendor IDs using only small, flat, indexed D1 read queries so the atomic
 * `batchD1` write emits simple primary-key `IN ($...)` updates without nested UNIONs
 * or table scans (which otherwise trigger D1 resource-overload / complexity failures).
 */
async function resolveD1SubscriptionPropagationTargets(d1, {
  accountType,
  accountId,
  primaryRaw,
}) {
  if (!d1 || typeof d1.prepare !== 'function' || !accountId) {
    return {
      orgIds: accountId ? [String(accountId)] : [],
      userIds: accountId ? [String(accountId)] : [],
      buyerIds: [],
      vendorIds: [],
    };
  }
  const normalizedType = String(accountType || '').toUpperCase();
  const isBuyerPrimary = normalizedType === 'BUYER' || normalizedType === 'BUYER_ACCOUNT';
  const orgIds = new Set([String(accountId)]);
  const userIds = new Set([String(accountId)]);
  const emails = new Set();

  if (primaryRaw && typeof primaryRaw === 'object') {
    for (const orgVal of [primaryRaw.organizationId, primaryRaw.orgId, primaryRaw.org_uuid]) {
      if (orgVal) orgIds.add(String(orgVal));
    }
    for (const usrVal of [primaryRaw.userId, primaryRaw.user_id]) {
      if (usrVal) userIds.add(String(usrVal));
    }
    for (const em of [primaryRaw.corporateEmail, primaryRaw.email, primaryRaw.buyerEmail]) {
      if (typeof em === 'string' && em.trim()) {
        emails.add(em.trim().toLowerCase());
      }
    }
  }

  const seedQueries = [
    `SELECT CAST(corporate_email AS TEXT) AS email,
            CAST(NULL AS TEXT) AS alt_email,
            CAST(COALESCE(json_extract(raw, '$.organizationId'), json_extract(raw, '$.orgId')) AS TEXT) AS org_id,
            CAST(json_extract(raw, '$.userId') AS TEXT) AS user_id
       FROM buyer_accounts WHERE id = $1`,
    `SELECT CAST(email AS TEXT) AS email,
            CAST(json_extract(raw, '$.corporateEmail') AS TEXT) AS alt_email,
            CAST(COALESCE(json_extract(raw, '$.organizationId'), json_extract(raw, '$.orgId')) AS TEXT) AS org_id,
            CAST(json_extract(raw, '$.userId') AS TEXT) AS user_id
       FROM vendors WHERE id = $1`,
    `SELECT CAST(username AS TEXT) AS email,
            CAST(email AS TEXT) AS alt_email,
            CAST(org_uuid AS TEXT) AS org_id,
            CAST(uuid AS TEXT) AS user_id
       FROM "user" WHERE uuid = $1`,
  ];
  for (const seedSql of seedQueries) {
    const seedRes = await queryD1(d1, seedSql, [String(accountId)]);
    for (const row of seedRes.rows) {
      if (row.org_id) orgIds.add(String(row.org_id));
      if (row.user_id) userIds.add(String(row.user_id));
      if (row.email && row.email.trim()) emails.add(row.email.trim().toLowerCase());
      if (row.alt_email && row.alt_email.trim()) emails.add(row.alt_email.trim().toLowerCase());
    }
  }

  const runChunkedUnion = async (buildArmSpecs) => {
    const armSpecs = [];
    buildArmSpecs(armSpecs);
    const groups = [];
    let currentArms = [];
    let currentParams = [];
    for (const { batch, templateFn } of armSpecs) {
      if (currentParams.length > 0 && currentParams.length + batch.length > MAX_D1_STATEMENT_PARAMS) {
        groups.push({ sql: currentArms.join(' UNION '), params: currentParams });
        currentArms = [];
        currentParams = [];
      }
      const start = currentParams.length + 1;
      currentParams.push(...batch);
      currentArms.push(templateFn(buildSequentialPlaceholders(batch.length, start)));
    }
    if (currentArms.length > 0) {
      groups.push({ sql: currentArms.join(' UNION '), params: currentParams });
    }
    const rows = [];
    for (const group of groups) {
      const res = await queryD1(d1, group.sql, group.params);
      rows.push(...res.rows);
    }
    return rows;
  };

  const prevOrgSnapshot = new Set(orgIds);
  const firstUsers = await runChunkedUnion((armSpecs) => {
    appendUnionArms(armSpecs, [...userIds], (ph) => `SELECT uuid, org_uuid, username, email FROM "user" WHERE uuid IN (${ph})`);
    appendUnionArms(armSpecs, [...orgIds], (ph) => `SELECT uuid, org_uuid, username, email FROM "user" WHERE org_uuid IN (${ph})`);
  });
  const newlyDiscoveredOrgs = [];
  const collectUserIdentity = (row, trackNewOrgs) => {
    if (row.uuid) userIds.add(String(row.uuid));
    if (trackNewOrgs && row.org_uuid) {
      const oid = String(row.org_uuid);
      if (!prevOrgSnapshot.has(oid)) newlyDiscoveredOrgs.push(oid);
      orgIds.add(oid);
    }
    if (row.username && row.username.trim()) emails.add(row.username.trim().toLowerCase());
    if (row.email && row.email.trim()) emails.add(row.email.trim().toLowerCase());
  };
  for (const row of firstUsers) collectUserIdentity(row, true);
  if (newlyDiscoveredOrgs.length > 0) {
    const childUsers = await runChunkedUnion((armSpecs) => {
      appendUnionArms(armSpecs, newlyDiscoveredOrgs, (ph) => `SELECT uuid, org_uuid, username, email FROM "user" WHERE org_uuid IN (${ph})`);
    });
    for (const row of childUsers) collectUserIdentity(row, false);
  }

  const orgList = [...orgIds];
  const userList = [...userIds];

  // Scope sibling propagation strictly by organizationId / userId — NEVER by bare email —
  // so multiple independent organizations sharing one corporate email keep isolated plans.
  const buyerRows = await runChunkedUnion((armSpecs) => {
    appendUnionArms(armSpecs, orgList, (ph) => `SELECT id FROM buyer_accounts WHERE json_extract(raw, '$.organizationId') IN (${ph}) AND json_extract(raw, '$.organizationId') IS NOT NULL`);
    appendUnionArms(armSpecs, userList, (ph) => `SELECT id FROM buyer_accounts WHERE json_extract(raw, '$.userId') IN (${ph}) AND json_extract(raw, '$.userId') IS NOT NULL`);
  });
  const buyerIds = [...new Set(
    buyerRows
      .map((r) => String(r.id))
      .filter((bid) => !(isBuyerPrimary && bid === String(accountId)))
  )];

  const vendorRows = await runChunkedUnion((armSpecs) => {
    appendUnionArms(armSpecs, userList, (ph) => `SELECT id FROM vendors WHERE id IN (${ph})`);
  });
  const vendorIds = [...new Set(
    vendorRows
      .map((r) => String(r.id))
      .filter((vid) => !(!isBuyerPrimary && vid === String(accountId)))
  )];

  return { orgIds: orgList, userIds: userList, buyerIds, vendorIds };
}

/**
 * Builds atomic D1 statements that propagate canonical `mode` & `subscription_mode`
 * across resolved sibling buyer_accounts, linked/dual vendors, organization records,
 * and all parent + sub-account `"user"` rows using flat primary-key `IN ($...)` filters.
 *
 * Every statement is gated on `EXISTS (SELECT 1 FROM <ledgerTable> WHERE idempotency_key = $1)`
 * so propagation executes in the same atomic D1 batch and commits if and only if
 * the PAID verification ledger row was committed.
 */
function buildD1SubscriptionPropagationStatements({
  canonicalModeInfo,
  accountType,
  accountId,
  idempotencyKey,
  ledgerTable,
  orgIds,
  userIds,
  buyerIds,
  vendorIds,
}) {
  if (!canonicalModeInfo || !accountId || !ledgerTable || !idempotencyKey) {
    return [];
  }
  const normalizedType = String(accountType || '').toUpperCase();
  const isBuyerPrimary = normalizedType === 'BUYER' || normalizedType === 'BUYER_ACCOUNT';
  const modeLabel = canonicalModeInfo.mode;
  const subMode = canonicalModeInfo.subscriptionMode;
  const sourcingMode = canonicalModeInfo.sourcingMode;
  const buyerPlan = canonicalModeInfo.buyerPlan;
  const sellerPlan = canonicalModeInfo.sellerPlan;

  const targetOrgIds = Array.isArray(orgIds) ? orgIds.filter(Boolean).map(String) : [String(accountId)];
  const targetUserIds = Array.isArray(userIds) ? userIds.filter(Boolean).map(String) : [String(accountId)];
  const targetBuyerIds = Array.isArray(buyerIds)
    ? buyerIds.filter((bid) => !(isBuyerPrimary && String(bid) === String(accountId))).map(String)
    : [];
  const targetVendorIds = Array.isArray(vendorIds)
    ? vendorIds.filter((vid) => !(!isBuyerPrimary && String(vid) === String(accountId))).map(String)
    : [];

  const ledgerGuard = `EXISTS (SELECT 1 FROM ${ledgerTable} WHERE idempotency_key = $1)`;
  const statements = [];

  for (const batch of chunkList(targetOrgIds, 50)) {
    const placeholders = buildSequentialPlaceholders(batch.length, 4);
    statements.push({
      text: `UPDATE organization
        SET mode = $2,
            subscription_mode = $3,
            last_modified_ts = CURRENT_TIMESTAMP
        WHERE ${ledgerGuard}
          AND uuid IN (${placeholders})`,
      params: [idempotencyKey, modeLabel, subMode, ...batch],
    });
  }

  for (const batch of chunkList(targetUserIds, 50)) {
    const placeholders = buildSequentialPlaceholders(batch.length, 4);
    statements.push({
      text: `UPDATE "user"
        SET mode = $2,
            subscription_mode = $3,
            last_modified_ts = CURRENT_TIMESTAMP
        WHERE ${ledgerGuard}
          AND uuid IN (${placeholders})`,
      params: [idempotencyKey, modeLabel, subMode, ...batch],
    });
  }

  for (const batch of chunkList(targetBuyerIds, 50)) {
    const placeholders = buildSequentialPlaceholders(batch.length, 6);
    statements.push({
      text: `UPDATE buyer_accounts
        SET mode = $2,
            subscription_mode = $3,
            raw = json_set(
              COALESCE(raw, '{}'),
              '$.mode', $2,
              '$.subscriptionMode', $3,
              '$.sourcingMode', $4,
              '$.subscriptionPlan', $5,
              '$.offlinePaymentStatus', 'VERIFIED',
              '$.lastPaymentStatus', 'VERIFIED'
            ),
            updated_at = CURRENT_TIMESTAMP
        WHERE ${ledgerGuard}
          AND id IN (${placeholders})`,
      params: [idempotencyKey, modeLabel, subMode, sourcingMode, buyerPlan, ...batch],
    });
  }

  for (const batch of chunkList(targetVendorIds, 50)) {
    const placeholders = buildSequentialPlaceholders(batch.length, 5);
    statements.push({
      text: `UPDATE vendors
        SET mode = $2,
            subscription_mode = $3,
            raw = json_set(
              COALESCE(raw, '{}'),
              '$.mode', $2,
              '$.subscriptionMode', $3,
              '$.subscriptionPlan', $4,
              '$.offlinePaymentStatus', 'VERIFIED',
              '$.lastPaymentStatus', 'VERIFIED'
            ),
            updated_at = CURRENT_TIMESTAMP
        WHERE ${ledgerGuard}
          AND id IN (${placeholders})`,
      params: [idempotencyKey, modeLabel, subMode, sellerPlan, ...batch],
    });
  }

  return statements;
}

/**
 * Shared atomic helper that resolves & propagates canonical `mode` and
 * `subscription_mode` across primary/sibling buyer_accounts, vendors,
 * organization records, and all parent + sub-account `"user"` rows inside an
 * active PostgreSQL transaction client (or via D1 batch statements).
 */
async function applySubscriptionModeToAllAccounts({
  client,
  canonicalModeInfo,
  accountType,
  accountId,
  extraAccountIds = [],
  primaryRaw = {},
}) {
  if (!canonicalModeInfo) {
    throw new Error('Cannot apply subscription mode without resolved canonical mode metadata.');
  }
  if (!client || typeof client.query !== 'function') {
    throw new Error('Active database transaction client is required to apply subscription mode.');
  }

  const normalizedType = String(accountType || '').toUpperCase();
  const isBuyerPrimary = normalizedType === 'BUYER' || normalizedType === 'BUYER_ACCOUNT';
  const modeLabel = canonicalModeInfo.mode;
  const subMode = canonicalModeInfo.subscriptionMode;
  const sourcingMode = canonicalModeInfo.sourcingMode || 'mode_1';
  const buyerPlan = canonicalModeInfo.buyerPlan || 'version_1';
  const sellerPlan = canonicalModeInfo.sellerPlan || 'connect';

  const seedIds = [...new Set([accountId, ...extraAccountIds].filter(Boolean).map(String))];
  const orgIds = new Set(seedIds);
  const userIds = new Set(seedIds);
  const emails = new Set();

  if (primaryRaw && typeof primaryRaw === 'object') {
    if (primaryRaw.organizationId) orgIds.add(String(primaryRaw.organizationId));
    if (primaryRaw.orgId) orgIds.add(String(primaryRaw.orgId));
    if (primaryRaw.org_uuid) orgIds.add(String(primaryRaw.org_uuid));
    if (primaryRaw.userId) userIds.add(String(primaryRaw.userId));
    if (primaryRaw.user_id) userIds.add(String(primaryRaw.user_id));
    for (const em of [primaryRaw.corporateEmail, primaryRaw.email, primaryRaw.buyerEmail]) {
      if (typeof em === 'string' && em.trim()) {
        emails.add(em.trim().toLowerCase());
      }
    }
  }

  // Collect linked organization / user / email identifiers for propagation
  const seedBuyerMeta = await client.query(
    `SELECT id, corporate_email, raw->>'organizationId' AS org_id, raw->>'userId' AS user_id
       FROM buyer_accounts
      WHERE id = ANY($1::text[])`,
    [seedIds]
  );
  for (const row of seedBuyerMeta?.rows || []) {
    if (row.org_id) orgIds.add(String(row.org_id));
    if (row.user_id) userIds.add(String(row.user_id));
    if (row.corporate_email) emails.add(String(row.corporate_email).trim().toLowerCase());
  }

  const seedVendorMeta = await client.query(
    `SELECT id, email, raw->>'organizationId' AS org_id, raw->>'userId' AS user_id
       FROM vendors
      WHERE id = ANY($1::text[])`,
    [seedIds]
  );
  for (const row of seedVendorMeta?.rows || []) {
    if (row.org_id) orgIds.add(String(row.org_id));
    if (row.user_id) userIds.add(String(row.user_id));
    if (row.email) emails.add(String(row.email).trim().toLowerCase());
  }

  // Scope propagation strictly by organization/user IDs — NEVER by bare email —
  // so multiple independent organizations sharing one corporate email keep isolated plans.
  const userMetaRes = await client.query(
    `SELECT uuid, org_uuid, username, email
       FROM "user"
      WHERE uuid = ANY($1::text[])
         OR ($2::text[] <> '{}'::text[] AND org_uuid = ANY($2::text[]))`,
    [[...userIds], [...orgIds]]
  );
  for (const row of userMetaRes?.rows || []) {
    if (row.uuid) userIds.add(String(row.uuid));
    if (row.org_uuid) orgIds.add(String(row.org_uuid));
    if (row.username) emails.add(String(row.username).trim().toLowerCase());
    if (row.email) emails.add(String(row.email).trim().toLowerCase());
  }

  const finalOrgIds = [...orgIds];
  const finalUserIds = [...userIds];

  if (finalOrgIds.length > 0) {
    await client.query(
      `UPDATE organization
          SET mode = $1,
              subscription_mode = $2,
              last_modified_ts = now()
        WHERE uuid = ANY($3::text[])`,
      [modeLabel, subMode, finalOrgIds]
    );
  }

  if (finalUserIds.length > 0 || finalOrgIds.length > 0) {
    await client.query(
      `UPDATE "user"
          SET mode = $1,
              subscription_mode = $2,
              last_modified_ts = now()
        WHERE uuid = ANY($3::text[])
           OR ($4::text[] <> '{}'::text[] AND org_uuid = ANY($4::text[]))`,
      [modeLabel, subMode, finalUserIds, finalOrgIds]
    );
  }

  const buyerPatch = JSON.stringify({
    mode: modeLabel,
    subscriptionMode: subMode,
    sourcingMode,
    subscriptionPlan: buyerPlan,
    offlinePaymentStatus: 'VERIFIED',
    lastPaymentStatus: 'VERIFIED',
  });
  await client.query(
    `UPDATE buyer_accounts
        SET mode = $1,
            subscription_mode = $2,
            raw = COALESCE(raw, '{}'::jsonb) || $3::jsonb,
            updated_at = now()
      WHERE (${isBuyerPrimary ? 'id <> $4 AND ' : ''} (
              ($5::text[] <> '{}'::text[] AND raw->>'organizationId' = ANY($5::text[]))
           OR ($6::text[] <> '{}'::text[] AND raw->>'userId' = ANY($6::text[]))
         ))`,
    [modeLabel, subMode, buyerPatch, accountId || '', finalOrgIds, finalUserIds]
  );

  const vendorPatch = JSON.stringify({
    mode: modeLabel,
    subscriptionMode: subMode,
    subscriptionPlan: sellerPlan,
    offlinePaymentStatus: 'VERIFIED',
    lastPaymentStatus: 'VERIFIED',
  });
  await client.query(
    `UPDATE vendors
        SET mode = $1,
            subscription_mode = $2,
            raw = COALESCE(raw, '{}'::jsonb) || $3::jsonb,
            updated_at = now()
      WHERE (${isBuyerPrimary ? '' : 'id <> $4 AND '} (
              id = ANY($5::text[])
         ))`,
    [modeLabel, subMode, vendorPatch, accountId || '', finalUserIds]
  );

  return {
    mode: modeLabel,
    subscriptionMode: subMode,
    sourcingMode,
    buyerPlan,
    sellerPlan,
    propagatedOrgCount: finalOrgIds.length,
    propagatedUserCount: finalUserIds.length,
  };
}

async function approveCreditTaskInD1(d1, task, actorId, actorName, approvalRemarks, isDeduct, creditQty, accountType, accountId) {
  const buyerAccount = accountType === 'BUYER' || accountType === 'BUYER_ACCOUNT';
  const vendorAccount = accountType === 'SELLER' || accountType === 'VENDOR';
  if (!buyerAccount && !vendorAccount) {
    throw new Error(`Unsupported credit account type for task ${task.task_number || task.id}.`);
  }
  if (!accountId) {
    throw new Error(`Credit account is missing for task ${task.task_number || task.id}.`);
  }

  const accountTable = buyerAccount ? 'buyer_accounts' : 'vendors';
  const ledgerTable = buyerAccount ? 'buyer_credit_transactions' : 'vendor_credit_transactions';
  const idempotencyKey = `task-approval-${task.id}`;
  const transactionId = `${buyerAccount ? 'ctx' : 'vtx'}-${isDeduct ? 'ded' : 'add'}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const activityId = `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  const isTrial =
    (task.task_type || '') === 'Trial Periods' ||
    (task.task_type || '') === 'Trial Period' ||
    task.raw?.request_type === 'Trial Periods' ||
    task.raw?.request_type === 'Trial Period';
  const isDiscount =
    (task.task_type || '') === 'Discounts' ||
    (task.task_type || '') === 'Discount' ||
    task.raw?.request_type === 'Discounts' ||
    task.raw?.request_type === 'Discount';
  const isOfflinePayment =
    (task.task_type || '') === 'Offline Payments' ||
    (task.task_type || '') === 'Offline Payment' ||
    task.raw?.request_type === 'Offline Payments' ||
    task.raw?.request_type === 'Offline Payment';
  const isNonCreditAdjustment = isTrial || isOfflinePayment || isDiscount;
  const canonicalModeInfo = isOfflinePayment ? resolveCanonicalSubscriptionMode(task) : null;
  if (isOfflinePayment && !canonicalModeInfo && hasExplicitSubscriptionModeHint(task)) {
    const modeErr = new Error(
      `Offline payment task ${task.task_number || task.id} carries a subscription mode hint that could not be resolved. No ledger entry or plan update was committed.`
    );
    modeErr.code = 'OFFLINE_PAYMENT_MODE_UNRESOLVED';
    modeErr.statusCode = 400;
    throw modeErr;
  }
  const buyerPlanInfo = buyerAccount && isOfflinePayment
    ? (canonicalModeInfo
        ? { sourcingMode: canonicalModeInfo.sourcingMode, subscriptionPlan: canonicalModeInfo.buyerPlan }
        : resolveBuyerOfflinePaymentPlan(task.raw?.buyer_source_mode || task.raw?.selected_mode))
    : null;
  const sellerPlan = vendorAccount && isOfflinePayment
    ? (canonicalModeInfo
        ? canonicalModeInfo.sellerPlan
        : resolveSellerOfflinePaymentPlan(task.raw?.seller_source_mode || task.raw?.selected_mode || task.raw?.buyer_source_mode))
    : null;
  const resolvedModeLabel = canonicalModeInfo?.mode || null;
  const resolvedSubMode = canonicalModeInfo?.subscriptionMode || null;
  const offlinePaymentAmount = Math.round((Number(task.raw?.payment_amount ?? task.credit_quantity ?? 0) || 0) * 100) / 100;
  const offlinePaymentRef = task.raw?.transaction_id || task.raw?.payment_reference || null;
  const offlineDescription = `Offline payment ₹${formatCurrencyAmount(offlinePaymentAmount)} verified${
    buyerPlanInfo ? ` (${buyerPlanInfo.sourcingMode} / ${buyerPlanInfo.subscriptionPlan})` : (sellerPlan ? ` (${sellerPlan})` : '')
  }`;
  const rawTrialDays = Number(task.raw?.duration_days ?? task.raw?.trial_days ?? task.credit_quantity);
  const trialDays = Number.isFinite(rawTrialDays) && rawTrialDays > 0 ? Math.floor(rawTrialDays) : 7;
  const trialStartDate = normalizeTrialBoundaryToIso(task.raw?.start_date, false) || new Date().toISOString();
  const trialEndDate = normalizeTrialBoundaryToIso(task.raw?.end_date, true) || new Date(new Date(trialStartDate).getTime() + trialDays * 24 * 60 * 60 * 1000).toISOString();
  const trialTier = String(task.raw?.selected_mode || task.raw?.buyer_source_mode || task.raw?.seller_source_mode || 'Connect Model');
  const buyerTrialMode = (task.raw?.selected_mode || task.raw?.buyer_source_mode)
    ? (resolveBuyerOfflinePaymentPlan(task.raw?.selected_mode || task.raw?.buyer_source_mode)?.sourcingMode || null)
    : null;
  const rawDiscountPct = Number(task.raw?.discount_percentage ?? task.credit_quantity ?? 0);
  const discountPct = Number.isFinite(rawDiscountPct) ? Math.min(100, Math.max(0, rawDiscountPct)) : 0;
  const discountLabel = `${discountPct}%`;
  const discountMode = String(task.raw?.selected_mode || task.raw?.seller_source_mode || task.raw?.buyer_source_mode || '');
  const creditDelta = isDeduct ? -creditQty : creditQty;
  const vendorLedgerOrRawBalance = `(CASE
    WHEN EXISTS (SELECT 1 FROM vendor_credit_transactions WHERE vendor_id = $2)
      THEN (SELECT MAX(0, COALESCE(SUM(amount), 0)) FROM vendor_credit_transactions WHERE vendor_id = $2)
    WHEN lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) = 'select'
      THEN MAX(0, ${VENDOR_PLAN_RFQ_QUOTA.select} + COALESCE(CAST(json_extract(raw, '$.bonusRfqCredits') AS INTEGER), 0) - CAST(COALESCE(json_extract(raw, '$.rfqDownloadsUsed'), 0) AS INTEGER))
    WHEN lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) = 'connect'
      THEN MAX(0, ${VENDOR_PLAN_RFQ_QUOTA.connect} + COALESCE(CAST(json_extract(raw, '$.bonusRfqCredits') AS INTEGER), 0) - CAST(COALESCE(json_extract(raw, '$.rfqDownloadsUsed'), 0) AS INTEGER))
    ELSE CAST(COALESCE(json_extract(raw, '$.freeQuotationCredits'), json_extract(raw, '$.freeRfqDownloadCredits'), json_extract(raw, '$.credits'), 0) AS INTEGER)
  END)`;
  const currentBalanceExpr = buyerAccount
    ? `CAST(COALESCE(json_extract(raw, '$.creditBalance'), json_extract(raw, '$.available_credits'), json_extract(raw, '$.remainingFreeRFQs'), 0) AS INTEGER)`
    : vendorLedgerOrRawBalance;
  const updatedBalanceExpr = `MAX(0, ${currentBalanceExpr} + $1)`;
  const previousBalanceFromTask = `CAST(json_extract(t.raw, '$.__creditApprovalPreviousBalance') AS INTEGER)`;
  const updatedBuyerBalance = `CAST(COALESCE(json_extract(b.raw, '$.creditBalance'), json_extract(b.raw, '$.remainingFreeRFQs'), 0) AS INTEGER)`;
  const updatedVendorBalance = `CAST(COALESCE(json_extract(v.raw, '$.freeQuotationCredits'), 0) AS INTEGER)`;
  const previousBalanceExpr = buyerAccount
    ? `CAST(COALESCE(json_extract(raw, '$.creditBalance'), json_extract(raw, '$.available_credits'), json_extract(raw, '$.remainingFreeRFQs'), 0) AS INTEGER)`
    : vendorLedgerOrRawBalance;
  const taskRawWithPreviousBalance = `json_set(COALESCE(raw, '{}'), '$.__creditApprovalPreviousBalance', (SELECT ${previousBalanceExpr} FROM ${accountTable} WHERE id = $2))`;

  let accountJsonSetExpr;
  let accountColumnSetSql = '';
  let accountUpdateParams = [isNonCreditAdjustment ? 0 : creditDelta, accountId, task.id, idempotencyKey];

  if (isOfflinePayment && buyerAccount) {
    if (buyerPlanInfo) {
      const effectiveModeLabel = resolvedModeLabel || buyerPlanInfo.sourcingMode;
      const effectiveSubMode = resolvedSubMode || buyerPlanInfo.sourcingMode;
      const purchasedModes = SUBSCRIPTION_MODE_ENTITLEMENTS[buyerPlanInfo.subscriptionPlan] || [buyerPlanInfo.sourcingMode];
      const purchasedModesSql = purchasedModes.map((m) => `'${m}'`).join(', ');
      accountJsonSetExpr = `json_set(
        COALESCE(raw, '{}'),
        '$.offlinePaymentStatus', 'VERIFIED',
        '$.lastPaymentStatus', 'VERIFIED',
        '$.sourcingMode', $5,
        '$.subscriptionPlan', $6,
        '$.mode', $7,
        '$.subscriptionMode', $8,
        '$.trialActive', CASE
          WHEN lower(COALESCE(json_extract(raw, '$.trialMode'), '')) IN (${purchasedModesSql}) THEN json('false')
          ELSE json_extract(raw, '$.trialActive')
        END,
        '$.trialMode', CASE
          WHEN lower(COALESCE(json_extract(raw, '$.trialMode'), '')) IN (${purchasedModesSql}) THEN NULL
          ELSE json_extract(raw, '$.trialMode')
        END
      )`;
      accountColumnSetSql = ', mode = $7, subscription_mode = $8';
      accountUpdateParams = [0, accountId, task.id, idempotencyKey, buyerPlanInfo.sourcingMode, buyerPlanInfo.subscriptionPlan, effectiveModeLabel, effectiveSubMode];
    } else {
      accountJsonSetExpr = `json_set(COALESCE(raw, '{}'), '$.offlinePaymentStatus', 'VERIFIED', '$.lastPaymentStatus', 'VERIFIED')`;
    }
  } else if (isOfflinePayment && vendorAccount) {
    if (sellerPlan && VENDOR_PLAN_RFQ_QUOTA[sellerPlan] !== undefined) {
      const effectiveModeLabel = resolvedModeLabel || sellerPlan;
      const effectiveSubMode = resolvedSubMode || sellerPlan;
      const isUpgradeFromConnectSql = `($5 = 'select' AND lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) = 'connect')`;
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
      accountJsonSetExpr = `json_set(COALESCE(raw, '{}'), '$.offlinePaymentStatus', 'VERIFIED', '$.lastPaymentStatus', 'VERIFIED', '$.subscriptionPlan', $5, '$.mode', $6, '$.subscriptionMode', $7, '$.rfqDownloadsUsed', ${rfqDownloadsUsedExpr}, '$.bonusRfqCredits', ${carryoverExpr})`;
      accountColumnSetSql = ', mode = $6, subscription_mode = $7';
      accountUpdateParams = [0, accountId, task.id, idempotencyKey, sellerPlan, effectiveModeLabel, effectiveSubMode];
    } else if (sellerPlan) {
      const effectiveModeLabel = resolvedModeLabel || sellerPlan;
      const effectiveSubMode = resolvedSubMode || sellerPlan;
      accountJsonSetExpr = `json_set(COALESCE(raw, '{}'), '$.offlinePaymentStatus', 'VERIFIED', '$.lastPaymentStatus', 'VERIFIED', '$.subscriptionPlan', $5, '$.mode', $6, '$.subscriptionMode', $7)`;
      accountColumnSetSql = ', mode = $6, subscription_mode = $7';
      accountUpdateParams = [0, accountId, task.id, idempotencyKey, sellerPlan, effectiveModeLabel, effectiveSubMode];
    } else {
      accountJsonSetExpr = `json_set(COALESCE(raw, '{}'), '$.offlinePaymentStatus', 'VERIFIED', '$.lastPaymentStatus', 'VERIFIED')`;
    }
  } else if (isDiscount && buyerAccount) {
    accountJsonSetExpr = `json_set(COALESCE(raw, '{}'), '$.discountPercentage', $5, '$.subscriptionDiscount', $6)`;
    accountUpdateParams = [0, accountId, task.id, idempotencyKey, discountPct, discountLabel];
  } else if (isDiscount && vendorAccount) {
    accountJsonSetExpr = `json_set(COALESCE(raw, '{}'), '$.discountPercentage', $5, '$.subscriptionDiscount', $6, '$.discountMode', $7)`;
    accountUpdateParams = [0, accountId, task.id, idempotencyKey, discountPct, discountLabel, discountMode];
  } else if (isTrial && buyerAccount) {
    accountJsonSetExpr = `json_set(COALESCE(raw, '{}'), '$.trialActive', json('true'), '$.trialDays', $5, '$.trialPeriodDays', $5, '$.trialStartDate', $6, '$.trialEndDate', $7, '$.trialMode', $8, '$.trialTier', $9)`;
    accountUpdateParams = [0, accountId, task.id, idempotencyKey, trialDays, trialStartDate, trialEndDate, buyerTrialMode, trialTier];
  } else if (isTrial && vendorAccount) {
    accountJsonSetExpr = `json_set(COALESCE(raw, '{}'), '$.isTrialActive', json('true'), '$.trialPeriodDays', $5, '$.trialTier', $6, '$.trialStartDate', $7, '$.trialEndDate', $8)`;
    accountUpdateParams = [0, accountId, task.id, idempotencyKey, trialDays, trialTier, trialStartDate, trialEndDate];
  } else if (buyerAccount) {
    accountJsonSetExpr = `json_set(COALESCE(raw, '{}'), '$.creditBalance', ${updatedBalanceExpr}, '$.available_credits', ${updatedBalanceExpr}, '$.remainingFreeRFQs', ${updatedBalanceExpr})`;
  } else {
    const isQuotaPlanSql = `lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), '')) IN ('connect', 'select')`;
    const currentDownloadsUsedSql = `MAX(0, COALESCE(CAST(json_extract(raw, '$.rfqDownloadsUsed') AS INTEGER), 0))`;
    const currentBonusCreditsSql = `MAX(0, COALESCE(CAST(json_extract(raw, '$.bonusRfqCredits') AS INTEGER), 0))`;
    const nextDownloadsUsedExpr = isDeduct
      ? `CASE WHEN ${isQuotaPlanSql} THEN ${currentDownloadsUsedSql} + ${creditQty} ELSE ${currentDownloadsUsedSql} END`
      : `CASE WHEN ${isQuotaPlanSql} THEN MAX(0, ${currentDownloadsUsedSql} - ${creditQty}) ELSE ${currentDownloadsUsedSql} END`;
    const nextBonusCreditsExpr = isDeduct
      ? currentBonusCreditsSql
      : `CASE WHEN ${isQuotaPlanSql} THEN ${currentBonusCreditsSql} + MAX(0, ${creditQty} - ${currentDownloadsUsedSql}) ELSE ${currentBonusCreditsSql} END`;
    accountJsonSetExpr = `json_set(COALESCE(raw, '{}'), '$.freeQuotationCredits', ${updatedBalanceExpr}, '$.freeRfqDownloadCredits', ${updatedBalanceExpr}, '$.credits', ${updatedBalanceExpr}, '$.rfqDownloadsUsed', ${nextDownloadsUsedExpr}, '$.bonusRfqCredits', ${nextBonusCreditsExpr})`;
  }

  let propagationTargets = null;
  if (canonicalModeInfo) {
    try {
      propagationTargets = await resolveD1SubscriptionPropagationTargets(d1, {
        accountType,
        accountId,
        primaryRaw: task.raw,
      });
    } catch (resolveErr) {
      logger.error('Failed to resolve D1 subscription propagation targets before batch write', {
        error: resolveErr,
        operation: 'approveCreditTask',
        taskId: task.id,
        accountId,
      }, 'INTERNAL_TASK_CREDIT_APPROVAL');
      throw resolveErr;
    }
  }

  const statements = [
    {
      text: `UPDATE internal_tasks
        SET approval_status = 'PROCESSING',
            raw = ${taskRawWithPreviousBalance},
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
          AND COALESCE(approval_status, '') NOT IN ('APPROVED', 'PROCESSING')
          AND status NOT IN ('Completed', 'Rejected', 'Cancelled')
          AND EXISTS (SELECT 1 FROM ${accountTable} WHERE id = $2)
        RETURNING id`,
      params: [task.id, accountId],
    },
    {
      text: `UPDATE ${accountTable}
        SET raw = ${accountJsonSetExpr}${accountColumnSetSql},
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
          AND EXISTS (SELECT 1 FROM internal_tasks WHERE id = $3 AND approval_status = 'PROCESSING')
          AND NOT EXISTS (SELECT 1 FROM ${ledgerTable} WHERE idempotency_key = $4)
        RETURNING id`,
      params: accountUpdateParams,
    },
    buyerAccount
      ? {
        text: `INSERT INTO buyer_credit_transactions (
            id, buyer_id, rfq_id, transaction_type, credit_source,
            credits_added, credits_consumed, previous_balance, updated_balance,
            description, payment_reference, status, idempotency_key, created_at
          )
          SELECT $1, b.id, NULL, $2, $3, $4, $5, ${previousBalanceFromTask},
                 ${isNonCreditAdjustment ? previousBalanceFromTask : updatedBuyerBalance}, $6, $7, 'COMPLETED', $8, CURRENT_TIMESTAMP
          FROM buyer_accounts b
          JOIN internal_tasks t ON t.id = $9
          WHERE b.id = $10
            AND t.approval_status = 'PROCESSING'
            AND changes() > 0
            AND NOT EXISTS (SELECT 1 FROM buyer_credit_transactions WHERE idempotency_key = $8)
          ON CONFLICT (idempotency_key) DO NOTHING
          RETURNING id`,
        params: [
          transactionId,
          isOfflinePayment
            ? 'OFFLINE_PAYMENT_VERIFIED'
            : (isTrial
              ? 'TRIAL_GRANTED'
              : (isDiscount ? 'DISCOUNT_APPROVED' : (isDeduct ? 'Admin Credit Deduction' : 'Admin Credit Addition'))),
          'Action Center Internal Tasks Approval',
          isNonCreditAdjustment ? 0 : (isDeduct ? 0 : creditQty),
          isNonCreditAdjustment ? 0 : (isDeduct ? creditQty : 0),
          isOfflinePayment
            ? offlineDescription
            : (isTrial
              ? `TRIAL_GRANTED: ${trialDays} Days Unlimited Trial`
              : (isDiscount
                ? `Discount ${discountLabel} approved: ${approvalRemarks}`
                : `Internal Task ${task.task_number} approved: ${approvalRemarks}`)),
          isOfflinePayment ? offlinePaymentRef : null,
          idempotencyKey,
          task.id,
          accountId,
        ],
      }
      : {
        text: `INSERT INTO vendor_credit_transactions (
            id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at
          )
          SELECT $1, v.id, NULL, $2, $3, ${isNonCreditAdjustment ? previousBalanceFromTask : updatedVendorBalance}, $4, CURRENT_TIMESTAMP
          FROM vendors v
          JOIN internal_tasks t ON t.id = $5
          WHERE v.id = $6
            AND t.approval_status = 'PROCESSING'
            AND changes() > 0
            AND NOT EXISTS (SELECT 1 FROM vendor_credit_transactions WHERE idempotency_key = $4)
          ON CONFLICT (idempotency_key) DO NOTHING
          RETURNING id`,
        params: [
          transactionId,
          isOfflinePayment
            ? 'OFFLINE_PAYMENT_VERIFIED'
            : (isTrial
              ? 'TRIAL_GRANTED'
              : (isDiscount ? 'DISCOUNT_APPROVED' : (isDeduct ? 'CREDIT_DEDUCTION' : 'CREDIT_GRANT'))),
          isNonCreditAdjustment ? 0 : (isDeduct ? -creditQty : creditQty),
          idempotencyKey,
          task.id,
          accountId,
        ],
      },
    buyerAccount
      ? {
        text: `INSERT INTO internal_task_activities (
            id, task_id, action_type, actor_id, actor_name, from_value, to_value, comment
          )
          SELECT $1, $2, 'APPROVED', $3, $4, $5, 'Completed', $6
          WHERE EXISTS (SELECT 1 FROM buyer_credit_transactions WHERE idempotency_key = $7)
            AND EXISTS (SELECT 1 FROM internal_tasks WHERE id = $2 AND approval_status = 'PROCESSING')`,
        params: [activityId, task.id, actorId, actorName, task.status, `Credit request approved by ${actorName}. Remarks: ${approvalRemarks}`, idempotencyKey],
      }
      : {
        text: `INSERT INTO internal_task_activities (
            id, task_id, action_type, actor_id, actor_name, from_value, to_value, comment
          )
          SELECT $1, $2, 'APPROVED', $3, $4, $5, 'Completed', $6
          WHERE EXISTS (SELECT 1 FROM vendor_credit_transactions WHERE idempotency_key = $7)
            AND EXISTS (SELECT 1 FROM internal_tasks WHERE id = $2 AND approval_status = 'PROCESSING')`,
        params: [activityId, task.id, actorId, actorName, task.status, `Credit request approved by ${actorName}. Remarks: ${approvalRemarks}`, idempotencyKey],
      },
    {
      text: `UPDATE internal_tasks SET
          status = 'Closed',
          approval_status = 'APPROVED',
          approver_id = $1,
          approver_name = $2,
          approved_at = CURRENT_TIMESTAMP,
          approval_remarks = $3,
          completed_at = CURRENT_TIMESTAMP,
          completed_by_user_id = $1,
          completed_by_name = $2,
          completion_remarks = $3,
          raw = json_remove(
            json_set(
              COALESCE(raw, '{}'),
              '$.approval_previous_balance', CAST(json_extract(COALESCE(raw, '{}'), '$.__creditApprovalPreviousBalance') AS INTEGER),
              '$.approval_updated_balance', ${buyerAccount
                ? `COALESCE((SELECT updated_balance FROM buyer_credit_transactions WHERE idempotency_key = $5 LIMIT 1), CAST(json_extract(COALESCE(raw, '{}'), '$.__creditApprovalPreviousBalance') AS INTEGER))`
                : `COALESCE((SELECT balance_after FROM vendor_credit_transactions WHERE idempotency_key = $5 LIMIT 1), CAST(json_extract(COALESCE(raw, '{}'), '$.__creditApprovalPreviousBalance') AS INTEGER))`}
            ),
            '$.__creditApprovalPreviousBalance'
          ),
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $4
          AND approval_status = 'PROCESSING'
          AND EXISTS (SELECT 1 FROM ${ledgerTable} WHERE idempotency_key = $5)
        RETURNING id`,
      params: [actorId, actorName, approvalRemarks, task.id, idempotencyKey],
    },
    {
      text: `UPDATE internal_tasks
        SET approval_status = $1,
            raw = json_remove(raw, '$.__creditApprovalPreviousBalance'),
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
          AND approval_status = 'PROCESSING'
          AND NOT EXISTS (SELECT 1 FROM ${ledgerTable} WHERE idempotency_key = $3)
        RETURNING id`,
      params: [task.approval_status || null, task.id, idempotencyKey],
    },
    ...(vendorAccount && !isNonCreditAdjustment
      ? [{
        text: `INSERT INTO vendor_credit_transactions (
            id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at
          )
          SELECT $1, $2, NULL, 'INITIAL_ALLOCATION',
            CAST(json_extract(t.raw, '$.approval_previous_balance') AS INTEGER),
            CAST(json_extract(t.raw, '$.approval_previous_balance') AS INTEGER),
            $3,
            strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 second')
          FROM internal_tasks t
          WHERE t.id = $4
            AND t.approval_status = 'APPROVED'
            AND NOT EXISTS (
              SELECT 1 FROM vendor_credit_transactions
              WHERE vendor_id = $2 AND idempotency_key <> $5
            )
          ON CONFLICT (idempotency_key) DO NOTHING`,
        params: [
          `vtx-init-${crypto.createHash('sha256').update(String(accountId)).digest('hex').slice(0, 32)}`,
          accountId,
          `init-${accountId}`,
          task.id,
          idempotencyKey,
        ],
      }]
      : []),
    ...buildD1SubscriptionPropagationStatements({
      canonicalModeInfo,
      accountType,
      accountId,
      idempotencyKey,
      ledgerTable,
      ...(propagationTargets || {}),
    }),
  ];

  let results;
  const startedAt = Date.now();
  try {
    results = await batchD1(d1, statements);
  } catch (err) {
    logger.error('Atomic D1 credit approval batch failed', {
      error: err,
      operation: 'approveCreditTask',
      taskId: task.id,
      queryCount: statements.length,
      durationMs: Date.now() - startedAt,
    }, 'INTERNAL_TASK_CREDIT_APPROVAL');
    throw err;
  }

  const durationMs = Date.now() - startedAt;
  pool.queryAuditor.auditQuery(statements.map(({ text }) => text).join('; '), [], durationMs, false);
  logger.info('Atomic D1 credit approval batch completed', {
    operation: 'approveCreditTask',
    taskId: task.id,
    tables: [...new Set(statements.map(({ text }) => pool.queryAuditor.detectTable(text)))],
    statementCount: statements.length,
    durationMs,
  }, 'INTERNAL_TASK_CREDIT_APPROVAL');

  const claimed = results[0]?.rows?.[0];
  if (!claimed) {
    const currentTask = await getInternalTaskById(task.id);
    if (currentTask && (currentTask.approval_status === 'APPROVED' || currentTask.status === 'Completed')) {
      return currentTask;
    }
    throw new Error('Credit task could not be claimed. Check the task status and credit account before retrying.');
  }

  const completed = results[4]?.rows?.[0];
  if (!completed) {
    logger.error('D1 credit approval had no durable credit ledger row; approval claim was restored', {
      operation: 'approveCreditTask',
      taskId: task.id,
      accountType,
      accountExists: Boolean(results[1]?.rows?.[0]),
      taskRestored: Boolean(results[5]?.rows?.[0]),
    }, 'INTERNAL_TASK_CREDIT_APPROVAL');
    throw new Error('Credit balance could not be updated, so the approval was rolled back. Verify the account exists and retry.');
  }

  pool.queryCache.invalidate('internal_tasks');
  pool.queryCache.invalidate(buyerAccount ? 'buyer_credits' : 'vendor_credits');
  pool.queryCache.invalidate('buyer_accounts');
  pool.queryCache.invalidate('vendors');
  pool.queryCache.invalidate('user');

  const storeService = require('../services/storeService');
  const updatedTask = await getInternalTaskById(task.id);
  const updatedBalance = Number(updatedTask?.current_account_credits);
  if (!isNonCreditAdjustment && Number.isFinite(updatedBalance)) {
    if (buyerAccount && storeService.updateBuyerAccount) {
      storeService.updateBuyerAccount(accountId, {
        creditBalance: updatedBalance,
        available_credits: updatedBalance,
      }, { persist: false });
    } else if (vendorAccount && storeService.updateVendor) {
      const vendorPatch = {
        freeQuotationCredits: updatedBalance,
        freeRfqDownloadCredits: updatedBalance,
        credits: updatedBalance,
      };
      const cachedVendor = typeof storeService.getVendorById === 'function'
        ? storeService.getVendorById(accountId, 'all')
        : null;
      const cachedPlan = String(cachedVendor?.subscriptionPlan || '').toLowerCase();
      if (cachedVendor && VENDOR_PLAN_RFQ_QUOTA[cachedPlan] !== undefined) {
        const prevUsed = Math.max(0, Number(cachedVendor.rfqDownloadsUsed) || 0);
        const prevBonus = Math.max(0, Number(cachedVendor.bonusRfqCredits) || 0);
        vendorPatch.rfqDownloadsUsed = isDeduct ? prevUsed + creditQty : Math.max(0, prevUsed - creditQty);
        vendorPatch.bonusRfqCredits = isDeduct ? prevBonus : prevBonus + Math.max(0, creditQty - prevUsed);
      }
      storeService.updateVendor(accountId, vendorPatch, { persist: false });
    }
  }

  const updateApproval = linkedApprovalDecisionStatement('Approved');
  try {
    await pool.query(updateApproval.pg, [actorName, approvalRemarks, task.id], { d1: true, d1Text: updateApproval.d1 });
  } catch (syncErr) {
    logger.warn('Internal task approved but approvals sync failed', { error: syncErr.message, taskId: task.id }, 'INTERNAL_TASK_APPROVAL');
  }

  if (buyerAccount && storeService.updateBuyerAccount) {
    if (isDiscount) {
      storeService.updateBuyerAccount(accountId, {
        discountPercentage: discountPct,
        subscriptionDiscount: discountLabel,
      }, { persist: false });
    } else if (isTrial) {
      storeService.updateBuyerAccount(accountId, {
        trialActive: true,
        trialDays,
        trialStartDate,
        trialEndDate,
        subscriptionTier: 'Free_trial',
        trialPeriodDays: trialDays,
      }, { persist: false });
    } else if (isOfflinePayment) {
      storeService.updateBuyerAccount(accountId, {
        offlinePaymentStatus: 'VERIFIED',
        lastPaymentStatus: 'VERIFIED',
        ...(buyerPlanInfo ? {
          sourcingMode: buyerPlanInfo.sourcingMode,
          subscriptionPlan: buyerPlanInfo.subscriptionPlan,
          mode: resolvedModeLabel || buyerPlanInfo.sourcingMode,
          subscriptionMode: resolvedSubMode || buyerPlanInfo.sourcingMode,
        } : {}),
      }, { persist: false });
    }
  } else if (vendorAccount && storeService.updateVendor) {
    if (isDiscount) {
      storeService.updateVendor(accountId, {
        discountPercentage: discountPct,
        subscriptionDiscount: discountLabel,
        discountMode,
      }, { persist: false });
    } else if (isTrial) {
      storeService.updateVendor(accountId, {
        trialPeriodDays: trialDays,
        trialTier,
        isTrialActive: true,
        trialStartDate: task.raw?.start_date,
        trialEndDate: task.raw?.end_date,
      }, { persist: false });
    } else if (isOfflinePayment) {
      storeService.updateVendor(accountId, {
        offlinePaymentStatus: 'VERIFIED',
        lastPaymentStatus: 'VERIFIED',
        ...(sellerPlan ? {
          subscriptionPlan: sellerPlan,
          mode: resolvedModeLabel || sellerPlan,
          subscriptionMode: resolvedSubMode || sellerPlan,
        } : {}),
      }, { persist: false });
    }
  }
  return updatedTask;
}

/**
 * Approve a Credit Add/Delete task and update database balance.
 * Executes database updates as the authoritative source of truth first,
 * synchronizing in-memory service caches only after all DB transactions commit.
 */
async function approveCreditTask(id, actor = {}, remarks = '') {
  assertStorage('approve-credit-task');
  const resolvedActor = resolveActor(actor);
  const task = await getInternalTaskById(id);
  if (!task) return null;

  const actorId = resolvedActor.uuid;
  const actorName = resolvedActor.name;
  const approvalRemarks = remarks ? String(remarks).trim() : 'Credit request approved.';

  const isDeduct =
    (task.task_type || '').toLowerCase().includes('deduct') ||
    (task.task_type || '').toLowerCase().includes('delete') ||
    (task.title || '').toLowerCase().includes('deduct') ||
    (task.title || '').toLowerCase().includes('delete');
  const isTrial =
    (task.task_type || '') === 'Trial Periods' ||
    (task.task_type || '') === 'Trial Period' ||
    task.raw?.request_type === 'Trial Periods' ||
    task.raw?.request_type === 'Trial Period';
  const isDiscount =
    (task.task_type || '') === 'Discounts' ||
    (task.task_type || '') === 'Discount' ||
    task.raw?.request_type === 'Discounts' ||
    task.raw?.request_type === 'Discount';
  const isOfflinePayment =
    (task.task_type || '') === 'Offline Payments' ||
    (task.task_type || '') === 'Offline Payment' ||
    task.raw?.request_type === 'Offline Payments' ||
    task.raw?.request_type === 'Offline Payment';
  const isNonCreditAdjustment = isTrial || isOfflinePayment || isDiscount;
  const rawTrialDays = Number(task.raw?.duration_days ?? task.raw?.trial_days ?? task.credit_quantity);
  const trialDays = Number.isFinite(rawTrialDays) && rawTrialDays > 0 ? Math.floor(rawTrialDays) : 7;
  const trialStartDate = normalizeTrialBoundaryToIso(task.raw?.start_date, false) || new Date().toISOString();
  const trialEndDate = normalizeTrialBoundaryToIso(task.raw?.end_date, true) || new Date(new Date(trialStartDate).getTime() + trialDays * 24 * 60 * 60 * 1000).toISOString();
  const trialTier = String(task.raw?.selected_mode || task.raw?.buyer_source_mode || task.raw?.seller_source_mode || 'Connect Model');
  const buyerTrialMode = (task.raw?.selected_mode || task.raw?.buyer_source_mode)
    ? (resolveBuyerOfflinePaymentPlan(task.raw?.selected_mode || task.raw?.buyer_source_mode)?.sourcingMode || null)
    : null;
  const rawDiscountPct = Number(task.raw?.discount_percentage ?? task.credit_quantity ?? 0);
  const discountPct = Number.isFinite(rawDiscountPct) ? Math.min(100, Math.max(0, rawDiscountPct)) : 0;
  const discountLabel = `${discountPct}%`;
  const discountMode = String(task.raw?.selected_mode || task.raw?.seller_source_mode || task.raw?.buyer_source_mode || '');
  const rawQty = Number(task.credit_quantity);
  const creditQty = isNonCreditAdjustment ? 0 : (Number.isFinite(rawQty) && rawQty > 0 ? Math.floor(rawQty) : 0);
  const accountType = (task.credit_account_type || task.related_entity_type || 'BUYER').toUpperCase();
  const accountId = task.credit_account_id || task.related_entity_id;
  const canonicalModeInfo = isOfflinePayment ? resolveCanonicalSubscriptionMode(task) : null;
  const buyerPlanInfo = (accountType === 'BUYER' || accountType === 'BUYER_ACCOUNT') && isOfflinePayment
    ? (canonicalModeInfo
        ? { sourcingMode: canonicalModeInfo.sourcingMode, subscriptionPlan: canonicalModeInfo.buyerPlan }
        : resolveBuyerOfflinePaymentPlan(task.raw?.buyer_source_mode || task.raw?.selected_mode))
    : null;
  const sellerPlan = (accountType === 'SELLER' || accountType === 'VENDOR') && isOfflinePayment
    ? (canonicalModeInfo
        ? canonicalModeInfo.sellerPlan
        : resolveSellerOfflinePaymentPlan(task.raw?.seller_source_mode || task.raw?.selected_mode || task.raw?.buyer_source_mode))
    : null;
  const offlinePaymentAmount = Math.round((Number(task.raw?.payment_amount ?? task.credit_quantity ?? 0) || 0) * 100) / 100;

  const storeService = require('../services/storeService');
  const domainQueries = require('./domainQueries');

  const d1 = getD1Binding() || getD1HttpClient();
  if (d1) {
    return approveCreditTaskInD1(
      d1,
      task,
      actorId,
      actorName,
      approvalRemarks,
      isDeduct,
      creditQty,
      accountType,
      accountId
    );
  }

  if (isOfflinePayment && !canonicalModeInfo && hasExplicitSubscriptionModeHint(task)) {
    const modeErr = new Error(
      `Offline payment task ${task.task_number || task.id} carries a subscription mode hint that could not be resolved. No ledger entry or plan update was committed.`
    );
    modeErr.code = 'OFFLINE_PAYMENT_MODE_UNRESOLVED';
    modeErr.statusCode = 400;
    throw modeErr;
  }

  let updatedBuyerInfo = null;
  let updatedVendorInfo = null;

  // 1. Authoritative Database Transactions with Dedicated Client (BEGIN / COMMIT / ROLLBACK)
  const client = (pool.pool && typeof pool.pool.connect === 'function')
    ? await pool.pool.connect()
    : pool;

  try {
    await client.query('BEGIN');
    try {
      // Explicit row locking on internal_tasks to prevent concurrent duplicate approvals
      const lockRes = await client.query(
        'SELECT id, status, approval_status FROM internal_tasks WHERE id = $1 FOR UPDATE',
        [task.id]
      );
      const lockedRow = lockRes && lockRes.rows && lockRes.rows[0];
      if (lockedRow && (lockedRow.approval_status === 'APPROVED' || lockedRow.status === 'Completed')) {
        await client.query('ROLLBACK');
        return getInternalTaskById(task.id);
      }

      if (accountType === 'BUYER' || accountType === 'BUYER_ACCOUNT') {
        let dbBuyerRes = await client.query(
          'SELECT id, raw FROM buyer_accounts WHERE id = $1 FOR UPDATE',
          [accountId]
        );
        if (!dbBuyerRes?.rows?.[0]) {
          dbBuyerRes = await client.query(
            `SELECT id, raw FROM buyer_accounts 
             WHERE lower(corporate_email) = lower($1)
                OR raw->>'userId' = $1
                OR raw->>'user_id' = $1
                OR raw->>'organizationId' = $1
                OR raw->>'buyerId' = $1
             FOR UPDATE`,
            [accountId]
          );
        }
        const bRow = requireCreditAccount(dbBuyerRes?.rows?.[0], task, accountId);
        const bRaw = typeof bRow.raw === 'string' ? JSON.parse(bRow.raw || '{}') : (bRow.raw || {});
        const targetBuyerId = bRow.id;
        const prevBal = isNonCreditAdjustment
          ? (Number(bRaw.creditBalance ?? bRaw.available_credits ?? bRaw.remainingFreeRFQs ?? 0) || 0)
          : requireRecordedBalance(bRaw.creditBalance ?? bRaw.available_credits ?? bRaw.remainingFreeRFQs, task, accountId);
        if (isTrial) {
          const bSql = `UPDATE buyer_accounts SET raw = jsonb_set(
            jsonb_set(
              jsonb_set(
                jsonb_set(
                  jsonb_set(
                    jsonb_set(
                      jsonb_set(COALESCE(raw, '{}'::jsonb), '{trialActive}', 'true'::jsonb, true),
                      '{trialDays}', to_jsonb($1::integer), true
                    ),
                    '{trialPeriodDays}', to_jsonb($1::integer), true
                  ),
                  '{trialStartDate}', to_jsonb($2::text), true
                ),
                '{trialEndDate}', to_jsonb($3::text), true
              ),
              '{trialMode}', COALESCE(to_jsonb($5::text), 'null'::jsonb), true
            ),
            '{trialTier}', to_jsonb($6::text), true
          ), updated_at = now() WHERE id = $4`;
          await client.query(bSql, [trialDays, trialStartDate, trialEndDate, targetBuyerId, buyerTrialMode, trialTier]);

          if (domainQueries.recordBuyerCreditTransactionInDB) {
            const txId = `ctx-trial-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
            await domainQueries.recordBuyerCreditTransactionInDB({
              id: txId,
              buyerId: targetBuyerId,
              rfqId: null,
              transactionType: 'TRIAL_GRANTED',
              creditSource: 'Action Center Internal Tasks Approval',
              creditsAdded: 0,
              creditsConsumed: 0,
              previousBalance: prevBal,
              updatedBalance: prevBal,
              status: 'COMPLETED',
              description: `TRIAL_GRANTED: ${trialDays} Days Unlimited Trial`,
              idempotencyKey: `task-approval-${task.id}`,
              queryClient: client,
            });
          }
          updatedBuyerInfo = { buyerId: targetBuyerId, prevBal, updatedBal: prevBal };
        } else if (isDiscount) {
          const nextBuyerRaw = {
            ...bRaw,
            discountPercentage: discountPct,
            subscriptionDiscount: discountLabel,
          };
          await client.query(
            'UPDATE buyer_accounts SET raw = $1::jsonb, updated_at = now() WHERE id = $2',
            [JSON.stringify(nextBuyerRaw), targetBuyerId]
          );
          if (domainQueries.recordBuyerCreditTransactionInDB) {
            const txId = `ctx-disc-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
            await domainQueries.recordBuyerCreditTransactionInDB({
              id: txId,
              buyerId: targetBuyerId,
              rfqId: null,
              transactionType: 'DISCOUNT_APPROVED',
              creditSource: 'Action Center Internal Tasks Approval',
              creditsAdded: 0,
              creditsConsumed: 0,
              previousBalance: prevBal,
              updatedBalance: prevBal,
              status: 'COMPLETED',
              description: `Discount ${discountLabel} approved: ${approvalRemarks}`,
              idempotencyKey: `task-approval-${task.id}`,
              queryClient: client,
            });
          }
          updatedBuyerInfo = { buyerId: targetBuyerId, prevBal, updatedBal: prevBal };
        } else if (isOfflinePayment) {
          const purchasedModes = buyerPlanInfo
            ? (SUBSCRIPTION_MODE_ENTITLEMENTS[buyerPlanInfo.subscriptionPlan] || [buyerPlanInfo.sourcingMode])
            : [];
          const existingTrialMode = String(bRaw.trialMode || '').trim().toLowerCase();
          const shouldClearTrial = Boolean(buyerPlanInfo && existingTrialMode && purchasedModes.includes(existingTrialMode));
          const nextBuyerRaw = {
            ...bRaw,
            offlinePaymentStatus: 'VERIFIED',
            lastPaymentStatus: 'VERIFIED',
            ...(buyerPlanInfo ? {
              sourcingMode: buyerPlanInfo.sourcingMode,
              subscriptionPlan: buyerPlanInfo.subscriptionPlan,
              mode: canonicalModeInfo?.mode || buyerPlanInfo.sourcingMode,
              subscriptionMode: canonicalModeInfo?.subscriptionMode || buyerPlanInfo.sourcingMode,
              ...(shouldClearTrial ? { trialActive: false, trialMode: null } : {}),
            } : {}),
          };
          const primaryModeLabel = canonicalModeInfo?.mode || buyerPlanInfo?.sourcingMode || null;
          const primarySubMode = canonicalModeInfo?.subscriptionMode || buyerPlanInfo?.sourcingMode || null;
          await client.query(
            'UPDATE buyer_accounts SET raw = $1::jsonb, mode = COALESCE($3, mode), subscription_mode = COALESCE($4, subscription_mode), updated_at = now() WHERE id = $2',
            [JSON.stringify(nextBuyerRaw), targetBuyerId, primaryModeLabel, primarySubMode]
          );
          if (canonicalModeInfo) {
            await applySubscriptionModeToAllAccounts({
              client,
              canonicalModeInfo,
              accountType,
              accountId: targetBuyerId,
              extraAccountIds: accountId && accountId !== targetBuyerId ? [accountId] : [],
              primaryRaw: bRaw,
            });
          }

          if (domainQueries.recordBuyerCreditTransactionInDB) {
            const txId = `ctx-offline-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
            await domainQueries.recordBuyerCreditTransactionInDB({
              id: txId,
              buyerId: targetBuyerId,
              rfqId: null,
              transactionType: 'OFFLINE_PAYMENT_VERIFIED',
              creditSource: 'Action Center Internal Tasks Approval',
              creditsAdded: 0,
              creditsConsumed: 0,
              previousBalance: prevBal,
              updatedBalance: prevBal,
              paymentReference: task.raw?.transaction_id || task.raw?.payment_reference || null,
              status: 'COMPLETED',
              description: `Offline payment ₹${formatCurrencyAmount(offlinePaymentAmount)} verified${buyerPlanInfo ? ` (${buyerPlanInfo.sourcingMode} / ${buyerPlanInfo.subscriptionPlan})` : ''}`,
              idempotencyKey: `task-approval-${task.id}`,
              queryClient: client,
            });
          }
          updatedBuyerInfo = {
            buyerId: targetBuyerId,
            prevBal,
            updatedBal: prevBal,
            ...(buyerPlanInfo ? {
              sourcingMode: buyerPlanInfo.sourcingMode,
              subscriptionPlan: buyerPlanInfo.subscriptionPlan,
              mode: canonicalModeInfo?.mode || buyerPlanInfo.sourcingMode,
              subscriptionMode: canonicalModeInfo?.subscriptionMode || buyerPlanInfo.sourcingMode,
            } : {}),
          };
        } else {
          const updatedBal = isDeduct ? Math.max(0, prevBal - creditQty) : prevBal + creditQty;
          const bSql = `UPDATE buyer_accounts SET raw = jsonb_set(jsonb_set(jsonb_set(raw, '{creditBalance}', to_jsonb($1::numeric)), '{available_credits}', to_jsonb($1::numeric)), '{remainingFreeRFQs}', to_jsonb($1::numeric)), updated_at = now() WHERE id = $2`;
          await client.query(bSql, [updatedBal, targetBuyerId]);

          if (domainQueries.recordBuyerCreditTransactionInDB) {
            const txId = `ctx-${isDeduct ? 'ded' : 'add'}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
            await domainQueries.recordBuyerCreditTransactionInDB({
              id: txId,
              buyerId: targetBuyerId,
              rfqId: null,
              transactionType: isDeduct ? 'Admin Credit Deduction' : 'Admin Credit Addition',
              creditSource: 'Action Center Internal Tasks Approval',
              creditsAdded: isDeduct ? 0 : creditQty,
              creditsConsumed: isDeduct ? creditQty : 0,
              previousBalance: prevBal,
              updatedBalance: updatedBal,
              status: 'COMPLETED',
              description: `Internal Task ${task.task_number} approved: ${approvalRemarks}`,
              idempotencyKey: `task-approval-${task.id}`,
              queryClient: client,
            });
          }
          updatedBuyerInfo = { buyerId: targetBuyerId, prevBal, updatedBal };
        }
      } else if (accountType === 'SELLER' || accountType === 'VENDOR') {
        const dbVendorRes = await client.query(
          'SELECT id, raw FROM vendors WHERE id = $1 FOR UPDATE',
          [accountId]
        );
        const vRow = requireCreditAccount(dbVendorRes?.rows?.[0], task, accountId);
        const vRaw = typeof vRow.raw === 'string' ? JSON.parse(vRow.raw || '{}') : (vRow.raw || {});
        const targetVendorId = vRow.id;
        const { VENDOR_PLAN_RFQ_QUOTA } = require('../config/constants');
        const creditInfo = storeService.getVendorRfqCredits(targetVendorId, vRaw);
        const ledgerRes = await client.query(
          'SELECT COUNT(*) AS ledger_count, COALESCE(SUM(amount), 0) AS ledger_balance FROM vendor_credit_transactions WHERE vendor_id = $1',
          [targetVendorId]
        ).catch(() => null);
        const ledgerRow = ledgerRes?.rows?.[0];
        const prevBal = isNonCreditAdjustment
          ? (Number(ledgerRow?.ledger_count) > 0
              ? Math.max(0, Number(ledgerRow.ledger_balance) || 0)
              : (creditInfo.freeCreditsRemaining ?? (Number(vRaw.freeQuotationCredits ?? vRaw.freeRfqDownloadCredits ?? vRaw.credits ?? 0) || 0)))
          : (Number(ledgerRow?.ledger_count) > 0
              ? Math.max(0, Number(ledgerRow.ledger_balance) || 0)
              : (creditInfo.freeCreditsRemaining ?? requireRecordedBalance(vRaw.freeQuotationCredits ?? vRaw.freeRfqDownloadCredits ?? vRaw.credits, task, accountId)));

        if (isTrial) {
          const nextVendorRaw = {
            ...vRaw,
            isTrialActive: true,
            trialPeriodDays: trialDays,
            trialTier,
            trialStartDate,
            trialEndDate,
          };
          await client.query(
            'UPDATE vendors SET raw = $1::jsonb, updated_at = now() WHERE id = $2',
            [JSON.stringify(nextVendorRaw), targetVendorId]
          );
          if (domainQueries.recordCreditTransactionInDB) {
            const txId = `vtx-trial-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
            await domainQueries.recordCreditTransactionInDB({
              id: txId,
              vendorId: targetVendorId,
              rfqId: null,
              transactionType: 'TRIAL_GRANTED',
              amount: 0,
              balanceAfter: prevBal,
              idempotencyKey: `task-approval-${task.id}`,
              queryClient: client,
            });
          }
          updatedVendorInfo = { vendorId: targetVendorId, prevBal, updatedBal: prevBal };
        } else if (isDiscount) {
          const nextVendorRaw = {
            ...vRaw,
            discountPercentage: discountPct,
            subscriptionDiscount: discountLabel,
            discountMode,
          };
          await client.query(
            'UPDATE vendors SET raw = $1::jsonb, updated_at = now() WHERE id = $2',
            [JSON.stringify(nextVendorRaw), targetVendorId]
          );
          if (domainQueries.recordCreditTransactionInDB) {
            const txId = `vtx-disc-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
            await domainQueries.recordCreditTransactionInDB({
              id: txId,
              vendorId: targetVendorId,
              rfqId: null,
              transactionType: 'DISCOUNT_APPROVED',
              amount: 0,
              balanceAfter: prevBal,
              idempotencyKey: `task-approval-${task.id}`,
              queryClient: client,
            });
          }
          updatedVendorInfo = { vendorId: targetVendorId, prevBal, updatedBal: prevBal };
        } else if (isOfflinePayment) {
          const nextVendorRaw = {
            ...vRaw,
            offlinePaymentStatus: 'VERIFIED',
            lastPaymentStatus: 'VERIFIED',
            ...(canonicalModeInfo ? {
              mode: canonicalModeInfo.mode,
              subscriptionMode: canonicalModeInfo.subscriptionMode,
            } : {}),
          };
          let nextDownloadsUsed = vRaw.rfqDownloadsUsed;
          let nextBonusCredits = vRaw.bonusRfqCredits;
          if (sellerPlan) {
            nextVendorRaw.subscriptionPlan = sellerPlan;
            if (VENDOR_PLAN_RFQ_QUOTA[sellerPlan] !== undefined) {
              const prevPlan = String(vRaw.subscriptionPlan || '').toLowerCase();
              const prevQuota = VENDOR_PLAN_RFQ_QUOTA[prevPlan];
              const prevBonus = Math.max(0, Number(vRaw.bonusRfqCredits) || 0);
              const prevUsed = Math.max(0, Number(vRaw.rfqDownloadsUsed) || 0);
              if (prevPlan === 'connect' && sellerPlan === 'select') {
                nextDownloadsUsed = Math.min(prevUsed, VENDOR_PLAN_RFQ_QUOTA.connect + prevBonus);
                nextBonusCredits = prevBonus;
              } else {
                const carryover = prevQuota !== undefined ? Math.max(0, prevQuota + prevBonus - prevUsed) : 0;
                nextDownloadsUsed = 0;
                nextBonusCredits = carryover;
              }
              nextVendorRaw.rfqDownloadsUsed = nextDownloadsUsed;
              nextVendorRaw.bonusRfqCredits = nextBonusCredits;
            }
          }
          const primaryVendorMode = canonicalModeInfo?.mode || sellerPlan || null;
          const primaryVendorSubMode = canonicalModeInfo?.subscriptionMode || sellerPlan || null;
          await client.query(
            'UPDATE vendors SET raw = $1::jsonb, mode = COALESCE($3, mode), subscription_mode = COALESCE($4, subscription_mode), updated_at = now() WHERE id = $2',
            [JSON.stringify(nextVendorRaw), targetVendorId, primaryVendorMode, primaryVendorSubMode]
          );
          if (canonicalModeInfo) {
            await applySubscriptionModeToAllAccounts({
              client,
              canonicalModeInfo,
              accountType,
              accountId: targetVendorId,
              extraAccountIds: accountId && accountId !== targetVendorId ? [accountId] : [],
              primaryRaw: vRaw,
            });
          }
          if (domainQueries.recordCreditTransactionInDB) {
            const txId = `vtx-offline-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
            await domainQueries.recordCreditTransactionInDB({
              id: txId,
              vendorId: targetVendorId,
              rfqId: null,
              transactionType: 'OFFLINE_PAYMENT_VERIFIED',
              amount: 0,
              balanceAfter: prevBal,
              idempotencyKey: `task-approval-${task.id}`,
              queryClient: client,
            });
          }
          updatedVendorInfo = {
            vendorId: targetVendorId,
            prevBal,
            updatedBal: prevBal,
            ...(sellerPlan ? { subscriptionPlan: sellerPlan } : {}),
            ...(canonicalModeInfo ? { mode: canonicalModeInfo.mode, subscriptionMode: canonicalModeInfo.subscriptionMode } : {}),
            ...(nextDownloadsUsed !== undefined ? { rfqDownloadsUsed: nextDownloadsUsed } : {}),
            ...(nextBonusCredits !== undefined ? { bonusRfqCredits: nextBonusCredits } : {}),
          };
        } else {
          const updatedBal = isDeduct ? Math.max(0, prevBal - creditQty) : prevBal + creditQty;

          let newDownloadsUsed = vRaw.rfqDownloadsUsed;
          const planQuota = VENDOR_PLAN_RFQ_QUOTA[vRaw.subscriptionPlan];
          if (planQuota !== undefined) {
            if (isDeduct) {
              newDownloadsUsed = (Number(vRaw.rfqDownloadsUsed) || 0) + creditQty;
            } else {
              newDownloadsUsed = Math.max(0, (Number(vRaw.rfqDownloadsUsed) || 0) - creditQty);
            }
          }

          const vSql = `
            UPDATE vendors SET 
              raw = jsonb_set(
                jsonb_set(
                  jsonb_set(
                    jsonb_set(raw, '{freeQuotationCredits}', to_jsonb($1::numeric)), 
                    '{freeRfqDownloadCredits}', to_jsonb($1::numeric)
                  ), 
                  '{credits}', to_jsonb($1::numeric)
                ),
                '{rfqDownloadsUsed}', to_jsonb($3::numeric)
              ), 
              updated_at = now() 
            WHERE id = $2
          `;
          await client.query(vSql, [updatedBal, targetVendorId, newDownloadsUsed ?? 0]);

          if (domainQueries.recordCreditTransactionInDB) {
            const txId = `vtx-${isDeduct ? 'ded' : 'add'}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
            await domainQueries.recordCreditTransactionInDB({
              id: txId,
              vendorId: targetVendorId,
              rfqId: null,
              transactionType: isDeduct ? 'CREDIT_DEDUCTION' : 'CREDIT_GRANT',
              amount: isDeduct ? -creditQty : creditQty,
              balanceAfter: updatedBal,
              idempotencyKey: `task-approval-${task.id}`,
              queryClient: client,
            });
          }
          updatedVendorInfo = { vendorId: targetVendorId, prevBal, updatedBal, rfqDownloadsUsed: newDownloadsUsed };
        }
      }

      // Update task status and approval details in database
      const approvalBalMeta = updatedBuyerInfo
        ? { approval_previous_balance: updatedBuyerInfo.prevBal, approval_updated_balance: updatedBuyerInfo.updatedBal }
        : (updatedVendorInfo
          ? { approval_previous_balance: updatedVendorInfo.prevBal, approval_updated_balance: updatedVendorInfo.updatedBal }
          : {});
      const updateSql = `
        UPDATE internal_tasks SET
          status = 'Closed',
          approval_status = 'APPROVED',
          approver_id = $1,
          approver_name = $2,
          approved_at = CURRENT_TIMESTAMP,
          approval_remarks = $3,
          completed_at = CURRENT_TIMESTAMP,
          completed_by_user_id = $1,
          completed_by_name = $2,
          completion_remarks = $3,
          raw = COALESCE(raw, '{}'::jsonb) || $5::jsonb,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $4
      `;
      await client.query(updateSql, [actorId, actorName, approvalRemarks, task.id, JSON.stringify(approvalBalMeta)]);

      try {
        await client.query(linkedApprovalDecisionStatement('Approved').pg, [actorName, approvalRemarks, task.id]);
        await client.query(
          `UPDATE management_approvals SET
            status = 'Approved',
            approver_name = $1,
            approver_remarks = $2,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $3 AND status = 'Pending'`,
          [actorName, approvalRemarks, task.id]
        ).catch(() => { });
      } catch (syncErr) {
        logger.warn('Internal task approved but approvals sync failed', { error: syncErr.message, taskId: task.id }, 'INTERNAL_TASK_APPROVAL');
      }

      // Log approval activity record in database
      const actId = `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
      const actSql = `
        INSERT INTO internal_task_activities (
          id, task_id, action_type, actor_id, actor_name, from_value, to_value, comment
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `;
      await client.query(
        actSql,
        [
          actId,
          task.id,
          'APPROVED',
          actorId,
          actorName,
          task.status,
          'Completed',
          `Credit request approved by ${actorName}. Remarks: ${approvalRemarks}`,
        ]
      );

      // Commit transaction
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    }
  } finally {
    if (client && typeof client.release === 'function') {
      client.release();
    }
  }

  // Synchronize in-memory caches ONLY after database transaction has successfully committed
  if (updatedBuyerInfo && storeService.updateBuyerAccount && !isNonCreditAdjustment) {
    storeService.updateBuyerAccount(updatedBuyerInfo.buyerId, {
      creditBalance: updatedBuyerInfo.updatedBal,
      available_credits: updatedBuyerInfo.updatedBal,
    }, { persist: false });
    if (accountId && accountId !== updatedBuyerInfo.buyerId) {
      storeService.updateBuyerAccount(accountId, {
        creditBalance: updatedBuyerInfo.updatedBal,
        available_credits: updatedBuyerInfo.updatedBal,
      }, { persist: false });
    }
  }
  pool.queryCache?.invalidate('buyer_accounts');
  pool.queryCache?.invalidate('buyer_credits');
  pool.queryCache?.invalidate('user');
  if ((accountType === 'BUYER' || accountType === 'BUYER_ACCOUNT') && storeService.updateBuyerAccount) {
    if (task.task_type === 'Discounts' || task.task_type === 'Discount' || task.raw?.request_type === 'Discounts' || task.raw?.request_type === 'Discount') {
      const discountPct = Number(task.raw?.discount_percentage || task.credit_quantity || 0);
      storeService.updateBuyerAccount(accountId, {
        discountPercentage: discountPct,
        subscriptionDiscount: `${discountPct}%`,
      }, { persist: false });
    } else if (task.task_type === 'Trial Periods' || task.task_type === 'Trial Period' || task.raw?.request_type === 'Trial Periods' || task.raw?.request_type === 'Trial Period') {
      const days = Number(task.raw?.duration_days || task.raw?.trial_days || task.credit_quantity || 30);
      const startDate = task.raw?.start_date || new Date().toISOString();
      const endDate = task.raw?.end_date || new Date(new Date(startDate).getTime() + days * 24 * 60 * 60 * 1000).toISOString();
      storeService.updateBuyerAccount(accountId, {
        trialActive: true,
        trialDays: days,
        trialStartDate: startDate,
        trialEndDate: endDate,
        subscriptionTier: 'Free_trial',
        trialPeriodDays: days,
      }, { persist: false });
      if (updatedBuyerInfo?.buyerId && updatedBuyerInfo.buyerId !== accountId) {
        storeService.updateBuyerAccount(updatedBuyerInfo.buyerId, {
          trialActive: true,
          trialDays: days,
          trialStartDate: startDate,
          trialEndDate: endDate,
          subscriptionTier: 'Free_trial',
          trialPeriodDays: days,
        }, { persist: false });
      }
    } else if (isOfflinePayment) {
      const buyerOfflinePatch = {
        offlinePaymentStatus: 'VERIFIED',
        lastPaymentStatus: 'VERIFIED',
        ...(buyerPlanInfo ? {
          sourcingMode: buyerPlanInfo.sourcingMode,
          subscriptionPlan: buyerPlanInfo.subscriptionPlan,
          mode: canonicalModeInfo?.mode || buyerPlanInfo.sourcingMode,
          subscriptionMode: canonicalModeInfo?.subscriptionMode || buyerPlanInfo.sourcingMode,
        } : {}),
      };
      storeService.updateBuyerAccount(accountId, buyerOfflinePatch, { persist: false });
      if (updatedBuyerInfo?.buyerId && updatedBuyerInfo.buyerId !== accountId) {
        storeService.updateBuyerAccount(updatedBuyerInfo.buyerId, buyerOfflinePatch, { persist: false });
      }
    }
  }

  if (updatedVendorInfo && storeService.updateVendor && !isNonCreditAdjustment) {
    storeService.updateVendor(updatedVendorInfo.vendorId, {
      freeQuotationCredits: updatedVendorInfo.updatedBal,
      freeRfqDownloadCredits: updatedVendorInfo.updatedBal,
      credits: updatedVendorInfo.updatedBal,
      ...(updatedVendorInfo.rfqDownloadsUsed !== undefined ? { rfqDownloadsUsed: updatedVendorInfo.rfqDownloadsUsed } : {}),
    }, { persist: false });
  }
  pool.queryCache?.invalidate('vendors');
  pool.queryCache?.invalidate('vendor_credits');
  if ((accountType === 'SELLER' || accountType === 'VENDOR') && storeService.updateVendor) {
    if (task.task_type === 'Discounts' || task.task_type === 'Discount' || task.raw?.request_type === 'Discounts' || task.raw?.request_type === 'Discount') {
      const discountPct = Number(task.raw?.discount_percentage || task.credit_quantity || 0);
      storeService.updateVendor(accountId, {
        discountPercentage: discountPct,
        subscriptionDiscount: `${discountPct}%`,
        discountMode: task.raw?.selected_mode || task.raw?.seller_source_mode,
      }, { persist: false });
    } else if (task.task_type === 'Trial Periods' || task.task_type === 'Trial Period' || task.raw?.request_type === 'Trial Periods' || task.raw?.request_type === 'Trial Period') {
      const days = Number(task.raw?.duration_days || task.credit_quantity || 30);
      storeService.updateVendor(accountId, {
        trialPeriodDays: days,
        trialTier: task.raw?.selected_mode || task.raw?.seller_source_mode || 'Connect Model',
        isTrialActive: true,
        trialStartDate: task.raw?.start_date,
        trialEndDate: task.raw?.end_date,
      }, { persist: false });
    } else if (isOfflinePayment) {
      storeService.updateVendor(accountId, {
        offlinePaymentStatus: 'VERIFIED',
        lastPaymentStatus: 'VERIFIED',
        ...(sellerPlan ? {
          subscriptionPlan: sellerPlan,
          mode: canonicalModeInfo?.mode || sellerPlan,
          subscriptionMode: canonicalModeInfo?.subscriptionMode || sellerPlan,
        } : {}),
        ...(updatedVendorInfo?.rfqDownloadsUsed !== undefined ? { rfqDownloadsUsed: updatedVendorInfo.rfqDownloadsUsed } : {}),
        ...(updatedVendorInfo?.bonusRfqCredits !== undefined ? { bonusRfqCredits: updatedVendorInfo.bonusRfqCredits } : {}),
      }, { persist: false });
    }
  }

  return getInternalTaskById(task.id);
}

/**
 * Reject a Credit Add/Delete task. Does not modify credit balances.
 */
async function rejectCreditTask(id, actor = {}, remarks = '') {
  assertStorage('reject-credit-task');
  const resolvedActor = resolveActor(actor);
  const task = await getInternalTaskById(id);
  if (!task) return null;

  const actorId = resolvedActor.uuid;
  const actorName = resolvedActor.name;
  const rejectionRemarks = remarks ? String(remarks).trim() : 'Credit request rejected.';

  const updateSql = `
    UPDATE internal_tasks SET
      status = 'Closed',
      approval_status = 'REJECTED',
      approver_id = $1,
      approver_name = $2,
      approved_at = CURRENT_TIMESTAMP,
      approval_remarks = $3,
      completed_at = CURRENT_TIMESTAMP,
      completed_by_user_id = $1,
      completed_by_name = $2,
      completion_remarks = $3,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = $4
  `;
  await pool.query(updateSql, [actorId, actorName, rejectionRemarks, task.id], { d1: true, d1Text: updateSql });

  const actId = `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  const actSql = `
    INSERT INTO internal_task_activities (
      id, task_id, action_type, actor_id, actor_name, from_value, to_value, comment
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  `;
  await pool.query(
    actSql,
    [
      actId,
      task.id,
      'REJECTED',
      actorId,
      actorName,
      task.status,
      'Closed',
      `Credit request rejected by ${actorName}. Remarks: ${rejectionRemarks}`,
    ],
    { d1: true, d1Text: actSql }
  );

  const updateApproval = linkedApprovalDecisionStatement('Rejected');
  try {
    await pool.query(updateApproval.pg, [actorName, rejectionRemarks, task.id], { d1: true, d1Text: updateApproval.d1 });
    await pool.query(
      `UPDATE management_approvals SET
        status = 'Rejected',
        approver_name = $1,
        approver_remarks = $2,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $3 AND status = 'Pending'`,
      [actorName, rejectionRemarks, task.id],
      { d1: true }
    ).catch(() => { });
  } catch (syncErr) {
    logger.warn('Internal task rejected but approvals sync failed', { error: syncErr.message, taskId: task.id }, 'INTERNAL_TASK_APPROVAL');
  }

  return getInternalTaskById(task.id);
}

/**
 * Add a comment or progress remark to a task's activity log.
 */
async function addTaskActivity(taskId, { comment = '', actionType = 'COMMENT' } = {}, actor = {}) {
  assertStorage('add-task-activity');
  const resolvedActor = resolveActor(actor);
  const task = await getInternalTaskById(taskId);
  if (!task) return null;

  const actId = `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  const actorId = resolvedActor.uuid;
  const actorName = resolvedActor.name;
  const actSql = `
    INSERT INTO internal_task_activities (
      id, task_id, action_type, actor_id, actor_name, comment
    ) VALUES ($1, $2, $3, $4, $5, $6)
  `;
  await pool.query(
    actSql,
    [actId, task.id, actionType || 'COMMENT', actorId, actorName, comment],
    { d1: true, d1Text: actSql }
  );

  return {
    id: actId,
    task_id: task.id,
    action_type: actionType || 'COMMENT',
    actor_id: actorId,
    actor_name: actorName,
    comment,
    created_at: new Date().toISOString(),
  };
}

/**
 * Fetch overdue and upcoming deadline tasks.
 */
async function getOverdueAndUpcomingTasks() {
  assertStorage('get-overdue-internal-tasks');
  const deadlineCutoff = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const sql = `
    SELECT * FROM internal_tasks
    WHERE status NOT IN ('Completed', 'Closed', 'closed', 'Rejected', 'Cancelled')
      AND due_date IS NOT NULL
      AND due_date <= $1
    ORDER BY due_date ASC
    LIMIT 100
  `;
  const res = await pool.query(sql, [deadlineCutoff], { d1: true, d1Text: sql });
  return (res.rows || []).map(hydrateTaskRow);
}

/**
 * Delete task by ID.
 */
async function deleteInternalTask(id) {
  assertStorage('delete-internal-task');
  const sql = 'DELETE FROM internal_tasks WHERE id = $1';
  await pool.query(sql, [id], { d1: true, d1Text: sql });
  return true;
}

/**
 * Search real related entities by entity type.
 */
async function searchRelatedEntities(entityType, query = '') {
  assertStorage('search-related-entities');
  const type = (entityType || '').toUpperCase();
  const q = `%${escapeLikeWildcards((query || '').trim())}%`;

  if (type === 'RFQ') {
    const sql = `
      SELECT id, rfq_number, category, raw
      FROM rfqs
      WHERE rfq_number LIKE $1 OR category LIKE $1
      ORDER BY created_at DESC
      LIMIT 25
    `;
    const res = await pool.query(sql, [q], { d1: true, d1Text: sql });
    return (res.rows || []).map((r) => {
      const raw = parseJsonSafe(r.raw, {});
      return {
        id: r.id,
        label: `${r.rfq_number || r.id} — ${r.category || raw.title || 'RFQ'}`,
        secondary: raw.buyerOrganization || raw.buyerEmail || '',
        entityType: 'RFQ',
      };
    });
  }

  if (type === 'BUYER' || type === 'CLIENT') {
    const sql = `
      SELECT uuid, organization_name, email, city, state
      FROM organization
      WHERE organization_name LIKE $1 OR email LIKE $1
      ORDER BY created_ts DESC
      LIMIT 25
    `;
    const res = await pool.query(sql, [q], { d1: true, d1Text: sql });
    return (res.rows || []).map((r) => ({
      id: r.uuid,
      label: r.organization_name || 'Buyer Org',
      secondary: [r.email, r.city, r.state].filter(Boolean).join(', '),
      entityType: 'BUYER',
    }));
  }

  if (type === 'VENDOR' || type === 'SELLER') {
    const sql = `
      SELECT id, email, major_category, raw
      FROM vendors
      WHERE email LIKE $1 OR major_category LIKE $1
      ORDER BY created_at DESC
      LIMIT 25
    `;
    const res = await pool.query(sql, [q], { d1: true, d1Text: sql });
    return (res.rows || []).map((r) => {
      const raw = parseJsonSafe(r.raw, {});
      return {
        id: r.id,
        label: raw.name || raw.companyName || r.email || r.id,
        secondary: [r.email, r.major_category].filter(Boolean).join(' • '),
        entityType: 'VENDOR',
      };
    });
  }

  if (type === 'CATEGORY') {
    const sql = `
      SELECT uuid, division, category
      FROM category_division
      WHERE division LIKE $1 OR category LIKE $1
      LIMIT 25
    `;
    const res = await pool.query(sql, [q], { d1: true, d1Text: sql });
    return (res.rows || []).map((r) => ({
      id: r.uuid,
      label: `${r.division} > ${r.category}`,
      secondary: 'Procurement Category',
      entityType: 'CATEGORY',
    }));
  }

  if (type === 'USER') {
    const sql = `
      SELECT uuid, full_name, username, email
      FROM "user"
      WHERE full_name LIKE $1 OR username LIKE $1 OR email LIKE $1
      LIMIT 25
    `;
    const res = await pool.query(sql, [q], { d1: true, d1Text: sql });
    return (res.rows || []).map((r) => ({
      id: r.uuid,
      label: r.full_name || r.username || 'User',
      secondary: r.username || r.email || '',
      entityType: 'USER',
    }));
  }

  if (type === 'CREDIT' || type === 'PAYMENT') {
    const sql = `
      SELECT id, vendor_id, amount, transaction_type, created_at
      FROM vendor_credit_transactions
      ORDER BY created_at DESC
      LIMIT 20
    `;
    const res = await pool.query(sql, [], { d1: true, d1Text: sql });
    return (res.rows || []).map((r) => ({
      id: r.id,
      label: `Transaction ${r.id} (${r.amount} Credits - ${r.transaction_type})`,
      secondary: `Vendor ID: ${r.vendor_id}`,
      entityType: type,
    }));
  }

  return [];
}

/**
 * Fetch available internal team members and assignees.
 */
/**
 * Every internal task with its hydrated fields. The scorecard uses this to see the
 * complete set of tasks rather than one page.
 */
async function listAllInternalTasks() {
  assertStorage('list-all-internal-tasks');
  let rows;
  try {
    const sql = `
      SELECT t.*, tt.name as task_type_name, tt.code as task_type_code
      FROM internal_tasks t
      LEFT JOIN internal_task_types tt ON t.task_type_id = tt.id
      ORDER BY t.created_at DESC
    `;
    const result = await pool.query(sql, [], { d1: true, d1Text: sql });
    rows = result?.rows || [];
  } catch (error) {
    throw storageUnavailableError('list-all-internal-tasks', error);
  }
  return rows.map(hydrateTaskRow);
}

/**
 * Internal staff who can be assigned tasks. Staff come from the identity tables
 * (users whose role maps to a category manager or admin role) and from the assignee
 * names already recorded on tasks. Nothing is returned from a fixed list.
 */
async function getInternalAssignees() {
  assertStorage('list-internal-assignees');
  let staffRows;
  let taskRows;
  try {
    const placeholders = INTERNAL_STAFF_ROLE_KEYS.map((_, index) => `$${index + 1}`).join(', ');
    // The staff role ids are found first (the role table is a handful of rows), then their users
    // through the role_uuid index. Filtering on the joined role row instead let SQLite, which has
    // no ANALYZE statistics on D1, scan every user: 225,740 rows read per call on the test
    // environment (2026-12-05), where vendor and buyer logins are users too.
    const staffSql = `SELECT u.uuid AS id,
        COALESCE(u.full_name, u.first_name, u.username) AS name,
        COALESCE(u.email, u.username) AS email,
        r.role_name AS "roleName"
      FROM "user" u
      INNER JOIN role r ON r.uuid = u.role_uuid
      WHERE u.role_uuid IN (
        SELECT uuid FROM role WHERE LOWER(REPLACE(COALESCE(role_name, ''), ' ', '')) IN (${placeholders})
      )`;
    const staffResult = await pool.query(staffSql, [...INTERNAL_STAFF_ROLE_KEYS], {
      d1: true,
      d1Text: staffSql,
      useCache: true,
      tag: 'user',
      ttlMs: 60000,
    });
    staffRows = staffResult?.rows || [];

    const taskSql = "SELECT DISTINCT assigned_to_user_id, assigned_to_name FROM internal_tasks WHERE assigned_to_name IS NOT NULL AND assigned_to_name != '' AND assigned_to_name != 'Unassigned'";
    const taskResult = await pool.query(taskSql, [], {
      d1: true,
      d1Text: taskSql,
      useCache: true,
      tag: 'internal_tasks',
      ttlMs: 60000,
    });
    taskRows = taskResult?.rows || [];
  } catch (error) {
    throw storageUnavailableError('list-internal-assignees', error);
  }

  const assignees = new Map();
  staffRows.forEach((row) => {
    if (!row.name) return;
    assignees.set(String(row.name).toLowerCase(), {
      id: row.id,
      name: row.name,
      role: row.roleName || null,
      email: row.email || null,
      project: null,
    });
  });
  taskRows.forEach((row) => {
    if (!row.assigned_to_name) return;
    const key = String(row.assigned_to_name).toLowerCase();
    if (assignees.has(key)) return;
    assignees.set(key, {
      id: row.assigned_to_user_id || null,
      name: row.assigned_to_name,
      role: null,
      email: null,
      project: null,
    });
  });
  return Array.from(assignees.values());
}

/**
 * Automatically transitions all internal tasks linked to an approval request
 * (including credit tasks, communication/email tasks, and tasks referencing the request)
 * to 'Closed' with completedAt and completion details on Approve or Reject.
 */
async function syncLinkedTasksForApproval(approvalRecord = {}, action = 'Approved', actor = {}, remarks = '') {
  if (!pool.hasStorage()) return [];

  const normalizedAction = String(action || '').toUpperCase().includes('APPROV') ? 'Approved' : 'Rejected';
  const approvalStatus = normalizedAction === 'Approved' ? 'APPROVED' : 'REJECTED';
  const actorId = actor.uuid || actor.id || null;
  const actorName = actor.fullName || actor.name || actor.email || 'Management Approver';
  const normalizedRemarks = remarks ? String(remarks).trim() : (normalizedAction === 'Approved' ? 'Approval request approved.' : 'Approval request rejected.');

  const approvalId = approvalRecord.id || null;
  const requestNumber = approvalRecord.request_number || null;
  const internalTaskId = approvalRecord.internal_task_id || approvalRecord.raw?.internal_task_id || null;

  try {
    const conditions = [];
    const params = [];
    let pIdx = 1;

    if (internalTaskId) {
      conditions.push(`id = $${pIdx++}`);
      params.push(internalTaskId);
      conditions.push(`raw->>'internal_task_id' = $${pIdx++}`);
      params.push(internalTaskId);
    }
    if (approvalId) {
      conditions.push(`raw->>'approval_id' = $${pIdx++}`);
      params.push(approvalId);
      conditions.push(`raw->>'approvalId' = $${pIdx++}`);
      params.push(approvalId);
      conditions.push(`raw->>'approval_request_id' = $${pIdx++}`);
      params.push(approvalId);
      conditions.push(`raw->>'approvalRequestId' = $${pIdx++}`);
      params.push(approvalId);
      conditions.push(`(lower(related_entity_type) = 'approval' AND related_entity_id = $${pIdx++})`);
      params.push(approvalId);
    }
    if (requestNumber) {
      conditions.push(`raw->>'approval_request_number' = $${pIdx++}`);
      params.push(requestNumber);
      conditions.push(`raw->>'approvalRequestNumber' = $${pIdx++}`);
      params.push(requestNumber);
      conditions.push(`raw->>'request_number' = $${pIdx++}`);
      params.push(requestNumber);
      conditions.push(`related_entity_id = $${pIdx++}`);
      params.push(requestNumber);
      conditions.push(`related_entity_label = $${pIdx++}`);
      params.push(requestNumber);
      conditions.push(`title LIKE $${pIdx++}`);
      params.push(`%${requestNumber}%`);
    }

    if (conditions.length === 0) return [];

    const d1Conditions = [];
    const d1Params = [];
    let dIdx = 1;
    if (internalTaskId) {
      d1Conditions.push(`id = $${dIdx++}`);
      d1Params.push(internalTaskId);
      d1Conditions.push(`json_extract(raw, '$.internal_task_id') = $${dIdx++}`);
      d1Params.push(internalTaskId);
    }
    if (approvalId) {
      d1Conditions.push(`json_extract(raw, '$.approval_id') = $${dIdx++}`);
      d1Params.push(approvalId);
      d1Conditions.push(`json_extract(raw, '$.approvalId') = $${dIdx++}`);
      d1Params.push(approvalId);
      d1Conditions.push(`json_extract(raw, '$.approval_request_id') = $${dIdx++}`);
      d1Params.push(approvalId);
      d1Conditions.push(`json_extract(raw, '$.approvalRequestId') = $${dIdx++}`);
      d1Params.push(approvalId);
      d1Conditions.push(`(lower(related_entity_type) = 'approval' AND related_entity_id = $${dIdx++})`);
      d1Params.push(approvalId);
    }
    if (requestNumber) {
      d1Conditions.push(`json_extract(raw, '$.approval_request_number') = $${dIdx++}`);
      d1Params.push(requestNumber);
      d1Conditions.push(`json_extract(raw, '$.approvalRequestNumber') = $${dIdx++}`);
      d1Params.push(requestNumber);
      d1Conditions.push(`json_extract(raw, '$.request_number') = $${dIdx++}`);
      d1Params.push(requestNumber);
      d1Conditions.push(`related_entity_id = $${dIdx++}`);
      d1Params.push(requestNumber);
      d1Conditions.push(`related_entity_label = $${dIdx++}`);
      d1Params.push(requestNumber);
      d1Conditions.push(`title LIKE $${dIdx++}`);
      d1Params.push(`%${requestNumber}%`);
    }

    const selectSql = `SELECT * FROM internal_tasks WHERE ${conditions.join(' OR ')}`;
    const d1SelectSql = `SELECT * FROM internal_tasks WHERE ${d1Conditions.join(' OR ')}`;

    const findRes = await pool.query(selectSql, params, { d1: true, d1Text: d1SelectSql });
    const tasks = (findRes?.rows || []).map(hydrateTaskRow);

    const updatedTasks = [];
    for (const task of tasks) {
      const isCreditTask =
        task.task_category === 'CREDIT_MANAGEMENT' ||
        task.task_category === 'PAYMENT' ||
        task.task_type === 'Add Credits' ||
        task.task_type === 'Credit Deletion' ||
        task.task_type === 'Delete Credits' ||
        task.task_type === 'Offline Payments' ||
        task.task_type === 'Offline Payment' ||
        task.task_type === 'Trial Periods' ||
        task.task_type === 'Trial Period' ||
        task.task_type === 'Discounts' ||
        task.task_type === 'Discount';

      if (isCreditTask && (task.approval_status === 'PENDING' || task.status === 'Pending Approval' || task.status === 'Open' || task.status === 'New')) {
        if (normalizedAction === 'Approved') {
          const fn = module.exports?.approveCreditTask || approveCreditTask;
          const approved = await fn(task.id, actor, normalizedRemarks);
          if (approved) {
            updatedTasks.push(approved);
            continue;
          }
        } else {
          const fn = module.exports?.rejectCreditTask || rejectCreditTask;
          const rejected = await fn(task.id, actor, normalizedRemarks);
          if (rejected) {
            updatedTasks.push(rejected);
            continue;
          }
        }
      }

      const closeSql = `
        UPDATE internal_tasks SET
          status = 'Closed',
          approval_status = $1,
          approver_id = $2,
          approver_name = $3,
          approved_at = CURRENT_TIMESTAMP,
          approval_remarks = $4,
          completed_at = CURRENT_TIMESTAMP,
          completed_by_user_id = $2,
          completed_by_name = $3,
          completion_remarks = $4,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $5
        RETURNING *
      `;
      const updateRes = await pool.query(
        closeSql,
        [approvalStatus, actorId, actorName, normalizedRemarks, task.id],
        { d1: true, d1Text: closeSql }
      );

      const actId = `act_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
      const actSql = `
        INSERT INTO internal_task_activities (
          id, task_id, action_type, actor_id, actor_name, from_value, to_value, comment
        ) VALUES ($1, $2, $3, $4, $5, $6, 'Closed', $7)
      `;
      await pool.query(
        actSql,
        [
          actId,
          task.id,
          normalizedAction.toUpperCase(),
          actorId,
          actorName,
          task.status || 'Open',
          normalizedRemarks || `Task auto-closed on approval decision (${normalizedAction}).`,
        ],
        { d1: true, d1Text: actSql }
      ).catch(() => { });

      if (updateRes?.rows?.[0]) {
        updatedTasks.push(hydrateTaskRow(updateRes.rows[0]));
      }
    }

    try {
      pool.queryCache.invalidate('internal_tasks');
      pool.queryCache.invalidate('internal_task_activities');
      pool.queryCache.invalidate('approvals');
      pool.queryCache.invalidate('management_approvals');
    } catch {
      // ignore
    }

    return updatedTasks;
  } catch (error) {
    logger.error('Failed to sync linked internal tasks for approval', {
      error: error.message,
      approvalId,
      requestNumber,
      action: normalizedAction,
    }, 'INTERNAL_TASK_APPROVAL_SYNC');
    return [];
  }
}

let lastApprovalReconcileAt = 0;
const APPROVAL_RECONCILE_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * Reconciles any internal tasks that remain in an unclosed state despite their linked
 * approval request already being 'Approved' or 'Rejected'.
 * Throttled per isolate (5-minute cooldown outside tests) so GET /api/internal-tasks and
 * GET /api/internal-tasks/summary do not issue table-wide UPDATE statements on every read.
 */
async function reconcileStuckApprovalTasks({ force = false } = {}) {
  if (!pool.hasStorage()) return 0;
  const nowMs = Date.now();
  if (!force && process.env.NODE_ENV !== 'test' && nowMs - lastApprovalReconcileAt < APPROVAL_RECONCILE_COOLDOWN_MS) {
    return 0;
  }
  lastApprovalReconcileAt = nowMs;
  try {
    const pgReconcileSql = `
      UPDATE internal_tasks
      SET status = 'Closed',
          approval_status = CASE
            WHEN approval_status IN ('REJECTED', 'Rejected') THEN 'REJECTED'
            ELSE 'APPROVED'
          END,
          completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP),
          completed_by_name = COALESCE(completed_by_name, approver_name, 'Management Approver'),
          completion_remarks = COALESCE(completion_remarks, approval_remarks, 'Auto-closed following approval decision')
      WHERE status NOT IN ('Closed', 'Completed', 'closed')
        AND (
          approval_status IN ('APPROVED', 'REJECTED', 'Approved', 'Rejected')
          OR id IN (
            SELECT raw->>'internal_task_id' FROM approvals
            WHERE status IN ('Approved', 'Rejected') AND raw->>'internal_task_id' IS NOT NULL
          )
          OR EXISTS (
            SELECT 1 FROM approvals a
            WHERE a.status IN ('Approved', 'Rejected')
              AND (
                a.id = internal_tasks.related_entity_id
                OR a.request_number = internal_tasks.related_entity_id
                OR a.request_number = internal_tasks.related_entity_label
                OR internal_tasks.title LIKE '%' || a.request_number || '%'
              )
          )
          OR EXISTS (
            SELECT 1 FROM management_approvals ma
            WHERE ma.status IN ('Approved', 'Rejected')
              AND (
                ma.id = internal_tasks.related_entity_id
                OR ma.request_number = internal_tasks.related_entity_id
                OR ma.request_number = internal_tasks.related_entity_label
                OR internal_tasks.title LIKE '%' || ma.request_number || '%'
              )
          )
        )
    `;
    const d1ReconcileSql = `
      UPDATE internal_tasks
      SET status = 'Closed',
          approval_status = CASE
            WHEN approval_status IN ('REJECTED', 'Rejected') THEN 'REJECTED'
            ELSE 'APPROVED'
          END,
          completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP),
          completed_by_name = COALESCE(completed_by_name, approver_name, 'Management Approver'),
          completion_remarks = COALESCE(completion_remarks, approval_remarks, 'Auto-closed following approval decision')
      WHERE status NOT IN ('Closed', 'Completed', 'closed')
        AND (
          approval_status IN ('APPROVED', 'REJECTED', 'Approved', 'Rejected')
          OR id IN (
            SELECT json_extract(raw, '$.internal_task_id') FROM approvals
            WHERE status IN ('Approved', 'Rejected') AND json_extract(raw, '$.internal_task_id') IS NOT NULL
          )
          OR EXISTS (
            SELECT 1 FROM approvals a
            WHERE a.status IN ('Approved', 'Rejected')
              AND (
                a.id = internal_tasks.related_entity_id
                OR a.request_number = internal_tasks.related_entity_id
                OR a.request_number = internal_tasks.related_entity_label
                OR internal_tasks.title LIKE '%' || a.request_number || '%'
              )
          )
          OR EXISTS (
            SELECT 1 FROM management_approvals ma
            WHERE ma.status IN ('Approved', 'Rejected')
              AND (
                ma.id = internal_tasks.related_entity_id
                OR ma.request_number = internal_tasks.related_entity_id
                OR ma.request_number = internal_tasks.related_entity_label
                OR internal_tasks.title LIKE '%' || ma.request_number || '%'
              )
          )
        )
    `;
    const res = await pool.query(pgReconcileSql, [], { d1: true, d1Text: d1ReconcileSql });
    const count = res?.rowCount || res?.meta?.changes || 0;
    if (count > 0) {
      pool.queryCache.invalidate('internal_tasks');
      pool.queryCache.invalidate('internal_task_activities');
    }
    return count;
  } catch (err) {
    logger.warn('Reconciliation of stuck approval tasks failed or bypassed', { error: err.message }, 'INTERNAL_TASK_RECONCILE');
    return 0;
  }
}

/**
 * Automatically marks linked open internal tasks as Closed/Completed when
 * Send Proposal or Send Corporate Email communication is dispatched or recorded.
 */
async function autoCompleteTasksForScenario(entityType, entityId, scenarioId, actor = {}) {
  if (!pool.hasStorage()) return [];
  const normalizedScenario = String(scenarioId || '').toLowerCase().trim();
  const isAutoCompleteScenario = normalizedScenario === 'send_proposal' ||
    normalizedScenario === 'send_corporate_email' ||
    normalizedScenario.includes('proposal') ||
    normalizedScenario.includes('corporate_email') ||
    normalizedScenario.includes('corporate email');
  if (!isAutoCompleteScenario) return [];

  const scenarioLabel = normalizedScenario.includes('proposal') ? 'Commercial Proposal' : 'Corporate Email';
  const getFn = module.exports?.getInternalTaskById || getInternalTaskById;
  const updateFn = module.exports?.updateInternalTask || updateInternalTask;

  try {
    // If entityType is an internal task itself
    if (String(entityType || '').toLowerCase().includes('task') && entityId) {
      const task = await getFn(entityId);
      if (task && task.status !== 'Closed' && task.status !== 'Completed') {
        const updated = await updateFn(entityId, {
          status: 'Closed',
          notes: `Task automatically closed upon sending ${scenarioLabel}.`,
        }, actor);
        return updated ? [updated] : [];
      }
      return [];
    }

    // Otherwise find open tasks linked to this entity (buyer or seller/vendor)
    const normalizedType = String(entityType || '').toUpperCase().trim();
    const typeVariants = normalizedType === 'BUYER' ? ['BUYER'] : ['SELLER', 'VENDOR'];
    const d1TypePlaceholders = typeVariants.map((_, idx) => `$${idx + 1}`).join(', ');
    const d1EntityParam = `$${typeVariants.length + 1}`;
    const sql = `
      SELECT id, title, status FROM internal_tasks
      WHERE UPPER(related_entity_type) = ANY($1)
        AND (related_entity_id = $2 OR raw->>'related_entity_id' = $2)
        AND status NOT IN ('Closed', 'Completed', 'closed', 'completed')
      ORDER BY created_at DESC
      LIMIT 10
    `;
    const d1Sql = `
      SELECT id, title, status FROM internal_tasks
      WHERE UPPER(related_entity_type) IN (${d1TypePlaceholders})
        AND (related_entity_id = ${d1EntityParam} OR json_extract(raw, '$.related_entity_id') = ${d1EntityParam})
        AND status NOT IN ('Closed', 'Completed', 'closed', 'completed')
      ORDER BY created_at DESC
      LIMIT 10
    `;
    const res = await pool.query(sql, [typeVariants, String(entityId)], {
      d1: true,
      d1Text: d1Sql,
      d1Params: [...typeVariants, String(entityId)],
    });
    const tasks = res?.rows || [];
    const closed = [];
    for (const t of tasks) {
      const updated = await updateFn(t.id, {
        status: 'Closed',
        notes: `Task automatically closed upon sending ${scenarioLabel}.`,
      }, actor);
      if (updated) closed.push(updated);
    }
    return closed;
  } catch (err) {
    logger.warn('Failed to auto-complete tasks for scenario', { error: err.message, entityType, entityId, scenarioId }, 'INTERNAL_TASK_AUTO_COMPLETE');
    return [];
  }
}

  /**
   * Fetches Offline Payments submitted for a buyer or seller account across all approval states
   * (Pending, Approved/Paid, Rejected/Failed) using the indexed (related_entity_type, related_entity_id) path.
   */
  async function getOfflinePaymentTasksForAccount(accountType, candidateIds = []) {
    if (!pool.hasStorage()) return [];
    const ids = [...new Set((Array.isArray(candidateIds) ? candidateIds : [candidateIds]).filter(Boolean).map(String))];
    if (ids.length === 0) return [];

    const normalizedType = String(accountType || '').toUpperCase();
    const typeVariants = (normalizedType === 'SELLER' || normalizedType === 'VENDOR')
      ? ['SELLER', 'VENDOR']
      : ['BUYER', 'BUYER_ACCOUNT'];

    const boundedIds = ids.slice(0, 20);
    const d1TypePlaceholders = typeVariants.map((_, i) => `$${i + 1}`).join(', ');
    const d1IdOffset = typeVariants.length;
    const d1IdPlaceholders = boundedIds.map((_, i) => `$${d1IdOffset + i + 1}`).join(', ');

    const pgSql = `
      SELECT * FROM internal_tasks
      WHERE related_entity_type = ANY($1)
        AND related_entity_id = ANY($2)
        AND task_type IN ('Offline Payments', 'Offline Payment')
      ORDER BY created_at DESC
      LIMIT 100
    `;
    const d1Sql = `
      SELECT * FROM internal_tasks
      WHERE related_entity_type IN (${d1TypePlaceholders})
        AND related_entity_id IN (${d1IdPlaceholders})
        AND task_type IN ('Offline Payments', 'Offline Payment')
      ORDER BY created_at DESC
      LIMIT 100
    `;

    const res = await pool.query(pgSql, [typeVariants, boundedIds], {
      d1: true,
      d1Text: d1Sql,
      d1Params: [...typeVariants, ...boundedIds],
      useCache: true,
      tag: 'internal_tasks',
      ttlMs: 30000,
    });
    return (res?.rows || []).map(hydrateTaskRow);
  }

  /**
   * Maps a hydrated Offline Payments internal task into a unified buyer/vendor Payment History record.
   */
  function mapOfflinePaymentTaskToHistoryItem(task, { resolvePlan } = {}) {
    const raw = task?.raw && typeof task.raw === 'object' ? task.raw : {};
    const approvalStatus = String(task?.approval_status || '').toUpperCase();
    const taskStatus = String(task?.status || '').toUpperCase();

    let status = 'PENDING';
    if (approvalStatus === 'REJECTED' || taskStatus === 'REJECTED' || taskStatus === 'CANCELLED') {
      status = 'FAILED';
    } else if (approvalStatus === 'APPROVED' || taskStatus === 'COMPLETED' || (taskStatus === 'CLOSED' && approvalStatus !== 'PENDING')) {
      status = 'PAID';
    }

    const numericAmount = Number(raw.payment_amount ?? task?.credit_quantity ?? 0);
    const amount = Number.isFinite(numericAmount) && numericAmount > 0
      ? Math.round(numericAmount * 100) / 100
      : null;
    const canonicalMode = resolveCanonicalSubscriptionMode(task);
    const rawMode =
      raw.target_mode ||
      raw.buyer_source_mode ||
      raw.seller_source_mode ||
      raw.selected_mode ||
      canonicalMode?.mode ||
      null;
    const resolvedPlan = typeof resolvePlan === 'function' ? resolvePlan(rawMode) : null;
    const subscriptionPlan = resolvedPlan
      ? (typeof resolvedPlan === 'string' ? resolvedPlan : resolvedPlan.subscriptionPlan)
      : (rawMode || null);

    const txRef = raw.transaction_id || raw.payment_reference || null;
    const invoiceNo = txRef || task?.task_number || task?.id || 'OFFLINE';
    const paymentMethod = raw.payment_type || 'Offline Payment';
    const txDate = raw.payment_date || task?.created_at || task?.createdAt || null;

    return {
      id: task.id,
      paymentId: task.id,
      invoiceNo,
      invoiceNumber: invoiceNo,
      description: rawMode
        ? `Offline Payment (${rawMode})`
        : (task?.title || 'Offline Payment Verification'),
      subscriptionPlan,
      sourcingMode: rawMode,
      mode: canonicalMode?.mode || rawMode,
      subscriptionMode: canonicalMode?.subscriptionMode || raw.subscription_mode || null,
      amount,
      currency: 'INR',
      gateway: 'Offline Payment',
      paymentMethod,
      status,
      approvalStatus: approvalStatus || 'PENDING',
      gatewayRef: txRef || task?.task_number || task.id,
      date: txDate,
      transactionDate: txDate,
      receiptUrl: raw.proof_file_url || null,
      proofFileName: raw.proof_file_name || null,
      initiatedBy: raw.initiator_name || task?.created_by_name || null,
      approvedBy: task?.approver_name || raw.approver_name || null,
      remarks: task?.approval_remarks || task?.rejection_reason || task?.credit_reason || raw.reason || null,
    };
  }

  module.exports = {
  getInternalAssignees,
  listAllInternalTasks,
  getTaskTypes,
  createTaskType,
  getInternalTasks,
  getInternalTaskSummary,
  getInternalTaskById,
  createInternalTask,
  createInternalTaskWithApproval,
  updateInternalTask,
  deleteInternalTask,
  searchRelatedEntities,
  approveCreditTask,
  rejectCreditTask,
  applySubscriptionModeToAllAccounts,
  resolveD1SubscriptionPropagationTargets,
  buildD1SubscriptionPropagationStatements,
  addTaskActivity,
  getOverdueAndUpcomingTasks,
  hydrateTaskRow,
  parseJsonSafe,
  syncLinkedTasksForApproval,
  reconcileStuckApprovalTasks,
  autoCompleteTasksForScenario,
  getOfflinePaymentTasksForAccount,
  mapOfflinePaymentTaskToHistoryItem,
};
