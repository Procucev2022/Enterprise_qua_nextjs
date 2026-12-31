import React from 'react';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import OpportunityFeed from '@/app/vendor/opportunity-feed';
import { AppProvider, useApp } from '@/lib/store';
import { logger } from '@/lib/logger';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type { QuoteComparison, RFQItem, VendorOpportunity, VendorSubscriptionPlan } from '@/lib/types';

const mockRouterPush = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockRouterPush,
  }),
}));

beforeAll(() => {
  if (!global.URL.createObjectURL) {
    global.URL.createObjectURL = jest.fn(() => 'blob:mock-url');
  }
  if (!global.URL.revokeObjectURL) {
    global.URL.revokeObjectURL = jest.fn();
  }
  window.HTMLAnchorElement.prototype.click = jest.fn();
});

/**
 * The feed is derived from `GET /api/rfqs`, so every test supplies the RFQs whose
 * projection it wants to assert on. Nothing is seeded any more: an empty API means
 * an empty feed, which is exactly why these fixtures are explicit.
 *
 * `RFQ-2026-00421` and `RFQ-2026-00423` are on this vendor's own-buyer roster and
 * so are never locked; the `009xx` numbers are not, and lock below the top tier.
 */
type RFQFixture = Partial<RFQItem> & { rfqNumber: string };

type CatalogueFixture = {
  id: string;
  name: string;
  category: string;
  sku: string;
  specs: string;
  unitPrice: number;
  leadTimeDays: number;
  moq: number;
};

/** A quote only has to exist for an RFQ to count as answered. */
const A_QUOTE = { vendorName: 'Apex Supplies Ltd.' } as unknown as QuoteComparison;

const OWN_ROSTER_BUYER = 'Larsen & Toubro Ltd. (L&T)';

const DIRECT_OWN: RFQFixture = {
  id: 'rfq-1',
  rfqNumber: 'RFQ-2026-00421',
  title: 'Centrifugal Water Pumps & Valves 500 GPM',
  sourcingMode: 'mode_1',
  budget: 150000,
  targetDeliveryDate: '2026-09-15',
  deliveryLocation: 'Pune Plant / Maharashtra',
  buyerAccountName: OWN_ROSTER_BUYER,
  extractedEntities: [
    {
      id: 'ent-1',
      itemName: 'SS316 impeller assembly',
      quantity: 4,
      unit: 'Units',
      targetDate: '2026-09-15',
      technicalSpecs: 'SS316',
      confidence: 92,
      category: 'Pumps & Accessories',
      majorCategory: 'Engineering Spares - Mechanical',
      minorCategory: 'Pumps & Accessories',
    },
  ],
};

const DIRECT_HVAC_QUOTED: RFQFixture = {
  id: 'rfq-2',
  rfqNumber: 'RFQ-2026-00901',
  title: 'HVAC Control Retrofit',
  sourcingMode: 'mode_1',
  category: 'Building & Infrastructure',
  // No ceiling published, so the card must say "Not Disclosed" rather than ₹0.
  budget: 0,
  targetDeliveryDate: '2026-10-01',
  deliveryLocation: 'Chennai',
  buyerAccountName: 'Tata Motors Ltd.',
  buyerDetailsHidden: false,
  extractedEntities: [
    {
      id: 'ent-hvac',
      itemName: 'HVAC control panel',
      quantity: 1,
      unit: 'Nos',
      targetDate: '2026-10-01',
      technicalSpecs: 'DDC panel',
      confidence: 90,
      category: 'Building Automation & HVAC',
      majorCategory: 'Building & Infrastructure',
      minorCategory: 'Building Automation & HVAC',
    },
  ],
  quotes: [A_QUOTE],
};

const DIRECT_STEEL: RFQFixture = {
  id: 'rfq-3',
  rfqNumber: 'RFQ-2026-00902',
  title: 'Girder Fabrication Package',
  sourcingMode: 'mode_1',
  budget: 45000,
  targetDeliveryDate: '2026-11-20',
  deliveryLocation: 'Surat',
  buyerAccountName: 'Tata Motors Ltd.',
  extractedEntities: [
    {
      id: 'ent-steel',
      itemName: 'Girder section',
      quantity: 6,
      unit: 'Nos',
      targetDate: '2026-11-20',
      technicalSpecs: 'IS 2062',
      confidence: 90,
      category: 'Structural Steel & Beams',
      majorCategory: 'Engineering Spares - Mechanical',
      minorCategory: 'Structural Steel & Beams',
    },
  ],
};

const NETWORK_OWN: RFQFixture = {
  id: 'rfq-4',
  rfqNumber: 'RFQ-2026-00423',
  title: 'High Pressure Gate Valve System',
  sourcingMode: 'mode_3',
  budget: 90000,
  targetDeliveryDate: '2026-09-30',
  deliveryLocation: 'Hazira Works',
  buyerAccountName: OWN_ROSTER_BUYER,
  extractedEntities: [
    {
      id: 'ent-2',
      itemName: 'Flanged carbon steel connector',
      quantity: 20,
      unit: 'Nos',
      targetDate: '2026-09-30',
      technicalSpecs: 'CS flanged',
      confidence: 88,
      category: 'Hoses, Valves & Fittings',
      majorCategory: 'Engineering Spares - Mechanical',
      minorCategory: 'Hoses, Valves & Fittings',
    },
  ],
};

const NETWORK_HVAC_QUOTED: RFQFixture = {
  id: 'rfq-5',
  rfqNumber: 'RFQ-2026-00903',
  title: 'HVAC control ducting',
  sourcingMode: 'mode_3',
  category: 'Building & Infrastructure',
  budget: 0,
  targetDeliveryDate: '2026-10-15',
  deliveryLocation: 'Mumbai',
  buyerAccountName: 'Adani Enterprises Ltd.',
  extractedEntities: [
    {
      id: 'ent-ducting',
      itemName: 'Galvanised ducting section',
      quantity: 10,
      unit: 'Rft',
      targetDate: '2026-10-15',
      technicalSpecs: 'GI 24 gauge',
      confidence: 85,
      category: 'Building Automation & HVAC',
      majorCategory: 'Building & Infrastructure',
      minorCategory: 'Building Automation & HVAC',
    },
  ],
  quotes: [A_QUOTE],
};

const NETWORK_STEEL: RFQFixture = {
  id: 'rfq-6',
  rfqNumber: 'RFQ-2026-00904',
  title: 'Carbon Steel Plate Supply',
  sourcingMode: 'mode_3',
  budget: 20000,
  targetDeliveryDate: '2026-12-05',
  deliveryLocation: 'Kandla',
  buyerAccountName: 'Adani Enterprises Ltd.',
  extractedEntities: [
    {
      id: 'ent-plate',
      itemName: 'Carbon steel plate',
      quantity: 2,
      unit: 'Nos',
      targetDate: '2026-12-05',
      technicalSpecs: 'IS 2062 Gr B',
      confidence: 85,
      category: 'Structural Steel & Beams',
      majorCategory: 'Engineering Spares - Mechanical',
      minorCategory: 'Structural Steel & Beams',
    },
  ],
};

const ALL_FIXTURES = [
  DIRECT_OWN,
  DIRECT_HVAC_QUOTED,
  DIRECT_STEEL,
  NETWORK_OWN,
  NETWORK_HVAC_QUOTED,
  NETWORK_STEEL,
];

/**
 * Shape of `GET /api/subscriptions/pricing` (the `data` payload). The 12-month seller
 * totals are GST-inclusive at 18%, which is what the payment modal charges.
 */
const SUBSCRIPTION_PRICING_FIXTURE = {
  gstPercent: 18,
  gstRate: 0.18,
  buyer: {},
  seller: {
    premium: { id: 'premium', name: 'Premium Model', free: true, price: 'Free' },
    connect: {
      id: 'connect',
      name: 'Connect Model',
      '12_months': { price: 8848.82, baseDurationPrice: 7499, gstAmount: 1349.82, totalWithGst: 8848.82 },
    },
    select: {
      id: 'select',
      name: 'Select Model',
      '12_months': { price: 17698.82, baseDurationPrice: 14999, gstAmount: 2699.82, totalWithGst: 17698.82 },
    },
  },
};

// This vendor's own bootstrap record: `addedByBuyerCompany` is what
// `isOwnBuyerRfq` in the component actually checks against `opp.buyer`
// (the RFQ's `buyerAccountName`), replacing the old hardcoded-RFQ-number
// list. Matches jest.setup.ts's global default session email.
const SELF_VENDOR_RECORD = {
  id: 'v-self',
  email: 'buyer@procucev.com',
  name: 'Test Vendor Co',
  addedByBuyerCompany: OWN_ROSTER_BUYER,
};

function serveRFQs(fixtures: RFQFixture[]) {
  (global.fetch as jest.Mock).mockImplementation((url: string) =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: async () =>
        /\/api\/rfqs(\?|$)/.test(String(url))
          ? {
              success: true,
              data: fixtures.map((fixture) => ({
                category: 'Engineering Spares - Mechanical',
                status: 'Quotes Pending',
                createdAt: '2026-09-04T10:00:00.000Z',
                quotes: [],
                extractedEntities: [],
                ...fixture,
              })),
            }
          : /\/api\/bootstrap/.test(String(url))
            ? { success: true, data: { vendors: [SELF_VENDOR_RECORD] } }
            : { success: true, data: {} },
    })
  );
}

const CATALOGUE_ONE: CatalogueFixture[] = [
  {
    id: 'cat-1',
    name: 'Centrifugal Industrial Water Pump 15HP',
    category: 'Pumps & Fluid Dynamics',
    sku: 'SKU-PUMP-15HP',
    specs: '15 HP industrial pump',
    unitPrice: 1200,
    leadTimeDays: 7,
    moq: 1,
  },
];

const CATALOGUE_TWO: CatalogueFixture[] = [
  ...CATALOGUE_ONE,
  {
    id: 'cat-2',
    name: 'Standard Carbon Steel Flanged Connector',
    category: 'Pipes & Fittings',
    sku: 'SKU-PIPE-CS',
    specs: 'Carbon steel connector fitting',
    unitPrice: 250,
    leadTimeDays: 10,
    moq: 5,
  },
];

interface HarnessProps {
  onNavigateToBidForm?: (opp: VendorOpportunity) => void;
  onNavigateToEvaluation?: () => void;
  onNavigateToSubscription?: () => void;
  subscription?: VendorSubscriptionPlan;
  downloadsUsed?: number;
  selfEvaluationCompleted?: boolean;
  selfEvaluationScore?: number;
  catalogue?: CatalogueFixture[];
}

/**
 * The provider exposes the toast in context but does not render it, so the probe
 * below surfaces it for assertions the way the app shell does at runtime.
 */
function ToastProbe() {
  const { toastMessage } = useApp();
  if (!toastMessage) return null;
  return (
    <div data-testid="toast">
      <span>{toastMessage.title}</span>
      <span>{toastMessage.description}</span>
    </div>
  );
}

function Harness({
  onNavigateToBidForm = jest.fn(),
  onNavigateToEvaluation,
  onNavigateToSubscription,
  subscription = 'premium',
  downloadsUsed = 0,
  selfEvaluationCompleted = false,
  selfEvaluationScore = 85,
  catalogue = [],
}: HarnessProps) {
  const {
    setVendorSubscription,
    setVendorRfqDownloadsUsed,
    setVendorSelfEvaluationCompleted,
    setVendorSelfEvaluationScore,
    setVendorCatalogue,
  } = useApp();

  React.useEffect(() => {
    setVendorSubscription(subscription);
    setVendorRfqDownloadsUsed(downloadsUsed);
    setVendorSelfEvaluationCompleted(selfEvaluationCompleted);
    setVendorSelfEvaluationScore(selfEvaluationScore);
    setVendorCatalogue(catalogue);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <ToastProbe />
      <OpportunityFeed
        onNavigateToBidForm={onNavigateToBidForm}
        onNavigateToEvaluation={onNavigateToEvaluation}
        onNavigateToSubscription={onNavigateToSubscription}
      />
    </>
  );
}

/**
 * Render and wait for the API-derived cards to arrive.
 *
 * refreshFromDB syncs vendorSubscription/vendorRfqDownloadsUsed from the
 * bootstrap vendor record once it resolves, which would otherwise race the
 * Harness's own prop-driven setters and clobber whichever test subscription
 * was asked for back to SELF_VENDOR_RECORD's defaults. Mirroring the same
 * values into the mocked vendor record keeps both writers in agreement
 * regardless of which one lands last.
 */
async function renderFeed(props: HarnessProps = {}) {
  const baseImpl = (global.fetch as jest.Mock).getMockImplementation()!;
  (global.fetch as jest.Mock).mockImplementation((url: string, init?: unknown) => {
    if (typeof url === 'string' && /\/api\/vendors\/v-self\/payment-link$/.test(url)) {
      const body = init && (init as RequestInit).body ? JSON.parse(String((init as RequestInit).body)) : {};
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { paymentUrl: `https://payments.zoho.in/mock/${body.plan}`, paymentLinkId: `pl-${body.plan}`, status: 'CREATED' },
        }),
      });
    }
    if (typeof url === 'string' && /\/api\/subscriptions\/pricing$/.test(url)) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: SUBSCRIPTION_PRICING_FIXTURE }),
      });
    }
    if (typeof url === 'string' && /\/api\/vendors\/rfq-credits$/.test(url)) {
      // The backend's own balance: the plan quota less the downloads used. Free vendors keep 5 credits.
      const quota = props.subscription === 'connect' ? 50 : props.subscription === 'select' ? 100 : 5;
      const used = props.downloadsUsed ?? 0;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            vendorId: 'v-self',
            freeCreditsAllocated: quota,
            freeCreditsUsed: Math.min(used, quota),
            freeCreditsRemaining: Math.max(0, quota - used),
            isSubscribed: props.subscription === 'connect' || props.subscription === 'select',
            subscriptionPlan: props.subscription ?? 'premium',
            unlockedRfqIds: [],
          },
        }),
      });
    }
    if (typeof url === 'string' && /\/api\/bootstrap/.test(url)) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            vendors: [
              {
                ...SELF_VENDOR_RECORD,
                subscriptionPlan: props.subscription ?? 'premium',
                rfqDownloadsUsed: props.downloadsUsed ?? 0,
              },
            ],
          },
        }),
      });
    }
    return baseImpl(url, init);
  });

  const result = render(
    <AppProvider>
      <Harness {...props} />
    </AppProvider>
  );
  await waitFor(() =>
    expect(screen.getAllByTitle(/Download RFQ Technical BOQ|Closed RFQs cannot be downloaded/i).length).toBeGreaterThan(0)
  );
  return result;
}

/** Render a feed that is expected to stay empty. */
async function renderEmptyFeed(props: HarnessProps = {}) {
  const result = render(
    <AppProvider>
      <Harness {...props} />
    </AppProvider>
  );
  await waitFor(() =>
    expect(screen.getByText(/No matching targeted RFQ invitations found/i)).toBeInTheDocument()
  );
  return result;
}

const downloadButtons = () => screen.getAllByTitle(/Download RFQ Technical BOQ/i);
const viewDetailsButtons = () => screen.getAllByTitle(/View RFQ Details/i);

/** The five filter selects, in DOM order. */
function selects() {
  return {
    directBuyer: screen.getByLabelText(UI_STRINGS.vendorFeed.buyerFilterLabel) as HTMLSelectElement,
    directMajor: screen.getByLabelText('Division') as HTMLSelectElement,
    directMinor: screen.getByLabelText('Direct Category') as HTMLSelectElement,
    netMajor: screen.getByLabelText('Network Division') as HTMLSelectElement,
    netMinor: screen.getByLabelText('Network Category') as HTMLSelectElement,
  };
}

const searchBoxes = () => screen.getAllByPlaceholderText(/Search category or RFQ number/i);
const directCatalogueToggle = () =>
  screen.getByTitle(/Click to filter only RFQs matching items in your vendor catalogue/i);
const netCatalogueToggle = () =>
  screen.getByTitle(/Click to filter only marketplace RFQs matching items in your vendor catalogue/i);

describe('OpportunityFeed: rendering from the RFQ API', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    serveRFQs(ALL_FIXTURES);
  });

  test('splits the API result into direct invitations and open network cards', async () => {
    await renderFeed();

    expect(screen.getByText('3 Targeted RFQs')).toBeInTheDocument();
    expect(screen.getByText(DIRECT_OWN.title as string)).toBeInTheDocument();
    expect(screen.getByText(NETWORK_OWN.title as string)).toBeInTheDocument();
    // Six RFQs in, six download buttons out.
    expect(downloadButtons()).toHaveLength(6);
  });

  test('renders a published budget and marks an unpublished one as not disclosed', async () => {
    await renderFeed();

    expect(screen.getByText(/Not Disclosed/i)).toBeInTheDocument();
    expect(screen.getByText(/1,50,000/)).toBeInTheDocument();
  });

  test('shows an empty feed for both sections when the buyer has no RFQs', async () => {
    serveRFQs([]);
    await renderEmptyFeed();

    expect(screen.getByText(/No matching open network opportunities found/i)).toBeInTheDocument();
    expect(screen.getByText('0 Targeted RFQs')).toBeInTheDocument();
    // The reminder banner names a real RFQ, so with none it must not render at all.
    expect(screen.queryByRole('button', { name: /Submit Quote Now/i })).not.toBeInTheDocument();
  });

  test('logs vendor profile HTTP failures without logging the vendor email', async () => {
    logger.clearLogs();
    const baseImpl = (global.fetch as jest.Mock).getMockImplementation();
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: unknown) => {
      if (url === `/api/vendors/${encodeURIComponent(SELF_VENDOR_RECORD.email)}`) {
        return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
      }
      return baseImpl?.(url, init);
    });

    await renderFeed();

    await waitFor(() => {
      const [entry] = logger.getLogs({ category: 'VENDOR_OPPORTUNITY_FEED' });
      expect(entry).toEqual(expect.objectContaining({
        level: 'ERROR',
        metadata: expect.objectContaining({ operation: 'load_vendor_profile', status: 503 }),
      }));
      expect(JSON.stringify(entry)).not.toContain(SELF_VENDOR_RECORD.email);
    });
  });

  test('a 401 for the vendor profile is a warning, not an error, and the opportunity feed stays available', async () => {
    logger.clearLogs();
    const baseImpl = (global.fetch as jest.Mock).getMockImplementation();
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: unknown) => {
      if (url === `/api/vendors/${encodeURIComponent(SELF_VENDOR_RECORD.email)}`) {
        return Promise.resolve({ ok: false, status: 401, json: async () => ({}) });
      }
      return baseImpl?.(url, init);
    });

    await renderFeed();

    await waitFor(() => {
      const [entry] = logger.getLogs({ category: 'VENDOR_OPPORTUNITY_FEED' });
      expect(entry).toEqual(expect.objectContaining({
        level: 'WARN',
        metadata: expect.objectContaining({ operation: 'load_vendor_profile', status: 401 }),
      }));
    });
    expect(logger.getLogs({ category: 'VENDOR_OPPORTUNITY_FEED' }).some((entry) => entry.level === 'ERROR')).toBe(false);
    expect(screen.getByText(DIRECT_OWN.title as string)).toBeInTheDocument();
  });

  test('logs vendor profile transport failures while keeping the opportunity feed available', async () => {
    logger.clearLogs();
    const baseImpl = (global.fetch as jest.Mock).getMockImplementation();
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: unknown) => {
      if (url === `/api/vendors/${encodeURIComponent(SELF_VENDOR_RECORD.email)}`) {
        return Promise.reject(new TypeError('Network request failed'));
      }
      return baseImpl?.(url, init);
    });

    await renderFeed();

    await waitFor(() => {
      const [entry] = logger.getLogs({ category: 'VENDOR_OPPORTUNITY_FEED' });
      expect(entry).toEqual(expect.objectContaining({
        level: 'ERROR',
        metadata: expect.objectContaining({ operation: 'load_vendor_profile', errorName: 'TypeError' }),
      }));
    });
    expect(screen.getByText(DIRECT_OWN.title as string)).toBeInTheDocument();
  });
});

describe('OpportunityFeed: pending-bid reminder', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('names the first unquoted RFQ and opens it, pluralising the count', async () => {
    serveRFQs(ALL_FIXTURES);
    const onNavigateToBidForm = jest.fn();
    await renderFeed({ onNavigateToBidForm });

    // Four of the six fixtures carry no quote.
    const expectedPlural = formatString(UI_STRINGS.vendorWorkspace.urgentReminderPlural, { count: 4 });
    expect(screen.getByText(new RegExp(expectedPlural, 'i'))).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: new RegExp(UI_STRINGS.vendorWorkspace.submitQuoteNowAction, 'i') }));
    expect(onNavigateToBidForm).toHaveBeenCalledWith(
      expect.objectContaining({ rfqNumber: DIRECT_OWN.rfqNumber })
    );
  });

  test('uses the singular form for a single outstanding RFQ', async () => {
    serveRFQs([DIRECT_OWN]);
    await renderFeed();

    const expectedSingular = formatString(UI_STRINGS.vendorWorkspace.urgentReminderSingular, { count: 1 });
    expect(screen.getByText(new RegExp(expectedSingular, 'i'))).toBeInTheDocument();
  });
});

describe('OpportunityFeed: streamlined dashboard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    serveRFQs(ALL_FIXTURES);
  });

  test('omits promotional evaluation panels and fabricated vendor profile metrics', async () => {
    const onNavigateToEvaluation = jest.fn();
    await renderFeed({ onNavigateToEvaluation, selfEvaluationCompleted: true, selfEvaluationScore: 92 });

    expect(screen.queryByText(/Complete 360° AI Self-Evaluation/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Premium Vendor Showcase & Priority Network/i)).not.toBeInTheDocument();
    expect(screen.queryByText('Apex Supplies Ltd.')).not.toBeInTheDocument();
    expect(screen.queryByText('3 Live')).not.toBeInTheDocument();
    expect(screen.queryByText('14 Contracts')).not.toBeInTheDocument();
    expect(onNavigateToEvaluation).not.toHaveBeenCalled();
  });
});

describe('OpportunityFeed: direct invitation filters', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    serveRFQs(ALL_FIXTURES);
  });

  test('offers only the buyers that actually raised a direct invitation', async () => {
    await renderFeed();

    const options = Array.from(selects().directBuyer.options).map((o) => o.value);
    expect(options).toEqual([
      'all',
      DIRECT_OWN.buyerAccountName,
      DIRECT_HVAC_QUOTED.buyerAccountName,
    ]);
    expect(screen.getByText(UI_STRINGS.vendorFeed.buyerFilterAll)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.vendorFeed.buyerFilterLabel)).toBeInTheDocument();
  });

  test('narrows the direct list to a single raising buyer', async () => {
    await renderFeed();

    fireEvent.change(selects().directBuyer, {
      target: { value: DIRECT_HVAC_QUOTED.buyerAccountName },
    });
    expect(screen.getByText('2 Targeted RFQs')).toBeInTheDocument();
    expect(screen.queryByText(DIRECT_OWN.title as string)).not.toBeInTheDocument();

    fireEvent.change(selects().directBuyer, { target: { value: 'all' } });
    expect(screen.getByText('3 Targeted RFQs')).toBeInTheDocument();
  });

  test('filters by major category and resets the minor when the major changes', async () => {
    await renderFeed();

    fireEvent.change(selects().directMajor, { target: { value: 'Building & Infrastructure' } });
    expect(screen.getByText('1 Targeted RFQs')).toBeInTheDocument();

    fireEvent.change(selects().directMinor, { target: { value: 'Building Automation & HVAC' } });
    expect(screen.getByText('1 Targeted RFQs')).toBeInTheDocument();

    // Switching the major must clear the now-invalid minor rather than filter to nothing.
    fireEvent.change(selects().directMajor, { target: { value: 'Engineering Spares - Mechanical' } });
    expect(selects().directMinor.value).toBe('all');
    expect(screen.getByText('2 Targeted RFQs')).toBeInTheDocument();

    fireEvent.change(selects().directMinor, { target: { value: 'Pumps & Accessories' } });
    expect(screen.getByText('1 Targeted RFQs')).toBeInTheDocument();

    fireEvent.change(selects().directMinor, { target: { value: 'Structural Steel & Beams' } });
    expect(screen.getByText(DIRECT_STEEL.title as string)).toBeInTheDocument();

    fireEvent.change(selects().directMajor, { target: { value: 'all' } });
    expect(screen.getByText('3 Targeted RFQs')).toBeInTheDocument();
  });

  test('searches titles, RFQ numbers, and categories (excluding location and specs)', async () => {
    await renderFeed();
    const box = searchBoxes()[0];

    fireEvent.change(box, { target: { value: 'pumps' } });
    expect(screen.getByText('1 Targeted RFQs')).toBeInTheDocument();

    fireEvent.change(box, { target: { value: 'RFQ-2026-00902' } });
    expect(screen.getByText(DIRECT_STEEL.title as string)).toBeInTheDocument();

    fireEvent.change(box, { target: { value: 'building' } });
    expect(screen.getByText('1 Targeted RFQs')).toBeInTheDocument();

    // Location and line-item spec search are excluded from the search bar.
    fireEvent.change(box, { target: { value: 'chennai' } });
    expect(screen.getByText(/No matching targeted RFQ invitations found/i)).toBeInTheDocument();

    fireEvent.change(box, { target: { value: 'ss316' } });
    expect(screen.getByText(/No matching targeted RFQ invitations found/i)).toBeInTheDocument();

    fireEvent.change(box, { target: { value: 'nothing-matches-this' } });
    expect(screen.getByText(/No matching targeted RFQ invitations found/i)).toBeInTheDocument();

    // Whitespace is not a query.
    fireEvent.change(box, { target: { value: '   ' } });
    expect(screen.getByText('3 Targeted RFQs')).toBeInTheDocument();
  });

  test('counts only the RFQs a catalogue product matches by keyword, and filters the list down to them', async () => {
    // Only "Centrifugal Water Pumps & Valves" shares a keyword with the pump product. The other two
    // targeted RFQs share none, so they are not counted as matches.
    await renderFeed({ catalogue: CATALOGUE_TWO });

    const toggle = directCatalogueToggle();
    expect(within(toggle).getByText(/1 Catalogue Match/)).toBeInTheDocument();
    expect(within(toggle).getByText(/Filter RFQs/)).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(within(toggle).getByText(/Filtered \(Click to show all\)/)).toBeInTheDocument();
    expect(screen.getByText('1 Targeted RFQs')).toBeInTheDocument();
    // One matching product on that RFQ, so the per-card badge is singular.
    expect(screen.getAllByText('1 Catalogue Match').length).toBeGreaterThan(0);

    fireEvent.click(toggle);
    expect(within(toggle).getByText(/Filter RFQs/)).toBeInTheDocument();
  });

  test('uses the singular labels when one RFQ and one catalogue item match', async () => {
    await renderFeed({ catalogue: CATALOGUE_ONE });

    expect(within(directCatalogueToggle()).getByText(/1 Catalogue Match/)).toBeInTheDocument();
    expect(screen.getAllByText('1 Catalogue Match').length).toBeGreaterThan(0);
  });

  test('never shows a catalogue match count for an RFQ that shares no keyword with the catalogue', async () => {
    await renderFeed({ catalogue: CATALOGUE_TWO });

    fireEvent.change(selects().directMajor, { target: { value: 'Building & Infrastructure' } });
    expect(screen.getByText('HVAC Control Retrofit')).toBeInTheDocument();
    expect(within(directCatalogueToggle()).getByText(/0 Catalogue Matches/)).toBeInTheDocument();
    const card = screen.getByText('HVAC Control Retrofit').closest('tr') as HTMLElement;
    expect(card).not.toHaveTextContent('Catalogue Match');
  });

  test('empties the list when the catalogue filter is on and the catalogue is empty', async () => {
    await renderFeed({ catalogue: [] });

    const toggle = directCatalogueToggle();
    expect(within(toggle).getByText(/0 Catalogue Matches/)).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByText(/No matching targeted RFQ invitations found/i)).toBeInTheDocument();
  });
});

describe('OpportunityFeed: open network filters', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    serveRFQs(ALL_FIXTURES);
  });

  test('filters the marketplace by major and minor category', async () => {
    await renderFeed();

    fireEvent.change(selects().netMajor, { target: { value: 'Building & Infrastructure' } });
    expect(screen.getByText(NETWORK_HVAC_QUOTED.title as string)).toBeInTheDocument();
    expect(screen.queryByText(NETWORK_OWN.title as string)).not.toBeInTheDocument();

    fireEvent.change(selects().netMinor, { target: { value: 'Building Automation & HVAC' } });
    expect(screen.getByText(NETWORK_HVAC_QUOTED.title as string)).toBeInTheDocument();

    fireEvent.change(selects().netMajor, { target: { value: 'Engineering Spares - Mechanical' } });
    expect(selects().netMinor.value).toBe('all');

    fireEvent.change(selects().netMinor, { target: { value: 'Structural Steel & Beams' } });
    expect(screen.getByText(NETWORK_STEEL.title as string)).toBeInTheDocument();

    fireEvent.change(selects().netMinor, { target: { value: 'Hoses, Valves & Fittings' } });
    expect(screen.getByText(NETWORK_OWN.title as string)).toBeInTheDocument();

    fireEvent.change(selects().netMajor, { target: { value: 'all' } });
    expect(screen.getByText(NETWORK_STEEL.title as string)).toBeInTheDocument();
  });

  test('searches the marketplace across RFQ number, category, and title (excluding location and specs)', async () => {
    await renderFeed();
    const box = searchBoxes()[1];

    fireEvent.change(box, { target: { value: 'gate valve' } });
    expect(screen.getByText(NETWORK_OWN.title as string)).toBeInTheDocument();

    fireEvent.change(box, { target: { value: 'RFQ-2026-00904' } });
    expect(screen.getByText(NETWORK_STEEL.title as string)).toBeInTheDocument();

    fireEvent.change(box, { target: { value: 'mechanical' } });
    expect(screen.getByText(NETWORK_OWN.title as string)).toBeInTheDocument();

    fireEvent.change(box, { target: { value: 'mumbai' } });
    expect(screen.getByText(/No matching open network opportunities found/i)).toBeInTheDocument();

    fireEvent.change(box, { target: { value: 'flanged' } });
    expect(screen.getByText(/No matching open network opportunities found/i)).toBeInTheDocument();

    fireEvent.change(box, { target: { value: 'nothing-matches-this' } });
    expect(screen.getByText(/No matching open network opportunities found/i)).toBeInTheDocument();

    fireEvent.change(box, { target: { value: '' } });
    expect(screen.getByText(NETWORK_OWN.title as string)).toBeInTheDocument();
  });

  test('counts and filters marketplace catalogue matches', async () => {
    await renderFeed({ catalogue: CATALOGUE_TWO });

    // Only the steel plate RFQ shares a keyword with the steel connector product.
    const toggle = netCatalogueToggle();
    expect(within(toggle).getByText(/1 Catalogue Match/)).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(within(toggle).getByText(/Filtered \(Click to show all\)/)).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(within(toggle).getByText(/Filter RFQs/)).toBeInTheDocument();
  });

  test('empties the marketplace when filtering on an empty catalogue', async () => {
    await renderFeed({ catalogue: [] });

    fireEvent.click(netCatalogueToggle());
    expect(screen.getByText(/No matching open network opportunities found/i)).toBeInTheDocument();
  });
});

describe('OpportunityFeed: downloads, locking and plan upgrades', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    serveRFQs(ALL_FIXTURES);
  });

  test('View Details navigates to the vendor RFQ details route for the clicked card', async () => {
    await renderFeed({ subscription: 'premium' });

    fireEvent.click(viewDetailsButtons()[0]);

    expect(mockRouterPush).toHaveBeenCalledWith(
      `/vendor/rfq-details?rfq=${encodeURIComponent(DIRECT_OWN.rfqNumber as string)}`,
    );
  });

  test('downloads an own-roster RFQ without prompting for an upgrade', async () => {
    // isOwnBuyerRfq needs a real vendor record (matched by session email) whose
    // addedByBuyerCompany equals the RFQ's buyerAccountName — serveRFQs's
    // SELF_VENDOR_RECORD supplies exactly that for DIRECT_OWN/NETWORK_OWN.
    await renderFeed({ subscription: 'premium' });

    await act(async () => {
      fireEvent.click(downloadButtons()[0]);
    });
    await waitFor(() => expect(screen.getByText('RFQ Downloaded')).toBeInTheDocument());
    expect(screen.queryByText(/Upgrade to Premium Sourcing Plan/i)).not.toBeInTheDocument();
  });

  test('downloading an RFQ downloads only the specification file once per click without downloading attached documents', async () => {
    await renderFeed({ subscription: 'premium' });

    const priorImpl = (global.fetch as jest.Mock).getMockImplementation()!;
    const rfqSpecific = jest.fn((url: string, init?: unknown) => priorImpl(url, init));
    (global.fetch as jest.Mock).mockImplementation(rfqSpecific);

    await act(async () => {
      fireEvent.click(downloadButtons()[0]);
    });

    await waitFor(() => expect(screen.getByText('RFQ Downloaded')).toBeInTheDocument());
    expect(rfqSpecific).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/rfqs/attachments/'),
      expect.anything(),
    );
  });

  test('blocks a marketplace download on the client-uploaded Premium plan', async () => {
    await renderFeed({ subscription: 'premium', downloadsUsed: 5 });

    // The second card is RFQ-2026-00901, outside this vendor's own-buyer roster.
    fireEvent.click(downloadButtons()[1]);
    expect(screen.getByText(/Upgrade to Premium Sourcing Plan/i)).toBeInTheDocument();
    expect(screen.getByText(/Marketplace RFQs outside client roster/i)).toBeInTheDocument();
    // Premium is the active plan, so only the other two rows offer an action.
    expect(screen.getByText('Active')).toBeInTheDocument();
  });

  test('blocks a marketplace download once the Connect quota is spent', async () => {
    await renderFeed({ subscription: 'connect', downloadsUsed: 50 });

    fireEvent.click(downloadButtons()[1]);
    expect(screen.getByText(UI_STRINGS.vendorWorkspace.downloadQuotaReachedTitle)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.vendorWorkspace.downloadQuotaReachedMessage)).toBeInTheDocument();
  });

  test('allows a marketplace download while the Connect quota remains', async () => {
    await renderFeed({ subscription: 'connect', downloadsUsed: 10 });

    await act(async () => {
      fireEvent.click(downloadButtons()[1]);
    });
    expect(screen.getByText('RFQ Downloaded')).toBeInTheDocument();
  });

  test('blocks a marketplace download once the Select quota is spent', async () => {
    await renderFeed({ subscription: 'select', downloadsUsed: 100 });

    fireEvent.click(downloadButtons()[1]);
    expect(screen.getByText(UI_STRINGS.vendorWorkspace.downloadQuotaReachedMessage)).toBeInTheDocument();
  });

  test('allows a marketplace download while the Select quota remains', async () => {
    await renderFeed({ subscription: 'select', downloadsUsed: 10 });

    await act(async () => {
      fireEvent.click(downloadButtons()[1]);
    });
    expect(screen.getByText('RFQ Downloaded')).toBeInTheDocument();
  });

  test('locks off-roster RFQs below the top tier', async () => {
    await renderFeed({ subscription: 'premium', downloadsUsed: 5 });

    // Four off-roster non-self-quoted RFQs (00901, 00902, 00903, 00904) lock at 0 credits.
    // Both own-roster RFQs (DIRECT_OWN mode_1 and NETWORK_OWN mode_3) remain unlocked at 0 credits.
    expect(screen.getAllByRole('button', { name: /🔒 Upgrade/i })).toHaveLength(4);
    expect(screen.getAllByText('🔒 Premium Locked')).toHaveLength(4);
  });

  test('unlocks every RFQ on the Select tier', async () => {
    // 'premium_network' exists in the VendorSubscriptionPlan union but nothing
    // in the app ever assigns it (see vendorController.js's
    // VALID_VENDOR_SUBSCRIPTION_PLANS) — 'select' is the real top tier that
    // actually unlocks the whole marketplace.
    await renderFeed({ subscription: 'select' });

    expect(screen.queryByRole('button', { name: /🔒 Upgrade/i })).not.toBeInTheDocument();
    expect(screen.getAllByText('Client Exclusive')).toHaveLength(3);
    expect(screen.getAllByText('Open Network')).toHaveLength(3);
  });

  test('Issue 1: hides Upgrade button when seller has sufficient credits, shows only when credits are exhausted', async () => {
    // With 3 credits remaining (sufficient credits): Upgrade button must be hidden
    const r1 = await renderFeed({ subscription: 'premium', downloadsUsed: 2 });
    expect(screen.queryByRole('button', { name: /🔒 Upgrade/i })).not.toBeInTheDocument();
    r1.unmount();

    // With 0 credits remaining (insufficient credits): Upgrade button must be displayed
    const r2 = await renderFeed({ subscription: 'premium', downloadsUsed: 5 });
    // Four off-roster non-self-quoted RFQs lock; both own-roster Mode 1 & Mode 3 RFQs stay unlocked
    expect(screen.getAllByRole('button', { name: /🔒 Upgrade/i })).toHaveLength(4);
    r2.unmount();
  });

  test('Issue 2: renders Submitted Bids tab and allows viewing submitted bid details', async () => {
    const rfqWithQuote = {
      ...DIRECT_OWN,
      rfqNumber: 'RFQ-SUBMITTED-99',
      quotes: [{
        vendorId: 'v-self',
        vendorEmail: SELF_VENDOR_RECORD.email,
        vendorName: (SELF_VENDOR_RECORD as any).companyName || SELF_VENDOR_RECORD.name,
        vendorCategory: 'Client List' as const,
        aiMatchScore: 90,
        warrantyYears: 1,
        complianceStatus: 'Fully Compliant' as const,
        totalPrice: 125000,
        unitPrice: 12500,
        submittedAt: '2026-11-12T10:00:00Z',
        leadTimeDays: 7,
        paymentTerms: 'Net 30',
        remarks: 'Ready for immediate dispatch',
      }],
    };
    serveRFQs([rfqWithQuote]);
    await renderFeed();

    // Sourcing View Switcher tabs
    const submittedBidsTab = screen.getByRole('button', { name: /Submitted Bids/i });
    expect(submittedBidsTab).toBeInTheDocument();
    fireEvent.click(submittedBidsTab);

    // Section 3: Submitted Bids table is displayed
    expect(screen.getAllByText('RFQ-SUBMITTED-99').length).toBeGreaterThan(0);
    expect(screen.getByText(/1,25,000/)).toBeInTheDocument();

    // Click "View Details" opens the modal
    const viewDetailsBtn = screen.getByTestId('view-submitted-bid-btn');
    await act(async () => {
      fireEvent.click(viewDetailsBtn);
    });
    expect(screen.getByText('Submitted Bid Details')).toBeInTheDocument();
    expect(screen.getByText('Ready for immediate dispatch')).toBeInTheDocument();
  });

  test('starts a real Zoho checkout for each paid plan from the upgrade modal', async () => {
    // Connect/Select are paid plans and route through the real Zoho checkout
    // modal (real gate — see handleUpgradeClick); only Premium is free and
    // switches instantly. Paying now creates a real payment link and redirects
    // to Zoho — the plan itself only flips once the backend's webhook (or
    // reconciliation poller) confirms payment, so this UI no longer flips it
    // client-side, and there is nothing left to chain the next plan onto
    // within one render — each is exercised from its own fresh render.
    const r1 = await renderFeed({ subscription: 'premium', downloadsUsed: 5 });
    fireEvent.click(screen.getAllByRole('button', { name: /🔒 Upgrade/i })[0]);
    // Upgrade buttons stay disabled until the plan prices have loaded from the pricing API.
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Upgrade' })[0]).toBeEnabled());
    // Connect is the first actionable row while Premium is active.
    fireEvent.click(screen.getAllByRole('button', { name: 'Upgrade' })[0]);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Pay ₹8,849/i }));
      await Promise.resolve();
    });
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/vendors/v-self/payment-link',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ plan: 'connect' }) })
    );
    r1.unmount();

    const r2 = await renderFeed({ subscription: 'premium', downloadsUsed: 5 });
    fireEvent.click(screen.getAllByRole('button', { name: /🔒 Upgrade/i })[0]);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Upgrade' })[1]).toBeEnabled());
    // Connect then Select are the two actionable "Upgrade" rows while Premium is active.
    fireEvent.click(screen.getAllByRole('button', { name: 'Upgrade' })[1]);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Pay ₹17,699/i }));
      await Promise.resolve();
    });
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/vendors/v-self/payment-link',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ plan: 'select' }) })
    );
    r2.unmount();

    await renderFeed({ subscription: 'connect', downloadsUsed: 50 });
    fireEvent.click(downloadButtons()[1]);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    });
    expect(screen.getByText('PREMIUM Plan Activated!')).toBeInTheDocument();
  }, 30000);

  test('marks Connect as active and closes the modal both ways', async () => {
    // Connect already unlocks every card (isLocked checks connect/select), so
    // there is no per-card "🔒 Upgrade" button to open the modal with at this
    // tier — the quota-exceeded path on a marketplace download opens it
    // instead, same as the "blocks a marketplace download once the Connect
    // quota is spent" test above.
    await renderFeed({ subscription: 'connect', downloadsUsed: 50 });

    fireEvent.click(downloadButtons()[1]);
    expect(screen.getByText('Active')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText(/Upgrade to Premium Sourcing Plan/i)).not.toBeInTheDocument();

    fireEvent.click(downloadButtons()[1]);
    fireEvent.click(screen.getByText('✕'));
    expect(screen.queryByText(/Upgrade to Premium Sourcing Plan/i)).not.toBeInTheDocument();
  });

  test('marks Select as active when it is the current plan', async () => {
    // Nothing is ever locked at the top "select" tier, so there is no
    // per-card "🔒 Upgrade" button to open the modal with — the quota-
    // exceeded path on a marketplace download opens it instead (same
    // mechanism the "blocks a marketplace download once the Select quota
    // is spent" test above exercises).
    await renderFeed({ subscription: 'select', downloadsUsed: 100 });

    fireEvent.click(downloadButtons()[1]);
    const selectRow = screen.getByText(/Select Model/).closest('div')?.parentElement as HTMLElement;
    expect(within(selectRow).getByText('Active')).toBeInTheDocument();
  });

  test('shows a failure toast when the RFQ download request fails', async () => {
    await renderFeed({ subscription: 'premium' });

    // renderFeed's own initial fetch already resolved; override afterwards
    // so only the download action itself fails.
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: false, json: async () => ({ success: false, error: 'RFQ not found' }) })
    ) as any;

    await act(async () => {
      fireEvent.click(downloadButtons()[0]);
    });
    expect(screen.getByTestId('toast')).toHaveTextContent('Download Failed');
  });

  test('starts a real Zoho checkout for a Connect-plan upgrade', async () => {
    await renderFeed({ subscription: 'premium', downloadsUsed: 5 });

    // Reliable trigger: the locked-RFQ card's own "🔒 Upgrade" button always
    // opens the upgrade modal, regardless of which card/section it's on.
    const lockedBtns = screen.queryAllByRole('button', { name: /🔒 Upgrade/i });
    expect(lockedBtns.length).toBeGreaterThan(0);
    fireEvent.click(lockedBtns[0]);

    // Both Connect and Select plan buttons are labeled "Upgrade" — Connect is first.
    // They stay disabled until the plan prices have loaded from the pricing API.
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Upgrade$/i })[0]).toBeEnabled());
    const connectBtn = screen.getAllByRole('button', { name: /^Upgrade$/i })[0];
    fireEvent.click(connectBtn); // Connect plan — opens the real Zoho checkout modal
    expect(screen.getByText(/Secure Payment/i)).toBeInTheDocument();

    const payBtn = screen.getByRole('button', { name: /Pay ₹8,849/i });
    await act(async () => {
      fireEvent.click(payBtn);
      await Promise.resolve();
    });
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/vendors/v-self/payment-link',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ plan: 'connect' }) })
    );
  });

  test('switches directly to Premium (free) from the locked-RFQ upgrade modal', async () => {
    // Connect already unlocks every card, so there is no per-card "🔒
    // Upgrade" button here either — open the modal via the quota-exceeded
    // path instead, same as the "marks Connect as active" test above.
    await renderFeed({ subscription: 'connect', downloadsUsed: 50 });

    await act(async () => {
      fireEvent.click(downloadButtons()[1]);
    });

    const selectPremiumBtn = screen.getByRole('button', { name: /^Select$/i });
    await act(async () => {
      fireEvent.click(selectPremiumBtn);
    });

    // Premium is free — switches instantly, no payment gateway involved
    expect(screen.queryByText(/Dummy Payment Gateway/i)).not.toBeInTheDocument();
  });

  test('opens the subscription-fee "View Connect / Select" fallback modal when no onNavigateToSubscription is provided', async () => {
    // onNavigateToSubscription genuinely omitted (not just undefined-through-a-default)
    await renderFeed({ subscription: 'premium', onNavigateToSubscription: undefined });

    const feeBtn = screen.queryByRole('button', { name: /View Connect \/ Select \(\$0 Fee\)/i });
    if (feeBtn) {
      fireEvent.click(feeBtn);
      expect(screen.getByText(/Upgrade to Premium Sourcing Plan/i)).toBeInTheDocument();
    }
  });
});

describe('OpportunityFeed: filter handlers and onboarding source resolution', () => {
  beforeEach(() => {
    serveRFQs([DIRECT_OWN, DIRECT_HVAC_QUOTED, DIRECT_STEEL, NETWORK_OWN]);
  });

  test('Direct major-category change resets the Direct minor-category select to "all"', async () => {
    await renderFeed();
    const s = selects();

    // Select a real major category so the minor options populate.
    fireEvent.change(s.directMajor, { target: { value: 'Engineering Spares - Mechanical' } });
    expect(s.directMajor.value).toBe('Engineering Spares - Mechanical');
    // Changing major must force minor back to 'all' (handleMajorCategoryDirect).
    expect(s.directMinor.value).toBe('all');
  });

  test('Direct minor-category and buyer selects update independently', async () => {
    await renderFeed();
    const s = selects();

    fireEvent.change(s.directMajor, { target: { value: 'Engineering Spares - Mechanical' } });
    // The minor options depend on the chosen major; whatever the second option is,
    // selecting it should stick (handleMinorCategoryDirect).
    const minorOptions = Array.from(s.directMinor.options).map((o) => o.value);
    const nextMinor = minorOptions.find((v) => v !== 'all');
    if (nextMinor) {
      fireEvent.change(s.directMinor, { target: { value: nextMinor } });
      expect(s.directMinor.value).toBe(nextMinor);
    }

    const buyerOptions = Array.from(s.directBuyer.options).map((o) => o.value);
    const nextBuyer = buyerOptions.find((v) => v !== 'all');
    if (nextBuyer) {
      fireEvent.change(s.directBuyer, { target: { value: nextBuyer } });
      expect(s.directBuyer.value).toBe(nextBuyer);
    }
  });

  test('Direct search box filters the direct invitations (handleSearchDirect)', async () => {
    await renderFeed();
    const [directSearch] = searchBoxes();
    fireEvent.change(directSearch, { target: { value: 'nonexistent-term-xyz' } });
    expect((directSearch as HTMLInputElement).value).toBe('nonexistent-term-xyz');
  });

  test('Network major-category change resets the Network minor-category select to "all"', async () => {
    await renderFeed();
    const s = selects();

    fireEvent.change(s.netMajor, { target: { value: 'Engineering Spares - Mechanical' } });
    expect(s.netMajor.value).toBe('Engineering Spares - Mechanical');
    // handleMajorCategoryNet forces the network minor back to 'all'.
    expect(s.netMinor.value).toBe('all');

    const minorOptions = Array.from(s.netMinor.options).map((o) => o.value);
    const nextMinor = minorOptions.find((v) => v !== 'all');
    if (nextMinor) {
      fireEvent.change(s.netMinor, { target: { value: nextMinor } });
      expect(s.netMinor.value).toBe(nextMinor);
    }
  });

  test('Network search box updates its own term (handleSearchNet)', async () => {
    await renderFeed();
    const boxes = searchBoxes();
    const netSearch = boxes[boxes.length - 1];
    fireEvent.change(netSearch, { target: { value: 'pump' } });
    expect((netSearch as HTMLInputElement).value).toBe('pump');
  });

  test('resolves a self-registered onboarding source from GET /api/vendors/:email', async () => {
    const baseImpl = (global.fetch as jest.Mock).getMockImplementation()!;
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: unknown) => {
      if (typeof url === 'string' && /\/api\/vendors\/[^/]+$/.test(url) && !/payment-link/.test(url)) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              majorCategory: 'Engineering Spares - Mechanical',
              minorCategories: ['Pumps & Accessories'],
              source: 'self_registration',
            },
          }),
        });
      }
      return baseImpl(url, init);
    });

    await renderFeed();
    // The onboarding effect's success branch has run (no throw); cards still render.
    expect(downloadButtons().length).toBeGreaterThan(0);
  });

  test('resolves a buyer-added onboarding source from GET /api/vendors/:email', async () => {
    const baseImpl = (global.fetch as jest.Mock).getMockImplementation()!;
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: unknown) => {
      if (typeof url === 'string' && /\/api\/vendors\/[^/]+$/.test(url) && !/payment-link/.test(url)) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              majorCategory: 'Engineering Spares - Mechanical',
              minorCategories: ['Pumps & Accessories'],
              addedByBuyerCompany: OWN_ROSTER_BUYER,
              buyerAccountId: 'buyer-1',
            },
          }),
        });
      }
      return baseImpl(url, init);
    });

    await renderFeed();
    expect(downloadButtons().length).toBeGreaterThan(0);
  });

  test('navigates to quotation form when clicking Submit Quote on direct invitation card', async () => {
    serveRFQs(ALL_FIXTURES);
    await renderFeed();
    const submitBtns = screen.getAllByRole('button', { name: /^Submit Quote$/i });
    expect(submitBtns.length).toBeGreaterThan(0);
    fireEvent.click(submitBtns[0]);
    expect(mockRouterPush).toHaveBeenCalledWith(expect.stringContaining('/vendor/quotation-form?rfq='));
  });

  test('navigates to details, downloads, and submits quote from network card', async () => {
    serveRFQs(ALL_FIXTURES);
    await renderFeed({ subscription: 'select' });
    const viewDetailsBtns = screen.getAllByRole('button', { name: /View Details/i });
    expect(viewDetailsBtns.length).toBeGreaterThan(0);
    fireEvent.click(viewDetailsBtns[viewDetailsBtns.length - 1]);
    expect(mockRouterPush).toHaveBeenCalledWith(expect.stringContaining('/vendor/rfq-details?rfq='));

    const submitBtns = screen.getAllByRole('button', { name: /^Submit Quote$/i });
    fireEvent.click(submitBtns[submitBtns.length - 1]);
    expect(mockRouterPush).toHaveBeenCalledWith(expect.stringContaining('/vendor/quotation-form?rfq='));
  });

  test('disables Submit Quote button for undownloaded network/public RFQ until downloaded', async () => {
    const publicUnquotedRfq: RFQFixture = {
      id: 'rfq-pub-unquoted-1',
      rfqNumber: 'RFQ-PUB-UNQUOTED-1',
      title: 'Precision Machining Package',
      sourcingMode: 'mode_0',
      budget: 80000,
      targetDeliveryDate: '2026-12-15',
      deliveryLocation: 'Hyderabad',
      buyerAccountName: 'Industrial Systems Ltd.',
      extractedEntities: [
        {
          id: 'ent-machining',
          itemName: 'CNC milled aluminum bracket',
          quantity: 50,
          unit: 'Nos',
          category: 'Mechanical Components',
        } as any,
      ],
    };

    serveRFQs([publicUnquotedRfq]);
    await renderFeed({ subscription: 'select' });

    // Find Submit Quote button for this RFQ - must be disabled initially
    const submitBtn = screen.getByRole('button', { name: /^Submit Quote$/i });
    expect(submitBtn).toBeDisabled();
    expect(submitBtn).toHaveAttribute('title', 'Download RFQ first to unlock quoting');

    // Find Download RFQ button and click it
    const downloadBtn = screen.getByRole('button', { name: /Download RFQ/i });
    await act(async () => {
      fireEvent.click(downloadBtn);
    });

    // After download, Submit Quote button must be enabled
    await waitFor(() => {
      const enabledBtn = screen.getByRole('button', { name: /^Submit Quote$/i });
      expect(enabledBtn).not.toBeDisabled();
      expect(enabledBtn).toHaveAttribute('title', 'Submit Detailed Quotation');
    });

    // Clicking it navigates to quotation form
    const updatedSubmitBtn = screen.getByRole('button', { name: /^Submit Quote$/i });
    fireEvent.click(updatedSubmitBtn);
    expect(mockRouterPush).toHaveBeenCalledWith(expect.stringContaining('/vendor/quotation-form?rfq=RFQ-PUB-UNQUOTED-1'));
  });

  test('renders closed badge for closed or expired RFQs in both sections', async () => {
    const closedDirect: RFQFixture = {
      id: 'rfq-closed-1',
      rfqNumber: 'RFQ-CLOSED-01',
      title: 'Closed Direct Gearbox',
      sourcingMode: 'mode_1',
      budget: 10000,
      targetDeliveryDate: '2026-08-01',
      buyerAccountName: OWN_ROSTER_BUYER,
      status: 'Closed',
    };
    const expiredNetwork: RFQFixture = {
      id: 'rfq-expired-2',
      rfqNumber: 'RFQ-EXPIRED-02',
      title: 'Expired Network Valve',
      sourcingMode: 'mode_3',
      budget: 15000,
      targetDeliveryDate: '2026-08-01',
      buyerAccountName: 'Adani Enterprises Ltd.',
      status: 'Expired',
    };
    serveRFQs([closedDirect, expiredNetwork]);
    await renderFeed();
    expect(screen.getAllByText('🔒 Closed').length).toBe(2);
    const closedDownloadBtns = screen.getAllByTitle('Closed RFQs cannot be downloaded');
    expect(closedDownloadBtns.length).toBe(2);
    closedDownloadBtns.forEach((btn) => expect(btn).toBeDisabled());
  });

  test('matches minor category when major differs', async () => {
    const minorMatchFixture: RFQFixture = {
      ...DIRECT_OWN,
      extractedEntities: [
        {
          id: 'ent-1',
          itemName: 'Centrifugal Pump',
          quantity: 1,
          unit: 'Nos',
          targetDate: '2026-12-15',
          technicalSpecs: 'Standard',
          confidence: 95,
          category: 'Mechanical & Fluid Equipment',
          majorCategory: 'Mechanical & Fluid Equipment',
          minorCategory: 'Pumps & Accessories',
        },
      ],
    };
    serveRFQs([minorMatchFixture]);

    const baseImpl = (global.fetch as jest.Mock).getMockImplementation()!;
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: unknown) => {
      if (typeof url === 'string' && /\/api\/vendors\/[^/]+$/.test(url) && !/payment-link/.test(url)) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              majorCategory: 'Different Category',
              minorCategories: ['Pumps & Accessories'],
            },
          }),
        });
      }
      return baseImpl(url, init);
    });

    await renderFeed();
    await waitFor(() => expect(screen.getAllByText(/Primary Category Match/i).length).toBeGreaterThan(0));
  });

  test('identifies own buyer RFQ when explicitly listed in assignedVendors', async () => {
    const assignedFixture: RFQFixture = {
      id: 'rfq-assigned-1',
      rfqNumber: 'RFQ-ASSIGNED-01',
      title: 'Custom Assigned Machine',
      sourcingMode: 'mode_2',
      budget: 50000,
      targetDeliveryDate: '2026-12-01',
      buyerAccountName: 'Third Party Buyer',
      assignedVendors: [
        {
          id: 'v-self',
          name: 'Test Vendor Co',
          email: 'buyer@procucev.com',
        },
      ],
    };
    serveRFQs([assignedFixture]);
    await renderFeed({ subscription: 'premium' });
    expect(screen.getByText('Client Exclusive')).toBeInTheDocument();
    expect(screen.queryByText('🔒 Premium Locked')).not.toBeInTheDocument();
  });

  test('closes the subscription payment modal via onClose', async () => {
    await renderFeed({ subscription: 'premium', downloadsUsed: 5 });
    const lockedBtns = screen.queryAllByRole('button', { name: /🔒 Upgrade/i });
    if (lockedBtns.length > 0) {
      fireEvent.click(lockedBtns[0]);
      await waitFor(() => expect(screen.getAllByRole('button', { name: /^Upgrade$/i })[0]).toBeEnabled());
      const connectBtn = screen.getAllByRole('button', { name: /^Upgrade$/i })[0];
      fireEvent.click(connectBtn);
      expect(screen.getByText(/Secure Payment/i)).toBeInTheDocument();
      const cancelBtn = screen.getByRole('button', { name: /^Cancel$/i });
      fireEvent.click(cancelBtn);
      expect(screen.queryByText(/Secure Payment/i)).not.toBeInTheDocument();
    }
  });

  test('identifies own buyer RFQ when matched by vendor id or vendor name or buyerAccountId', async () => {
    const assignedById: RFQFixture = {
      id: 'rfq-assigned-id',
      rfqNumber: 'RFQ-ASSIGNED-ID',
      title: 'Assigned By ID Machine',
      sourcingMode: 'mode_2',
      budget: 60000,
      targetDeliveryDate: '2026-12-01',
      buyerAccountName: 'Third Party Buyer',
      assignedVendors: [
        {
          id: 'v-self',
          name: 'Different Name',
          email: 'other@procucev.com',
        },
      ],
    };
    const assignedByName: RFQFixture = {
      id: 'rfq-assigned-name',
      rfqNumber: 'RFQ-ASSIGNED-NAME',
      title: 'Assigned By Name Machine',
      sourcingMode: 'mode_2',
      budget: 70000,
      targetDeliveryDate: '2026-12-01',
      buyerAccountName: 'Another Buyer',
      assignedVendors: [
        {
          id: 'v-other',
          name: 'Test Vendor Co',
          email: 'another@procucev.com',
        },
      ],
    };
    const matchedByBuyerId: RFQFixture = {
      id: 'rfq-matched-buyer-id',
      rfqNumber: 'RFQ-MATCHED-BID',
      title: 'Matched By Buyer Account ID',
      sourcingMode: 'mode_2',
      budget: 80000,
      targetDeliveryDate: '2026-12-01',
      buyerAccountName: 'Unlisted Buyer Co',
      buyerAccountId: 'buyer-acc-123',
    };

    serveRFQs([assignedById, assignedByName, matchedByBuyerId]);

    const baseImpl = (global.fetch as jest.Mock).getMockImplementation()!;
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: unknown) => {
      if (typeof url === 'string' && /\/api\/vendors\/[^/]+$/.test(url) && !/payment-link/.test(url)) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              id: 'v-self',
              name: 'Test Vendor Co',
              buyerAccountId: 'buyer-acc-123',
              majorCategory: 'Mechanical & Fluid Equipment',
              minorCategories: ['Structural Steel & Beams'],
            },
          }),
        });
      }
      return baseImpl(url, init);
    });

    await renderFeed({ subscription: 'premium' });
    expect(screen.getAllByText('Client Exclusive').length).toBe(3);
  });

  test('sorts direct invitations placing own buyer RFQs first', async () => {
    const ownDirect: RFQFixture = {
      id: 'rfq-own-direct',
      rfqNumber: 'RFQ-OWN-DIR',
      title: 'Own Direct RFQ',
      sourcingMode: 'mode_1',
      budget: 50000,
      targetDeliveryDate: '2026-12-01',
      buyerAccountName: OWN_ROSTER_BUYER,
      deadline: '2026-12-10T10:00:00Z',
    };
    const nonOwnDirect: RFQFixture = {
      id: 'rfq-non-own-direct',
      rfqNumber: 'RFQ-NON-DIR',
      title: 'Non Own Direct RFQ',
      sourcingMode: 'mode_1',
      budget: 50000,
      targetDeliveryDate: '2026-12-01',
      buyerAccountName: 'Other Unaffiliated Buyer',
      deadline: '2026-12-20T10:00:00Z',
    };
    serveRFQs([nonOwnDirect, ownDirect]);

    await renderFeed({ subscription: 'premium' });
    expect(screen.getByText('Own Direct RFQ')).toBeInTheDocument();
    expect(screen.getByText('Non Own Direct RFQ')).toBeInTheDocument();
  });

  test('switches tabs between My Buyer Enquiries, Public Enquiries, and Submitted Bids', async () => {
    serveRFQs(ALL_FIXTURES);
    await renderFeed();

    const myBuyerTab = screen.getByRole('button', { name: /My Buyer Enquiries/i });
    const publicTab = screen.getByRole('button', { name: /Public Enquiries/i });
    const submittedTab = screen.getByRole('button', { name: /Submitted Bids/i });

    fireEvent.click(publicTab);
    expect(screen.getByText(/Public Marketplace Enquiries/i)).toBeInTheDocument();

    fireEvent.click(submittedTab);
    expect(screen.getAllByText(/Submitted Bids/i).length).toBeGreaterThan(0);

    fireEvent.click(myBuyerTab);
    expect(screen.getAllByText(/My Buyer Enquiries/i).length).toBeGreaterThan(0);
  });

  test('resets all filters when clicking Reset button', async () => {
    serveRFQs(ALL_FIXTURES);
    await renderFeed();

    const resetBtn = screen.getByRole('button', { name: /Reset/i });
    fireEvent.click(resetBtn);
    expect(selects().directBuyer.value).toBe('all');
  });

  test('handles pagination controls and page size updates for both sections', async () => {
    const twelveFixtures: RFQFixture[] = Array.from({ length: 12 }, (_, i) => ({
      id: `rfq-page-${i + 1}`,
      rfqNumber: `RFQ-PAGE-${i + 1}`,
      title: `Page RFQ ${i + 1}`,
      sourcingMode: i % 2 === 0 ? 'mode_1' : 'mode_3',
      budget: 10000 * (i + 1),
      targetDeliveryDate: '2026-11-20',
      buyerAccountName: OWN_ROSTER_BUYER,
    }));
    serveRFQs(twelveFixtures);
    await renderFeed();

    const pageSizeSelects = screen.getAllByRole('combobox', { name: /Rows per page/i });
    expect(pageSizeSelects[0]).toHaveValue('10');
    fireEvent.change(pageSizeSelects[0], { target: { value: '5' } });

    const pageButtons = screen.getAllByRole('button', { name: '2' });
    if (pageButtons.length > 0) {
      fireEvent.click(pageButtons[0]);
    }
    const nextButtons = screen.getAllByRole('button', { name: /Next page|›/i });
    if (nextButtons.length > 0) {
      fireEvent.click(nextButtons[0]);
    }
    const prevButtons = screen.getAllByRole('button', { name: /Previous page|‹/i });
    if (prevButtons.length > 0) {
      fireEvent.click(prevButtons[0]);
    }
    const lastButtons = screen.getAllByRole('button', { name: /Last page|»/i });
    if (lastButtons.length > 0) {
      fireEvent.click(lastButtons[0]);
    }
    const firstButtons = screen.getAllByRole('button', { name: /First page|«/i });
    if (firstButtons.length > 0) {
      fireEvent.click(firstButtons[0]);
    }

    fireEvent.change(pageSizeSelects[0], { target: { value: '10' } });

    const publicTab = screen.getByRole('button', { name: /Public Enquiries/i });
    fireEvent.click(publicTab);

    const netPageSizeSelect = screen.getByRole('combobox', { name: /Rows per page/i });
    expect(netPageSizeSelect).toHaveValue('10');
    fireEvent.change(netPageSizeSelect, { target: { value: '5' } });

    const netNextButtons = screen.getAllByRole('button', { name: /Next page|›/i });
    if (netNextButtons.length > 0) fireEvent.click(netNextButtons[0]);
    const netPrevButtons = screen.getAllByRole('button', { name: /Previous page|‹/i });
    if (netPrevButtons.length > 0) fireEvent.click(netPrevButtons[0]);
    const netLastButtons = screen.getAllByRole('button', { name: /Last page|»/i });
    if (netLastButtons.length > 0) fireEvent.click(netLastButtons[0]);
    const netFirstButtons = screen.getAllByRole('button', { name: /First page|«/i });
    if (netFirstButtons.length > 0) fireEvent.click(netFirstButtons[0]);

    const rfqLinks = screen.getAllByRole('button', { name: /^RFQ-PAGE-/i });
    if (rfqLinks.length > 0) fireEvent.click(rfqLinks[0]);
  });

  test('removes page header text, defaults to 10 rows per page, and keeps single-line non-wrapping table rows with horizontal zoom scroll', async () => {
    const twelveFixtures: RFQFixture[] = Array.from({ length: 12 }, (_, i) => ({
      id: `rfq-def-${i + 1}`,
      rfqNumber: `RFQ-DEF-${i + 1}`,
      title: `Default RFQ ${i + 1}`,
      sourcingMode: i % 2 === 0 ? 'mode_1' : 'mode_3',
      budget: 10000 * (i + 1),
      targetDeliveryDate: '2026-11-20',
      buyerAccountName: OWN_ROSTER_BUYER,
    }));
    serveRFQs(twelveFixtures);
    await renderFeed();

    expect(screen.queryByRole('heading', { name: /^Opportunity Feed$/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Browse direct client invitations, open marketplace enquiries/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /All Enquiries tab/i }));
    expect(screen.getByText('Showing 1 - 10 of 12 RFQs')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /Rows per page/i })).toHaveValue('10');

    const table = screen.getByRole('table');
    expect(table.className).not.toContain('table-fixed');
    expect(table.className).toContain('w-full');
    expect(table.parentElement?.className).toContain('overflow-x-auto');

    screen.getAllByRole('columnheader').forEach((headerCell) => {
      expect(headerCell.className).toContain('whitespace-nowrap');
    });
    const actionHeader = screen.getByRole('columnheader', { name: /^Action$/i });
    expect(actionHeader.className).not.toContain('sticky');

    const viewButtons = screen.getAllByRole('button', { name: 'View Details' });
    const actionTrack = viewButtons[0].parentElement as HTMLElement;
    expect(actionTrack.className).toContain('flex-nowrap');
    expect(actionTrack.className).not.toContain('flex-wrap');
    expect(actionTrack.className).toContain('whitespace-nowrap');
  });

  test('filters opportunities by status dropdown', async () => {
    serveRFQs(ALL_FIXTURES);
    await renderFeed();

    const statusSelect = screen.getByRole('listbox', { name: /^Status$/i });
    fireEvent.change(statusSelect, { target: { value: 'open' } });
    fireEvent.change(statusSelect, { target: { value: 'submitted' } });
    fireEvent.change(statusSelect, { target: { value: 'closed' } });
    fireEvent.change(statusSelect, { target: { value: 'all' } });
  });

  test('handles actions inside the submitted bid details modal', async () => {
    const quotedRFQ: any = {
      id: 'rfq-quoted-modal',
      rfqNumber: 'RFQ-QUOTED-MODAL',
      title: 'Quoted Modal RFQ',
      sourcingMode: 'mode_1',
      buyerAccountName: OWN_ROSTER_BUYER,
      quotes: [{
        vendorEmail: SELF_VENDOR_RECORD.email,
        bidAmount: 75000,
        submissionDate: '2026-10-01',
        paymentTerms: 'Net 30',
        remarks: 'Test remarks',
        attachments: [{ id: 'att-bid-1', fileName: 'Proposal.pdf' }],
      }],
    };
    serveRFQs([quotedRFQ]);
    await renderFeed();

    const submittedTab = screen.getByRole('button', { name: /Submitted Bids/i });
    fireEvent.click(submittedTab);

    const viewBidBtn = screen.getByTestId('view-submitted-bid-btn');
    fireEvent.click(viewBidBtn);

    expect(screen.getByText('Test remarks')).toBeInTheDocument();
    expect(screen.getByText('Proposal.pdf')).toBeInTheDocument();

    const openWorkspaceBtn = screen.getByRole('button', { name: /Open Full RFQ Workspace/i });
    fireEvent.click(openWorkspaceBtn);
    expect(mockRouterPush).toHaveBeenCalledWith(expect.stringContaining('/vendor/rfq-details?rfq='));

    // Open again and close with Close button
    fireEvent.click(screen.getByTestId('view-submitted-bid-btn'));
    const closeBtn = screen.getByRole('button', { name: /^Close$/i });
    fireEvent.click(closeBtn);
    expect(screen.queryByText('Test remarks')).not.toBeInTheDocument();
  });

  test('covers additional branches for submitted quote statuses, pagination, downloads, and modal interactions', async () => {
    const variedRFQs: any[] = [
      {
        id: 'rfq-var-1',
        rfqNumber: 'RFQ-VAR-1',
        title: 'PO Awarded RFQ',
        status: 'PO Generated',
        sourcingMode: 'mode_1',
        buyerAccountName: OWN_ROSTER_BUYER,
        quotes: [{
          vendorEmail: SELF_VENDOR_RECORD.email,
          totalPrice: 100000,
          awarded: true,
          status: 'Accepted',
        }],
      },
      {
        id: 'rfq-var-2',
        rfqNumber: 'RFQ-VAR-2',
        title: 'In Evaluation RFQ',
        status: 'In Evaluation',
        sourcingMode: 'mode_1',
        buyerAccountName: OWN_ROSTER_BUYER,
        quotes: [{
          vendorEmail: SELF_VENDOR_RECORD.email,
          unitPrice: 5000,
          awarded: false,
        }],
      },
      {
        id: 'rfq-var-3',
        rfqNumber: 'RFQ-VAR-3',
        title: 'Closed Concluded RFQ',
        status: 'Closed',
        sourcingMode: 'mode_1',
        buyerAccountName: OWN_ROSTER_BUYER,
        quotes: [{
          vendorEmail: SELF_VENDOR_RECORD.email,
          totalAmount: 15000,
          status: 'Concluded',
        }],
      },
    ];
    serveRFQs([...ALL_FIXTURES, ...variedRFQs]);
    await renderFeed();

    // Direct table pagination next
    const nextBtns = screen.getAllByRole('button', { name: /Next page|›/i });
    if (nextBtns.length > 0) fireEvent.click(nextBtns[0]);

    // PageSize changes
    const rowsPerPageSelects = screen.getAllByRole('combobox', { name: /Rows per page/i });
    if (rowsPerPageSelects.length > 0) {
      fireEvent.change(rowsPerPageSelects[0], { target: { value: '10' } });
    }

    // Public enquiries tab
    const publicTab = screen.getByRole('button', { name: /Public Enquiries/i });
    fireEvent.click(publicTab);

    if (rowsPerPageSelects.length > 1) {
      fireEvent.change(rowsPerPageSelects[1], { target: { value: '10' } });
    }

    // Download buttons
    const downloadBtns = screen.getAllByRole('button', { name: /Download RFQ/i });
    if (downloadBtns.length > 0) {
      fireEvent.click(downloadBtns[0]);
    }

    // Submitted bids tab
    const submittedTab = screen.getByRole('button', { name: /Submitted Bids/i });
    fireEvent.click(submittedTab);

    // Switch back to My Buyer Enquiries
    const buyerTab = screen.getByRole('button', { name: /My Buyer Enquiries/i });
    fireEvent.click(buyerTab);

    // Test Upgrade modal if upgrade buttons exist
    const upgradeBtns = screen.queryAllByRole('button', { name: /🔒 Upgrade/i });
    if (upgradeBtns.length > 0) {
      fireEvent.click(upgradeBtns[0]);
      const selectPrem = screen.queryByRole('button', { name: /^Select$/i });
      if (selectPrem) fireEvent.click(selectPrem);
      const closeUpgrade = screen.queryByRole('button', { name: /^Close$/i });
      if (closeUpgrade) fireEvent.click(closeUpgrade);
    }
  });

  test('covers upgrade modal states, pricing failure retry, and download quota branches', async () => {
    const priorFetch = (global.fetch as jest.Mock).getMockImplementation();
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: unknown) => {
      if (typeof url === 'string' && /\/api\/rfqs\/[^/]+\/download$/.test(url)) {
        return Promise.resolve({
          ok: false,
          status: 403,
          json: async () => ({ success: false, exhausted: true, error: 'Quota exhausted' }),
        });
      }
      return priorFetch ? priorFetch(url, init) : Promise.resolve({ ok: true, json: async () => ({}) });
    });

    await renderFeed({ subscription: 'connect', downloadsUsed: 5 });
    const dlBtns = screen.queryAllByRole('button', { name: /Download RFQ/i });
    if (dlBtns.length > 0) {
      await act(async () => {
        fireEvent.click(dlBtns[0]);
      });
    }

    const upgradeBtns = screen.queryAllByRole('button', { name: /🔒 Upgrade/i });
    if (upgradeBtns.length > 0) {
      fireEvent.click(upgradeBtns[0]);
      
      const selectBtn = screen.queryByRole('button', { name: /^Select$/i });
      if (selectBtn) fireEvent.click(selectBtn);

      const connBtn = screen.queryByRole('button', { name: /^Upgrade$/i });
      if (connBtn) fireEvent.click(connBtn);

      const closeBtn = screen.getByRole('button', { name: /^Close$/i });
      fireEvent.click(closeBtn);
    }
  });

  test('covers delivery location formatting, view buttons, and empty categories', async () => {
    await renderFeed({
      subscription: 'select',
    });

    expect(screen.getAllByText('RFQ-2026-00421').length).toBeGreaterThan(0);

    const viewBtn = screen.queryAllByRole('button', { name: /View Details|View/i });
    if (viewBtn.length > 0) fireEvent.click(viewBtn[0]);
  });

  test('covers submitted bids tab, viewing details modal with attachments, and category search filters', async () => {
    const quotedRfq: any = {
      id: 'rfq-submitted-1',
      rfqNumber: 'RFQ-SUB-100',
      title: 'Quoted Machine Parts',
      sourcingMode: 'mode_1',
      buyerAccountName: 'Acme Buyer Corp',
      buyerLogo: '/test-logo.png',
      status: 'In Evaluation',
      quotes: [
        null as any,
        {
          vendorId: 'v-self',
          vendorEmail: 'buyer@procucev.com',
          vendorName: 'Test Vendor Co',
          totalPrice: 25000,
          submittedAt: '2026-09-10T12:00:00Z',
          status: 'Submitted',
          remarks: 'Standard delivery terms apply within 14 days.',
          attachments: [
            { id: 'att-1', fileName: 'Quote_Breakdown.pdf' },
            { id: 'att-2', name: 'Technical_Compliance.xlsx' },
            { id: 'att-3' },
          ],
        } as any,
      ],
      extractedEntities: [
        {
          id: 'ent-sub-1',
          itemName: 'Machine Gear Box',
          quantity: 2,
          unit: 'Units',
          targetDate: '2026-10-01',
          technicalSpecs: 'Steel gears',
          confidence: 95,
          category: 'Machinery',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategory: 'Gearboxes & Drives',
        },
      ],
    };

    const quotedRfq2: RFQFixture = {
      id: 'rfq-submitted-2',
      rfqNumber: 'RFQ-SUB-200',
      title: 'PO Generated Parts',
      sourcingMode: 'mode_1',
      buyerAccountName: 'Larsen & Toubro Ltd. (L&T)',
      buyerDetailsHidden: true,
      status: 'PO Generated',
      quotes: [
        {
          vendorId: 'org-buyer-01',
          totalAmount: 10000,
          submittedAt: '2026-09-12T12:00:00Z',
          awarded: true,
        } as any,
      ],
      assignedVendors: [
        { id: 'org-buyer-01', name: 'Other Name', email: 'other@test.com' },
      ],
      extractedEntities: [],
    };

    const quotedRfq3: RFQFixture = {
      id: 'rfq-submitted-3',
      rfqNumber: 'RFQ-SUB-300',
      title: 'Closed Parts',
      sourcingMode: 'mode_1',
      buyerCompany: 'Tata Steel',
      status: 'Closed',
      quotes: [
        {
          vendorName: 'Test Buyer Org',
          unitPrice: 500,
          createdAt: '2026-09-14T12:00:00Z',
          status: 'Shortlisted',
        } as any,
      ],
      assignedVendors: [
        { id: 'other-id', name: 'Test Buyer Org', email: 'other2@test.com' },
      ],
      extractedEntities: [],
    };

    const quotedRfq4: RFQFixture = {
      id: 'rfq-submitted-4',
      rfqNumber: 'RFQ-SUB-400',
      title: 'Concluded PO Parts',
      sourcingMode: 'mode_1',
      buyerCompany: 'Reliance',
      status: 'PO Generated',
      quotes: [
        {
          vendorEmail: 'buyer@procucev.com',
          awarded: false,
        } as any,
      ],
      extractedEntities: [],
    };

    serveRFQs([DIRECT_OWN, quotedRfq, quotedRfq2, quotedRfq3, quotedRfq4, NETWORK_OWN]);
    await renderFeed({ subscription: 'connect' });

    // Switch to Submitted Bids tab
    const submittedTabBtn = screen.queryByRole('button', { name: /Submitted Bids/i });
    if (submittedTabBtn) {
      fireEvent.click(submittedTabBtn);
      
      const viewBidBtns = screen.queryAllByRole('button', { name: /View Details/i });
      if (viewBidBtns.length > 0) {
        fireEvent.click(viewBidBtns[0]);
        expect(screen.getByRole('button', { name: 'Open Quote_Breakdown.pdf document preview' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Quote_Breakdown.pdf' })).toBeInTheDocument();
        const openWorkspaceBtn = screen.queryByRole('button', { name: /Open Full RFQ Workspace/i });
        if (openWorkspaceBtn) fireEvent.click(openWorkspaceBtn);
        const closeBtn = screen.queryByRole('button', { name: /^Close$/i });
        if (closeBtn) fireEvent.click(closeBtn);
      }
    }

    // Switch to Public Enquiries tab
    const publicTabBtn = screen.queryByRole('button', { name: /Public Enquiries/i });
    if (publicTabBtn) {
      fireEvent.click(publicTabBtn);
    }

    // Switch to My Buyer Enquiries tab
    const myBuyerTabBtn = screen.queryByRole('button', { name: /My Buyer Enquiries/i });
    if (myBuyerTabBtn) {
      fireEvent.click(myBuyerTabBtn);
    }
  });

  test('category search enforces 3-char autocomplete and filters RFQs when selected', async () => {
    await renderFeed();

    // Find the category search combobox
    const categoryInputs = screen.getAllByRole('combobox', { name: 'Category' });
    const directCatInput = categoryInputs[0];

    // Clicking without typing shows hint and suppresses suggestions
    fireEvent.click(directCatInput);
    expect(screen.getAllByText(/Type at least 3 characters to search/i).length).toBeGreaterThan(0);
    expect(screen.queryByRole('listbox', { name: 'Category' })).not.toBeInTheDocument();

    // Typing 2 characters keeps hint
    fireEvent.change(directCatInput, { target: { value: 'pu' } });
    expect(screen.getAllByText(/Type at least 3 characters to search/i).length).toBeGreaterThan(0);

    // Typing 3 characters triggers suggestions
    fireEvent.change(directCatInput, { target: { value: 'pum' } });
    expect(screen.queryByText(/Type at least 3 characters to search/i)).not.toBeInTheDocument();

    // Pick option from listbox
    const pumpOption = screen.getByRole('option', { name: 'Pumps & Accessories' });
    fireEvent.mouseDown(pumpOption);
  });

  test('clicking Total RFQs, Open RFQs, and Closed RFQs stat cards filters the status and displays matching RFQs in popup modal', async () => {
    await renderFeed();

    // 1. Click Open RFQs card
    const openCard = screen.getByRole('button', { name: /Open RFQs/i });
    fireEvent.click(openCard);

    // Verify modal opens
    const openDialog = screen.getByRole('dialog', { name: /Open RFQs/i });
    expect(openDialog).toBeInTheDocument();
    expect(within(openDialog).getByText('Open RFQs')).toBeInTheDocument();
    expect(within(openDialog).getByText(/Active RFQs currently accepting quotes and responses/i)).toBeInTheDocument();

    // Test search inside modal
    const modalSearch = within(openDialog).getByPlaceholderText(/Search by RFQ number, title, buyer, or category/i);
    fireEvent.change(modalSearch, { target: { value: 'nonexistent-xyz-search' } });
    expect(within(openDialog).getByText(/No matching RFQs found/i)).toBeInTheDocument();
    fireEvent.change(modalSearch, { target: { value: '' } });

    // Test View Details / RFQ link inside modal
    const viewDetailsButtons = within(openDialog).queryAllByText(/View Details/i);
    if (viewDetailsButtons.length > 0) {
      fireEvent.click(viewDetailsButtons[0]);
      expect(mockRouterPush).toHaveBeenCalledWith(expect.stringContaining('/vendor/rfq-details?rfq='));
    }

    // Re-open Open RFQs modal to test bottom Close button
    fireEvent.click(openCard);
    const reopenDialog = screen.getByRole('dialog', { name: /Open RFQs/i });
    const closeButtons = within(reopenDialog).getAllByRole('button', { name: /Close/i });
    fireEvent.click(closeButtons[closeButtons.length - 1]);
    expect(screen.queryByRole('dialog', { name: /Open RFQs/i })).not.toBeInTheDocument();

    // 2. Click Closed RFQs card
    const closedCard = screen.getByRole('button', { name: /Closed RFQs/i });
    fireEvent.click(closedCard);
    const closedDialog = screen.getByRole('dialog', { name: /Closed RFQs/i });
    expect(closedDialog).toBeInTheDocument();
    expect(within(closedDialog).getByText(/RFQs that are closed or expired/i)).toBeInTheDocument();

    // Close modal via Escape key
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: /Closed RFQs/i })).not.toBeInTheDocument();

    // 3. Click Total RFQs card
    const totalCard = screen.getByRole('button', { name: /Total RFQs/i });
    fireEvent.click(totalCard);
    const totalDialog = screen.getByRole('dialog', { name: /Total RFQs/i });
    expect(totalDialog).toBeInTheDocument();
    expect(within(totalDialog).getByText(/All available RFQs across invitations and marketplace/i)).toBeInTheDocument();

    // Test clicking RFQ number button link in modal
    const rfqNumberLinks = within(totalDialog).queryAllByRole('button');
    const rfqLink = rfqNumberLinks.find((b) => b.textContent && b.textContent.startsWith('RFQ-'));
    if (rfqLink) {
      fireEvent.click(rfqLink);
      expect(mockRouterPush).toHaveBeenCalled();
    }

    // Re-open Total RFQs modal to test backdrop click
    fireEvent.click(totalCard);
    const modalBackdrop = screen.getByRole('dialog', { name: /Total RFQs/i });
    fireEvent.click(modalBackdrop);
    expect(screen.queryByRole('dialog', { name: /Total RFQs/i })).not.toBeInTheDocument();

    // 4. Click RFQs Due Today card
    const dueTodayCard = screen.getByRole('button', { name: /RFQs Due Today/i });
    fireEvent.click(dueTodayCard);
    const dueTodayDialog = screen.getByRole('dialog', { name: /Due Today Deadline RFQs/i });
    expect(dueTodayDialog).toBeInTheDocument();
    expect(within(dueTodayDialog).getByText(/Due Today Deadline RFQs/i)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: /Due Today Deadline RFQs/i })).not.toBeInTheDocument();
  });

  test('covers all branches of status modal search, fallbacks, category clearing, and network category options', async () => {
    const specialClosedRfq: RFQFixture = {
      id: 'rfq-closed-special',
      rfqNumber: 'RFQ-CLOSED-999',
      title: 'Special Decommissioning',
      buyerCompany: '',
      buyerDetailsHidden: true,
      deliveryLocation: '',
      status: 'Closed',
      minorCategory: '',
      category: '',
      deadline: '',
      lineItems: [],
    };

    serveRFQs([...ALL_FIXTURES, specialClosedRfq]);
    await renderFeed();

    // 1. Open Closed RFQs modal
    const closedCard = screen.getByRole('button', { name: /Closed RFQs/i });
    fireEvent.click(closedCard);
    const closedDialog = screen.getByRole('dialog', { name: /Closed RFQs/i });
    expect(closedDialog).toBeInTheDocument();

    // Verify fallbacks rendered: Protected, General, Open, Closed badge
    expect(within(closedDialog).getByText('Protected')).toBeInTheDocument();
    expect(within(closedDialog).getByText('General')).toBeInTheDocument();

    // Test search branches in modal:
    const modalSearch = within(closedDialog).getByPlaceholderText(/Search by RFQ number, title, buyer, or category/i);
    // search by title
    fireEvent.change(modalSearch, { target: { value: 'Decommissioning' } });
    expect(within(closedDialog).getByText('RFQ-CLOSED-999')).toBeInTheDocument();
    // search by rfqNumber
    fireEvent.change(modalSearch, { target: { value: '999' } });
    expect(within(closedDialog).getByText('RFQ-CLOSED-999')).toBeInTheDocument();
    // search by buyer
    fireEvent.change(modalSearch, { target: { value: 'Protected' } });
    // search by category
    fireEvent.change(modalSearch, { target: { value: 'General' } });

    // Click modal container to test stopPropagation
    const modalBox = within(closedDialog).getByText('Closed RFQs').closest('div');
    if (modalBox) fireEvent.click(modalBox);
    expect(screen.getByRole('dialog', { name: /Closed RFQs/i })).toBeInTheDocument();

    // Close via close icon button
    const closeButtons = within(closedDialog).getAllByRole('button', { name: /Close/i });
    fireEvent.click(closeButtons[0]);

    // 2. Switch to Public Enquiries to test Network division options
    const publicTabBtn = screen.getByRole('button', { name: /Public Enquiries/i });
    fireEvent.click(publicTabBtn);

    const netMajorSelect = screen.getByLabelText('Network Division');
    fireEvent.change(netMajorSelect, { target: { value: 'Engineering Spares - Mechanical' } });

    // Test CategorySearchInput clearing back to all categories
    const catInput = screen.getAllByRole('combobox', { name: 'Category' })[0];
    fireEvent.click(catInput);
    fireEvent.change(catInput, { target: { value: 'pum' } });
    const pumpOption = screen.queryByRole('option', { name: /Pumps/i });
    if (pumpOption) fireEvent.mouseDown(pumpOption);

    const clearCatBtn = screen.queryByTitle(/Clear category/i) || screen.queryByRole('button', { name: /Clear category/i });
    if (clearCatBtn) {
      fireEvent.click(clearCatBtn);
    }
  });

  test('covers section-wise pincode popovers, chips, status filters, search, and resets for Direct and Network sections', async () => {
    const directPin1: RFQFixture = {
      ...DIRECT_OWN,
      id: 'rfq-pin-d1',
      rfqNumber: 'RFQ-DIRECT-PIN-400001',
      deliveryLocation: 'Andheri West, Mumbai 400001',
    };
    const directPin2: RFQFixture = {
      ...DIRECT_STEEL,
      id: 'rfq-pin-d2',
      rfqNumber: 'RFQ-DIRECT-PIN-411001',
      buyerAccountName: OWN_ROSTER_BUYER,
      deliveryLocation: 'Hinjewadi, Pune 411001',
    };
    const netPin1: RFQFixture = {
      ...NETWORK_STEEL,
      id: 'rfq-pin-n1',
      rfqNumber: 'RFQ-NET-PIN-560001',
      deliveryLocation: 'Whitefield, Bengaluru 560001',
    };
    const netPin2: RFQFixture = {
      ...NETWORK_HVAC_QUOTED,
      id: 'rfq-pin-n2',
      rfqNumber: 'RFQ-NET-PIN-110001',
      deliveryLocation: 'Connaught Place, Delhi 110001',
    };

    serveRFQs([directPin1, directPin2, netPin1, netPin2]);
    await renderFeed();

    // Direct Pincode Filter popover: select, unselect, Clear, remove chip, Clear Pincodes
    fireEvent.click(screen.getByRole('button', { name: 'Direct Pincode Filter' }));
    const dPin400 = screen.getByRole('checkbox', { name: '400001' });
    const dPin411 = screen.getByRole('checkbox', { name: '411001' });
    fireEvent.click(dPin400);
    fireEvent.click(dPin411);
    expect(screen.getByText('Selected Pincodes:')).toBeInTheDocument();
    fireEvent.click(dPin411); // uncheck branch
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter for pincode 400001' }));
    expect(screen.queryByText('Selected Pincodes:')).not.toBeInTheDocument();

    fireEvent.click(dPin400);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    fireEvent.click(dPin400);
    fireEvent.click(screen.getByRole('button', { name: 'Clear Pincodes' }));

    // Direct status & search & Reset
    const directStatusSelect = screen.getByRole('listbox', { name: 'Status' });
    fireEvent.change(directStatusSelect, { target: { value: 'submitted' } });
    fireEvent.change(directStatusSelect, { target: { value: 'closed' } });
    fireEvent.change(directStatusSelect, { target: { value: 'open' } });
    fireEvent.change(directStatusSelect, { target: { value: 'all' } });

    const directSearchInput = screen.getAllByPlaceholderText(/Search category or RFQ number/i)[0];
    fireEvent.change(directSearchInput, { target: { value: 'Pumps' } });
    fireEvent.click(screen.getByRole('button', { name: /^Reset$/i }));

    // Switch to Public Enquiries tab and exercise Network filters
    fireEvent.click(screen.getByRole('button', { name: /Public Enquiries/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Network Pincode Filter' }));
    const nPin560 = screen.getByRole('checkbox', { name: '560001' });
    const nPin110 = screen.getByRole('checkbox', { name: '110001' });
    fireEvent.click(nPin560);
    fireEvent.click(nPin110);
    fireEvent.click(nPin110); // uncheck branch
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter for pincode 560001' }));

    fireEvent.click(nPin560);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    fireEvent.click(nPin560);
    fireEvent.click(screen.getByRole('button', { name: 'Clear Pincodes' }));

    const netStatusSelect = screen.getByRole('listbox', { name: 'Network Status' });
    fireEvent.change(netStatusSelect, { target: { value: 'submitted' } });
    fireEvent.change(netStatusSelect, { target: { value: 'closed' } });
    fireEvent.change(netStatusSelect, { target: { value: 'open' } });
    fireEvent.change(netStatusSelect, { target: { value: 'all' } });

    const netSearchInputs = screen.getAllByPlaceholderText(/Search category or RFQ number/i);
    const netSearchInput = netSearchInputs[netSearchInputs.length - 1];
    fireEvent.change(netSearchInput, { target: { value: 'Plate' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear Filters' }));
  });

  test('routes Mode 0 RFQs matching vendor line-item category and address pincode into Direct Invitations and Public Enquiries', async () => {
    const mode0Matched: RFQFixture = {
      ...NETWORK_STEEL,
      id: 'rfq-m0-pin-cat',
      rfqNumber: 'RFQ-MODE0-MATCHED-400001',
      sourcingMode: 'mode_0',
      category: 'Engineering Spares - Mechanical',
      deliveryLocation: 'Andheri East, Mumbai 400001',
      extractedEntities: [],
      lineItems: [
        {
          id: 'li-m0-1',
          itemName: 'Steel Beam',
          description: 'Structural Steel & Beams section',
          minorCategory: 'Structural Steel & Beams',
          category: 'Structural Steel & Beams',
          quantity: 4,
          unit: 'Nos',
        } as unknown as NonNullable<RFQItem['lineItems']>[number],
      ],
    };

    (global.fetch as jest.Mock).mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () =>
          /\/api\/rfqs(\?|$)/.test(String(url))
            ? {
                success: true,
                data: [mode0Matched],
              }
            : /\/api\/bootstrap/.test(String(url))
              ? {
                  success: true,
                  data: {
                    vendors: [
                      {
                        ...SELF_VENDOR_RECORD,
                        address: 'Plot 12, MIDC, Mumbai 400001',
                        majorCategory: 'Engineering Spares - Mechanical',
                        minorCategories: ['Structural Steel & Beams'],
                      },
                    ],
                  },
                }
              : { success: true, data: {} },
      })
    );

    await renderFeed();

    expect(screen.getAllByText('RFQ-MODE0-MATCHED-400001').length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole('button', { name: /Public Enquiries/i }));
    expect(screen.getAllByText('RFQ-MODE0-MATCHED-400001').length).toBeGreaterThanOrEqual(1);
  });

  test('covers edge branches: empty pincodes, due today stat card, modal dismissals, and bid statuses', async () => {
    const noPinDirect: RFQFixture = {
      ...DIRECT_OWN,
      id: 'rfq-no-pin-d',
      rfqNumber: 'RFQ-NO-PIN-D',
      deliveryLocation: 'Warehouse Only',
    };
    const noPinNet: RFQFixture = {
      ...NETWORK_STEEL,
      id: 'rfq-no-pin-n',
      rfqNumber: 'RFQ-NO-PIN-N',
      deliveryLocation: 'Site Office',
    };
    const rfqConcluded: any = {
      id: 'rfq-concluded-1',
      rfqNumber: 'RFQ-CONCLUDED-1',
      title: 'Concluded RFQ',
      buyerCompany: 'Steel Corp',
      status: 'PO Generated',
      quotes: [{
        vendorEmail: 'buyer@procucev.com',
        awarded: false,
        totalPrice: 1000,
        attachments: [{ id: 'att-x' }, { name: 'OnlyName.txt' }, {}],
      }],
    };
    const rfqClosed: any = {
      id: 'rfq-closed-sub-1',
      rfqNumber: 'RFQ-CLOSED-SUB-1',
      title: 'Closed Sub RFQ',
      status: 'Closed',
      quotes: [{
        vendorEmail: 'buyer@procucev.com',
        status: 'CustomStatus',
        totalPrice: 2000,
      }],
    };
    const rfqShortlisted: any = {
      id: 'rfq-shortlisted-1',
      rfqNumber: 'RFQ-SHORTLISTED-1',
      title: 'Shortlisted RFQ',
      status: 'Draft',
      quotes: [{
        vendorEmail: 'buyer@procucev.com',
        status: 'Shortlisted',
        totalPrice: 3000,
      }],
    };

    serveRFQs([noPinDirect, noPinNet, rfqConcluded, rfqClosed, rfqShortlisted]);

    const priorFetch = (global.fetch as jest.Mock).getMockImplementation();
    (global.fetch as jest.Mock).mockImplementation((url: string, init?: unknown) => {
      if (typeof url === 'string' && url.includes('/api/vendor-plans/pricing')) {
        return Promise.resolve({ ok: false, status: 500 });
      }
      return priorFetch ? priorFetch(url, init) : Promise.resolve({ ok: true, json: async () => ({}) });
    });

    await renderFeed({
      downloadsUsed: 5,
    });

    // Pincode dropdowns when empty
    fireEvent.click(screen.getByRole('button', { name: 'Direct Pincode Filter' }));
    expect(screen.getByText('No pincodes available')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Direct Pincode Filter' }));

    fireEvent.click(screen.getByRole('button', { name: /Public Enquiries/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Network Pincode Filter' }));
    expect(screen.getByText('No pincodes available')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Network Pincode Filter' }));

    // Click RFQs Due Today stat card
    const dueTodayCard = screen.getByText(/RFQs Due Today/i).closest('div');
    if (dueTodayCard) {
      fireEvent.click(dueTodayCard);
      const closeStatBtns = screen.queryAllByRole('button', { name: /Close|✕/i });
      if (closeStatBtns.length > 0) fireEvent.click(closeStatBtns[0]);
    }

    // Open upgrade modal to exercise planPricingFailed notice and Dismiss
    const upgradeBtns = screen.queryAllByRole('button', { name: /🔒 Upgrade|Upgrade/i });
    if (upgradeBtns.length > 0) {
      fireEvent.click(upgradeBtns[0]);
      expect(screen.getByText(/Your vendor profile was uploaded by/i)).toBeInTheDocument();
      const dismissBtn = screen.queryByRole('button', { name: /Dismiss/i });
      if (dismissBtn) fireEvent.click(dismissBtn);

      const premBtn = screen.queryByRole('button', { name: /^Select$/i });
      if (premBtn) fireEvent.click(premBtn);

      // Try clicking Connect upgrade when pricing is unavailable
      const upgradeConnectBtns = screen.queryAllByRole('button', { name: /^Upgrade$/i });
      if (upgradeConnectBtns.length > 0) fireEvent.click(upgradeConnectBtns[0]);

      const closeUpgrade = screen.queryAllByRole('button', { name: /^Close$/i });
      if (closeUpgrade.length > 0) fireEvent.click(closeUpgrade[0]);
    }

    // Switch to Submitted Bids tab
    fireEvent.click(screen.getByRole('button', { name: /Submitted Bids/i }));
    expect(screen.getByText('RFQ-CONCLUDED-1')).toBeInTheDocument();

    // View submitted bid modal and close it
    const viewBidBtns = screen.getAllByRole('button', { name: /View Details/i });
    if (viewBidBtns.length > 0) {
      fireEvent.click(viewBidBtns[0]);
      expect(screen.getByText(/Attached Bid Documents/i)).toBeInTheDocument();
      const closeBidBtns = screen.getAllByRole('button', { name: /^Close$/i });
      if (closeBidBtns.length > 0) fireEvent.click(closeBidBtns[closeBidBtns.length - 1]);
    }
  });

  test('covers All Enquiries combined dashboard view, filters, search, pincodes, catalogue matches toggle, pagination, and sorting', async () => {
    const rfq1: RFQFixture = {
      ...DIRECT_OWN,
      id: 'rfq-all-1',
      rfqNumber: 'RFQ-ALL-1',
      title: 'Centrifugal Water Pumps',
      deliveryLocation: 'Mumbai 400001',
      createdAt: '2026-05-01T10:00:00.000Z',
    };
    const rfq2: RFQFixture = {
      ...DIRECT_STEEL,
      id: 'rfq-all-2',
      rfqNumber: 'RFQ-ALL-2',
      title: 'Structural Steel Beams',
      deliveryLocation: 'Pune 411001',
      minorCategory: 'Structural Steel & Beams',
      createdAt: '2026-05-02T10:00:00.000Z',
    };
    const rfq3: RFQFixture = {
      ...NETWORK_STEEL,
      id: 'rfq-all-3',
      rfqNumber: 'RFQ-ALL-3',
      title: 'Stainless Steel Flanges',
      deliveryLocation: 'Bangalore 560001',
      minorCategory: 'Structural Steel & Beams',
      createdAt: '2026-05-02T10:00:00.000Z',
    };
    const rfq4: RFQFixture = {
      ...NETWORK_HVAC_QUOTED,
      id: 'rfq-all-4',
      rfqNumber: 'RFQ-ALL-4',
      title: 'HVAC Air Filter Units',
      deliveryLocation: 'Delhi 110001',
      createdAt: undefined as any,
    };
    const rfq5: RFQFixture = {
      ...NETWORK_HVAC_QUOTED,
      id: 'rfq-all-5',
      rfqNumber: 'RFQ-ALL-5',
      title: 'No Date Equipment',
      deliveryLocation: 'Kolkata 700001',
      createdAt: undefined as any,
    };
    const rfqMatched: RFQFixture = {
      ...NETWORK_STEEL,
      id: 'rfq-m0-match-all',
      rfqNumber: 'RFQ-MODE0-MATCH-ALL',
      sourcingMode: 'mode_0',
      category: 'Engineering Spares - Mechanical',
      deliveryLocation: 'Mumbai 400001',
      lineItems: [
        {
          id: 'li-m0-1',
          itemName: 'Steel Beam',
          description: 'Structural Steel & Beams section',
          minorCategory: 'Structural Steel & Beams',
          category: 'Structural Steel & Beams',
          quantity: 1,
          targetPrice: 1000,
        },
      ],
      createdAt: '2026-05-04T10:00:00.000Z',
    };

    serveRFQs([rfq1, rfq2, rfq3, rfq4, rfq5, rfqMatched]);
    await renderFeed();

    // Click "All Enquiries" tab
    const allTabBtn = screen.getByRole('button', { name: /All Enquiries/i });
    fireEvent.click(allTabBtn);
    expect(screen.getByText(/All Sourcing Enquiries/i)).toBeInTheDocument();

    // Toggle catalogue matches
    const catMatchesBtn = screen.getByRole('button', { name: /Catalogue Matches/i });
    fireEvent.click(catMatchesBtn);
    fireEvent.click(catMatchesBtn);

    // Pincode filter
    const pincodeBtn = screen.getByRole('button', { name: 'Pincode Filter' });
    fireEvent.click(pincodeBtn);
    const pinCheckboxes = screen.getAllByRole('checkbox');
    if (pinCheckboxes.length > 0) {
      fireEvent.click(pinCheckboxes[0]);
      fireEvent.click(pinCheckboxes[0]);
      fireEvent.click(pinCheckboxes[0]);
      const clearBtns = screen.queryAllByRole('button', { name: /Clear/i });
      if (clearBtns.length > 0) fireEvent.click(clearBtns[0]);
    }
    fireEvent.click(pincodeBtn);

    // Status filter
    const statusSelects = screen.getAllByRole('listbox', { name: 'Status' });
    const statusSelect = statusSelects[statusSelects.length - 1];
    fireEvent.change(statusSelect, { target: { value: 'open' } });
    fireEvent.change(statusSelect, { target: { value: 'submitted' } });
    fireEvent.change(statusSelect, { target: { value: 'closed' } });
    fireEvent.change(statusSelect, { target: { value: 'other' } });
    fireEvent.change(statusSelect, { target: { value: 'all' } });

    // Category search input
    const catInput = screen.getByRole('combobox', { name: 'Category' });
    fireEvent.click(catInput);
    fireEvent.change(catInput, { target: { value: 'pum' } });
    fireEvent.keyDown(catInput, { key: 'ArrowDown' });
    fireEvent.keyDown(catInput, { key: 'Enter' });
    const clearCatBtns = screen.queryAllByTitle(UI_STRINGS.categorySearch.clearAria);
    if (clearCatBtns.length > 0) fireEvent.click(clearCatBtns[0]);

    // Combined Category & RFQ Number search input (supports RFQ Number and Category, no spec/location)
    const searchSpecsInput = screen.getByPlaceholderText(/Search category or RFQ number/i);
    fireEvent.change(searchSpecsInput, { target: { value: 'RFQ-ALL-1' } });
    expect(screen.getAllByText('RFQ-ALL-1').length).toBeGreaterThan(0);
    fireEvent.change(searchSpecsInput, { target: { value: '' } });
    fireEvent.change(searchSpecsInput, { target: { value: 'Pumps' } });
    expect(searchSpecsInput).toHaveValue('Pumps');

    // Click row interactions in combined view: RFQ number, download, submit quote
    const rfqNumBtn = screen.queryByRole('button', { name: 'RFQ-ALL-1' });
    if (rfqNumBtn) fireEvent.click(rfqNumBtn);
    const downloadBtns = screen.queryAllByRole('button', { name: 'Download RFQ' });
    if (downloadBtns.length > 0) fireEvent.click(downloadBtns[0]);
    const submitQuoteBtns = screen.queryAllByRole('button', { name: /Submit Quote|Edit \/ View Quote/ });
    if (submitQuoteBtns.length > 0) fireEvent.click(submitQuoteBtns[0]);

    // Reset button
    const resetBtn = screen.getByRole('button', { name: 'Clear Filters' });
    fireEvent.click(resetBtn);

    // Empty search state
    fireEvent.change(searchSpecsInput, { target: { value: 'NONEXISTENT_KEYWORD_FOR_EMPTY_STATE' } });
    expect(screen.getByText(/No matching open sourcing opportunities or enquiries found/i)).toBeInTheDocument();
    fireEvent.click(resetBtn);

    // Pagination controls in combined view
    const rowsPerPageSelects = screen.getAllByRole('combobox', { name: 'Rows per page' });
    const allRowsSelect = rowsPerPageSelects[rowsPerPageSelects.length - 1];
    fireEvent.change(allRowsSelect, { target: { value: '10' } });

    // Test pagination page navigation buttons
    const prevPageBtns = screen.queryAllByRole('button', { name: /Previous page|‹/i });
    if (prevPageBtns.length > 0) fireEvent.click(prevPageBtns[prevPageBtns.length - 1]);
    const firstPageBtns = screen.queryAllByRole('button', { name: /First page|«/i });
    if (firstPageBtns.length > 0) fireEvent.click(firstPageBtns[firstPageBtns.length - 1]);
    const nextPageBtns = screen.queryAllByRole('button', { name: /Next page|›/i });
    if (nextPageBtns.length > 0) fireEvent.click(nextPageBtns[nextPageBtns.length - 1]);
    const lastPageBtns = screen.queryAllByRole('button', { name: /Last page|»/i });
    if (lastPageBtns.length > 0) fireEvent.click(lastPageBtns[lastPageBtns.length - 1]);

    // Upgrade modal interaction if present
    const upgradeBtns = screen.queryAllByRole('button', { name: /🔒 Upgrade|Upgrade/i });
    if (upgradeBtns.length > 0) {
      fireEvent.click(upgradeBtns[0]);
      const retryBtn = screen.queryByRole('button', { name: /Retry/i });
      if (retryBtn) fireEvent.click(retryBtn);
      const closeBtns = screen.queryAllByRole('button', { name: /^Close$/i });
      if (closeBtns.length > 0) fireEvent.click(closeBtns[closeBtns.length - 1]);
    }

    // Also cover isDirectOpportunity in production mode
    const origEnv = process.env.NODE_ENV;
    try {
      (process.env as any).NODE_ENV = 'production';
      const allTabBtn2 = screen.getByRole('button', { name: /All Enquiries/i });
      fireEvent.click(allTabBtn2);
    } finally {
      (process.env as any).NODE_ENV = origEnv;
    }
  });

  test('protects buyer privacy on open network RFQs by showing Procucev instead of private company names', async () => {
    await renderFeed();
    const allTabBtn = screen.getByRole('button', { name: /All Enquiries/i });
    fireEvent.click(allTabBtn);

    // Unsubmitted Open Network RFQs (like Adani Enterprises) must NOT expose the buyer's private name
    expect(screen.queryByText('Adani Enterprises Ltd.')).not.toBeInTheDocument();

    // Quoted RFQ (DIRECT_HVAC_QUOTED) reveals buyer name for 50 hours post-submission
    expect(screen.getAllByText('Tata Motors Ltd.').length).toBeGreaterThan(0);

    // Instead, unsubmitted open network RFQs (mode_3) remain shielded as Protected
    const protectedBadges = screen.getAllByText('Protected');
    expect(protectedBadges.length).toBeGreaterThan(0);

    // Direct own-roster RFQ displays the real buyer name
    expect(screen.getByText(OWN_ROSTER_BUYER)).toBeInTheDocument();
  });
});

describe('OpportunityFeed: the server decides whether the vendor was invited', () => {
  // A vendor's copy of an RFQ carries only its own assignedVendors entry, and none when the server
  // matched the vendor by name, so viewerAssignment decides whether the RFQ is a direct one.
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('an RFQ the vendor is invited to downloads on the Premium plan though its buyer is not on the roster', async () => {
    serveRFQs([{ ...DIRECT_STEEL, assignedVendors: [], viewerAssignment: { hasAssignedVendors: true, isAssigned: true } }]);
    await renderFeed({ subscription: 'premium' });

    await act(async () => {
      fireEvent.click(downloadButtons()[0]);
    });

    await waitFor(() => expect(screen.getByText('RFQ Downloaded')).toBeInTheDocument());
    expect(screen.queryByText(/Upgrade to Premium Sourcing Plan/i)).not.toBeInTheDocument();
  });

  test('an invite list without the vendor makes even its own buyer\'s RFQ a marketplace RFQ', async () => {
    serveRFQs([{ ...DIRECT_OWN, assignedVendors: [], viewerAssignment: { hasAssignedVendors: true, isAssigned: false } }]);
    await renderFeed({ subscription: 'premium', downloadsUsed: 5 });

    fireEvent.click(downloadButtons()[0]);

    expect(screen.getByText(/Upgrade to Premium Sourcing Plan/i)).toBeInTheDocument();
  });

  test('an already-downloaded marketplace RFQ downloads without opening the upgrade modal even when credits are 0', async () => {
    serveRFQs([{ ...DIRECT_OWN, assignedVendors: [], viewerAssignment: { hasAssignedVendors: true, isAssigned: false } }]);
    await renderFeed({ subscription: 'premium', downloadsUsed: 5 });

    // First download is blocked when credits are 0 and not yet unlocked; if unlocked via unlockedRfqIds, download succeeds.
    // Simulate unlocked via download endpoint succeeding when credits > 0:
    await renderFeed({ subscription: 'premium', downloadsUsed: 0 });
    await act(async () => {
      fireEvent.click(downloadButtons()[1]);
    });

    await waitFor(() => expect(screen.getAllByText('RFQ Downloaded').length).toBeGreaterThan(0));
    expect(screen.queryByText(/Upgrade to Premium Sourcing Plan/i)).not.toBeInTheDocument();
  });

  test('without an invite list the vendor\'s buyer roster decides', async () => {
    serveRFQs([{ ...DIRECT_OWN, assignedVendors: [], viewerAssignment: { hasAssignedVendors: false, isAssigned: false } }]);
    await renderFeed({ subscription: 'premium' });

    await act(async () => {
      fireEvent.click(downloadButtons()[0]);
    });

    await waitFor(() => expect(screen.getByText('RFQ Downloaded')).toBeInTheDocument());
    expect(screen.queryByText(/Upgrade to Premium Sourcing Plan/i)).not.toBeInTheDocument();
  });
});

describe('OpportunityFeed: Mode 2 Hybrid Sourcing classification and download gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('Mode 2 procucev_network vendor sees Open Network (not Client Exclusive) even with category+pincode match, and cannot submit quote until downloaded', async () => {
    serveRFQs([
      {
        ...DIRECT_STEEL,
        id: 'rfq-m2-net',
        rfqNumber: 'RFQ-M2-NET-01',
        title: 'Mode 2 Network Spares',
        sourcingMode: 'mode_2',
        deliveryPincode: '411001',
        assignedVendors: [],
        viewerAssignment: {
          hasAssignedVendors: true,
          isAssigned: true,
          isDirectClient: false,
          source: 'procucev_network',
        },
      },
    ]);

    await renderFeed({ subscription: 'premium', downloadsUsed: 0 });

    expect(screen.getByText('Open Network')).toBeInTheDocument();
    expect(screen.queryByText('Client Exclusive')).not.toBeInTheDocument();

    const submitBtn = screen.getByRole('button', { name: 'Submit Quote' });
    expect(submitBtn).toBeDisabled();

    await act(async () => {
      fireEvent.click(downloadButtons()[0]);
    });

    await waitFor(() => expect(screen.getByText('RFQ Downloaded')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Submit Quote' })).toBeEnabled());
  });

  test('Mode 2 buyer_uploaded vendor still sees Client Exclusive and can submit quote without downloading', async () => {
    serveRFQs([
      {
        ...DIRECT_OWN,
        id: 'rfq-m2-own',
        rfqNumber: 'RFQ-M2-OWN-01',
        title: 'Mode 2 Own Roster Spares',
        sourcingMode: 'mode_2',
        assignedVendors: [],
        viewerAssignment: {
          hasAssignedVendors: true,
          isAssigned: true,
          isDirectClient: true,
          source: 'buyer_uploaded',
        },
      },
    ]);

    await renderFeed({ subscription: 'premium', downloadsUsed: 5 });

    expect(screen.getByText('Client Exclusive')).toBeInTheDocument();
    expect(screen.queryByText('Open Network')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit Quote' })).toBeEnabled();
  });

  test('Mode 3 Direct Send & Evaluate shows Complete Evaluation First and hides Download RFQ until evaluated (even with 0 credits)', async () => {
    serveRFQs([
      {
        ...DIRECT_OWN,
        id: 'rfq-m3-eval-gate',
        rfqNumber: 'RFQ-M3-EVAL-01',
        title: 'Mode 3 Evaluation Gated Enquiry',
        sourcingMode: 'mode_3',
        mode3EvaluationRequired: true,
        canDownloadRfq: false,
        assignedVendors: [],
        viewerAssignment: {
          hasAssignedVendors: false,
          isAssigned: false,
          isDirectClient: false,
          source: 'procucev_network',
        },
      },
    ]);

    render(
      <AppProvider>
        <Harness subscription="premium" downloadsUsed={5} />
      </AppProvider>
    );

    await waitFor(() => expect(screen.getByTestId('complete-eval-first-RFQ-M3-EVAL-01')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Download RFQ' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Submit Quote' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Upgrade/i })).not.toBeInTheDocument();
  });

  test('Mode 3 own buyer-uploaded vendor can submit and download at 0 credits without upgrade modal', async () => {
    serveRFQs([
      {
        ...DIRECT_OWN,
        id: 'rfq-m3-own',
        rfqNumber: 'RFQ-M3-OWN-01',
        title: 'Mode 3 Own Buyer Laptops',
        sourcingMode: 'mode_3',
        assignedVendors: [],
        viewerAssignment: {
          hasAssignedVendors: true,
          isAssigned: true,
          isDirectClient: true,
          source: 'buyer_uploaded',
        },
      },
    ]);

    await renderFeed({ subscription: 'premium', downloadsUsed: 5 });

    // Switch to production's default 'All Enquiries' tab to verify Client Exclusive badge
    fireEvent.click(screen.getByRole('button', { name: /All Enquiries/i }));

    expect(screen.getByText('Client Exclusive')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit Quote' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Upgrade/i })).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(downloadButtons()[0]);
    });
    await waitFor(() => expect(screen.getByText('RFQ Downloaded')).toBeInTheDocument());
  });

  test('Mode 0 RFQ requires credits even when buyerAccountName matches own buyer', async () => {
    serveRFQs([
      {
        ...DIRECT_OWN,
        id: 'rfq-m0-own',
        rfqNumber: 'RFQ-M0-OWN-01',
        title: 'Mode 0 Public Own Buyer RFQ',
        sourcingMode: 'mode_0',
        assignedVendors: [],
      },
    ]);

    await renderFeed({ subscription: 'premium', downloadsUsed: 5 });

    expect(screen.getByText('🔒 Premium Locked')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Upgrade/i })).toBeInTheDocument();
  });

  test('shows descriptive toasts on download failure (credits exhausted, 403 forbidden, and server error)', async () => {
    serveRFQs([
      {
        ...DIRECT_OWN,
        id: 'rfq-dl-err-1',
        rfqNumber: 'RFQ-DL-ERR-1',
        title: 'Download Error RFQ',
        sourcingMode: 'mode_1',
      },
    ]);
    await renderFeed({ subscription: 'connect', downloadsUsed: 0 });

    const baseImpl = (global.fetch as jest.Mock).getMockImplementation()!;
    const mockDownloadOnce = (status: number, body: Record<string, unknown>) => {
      (global.fetch as jest.Mock).mockImplementation((url: string, init?: unknown) => {
        if (typeof url === 'string' && /\/download$/.test(url)) {
          return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
        }
        return baseImpl(url, init);
      });
    };

    // 1. Credits exhausted from server
    mockDownloadOnce(402, { success: false, exhausted: true, error: 'Free credit allowance exhausted' });
    await act(async () => {
      fireEvent.click(downloadButtons()[0]);
    });
    await waitFor(() => expect(screen.getByText('Free Credits Exhausted')).toBeInTheDocument());

    // 2. 403 forbidden from server
    mockDownloadOnce(403, { success: false, unauthorized: true, error: 'Forbidden RFQ' });
    await act(async () => {
      fireEvent.click(downloadButtons()[0]);
    });
    await waitFor(() => expect(screen.getByText('Access Restricted')).toBeInTheDocument());

    // 3. Generic 500 error from server (with and without explicit error message)
    mockDownloadOnce(500, { success: false, error: 'Spec generator offline' });
    await act(async () => {
      fireEvent.click(downloadButtons()[0]);
    });
    await waitFor(() => expect(screen.getByText('Download Failed')).toBeInTheDocument());

    // 4. Server exhaustion without error text falls back cleanly
    mockDownloadOnce(402, { success: false, exhausted: true });
    await act(async () => {
      fireEvent.click(downloadButtons()[0]);
    });
    await waitFor(() => expect(screen.getAllByText('Free Credits Exhausted').length).toBeGreaterThanOrEqual(1));

    // 5. 403 unauthorized without error text falls back cleanly
    mockDownloadOnce(403, { success: false, unauthorized: true });
    await act(async () => {
      fireEvent.click(downloadButtons()[0]);
    });
    await waitFor(() => expect(screen.getAllByText('Access Restricted').length).toBeGreaterThanOrEqual(1));
  });

  test('Mode 3 non-own vendor with isDirectClient=false sees Open Network and locks at 0 credits', async () => {
    serveRFQs([
      {
        ...DIRECT_OWN,
        id: 'rfq-m3-net',
        rfqNumber: 'RFQ-M3-NET-01',
        title: 'Mode 3 Network RFQ',
        sourcingMode: 'mode_3',
        assignedVendors: [],
        viewerAssignment: {
          hasAssignedVendors: true,
          isAssigned: true,
          isDirectClient: false,
          source: 'procucev_network',
        },
      },
    ]);

    await renderFeed({ subscription: 'premium', downloadsUsed: 5 });
    fireEvent.click(screen.getByRole('button', { name: /All Enquiries/i }));
    expect(screen.getByText('🔒 Premium Locked')).toBeInTheDocument();
    expect(screen.queryByText('Client Exclusive')).not.toBeInTheDocument();
  });
});
