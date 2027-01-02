const express = require('express');
const request = require('supertest');
const pool = require('../src/db/pool');
const storeService = require('../src/services/storeService');
const evaluationEvidenceQueries = require('../src/db/evaluationEvidenceQueries');
const evaluationController = require('../src/controllers/evaluationController');
const rfqAttachmentService = require('../src/services/rfqAttachmentService');

function createTestApp(mockUser) {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use((req, _res, next) => {
    req.user = mockUser;
    next();
  });
  app.get('/api/evaluations', evaluationController.getEvaluations);
  app.post('/api/evaluations/analyze-documents', evaluationController.analyzeDocuments);
  app.get('/api/evaluations/:id/documents/:docId', evaluationController.downloadEvaluationDocument);
  app.patch('/api/evaluations/:id/evidence/:refId/override', evaluationController.overrideEvidence);
  app.post('/api/evaluations', evaluationController.createEvaluation);
  app.use((err, _req, res, _next) => {
    res.status(500).json({ success: false, error: err.message });
  });
  return app;
}

describe('evaluationController — Pipeline API Endpoints', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('POST /api/evaluations/analyze-documents rejects missing files and unsupported types', async () => {
    const app = createTestApp({ role: 'vendor', email: 'sales@apex.in', name: 'Apex Pvt Ltd' });

    const noFileRes = await request(app).post('/api/evaluations/analyze-documents').send({ files: [] });
    expect(noFileRes.status).toBe(400);

    const badTypeRes = await request(app)
      .post('/api/evaluations/analyze-documents')
      .send({
        files: [
          {
            filename: 'script.exe',
            mimeType: 'application/x-msdownload',
            content: Buffer.from('MZ').toString('base64'),
          },
        ],
      });
    expect(badTypeRes.status).toBe(400);
  });

  test('POST /api/evaluations/analyze-documents accepts JSON text/plain and returns deterministic preview', async () => {
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_1',
      name: 'Apex Precision Engineering Pvt Ltd',
      gstin: '29AABCA1234F1Z5',
      pan: 'AABCA1234F',
      email: 'sales@apexprecision.in',
    });

    const app = createTestApp({ role: 'vendor', email: 'sales@apexprecision.in', name: 'Apex' });
    const res = await request(app)
      .post('/api/evaluations/analyze-documents')
      .send({
        files: [
          {
            filename: 'terms.txt',
            mimeType: 'text/plain',
            text: 'Apex Precision Engineering Pvt Ltd GSTIN: 29AABCA1234F1Z5. Payment terms Net 60 days.',
          },
        ],
        self_scores: { 'M1-Q1': 5 },
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.rubric_version).toBe('v1.0');
    expect(res.body.data.prompt_version).toBe('v2.0');
    expect(res.body.data.threshold_config_version).toBe('v1.0');
    expect(res.body.data.identity_status).toBe('MATCHED');
  });

  test('PATCH /api/evaluations/:id/evidence/:refId/override validates reason & score and recalculates totals', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValue({
      run_id: 'run_1',
      rubric_version: 'v1.0',
      threshold_config_version: 'v1.0',
      identity_status: 'MATCHED',
      security_flags: [],
      evidence: [
        {
          ref_id: 'M1-Q1',
          module: 'M1',
          raw_score: 2,
          match_status: 'VERIFIED_MATCH',
          confidence: 'HIGH',
        },
      ],
      overrides: {},
    });
    jest.spyOn(evaluationEvidenceQueries, 'insertEvidenceOverride').mockResolvedValue({
      run_id: 'run_1',
      evaluation_id: 'eval_1',
      ref_id: 'M1-Q1',
      overridden_score: 5,
      overridden_by: 'admin@procucev.com',
      override_reason: 'Verified Net 60 addendum',
      overridden_at: '2026-12-23T06:00:00Z',
    });
    jest.spyOn(evaluationEvidenceQueries, 'updateRunSummaryAfterOverride').mockResolvedValue();

    const app = createTestApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });

    const missingReason = await request(app)
      .patch('/api/evaluations/eval_1/evidence/M1-Q1/override')
      .send({ overridden_score: 5, override_reason: '' });
    expect(missingReason.status).toBe(400);

    const disallowedScore = await request(app)
      .patch('/api/evaluations/eval_1/evidence/M1-Q1/override')
      .send({ overridden_score: 3, override_reason: 'Invalid tier for M1-Q1' });
    expect(disallowedScore.status).toBe(400);

    const ok = await request(app)
      .patch('/api/evaluations/eval_1/evidence/M1-Q1/override')
      .send({ overridden_score: 5, override_reason: 'Verified Net 60 addendum' });
    expect(ok.status).toBe(200);
    expect(ok.body.success).toBe(true);
    expect(ok.body.data.verified_overall_score).toBe(6.25);
  });

  test('POST /api/evaluations remains restricted to role === vendor', async () => {
    const app = createTestApp({ role: 'buyer', email: 'buyer@corp.com', name: 'Buyer' });
    const res = await request(app).post('/api/evaluations').send({ documents: [{ name: 'doc.pdf' }] });
    expect(res.status).toBe(403);
  });

  test('analyze-documents persists uploaded file bytes to R2 and records doc metadata', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_1',
      name: 'Apex Precision Engineering Pvt Ltd',
      gstin: '29AABCA1234F1Z5',
      pan: 'AABCA1234F',
      email: 'sales@apexprecision.in',
    });
    const saveAttachmentSpy = jest.spyOn(rfqAttachmentService, 'saveAttachment').mockResolvedValue({
      status: rfqAttachmentService.ATTACHMENT_STATUS.SAVED,
      attachment: {
        id: '11111111-1111-4111-8111-111111111111',
        fileName: 'iso_cert.txt',
        mimeType: 'text/plain',
        size: 42,
      },
      error: null,
    });
    const saveRunAndDocsSpy = jest.spyOn(evaluationEvidenceQueries, 'saveEvaluationRunAndDocuments').mockResolvedValue('run_1');

    const app = createTestApp({ role: 'vendor', email: 'sales@apexprecision.in', name: 'Apex' });
    const res = await request(app)
      .post('/api/evaluations/analyze-documents')
      .send({
        files: [
          {
            filename: 'iso_cert.txt',
            mimeType: 'text/plain',
            content: Buffer.from('ISO 9001:2015 GSTIN 29AABCA1234F1Z5').toString('base64'),
          },
        ],
      });

    expect(res.status).toBe(200);
    expect(saveAttachmentSpy).toHaveBeenCalledTimes(1);
    expect(saveRunAndDocsSpy).toHaveBeenCalledTimes(1);
    expect(saveRunAndDocsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ run_id: expect.any(String) }),
      [
        expect.objectContaining({
          doc_id: '11111111-1111-4111-8111-111111111111',
          storage_key: '11111111-1111-4111-8111-111111111111',
          storage_provider: 'r2',
          vendor_id: 'vend_1',
        }),
      ],
      { vendorId: 'vend_1' }
    );
    expect(res.body.data.uploaded_documents[0].storage_available).toBe(true);
  });

  test('GET /api/evaluations/:id/documents/:docId authorizes Category Manager & Admin (200), blocks unrelated vendor (403), and handles legacy missing files (404)', async () => {
    const storedDoc = {
      doc_id: '11111111-1111-4111-8111-111111111111',
      run_id: 'run_1',
      evaluation_id: 'eval_1',
      vendor_id: 'vend_owner',
      filename: 'iso_cert.pdf',
      mime_type: 'application/pdf',
      storage_key: '11111111-1111-4111-8111-111111111111',
      storage_provider: 'r2',
    };

    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockImplementation(async (docId) => {
      if (docId === 'legacy_no_file') {
        return { ...storedDoc, doc_id: 'legacy_no_file', storage_key: null, storage_provider: 'unavailable' };
      }
      return storedDoc;
    });
    jest.spyOn(rfqAttachmentService, 'loadAttachment').mockResolvedValue({
      meta: { id: storedDoc.doc_id, fileName: 'iso_cert.pdf', mimeType: 'application/pdf', size: 12 },
      content: Buffer.from('%PDF-1.4 ok'),
    });

    // (b) Category Manager -> 200
    const cmApp = createTestApp({ role: 'category_manager', email: 'cm@procucev.com', name: 'CM' });
    const cmRes = await request(cmApp).get(`/api/evaluations/eval_1/documents/${storedDoc.doc_id}?download=1`);
    expect(cmRes.status).toBe(200);
    expect(cmRes.headers['content-type']).toContain('application/pdf');
    expect(cmRes.headers['content-length']).toBe(String(Buffer.from('%PDF-1.4 ok').length));
    expect(cmRes.headers['content-disposition']).toContain('attachment; filename="iso_cert.pdf"');
    expect(cmRes.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(cmRes.body || cmRes.text || '').toString('utf8')).toContain('%PDF-1.4 ok');

    // (c) Admin -> 200
    const adminApp = createTestApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });
    const adminRes = await request(adminApp).get(`/api/evaluations/eval_1/documents/${storedDoc.doc_id}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.headers['content-disposition']).toContain('inline; filename="iso_cert.pdf"');

    // (d) Another vendor -> 403
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({ id: 'vend_other', email: 'other@vendor.com' });
    const otherVendorApp = createTestApp({ role: 'vendor', email: 'other@vendor.com', name: 'Other' });
    const otherRes = await request(otherVendorApp).get(`/api/evaluations/eval_1/documents/${storedDoc.doc_id}`);
    expect(otherRes.status).toBe(403);

    // (e) Legacy filename-only entry (no storage_key) -> 404
    const legacyRes = await request(adminApp).get('/api/evaluations/eval_1/documents/legacy_no_file');
    expect(legacyRes.status).toBe(404);
  });

  test('POST /api/evaluations links ONLY server-persisted run_id and ignores untrusted client analysisRun JSON', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_owner',
      name: 'Apex Pvt Ltd',
      email: 'sales@apex.in',
    });
    jest.spyOn(storeService, 'createEvaluationDurably').mockResolvedValue({ id: 'eval_new', vendorId: 'vend_owner' });
    const linkSpy = jest.spyOn(evaluationEvidenceQueries, 'linkRunAndDocumentsToEvaluation').mockResolvedValue({
      linked: true,
      run: { run_id: 'run_server_1', verified_overall_score: 45 },
    });
    const saveRunSpy = jest.spyOn(evaluationEvidenceQueries, 'saveEvaluationRun').mockResolvedValue();

    const app = createTestApp({ role: 'vendor', email: 'sales@apex.in', name: 'Apex' });
    const res = await request(app)
      .post('/api/evaluations')
      .send({
        documents: [{ name: 'iso.pdf' }],
        run_id: 'run_server_1',
        // Untrusted spoofed client JSON — must NOT be saved!
        analysisRun: { run_id: 'run_spoofed', verified_overall_score: 100 },
      });

    expect(res.status).toBe(201);
    expect(saveRunSpy).not.toHaveBeenCalled();
    expect(linkSpy).toHaveBeenCalledWith({
      runId: 'run_server_1',
      evaluationId: 'eval_new',
      vendorId: 'vend_owner',
      submittedSelfScores: {},
    });
  });

  test('POST /api/evaluations returns 409 when run_id is already linked to a different evaluation_id', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_owner',
      name: 'Apex Pvt Ltd',
      email: 'sales@apex.in',
    });
    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockResolvedValue({
      run_id: 'run_taken',
      evaluation_id: 'eval_existing_other',
      vendor_id: 'vend_owner',
    });
    const createSpy = jest.spyOn(storeService, 'createEvaluationDurably');

    const app = createTestApp({ role: 'vendor', email: 'sales@apex.in', name: 'Apex' });
    const res = await request(app)
      .post('/api/evaluations')
      .send({
        documents: [{ name: 'iso.pdf' }],
        run_id: 'run_taken',
      });

    expect(res.status).toBe(409);
    expect(createSpy).not.toHaveBeenCalled();
  });

  test('GET /api/evaluations/:id/documents/:docId rejects mismatched evaluation_id (404) and forces attachment for non-PDF/image MIME types', async () => {
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockResolvedValue({
      doc_id: '22222222-2222-4222-8222-222222222222',
      run_id: 'run_2',
      evaluation_id: 'eval_actual',
      vendor_id: 'vend_owner',
      filename: 'terms.txt',
      mime_type: 'text/plain',
      storage_key: '22222222-2222-4222-8222-222222222222',
      storage_provider: 'r2',
    });
    jest.spyOn(rfqAttachmentService, 'loadAttachment').mockResolvedValue({
      meta: { id: '22222222-2222-4222-8222-222222222222', fileName: 'terms.txt', mimeType: 'text/plain', size: 10 },
      content: Buffer.from('hello text'),
    });

    const adminApp = createTestApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });

    // Mismatched evaluation id -> 404
    const mismatchRes = await request(adminApp).get('/api/evaluations/eval_wrong/documents/22222222-2222-4222-8222-222222222222');
    expect(mismatchRes.status).toBe(404);

    // Matching evaluation id with text/plain -> MUST force attachment even without ?download=1
    const textRes = await request(adminApp).get('/api/evaluations/eval_actual/documents/22222222-2222-4222-8222-222222222222');
    expect(textRes.status).toBe(200);
    expect(textRes.headers['content-disposition']).toContain('attachment; filename="terms.txt"');
  });

  test('POST /api/evaluations/analyze-documents rejects non-vendor/non-admin/non-CM roles with 403', async () => {
    const buyerApp = createTestApp({ role: 'buyer', email: 'buyer@corp.com', name: 'Buyer' });
    const res = await request(buyerApp)
      .post('/api/evaluations/analyze-documents')
      .send({
        vendor_id: 'vend_other',
        files: [{ filename: 'terms.txt', mimeType: 'text/plain', text: 'Net 60' }],
      });
    expect(res.status).toBe(403);
  });

  test('POST /api/evaluations/analyze-documents rejects vendor attempting to override vendor_id to another vendor', async () => {
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_own',
      name: 'Own Vendor',
      email: 'own@vendor.com',
    });
    const vendorApp = createTestApp({ role: 'vendor', email: 'own@vendor.com', name: 'Own' });
    const res = await request(vendorApp)
      .post('/api/evaluations/analyze-documents')
      .send({
        vendor_id: 'vend_other',
        files: [{ filename: 'terms.txt', mimeType: 'text/plain', text: 'Net 60' }],
      });
    expect(res.status).toBe(403);
  });

  test('covers admin vendor_id lookup, vendor email mismatch 403, missing doc 404, storage failure warning, and multipart upload', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_1',
      name: 'Apex Pvt Ltd',
      email: 'real@apex.in',
      gstin: '29AABCA1234F1Z5',
    });
    jest.spyOn(rfqAttachmentService, 'saveAttachment').mockResolvedValue({
      status: rfqAttachmentService.ATTACHMENT_STATUS.WRITE_FAILED,
      attachment: null,
      error: 'R2 offline',
    });
    jest.spyOn(evaluationEvidenceQueries, 'saveEvaluationRun').mockResolvedValue('run_x');
    jest.spyOn(evaluationEvidenceQueries, 'saveEvaluationDocumentRecord').mockResolvedValue({});

    // Admin analyzes on behalf of vendor_id with failed R2 write -> storage_available must be false
    const adminApp = createTestApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });
    const adminRes = await request(adminApp)
      .post('/api/evaluations/analyze-documents')
      .field('vendor_id', 'vend_1')
      .attach('files', Buffer.from('Payment terms Net 60'), { filename: 'terms.txt', contentType: 'text/plain' });
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.data.uploaded_documents[0].storage_available).toBe(false);

    // Vendor session whose email does not match resolved record email -> 403
    const mismatchVendorApp = createTestApp({ role: 'vendor', email: 'spoof@other.com', name: 'Spoof' });
    const mismatchRes = await request(mismatchVendorApp)
      .post('/api/evaluations/analyze-documents')
      .send({ files: [{ filename: 'terms.txt', mimeType: 'text/plain', text: 'Net 60' }] });
    expect(mismatchRes.status).toBe(403);

    // Missing document / buyer download / missing R2 object branches
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockResolvedValueOnce(null);
    expect((await request(adminApp).get('/api/evaluations/e1/documents/none')).status).toBe(404);

    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockResolvedValueOnce({
      doc_id: 'd_buyer', evaluation_id: 'e1', vendor_id: 'v1', storage_key: 'k', storage_provider: 'r2',
    });
    const buyerApp = createTestApp({ role: 'buyer', email: 'b@corp.com', name: 'Buyer' });
    expect((await request(buyerApp).get('/api/evaluations/e1/documents/d_buyer')).status).toBe(403);

    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockResolvedValueOnce({
      doc_id: 'd_miss', evaluation_id: 'e1', vendor_id: 'v1', storage_key: 'k', storage_provider: 'r2',
    });
    jest.spyOn(rfqAttachmentService, 'loadAttachment').mockResolvedValueOnce(null);
    expect((await request(adminApp).get('/api/evaluations/e1/documents/d_miss')).status).toBe(404);

    // Override error branches: missing run (404), invalid score (400), unknown refId (400)
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValueOnce(null);
    expect((await request(adminApp).patch('/api/evaluations/e1/evidence/M1-Q1/override').send({ overridden_score: 5, override_reason: 'valid reason' })).status).toBe(404);
    expect((await request(adminApp).patch('/api/evaluations/e1/evidence/M1-Q1/override').send({ overridden_score: 9, override_reason: 'valid reason' })).status).toBe(400);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValueOnce({ run_id: 'r1', rubric_version: 'v1.0', evidence: [], overrides: {} });
    expect((await request(adminApp).patch('/api/evaluations/e1/evidence/BAD-Q9/override').send({ overridden_score: 5, override_reason: 'valid reason' })).status).toBe(400);

    // createEvaluation: vendor mismatch on pre-check (403) + self_scores & questionBreakdown extraction
    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockResolvedValueOnce({
      run_id: 'r_other_vendor', vendor_id: 'vend_other', evaluation_id: null,
    });
    const vendorApp = createTestApp({ role: 'vendor', email: 'real@apex.in', name: 'Apex' });
    expect((await request(vendorApp).post('/api/evaluations').send({ documents: [{ name: 'a.pdf' }], run_id: 'r_other_vendor' })).status).toBe(403);

    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockResolvedValueOnce({
      run_id: 'r_ok_link', vendor_id: 'vend_1', evaluation_id: null,
    });
    jest.spyOn(storeService, 'createEvaluationDurably').mockResolvedValueOnce({ id: 'eval_linked', vendorId: 'vend_1' });
    jest.spyOn(evaluationEvidenceQueries, 'linkRunAndDocumentsToEvaluation').mockResolvedValueOnce({
      linked: true, run: { run_id: 'r_ok_link', verified_overall_score: 80 },
    });
    const linkedRes = await request(vendorApp).post('/api/evaluations').send({
      documents: [{ name: 'a.pdf' }],
      run_id: 'r_ok_link',
      self_scores: { 'M1-Q1': 5 },
      questionBreakdown: [{ refId: 'M1-Q2', score: 5 }],
    });
    expect(linkedRes.status).toBe(201);
    expect(linkedRes.body.data.run_id).toBe('r_ok_link');

    // getEvaluations when getLatestRunsByEvaluationIds throws -> degrades cleanly
    const domainQueries = require('../src/db/domainQueries');
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce([{ id: 'ev_err_run' }]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockRejectedValueOnce(new Error('db blip'));
    const listRes = await request(adminApp).get('/api/evaluations');
    expect(listRes.status).toBe(200);
    expect(listRes.body.data[0].evidenceRun).toBeNull();

    // analyzeDocuments with invalid self_scores JSON & pending download
    const invalidJsonRes = await request(adminApp)
      .post('/api/evaluations/analyze-documents')
      .send({
        self_scores: '{bad-json',
        files: [{ filename: 'terms.txt', mimeType: 'text/plain', text: 'Net 60' }],
      });
    expect(invalidJsonRes.status).toBe(200);

    // downloadEvaluationDocument with 'pending' evaluation_id and doc.evaluation_id = null
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockResolvedValueOnce({
      doc_id: 'd_pend', evaluation_id: null, vendor_id: 'vend_1', filename: 'p.pdf', mime_type: 'application/pdf', storage_key: 'k', storage_provider: 'r2',
    });
    jest.spyOn(rfqAttachmentService, 'loadAttachment').mockResolvedValueOnce({
      meta: { id: 'd_pend', fileName: 'p.pdf', mimeType: 'application/pdf', size: 4 },
      content: Buffer.from('%PDF'),
    });
    expect((await request(adminApp).get('/api/evaluations/pending/documents/d_pend')).status).toBe(200);
  });

  test('covers enriched run fields on getEvaluations/getEvaluationRequests, createEvaluation link error branches, and category_manager analyzeDocuments', async () => {
    const domainQueries = require('../src/db/domainQueries');
    const evaluation360Queries = require('../src/db/evaluation360Queries');
    const accountDocumentQueries = require('../src/db/accountDocumentQueries');
    const vendorUploadHistoryQueries = require('../src/db/vendorUploadHistoryQueries');

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const mockRun = {
      run_id: 'run_enrich_1',
      rubric_version: 'v1.0',
      prompt_version: 'v2.0',
      model_id: 'gemini',
      threshold_config_version: 'v1.0',
      identity_status: 'MATCHED',
      verified_overall_score: 85,
      indicator_score_found_only: 90,
      evidence_coverage_pct: 95,
      contradiction_count: 1,
      conflict_count: 0,
      security_flags: ['Flag 1'],
      manual_review_required: true,
    };
    const runsMap = new Map([['ev_enriched', mockRun]]);

    // getEvaluations with enriched run metadata
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce([{ id: 'ev_enriched', vendorId: 'v1' }]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValueOnce(runsMap);
    const adminApp = createTestApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });
    const listRes = await request(adminApp).get('/api/evaluations');
    expect(listRes.status).toBe(200);
    expect(listRes.body.data[0].verifiedOverallScore).toBe(85);
    expect(listRes.body.data[0].rubricVersion).toBe('v1.0');

    // getEvaluationRequests with enriched run metadata & error fallback
    const fullApp = express();
    fullApp.use(express.json());
    fullApp.use((req, _res, next) => { req.user = { role: 'admin', email: 'a@p.com' }; next(); });
    fullApp.get('/api/evaluations/requests', evaluationController.getEvaluationRequests);

    jest.spyOn(evaluation360Queries, 'getEvaluationRequestedVendorsFromDB').mockResolvedValue([]);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce([{ id: 'ev_enriched', vendorId: 'v1', overallScore: 85, submissionDate: '2026-12-20T00:00:00Z' }]);
    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValue({ accounts: [] });
    jest.spyOn(accountDocumentQueries, 'getAllAccountDocuments').mockResolvedValue([]);
    jest.spyOn(vendorUploadHistoryQueries, 'listAllUploadHistory').mockResolvedValue([]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValueOnce(runsMap);

    const reqRes = await request(fullApp).get('/api/evaluations/requests');
    expect(reqRes.status).toBe(200);
    expect(reqRes.body.data[0].verifiedOverallScore).toBe(85);
    expect(reqRes.body.data[0].identityStatus).toBe('MATCHED');

    // getEvaluationRequests when getLatestRunsByEvaluationIds throws
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce([{ id: 'ev_enriched', vendorId: 'v1', overallScore: 85 }]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockRejectedValueOnce(new Error('run err'));
    const reqErrRes = await request(fullApp).get('/api/evaluations/requests');
    expect(reqErrRes.status).toBe(200);
    expect(reqErrRes.body.data[0].evidenceRun).toBeNull();

    // createEvaluation link returning ALREADY_LINKED (409), VENDOR_MISMATCH, and throwing
    const vendorApp = createTestApp({ role: 'vendor', email: 'v@apex.in', name: 'Apex' });
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({ id: 'vend_1', name: 'Apex', email: 'v@apex.in' });

    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockResolvedValueOnce(null);
    jest.spyOn(storeService, 'createEvaluationDurably').mockResolvedValueOnce({ id: 'e_409', vendorId: 'vend_1' });
    jest.spyOn(evaluationEvidenceQueries, 'linkRunAndDocumentsToEvaluation').mockResolvedValueOnce({ linked: false, reason: 'ALREADY_LINKED' });
    expect((await request(vendorApp).post('/api/evaluations').send({ documents: [{ name: 'a.pdf' }], run_id: 'r_race' })).status).toBe(409);

    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockResolvedValueOnce(null);
    jest.spyOn(storeService, 'createEvaluationDurably').mockResolvedValueOnce({ id: 'e_vm', vendorId: 'vend_1' });
    jest.spyOn(evaluationEvidenceQueries, 'linkRunAndDocumentsToEvaluation').mockResolvedValueOnce({ linked: false, reason: 'VENDOR_MISMATCH' });
    expect((await request(vendorApp).post('/api/evaluations').send({ documents: [{ name: 'a.pdf' }], run_id: 'r_vm' })).status).toBe(201);

    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockResolvedValueOnce(null);
    jest.spyOn(storeService, 'createEvaluationDurably').mockResolvedValueOnce({ id: 'e_throw', vendorId: 'vend_1' });
    jest.spyOn(evaluationEvidenceQueries, 'linkRunAndDocumentsToEvaluation').mockRejectedValueOnce(new Error('link boom'));
    expect((await request(vendorApp).post('/api/evaluations').send({ documents: [{ name: 'a.pdf' }], run_id: 'r_throw' })).status).toBe(201);

    // category_manager analyzeDocuments using getVendorById fallback & saveEvaluationRun throwing
    const origFallback = storeService.getVendorByIdWithDBFallback;
    storeService.getVendorByIdWithDBFallback = undefined;
    jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce({ id: 'vend_cm', name: 'CM Vendor', email: 'cmv@test.com' });
    jest.spyOn(evaluationEvidenceQueries, 'saveEvaluationRun').mockRejectedValueOnce(new Error('save run fail'));
    const cmApp = createTestApp({ role: 'category_manager', email: 'cm@procucev.com', name: 'CM' });
    const cmRes = await request(cmApp)
      .post('/api/evaluations/analyze-documents')
      .send({
        vendor_id: 'vend_cm',
        self_scores: { 'M1-Q1': 5 },
        files: [{ fileName: 'notes.txt', mime_type: 'text/plain', text: 'Net 60 days' }],
      });
    storeService.getVendorByIdWithDBFallback = origFallback;
    expect(cmRes.status).toBe(200);
    expect(cmRes.body.data.uploaded_documents[0].storage_available).toBe(false);

    // downloadEvaluationDocument with empty filename fallback & missing docId branch & catch branch
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockRejectedValueOnce(new Error('db down'));
    expect((await request(adminApp).get('/api/evaluations/e1/documents/d1')).status).toBe(500);

    // Final branch push on evaluationController.js:
    // - analyzeDocuments with default empty body, missing filename/mimeType/content, invalid self_scores, error 413
    expect((await request(adminApp).post('/api/evaluations/analyze-documents').send({ files: 'not-array' })).status).toBe(400);
    const noMetaRes = await request(adminApp)
      .post('/api/evaluations/analyze-documents')
      .send({
        rubric_version: 'v1.0',
        target_contract_value_inr: 500000,
        target_boq_summary: 'Valves',
        files: [{ text: 'Net 60 days', mimeType: 'text/plain' }],
      });
    expect(noMetaRes.status).toBe(200);
    expect(noMetaRes.body.data.uploaded_documents[0].filename).toBe('document_1');

    // - analyzeDocuments when request stream throws generic error
    const errReq = { headers: { 'content-type': 'multipart/form-data; boundary=abc' }, user: { role: 'admin' }, async *[Symbol.asyncIterator]() { throw new Error('Stream fail'); } };
    const nextErr = jest.fn();
    await evaluationController.analyzeDocuments(errReq, { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }, nextErr);
    expect(nextErr).toHaveBeenCalled();

    // - analyzeDocuments when request stream exceeds size (413)
    const bigReq = { headers: { 'content-type': 'multipart/form-data; boundary=abc' }, user: { role: 'admin' }, async *[Symbol.asyncIterator]() { yield Buffer.alloc(130 * 1024 * 1024); } };
    const bigRes = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await evaluationController.analyzeDocuments(bigReq, bigRes, jest.fn());
    expect(bigRes.status).toHaveBeenCalledWith(413);

    // - overrideEvidence catch branch & missing params branch
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockRejectedValueOnce(new Error('override db err'));
    expect((await request(adminApp).patch('/api/evaluations/e1/evidence/M1-Q1/override').send({ overridden_score: 5, override_reason: 'valid reason' })).status).toBe(500);

    // - overrideEvidence directly with empty params
    const mockRes = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await evaluationController.overrideEvidence({ params: {}, body: {}, user: { role: 'admin' } }, mockRes, jest.fn());
    expect(mockRes.status).toHaveBeenCalledWith(400);

    // - downloadEvaluationDocument directly with empty docId & filename/mime fallback
    const mockResDl = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), setHeader: jest.fn(), send: jest.fn() };
    await evaluationController.downloadEvaluationDocument({ params: { id: 'e1' }, query: {}, user: { role: 'admin' } }, mockResDl, jest.fn());
    expect(mockResDl.status).toHaveBeenCalledWith(400);

    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockResolvedValueOnce({
      doc_id: 'd_fb', evaluation_id: 'e1', vendor_id: 'v1', filename: '', mime_type: '', storage_key: 'k', storage_provider: 'r2',
    });
    jest.spyOn(rfqAttachmentService, 'loadAttachment').mockResolvedValueOnce({
      meta: { id: 'd_fb', fileName: 'fallback.pdf', mimeType: 'application/pdf', size: 4 },
      content: Buffer.from('%PDF'),
    });
    const fbDlRes = await request(adminApp).get('/api/evaluations/e1/documents/d_fb');
    expect(fbDlRes.status).toBe(200);
    expect(fbDlRes.headers['content-type']).toContain('application/pdf');
    expect(fbDlRes.headers['content-disposition']).toContain('inline; filename="fallback.pdf"');

    // - createEvaluation when getRunById rejects (falls through cleanly)
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({ id: 'vend_1', name: 'Apex', email: 'v@apex.in' });
    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockRejectedValueOnce(new Error('lookup blip'));
    jest.spyOn(storeService, 'createEvaluationDurably').mockResolvedValueOnce({ id: 'e_fall', vendorId: 'vend_1' });
    jest.spyOn(evaluationEvidenceQueries, 'linkRunAndDocumentsToEvaluation').mockResolvedValueOnce({ linked: false, reason: 'RUN_NOT_FOUND' });
    expect((await request(vendorApp).post('/api/evaluations').send({ documents: [{ name: 'a.pdf' }], run_id: 'r_miss' })).status).toBe(201);
  });

  test('regression: vendor submitting 11% -> 33% -> 46% always returns latest 46% on GET /api/evaluations and GET /api/evaluations/requests', async () => {
    const domainQueries = require('../src/db/domainQueries');
    const evaluation360Queries = require('../src/db/evaluation360Queries');
    const accountDocumentQueries = require('../src/db/accountDocumentQueries');
    const vendorUploadHistoryQueries = require('../src/db/vendorUploadHistoryQueries');

    const eval11 = {
      id: 'eval_11',
      vendorId: 'vend_seq',
      vendorName: 'Apex Seq',
      email: 'seq@apex.in',
      overallScore: 11,
      submissionDate: '2026-12-23T08:00:00Z',
    };
    const eval33 = {
      id: 'eval_33',
      vendorId: 'vend_seq',
      vendorName: 'Apex Seq',
      email: 'seq@apex.in',
      overallScore: 33,
      submissionDate: '2026-12-23T09:00:00Z',
    };
    const eval46 = {
      id: 'eval_46',
      vendorId: 'vend_seq',
      vendorName: 'Apex Seq',
      email: 'seq@apex.in',
      overallScore: 46,
      moduleScores: {
        commercial: { weightedScore: 25 },
        technical: { weightedScore: 15 },
        quality: { weightedScore: 2 },
        delivery: { weightedScore: 3 },
        financial: { weightedScore: 1 },
        governance: { weightedScore: 0 },
      },
      submissionDate: '2026-12-23T10:00:00Z',
    };

    // Intentionally return rows oldest-first to verify server sorts newest-first & deduplicates
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([eval11, eval33, eval46]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValue(new Map());

    const adminApp = createTestApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });
    const listRes = await request(adminApp).get('/api/evaluations');
    expect(listRes.status).toBe(200);
    expect(listRes.body.data[0].id).toBe('eval_46');
    expect(listRes.body.data[0].overallScore).toBe(46);

    const fullApp = express();
    fullApp.use(express.json());
    fullApp.use((req, _res, next) => { req.user = { role: 'category_manager', email: 'cm@procucev.com' }; next(); });
    fullApp.get('/api/evaluations/requests', evaluationController.getEvaluationRequests);

    jest.spyOn(evaluation360Queries, 'getEvaluationRequestedVendorsFromDB').mockResolvedValue([
      { id: 'vend_seq', name: 'Apex Seq', email: 'seq@apex.in', evaluationRequested: true },
    ]);
    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValue({ accounts: [] });
    jest.spyOn(accountDocumentQueries, 'getAllAccountDocuments').mockResolvedValue([]);
    jest.spyOn(vendorUploadHistoryQueries, 'listAllUploadHistory').mockResolvedValue([]);

    const reqRes = await request(fullApp).get('/api/evaluations/requests');
    expect(reqRes.status).toBe(200);
    expect(reqRes.body.data).toHaveLength(1);
    expect(reqRes.body.data[0].overallScore).toBe(46);
    expect(reqRes.body.data[0].evaluation.id).toBe('eval_46');
    expect(reqRes.body.data[0].evaluation.moduleScores.commercial.weightedScore).toBe(25);
    expect(reqRes.body.data[0].evaluation.moduleScores.technical.weightedScore).toBe(15);
    expect(reqRes.body.data[0].evaluation.moduleScores.quality.weightedScore).toBe(2);
    expect(reqRes.body.data[0].evaluation.moduleScores.delivery.weightedScore).toBe(3);
    expect(reqRes.body.data[0].evaluation.moduleScores.financial.weightedScore).toBe(1);
    expect(reqRes.body.data[0].evaluation.moduleScores.governance.weightedScore).toBe(0);
  });

  it('attaches CORS headers on error responses and handles multi-file failures without dropping valid files', async () => {
    const errorHandler = require('../src/middleware/errorHandler');
    const errApp = express();
    errApp.use(express.json());
    errApp.use((req, _res, next) => { req.user = { role: 'admin', email: 'admin@procucev.com' }; next(); });
    errApp.post('/api/evaluations/analyze-documents', evaluationController.analyzeDocuments);
    errApp.use(errorHandler);

    // 413 error via errorHandler gets CORS headers
    const corsApp = express();
    corsApp.use((_req, _res, next) => {
      const e = new Error('Upload payload exceeds maximum allowed batch size.');
      e.statusCode = 413;
      next(e);
    });
    corsApp.use(errorHandler);
    const prevAllowed = process.env.CORS_ALLOWED_ORIGINS;
    process.env.CORS_ALLOWED_ORIGINS = 'https://qua.procucev.shop';
    const corsRes = await request(corsApp)
      .post('/api/evaluations/analyze-documents')
      .set('Origin', 'https://qua.procucev.shop');
    expect(corsRes.status).toBe(413);
    expect(corsRes.headers['access-control-allow-origin']).toBe('https://qua.procucev.shop');
    expect(corsRes.body.error).toContain('maximum allowed batch size');

    // G-54: Untrusted origins must not receive Access-Control-Allow-Origin: *
    const untrustedRes = await request(corsApp)
      .post('/api/evaluations/analyze-documents')
      .set('Origin', 'https://evil.example');
    expect(untrustedRes.headers['access-control-allow-origin']).toBeUndefined();
    if (prevAllowed === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = prevAllowed;

    // Batch count cap (> 10 files) returns clear 400 error
    const tooMany = Array.from({ length: 11 }, (_, i) => ({
      filename: `doc_${i + 1}.txt`,
      mimeType: 'text/plain',
      text: `Sample content ${i + 1}`,
    }));
    const capRes = await request(errApp)
      .post('/api/evaluations/analyze-documents')
      .send({ files: tooMany });
    expect(capRes.status).toBe(400);
    expect(capRes.body.error).toContain('Too many files');

    // Multi-file sequential resilience: 1 file fails R2 write, 2nd file still persists & parses cleanly
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const saveSpy = jest.spyOn(rfqAttachmentService, 'saveAttachment')
      .mockRejectedValueOnce(new Error('R2 temporary hiccup'))
      .mockResolvedValueOnce({
        status: rfqAttachmentService.ATTACHMENT_STATUS.SAVED,
        attachment: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
      });

    const multiRes = await request(errApp)
      .post('/api/evaluations/analyze-documents')
      .send({
        files: [
          { filename: 'bad_r2.pdf', mimeType: 'application/pdf', content: Buffer.from('%PDF-1.4 broken').toString('base64') },
          { filename: 'good_iso.txt', mimeType: 'text/plain', content: Buffer.from('ISO 9001:2015 certified Net 60 days').toString('base64') },
        ],
      });
    expect(multiRes.status).toBe(200);
    expect(multiRes.body.data.uploaded_documents).toHaveLength(2);
    expect(multiRes.body.data.uploaded_documents[0].storage_available).toBe(false);
    expect(multiRes.body.data.uploaded_documents[1].storage_available).toBe(true);
    saveSpy.mockRestore();
  });

  it('forces attachment disposition for SVG/HTML, exposes Content-Disposition, and blocks cross-vendor pending preview (403)', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

    // SVG forced to attachment + exposes Content-Disposition
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockResolvedValueOnce({
      doc_id: 'doc_svg',
      evaluation_id: 'eval_1',
      vendor_id: 'vend_1',
      filename: 'xss.svg',
      mime_type: 'image/svg+xml',
      storage_key: 'doc_svg',
      storage_provider: 'r2',
    });
    jest.spyOn(rfqAttachmentService, 'loadAttachment').mockResolvedValueOnce({
      content: Buffer.from('<svg onload=alert(1)/>'),
      meta: { fileName: 'xss.svg', mimeType: 'image/svg+xml' },
    });
    const adminApp = createTestApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });
    const svgRes = await request(adminApp).get('/api/evaluations/eval_1/documents/doc_svg');
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers['content-disposition']).toMatch(/^attachment;/);
    expect(svgRes.headers['access-control-expose-headers']).toContain('Content-Disposition');

    // Cross-vendor pending preview returns 403
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockResolvedValueOnce({
      doc_id: 'doc_pend',
      evaluation_id: null,
      vendor_id: 'vend_owner',
      filename: 'secret.pdf',
      mime_type: 'application/pdf',
      storage_key: 'doc_pend',
      storage_provider: 'r2',
    });
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce({
      id: 'vend_other',
      name: 'Other Vendor',
      email: 'other@vendor.com',
    });
    const otherVendorApp = createTestApp({ role: 'vendor', email: 'other@vendor.com', name: 'Other' });
    const pendRes = await request(otherVendorApp).get('/api/evaluations/pending/documents/doc_pend');
    expect(pendRes.status).toBe(403);
  });

  it('returns PARSE_ERROR chunk when scan deadline budget is exceeded', async () => {
    const origNow = Date.now;
    let tick = 1000;
    jest.spyOn(Date, 'now').mockImplementation(() => {
      tick += 60_000;
      return tick;
    });
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);

    const adminApp = createTestApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });
    const res = await request(adminApp)
      .post('/api/evaluations/analyze-documents')
      .send({
        files: [{ filename: 'late.txt', mimeType: 'text/plain', text: 'ISO 9001:2015' }],
      });
    Date.now = origNow;
    expect(res.status).toBe(200);
    expect(res.body.data.manual_review_required).toBe(true);
  });

  it('isolates parseDocument throwing and compares evaluation tie-break timestamps cleanly', async () => {
    const parserMod = require('../src/services/documentParserRegistry');
    jest.spyOn(parserMod, 'parseDocument').mockRejectedValueOnce(new Error('unexpected parse crash'));
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);

    const adminApp = createTestApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });
    const parseErrRes = await request(adminApp)
      .post('/api/evaluations/analyze-documents')
      .send({
        files: [{ filename: 'crash.txt', mimeType: 'text/plain', text: 'ISO 9001' }],
      });
    expect(parseErrRes.status).toBe(200);
    expect(parseErrRes.body.data.manual_review_required).toBe(true);

    // Same timestamp tie-break by id DESC + null/empty timestamps
    const domainQueries = require('../src/db/domainQueries');
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce([
      { id: 'ev_a', vendorId: 'v_tie', overallScore: 20, submissionDate: '2026-12-23T10:00:00Z' },
      { id: 'ev_b', vendorId: 'v_tie', overallScore: 40, submissionDate: '2026-12-23T10:00:00Z' },
      { id: 'ev_c', vendorId: 'v_none', overallScore: 10, submissionDate: 'not-a-date' },
      null,
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValueOnce(new Map());
    const tieRes = await request(adminApp).get('/api/evaluations');
    expect(tieRes.status).toBe(200);
    expect(tieRes.body.data[0].id).toBe('ev_b');

    // download=true query branch + vendorId empty / whitespace + fallback filename
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockResolvedValueOnce({
      doc_id: 'doc_dl',
      evaluation_id: 'eval_dl',
      vendor_id: 'vend_1',
      filename: 'report.pdf',
      mime_type: 'application/pdf',
      storage_key: 'doc_dl',
      storage_provider: 'r2',
    });
    jest.spyOn(rfqAttachmentService, 'loadAttachment').mockResolvedValueOnce({
      content: Buffer.from('%PDF-1.4'),
      meta: { fileName: 'report.pdf', mimeType: 'application/pdf' },
    });
    const dlRes = await request(adminApp).get('/api/evaluations/eval_dl/documents/doc_dl?download=true');
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers['content-disposition']).toMatch(/^attachment;/);

    // getEvaluationRequests deduplicates orphan evaluations (no requested vendor) by email/name
    const evaluation360Queries = require('../src/db/evaluation360Queries');
    const accountDocumentQueries = require('../src/db/accountDocumentQueries');
    const vendorUploadHistoryQueries = require('../src/db/vendorUploadHistoryQueries');
    const reqApp = express();
    reqApp.use(express.json());
    reqApp.use((req, _res, next) => { req.user = { role: 'category_manager', email: 'cm@procucev.com' }; next(); });
    reqApp.get('/api/evaluations/requests', evaluationController.getEvaluationRequests);
    jest.spyOn(evaluation360Queries, 'getEvaluationRequestedVendorsFromDB').mockResolvedValueOnce([]);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce([
      { id: 'ev_o1', email: 'orphan@test.com', overallScore: 15, createdAt: '2026-12-20T10:00:00Z' },
      { id: 'ev_o2', email: 'orphan@test.com', overallScore: 55, createdAt: '2026-12-22T10:00:00Z' },
      { id: 'ev_o3', vendorName: 'Name Only Vendor', overallScore: 30 },
      { id: 'ev_o4', vendorName: 'Name Only Vendor', overallScore: 40 },
    ]);
    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValueOnce({ accounts: [] });
    jest.spyOn(accountDocumentQueries, 'getAllAccountDocuments').mockResolvedValueOnce([]);
    jest.spyOn(vendorUploadHistoryQueries, 'listAllUploadHistory').mockResolvedValueOnce([]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValueOnce(new Map());
    const orphanRes = await request(reqApp).get('/api/evaluations/requests');
    expect(orphanRes.status).toBe(200);
    expect(orphanRes.body.data).toHaveLength(2);
    expect(orphanRes.body.data.find((r) => r.vendorEmail === 'orphan@test.com').overallScore).toBe(55);
  });

  it('hard-gates POST /api/evaluations: no run_id forces verified overallScore=0 while preserving self_declared_score', async () => {
    const vendorApp = createTestApp({ role: 'vendor', email: 'bypass@apex.in', name: 'Bypass Vendor' });
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce({ id: 'vend_bp', name: 'Bypass Vendor', email: 'bypass@apex.in' });
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const createSpy = jest.spyOn(storeService, 'createEvaluationDurably').mockImplementationOnce(async (payload) => ({
      id: 'eval_bp_1',
      ...payload,
    }));

    const res = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        overallScore: 100,
        status: 'PREFERRED ENTERPRISE SUPPLIER',
        documents: [{ name: 'offer_letter.pdf', type: 'ISO 9001:2015 Certification' }],
        questionBreakdown: [{ refId: 'M3-Q1', score: 5, weightedScore: 5 }],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.overallScore).toBe(0);
    expect(res.body.data.self_declared_score).toBe(100);
    expect(res.body.data.status).toBe('DISQUALIFIED SUPPLIER');
    expect(res.body.data.evidence_verified).toBe(false);
    expect(res.body.data.manual_review_required).toBe(true);
    expect(createSpy).toHaveBeenCalled();
  });

  it('ignores invalid target_ref_id values not present in the active rubric criteria', async () => {
    const adminApp = createTestApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const res = await request(adminApp)
      .post('/api/evaluations/analyze-documents')
      .send({
        target_ref_id: 'INVALID-REF; DROP TABLE',
        files: [
          {
            filename: 'offer.txt',
            mimeType: 'text/plain',
            text: 'Offer letter for engineer role',
            target_ref_id: 'ALSO-INVALID',
          },
        ],
      });
    expect(res.status).toBe(200);
    // Must not emit an IRRELEVANT_DOCUMENT for a fabricated/invalid refId
    expect(res.body.data.criteria_results.every((c) => c.match_status !== 'IRRELEVANT_DOCUMENT')).toBe(true);

    const validRes = await request(adminApp)
      .post('/api/evaluations/analyze-documents')
      .send({
        target_ref_id: 'M3-Q1',
        files: [
          {
            filename: 'offer.txt',
            mimeType: 'text/plain',
            text: 'Offer letter for engineer role',
          },
        ],
      });
    expect(validRes.status).toBe(200);
    const m3q1 = validRes.body.data.criteria_results.find((c) => c.ref_id === 'M3-Q1');
    expect(m3q1.match_status).toBe('WRONG_DOCUMENT_TYPE');
    expect(validRes.body.data.target_ref_id).toBe('M3-Q1');
  });

  it('POST /api/evaluations links multiple run_ids cleanly and keeps verified overallScore=0 with storeService', async () => {
    const storeService = require('../src/services/storeService');
    const builtZero = storeService._buildEvaluationRecord({
      id: 'eval_zero_check',
      overallScore: 0,
      self_declared_score: 46,
      evidence_verified: false,
      manual_review_required: true,
      contradiction_count: 5,
      status: 'DISQUALIFIED SUPPLIER',
      moduleScores: { commercial: { score: 5, maxScore: 5, weight: 25, weightedScore: 25 } },
    });
    expect(builtZero.overallScore).toBe(0);
    expect(builtZero.self_declared_score).toBe(46);
    expect(builtZero.manual_review_required).toBe(true);

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_multi',
      name: 'Multi Run Vendor',
      email: 'vendor@multi.test',
    });
    const runs = {
      run_a: {
        run_id: 'run_a',
        vendor_id: 'vend_multi',
        evaluation_id: null,
        rubric_version: 'v1.0',
        prompt_version: 'v2.0',
        model_id: 'mock',
        threshold_config_version: 'v1.0',
        identity_status: 'MATCHED',
        verified_overall_score: 5,
        status: 'DISQUALIFIED SUPPLIER',
        security_flags: [],
      },
      run_b: {
        run_id: 'run_b',
        vendor_id: 'vend_multi',
        evaluation_id: null,
        rubric_version: 'v1.0',
        prompt_version: 'v2.0',
        model_id: 'mock',
        threshold_config_version: 'v1.0',
        identity_status: 'NOT_FOUND_IN_DOC',
        verified_overall_score: 6.25,
        status: 'DISQUALIFIED SUPPLIER',
        security_flags: [],
      },
    };
    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockImplementation(async (rid) => runs[rid] || null);
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceForRun').mockImplementation(async (rid) =>
      rid === 'run_a'
        ? [{ ref_id: 'M1-Q1', module: 'M1', raw_score: 4, weighted_score: 5, match_status: 'VERIFIED_MATCH', document_id: 'doc_a' }]
        : [{ ref_id: 'M1-Q2', module: 'M1', raw_score: 5, weighted_score: 6.25, match_status: 'VERIFIED_MATCH', document_id: 'doc_b' }]
    );
    const linkMultiSpy = jest.spyOn(evaluationEvidenceQueries, 'linkMultipleRunsToEvaluation').mockResolvedValue({
      linked: true,
      run: { run_id: 'run_merged_1', verified_overall_score: 11.25, status: 'DISQUALIFIED SUPPLIER' },
      linkedRunIds: ['run_a', 'run_b'],
    });
    jest.spyOn(storeService, 'createEvaluationDurably').mockImplementation(async (payload) => payload);

    const vendorApp = createTestApp({ role: 'vendor', email: 'vendor@multi.test', name: 'Multi Vendor' });
    const res = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        overallScore: 80,
        run_ids: ['run_a', 'run_b'],
        questionBreakdown: [
          { refId: 'M1-Q1', score: 4, weightedScore: 5 },
          { refId: 'M1-Q2', score: 5, weightedScore: 6.25 },
        ],
        documents: [{ name: 'doc_a.pdf', type: 'Commercial Payment Terms' }],
      });
    expect(res.status).toBe(201);
    expect(res.body.data.overallScore).toBe(11.25);
    expect(res.body.data.self_declared_score).toBe(80);
    expect(linkMultiSpy).toHaveBeenCalled();
  });

  test('analyzeDocuments hard 55s server deadline responds cleanly with timed_out=true and 0 pts', async () => {
    jest.useFakeTimers();
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_t',
      name: 'Timeout Vendor',
      email: 't@vendor.test',
    });
    let resolveParse;
    const documentParserRegistry = require('../src/services/documentParserRegistry');
    jest.spyOn(documentParserRegistry, 'parseDocument').mockImplementation(
      () => new Promise((resolve) => { resolveParse = resolve; })
    );

    const req = {
      headers: { 'content-type': 'application/json' },
      user: { role: 'vendor', email: 't@vendor.test', name: 'Timeout Vendor' },
      query: {},
      body: {
        files: [
          {
            filename: 'slow.txt',
            mimeType: 'text/plain',
            text: 'Slow content',
          },
        ],
      },
    };
    const res = {
      headersSent: false,
      statusCode: 200,
      jsonBody: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.jsonBody = body; this.headersSent = true; return this; },
    };
    const next = jest.fn();

    // G-19: Hard 55s server deadline responds with HTTP 504 timeout JSON.
    const p = evaluationController.analyzeDocuments(req, res, next);
    await jest.advanceTimersByTimeAsync(56000);
    expect(res.statusCode).toBe(504);
    expect(res.jsonBody.success).toBe(false);
    expect(res.jsonBody.code).toBe('EVALUATION_SCAN_TIMEOUT');
    expect(res.jsonBody.timed_out).toBe(true);
    expect(res.jsonBody.error).toBe(documentParserRegistry.SCAN_LIMIT_MESSAGE);

    if (resolveParse) resolveParse([]);
    await p;
    jest.useRealTimers();
    expect(next).not.toHaveBeenCalled();
  });

  test('analyzeDocuments covers already-sent hardTimer guard and catch after timeout', async () => {
    jest.useFakeTimers();
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_t2',
      name: 'Timeout Vendor 2',
      email: 't2@vendor.test',
    });
    const documentParserRegistry = require('../src/services/documentParserRegistry');
    jest.spyOn(documentParserRegistry, 'parseDocument').mockImplementation(
      () => new Promise((_, reject) => {
        setTimeout(() => reject(new Error('late parse boom')), 57000);
      })
    );
    const req = {
      headers: { 'content-type': 'application/json' },
      user: { role: 'vendor', email: 't2@vendor.test', name: 'Timeout Vendor 2' },
      query: {},
      body: { files: [{ filename: 'slow2.txt', mimeType: 'text/plain', text: 'Slow' }] },
    };
    const res = {
      headersSent: false,
      statusCode: 200,
      jsonBody: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.jsonBody = body; this.headersSent = true; return this; },
    };
    const next = jest.fn();
    const p = evaluationController.analyzeDocuments(req, res, next);
    await jest.advanceTimersByTimeAsync(58000);
    await p;

    // Also cover hardTimer returning early when headers were already sent
    let rejectVendor;
    const parseSpy = jest.spyOn(documentParserRegistry, 'parseDocument');
    parseSpy.mockResolvedValue([]);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockImplementationOnce(
      () => new Promise((_, reject) => { rejectVendor = reject; })
    );
    const res2 = {
      headersSent: true,
      statusCode: 200,
      status() { return this; },
      json() { return this; },
    };
    const p2 = evaluationController.analyzeDocuments(
      { headers: { 'content-type': 'application/json' }, user: { role: 'vendor', email: 't2@vendor.test' }, query: {}, body: { files: [{ filename: 's.txt', mimeType: 'text/plain', text: 'x' }] } },
      res2,
      next
    );
    await jest.advanceTimersByTimeAsync(56000);
    rejectVendor(new Error('late vendor boom'));
    await p2;

    parseSpy.mockRestore();
    jest.useRealTimers();
    expect(res.statusCode).toBe(504);
    expect(res.jsonBody.timed_out).toBe(true);
    expect(next).not.toHaveBeenCalled();
  });

  test('GET /api/evaluations/:id/documents/:docId enforces buyer view-only RBAC (200 inline for paid own-vendor, 403 DOWNLOAD_FORBIDDEN on download, 403 on mode_0 or unowned vendor)', async () => {
    const buyerApp = createTestApp({ role: 'buyer', email: 'buyer-doc@acme.test', orgId: 'org-buyer-doc' });
    const buyerAccount = {
      id: 'ba-doc-1',
      corporateEmail: 'buyer-doc@acme.test',
      organizationId: 'org-buyer-doc',
      organizationName: 'Acme Buyer',
      sourcingMode: 'mode_1',
      subscriptionPlan: 'version_1',
      subscriptions: [{ plan: 'version_1', status: 'active' }],
    };
    const ownVendor = {
      id: 'vend_own_doc',
      name: 'Own Doc Vendor',
      source: 'buyer_uploaded',
      buyerId: 'ba-doc-1',
      organizationId: 'org-buyer-doc',
    };
    const networkVendor = {
      id: 'vend_net_doc',
      name: 'Network Vendor',
      source: 'procucev_network',
    };

    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(buyerAccount);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockImplementation(async (docId) => {
      if (docId === 'doc_own_pdf') {
        return {
          doc_id: 'doc_own_pdf',
          evaluation_id: 'eval_own_1',
          vendor_id: 'vend_own_doc',
          filename: 'iso_cert.pdf',
          mime_type: 'application/pdf',
          storage_key: 'doc_own_pdf',
          storage_provider: 'r2',
        };
      }
      if (docId === 'doc_net_pdf') {
        return {
          doc_id: 'doc_net_pdf',
          evaluation_id: 'eval_net_1',
          vendor_id: 'vend_net_doc',
          filename: 'net_cert.pdf',
          mime_type: 'application/pdf',
          storage_key: 'doc_net_pdf',
          storage_provider: 'r2',
        };
      }
      return null;
    });
    jest.spyOn(storeService, 'getVendorById').mockImplementation((vid) => {
      if (vid === 'vend_own_doc') return ownVendor;
      if (vid === 'vend_net_doc') return networkVendor;
      return null;
    });
    jest.spyOn(rfqAttachmentService, 'loadAttachment').mockResolvedValue({
      content: Buffer.from('%PDF-1.4\n'),
      meta: { fileName: 'iso_cert.pdf', mimeType: 'application/pdf' },
    });

    // 1. Buyer with mode_1 & own vendor inline view -> 200 inline + nosniff + no-store
    const okRes = await request(buyerApp).get('/api/evaluations/eval_own_1/documents/doc_own_pdf');
    expect(okRes.status).toBe(200);
    expect(okRes.headers['content-disposition']).toMatch(/^inline; filename="iso_cert\.pdf"/);
    expect(okRes.headers['x-content-type-options']).toBe('nosniff');
    expect(okRes.headers['cache-control']).toBe('private, no-store');

    // 2. Buyer requesting ?download=1 or ?disposition=attachment -> 403 DOWNLOAD_FORBIDDEN
    const dlRes1 = await request(buyerApp).get('/api/evaluations/eval_own_1/documents/doc_own_pdf?download=1');
    expect(dlRes1.status).toBe(403);
    expect(dlRes1.body.code).toBe('DOWNLOAD_FORBIDDEN');

    const dlRes2 = await request(buyerApp).get('/api/evaluations/eval_own_1/documents/doc_own_pdf?disposition=attachment');
    expect(dlRes2.status).toBe(403);
    expect(dlRes2.body.code).toBe('DOWNLOAD_FORBIDDEN');

    // 3. Buyer requesting procucev_network vendor document -> 403 VENDOR_NOT_OWNED
    const netRes = await request(buyerApp).get('/api/evaluations/eval_net_1/documents/doc_net_pdf');
    expect(netRes.status).toBe(403);
    expect(netRes.body.code).toBe('VENDOR_NOT_OWNED');

    // 4. Buyer on mode_0 -> 403 SUBSCRIPTION_REQUIRED
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
      ...buyerAccount,
      sourcingMode: 'mode_0',
      subscriptionPlan: 'free_trial',
      subscriptions: [],
    });
    const mode0Res = await request(buyerApp).get('/api/evaluations/eval_own_1/documents/doc_own_pdf');
    expect(mode0Res.status).toBe(403);
    expect(mode0Res.body.code).toBe('SUBSCRIPTION_REQUIRED');

    // 5. Buyer when doc.vendor_id is null -> 403 VENDOR_NOT_OWNED
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockResolvedValueOnce({
      doc_id: 'doc_no_vendor',
      evaluation_id: 'eval_own_1',
      vendor_id: null,
      filename: 'orphan.pdf',
      mime_type: 'application/pdf',
      storage_key: 'doc_no_vendor',
      storage_provider: 'r2',
    });
    const noVendorRes = await request(buyerApp).get('/api/evaluations/eval_own_1/documents/doc_no_vendor');
    expect(noVendorRes.status).toBe(403);
    expect(noVendorRes.body.code).toBe('VENDOR_NOT_OWNED');

    // 6. Buyer when getVendorById returns null -> DB fallback finds owned vendor -> 200 inline
    jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce(null);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce(ownVendor);
    const fallbackRes = await request(buyerApp).get('/api/evaluations/eval_own_1/documents/doc_own_pdf');
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers['content-disposition']).toMatch(/^inline;/);

    // 7. Unknown role -> 403 unauthorized
    const guestApp = createTestApp({ role: 'guest', email: 'guest@test.com' });
    const guestRes = await request(guestApp).get('/api/evaluations/eval_own_1/documents/doc_own_pdf');
    expect(guestRes.status).toBe(403);
  });

  it('hydrates criteria_results, evidence, overrides, and capped metadata on GET /api/evaluations using indexed run_id queries', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const fs = require('node:fs');
    const path = require('node:path');
    const db = new DatabaseSync(':memory:');
    db.exec(fs.readFileSync(path.join(__dirname, '../src/db/migrations/0064_vendor_evaluation_evidence_pipeline.d1.sql'), 'utf8'));
    const evPlan = db.prepare("EXPLAIN QUERY PLAN SELECT * FROM vendor_evaluation_evidence WHERE run_id IN ('r1') ORDER BY ref_id ASC").all();
    const ovPlan = db.prepare("EXPLAIN QUERY PLAN SELECT * FROM vendor_evaluation_overrides WHERE run_id IN ('r1') ORDER BY overridden_at DESC, id DESC").all();
    expect(evPlan.some((r) => /SEARCH .* USING INDEX/i.test(r.detail))).toBe(true);
    expect(ovPlan.some((r) => /SEARCH .* USING INDEX/i.test(r.detail))).toBe(true);
    expect(evPlan.some((r) => /SCAN vendor_evaluation_evidence/i.test(r.detail))).toBe(false);
    expect(ovPlan.some((r) => /SCAN vendor_evaluation_overrides/i.test(r.detail))).toBe(false);
    db.close();

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_hyd_1',
      name: 'Veera Solutions Pvt LTD',
      email: 'veera@example.com',
    });
    jest.spyOn(storeService, 'getVendorEvaluationsDurably').mockResolvedValue([
      {
        id: 'eval_hyd_1',
        vendorId: 'vend_hyd_1',
        overallScore: 2.5,
        status: 'DISQUALIFIED SUPPLIER',
        submissionDate: '2026-12-29T10:00:00Z',
        documents: [],
        questionBreakdown: [{ refId: 'M1-Q1', score: 2, weightedScore: 2.5, attachmentName: '01_M1-Q1.pdf', remarks: '' }],
      },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValue(
      new Map([
        [
          'eval_hyd_1',
          {
            run_id: 'run_hyd_1',
            evaluation_id: 'eval_hyd_1',
            rubric_version: 'v1.0',
            prompt_version: 'v2.0',
            model_id: 'gemini',
            threshold_config_version: 'v1.0',
            identity_status: 'MATCHED',
            verified_overall_score: 5,
            indicator_score_found_only: 80,
            evidence_coverage_pct: 4.17,
            status: 'DISQUALIFIED SUPPLIER',
            contradiction_count: 1,
            conflict_count: 0,
            security_flags: [],
            manual_review_required: true,
          },
        ],
      ])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceByRunIds').mockResolvedValue(
      new Map([
        [
          'run_hyd_1',
          [
            {
              run_id: 'run_hyd_1',
              ref_id: 'M1-Q1',
              module: 'M1',
              raw_score: 4,
              evidence_raw_score: 4,
              effective_score: 2,
              capped_by_selection: true,
              capped_note: null,
              weighted_score: 5,
              match_status: 'VERIFIED_MATCH',
              confidence: 'HIGH',
              document_id: 'doc_hyd_1',
              filename: '01_M1-Q1.pdf',
              reasoning: 'Matched Net 30',
              self_claimed_score: 2,
              is_contradiction: true,
            },
            {
              run_id: 'run_hyd_1',
              ref_id: 'M3-Q1',
              module: 'M3',
              parameter: 'ISO 9001:2015 Certification',
              raw_score: null,
              evidence_raw_score: null,
              effective_score: 0,
              capped_by_selection: false,
              capped_note: null,
              weighted_score: 0,
              match_status: 'NOT_FOUND',
              confidence: 'LOW',
              document_id: null,
              filename: null,
              reasoning: '',
              self_claimed_score: 0,
              is_contradiction: false,
            },
          ],
        ],
      ])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getOverridesByRunIds').mockResolvedValue(new Map());
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockResolvedValue(new Map());
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockResolvedValue(
      new Map([
        [
          'eval_hyd_1',
          [{ doc_id: 'doc_hyd_1', filename: '01_M1-Q1.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true }],
        ],
      ])
    );

    const vendorApp = createTestApp({ role: 'vendor', email: 'veera@example.com', name: 'Veera' });
    const res = await request(vendorApp).get('/api/evaluations?limit=20');
    expect(res.status).toBe(200);
    const run = res.body.data[0].evidenceRun;
    expect(run.verified_overall_score).toBe(2.5);
    expect(run.criteria_results).toHaveLength(2);
    expect(run.evidence).toHaveLength(2);
    expect(run.criteria_results[0]).toMatchObject({
      ref_id: 'M1-Q1',
      parameter: 'Commercial Payment Terms',
      max_weight: 6.25,
      raw_score: 4,
      evidence_raw_score: 4,
      effective_score: 2,
      weighted_score: 2.5,
      capped_by_selection: true,
      storage_available: true,
      capped_note: 'Capped at your selection: 2.50 / 6.25 pts (document supports 5.00 / 6.25 pts — update Compliance Option to claim higher).',
    });
    expect(run.criteria_results[1].parameter).toBe('ISO Certification');
  });

  it('caps submitted evaluation scores in POST /api/evaluations and linkRunAndDocumentsToEvaluation while keeping manual overrides unrestricted', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const querySpy = jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (/SELECT \* FROM vendor_evaluation_runs/i.test(sql)) {
        return {
          rows: [
            {
              run_id: 'run_cap_1',
              vendor_id: 'vend_cap_1',
              rubric_version: 'v1.0',
              threshold_config_version: 'v1.0',
              identity_status: 'MATCHED',
              verified_overall_score: 5,
              indicator_score_found_only: 80,
              evidence_coverage_pct: 4.17,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 0,
              manual_review_required: 0,
            },
          ],
        };
      }
      if (/SELECT \* FROM vendor_evaluation_evidence/i.test(sql)) {
        return {
          rows: [
            {
              run_id: 'run_cap_1',
              ref_id: 'M1-Q1',
              module: 'M1',
              raw_score: 4,
              weighted_score: 5,
              match_status: 'VERIFIED_MATCH',
              confidence: 'HIGH',
              reasoning: 'Matched Net 30',
              self_claimed_score: 5,
              is_contradiction: 0,
            },
            {
              run_id: 'run_cap_1',
              ref_id: 'M2-Q3',
              module: 'M2',
              raw_score: 5,
              weighted_score: 3.75,
              match_status: 'VERIFIED_MATCH',
              confidence: 'HIGH',
              reasoning: 'Lab',
              self_claimed_score: 5,
              is_contradiction: 0,
            },
            {
              run_id: 'run_cap_1',
              ref_id: 'M2-Q4',
              module: 'M2',
              raw_score: 5,
              weighted_score: 3.75,
              match_status: 'VERIFIED_MATCH',
              confidence: 'HIGH',
              reasoning: 'SLA',
              self_claimed_score: 5,
              is_contradiction: 0,
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    const linkRes = await evaluationEvidenceQueries.linkRunAndDocumentsToEvaluation({
      runId: 'run_cap_1',
      evaluationId: 'eval_cap_1',
      vendorId: 'vend_cap_1',
      submittedSelfScores: { 'M1-Q1': 2, 'M2-Q3': 1, 'M2-Q4': 0 },
    });
    expect(linkRes.linked).toBe(true);
    expect(linkRes.run.verified_overall_score).toBe(3.25);
    expect(linkRes.run.contradiction_count).toBe(3);
    const evUpdateCall = querySpy.mock.calls.find(([sql]) => /UPDATE vendor_evaluation_evidence/i.test(sql));
    expect(evUpdateCall[1][2]).toBe(2.5);
    expect(evUpdateCall[1][3]).toContain(
      'Capped at your selection: 2.50 / 6.25 pts (document supports 5.00 / 6.25 pts — update Compliance Option to claim higher).'
    );

    // POST /api/evaluations single-run pre-check also caps overallScore strictly at selected raw scores (2.50 + 0.75 + 0 = 3.25)
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_cap_1',
      name: 'Cap Vendor',
      email: 'cap@example.com',
    });
    let persistedPayload = null;
    jest.spyOn(storeService, 'createEvaluationDurably').mockImplementation(async (payload) => {
      persistedPayload = payload;
      return { ...payload, id: 'eval_cap_1' };
    });
    const vendorApp = createTestApp({ role: 'vendor', email: 'cap@example.com', name: 'Cap Vendor' });
    const postRes = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        id: 'eval_cap_1',
        run_id: 'run_cap_1',
        overallScore: 21.3,
        documents: [{ name: '01_M1-Q1.pdf', type: 'Commercial Payment Terms' }],
        questionBreakdown: [
          { refId: 'M1-Q1', score: 2, weightedScore: 2.5, attachmentName: '01_M1-Q1.pdf' },
          { refId: 'M2-Q3', score: 1, weightedScore: 0.75, attachmentName: 'm2.pdf' },
          { refId: 'M2-Q4', score: 0, weightedScore: 0, attachmentName: '' },
        ],
      });
    expect(postRes.status).toBe(201);
    expect(persistedPayload.overallScore).toBe(3.25);

    // Admin/CM manual override via overrideEvidence stays unrestricted (raw 2 -> raw 5 = 6.25)
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValue({
      run_id: 'run_cap_1',
      rubric_version: 'v1.0',
      threshold_config_version: 'v1.0',
      identity_status: 'MATCHED',
      security_flags: [],
      evidence: [
        { ref_id: 'M1-Q1', module: 'M1', raw_score: 4, evidence_raw_score: 4, self_claimed_score: 2, match_status: 'VERIFIED_MATCH', confidence: 'HIGH' },
      ],
      overrides: {},
    });
    jest.spyOn(evaluationEvidenceQueries, 'insertEvidenceOverride').mockResolvedValue({
      run_id: 'run_cap_1',
      evaluation_id: 'eval_cap_1',
      ref_id: 'M1-Q1',
      overridden_score: 5,
      overridden_by: 'admin@procucev.com',
      override_reason: 'Executive override',
      overridden_at: '2026-12-29T10:00:00Z',
    });
    jest.spyOn(evaluationEvidenceQueries, 'updateRunSummaryAfterOverride').mockResolvedValue();
    const adminApp = createTestApp({ role: 'admin', email: 'admin@procucev.com', name: 'Admin' });
    const ovRes = await request(adminApp)
      .patch('/api/evaluations/eval_cap_1/evidence/M1-Q1/override')
      .send({ overridden_score: 5, override_reason: 'Executive override' });
    expect(ovRes.status).toBe(200);
    expect(ovRes.body.data.verified_overall_score).toBe(6.25);

    // getEvidenceByRunIds & getOverridesByRunIds edge cases (empty/false storage)
    expect(await evaluationEvidenceQueries.getEvidenceByRunIds([])).toEqual(new Map());
    expect(await evaluationEvidenceQueries.getOverridesByRunIds([])).toEqual(new Map());
    const evMap = await evaluationEvidenceQueries.getEvidenceByRunIds(['run_cap_1']);
    expect(evMap.get('run_cap_1')[0].evidence_raw_score).toBe(4);
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    expect(await evaluationEvidenceQueries.getEvidenceByRunIds(['run_cap_1'])).toEqual(new Map());
    expect(await evaluationEvidenceQueries.getOverridesByRunIds(['run_cap_1'])).toEqual(new Map());
  });

  it('covers getEvidenceByRunIds/getOverridesByRunIds/getEvaluations edge branches for overrides, unknown criteria, and query errors', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const qSpy = jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (/FROM vendor_evaluation_overrides/i.test(sql)) {
        return {
          rows: [
            null,
            { run_id: 'r_ov', ref_id: 'M1-Q1', overridden_score: 5, overridden_by: 'admin', override_reason: 'First', overridden_at: '2026-12-29T11:00:00Z' },
            { run_id: 'r_ov', ref_id: 'M1-Q1', overridden_score: 3, overridden_by: 'admin', override_reason: 'Older', overridden_at: '2026-12-29T09:00:00Z' },
          ],
        };
      }
      if (/FROM vendor_evaluation_evidence/i.test(sql)) {
        return {
          rows: [
            null,
            { run_id: 'r_ev', ref_id: 'M1-Q1', module: 'M1', raw_score: null, weighted_score: 0, match_status: 'NOT_FOUND', confidence: 'LOW' },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    });

    expect(await evaluationEvidenceQueries.getEvidenceByRunIds()).toEqual(new Map());
    expect(await evaluationEvidenceQueries.getOverridesByRunIds()).toEqual(new Map());
    const evRes = await evaluationEvidenceQueries.getEvidenceByRunIds(['r_ev']);
    expect(evRes.get('r_ev')[0].effective_score).toBe(0);
    const ovRes = await evaluationEvidenceQueries.getOverridesByRunIds(['r_ov']);
    expect(ovRes.get('r_ov')['M1-Q1'].overridden_score).toBe(5);
    qSpy.mockRestore();

    // GET /api/evaluations: override on known & unknown criteria, doc_id null, uncapped item, and query error fallbacks
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({ id: 'vend_br', name: 'Br Co', email: 'br@example.com' });
    jest.spyOn(storeService, 'getVendorEvaluationsDurably').mockResolvedValue([
      { id: 'eval_br_1', vendorId: 'vend_br', overallScore: 6.25, status: 'DISQUALIFIED SUPPLIER', submissionDate: '2026-12-29T10:00:00Z', documents: [], questionBreakdown: [] },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValue(
      new Map([['eval_br_1', { run_id: 'run_br_1', evaluation_id: 'eval_br_1', rubric_version: 'v1.0', verified_overall_score: 6.25, security_flags: [] }]])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceByRunIds').mockResolvedValueOnce(
      new Map([
        [
          'run_br_1',
          [
            {
              run_id: 'run_br_1',
              ref_id: 'M1-Q1',
              module: 'M1',
              parameter: 'Custom Param',
              max_weight: 6.25,
              raw_score: 4,
              effective_score: 4,
              weighted_score: 5,
              match_status: 'VERIFIED_MATCH',
              document_id: null,
              capped_by_selection: false,
            },
            {
              run_id: 'run_br_1',
              ref_id: 'UNKNOWN-REF',
              module: 'M1',
              raw_score: null,
              effective_score: 0,
              weighted_score: 1.5,
              match_status: 'NOT_FOUND',
              document_id: null,
              capped_by_selection: false,
            },
          ],
        ],
      ])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getOverridesByRunIds').mockResolvedValueOnce(
      new Map([
        [
          'run_br_1',
          {
            'M1-Q1': { overridden_score: 5, overridden_by: 'admin', override_reason: 'ok', overridden_at: '2026-12-29T11:00:00Z' },
            'UNKNOWN-REF': { overridden_score: 3, overridden_by: 'admin', override_reason: 'ok', overridden_at: '2026-12-29T11:00:00Z' },
          },
        ],
      ])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockResolvedValue(new Map());
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockResolvedValue(new Map());

    const vendorApp = createTestApp({ role: 'vendor', email: 'br@example.com', name: 'Br' });
    const okRes = await request(vendorApp).get('/api/evaluations?limit=20');
    expect(okRes.status).toBe(200);
    const items = okRes.body.data[0].evidenceRun.criteria_results;
    expect(items[0]).toMatchObject({ parameter: 'Commercial Payment Terms', weighted_score: 6.25, storage_available: false, capped_by_selection: false, capped_note: null });
    expect(items[1]).toMatchObject({ ref_id: 'UNKNOWN-REF', weighted_score: 1.5 });
    expect(items[1].max_weight).toBeUndefined();

    // Query error catch branches on getEvidenceByRunIds & getOverridesByRunIds
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceByRunIds').mockRejectedValueOnce(new Error('ev read boom'));
    jest.spyOn(evaluationEvidenceQueries, 'getOverridesByRunIds').mockRejectedValueOnce(new Error('ov read boom'));
    const errFallbackRes = await request(vendorApp).get('/api/evaluations?limit=20');
    expect(errFallbackRes.status).toBe(200);
    expect(errFallbackRes.body.data[0].evidenceRun.criteria_results).toEqual([]);

    // POST /api/evaluations single-run pre-check fallback when getEvidenceForRun returns []
    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockResolvedValueOnce({
      run_id: 'run_empty_ev',
      rubric_version: 'v1.0',
      threshold_config_version: 'v1.0',
      verified_overall_score: 0,
      status: 'DISQUALIFIED SUPPLIER',
    });
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceForRun').mockResolvedValueOnce([]);
    jest.spyOn(storeService, 'createEvaluationDurably').mockImplementationOnce(async (p) => ({ ...p, id: 'eval_empty_ev' }));
    const emptyEvPost = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        id: 'eval_empty_ev',
        run_id: 'run_empty_ev',
        documents: [{ name: 'doc.pdf' }],
        questionBreakdown: [{ refId: 'M1-Q1', score: 2 }],
      });
    expect(emptyEvPost.status).toBe(201);
  });

  it('Issues #1, #5, #6: clones retained evidence on resubmit excluding deleted M1-Q1, overlays criterionReview override onto GET evidenceRun, and isolates submission #2 with zero files', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const vendorApp = createTestApp({ role: 'vendor', email: 'clone@example.com', name: 'Clone Vendor' });
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_clone',
      name: 'Clone Vendor Pvt Ltd',
      email: 'clone@example.com',
    });

    // Issue #1: Submitting eval_2 referencing previous_evaluation_id's run clones ONLY retained M1-Q2 into a new immutable run
    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockResolvedValueOnce({
      run_id: 'run_old_1',
      evaluation_id: 'eval_old_1',
      vendor_id: 'vend_clone',
      rubric_version: 'v1.0',
      prompt_version: 'v2.0',
      model_id: 'mock',
      threshold_config_version: 'v1.0',
      identity_status: 'MATCHED',
      verified_overall_score: 6.25,
      security_flags: ['Old flag'],
    });
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceForRun').mockResolvedValueOnce([
      {
        run_id: 'run_old_1',
        ref_id: 'M1-Q1',
        module: 'M1',
        raw_score: null,
        weighted_score: 0,
        match_status: 'IRRELEVANT_DOCUMENT',
        confidence: 'LOW',
        document_id: 'doc_old_1',
        filename: '01_M1-Q1_Unrelated.pdf',
        reasoning: 'Unrelated File',
      },
      {
        run_id: 'run_old_1',
        ref_id: 'M1-Q2',
        module: 'M1',
        raw_score: 5,
        weighted_score: 6.25,
        match_status: 'VERIFIED_MATCH',
        confidence: 'HIGH',
        document_id: 'doc_old_2',
        filename: '02_M1-Q2_Fixed.pdf',
        reasoning: 'Fixed price verified',
      },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsForRun').mockResolvedValueOnce([
      { doc_id: 'doc_old_1', run_id: 'run_old_1', evaluation_id: 'eval_old_1', vendor_id: 'vend_clone', filename: '01_M1-Q1_Unrelated.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_key: 'k1', storage_provider: 'r2', storage_available: true },
      { doc_id: 'doc_old_2', run_id: 'run_old_1', evaluation_id: 'eval_old_1', vendor_id: 'vend_clone', filename: '02_M1-Q2_Fixed.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_key: 'k2', storage_provider: 'r2', storage_available: true },
    ]);
    const saveSnapshotSpy = jest.spyOn(evaluationEvidenceQueries, 'saveEvaluationRunAndDocuments').mockResolvedValueOnce('run_new_snapshot');
    jest.spyOn(storeService, 'createEvaluationDurably').mockImplementationOnce(async (p) => ({ ...p, id: p.id || 'eval_new_2' }));

    const cloneRes = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        id: 'eval_new_2',
        previous_evaluation_id: 'eval_old_1',
        run_id: 'run_old_1',
        retained_ref_ids: ['M1-Q2'],
        removed_ref_ids: ['M1-Q1'],
        documents: [{ name: '02_M1-Q2_Fixed.pdf', type: 'Fixed Price Contract (12 Mo)' }],
        questionBreakdown: [
          { refId: 'M1-Q1', score: 0, attachmentName: '', remarks: '' },
          { refId: 'M1-Q2', score: 5, attachmentName: '02_M1-Q2_Fixed.pdf', remarks: '' },
        ],
      });
    expect(cloneRes.status).toBe(201);
    expect(cloneRes.body.data.id).toBe('eval_new_2');
    expect(cloneRes.body.data.overallScore).toBe(6.25);
    expect(cloneRes.body.data.criterionReviews).toEqual({});
    expect(cloneRes.body.data.evidenceRun.run_id).not.toBe('run_old_1');
    expect(cloneRes.body.data.evidenceRun.security_flags).toEqual([]);
    expect(cloneRes.body.data.evidenceRun.uploaded_documents.map((d) => d.filename)).toEqual(['02_M1-Q2_Fixed.pdf']);
    const q1AfterClone = cloneRes.body.data.evidenceRun.criteria_results.find((c) => c.ref_id === 'M1-Q1');
    expect(q1AfterClone.filename).toBeNull();
    expect(q1AfterClone.match_status).toBe('NOT_FOUND');
    expect(saveSnapshotSpy).toHaveBeenCalledTimes(1);

    // Issue #6: Submitting eval_3 with retained_ref_ids: [] links NO run & yields 0% with empty reviews
    jest.spyOn(storeService, 'createEvaluationDurably').mockImplementationOnce(async (p) => ({ ...p, id: 'eval_new_3' }));
    const emptySubmitRes = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        id: 'eval_new_3',
        previous_evaluation_id: 'eval_new_2',
        run_id: 'run_old_1',
        retained_ref_ids: [],
        removed_ref_ids: ['M1-Q1', 'M1-Q2'],
        documents: [{ name: 'Self-Assessment Declaration', type: 'Self-Assessment' }],
        questionBreakdown: [{ refId: 'M1-Q1', score: 0, attachmentName: '', remarks: 'fresh remark' }],
      });
    expect(emptySubmitRes.status).toBe(201);
    expect(emptySubmitRes.body.data.overallScore).toBe(0);
    expect(emptySubmitRes.body.data.evidenceRun).toBeNull();
    expect(emptySubmitRes.body.data.criterionReviews).toEqual({});

    // Issue #5a: GET /api/evaluations overlays criterionReviews manual override onto evidenceRun & filters excluded_ref_ids
    jest.spyOn(storeService, 'getVendorEvaluationsDurably').mockResolvedValueOnce([
      {
        id: 'eval_ov_1',
        vendorId: 'vend_clone',
        overallScore: 12.5,
        status: 'DISQUALIFIED SUPPLIER',
        submissionDate: '2026-12-30T12:00:00Z',
        excluded_ref_ids: ['M1-Q3'],
        documents: [{ name: '02_M1-Q2_Fixed.pdf', type: 'Fixed Price Contract (12 Mo)' }],
        questionBreakdown: [
          { refId: 'M1-Q1', score: 5, weightedScore: 6.25, attachmentName: '01_M1-Q1.pdf', remarks: 'please check' },
          { refId: 'M1-Q2', score: 5, weightedScore: 6.25, attachmentName: '02_M1-Q2_Fixed.pdf', remarks: '' },
        ],
      },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValueOnce(
      new Map([['eval_ov_1', { run_id: 'run_ov_1', evaluation_id: 'eval_ov_1', rubric_version: 'v1.0', verified_overall_score: 6.25, evidence_coverage_pct: 4.17, indicator_score_found_only: 100 }]])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceByRunIds').mockResolvedValueOnce(
      new Map([
        [
          'run_ov_1',
          [
            { run_id: 'run_ov_1', ref_id: 'M1-Q1', module: 'M1', max_weight: 6.25, raw_score: null, effective_score: 0, weighted_score: 0, match_status: 'IRRELEVANT_DOCUMENT', filename: '01_M1-Q1.pdf' },
            { run_id: 'run_ov_1', ref_id: 'M1-Q2', module: 'M1', max_weight: 6.25, raw_score: 5, effective_score: 5, weighted_score: 6.25, match_status: 'VERIFIED_MATCH', filename: '02_M1-Q2_Fixed.pdf' },
            { run_id: 'run_ov_1', ref_id: 'M1-Q3', module: 'M1', max_weight: 6.25, raw_score: 5, effective_score: 5, weighted_score: 6.25, match_status: 'VERIFIED_MATCH', filename: '03_M1-Q3_Removed.pdf' },
          ],
        ],
      ])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getOverridesByRunIds').mockResolvedValueOnce(new Map());
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockResolvedValueOnce(
      new Map([
        [
          'eval_ov_1',
          {
            'M1-Q1': {
              evaluation_id: 'eval_ov_1',
              ref_id: 'M1-Q1',
              vendor_remarks: 'please check',
              remark_status: 'APPROVED',
              reviewer_note: 'Override 5/5',
              manual_override_raw_score: 5,
              manual_override_weighted_score: 6.25,
              reviewed_by_name: 'CM Admin',
              reviewed_at: '2026-12-30T12:30:00Z',
            },
          },
        ],
      ])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockResolvedValueOnce(
      new Map([
        [
          'eval_ov_1',
          [
            { doc_id: 'd_q1', filename: '01_M1-Q1.pdf', storage_available: true },
            { doc_id: 'd_q2', filename: '02_M1-Q2_Fixed.pdf', storage_available: true },
            { doc_id: 'd_q3', filename: '03_M1-Q3_Removed.pdf', storage_available: true },
          ],
        ],
      ])
    );

    const getRes = await request(vendorApp).get('/api/evaluations?limit=20');
    expect(getRes.status).toBe(200);
    const rec = getRes.body.data[0];
    expect(rec.verifiedOverallScore).toBe(12.5);
    expect(rec.evidenceRun.verified_overall_score).toBe(12.5);
    expect(rec.evidenceRun.criteria_results.find((c) => c.ref_id === 'M1-Q1').weighted_score).toBe(6.25);
    expect(rec.evidenceRun.criteria_results.find((c) => c.ref_id === 'M1-Q1').override.overridden_score).toBe(5);
    expect(rec.evidenceRun.criteria_results.find((c) => c.ref_id === 'M1-Q3').filename).toBeNull();
    expect(rec.evidenceRun.uploaded_documents.map((d) => d.filename)).not.toContain('03_M1-Q3_Removed.pdf');
  });

  it('covers storeService retention metadata and evaluationController clone/filter/override edge branches', async () => {
    // storeService._buildEvaluationRecord optional metadata branches (pushes storeService.js >= 90% branches)
    const builtWithMeta = storeService._buildEvaluationRecord({
      vendorId: 'vend_meta',
      vendorName: 'Meta Co',
      retained_ref_ids: ['M1-Q1'],
      excluded_ref_ids: ['M1-Q2'],
      previous_evaluation_id: 'eval_prev',
    });
    expect(builtWithMeta.retained_ref_ids).toEqual(['M1-Q1']);
    expect(builtWithMeta.excluded_ref_ids).toEqual(['M1-Q2']);
    expect(builtWithMeta.previous_evaluation_id).toBe('eval_prev');

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const vendorApp = createTestApp({ role: 'vendor', email: 'edgecov@example.com', name: 'Edge Vendor' });
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_edge',
      name: 'Edge Vendor Pvt Ltd',
      email: 'edgecov@example.com',
    });

    // Multi-run clone snapshot with non-string/duplicate ref ids, doc dedup, and excluded ref stripping
    jest.spyOn(evaluationEvidenceQueries, 'getRunById')
      .mockResolvedValueOnce({
        run_id: 'run_m1',
        evaluation_id: 'eval_prev_m',
        vendor_id: 'vend_edge',
        rubric_version: 'v1.0',
        prompt_version: 'v2.0',
        model_id: 'mock',
        threshold_config_version: 'v1.0',
        identity_status: 'PARTIAL_MATCH',
        verified_overall_score: 0,
        security_flags: ['Old flag 1'],
      })
      .mockResolvedValueOnce({
        run_id: 'run_m2',
        evaluation_id: 'eval_prev_m',
        vendor_id: 'vend_edge',
        rubric_version: 'v1.0',
        prompt_version: 'v2.0',
        model_id: 'mock',
        threshold_config_version: 'v1.0',
        identity_status: 'MATCHED',
        verified_overall_score: 6.25,
        security_flags: ['Old flag 2'],
      });
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceForRun')
      .mockResolvedValueOnce([
        { run_id: 'run_m1', ref_id: 'M1-Q1', module: 'M1', raw_score: null, weighted_score: 0, match_status: 'OCR_REQUIRED', filename: 'bad_q1.pdf', document_id: 'doc_m1' },
      ])
      .mockResolvedValueOnce([
        { run_id: 'run_m2', ref_id: 'M1-Q2', module: 'M1', raw_score: 5, weighted_score: 6.25, match_status: 'VERIFIED_MATCH', filename: 'good_q2.pdf', document_id: 'doc_m2' },
      ]);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsForRun')
      .mockResolvedValueOnce([
        { doc_id: 'doc_m1', filename: 'bad_q1.pdf', mime_type: 'application/pdf', size_bytes: 50, storage_key: 'k1', storage_provider: 'r2', storage_available: true },
        { doc_id: 'doc_dup', filename: 'good_q2.pdf', mime_type: 'application/pdf', size_bytes: 50, storage_key: 'k2', storage_provider: 'r2', storage_available: true },
      ])
      .mockResolvedValueOnce([
        { doc_id: 'doc_dup', filename: 'good_q2.pdf', mime_type: 'application/pdf', size_bytes: 50, storage_key: 'k2', storage_provider: 'r2', storage_available: true },
        { doc_id: 'doc_drop', filename: 'dropped.pdf', mime_type: 'application/pdf', size_bytes: 50, storage_key: null, storage_provider: 'unavailable', storage_available: false },
      ]);
    jest.spyOn(evaluationEvidenceQueries, 'saveEvaluationRunAndDocuments').mockResolvedValueOnce('run_m_snap');
    jest.spyOn(storeService, 'createEvaluationDurably').mockImplementationOnce(async (p) => ({ ...p, id: 'eval_m_new' }));

    const multiCloneRes = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        id: 'eval_m_new',
        previous_evaluation_id: 'eval_prev_m',
        run_ids: ['run_m1', 'run_m2'],
        retained_ref_ids: ['M1-Q2', 'M1-Q2', '', 123],
        removed_ref_ids: ['M1-Q1'],
        documents: [{ name: 'good_q2.pdf', type: 'Fixed Price Contract (12 Mo)' }, { name: 'Self-Assessment Declaration', type: 'Self-Assessment' }],
        questionBreakdown: [{ refId: 'M1-Q2', score: 5, attachmentName: 'good_q2.pdf' }],
      });
    expect(multiCloneRes.status).toBe(201);
    expect(multiCloneRes.body.data.overallScore).toBe(6.25);
    expect(multiCloneRes.body.data.evidenceRun.uploaded_documents.map((d) => d.doc_id)).toEqual(['doc_dup'].map(() => expect.any(String)));

    // Fresh unlinked single run hydrates criteria_results from getLatestRunForEvaluation
    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockResolvedValueOnce({
      run_id: 'run_fresh_1',
      evaluation_id: null,
      vendor_id: 'vend_edge',
      rubric_version: 'v1.0',
      threshold_config_version: 'v1.0',
      identity_status: 'MATCHED',
      verified_overall_score: 0,
      security_flags: [],
    });
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceForRun').mockResolvedValueOnce([
      { run_id: 'run_fresh_1', ref_id: 'M1-Q1', module: 'M1', raw_score: null, weighted_score: 0, match_status: 'NOT_FOUND', filename: null, document_id: null },
    ]);
    jest.spyOn(storeService, 'createEvaluationDurably').mockImplementationOnce(async (p) => ({ ...p, id: 'eval_fresh_1' }));
    jest.spyOn(evaluationEvidenceQueries, 'linkRunAndDocumentsToEvaluation').mockResolvedValueOnce({
      linked: true,
      run: { run_id: 'run_fresh_1', evaluation_id: 'eval_fresh_1', rubric_version: 'v1.0', verified_overall_score: 0 },
    });
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValueOnce({
      run_id: 'run_fresh_1',
      evaluation_id: 'eval_fresh_1',
      rubric_version: 'v1.0',
      evidence: [
        { ref_id: 'M1-Q1', module: 'M1', raw_score: null, weighted_score: 0, match_status: 'NOT_FOUND' },
        { ref_id: 'CUSTOM-X', module: 'M1', parameter: 'Custom X', max_weight: 2, raw_score: null, weighted_score: 0, match_status: 'NOT_FOUND' },
      ],
    });
    const freshRes = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        id: 'eval_fresh_1',
        run_id: 'run_fresh_1',
        documents: [{ name: 'doc.pdf' }],
        questionBreakdown: [{ refId: 'M1-Q1', score: 0, attachmentName: 'doc.pdf' }],
      });
    expect(freshRes.status).toBe(201);
    expect(freshRes.body.data.evidenceRun.criteria_results).toHaveLength(2);

    // GET /api/evaluations: retained_ref_ids [] -> null run; retained_ref_ids with fallback doc & unverified item; override w/o weighted_score/note/name
    jest.spyOn(storeService, 'getVendorEvaluationsDurably').mockResolvedValueOnce([
      {
        id: 'eval_ret_empty',
        vendorId: 'vend_edge',
        overallScore: 0,
        status: 'DISQUALIFIED SUPPLIER',
        submissionDate: '2026-12-30T14:00:00Z',
        retained_ref_ids: [],
        documents: [],
        questionBreakdown: [],
      },
      {
        id: 'eval_ret_partial',
        vendorId: 'vend_edge',
        overallScore: 0,
        status: 'DISQUALIFIED SUPPLIER',
        submissionDate: '2026-12-30T13:00:00Z',
        retained_ref_ids: ['M1-Q2', 'UNK-OVR'],
        documents: [{ name: 'fallback_doc.pdf', type: 'Fixed Price Contract (12 Mo)' }, { name: 'Self-Assessment Declaration', type: 'Self-Assessment' }],
        questionBreakdown: [],
      },
      {
        id: 'eval_ret_zero',
        vendorId: 'vend_edge',
        overallScore: 0,
        status: 'DISQUALIFIED SUPPLIER',
        submissionDate: '2026-12-30T12:00:00Z',
        retained_ref_ids: ['M1-Q1'],
        documents: [],
        questionBreakdown: [],
      },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValueOnce(
      new Map([
        ['eval_ret_empty', { run_id: 'r_empty', evaluation_id: 'eval_ret_empty', rubric_version: 'v1.0', verified_overall_score: 0 }],
        ['eval_ret_partial', { run_id: 'r_part', evaluation_id: 'eval_ret_partial', rubric_version: 'v1.0', verified_overall_score: 0 }],
        ['eval_ret_zero', { run_id: 'r_zero', evaluation_id: 'eval_ret_zero', rubric_version: 'v1.0', verified_overall_score: 0 }],
      ])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceByRunIds').mockResolvedValueOnce(
      new Map([
        ['r_empty', []],
        [
          'r_part',
          [
            { run_id: 'r_part', ref_id: 'M1-Q2', module: 'M1', max_weight: 6.25, raw_score: null, effective_score: 0, weighted_score: 0, match_status: 'NOT_FOUND', filename: null },
            { run_id: 'r_part', ref_id: 'UNK-OVR', module: 'M1', raw_score: null, effective_score: 0, weighted_score: 1, match_status: 'NOT_FOUND', filename: null },
          ],
        ],
        ['r_zero', []],
      ])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getOverridesByRunIds').mockResolvedValueOnce(new Map());
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockResolvedValueOnce(
      new Map([
        [
          'eval_ret_partial',
          {
            'M1-Q2': { evaluation_id: 'eval_ret_partial', ref_id: 'M1-Q2', manual_override_raw_score: 4, manual_override_weighted_score: null, reviewed_by_role: 'admin' },
            'UNK-OVR': { evaluation_id: 'eval_ret_partial', ref_id: 'UNK-OVR', manual_override_raw_score: 3, manual_override_weighted_score: null, reviewed_by_name: null, reviewed_by_role: null },
          },
        ],
      ])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockResolvedValueOnce(
      new Map([
        ['eval_ret_partial', [null, { doc_id: 'd_fb', filename: 'fallback_doc.pdf', storage_available: true }]],
      ])
    );

    const edgeGet = await request(vendorApp).get('/api/evaluations?limit=20');
    expect(edgeGet.status).toBe(200);
    const byId = new Map(edgeGet.body.data.map((e) => [e.id, e]));
    expect(byId.get('eval_ret_empty').evidenceRun).toBeNull();
    expect(byId.get('eval_ret_partial').evidenceRun.verified_overall_score).toBe(6);
    expect(byId.get('eval_ret_partial').evidenceRun.uploaded_documents.map((d) => d.filename)).toEqual(['fallback_doc.pdf']);
    expect(byId.get('eval_ret_zero').evidenceRun.evidence_coverage_pct).toBe(0);
    expect(byId.get('eval_ret_zero').evidenceRun.indicator_score_found_only).toBeNull();
  });

  it('POST /api/evaluations enforces N/A mandatory remarks, blocks all-24 N/A, overrides stale verified score, and reduces M2 denominator (11.25 / 96.25 = 11.69%)', async () => {
    const { getRubric } = require('../src/config/evaluationRubricRegistry');
    const allRefs = getRubric('v1.0').criteria.map((c) => c.refId);
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const vendorApp = createTestApp({ role: 'vendor', email: 'na-vendor@example.com', name: 'NA Vendor' });
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
      id: 'vend_na',
      name: 'NA Vendor Pvt Ltd',
      email: 'na-vendor@example.com',
    });

    // 1. Blank/whitespace N/A remark -> 400 listing offending refId
    const blankRemarkRes = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        documents: [{ name: 'Self-Assessment Declaration', type: 'Self-Assessment' }],
        self_scores: { 'M1-Q1': 'NA', 'M1-Q2': 5 },
        not_applicable_ref_ids: ['M1-Q1'],
        questionBreakdown: [
          { refId: 'M1-Q1', score: 0, is_not_applicable: true, compliance_status: 'NOT_APPLICABLE', remarks: '   ' },
          { refId: 'M1-Q2', score: 5, remarks: '' },
        ],
      });
    expect(blankRemarkRes.status).toBe(400);
    expect(blankRemarkRes.body.missingRemarkRefIds).toContain('M1-Q1');

    // 2. All 24 N/A -> 400
    const allNaRes = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        documents: [{ name: 'Self-Assessment Declaration', type: 'Self-Assessment' }],
        not_applicable_ref_ids: allRefs,
        questionBreakdown: allRefs.map((refId) => ({
          refId,
          score: 0,
          is_not_applicable: true,
          compliance_status: 'NOT_APPLICABLE',
          remarks: 'Not applicable',
        })),
      });
    expect(allNaRes.status).toBe(400);
    expect(allNaRes.body.error).toMatch(/At least one evaluation criterion must be applicable/i);

    // 3. Valid M2-Q1 N/A with stale verified score on M2-Q1 ignored -> M2-Q2..Q4 5/5 each = 5.00 -> 15.00 / 15 = 15% overall
    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockResolvedValueOnce({
      run_id: 'run_m2_stale',
      evaluation_id: 'eval_prev_na',
      vendor_id: 'vend_na',
      rubric_version: 'v1.0',
      prompt_version: 'v2.0',
      model_id: 'mock',
      threshold_config_version: 'v1.0',
      identity_status: 'MATCHED',
      verified_overall_score: 15,
      security_flags: [],
    });
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceForRun').mockResolvedValueOnce([
      { run_id: 'run_m2_stale', ref_id: 'M2-Q1', module: 'M2', raw_score: 5, weighted_score: 3.75, match_status: 'VERIFIED_MATCH', filename: 'stale_q1.pdf', document_id: 'd1' },
      { run_id: 'run_m2_stale', ref_id: 'M2-Q2', module: 'M2', raw_score: 5, weighted_score: 3.75, match_status: 'VERIFIED_MATCH', filename: 'q2.pdf', document_id: 'd2' },
      { run_id: 'run_m2_stale', ref_id: 'M2-Q3', module: 'M2', raw_score: 5, weighted_score: 3.75, match_status: 'VERIFIED_MATCH', filename: 'q3.pdf', document_id: 'd3' },
      { run_id: 'run_m2_stale', ref_id: 'M2-Q4', module: 'M2', raw_score: 5, weighted_score: 3.75, match_status: 'VERIFIED_MATCH', filename: 'q4.pdf', document_id: 'd4' },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsForRun').mockResolvedValueOnce([
      { doc_id: 'd1', filename: 'stale_q1.pdf', mime_type: 'application/pdf', size_bytes: 50, storage_key: 'k1', storage_provider: 'r2', storage_available: true },
      { doc_id: 'd2', filename: 'q2.pdf', mime_type: 'application/pdf', size_bytes: 50, storage_key: 'k2', storage_provider: 'r2', storage_available: true },
      { doc_id: 'd3', filename: 'q3.pdf', mime_type: 'application/pdf', size_bytes: 50, storage_key: 'k3', storage_provider: 'r2', storage_available: true },
      { doc_id: 'd4', filename: 'q4.pdf', mime_type: 'application/pdf', size_bytes: 50, storage_key: 'k4', storage_provider: 'r2', storage_available: true },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'saveEvaluationRunAndDocuments').mockResolvedValueOnce('run_m2_snap');
    let persistedPayload = null;
    jest.spyOn(storeService, 'createEvaluationDurably').mockImplementationOnce(async (p) => {
      persistedPayload = p;
      return { ...p, id: 'eval_na_ok' };
    });

    const okRes = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        previous_evaluation_id: 'eval_prev_na',
        run_ids: ['run_m2_stale'],
        documents: [
          { name: 'q2.pdf', type: 'Equipment Automation' },
          { name: 'q3.pdf', type: 'In-House R&D / Testing' },
          { name: 'q4.pdf', type: '24/7 Technical Support' },
        ],
        not_applicable_ref_ids: ['M2-Q1'],
        retained_ref_ids: ['M2-Q2', 'M2-Q3', 'M2-Q4'],
        removed_ref_ids: [],
        questionBreakdown: [
          { refId: 'M2-Q1', score: 0, is_not_applicable: true, compliance_status: 'NOT_APPLICABLE', remarks: 'No physical BOQ' },
          { refId: 'M2-Q2', score: 5, attachmentName: 'q2.pdf', remarks: '' },
          { refId: 'M2-Q3', score: 5, attachmentName: 'q3.pdf', remarks: '' },
          { refId: 'M2-Q4', score: 5, attachmentName: 'q4.pdf', remarks: '' },
        ],
      });
    expect(okRes.status).toBe(201);
    expect(okRes.body.data.overallScore).toBe(11.69);
    expect(persistedPayload.not_applicable_ref_ids).toEqual(['M2-Q1']);
    expect(persistedPayload.questionBreakdown.find((q) => q.refId === 'M2-Q1')).toMatchObject({
      is_not_applicable: true,
      compliance_status: 'NOT_APPLICABLE',
      weightedScore: 0,
    });
    expect(okRes.body.data.evidenceRun.criteria_results.find((c) => c.ref_id === 'M2-Q1')).toMatchObject({
      is_not_applicable: true,
      match_status: 'NOT_APPLICABLE',
      weighted_score: 0,
    });
    expect(okRes.body.data.evidenceRun.criteria_results.find((c) => c.ref_id === 'M2-Q2')).toMatchObject({
      max_weight: 3.75,
      weighted_score: 3.75,
    });
    expect(okRes.body.data.evidenceRun.applicable_max_weight).toBe(96.25);

    // 4. Cover vendor_remarks, missing remarks field, and filterRunByRetainedRefs with retained=[] + NA set
    const noRemarkFieldRes = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        documents: [{ name: 'Self-Assessment Declaration', type: 'Self-Assessment' }],
        not_applicable_ref_ids: ['M1-Q1', 'M1-Q2'],
        questionBreakdown: [
          { refId: 'M1-Q1', score: 0, is_not_applicable: true, vendor_remarks: 'Valid vendor remark' },
          { refId: 'M1-Q2', score: 0, is_not_applicable: true },
        ],
      });
    expect(noRemarkFieldRes.status).toBe(400);
    expect(noRemarkFieldRes.body.missingRemarkRefIds).toEqual(['M1-Q2']);

    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockResolvedValueOnce({
      run_id: 'run_na_vr',
      evaluation_id: 'eval_prev_vr',
      vendor_id: 'vend_na',
      rubric_version: 'v1.0',
      prompt_version: 'v2.0',
      model_id: 'mock',
      threshold_config_version: 'v1.0',
      identity_status: 'MATCHED',
      verified_overall_score: 0,
      security_flags: [],
    });
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceForRun').mockResolvedValueOnce([
      { run_id: 'run_na_vr', ref_id: 'M1-Q1', module: 'M1', raw_score: 4, weighted_score: 5, match_status: 'VERIFIED_MATCH', filename: 'old.pdf', document_id: 'd_old' },
      { run_id: 'run_na_vr', ref_id: 'M1-Q2', module: 'M1', raw_score: 5, weighted_score: 6.25, match_status: 'VERIFIED_MATCH', filename: 'q2.pdf', document_id: 'd_q2' },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsForRun').mockResolvedValueOnce([
      { doc_id: 'd_q2', filename: 'q2.pdf', mime_type: 'application/pdf', size_bytes: 50, storage_key: 'k2', storage_provider: 'r2', storage_available: true },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'saveEvaluationRunAndDocuments').mockResolvedValueOnce('run_na_vr_snap');
    jest.spyOn(storeService, 'createEvaluationDurably').mockImplementationOnce(async (p) => ({ ...p, id: 'eval_na_vr' }));
    const vrRes = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        previous_evaluation_id: 'eval_prev_vr',
        run_ids: ['run_na_vr'],
        documents: [{ name: 'q2.pdf', type: 'Fixed Price Contract (12 Mo)' }],
        not_applicable_ref_ids: ['M1-Q1'],
        retained_ref_ids: ['M1-Q2'],
        removed_ref_ids: [],
        questionBreakdown: [
          { refId: 'M1-Q1', score: 0, is_not_applicable: true, vendor_remarks: 'NA via vendor_remarks' },
          { refId: 'M1-Q2', score: 5, attachmentName: 'q2.pdf', remarks: '' },
        ],
      });
    expect(vrRes.status).toBe(201);
    expect(vrRes.body.data.evidenceRun.criteria_results.find((c) => c.ref_id === 'M1-Q1').match_status).toBe('NOT_APPLICABLE');
    expect(vrRes.body.data.evidenceRun.criteria_results.find((c) => c.ref_id === 'M1-Q2').weighted_score).toBe(6.25);

    // 5. Cover filterRunByRetainedRefs with retained=[] + NA set and excluded ref with raw_score=5
    jest.spyOn(storeService, 'getVendorEvaluationsDurably').mockResolvedValueOnce([
      {
        id: 'eval_na_only',
        vendorId: 'vend_na',
        email: 'na-vendor@example.com',
        overallScore: 0,
        status: 'DISQUALIFIED SUPPLIER',
        submissionDate: '2026-12-31T06:00:00Z',
        retained_ref_ids: [],
        not_applicable_ref_ids: ['M1-Q1'],
        documents: [],
        questionBreakdown: [{ refId: 'M1-Q1', score: 0, is_not_applicable: true, remarks: 'NA only' }],
      },
      {
        id: 'eval_na_excl',
        vendorId: 'vend_na',
        email: 'na-vendor@example.com',
        overallScore: 0,
        status: 'DISQUALIFIED SUPPLIER',
        submissionDate: '2026-12-31T05:00:00Z',
        excluded_ref_ids: ['M1-Q2'],
        not_applicable_ref_ids: ['M1-Q1'],
        documents: [{ name: 'keep.pdf', type: 'T' }, { name: 'Self-Assessment Declaration', type: 'Self-Assessment' }],
        questionBreakdown: [{ refId: 'M1-Q1', score: 0, is_not_applicable: true, remarks: 'NA' }],
      },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValueOnce(
      new Map([
        ['eval_na_only', { run_id: 'r_only', rubric_version: 'v1.0', verified_overall_score: 0, identity_status: 'MATCHED' }],
        ['eval_na_excl', { run_id: 'r_excl', rubric_version: 'v1.0', verified_overall_score: 0, identity_status: 'MATCHED' }],
      ])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceByRunIds').mockResolvedValueOnce(
      new Map([
        ['r_only', [{ run_id: 'r_only', ref_id: 'M1-Q1', module: 'M1', max_weight: 6.25, raw_score: null, weighted_score: 0, match_status: 'NOT_FOUND' }]],
        ['r_excl', [
          { run_id: 'r_excl', ref_id: 'M1-Q1', module: 'M1', max_weight: 6.25, raw_score: 4, weighted_score: 5, match_status: 'VERIFIED_MATCH' },
          { run_id: 'r_excl', ref_id: 'M1-Q2', module: 'M1', max_weight: 6.25, raw_score: 5, weighted_score: 6.25, match_status: 'VERIFIED_MATCH' },
        ]],
      ])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getOverridesByRunIds').mockResolvedValueOnce(new Map());
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockResolvedValueOnce(new Map());
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockResolvedValueOnce(
      new Map([['eval_na_excl', [{ doc_id: 'dk', filename: 'keep.pdf', storage_available: true }]]])
    );
    const naGetRes = await request(vendorApp).get('/api/evaluations');
    expect(naGetRes.status).toBe(200);

    // 6. Cover markNotApplicableItem remarks fallback + filterRunByRetainedRefs all-NA & document_id fallback
    const { getRubric: getRubricCov } = require('../src/config/evaluationRubricRegistry');
    const allRefsCov = getRubricCov('v1.0').criteria.map((c) => c.refId);
    jest.spyOn(evaluationEvidenceQueries, 'getRunById').mockResolvedValueOnce({
      run_id: 'run_na_rmk',
      evaluation_id: 'eval_prev_rmk',
      vendor_id: 'vend_na',
      rubric_version: 'v1.0',
      prompt_version: 'v2.0',
      model_id: 'mock',
      threshold_config_version: 'v1.0',
      identity_status: 'MATCHED',
      verified_overall_score: 0,
      security_flags: [],
    });
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceForRun').mockResolvedValueOnce([
      { run_id: 'run_na_rmk', ref_id: 'M1-Q1', module: 'M1', raw_score: 4, weighted_score: 5, match_status: 'VERIFIED_MATCH', filename: 'old.pdf', document_id: 'd_old' },
      { run_id: 'run_na_rmk', ref_id: 'M1-Q2', module: 'M1', raw_score: 5, weighted_score: 6.25, match_status: 'VERIFIED_MATCH', filename: 'q2.pdf', document_id: 'd_q2' },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsForRun').mockResolvedValueOnce([
      { document_id: 'd_q2', filename: 'q2.pdf', mime_type: 'application/pdf', size_bytes: 50, storage_key: 'k2', storage_provider: 'r2', storage_available: true },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'saveEvaluationRunAndDocuments').mockResolvedValueOnce('run_na_rmk_snap');
    jest.spyOn(storeService, 'createEvaluationDurably').mockImplementationOnce(async (p) => ({ ...p, id: 'eval_na_rmk' }));
    const rmkRes = await request(vendorApp)
      .post('/api/evaluations')
      .send({
        previous_evaluation_id: 'eval_prev_rmk',
        run_ids: ['run_na_rmk'],
        documents: [{ name: 'q2.pdf', type: 'Fixed Price Contract (12 Mo)' }],
        not_applicable_ref_ids: ['M1-Q1'],
        retained_ref_ids: ['M1-Q2'],
        removed_ref_ids: [],
        questionBreakdown: [
          { refId: 'M1-Q1', score: 0, is_not_applicable: true, remarks: 'NA via remarks' },
          { refId: 'M1-Q2', score: 5, attachmentName: 'q2.pdf', remarks: '' },
        ],
      });
    expect(rmkRes.status).toBe(201);

    jest.spyOn(storeService, 'getVendorEvaluationsDurably').mockResolvedValueOnce([
      {
        id: 'eval_all_na_get',
        vendorId: 'vend_na',
        email: 'na-vendor@example.com',
        overallScore: 0,
        status: 'DISQUALIFIED SUPPLIER',
        submissionDate: '2026-12-31T06:30:00Z',
        not_applicable_ref_ids: allRefsCov,
        documents: [{ name: 'keep.pdf', type: 'T' }],
        questionBreakdown: [{ refId: 'M1-Q1', score: 0, is_not_applicable: true, remarks: 'NA' }],
      },
    ]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValueOnce(
      new Map([['eval_all_na_get', { run_id: 'r_all_na', rubric_version: 'v1.0', verified_overall_score: 0, identity_status: 'MATCHED' }]])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvidenceByRunIds').mockResolvedValueOnce(
      new Map([['r_all_na', [
        { run_id: 'r_all_na', ref_id: 'M1-Q1', module: 'M1', max_weight: 6.25, raw_score: 4, weighted_score: null, match_status: 'VERIFIED_MATCH', document_id: 'doc_x', filename: 'keep.pdf' },
        { run_id: 'r_all_na', ref_id: 'M1-Q2', module: 'M1', max_weight: 0, raw_score: 4, weighted_score: null, match_status: 'VERIFIED_MATCH', filename: null },
      ]]])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getOverridesByRunIds').mockResolvedValueOnce(new Map());
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockResolvedValueOnce(new Map());
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockResolvedValueOnce(
      new Map([['eval_all_na_get', [{ document_id: 'doc_x', filename: 'keep.pdf', storage_available: true }]]])
    );
    const allNaGet = await request(vendorApp).get('/api/evaluations');
    expect(allNaGet.status).toBe(200);
  });
});
