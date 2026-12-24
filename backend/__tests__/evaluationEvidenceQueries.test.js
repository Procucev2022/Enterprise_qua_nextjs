const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const pool = require('../src/db/pool');
const evaluationEvidenceQueries = require('../src/db/evaluationEvidenceQueries');

describe('evaluationEvidenceQueries — Dual-DB (.rows normalization) & SQLite Migration', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('12. Dual-DB helper reads normalized .rows on Worker D1 style mocks as well as PostgreSQL', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const querySpy = jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (sql.includes('FROM vendor_evaluation_runs') && sql.includes('LIMIT 1')) {
        return {
          rows: [
            {
              run_id: 'run_d1_1',
              evaluation_id: 'eval_1',
              vendor_id: 'vend_1',
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'gemini-2.5-flash',
              threshold_config_version: 'v1.0',
              identity_status: 'MATCHED',
              identity_details_json: JSON.stringify({ extracted_gstin: '29AABCA1234F1Z5' }),
              verified_overall_score: 82.5,
              indicator_score_found_only: 88,
              evidence_coverage_pct: 91.67,
              status: 'PREFERRED ENTERPRISE SUPPLIER',
              contradiction_count: 0,
              conflict_count: 0,
              security_flags_json: '[]',
              manual_review_required: 0,
              created_at: '2026-12-23T05:00:00Z',
            },
          ],
          // Deliberately include .results to verify helpers read .rows, NOT raw .results
          results: [],
        };
      }
      if (sql.includes('FROM vendor_evaluation_evidence')) {
        return {
          rows: [
            {
              run_id: 'run_d1_1',
              ref_id: 'M1-Q1',
              module: 'M1',
              raw_score: 5,
              weighted_score: 6.25,
              match_status: 'VERIFIED_MATCH',
              confidence: 'HIGH',
              quote_verified: 1,
              is_contradiction: 0,
            },
          ],
        };
      }
      if (sql.includes('FROM vendor_evaluation_overrides')) {
        return {
          rows: [
            {
              id: 1,
              run_id: 'run_d1_1',
              evaluation_id: 'eval_1',
              ref_id: 'M1-Q1',
              overridden_score: 4,
              overridden_by: 'admin@procucev.com',
              override_reason: 'Adjusted after audit call',
              overridden_at: '2026-12-23T06:00:00Z',
            },
          ],
        };
      }
      return { rows: [] };
    });

    const latest = await evaluationEvidenceQueries.getLatestRunForEvaluation('eval_1');
    expect(latest).not.toBeNull();
    expect(latest.run_id).toBe('run_d1_1');
    expect(latest.manual_review_required).toBe(false);
    expect(latest.evidence).toHaveLength(1);
    expect(latest.evidence[0].quote_verified).toBe(true);
    expect(latest.overrides['M1-Q1'].overridden_score).toBe(4);
    expect(querySpy).toHaveBeenCalled();

    const byIds = await evaluationEvidenceQueries.getLatestRunsByEvaluationIds(['eval_1']);
    expect(byIds instanceof Map).toBe(true);
  });

  test('saveEvaluationRun writes run, evidence, and reusable facts sequentially', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const calls = [];
    jest.spyOn(pool, 'query').mockImplementation(async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [] };
    });

    const runId = await evaluationEvidenceQueries.saveEvaluationRun(
      {
        run_id: 'run_save_1',
        rubric_version: 'v1.0',
        prompt_version: 'v2.0',
        model_id: 'mock',
        threshold_config_version: 'v1.0',
        identity_status: 'MATCHED',
        verified_overall_score: 12.5,
        indicator_score_found_only: 100,
        evidence_coverage_pct: 8.33,
        criteria_results: [
          {
            ref_id: 'M1-Q1',
            module: 'M1',
            raw_score: 5,
            weighted_score: 6.25,
            match_status: 'VERIFIED_MATCH',
            confidence: 'HIGH',
            quote_verified: true,
            is_contradiction: false,
          },
        ],
        extracted_facts: [
          {
            fact_key: 'gstin',
            value_normalized: '29AABCA1234F1Z5',
            doc_authority: 'OFFICIAL_CERT_OR_GOV',
          },
        ],
      },
      { evaluationId: 'eval_1', vendorId: 'vend_1' }
    );

    expect(runId).toBe('run_save_1');
    expect(calls).toHaveLength(3);
    expect(calls[0].sql).toContain('INSERT INTO vendor_evaluation_runs');
    expect(calls[1].sql).toContain('INSERT INTO vendor_evaluation_evidence');
    expect(calls[2].sql).toContain('INSERT INTO vendor_extracted_facts');
  });

  test('0063 D1 migration applies cleanly on node:sqlite and serves indexed lookups', () => {
    const db = new DatabaseSync(':memory:');
    const migrationSql = fs.readFileSync(
      path.resolve(__dirname, '../src/db/migrations/0064_vendor_evaluation_evidence_pipeline.d1.sql'),
      'utf8'
    );
    db.exec(migrationSql);

    const planRun = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM vendor_evaluation_runs WHERE evaluation_id = ? ORDER BY created_at DESC LIMIT 1')
      .all('eval_1');
    expect(planRun.map((r) => r.detail).join(' ')).toContain('idx_eval_runs_evaluation_id');

    const planEv = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM vendor_evaluation_evidence WHERE run_id = ? ORDER BY ref_id ASC')
      .all('run_1');
    expect(planEv.map((r) => r.detail).join(' ')).toContain('SEARCH vendor_evaluation_evidence USING INDEX');

    const planFacts = db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM vendor_extracted_facts WHERE vendor_id = ?')
      .all('vend_1');
    expect(planFacts.map((r) => r.detail).join(' ')).toContain('idx_vendor_extracted_facts_vendor');
  });

  test('covers override insert, run summary update, document helpers, reusable facts, and linkRunAndDocumentsToEvaluation branches', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

    let mockRunRow = {
      run_id: 'run_link_1',
      evaluation_id: null,
      vendor_id: 'vend_1',
      rubric_version: 'v1.0',
      prompt_version: 'v2.0',
      model_id: 'mock',
      threshold_config_version: 'v1.0',
      identity_status: 'MATCHED',
      verified_overall_score: 0,
      evidence_coverage_pct: 0,
      contradiction_count: 0,
      conflict_count: 0,
      manual_review_required: 0,
    };

    jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (sql.includes('SELECT * FROM vendor_evaluation_runs WHERE run_id = $1')) {
        return { rows: mockRunRow ? [mockRunRow] : [] };
      }
      if (sql.includes('SELECT * FROM vendor_evaluation_evidence')) {
        return {
          rows: [
            { run_id: 'run_link_1', ref_id: 'M1-Q1', module: 'M1', raw_score: 2, weighted_score: 2.5, match_status: 'VERIFIED_MATCH', confidence: 'HIGH', quote_verified: 1, is_contradiction: 0 },
            { run_id: 'run_link_1', ref_id: 'M1-Q2', module: 'M1', raw_score: 5, weighted_score: 6.25, match_status: 'VERIFIED_MATCH', confidence: 'HIGH', quote_verified: 1, is_contradiction: 0 },
          ],
        };
      }
      if (sql.includes('SELECT * FROM vendor_evaluation_documents')) {
        return {
          rows: [
            {
              doc_id: 'doc_1',
              run_id: 'run_link_1',
              evaluation_id: 'eval_1',
              vendor_id: 'vend_1',
              filename: 'iso.pdf',
              mime_type: 'application/pdf',
              size_bytes: 512,
              storage_key: 'doc_1',
              storage_provider: 'r2',
              uploaded_by: 'v@apex.in',
            },
          ],
        };
      }
      if (sql.includes('SELECT * FROM vendor_extracted_facts')) {
        return { rows: [{ vendor_id: 'vend_1', fact_key: 'gstin', value_normalized: '29AABCA1234F1Z5' }] };
      }
      return { rows: [] };
    });

    // Override insert & summary update
    const ov = await evaluationEvidenceQueries.insertEvidenceOverride({
      runId: 'run_link_1',
      evaluationId: 'eval_1',
      refId: 'M1-Q1',
      overriddenScore: 5,
      overriddenBy: 'admin@procucev.com',
      overrideReason: 'Verified addendum',
    });
    expect(ov.overridden_score).toBe(5);

    await evaluationEvidenceQueries.updateRunSummaryAfterOverride('run_link_1', {
      verified_overall_score: 62.5,
      indicator_score_found_only: 100,
      evidence_coverage_pct: 50,
      status: 'DISQUALIFIED SUPPLIER',
      contradiction_count: 1,
      conflict_count: 0,
      manual_review_required: true,
    });

    // Reusable facts
    const facts = await evaluationEvidenceQueries.getReusableFactsForVendor('vend_1');
    expect(facts).toHaveLength(1);

    // Document CRUD helpers
    await evaluationEvidenceQueries.saveEvaluationDocumentRecord({
      doc_id: 'doc_1',
      run_id: 'run_link_1',
      vendor_id: 'vend_1',
      filename: 'iso.pdf',
      mime_type: 'application/pdf',
      size_bytes: 512,
      storage_key: 'doc_1',
      storage_provider: 'r2',
    });
    const doc = await evaluationEvidenceQueries.getEvaluationDocumentById('doc_1');
    expect(doc.storage_available).toBe(true);
    const runDocs = await evaluationEvidenceQueries.getEvaluationDocumentsForRun('run_link_1');
    expect(runDocs).toHaveLength(1);
    const evalDocs = await evaluationEvidenceQueries.getEvaluationDocumentsForEvaluation('eval_1');
    expect(evalDocs).toHaveLength(1);

    // linkRunAndDocumentsToEvaluation: success with contradiction recomputation
    const linked = await evaluationEvidenceQueries.linkRunAndDocumentsToEvaluation({
      runId: 'run_link_1',
      evaluationId: 'eval_1',
      vendorId: 'vend_1',
      submittedSelfScores: { 'M1-Q1': 5, 'M1-Q2': 5 },
    });
    expect(linked.linked).toBe(true);
    expect(linked.run.contradiction_count).toBe(1);
    expect(linked.run.manual_review_required).toBe(true);

    // linkRunAndDocumentsToEvaluation: VENDOR_MISMATCH
    const mismatch = await evaluationEvidenceQueries.linkRunAndDocumentsToEvaluation({
      runId: 'run_link_1',
      evaluationId: 'eval_1',
      vendorId: 'vend_other',
    });
    expect(mismatch.reason).toBe('VENDOR_MISMATCH');

    // linkRunAndDocumentsToEvaluation: ALREADY_LINKED
    mockRunRow = { ...mockRunRow, evaluation_id: 'eval_existing' };
    const already = await evaluationEvidenceQueries.linkRunAndDocumentsToEvaluation({
      runId: 'run_link_1',
      evaluationId: 'eval_new',
      vendorId: 'vend_1',
    });
    expect(already.reason).toBe('ALREADY_LINKED');

    // linkRunAndDocumentsToEvaluation: RUN_NOT_FOUND
    mockRunRow = null;
    const missing = await evaluationEvidenceQueries.linkRunAndDocumentsToEvaluation({
      runId: 'run_missing',
      evaluationId: 'eval_new',
      vendorId: 'vend_1',
    });
    expect(missing.reason).toBe('RUN_NOT_FOUND');

    // No-storage guard paths
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    expect(await evaluationEvidenceQueries.getRunById('run_1')).toBeNull();
    expect(await evaluationEvidenceQueries.getLatestRunForEvaluation('eval_1')).toBeNull();
    expect(await evaluationEvidenceQueries.getLatestRunsByEvaluationIds(['eval_1'])).toEqual(new Map());
    expect(await evaluationEvidenceQueries.getEvidenceForRun('run_1')).toEqual([]);
    expect(await evaluationEvidenceQueries.getLatestOverridesForRun('run_1')).toEqual({});
    expect(await evaluationEvidenceQueries.insertEvidenceOverride({})).toBeNull();
    expect(await evaluationEvidenceQueries.getReusableFactsForVendor('v')).toEqual([]);
    expect(await evaluationEvidenceQueries.saveEvaluationDocumentRecord({ doc_id: 'd' })).toBeNull();
    expect(await evaluationEvidenceQueries.getEvaluationDocumentById('d')).toBeNull();
    expect(await evaluationEvidenceQueries.getEvaluationDocumentsForRun('r')).toEqual([]);
    expect(await evaluationEvidenceQueries.getEvaluationDocumentsForEvaluation('e')).toEqual([]);
    expect((await evaluationEvidenceQueries.linkRunAndDocumentsToEvaluation({ runId: 'r', evaluationId: 'e' })).linked).toBe(false);
  });

  test('normalizers handle null and invalid JSON gracefully', () => {
    expect(evaluationEvidenceQueries.normalizeRunRow(null)).toBeNull();
    expect(evaluationEvidenceQueries.normalizeEvidenceRow(null)).toBeNull();
    expect(evaluationEvidenceQueries.normalizeOverrideRow(null)).toBeNull();
    const run = evaluationEvidenceQueries.normalizeRunRow({
      run_id: 'r1',
      rubric_version: 'v1.0',
      prompt_version: 'v2.0',
      model_id: 'm',
      threshold_config_version: 'v1.0',
      identity_status: 'MATCHED',
      identity_details_json: '{invalid-json',
      security_flags_json: { already: 'object' },
      manual_review_required: true,
    });
    expect(run.identity_details).toBeNull();
    expect(run.manual_review_required).toBe(true);

    // Populated & minimal normalizer branches
    const fullEv = evaluationEvidenceQueries.normalizeEvidenceRow({
      run_id: 'r1',
      ref_id: 'M1-Q1',
      module: 'M1',
      raw_score: 5,
      weighted_score: 6.25,
      selected_option: 'Net 60',
      extracted_value: '60',
      match_status: 'VERIFIED_MATCH',
      confidence: 'HIGH',
      doc_authority: 'OFFICIAL_CERT_OR_GOV',
      document_id: 'd1',
      filename: 'f.pdf',
      unit_type: 'page',
      unit_ref: '1',
      evidence_quote: 'Net 60 days',
      quote_verified: true,
      expiry_date: '2029-01-01',
      conflict_notes: 'none',
      reasoning: 'ok',
      self_claimed_score: 5,
      is_contradiction: true,
      created_at: '2026-12-23T00:00:00Z',
    });
    expect(fullEv.is_contradiction).toBe(true);
    expect(fullEv.self_claimed_score).toBe(5);

    const minOv = evaluationEvidenceQueries.normalizeOverrideRow({
      run_id: 'r1',
      ref_id: 'M1-Q1',
      overridden_score: 4,
      overridden_by: 'admin',
      override_reason: 'ok',
    });
    expect(minOv.id).toBeNull();
    expect(minOv.evaluation_id).toBeNull();
  });

  test('covers getLatestRunsByEvaluationIds empty/duplicate and saveEvaluationRun without storage', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    expect(await evaluationEvidenceQueries.saveEvaluationRun(null)).toBeNull();
    expect(await evaluationEvidenceQueries.getLatestRunsByEvaluationIds([])).toEqual(new Map());

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    expect(await evaluationEvidenceQueries.getLatestRunsByEvaluationIds(['', null])).toEqual(new Map());
    jest.spyOn(pool, 'query').mockResolvedValue({
      rows: [
        { run_id: 'r1', evaluation_id: 'e1', rubric_version: 'v1.0', prompt_version: 'v2.0', model_id: 'm', threshold_config_version: 'v1.0', identity_status: 'MATCHED' },
        { run_id: 'r0', evaluation_id: 'e1', rubric_version: 'v1.0', prompt_version: 'v2.0', model_id: 'm', threshold_config_version: 'v1.0', identity_status: 'MATCHED' },
      ],
    });
    const map = await evaluationEvidenceQueries.getLatestRunsByEvaluationIds(['e1', 'e1']);
    expect(map.get('e1').run_id).toBe('r1');
  });

  test('covers minimal/default field branches in saveEvaluationRun, linkRunAndDocumentsToEvaluation, and updateRunSummaryAfterOverride', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const calls = [];
    jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      calls.push(sql);
      if (sql.includes('WHERE run_id = $1 LIMIT 1')) {
        return {
          rows: [{
            run_id: 'r_min', evaluation_id: null, vendor_id: 'v1',
            rubric_version: 'v1.0', prompt_version: 'v2.0', model_id: 'm',
            threshold_config_version: 'v1.0', identity_status: 'MATCHED',
          }],
        };
      }
      if (sql.includes('FROM vendor_evaluation_evidence')) {
        return { rows: [{ run_id: 'r_min', ref_id: 'M1-Q1', module: 'M1', raw_score: null, match_status: 'NOT_FOUND', confidence: 'LOW' }] };
      }
      if (sql.includes('FROM vendor_evaluation_overrides')) {
        return { rows: [{ id: 1, run_id: 'r_min', ref_id: 'M1-Q1', overridden_score: 4, overridden_by: 'a', override_reason: 'r' }, { id: 2, run_id: 'r_min', ref_id: 'M1-Q1', overridden_score: 3, overridden_by: 'a', override_reason: 'r' }] };
      }
      if (sql.includes('FROM vendor_evaluation_documents')) {
        return { rows: [{ doc_id: 'd_min' }] };
      }
      return { rows: [] };
    });

    await evaluationEvidenceQueries.saveEvaluationRun({
      run_id: 'r_min',
      evaluation_id: 'e_min',
      vendor_id: 'v_min',
      rubric_version: 'v1.0',
      prompt_version: 'v2.0',
      model_id: 'm',
      threshold_config_version: 'v1.0',
      identity_status: 'NOT_FOUND_IN_DOC',
      criteria_results: [{ ref_id: 'M1-Q1', module: 'M1' }],
      extracted_facts: [{ fact_key: 'pan' }],
    });

    await evaluationEvidenceQueries.saveEvaluationDocumentRecord({ doc_id: 'd_min' });
    await evaluationEvidenceQueries.updateRunSummaryAfterOverride('r_min', {
      verified_overall_score: 0,
      evidence_coverage_pct: 0,
    });
    await evaluationEvidenceQueries.updateRunSummaryAfterOverride(null, null);
    expect(await evaluationEvidenceQueries.getLatestOverridesForRun('r_min')).toHaveProperty('M1-Q1');
    const docs = await evaluationEvidenceQueries.getEvaluationDocumentsForRun('r_min');
    expect(docs[0].filename).toBe('document');
    expect(docs[0].storage_available).toBe(false);
    const linked = await evaluationEvidenceQueries.linkRunAndDocumentsToEvaluation({
      runId: 'r_min',
      evaluationId: 'e_min',
      vendorId: 'v1',
      submittedSelfScores: { 'M1-Q1': '' },
    });
    expect(linked.linked).toBe(true);
    expect(calls.length).toBeGreaterThan(5);
  });

  test('atomic linkRunAndDocumentsToEvaluation rejects concurrent race when conditional UPDATE affects 0 rows', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
      if (sql.includes('SELECT * FROM vendor_evaluation_runs WHERE run_id')) {
        return {
          rows: [{
            run_id: 'run_race',
            evaluation_id: null,
            vendor_id: 'vend_1',
            rubric_version: 'v1.0',
            prompt_version: 'v2.0',
            model_id: 'mock',
            threshold_config_version: 'v1.0',
            identity_status: 'MATCHED',
          }],
        };
      }
      if (sql.includes('UPDATE vendor_evaluation_runs') && sql.includes('evaluation_id IS NULL')) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    });

    const res = await evaluationEvidenceQueries.linkRunAndDocumentsToEvaluation({
      runId: 'run_race',
      evaluationId: 'eval_second',
      vendorId: 'vend_1',
    });
    expect(res.linked).toBe(false);
    expect(res.reason).toBe('ALREADY_LINKED');
  });

  test('mergeEvidenceEntries and linkMultipleRunsToEvaluation cover single, multi-run consolidated, conflict, and fallback paths', async () => {
    const merged = evaluationEvidenceQueries.mergeEvidenceEntries([
      {
        evidence: [
          null,
          { ref_id: '' },
          { ref_id: 'M1-Q1', raw_score: 4, match_status: 'VERIFIED_MATCH', document_id: 'doc_a' },
          { ref_id: 'M1-Q2', raw_score: null, match_status: 'NOT_FOUND', document_id: null },
        ],
      },
      {
        evidence: [
          { ref_id: 'M1-Q1', raw_score: null, match_status: 'NOT_FOUND', document_id: null },
          { ref_id: 'M1-Q2', raw_score: 5, match_status: 'VERIFIED_MATCH', document_id: 'doc_b' },
        ],
      },
      {},
    ]);
    expect(merged).toHaveLength(2);
    expect(merged.find((e) => e.ref_id === 'M1-Q1').document_id).toBe('doc_a');
    expect(merged.find((e) => e.ref_id === 'M1-Q2').document_id).toBe('doc_b');
    expect(evaluationEvidenceQueries.mergeEvidenceEntries()).toEqual([]);

    // No storage / empty runIds
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    expect((await evaluationEvidenceQueries.linkMultipleRunsToEvaluation({ runIds: ['r1'], evaluationId: 'e1' })).linked).toBe(false);
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    expect((await evaluationEvidenceQueries.linkMultipleRunsToEvaluation({ evaluationId: 'e1' })).linked).toBe(false);

    // Mock DB for single-run, multi-run, conflict, vendor mismatch, and missing run scenarios
    const dbRuns = {
      r1: {
        run_id: 'r1', evaluation_id: null, vendor_id: 'v1', rubric_version: 'v1.0', prompt_version: 'v2.0',
        model_id: 'm1', threshold_config_version: 'v1.0', identity_status: 'MATCHED', security_flags_json: '["flag1"]',
      },
      r2: {
        run_id: 'r2', evaluation_id: null, vendor_id: 'v1', rubric_version: 'v1.0', prompt_version: 'v2.0',
        model_id: 'm2', threshold_config_version: 'v1.0', identity_status: 'MISMATCH', security_flags_json: '[]',
      },
      r_other: {
        run_id: 'r_other', evaluation_id: null, vendor_id: 'v_other', rubric_version: 'v1.0', prompt_version: 'v2.0',
        model_id: 'm3', threshold_config_version: 'v1.0', identity_status: 'NOT_FOUND_IN_DOC',
      },
      r_linked: {
        run_id: 'r_linked', evaluation_id: 'eval_old', vendor_id: 'v1', rubric_version: 'v1.0', prompt_version: 'v2.0',
        model_id: 'm4', threshold_config_version: 'v1.0', identity_status: 'NOT_FOUND_IN_DOC',
      },
    };
    jest.spyOn(pool, 'query').mockImplementation(async (sql, params) => {
      if (sql.includes('SELECT * FROM vendor_evaluation_runs WHERE run_id')) {
        const found = dbRuns[params[0]];
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('SELECT * FROM vendor_evaluation_evidence WHERE run_id')) {
        return {
          rows: params[0] === 'r1'
            ? [{ run_id: 'r1', ref_id: 'M1-Q1', module: 'M1', raw_score: 4, weighted_score: 5, match_status: 'VERIFIED_MATCH', document_id: 'd1' }]
            : [{ run_id: 'r2', ref_id: 'M1-Q2', module: 'M1', raw_score: null, weighted_score: 0, match_status: 'EMPTY_FILE', document_id: 'd2' }],
        };
      }
      if (sql.includes('SELECT * FROM vendor_evaluation_documents WHERE evaluation_id')) {
        return {
          rows: [
            { doc_id: 'd1', filename: 'a.pdf', storage_key: 'd1', storage_provider: 'r2' },
            { doc_id: 'd1', filename: 'dup.pdf', storage_key: 'd1', storage_provider: 'r2' },
          ],
        };
      }
      if (sql.includes('SELECT * FROM vendor_evaluation_documents WHERE run_id')) {
        return { rows: [{ doc_id: 'd1', filename: 'a.pdf', storage_key: 'd1', storage_provider: 'r2' }] };
      }
      if (sql.includes('SELECT * FROM vendor_evaluation_runs WHERE evaluation_id = $1')) {
        return { rows: [dbRuns.r1] };
      }
      return { rows: [], rowCount: 1 };
    });

    // Dedup check on getLatestRunForEvaluation combining runDocs + evalDocs
    const latestDedup = await evaluationEvidenceQueries.getLatestRunForEvaluation('eval_dedup');
    expect(latestDedup.uploaded_documents).toHaveLength(1);

    // Single run delegation
    const singleOk = await evaluationEvidenceQueries.linkMultipleRunsToEvaluation({
      runIds: ['r1'],
      evaluationId: 'eval_single',
      vendorId: 'v1',
    });
    expect(singleOk.linked).toBe(true);
    expect(singleOk.linkedRunIds).toEqual(['r1']);

    const singleMiss = await evaluationEvidenceQueries.linkMultipleRunsToEvaluation({
      runIds: ['r_missing'],
      evaluationId: 'eval_single',
      vendorId: 'v1',
    });
    expect(singleMiss.linked).toBe(false);
    expect(singleMiss.linkedRunIds).toEqual([]);

    // Multi-run conflict & vendor mismatch
    expect((await evaluationEvidenceQueries.linkMultipleRunsToEvaluation({ runIds: ['r1', 'r_linked'], evaluationId: 'e2', vendorId: 'v1' })).reason).toBe('ALREADY_LINKED');
    expect((await evaluationEvidenceQueries.linkMultipleRunsToEvaluation({ runIds: ['r1', 'r_other'], evaluationId: 'e2', vendorId: 'v1' })).reason).toBe('VENDOR_MISMATCH');
    expect((await evaluationEvidenceQueries.linkMultipleRunsToEvaluation({ runIds: ['r_missing_1', 'r_missing_2'], evaluationId: 'e2', vendorId: 'v1' })).reason).toBe('RUN_NOT_FOUND');

    // Multi-run without scorer callbacks returns latest linked run
    const noScorer = await evaluationEvidenceQueries.linkMultipleRunsToEvaluation({
      runIds: ['r1', 'r2'],
      evaluationId: 'eval_multi_plain',
      vendorId: 'v1',
    });
    expect(noScorer.linked).toBe(true);
    expect(noScorer.run.run_id).toBe('r2');

    // Multi-run with scorer callbacks creates consolidated run
    const consolidated = await evaluationEvidenceQueries.linkMultipleRunsToEvaluation({
      runIds: ['r1', 'r2'],
      evaluationId: 'eval_multi_scored',
      vendorId: 'v1',
      submittedSelfScores: { 'M1-Q1': 4, 'M1-Q2': 5 },
      consolidatedRunId: 'run_consolidated_1',
      getRubricFn: () => ({ version: 'v1.0', criteria: [] }),
      getThresholdConfigFn: () => ({ version: 'v1.0' }),
      scoreEvaluationRunFn: () => ({
        verified_overall_score: 5,
        indicator_score_found_only: 80,
        evidence_coverage_pct: 4.17,
        status: 'DISQUALIFIED SUPPLIER',
        contradiction_count: 1,
        conflict_count: 0,
        security_flags: ['flag1'],
        manual_review_required: true,
        criteria_results: [],
      }),
    });
    expect(consolidated.linked).toBe(true);
    expect(consolidated.run.run_id).toBe('run_consolidated_1');
    expect(consolidated.run.identity_status).toBe('MISMATCH');
    expect(consolidated.linkedRunIds).toEqual(['r1', 'r2']);
  });

  test('saveEvaluationRunAndDocuments uses atomic batchD1 and logs+rethrows on batch failure', async () => {
    const d1Bridge = require('../src/db/d1Bridge');
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const fakeD1 = {
      prepare: (sql) => ({
        _sql: sql,
        _params: [],
        bind(...args) {
          return { _sql: sql, _params: args };
        },
      }),
      batch: jest.fn(),
    };
    const getD1Spy = jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(fakeD1);
    const getD1HttpSpy = jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const batchSpy = jest.spyOn(d1Bridge, 'batchD1').mockResolvedValueOnce([{ rows: [] }]);

    const runPayload = {
      run_id: 'run_d1_batch_1',
      rubric_version: 'v1.0',
      prompt_version: 'v2.0',
      model_id: 'gemini-3.5-flash-lite',
      threshold_config_version: 'v1.0',
      identity_status: 'MATCHED',
      verified_overall_score: 5,
      evidence_coverage_pct: 4.17,
      status: 'DISQUALIFIED SUPPLIER',
      criteria_results: [
        { ref_id: 'M1-Q1', module: 'M1', raw_score: 4, weighted_score: 5, match_status: 'VERIFIED_MATCH' },
      ],
      extracted_facts: [],
    };
    const docsPayload = [
      { doc_id: 'doc_b1', filename: 'a.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_key: 'doc_b1', storage_provider: 'r2' },
    ];

    const savedId = await evaluationEvidenceQueries.saveEvaluationRunAndDocuments(runPayload, docsPayload, { vendorId: 'v_b1' });
    expect(savedId).toBe('run_d1_batch_1');
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy.mock.calls[0][1]).toHaveLength(3); // run + 1 evidence + 1 document

    batchSpy.mockRejectedValueOnce(new Error('D1 batch constraint failed'));
    await expect(
      evaluationEvidenceQueries.saveEvaluationRunAndDocuments(runPayload, docsPayload, { vendorId: 'v_b1' })
    ).rejects.toThrow('D1 batch constraint failed');

    batchSpy.mockRestore();
    getD1Spy.mockRestore();
    getD1HttpSpy.mockRestore();
  });
});
