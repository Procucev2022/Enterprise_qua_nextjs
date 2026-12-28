'use strict';

const crypto = require('crypto');
const pool = require('./pool');

function mapPrRow(row) {
  if (!row) return null;
  let approvalRoute = [];
  try {
    approvalRoute = JSON.parse(row.approval_route_json);
  } catch {
    approvalRoute = [];
  }
  return {
    id: row.id,
    prNumber: row.pr_number,
    buyerAccountId: row.buyer_account_id,
    requesterName: row.requester_name,
    requesterEmail: row.requester_email,
    department: row.department,
    plantLocation: row.plant_location,
    costCentre: row.cost_centre,
    purchaseCategory: row.purchase_category,
    requiredDeliveryDate: row.required_delivery_date,
    justification: row.justification,
    estimatedTotal: Number(row.estimated_total),
    status: row.status,
    currentLevel: Number(row.current_level),
    approvalRoute,
    submittedAt: row.submitted_at,
    approvedAt: row.approved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapItemRow(row) {
  const quantity = Number(row.quantity);
  const convertedQuantity = Number(row.converted_quantity);
  return {
    id: row.id,
    prId: row.pr_id,
    lineNumber: Number(row.line_number),
    itemCode: row.item_code || '',
    itemDescription: row.item_description,
    specification: row.specification,
    quantity,
    unit: row.unit,
    estimatedUnitPrice: Number(row.estimated_unit_price),
    estimatedLineTotal: Number(row.estimated_line_total),
    convertedQuantity,
    availableQuantity: Math.max(0, quantity - convertedQuantity),
    majorCategory: row.major_category || '',
    minorCategory: row.minor_category || '',
  };
}

function mapApprovalRow(row) {
  return {
    id: row.id,
    prId: row.pr_id,
    levelNo: Number(row.level_no),
    levelName: row.level_name,
    approverRole: row.approver_role,
    approverEmail: row.approver_email,
    approverName: row.approver_name,
    status: row.status,
    comments: row.comments || '',
    actedAt: row.acted_at,
    createdAt: row.created_at,
  };
}

function mapConversionRow(row) {
  return {
    id: row.id,
    prId: row.pr_id,
    prItemId: row.pr_item_id,
    rfqId: row.rfq_id,
    rfqNumber: row.rfq_number,
    convertedQuantity: Number(row.converted_quantity),
    idempotencyKey: row.idempotency_key,
    convertedBy: row.converted_by,
    createdAt: row.created_at,
  };
}

async function insertPrItems(prId, items, now) {
  for (const item of items) {
    await pool.query(
      `INSERT INTO purchase_requisition_items (
        id, pr_id, line_number, item_code, item_description, specification,
        quantity, unit, estimated_unit_price, estimated_line_total,
        converted_quantity, major_category, minor_category, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        item.id, prId, item.lineNumber, item.itemCode || null,
        item.itemDescription, item.specification, item.quantity, item.unit,
        item.estimatedUnitPrice, item.estimatedLineTotal,
        0, item.majorCategory || null, item.minorCategory || null, now, now,
      ]
    );
  }
}

async function createPrWithItems(pr, items) {
  const now = new Date().toISOString();
  await pool.query(
    `INSERT INTO purchase_requisitions (
      id, pr_number, buyer_account_id, requester_name, requester_email,
      department, plant_location, cost_centre, purchase_category,
      required_delivery_date, justification, estimated_total,
      status, current_level, approval_route_json, submitted_at, approved_at,
      created_at, updated_at, raw
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [
      pr.id, pr.prNumber, pr.buyerAccountId, pr.requesterName, pr.requesterEmail,
      pr.department, pr.plantLocation, pr.costCentre, pr.purchaseCategory,
      pr.requiredDeliveryDate, pr.justification, pr.estimatedTotal,
      pr.status, pr.currentLevel, JSON.stringify(pr.approvalRoute),
      pr.submittedAt || null, pr.approvedAt || null, now, now, JSON.stringify(pr),
    ]
  );

  await insertPrItems(pr.id, items, now);
  return getPrById(pr.id);
}

async function getPrById(idOrNumber) {
  const rows = await pool.rows(
    'SELECT * FROM purchase_requisitions WHERE id = $1 OR pr_number = $1 LIMIT 1',
    [idOrNumber]
  );
  if (!rows.length) return null;
  const pr = mapPrRow(rows[0]);
  const [itemRows, approvalRows, conversionRows] = await Promise.all([
    pool.rows('SELECT * FROM purchase_requisition_items WHERE pr_id = $1 ORDER BY line_number ASC', [pr.id]),
    pool.rows('SELECT * FROM purchase_requisition_approvals WHERE pr_id = $1 ORDER BY level_no ASC', [pr.id]),
    pool.rows('SELECT * FROM pr_rfq_conversions WHERE pr_id = $1 ORDER BY created_at DESC', [pr.id]),
  ]);
  return {
    ...pr,
    items: itemRows.map(mapItemRow),
    approvals: approvalRows.map(mapApprovalRow),
    conversions: conversionRows.map(mapConversionRow),
  };
}

async function listPrs({ buyerAccountId, status, plant, search, mineEmail, limit = 100 } = {}) {
  const where = [];
  const params = [];
  const push = (clause, val) => {
    params.push(val);
    where.push(clause.replace('?', `$${params.length}`));
  };
  if (buyerAccountId) push('buyer_account_id = ?', buyerAccountId);
  if (status && status !== 'All') push('status = ?', status);
  if (plant && plant !== 'All') push('plant_location = ?', plant);
  if (mineEmail) push('LOWER(requester_email) = LOWER(?)', mineEmail);
  if (search) {
    params.push(`%${String(search).trim().toLowerCase()}%`);
    const idx = params.length;
    where.push(`(LOWER(pr_number) LIKE $${idx} OR LOWER(requester_name) LIKE $${idx} OR LOWER(department) LIKE $${idx} OR LOWER(purchase_category) LIKE $${idx})`);
  }
  const sql = `SELECT * FROM purchase_requisitions${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT $${params.length + 1}`;
  params.push(Math.min(500, Math.max(1, Number(limit) || 100)));
  const rows = await pool.rows(sql, params);
  return rows.map(mapPrRow);
}

async function updatePrWithItems(prId, updates, items) {
  const now = new Date().toISOString();
  await pool.query(
    `UPDATE purchase_requisitions
     SET department = $1, plant_location = $2, cost_centre = $3, purchase_category = $4,
         required_delivery_date = $5, justification = $6, estimated_total = $7, updated_at = $8
     WHERE id = $9`,
    [
      updates.department, updates.plantLocation, updates.costCentre, updates.purchaseCategory,
      updates.requiredDeliveryDate, updates.justification, updates.estimatedTotal, now, prId,
    ]
  );
  await pool.query('DELETE FROM purchase_requisition_items WHERE pr_id = $1', [prId]);
  await insertPrItems(prId, items, now);
  return getPrById(prId);
}

async function submitPrForApproval(prId, { status, currentLevel, approvalRoute, submittedAt }, approvalRows) {
  const now = new Date().toISOString();
  await pool.query(
    `UPDATE purchase_requisitions
     SET status = $1, current_level = $2, approval_route_json = $3, submitted_at = $4, updated_at = $5
     WHERE id = $6`,
    [status, currentLevel, JSON.stringify(approvalRoute), submittedAt, now, prId]
  );
  await pool.query('DELETE FROM purchase_requisition_approvals WHERE pr_id = $1', [prId]);
  for (const row of approvalRows) {
    await pool.query(
      `INSERT INTO purchase_requisition_approvals (
        id, pr_id, level_no, level_name, approver_role, status, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [row.id, prId, row.levelNo, row.levelName, row.approverRole, row.status, now]
    );
  }
  return getPrById(prId);
}

async function recordApprovalDecision(prId, { levelNo, decisionStatus, comments, actorEmail, actorName, nextStatus, nextLevel, approvedAt }) {
  const now = new Date().toISOString();
  await pool.query(
    `UPDATE purchase_requisition_approvals
     SET status = $1, comments = $2, approver_email = $3, approver_name = $4, acted_at = $5
     WHERE pr_id = $6 AND level_no = $7`,
    [decisionStatus, comments, actorEmail, actorName, now, prId, levelNo]
  );
  await pool.query(
    `UPDATE purchase_requisitions
     SET status = $1, current_level = $2, approved_at = COALESCE($3, approved_at), updated_at = $4
     WHERE id = $5`,
    [nextStatus, nextLevel, approvedAt || null, now, prId]
  );
  return getPrById(prId);
}

async function findConversionByIdempotencyKey(idempotencyKey) {
  const rows = await pool.rows(
    'SELECT * FROM pr_rfq_conversions WHERE idempotency_key = $1',
    [idempotencyKey]
  );
  return rows.map(mapConversionRow);
}

async function recordPrConversion({ prId, newStatus, itemUpdates, conversionRows }) {
  const now = new Date().toISOString();
  for (const upd of itemUpdates) {
    await pool.query(
      'UPDATE purchase_requisition_items SET converted_quantity = $1, updated_at = $2 WHERE id = $3 AND pr_id = $4',
      [upd.newConvertedQuantity, now, upd.prItemId, prId]
    );
  }
  for (const conv of conversionRows) {
    await pool.query(
      `INSERT INTO pr_rfq_conversions (
        id, pr_id, pr_item_id, rfq_id, rfq_number, converted_quantity, idempotency_key, converted_by, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        conv.id, prId, conv.prItemId, conv.rfqId, conv.rfqNumber,
        conv.convertedQuantity, conv.idempotencyKey || null, conv.convertedBy, now,
      ]
    );
  }
  await pool.query(
    'UPDATE purchase_requisitions SET status = $1, updated_at = $2 WHERE id = $3',
    [newStatus, now, prId]
  );
  return getPrById(prId);
}

async function updatePrStatus(prId, status) {
  const now = new Date().toISOString();
  await pool.query('UPDATE purchase_requisitions SET status = $1, updated_at = $2 WHERE id = $3', [status, now, prId]);
  return getPrById(prId);
}

module.exports = {
  createPrWithItems,
  getPrById,
  listPrs,
  updatePrWithItems,
  submitPrForApproval,
  recordApprovalDecision,
  findConversionByIdempotencyKey,
  recordPrConversion,
  updatePrStatus,
};
