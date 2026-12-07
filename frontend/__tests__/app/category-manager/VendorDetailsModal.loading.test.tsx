import React from 'react';
import { act, render, screen } from '@testing-library/react';
import VendorDetailsModal from '@/app/category-manager/VendorDetailsModal';
import { useApp } from '@/lib/store';
import type { VendorEntry } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

// The store is mocked as in VendorDetailsResolution.test.tsx; the directory lookup goes through a
// fetch mock that each test settles when it needs to.
jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));

const mockUseApp = useApp as jest.Mock;

const LOADING = UI_STRINGS.loadingStates;
// Copy the component writes inline rather than reading from UI_STRINGS.
const NOT_PROVIDED = 'Not Provided';
const LOCATION_NOT_PROVIDED = 'Location Not Provided';
const CONTACT_UNAVAILABLE = 'Unavailable';
const UNRATED = 'Unrated';
const HIGH_MATCH = 'High Match';
const REGISTERED_SUPPLIER = 'Registered Supplier';
const EMPANELLED_VENDOR = 'Empanelled Vendor';
const DEFAULT_STATUS = 'PREFERRED ENTERPRISE SUPPLIER';
const DEFAULT_CATEGORY = 'General Supplies';

const VENDOR_ID = 'vendor-modal-loading';
const VENDOR_NAME = 'Directory Loading Supplies';
const DIRECTORY_RECORD = {
  id: VENDOR_ID,
  name: VENDOR_NAME,
  contactPerson: 'Dev Directory',
  email: 'dev@directory.test',
  phone: '9876500000',
  majorCategory: 'Electrical',
  minorCategories: ['Cables'],
  location: 'Chennai',
  rating: 4.2,
  score: 88,
  source: 'procucev_network',
  status: 'VERIFIED SUPPLIER',
  gstin: '33AAAAA0000A1Z5',
  panNumber: 'CUSTOMPAN9',
} as unknown as VendorEntry;
const RECORD_WITHOUT_PAN = { ...DIRECTORY_RECORD, panNumber: undefined } as unknown as VendorEntry;

interface LookupResponse {
  ok: boolean;
  json: () => Promise<unknown>;
}

const originalFetch = global.fetch;
const mockFetch = jest.fn();

const FOUND_RESPONSE: LookupResponse = { ok: true, json: () => Promise.resolve({ success: true, data: DIRECTORY_RECORD }) };
const NOT_FOUND_RESPONSE: LookupResponse = { ok: false, json: () => Promise.resolve(null) };

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function renderModal(isOpen = true) {
  return render(<VendorDetailsModal isOpen={isOpen} onClose={jest.fn()} vendorId={VENDOR_ID} vendorName={VENDOR_NAME} />);
}

function spinners(): HTMLElement[] {
  return screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value);
}

/** Every placeholder the modal shows when the directory has nothing for the vendor. */
function expectNotProvidedState() {
  expect(spinners()).toHaveLength(0);
  expect(screen.getByText(REGISTERED_SUPPLIER)).toBeInTheDocument();
  expect(screen.getByText(UNRATED)).toBeInTheDocument();
  expect(screen.getByText(HIGH_MATCH)).toBeInTheDocument();
  expect(screen.getByText(DEFAULT_STATUS)).toBeInTheDocument();
  expect(screen.getAllByText(new RegExp(DEFAULT_CATEGORY))).toHaveLength(2);
  expect(screen.getByText(CONTACT_UNAVAILABLE)).toBeInTheDocument();
  // Contact, email, phone and GSTIN.
  expect(screen.getAllByText(NOT_PROVIDED)).toHaveLength(4);
  expect(screen.getByText(LOCATION_NOT_PROVIDED)).toBeInTheDocument();
}

/** Lets the directory lookup chain settle. */
async function flushPromises(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFetch.mockReset();
  global.fetch = mockFetch as unknown as typeof fetch;
  mockUseApp.mockReturnValue({ buyerVendors: [], isLoadingVendors: false });
});

afterAll(() => {
  global.fetch = originalFetch;
});

describe('VendorDetailsModal loading states', () => {
  test('shows spinners, not "Not Provided" or defaults, while the directory record is being fetched', async () => {
    const lookup = deferred<LookupResponse>();
    mockFetch.mockReturnValue(lookup.promise);
    renderModal();

    expect(mockFetch).toHaveBeenCalledWith(`/api/vendors/${VENDOR_ID}`);
    // Header badge and category, rating, match score, network status, contact badge and value,
    // email, phone, location, GSTIN, PAN and the category tag.
    expect(spinners()).toHaveLength(13);
    expect(screen.getAllByRole('img', { name: LOADING.value }).length).toBeGreaterThan(0);
    [NOT_PROVIDED, LOCATION_NOT_PROVIDED, CONTACT_UNAVAILABLE, UNRATED, HIGH_MATCH, REGISTERED_SUPPLIER, DEFAULT_STATUS].forEach(
      (placeholder) => expect(screen.queryByText(placeholder)).not.toBeInTheDocument()
    );
    expect(screen.queryByText(new RegExp(DEFAULT_CATEGORY))).not.toBeInTheDocument();

    await act(async () => {
      lookup.resolve(FOUND_RESPONSE);
    });
    await flushPromises();

    expect(spinners()).toHaveLength(0);
    expect(screen.getByText(EMPANELLED_VENDOR)).toBeInTheDocument();
    expect(screen.getByText('Dev Directory')).toBeInTheDocument();
    expect(screen.getByText('dev@directory.test')).toBeInTheDocument();
    expect(screen.getByText('9876500000')).toBeInTheDocument();
    expect(screen.getByText('Chennai')).toBeInTheDocument();
    expect(screen.getByText('33AAAAA0000A1Z5')).toBeInTheDocument();
    expect(screen.getByText('CUSTOMPAN9')).toBeInTheDocument();
    expect(screen.getByText('88%')).toBeInTheDocument();
    expect(screen.getByText('VERIFIED SUPPLIER')).toBeInTheDocument();
    expect(screen.queryByText(NOT_PROVIDED)).not.toBeInTheDocument();
  });

  test.each([
    ['the directory has no record', () => mockFetch.mockResolvedValue(NOT_FOUND_RESPONSE)],
    ['the lookup fails', () => mockFetch.mockRejectedValue(new Error('directory offline'))],
  ])('shows the real "Not Provided" state once the lookup ends and %s', async (_case, arrange) => {
    arrange();
    renderModal();
    await flushPromises();

    expectNotProvidedState();
  });

  test('shows the stored record straight away and only spins for what it is missing', () => {
    mockUseApp.mockReturnValue({ buyerVendors: [RECORD_WITHOUT_PAN], isLoadingVendors: false });
    mockFetch.mockReturnValue(deferred<LookupResponse>().promise);
    renderModal();

    expect(screen.getByText(EMPANELLED_VENDOR)).toBeInTheDocument();
    expect(screen.getByText('Dev Directory')).toBeInTheDocument();
    expect(screen.getByText('33AAAAA0000A1Z5')).toBeInTheDocument();
    expect(screen.getByText('VERIFIED SUPPLIER')).toBeInTheDocument();
    // Only the PAN, which the stored record does not hold, waits for the lookup.
    expect(spinners()).toHaveLength(1);
  });

  test('waits for the store vendor list when there is no id to look the vendor up by', () => {
    mockUseApp.mockReturnValue({ buyerVendors: [], isLoadingVendors: true });
    const { rerender } = render(<VendorDetailsModal isOpen onClose={jest.fn()} vendorName={VENDOR_NAME} />);

    expect(mockFetch).not.toHaveBeenCalled();
    expect(spinners()).toHaveLength(13);
    expect(screen.queryByText(NOT_PROVIDED)).not.toBeInTheDocument();

    mockUseApp.mockReturnValue({ buyerVendors: [], isLoadingVendors: false });
    rerender(<VendorDetailsModal isOpen onClose={jest.fn()} vendorName={VENDOR_NAME} />);

    expectNotProvidedState();
  });

  test('shows the record as loading again when the modal is reopened', async () => {
    mockFetch.mockResolvedValue(NOT_FOUND_RESPONSE);
    const { rerender } = renderModal();
    await flushPromises();
    expect(screen.getAllByText(NOT_PROVIDED)).toHaveLength(4);

    rerender(<VendorDetailsModal isOpen={false} onClose={jest.fn()} vendorId={VENDOR_ID} vendorName={VENDOR_NAME} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    mockFetch.mockReturnValue(deferred<LookupResponse>().promise);
    rerender(<VendorDetailsModal isOpen onClose={jest.fn()} vendorId={VENDOR_ID} vendorName={VENDOR_NAME} />);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(spinners()).toHaveLength(13);
    expect(screen.queryByText(NOT_PROVIDED)).not.toBeInTheDocument();
  });

  test('renders attached bid documents with View and Download actions when rfq and quote attachments are present', async () => {
    mockFetch.mockResolvedValue(FOUND_RESPONSE);
    render(
      <VendorDetailsModal
        isOpen
        onClose={jest.fn()}
        vendorId={VENDOR_ID}
        vendorName={VENDOR_NAME}
        rfq={{ id: 'RFQ-MODAL-ATT-1', rfqNumber: 'RFQ-MODAL-ATT-1' } as never}
        quote={{
          vendorId: VENDOR_ID,
          vendorName: VENDOR_NAME,
          unitPrice: 1200,
          leadTimeDays: 5,
          attachments: [
            { id: 'att-cm-1', fileName: 'email_bid_doc.pdf', mimeType: 'application/pdf', size: 2048, uploadedAt: '2026-10-10T00:00:00Z' },
          ],
        } as never}
      />
    );
    await flushPromises();

    expect(screen.getByText(UI_STRINGS.rfqDetails.quoteAttachmentAttachedHeading)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open email_bid_doc.pdf document preview' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'email_bid_doc.pdf' })).toBeInTheDocument();
  });
});
