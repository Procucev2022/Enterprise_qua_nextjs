import { authClient } from '@/lib/authClient';
import {
  clearBuyerDashboardOverviewCache,
  fetchBuyerDashboardOverview,
} from '@/lib/buyerDashboardClient';
import type { BuyerDashboardAnalyticsSnapshot } from '@/lib/types';

jest.mock('@/lib/authClient', () => ({
  authClient: {
    getToken: jest.fn(),
  },
}));

const mockSnapshot: BuyerDashboardAnalyticsSnapshot = {
  activeRfqs: 81,
  awaitingCount: 63,
  quotedCount: 17,
  readyCount: 1,
  totalSpendLakhs: 72.2,
  totalQuotations: 23,
  supplierResponseRate: 28,
  responseRateDeltaPts: 0,
  avgQuotesPerRfq: 1.3,
  timeToFirstQuoteHours: 15,
  timeToFirstQuoteFasterHours: 0,
  avgCycleTimeDays: 24.3,
  needsActionCount: 78,
  funnelCreatedTotal: 81,
  funnelStages: [],
  biggestDropLabel: 'Sent -> First quote',
  biggestDropPercent: 79,
  noResponseYetCount: 63,
  actionQueue: [],
  totalSpreadLakhs: 1.5,
  spreadAcrossRfqsCount: 5,
  priceSpreadRows: [],
  vendorComparison: {
    yourVendorsResponseRate: 40,
    procucevNetworkResponseRate: 25,
    quotesReceivedOwn: 8,
    quotesReceivedNetwork: 15,
    timesL1Own: 2,
    timesL1Network: 6,
    newVendorsDiscovered: 10,
    networkLowestSharePercent: 75,
  },
  categories: [],
  agingBuckets: [],
  deadlinesNext48h: 0,
  singleSourceRfqs: 12,
  sameVendorL1Count: 0,
  aiContactedVendors: 18,
  aiSavedHours: 9,
};

describe('buyerDashboardClient', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    clearBuyerDashboardOverviewCache();
    jest.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('returns null without calling fetch when unauthenticated', async () => {
    (authClient.getToken as jest.Mock).mockReturnValue(null);
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    const result = await fetchBuyerDashboardOverview();
    expect(result).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fetches, caches for 30s per filter, and supports bypassCache', async () => {
    (authClient.getToken as jest.Mock).mockReturnValue('tok-buyer-1234567890abcdef');
    const fetchSpy = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        snapshot: mockSnapshot,
        categoryOptions: ['Laptops', 'Packaging'],
      }),
    });
    global.fetch = fetchSpy as unknown as typeof fetch;

    const first = await fetchBuyerDashboardOverview({ dateRange: '30d', category: 'Laptops' });
    expect(first?.snapshot.activeRfqs).toBe(81);
    expect(first?.categoryOptions).toEqual(['Laptops', 'Packaging']);
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/rfqs/buyer-dashboard-overview?dateRange=30d&category=Laptops',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer tok-buyer-1234567890abcdef' }),
      })
    );

    const second = await fetchBuyerDashboardOverview({ dateRange: '30d', category: 'Laptops' });
    expect(second?.snapshot.activeRfqs).toBe(81);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await fetchBuyerDashboardOverview({ dateRange: '30d', category: 'Laptops', bypassCache: true });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('returns null cleanly on non-OK HTTP, missing snapshot payload, or thrown network/abort errors', async () => {
    (authClient.getToken as jest.Mock).mockReturnValue('tok-buyer-1234567890abcdef');

    global.fetch = jest.fn().mockResolvedValue({ ok: false }) as unknown as typeof fetch;
    expect(await fetchBuyerDashboardOverview()).toBeNull();

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    }) as unknown as typeof fetch;
    expect(await fetchBuyerDashboardOverview()).toBeNull();

    global.fetch = jest.fn().mockRejectedValue(new Error('Network down')) as unknown as typeof fetch;
    expect(await fetchBuyerDashboardOverview()).toBeNull();

    const abortErr = new DOMException('Aborted', 'AbortError');
    global.fetch = jest.fn().mockRejectedValue(abortErr) as unknown as typeof fetch;
    expect(await fetchBuyerDashboardOverview()).toBeNull();
  });

  it('normalizes whitespace category, non-array categoryOptions, empty token, and getToken missing', async () => {
    (authClient as unknown as { getToken?: unknown }).getToken = undefined;
    expect(await fetchBuyerDashboardOverview()).toBeNull();
    (authClient as unknown as { getToken: jest.Mock }).getToken = jest.fn().mockReturnValue('tok-1234567890abcdef');

    const controller = new AbortController();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        snapshot: mockSnapshot,
        categoryOptions: null,
      }),
    }) as unknown as typeof fetch;

    const res = await fetchBuyerDashboardOverview({
      category: '   ',
      signal: controller.signal,
    });
    expect(res?.categoryOptions).toEqual([]);
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/rfqs/buyer-dashboard-overview?dateRange=7d&category=All+categories',
      expect.objectContaining({ signal: controller.signal })
    );
  });
});
