import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import VendorSummary, { setEnableView360Evaluation } from '@/app/buyer/vendor-summary';
import { useApp } from '@/lib/store';
import * as rfqClient from '@/lib/rfqClient';
import * as buyerProfileClient from '@/lib/buyerProfileClient';
import * as vendorUploadHistoryClient from '@/lib/vendorUploadHistoryClient';
import { setCategoryTaxonomy } from '@/lib/categoryTaxonomy';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { CATEGORY_TAXONOMY_FIXTURE } from '../../../test-fixtures/categoryTaxonomy';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));
jest.mock('@/lib/rfqClient', () => ({
  fetchAllVendors: jest.fn(),
}));
jest.mock('@/lib/buyerProfileClient', () => ({
  fetchBuyerProfile: jest.fn(),
}));
jest.mock('@/lib/vendorUploadHistoryClient', () => ({
  fetchVendorUploadHistory: jest.fn().mockResolvedValue([]),
  saveVendorUploadHistoryBatch: jest.fn(),
  deleteVendorUploadHistoryBatch: jest.fn(),
}));
jest.mock('@/app/category-manager/VendorUploadModal', () => () => null);

const mockFetchAllVendors = rfqClient.fetchAllVendors as jest.Mock;
const mockFetchBuyerProfile = buyerProfileClient.fetchBuyerProfile as jest.Mock;
const mockFetchVendorUploadHistory = vendorUploadHistoryClient.fetchVendorUploadHistory as jest.Mock;

const LOADING = UI_STRINGS.loadingStates;
/** The directory hard-codes the copy of its empty states and its RFQ engagement badges. */
const DIRECTORY_LOADING = 'Loading vendor directory...';
const NO_VENDORS = 'No vendors match the selected filters.';
const NO_UPLOAD_HISTORY = 'No Upload History Found';
const QUOTE_PENDING = 'Quote Submission Pending';
const AWAITING_QUOTE = 'Locked (Awaiting Quote)';
const EVALUATION_LOCKED = /Evaluation Locked \(Pending Quote\)/;
/** Total, active and inactive counters plus the "Select All" count. */
const VENDOR_COUNT_FIGURES = 4;

const apexVendor = {
  id: 'v-1',
  name: 'Apex Supplies Ltd.',
  contactPerson: 'Rajesh Nair',
  email: 'rajesh@apex.in',
  location: 'Pune, Maharashtra',
  rating: 4.8,
  source: 'buyer_manual',
  canManage: true,
  status: 'PREFERRED ENTERPRISE SUPPLIER',
  majorCategory: 'Mechanical',
  minorCategories: ['Valves'],
};

// A network partner the buyer has added to its roster. In Version 2 it unlocks once it quotes on an RFQ.
const networkVendor = {
  id: 'v-network',
  name: 'Network Partner Co',
  source: 'procucev_network',
  buyerId: 'acc-1',
  status: 'REGISTERED',
  majorCategory: 'Civil',
  minorCategories: [],
};

const quotedRfq = {
  id: 'rfq-load-1',
  rfqNumber: 'RFQ-LOAD-001',
  title: 'Gate valves',
  quotes: [{ vendorId: 'v-1', vendorName: 'Apex Supplies Ltd.' }],
};

const uploadBatch = {
  id: 'batch-load-1',
  fileName: 'Vendor_Master_Load.xlsx',
  timestamp: '2026-05-01 09:00',
  imported: 2,
  total: 2,
  records: [],
};

function storeWith(overrides: Record<string, unknown> = {}) {
  return {
    vendorEvaluations: [],
    currentMode: 'mode_3',
    rfqs: [quotedRfq],
    showToast: jest.fn(),
    buyerVendors: [apexVendor],
    addBuyerVendor: jest.fn(),
    updateBuyerVendor: jest.fn(),
    deleteBuyerVendor: jest.fn(),
    deleteMultipleBuyerVendors: jest.fn(),
    categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE,
    reviseVendorRating: jest.fn(),
    openRatingRevisionEmailModal: jest.fn(),
    activeBuyerAccount: { organizationName: 'Larsen & Toubro Limited' },
    isLoadingVendors: false,
    isLoadingRFQs: false,
    isLoadingCategoryTaxonomy: false,
    ...overrides,
  };
}

const renderSummary = (overrides: Record<string, unknown> = {}) => {
  (useApp as jest.Mock).mockReturnValue(storeWith(overrides));
  return render(<VendorSummary onViewEvaluation={jest.fn()} onNavigateToWizard={jest.fn()} />);
};

const valueSpinners = () => screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value);
const rfqSpinners = () => screen.queryAllByRole('img', { name: LOADING.messages.rfqs });
const openUploadHistory = () => fireEvent.click(screen.getByRole('button', { name: /Upload History/i }));

beforeAll(() => {
  setEnableView360Evaluation(true);
});

afterAll(() => {
  setEnableView360Evaluation(false);
});

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  setCategoryTaxonomy(CATEGORY_TAXONOMY_FIXTURE);
  mockFetchVendorUploadHistory.mockResolvedValue([]);
  mockFetchAllVendors.mockResolvedValue({
    success: true,
    candidates: [],
    pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
  });
  mockFetchBuyerProfile.mockResolvedValue({ success: false, error: 'unavailable' });
});

describe('VendorSummary loading states: vendor counters', () => {
  it('shows a spinner for every vendor count, not zeros, while the directory loads', () => {
    renderSummary({ isLoadingVendors: true, buyerVendors: [] });

    expect(valueSpinners()).toHaveLength(VENDOR_COUNT_FIGURES);
    valueSpinners().forEach((spinner) => expect(spinner).toHaveAccessibleName(LOADING.value));
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(screen.queryByText(/Select All \(0 suppliers\)/)).not.toBeInTheDocument();
    expect(screen.getByText(DIRECTORY_LOADING)).toBeInTheDocument();
    expect(screen.queryByText(NO_VENDORS)).not.toBeInTheDocument();
  });

  it('shows the real zeros and the empty state once the directory has loaded empty', () => {
    renderSummary({ buyerVendors: [] });

    expect(valueSpinners()).toHaveLength(0);
    expect(screen.getAllByText('0')).toHaveLength(3);
    expect(screen.getByText('Select All (0 suppliers)')).toBeInTheDocument();
    expect(screen.getByText(NO_VENDORS)).toBeInTheDocument();
    expect(screen.queryByText(DIRECTORY_LOADING)).not.toBeInTheDocument();
  });

  it('keeps the vendors and their counts on screen while the directory refreshes', () => {
    renderSummary({ isLoadingVendors: true });

    expect(valueSpinners()).toHaveLength(0);
    expect(screen.getByText('Apex Supplies Ltd.')).toBeInTheDocument();
    expect(screen.getByText('Select All (1 suppliers)')).toBeInTheDocument();
    expect(screen.queryByText(DIRECTORY_LOADING)).not.toBeInTheDocument();
  });
});

describe('VendorSummary loading states: RFQ engagement', () => {
  it('shows a spinner in the engagement badge while the first RFQ load is in flight', () => {
    renderSummary({ isLoadingRFQs: true, rfqs: [] });

    expect(rfqSpinners()).toHaveLength(1);
    expect(screen.queryByText(/Buyer Empanelled/)).not.toBeInTheDocument();
    expect(screen.getByText('Apex Supplies Ltd.')).toBeInTheDocument();
  });

  it('shows the engagement computed from the RFQs once they have loaded', () => {
    renderSummary();

    expect(rfqSpinners()).toHaveLength(0);
    expect(screen.getByText('Buyer Empanelled & Active in 1 RFQ(s)')).toBeInTheDocument();
  });

  it('shows the empanelled badge without RFQs once an RFQ load has returned none', () => {
    renderSummary({ rfqs: [] });

    expect(rfqSpinners()).toHaveLength(0);
    expect(screen.getByText('Buyer Empanelled Supplier')).toBeInTheDocument();
  });

  it('keeps the engagement on screen while RFQs already loaded are refreshed', () => {
    renderSummary({ isLoadingRFQs: true });

    expect(rfqSpinners()).toHaveLength(0);
    expect(screen.getByText('Buyer Empanelled & Active in 1 RFQ(s)')).toBeInTheDocument();
  });

  it('does not show network partner evaluation lock badges in Mode 2 while RFQs load', () => {
    renderSummary({ currentMode: 'mode_2', buyerVendors: [networkVendor], isLoadingRFQs: true, rfqs: [] });

    // Only the engagement badge shows a spinner while RFQs load.
    expect(rfqSpinners()).toHaveLength(1);
    expect(screen.queryByText(QUOTE_PENDING)).not.toBeInTheDocument();
    expect(screen.queryByText(AWAITING_QUOTE)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: EVALUATION_LOCKED })).not.toBeInTheDocument();
  });

  it('keeps network partner listed in Mode 2 with Own Vendors Only label once RFQs have loaded', () => {
    renderSummary({ currentMode: 'mode_2', buyerVendors: [networkVendor], rfqs: [] });

    expect(rfqSpinners()).toHaveLength(0);
    expect(screen.getByText('Own Vendors Only')).toBeInTheDocument();
    expect(screen.queryByText(QUOTE_PENDING)).not.toBeInTheDocument();
    expect(screen.queryByText(AWAITING_QUOTE)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: EVALUATION_LOCKED })).not.toBeInTheDocument();
  });
});

describe('VendorSummary loading states: division picker', () => {
  const openCategoryDialog = () => {
    fireEvent.click(screen.getAllByRole('button', { name: /^Profile$/i })[0]);
    fireEvent.click(screen.getByTestId('view-profile-edit-category-button'));
    return screen.getByTestId('vendor-category-modal');
  };

  it('shows a loading state in place of the division picker while the category master loads', () => {
    renderSummary({ isLoadingCategoryTaxonomy: true, categoryTaxonomy: [] });
    const dialog = openCategoryDialog();

    expect(within(dialog).getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.categories);
    expect(within(dialog).queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('shows the division picker once the category master has loaded', () => {
    renderSummary({ isLoadingCategoryTaxonomy: true });
    const dialog = openCategoryDialog();

    expect(within(dialog).queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(within(dialog).getByRole('option', { name: CATEGORY_TAXONOMY_FIXTURE[0].majorCategory })).toBeInTheDocument();
  });
});

describe('VendorSummary loading states: upload history', () => {
  it('shows a loading state until the first history read answers, then the real empty state', async () => {
    let answerHistory: (batches: unknown[]) => void = () => undefined;
    mockFetchVendorUploadHistory.mockImplementation(
      () =>
        new Promise((resolve) => {
          answerHistory = resolve;
        })
    );
    renderSummary();
    openUploadHistory();

    const modal = screen.getByTestId('upload-history-modal');
    expect(within(modal).getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.history);
    expect(within(modal).getByRole('img', { name: LOADING.messages.history })).toBeInTheDocument();
    expect(within(modal).queryByText(NO_UPLOAD_HISTORY)).not.toBeInTheDocument();
    expect(within(modal).queryByText(/Uploads? Recorded/)).not.toBeInTheDocument();

    await act(async () => {
      answerHistory([]);
    });

    expect(within(modal).getByText(NO_UPLOAD_HISTORY)).toBeInTheDocument();
    expect(within(modal).getByText('0 Uploads Recorded')).toBeInTheDocument();
    expect(within(modal).queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  it('keeps the listed batches on screen while the history is read again', async () => {
    mockFetchVendorUploadHistory.mockResolvedValueOnce([uploadBatch]);
    renderSummary();
    await act(async () => {
      await Promise.resolve();
    });

    // Opening the history reads it again. That read has not answered yet.
    mockFetchVendorUploadHistory.mockReturnValueOnce(new Promise(() => undefined));
    openUploadHistory();

    const modal = screen.getByTestId('upload-history-modal');
    expect(within(modal).getByText('Vendor_Master_Load.xlsx')).toBeInTheDocument();
    expect(within(modal).getByText('1 Upload Recorded')).toBeInTheDocument();
    expect(within(modal).queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(mockFetchVendorUploadHistory).toHaveBeenCalledTimes(2);
  });
});
