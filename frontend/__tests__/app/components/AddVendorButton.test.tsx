import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import AddVendorButton from '@/app/components/AddVendorButton';
import { useApp } from '@/lib/store';
import { validatePincode } from '@/lib/validationSchemas';
import { UI_STRINGS } from '@/lib/uiStrings';
import { CATEGORY_TAXONOMY_FIXTURE } from '../../../test-fixtures/categoryTaxonomy';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

jest.mock('@/lib/validationSchemas', () => {
  const actual = jest.requireActual('@/lib/validationSchemas');
  return {
    __esModule: true,
    ...actual,
    validatePincode: jest.fn(),
  };
});

const mockShowToast = jest.fn();
const mockAddBuyerVendor = jest.fn();
const mockEnsureCategoryTaxonomy = jest.fn();
const mockValidatePincode = validatePincode as jest.Mock;
const ADD_MODAL = UI_STRINGS.addVendorModal;
const CAT_SELECT = UI_STRINGS.vendorCategorySelect;

function setupStoreMock(overrides: Record<string, unknown> = {}) {
  (useApp as jest.Mock).mockReturnValue({
    showToast: mockShowToast,
    addBuyerVendor: mockAddBuyerVendor,
    categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE,
    ensureCategoryTaxonomy: mockEnsureCategoryTaxonomy,
    ...overrides,
  });
}

function fillCoreValidFields() {
  fireEvent.change(screen.getByLabelText(new RegExp(ADD_MODAL.companyNameLabel, 'i')), {
    target: { value: 'Alpha Precision Pvt Ltd' },
  });
  fireEvent.change(screen.getByLabelText(new RegExp(ADD_MODAL.contactPersonLabel, 'i')), {
    target: { value: 'Kiran Patel' },
  });
  fireEvent.change(screen.getByLabelText(new RegExp(`^${ADD_MODAL.phoneLabel}`, 'i')), {
    target: { value: '+91 9876543210' },
  });
  fireEvent.change(screen.getByLabelText(new RegExp(`^${ADD_MODAL.emailLabel}`, 'i')), {
    target: { value: 'kiran@alpha.in' },
  });
  fireEvent.change(screen.getByLabelText(new RegExp(`^${ADD_MODAL.cityLabel}`, 'i')), {
    target: { value: 'Pune' },
  });
  fireEvent.change(screen.getByLabelText(new RegExp(`^${ADD_MODAL.stateLabel}`, 'i')), {
    target: { value: 'Maharashtra' },
  });
  fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.pincodeVerification.pincodeLabel, 'i')), {
    target: { value: '411001' },
  });
  fireEvent.change(screen.getByLabelText(/Rating/i), {
    target: { value: '4.4' },
  });
  fireEvent.change(screen.getByLabelText(new RegExp(`^${ADD_MODAL.gstinLabel}`, 'i')), {
    target: { value: '27AABCU9603R1ZM' },
  });
}

describe('AddVendorButton', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setupStoreMock();
    mockValidatePincode.mockResolvedValue({
      isValid: true,
      postOffices: [{ Name: 'Shivajinagar', Pincode: '411001', District: 'Pune', State: 'Maharashtra' }],
    });
  });

  it('renders default trigger button, opens modal, calls ensureCategoryTaxonomy, and closes via Cancel/X/Backdrop', () => {
    render(<AddVendorButton />);
    const trigger = screen.getByTestId('open-add-vendor-modal');
    expect(trigger).toHaveTextContent(ADD_MODAL.heading);
    expect(trigger).toHaveClass('btn', 'btn-primary', 'btn-sm');

    fireEvent.click(trigger);
    expect(mockEnsureCategoryTaxonomy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('heading', { name: ADD_MODAL.heading })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: ADD_MODAL.cancelLabel }));
    expect(screen.queryByRole('heading', { name: ADD_MODAL.heading })).not.toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('close-add-vendor-modal'));
    expect(screen.queryByRole('heading', { name: ADD_MODAL.heading })).not.toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('add-vendor-modal-backdrop'));
    expect(screen.queryByRole('heading', { name: ADD_MODAL.heading })).not.toBeInTheDocument();
  });

  it('disables trigger button and prevents opening modal when disabled is true', () => {
    render(<AddVendorButton disabled={true} />);
    const trigger = screen.getByTestId('open-add-vendor-modal');
    expect(trigger).toBeDisabled();
    fireEvent.click(trigger);
    expect(screen.queryByRole('heading', { name: ADD_MODAL.heading })).not.toBeInTheDocument();
  });

  it('validates required fields, dismisses error banner, validates phone, rating, pincode, GSTIN, and missing category', async () => {
    render(<AddVendorButton buttonClassName="btn btn-primary btn-xs" iconSize={12} testId="custom-add-btn" />);
    const trigger = screen.getByTestId('custom-add-btn');
    expect(trigger).toHaveClass('btn-xs');
    fireEvent.click(trigger);

    // Required fields check (blank phone also sets phoneFieldError)
    fireEvent.click(screen.getByTestId('submit-add-vendor'));
    expect(screen.getByTestId('vendor-modal-error-banner')).toHaveTextContent(ADD_MODAL.requiredFieldsError);
    expect(mockShowToast).toHaveBeenCalledWith(ADD_MODAL.validationErrorTitle, ADD_MODAL.requiredFieldsError, 'warning');

    // Dismiss error banner
    fireEvent.click(screen.getByRole('button', { name: ADD_MODAL.dismissErrorAria }));
    expect(screen.queryByTestId('vendor-modal-error-banner')).not.toBeInTheDocument();

    fillCoreValidFields();

    // Invalid phone characters & short phone
    const phoneInput = screen.getByLabelText(new RegExp(`^${ADD_MODAL.phoneLabel}`, 'i'));
    fireEvent.change(phoneInput, { target: { value: '12345abc' } });
    expect(screen.getByText(ADD_MODAL.invalidPhoneError)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('submit-add-vendor'));
    expect(mockShowToast).toHaveBeenCalledWith(ADD_MODAL.invalidPhoneTitle, ADD_MODAL.invalidPhoneError, 'warning');

    // Fix phone, test invalid email on submit, then fix email
    fireEvent.change(phoneInput, { target: { value: '9876543210' } });
    const emailInput = screen.getByLabelText(new RegExp(`^${ADD_MODAL.emailLabel}`, 'i'));
    fireEvent.change(emailInput, { target: { value: 'not-an-email' } });
    fireEvent.click(screen.getByTestId('submit-add-vendor'));
    expect(mockShowToast).toHaveBeenCalledWith(ADD_MODAL.invalidEmailTitle, ADD_MODAL.invalidEmailError, 'warning');
    fireEvent.change(emailInput, { target: { value: 'kiran@alpha.in' } });

    // Test invalid rating
    fireEvent.change(screen.getByLabelText(/Rating/i), { target: { value: '5.5' } });
    fireEvent.click(screen.getByTestId('submit-add-vendor'));
    expect(mockShowToast).toHaveBeenCalledWith(ADD_MODAL.invalidRatingTitle, ADD_MODAL.invalidRatingError, 'warning');

    // Fix rating, test dummy pincode error
    fireEvent.change(screen.getByLabelText(/Rating/i), { target: { value: '4.5' } });
    const pincodeInput = screen.getByLabelText(new RegExp(UI_STRINGS.pincodeVerification.pincodeLabel, 'i'));
    fireEvent.change(pincodeInput, { target: { value: '111111' } });
    fireEvent.click(screen.getByTestId('submit-add-vendor'));
    expect(mockShowToast).toHaveBeenCalledWith(
      ADD_MODAL.invalidPincodeTitle,
      UI_STRINGS.pincodeVerification.invalidDummyPincode,
      'warning'
    );

    // Clear pincode first to reset pincodeError, then set valid pincode and test invalid GSTIN error
    fireEvent.change(pincodeInput, { target: { value: '' } });
    fireEvent.change(pincodeInput, { target: { value: '411001' } });
    const gstInput = screen.getByLabelText(new RegExp(`^${ADD_MODAL.gstinLabel}`, 'i'));
    fireEvent.change(gstInput, { target: { value: 'INVALIDGST12345' } });
    fireEvent.click(screen.getByTestId('submit-add-vendor'));
    expect(mockShowToast).toHaveBeenCalledWith(ADD_MODAL.invalidGstinTitle, expect.any(String), 'warning');

    // Clear GSTIN then set valid GSTIN, submit without division/category to exercise resolvedCategories.ok === false
    fireEvent.change(gstInput, { target: { value: '' } });
    fireEvent.change(gstInput, { target: { value: '27AABCU9603R1ZM' } });
    fireEvent.click(screen.getByTestId('submit-add-vendor'));
    expect(mockShowToast).toHaveBeenCalledWith(ADD_MODAL.categoryRequiredTitle, ADD_MODAL.categoryRequiredError, 'warning');
  });

  it('handles division multi-select, category tag addition/removal, duplicate/placeholder rejection, and successful submission', async () => {
    const createdVendor = { id: 'v-created-1', name: 'Alpha Precision Pvt Ltd', email: 'kiran@alpha.in' };
    mockAddBuyerVendor.mockResolvedValueOnce(createdVendor);
    const onVendorAdded = jest.fn();

    render(<AddVendorButton onVendorAdded={onVendorAdded} />);
    fireEvent.click(screen.getByTestId('open-add-vendor-modal'));
    fillCoreValidFields();

    // Auto-fill city/state when pincode resolves
    await waitFor(() => expect(mockValidatePincode).toHaveBeenCalledWith('411001'));

    // Add two divisions, remove second (non-primary), re-add, then remove first (primary shift) and second (empty clears minors)
    const divisionSelect = screen.getByLabelText(new RegExp(CAT_SELECT.divisionLabel, 'i'));
    const firstDivision = CATEGORY_TAXONOMY_FIXTURE[0].majorCategory;
    const secondDivision = CATEGORY_TAXONOMY_FIXTURE[1].majorCategory;
    fireEvent.change(divisionSelect, { target: { value: firstDivision } });
    fireEvent.change(divisionSelect, { target: { value: secondDivision } });
    fireEvent.click(screen.getByRole('button', { name: new RegExp(secondDivision, 'i') }));
    fireEvent.change(divisionSelect, { target: { value: secondDivision } });
    fireEvent.click(screen.getByRole('button', { name: new RegExp(firstDivision, 'i') }));
    fireEvent.click(screen.getByRole('button', { name: new RegExp(secondDivision, 'i') }));

    // Try adding empty, placeholder, and custom/taxonomy category tags
    const catInput = screen.getByPlaceholderText(CAT_SELECT.searchPlaceholder);
    const addTagBtn = screen.getByRole('button', { name: UI_STRINGS.vendorSelector.addTagButton });
    fireEvent.click(addTagBtn);
    fireEvent.change(catInput, { target: { value: 'Uncategorized' } });
    fireEvent.click(addTagBtn);
    expect(screen.getByTestId('vendor-modal-error-banner')).toHaveTextContent(ADD_MODAL.invalidDivisionError);

    // Custom unknown tag (inferredMajor is empty) + duplicate tag (case-insensitive)
    fireEvent.change(catInput, { target: { value: 'Custom Widget' } });
    fireEvent.click(addTagBtn);
    fireEvent.change(catInput, { target: { value: 'custom widget' } });
    fireEvent.click(addTagBtn);
    fireEvent.click(screen.getByRole('button', { name: /Custom Widget/i }));

    // Add a real category from taxonomy to infer division, then remove & re-add
    const sampleMinor = CATEGORY_TAXONOMY_FIXTURE[0].minorCategories[0];
    fireEvent.change(catInput, { target: { value: sampleMinor } });
    fireEvent.click(addTagBtn);
    fireEvent.click(screen.getByRole('button', { name: new RegExp(sampleMinor, 'i') }));
    fireEvent.change(catInput, { target: { value: sampleMinor } });
    fireEvent.click(addTagBtn);

    fireEvent.click(screen.getByTestId('submit-add-vendor'));

    await waitFor(() =>
      expect(mockAddBuyerVendor).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Alpha Precision Pvt Ltd',
          majorCategory: firstDivision,
          minorCategories: [sampleMinor],
          phone: '9876543210',
          email: 'kiran@alpha.in',
          gstin: '27AABCU9603R1ZM',
          source: 'buyer_manual',
        })
      )
    );
    await waitFor(() => expect(onVendorAdded).toHaveBeenCalledWith(createdVendor));
    expect(screen.queryByRole('heading', { name: ADD_MODAL.heading })).not.toBeInTheDocument();
  });

  it('forwards optional rfqId to addBuyerVendor and awaits onSuccess callback', async () => {
    const createdVendor = { id: 'v-rfq-99', name: 'Alpha Precision Pvt Ltd', email: 'kiran@alpha.in' };
    mockAddBuyerVendor.mockResolvedValueOnce(createdVendor);
    const mockEnsureVendors = jest.fn();
    setupStoreMock({ buyerVendors: [], ensureVendors: mockEnsureVendors });
    const onSuccess = jest.fn().mockResolvedValue(undefined);

    render(<AddVendorButton rfqId="rfq-mode-2-99" onSuccess={onSuccess} />);
    fireEvent.click(screen.getByTestId('open-add-vendor-modal'));
    expect(mockEnsureVendors).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('tab-select-existing-vendors'));
    expect(screen.getByText(/No existing vendors in your directory yet/i)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('tab-add-new-vendor'));
    fillCoreValidFields();

    const sampleMinor = CATEGORY_TAXONOMY_FIXTURE[0].minorCategories[0];
    fireEvent.change(screen.getByPlaceholderText(CAT_SELECT.searchPlaceholder), {
      target: { value: sampleMinor },
    });
    fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.vendorSelector.addTagButton }));
    fireEvent.click(screen.getByTestId('submit-add-vendor'));

    await waitFor(() =>
      expect(mockAddBuyerVendor).toHaveBeenCalledWith(
        expect.objectContaining({
          rfqId: 'rfq-mode-2-99',
          email: 'kiran@alpha.in',
        })
      )
    );
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(createdVendor));
  });

  it('keeps modal open when addBuyerVendor returns null and safely exits when optional store context helpers are omitted', async () => {
    mockAddBuyerVendor.mockResolvedValueOnce(null);
    const { rerender } = render(<AddVendorButton />);
    fireEvent.click(screen.getByTestId('open-add-vendor-modal'));
    fillCoreValidFields();

    const divisionSelect = screen.getByLabelText(/Division/i);
    fireEvent.change(divisionSelect, { target: { value: CATEGORY_TAXONOMY_FIXTURE[0].majorCategory } });
    const catInput = screen.getByPlaceholderText(CAT_SELECT.searchPlaceholder);
    fireEvent.change(catInput, { target: { value: CATEGORY_TAXONOMY_FIXTURE[0].minorCategories[0] } });
    fireEvent.click(screen.getByTestId('submit-add-vendor'));

    await waitFor(() => expect(mockAddBuyerVendor).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('submit-add-vendor')).not.toBeDisabled());
    expect(screen.getByRole('heading', { name: ADD_MODAL.heading })).toBeInTheDocument();

    // Missing addBuyerVendor / categoryTaxonomy / ensureCategoryTaxonomy guard
    setupStoreMock({
      addBuyerVendor: undefined,
      categoryTaxonomy: undefined,
      ensureCategoryTaxonomy: undefined,
    });
    rerender(<AddVendorButton />);
    fireEvent.click(screen.getByTestId('submit-add-vendor'));
    expect(mockAddBuyerVendor).toHaveBeenCalledTimes(1);
  });

  it('allows selecting and assigning existing buyer vendors to an RFQ, filtering by search, and switching to Add New Vendor', async () => {
    const existingVendors = [
      { id: 'v-ex-1', name: 'Alpha Metals', email: 'alpha@metals.in', majorCategory: 'Mechanical', city: 'Pune', source: 'buyer_uploaded' },
      { id: 'v-ex-2', name: 'Beta Polymers', email: 'beta@polymers.in', minorCategories: ['Chemicals'], location: 'Surat, Gujarat', source: 'buyer_uploaded' },
      { id: 'v-ex-3', name: 'Gamma Inactive', email: 'gamma@inactive.in', majorCategory: 'IT', city: 'Delhi', source: 'buyer_uploaded', status: 'Inactive' },
      { id: 'v-ex-4', name: 'Delta SelectedCat', email: 'delta@cat.in', vendorSelectedCategories: ['Valves'], city: 'Nashik', source: 'buyer_uploaded' },
      { id: 'v-ex-5', name: 'Epsilon MappedCat', email: 'eps@cat.in', clientMappedCategories: ['Pumps'], city: 'Nagpur', source: 'buyer_uploaded' },
      { id: 'v-ex-nocat', name: 'No Category Co', email: 'nocat@company.in', majorCategory: 'Uncategorized', minorCategories: [], city: 'Bengaluru', source: 'buyer_uploaded' },
      { id: 'v-ex-nocat2', name: 'Blank Category Co', email: 'blank@company.in', majorCategory: '', minorCategories: [], city: 'Pune', source: 'buyer_uploaded' },
      { id: 'v-net-99', name: 'Network Only Supplier', email: 'net@procucev.com', majorCategory: 'IT', city: 'Mumbai', source: 'procucev_network' },
    ];
    const mockEnsureVendors = jest.fn();
    const mockUpdateBuyerVendor = jest.fn().mockResolvedValue(true);
    setupStoreMock({
      buyerVendors: existingVendors,
      ensureVendors: mockEnsureVendors,
      updateBuyerVendor: mockUpdateBuyerVendor,
    });

    const authMod = require('@/lib/authClient');
    const tokenSpy = jest.spyOn(authMod.authClient, 'getToken').mockReturnValue('test-jwt-token');
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true }),
    })) as unknown as jest.Mock;

    const onSuccess = jest.fn().mockResolvedValue(undefined);

    try {
      const { rerender } = render(
        <AddVendorButton
          rfqId="rfq-100"
          assignedVendors={[{ vendorId: 'v-ex-1', vendorEmail: 'alpha@metals.in', name: 'Alpha Metals' }]}
          onSuccess={onSuccess}
        />
      );

      fireEvent.click(screen.getByTestId('open-add-vendor-modal'));
      expect(screen.getByTestId('tab-select-existing-vendors')).toHaveTextContent('Select Existing Vendors (7)');
      expect(screen.queryByTestId('existing-vendor-row-v-net-99')).not.toBeInTheDocument();
      expect(screen.getByText(/Already Assigned/i)).toBeInTheDocument();
      expect(screen.getByTestId('existing-vendor-row-v-ex-3')).toHaveTextContent('Inactive');
      expect((screen.getByTestId('existing-vendor-row-v-ex-3').querySelector('input[type="checkbox"]') as HTMLInputElement)).toBeDisabled();

      // Vendor without category is blocked from selection and shows + Add Category
      const noCatRow = screen.getByTestId('existing-vendor-row-v-ex-nocat');
      expect(noCatRow.querySelector('input[type="checkbox"]') as HTMLInputElement).toBeDisabled();
      fireEvent.click(screen.getByTestId('add-category-existing-vendor-v-ex-nocat2'));
      expect(screen.getByTestId('assign-existing-vendor-category-panel')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('cancel-assign-category'));
      expect(screen.queryByTestId('assign-existing-vendor-category-panel')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('add-category-existing-vendor-v-ex-nocat'));
      fireEvent.click(screen.getByTestId('save-assign-category'));
      expect(screen.getByTestId('vendor-modal-error-banner')).toHaveTextContent(ADD_MODAL.categoryRequiredError);

      const assignDivSelect = screen.getByLabelText(new RegExp(CAT_SELECT.divisionLabel, 'i'));
      const assignCatInput = screen.getByPlaceholderText(CAT_SELECT.searchPlaceholder);
      const assignAddTagBtn = screen.getByRole('button', { name: UI_STRINGS.vendorSelector.addTagButton });
      // Empty and placeholder tags
      fireEvent.click(assignAddTagBtn);
      fireEvent.change(assignCatInput, { target: { value: 'Uncategorized' } });
      fireEvent.click(assignAddTagBtn);
      expect(screen.getByTestId('vendor-modal-error-banner')).toHaveTextContent(ADD_MODAL.invalidDivisionError);

      // Select division 0 and division 1, remove both (resets), then infer division from minor tag and remove tag
      fireEvent.change(assignDivSelect, { target: { value: CATEGORY_TAXONOMY_FIXTURE[0].majorCategory } });
      fireEvent.change(assignDivSelect, { target: { value: CATEGORY_TAXONOMY_FIXTURE[1].majorCategory } });
      fireEvent.click(screen.getByRole('button', { name: new RegExp(CATEGORY_TAXONOMY_FIXTURE[0].majorCategory, 'i') }));
      fireEvent.click(screen.getByRole('button', { name: new RegExp(CATEGORY_TAXONOMY_FIXTURE[1].majorCategory, 'i') }));

      fireEvent.change(assignCatInput, { target: { value: CATEGORY_TAXONOMY_FIXTURE[0].minorCategories[0] } });
      fireEvent.click(assignAddTagBtn);
      fireEvent.click(screen.getByRole('button', { name: new RegExp(CATEGORY_TAXONOMY_FIXTURE[0].minorCategories[0], 'i') }));

      fireEvent.change(assignDivSelect, { target: { value: CATEGORY_TAXONOMY_FIXTURE[0].majorCategory } });
      fireEvent.change(assignCatInput, { target: { value: CATEGORY_TAXONOMY_FIXTURE[0].minorCategories[0] } });
      fireEvent.click(assignAddTagBtn);
      fireEvent.change(assignCatInput, { target: { value: CATEGORY_TAXONOMY_FIXTURE[0].minorCategories[0] } });
      fireEvent.click(assignAddTagBtn);

      mockUpdateBuyerVendor.mockResolvedValueOnce(false);
      fireEvent.click(screen.getByTestId('save-assign-category'));
      await waitFor(() => expect(mockUpdateBuyerVendor).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId('assign-existing-vendor-category-panel')).toBeInTheDocument();

      mockUpdateBuyerVendor.mockResolvedValueOnce(true);
      fireEvent.click(screen.getByTestId('save-assign-category'));
      await waitFor(() =>
        expect(mockUpdateBuyerVendor).toHaveBeenCalledWith('v-ex-nocat', {
          majorCategory: CATEGORY_TAXONOMY_FIXTURE[0].majorCategory,
          minorCategories: [CATEGORY_TAXONOMY_FIXTURE[0].minorCategories[0]],
        })
      );

      // Simulate store updating buyerVendors after updateBuyerVendor succeeds
      const updatedVendors = existingVendors.map((v) =>
        v.id === 'v-ex-nocat'
          ? {
              ...v,
              majorCategory: CATEGORY_TAXONOMY_FIXTURE[0].majorCategory,
              minorCategories: [CATEGORY_TAXONOMY_FIXTURE[0].minorCategories[0]],
            }
          : v
      );
      setupStoreMock({
        buyerVendors: updatedVendors,
        ensureVendors: mockEnsureVendors,
        updateBuyerVendor: mockUpdateBuyerVendor,
      });
      rerender(
        <AddVendorButton
          rfqId="rfq-100"
          assignedVendors={[{ vendorId: 'v-ex-1', vendorEmail: 'alpha@metals.in', name: 'Alpha Metals' }]}
          onSuccess={onSuccess}
        />
      );

      // Deselect auto-selected v-ex-nocat before continuing search/assign flow
      const noCatCheckboxAfter = screen.getByTestId('existing-vendor-row-v-ex-nocat').querySelector('input[type="checkbox"]') as HTMLInputElement;
      expect(noCatCheckboxAfter).not.toBeDisabled();
      expect(noCatCheckboxAfter.checked).toBe(true);
      fireEvent.click(noCatCheckboxAfter);

      // Clicking Assign with none selected shows validation error
      fireEvent.click(screen.getByTestId('submit-assign-existing-vendors'));
      expect(screen.getByTestId('vendor-modal-error-banner')).toHaveTextContent(/Please select at least one vendor/i);

      // Search with no match shows empty-search message, then search for Surat
      const searchInput = screen.getByTestId('existing-vendor-search');
      fireEvent.change(searchInput, { target: { value: 'zzzz-no-match' } });
      expect(screen.getByText(/No existing vendors match your search/i)).toBeInTheDocument();
      fireEvent.change(searchInput, { target: { value: 'Surat' } });
      expect(screen.queryByTestId('existing-vendor-row-v-ex-1')).not.toBeInTheDocument();
      expect(screen.getByTestId('existing-vendor-row-v-ex-2')).toBeInTheDocument();

      // Select, unselect, and re-select Beta Polymers, then assign
      const betaRow = screen.getByTestId('existing-vendor-row-v-ex-2');
      const checkbox = betaRow.querySelector('input[type="checkbox"]') as HTMLInputElement;
      fireEvent.click(checkbox);
      expect(screen.getByTestId('submit-assign-existing-vendors')).toHaveTextContent('Assign Selected (1)');
      fireEvent.click(checkbox);
      expect(screen.getByTestId('submit-assign-existing-vendors')).toHaveTextContent('Assign Selected (0)');
      fireEvent.click(checkbox);

      fireEvent.click(screen.getByTestId('submit-assign-existing-vendors'));
      await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(
        '/api/rfqs/rfq-100/assign-buyer-vendors',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ Authorization: 'Bearer test-jwt-token' }),
          body: JSON.stringify({ vendorIds: ['v-ex-2'] }),
        })
      ));
      await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(existingVendors[1]));

      // Re-open, switch to Add New Vendor tab and back
      fireEvent.click(screen.getByTestId('open-add-vendor-modal'));
      fireEvent.click(screen.getByTestId('tab-add-new-vendor'));
      expect(screen.getByTestId('submit-add-vendor')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('tab-select-existing-vendors'));
      expect(screen.getByTestId('existing-vendor-search')).toBeInTheDocument();

      // Handle API failure (with and without error message), excludedVendors (0 invited), and network failure cleanly
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          invitedCount: 0,
          excludedVendors: [{ name: 'No Category Co', reason: 'Vendor has no category assigned.' }],
        }),
      });
      const betaCheckbox2 = screen.getByTestId('existing-vendor-row-v-ex-2').querySelector('input[type="checkbox"]') as HTMLInputElement;
      fireEvent.click(betaCheckbox2);
      fireEvent.click(screen.getByTestId('submit-assign-existing-vendors'));
      await waitFor(() => expect(screen.getByTestId('vendor-modal-error-banner')).toHaveTextContent('Vendor has no category assigned.'));

      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        json: async () => ({ success: false, error: 'Vendor assignment failed' }),
      });
      fireEvent.click(screen.getByTestId('submit-assign-existing-vendors'));
      await waitFor(() => expect(screen.getByTestId('vendor-modal-error-banner')).toHaveTextContent('Vendor assignment failed'));

      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        json: async () => { throw new Error('bad json'); },
      });
      fireEvent.click(screen.getByTestId('submit-assign-existing-vendors'));
      await waitFor(() => expect(screen.getByTestId('vendor-modal-error-banner')).toHaveTextContent(/Failed to add selected vendors/i));

      (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Network down'));
      tokenSpy.mockReturnValueOnce(null);
      fireEvent.click(screen.getByTestId('submit-assign-existing-vendors'));
      await waitFor(() => expect(screen.getByTestId('vendor-modal-error-banner')).toHaveTextContent(/Network error/i));
    } finally {
      tokenSpy.mockRestore();
      global.fetch = originalFetch;
    }
  });
});
