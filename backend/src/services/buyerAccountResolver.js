// ==============================================================================
// ACTIVE BUYER ACCOUNT RESOLUTION
// ==============================================================================
// The signed-in buyer's account, read from the `user` + `organization` tables.
//
// This replaces SEED_BUYER_ACCOUNTS. That seed shipped four fabricated companies
// — Tata Motors, L&T, JSW, Mahindra — with invented spend figures, and
// `activeBuyerAccount` was simply `buyerAccounts[0]`. Whoever signed in, the
// dashboard attributed their work to Tata Motors and showed $4,280,000 of spend
// that did not exist. The frontend tried to correct for it by matching the session
// email against `corporateEmail`, but there is no unique index on the login email,
// so that match was never reliable either.
//
// The organisation is read from the database rather than trusted from the token's
// `orgId` claim, matching buyerProfileService: a re-parented account must not keep
// resolving to its previous organisation for the lifetime of an issued token.
// ==============================================================================

const buyerProfileQueries = require('../db/buyerProfileQueries');
const pool = require('../db/pool');
const storeService = require('./storeService');
const { logger } = require('./loggerService');
const {
  BUYER_ACCOUNT_RESOLUTION,
  BUYER_FREE_TRIAL_RFQ_CREDITS,
  RFQ_MODE_LABELS,
  resolveBuyerSourcingMode,
  parseCanonicalSubscriptionMode,
  reconcileBuyerSubscriptionFields,
} = require('../config/constants');
const { derivePanFromGstin, parsePrimaryPlantLocation, isDummyPan } = require('../config/validationSchemas');

const LOG_CATEGORY = 'BUYER_ACCOUNT';

/**
 * Map a real organisation profile onto the BuyerAccount shape the dashboard reads.
 *
 * Fields the identity schema genuinely does not hold are reported as null or zero
 * rather than invented. `totalSpend` and `totalRFQsCreated` in particular were
 * fabricated strings in the seed; they are now derived from real RFQ rows by the
 * caller, or left at zero when nothing has been raised.
 */
async function mapProfileToBuyerAccount(profile, extras = {}) {
  // The identity DB (user/organization) has no subscription columns at all —
  // that state lives on the legacy storeService.buyerAccounts record instead
  // (created at registration, updated on a real Zoho payment). Matched by
  // login email since that's the one identifier both sides share. An account
  // that predates this — or was never registered through the app's own
  // buyer-account creation flow — has no such record, so it starts on the
  // free_trial plan with the same credit allowance a brand new account gets
  // (BUYER_FREE_TRIAL_RFQ_CREDITS), rather than reporting nothing at all.
  const userIdentity = extras.user || (
    (profile.userId || profile.organizationId || profile.contactPhone)
      ? { id: profile.userId, orgId: profile.organizationId, phone: profile.contactPhone, email: profile.contactEmail }
      : null
  );
  const legacyAccount = await storeService.getBuyerAccountByEmail(
    profile.contactEmail,
    userIdentity ? { fresh: true, user: userIdentity } : { fresh: true }
  );
  const parsedPlant = parsePrimaryPlantLocation(legacyAccount?.primaryPlantLocation);
  const resolvedGst = (
    profile.gstNumber ||
    legacyAccount?.gstin ||
    legacyAccount?.gstNumber ||
    legacyAccount?.gst ||
    ''
  ).trim().toUpperCase();
  const rawPan = (
    profile.panNumber ||
    legacyAccount?.pan ||
    legacyAccount?.panNumber ||
    derivePanFromGstin(resolvedGst) ||
    ''
  ).trim().toUpperCase();
  const resolvedPan = isDummyPan(rawPan) ? '' : rawPan;
  const resolvedCity = profile.city || legacyAccount?.city || parsedPlant.city || '';
  const resolvedState = profile.state || legacyAccount?.state || parsedPlant.state || '';
  const resolvedPincode = profile.pincode || legacyAccount?.pincode || legacyAccount?.zip_code || legacyAccount?.zipCode || parsedPlant.pincode || '';
  const resolvedStreet = (
    profile.street ||
    legacyAccount?.street ||
    legacyAccount?.streetAddress ||
    legacyAccount?.address1 ||
    legacyAccount?.address ||
    legacyAccount?.registeredAddress ||
    (resolvedCity && resolvedState ? `${resolvedCity}, ${resolvedState}` : resolvedCity || '')
  );
  const unlimitedRfqAccess = Boolean(
    profile?.unlimitedRfqAccess ||
      legacyAccount?.unlimitedRfqAccess ||
      legacyAccount?.unlimitedAccess ||
      legacyAccount?.isUnlimited ||
      legacyAccount?.subscriptionPlan === 'unlimited'
  );
  const rawPlan = String(legacyAccount?.subscriptionPlan || '').trim().toLowerCase();
  const isExplicitFreePlan = ['free_trial', 'free_tier', 'free', 'none', 'version_0', 'v0', 'mode_0'].includes(rawPlan);
  const hasExplicitPaidPlan = Boolean(rawPlan && !isExplicitFreePlan);
  const liveModeCandidate =
    !isExplicitFreePlan
      ? (profile?.subscriptionMode ||
          profile?.mode ||
          (hasExplicitPaidPlan
            ? (legacyAccount?.subscriptionMode ||
                legacyAccount?.mode ||
                legacyAccount?.sourcingMode ||
                legacyAccount?.subscriptionPlan)
            : null) ||
          null)
      : null;
  const parsedLiveMode = liveModeCandidate ? parseCanonicalSubscriptionMode(liveModeCandidate) : null;
  const subscriptionPlan = unlimitedRfqAccess
    ? 'unlimited'
    : isExplicitFreePlan
    ? (legacyAccount?.subscriptionPlan || 'free_trial')
    : (parsedLiveMode?.buyerPlan || legacyAccount?.subscriptionPlan || 'free_trial');
  const remainingFreeRFQs =
    legacyAccount?.remainingFreeRFQs !== undefined && legacyAccount?.remainingFreeRFQs !== null
      ? legacyAccount.remainingFreeRFQs
      : BUYER_FREE_TRIAL_RFQ_CREDITS;
  const subscriptionStatus = legacyAccount?.subscriptionStatus;
  const subscriptionExpiry = legacyAccount?.subscriptionExpiry;
  const expiresAt = legacyAccount?.expiresAt;
  const trialActive = legacyAccount?.trialActive;
  const trialStartDate = legacyAccount?.trialStartDate;
  const trialEndDate = legacyAccount?.trialEndDate;
  const trialMode = legacyAccount?.trialMode;
  const trialModes = legacyAccount?.trialModes;
  const trialTier = legacyAccount?.trialTier;

  const sourcingMode = resolveBuyerSourcingMode(
    {
      subscriptionPlan,
      subscriptionStatus,
      subscriptionExpiry,
      expiresAt,
      trialActive,
      trialStartDate,
      trialEndDate,
      trialMode,
      trialModes,
      trialTier,
      remainingFreeRFQs,
      unlimitedRfqAccess,
      sourcingMode: parsedLiveMode?.sourcingMode || legacyAccount?.sourcingMode,
    },
    parsedLiveMode?.sourcingMode || legacyAccount?.sourcingMode
  );
  const resolvedMode =
    RFQ_MODE_LABELS[sourcingMode] ||
    parsedLiveMode?.mode ||
    legacyAccount?.mode ||
    profile?.mode ||
    null;
  const resolvedSubscriptionMode =
    sourcingMode ||
    parsedLiveMode?.subscriptionMode ||
    legacyAccount?.subscriptionMode ||
    profile?.subscriptionMode ||
    null;

  const account = {
    id: profile.organizationId,
    organizationId: profile.organizationId,
    userId: profile.userId,
    organizationName: profile.companyName,
    brandName: profile.brandName || legacyAccount?.brandName || '',
    corporateEmail: profile.contactEmail,
    contactPerson: profile.contactName,
    mobileNumber: profile.contactPhone,
    // The identity schema has no industry sector column. Reported as empty rather
    // than guessed from the organisation name, which is what the seed effectively
    // did by hardcoding 'Automotive & Heavy Commercial Vehicles'.
    industrySector: '',
    gstin: resolvedGst,
    panNumber: resolvedPan,
    street: resolvedStreet,
    city: resolvedCity,
    state: resolvedState,
    pincode: resolvedPincode,
    country: profile.country || legacyAccount?.country || 'India',
    primaryPlantLocation: [resolvedCity, resolvedState].filter(Boolean).join(', '),
    // `profile.categories` is a flat list of `{ major, minor }` pairs — one per
    // selected minor category — which is the shape org_division_category stores
    // and the shape loadCategories returns. This previously read `.majorCategory`
    // and `.minorCategories`, the field names used by the *taxonomy* endpoint's
    // grouped shape, so both arrays came out empty on every account and the
    // dashboard showed a buyer as having no procurement scope at all.
    supportedMajorCategories: (profile.categories || [])
      .map((c) => c.major)
      .filter((v, i, arr) => v && arr.indexOf(v) === i),
    supportedMinorCategories: (profile.categories || [])
      .map((c) => c.minor)
      .filter((v, i, arr) => v && arr.indexOf(v) === i),
    accountSource: BUYER_ACCOUNT_RESOLUTION.SOURCE_IDENTITY_DB,
    status: BUYER_ACCOUNT_RESOLUTION.STATUS_ACTIVE,
    // Counted from real RFQ rows by the caller. Zero until something is raised.
    totalRFQsCreated: extras.totalRFQsCreated || 0,
    totalSpend: extras.totalSpend || 0,
    subscriptionPlan,
    ...(subscriptionStatus !== undefined ? { subscriptionStatus } : {}),
    ...(subscriptionExpiry !== undefined ? { subscriptionExpiry } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(trialActive !== undefined ? { trialActive } : {}),
    ...(trialStartDate !== undefined ? { trialStartDate } : {}),
    ...(trialEndDate !== undefined ? { trialEndDate } : {}),
    ...(trialMode !== undefined ? { trialMode } : {}),
    ...(trialModes !== undefined ? { trialModes } : {}),
    ...(trialTier !== undefined ? { trialTier } : {}),
    remainingFreeRFQs,
    unlimitedRfqAccess,
    sourcingMode,
    mode: resolvedMode,
    subscriptionMode: resolvedSubscriptionMode,
  };
  return account;
}

/**
 * Resolve the active buyer account for a session.
 *
 * @returns {Promise<{ok: true, account: object}|{ok: false, status: number, error: string}>}
 */
async function resolveActiveBuyerAccount(sessionUser) {
  if (!sessionUser || !sessionUser.sub) {
    return {
      ok: false,
      status: 401,
      error: BUYER_ACCOUNT_RESOLUTION.MESSAGES.NO_SESSION,
    };
  }

  if (!pool.hasStorage()) {
    // Fails closed. Returning a fabricated account here is exactly what made the
    // dashboard show another company's data.
    return {
      ok: false,
      status: 503,
      error: BUYER_ACCOUNT_RESOLUTION.MESSAGES.IDENTITY_UNAVAILABLE,
    };
  }

  let result;
  try {
    result = await buyerProfileQueries.findProfileByUserId(sessionUser.sub);
  } catch (err) {
    logger.error('Buyer account lookup failed', err, LOG_CATEGORY);
    return {
      ok: false,
      status: 503,
      error: BUYER_ACCOUNT_RESOLUTION.MESSAGES.LOOKUP_FAILED,
    };
  }

  if (!result || !result.profile) {
    const reason = (result && result.reason) || 'USER_NOT_FOUND';
    logger.warn('No buyer account for this session', { reason }, LOG_CATEGORY);
    return {
      ok: false,
      status: reason === 'ORG_NOT_LINKED' ? 409 : 404,
      error:
        reason === 'ORG_NOT_LINKED'
          ? BUYER_ACCOUNT_RESOLUTION.MESSAGES.ORG_NOT_LINKED
          : BUYER_ACCOUNT_RESOLUTION.MESSAGES.USER_NOT_FOUND,
    };
  }

  return { ok: true, account: await mapProfileToBuyerAccount(result.profile, { user: sessionUser }) };
}

module.exports = {
  mapProfileToBuyerAccount,
  resolveActiveBuyerAccount,
};
