/**
 * Dual-DB Query Helpers for Vendor Evaluation Evidence Pipeline
 * (PostgreSQL & Cloudflare D1 / SQLite)
 *
 * Always reads normalized `.rows` from `pool.query` (never raw `.results`).
 * AI run & evidence rows are immutable; reviewer overrides live in
 * `vendor_evaluation_overrides` so original AI citations are never mutated.
 */

const pool = require('./pool');
const d1Bridge = require('./d1Bridge');
const { logger } = require('../services/loggerService');
const {
  ACCOUNT_DOCUMENT_MAX_BYTES,
  RFQ_ATTACHMENT_CONFIG,
} = require('../config/constants');
const {
  getRubric,
  getThresholdConfig,
  getCriterionRawMax,
  computeWeightedScore,
  isNotApplicableValue,
  isCriterionNotApplicable,
  computeRubricMeta,
  resolveQualificationStatus,
  formatSelectionCapNote,
  appendSelectionCapNote,
} = require('../config/evaluationRubricRegistry');

const EVALUATION_DOCUMENT_STORAGE_CONFIG = Object.freeze({
  STORAGE_DIR: process.env.EVALUATION_DOCUMENT_DIR || 'uploads/evaluation-documents',
  MAX_BYTES: ACCOUNT_DOCUMENT_MAX_BYTES,
  ALLOWED_MIME_TYPES: [...RFQ_ATTACHMENT_CONFIG.ALLOWED_MIME_TYPES],
  ID_PATTERN: RFQ_ATTACHMENT_CONFIG.ID_PATTERN,
});

function parseJsonSafe(val, fallback) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(String(val));
  } catch {
    return fallback;
  }
}

function toBool(val) {
  return val === true || val === 1 || val === '1' || val === 'true';
}

function normalizeRunRow(row) {
  if (!row) return null;
  return {
    run_id: row.run_id,
    evaluation_id: row.evaluation_id || null,
    vendor_id: row.vendor_id || null,
    rubric_version: row.rubric_version,
    prompt_version: row.prompt_version,
    model_id: row.model_id,
    threshold_config_version: row.threshold_config_version,
    identity_status: row.identity_status,
    identity_details: parseJsonSafe(row.identity_details_json, null),
    verified_overall_score: Number(row.verified_overall_score ?? 0),
    indicator_score_found_only:
      row.indicator_score_found_only === null || row.indicator_score_found_only === undefined
        ? null
        : Number(row.indicator_score_found_only),
    evidence_coverage_pct: Number(row.evidence_coverage_pct ?? 0),
    status: row.status || null,
    contradiction_count: Number(row.contradiction_count ?? 0),
    conflict_count: Number(row.conflict_count ?? 0),
    security_flags: parseJsonSafe(row.security_flags_json, []),
    manual_review_required: toBool(row.manual_review_required),
    created_at: row.created_at || null,
  };
}

function normalizeEvidenceRow(row) {
  if (!row) return null;
  const rawScore = row.raw_score === null || row.raw_score === undefined ? null : Number(row.raw_score);
  const selfClaimedScore =
    row.self_claimed_score === null || row.self_claimed_score === undefined
      ? null
      : Number(row.self_claimed_score);
  const hasValidAi = rawScore !== null && Number.isFinite(rawScore) && !ZERO_SCORE_STATUSES_DB.has(row.match_status);
  const hasValidSelf = selfClaimedScore !== null && Number.isFinite(selfClaimedScore);
  const cappedBySelection = Boolean(hasValidAi && hasValidSelf && rawScore > selfClaimedScore);
  const effectiveScore = hasValidAi
    ? (cappedBySelection ? Math.max(0, Math.min(rawScore, selfClaimedScore)) : rawScore)
    : 0;
  return {
    run_id: row.run_id,
    ref_id: row.ref_id,
    module: row.module,
    raw_score: rawScore,
    evidence_raw_score: hasValidAi ? rawScore : null,
    effective_score: effectiveScore,
    capped_by_selection: cappedBySelection,
    capped_note: null,
    weighted_score: Number(row.weighted_score ?? 0),
    selected_option: row.selected_option || null,
    extracted_value: row.extracted_value || null,
    match_status: row.match_status,
    confidence: row.confidence,
    doc_authority: row.doc_authority || null,
    document_id: row.document_id || null,
    filename: row.filename || null,
    unit_type: row.unit_type || null,
    unit_ref: row.unit_ref || null,
    evidence_quote: row.evidence_quote || null,
    quote_verified: toBool(row.quote_verified),
    expiry_date: row.expiry_date || null,
    conflict_notes: row.conflict_notes || null,
    reasoning: row.reasoning || '',
    self_claimed_score: hasValidSelf ? selfClaimedScore : null,
    is_contradiction: toBool(row.is_contradiction),
    created_at: row.created_at || null,
  };
}

function normalizeOverrideRow(row) {
  if (!row) return null;
  return {
    id: row.id ?? null,
    run_id: row.run_id,
    evaluation_id: row.evaluation_id || null,
    ref_id: row.ref_id,
    overridden_score: Number(row.overridden_score),
    overridden_by: row.overridden_by,
    override_reason: row.override_reason,
    overridden_at: row.overridden_at || null,
  };
}

function buildRunStatements(run, { evaluationId = null, vendorId = null } = {}, storedDocs = []) {
  const statements = [];
  const runSql = `INSERT INTO vendor_evaluation_runs (
      run_id, evaluation_id, vendor_id, rubric_version, prompt_version, model_id,
      threshold_config_version, identity_status, identity_details_json,
      verified_overall_score, indicator_score_found_only, evidence_coverage_pct,
      status, contradiction_count, conflict_count, security_flags_json, manual_review_required
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`;

  statements.push({
    text: runSql,
    params: [
      run.run_id,
      evaluationId || run.evaluation_id || null,
      vendorId || run.vendor_id || null,
      run.rubric_version,
      run.prompt_version,
      run.model_id,
      run.threshold_config_version,
      run.identity_status,
      JSON.stringify(run.identity_details || null),
      run.verified_overall_score ?? 0,
      run.indicator_score_found_only ?? null,
      run.evidence_coverage_pct ?? 0,
      run.status || null,
      run.contradiction_count ?? 0,
      run.conflict_count ?? 0,
      JSON.stringify(run.security_flags || []),
      run.manual_review_required ? 1 : 0,
    ],
  });

  const evSql = `INSERT INTO vendor_evaluation_evidence (
      run_id, ref_id, module, raw_score, weighted_score, selected_option,
      extracted_value, match_status, confidence, doc_authority, document_id,
      filename, unit_type, unit_ref, evidence_quote, quote_verified,
      expiry_date, conflict_notes, reasoning, self_claimed_score, is_contradiction
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
    ON CONFLICT (run_id, ref_id) DO NOTHING`;

  for (const item of run.criteria_results || []) {
    statements.push({
      text: evSql,
      params: [
        run.run_id,
        item.ref_id,
        item.module,
        item.raw_score ?? null,
        item.weighted_score ?? 0,
        item.selected_option || null,
        item.extracted_value || null,
        item.match_status || 'NOT_FOUND',
        item.confidence || 'LOW',
        item.doc_authority || null,
        item.document_id || null,
        item.filename || null,
        item.unit_type || null,
        item.unit_ref || null,
        item.evidence_quote || null,
        item.quote_verified ? 1 : 0,
        item.expiry_date || null,
        item.conflict_notes || null,
        item.reasoning || '',
        item.self_claimed_score ?? null,
        item.is_contradiction ? 1 : 0,
      ],
    });
  }

  const resolvedVendorId = vendorId || run.vendor_id || null;
  if (resolvedVendorId && Array.isArray(run.extracted_facts) && run.extracted_facts.length > 0) {
    const factSql = `INSERT INTO vendor_extracted_facts (
        vendor_id, fact_key, value_normalized, unit, cert_number, issuer,
        expiry_date, doc_authority, source_document_id, filename, unit_ref, evidence_quote, run_id
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`;
    for (const fact of run.extracted_facts) {
      statements.push({
        text: factSql,
        params: [
          resolvedVendorId,
          fact.fact_key,
          fact.value_normalized === null || fact.value_normalized === undefined ? null : String(fact.value_normalized),
          fact.unit || null,
          fact.cert_number || null,
          fact.issuer || null,
          fact.expiry_date || null,
          fact.doc_authority || 'SELF_DECLARED_PROFILE',
          fact.source_document_id || null,
          fact.filename || null,
          fact.unit_ref || null,
          fact.evidence_quote || null,
          run.run_id,
        ],
      });
    }
  }

  if (Array.isArray(storedDocs) && storedDocs.length > 0) {
    const docSql = `INSERT INTO vendor_evaluation_documents (
        doc_id, run_id, evaluation_id, vendor_id, filename, mime_type,
        size_bytes, storage_key, storage_provider, uploaded_by
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (doc_id) DO NOTHING`;
    for (const doc of storedDocs) {
      if (!doc || !doc.doc_id) continue;
      statements.push({
        text: docSql,
        params: [
          doc.doc_id,
          run.run_id,
          doc.evaluation_id || evaluationId || null,
          doc.vendor_id || resolvedVendorId || null,
          doc.filename || 'document',
          doc.mime_type || 'application/octet-stream',
          Number(doc.size_bytes ?? 0),
          doc.storage_key || null,
          doc.storage_provider || (doc.storage_key ? 'r2' : 'unavailable'),
          doc.uploaded_by || null,
        ],
      });
    }
  }

  return statements;
}

async function saveEvaluationRun(run, { evaluationId = null, vendorId = null } = {}) {
  return saveEvaluationRunAndDocuments(run, [], { evaluationId, vendorId });
}

async function saveEvaluationRunAndDocuments(run, storedDocs = [], { evaluationId = null, vendorId = null } = {}) {
  if (!pool.hasStorage() || !run || !run.run_id) return null;

  const statements = buildRunStatements(run, { evaluationId, vendorId }, storedDocs);
  const resolvedVendorId = vendorId || run.vendor_id || null;
  const d1 = d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();

  if (d1) {
    // Cloudflare D1 batch() executes inside a single implicit SQLite transaction:
    // if any statement fails, D1 rolls back the entire batch atomically (no partial writes).
    try {
      await d1Bridge.batchD1(d1, statements);
    } catch (err) {
      logger.error(
        'Atomic D1 batch failed while saving vendor evaluation run; transaction rolled back by D1',
        {
          runId: run.run_id,
          evaluationId,
          vendorId: resolvedVendorId,
          statements: statements.length,
          error: err?.message,
        },
        'EVAL_EVIDENCE_QUERIES'
      );
      throw err;
    }
  } else {
    for (const stmt of statements) {
      await pool.query(stmt.text, stmt.params, { d1: true, d1Text: stmt.text });
    }
  }

  logger.info(
    'Saved immutable vendor evaluation evidence run',
    {
      runId: run.run_id,
      evaluationId,
      vendorId: resolvedVendorId,
      statements: statements.length,
      batched: Boolean(d1),
    },
    'EVAL_EVIDENCE_QUERIES'
  );
  return run.run_id;
}

async function getLatestRunForEvaluation(evaluationId) {
  if (!pool.hasStorage() || !evaluationId) return null;
  const sql = `SELECT * FROM vendor_evaluation_runs WHERE evaluation_id = $1 ORDER BY created_at DESC LIMIT 1`;
  const res = await pool.query(sql, [evaluationId], { d1: true, d1Text: sql });
  const runRow = (res?.rows || [])[0];
  if (!runRow) return null;

  const run = normalizeRunRow(runRow);
  const evidence = await getEvidenceForRun(run.run_id);
  const overrides = await getLatestOverridesForRun(run.run_id);
  const runDocs = await getEvaluationDocumentsForRun(run.run_id);
  const evalDocs = await getEvaluationDocumentsForEvaluation(evaluationId);
  const docsById = new Map();
  for (const d of [...runDocs, ...evalDocs]) {
    if (d && d.doc_id && !docsById.has(d.doc_id)) docsById.set(d.doc_id, d);
  }
  const uploaded_documents = Array.from(docsById.values());
  const availByDocId = new Map(uploaded_documents.map((d) => [d.doc_id, d.storage_available]));
  const enrichedEvidence = evidence.map((ev) => ({
    ...ev,
    storage_available: ev.document_id ? Boolean(availByDocId.get(ev.document_id)) : false,
  }));
  return { ...run, evidence: enrichedEvidence, overrides, uploaded_documents };
}

const MAX_EVALUATION_ID_BATCH = 100;
const STATIC_PLACEHOLDER_TOKENS = Object.freeze(
  Array.from({ length: MAX_EVALUATION_ID_BATCH }, (_, i) => `$${i + 1}`)
);

function normalizeEvaluationIdBatch(evaluationIds = []) {
  if (!Array.isArray(evaluationIds) || evaluationIds.length === 0) return [];
  const uniqueIds = [];
  const seen = new Set();
  for (const rawId of evaluationIds) {
    if (typeof rawId !== 'string') continue;
    const trimmed = rawId.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueIds.push(trimmed);
    if (uniqueIds.length >= MAX_EVALUATION_ID_BATCH) break;
  }
  return uniqueIds;
}

function buildStaticInPlaceholders(count) {
  return STATIC_PLACEHOLDER_TOKENS.slice(0, count).join(', ');
}

async function getLatestRunsByEvaluationIds(evaluationIds = []) {
  if (!pool.hasStorage()) return new Map();
  const uniqueIds = normalizeEvaluationIdBatch(evaluationIds);
  if (uniqueIds.length === 0) return new Map();

  const placeholders = buildStaticInPlaceholders(uniqueIds.length);
  const sql = `SELECT * FROM vendor_evaluation_runs WHERE evaluation_id IN (${placeholders}) ORDER BY created_at DESC`;
  const res = await pool.query(sql, uniqueIds, { d1: true, d1Text: sql });

  const map = new Map();
  for (const row of res?.rows || []) {
    if (row?.evaluation_id && !map.has(row.evaluation_id)) {
      map.set(row.evaluation_id, normalizeRunRow(row));
    }
  }
  return map;
}

async function getEvidenceByRunIds(runIds = []) {
  if (!pool.hasStorage()) return new Map();
  const uniqueIds = normalizeEvaluationIdBatch(runIds);
  if (uniqueIds.length === 0) return new Map();

  const placeholders = buildStaticInPlaceholders(uniqueIds.length);
  const sql = `SELECT * FROM vendor_evaluation_evidence WHERE run_id IN (${placeholders}) ORDER BY ref_id ASC`;
  const res = await pool.query(sql, uniqueIds, { d1: true, d1Text: sql });

  const map = new Map();
  for (const row of res?.rows || []) {
    const normalized = normalizeEvidenceRow(row);
    if (!normalized || !normalized.run_id) continue;
    const list = map.get(normalized.run_id) || [];
    list.push(normalized);
    map.set(normalized.run_id, list);
  }
  return map;
}

async function getOverridesByRunIds(runIds = []) {
  if (!pool.hasStorage()) return new Map();
  const uniqueIds = normalizeEvaluationIdBatch(runIds);
  if (uniqueIds.length === 0) return new Map();

  const placeholders = buildStaticInPlaceholders(uniqueIds.length);
  const sql = `SELECT * FROM vendor_evaluation_overrides WHERE run_id IN (${placeholders}) ORDER BY overridden_at DESC, id DESC`;
  const res = await pool.query(sql, uniqueIds, { d1: true, d1Text: sql });

  const map = new Map();
  for (const row of res?.rows || []) {
    const normalized = normalizeOverrideRow(row);
    if (!normalized || !normalized.run_id) continue;
    const byRef = map.get(normalized.run_id) || {};
    if (!byRef[normalized.ref_id]) {
      byRef[normalized.ref_id] = normalized;
    }
    map.set(normalized.run_id, byRef);
  }
  return map;
}

async function getEvidenceForRun(runId) {
  if (!pool.hasStorage() || !runId) return [];
  const sql = `SELECT * FROM vendor_evaluation_evidence WHERE run_id = $1 ORDER BY ref_id ASC`;
  const res = await pool.query(sql, [runId], { d1: true, d1Text: sql });
  return (res?.rows || []).map(normalizeEvidenceRow);
}

async function getLatestOverridesForRun(runId) {
  if (!pool.hasStorage() || !runId) return {};
  const sql = `SELECT * FROM vendor_evaluation_overrides WHERE run_id = $1 ORDER BY overridden_at DESC, id DESC`;
  const res = await pool.query(sql, [runId], { d1: true, d1Text: sql });
  const byRef = {};
  for (const row of res?.rows || []) {
    const normalized = normalizeOverrideRow(row);
    if (normalized && !byRef[normalized.ref_id]) {
      byRef[normalized.ref_id] = normalized;
    }
  }
  return byRef;
}

async function insertEvidenceOverride({ runId, evaluationId, refId, overriddenScore, overriddenBy, overrideReason }) {
  if (!pool.hasStorage()) return null;
  const overriddenAt = new Date().toISOString();
  const sql = `INSERT INTO vendor_evaluation_overrides (
      run_id, evaluation_id, ref_id, overridden_score, overridden_by, override_reason, overridden_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7)`;
  await pool.query(
    sql,
    [runId, evaluationId || null, refId, overriddenScore, overriddenBy, overrideReason, overriddenAt],
    { d1: true, d1Text: sql }
  );
  return {
    run_id: runId,
    evaluation_id: evaluationId || null,
    ref_id: refId,
    overridden_score: Number(overriddenScore),
    overridden_by: overriddenBy,
    override_reason: overrideReason,
    overridden_at: overriddenAt,
  };
}

async function updateRunSummaryAfterOverride(runId, summary) {
  if (!pool.hasStorage() || !runId || !summary) return;
  const sql = `UPDATE vendor_evaluation_runs
    SET verified_overall_score = $1,
        indicator_score_found_only = $2,
        evidence_coverage_pct = $3,
        status = $4,
        contradiction_count = $5,
        conflict_count = $6,
        manual_review_required = $7
    WHERE run_id = $8`;
  await pool.query(
    sql,
    [
      summary.verified_overall_score,
      summary.indicator_score_found_only ?? null,
      summary.evidence_coverage_pct,
      summary.status || null,
      summary.contradiction_count ?? 0,
      summary.conflict_count ?? 0,
      summary.manual_review_required ? 1 : 0,
      runId,
    ],
    { d1: true, d1Text: sql }
  );
}

async function getReusableFactsForVendor(vendorId) {
  if (!pool.hasStorage() || !vendorId) return [];
  const sql = `SELECT * FROM vendor_extracted_facts WHERE vendor_id = $1 ORDER BY updated_at DESC`;
  const res = await pool.query(sql, [vendorId], { d1: true, d1Text: sql });
  return res?.rows || [];
}

async function getRunById(runId) {
  if (!pool.hasStorage() || !runId) return null;
  const sql = `SELECT * FROM vendor_evaluation_runs WHERE run_id = $1 LIMIT 1`;
  const res = await pool.query(sql, [runId], { d1: true, d1Text: sql });
  return normalizeRunRow((res?.rows || [])[0] || null);
}

async function saveEvaluationDocumentRecord(doc) {
  if (!pool.hasStorage() || !doc || !doc.doc_id) return null;
  const sql = `INSERT INTO vendor_evaluation_documents (
      doc_id, run_id, evaluation_id, vendor_id, filename, mime_type,
      size_bytes, storage_key, storage_provider, uploaded_by
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (doc_id) DO NOTHING`;
  await pool.query(
    sql,
    [
      doc.doc_id,
      doc.run_id || null,
      doc.evaluation_id || null,
      doc.vendor_id || null,
      doc.filename || 'document',
      doc.mime_type || 'application/octet-stream',
      Number(doc.size_bytes) || 0,
      doc.storage_key || null,
      doc.storage_provider || 'unavailable',
      doc.uploaded_by || null,
    ],
    { d1: true, d1Text: sql }
  );
  return doc;
}

function mapDocumentRow(row) {
  const storageKey = row.storage_key || null;
  const storageProvider = row.storage_provider || 'unavailable';
  return {
    doc_id: row.doc_id,
    run_id: row.run_id || null,
    evaluation_id: row.evaluation_id || null,
    vendor_id: row.vendor_id || null,
    filename: row.filename || 'document',
    mime_type: row.mime_type || 'application/octet-stream',
    size_bytes: Number(row.size_bytes) || 0,
    storage_key: storageKey,
    storage_provider: storageProvider,
    storage_available: Boolean(storageKey) && storageProvider !== 'unavailable',
    uploaded_by: row.uploaded_by || null,
    created_at: row.created_at || null,
  };
}

async function getEvaluationDocumentById(docId) {
  if (!pool.hasStorage() || !docId) return null;
  const sql = `SELECT * FROM vendor_evaluation_documents WHERE doc_id = $1 LIMIT 1`;
  const res = await pool.query(sql, [docId], { d1: true, d1Text: sql });
  const row = (res?.rows || [])[0];
  return row ? mapDocumentRow(row) : null;
}

async function getEvaluationDocumentsForRun(runId) {
  if (!pool.hasStorage() || !runId) return [];
  const sql = `SELECT * FROM vendor_evaluation_documents WHERE run_id = $1 ORDER BY created_at ASC`;
  const res = await pool.query(sql, [runId], { d1: true, d1Text: sql });
  return (res?.rows || []).map(mapDocumentRow);
}

async function getEvaluationDocumentsForEvaluation(evaluationId) {
  if (!pool.hasStorage() || !evaluationId) return [];
  const sql = `SELECT * FROM vendor_evaluation_documents WHERE evaluation_id = $1 ORDER BY created_at DESC`;
  const res = await pool.query(sql, [evaluationId], { d1: true, d1Text: sql });
  return (res?.rows || []).map(mapDocumentRow);
}

async function getEvaluationDocumentsByEvaluationIds(evaluationIds = []) {
  if (!pool.hasStorage()) return new Map();
  const uniqueIds = normalizeEvaluationIdBatch(evaluationIds);
  if (uniqueIds.length === 0) return new Map();
  const placeholders = buildStaticInPlaceholders(uniqueIds.length);
  const sql = `SELECT * FROM vendor_evaluation_documents WHERE evaluation_id IN (${placeholders}) ORDER BY created_at DESC`;
  const res = await pool.query(sql, uniqueIds, { d1: true, d1Text: sql });
  const map = new Map();
  for (const row of res?.rows || []) {
    const mapped = mapDocumentRow(row);
    if (!mapped.evaluation_id) continue;
    const list = map.get(mapped.evaluation_id) || [];
    list.push(mapped);
    map.set(mapped.evaluation_id, list);
  }
  return map;
}

const ZERO_SCORE_STATUSES_DB = new Set([
  'NOT_FOUND',
  'IRRELEVANT_DOCUMENT',
  'WRONG_DOCUMENT_TYPE',
  'IDENTITY_MISMATCH',
  'IDENTITY_UNVERIFIED',
  'EMPTY_FILE',
  'INVALID_PDF',
  'OCR_REQUIRED',
  'PARSE_ERROR',
  'EXPIRED_CERT',
  'UNVERIFIED_QUOTE',
  'NEEDS_REFERENCE_VALUE',
  'NEEDS_MANUAL_REVIEW',
  'NOT_APPLICABLE',
]);

async function linkRunAndDocumentsToEvaluation({ runId, evaluationId, vendorId, submittedSelfScores = null }) {
  if (!pool.hasStorage() || !runId || !evaluationId) return { linked: false, run: null };
  const run = await getRunById(runId);
  if (!run) return { linked: false, run: null, reason: 'RUN_NOT_FOUND' };
  if (run.vendor_id && vendorId && run.vendor_id !== vendorId) {
    return { linked: false, run: null, reason: 'VENDOR_MISMATCH' };
  }
  if (run.evaluation_id && run.evaluation_id !== evaluationId) {
    return { linked: false, run: null, reason: 'ALREADY_LINKED' };
  }

  // Atomic conditional UPDATE so concurrent submits with the same run_id cannot both succeed
  const updateRunSql = `UPDATE vendor_evaluation_runs
    SET evaluation_id = $1
    WHERE run_id = $2 AND (evaluation_id IS NULL OR evaluation_id = $1)`;
  const updateRes = await pool.query(updateRunSql, [evaluationId, runId], { d1: true, d1Text: updateRunSql });
  if (typeof updateRes?.rowCount === 'number' && updateRes.rowCount === 0) {
    return { linked: false, run: null, reason: 'ALREADY_LINKED' };
  }

  const updateDocsSql = `UPDATE vendor_evaluation_documents
    SET evaluation_id = $1
    WHERE run_id = $2 AND (evaluation_id IS NULL OR evaluation_id = $1)`;
  await pool.query(updateDocsSql, [evaluationId, runId], { d1: true, d1Text: updateDocsSql });

  // Recompute contradiction flags & selection-capped weighted scores deterministically
  // from submitted self-scores vs server-stored uncapped AI raw_scores
  let contradictionCount = run.contradiction_count;
  let manualReviewRequired = run.manual_review_required;
  let verifiedOverallScore = run.verified_overall_score;
  let indicatorScoreFoundOnly = run.indicator_score_found_only;
  let status = run.status;
  if (submittedSelfScores && typeof submittedSelfScores === 'object' && Object.keys(submittedSelfScores).length > 0) {
    const rubric = getRubric(run.rubric_version);
    const thresholdConfig = getThresholdConfig(run.threshold_config_version);
    const criteriaByRef = new Map((rubric?.criteria || []).map((c) => [c.refId, c]));
    const evidenceRows = await getEvidenceForRun(runId);
    contradictionCount = 0;
    let totalWeighted = 0;
    let foundMaxWeight = 0;
    let foundWeighted = 0;
    const processedRows = [];
    for (const ev of evidenceRows) {
      const criterion = criteriaByRef.get(ev.ref_id);
      const maxWeight = criterion ? Number(criterion.maxWeight) : 0;
      const rawSelf = submittedSelfScores[ev.ref_id];
      const selfIsNA = isNotApplicableValue(rawSelf);
      const isNA = selfIsNA || isCriterionNotApplicable(ev);
      const selfNum = !selfIsNA && rawSelf !== undefined && rawSelf !== null && rawSelf !== '' ? Number(rawSelf) : null;
      const rawAi = !isNA && ev.raw_score !== undefined && ev.raw_score !== null && ev.raw_score !== '' ? Number(ev.raw_score) : null;
      const hasValidSelf = selfNum !== null && Number.isFinite(selfNum);
      const hasValidAi = rawAi !== null && Number.isFinite(rawAi);
      const isScoringStatus = !isNA && hasValidAi && !ZERO_SCORE_STATUSES_DB.has(ev.match_status);
      const isContra =
        !isNA &&
        hasValidSelf &&
        ((hasValidAi && selfNum !== rawAi) ||
          (!hasValidAi && selfNum > 0 && ZERO_SCORE_STATUSES_DB.has(ev.match_status)));
      if (isContra) contradictionCount += 1;

      const isCapped = Boolean(isScoringStatus && hasValidSelf && rawAi > selfNum);
      const effectiveRaw = isScoringStatus
        ? (isCapped ? Math.max(0, Math.min(rawAi, selfNum)) : rawAi)
        : 0;
      const rawMax = criterion ? getCriterionRawMax(criterion) : undefined;
      const cappedWeighted = isNA
        ? 0
        : maxWeight > 0
        ? computeWeightedScore(effectiveRaw, maxWeight, rawMax)
        : Number(ev.weighted_score ?? 0);
      const evidenceWeighted = !isNA && maxWeight > 0 && isScoringStatus
        ? computeWeightedScore(rawAi, maxWeight, rawMax)
        : cappedWeighted;
      const nextReasoning = !isNA && isCapped && maxWeight > 0
        ? appendSelectionCapNote(ev.reasoning, formatSelectionCapNote(cappedWeighted, evidenceWeighted, maxWeight))
        : (ev.reasoning || '');

      if (!isNA && (isScoringStatus || ev.match_status === 'NEGATION_OR_LOW_TIER' || ev.match_status === 'CONFLICTING_DOCS')) {
        foundWeighted += cappedWeighted;
        foundMaxWeight += maxWeight;
      }
      totalWeighted += cappedWeighted;

      const nextMatchStatus = isNA ? 'NOT_APPLICABLE' : ev.match_status;
      processedRows.push({ ...ev, is_not_applicable: isNA, match_status: nextMatchStatus });
      const updateEvSql = `UPDATE vendor_evaluation_evidence SET self_claimed_score = $1, is_contradiction = $2, weighted_score = $3, reasoning = $4, match_status = $5 WHERE run_id = $6 AND ref_id = $7`;
      await pool.query(
        updateEvSql,
        [hasValidSelf ? selfNum : null, isContra ? 1 : 0, cappedWeighted, nextReasoning, nextMatchStatus, runId, ev.ref_id],
        { d1: true, d1Text: updateEvSql }
      );
    }
    if (evidenceRows.length > 0 && criteriaByRef.size > 0) {
      const rubricMeta = computeRubricMeta(rubric, processedRows);
      verifiedOverallScore = rubricMeta.applicable_max_weight > 0
        ? Math.round(((totalWeighted / rubricMeta.applicable_max_weight) * 100 + Number.EPSILON) * 100) / 100
        : 0;
      indicatorScoreFoundOnly = foundMaxWeight > 0
        ? Math.round(((foundWeighted / foundMaxWeight) * 100 + Number.EPSILON) * 100) / 100
        : null;
      status = resolveQualificationStatus(verifiedOverallScore, thresholdConfig).status;
    }
    manualReviewRequired = Boolean(manualReviewRequired || contradictionCount > 0);
    const updateCountsSql = `UPDATE vendor_evaluation_runs SET contradiction_count = $1, manual_review_required = $2, verified_overall_score = $3, indicator_score_found_only = $4, status = $5 WHERE run_id = $6`;
    await pool.query(
      updateCountsSql,
      [contradictionCount, manualReviewRequired ? 1 : 0, verifiedOverallScore, indicatorScoreFoundOnly, status, runId],
      { d1: true, d1Text: updateCountsSql }
    );
  }

  return {
    linked: true,
    run: {
      ...run,
      evaluation_id: evaluationId,
      verified_overall_score: verifiedOverallScore,
      indicator_score_found_only: indicatorScoreFoundOnly,
      status,
      contradiction_count: contradictionCount,
      manual_review_required: manualReviewRequired,
    },
  };
}

function mergeEvidenceEntries(runsWithEvidence = []) {
  const byRef = new Map();
  for (const { evidence } of runsWithEvidence) {
    for (const ev of evidence || []) {
      if (!ev || !ev.ref_id) continue;
      const existing = byRef.get(ev.ref_id);
      const hasSignal = Boolean(ev.document_id || ev.match_status !== 'NOT_FOUND' || typeof ev.raw_score === 'number');
      if (!existing || hasSignal) {
        byRef.set(ev.ref_id, ev);
      }
    }
  }
  return Array.from(byRef.values());
}

async function linkMultipleRunsToEvaluation({
  runIds = [],
  evaluationId,
  vendorId,
  submittedSelfScores = null,
  scoreEvaluationRunFn = null,
  getRubricFn = null,
  getThresholdConfigFn = null,
  consolidatedRunId = null,
}) {
  if (!pool.hasStorage() || !evaluationId) return { linked: false, run: null, linkedRunIds: [] };
  const uniqueIds = Array.from(new Set(runIds.filter(Boolean)));
  if (uniqueIds.length === 0) return { linked: false, run: null, linkedRunIds: [] };
  if (uniqueIds.length === 1) {
    const single = await linkRunAndDocumentsToEvaluation({
      runId: uniqueIds[0],
      evaluationId,
      vendorId,
      submittedSelfScores,
    });
    return { ...single, linkedRunIds: single.linked ? [uniqueIds[0]] : [] };
  }

  // Link each run sequentially (D1-safe) after checking ownership/conflicts
  const runsWithEvidence = [];
  const linkedRunIds = [];
  for (const rid of uniqueIds) {
    const res = await linkRunAndDocumentsToEvaluation({
      runId: rid,
      evaluationId,
      vendorId,
      submittedSelfScores,
    });
    if (res.reason === 'ALREADY_LINKED' || res.reason === 'VENDOR_MISMATCH') {
      return { linked: false, run: null, reason: res.reason, runId: rid, linkedRunIds };
    }
    if (res.linked && res.run) {
      linkedRunIds.push(rid);
      const evRows = await getEvidenceForRun(rid);
      runsWithEvidence.push({ run: res.run, evidence: evRows });
    }
  }
  if (runsWithEvidence.length === 0) return { linked: false, run: null, reason: 'RUN_NOT_FOUND', linkedRunIds: [] };

  const latest = runsWithEvidence[runsWithEvidence.length - 1].run;
  const mergedEvidence = mergeEvidenceEntries(runsWithEvidence);
  const allFlags = Array.from(new Set(runsWithEvidence.flatMap((x) => x.run.security_flags || [])));
  const identityPriority = { MISMATCH: 4, MATCHED: 3, PARTIAL_MATCH: 2, NOT_FOUND_IN_DOC: 1 };
  const bestIdentityRun = [...runsWithEvidence]
    .map((x) => x.run)
    .sort((a, b) => (identityPriority[b.identity_status] || 0) - (identityPriority[a.identity_status] || 0))[0];

  if (typeof scoreEvaluationRunFn === 'function' && typeof getRubricFn === 'function' && typeof getThresholdConfigFn === 'function' && consolidatedRunId) {
    const rubric = getRubricFn(latest.rubric_version);
    const thresholdConfig = getThresholdConfigFn(latest.threshold_config_version);
    const hasOcrRequired = mergedEvidence.some((e) =>
      ['EMPTY_FILE', 'INVALID_PDF', 'OCR_REQUIRED', 'PARSE_ERROR'].includes(e.match_status)
    );
    const scored = scoreEvaluationRunFn({
      rubric,
      thresholdConfig,
      criteriaEvidence: mergedEvidence,
      selfScores: submittedSelfScores || {},
      identityStatus: bestIdentityRun.identity_status,
      securityFlags: allFlags,
      hasOcrRequired,
    });
    const mergedRun = {
      run_id: consolidatedRunId,
      evaluation_id: evaluationId,
      vendor_id: vendorId || latest.vendor_id || null,
      rubric_version: latest.rubric_version,
      prompt_version: latest.prompt_version,
      model_id: latest.model_id,
      threshold_config_version: latest.threshold_config_version,
      identity_status: bestIdentityRun.identity_status,
      identity_details: bestIdentityRun.identity_details || null,
      verified_overall_score: scored.verified_overall_score,
      indicator_score_found_only: scored.indicator_score_found_only,
      evidence_coverage_pct: scored.evidence_coverage_pct,
      status: scored.status,
      contradiction_count: scored.contradiction_count,
      conflict_count: scored.conflict_count,
      security_flags: scored.security_flags,
      manual_review_required: scored.manual_review_required,
      criteria_results: scored.criteria_results,
      extracted_facts: [],
    };
    await saveEvaluationRun(mergedRun, { evaluationId, vendorId: vendorId || latest.vendor_id || null });
    return { linked: true, run: mergedRun, linkedRunIds };
  }

  return { linked: true, run: latest, linkedRunIds };
}

function normalizeCriterionReviewRow(row) {
  if (!row) return null;
  const toNullableNum = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  return {
    id: row.id ?? null,
    evaluation_id: row.evaluation_id,
    ref_id: row.ref_id,
    vendor_remarks: row.vendor_remarks ?? '',
    remark_status: row.remark_status || 'NONE',
    reviewer_note: row.reviewer_note ?? null,
    original_ai_raw_score: toNullableNum(row.original_ai_raw_score),
    original_ai_weighted_score: toNullableNum(row.original_ai_weighted_score),
    manual_override_raw_score: toNullableNum(row.manual_override_raw_score),
    manual_override_weighted_score: toNullableNum(row.manual_override_weighted_score),
    reviewed_by_user_id: row.reviewed_by_user_id || null,
    reviewed_by_role: row.reviewed_by_role || null,
    reviewed_by_name: row.reviewed_by_name || null,
    reviewed_at: row.reviewed_at || null,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  };
}

async function getEvaluationById(evaluationId) {
  if (!pool.hasStorage() || !evaluationId) return null;
  const sql = `SELECT raw FROM evaluations WHERE id = $1 LIMIT 1`;
  const res = await pool.query(sql, [evaluationId], { d1: true, d1Text: sql });
  const row = (res?.rows || [])[0];
  if (!row || !row.raw) return null;
  return parseJsonSafe(row.raw, null);
}

async function getCriterionReviewsForEvaluation(evaluationId) {
  if (!pool.hasStorage() || !evaluationId) return {};
  const sql = `SELECT * FROM vendor_evaluation_criterion_reviews WHERE evaluation_id = $1 ORDER BY ref_id ASC`;
  const res = await pool.query(sql, [evaluationId], { d1: true, d1Text: sql });
  const byRef = {};
  for (const row of res?.rows || []) {
    const normalized = normalizeCriterionReviewRow(row);
    if (normalized) byRef[normalized.ref_id] = normalized;
  }
  return byRef;
}

async function getCriterionReviewsByEvaluationIds(evaluationIds = []) {
  if (!pool.hasStorage()) return new Map();
  const uniqueIds = normalizeEvaluationIdBatch(evaluationIds);
  if (uniqueIds.length === 0) return new Map();

  const placeholders = buildStaticInPlaceholders(uniqueIds.length);
  const sql = `SELECT * FROM vendor_evaluation_criterion_reviews WHERE evaluation_id IN (${placeholders}) ORDER BY ref_id ASC`;
  const res = await pool.query(sql, uniqueIds, { d1: true, d1Text: sql });

  const map = new Map();
  for (const row of res?.rows || []) {
    const normalized = normalizeCriterionReviewRow(row);
    if (!normalized) continue;
    const existing = map.get(normalized.evaluation_id) || {};
    existing[normalized.ref_id] = normalized;
    map.set(normalized.evaluation_id, existing);
  }
  return map;
}

async function upsertCriterionReviewAndAudit({ review, audit }) {
  if (!pool.hasStorage() || !review || !review.evaluation_id || !review.ref_id) {
    return review || null;
  }
  const nowIso = review.reviewed_at || new Date().toISOString();
  const upsertSql = `INSERT INTO vendor_evaluation_criterion_reviews (
      evaluation_id, ref_id, vendor_remarks, remark_status, reviewer_note,
      original_ai_raw_score, original_ai_weighted_score,
      manual_override_raw_score, manual_override_weighted_score,
      reviewed_by_user_id, reviewed_by_role, reviewed_by_name, reviewed_at, updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT (evaluation_id, ref_id) DO UPDATE SET
      vendor_remarks = EXCLUDED.vendor_remarks,
      remark_status = EXCLUDED.remark_status,
      reviewer_note = EXCLUDED.reviewer_note,
      original_ai_raw_score = EXCLUDED.original_ai_raw_score,
      original_ai_weighted_score = EXCLUDED.original_ai_weighted_score,
      manual_override_raw_score = EXCLUDED.manual_override_raw_score,
      manual_override_weighted_score = EXCLUDED.manual_override_weighted_score,
      reviewed_by_user_id = EXCLUDED.reviewed_by_user_id,
      reviewed_by_role = EXCLUDED.reviewed_by_role,
      reviewed_by_name = EXCLUDED.reviewed_by_name,
      reviewed_at = EXCLUDED.reviewed_at,
      updated_at = EXCLUDED.updated_at`;
  const upsertParams = [
    review.evaluation_id,
    review.ref_id,
    review.vendor_remarks ?? '',
    review.remark_status || 'NONE',
    review.reviewer_note ?? null,
    review.original_ai_raw_score ?? null,
    review.original_ai_weighted_score ?? null,
    review.manual_override_raw_score ?? null,
    review.manual_override_weighted_score ?? null,
    review.reviewed_by_user_id || null,
    review.reviewed_by_role || null,
    review.reviewed_by_name || null,
    nowIso,
    nowIso,
  ];

  const statements = [{ text: upsertSql, params: upsertParams }];
  if (audit) {
    const auditSql = `INSERT INTO vendor_evaluation_criterion_review_audit (
        evaluation_id, ref_id, action, previous_raw_score, new_raw_score,
        previous_overall_score, new_overall_score, vendor_remarks, reviewer_note,
        reviewed_by_user_id, reviewed_by_role, reviewed_by_name, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`;
    statements.push({
      text: auditSql,
      params: [
        audit.evaluation_id || review.evaluation_id,
        audit.ref_id || review.ref_id,
        audit.action,
        audit.previous_raw_score ?? null,
        audit.new_raw_score ?? null,
        audit.previous_overall_score ?? null,
        audit.new_overall_score ?? null,
        audit.vendor_remarks ?? review.vendor_remarks ?? '',
        audit.reviewer_note ?? review.reviewer_note ?? null,
        audit.reviewed_by_user_id || review.reviewed_by_user_id || null,
        audit.reviewed_by_role || review.reviewed_by_role || null,
        audit.reviewed_by_name || review.reviewed_by_name || null,
        nowIso,
      ],
    });
  }

  const d1 = d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();
  if (d1) {
    try {
      await d1Bridge.batchD1(d1, statements);
    } catch (err) {
      logger.error(
        'Atomic D1 batch failed while saving criterion review; transaction rolled back by D1',
        {
          evaluationId: review.evaluation_id,
          refId: review.ref_id,
          error: err?.message,
        },
        'EVAL_EVIDENCE_QUERIES'
      );
      throw err;
    }
  } else {
    for (const stmt of statements) {
      await pool.query(stmt.text, stmt.params, { d1: true, d1Text: stmt.text });
    }
  }

  return { ...review, reviewed_at: nowIso, updated_at: nowIso };
}

module.exports = {
  EVALUATION_DOCUMENT_STORAGE_CONFIG,
  ZERO_SCORE_STATUSES_DB,
  saveEvaluationRun,
  saveEvaluationRunAndDocuments,
  getRunById,
  getLatestRunForEvaluation,
  getLatestRunsByEvaluationIds,
  getEvidenceByRunIds,
  getOverridesByRunIds,
  getEvidenceForRun,
  getLatestOverridesForRun,
  insertEvidenceOverride,
  updateRunSummaryAfterOverride,
  getReusableFactsForVendor,
  saveEvaluationDocumentRecord,
  getEvaluationDocumentById,
  getEvaluationDocumentsForRun,
  getEvaluationDocumentsForEvaluation,
  getEvaluationDocumentsByEvaluationIds,
  linkRunAndDocumentsToEvaluation,
  linkMultipleRunsToEvaluation,
  mergeEvidenceEntries,
  getEvaluationById,
  getCriterionReviewsForEvaluation,
  getCriterionReviewsByEvaluationIds,
  upsertCriterionReviewAndAudit,
  normalizeRunRow,
  normalizeEvidenceRow,
  normalizeOverrideRow,
  normalizeCriterionReviewRow,
};
