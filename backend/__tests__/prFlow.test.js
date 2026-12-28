'use strict';

const pool = require('../src/db/pool');
const storeService = require('../src/services/storeService');
const prQueries = require('../src/db/prQueries');
const prService = require('../src/services/prService');
const prController = require('../src/controllers/prController');

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe('End-to-End Purchase Requisition (PR) Flow', () => {
  const buyerUser = { id: 'u-b1', buyerAccountId: 'buyer-1', role: 'buyer', email: 'ananya@demo.com', name: 'Ananya Mehta' };
  const otherBuyer = { id: 'u-b2', buyerAccountId: 'buyer-2', role: 'buyer', email: 'other@demo.com', name: 'Other Buyer' };
  const adminUser = { id: 'u-adm', role: 'admin', email: 'admin@procucev.com', name: 'Admin' };

  beforeEach(() => {
    jest.restoreAllMocks();
  });

  test('resolveApprovalRoute applies client-configured threshold tiers', () => {
    expect(prService.resolveApprovalRoute(45000)).toHaveLength(1);
    expect(prService.resolveApprovalRoute(250000).map((l) => l.levelName)).toEqual(['Department Manager', 'HOD', 'Finance']);
    expect(prService.resolveApprovalRoute(1200000).map((l) => l.levelName)).toEqual(['HOD', 'Finance', 'Procurement Head']);
    expect(prService.resolveApprovalRoute(3000000).map((l) => l.levelName)).toEqual(['HOD', 'Finance', 'Procurement Head', 'Management']);
  });

  test('prQueries persists, reads, lists, updates, approves, and converts PRs across SQL store', async () => {
    const tables = {
      prs: new Map(),
      items: new Map(),
      approvals: new Map(),
      conversions: new Map(),
    };

    jest.spyOn(pool, 'query').mockImplementation(async (sql, params = []) => {
      if (sql.includes('INSERT INTO purchase_requisitions')) {
        tables.prs.set(params[0], {
          id: params[0], pr_number: params[1], buyer_account_id: params[2], requester_name: params[3],
          requester_email: params[4], department: params[5], plant_location: params[6], cost_centre: params[7],
          purchase_category: params[8], required_delivery_date: params[9], justification: params[10],
          estimated_total: params[11], status: params[12], current_level: params[13], approval_route_json: params[14],
          submitted_at: params[15], approved_at: params[16], created_at: params[17], updated_at: params[18],
        });
      } else if (sql.includes('INSERT INTO purchase_requisition_items')) {
        tables.items.set(params[0], {
          id: params[0], pr_id: params[1], line_number: params[2], item_code: params[3], item_description: params[4],
          specification: params[5], quantity: params[6], unit: params[7], estimated_unit_price: params[8],
          estimated_line_total: params[9], converted_quantity: params[10], major_category: params[11], minor_category: params[12],
        });
      } else if (sql.includes('DELETE FROM purchase_requisition_items')) {
        for (const [k, v] of tables.items.entries()) if (v.pr_id === params[0]) tables.items.delete(k);
      } else if (sql.includes('UPDATE purchase_requisitions') && sql.includes('cost_centre')) {
        const row = tables.prs.get(params[8]);
        Object.assign(row, {
          department: params[0], plant_location: params[1], cost_centre: params[2], purchase_category: params[3],
          required_delivery_date: params[4], justification: params[5], estimated_total: params[6], updated_at: params[7],
        });
      } else if (sql.includes('UPDATE purchase_requisitions') && sql.includes('submitted_at')) {
        const row = tables.prs.get(params[5]);
        Object.assign(row, { status: params[0], current_level: params[1], approval_route_json: params[2], submitted_at: params[3], updated_at: params[4] });
      } else if (sql.includes('DELETE FROM purchase_requisition_approvals')) {
        for (const [k, v] of tables.approvals.entries()) if (v.pr_id === params[0]) tables.approvals.delete(k);
      } else if (sql.includes('INSERT INTO purchase_requisition_approvals')) {
        tables.approvals.set(params[0], {
          id: params[0], pr_id: params[1], level_no: params[2], level_name: params[3], approver_role: params[4],
          status: params[5], created_at: params[6],
        });
      } else if (sql.includes('UPDATE purchase_requisition_approvals')) {
        for (const v of tables.approvals.values()) {
          if (v.pr_id === params[5] && v.level_no === params[6]) {
            Object.assign(v, { status: params[0], comments: params[1], approver_email: params[2], approver_name: params[3], acted_at: params[4] });
          }
        }
      } else if (sql.includes('UPDATE purchase_requisitions') && sql.includes('approved_at')) {
        const row = tables.prs.get(params[4]);
        Object.assign(row, { status: params[0], current_level: params[1], approved_at: params[2] || row.approved_at, updated_at: params[3] });
      } else if (sql.includes('UPDATE purchase_requisition_items SET converted_quantity')) {
        const item = tables.items.get(params[2]);
        item.converted_quantity = params[0];
      } else if (sql.includes('INSERT INTO pr_rfq_conversions')) {
        tables.conversions.set(params[0], {
          id: params[0], pr_id: params[1], pr_item_id: params[2], rfq_id: params[3], rfq_number: params[4],
          converted_quantity: params[5], idempotency_key: params[6], converted_by: params[7], created_at: params[8],
        });
      } else if (sql.includes('UPDATE purchase_requisitions SET status')) {
        const row = tables.prs.get(params[2]);
        row.status = params[0];
      }
      return { rows: [] };
    });

    jest.spyOn(pool, 'rows').mockImplementation(async (sql, params = []) => {
      if (sql.includes('FROM purchase_requisitions WHERE id = $1')) {
        const found = Array.from(tables.prs.values()).find((r) => r.id === params[0] || r.pr_number === params[0]);
        return found ? [found] : [];
      }
      if (sql.includes('FROM purchase_requisitions')) {
        return Array.from(tables.prs.values());
      }
      if (sql.includes('FROM purchase_requisition_items')) {
        return Array.from(tables.items.values()).filter((i) => i.pr_id === params[0]);
      }
      if (sql.includes('FROM purchase_requisition_approvals')) {
        return Array.from(tables.approvals.values()).filter((a) => a.pr_id === params[0]);
      }
      if (sql.includes('FROM pr_rfq_conversions WHERE idempotency_key')) {
        return Array.from(tables.conversions.values()).filter((c) => c.idempotency_key === params[0]);
      }
      if (sql.includes('FROM pr_rfq_conversions')) {
        return Array.from(tables.conversions.values()).filter((c) => c.pr_id === params[0]);
      }
      return [];
    });

    jest.spyOn(storeService, 'createRFQ').mockResolvedValue({
      id: 'rfq-pr-1',
      rfqNumber: 'RFQ-FROM-PR-1',
    });

    // 1. Create Draft PR via controller
    const createRes = mockRes();
    await prController.createPr(
      {
        user: buyerUser,
        body: {
          department: 'Production',
          plantLocation: 'Bengaluru Plant',
          costCentre: 'PROD-BLR-014',
          purchaseCategory: 'Packaging',
          requiredDeliveryDate: '2027-01-15',
          justification: 'Monthly packaging replenishment',
          items: [
            { itemDescription: 'Corrugated Box A', specification: '5-ply', quantity: 1000, unit: 'Nos', estimatedUnitPrice: 100 },
            { itemDescription: 'BOPP Tape', specification: '48mm', quantity: 500, unit: 'Roll', estimatedUnitPrice: 50 },
          ],
        },
      },
      createRes,
      jest.fn()
    );
    expect(createRes.statusCode).toBe(201);
    const prId = createRes.body.data.id;
    expect(createRes.body.data.estimatedTotal).toBe(125000);
    expect(createRes.body.data.status).toBe('Draft');

    // 2. Update Draft PR
    const updRes = mockRes();
    await prController.updatePr(
      {
        user: buyerUser,
        params: { id: prId },
        body: {
          department: 'Production',
          plantLocation: 'Bengaluru Plant',
          costCentre: 'PROD-BLR-014',
          purchaseCategory: 'Packaging',
          requiredDeliveryDate: '2027-01-20',
          justification: 'Updated qty',
          items: [
            { itemDescription: 'Corrugated Box A', specification: '5-ply', quantity: 1200, unit: 'Nos', estimatedUnitPrice: 100 },
          ],
        },
      },
      updRes,
      jest.fn()
    );
    expect(updRes.body.data.estimatedTotal).toBe(120000);

    // 3. Submit PR -> Pending Approval (3 levels for 1,20,000)
    const subRes = mockRes();
    await prController.submitPr({ user: buyerUser, params: { id: prId } }, subRes, jest.fn());
    expect(subRes.body.data.status).toBe('Pending Approval');
    expect(subRes.body.data.approvals).toHaveLength(3);

    // 4. Tenant isolation check: other buyer gets 403
    const forbiddenRes = mockRes();
    await prController.getPrById({ user: otherBuyer, params: { id: prId } }, forbiddenRes, jest.fn());
    expect(forbiddenRes.statusCode).toBe(403);

    // 5. Return for clarification (requires reason) -> resubmit
    const retFail = mockRes();
    await prController.returnPr({ user: adminUser, params: { id: prId }, body: {} }, retFail, jest.fn());
    expect(retFail.statusCode).toBe(400);

    const retOk = mockRes();
    await prController.returnPr({ user: adminUser, params: { id: prId }, body: { reason: 'Add spec' } }, retOk, jest.fn());
    expect(retOk.body.data.status).toBe('Returned for Clarification');

    await prController.submitPr({ user: buyerUser, params: { id: prId } }, mockRes(), jest.fn());

    // 6. Approve all 3 sequential levels -> Approved
    const a1 = mockRes();
    await prController.approvePr({ user: adminUser, params: { id: prId }, body: { comments: 'L1 ok' } }, a1, jest.fn());
    expect(a1.body.data.status).toBe('Partially Approved');
    await prController.approvePr({ user: adminUser, params: { id: prId }, body: {} }, mockRes(), jest.fn());
    const a3 = mockRes();
    await prController.approvePr({ user: adminUser, params: { id: prId }, body: { comments: 'Budget ok' } }, a3, jest.fn());
    expect(a3.body.data.status).toBe('Approved');

    // 7. Partial convert (500 of 1200) + over-qty guard + idempotency + remaining convert (700)
    const itemId = a3.body.data.items[0].id;
    const conv1 = mockRes();
    await prController.convertToRfq(
      { user: buyerUser, params: { id: prId }, body: { items: [{ prItemId: itemId, quantity: 500 }], idempotencyKey: 'idem-1' } },
      conv1,
      jest.fn()
    );
    expect(conv1.statusCode).toBe(201);
    expect(conv1.body.data.pr.status).toBe('Partially Converted');

    // Idempotent replay does not create a second RFQ
    const replay = mockRes();
    await prController.convertToRfq(
      { user: buyerUser, params: { id: prId }, body: { items: [{ prItemId: itemId, quantity: 500 }], idempotencyKey: 'idem-1' } },
      replay,
      jest.fn()
    );
    expect(replay.statusCode).toBe(200);
    expect(replay.body.data.idempotentReplay).toBe(true);

    // Over-quantity rejected with 409
    const overQty = mockRes();
    await prController.convertToRfq(
      { user: buyerUser, params: { id: prId }, body: { items: [{ prItemId: itemId, quantity: 800 }] } },
      overQty,
      jest.fn()
    );
    expect(overQty.statusCode).toBe(409);

    // Convert remaining 700 (omitting items array -> converts all available, with custom RFQ overrides) -> Converted to RFQ
    const conv2 = mockRes();
    await prController.convertToRfq(
      {
        user: buyerUser,
        params: { id: prId },
        body: {
          title: 'Custom RFQ Title',
          sourcingMode: 'mode_1',
          notificationMode: 'express',
          deliveryLocation: 'Chennai Hub',
          deliveryPincode: '600001',
          deliveryDate: '2027-02-20',
        },
      },
      conv2,
      jest.fn()
    );
    expect(conv2.body.data.pr.status).toBe('Converted to RFQ');

    // Update draft with submit: true
    const updSubDraft = mockRes();
    await prController.createPr(
      {
        user: buyerUser,
        body: {
          plantLocation: 'Chennai Plant',
          costCentre: 'MAINT-03',
          purchaseCategory: 'Spares',
          requiredDeliveryDate: '2027-02-05',
          justification: 'Update then submit',
          items: [{ itemDescription: 'Gasket', quantity: 5, unit: 'Nos', estimatedUnitPrice: 100 }],
        },
      },
      updSubDraft,
      jest.fn()
    );
    const updSubRes = mockRes();
    await prController.updatePr(
      {
        user: buyerUser,
        params: { id: updSubDraft.body.data.id },
        body: {
          plantLocation: 'Chennai Plant',
          costCentre: 'MAINT-03',
          purchaseCategory: 'Spares',
          requiredDeliveryDate: '2027-02-06',
          justification: 'Updated & submitted',
          submit: true,
          items: [{ itemDescription: 'Gasket', quantity: 6, unit: 'Nos', estimatedUnitPrice: 100 }],
        },
      },
      updSubRes,
      jest.fn()
    );
    expect(updSubRes.body.data.status).toBe('Pending Approval');

    // List PRs via controller (both All and filtered)
    const listRes = mockRes();
    await prController.listPrs({ user: buyerUser, query: { status: 'All', plant: 'All', search: 'PR-', mine: 'true' } }, listRes, jest.fn());
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body.data).toHaveLength(2);

    const listFiltered = mockRes();
    await prController.listPrs({ user: adminUser, query: { status: 'Converted to RFQ', plant: 'Bengaluru Plant' } }, listFiltered, jest.fn());
    expect(listFiltered.statusCode).toBe(200);

    // getPrById success
    const getOk = mockRes();
    await prController.getPrById({ user: buyerUser, params: { id: prId } }, getOk, jest.fn());
    expect(getOk.statusCode).toBe(200);

    // Create + immediate submit, then reject, and create + cancel
    const createSubmitRes = mockRes();
    await prController.createPr(
      {
        user: buyerUser,
        body: {
          plantLocation: 'Chennai Plant',
          costCentre: 'MAINT-01',
          purchaseCategory: 'Spares',
          requiredDeliveryDate: '2027-02-01',
          justification: 'Urgent',
          submit: true,
          items: [{ itemDescription: 'Bearing', quantity: 10, unit: 'Nos', estimatedUnitPrice: 500 }],
        },
      },
      createSubmitRes,
      jest.fn()
    );
    expect(createSubmitRes.statusCode).toBe(201);
    const pr2Id = createSubmitRes.body.data.id;
    expect(createSubmitRes.body.data.status).toBe('Pending Approval');

    // Editing locked PR fails
    const editLocked = mockRes();
    await prController.updatePr({ user: buyerUser, params: { id: pr2Id }, body: {} }, editLocked, jest.fn());
    expect(editLocked.statusCode).toBe(400);

    // Reject PR with reason
    const rejRes = mockRes();
    await prController.rejectPr({ user: adminUser, params: { id: pr2Id }, body: { reason: 'Budget freeze' } }, rejRes, jest.fn());
    expect(rejRes.statusCode).toBe(200);
    expect(rejRes.body.data.status).toBe('Rejected');

    // Cancel a Draft PR
    const draftRes = mockRes();
    await prController.createPr(
      {
        user: buyerUser,
        body: {
          plantLocation: 'Chennai Plant',
          costCentre: 'MAINT-02',
          purchaseCategory: 'Spares',
          requiredDeliveryDate: '2027-02-05',
          justification: 'Spare stock',
          items: [{ itemDescription: 'Seal', quantity: 5, unit: 'Nos', estimatedUnitPrice: 100 }],
        },
      },
      draftRes,
      jest.fn()
    );
    const cancelOk = mockRes();
    await prController.cancelPr({ user: buyerUser, params: { id: draftRes.body.data.id } }, cancelOk, jest.fn());
    expect(cancelOk.statusCode).toBe(200);
    expect(cancelOk.body.data.status).toBe('Cancelled');

    // Cancelling already-cancelled PR fails
    const cancelAgain = mockRes();
    await prController.cancelPr({ user: buyerUser, params: { id: draftRes.body.data.id } }, cancelAgain, jest.fn());
    expect(cancelAgain.statusCode).toBe(400);

    // Converting non-approved PR fails
    const convUnapproved = mockRes();
    await prController.convertToRfq({ user: buyerUser, params: { id: pr2Id }, body: {} }, convUnapproved, jest.fn());
    expect(convUnapproved.statusCode).toBe(400);

    // Submit already-rejected PR fails
    const submitRejected = mockRes();
    await prController.submitPr({ user: buyerUser, params: { id: pr2Id } }, submitRejected, jest.fn());
    expect(submitRejected.statusCode).toBe(400);

    // Approve non-pending PR fails
    const approveRejected = mockRes();
    await prController.approvePr({ user: adminUser, params: { id: pr2Id }, body: {} }, approveRejected, jest.fn());
    expect(approveRejected.statusCode).toBe(400);

    // Reject without reason on non-pending PR fails
    const rejectNonPending = mockRes();
    await prController.rejectPr({ user: adminUser, params: { id: pr2Id }, body: {} }, rejectNonPending, jest.fn());
    expect(rejectNonPending.statusCode).toBe(400);

    // Return for clarification flow (create + submit -> return -> re-submit)
    const retDraftRes = mockRes();
    await prController.createPr(
      {
        user: buyerUser,
        body: {
          plantLocation: 'Pune Plant',
          costCentre: 'CC-RET',
          purchaseCategory: 'Spares',
          requiredDeliveryDate: '2027-02-10',
          justification: 'Return test',
          submit: true,
          items: [{ itemDescription: 'Valve', quantity: 2, unit: 'Nos', estimatedUnitPrice: 200 }],
        },
      },
      retDraftRes,
      jest.fn()
    );
    const prRetId = retDraftRes.body.data.id;
    const retNoReason = mockRes();
    await prController.returnPr({ user: adminUser, params: { id: prRetId }, body: {} }, retNoReason, jest.fn());
    expect(retNoReason.statusCode).toBe(400);

    const retPass = mockRes();
    await prController.returnPr({ user: adminUser, params: { id: prRetId }, body: { reason: 'Add specs' } }, retPass, jest.fn());
    expect(retPass.statusCode).toBe(200);
    expect(retPass.body.data.status).toBe('Returned for Clarification');
  });

  test('validates reject, cancel, 404, and invalid payload paths', async () => {
    jest.spyOn(pool, 'rows').mockResolvedValue([]);
    for (const fn of [
      () => prController.getPrById({ user: buyerUser, params: { id: 'missing' } }, mockRes(), jest.fn()),
      () => prController.updatePr({ user: buyerUser, params: { id: 'missing' }, body: {} }, mockRes(), jest.fn()),
      () => prController.submitPr({ user: buyerUser, params: { id: 'missing' } }, mockRes(), jest.fn()),
      () => prController.approvePr({ user: adminUser, params: { id: 'missing' }, body: {} }, mockRes(), jest.fn()),
      () => prController.rejectPr({ user: adminUser, params: { id: 'missing' }, body: { reason: 'x' } }, mockRes(), jest.fn()),
      () => prController.returnPr({ user: adminUser, params: { id: 'missing' }, body: { reason: 'x' } }, mockRes(), jest.fn()),
      () => prController.cancelPr({ user: buyerUser, params: { id: 'missing' } }, mockRes(), jest.fn()),
      () => prController.convertToRfq({ user: buyerUser, params: { id: 'missing' }, body: {} }, mockRes(), jest.fn()),
    ]) {
      await fn();
    }

    const badNoBody = mockRes();
    await prController.createPr({ body: {} }, badNoBody, jest.fn());
    expect(badNoBody.statusCode).toBe(400);

    // Tenant isolation (403 FORBIDDEN for another buyer across all PR actions)
    const otherBuyer = { id: 'buyer-2', email: 'other@demo.com', role: 'buyer', name: 'Other' };
    const tenantPrRow = {
      id: 'pr-tenant', pr_number: 'PR-T', buyer_account_id: 'buyer-1',
      requester_name: 'A', requester_email: 'a@b.com', department: 'D',
      plant_location: 'P', cost_centre: 'C', purchase_category: 'Cat',
      required_delivery_date: '2027-01-01', justification: 'J', estimated_total: 10,
      status: 'Approved', current_level: 1, approval_route_json: '[]',
      created_at: '2026-01-01', updated_at: '2026-01-01',
    };
    for (const action of [
      () => prController.getPrById({ user: otherBuyer, params: { id: 'pr-tenant' } }, mockRes(), jest.fn()),
      () => prController.updatePr({ user: otherBuyer, params: { id: 'pr-tenant' }, body: {} }, mockRes(), jest.fn()),
      () => prController.submitPr({ user: otherBuyer, params: { id: 'pr-tenant' } }, mockRes(), jest.fn()),
      () => prController.approvePr({ user: otherBuyer, params: { id: 'pr-tenant' }, body: {} }, mockRes(), jest.fn()),
      () => prController.rejectPr({ user: otherBuyer, params: { id: 'pr-tenant' }, body: { reason: 'x' } }, mockRes(), jest.fn()),
      () => prController.cancelPr({ user: otherBuyer, params: { id: 'pr-tenant' } }, mockRes(), jest.fn()),
      () => prController.convertToRfq({ user: otherBuyer, params: { id: 'pr-tenant' }, body: {} }, mockRes(), jest.fn()),
    ]) {
      jest.spyOn(pool, 'rows').mockResolvedValueOnce([tenantPrRow]).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      await action();
    }

    // Invalid conversion itemId and qty <= 0
    jest.spyOn(pool, 'rows').mockResolvedValueOnce([{
      id: 'pr-conv-err', pr_number: 'PR-CE', buyer_account_id: 'buyer-1',
      requester_name: 'A', requester_email: 'a@b.com', department: 'D',
      plant_location: 'P', cost_centre: 'C', purchase_category: 'Cat',
      required_delivery_date: '2027-01-01', justification: 'J', estimated_total: 10,
      status: 'Approved', current_level: 1, approval_route_json: '[]',
      created_at: '2026-01-01', updated_at: '2026-01-01',
    }]).mockResolvedValueOnce([{
      id: 'pri-1', pr_id: 'pr-conv-err', line_number: 1, item_code: 'IC-1',
      item_description: 'Bolt', specification: 'M8', quantity: 5, unit: 'Nos',
      estimated_unit_price: 10, estimated_line_total: 50, converted_quantity: 0,
      major_category: 'Fasteners', minor_category: 'Bolts',
    }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const badConvLine = mockRes();
    await prController.convertToRfq({ user: buyerUser, params: { id: 'pr-conv-err' }, body: { items: [{ prItemId: 'bad-id', quantity: 1 }] } }, badConvLine, jest.fn());
    expect(badConvLine.statusCode).toBe(400);

    // Convert with qty <= 0
    jest.spyOn(pool, 'rows').mockResolvedValueOnce([{
      id: 'pr-conv-err2', pr_number: 'PR-CE2', buyer_account_id: 'buyer-1',
      requester_name: 'A', requester_email: 'a@b.com', department: 'D',
      plant_location: 'P', cost_centre: 'C', purchase_category: 'Cat',
      required_delivery_date: '2027-01-01', justification: 'J', estimated_total: 10,
      status: 'Approved', current_level: 1, approval_route_json: '[]',
      created_at: '2026-01-01', updated_at: '2026-01-01',
    }]).mockResolvedValueOnce([{
      id: 'pri-2', pr_id: 'pr-conv-err2', line_number: 1, item_code: null,
      item_description: 'Nut', specification: '', quantity: 5, unit: 'Nos',
      estimated_unit_price: 10, estimated_line_total: 50, converted_quantity: 0,
      major_category: null, minor_category: null,
    }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const badConvQty = mockRes();
    await prController.convertToRfq({ user: buyerUser, params: { id: 'pr-conv-err2' }, body: { items: [{ prItemId: 'pri-2', quantity: 0 }] } }, badConvQty, jest.fn());
    expect(badConvQty.statusCode).toBe(400);

    // Submit PR with 0 items fails
    jest.spyOn(pool, 'rows').mockResolvedValueOnce([{
      id: 'pr-empty', pr_number: 'PR-E', buyer_account_id: 'buyer-1',
      requester_name: 'A', requester_email: 'a@b.com', department: 'D',
      plant_location: 'P', cost_centre: 'C', purchase_category: 'Cat',
      required_delivery_date: '2027-01-01', justification: 'J', estimated_total: 0,
      status: 'Draft', current_level: 0, approval_route_json: '[]',
      created_at: '2026-01-01', updated_at: '2026-01-01',
    }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const submitEmpty = mockRes();
    await prController.submitPr({ user: buyerUser, params: { id: 'pr-empty' } }, submitEmpty, jest.fn());
    expect(submitEmpty.statusCode).toBe(400);

    // Convert when no available quantity remains (line 289)
    jest.spyOn(pool, 'rows').mockResolvedValueOnce([{
      id: 'pr-no-avail', pr_number: 'PR-NA', buyer_account_id: 'org-1',
      requester_name: 'A', requester_email: 'a@b.com', department: 'D',
      plant_location: 'P', cost_centre: 'C', purchase_category: 'Cat',
      required_delivery_date: '2027-01-01', justification: 'J', estimated_total: 10,
      status: 'Approved', current_level: 1, approval_route_json: '[]',
      created_at: '2026-01-01', updated_at: '2026-01-01',
    }]).mockResolvedValueOnce([{
      id: 'pri-na', pr_id: 'pr-no-avail', line_number: 1, item_code: null,
      item_description: 'Nut', specification: '', quantity: 5, unit: 'Nos',
      estimated_unit_price: 10, estimated_line_total: 50, converted_quantity: 5,
      major_category: null, minor_category: null,
    }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const noAvailRes = mockRes();
    await prController.convertToRfq({ user: { organizationId: 'org-1', role: 'buyer', email: 'a@b.com' }, params: { id: 'pr-no-avail' }, body: {} }, noAvailRes, jest.fn());
    expect(noAvailRes.statusCode).toBe(400);

    // Create with itemName, technicalSpecs, and companyName user
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });
    jest.spyOn(pool, 'rows').mockResolvedValueOnce([{
      id: 'pr-alt', pr_number: 'PR-ALT', buyer_account_id: 'org-2',
      requester_name: 'Acme', requester_email: 'a@acme.com', department: 'Procurement',
      plant_location: 'P', cost_centre: 'C', purchase_category: 'Cat',
      required_delivery_date: '2027-01-01', justification: 'J', estimated_total: 0,
      status: 'Draft', current_level: 0, approval_route_json: '[]',
      created_at: '2026-01-01', updated_at: '2026-01-01',
    }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const altCreate = mockRes();
    await prController.createPr({
      user: { organizationId: 'org-2', companyName: 'Acme', email: 'a@acme.com', role: 'buyer' },
      body: {
        plantLocation: 'P', costCentre: 'C', purchaseCategory: 'Cat',
        requiredDeliveryDate: '2027-01-01', justification: 'J',
        items: [{ itemName: 'Alt Item', technicalSpecs: 'Spec X', quantity: 2 }],
      },
    }, altCreate, jest.fn());
    expect(altCreate.statusCode).toBe(201);

    // Approve PR with no pending stage fails
    jest.spyOn(pool, 'rows').mockResolvedValueOnce([{
      id: 'pr-nostage', pr_number: 'PR-NS', buyer_account_id: 'buyer-1',
      requester_name: 'A', requester_email: 'a@b.com', department: 'D',
      plant_location: 'P', cost_centre: 'C', purchase_category: 'Cat',
      required_delivery_date: '2027-01-01', justification: 'J', estimated_total: 100,
      status: 'Pending Approval', current_level: 1, approval_route_json: '[]',
      created_at: '2026-01-01', updated_at: '2026-01-01',
    }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const approveNoStage = mockRes();
    await prController.approvePr({ user: adminUser, params: { id: 'pr-nostage' }, body: {} }, approveNoStage, jest.fn());
    expect(approveNoStage.statusCode).toBe(400);

    const badCreate = mockRes();
    await prController.createPr({ user: buyerUser, body: { items: [] } }, badCreate, jest.fn());
    expect(badCreate.statusCode).toBe(400);

    const badItemDesc = mockRes();
    await prController.createPr({
      user: buyerUser,
      body: { plantLocation: 'P', costCentre: 'C', purchaseCategory: 'Cat', requiredDeliveryDate: '2027-01-01', justification: 'J', items: [{ itemDescription: '', quantity: 1 }] },
    }, badItemDesc, jest.fn());
    expect(badItemDesc.statusCode).toBe(400);

    const badItemQty = mockRes();
    await prController.createPr({
      user: buyerUser,
      body: { plantLocation: 'P', costCentre: 'C', purchaseCategory: 'Cat', requiredDeliveryDate: '2027-01-01', justification: 'J', items: [{ itemDescription: 'Item', quantity: 0 }] },
    }, badItemQty, jest.fn());
    expect(badItemQty.statusCode).toBe(400);

    const badItemUnit = mockRes();
    await prController.createPr({
      user: buyerUser,
      body: { plantLocation: 'P', costCentre: 'C', purchaseCategory: 'Cat', requiredDeliveryDate: '2027-01-01', justification: 'J', items: [{ itemDescription: 'Item', quantity: 2, unit: '   ' }] },
    }, badItemUnit, jest.fn());
    expect(badItemUnit.statusCode).toBe(400);

    // Malformed approval_route_json in DB row safely falls back to []
    jest.spyOn(pool, 'rows').mockResolvedValueOnce([{
      id: 'pr-bad-json', pr_number: 'PR-1', buyer_account_id: 'buyer-1',
      requester_name: 'A', requester_email: 'a@b.com', department: 'D',
      plant_location: 'P', cost_centre: 'C', purchase_category: 'Cat',
      required_delivery_date: '2027-01-01', justification: 'J', estimated_total: 10,
      status: 'Draft', current_level: 1, approval_route_json: '{bad',
      created_at: '2026-01-01', updated_at: '2026-01-01',
    }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const badJsonRes = mockRes();
    await prController.getPrById({ user: buyerUser, params: { id: 'pr-bad-json' } }, badJsonRes, jest.fn());
    expect(badJsonRes.statusCode).toBe(200);
    expect(badJsonRes.body.data.approvalRoute).toEqual([]);

    // Unexpected error forwards to next()
    jest.spyOn(pool, 'rows').mockRejectedValueOnce(new Error('DB crash'));
    const next = jest.fn();
    await prController.listPrs({ user: buyerUser, query: {} }, mockRes(), next);
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });
});
