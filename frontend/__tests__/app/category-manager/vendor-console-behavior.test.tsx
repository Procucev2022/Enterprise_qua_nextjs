import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import VendorConsole, { classifyVendorSource, isBuyerOrSelfOnboardedVendor, isProcucevNetworkVendor } from '@/app/category-manager/vendor-console';
import { useApp } from '@/lib/store';
import { fetchAllVendors } from '@/lib/rfqClient';
import { fetchCategoryTaxonomy } from '@/lib/buyerProfileClient';
import { getMajorCategories, getMinorCategories } from '@/lib/categoryTaxonomy';
import { UI_STRINGS } from '@/lib/uiStrings';
import type { RFQItem, RFQVendorCandidate } from '@/lib/types';

jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));
jest.mock('@/lib/rfqClient', () => ({ fetchAllVendors: jest.fn() }));
jest.mock('@/lib/buyerProfileClient', () => ({ fetchCategoryTaxonomy: jest.fn() }));
jest.mock('@/lib/categoryTaxonomy', () => ({ getMajorCategories: jest.fn(), getMinorCategories: jest.fn(() => []) }));

const candidate: RFQVendorCandidate = {
  id: 'network-vendor', name: 'Acme', contactPerson: 'Network Contact', email: 'acme@example.com',
  phone: '9876543210', majorCategory: 'Cables', minorCategories: [], location: 'Pune', pincode: '560037',
  rating: 4.5, source: 'procucev_network', alreadyInvited: false,
};
const page = (candidates: RFQVendorCandidate[], pageNumber = 1, totalPages = 1) => ({
  success: true, candidates,
  pagination: { page: pageNumber, pageSize: 20, total: candidates.length, totalPages },
});
const rfq: RFQItem = {
  id: 'console-rfq', rfqNumber: 'RFQ-CONSOLE', title: 'Console RFQ', category: 'Cables',
  sourcingMode: 'mode_1', status: 'PO Generated', quotesCount: 1,
  targetDeliveryDate: '2026-12-01', budget: 2000, createdAt: '2026-10-01',
  chasingActive: false, extractedEntities: [], awardedVendor: candidate.name, awardedAmount: 1000,
  quotes: [{ vendorId: candidate.id, vendorName: candidate.name, vendorCategory: 'Client List',
    unitPrice: 100, totalPrice: 1000, leadTimeDays: 5, aiMatchScore: 95,
    warrantyYears: 0, complianceStatus: 'Minor Exception', paymentTerms: 'Advance', remarks: 'Quote audit remarks' }],
};

beforeEach(() => {
  jest.resetAllMocks();
  (useApp as jest.Mock).mockReturnValue({ rfqs: [] });
  (getMajorCategories as jest.Mock).mockReturnValue(['Cables', '', '   ']);
  (getMinorCategories as jest.Mock).mockReturnValue([]);
  (fetchCategoryTaxonomy as jest.Mock).mockResolvedValue({ success: true, data: [] });
  (fetchAllVendors as jest.Mock).mockResolvedValue(page([candidate]));
});

describe('vendor source classification', () => {
  test.each(['self_onboarded', 'self_registration', 'legacy_self_onboard', 'legacy_self_reg'])('recognizes self-registration source %s', (source) => {
    expect(classifyVendorSource({ source }).subType).toBe('self_onboarded');
    expect(isBuyerOrSelfOnboardedVendor({ source })).toBe(true);
    expect(isProcucevNetworkVendor({ source })).toBe(false);
  });

  test.each(['buyer_uploaded', 'vendor_master_ingestion', 'historical_purchase_dump', 'buyer_manual', 'buyer_excel', 'buyer', 'legacy_buyer', 'legacy_ingestion', 'legacy_purchase_dump'])('recognizes buyer import source %s', (source) => {
    expect(classifyVendorSource({ source }).subType).toBe('buyer_added');
  });

  test.each(['v-hist-1', 'vm-1', 'v-ingest-1', 'v-buyer-1'])('recognizes legacy buyer identifier %s', (id) => {
    expect(classifyVendorSource({ id }).section).toBe('self_onboard_buyer');
  });

  test('does not treat a name-based identifier as a buyer import', () => {
    expect(classifyVendorSource({ id: 'v-navin-1' }).subType).toBe('source_not_recorded');
  });

  test.each(['category_manager_upload', 'legacy_category_manager', 'legacy_cm_upload', 'excel'])('recognizes catalog upload source %s', (source) => {
    expect(classifyVendorSource({ source }).subType).toBe('cm_upload');
    expect(isProcucevNetworkVendor({ source })).toBe(true);
  });

  test.each(['v-bulk-1', 'v-cm-1'])('recognizes catalog identifier %s', (id) => {
    expect(classifyVendorSource({ id }).subType).toBe('cm_upload');
  });

  test('uses buyer binding, excludes the public all marker, and preserves CM upload ownership', () => {
    expect(classifyVendorSource({ buyerId: 'buyer-1' }).subType).toBe('buyer_added');
    expect(classifyVendorSource({ buyerAccountId: 'buyer-2' }).subType).toBe('buyer_added');
    expect(classifyVendorSource({ buyerAccountId: 'all', buyerId: 'all' }).subType).toBe('source_not_recorded');
    expect(classifyVendorSource({ source: 'procucev_network' }).subType).toBe('procucev_network');
    expect(classifyVendorSource({ source: 'category_manager_upload', buyerId: 'buyer-1' }).subType).toBe('cm_upload');
    expect(classifyVendorSource({ addedByBuyerCompany: 'Owner company' }).label).toContain('Owner company');
    expect(classifyVendorSource(null as unknown as Parameters<typeof classifyVendorSource>[0]).subType).toBe('source_not_recorded');
  });
});

test('filters the two supplier streams and audits a quotation with real metrics and matrix navigation', async () => {
  (useApp as jest.Mock).mockReturnValue({ rfqs: [rfq, { ...rfq, id: 'no-quote', quotes: [] }],
    categoryTaxonomy: [null, {}, { majorCategory: ' Store Category ' }, { majorCategory: 'API Category' }] });
  (fetchAllVendors as jest.Mock).mockResolvedValue(page([
    candidate,
    { ...candidate, id: 'self-vendor', name: 'Self Supplier', contactPerson: '', source: 'self_onboarded' },
    { ...candidate, id: 'buyer-vendor', name: 'Buyer Supplier', source: 'buyer_manual', addedByBuyerCompany: 'Owner company' },
    { ...candidate, id: 'cm-vendor', name: ' ', contactPerson: '', email: '', phone: '', location: '', pincode: '', source: 'category_manager_upload' },
  ]));
  const navigate = jest.fn();
  render(<VendorConsole onNavigateToMatrix={navigate} />);
  const card = await screen.findByTestId(`vendor-card-${candidate.id}`);
  expect(within(card).getByText(candidate.email)).toBeInTheDocument();
  expect(within(card).getByTestId(`vendor-pincode-${candidate.id}`)).toHaveTextContent('PIN: 560037');
  expect(screen.getByTestId(`scorecard-vendor-pincode-${candidate.id}`)).toHaveTextContent('560037');
  expect(screen.getByRole('option', { name: 'API Category' })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'Store Category' })).toBeInTheDocument();
  fireEvent.click(within(card).getByRole('button', { name: UI_STRINGS.actions.reviewVendorPerformance }));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByTestId('vendor-modal-pincode')).toHaveTextContent('560037');
  fireEvent.click(within(dialog).getByText(rfq.title));
  expect(within(dialog).getByText(rfq.quotes[0].remarks || '')).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('button', { name: /Go to Central Quote Matrix/ }));
  expect(navigate).toHaveBeenCalledWith(rfq);
  fireEvent.click(within(dialog).getByText(rfq.title));
  fireEvent.click(within(dialog).getByRole('button', { name: /Close Modal/ }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /1\. CM Uploaded/ }));
  expect(screen.queryByTestId('vendor-card-self-vendor')).not.toBeInTheDocument();
  expect(screen.getByTestId('vendor-card-cm-vendor')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /2\. Self-Onboard/ }));
  expect(screen.queryByTestId(`vendor-card-${candidate.id}`)).not.toBeInTheDocument();
  fireEvent.click(within(screen.getByTestId('vendor-card-self-vendor')).getByRole('button', { name: UI_STRINGS.actions.reviewVendorPerformance }));
  fireEvent.keyDown(window, { key: 'Enter' });
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /All Suppliers/ }));
  fireEvent.click(within(screen.getByTestId('vendor-card-cm-vendor')).getByRole('button', { name: UI_STRINGS.actions.reviewVendorPerformance }));
  expect(within(screen.getByRole('dialog')).getByTestId('vendor-modal-pincode')).toHaveTextContent(UI_STRINGS.dataLoad.emptyCell);
  fireEvent.click(screen.getByRole('dialog'));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  fireEvent.click(within(screen.getByTestId(`vendor-card-${candidate.id}`)).getByRole('button', { name: UI_STRINGS.actions.reviewVendorPerformance }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^Close modal$/ }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /Add \/ Upload CM Vendors/ }));
  expect(screen.getByTestId('vendor-upload-modal')).toBeInTheDocument();
});

test('keeps latest category results when a slower initial request arrives later', async () => {
  let resolveEarlier = (value: ReturnType<typeof page>) => { void value; };
  (fetchAllVendors as jest.Mock)
    .mockImplementationOnce(() => new Promise((resolve) => { resolveEarlier = resolve; }))
    .mockResolvedValueOnce(page([{ ...candidate, name: 'Current supplier' }]));
  render(<VendorConsole onNavigateToMatrix={jest.fn()} />);
  fireEvent.change(screen.getAllByRole('combobox')[2], { target: { value: 'Cables' } });
  await waitFor(() => expect(screen.getByTestId(`vendor-card-${candidate.id}`)).toBeInTheDocument(), { timeout: 3000 });
  await act(async () => resolveEarlier(page([{ ...candidate, id: 'stale', name: 'Stale supplier' }])));
  expect(screen.queryByTestId('vendor-card-stale')).not.toBeInTheDocument();
  expect(fetchAllVendors).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'Cables' }));
});

test('minor category filter is scoped to the selected major and sent as minors in the payload', async () => {
  (useApp as jest.Mock).mockReturnValue({
    rfqs: [],
    categoryTaxonomy: [
      { majorCategory: 'IT', minorCategories: ['Laptops', 'Servers'] },
      { majorCategory: 'Cables', minorCategories: ['Power Cables'] },
    ],
  });
  render(<VendorConsole onNavigateToMatrix={jest.fn()} />);
  expect(fetchCategoryTaxonomy).not.toHaveBeenCalled();
  const minorSelect = await screen.findByRole('combobox', { name: 'Category' });
  expect(minorSelect).toBeDisabled();

  const majorSelect = screen.getAllByRole('combobox')[2];
  await screen.findByRole('option', { name: 'IT' });
  fireEvent.change(majorSelect, { target: { value: 'IT' } });
  expect(minorSelect).toBeEnabled();
  expect(within(minorSelect).getByRole('option', { name: 'Laptops' })).toBeInTheDocument();
  expect(within(minorSelect).queryByRole('option', { name: 'Power Cables' })).not.toBeInTheDocument();

  fireEvent.change(minorSelect, { target: { value: 'Laptops' } });
  await waitFor(() =>
    expect(fetchAllVendors).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'IT', minors: ['Laptops'] }))
  );

  // Changing the major clears the minor in the same request.
  fireEvent.change(majorSelect, { target: { value: 'Cables' } });
  expect(minorSelect).toHaveValue('');
  await waitFor(() =>
    expect(fetchAllVendors).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'Cables', minors: [] }))
  );
});

describe('pincode filter and filter combinations', () => {
  const taxonomy = {
    success: true,
    data: [{ majorCategory: 'IT', minorCategories: ['Laptop', 'Printers'] }],
  };
  const lastCall = () => (fetchAllVendors as jest.Mock).mock.calls.at(-1)?.[0];

  test('sends a pincode only once it has 3–6 digits, strips non-digits, and shows a hint while partial', async () => {
    render(<VendorConsole onNavigateToMatrix={jest.fn()} />);
    const pin = await screen.findByRole('textbox', { name: 'Pincode' });

    fireEvent.change(pin, { target: { value: '5a6' } });
    expect(pin).toHaveValue('56');
    expect(screen.getByText(/Enter at least 3 digits/)).toBeInTheDocument();
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(lastCall()).toEqual(expect.objectContaining({ pincode: '' }));

    fireEvent.change(pin, { target: { value: '5600011' } });
    expect(pin).toHaveValue('560001');
    expect(screen.queryByText(/Enter at least 3 digits/)).not.toBeInTheDocument();
    await waitFor(() => expect(lastCall()).toEqual(expect.objectContaining({ pincode: '560001' })));

    fireEvent.change(pin, { target: { value: '' } });
    await waitFor(() => expect(lastCall()).toEqual(expect.objectContaining({ pincode: '' })));
  });

  test.each([
    { name: 'category only', category: 'IT', minor: '', pin: '', search: '' },
    { name: 'category + minor', category: 'IT', minor: 'Laptop', pin: '', search: '' },
    { name: 'category + pincode', category: 'IT', minor: '', pin: '560', search: '' },
    { name: 'category + minor + pincode', category: 'IT', minor: 'Laptop', pin: '560001', search: '' },
    { name: 'pincode only', category: '', minor: '', pin: '110', search: '' },
    { name: 'search + pincode', category: '', minor: '', pin: '400', search: 'acme' },
    { name: 'all filters', category: 'IT', minor: 'Printers', pin: '500', search: 'acme' },
  ])('$name: page 1 and Load more send the same combination', async ({ category, minor, pin, search }) => {
    (useApp as jest.Mock).mockReturnValue({ rfqs: [], categoryTaxonomy: taxonomy.data });
    (fetchAllVendors as jest.Mock).mockResolvedValue(page([candidate], 1, 2));
    render(<VendorConsole onNavigateToMatrix={jest.fn()} />);
    await screen.findByRole('option', { name: 'IT' });

    if (category) fireEvent.change(screen.getAllByRole('combobox')[2], { target: { value: category } });
    if (minor) fireEvent.change(screen.getByRole('combobox', { name: 'Category' }), { target: { value: minor } });
    if (pin) fireEvent.change(screen.getByRole('textbox', { name: 'Pincode' }), { target: { value: pin } });
    if (search) fireEvent.change(screen.getByPlaceholderText(/Search Vendor name/), { target: { value: search } });

    const expected = { category, minors: minor ? [minor] : [], pincode: pin, search };
    await waitFor(() => expect(lastCall()).toEqual(expect.objectContaining({ page: 1, ...expected })), { timeout: 3000 });

    (fetchAllVendors as jest.Mock).mockResolvedValueOnce(page([{ ...candidate, id: 'second' }], 2, 2));
    fireEvent.click(await screen.findByTestId('load-more-vendor-cards'));
    await waitFor(() => expect(lastCall()).toEqual(expect.objectContaining({ page: 2, ...expected })));
  });
});

test('ignores stale pagination responses and treats an exact category search as a category filter', async () => {
  let resolveMore = (value: ReturnType<typeof page>) => { void value; };
  (fetchAllVendors as jest.Mock)
    .mockResolvedValueOnce(page([candidate], 1, 2))
    .mockImplementationOnce(() => new Promise((resolve) => { resolveMore = resolve; }))
    .mockResolvedValueOnce(page([{ ...candidate, id: 'filtered', name: 'Filtered supplier' }], 1, 2))
    .mockResolvedValueOnce(page([{ ...candidate, id: 'second', name: 'Second supplier' }], 2, 2));
  render(<VendorConsole onNavigateToMatrix={jest.fn()} />);
  fireEvent.click(await screen.findByTestId('load-more-vendor-cards'));
  fireEvent.change(screen.getByPlaceholderText(/Search Vendor name/), { target: { value: 'Cables' } });
  await waitFor(() => expect(screen.getByTestId('vendor-card-filtered')).toBeInTheDocument(), { timeout: 3000 });
  await act(async () => resolveMore(page([{ ...candidate, id: 'stale', name: 'Stale supplier' }], 2, 2)));
  expect(screen.queryByTestId('vendor-card-stale')).not.toBeInTheDocument();
  expect(fetchAllVendors).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'Cables', search: '' }));
});

test('uses fallback categories and renders sparse vendors when taxonomy is empty', async () => {
  (getMajorCategories as jest.Mock).mockReturnValue([]);
  (useApp as jest.Mock).mockReturnValue({ rfqs: [], categoryTaxonomy: [] });
  (fetchAllVendors as jest.Mock).mockResolvedValue(page([{ ...candidate, name: '', contactPerson: '', email: '', phone: '', majorCategory: '' }]));
  render(<VendorConsole onNavigateToMatrix={jest.fn()} />);
  expect(await screen.findByTestId(`vendor-card-${candidate.id}`)).toBeInTheDocument();
  expect(fetchCategoryTaxonomy).not.toHaveBeenCalled();
});

test('retains fallback options when store taxonomy contains blank categories', async () => {
  (useApp as jest.Mock).mockReturnValue({ rfqs: [], categoryTaxonomy: [{ majorCategory: '' }] });
  render(<VendorConsole onNavigateToMatrix={jest.fn()} />);
  await screen.findByTestId(`vendor-card-${candidate.id}`);
  expect(screen.getByRole('option', { name: 'Cables' })).toBeInTheDocument();
  expect(fetchCategoryTaxonomy).not.toHaveBeenCalled();
});
