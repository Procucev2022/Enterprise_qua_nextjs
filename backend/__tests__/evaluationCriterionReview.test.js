const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const request = require('supertest');
const pool = require('../src/db/pool');
const d1Bridge = require('../src/db/d1Bridge');
const domainQueries = require('../src/db/domainQueries');
const storeService = require('../src/services/storeService');
const evaluationEvidenceQueries = require('../src/db/evaluationEvidenceQueries');
const evaluationController = require('../src/controllers/evaluationController');
const evaluationRoutes = require('../src/routes/evaluations');

function createControllerApp(user) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = user;
    next();
  });
  app.patch('/api/evaluations/:id/criteria/:refId/review', evaluationController.reviewCriterionRemark);
  app.get('/api/evaluations', evaluationController.getEvaluations);
  app.get('/api/evaluations/requests', evaluationController.getEvaluationRequests);
  app.post('/api/evaluations', evaluationController.createEvaluation);
  app.use((err, _req, res, _next) => {
    res.status(500).json({ success: false, error: err.message });
  });
  return app;
}

describe('0067 criterion reviews migration & dual-DB helpers', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('0067 D1 migration creates tables and indexes used by query plans', () => {
    const db = new DatabaseSync(':memory:');
    const sql = fs.readFileSync(
      path.resolve(__dirname, '../src/db/migrations/0067_vendor_evaluation_criterion_reviews.d1.sql'),
      'utf8'
    );
    db.exec(sql);

    const reviewPlan = db
      .prepare("EXPLAIN QUERY PLAN SELECT * FROM vendor_evaluation_criterion_reviews WHERE evaluation_id = 'eval_1'")
      .all();
    expect(reviewPlan.some((r) => String(r.detail).includes('idx_eval_criterion_reviews_eval_id'))).toBe(true);

    const auditPlan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT * FROM vendor_evaluation_criterion_review_audit WHERE evaluation_id = 'eval_1' AND ref_id = 'M1-Q1' ORDER BY created_at DESC"
      )
      .all();
    expect(auditPlan.some((r) => String(r.detail).includes('idx_eval_criterion_review_audit_eval_ref'))).toBe(true);

    db.close();
  });

  test('evaluationEvidenceQueries reads normalized .rows and handles D1 batch rollback & PG fallback', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (sql.includes('FROM evaluations WHERE id =')) {
        return { rows: [{ raw: JSON.stringify({ id: 'eval_1', overallScore: 5 }) }], results: [] };
      }
      if (sql.includes('FROM vendor_evaluation_criterion_reviews WHERE evaluation_id =')) {
        return {
          rows: [
            {
              evaluation_id: 'eval_1',
              ref_id: 'M1-Q1',
              vendor_remarks: 'Approved addendum attached',
              remark_status: 'APPROVED',
              original_ai_raw_score: 4,
              original_ai_weighted_score: 5,
              manual_override_raw_score: 5,
              manual_override_weighted_score: 6.25,
            },
          ],
          results: [],
        };
      }
      if (sql.includes('FROM vendor_evaluation_criterion_reviews WHERE evaluation_id IN')) {
        return {
          rows: [
            {
              evaluation_id: 'eval_1',
              ref_id: 'M1-Q1',
              vendor_remarks: 'Net 60 addendum',
              remark_status: 'PENDING_REVIEW',
            },
          ],
        };
      }
      if (sql.includes('FROM vendor_evaluation_documents WHERE evaluation_id IN')) {
        return {
          rows: [
            {
              doc_id: 'doc_1',
              evaluation_id: 'eval_1',
              filename: 'payment.pdf',
              mime_type: 'application/pdf',
              size_bytes: 1234,
              storage_key: 'doc_1',
              storage_provider: 'r2',
            },
          ],
        };
      }
      return { rows: [] };
    });

    const evalRow = await evaluationEvidenceQueries.getEvaluationById('eval_1');
    expect(evalRow.id).toBe('eval_1');

    const reviews = await evaluationEvidenceQueries.getCriterionReviewsForEvaluation('eval_1');
    expect(reviews['M1-Q1'].remark_status).toBe('APPROVED');
    expect(reviews['M1-Q1'].manual_override_weighted_score).toBe(6.25);

    const byIds = await evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds(['eval_1']);
    expect(byIds.get('eval_1')['M1-Q1'].vendor_remarks).toBe('Net 60 addendum');

    const docsByIds = await evaluationEvidenceQueries.getEvaluationDocumentsByEvaluationIds(['eval_1']);
    expect(docsByIds.get('eval_1')[0].storage_available).toBe(true);

    // D1 batch happy path
    const fakeD1 = { prepare: jest.fn(), batch: jest.fn() };
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(fakeD1);
    const batchSpy = jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([]);
    await evaluationEvidenceQueries.upsertCriterionReviewAndAudit({
      review: { evaluation_id: 'eval_1', ref_id: 'M1-Q1', vendor_remarks: 'ok', remark_status: 'APPROVED' },
      audit: { evaluation_id: 'eval_1', ref_id: 'M1-Q1', action: 'APPROVE', new_raw_score: 5 },
    });
    expect(batchSpy).toHaveBeenCalledTimes(1);

    // D1 batch failure logs and rethrows
    batchSpy.mockRejectedValueOnce(new Error('D1 constraint error'));
    await expect(
      evaluationEvidenceQueries.upsertCriterionReviewAndAudit({
        review: { evaluation_id: 'eval_1', ref_id: 'M1-Q1', vendor_remarks: 'ok', remark_status: 'APPROVED' },
        audit: { evaluation_id: 'eval_1', ref_id: 'M1-Q1', action: 'APPROVE' },
      })
    ).rejects.toThrow('D1 constraint error');

    // PG sequential fallback when no D1 binding
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    await evaluationEvidenceQueries.upsertCriterionReviewAndAudit({
      review: { evaluation_id: 'eval_1', ref_id: 'M1-Q1', vendor_remarks: 'pg', remark_status: 'APPROVED' },
      audit: { evaluation_id: 'eval_1', ref_id: 'M1-Q1', action: 'APPROVE' },
    });
  });

  test('evaluationEvidenceQueries returns empty defaults when input empty', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const querySpy = jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });
    expect(await evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds([])).toEqual(new Map());
    expect(await evaluationEvidenceQueries.getEvaluationDocumentsByEvaluationIds([])).toEqual(new Map());
    expect(await evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds([123, null, '   '])).toEqual(new Map());
    expect(querySpy).not.toHaveBeenCalled();

    // Non-string/blank/duplicate IDs stripped and batch capped at 100
    await evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds([123, null, '   ', ' eval_1 ', 'eval_1']);
    expect(querySpy).toHaveBeenLastCalledWith(
      expect.stringContaining('IN ($1)'),
      ['eval_1'],
      expect.any(Object)
    );
    const many = Array.from({ length: 105 }, (_, i) => `eval_${i}`);
    await evaluationEvidenceQueries.getEvaluationDocumentsByEvaluationIds(many);
    expect(querySpy.mock.calls[querySpy.mock.calls.length - 1][1]).toHaveLength(100);
    await evaluationEvidenceQueries.getLatestRunsByEvaluationIds(['eval_1']);
    await evaluationEvidenceQueries.getLatestRunsByEvaluationIds();
    await evaluationEvidenceQueries.getEvaluationDocumentsByEvaluationIds();
    await evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds();

    querySpy.mockResolvedValueOnce({ rows: [{ doc_id: 'no_eval', filename: 'x.pdf' }] });
    expect((await evaluationEvidenceQueries.getEvaluationDocumentsByEvaluationIds(['eval_1'])).size).toBe(0);
    querySpy.mockResolvedValueOnce({ rows: [null] });
    expect((await evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds(['eval_1'])).size).toBe(0);

    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    expect(await evaluationEvidenceQueries.getLatestRunsByEvaluationIds(['eval_1'])).toEqual(new Map());
    expect(await evaluationEvidenceQueries.getEvaluationDocumentsByEvaluationIds(['eval_1'])).toEqual(new Map());
    expect(await evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds(['eval_1'])).toEqual(new Map());
    expect(await evaluationEvidenceQueries.upsertCriterionReviewAndAudit({ review: { evaluation_id: 'e1', ref_id: 'M1-Q1' } })).toEqual({ evaluation_id: 'e1', ref_id: 'M1-Q1' });
    expect(evaluationEvidenceQueries.normalizeCriterionReviewRow(null)).toBeNull();
  });
});

describe('PATCH /api/evaluations/:id/criteria/:refId/review', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('route file registers PATCH /:id/criteria/:refId/review', () => {
    const patchLayer = evaluationRoutes.stack.find(
      (layer) => layer.route && layer.route.path === '/:id/criteria/:refId/review' && layer.route.methods.patch
    );
    expect(patchLayer).toBeTruthy();
  });

  test('returns 403 for vendor and buyer roles', async () => {
    for (const role of ['vendor', 'buyer']) {
      const app = createControllerApp({ role, email: `${role}@example.com`, name: role });
      const res = await request(app)
        .patch('/api/evaluations/eval_1/criteria/M1-Q1/review')
        .send({ action: 'APPROVE', new_raw_score: 5 });
      expect(res.status).toBe(403);
    }
  });

  test('validates action, refId, reject note requirement, and numeric score bounds (400)', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationById').mockResolvedValue({
      id: 'eval_1',
      overallScore: 5,
      moduleScores: {},
      questionBreakdown: [{ refId: 'M1-Q1', score: 4, weightedScore: 5, remarks: 'Signed addendum' }],
    });
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValue(null);
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsForEvaluation').mockResolvedValue({});

    const app = createControllerApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });

    expect(
      (await request(app).patch('/api/evaluations/eval_1/criteria/M1-Q1/review').send({ action: 'INVALID' })).status
    ).toBe(400);

    expect(
      (await request(app).patch('/api/evaluations/eval_1/criteria/M1-Q1/review').send({ action: 'REJECT', reviewer_note: '   ' })).status
    ).toBe(400);

    expect(
      (await request(app).patch('/api/evaluations/eval_1/criteria/M1-Q1/review').send({ action: 'UPDATE_SCORE' })).status
    ).toBe(400);

    expect(
      (await request(app).patch('/api/evaluations/eval_1/criteria/M1-Q1/review').send({ action: 'APPROVE', new_raw_score: -1 })).status
    ).toBe(400);

    expect(
      (await request(app).patch('/api/evaluations/eval_1/criteria/M1-Q1/review').send({ action: 'APPROVE', new_raw_score: 5.5 })).status
    ).toBe(400);

    expect(
      (await request(app).patch('/api/evaluations/eval_1/criteria/M1-Q1/review').send({ action: 'APPROVE', new_raw_score: 'NaN' })).status
    ).toBe(400);

    expect(
      (await request(app).patch('/api/evaluations/eval_1/criteria/M9-Q9/review').send({ action: 'APPROVE', new_raw_score: 5 })).status
    ).toBe(400);
  });

  test('returns 404 when evaluation does not exist', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationById').mockResolvedValue(null);
    storeService.evaluations = [];

    const app = createControllerApp({ role: 'category_manager', email: 'cm@procucev.com', name: 'CM' });
    const res = await request(app)
      .patch('/api/evaluations/eval_missing/criteria/M1-Q1/review')
      .send({ action: 'APPROVE', new_raw_score: 5 });
    expect(res.status).toBe(404);
  });

  test('APPROVE upgrades M1-Q1 from 4.0 -> 5.0 (5.00 -> 6.25) and preserves AI baseline & original_overall_score', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationById').mockResolvedValue({
      id: 'eval_verified',
      vendorId: 'vend_1',
      email: 'sales@veera.com',
      overallScore: 5,
      moduleScores: {
        commercial: { score: 1, maxScore: 5, weight: 25, weightedScore: 5 },
      },
      questionBreakdown: [
        { refId: 'M1-Q1', pillarId: 'M1', score: 4, weightedScore: 5, remarks: 'Net 60 addendum signed by CFO' },
      ],
    });
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValue({
      run_id: 'run_1',
      rubric_version: 'v1.0',
      threshold_config_version: 'v1.0',
      evidence: [
        { ref_id: 'M1-Q1', module: 'M1', raw_score: 4, weighted_score: 5, match_status: 'VERIFIED_MATCH' },
      ],
      overrides: {},
    });
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsForEvaluation').mockResolvedValue({});
    const upsertReviewSpy = jest
      .spyOn(evaluationEvidenceQueries, 'upsertCriterionReviewAndAudit')
      .mockImplementation(async ({ review }) => review);
    const upsertEvalSpy = jest.spyOn(domainQueries, 'upsertEvaluationInDB').mockResolvedValue({});
    jest.spyOn(storeService, 'getVendorById').mockReturnValue({ id: 'vend_1', evaluationScore: 5 });
    jest.spyOn(domainQueries, 'upsertVendorInDB').mockResolvedValue({});
    const auditSpy = jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});

    const app = createControllerApp({ role: 'category_manager', id: 'u_cm_1', email: 'cm@procucev.com', name: 'Priya CM' });
    const res = await request(app)
      .patch('/api/evaluations/eval_verified/criteria/M1-Q1/review')
      .send({ action: 'APPROVE', new_raw_score: 5, reviewer_note: 'Confirmed Net 60 addendum PDF' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.overallScore).toBe(6.25);
    expect(res.body.data.original_overall_score).toBe(5);
    expect(res.body.data.moduleScores.commercial.weightedScore).toBe(6.25);
    expect(res.body.data.criterionReview.remark_status).toBe('APPROVED');
    expect(res.body.data.criterionReview.original_ai_raw_score).toBe(4);
    expect(res.body.data.criterionReview.original_ai_weighted_score).toBe(5);
    expect(res.body.data.criterionReview.manual_override_raw_score).toBe(5);
    expect(res.body.data.criterionReview.manual_override_weighted_score).toBe(6.25);
    expect(res.body.data.criterionReview.vendor_remarks).toBe('Net 60 addendum signed by CFO');
    expect(upsertReviewSpy).toHaveBeenCalledTimes(1);
    expect(upsertEvalSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy).toHaveBeenCalledTimes(1);
  });

  test('legacy 2.31% record safeguard never sums unverified 5.0 dropdown claims', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationById').mockResolvedValue({
      id: 'eval_legacy',
      vendorId: 'vend_legacy',
      overallScore: 2.31,
      moduleScores: {},
      questionBreakdown: [
        { refId: 'M1-Q1', pillarId: 'M1', score: 4, weightedScore: 5, remarks: 'Signed Net 60 letter' },
        { refId: 'M1-Q2', pillarId: 'M1', score: 5, weightedScore: 6.25, remarks: '' },
        { refId: 'M1-Q3', pillarId: 'M1', score: 5, weightedScore: 6.25, remarks: '' },
        { refId: 'M3-Q1', pillarId: 'M3', score: 5, weightedScore: 5, remarks: '' },
      ],
    });
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValue(null);
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsForEvaluation').mockResolvedValue({});
    jest.spyOn(evaluationEvidenceQueries, 'upsertCriterionReviewAndAudit').mockImplementation(async ({ review }) => review);
    jest.spyOn(domainQueries, 'upsertEvaluationInDB').mockResolvedValue({});
    jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);

    const app = createControllerApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });
    const res = await request(app)
      .patch('/api/evaluations/eval_legacy/criteria/M1-Q1/review')
      .send({ action: 'APPROVE', new_raw_score: 5, reviewer_note: 'Manually verified M1-Q1 only' });

    expect(res.status).toBe(200);
    expect(res.body.data.overallScore).toBe(6.25);
    expect(res.body.data.original_overall_score).toBe(2.31);
    expect(res.body.data.moduleScores.commercial.weightedScore).toBe(6.25);
    expect(res.body.data.moduleScores.quality.weightedScore).toBe(0);
  });

  test('REJECT saves reviewer_note and reverts unoverridden criterion to verified AI baseline', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationById').mockResolvedValue({
      id: 'eval_reject',
      vendorId: 'vend_1',
      overallScore: 6.25,
      moduleScores: {},
      questionBreakdown: [
        { refId: 'M1-Q1', pillarId: 'M1', score: 5, weightedScore: 6.25, remarks: 'Verbal promise only' },
      ],
    });
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValue({
      run_id: 'run_1',
      rubric_version: 'v1.0',
      threshold_config_version: 'v1.0',
      evidence: [
        { ref_id: 'M1-Q1', module: 'M1', raw_score: 4, weighted_score: 5, match_status: 'VERIFIED_MATCH' },
      ],
      overrides: {},
    });
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsForEvaluation').mockResolvedValue({});
    jest.spyOn(evaluationEvidenceQueries, 'upsertCriterionReviewAndAudit').mockImplementation(async ({ review }) => review);
    jest.spyOn(domainQueries, 'upsertEvaluationInDB').mockResolvedValue({});
    jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);

    const app = createControllerApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });
    const res = await request(app)
      .patch('/api/evaluations/eval_reject/criteria/M1-Q1/review')
      .send({ action: 'REJECT', reviewer_note: 'No signed document attached for Net 60.' });

    expect(res.status).toBe(200);
    expect(res.body.data.criterionReview.remark_status).toBe('REJECTED');
    expect(res.body.data.criterionReview.reviewer_note).toBe('No signed document attached for Net 60.');
    expect(res.body.data.criterionReview.manual_override_raw_score).toBeNull();
    expect(res.body.data.overallScore).toBe(5);
  });

  test('UPDATE_SCORE accepts float score between 0 and 5', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationById').mockResolvedValue({
      id: 'eval_float',
      overallScore: 0,
      moduleScores: {},
      questionBreakdown: [{ refId: 'M1-Q1', pillarId: 'M1', score: 0, weightedScore: 0, remarks: 'Net 45 terms' }],
    });
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValue(null);
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsForEvaluation').mockResolvedValue({});
    jest.spyOn(evaluationEvidenceQueries, 'upsertCriterionReviewAndAudit').mockImplementation(async ({ review }) => review);
    jest.spyOn(domainQueries, 'upsertEvaluationInDB').mockResolvedValue({});
    jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);

    const app = createControllerApp({ role: 'category_manager', email: 'cm@procucev.com', name: 'CM' });
    const res = await request(app)
      .patch('/api/evaluations/eval_float/criteria/M1-Q1/review')
      .send({ action: 'UPDATE_SCORE', new_raw_score: 4.5, reviewer_note: 'Net 45 credit granted' });

    expect(res.status).toBe(200);
    expect(res.body.data.overallScore).toBe(5.63);
    expect(res.body.data.criterionReview.remark_status).toBe('APPROVED');
  });

  test('POST /api/evaluations persists vendor_remarks verbatim and sets PENDING_REVIEW', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_1',
      name: 'Veera Solutions Pvt LTD',
      email: 'sales@veera.com',
    });
    const createSpy = jest.spyOn(storeService, 'createEvaluationDurably').mockImplementation(async (p) => ({
      id: 'eval_saved',
      ...p,
    }));

    const app = createControllerApp({ role: 'vendor', email: 'sales@veera.com', name: 'Veera' });
    const res = await request(app)
      .post('/api/evaluations')
      .send({
        documents: [{ name: 'payment.pdf', type: 'Commercial Payment Terms' }],
        questionBreakdown: [
          { refId: 'M1-Q1', pillarId: 'M1', score: 5, weightedScore: 6.25, remarks: 'Signed CFO addendum for Net 60' },
          { refId: 'M1-Q2', pillarId: 'M1', score: 1, weightedScore: 1.25, remarks: '' },
        ],
      });

    expect(res.status).toBe(201);
    const savedPayload = createSpy.mock.calls[0][0];
    expect(savedPayload.questionBreakdown[0].vendor_remarks).toBe('Signed CFO addendum for Net 60');
    expect(savedPayload.questionBreakdown[0].remark_status).toBe('PENDING_REVIEW');
    expect(savedPayload.questionBreakdown[1].remark_status).toBe('NONE');
  });

  test('covers review edge branches: override baseline, existing review, vendor email sync, error paths, and GET enrichment', async () => {
    const mockEval = {
      id: 'eval_edge',
      vendorId: 'vend_edge',
      email: 'edge@vendor.com',
      overallScore: 5,
      original_overall_score: 4,
      moduleScores: {},
      questionBreakdown: [
        null,
        { refId: 'M1-Q1', pillarId: 'M1', score: 4, weightedScore: 5, attachmentName: 'pay.pdf', remarks: 'Edge remark' },
      ],
    };

    // 1. hasStorage=false in-memory path + existing criterion review + APPROVE without new_raw_score
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    storeService.evaluations = [
      {
        ...mockEval,
        evidenceRun: {
          rubric_version: 'v1.0',
          threshold_config_version: 'v1.0',
          criteria_results: [{ ref_id: 'M1-Q1', module: 'M1', raw_score: 4, weighted_score: 5, match_status: 'VERIFIED_MATCH' }],
          overrides: { 'M1-Q1': { overridden_score: 4 } },
        },
        criterionReviews: {
          'M1-Q1': {
            vendor_remarks: 'Existing vendor remark',
            remark_status: 'APPROVED',
            original_ai_raw_score: 3,
            original_ai_weighted_score: 3.75,
            manual_override_raw_score: 4,
            manual_override_weighted_score: 5,
          },
        },
      },
    ];
    const adminApp = createControllerApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });
    const inMemRes = await request(adminApp)
      .patch('/api/evaluations/eval_edge/criteria/M1-Q1/review')
      .send({ action: 'APPROVE', reviewer_note: 'Confirmed again' });
    expect(inMemRes.status).toBe(200);
    expect(inMemRes.body.data.original_overall_score).toBe(4);
    expect(inMemRes.body.data.criterionReview.vendor_remarks).toBe('Existing vendor remark');

    // 2. hasStorage=true with REJECT + explicit score + vendor email DB fallback + vendor sync throw caught
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationById').mockResolvedValue(mockEval);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockRejectedValueOnce(new Error('run err'));
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsForEvaluation').mockRejectedValueOnce(new Error('rev err'));
    jest.spyOn(evaluationEvidenceQueries, 'upsertCriterionReviewAndAudit').mockImplementation(async ({ review }) => review);
    jest.spyOn(domainQueries, 'upsertEvaluationInDB').mockResolvedValue({});
    jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
    jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue({ id: 'vend_edge', email: 'edge@vendor.com' });
    jest.spyOn(domainQueries, 'upsertVendorInDB').mockRejectedValueOnce(new Error('sync err'));
    const rejWithScore = await request(adminApp)
      .patch('/api/evaluations/eval_edge/criteria/M1-Q1/review')
      .send({ action: 'REJECT', new_raw_score: 2, reviewer_note: 'Downgraded to Net 15' });
    expect(rejWithScore.status).toBe(200);
    expect(rejWithScore.body.data.overallScore).toBe(2.5);

    // 3. Direct controller call for missing id/refId (400) and unexpected DB throw (next(err) -> 500)
    const missingReq = { user: { role: 'admin' }, params: { id: '', refId: '' }, body: {} };
    const missingRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await evaluationController.reviewCriterionRemark(missingReq, missingRes, jest.fn());
    expect(missingRes.status).toHaveBeenCalledWith(400);

    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationById').mockRejectedValueOnce(new Error('DB boom'));
    const errRes = await request(adminApp)
      .patch('/api/evaluations/eval_edge/criteria/M1-Q1/review')
      .send({ action: 'APPROVE', new_raw_score: 5 });
    expect(errRes.status).toBe(500);

    // 4. GET /api/evaluations & GET /api/evaluations/requests enrich docs & criterionReviews (and handle query errors)
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([mockEval]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValue(
      new Map([['eval_edge', { run_id: 'r1', verified_overall_score: 5, evidence_coverage_pct: 4.17, identity_status: 'MATCHED' }]])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockResolvedValue(
      new Map([
        ['eval_edge', { 'M1-Q1': { evaluation_id: 'eval_edge', ref_id: 'M1-Q1', vendor_remarks: 'Net 60', remark_status: 'APPROVED', reviewer_note: 'ok' } }],
      ])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockResolvedValue(
      new Map([['eval_edge', [{ doc_id: 'd1', filename: 'pay.pdf', storage_available: true }]]])
    );
    const listRes = await request(adminApp).get('/api/evaluations');
    expect(listRes.status).toBe(200);
    expect(listRes.body.data[0].criterionReviews['M1-Q1'].remark_status).toBe('APPROVED');
    expect(listRes.body.data[0].questionBreakdown[1].storage_available).toBe(true);
    expect(listRes.body.data[0].evidenceRun.uploaded_documents).toHaveLength(1);

    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockRejectedValueOnce(new Error('rev fail'));
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockRejectedValueOnce(new Error('doc fail'));
    const listFallbackRes = await request(adminApp).get('/api/evaluations');
    expect(listFallbackRes.status).toBe(200);

    // 5. GET /api/evaluations/requests enriches reviews & docs AND catches errors cleanly
    const evaluation360Queries = require('../src/db/evaluation360Queries');
    jest.spyOn(evaluation360Queries, 'getEvaluationRequestedVendorsFromDB').mockResolvedValue([]);
    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValue({ accounts: [] });
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([mockEval]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValue(
      new Map([['eval_edge', { run_id: 'r1', verified_overall_score: 5, evidence_coverage_pct: 4.17, identity_status: 'MATCHED' }]])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockResolvedValue(
      new Map([['eval_edge', { 'M1-Q1': { evaluation_id: 'eval_edge', ref_id: 'M1-Q1', vendor_remarks: 'Net 60', remark_status: 'APPROVED' } }]])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockResolvedValue(
      new Map([['eval_edge', [{ doc_id: 'd1', filename: 'pay.pdf', storage_available: true }]]])
    );
    const reqsRes = await request(adminApp).get('/api/evaluations/requests');
    expect(reqsRes.status).toBe(200);
    expect(reqsRes.body.data[0].criterionReviews['M1-Q1'].remark_status).toBe('APPROVED');

    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockRejectedValueOnce(new Error('r err'));
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockRejectedValueOnce(new Error('d err'));
    const reqsFallback = await request(adminApp).get('/api/evaluations/requests');
    expect(reqsFallback.status).toBe(200);

    // 6. Direct controller calls cover fallback branches for validation, missing eval fields, and vendor array sync
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationById').mockResolvedValue({
      id: 'eval_no_bd',
      vendorId: 'vend_arr',
      email: 'arr@vendor.com',
      overallScore: 0,
    });
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValue({
      run_id: 'r_empty',
      rubric_version: 'v1.0',
      threshold_config_version: 'v1.0',
    });
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsForEvaluation').mockResolvedValue({});
    jest.spyOn(evaluationEvidenceQueries, 'upsertCriterionReviewAndAudit').mockImplementation(async ({ review }) => review);
    jest.spyOn(domainQueries, 'upsertEvaluationInDB').mockResolvedValue({});
    jest.spyOn(storeService, 'getVendorById').mockReturnValue({ id: 'vend_arr' });
    jest.spyOn(domainQueries, 'upsertVendorInDB').mockResolvedValue({});
    storeService.vendors = [{ id: 'vend_arr', evaluationScore: 0 }];
    const arrRes = await request(adminApp)
      .patch('/api/evaluations/eval_no_bd/criteria/M1-Q1/review')
      .send({ action: 'APPROVE', new_raw_score: 5 });
    expect(arrRes.status).toBe(200);
    expect(storeService.vendors[0].evaluationScore).toBe(6.25);

    // Non-object breakdown item + doc missing/duplicate filename + vendor_remarks string branch
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([
      {
        id: 'eval_mix',
        overallScore: 0,
        questionBreakdown: [
          null,
          { refId: 'M1-Q1', vendor_remarks: 'VR', attachmentName: 'dup.pdf', score: 0, weightedScore: 0 },
          { refId: 'M1-Q2', remarks: 'R2', score: 0, weightedScore: 0 },
          { refId: 'M1-Q3', remarks: '', score: 0, weightedScore: 0 },
        ],
      },
      null,
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockResolvedValue(
      new Map([
        ['eval_mix', [
          { doc_id: 'd1', filename: 'dup.pdf', storage_available: false },
          { doc_id: 'd2', filename: 'dup.pdf', storage_available: true },
          { doc_id: 'd3', storage_available: false },
        ]],
      ])
    );
    const mixRes = await request(adminApp).get('/api/evaluations');
    expect(mixRes.status).toBe(200);

    // POST /api/evaluations handles null/non-object breakdown items cleanly
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({ id: 'v1', name: 'V1', email: 'v@v.com' });
    jest.spyOn(storeService, 'createEvaluationDurably').mockImplementation(async (p) => ({ id: 'eval_null_item', ...p }));
    const vendorApp = createControllerApp({ role: 'vendor', email: 'v@v.com', name: 'V1' });
    const postMix = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        documents: [{ name: 'd.pdf', type: 'T' }],
        questionBreakdown: [null, { refId: 'M1-Q1', vendor_remarks: 'Explicit VR', remark_status: 'APPROVED' }],
      });
    expect(postMix.status).toBe(201);

    // N/A row excluded from denominator on GET & review, then re-added when Admin enters numeric override
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const evalWithNA = {
      id: 'eval_na_override',
      vendorId: 'vend_na_ov',
      email: 'naov@vendor.com',
      overallScore: 0,
      not_applicable_ref_ids: ['M1-Q1'],
      moduleScores: {},
      questionBreakdown: [
        { refId: 'M1-Q1', pillarId: 'M1', score: 0, weightedScore: 0, is_not_applicable: true, compliance_status: 'NOT_APPLICABLE', remarks: 'N/A initially' },
        { refId: 'M1-Q2', pillarId: 'M1', score: 5, weightedScore: 6.25, attachmentName: 'q2.pdf', remarks: '' },
      ],
    };
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationById').mockResolvedValue(evalWithNA);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValue({
      run_id: 'r_na_ov',
      rubric_version: 'v1.0',
      threshold_config_version: 'v1.0',
      evidence: [
        { ref_id: 'M1-Q1', module: 'M1', is_not_applicable: true, match_status: 'NOT_APPLICABLE', raw_score: null, weighted_score: 0 },
        { ref_id: 'M1-Q2', module: 'M1', match_status: 'VERIFIED_MATCH', raw_score: 5, weighted_score: 6.25, max_weight: 6.25 },
      ],
      overrides: {},
    });
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsForEvaluation').mockResolvedValue({});
    jest.spyOn(evaluationEvidenceQueries, 'upsertCriterionReviewAndAudit').mockImplementation(async ({ review }) => review);
    jest.spyOn(domainQueries, 'upsertEvaluationInDB').mockResolvedValue({});
    jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
    jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(null);

    // First approve without score -> M1-Q1 stays N/A, module max = 18.75, overall = 6.25 / 93.75 = 6.67%
    const stayNaRes = await request(adminApp)
      .patch('/api/evaluations/eval_na_override/criteria/M1-Q1/review')
      .send({ action: 'APPROVE', reviewer_note: 'Confirmed N/A' });
    expect(stayNaRes.status).toBe(200);
    expect(stayNaRes.body.data.moduleScores.commercial.applicableMaxWeight).toBe(18.75);
    expect(stayNaRes.body.data.overallScore).toBe(6.67);

    // Now enter numeric override 4/5 -> M1-Q1 re-enters denominator (18.75 -> 25, 93.75 -> 100), overall = 11.25%
    const reAddRes = await request(adminApp)
      .patch('/api/evaluations/eval_na_override/criteria/M1-Q1/review')
      .send({ action: 'UPDATE_SCORE', new_raw_score: 4, reviewer_note: 'Actually applicable' });
    expect(reAddRes.status).toBe(200);
    expect(reAddRes.body.data.moduleScores.commercial.applicableMaxWeight).toBe(25);
    expect(reAddRes.body.data.overallScore).toBe(11.25);

    // GET /api/evaluations also hydrates N/A ref & applies numeric override cleanly
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([evalWithNA]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValue(
      new Map([['eval_na_override', { run_id: 'r_na_ov', rubric_version: 'v1.0', verified_overall_score: 6.67, evidence_coverage_pct: 4.35, identity_status: 'MATCHED' }]])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceByRunIds').mockResolvedValue(
      new Map([['r_na_ov', [
        { run_id: 'r_na_ov', ref_id: 'M1-Q1', module: 'M1', max_weight: 6.25, raw_score: null, weighted_score: 0, match_status: 'NOT_APPLICABLE', is_not_applicable: true },
        { run_id: 'r_na_ov', ref_id: 'M1-Q2', module: 'M1', max_weight: 6.25, raw_score: 5, weighted_score: 6.25, match_status: 'VERIFIED_MATCH' },
      ]]])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getOverridesByRunIds').mockResolvedValue(new Map());
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockResolvedValue(
      new Map([['eval_na_override', { 'M1-Q1': { evaluation_id: 'eval_na_override', ref_id: 'M1-Q1', manual_override_raw_score: 4, manual_override_weighted_score: 5, reviewed_by_name: 'Admin' } }]])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockResolvedValue(new Map());
    const getNaRes = await request(adminApp).get('/api/evaluations');
    expect(getNaRes.status).toBe(200);
    expect(getNaRes.body.data[0].evidenceRun.applicable_max_weight).toBe(100);
    expect(getNaRes.body.data[0].evidenceRun.verified_overall_score).toBe(11.25);

    // Direct controller guards for lines 2374 (out-of-range score) & 2383 (REJECT without reviewer_note)
    const badScoreRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await evaluationController.reviewCriterionRemark(
      { user: { role: 'admin' }, params: { id: 'eval_na_override', refId: 'M1-Q1' }, body: { action: 'UPDATE_SCORE', new_raw_score: 6 } },
      badScoreRes,
      jest.fn()
    );
    expect(badScoreRes.status).toHaveBeenCalledWith(400);

    const noNoteRejectRes = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await evaluationController.reviewCriterionRemark(
      { user: { role: 'admin' }, params: { id: 'eval_na_override', refId: 'M1-Q1' }, body: { action: 'REJECT', reviewer_note: '   ' } },
      noNoteRejectRes,
      jest.fn()
    );
    expect(noNoteRejectRes.status).toHaveBeenCalledWith(400);
  });

  test('syncAttachmentStatusFromReviews syncs Verified/Rejected on existing docs and ignores N/A rows with no attachment', async () => {
    const evalDocRecord = {
      id: 'eval_doc_sync',
      vendorId: 'v_doc_sync',
      overallScore: 6.25,
      moduleScores: {},
      questionBreakdown: [
        { refId: 'M1-Q1', pillarId: 'M1', criteria: 'Commercial Payment Terms', attachmentName: '01_M1-Q1_Payment_Terms.pdf', attachmentVerified: false, attachmentStatus: 'Pending Review', score: 5, weightedScore: 6.25, remarks: 'Net 60' },
        { refId: 'M1-Q2', pillarId: 'M1', criteria: 'Fixed Price Contract (12 Mo)', attachmentName: '02_M1-Q2_Fixed.pdf', attachmentVerified: false, attachmentStatus: 'Pending Review', score: 0, weightedScore: 0, remarks: 'Pending' },
        { refId: 'M6-Q4', pillarId: 'M6', criteria: 'ISO 27001 / GDPR Privacy', attachmentName: '', is_not_applicable: true, compliance_status: 'NOT_APPLICABLE', score: null, weightedScore: 0, remarks: 'Not applicable' },
      ],
      documents: [
        { id: 'd1', name: '01_M1-Q1_Payment_Terms.pdf', type: 'Commercial Payment Terms', uploadDate: '2026-12-31', verified: false, status: 'Pending Review' },
        { id: 'd2', name: '02_M1-Q2_Fixed.pdf', type: 'Fixed Price Contract (12 Mo)', uploadDate: '2026-12-31', verified: false, status: 'Pending Review' },
      ],
    };

    const syncedApprove = evaluationController.syncAttachmentStatusFromReviews(evalDocRecord, {
      'M1-Q1': { remark_status: 'APPROVED' },
      'M1-Q2': { remark_status: 'REJECTED' },
      'M6-Q4': { remark_status: 'APPROVED' },
    });
    expect(syncedApprove.documents).toHaveLength(2);
    expect(syncedApprove.documents[0]).toMatchObject({ verified: true, status: 'Verified' });
    expect(syncedApprove.documents[1]).toMatchObject({ verified: false, status: 'Rejected' });
    expect(syncedApprove.questionBreakdown[0]).toMatchObject({ attachmentVerified: true, attachmentStatus: 'Verified' });
    expect(syncedApprove.questionBreakdown[1]).toMatchObject({ attachmentVerified: false, attachmentStatus: 'Rejected' });

    // Review endpoint returns synced documents and preserves exact document count on N/A approval
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationById').mockResolvedValue(evalDocRecord);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValue(null);
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsForEvaluation').mockResolvedValue({});
    jest.spyOn(evaluationEvidenceQueries, 'upsertCriterionReviewAndAudit').mockImplementation(async ({ review }) => review);
    jest.spyOn(domainQueries, 'upsertEvaluationInDB').mockResolvedValue({});
    jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);

    const app = createControllerApp({ role: 'category_manager', email: 'cm@procucev.com', name: 'CM' });
    const appRes = await request(app)
      .patch('/api/evaluations/eval_doc_sync/criteria/M1-Q1/review')
      .send({ action: 'APPROVE', new_raw_score: 5, reviewer_note: 'Verified PDF' });
    expect(appRes.status).toBe(200);
    expect(appRes.body.data.documents).toHaveLength(2);
    expect(appRes.body.data.documents[0]).toMatchObject({ verified: true, status: 'Verified' });
    expect(appRes.body.data.questionItem).toMatchObject({ attachmentVerified: true, attachmentStatus: 'Verified' });

    const naRes = await request(app)
      .patch('/api/evaluations/eval_doc_sync/criteria/M6-Q4/review')
      .send({ action: 'APPROVE', reviewer_note: 'N/A accepted' });
    expect(naRes.status).toBe(200);
    expect(naRes.body.data.documents).toHaveLength(2);

    expect(evaluationController.syncAttachmentStatusFromReviews(null)).toBeNull();
  });
});
