import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import VendorSummary, { isBuyerUploaded } from '@/app/buyer/vendor-summary';
import { useApp } from '@/lib/store';
import * as rfqClient from '@/lib/rfqClient';
import * as buyerProfileClient from '@/lib/buyerProfileClient';
import * as vendorUploadHistoryClient from '@/lib/vendorUploadHistoryClient';
import { setCategoryTaxonomy } from '@/lib/categoryTaxonomy';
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

const UPLOAD_HISTORY_KEY = 'procucev_vendor_upload_history';

const mockShowToast = jest.fn();
const mockAddBuyerVendor = jest.fn();
const mockUpdateBuyerVendor = jest.fn();
const mockDeleteBuyerVendor = jest.fn();
const mockDeleteMultipleBuyerVendors = jest.fn();

const buyerVendors = [
  {
    id: 'v-1',
    name: 'Apex Supplies Ltd.',
    contactPerson: 'Rajesh Nair',
    email: 'rajesh@apex.in',
    location: 'Pune, Maharashtra',
    rating: 4.8,
    source: 'buyer_manual',
    canManage: true,
    status: 'PREFERRED ENTERPRISE SUPPLIER',
    evaluated: true,
    majorCategory: 'Mechanical',
    minorCategories: ['Valves'],
  },
  // Ownership fields (buyerId) make these buyer-uploaded, so they appear in the roster.
  {
    id: 'v-excel',
    name: 'Catalogue Vendor Co',
    source: 'excel',
    buyerId: 'acc-1',
    status: 'REGISTERED',
    majorCategory: 'Electrical',
    minorCategories: [],
  },
  {
    id: 'v-self',
    name: 'Self Onboarded Co',
    source: 'self_onboarded',
    buyerId: 'acc-1',
    status: 'REGISTERED',
    majorCategory: 'Civil',
    minorCategories: [],
  },
  {
    id: 'v-network',
    name: 'Network Partner Co',
    source: 'procucev_network',
    buyerId: 'acc-1',
    status: 'REGISTERED',
    majorCategory: 'Civil',
    minorCategories: [],
  },
];

function storeWith(overrides: Record<string, unknown> = {}) {
  return {
    vendorEvaluations: [],
    currentMode: 'mode_3',
    rfqs: [],
    showToast: mockShowToast,
    buyerVendors,
    addBuyerVendor: mockAddBuyerVendor,
    updateBuyerVendor: mockUpdateBuyerVendor,
    deleteBuyerVendor: mockDeleteBuyerVendor,
    deleteMultipleBuyerVendors: mockDeleteMultipleBuyerVendors,
    categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE,
    reviseVendorRating: jest.fn(),
    openRatingRevisionEmailModal: jest.fn(),
    activeBuyerAccount: { organizationName: 'Larsen & Toubro Limited' },
    ...overrides,
  };
}

const renderSummary = () =>
  render(<VendorSummary onViewEvaluation={jest.fn()} onNavigateToWizard={jest.fn()} />);

/** Seeds the upload history the modal fetches from the backend API. */
const seedUploadHistory = (batches: unknown[]) => {
  mockFetchVendorUploadHistory.mockResolvedValue(batches);
};

const openUploadHistory = () => fireEvent.click(screen.getByRole('button', { name: /Upload History/i }));

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  setCategoryTaxonomy(CATEGORY_TAXONOMY_FIXTURE);
  (useApp as jest.Mock).mockReturnValue(storeWith());
  mockFetchVendorUploadHistory.mockResolvedValue([]);
  mockFetchAllVendors.mockResolvedValue({
    success: true,
    candidates: [],
    pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
  });
  mockFetchBuyerProfile.mockResolvedValue({ success: false, error: 'unavailable' });
});

describe('app/buyer/vendor-summary.tsx: uncovered branches', () => {
  it('does not treat a vendor record with no source as buyer-uploaded', () => {
    expect(isBuyerUploaded({})).toBe(false);
  });

  it('labels catalogue, self-onboarded and network-sourced vendors by their origin', () => {
    renderSummary();
    expect(screen.getByText('Catalogue Vendor Co')).toBeInTheDocument();
    expect(screen.getByText('Category Manager Catalogue')).toBeInTheDocument();
    expect(screen.getByText('Direct Self-Onboarded')).toBeInTheDocument();
    expect(screen.getByText('Procucev Network Partner')).toBeInTheDocument();
  });

  it('clears a vendor selection when its checkbox is clicked a second time', () => {
    renderSummary();
    const checkbox = screen.getByTestId('select-vendor-v-1') as HTMLInputElement;

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(false);
  });

  it('counts a batch from its records when it has no total or imported figure, and filters nameless records', async () => {
    seedUploadHistory([
      {
        id: 'batch-legacy',
        fileName: 'legacy-upload.xlsx',
        timestamp: '2026-05-01 09:00',
        records: [
          { vendorCode: 'VC-100', name: 'Alpha Industrial' },
          { vendorCode: 'VC-101', contactPerson: 'Only A Contact' },
        ],
      },
    ]);
    renderSummary();
    openUploadHistory();
    fireEvent.click(await screen.findByRole('button', { name: /View Records/i }));

    expect(screen.getByText('Vendor Template Upload Batch Details')).toBeInTheDocument();
    const historyModal = screen.getByTestId('upload-history-modal');
    expect(within(historyModal).getByText('Alpha Industrial')).toBeInTheDocument();
    fireEvent.change(within(historyModal).getByPlaceholderText('Search this batch...'), {
      target: { value: 'only a contact' },
    });
    expect(within(historyModal).queryByText('Alpha Industrial')).not.toBeInTheDocument();
  });

  it('shows dashes for a batch with no id, file name, timestamp, counts or records', async () => {
    seedUploadHistory([{}]);
    renderSummary();
    openUploadHistory();
    fireEvent.click(await screen.findByRole('button', { name: /View Records/i }));

    expect(screen.getByText(/Batch ID:/)).toHaveTextContent('Batch ID: — · Uploaded: —');
  });

  it('adds a minor category picked from the dropdown in the add form', () => {
    renderSummary();
    fireEvent.click(screen.getByTestId('open-add-vendor-modal'));
    const addDialog = screen.getByText(/Add a vendor you deal with directly/).closest('.modal-content') as HTMLElement;

    const majorSelect = within(addDialog)
      .getAllByRole('combobox')
      .find((select) => select.querySelector('option[value="Civil Works"]') !== null) as HTMLSelectElement;
    fireEvent.change(majorSelect, { target: { value: 'Civil Works' } });

    // The searchable category input shows suggestions when >= 3 characters are typed
    const categoryInput = addDialog.querySelector('#add-vendor-category-input') as HTMLInputElement;
    fireEvent.change(categoryInput, { target: { value: 'Back filing' } });
    const suggestionOption = screen.getByRole('option', { name: /Back filing/i });
    fireEvent.click(suggestionOption);

    expect(within(addDialog).getByText('Back filing')).toBeInTheDocument();
  });

  it('clears the rating field in the add form', () => {
    renderSummary();
    fireEvent.click(screen.getByTestId('open-add-vendor-modal'));
    const rating = screen.getByPlaceholderText('1.0 - 5.0') as HTMLInputElement;

    fireEvent.change(rating, { target: { value: '4.5' } });
    fireEvent.change(rating, { target: { value: '' } });
    expect(rating.value).toBe('');
  });

  it('ignores stale localStorage upload history so buyer directory shows only backend vendors consistently', async () => {
    localStorage.setItem(
      UPLOAD_HISTORY_KEY,
      JSON.stringify([
        {
          id: 'batch-stale-local',
          fileName: 'Testing data.csv',
          records: [
            {
              vendorName: 'Browser Only Ghost Co',
              email: 'ghost@local.test',
            },
          ],
        },
      ])
    );
    mockFetchVendorUploadHistory.mockRejectedValueOnce(new Error('history fetch failed'));

    renderSummary();
    expect(screen.queryByText('Browser Only Ghost Co')).not.toBeInTheDocument();
    expect(screen.getByText('Apex Supplies Ltd.')).toBeInTheDocument();
  });

  it('normalizes vendor minor categories from clientMappedCategories, poMinorCategories, vendorSelectedCategories, and itemsSupplied', () => {
    const vendorsToNormalize = [
      {
        id: 'v-norm-client',
        name: 'Client Mapped Co',
        source: 'buyer_uploaded',
        canManage: true,
        majorCategory: '',
        minorCategories: [],
        clientMappedCategories: ['Valves'],
      },
      {
        id: 'v-norm-po',
        name: 'PO Minor Co',
        source: 'buyer_uploaded',
        canManage: true,
        majorCategory: '',
        minorCategories: [],
        poMinorCategories: ['Pumps'],
      },
      {
        id: 'v-norm-self',
        name: 'Vendor Selected Co',
        source: 'buyer_uploaded',
        canManage: true,
        majorCategory: '',
        minorCategories: [],
        vendorSelectedCategories: ['Cables'],
      },
      {
        id: 'v-norm-items',
        name: 'Items Supplied Co',
        source: 'buyer_uploaded',
        canManage: true,
        majorCategory: 'Civil Works',
        minorCategories: [],
        itemsSupplied: ['Plumbing Kit', 'Unknown Item'],
      },
    ];
    (useApp as jest.Mock).mockReturnValue(storeWith({ buyerVendors: vendorsToNormalize }));
    renderSummary();

    expect(screen.getByText('Client Mapped Co')).toBeInTheDocument();
    expect(screen.getByText('PO Minor Co')).toBeInTheDocument();
    expect(screen.getByText('Vendor Selected Co')).toBeInTheDocument();
    expect(screen.getByText('Items Supplied Co')).toBeInTheDocument();
  });

  it('displays PO category suggestions from poMajorCategory, RFQ records, and clientMappedCategories and applies them', () => {
    const rfqSourcedVendor = {
      id: 'v-rfq-sug',
      name: 'RFQ Suggested Co',
      source: 'buyer_uploaded',
      canManage: true,
      majorCategory: 'Vendor Master',
      minorCategories: [],
    };
    const poSourcedVendor = {
      id: 'v-po-sug',
      name: 'PO Suggested Co',
      source: 'buyer_uploaded',
      canManage: true,
      majorCategory: 'Mechanical',
      minorCategories: ['Valves'],
      poMajorCategory: 'Mechanical',
      poMinorCategories: ['Pumps'],
    };
    const clientSugVendor = {
      id: 'v-client-sug',
      name: 'Client Sug Co',
      source: 'buyer_uploaded',
      canManage: true,
      majorCategory: 'Mechanical',
      minorCategories: [],
      clientMappedCategories: ['Custom NonTaxon Minor'],
    };
    const emptyRfqSugVendor = {
      id: 'v-rfq-major-only',
      name: 'RFQ Major Only Co',
      source: 'buyer_uploaded',
      canManage: true,
      majorCategory: '',
      minorCategories: [],
    };

    const rfqs = [
      {
        id: 'rfq-s-1',
        quotations: [{ vendorId: 'v-rfq-sug', vendorName: 'RFQ Suggested Co' }],
        followUps: [],
        extractedEntities: [
          { majorCategory: 'Vendor Master', minorCategory: 'Uncategorized' },
          { majorCategory: 'Mechanical', minorCategory: 'Valves' },
        ],
      },
      {
        id: 'rfq-s-2',
        quotations: [],
        followUps: [{ vendorId: 'v-rfq-major-only', vendorName: 'RFQ Major Only Co' }],
        extractedEntities: [{ majorCategory: '', minorCategory: 'Valves' }],
      },
    ];

    (useApp as jest.Mock).mockReturnValue(
      storeWith({
        buyerVendors: [rfqSourcedVendor, poSourcedVendor, clientSugVendor, emptyRfqSugVendor],
        rfqs,
      })
    );

    const { rerender } = renderSummary();

    const openCategoryForVendor = (vendorName: string) => {
      const row = screen.getByText(vendorName).closest('tr') as HTMLElement;
      fireEvent.click(within(row).getByRole('button', { name: /^Profile$/i }));
      fireEvent.click(screen.getByTestId('view-profile-edit-category-button'));
      return screen.getByTestId('vendor-category-modal');
    };

    // 1. PO Ingestion suggestion & Apply PO Suggestion button
    let modal = openCategoryForVendor('PO Suggested Co');
    expect(within(modal).getByText(/Suggested from PO Ingestion:/i)).toBeInTheDocument();
    expect(within(modal).getByText(/Mechanical \(Pumps\)/i)).toBeInTheDocument();
    fireEvent.click(within(modal).getByTestId('apply-po-suggestion-button'));
    fireEvent.click(within(modal).getByTestId('close-vendor-category-modal'));

    // 2. RFQ Records suggestion
    modal = openCategoryForVendor('RFQ Suggested Co');
    expect(within(modal).getByText(/Suggested from PO Purchase Dump \/ RFQ Records:/i)).toBeInTheDocument();
    expect(modal).toBeInTheDocument();
    fireEvent.click(within(modal).getByTestId('close-vendor-category-modal'));

    // 3. RFQ suggestion with empty majorCategory ('Multi-Category')
    modal = openCategoryForVendor('RFQ Major Only Co');
    expect(within(modal).getByText(/Multi-Category \(Valves\)/i)).toBeInTheDocument();
    fireEvent.click(within(modal).getByTestId('apply-po-suggestion-button'));
    fireEvent.click(within(modal).getByTestId('close-vendor-category-modal'));

    // 4. PO Master Data suggestion (clientMappedCategories without taxonomy hit falls back to vendor.majorCategory)
    modal = openCategoryForVendor('Client Sug Co');
    expect(within(modal).getByText(/Suggested from PO Master Data:/i)).toBeInTheDocument();
    fireEvent.click(within(modal).getByTestId('close-vendor-category-modal'));

    // 5. Storage / custom event listener triggers loadUploadHistory refresh and View 360 Evaluation lives in Profile modal
    fireEvent(window, new Event('vendor_upload_history_updated'));
    rerender(<VendorSummary onViewEvaluation={jest.fn()} onNavigateToWizard={jest.fn()} />);
    expect(screen.queryByRole('button', { name: /View 360° Evaluation/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /^Profile$/i })[0]);
    expect(within(screen.getByTestId('view-vendor-modal-backdrop')).getByRole('button', { name: /View 360° Evaluation/i })).toBeInTheDocument();
  });

  it('covers Profile modal View 360 fetch error/empty toast, Revise Rating emerald requested state, and unsubscribed lock', async () => {
    const mockFetchEval = jest.fn().mockRejectedValueOnce(new Error('lookup failed'));
    const mockShowToast = jest.fn();
    const mockReqEval = jest.fn().mockResolvedValue({ success: true });
    const onViewEval = jest.fn();
    const requestedVendor = {
      id: 'v-branch-req-1',
      name: 'Requested Branch Supplier',
      email: 'req@branch.test',
      phone: '9876543210',
      contactPerson: 'Suresh',
      majorCategory: 'IT',
      minorCategories: ['Laptop'],
      source: 'buyer_manual',
      status: 'ACTIVE',
      canManage: true,
      evaluationRequested: true,
      evaluationRequestedAt: '2026-12-30T09:00:00.000Z',
    };
    const baseStore = (useApp as jest.Mock)();
    (useApp as jest.Mock).mockReturnValue({
      ...baseStore,
      currentMode: 'mode_3',
      buyerVendors: [requestedVendor],
      vendorEvaluations: [],
      fetchVendorEvaluation: mockFetchEval,
      showToast: mockShowToast,
      requestVendorEvaluation: mockReqEval,
      evaluationQuota: {
        buyerScopeId: 'scope-branch',
        subscriptionActive: true,
        monthlyLimit: 50,
        used: 1,
        remaining: 49,
        canEvaluate: true,
      },
    });

    const { rerender } = render(
      <VendorSummary onViewEvaluation={onViewEval} onNavigateToWizard={jest.fn()} />
    );

    // 1. Open Profile modal and click View 360° Evaluation when fetch rejects -> shows Not evaluated toast
    fireEvent.click(screen.getByRole('button', { name: /^Profile$/i }));
    const profileModal = screen.getByTestId('view-vendor-modal-backdrop');
    expect(within(profileModal).getByRole('button', { name: /Request Vendor Evaluation/i }).className).toContain('bg-emerald-50');
    fireEvent.click(within(profileModal).getByRole('button', { name: /View 360° Evaluation/i }));
    await waitFor(() => {
      expect(mockShowToast).toHaveBeenCalledWith('Not evaluated', 'No evaluation record exists for this vendor yet.', 'info');
    });
    fireEvent.click(within(profileModal).getByRole('button', { name: /^Close$/i }));

    // 2. Open Revise Rating modal for already-requested vendor -> emerald button
    fireEvent.click(screen.getByRole('button', { name: /Revise Rating/i }));
    const reviseBtns = screen.getAllByRole('button', { name: /Request Vendor Evaluation/i });
    expect(reviseBtns[reviseBtns.length - 1].className).toContain('bg-emerald-600');

    // 3. Re-render as unsubscribed -> locked buttons in table & Profile modal
    (useApp as jest.Mock).mockReturnValue({
      ...baseStore,
      currentMode: 'mode_0',
      buyerVendors: [requestedVendor],
      vendorEvaluations: [],
      showToast: mockShowToast,
      evaluationQuota: {
        buyerScopeId: 'scope-branch',
        subscriptionActive: false,
        monthlyLimit: 0,
        used: 0,
        remaining: 0,
        canEvaluate: false,
      },
    });
    rerender(<VendorSummary onViewEvaluation={onViewEval} onNavigateToWizard={jest.fn()} />);
    expect(screen.getAllByRole('button', { name: /Request Vendor Evaluation/i })[0]).toBeDisabled();
  });

  it('renders unified Internal Vendor badge across manual and uploaded buyer sources, +N category count pill, and View Profile Row 4 Revise Rating triggers', () => {
    const manualMultiCatVendor = {
      id: 'v-manual-1',
      name: 'Manual Multi Supplier',
      email: 'manual@multi.test',
      phone: '9876543210',
      contactPerson: 'Kiran',
      majorCategory: 'Mechanical',
      minorCategories: ['Valves', 'Pumps', 'Gaskets'],
      source: 'buyer_manual',
      canManage: true,
      isActive: true,
    };
    const ratedInactiveVendor = {
      id: 'v-rated-inactive',
      name: 'Rated Inactive Supplier',
      email: 'rated@inactive.test',
      phone: '',
      contactPerson: '',
      majorCategory: 'Mechanical',
      minorCategories: ['Valves'],
      source: 'buyer_uploaded',
      canManage: true,
      isActive: false,
      status: 'INACTIVE',
      rating: 3.1,
      latestRatingRevision: {
        id: 'rev-1',
        timestamp: '2026-12-11T03:54:14.758Z',
        qualityScore: 61,
        costScore: 32,
        deliveryScore: 76,
        newCompositeScore: 62,
        newRating: 3.1,
        remarks: 'Good delivery',
        buyerCompany: 'Test Buyer',
      },
    };

    (useApp as jest.Mock).mockReturnValue(
      storeWith({
        buyerVendors: [manualMultiCatVendor, ratedInactiveVendor],
        categoryTaxonomy: [{ majorCategory: 'Mechanical', minorCategories: ['Valves', 'Pumps', 'Gaskets'] }],
      })
    );

    renderSummary();

    expect(screen.getAllByText('Internal Vendor')).toHaveLength(2);
    expect(screen.queryByText('Buyer Vendor')).not.toBeInTheDocument();
    expect(screen.getByTestId('vendor-category-extra-v-manual-1')).toHaveTextContent('+2');
    expect(screen.getByTestId('vendor-rating-pill-v-rated-inactive')).toHaveTextContent('3.1');

    // Open View Profile for unrated vendor -> Row 4 shows empty state & Revise Rating button
    const viewButtons = screen.getAllByRole('button', { name: /^Profile$/i });
    fireEvent.click(viewButtons[0]);
    expect(screen.getByTestId('view-profile-header-rating')).toHaveTextContent('—');
    const row4 = screen.getByTestId('view-profile-rating-revision-card');
    expect(row4).toHaveTextContent('No rating revisions recorded yet.');
    fireEvent.click(within(row4).getByRole('button', { name: /Revise Rating/i }));
    expect(screen.getByText('Revise Supplier Performance Rating')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Cancel'));

    // Open View Profile for rated inactive vendor -> Row 4 shows revision & Revise Rating button
    fireEvent.click(viewButtons[1]);
    expect(screen.getByTestId('view-profile-header-rating')).toHaveTextContent('3.1 / 5.0');
    const row4Rated = screen.getByTestId('view-profile-rating-revision-card');
    expect(row4Rated).toHaveTextContent('Good delivery');
    fireEvent.click(within(row4Rated).getByRole('button', { name: /Revise Rating/i }));
    expect(screen.getByText('Revise Supplier Performance Rating')).toBeInTheDocument();
  });

  it('renders unified Internal Vendor badge for manual rows, +N category pill, + Add Category -> Profile Row 3, and conditional horizontal scroll', () => {
    const manualMultiCatVendor = {
      id: 'v-manual-1',
      name: 'Manual Multi Supplier',
      email: 'manual@multi.test',
      phone: '9876543210',
      contactPerson: 'Kiran',
      majorCategory: 'Mechanical',
      minorCategories: ['Valves', 'Pumps', 'Gaskets'],
      source: 'buyer_manual',
      canManage: true,
      isActive: true,
    };
    const unassignedRatedVendor = {
      id: 'v-unassigned-rated',
      name: 'Unassigned Rated Supplier',
      email: 'unassigned@rated.test',
      phone: '',
      contactPerson: '',
      majorCategory: '',
      minorCategories: [],
      source: 'buyer_uploaded',
      canManage: true,
      isActive: false,
      status: 'INACTIVE',
      rating: 3.1,
      latestRatingRevision: {
        id: 'rev-1',
        timestamp: '2026-12-11T03:54:14.758Z',
        qualityScore: 61,
        costScore: 32,
        deliveryScore: 76,
        newCompositeScore: 62,
        newRating: 3.1,
        remarks: 'Good delivery',
        buyerCompany: 'Test Buyer',
      },
    };

    (useApp as jest.Mock).mockReturnValue(
      storeWith({
        buyerVendors: [manualMultiCatVendor, unassignedRatedVendor],
        categoryTaxonomy: [{ majorCategory: 'Mechanical', minorCategories: ['Valves', 'Pumps', 'Gaskets'] }],
      })
    );

    renderSummary();

    expect(screen.getAllByText('Internal Vendor')).toHaveLength(2);
    expect(screen.queryByText('Buyer Vendor')).not.toBeInTheDocument();
    expect(screen.getByTestId('vendor-category-extra-v-manual-1')).toHaveTextContent('+2');
    expect(screen.getByTestId('vendor-rating-pill-v-unassigned-rated')).toHaveTextContent('3.1');

    // Top horizontal scrollbar is always visible even with default 7 columns
    expect(screen.getByTestId('vendor-directory-top-scroller')).toBeInTheDocument();
    expect(screen.getByTestId('vendor-directory-top-scroller')).toHaveClass('overflow-x-scroll');
    expect(screen.getByTestId('vendor-directory-table-container')).toHaveClass('overflow-x-auto');

    // Enable an extra column via Gear icon -> horizontal scroll remains visible and active
    const gearBtn = screen.getByRole('button', { name: /column settings/i });
    expect(gearBtn.querySelector('svg')).toBeInTheDocument();
    fireEvent.click(gearBtn);
    const colModal = screen.getByText('Column Settings').closest('div[class*="fixed"]') || document.body;
    fireEvent.click(within(colModal as HTMLElement).getByLabelText(/Division/i));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByTestId('vendor-directory-top-scroller')).toBeInTheDocument();
    expect(screen.getByTestId('vendor-directory-table-container')).toHaveClass('overflow-x-auto');

    // Unassigned vendor shows + Add Category -> opens View Profile with Row 3 focused
    fireEvent.click(screen.getByTestId('add-category-vendor-v-unassigned-rated'));
    expect(screen.getByTestId('view-vendor-modal-backdrop')).toBeInTheDocument();
    expect(screen.getByTestId('view-profile-taxonomy-row')).toHaveClass('ring-2');
    expect(screen.getByTestId('view-profile-header-rating')).toHaveTextContent('3.1 / 5.0');
  });

  it('persists submitted rating revision into View Profile Row 4 and header immediately after Revise Rating', async () => {
    const savedRevision = {
      id: 'rev-saved-1',
      timestamp: '2026-12-11T08:00:00.000Z',
      qualityScore: 85,
      costScore: 80,
      deliveryScore: 90,
      newCompositeScore: 84,
      newRating: 4.2,
      remarks: 'Consistently ahead of schedule',
      buyerCompany: 'Test Buyer',
    };
    const mockRevise = jest.fn().mockResolvedValue(savedRevision);
    (useApp as jest.Mock).mockReturnValue(
      storeWith({
        buyerVendors: [
          {
            id: 'v-persist-1',
            name: 'Persist Review Vendor',
            email: 'persist@vendor.test',
            phone: '9988776655',
            contactPerson: 'Suresh',
            majorCategory: 'Mechanical',
            minorCategories: ['Valves'],
            source: 'buyer_uploaded',
            canManage: true,
            rating: 3.0,
          },
        ],
        reviseVendorRating: mockRevise,
      })
    );

    renderSummary();

    // Submit a new rating via Revise Rating
    fireEvent.click(screen.getByRole('button', { name: /Revise Rating/i }));
    const sliders = screen.getAllByRole('slider');
    fireEvent.change(sliders[0], { target: { value: '85' } });
    fireEvent.change(sliders[1], { target: { value: '80' } });
    fireEvent.change(sliders[2], { target: { value: '90' } });
    fireEvent.change(screen.getByPlaceholderText(/Describe specific delivery delays/i), {
      target: { value: 'Consistently ahead of schedule' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Submit Revision & Dispatch Email/i }));

    await waitFor(() => {
      expect(screen.getByTestId('vendor-rating-pill-v-persist-1')).toHaveTextContent('4.2');
    });
    // Table stays strictly single-line: remarks are NOT in the table
    expect(screen.queryByText(/Consistently ahead of schedule/i)).not.toBeInTheDocument();

    // Open Profile -> header and Row 4 show the newly submitted rating revision
    fireEvent.click(screen.getByRole('button', { name: /^Profile$/i }));
    expect(screen.getByTestId('view-profile-header-rating')).toHaveTextContent('4.2 / 5.0');
    const row4 = screen.getByTestId('view-profile-rating-revision-card');
    expect(row4).toHaveTextContent('Consistently ahead of schedule');
    expect(row4).toHaveTextContent('Quality: 85');
  });

  it('disables Revise Rating inside View Profile modal under mode_0 / Subscription Required while keeping it enabled for active subscribers', () => {
    const mockOpenTarget = {
      id: 'v-mode0-1',
      name: 'Mode Zero Vendor',
      email: 'mode0@vendor.test',
      phone: '9988776655',
      contactPerson: 'Kiran',
      majorCategory: 'IT',
      minorCategories: ['Hardware'],
      source: 'buyer_uploaded',
      buyerId: 'acc-1',
    };

    // 1. mode_0 (no active evaluation subscription) -> both table row and View Profile modal Revise Rating are disabled
    (useApp as jest.Mock).mockReturnValue(
      storeWith({
        buyerVendors: [mockOpenTarget],
        activeBuyerAccount: {
          id: 'acc-1',
          organizationName: 'Test Buyer',
          corporateEmail: 'buyer@test.com',
          sourcingMode: 'mode_0',
        },
        evaluationQuota: {
          sourcingMode: 'mode_0',
          subscriptionActive: false,
          monthlyLimit: 0,
          used: 0,
          remaining: 0,
          resetsAt: null,
        },
      })
    );

    const { unmount } = renderSummary();
    const tableReviseBtn = screen.getByRole('button', { name: /Revise Rating/i });
    expect(tableReviseBtn).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /^Profile$/i }));
    const modalCard = screen.getByTestId('view-profile-rating-revision-card');
    const modalReviseBtn = within(modalCard).getByRole('button', { name: /Revise Rating/i });
    expect(modalReviseBtn).toBeDisabled();
    expect(modalReviseBtn).toHaveClass('cursor-not-allowed');
    unmount();

    // 2. Active subscriber (mode_1) -> View Profile modal Revise Rating is enabled
    (useApp as jest.Mock).mockReturnValue(
      storeWith({
        buyerVendors: [mockOpenTarget],
        activeBuyerAccount: {
          id: 'acc-1',
          organizationName: 'Test Buyer',
          corporateEmail: 'buyer@test.com',
          sourcingMode: 'mode_1',
        },
        evaluationQuota: {
          sourcingMode: 'mode_1',
          subscriptionActive: true,
          monthlyLimit: 10,
          used: 0,
          remaining: 10,
          resetsAt: null,
        },
      })
    );

    renderSummary();
    fireEvent.click(screen.getByRole('button', { name: /^Profile$/i }));
    const activeModalCard = screen.getByTestId('view-profile-rating-revision-card');
    expect(within(activeModalCard).getByRole('button', { name: /Revise Rating/i })).toBeEnabled();
  });

  it('honors server-authoritative vendor.canManage in table actions, Revise Rating, View Profile modal, and bulk status updates', async () => {
    const mockBulkStatus = jest.fn().mockResolvedValue(true);
    const managedByServer = {
      id: 'v-server-managed',
      name: 'Srinu solutions',
      email: 'procucev1@gmail.com',
      phone: '7337832345',
      contactPerson: 'Srinu',
      majorCategory: 'IT',
      minorCategories: ['Laptop'],
      source: 'buyer_manual',
      // Simulates real DB shape where buyerId is legacy buyer_accounts.id (!== activeBuyerAccount.id = orgId)
      buyerId: '229ece9a-db70-4ef7-8768-36563de3d334',
      buyerAccountId: '229ece9a-db70-4ef7-8768-36563de3d334',
      canManage: true,
    };
    const unmanagedByServer = {
      id: 'v-server-unmanaged',
      name: 'Orphaned Supplier',
      email: 'orphan@vendor.test',
      phone: '9988776611',
      contactPerson: 'Orphan',
      majorCategory: 'IT',
      minorCategories: ['Laptop'],
      source: 'historical_purchase_dump',
      buyerId: 'user-orphaned-001',
      buyerAccountId: 'user-orphaned-001',
      canManage: false,
    };

    (useApp as jest.Mock).mockReturnValue(
      storeWith({
        buyerVendors: [managedByServer, unmanagedByServer],
        setMultipleBuyerVendorsActiveStatus: mockBulkStatus,
        activeBuyerAccount: {
          id: 'c627c89f-9784-4ccc-b8cd-bc965fcdc9f6',
          organizationId: 'c627c89f-9784-4ccc-b8cd-bc965fcdc9f6',
          organizationName: 'Procucev',
          corporateEmail: 'sudheer.kangala@procucev.com',
          sourcingMode: 'mode_3',
        },
        currentUserSession: {
          id: '41ace983-be77-41cb-b9ec-b393e9329b73',
          orgId: 'c627c89f-9784-4ccc-b8cd-bc965fcdc9f6',
          email: 'sudheer.kangala@procucev.com',
          role: 'buyer',
        },
        evaluationQuota: {
          sourcingMode: 'mode_3',
          subscriptionActive: true,
          monthlyLimit: 50,
          used: 0,
          remaining: 50,
          resetsAt: null,
        },
      })
    );

    renderSummary();

    // 1. Row Mark Inactive / Revise Rating reflect server canManage
    expect(screen.getByTestId(`disable-vendor-${managedByServer.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`disable-vendor-${unmanagedByServer.id}`)).not.toBeInTheDocument();

    const managedRow = screen.getByText('Srinu solutions').closest('tr') as HTMLElement;
    const unmanagedRow = screen.getByText('Orphaned Supplier').closest('tr') as HTMLElement;
    expect(within(managedRow).getByRole('button', { name: /Revise Rating/i })).toBeEnabled();
    expect(within(unmanagedRow).getByRole('button', { name: /Revise Rating/i })).toBeDisabled();

    // 2. View Profile modal respects server canManage for Mark Inactive button
    fireEvent.click(within(managedRow).getByRole('button', { name: /^Profile$/i }));
    expect(screen.getByTestId('view-profile-status-toggle-button')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Close$/i }));

    fireEvent.click(within(unmanagedRow).getByRole('button', { name: /^Profile$/i }));
    expect(screen.queryByTestId('view-profile-status-toggle-button')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Close$/i }));

    // 3. Bulk status update filters out canManage: false vendors and keeps canManage: true vendors
    fireEvent.click(screen.getByTestId(`select-vendor-${managedByServer.id}`));
    fireEvent.click(screen.getByTestId(`select-vendor-${unmanagedByServer.id}`));
    fireEvent.click(screen.getByTestId('bulk-disable-vendors-button'));
    fireEvent.click(screen.getByTestId('confirm-bulk-status-button'));

    await waitFor(() => {
      expect(mockBulkStatus).toHaveBeenCalledWith(
        [managedByServer.id],
        false,
        [expect.objectContaining({ id: managedByServer.id })]
      );
    });
  });
});
