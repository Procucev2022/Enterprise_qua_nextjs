import React from 'react';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import IngestionWizard, {
  resolveConfirmationVendorCount,
  resolveOwnVendorCount,
  isV2OrV3SourcingMode,
  setEnableMode3,
} from '@/app/buyer/ingestion-wizard';
import { AppProvider, useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { entitledSourcingModes, VENDOR_UPLOAD_HISTORY_STORAGE_KEY } from '@/lib/constants';
import { validatePincode } from '@/lib/validationSchemas';
import {
  extractLineItemsFromDocument,
  classifyLineItems,
  uploadRFQAttachment,
  createRFQ,
  requestVendorCategoryUpdateEmail,
} from '@/lib/rfqClient';
import { UI_STRINGS } from '@/lib/uiStrings';
import { CATEGORY_TAXONOMY_FIXTURE as categoriesData } from '../../../test-fixtures/categoryTaxonomy';
import { chooseCategory } from '../../../test-fixtures/categorySearch';
import type { ExtractedEntity, RFQExtractionResult, RFQItem, SourcingMode } from '@/lib/types';

const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }),
}));

jest.mock('@/lib/constants', () => {
  const actual = jest.requireActual('@/lib/constants');
  return {
    __esModule: true,
    ...actual,
    entitledSourcingModes: jest.fn((...args: any[]) => (actual.entitledSourcingModes as any)(...args)),
  };
});

jest.mock('@/lib/validationSchemas', () => {
  const actual = jest.requireActual('@/lib/validationSchemas');
  return {
    __esModule: true,
    ...actual,
    validatePincode: jest.fn((...args: any[]) => (actual.validatePincode as any)(...args)),
  };
});

jest.mock('@/lib/rfqClient', () => ({
  ...jest.requireActual('@/lib/rfqClient'),
  extractLineItemsFromDocument: jest.fn(),
  // buildExtractionRequest stages any binary upload (e.g. the .pdf fixtures
  // below) via this before calling extractLineItemsFromDocument — mocked so
  // that real step never hits the network in this suite.
  stageDocumentForExtraction: jest.fn().mockResolvedValue({ success: true, key: 'staged-test-key' }),
  classifyLineItems: jest.fn(),
  uploadRFQAttachment: jest.fn(),
  createRFQ: jest.fn(),
  requestVendorCategoryUpdateEmail: jest.fn().mockResolvedValue({ success: true, message: 'Email sent.' }),
}));

jest.mock('xlsx', () => ({
  read: jest.fn(() => ({ SheetNames: ['Sheet1'], Sheets: { Sheet1: {} } })),
  utils: {
    sheet_to_json: jest.fn(() => [
      ['Item', 'Qty', 'Unit'],
      ['Centrifugal Water Pump 500 GPM', 12, 'Units'],
      ['', '', ''],
    ]),
  },
}));

const EXTRACTION = UI_STRINGS.rfqExtraction;
const MODAL = UI_STRINGS.manualRfqModal;
const mockExtract = extractLineItemsFromDocument as jest.Mock;
const mockClassify = classifyLineItems as jest.Mock;
const mockAttach = uploadRFQAttachment as jest.Mock;
const mockCreateRFQ = createRFQ as jest.Mock;
const mockEmail = requestVendorCategoryUpdateEmail as jest.Mock;

function entity(overrides: Partial<ExtractedEntity> = {}): ExtractedEntity {
  return {
    id: 'ent-1',
    itemName: 'Centrifugal Water Pump 500 GPM',
    quantity: 12,
    unit: 'Units',
    targetDate: '2026-09-15',
    technicalSpecs: 'SS316 impeller',
    confidence: 90,
    category: 'Pumps & Accessories',
    majorCategory: 'Engineering Spares - Mechanical',
    minorCategory: 'Pumps & Accessories',
    ...overrides,
  };
}

function successResult(entities = [entity()], estimatedBudget: number | null = null): RFQExtractionResult {
  return {
    success: true,
    data: {
      title: 'Pump Requirement',
      category: 'Engineering Spares - Mechanical',
      targetDeliveryDate: '2026-09-15',
      estimatedBudget,
      extractedEntities: entities,
      source: 'web_portal',
    },
    classification: {
      totalExtracted: entities.length,
      accepted: entities.length,
      duplicatesRemoved: 0,
      needsReview: 0,
      autoClassified: entities.length,
    },
    extraction: { model: 'gemini-3.6-flash' },
  };
}

function mockCreatedRFQ(): RFQItem {
  return {
    id: 'rfq-new-1',
    rfqNumber: 'RFQ-2026-00450',
    title: 'Pump Requirement',
    category: 'Engineering Spares - Mechanical',
    status: 'Quotes Pending',
    sourcingMode: 'mode_2',
    quotesCount: 0,
    targetDeliveryDate: '2026-09-15',
    budget: 500000,
    deliveryLocation: 'Navi Mumbai Plant',
    deliveryPincode: '400701',
    attachments: [],
    createdAt: '2026-09-10T10:00:00Z',
    updatedAt: '2026-09-10T10:00:00Z',
    assignedVendors: [
      { id: 'v-1', name: 'Apex Industrial Supplies', email: 'apex@example.com', phone: '9876543210', city: 'Mumbai' },
    ],
    extractedEntities: [],
    quotes: [],
    chasingActive: false,
  };
}

/** A far-future target date, so the date field stays valid whenever the suite runs. */
const FUTURE_TARGET_DATE = '2099-12-01';
// The category the suite's Procucev and buyer vendor fixtures are built around.
const FIXTURE_MAJOR = 'Engineering Spares - Mechanical';
const FIXTURE_MINOR = 'Bearings & Accessories';

/**
 * Fills each mandatory field that is still blank: the title, the target date, every row's specification
 * and both categories. A field that already holds a value keeps the value the test gave it.
 */
function completeRFQFields() {
  const title = screen.getByLabelText(new RegExp(MODAL.titleLabel)) as HTMLInputElement;
  if (!title.value) fireEvent.change(title, { target: { value: 'Centrifugal pump replacement' } });
  const targetDate = screen.getByLabelText(new RegExp(MODAL.targetDateLabel)) as HTMLInputElement;
  if (!targetDate.value) fireEvent.change(targetDate, { target: { value: FUTURE_TARGET_DATE } });
  (screen.queryAllByPlaceholderText(MODAL.specsPlaceholder) as HTMLInputElement[]).forEach((spec) => {
    if (!spec.value) fireEvent.change(spec, { target: { value: 'Centrifugal, 5 HP, cast iron casing' } });
  });
  (screen.queryAllByLabelText(MODAL.colMajor) as HTMLSelectElement[]).forEach((major) => {
    if (!major.value) fireEvent.change(major, { target: { value: FIXTURE_MAJOR } });
  });
  (screen.queryAllByLabelText(MODAL.colMinor) as HTMLSelectElement[]).forEach((minor) => {
    if (!minor.value && !minor.disabled) chooseCategory(minor, FIXTURE_MINOR);
  });
}

/** Nothing is preselected, so a test that dispatches picks the sourcing mode it is about. */
function chooseSourcingMode(mode: SourcingMode) {
  fireEvent.click(screen.getByTestId(`sourcing-mode-btn-${mode}`));
}

function renderWizard(props: Partial<React.ComponentProps<typeof IngestionWizard>> = {}) {
  return render(
    <AppProvider>
      <IngestionWizard
        onComplete={props.onComplete || jest.fn()}
        onCancel={props.onCancel || jest.fn()}
        forceSubscription={props.forceSubscription || 'version_3'}
        forceRemainingFreeRFQs={props.forceRemainingFreeRFQs}
      />
    </AppProvider>
  );
}

const uploadFile = (file: File) => {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
};

const clickExtract = () =>
  fireEvent.click(screen.getByRole('button', { name: /Extract Line Items with AI/i }));

describe('IngestionWizard (Direct Manual Form with Top Document Upload)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExtract.mockResolvedValue(successResult());
    mockClassify.mockResolvedValue({
      success: true,
      data: {
        extractedEntities: [entity()],
      },
    });
    mockAttach.mockResolvedValue({
      success: true,
      data: {
        id: 'att-1',
        fileName: 'BOQ_Pumps.xlsx',
        fileSize: 1024,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        storagePath: 'rfq-attachments/att-1.xlsx',
        uploadedAt: new Date().toISOString(),
      },
    });
    mockCreateRFQ.mockResolvedValue({
      success: true,
      rfq: mockCreatedRFQ(),
    });
  });

  it('renders the direct manual form directly without step 1/2/3 cards', () => {
    renderWizard();

    // Verify step cards are hidden
    expect(screen.queryByTestId('wizard-step-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('wizard-step-2')).not.toBeInTheDocument();
    expect(screen.queryByTestId('wizard-step-3')).not.toBeInTheDocument();

    // Verify sections render directly
    expect(screen.getByText(/Upload Source Documents & Forwarded Emails/i)).toBeInTheDocument();
    expect(screen.getByText(/1. RFQ Details & Delivery Terms/i)).toBeInTheDocument();
    expect(screen.getByText(/2. Line Items Specification/i)).toBeInTheDocument();
    expect(screen.getByText(/3. Select Sourcing Mode/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Create RFQ/i })).toBeInTheDocument();
  });

  it('handles uploading BOQ and forwarded .eml files and shows them in the list', () => {
    renderWizard();

    const emailFile = new File(['Subject: RFQ Requisition'], 'requisition.eml', { type: 'message/rfc822' });
    uploadFile(emailFile);

    expect(screen.getByText('requisition.eml')).toBeInTheDocument();
    expect(screen.getByText(/Uploaded Documents \(1\)/i)).toBeInTheDocument();

    // Remove file
    const removeBtn = screen.getByTitle('Remove file');
    fireEvent.click(removeBtn);
    expect(screen.queryByText('requisition.eml')).not.toBeInTheDocument();
  });

  it('extracts line items with AI and populates title, budget, and line items', async () => {
    renderWizard();

    uploadFile(new File(['binary'], 'BOQ_Pumps.xlsx', { type: '' }));
    clickExtract();

    expect(await screen.findByText(/Extraction Complete/i)).toBeInTheDocument();
    expect(screen.getByTestId('extraction-duration-badge')).toHaveTextContent(/^\d+\.\ds$/);
    expect(screen.getByText(/Successfully extracted/i)).toHaveTextContent(/in \d+\.\ds$/);
    expect(await screen.findByDisplayValue('Pump Requirement')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Centrifugal Water Pump 500 GPM')).toBeInTheDocument();
  });

  it('extracts and displays all 100 valid items from bulk multi-worksheet file without arbitrary 10-item limit', async () => {
    const bulk100 = Array.from({ length: 100 }, (_, i) =>
      entity({
        id: `ent-bulk-${i + 1}`,
        itemName: `Procurement Valve ${i + 1}`,
        quantity: i + 1,
        unit: 'Nos',
        technicalSpecs: `Spec Grade ${i + 1}`,
      })
    );

    mockExtract.mockResolvedValueOnce(successResult(bulk100));

    renderWizard();

    uploadFile(new File(['binary content'], 'Bulk_200_Worksheet_Items.xlsx', { type: '' }));
    clickExtract();

    expect(await screen.findByText(/Extraction Complete/i)).toBeInTheDocument();
    expect(await screen.findByText(/Successfully extracted/i)).toHaveTextContent('100 line items');
    expect(screen.getByDisplayValue('Procurement Valve 1')).toBeInTheDocument();
  });

  it('allows adding, editing, and deleting line items in the table', () => {
    renderWizard();

    // Click Add Line Item — the button now also appears below the last line
    // item (so the buyer doesn't have to scroll back to the top), so with an
    // item already present there are two matches; either works the same way.
    const addBtn = screen.getAllByRole('button', { name: /Add Line Item/i })[0];
    fireEvent.click(addBtn);

    const itemInputs = screen.getAllByPlaceholderText(MODAL.itemPlaceholder);
    expect(itemInputs.length).toBe(2);

    fireEvent.change(itemInputs[0], { target: { value: 'Ball Valves 2 inch' } });
    expect(itemInputs[0]).toHaveValue('Ball Valves 2 inch');

    // Remove the second item
    const deleteButtons = screen.getAllByTitle('Remove line item');
    fireEvent.click(deleteButtons[1]);
    expect(screen.getAllByPlaceholderText(MODAL.itemPlaceholder).length).toBe(1);
  });

  it('auto-categorizes line items when clicking Auto-Categorize All (AI)', async () => {
    renderWizard();

    const itemInput = screen.getByPlaceholderText(MODAL.itemPlaceholder);
    fireEvent.change(itemInput, { target: { value: 'Centrifugal Pump' } });

    const classifyBtn = screen.getByRole('button', { name: /Auto-Categorize All \(AI\)/i });
    fireEvent.click(classifyBtn);

    await waitFor(() => expect(mockClassify).toHaveBeenCalled(), { timeout: 4000 });
  });

  it('switches sourcing mode when selecting from dropdown', () => {
    renderWizard();

    const select = screen.getByRole('combobox', { name: /Sourcing Mode/i }) as HTMLSelectElement;
    // Nothing is preselected, so the select shows its placeholder.
    expect(select.value).toBe('');

    fireEvent.change(select, { target: { value: 'mode_3' } });
    expect(select.value).toBe('mode_3');
  });

  it('renders horizontal sourcing mode selection buttons, switches modes, and does not show Hybrid Active', () => {
    renderWizard();

    // Verify all four horizontal buttons are rendered with UI_STRINGS labels
    const btn0 = screen.getByTestId('sourcing-mode-btn-mode_0');
    const btn1 = screen.getByTestId('sourcing-mode-btn-mode_1');
    const btn2 = screen.getByTestId('sourcing-mode-btn-mode_2');
    const btn3 = screen.getByTestId('sourcing-mode-btn-mode_3');

    expect(btn0).toHaveTextContent(UI_STRINGS.sourcingModeVersions.mode_0);
    expect(btn1).toHaveTextContent(UI_STRINGS.sourcingModeVersions.mode_1);
    expect(btn2).toHaveTextContent(UI_STRINGS.sourcingModeVersions.mode_2);
    expect(btn3).toHaveTextContent(UI_STRINGS.sourcingModeVersions.mode_3);

    // Nothing is preselected: every mode starts unchecked.
    expect(btn0).toHaveAttribute('aria-checked', 'false');
    expect(btn1).toHaveAttribute('aria-checked', 'false');
    expect(btn2).toHaveAttribute('aria-checked', 'false');
    expect(btn3).toHaveAttribute('aria-checked', 'false');

    // Switch to Mode 0
    fireEvent.click(btn0);
    expect(btn0).toHaveAttribute('aria-checked', 'true');
    expect(btn2).toHaveAttribute('aria-checked', 'false');

    // Switch to Mode 1
    fireEvent.click(btn1);
    expect(btn1).toHaveAttribute('aria-checked', 'true');
    expect(btn0).toHaveAttribute('aria-checked', 'false');

    // Switch to Mode 3
    fireEvent.click(btn3);
    expect(btn3).toHaveAttribute('aria-checked', 'true');
    expect(btn1).toHaveAttribute('aria-checked', 'false');

    // Switch back to Mode 2
    fireEvent.click(btn2);
    expect(btn2).toHaveAttribute('aria-checked', 'true');

    // Verify "Hybrid Active" is never rendered in the document
    expect(screen.queryByText(/Hybrid Active/i)).not.toBeInTheDocument();
  });

  it('validates required fields on submission and dispatches RFQ on valid input', async () => {
    const onComplete = jest.fn();
    renderWizard({ onComplete });

    // Submit with empty required fields
    const submitBtn = screen.getByRole('button', { name: /Create RFQ/i });
    fireEvent.click(submitBtn);

    const MANUAL = UI_STRINGS.manualRfq;
    expect(screen.getByText(new RegExp(MANUAL.deliveryLocationRequired, 'i'))).toBeInTheDocument();
    expect(screen.getByText(new RegExp(MANUAL.deliveryPincodeRequired, 'i'))).toBeInTheDocument();

    // Fill required delivery fields
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Navi Mumbai Plant' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '400701' },
    });

    // Fill the required line item fields
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'Centrifugal Water Pump' },
    });

    const [majorSelect, minorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: categoriesData[0].majorCategory } });
    chooseCategory(minorSelect, categoriesData[0].minorCategories[0]);

    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), {
      target: { value: '10' },
    });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), {
      target: { value: 'Units' },
    });

    // Now choose a mode and submit
    chooseSourcingMode('mode_2');
    completeRFQFields();
    fireEvent.click(submitBtn);

    await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalled());
    expect(await screen.findByText('RFQ Dispatched Successfully!')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));
    expect(onComplete).toHaveBeenCalled();
  });

  it('keeps Add Line Item button in header and renders 50+ line items in main page flow with overflow-visible and no inner scrollbar', () => {
    renderWizard();

    // Initial state: 1 line item, Add Line Item button is in header
    const addBtn = screen.getByRole('button', { name: /Add Line Item/i });
    expect(addBtn).toBeInTheDocument();

    // Add up to 50 items
    for (let i = 0; i < 49; i++) {
      fireEvent.click(addBtn);
    }

    const items = screen.getAllByPlaceholderText(MODAL.itemPlaceholder);
    expect(items.length).toBe(50);
    expect(screen.getByText(/2\. Line Items Specification \(50\)/i)).toBeInTheDocument();

    // Table wrapper renders all rows in main page flow with overflow-visible and no inner scrollbar
    const tableWrapper = screen.getByTestId('line-items-scroll-container');
    expect(tableWrapper.className).toContain('overflow-visible');
    expect(tableWrapper.className).not.toMatch(/\bmax-h-/);
    expect(tableWrapper.className).not.toContain('overflow-y-auto');
    expect(tableWrapper.className).not.toContain('overflow-y-scroll');
    expect(tableWrapper.className).not.toContain('overflow-hidden');

    // Footer submit button remains accessible without Cancel button
    expect(screen.getByRole('button', { name: /Create RFQ/i })).toBeInTheDocument();
  });

  it('renders Clear Form and Create RFQ without a Cancel button in the pinned footer', () => {
    renderWizard();

    expect(screen.queryByRole('button', { name: /^Cancel$/i })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Clear Form/i }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole('button', { name: /Create RFQ/i })).toBeInTheDocument();
  });

  it('resets all form fields and uploaded documents when clicking Clear Form', () => {
    renderWizard();

    // Fill some fields
    const titleInput = screen.getByPlaceholderText(MODAL.titlePlaceholder);
    fireEvent.change(titleInput, { target: { value: 'Custom Title' } });
    expect(titleInput).toHaveValue('Custom Title');

    const locationInput = screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder);
    fireEvent.change(locationInput, { target: { value: 'Location A' } });
    expect(locationInput).toHaveValue('Location A');

    // Click Clear Form without files
    const clearButtons = screen.getAllByRole('button', { name: /Clear Form/i });
    fireEvent.click(clearButtons[0]);

    expect(titleInput).toHaveValue('');
    expect(locationInput).toHaveValue('');
  });

  it('resets uploaded files when Clear Form is clicked with files', () => {
    renderWizard();

    // Upload a document
    const docFile = new File(['content'], 'test-spec.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    uploadFile(docFile);
    expect(screen.getByText('test-spec.docx')).toBeInTheDocument();

    const clearButtons = screen.getAllByRole('button', { name: /Clear Form/i });
    fireEvent.click(clearButtons[0]);

    expect(screen.queryByText('test-spec.docx')).not.toBeInTheDocument();
  });

  it('handles file input triggers and file additions', () => {
    renderWizard();

    // Clicking Select Document button triggers file input
    const selectFilesBtn = screen.getByRole('button', { name: /Select (Document|Files)/i });
    fireEvent.click(selectFilesBtn);

    // Add document file
    const docFile = new File(['specs content'], 'specification.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    uploadFile(docFile);
    expect(screen.getByText('specification.docx')).toBeInTheDocument();
  });

  it('handles extraction error and extraction without files gracefully', async () => {
    renderWizard();

    // Extract without files
    clickExtract();

    // Upload file and simulate failure response
    const badFile = new File(['dummy'], 'corrupt.xlsx', { type: 'application/vnd.ms-excel' });
    uploadFile(badFile);

    mockExtract.mockResolvedValueOnce({
      success: false,
      error: 'Corrupt file structure',
    });
    clickExtract();

    await waitFor(() => {
      expect(screen.getByText(/Corrupt file structure/i)).toBeInTheDocument();
    });

    // Simulate extraction throwing exception. A thrown error is an unexpected
    // client-side fault, so the banner shows the generic unreadable-response copy
    // rather than leaking the raw exception message to the buyer.
    mockExtract.mockRejectedValueOnce(new Error('Network failure parsing document'));
    clickExtract();

    await waitFor(() => {
      expect(screen.getByText(EXTRACTION.unreadableResponse)).toBeInTheDocument();
    });
  });

  it('shows a reason-specific message and a manual-entry action when extraction fails', async () => {
    renderWizard();

    uploadFile(new File(['dummy'], 'scan.pdf', { type: 'application/pdf' }));

    // No server-supplied error, only a machine reason: the banner must resolve the
    // reason to its specific guidance rather than the generic fallback.
    mockExtract.mockResolvedValueOnce({ success: false, reason: 'DOCUMENT_TOO_LARGE' });
    clickExtract();

    await waitFor(() => {
      expect(
        screen.getByText(EXTRACTION.reasonMessages.DOCUMENT_TOO_LARGE)
      ).toBeInTheDocument();
    });

    // The explicit recovery action takes the buyer into manual entry: it dismisses
    // the banner and ensures there is a line item to key into.
    const manualBtn = screen.getByRole('button', { name: new RegExp(EXTRACTION.manualEntryAction, 'i') });
    fireEvent.click(manualBtn);

    await waitFor(() => {
      expect(
        screen.queryByText(EXTRACTION.reasonMessages.DOCUMENT_TOO_LARGE)
      ).not.toBeInTheDocument();
    });
    // A line item to key into is now present.
    expect(screen.getAllByPlaceholderText(MODAL.itemPlaceholder).length).toBeGreaterThan(0);
  });

  it('retries a failed extraction with the selected document', async () => {
    renderWizard();
    uploadFile(new File(['dummy'], 'scan.pdf', { type: 'application/pdf' }));

    mockExtract.mockResolvedValueOnce({ success: false, reason: 'AI_FAILED' });
    mockExtract.mockResolvedValueOnce(successResult());
    clickExtract();

    await waitFor(() => {
      expect(screen.getByText(EXTRACTION.reasonMessages.AI_FAILED)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: EXTRACTION.retryAction }));

    await waitFor(() => expect(mockExtract).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(screen.queryByText(EXTRACTION.reasonMessages.AI_FAILED)).not.toBeInTheDocument();
    });
  });

  it('shows the friendly fallback message without exposing raw debug details on failed extraction', async () => {
    renderWizard();
    uploadFile(new File(['dummy'], 'scan.pdf', { type: 'application/pdf' }));

    const detail = 'gemini-3.8-flash: Gemini responded 400: API key not valid';
    mockExtract.mockResolvedValueOnce({ success: false, reason: 'AI_FAILED', detail });
    clickExtract();

    await waitFor(() =>
      expect(screen.getByText(EXTRACTION.reasonMessages.AI_FAILED)).toBeInTheDocument()
    );
    expect(screen.queryByText(EXTRACTION.errorDetailLabel)).not.toBeInTheDocument();
    expect(screen.queryByText(detail)).not.toBeInTheDocument();
  });

  it('handles auto-categorization errors and empty line items', async () => {
    renderWizard();

    // Line item with empty name should trigger warning when categorizing
    const classifyBtn = screen.getByRole('button', { name: /Auto-Categorize All \(AI\)/i });
    fireEvent.click(classifyBtn);

    // Add item with name
    const itemInput = screen.getByPlaceholderText(MODAL.itemPlaceholder);
    fireEvent.change(itemInput, { target: { value: 'High Pressure Valve' } });

    // Mock classify failure
    mockClassify.mockResolvedValueOnce({
      success: false,
      error: 'AI Classifier quota exceeded',
    });
    fireEvent.click(classifyBtn);
    await waitFor(() => expect(mockClassify).toHaveBeenCalled(), { timeout: 4000 });

    // Mock classify throwing exception
    mockClassify.mockRejectedValueOnce(new Error('Classification connection timeout'));
    fireEvent.click(classifyBtn);
    await waitFor(() => expect(mockClassify).toHaveBeenCalled(), { timeout: 4000 });
  });

  it('allows updating general RFQ fields and line item details', () => {
    renderWizard();

    // Update title, major category, delivery date, budget
    const titleInput = screen.getByPlaceholderText(MODAL.titlePlaceholder);
    fireEvent.change(titleInput, { target: { value: 'Annual Maintenance Spares' } });

    const budgetInput = screen.getByPlaceholderText('e.g. 500000');
    fireEvent.change(budgetInput, { target: { value: '750000' } });

    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    // Change technical specs
    const specsInput = within(row).getByPlaceholderText(MODAL.specsPlaceholder);
    fireEvent.change(specsInput, { target: { value: 'Class 300 Flanged' } });
    expect(specsInput).toHaveValue('Class 300 Flanged');
  });

  it('handles RFQ creation submission failures and errors', async () => {
    renderWizard();
    chooseSourcingMode('mode_2');

    // Fill minimum required fields
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Dahej Port Complex' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '392130' },
    });

    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'TMT Rebars Fe550D' },
    });
    const [majorSelect, minorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: categoriesData[0].majorCategory } });
    chooseCategory(minorSelect, categoriesData[0].minorCategories[0]);
    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), {
      target: { value: '50' },
    });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), {
      target: { value: 'MT' },
    });

    // Upload attachment that fails upload
    mockAttach.mockRejectedValueOnce(new Error('Storage S3 upload timeout'));
    uploadFile(new File(['file'], 'specs.pdf', { type: 'application/pdf' }));

    // Mock createRFQ failure
    mockCreateRFQ.mockResolvedValueOnce({
      success: false,
      error: 'Database constraint violation during RFQ creation',
    });

    completeRFQFields();
    const submitBtn = screen.getByRole('button', { name: /Create RFQ/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(screen.getByText(/Database constraint violation during RFQ creation/i)).toBeInTheDocument();
    });

    // Mock createRFQ exception
    mockCreateRFQ.mockRejectedValueOnce(new Error('Network error during dispatch'));
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(screen.getByText(/Network error during dispatch/i)).toBeInTheDocument();
    });
  });

  it('handles drag-and-drop events on the drop zone', () => {
    renderWizard();

    const dropZone = screen.getByText(/Drag and drop BOQ spreadsheets/i).closest('div')!;

    fireEvent.dragOver(dropZone, { dataTransfer: { files: [] } });
    fireEvent.dragLeave(dropZone);

    const droppedFile = new File(['dropped'], 'dropped.pdf', { type: 'application/pdf' });
    fireEvent.drop(dropZone, { dataTransfer: { files: [droppedFile] } });

    expect(screen.getByText('dropped.pdf')).toBeInTheDocument();
  });

  it('leaves unmatched line items unchanged when auto-categorize response omits them', async () => {
    renderWizard();

    // Add a second row so one item id ("ent-1" from the mocked response) won't match either.
    const itemInput = screen.getByPlaceholderText(MODAL.itemPlaceholder);
    fireEvent.change(itemInput, { target: { value: 'Unmatched Item' } });

    mockClassify.mockResolvedValueOnce({
      success: true,
      data: {
        extractedEntities: [entity({ id: 'some-other-id' })],
      },
    });

    const classifyBtn = screen.getByRole('button', { name: /Auto-Categorize All \(AI\)/i });
    fireEvent.click(classifyBtn);

    await waitFor(() => expect(mockClassify).toHaveBeenCalled(), { timeout: 4000 });
    expect(screen.getByDisplayValue('Unmatched Item')).toBeInTheDocument();
  });

  it('applies the matched category onto its own line item when ids align', async () => {
    renderWizard();

    // Extract an item with NO category so Auto-Categorize sends it to the server.
    // (Items that already carry a category are left untouched.) The id is
    // deterministically "ent-1" from the mock entity so the response aligns.
    mockExtract.mockResolvedValueOnce(
      successResult([entity({ id: 'ent-1', category: '', majorCategory: '', minorCategory: '' })])
    );
    uploadFile(new File(['binary'], 'BOQ_Pumps.xlsx', { type: '' }));
    clickExtract();
    await waitFor(() => expect(mockExtract).toHaveBeenCalled());

    mockClassify.mockResolvedValueOnce({
      success: true,
      data: {
        extractedEntities: [
          entity({ id: 'ent-1', majorCategory: categoriesData[0].majorCategory, minorCategory: categoriesData[0].minorCategories[0] }),
        ],
      },
    });

    const classifyBtn = screen.getByRole('button', { name: /Auto-Categorize All \(AI\)/i });
    fireEvent.click(classifyBtn);

    await waitFor(() => expect(mockClassify).toHaveBeenCalled(), { timeout: 4000 });
    expect(screen.getByDisplayValue(categoriesData[0].majorCategory)).toBeInTheDocument();
  });

  it('changes the target delivery date field', () => {
    renderWizard();

    const dateInput = document.getElementById('rfq-date') as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '2026-12-01' } });
    expect(dateInput).toHaveValue('2026-12-01');
  });

  it('ignores a file input change carrying no files and one carrying an empty file list', () => {
    renderWizard();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;

    fireEvent.change(input, { target: { files: null } });
    expect(screen.queryByText(/Uploaded Documents/i)).not.toBeInTheDocument();

    fireEvent.change(input, { target: { files: [] } });
    expect(screen.queryByText(/Uploaded Documents/i)).not.toBeInTheDocument();
  });

  it('applies fallback values when the extraction response omits optional fields', async () => {
    renderWizard();
    uploadFile(new File(['binary'], 'BOQ_Pumps.xlsx', { type: '' }));

    mockExtract.mockResolvedValueOnce({
      success: true,
      data: {
        title: '',
        category: '',
        targetDeliveryDate: '',
        estimatedBudget: null,
        extractedEntities: [],
        source: 'web_portal',
      },
      classification: undefined,
      extraction: undefined,
    });

    clickExtract();
    await waitFor(() => expect(mockExtract).toHaveBeenCalled());
    expect(screen.getByText(/Extraction Complete/i)).toBeInTheDocument();
  });

  it('refreshes delivery location, pincode, and target date from a re-extracted document without requiring Clear Form first', async () => {
    // The extracted pincode starts a debounced postal lookup that rewrites the
    // location to "City, State". That race made this test pass or fail with
    // machine load; it is about re-extraction, so the lookup is held off here.
    const realValidatePincode = (validatePincode as jest.Mock).getMockImplementation();
    (validatePincode as jest.Mock).mockImplementation(async () => ({ isValid: false, unverified: true, message: '' }));
    try {
      await runReExtractionScenario();
    } finally {
      (validatePincode as jest.Mock).mockImplementation(realValidatePincode);
    }
  });

  async function runReExtractionScenario() {
    renderWizard();

    // First document: extraction fills delivery location/pincode/date.
    uploadFile(new File(['binary'], 'RFQ_Mumbai.xlsx', { type: '' }));
    mockExtract.mockResolvedValueOnce({
      success: true,
      data: {
        title: 'Mumbai Order',
        category: '',
        targetDeliveryDate: '2026-09-15',
        deliveryLocation: 'Navi Mumbai Plant',
        deliveryPincode: '400701',
        estimatedBudget: null,
        extractedEntities: [entity({ id: 'ent-1' })],
        source: 'web_portal',
      },
      classification: undefined,
      extraction: undefined,
    });
    clickExtract();
    await waitFor(() => expect(mockExtract).toHaveBeenCalledTimes(1));

    expect(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder)).toHaveValue('Navi Mumbai Plant');
    expect(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder)).toHaveValue('400701');
    expect(screen.getByLabelText(/Target Delivery Date/i)).toHaveValue('2026-09-15');

    // Second document uploaded and extracted WITHOUT clicking Clear Form —
    // its own, different delivery terms must win, not the first document's.
    uploadFile(new File(['binary'], 'RFQ_Pune.xlsx', { type: '' }));
    mockExtract.mockResolvedValueOnce({
      success: true,
      data: {
        title: 'Pune Order',
        category: '',
        targetDeliveryDate: '2026-11-20',
        deliveryLocation: 'Pune Depot',
        deliveryPincode: '411001',
        estimatedBudget: null,
        extractedEntities: [entity({ id: 'ent-2', itemName: 'Gate Valve' })],
        source: 'web_portal',
      },
      classification: undefined,
      extraction: undefined,
    });
    clickExtract();
    await waitFor(() => expect(mockExtract).toHaveBeenCalledTimes(2), { timeout: 10000 });

    await waitFor(
      () => {
        expect(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder)).toHaveValue('Pune Depot');
      },
      { timeout: 10000 }
    );
    expect(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder)).toHaveValue('411001');
    expect(screen.getByLabelText(/Target Delivery Date/i)).toHaveValue('2026-11-20');
  }

  it('falls back to a default message when extraction fails without an error string', async () => {
    renderWizard();
    uploadFile(new File(['binary'], 'BOQ_Pumps.xlsx', { type: '' }));

    mockExtract.mockResolvedValueOnce({ success: false });
    clickExtract();

    await waitFor(() => {
      expect(screen.getByText(new RegExp(EXTRACTION.unreadableResponse, 'i'))).toBeInTheDocument();
    });
  });

  it('falls back to a default message when extraction throws without a message', async () => {
    renderWizard();
    uploadFile(new File(['binary'], 'BOQ_Pumps.xlsx', { type: '' }));

    mockExtract.mockRejectedValueOnce(new Error());
    clickExtract();

    await waitFor(() => {
      expect(screen.getByText(new RegExp(EXTRACTION.unreadableResponse, 'i'))).toBeInTheDocument();
    });
  });

  it('falls back to a default message when auto-categorize fails without an error string', async () => {
    renderWizard();
    fireEvent.change(screen.getByPlaceholderText(MODAL.itemPlaceholder), { target: { value: 'Item A' } });

    mockClassify.mockResolvedValueOnce({ success: false });
    fireEvent.click(screen.getByRole('button', { name: /Auto-Categorize All \(AI\)/i }));

    await waitFor(() => expect(mockClassify).toHaveBeenCalled(), { timeout: 4000 });
  });

  it('leaves a blank item blank when the server cannot classify it', async () => {
    renderWizard();
    // Extract a blank-category item so Auto-Categorize sends it to the server.
    mockExtract.mockResolvedValueOnce(
      successResult([entity({ id: 'ent-1', itemName: 'Mystery Item', category: '', majorCategory: '', minorCategory: '' })])
    );
    uploadFile(new File(['binary'], 'BOQ_Pumps.xlsx', { type: '' }));
    clickExtract();
    await waitFor(() => expect(mockExtract).toHaveBeenCalled());

    // Server returns the row with no category it could confidently assign.
    mockClassify.mockResolvedValueOnce({
      success: true,
      data: {
        extractedEntities: [{ ...entity({ id: 'ent-1', itemName: 'Mystery Item' }), majorCategory: '', minorCategory: '' }],
      },
    });

    fireEvent.click(screen.getByRole('button', { name: /Auto-Categorize All \(AI\)/i }));
    await waitFor(() => expect(mockClassify).toHaveBeenCalled(), { timeout: 4000 });

    // The item is still present and its major category select is left blank —
    // never guessed into an unrelated category.
    expect(screen.getByDisplayValue('Mystery Item')).toBeInTheDocument();
  });

  it('drops a failed attachment upload result but still dispatches the RFQ', async () => {
    renderWizard();
    chooseSourcingMode('mode_2');

    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Pune Depot' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '411001' },
    });
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'Gate Valves' },
    });
    const [majorSelect, minorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: categoriesData[0].majorCategory } });
    chooseCategory(minorSelect, categoriesData[0].minorCategories[0]);
    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '5' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Units' } });

    uploadFile(new File(['file'], 'specs.pdf', { type: 'application/pdf' }));
    mockAttach.mockResolvedValueOnce({ success: false, error: 'rejected' });

    completeRFQFields();
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

    await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalled());
  });

  it('ignores a second submit click while a dispatch is already in flight', async () => {
    renderWizard();
    chooseSourcingMode('mode_2');

    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Chennai Yard' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '600001' },
    });
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'Steel Plates' },
    });
    const [majorSelect, minorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: categoriesData[0].majorCategory } });
    chooseCategory(minorSelect, categoriesData[0].minorCategories[0]);
    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '3' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'MT' } });

    let resolveCreate: (v: any) => void;
    mockCreateRFQ.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreate = resolve;
      })
    );

    const submitBtn = screen.getByRole('button', { name: /Create RFQ/i });
    completeRFQFields();
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);

    resolveCreate!({ success: true, rfq: mockCreatedRFQ() });
    await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalledTimes(1));
  });

  it('falls back to default messages when RFQ creation fails or throws without details', async () => {
    renderWizard();
    chooseSourcingMode('mode_2');

    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Kolkata Yard' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '700001' },
    });
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'Copper Wire' },
    });
    const [majorSelect, minorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: categoriesData[0].majorCategory } });
    chooseCategory(minorSelect, categoriesData[0].minorCategories[0]);
    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '20' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Rolls' } });

    const submitBtn = screen.getByRole('button', { name: /Create RFQ/i });

    mockCreateRFQ.mockResolvedValueOnce({ success: false });
    completeRFQFields();
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(screen.getByText(/Failed to create RFQ\./i)).toBeInTheDocument();
    });

    mockCreateRFQ.mockRejectedValueOnce(new Error());
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(screen.getByText(/Failed to dispatch RFQ\./i)).toBeInTheDocument();
    });
  });

  it('ignores a drop event that carries no files', () => {
    renderWizard();
    const dropZone = screen.getByText(/Drag and drop BOQ spreadsheets/i).closest('div')!;

    fireEvent.drop(dropZone, { dataTransfer: {} });
    expect(screen.queryByText(/Uploaded Documents/i)).not.toBeInTheDocument();
  });

  it('clears the budget and quantity fields back to empty', () => {
    renderWizard();

    const budgetInput = screen.getByPlaceholderText('e.g. 500000');
    fireEvent.change(budgetInput, { target: { value: '750000' } });
    fireEvent.change(budgetInput, { target: { value: '' } });
    expect(budgetInput).toHaveValue(null);

    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    const qtyInput = within(row).getByPlaceholderText(MODAL.qtyPlaceholder);
    fireEvent.change(qtyInput, { target: { value: '9' } });
    fireEvent.change(qtyInput, { target: { value: '' } });
    expect(qtyInput).toHaveValue(null);
  });

  it('supports multi-digit budget, comma-formatted paste, and handles currency key intercept', () => {
    renderWizard();

    const budgetInput = screen.getByPlaceholderText('e.g. 500000');
    // Multi-digit entry
    fireEvent.change(budgetInput, { target: { value: '5000000' } });
    expect(budgetInput).toHaveValue(5000000);

    // Paste with formatted Indian currency (commas and currency symbol)
    fireEvent.paste(budgetInput, {
      clipboardData: { getData: () => '₹ 25,00,000' },
    });
    expect(budgetInput).toHaveValue(2500000);

    // Paste with non-numeric text
    fireEvent.paste(budgetInput, {
      clipboardData: { getData: () => 'N/A' },
    });
    expect(budgetInput).toHaveValue(2500000);

    // Keydown for comma, rupee, and dollar
    expect(fireEvent.keyDown(budgetInput, { key: ',' })).toBe(false);
    expect(fireEvent.keyDown(budgetInput, { key: '₹' })).toBe(false);
    expect(fireEvent.keyDown(budgetInput, { key: '$' })).toBe(false);
    expect(fireEvent.keyDown(budgetInput, { key: '5' })).toBe(true);
  });

  it('adds the first line item from the empty-state button', () => {
    renderWizard();

    // Remove the default line item to reach the empty state.
    const deleteBtn = screen.getByTitle('Remove line item');
    fireEvent.click(deleteBtn);
    expect(screen.getByText(/No line items added yet\./i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Add First Line Item/i }));
    expect(screen.getByPlaceholderText(MODAL.itemPlaceholder)).toBeInTheDocument();
  });
});


describe('IngestionWizard: Mode 1 private vendor roster preview', () => {
  const realFetch = global.fetch;

  afterEach(() => {
    global.fetch = realFetch;
  });

  // Overrides only the /api/bootstrap vendors list; every other URL (category
  // taxonomy, RFQs, etc.) still goes through jest.setup.ts's real default
  // fetch mock, so the category dropdowns stay populated.
  function serveBootstrap(vendors: Array<Record<string, unknown>>) {
    global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
      if (typeof url === 'string' && url.includes('/api/bootstrap')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { vendors, buyerAccounts: [], evaluations: [], auditLogs: [], aiFeed: [], systemConfig: {} },
          }),
        }) as any;
      }
      return (realFetch as any)(url, init);
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockCreateRFQ.mockResolvedValue({ success: true, rfq: mockCreatedRFQ() });
  });

  it('shows the empty-roster state and blocks dispatch when the buyer has no uploaded vendors for Version 1', async () => {
    serveBootstrap([]);
    renderWizard();

    fireEvent.click(screen.getByTestId('mode-mode_1'));
    await waitFor(() => expect(screen.getByText('No Private Vendors Uploaded Yet')).toBeInTheDocument());
    expect(screen.getByText('0 Suppliers Found')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Navi Mumbai Plant' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '400701' },
    });
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'Centrifugal Water Pump' },
    });
    const [majorSelect, minorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: categoriesData[0].majorCategory } });
    chooseCategory(minorSelect, categoriesData[0].minorCategories[0]);
    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '10' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Units' } });

    completeRFQFields();
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

    await waitFor(() => expect(screen.getByText(/(Mode 1|Version 1).*requires at least one private vendor/i)).toBeInTheDocument());
    expect(mockCreateRFQ).not.toHaveBeenCalled();
  });

  it('lists the buyer-uploaded vendors, shows category/rating, and dispatches strictly to them on save', async () => {
    serveBootstrap([
      {
        id: 'v-hist-1',
        name: 'Apex Industrial Dynamics',
        contactPerson: 'Rajesh Nair',
        email: 'rajesh@apex.in',
        phone: '+91 98200 11111',
        source: 'historical_purchase_dump',
        majorCategory: 'Engineering Spares - Mechanical',
        // A string, not an array — exercises the comma-split fallback branch.
        minorCategories: 'Abrasives, Grinding Wheels',
        rating: 4.8,
      },
      // No name/email/phone/contactPerson/majorCategory: exercises every fallback.
      { id: 'v-hist-2', source: 'historical_purchase_dump' },
      // Not buyer-uploaded: must be excluded from both the preview and the payload.
      { id: 'v-cm-1', name: 'Category Manager Vendor', source: 'category_manager_upload' },
    ]);
    renderWizard();

    fireEvent.click(screen.getByTestId('mode-mode_1'));
    await waitFor(() => expect(screen.getByText('2 Suppliers Found')).toBeInTheDocument());
    expect(screen.getByText('Apex Industrial Dynamics')).toBeInTheDocument();
    expect(screen.getByText('Rajesh Nair')).toBeInTheDocument();
    expect(screen.getByText('rajesh@apex.in')).toBeInTheDocument();
    expect(screen.getByText('+91 98200 11111')).toBeInTheDocument();
    expect(screen.getAllByText('Engineering Spares - Mechanical').length).toBeGreaterThan(0);
    expect(screen.getByText('4.8')).toBeInTheDocument();
    expect(screen.queryByText('Category Manager Vendor')).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Navi Mumbai Plant' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '400701' },
    });
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'Centrifugal Water Pump' },
    });
    const [majorSelect, minorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: 'Engineering Spares - Mechanical' } });
    chooseCategory(minorSelect, 'Abrasives');
    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '10' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Units' } });

    completeRFQFields();
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

    await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalled());
    // v-hist-2 has no majorCategory (its whole purpose in this fixture is
    // testing the display fallback above) — it correctly cannot match the
    // "Engineering Spares - Mechanical" category selected on the line item,
    // so it's excluded from the dispatch payload even though the preview
    // above showed it (that happened before a category was selected).
    expect(mockCreateRFQ.mock.calls[0][0].assignedVendors).toEqual([
      {
        id: 'v-hist-1',
        name: 'Apex Industrial Dynamics',
        email: 'rajesh@apex.in',
        contactPerson: 'Rajesh Nair',
        phone: '+91 98200 11111',
        source: 'historical_purchase_dump',
        vendorCategory: 'Client List',
      },
    ]);
  });

  it('allows buyer to view category mismatched vendors and send category update email', async () => {
    serveBootstrap([
      {
        id: 'v-mismatch-1',
        name: 'Delta Bearings',
        email: 'delta@bearings.com',
        source: 'historical_purchase_dump',
        majorCategory: 'Civil Works',
      },
    ]);
    renderWizard();

    fireEvent.click(screen.getByTestId('mode-mode_1'));
    await waitFor(() => expect(screen.getByText('1 Suppliers Found')).toBeInTheDocument());

    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    const [majorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: 'Engineering Spares - Mechanical' } });

    await waitFor(() => expect(screen.getAllByText(/Category Mismatch/i).length).toBeGreaterThan(0));

    const mismatchTab = screen.getByRole('button', { name: /Category Mismatch/i });
    fireEvent.click(mismatchTab);

    const sendEmailBtn = screen.getByRole('button', { name: /Send Email to Update Category/i });
    expect(sendEmailBtn).toBeInTheDocument();

    fireEvent.click(sendEmailBtn);

    await waitFor(() => expect(screen.getByText(UI_STRINGS.vendorCategoryUpdate.completedButton)).toBeInTheDocument());
  });

  it('Mode 2 also assigns the buyer\'s private roster — a category match alone no longer grants vendor visibility, so it must actually be invited', async () => {
    serveBootstrap([
      {
        id: 'v-hist-1',
        name: 'Apex Industrial Dynamics',
        source: 'historical_purchase_dump',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Abrasives'],
      },
    ]);
    renderWizard();
    chooseSourcingMode('mode_2');
    // Wait for the bootstrap vendor to actually hydrate into buyerVendors
    // before submitting — otherwise the form dispatches before context state
    // catches up, and assignedVendors comes back empty regardless of the fix.
    await waitFor(() => expect(screen.getByText(/1 (Hybrid|Private) Suppliers Matched/i)).toBeInTheDocument());

    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Navi Mumbai Plant' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '400701' },
    });
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'Centrifugal Water Pump' },
    });
    const [majorSelect, minorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: 'Engineering Spares - Mechanical' } });
    chooseCategory(minorSelect, 'Abrasives');
    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '10' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Units' } });

    completeRFQFields();
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

    await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalled());
    expect(mockCreateRFQ.mock.calls[0][0].assignedVendors).toEqual([
      {
        id: 'v-hist-1',
        name: 'Apex Industrial Dynamics',
        email: null,
        contactPerson: 'Apex Industrial Dynamics',
        phone: null,
        source: 'historical_purchase_dump',
        vendorCategory: 'Client List',
      },
    ]);
  });

  it('preserves buyerId, buyerAccountId, addedByBuyerCompany, and source on Mode 2 client-list assignedVendors', async () => {
    serveBootstrap([
      {
        id: 'v-own-meta-1',
        name: 'Owner Meta Suppliers',
        email: 'sales@ownmeta.in',
        contactPerson: 'Anil Sharma',
        phone: '9820099999',
        source: 'buyer_uploaded',
        buyerId: 'buyer-acc-77',
        buyerAccountId: 'buyer-acc-77',
        addedByBuyerCompany: 'Buyer Titan Corp',
        majorCategory: FIXTURE_MAJOR,
        minorCategories: ['Abrasives'],
      },
    ]);
    renderWizard();
    chooseSourcingMode('mode_2');
    await waitFor(() => expect(screen.getByText(/1 (Hybrid|Private) Suppliers Matched/i)).toBeInTheDocument());

    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Navi Mumbai Plant' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '400701' },
    });
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'Grinding Discs' },
    });
    const [majorSelect, minorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: FIXTURE_MAJOR } });
    chooseCategory(minorSelect, 'Abrasives');
    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '20' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Nos' } });

    completeRFQFields();
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

    await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalled());
    expect(mockCreateRFQ.mock.calls[0][0].assignedVendors).toEqual([
      {
        id: 'v-own-meta-1',
        name: 'Owner Meta Suppliers',
        email: 'sales@ownmeta.in',
        contactPerson: 'Anil Sharma',
        phone: '9820099999',
        source: 'buyer_uploaded',
        buyerId: 'buyer-acc-77',
        buyerAccountId: 'buyer-acc-77',
        addedByBuyerCompany: 'Buyer Titan Corp',
        vendorCategory: 'Client List',
      },
    ]);
  });



  it('the upload drop zone highlights on drag-over and unhighlights on drag-leave', () => {
    renderWizard();
    const dropZone = screen.getByText(/Drag and drop BOQ spreadsheets/i).closest('div')!;
    fireEvent.dragOver(dropZone);
    fireEvent.dragLeave(dropZone);
    fireEvent.click(dropZone);
    // No visible assertion needed beyond "doesn't throw" — this exercises the
    // isDraggingDoc state branches; the highlight class itself is covered by
    // this not crashing and the zone staying in the document.
    expect(screen.getByText(/Drag and drop BOQ spreadsheets/i)).toBeInTheDocument();
  });

  it('"Extract Line Items with AI" is disabled until a file is selected', () => {
    renderWizard();
    expect(screen.getByRole('button', { name: /Extract Line Items with AI/i })).toBeDisabled();
  });

  describe('IngestionWizard: Quota exhaustion and upgrade plan', () => {
    it('shows quota exhausted warning banner and upgrade plan button when remaining free RFQs are 0 on free_trial', () => {
      render(
        <AppProvider>
          <IngestionWizard
            forceSubscription="free_trial"
            forceRemainingFreeRFQs={0}
            onComplete={jest.fn()}
            onCancel={jest.fn()}
          />
        </AppProvider>
      );

      expect(screen.getByTestId('ingestion-wizard-quota-exhausted-banner')).toBeInTheDocument();
      expect(screen.getByText(EXTRACTION.quotaExhaustedTitle)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /Please Upgrade Your Plan/i })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Create RFQ/i })).not.toBeInTheDocument();
    });

    it('does not show quota exhausted banner when buyer has remaining free RFQs', () => {
      render(
        <AppProvider>
          <IngestionWizard
            forceSubscription="free_trial"
            forceRemainingFreeRFQs={3}
            onComplete={jest.fn()}
            onCancel={jest.fn()}
          />
        </AppProvider>
      );

      expect(screen.queryByTestId('ingestion-wizard-quota-exhausted-banner')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Create RFQ/i })).toBeInTheDocument();
    });

    it('does not show quota exhausted banner for paid subscription plans', () => {
      render(
        <AppProvider>
          <IngestionWizard
            forceSubscription="version_2"
            forceRemainingFreeRFQs={0}
            onComplete={jest.fn()}
            onCancel={jest.fn()}
          />
        </AppProvider>
      );

      expect(screen.queryByTestId('ingestion-wizard-quota-exhausted-banner')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Create RFQ/i })).toBeInTheDocument();
    });

    it('opens RfqUpgradePlanModal when clicking unentitled Mode 1 or Mode 2 with exhausted credits', () => {
      render(
        <AppProvider>
          <IngestionWizard
            forceSubscription="free_trial"
            forceRemainingFreeRFQs={0}
            onComplete={jest.fn()}
            onCancel={jest.fn()}
          />
        </AppProvider>
      );

      // Sourcing mode buttons
      const btn1 = screen.getByTestId('sourcing-mode-btn-mode_1');
      fireEvent.click(btn1);

      // RfqUpgradePlanModal should open
      expect(screen.getByTestId('rfq-upgrade-plan-modal')).toBeInTheDocument();
      expect(screen.getByText(/You don't have credits to publish the RFQ in Mode 1/i)).toBeInTheDocument();
    });

    it('opens RfqUpgradePlanModal when clicking Upgrade Plan CTA on the quota banner', () => {
      render(
        <AppProvider>
          <IngestionWizard
            forceSubscription="free_trial"
            forceRemainingFreeRFQs={0}
            onComplete={jest.fn()}
            onCancel={jest.fn()}
          />
        </AppProvider>
      );

      const upgradeLinks = screen.getAllByRole('link', { name: /Upgrade Plan/i });
      fireEvent.click(upgradeLinks[0]);

      expect(screen.getByTestId('rfq-upgrade-plan-modal')).toBeInTheDocument();
    });
  });

  describe('RFQ Success Popup Dynamic Procucev Vendor Count Retrieval', () => {
    it('resolveConfirmationVendorCount resolves dynamically retrieved Procucev vendor count for Version 0, 2, and 3', () => {
      // Version 0 with a category but no assignment list falls back to the
      // server's count (the count is only distrusted when no category exists).
      expect(resolveConfirmationVendorCount({ sourcingMode: 'mode_0', category: 'Steels', procucevVendorCount: 7 })).toBe(7);
      expect(resolveConfirmationVendorCount({ sourcingMode: 'v0', category: 'Steels', procucevVendorCount: 4 })).toBe(4);
      // Version 0 WITH an assignment list reports who was actually invited,
      // overriding a directory-wide (and here, inflated) server count.
      expect(
        resolveConfirmationVendorCount({
          sourcingMode: 'mode_0',
          procucevVendorCount: 20030,
          assignedVendors: [
            { id: 'pv-a', source: 'procucev_network' },
            { id: 'pv-b', source: 'procucev_network' },
          ],
        })
      ).toBe(2);

      // Version 2: Hybrid sourcing plan Procucev network vendors (category present)
      expect(resolveConfirmationVendorCount({ sourcingMode: 'mode_2', category: 'Steels', procucevVendorCount: 15 })).toBe(15);
      expect(resolveConfirmationVendorCount({ sourcingMode: 'version_2', category: 'Steels', procucevVendorCount: 9 })).toBe(9);

      // Version 3: AI Autonomous Sourcing Plan Procucev network vendors (category present)
      expect(resolveConfirmationVendorCount({ sourcingMode: 'mode_3', category: 'Steels', procucevVendorCount: 22 })).toBe(22);
      expect(resolveConfirmationVendorCount({ sourcingMode: 'v3', category: 'Steels', procucevVendorCount: 18 })).toBe(18);

      // Version 1: Private roster only uses assignedVendors
      expect(
        resolveConfirmationVendorCount({
          sourcingMode: 'mode_1',
          assignedVendors: [{ id: 'pv-1', name: 'Private Vendor 1' }, { id: 'pv-2', name: 'Private Vendor 2' }],
        })
      ).toBe(2);

      // Fallback for network sourcing modes filters out buyer-owned vendors.
      expect(
        resolveConfirmationVendorCount({
          sourcingMode: 'mode_0',
          assignedVendors: [
            { id: 'pv-1', source: 'procucev_network' },
            { id: 'pv-2', source: 'procucev_network' },
            { id: 'v-buyer-1', source: 'buyer_uploaded' },
          ],
        })
      ).toBe(2);
      // Version 2 and 3 return only Procucev network vendors from fallback pool.
      expect(
        resolveConfirmationVendorCount({
          sourcingMode: 'mode_2',
          assignedVendors: [
            { id: 'pv-3', source: 'procucev_network' },
            { id: 'v-buyer-2', source: 'buyer_uploaded' },
          ],
        })
      ).toBe(1);
      expect(
        resolveConfirmationVendorCount({
          sourcingMode: 'mode_3',
          assignedVendors: [
            { id: 'pv-4', source: 'procucev_network' },
            { id: 'v-buyer-3', source: 'buyer_uploaded' },
          ],
        })
      ).toBe(1);
      expect(
        resolveConfirmationVendorCount({
          sourcingMode: 'mode_1',
          procucevVendorCount: 99,
          assignedVendors: [{ id: 'pv-private-1' }],
        })
      ).toBe(1);

      // Null, empty, or missing rfq returns 0
      expect(resolveConfirmationVendorCount(null)).toBe(0);
      expect(resolveConfirmationVendorCount({})).toBe(0);
    });

    it('ignores a category-less whole-directory procucevVendorCount and reports the invited count', () => {
      // The exact production payload: no category anywhere, no vendors invited,
      // but the backend returns a 20030 whole-directory tally. The modal must
      // show 0 (nobody was invited), never 20030.
      expect(
        resolveConfirmationVendorCount({
          sourcingMode: 'mode_0',
          category: null,
          procucevVendorCount: 20030,
          assignedVendors: [],
          extractedEntities: [{ category: '', majorCategory: '', minorCategory: '' }],
        })
      ).toBe(0);

      // Same guard for V2/V3 when no category is selected.
      expect(
        resolveConfirmationVendorCount({
          sourcingMode: 'mode_3',
          category: '',
          procucevVendorCount: 9999,
          assignedVendors: [],
          extractedEntities: [{ category: '' }],
        })
      ).toBe(0);

      // Once a category IS present, the server/invited count is honoured again.
      expect(
        resolveConfirmationVendorCount({
          sourcingMode: 'mode_0',
          category: 'Engineering Spares - Mechanical',
          procucevVendorCount: 5,
          assignedVendors: [],
        })
      ).toBe(5);

      // A category on a line item (not the header) still counts as a signal.
      expect(
        resolveConfirmationVendorCount({
          sourcingMode: 'mode_0',
          category: null,
          procucevVendorCount: 5,
          assignedVendors: [],
          extractedEntities: [{ majorCategory: 'Electrical' }],
        })
      ).toBe(5);
    });

    it('resolveOwnVendorCount reports the buyer private vendors separately from the Procucev network', () => {
      // V3 with a mixed roster: 1 private (Client List) + 2 Procucev Network.
      const mixedV3 = {
        sourcingMode: 'mode_3',
        procucevVendorCount: 2,
        assignedVendors: [
          { id: 'own-1', name: 'Amma Solution', vendorCategory: 'Client List' },
          { id: 'proc-1', name: 'Mamta Electrics', vendorCategory: 'Procucev Network' },
          { id: 'proc-2', name: 'Raja Electricals', vendorCategory: 'Procucev Network' },
        ],
      };
      // The two boxes report distinct, correct values — no more duplicate count.
      expect(resolveOwnVendorCount(mixedV3)).toBe(1);
      expect(resolveConfirmationVendorCount(mixedV3)).toBe(2);

      // V2 behaves the same way for the private/Procucev split.
      const mixedV2 = {
        sourcingMode: 'mode_2',
        assignedVendors: [
          { id: 'own-a', name: 'Private A', vendorCategory: 'Client List' },
          { id: 'own-b', name: 'Private B', vendorCategory: 'Client List' },
          { id: 'proc-a', name: 'Network A', vendorCategory: 'Procucev Network' },
        ],
      };
      expect(resolveOwnVendorCount(mixedV2)).toBe(2);

      // V1: the box shows the full private roster.
      expect(
        resolveOwnVendorCount({
          sourcingMode: 'mode_1',
          assignedVendors: [{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }],
        })
      ).toBe(2);

      // Null / empty is safe.
      expect(resolveOwnVendorCount(null)).toBe(0);
      expect(resolveOwnVendorCount({})).toBe(0);
    });

    it('isV2OrV3SourcingMode is true only for V2/V3 aliases, false for everything else', () => {
      for (const m of ['mode_2', 'v2', 'version_2', 'mode_3', 'v3', 'version_3']) {
        expect(isV2OrV3SourcingMode(m)).toBe(true);
      }
      for (const m of ['mode_0', 'v0', 'version_0', 'mode_1', 'v1', 'version_1', '', null, undefined]) {
        expect(isV2OrV3SourcingMode(m)).toBe(false);
      }
    });

    it('displays the dynamically retrieved Procucev vendor count in the confirmation modal for Version 0, 2, and 3', async () => {
      setEnableMode3(true);
      try {
        // Simulate backend response with dynamically retrieved procucevVendorCount: 6 for Version 3
        mockCreateRFQ.mockResolvedValueOnce({
          success: true,
          rfq: {
            ...mockCreatedRFQ(),
            sourcingMode: 'mode_3',
            procucevVendorCount: 6,
          },
        });

        renderWizard();
        chooseSourcingMode('mode_3');

        // Fill in required fields
        fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
          target: { value: 'Navi Mumbai Plant' },
        });
        fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
          target: { value: '400701' },
        });

        const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
        fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
          target: { value: 'Precision Industrial Valve' },
        });
        fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), {
          target: { value: '8' },
        });
        fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), {
          target: { value: 'Nos' },
        });

        // Submit RFQ
        completeRFQFields();
        fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

        await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalled());
        expect(await screen.findByText('RFQ Dispatched Successfully!')).toBeInTheDocument();

        // The dedicated "Procucev Vendors" box renders the server's 6 dynamically
        // (NOT a hardcoded 'AI Blind').
        expect(screen.queryByText('AI Blind')).not.toBeInTheDocument();
        const procucevBox = screen.getByTestId('confirmation-procucev-vendor-box');
        expect(procucevBox).toBeInTheDocument();
        expect(screen.getByTestId('confirmation-procucev-vendor-count')).toHaveTextContent('6');
        expect(within(procucevBox).getByText('Procucev Vendors')).toBeInTheDocument();

        // The "Your Invited Vendors" box counts only the buyer's own roster — none
        // in this flow — so it reads 0 rather than duplicating the Procucev count.
        expect(screen.getByTestId('confirmation-vendor-count')).toHaveTextContent('0');
      } finally {
        setEnableMode3(false);
      }
    });

    it('shows the actual invited Procucev count for Version 0, not the directory-wide tally', async () => {
      // The backend reports a huge directory-wide procucevVendorCount, but the
      // RFQ was actually dispatched to just the 2 vendors in assignedVendors.
      // The modal must show 2 (who was invited), never 20030.
      mockCreateRFQ.mockResolvedValueOnce({
        success: true,
        rfq: {
          ...mockCreatedRFQ(),
          sourcingMode: 'mode_0',
          procucevVendorCount: 20030,
          assignedVendors: [
            { id: 'pv-1', name: 'Network Supplier One', source: 'procucev_network' },
            { id: 'pv-2', name: 'Network Supplier Two', source: 'procucev_network' },
          ],
        },
      });

      renderWizard();
      chooseSourcingMode('mode_0');

      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
        target: { value: 'Navi Mumbai Plant' },
      });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
        target: { value: '400701' },
      });

      const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
        target: { value: 'Standard Fasteners' },
      });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), {
        target: { value: '50' },
      });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), {
        target: { value: 'Boxes' },
      });

      completeRFQFields();
      fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

      await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalled());
      expect(await screen.findByText('RFQ Dispatched Successfully!')).toBeInTheDocument();

      const countEl = screen.getByTestId('confirmation-vendor-count');
      expect(countEl).toHaveTextContent('2');
      expect(countEl).not.toHaveTextContent('20030');

      // V0 is NOT a Procucev-network-expansion version, so the dedicated box is hidden.
      expect(screen.queryByTestId('confirmation-procucev-vendor-box')).not.toBeInTheDocument();
    });

    it('displays the backend vendor count for Version 2 on the submitted RFQ', async () => {
      mockCreateRFQ.mockResolvedValueOnce({
        success: true,
        rfq: {
          ...mockCreatedRFQ(),
          sourcingMode: 'mode_2',
          procucevVendorCount: 11,
        },
      });

      renderWizard();
      chooseSourcingMode('mode_2');

      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
        target: { value: 'Navi Mumbai Plant' },
      });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
        target: { value: '400701' },
      });

      const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
        target: { value: 'Precision Industrial Valve' },
      });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), {
        target: { value: '8' },
      });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), {
        target: { value: 'Nos' },
      });

      completeRFQFields();
      fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

      await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalled());
      expect(await screen.findByText('RFQ Dispatched Successfully!')).toBeInTheDocument();

      // V2 (Hybrid) shows the dedicated Procucev Vendors box with the server's 11.
      expect(screen.getByTestId('confirmation-procucev-vendor-box')).toBeInTheDocument();
      expect(screen.getByTestId('confirmation-procucev-vendor-count')).toHaveTextContent('11');
      // The "Your Invited Vendors" box counts only the buyer's own roster (0 here).
      expect(screen.getByTestId('confirmation-vendor-count')).toHaveTextContent('0');
    });
  });

  describe('PIN code auto-population of Delivery Location', () => {
    test('auto-populates city and state into delivery location on entering a valid PIN code', async () => {
      renderWizard();

      const pincodeInput = screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder);
      const locationInput = screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder) as HTMLInputElement;

      expect(locationInput.value).toBe('');

      // Enter valid PIN code (e.g. 400701 -> Navi Mumbai, Maharashtra)
      fireEvent.change(pincodeInput, { target: { value: '400701' } });
      fireEvent.blur(pincodeInput);

      await waitFor(() => {
        expect(locationInput.value).toBe('Navi Mumbai, Maharashtra');
      });
    });

    test('resolves delivery location from postal API response if available', async () => {
      const realFetch = global.fetch;
      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        if (typeof url === 'string' && url.includes('api.postalpincode.in')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => [
              {
                Status: 'Success',
                PostOffice: [
                  {
                    Name: 'Connaught Place',
                    District: 'Central Delhi',
                    State: 'Delhi',
                  },
                ],
              },
            ],
          }) as any;
        }
        return (realFetch as any)(url, init);
      });

      renderWizard();

      const pincodeInput = screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder);
      const locationInput = screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder) as HTMLInputElement;

      fireEvent.change(pincodeInput, { target: { value: '110001' } });
      fireEvent.blur(pincodeInput);

      await waitFor(() => {
        expect(locationInput.value).toBe('Central Delhi, Delhi');
      });

      global.fetch = realFetch;
    });
  });

});

describe('IngestionWizard: Mode 3 Top Procucev Network Vendors (360° ranking)', () => {
  beforeAll(() => {
    setEnableMode3(true);
  });

  afterAll(() => {
    setEnableMode3(false);
  });
  // Captured fresh per test so the fallback and restore use the genuine
  // jest.setup default fetch, never a leaked override from a prior describe.
  let realFetch: typeof global.fetch;

  afterEach(() => {
    global.fetch = realFetch;
  });

  // The V3 panel fetches the Procucev network via GET /api/vendors?buyerId=all.
  // Serve a small ranked-able pool for that URL; every other URL falls through
  // to jest.setup.ts's default mock so the category dropdowns stay populated.
  function serveProcucevNetwork(vendors: Array<Record<string, unknown>>) {
    global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
      if (typeof url === 'string' && url.includes('/api/vendors') && url.includes('buyerId=all')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: vendors,
            pagination: { page: 1, pageSize: 100, total: vendors.length, totalPages: 1 },
          }),
        }) as any;
      }
      return (realFetch as any)(url, init);
    }) as any;
  }

  const NEAR = {
    id: 'proc-near',
    name: 'Nearby Pumps Pvt Ltd',
    source: 'procucev_network',
    majorCategory: 'Engineering Spares - Mechanical',
    minorCategories: ['Pumps & Accessories'],
    pincode: '400702',
    rating: 4.6,
    email: 'sales@nearbypumps.in',
    contactPerson: 'N. Rao',
    phone: '+91 90000 11111',
  };
  const FAR = {
    id: 'proc-far',
    name: 'Distant Valves Co',
    source: 'procucev_network',
    majorCategory: 'Engineering Spares - Mechanical',
    minorCategories: ['Pumps & Accessories'],
    pincode: '110001',
    rating: 4.9,
    email: 'sales@distantvalves.in',
    contactPerson: 'D. Singh',
    phone: '+91 90000 22222',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    realFetch = global.fetch;
    mockCreateRFQ.mockResolvedValue({ success: true, rfq: mockCreatedRFQ() });
  });

  async function enterMode3WithCategoryAndLocation() {
    renderWizard();
    fireEvent.click(screen.getByTestId('mode-mode_3'));

    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Navi Mumbai Plant' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '400701' },
    });
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'Centrifugal Water Pump' },
    });
    const [majorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: 'Engineering Spares - Mechanical' } });
  }

  it('renders the top Procucev network vendors ranked by category and location, with their category on each card', async () => {
    serveProcucevNetwork([FAR, NEAR]);
    await enterMode3WithCategoryAndLocation();

    await waitFor(() => expect(screen.getByTestId('procucev-v3-panel')).toBeInTheDocument());
    await waitFor(() => expect(screen.getAllByTestId('procucev-v3-vendor').length).toBe(2));

    // Both network vendors surface, each with their sourcing category on the card.
    expect(screen.getByText('Nearby Pumps Pvt Ltd')).toBeInTheDocument();
    expect(screen.getByText('Distant Valves Co')).toBeInTheDocument();
    expect(screen.getAllByTestId('procucev-v3-vendor-category').length).toBe(2);

    // The geographically closer vendor (same PIN district as 400701) ranks first.
    const cards = screen.getAllByTestId('procucev-v3-vendor');
    expect(within(cards[0]).getByText('Nearby Pumps Pvt Ltd')).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('preferredPincode=400701'), expect.anything());
  });

  it('selects all / deselects all and dispatches the chosen Procucev vendors', async () => {
    const sessionSpy = jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
      id: 'usr-ext-1',
      email: 'buyer@externalcorp.com',
      name: 'External Buyer',
      role: 'buyer',
      orgId: 'org-ext',
      orgName: 'External Corp',
    });
    try {
      serveProcucevNetwork([NEAR, FAR]);
      await enterMode3WithCategoryAndLocation();

      await waitFor(() => expect(screen.getAllByTestId('procucev-v3-vendor').length).toBe(2));

      // Select all → both selected.
      fireEvent.click(screen.getByTestId('procucev-v3-select-all'));
      expect(await screen.findByText('2 of 2 selected')).toBeInTheDocument();

      // Deselect all → none selected.
      fireEvent.click(screen.getByTestId('procucev-v3-select-all'));
      expect(await screen.findByText('0 of 2 selected')).toBeInTheDocument();

      // Single-select one vendor by clicking its card (scoped to the card so a
      // confirmation modal from an earlier test can never shadow the match).
      const nearCard = (await screen.findAllByTestId('procucev-v3-vendor')).find((c) =>
        within(c).queryByText('Nearby Pumps Pvt Ltd')
      ) as HTMLElement;
      expect(nearCard).toBeTruthy();
      fireEvent.click(nearCard);
      expect(await screen.findByText('1 of 2 selected')).toBeInTheDocument();

      const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '10' } });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Units' } });

      completeRFQFields();
      fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

      await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalled());
      const assigned = mockCreateRFQ.mock.calls[0][0].assignedVendors || [];
      const near = assigned.find((v: { id: string }) => v.id === 'proc-near');
      expect(near).toBeTruthy();
      expect(assigned.some((v: { id: string }) => v.id === 'proc-far')).toBe(false);

      // Double-blind for external-domain buyer: carries company name + tag only, never email/phone/contact.
      expect(near.name).toBe('Nearby Pumps Pvt Ltd');
      expect(near.vendorCategory).toBe('Procucev Network');
      expect(near.email).toBeNull();
      expect(near.phone).toBeNull();
      expect(near.contactPerson).toBeNull();
    } finally {
      sessionSpy.mockRestore();
    }
  });

  it('shows an empty-state message when no Procucev network vendors match', async () => {
    serveProcucevNetwork([]);
    await enterMode3WithCategoryAndLocation();

    await waitFor(() => expect(screen.getByTestId('procucev-v3-panel')).toBeInTheDocument());
    // Wait for the (debounced) fetch to settle, then assert no vendor cards and
    // the empty-state message — findBy retries so a late fetch resolution does
    // not flake the assertion.
    expect(await screen.findByText(/No Procucev network vendors matched/i)).toBeInTheDocument();
    expect(screen.queryAllByTestId('procucev-v3-vendor')).toHaveLength(0);
  });

  it('exposes Procucev vendor email, phone, and contactPerson in Mode 3 UI and dispatch payload for verified @procucev.com buyers', async () => {
    const sessionSpy = jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
      id: 'usr-proc-1',
      email: 'sourcer@procucev.com',
      name: 'Procucev Buyer',
      role: 'buyer',
      orgId: 'org-proc',
      orgName: 'Procucev',
      emailVerified: true,
    });
    try {
      serveProcucevNetwork([NEAR, FAR]);
      await enterMode3WithCategoryAndLocation();

      const cards = await screen.findAllByTestId('procucev-v3-vendor');
      expect(cards.length).toBe(2);
      const nearCard = cards.find((c) => within(c).queryByText('Nearby Pumps Pvt Ltd')) as HTMLElement;
      expect(within(nearCard).getByText('sales@nearbypumps.in')).toBeInTheDocument();
      expect(within(nearCard).getByText('+91 90000 11111')).toBeInTheDocument();

      fireEvent.click(nearCard);
      const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '5' } });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Nos' } });

      completeRFQFields();
      fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

      await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalled());
      const assigned = mockCreateRFQ.mock.calls[0][0].assignedVendors || [];
      const near = assigned.find((v: { id: string }) => v.id === 'proc-near');
      expect(near.email).toBe('sales@nearbypumps.in');
      expect(near.phone).toBe('+91 90000 11111');
      expect(near.contactPerson).toBe('N. Rao');
    } finally {
      sessionSpy.mockRestore();
    }
  });

  it('hides Procucev matched vendor preview and contacts in Mode 0, Mode 1, and Mode 2 even for verified @procucev.com buyers', async () => {
    serveProcucevNetwork([NEAR]);
    const sessionSpy = jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
      id: 'usr-proc-2',
      email: 'team@procucev.com',
      name: 'Procucev Buyer',
      role: 'buyer',
      orgId: 'org-proc',
      orgName: 'Procucev',
      emailVerified: true,
    });
    try {
      const { unmount } = renderWizard();
      const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      const [majorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
      fireEvent.change(majorSelect, { target: { value: 'Engineering Spares - Mechanical' } });

      // Mode 0
      chooseSourcingMode('mode_0');
      expect(screen.queryByTestId('procucev-mode0-panel')).not.toBeInTheDocument();
      expect(screen.queryByText('Nearby Pumps Pvt Ltd')).not.toBeInTheDocument();
      expect(screen.queryByText('sales@nearbypumps.in')).not.toBeInTheDocument();
      expect(screen.queryByText('+91 90000 11111')).not.toBeInTheDocument();

      // Mode 1
      chooseSourcingMode('mode_1');
      expect(screen.queryByTestId('procucev-mode2-panel')).not.toBeInTheDocument();
      expect(screen.queryByText('Nearby Pumps Pvt Ltd')).not.toBeInTheDocument();
      expect(screen.queryByText('sales@nearbypumps.in')).not.toBeInTheDocument();

      // Mode 2
      chooseSourcingMode('mode_2');
      expect(screen.queryByTestId('procucev-mode2-panel')).not.toBeInTheDocument();
      expect(screen.queryByText('Nearby Pumps Pvt Ltd')).not.toBeInTheDocument();
      expect(screen.queryByText('sales@nearbypumps.in')).not.toBeInTheDocument();
      unmount();

      // External buyer must also NOT see Procucev preview or contacts in Mode 0 / Mode 1 / Mode 2
      sessionSpy.mockReturnValue({
        id: 'usr-ext-2',
        email: 'buyer@externalcorp.com',
        name: 'External Buyer',
        role: 'buyer',
        orgId: 'org-ext',
        orgName: 'External Corp',
        emailVerified: true,
      });
      renderWizard();
      const extRow = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      const [extMajorSelect] = within(extRow).getAllByRole('combobox') as HTMLSelectElement[];
      fireEvent.change(extMajorSelect, { target: { value: 'Engineering Spares - Mechanical' } });
      chooseSourcingMode('mode_0');
      expect(screen.queryByText('sales@nearbypumps.in')).not.toBeInTheDocument();
      chooseSourcingMode('mode_2');
      expect(screen.queryByText('sales@nearbypumps.in')).not.toBeInTheDocument();
    } finally {
      sessionSpy.mockRestore();
    }
  });

  it('reports the buyer-selected Procucev count in the success modal, not just the server count', async () => {
    serveProcucevNetwork([NEAR, FAR]);
    // Server under-reports: its own auto-match found only 1, but the buyer picks 2.
    mockCreateRFQ.mockResolvedValueOnce({
      success: true,
      rfq: { ...mockCreatedRFQ(), sourcingMode: 'mode_3', procucevVendorCount: 1 },
    });

    await enterMode3WithCategoryAndLocation();
    await waitFor(() => expect(screen.getAllByTestId('procucev-v3-vendor').length).toBe(2));

    fireEvent.click(screen.getByTestId('procucev-v3-select-all'));
    expect(screen.getByText('2 of 2 selected')).toBeInTheDocument();

    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '10' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Units' } });

    completeRFQFields();
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

    await waitFor(() => expect(screen.getByText('RFQ Dispatched Successfully!')).toBeInTheDocument());
    // The Procucev box reflects the 2 selected, not the server's 1.
    expect(screen.getByTestId('confirmation-procucev-vendor-box')).toHaveTextContent('2');
    // The "Your Invited Vendors" box counts only the buyer's own roster — none
    // here — so it reads 0 rather than duplicating the Procucev count.
    expect(screen.getByTestId('confirmation-vendor-count')).toHaveTextContent('0');
  });
});

describe('IngestionWizard: comprehensive branch booster', () => {
  let realFetch: typeof global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    realFetch = global.fetch;
    mockCreateRFQ.mockResolvedValue({ success: true, rfq: mockCreatedRFQ() });
  });

  afterEach(() => {
    global.fetch = realFetch;
  });

  function serveBootstrap(vendors: Array<Record<string, unknown>>) {
    global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (urlStr.includes('/api/bootstrap')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { vendors, buyerAccounts: [], evaluations: [], auditLogs: [], aiFeed: [], systemConfig: {} },
          }),
        }) as any;
      }
      if (urlStr.includes('/api/vendors') && urlStr.includes('buyerId=all')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: vendors,
            pagination: { page: 1, pageSize: 100, total: vendors.length, totalPages: 1 },
          }),
        }) as any;
      }
      return (realFetch as any)(url, init);
    });
  }

  function serveProcucevNetwork(vendors: Array<Record<string, unknown>>) {
    global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (urlStr.includes('/api/vendors') && urlStr.includes('buyerId=all')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: vendors,
            pagination: { page: 1, pageSize: 100, total: vendors.length, totalPages: 1 },
          }),
        }) as any;
      }
      return (realFetch as any)(url, init);
    }) as any;
  }

  it('covers confirmation modal actions: Done, Create Another RFQ, Compare in Matrix, and V0 uncategorized message', async () => {
    const onComplete = jest.fn();
    const { unmount } = renderWizard({ onComplete });
    chooseSourcingMode('mode_2');

    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Mumbai Central Plant' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '400001' },
    });
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'Control Valves' },
    });
    const [majorSelect, minorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: categoriesData[0].majorCategory } });
    chooseCategory(minorSelect, categoriesData[0].minorCategories[0]);
    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '5' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Units' } });

    completeRFQFields();
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

    await waitFor(() => expect(screen.getByText('RFQ Dispatched Successfully!')).toBeInTheDocument());

    // Click "Done"
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));
    expect(onComplete).toHaveBeenCalledTimes(1);

    unmount();

    // Re-render to test "Create Another RFQ"
    const { unmount: unmount2 } = renderWizard();
    chooseSourcingMode('mode_2');
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Pune Depot' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '411001' },
    });
    const row2 = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row2).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'Steel Rods' },
    });
    const [maj2, min2] = within(row2).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(maj2, { target: { value: categoriesData[0].majorCategory } });
    chooseCategory(min2, categoriesData[0].minorCategories[0]);
    fireEvent.change(within(row2).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '10' } });
    fireEvent.change(within(row2).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'MT' } });

    completeRFQFields();
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));
    await waitFor(() => expect(screen.getByText('RFQ Dispatched Successfully!')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Create Another RFQ/i }));
    await waitFor(() => {
      expect(screen.queryByText('RFQ Dispatched Successfully!')).not.toBeInTheDocument();
    });

    unmount2();

    // Re-render to test V0 uncategorized confirmation and "Compare in Matrix"
    mockCreateRFQ.mockResolvedValueOnce({
      success: true,
      rfq: {
        ...mockCreatedRFQ(),
        sourcingMode: 'mode_0',
        category: null,
        extractedEntities: [],
        assignedVendors: [],
      },
    });

    const onComplete3 = jest.fn();
    renderWizard({ onComplete: onComplete3 });
    fireEvent.click(screen.getByTestId('mode-mode_0'));

    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Nagpur Warehouse' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '440001' },
    });
    const row3 = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row3).getByPlaceholderText(MODAL.itemPlaceholder), {
      target: { value: 'Raw Materials' },
    });
    fireEvent.change(within(row3).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '1' } });
    fireEvent.change(within(row3).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Lot' } });

    completeRFQFields();
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

    await waitFor(() => {
      expect(screen.getByText('RFQ Created & Forwarded to Category Manager')).toBeInTheDocument();
    });
    expect(screen.getByText('Uncategorized (Pending CM)')).toBeInTheDocument();
    expect(screen.getByText('0 (Pending CM Assignment)')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Compare in Matrix/i }));
    expect(onComplete3).toHaveBeenCalledTimes(1);
  });

  it('sends an All Categories row as chosen and keeps Mode 2 toolbar filtering working', async () => {
    serveBootstrap([
      {
        id: 'v-m2-1',
        name: 'Apex Industrial Dynamics',
        email: 'sales@apex.in',
        source: 'buyer_uploaded',
        majorCategory: categoriesData[0].majorCategory,
        minorCategories: [categoriesData[0].minorCategories[0]],
      },
      {
        id: 'v-m2-2',
        name: 'Delta Pipes Ltd',
        email: 'contact@deltapipes.in',
        source: 'buyer_uploaded',
        majorCategory: 'Plumbing & Sanitary',
      },
    ]);

    renderWizard();
    chooseSourcingMode('mode_2');

    await waitFor(() => expect(screen.getByText('2 Hybrid Suppliers Matched')).toBeInTheDocument());

    // Filter tabs in Mode 2
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    const [majorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: categoriesData[0].majorCategory } });

    await waitFor(() => expect(screen.getByRole('button', { name: /All \(2\)/i })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /All \(2\)/i }));
    expect(screen.getByText('Delta Pipes Ltd')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Category Mismatch \(1\)/i }));
    expect(screen.getByText('Delta Pipes Ltd')).toBeInTheDocument();
    expect(screen.queryByText('Apex Industrial Dynamics')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Matched \(1\)/i }));
    expect(screen.getByText('Apex Industrial Dynamics')).toBeInTheDocument();

    // Mode 2 vendor search
    const searchInput = screen.getByPlaceholderText('Search private suppliers by name, category, or contact info...');
    fireEvent.change(searchInput, { target: { value: 'Apex' } });
    expect(screen.getByText('Apex Industrial Dynamics')).toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: 'Nonexistent Vendor' } });
    expect(screen.getByText('No vendors match the search or filter criteria.')).toBeInTheDocument();
    fireEvent.change(searchInput, { target: { value: '' } });

    // Mode 2 card click to toggle selection
    const vendorCard = screen.getByText('Apex Industrial Dynamics').closest('div')!;
    fireEvent.click(vendorCard);

    // Now set Major Category to 'All Categories' and submit
    fireEvent.change(majorSelect, { target: { value: 'All Categories' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), { target: { value: 'Universal Fittings' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '25' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Nos' } });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), { target: { value: 'Surat Depot' } });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), { target: { value: '395001' } });

    completeRFQFields();
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));
    await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalled());
    // All Categories is sent as chosen. The server stores it as a blank category.
    expect(mockCreateRFQ.mock.calls[0][0].extractedEntities[0].majorCategory).toBe('All Categories');
  });

  it('covers Mode 1 vendor selection toolbar: search, category tabs, card click, and bulk select', async () => {
    serveBootstrap([
      {
        id: 'v-m1-matched-1',
        name: 'Matched Machine Works',
        email: 'matched@works.com',
        source: 'buyer_uploaded',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Pumps & Accessories'],
      },
      {
        id: 'v-m1-matched-2',
        name: 'Precision Parts Ltd',
        email: 'parts@precision.com',
        source: 'buyer_uploaded',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Pumps & Accessories'],
      },
      {
        id: 'v-m1-mismatch-1',
        name: 'Unmatched Civil Co',
        email: 'civil@unmatched.com',
        source: 'buyer_uploaded',
        majorCategory: 'Civil Works',
      },
    ]);

    renderWizard();

    fireEvent.click(screen.getByTestId('mode-mode_1'));
    await waitFor(() => expect(screen.getByText('3 Suppliers Found')).toBeInTheDocument());

    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    const [majorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(majorSelect, { target: { value: 'Engineering Spares - Mechanical' } });

    // Category filter tabs: All, Matched, Mismatched
    await waitFor(() => expect(screen.getByRole('button', { name: /All \(3\)/i })).toBeInTheDocument());
    const allTab = screen.getByRole('button', { name: /All \(3\)/i });
    const matchedTab = screen.getByRole('button', { name: /Matched \(2\)/i });
    const mismatchTab = screen.getByRole('button', { name: /Category Mismatch \(1\)/i });

    fireEvent.click(allTab);
    expect(screen.getByText('Matched Machine Works')).toBeInTheDocument();
    expect(screen.getByText('Unmatched Civil Co')).toBeInTheDocument();

    fireEvent.click(mismatchTab);
    expect(screen.getByText('Unmatched Civil Co')).toBeInTheDocument();
    expect(screen.queryByText('Matched Machine Works')).not.toBeInTheDocument();

    fireEvent.click(matchedTab);
    expect(screen.getByText('Matched Machine Works')).toBeInTheDocument();

    // Search filter
    const searchInput = screen.getByPlaceholderText('Filter vendors...');
    fireEvent.change(searchInput, { target: { value: 'Precision' } });
    expect(screen.getByText('Precision Parts Ltd')).toBeInTheDocument();
    expect(screen.queryByText('Matched Machine Works')).not.toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: '' } });

    // Card click toggles vendor selection
    const card1 = screen.getByText('Matched Machine Works').closest('div')!;
    fireEvent.click(card1);

    // Select All / Deselect All
    const selectAllBtn = screen.getByRole('button', { name: /(Select All Matched|Deselect All)/i });
    fireEvent.click(selectAllBtn);
    fireEvent.click(selectAllBtn);
  });

  it('covers Mode 1 Inline Add Vendor Modal', async () => {
    serveBootstrap([]);
    renderWizard();

    fireEvent.click(screen.getByTestId('mode-mode_1'));
    await waitFor(() => expect(screen.getByText('No Private Vendors Uploaded Yet')).toBeInTheDocument());

    // Click "Add Vendor" button
    fireEvent.click(screen.getByRole('button', { name: /Add Vendor/i }));
    expect(screen.getByText('Add Approved Vendor')).toBeInTheDocument();

    // Click submit with empty form -> missing details toast
    const modalContent = screen.getByText('Add Approved Vendor').closest('.modal-content') as HTMLElement;
    const vendorForm = modalContent.querySelector('form') as HTMLFormElement;
    fireEvent.submit(vendorForm);

    // Fill form fields
    fireEvent.change(screen.getByPlaceholderText('e.g. Ashok Industries'), { target: { value: 'Ashok Industries' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. John Doe'), { target: { value: 'John Doe' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. 9000000001'), { target: { value: '9876543210' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. contact@example.com'), { target: { value: 'john@ashok.in' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. Pune'), { target: { value: 'Pune' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. Maharashtra'), { target: { value: 'Maharashtra' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. 27AAAAA0000A1Z5'), { target: { value: '27ABCDE1234F1Z5' } });

    // Test pincode variations: dummy pincode, invalid format, valid pincode
    const pinInput = screen.getByPlaceholderText('e.g. 411001');
    fireEvent.change(pinInput, { target: { value: '000000' } });
    fireEvent.change(pinInput, { target: { value: '123' } });
    fireEvent.change(pinInput, { target: { value: '411001' } });

    // Select major and minor categories
    const [majorSelect] = within(vendorForm).getAllByRole('combobox');
    fireEvent.change(majorSelect, { target: { value: categoriesData[0].majorCategory } });
    const minorSelects = within(vendorForm).getAllByRole('combobox');
    if (minorSelects.length > 1) {
      fireEvent.change(minorSelects[1], { target: { value: categoriesData[0].minorCategories[0] } });
    }

    // Submit valid vendor form
    fireEvent.submit(vendorForm);

    await waitFor(() => {
      expect(screen.queryByText('Add Approved Vendor')).not.toBeInTheDocument();
    });

    // Re-open and close modal via Cancel button inside modal
    fireEvent.click(screen.getByRole('button', { name: /Add Vendor/i }));
    expect(screen.getByText('Add Approved Vendor')).toBeInTheDocument();
    const modalContent2 = screen.getByText('Add Approved Vendor').closest('.modal-content') as HTMLElement;
    const closeBtn = within(modalContent2).getByRole('button', { name: /Cancel/i });
    fireEvent.click(closeBtn);
    expect(screen.queryByText('Add Approved Vendor')).not.toBeInTheDocument();
  });

  it('covers Mode 2 and Mode 3 AI Matching Criteria Info Panel', async () => {
    serveBootstrap([
      {
        id: 'v-b1',
        name: 'National Bearings Ltd',
        source: 'buyer_uploaded',
        majorCategory: 'Engineering Spares - Mechanical',
      },
    ]);

    renderWizard();
    chooseSourcingMode('mode_2');
    await waitFor(() => expect(screen.getByText('1 Hybrid Suppliers Matched')).toBeInTheDocument());

    // Mode 2: click "AI Matching Criteria"
    const aiBtn = screen.getByRole('button', { name: /AI Matching Criteria/i });
    fireEvent.click(aiBtn);
    expect(screen.getByText('How QUA AI Categorizes Line Items & Matches Suppliers')).toBeInTheDocument();

    // Click "✕ Close"
    fireEvent.click(screen.getByRole('button', { name: /✕ Close/i }));
    expect(screen.queryByText('How QUA AI Categorizes Line Items & Matches Suppliers')).not.toBeInTheDocument();

    // Mode 3: click "AI Matching Criteria"
    setEnableMode3(true);
    try {
      fireEvent.click(screen.getByTestId('mode-mode_3'));
      await waitFor(() => expect(screen.getByRole('button', { name: /AI Matching Criteria/i })).toBeInTheDocument());
      const aiBtn3 = screen.getByRole('button', { name: /AI Matching Criteria/i });
      fireEvent.click(aiBtn3);
      expect(screen.getByText(/How QUA AI Categorizes Line Items & Matches Suppliers/i)).toBeInTheDocument();
      expect(screen.getByText('🛡️ Double-Blind Active')).toBeInTheDocument();
    } finally {
      setEnableMode3(false);
    }
  });

  it('covers Quota Exhausted Banner and actions', async () => {
    renderWizard({
      forceSubscription: 'free_trial',
      forceRemainingFreeRFQs: 0,
    });

    // Quota banner visible in Mode 2
    expect(screen.getByTestId('ingestion-wizard-quota-exhausted-banner')).toBeInTheDocument();

    // Click "Upgrade Plan" link on the quota banner
    const banner = screen.getByTestId('ingestion-wizard-quota-exhausted-banner');
    fireEvent.click(within(banner).getByRole('link', { name: /Upgrade Plan/i }));
    expect(screen.getByTestId('rfq-upgrade-plan-modal')).toBeInTheDocument();

    // Trigger onSwitchToMode0 from modal
    const switchToV0ModalBtn = screen.getByRole('button', { name: /Publish in Mode 0/i });
    fireEvent.click(switchToV0ModalBtn);

    // Mode switched to Mode 0, banner hides
    await waitFor(() => {
      expect(screen.queryByTestId('ingestion-wizard-quota-exhausted-banner')).not.toBeInTheDocument();
      expect(screen.queryByTestId('rfq-upgrade-plan-modal')).not.toBeInTheDocument();
    });

    // Clicking unentitled Mode 1 triggers the upgrade modal directly
    fireEvent.click(screen.getByTestId('mode-mode_1'));
    await waitFor(() => {
      expect(screen.getByTestId('rfq-upgrade-plan-modal')).toBeInTheDocument();
    });
  });

  it('covers delivery pincode validation edge cases and blur handler', async () => {
    renderWizard();

    const pinInput = screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder);
    fireEvent.change(pinInput, { target: { value: '000000' } });
    await waitFor(() => {
      expect(screen.getByText('Invalid')).toBeInTheDocument();
    });

    fireEvent.change(pinInput, { target: { value: '560001' } });
    fireEvent.blur(pinInput);
  });

  it('covers Auto-Categorize All when all items are already categorized or when classification fails', async () => {
    renderWizard();

    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), { target: { value: 'Hydraulic Cylinder' } });
    const [maj, min] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(maj, { target: { value: categoriesData[0].majorCategory } });
    chooseCategory(min, categoriesData[0].minorCategories[0]);

    // When already categorized, clicking Auto-Categorize shows info toast without calling API
    const autoCatBtn = screen.getByRole('button', { name: /Auto-Categorize All \(AI\)/i });
    fireEvent.click(autoCatBtn);
    expect(mockClassify).not.toHaveBeenCalled();

    // Now clear category and test classify failure
    fireEvent.change(maj, { target: { value: '' } });
    mockClassify.mockResolvedValueOnce({ success: false, error: 'Server AI timeout' });
    fireEvent.click(autoCatBtn);
    await waitFor(() => expect(mockClassify).toHaveBeenCalled(), { timeout: 4000 });

    // Test classify exception
    mockClassify.mockRejectedValueOnce(new Error('Classify network error'));
    fireEvent.click(autoCatBtn);
    await waitFor(() => expect(mockClassify).toHaveBeenCalledTimes(2));
  });

  it('covers Mode 1 submission with category mismatch toast and shortlist adjustment', async () => {
    serveBootstrap([
      {
        id: 'v-mismatch-only',
        name: 'Mismatched Vendor Inc',
        email: 'mismatch@inc.com',
        source: 'buyer_uploaded',
        majorCategory: 'Civil Works',
      },
    ]);

    renderWizard();
    fireEvent.click(screen.getByTestId('mode-mode_1'));
    await waitFor(() => expect(screen.getByText('1 Suppliers Found')).toBeInTheDocument());

    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), {
      target: { value: 'Delhi Yard' },
    });
    fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), {
      target: { value: '110001' },
    });
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), { target: { value: 'Fasteners' } });
    const [maj] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(maj, { target: { value: 'Engineering Spares - Mechanical' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '100' } });
    fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Pcs' } });

    // Submit in Mode 1 where the only vendor is mismatched -> triggers shortlist adjustment toast & blocking
    completeRFQFields();
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));
    await waitFor(() => {
      expect(screen.getByText(/(Mode 1|Version 1).*requires at least one private vendor/i)).toBeInTheDocument();
    });
  });

  it('covers attachment upload failure and extraction error recovery', async () => {
    renderWizard();

    // Attach document that fails extraction
    mockExtract.mockResolvedValueOnce({
      success: false,
      reason: 'SCANNED_IMAGE',
      error: 'Unreadable scan',
    });

    uploadFile(new File(['unreadable'], 'scanned.pdf', { type: 'application/pdf' }));
    clickExtract();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Enter Line Items Manually/i })).toBeInTheDocument();
    }, { timeout: 10000 });

    // Click "Enter Line Items Manually" recovery button
    fireEvent.click(screen.getByRole('button', { name: /Enter Line Items Manually/i }));
    expect(screen.getByPlaceholderText(MODAL.itemPlaceholder)).toBeInTheDocument();
  });

  it('covers Mode 2 category mismatch email, vendor card selection toggle, and select all matched', async () => {
    serveBootstrap([
      {
        id: 'v-m2-match',
        name: 'Matched Machine Corp',
        email: 'match@corp.com',
        source: 'buyer_uploaded',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Abrasives'],
      },
      {
        id: 'v-m2-mismatch',
        name: 'Mismatch Fabricators',
        email: 'mismatch@fab.com',
        source: 'buyer_uploaded',
        majorCategory: 'Civil Works',
      },
    ]);

    renderWizard();
    chooseSourcingMode('mode_2');

    // Line item with Engineering Spares
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    const [maj] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(maj, { target: { value: 'Engineering Spares - Mechanical' } });

    await waitFor(() => expect(screen.getByText('Matched Machine Corp')).toBeInTheDocument());

    // Switch tab to "all" to see both matched and mismatched
    fireEvent.click(screen.getByRole('button', { name: /All \(2\)/i }));
    expect(screen.getByText('Mismatch Fabricators')).toBeInTheDocument();

    // Mode 2 Select All Matched and Deselect All
    const selectAllBtn = screen.getByRole('button', { name: /(Select All Matched|Deselect All)/i });
    fireEvent.click(selectAllBtn);
    fireEvent.click(selectAllBtn);

    // Toggle card selection
    const matchCard = screen.getByText('Matched Machine Corp').closest('div')!;
    fireEvent.click(matchCard);
    fireEvent.click(matchCard);

    // Send Category Update Email - success
    mockEmail.mockResolvedValueOnce({ success: true, message: 'Email sent.' });
    const sendEmailBtn = screen.getByTitle('Send email requesting vendor to update their category');
    fireEvent.click(sendEmailBtn);
    await waitFor(() => expect(screen.getByText(UI_STRINGS.vendorCategoryUpdate.completedButton)).toBeInTheDocument());

    // Send Category Update Email - error delivery
    mockEmail.mockResolvedValueOnce({ success: false, error: 'SMTP timeout' });
    fireEvent.click(sendEmailBtn);

    // Send Category Update Email - exception
    mockEmail.mockRejectedValueOnce(new Error('Network offline'));
    fireEvent.click(sendEmailBtn);
  });

  it('covers Mode 1 empty match with "View all private vendors" button and double toggle', async () => {
    serveBootstrap([
      {
        id: 'v-m1-civil',
        name: 'Civil Only Vendor',
        email: 'civil@only.com',
        source: 'buyer_uploaded',
        majorCategory: 'Civil Works',
      },
    ]);

    renderWizard();
    fireEvent.click(screen.getByTestId('mode-mode_1'));

    // Set category that doesn't match
    const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
    const [maj] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(maj, { target: { value: 'Engineering Spares - Mechanical' } });

    // Mode 1: 0 matched, shows "View all 1 private vendors →"
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /View all 1 private vendors/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /View all 1 private vendors/i }));

    // Now all vendors visible, click card twice to test selection toggle
    expect(screen.getByText('Civil Only Vendor')).toBeInTheDocument();
    const vendorCard = screen.getByText('Civil Only Vendor').closest('div')!;
    fireEvent.click(vendorCard);
    fireEvent.click(vendorCard);
  });

  it('covers file size limit and native select mode change to unentitled mode', async () => {
    renderWizard({
      forceSubscription: 'free_trial',
      forceRemainingFreeRFQs: 0,
    });

    // File > 15MB
    const bigFile = new File(['x'.repeat(100)], 'huge.pdf', { type: 'application/pdf' });
    Object.defineProperty(bigFile, 'size', { value: 16 * 1024 * 1024 });
    uploadFile(bigFile);

    // Native select sourcing mode change to unentitled mode
    const select = screen.getByTestId('sourcing-mode-select');
    fireEvent.change(select, { target: { value: 'mode_1' } });
    expect(screen.getByTestId('rfq-upgrade-plan-modal')).toBeInTheDocument();

    // Close modal via close button
    const closeBtn = screen.getByRole('button', { name: /Close/i });
    fireEvent.click(closeBtn);
    expect(screen.queryByTestId('rfq-upgrade-plan-modal')).not.toBeInTheDocument();

    // Bottom quota banner buttons
    const v0Btns = screen.getAllByRole('button', { name: /Switch to Mode 0/i });
    fireEvent.click(v0Btns[0]);
  });

  it('covers Add Vendor Modal invalid pincode formats, error states, and submission failures', async () => {
    serveBootstrap([]);
    renderWizard();

    fireEvent.click(screen.getByTestId('mode-mode_1'));
    await waitFor(() => expect(screen.getByText('No Private Vendors Uploaded Yet')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Add Vendor/i }));
    const modalContent = screen.getByText('Add Approved Vendor').closest('.modal-content') as HTMLElement;
    const vendorForm = modalContent.querySelector('form') as HTMLFormElement;

    // Fill valid mandatory fields
    fireEvent.change(screen.getByPlaceholderText('e.g. Ashok Industries'), { target: { value: 'Ashok Industries' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. John Doe'), { target: { value: 'John Doe' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. 9000000001'), { target: { value: '9876543210' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. contact@example.com'), { target: { value: 'john@ashok.in' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. Pune'), { target: { value: 'Pune' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. Maharashtra'), { target: { value: 'Maharashtra' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. 27AAAAA0000A1Z5'), { target: { value: '27ABCDE1234F1Z5' } });

    // Invalid pincode starting with 0
    const pinInput = screen.getByPlaceholderText('e.g. 411001');
    fireEvent.change(pinInput, { target: { value: '012345' } });
    fireEvent.submit(vendorForm);

    // Dummy pincode triggering error
    fireEvent.change(pinInput, { target: { value: '111111' } });
    fireEvent.submit(vendorForm);

    // Valid pincode format
    fireEvent.change(pinInput, { target: { value: '411001' } });
    fireEvent.submit(vendorForm);
  });

  describe('IngestionWizard: targeted branch booster v2', () => {
    it('covers helper functions edge cases: rfqHasCategorySignal, isProcucevAssignedVendor, resolveConfirmationVendorCount, resolveOwnVendorCount', () => {
      // resolveConfirmationVendorCount null/empty
      expect(resolveConfirmationVendorCount(null)).toBe(0);
      expect(resolveConfirmationVendorCount(undefined)).toBe(0);

      // rfqHasCategorySignal with line items:
      // 1. category empty, majorCategory populated
      const rfqWithMajor = {
        sourcingMode: 'mode_2',
        category: '',
        extractedEntities: [{ id: 'e1', category: '', majorCategory: 'Civil Works', minorCategory: '' }],
        assignedVendors: [{ id: 'v1', vendorCategory: 'Procucev Network' }],
        procucevVendorCount: 10,
      };
      expect(resolveConfirmationVendorCount(rfqWithMajor as any)).toBe(10);

      // 2. category & major empty, minorCategory populated
      const rfqWithMinor = {
        sourcingMode: 'mode_2',
        category: '',
        extractedEntities: [{ id: 'e2', category: '', majorCategory: '', minorCategory: 'Bricks' }],
        assignedVendors: [{ id: 'v1', vendorCategory: 'Procucev Network' }],
        procucevVendorCount: 5,
      };
      expect(resolveConfirmationVendorCount(rfqWithMinor as any)).toBe(5);

      // 3. no category signal, mode_2 with no assigned vendors
      const rfqNoCatNoAssigned = {
        sourcingMode: 'mode_2',
        category: '',
        extractedEntities: [{ id: 'e3', category: '', majorCategory: '', minorCategory: '' }],
        assignedVendors: null,
        procucevVendorCount: 100,
      };
      expect(resolveConfirmationVendorCount(rfqNoCatNoAssigned as any)).toBe(0);

      // 4. isProcucevAssignedVendor with string vendor
      const rfqWithStringVendor = {
        sourcingMode: 'mode_2',
        category: '',
        extractedEntities: [],
        assignedVendors: ['string-vendor-id'],
      };
      expect(resolveConfirmationVendorCount(rfqWithStringVendor as any)).toBe(1);

      // 5. isProcucevAssignedVendor with vendorCategory 'Client List'
      const rfqWithClientList = {
        sourcingMode: 'mode_2',
        category: '',
        extractedEntities: [],
        assignedVendors: [{ id: 'v2', vendorCategory: 'Client List' }],
      };
      expect(resolveConfirmationVendorCount(rfqWithClientList as any)).toBe(0);

      // 6. resolveConfirmationVendorCount V1 mode fallback to assignedVendors length
      const rfqV1 = {
        sourcingMode: 'mode_1',
        category: 'IT Services',
        assignedVendors: [{ id: 'v1' }, { id: 'v2' }],
      };
      expect(resolveConfirmationVendorCount(rfqV1 as any)).toBe(2);

      // 7. resolveConfirmationVendorCount negative procucevVendorCount
      const rfqNegCount = {
        sourcingMode: 'mode_2',
        category: 'Civil Works',
        procucevVendorCount: -5,
      };
      expect(resolveConfirmationVendorCount(rfqNegCount as any)).toBe(0);

      // 8. resolveConfirmationVendorCount fallback when procucevVendorCount is undefined
      const rfqFallbackCount = {
        sourcingMode: 'mode_2',
        category: 'Civil Works',
        procucevVendorCount: undefined,
        assignedVendors: [{ id: 'v1', vendorCategory: 'Procucev Network' }],
      };
      expect(resolveConfirmationVendorCount(rfqFallbackCount as any)).toBe(1);

      // resolveOwnVendorCount tests
      expect(resolveOwnVendorCount(null)).toBe(0);
      expect(resolveOwnVendorCount(undefined)).toBe(0);
      // mode_1 with assignedVendors
      expect(resolveOwnVendorCount(rfqV1 as any)).toBe(2);
      // mode_2 with private and procucev vendors
      const rfqV2Mixed = {
        sourcingMode: 'mode_2',
        assignedVendors: [
          { id: 'v1', vendorCategory: 'Client List' },
          { id: 'v2', vendorCategory: 'Procucev Network' },
        ],
      };
      expect(resolveOwnVendorCount(rfqV2Mixed as any)).toBe(1);
      // mode_0 fallback to resolveConfirmationVendorCount
      const rfqV0 = {
        sourcingMode: 'mode_0',
        category: 'Civil Works',
        assignedVendors: [{ id: 'v1', vendorCategory: 'Procucev Network' }],
      };
      expect(resolveOwnVendorCount(rfqV0 as any)).toBe(1);
      // unknown mode with null assignedVendors
      expect(resolveOwnVendorCount({ sourcingMode: 'unknown_mode' } as any)).toBe(0);
    });

    it('covers confirmation modal actions: router.push, onComplete, and various RFQ display configs', async () => {
      const onCompleteMock = jest.fn();
      mockCreateRFQ.mockResolvedValueOnce({
        success: true,
        rfq: {
          id: 'rfq-c1',
          rfqNumber: 'RFQ-CONF-001',
          title: 'Confirmation Test RFQ',
          category: '',
          sourcingMode: 'mode_0',
          budget: undefined,
          status: 'Quotes Pending',
          assignedVendors: [],
          extractedEntities: [],
          createdAt: '2026-09-10T10:00:00Z',
        },
      });

      renderWizard({ onComplete: onCompleteMock });

      // Switch to mode_0 and fill required fields
      fireEvent.click(screen.getByTestId('mode-mode_0'));
      fireEvent.change(screen.getByPlaceholderText(MODAL.titlePlaceholder), { target: { value: 'Conf RFQ' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), { target: { value: 'Mumbai' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), { target: { value: '400001' } });
      const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), { target: { value: 'Pump Spares' } });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '10' } });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Units' } });

      // Submit
      completeRFQFields();
      fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

      await waitFor(() => {
        expect(screen.getByText('RFQ Created & Forwarded to Category Manager')).toBeInTheDocument();
      });

      // Verify mode_0 without category displays 'Uncategorized (Pending CM)'
      expect(screen.getByText('Uncategorized (Pending CM)')).toBeInTheDocument();

      // Click "Compare in Matrix" to test router.push (line 3371-3373)
      const matrixBtn = screen.getByRole('button', { name: /Compare in Matrix/i });
      fireEvent.click(matrixBtn);
      expect(mockPush).toHaveBeenCalledWith('/buyer/quote-matrix?rfq=RFQ-CONF-001');
      expect(onCompleteMock).toHaveBeenCalled();
    });

    it('covers useRouter exception fallback in component initialization', () => {
      const nextNav = require('next/navigation');
      const origUseRouter = nextNav.useRouter;
      nextNav.useRouter = () => {
        throw new Error('RouterContext not found');
      };

      expect(() => renderWizard()).not.toThrow();

      nextNav.useRouter = origUseRouter;
    });

    it('covers Mode 3 top Procucev vendors ranking, toggle buttons, and AI info close', async () => {
      const origFetch = global.fetch;
      const candidates = [
        {
          id: 'proc-1',
          name: 'Alpha Pipes',
          source: 'procucev_network',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategories: ['Pipes'],
          pincode: '400701',
          rating: 4.8,
          email: 'sales@alpha.in',
        },
        {
          id: 'proc-2',
          name: 'Beta Valves',
          source: 'procucev_network',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategories: ['Valves'],
          pincode: '110001',
          rating: 4.2,
          email: 'sales@beta.in',
        },
      ];

      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        if (typeof url === 'string' && url.includes('/api/vendors') && url.includes('buyerId=all')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: candidates,
              pagination: { page: 1, pageSize: 100, total: 2, totalPages: 1 },
            }),
          }) as any;
        }
        return (origFetch as any)(url, init);
      }) as any;

      setEnableMode3(true);
      try {
        renderWizard();
        fireEvent.click(screen.getByTestId('mode-mode_3'));

      fireEvent.change(screen.getByPlaceholderText(MODAL.titlePlaceholder), { target: { value: 'Mode 3 Test' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), { target: { value: 'Navi Mumbai Plant' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), { target: { value: '400701' } });
      const targetDate = screen.getByLabelText(/Target Delivery Date/i);
      fireEvent.change(targetDate, { target: { value: FUTURE_TARGET_DATE } });

      const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), {
        target: { value: 'Centrifugal Water Pump' },
      });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '10' } });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Units' } });
      const [maj] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
      fireEvent.change(maj, { target: { value: 'Engineering Spares - Mechanical' } });

      // Wait for Procucev network vendors to load
      await waitFor(() => {
        expect(screen.getAllByTestId('procucev-v3-vendor').length).toBeGreaterThan(0);
      });

      // Toggle individual vendor button
      const vBtns = screen.getAllByTestId('procucev-v3-vendor');
      fireEvent.click(vBtns[0]); // select
      fireEvent.click(vBtns[0]); // deselect

      // Select all / deselect all
      const selectAllBtn = screen.getByTestId('procucev-v3-select-all');
      fireEvent.click(selectAllBtn); // select all
      fireEvent.click(selectAllBtn); // deselect all
      fireEvent.click(selectAllBtn); // select all again

      // Open & close AI info panel
      fireEvent.click(screen.getByRole('button', { name: /AI Matching Criteria/i }));
      expect(screen.getByText('✕ Close')).toBeInTheDocument();
      fireEvent.click(screen.getByText('✕ Close')); // line 2757
      expect(screen.queryByText('✕ Close')).not.toBeInTheDocument();

      // Submit
      mockCreateRFQ.mockResolvedValueOnce({
        success: true,
        rfq: {
          id: 'rfq-m3',
          rfqNumber: 'RFQ-M3-001',
          title: 'Mode 3 Test',
          category: 'Engineering Spares - Mechanical',
          sourcingMode: 'mode_3',
          budget: 250000,
          status: 'Quotes Pending',
          assignedVendors: [
            { id: 'proc-1', name: 'Alpha Pipes', vendorCategory: 'Procucev Network' },
          ],
          extractedEntities: [],
          createdAt: '2026-09-10T10:00:00Z',
        },
      });

      completeRFQFields();
      fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

      await waitFor(() => {
        expect(screen.getByText('RFQ Dispatched Successfully!')).toBeInTheDocument();
      });

      // Done button with onComplete
      const doneBtn = screen.getByRole('button', { name: /Done/i });
      fireEvent.click(doneBtn);
    } finally {
      setEnableMode3(false);
      global.fetch = origFetch;
    }
    });

    it('covers classification onProgress callback and detectedMajor from line items', async () => {
      mockClassify.mockImplementationOnce(async (_payload: any, onProgress: any) => {
        if (onProgress) {
          onProgress({ processed: 1, total: 2 });
        }
        return {
          success: true,
          data: {
            extractedEntities: [
              { id: 'item-1', majorCategory: 'Civil Works', minorCategory: 'Bricks & Blocks' },
              { id: 'item-2', majorCategory: 'Civil Works', minorCategory: 'Cement' },
            ],
          },
        };
      });

      renderWizard();

      // Add another line item so there are 2 items
      fireEvent.click(screen.getByRole('button', { name: /Add Line Item/i }));

      const rows = screen.getAllByPlaceholderText(MODAL.itemPlaceholder);
      // Fill item 1 with name
      fireEvent.change(rows[0], { target: { value: 'Item One' } });
      // Fill item 2 with name and existing majorCategory
      fireEvent.change(rows[1], { target: { value: 'Item Two' } });
      const row2 = rows[1].closest('tr')!;
      const [maj2] = within(row2).getAllByRole('combobox') as HTMLSelectElement[];
      fireEvent.change(maj2, { target: { value: 'Civil Works' } });

      // Click Auto-Categorize All (AI)
      fireEvent.click(screen.getByRole('button', { name: /Auto-Categorize/i }));

      await waitFor(() => {
        expect(mockClassify).toHaveBeenCalled();
      });
    });

    it('covers AI extraction sourceFileName and clicking extract without files', async () => {
      renderWizard();
      chooseSourcingMode('mode_2');

      // Line 891: Click extract with no files uploaded
      const extractBtn = screen.getByRole('button', { name: /Extract Line Items with AI/i });
      fireEvent.click(extractBtn);
      expect(mockExtract).not.toHaveBeenCalled();

      // Now upload file and extract successfully
      const file = new File(['dummy boq content'], 'procurement_boq.xlsx', {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      mockExtract.mockResolvedValueOnce({
        success: true,
        data: {
          title: 'Extracted PO',
          extractedEntities: [
            entity({ id: 'ex-1', itemName: 'Steel Pipes', majorCategory: 'Civil Works', minorCategory: 'Bricks' }),
          ],
        },
      });

      uploadFile(file);
      fireEvent.click(extractBtn);

      await waitFor(() => {
        expect(screen.getByText(/Extraction Complete/i)).toBeInTheDocument();
      });

      // Fill remaining required fields to submit
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), { target: { value: 'Pune' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), { target: { value: '411001' } });
      const targetDate = screen.getByLabelText(/Target Delivery Date/i);
      fireEvent.change(targetDate, { target: { value: FUTURE_TARGET_DATE } });

      mockCreateRFQ.mockResolvedValueOnce({
        success: true,
        rfq: mockCreatedRFQ(),
      });

      completeRFQFields();
      fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

      await waitFor(() => {
        expect(mockCreateRFQ).toHaveBeenCalled();
      });
      // Verify sourceFileName was populated on payload (line 1253)
      expect(mockCreateRFQ.mock.calls[0][0].sourceFileName).toBe('procurement_boq.xlsx');
    });

    it('covers Mode 2 minorCategories parsing and select/deselect all', async () => {
      serveBootstrap([
        {
          id: 'v-m2-a',
          name: 'Alpha Spares',
          email: 'alpha@spares.com',
          source: 'buyer_uploaded',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategories: 'Pumps, Valves, Belts',
        },
        {
          id: 'v-m2-b',
          name: 'Beta Spares',
          email: 'beta@spares.com',
          source: 'buyer_uploaded',
          majorCategory: 'Engineering Spares - Mechanical',
          vendorSelectedCategories: ['Fasteners', 'Gaskets'],
        },
      ]);

      renderWizard();
      chooseSourcingMode('mode_2');

      // Select category on line item
      const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      const [maj] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
      fireEvent.change(maj, { target: { value: 'Engineering Spares - Mechanical' } });

      await waitFor(() => {
        expect(screen.getByText('Alpha Spares')).toBeInTheDocument();
        expect(screen.getByText('Beta Spares')).toBeInTheDocument();
      });

      // Minor category tags from comma-separated string should render
      expect(screen.getByText('Pumps')).toBeInTheDocument();
      expect(screen.getByText('+1')).toBeInTheDocument();

      // Select All Matched first
      const selectAllBtn = screen.getByRole('button', { name: /Select All Matched/i });
      fireEvent.click(selectAllBtn);

      // Now Deselect all
      const deselectBtn = screen.getByRole('button', { name: /Deselect All/i });
      fireEvent.click(deselectBtn);

      // Re-select all
      fireEvent.click(screen.getByRole('button', { name: /Select All Matched/i }));

      // Toggle single vendor card
      const alphaCard = screen.getByText('Alpha Spares').closest('div')!;
      fireEvent.click(alphaCard); // deselect
      fireEvent.click(alphaCard); // re-select
    });

    it('covers category update email error handling and failed submission states', async () => {
      serveBootstrap([
        {
          id: 'v-err-1',
          name: 'Mismatch Vendor',
          email: 'mismatch@vendor.com',
          source: 'buyer_uploaded',
          majorCategory: 'Civil Works',
        },
      ]);

      renderWizard();
      chooseSourcingMode('mode_2');

      // Set line item category to Engineering Spares to create mismatch
      const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      const [maj] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
      fireEvent.change(maj, { target: { value: 'Engineering Spares - Mechanical' } });

      // Switch to Mismatched tab
      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Category Mismatch/i })).toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole('button', { name: /Category Mismatch/i }));

      const sendEmailBtn = screen.getByTitle('Send email requesting vendor to update their category');

      // 1. mockEmail returns success: false
      mockEmail.mockResolvedValueOnce({ success: false, error: 'SMTP Timeout' });
      fireEvent.click(sendEmailBtn);
      await waitFor(() => expect(mockEmail).toHaveBeenCalled());

      // 2. mockEmail throws exception
      mockEmail.mockRejectedValueOnce(new Error('Network error'));
      fireEvent.click(sendEmailBtn);
      await waitFor(() => expect(mockEmail).toHaveBeenCalledTimes(2));
    });

    it('covers quota exhausted footer links, submit blocking, and banner buttons', async () => {
      renderWizard({
        forceSubscription: 'free_trial',
        forceRemainingFreeRFQs: 0,
      });

      // Footer "Please Upgrade Your Plan" link (lines 2990-3002) while mode_2 is active
      const upgradeLink = screen.getByRole('link', { name: /Please Upgrade Your Plan/i });
      fireEvent.click(upgradeLink);
      expect(screen.getByTestId('rfq-upgrade-plan-modal')).toBeInTheDocument();

      // Close modal
      fireEvent.click(screen.getByLabelText('Close modal'));

      // Bottom banner "Upgrade Plan" link (line 2949)
      const bannerLinks = screen.getAllByRole('link', { name: /Upgrade Plan/i });
      expect(bannerLinks.length).toBeGreaterThan(0);

      // Both top and bottom banner Switch to Mode 0 buttons
      const v0Btns = screen.getAllByRole('button', { name: /Switch to Mode 0/i });
      expect(v0Btns.length).toBeGreaterThan(0);
      fireEvent.click(v0Btns[0]);
    });

    it('covers delivery pincode format error, debounce timeout, and blur validation', async () => {
      jest.useFakeTimers();

      renderWizard();

      const pinInput = screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder);

      // Type 6 characters with special symbols that violate PINCODE_PATTERN
      fireEvent.change(pinInput, { target: { value: '!@#$%^' } });
      expect(screen.getByText('Invalid')).toBeInTheDocument();

      // Type valid 6-digit pincode
      fireEvent.change(pinInput, { target: { value: '560001' } });
      // Advance timers by 400ms to fire debounce setTimeout
      jest.advanceTimersByTime(400);

      // Blur handler
      fireEvent.blur(pinInput);

      jest.useRealTimers();
    });

    it('covers validation error toast when required form fields are missing on submit', () => {
      renderWizard();

      // Clear the title and any prefilled values
      fireEvent.change(screen.getByPlaceholderText(MODAL.titlePlaceholder), { target: { value: '' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), { target: { value: '' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), { target: { value: '' } });

      // Click submit
      fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

      // Form validation should have failed and mockCreateRFQ should not be called
      expect(mockCreateRFQ).not.toHaveBeenCalled();
    });
  });

  describe('IngestionWizard: targeted branch booster v3', () => {
    it('keeps the default sourcing modes usable when resolving the active plan fails', async () => {
      const actualEntitlements = jest.requireActual<typeof import('@/lib/constants')>('@/lib/constants').entitledSourcingModes;
      const mockEntitlements = jest.mocked(entitledSourcingModes);
      mockEntitlements.mockImplementation((plan, remaining, unlimited) => {
        // The component obtains its initial default outside the guarded plan
        // lookup. Only the active-plan lookup should exercise the catch path.
        if (plan === 'version_3') throw new Error('Plan entitlement lookup failed');
        return actualEntitlements(plan, remaining, unlimited);
      });

      try {
        await act(async () => {
          renderWizard({ forceSubscription: 'version_3', forceRemainingFreeRFQs: 5 });
        });
        expect(mockEntitlements).toHaveBeenCalledWith(null);
        expect(mockEntitlements).toHaveBeenCalledWith('version_3', 5, false, null);

        await act(async () => {
          fireEvent.click(screen.getByTestId('sourcing-mode-btn-mode_1'));
        });
        expect(screen.getByTestId('sourcing-mode-btn-mode_1')).toHaveAttribute('aria-checked', 'true');
        expect(screen.queryByTestId('rfq-upgrade-plan-modal')).not.toBeInTheDocument();

        await act(async () => {
          fireEvent.click(screen.getByTestId('sourcing-mode-btn-mode_3'));
        });
        expect(screen.getByTestId('rfq-upgrade-plan-modal')).toBeInTheDocument();
      } finally {
        mockEntitlements.mockImplementation(actualEntitlements);
      }
    });

    it('never auto-fills delivery location/pincode from the buyer profile before a document is uploaded and extracted', async () => {
      const origFetch = global.fetch;
      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        if (urlStr.includes('/api/buyer-accounts/active')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                id: 'ba-1',
                corporateEmail: 'buyer1@test.com',
                organizationName: 'Tata Motors',
                contactPerson: 'CPO',
                city: 'Pune',
                state: 'Maharashtra',
                pincode: '411001',
                remainingFreeRFQs: 5,
              },
            }),
          }) as any;
        }
        return (origFetch as any)(url, init);
      }) as any;

      renderWizard();
      // Give the activeBuyerAccount fetch a chance to resolve and settle.
      await act(async () => {
        await Promise.resolve();
      });

      expect(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder)).toHaveValue('');
      expect(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder)).toHaveValue('');

      global.fetch = origFetch;
    });

    it('fills delivery location/pincode from the buyer profile only as an extraction-time fallback, per field (lines 338-350)', async () => {
      const origFetch = global.fetch;

      // Case 1: city and state present; document states neither field.
      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        if (urlStr.includes('/api/buyer-accounts/active')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                id: 'ba-1',
                corporateEmail: 'buyer1@test.com',
                organizationName: 'Tata Motors',
                contactPerson: 'CPO',
                city: 'Pune',
                state: 'Maharashtra',
                pincode: '411001',
                remainingFreeRFQs: 5,
              },
            }),
          }) as any;
        }
        return (origFetch as any)(url, init);
      }) as any;

      const { unmount: unmount1 } = renderWizard();
      await act(async () => {
        await Promise.resolve();
      });
      uploadFile(new File(['binary'], 'RFQ_1.xlsx', { type: '' }));
      mockExtract.mockResolvedValueOnce(
        successResult([entity({ id: 'ent-1' })])
      );
      clickExtract();
      await waitFor(() => expect(mockExtract).toHaveBeenCalledTimes(1));
      expect(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder)).toHaveValue('Pune, Maharashtra');
      expect(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder)).toHaveValue('411001');
      unmount1();

      // Case 2: city and state falsy, primaryPlantLocation present.
      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        if (urlStr.includes('/api/buyer-accounts/active')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                id: 'ba-2',
                corporateEmail: 'buyer2@test.com',
                organizationName: 'Tata Motors',
                contactPerson: 'CPO',
                city: '',
                state: '',
                primaryPlantLocation: 'Sanand Plant',
                pincode: '382110',
                remainingFreeRFQs: 5,
              },
            }),
          }) as any;
        }
        return (origFetch as any)(url, init);
      }) as any;

      const { unmount: unmount2 } = renderWizard();
      await act(async () => {
        await Promise.resolve();
      });
      uploadFile(new File(['binary'], 'RFQ_2.xlsx', { type: '' }));
      mockExtract.mockResolvedValueOnce(
        successResult([entity({ id: 'ent-2' })])
      );
      clickExtract();
      await waitFor(() => expect(mockExtract).toHaveBeenCalledTimes(2));
      expect(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder)).toHaveValue('Sanand Plant');
      unmount2();

      // Case 3: document states its own location but not its pincode — the
      // document's location must win and the profile only fills the pincode.
      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        if (urlStr.includes('/api/buyer-accounts/active')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                id: 'ba-3',
                corporateEmail: 'buyer3@test.com',
                organizationName: 'Tata Motors',
                contactPerson: 'CPO',
                city: '',
                state: '',
                primaryPlantLocation: '',
                pincode: '560001',
                remainingFreeRFQs: 5,
              },
            }),
          }) as any;
        }
        return (origFetch as any)(url, init);
      }) as any;

      const { unmount: unmount3 } = renderWizard();
      await act(async () => {
        await Promise.resolve();
      });
      uploadFile(new File(['binary'], 'RFQ_3.xlsx', { type: '' }));
      mockExtract.mockResolvedValueOnce({
        success: true,
        data: {
          title: 'Doc 3 Order',
          category: '',
          targetDeliveryDate: '',
          deliveryLocation: 'Document-stated Depot',
          estimatedBudget: null,
          extractedEntities: [entity({ id: 'ent-3' })],
          source: 'web_portal',
        },
        classification: undefined,
        extraction: undefined,
      });
      clickExtract();
      await waitFor(() => expect(mockExtract).toHaveBeenCalledTimes(3));
      expect(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder)).toHaveValue('Document-stated Depot');
      expect(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder)).toHaveValue('560001');
      unmount3();

      global.fetch = origFetch;
    });

    it('covers AddVendorModal pincode debounce, formats, errors and submission rejections (lines 387-405, 3044, 3140-3142)', async () => {
      serveBootstrap([
        {
          id: 'v-existing',
          name: 'Existing Supplier',
          email: 'exist@test.com',
          source: 'buyer_uploaded',
          majorCategory: 'Engineering Spares - Mechanical',
        },
      ]);

      const { unmount } = renderWizard();
      fireEvent.click(screen.getByTestId('mode-mode_1'));
      await waitFor(() => {
        expect(screen.getByText('Existing Supplier')).toBeInTheDocument();
      }, { timeout: 10000 });

      fireEvent.click(screen.getByRole('button', { name: /Add Vendor/i }));
      expect(screen.getByText('Add Approved Vendor')).toBeInTheDocument();

      jest.useFakeTimers();
      const modalPin = screen.getByPlaceholderText('e.g. 411001');

      // The input onChange strips all non-digit characters (replace(/\D/g, '')),
      // so typing special chars like '!@#$%^' results in an empty state and no error.
      // Instead verify that a cleared / empty pincode shows no error.
      fireEvent.change(modalPin, { target: { value: '!@#$%^' } });
      await act(async () => {
        jest.advanceTimersByTime(400);
      });
      expect(screen.queryByText('Invalid PIN code format')).not.toBeInTheDocument();

      // Dummy pincode
      fireEvent.change(modalPin, { target: { value: '000000' } });
      await act(async () => {
        jest.advanceTimersByTime(400);
      });
      expect(screen.getByText('Invalid or dummy PIN code')).toBeInTheDocument();

      // 6 digits with validatePincode returning isValid: false with message
      (validatePincode as jest.Mock).mockResolvedValueOnce({ isValid: false, message: 'Custom invalid pin error' });
      fireEvent.change(modalPin, { target: { value: '411001' } });
      await act(async () => {
        jest.advanceTimersByTime(400);
      });
      expect(screen.getByText('Custom invalid pin error')).toBeInTheDocument();

      // 6 digits with validatePincode returning isValid: false without message (fallback)
      (validatePincode as jest.Mock).mockResolvedValueOnce({ isValid: false, message: '' });
      fireEvent.change(modalPin, { target: { value: '411002' } });
      await act(async () => {
        jest.advanceTimersByTime(400);
      });
      expect(screen.getByText('Invalid PIN code')).toBeInTheDocument();

      // 6 digits with validatePincode throwing error (catch block)
      (validatePincode as jest.Mock).mockRejectedValueOnce(new Error('Network failure'));
      fireEvent.change(modalPin, { target: { value: '411003' } });
      await act(async () => {
        jest.advanceTimersByTime(400);
      });

      // Valid 6 digits with postOffices
      (validatePincode as jest.Mock).mockResolvedValueOnce({ isValid: true, postOffices: [{ name: 'Shivajinagar' } as any] });
      fireEvent.change(modalPin, { target: { value: '411005' } });
      await act(async () => {
        jest.advanceTimersByTime(400);
      });
      expect(screen.getByText('Valid')).toBeInTheDocument();

      // Clear pincode back to 2 digits (lines 410-414)
      fireEvent.change(modalPin, { target: { value: '41' } });

      // Minor category selection and deselect (lines 3140-3142)
      const selects = screen.getAllByRole('combobox');
      const majorSelect = selects[0];
      fireEvent.change(majorSelect, { target: { value: 'Engineering Spares - Mechanical' } });
      const selectsAfterMajor = screen.getAllByRole('combobox');
      if (selectsAfterMajor.length > 1) {
        const minorSelect = selectsAfterMajor[1];
        fireEvent.change(minorSelect, { target: { value: 'Pumps & Accessories' } });
        fireEvent.change(minorSelect, { target: { value: '' } });
      }

      // Close modal using X button (line 3044)
      const modalHeader = screen.getByText('Add Approved Vendor').closest('div')!;
      const closeX = modalHeader.parentElement!.querySelector('button');
      if (closeX) {
        fireEvent.click(closeX);
      }

      jest.useRealTimers();
      unmount();
    });

    it('covers delivery pincode debounce failure, empty fallback, and catch (lines 796-797, 811, 817-819)', async () => {
      jest.useFakeTimers();

      renderWizard();
      const pinInput = screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder);

      // 1. validatePincode returns isValid: false with message
      (validatePincode as jest.Mock).mockResolvedValueOnce({ isValid: false, message: 'Postal lookup failed' });
      fireEvent.change(pinInput, { target: { value: '411001' } });
      act(() => {
        jest.advanceTimersByTime(400);
      });
      await waitFor(() => {
        expect(screen.getByText('Invalid')).toBeInTheDocument();
      });

      // 2. validatePincode returns isValid: false without message (fallback)
      (validatePincode as jest.Mock).mockResolvedValueOnce({ isValid: false, message: '' });
      fireEvent.change(pinInput, { target: { value: '411002' } });
      act(() => {
        jest.advanceTimersByTime(400);
      });

      // 3. validatePincode throws (catch block line 811)
      (validatePincode as jest.Mock).mockRejectedValueOnce(new Error('Network error'));
      fireEvent.change(pinInput, { target: { value: '411003' } });
      act(() => {
        jest.advanceTimersByTime(400);
      });

      // 4. Change pincode to non-6-digits (lines 817-819)
      fireEvent.change(pinInput, { target: { value: '41' } });

      jest.useRealTimers();
    });

    it('covers Mode 1 and Mode 2 vendor card selection toggles and candidate filtering (lines 1184-1186, 2160-2167, 2480-2495, 2518-2546)', async () => {
      const v1 = {
        id: 'v-toggle-1',
        name: 'Toggle Vendor 1',
        email: 'v1@test.com',
        source: 'buyer_uploaded',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Pumps & Accessories', 'Bearings & Accessories'],
        rating: 4.5,
      };
      const v2 = {
        id: 'v-toggle-2',
        name: 'Toggle Vendor 2',
        email: 'v2@test.com',
        source: 'buyer_uploaded',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: 'Pumps & Accessories, Valves, Bearings & Accessories',
        rating: 4.8,
      };
      const v3 = {
        id: 'v-toggle-3',
        name: 'Toggle Vendor 3',
        email: 'v3@test.com',
        source: 'buyer_uploaded',
        majorCategory: 'Office Supplies',
        vendorSelectedCategories: ['Office Supplies'],
        rating: 4.0,
      };

      serveBootstrap([v1, v2, v3]);

      // Test in Mode 1
      const { unmount: unmount1 } = renderWizard();
      fireEvent.click(screen.getByTestId('mode-mode_1'));

      await waitFor(() => {
        expect(screen.getByText('Toggle Vendor 1')).toBeInTheDocument();
      });

      // Click vendor 1: prev was [] -> sets [v2, v3]
      const card1 = screen.getByText('Toggle Vendor 1');
      fireEvent.click(card1);

      // Click vendor 1 again: prev does not include v1 -> [...prev, v1]
      fireEvent.click(card1);

      // Click vendor 1 again: prev includes v1 -> prev.filter
      fireEvent.click(card1);

      // Select All Matched and Deselect All buttons in Mode 1
      const selectAllBtn1 = screen.queryByRole('button', { name: /Select All Matched/i });
      if (selectAllBtn1) fireEvent.click(selectAllBtn1);
      const deselectBtn1 = screen.queryByRole('button', { name: /Deselect All/i });
      if (deselectBtn1) fireEvent.click(deselectBtn1);

      // Dispatch in Mode 1 with selectedVendorIds.length > 0 to hit line 1185
      fireEvent.click(card1); // now selectedVendorIds has items
      fireEvent.change(screen.getByPlaceholderText(MODAL.titlePlaceholder), { target: { value: 'Valid RFQ Title' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), { target: { value: 'Pune' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), { target: { value: '411001' } });
      const targetDate1 = screen.getByLabelText(/Target Delivery Date/i);
      fireEvent.change(targetDate1, { target: { value: FUTURE_TARGET_DATE } });
      const row1 = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      fireEvent.change(within(row1).getByPlaceholderText(MODAL.itemPlaceholder), { target: { value: 'Mechanical Pump' } });
      fireEvent.change(within(row1).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '10' } });
      fireEvent.change(within(row1).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Units' } });

      mockCreateRFQ.mockResolvedValueOnce({ success: true, rfq: mockCreatedRFQ() });
      completeRFQFields();
      fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));
      await waitFor(() => {
        expect(mockCreateRFQ).toHaveBeenCalled();
      });

      unmount1();

      // Test in Mode 2
      const { unmount: unmount2 } = renderWizard();
      fireEvent.click(screen.getByTestId('mode-mode_2'));

      await waitFor(() => {
        expect(screen.getByText('Toggle Vendor 1')).toBeInTheDocument();
      });

      // Click vendor 1 card in Mode 2
      const cardM2 = screen.getByText('Toggle Vendor 1');
      fireEvent.click(cardM2); // prev.length === 0 -> filters out card1
      fireEvent.click(cardM2); // prev does not include -> adds
      fireEvent.click(cardM2); // prev includes -> removes

      // Select All Matched in Mode 2
      const selectAllM2 = screen.queryByRole('button', { name: /Select All Matched/i });
      if (selectAllM2) fireEvent.click(selectAllM2);
      const deselectM2 = screen.queryByRole('button', { name: /Deselect All/i });
      if (deselectM2) fireEvent.click(deselectM2);

      unmount2();
    });

    it('covers Mode 3 no-signals branch, double-blind list, and top-network fallback (lines 2709, 2814-2820, 2900-2903)', async () => {
      const vWithoutId = {
        name: 'No ID Vendor',
        email: 'noid@test.com',
        source: 'buyer_uploaded',
        majorCategory: '', // empty major category to hit fallback line 2820
      };

      serveBootstrap([vWithoutId]);

      // Top 10 procucev network vendor fetch failure mock
      const origFetch = global.fetch;
      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        const urlStr = typeof url === 'string' ? url : url.toString();
        if (urlStr.includes('/api/vendors') && urlStr.includes('buyerId=all')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: false,
              data: [],
            }),
          }) as any;
        }
        return (origFetch as any)(url, init);
      }) as any;

      setEnableMode3(true);
      try {
        renderWizard();
        fireEvent.click(screen.getByTestId('mode-mode_3'));

      // Verify line 2809/2814/2820 render
      await waitFor(() => {
        expect(screen.getByText('No ID Vendor')).toBeInTheDocument();
        expect(screen.getByText('General Industrial')).toBeInTheDocument();
      });
    } finally {
      setEnableMode3(false);
      global.fetch = origFetch;
    }
    });

    it('covers confirmation modal sourcingMode variants, title fallbacks, and button actions (lines 3270-3388)', async () => {
      // Test confirmation modal with different configurations
      const rfqV0NoCat: RFQItem = {
        ...mockCreatedRFQ(),
        sourcingMode: 'v0' as any,
        category: '',
        title: 'V0 RFQ Without Category',
        assignedVendors: undefined,
        budget: undefined as any,
        extractedEntities: undefined as any,
      };

      expect(resolveConfirmationVendorCount(rfqV0NoCat)).toBe(0);

      // Render wizard and submit to open confirmation modal
      renderWizard();
      chooseSourcingMode('mode_2');
      fireEvent.change(screen.getByPlaceholderText(MODAL.titlePlaceholder), { target: { value: 'Title For Confirmation' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), { target: { value: 'Pune' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), { target: { value: '411001' } });
      const targetDate = screen.getByLabelText(/Target Delivery Date/i);
      fireEvent.change(targetDate, { target: { value: FUTURE_TARGET_DATE } });
      const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), { target: { value: 'Pump' } });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '1' } });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Unit' } });

      mockCreateRFQ.mockResolvedValueOnce({
        success: true,
        rfq: {
          ...mockCreatedRFQ(),
          sourcingMode: 'mode_1',
          category: '', // falsy category to test title fallback (line 3304)
          budget: undefined as any, // no budget (line 3310)
          extractedEntities: undefined as any, // undefined entities (line 3310)
        },
      });

      completeRFQFields();
      fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));

      await waitFor(() => {
        expect(screen.getByText('Done')).toBeInTheDocument();
      });

      // Click "Create Another RFQ" (lines 3357-3360)
      fireEvent.click(screen.getByRole('button', { name: /Create Another RFQ/i }));
      expect(screen.queryByText('Done')).not.toBeInTheDocument();
    });

    it('covers quota exhausted banner buttons and mode switch', async () => {
      renderWizard({
        forceSubscription: 'free_trial',
        forceRemainingFreeRFQs: 0,
      });

      // Top banner switch to mode 0 button (line 2942)
      const switchBtns = screen.getAllByRole('button', { name: /Switch to Mode 0 \(Free\)/i });
      expect(switchBtns.length).toBeGreaterThan(0);
      fireEvent.click(switchBtns[0]);
    });
  });
});


describe('IngestionWizard: mandatory fields', () => {
  it('marks the title and target date as required, and the target date opens its calendar from the whole field', () => {
    renderWizard();

    expect(screen.getByLabelText(new RegExp(MODAL.titleLabel))).toBeRequired();
    const targetDate = screen.getByLabelText(new RegExp(MODAL.targetDateLabel));
    expect(targetDate).toBeRequired();
    expect(targetDate).toHaveClass('date-input-whole-field');
    expect(screen.getByLabelText(/Estimated Budget/i)).not.toBeRequired();
  });

  it('marks each line item column heading as required', () => {
    renderWizard();

    const headings = screen.getAllByRole('columnheader').map((heading) => heading.textContent ?? '');
    expect(headings.filter((text) => text.includes(UI_STRINGS.manualRfqModal.requiredMarker)).length).toBeGreaterThanOrEqual(6);
  });
});

describe('IngestionWizard: backend vendor hydration and localStorage isolation', () => {
  it('shows backend-hydrated buyer vendors across Mode 1, Mode 2, and Mode 3 and ignores stale localStorage upload history', async () => {
    const backendVendors = [
      {
        id: 'v-wiz-backend-1',
        name: 'Govardhan Solutions pvt LTD',
        email: 'govardhan.kilari@procucev.com',
        contactPerson: 'Govardhan',
        phone: '9876543210',
        city: 'Bengaluru - 560037',
        majorCategory: FIXTURE_MAJOR,
        minorCategories: [FIXTURE_MINOR],
        source: 'buyer_uploaded',
      },
      {
        id: 'v-wiz-backend-2',
        name: 'Veera Industrial Corp',
        email: 'veera@industrial.test',
        majorCategory: 'Vendor Master',
        minorCategories: [],
        source: 'buyer_uploaded',
      },
    ];
    localStorage.setItem(
      VENDOR_UPLOAD_HISTORY_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'batch-stale-wizard',
          records: [{ vendorName: 'Stale Browser Only Vendor', email: 'stale@wizard.test', majorCategory: FIXTURE_MAJOR }],
        },
      ])
    );

    const origFetch = global.fetch;
    global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (urlStr.includes('/api/bootstrap')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { vendors: backendVendors, buyerAccounts: [], evaluations: [], auditLogs: [], aiFeed: [], systemConfig: {} },
          }),
        }) as any;
      }
      if (urlStr.includes('/api/vendors')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: backendVendors }),
        }) as any;
      }
      return (origFetch as any)(url, init);
    });
    setEnableMode3(true);
    try {
      renderWizard();

      chooseSourcingMode('mode_1');
      expect(await screen.findByText(/2 Suppliers Found/i)).toBeInTheDocument();
      expect(screen.getByText('Govardhan Solutions pvt LTD')).toBeInTheDocument();
      expect(screen.getByText('Veera Industrial Corp')).toBeInTheDocument();
      expect(screen.queryByText('Stale Browser Only Vendor')).not.toBeInTheDocument();

      chooseSourcingMode('mode_2');
      expect(await screen.findByText('Govardhan Solutions pvt LTD')).toBeInTheDocument();
      expect(screen.getByText('Veera Industrial Corp')).toBeInTheDocument();

      chooseSourcingMode('mode_3');
      expect(await screen.findByText(/2 Private Suppliers/i)).toBeInTheDocument();
      expect(screen.getByText('Govardhan Solutions pvt LTD')).toBeInTheDocument();
      expect(screen.getByText('Veera Industrial Corp')).toBeInTheDocument();
    } finally {
      global.fetch = origFetch;
      setEnableMode3(false);
      localStorage.removeItem(VENDOR_UPLOAD_HISTORY_STORAGE_KEY);
    }
  });

  it('shows neutral loading indicator (AI Extracting...) instead of Gemini AI message while extracting RFQ data', async () => {
    let resolveExtract: ((val: RFQExtractionResult) => void) | undefined;
    const pendingPromise = new Promise<RFQExtractionResult>((resolve) => {
      resolveExtract = resolve;
    });
    mockExtract.mockReturnValueOnce(pendingPromise);

    renderWizard();
    expect(screen.getByText(UI_STRINGS.rfqExtraction.dropZoneIdlePrompt)).toBeInTheDocument();

    uploadFile(new File(['col1,col2'], 'BOQ_Loading.csv', { type: 'text/csv' }));
    clickExtract();

    expect(await screen.findByText(UI_STRINGS.rfqExtraction.extractingStatus)).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.rfqExtraction.extractingHint)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(UI_STRINGS.rfqExtraction.extractingStatus);
    expect(screen.getByRole('button', { name: UI_STRINGS.rfqExtraction.extractingButtonLabel })).toBeDisabled();
    expect(screen.queryByText(/Gemini AI/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/parsing document/i)).not.toBeInTheDocument();

    await act(async () => {
      resolveExtract?.({ ...successResult(), extraction: undefined });
      await pendingPromise;
    });

    await waitFor(() => {
      expect(screen.getByText(UI_STRINGS.rfqExtraction.dropZoneIdlePrompt)).toBeInTheDocument();
    });
    expect(screen.getByDisplayValue('Centrifugal Water Pump 500 GPM')).toBeInTheDocument();
  });

  describe('IngestionWizard: Mode 3 Coming Soon feature flag', () => {
    beforeEach(() => {
      setEnableMode3(false);
    });
    afterEach(() => {
      setEnableMode3(false);
    });

    it('marks Mode 3 as Coming Soon in the sourcing mode selector and shows coming soon badge', () => {
      renderWizard();
      const btn3 = screen.getByTestId('sourcing-mode-btn-mode_3');
      expect(btn3).toHaveTextContent(UI_STRINGS.sourcingModeVersions.comingSoonBadge);
      expect(screen.getByTestId('mode-3-coming-soon-badge')).toBeInTheDocument();

      // Check native select option has coming soon
      const opt3 = screen.getByTestId('mode-option-mode_3');
      expect(opt3).toHaveTextContent(UI_STRINGS.sourcingModeVersions.comingSoonBadge);
    });

    it('renders the Coming Soon state panel when Mode 3 is selected, does not render active roster, and disables Create & Dispatch RFQ', () => {
      renderWizard();
      const btn3 = screen.getByTestId('sourcing-mode-btn-mode_3');
      fireEvent.click(btn3);
      expect(btn3).toHaveAttribute('aria-checked', 'true');

      // Does NOT render active Mode 3 supplier roster / protocol flow
      expect(screen.queryByTestId('procucev-v3-panel')).not.toBeInTheDocument();
      expect(screen.queryByText(/Buyer Approved Suppliers \(Double-Blind Protocol\)/i)).not.toBeInTheDocument();

      // Renders Coming Soon state panel
      expect(screen.getByTestId('mode-3-coming-soon-panel')).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.sourcingModeVersions.mode3ComingSoonTitle)).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.sourcingModeVersions.mode3ComingSoonDescription)).toBeInTheDocument();

      // Create & Dispatch RFQ button is disabled
      const dispatchBtn = screen.getByRole('button', { name: /Create RFQ/i });
      expect(dispatchBtn).toBeDisabled();
      expect(dispatchBtn).toHaveAttribute('title', UI_STRINGS.sourcingModeVersions.mode3DisabledButtonTooltip);
    });

    it('disables Create & Dispatch RFQ button and prevents form submission when Mode 3 is selected while disabled', () => {
      renderWizard();
      chooseSourcingMode('mode_3');

      const dispatchBtn = screen.getByRole('button', { name: /Create RFQ/i });
      expect(dispatchBtn).toBeDisabled();
      expect(dispatchBtn).toHaveAttribute('title', UI_STRINGS.sourcingModeVersions.mode3DisabledButtonTooltip);
      expect(mockCreateRFQ).not.toHaveBeenCalled();
    });

    it('ensures Mode 0, Mode 1, and Mode 2 continue working normally without regression', async () => {
      renderWizard();

      // Mode 0
      fireEvent.click(screen.getByTestId('sourcing-mode-btn-mode_0'));
      expect(screen.getByTestId('sourcing-mode-btn-mode_0')).toHaveAttribute('aria-checked', 'true');
      expect(screen.queryByTestId('mode-3-coming-soon-panel')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Create RFQ/i })).not.toBeDisabled();

      // Mode 1
      fireEvent.click(screen.getByTestId('sourcing-mode-btn-mode_1'));
      expect(screen.getByTestId('sourcing-mode-btn-mode_1')).toHaveAttribute('aria-checked', 'true');
      expect(screen.queryByTestId('mode-3-coming-soon-panel')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Create RFQ/i })).not.toBeDisabled();

      // Mode 2
      fireEvent.click(screen.getByTestId('sourcing-mode-btn-mode_2'));
      expect(screen.getByTestId('sourcing-mode-btn-mode_2')).toHaveAttribute('aria-checked', 'true');
      expect(screen.queryByTestId('mode-3-coming-soon-panel')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Create RFQ/i })).not.toBeDisabled();

      // Normal Mode & Express Mode toggle for Mode 1/2/3, hidden for Mode 0
      const fastRadio = screen.getByLabelText(/Express Mode/i) as HTMLInputElement;
      const normalRadio = screen.getByLabelText(/Normal Mode/i) as HTMLInputElement;
      expect(normalRadio.checked).toBe(true);
      fireEvent.click(fastRadio);
      expect(fastRadio.checked).toBe(true);
      fireEvent.click(normalRadio);
      expect(normalRadio.checked).toBe(true);
      fireEvent.click(screen.getByTestId('sourcing-mode-btn-mode_0'));
      expect(screen.queryByTestId('notification-mode-section')).not.toBeInTheDocument();
    });
  });

  describe('IngestionWizard: Supporting Documents Field', () => {
    beforeEach(() => {
      mockAttach.mockReset();
      mockCreateRFQ.mockReset();
    });

    it('renders the Supporting Documents upload field in Section 1 and handles upload, display, removal, and clearing', async () => {
      mockAttach.mockResolvedValueOnce({
        success: true,
        data: {
          id: 'doc-att-1',
          fileName: 'Technical_Drawing_A1.pdf',
          fileSize: 2048,
          size: 2048,
          mimeType: 'application/pdf',
          uploadedAt: new Date().toISOString(),
        },
      });

      renderWizard();

      expect(screen.getByLabelText(/Supporting Documents/i)).toBeInTheDocument();
      const uploadBtn = screen.getByRole('button', { name: /Upload Supporting Documents/i });
      expect(uploadBtn).toBeInTheDocument();

      const fileInput = screen.getByTestId('rfq-supporting-docs-input');
      expect(fileInput).toHaveAttribute('accept', '.xlsx,.xls,.csv,.pdf,.docx,.doc,.txt,.eml,.msg');

      const testFile = new File(['dummy-content'], 'Technical_Drawing_A1.pdf', { type: 'application/pdf' });
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [testFile] } });
      });

      expect(mockAttach).toHaveBeenCalledWith(testFile);
      expect(await screen.findByText('Technical_Drawing_A1.pdf')).toBeInTheDocument();
      expect(screen.getByText('2.0 KB')).toBeInTheDocument();

      // Test remove button
      const removeBtn = screen.getByRole('button', { name: /Remove Technical_Drawing_A1\.pdf/i });
      fireEvent.click(removeBtn);
      expect(screen.queryByText('Technical_Drawing_A1.pdf')).not.toBeInTheDocument();
    });

    it('rejects files exceeding the 15 MB file size limit', async () => {
      renderWizard();

      const fileInput = screen.getByTestId('rfq-supporting-docs-input');
      const largeFile = new File(['content'], 'Large_Document.pdf', { type: 'application/pdf' });
      Object.defineProperty(largeFile, 'size', { value: 16 * 1024 * 1024 });

      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [largeFile] } });
      });

      expect(mockAttach).not.toHaveBeenCalled();
      expect(await screen.findByRole('alert')).toHaveTextContent(/exceeds the 15 MB file size limit/i);
    });

    it('deduplicates and includes supporting documents in the createRFQ submission payload', async () => {
      mockAttach.mockResolvedValueOnce({
        success: true,
        data: {
          id: 'doc-att-sub',
          fileName: 'Spec_Sheet.docx',
          size: 4096,
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          uploadedAt: new Date().toISOString(),
        },
      });

      mockCreateRFQ.mockResolvedValueOnce({
        success: true,
        rfq: {
          id: 'rfq-new-1',
          rfqNumber: 'RFQ-NEW-1',
          title: 'Specs RFQ',
          attachments: [{ id: 'doc-att-sub', fileName: 'Spec_Sheet.docx', size: 4096 }],
        },
      });

      renderWizard();

      // Attach file
      const fileInput = screen.getByTestId('rfq-supporting-docs-input');
      const file = new File(['specs'], 'Spec_Sheet.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
      });

      expect(await screen.findByText('Spec_Sheet.docx')).toBeInTheDocument();

      // Fill required fields
      fireEvent.change(screen.getByPlaceholderText(MODAL.titlePlaceholder), { target: { value: 'Specs RFQ' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), { target: { value: 'Bangalore, India' } });
      fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), { target: { value: '560001' } });
      const targetDate = screen.getByLabelText(/Target Delivery Date/i);
      fireEvent.change(targetDate, { target: { value: '2029-12-31' } });

      // Line item
      const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
      fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), { target: { value: 'Mechanical Pump' } });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '5' } });
      fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Nos' } });
      completeRFQFields();

      // Choose Mode 0
      chooseSourcingMode('mode_0');

      // Submit
      const dispatchBtn = screen.getByRole('button', { name: /Create RFQ/i });
      await act(async () => {
        fireEvent.click(dispatchBtn);
      });

      await waitFor(() => {
        expect(mockCreateRFQ).toHaveBeenCalled();
      });
      const payload = mockCreateRFQ.mock.calls[0][0];
      expect(payload.attachments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'doc-att-sub', fileName: 'Spec_Sheet.docx' }),
        ])
      );
    });

    it('renders icon-only supporting doc with hover tooltip, opens preview modal on click, and handles preview error', async () => {
      mockAttach.mockResolvedValueOnce({
        success: true,
        data: {
          id: 'doc-att-preview',
          fileName: 'Technical_Specs.pdf',
          mimeType: 'application/pdf',
          size: 4096,
        },
      });

      const origFetch = global.fetch;
      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      URL.createObjectURL = jest.fn(() => 'blob:mock-preview-url');
      URL.revokeObjectURL = jest.fn();

      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        if (typeof url === 'string' && url.includes('/api/rfqs/attachments/doc-att-preview')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            blob: async () => new Blob(['pdf-bytes'], { type: 'application/pdf' }),
          }) as any;
        }
        return (origFetch as any)(url, init);
      }) as any;

      try {
        renderWizard();
        const fileInput = screen.getByTestId('rfq-supporting-docs-input');
        const file = new File(['pdf'], 'Technical_Specs.pdf', { type: 'application/pdf' });

        await act(async () => {
          fireEvent.change(fileInput, { target: { files: [file] } });
        });

        const iconBtn = await screen.findByTestId('supporting-doc-icon-doc-att-preview');
        expect(iconBtn).toHaveAttribute('aria-label', 'Open Technical_Specs.pdf');
        expect(screen.getByRole('tooltip', { hidden: true })).toHaveTextContent('Technical_Specs.pdf');

        await act(async () => {
          fireEvent.click(iconBtn);
        });

        expect(await screen.findByTitle('Technical_Specs.pdf')).toHaveAttribute('src', 'blob:mock-preview-url');

        fireEvent.click(screen.getByRole('button', { name: /Close document preview/i }));
        expect(screen.queryByTitle('Technical_Specs.pdf')).not.toBeInTheDocument();

        // Error path on preview fetch failure
        (global.fetch as jest.Mock).mockImplementation((url: RequestInfo | URL, init?: any) => {
          if (typeof url === 'string' && url.includes('/api/rfqs/attachments/doc-att-preview')) {
            return Promise.resolve({ ok: false, status: 404 }) as any;
          }
          return (origFetch as any)(url, init);
        });

        await act(async () => {
          fireEvent.click(screen.getByTestId('supporting-doc-icon-doc-att-preview'));
        });

        expect(await screen.findByText(/Failed to load "Technical_Specs\.pdf" \(404\)/i)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /Close document preview/i }));
      } finally {
        global.fetch = origFetch;
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
      }
    });

    it('allows dismissing the extraction completion notification via its close button', async () => {
      mockExtract.mockResolvedValueOnce(successResult());
      renderWizard();

      uploadFile(new File(['xlsx'], 'BOQ_Test.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      clickExtract();

      const dismissBtn = await screen.findByRole('button', { name: /Dismiss extraction summary/i });
      expect(screen.getByText(EXTRACTION.extractionCompleteHeading)).toBeInTheDocument();

      fireEvent.click(dismissBtn);
      expect(screen.queryByText(EXTRACTION.extractionCompleteHeading)).not.toBeInTheDocument();
    });

    it('auto-dismisses the extraction completion notification after 5 seconds', async () => {
      jest.useFakeTimers();
      try {
        mockExtract.mockResolvedValueOnce(successResult());
        renderWizard();

        uploadFile(new File(['xlsx'], 'BOQ_AutoDismiss.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
        await act(async () => {
          clickExtract();
          await Promise.resolve();
        });

        expect(await screen.findByText(EXTRACTION.extractionCompleteHeading)).toBeInTheDocument();

        act(() => {
          jest.advanceTimersByTime(5000);
        });

        expect(screen.queryByText(EXTRACTION.extractionCompleteHeading)).not.toBeInTheDocument();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('IngestionWizard: Mode 3 Evaluation Score Ranking', () => {
    it('ranks Mode 3 private and network vendors by Vendor Evaluation Report score and displays score badges', async () => {
      setEnableMode3(true);
      const realFetch = global.fetch;
      const tokenSpy = jest.spyOn(authClient, 'getToken').mockReturnValue('test-token');
      const sessionSpy = jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
        id: 'usr-buyer-1',
        email: 'buyer@test.com',
        name: 'Test Buyer',
        role: 'buyer',
        orgId: 'org-1',
        orgName: 'Test Org',
      });

      const networkVendors = [
        {
          id: 'pub-low',
          name: 'Network Low Score',
          source: 'procucev_network',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategories: ['Pumps & Accessories'],
          status: 'Active',
          rating: 4.5,
          evaluationScore: 62,
        },
        {
          id: 'pub-high',
          name: 'Network High Score',
          source: 'procucev_network',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategories: ['Pumps & Accessories'],
          status: 'Active',
          rating: 4.0,
          evaluationScore: 95,
        },
        {
          id: 'pub-none',
          name: 'Network Unrated',
          source: 'procucev_network',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategories: ['Pumps & Accessories'],
          status: 'Active',
          rating: 3.5,
        },
      ];

      const privateVendors = [
        {
          id: 'priv-low',
          name: 'Private Low',
          source: 'buyer_uploaded',
          status: 'Active',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategories: ['Pumps & Accessories'],
        },
        {
          id: 'priv-high',
          name: 'Private High',
          source: 'buyer_uploaded',
          status: 'Active',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategories: ['Pumps & Accessories'],
        },
      ];

      const evalRecords = [
        { id: 'ev-1', vendorId: 'priv-low', vendorName: 'Private Low', overallScore: 55, submissionDate: '2026-12-01T00:00:00Z' },
        { id: 'ev-2', vendorId: 'priv-high', vendorName: 'Private High', overallScore: 92, submissionDate: '2026-12-02T00:00:00Z' },
      ];

      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        const u = String(url);
        if (u.includes('/api/vendors') && u.includes('buyerId=all')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: networkVendors,
              pagination: { page: 1, pageSize: 100, total: networkVendors.length, totalPages: 1 },
            }),
          }) as any;
        }
        if (u.includes('/api/vendors')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: privateVendors,
            }),
          }) as any;
        }
        if (u.includes('/api/evaluations')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: evalRecords,
            }),
          }) as any;
        }
        if (u.includes('/api/bootstrap')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                vendors: privateVendors,
                evaluations: evalRecords,
                rfqs: [],
                buyerAccounts: [],
                auditLogs: [],
                categories: categoriesData,
              },
            }),
          }) as any;
        }
        return (realFetch as any)(url, init);
      }) as any;

      try {
        renderWizard();
        fireEvent.click(screen.getByTestId('mode-mode_3'));
        const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
        const [majorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
        fireEvent.change(majorSelect, { target: { value: 'Engineering Spares - Mechanical' } });

        await waitFor(() => {
          expect(screen.getByTestId('procucev-v3-counter')).toHaveTextContent('Showing 3 of 3 vendors');
        });

        const cards = screen.getAllByTestId('procucev-v3-vendor');
        expect(within(cards[0]).getByText('Network High Score')).toBeInTheDocument();
        expect(within(cards[1]).getByText('Network Low Score')).toBeInTheDocument();
        expect(within(cards[2]).getByText('Network Unrated')).toBeInTheDocument();
        // Clean card UI: internal evaluation/status labels must remain hidden
        for (const card of cards) {
          expect(within(card).queryByText(/^Eval:/i)).not.toBeInTheDocument();
          expect(within(card).queryByText(/Not Evaluated/i)).not.toBeInTheDocument();
          expect(within(card).queryByText(/Subscribed|Pending|Active|Nearby/)).not.toBeInTheDocument();
        }
      } finally {
        global.fetch = realFetch;
        tokenSpy.mockRestore();
        sessionSpy.mockRestore();
      }
    });

    it('reveals Mode 3 Procucev Network vendors 10 at a time up to 50 via Load 10 more while preserving selections', async () => {
      setEnableMode3(true);
      const realFetch = global.fetch;
      const tokenSpy = jest.spyOn(authClient, 'getToken').mockReturnValue('test-token');
      const sessionSpy = jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
        id: 'usr-buyer-2',
        email: 'buyer2@test.com',
        name: 'Test Buyer 2',
        role: 'buyer',
        orgId: 'org-2',
        orgName: 'Test Org 2',
      });

      const fiftyVendors = Array.from({ length: 50 }, (_, idx) => ({
        id: `pub-v-${idx + 1}`,
        name: `Procucev Vendor ${idx + 1}`,
        source: 'procucev_network',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Pumps & Accessories'],
        status: 'ACTIVE',
        rating: 4.0,
        matchedCategoryBucket: 'Pumps & Accessories',
        ...(idx === 0 ? { subscriptionPlan: 'select', isSubscribed: true } : {}),
        ...(idx === 1 ? { evaluationScore: 0 } : {}),
      }));

      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        const u = String(url);
        if (u.includes('/api/vendors') && u.includes('publicOnly=true')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: fiftyVendors,
              pagination: { page: 1, pageSize: 50, total: 50, totalPages: 1 },
            }),
          }) as any;
        }
        if (u.includes('/api/vendors')) {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: [] }) }) as any;
        }
        if (u.includes('/api/evaluations')) {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: [] }) }) as any;
        }
        if (u.includes('/api/bootstrap')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: { vendors: [], evaluations: [], rfqs: [], buyerAccounts: [], auditLogs: [], categories: categoriesData },
            }),
          }) as any;
        }
        return (realFetch as any)(url, init);
      }) as any;

      try {
        renderWizard();
        fireEvent.click(screen.getByTestId('mode-mode_3'));
        const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
        const [majorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
        fireEvent.change(majorSelect, { target: { value: 'Engineering Spares - Mechanical' } });

        await waitFor(() => {
          expect(screen.getAllByTestId('procucev-v3-vendor')).toHaveLength(10);
        });
        expect(screen.getByTestId('procucev-v3-counter')).toHaveTextContent('Showing 10 of 50 vendors');

        const firstCard = screen.getAllByTestId('procucev-v3-vendor')[0];
        // Clean card UI: internal ranking/status labels and subtitle must NOT be rendered
        expect(screen.queryByText(/ranked by Subscribed, Evaluated, Active & Nearby/i)).not.toBeInTheDocument();
        expect(within(firstCard).queryByText('Subscribed')).not.toBeInTheDocument();
        expect(within(firstCard).queryByText(/^Eval:/)).not.toBeInTheDocument();
        expect(within(firstCard).queryByText('Not Evaluated')).not.toBeInTheDocument();
        expect(within(firstCard).queryByText('Active')).not.toBeInTheDocument();
        expect(within(firstCard).queryByText('Pending')).not.toBeInTheDocument();
        expect(within(firstCard).queryByText('Nearby')).not.toBeInTheDocument();
        const secondCard = screen.getAllByTestId('procucev-v3-vendor')[1];
        expect(within(secondCard).queryByText('Eval: 0%')).not.toBeInTheDocument();
        // Underlying 4-tier sort order is preserved (subscribed vendor #1, 0%-eval vendor #2)
        expect(within(firstCard).getByText('Procucev Vendor 1')).toBeInTheDocument();
        expect(within(secondCard).getByText('Procucev Vendor 2')).toBeInTheDocument();

        // Select vendor #1 and confirm selection persists through Load 10 more
        fireEvent.click(firstCard);
        expect(firstCard).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(screen.getByTestId('procucev-v3-load-more'));
        expect(screen.getAllByTestId('procucev-v3-vendor')).toHaveLength(20);
        expect(screen.getByTestId('procucev-v3-counter')).toHaveTextContent('Showing 20 of 50 vendors');
        expect(screen.getAllByTestId('procucev-v3-vendor')[0]).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(screen.getByTestId('procucev-v3-load-more'));
        expect(screen.getAllByTestId('procucev-v3-vendor')).toHaveLength(30);
        fireEvent.click(screen.getByTestId('procucev-v3-load-more'));
        expect(screen.getAllByTestId('procucev-v3-vendor')).toHaveLength(40);
        fireEvent.click(screen.getByTestId('procucev-v3-load-more'));
        expect(screen.getAllByTestId('procucev-v3-vendor')).toHaveLength(50);
        expect(screen.getByTestId('procucev-v3-counter')).toHaveTextContent('Showing 50 of 50 vendors');
        expect(screen.queryByTestId('procucev-v3-load-more')).not.toBeInTheDocument();
        expect(screen.getAllByTestId('procucev-v3-vendor')[0]).toHaveAttribute('aria-pressed', 'true');
      } finally {
        global.fetch = realFetch;
        tokenSpy.mockRestore();
        sessionSpy.mockRestore();
      }
    });

    it('renders Matches X/Y categories label for partial multi-category matches in Mode 3', async () => {
      setEnableMode3(true);
      const realFetch = global.fetch;
      const tokenSpy = jest.spyOn(authClient, 'getToken').mockReturnValue('test-token');
      const sessionSpy = jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
        id: 'usr-buyer-multi',
        email: 'multi@test.com',
        name: 'Multi Buyer',
        role: 'buyer',
        orgId: 'org-multi',
        orgName: 'Multi Org',
      });

      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        const u = String(url);
        if (u.includes('/api/vendors') && u.includes('publicOnly=true')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: [
                {
                  id: 'pub-part-1',
                  name: 'Single Cat Vendor',
                  source: 'procucev_network',
                  majorCategory: 'Engineering Spares - Mechanical',
                  minorCategories: ['Pumps & Accessories'],
                  status: 'ACTIVE',
                  rating: 4.5,
                  matchedCategoryBucket: 'Pumps & Accessories',
                  matchedRfqCategories: ['Pumps & Accessories'],
                  matchType: 'exact',
                },
                {
                  id: 'pub-maj-fb-1',
                  name: 'Major Fallback Vendor',
                  source: 'procucev_network',
                  majorCategory: 'Engineering Spares - Mechanical',
                  minorCategories: ['Bearings & Accessories'],
                  status: 'ACTIVE',
                  rating: 4.0,
                  matchedCategoryBucket: 'Engineering Spares - Mechanical',
                  matchedRfqCategories: [],
                  matchType: 'major_fallback',
                },
              ],
              pagination: { page: 1, pageSize: 50, total: 2, totalPages: 1 },
            }),
          }) as any;
        }
        if (u.includes('/api/vendors') || u.includes('/api/evaluations')) {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: [] }) }) as any;
        }
        if (u.includes('/api/bootstrap')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: { vendors: [], evaluations: [], rfqs: [], buyerAccounts: [], auditLogs: [], categories: categoriesData },
            }),
          }) as any;
        }
        return (realFetch as any)(url, init);
      }) as any;

      try {
        renderWizard();
        fireEvent.click(screen.getByTestId('mode-mode_3'));
        const row0 = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
        const [maj0, min0] = within(row0).getAllByRole('combobox') as HTMLSelectElement[];
        fireEvent.change(maj0, { target: { value: 'Engineering Spares - Mechanical' } });
        chooseCategory(min0, 'Pumps & Accessories');

        fireEvent.click(screen.getByRole('button', { name: /Add Line Item/i }));
        const rows = screen.getAllByPlaceholderText(MODAL.itemPlaceholder).map((el) => el.closest('tr')!);
        const [maj1, min1] = within(rows[1]).getAllByRole('combobox') as HTMLSelectElement[];
        fireEvent.change(maj1, { target: { value: 'IT' } });
        chooseCategory(min1, 'Laptop');

        await waitFor(() => {
          expect(screen.getByText(/Matches 1\/2 categories/i)).toBeInTheDocument();
          expect(screen.getByText('Broader Category Match')).toBeInTheDocument();
        });
      } finally {
        global.fetch = realFetch;
        tokenSpy.mockRestore();
        sessionSpy.mockRestore();
      }
    });

    it('preserves server round-robin order without selectTopProcucevVendorsForMode3 re-sorting', async () => {
      setEnableMode3(true);
      const realFetch = global.fetch;
      const tokenSpy = jest.spyOn(authClient, 'getToken').mockReturnValue('test-token');
      const sessionSpy = jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
        id: 'usr-buyer-rr',
        email: 'rr@test.com',
        name: 'RR Buyer',
        role: 'buyer',
        orgId: 'org-rr',
        orgName: 'RR Org',
      });

      const serverOrder = [
        { id: 'rr-p1', name: 'Panel One', majorCategory: 'Engineering Spares - Electrical', minorCategories: ['Panels'], matchedCategoryBucket: 'Panels', matchedRfqCategories: ['Panels'], matchType: 'exact', rating: 2.0, pincode: '110001', locationReason: 'Nationwide supplier', locationTier: 0, status: 'ACTIVE', source: 'procucev_network' },
        { id: 'rr-c1', name: 'Cable One', majorCategory: 'Engineering Spares - Electrical', minorCategories: ['Cables'], matchedCategoryBucket: 'Cables', matchedRfqCategories: ['Cables'], matchType: 'exact', rating: 2.5, pincode: '110001', locationReason: 'Nationwide supplier', locationTier: 0, status: 'ACTIVE', source: 'procucev_network' },
        { id: 'rr-cb1', name: 'Breaker One', majorCategory: 'Engineering Spares - Electrical', minorCategories: ['Circuit Breakers'], matchedCategoryBucket: 'Circuit Breakers', matchedRfqCategories: ['Circuit Breakers'], matchType: 'exact', rating: 2.0, pincode: '110001', locationReason: 'Nationwide supplier', locationTier: 0, status: 'ACTIVE', source: 'procucev_network' },
        { id: 'rr-l1', name: 'Light One', majorCategory: 'Engineering Spares - Electrical', minorCategories: ['Lights'], matchedCategoryBucket: 'Lights', matchedRfqCategories: ['Lights'], matchType: 'exact', rating: 5.0, pincode: '533001', locationReason: 'Nearby district (533xxx)', locationTier: 3, status: 'ACTIVE', source: 'procucev_network' },
        { id: 'rr-e1', name: 'Earth One', majorCategory: 'Engineering Spares - Electrical', minorCategories: ['Earthing Items'], matchedCategoryBucket: 'Earthing Items', matchedRfqCategories: ['Earthing Items'], matchType: 'exact', rating: 1.5, pincode: '110001', locationReason: 'Nationwide supplier', locationTier: 0, status: 'ACTIVE', source: 'procucev_network' },
        { id: 'rr-l2', name: 'Light Two', majorCategory: 'Engineering Spares - Electrical', minorCategories: ['Lights'], matchedCategoryBucket: 'Lights', matchedRfqCategories: ['Lights'], matchType: 'exact', rating: 5.0, pincode: '533001', locationReason: 'Nearby district (533xxx)', locationTier: 3, status: 'ACTIVE', source: 'procucev_network' },
      ];

      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        const u = String(url);
        if (u.includes('/api/vendors') && u.includes('publicOnly=true')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: serverOrder,
              pagination: { page: 1, pageSize: 50, total: serverOrder.length, totalPages: 1 },
            }),
          }) as any;
        }
        if (u.includes('/api/vendors') || u.includes('/api/evaluations')) {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: [] }) }) as any;
        }
        if (u.includes('/api/bootstrap')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: { vendors: [], evaluations: [], rfqs: [], buyerAccounts: [], auditLogs: [], categories: categoriesData },
            }),
          }) as any;
        }
        return (realFetch as any)(url, init);
      }) as any;

      try {
        renderWizard();
        fireEvent.click(screen.getByTestId('mode-mode_3'));
        const row0 = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
        const [maj0, min0] = within(row0).getAllByRole('combobox') as HTMLSelectElement[];
        fireEvent.change(maj0, { target: { value: 'Engineering Spares - Electrical' } });
        chooseCategory(min0, 'Panels');

        await waitFor(() => {
          expect(screen.getByText('Panel One')).toBeInTheDocument();
        });
        const cardNames = ['Panel One', 'Cable One', 'Breaker One', 'Light One', 'Earth One', 'Light Two'];
        const positions = cardNames.map((n) => screen.getByText(n).compareDocumentPosition(screen.getByText('Light Two')));
        // Panel One must remain strictly BEFORE Light One even though Light One has rating 5.0 + nearby pincode
        expect(screen.getByText('Panel One').compareDocumentPosition(screen.getByText('Light One')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.getByText('Cable One').compareDocumentPosition(screen.getByText('Light One')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.getByText('Breaker One').compareDocumentPosition(screen.getByText('Light One')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(screen.getByText('Light One').compareDocumentPosition(screen.getByText('Earth One')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(positions.every((p) => typeof p === 'number')).toBe(true);
      } finally {
        global.fetch = realFetch;
        tokenSpy.mockRestore();
        sessionSpy.mockRestore();
      }
    });

    it('Task 1: toggles only visible Procucev Network vendors on Select all / Deselect all', async () => {
      setEnableMode3(true);
      const realFetch = global.fetch;
      const tokenSpy = jest.spyOn(authClient, 'getToken').mockReturnValue('test-token');
      const sessionSpy = jest.spyOn(authClient, 'getSession').mockResolvedValue({
        success: true,
        user: { id: 'buyer-1', email: 'buyer@test.com', role: 'buyer' },
      } as any);

      const pool50 = Array.from({ length: 50 }, (_, idx) => ({
        id: `proc-vis-${idx + 1}`,
        name: `Visible Network Vendor ${idx + 1}`,
        source: 'procucev_network',
        isProcucevNetwork: true,
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Pumps'],
        status: 'ACTIVE',
      }));

      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        const u = String(url);
        if (u.includes('/api/vendors') && u.includes('mode3=true')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ success: true, data: pool50, pagination: { page: 1, pageSize: 50, total: 50, totalPages: 1 } }),
          }) as any;
        }
        if (u.includes('/api/bootstrap')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: { vendors: [], evaluations: [], rfqs: [], buyerAccounts: [], auditLogs: [], categories: categoriesData },
            }),
          }) as any;
        }
        return (realFetch as any)(url, init);
      }) as any;

      try {
        renderWizard();
        fireEvent.click(screen.getByTestId('mode-mode_3'));
        const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
        const [majorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
        fireEvent.change(majorSelect, { target: { value: 'Engineering Spares - Mechanical' } });

        await waitFor(() => expect(screen.getAllByTestId('procucev-v3-vendor')).toHaveLength(10));
        const selectAllBtn = screen.getByTestId('procucev-v3-select-all');
        expect(selectAllBtn).toHaveTextContent('Select all');

        // Clicking Select all selects ONLY the 10 visible vendors (not all 50)
        fireEvent.click(selectAllBtn);
        expect(screen.getByText('10 of 50 selected')).toBeInTheDocument();
        expect(selectAllBtn).toHaveTextContent('Deselect all');

        // Load 10 more -> 20 visible, only 10 selected -> button reverts to Select all
        fireEvent.click(screen.getByTestId('procucev-v3-load-more'));
        expect(screen.getAllByTestId('procucev-v3-vendor')).toHaveLength(20);
        expect(screen.getByText('10 of 50 selected')).toBeInTheDocument();
        expect(selectAllBtn).toHaveTextContent('Select all');

        // Clicking Select all now selects all 20 visible vendors
        fireEvent.click(selectAllBtn);
        expect(screen.getByText('20 of 50 selected')).toBeInTheDocument();
        expect(selectAllBtn).toHaveTextContent('Deselect all');

        // Clicking Deselect all clears only the 20 visible vendors
        fireEvent.click(selectAllBtn);
        expect(screen.getByText('0 of 50 selected')).toBeInTheDocument();
        expect(selectAllBtn).toHaveTextContent('Select all');
      } finally {
        global.fetch = realFetch;
        tokenSpy.mockRestore();
        sessionSpy.mockRestore();
      }
    });

    it('Task 2: reuses Mode 1/2 private roster controls in Mode 3 without affecting Procucev Network selection', async () => {
      setEnableMode3(true);
      const realFetch = global.fetch;
      const tokenSpy = jest.spyOn(authClient, 'getToken').mockReturnValue('test-token');
      const sessionSpy = jest.spyOn(authClient, 'getSession').mockResolvedValue({
        success: true,
        user: { id: 'buyer-1', email: 'buyer@test.com', role: 'buyer' },
      } as any);

      const privateVendors = [
        {
          id: 'priv-match-1',
          name: 'Own Matched Pumps Ltd',
          email: 'matched@own.test',
          contactPerson: 'Ravi',
          source: 'buyer_uploaded',
          isBuyerUploaded: true,
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategories: ['Pumps'],
          status: 'ACTIVE',
        },
        {
          id: 'priv-mismatch-1',
          name: 'Own Mismatch Paints Co',
          email: 'mismatch@own.test',
          contactPerson: 'Meera',
          source: 'buyer_uploaded',
          isBuyerUploaded: true,
          majorCategory: 'Paints & Coatings',
          minorCategories: ['Industrial Paints'],
          status: 'ACTIVE',
        },
      ];
      const procucevPool = Array.from({ length: 12 }, (_, idx) => ({
        id: `proc-sep-${idx + 1}`,
        name: `Network Supplier ${idx + 1}`,
        source: 'procucev_network',
        isProcucevNetwork: true,
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Pumps'],
        status: 'ACTIVE',
      }));

      global.fetch = jest.fn((url: RequestInfo | URL, init?: any) => {
        const u = String(url);
        if (u.includes('/api/vendors') && u.includes('mode3=true')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ success: true, data: procucevPool, pagination: { page: 1, pageSize: 50, total: 12, totalPages: 1 } }),
          }) as any;
        }
        if (u.includes('/api/bootstrap')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                vendors: privateVendors,
                evaluations: [{ vendorId: 'priv-match-1', overallScore: 88 }],
                rfqs: [],
                buyerAccounts: [],
                auditLogs: [],
                categories: categoriesData,
              },
            }),
          }) as any;
        }
        if (u.includes('/api/rfqs/vendor-category-update')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ success: true, deliveryStatus: 'sent' }),
          }) as any;
        }
        return (realFetch as any)(url, init);
      }) as any;

      try {
        renderWizard({ forceSubscription: 'version_3' });
        fireEvent.click(screen.getByTestId('mode-mode_3'));
        const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
        fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), { target: { value: 'Pump Assembly' } });
        fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '5' } });
        fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Nos' } });
        const [majorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
        fireEvent.change(majorSelect, { target: { value: 'Engineering Spares - Mechanical' } });
        fireEvent.change(screen.getByPlaceholderText(MODAL.titlePlaceholder), { target: { value: 'Mode 3 Private Roster Test' } });
        fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), { target: { value: 'Pune' } });
        fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), { target: { value: '411001' } });
        fireEvent.change(screen.getByLabelText(/Target Delivery Date/i), { target: { value: '2027-02-01' } });

        await waitFor(() => expect(screen.getByTestId('mode3-private-roster')).toBeInTheDocument());
        await waitFor(() => expect(screen.getAllByTestId('procucev-v3-vendor')).toHaveLength(10));

        const privatePanel = screen.getByTestId('mode3-private-roster');
        expect(within(privatePanel).getByRole('button', { name: 'All (2)' })).toBeInTheDocument();
        expect(within(privatePanel).getByRole('button', { name: 'Matched (1)' })).toBeInTheDocument();
        expect(within(privatePanel).getByRole('button', { name: /Category Mismatch \(1\)/i })).toBeInTheDocument();
        expect(within(privatePanel).getByPlaceholderText('Search private suppliers by name, category, or contact info...')).toBeInTheDocument();
        expect(within(privatePanel).getByRole('button', { name: /Select All Matched/i })).toBeInTheDocument();
        expect(within(privatePanel).getByText('Score: 88%')).toBeInTheDocument();

        // Select one Procucev Network vendor first
        fireEvent.click(screen.getAllByTestId('procucev-v3-vendor')[0]);
        expect(screen.getByText('1 of 12 selected')).toBeInTheDocument();

        // Switch to Category Mismatch tab, verify Not Evaluated + Send Email button, and clear search
        fireEvent.click(within(privatePanel).getByRole('button', { name: /Category Mismatch \(1\)/i }));
        expect(within(privatePanel).getByText('Own Mismatch Paints Co')).toBeInTheDocument();
        expect(within(privatePanel).getByText('Not Evaluated')).toBeInTheDocument();
        expect(within(privatePanel).getByRole('button', { name: /Send Email to Update Category/i })).toBeInTheDocument();

        const searchInput = within(privatePanel).getByPlaceholderText('Search private suppliers by name, category, or contact info...');
        fireEvent.change(searchInput, { target: { value: 'Mismatch' } });
        fireEvent.change(searchInput, { target: { value: '' } });

        // Top Procucev Network Vendors stays completely untouched
        expect(screen.getByTestId('procucev-v3-counter')).toHaveTextContent('Showing 10 of 12 vendors');
        expect(screen.getByText('1 of 12 selected')).toBeInTheDocument();
        expect(screen.getAllByTestId('procucev-v3-vendor')[0]).toHaveAttribute('aria-pressed', 'true');

        // Switch back to Matched, select all matched, then Deselect All -> 0 private vendors selected
        fireEvent.click(within(privatePanel).getByRole('button', { name: 'Matched (1)' }));
        fireEvent.click(within(privatePanel).getByRole('button', { name: /Select All Matched/i }));
        expect(within(privatePanel).getByRole('button', { name: /Deselect All/i })).toBeInTheDocument();
        fireEvent.click(within(privatePanel).getByRole('button', { name: /Deselect All/i }));

        // Procucev selection still intact when private vendors are all unchecked
        expect(screen.getByText('1 of 12 selected')).toBeInTheDocument();

        // Dispatch with 0 private vendors and 1 Procucev Network vendor
        mockCreateRFQ.mockResolvedValueOnce({
          success: true,
          rfq: {
            id: 'rfq-m3-sep',
            rfqNumber: 'RFQ-M3-SEP',
            title: 'Mode 3 Private Roster Test',
            category: 'Engineering Spares - Mechanical',
            sourcingMode: 'mode_3',
            budget: 100000,
            status: 'Quotes Pending',
            assignedVendors: [{ id: 'proc-sep-1', name: 'Network Supplier 1', vendorCategory: 'Procucev Network' }],
            extractedEntities: [],
            createdAt: '2026-12-01T10:00:00Z',
          },
        });
        completeRFQFields();
        fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));
        await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalledTimes(1));
        const sentAssigned = (mockCreateRFQ.mock.calls[0][0] as any).assignedVendors || [];
        expect(sentAssigned.map((v: any) => v.id)).toEqual(['proc-sep-1']);
      } finally {
        global.fetch = realFetch;
        tokenSpy.mockRestore();
        sessionSpy.mockRestore();
      }
    });

    it('renders Mode 3 Procucev Network Evaluation Policy radio ONLY in Mode 3 and submits chosen value', async () => {
      mockCreateRFQ.mockClear();
      setEnableMode3(true);
      try {
        renderWizard();

        // Hidden in Modes 0, 1, and 2
        for (const mode of ['mode_0', 'mode_1', 'mode_2']) {
          fireEvent.click(screen.getByTestId(`mode-${mode}`));
          expect(screen.queryByTestId('mode3-dispatch-policy-section')).not.toBeInTheDocument();
        }

        // Visible inside Top Procucev Network Vendors panel in Mode 3, defaulting to Direct Send & Evaluate
        fireEvent.click(screen.getByTestId('mode-mode_3'));
        const procucevPanel = screen.getByTestId('procucev-v3-panel');
        const section = within(procucevPanel).getByTestId('mode3-dispatch-policy-section');
        const directRadio = within(section).getByDisplayValue('direct_send_and_evaluate') as HTMLInputElement;
        const evalFirstRadio = within(section).getByDisplayValue('evaluate_and_send') as HTMLInputElement;
        expect(directRadio.checked).toBe(true);
        expect(evalFirstRadio.checked).toBe(false);

        // Toggle to Evaluate & Send
        fireEvent.click(evalFirstRadio);
        expect(evalFirstRadio.checked).toBe(true);
        expect(directRadio.checked).toBe(false);

        const row = screen.getByPlaceholderText(MODAL.itemPlaceholder).closest('tr')!;
        fireEvent.change(within(row).getByPlaceholderText(MODAL.itemPlaceholder), { target: { value: 'Motor Assembly' } });
        fireEvent.change(within(row).getByPlaceholderText(MODAL.qtyPlaceholder), { target: { value: '3' } });
        fireEvent.change(within(row).getByPlaceholderText(MODAL.unitPlaceholder), { target: { value: 'Nos' } });
        const [majorSelect] = within(row).getAllByRole('combobox') as HTMLSelectElement[];
        fireEvent.change(majorSelect, { target: { value: 'All Categories' } });
        fireEvent.change(screen.getByPlaceholderText(MODAL.titlePlaceholder), { target: { value: 'Mode 3 Policy Submit' } });
        fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryLocationPlaceholder), { target: { value: 'Pune Plant' } });
        fireEvent.change(screen.getByPlaceholderText(MODAL.deliveryPincodePlaceholder), { target: { value: '411001' } });
        fireEvent.change(screen.getByLabelText(/Target Delivery Date/i), { target: { value: '2027-06-01' } });

        mockCreateRFQ.mockResolvedValueOnce({
          success: true,
          rfq: {
            id: 'rfq-m3-pol',
            rfqNumber: 'RFQ-M3-POL',
            title: 'Mode 3 Policy Submit',
            category: 'All Categories',
            sourcingMode: 'mode_3',
            mode3ProcucevDispatchPolicy: 'evaluate_and_send',
            budget: 50000,
            status: 'Quotes Pending',
            assignedVendors: [],
            extractedEntities: [],
            createdAt: '2026-12-27T10:00:00Z',
          },
        });
        completeRFQFields();
        fireEvent.click(screen.getByRole('button', { name: /Create RFQ/i }));
        await waitFor(() => expect(mockCreateRFQ).toHaveBeenCalledTimes(1));
        expect((mockCreateRFQ.mock.calls[0][0] as any).mode3ProcucevDispatchPolicy).toBe('evaluate_and_send');
      } finally {
        setEnableMode3(false);
      }
    });
  });
});
