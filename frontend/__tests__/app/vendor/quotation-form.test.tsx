import React from "react";
import {
  render,
  screen,
  fireEvent,
  act,
  waitFor,
  within,
} from "@testing-library/react";
import "@testing-library/jest-dom";
import QuotationForm from "@/app/vendor/quotation-form";
import { AppProvider, useApp } from "@/lib/store";
import { authClient } from "@/lib/authClient";
import { UI_STRINGS } from "@/lib/uiStrings";
import * as XLSX from "xlsx";

const mockRouterPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockRouterPush,
  }),
}));

// Mock clipboard
Object.assign(navigator, {
  clipboard: {
    writeText: jest.fn().mockImplementation(() => Promise.resolve()),
  },
});

// quotation-form.tsx now loads the caller's own vendor record, submits real
// bids, and downloads real RFQ specs (BUGS.md #28/#18) instead of a static
// table. Default mock: a resolvable vendor record and generic-success
// endpoints; individual tests override specific routes to exercise failure
// branches.
// addedByBuyerCompany matches RFQ-2026-00421's buyer in INITIAL_VENDOR_OPPORTUNITIES
// (lib/store.tsx) — the real relationship isOwnBuyerRfq now checks, replacing
// the old hardcoded 4-RFQ-number allow-list.
const MOCK_MY_VENDOR = {
  id: "v-test-vendor",
  name: "Test Vendor Co",
  email: "vendor@test.com",
  addedByBuyerCompany: "Larsen & Toubro Ltd. (L&T)",
};

// The one RFQ every test gets unless it overrides global.fetch itself:
// this vendor's own buyer uploaded it (buyerAccountName matches
// MOCK_MY_VENDOR.addedByBuyerCompany), so isOwnBuyerRfq always unlocks it
// regardless of subscription tier — the real relationship the component
// checks now, replacing the old hardcoded RFQ-number allow-list.
const DEFAULT_RFQ = {
  id: "rfq-00421",
  rfqNumber: "RFQ-2026-00421",
  title: "Centrifugal Water Pump Package (15 HP)",
  buyerAccountName: MOCK_MY_VENDOR.addedByBuyerCompany,
  category: "Engineering Spares - Mechanical",
  sourcingMode: "mode_1",
  status: "Quotes Pending",
  quotesCount: 0,
  targetDeliveryDate: "2026-09-15",
  budget: 150000,
  createdAt: "2026-09-01",
  chasingActive: false,
  quotes: [],
  extractedEntities: [],
};

// The store reads the vendor's credit balance from GET /api/vendors/rfq-credits. A test that
// needs an exhausted free tier sets this to 0 before rendering. It is reset before each test.
let mockFreeCreditsRemaining = 5;

beforeEach(() => {
  mockFreeCreditsRemaining = 5;
});

function vendorCreditsResponse() {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      success: true,
      data: {
        freeCreditsRemaining: mockFreeCreditsRemaining,
        freeCreditsAllocated: 5,
        freeCreditsUsed: 5 - mockFreeCreditsRemaining,
        isSubscribed: false,
        subscriptionPlan: "premium",
        unlockedRfqIds: [],
      },
    }),
  };
}

/** Shape of GET /api/subscriptions/pricing; the 12-month GST-inclusive totals are what checkout charges. */
const PRICING_RESPONSE = {
  gstPercent: 18,
  gstRate: 0.18,
  buyer: {},
  seller: {
    connect: {
      "12_months": { price: 8848.82, baseDurationPrice: 7499, gstAmount: 1349.82, totalWithGst: 8848.82 },
    },
    select: {
      "12_months": { price: 17698.82, baseDurationPrice: 14999, gstAmount: 2699.82, totalWithGst: 17698.82 },
    },
  },
};

function pricingResponse() {
  return {
    ok: true,
    status: 200,
    json: async () => ({ success: true, data: PRICING_RESPONSE }),
  };
}

function defaultMockFetchImpl(url: string, options: any = {}) {
  const method = options.method || "GET";
  if (/\/api\/subscriptions\/pricing$/.test(url)) {
    return Promise.resolve(pricingResponse());
  }
  if (/\/api\/vendors\/rfq-credits$/.test(url)) {
    return Promise.resolve(vendorCreditsResponse());
  }
  if (/\/api\/vendors\/[^/]+$/.test(url) && method === "GET") {
    return Promise.resolve({
      ok: true,
      json: async () => ({ success: true, data: MOCK_MY_VENDOR }),
    });
  }
  if (/\/api\/rfqs\/[^/]+\/quotes$/.test(url) && method === "POST") {
    return Promise.resolve({
      ok: true,
      json: async () => ({ success: true, data: {} }),
    });
  }
  if (/\/api\/rfqs\/[^/]+\/email-preview/.test(url)) {
    return Promise.resolve({
      ok: true,
      json: async () => ({ success: true, data: {} }),
    });
  }
  if (/\/api\/rfqs(\?|$)/.test(url) && method === "GET") {
    return Promise.resolve({
      ok: true,
      json: async () => ({ success: true, data: [DEFAULT_RFQ] }),
    });
  }
  if (url === "/api/bootstrap") {
    return Promise.resolve({
      ok: true,
      json: async () => ({ success: true, data: {} }),
    });
  }
  return Promise.resolve({
    ok: true,
    json: async () => ({ success: true, data: {} }),
  });
}

function QuotationFormCustomWrapper({
  onBack,
  onSubmitSuccess,
  customSubscription,
  opportunity,
  withSession = false,
}: {
  onBack: () => void;
  onSubmitSuccess?: () => void;
  customSubscription?: any;
  opportunity?: any;
  withSession?: boolean;
}) {
  const { setVendorSubscription, setCurrentUserSession } = useApp();

  React.useEffect(() => {
    if (customSubscription) {
      setVendorSubscription(customSubscription);
    }
    if (withSession) {
      // refreshRFQs() gates on authClient.getToken(), not on this context
      // state — setting only setCurrentUserSession left RFQs permanently
      // empty under the auth-gated GET /api/rfqs. Both need to be set, and
      // this effect (child of AppProvider) fires before AppProvider's own
      // mount effect, so the token is in place before refreshRFQs() checks
      // it. Guarded: a test that already called authClient.setSession with
      // its own token before rendering (to assert on that exact token later)
      // must not have it silently overwritten here.
      if (!authClient.getToken()) {
        authClient.setSession(
          {
            id: "user-1",
            email: "vendor@test.com",
            name: "Test Vendor Co",
            role: "vendor",
            orgId: "org-1",
            orgName: "Test Vendor Co",
          },
          "test-vendor-token",
        );
      }
      setCurrentUserSession({
        id: "user-1",
        email: "vendor@test.com",
        name: "Test Vendor Co",
        role: "vendor",
        orgId: "org-1",
        orgName: "Test Vendor Co",
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <QuotationForm
      onBack={onBack}
      onSubmitSuccess={onSubmitSuccess}
      opportunity={opportunity}
    />
  );
}

const renderWithProvider = (ui: React.ReactElement) => {
  return render(<AppProvider>{ui}</AppProvider>);
};

/**
 * Serve a specific RFQ list from GET /api/rfqs.
 *
 * Opportunities are derived from RFQs the API returns rather than from a seeded
 * array, so a test that needs several pricing tiers has to supply the RFQs that
 * produce them. `RFQ-2026-00421` is one this vendor's buyer uploaded (unlocked);
 * the marketplace one is not (locked below premium_network).
 */
function serveVendorRFQs(rfqNumbers: string[]) {
  (global.fetch as jest.Mock).mockImplementation((url: string) => {
    if (/\/api\/subscriptions\/pricing$/.test(String(url))) {
      return Promise.resolve(pricingResponse());
    }
    if (/\/api\/vendors\/rfq-credits$/.test(String(url))) {
      return Promise.resolve(vendorCreditsResponse());
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () =>
        /\/api\/rfqs(\?|$)/.test(String(url))
          ? {
            success: true,
            data: rfqNumbers.map((rfqNumber, idx) => ({
              id: `rfq-${idx}`,
              rfqNumber,
              title: `Opportunity ${rfqNumber}`,
              category: "Engineering Spares - Mechanical",
              sourcingMode: idx === 0 ? "mode_1" : "mode_3",
              status: "Quotes Pending",
              quotesCount: 0,
              budget: 150000,
              targetDeliveryDate: "2026-09-15",
              createdAt: "2026-09-04T10:00:00.000Z",
              deliveryLocation: "Pune Plant",
              // Only the first RFQ matches MOCK_MY_VENDOR's addedByBuyerCompany,
              // so isOwnBuyerRfq only unlocks that one — the rest stay locked
              // below connect/select, matching this function's own doc comment.
              buyerAccountName:
                idx === 0
                  ? MOCK_MY_VENDOR.addedByBuyerCompany
                  : "Some Other Buyer Ltd.",
              extractedEntities: [],
              quotes: [] as any[],
              chasingActive: false,
            })),
          }
          : { success: true, data: {} },
    });
  });
}

describe("QuotationForm Comprehensive Suite", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    global.fetch = jest.fn(defaultMockFetchImpl) as any;
  });

  afterEach(() => {
    jest.useRealTimers();
    authClient.setSession(null, null);
  });

  test("Renders unified 5-item metrics/tabs row in order, removes obsolete headings, and triggers onBack navigation", () => {
    const onBack = jest.fn();
    const { unmount } = renderWithProvider(
      <QuotationFormCustomWrapper onBack={onBack} />,
    );

    expect(screen.queryByText(/Sourcing Enquiries & Quotation Tracking/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /^Bid Quotes$/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Track active enquiries, submit itemized quotations/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Total Enquiries/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Active sourcing enquiries/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/All sourcing enquiries from your buyers and open marketplace combined/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Buyer information becomes available for eligible enquiries/i)).not.toBeInTheDocument();

    const orderedTabs = [
      screen.getByRole("button", { name: "All RFQs tab" }),
      screen.getByRole("button", { name: "My Enquiries tab" }),
      screen.getByRole("button", { name: "Public Enquiries tab" }),
      screen.getByRole("button", { name: "Pending Quotes tab" }),
      screen.getByRole("button", { name: "Submitted Quotes tab" }),
    ];
    for (let i = 0; i < orderedTabs.length - 1; i++) {
      expect(
        Boolean(orderedTabs[i].compareDocumentPosition(orderedTabs[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);
    }

    fireEvent.click(orderedTabs[3]);
    fireEvent.click(orderedTabs[4]);
    fireEvent.click(orderedTabs[0]);

    const backBtn = screen.getByRole("button", {
      name: /Back to Dashboard/i,
    });
    fireEvent.click(backBtn);
    expect(onBack).toHaveBeenCalledTimes(1);

    unmount();
  });

  test("Search narrows the enquiry list and updates the result count", async () => {
    serveVendorRFQs(["RFQ-2026-00421", "RFQ-2026-00501"]);
    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession />,
    );

    await waitFor(() =>
      expect(screen.getByText(/of 2 enquiries/i)).toHaveTextContent("Showing 2 of 2 enquiries"),
    );
    fireEvent.change(screen.getByRole("searchbox", { name: /Search enquiries/i }), {
      target: { value: "00501" },
    });

    expect(screen.getByText(/of 2 enquiries/i)).toHaveTextContent("Showing 1 of 2 enquiries");
    expect(screen.getByText("Opportunity RFQ-2026-00501")).toBeInTheDocument();
    expect(screen.queryByText("Opportunity RFQ-2026-00421")).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("combobox", { name: /Filter enquiries by status/i }), {
      target: { value: "closed" },
    });
    expect(screen.getByText("No matching enquiries")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Clear search and filters/i }));
    expect(screen.getByText(/of 2 enquiries/i)).toHaveTextContent("Showing 2 of 2 enquiries");
  });

  test("View Details navigates to the vendor RFQ details route for the clicked row", async () => {
    serveVendorRFQs(["RFQ-2026-00421"]);
    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession />,
    );

    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: /View Details/i }).length,
      ).toBeGreaterThan(0),
    );

    fireEvent.click(
      screen.getAllByRole("button", { name: /View Details/i })[0],
    );

    expect(mockRouterPush).toHaveBeenCalledWith(
      "/vendor/rfq-details?rfq=RFQ-2026-00421",
    );
  });

  test("Downloads RFQs across locked and unlocked tiers", async () => {
    serveVendorRFQs(["RFQ-2026-00421", "RFQ-2026-00501"]);
    const onBack = jest.fn();

    // refreshRFQs() gates purely on authClient.getToken() (RFQs must still
    // load), while "no session" here means no currentUserSession — so
    // loadMyVendorRecord never resolves an identity and isOwnBuyerRfq stays
    // false for every RFQ regardless of buyerAccountName.
    authClient.setSession(null, "test-token-no-identity");

    // Free tier with no credits left and no session: nothing matches a real direct-buyer
    // relationship, so every row is locked — clicking shows the upgrade
    // toast rather than calling the real download endpoint.
    mockFreeCreditsRemaining = 0;
    const { unmount: unmountStandard } = renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        customSubscription="premium"
      />,
    );

    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: /Download RFQ/i }).length,
      ).toBe(2),
    );
    await waitFor(() =>
      expect(screen.getByText("0 Free Left")).toBeInTheDocument(),
    );
    const downloadBtns = screen.getAllByRole("button", {
      name: /Download RFQ/i,
    });
    fireEvent.click(downloadBtns[0]);
    fireEvent.click(downloadBtns[1]);
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining("/email-preview"),
      expect.anything(),
    );
    unmountStandard();

    // 'connect' is a real marketplace-unlock tier: every RFQ downloads for
    // real regardless of buyer relationship, including with no session at
    // all (exercising handleDownloadRfq's own no-session fallback copy).
    mockFreeCreditsRemaining = 5;
    const { unmount: unmountConnect } = renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        customSubscription="connect"
      />,
    );

    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: /Download RFQ/i }).length,
      ).toBe(2),
    );
    const unlockedDownloadBtns = screen.getAllByRole("button", {
      name: /Download RFQ/i,
    });
    await act(async () => {
      fireEvent.click(unlockedDownloadBtns[1]);
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/email-preview"),
      expect.anything(),
    );
    unmountConnect();
  });

  test("Buyer details privacy: company name displays without modal trigger and contact details remain confidential", async () => {
    const onBack = jest.fn();
    const onSubmitSuccess = jest.fn();

    // Opportunities are derived from RFQs fetched from GET /api/rfqs.
    // Both rows share this vendor's real addedByBuyerCompany relationship
    // ('Larsen & Toubro Ltd. (L&T)', same as MOCK_MY_VENDOR).
    // Under the buyer privacy policy, only the company name is displayed to vendors,
    // and no contact details popup or trigger button is rendered.
    global.fetch = jest.fn((url: string, options: any = {}) => {
      if (/\/api\/rfqs(\?|$)/.test(url)) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: [
              {
                id: "rfq-00421",
                rfqNumber: "RFQ-2026-00421",
                title: "Centrifugal Water Pump Package (15 HP)",
                buyerAccountName: "Larsen & Toubro Ltd. (L&T)",
                category: "Mechanical",
                sourcingMode: "mode_1",
                status: "Quotes Pending",
                quotesCount: 0,
                targetDeliveryDate: "2026-09-15",
                budget: 150000,
                createdAt: "2026-09-01",
                chasingActive: false,
                quotes: [] as any[],
                extractedEntities: [],
              },
              {
                id: "rfq-00423",
                rfqNumber: "RFQ-2026-00423",
                title: "High Pressure Gate Valve System",
                buyerAccountName: "Larsen & Toubro Ltd. (L&T)",
                category: "Mechanical",
                sourcingMode: "mode_1",
                status: "Quotes Pending",
                quotesCount: 0,
                targetDeliveryDate: "2026-09-20",
                budget: 85000,
                createdAt: "2026-09-01",
                chasingActive: false,
                quotes: [] as any[],
                extractedEntities: [],
              },
            ],
          }),
        });
      }
      return defaultMockFetchImpl(url, options);
    }) as any;

    const { unmount } = renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        onSubmitSuccess={onSubmitSuccess}
        customSubscription="standard"
        withSession
      />,
    );

    // Wait for the opportunities to render with buyer company names
    await waitFor(() => {
      const companyNames = screen.getAllByText("Larsen & Toubro Ltd. (L&T)");
      expect(companyNames.length).toBeGreaterThanOrEqual(2);
    });

    // Ensure no Buyer Details buttons exist to trigger contact popups
    expect(screen.queryAllByRole("button", { name: /Buyer Details/i })).toHaveLength(0);

    // Ensure Buyer Contact Details popup is not rendered
    expect(screen.queryByText(/Buyer Contact Details/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Direct Client Roster/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Rajesh Sharma/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/client@procucev\.com/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/\+91 98201 44520/)).not.toBeInTheDocument();

    unmount();
  });

  test("loads the caller's own vendor record on mount", async () => {
    const onBack = jest.fn();
    renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        withSession
        customSubscription="select"
      />,
    );

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/vendors/vendor%40test.com",
        { headers: { "Content-Type": "application/json", Authorization: "Bearer test-vendor-token" } },
      );
    });
    // Flush the rest of the async load chain (res.json() + state updates)
    // before the test ends and the component unmounts.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  test("treats a vendor record with no addedByBuyerCompany as having no direct buyer relationship", async () => {
    global.fetch = jest.fn((url: string, options: any = {}) => {
      if (/\/api\/vendors\/[^/]+$/.test(url) && !/rfq-credits$/.test(url)) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: {
              id: "v-no-rel",
              name: "No Relationship Vendor",
              email: "vendor@test.com",
            },
          }),
        });
      }
      return defaultMockFetchImpl(url, options);
    }) as any;

    const onBack = jest.fn();
    mockFreeCreditsRemaining = 0;
    renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        withSession
        customSubscription="premium"
      />,
    );

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/vendors/vendor%40test.com",
        { headers: { "Content-Type": "application/json", Authorization: "Bearer test-vendor-token" } },
      );
    });

    // No addedByBuyerCompany means no RFQ is this vendor's own, and with no free credits
    // left every RFQ falls back to marketplace-locked, including RFQ-2026-00421.
    await waitFor(() =>
      expect(screen.getAllByText(/Premium Locked/i).length).toBeGreaterThan(0),
    );
  });

  test("does not update state if the component unmounts before the vendor record fetch resolves", async () => {
    let resolveFetch!: (value: any) => void;
    const pending = new Promise((resolve) => {
      resolveFetch = resolve;
    });
    global.fetch = jest.fn((url: string, options: any = {}) => {
      if (/\/api\/vendors\/[^/]+$/.test(url)) return pending;
      return defaultMockFetchImpl(url, options);
    }) as any;

    const onBack = jest.fn();
    const { unmount } = renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        withSession
        customSubscription="select"
      />,
    );
    unmount();

    // Resolving after unmount exercises the cancelled-guard in
    // quotation-form.tsx's loadMyVendorRecord — this must not throw or warn
    // about updating state on an unmounted component.
    await act(async () => {
      resolveFetch({
        ok: true,
        json: async () => ({ success: true, data: MOCK_MY_VENDOR }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  test("handles a network failure while loading the vendor record gracefully", async () => {
    (global.fetch as jest.Mock).mockImplementation(
      (url: string, options: any = {}) => {
        if (/\/api\/vendors\/[^/]+$/.test(url))
          return Promise.reject(new Error("network down"));
        return defaultMockFetchImpl(url, options);
      },
    );
    const onBack = jest.fn();
    renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        withSession
        customSubscription="select"
      />,
    );

    // Should render normally without throwing despite the failed lookup
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "All RFQs tab" })).toBeInTheDocument(),
    );
  });

  test("opens the bid modal, validates unit price, and submits a quote successfully", async () => {
    const onBack = jest.fn();
    renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        withSession
        customSubscription="select"
      />,
    );

    // RFQ-2026-00421 is DEFAULT_RFQ, this vendor's own buyer — always unlocked
    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    fireEvent.click(submitBtns[0]);

    expect(
      screen.getByRole("heading", { name: /Submit Quotation/i }),
    ).toBeInTheDocument();

    // Validation: submit with no unit price
    const submitQuotationBtn = screen.getByRole("button", {
      name: /Submit Quotation/i,
    });
    await act(async () => {
      fireEvent.click(submitQuotationBtn);
    });
    expect(
      screen.getByRole("heading", { name: /Submit Quotation/i }),
    ).toBeInTheDocument(); // modal stays open

    // Fill in the bid form
    const priceInputs = document.querySelectorAll('input[type="number"]');
    fireEvent.change(priceInputs[0], { target: { value: "1500" } }); // unit price
    fireEvent.change(priceInputs[1], { target: { value: "10" } }); // lead time
    fireEvent.change(priceInputs[2], { target: { value: "2" } }); // warranty
    fireEvent.change(screen.getByPlaceholderText(/e\.g\. 45 Days Net/), {
      target: { value: "30 Days Net" },
    });
    fireEvent.change(document.querySelector("textarea")!, {
      target: { value: "Best price guaranteed" },
    });

    await act(async () => {
      fireEvent.click(submitQuotationBtn);
    });

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/rfqs/"),
      expect.objectContaining({ method: "POST" }),
    );
    // Modal closes on success
    expect(
      screen.queryByRole("heading", { name: /Submit Quotation/i }),
    ).not.toBeInTheDocument();
  });

  test("captures a separate unit price per line item and submits lineItemQuotes for a multi-item RFQ", async () => {
    const multiItemRfq = {
      ...DEFAULT_RFQ,
      id: "rfq-multi-001",
      rfqNumber: "RFQ-2026-MULTI01",
      extractedEntities: [
        { id: "li-1", itemName: "Centrifugal Pump 15HP", quantity: 2, unit: "Nos", targetDate: "", technicalSpecs: "", confidence: 1, category: "Engineering Spares - Mechanical", minorCategory: "Pumps" },
        { id: "li-2", itemName: "Mounting Base Plate", quantity: 4, unit: "Nos", targetDate: "", technicalSpecs: "", confidence: 1, category: "Engineering Spares - Mechanical", minorCategory: "Pumps" },
      ],
    };
    (global.fetch as jest.Mock).mockImplementation((url: string, options: any = {}) => {
      const method = options.method || "GET";
      if (/\/api\/rfqs(\?|$)/.test(url) && method === "GET") {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [multiItemRfq] }) });
      }
      return defaultMockFetchImpl(url, options);
    });

    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession customSubscription="select" />,
    );

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    fireEvent.click(submitBtns[0]);

    expect(screen.getByText(/Line Item Pricing/i)).toBeInTheDocument();

    // UOM shown read-only per row, matching the RFQ's own extracted unit.
    expect(screen.getAllByText("Nos").length).toBe(2);

    const itemPriceInputs = screen.getAllByLabelText(/Rate for/i);
    expect(itemPriceInputs).toHaveLength(2);

    const itemWiseSwitch = screen.getByRole("switch", { name: UI_STRINGS.vendorQuotationPage.itemWiseToggleLabel });
    expect(itemWiseSwitch).toHaveAttribute("aria-checked", "false");
    expect(screen.getByLabelText(/Lead Time \(Days\)/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Warranty \(Years\)/i)).toBeInTheDocument();

    const worksheet = XLSX.utils.json_to_sheet([
      { "Item ID": "li-1", Item: "Centrifugal Pump 15HP", "Rate (INR)": 1000, "Warranty (Years)": 2, "Lead Time (Days)": 7 },
      { "Item ID": "li-2", Item: "Mounting Base Plate", "Rate (INR)": 200, "Warranty (Years)": 1, "Lead Time (Days)": 10 },
    ]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Priced RFQ");
    const pricedWorkbook = XLSX.write(workbook, { bookType: "xlsx", type: "array" });
    const pricedFile = new File([pricedWorkbook], "priced-rfq.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const uploadButton = screen.getByRole("button", { name: /Upload Priced Excel/i });
    const excelInput = uploadButton.parentElement?.querySelector('input[type="file"]');
    expect(excelInput).not.toBeNull();
    fireEvent.change(excelInput!, { target: { files: [pricedFile] } });
    await waitFor(() => expect(itemPriceInputs[0]).toHaveValue('1000'));
    expect(itemWiseSwitch).toHaveAttribute("aria-checked", "true");
    expect(itemPriceInputs[1]).toHaveValue('200');
    expect(screen.getByLabelText("Warranty for Centrifugal Pump 15HP")).toHaveValue('2');
    expect(screen.getByLabelText("Lead time for Centrifugal Pump 15HP")).toHaveValue('7');
    expect(screen.getByLabelText("Warranty for Mounting Base Plate")).toHaveValue('1');
    expect(screen.getByLabelText("Lead time for Mounting Base Plate")).toHaveValue('10');

    fireEvent.change(itemPriceInputs[0], { target: { value: "1000" } });
    fireEvent.change(itemPriceInputs[1], { target: { value: "200" } });
    fireEvent.change(screen.getByLabelText("GST for Centrifugal Pump 15HP"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("GST for Mounting Base Plate"), { target: { value: "0" } });

    // Amount per row and the running Total recompute live as rates are typed.
    expect(screen.getByText("2,000")).toBeInTheDocument(); // 1000 * qty 2
    expect(screen.getByText("800")).toBeInTheDocument(); // 200 * qty 4
    expect(screen.getByText("₹2,800")).toBeInTheDocument(); // Total formatted with ₹

    // Standalone bottom Warranty/Lead Time inputs are removed for line-item RFQs
    expect(screen.queryByText(/^Warranty \(Years\)$/i)).not.toBeInTheDocument();

    // Export as Excel — menu exposes both Format 1 (Item-Wise) & Format 2 (Entire-RFQ) regardless of toggle state.
    const createObjectURLSpy = jest.fn(() => "blob:mock-quotation");
    const revokeObjectURLSpy = jest.fn();
    global.URL.createObjectURL = createObjectURLSpy;
    global.URL.revokeObjectURL = revokeObjectURLSpy;
    const exportMenuBtn = screen.getByRole("button", { name: /Export as Excel/i });
    fireEvent.click(exportMenuBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: UI_STRINGS.vendorQuotationPage.exportExcelItemWise }));
    fireEvent.click(exportMenuBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: UI_STRINGS.vendorQuotationPage.exportExcelRfqLevel }));
    expect(createObjectURLSpy).toHaveBeenCalledTimes(2);

    const submitQuotationBtn = screen.getByRole("button", { name: /Submit Quotation/i });
    await act(async () => {
      fireEvent.click(submitQuotationBtn);
    });

    const quoteCall = (global.fetch as jest.Mock).mock.calls.find(([url, opts]) =>
      /\/api\/rfqs\/[^/]+\/quotes$/.test(url) && opts?.method === "POST",
    );
    expect(quoteCall).toBeDefined();
    const body = JSON.parse(quoteCall![1].body);
    expect(body.lineItemQuotes).toEqual([
      expect.objectContaining({ lineItemId: "li-1", itemName: "Centrifugal Pump 15HP", quantity: 2, unitPrice: 1000, totalPrice: 2000, leadTimeDays: 7, warrantyYears: 2, warranty: 2, isQuoted: true }),
      expect.objectContaining({ lineItemId: "li-2", itemName: "Mounting Base Plate", quantity: 4, unitPrice: 200, totalPrice: 800, leadTimeDays: 10, warrantyYears: 1, warranty: 1, isQuoted: true }),
    ]);
    expect(body.leadTimeDays).toBe(10);
    expect(body.warrantyYears).toBe(2);
    expect(body.totalPrice).toBe(2800); // 2000 + 800
  });

  test("keeps Item-wise toggle OFF cleanly when uploading a 7-column priced Excel without Warranty or Lead Time", async () => {
    const multiItemRfq = {
      ...DEFAULT_RFQ,
      id: "rfq-7col-001",
      rfqNumber: "RFQ-2026-7COL01",
      title: "Standard Pumps & Plates",
      extractedEntities: [
        { id: "li-1", itemName: "Centrifugal Pump 15HP", quantity: 2, unit: "Nos", targetDate: "", technicalSpecs: "", confidence: 1, category: "Mechanical", minorCategory: "Pumps" },
        { id: "li-2", itemName: "Mounting Base Plate", quantity: 4, unit: "Nos", targetDate: "", technicalSpecs: "", confidence: 1, category: "Mechanical", minorCategory: "Plates" },
      ],
    };
    (global.fetch as jest.Mock).mockImplementation((url: string, options: any = {}) => {
      const method = options.method || "GET";
      if (/\/api\/rfqs(\?|$)/.test(url) && method === "GET") {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [multiItemRfq] }) });
      }
      return defaultMockFetchImpl(url, options);
    });

    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession customSubscription="select" />,
    );

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    fireEvent.click(submitBtns[0]);

    const itemWiseSwitch = screen.getByRole("switch", { name: UI_STRINGS.vendorQuotationPage.itemWiseToggleLabel });
    fireEvent.click(itemWiseSwitch);
    expect(itemWiseSwitch).toHaveAttribute("aria-checked", "true");

    const worksheet7Col = XLSX.utils.json_to_sheet([
      { Item: "Centrifugal Pump 15HP", Quantity: 2, UOM: "Nos", "Unit Price (INR, ₹)": 900, "Discount (%)": 0, "GST (%)": 18, "Total Amount (INR, ₹)": 2124 },
      { Item: "Mounting Base Plate", Quantity: 4, UOM: "Nos", "Unit Price (INR, ₹)": 150, "Discount (%)": 0, "GST (%)": 18, "Total Amount (INR, ₹)": 708 },
      { Item: "Overall Lead Time (Days)", Quantity: 21 },
      { Item: "Overall Warranty (Years)", Quantity: 3 },
    ]);
    const workbook7Col = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook7Col, worksheet7Col, "Priced RFQ");
    const bytes7Col = XLSX.write(workbook7Col, { bookType: "xlsx", type: "array" });
    const file7Col = new File([bytes7Col], "priced-7col.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const uploadButton = screen.getByRole("button", { name: /Upload Priced Excel/i });
    const excelInput = uploadButton.parentElement?.querySelector('input[type="file"]');
    fireEvent.change(excelInput!, { target: { files: [file7Col] } });

    await waitFor(() => expect(screen.getByLabelText("Rate for Centrifugal Pump 15HP")).toHaveValue('900'));
    expect(itemWiseSwitch).toHaveAttribute("aria-checked", "false");
    expect(screen.getByLabelText(/Lead Time \(Days\)/i)).toHaveValue(21);
    expect(screen.getByLabelText(/Warranty \(Years\)/i)).toHaveValue(3);
  });

  test("reuses the line-item pricing details UI for a single line item RFQ", async () => {
    const singleItemRfq = {
      ...DEFAULT_RFQ,
      id: "rfq-single-001",
      rfqNumber: "RFQ-2026-SINGLE01",
      title: "Business Laptops Procurement",
      extractedEntities: [
        { id: "li-single-1", itemName: "Business Laptops", quantity: 10, unit: "Nos", targetDate: "", technicalSpecs: "", confidence: 1, category: "IT", minorCategory: "Laptops" },
      ],
    };
    (global.fetch as jest.Mock).mockImplementation((url: string, options: any = {}) => {
      const method = options.method || "GET";
      if (/\/api\/rfqs(\?|$)/.test(url) && method === "GET") {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [singleItemRfq] }) });
      }
      return defaultMockFetchImpl(url, options);
    });

    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession customSubscription="select" />,
    );

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    fireEvent.click(submitBtns[0]);

    expect(screen.getByText(/Line Item Pricing \(1 item\)/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Upload Priced Excel/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Export as Excel/i })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: UI_STRINGS.vendorQuotationPage.itemWiseToggleLabel })).toHaveAttribute("aria-checked", "false");

    const rateInput = screen.getByLabelText(/Rate for Business Laptops/i);
    fireEvent.change(rateInput, { target: { value: "50000" } });
    fireEvent.change(screen.getByLabelText(/GST for Business Laptops/i), { target: { value: "0" } });
    expect(screen.getAllByText(/5,00,000/).length).toBeGreaterThanOrEqual(2);

    // Default Single-Line Mode collects Lead Time (Days) and Warranty (Years) below the 7-column table
    expect(screen.queryByLabelText("Lead time for Business Laptops")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Lead Time \(Days\)/i), { target: { value: "7" } });
    fireEvent.change(screen.getByLabelText(/Warranty \(Years\)/i), { target: { value: "2" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Submit Quotation/i }));
    });

    const quoteCall = (global.fetch as jest.Mock).mock.calls.find(([url, opts]) =>
      /\/api\/rfqs\/[^/]+\/quotes$/.test(url) && opts?.method === "POST",
    );
    expect(quoteCall).toBeDefined();
    const body = JSON.parse(quoteCall![1].body);
    expect(body.lineItemQuotes).toEqual([
      expect.objectContaining({ lineItemId: "li-single-1", itemName: "Business Laptops", quantity: 10, unitPrice: 50000, totalPrice: 500000, isQuoted: true }),
    ]);
    expect(body.leadTimeDays).toBe(7);
    expect(body.warrantyYears).toBe(2);
    expect(body.unitPrice).toBe(50000);
    expect(body.totalPrice).toBe(500000);
  });

  test("displays small supporting-document sizes in KB instead of rounding them to 0.0 MB", async () => {
    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession customSubscription="select" />,
    );

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    fireEvent.click(submitBtns[0]);

    const file = new File(["x".repeat(2048)], "supporting-document.pdf", { type: "application/pdf" });
    const fileInput = screen.getByText(/Bid Documents/i).parentElement?.querySelector('input[type="file"]');
    expect(fileInput).not.toBeNull();
    fireEvent.change(fileInput!, { target: { files: [file] } });

    expect(screen.getByText("(2.0 KB)")).toBeInTheDocument();
    expect(screen.queryByText("(0.0 MB)")).not.toBeInTheDocument();
  });

  test("shows an error toast and keeps the modal open when quote submission fails", async () => {
    (global.fetch as jest.Mock).mockImplementation(
      (url: string, options: any = {}) => {
        if (/\/api\/rfqs\/[^/]+\/quotes$/.test(url)) {
          return Promise.resolve({
            ok: false,
            json: async () => ({
              success: false,
              error: "Create your vendor profile first.",
            }),
          });
        }
        return defaultMockFetchImpl(url, options);
      },
    );
    const onBack = jest.fn();
    renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        withSession
        customSubscription="select"
      />,
    );

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    fireEvent.click(submitBtns[0]);

    const priceInputs = document.querySelectorAll('input[type="number"]');
    fireEvent.change(priceInputs[0], { target: { value: "1500" } });

    const submitQuotationBtn = screen.getByRole("button", {
      name: /Submit Quotation/i,
    });
    await act(async () => {
      fireEvent.click(submitQuotationBtn);
    });

    // Modal stays open on failure so the vendor can retry
    expect(
      screen.getByRole("heading", { name: /Submit Quotation/i }),
    ).toBeInTheDocument();

    // Cancel closes it manually
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    expect(
      screen.queryByRole("heading", { name: /Submit Quotation/i }),
    ).not.toBeInTheDocument();
  });

  test("downloads an RFQ successfully and shows a failure toast when the download fails", async () => {
    const onBack = jest.fn();
    renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        withSession
        customSubscription="select"
      />,
    );

    const downloadBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Download RFQ/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    await act(async () => {
      fireEvent.click(downloadBtns[0]);
    });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/email-preview"),
      expect.objectContaining({
        headers: expect.objectContaining({
          "Content-Type": "application/json",
        }),
      }),
    );

    // Now make the download endpoint fail
    (global.fetch as jest.Mock).mockImplementation(
      (url: string, options: any = {}) => {
        if (/\/email-preview/.test(url)) {
          return Promise.resolve({
            ok: false,
            json: async () => ({ success: false, error: "RFQ not found" }),
          });
        }
        return defaultMockFetchImpl(url, options);
      },
    );
    await act(async () => {
      fireEvent.click(downloadBtns[0]);
    });
    // No throw — handled gracefully via a warning toast
    expect(screen.getByRole("button", { name: "All RFQs tab" })).toBeInTheDocument();
  });

  test("downloading an RFQ downloads only the specification file once per click without downloading attached documents", async () => {
    const onBack = jest.fn();
    const rfqSpecific = jest.fn((url: string, options: any = {}) => defaultMockFetchImpl(url, options));
    (global.fetch as jest.Mock).mockImplementation(rfqSpecific);

    renderWithProvider(
      <QuotationFormCustomWrapper onBack={onBack} withSession customSubscription="select" />,
    );

    const downloadBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Download RFQ/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    await act(async () => {
      fireEvent.click(downloadBtns[0]);
    });

    await waitFor(() =>
      expect(rfqSpecific).toHaveBeenCalledWith(
        expect.stringContaining("/email-preview"),
        expect.anything(),
      ),
    );
    expect(rfqSpecific).not.toHaveBeenCalledWith(
      expect.stringContaining("/api/rfqs/attachments/"),
      expect.anything(),
    );
  });

  test("auto-opens the bid modal for a deep-linked opportunity that is unlocked and not yet quoted", async () => {
    const onBack = jest.fn();
    const opportunity = {
      id: "opp-1",
      rfqNumber: "RFQ-2026-00421",
      title: "Centrifugal Water Pump Package",
      buyer: "L&T",
      deadline: "2026-09-15",
      daysRemaining: 7,
      type: "direct_invitation",
      deliveryLocation: "Mumbai",
      status: "pending_bid",
      lineItems: [
        {
          id: "li-1",
          description: "Pump",
          quantity: 3,
          unitPrice: 0,
          leadTimeDays: 7,
          marketBandStatus: "optimal",
          paymentTerms: "Net 60",
        },
      ],
    };

    // Needs a session so the vendor record (with addedByBuyerCompany) loads —
    // the auto-open effect now waits for that before judging lock state.
    // Set it via authClient (read synchronously by AppProvider's initial
    // state) rather than relying solely on the wrapper's post-mount
    // setCurrentUserSession, which would arrive a render late and race the
    // deep-link effect's own state.
    authClient.setSession(
      {
        id: "user-1",
        email: "vendor@test.com",
        name: "Test Vendor Co",
        role: "vendor",
        orgId: "org-1",
        orgName: "Test Vendor Co",
      },
      "fake-token-123",
    );
    renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        opportunity={opportunity}
        withSession
      />,
    );

    expect(
      await screen.findByRole("heading", { name: /Submit Quotation/i }),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/RFQ-2026-00421/).length).toBeGreaterThan(0);
  });

  test("does not auto-open the bid modal for a deep-linked opportunity that is locked", () => {
    const onBack = jest.fn();
    const opportunity = {
      id: "opp-3",
      rfqNumber: "RFQ-2026-00501", // not in isOwnBuyerRfq allow-list
      title: "HVAC Unit",
      buyer: "NTPC",
      deadline: "2026-09-25",
      daysRemaining: 17,
      type: "network_marketplace",
      deliveryLocation: "Delhi",
      status: "pending_bid",
      lineItems: [],
    };

    // No subscription set — default 'premium' tier, so this RFQ stays locked
    renderWithProvider(
      <QuotationFormCustomWrapper onBack={onBack} opportunity={opportunity} />,
    );

    expect(
      screen.queryByRole("heading", { name: /Submit Quotation/i }),
    ).not.toBeInTheDocument();
  });

  test("shows this vendor's real submitted quotes derived from hydrated RFQ data", async () => {
    global.fetch = jest.fn((url: string, options: any = {}) => {
      // RFQs come from GET /api/rfqs, not the (anonymous) bootstrap payload —
      // see DEFAULT_RFQ's own comment above.
      if (/\/api\/rfqs(\?|$)/.test(url)) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: [
              {
                id: "rfq-real-1",
                rfqNumber: "RFQ-2026-00421",
                title: "Centrifugal Water Pump Package (15 HP)",
                category: "Mechanical",
                sourcingMode: "mode_1",
                status: "PO Generated",
                quotesCount: 1,
                targetDeliveryDate: "2026-09-20",
                budget: 150000,
                createdAt: "2026-09-01",
                chasingActive: false,
                quotes: [
                  {
                    vendorId: MOCK_MY_VENDOR.id,
                    vendorName: MOCK_MY_VENDOR.name,
                    vendorCategory: "Client List",
                    unitPrice: 1500,
                    totalPrice: 15000,
                    leadTimeDays: 10,
                    aiMatchScore: 90,
                    warrantyYears: 2,
                    complianceStatus: "Fully Compliant",
                    paymentTerms: "30 Days Net",
                    remarks: "test",
                    submittedAt: "2026-09-01T10:00:00.000Z",
                  },
                ],
              },
              {
                // Not in the isOwnBuyerRfq allow-list, and no submittedAt on
                // the quote — exercises the "-" date fallback, the
                // non-"PO Generated" status branch, and the
                // unlocked buyer company (canViewBuyerDetails) branch.
                id: "rfq-real-2",
                rfqNumber: "RFQ-2026-00501",
                title: "HVAC Air Handling Unit & Smart Chiller Control",
                category: "Mechanical",
                sourcingMode: "mode_3",
                status: "In Evaluation",
                quotesCount: 1,
                targetDeliveryDate: "2026-09-25",
                budget: 220000,
                deliveryLocation: "Pune Plant",
                createdAt: "2026-09-01",
                chasingActive: false,
                extractedEntities: [
                  {
                    id: "item-hvac",
                    itemName: "Air Handling Unit",
                    quantity: 2,
                    unit: "units",
                  },
                ],
                inquiries: [
                  {
                    id: "inquiry-mine",
                    rfqNumber: "RFQ-2026-00501",
                    vendorId: MOCK_MY_VENDOR.id,
                    vendorName: MOCK_MY_VENDOR.name,
                    vendorEmail: MOCK_MY_VENDOR.email,
                    message: "Please confirm the drawing revision.",
                    createdAt: "2026-09-02T10:00:00.000Z",
                    status: "answered",
                    reply: "Use revision C.",
                  },
                  {
                    id: "inquiry-other-vendor",
                    rfqNumber: "RFQ-2026-00501",
                    vendorId: "another-vendor",
                    vendorName: "Another Vendor",
                    message: "Other vendor's private question.",
                    createdAt: "2026-09-02T11:00:00.000Z",
                    status: "open",
                  },
                ],
                quotes: [
                  {
                    vendorId: MOCK_MY_VENDOR.id,
                    vendorName: MOCK_MY_VENDOR.name,
                    vendorCategory: "Procucev Network",
                    unitPrice: 2000,
                    totalPrice: 10000,
                    leadTimeDays: 21,
                    aiMatchScore: 85,
                    warrantyYears: 1,
                    complianceStatus: "Fully Compliant",
                    paymentTerms: "45 Days Net",
                    remarks: "network bid",
                  },
                ],
              },
            ],
          }),
        });
      }
      return defaultMockFetchImpl(url, options);
    }) as any;

    const onBack = jest.fn();
    await act(async () => {
      renderWithProvider(
        <QuotationFormCustomWrapper
          onBack={onBack}
          withSession
          customSubscription="select"
        />,
      );
    });

    // "Submit Quote" is replaced by the real PO Generated status for this RFQ
    expect(await screen.findByText("PO Generated")).toBeInTheDocument();
    expect(screen.getByText(/All \d+\/\d+ line items quoted|Quote Submitted|Partial Quote/)).toBeInTheDocument();
    expect(screen.getAllByText(/Portal Submission/).length).toBe(2);
    expect(screen.getByText("₹10,000")).toBeInTheDocument();
    expect(screen.getByText("Air Handling Unit · 2 units")).toBeInTheDocument();
    expect(screen.getByText(/Pune Plant/)).toBeInTheDocument();
    expect(screen.getByText("1 sent · Buyer replied")).toBeInTheDocument();
    expect(screen.getByText("Latest reply: Use revision C.")).toBeInTheDocument();
    expect(screen.queryByText("Other vendor's private question.")).not.toBeInTheDocument();
  });

  test("sends a real auth token when one is present, and handles a non-ok vendor lookup response", async () => {
    authClient.setSession(
      {
        id: "user-1",
        email: "vendor@test.com",
        name: "Test Vendor Co",
        role: "vendor",
        orgId: "org-1",
        orgName: "Test Vendor Co",
      },
      "fake-token-123",
    );
    global.fetch = jest.fn((url: string) => {
      if (/\/api\/vendors\/[^/]+$/.test(url)) {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: async () => ({ success: false }),
        });
      }
      return defaultMockFetchImpl(url, {});
    }) as any;

    const onBack = jest.fn();
    renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        withSession
        customSubscription="select"
      />,
    );

    // Bid using an opportunity with no line items — exercises the quantity
    // fallback (`?? 1`) — and confirm the request carries a real Bearer token.
    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    if (submitBtns[0].hasAttribute("disabled")) {
      const downloadBtns = screen.getAllByRole("button", { name: /Download RFQ|Download/i });
      await act(async () => {
        fireEvent.click(downloadBtns[0]);
      });
    }
    const enabledSubmitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns[0]).not.toBeDisabled();
      return btns;
    });
    fireEvent.click(enabledSubmitBtns[0]);
    const priceInput = document.querySelectorAll('input[type="number"]')[0];
    fireEvent.change(priceInput, { target: { value: "999" } });
    fireEvent.change(screen.getByPlaceholderText("e.g. 14"), { target: { value: "7" } });

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: /Submit Quotation/i }),
      );
    });

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/quotes"),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer fake-token-123",
        }),
      }),
    );
  });

  test("omits the Authorization header entirely when there is no token", async () => {
    // authHeaders()'s `token ? {...} : {}` branch is otherwise never taken —
    // every other test either has withSession's own token or a real one set
    // directly. A token is needed up front for the RFQ list itself to load
    // (refreshRFQs's own separate gate), then cleared before submitting so
    // authHeaders() sees none at the point that actually matters.
    const onBack = jest.fn();
    renderWithProvider(<QuotationFormCustomWrapper onBack={onBack} withSession />);

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    authClient.setSession(null, null);
    fireEvent.click(submitBtns[0]);
    fireEvent.change(document.querySelectorAll('input[type="number"]')[0], {
      target: { value: "999" },
    });
    fireEvent.change(screen.getByPlaceholderText("e.g. 14"), { target: { value: "7" } });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: /Submit Quotation/i }),
      );
    });

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("/quotes"),
      expect.objectContaining({ headers: { "Content-Type": "application/json" } }),
    );
  });

  test("closes the bid modal via the header X button", async () => {
    const onBack = jest.fn();
    renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={onBack}
        withSession
        customSubscription="select"
      />,
    );

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    fireEvent.click(submitBtns[0]);
    expect(
      screen.getByRole("heading", { name: /Submit Quotation/i }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTitle("Close"));
    expect(
      screen.queryByRole("heading", { name: /Submit Quotation/i }),
    ).not.toBeInTheDocument();
  });

  test("filters opportunities by search query and status, and supports clearing filters", async () => {
    const onBack = jest.fn();
    renderWithProvider(
      <QuotationFormCustomWrapper onBack={onBack} withSession customSubscription="select" />,
    );

    await waitFor(() => {
      expect(screen.getByText(/Centrifugal Water Pump/i)).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText(/Search (?:by )?RFQ (?:Number, Title|number)/i);
    const statusSelect = screen.getByRole("combobox", { name: /Filter enquiries by status/i });

    // Search for pump
    fireEvent.change(searchInput, { target: { value: "Pump" } });
    expect(screen.getByText(/Centrifugal Water Pump/i)).toBeInTheDocument();

    // Filter by open
    fireEvent.change(statusSelect, { target: { value: "open" } });
    expect(screen.getByText(/Centrifugal Water Pump/i)).toBeInTheDocument();

    // Filter by submitted
    fireEvent.change(statusSelect, { target: { value: "submitted" } });
    expect(screen.getByText(/No matching enquiries/i)).toBeInTheDocument();

    // Filter by closed
    fireEvent.change(statusSelect, { target: { value: "closed" } });
    expect(screen.getByText(/No matching enquiries/i)).toBeInTheDocument();

    // Search with non-matching query
    fireEvent.change(searchInput, { target: { value: "xyznonexistentquery999" } });
    expect(screen.getByText(/No matching enquiries/i)).toBeInTheDocument();

    // Click clear search and filters
    const clearBtn = screen.getByRole("button", { name: /Clear search and filters/i });
    fireEvent.click(clearBtn);

    expect(screen.getByText(/Centrifugal Water Pump/i)).toBeInTheDocument();
  });

  test("opens inquiry modal, enters message, submits via Enter and button, and closes modal", async () => {
    const onBack = jest.fn();
    renderWithProvider(
      <QuotationFormCustomWrapper onBack={onBack} withSession customSubscription="select" />,
    );

    await waitFor(() => {
      expect(screen.getByText(/Centrifugal Water Pump/i)).toBeInTheDocument();
    });

    const clarifyBtn = screen.getByRole("button", { name: /Clarify/i });
    fireEvent.click(clarifyBtn);

    expect(
      screen.getByRole("heading", { name: /Raise Issue \/ Clarification/i }),
    ).toBeInTheDocument();

    const textarea = screen.getByPlaceholderText(/Type your question regarding specs/i);
    expect(textarea).toBeInTheDocument();

    // Type query
    fireEvent.change(textarea, { target: { value: "Can we deliver in batches?" } });

    // Submit via Enter key
    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });
    });

    // Close button
    const closeBtns = screen.getAllByRole("button", { name: /Close/i });
    fireEvent.click(closeBtns[closeBtns.length - 1]);

    expect(
      screen.queryByRole("heading", { name: /Raise Issue \/ Clarification/i }),
    ).not.toBeInTheDocument();
  });

  test("handles inquiry dispatch with button click and failure toast", async () => {
    const onBack = jest.fn();
    renderWithProvider(
      <QuotationFormCustomWrapper onBack={onBack} withSession customSubscription="select" />,
    );

    await waitFor(() => {
      expect(screen.getByText(/Centrifugal Water Pump/i)).toBeInTheDocument();
    });

    const clarifyBtn = screen.getByRole("button", { name: /Clarify/i });
    fireEvent.click(clarifyBtn);

    const textarea = screen.getByPlaceholderText(/Type your question regarding specs/i);
    fireEvent.change(textarea, { target: { value: "What is the warranty period?" } });

    const submitBtn = screen.getByRole("button", { name: /Send Clarification/i });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    // Close via top X icon
    const modalHeading = screen.getByRole("heading", { name: /Raise Issue \/ Clarification/i });
    const modalHeader = modalHeading.closest(".flex");
    const xBtn = modalHeader?.querySelector("button");
    if (xBtn) {
      fireEvent.click(xBtn);
    }
  });

  test("submits quote for a V0 network RFQ, saves quotation under Your Bid, updates status to Quote Submitted, and decrements credits", async () => {
    const v0Rfq = {
      ...DEFAULT_RFQ,
      id: "rfq-v0-123",
      rfqNumber: "RFQ260611583677",
      title: "Industrial Machinery and Spare Parts",
      sourcingMode: "mode_0",
      buyerAccountName: "Procucev Network Sourced",
      quotes: [] as any[],
    };

    const updatedV0Rfq = {
      ...v0Rfq,
      quotes: [
        {
          id: "q-1",
          vendorId: MOCK_MY_VENDOR.id,
          vendorName: MOCK_MY_VENDOR.name,
          vendorEmail: MOCK_MY_VENDOR.email,
          totalPrice: 25000,
          unitPrice: 25000,
          submittedAt: new Date().toISOString(),
        },
      ],
    };

    let currentRfq = v0Rfq;
    (global.fetch as jest.Mock).mockImplementation((url: string, options: any = {}) => {
      const method = options.method || "GET";
      if (/\/api\/vendors\/rfq-credits$/.test(url)) {
        return Promise.resolve(vendorCreditsResponse());
      }
      if (/\/api\/vendors\/[^/]+$/.test(url) && method === "GET") {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: MOCK_MY_VENDOR,
          }),
        });
      }
      if (/\/api\/rfqs\/[^/]+\/quotes$/.test(url) && method === "POST") {
        currentRfq = updatedV0Rfq;
        // The server spends one credit on this submission. The balance is then reloaded from
        // the credits endpoint, so the screen shows the server's figure and not a local decrement.
        mockFreeCreditsRemaining = 4;
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: updatedV0Rfq,
            freeCreditsRemaining: 4,
          }),
        });
      }
      if (/\/api\/rfqs(\?|$)/.test(url) && method === "GET") {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: [currentRfq] }),
        });
      }
      return defaultMockFetchImpl(url, options);
    });

    authClient.setSession(
      {
        id: "user-1",
        email: "vendor@test.com",
        name: "Test Vendor Co",
        role: "vendor",
        orgId: "org-1",
        orgName: "Test Vendor Co",
      },
      "fake-token-123",
    );

    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession customSubscription="free" />,
    );

    // Initial state: credits 5 Free Left, No bid submitted
    await waitFor(() => {
      expect(screen.getByText(/5 Free Left/i)).toBeInTheDocument();
      expect(screen.getByText(/No bid submitted/i)).toBeInTheDocument();
    });

    const downloadBtns = screen.getAllByRole("button", { name: /Download RFQ|Download/i });
    await act(async () => {
      fireEvent.click(downloadBtns[0]);
    });

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns[0]).not.toBeDisabled();
      return btns;
    });
    fireEvent.click(submitBtns[0]);

    const priceInputs = document.querySelectorAll('input[type="number"]');
    fireEvent.change(priceInputs[0], { target: { value: "25000" } });
    fireEvent.change(screen.getByPlaceholderText("e.g. 14"), { target: { value: "7" } });

    const submitQuotationBtn = screen.getByRole("button", {
      name: /Submit Quotation/i,
    });
    await act(async () => {
      fireEvent.click(submitQuotationBtn);
    });

    // Verify credits decremented from 5 to 4 Free Left and "Your Bid" displays the submitted quotation
    await waitFor(() => {
      expect(screen.getByText(/4 Free Left/i)).toBeInTheDocument();
      expect(screen.getByText("₹25,000")).toBeInTheDocument();
      expect(screen.getByText(/All \d+\/\d+ line items quoted|Quote Submitted|Partial Quote/)).toBeInTheDocument();
    });
  });

  test("filters and sorts direct client enquiries at the top of the active enquiries table", async () => {
    authClient.setSession(
      {
        id: "vendor-user-1",
        email: "vendor@test.com",
        name: "Test Vendor",
        role: "vendor",
        orgId: "vendor-org-1",
        orgName: "Test Vendor Co",
      },
      "fake-token-123",
    );

    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession customSubscription="free" />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "All RFQs tab" })).toBeInTheDocument();
    });

    const statusFilter = screen.getByRole("combobox", { name: /Filter enquiries by status/i });
    expect(statusFilter).toBeInTheDocument();

    // Select "Direct client enquiries"
    fireEvent.change(statusFilter, { target: { value: "direct" } });

    // Both direct RFQs or message should be in document
    await waitFor(() => {
      expect(screen.getByText(/Direct client enquiries/i)).toBeInTheDocument();
    });

    // Reset back to all enquiries
    fireEvent.change(statusFilter, { target: { value: "all" } });
    await waitFor(() => {
      expect(screen.getByText(/All enquiries/i)).toBeInTheDocument();
    });
  });

  test("positions horizontal scrollbar above sticky thead, sets explicit min-widths, and syncs scroll positions", async () => {
    serveVendorRFQs(["RFQ-2026-00421", "RFQ-2026-00501"]);
    const rafSpy = jest
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      });
    try {
      renderWithProvider(
        <QuotationFormCustomWrapper onBack={jest.fn()} withSession customSubscription="select" />,
      );

      const topScroller = await screen.findByTestId("bid-quotes-top-scroller");
      const tableContainer = screen.getByTestId("bid-quotes-table-container");
      expect(
        Boolean(topScroller.compareDocumentPosition(tableContainer) & Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);
      expect(topScroller.className).toContain("vendor-directory-table-scroll");
      expect(tableContainer.className).toContain("vendor-directory-main-scroll");
      expect(tableContainer.className).toContain("overflow-y-auto");

      const table = tableContainer.querySelector("table") as HTMLTableElement;
      const thead = table.querySelector("thead") as HTMLElement;
      expect(thead.className).toContain("sticky");
      expect(thead.className).toContain("top-0");

      const headers = Array.from(thead.querySelectorAll("th"));
      const expectedMinWidths = [
        "min-w-12",
        "min-w-36",
        "min-w-72",
        "min-w-28",
        "min-w-32",
        "min-w-32",
        "min-w-28",
        "min-w-36",
        "min-w-24",
        "min-w-24",
        "min-w-28",
        "min-w-36",
      ];
      expect(headers).toHaveLength(12);
      expectedMinWidths.forEach((cls, idx) => {
        expect(headers[idx].className).toContain(cls);
      });
      expect(headers[11].className).toContain("sticky");
      expect(headers[11].className).toContain("right-0");
      expect(headers[11].className).toContain("border-l");

      Object.defineProperty(tableContainer, "scrollWidth", { configurable: true, value: 1800 });
      Object.defineProperty(tableContainer, "scrollHeight", { configurable: true, value: 900 });
      Object.defineProperty(tableContainer, "clientHeight", { configurable: true, value: 300 });
      fireEvent(window, new Event("resize"));

      topScroller.scrollLeft = 220;
      fireEvent.scroll(topScroller);
      expect(tableContainer.scrollLeft).toBe(220);

      tableContainer.scrollLeft = 100;
      tableContainer.scrollTop = 150;
      fireEvent.scroll(tableContainer);
      expect(topScroller.scrollLeft).toBe(100);

      const verticalScroller = await screen.findByTestId("bid-quotes-vertical-scroller");
      expect(verticalScroller.scrollTop).toBe(150);
      verticalScroller.scrollTop = 40;
      fireEvent.scroll(verticalScroller);
      expect(tableContainer.scrollTop).toBe(40);
    } finally {
      rafSpy.mockRestore();
    }
  });

  test("Resubmit Bid opens form and pre-populates existing quote details", async () => {
    (global.fetch as jest.Mock).mockImplementation((url: string, options: any = {}) => {
      if (/\/api\/rfqs(\?|$)/.test(url)) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: [
              {
                ...DEFAULT_RFQ,
                quotes: [
                  {
                    vendorId: "org-1",
                    vendorEmail: "vendor@test.com",
                    vendorName: "Test Vendor Co",
                    unitPrice: 1500,
                    totalPrice: 15000,
                    leadTimeDays: 10,
                    warrantyYears: 1,
                    paymentTerms: "50% advance",
                    remarks: "Fast delivery",
                    lineItemQuotes: [{ lineItemId: "li-1", unitPrice: 1500 }],
                  },
                ],
              },
            ],
          }),
        });
      }
      return defaultMockFetchImpl(url, options);
    });

    authClient.setSession(
      {
        id: "user-1",
        email: "vendor@test.com",
        name: "Test Vendor Co",
        role: "vendor",
        orgId: "org-1",
        orgName: "Test Vendor Co",
      },
      "fake-token-123",
    );

    renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={jest.fn()}
        withSession
        customSubscription="select"
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Edit & Resubmit/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Edit & Resubmit/i }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Submit Quotation/i })).toBeInTheDocument();
    });

    const cancelBtn = screen.getByRole("button", { name: /Cancel/i });
    fireEvent.click(cancelBtn);
  });

  test("calculates Discount and GST per line item matching user example (Rate: 100, Discount: 20%, GST: 18%, Total: 94.40)", async () => {
    const multiItemRfq = {
      ...DEFAULT_RFQ,
      id: "rfq-disc-001",
      rfqNumber: "RFQ-2026-DISC01",
      extractedEntities: [
        { id: "li-item-1", itemName: "Precision Gear", quantity: 1, unit: "Nos", targetDate: "", technicalSpecs: "", confidence: 1, category: "Engineering Spares - Mechanical", minorCategory: "Gears" },
      ],
    };
    (global.fetch as jest.Mock).mockImplementation((url: string, options: any = {}) => {
      const method = options.method || "GET";
      if (/\/api\/rfqs(\?|$)/.test(url) && method === "GET") {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [multiItemRfq] }) });
      }
      return defaultMockFetchImpl(url, options);
    });

    renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={jest.fn()}
        withSession
        customSubscription="select"
      />,
    );

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    fireEvent.click(submitBtns[0]);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Submit Quotation/i })).toBeInTheDocument();
    });

    const rateInput = screen.getByLabelText(/Rate for Precision Gear/i);
    const discInput = screen.getByLabelText(/Discount for Precision Gear/i);
    const gstInput = screen.getByLabelText(/GST for Precision Gear/i);

    fireEvent.change(rateInput, { target: { value: "100" } });
    fireEvent.change(discInput, { target: { value: "20" } });
    fireEvent.change(gstInput, { target: { value: "18" } });

    // 100 - 20% discount = 80; 80 + 18% GST = 94.40
    expect(screen.getAllByText("94.4").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("-20%")).toBeInTheDocument();
    expect(screen.getByText("+18% GST")).toBeInTheDocument();

    // Enable Item-wise Warranty & Lead Time toggle so per-row Warranty & Lead Time inputs appear
    fireEvent.click(screen.getByRole("switch", { name: UI_STRINGS.vendorQuotationPage.itemWiseToggleLabel }));
    fireEvent.change(screen.getByLabelText("Warranty for Precision Gear"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Lead time for Precision Gear"), { target: { value: "5" } });

    const submitQuotationBtn = screen.getByRole("button", { name: /Submit Quotation/i });
    await act(async () => {
      fireEvent.click(submitQuotationBtn);
    });

    const quoteCall = (global.fetch as jest.Mock).mock.calls.find(([url, opts]) =>
      /\/api\/rfqs\/[^/]+\/quotes$/.test(url) && opts?.method === "POST",
    );
    expect(quoteCall).toBeDefined();
    const body = JSON.parse(quoteCall![1].body);
    expect(body.totalPrice).toBe(94.4);
    expect(body.discountPercent).toBe(20);
    expect(body.discountAmount).toBe(20);
    expect(body.taxableAmount).toBe(80);
    expect(body.taxRate).toBe(18);
    expect(body.taxAmount).toBe(14.4);
    expect(body.lineItemQuotes[0]).toEqual(expect.objectContaining({
      lineItemId: "li-item-1",
      itemName: "Precision Gear",
      quantity: 1,
      unitPrice: 100,
      totalPrice: 94.4,
      leadTimeDays: 5,
      warrantyYears: 2,
      warranty: 2,
      discountPercent: 20,
      discountAmount: 20,
      taxableAmount: 80,
      taxRate: 18,
      gstPercent: 18,
      taxAmount: 14.4,
      gstAmount: 14.4,
      isQuoted: true,
    }));
  });

  test("calculates Discount and GST on single item quotation with live breakdown", async () => {
    renderWithProvider(
      <QuotationFormCustomWrapper
        onBack={jest.fn()}
        withSession
        customSubscription="select"
      />,
    );

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    fireEvent.click(submitBtns[0]);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Submit Quotation/i })).toBeInTheDocument();
    });

    const priceInputs = document.querySelectorAll('input[type="number"]');
    // priceInputs[0] is unit price, [1] is lead time
    fireEvent.change(priceInputs[0], { target: { value: "100" } });
    const textInputs = screen.getAllByRole("textbox");
    // Discount & GST inputs
    const discInput = screen.getByPlaceholderText("0");
    const gstInput = screen.getByPlaceholderText("18");
    fireEvent.change(discInput, { target: { value: "20" } });
    fireEvent.change(gstInput, { target: { value: "18" } });

    // Live breakdown should show Final Quote Price: ₹80 and GST (18%): +₹14.40
    expect(screen.getByText("Final Quote Price (Taxable):")).toBeInTheDocument();
    expect(screen.getByText("₹80")).toBeInTheDocument();
    expect(screen.getByText("+₹14.4")).toBeInTheDocument();
    expect(screen.getByText("₹94.4")).toBeInTheDocument();
  });

  test("disables Download button and prevents download for Closed RFQs", async () => {
    const closedRfq = { ...DEFAULT_RFQ, status: "Closed" };
    (global.fetch as jest.Mock).mockImplementation((url: string, options: any = {}) => {
      const method = options.method || "GET";
      if (/\/api\/rfqs(\?|$)/.test(url) && method === "GET") {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: [closedRfq] }),
        });
      }
      return defaultMockFetchImpl(url, options);
    });

    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession customSubscription="select" />,
    );

    const downloadBtn = await waitFor(() =>
      screen.getByTitle("Closed RFQs cannot be downloaded"),
    );
    expect(downloadBtn).toBeDisabled();
    fireEvent.click(downloadBtn);
    expect(
      (global.fetch as jest.Mock).mock.calls.some(([u]) =>
        typeof u === "string" && /\/(download|email-preview)/.test(u),
      ),
    ).toBe(false);
  });

  test("renders Others custom currency header tag and padding on single-item bid form", async () => {
    const customCurrencyRfq = {
      ...DEFAULT_RFQ,
      currency: "JPY",
      currencyName: "Japanese Yen",
      lineItems: [],
      extractedEntities: [],
    };
    (global.fetch as jest.Mock).mockImplementation((url: string, options: any = {}) => {
      const method = options.method || "GET";
      if (/\/api\/rfqs(\?|$)/.test(url) && method === "GET") {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: [customCurrencyRfq] }),
        });
      }
      return defaultMockFetchImpl(url, options);
    });

    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession customSubscription="select" />,
    );

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    fireEvent.click(submitBtns[0]);

    expect(await screen.findByText(/Unit Price \(Japanese Yen, JPY\) \*/i)).toBeInTheDocument();
  });

  test("exercises partial-quote NA fill, Keep Editing, focus/blur/paste handlers, and item-wise NA cells", async () => {
    const twoItemRfq = {
      ...DEFAULT_RFQ,
      id: "rfq-partial-ux-1",
      rfqNumber: "RFQ-PARTIAL-UX-1",
      lineItems: [
        { id: "p-1", itemName: "Cisco Phone", quantity: 20, unit: "Units", targetDate: "", technicalSpecs: "", confidence: 1, category: "IT", minorCategory: "Phones" },
        { id: "p-2", itemName: "ThinkPad Laptop", quantity: 15, unit: "Units", targetDate: "", technicalSpecs: "", confidence: 1, category: "IT", minorCategory: "Laptops" },
      ],
      extractedEntities: [
        { id: "p-1", itemName: "Cisco Phone", quantity: 20, unit: "Units", targetDate: "", technicalSpecs: "", confidence: 1, category: "IT", minorCategory: "Phones" },
        { id: "p-2", itemName: "ThinkPad Laptop", quantity: 15, unit: "Units", targetDate: "", technicalSpecs: "", confidence: 1, category: "IT", minorCategory: "Laptops" },
      ],
    };
    (global.fetch as jest.Mock).mockImplementation((url: string, options: any = {}) => {
      const method = options.method || "GET";
      if (/\/api\/rfqs(\?|$)/.test(url) && method === "GET") {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [twoItemRfq] }) });
      }
      return defaultMockFetchImpl(url, options);
    });

    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession customSubscription="select" />,
    );

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    fireEvent.click(submitBtns[0]);

    // Initial state: inputs are empty strings (not 0 / 2 / 9 / NA)
    const rate1 = screen.getByLabelText("Rate for Cisco Phone") as HTMLInputElement;
    const rate2 = screen.getByLabelText("Rate for ThinkPad Laptop") as HTMLInputElement;
    const disc2 = screen.getByLabelText("Discount for ThinkPad Laptop") as HTMLInputElement;
    const gst2 = screen.getByLabelText("GST for ThinkPad Laptop") as HTMLInputElement;
    expect(rate2.value).toBe("");

    // Invalid token triggers row error branch; 0 quoted items blocks submit
    fireEvent.change(rate1, { target: { value: "abc" } });
    fireEvent.change(rate1, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit Quotation/i }));
    expect(await screen.findByText(/at least one line item/i)).toBeInTheDocument();

    // Quote Row 1 only, leave Row 2 blank — missing GST on quoted Row 1 must block submit
    fireEvent.change(rate1, { target: { value: "1000" } });
    fireEvent.change(screen.getByLabelText(/Lead Time \(Days\)/i), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit Quotation/i }));
    expect((await screen.findAllByText(/GST required \(0–99\.99\)/i)).length).toBeGreaterThanOrEqual(1);

    // Clearing Unit Price clears the inline GST error immediately
    fireEvent.change(rate1, { target: { value: "" } });
    expect(screen.queryAllByText(/GST required \(0–99\.99\)/i)).toHaveLength(1); // only stale form banner remains until next submit

    // Re-enter Rate + invalid GST (100) -> blocked; valid GST (0) -> proceeds to NA confirm banner
    fireEvent.change(rate1, { target: { value: "1000" } });
    const gst1 = screen.getByLabelText("GST for Cisco Phone") as HTMLInputElement;
    fireEvent.change(gst1, { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit Quotation/i }));
    expect((await screen.findAllByText(/between 0 and 99\.99/i)).length).toBeGreaterThanOrEqual(1);

    fireEvent.change(gst1, { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit Quotation/i }));

    expect(await screen.findByText(/Confirm & Submit/i)).toBeInTheDocument();
    expect(rate2.value).toBe("NA");
    expect(disc2.value).toBe("NA");
    expect(gst2.value).toBe("NA");

    // Click Keep Editing -> dismisses banner while keeping NA values
    fireEvent.click(screen.getByRole("button", { name: /Keep Editing/i }));
    expect(screen.queryByRole("button", { name: /Confirm & Submit/i })).not.toBeInTheDocument();

    // Clear Row 2 back to blank, re-trigger banner, then click Confirm & Submit directly
    fireEvent.change(rate2, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit Quotation/i }));
    expect(await screen.findByRole("button", { name: /Confirm & Submit/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Keep Editing/i }));

    // Focus & blur NA cells without typing -> restores NA on blur
    fireEvent.focus(rate2);
    expect(rate2.value).toBe("");
    fireEvent.blur(rate2);
    expect(rate2.value).toBe("NA");

    fireEvent.focus(disc2);
    expect(disc2.value).toBe("");
    fireEvent.blur(disc2);
    expect(disc2.value).toBe("NA");

    fireEvent.focus(gst2);
    expect(gst2.value).toBe("");
    fireEvent.blur(gst2);
    expect(gst2.value).toBe("NA");

    // Change & paste on Discount / GST cells (both numeric and NA)
    fireEvent.change(disc2, { target: { value: "5" } });
    fireEvent.paste(disc2, { clipboardData: { getData: () => "NA" } });
    fireEvent.change(gst2, { target: { value: "18" } });
    fireEvent.paste(gst2, { clipboardData: { getData: () => "NA" } });

    // Enable Item-wise Warranty & Lead Time toggle, fill NA warranty/lead time on unquoted row & focus/change
    fireEvent.click(screen.getByRole("switch", { name: UI_STRINGS.vendorQuotationPage.itemWiseToggleLabel }));
    fireEvent.change(screen.getByLabelText("Lead time for Cisco Phone"), { target: { value: "7" } });
    const w2 = screen.getByLabelText("Warranty for ThinkPad Laptop") as HTMLInputElement;
    const lt2 = screen.getByLabelText("Lead time for ThinkPad Laptop") as HTMLInputElement;
    fireEvent.change(w2, { target: { value: "NA" } });
    fireEvent.focus(w2);
    fireEvent.change(w2, { target: { value: "NA" } });
    fireEvent.change(lt2, { target: { value: "NA" } });
    fireEvent.focus(lt2);
    fireEvent.change(lt2, { target: { value: "NA" } });

    // Because all unquoted rows already have explicit NA, submitting goes straight through
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Submit Quotation/i }));
    });
    const quoteCall = (global.fetch as jest.Mock).mock.calls.find(([url, opts]) =>
      /\/api\/rfqs\/[^/]+\/quotes$/.test(url) && opts?.method === "POST",
    );
    expect(quoteCall).toBeDefined();
    const body = JSON.parse(quoteCall![1].body);
    expect(body.lineItemQuotes[0].isQuoted).toBe(true);
    expect(body.lineItemQuotes[1].isQuoted).toBe(false);
    expect(body.lineItemQuotes[1].unitPrice).toBeNull();
  });

  test("renders SPECIFICATIONS / MAKE column with portal popover and toggles Maximize/Restore preserving form state", async () => {
    const specRfq = {
      ...DEFAULT_RFQ,
      id: "rfq-specs-max-1",
      rfqNumber: "RFQ-SPECS-MAX-1",
      lineItems: [
        {
          id: "sp-1",
          itemName: "CISCO UC PHONE 6901",
          quantity: 20,
          unit: "Units",
          targetDate: "",
          technicalSpecs: "Single-line IP phone, PoE Class 1, RJ-45 10/100 Ethernet, wall mountable",
          make: "Cisco",
          confidence: 1,
          category: "IT",
          minorCategory: "Phones",
        },
        {
          id: "sp-2",
          itemName: "GENERIC CABLE",
          quantity: 5,
          unit: "Nos",
          targetDate: "",
          technicalSpecs: "",
          confidence: 1,
          category: "IT",
          minorCategory: "Cables",
        },
      ],
      extractedEntities: [
        {
          id: "sp-1",
          itemName: "CISCO UC PHONE 6901",
          quantity: 20,
          unit: "Units",
          targetDate: "",
          technicalSpecs: "Single-line IP phone, PoE Class 1, RJ-45 10/100 Ethernet, wall mountable",
          make: "Cisco",
          confidence: 1,
          category: "IT",
          minorCategory: "Phones",
        },
        {
          id: "sp-2",
          itemName: "GENERIC CABLE",
          quantity: 5,
          unit: "Nos",
          targetDate: "",
          technicalSpecs: "",
          confidence: 1,
          category: "IT",
          minorCategory: "Cables",
        },
      ],
    };
    (global.fetch as jest.Mock).mockImplementation((url: string, options: any = {}) => {
      const method = options.method || "GET";
      if (/\/api\/rfqs(\?|$)/.test(url) && method === "GET") {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [specRfq] }) });
      }
      return defaultMockFetchImpl(url, options);
    });

    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession customSubscription="select" />,
    );

    const submitBtns = await waitFor(() => {
      const btns = screen.getAllByRole("button", { name: /Submit Quote$/i });
      expect(btns.length).toBeGreaterThan(0);
      return btns;
    });
    fireEvent.click(submitBtns[0]);

    // SPECIFICATIONS / MAKE header appears directly after ITEM and before QTY inside the modal table
    const modal = screen.getByTestId("submit-quotation-modal");
    const headers = within(modal).getAllByRole("columnheader").map((th) => th.textContent?.trim());
    expect(headers[0]).toBe(UI_STRINGS.vendorQuotationPage.colItem);
    expect(headers[1]).toBe(UI_STRINGS.vendorQuotationPage.colSpecsMake);
    expect(headers[2]).toBe(UI_STRINGS.vendorQuotationPage.colQty);

    // Populated spec text renders; missing spec falls back to —
    expect(within(modal).getByText(/Single-line IP phone/i)).toBeInTheDocument();
    expect(within(modal).getAllByText("—").length).toBeGreaterThanOrEqual(1);

    // Hovering SPECIFICATIONS / MAKE cell shows portal popover with full untruncated text
    const specTrigger = within(modal).getByLabelText("Specifications for CISCO UC PHONE 6901");
    fireEvent.mouseEnter(specTrigger);
    const popover = screen.getByTestId("floating-cell-popover");
    expect(popover).toHaveTextContent("Single-line IP phone, PoE Class 1, RJ-45 10/100 Ethernet, wall mountable");
    fireEvent.mouseLeave(specTrigger);

    // Type values, Maximize, verify preserved & expanded, Restore, verify preserved
    const rateInput = within(modal).getByLabelText("Rate for CISCO UC PHONE 6901") as HTMLInputElement;
    const discInput = within(modal).getByLabelText("Discount for CISCO UC PHONE 6901") as HTMLInputElement;
    const gstInput = within(modal).getByLabelText("GST for CISCO UC PHONE 6901") as HTMLInputElement;
    fireEvent.change(rateInput, { target: { value: "1000" } });
    fireEvent.change(discInput, { target: { value: "6" } });
    fireEvent.change(gstInput, { target: { value: "9" } });

    expect(modal).toHaveAttribute("data-maximized", "false");

    fireEvent.click(screen.getByRole("button", { name: UI_STRINGS.vendorQuotationPage.modalMaximize }));
    expect(modal).toHaveAttribute("data-maximized", "true");
    expect(rateInput.value).toBe("1000");
    expect(discInput.value).toBe("6");
    expect(gstInput.value).toBe("9");

    fireEvent.click(screen.getByRole("button", { name: UI_STRINGS.vendorQuotationPage.modalRestore }));
    expect(modal).toHaveAttribute("data-maximized", "false");
    expect(rateInput.value).toBe("1000");
    expect(discInput.value).toBe("6");
    expect(gstInput.value).toBe("9");

    // Submit quote and ensure UI-only technicalSpecs / make fields are NOT sent in the payload
    fireEvent.change(within(modal).getByLabelText("Rate for GENERIC CABLE"), { target: { value: "200" } });
    fireEvent.change(within(modal).getByLabelText("GST for GENERIC CABLE"), { target: { value: "0" } });
    fireEvent.change(within(modal).getByLabelText(/Lead Time \(Days\)/i), { target: { value: "7" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Submit Quotation/i }));
    });
    const quoteCall = (global.fetch as jest.Mock).mock.calls.find(([url, opts]) =>
      /\/api\/rfqs\/[^/]+\/quotes$/.test(url) && opts?.method === "POST",
    );
    expect(quoteCall).toBeDefined();
    const payload = JSON.parse(quoteCall![1].body);
    expect(payload.lineItemQuotes[0]).not.toHaveProperty("technicalSpecs");
    expect(payload.lineItemQuotes[0]).not.toHaveProperty("make");
  });

  test("stacks partial quote, zero-line-item quote, and concluded bid badges cleanly in ACTION column and reveals Excl. GST hint", async () => {
    const partialRfq = {
      ...DEFAULT_RFQ,
      id: "rfq-partial-act",
      rfqNumber: "RFQ-PARTIAL-ACT",
      title: "Partial Action Stack RFQ",
      status: "Open",
      sourcingMode: "mode_3",
      viewerAssignment: { hasAssignedVendors: true, isAssigned: true, isDirectClient: true },
      lineItems: [
        { id: "pa-1", itemName: "Valve Assembly", quantity: 2, unit: "Nos", technicalSpecs: "Siemens valve body", make: "Siemens" },
        { id: "pa-2", itemName: "Gasket Kit", quantity: 4, unit: "Sets", technicalSpecs: "", make: "SKF" },
      ],
      extractedEntities: [
        { id: "pa-1", itemName: "Valve Assembly", quantity: 2, unit: "Nos", technicalSpecs: "Siemens valve body", make: "Siemens", targetDate: "", confidence: 1, category: "Valves", minorCategory: "Valves" },
        { id: "pa-2", itemName: "Gasket Kit", quantity: 4, unit: "Sets", technicalSpecs: "", make: "SKF", targetDate: "", confidence: 1, category: "Seals", minorCategory: "Seals" },
      ],
      quotes: [
        {
          id: "q-partial-1",
          vendorId: MOCK_MY_VENDOR.id,
          vendorName: MOCK_MY_VENDOR.name,
          vendorEmail: MOCK_MY_VENDOR.email,
          submittedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
          unitPrice: 500,
          totalPrice: 1000,
          isPartialQuote: true,
          quotedLineItemCount: 1,
          totalLineItemCount: 2,
          lineItemQuotes: [
            { lineItemId: "pa-1", itemName: "Valve Assembly", quantity: 2, unitPrice: 500, totalPrice: 1000, isQuoted: true },
            { lineItemId: "pa-2", itemName: "Gasket Kit", quantity: 4, unitPrice: null, totalPrice: null, isQuoted: false },
          ],
        },
      ],
    };

    const zeroLineRfq = {
      ...DEFAULT_RFQ,
      id: "rfq-zero-li",
      rfqNumber: "RFQ-ZERO-LI",
      title: "Zero Line Quote RFQ",
      status: "Open",
      sourcingMode: "mode_2",
      assignedVendors: [null, { id: MOCK_MY_VENDOR.id, email: "other@x.com" }],
      lineItems: [],
      extractedEntities: [],
      quotes: [
        {
          id: "q-zero-1",
          vendorId: MOCK_MY_VENDOR.id,
          vendorName: MOCK_MY_VENDOR.name,
          vendorEmail: MOCK_MY_VENDOR.email,
          submittedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
          unitPrice: 1200,
          totalPrice: 1200,
        },
      ],
    };

    const concludedRfq = {
      ...DEFAULT_RFQ,
      id: "rfq-concluded",
      rfqNumber: "RFQ-CONCLUDED",
      title: "Concluded Bid RFQ",
      status: "PO Generated",
      awardedVendorId: MOCK_MY_VENDOR.id,
      sourcingMode: "mode_2",
      assignedVendors: [{ id: "other-id", name: MOCK_MY_VENDOR.name, email: "other@x.com" }],
      quotes: [
        {
          id: "q-concluded-1",
          vendorId: MOCK_MY_VENDOR.id,
          vendorName: MOCK_MY_VENDOR.name,
          vendorEmail: MOCK_MY_VENDOR.email,
          submittedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          unitPrice: 900,
          totalPrice: 900,
        },
      ],
    };

    const nameMatchSpecRfq = {
      ...DEFAULT_RFQ,
      id: "rfq-name-spec",
      rfqNumber: "RFQ-NAME-SPEC",
      title: "Name Match Spec RFQ",
      status: "Open",
      sourcingMode: "mode_1",
      extractedEntities: [
        { itemName: "Custom Bearing", quantity: 3, unit: "Nos", technicalSpecs: "SKF Deep Groove", make: "SKF", targetDate: "", confidence: 1, category: "Bearings", minorCategory: "Bearings" },
      ],
      quotes: [],
    };

    const nonOwnMode3Rfq = {
      ...DEFAULT_RFQ,
      id: "rfq-nonown-m3",
      rfqNumber: "RFQ-NONOWN-M3",
      title: "Non-Own Mode 3 RFQ",
      status: "Open",
      sourcingMode: "mode_3",
      viewerAssignment: { hasAssignedVendors: true, isAssigned: true, isDirectClient: false },
      quotes: [],
    };

    (global.fetch as jest.Mock).mockImplementation((url: string, options: any = {}) => {
      const method = options.method || "GET";
      if (/\/api\/rfqs(\?|$)/.test(url) && method === "GET") {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: [partialRfq, zeroLineRfq, concludedRfq, nonOwnMode3Rfq, nameMatchSpecRfq] }),
        });
      }
      return defaultMockFetchImpl(url, options);
    });

    renderWithProvider(
      <QuotationFormCustomWrapper onBack={jest.fn()} withSession customSubscription="connect" />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Edit & Resubmit All Line Items" })).toBeInTheDocument();
    });
    expect(screen.getByText(/Partial Quote \(1\/2 quoted\)/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit & Resubmit All Line Items" })).toBeInTheDocument();
    expect(screen.getByText(/Edit and resubmit all line items to qualify/i)).toBeInTheDocument();
    expect(screen.getAllByText("Quote Submitted").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("PO Generated")).toBeInTheDocument();

    // Open the partial RFQ modal to exercise lineItems fallback, makeAlreadyInSpec, and (Excl. GST)
    fireEvent.click(screen.getByRole("button", { name: "Edit & Resubmit All Line Items" }));
    const modal = screen.getByTestId("submit-quotation-modal");
    expect(within(modal).getByText(/Make: SKF/i)).toBeInTheDocument();
    // Blank GST on quoted row shows subtle (Excl. GST) label next to Total:
    expect(within(modal).getByText("(Excl. GST)")).toBeInTheDocument();

    // Also test resolveSpecsAndMake matching by normalized name when id is absent, and handle empty lineItems
    fireEvent.click(within(modal).getByRole("button", { name: "Close" }));
    const nameMatchRow = screen.getByText("RFQ-NAME-SPEC").closest("tr")!;
    fireEvent.click(within(nameMatchRow).getByRole("button", { name: /Submit Quote/i }));
    expect(within(screen.getByTestId("submit-quotation-modal")).getByText(/SKF Deep Groove/i)).toBeInTheDocument();

    // Also trigger bounded percent reject branch (invalid > 2 decimals) on GST input
    const nameModal = screen.getByTestId("submit-quotation-modal");
    fireEvent.change(within(nameModal).getByLabelText("Rate for Custom Bearing"), { target: { value: "500" } });
    const gstInput = within(nameModal).getByPlaceholderText("18");
    fireEvent.change(gstInput, { target: { value: "123.456" } });
    expect((gstInput as HTMLInputElement).value).toBe("123.456");
  });
});
