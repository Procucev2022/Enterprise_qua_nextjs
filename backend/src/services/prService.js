'use strict';

const crypto = require('crypto');
const prQueries = require('../db/prQueries');
const storeService = require('./storeService');

const PR_STATUSES = Object.freeze({
  DRAFT: 'Draft',
  SUBMITTED: 'Submitted',
  PENDING_APPROVAL: 'Pending Approval',
  PARTIALLY_APPROVED: 'Partially Approved',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  RETURNED: 'Returned for Clarification',
  CANCELLED: 'Cancelled',
  CONVERTED: 'Converted to RFQ',
  PARTIALLY_CONVERTED: 'Partially Converted',
});

function createPrError(message, statusCode = 400, code = 'PR_VALIDATION_ERROR') {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function generatePrNumber() {
  const year = new Date().getUTCFullYear();
  const suffix = String(Date.now()).slice(-6);
  const rand = crypto.randomInt(10, 99);
  return `PR-${year}-${suffix}${rand}`;
}

/**
 * Resolves the sequential approval route from estimated PR value.
 * Mirrors the configurable client threshold matrix in Module 1 (Section 3.3).
 */
function resolveApprovalRoute(estimatedTotal) {
  const total = Number(estimatedTotal) || 0;
  if (total <= 50000) {
    return [{ levelNo: 1, levelName: 'Department Manager', approverRole: 'department_manager' }];
  }
  if (total <= 500000) {
    return [
      { levelNo: 1, levelName: 'Department Manager', approverRole: 'department_manager' },
      { levelNo: 2, levelName: 'HOD', approverRole: 'hod' },
      { levelNo: 3, levelName: 'Finance', approverRole: 'finance_approver' },
    ];
  }
  if (total <= 2500000) {
    return [
      { levelNo: 1, levelName: 'HOD', approverRole: 'hod' },
      { levelNo: 2, levelName: 'Finance', approverRole: 'finance_approver' },
      { levelNo: 3, levelName: 'Procurement Head', approverRole: 'procurement_head' },
    ];
  }
  return [
    { levelNo: 1, levelName: 'HOD', approverRole: 'hod' },
    { levelNo: 2, levelName: 'Finance', approverRole: 'finance_approver' },
    { levelNo: 3, levelName: 'Procurement Head', approverRole: 'procurement_head' },
    { levelNo: 4, levelName: 'Management', approverRole: 'management' },
  ];
}

function normalizeItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw createPrError('At least one PR line item is required.');
  }
  let estimatedTotal = 0;
  const normalized = rawItems.map((item, idx) => {
    const src = item || {};
    const itemDescription = String(src.itemDescription || src.itemName || '').trim();
    const quantity = Number(src.quantity);
    const unit = String(src.unit || 'Nos').trim();
    const estimatedUnitPrice = Math.max(0, Number(src.estimatedUnitPrice) || 0);
    if (!itemDescription) {
      throw createPrError(`Line ${idx + 1}: Item description is required.`);
    }
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw createPrError(`Line ${idx + 1}: Quantity must be greater than zero.`);
    }
    if (!unit) {
      throw createPrError(`Line ${idx + 1}: UOM is required.`);
    }
    const estimatedLineTotal = Math.round(quantity * estimatedUnitPrice * 100) / 100;
    estimatedTotal += estimatedLineTotal;
    return {
      id: src.id || `pri-${crypto.randomUUID()}`,
      lineNumber: idx + 1,
      itemCode: String(src.itemCode || '').trim(),
      itemDescription,
      specification: String(src.specification || src.technicalSpecs || '').trim(),
      quantity,
      unit,
      estimatedUnitPrice,
      estimatedLineTotal,
      majorCategory: String(src.majorCategory || '').trim(),
      minorCategory: String(src.minorCategory || '').trim(),
    };
  });
  return { items: normalized, estimatedTotal: Math.round(estimatedTotal * 100) / 100 };
}

function resolveBuyerScopeId(user) {
  if (!user) return '';
  return String(user.buyerAccountId || user.organizationId || user.id || user.email || '').trim();
}

function canAccessPr(user, pr) {
  if (!user || !pr) return false;
  if (['admin', 'category_manager'].includes(user.role)) return true;
  return resolveBuyerScopeId(user) === pr.buyerAccountId;
}

function validateHeaderFields(payload) {
  const department = String(payload?.department || 'Procurement').trim();
  const plantLocation = String(payload?.plantLocation || '').trim();
  const costCentre = String(payload?.costCentre || '').trim();
  const purchaseCategory = String(payload?.purchaseCategory || '').trim();
  const requiredDeliveryDate = String(payload?.requiredDeliveryDate || '').trim();
  const justification = String(payload?.justification || '').trim();
  if (!plantLocation || !costCentre || !purchaseCategory || !requiredDeliveryDate || !justification) {
    throw createPrError('Plant/location, cost centre, category, required delivery date, and business justification are required.');
  }
  return { department, plantLocation, costCentre, purchaseCategory, requiredDeliveryDate, justification };
}

async function createPr(payload, user) {
  const header = validateHeaderFields(payload);
  const { items, estimatedTotal } = normalizeItems(payload?.items);
  const prId = `pr-${crypto.randomUUID()}`;
  const prNumber = generatePrNumber();
  const buyerAccountId = resolveBuyerScopeId(user);
  const route = resolveApprovalRoute(estimatedTotal);

  const created = await prQueries.createPrWithItems(
    {
      id: prId,
      prNumber,
      buyerAccountId,
      requesterName: String(payload?.requesterName || user?.name || user?.companyName || user?.email || 'Buyer').trim(),
      requesterEmail: String(user?.email || '').trim(),
      ...header,
      estimatedTotal,
      status: PR_STATUSES.DRAFT,
      currentLevel: 0,
      approvalRoute: route,
    },
    items
  );

  if (payload?.submit === true) {
    return submitPr(created.id, user);
  }
  return created;
}

async function updatePr(id, payload, user) {
  const existing = await prQueries.getPrById(id);
  if (!existing) throw createPrError('Purchase Requisition not found.', 404, 'PR_NOT_FOUND');
  if (!canAccessPr(user, existing)) throw createPrError('Access denied.', 403, 'FORBIDDEN');
  if (![PR_STATUSES.DRAFT, PR_STATUSES.RETURNED].includes(existing.status)) {
    throw createPrError('Only Draft or Returned PRs can be edited.', 400, 'PR_LOCKED');
  }
  const header = validateHeaderFields(payload);
  const { items, estimatedTotal } = normalizeItems(payload?.items);
  const updated = await prQueries.updatePrWithItems(existing.id, { ...header, estimatedTotal }, items);
  if (payload?.submit === true) {
    return submitPr(updated.id, user);
  }
  return updated;
}

async function submitPr(id, user) {
  const existing = await prQueries.getPrById(id);
  if (!existing) throw createPrError('Purchase Requisition not found.', 404, 'PR_NOT_FOUND');
  if (!canAccessPr(user, existing)) throw createPrError('Access denied.', 403, 'FORBIDDEN');
  if (![PR_STATUSES.DRAFT, PR_STATUSES.RETURNED].includes(existing.status)) {
    throw createPrError('Only Draft or Returned PRs can be submitted.', 400, 'PR_INVALID_TRANSITION');
  }
  if (!existing.items || existing.items.length === 0) {
    throw createPrError('Cannot submit a PR with no line items.');
  }
  const route = resolveApprovalRoute(existing.estimatedTotal);
  const approvalRows = route.map((lvl) => ({
    id: `pra-${crypto.randomUUID()}`,
    levelNo: lvl.levelNo,
    levelName: lvl.levelName,
    approverRole: lvl.approverRole,
    status: 'Pending',
  }));
  return prQueries.submitPrForApproval(
    existing.id,
    {
      status: PR_STATUSES.PENDING_APPROVAL,
      currentLevel: 1,
      approvalRoute: route,
      submittedAt: new Date().toISOString(),
    },
    approvalRows
  );
}

async function approvePr(id, body, user) {
  const comments = body?.comments || '';
  const existing = await prQueries.getPrById(id);
  if (!existing) throw createPrError('Purchase Requisition not found.', 404, 'PR_NOT_FOUND');
  if (!canAccessPr(user, existing)) throw createPrError('Access denied.', 403, 'FORBIDDEN');
  if (![PR_STATUSES.PENDING_APPROVAL, PR_STATUSES.PARTIALLY_APPROVED].includes(existing.status)) {
    throw createPrError('PR is not awaiting approval.', 400, 'PR_INVALID_TRANSITION');
  }
  const currentLevel = existing.currentLevel || 1;
  const pendingRow = existing.approvals.find((a) => a.levelNo === currentLevel && a.status === 'Pending');
  if (!pendingRow) {
    throw createPrError('No pending approval stage found.', 400, 'PR_INVALID_TRANSITION');
  }
  const nextPending = existing.approvals.find((a) => a.levelNo > currentLevel && a.status === 'Pending');
  const nextStatus = nextPending ? PR_STATUSES.PARTIALLY_APPROVED : PR_STATUSES.APPROVED;
  const nextLevel = nextPending ? nextPending.levelNo : currentLevel;
  const approvedAt = nextPending ? null : new Date().toISOString();

  return prQueries.recordApprovalDecision(existing.id, {
    levelNo: currentLevel,
    decisionStatus: 'Approved',
    comments: String(comments).trim(),
    actorEmail: user.email,
    actorName: user.name || user.email,
    nextStatus,
    nextLevel,
    approvedAt,
  });
}

async function rejectOrReturnPr(id, decisionStatus, nextStatus, body, user) {
  const reason = body?.reason;
  const existing = await prQueries.getPrById(id);
  if (!existing) throw createPrError('Purchase Requisition not found.', 404, 'PR_NOT_FOUND');
  if (!canAccessPr(user, existing)) throw createPrError('Access denied.', 403, 'FORBIDDEN');
  if (![PR_STATUSES.PENDING_APPROVAL, PR_STATUSES.PARTIALLY_APPROVED].includes(existing.status)) {
    throw createPrError('PR is not awaiting approval.', 400, 'PR_INVALID_TRANSITION');
  }
  const trimmedReason = String(reason || '').trim();
  if (!trimmedReason) {
    throw createPrError(`A reason is mandatory when ${decisionStatus.toLowerCase()} a PR.`);
  }
  return prQueries.recordApprovalDecision(existing.id, {
    levelNo: existing.currentLevel || 1,
    decisionStatus,
    comments: trimmedReason,
    actorEmail: user.email,
    actorName: user.name || user.companyName || user.email,
    nextStatus,
    nextLevel: existing.currentLevel || 1,
  });
}

async function cancelPr(id, user) {
  const existing = await prQueries.getPrById(id);
  if (!existing) throw createPrError('Purchase Requisition not found.', 404, 'PR_NOT_FOUND');
  if (!canAccessPr(user, existing)) throw createPrError('Access denied.', 403, 'FORBIDDEN');
  if ([PR_STATUSES.CONVERTED, PR_STATUSES.PARTIALLY_CONVERTED, PR_STATUSES.CANCELLED].includes(existing.status)) {
    throw createPrError('Cannot cancel a PR that is already converted or cancelled.', 400, 'PR_INVALID_TRANSITION');
  }
  return prQueries.updatePrStatus(existing.id, PR_STATUSES.CANCELLED);
}

async function convertToRfq(id, payload, user) {
  const existing = await prQueries.getPrById(id);
  if (!existing) throw createPrError('Purchase Requisition not found.', 404, 'PR_NOT_FOUND');
  if (!canAccessPr(user, existing)) throw createPrError('Access denied.', 403, 'FORBIDDEN');
  if (![PR_STATUSES.APPROVED, PR_STATUSES.PARTIALLY_CONVERTED].includes(existing.status)) {
    throw createPrError('Only Approved PRs can be converted to an RFQ.', 400, 'PR_NOT_APPROVED');
  }

  const idempotencyKey = payload?.idempotencyKey ? String(payload.idempotencyKey).trim() : null;
  if (idempotencyKey) {
    const prior = await prQueries.findConversionByIdempotencyKey(idempotencyKey);
    if (prior.length > 0) {
      return {
        pr: existing,
        rfqNumber: prior[0].rfqNumber,
        rfqId: prior[0].rfqId,
        idempotentReplay: true,
      };
    }
  }

  const requestedLines = Array.isArray(payload?.items) && payload.items.length > 0
    ? payload.items
    : existing.items.filter((i) => i.availableQuantity > 0).map((i) => ({ prItemId: i.id, quantity: i.availableQuantity }));

  if (requestedLines.length === 0) {
    throw createPrError('No unconverted line items selected for RFQ conversion.');
  }

  const itemById = new Map(existing.items.map((i) => [i.id, i]));
  const itemUpdates = [];
  const extractedEntities = [];

  for (const reqLine of requestedLines) {
    const prItem = itemById.get(reqLine.prItemId);
    if (!prItem) throw createPrError(`PR line item ${reqLine.prItemId} not found.`);
    const convertQty = Number(reqLine.quantity);
    if (!Number.isFinite(convertQty) || convertQty <= 0) {
      throw createPrError(`Invalid conversion quantity for ${prItem.itemDescription}.`);
    }
    if (convertQty > prItem.availableQuantity) {
      throw createPrError(
        `Cannot convert ${convertQty} ${prItem.unit} of "${prItem.itemDescription}"; only ${prItem.availableQuantity} ${prItem.unit} available.`,
        409,
        'PR_QUANTITY_EXCEEDED'
      );
    }
    itemUpdates.push({
      prItemId: prItem.id,
      convertQty,
      newConvertedQuantity: prItem.convertedQuantity + convertQty,
    });
    extractedEntities.push({
      itemName: prItem.itemDescription,
      technicalSpecs: prItem.specification || prItem.itemDescription,
      quantity: convertQty,
      unit: prItem.unit,
      majorCategory: prItem.majorCategory || existing.purchaseCategory,
      minorCategory: prItem.minorCategory || existing.purchaseCategory,
    });
  }

  const rfqTitle = String(payload?.title || `${existing.purchaseCategory} — ${existing.prNumber}`).trim();
  const createdRfq = await storeService.createRFQ(
    {
      title: rfqTitle,
      category: existing.purchaseCategory,
      sourcingMode: payload?.sourcingMode || 'mode_2',
      notificationMode: payload?.notificationMode || 'normal',
      deliveryLocation: String(payload?.deliveryLocation || existing.plantLocation).trim(),
      deliveryPincode: String(payload?.deliveryPincode || '560001').trim(),
      targetDeliveryDate: String(payload?.deliveryDate || existing.requiredDeliveryDate).trim(),
      extractedEntities,
      prReference: { prId: existing.id, prNumber: existing.prNumber },
    },
    user
  );

  const updatedConvertedMap = new Map(itemUpdates.map((u) => [u.prItemId, u.newConvertedQuantity]));
  const allConverted = existing.items.every((it) => {
    const newConv = updatedConvertedMap.has(it.id) ? updatedConvertedMap.get(it.id) : it.convertedQuantity;
    return newConv >= it.quantity;
  });
  const newStatus = allConverted ? PR_STATUSES.CONVERTED : PR_STATUSES.PARTIALLY_CONVERTED;

  const conversionRows = itemUpdates.map((u, idx) => ({
    id: `prc-${crypto.randomUUID()}`,
    prItemId: u.prItemId,
    rfqId: createdRfq.id,
    rfqNumber: createdRfq.rfqNumber,
    convertedQuantity: u.convertQty,
    idempotencyKey: idempotencyKey && idx === 0 ? idempotencyKey : null,
    convertedBy: user.email,
  }));

  const updatedPr = await prQueries.recordPrConversion({
    prId: existing.id,
    newStatus,
    itemUpdates,
    conversionRows,
  });

  return {
    pr: updatedPr,
    rfq: createdRfq,
    rfqId: createdRfq.id,
    rfqNumber: createdRfq.rfqNumber,
    idempotentReplay: false,
  };
}

module.exports = {
  PR_STATUSES,
  resolveApprovalRoute,
  createPr,
  updatePr,
  submitPr,
  approvePr,
  rejectPr: (id, body, user) => rejectOrReturnPr(id, 'Rejected', PR_STATUSES.REJECTED, body, user),
  returnPr: (id, body, user) => rejectOrReturnPr(id, 'Returned', PR_STATUSES.RETURNED, body, user),
  cancelPr,
  convertToRfq,
  listPrs: (filters, user) => prQueries.listPrs({
    ...filters,
    buyerAccountId: ['admin', 'category_manager'].includes(user?.role) ? filters?.buyerAccountId : resolveBuyerScopeId(user),
  }),
  getPrById: async (id, user) => {
    const pr = await prQueries.getPrById(id);
    if (!pr) throw createPrError('Purchase Requisition not found.', 404, 'PR_NOT_FOUND');
    if (!canAccessPr(user, pr)) throw createPrError('Access denied.', 403, 'FORBIDDEN');
    return pr;
  },
};
