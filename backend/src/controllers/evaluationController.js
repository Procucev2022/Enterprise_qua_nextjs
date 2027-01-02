const storeService = require('../services/storeService');
const domainQueries = require('../db/domainQueries');
const evaluation360Queries = require('../db/evaluation360Queries');
const evaluationEvidenceQueries = require('../db/evaluationEvidenceQueries');
const rfqAttachmentService = require('../services/rfqAttachmentService');
const crypto = require('crypto');
const accountDocumentQueries = require('../db/accountDocumentQueries');
const vendorUploadHistoryQueries = require('../db/vendorUploadHistoryQueries');
const userPreferencesQueries = require('../db/userPreferencesQueries');
const { USER_PREFERENCE_CONFIG } = require('../config/constants');
const pool = require('../db/pool');
const { logger } = require('../services/loggerService');
const { VALIDATION_SCHEMAS, validatePayload } = require('../config/validationSchemas');
const documentParserRegistry = require('../services/documentParserRegistry');
const {
  validateUploadFile,
  readMultipartRequest,
} = documentParserRegistry;
const {
  runEvaluationPipeline,
  scoreEvaluationRun,
} = require('../services/vendorEvaluationPipeline');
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
} = require('../config/evaluationRubricRegistry');
const buyerEvaluationPolicy = require('../services/buyerEvaluationPolicy');
const { buyerScopeIdsFor } = require('../services/buyerVendorScope');

async function resolveBuyerEvalContext(user) {
  const buyerAccount = await storeService.getBuyerAccountByEmail(user.email, { user });
  const resolvedOrgId = user.orgId || buyerAccount?.organizationId || buyerAccount?.id || null;
  const buyerScope = buyerScopeIdsFor(user, buyerAccount, resolvedOrgId);
  const buyerId = buyerAccount ? buyerAccount.id : user.email;
  const scopeSet = new Set(
    [...buyerScope, buyerId, resolvedOrgId]
      .filter(Boolean)
      .map((id) => String(id).trim().toLowerCase())
  );
  const buyerCompany = buyerAccount?.organizationName || user.orgName || 'Buyer';
  return {
    buyerAccount,
    resolvedOrgId,
    buyerScope,
    buyerId,
    buyerCompany,
    scopeSet,
    uEmail: String(user.email || '').toLowerCase(),
    orgName: buyerCompany.trim().toLowerCase(),
  };
}

function normalizeText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function firstText(...values) {
  for (const val of values) {
    const clean = normalizeText(val);
    if (clean) return clean;
  }
  return null;
}

function normalizeLower(value) {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : '';
}

function toTimestampMs(iso) {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function isRequestedVendor(vendor) {
  return Boolean(
    vendor &&
    (vendor.evaluationRequested ||
      vendor.evaluationRequestedAt ||
      String(vendor.status || '').toUpperCase() === 'PENDING EVALUATION')
  );
}

function indexAccountsByField(map, acc, fields) {
  for (const val of fields) {
    const key = normalizeLower(val ? String(val) : '');
    if (key && !map.has(key)) map.set(key, acc);
  }
}

function buildBuyerLookups(buyerAccounts) {
  const byId = new Map();
  const byEmail = new Map();
  const byCompany = new Map();

  for (const acc of (buyerAccounts || []).filter(Boolean)) {
    indexAccountsByField(byId, acc, [acc.id, acc.buyerId, acc.organizationId, acc.userId]);
    indexAccountsByField(byEmail, acc, [acc.corporateEmail, acc.email]);
    indexAccountsByField(byCompany, acc, [acc.organizationName, acc.companyName, acc.name]);
  }
  return { byId, byEmail, byCompany };
}

function findFirstMatch(map, candidates) {
  for (const val of candidates) {
    const found = map.get(normalizeLower(String(val)));
    if (found) return found;
  }
  return null;
}

function resolveBuyerDetails(vendor, evaluation, lookups) {
  const v = vendor || {};
  const ev = evaluation || {};
  const candidateIds = [
    v.evaluationRequestedById,
    v.buyerId,
    v.buyerAccountId,
    ev.buyerId,
    ev.buyerAccountId,
  ].filter(Boolean);

  const candidateEmails = [
    v.evaluationRequestedByEmail,
    v.buyerEmail,
    ev.buyerEmail,
  ].filter(Boolean);

  const candidateCompanies = [
    v.evaluationRequestedBy,
    v.addedByBuyerCompany,
    ev.buyerCompanyName,
    ev.buyerCompany,
  ].filter(Boolean);

  const matched =
    findFirstMatch(lookups.byId, candidateIds) ||
    findFirstMatch(lookups.byEmail, candidateEmails) ||
    findFirstMatch(lookups.byCompany, candidateCompanies) ||
    {};

  return {
    buyerId: firstText(matched.id, candidateIds[0]),
    buyerName: firstText(
      matched.contactPerson,
      matched.name,
      v.evaluationRequestedByName,
      ev.buyerName
    ),
    buyerCompanyName: firstText(
      matched.organizationName,
      matched.companyName,
      candidateCompanies[0]
    ),
    buyerEmail: firstText(
      matched.corporateEmail,
      matched.email,
      candidateEmails[0]
    ),
    buyerPhone: firstText(matched.mobileNumber, matched.phone),
  };
}

const EVAL_ID_EPOCH_PATTERN = /^eval-(\d{13})(?:\D|$)/;
const ISO_HAS_TIME_PATTERN = /[T\s]\d{2}:\d{2}/;
const MAX_SEEN_EVAL_IDS = 100;

/**
 * Canonical UTC submission timestamp (ms) for an evaluation.
 * Deliberately ignores `updatedAt`/`updated_at` so CM/Admin review actions
 * never re-trigger the unread sidebar badge.
 */
function resolveEvaluationSubmissionMs(ev) {
  if (!ev || typeof ev !== 'object') return 0;
  const subRaw = typeof ev.submissionDate === 'string' ? ev.submissionDate.trim() : '';
  if (subRaw && ISO_HAS_TIME_PATTERN.test(subRaw)) {
    const ms = toTimestampMs(subRaw);
    if (ms > 0) return ms;
  }
  const createdMs = toTimestampMs(ev.createdAt);
  if (createdMs > 0) return createdMs;
  const idStr = typeof ev.id === 'string' ? ev.id.trim() : '';
  const idMatch = EVAL_ID_EPOCH_PATTERN.exec(idStr);
  if (idMatch) {
    const idMs = Number(idMatch[1]);
    if (Number.isFinite(idMs) && idMs > 0) return idMs;
  }
  return toTimestampMs(subRaw);
}

function parseEvalReviewSeenCursor(rawPref) {
  if (typeof rawPref === 'string') {
    const ms = toTimestampMs(rawPref);
    return {
      lastSeenMs: ms,
      seenIds: new Set(),
      rawLastSeenAt: ms > 0 ? new Date(ms).toISOString() : null,
    };
  }
  if (rawPref && typeof rawPref === 'object' && !Array.isArray(rawPref)) {
    const ms = toTimestampMs(rawPref.lastSeenAt);
    const seenIds = new Set(
      (Array.isArray(rawPref.seenIds) ? rawPref.seenIds : [])
        .filter((id) => typeof id === 'string' && id.trim())
        .slice(0, MAX_SEEN_EVAL_IDS)
        .map((id) => id.trim())
    );
    return {
      lastSeenMs: ms,
      seenIds,
      rawLastSeenAt: ms > 0 ? new Date(ms).toISOString() : null,
    };
  }
  return { lastSeenMs: 0, seenIds: new Set(), rawLastSeenAt: null };
}

function evaluationTimestampMs(ev) {
  if (!ev) return 0;
  return toTimestampMs(ev.submissionDate) || toTimestampMs(ev.createdAt);
}

function compareEvaluationsNewestFirst(a, b) {
  const diff = evaluationTimestampMs(b) - evaluationTimestampMs(a);
  if (diff !== 0) return diff;
  return String(b.id || '').localeCompare(String(a.id || ''));
}

function findMatchingEvaluationForVendor(vendor, evaluations) {
  if (!vendor || !Array.isArray(evaluations)) return null;
  const vId = normalizeLower(vendor.id);
  const vEmail = normalizeLower(firstText(vendor.email, vendor.corporateEmail));
  const vName = normalizeLower(firstText(vendor.name, vendor.companyName));

  const matches = evaluations.filter(
    (ev) =>
      ev &&
      ((vId && normalizeLower(ev.vendorId) === vId) ||
        (vEmail && normalizeLower(ev.email) === vEmail) ||
        (vName && normalizeLower(ev.vendorName) === vName))
  );
  if (matches.length === 0) return null;
  matches.sort(compareEvaluationsNewestFirst);
  return matches[0];
}

function findMatchingVendorForEvaluation(evaluation, vendors) {
  if (!evaluation || !Array.isArray(vendors)) return null;
  const eVendorId = normalizeLower(evaluation.vendorId);
  const eEmail = normalizeLower(evaluation.email);
  const eName = normalizeLower(evaluation.vendorName);

  return (
    vendors.find(
      (v) =>
        v &&
        ((eVendorId && normalizeLower(v.id) === eVendorId) ||
          (eEmail && normalizeLower(firstText(v.email, v.corporateEmail)) === eEmail) ||
          (eName && normalizeLower(firstText(v.name, v.companyName)) === eName))
    ) || null
  );
}

function batchMatchesVendor(batch, vendor) {
  if (!batch || !Array.isArray(batch.records) || !vendor) return false;
  const vEmail = normalizeLower(firstText(vendor.email, vendor.corporateEmail));
  const vName = normalizeLower(firstText(vendor.name, vendor.companyName));
  const vCode = normalizeLower(vendor.vendorCode);

  return batch.records.some((rec) => {
    if (!rec || typeof rec !== 'object') return false;
    const rEmail = normalizeLower(firstText(rec.email, rec.vendorEmail));
    const rName = normalizeLower(firstText(rec.name, rec.companyName, rec.vendorName));
    const rCode = normalizeLower(rec.vendorCode);
    return Boolean(
      (vEmail && rEmail && vEmail === rEmail) ||
      (vCode && rCode && vCode === rCode) ||
      (vName && rName && vName === rName)
    );
  });
}

function collectDocumentsForRequest({ vendor, evaluation, buyer, allAccountDocs, uploadBatches }) {
  const docs = [];
  const seenKeys = new Set();

  const pushDoc = (doc) => {
    const key = doc.id
      ? `id:${String(doc.id)}`
      : `fn:${normalizeLower(firstText(doc.fileName, doc.documentName))}:${normalizeLower(doc.source)}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    docs.push(doc);
  };

  const v = vendor || {};
  const ev = evaluation || {};
  const b = buyer || {};
  const vendorId = normalizeLower(firstText(v.id, ev.vendorId));
  const buyerId = normalizeLower(b.buyerId);
  const buyerEmail = normalizeLower(b.buyerEmail);
  const vendorName = normalizeLower(firstText(v.name, ev.vendorName));
  const vendorEmail = normalizeLower(firstText(v.email, ev.email));

  // 1. Account documents (seller dossier docs & buyer-uploaded vendor docs)
  for (const doc of (allAccountDocs || []).filter(Boolean)) {
    const accType = normalizeLower(doc.accountType);
    const accId = normalizeLower(doc.accountId);
    const docText = `${doc.documentName || ''} ${doc.fileName || ''} ${doc.description || ''}`.toLowerCase();
    const isSellerDoc = accType === 'seller' && Boolean(vendorId) && accId === vendorId;
    const isBuyerLinkedDoc =
      accType === 'buyer' &&
      Boolean(buyerId) &&
      accId === buyerId &&
      Boolean(
        (vendorId && docText.includes(vendorId)) ||
        (vendorEmail && docText.includes(vendorEmail)) ||
        (vendorName && docText.includes(vendorName)) ||
        normalizeLower(doc.category).includes('evaluation')
      );

    if (isSellerDoc || isBuyerLinkedDoc) {
      pushDoc({
        id: doc.id,
        documentName: firstText(doc.documentName, doc.fileName, 'Document'),
        fileName: firstText(doc.fileName, doc.documentName, 'document'),
        fileSize: doc.fileSize ?? null,
        mimeType: doc.mimeType || null,
        category: doc.category || (isBuyerLinkedDoc ? 'Buyer Evaluation Upload' : 'Seller Document'),
        fileUrl: doc.fileUrl || null,
        description: doc.description || null,
        uploadedBy: firstText(doc.uploadedBy, b.buyerName, b.buyerEmail),
        uploadedAt: firstText(doc.uploadDate, doc.createdAt),
        source: isBuyerLinkedDoc ? 'buyer_upload' : 'seller_dossier',
      });
    }
  }

  // 2. Direct documents/attachments stored on vendor record
  const vendorAttachments = [
    ...(Array.isArray(v.documents) ? v.documents : []),
    ...(Array.isArray(v.attachments) ? v.attachments : []),
  ].filter(Boolean);
  vendorAttachments.forEach((doc, idx) => {
    pushDoc({
      id: doc.id || `vendor_doc_${v.id || 'v'}_${idx}`,
      documentName: firstText(doc.documentName, doc.name, doc.fileName, 'Buyer Uploaded Document'),
      fileName: firstText(doc.fileName, doc.name, doc.documentName, 'document'),
      fileSize: doc.fileSize ?? doc.size ?? null,
      mimeType: firstText(doc.mimeType, doc.type),
      category: doc.category || 'Vendor Attachment',
      fileUrl: firstText(doc.fileUrl, doc.url),
      description: doc.description || null,
      uploadedBy: firstText(doc.uploadedBy, b.buyerName, b.buyerCompanyName),
      uploadedAt: firstText(doc.uploadDate, doc.uploadedAt, doc.createdAt, v.createdAt),
      source: 'buyer_upload',
    });
  });

  // 3. Evaluation compliance documents stored on the evaluation record
  if (Array.isArray(ev.documents)) {
    ev.documents.filter(Boolean).forEach((doc, idx) => {
      pushDoc({
        id: doc.id || `eval_doc_${ev.id || 'e'}_${idx}`,
        documentName: firstText(doc.name, doc.documentName, 'Evaluation Document'),
        fileName: firstText(doc.fileName, doc.name, 'evaluation-document'),
        fileSize: doc.fileSize ?? null,
        mimeType: doc.mimeType || null,
        category: doc.type || '360° Evaluation',
        fileUrl: firstText(doc.fileUrl, doc.url),
        description: doc.status ? `Verification status: ${doc.status}` : null,
        uploadedBy: firstText(ev.vendorName, v.name),
        uploadedAt: firstText(doc.uploadDate, ev.submissionDate),
        source: 'evaluation',
        verified: Boolean(doc.verified || doc.status === 'Verified'),
      });
    });
  }

  // 4. Buyer-uploaded vendor master batches (vendor_upload_history) containing this vendor
  for (const batch of (uploadBatches || []).filter(Boolean)) {
    const bId = normalizeLower(batch.buyerId);
    const bEmail = normalizeLower(batch.buyerEmail);
    const matchesBuyer = Boolean((buyerId && bId && buyerId === bId) || (buyerEmail && bEmail && buyerEmail === bEmail));
    if (!matchesBuyer && v.source !== 'vendor_master_ingestion' && v.source !== 'buyer_uploaded') {
      continue;
    }
    if (batchMatchesVendor(batch, vendor)) {
      const matchingRows = (batch.records || []).filter((rec) => batchMatchesVendor({ records: [rec] }, vendor));
      pushDoc({
        id: `batch_${batch.id}`,
        documentName: batch.fileName || 'Buyer Vendor Upload Batch',
        fileName: batch.fileName || 'vendor_upload_batch.csv',
        fileSize: null,
        mimeType: 'text/csv',
        category: 'Buyer Vendor Master Upload',
        fileUrl: null,
        description: `Uploaded batch (${batch.total || batch.imported || 1} supplier rows)`,
        uploadedBy: firstText(batch.buyerEmail, b.buyerEmail, b.buyerName),
        uploadedAt: firstText(batch.createdAt, batch.timestamp),
        source: 'vendor_upload_history',
        records: matchingRows,
      });
    }
  }

  return docs;
}

function buildRequestRecord({ vendor, evaluation, buyerLookups, allAccountDocs, uploadBatches }) {
  const v = vendor || {};
  const ev = evaluation || {};
  const buyer = resolveBuyerDetails(vendor, evaluation, buyerLookups);
  const documents = collectDocumentsForRequest({
    vendor,
    evaluation,
    buyer,
    allAccountDocs,
    uploadBatches,
  });

  const hasEvaluation = Boolean(evaluation && typeof ev.overallScore === 'number');
  const requestedAt = firstText(v.evaluationRequestedAt, v.createdAt, ev.submissionDate);
  const evaluatedAt = normalizeText(ev.submissionDate);
  const latestActivityAt =
    toTimestampMs(evaluatedAt) >= toTimestampMs(requestedAt)
      ? firstText(evaluatedAt, requestedAt)
      : firstText(requestedAt, evaluatedAt);

  const vendorId = firstText(v.id, ev.vendorId);
  const recordId = vendorId ? `eval360_${vendorId}` : `eval360_${ev.id || Date.now()}`;

  return {
    id: recordId,
    vendorId,
    vendorCode: normalizeText(v.vendorCode),
    vendorName: firstText(v.name, ev.vendorName, 'Unknown Vendor'),
    contactPerson: firstText(v.contactPerson, ev.contactPerson),
    vendorEmail: firstText(v.email, ev.email),
    vendorPhone: firstText(v.phone, ev.phone),
    majorCategory: firstText(v.majorCategory, ev.category),
    minorCategories: Array.isArray(v.minorCategories) ? v.minorCategories : [],
    gstin: firstText(v.gstin, v.gst),
    city: normalizeText(v.city),
    state: normalizeText(v.state),
    pincode: normalizeText(v.pincode),
    location: normalizeText(v.location),
    rating: typeof v.rating === 'number' ? v.rating : null,
    vendorSource: normalizeText(v.source),
    vendorStatus: normalizeText(v.status),
    buyerId: buyer.buyerId,
    buyerName: buyer.buyerName,
    buyerCompanyName: buyer.buyerCompanyName,
    buyerEmail: buyer.buyerEmail,
    buyerPhone: buyer.buyerPhone,
    evaluationNotes: normalizeText(v.evaluationRequestNotes),
    hasEvaluation,
    evaluationStatus: hasEvaluation ? 'COMPLETED' : 'PENDING',
    evaluationGradeStatus: normalizeText(ev.status),
    overallScore: hasEvaluation ? ev.overallScore : null,
    evaluation: evaluation || null,
    documents,
    documentsCount: documents.length,
    requestedAt,
    evaluatedAt,
    vendorCreatedAt: normalizeText(v.createdAt),
    latestActivityAt,
  };
}

async function loadEvaluationRequestsSources(hasStorage, limit) {
  if (!hasStorage) {
    return {
      requestedVendors: (storeService.vendors || []).filter(isRequestedVendor),
      allKnownVendors: storeService.vendors || [],
      evaluations: storeService.getEvaluations(limit) || [],
      buyerAccounts: storeService.getBuyerAccounts ? storeService.getBuyerAccounts() : [],
      allAccountDocs: [],
      uploadBatches: [],
    };
  }

  // Serialize D1 reads via executeQueries (avoids concurrent overload burst).
  const dbRequestedVendors = await evaluation360Queries.getEvaluationRequestedVendorsFromDB(limit);
  const dbEvaluations = await domainQueries.getEvaluationsFromDB(limit);
  const dbBuyersRes = await domainQueries.getBuyerAccountsFromDB(1000);
  const dbAccountDocs = await accountDocumentQueries.getAllAccountDocuments({ activeOnly: true }).catch((err) => {
    logger.warn('Failed to load account documents for evaluations', { error: err?.message }, 'EVALUATION_CONTROLLER');
    return [];
  });
  const dbUploadBatches = await vendorUploadHistoryQueries.listAllUploadHistory(500).catch((err) => {
    logger.warn('Failed to load upload history for evaluations', { error: err?.message }, 'EVALUATION_CONTROLLER');
    return [];
  });

  let requestedVendors = Array.isArray(dbRequestedVendors) ? dbRequestedVendors : [];
  const evaluations = Array.isArray(dbEvaluations) ? dbEvaluations : [];
  const requestedIds = new Set(requestedVendors.map((v) => v?.id).filter(Boolean));
  const missingVendorIds = Array.from(
    new Set(evaluations.map((ev) => ev?.vendorId).filter((vid) => vid && !requestedIds.has(vid)))
  );
  if (missingVendorIds.length > 0 && typeof domainQueries.getVendorsByIdsFromDB === 'function') {
    const extraVendors = await domainQueries.getVendorsByIdsFromDB(missingVendorIds).catch(() => []);
    if (Array.isArray(extraVendors) && extraVendors.length > 0) {
      requestedVendors = [...requestedVendors, ...extraVendors];
    }
  }

  return {
    requestedVendors,
    allKnownVendors: requestedVendors,
    evaluations,
    buyerAccounts: Array.isArray(dbBuyersRes?.accounts) ? dbBuyersRes.accounts : [],
    allAccountDocs: Array.isArray(dbAccountDocs) ? dbAccountDocs : [],
    uploadBatches: Array.isArray(dbUploadBatches) ? dbUploadBatches : [],
  };
}

function applyRequestFilters(records, cleanQuery) {
  let filtered = records;
  const statusFilter = cleanQuery.status || 'all';
  if (statusFilter === 'completed') {
    filtered = filtered.filter((r) => r.hasEvaluation);
  } else if (statusFilter === 'pending') {
    filtered = filtered.filter((r) => !r.hasEvaluation);
  } // 'all' (or omitted) returns all matching records regardless of completion status.

  if (cleanQuery.search) {
    const q = cleanQuery.search.toLowerCase();
    filtered = filtered.filter((r) =>
      [
        r.vendorName,
        r.vendorEmail,
        r.vendorPhone,
        r.vendorCode,
        r.contactPerson,
        r.majorCategory,
        r.buyerName,
        r.buyerCompanyName,
        r.buyerEmail,
        r.buyerId,
        r.evaluationGradeStatus,
      ]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(q))
    );
  }

  if (cleanQuery.startDate) {
    const startMs = new Date(cleanQuery.startDate).getTime();
    if (Number.isFinite(startMs)) {
      filtered = filtered.filter((r) => toTimestampMs(r.latestActivityAt) >= startMs);
    }
  }
  if (cleanQuery.endDate) {
    const endMs = new Date(cleanQuery.endDate).getTime() + 86400000;
    if (Number.isFinite(endMs)) {
      filtered = filtered.filter((r) => toTimestampMs(r.latestActivityAt) <= endMs);
    }
  }
  return filtered;
}

async function getEvaluationRequests(req, res, next) {
  try {
    logger.info('Fetching 360 vendor evaluation requests for Action Center', {
      role: req.user?.role,
      query: req.query,
    }, 'EVALUATION_CONTROLLER');

    const queryValidation = validatePayload(VALIDATION_SCHEMAS.evaluationRequestsQuery, req.query || {});
    if (!queryValidation.isValid) {
      logger.warn('Rejected evaluation requests query with invalid parameters', {
        fields: Object.keys(queryValidation.errors),
      }, 'EVALUATION_CONTROLLER');
      return res.status(400).json({
        success: false,
        error: 'Invalid evaluation requests query.',
        errors: queryValidation.errors,
      });
    }

    const cleanQuery = queryValidation.sanitizedData;
    const parsedLimit = cleanQuery.limit ? Number(cleanQuery.limit) : null;
    const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 1000) : 500;
    const hasStorage = pool.hasStorage();

    const {
      requestedVendors,
      allKnownVendors,
      evaluations,
      buyerAccounts,
      allAccountDocs,
      uploadBatches,
    } = await loadEvaluationRequestsSources(hasStorage, limit);

    const buyerLookups = buildBuyerLookups(buyerAccounts);
    const records = [];
    const matchedEvalIds = new Set();

    const sortedEvaluations = [...evaluations].filter(Boolean).sort(compareEvaluationsNewestFirst);
    const seenVendorKeys = new Set();
    const vendorKeyForEval = (ev) =>
      normalizeLower(ev.vendorId) || normalizeLower(ev.email) || normalizeLower(ev.vendorName);

    for (const vendor of requestedVendors.filter(isRequestedVendor)) {
      const matchedEval = findMatchingEvaluationForVendor(vendor, sortedEvaluations);
      if (matchedEval?.id) matchedEvalIds.add(matchedEval.id);
      const vKey =
        normalizeLower(vendor.id) ||
        normalizeLower(firstText(vendor.email, vendor.corporateEmail)) ||
        normalizeLower(firstText(vendor.name, vendor.companyName));
      if (vKey) seenVendorKeys.add(vKey);
      records.push(
        buildRequestRecord({
          vendor,
          evaluation: matchedEval,
          buyerLookups,
          allAccountDocs,
          uploadBatches,
        })
      );
    }

    for (const evaluation of sortedEvaluations) {
      if (!evaluation || (evaluation.id && matchedEvalIds.has(evaluation.id))) continue;
      const eKey = vendorKeyForEval(evaluation);
      if (eKey && seenVendorKeys.has(eKey)) continue;
      if (eKey) seenVendorKeys.add(eKey);
      const matchedVendor = findMatchingVendorForEvaluation(evaluation, allKnownVendors);
      records.push(
        buildRequestRecord({
          vendor: matchedVendor,
          evaluation,
          buyerLookups,
          allAccountDocs,
          uploadBatches,
        })
      );
    }

    // Submitted evaluations appear first strictly by raw ISO/epoch submission timestamp DESC;
    // unsubmitted buyer requests appear below ordered by latest request timestamp DESC.
    records.sort((a, b) => {
      if (a.hasEvaluation !== b.hasEvaluation) return a.hasEvaluation ? -1 : 1;
      if (a.hasEvaluation && b.hasEvaluation) {
        const subDiff = evaluationTimestampMs(b.evaluation) - evaluationTimestampMs(a.evaluation);
        if (subDiff !== 0) return subDiff;
      }
      return toTimestampMs(b.latestActivityAt) - toTimestampMs(a.latestActivityAt);
    });

    const completedRecords = records.filter((r) => r.hasEvaluation);
    const scoredValues = completedRecords
      .map((r) => r.overallScore)
      .filter((s) => typeof s === 'number' && Number.isFinite(s));
    const avgScore =
      scoredValues.length > 0
        ? Math.round((scoredValues.reduce((sum, val) => sum + val, 0) / scoredValues.length) * 10) / 10
        : null;

    // Compute pendingReview strictly over vendor-submitted evaluations awaiting CM/Admin review
    // (excludes unsubmitted buyer requests; recomputed from reviewsMap once enriched).
    const allCompletedEvalIds = completedRecords.map((r) => r.evaluation?.id).filter(Boolean);
    let pendingReviewReviewsByEvalId = new Map();
    if (hasStorage && allCompletedEvalIds.length > 0 && typeof evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds === 'function') {
      try {
        pendingReviewReviewsByEvalId = await evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds(allCompletedEvalIds);
      } catch (err) {
        logger.warn('Could not load criterion reviews for pendingReview count', { error: err?.message }, 'EVALUATION_CONTROLLER');
      }
    }
    const pendingReview = completedRecords.filter((r) =>
      isEvaluationAwaitingReview(r.evaluation, pendingReviewReviewsByEvalId.get(r.evaluation?.id) || r.evaluation?.criterionReviews || {})
    ).length;

    const summary = {
      total: records.length,
      completed: completedRecords.length,
      pending: records.length - completedRecords.length,
      pendingReview,
      withDocuments: records.filter((r) => r.documentsCount > 0).length,
      avgScore,
    };

    const filtered = applyRequestFilters(records, cleanQuery).slice(0, limit);

    // Enrich with latest immutable AI evidence run metrics & criterion reviews (graceful defaults for legacy rows)
    const evalIds = filtered.map((r) => r.evaluation?.id).filter(Boolean);
    let runsByEvalId = new Map();
    const reviewsByEvalId = pendingReviewReviewsByEvalId;
    let docsByEvalId = new Map();
    if (hasStorage && evalIds.length > 0) {
      try {
        runsByEvalId = await evaluationEvidenceQueries.getLatestRunsByEvaluationIds(evalIds);
      } catch (err) {
        logger.warn('Could not load evaluation evidence runs for requests summary', { error: err?.message }, 'EVALUATION_CONTROLLER');
      }
      if (typeof evaluationEvidenceQueries.getEvaluationDocumentsByEvaluationIds === 'function') {
        try {
          docsByEvalId = await evaluationEvidenceQueries.getEvaluationDocumentsByEvaluationIds(evalIds);
        } catch (err) {
          logger.warn('Could not load evaluation documents for requests summary', { error: err?.message }, 'EVALUATION_CONTROLLER');
        }
      }
    }

    const enriched = filtered.map((rec) => {
      const evalId = rec.evaluation?.id;
      const run = evalId ? runsByEvalId.get(evalId) || null : null;
      const reviewsMap = evalId ? reviewsByEvalId.get(evalId) || {} : {};
      const evalDocs = evalId ? docsByEvalId.get(evalId) || [] : [];
      const rawRunWithDocs = run ? { ...run, ...(evalDocs.length > 0 ? { uploaded_documents: evalDocs } : {}) } : null;
      const { run: filteredRun, docs: filteredDocs } = filterRunByRetainedRefs(rawRunWithDocs, evalDocs, rec.evaluation);
      const runRubric = filteredRun ? getRubric(filteredRun.rubric_version) : null;
      const runWithDocs = filteredRun
        ? attachRubricMetaToRun(applyCriterionReviewOverridesToRun(filteredRun, reviewsMap, runRubric), runRubric)
        : null;
      const evaluationWithReviews = rec.evaluation
        ? mergeCriterionReviewsIntoEvaluation(rec.evaluation, reviewsMap, filteredDocs)
        : null;
      return {
        ...rec,
        evaluation: evaluationWithReviews,
        evidenceRun: runWithDocs,
        criterionReviews: reviewsMap,
        verifiedOverallScore: runWithDocs ? runWithDocs.verified_overall_score : null,
        indicatorScoreFoundOnly: runWithDocs ? runWithDocs.indicator_score_found_only : null,
        evidenceCoveragePct: runWithDocs ? runWithDocs.evidence_coverage_pct : null,
        identityStatus: runWithDocs ? runWithDocs.identity_status : null,
        contradictionCount: runWithDocs ? runWithDocs.contradiction_count : 0,
        conflictCount: runWithDocs ? runWithDocs.conflict_count : 0,
        securityFlags: runWithDocs ? runWithDocs.security_flags : [],
        manualReviewRequired: runWithDocs ? runWithDocs.manual_review_required : false,
        rubricVersion: runWithDocs ? runWithDocs.rubric_version : null,
        promptVersion: runWithDocs ? runWithDocs.prompt_version : null,
      };
    });

    return res.json({
      success: true,
      source: hasStorage ? 'persisted' : 'in_memory',
      data: enriched,
      summary,
    });
  } catch (err) {
    logger.error('Error fetching 360 vendor evaluation requests', err, 'EVALUATION_CONTROLLER');
    return next(err);
  }
}

async function resolveVendorRecordForUser(user) {
  const email = user && typeof user.email === 'string' ? user.email.trim() : '';
  if (!email) return null;
  try {
    if (typeof storeService.getVendorByIdWithDBFallback === 'function') {
      return await storeService.getVendorByIdWithDBFallback(email, 'all');
    }
  } catch (err) {
    logger.warn('DB fallback vendor lookup failed; using in-memory lookup', { email, error: err?.message }, 'EVALUATION_CONTROLLER');
  }
  return storeService.getVendorById(email, 'all');
}

async function getEvaluations(req, res, next) {
  try {
    logger.info('Fetching vendor evaluations list', { query: req.query }, 'EVALUATION_CONTROLLER');
    const queryValidation = validatePayload(VALIDATION_SCHEMAS.evaluationListQuery, req.query || {});
    if (!queryValidation.isValid) {
      logger.warn('Rejected evaluation list query with invalid parameters', { fields: Object.keys(queryValidation.errors) }, 'EVALUATION_CONTROLLER');
      return res.status(400).json({ success: false, error: 'Invalid evaluation query.', errors: queryValidation.errors });
    }
    const parsedLimit = req.query && req.query.limit ? Number(req.query.limit) : null;
    const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : 100;

    let buyerContext = null;
    let buyerEntitlement = null;
    if (req.user && req.user.role === 'buyer') {
      buyerContext = await resolveBuyerEvalContext(req.user);
      buyerEntitlement = await buyerEvaluationPolicy.resolveBuyerEvaluationEntitlement(buyerContext);
      if (!buyerEntitlement.canEvaluate) {
        return res.status(403).json({
          success: false,
          code: buyerEvaluationPolicy.BUYER_EVALUATION_ERRORS.SUBSCRIPTION_REQUIRED.code,
          error: buyerEvaluationPolicy.BUYER_EVALUATION_ERRORS.SUBSCRIPTION_REQUIRED.error,
          quota: buyerEntitlement,
        });
      }
      if (queryValidation.sanitizedData.vendorId) {
        const requestedVendorId = queryValidation.sanitizedData.vendorId;
        const candidateVendor =
          storeService.getVendorById(requestedVendorId, 'all') ||
          (typeof storeService.getVendorByIdWithDBFallback === 'function'
            ? await storeService.getVendorByIdWithDBFallback(requestedVendorId, 'all', { fresh: true })
            : null);
        if (candidateVendor && !buyerEvaluationPolicy.assertBuyerOwnsVendor(buyerContext, candidateVendor).ok) {
          return res.status(403).json({
            success: false,
            code: buyerEvaluationPolicy.BUYER_EVALUATION_ERRORS.VENDOR_NOT_OWNED.code,
            error: buyerEvaluationPolicy.BUYER_EVALUATION_ERRORS.VENDOR_NOT_OWNED.error,
          });
        }
      }
    }

    // Read storage directly whenever configured so every worker isolate returns
    // consistent evaluations across all browsers and PCs.
    let evals;
    if (req.user && req.user.role === 'vendor') {
      const vendorRecord = await resolveVendorRecordForUser(req.user);
      const vendorId = vendorRecord && typeof vendorRecord.id === 'string' ? vendorRecord.id.trim() : '';
      const userEmail = typeof req.user.email === 'string' ? normalizeLower(req.user.email) : '';
      if (vendorId) {
        evals = await storeService.getVendorEvaluationsDurably(vendorId, limit);
      } else if (userEmail) {
        const allEvals = pool.hasStorage() && typeof domainQueries.getEvaluationsFromDB === 'function'
          ? await domainQueries.getEvaluationsFromDB(500)
          : storeService.getEvaluations(500);
        evals = (allEvals || [])
          .filter((ev) => ev && !ev.vendorId && normalizeLower(ev.email) === userEmail)
          .slice(0, limit);
      } else {
        evals = [];
      }
    } else if (queryValidation.sanitizedData.vendorId) {
      evals = await storeService.getVendorEvaluationsDurably(queryValidation.sanitizedData.vendorId, limit);
    } else if (pool.hasStorage() && typeof domainQueries.getEvaluationsFromDB === 'function') {
      evals = await domainQueries.getEvaluationsFromDB(limit);
    } else {
      evals = storeService.getEvaluations(limit);
    }

    if (req.user && req.user.role === 'buyer' && buyerContext) {
      evals = (evals || []).filter((ev) => {
        if (!ev) return false;
        const vid = ev.vendorId ? String(ev.vendorId).trim() : '';
        const vRec = vid ? storeService.getVendorById(vid, 'all') : null;
        if (vRec) {
          return buyerEvaluationPolicy.assertBuyerOwnsVendor(buyerContext, vRec).ok;
        }
        return buyerEvaluationPolicy.assertBuyerOwnsVendor(buyerContext, {
          id: vid,
          buyerId: ev.buyerId,
          buyerAccountId: ev.buyerAccountId,
          organizationId: ev.organizationId,
          buyerEmail: ev.buyerEmail,
          addedByBuyerCompany: ev.buyerCompany || ev.buyerCompanyName,
          source: ev.source,
        }).ok;
      });
    }
    const sortedEvals = [...(evals || [])].filter(Boolean).sort(compareEvaluationsNewestFirst);

    // Attach latest immutable evidence run metadata & criterion reviews safely (null/empty for legacy rows)
    const evalIds = sortedEvals.map((ev) => ev?.id).filter(Boolean);
    let runsByEvalId = new Map();
    let reviewsByEvalId = new Map();
    let docsByEvalId = new Map();
    let evidenceByRunId = new Map();
    let overridesByRunId = new Map();
    if (pool.hasStorage() && evalIds.length > 0) {
      try {
        runsByEvalId = await evaluationEvidenceQueries.getLatestRunsByEvaluationIds(evalIds);
      } catch (err) {
        logger.warn('Could not load evaluation evidence runs for list', { error: err?.message }, 'EVALUATION_CONTROLLER');
      }
      const runIds = Array.from(runsByEvalId.values()).map((r) => r?.run_id).filter(Boolean);
      if (runIds.length > 0 && typeof evaluationEvidenceQueries.getEvidenceByRunIds === 'function') {
        try {
          evidenceByRunId = await evaluationEvidenceQueries.getEvidenceByRunIds(runIds);
        } catch (err) {
          logger.warn('Could not load evaluation evidence items for list', { error: err?.message }, 'EVALUATION_CONTROLLER');
        }
      }
      if (runIds.length > 0 && typeof evaluationEvidenceQueries.getOverridesByRunIds === 'function') {
        try {
          overridesByRunId = await evaluationEvidenceQueries.getOverridesByRunIds(runIds);
        } catch (err) {
          logger.warn('Could not load evaluation evidence overrides for list', { error: err?.message }, 'EVALUATION_CONTROLLER');
        }
      }
      if (typeof evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds === 'function') {
        try {
          reviewsByEvalId = await evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds(evalIds);
        } catch (err) {
          logger.warn('Could not load criterion reviews for list', { error: err?.message }, 'EVALUATION_CONTROLLER');
        }
      }
      if (typeof evaluationEvidenceQueries.getEvaluationDocumentsByEvaluationIds === 'function') {
        try {
          docsByEvalId = await evaluationEvidenceQueries.getEvaluationDocumentsByEvaluationIds(evalIds);
        } catch (err) {
          logger.warn('Could not load evaluation documents for list', { error: err?.message }, 'EVALUATION_CONTROLLER');
        }
      }
    }
    const enrichedEvals = sortedEvals.map((ev) => {
      const run = ev?.id ? runsByEvalId.get(ev.id) || null : null;
      const reviewsMap = ev?.id ? reviewsByEvalId.get(ev.id) || {} : {};
      const evalDocs = ev?.id ? docsByEvalId.get(ev.id) || [] : [];
      const mergedEv = mergeCriterionReviewsIntoEvaluation(ev, reviewsMap, evalDocs);
      const runWithDocs = run
        ? (() => {
            const rubric = getRubric(run.rubric_version);
            const criteriaByRef = new Map((rubric?.criteria || []).map((c) => [c.refId, c]));
            const availByDocId = new Map(evalDocs.filter(Boolean).map((d) => [d.doc_id, Boolean(d.storage_available)]));
            const runOverrides = overridesByRunId.get(run.run_id) || {};
            const rawEvidence = evidenceByRunId.get(run.run_id) || [];
            const enrichedCriteria = rawEvidence.map((item) => {
              const criterion = criteriaByRef.get(item.ref_id);
              const override = runOverrides[item.ref_id] || null;
              const rawMax = criterion ? getCriterionRawMax(criterion) : item.raw_max;
              const maxWeight = criterion ? Number(criterion.maxWeight) : (typeof item.max_weight === 'number' ? item.max_weight : 0);
              const hasValidAi = typeof item.raw_score === 'number' && !evaluationEvidenceQueries.ZERO_SCORE_STATUSES_DB.has(item.match_status);
              const cappedBySelection = !override && Boolean(item.capped_by_selection);
              const evidenceWeighted = hasValidAi && maxWeight > 0 ? computeWeightedScore(item.raw_score, maxWeight, rawMax) : 0;
              const cappedWeighted = cappedBySelection && maxWeight > 0
                ? computeWeightedScore(item.effective_score, maxWeight, rawMax)
                : item.weighted_score;
              const cappedNote = cappedBySelection && maxWeight > 0
                ? formatSelectionCapNote(cappedWeighted, evidenceWeighted, maxWeight)
                : null;
              return {
                ...item,
                parameter: criterion?.parameter || item.parameter,
                max_weight: item.max_weight ?? (criterion ? criterion.maxWeight : undefined),
                raw_max: item.raw_max ?? rawMax,
                storage_available: item.document_id ? Boolean(availByDocId.get(item.document_id)) : false,
                capped_by_selection: cappedBySelection,
                capped_note: cappedNote,
                ...(cappedBySelection ? { weighted_score: cappedWeighted } : {}),
                ...(override
                  ? {
                      override,
                      effective_score: override.overridden_score,
                      weighted_score: maxWeight > 0 ? computeWeightedScore(override.overridden_score, maxWeight, rawMax) : item.weighted_score,
                    }
                  : {}),
              };
            });
            const hasCappedLegacy = enrichedCriteria.some((c) => c.capped_by_selection);
            const recomputedOverall = hasCappedLegacy
              ? roundTwo(enrichedCriteria.reduce((acc, c) => acc + Number(c.weighted_score || 0), 0))
              : run.verified_overall_score;
            const assembledRun = {
              ...run,
              verified_overall_score: recomputedOverall,
              criteria_results: enrichedCriteria,
              evidence: enrichedCriteria,
              overrides: runOverrides,
              ...(evalDocs.length > 0 ? { uploaded_documents: evalDocs } : {}),
            };
            const { run: filteredRun } = filterRunByRetainedRefs(assembledRun, evalDocs, ev);
            return filteredRun
              ? attachRubricMetaToRun(applyCriterionReviewOverridesToRun(filteredRun, reviewsMap, rubric), rubric)
              : null;
          })()
        : null;
      return {
        ...mergedEv,
        evidenceRun: runWithDocs,
        criterionReviews: reviewsMap,
        verifiedOverallScore: runWithDocs ? runWithDocs.verified_overall_score : null,
        indicatorScoreFoundOnly: runWithDocs ? runWithDocs.indicator_score_found_only : null,
        evidenceCoveragePct: runWithDocs ? runWithDocs.evidence_coverage_pct : null,
        identityStatus: runWithDocs ? runWithDocs.identity_status : null,
        contradictionCount: runWithDocs ? runWithDocs.contradiction_count : 0,
        conflictCount: runWithDocs ? runWithDocs.conflict_count : 0,
        securityFlags: runWithDocs ? runWithDocs.security_flags : [],
        manualReviewRequired: runWithDocs ? runWithDocs.manual_review_required : false,
        rubricVersion: runWithDocs ? runWithDocs.rubric_version : null,
        promptVersion: runWithDocs ? runWithDocs.prompt_version : null,
      };
    });

    return res.json({
      success: true,
      source: storeService.isHydratedFromDB ? 'persisted' : 'in_memory',
      data: enrichedEvals,
      ...(buyerEntitlement ? { quota: buyerEntitlement } : {}),
    });
  } catch (err) {
    logger.error('Error fetching vendor evaluations', err, 'EVALUATION_CONTROLLER');
    return next(err);
  }
}

async function createEvaluation(req, res, next) {
  try {
    // A qualification evaluation is a vendor's own self-assessment. Only a
    // vendor may submit one — previously any authenticated role, with any
    // client-supplied vendorId/vendorName, could POST a fabricated
    // "PREFERRED ENTERPRISE SUPPLIER" evaluation attributed to any vendor.
    if (req.user.role !== 'vendor') {
      logger.warn('Rejected evaluation submission from a non-vendor role', { role: req.user.role }, 'EVALUATION_CONTROLLER');
      return res.status(403).json({ success: false, error: 'Only a vendor can submit a qualification evaluation.' });
    }

    const body = req.body || {};

    // Mirrors qualification-form.tsx's own pre-submit gate (every question
    // must carry attached evidence) — checked here too so it can't be
    // bypassed by calling the API directly instead of through the form.
    const documents = Array.isArray(body.documents) ? body.documents : [];
    if (documents.length === 0 || documents.some((doc) => !doc || !doc.name)) {
      logger.warn('Failed to create evaluation: missing evidence on one or more questions', { email: req.user.email }, 'EVALUATION_CONTROLLER');
      return res.status(400).json({ success: false, error: 'Every qualification question requires attached evidence.' });
    }

    // Identity is resolved from the caller's own vendor record (or the
    // session, if they have no profile yet — mirrors the frontend's own
    // fallback chain) rather than trusted from the body, so a vendor can
    // never submit an evaluation attributed to a different vendor.
    // 'all': resolving the caller's own vendor identity by session email, not
    // filtering a buyer-scoped list — omitting this silently returns nothing
    // for any buyer-uploaded vendor (one with a buyerId set).
    const vendorRecord = await resolveVendorRecordForUser(req.user);
    const identity = {
      ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
      vendorId: vendorRecord ? vendorRecord.id : undefined,
      vendorName: vendorRecord ? vendorRecord.name : (req.user.orgName || req.user.name || 'Vendor'),
      contactPerson: vendorRecord ? vendorRecord.contactPerson : (req.user.name || ''),
      email: req.user.email,
      phone: vendorRecord ? vendorRecord.phone : '',
      category: vendorRecord ? vendorRecord.majorCategory : (body.category || 'Uncategorized'),
    };

    // Collect submitted self-scores & Not Applicable (N/A) selections from self_scores / questionBreakdown / not_applicable_ref_ids
    const rubricForSubmit = getRubric();
    const submittedSelfScores = {};
    const notApplicableRefSet = new Set(normalizeRefIdList(body.not_applicable_ref_ids) || []);
    if (body.self_scores && typeof body.self_scores === 'object') {
      for (const [k, v] of Object.entries(body.self_scores)) {
        if (isNotApplicableValue(v)) {
          notApplicableRefSet.add(k);
          submittedSelfScores[k] = 'NA';
        } else {
          submittedSelfScores[k] = v;
        }
      }
    }
    const rawBreakdownList = Array.isArray(body.questionBreakdown) ? body.questionBreakdown : [];
    const breakdownByRef = new Map();
    for (const q of rawBreakdownList) {
      if (!q || !q.refId) continue;
      breakdownByRef.set(q.refId, q);
      if (isCriterionNotApplicable(q) || isNotApplicableValue(q.score)) {
        notApplicableRefSet.add(q.refId);
        submittedSelfScores[q.refId] = 'NA';
      } else if (typeof q.score === 'number') {
        submittedSelfScores[q.refId] = q.score;
      }
    }

    // Validate mandatory justification remarks on N/A criteria & ensure >= 1 applicable criterion
    const missingRemarkNARefs = [];
    for (const refId of notApplicableRefSet) {
      const q = breakdownByRef.get(refId);
      const remarkText =
        typeof q?.vendor_remarks === 'string' && q.vendor_remarks.trim()
          ? q.vendor_remarks
          : typeof q?.remarks === 'string'
          ? q.remarks
          : '';
      if (!remarkText.trim()) {
        missingRemarkNARefs.push(refId);
      }
    }
    if (missingRemarkNARefs.length > 0) {
      return res.status(400).json({
        success: false,
        error: `Justification remark is required for Not Applicable criteria: ${missingRemarkNARefs.join(', ')}.`,
        missingRemarkRefIds: missingRemarkNARefs,
      });
    }
    const totalRubricCriteria = Array.isArray(rubricForSubmit?.criteria) ? rubricForSubmit.criteria.length : 24;
    const applicableSubmitCount = rubricForSubmit.criteria.filter((c) => !notApplicableRefSet.has(c.refId)).length;
    if (totalRubricCriteria > 0 && applicableSubmitCount === 0) {
      return res.status(400).json({
        success: false,
        error: 'At least one evaluation criterion must be applicable before submitting.',
      });
    }

    // Evidence-first hard gate: store self-declared score separately and NEVER let
    // unverified dropdown values award official verified points or qualify a vendor.
    const selfDeclaredScore = Number.isFinite(Number(body.overallScore)) ? Number(body.overallScore) : 0;
    const thresholdConfig = getThresholdConfig();
    const rawRunIds = Array.isArray(body.run_ids) ? body.run_ids : [];
    const incomingRunId = firstText(body.run_id, body.analysisRunId);
    const retainedRefIds = normalizeRefIdList(body.retained_ref_ids);
    const excludedRefIds = normalizeRefIdList(body.removed_ref_ids ?? body.excluded_ref_ids);
    const previousEvaluationId = firstText(body.previous_evaluation_id);
    const notApplicableRefIds = Array.from(notApplicableRefSet);
    const hasExplicitExclusions = Boolean(
      (retainedRefIds !== null && retainedRefIds.length >= 0) ||
        (excludedRefIds && excludedRefIds.length > 0) ||
        notApplicableRefIds.length > 0
    );
    const hasNoRetainedEvidence = retainedRefIds !== null && retainedRefIds.length === 0;
    const candidateRunIds = hasNoRetainedEvidence
      ? []
      : Array.from(
          new Set([
            ...rawRunIds.map((r) => firstText(r)).filter(Boolean),
            ...(incomingRunId ? [incomingRunId] : []),
          ])
        ).slice(0, 50);

    // Link-check ALL run_ids BEFORE persisting so official score is derived from server evidence.
    // A run already linked to the caller's own previous_evaluation_id may ONLY be read in
    // clone mode to copy retained criteria into a NEW immutable run (never mutated or unlinked).
    const intendedEvalId = firstText(body.id);
    const preCheckedRuns = [];
    let requiresCloneSnapshot = false;
    if (candidateRunIds.length > 0 && pool.hasStorage()) {
      for (const rid of candidateRunIds) {
        const existingRun = await evaluationEvidenceQueries.getRunById(rid).catch(() => null);
        if (!existingRun) continue;
        if (existingRun.vendor_id && identity.vendorId && existingRun.vendor_id !== identity.vendorId) {
          return res.status(403).json({ success: false, error: 'You cannot link an analysis run owned by another vendor.' });
        }
        const isOwnPreviousRun = Boolean(
          previousEvaluationId &&
            existingRun.evaluation_id &&
            existingRun.evaluation_id === previousEvaluationId &&
            (!existingRun.vendor_id || (identity.vendorId && existingRun.vendor_id === identity.vendorId))
        );
        if (existingRun.evaluation_id && (!intendedEvalId || existingRun.evaluation_id !== intendedEvalId) && !isOwnPreviousRun) {
          return res.status(409).json({
            success: false,
            error: `Analysis run "${rid}" is already linked to another evaluation.`,
          });
        }
        if (isOwnPreviousRun) requiresCloneSnapshot = true;
        preCheckedRuns.push(existingRun);
      }
    }

    const shouldExcludeRefId = (refId) => {
      if (excludedRefIds && excludedRefIds.includes(refId)) return true;
      if (retainedRefIds !== null && !retainedRefIds.includes(refId)) return true;
      return false;
    };

    const retainedDocNamesFromBody = new Set(
      documents
        .map((d) => (d && typeof d.name === 'string' ? d.name.trim() : ''))
        .filter((name) => name && name !== 'Self-Assessment Declaration')
    );

    const markNotApplicableItem = (item) => ({
      ...clearEvidenceItem(item),
      is_not_applicable: true,
      compliance_status: 'NOT_APPLICABLE',
      match_status: 'NOT_APPLICABLE',
      reasoning:
        typeof breakdownByRef.get(item.ref_id)?.vendor_remarks === 'string' && breakdownByRef.get(item.ref_id).vendor_remarks.trim()
          ? breakdownByRef.get(item.ref_id).vendor_remarks.trim()
          : typeof breakdownByRef.get(item.ref_id)?.remarks === 'string'
          ? breakdownByRef.get(item.ref_id).remarks.trim()
          : 'Not applicable',
    });

    const filterEvidenceForSubmit = (evRows) => {
      if (!hasExplicitExclusions) return evRows;
      return evRows.map((item) => {
        if (notApplicableRefSet.has(item.ref_id)) return markNotApplicableItem(item);
        return shouldExcludeRefId(item.ref_id) ? clearEvidenceItem(item) : item;
      });
    };

    const hasFilteredOutEvidence = (evRows) =>
      hasExplicitExclusions &&
      evRows.some(
        (item) =>
          (shouldExcludeRefId(item.ref_id) || notApplicableRefSet.has(item.ref_id)) &&
          Boolean(item.document_id || item.filename || item.match_status !== 'NOT_FOUND' || typeof item.raw_score === 'number')
      );

    let preCheckedSummary = null;
    let preCheckedEvidence = [];
    let preCheckedDocs = [];
    if (preCheckedRuns.length === 1) {
      const singleRun = preCheckedRuns[0];
      const hasSubmittedSelfScores = Object.keys(submittedSelfScores).length > 0;
      const rawSingleEvidence =
        (hasSubmittedSelfScores || hasExplicitExclusions || requiresCloneSnapshot) &&
        typeof evaluationEvidenceQueries.getEvidenceForRun === 'function'
          ? await evaluationEvidenceQueries.getEvidenceForRun(singleRun.run_id).catch(() => [])
          : [];
      if (hasFilteredOutEvidence(rawSingleEvidence)) requiresCloneSnapshot = true;
      const singleEvidence = filterEvidenceForSubmit(rawSingleEvidence);
      preCheckedEvidence = singleEvidence;
      if (requiresCloneSnapshot && typeof evaluationEvidenceQueries.getEvaluationDocumentsForRun === 'function') {
        const rawDocs = await evaluationEvidenceQueries.getEvaluationDocumentsForRun(singleRun.run_id).catch(() => []);
        const retainedFilenames = new Set([
          ...retainedDocNamesFromBody,
          ...singleEvidence.map((e) => e.filename).filter(Boolean),
        ]);
        const retainedDocIds = new Set(singleEvidence.map((e) => e.document_id).filter(Boolean));
        preCheckedDocs = rawDocs.filter((d) => {
          const id = d?.doc_id || d?.document_id;
          return Boolean((id && retainedDocIds.has(id)) || (d?.filename && retainedFilenames.has(d.filename)));
        });
      }
      if (singleEvidence.length > 0) {
        preCheckedSummary = scoreEvaluationRun({
          rubric: getRubric(singleRun.rubric_version),
          thresholdConfig: getThresholdConfig(singleRun.threshold_config_version),
          criteriaEvidence: singleEvidence,
          selfScores: submittedSelfScores,
          identityStatus: singleRun.identity_status,
          securityFlags: requiresCloneSnapshot ? [] : (singleRun.security_flags || []),
          hasOcrRequired: singleEvidence.some((e) =>
            ['EMPTY_FILE', 'INVALID_PDF', 'OCR_REQUIRED', 'PARSE_ERROR'].includes(e.match_status)
          ),
        });
      } else {
        preCheckedSummary = singleRun;
      }
    } else if (preCheckedRuns.length > 1) {
      const runsWithEv = [];
      const docsCollected = [];
      for (const r of preCheckedRuns) {
        const rawEvRows = await evaluationEvidenceQueries.getEvidenceForRun(r.run_id).catch(() => []);
        if (hasFilteredOutEvidence(rawEvRows)) requiresCloneSnapshot = true;
        runsWithEv.push({ run: r, evidence: filterEvidenceForSubmit(rawEvRows) });
        if (requiresCloneSnapshot && typeof evaluationEvidenceQueries.getEvaluationDocumentsForRun === 'function') {
          const rDocs = await evaluationEvidenceQueries.getEvaluationDocumentsForRun(r.run_id).catch(() => []);
          docsCollected.push(...rDocs);
        }
      }
      const mergedEv = evaluationEvidenceQueries.mergeEvidenceEntries(runsWithEv);
      preCheckedEvidence = mergedEv;
      if (requiresCloneSnapshot && docsCollected.length > 0) {
        const retainedFilenames = new Set([
          ...retainedDocNamesFromBody,
          ...mergedEv.map((e) => e.filename).filter(Boolean),
        ]);
        const retainedDocIds = new Set(mergedEv.map((e) => e.document_id).filter(Boolean));
        const seenDocIds = new Set();
        preCheckedDocs = docsCollected.filter((d) => {
          const id = d?.doc_id || d?.document_id;
          if (id && seenDocIds.has(id)) return false;
          const keep = Boolean((id && retainedDocIds.has(id)) || (d?.filename && retainedFilenames.has(d.filename)));
          if (keep && id) seenDocIds.add(id);
          return keep;
        });
      }
      const latestRun = preCheckedRuns[preCheckedRuns.length - 1];
      const allFlags = requiresCloneSnapshot ? [] : Array.from(new Set(preCheckedRuns.flatMap((r) => r.security_flags || [])));
      const hasOcrReq = mergedEv.some((e) =>
        ['EMPTY_FILE', 'INVALID_PDF', 'OCR_REQUIRED', 'PARSE_ERROR'].includes(e.match_status)
      );
      const identityPriority = { MISMATCH: 4, MATCHED: 3, PARTIAL_MATCH: 2, NOT_FOUND_IN_DOC: 1 };
      const bestIdentity = [...preCheckedRuns].sort(
        (a, b) => (identityPriority[b.identity_status] || 0) - (identityPriority[a.identity_status] || 0)
      )[0];
      preCheckedSummary = scoreEvaluationRun({
        rubric: getRubric(latestRun.rubric_version),
        thresholdConfig: getThresholdConfig(latestRun.threshold_config_version),
        criteriaEvidence: mergedEv,
        selfScores: submittedSelfScores,
        identityStatus: bestIdentity.identity_status,
        securityFlags: allFlags,
        hasOcrRequired: hasOcrReq,
      });
    }

    const unverifiedContradictionCount = Object.values(submittedSelfScores).filter(
      (v) => Number.isFinite(Number(v)) && Number(v) > 0
    ).length;

    const rubricByRef = new Map((rubricForSubmit?.criteria || []).map((c) => [c.refId, c]));
    const normalizedBreakdown = Array.isArray(body.questionBreakdown)
      ? body.questionBreakdown.map((item) => {
          if (!item || typeof item !== 'object') return item;
          const isNA = notApplicableRefSet.has(item.refId);
          const criterionDef = rubricByRef.get(item.refId);
          const remarkText = typeof item.vendor_remarks === 'string'
            ? item.vendor_remarks
            : (typeof item.remarks === 'string' ? item.remarks : '');
          const nextStatus =
            item.remark_status ||
            (remarkText.trim().length > 0 ? 'PENDING_REVIEW' : 'NONE');
          return {
            ...item,
            ...(isNA
              ? {
                  score: 0,
                  weightedScore: 0,
                  attachmentName: '',
                  is_not_applicable: true,
                  compliance_status: 'NOT_APPLICABLE',
                }
              : {
                  is_not_applicable: false,
                  compliance_status: 'APPLICABLE',
                  ...(criterionDef ? { effective_max_weight: criterionDef.maxWeight } : {}),
                }),
            remarks: remarkText,
            vendor_remarks: remarkText,
            remark_status: nextStatus,
          };
        })
      : [];

    const hardGatedPayload = {
      ...body,
      ...identity,
      questionBreakdown: normalizedBreakdown,
      ...(notApplicableRefIds.length > 0 ? { not_applicable_ref_ids: notApplicableRefIds } : {}),
      ...(retainedRefIds !== null ? { retained_ref_ids: retainedRefIds } : {}),
      ...(excludedRefIds !== null ? { excluded_ref_ids: excludedRefIds } : {}),
      ...(previousEvaluationId ? { previous_evaluation_id: previousEvaluationId } : {}),
      self_declared_score: selfDeclaredScore,
      overallScore: preCheckedSummary ? Number(preCheckedSummary.verified_overall_score || 0) : 0,
      status: preCheckedSummary
        ? (preCheckedSummary.status || thresholdConfig.labels.DISQUALIFIED)
        : thresholdConfig.labels.DISQUALIFIED,
      evidence_verified: Boolean(preCheckedSummary),
      manual_review_required: preCheckedSummary ? Boolean(preCheckedSummary.manual_review_required) : true,
      contradiction_count: preCheckedSummary
        ? Number(preCheckedSummary.contradiction_count || 0)
        : unverifiedContradictionCount,
    };

    logger.info(`Creating vendor evaluation for: ${identity.vendorName}`, {
      vendorName: identity.vendorName,
      verifiedScore: hardGatedPayload.overallScore,
      selfDeclaredScore,
      hasLinkedRun: Boolean(preCheckedSummary),
      linkedRunCount: preCheckedRuns.length,
    }, 'EVALUATION_CONTROLLER');
    const created = await storeService.createEvaluationDurably(hardGatedPayload);

    // Link ONLY server-persisted run_id(s) belonging to the authenticated vendor.
    // Never blindly trust client-supplied analysisRun/evidenceRun JSON or scores from the browser.
    let linkedRun = null;
    if (candidateRunIds.length > 0 && pool.hasStorage()) {
      try {
        if (requiresCloneSnapshot && preCheckedSummary) {
          const latestSourceRun = preCheckedRuns[preCheckedRuns.length - 1];
          const snapshotRunId = `run_${crypto.randomUUID()}`;
          const snapshotVendorId = identity.vendorId || latestSourceRun.vendor_id || null;
          const snapshotDocs = preCheckedDocs.map((d) => ({
            ...d,
            doc_id: `doc_${crypto.randomUUID()}`,
            run_id: snapshotRunId,
            evaluation_id: created.id,
            vendor_id: snapshotVendorId,
            storage_available: Boolean(d.storage_available && d.storage_key),
          }));
          const origDocToNewDoc = new Map();
          preCheckedDocs.forEach((d, idx) => {
            const oldId = d.doc_id || d.document_id;
            if (oldId) origDocToNewDoc.set(oldId, snapshotDocs[idx].doc_id);
          });
          const snapshotCriteria = preCheckedSummary.criteria_results.map((c) => {
            const mappedDocId = c.document_id ? origDocToNewDoc.get(c.document_id) || c.document_id : null;
            return mappedDocId !== c.document_id ? { ...c, document_id: mappedDocId } : c;
          });
          const snapshotRun = {
            run_id: snapshotRunId,
            evaluation_id: created.id,
            vendor_id: snapshotVendorId,
            rubric_version: latestSourceRun.rubric_version,
            prompt_version: latestSourceRun.prompt_version,
            model_id: latestSourceRun.model_id,
            threshold_config_version: latestSourceRun.threshold_config_version,
            identity_status: preCheckedSummary.identity_status || latestSourceRun.identity_status,
            identity_details: latestSourceRun.identity_details || null,
            verified_overall_score: preCheckedSummary.verified_overall_score,
            indicator_score_found_only: preCheckedSummary.indicator_score_found_only,
            evidence_coverage_pct: preCheckedSummary.evidence_coverage_pct,
            status: preCheckedSummary.status,
            contradiction_count: preCheckedSummary.contradiction_count,
            conflict_count: preCheckedSummary.conflict_count,
            security_flags: preCheckedSummary.security_flags,
            manual_review_required: Boolean(preCheckedSummary.manual_review_required),
            criteria_results: snapshotCriteria,
            extracted_facts: [],
          };
          await evaluationEvidenceQueries.saveEvaluationRunAndDocuments(
            snapshotRun,
            snapshotDocs,
            { evaluationId: created.id, vendorId: snapshotVendorId }
          );
          const availByDocId = new Map(snapshotDocs.map((d) => [d.doc_id, d.storage_available]));
          const hydratedCriteria = snapshotCriteria.map((c) => ({
            ...c,
            storage_available: c.document_id ? Boolean(availByDocId.get(c.document_id)) : false,
          }));
          linkedRun = {
            ...snapshotRun,
            evidence: hydratedCriteria,
            criteria_results: hydratedCriteria,
            uploaded_documents: snapshotDocs,
          };
        } else {
          const linkRes =
            candidateRunIds.length === 1
              ? await evaluationEvidenceQueries.linkRunAndDocumentsToEvaluation({
                  runId: candidateRunIds[0],
                  evaluationId: created.id,
                  vendorId: identity.vendorId || null,
                  submittedSelfScores,
                })
              : await evaluationEvidenceQueries.linkMultipleRunsToEvaluation({
                  runIds: candidateRunIds,
                  evaluationId: created.id,
                  vendorId: identity.vendorId || null,
                  submittedSelfScores,
                  scoreEvaluationRunFn: scoreEvaluationRun,
                  getRubricFn: getRubric,
                  getThresholdConfigFn: getThresholdConfig,
                  consolidatedRunId: `run_${crypto.randomUUID()}`,
                });
          if (linkRes.reason === 'ALREADY_LINKED') {
            return res.status(409).json({
              success: false,
              error: `Analysis run "${linkRes.runId || candidateRunIds[0]}" is already linked to another evaluation.`,
            });
          }
          if (linkRes.reason === 'VENDOR_MISMATCH') {
            logger.warn('Rejected linking analysis run owned by a different vendor', {
              evaluationId: created.id,
              runId: linkRes.runId || candidateRunIds[0],
              vendorId: identity.vendorId,
            }, 'EVALUATION_CONTROLLER');
          } else if (linkRes.linked) {
            linkedRun = linkRes.run;
            if (linkedRun && !Array.isArray(linkedRun.criteria_results) && typeof evaluationEvidenceQueries.getLatestRunForEvaluation === 'function') {
              const hydrated = await evaluationEvidenceQueries.getLatestRunForEvaluation(created.id).catch(() => null);
              if (hydrated) {
                const rubric = getRubric(hydrated.rubric_version);
                const criteriaByRef = new Map((rubric?.criteria || []).map((c) => [c.refId, c]));
                const enrichedCriteria = (hydrated.evidence || []).map((item) => ({
                  ...item,
                  parameter: criteriaByRef.get(item.ref_id)?.parameter || item.parameter,
                  max_weight: item.max_weight ?? criteriaByRef.get(item.ref_id)?.maxWeight,
                }));
                linkedRun = {
                  ...hydrated,
                  criteria_results: enrichedCriteria,
                  evidence: enrichedCriteria,
                };
              }
            }
          }
        }
      } catch (err) {
        logger.warn('Failed to link evaluation evidence run', { evaluationId: created.id, runIds: candidateRunIds, error: err?.message }, 'EVALUATION_CONTROLLER');
      }
    }

    const finalLinkedRun = linkedRun ? attachRubricMetaToRun(linkedRun) : null;
    res.status(201).json({
      success: true,
      data: finalLinkedRun
        ? { ...created, evidenceRun: finalLinkedRun, run_id: finalLinkedRun.run_id, criterionReviews: {} }
        : { ...created, evidenceRun: null, criterionReviews: {} },
    });
  } catch (err) {
    logger.error('Error creating vendor evaluation', err, 'EVALUATION_CONTROLLER');
    next(err);
  }
}

function parseJsonFieldSafe(value, fallback) {
  if (!value) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

const MAX_EVALUATION_ANALYSIS_FILES = Number(process.env.EVALUATION_MAX_ANALYSIS_FILES || 10);
const MAX_EVALUATION_REQUEST_BYTES = Number(process.env.EVALUATION_MAX_REQUEST_BYTES || 40 * 1024 * 1024);
const MAX_SCAN_DEADLINE_MS = 55_000;
const DB_RESERVE_MS = 8_000;
const EVALUATION_SCAN_DEADLINE_MS = Math.min(
  MAX_SCAN_DEADLINE_MS,
  Number(process.env.EVALUATION_SCAN_DEADLINE_MS || MAX_SCAN_DEADLINE_MS)
);

async function analyzeDocuments(req, res, next) {
  const reqStartMs = Date.now();
  const hardDeadlineAt = reqStartMs + EVALUATION_SCAN_DEADLINE_MS;
  let responded = false;
  let hardTimer = setTimeout(() => {
    if (responded || res.headersSent) return;
    responded = true;
    logger.warn('analyze-documents hit hard 55s server deadline; returning 504 timeout JSON', {
      total_ms: Date.now() - reqStartMs,
      deadline_ms: EVALUATION_SCAN_DEADLINE_MS,
    }, 'EVAL_TIMING');
    res.status(504).json({
      success: false,
      code: 'EVALUATION_SCAN_TIMEOUT',
      timed_out: true,
      error: documentParserRegistry.SCAN_LIMIT_MESSAGE,
      scan_duration_ms: Date.now() - reqStartMs,
    });
  }, EVALUATION_SCAN_DEADLINE_MS);
  if (typeof hardTimer.unref === 'function') hardTimer.unref();

  try {
    const contentType = String(req.headers?.['content-type'] || '').toLowerCase();
    let files = [];
    let fields = {};

    const multipartStartMs = Date.now();
    if (contentType.includes('multipart/form-data')) {
      const parsed = await readMultipartRequest(req, MAX_EVALUATION_REQUEST_BYTES);
      files = parsed.files || [];
      fields = parsed.fields || {};
    } else {
      const body = req.body || {};
      fields = body;
      const rawFiles = Array.isArray(body.files) ? body.files : [];
      files = rawFiles.map((f, idx) => ({
        fieldName: 'files',
        filename: f.filename || f.fileName || `document_${idx + 1}`,
        mimeType: f.mimeType || f.mime_type || '',
        buffer: f.content ? Buffer.from(String(f.content).replace(/^data:[^;]+;base64,/, ''), 'base64') : null,
        text: typeof f.text === 'string' ? f.text : undefined,
        sizeBytes: f.sizeBytes ?? f.size ?? (f.content ? Buffer.byteLength(String(f.content), 'base64') : (f.text ? Buffer.byteLength(f.text, 'utf8') : 0)),
        authorityOverride: f.authorityOverride || null,
      }));
    }
    const multipartMs = Date.now() - multipartStartMs;
    if (responded) return;

    if (files.length === 0) {
      return res.status(400).json({ success: false, error: 'At least one document file is required for analysis.' });
    }
    if (files.length > MAX_EVALUATION_ANALYSIS_FILES) {
      return res.status(400).json({
        success: false,
        error: `Too many files (${files.length}). Please scan up to ${MAX_EVALUATION_ANALYSIS_FILES} files per batch (recommended: 3–5 PDFs per batch).`,
      });
    }

    // Validate all uploaded files against repo constants (including magic-byte sniffing for images)
    for (const file of files) {
      const validation = validateUploadFile({
        filename: file.filename,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes ?? (file.buffer ? file.buffer.length : 0),
        buffer: file.buffer,
      });
      if (!validation.valid) {
        return res.status(400).json({
          success: false,
          ...(validation.code ? { code: validation.code } : {}),
          error: validation.error,
        });
      }
      file.mimeType = validation.mimeType;
    }

    // Resolve vendor identity: vendors may ONLY analyze against their own record;
    // ONLY authorized Admin / Category Manager roles may pass vendor_id to analyze for review.
    const callerRole = String(req.user?.role || '').toLowerCase();
    const requestedVendorId = normalizeText(fields.vendor_id || fields.vendorId || req.query?.vendor_id || req.query?.vendorId);
    let vendorRecord = null;
    if (callerRole === 'vendor') {
      vendorRecord = await resolveVendorRecordForUser(req.user);
      const userEmailLower = normalizeLower(req.user?.email);
      const recordEmailLower = normalizeLower(firstText(vendorRecord?.email, vendorRecord?.corporateEmail));
      if (vendorRecord && recordEmailLower && userEmailLower && recordEmailLower !== userEmailLower) {
        return res.status(403).json({
          success: false,
          error: 'Authenticated vendor session does not own the resolved vendor record.',
        });
      }
      if (requestedVendorId && (!vendorRecord || requestedVendorId !== vendorRecord.id)) {
        return res.status(403).json({
          success: false,
          error: 'Vendors may only analyze evaluation documents for their own vendor record.',
        });
      }
    } else if (callerRole === 'admin' || callerRole === 'category_manager') {
      if (requestedVendorId) {
        if (typeof storeService.getVendorByIdWithDBFallback === 'function') {
          vendorRecord = await storeService.getVendorByIdWithDBFallback(requestedVendorId, 'all').catch(() => null);
        } else if (typeof storeService.getVendorById === 'function') {
          vendorRecord = storeService.getVendorById(requestedVendorId, 'all');
        }
      }
    } else {
      return res.status(403).json({
        success: false,
        error: 'Only vendor, admin, or category_manager roles may analyze evaluation documents.',
      });
    }

    const vendorProfile = {
      legal_name: vendorRecord?.name || vendorRecord?.companyName || req.user.orgName || req.user.name || '',
      gstin: vendorRecord?.gstin || vendorRecord?.gst || null,
      pan: vendorRecord?.pan || null,
      email: vendorRecord?.email || (req.user.role === 'vendor' ? req.user.email : null),
    };

    const targetContext = {
      target_contract_value_inr: fields.target_contract_value_inr ?? fields.targetContractValueInr ?? null,
      target_boq_summary: fields.target_boq_summary ?? fields.targetBoqSummary ?? null,
    };

    const selfScores = parseJsonFieldSafe(fields.self_scores || fields.selfScores, {});
    const rubricVersion = normalizeText(fields.rubric_version || fields.rubricVersion) || undefined;
    const validRefIds = new Set(getRubric(rubricVersion).criteria.map((c) => c.refId));
    const rawTargetRefSingle = normalizeText(fields.target_ref_id || fields.targetRefId);
    const targetRefIdSingle = rawTargetRefSingle && validRefIds.has(rawTargetRefSingle) ? rawTargetRefSingle : null;

    // Persist uploaded bytes through existing R2/S3 storage (rfqAttachmentService)
    // and assign durable UUID doc_ids so every evidence citation resolves to a stored file.
    const scanStartMs = Date.now();
    const deadlineAt = hardDeadlineAt;
    let totalStorageMs = 0;
    let totalParseMs = 0;
    const allChunks = [];
    const storedDocs = [];
    const targetRefByDocId = {};
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      let docId = crypto.randomUUID();
      let storageKey = null;
      let storageProvider = 'unavailable';
      let storageAvailable = false;

      if (f.buffer && f.buffer.length > 0) {
        const storageStart = Date.now();
        try {
          const uploadPayload = {
            fileName: f.filename,
            mimeType: f.mimeType,
            content: f.buffer.toString('base64'),
          };
          const stored = await rfqAttachmentService.saveAttachment(
            uploadPayload,
            evaluationEvidenceQueries.EVALUATION_DOCUMENT_STORAGE_CONFIG
          );
          // Release R2 base64 copy immediately before OCR/parse to keep Worker RAM bounded.
          uploadPayload.content = '';
          if (stored?.status === rfqAttachmentService.ATTACHMENT_STATUS.SAVED && stored.attachment?.id) {
            docId = stored.attachment.id;
            storageKey = stored.attachment.id;
            storageProvider = 'r2';
            storageAvailable = true;
          } else {
            logger.warn('Evaluation document bytes were not persisted to object storage; marking unavailable', {
              filename: f.filename,
              status: stored?.status || 'UNKNOWN',
              error: stored?.error || null,
            }, 'EVALUATION_CONTROLLER');
          }
        } catch (storageErr) {
          logger.warn('Evaluation document R2 upload threw; marking unavailable and continuing', {
            filename: f.filename,
            error: storageErr?.message,
          }, 'EVALUATION_CONTROLLER');
        } finally {
          totalStorageMs += Date.now() - storageStart;
        }
      } else {
        logger.warn('Evaluation document had no binary buffer; marking storage unavailable', {
          filename: f.filename,
        }, 'EVALUATION_CONTROLLER');
      }

      const rawDocTargetRef = normalizeText(f.target_ref_id || f.targetRefId);
      const docTargetRef = (rawDocTargetRef && validRefIds.has(rawDocTargetRef) ? rawDocTargetRef : null) || (files.length === 1 ? targetRefIdSingle : null);
      if (docTargetRef) {
        targetRefByDocId[docId] = docTargetRef;
      }

      storedDocs.push({
        doc_id: docId,
        filename: f.filename,
        mime_type: f.mimeType,
        size_bytes: f.sizeBytes ?? (f.buffer ? f.buffer.length : 0),
        storage_key: storageKey,
        storage_provider: storageProvider,
        storage_available: storageAvailable,
        vendor_id: vendorRecord?.id || null,
        uploaded_by: firstText(req.user?.email, req.user?.name, req.user?.id),
      });

      const parseStart = Date.now();
      try {
        if (Date.now() >= deadlineAt) {
          allChunks.push({
            document_id: docId,
            filename: f.filename,
            mime_type: f.mimeType,
            inferred_doc_authority: 'SELF_DECLARED_PROFILE',
            unit_type: 'page',
            unit_ref: '1',
            section_heading: `${f.filename} (${documentParserRegistry.SCAN_LIMIT_MESSAGE})`,
            text: '',
            ocr_used: false,
            extraction_status: 'PARSE_ERROR',
            truncated: true,
            pages_scanned: 0,
            truncation_reason: documentParserRegistry.SCAN_LIMIT_MESSAGE,
          });
        } else {
          const docChunks = await documentParserRegistry.parseDocument(
            {
              document_id: docId,
              filename: f.filename,
              mime_type: f.mimeType,
              buffer: f.buffer,
              text: f.text,
              authorityOverride: f.authorityOverride || null,
            },
            { deadlineAt: Math.max(Date.now(), deadlineAt - DB_RESERVE_MS) }
          );
          allChunks.push(...docChunks);
        }
      } catch (parseErr) {
        logger.warn('Evaluation document parse failed; recording PARSE_ERROR chunk and continuing', {
          filename: f.filename,
          error: parseErr?.message,
        }, 'EVALUATION_CONTROLLER');
        allChunks.push({
          document_id: docId,
          filename: f.filename,
          mime_type: f.mimeType,
          inferred_doc_authority: 'SELF_DECLARED_PROFILE',
          unit_type: 'page',
          unit_ref: '1',
          section_heading: `${f.filename} (Parse Error)`,
          text: '',
          ocr_used: false,
          extraction_status: 'PARSE_ERROR',
        });
      } finally {
        totalParseMs += Date.now() - parseStart;
        // Release raw PDF buffer immediately after upload + extraction to keep Worker RAM bounded.
        f.buffer = null;
      }
    }

    const result = await runEvaluationPipeline({
      chunks: allChunks,
      vendorProfile,
      targetContext,
      selfScores,
      targetRefByDocId: Object.keys(targetRefByDocId).length > 0 ? targetRefByDocId : null,
      restrictToTargetedCriteria: Boolean(files.length === 1 && targetRefIdSingle),
      rubricVersion,
      deadlineAt,
      dbReserveMs: DB_RESERVE_MS,
    });

    // Persist the server-computed run & document metadata in ONE atomic D1 batch round trip
    // so POST /api/evaluations can link by run_id without trusting client JSON.
    const dbWriteStartMs = Date.now();
    if (pool.hasStorage() && !responded) {
      try {
        await evaluationEvidenceQueries.saveEvaluationRunAndDocuments(
          result,
          storedDocs.map((d) => ({ ...d, run_id: result.run_id })),
          { vendorId: vendorRecord?.id || null }
        );
      } catch (err) {
        logger.warn('Failed to persist evaluation analysis run/documents', { runId: result.run_id, error: err?.message }, 'EVALUATION_CONTROLLER');
      }
    }
    const dbWriteMs = Date.now() - dbWriteStartMs;
    const totalMs = Date.now() - reqStartMs;
    logger.info(
      'Evaluation document scan timing summary',
      {
        runId: result.run_id,
        file_count: files.length,
        target_ref_id: targetRefIdSingle,
        multipart_ms: multipartMs,
        storage_ms: totalStorageMs,
        parse_ms: totalParseMs,
        chars_extracted: allChunks.reduce((sum, c) => sum + String(c?.text || '').length, 0),
        pages_scanned: result.pages_scanned ?? allChunks.length,
        ocr_ran: allChunks.some((c) => Boolean(c?.ocr_used)),
        gate2_gate3_ms: result.timing?.gate2_gate3_ms ?? 0,
        llm_ms: result.timing?.llm_ms ?? 0,
        db_write_ms: dbWriteMs,
        total_ms: totalMs,
        timed_out: Boolean(result.timed_out),
      },
      'EVAL_TIMING'
    );

    if (responded || res.headersSent) return;
    responded = true;

    const availByDocId = new Map(
      storedDocs.map((d) => [d.doc_id, Boolean(d.storage_available && d.storage_key && d.storage_provider !== 'unavailable')])
    );
    const enrichedCriteria = (result.criteria_results || []).map((c) => ({
      ...c,
      storage_available: c.document_id ? Boolean(availByDocId.get(c.document_id)) : false,
    }));

    return res.json({
      success: true,
      data: {
        ...result,
        scan_duration_ms: totalMs,
        ...(files.length === 1 && targetRefIdSingle ? { target_ref_id: targetRefIdSingle } : {}),
        criteria_results: enrichedCriteria,
        uploaded_documents: storedDocs.map((d) => {
          const storageAvailable = Boolean(d.storage_available && d.storage_key && d.storage_provider !== 'unavailable');
          return {
            doc_id: d.doc_id,
            document_id: d.doc_id,
            filename: d.filename,
            mime_type: d.mime_type,
            size_bytes: d.size_bytes,
            storage_provider: d.storage_provider,
            storage_available: storageAvailable,
            download_url: storageAvailable ? `/api/evaluations/pending/documents/${d.doc_id}` : null,
          };
        }),
      },
    });
  } catch (err) {
    if (responded || res.headersSent) return;
    responded = true;
    if (err?.statusCode === 413) {
      return res.status(413).json({ success: false, error: err.message });
    }
    logger.error('Error analyzing vendor evaluation documents', err, 'EVALUATION_CONTROLLER');
    return next(err);
  } finally {
    clearTimeout(hardTimer);
  }
}

async function overrideEvidence(req, res, next) {
  try {
    const evaluationId = normalizeText(req.params?.id);
    const refId = normalizeText(req.params?.refId);
    const body = req.body || {};
    const overriddenScore = Number(body.overridden_score ?? body.overriddenScore);
    const overrideReason = normalizeText(body.override_reason ?? body.overrideReason);

    if (!evaluationId || !refId) {
      return res.status(400).json({ success: false, error: 'Evaluation id and criterion refId are required.' });
    }
    if (!Number.isInteger(overriddenScore) || overriddenScore < 0 || overriddenScore > 5) {
      return res.status(400).json({ success: false, error: 'overridden_score must be an integer between 0 and 5.' });
    }
    if (!overrideReason || overrideReason.length < 3) {
      return res.status(400).json({ success: false, error: 'override_reason is required (minimum 3 characters).' });
    }

    const latestRun = await evaluationEvidenceQueries.getLatestRunForEvaluation(evaluationId);
    if (!latestRun) {
      return res.status(404).json({ success: false, error: `No AI evidence run found for evaluation "${evaluationId}".` });
    }

    const rubric = getRubric(latestRun.rubric_version);
    const criterion = rubric.criteria.find((c) => c.refId === refId);
    if (!criterion) {
      return res.status(400).json({ success: false, error: `Unknown criterion refId "${refId}" for rubric "${rubric.version}".` });
    }

    const allowedScores = criterion.allowedOptions.map((o) => o.score);
    if (!allowedScores.includes(overriddenScore)) {
      return res.status(400).json({
        success: false,
        error: `Score ${overriddenScore} is not allowed for ${refId}. Allowed values: ${allowedScores.join(', ')}.`,
      });
    }

    const reviewer = firstText(req.user?.email, req.user?.name, req.user?.id, 'reviewer');
    const overrideRow = await evaluationEvidenceQueries.insertEvidenceOverride({
      runId: latestRun.run_id,
      evaluationId,
      refId,
      overriddenScore,
      overriddenBy: reviewer,
      overrideReason,
    });

    const updatedOverrides = {
      ...(latestRun.overrides || {}),
      [refId]: overrideRow,
    };

    const recalculated = scoreEvaluationRun({
      rubric,
      thresholdConfig: getThresholdConfig(latestRun.threshold_config_version),
      criteriaEvidence: latestRun.evidence || [],
      overridesByRefId: updatedOverrides,
      identityStatus: latestRun.identity_status,
      securityFlags: latestRun.security_flags || [],
    });

    await evaluationEvidenceQueries.updateRunSummaryAfterOverride(latestRun.run_id, recalculated);

    logger.info('Recorded immutable human override on evaluation evidence', {
      evaluationId,
      runId: latestRun.run_id,
      refId,
      overriddenScore,
      overriddenBy: reviewer,
    }, 'EVALUATION_CONTROLLER');

    return res.json({
      success: true,
      data: {
        evaluation_id: evaluationId,
        run_id: latestRun.run_id,
        override: overrideRow,
        verified_overall_score: recalculated.verified_overall_score,
        indicator_score_found_only: recalculated.indicator_score_found_only,
        evidence_coverage_pct: recalculated.evidence_coverage_pct,
        status: recalculated.status,
        manual_review_required: recalculated.manual_review_required,
        criteria_results: recalculated.criteria_results,
      },
    });
  } catch (err) {
    logger.error('Error recording evaluation evidence override', err, 'EVALUATION_CONTROLLER');
    return next(err);
  }
}

const INLINE_SAFE_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

async function downloadEvaluationDocument(req, res, next) {
  try {
    const requestedEvalId = normalizeText(req.params?.id);
    const docId = normalizeText(req.params?.docId);
    if (!docId) {
      return res.status(400).json({ success: false, error: 'Document ID is required.' });
    }

    const doc = await evaluationEvidenceQueries.getEvaluationDocumentById(docId);
    if (!doc) {
      return res.status(404).json({ success: false, error: 'Evaluation document not found.' });
    }

    // Verify evaluation_id matches the requested route id (allow 'pending' only before submission when doc.evaluation_id is null)
    const isPendingPreview = requestedEvalId === 'pending' && !doc.evaluation_id;
    if (!isPendingPreview && doc.evaluation_id !== requestedEvalId) {
      return res.status(404).json({ success: false, error: 'Evaluation document not found for this evaluation.' });
    }

    // Authorization: Admin & Category Manager allowed; Vendors for their own vendor_id;
    // Buyers ONLY for inline view (never download) with active paid subscription + own vendor.
    const role = String(req.user?.role || '').toLowerCase();
    const wantsDownload =
      ['1', 'true', 'yes'].includes(String(req.query?.download || '').trim().toLowerCase()) ||
      String(req.query?.disposition || '').trim().toLowerCase() === 'attachment';

    if (role === 'buyer') {
      if (wantsDownload) {
        return res.status(403).json({
          success: false,
          code: 'DOWNLOAD_FORBIDDEN',
          error: 'Buyers can view evaluation documents only and cannot download them.',
        });
      }
      let buyerContext = {
        buyerAccount: null,
        resolvedOrgId: req.user?.orgId || null,
        buyerScope: [],
        buyerId: req.user?.email || '',
        buyerCompany: 'Buyer',
        scopeSet: new Set(),
        uEmail: String(req.user?.email || '').toLowerCase(),
        orgName: '',
      };
      let buyerEntitlement = { canEvaluate: false };
      try {
        buyerContext = await resolveBuyerEvalContext(req.user);
        buyerEntitlement = await buyerEvaluationPolicy.resolveBuyerEvaluationEntitlement(buyerContext);
      } catch (ctxErr) {
        logger.warn('Failed to resolve buyer entitlement for document view; denying access', { error: ctxErr?.message }, 'EVALUATION_CONTROLLER');
      }
      if (!buyerEntitlement.canEvaluate) {
        return res.status(403).json({
          success: false,
          code: buyerEvaluationPolicy.BUYER_EVALUATION_ERRORS.SUBSCRIPTION_REQUIRED.code,
          error: buyerEvaluationPolicy.BUYER_EVALUATION_ERRORS.SUBSCRIPTION_REQUIRED.error,
          quota: buyerEntitlement,
        });
      }
      const candidateVendor = doc.vendor_id
        ? (storeService.getVendorById(doc.vendor_id, 'all') ||
          (typeof storeService.getVendorByIdWithDBFallback === 'function'
            ? await storeService.getVendorByIdWithDBFallback(doc.vendor_id, 'all', { fresh: true })
            : null) ||
          { id: doc.vendor_id })
        : null;
      if (!candidateVendor || !buyerEvaluationPolicy.assertBuyerOwnsVendor(buyerContext, candidateVendor).ok) {
        return res.status(403).json({
          success: false,
          code: buyerEvaluationPolicy.BUYER_EVALUATION_ERRORS.VENDOR_NOT_OWNED.code,
          error: buyerEvaluationPolicy.BUYER_EVALUATION_ERRORS.VENDOR_NOT_OWNED.error,
        });
      }
    } else if (role !== 'admin' && role !== 'category_manager') {
      if (role !== 'vendor') {
        return res.status(403).json({ success: false, error: 'You are not authorized to access this evaluation document.' });
      }
      const vendorRecord = await resolveVendorRecordForUser(req.user);
      if (!vendorRecord || !doc.vendor_id || vendorRecord.id !== doc.vendor_id) {
        return res.status(403).json({ success: false, error: 'You can only access your own evaluation documents.' });
      }
    }

    if (!doc.storage_key || doc.storage_provider === 'unavailable') {
      return res.status(404).json({ success: false, error: 'No file stored for this evaluation document.' });
    }

    const loaded = await rfqAttachmentService.loadAttachment(
      doc.storage_key,
      evaluationEvidenceQueries.EVALUATION_DOCUMENT_STORAGE_CONFIG
    );
    if (!loaded || !loaded.content) {
      return res.status(404).json({ success: false, error: 'Stored file could not be retrieved from object storage.' });
    }

    const mimeType = String(doc.mime_type || loaded.meta?.mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const allowInline = role === 'buyer' || (!wantsDownload && INLINE_SAFE_MIME_TYPES.has(mimeType));
    const disposition = allowInline ? 'inline' : 'attachment';
    const safeName = String(doc.filename || loaded.meta?.fileName || 'document').replace(/[\r\n"]/g, '_');

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', String(loaded.content.length));
    res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(200).send(loaded.content);
  } catch (err) {
    logger.error('Error downloading evaluation document', err, 'EVALUATION_CONTROLLER');
    return next(err);
  }
}

function roundTwo(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function normalizeRefIdList(raw) {
  if (!Array.isArray(raw)) return null;
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function buildExcludedRefSet(evaluation) {
  const excluded = new Set(normalizeRefIdList(evaluation?.excluded_ref_ids) || []);
  const retainedList = normalizeRefIdList(evaluation?.retained_ref_ids);
  return {
    excluded,
    retained: retainedList !== null ? new Set(retainedList) : null,
  };
}

function clearEvidenceItem(item) {
  return {
    ...item,
    raw_score: null,
    evidence_raw_score: null,
    effective_score: 0,
    weighted_score: 0,
    capped_by_selection: false,
    capped_note: null,
    selected_option: null,
    extracted_value: null,
    match_status: 'NOT_FOUND',
    confidence: 'LOW',
    doc_authority: null,
    document_id: null,
    filename: null,
    unit_type: null,
    unit_ref: null,
    evidence_quote: null,
    quote_verified: false,
    storage_available: false,
    expiry_date: null,
    conflict_notes: null,
    reasoning: '',
    is_contradiction: false,
    override: null,
  };
}

function buildNotApplicableRefSet(evaluation) {
  const naSet = new Set(normalizeRefIdList(evaluation?.not_applicable_ref_ids) || []);
  if (Array.isArray(evaluation?.questionBreakdown)) {
    for (const q of evaluation.questionBreakdown) {
      if (q?.refId && isCriterionNotApplicable(q)) {
        naSet.add(q.refId);
      }
    }
  }
  return naSet;
}

function filterRunByRetainedRefs(run, evalDocs, evaluation) {
  if (!run) return { run: null, docs: evalDocs };
  const { excluded, retained } = buildExcludedRefSet(evaluation);
  const naSet = buildNotApplicableRefSet(evaluation);
  const rawCriteria = run.criteria_results || run.evidence || [];
  if (excluded.size === 0 && retained === null && naSet.size === 0) {
    return { run, docs: evalDocs };
  }
  if (retained !== null && retained.size === 0 && naSet.size === 0) {
    return { run: null, docs: [] };
  }

  const shouldExcludeRef = (refId) => excluded.has(refId) || (retained !== null && !retained.has(refId));

  const filteredCriteria = rawCriteria.map((item) => {
    if (naSet.has(item.ref_id)) {
      return {
        ...clearEvidenceItem(item),
        is_not_applicable: true,
        compliance_status: 'NOT_APPLICABLE',
        match_status: 'NOT_APPLICABLE',
      };
    }
    return shouldExcludeRef(item.ref_id) ? clearEvidenceItem(item) : item;
  });
  const retainedFilenames = new Set(filteredCriteria.map((c) => c.filename).filter(Boolean));
  const retainedDocIds = new Set(filteredCriteria.map((c) => c.document_id).filter(Boolean));
  if (retained !== null && Array.isArray(evaluation?.documents)) {
    for (const d of evaluation.documents) {
      if (d?.name && d.name !== 'Self-Assessment Declaration') retainedFilenames.add(d.name);
    }
  }
  const filteredDocs = evalDocs.filter((d) => {
    if (!d) return false;
    const docId = d.doc_id || d.document_id;
    return Boolean((docId && retainedDocIds.has(docId)) || (d.filename && retainedFilenames.has(d.filename)));
  });

  const rubric = getRubric(run.rubric_version);
  const rubricMeta = computeRubricMeta(rubric, filteredCriteria);
  const totalWeighted = roundTwo(
    filteredCriteria.reduce((acc, c) => acc + (isCriterionNotApplicable(c) ? 0 : Number(c.weighted_score || 0)), 0)
  );
  const verifiedItems = filteredCriteria.filter(
    (c) =>
      !isCriterionNotApplicable(c) &&
      Boolean(c.override || (typeof c.raw_score === 'number' && !evaluationEvidenceQueries.ZERO_SCORE_STATUSES_DB.has(c.match_status)))
  );
  const matchedMaxWeight = verifiedItems.reduce((acc, c) => acc + Number(c.max_weight || 0), 0);
  const foundOnly =
    verifiedItems.length > 0 && matchedMaxWeight > 0
      ? Math.round((totalWeighted / matchedMaxWeight) * 1000) / 10
      : null;
  const coveragePct =
    rubricMeta.applicable_count > 0 ? roundTwo((verifiedItems.length / rubricMeta.applicable_count) * 100) : 0;
  const overallPct =
    rubricMeta.applicable_max_weight > 0
      ? roundTwo((totalWeighted / rubricMeta.applicable_max_weight) * 100)
      : 0;

  return {
    run: {
      ...run,
      verified_overall_score: overallPct,
      verified_earned_points: totalWeighted,
      overall_max_weight: rubricMeta.overall_max_weight,
      applicable_max_weight: rubricMeta.applicable_max_weight,
      applicable_count: rubricMeta.applicable_count,
      indicator_score_found_only: foundOnly,
      evidence_coverage_pct: coveragePct,
      criteria_results: filteredCriteria,
      evidence: filteredCriteria,
      uploaded_documents: filteredDocs,
    },
    docs: filteredDocs,
  };
}

function applyCriterionReviewOverridesToRun(run, reviewsMap, rubric) {
  const criteriaList = run.criteria_results || run.evidence || [];
  const criteriaByRef = new Map((rubric?.criteria || []).map((c) => [c.refId, c]));
  let hasAnyReviewOverride = false;

  const nextCriteria = criteriaList.map((item) => {
    const rev = reviewsMap[item.ref_id];
    const hasManualRaw =
      rev &&
      rev.manual_override_raw_score !== null &&
      rev.manual_override_raw_score !== undefined &&
      Number.isFinite(Number(rev.manual_override_raw_score));
    if (!hasManualRaw) return item;
    hasAnyReviewOverride = true;
    const rawOverride = Number(rev.manual_override_raw_score);
    const criterion = criteriaByRef.get(item.ref_id);
    const maxWeight = criterion ? Number(criterion.maxWeight) : Number(item.max_weight || 0);
    const rawMax = criterion ? getCriterionRawMax(criterion) : item.raw_max;
    const weightedOverride =
      rev.manual_override_weighted_score !== null &&
      rev.manual_override_weighted_score !== undefined &&
      Number.isFinite(Number(rev.manual_override_weighted_score))
        ? roundTwo(Number(rev.manual_override_weighted_score))
        : (maxWeight > 0 ? computeWeightedScore(rawOverride, maxWeight, rawMax) : Number(item.weighted_score || 0));
    return {
      ...item,
      is_not_applicable: false,
      compliance_status: 'APPLICABLE',
      match_status: item.match_status === 'NOT_APPLICABLE' ? 'VERIFIED_MATCH' : item.match_status,
      effective_score: rawOverride,
      weighted_score: weightedOverride,
      capped_by_selection: false,
      capped_note: null,
      override: {
        run_id: run.run_id,
        evaluation_id: rev.evaluation_id,
        ref_id: item.ref_id,
        overridden_score: rawOverride,
        overridden_by: rev.reviewed_by_name || rev.reviewed_by_role || 'reviewer',
        override_reason: rev.reviewer_note || 'Approved by reviewer',
        overridden_at: rev.reviewed_at || null,
      },
    };
  });

  if (!hasAnyReviewOverride) return run;

  const resolvedRubric = rubric || getRubric(run.rubric_version);
  const rubricMeta = computeRubricMeta(resolvedRubric, nextCriteria);
  const totalWeighted = roundTwo(
    nextCriteria.reduce((acc, c) => acc + (isCriterionNotApplicable(c) ? 0 : Number(c.weighted_score || 0)), 0)
  );
  const verifiedItems = nextCriteria.filter(
    (c) =>
      !isCriterionNotApplicable(c) &&
      Boolean(c.override || (typeof c.raw_score === 'number' && !evaluationEvidenceQueries.ZERO_SCORE_STATUSES_DB.has(c.match_status)))
  );
  const verifiedMaxWeight = verifiedItems.reduce((acc, c) => acc + Number(c.max_weight || 0), 0);
  const foundOnly =
    verifiedItems.length > 0 && verifiedMaxWeight > 0
      ? Math.round((totalWeighted / verifiedMaxWeight) * 1000) / 10
      : null;
  const coveragePct =
    rubricMeta.applicable_count > 0 ? roundTwo((verifiedItems.length / rubricMeta.applicable_count) * 100) : 0;
  const overallPct =
    rubricMeta.applicable_max_weight > 0
      ? roundTwo((totalWeighted / rubricMeta.applicable_max_weight) * 100)
      : 0;

  return {
    ...run,
    verified_overall_score: overallPct,
    verified_earned_points: totalWeighted,
    applicable_max_weight: rubricMeta.applicable_max_weight,
    applicable_count: rubricMeta.applicable_count,
    indicator_score_found_only: foundOnly,
    evidence_coverage_pct: coveragePct,
    criteria_results: nextCriteria,
    evidence: nextCriteria,
  };
}

function isEvaluationAwaitingReview(evaluation, reviewsMap = {}) {
  if (!evaluation || typeof evaluation.overallScore !== 'number') return false;
  const breakdown = Array.isArray(evaluation.questionBreakdown) ? evaluation.questionBreakdown : [];
  if (breakdown.length === 0) return true;
  return breakdown.some((item) => {
    if (!item || typeof item !== 'object' || !item.refId) return false;
    const rev = reviewsMap[item.refId];
    const status = String(rev?.remark_status || item.remark_status || '').toUpperCase();
    return status !== 'APPROVED' && status !== 'REJECTED';
  });
}

function syncAttachmentStatusFromReviews(evaluation, reviewsMap = {}) {
  if (!evaluation || typeof evaluation !== 'object') return evaluation;
  const rawBreakdown = Array.isArray(evaluation.questionBreakdown) ? evaluation.questionBreakdown : [];
  const docStatusByFilename = new Map();
  const docStatusByCriteria = new Map();

  const nextBreakdown = rawBreakdown.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const rev = item.refId ? reviewsMap[item.refId] : null;
    const remarkStatus = String(rev?.remark_status || item.remark_status || '').toUpperCase();
    const hasAttachment = Boolean(
      typeof item.attachmentName === 'string' &&
        item.attachmentName.trim() &&
        !isCriterionNotApplicable(item)
    );
    let attachmentVerified = Boolean(item.attachmentVerified);
    let attachmentStatus = item.attachmentStatus || (attachmentVerified ? 'Verified' : 'Pending Review');
    if (hasAttachment) {
      if (remarkStatus === 'APPROVED') {
        attachmentVerified = true;
        attachmentStatus = 'Verified';
      } else if (remarkStatus === 'REJECTED') {
        attachmentVerified = false;
        attachmentStatus = 'Rejected';
      } else {
        attachmentVerified = false;
        attachmentStatus = 'Pending Review';
      }
      docStatusByFilename.set(item.attachmentName.trim().toLowerCase(), {
        verified: attachmentVerified,
        status: attachmentStatus,
      });
      if (typeof item.criteria === 'string' && item.criteria.trim()) {
        docStatusByCriteria.set(item.criteria.trim().toLowerCase(), {
          verified: attachmentVerified,
          status: attachmentStatus,
        });
      }
    }
    return {
      ...item,
      attachmentVerified,
      attachmentStatus,
    };
  });

  // Update only EXISTING document rows — never create phantom entries for N/A or unattached rows.
  const nextDocuments = Array.isArray(evaluation.documents)
    ? evaluation.documents.map((doc) => {
        if (!doc || typeof doc !== 'object') return doc;
        const nameKey = typeof doc.name === 'string' ? doc.name.trim().toLowerCase() : '';
        const typeKey = typeof doc.type === 'string' ? doc.type.trim().toLowerCase() : '';
        const match = (nameKey && docStatusByFilename.get(nameKey)) || (typeKey && docStatusByCriteria.get(typeKey)) || null;
        if (!match) return doc;
        return {
          ...doc,
          verified: match.verified,
          status: match.status,
        };
      })
    : [];

  return {
    ...evaluation,
    questionBreakdown: nextBreakdown,
    documents: nextDocuments,
  };
}

function mergeCriterionReviewsIntoEvaluation(evaluation, reviewsMap = {}, evalDocs = []) {
  if (!evaluation || typeof evaluation !== 'object') return evaluation;
  const docsByFilename = new Map();
  for (const doc of evalDocs || []) {
    if (doc?.filename && !docsByFilename.has(doc.filename)) {
      docsByFilename.set(doc.filename, doc);
    }
  }
  const breakdown = Array.isArray(evaluation.questionBreakdown)
    ? evaluation.questionBreakdown.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const review = item.refId ? reviewsMap[item.refId] : null;
        const storedDoc = item.attachmentName ? docsByFilename.get(item.attachmentName) : null;
        const vendorRemarks =
          review && review.vendor_remarks !== undefined && review.vendor_remarks !== null
            ? review.vendor_remarks
            : (typeof item.vendor_remarks === 'string' ? item.vendor_remarks : (item.remarks || ''));
        return {
          ...item,
          vendor_remarks: vendorRemarks,
          remark_status: review?.remark_status || item.remark_status || (vendorRemarks.trim() ? 'PENDING_REVIEW' : 'NONE'),
          reviewer_note: review ? review.reviewer_note : (item.reviewer_note ?? null),
          original_ai_raw_score: review ? review.original_ai_raw_score : (item.original_ai_raw_score ?? null),
          original_ai_weighted_score: review ? review.original_ai_weighted_score : (item.original_ai_weighted_score ?? null),
          manual_override_raw_score: review ? review.manual_override_raw_score : (item.manual_override_raw_score ?? null),
          manual_override_weighted_score: review ? review.manual_override_weighted_score : (item.manual_override_weighted_score ?? null),
          reviewed_by_user_id: review ? review.reviewed_by_user_id : (item.reviewed_by_user_id ?? null),
          reviewed_by_role: review ? review.reviewed_by_role : (item.reviewed_by_role ?? null),
          reviewed_by_name: review ? review.reviewed_by_name : (item.reviewed_by_name ?? null),
          reviewed_at: review ? review.reviewed_at : (item.reviewed_at ?? null),
          ...(storedDoc
            ? {
                document_id: item.document_id || storedDoc.doc_id,
                storage_available: Boolean(storedDoc.storage_available),
              }
            : {}),
        };
      })
    : [];
  return syncAttachmentStatusFromReviews(
    {
      ...evaluation,
      questionBreakdown: breakdown,
      criterionReviews: reviewsMap,
    },
    reviewsMap
  );
}

function attachRubricMetaToRun(run, rubric) {
  if (!run) return run;
  const resolvedRubric = rubric || getRubric(run.rubric_version);
  const criteriaList = run.criteria_results || run.evidence || [];
  const meta = computeRubricMeta(resolvedRubric, criteriaList);
  const modulesById = new Map(meta.modules.map((m) => [m.id, m]));
  const criteriaByRef = new Map((resolvedRubric?.criteria || []).map((c) => [c.refId, c]));
  const enrichedCriteria = criteriaList.map((item) => {
    const criterion = criteriaByRef.get(item.ref_id);
    const modMeta = modulesById.get(item.module || criterion?.module);
    return {
      ...item,
      max_weight: item.max_weight ?? (criterion ? criterion.maxWeight : undefined),
      raw_max: item.raw_max ?? (criterion ? getCriterionRawMax(criterion) : undefined),
      module_max_weight: modMeta ? modMeta.module_max_weight : item.module_max_weight,
    };
  });
  return {
    ...run,
    overall_max_weight: meta.overall_max_weight,
    applicable_max_weight: meta.applicable_max_weight,
    applicable_count: meta.applicable_count,
    total_count: meta.total_count,
    rubric_meta: meta,
    criteria_results: enrichedCriteria,
    evidence: enrichedCriteria,
  };
}

function resolveVerifiedAiCriterionScore(evidenceItem, overrideItem, maxWeight, rawMaxOverride) {
  if (overrideItem && Number.isFinite(Number(overrideItem.overridden_score))) {
    const raw = Number(overrideItem.overridden_score);
    return {
      raw_score: raw,
      weighted_score: computeWeightedScore(raw, maxWeight, rawMaxOverride),
    };
  }
  if (
    evidenceItem &&
    evidenceItem.raw_score !== null &&
    evidenceItem.raw_score !== undefined &&
    Number.isFinite(Number(evidenceItem.raw_score)) &&
    !evaluationEvidenceQueries.ZERO_SCORE_STATUSES_DB.has(evidenceItem.match_status)
  ) {
    const rawAi = Number(evidenceItem.raw_score);
    const hasSelf =
      evidenceItem.self_claimed_score !== null &&
      evidenceItem.self_claimed_score !== undefined &&
      Number.isFinite(Number(evidenceItem.self_claimed_score));
    const effectiveRaw = hasSelf ? Math.max(0, Math.min(rawAi, Number(evidenceItem.self_claimed_score))) : rawAi;
    return {
      raw_score: effectiveRaw,
      weighted_score: computeWeightedScore(effectiveRaw, maxWeight, rawMaxOverride),
    };
  }
  return null;
}

async function reviewCriterionRemark(req, res, next) {
  try {
    const role = String(req.user?.role || '').toLowerCase();
    if (role !== 'admin' && role !== 'category_manager') {
      logger.warn('Rejected criterion remark review from unauthorized role', { role }, 'EVALUATION_CONTROLLER');
      return res.status(403).json({
        success: false,
        error: 'Only admin or category_manager roles can approve, reject, or override evaluation criteria.',
      });
    }

    const evaluationId = normalizeText(req.params?.id);
    const refId = normalizeText(req.params?.refId);
    if (!evaluationId || !refId) {
      return res.status(400).json({ success: false, error: 'Evaluation ID and criterion refId are required.' });
    }

    const validation = validatePayload(VALIDATION_SCHEMAS.evaluationCriterionReview, req.body || {});
    if (!validation.isValid) {
      const firstErr = Object.values(validation.errors)[0] || 'Invalid criterion review payload.';
      return res.status(400).json({
        success: false,
        error: firstErr,
        errors: validation.errors,
      });
    }

    const action = validation.sanitizedData.action;
    const rawScoreInput = req.body?.new_raw_score;
    const hasNewScore = rawScoreInput !== undefined && rawScoreInput !== null && rawScoreInput !== '';
    if (action === 'UPDATE_SCORE' && !hasNewScore) {
      return res.status(400).json({
        success: false,
        error: 'new_raw_score is required when action is UPDATE_SCORE.',
      });
    }
    const parsedNewScore = hasNewScore ? Number(rawScoreInput) : null;
    if (hasNewScore && (!Number.isFinite(parsedNewScore) || parsedNewScore < 0 || parsedNewScore > 5)) {
      return res.status(400).json({
        success: false,
        error: 'new_raw_score must be a finite number between 0 and 5.',
      });
    }
    const reviewerNote = typeof validation.sanitizedData.reviewer_note === 'string'
      ? validation.sanitizedData.reviewer_note.trim()
      : '';
    if (action === 'REJECT' && reviewerNote.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'reviewer_note is required when rejecting a remark.',
      });
    }

    const hasStorage = pool.hasStorage();
    let evaluation = null;
    if (hasStorage && typeof evaluationEvidenceQueries.getEvaluationById === 'function') {
      evaluation = await evaluationEvidenceQueries.getEvaluationById(evaluationId);
    }
    if (!evaluation && Array.isArray(storeService.evaluations)) {
      evaluation = storeService.evaluations.find((e) => e && e.id === evaluationId) || null;
    }
    if (!evaluation) {
      return res.status(404).json({
        success: false,
        error: `Evaluation "${evaluationId}" not found.`,
      });
    }

    const latestRun = hasStorage
      ? await evaluationEvidenceQueries.getLatestRunForEvaluation(evaluationId).catch(() => null)
      : (evaluation.evidenceRun || evaluation.analysisRun || null);
    const rubric = getRubric(latestRun?.rubric_version || evaluation.rubricVersion || undefined);
    const criterion = rubric.criteria.find((c) => c.refId === refId);
    if (!criterion) {
      return res.status(400).json({
        success: false,
        error: `Unknown criterion refId "${refId}" for rubric "${rubric.version}".`,
      });
    }

    const existingReviews = hasStorage && typeof evaluationEvidenceQueries.getCriterionReviewsForEvaluation === 'function'
      ? await evaluationEvidenceQueries.getCriterionReviewsForEvaluation(evaluationId).catch(() => ({}))
      : (evaluation.criterionReviews || {});
    const existingReview = existingReviews[refId] || null;
    const evidenceList = latestRun?.evidence || latestRun?.criteria_results || [];
    const evidenceByRef = new Map(evidenceList.map((e) => [e.ref_id, e]));
    const overridesByRef = latestRun?.overrides || {};
    const targetEvidence = evidenceByRef.get(refId) || null;
    const targetOverride = overridesByRef[refId] || null;

    const breakdownList = Array.isArray(evaluation.questionBreakdown) ? evaluation.questionBreakdown : [];
    const existingBreakdownItem = breakdownList.find((q) => q && q.refId === refId) || null;
    const vendorRemarks =
      existingReview?.vendor_remarks !== undefined && existingReview?.vendor_remarks !== null
        ? existingReview.vendor_remarks
        : (typeof existingBreakdownItem?.vendor_remarks === 'string'
            ? existingBreakdownItem.vendor_remarks
            : (existingBreakdownItem?.remarks || ''));

    const criterionRawMax = getCriterionRawMax(criterion);
    const verifiedAiTarget = resolveVerifiedAiCriterionScore(targetEvidence, targetOverride, criterion.maxWeight, criterionRawMax);
    const originalAiRawScore =
      existingReview?.original_ai_raw_score ??
      (verifiedAiTarget ? verifiedAiTarget.raw_score : null);
    const originalAiWeightedScore =
      existingReview?.original_ai_weighted_score ??
      (verifiedAiTarget ? verifiedAiTarget.weighted_score : null);

    let nextRemarkStatus = 'APPROVED';
    let manualOverrideRawScore = existingReview?.manual_override_raw_score ?? null;
    let manualOverrideWeightedScore = existingReview?.manual_override_weighted_score ?? null;
    const previousRawScore =
      existingReview?.manual_override_raw_score ??
      (verifiedAiTarget ? verifiedAiTarget.raw_score : null);

    if (action === 'REJECT') {
      nextRemarkStatus = 'REJECTED';
      if (hasNewScore) {
        manualOverrideRawScore = parsedNewScore;
        manualOverrideWeightedScore = computeWeightedScore(parsedNewScore, criterion);
      } else {
        manualOverrideRawScore = null;
        manualOverrideWeightedScore = null;
      }
    } else if (action === 'APPROVE') {
      nextRemarkStatus = 'APPROVED';
      if (hasNewScore) {
        manualOverrideRawScore = parsedNewScore;
        manualOverrideWeightedScore = computeWeightedScore(parsedNewScore, criterion);
      }
    } else if (action === 'UPDATE_SCORE') {
      nextRemarkStatus = 'APPROVED';
      manualOverrideRawScore = parsedNewScore;
      manualOverrideWeightedScore = computeWeightedScore(parsedNewScore, criterion);
    }

    const reviewedAt = new Date().toISOString();
    const reviewerUserId = firstText(req.user?.id, req.user?.userId, req.user?.uuid, req.user?.email, 'reviewer');
    const reviewerName = firstText(req.user?.name, req.user?.fullName, req.user?.email, 'Reviewer');

    const savedReview = {
      evaluation_id: evaluationId,
      ref_id: refId,
      vendor_remarks: vendorRemarks,
      remark_status: nextRemarkStatus,
      reviewer_note: reviewerNote || null,
      original_ai_raw_score: originalAiRawScore,
      original_ai_weighted_score: originalAiWeightedScore,
      manual_override_raw_score: manualOverrideRawScore,
      manual_override_weighted_score: manualOverrideWeightedScore,
      reviewed_by_user_id: reviewerUserId,
      reviewed_by_role: role,
      reviewed_by_name: reviewerName,
      reviewed_at: reviewedAt,
    };

    const nextReviewsMap = {
      ...existingReviews,
      [refId]: savedReview,
    };

    // Recalculate pillar subtotals & overallScore with fixed per-question weights & N/A denominator reduction strictly from:
    //   1. Explicit manual_override_raw_score (re-adds N/A rows back into module/overall applicable max!)
    //   2. Server-verified AI evidence raw_score (when backed by evidenceRun and not N/A)
    //   3. 0 otherwise — SAFEGUARD: never sum unverified legacy dropdown claims!
    const evalNaSet = buildNotApplicableRefSet(evaluation);
    const nextModuleScores = { ...(evaluation.moduleScores || {}) };
    const effectiveByRef = new Map();
    let totalWeighted = 0;
    let totalApplicableMax = 0;

    for (const pillar of rubric.pillars) {
      const pillarCriteria = rubric.criteria.filter((c) => c.module === pillar.id);
      let pillarWeighted = 0;
      let pillarRawSum = 0;
      let pillarMaxWeight = 0;
      let pillarApplicableMaxWeight = 0;
      let pillarApplicableCount = 0;
      for (const c of pillarCriteria) {
        const rev = nextReviewsMap[c.refId];
        const hasManualOv = Boolean(
          rev &&
            rev.manual_override_raw_score !== null &&
            rev.manual_override_raw_score !== undefined &&
            Number.isFinite(Number(rev.manual_override_raw_score))
        );
        const isNA = !hasManualOv && (evalNaSet.has(c.refId) || isCriterionNotApplicable(evidenceByRef.get(c.refId)));
        pillarMaxWeight += Number(c.maxWeight ?? 0);
        let effRaw = 0;
        let effWeighted = 0;
        if (!isNA) {
          pillarApplicableMaxWeight += Number(c.maxWeight ?? 0);
          pillarApplicableCount += 1;
          if (hasManualOv) {
            effRaw = Number(rev.manual_override_raw_score);
            effWeighted = computeWeightedScore(effRaw, c);
          } else {
            const verifiedAi = resolveVerifiedAiCriterionScore(evidenceByRef.get(c.refId), overridesByRef[c.refId], c.maxWeight, getCriterionRawMax(c));
            if (verifiedAi) {
              effRaw = verifiedAi.raw_score;
              effWeighted = verifiedAi.weighted_score;
            }
          }
        }
        effectiveByRef.set(c.refId, {
          raw_score: effRaw,
          weighted_score: effWeighted,
          is_not_applicable: isNA,
        });
        if (!isNA) {
          pillarRawSum += effRaw;
          pillarWeighted += effWeighted;
        }
      }
      const roundedPillarWeighted = roundTwo(pillarWeighted);
      const roundedPillarMax = roundTwo(pillarMaxWeight);
      const roundedPillarApplicableMax = roundTwo(pillarApplicableMaxWeight);
      totalWeighted += roundedPillarWeighted;
      totalApplicableMax += roundedPillarApplicableMax;
      nextModuleScores[pillar.key] = {
        ...(nextModuleScores[pillar.key] || {}),
        score: pillarApplicableCount > 0 ? Math.round((pillarRawSum / pillarApplicableCount) * 10) / 10 : 0,
        maxScore: pillarCriteria.length > 0 ? getCriterionRawMax(pillarCriteria[0]) : 5,
        weight: roundedPillarApplicableMax,
        moduleMaxWeight: roundedPillarMax,
        applicableMaxWeight: roundedPillarApplicableMax,
        weightedScore: roundedPillarWeighted,
      };
    }

    const previousOverallScore = Number(evaluation.overallScore ?? 0);
    const newOverallScore =
      totalApplicableMax > 0
        ? roundTwo(Math.max(0, Math.min(100, (totalWeighted / totalApplicableMax) * 100)))
        : 0;
    const thresholdConfig = getThresholdConfig(latestRun?.threshold_config_version || undefined);
    const { status: nextStatus, systemAction: nextSystemAction } = resolveQualificationStatus(newOverallScore, thresholdConfig);
    const originalOverallScore =
      evaluation.original_overall_score !== undefined && evaluation.original_overall_score !== null
        ? Number(evaluation.original_overall_score)
        : (newOverallScore !== previousOverallScore ? previousOverallScore : null);

    let updatedBreakdownItem = null;
    const nextBreakdown = breakdownList.map((item) => {
      if (!item || item.refId !== refId) return item;
      const eff = effectiveByRef.get(refId);
      const shouldUpdateDisplayedScore = manualOverrideRawScore !== null && manualOverrideRawScore !== undefined;
      updatedBreakdownItem = {
        ...item,
        vendor_remarks: vendorRemarks,
        remark_status: nextRemarkStatus,
        reviewer_note: reviewerNote || null,
        original_ai_raw_score: originalAiRawScore,
        original_ai_weighted_score: originalAiWeightedScore,
        manual_override_raw_score: manualOverrideRawScore,
        manual_override_weighted_score: manualOverrideWeightedScore,
        reviewed_by_user_id: reviewerUserId,
        reviewed_by_role: role,
        reviewed_by_name: reviewerName,
        reviewed_at: reviewedAt,
        ...(shouldUpdateDisplayedScore && eff
          ? {
              score: eff.raw_score,
              weightedScore: eff.weighted_score,
              is_not_applicable: eff.is_not_applicable,
              compliance_status: eff.is_not_applicable ? 'NOT_APPLICABLE' : 'APPLICABLE',
            }
          : action === 'REJECT' && !hasNewScore && eff
          ? {
              score: eff.raw_score,
              weightedScore: eff.weighted_score,
              is_not_applicable: eff.is_not_applicable,
              compliance_status: eff.is_not_applicable ? 'NOT_APPLICABLE' : 'APPLICABLE',
            }
          : {}),
      };
      return updatedBreakdownItem;
    });

    const updatedEvaluation = syncAttachmentStatusFromReviews(
      {
        ...evaluation,
        overallScore: newOverallScore,
        ...(originalOverallScore !== null ? { original_overall_score: originalOverallScore } : {}),
        status: nextStatus,
        systemAction: nextSystemAction,
        moduleScores: nextModuleScores,
        questionBreakdown: nextBreakdown,
        criterionReviews: nextReviewsMap,
      },
      nextReviewsMap
    );
    updatedBreakdownItem = updatedEvaluation.questionBreakdown.find((q) => q && q.refId === refId) || updatedBreakdownItem;

    if (hasStorage) {
      await evaluationEvidenceQueries.upsertCriterionReviewAndAudit({
        review: savedReview,
        audit: {
          evaluation_id: evaluationId,
          ref_id: refId,
          action,
          previous_raw_score: previousRawScore,
          new_raw_score: manualOverrideRawScore,
          previous_overall_score: previousOverallScore,
          new_overall_score: newOverallScore,
          vendor_remarks: vendorRemarks,
          reviewer_note: reviewerNote || null,
          reviewed_by_user_id: reviewerUserId,
          reviewed_by_role: role,
          reviewed_by_name: reviewerName,
        },
      });
      await domainQueries.upsertEvaluationInDB(updatedEvaluation);
    }

    if (Array.isArray(storeService.evaluations)) {
      storeService.evaluations = [
        updatedEvaluation,
        ...storeService.evaluations.filter((e) => e && e.id !== updatedEvaluation.id),
      ];
    }

    // Keep vendor directory summary score in sync after reviewer override
    try {
      const targetVendor =
        (updatedEvaluation.vendorId && typeof storeService.getVendorById === 'function'
          ? storeService.getVendorById(updatedEvaluation.vendorId, 'all')
          : null) ||
        (hasStorage && updatedEvaluation.email && typeof domainQueries.getVendorByEmailFromDB === 'function'
          ? await domainQueries.getVendorByEmailFromDB(updatedEvaluation.email).catch(() => null)
          : null);
      if (targetVendor) {
        const syncedVendor = {
          ...targetVendor,
          evaluationScore: newOverallScore,
          evaluationStatus: nextStatus,
        };
        if (hasStorage && typeof domainQueries.upsertVendorInDB === 'function') {
          await domainQueries.upsertVendorInDB(syncedVendor);
        }
        if (Array.isArray(storeService.vendors)) {
          const idx = storeService.vendors.findIndex((v) => v && v.id === syncedVendor.id);
          if (idx >= 0) storeService.vendors[idx] = syncedVendor;
        }
        if (typeof storeService.releaseMode3VendorInvitesIfEligible === 'function') {
          await storeService.releaseMode3VendorInvitesIfEligible(syncedVendor.id, { trigger: 'admin_cm_override' });
        }
      }
    } catch (syncErr) {
      logger.warn('Failed to sync reviewed evaluation score to vendor record', {
        evaluationId,
        vendorId: updatedEvaluation.vendorId,
        error: syncErr?.message,
      }, 'EVALUATION_CONTROLLER');
    }

    if (typeof storeService.addAuditLog === 'function') {
      storeService.addAuditLog({
        userEmail: firstText(req.user?.email, reviewerName),
        action: `Criterion review ${action} on ${evaluationId}/${refId} by ${role} (${reviewerName}): score ${previousRawScore ?? 'N/A'} -> ${manualOverrideRawScore ?? 'unchanged'}, overall ${previousOverallScore}% -> ${newOverallScore}%`,
      });
    }

    logger.info('Saved criterion remark review decision', {
      evaluationId,
      refId,
      action,
      role,
      previousOverallScore,
      newOverallScore,
      manualOverrideRawScore,
    }, 'EVALUATION_CONTROLLER');

    return res.json({
      success: true,
      data: {
        evaluation_id: evaluationId,
        ref_id: refId,
        overallScore: newOverallScore,
        original_overall_score: originalOverallScore,
        status: nextStatus,
        systemAction: nextSystemAction,
        moduleScores: nextModuleScores,
        criterionReview: savedReview,
        questionItem: updatedBreakdownItem,
        questionBreakdown: updatedEvaluation.questionBreakdown,
        documents: updatedEvaluation.documents,
        criterionReviews: nextReviewsMap,
      },
    });
  } catch (err) {
    logger.error('Error reviewing evaluation criterion remark', err, 'EVALUATION_CONTROLLER');
    return next(err);
  }
}

async function getBuyerEvaluationQuota(req, res, next) {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, error: 'Authentication required.' });
    }
    if (req.user.role === 'buyer') {
      const buyerContext = await resolveBuyerEvalContext(req.user);
      const entitlement = await buyerEvaluationPolicy.resolveBuyerEvaluationEntitlement(buyerContext);
      return res.json({ success: true, data: entitlement });
    }
    return res.json({
      success: true,
      data: {
        effectiveMode: 'mode_3',
        subscriptionActive: true,
        monthlyLimit: null,
        used: 0,
        remaining: null,
        canEvaluate: true,
        bypass: true,
      },
    });
  } catch (err) {
    logger.error('Error resolving buyer evaluation quota', err, 'EVALUATION_CONTROLLER');
    return next(err);
  }
}

async function getPendingEvaluationReviewCount(req, res, next) {
  try {
    const role = String(req.user?.role || '').toLowerCase();
    if (role !== 'admin' && role !== 'category_manager') {
      return res.status(403).json({ success: false, error: 'Forbidden.' });
    }
    const hasStorage = pool.hasStorage();
    const rawEvals = hasStorage
      ? await domainQueries.getEvaluationsFromDB(500).catch(() => [])
      : (storeService.getEvaluations(500) || []);
    const sortedEvals = [...(Array.isArray(rawEvals) ? rawEvals : [])]
      .filter((e) => e && typeof e.overallScore === 'number')
      .sort(compareEvaluationsNewestFirst);

    // Deduplicate to each vendor's latest submitted evaluation
    const latestByVendor = [];
    const seenKeys = new Set();
    for (const ev of sortedEvals) {
      const key = normalizeLower(ev.vendorId) || normalizeLower(ev.email) || normalizeLower(ev.vendorName) || ev.id;
      if (key && seenKeys.has(key)) continue;
      if (key) seenKeys.add(key);
      latestByVendor.push(ev);
    }

    const evalIds = latestByVendor.map((e) => e.id).filter(Boolean);
    let reviewsByEvalId = new Map();
    if (hasStorage && evalIds.length > 0 && typeof evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds === 'function') {
      reviewsByEvalId = await evaluationEvidenceQueries.getCriterionReviewsByEvaluationIds(evalIds).catch(() => new Map());
    }

    const pendingReviewEvals = latestByVendor.filter((ev) =>
      isEvaluationAwaitingReview(ev, reviewsByEvalId.get(ev.id) || ev.criterionReviews || {})
    );

    const latestPendingSubmissionMs = pendingReviewEvals.reduce(
      (max, ev) => Math.max(max, resolveEvaluationSubmissionMs(ev)),
      0
    );

    // Filter out pending-verification submissions this specific CM/Admin user has already seen.
    let seenCursor = { lastSeenMs: 0, seenIds: new Set(), rawLastSeenAt: null };
    const userKey = String(req.user?.email || req.user?.sub || '').trim().toLowerCase();
    if (hasStorage && userKey && typeof userPreferencesQueries.getPreferencesForUser === 'function') {
      try {
        const prefs = await userPreferencesQueries.getPreferencesForUser(userKey);
        seenCursor = parseEvalReviewSeenCursor(prefs?.[USER_PREFERENCE_CONFIG.KEYS.EVAL_REVIEW_LAST_SEEN_AT]);
      } catch (prefErr) {
        logger.warn('Could not load evaluation seen cursor preference', { error: prefErr?.message }, 'EVALUATION_CONTROLLER');
      }
    }

    const hasSeenCursor = seenCursor.lastSeenMs > 0 || seenCursor.seenIds.size > 0;
    const unseenPendingEvals = !hasSeenCursor
      ? pendingReviewEvals
      : pendingReviewEvals.filter((ev) => {
          const subMs = resolveEvaluationSubmissionMs(ev);
          // Check newer submission timestamp FIRST so a resubmission reusing an existing
          // eval-<epochMs> ID with an updated submissionDate is never suppressed by seenIds.
          if (seenCursor.lastSeenMs > 0 && subMs > seenCursor.lastSeenMs) {
            return true;
          }
          const evId = ev && ev.id ? String(ev.id).trim() : '';
          if (evId && seenCursor.seenIds.has(evId)) return false;
          if (seenCursor.lastSeenMs > 0) {
            return false;
          }
          return true;
        });

    return res.json({
      success: true,
      data: {
        pendingReviewCount: unseenPendingEvals.length,
        totalPendingReviewCount: pendingReviewEvals.length,
        latestSubmissionAt: latestPendingSubmissionMs > 0 ? new Date(latestPendingSubmissionMs).toISOString() : null,
        lastSeenAt: seenCursor.rawLastSeenAt,
      },
    });
  } catch (err) {
    logger.error('Error fetching pending evaluation review count', err, 'EVALUATION_CONTROLLER');
    return next(err);
  }
}

module.exports = {
  getEvaluations,
  getBuyerEvaluationQuota,
  getPendingEvaluationReviewCount,
  getEvaluationRequests,
  createEvaluation,
  analyzeDocuments,
  overrideEvidence,
  reviewCriterionRemark,
  downloadEvaluationDocument,
  isEvaluationAwaitingReview,
  resolveEvaluationSubmissionMs,
  parseEvalReviewSeenCursor,
  syncAttachmentStatusFromReviews,
};
