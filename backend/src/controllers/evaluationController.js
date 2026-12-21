const storeService = require('../services/storeService');
const domainQueries = require('../db/domainQueries');
const evaluation360Queries = require('../db/evaluation360Queries');
const accountDocumentQueries = require('../db/accountDocumentQueries');
const vendorUploadHistoryQueries = require('../db/vendorUploadHistoryQueries');
const pool = require('../db/pool');
const { logger } = require('../services/loggerService');
const { VALIDATION_SCHEMAS, validatePayload } = require('../config/validationSchemas');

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

function findMatchingEvaluationForVendor(vendor, evaluations) {
  if (!vendor || !Array.isArray(evaluations)) return null;
  const vId = normalizeLower(vendor.id);
  const vEmail = normalizeLower(firstText(vendor.email, vendor.corporateEmail));
  const vName = normalizeLower(firstText(vendor.name, vendor.companyName));

  return (
    evaluations.find(
      (ev) =>
        ev &&
        ((vId && normalizeLower(ev.vendorId) === vId) ||
          (vEmail && normalizeLower(ev.email) === vEmail) ||
          (vName && normalizeLower(ev.vendorName) === vName))
    ) || null
  );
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

  const [dbRequestedVendors, dbEvaluations, dbBuyersRes, dbAccountDocs, dbUploadBatches] = await Promise.all([
    evaluation360Queries.getEvaluationRequestedVendorsFromDB(limit),
    domainQueries.getEvaluationsFromDB(limit),
    domainQueries.getBuyerAccountsFromDB(1000),
    accountDocumentQueries.getAllAccountDocuments({ activeOnly: true }).catch(() => []),
    vendorUploadHistoryQueries.listAllUploadHistory(500).catch(() => []),
  ]);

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

    for (const vendor of requestedVendors.filter(isRequestedVendor)) {
      const matchedEval = findMatchingEvaluationForVendor(vendor, evaluations);
      if (matchedEval?.id) matchedEvalIds.add(matchedEval.id);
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

    for (const evaluation of evaluations) {
      if (!evaluation || (evaluation.id && matchedEvalIds.has(evaluation.id))) continue;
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

    records.sort((a, b) => toTimestampMs(b.latestActivityAt) - toTimestampMs(a.latestActivityAt));

    const completedRecords = records.filter((r) => r.hasEvaluation);
    const scoredValues = completedRecords
      .map((r) => r.overallScore)
      .filter((s) => typeof s === 'number' && Number.isFinite(s));
    const avgScore =
      scoredValues.length > 0
        ? Math.round((scoredValues.reduce((sum, val) => sum + val, 0) / scoredValues.length) * 10) / 10
        : null;

    const summary = {
      total: records.length,
      completed: completedRecords.length,
      pending: records.length - completedRecords.length,
      withDocuments: records.filter((r) => r.documentsCount > 0).length,
      avgScore,
    };

    const filtered = applyRequestFilters(records, cleanQuery);

    return res.json({
      success: true,
      source: hasStorage ? 'persisted' : 'in_memory',
      data: filtered.slice(0, limit),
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
    return res.json({ success: true, source: storeService.isHydratedFromDB ? 'persisted' : 'in_memory', data: evals });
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

    logger.info(`Creating vendor evaluation for: ${identity.vendorName}`, { vendorName: identity.vendorName }, 'EVALUATION_CONTROLLER');
    const created = await storeService.createEvaluationDurably({ ...body, ...identity });
    res.status(201).json({ success: true, data: created });
  } catch (err) {
    logger.error('Error creating vendor evaluation', err, 'EVALUATION_CONTROLLER');
    next(err);
  }
}

module.exports = {
  getEvaluations,
  getEvaluationRequests,
  createEvaluation,
};
