// ==============================================================================
// INTERNAL TASK CONTROLLER
// ==============================================================================
// Exposes API handlers for Action Center internal tasks, dynamic entities, and export.
// ==============================================================================

const internalTaskQueries = require('../db/internalTaskQueries');
const registrationQueries = require('../db/registrationQueries');
const storeService = require('../services/storeService');
const { validatePayload, VALIDATION_SCHEMAS } = require('../config/validationSchemas');
const { logger } = require('../services/loggerService');
const actionCenterNotificationService = require('../services/actionCenterNotificationService');
const {
  AUTH_MESSAGES,
  CREDIT_APPROVER_ROLES,
  PERSISTENCE_MESSAGES,
  REGISTRATION_MESSAGES,
} = require('../config/constants');

/**
 * Maps task-layer failures to HTTP responses. An unavailable store is 503, a missing
 * session is 401, and invalid or unrecorded credit data is a 4xx with the reason.
 */
function sendTaskError(res, error, fallbackMessage) {
  if (error?.code === 'PERSISTENCE_UNAVAILABLE') {
    return res.status(503).json({ success: false, error: PERSISTENCE_MESSAGES.DATABASE_UNAVAILABLE, retryable: true });
  }
  if (error?.code === 'ACTOR_REQUIRED') {
    return res.status(401).json({ success: false, error: AUTH_MESSAGES.NO_SESSION_TOKEN });
  }
  if (['VALIDATION_FAILED', 'APPROVAL_FIELD_REQUIRED', 'IDEMPOTENCY_CONFLICT', 'CREDIT_BALANCE_NOT_RECORDED', 'CREDIT_ACCOUNT_NOT_FOUND'].includes(error?.code)) {
    return res.status(error.statusCode || 400).json({ success: false, error: error.message });
  }
  return res.status(500).json({ success: false, error: fallbackMessage });
}

/**
 * Returns the authenticated session user, or sends 401 and returns null.
 */
function requireSessionUser(req, res) {
  if (!req.user) {
    res.status(401).json({ success: false, error: AUTH_MESSAGES.NO_SESSION_TOKEN });
    return null;
  }
  return req.user;
}

/**
 * Approver mailbox for credit approval notices. Read only from configuration.
 */
function configuredApproverEmail() {
  return process.env.CREDIT_APPROVER_EMAIL || process.env.ADMIN_NOTIFICATION_EMAIL || null;
}

/**
 * List internal tasks with database-side filtering, searching, and pagination.
 */
async function getTasks(req, res) {
  try {
    if (internalTaskQueries.reconcileStuckApprovalTasks) {
      await internalTaskQueries.reconcileStuckApprovalTasks();
    }
    const {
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
    } = req.query;

    const result = await internalTaskQueries.getInternalTasks({
      search,
      status,
      priority,
      taskCategory,
      taskType,
      taskTypeId,
      relatedEntityType,
      assignedTo,
      createdBy,
      dueFrom,
      dueTo,
      limit: parseInt(limit, 10) || 50,
      offset: parseInt(offset, 10) || 0,
    });

    return res.status(200).json({
      success: true,
      tasks: result.rows,
      total: result.total,
      limit: parseInt(limit, 10) || 50,
      offset: parseInt(offset, 10) || 0,
    });
  } catch (error) {
    logger.error('Failed to get internal tasks', { error: error.message, stack: error.stack });
    return sendTaskError(res, error, 'Internal server error fetching tasks');
  }
}

/**
 * Get internal task summary metrics.
 */
async function getSummary(req, res) {
  try {
    if (internalTaskQueries.reconcileStuckApprovalTasks) {
      await internalTaskQueries.reconcileStuckApprovalTasks();
    }
    const { assignedTo = '', taskCategory } = req.query;
    const filter = {};
    if (assignedTo) filter.assignedTo = assignedTo;
    if (taskCategory) filter.taskCategory = taskCategory;
    const summary = await internalTaskQueries.getInternalTaskSummary(filter);
    return res.status(200).json({ success: true, summary });
  } catch (error) {
    logger.error('Failed to get internal tasks summary', { error: error.message });
    return sendTaskError(res, error, 'Failed to fetch task metrics');
  }
}

/**
 * Get internal team members and available task assignees.
 */
async function getAssignees(req, res) {
  try {
    const assignees = await internalTaskQueries.getInternalAssignees();
    return res.status(200).json({ success: true, assignees });
  } catch (error) {
    logger.error('Failed to get internal assignees', { error: error.message });
    return sendTaskError(res, error, 'Failed to fetch assignees');
  }
}

/**
 * Get all available dynamic task types.
 */
async function getTaskTypes(req, res) {
  try {
    const types = await internalTaskQueries.getTaskTypes();
    return res.status(200).json({ success: true, taskTypes: types });
  } catch (error) {
    logger.error('Failed to get task types', { error: error.message });
    return sendTaskError(res, error, 'Failed to load task types.');
  }
}

/**
 * Create a new dynamic task type.
 */
async function createTaskType(req, res) {
  try {
    const { name, code, defaultModule, description } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Task type name is required.' });
    }
    const created = await internalTaskQueries.createTaskType({
      name: name.trim(),
      code: code ? code.trim() : '',
      defaultModule: defaultModule || 'GENERAL',
      description: description || '',
    });
    return res.status(201).json({ success: true, taskType: created });
  } catch (error) {
    logger.error('Failed to create task type', { error: error.message });
    return sendTaskError(res, error, 'Failed to create task type.');
  }
}

/**
 * Get single task by ID.
 */
async function getTaskById(req, res) {
  try {
    const { id } = req.params;
    const task = await internalTaskQueries.getInternalTaskById(id);
    if (!task) {
      return res.status(404).json({ success: false, error: 'Internal task not found.' });
    }
    return res.status(200).json({ success: true, task });
  } catch (error) {
    logger.error('Failed to get task by id', { error: error.message });
    return sendTaskError(res, error, 'Failed to fetch task.');
  }
}

/**
 * Create a new internal task.
 */
async function createTask(req, res) {
  try {
    const { title } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, error: 'Task title is required.' });
    }

    const validation = validatePayload('createInternalTask', req.body);
    if (!validation.isValid) {
      const firstError = Object.values(validation.errors)[0] || 'Invalid task input.';
      return res.status(400).json({ success: false, error: firstError, errors: validation.errors });
    }

    const actor = requireSessionUser(req, res);
    if (!actor) return;
    const task = await internalTaskQueries.createInternalTask(req.body, actor);

    // Notify assigned employee if assigned
    if (task && task.assigned_to_name && task.assigned_to_name !== 'Unassigned') {
      try {
        const assignees = await internalTaskQueries.getInternalAssignees();
        const targetMember = (assignees ?? []).find(
          (m) => (m.id && m.id === task.assigned_to_user_id) || m.name.toLowerCase() === task.assigned_to_name.toLowerCase()
        );
        if (targetMember && targetMember.email) {
          await actionCenterNotificationService.dispatchActionCenterCommunication(
            {
              entityType: 'internal_task',
              entityId: task.id,
              channel: 'EMAIL',
              recipientEmail: targetMember.email,
              recipientName: targetMember.name,
              subject: `[Task Assigned] ${task.task_number}: ${task.title}`,
              message: `You have been assigned internal task ${task.task_number} (${task.title}). Priority: ${task.priority}. Due: ${task.due_date || 'No deadline'}.`,
            },
            actor
          );
        }
      } catch (err) {
        logger.warn('Failed to dispatch task assignment notification', { error: err.message }, 'INTERNAL_TASK_CONTROLLER');
      }
    }

    // Notify approver if Credit task in Pending Approval
    if (task && (task.task_category === 'CREDIT_MANAGEMENT' || task.status === 'Pending Approval')) {
      const approverEmail = configuredApproverEmail();
      if (!approverEmail) {
        logger.warn('Credit approval notice not sent: no approver mailbox is configured', { taskId: task.id }, 'INTERNAL_TASK_CONTROLLER');
      }
      try {
        if (approverEmail) await actionCenterNotificationService.dispatchActionCenterCommunication(
          {
            entityType: 'internal_task',
            entityId: task.id,
            channel: 'EMAIL',
            recipientEmail: approverEmail,
            recipientName: 'Administrator / Credit Approver',
            subject: `[Approval Required] Credit Request ${task.task_number}`,
            message: `A new credit allocation/deduction request (${task.task_number}) requires your approval. Target Account: ${task.credit_account_name || 'Not recorded'}. Quantity: ${task.credit_quantity ?? 'Not recorded'}. Reason: ${task.credit_reason || 'Not recorded'}.`,
          },
          actor
        );
      } catch (err) {
        logger.warn('Failed to dispatch credit approval notification', { error: err.message }, 'INTERNAL_TASK_CONTROLLER');
      }
    }

    return res.status(201).json({ success: true, task });
  } catch (error) {
    logger.error('Failed to create internal task', { error: error.message });
    return sendTaskError(res, error, error.message);
  }
}

/**
 * Update an existing internal task.
 */
async function updateTask(req, res) {
  try {
    const { id } = req.params;
    const actor = requireSessionUser(req, res);
    if (!actor) return;

    const validation = validatePayload('updateInternalTask', req.body);
    if (!validation.isValid) {
      const firstError = Object.values(validation.errors)[0] || 'Invalid update parameters.';
      return res.status(400).json({ success: false, error: firstError, errors: validation.errors });
    }

    // Communication tasks requirement:
    // Do not automatically mark communication tasks as completed unless the required action is successfully performed or completion is explicitly confirmed.
    const isComm =
      req.body.taskCategory === 'COMMUNICATION' ||
      req.body.taskCategory === 'CALL_TASK' ||
      req.body.taskCategory === 'EMAIL_TASK' ||
      req.body.taskCategory === 'SMS_TASK';
    const isCompleted =
      req.body.status === 'Completed' ||
      req.body.status === 'Closed' ||
      req.body.status === 'closed';
    const hasConfirmation = Boolean(
      req.body.completionConfirmed ||
      req.body.actionOutcome ||
      (req.body.activityComment && req.body.activityComment.trim().length > 3) ||
      (req.body.completionRemarks && req.body.completionRemarks.trim().length > 3)
    );
    if (isComm && isCompleted && !hasConfirmation) {
      return res.status(400).json({
        success: false,
        error: 'Communication tasks require explicit confirmation or resolution notes before being marked completed.',
      });
    }

    const updated = await internalTaskQueries.updateInternalTask(id, req.body, actor);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Task not found to update.' });
    }

    // Notify the requester only when the task records the requester's email address.
    const requesterEmail = updated?.raw?.created_by_email || null;
    if (updated && updated.created_by_user_id && requesterEmail) {
      try {
        await actionCenterNotificationService.dispatchActionCenterCommunication(
          {
            entityType: 'internal_task',
            entityId: updated.id,
            channel: 'EMAIL',
            recipientEmail: requesterEmail,
            recipientName: updated.created_by_name || requesterEmail,
            subject: `[Task Status Update] ${updated.task_number}: ${updated.status}`,
            message: `Task ${updated.task_number} ("${updated.title}") status updated to ${updated.status}.`,
          },
          actor
        );
      } catch (err) {
        logger.warn('Failed to dispatch task status update notification', { error: err.message }, 'INTERNAL_TASK_CONTROLLER');
      }
    }

    return res.status(200).json({ success: true, task: updated });
  } catch (error) {
    logger.error('Failed to update internal task', { error: error.message });
    return sendTaskError(res, error, error.message);
  }
}

/**
 * Approve a Credit Add/Delete task.
 */
async function approveCreditTask(req, res) {
  try {
    const { id } = req.params;

    // Enforce role-based authorization for credit approvals
    if (!req.user || !CREDIT_APPROVER_ROLES.includes(req.user.role)) {
      logger.warn('Unauthorized credit approval attempt', {
        userId: req.user?.sub,
        role: req.user?.role,
        taskId: id,
      }, 'INTERNAL_TASK_CONTROLLER');
      return res.status(403).json({
        success: false,
        error: 'Insufficient permissions. Only admins and category managers can approve credit tasks.',
      });
    }

    const actor = req.user;
    const { remarks = '' } = req.body;

    const task = await internalTaskQueries.getInternalTaskById(id);
    if (!task) {
      return res.status(404).json({ success: false, error: 'Task not found.' });
    }

    const updated = await internalTaskQueries.approveCreditTask(id, actor, remarks);
    if (!updated) {
      return res.status(500).json({ success: false, error: 'Failed to approve credit task.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Credit request approved and credit balance updated successfully.',
      task: updated,
    });
  } catch (error) {
    logger.error('Failed to approve credit task', { error: error.message });
    return sendTaskError(res, error, error.message);
  }
}

/**
 * Reject a Credit Add/Delete task.
 */
async function rejectCreditTask(req, res) {
  try {
    const { id } = req.params;

    // Enforce role-based authorization for credit rejections
    if (!req.user || !CREDIT_APPROVER_ROLES.includes(req.user.role)) {
      logger.warn('Unauthorized credit rejection attempt', {
        userId: req.user?.sub,
        role: req.user?.role,
        taskId: id,
      }, 'INTERNAL_TASK_CONTROLLER');
      return res.status(403).json({
        success: false,
        error: 'Insufficient permissions. Only admins and category managers can reject credit tasks.',
      });
    }

    const actor = req.user;
    const { remarks = '' } = req.body;

    const task = await internalTaskQueries.getInternalTaskById(id);
    if (!task) {
      return res.status(404).json({ success: false, error: 'Task not found.' });
    }

    const updated = await internalTaskQueries.rejectCreditTask(id, actor, remarks);
    if (!updated) {
      return res.status(500).json({ success: false, error: 'Failed to reject credit task.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Credit request rejected.',
      task: updated,
    });
  } catch (error) {
    logger.error('Failed to reject credit task', { error: error.message });
    return sendTaskError(res, error, error.message);
  }
}

/**
 * Add an activity remark or progress note to task.
 */
async function addTaskActivity(req, res) {
  try {
    const { id } = req.params;
    const actor = requireSessionUser(req, res);
    if (!actor) return;
    const { comment = '', actionType = 'COMMENT' } = req.body;

    if (!comment || !comment.trim()) {
      return res.status(400).json({ success: false, error: 'Comment or note cannot be blank.' });
    }

    const activity = await internalTaskQueries.addTaskActivity(id, { comment: comment.trim(), actionType }, actor);
    if (!activity) {
      return res.status(404).json({ success: false, error: 'Task not found to add activity.' });
    }

    return res.status(201).json({ success: true, activity });
  } catch (error) {
    logger.error('Failed to add task activity', { error: error.message });
    return sendTaskError(res, error, error.message);
  }
}

/**
 * Check deadlines and dispatch overdue/approaching reminders.
 */
async function checkReminders(req, res) {
  try {
    const actor = requireSessionUser(req, res);
    if (!actor) return;
    const [tasks, assignees] = await Promise.all([
      internalTaskQueries.getOverdueAndUpcomingTasks(),
      internalTaskQueries.getInternalAssignees(),
    ]);

    const assigneeMap = new Map();
    for (const member of (assignees ?? [])) {
      if (member.name) assigneeMap.set(member.name.toLowerCase().trim(), member);
      if (member.id) assigneeMap.set(member.id.toLowerCase().trim(), member);
    }

    const eligibleTasks = (tasks ?? []).filter(
      (t) => t.assigned_to_name && t.assigned_to_name !== 'Unassigned'
    );

    const dispatchResults = await Promise.all(
      eligibleTasks.map(async (t) => {
        try {
          const member =
            assigneeMap.get((t.assigned_to_name || '').toLowerCase().trim()) ||
            (t.assigned_to_user_id ? assigneeMap.get(t.assigned_to_user_id.toLowerCase().trim()) : null);
          if (member && member.email) {
            await actionCenterNotificationService.dispatchActionCenterCommunication(
              {
                entityType: 'internal_task',
                entityId: t.id,
                channel: 'EMAIL',
                recipientEmail: member.email,
                recipientName: member.name,
                subject: `[Task Reminder] ${t.task_number}: ${t.title} Deadline Alert`,
                message: `Reminder: Internal task ${t.task_number} ("${t.title}") has an approaching or overdue deadline (Due: ${t.due_date || 'N/A'}). Please review and update progress.`,
              },
              actor
            );
            return true;
          }
          return false;
        } catch (err) {
          logger.warn('Failed to dispatch reminder notification', { error: err.message }, 'INTERNAL_TASK_CONTROLLER');
          return false;
        }
      })
    );

    const remindersDispatched = dispatchResults.filter(Boolean).length;

    return res.status(200).json({
      success: true,
      message: `Reminder check completed. Evaluated ${(tasks ?? []).length} tasks, dispatched ${remindersDispatched} reminders.`,
      count: (tasks ?? []).length,
      dispatched: remindersDispatched,
      tasks: tasks ?? [],
    });
  } catch (error) {
    logger.error('Failed to check task reminders', { error: error.message });
    return sendTaskError(res, error, error.message);
  }
}

/**
 * Delete a task.
 */
async function deleteTask(req, res) {
  try {
    const { id } = req.params;
    await internalTaskQueries.deleteInternalTask(id);
    return res.status(200).json({ success: true, message: 'Task deleted successfully.' });
  } catch (error) {
    logger.error('Failed to delete task', { error: error.message });
    return sendTaskError(res, error, 'Failed to delete task.');
  }
}

/**
 * Search real entities from database by type (RFQ, BUYER, VENDOR, CATEGORY, USER, CREDIT, etc.).
 */
async function searchEntities(req, res) {
  try {
    const { type = 'GENERAL', q = '' } = req.query;
    const entities = await internalTaskQueries.searchRelatedEntities(type, q);
    return res.status(200).json({ success: true, entities });
  } catch (error) {
    logger.error('Failed to search entities', { error: error.message });
    return sendTaskError(res, error, 'Failed to search entities.');
  }
}

/**
 * Export filtered tasks from database as CSV.
 */
async function exportTasks(req, res) {
  try {
    const {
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
    } = req.query;

    const result = await internalTaskQueries.getInternalTasks({
      search,
      status,
      priority,
      taskCategory,
      taskType,
      taskTypeId,
      relatedEntityType,
      assignedTo,
      createdBy,
      dueFrom,
      dueTo,
      limit: 1000,
      offset: 0,
    });

    const headers = [
      'Task ID',
      'Title',
      'Description',
      'Task Type',
      'Priority',
      'Status',
      'Assigned To',
      'Related Module',
      'Related Entity',
      'Due Date',
      'Created At',
      'Notes',
    ];

    const escapeCsv = (val) => {
      const raw = String(val ?? '');
      const safe = /^[\t\r ]*[=+\-@]|^[\t\r]/.test(raw) ? `'${raw}` : raw;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const csvRows = [headers.map(escapeCsv).join(',')];

    for (const task of result.rows) {
      const row = [
        escapeCsv(task.task_number || task.id),
        escapeCsv(task.title || ''),
        escapeCsv(task.description || ''),
        escapeCsv(task.task_type_name || task.task_type || task.task_type_id || ''),
        escapeCsv(task.priority ?? ''),
        escapeCsv(task.status ?? ''),
        escapeCsv(task.assigned_to_name || 'Unassigned'),
        escapeCsv(task.related_entity_type ?? 'GENERAL'),
        escapeCsv(task.related_entity_label || ''),
        escapeCsv(task.due_date || ''),
        escapeCsv(task.created_at || ''),
        escapeCsv(task.notes || ''),
      ];
      csvRows.push(row.join(','));
    }

    const csvContent = `\uFEFF${csvRows.join('\r\n')}`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="internal_tasks_${new Date().toISOString().slice(0, 10)}.csv"`
    );
    return res.status(200).send(csvContent);
  } catch (error) {
    logger.error('Failed to export tasks', { error: error.message });
    return sendTaskError(res, error, 'Failed to export internal tasks.');
  }
}

async function getRegistrations(req, res) {
  try {
    const validation = validatePayload(VALIDATION_SCHEMAS.registrationList, req.query ?? {});
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: 'Registration filters are invalid. Check the search, source, status, and page boundaries.',
        details: validation.errors,
      });
    }
    const {
      search = '',
      sourceType = 'all',
      status = 'all',
      clientType = 'all',
      startDate = '',
      endDate = '',
      dateRangePreset = '',
      limit = 100,
      offset = 0,
    } = validation.sanitizedData;

    let effectiveStartDate = startDate || '';
    let effectiveEndDate = endDate || '';
    if (!effectiveStartDate && !effectiveEndDate && dateRangePreset) {
      const now = new Date();
      if (dateRangePreset === 'last10') {
        const d = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
        effectiveStartDate = d.toISOString().split('T')[0];
        effectiveEndDate = now.toISOString().split('T')[0];
      } else if (dateRangePreset === 'last30' || dateRangePreset === 'last1month') {
        const d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
        effectiveStartDate = d.toISOString().split('T')[0];
        effectiveEndDate = now.toISOString().split('T')[0];
      }
    }

    logger.info('Fetching registered clients', {
      hasSearch: Boolean(search),
      searchLength: String(search).length,
      sourceType,
      status,
      clientType,
      startDate: effectiveStartDate,
      endDate: effectiveEndDate,
      limit,
      offset,
    }, 'INTERNAL_TASK_CONTROLLER');
    const result = await registrationQueries.getRegisteredClients({
      search,
      sourceType,
      status,
      limit,
      offset,
      clientType,
      startDate: effectiveStartDate,
      endDate: effectiveEndDate,
    });

    return res.status(200).json({
      success: true,
      total: result.total,
      data: result.clients,
      limit: result.limit,
      offset: result.offset,
    });
  } catch (error) {
    logger.error('Failed to fetch registered clients', { error }, 'INTERNAL_TASK_CONTROLLER');
    if (error?.code === 'PERSISTENCE_UNAVAILABLE') {
      return res.status(503).json({ success: false, error: REGISTRATION_MESSAGES.DATABASE_UNAVAILABLE, retryable: true });
    }
    return res.status(500).json({ success: false, error: 'Failed to retrieve registered clients.' });
  }
}

async function handleRegistrationAction(req, res) {
  try {
    const { id } = req.params;
    const validation = validatePayload(VALIDATION_SCHEMAS.registrationAction, req.body);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: REGISTRATION_MESSAGES.ACTION_INVALID,
        details: validation.errors,
      });
    }
    const { action, remarks = '' } = validation.sanitizedData;

    const actor = requireSessionUser(req, res);
    if (!actor) return;

    logger.info('Processing client registration action', { id, action }, 'INTERNAL_TASK_CONTROLLER');
    const client = await registrationQueries.updateClientRegistrationStatus(id, action, remarks, actor);

    if (!client) {
      return res.status(404).json({ success: false, error: REGISTRATION_MESSAGES.NOT_FOUND });
    }

    const actionText = action === 'accept' ? 'ACCEPTED' : 'REJECTED';
    storeService.addAuditLog(
      `Registration ID ${id} was ${actionText} by internal task management.`
    );

    // Web registrations keep their chosen password; only send the credentials
    // template when this decision explicitly carries a temporary password.
    const isBuyer = String(client.clientType || '').toLowerCase() === 'buyer';
    const tempPassword = typeof client.tempPassword === 'string' ? client.tempPassword.trim() : '';
    if (action === 'accept' && isBuyer && client.userEmail && tempPassword) {
      try {
        const mailerService = require('../services/mailerService');
        const delivery = await mailerService.sendBuyerCredentialsEmail({
          to: client.userEmail,
          recipientName: client.userName,
          contactPhone: client.phoneNumber,
          mobileNumber: client.phoneNumber,
          tempPassword,
        });
        if (delivery?.sent) {
          logger.info('Buyer credentials email was accepted by a provider after registration approval', {
            registrationId: id,
            recipientPresent: true,
          }, 'INTERNAL_TASK_CONTROLLER');
        } else {
          logger.warn('Buyer credentials email was not accepted by a provider after registration approval', {
            registrationId: id,
            recipientPresent: true,
            deliveryResultPresent: Boolean(delivery),
          }, 'INTERNAL_TASK_CONTROLLER');
        }
      } catch (mailErr) {
        logger.error('Buyer credentials email provider request failed after registration approval', {
          error: mailErr,
          registrationId: id,
          recipientPresent: true,
        }, 'INTERNAL_TASK_CONTROLLER');
      }
    } else if (action === 'accept' && isBuyer && client.userEmail && !tempPassword) {
      logger.info('Buyer credentials email was not sent because approval did not include a temporary password', {
        registrationId: id,
        recipientPresent: true,
      }, 'INTERNAL_TASK_CONTROLLER');
    }

    const message = action === 'accept'
      ? 'Client registration accepted successfully.'
      : 'Client registration rejected successfully.';

    return res.status(200).json({
      success: true,
      message,
      client,
    });
  } catch (error) {
    logger.error('Failed to process client registration action', { error }, 'INTERNAL_TASK_CONTROLLER');
    if (error?.code === 'PERSISTENCE_UNAVAILABLE') {
      return res.status(503).json({ success: false, error: REGISTRATION_MESSAGES.DATABASE_UNAVAILABLE, retryable: true });
    }
    if (error?.code === 'REGISTRATION_ALREADY_PROCESSED') {
      return res.status(409).json({ success: false, error: REGISTRATION_MESSAGES.ALREADY_PROCESSED, retryable: false });
    }
    if (error?.code === 'INVALID_REGISTRATION_ACTION') {
      return res.status(400).json({ success: false, error: REGISTRATION_MESSAGES.ACTION_INVALID });
    }
    return res.status(500).json({
      success: false,
      error: 'Failed to update client registration status.',
    });
  }
}

module.exports = {
  getTasks,
  getSummary,
  getAssignees,
  getTaskTypes,
  createTaskType,
  getTaskById,
  createTask,
  updateTask,
  deleteTask,
  searchEntities,
  exportTasks,
  getRegistrations,
  handleRegistrationAction,
  approveCreditTask,
  rejectCreditTask,
  addTaskActivity,
  checkReminders,
};
