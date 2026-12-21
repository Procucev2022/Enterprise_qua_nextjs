import {
  addBuyerCredit,
  expandCategorySelection,
  fetchBuyerCommunications,
  fetchBuyerCreditHistory,
  fetchBuyerPaymentHistory,
  fetchBuyerProfile,
  fetchBuyerProfileCompletion,
  clearCategoryTaxonomyCache,
  fetchCategoryTaxonomy,
  fetchDispatchTemplates,
  flattenCategorySelection,
  recordBuyerCommunication,
  saveBuyerProfile,
  saveDispatchTemplate,
  updateBuyerCategories,
} from '@/lib/buyerProfileClient';
import buyerProfileClient from '@/lib/buyerProfileClient';
import { authClient } from '@/lib/authClient';
import { BUYER_PROFILE_ENDPOINTS } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type { BuyerProfile } from '@/lib/types';

const PROFILE: BuyerProfile = {
  organizationId: 'org-1',
  userId: 'user-1',
  companyName: 'Larsen & Toubro Limited',
  brandName: 'L&T Heavy Engineering',
  organizationType: 'Public Limited',
  panNumber: 'AAACL1234F',
  gstNumber: '27AAACL1234F1Z5',
  cinNumber: 'L28920MH1946PLC004768',
  website: 'https://www.larsentoubro.com',
  annualTurnover: 'INR 1,80,000 Cr+',
  street: 'L&T House',
  city: 'Mumbai',
  state: 'Maharashtra',
  pincode: '400001',
  country: 'India',
  contactName: 'Rajesh Sharma',
  contactDesignation: 'Chief Procurement Officer (CPO)',
  contactEmail: 'buyer@procucev.com',
  contactPhone: '+919820144820',
  categories: [{ major: 'IT', minor: 'Laptop' }],
};

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
  };
}

describe('buyerProfileClient', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    authClient.setSession(null, null);
    jest.restoreAllMocks();
  });

  // ── Read ──────────────────────────────────────────────────────────────────
  describe('fetchBuyerProfile', () => {
    test('reads the profile from the buyer profile endpoint', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true, data: PROFILE }));

      const res = await fetchBuyerProfile();

      expect(res.success).toBe(true);
      expect(res.data).toEqual(PROFILE);
      expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(BUYER_PROFILE_ENDPOINTS.ME);
    });

    test('attaches the session token when one is held', async () => {
      authClient.setSession(
        { id: 'u1', email: 'b@x.com', name: 'B', role: 'buyer', orgId: 'o1', orgName: 'O' },
        'jwt-token'
      );
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true, data: PROFILE }));

      await fetchBuyerProfile();

      const init = (global.fetch as jest.Mock).mock.calls[0][1];
      expect(init.headers.Authorization).toBe('Bearer jwt-token');
    });

    test('omits the Authorization header when no token is held', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true, data: PROFILE }));
      await fetchBuyerProfile();
      const init = (global.fetch as jest.Mock).mock.calls[0][1];
      expect(init.headers.Authorization).toBeUndefined();
    });

    // Fail closed: an unreachable API must never look like an empty profile,
    // because the buyer would then "fix" it by re-keying data that already exists.
    test('reports an unreachable API without fabricating a profile', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

      const res = await fetchBuyerProfile();

      expect(res.success).toBe(false);
      expect(res.data).toBeUndefined();
      expect(res.error).toBe(UI_STRINGS.buyerProfile.loadUnreachable);
    });

    test('passes AbortSignal cleanly and suppresses error logging when aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      global.fetch = jest.fn().mockRejectedValue(new DOMException('Aborted', 'AbortError'));
      const { logger } = await import('../../lib/logger');
      const errorSpy = jest.spyOn(logger, 'error');

      const res = await fetchBuyerProfile({ signal: controller.signal });
      expect(res.success).toBe(false);
      expect(errorSpy).not.toHaveBeenCalled();

      const catRes = await fetchCategoryTaxonomy(undefined, { signal: controller.signal });
      expect(catRes.success).toBe(false);
      expect(errorSpy).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    test('wraps a server-side reason in the load-failure template', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValue(jsonResponse({ success: false, error: 'Not linked to an organization.' }, { ok: false, status: 409 }));

      const res = await fetchBuyerProfile();

      expect(res.success).toBe(false);
      expect(res.status).toBe(409);
      expect(res.error).toBe(
        formatString(UI_STRINGS.buyerProfile.loadRejected, { reason: 'Not linked to an organization.' })
      );
    });

    test('surfaces a 401 as a sign-in instruction, unwrapped', async () => {
      const warnSpy = jest.spyOn(logger, 'warn');
      const errorSpy = jest.spyOn(logger, 'error');
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({}, { ok: false, status: 401 }));
      const res = await fetchBuyerProfile();
      expect(res.error).toBe(UI_STRINGS.buyerProfile.sessionExpired);
      expect(warnSpy).toHaveBeenCalledWith(
        'Buyer profile load rejected',
        expect.objectContaining({ status: 401 }),
        'BUYER_PROFILE'
      );
      expect(errorSpy).not.toHaveBeenCalled();

      global.fetch = jest.fn().mockResolvedValue(jsonResponse({}, { ok: false, status: 401 }));
      const taxRes = await fetchCategoryTaxonomy();
      expect(taxRes.success).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        'Category taxonomy load rejected',
        expect.objectContaining({ status: 401 }),
        'BUYER_PROFILE'
      );
      expect(errorSpy).not.toHaveBeenCalled();
    });

    test('surfaces a 403 as a permissions instruction, unwrapped', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({}, { ok: false, status: 403 }));
      const res = await fetchBuyerProfile();
      expect(res.error).toBe(UI_STRINGS.buyerProfile.notPermitted);
    });

    test('handles a response body that is not JSON', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('not json');
        },
      });

      const res = await fetchBuyerProfile();
      expect(res.success).toBe(false);
      expect(res.error).toContain(UI_STRINGS.buyerProfile.serverErrorFallback);
    });

    test('treats a 200 with no data as a failure', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true }));
      const res = await fetchBuyerProfile();
      expect(res.success).toBe(false);
    });
  });

  describe('fetchBuyerProfileCompletion', () => {
    test('fetches completion from the completion endpoint when successful', async () => {
      const mockCompletion = {
        isComplete: true,
        completionPercentage: 100,
        completedCount: 12,
        totalCount: 12,
        issues: [],
        missingSections: [],
        completedFields: ['companyName'],
      };
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true, data: mockCompletion }));

      const res = await fetchBuyerProfileCompletion();

      expect(res.success).toBe(true);
      expect(res.data).toEqual(mockCompletion);
      expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(BUYER_PROFILE_ENDPOINTS.COMPLETION);
    });

    test('falls back to fetching profile and local evaluation when endpoint throws', async () => {
      global.fetch = jest.fn()
        .mockRejectedValueOnce(new Error('Network failure'))
        .mockResolvedValueOnce(jsonResponse({ success: true, data: PROFILE }));

      const res = await fetchBuyerProfileCompletion();

      expect(res.success).toBe(true);
      expect(res.data).toBeDefined();
      expect(res.profile).toEqual(PROFILE);
    });

    test('returns failure when both completion endpoint and profile fetch fail', async () => {
      global.fetch = jest.fn()
        .mockRejectedValueOnce(new Error('Network failure'))
        .mockRejectedValueOnce(new Error('Profile failure'));

      const res = await fetchBuyerProfileCompletion();

      expect(res.success).toBe(false);
      expect(res.error).toBeDefined();
    });
  });

  // ── Write ─────────────────────────────────────────────────────────────────
  describe('saveBuyerProfile', () => {
    test('PUTs the payload and returns the stored record', async () => {
      global.fetch = jest.fn().mockResolvedValue(
        jsonResponse({ success: true, data: PROFILE, message: 'Saved.', categoryCount: 1 })
      );

      const res = await saveBuyerProfile({ companyName: 'ACME Ltd' });

      expect(res.success).toBe(true);
      expect(res.data).toEqual(PROFILE);
      expect(res.message).toBe('Saved.');
      expect(res.categoryCount).toBe(1);

      const [path, init] = (global.fetch as jest.Mock).mock.calls[0];
      expect(path).toBe(BUYER_PROFILE_ENDPOINTS.ME);
      expect(init.method).toBe('PUT');
      expect(JSON.parse(init.body)).toEqual({ companyName: 'ACME Ltd' });
    });

    // The buyer's edits are still on screen, so the message has to say the save
    // did not happen rather than implying the data was lost.
    test('reports an unreachable API as a save that did not happen', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

      const res = await saveBuyerProfile({ companyName: 'ACME Ltd' });

      expect(res.success).toBe(false);
      expect(res.error).toBe(UI_STRINGS.buyerProfile.saveUnreachable);
    });

    test('passes per-field validation messages through', async () => {
      global.fetch = jest.fn().mockResolvedValue(
        jsonResponse(
          { success: false, error: 'PAN is invalid.', fieldErrors: { panNumber: 'PAN is invalid.' } },
          { ok: false, status: 400 }
        )
      );

      const res = await saveBuyerProfile({ companyName: 'ACME Ltd', panNumber: 'NOPE' });

      expect(res.success).toBe(false);
      expect(res.fieldErrors).toEqual({ panNumber: 'PAN is invalid.' });
      expect(res.error).toBe(formatString(UI_STRINGS.buyerProfile.saveRejected, { reason: 'PAN is invalid.' }));
    });

    test('surfaces a 401 as a sign-in instruction, unwrapped', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({}, { ok: false, status: 401 }));
      const res = await saveBuyerProfile({ companyName: 'ACME Ltd' });
      expect(res.error).toBe(UI_STRINGS.buyerProfile.sessionExpired);
    });

    test('surfaces a 403 as a permissions instruction, unwrapped', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({}, { ok: false, status: 403 }));
      const res = await saveBuyerProfile({ companyName: 'ACME Ltd' });
      expect(res.error).toBe(UI_STRINGS.buyerProfile.notPermitted);
    });

    test('succeeds even when the server returns no record to re-apply', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true }));
      const res = await saveBuyerProfile({ companyName: 'ACME Ltd' });
      expect(res.success).toBe(true);
      expect(res.data).toBeUndefined();
      expect(res.categoryCount).toBeNull();
    });

    test('handles a response body that is not JSON', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => {
          throw new Error('not json');
        },
      });
      const res = await saveBuyerProfile({ companyName: 'ACME Ltd' });
      expect(res.success).toBe(false);
      expect(res.error).toContain(UI_STRINGS.buyerProfile.serverErrorFallback);
    });
  });

  // ── Taxonomy ──────────────────────────────────────────────────────────────
  describe('fetchCategoryTaxonomy', () => {
    const taxonomy = [
      { majorCategory: 'Civil Works', minorCategories: ['Piling'] },
      { majorCategory: 'IT', minorCategories: ['Laptop'] },
    ];

    test('returns the taxonomy in the order the database supplied', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true, data: taxonomy }));

      const res = await fetchCategoryTaxonomy();

      expect(res.success).toBe(true);
      expect(res.data).toEqual(taxonomy);
      expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(BUYER_PROFILE_ENDPOINTS.CATEGORIES);
    });

    // A checkbox the buyer can tick has to be a category the master actually
    // contains, because the selection drives RFQ vendor matching. So there is no
    // offline fallback list.
    test('returns an empty list rather than an offline taxonomy when unreachable', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline'));

      const res = await fetchCategoryTaxonomy();

      expect(res.success).toBe(false);
      expect(res.data).toEqual([]);
      expect(res.error).toBe(UI_STRINGS.buyerProfile.loadUnreachable);
    });

    test('returns an empty list when the server rejects the request', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValue(jsonResponse({ success: false, error: 'Master unavailable.' }, { ok: false, status: 503 }));

      const res = await fetchCategoryTaxonomy();

      expect(res.data).toEqual([]);
      expect(res.error).toBe(
        formatString(UI_STRINGS.buyerProfile.loadRejected, { reason: 'Master unavailable.' })
      );
    });

    test('surfaces a 401 unwrapped', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({}, { ok: false, status: 401 }));
      const res = await fetchCategoryTaxonomy();
      expect(res.error).toBe(UI_STRINGS.buyerProfile.sessionExpired);
    });

    test('surfaces a 403 unwrapped', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({}, { ok: false, status: 403 }));
      const res = await fetchCategoryTaxonomy();
      expect(res.error).toBe(UI_STRINGS.buyerProfile.notPermitted);
    });

    test('rejects a payload whose data is not an array', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true, data: { IT: ['Laptop'] } }));
      const res = await fetchCategoryTaxonomy();
      expect(res.success).toBe(false);
      expect(res.data).toEqual([]);
    });

    test('deduplicates concurrent requests and caches unfiltered taxonomy when useCache is enabled', async () => {
      clearCategoryTaxonomyCache();
      const fetchMock = jest.fn().mockResolvedValue(
        jsonResponse({ success: true, data: taxonomy, minorCategories: ['Piling', 'Laptop'], totalMinors: 2 })
      );
      global.fetch = fetchMock;
      const categoryCalls = () =>
        fetchMock.mock.calls.filter(([url]) => String(url).includes(BUYER_PROFILE_ENDPOINTS.CATEGORIES)).length;

      const [first, second] = await Promise.all([
        fetchCategoryTaxonomy(undefined, { useCache: true }),
        fetchCategoryTaxonomy(undefined, { useCache: true }),
      ]);
      expect(first.success).toBe(true);
      expect(second).toEqual(first);
      expect(categoryCalls()).toBe(1);

      const third = await fetchCategoryTaxonomy(undefined, { useCache: true });
      expect(third).toEqual(first);
      expect(categoryCalls()).toBe(1);

      clearCategoryTaxonomyCache();
      await fetchCategoryTaxonomy(undefined, { useCache: true });
      expect(categoryCalls()).toBe(2);
      clearCategoryTaxonomyCache();
    });
  });

  // ── Selection shape conversion ────────────────────────────────────────────
  describe('flattenCategorySelection', () => {
    test('produces one pair per selected minor', () => {
      expect(
        flattenCategorySelection(['IT', 'Civil Works'], {
          IT: ['Laptop', 'Servers'],
          'Civil Works': ['Piling'],
        })
      ).toEqual([
        { major: 'IT', minor: 'Laptop' },
        { major: 'IT', minor: 'Servers' },
        { major: 'Civil Works', minor: 'Piling' },
      ]);
    });

    // De-selecting a major leaves its minors in the map so the choice can be
    // restored with one click; those must not reach the database.
    test('ignores minors whose major is no longer selected', () => {
      expect(
        flattenCategorySelection(['IT'], { IT: ['Laptop'], 'Civil Works': ['Piling'] })
      ).toEqual([{ major: 'IT', minor: 'Laptop' }]);
    });

    test('tolerates a selected major with no minors recorded', () => {
      expect(flattenCategorySelection(['IT'], {})).toEqual([]);
    });

    test('returns an empty list for an empty selection', () => {
      expect(flattenCategorySelection([], {})).toEqual([]);
    });
  });

  describe('expandCategorySelection', () => {
    test('groups stored pairs back into the screen shape', () => {
      expect(
        expandCategorySelection([
          { major: 'IT', minor: 'Laptop' },
          { major: 'IT', minor: 'Servers' },
          { major: 'Civil Works', minor: 'Piling' },
        ])
      ).toEqual({
        selectedMajor: ['IT', 'Civil Works'],
        selectedMinor: { IT: ['Laptop', 'Servers'], 'Civil Works': ['Piling'] },
      });
    });

    test('collapses a duplicated stored pair', () => {
      expect(
        expandCategorySelection([
          { major: 'IT', minor: 'Laptop' },
          { major: 'IT', minor: 'Laptop' },
        ])
      ).toEqual({ selectedMajor: ['IT'], selectedMinor: { IT: ['Laptop'] } });
    });

    // Rows with a blank division exist in org_division_category from earlier
    // imports and have no accordion row to appear under.
    test('skips rows missing a major or a minor', () => {
      expect(
        expandCategorySelection([
          { major: '', minor: 'Other' },
          { major: 'IT', minor: '' },
          { major: 'IT', minor: 'Laptop' },
        ])
      ).toEqual({ selectedMajor: ['IT'], selectedMinor: { IT: ['Laptop'] } });
    });

    test('handles a missing category list', () => {
      expect(expandCategorySelection(undefined)).toEqual({ selectedMajor: [], selectedMinor: {} });
      expect(expandCategorySelection([])).toEqual({ selectedMajor: [], selectedMinor: {} });
    });

    test('round-trips a selection through flatten and expand', () => {
      const selectedMajor = ['IT', 'Civil Works'];
      const selectedMinor = { IT: ['Laptop'], 'Civil Works': ['Piling', 'Roofing'] };
      expect(expandCategorySelection(flattenCategorySelection(selectedMajor, selectedMinor))).toEqual({
        selectedMajor,
        selectedMinor,
      });
    });
  });

  describe('fetchDispatchTemplates', () => {
    test('reads the templates from the dispatch-templates endpoint', async () => {
      const data = { category_mapped: { subject: 'Hi', message: 'Welcome' } };
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true, data }));

      const res = await fetchDispatchTemplates();

      expect(res.success).toBe(true);
      expect(res.data).toEqual(data);
      expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(BUYER_PROFILE_ENDPOINTS.DISPATCH_TEMPLATES);
    });

    test('defaults to an empty object when the response carries no data', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true }));

      const res = await fetchDispatchTemplates();

      expect(res.success).toBe(true);
      expect(res.data).toEqual({});
    });

    test('reports a failure response', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: false, error: 'boom' }, { ok: false, status: 500 }));

      const res = await fetchDispatchTemplates();

      expect(res.success).toBe(false);
      expect(res.status).toBe(500);
    });

    test('reports an unreachable API', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('network down'));

      const res = await fetchDispatchTemplates();

      expect(res.success).toBe(false);
      expect(res.error).toContain('Cannot reach the Procucev API');
    });
  });

  describe('saveDispatchTemplate', () => {
    test('PUTs to the per-type endpoint with the subject/message payload', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValue(jsonResponse({ success: true, data: { subject: 'Hi', message: 'Welcome' } }));

      const res = await saveDispatchTemplate('category_mapped', { subject: 'Hi', message: 'Welcome' });

      expect(res.success).toBe(true);
      expect(res.data).toEqual({ subject: 'Hi', message: 'Welcome' });
      const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
      expect(url).toBe(`${BUYER_PROFILE_ENDPOINTS.DISPATCH_TEMPLATES}/category_mapped`);
      expect(init.method).toBe('PUT');
      expect(JSON.parse(init.body)).toEqual({ subject: 'Hi', message: 'Welcome' });
    });

    test('returns a null template when the successful response omits data', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true }));

      const res = await saveDispatchTemplate('self_map_required', { subject: '', message: '' });

      expect(res.success).toBe(true);
      expect(res.data).toBeNull();
    });

    test('reports a failure response', async () => {
      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: false, error: 'nope' }, { ok: false, status: 400 }));

      const res = await saveDispatchTemplate('self_map_required', { subject: '', message: '' });

      expect(res.success).toBe(false);
      expect(res.status).toBe(400);
    });

    test('reports an unreachable API', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('network down'));

      const res = await saveDispatchTemplate('self_map_required', { subject: 'x', message: 'y' });

      expect(res.success).toBe(false);
      expect(res.error).toContain('Cannot reach the Procucev API');
    });
  });

  describe('fetchBuyerCreditHistory', () => {
    test('fetches buyer credit history successfully', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, summary: { totalCreditsAllocated: 10 }, transactions: [] }),
      });
      const res = await fetchBuyerCreditHistory('buyer-1');
      expect(res.success).toBe(true);
      expect(res.summary?.totalCreditsAllocated).toBe(10);
    });

    test('handles fetch failure gracefully', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Network offline'));
      const errorLog = jest.spyOn(logger, 'error');
      const res = await fetchBuyerCreditHistory('buyer-1');
      expect(res.success).toBe(false);
      expect(res.error).toBe('Network offline');
      expect(errorLog).toHaveBeenCalledWith(
        'Buyer credit history request failed',
        expect.objectContaining({ errorName: 'Error', errorMessage: 'Network offline' }),
        'BUYER_PROFILE'
      );
    });

    test('uses a safe fallback and logs when the transport rejects with a non-Error value', async () => {
      global.fetch = jest.fn().mockRejectedValue('offline');
      const errorLog = jest.spyOn(logger, 'error');

      const res = await fetchBuyerCreditHistory('buyer-1');

      expect(res).toEqual({ success: false, error: 'Failed to fetch credit history' });
      expect(errorLog).toHaveBeenCalledWith(
        'Buyer credit history request failed',
        expect.objectContaining({ errorName: 'UnknownError', errorMessage: 'Unknown request failure' }),
        'BUYER_PROFILE'
      );
    });
  });

  describe('addBuyerCredit', () => {
    test('calls add-credit endpoint with payload', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, message: 'Credit added' }),
      });
      const res = await addBuyerCredit('buyer-1', { amount: 5, reason: 'Trial topup' }, 'b714f6d8-83a1-4f34-9d89-72ebddb1186d');
      expect(res.success).toBe(true);
      expect(res.message).toBe('Credit added');
      expect(global.fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        headers: expect.objectContaining({ 'Idempotency-Key': 'b714f6d8-83a1-4f34-9d89-72ebddb1186d' }),
      }));
    });

    test('handles add-credit network error', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Server timeout'));
      const errorLog = jest.spyOn(logger, 'error');
      const res = await addBuyerCredit('buyer-1', { amount: 5 }, 'b714f6d8-83a1-4f34-9d89-72ebddb1186d');
      expect(res.success).toBe(false);
      expect(res.error).toBe('Server timeout');
      expect(errorLog).toHaveBeenCalledWith(
        'Buyer credit allocation request failed',
        expect.objectContaining({ errorName: 'Error', errorMessage: 'Server timeout' }),
        'BUYER_PROFILE'
      );
    });
  });

  describe('updateBuyerCategories', () => {
    test('updates buyer categories successfully', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, message: 'Categories updated' }),
      });
      const res = await updateBuyerCategories('buyer-1', ['IT', 'Spares']);
      expect(res.success).toBe(true);
      expect(res.message).toBe('Categories updated');
    });

    test('handles categories update error', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Update failed'));
      const errorLog = jest.spyOn(logger, 'error');
      const res = await updateBuyerCategories('buyer-1', ['IT']);
      expect(res.success).toBe(false);
      expect(res.error).toBe('Update failed');
      expect(errorLog).toHaveBeenCalledWith(
        'Buyer category update request failed',
        expect.objectContaining({ errorName: 'Error', errorMessage: 'Update failed' }),
        'BUYER_PROFILE'
      );
    });
  });

  describe('fetchBuyerCommunications', () => {
    test('fetches buyer communications without channel filter', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, data: [{ id: 'comm-1', channel: 'EMAIL' }] }),
      });
      const res = await fetchBuyerCommunications('buyer-1');
      expect(res.success).toBe(true);
      expect(res.data?.length).toBe(1);
    });

    test('fetches buyer communications with channel filter', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, data: [{ id: 'comm-2', channel: 'SMS' }] }),
      });
      const res = await fetchBuyerCommunications('buyer-1', 'SMS');
      expect(res.success).toBe(true);
      expect(res.data?.[0].channel).toBe('SMS');
    });

    test('handles communications fetch error', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Fetch comms failed'));
      const errorLog = jest.spyOn(logger, 'error');
      const res = await fetchBuyerCommunications('buyer-1');
      expect(res.success).toBe(false);
      expect(res.error).toBe('Fetch comms failed');
      expect(errorLog).toHaveBeenCalledWith(
        'Buyer communications request failed',
        expect.objectContaining({ errorName: 'Error', errorMessage: 'Fetch comms failed' }),
        'BUYER_PROFILE'
      );
    });
  });

  describe('recordBuyerCommunication', () => {
    test('records buyer communication successfully', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, data: { id: 'c-1' } }),
      });
      const res = await recordBuyerCommunication('buyer-1', { channel: 'EMAIL', message: 'Hello' });
      expect(res.success).toBe(true);
    });

    test('handles record communication error', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Record failed'));
      const errorLog = jest.spyOn(logger, 'error');
      const res = await recordBuyerCommunication('buyer-1', { channel: 'EMAIL', message: 'Hello' });
      expect(res.success).toBe(false);
      expect(res.error).toBe('Record failed');
      expect(errorLog).toHaveBeenCalledWith(
        'Buyer communication record request failed',
        expect.objectContaining({ errorName: 'Error', errorMessage: 'Record failed' }),
        'BUYER_PROFILE'
      );
    });
  });

  describe('fetchBuyerPaymentHistory', () => {
    test('fetches buyer payment history successfully', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, summary: { totalAmountPaid: 5000 }, payments: [] }),
      });
      const res = await fetchBuyerPaymentHistory('buyer-1');
      expect(res.success).toBe(true);
      expect(res.summary?.totalAmountPaid).toBe(5000);
    });

    test('handles payment history fetch error', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Payment history failed'));
      const errorLog = jest.spyOn(logger, 'error');
      const res = await fetchBuyerPaymentHistory('buyer-1');
      expect(res.success).toBe(false);
      expect(res.error).toBe('Payment history failed');
      expect(errorLog).toHaveBeenCalledWith(
        'Buyer payment history request failed',
        expect.objectContaining({ errorName: 'Error', errorMessage: 'Payment history failed' }),
        'BUYER_PROFILE'
      );
    });
  });

  describe('fetchBuyerDirectoryKPIStats', () => {
    test('fetches live DB KPI counts successfully', async () => {
      const mockKPI = { success: true, totalBuyers: 512, verifiedBuyers: 410, subscriptionBuyers: 220, modeCounts: { Mode_1: 300 } };
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => mockKPI,
      });

      const res = await buyerProfileClient.fetchBuyerDirectoryKPIStats();
      expect(res).toEqual(mockKPI);
      expect(global.fetch).toHaveBeenCalledWith('/api/buyer-accounts/kpi-stats', expect.any(Object));
    });

    test('returns error envelope when response payload is invalid', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ invalid: true }),
      });

      const res = await buyerProfileClient.fetchBuyerDirectoryKPIStats();
      expect(res.success).toBe(false);
      expect(res.totalBuyers).toBe(0);
      expect(res.error).toBe('Invalid KPI stats response');
    });

    test('returns fallback error object when fetch throws', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Network error'));
      const errorLog = jest.spyOn(logger, 'error');
      const res = await buyerProfileClient.fetchBuyerDirectoryKPIStats();
      expect(res.success).toBe(false);
      expect(res.totalBuyers).toBe(0);
      expect(res.error).toBe('Network error');
      expect(errorLog).toHaveBeenCalledWith(
        'Buyer directory KPI stats request failed',
        expect.any(Object),
        'BUYER_PROFILE'
      );
    });
  });

  describe('fetchBuyerAccountsPage', () => {
    test('requests server-side paged and filtered buyer accounts with signal', async () => {
      const controller = new AbortController();
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          data: [{ id: 'b-1', organizationName: 'Acme Corp', corporateEmail: 'acme@corp.com' }],
          totalCount: 1921,
        }),
      });

      const res = await buyerProfileClient.fetchBuyerAccountsPage({
        search: '+919808494950',
        mode: 'Mode_1',
        status: 'ACTIVE_VERIFIED',
        plan: 'paid',
        source: 'WhatsApp',
        sortBy: 'organizationName',
        sortOrder: 'asc',
        limit: 10,
        offset: 20,
        signal: controller.signal,
      });

      expect(res.success).toBe(true);
      expect(res.totalCount).toBe(1921);
      expect(res.data).toHaveLength(1);
      const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
      expect(url).toContain('/api/buyer-accounts?');
      expect(url).toContain('paged=1');
      expect(url).toContain('search=%2B919808494950');
      expect(url).toContain('offset=20');
      expect(init.signal).toBe(controller.signal);
    });

    test('handles error responses and AbortError cleanly', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ success: false, error: 'Validation failed' }),
      });
      const failRes = await buyerProfileClient.fetchBuyerAccountsPage();
      expect(failRes).toEqual({ success: false, data: [], error: 'Validation failed' });

      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      global.fetch = jest.fn().mockRejectedValue(abortErr);
      const abortRes = await buyerProfileClient.fetchBuyerAccountsPage({ search: '938' });
      expect(abortRes).toEqual({ success: false, data: [], aborted: true });

      global.fetch = jest.fn().mockRejectedValue(new Error('Network down'));
      const netRes = await buyerProfileClient.fetchBuyerAccountsPage();
      expect(netRes.success).toBe(false);
      expect(netRes.error).toBe('Network down');
    });
  });

  describe('fetchSubscriptionBuyersPage & fetchDirectoryRfqsPage', () => {
    test('fetches subscription buyers page with search/pagination/signal and handles fallback/errors/abort', async () => {
      const controller = new AbortController();
      global.fetch = jest.fn().mockResolvedValue(
        jsonResponse({ success: true, data: [{ id: 'b1' }], totalCount: 1 })
      );
      expect(
        await buyerProfileClient.fetchSubscriptionBuyersPage({
          search: '  procucev  ',
          limit: 20,
          offset: 10,
          signal: controller.signal,
        })
      ).toEqual({ success: true, data: [{ id: 'b1' }], totalCount: 1 });

      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true, data: [{ id: 'b2' }] }));
      expect(await buyerProfileClient.fetchSubscriptionBuyersPage()).toEqual({
        success: true,
        data: [{ id: 'b2' }],
        totalCount: 1,
      });

      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ error: 'Denied' }, { ok: false, status: 403 }));
      expect(await buyerProfileClient.fetchSubscriptionBuyersPage()).toEqual({
        success: false,
        data: [],
        error: 'Denied',
      });

      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: false }));
      expect(await buyerProfileClient.fetchSubscriptionBuyersPage()).toEqual({
        success: false,
        data: [],
        error: 'Failed to fetch subscription buyers',
      });

      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      global.fetch = jest.fn().mockRejectedValue(abortErr);
      expect(await buyerProfileClient.fetchSubscriptionBuyersPage({ signal: controller.signal })).toEqual({
        success: false,
        data: [],
        aborted: true,
      });

      global.fetch = jest.fn().mockRejectedValue(new Error('Network fail'));
      expect(await buyerProfileClient.fetchSubscriptionBuyersPage()).toEqual({
        success: false,
        data: [],
        error: 'Network fail',
      });
    });

    test('fetches directory RFQs page with bucket/search/pagination/signal and handles fallback/errors/abort', async () => {
      const controller = new AbortController();
      global.fetch = jest.fn().mockResolvedValue(
        jsonResponse({ success: true, data: [{ id: 'r1' }], totalCount: 1 })
      );
      expect(
        await buyerProfileClient.fetchDirectoryRfqsPage({
          bucket: 'paid',
          search: '  valve  ',
          limit: 20,
          offset: 10,
          signal: controller.signal,
        })
      ).toEqual({ success: true, data: [{ id: 'r1' }], totalCount: 1 });

      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: true, data: [{ id: 'r2' }] }));
      expect(await buyerProfileClient.fetchDirectoryRfqsPage()).toEqual({
        success: true,
        data: [{ id: 'r2' }],
        totalCount: 1,
      });

      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ error: 'Denied' }, { ok: false, status: 403 }));
      expect(await buyerProfileClient.fetchDirectoryRfqsPage({ bucket: 'free' })).toEqual({
        success: false,
        data: [],
        error: 'Denied',
      });

      global.fetch = jest.fn().mockResolvedValue(jsonResponse({ success: false }));
      expect(await buyerProfileClient.fetchDirectoryRfqsPage()).toEqual({
        success: false,
        data: [],
        error: 'Failed to fetch directory RFQs',
      });

      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      global.fetch = jest.fn().mockRejectedValue(abortErr);
      expect(await buyerProfileClient.fetchDirectoryRfqsPage({ signal: controller.signal })).toEqual({
        success: false,
        data: [],
        aborted: true,
      });

      global.fetch = jest.fn().mockRejectedValue(new Error('Network fail'));
      expect(await buyerProfileClient.fetchDirectoryRfqsPage()).toEqual({
        success: false,
        data: [],
        error: 'Network fail',
      });
    });
  });

  test('the default export exposes the whole client surface', () => {
    expect(Object.keys(buyerProfileClient).sort()).toEqual([
      'addBuyerCredit',
      'expandCategorySelection',
      'fetchBuyerAccountsPage',
      'fetchBuyerCommunications',
      'fetchBuyerCreditHistory',
      'fetchBuyerDirectoryKPIStats',
      'fetchBuyerPaymentHistory',
      'fetchBuyerProfile',
      'fetchBuyerProfileCompletion',
      'fetchBuyerUploadedVendors',
      'fetchCategoryTaxonomy',
      'fetchDirectoryRfqsPage',
      'fetchDispatchTemplates',
      'fetchSubscriptionBuyersPage',
      'flattenCategorySelection',
      'recordBuyerCommunication',
      'saveBuyerProfile',
      'saveDispatchTemplate',
      'updateBuyerCategories',
    ]);
  });
});
