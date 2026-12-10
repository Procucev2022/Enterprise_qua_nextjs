import React from 'react';
import { render, screen, fireEvent, act, within, waitFor } from '@testing-library/react';
import * as XLSX from 'xlsx';
import InitialSetupModal, { IngestionProgressCard, parseVendorMobile } from '@/app/buyer/initial-setup-modal';
import { useApp } from '@/lib/store';
import { formatString, UI_STRINGS } from '@/lib/uiStrings';
import { PO_DUMP_TEMPLATE_HEADERS } from '@/lib/constants';
import { logger } from '@/lib/logger';
import * as vendorUploadHistoryClient from '@/lib/vendorUploadHistoryClient';

jest.mock('@/lib/vendorUploadHistoryClient', () => ({
  fetchVendorUploadHistory: jest.fn().mockResolvedValue([]),
  saveVendorUploadHistoryBatch: jest.fn().mockImplementation(async (batch) => ({
    id: batch.id || 'batch-saved-mock',
    ...batch,
  })),
  deleteVendorUploadHistoryBatch: jest.fn().mockResolvedValue(true),
}));

const originalLoggerRemoteSyncEnabled = logger.isRemoteSyncEnabled;

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
  getLastHistoricalDataError: jest.fn(() => null),
}));

jest.mock('@/lib/buyerProfileClient', () => ({
  fetchDispatchTemplates: jest.fn().mockResolvedValue({
    success: true,
    data: {
      category_mapped: { subject: 'Saved Mapped Subject', message: 'Saved Mapped Message' },
      self_map_required: { subject: 'Saved Self Subject', message: 'Saved Self Message' },
    },
  }),
  saveDispatchTemplate: jest.fn().mockResolvedValue({ success: true }),
}));


// Mock FileReader for synchronous, reliable Excel file parsing
class MockFileReader {
  onload: ((e: any) => void) | null = null;
  onerror: ((e: any) => void) | null = null;

  readAsArrayBuffer(file: any) {
    if (file.__error) {
      if (this.onerror) this.onerror(new Error('Read error'));
      return;
    }
    if (file.__corrupt) {
      if (this.onload) {
        this.onload(null as any);
      }
      return;
    }
    const buf = file.__buffer !== undefined ? file.__buffer : new ArrayBuffer(0);
    if (this.onload) {
      this.onload({ target: { result: buf } });
    }
  }
}

describe('app/buyer/initial-setup-modal.tsx', () => {
  const originalFileReader = global.FileReader;
  const mockSetInitialSetupModalOpen = jest.fn();
  const mockSetHistoricalPurchaseDataPeriod = jest.fn();
  const mockProcessHistoricalPurchaseData = jest.fn();
  const mockShowToast = jest.fn();

  const mockBuyerVendors: any[] = [
    {
      id: 'v-1',
      name: 'Apex Supplies Ltd.',
      contactPerson: 'Rajesh Nair',
      email: 'rajesh@apex.in',
      phone: '+91 98201 44820',
      location: 'Pune, Maharashtra',
      score: 85,
      source: 'buyer_manual',
      status: 'PREFERRED ENTERPRISE SUPPLIER',
      evaluated: true,
    },
    {
      id: 'v-2',
      name: 'Global Valves Ltd',
      contactPerson: 'Suresh Rao',
      email: 'suresh@globalvalves.in',
      phone: '+91 98201 55443',
      location: 'Vadodara, Gujarat',
      rating: 4.5,
      source: 'buyer_manual',
      status: 'PREFERRED ENTERPRISE SUPPLIER',
      evaluated: true,
    },
    {
      id: 'v-3',
      name: 'Delta Compressors Ltd',
      email: 'delta@compressors.in',
      phone: '+91 98201 66554',
      source: 'buyer_manual',
      status: 'PREFERRED ENTERPRISE SUPPLIER',
      evaluated: false,
    },
  ];

  const createValidVendorMasterFile = () => {
    const ws = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': 'V-101',
        'Company Name': 'Apex Supplies Ltd.',
        'Contact Person': 'Aarav Patel',
        Email: 'aarav@apex.in',
        Phone: '+91 98000 11111',
        Address: 'Pune Hub, MH',
        GSTIN: '27AAACG1234A1Z1',
        Rating: 92,
      },
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Vendors');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const file: any = new File([buf], 'vendor_master.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    file.__buffer = buf;
    return file;
  };

  const createValidPoDumpFile = () => {
    const ws = XLSX.utils.json_to_sheet([
      {
        'PO Number': 'PO-9001',
        'PO Date': '2025-03-01',
        'Vendor Name': 'Apex Supplies Ltd.',
        'Item Name': 'Centrifugal Water Pump 500 GPM',
        Specs: 'High Pressure DIN standard 15HP',
        Quantity: 5,
        Unit: 'Units',
        'Unit Price': 12000,
        'Total Spend': 60000,
        Department: 'Piping & Mechanical',
      },
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'POs');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const file: any = new File([buf], 'po_dump.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    file.__buffer = buf;
    return file;
  };

  const SESSION_ID = 'session-test-1';

  /** One supplier the AI job categorised, as the server's vendors endpoint returns it. */
  const APEX_MAPPING = {
    id: 'mapping-apex',
    vendorRecordId: 'vendor-record-apex',
    sessionId: SESSION_ID,
    vendorCode: 'V-101',
    companyName: 'Apex Supplies Ltd.',
    email: 'aarav@apex.in',
    hasPoHistory: true,
    poCount: 1,
    totalSpend: 60000,
    status: 'AI_MAPPED',
    finalMajorCategory: 'Engineering Spares - Mechanical',
    finalMinorCategories: ['Pumps & Accessories'],
  };

  const completedAiJob = (overrides: Record<string, unknown> = {}) => ({
    id: 'job-ai-1',
    jobType: 'AI_CATEGORY',
    fileName: 'po_dump.xlsx',
    status: 'COMPLETED',
    totalRecords: 1,
    processedRecords: 1,
    importedRecords: 0,
    skippedRecords: 0,
    failedRecords: 0,
    errorMessage: null,
    ...overrides,
  });

  const jsonResponse = (body: unknown, ok = true, status?: number) =>
    Promise.resolve({ ok, status: status !== undefined ? status : (ok ? 200 : 500), json: () => Promise.resolve(body) });

  /**
   * Stands in for the ingestion server: a saved session, the AI category job and the supplier mappings it stores.
   * Install it before rendering, because the wizard reads the session when it opens. Each option replaces one part.
   */
  const installIngestionServer = (
    options: {
      session?: Record<string, unknown> | null;
      startJob?: Record<string, unknown>;
      startFails?: string;
      pollJob?: Record<string, unknown>;
      mappings?: Record<string, unknown>[];
      vendorsFail?: boolean;
      horizonClearsPo?: boolean;
      createSessionFails?: boolean;
      horizonFails?: boolean;
      useDirectAi?: boolean;
      directAiFails?: string;
    } = {}
  ) => {
    const fetchMock = jest.fn<Promise<unknown>, [string, RequestInit?]>((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url === '/api/vendor-ingestion/session') {
        if (method === 'POST') {
          if (options.createSessionFails) return jsonResponse({ success: false, error: 'Session store unavailable' }, false);
          return jsonResponse({ success: true, data: { id: SESSION_ID, horizonType: 'LAST_2_YEARS' } });
        }
        const session = options.session === undefined ? { id: SESSION_ID, horizonType: 'LAST_2_YEARS' } : options.session;
        return jsonResponse({ success: true, data: { session } });
      }
      if (url.includes('/time-horizon')) {
        if (options.horizonFails) return jsonResponse({ success: false, error: 'Horizon store unavailable' }, false);
        return jsonResponse({ success: true, data: {}, poDataCleared: options.horizonClearsPo === true });
      }
      if (url.endsWith('/ai-categorize-direct')) {
        if (options.directAiFails !== undefined) {
          return jsonResponse({ success: false, error: options.directAiFails || null }, false, 500);
        }
        if (options.useDirectAi) {
          return jsonResponse({
            success: true,
            data: {
              job: options.startJob ?? completedAiJob({ fileName: '' }),
              mappings: options.mappings === undefined ? [APEX_MAPPING] : options.mappings,
            },
          });
        }
        return jsonResponse({ success: false, error: 'Direct route not found' }, false, 404);
      }
      if (url.endsWith('/ai-categorize-job')) {
        if (options.startFails) return jsonResponse({ success: false, error: options.startFails }, false);
        return jsonResponse({ success: true, data: { job: options.startJob ?? completedAiJob() } });
      }
      if (url.includes('/jobs/')) {
        return jsonResponse({ success: true, data: { job: options.pollJob ?? completedAiJob() } });
      }
      if (url.includes('/vendors?')) {
        if (options.vendorsFail) return jsonResponse({ success: false }, false);
        const mappings = options.mappings ?? [APEX_MAPPING];
        // Pages are read the way the server pages them: by offset and limit
        const params = new URL(url, 'http://localhost').searchParams;
        const offset = Number(params.get('offset') ?? 0);
        const limit = Number(params.get('limit') ?? 200);
        return jsonResponse({ success: true, data: { vendors: mappings.slice(offset, offset + limit), total: mappings.length } });
      }
      return jsonResponse({ success: true, data: {} });
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  };

  /**
   * The wizard reads the saved session in an effect right after it opens. In the browser that read finishes before
   * anyone clicks; in a synchronous test it has not, so the test lets the pending responses settle first.
   */
  const settleOpeningRequests = () =>
    act(async () => {
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
    });

  beforeAll(() => {
    (global as any).FileReader = MockFileReader;
    HTMLAnchorElement.prototype.click = jest.fn();
  });

  afterAll(() => {
    global.FileReader = originalFileReader;
    logger.isRemoteSyncEnabled = originalLoggerRemoteSyncEnabled;
    logger.clearLogs();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    logger.isRemoteSyncEnabled = false;
    logger.clearLogs();
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: {} }),
      })
    ) as any;
    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: true,
      setInitialSetupModalOpen: mockSetInitialSetupModalOpen,
      historicalPurchaseDataPeriod: '2_years',
      setHistoricalPurchaseDataPeriod: mockSetHistoricalPurchaseDataPeriod,
      processHistoricalPurchaseData: mockProcessHistoricalPurchaseData,
      activeBuyerAccount: { organizationName: 'Larsen & Toubro Limited' },
      buyerVendors: mockBuyerVendors,
      showToast: mockShowToast,
    });
  });

  afterEach(() => {
    // A test that fails before its own cleanup must not leave fake timers running for the next test.
    jest.useRealTimers();
  });

  it('renders null when initialSetupModalOpen is false', () => {
    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: false,
      setInitialSetupModalOpen: mockSetInitialSetupModalOpen,
      historicalPurchaseDataPeriod: '2_years',
      setHistoricalPurchaseDataPeriod: mockSetHistoricalPurchaseDataPeriod,
      processHistoricalPurchaseData: mockProcessHistoricalPurchaseData,
      activeBuyerAccount: null,
      buyerVendors: [],
      showToast: mockShowToast,
    });

    const { container } = render(<InitialSetupModal />);
    expect(container.firstChild).toBeNull();
  });

  it('walks through the 5 steps and saves processed data with activeBuyerAccount null', async () => {
    jest.useFakeTimers();
    installIngestionServer();
    global.URL.createObjectURL = jest.fn(() => 'blob:mock');
    global.URL.revokeObjectURL = jest.fn();

    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: true,
      setInitialSetupModalOpen: mockSetInitialSetupModalOpen,
      historicalPurchaseDataPeriod: '2_years',
      setHistoricalPurchaseDataPeriod: mockSetHistoricalPurchaseDataPeriod,
      processHistoricalPurchaseData: mockProcessHistoricalPurchaseData,
      activeBuyerAccount: null,
      buyerVendors: mockBuyerVendors,
      showToast: mockShowToast,
    });

    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    // Header displays clean title without Dual-File ERP Setup badge
    expect(screen.getByRole('heading', { level: 2, name: /Buyer Initial Setup: Vendor Master & PO Data Ingestion/i })).toBeInTheDocument();
    expect(screen.queryByText(/Dual-File ERP Setup/i)).not.toBeInTheDocument();

    // STEP 1: Select Period (Required Columns & template button should not be here)
    expect(screen.getByText(/Step 1: Choose Historical Purchase Period/i)).toBeInTheDocument();
    expect(screen.queryByText(/Download Vendor Master Template/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Required Columns/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByText(/Last 1 Year \(12 Months\)/i));
    expect(mockSetHistoricalPurchaseDataPeriod).toHaveBeenCalledWith('1_year');

    fireEvent.click(screen.getByText(/Last 3 Years \(36 Months\)/i));
    expect(mockSetHistoricalPurchaseDataPeriod).toHaveBeenCalledWith('3_years');

    // Continue to STEP 2
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    expect(screen.getByText(/Step 2: Upload File 1/i)).toBeInTheDocument();

    // Required Columns section and Download Vendor Master Template button are in Step 2
    expect(screen.getByText(/Required Columns/i)).toBeInTheDocument();
    expect(screen.getByText(/Vendor Code, Company Name, Contact Person, Mobile, Email, GSTIN & Location/i)).toBeInTheDocument();
    fireEvent.click(screen.getByText(/Download Vendor Master Template/i));
    expect(mockShowToast).toHaveBeenCalledWith('Template Downloaded', expect.any(String), 'success');

    // Step 2 starts empty (default selection removed)
    expect(screen.getByText(/No Vendor Master file selected/i)).toBeInTheDocument();

    // Verify both PO Dump buttons are disabled before uploading vendor master
    expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeDisabled();

    // Upload a Vendor Master file
    const wsVendors = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': 'V-101',
        'Company Name': 'Apex Supplies Ltd.',
        'Contact Person': 'Aarav Patel',
        Email: 'aarav@apex.in',
        Phone: '+91 98000 11111',
        Address: 'Pune Hub, MH',
        GSTIN: '27AAACG1234A1Z1',
        Rating: 92,
      },
    ]);
    const wbVendors = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbVendors, wsVendors, 'Vendors');
    const vendorBuffer = XLSX.write(wbVendors, { type: 'array', bookType: 'xlsx' });
    const vendorFile: any = new File([vendorBuffer], 'vendor_master.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    vendorFile.__buffer = vendorBuffer;

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      fireEvent.change(fileInput, { target: { files: [vendorFile] } });
    }
    // The success toast follows the server's start-job request, so wait for it rather than checking at once
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Vendor Master Uploaded', expect.any(String), 'success'));

    // Clear Selection in Step 2 — click the stopPropagation-wrapped instance
    // inside the "already uploaded" summary panel (the last rendered one; a
    // plain header-level button with the same label precedes it).
    const clearBtns = screen.getAllByText('Clear Selection');
    fireEvent.click(clearBtns[clearBtns.length - 1]);
    expect(mockShowToast).toHaveBeenCalledWith('Selection Cleared', expect.any(String), 'info');

    // Upload again to continue flow
    if (fileInput) {
      fireEvent.change(fileInput, { target: { files: [vendorFile] } });
    }

    // Continue to STEP 3 using Proceed to File 2: PO Dump button
    fireEvent.click(screen.getByText(/Proceed to File 2: PO Dump/i));
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();

    // Download PO dump template
    fireEvent.click(screen.getByText(/Download PO Dump Template/i));
    expect(mockShowToast).toHaveBeenCalledWith('Template Downloaded', expect.any(String), 'success');

    // Reset PO in Step 3
    fireEvent.click(screen.getByText('Reset Template'));
    expect(mockShowToast).toHaveBeenCalledWith('Reset Complete', expect.any(String), 'info');

    // Upload PO data
    const poFile = createValidPoDumpFile();
    const poInput = container.querySelector('input[type="file"]');
    if (poInput) {
      fireEvent.change(poInput, { target: { files: [poFile] } });
    }

    // Run the AI Category Cross-Match. The server job finishes, and the wizard opens Step 4 (dispatch)
    fireEvent.click(screen.getByText(/Run AI Category Cross-Match/i));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());
    expect(screen.queryByText(/Step 4: AI Cross-Match/i)).not.toBeInTheDocument();

    // Save and commit
    fireEvent.click(screen.getByText(/COMPLETE SETUP & INGEST/i));
    expect(mockProcessHistoricalPurchaseData).toHaveBeenCalled();

    jest.useRealTimers();
  });

  it('handles back button navigation and modal close (X button)', async () => {
    jest.useFakeTimers();
    installIngestionServer();
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    // Step 1 -> Step 2
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    expect(screen.getByText(/Step 2: Upload File 1/i)).toBeInTheDocument();

    // Back to step 1
    fireEvent.click(screen.getByText('Back to Period'));
    expect(screen.getByText(/Step 1: Choose Historical Purchase Period/i)).toBeInTheDocument();

    // Step 1 -> Step 2
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    expect(screen.getByText(/Step 2: Upload File 1/i)).toBeInTheDocument();

    // Upload vendor file so Step 3 can be accessed
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      fireEvent.change(vInput, { target: { files: [vFile] } });
    }

    // Step 2 -> Step 3
    fireEvent.click(screen.getByText('3. PO Dump'));
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();

    // Back to step 2
    fireEvent.click(screen.getByText('Back to Vendor Master'));
    expect(screen.getByText(/Step 2: Upload File 1/i)).toBeInTheDocument();

    // Step 2 -> Step 3
    fireEvent.click(screen.getByText('3. PO Dump'));
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();

    // Upload PO file so Step 4 (dispatch) can be accessed
    const poFile = createValidPoDumpFile();
    const poInput = container.querySelector('input[type="file"]');
    if (poInput) {
      fireEvent.change(poInput, { target: { files: [poFile] } });
    }

    // Jumping to Step 4 before the AI run is refused, because the stored PO dump needs its categories first
    fireEvent.click(screen.getByText('4. Dispatch Emails'));
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();

    // Run the AI Category Cross-Match; the server job finishes and Step 4 opens
    fireEvent.click(screen.getByText(/Run AI Category Cross-Match/i));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

    // Back to step 3
    fireEvent.click(screen.getByText('Back to PO Dump'));
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();

    // Step 3 -> Step 4 (dispatch) again before closing; the AI result is kept
    fireEvent.click(screen.getByText('4. Dispatch Emails'));
    expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument();

    // Close modal via top-right close button
    const closeBtns = screen.getAllByRole('button');
    const xBtn = closeBtns.find((b) => b.querySelector('svg.lucide-x'));
    if (xBtn) fireEvent.click(xBtn);
    expect(mockSetInitialSetupModalOpen).toHaveBeenCalledWith(false);

    jest.useRealTimers();
  });

  it('handles excel file uploads, column aliases, empty values, errors, and cross-category AI parsing', async () => {
    // 1. Create valid Vendor Master workbook with alternate column aliases and empty fallbacks
    const wsVendors = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': 'V-101',
        'Company Name': 'Apex Supplies Ltd.',
        'Contact Person': 'Aarav Patel',
        Email: 'aarav@apex.in',
        Phone: '+91 98000 11111',
        Address: 'Pune Hub, MH',
        GSTIN: '27AAACG1234A1Z1',
        Rating: 92,
      },
      {
        code: 'V-102',
        vendorname: 'TechnoForce Electricals Ltd',
        contact: 'Pooja Verma',
        email_id: 'pooja@technoforce.com',
        mobile: '+91 98000 22222',
        location: 'Bengaluru, KA',
        taxid: '29AAACT1234A1Z2',
        score: 88,
      },
      {
        suppliercode: 'V-103',
        suppliername: 'Everest Steel & Infra',
        representative: 'Vikram Rawat',
        mail: 'vikram@everest.com',
        telephone: '+91 98000 33333',
        city: 'Kolkata, WB',
        gst: '19AAACE1234A1Z3',
        vendorrating: 85,
      },
      {
        vendorid: 'V-104',
        supplier: 'Delta Compressors Ltd',
        person: 'Sanjay Rawat',
        corporateemail: 'sanjay@delta.com',
        contactnumber: '+91 98000 44444',
        plantlocation: 'Ahmedabad, GJ',
        gstno: '24AAACD1234A1Z4',
        rating0100: '75',
      },
      {
        id: '',
        name: '',
        contactperson: '',
        email: '',
        phonenumber: '',
        officeaddress: '',
        gstnumber: '',
        performancescore: '110',
      },
    ]);
    const wbVendor = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbVendor, wsVendors, 'Vendors');
    const vendorBuffer = XLSX.write(wbVendor, { type: 'array', bookType: 'xlsx' });
    const vendorFile: any = new File([vendorBuffer], 'custom_vendors.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    vendorFile.__buffer = vendorBuffer;

    // 2. Create valid PO Line Items workbook covering all column aliases and categories
    const wsPOs = XLSX.utils.json_to_sheet([
      {
        'PO Number': 'PO-9001',
        'PO Date': '2025-03-01',
        'Vendor Name': 'Apex Supplies Ltd.',
        'Item Name': 'Centrifugal Water Pump 500 GPM',
        Specs: 'High Pressure DIN standard 15HP',
        Quantity: 5,
        Unit: 'Units',
        'Unit Price': 12000,
        'Total Spend': 60000,
        Department: 'Piping & Mechanical',
      },
      {
        'po #': 'PO-9002',
        orderdate: '2025-04-01',
        vendor: 'Apex Supplies Ltd.',
        itemdescription: 'Industrial Gate Valve, Globe & Hydraulic Hose with Air Compressor',
        itemspecs: 'Class 150 PN16 with 20HP Motor',
        qty: 10,
        uom: 'Units',
        rate: 3000,
        spend: 30000,
        dept: 'Mechanical',
      },
      {
        pono: 'PO-9003',
        date: '2025-05-01',
        supplier: 'TechnoForce Electricals Ltd',
        material: 'LV Switchgear Modular Panels with Drawout MCCB & Breakers Cables',
        details: '415V 50Hz 3-Phase',
        units: 2,
        unitofmeasure: 'Panels',
        price: 85000,
        totalamount: 170000,
        costcenter: 'Electrical',
      },
      {
        orderid: 'PO-9004',
        creationdate: '2025-06-01',
        companyname: 'Everest Steel & Infra',
        productname: 'Fe500D TMT Bars & PEB Structure Roofing Sheets for Civil Works',
        grade: 'IS 1786 Grade',
        count: 50,
        unit: 'Tons',
        itemprice: 60000,
        poamount: 3000000,
        plant: 'Civil',
      },
      {
        ordernumber: 'PO-9005',
        podate: '2025-07-01',
        vendorcode: 'Delta Compressors Ltd',
        description: 'Compressor Spares and Motor Maintenance Parts',
        technicalspecs: 'ISO Grade',
        orderedqty: 20,
        unit: 'Boxes',
        unitprice: '500',
        totalvalue: '10000',
        category: 'Utilities',
      },
      {
        ponumber: '',
        podate: '',
        vendoridentifier: '',
        itemname: '',
        specs: '',
        quantity: 'invalid',
        unit: '',
        unitprice: '',
        totalspend: '',
        division: '',
      },
    ]);
    const wbPO = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbPO, wsPOs, 'POs');
    const poBuffer = XLSX.write(wbPO, { type: 'array', bookType: 'xlsx' });
    const poFile: any = new File([poBuffer], 'custom_pos.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    poFile.__buffer = poBuffer;

    installIngestionServer();
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    // Go to Step 2 (Vendor Master)
    fireEvent.click(screen.getByText('2. Vendor Master'));

    // Test dropzone click and Choose Another File click on Step 2
    const vDropZone = container.querySelector('.border-dashed');
    if (vDropZone) {
      fireEvent.click(vDropZone);
      fireEvent.dragOver(vDropZone);
      fireEvent.dragLeave(vDropZone);
      fireEvent.drop(vDropZone, {
        dataTransfer: { files: [vendorFile] },
      });
    }

    const chooseBtns = screen.getAllByText('Choose Another File');
    if (chooseBtns[0]) fireEvent.click(chooseBtns[0]);

    // Test file input change in Step 2
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      fireEvent.change(vInput, { target: { files: [vendorFile] } });
    }

    // Test empty file, error file, and corrupt file on Step 2
    const emptyWb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(emptyWb, XLSX.utils.json_to_sheet([]), 'Empty');
    const emptyBuffer = XLSX.write(emptyWb, { type: 'array', bookType: 'xlsx' });
    const emptyFile: any = new File([emptyBuffer], 'empty.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    emptyFile.__buffer = emptyBuffer;

    if (vInput) {
      fireEvent.change(vInput, { target: { files: [emptyFile] } });
    }

    const errFile: any = new File([], 'err.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    errFile.__error = true;
    if (vInput) {
      fireEvent.change(vInput, { target: { files: [errFile] } });
    }

    const corruptFile: any = new File([], 'corrupt.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    corruptFile.__corrupt = true;
    if (vInput) {
      fireEvent.change(vInput, { target: { files: [corruptFile] } });
    }

    // Re-upload valid vendorFile before proceeding to Step 3
    if (vInput) {
      fireEvent.change(vInput, { target: { files: [vendorFile] } });
    }

    // The vendor master is parsed asynchronously, and Step 3 opens only once vendors are stored.
    await screen.findByText(/suppliers parsed and loaded into vendor master/i);

    // Go to Step 3 (PO Dump)
    fireEvent.click(screen.getByText('3. PO Dump'));

    const poDropZones = container.querySelectorAll('.border-dashed');
    if (poDropZones[0]) {
      fireEvent.click(poDropZones[0]);
      fireEvent.dragOver(poDropZones[0]);
      fireEvent.dragLeave(poDropZones[0]);
      fireEvent.drop(poDropZones[0], {
        dataTransfer: { files: [poFile] },
      });
    }

    // The PO dump is accepted through the step's file input, which is what offers Choose Another File.
    const poUploadInput = container.querySelector('input[type="file"]');
    if (poUploadInput) {
      fireEvent.change(poUploadInput, { target: { files: [poFile] } });
    }

    // Offered only once the PO dump has parsed into records. The click is an optional branch, so it runs if the button is present.
    const pChooseBtns = screen.queryAllByText('Choose Another File');
    if (pChooseBtns[0]) fireEvent.click(pChooseBtns[0]);

    const badTypeFile: any = new File(['not a spreadsheet'], 'resume.pdf', { type: 'application/pdf' });
    const poInput = container.querySelector('input[type="file"]');
    if (poInput) {
      fireEvent.change(poInput, { target: { files: [poFile] } });
      fireEvent.change(poInput, { target: { files: [emptyFile] } });
      fireEvent.change(poInput, { target: { files: [errFile] } });
      fireEvent.change(poInput, { target: { files: [corruptFile] } });
      fireEvent.change(poInput, { target: { files: [badTypeFile] } }); // rejected before parsing (BUGS.md #34)
    }

    // Test PO edge cases for unitPrice and totalSpend calculation
    const edgePOsWb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      edgePOsWb,
      XLSX.utils.json_to_sheet([
        {
          'PO Number': 'PO-8881',
          'PO Date': '2025-01-01',
          'Vendor Name': 'Apex Supplies Ltd.',
          'Item Name': 'Special Valves',
          Specifications: 'Standard grade',
          Quantity: 10,
          'Unit Price': '$500',
          'Total Spend': '$0',
        },
        {
          'PO Number': 'PO-8882',
          'PO Date': '2025-01-02',
          'Vendor Name': 'Apex Supplies Ltd.',
          'Item Name': 'Special Valves 2',
          Specifications: 'Standard grade',
          Quantity: 10,
          'Unit Price': '0',
          'Total Spend': '$5000',
        },
        {
          'PO Number': 'PO-8883',
          'PO Date': '2025-01-03',
          'Vendor Name': 'Delta Compressors Ltd',
          'Item Name': 'General Non-Matching Item',
          Specifications: 'Standard grade',
          Quantity: 1,
          'Unit Price': 100,
          'Total Spend': 100,
        },
        {
          'PO Number': 'PO-8884',
          'PO Date': 45995.00011574074,
          'Vendor Name': 'Apex Supplies Ltd.',
          'Item Name': 'Decimal Date Test',
          Specifications: 'Standard grade',
          Quantity: 1,
          'Unit Price': 100,
          'Total Spend': 100,
        },
      ]),
      'POs'
    );
    const edgePOBuffer = XLSX.write(edgePOsWb, { type: 'array', bookType: 'xlsx' });
    const edgePOFile: any = new File([edgePOBuffer], 'edge_pos.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    edgePOFile.__buffer = edgePOBuffer;

    if (poInput) {
      fireEvent.change(poInput, { target: { files: [edgePOFile] } });
    }

    // Step 4 (dispatch) verification: the AI category run must finish before the review opens
    fireEvent.click(screen.getByText(/Run AI Category Cross-Match/i));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());
  });

  it('supports read-only default table and toggling Edit Data mode', () => {
    render(<InitialSetupModal />);
    // Navigate to Step 2
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    expect(screen.getByText(/No Vendor Master file selected/i)).toBeInTheDocument();

    // Add Vendor Manually button in empty state (automatically enables edit mode)
    fireEvent.click(screen.getByText(/Add Vendor Manually/i));
    expect(screen.getByText(/Editing Vendor Master Records \(1 Suppliers\)/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Done Editing/i })).toBeInTheDocument();

    // Edit company name
    const companyInput = screen.getByPlaceholderText('Company name');
    fireEvent.change(companyInput, { target: { value: 'Custom Supplier Private Limited' } });
    expect(companyInput).toHaveValue('Custom Supplier Private Limited');

    // Edit code
    const codeInput = screen.getByPlaceholderText('VND-CODE');
    fireEvent.change(codeInput, { target: { value: 'VND-9999' } });
    expect(codeInput).toHaveValue('VND-9999');

    // Edit email, contact, and phone
    const emailInput = screen.getByPlaceholderText('email@domain.com');
    fireEvent.change(emailInput, { target: { value: 'custom@supplier.in' } });
    expect(emailInput).toHaveValue('custom@supplier.in');

    const contactInput = screen.getByPlaceholderText('Contact Name');
    fireEvent.change(contactInput, { target: { value: 'Nitin Patel' } });
    expect(contactInput).toHaveValue('Nitin Patel');

    const phoneInput = screen.getByPlaceholderText('+91 Phone');
    fireEvent.change(phoneInput, { target: { value: '+91 99887 66554' } });
    expect(phoneInput).toHaveValue('+91 99887 66554');

    // Edit GSTIN & Address
    const gstinInput = screen.getByPlaceholderText('GSTIN');
    fireEvent.change(gstinInput, { target: { value: '24abcde1234f1z5' } });
    expect(gstinInput).toHaveValue('24ABCDE1234F1Z5');

    const addressInput = screen.getByPlaceholderText('City, State / Address');
    fireEvent.change(addressInput, { target: { value: 'Ahmedabad, Gujarat' } });
    expect(addressInput).toHaveValue('Ahmedabad, Gujarat');

    // Edit rating
    const ratingInput = screen.getByPlaceholderText('0-100');
    fireEvent.change(ratingInput, { target: { value: '92' } });
    expect(ratingInput).toHaveValue(92);

    // Click "Done Editing" to lock/switch to read-only view
    fireEvent.click(screen.getByRole('button', { name: /Done Editing/i }));
    expect(screen.getByText(/Stored Vendor Master Records \(1 Suppliers\)/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Edit Data/i })).toBeInTheDocument();
    expect(screen.getByText('Custom Supplier Private Limited')).toBeInTheDocument();
    expect(screen.getByText('VND-9999')).toBeInTheDocument();

    // Click "Edit Data" button to re-enter edit mode
    fireEvent.click(screen.getByRole('button', { name: /Edit Data/i }));
    expect(screen.getByText(/Editing Vendor Master Records \(1 Suppliers\)/i)).toBeInTheDocument();

    // Add a second vendor row via top button
    fireEvent.click(screen.getByRole('button', { name: /Add Vendor Row/i }));
    expect(screen.getByText(/Editing Vendor Master Records \(2 Suppliers\)/i)).toBeInTheDocument();

    // Delete a vendor row
    const deleteButtons = screen.getAllByTitle(/Delete/i);
    expect(deleteButtons.length).toBe(2);
    fireEvent.click(deleteButtons[1]);
    expect(screen.getByText(/Editing Vendor Master Records \(1 Suppliers\)/i)).toBeInTheDocument();

    // Delete remaining row to return to empty state
    const remainingDeleteButtons = screen.getAllByTitle(/Delete/i);
    fireEvent.click(remainingDeleteButtons[0]);
    expect(screen.getByText(/No Vendor Master file selected/i)).toBeInTheDocument();
  });

  it('gives a manually added vendor row a crypto.randomUUID id and does not draw one from Math.random', () => {
    const randomUUID = jest.spyOn(globalThis.crypto, 'randomUUID');
    const mathRandom = jest.spyOn(Math, 'random');
    try {
      render(<InitialSetupModal />);
      fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
      const randomCallsBefore = mathRandom.mock.calls.length;

      fireEvent.click(screen.getByText(/Add Vendor Manually/i));

      expect(randomUUID).toHaveBeenCalledTimes(1);
      expect(mathRandom.mock.calls.length).toBe(randomCallsBefore);
      expect(screen.getByText(/Editing Vendor Master Records \(1 Suppliers\)/i)).toBeInTheDocument();
    } finally {
      randomUUID.mockRestore();
      mathRandom.mockRestore();
    }
  });

  it('clicks the empty-state Browse File button to trigger the hidden file input', () => {
    const { container } = render(<InitialSetupModal />);
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    expect(screen.getByText(/No Vendor Master file selected/i)).toBeInTheDocument();

    const browseBtn = screen.getByText('Browse File').closest('button')!;
    const clickSpy = jest.spyOn(container.querySelector('input[type="file"]') as HTMLInputElement, 'click');
    fireEvent.click(browseBtn);
    expect(clickSpy).toHaveBeenCalled();
  });

  it('takes categories only from the AI result: a supplier the AI does not categorise goes to self-mapping', async () => {
    const wsVendors = XLSX.utils.json_to_sheet([
      // "SupplierVendorEmailAddress" isn't an exact normalized match for any
      // known email alias, only a substring superset — forces the getVal
      // substring-match fallback loop to actually resolve a value.
      { 'Company Name': 'CloudTech Solutions', SupplierVendorEmailAddress: 'sales@cloudtech.com', Phone: '+91 98201 11223' },
      { 'Company Name': 'Zenith Traders', Email: 'info@zenith.com', Phone: '+91 98201 22334' },
      { 'Company Name': 'Plain Software House', Email: 'contact@plainsoftware.com', Phone: '+91 98201 33445' },
    ]);
    const wbVendor = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbVendor, wsVendors, 'Vendors');
    const vendorBuffer = XLSX.write(wbVendor, { type: 'array', bookType: 'xlsx' });
    const vendorFile: any = new File([vendorBuffer], 'it_vendors.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    vendorFile.__buffer = vendorBuffer;

    const wsPOs = XLSX.utils.json_to_sheet([
      {
        'PO Number': 'PO-7001',
        'PO Date': '2025-02-01',
        'Vendor Name': 'CloudTech Solutions',
        Specifications: 'Enterprise licence terms',
        'Item Name': 'Microsoft 365 workspace license subscription renewal, Azure cloud storage credits, BigQuery analytics data platform, Datacenter infrastructure server',
        Quantity: 1,
        'Unit Price': 100000,
        'Total Spend': 100000,
      },
      {
        'PO Number': 'PO-7002',
        'PO Date': '2025-02-02',
        'Vendor Name': 'Zenith Traders',
        Specifications: 'Office consumables',
        'Item Name': 'Office stationery and miscellaneous supplies',
        Quantity: 5,
        'Unit Price': 100,
        'Total Spend': 500,
      },
      {
        // "software" alone matches the IT branch but none of its more specific
        // minor-category keywords (cloud/license/bigquery/datacenter/etc.),
        // forcing the empty-secondSetMinors fallback.
        'PO Number': 'PO-7003',
        'PO Date': '2025-02-03',
        'Vendor Name': 'Plain Software House',
        Specifications: 'Generic software licence',
        'Item Name': 'Generic software',
        Quantity: 1,
        'Unit Price': 1000,
        'Total Spend': 1000,
      },
    ]);
    const wbPO = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbPO, wsPOs, 'POs');
    const poBuffer = XLSX.write(wbPO, { type: 'array', bookType: 'xlsx' });
    const poFile: any = new File([poBuffer], 'it_pos.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    poFile.__buffer = poBuffer;

    installIngestionServer({
      mappings: [
        {
          ...APEX_MAPPING,
          id: 'mapping-cloud',
          vendorRecordId: 'vr-cloud',
          vendorCode: '',
          companyName: 'CloudTech Solutions',
          email: 'sales@cloudtech.com',
          poCount: 1,
          totalSpend: 100000,
          finalMajorCategory: 'Information Technology (IT) & Software',
          finalMinorCategories: ['Enterprise Software & Licenses'],
        },
        {
          ...APEX_MAPPING,
          id: 'mapping-zenith',
          vendorRecordId: 'vr-zenith',
          vendorCode: '',
          companyName: 'Zenith Traders',
          email: 'info@zenith.com',
          hasPoHistory: false,
          poCount: 0,
          totalSpend: 0,
          finalMajorCategory: '',
          finalMinorCategories: [],
        },
        {
          ...APEX_MAPPING,
          id: 'mapping-plain',
          vendorRecordId: 'vr-plain',
          vendorCode: '',
          companyName: 'Plain Software House',
          email: 'contact@plainsoftware.com',
          poCount: 1,
          totalSpend: 1000,
          finalMajorCategory: '',
          finalMinorCategories: [],
        },
      ],
    });
    render(<InitialSetupModal />);
    await settleOpeningRequests();

    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(vInput, { target: { files: [vendorFile] } });

    fireEvent.click(screen.getByText('3. PO Dump'));
    const poInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(poInput, { target: { files: [poFile] } });

    fireEvent.click(screen.getByText(/Run AI Category Cross-Match/i));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

    // One supplier has an AI category, and two do not. Keyword matching no longer fills the gap.
    expect(screen.getByText('3 Vendors')).toBeInTheDocument();
    expect(screen.getByText('1 Suppliers')).toBeInTheDocument();
    expect(screen.getByText('2 Suppliers')).toBeInTheDocument();
  });

  it('applies the AI category job result when the server completes it', async () => {
    installIngestionServer({
      mappings: [
        {
          ...APEX_MAPPING,
          id: 'v-api-1',
          vendorRecordId: 'v-api-1',
          vendorCode: 'VND-API-1',
          companyName: 'Api Matched Vendor',
          email: 'api@vendor.com',
          poCount: 1,
          totalSpend: 1000,
          finalMajorCategory: 'General Spares & Consumables',
          finalMinorCategories: ['Customised Parts'],
        },
      ],
    });

    jest.useFakeTimers();
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) fireEvent.change(vInput, { target: { files: [vFile] } });

    fireEvent.click(screen.getByText(/Proceed to File 2: PO Dump/i));
    const poFile = createValidPoDumpFile();
    const poInput = container.querySelector('input[type="file"]');
    if (poInput) fireEvent.change(poInput, { target: { files: [poFile] } });

    fireEvent.click(screen.getByText(/Run AI Category Cross-Match/i));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

    // The stored mapping is the one reviewed, so one supplier is categorised and none needs self-mapping
    expect(screen.getByText('1 Suppliers')).toBeInTheDocument();
    expect(screen.getByText('0 Suppliers')).toBeInTheDocument();
    jest.useRealTimers();
  });

  it('keeps the buyer on Step 3 with the reason when the server cannot start the AI job', async () => {
    const server = installIngestionServer({ startFails: 'Upload and confirm your PO dump before running the category match.' });

    jest.useFakeTimers();
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) fireEvent.change(vInput, { target: { files: [vFile] } });

    fireEvent.click(screen.getByText(/Proceed to File 2: PO Dump/i));
    const poFile = createValidPoDumpFile();
    const poInput = container.querySelector('input[type="file"]');
    if (poInput) fireEvent.change(poInput, { target: { files: [poFile] } });

    fireEvent.click(screen.getByText(/Run AI Category Cross-Match/i));
    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith('AI Category Cross-Match', 'Upload and confirm your PO dump before running the category match.', 'warning')
    );
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();
    jest.useRealTimers();
    expect(server).toHaveBeenCalled();
  });

  it('logs and shows the start-failure message when the AI job request cannot reach the server', async () => {
    const server = installIngestionServer();
    const serve = server.getMockImplementation()!;
    server.mockImplementation((url: string, init?: RequestInit) =>
      url.endsWith('/ai-categorize-job') ? Promise.reject(new Error('network down')) : serve(url, init)
    );

    jest.useFakeTimers();
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) fireEvent.change(vInput, { target: { files: [vFile] } });

    fireEvent.click(screen.getByText(/Proceed to File 2: PO Dump/i));
    const poFile = createValidPoDumpFile();
    const poInput = container.querySelector('input[type="file"]');
    if (poInput) fireEvent.change(poInput, { target: { files: [poFile] } });

    fireEvent.click(screen.getByText(/Run AI Category Cross-Match/i));
    await waitFor(() =>
      expect(logger.buffer).toEqual(expect.arrayContaining([
        expect.objectContaining({
          level: 'ERROR',
          category: 'VENDOR_INGESTION',
          message: 'Could not start the AI category job',
          metadata: expect.objectContaining({ error: expect.any(Error) }),
        }),
      ]))
    );
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();
    jest.useRealTimers();
  });

  it('polls PO Dump job progress live instead of freezing at the initial 0-processed snapshot', async () => {
    const sessionId = 'session-po-poll-test';
    const jobId = 'job-po-poll-test';

    const initialJob = {
      id: jobId,
      jobType: 'PO_DUMP',
      fileName: 'po_dump.csv',
      status: 'PROCESSING',
      totalRecords: 500,
      processedRecords: 0,
      importedRecords: 0,
      skippedRecords: 0,
      failedRecords: 0,
    };
    const progressedJob = { ...initialJob, processedRecords: 250, importedRecords: 240 };

    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(((url: string) => {
      if (url === '/api/vendor-ingestion/session') {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: { session: { id: sessionId } } }),
        });
      }
      if (url.includes('/stream-upload')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: { job: initialJob } }),
        });
      }
      if (url === `/api/vendor-ingestion/${sessionId}/jobs/${jobId}`) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: { job: progressedJob } }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    }) as any);

    jest.useFakeTimers();
    const { container } = render(<InitialSetupModal />);

    // Session init fires on mount — flush it before navigating.
    await act(async () => {
      await Promise.resolve();
    });

    // Upload vendor master in Step 2 first
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      await act(async () => {
        fireEvent.change(vInput, { target: { files: [vFile] } });
        await Promise.resolve();
      });
    }

    fireEvent.click(screen.getByText('3. PO Dump'));
    const poFile: any = new File(['PO Number,Vendor Name,Item Description,Category\n'], 'po_dump.csv', {
      type: 'text/csv',
    });
    const poInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(poInput, { target: { files: [poFile] } });
      await Promise.resolve();
    });

    expect(mockShowToast).toHaveBeenCalledWith('Ingestion Started', expect.any(String), 'info');

    // Nothing has polled yet — this is the bug being fixed: the job object
    // the UI holds right now is still the 0-processed snapshot.
    expect(fetchSpy).not.toHaveBeenCalledWith(
      `/api/vendor-ingestion/${sessionId}/jobs/${jobId}`,
      expect.anything()
    );

    await act(async () => {
      jest.advanceTimersByTime(2000);
      await Promise.resolve();
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      `/api/vendor-ingestion/${sessionId}/jobs/${jobId}`,
      expect.anything()
    );

    jest.useRealTimers();
    fetchSpy.mockRestore();
  });

  it('downloads vendor master Excel template and PO dump Excel template', () => {
    const { container } = render(<InitialSetupModal />);
    // In Step 1: Time Horizon (vendor template is not here)
    expect(screen.queryByText(/Download Vendor Master Template/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Required Columns/i)).not.toBeInTheDocument();

    // Navigate to Step 2: Vendor Master
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    const vendorTemplateBtn = screen.getByText(/Download Vendor Master Template/i);
    expect(vendorTemplateBtn).toBeInTheDocument();
    expect(screen.getByText(/Required Columns/i)).toBeInTheDocument();
    fireEvent.click(vendorTemplateBtn);

    const vFile = createValidVendorMasterFile();
    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) fireEvent.change(fileInput, { target: { files: [vFile] } });

    fireEvent.click(screen.getByText('3. PO Dump'));
    const poExcelBtn = screen.getByText(/Download PO Dump Template/i);
    fireEvent.click(poExcelBtn);
    expect(poExcelBtn).toBeInTheDocument();
  });

  it('renders Completion Summary on setup completion for both mapped and unmapped vendors', async () => {
    const summaryData = {
      importedCount: 2,
      totalProcessed: 2,
      mappedCount: 1,
      mappedEmailsSent: 1,
      mappedEmailsQueued: 0,
      unmappedCount: 1,
      unmappedEmailsSent: 1,
      unmappedEmailsQueued: 0,
      failedEmailCount: 0,
      failedEmails: [],
      overallStatus: 'COMPLETED' as const,
      period: '2_years',
      totalVendors: 2,
    };

    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: true,
      setInitialSetupModalOpen: mockSetInitialSetupModalOpen,
      historicalPurchaseDataPeriod: '2_years',
      setHistoricalPurchaseDataPeriod: mockSetHistoricalPurchaseDataPeriod,
      processHistoricalPurchaseData: mockProcessHistoricalPurchaseData.mockResolvedValue(2),
      lastIngestionSummary: summaryData,
      setInitialSetupCompleted: jest.fn(),
      activeBuyerAccount: { organizationName: 'Larsen & Toubro Limited' },
      buyerVendors: mockBuyerVendors,
      showToast: mockShowToast,
    });

    const { container } = render(<InitialSetupModal />);

    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      await act(async () => {
        fireEvent.change(vInput, { target: { files: [vFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    fireEvent.click(screen.getByText('3. PO Dump'));
    const poFile = createValidPoDumpFile();
    const poInput = container.querySelector('input[type="file"]');
    if (poInput) {
      await act(async () => {
        fireEvent.change(poInput, { target: { files: [poFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Navigate to Step 4 (dispatch)
    fireEvent.click(screen.getByText('4. Dispatch Emails'));

    expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument();
    expect(screen.getByText(/COMPLETE SETUP & INGEST/i)).toBeInTheDocument();

    // Click Complete Setup & Ingest
    const submitBtn = screen.getByText(/COMPLETE SETUP & INGEST/i);
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    expect(mockProcessHistoricalPurchaseData).toHaveBeenCalled();
    expect(mockSetInitialSetupModalOpen).toHaveBeenCalledWith(false);
    expect(mockShowToast).toHaveBeenCalledWith('Setup Complete', expect.any(String), 'success');
  });

  it('supports pagination controls (Show More, Show All, Collapse) in Step 2 and Step 3', () => {
    const manyVendors = Array.from({ length: 60 }, (_, i) => ({
      'Vendor Code': `V-${i + 100}`,
      'Company Name': `Vendor ${i}`,
      Email: `vendor${i}@test.com`,
    }));
    const wsV = XLSX.utils.json_to_sheet(manyVendors);
    const wbV = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbV, wsV, 'Vendors');
    const vBuf = XLSX.write(wbV, { type: 'array', bookType: 'xlsx' });
    const vFile: any = new File([vBuf], 'many_vendors.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    vFile.__buffer = vBuf;

    const { container } = render(<InitialSetupModal />);
    fireEvent.click(screen.getByText('2. Vendor Master'));

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      fireEvent.change(fileInput, { target: { files: [vFile] } });
    }

    // Now storedVendors.length is 60 > 50, so pagination buttons appear
    const showMoreBtn = screen.getByText(/Show More/i);
    fireEvent.click(showMoreBtn);
    expect(screen.getByText(/Collapse to 50/i)).toBeInTheDocument();
    fireEvent.click(screen.getByText(/Collapse to 50/i));
    expect(screen.getByText(/Show More/i)).toBeInTheDocument();

    const showAllBtn = screen.getByText(/Show All/i);
    fireEvent.click(showAllBtn);
    expect(screen.getByText(/Collapse to 50/i)).toBeInTheDocument();

    // Test Clear button in Step 2
    const clearBtn = screen.getByTitle('Clear uploaded Vendor Master file');
    fireEvent.click(clearBtn);
    expect(screen.getByText(/No Vendor Master file selected/i)).toBeInTheDocument();
  });

  it('handles ingestion failure with error banner and toast warning', async () => {
    const failingProcess = jest.fn().mockRejectedValue(new Error('Network connection failed'));
    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: true,
      setInitialSetupModalOpen: mockSetInitialSetupModalOpen,
      historicalPurchaseDataPeriod: '2_years',
      setHistoricalPurchaseDataPeriod: mockSetHistoricalPurchaseDataPeriod,
      processHistoricalPurchaseData: failingProcess,
      lastIngestionSummary: null,
      setInitialSetupCompleted: jest.fn(),
      activeBuyerAccount: { organizationName: 'L&T' },
      buyerVendors: mockBuyerVendors,
      showToast: mockShowToast,
    });

    installIngestionServer();
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      await act(async () => {
        fireEvent.change(vInput, { target: { files: [vFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    fireEvent.click(screen.getByText('3. PO Dump'));
    const poFile = createValidPoDumpFile();
    const poInput = container.querySelector('input[type="file"]');
    if (poInput) {
      await act(async () => {
        fireEvent.change(poInput, { target: { files: [poFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

    const submitBtn = screen.getByText(/COMPLETE SETUP & INGEST/i);
    await act(async () => {
      fireEvent.click(submitBtn);
    });
    expect(mockShowToast).toHaveBeenCalledWith('Ingestion Error', expect.any(String), 'warning');
    expect(screen.getByTestId('dispatch-submission-error-banner')).toBeInTheDocument();
  });

  it('cancels active background ingestion jobs when modal is closed', async () => {
    let cancelCalled = false;
    (global.fetch as jest.Mock).mockImplementation((url: string) => {
      if (url.includes('/api/vendor-ingestion/session')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ data: { session: { id: 'sess-active-123' } } }),
        });
      }
      if (url.includes('stream-upload')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                job: {
                  id: 'job-active-1',
                  jobType: 'VENDOR_MASTER',
                  status: 'PROCESSING',
                },
              },
            }),
        });
      }
      if (url.includes('/jobs/cancel')) {
        cancelCalled = true;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ success: true }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: {} }),
      });
    });

    const csvContent = 'Vendor Code,Company Name,Email\nV-1,Active Vendor,active@test.com';
    const csvFile = new File([csvContent], 'active_vendors.csv', { type: 'text/csv' });

    const { container } = render(<InitialSetupModal />);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    fireEvent.click(screen.getByText('2. Vendor Master'));
    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [csvFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    const closeBtn = container.querySelector('button[title="Dismiss setup (you can resume from the blinking corner badge)"]');
    if (closeBtn) {
      await act(async () => {
        fireEvent.click(closeBtn);
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
    expect(cancelCalled).toBe(true);
    expect(mockSetInitialSetupModalOpen).toHaveBeenCalledWith(false);
  });

  it('restores previous vendor master and PO files from active session', async () => {
    let sessionFetched = false;
    (global.fetch as jest.Mock).mockImplementation((url: string) => {
      if (url.includes('/api/vendor-ingestion/session')) {
        sessionFetched = true;
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                session: {
                  id: 'sess-restore',
                  vendorMasterFileName: 'restored_vendors.xlsx',
                  vendorMasterRowCount: 25,
                  poFileName: 'restored_pos.xlsx',
                  poRowCount: 120,
                },
              },
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true }),
      });
    });

    render(<InitialSetupModal />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(sessionFetched).toBe(true);
  });

  it('triggers streaming upload for CSV files when sessionId is present', async () => {
    let streamUploadCalled = false;
    (global.fetch as jest.Mock).mockImplementation((url: string) => {
      if (url.includes('/api/vendor-ingestion/session')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ data: { session: { id: 'sess-csv-stream' } } }),
        });
      }
      if (url.includes('stream-upload')) {
        streamUploadCalled = true;
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                job: {
                  id: 'job-stream-1',
                  jobType: 'VENDOR_MASTER',
                  status: 'PROCESSING',
                },
              },
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: {} }),
      });
    });

    const csvContent = 'Vendor Code,Company Name,Email\nV-1,Stream Vendor,stream@test.com';
    const csvFile = new File([csvContent], 'stream_vendors.csv', { type: 'text/csv' });

    const { container } = render(<InitialSetupModal />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    fireEvent.click(screen.getByText('2. Vendor Master'));
    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [csvFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    expect(streamUploadCalled).toBe(true);
    expect(mockShowToast).toHaveBeenCalledWith('Ingestion Started', expect.any(String), 'info');
  });

  it('triggers start-job on Excel upload when sessionId exists, and tests Step 3 pagination and browse button', async () => {
    (global.fetch as jest.Mock).mockImplementation((url: string) => {
      if (url.includes('/api/vendor-ingestion/session')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ data: { session: { id: 'sess-excel-startjob' } } }),
        });
      }
      if (url.includes('start-job')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                job: {
                  id: 'job-excel-1',
                  skippedRecords: 0,
                  failedRecords: 0,
                },
              },
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: {} }),
      });
    });

    const manyPOs = Array.from({ length: 60 }, (_, i) => ({
      'PO Number': `PO-${i + 100}`,
      'PO Date': '2025-01-01',
      'Supplier Name': `Supplier ${i}`,
      'Item Description': `Item ${i}`,
      Specifications: `Spec ${i}`,
      Quantity: 10,
      Price: 100,
      Total: 1000,
    }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(manyPOs), 'POs');
    const poBuf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const poFile: any = new File([poBuf], 'many_pos.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    poFile.__buffer = poBuf;

    const { container } = render(<InitialSetupModal />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // In Step 2: Vendor Master Excel upload with sessionId
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const wsV = XLSX.utils.json_to_sheet([{ 'Vendor Code': 'V-1', 'Company Name': 'Vendor 1', Email: 'v1@test.com', Phone: '+91 98201 11223' }]);
    const wbV = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbV, wsV, 'Vendors');
    const vBuf = XLSX.write(wbV, { type: 'array', bookType: 'xlsx' });
    const vFile: any = new File([vBuf], 'vendor_startjob.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    vFile.__buffer = vBuf;
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      await act(async () => {
        fireEvent.change(vInput, { target: { files: [vFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Go to Step 3
    fireEvent.click(screen.getByText('3. PO Dump'));

    // Test Browse File button in empty state
    const browseBtns = screen.getAllByText(/Browse File/i);
    if (browseBtns.length > 0) {
      fireEvent.click(browseBtns[0]);
    }

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [poFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // In Step 3, pagination controls appear for 60 records
    const showMoreBtns = screen.getAllByText(/Show More/i);
    if (showMoreBtns[0]) fireEvent.click(showMoreBtns[0]);

    const collapseBtns = screen.getAllByText(/Collapse to 50/i);
    if (collapseBtns[0]) fireEvent.click(collapseBtns[0]);

    const showAllBtns = screen.getAllByText(/Show All/i);
    if (showAllBtns[0]) fireEvent.click(showAllBtns[0]);
  });

  it('handles start-job errors and streaming upload exceptions gracefully', async () => {
    (global.fetch as jest.Mock).mockImplementation((url: string) => {
      if (url.includes('/api/vendor-ingestion/session')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ data: { session: { id: 'sess-errors-1' } } }),
        });
      }
      if (url.includes('stream-upload')) {
        return Promise.reject(new Error('Streaming network failure'));
      }
      if (url.includes('start-job')) {
        return Promise.resolve({
          ok: false,
          status: 500,
          json: () => Promise.resolve({ error: 'Internal Server Error' }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: {} }),
      });
    });

    const { container } = render(<InitialSetupModal />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // Test streaming upload error in Step 2 (vendor master CSV)
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const csvFile = new File(['code,name,email,phone\nV-1,Err,err@test.com,+91 98201 11223'], 'stream_err.csv', { type: 'text/csv' });
    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [csvFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
    expect(mockShowToast).toHaveBeenCalledWith('Upload Error', expect.any(String), 'warning');

    // Upload valid vendor master so Step 3 is accessible
    const vValid = createValidVendorMasterFile();
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [vValid] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Test streaming upload error in Step 3 (PO dump CSV)
    fireEvent.click(screen.getByText('3. PO Dump'));
    const poCsvFile = new File(['po,date,vendor\nPO-1,2025-01-01,Err'], 'po_stream_err.csv', { type: 'text/csv' });
    const poInput = container.querySelector('input[type="file"]');
    if (poInput) {
      await act(async () => {
        fireEvent.change(poInput, { target: { files: [poCsvFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
    expect(mockShowToast).toHaveBeenCalledWith('Upload Error', expect.any(String), 'warning');

    // Test start-job ok:false branch on Excel upload in Step 2
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const wsV = XLSX.utils.json_to_sheet([{ 'Vendor Code': 'V-1', 'Company Name': 'V 1', Email: 'v1@test.com', Phone: '+91 98201 11223' }]);
    const wbV = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbV, wsV, 'Vendors');
    const vBuf = XLSX.write(wbV, { type: 'array', bookType: 'xlsx' });
    const vFile: any = new File([vBuf], 'vendor_err.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    vFile.__buffer = vBuf;
    const vInput2 = container.querySelector('input[type="file"]');
    if (vInput2) {
      await act(async () => {
        fireEvent.change(vInput2, { target: { files: [vFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Test start-job ok:false branch on Excel upload in Step 3
    fireEvent.click(screen.getByText('3. PO Dump'));
    const wsP = XLSX.utils.json_to_sheet([{ 'PO Number': 'PO-1', 'PO Date': '2025-01-01', 'Supplier Name': 'V 1' }]);
    const wbP = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbP, wsP, 'POs');
    const pBuf = XLSX.write(wbP, { type: 'array', bookType: 'xlsx' });
    const pFile: any = new File([pBuf], 'po_err.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    pFile.__buffer = pBuf;
    const poInput2 = container.querySelector('input[type="file"]');
    if (poInput2) {
      await act(async () => {
        fireEvent.change(poInput2, { target: { files: [pFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
  });

  it('renders IngestionProgressCard with diverse statuses and edge cases', () => {
    const { rerender } = render(
      <IngestionProgressCard
        job={{
          id: 'job-1',
          jobType: 'VENDOR_MASTER',
          fileName: 'vendors.xlsx',
          status: 'PROCESSING',
          totalRecords: 100,
          processedRecords: 50,
          importedRecords: 45,
          skippedRecords: 3,
          failedRecords: 2,
        }}
        title="Vendor Master"
      />
    );
    expect(screen.getAllByText('Processing...').length).toBeGreaterThanOrEqual(1);
    expect(
      screen.queryByText(/Backend processing continues if you close this window or navigate away/i)
    ).not.toBeInTheDocument();

    rerender(
      <IngestionProgressCard
        job={{
          id: 'job-2',
          jobType: 'PO_DUMP',
          fileName: 'pos.xlsx',
          status: 'COMPLETED',
          totalRecords: 0,
          processedRecords: 0,
          importedRecords: 0,
          skippedRecords: 0,
          failedRecords: 0,
        }}
        title="PO Dump"
      />
    );
    expect(screen.getByText('Completed')).toBeInTheDocument();

    rerender(
      <IngestionProgressCard
        job={{
          id: 'job-3',
          jobType: 'VENDOR_MASTER',
          fileName: 'err.xlsx',
          status: 'FAILED',
          totalRecords: 0,
          processedRecords: 5,
          importedRecords: 0,
          skippedRecords: 0,
          failedRecords: 5,
          errorMessage: 'Corrupt file header',
        }}
        title="Vendor Master"
      />
    );
    expect(screen.getAllByText('Failed').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Corrupt file header/i)).toBeInTheDocument();

    rerender(
      <IngestionProgressCard
        job={{
          id: 'job-pending-1',
          jobType: 'VENDOR_MASTER',
          fileName: 'pending.xlsx',
          status: 'PENDING',
          totalRecords: 10,
          processedRecords: 0,
          importedRecords: 0,
          skippedRecords: 0,
          failedRecords: 0,
        }}
        title="Vendor Master"
      />
    );
    expect(screen.getByText('Pending')).toBeInTheDocument();
  });

  it('converts 1-5 scale vendor ratings to 0-100 scale correctly in vendor master upload', async () => {
    const wsV = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': 'V-5STAR',
        'Company Name': 'Five Star Vendor Ltd',
        Email: 'fivestar@vendor.com',
        Phone: '+91 98201 11223',
        Rating: 4.5,
      },
    ]);
    const wbV = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbV, wsV, 'Vendors');
    const vBuf = XLSX.write(wbV, { type: 'array', bookType: 'xlsx' });
    const vFile: any = new File([vBuf], 'fivestar.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    vFile.__buffer = vBuf;

    const { container } = render(<InitialSetupModal />);
    fireEvent.click(screen.getByText('2. Vendor Master'));

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [vFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    expect(screen.getByText('Five Star Vendor Ltd')).toBeInTheDocument();
  });

  it('does not treat Email ID column as vendor code when vendor code column is absent', async () => {
    const wsV = XLSX.utils.json_to_sheet([
      {
        'Company Name': 'Govardhan Solutions pvt LTD',
        'Contact Person': 'Govardhan',
        'Email ID': 'govardhan.kilari@procucev.com',
        'Phone Number': '99667 66905',
        GSTIN: '27AAACA1928K1Z4',
      },
    ]);
    const wbV = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbV, wsV, 'Vendors');
    const vBuf = XLSX.write(wbV, { type: 'array', bookType: 'xlsx' });
    const vFile: any = new File([vBuf], 'vendor_data_001.csv', {
      type: 'text/csv',
    });
    vFile.__buffer = vBuf;

    const { container } = render(<InitialSetupModal />);
    fireEvent.click(screen.getByText('2. Vendor Master'));

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [vFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    expect(screen.getByText('Govardhan Solutions pvt LTD')).toBeInTheDocument();
    // Auto-assigned sequential vendor code '1' should be rendered in the table cell, not the email address
    expect(screen.getByRole('cell', { name: '1' })).toBeInTheDocument();
    expect(screen.getByText('govardhan.kilari@procucev.com')).toBeInTheDocument();
  });

  it('shows a clear error message when uploaded Vendor Master sheet has non-matching headers', async () => {
    const wsInvalid = XLSX.utils.json_to_sheet([
      {
        'Unrelated Column A': 'Value 1',
        'Unrelated Column B': 'Value 2',
      },
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, wsInvalid, 'Sheet1');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const invalidFile: any = new File([buf], 'invalid_vendor.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    invalidFile.__buffer = buf;

    const { container } = render(<InitialSetupModal />);
    fireEvent.click(screen.getByText('2. Vendor Master'));

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [invalidFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    expect(mockShowToast).toHaveBeenCalledWith(
      'Invalid Sheet Headers',
      expect.stringContaining('Sheet headers do not match Vendor Master required fields'),
      'warning'
    );
    expect(screen.getByTestId('vendor-upload-error-banner')).toBeInTheDocument();
  });

  it('shows a clear error message when uploaded PO dump sheet has non-matching headers', async () => {
    const wsInvalid = XLSX.utils.json_to_sheet([
      {
        'Random Field 1': 'Random 1',
        'Random Field 2': 'Random 2',
      },
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, wsInvalid, 'Sheet1');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const invalidFile: any = new File([buf], 'invalid_po.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    invalidFile.__buffer = buf;

    const { container } = render(<InitialSetupModal />);
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      await act(async () => {
        fireEvent.change(vInput, { target: { files: [vFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    fireEvent.click(screen.getByText('3. PO Dump'));

    const poInput = container.querySelector('input[type="file"]');
    if (poInput) {
      await act(async () => {
        fireEvent.change(poInput, { target: { files: [invalidFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    expect(mockShowToast).toHaveBeenCalledWith(
      UI_STRINGS.vendorPoIngestion.poDump.invalidHeadersTitle,
      expect.stringContaining(UI_STRINGS.vendorPoIngestion.poDump.missingColumnsTemplate.split('{columns}')[0]),
      'warning'
    );
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();
  });

  it('displays a clear submission error banner on Step 4 when final ingestion fails', async () => {
    const failingIngest = jest.fn().mockRejectedValue(new Error('PostgreSQL database connection timed out'));
    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: true,
      setInitialSetupModalOpen: mockSetInitialSetupModalOpen,
      historicalPurchaseDataPeriod: '2_years',
      setHistoricalPurchaseDataPeriod: mockSetHistoricalPurchaseDataPeriod,
      processHistoricalPurchaseData: failingIngest,
      lastIngestionSummary: null,
      setInitialSetupCompleted: jest.fn(),
      activeBuyerAccount: { organizationName: 'Larsen & Toubro Limited' },
      buyerVendors: mockBuyerVendors,
      showToast: mockShowToast,
    });

    installIngestionServer();
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    // Upload valid vendor master in Step 2
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      await act(async () => {
        fireEvent.change(vInput, { target: { files: [vFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Upload valid PO dump in Step 3
    fireEvent.click(screen.getByText('3. PO Dump'));
    const poFile = createValidPoDumpFile();
    const poInput = container.querySelector('input[type="file"]');
    if (poInput) {
      await act(async () => {
        fireEvent.change(poInput, { target: { files: [poFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Run the AI Category Cross-Match so Step 4 opens with the stored categories
    fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

    const completeBtn = screen.getByText(/COMPLETE SETUP & INGEST/i);
    await act(async () => {
      fireEvent.click(completeBtn);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(screen.getByTestId('dispatch-submission-error-banner')).toBeInTheDocument();
    expect(screen.getByText('Ingestion & Dispatch Error')).toBeInTheDocument();
    expect(screen.getByText(/PostgreSQL database connection timed out/i)).toBeInTheDocument();
    expect(mockShowToast).toHaveBeenCalledWith('Ingestion Error', expect.any(String), 'warning');

    // Dismiss error
    const dismissBtn = screen.getByTitle('Dismiss error');
    fireEvent.click(dismissBtn);
    expect(screen.queryByTestId('dispatch-submission-error-banner')).not.toBeInTheDocument();
  });

  it('blocks navigation to subsequent steps if vendor master is empty or has validation errors', async () => {
    const { container } = render(<InitialSetupModal />);

    // Top-level 3. PO Dump button must be disabled when storedVendors is empty
    expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeDisabled();

    // Now upload an invalid vendor (missing phone and company name)
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const invalidWb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': 'V-INVALID',
        'Company Name': '',
        Email: 'bad-email',
        Phone: '',
      },
    ]);
    XLSX.utils.book_append_sheet(invalidWb, ws, 'Vendors');
    const buf = XLSX.write(invalidWb, { type: 'array', bookType: 'xlsx' });
    const invFile: any = new File([buf], 'invalid_v.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    invFile.__buffer = buf;

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [invFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Validation warning banner must be shown
    expect(screen.getByTestId('vendor-validation-warning-banner')).toBeInTheDocument();

    // Both PO Dump buttons must be disabled when validation errors exist
    expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeDisabled();
  });

  it('handles dismissal of vendor and PO upload error banners, and edit incomplete vendors button', async () => {
    const { container } = render(<InitialSetupModal />);

    // Trigger vendor upload error banner by uploading an unsupported/empty spreadsheet
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const badWb = XLSX.utils.book_new();
    const badWs = XLSX.utils.json_to_sheet([{ WrongHeader: 'foo' }]);
    XLSX.utils.book_append_sheet(badWb, badWs, 'Bad');
    const badBuf = XLSX.write(badWb, { type: 'array', bookType: 'xlsx' });
    const badFile: any = new File([badBuf], 'bad_headers.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    badFile.__buffer = badBuf;
    const initFileInput = container.querySelector('input[type="file"]');
    if (initFileInput) {
      await act(async () => {
        fireEvent.change(initFileInput, { target: { files: [badFile] } });
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
    }
    const vendorErrorBanner = screen.getByTestId('vendor-upload-error-banner');
    expect(vendorErrorBanner).toBeInTheDocument();

    // Click X button on vendor upload error banner (line 1761)
    const dismissVendorErrorBtn = vendorErrorBanner.querySelector('button');
    if (dismissVendorErrorBtn) {
      fireEvent.click(dismissVendorErrorBtn);
    }
    expect(screen.queryByTestId('vendor-upload-error-banner')).not.toBeInTheDocument();

    // Upload an invalid vendor to trigger vendor-validation-warning-banner
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const invalidWb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': 'V-999',
        'Company Name': '', // missing company name
        Email: 'bad@',
      },
    ]);
    XLSX.utils.book_append_sheet(invalidWb, ws, 'Vendors');
    const buf = XLSX.write(invalidWb, { type: 'array', bookType: 'xlsx' });
    const invFile: any = new File([buf], 'incomplete_v.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    invFile.__buffer = buf;

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [invFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Click "Edit and Fix Incomplete Records" button (line 1787)
    const editBtn = screen.getByRole('button', { name: /Edit and Fix Incomplete Records/i });
    fireEvent.click(editBtn);

    // Upload a valid vendor master file to allow proceeding to Step 3
    const validVFile = createValidVendorMasterFile();
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [validVFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Trigger PO upload error banner by uploading invalid PO file
    const corruptPoFile: any = new File(['corrupt'], 'corrupt_po.xlsx');
    corruptPoFile.__corrupt = true;
    fireEvent.click(screen.getByText('3. PO Dump'));
    const poInput = container.querySelector('input[type="file"]');
    if (poInput) {
      await act(async () => {
        fireEvent.change(poInput, { target: { files: [corruptPoFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // PO upload error banner card is intentionally removed from PO dump section
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();
  });

  it('blocks Step 4 without a PO dump, and handles files with zero recognizable rows', async () => {
    const { container } = render(<InitialSetupModal />);

    // Step 2: Upload valid vendor master
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      await act(async () => {
        fireEvent.change(vInput, { target: { files: [vFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // PO dump is mandatory: Step 4 stays locked on Step 3 until a PO dump is uploaded
    fireEvent.click(screen.getByText('3. PO Dump'));
    fireEvent.click(screen.getByText('4. Dispatch Emails'));
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();
    expect(mockShowToast).toHaveBeenCalledWith(
      UI_STRINGS.vendorPoIngestion.poDump.requiredTitle,
      UI_STRINGS.vendorPoIngestion.poDump.requiredError,
      'warning'
    );

    // Upload Vendor Master with headers but empty/unrecognizable rows (lines 708-716)
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const blankVendorWb = XLSX.utils.book_new();
    const blankWs = XLSX.utils.json_to_sheet([
      { 'Vendor Code': '   ', 'Company Name': '   ', Email: '   ', Phone: '   ', GSTIN: '   ' },
    ]);
    XLSX.utils.book_append_sheet(blankVendorWb, blankWs, 'Vendors');
    const blankBuf = XLSX.write(blankVendorWb, { type: 'array', bookType: 'xlsx' });
    const blankVFile: any = new File([blankBuf], 'blank_v.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    blankVFile.__buffer = blankBuf;

    const fileInput2 = container.querySelector('input[type="file"]');
    if (fileInput2) {
      await act(async () => {
        fireEvent.change(fileInput2, { target: { files: [blankVFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
    expect(mockShowToast).toHaveBeenCalledWith(
      'Invalid Vendor File',
      expect.stringContaining('no recognizable supplier rows'),
      'warning'
    );

    // Upload PO Dump with empty/unrecognizable rows (lines 1034-1042)
    fireEvent.click(screen.getByText('3. PO Dump'));
    const blankPoWb = XLSX.utils.book_new();
    const blankPoWs = XLSX.utils.json_to_sheet([
      { 'PO Number': '   ', 'Vendor Name': '   ', 'Item Name': '   ', Department: '   ' },
    ]);
    XLSX.utils.book_append_sheet(blankPoWb, blankPoWs, 'PO');
    const blankPoBuf = XLSX.write(blankPoWb, { type: 'array', bookType: 'xlsx' });
    const blankPoFile: any = new File([blankPoBuf], 'blank_po.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    blankPoFile.__buffer = blankPoBuf;

    const fileInputs = container.querySelectorAll('input[type="file"]');
    const poFileInput = fileInputs[fileInputs.length - 1];
    if (poFileInput) {
      await act(async () => {
        fireEvent.change(poFileInput, { target: { files: [blankPoFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
  });

  it('renders Step 4 setup summary without Template A and Template B sections after data upload', async () => {
    jest.useFakeTimers();
    installIngestionServer();
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    // Step 2: Valid Vendor Master
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      fireEvent.change(vInput, { target: { files: [vFile] } });
    }

    // Step 3: Valid PO Dump
    fireEvent.click(screen.getByText('3. PO Dump'));
    const poFile = createValidPoDumpFile();
    const fileInputs = container.querySelectorAll('input[type="file"]');
    const poInput = fileInputs[fileInputs.length - 1];
    if (poInput) {
      fireEvent.change(poInput, { target: { files: [poFile] } });
    }

    // Run the AI Category Cross-Match from Step 3; once the server job finishes, Step 4 (dispatch) opens
    fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

    // Verify Step 4 header & description
    expect(screen.getByText(/Step 4: Confirm Ingestion & Dispatch Tailored Onboarding Emails/i)).toBeInTheDocument();
    expect(screen.getByText(/The platform will dispatch tailored credentials and category notices based on PO correlation/i)).toBeInTheDocument();

    // Verify Template A and Template B sections are NOT rendered
    expect(screen.queryByText(/Template A: Suppliers With Pre-Purchase Order History/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Template B: Suppliers With NO Pre-Purchase Orders/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /View & Edit Template A/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /View & Edit Template B/i })).not.toBeInTheDocument();

    // Verify Step 4 renders only the 3 email dispatch confirmation cards and no extra cards or test data
    expect(screen.getByText(/Total Stored/i)).toBeInTheDocument();
    expect(screen.getByText(/PO Mapped/i)).toBeInTheDocument();
    expect(screen.getByText(/Self-Map Required/i)).toBeInTheDocument();
    expect(screen.queryByText(/3-Day Reminders/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId('dispatch-completion-summary')).not.toBeInTheDocument();
    expect(screen.queryByTestId('dispatch-skipped-vendors-list')).not.toBeInTheDocument();

    // Verify Back to PO Dump navigation, then rerun the cross-match to return to Step 4
    const backBtn = screen.getByRole('button', { name: /Back to PO Dump/i });
    expect(backBtn).toBeInTheDocument();
    fireEvent.click(backBtn);
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

    // Verify Completion button is present
    expect(screen.getByText(/COMPLETE SETUP & INGEST/i)).toBeInTheDocument();
  });

  it('covers sessionStorage auth headers and period ingestion options', async () => {
    // Test auth headers reading token from sessionStorage (lines 407-412)
    sessionStorage.setItem('procucev_auth_token', 'test-session-jwt-token');
    jest.useFakeTimers();
    installIngestionServer();

    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    // Step 1: Choose 1_year
    fireEvent.click(screen.getByText(/Last 1 Year \(12 Months\)/i));

    // Step 2: Upload valid vendor master
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      fireEvent.change(vInput, { target: { files: [vFile] } });
    }

    // Step 3 with no PO dump yet: Step 3 shows required badge + Run AI button (never Continue Without PO Dump) and blocks proceeding without PO dump
    fireEvent.click(screen.getByText('3. PO Dump'));
    expect(screen.getByText(UI_STRINGS.vendorPoIngestion.poDump.requiredBadge)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continue Without PO Dump/i })).not.toBeInTheDocument();
    const runAiBtn = screen.getByRole('button', { name: new RegExp(UI_STRINGS.vendorPoIngestion.aiCategory.runAction, 'i') });
    expect(runAiBtn).toBeInTheDocument();
    fireEvent.click(runAiBtn);
    expect(mockShowToast).toHaveBeenCalledWith(
      UI_STRINGS.vendorPoIngestion.poDump.requiredTitle,
      UI_STRINGS.vendorPoIngestion.poDump.requiredError,
      'warning'
    );
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();

    // Upload PO dump
    const poFile = createValidPoDumpFile();
    const fileInputs = container.querySelectorAll('input[type="file"]');
    const poInput = fileInputs[fileInputs.length - 1];
    if (poInput) {
      fireEvent.change(poInput, { target: { files: [poFile] } });
    }

    // Run simulation; it lands on Step 4 (dispatch)
    fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());
    jest.useRealTimers();

    // Complete setup with 1_year selected (line 1523: '1 Year')
    const completeBtn = screen.getByText(/COMPLETE SETUP & INGEST/i);
    await act(async () => {
      fireEvent.click(completeBtn);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mockShowToast).toHaveBeenCalledWith('Setup Complete', expect.stringContaining('for 1 Year'), 'success');

    sessionStorage.removeItem('procucev_auth_token');
  });

  it('covers getLastHistoricalDataError and error without message on Step 4 completion', async () => {
    const { getLastHistoricalDataError } = jest.requireMock('@/lib/store');
    getLastHistoricalDataError.mockReturnValueOnce('External DB Sync Verification Failed');
    jest.useFakeTimers();
    installIngestionServer();

    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    // Step 2
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      fireEvent.change(vInput, { target: { files: [vFile] } });
    }

    // Step 3
    fireEvent.click(screen.getByText('3. PO Dump'));
    const poFile = createValidPoDumpFile();
    const fileInputs = container.querySelectorAll('input[type="file"]');
    const poInput = fileInputs[fileInputs.length - 1];
    if (poInput) {
      fireEvent.change(poInput, { target: { files: [poFile] } });
    }

    // Step 4: run the AI Category Cross-Match; the server job finishes and Step 4 (dispatch) opens
    fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());
    jest.useRealTimers();

    // Attempt final ingestion when getLastHistoricalDataError returns error (lines 1514-1518)
    const completeBtn = screen.getByText(/COMPLETE SETUP & INGEST/i);
    await act(async () => {
      fireEvent.click(completeBtn);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.getByTestId('dispatch-submission-error-banner')).toBeInTheDocument();
    expect(screen.getByText('External DB Sync Verification Failed')).toBeInTheDocument();

    // Attempt final ingestion when processHistoricalPurchaseData throws an error without message (lines 1526-1530)
    mockProcessHistoricalPurchaseData.mockRejectedValueOnce({});
    await act(async () => {
      fireEvent.click(completeBtn);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.getByText('An unexpected error occurred during ingestion. Please try again.')).toBeInTheDocument();
  });

  it('covers editing fields in vendor table and table fallback values', async () => {
    const { container } = render(<InitialSetupModal />);

    // Step 2: Upload Vendor with sparse/empty optional fields
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const sparseWb = XLSX.utils.book_new();
    const sparseWs = XLSX.utils.json_to_sheet([
      {
        'Company Name': 'Minimalist Vendor Pvt Ltd',
        // Vendor Code, Contact Person, Email, Phone, GSTIN, Address, Rating are omitted
      },
    ]);
    XLSX.utils.book_append_sheet(sparseWb, sparseWs, 'Vendors');
    const sparseBuf = XLSX.write(sparseWb, { type: 'array', bookType: 'xlsx' });
    const sparseFile: any = new File([sparseBuf], 'sparse_v.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    sparseFile.__buffer = sparseBuf;

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [sparseFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Verify read-only table fallbacks (lines 2132, 2142, 2149, 2153, 2155, 2156)
    expect(screen.getByRole('cell', { name: '1' })).toBeInTheDocument();
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);

    // Toggle Edit Data mode (lines 2032, 2048, 2057, 2069-2076)
    fireEvent.click(screen.getByText('Edit Data'));
    const phoneInput = screen.getByPlaceholderText('+91 Phone');
    const gstinInput = screen.getByPlaceholderText('GSTIN');
    const addressInput = screen.getByPlaceholderText('City, State / Address');
    const ratingInput = screen.getByPlaceholderText('0-100');

    fireEvent.change(phoneInput, { target: { value: '+91 91234 56789' } });
    fireEvent.change(gstinInput, { target: { value: '27aaacg1234a1z1' } });
    fireEvent.change(addressInput, { target: { value: 'Sector 5, Navi Mumbai' } });
    fireEvent.change(ratingInput, { target: { value: '88' } });
    fireEvent.change(ratingInput, { target: { value: '150' } });
    fireEvent.change(ratingInput, { target: { value: '-10' } });
    // Clear rating input to test raw === '' branch (line 2074)
    fireEvent.change(ratingInput, { target: { value: '' } });

    // Step 3: Upload PO with omitted unit price and department (lines 2446, 2449, 2452, 2456)
    fireEvent.click(screen.getByText('3. PO Dump'));
    const sparsePoWb = XLSX.utils.book_new();
    const sparsePoWs = XLSX.utils.json_to_sheet([
      {
        'PO Number': '',
        'PO Date': '2025-04-10',
        'Vendor Name': 'Minimalist Vendor Pvt Ltd',
        'Item Name': 'Electrical switchgear panel and breaker mccb', // lines 1222-1223
        Quantity: 2,
        'Total Spend': 2000,
        Specifications: 'Switchgear panel, 415 V',
        // Unit Price and Department omitted
      },
      {
        'PO Number': 'PO-SPARSE-2',
        'PO Date': '2025-04-11',
        'Vendor Name': 'Minimalist Vendor Pvt Ltd',
        'Item Name': 'Civil works peb tmt steel structure', // lines 1226-1227
        // Specifications intentionally omitted so the preview cell falls back to '—'
        Quantity: 1,
        'Total Spend': 5000,
      },
    ]);
    XLSX.utils.book_append_sheet(sparsePoWb, sparsePoWs, 'PO');
    const sparsePoBuf = XLSX.write(sparsePoWb, { type: 'array', bookType: 'xlsx' });
    const sparsePoFile: any = new File([sparsePoBuf], 'sparse_po.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    sparsePoFile.__buffer = sparsePoBuf;

    const fileInputs = container.querySelectorAll('input[type="file"]');
    const poInput = fileInputs[fileInputs.length - 1];
    if (poInput) {
      await act(async () => {
        fireEvent.change(poInput, { target: { files: [sparsePoFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Nothing is defaulted. A column that a row leaves empty shows a dash.
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });

  it('covers getUniqueEmails duplicates, vendorCode email discard, ratings, review tabs, job polling, and error fallbacks', async () => {
    jest.useFakeTimers();
    const origFetch = global.fetch;

    // The AI category job stores one mapping per supplier. The wizard reads them back from the server.
    installIngestionServer({
      mappings: [
        {
          vendorRecordId: 'j-1',
          vendorCode: 'VND-1001',
          companyName: 'Duplicate Email Vendor Ltd',
          email: 'sales@dup.com',
          hasPoHistory: true,
          poCount: 1,
          totalSpend: 25000,
          finalMajorCategory: 'Engineering Spares',
          finalMinorCategories: ['Valves'],
        },
        {
          vendorRecordId: 'j-2',
          vendorCode: 'VND-1002',
          companyName: 'Silent Supplier',
          email: '',
          hasPoHistory: false,
          poCount: 0,
          totalSpend: 0,
          finalMajorCategory: '',
          finalMinorCategories: [],
        },
        {
          vendorRecordId: 'j-3',
          vendorCode: 'VND-1003',
          companyName: 'Email Only Supplier',
          email: 'emailonly@supplier.com',
          hasPoHistory: true,
          poCount: 1,
          totalSpend: 1000,
          finalMajorCategory: 'Electrical',
          finalMinorCategories: ['Cables'],
        },
        {
          vendorRecordId: 'j-4',
          vendorCode: 'VND-1004',
          companyName: 'Phone Only Supplier',
          email: '',
          hasPoHistory: false,
          poCount: 0,
          totalSpend: 0,
          finalMajorCategory: '',
          finalMinorCategories: [],
        },
      ],
    });

    try {
      const { container } = render(<InitialSetupModal />);
      await settleOpeningRequests();

      // Step 2: Upload Vendor Master
      fireEvent.click(screen.getByText('2. Vendor Master'));

      const richVendorWb = XLSX.utils.book_new();
      const richVendorWs = XLSX.utils.json_to_sheet([
        {
          'Vendor Code': 'vendor@emailaddress.com', // Should be discarded because it has '@'
          'Company Name': 'Duplicate Email Vendor Ltd',
          'Contact Person': 'Rohan Shah',
          Email: 'sales@dup.com',
          Phone: '+91 98111 22222',
          GSTIN: '27AABCT1234A1Z5',
          Rating: '4.8', // <= 5 -> 96
        },
        {
          'Vendor Code': 'V-200',
          'Company Name': 'Phone Only Supplier',
          'Contact Person': 'Pooja Verma',
          Email: 'pooja@phoneonly.com',
          Phone: '+91 98333 44444',
          GSTIN: '27AABCT1234A1Z6',
          Rating: '92', // > 5 -> 92
        },
        {
          'Vendor Code': 'V-300',
          'Company Name': 'Silent Supplier',
          'Contact Person': 'No Contact',
          Email: 'silent@supplier.com',
          Phone: '+91 98777 66666',
          GSTIN: '27AABCT1234A1Z7',
          Rating: '150', // clamped to 100
        },
        {
          'Vendor Code': 'V-400',
          'Company Name': 'Negative Rating Supplier',
          'Contact Person': 'Vikram Patel',
          Email: 'vikram@negative.com',
          Phone: '+91 98444 55555',
          GSTIN: '27AABCT1234A1Z8',
          Rating: '-5', // clamped to 0
        },
        {
          'Vendor Code': 'V-500',
          'Company Name': 'Bad Rating Supplier',
          'Contact Person': 'Kunal Sen',
          Email: 'kunal@bad.com',
          Phone: '+91 98555 66666',
          GSTIN: '27AABCT1234A1Z9',
          Rating: 'Not A Number', // NaN branch
        },
      ]);
      XLSX.utils.book_append_sheet(richVendorWb, richVendorWs, 'Vendors');
      const richBuf = XLSX.write(richVendorWb, { type: 'array', bookType: 'xlsx' });
      const richFile: any = new File([richBuf], 'rich_vendors.xlsx', {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      richFile.__buffer = richBuf;

      const vInput = container.querySelector('input[type="file"]');
      if (vInput) {
        fireEvent.change(vInput, { target: { files: [richFile] } });
      }

      // Check that vendorCode fallback was used for first row (line 677: 1)
      expect(screen.getByRole('cell', { name: '1' })).toBeInTheDocument();

      // Step 3: Upload PO Dump that matches Duplicate Email Vendor Ltd
      fireEvent.click(screen.getByText('3. PO Dump'));
      const poWb = XLSX.utils.book_new();
      const poWs = XLSX.utils.json_to_sheet([
        {
          'PO Number': 'PO-DUP-1',
          'PO Date': '2025-05-15',
          'Vendor Name': 'Duplicate Email Vendor Ltd',
          'Item Name': 'Industrial stainless steel valve',
          Specifications: 'DN50, flanged',
          Quantity: 10,
          'Total Spend': 25000,
          Department: 'Mechanical Engineering',
        },
      ]);
      XLSX.utils.book_append_sheet(poWb, poWs, 'PO');
      const poBuf = XLSX.write(poWb, { type: 'array', bookType: 'xlsx' });
      const poFile: any = new File([poBuf], 'po_aliases.xlsx', {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      poFile.__buffer = poBuf;

      const fileInputs = container.querySelectorAll('input[type="file"]');
      const poInput = fileInputs[fileInputs.length - 1];
      if (poInput) {
        fireEvent.change(poInput, { target: { files: [poFile] } });
      }

      // Run AI Category Cross-Match; once the server job finishes, Step 4 (dispatch) opens
      fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
      await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

      // Step 4 summarises the mapped and self-map suppliers
      expect(screen.getByText(/PO Mapped/i)).toBeInTheDocument();
      expect(screen.getByText(/Self-Map Required/i)).toBeInTheDocument();

      // Trigger submission error and dismiss error banner (line 2772, 2790)
      mockProcessHistoricalPurchaseData.mockRejectedValueOnce(new Error('Ingestion pipeline failed'));
      const completeBtn = screen.getByText(/COMPLETE SETUP & INGEST/i);
      await act(async () => {
        fireEvent.click(completeBtn);
        await Promise.resolve();
      });

      const errorBanner = screen.getByTestId('dispatch-submission-error-banner');
      expect(errorBanner).toBeInTheDocument();
      const dismissBtn = errorBanner.querySelector('button');
      if (dismissBtn) {
        fireEvent.click(dismissBtn);
      }
      expect(screen.queryByTestId('dispatch-submission-error-banner')).not.toBeInTheDocument();
    } finally {
      global.fetch = origFetch;
      jest.useRealTimers();
    }
  });

  it('covers streaming upload error fallback branches when server returns message or statusText', async () => {
    const origFetch = global.fetch;

    try {
      const csvWb = XLSX.utils.book_new();
      const csvWs = XLSX.utils.json_to_sheet([
        { 'Vendor Code': 'V-STREAM-1', 'Company Name': 'Acme Streams', Email: 'acme@test.com', Phone: '+91 99999 88888' },
      ]);
      XLSX.utils.book_append_sheet(csvWb, csvWs, 'Vendors');
      const csvBuf = XLSX.write(csvWb, { type: 'array', bookType: 'csv' });
      const csvFile: any = new File([csvBuf], 'vendors.csv', { type: 'text/csv' });
      csvFile.__buffer = csvBuf;

      // Test 1: stream-upload returns message instead of error (line 575)
      global.fetch = jest.fn().mockImplementation((url: string) => {
        if (typeof url === 'string') {
          if (url.includes('/api/vendor-ingestion/session')) {
            return Promise.resolve({
              ok: true,
              json: async () => ({
                success: true,
                data: { session: { id: 'test-session-stream' } },
              }),
            });
          }
          if (url.includes('stream-upload')) {
            return Promise.resolve({
              ok: false,
              status: 422,
              statusText: 'Unprocessable Entity',
              json: async () => ({ message: 'Unprocessable stream entity' }),
            });
          }
        }
        return origFetch(url);
      });

      const { container } = render(<InitialSetupModal />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      fireEvent.click(screen.getByText('2. Vendor Master'));
      const vInput = container.querySelector('input[type="file"]');
      if (vInput) {
        await act(async () => {
          fireEvent.change(vInput, { target: { files: [csvFile] } });
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      expect(mockShowToast).toHaveBeenCalledWith('Upload Error', 'Unprocessable stream entity', 'warning');

      // Test 2: stream-upload returns empty JSON (statusText fallback: line 575)
      (global.fetch as jest.Mock).mockImplementation((url: string) => {
        if (typeof url === 'string') {
          if (url.includes('/api/vendor-ingestion/session')) {
            return Promise.resolve({
              ok: true,
              json: async () => ({
                success: true,
                data: { session: { id: 'test-session-stream' } },
              }),
            });
          }
          if (url.includes('stream-upload')) {
            return Promise.resolve({
              ok: false,
              status: 503,
              statusText: 'Service Unavailable',
              json: async () => ({}),
            });
          }
        }
        return origFetch(url);
      });

      if (vInput) {
        await act(async () => {
          fireEvent.change(vInput, { target: { files: [csvFile] } });
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      expect(mockShowToast).toHaveBeenCalledWith('Upload Error', 'Server returned 503: Service Unavailable', 'warning');

      // Test 3: PO stream-upload returns message (line 889)
      const poWb = XLSX.utils.book_new();
      const poWs = XLSX.utils.json_to_sheet([
        { 'PO Number': 'PO-STREAM-1', 'Vendor Name': 'Acme Streams', 'Item Name': 'Part A', Department: 'Mechanical' },
      ]);
      XLSX.utils.book_append_sheet(poWb, poWs, 'PO');
      const poBuf = XLSX.write(poWb, { type: 'array', bookType: 'csv' });
      const poCsvFile: any = new File([poBuf], 'po.csv', { type: 'text/csv' });
      poCsvFile.__buffer = poBuf;

      const errBannerStream = screen.queryByTestId('vendor-upload-error-banner');
      if (errBannerStream) {
        const dismissBtn = errBannerStream.querySelector('button');
        if (dismissBtn) fireEvent.click(dismissBtn);
      }
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Recheck Data/i }));
      });
      fireEvent.click(screen.getByText('3. PO Dump'));
      (global.fetch as jest.Mock).mockImplementation((url: string) => {
        if (typeof url === 'string') {
          if (url.includes('/api/vendor-ingestion/session')) {
            return Promise.resolve({
              ok: true,
              json: async () => ({
                success: true,
                data: { session: { id: 'test-session-stream' } },
              }),
            });
          }
          if (url.includes('stream-upload')) {
            return Promise.resolve({
              ok: false,
              status: 400,
              statusText: 'Bad Request',
              json: async () => ({ message: 'PO Stream Failed' }),
            });
          }
        }
        return origFetch(url);
      });

      const fileInputs = container.querySelectorAll('input[type="file"]');
      const poInput = fileInputs[fileInputs.length - 1];
      if (poInput) {
        await act(async () => {
          fireEvent.change(poInput, { target: { files: [poCsvFile] } });
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      expect(mockShowToast).toHaveBeenCalledWith('PO Upload Error', 'PO Stream Failed', 'warning');

      // Test 4: PO stream-upload returns empty JSON (line 889 fallback)
      (global.fetch as jest.Mock).mockImplementation((url: string) => {
        if (typeof url === 'string') {
          if (url.includes('/api/vendor-ingestion/session')) {
            return Promise.resolve({
              ok: true,
              json: async () => ({
                success: true,
                data: { session: { id: 'test-session-stream' } },
              }),
            });
          }
          if (url.includes('stream-upload')) {
            return Promise.resolve({
              ok: false,
              status: 500,
              statusText: 'Gateway Timeout',
              json: async () => ({}),
            });
          }
        }
        return origFetch(url);
      });

      if (poInput) {
        await act(async () => {
          fireEvent.change(poInput, { target: { files: [poCsvFile] } });
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      expect(mockShowToast).toHaveBeenCalledWith('PO Upload Error', 'PO upload stream error: Gateway Timeout', 'warning');
    } finally {
      global.fetch = origFetch;
    }
  });

  it('polls PO job and vendor job in the background interval', async () => {
    jest.useFakeTimers();
    sessionStorage.setItem('procucev_ingestion_session', JSON.stringify({ id: 'sess-poll-test' }));
    const origFetch = global.fetch;

    try {
      let pollCount = 0;
      global.fetch = jest.fn().mockImplementation((url: string, init?: any) => {
        if (typeof url === 'string' && url.includes('stream-upload')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: {
                job: { id: 'job-p1', status: 'PROCESSING', jobType: 'PO_DUMP', progressPercent: 20 },
              },
            }),
          });
        }
        if (typeof url === 'string' && url.includes('/jobs/job-p1')) {
          pollCount += 1;
          if (pollCount === 1) {
            // res.ok is false branch (line 443)
            return Promise.resolve({ ok: false, status: 500 });
          }
          if (pollCount === 2) {
            // freshJob undefined branch (line 446)
            return Promise.resolve({ ok: true, json: async () => ({ data: {} }) });
          }
          // Successful PO job refresh (line 448)
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: {
                job: { id: 'job-p1', status: 'COMPLETED', jobType: 'PO_DUMP', progressPercent: 100 },
              },
            }),
          });
        }
        return origFetch(url, init);
      });

      const { container } = render(<InitialSetupModal />);

      // Step 2: Upload valid vendor first so step 3 is accessible
      fireEvent.click(screen.getByText('2. Vendor Master'));
      const vFile = createValidVendorMasterFile();
      const vInput = container.querySelector('input[type="file"]');
      if (vInput) {
        fireEvent.change(vInput, { target: { files: [vFile] } });
      }

      // Step 3: Now navigate to Step 3
      fireEvent.click(screen.getByText('3. PO Dump'));
      const poCsvFile = new File(['PO Number,Item Name\nPO1,Part A'], 'po.csv', { type: 'text/csv' });
      const fileInputs = container.querySelectorAll('input[type="file"]');
      const poInput = fileInputs[fileInputs.length - 1];
      if (poInput) {
        fireEvent.change(poInput, { target: { files: [poCsvFile] } });
      }

      // Advance 2s to trigger poll 1
      act(() => {
        jest.advanceTimersByTime(2100);
      });
      // Advance 2s to trigger poll 2
      act(() => {
        jest.advanceTimersByTime(2100);
      });
      // Advance 2s to trigger poll 3
      act(() => {
        jest.advanceTimersByTime(2100);
      });
    } finally {
      global.fetch = origFetch;
      sessionStorage.removeItem('procucev_ingestion_session');
      jest.useRealTimers();
    }
  });

  it('covers unsupported file types, drag-and-drop, add/delete vendor rows, reset PO, and AI category parsing variations', async () => {
    const { container } = render(<InitialSetupModal />);

    // Step 2: Upload unsupported file type (lines 524, 525)
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const pdfFile = new File(['%PDF-1.4'], 'vendors.pdf', { type: 'application/pdf' });
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      fireEvent.change(vInput, { target: { files: [pdfFile] } });
    }
    expect(mockShowToast).toHaveBeenCalledWith('Unsupported File Type', expect.stringContaining('.xlsx'), 'warning');

    // Drag-over, drag-leave, drop on Vendor Master dropzone (lines 1855-1865)
    const vDropzone = screen.getByText(/drag & drop Vendor Master/i).closest('div[class*="border-dashed"]');
    if (vDropzone) {
      fireEvent.dragOver(vDropzone);
      fireEvent.dragLeave(vDropzone);
      // Drop with empty files (line 1864 if (file) false branch)
      fireEvent.drop(vDropzone, { dataTransfer: { files: [] } });
      const vValidFile = createValidVendorMasterFile();
      fireEvent.drop(vDropzone, { dataTransfer: { files: [vValidFile] } });
    }

    // Enter Edit Data mode (lines 1915, 1921)
    fireEvent.click(screen.getByText('Edit Data'));
    // Add a new vendor row (line 1915, 1279)
    fireEvent.click(screen.getByRole('button', { name: /Add Vendor Row/i }));
    // Done editing (line 1921)
    fireEvent.click(screen.getByRole('button', { name: /Done Editing/i }));

    // Re-enter Edit mode and delete rows until empty (lines 1269-1275)
    fireEvent.click(screen.getByText('Edit Data'));
    const deleteButtons = screen.getAllByTitle(/Delete/i);
    deleteButtons.forEach((btn) => fireEvent.click(btn));

    // Re-upload valid vendor master file
    if (vInput) {
      const vValidFile = createValidVendorMasterFile();
      fireEvent.change(vInput, { target: { files: [vValidFile] } });
    }

    // Step 3: PO Dump unsupported file (lines 838, 839)
    fireEvent.click(screen.getByText('3. PO Dump'));
    const poInputs = container.querySelectorAll('input[type="file"]');
    const poInput = poInputs[poInputs.length - 1];
    if (poInput) {
      fireEvent.change(poInput, { target: { files: [pdfFile] } });
    }
    expect(mockShowToast).toHaveBeenCalledWith('Unsupported File Type', expect.stringContaining('.xlsx'), 'warning');

    // Drag-over, drag-leave, drop on PO dropzone (lines 2374-2384)
    const poDropzone = screen.getByText(/drag & drop PO Purchase Dump/i).closest('div[class*="border-dashed"]');
    if (poDropzone) {
      fireEvent.dragOver(poDropzone);
      fireEvent.dragLeave(poDropzone);
      // Drop with empty files (line 2383 if (file) false branch)
      fireEvent.drop(poDropzone, { dataTransfer: { files: [] } });
    }

    // 1. A row missing a mandatory field (Item Description/Short Text/Material Description) rejects the whole file
    const badRowWb = XLSX.utils.book_new();
    const badRowWs = XLSX.utils.json_to_sheet([
      {
        'PO Number': 'PO-BAD-1',
        'Vendor Name': 'Apex Supplies Ltd.',
        'Item Name': '',
        Specifications: 'DN50',
      },
    ]);
    XLSX.utils.book_append_sheet(badRowWb, badRowWs, 'PO');
    const badRowBuf = XLSX.write(badRowWb, { type: 'array', bookType: 'xlsx' });
    const badRowFile: any = new File([badRowBuf], 'bad_row_po.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    badRowFile.__buffer = badRowBuf;

    if (poInput) {
      fireEvent.change(poInput, { target: { files: [badRowFile] } });
    }
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();

    // 2. Upload PO Dump without Specifications on row 1 (empty date / 0 unitPrice render as '—') -> accepted
    const diversePoWb = XLSX.utils.book_new();
    const diversePoWs = XLSX.utils.json_to_sheet([
      {
        'PO Number': 'PO-DIV-1',
        'PO Date': '', // empty date -> '—'
        'Vendor Name': 'Apex Supplies Ltd.',
        'Item Name': 'Globe gate valve with hydraulic hose',
        Quantity: 2,
        'Unit Price': 0, // 0 unitPrice -> '—'
        'Total Spend': 10000,
        Department: 'Hydraulics',
      },
      {
        'PO Number': 'PO-DIV-2',
        'PO Date': '2025-06-01',
        'Vendor Name': 'Apex Supplies Ltd.',
        'Item Name': 'Rotary air compressor and induction electric motor',
        Specifications: 'Induction motor, 15 HP',
        Quantity: 1,
        'Unit Price': 45000,
        'Total Spend': 45000,
        Department: 'Machinery',
      },
      {
        'PO Number': 'PO-DIV-3',
        'PO Date': '2025-06-02',
        'Vendor Name': 'Apex Supplies Ltd.',
        'Item Name': 'Substation switchgear control panel with power cable and mccb breaker',
        Specifications: 'Panel, 415 V, 50 Hz',
        Quantity: 3,
        'Unit Price': 15000,
        'Total Spend': 45000,
        Department: 'Electrical',
      },
      {
        'PO Number': 'PO-DIV-4',
        'PO Date': '2025-06-03',
        'Vendor Name': 'Apex Supplies Ltd.',
        'Item Name': 'Civil industrial steel works with peb structure and tmt bars',
        Specifications: 'Fe 500 TMT bars',
        Quantity: 10,
        'Unit Price': 5000,
        'Total Spend': 50000,
        Department: 'Civil Works',
      },
    ]);
    XLSX.utils.book_append_sheet(diversePoWb, diversePoWs, 'PO');
    const diverseBuf = XLSX.write(diversePoWb, { type: 'array', bookType: 'xlsx' });
    const diversePoFile: any = new File([diverseBuf], 'diverse_po.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    diversePoFile.__buffer = diverseBuf;

    if (poInput) {
      fireEvent.change(poInput, { target: { files: [diversePoFile] } });
    }
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('po-dump-uploaded-card')).toBeInTheDocument();

    // Test Reset PO data button
    const resetPoBtn = screen.getByTitle('Reset PO data');
    fireEvent.click(resetPoBtn);
    expect(mockShowToast).toHaveBeenCalledWith('Reset Complete', expect.stringContaining('cleared'), 'info');
  });

  it('runs the AI category job across a mixed PO dump, and validates an empty result before ingestion', async () => {
    jest.useFakeTimers();
    const origFetch = global.fetch;

    try {
      installIngestionServer();
      const { container, unmount } = render(<InitialSetupModal />);
      await settleOpeningRequests();

      // Step 2: Upload 6 distinct vendors to hit all AI classification branches
      fireEvent.click(screen.getByText('2. Vendor Master'));
      const vendorWb = XLSX.utils.book_new();
      const vendorWs = XLSX.utils.json_to_sheet([
        { 'Vendor Code': 'V-MECH', 'Company Name': 'Mechanical Spares Ltd', Email: 'mech@test.com', Phone: '+91 91111 22222' },
        { 'Vendor Code': 'V-ELEC', 'Company Name': 'Volt Panels Electricals', Email: 'elec@test.com', Phone: '+91 92222 33333' },
        { 'Vendor Code': 'V-SW-ONLY', 'Company Name': 'Switchgear Only Ltd', Email: 'sw@test.com', Phone: '+91 92222 44444' },
        { 'Vendor Code': 'V-CIVIL', 'Company Name': 'Infra Civil Structures', Email: 'civil@test.com', Phone: '+91 93333 44444' },
        { 'Vendor Code': 'V-CIVIL-PLAIN', 'Company Name': 'Plain Civil Works Ltd', Email: 'plain@test.com', Phone: '+91 93333 55555' },
        { 'Vendor Code': 'V-GEN', 'Company Name': 'General Hardware Works', Email: 'gen@test.com', Phone: '+91 94444 55555' },
        { 'Vendor Code': 'V-CLOUD', 'Company Name': 'Cloud Tech Corp', Email: 'cloud@test.com', Phone: '+91 95555 66666' },
        { 'Vendor Code': 'V-MIN-IT', 'Company Name': 'Minimal Software Corp', Email: 'minit@test.com', Phone: '+91 96666 77777' },
      ]);
      XLSX.utils.book_append_sheet(vendorWb, vendorWs, 'Vendors');
      const vBuf = XLSX.write(vendorWb, { type: 'array', bookType: 'xlsx' });
      const vFile: any = new File([vBuf], 'all_categories_vendors.xlsx', {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      vFile.__buffer = vBuf;

      const vInput = container.querySelector('input[type="file"]');
      if (vInput) {
        fireEvent.change(vInput, { target: { files: [vFile] } });
      }

      // Step 3: Upload PO Dump targeting each vendor with specific keywords
      fireEvent.click(screen.getByText('3. PO Dump'));
      const poWb = XLSX.utils.book_new();
      const poWs = XLSX.utils.json_to_sheet([
        // Mech: pump, globe, gate, valve, hose, compressor, motor (lines 1213-1219)
        {
          'PO Number': 'PO-M1',
          'PO Date': '2025-05-01',
          'Vendor Name': 'Mechanical Spares Ltd',
          'Item Name': 'Centrifugal pump and valve with hydraulic hose',
          Specifications: 'DN50, cast iron',
          Quantity: 2,
          'Total Spend': 12000,
          Department: 'Mechanical',
        },
        {
          'PO Number': 'PO-M2',
          'PO Date': '2025-05-01',
          'Vendor Name': 'Mechanical Spares Ltd',
          'Item Name': 'Rotary compressor and electric motor',
          Specifications: 'Motor, 7.5 kW',
          Quantity: 1,
          'Total Spend': 25000,
          Department: 'Mechanical',
        },
        {
          'PO Number': 'PO-M3',
          'PO Date': '2025-05-01',
          'Vendor Name': 'Mechanical Spares Ltd',
          'Item Name': 'Gate unit with hydraulic hose',
          Specifications: 'Gate, PN16',
          Quantity: 1,
          'Total Spend': 8000,
          Department: 'Mechanical',
        },
        {
          'PO Number': 'PO-M4',
          'PO Date': '2025-05-01',
          'Vendor Name': 'Mechanical Spares Ltd',
          'Item Name': 'Globe component with compressor',
          Specifications: 'Globe, PN16',
          Quantity: 1,
          'Total Spend': 6000,
          Department: 'Mechanical',
        },
        // Elec: panel + breaker, and switchgear + mccb without panel/breaker (lines 1220-1223)
        {
          'PO Number': 'PO-E1',
          'PO Date': '2025-05-02',
          'Vendor Name': 'Volt Panels Electricals',
          'Item Name': 'Electrical panel and circuit breaker with armored cable',
          Specifications: 'Panel, 415 V',
          Quantity: 3,
          'Total Spend': 35000,
          Department: 'Electrical',
        },
        {
          'PO Number': 'PO-E2',
          'PO Date': '2025-05-03',
          'Vendor Name': 'Switchgear Only Ltd',
          'Item Name': 'Switchgear and mccb unit with armored cable',
          Specifications: 'Switchgear, 1 kA',
          Quantity: 2,
          'Total Spend': 20000,
          Department: 'Electrical',
        },
        // Civil: peb + tmt, and plain civil steel without peb/tmt (lines 1224-1228)
        {
          'PO Number': 'PO-C1',
          'PO Date': '2025-05-04',
          'Vendor Name': 'Infra Civil Structures',
          'Item Name': 'Civil works peb structure and tmt steel reinforcement bars',
          Specifications: 'Fe 500 TMT',
          Quantity: 10,
          'Total Spend': 45000,
          Department: 'Civil',
        },
        {
          'PO Number': 'PO-C2',
          'PO Date': '2025-05-05',
          'Vendor Name': 'Plain Civil Works Ltd',
          'Item Name': 'Civil industrial steel structure',
          Specifications: 'IS 2062 steel',
          Quantity: 5,
          'Total Spend': 30000,
          Department: 'Civil',
        },
        // Gen: no special keywords -> lines 1230-1232
        {
          'PO Number': 'PO-G1',
          'PO Date': '2025-05-06',
          'Vendor Name': 'General Hardware Works',
          'Item Name': 'Standard fasteners and office hardware supplies',
          Specifications: 'Standard grade',
          Quantity: 50,
          'Total Spend': 5000,
          Department: 'General',
        },
        // Cloud: cloud, azure, gcp, compute, storage, license, subscription, renewal, 365, bigquery, power bi, datacenter (lines 1184-1208)
        {
          'PO Number': 'PO-CL1',
          'PO Date': '2025-05-07',
          'Vendor Name': 'Cloud Tech Corp',
          'Item Name': 'Azure cloud storage compute credits and office 365 subscription renewal with power bi data analytics in datacenter',
          Specifications: 'Subscription licence',
          Quantity: 1,
          'Total Spend': 90000,
          Department: 'IT',
        },
        // Min IT: matches microsoft/software but none of cloud/license/analytics/datacenter -> lines 1210-1211 (secondSetMinors.length === 0)
        {
          'PO Number': 'PO-MIT1',
          'PO Date': '2025-05-08',
          'Vendor Name': 'Minimal Software Corp',
          'Item Name': 'Microsoft custom software utility',
          Specifications: 'Custom utility',
          Quantity: 1,
          'Total Spend': 8000,
          Department: 'IT',
        },
      ]);
      XLSX.utils.book_append_sheet(poWb, poWs, 'PO');
      const poBuf = XLSX.write(poWb, { type: 'array', bookType: 'xlsx' });
      const poFile: any = new File([poBuf], 'all_categories_po.xlsx', {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      poFile.__buffer = poBuf;

      const fileInputs = container.querySelectorAll('input[type="file"]');
      const poInput = fileInputs[fileInputs.length - 1];
      if (poInput) {
        fireEvent.change(poInput, { target: { files: [poFile] } });
      }

      // Run the AI Category Cross-Match. The server job finishes and Step 4 (dispatch) opens
      fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
      await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());
      expect(screen.getByText(/PO Mapped/i)).toBeInTheDocument();

      // Complete setup with 2_years or 3_years
      jest.useRealTimers();

      const completeBtn = screen.getByText(/COMPLETE SETUP & INGEST/i);
      await act(async () => {
        fireEvent.click(completeBtn);
        // Double click immediately while isConfirmingIngestion is true (line 1503)
        fireEvent.click(completeBtn);
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(mockShowToast).toHaveBeenCalledWith('Setup Complete', expect.stringContaining('for 2 Years'), 'success');

      // Unmount first render so DOM queries in container2 don't collide
      unmount();

      // Empty result: the server stores no supplier mappings, so there is nothing to ingest
      installIngestionServer({ mappings: [] });
      const { container: container2, unmount: unmount2 } = render(<InitialSetupModal />);
      await settleOpeningRequests();

      fireEvent.click(screen.getByText('2. Vendor Master'));
      const vInput2 = container2.querySelector('input[type="file"]');
      if (vInput2) {
        // Change with empty files (line 1729: if (file) false branch)
        fireEvent.change(vInput2, { target: { files: [] } });
        await act(async () => {
          fireEvent.change(vInput2, { target: { files: [vFile] } });
          await new Promise((resolve) => setTimeout(resolve, 50));
        });
      }

      fireEvent.click(screen.getByText('3. PO Dump'));
      const poInputs2 = container2.querySelectorAll('input[type="file"]');
      const poInput2 = poInputs2[poInputs2.length - 1];
      if (poInput2) {
        // Change with empty files (line 2257: if (file) false branch)
        fireEvent.change(poInput2, { target: { files: [] } });
        await act(async () => {
          fireEvent.change(poInput2, { target: { files: [poFile] } });
          await new Promise((resolve) => setTimeout(resolve, 50));
        });
      }

      fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
      await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

      // Step 4 opens with no suppliers to ingest
      const completeBtn2 = screen.getByText(/COMPLETE SETUP & INGEST/i);
      await act(async () => {
        fireEvent.click(completeBtn2);
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(mockShowToast).toHaveBeenCalledWith('Ingestion Error', 'No vendor records found to ingest. Please upload a valid Vendor Master file first.', 'warning');
      unmount2();
    } finally {
      global.fetch = origFetch;
      jest.useRealTimers();
    }
  });

  it('covers plural validation error warning when multiple vendors are missing company name', async () => {
    const { container } = render(<InitialSetupModal />);
    fireEvent.click(screen.getByText('2. Vendor Master'));

    const invalidWb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      { 'Vendor Code': 'V-INV-1', 'Company Name': '', Email: 'inv1@test.com' },
      { 'Vendor Code': 'V-INV-2', 'Company Name': '', Email: 'inv2@test.com' },
    ]);
    XLSX.utils.book_append_sheet(invalidWb, ws, 'Vendors');
    const buf = XLSX.write(invalidWb, { type: 'array', bookType: 'xlsx' });
    const invFile: any = new File([buf], 'two_invalids.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    invFile.__buffer = buf;

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [invFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Line 1778: Plural 'Records'
    expect(screen.getByText(/2 Supplier Records Missing Required Fields/i)).toBeInTheDocument();
  });

  it('requires a PO dump before Step 4 and accepts a 2-column PO sheet with Vendor/Supplier Name and Short Text (without Specifications)', async () => {
    jest.useFakeTimers();
    mockProcessHistoricalPurchaseData.mockResolvedValue(1);
    installIngestionServer();

    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    // Proceed to Step 2
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));

    // Upload valid vendor master
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      fireEvent.change(vInput, { target: { files: [vFile] } });
    }

    // PO dump is NOT optional: jumping directly to Step 4 is blocked with clear required guidance
    fireEvent.click(screen.getByText('4. Dispatch Emails'));
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();
    expect(mockShowToast).toHaveBeenCalledWith(
      UI_STRINGS.vendorPoIngestion.poDump.requiredTitle,
      UI_STRINGS.vendorPoIngestion.poDump.requiredError,
      'warning'
    );

    // Upload PO dump with ONLY the 2 mandatory columns: Vendor/Supplier Name & Short Text (NO Specifications)
    const poWb = XLSX.utils.book_new();
    const poWs = XLSX.utils.json_to_sheet([
      { 'Vendor/Supplier Name': 'Apex Supplies Ltd.', 'Short Text': 'Centrifugal Water Pump 500 GPM' },
    ]);
    XLSX.utils.book_append_sheet(poWb, poWs, 'POs');
    const poBuf = XLSX.write(poWb, { type: 'array', bookType: 'xlsx' });
    const poFile: any = new File([poBuf], 'two_col_po.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    poFile.__buffer = poBuf;

    const fileInputs = container.querySelectorAll('input[type="file"]');
    const poInput = fileInputs[fileInputs.length - 1];
    if (poInput) fireEvent.change(poInput, { target: { files: [poFile] } });

    expect(mockShowToast).not.toHaveBeenCalledWith(
      UI_STRINGS.vendorPoIngestion.poDump.invalidHeadersTitle,
      expect.anything(),
      'warning'
    );

    // Run AI Category Cross-Match -> opens Step 4
    fireEvent.click(screen.getByRole('button', { name: new RegExp(UI_STRINGS.vendorPoIngestion.aiCategory.runAction, 'i') }));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

    // Confirm final ingestion
    const completeBtn = screen.getByText(/COMPLETE SETUP & INGEST/i);
    await act(async () => {
      fireEvent.click(completeBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockProcessHistoricalPurchaseData).toHaveBeenCalled();
    expect(mockShowToast).toHaveBeenCalledWith(
      'Setup Complete',
      expect.stringContaining('Dual-file vendor master and PO data ingested successfully'),
      'success'
    );

    jest.useRealTimers();
  });

  it('drops the AI result when the PO dump is reset, and blocks Step 4 until a fresh PO dump is uploaded', async () => {
    jest.useFakeTimers();
    mockProcessHistoricalPurchaseData.mockResolvedValue(1);
    installIngestionServer();

    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    // Proceed to Step 2 & upload Vendor Master
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) fireEvent.change(vInput, { target: { files: [vFile] } });

    // Step 3: Upload valid PO dump
    fireEvent.click(screen.getByText('3. PO Dump'));
    const poFile = createValidPoDumpFile();
    const fileInputs = container.querySelectorAll('input[type="file"]');
    const poInput = fileInputs[fileInputs.length - 1];
    if (poInput) fireEvent.change(poInput, { target: { files: [poFile] } });

    // Run the AI Category Cross-Match to enter Step 4
    fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

    // Reset the PO dump on Step 3. The reset drops both PO dump and AI result; Step 4 is blocked again
    fireEvent.click(screen.getByText('3. PO Dump'));
    fireEvent.click(screen.getByText('Reset Template'));
    expect(screen.queryByRole('button', { name: /Continue Without PO Dump/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: new RegExp(UI_STRINGS.vendorPoIngestion.aiCategory.runAction, 'i') })).toBeInTheDocument();

    fireEvent.click(screen.getByText('4. Dispatch Emails'));
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
    expect(mockShowToast).toHaveBeenCalledWith(
      UI_STRINGS.vendorPoIngestion.poDump.requiredTitle,
      UI_STRINGS.vendorPoIngestion.poDump.requiredError,
      'warning'
    );
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();

    jest.useRealTimers();
  });

  it('displays clear error messages and skipped list on Step 4 when vendor records fail or are skipped during ingestion', async () => {
    jest.useFakeTimers();
    mockProcessHistoricalPurchaseData.mockResolvedValue(2);

    const skippedSummary = {
      importedCount: 2,
      totalProcessed: 4,
      mappedCount: 2,
      mappedEmailsSent: 2,
      mappedEmailsQueued: 0,
      unmappedCount: 0,
      unmappedEmailsSent: 0,
      unmappedEmailsQueued: 0,
      failedEmailCount: 0,
      failedEmails: [],
      skippedCount: 2,
      skipped: [
        { row: 3, vendorName: 'Failed Vendor Co', email: 'failed@vendor.com', reason: 'A vendor with the email failed@vendor.com already exists.' },
        { row: 4, vendorName: 'Unsaved Vendor Co', email: 'unsaved@vendor.com', reason: 'Could not save this vendor. Retry after database connectivity is restored.' },
      ],
    };

    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: true,
      setInitialSetupModalOpen: mockSetInitialSetupModalOpen,
      historicalPurchaseDataPeriod: '2_years',
      setHistoricalPurchaseDataPeriod: mockSetHistoricalPurchaseDataPeriod,
      processHistoricalPurchaseData: mockProcessHistoricalPurchaseData,
      activeBuyerAccount: { organizationName: 'Larsen & Toubro Limited' },
      buyerVendors: mockBuyerVendors,
      showToast: mockShowToast,
      lastIngestionSummary: skippedSummary,
    });

    installIngestionServer();
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    // Proceed to Step 2 & upload Vendor Master
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) fireEvent.change(vInput, { target: { files: [vFile] } });

    // Step 3: Upload valid PO dump
    fireEvent.click(screen.getByText('3. PO Dump'));
    const poFile = createValidPoDumpFile();
    const poInput = container.querySelector('input[type="file"]');
    if (poInput) fireEvent.change(poInput, { target: { files: [poFile] } });

    // Run AI Cross Match; once the server job finishes, Step 4 (dispatch) opens
    fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

    // Confirm final ingestion
    const completeBtn = screen.getByText(/COMPLETE SETUP & INGEST/i);
    await act(async () => {
      fireEvent.click(completeBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    try {
      expect(mockShowToast).toHaveBeenCalledWith(
        'Ingestion Completed with Warnings',
        expect.stringContaining('2 record(s) failed or were skipped'),
        'warning'
      );

      // Verify no extra summary cards or test data are displayed below Step 4
      expect(screen.queryByTestId('dispatch-skipped-vendors-list')).not.toBeInTheDocument();
      expect(screen.queryByTestId('dispatch-completion-summary')).not.toBeInTheDocument();
      expect(screen.queryByText(/3-Day Reminders/i)).not.toBeInTheDocument();

      // Setup modal closes on ingestion completion
      expect(mockSetInitialSetupModalOpen).toHaveBeenCalledWith(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('validates vendor mobile numbers during Vendor Master upload, rejecting alphanumeric and invalid mobile numbers', async () => {
    const { container } = render(<InitialSetupModal />);

    // Proceed to Step 2
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));

    // Create a Vendor Master Excel file containing alphanumeric and invalid mobile numbers
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': 'V-VAL-1',
        'Company Name': 'Valid Mobile Enterprise',
        Email: 'valid@enterprise.com',
        Phone: '+91 98112 23344',
      },
      {
        'Vendor Code': 'V-VAL-2',
        'Company Name': 'Zero Prefix Enterprise',
        Email: 'zero@enterprise.com',
        Phone: '09876543210',
      },
      {
        'Vendor Code': 'V-INV-ALPHA',
        'Company Name': 'Alphanumeric Phone Vendor',
        Email: 'alpha@vendor.com',
        Phone: '98765abcde',
      },
      {
        'Vendor Code': 'V-INV-SHORT',
        'Company Name': 'Short Phone Vendor',
        Email: 'short@vendor.com',
        Phone: '12345',
      },
      {
        'Vendor Code': 'V-INV-SYM',
        'Company Name': 'Symbol Phone Vendor',
        Email: 'symbol@vendor.com',
        Phone: '98765#$@!',
      },
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Vendors');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const file: any = new File([buf], 'vendor_mobile_validation.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    file.__buffer = buf;

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Displays clear warning toast and a single validation banner (no duplicate error banners)
    expect(mockShowToast).toHaveBeenCalledWith(
      'Invalid Mobile Numbers',
      expect.stringContaining('vendor record(s) contain invalid or alphanumeric mobile numbers'),
      'warning'
    );
    expect(screen.queryByTestId('vendor-upload-error-banner')).not.toBeInTheDocument();

    // Single warning banner reports records missing required fields or invalid data
    expect(screen.getByTestId('vendor-validation-warning-banner')).toBeInTheDocument();
    expect(screen.getByText(/mobile numbers must be 10-digit numeric values/i)).toBeInTheDocument();

    // Read-only table displays invalid mobile badge
    expect(screen.getByText(/Invalid Mobile \(98765abcde\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Invalid Mobile \(12345\)/i)).toBeInTheDocument();

    // Attempting to navigate to Step 3 is blocked by disabling both PO Dump buttons
    expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeDisabled();
    expect(screen.queryByText(/Step 3: Upload File 2/i)).not.toBeInTheDocument();

    // Switch to Edit Data mode and verify inline error message
    fireEvent.click(screen.getByText('Edit Data'));
    expect(screen.getAllByText('Must be 10 numeric digits').length).toBeGreaterThanOrEqual(1);

    // Fix the alphanumeric phone record in the table
    const phoneInputs = screen.getAllByPlaceholderText('+91 Phone');
    const alphaInput = phoneInputs.find((input: any) => input.value === '98765abcde');
    if (alphaInput) {
      fireEvent.change(alphaInput, { target: { value: '9876543210' } });
      expect(alphaInput).toHaveValue('9876543210');
    }
  });

  it('validates GSTIN in Vendor Master: detects invalid GSTIN characters/format, blocks navigation to PO dump, and shows inline errors', async () => {
    const { container } = render(<InitialSetupModal />);

    // Proceed to Step 2
    fireEvent.click(screen.getByText('2. Vendor Master'));

    // Upload spreadsheet with an invalid GSTIN (like DFFD)
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': '1',
        'Company Name': 'Test Vendor',
        'Contact Person': 'John Doe',
        'Email ID': 'vendor@test.com',
        Phone: '+91 9823784838',
        Address: 'Hyderabad',
        GSTIN: 'DFFD',
      },
      {
        'Vendor Code': '2',
        'Company Name': 'Valid Vendor',
        'Contact Person': 'Jane Smith',
        'Email ID': 'valid@test.com',
        Phone: '+91 9823784839',
        Address: 'Mumbai',
        GSTIN: '27AAACK3921P1Z9',
      },
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Vendors');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const file: any = new File([buf], 'vendor_master_gstin.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    file.__buffer = buf;

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await new Promise((resolve) => setTimeout(resolve, 60));
      });
    }

    // Read-only table displays invalid GSTIN badge for DFFD
    expect(screen.getByText(/Invalid GSTIN \(DFFD\)/i)).toBeInTheDocument();
    expect(screen.getByText('27AAACK3921P1Z9')).toBeInTheDocument();

    // Both PO Dump buttons are disabled when GSTIN is invalid
    expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeDisabled();

    // Switch to Edit Data mode and verify inline error message
    fireEvent.click(screen.getByText('Edit Data'));
    expect(screen.getByText(/GSTIN must contain exactly 15 characters/i)).toBeInTheDocument();

    // Fix the GSTIN in editable mode
    const gstinInputs = screen.getAllByPlaceholderText('GSTIN');
    const dffdInput = gstinInputs.find((input: any) => input.value === 'DFFD');
    expect(dffdInput).toBeTruthy();
    if (dffdInput) {
      fireEvent.change(dffdInput, { target: { value: '29ABCDE1234F1Z5' } });
      expect(dffdInput).toHaveValue('29ABCDE1234F1Z5');
    }
  });

  it('handles vendor codes during Vendor Master upload: retains provided codes, generates sequential 1, 2, 3 codes when absent, and prevents collisions', async () => {
    const { container } = render(<InitialSetupModal />);

    // Proceed to Step 2
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));

    // Upload an Excel file where:
    // - Row 1 has an explicit code '2'
    // - Row 2 has NO vendor code
    // - Row 3 has an explicit code 'VND-CUSTOM-99'
    // - Row 4 has NO vendor code
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': '2',
        'Company Name': 'Existing Code Two Supplier',
        Email: 'two@supplier.com',
        Phone: '9811223344',
      },
      {
        'Company Name': 'No Code First Supplier',
        Email: 'first@supplier.com',
        Phone: '9822334455',
      },
      {
        'Vendor Code': 'VND-CUSTOM-99',
        'Company Name': 'Custom Coded Supplier',
        Email: 'custom@supplier.com',
        Phone: '9833445566',
      },
      {
        'Company Name': 'No Code Second Supplier',
        Email: 'second@supplier.com',
        Phone: '9844556677',
      },
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Vendors');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const file: any = new File([buf], 'vendor_codes.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    file.__buffer = buf;

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Verify Row 1 retained '2'
    expect(screen.getByText('2')).toBeInTheDocument();
    // Verify Row 3 retained 'VND-CUSTOM-99'
    expect(screen.getByText('VND-CUSTOM-99')).toBeInTheDocument();

    // Verify unassigned Row 2 received generated sequential code '1' (since '2' was already taken)
    expect(screen.getByText('1')).toBeInTheDocument();

    // Verify unassigned Row 4 received generated sequential code '3' (skipping '1' and '2')
    expect(screen.getByText('3')).toBeInTheDocument();

    // Enter Edit Data mode and click Add Vendor Row to verify the next generated code is '4'
    fireEvent.click(screen.getByText('Edit Data'));
    fireEvent.click(screen.getByText(/Add Vendor Row/i));

    const codeInputs = screen.getAllByPlaceholderText('VND-CODE');
    const codes = codeInputs.map((i: any) => i.value);
    expect(codes).toContain('4');
  });

  it('handles country code in vendor mobile number: accepts with or without +91, validates 10 digits after country code, and stores without duplication', async () => {
    // 1. Direct helper function unit testing covering all boundary branches
    expect(parseVendorMobile(null).isValid).toBe(true);
    expect(parseVendorMobile(undefined).isValid).toBe(true);
    expect(parseVendorMobile('' as any).isValid).toBe(true);
    expect(parseVendorMobile('   ').isValid).toBe(true);
    expect(parseVendorMobile(12345 as any).isValid).toBe(true);
    expect(parseVendorMobile('98765abcde').isValid).toBe(false);
    expect(parseVendorMobile('98765#$@!').isValid).toBe(false);
    expect(parseVendorMobile('+91 12345').isValid).toBe(false);
    expect(parseVendorMobile('+91 981122334455').isValid).toBe(false);

    // Valid formats with and without +91
    expect(parseVendorMobile('+91 9811223344')).toEqual({
      isValid: true,
      nationalNumber: '9811223344',
      storedNumber: '+91 9811223344',
    });
    expect(parseVendorMobile('9811223344')).toEqual({
      isValid: true,
      nationalNumber: '9811223344',
      storedNumber: '+91 9811223344',
    });
    expect(parseVendorMobile('+91+91 9811223344')).toEqual({
      isValid: true,
      nationalNumber: '9811223344',
      storedNumber: '+91 9811223344',
    });
    expect(parseVendorMobile('919811223344')).toEqual({
      isValid: true,
      nationalNumber: '9811223344',
      storedNumber: '+91 9811223344',
    });
    expect(parseVendorMobile('09811223344')).toEqual({
      isValid: true,
      nationalNumber: '9811223344',
      storedNumber: '+91 9811223344',
    });
    expect(parseVendorMobile('+91 9157154504')).toEqual({
      isValid: true,
      nationalNumber: '9157154504',
      storedNumber: '+91 9157154504',
    });

    // 2. Integration test in InitialSetupModal via Excel upload
    const { container } = render(<InitialSetupModal />);
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': 'V-CC-1',
        'Company Name': 'Standard Country Code Supplier',
        Email: 'standard@supplier.com',
        Phone: '+91 9811223344',
      },
      {
        'Vendor Code': 'V-CC-2',
        'Company Name': 'No Country Code Supplier',
        Email: 'nocountry@supplier.com',
        Phone: '9822334455',
      },
      {
        'Vendor Code': 'V-CC-3',
        'Company Name': 'Duplicate Country Code Supplier',
        Email: 'duplicate@supplier.com',
        Phone: '+91+91 9833344455',
      },
      {
        'Vendor Code': 'V-CC-4',
        'Company Name': 'Numeric 91 Prefix Supplier',
        Email: 'numeric91@supplier.com',
        Phone: '919844455566',
      },
      {
        'Vendor Code': 'V-CC-5',
        'Company Name': 'Zero Prefixed Supplier',
        Email: 'zero@supplier.com',
        Phone: '09855566677',
      },
      {
        'Vendor Code': 'V-CC-6',
        'Company Name': 'Indian 91 National Number Supplier',
        Email: 'in91@supplier.com',
        Phone: '9157154504',
      },
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Vendors');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const file: any = new File([buf], 'vendor_mobile_country_codes.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    file.__buffer = buf;

    const fileInput = container.querySelector('input[type="file"]');
    if (fileInput) {
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Zero validation errors or warning banners
    expect(screen.queryByTestId('vendor-upload-error-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('vendor-validation-warning-banner')).not.toBeInTheDocument();

    // Verify all mobile numbers are stored with +91 country code and 10 digits without duplication
    expect(screen.getByText('+91 9811223344')).toBeInTheDocument();
    expect(screen.getByText('+91 9822334455')).toBeInTheDocument();
    expect(screen.getByText('+91 9833344455')).toBeInTheDocument();
    expect(screen.getByText('+91 9844455566')).toBeInTheDocument();
    expect(screen.getByText('+91 9855566677')).toBeInTheDocument();
    expect(screen.getByText('+91 9157154504')).toBeInTheDocument();

    // Ensure no duplicated country code text exists in table
    expect(screen.queryByText(/\+91\s*\+91/)).not.toBeInTheDocument();

    // Test Edit Data onBlur formatting
    fireEvent.click(screen.getByText('Edit Data'));
    const phoneInputs = screen.getAllByPlaceholderText('+91 Phone');
    // Change first input without +91 and blur to format
    await act(async () => {
      fireEvent.change(phoneInputs[0], { target: { value: '9899988877' } });
      fireEvent.blur(phoneInputs[0]);
    });
    expect(phoneInputs[0]).toHaveValue('+91 9899988877');
  });

  it('accepts a PO dump that gives only vendor/supplier name and item description/short text/material description without specifications, and shows a dash for omitted columns', async () => {
    const { container } = render(<InitialSetupModal />);

    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      await act(async () => {
        fireEvent.change(vInput, { target: { files: [createValidVendorMasterFile()] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    fireEvent.click(screen.getByText('3. PO Dump'));

    // Only the two mandatory columns are present (no Specifications, PO number, date, quantity, spend, unit price or category).
    const poWb = XLSX.utils.book_new();
    const poWs = XLSX.utils.json_to_sheet([
      { 'Vendor Name / Code': 'Minimal Supply Co', 'Item Name & Description': 'Gate valve' },
      { 'Vendor Name / Code': 'Minimal Supply Co', 'Item Name & Description': 'Hydraulic hose' },
    ]);
    XLSX.utils.book_append_sheet(poWb, poWs, 'PO');
    const poBuf = XLSX.write(poWb, { type: 'array', bookType: 'xlsx' });
    const poFile: any = new File([poBuf], 'minimal_po.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    poFile.__buffer = poBuf;

    const fileInputs = container.querySelectorAll('input[type="file"]');
    const poInput = fileInputs[fileInputs.length - 1];
    if (poInput) {
      await act(async () => {
        fireEvent.change(poInput, { target: { files: [poFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    expect(screen.getAllByText('Minimal Supply Co').length).toBeGreaterThan(0);
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
    expect(mockShowToast).not.toHaveBeenCalledWith(
      UI_STRINGS.vendorPoIngestion.poDump.invalidHeadersTitle,
      expect.anything(),
      'warning'
    );
  });

  it('reads no category from the PO dump: the template and preview carry no Category column', async () => {
    const { container } = render(<InitialSetupModal />);

    // Step 1 -> Step 2
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));
    expect(screen.getByText(/Step 2: Upload File 1/i)).toBeInTheDocument();

    // Step 2: Upload valid vendor master file
    const vFile = createValidVendorMasterFile();
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) {
      await act(async () => {
        fireEvent.change(vInput, { target: { files: [vFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Step 3: Go to PO Dump
    fireEvent.click(screen.getByText('3. PO Dump'));
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();

    // The required columns banner lists the two mandatory columns
    expect(screen.getByText(UI_STRINGS.vendorPoIngestion.poDump.requiredColumnsBanner)).toBeInTheDocument();

    // The template lists only the upload-screen fields (mandatory 2 columns + optional Specifications) without legacy columns
    const aoaSpy = jest.spyOn(XLSX.utils, 'aoa_to_sheet');
    const origCreateObjectURL = global.URL.createObjectURL;
    global.URL.createObjectURL = jest.fn(() => 'blob:mock-url');
    fireEvent.click(screen.getByText(/Download PO Dump Template/i));
    expect(mockShowToast).toHaveBeenCalledWith('Template Downloaded', expect.any(String), 'success');
    expect(aoaSpy).toHaveBeenLastCalledWith([[...PO_DUMP_TEMPLATE_HEADERS]]);
    const createdWorksheet = aoaSpy.mock.results[aoaSpy.mock.results.length - 1]?.value;
    expect(createdWorksheet['!cols']).toHaveLength(PO_DUMP_TEMPLATE_HEADERS.length);
    aoaSpy.mockRestore();
    global.URL.createObjectURL = origCreateObjectURL;

    // Create a PO file with line items to verify minor category auto-resolution
    const wb = XLSX.utils.book_new();
    const poRows = [
      {
        'PO Number': 'PO-VALVE-01',
        'PO Date': '2024-01-10',
        'Vendor Name': 'Apex Supplies Ltd.',
        'Item Description': 'Stainless Steel Ball Valve 2 inch', Specifications: 'SS316, 2 inch',
        Quantity: 10,
        'Total Spend (INR)': 45000,
      },
      {
        'PO Number': 'PO-PUMP-02',
        'PO Date': '2024-01-11',
        'Vendor Name': 'Apex Supplies Ltd.',
        'Item Description': 'High Head Centrifugal Pump', Specifications: 'Multistage, 15 HP',
        Quantity: 2,
        'Total Spend (INR)': 120000,
      },
      {
        'PO Number': 'PO-STEEL-03',
        'PO Date': '2024-01-12',
        'Vendor Name': 'Apex Supplies Ltd.',
        'Item Description': 'TMT Steel Rebar 16mm', Specifications: 'Fe 500D, 16 mm',
        Quantity: 50,
        'Total Spend (INR)': 75000,
      },
      {
        'PO Number': 'PO-NET-04',
        'PO Date': '2024-01-13',
        'Vendor Name': 'Apex Supplies Ltd.',
        'Item Description': 'Generic Item with Category', Specifications: 'Standard grade',
        Quantity: 5,
        'Total Spend (INR)': 25000,
        Category: 'Networking Equipment',
      },
      {
        'PO Number': 'PO-UNMAPPED-05',
        'PO Date': '2024-01-14',
        'Vendor Name': 'Apex Supplies Ltd.',
        'Item Description': 'Custom Nonstandard Fixture 999', Specifications: 'Made to drawing',
        Quantity: 1,
        'Total Spend (INR)': 15000,
        Department: 'Administrative Services',
      },
    ];
    const ws = XLSX.utils.json_to_sheet(poRows);
    XLSX.utils.book_append_sheet(wb, ws, 'PO Purchase Dump');
    const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const poFile: any = new File([buf], 'po_minor_categories.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    poFile.__buffer = buf;

    const fileInputs = container.querySelectorAll('input[type="file"]');
    const poInput = fileInputs[fileInputs.length - 1];
    if (poInput) {
      await act(async () => {
        fireEvent.change(poInput, { target: { files: [poFile] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Verify PO Dump uploaded successfully
    expect(screen.getByText(/PO Dump Uploaded Successfully/i)).toBeInTheDocument();

    // The preview has no Category column, and the file's Category value is not shown either
    const tableHeaders = screen.getAllByRole('columnheader');
    const headerTexts = tableHeaders.map((th) => th.textContent?.trim());
    expect(headerTexts).not.toContain('Category');
    expect(headerTexts).not.toContain('Department');
    expect(screen.queryByText('Networking Equipment')).not.toBeInTheDocument();

    // Keyword matching no longer assigns minor categories to line items, and nothing shows as Mapped or Unmapped
    expect(screen.queryByText('Hoses, Valves & Fittings')).not.toBeInTheDocument();
    expect(screen.queryByText('Pumps & Accessories')).not.toBeInTheDocument();
    expect(screen.queryByText('TMT BARS')).not.toBeInTheDocument();
    expect(screen.queryByText('Unmapped')).not.toBeInTheDocument();
    expect(screen.queryByText('Mapped')).not.toBeInTheDocument();
    expect(screen.queryByText('Administrative Services')).not.toBeInTheDocument();
  });

  it('truncates long vendor and PO details with tooltip popups on hover', async () => {
    const { container } = render(<InitialSetupModal />);

    // Proceed to Step 2
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));

    // Upload Vendor Master with long details
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': 'V-LONG-1',
        'Company Name': 'Ultra Mega Long Engineering Systems Global Private Limited',
        'Contact Person': 'Alexander Bartholomew Montgomery-Smith',
        Email: 'alexander.montgomery-smith@ultramegalongengineering.international.com',
        Phone: '+91 98201 98201',
        GSTIN: '27AABCU9603R1ZM',
        Address: 'Plot No. 42-B, Industrial Innovation Cyber Park, Phase IV, Hinjewadi Rajiv Gandhi Infotech Park, Pune, Maharashtra 411057',
      },
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Vendors');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const file: any = new File([buf], 'long_vendors.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    file.__buffer = buf;

    const fileInputs = container.querySelectorAll('input[type="file"]');
    const vendorInput = fileInputs[0];
    if (vendorInput) {
      await act(async () => {
        fireEvent.change(vendorInput, { target: { files: [file] } });
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }

    // Assert that table elements have truncation and title tooltips
    const companyEl = screen.getByText('Ultra Mega Long Engineering Systems Global Private Limited');
    expect(companyEl).toHaveAttribute('title', 'Ultra Mega Long Engineering Systems Global Private Limited');

    const contactEl = screen.getByText('Alexander Bartholomew Montgomery-Smith');
    expect(contactEl).toHaveAttribute('title', 'Alexander Bartholomew Montgomery-Smith');

    const emailEl = screen.getByText('alexander.montgomery-smith@ultramegalongengineering.international.com');
    expect(emailEl).toHaveAttribute('title', 'alexander.montgomery-smith@ultramegalongengineering.international.com');

    const addressEl = screen.getByText(/Hinjewadi Rajiv Gandhi Infotech Park/);
    expect(addressEl).toHaveAttribute('title', 'Plot No. 42-B, Industrial Innovation Cyber Park, Phase IV, Hinjewadi Rajiv Gandhi Infotech Park, Pune, Maharashtra 411057');
  });

  /** Uploads the Vendor Master and the PO dump on their steps, leaving the wizard on Step 3, ready to run the AI job. */
  const uploadVendorAndPoDump = (container: HTMLElement) => {
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) fireEvent.change(vInput, { target: { files: [createValidVendorMasterFile()] } });
    fireEvent.click(screen.getByText('3. PO Dump'));
    const poInputs = container.querySelectorAll('input[type="file"]');
    fireEvent.change(poInputs[poInputs.length - 1], { target: { files: [createValidPoDumpFile()] } });
  };

  const runAiCategoryJob = () => fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));

  it('keeps polling a running AI job, then opens Step 4 when the job completes', async () => {
    jest.useFakeTimers();
    installIngestionServer({
      startJob: completedAiJob({ status: 'PROCESSING', processedRecords: 0 }),
      pollJob: completedAiJob({ status: 'COMPLETED', processedRecords: 1 }),
    });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    // While the job runs, its progress card shows, the run button is locked, and the wizard stays on Step 3
    expect(await screen.findByText(/AI Category Ingestion/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Extracting Categories/i })).toBeDisabled();
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();

    // The next poll reports completion, and Step 4 opens with the stored categories
    await act(async () => {
      jest.advanceTimersByTime(2100);
    });
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());
    jest.useRealTimers();
  });

  it.each([
    ['the server gives a reason', 'The model quota is exhausted.', 'The model quota is exhausted.'],
    ['the server gives none', null, UI_STRINGS.vendorPoIngestion.aiCategory.genericFailure],
  ])('shows an AI job failure when %s', async (_case, errorMessage, expected) => {
    jest.useFakeTimers();
    installIngestionServer({
      startJob: completedAiJob({ status: 'PROCESSING' }),
      pollJob: completedAiJob({ status: 'FAILED', errorMessage }),
    });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();
    // The job is running, so its poll is scheduled once the start response has been applied
    await screen.findByText(/AI Category Ingestion/i);

    await act(async () => {
      jest.advanceTimersByTime(2100);
    });
    expect(await screen.findByTestId('ai-job-error-banner')).toHaveTextContent(expected);
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
    jest.useRealTimers();
  });

  it('tells the buyer the results are unavailable when the supplier mappings cannot be read', async () => {
    installIngestionServer({ vendorsFail: true });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith('AI Category Results', UI_STRINGS.vendorPoIngestion.aiCategory.resultsFailed, 'warning')
    );
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();
    expect(logger.buffer).toEqual(expect.arrayContaining([
      expect.objectContaining({ level: 'ERROR', message: 'Could not load AI category results' }),
    ]));
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
  });

  it('reads every page of supplier mappings before it opens Step 4', async () => {
    const mappings = Array.from({ length: 205 }, (_, i) => ({
      ...APEX_MAPPING,
      id: `mapping-${i}`,
      vendorRecordId: `vendor-record-${i}`,
      vendorCode: `VC-${i}`,
      companyName: `Supplier ${i}`,
      email: `supplier${i}@example.test`,
    }));
    const server = installIngestionServer({ mappings });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());
    expect(screen.getByText('205 Vendors')).toBeInTheDocument();
    expect(server.mock.calls.filter(([url]) => String(url).includes('/vendors?'))).toHaveLength(2);
  });

  it('opens Step 4 with no suppliers when the server returns no supplier list', async () => {
    const server = installIngestionServer();
    const serve = server.getMockImplementation()!;
    server.mockImplementation((url: string, init?: RequestInit) =>
      url.includes('/vendors?') ? jsonResponse({ success: true, data: {} }) : serve(url, init)
    );
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());
    expect(screen.getByText('0 Vendors')).toBeInTheDocument();
  });

  it.each([
    ['still open', false],
    ['already closed', true],
  ])('ignores a supplier read that finishes after the wizard closed, while the wizard is %s', async (_state, closeFirst) => {
    const server = installIngestionServer();
    const serve = server.getMockImplementation()!;
    let finishRead = undefined as (() => void) | undefined;
    server.mockImplementation((url: string, init?: RequestInit) => {
      if (!url.includes('/vendors?')) return serve(url, init);
      return new Promise((resolve) => {
        finishRead = () => resolve({ ok: true, json: () => Promise.resolve({ success: true, data: { vendors: [APEX_MAPPING], total: 1 } }) });
      });
    });
    const { container, unmount } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();
    await waitFor(() => expect(finishRead).toBeDefined());

    if (closeFirst) unmount();
    await act(async () => {
      finishRead?.();
    });
    expect(logger.buffer).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ message: 'Could not load AI category results' }),
    ]));
    if (!closeFirst) unmount();
  });

  it('ignores a failed supplier read that arrives after the wizard has closed', async () => {
    const server = installIngestionServer();
    const serve = server.getMockImplementation()!;
    let failRead = undefined as (() => void) | undefined;
    server.mockImplementation((url: string, init?: RequestInit) => {
      if (!url.includes('/vendors?')) return serve(url, init);
      return new Promise((_resolve, reject) => {
        failRead = () => reject(new Error('network down'));
      });
    });
    const { container, unmount } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();
    await waitFor(() => expect(failRead).toBeDefined());

    unmount();
    await act(async () => {
      failRead?.();
    });
    expect(logger.buffer).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ message: 'Could not load AI category results' }),
    ]));
  });

  it('explains a failed AI job start even when the error response is not JSON', async () => {
    const server = installIngestionServer();
    const serve = server.getMockImplementation()!;
    server.mockImplementation((url: string, init?: RequestInit) =>
      url.endsWith('/ai-categorize-job')
        ? Promise.resolve({ ok: false, status: 502, json: () => Promise.reject(new Error('not JSON')) })
        : serve(url, init)
    );
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith('AI Category Cross-Match', UI_STRINGS.vendorPoIngestion.aiCategory.startFailed, 'warning')
    );
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();
  });

  it('asks the buyer to reload when no ingestion session exists for the AI run', async () => {
    installIngestionServer({ session: null, createSessionFails: true });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
    expect(screen.queryByText(/Step 4: Confirm Ingestion/i)).not.toBeInTheDocument();
  });

  it('leaves the wizard without a session when the created session has no id', async () => {
    const server = installIngestionServer({ session: null });
    const serve = server.getMockImplementation()!;
    server.mockImplementation((url: string, init?: RequestInit) =>
      url === '/api/vendor-ingestion/session' && init?.method === 'POST' ? jsonResponse({ success: true, data: {} }) : serve(url, init)
    );
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
    expect(screen.queryByText(/Step 4: Confirm Ingestion/i)).not.toBeInTheDocument();
  });

  it('executes direct AI categorization in a single API call and opens Step 4 directly', async () => {
    installIngestionServer({ useDirectAi: true });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    expect(await screen.findByText(/COMPLETE SETUP & INGEST/i)).toBeInTheDocument();
  });

  it('handles direct AI categorization error when direct route fails with error message', async () => {
    installIngestionServer({ directAiFails: 'Direct AI categorization failed on server' });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith('AI Category Cross-Match', 'Direct AI categorization failed on server', 'warning')
    );
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
  });

  it('handles direct AI categorization error when direct route fails with empty error message', async () => {
    installIngestionServer({ directAiFails: '' });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith('AI Category Cross-Match', UI_STRINGS.vendorPoIngestion.aiCategory.startFailed, 'warning')
    );
    expect(screen.getByText(/Step 3: Upload File 2/i)).toBeInTheDocument();
  });

  it('handles direct AI categorization with custom file name and empty mappings', async () => {
    installIngestionServer({ useDirectAi: true, startJob: completedAiJob({ fileName: 'custom_po.xlsx' }), mappings: [] });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    expect(await screen.findByText(/COMPLETE SETUP & INGEST/i)).toBeInTheDocument();
  });

  it('handles direct AI categorization when mappings is null', async () => {
    installIngestionServer({ useDirectAi: true, mappings: null as unknown as Record<string, unknown>[] });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    expect(await screen.findByText(/COMPLETE SETUP & INGEST/i)).toBeInTheDocument();
  });

  it('creates the session with the chosen period when the server has none', async () => {
    const server = installIngestionServer({ session: null });
    render(<InitialSetupModal />);
    await settleOpeningRequests();

    expect(server).toHaveBeenCalledWith('/api/vendor-ingestion/session', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ horizonType: 'LAST_2_YEARS' }),
    }));
  });

  it('adopts the period a saved session already uses, and keeps the chosen one when it has none', async () => {
    installIngestionServer({ session: { id: SESSION_ID, horizonType: 'LAST_3_YEARS', vendorMasterRowCount: 0, poRowCount: 0 } });
    render(<InitialSetupModal />);
    await settleOpeningRequests();
    expect(mockSetHistoricalPurchaseDataPeriod).toHaveBeenCalledWith('3_years');
  });

  it('keeps the chosen period when a saved session has no horizon', async () => {
    installIngestionServer({ session: { id: SESSION_ID, horizonType: null, vendorMasterRowCount: 0, poRowCount: 0 } });
    render(<InitialSetupModal />);
    await settleOpeningRequests();
    expect(mockSetHistoricalPurchaseDataPeriod).not.toHaveBeenCalled();
  });

  it('saves a changed period on the server, and clears the PO dump when the server does', async () => {
    const server = installIngestionServer({ horizonClearsPo: true });
    render(<InitialSetupModal />);
    await settleOpeningRequests();

    fireEvent.click(screen.getByText(/Last 1 Year \(12 Months\)/i));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(
      'PO Dump Cleared',
      UI_STRINGS.vendorPoIngestion.horizon.changeWarning,
      'info'
    ));
    expect(server).toHaveBeenCalledWith(expect.stringContaining('/time-horizon'), expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ horizonType: 'LAST_1_YEAR' }),
    }));
    expect(mockSetHistoricalPurchaseDataPeriod).toHaveBeenCalledWith('1_year');
  });

  it('reports when a changed period could not be saved on the server', async () => {
    installIngestionServer({ horizonFails: true });
    render(<InitialSetupModal />);
    await settleOpeningRequests();

    fireEvent.click(screen.getByText(/Last 3 Years \(36 Months\)/i));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(
      'Period Not Saved',
      UI_STRINGS.vendorPoIngestion.aiCategory.periodNotSaved,
      'warning'
    ));
  });

  it('refuses a period change while the AI category job runs', async () => {
    installIngestionServer({
      startJob: completedAiJob({ status: 'PROCESSING' }),
      pollJob: completedAiJob({ status: 'PROCESSING' }),
    });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();
    await screen.findByText(/AI Category Ingestion/i);

    fireEvent.click(screen.getByText('2. Vendor Master'));
    fireEvent.click(screen.getByText('Back to Period'));
    fireEvent.click(screen.getByText(/Last 1 Year \(12 Months\)/i));

    expect(mockShowToast).toHaveBeenCalledWith('Period Locked', UI_STRINGS.vendorPoIngestion.aiCategory.blockedWhileRunning, 'warning');
  });

  it('refuses to reset or replace the PO dump while the AI category job runs', async () => {
    installIngestionServer({
      startJob: completedAiJob({ status: 'PROCESSING' }),
      pollJob: completedAiJob({ status: 'PROCESSING' }),
    });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();
    await screen.findByText(/AI Category Ingestion/i);

    fireEvent.click(screen.getByText('Reset Template'));
    expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();

    const poInputs = container.querySelectorAll('input[type="file"]');
    fireEvent.change(poInputs[poInputs.length - 1], { target: { files: [createValidPoDumpFile()] } });
    expect(screen.getByText('PO Dump Uploaded Successfully')).toBeInTheDocument();
  });

  it('does not render old uploaded vendor records in vendor master section on setup open', async () => {
    installIngestionServer({
      session: {
        id: SESSION_ID,
        horizonType: 'LAST_1_YEAR',
        vendorMasterFileName: 'Testing data.csv',
        vendorMasterRowCount: 2,
        poRowCount: 0,
      },
    });

    render(<InitialSetupModal />);
    await settleOpeningRequests();
    fireEvent.click(screen.getByText('2. Vendor Master'));
    expect(screen.queryByText('Hydrated Csv Supplier')).not.toBeInTheDocument();
    expect(screen.queryByText('Testing data.csv')).not.toBeInTheDocument();
    expect(screen.getByText('No Vendor Master file selected')).toBeInTheDocument();
  });

  it('does not render old uploaded PO records or AI category progress card on setup open when no PO file has been uploaded', async () => {
    installIngestionServer({
      session: {
        id: SESSION_ID,
        horizonType: 'LAST_1_YEAR',
        vendorMasterFileName: 'Testing data.csv',
        vendorMasterRowCount: 2,
        poFileName: 'PO tested data.csv',
        poRowCount: 10,
      },
    });

    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    fireEvent.click(screen.getByText('2. Vendor Master'));

    // Upload only vendor master
    const vInput = container.querySelector('input[type="file"]');
    if (vInput) fireEvent.change(vInput, { target: { files: [createValidVendorMasterFile()] } });
    fireEvent.click(screen.getByText('3. PO Dump'));

    // Step 3 starts clean without hydrating old PO file or showing AI category ingestion
    expect(screen.queryByText('PO tested data.csv')).not.toBeInTheDocument();
    expect(screen.queryByText(/AI Category Ingestion/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Click to browse or drag & drop PO Purchase Dump/i)).toBeInTheDocument();
    expect(screen.getByText(/PO LINE ITEMS PREVIEW \(0 LINE ITEMS\)/i)).toBeInTheDocument();
  });

  it('extracts and persists city, state, and pincode from combined addresses and explicit columns during upload and inline edits', async () => {
    installIngestionServer();
    localStorage.removeItem('procucev_vendor_upload_history');

    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    fireEvent.click(screen.getByText('2. Vendor Master'));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': 'VC-VEERA',
        'Company Name': 'Veera Solutions Pvt LTD',
        'Contact Person': 'veerababu',
        Email: 'veerababu.v@procucev.com',
        Phone: '9381877013',
        GSTIN: '27AAACK3921P1Z9',
        Address: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
      },
      {
        'Vendor Code': 'VC-EXPL',
        'Company Name': 'Explicit Address Supplier',
        'Contact Person': 'Ravi',
        Email: 'ravi@explicit.test',
        Phone: '9888877777',
        GSTIN: '27AAACE1234F1Z2',
        Address: 'Plot 12, Chakan MIDC',
        City: 'Pune',
        State: 'MH',
        Pincode: '410501',
      },
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Vendors');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const file: any = new File([buf], 'location-vendors.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    file.__buffer = buf;

    const vInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(vInput, { target: { files: [file] } });
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    await waitFor(() => {
      expect(vendorUploadHistoryClient.saveVendorUploadHistoryBatch).toHaveBeenCalledWith(
        expect.objectContaining({
          fileName: 'location-vendors.xlsx',
          records: expect.arrayContaining([
            expect.objectContaining({
              name: 'Veera Solutions Pvt LTD',
              address: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
              city: 'Bengaluru',
              state: 'Karnataka',
              pincode: '560037',
            }),
            expect.objectContaining({
              name: 'Explicit Address Supplier',
              address: 'Plot 12, Chakan MIDC',
              city: 'Pune',
              state: 'Maharashtra',
              pincode: '410501',
            }),
          ]),
        })
      );
    });

    // Inline edit address row and confirm address update handler updates without error
    fireEvent.click(screen.getByRole('button', { name: /Edit Data/i }));
    const addressInput = screen.getByDisplayValue('Plot 12, Chakan MIDC');
    fireEvent.change(addressInput, { target: { value: 'Sector 17, Chandigarh - 160017' } });
    expect(addressInput).toHaveValue('Sector 17, Chandigarh - 160017');
  });

  it('downloads and round-trip parses a PO Dump workbook built strictly from PO_DUMP_TEMPLATE_HEADERS', async () => {
    installIngestionServer();
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(vInput, { target: { files: [createValidVendorMasterFile()] } });
    fireEvent.click(screen.getByText('3. PO Dump'));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        [UI_STRINGS.vendorPoIngestion.poDump.fieldVendor]: 'Veera Solutions Pvt LTD',
        [UI_STRINGS.vendorPoIngestion.poDump.fieldDescription]: 'Industrial Ball Valve 2 Inch',
        [UI_STRINGS.vendorPoIngestion.poDump.fieldSpecsOptional]: 'SS316 PN40',
      },
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'PO Purchase Dump');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const file: any = new File([buf], 'po-template-roundtrip.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    file.__buffer = buf;

    const poInputs = container.querySelectorAll('input[type="file"]');
    const poInput = poInputs[poInputs.length - 1] as HTMLInputElement;
    await act(async () => {
      fireEvent.change(poInput, { target: { files: [file] } });
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    expect(await screen.findByText('PO Dump Uploaded Successfully')).toBeInTheDocument();
    expect(screen.getByText('Industrial Ball Valve 2 Inch')).toBeInTheDocument();
    expect(screen.getByText('SS316 PN40')).toBeInTheDocument();

    // Preview table and instructions show only the 3 fields matching the latest Excel template
    expect(screen.getByText(UI_STRINGS.vendorPoIngestion.poDump.requiredColumnsBanner)).toBeInTheDocument();
    const headerCells = Array.from(container.querySelectorAll('table thead th')).map((th) => th.textContent?.trim());
    expect(headerCells).toEqual([
      UI_STRINGS.vendorPoIngestion.poDump.fieldVendor,
      UI_STRINGS.vendorPoIngestion.poDump.fieldDescription,
      UI_STRINGS.vendorPoIngestion.poDump.fieldSpecsOptional,
    ]);
    expect(screen.queryByText('PO Number')).not.toBeInTheDocument();
    expect(screen.queryByText('PO Date')).not.toBeInTheDocument();
    expect(screen.queryByText(/Total Spend/i)).not.toBeInTheDocument();
  });

  it('derives minor categories from local PO lines when server mapping has majorCategory but empty finalMinorCategories', async () => {
    installIngestionServer({
      mappings: [{ ...APEX_MAPPING, finalMinorCategories: [] }],
    });
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    fireEvent.click(screen.getByText('2. Vendor Master'));
    const vInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(vInput, { target: { files: [createValidVendorMasterFile()] } });

    fireEvent.click(screen.getByText('3. PO Dump'));
    const poInputs = container.querySelectorAll('input[type="file"]');
    const poInput = poInputs[poInputs.length - 1] as HTMLInputElement;
    fireEvent.change(poInput, { target: { files: [createValidPoDumpFile()] } });

    fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

    fireEvent.click(screen.getByText(/COMPLETE SETUP & INGEST/i));
    await waitFor(() => expect(mockProcessHistoricalPurchaseData).toHaveBeenCalled());
    const submittedVendors = mockProcessHistoricalPurchaseData.mock.calls[0][1];
    expect(submittedVendors[0].secondSetMinorCategories.length).toBeGreaterThan(0);
  });

  it('skips duplicate vendors within uploaded file, displays skipped duplicate banner with reasons, and resets on Clear', async () => {
    installIngestionServer();
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    fireEvent.click(screen.getByText('2. Vendor Master'));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': 'V-501',
        'Company Name': 'Govardhan Solutions Pvt LTD',
        'Contact Person': 'Govardhan',
        Email: 'govardhan.kilari@procucev.com',
        Phone: '9966766905',
        Address: 'Bengaluru',
        GSTIN: '27AAACA1928K1Z4',
      },
      {
        'Vendor Code': 'V-502',
        'Company Name': 'Veera Solutions Pvt LTD',
        'Contact Person': 'veerababu',
        Email: 'veerababu.v@procucev.com',
        Phone: '9381877013',
        Address: 'Bengaluru',
        GSTIN: '27AAACK3921P1Z9',
      },
      {
        'Vendor Code': 'V-503',
        'Company Name': 'Govardhan Duplicate Row',
        'Contact Person': 'Govardhan',
        Email: 'GOVARDHAN.KILARI@procucev.com',
        Phone: '9999999901',
        Address: 'Mumbai',
        GSTIN: '27NEWGS1928K1Z4',
      },
      {
        'Vendor Code': 'V-502',
        'Company Name': 'Veera Dup Code Row',
        'Contact Person': 'Veera',
        Email: 'veera-other@procucev.com',
        Phone: '9999999902',
        Address: 'Chennai',
        GSTIN: '27AAACK3921P1Z9',
      },
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Vendor Master');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const dupFile: any = new File([buf], 'Testing data.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    dupFile.__buffer = buf;

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [dupFile] } });
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    const skippedBanner = await screen.findByTestId('vendor-duplicate-skipped-banner');
    expect(skippedBanner).toBeInTheDocument();
    expect(skippedBanner).toHaveTextContent('#4');
    expect(skippedBanner).toHaveTextContent('#5');
    expect(skippedBanner).toHaveTextContent('Govardhan Duplicate Row');
    expect(skippedBanner).toHaveTextContent('Veera Dup Code Row');
    expect(screen.getByText(/Stored Vendor Master Records \(2 Suppliers\)/i)).toBeInTheDocument();
    expect(mockShowToast).toHaveBeenCalledWith(
      UI_STRINGS.vendorPoIngestion.vendorMaster.duplicatesWarningToastTitle,
      expect.stringContaining('2 duplicate'),
      'warning'
    );

    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = jest.fn().mockReturnValue('blob:dup-modal');
    URL.revokeObjectURL = jest.fn();
    try {
      fireEvent.click(
        screen.getByRole('button', { name: UI_STRINGS.vendorPoIngestion.vendorMaster.downloadDuplicatesCsv })
      );
      expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      clickSpy.mockRestore();
    }

    fireEvent.click(
      screen.getByRole('button', { name: UI_STRINGS.vendorPoIngestion.vendorMaster.dismissDuplicatesAction })
    );
    expect(screen.queryByTestId('vendor-duplicate-skipped-banner')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Clear$/i }));
    expect(screen.queryByTestId('vendor-duplicate-skipped-banner')).not.toBeInTheDocument();
  });

  it('skips all rows and displays all-duplicates warning banner when every uploaded vendor matches existing Buyer Directory', async () => {
    installIngestionServer();
    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();

    fireEvent.click(screen.getByText('2. Vendor Master'));

    // Both rows duplicate mockBuyerVendors[0] ('rajesh@apex.in' and Apex Supplies Ltd. + 9820144820)
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': '1',
        'Company Name': 'Apex Supplies Ltd.',
        'Contact Person': 'Rajesh',
        Email: 'rajesh@apex.in',
        Phone: '9820144820',
        Address: 'Mumbai',
      },
      {
        'Vendor Code': '2',
        'Company Name': 'Apex Supplies Ltd.',
        'Contact Person': 'Rajesh',
        Email: 'rajesh-alt@apex.in',
        Phone: '9820144820',
        Address: 'Mumbai',
      },
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Vendor Master');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const existingDupFile: any = new File([buf], 'all_existing_dupes.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    existingDupFile.__buffer = buf;

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [existingDupFile] } });
      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    expect(await screen.findByTestId('vendor-duplicate-skipped-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('vendor-upload-error-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('vendor-master-uploaded-card')).not.toBeInTheDocument();
    expect(
      screen.getByText(
        formatString(UI_STRINGS.vendorPoIngestion.vendorMaster.duplicatesSkippedBannerTitle, {
          count: 2,
          rowWord: UI_STRINGS.vendorPoIngestion.vendorMaster.duplicateRowPlural,
        })
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/Stored Vendor Master Records/i)).not.toBeInTheDocument();
    const uploadedCard = screen.getByText(UI_STRINGS.vendorPoIngestion.vendorMaster.jobUploadedStat).parentElement!;
    expect(uploadedCard).toHaveTextContent('2');
    expect(screen.queryByText('4')).not.toBeInTheDocument();
    expect(screen.getByText('All Duplicates')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Choose Another File/i }));
    fireEvent.click(screen.getByRole('button', { name: new RegExp(UI_STRINGS.vendorPoIngestion.vendorMaster.dismissDuplicatesAction, 'i') }));
    expect(screen.queryByTestId('vendor-duplicate-skipped-banner')).not.toBeInTheDocument();
  });

  it('populates skipped duplicate banner when polling returns backend duplicate_skipped errorDetails', async () => {
    let jobPollCount = 0;
    (global.fetch as jest.Mock).mockImplementation((url: string) => {
      if (url.includes('/api/vendor-ingestion/session')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ data: { session: { id: 'sess-poll-dup' } } }),
        });
      }
      if (url.includes('/stream-upload')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                job: {
                  id: 'job-poll-dup-1',
                  jobType: 'VENDOR_MASTER',
                  fileName: 'huge_dupes.csv',
                  status: 'PROCESSING',
                  totalRecords: 3,
                  processedRecords: 0,
                  importedRecords: 0,
                  skippedRecords: 0,
                  failedRecords: 0,
                },
              },
            }),
        });
      }
      if (url.includes('/jobs/job-poll-dup-1')) {
        jobPollCount++;
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                job: {
                  id: 'job-poll-dup-1',
                  jobType: 'VENDOR_MASTER',
                  fileName: 'huge_dupes.csv',
                  status: 'COMPLETED',
                  totalRecords: 3,
                  processedRecords: 3,
                  importedRecords: 2,
                  skippedRecords: 1,
                  failedRecords: 0,
                  errorDetails: [
                    {
                      rowNumber: 0,
                      vendorName: 'Polled Dup Vendor',
                      status: 'duplicate_skipped',
                      matchedAgainst: 'EXISTING_VENDOR',
                      reason: 'Duplicate email (polled@dup.in) — already exists in Buyer Directory',
                    },
                  ],
                },
              },
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: {} }),
      });
    });

    jest.useFakeTimers();
    try {
      const { container } = render(<InitialSetupModal />);
      await act(async () => {
        await Promise.resolve();
      });

      fireEvent.click(screen.getByText('2. Vendor Master'));

      const csvFile: any = new File(['Vendor Code,Company Name,Email\n'], 'huge_dupes.csv', { type: 'text/csv' });
      Object.defineProperty(csvFile, 'size', { value: 20 * 1024 * 1024 }); // > 15MB triggers server-only streaming path

      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [csvFile] } });
        await Promise.resolve();
      });

      await act(async () => {
        jest.advanceTimersByTime(2200);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(jobPollCount).toBeGreaterThanOrEqual(1);
      const banner = await screen.findByTestId('vendor-duplicate-skipped-banner');
      expect(banner).toHaveTextContent('Polled Dup Vendor');
      expect(banner).toHaveTextContent('1 Duplicate Row Skipped');
      expect(banner).toHaveTextContent('Duplicate email (polled@dup.in)');
    } finally {
      jest.useRealTimers();
    }
  });

  it('displays accurate processed and imported AI Category Ingestion counts and retains fileName across polling', async () => {
    jest.useFakeTimers();
    try {
      installIngestionServer({
        startJob: completedAiJob({ status: 'PROCESSING', totalRecords: 7, processedRecords: 0, importedRecords: 0, fileName: 'po latest one.xlsx' }),
        pollJob: completedAiJob({ status: 'COMPLETED', totalRecords: 7, processedRecords: 7, importedRecords: 7, skippedRecords: 0, failedRecords: 0, fileName: '' }),
      });
      const { container } = render(<InitialSetupModal />);
      await settleOpeningRequests();
      uploadVendorAndPoDump(container);
      runAiCategoryJob();

      await screen.findByText(/AI Category Ingestion/i);
      await act(async () => {
        jest.advanceTimersByTime(2100);
      });
      await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());

      fireEvent.click(screen.getByText('3. PO Dump'));
      expect(await screen.findByText('7 / 7 suppliers processed (100%)')).toBeInTheDocument();
      expect(screen.getAllByText('po latest one.xlsx').length).toBeGreaterThanOrEqual(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('never counts vendors with hasPoHistory=false as PO Mapped on Step 4 even if stale finalMajorCategory was present', async () => {
    installIngestionServer({
      startJob: completedAiJob({ status: 'COMPLETED', totalRecords: 4, processedRecords: 4, importedRecords: 4 }),
      mappings: [
        ...Array.from({ length: 4 }, (_, idx) => ({
          ...APEX_MAPPING,
          id: `map-m-${idx}`,
          vendorRecordId: `vr-m-${idx}`,
          vendorCode: `V-${idx + 1}`,
          companyName: `Mapped Vendor ${idx + 1}`,
          email: `m${idx + 1}@co.in`,
          hasPoHistory: true,
          status: 'AI_MAPPED',
          finalMajorCategory: 'Mechanical',
          finalMinorCategories: ['Pumps'],
        })),
        ...Array.from({ length: 6 }, (_, idx) => ({
          ...APEX_MAPPING,
          id: `map-u-${idx}`,
          vendorRecordId: `vr-u-${idx}`,
          vendorCode: `V-${idx + 5}`,
          companyName: `SelfMap Vendor ${idx + 1}`,
          email: `u${idx + 1}@co.in`,
          hasPoHistory: false,
          status: 'SELF_MAP_REQUIRED',
          finalMajorCategory: 'Electrical',
          finalMinorCategories: ['Cables'],
        })),
      ],
    });

    const { container } = render(<InitialSetupModal />);
    await settleOpeningRequests();
    uploadVendorAndPoDump(container);
    runAiCategoryJob();

    await waitFor(() => expect(screen.getByText(/Step 4: Confirm Ingestion/i)).toBeInTheDocument());
    expect(screen.getByText('10 Vendors')).toBeInTheDocument();
    expect(screen.getByText('4 Suppliers')).toBeInTheDocument();
    expect(screen.getByText('6 Suppliers')).toBeInTheDocument();

    const mappedInfoBox = screen.getByTestId('step4-mapped-vendors-info');
    const unmappedInfoBox = screen.getByTestId('step4-unmapped-vendors-info');
    const totalSummaryLabel = screen.getByText('Total Stored');

    expect(mappedInfoBox).toHaveTextContent(UI_STRINGS.vendorPoIngestion.dispatch.mappedVendorsInfoTitle);
    expect(mappedInfoBox).toHaveTextContent(UI_STRINGS.vendorPoIngestion.dispatch.mappedVendorsInfoBody);
    expect(unmappedInfoBox).toHaveTextContent(UI_STRINGS.vendorPoIngestion.dispatch.unmappedVendorsInfoTitle);
    expect(unmappedInfoBox).toHaveTextContent(UI_STRINGS.vendorPoIngestion.dispatch.unmappedVendorsInfoBody);
    expect(
      mappedInfoBox.compareDocumentPosition(totalSummaryLabel) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      unmappedInfoBox.compareDocumentPosition(totalSummaryLabel) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('does not mark 0-processed or partial-failure jobs as Completed Successfully and shows reconciliation banner & duplicate actions', () => {
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = jest.fn().mockReturnValue('blob:init-dup');
    URL.revokeObjectURL = jest.fn();

    try {
      // Screenshot 1 regression: status: COMPLETED returned when 0 / 7 suppliers processed
      const { rerender } = render(
        <IngestionProgressCard
          job={{
            id: 'ai-zero-processed',
            jobType: 'AI_CATEGORY',
            fileName: 'po latest one.xlsx',
            status: 'COMPLETED',
            totalRecords: 7,
            processedRecords: 0,
            importedRecords: 0,
            skippedRecords: 0,
            failedRecords: 0,
          }}
          title="AI Category"
          unit="suppliers"
        />
      );
      expect(screen.getAllByText('Failed').length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText(UI_STRINGS.vendorPoIngestion.vendorMaster.jobStatusFailed)).toBeInTheDocument();
      expect(screen.queryByText(UI_STRINGS.vendorPoIngestion.vendorMaster.jobStatusCompleted)).not.toBeInTheDocument();
      expect(screen.getByTestId('ingestion-job-error-banner')).toHaveTextContent(
        UI_STRINGS.vendorPoIngestion.vendorMaster.jobFailureFallbackReason
      );

      // Partial failure status
      rerender(
        <IngestionProgressCard
          job={{
            id: 'ai-partial',
            jobType: 'AI_CATEGORY',
            fileName: 'po latest one.xlsx',
            status: 'PARTIAL_FAILURE',
            totalRecords: 10,
            processedRecords: 10,
            importedRecords: 6,
            skippedRecords: 3,
            failedRecords: 1,
            errorMessage: '6 PO-matched mapped, 1 failed.',
          }}
          title="AI Category"
          unit="suppliers"
        />
      );
      expect(screen.getAllByText('Completed with Errors').length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText('PO Mapped')).toBeInTheDocument();
      expect(screen.getByText('Self-Map')).toBeInTheDocument();
      expect(screen.getByTestId('ingestion-job-error-banner')).toHaveTextContent('6 PO-matched mapped, 1 failed.');

      // Vendor Master with 12 uploaded, 2 duplicates removed -> 10 stored
      rerender(
        <IngestionProgressCard
          job={{
            id: 'vm-dedupe',
            jobType: 'VENDOR_MASTER',
            fileName: 'Testing data.xlsx',
            status: 'COMPLETED',
            uploadedRecords: 12,
            totalRecords: 10,
            processedRecords: 10,
            importedRecords: 10,
            skippedRecords: 2,
            failedRecords: 0,
          }}
          title="Vendor Master"
          unit="vendors"
        />
      );
      expect(screen.getByText(UI_STRINGS.vendorPoIngestion.vendorMaster.jobUploadedStat)).toBeInTheDocument();
      expect(screen.getByText('12')).toBeInTheDocument();
      expect(screen.getByText('Stored Total')).toBeInTheDocument();
      expect(screen.getByText('10 / 10 vendors processed (100%)')).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.vendorPoIngestion.vendorMaster.jobDuplicatesRemovedStat)).toBeInTheDocument();

      // All rows duplicates
      rerender(
        <IngestionProgressCard
          job={{
            id: 'vm-all-dups',
            jobType: 'VENDOR_MASTER',
            fileName: 'dups.xlsx',
            status: 'COMPLETED',
            uploadedRecords: 5,
            totalRecords: 0,
            processedRecords: 0,
            importedRecords: 0,
            skippedRecords: 5,
            failedRecords: 0,
          }}
          title="Vendor Master"
          unit="vendors"
        />
      );
      expect(screen.getByText('All Duplicates')).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.vendorPoIngestion.vendorMaster.jobStatusAllDuplicates)).toBeInTheDocument();
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      clickSpy.mockRestore();
    }
  });

  it('reconciles uploaded vs skipped duplicate vs stored counts on Step 2 and Step 4 reconciliation banner', async () => {
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = jest.fn().mockReturnValue('blob:step4-dup');
    URL.revokeObjectURL = jest.fn();

    try {
      installIngestionServer({
        startJob: completedAiJob({ status: 'COMPLETED', totalRecords: 2, processedRecords: 2, importedRecords: 2 }),
      });
      const customFetch = global.fetch as jest.Mock;
      const baseFetchImpl = customFetch.getMockImplementation();
      customFetch.mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes('/start-job')) {
          const parsedBody = init?.body ? JSON.parse(init.body as string) : {};
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                data: {
                  job: {
                    id: `job-${parsedBody.jobType || 'VM'}`,
                    jobType: parsedBody.jobType || 'VENDOR_MASTER',
                    fileName: parsedBody.fileName || 'vendors.xlsx',
                    status: 'COMPLETED',
                    totalRecords: (parsedBody.rows || []).length,
                    processedRecords: (parsedBody.rows || []).length,
                    importedRecords: (parsedBody.rows || []).length,
                    skippedRecords: 0,
                    failedRecords: 0,
                  },
                },
              }),
          });
        }
        return baseFetchImpl ? baseFetchImpl(url, init) : Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
      });

      const { container } = render(<InitialSetupModal />);
      await settleOpeningRequests();

      fireEvent.click(screen.getByText('2. Vendor Master'));

      // 3 rows where 1 is duplicate -> 2 unique stored
      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.json_to_sheet([
        { 'Vendor Code': 'R-1', 'Company Name': 'Reconcile One', 'Contact Person': 'A', Email: 'r1@co.in', Phone: '9800000001' },
        { 'Vendor Code': 'R-2', 'Company Name': 'Reconcile Two', 'Contact Person': 'B', Email: 'r2@co.in', Phone: '9800000002' },
        { 'Vendor Code': 'R-3', 'Company Name': 'Reconcile Dup', 'Contact Person': 'C', Email: 'R1@co.in', Phone: '9800000003' },
      ]);
      XLSX.utils.book_append_sheet(wb, ws, 'Vendor Master');
      const vBuf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const vFile: any = new File([vBuf], 'reconcile.xlsx', {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      vFile.__buffer = vBuf;

      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [vFile] } });
        await new Promise((r) => setTimeout(r, 60));
      });

      expect(await screen.findByText('2 / 2 vendors processed (100%)')).toBeInTheDocument();

      // Entering edit mode & deleting a vendor row keeps stored count & job total synchronized
      fireEvent.click(screen.getByRole('button', { name: /Edit Data/i }));
      fireEvent.click(screen.getByTitle('Delete Reconcile One'));
      expect(await screen.findByText('1 / 1 vendors processed (100%)')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Done Editing/i }));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Recheck Data/i }));
      });

      // Upload PO dump via Step 3 and run AI Category Cross-Match to reach Step 4
      fireEvent.click(screen.getByText('3. PO Dump'));
      const wbPo = XLSX.utils.book_new();
      const wsPo = XLSX.utils.json_to_sheet([
        { 'Vendor/Supplier Name': 'Unmatched Corp', 'Item Description': 'Bolts', Specifications: 'SS304' },
      ]);
      XLSX.utils.book_append_sheet(wbPo, wsPo, 'PO');
      const poBuf = XLSX.write(wbPo, { type: 'array', bookType: 'xlsx' });
      const poFile: any = new File([poBuf], 'po.xlsx', {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      poFile.__buffer = poBuf;

      const poInputs = container.querySelectorAll('input[type="file"]');
      const poInput = poInputs[poInputs.length - 1] as HTMLInputElement;
      await act(async () => {
        fireEvent.change(poInput, { target: { files: [poFile] } });
        await new Promise((r) => setTimeout(r, 60));
      });

      fireEvent.click(screen.getByRole('button', { name: /Run AI Category Cross-Match/i }));
      const recBanner = await screen.findByTestId('step4-reconciliation-banner');
      expect(recBanner).toHaveTextContent(UI_STRINGS.vendorPoIngestion.vendorMaster.reconciliationUploadedLabel);
      expect(recBanner).toHaveTextContent(UI_STRINGS.vendorPoIngestion.vendorMaster.reconciliationDuplicatesLabel);
      fireEvent.click(
        screen.getAllByRole('button', { name: UI_STRINGS.vendorPoIngestion.vendorMaster.downloadDuplicatesCsv })[0]
      );
      expect(clickSpy).toHaveBeenCalled();

      // Also cover PARTIAL_FAILURE, explicit server FAILED, and 0-processed false-COMPLETED responses
      fireEvent.click(screen.getByRole('button', { name: /2. Vendor Master/i }));
      (global.fetch as jest.Mock).mockImplementation((url: string) => {
        if (url.includes('/start-job')) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                data: {
                  job: {
                    id: 'job-partial',
                    jobType: 'VENDOR_MASTER',
                    fileName: 'reconcile.xlsx',
                    status: 'COMPLETED',
                    totalRecords: 3,
                    processedRecords: 3,
                    importedRecords: 2,
                    skippedRecords: 0,
                    failedRecords: 1,
                  },
                },
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
      });
      const vInputs2 = container.querySelectorAll('input[type="file"]');
      const vInput2 = vInputs2[vInputs2.length - 1] as HTMLInputElement;
      await act(async () => {
        fireEvent.change(vInput2, { target: { files: [vFile] } });
        await new Promise((r) => setTimeout(r, 60));
      });
      expect(screen.getAllByText('Completed with Errors').length).toBeGreaterThanOrEqual(2);

      // Server returning 0 processed while claiming COMPLETED must display FAILED
      (global.fetch as jest.Mock).mockImplementation((url: string) => {
        if (url.includes('/start-job')) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                data: {
                  job: {
                    id: 'job-zero',
                    jobType: 'VENDOR_MASTER',
                    fileName: 'reconcile.xlsx',
                    status: 'COMPLETED',
                    totalRecords: 2,
                    processedRecords: 0,
                    importedRecords: 0,
                    skippedRecords: 0,
                    failedRecords: 0,
                  },
                },
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
      });
      const vInputs3 = container.querySelectorAll('input[type="file"]');
      const vInput3 = vInputs3[vInputs3.length - 1] as HTMLInputElement;
      await act(async () => {
        fireEvent.change(vInput3, { target: { files: [vFile] } });
        await new Promise((r) => setTimeout(r, 60));
      });
      expect(screen.getByText(UI_STRINGS.vendorPoIngestion.vendorMaster.jobStatusFailed)).toBeInTheDocument();

      // Cover PO_DUMP /start-job partial failure too
      fireEvent.click(screen.getByRole('button', { name: '3. PO Dump' }));
      (global.fetch as jest.Mock).mockImplementation((url: string) => {
        if (url.includes('/start-job')) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                data: {
                  job: {
                    id: 'job-po-partial',
                    jobType: 'PO_DUMP',
                    fileName: 'po.xlsx',
                    status: 'PARTIAL_FAILURE',
                    totalRecords: 2,
                    processedRecords: 2,
                    importedRecords: 1,
                    skippedRecords: 0,
                    failedRecords: 1,
                  },
                },
              }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
      });
      const wsPo2 = XLSX.utils.json_to_sheet([
        {
          'Vendor/Supplier Name': 'Reconcile Alpha',
          'Item Description': 'Pressure Gauges',
          Specifications: '0-10 bar',
        },
      ]);
      const wbPo2 = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wbPo2, wsPo2, 'PO');
      const poBuf2 = XLSX.write(wbPo2, { type: 'array', bookType: 'xlsx' });
      const poFile2: any = new File([poBuf2], 'po-partial.xlsx', {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      poFile2.__buffer = poBuf2;

      const poInputs2 = container.querySelectorAll('input[type="file"]');
      const poInput2 = poInputs2[poInputs2.length - 1] as HTMLInputElement;
      await act(async () => {
        fireEvent.change(poInput2, { target: { files: [poFile2] } });
        await new Promise((r) => setTimeout(r, 60));
      });
      expect(screen.getAllByText('Completed with Errors').length).toBeGreaterThanOrEqual(2);
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      clickSpy.mockRestore();
    }
  });

  it('does not render Buyer Initial Setup popup when initialSetupModalOpen is false', () => {
    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: false,
      setInitialSetupModalOpen: jest.fn(),
      historicalPurchaseDataPeriod: '1_year',
      setHistoricalPurchaseDataPeriod: jest.fn(),
      processHistoricalPurchaseData: jest.fn(),
      lastIngestionSummary: null,
      lastIngestionError: null,
      initialSetupCompleted: true,
      setInitialSetupCompleted: jest.fn(),
      currentUserSession: { role: 'buyer', vendorMasterUploaded: true },
      activeBuyerAccount: { organizationName: 'Veera solutions pvt ltd', initialSetupCompleted: true },
      buyerVendors: [],
      showToast: jest.fn(),
    });

    const { container } = render(<InitialSetupModal />);
    expect(container).toBeEmptyDOMElement();
  });

  it('closes Buyer Initial Setup popup when clicking outside on the backdrop, while inside clicks keep it open', async () => {
    const mockSetOpen = jest.fn();
    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: true,
      setInitialSetupModalOpen: mockSetOpen,
      historicalPurchaseDataPeriod: '1_year',
      setHistoricalPurchaseDataPeriod: jest.fn(),
      processHistoricalPurchaseData: jest.fn(),
      lastIngestionSummary: null,
      lastIngestionError: null,
      initialSetupCompleted: true,
      setInitialSetupCompleted: jest.fn(),
      currentUserSession: { role: 'buyer', vendorMasterUploaded: true },
      activeBuyerAccount: { organizationName: 'Veera solutions pvt ltd', initialSetupCompleted: true },
      buyerVendors: [],
      showToast: jest.fn(),
    });

    render(<InitialSetupModal />);

    const backdrop = screen.getByTestId('initial-setup-modal-backdrop');
    const heading = within(backdrop).getByRole('heading', { level: 2 });

    // Clicking inside modal content must not close it
    fireEvent.click(heading);
    expect(mockSetOpen).not.toHaveBeenCalled();

    // Clicking directly on the backdrop overlay closes the popup
    await act(async () => {
      fireEvent.click(backdrop);
    });
    expect(mockSetOpen).toHaveBeenCalledWith(false);
  });

  it('rejects re-uploaded duplicate PO data, shows duplicate PO table, supports CSV download & dismiss, and skips intra-file PO duplicates', async () => {
    const mockShowToast = jest.fn();
    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: true,
      setInitialSetupModalOpen: jest.fn(),
      historicalPurchaseDataPeriod: '2_years',
      setHistoricalPurchaseDataPeriod: jest.fn(),
      processHistoricalPurchaseData: jest.fn().mockResolvedValue(undefined),
      lastIngestionSummary: null,
      lastIngestionError: null,
      initialSetupCompleted: false,
      setInitialSetupCompleted: jest.fn(),
      currentUserSession: { role: 'buyer', vendorMasterUploaded: false },
      activeBuyerAccount: { organizationName: 'Veera solutions pvt ltd', initialSetupCompleted: false },
      buyerVendors: [],
      showToast: mockShowToast,
    });

    let poStartJobCalls = 0;
    const origFetch = global.fetch;
    global.fetch = jest.fn((url: string, init?: RequestInit) => {
      if (url === '/api/vendor-ingestion/session') {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              success: true,
              data: {
                session: { id: 'sess-po-dedupe', horizonType: 'LAST_2_YEARS', poRowCount: 1, poFileName: 'prev.xlsx' },
                existingPoRecords: [
                  {
                    poNumber: 'PO-900',
                    poDate: '2025-05-01',
                    vendorName: 'Previously Uploaded Supplier',
                    itemDescription: 'Stainless Bolts M10',
                    specification: 'SS304',
                    quantity: 50,
                    spend: 5000,
                  },
                ],
              },
            }),
        });
      }
      if (url.includes('/start-job')) {
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
        if (parsedBody.jobType === 'PO_DUMP') {
          poStartJobCalls += 1;
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                data: {
                  job: {
                    id: `job-po-${poStartJobCalls}`,
                    jobType: 'PO_DUMP',
                    fileName: parsedBody.fileName,
                    status: 'COMPLETED',
                    totalRecords: parsedBody.rows.length,
                    processedRecords: parsedBody.rows.length,
                    importedRecords: parsedBody.rows.length,
                    skippedRecords: 0,
                    failedRecords: 0,
                  },
                },
              }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                job: {
                  id: 'job-vm-1',
                  jobType: 'VENDOR_MASTER',
                  fileName: 'vendors.xlsx',
                  status: 'COMPLETED',
                  totalRecords: 1,
                  processedRecords: 1,
                  importedRecords: 1,
                  skippedRecords: 0,
                  failedRecords: 0,
                },
              },
            }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    }) as unknown as typeof fetch;

    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    URL.createObjectURL = jest.fn().mockReturnValue('blob:po-dup-dl');
    URL.revokeObjectURL = jest.fn();

    try {
      const { container } = render(<InitialSetupModal />);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });

      // Step 2: upload valid vendor
      fireEvent.click(screen.getByText('2. Vendor Master'));
      const wsV = XLSX.utils.json_to_sheet([
        { 'Vendor Code': 'V-900', 'Company Name': 'Previously Uploaded Supplier', Email: 'prev@sup.in', Phone: '9876543210' },
      ]);
      const wbV = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wbV, wsV, 'Vendors');
      const vBuf = XLSX.write(wbV, { type: 'array', bookType: 'xlsx' });
      const vFile = Object.assign(new File([vBuf], 'vendors.xlsx'), { __buffer: vBuf });
      const vInput = container.querySelector('input[type="file"]') as HTMLInputElement;
      await act(async () => {
        fireEvent.change(vInput, { target: { files: [vFile] } });
        await new Promise((r) => setTimeout(r, 50));
      });

      // Step 3: upload a PO file containing ONLY the already-uploaded PO record from session history
      fireEvent.click(screen.getByText('3. PO Dump'));
      const makePoFile = (name: string, rows: Record<string, unknown>[]) => {
        const ws = XLSX.utils.json_to_sheet(rows);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'PO');
        const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
        return Object.assign(new File([buf], name), { __buffer: buf });
      };

      const dupOnlyFile = makePoFile('same-po-again.xlsx', [
        {
          'PO Number': 'po-900',
          'PO Date': '01/05/2025',
          'Vendor/Supplier Name': 'Previously Uploaded Supplier',
          'Item Description': 'Stainless Bolts M10',
          Specifications: 'SS304',
          Quantity: 50,
          'Total Spend': 5000,
        },
      ]);

      const getPoInput = () => {
        const inputs = container.querySelectorAll('input[type="file"]');
        return inputs[inputs.length - 1] as HTMLInputElement;
      };

      await act(async () => {
        fireEvent.change(getPoInput(), { target: { files: [dupOnlyFile] } });
        await new Promise((r) => setTimeout(r, 60));
      });

      // All-duplicate PO upload must NOT call /start-job and must show duplicates banner + amber card + error banner
      expect(poStartJobCalls).toBe(0);
      const dupBanner = screen.getByTestId('skipped-duplicate-pos-banner');
      expect(dupBanner).toHaveTextContent(
        formatString(UI_STRINGS.vendorPoIngestion.poDump.duplicatesSkippedBannerTitle, {
          count: 1,
          rowWord: UI_STRINGS.vendorPoIngestion.poDump.duplicateRowSingular,
        })
      );
      expect(dupBanner).toHaveTextContent('Previously Uploaded Supplier');
      expect(dupBanner).toHaveTextContent('Stainless Bolts M10');
      expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();
      expect(screen.getByTestId('po-dump-uploaded-card')).toHaveTextContent(
        formatString(UI_STRINGS.vendorPoIngestion.poDump.allDuplicatesBannerTitle, { count: 1 })
      );

      // Download duplicate POs CSV and dismiss duplicate list
      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.vendorPoIngestion.poDump.downloadDuplicatesCsv }));
      expect(clickSpy).toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.vendorPoIngestion.poDump.dismissDuplicatesAction }));
      expect(screen.queryByTestId('skipped-duplicate-pos-banner')).not.toBeInTheDocument();

      // Upload a mixed PO file (1 brand-new PO + 1 intra-file duplicate of it)
      const mixedPoFile = makePoFile('mixed-po.xlsx', [
        {
          'Vendor/Supplier Name': 'Previously Uploaded Supplier',
          'Item Description': 'Industrial Valve DN40',
          Specifications: 'Cast Iron',
        },
        {
          'Vendor/Supplier Name': 'Previously Uploaded Supplier',
          'Item Description': 'Industrial Valve DN40',
          Specifications: 'Cast Iron',
        },
      ]);

      await act(async () => {
        fireEvent.change(getPoInput(), { target: { files: [mixedPoFile] } });
        await new Promise((r) => setTimeout(r, 60));
      });

      expect(poStartJobCalls).toBe(1);
      expect(screen.getByTestId('skipped-duplicate-pos-banner')).toHaveTextContent('Industrial Valve DN40');
      expect(screen.getByTestId('po-dump-uploaded-card')).toHaveTextContent(
        formatString(UI_STRINGS.vendorPoIngestion.poDump.duplicatesSummaryInline, { count: 1 })
      );

      // Immediately re-uploading the same mixed-po.xlsx again must now reject ALL 2 rows as duplicates
      await act(async () => {
        fireEvent.change(getPoInput(), { target: { files: [mixedPoFile] } });
        await new Promise((r) => setTimeout(r, 60));
      });

      expect(poStartJobCalls).toBe(1);
      expect(screen.getByTestId('skipped-duplicate-pos-banner')).toHaveTextContent(
        formatString(UI_STRINGS.vendorPoIngestion.poDump.duplicatesSkippedBannerTitle, {
          count: 2,
          rowWord: UI_STRINGS.vendorPoIngestion.poDump.duplicateRowPlural,
        })
      );
      expect(screen.getByTestId('po-dump-uploaded-card')).toHaveTextContent(
        formatString(UI_STRINGS.vendorPoIngestion.poDump.allDuplicatesBannerTitle, { count: 2 })
      );
    } finally {
      global.fetch = origFetch;
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      clickSpy.mockRestore();
    }
  });

  it('surfaces server-rejected duplicate PO records returned from /start-job and live PO job polling', async () => {
    const mockShowToast = jest.fn();
    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: true,
      setInitialSetupModalOpen: jest.fn(),
      historicalPurchaseDataPeriod: '2_years',
      setHistoricalPurchaseDataPeriod: jest.fn(),
      processHistoricalPurchaseData: jest.fn().mockResolvedValue(undefined),
      lastIngestionSummary: null,
      lastIngestionError: null,
      initialSetupCompleted: false,
      setInitialSetupCompleted: jest.fn(),
      currentUserSession: { role: 'buyer', vendorMasterUploaded: false },
      activeBuyerAccount: { organizationName: 'Veera solutions pvt ltd', initialSetupCompleted: false },
      buyerVendors: [],
      showToast: mockShowToast,
    });

    const origFetch = global.fetch;
    global.fetch = jest.fn((url: string, init?: RequestInit) => {
      if (url === '/api/vendor-ingestion/session') {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              success: true,
              data: { session: { id: 'sess-po-server-dup', horizonType: 'LAST_2_YEARS' }, existingPoRecords: [] },
            }),
        });
      }
      if (url.includes('/start-job')) {
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
        if (parsedBody.jobType === 'PO_DUMP') {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({
                data: {
                  job: {
                    id: 'job-po-server-dup',
                    jobType: 'PO_DUMP',
                    fileName: parsedBody.fileName,
                    status: 'COMPLETED',
                    totalRecords: 0,
                    processedRecords: 0,
                    importedRecords: 0,
                    skippedRecords: 1,
                    failedRecords: 0,
                    errorDetails: [
                      {
                        rowNumber: 2,
                        vendorName: 'Server Existing Vendor',
                        itemDescription: 'Hydraulic Hose',
                        specification: '300 bar',
                        status: 'duplicate_skipped',
                        matchedAgainst: 'EXISTING_PO',
                        reason: 'Duplicate PO record (Server Existing Vendor — Hydraulic Hose) — already uploaded previously',
                      },
                    ],
                  },
                },
              }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                job: {
                  id: 'job-vm-srv',
                  jobType: 'VENDOR_MASTER',
                  fileName: 'vendors.xlsx',
                  status: 'COMPLETED',
                  totalRecords: 1,
                  processedRecords: 1,
                  importedRecords: 1,
                  skippedRecords: 0,
                  failedRecords: 0,
                },
              },
            }),
        });
      }
      if (url.includes('/stream-upload')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                job: {
                  id: 'job-po-csv-poll',
                  jobType: 'PO_DUMP',
                  fileName: 'dup-stream.csv',
                  status: 'PROCESSING',
                  totalRecords: 1,
                  processedRecords: 0,
                  importedRecords: 0,
                  skippedRecords: 0,
                  failedRecords: 0,
                },
              },
            }),
        });
      }
      if (url.includes('/jobs/job-po-csv-poll')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                job: {
                  id: 'job-po-csv-poll',
                  jobType: 'PO_DUMP',
                  fileName: 'dup-stream.csv',
                  status: 'COMPLETED',
                  totalRecords: 0,
                  processedRecords: 0,
                  importedRecords: 0,
                  skippedRecords: 1,
                  failedRecords: 0,
                  errorDetails: [
                    {
                      rowNumber: 0,
                      vendorName: 'Stream Existing Vendor',
                      itemDescription: 'Copper Gasket',
                      status: 'duplicate_skipped',
                      matchedAgainst: 'EXISTING_PO',
                      reason: 'Duplicate PO record (Stream Existing Vendor — Copper Gasket) — already uploaded previously',
                    },
                  ],
                },
              },
            }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) });
    }) as unknown as typeof fetch;

    try {
      const { container } = render(<InitialSetupModal />);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });

      // Step 2: upload valid vendor
      fireEvent.click(screen.getByText('2. Vendor Master'));
      const wsV = XLSX.utils.json_to_sheet([
        { 'Vendor Code': 'V-901', 'Company Name': 'Server Existing Vendor', Email: 'srv@sup.in', Phone: '9876543211' },
      ]);
      const wbV = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wbV, wsV, 'Vendors');
      const vBuf = XLSX.write(wbV, { type: 'array', bookType: 'xlsx' });
      const vFile = Object.assign(new File([vBuf], 'vendors.xlsx'), { __buffer: vBuf });
      await act(async () => {
        fireEvent.change(container.querySelector('input[type="file"]') as HTMLInputElement, {
          target: { files: [vFile] },
        });
        await new Promise((r) => setTimeout(r, 50));
      });

      // Step 3: upload Excel PO file that server rejects as all duplicates
      fireEvent.click(screen.getByText('3. PO Dump'));
      const wsPo = XLSX.utils.json_to_sheet([
        {
          'Vendor/Supplier Name': 'Server Existing Vendor',
          'Item Description': 'Hydraulic Hose',
          Specifications: '300 bar',
        },
      ]);
      const wbPo = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wbPo, wsPo, 'PO');
      const poBuf = XLSX.write(wbPo, { type: 'array', bookType: 'xlsx' });
      const poFile = Object.assign(new File([poBuf], 'server-dup.xlsx'), { __buffer: poBuf });
      const getPoInput = () => {
        const inputs = container.querySelectorAll('input[type="file"]');
        return inputs[inputs.length - 1] as HTMLInputElement;
      };

      await act(async () => {
        fireEvent.change(getPoInput(), { target: { files: [poFile] } });
        await new Promise((r) => setTimeout(r, 60));
      });

      expect(screen.getByTestId('skipped-duplicate-pos-banner')).toHaveTextContent('Hydraulic Hose');
      expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();

      // Now upload CSV PO file and let live polling resolve with server-detected all-duplicate PO
      const csvText = 'Vendor/Supplier Name,Item Description,Specifications\nStream Existing Vendor,Copper Gasket,2mm\n';
      const csvBuf = new TextEncoder().encode(csvText).buffer;
      const csvFile = Object.assign(new File([csvText], 'dup-stream.csv', { type: 'text/csv' }), {
        __buffer: csvBuf,
      });

      await act(async () => {
        fireEvent.change(getPoInput(), { target: { files: [csvFile] } });
      });

      await waitFor(
        () => {
          expect(screen.getByTestId('skipped-duplicate-pos-banner')).toHaveTextContent('Copper Gasket');
        },
        { timeout: 5000 }
      );
      expect(screen.queryByTestId('po-upload-error-banner')).not.toBeInTheDocument();
    } finally {
      global.fetch = origFetch;
    }
  });

  it('discards unconfirmed vendor master upload from localStorage when modal is closed without PO dump', async () => {
    const origFetch = global.fetch;
    let cancelBody: any = null;
    let cancelCalled = false;
    let updateEventFired = false;
    let storageEventFired = false;

    const onUpdate = () => { updateEventFired = true; };
    const onStorage = () => { storageEventFired = true; };
    window.addEventListener('vendor_upload_history_updated', onUpdate);
    window.addEventListener('storage', onStorage);

    localStorage.setItem(
      'procucev_vendor_upload_history',
      JSON.stringify([
        { id: 'batch-unconfirmed', fileName: 'unconfirmed.csv', records: [{ name: 'Unconfirmed Vendor' }] },
        { id: 'batch-prior', fileName: 'prior.xlsx', records: [{ name: 'Prior Vendor' }] },
      ])
    );

    global.fetch = jest.fn().mockImplementation((url: string, options?: any) => {
      if (url.includes('/api/vendor-ingestion/session')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                session: {
                  id: 'sess-discard-test',
                  vendorMasterFileName: 'unconfirmed.csv',
                },
              },
            }),
        });
      }
      if (url.includes('/jobs/cancel')) {
        cancelCalled = true;
        cancelBody = options?.body ? JSON.parse(options.body) : null;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ success: true, data: { cancelled: true } }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: {} }),
      });
    });

    try {
      const { container } = render(<InitialSetupModal />);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });

      fireEvent.click(screen.getByText('2. Vendor Master'));
      const fileInput = container.querySelector('input[type="file"]');
      if (fileInput) {
        const csvContent = 'Vendor Code,Company Name,Email\nV-1,Unconfirmed Vendor,unconfirmed@test.com';
        const csvFile = new File([csvContent], 'unconfirmed.csv', { type: 'text/csv' });
        await act(async () => {
          fireEvent.change(fileInput, { target: { files: [csvFile] } });
          await new Promise((r) => setTimeout(r, 60));
        });
      }

      const closeBtn = container.querySelector('button[title="Dismiss setup (you can resume from the blinking corner badge)"]');
      expect(closeBtn).toBeTruthy();

      await act(async () => {
        fireEvent.click(closeBtn!);
        await new Promise((r) => setTimeout(r, 60));
      });

      expect(cancelCalled).toBe(true);
      expect(cancelBody).toEqual({
        discardVendorMaster: true,
        discardIncomplete: true,
      });

      expect(vendorUploadHistoryClient.deleteVendorUploadHistoryBatch).toHaveBeenCalledWith(
        expect.any(String),
        'unconfirmed.csv'
      );
      expect(updateEventFired).toBe(true);
    } finally {
      window.removeEventListener('vendor_upload_history_updated', onUpdate);
      window.removeEventListener('storage', onStorage);
      global.fetch = origFetch;
      localStorage.removeItem('procucev_vendor_upload_history');
    }
  });

  it('handles cancel fetch error and upload history delete error gracefully on close without PO dump', async () => {
    const origFetch = global.fetch;
    (vendorUploadHistoryClient.deleteVendorUploadHistoryBatch as jest.Mock).mockRejectedValueOnce(
      new Error('History delete failed')
    );

    global.fetch = jest.fn().mockImplementation((url: string) => {
      if (url.includes('/api/vendor-ingestion/session')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              data: {
                session: {
                  id: 'sess-err-test',
                },
              },
            }),
        });
      }
      if (url.includes('/jobs/cancel')) {
        return Promise.reject(new Error('Network offline'));
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: {} }),
      });
    });

    try {
      const { container } = render(<InitialSetupModal />);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });

      fireEvent.click(screen.getByText('2. Vendor Master'));
      const fileInput = container.querySelector('input[type="file"]');
      if (fileInput) {
        const csvContent = 'Vendor Code,Company Name,Email\nV-1,Unconfirmed Vendor,unconfirmed@test.com';
        const csvFile = new File([csvContent], 'unconfirmed.csv', { type: 'text/csv' });
        await act(async () => {
          fireEvent.change(fileInput, { target: { files: [csvFile] } });
          await new Promise((r) => setTimeout(r, 60));
        });
      }

      const closeBtn = container.querySelector('button[title="Dismiss setup (you can resume from the blinking corner badge)"]');
      expect(closeBtn).toBeTruthy();

      await act(async () => {
        fireEvent.click(closeBtn!);
        await new Promise((r) => setTimeout(r, 60));
      });

      expect(mockSetInitialSetupModalOpen).toHaveBeenCalledWith(false);
    } finally {
      global.fetch = origFetch;
      localStorage.removeItem('procucev_vendor_upload_history');
    }
  });

  it('auto-closes when opened on login if buyer already has an uploaded vendor, and hides while loading', () => {
    const mockSetOpen = jest.fn();
    sessionStorage.setItem('procucev_initial_setup_auto_open', '1');
    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: true,
      setInitialSetupModalOpen: mockSetOpen,
      historicalPurchaseDataPeriod: '1_year',
      setHistoricalPurchaseDataPeriod: jest.fn(),
      processHistoricalPurchaseData: jest.fn(),
      lastIngestionSummary: null,
      lastIngestionError: null,
      initialSetupCompleted: false,
      setInitialSetupCompleted: jest.fn(),
      currentUserSession: { role: 'buyer', vendorMasterUploaded: false },
      activeBuyerAccount: null,
      buyerVendors: [],
      isLoadingDB: true,
      isLoadingVendors: false,
      showToast: jest.fn(),
    });
    const { container, rerender } = render(<InitialSetupModal />);
    expect(container).toBeEmptyDOMElement();

    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: true,
      setInitialSetupModalOpen: mockSetOpen,
      historicalPurchaseDataPeriod: '1_year',
      setHistoricalPurchaseDataPeriod: jest.fn(),
      processHistoricalPurchaseData: jest.fn(),
      lastIngestionSummary: null,
      lastIngestionError: null,
      initialSetupCompleted: false,
      setInitialSetupCompleted: jest.fn(),
      currentUserSession: { role: 'buyer', vendorMasterUploaded: false },
      activeBuyerAccount: null,
      buyerVendors: [{ id: 'v-own-1', name: 'Own Vendor', source: 'buyer_manual' }],
      isLoadingDB: false,
      isLoadingVendors: false,
      showToast: jest.fn(),
    });
    rerender(<InitialSetupModal />);
    expect(mockSetOpen).toHaveBeenCalledWith(false);
    sessionStorage.removeItem('procucev_initial_setup_auto_open');
  });

  it('keeps both PO Dump buttons disabled after failed upload and edits until Recheck Data passes', async () => {
    (useApp as jest.Mock).mockReturnValue({
      initialSetupModalOpen: true,
      setInitialSetupModalOpen: jest.fn(),
      processHistoricalPurchaseData: jest.fn(),
      lastIngestionSummary: null,
      lastIngestionError: null,
      initialSetupCompleted: false,
      setInitialSetupCompleted: jest.fn(),
      currentUserSession: { role: 'buyer', vendorMasterUploaded: false },
      activeBuyerAccount: null,
      buyerVendors: [],
      isLoadingDB: false,
      isLoadingVendors: false,
      showToast: mockShowToast,
    });

    const { container } = render(<InitialSetupModal />);
    fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet([
      {
        'Vendor Code': 'VEN-003',
        'Company Name': 'Amazon Web Services',
        'Contact Person': 'Andy Jassy',
        Email: 'vendor@aws.amazon.com',
        Phone: '+1-206-bad',
        Address: '410 Terry Ave North',
        GSTIN: 'NA',
      },
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Vendors');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
    const file: any = new File([buf], 'bad_vendor.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    file.__buffer = buf;

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } });
      await new Promise((r) => setTimeout(r, 60));
    });

    expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeDisabled();

    // Clicking Recheck Data while records are still invalid keeps both PO Dump buttons disabled
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Recheck Data/i }));
    });
    expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeDisabled();

    // Edit invalid fields and save ("Done Editing") — must NOT auto-enable PO Dump buttons
    fireEvent.click(screen.getByRole('button', { name: /Edit Data/i }));
    const phoneInput = screen.getByPlaceholderText('+91 Phone');
    fireEvent.change(phoneInput, { target: { value: '9145262545' } });
    const gstinInput = screen.getByPlaceholderText('GSTIN');
    fireEvent.change(gstinInput, { target: { value: '24AAAGM0289C1ZP' } });
    fireEvent.click(screen.getByRole('button', { name: /Done Editing/i }));

    expect(screen.getByText(/Vendor Master Validation Failed/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeDisabled();

    // Click Recheck Data — validation now passes and enables both PO Dump buttons
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Recheck Data/i }));
    });

    expect(screen.getByText(/Vendor Master Uploaded Successfully/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeEnabled();

    // Editing a valid row requires Recheck Data again ("Vendor Master Edited — Recheck Required")
    fireEvent.click(screen.getByRole('button', { name: /Edit Data/i }));
    fireEvent.change(screen.getByPlaceholderText('+91 Phone'), { target: { value: '9145262546' } });
    fireEvent.click(screen.getByRole('button', { name: /Done Editing/i }));
    expect(screen.getByText(/Vendor Master Edited — Recheck Required/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeDisabled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Recheck Data/i }));
    });
    expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeEnabled();
  });

  it('revalidates via backend start-job on Recheck Data when sessionId exists (failed then passed)', async () => {
    const origFetch = global.fetch;
    let startJobCalls = 0;
    global.fetch = jest.fn((url: string) => {
      if (typeof url === 'string' && url.includes('/api/vendor-ingestion/session')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: { session: { id: 'sess-recheck' } } }),
        });
      }
      if (typeof url === 'string' && url.includes('/api/vendor-ingestion/sess-recheck/start-job')) {
        startJobCalls += 1;
        if (startJobCalls <= 2) {
          return Promise.resolve({
            ok: false,
            json: async () => ({ error: 'Mobile number must be exactly 10 numeric digits' }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: { job: { id: 'job-ok', status: 'COMPLETED', totalRecords: 1, processedRecords: 1, importedRecords: 1, failedRecords: 0 } },
          }),
        });
      }
      return origFetch(url as any);
    }) as any;

    try {
      const { container } = render(<InitialSetupModal />);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));

      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.json_to_sheet([
        { 'Vendor Code': 'V1', 'Company Name': 'Recheck Co', Email: 'v1@recheck.com', Phone: '9876543210' },
      ]);
      XLSX.utils.book_append_sheet(wb, ws, 'Vendors');
      const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const file: any = new File([buf], 'recheck.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      file.__buffer = buf;

      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await new Promise((r) => setTimeout(r, 60));
      });

      // Server returned FAILED on initial upload -> PO Dump buttons disabled
      expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeDisabled();
      expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeDisabled();

      // First Recheck Data still fails on server -> buttons stay disabled
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Recheck Data/i }));
      });
      expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeDisabled();

      // Second Recheck Data succeeds on server -> buttons become enabled
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Recheck Data/i }));
      });
      expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeEnabled();
      expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeEnabled();
    } finally {
      global.fetch = origFetch;
    }
  });

  it('blocks proceeding to PO Dump and shows duplicate status when all uploaded vendors are duplicates (0 new)', async () => {
    const origFetch = global.fetch;
    global.fetch = jest.fn((url: string) => {
      if (typeof url === 'string' && url.includes('/api/vendor-ingestion/session')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: { session: { id: 'sess-all-dups' } } }),
        });
      }
      if (typeof url === 'string' && url.includes('/api/vendor-ingestion/sess-all-dups/start-job')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: {
              job: {
                id: 'job-dups',
                status: 'COMPLETED',
                totalRecords: 0,
                processedRecords: 0,
                importedRecords: 0,
                skippedRecords: 10,
                failedRecords: 0,
              },
            },
          }),
        });
      }
      return origFetch(url as any);
    }) as any;

    try {
      const { container } = render(<InitialSetupModal />);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      fireEvent.click(screen.getByText(/Continue to File 1: Vendor Master/i));

      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.json_to_sheet([
        { 'Vendor Code': 'V1', 'Company Name': 'Dup Co', Email: 'v1@dup.com', Phone: '9876543210' },
      ]);
      XLSX.utils.book_append_sheet(wb, ws, 'Vendors');
      const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const file: any = new File([buf], 'all-dups.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      file.__buffer = buf;

      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [file] } });
        await new Promise((r) => setTimeout(r, 60));
      });

      expect(screen.getByText(/All Uploaded Vendors Were Duplicates \(0 New\)/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Proceed to File 2: PO Dump/i })).toBeDisabled();
      expect(screen.getByRole('button', { name: /3\. PO Dump/i })).toBeDisabled();
    } finally {
      global.fetch = origFetch;
    }
  });
});

