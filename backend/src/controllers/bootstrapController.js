const storeService = require('../services/storeService');
const { logger } = require('../services/loggerService');
const {
  sanitizePublicVendor,
  buildBuyerOwnershipContext,
  withVendorCanManage,
} = require('./vendorController');
const { isRetryableD1Error } = require('../db/d1Bridge');
const { buyerScopeIdsFor } = require('../services/buyerVendorScope');
const vendorIngestionQueries = require('../db/vendorIngestionQueries');
const vendorUploadHistoryQueries = require('../db/vendorUploadHistoryQueries');
const buyerProfileQueries = require('../db/buyerProfileQueries');
const buyerDashboardQueries = require('../db/buyerDashboardQueries');
const pool = require('../db/pool');
const {
  resolveVendorLocationFields,
  isPlaceholderVendorCategory,
  normalizeVendorCategoryList,
  canAccessUnmaskedVendorContacts,
} = require('../config/constants');
const categoryTaxonomyMaster = require('../config/categoryTaxonomyMaster.json');

const categoryTaxonomyMap = new Map();
for (const entry of categoryTaxonomyMaster) {
  const mKey = String(entry.majorCategory || '').trim().toLowerCase();
  const minors = new Map();
  for (const m of entry.minorCategories || []) {
    minors.set(String(m).trim().toLowerCase(), m);
  }
  categoryTaxonomyMap.set(mKey, { major: entry.majorCategory, minors });
}

/**
 * Load vendor_master_records from the buyer's latest ingestion session when those uploaded
 * suppliers have not yet been promoted into the main `vendors` table (e.g. buyer completed
 * Step 2 vendor upload before running PO categorization / Step 4).
 */
async function loadBuyerMasterFallbackVendors({ user, resolvedBuyerAccount, buyerId, existingVendors }) {
  try {
    let orgId = resolvedBuyerAccount?.organizationId || user.orgId || user.organizationId || null;
    if (!orgId && (user.sub || user.id)) {
      const profileLookup = await buyerProfileQueries.findProfileByUserId(user.sub || user.id);
      if (profileLookup?.found && profileLookup.profile?.organizationId) {
        orgId = profileLookup.profile.organizationId;
      }
    }
    if (!orgId) return [];

    const isConfirmedSession = (s) =>
      Boolean(s && s.status !== 'DRAFT' && s.status !== 'VENDOR_MASTER_STORED');
    const session = await vendorIngestionQueries.findLatestSession(orgId);
    const isUnconfirmedSession = Boolean(
      session && !isConfirmedSession(session)
    );
    const orgRecords =
      typeof vendorIngestionQueries.findOrganizationVendorMasterRecords === 'function'
        ? await vendorIngestionQueries.findOrganizationVendorMasterRecords(orgId, 500)
        : [];
    let confirmedSessionIds = null;
    if (
      Array.isArray(orgRecords) &&
      orgRecords.length > 0 &&
      typeof vendorIngestionQueries.findSessionsByOrganization === 'function'
    ) {
      const sessions = await vendorIngestionQueries.findSessionsByOrganization(orgId).catch(() => null);
      if (Array.isArray(sessions) && sessions.length > 0) {
        confirmedSessionIds = new Set(sessions.filter(isConfirmedSession).map((s) => s.id));
      }
    }
    let masterRecords = Array.isArray(orgRecords) && orgRecords.length > 0
      ? orgRecords.filter((rec) => {
          if (confirmedSessionIds) {
            return Boolean(rec?.sessionId && confirmedSessionIds.has(rec.sessionId));
          }
          return !isUnconfirmedSession || !session?.id || rec?.sessionId !== session.id;
        })
      : [];
    if (masterRecords.length === 0) {
      if (isUnconfirmedSession || !session || !session.id) return [];
      masterRecords = await vendorIngestionQueries.findVendorMasterRecords(session.id, orgId, 500);
    }
    if (!Array.isArray(masterRecords) || masterRecords.length === 0) return [];

    const activeSessionId = (session && session.id) || masterRecords[0]?.sessionId || null;
    const categoryMappings =
      activeSessionId && typeof vendorIngestionQueries.findCategoryMappings === 'function'
        ? await vendorIngestionQueries.findCategoryMappings(activeSessionId, orgId).catch(() => [])
        : [];
    const mappingByRecordId = new Map(
      (Array.isArray(categoryMappings) ? categoryMappings : [])
        .filter((m) => m && m.vendorRecordId)
        .map((m) => [m.vendorRecordId, m])
    );

    const existingByMasterId = new Map();
    const existingByEmail = new Map();
    const existingByCode = new Map();
    for (const v of existingVendors) {
      const eMid = String(v.masterRecordId || '').trim().toLowerCase();
      const eMail = String(v.email || '').trim().toLowerCase();
      const eCode = String(v.vendorCode || '').trim().toLowerCase();
      if (eMid) existingByMasterId.set(eMid, v);
      if (eMail) existingByEmail.set(eMail, v);
      if (eCode) existingByCode.set(eCode, v);
    }

    const fallbackVendors = [];
    for (const rec of masterRecords) {
      const normalizedMasterId = String(rec.id || '').trim().toLowerCase();
      const normalizedEmail = String(rec.email || '').trim().toLowerCase();
      const normalizedCode = String(rec.vendorCode || '').trim().toLowerCase();
      if (!rec.companyName && !normalizedEmail) continue;

      const recGstin = String(rec.gstin || rec.gstNumber || rec.gst || '').trim().toUpperCase() || null;

      const matchedExisting =
        (normalizedMasterId && existingByMasterId.get(normalizedMasterId)) ||
        (normalizedEmail && existingByEmail.get(normalizedEmail)) ||
        (normalizedCode && existingByCode.get(normalizedCode));

      if (matchedExisting) {
        if (recGstin && (!matchedExisting.gstin || !matchedExisting.gst)) {
          matchedExisting.gstin = matchedExisting.gstin || recGstin;
          matchedExisting.gst = matchedExisting.gst || recGstin;
        }
        if (rec.vendorCode && !matchedExisting.vendorCode) {
          matchedExisting.vendorCode = rec.vendorCode;
        }
        continue;
      }

      const mapping = mappingByRecordId.get(rec.id);
      const isRejectedMapping =
        mapping?.status === 'SELF_MAP_REQUIRED' || mapping?.reviewAction === 'REJECTED';
      const hasExplicitMasterCategory = Boolean(
        rec.majorCategory && !isPlaceholderVendorCategory(rec.majorCategory)
      );
      const rawMajorCandidates = [
        hasExplicitMasterCategory ? rec.majorCategory : null,
        mapping?.buyerMajorCategory,
        !isRejectedMapping ? mapping?.aiSuggestion?.majorCategory : null,
        rec.majorCategory,
      ];
      const resolvedMajor =
        rawMajorCandidates.find((candidate) => typeof candidate === 'string' && !isPlaceholderVendorCategory(candidate)) || '';
      const rawMinors =
        Array.isArray(rec.minorCategories) && rec.minorCategories.length > 0
          ? rec.minorCategories
          : Array.isArray(mapping?.buyerMinorCategories) && mapping.buyerMinorCategories.length > 0
          ? mapping.buyerMinorCategories
          : !isRejectedMapping && Array.isArray(mapping?.aiSuggestion?.minorCategories) && mapping.aiSuggestion.minorCategories.length > 0
            ? mapping.aiSuggestion.minorCategories
            : rec.minorCategories;
      let resolvedMinors = normalizeVendorCategoryList(rawMinors);
      if (resolvedMinors.length === 0 && resolvedMajor) {
        const majorEntry = categoryTaxonomyMap.get(resolvedMajor.trim().toLowerCase());
        if (majorEntry) {
          const candidates = [
            ...(Array.isArray(mapping?.aiSuggestion?.relevantProducts) ? mapping.aiSuggestion.relevantProducts : []),
            ...(Array.isArray(rec.itemsSupplied) ? rec.itemsSupplied : []),
          ];
          for (const cand of candidates) {
            const candKey = String(cand || '').trim().toLowerCase();
            if (!candKey) continue;
            for (const [mKey, actualName] of majorEntry.minors.entries()) {
              if (candKey.includes(mKey) || mKey.includes(candKey)) {
                if (!resolvedMinors.includes(actualName)) resolvedMinors.push(actualName);
              }
            }
          }
        }
      }

      const parsedRating = Number(rec.rating);
      const loc = resolveVendorLocationFields({
        address: rec.address,
        city: rec.city,
        state: rec.state,
        pincode: rec.pincode,
      });
      fallbackVendors.push({
        id: `v-master-${rec.id}`,
        vendorCode: rec.vendorCode || null,
        name: rec.companyName || normalizedEmail,
        email: rec.email || null,
        contactPerson: rec.contactPerson || null,
        phone: rec.phone || null,
        location: loc.location || null,
        city: loc.city || null,
        state: loc.state || null,
        pincode: loc.pincode || null,
        gstin: recGstin || null,
        gst: recGstin || null,
        majorCategory: resolvedMajor.trim(),
        minorCategories: resolvedMinors,
        clientMappedCategories: [...resolvedMinors],
        vendorSelectedCategories: [],
        rating:
          rec.rating !== null && rec.rating !== undefined && rec.rating !== '' && Number.isFinite(parsedRating)
            ? parsedRating
            : null,
        score: null,
        evaluated: false,
        hasRecord: true,
        isExistingInDatabase: true,
        status: rec.isActive === false
          ? 'INACTIVE'
          : (rec.evaluationRequested
              ? (rec.status || 'PENDING EVALUATION')
              : (rec.status && rec.status !== 'PENDING EVALUATION' && rec.status !== 'REGISTERED / NOT EVALUATED' ? rec.status : 'NOT EVALUATED')),
        ...(rec.isActive === false
          ? {
              isActive: false,
              disabled: true,
              ...(rec.previousStatus ? { previousStatus: rec.previousStatus } : {}),
              ...(rec.disabledAt ? { disabledAt: rec.disabledAt } : {}),
              ...(rec.disabledBy ? { disabledBy: rec.disabledBy } : {}),
            }
          : rec.isActive === true
            ? { isActive: true, disabled: false }
            : {}),
        source: 'vendor_master_ingestion',
        buyerId: buyerId || orgId,
        buyerAccountId: buyerId || orgId,
        buyerEmail: user.email || null,
        addedByBuyerCompany: resolvedBuyerAccount?.organizationName || user.orgName || null,
      });
    }
    return fallbackVendors;
  } catch (error) {
    logger.warn('Failed to load vendor_master_records fallback during bootstrap', {
      error,
      userId: user?.sub || user?.id || null,
    }, 'BOOTSTRAP_CONTROLLER');
    return [];
  }
}

async function getBootstrap(req, res, next) {
  try {
    logger.info('Fetching application bootstrap data payload', {}, 'BOOTSTRAP_CONTROLLER');
    const user = req.user;
    let buyerId = null;
    let resolvedBuyerAccount = null;
    const candidateBuyerIds = [];

    if (user && user.role === 'buyer') {
      try {
        resolvedBuyerAccount = await storeService.ensureBuyerAccountForUser(user);
      } catch (error) {
        logger.warn('Buyer account resolution failed during bootstrap; continuing with available identity claims', {
          error,
          userId: user.sub || user.id || null,
        }, 'BOOTSTRAP_CONTROLLER');
      }
      const rawScopeIds = buyerScopeIdsFor(user, resolvedBuyerAccount);
      const nonEmailScopeIds = rawScopeIds.filter((val) => val && !String(val).includes('@'));
      candidateBuyerIds.push(...(nonEmailScopeIds.length > 0 ? nonEmailScopeIds : rawScopeIds));
      buyerId = resolvedBuyerAccount ? resolvedBuyerAccount.id : user.sub || user.email;
    } else if (req.query && req.query.buyerId) {
      buyerId = req.query.buyerId;
      candidateBuyerIds.push(buyerId);
    }

    if (req.query && req.query.refresh === 'true') {
      await storeService.hydrateFromDB().catch((error) => {
        logger.warn('Bootstrap forced refresh hydration failed; continuing with current store', { error }, 'BOOTSTRAP_CONTROLLER');
      });
    }

    const scopedBuyerArg = candidateBuyerIds.length > 0 ? candidateBuyerIds : buyerId;
    const isManagementUser = Boolean(user && (user.role === 'admin' || user.role === 'category_manager'));
    const hasNonEmailBuyerScope = candidateBuyerIds.some((val) => val && !String(val).includes('@'));
    const bootstrapSessionEmail = (resolvedBuyerAccount || (user && user.role === 'buyer' && hasNonEmailBuyerScope))
      ? null
      : (user && user.email);
    let data;
    try {
      data = await storeService.getBootstrapData(scopedBuyerArg, bootstrapSessionEmail, {
        includeManagementCollections: isManagementUser,
        // The vendor portal only reads the signed-in vendor's own record from this payload.
        sessionVendorOnly: Boolean(user && user.role === 'vendor'),
      });
    } catch (error) {
      if (!isRetryableD1Error(error)) throw error;
      logger.warn('D1 unavailable during bootstrap; serving a capped in-memory fallback payload', {
        error,
        buyerId,
      }, 'BOOTSTRAP_CONTROLLER');
      data = {
        buyerAccounts: (storeService.buyerAccounts || []).slice(0, 500),
        activeBuyerAccount: storeService.activeBuyerAccount,
        vendors: (storeService.vendors || []).slice(0, 500),
        vendorsTotal: (storeService.vendors || []).length,
        evaluations: (storeService.evaluations || []).slice(0, 50),
        auditLogs: (storeService.auditLogs || []).slice(0, 50),
        aiFeed: [],
        systemConfig: storeService.getSystemConfig(),
        azureHealth: storeService.getAzureHealth(),
        vendorCatalogue: [],
      };
    }

    const isBuyer = Boolean(user && user.role === 'buyer');
    const sessionEmail = user && String(user.email || '').toLowerCase();
    const existingVendors = Array.isArray(data.vendors) ? data.vendors : [];
    const hasConfiguredStorage = typeof pool.hasStorage === 'function' && pool.hasStorage();
    let canonicalScope = null;
    let canonicalBuyerRows = null;
    if (
      isBuyer &&
      hasConfiguredStorage &&
      typeof buyerDashboardQueries.resolveBuyerScope === 'function' &&
      typeof buyerDashboardQueries.getCanonicalBuyerUploadedVendorsPageFromDB === 'function'
    ) {
      try {
        canonicalScope = await buyerDashboardQueries.resolveBuyerScope(user, buyerId, {
          resolveBuyerAccount: async () => resolvedBuyerAccount,
        });
        const canonicalPage = await buyerDashboardQueries.getCanonicalBuyerUploadedVendorsPageFromDB(
          canonicalScope,
          { limit: 1000, offset: 0, skipCount: true }
        );
        canonicalBuyerRows = Array.isArray(canonicalPage?.rows) ? canonicalPage.rows : [];
      } catch (canonicalErr) {
        logger.warn('Canonical buyer vendor resolution failed in bootstrap; falling back to ingestion master lookup', {
          error: canonicalErr,
          buyerId,
        }, 'BOOTSTRAP_CONTROLLER');
      }
    }
    const fallbackMasterVendors = isBuyer && canonicalBuyerRows === null
      ? await loadBuyerMasterFallbackVendors({
          user,
          resolvedBuyerAccount,
          buyerId,
          existingVendors,
        })
      : [];
    let rawVendors;
    const canonicalVendorIdSet = new Set();
    const canonicalVendorEmailSet = new Set();
    if (canonicalBuyerRows !== null) {
      for (const v of canonicalBuyerRows) {
        if (v?.id) canonicalVendorIdSet.add(v.id);
        const em = String(v?.email || '').trim().toLowerCase();
        if (em) canonicalVendorEmailSet.add(em);
      }
      const canonicalIds = canonicalVendorIdSet;
      const canonicalEmails = canonicalVendorEmailSet;
      const nonBuyerRows = existingVendors
        .filter((vendor) => {
          if (!vendor) return false;
          if (vendor.id && canonicalIds.has(vendor.id)) return false;
          const vEmail = String(vendor.email || '').trim().toLowerCase();
          if (vEmail && canonicalEmails.has(vEmail)) return false;
          return true;
        })
        .map((vendor) => ({
          ...vendor,
          isProcucevNetwork: true,
          isBuyerUploaded: false,
        }));
      rawVendors = [...canonicalBuyerRows, ...nonBuyerRows];
    } else {
      rawVendors = fallbackMasterVendors.length > 0
        ? [...existingVendors, ...fallbackMasterVendors]
        : existingVendors;
    }
    const evaluations = Array.isArray(data.evaluations) ? data.evaluations : [];
    const vendorEvaluations = user && user.role === 'vendor' && sessionEmail
      ? evaluations.filter((evaluation) => String(evaluation.email || '').toLowerCase() === sessionEmail)
      : [];
    const buyerIdentityValues = [
      buyerId,
      ...candidateBuyerIds,
      resolvedBuyerAccount?.organizationId,
      resolvedBuyerAccount?.organizationName,
      ...(resolvedBuyerAccount?.organizationId ? [] : [user?.orgId, user?.organizationId]),
      user?.orgName,
    ]
      .filter(Boolean)
      .map((value) => String(value).toLowerCase());
    const buyerFallbackIdentityValues = [
      ...buyerIdentityValues,
      resolvedBuyerAccount?.corporateEmail,
      user?.email,
    ]
      .filter(Boolean)
      .map((value) => String(value).toLowerCase());
    const buyerOrgNames = [
      resolvedBuyerAccount?.organizationName,
      user?.orgName,
      user?.organizationName,
    ]
      .filter(Boolean)
      .map((value) => String(value).trim().toLowerCase());

    // Canonical buyer vendor scope excludes network-flagged rows and NEVER resurrects
    // historical audit batches from vendor_upload_history (`v-hist-*`), guaranteeing 100%
    // count parity between /api/bootstrap (Vendor Directory) and /api/vendors/buyer-dashboard-summary.
    // We only inspect lightweight recent email headers across buyers to catch cross-org leaks.
    const effectiveRawVendors = rawVendors;
    const ownBuyerUploadedEmails = new Set();
    const otherBuyerUploadedEmails = new Set();
    if (isBuyer && typeof vendorUploadHistoryQueries?.listRecentUploadRecordEmails === 'function') {
      try {
        const emailBatches = await vendorUploadHistoryQueries.listRecentUploadRecordEmails({ limit: 100 });
        for (const batch of Array.isArray(emailBatches) ? emailBatches : []) {
          const batchOwnerKey = String(batch?.ownerKey || '').trim().toLowerCase();
          const batchBuyerId = String(batch?.buyerId || '').trim().toLowerCase();
          const isOwnBatch =
            (batchOwnerKey && buyerFallbackIdentityValues.includes(batchOwnerKey)) ||
            (batchBuyerId && buyerFallbackIdentityValues.includes(batchBuyerId));
          for (const rawEmail of Array.isArray(batch?.emails) ? batch.emails : []) {
            const normEmail = String(rawEmail || '').trim().toLowerCase();
            if (!normEmail) continue;
            if (isOwnBatch) {
              ownBuyerUploadedEmails.add(normEmail);
            } else if (String(batch?.role || '').trim().toLowerCase() === 'buyer') {
              otherBuyerUploadedEmails.add(normEmail);
            }
          }
        }
      } catch (err) {
        logger.warn('Failed to inspect recent upload email batches for tenant isolation; continuing', {
          error: err,
        }, 'BOOTSTRAP_CONTROLLER');
      }
    }

    const isNetworkFlaggedVendor = (vendor) => {
      if (!vendor || typeof vendor !== 'object') return false;
      if (vendor.isProcucevNetwork === true || vendor.isProcucevNetwork === 'true' || vendor.isProcucevNetwork === 1) {
        return true;
      }
      if (vendor.isBuyerUploaded === false || vendor.isBuyerUploaded === 'false' || vendor.isBuyerUploaded === 0) {
        return true;
      }
      const vCat = String(vendor.vendorCategory || '').trim().toLowerCase();
      return vCat === 'procucev network' || vCat === 'procucev - ai rec';
    };

    const belongsToOtherBuyerOrg = (vendor) => {
      const addedByCompany = vendor?.addedByBuyerCompany
        ? String(vendor.addedByBuyerCompany).trim().toLowerCase()
        : '';
      if (addedByCompany && buyerOrgNames.length > 0 && !buyerOrgNames.includes(addedByCompany)) {
        return true;
      }
      const vEmail = String(vendor?.email || '').trim().toLowerCase();
      if (vEmail && otherBuyerUploadedEmails.has(vEmail) && !ownBuyerUploadedEmails.has(vEmail)) {
        return true;
      }
      return false;
    };
    const buyerOwnedVendors = effectiveRawVendors.filter((vendor) => {
      if (isNetworkFlaggedVendor(vendor)) {
        return false;
      }
      const vEmailLower = String(vendor?.email || '').trim().toLowerCase();
      const isCanonicalBuyerRow = Boolean(
        (vendor?.id && canonicalVendorIdSet.has(vendor.id)) ||
        (vEmailLower && canonicalVendorEmailSet.has(vEmailLower))
      );
      if (isCanonicalBuyerRow) {
        return true;
      }
      if (belongsToOtherBuyerOrg(vendor)) {
        return false;
      }
      const explicitOwnerIds = [vendor.buyerId, vendor.buyerAccountId]
        .filter(Boolean)
        .map((value) => String(value).toLowerCase());
      if (explicitOwnerIds.length > 0) {
        return explicitOwnerIds.some((value) => buyerIdentityValues.includes(value));
      }
      const fallbackOwnerValues = [
        vendor.buyerEmail,
        vendor.addedByBuyerCompany,
        vendor.organizationId,
        vendor.orgId,
      ]
        .filter(Boolean)
        .map((value) => String(value).toLowerCase());
      return fallbackOwnerValues.some((value) => buyerFallbackIdentityValues.includes(value));
    });
    const buyerOwnedVendorIdSet = new Set(buyerOwnedVendors.map((v) => v.id).filter(Boolean));
    const buyerOwnedVendorEmailSet = new Set(
      buyerOwnedVendors.map((v) => String(v.email || '').toLowerCase()).filter(Boolean)
    );

    const buyerEvaluations = isBuyer
      ? evaluations.filter((evaluation) => {
          const evalBuyerValues = [evaluation.buyerId, evaluation.buyerAccountId]
            .filter(Boolean)
            .map((val) => String(val).toLowerCase());
          if (evalBuyerValues.some((val) => buyerIdentityValues.includes(val))) return true;
          if (evalBuyerValues.length > 0) return false;

          if (buyerOwnedVendors.length > 0) {
            return (
              buyerOwnedVendorIdSet.has(evaluation.vendorId) ||
              (evaluation.email && buyerOwnedVendorEmailSet.has(String(evaluation.email).toLowerCase()))
            );
          }
          return false;
        })
      : [];

    const canUnmaskPublic = isManagementUser || canAccessUnmaskedVendorContacts(user);
    const bootstrapBuyerSourceKeys = buyerDashboardQueries.BUYER_SOURCE_KEYS || new Set([
      'buyer_uploaded',
      'buyer_manual',
      'buyer_excel',
      'vendor_master_ingestion',
      'historical_purchase_dump',
      'buyer',
      'buyer_vendor',
      'private_roster',
      'manual_buyer_upload',
    ]);
    const buyerOwnershipContext = isBuyer
      ? await buildBuyerOwnershipContext(user, {
          buyerAccount: resolvedBuyerAccount,
          canonicalScope,
        })
      : null;
    const vendors = effectiveRawVendors.map((vendor) => {
      const isOwnVendor = sessionEmail && String(vendor.email || '').toLowerCase() === sessionEmail;
      const vEmailLower = String(vendor.email || '').trim().toLowerCase();
      const isCanonicalBuyerRow = Boolean(
        (vendor.id && canonicalVendorIdSet.has(vendor.id)) ||
        (vEmailLower && canonicalVendorEmailSet.has(vEmailLower))
      );
      const vendorOwnerValues = [
        vendor.buyerId,
        vendor.buyerAccountId,
        vendor.buyerEmail,
        vendor.addedByBuyerCompany,
        vendor.organizationId,
        vendor.orgId,
      ]
        .filter(Boolean)
        .map((value) => String(value).toLowerCase());
      const explicitVendorOwnerIds = [vendor.buyerId, vendor.buyerAccountId]
        .filter(Boolean)
        .map((value) => String(value).toLowerCase());
      const matchesExplicitOwner = explicitVendorOwnerIds.some((value) => buyerIdentityValues.includes(value));
      const vendorSourceKey = String(vendor.source || '').trim().toLowerCase();
      const isBuyerOwnedVendor =
        isBuyer &&
        !isNetworkFlaggedVendor(vendor) &&
        (isCanonicalBuyerRow ||
          (!belongsToOtherBuyerOrg(vendor) &&
            (explicitVendorOwnerIds.length > 0
              ? matchesExplicitOwner
              : (vendorOwnerValues.some((value) => buyerFallbackIdentityValues.includes(value)) ||
                (vendorSourceKey && bootstrapBuyerSourceKeys.has(vendorSourceKey)) ||
                vendor.isBuyerEmpanelled === true))));
      // Rows already returned by getCanonicalBuyerUploadedVendorsPageFromDB are strictly scoped to the
      // caller's buyer/tenant — never drop them based on cross-tenant upload history heuristics.
      if (isBuyer && !isOwnVendor && !isCanonicalBuyerRow && belongsToOtherBuyerOrg(vendor)) {
        return null;
      }
      const scopedVendor = canUnmaskPublic || isOwnVendor || isBuyerOwnedVendor ? vendor : sanitizePublicVendor(vendor);
      return isBuyer ? withVendorCanManage(scopedVendor, user, buyerOwnershipContext) : scopedVendor;
    }).filter(Boolean);

    const scopedData = {
      ...data,
      buyerAccounts: isManagementUser ? data.buyerAccounts : (isBuyer && resolvedBuyerAccount ? [resolvedBuyerAccount] : []),
      activeBuyerAccount: isManagementUser ? data.activeBuyerAccount : (isBuyer ? resolvedBuyerAccount : null),
      vendors,
      ...(fallbackMasterVendors.length > 0
        ? { vendorsTotal: (data.vendorsTotal || existingVendors.length) + fallbackMasterVendors.length }
        : {}),
      evaluations: isManagementUser ? evaluations : (isBuyer ? buyerEvaluations : vendorEvaluations),
      auditLogs: isManagementUser ? data.auditLogs : [],
      systemConfig: isManagementUser ? data.systemConfig : null,
      azureHealth: isManagementUser ? data.azureHealth : [],
    };

    res.json({
      success: true,
      source: storeService.isHydratedFromDB ? 'persisted' : 'in_memory',
      data: scopedData,
    });
  } catch (error) {
    logger.error('Error fetching bootstrap data', error, 'BOOTSTRAP_CONTROLLER');
    next(error);
  }
}

module.exports = {
  getBootstrap,
};
