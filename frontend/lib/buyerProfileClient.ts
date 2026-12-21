import { authClient } from './authClient';
import { BUYER_PROFILE_ENDPOINTS, CATEGORY_TAXONOMY_CACHE_TTL_MS } from './constants';
import { logger } from './logger';
import { UI_STRINGS, formatString } from './uiStrings';
import { isAbortOrPageUnloadError } from './errorUtils';
import type {
  BuyerAccount,
  BuyerUploadedVendorItem,
  BuyerCreditSummary,
  BuyerCreditTransaction,
  BuyerCommunicationItem,
  RecordCommunicationPayload,
  BuyerPaymentSummary,
  BuyerPaymentTransaction,
  BuyerProfile,
  BuyerProfileCategory,
  BuyerProfileResult,
  BuyerProfileSaveResult,
  BuyerProfileUpdatePayload,
  CategoryTaxonomyResult,
  MajorMinorCategory,
} from './types';

/**
 * Transport for the buyer organisation profile.
 *
 * The record lives in the shared Procucev identity schema, and the organisation
 * it belongs to is resolved server-side from the session token — the browser
 * never names an organisation, so a tampered payload cannot reach another
 * buyer's profile.
 *
 * Like the other clients in this directory, nothing here falls back to local
 * data — not the profile, and not the category taxonomy. Every value the screen
 * shows is a row that exists in the shared Procucev schema. An unreachable API
 * resolves with `success: false` and copy that says the record was not read or
 * not written, so a backend outage can never be mistaken for a profile that is
 * genuinely blank, for a save that genuinely landed, or for a taxonomy that
 * genuinely has these categories in it.
 */

function authHeaders(): Record<string, string> {
  const token = authClient.getToken();
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

/** Shape of the JSON envelope every buyer-profile endpoint returns. */
interface ApiEnvelope {
  success?: boolean;
  error?: string;
  message?: string;
  fieldErrors?: Record<string, string>;
  categoryCount?: number | null;
  data?: unknown;
}

async function readEnvelope(res: Response): Promise<ApiEnvelope | null> {
  try {
    return (await res.json()) as ApiEnvelope;
  } catch {
    return null;
  }
}

function getRequestErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function logBuyerAccountRequestFailure(operation: string, error: unknown): void {
  logger.error(operation, {
    errorName: error instanceof Error ? error.name : 'UnknownError',
    errorMessage: getRequestErrorMessage(error, 'Unknown request failure'),
    ...(error instanceof Error ? { error } : {}),
  }, 'BUYER_PROFILE');
}

/**
 * Turn a non-success response into a failure the screen can explain.
 *
 * 401 and 403 are singled out because they need different action from the buyer
 * than a transient fault: one means sign in again, the other means this account
 * will never be allowed and there is no point retrying.
 */
function describeFailure(res: Response, body: ApiEnvelope | null): { error: string; fieldErrors?: Record<string, string> } {
  if (res.status === 401) {
    return { error: body?.error || UI_STRINGS.buyerProfile.sessionExpired };
  }
  if (res.status === 403) {
    return { error: body?.error || UI_STRINGS.buyerProfile.notPermitted };
  }
  return {
    error: body?.error || UI_STRINGS.buyerProfile.serverErrorFallback,
    ...(body?.fieldErrors ? { fieldErrors: body.fieldErrors } : {}),
  };
}

/**
 * Read the signed-in buyer's organisation profile.
 */
export async function fetchBuyerProfile(options?: { signal?: AbortSignal }): Promise<BuyerProfileResult> {
  let res: Response;
  try {
    res = await fetch(BUYER_PROFILE_ENDPOINTS.ME, {
      headers: authHeaders(),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if (isAbortOrPageUnloadError(err, options?.signal)) {
      return { success: false, error: UI_STRINGS.buyerProfile.loadUnreachable };
    }
    logger.error('Buyer profile load failed: API unreachable', {}, 'BUYER_PROFILE');
    return { success: false, error: UI_STRINGS.buyerProfile.loadUnreachable };
  }

  const body = await readEnvelope(res);

  if (!res.ok || !body?.success || !body.data) {
    const { error } = describeFailure(res, body);
    const logFn = res.status === 401 ? logger.warn.bind(logger) : logger.error.bind(logger);
    logFn('Buyer profile load rejected', { status: res.status, error }, 'BUYER_PROFILE');
    return {
      success: false,
      status: res.status,
      // A 401/403 message is already a complete instruction, so it is shown as
      // it stands rather than wrapped in "could not be loaded: ...".
      error:
        res.status === 401 || res.status === 403
          ? error
          : formatString(UI_STRINGS.buyerProfile.loadRejected, { reason: error }),
    };
  }

  logger.info('Buyer profile loaded', {}, 'BUYER_PROFILE');
  return { success: true, status: res.status, data: body.data as BuyerProfile };
}

/**
 * Fetch and evaluate completion status for the signed-in buyer's profile.
 */
export async function fetchBuyerProfileCompletion(options?: {
  signal?: AbortSignal;
}): Promise<{
  success: boolean;
  status?: number;
  data?: import('./buyerProfileCompletion').ProfileCompletionResult;
  profile?: BuyerProfile;
  error?: string;
}> {
  try {
    const res = await fetch(BUYER_PROFILE_ENDPOINTS.COMPLETION, {
      headers: authHeaders(),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (res.ok) {
      const body = await readEnvelope(res);
      if (body?.success && body.data) {
        return {
          success: true,
          status: res.status,
          data: body.data as import('./buyerProfileCompletion').ProfileCompletionResult,
        };
      }
    }
  } catch {
    // Fall back to fetchBuyerProfile and local evaluation
  }

  const profileRes = await fetchBuyerProfile(options);
  if (!profileRes.success || !profileRes.data) {
    return {
      success: false,
      status: profileRes.status,
      error: profileRes.error || 'Failed to load buyer profile for completion evaluation',
    };
  }
  const { checkBuyerProfileCompletion } = await import('./buyerProfileCompletion');
  const completion = checkBuyerProfileCompletion(profileRes.data);
  return {
    success: true,
    status: profileRes.status,
    data: completion,
    profile: profileRes.data,
  };
}

/**
 * Patch the signed-in buyer's organisation profile.
 *
 * Omitted fields keep their stored value, so a caller that renders a subset of
 * the form cannot blank the fields it does not show.
 */
export async function saveBuyerProfile(
  payload: BuyerProfileUpdatePayload
): Promise<BuyerProfileSaveResult> {
  let res: Response;
  try {
    res = await fetch(BUYER_PROFILE_ENDPOINTS.ME, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify(payload),
    });
  } catch {
    logger.error('Buyer profile save failed: API unreachable', {}, 'BUYER_PROFILE');
    return { success: false, error: UI_STRINGS.buyerProfile.saveUnreachable };
  }

  const body = await readEnvelope(res);

  if (!res.ok || !body?.success) {
    const { error, fieldErrors } = describeFailure(res, body);
    logger.error('Buyer profile save rejected', { status: res.status, error }, 'BUYER_PROFILE');
    return {
      success: false,
      status: res.status,
      ...(fieldErrors ? { fieldErrors } : {}),
      error:
        res.status === 401 || res.status === 403
          ? error
          : formatString(UI_STRINGS.buyerProfile.saveRejected, { reason: error }),
    };
  }

  logger.info('Buyer profile saved', { categoryCount: body.categoryCount }, 'BUYER_PROFILE');
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('buyer-profile-updated', { detail: body.data }));
  }
  return {
    success: true,
    status: res.status,
    data: (body.data as BuyerProfile) || undefined,
    message: body.message,
    categoryCount: body.categoryCount ?? null,
  };
}

/**
 * Read the major/minor procurement taxonomy the category tree renders.
 *
 * Served from the `category_division` master table, which is the same table the
 * Java p2pservices app reads and the same one RFQ vendor matching resolves
 * against. There is deliberately no bundled fallback: a checkbox the buyer can
 * tick has to correspond to a real category, because the selection is written
 * straight back as `org_division_category` rows and then used to fan RFQs out to
 * vendors. Offering a category the master does not contain would produce a
 * procurement scope that silently matches nothing.
 *
 * A failure therefore yields an empty list plus a reason for the caller to
 * surface, rather than a plausible-looking tree assembled offline.
 */
let cachedCategoryTaxonomy: { result: CategoryTaxonomyResult; expiresAt: number } | null = null;
const inFlightCategoryTaxonomyRequests = new Map<string, Promise<CategoryTaxonomyResult>>();

export function clearCategoryTaxonomyCache(): void {
  cachedCategoryTaxonomy = null;
  inFlightCategoryTaxonomyRequests.clear();
}

export async function fetchCategoryTaxonomy(
  query?: string,
  options?: { signal?: AbortSignal; useCache?: boolean }
): Promise<CategoryTaxonomyResult> {
  const trimmedQuery = query ? query.trim() : '';
  const isUnfiltered = !trimmedQuery;
  const cacheEnabled = process.env.NODE_ENV !== 'test' || options?.useCache === true;

  if (isUnfiltered && cacheEnabled && cachedCategoryTaxonomy && Date.now() < cachedCategoryTaxonomy.expiresAt) {
    return cachedCategoryTaxonomy.result;
  }

  const endpoint = trimmedQuery
    ? `${BUYER_PROFILE_ENDPOINTS.CATEGORIES}?q=${encodeURIComponent(trimmedQuery)}`
    : BUYER_PROFILE_ENDPOINTS.CATEGORIES;

  // Dedupe concurrent requests without an AbortSignal (aborted callers stay isolated).
  if (!options?.signal) {
    const existing = inFlightCategoryTaxonomyRequests.get(endpoint);
    if (existing) return existing;
  }

  const requestPromise = (async (): Promise<CategoryTaxonomyResult> => {
    let res: Response;
    try {
      res = await fetch(endpoint, {
        headers: authHeaders(),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      if (isAbortOrPageUnloadError(err, options?.signal)) {
        return { success: false, data: [], error: UI_STRINGS.buyerProfile.loadUnreachable };
      }
      logger.error('Category taxonomy load failed: API unreachable', {}, 'BUYER_PROFILE');
      return { success: false, data: [], error: UI_STRINGS.buyerProfile.loadUnreachable };
    }

    const body = await readEnvelope(res);

    if (!res.ok || !body?.success || !Array.isArray(body.data)) {
      const { error } = describeFailure(res, body);
      const logFn = res.status === 401 ? logger.warn.bind(logger) : logger.error.bind(logger);
      logFn('Category taxonomy load rejected', { status: res.status, error }, 'BUYER_PROFILE');
      return {
        success: false,
        data: [],
        error:
          res.status === 401 || res.status === 403
            ? error
            : formatString(UI_STRINGS.buyerProfile.loadRejected, { reason: error }),
      };
    }

    logger.info('Category taxonomy loaded', { majorCount: body.data.length }, 'BUYER_PROFILE');
    const successResult: CategoryTaxonomyResult = {
      success: true,
      data: body.data as MajorMinorCategory[],
      minorCategories: Array.isArray((body as { minorCategories?: unknown }).minorCategories)
        ? (body as { minorCategories: string[] }).minorCategories
        : undefined,
      totalMinors: typeof (body as { totalMinors?: unknown }).totalMinors === 'number'
        ? (body as { totalMinors: number }).totalMinors
        : undefined,
    };
    if (isUnfiltered && cacheEnabled) {
      cachedCategoryTaxonomy = {
        result: successResult,
        expiresAt: Date.now() + CATEGORY_TAXONOMY_CACHE_TTL_MS,
      };
    }
    return successResult;
  })();

  if (!options?.signal) {
    inFlightCategoryTaxonomyRequests.set(endpoint, requestPromise);
    try {
      return await requestPromise;
    } finally {
      inFlightCategoryTaxonomyRequests.delete(endpoint);
    }
  }

  return requestPromise;
}

/**
 * Flatten the screen's nested selection into the transport pairs.
 *
 * Only minors under a still-selected major are kept: de-selecting a major leaves
 * its minors behind in the map so the choice can be restored with one click, and
 * those must not be saved.
 */
export function flattenCategorySelection(
  selectedMajor: string[],
  selectedMinor: Record<string, string[]>
): BuyerProfileCategory[] {
  const pairs: BuyerProfileCategory[] = [];
  selectedMajor.forEach((major) => {
    (selectedMinor[major] || []).forEach((minor) => {
      pairs.push({ major, minor });
    });
  });
  return pairs;
}

/**
 * Rebuild the screen's nested selection from stored pairs.
 *
 * A stored pair whose major is blank is skipped: rows like that exist in
 * `org_division_category` from earlier imports, and with no major category they
 * have no accordion row to appear under.
 */
export function expandCategorySelection(categories: BuyerProfileCategory[] | undefined): {
  selectedMajor: string[];
  selectedMinor: Record<string, string[]>;
} {
  const selectedMinor: Record<string, string[]> = {};
  const selectedMajor: string[] = [];

  (categories || []).forEach(({ major, minor }) => {
    if (!major || !minor) return;
    if (!selectedMinor[major]) {
      selectedMinor[major] = [];
      selectedMajor.push(major);
    }
    if (!selectedMinor[major].includes(minor)) {
      selectedMinor[major].push(minor);
    }
  });

  return { selectedMajor, selectedMinor };
}

export interface DispatchTemplate {
  subject: string | null;
  message: string | null;
}

export type DispatchTemplateType = 'category_mapped' | 'self_map_required';

export interface DispatchTemplatesResult {
  success: boolean;
  status?: number;
  error?: string;
  data?: Partial<Record<DispatchTemplateType, DispatchTemplate>>;
}

export interface DispatchTemplateSaveResult {
  success: boolean;
  status?: number;
  error?: string;
  data?: DispatchTemplate | null;
}

/**
 * The signed-in buyer's custom subject/message for the two vendor-onboarding
 * emails (Template A — has PO history, Template B — no PO history). A type
 * missing from the response means the hardcoded default wording is in
 * effect for it.
 */
export async function fetchDispatchTemplates(): Promise<DispatchTemplatesResult> {
  let res: Response;
  try {
    res = await fetch(BUYER_PROFILE_ENDPOINTS.DISPATCH_TEMPLATES, { headers: authHeaders() });
  } catch {
    logger.error('Vendor dispatch templates load failed: API unreachable', {}, 'BUYER_PROFILE');
    return { success: false, error: 'Cannot reach the Procucev API — check your connection and try again.' };
  }

  const body = await readEnvelope(res);
  if (!res.ok || !body?.success) {
    const { error } = describeFailure(res, body);
    logger.error('Vendor dispatch templates load rejected', { status: res.status, error }, 'BUYER_PROFILE');
    return { success: false, status: res.status, error };
  }

  return { success: true, status: res.status, data: (body.data as DispatchTemplatesResult['data']) || {} };
}

/** Save (or, with both fields blank, clear) one template's custom subject/message. */
export async function saveDispatchTemplate(
  templateType: DispatchTemplateType,
  payload: { subject: string; message: string }
): Promise<DispatchTemplateSaveResult> {
  let res: Response;
  try {
    res = await fetch(`${BUYER_PROFILE_ENDPOINTS.DISPATCH_TEMPLATES}/${templateType}`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify(payload),
    });
  } catch {
    logger.error('Vendor dispatch template save failed: API unreachable', {}, 'BUYER_PROFILE');
    return { success: false, error: 'Cannot reach the Procucev API — check your connection and try again.' };
  }

  const body = await readEnvelope(res);
  if (!res.ok || !body?.success) {
    const { error } = describeFailure(res, body);
    logger.error('Vendor dispatch template save rejected', { status: res.status, error }, 'BUYER_PROFILE');
    return { success: false, status: res.status, error };
  }

  return { success: true, status: res.status, data: (body.data as DispatchTemplate | null) ?? null };
}


export async function fetchBuyerCreditHistory(buyerId: string): Promise<{
  success: boolean;
  error?: string;
  summary?: BuyerCreditSummary;
  transactions?: BuyerCreditTransaction[];
  historyAvailable?: boolean;
}> {
  try {
    const res = await fetch(`/api/buyer-accounts/${encodeURIComponent(buyerId)}/credit-history`, {
      headers: authHeaders(),
    });
    const body = await res.json();
    return body;
  } catch (err: unknown) {
    logBuyerAccountRequestFailure('Buyer credit history request failed', err);
    return { success: false, error: getRequestErrorMessage(err, 'Failed to fetch credit history') };
  }
}

export async function addBuyerCredit(
  buyerId: string,
  payload: { amount: number; reason?: string; source?: string },
  idempotencyKey: string
): Promise<{
  success: boolean;
  error?: string;
  message?: string;
  data?: any;
}> {
  try {
    const res = await fetch(`/api/buyer-accounts/${encodeURIComponent(buyerId)}/add-credit`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(payload),
    });
    const body = await res.json();
    return body;
  } catch (err: unknown) {
    logBuyerAccountRequestFailure('Buyer credit allocation request failed', err);
    return { success: false, error: getRequestErrorMessage(err, 'Failed to allocate credit') };
  }
}

export async function updateBuyerCategories(
  buyerId: string,
  categories: string[]
): Promise<{
  success: boolean;
  error?: string;
  message?: string;
  data?: any;
}> {
  try {
    const res = await fetch(`/api/buyer-accounts/${encodeURIComponent(buyerId)}/categories`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ categories }),
    });
    const body = await res.json();
    return body;
  } catch (err: unknown) {
    logBuyerAccountRequestFailure('Buyer category update request failed', err);
    return { success: false, error: getRequestErrorMessage(err, 'Failed to update categories') };
  }
}

export async function fetchBuyerCommunications(
  buyerId: string,
  channel?: string
): Promise<{
  success: boolean;
  error?: string;
  data?: BuyerCommunicationItem[];
}> {
  try {
    const url = `/api/buyer-accounts/${encodeURIComponent(buyerId)}/communications${channel ? `?channel=${encodeURIComponent(channel)}` : ''}`;
    const res = await fetch(url, {
      headers: authHeaders(),
    });
    const body = await res.json();
    return body;
  } catch (err: unknown) {
    logBuyerAccountRequestFailure('Buyer communications request failed', err);
    return { success: false, error: getRequestErrorMessage(err, 'Failed to fetch communications') };
  }
}

export async function recordBuyerCommunication(
  buyerId: string,
  payload: RecordCommunicationPayload
): Promise<{
  success: boolean;
  error?: string;
  data?: any;
  completedTask?: any;
  followupTask?: any;
}> {
  try {
    const res = await fetch(`/api/buyer-accounts/${encodeURIComponent(buyerId)}/communications`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload),
    });
    const body = await res.json();
    return body;
  } catch (err: unknown) {
    logBuyerAccountRequestFailure('Buyer communication record request failed', err);
    return { success: false, error: getRequestErrorMessage(err, 'Failed to record communication') };
  }
}

export async function fetchBuyerPaymentHistory(buyerId: string): Promise<{
  success: boolean;
  error?: string;
  summary?: BuyerPaymentSummary;
  payments?: BuyerPaymentTransaction[];
}> {
  try {
    const res = await fetch(`/api/buyer-accounts/${encodeURIComponent(buyerId)}/payment-history`, {
      headers: authHeaders(),
    });
    const body = await res.json();
    return body;
  } catch (err: unknown) {
    logBuyerAccountRequestFailure('Buyer payment history request failed', err);
    return { success: false, error: getRequestErrorMessage(err, 'Failed to fetch payment history') };
  }
}

export async function fetchBuyerUploadedVendors(buyerId: string): Promise<{
  success: boolean;
  count?: number;
  data?: BuyerUploadedVendorItem[];
  error?: string;
}> {
  try {
    const res = await fetch(`/api/buyer-accounts/${encodeURIComponent(buyerId)}/uploaded-vendors`, {
      headers: authHeaders(),
    });
    const body = await res.json();
    return body;
  } catch (err: unknown) {
    logBuyerAccountRequestFailure('Buyer uploaded vendors request failed', err);
    return { success: false, error: getRequestErrorMessage(err, 'Failed to fetch buyer uploaded vendors') };
  }
}

export async function fetchBuyerDirectoryKPIStats(): Promise<{
  success: boolean;
  totalBuyers: number;
  verifiedBuyers: number;
  subscriptionBuyers: number;
  totalRfqs?: number;
  paidRfqs?: number;
  freeRfqs?: number;
  modeCounts?: Record<string, number>;
  error?: string;
}> {
  try {
    const res = await fetch('/api/buyer-accounts/kpi-stats', {
      headers: authHeaders(),
    });
    const body = await res.json();
    if (!body || typeof body.totalBuyers !== 'number') {
      return {
        success: false,
        totalBuyers: 0,
        verifiedBuyers: 0,
        subscriptionBuyers: 0,
        error: 'Invalid KPI stats response',
      };
    }
    return body;
  } catch (err: unknown) {
    logBuyerAccountRequestFailure('Buyer directory KPI stats request failed', err);
    return {
      success: false,
      totalBuyers: 0,
      verifiedBuyers: 0,
      subscriptionBuyers: 0,
      error: getRequestErrorMessage(err, 'Failed to fetch buyer directory KPI stats'),
    };
  }
}

export interface BuyerAccountsPageParams {
  search?: string;
  mode?: string;
  status?: string;
  plan?: string;
  source?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
}

export async function fetchBuyerAccountsPage(params: BuyerAccountsPageParams = {}): Promise<{
  success: boolean;
  data: BuyerAccount[];
  totalCount?: number;
  aborted?: boolean;
  error?: string;
}> {
  try {
    const query = new URLSearchParams({ paged: '1' });
    if (params.search) query.set('search', params.search);
    if (params.mode && params.mode !== 'all') query.set('mode', params.mode);
    if (params.status && params.status !== 'all') query.set('status', params.status);
    if (params.plan && params.plan !== 'all') query.set('plan', params.plan);
    if (params.source && params.source !== 'all') query.set('source', params.source);
    if (params.sortBy) query.set('sortBy', params.sortBy);
    if (params.sortOrder) query.set('sortOrder', params.sortOrder);
    if (typeof params.limit === 'number') query.set('limit', String(params.limit));
    if (typeof params.offset === 'number') query.set('offset', String(params.offset));

    const res = await fetch(`/api/buyer-accounts?${query.toString()}`, {
      headers: authHeaders(),
      signal: params.signal,
    });
    const body = await res.json();
    if (!res.ok || !body || !body.success || !Array.isArray(body.data)) {
      return {
        success: false,
        data: [],
        error: body?.error || 'Failed to fetch buyer accounts page',
      };
    }
    return {
      success: true,
      data: body.data as BuyerAccount[],
      totalCount: typeof body.totalCount === 'number' ? body.totalCount : body.data.length,
    };
  } catch (err: unknown) {
    if (isAbortOrPageUnloadError(err)) {
      return { success: false, data: [], aborted: true };
    }
    logBuyerAccountRequestFailure('Buyer accounts page request failed', err);
    return {
      success: false,
      data: [],
      error: getRequestErrorMessage(err, 'Failed to fetch buyer accounts page'),
    };
  }
}

export async function fetchSubscriptionBuyersPage(options?: {
  search?: string;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
}): Promise<{
  success: boolean;
  data: BuyerAccount[];
  totalCount?: number;
  error?: string;
  aborted?: boolean;
}> {
  const params = new URLSearchParams();
  if (options?.search?.trim()) params.set('search', options.search.trim());
  params.set('limit', String(options?.limit ?? 100));
  params.set('offset', String(options?.offset ?? 0));
  try {
    const res = await fetch(`/api/buyer-accounts/subscription-buyers?${params.toString()}`, {
      headers: authHeaders(),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const body = (await readEnvelope(res)) as (ApiEnvelope & { totalCount?: number }) | null;
    if (!res.ok || !body?.success || !Array.isArray(body.data)) {
      return { success: false, data: [], error: body?.error || 'Failed to fetch subscription buyers' };
    }
    return {
      success: true,
      data: body.data as BuyerAccount[],
      totalCount: typeof body.totalCount === 'number' ? body.totalCount : body.data.length,
    };
  } catch (err: unknown) {
    if (isAbortOrPageUnloadError(err, options?.signal)) {
      return { success: false, data: [], aborted: true };
    }
    logBuyerAccountRequestFailure('Subscription buyers modal request failed', err);
    return { success: false, data: [], error: getRequestErrorMessage(err, 'Failed to fetch subscription buyers') };
  }
}

export async function fetchDirectoryRfqsPage(options?: {
  bucket?: 'paid' | 'free' | 'all';
  search?: string;
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
}): Promise<{
  success: boolean;
  data: Record<string, unknown>[];
  totalCount?: number;
  error?: string;
  aborted?: boolean;
}> {
  const params = new URLSearchParams();
  params.set('bucket', options?.bucket ?? 'all');
  if (options?.search?.trim()) params.set('search', options.search.trim());
  params.set('limit', String(options?.limit ?? 100));
  params.set('offset', String(options?.offset ?? 0));
  try {
    const res = await fetch(`/api/buyer-accounts/directory-rfqs?${params.toString()}`, {
      headers: authHeaders(),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const body = (await readEnvelope(res)) as (ApiEnvelope & { totalCount?: number }) | null;
    if (!res.ok || !body?.success || !Array.isArray(body.data)) {
      return { success: false, data: [], error: body?.error || 'Failed to fetch directory RFQs' };
    }
    return {
      success: true,
      data: body.data as Record<string, unknown>[],
      totalCount: typeof body.totalCount === 'number' ? body.totalCount : body.data.length,
    };
  } catch (err: unknown) {
    if (isAbortOrPageUnloadError(err, options?.signal)) {
      return { success: false, data: [], aborted: true };
    }
    logBuyerAccountRequestFailure('Directory RFQs modal request failed', err);
    return { success: false, data: [], error: getRequestErrorMessage(err, 'Failed to fetch directory RFQs') };
  }
}

const buyerProfileClient = {
  fetchBuyerProfile,
  fetchBuyerProfileCompletion,
  saveBuyerProfile,
  fetchCategoryTaxonomy,
  flattenCategorySelection,
  expandCategorySelection,
  fetchDispatchTemplates,
  saveDispatchTemplate,
  fetchBuyerCreditHistory,
  addBuyerCredit,
  updateBuyerCategories,
  fetchBuyerCommunications,
  recordBuyerCommunication,
  fetchBuyerPaymentHistory,
  fetchBuyerUploadedVendors,
  fetchBuyerDirectoryKPIStats,
  fetchBuyerAccountsPage,
  fetchSubscriptionBuyersPage,
  fetchDirectoryRfqsPage,
};

export default buyerProfileClient;
