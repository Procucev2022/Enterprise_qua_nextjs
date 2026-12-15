import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import InviteVendorsModal from '@/app/category-manager/InviteVendorsModal';
import { useApp } from '@/lib/store';
import * as rfqClient from '@/lib/rfqClient';
import * as validationSchemas from '@/lib/validationSchemas';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { MAX_INVITE_VENDORS } from '@/lib/constants';
import type { RFQItem, RFQVendorCandidate } from '@/lib/types';

jest.setTimeout(35000);

jest.mock('@/lib/validationSchemas', () => {
  const actual = jest.requireActual('@/lib/validationSchemas');
  return {
    __esModule: true,
    ...actual,
    validatePincode: jest.fn().mockResolvedValue({ isValid: false, unverified: true }),
  };
});

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

jest.mock('@/lib/rfqClient', () => ({
  fetchVendorCandidates: jest.fn(),
  fetchAllVendors: jest.fn(),
  inviteVendorsToRFQ: jest.fn(),
}));

const S = UI_STRINGS.inviteVendors;
const mockShowToast = jest.fn();
const mockOnClose = jest.fn();
const mockOnInvited = jest.fn();

const RFQ: RFQItem = {
  id: 'rfq-1',
  rfqNumber: 'RFQ-2026-001',
  title: 'Copper Cable',
  category: 'Cables',
  sourcingMode: 'mode_1',
  status: 'Quotes Pending',
  quotesCount: 0,
  targetDeliveryDate: '2026-12-01',
  budget: 0,
  createdAt: '2026-09-01T00:00:00.000Z',
  extractedEntities: [],
  quotes: [],
  chasingActive: false,
};

function candidate(overrides: Partial<RFQVendorCandidate> & { id: string }): RFQVendorCandidate {
  return {
    name: `Vendor ${overrides.id}`,
    majorCategory: 'Cables',
    alreadyInvited: false,
    ...overrides,
  } as RFQVendorCandidate;
}

const mockFetchCandidates = rfqClient.fetchVendorCandidates as jest.Mock;
const mockFetchAllVendors = rfqClient.fetchAllVendors as jest.Mock;
const mockInvite = rfqClient.inviteVendorsToRFQ as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  (useApp as jest.Mock).mockReturnValue({ showToast: mockShowToast });
  mockFetchCandidates.mockResolvedValue({ success: true, candidates: [] });
  mockFetchAllVendors.mockResolvedValue({
    success: true,
    candidates: [],
    pagination: { page: 1, pageSize: 50, total: 0, totalPages: 1 },
  });
});

describe('InviteVendorsModal', () => {
  it('renders nothing when closed or when there is no RFQ', () => {
    const { container, rerender } = render(
      <InviteVendorsModal isOpen={false} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />
    );
    expect(container).toBeEmptyDOMElement();

    rerender(<InviteVendorsModal isOpen={true} rfq={null} onClose={mockOnClose} onInvited={mockOnInvited} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows a loading state, then the fetched candidates', async () => {
    mockFetchCandidates.mockResolvedValue({
      success: true,
      candidates: [candidate({ id: 'v-1' }), candidate({ id: 'v-2', alreadyInvited: true })],
    });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);

    expect(screen.getByText(S.loading)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Vendor v-1')).toBeInTheDocument());
    expect(screen.getByText('Vendor v-2')).toBeInTheDocument();
    expect(screen.getByText(S.alreadyInvitedBadge)).toBeInTheDocument();
    expect(mockFetchCandidates).toHaveBeenCalledWith('rfq-1');
  });

  it('shows an error state when the candidate fetch fails', async () => {
    mockFetchCandidates.mockResolvedValue({ success: false, reason: 'SERVER', error: 'Boom.' });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);

    await waitFor(() => expect(screen.getByText('Boom.')).toBeInTheDocument());
  });

  it('falls back to the default load-failed message when the server gives no error text', async () => {
    mockFetchCandidates.mockResolvedValue({ success: false, reason: 'SERVER', error: '' });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);

    await waitFor(() => expect(screen.getByText(S.loadFailed)).toBeInTheDocument());
  });

  it('shows an empty state when there are no candidates', async () => {
    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);

    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());
  });

  it('selects and deselects an individual candidate, gating the submit button on selection', async () => {
    mockFetchCandidates.mockResolvedValue({ success: true, candidates: [candidate({ id: 'v-1' })] });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText('Vendor v-1')).toBeInTheDocument());

    const submitButton = screen.getByRole('button', { name: formatString(S.inviteAction, { count: 0 }) });
    expect(submitButton).toBeDisabled();

    const checkbox = screen.getByRole('checkbox');
    fireEvent.click(checkbox);
    expect(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 1 }) })).not.toBeDisabled();

    fireEvent.click(checkbox);
    expect(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 0 }) })).toBeDisabled();
  });

  it('does not toggle an already-invited candidate (disabled checkbox)', async () => {
    mockFetchCandidates.mockResolvedValue({
      success: true,
      candidates: [candidate({ id: 'v-1', alreadyInvited: true })],
    });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText('Vendor v-1')).toBeInTheDocument());

    expect(screen.getByRole('checkbox')).toBeDisabled();
  });

  it('select-all / deselect-all toggles every invitable candidate, skipping already-invited ones', async () => {
    mockFetchCandidates.mockResolvedValue({
      success: true,
      candidates: [candidate({ id: 'v-1' }), candidate({ id: 'v-2' }), candidate({ id: 'v-3', alreadyInvited: true })],
    });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText('Vendor v-1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: S.selectAll }));
    expect(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 2 }) })).not.toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: S.deselectAll }));
    expect(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 0 }) })).toBeDisabled();
  });

  it('does not show the select-all control when there is nobody left to invite', async () => {
    mockFetchCandidates.mockResolvedValue({
      success: true,
      candidates: [candidate({ id: 'v-1', alreadyInvited: true })],
    });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText('Vendor v-1')).toBeInTheDocument());

    expect(screen.queryByRole('button', { name: S.selectAll })).not.toBeInTheDocument();
  });

  it('submits the selected vendor ids, toasts success, calls onInvited, and closes', async () => {
    mockFetchCandidates.mockResolvedValue({ success: true, candidates: [candidate({ id: 'v-1' })] });
    const updatedRfq = { ...RFQ, quotesCount: 1 };
    mockInvite.mockResolvedValue({ success: true, rfq: updatedRfq, invitedCount: 1 });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText('Vendor v-1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 1 }) }));

    await waitFor(() => expect(mockInvite).toHaveBeenCalledWith('rfq-1', ['v-1']));
    expect(mockShowToast).toHaveBeenCalledWith(
      S.successTitle,
      formatString(S.successMessage, { count: 1, rfqNumber: RFQ.rfqNumber }),
      'success'
    );
    expect(mockOnInvited).toHaveBeenCalledWith(updatedRfq, 1);
    expect(mockOnClose).toHaveBeenCalled();
  });

  it('toasts a warning and stays open when the invite call fails', async () => {
    mockFetchCandidates.mockResolvedValue({ success: true, candidates: [candidate({ id: 'v-1' })] });
    mockInvite.mockResolvedValue({ success: false, reason: 'SERVER', error: 'Invite failed.' });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText('Vendor v-1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 1 }) }));

    await waitFor(() => expect(mockInvite).toHaveBeenCalled());
    expect(mockShowToast).toHaveBeenCalledWith(S.failTitle, 'Invite failed.', 'warning');
    expect(mockOnClose).not.toHaveBeenCalled();
  });

  it('does not submit when nothing is selected', async () => {
    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 0 }) }));
    expect(mockInvite).not.toHaveBeenCalled();
  });

  it('closes via the header close button and the footer cancel button', async () => {
    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());

    fireEvent.click(screen.getByLabelText(S.closeAria));
    expect(mockOnClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: S.cancelAction }));
    expect(mockOnClose).toHaveBeenCalledTimes(2);
  });

  it('works without an onInvited callback', async () => {
    mockFetchCandidates.mockResolvedValue({ success: true, candidates: [candidate({ id: 'v-1' })] });
    mockInvite.mockResolvedValue({ success: true, rfq: RFQ, invitedCount: 1 });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} />);
    await waitFor(() => expect(screen.getByText('Vendor v-1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 1 }) }));

    await waitFor(() => expect(mockOnClose).toHaveBeenCalled());
  });

  it('shows inline feedback and keeps modal open when invitedCount is 0 without exclusions', async () => {
    const rfqUnchanged = { ...RFQ, assignedVendors: [] };
    mockFetchCandidates.mockResolvedValue({ success: true, candidates: [candidate({ id: 'v-1' })] });
    mockInvite.mockResolvedValue({ success: true, rfq: rfqUnchanged, invitedCount: 0 });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText('Vendor v-1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 1 }) }));

    await waitFor(() => expect(mockInvite).toHaveBeenCalledWith('rfq-1', ['v-1']));
    expect(screen.getByTestId('invite-submit-feedback')).toHaveTextContent(S.noNewVendorsMessage);
    expect(mockShowToast).toHaveBeenCalledWith(S.noNewVendorsTitle, S.noNewVendorsMessage, 'warning');
    expect(mockOnInvited).toHaveBeenCalledWith(rfqUnchanged, 0);
    expect(mockOnClose).not.toHaveBeenCalled();
  });

  it('catches rejected invite requests, shows inline error feedback, and re-enables the submit button', async () => {
    mockFetchCandidates.mockResolvedValue({ success: true, candidates: [candidate({ id: 'v-1' })] });
    mockInvite.mockRejectedValue(new Error('Network timeout'));

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText('Vendor v-1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('checkbox'));
    const submitBtn = screen.getByRole('button', { name: formatString(S.inviteAction, { count: 1 }) });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(screen.getByTestId('invite-submit-feedback')).toHaveTextContent(S.inviteRequestFailedMessage);
    });
    expect(mockShowToast).toHaveBeenCalledWith(S.failTitle, S.inviteRequestFailedMessage, 'warning');
    expect(mockOnClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 1 }) })).not.toBeDisabled();
  });

  it('shows inline error feedback when the invite response fails with a server message', async () => {
    mockFetchCandidates.mockResolvedValue({ success: true, candidates: [candidate({ id: 'v-1' })] });
    mockInvite.mockResolvedValue({ success: false, reason: 'SERVER', error: 'Rate limit exceeded.' });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText('Vendor v-1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 1 }) }));

    await waitFor(() => {
      expect(screen.getByTestId('invite-submit-feedback')).toHaveTextContent('Rate limit exceeded.');
    });
    expect(mockShowToast).toHaveBeenCalledWith(S.failTitle, 'Rate limit exceeded.', 'warning');
  });

  it('treats vendors matching assigned emails case-insensitively as already invited', async () => {
    const rfqWithEmailOnly = {
      ...RFQ,
      assignedVendors: [{ id: 'legacy-other-id', name: 'Assigned Vendor', email: 'MatchMe@Example.test' }],
    };
    const emailDup = candidate({
      id: 'v-email-dup',
      name: 'Email Dup Vendor',
      email: 'matchme@example.test',
      alreadyInvited: false,
    });
    const freshVendor = candidate({
      id: 'v-fresh',
      name: 'Fresh Vendor',
      email: 'fresh@example.test',
      alreadyInvited: false,
    });
    mockFetchCandidates.mockResolvedValue({ success: true, candidates: [emailDup] });
    mockFetchAllVendors.mockResolvedValue({
      success: true,
      candidates: [emailDup, freshVendor],
      pagination: { page: 1, pageSize: 50, total: 2, totalPages: 1 },
    });

    render(
      <InviteVendorsModal
        isOpen={true}
        rfq={rfqWithEmailOnly}
        onClose={mockOnClose}
        onInvited={mockOnInvited}
      />
    );

    await waitFor(() => expect(screen.getByText('Email Dup Vendor')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 1 }) }));

    expect(mockInvite).not.toHaveBeenCalled();
    expect(screen.getByTestId('invite-submit-feedback')).toHaveTextContent(S.alreadyInvitedMessage);
    expect(mockShowToast).toHaveBeenCalledWith(S.alreadyInvitedTitle, S.alreadyInvitedMessage, 'warning');

    fireEvent.click(screen.getByTestId('invite-tab-all'));
    await waitFor(() => expect(screen.getByText('Fresh Vendor')).toBeInTheDocument());
    expect(screen.getByText(S.alreadyInvitedBadge)).toBeInTheDocument();
    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes[0]).toBeDisabled();
    expect(checkboxes[1]).not.toBeDisabled();
  });
});

describe('InviteVendorsModal — All Vendors tab', () => {
  it('lazily fetches all vendors only on first switch to the All Vendors tab', async () => {
    mockFetchAllVendors.mockResolvedValue({
      success: true,
      candidates: [candidate({ id: 'v-9', name: 'Bolt Supplies', majorCategory: 'Fasteners' })],
    });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());
    expect(mockFetchAllVendors).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('invite-tab-all'));

    expect(screen.getByText(S.loading)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Bolt Supplies')).toBeInTheDocument());
    expect(mockFetchAllVendors).toHaveBeenCalledTimes(1);

    // Switching away and back does not refetch.
    fireEvent.click(screen.getByTestId('invite-tab-category'));
    fireEvent.click(screen.getByTestId('invite-tab-all'));
    expect(mockFetchAllVendors).toHaveBeenCalledTimes(1);
  });

  it('shows an error state when the all-vendors fetch fails, falling back to the default message', async () => {
    mockFetchAllVendors.mockResolvedValue({ success: false, reason: 'SERVER', error: '' });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('invite-tab-all'));

    await waitFor(() => expect(screen.getByText(S.allVendorsLoadFailed)).toBeInTheDocument());
  });

  it('shows an empty state when there are no vendors found', async () => {
    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('invite-tab-all'));

    await waitFor(() => expect(screen.getByText(S.noVendorsFound)).toBeInTheDocument());
  });

  it('sends the search term to the server (debounced) and renders only what it returns', async () => {
    const alpha = candidate({ id: 'v-1', name: 'Alpha Traders', majorCategory: 'Cables', email: 'a@x.com', minorCategories: ['Copper'] });
    const bolt = candidate({ id: 'v-2', name: 'Bolt Supplies', majorCategory: 'Fasteners', email: 'b@y.com', minorCategories: ['Steel'] });
    const page = (candidates: RFQVendorCandidate[]) => ({
      success: true,
      candidates,
      pagination: { page: 1, pageSize: 50, total: candidates.length, totalPages: 1 },
    });

    // The real endpoint filters server-side; this mock stands in for that by
    // inspecting the `search` option the component sent.
    mockFetchAllVendors.mockImplementation(async (opts: { search?: string } = {}) => {
      const q = (opts.search || '').toLowerCase();
      if (!q) return page([alpha, bolt]);
      const all = [alpha, bolt];
      return page(
        all.filter((v) =>
          [v.name, v.majorCategory, v.email, ...(v.minorCategories || [])].some((f) =>
            String(f || '').toLowerCase().includes(q)
          )
        )
      );
    });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('invite-tab-all'));
    await waitFor(() => expect(screen.getByText('Alpha Traders')).toBeInTheDocument());
    expect(screen.getByText('Bolt Supplies')).toBeInTheDocument();

    const search = screen.getByPlaceholderText(S.searchPlaceholder);

    fireEvent.change(search, { target: { value: 'bolt' } });
    await waitFor(() => expect(mockFetchAllVendors).toHaveBeenCalledWith(expect.objectContaining({ search: 'bolt' })));
    await waitFor(() => expect(screen.queryByText('Alpha Traders')).not.toBeInTheDocument());
    expect(screen.getByText('Bolt Supplies')).toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'copper' } });
    await waitFor(() => expect(screen.getByText('Alpha Traders')).toBeInTheDocument(), { timeout: 10000 });
    expect(screen.queryByText('Bolt Supplies')).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'y.com' } });
    await waitFor(() => expect(screen.getByText('Bolt Supplies')).toBeInTheDocument(), { timeout: 10000 });
    expect(screen.queryByText('Alpha Traders')).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: '' } });
    await waitFor(() => expect(screen.getByText('Alpha Traders')).toBeInTheDocument(), { timeout: 10000 });
    expect(screen.getByText('Bolt Supplies')).toBeInTheDocument();
  });

  it('shows a Load More button when more pages remain, and appends the next page on click', async () => {
    const first = Array.from({ length: 2 }, (_, i) => candidate({ id: `v-${i}`, name: `Vendor ${i}` }));
    const second = [candidate({ id: 'v-extra', name: 'Extra Vendor' })];
    mockFetchAllVendors
      .mockResolvedValueOnce({ success: true, candidates: first, pagination: { page: 1, pageSize: 2, total: 3, totalPages: 2 } })
      .mockResolvedValueOnce({ success: true, candidates: second, pagination: { page: 2, pageSize: 2, total: 3, totalPages: 2 } });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('invite-tab-all'));
    await waitFor(() => expect(screen.getByText('Vendor 0')).toBeInTheDocument());

    const loadMore = screen.getByTestId('load-more-vendors');
    fireEvent.click(loadMore);

    await waitFor(() => expect(screen.getByText('Extra Vendor')).toBeInTheDocument());
    expect(screen.getByText('Vendor 0')).toBeInTheDocument();
    expect(mockFetchAllVendors).toHaveBeenCalledWith(expect.objectContaining({ page: 2 }));
  });

  it('shows an error and falls back to the default message when Load More itself fails', async () => {
    const first = Array.from({ length: 2 }, (_, i) => candidate({ id: `v-${i}`, name: `Vendor ${i}` }));
    mockFetchAllVendors
      .mockResolvedValueOnce({ success: true, candidates: first, pagination: { page: 1, pageSize: 2, total: 4, totalPages: 2 } })
      .mockResolvedValueOnce({ success: false, reason: 'SERVER', error: '' });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('invite-tab-all'));
    await waitFor(() => expect(screen.getByText('Vendor 0')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('load-more-vendors'));

    // allVendorsError is shared with the initial-load error state, so a
    // failed Load More replaces the list with the error message rather than
    // leaving the already-loaded first page visible underneath it.
    await waitFor(() => expect(screen.getByText(S.allVendorsLoadFailed)).toBeInTheDocument());
    expect(screen.queryByText('Vendor 0')).not.toBeInTheDocument();
  });

  it('shows the outside-category badge only for all-vendor rows whose category does not match the RFQ signals, including extractedEntities-derived signals', async () => {
    mockFetchAllVendors.mockResolvedValue({
      success: true,
      candidates: [
        candidate({ id: 'v-1', name: 'Matches RFQ', majorCategory: 'Cables', minorCategories: ['Copper Wire'] }),
        candidate({ id: 'v-2', name: 'No Match', majorCategory: 'Fasteners', minorCategories: ['Screws'] }),
        candidate({ id: 'v-3', name: 'Matches Minor', majorCategory: 'Copper Wire' }),
        candidate({ id: 'v-4', name: 'Matches Entity Category', majorCategory: 'Insulation' }),
      ],
    });
    const rfqWithEntities: RFQItem = {
      ...RFQ,
      extractedEntities: [{ majorCategory: 'Electricals', minorCategory: 'Copper Wire', category: 'Insulation' } as any],
    };

    render(<InviteVendorsModal isOpen={true} rfq={rfqWithEntities} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument(), { timeout: 10000 });
    fireEvent.click(screen.getByTestId('invite-tab-all'));
    await waitFor(() => expect(screen.getByText('Matches RFQ')).toBeInTheDocument(), { timeout: 10000 });

    // The RFQ names the minor 'Copper Wire', so only a vendor carrying that minor (or named
    // 'Copper Wire' as its major) is inside. A vendor whose major alone is 'Insulation' is outside.
    const badges = screen.getAllByTestId('outside-category-badge');
    expect(badges).toHaveLength(2);
    expect(screen.getByText('No Match').closest('label')).toContainElement(badges[0]);
    expect(screen.getByText('Matches Entity Category').closest('label')).toContainElement(badges[1]);
    expect(screen.getByText('Matches RFQ').closest('label')?.querySelector('[data-testid="outside-category-badge"]')).toBeNull();
    expect(screen.getByText('Matches Minor').closest('label')?.querySelector('[data-testid="outside-category-badge"]')).toBeNull();
  });

  it('derives alreadyInvited for all-vendor rows from the RFQ\'s own assignedVendors, hiding the outside-category badge for them', async () => {
    mockFetchAllVendors.mockResolvedValue({
      success: true,
      candidates: [candidate({ id: 'v-1', name: 'Already In', majorCategory: 'Fasteners' })],
    });
    const rfqWithAssigned: RFQItem = { ...RFQ, assignedVendors: [{ id: 'v-1', name: 'Already In' } as any] };

    render(<InviteVendorsModal isOpen={true} rfq={rfqWithAssigned} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('invite-tab-all'));
    await waitFor(() => expect(screen.getByText('Already In')).toBeInTheDocument());

    expect(screen.getByText(S.alreadyInvitedBadge)).toBeInTheDocument();
    expect(screen.queryByTestId('outside-category-badge')).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox')).toBeDisabled();
  });

  it('selects and invites a vendor found only via the All Vendors tab', async () => {
    mockFetchAllVendors.mockResolvedValue({
      success: true,
      candidates: [candidate({ id: 'v-9', name: 'Bolt Supplies', majorCategory: 'Fasteners' })],
    });
    mockInvite.mockResolvedValue({ success: true, rfq: RFQ, invitedCount: 1 });

    render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('invite-tab-all'));
    await waitFor(() => expect(screen.getByText('Bolt Supplies')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 1 }) }));

    await waitFor(() => expect(mockInvite).toHaveBeenCalledWith('rfq-1', ['v-9']));
  });

  it('resets tab, search, and all-vendors state each time the modal is reopened', async () => {
    mockFetchAllVendors.mockResolvedValue({
      success: true,
      candidates: [candidate({ id: 'v-9', name: 'Bolt Supplies', majorCategory: 'Fasteners' })],
    });

    const { rerender } = render(
      <InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />
    );
    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('invite-tab-all'));
    await waitFor(() => expect(screen.getByText('Bolt Supplies')).toBeInTheDocument());
    fireEvent.change(screen.getByPlaceholderText(S.searchPlaceholder), { target: { value: 'bolt' } });

    rerender(<InviteVendorsModal isOpen={false} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
    rerender(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);

    await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());
    expect(screen.getByTestId('invite-tab-category')).toHaveClass('bg-indigo-600');
    expect(mockFetchAllVendors).toHaveBeenCalledTimes(1);
  });

  it('selects All Vendors tab initially and starts paginated vendor fetch for uncategorized V0 RFQ', async () => {
    const uncategorizedV0Rfq: RFQItem = {
      ...RFQ,
      id: 'rfq-v0-uncat',
      rfqNumber: 'RFQ-V0-001',
      category: '',
      sourcingMode: 'mode_0',
      extractedEntities: [],
      needsCategoryManagerAssignment: true,
    };

    mockFetchAllVendors.mockResolvedValue({
      success: true,
      candidates: [candidate({ id: 'v-all-1', name: 'Global Hardware Supply', majorCategory: 'Fasteners' })],
      pagination: { page: 1, pageSize: 50, total: 1, totalPages: 1 },
    });

    render(
      <InviteVendorsModal isOpen={true} rfq={uncategorizedV0Rfq} onClose={mockOnClose} onInvited={mockOnInvited} />
    );

    // Initial tab must be 'all'
    expect(screen.getByTestId('invite-tab-all')).toHaveClass('bg-indigo-600');
    // Paginated vendor fetch starts automatically
    await waitFor(() => {
      expect(mockFetchAllVendors).toHaveBeenCalledWith(
        expect.objectContaining({
          page: 1,
          pageSize: 50,
          search: '',
          category: '',
        })
      );
      expect(screen.getByText('Global Hardware Supply')).toBeInTheDocument();
    });
  });

  describe('InviteVendorsModal — Add New Vendor (V0 & V2 feature)', () => {
    test('renders Add New Vendor button across all sourcing modes (Mode 0, 1, 2, 3)', () => {
      const v0Rfq: RFQItem = { ...RFQ, sourcingMode: 'mode_0' };
      const { rerender } = render(
        <InviteVendorsModal isOpen={true} rfq={v0Rfq} onClose={mockOnClose} onInvited={mockOnInvited} />
      );
      expect(screen.getByTestId('add-new-vendor-button')).toBeInTheDocument();

      const v1Rfq: RFQItem = { ...RFQ, sourcingMode: 'mode_1' };
      rerender(<InviteVendorsModal isOpen={true} rfq={v1Rfq} onClose={mockOnClose} onInvited={mockOnInvited} />);
      expect(screen.getByTestId('add-new-vendor-button')).toBeInTheDocument();

      const v2Rfq: RFQItem = { ...RFQ, sourcingMode: 'mode_2' };
      rerender(<InviteVendorsModal isOpen={true} rfq={v2Rfq} onClose={mockOnClose} onInvited={mockOnInvited} />);
      expect(screen.getByTestId('add-new-vendor-button')).toBeInTheDocument();

      const v3Rfq: RFQItem = { ...RFQ, sourcingMode: 'mode_3' };
      rerender(<InviteVendorsModal isOpen={true} rfq={v3Rfq} onClose={mockOnClose} onInvited={mockOnInvited} />);
      expect(screen.getByTestId('add-new-vendor-button')).toBeInTheDocument();
    });

    test('opens Add New Vendor modal, validates input, handles duplicate (409) and successful vendor creation', async () => {
      const v0Rfq: RFQItem = { ...RFQ, sourcingMode: 'mode_0' };
      render(
        <InviteVendorsModal isOpen={true} rfq={v0Rfq} onClose={mockOnClose} onInvited={mockOnInvited} />
      );

      // Open Add New Vendor sub-modal
      fireEvent.click(screen.getByTestId('add-new-vendor-button'));
      expect(screen.getByTestId('add-vendor-modal')).toBeInTheDocument();

      const form = screen.getByTestId('add-vendor-modal').querySelector('form')!;

      // Submit empty form triggers validation error
      fireEvent.submit(form);
      expect(screen.getByText(/Please fill in all required fields/i)).toBeInTheDocument();

      // Fill in fields
      fireEvent.change(screen.getByPlaceholderText(S.companyNamePlaceholder), {
        target: { value: 'New Test Vendor' },
      });
      fireEvent.change(screen.getByPlaceholderText(S.contactPersonPlaceholder), {
        target: { value: 'Amit Sharma' },
      });
      fireEvent.change(screen.getByPlaceholderText(S.contactNumberPlaceholder), {
        target: { value: '+91 98765 99999' },
      });
      fireEvent.change(screen.getByPlaceholderText(S.minorCategoryPlaceholder), {
        target: { value: 'Special Pipes' },
      });
      fireEvent.change(screen.getByPlaceholderText(S.cityPlaceholder), {
        target: { value: 'Mumbai' },
      });
      fireEvent.change(screen.getByPlaceholderText(S.statePlaceholder), {
        target: { value: 'Maharashtra' },
      });
      fireEvent.change(screen.getByPlaceholderText(S.pincodePlaceholder), {
        target: { value: '400001' },
      });
      const categorySelect = screen.getByTestId('add-vendor-modal').querySelector('select')!;
      fireEvent.change(categorySelect, { target: { value: categorySelect.options[0]?.value || 'General' } });

      fireEvent.change(screen.getByPlaceholderText(S.emailPlaceholder), {
        target: { value: 'invalid-email' },
      });

      // Submit with invalid email
      fireEvent.submit(form);
      expect(screen.getByText(/Please enter a valid email address/i)).toBeInTheDocument();

      // Valid email
      fireEvent.change(screen.getByPlaceholderText(S.emailPlaceholder), {
        target: { value: 'valid@testvendor.com' },
      });

      // Test cancel button
      const cancelBtn = within(screen.getByTestId('add-vendor-modal')).getByRole('button', { name: /Cancel/i });
      fireEvent.click(cancelBtn);
      expect(screen.queryByTestId('add-vendor-modal')).not.toBeInTheDocument();

      // Re-open modal
      fireEvent.click(screen.getByTestId('add-new-vendor-button'));
      const reopenedForm = screen.getByTestId('add-vendor-modal').querySelector('form')!;
      fireEvent.change(screen.getByPlaceholderText(S.companyNamePlaceholder), {
        target: { value: 'New Test Vendor' },
      });
      fireEvent.change(screen.getByPlaceholderText(S.contactPersonPlaceholder), {
        target: { value: 'Amit Sharma' },
      });
      fireEvent.change(screen.getByPlaceholderText(S.contactNumberPlaceholder), {
        target: { value: '+91 98765 99999' },
      });
      fireEvent.change(screen.getByPlaceholderText(S.emailPlaceholder), {
        target: { value: 'valid@testvendor.com' },
      });

      // Mock duplicate 409 response
      global.fetch = jest.fn().mockResolvedValueOnce({
        status: 409,
        ok: false,
        json: async () => ({ success: false, error: 'A vendor with this email is already registered.' }),
      } as any);

      await act(async () => {
        fireEvent.submit(reopenedForm);
      });
      expect(screen.getByText(/A vendor with this email is already registered/i)).toBeInTheDocument();

      // Mock 500 error response
      global.fetch = jest.fn().mockResolvedValueOnce({
        status: 500,
        ok: false,
        json: async () => ({ success: false, error: 'Server error creating vendor' }),
      } as any);

      await act(async () => {
        fireEvent.submit(reopenedForm);
      });
      expect(screen.getByText(/Server error creating vendor/i)).toBeInTheDocument();

      // Mock network throw error
      global.fetch = jest.fn().mockRejectedValueOnce(new Error('Network offline'));

      await act(async () => {
        fireEvent.submit(reopenedForm);
      });
      expect(screen.getByText(/Network offline/i)).toBeInTheDocument();

      // Mock successful 201 response
      global.fetch = jest.fn().mockResolvedValueOnce({
        status: 201,
        ok: true,
        json: async () => ({
          success: true,
          vendor: {
            id: 'v-newly-created',
            name: 'New Test Vendor',
            email: 'valid@testvendor.com',
            phone: '+91 98765 99999',
            contactPerson: 'Amit Sharma',
            majorCategory: 'Mechanical & Fluid Equipment',
            minorCategories: [],
            onboardingEmailStatus: 'pending',
          },
        }),
      } as any);

      await act(async () => {
        fireEvent.submit(reopenedForm);
      });

      // Modal closed and candidate added & selected
      await waitFor(() => {
        expect(screen.queryByTestId('add-vendor-modal')).not.toBeInTheDocument();
        expect(screen.getByText('New Test Vendor')).toBeInTheDocument();
      });
      expect(mockShowToast).toHaveBeenCalledWith(
        UI_STRINGS.vendorOnboarding.addedTitle,
        formatString(UI_STRINGS.vendorOnboarding.registeredAndSelectedMessage, { name: 'New Test Vendor' }),
        'success'
      );
    });

    test('supports Excel copy-paste into search to auto-match and auto-select vendors with inline summary', async () => {
      const candidateList = Array.from({ length: 25 }, (_, i) =>
        candidate({
          id: `v-cand-${i + 1}`,
          name: `Vendor Cell ${i + 1}`,
          email: `vendor${i + 1}@domain.com`,
          majorCategory: 'Mechanical & Fluid Equipment',
        })
      );
      mockFetchCandidates.mockResolvedValue({ success: true, candidates: candidateList });

      render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
      await waitFor(() => expect(screen.getByText('Vendor Cell 1')).toBeInTheDocument());

      const searchInput = screen.getByTestId('invite-vendors-search');

      // Paste 22 vendors copied from an Excel column (newline-delimited) plus 2 unknown
      const pastedExcelText = [
        ...candidateList.slice(0, 22).map((c) => c.email),
        'unknown1@domain.com',
        'unknown2@domain.com',
      ].join('\r\n');

      fireEvent.paste(searchInput, {
        clipboardData: {
          getData: () => pastedExcelText,
        },
      });

      // Verify limit reached toast (max 20)
      expect(mockShowToast).toHaveBeenCalledWith(
        'Limit Reached',
        formatString(S.maxSelectionWarning, { max: MAX_INVITE_VENDORS }),
        'warning'
      );

      // Verify inline paste summary (22 matched & selected up to limit, 2 not found)
      await waitFor(() => {
        const summary = screen.getByTestId('invite-paste-summary');
        expect(summary).toBeInTheDocument();
        expect(summary).toHaveTextContent(
          formatString(S.pasteSummary, { matched: 22, notFound: 2 })
        );
      });

      // Clearing search clears paste summary
      await waitFor(() => {
        expect(screen.getByTestId('clear-search-btn')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId('clear-search-btn'));
      expect(screen.queryByTestId('invite-paste-summary')).not.toBeInTheDocument();
    });

    test('All Vendors tab: pasting 20 vendor emails searches server, auto-selects all 20, shows email fallback in chips when name is blank, and invites all 20', async () => {
      const twentyVendors = Array.from({ length: 20 }, (_, i) =>
        candidate({
          id: `v-all-20-${i + 1}`,
          name: i < 5 ? '' : `Cable Supplier ${i + 1}`,
          email: `sales.vendor${i + 1}@kwalitycableindia.com`,
          majorCategory: 'Electricals',
        })
      );
      const initialPage = [candidate({ id: 'v-init-1', name: 'Initial Vendor', email: 'init@example.com' })];
      const pastedEmailsText = twentyVendors.map((v) => v.email).join('\r\n');

      mockFetchAllVendors.mockImplementation(async (opts: { search?: string } = {}) => {
        if (!opts.search) {
          return {
            success: true,
            candidates: initialPage,
            pagination: { page: 1, pageSize: 50, total: 80000, totalPages: 1600 },
          };
        }
        return {
          success: true,
          candidates: twentyVendors,
          pagination: { page: 1, pageSize: 100, total: 20, totalPages: 1 },
        };
      });
      mockInvite.mockResolvedValue({ success: true, rfq: RFQ, invitedCount: 20 });

      render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
      await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('invite-tab-all'));
      await waitFor(() => expect(screen.getByText('Initial Vendor')).toBeInTheDocument());

      const searchInput = screen.getByTestId('invite-vendors-search');
      fireEvent.paste(searchInput, {
        clipboardData: {
          getData: () => pastedEmailsText,
        },
      });

      await waitFor(() => {
        expect(mockFetchAllVendors).toHaveBeenCalledWith(
          expect.objectContaining({
            page: 1,
            pageSize: 100,
            search: twentyVendors.map((v) => v.email).join(', '),
          })
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId('invite-paste-summary')).toHaveTextContent(
          formatString(S.pasteSummaryAllMatched, { matched: 20 })
        );
      });

      // Selected chips show email instead of raw UUID when vendor name is blank
      const selectedBar = screen.getByTestId('selected-vendors-bar');
      expect(within(selectedBar).getByText(`✓ ${twentyVendors[0].email}`)).toBeInTheDocument();
      expect(within(selectedBar).getByText('✓ Cable Supplier 6')).toBeInTheDocument();
      expect(screen.getByTestId('selected-vendor-count')).toHaveTextContent('20/20');

      fireEvent.click(screen.getByTestId('invite-selected-vendors-btn'));
      await waitFor(() => {
        expect(mockInvite).toHaveBeenCalledWith(
          RFQ.id,
          twentyVendors.map((v) => v.id)
        );
      });
    });

    test('All Vendors tab: pasting 20 vendor company names searches server with max pageSize, auto-selects all 20, and invites all 20', async () => {
      const twentyCompanies = Array.from({ length: 20 }, (_, i) =>
        candidate({
          id: `v-company-20-${i + 1}`,
          name: `Apex Industrial Solutions ${i + 1} Pvt Ltd`,
          email: `sales${i + 1}@apex-ind-${i + 1}.com`,
          majorCategory: 'Packaging',
        })
      );
      const pastedNamesText = twentyCompanies.map((v) => v.name).join('\r\n');

      mockFetchCandidates.mockResolvedValue({ success: true, candidates: [] });
      mockFetchAllVendors
        .mockResolvedValueOnce({
          success: true,
          candidates: [candidate({ id: 'v-initial', name: 'Initial Vendor', email: 'init@example.com' })],
          pagination: { page: 1, pageSize: 50, total: 633911, totalPages: 12679 },
        })
        .mockResolvedValueOnce({
          success: true,
          candidates: twentyCompanies,
          pagination: { page: 1, pageSize: 200, total: 20, totalPages: 1 },
        });
      mockInvite.mockResolvedValue({ success: true, rfq: RFQ, invitedCount: 20 });

      render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={jest.fn()} />);

      await waitFor(() => expect(mockFetchCandidates).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByTestId('invite-tab-all'));
      await waitFor(() => expect(mockFetchAllVendors).toHaveBeenCalledTimes(1));

      const searchInput = screen.getByTestId('invite-vendors-search');
      fireEvent.paste(searchInput, {
        clipboardData: {
          getData: () => pastedNamesText,
        },
      });

      await waitFor(() => {
        expect(mockFetchAllVendors).toHaveBeenCalledWith(
          expect.objectContaining({
            page: 1,
            pageSize: 200,
            search: twentyCompanies.map((v) => v.name).join(', '),
          })
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId('invite-paste-summary')).toHaveTextContent(
          formatString(S.pasteSummaryAllMatched, { matched: 20 })
        );
      });

      const selectedBar = screen.getByTestId('selected-vendors-bar');
      expect(within(selectedBar).getByText(`✓ ${twentyCompanies[0].name}`)).toBeInTheDocument();
      expect(within(selectedBar).getByText(`✓ ${twentyCompanies[19].name}`)).toBeInTheDocument();
      expect(screen.getByTestId('selected-vendor-count')).toHaveTextContent('20/20');

      fireEvent.click(screen.getByTestId('invite-selected-vendors-btn'));
      await waitFor(() => {
        expect(mockInvite).toHaveBeenCalledWith(
          RFQ.id,
          twentyCompanies.map((v) => v.id)
        );
      });
    });

    test('All Vendors tab: pasting 20 emails with missing records reports matched & not found after server search, and clears summary on search failure', async () => {
      const eighteenVendors = Array.from({ length: 18 }, (_, i) =>
        candidate({
          id: `v-found-${i + 1}`,
          name: `Found Supplier ${i + 1}`,
          email: `found${i + 1}@domain.com`,
        })
      );
      const pastedTwenty = [
        ...eighteenVendors.map((v) => v.email),
        'missing1@domain.com',
        'missing2@domain.com',
      ].join('\n');

      mockFetchAllVendors
        .mockResolvedValueOnce({
          success: true,
          candidates: [candidate({ id: 'v-page-1', name: 'Page One', email: 'p1@domain.com' })],
          pagination: { page: 1, pageSize: 50, total: 100, totalPages: 2 },
        })
        .mockResolvedValueOnce({
          success: true,
          candidates: eighteenVendors,
          pagination: { page: 1, pageSize: 100, total: 18, totalPages: 1 },
        })
        .mockResolvedValueOnce({
          success: false,
          reason: 'SERVER',
          error: 'Invalid vendor directory query parameters.',
        });

      render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
      await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('invite-tab-all'));
      await waitFor(() => expect(screen.getByText('Page One')).toBeInTheDocument());

      const searchInput = screen.getByTestId('invite-vendors-search');
      fireEvent.paste(searchInput, {
        clipboardData: {
          getData: () => pastedTwenty,
        },
      });

      await waitFor(() => {
        expect(screen.getByTestId('invite-paste-summary')).toHaveTextContent(
          formatString(S.pasteSummary, { matched: 18, notFound: 2 })
        );
      });

      // Subsequent paste that hits an API error clears pasteSummary and displays error cleanly
      fireEvent.paste(searchInput, {
        clipboardData: {
          getData: () => 'fail1@domain.com\nfail2@domain.com',
        },
      });

      await waitFor(() => {
        expect(screen.getByText('Invalid vendor directory query parameters.')).toBeInTheDocument();
        expect(screen.queryByTestId('invite-paste-summary')).not.toBeInTheDocument();
      });
    });

    test('All Vendors tab: resolves pasted tokens immediately when results for that search are already loaded and handles >20 limit', async () => {
      const twentyTwoVendors = Array.from({ length: 22 }, (_, i) =>
        candidate({
          id: `v-cap-${i + 1}`,
          name: `Cap Supplier ${i + 1}`,
          email: `cap${i + 1}@domain.com`,
        })
      );
      const pastedEmails = twentyTwoVendors.map((v) => v.email).join(', ');

      mockFetchAllVendors
        .mockResolvedValueOnce({
          success: true,
          candidates: twentyTwoVendors,
          pagination: { page: 1, pageSize: 50, total: 22, totalPages: 1 },
        })
        .mockResolvedValueOnce({
          success: true,
          candidates: twentyTwoVendors,
          pagination: { page: 1, pageSize: 110, total: 22, totalPages: 1 },
        });

      render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
      await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('invite-tab-all'));
      await waitFor(() => expect(screen.getByText('Cap Supplier 1')).toBeInTheDocument());

      const searchInput = screen.getByTestId('invite-vendors-search');
      fireEvent.paste(searchInput, { clipboardData: { getData: () => pastedEmails } });

      await waitFor(() => {
        expect(screen.getByTestId('selected-vendor-count')).toHaveTextContent('20/20');
      });
      expect(mockShowToast).toHaveBeenCalledWith(
        'Limit Reached',
        formatString(S.maxSelectionWarning, { max: MAX_INVITE_VENDORS }),
        'warning'
      );

      // Pasting exact same search again resolves synchronously from already-loaded results
      fireEvent.paste(searchInput, { clipboardData: { getData: () => pastedEmails } });
      await waitFor(() => {
        expect(screen.getByTestId('invite-paste-summary')).toHaveTextContent(
          formatString(S.pasteSummaryAllMatched, { matched: 22 })
        );
      });
    });

    test('handles Excel paste where all entries match', async () => {
      const candidatesList = [
        candidate({ id: 'v-p1', name: 'P1 Vendor', email: 'p1@test.com' }),
        candidate({ id: 'v-p2', name: 'P2 Vendor', email: 'p2@test.com' }),
      ];
      mockFetchCandidates.mockResolvedValue({ success: true, candidates: candidatesList });

      render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
      await waitFor(() => expect(screen.getByText('P1 Vendor')).toBeInTheDocument());

      const searchInput = screen.getByTestId('invite-vendors-search');
      fireEvent.paste(searchInput, {
        clipboardData: {
          getData: () => 'p1@test.com\tp2@test.com',
        },
      });

      await waitFor(() => {
        expect(screen.getByTestId('invite-paste-summary')).toHaveTextContent(
          formatString(S.pasteSummaryAllMatched, { matched: 2 })
        );
      });
    });

    test('shows success message with provisioned account count and handles provisioning error warnings', async () => {
      mockFetchCandidates.mockResolvedValue({
        success: true,
        candidates: [candidate({ id: 'v-unregistered', name: 'Unregistered Vendor', email: 'unregistered@test.com' })],
      });
      mockInvite.mockResolvedValue({
        success: true,
        rfq: RFQ,
        invitedCount: 1,
        provisionedCount: 1,
        provisioningErrors: [{ id: 'v-unregistered', email: 'unregistered@test.com', error: 'SMTP timeout' }],
      });

      render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
      await waitFor(() => expect(screen.getByText('Unregistered Vendor')).toBeInTheDocument());

      fireEvent.click(screen.getByRole('checkbox'));
      fireEvent.click(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 1 }) }));

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith(
          S.successTitle,
          formatString(S.successWithAccountsMessage, {
            count: 1,
            rfqNumber: RFQ.rfqNumber,
            provisioned: 1,
          }),
          'success'
        );
        expect(mockShowToast).toHaveBeenCalledWith(
          S.onboardingDeliveryWarningTitle,
          formatString(S.onboardingDeliveryWarning, { count: 1 }),
          'warning'
        );
      });
    });

    test('shows inactive exclusion title and backend reason instead of Category Mismatch Excluded', async () => {
      const inactiveReason = 'This vendor is marked inactive and cannot be invited to future RFQs.';
      mockFetchCandidates.mockResolvedValue({
        success: true,
        candidates: [candidate({ id: 'v-inactive', name: 'Inactive Supplier', email: 'inactive@test.com' })],
      });
      mockInvite.mockResolvedValue({
        success: true,
        rfq: RFQ,
        invitedCount: 0,
        excludedCount: 1,
        excludedVendors: [{ id: 'v-inactive', name: 'Inactive Supplier', reason: inactiveReason }],
      });

      render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
      await waitFor(() => expect(screen.getByText('Inactive Supplier')).toBeInTheDocument());

      fireEvent.click(screen.getByRole('checkbox'));
      fireEvent.click(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 1 }) }));

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith(S.excludedInactiveTitle, inactiveReason, 'warning');
      });
      expect(mockShowToast).not.toHaveBeenCalledWith('Category Mismatch Excluded', expect.any(String), expect.any(String));
    });

    test('shows generic Some Vendors Excluded title for non-inactive or reasonless exclusions', async () => {
      mockFetchCandidates.mockResolvedValue({
        success: true,
        candidates: [candidate({ id: 'v-gen-1' }), candidate({ id: 'v-gen-2' })],
      });
      mockInvite.mockResolvedValue({
        success: true,
        rfq: RFQ,
        invitedCount: 0,
        excludedCount: 2,
        excludedVendors: [{ id: 'v-gen-1', name: 'Vendor 1', reason: 'Restricted entry.' }],
      });

      render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
      await waitFor(() => expect(screen.getByText('Vendor v-gen-1')).toBeInTheDocument());

      fireEvent.click(screen.getByRole('button', { name: S.selectAll }));
      fireEvent.click(screen.getByRole('button', { name: formatString(S.inviteAction, { count: 2 }) }));

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith(S.excludedTitle, 'Restricted entry.', 'warning');
      });
    });

    test('defaults Division to a valid option on uncategorized RFQ in Add New Vendor and warns when credentials fail', async () => {
      const placeholderRfq: RFQItem = {
        ...RFQ,
        id: 'rfq-placeholder-cat',
        category: 'Uncategorized',
        sourcingMode: 'mode_2',
        extractedEntities: [],
      };
      mockFetchAllVendors.mockResolvedValue({
        success: true,
        candidates: [candidate({ id: 'v-m2', name: 'Existing Mode 2', majorCategory: 'Fasteners' })],
        pagination: { page: 1, pageSize: 50, total: 1, totalPages: 1 },
      });

      render(<InviteVendorsModal isOpen={true} rfq={placeholderRfq} onClose={mockOnClose} onInvited={mockOnInvited} />);
      await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('add-new-vendor-button'));
      const modal = screen.getByTestId('add-vendor-modal');
      const form = modal.querySelector('form')!;
      const categorySelect = modal.querySelector('select')!;
      expect(categorySelect.value).not.toBe('Uncategorized');
      expect(categorySelect.value).not.toBe('');

      fireEvent.change(screen.getByPlaceholderText(S.companyNamePlaceholder), {
        target: { value: 'Cross Mode Supplier' },
      });
      fireEvent.change(screen.getByPlaceholderText(S.contactPersonPlaceholder), {
        target: { value: 'Rohan Mehta' },
      });
      fireEvent.change(screen.getByPlaceholderText(S.contactNumberPlaceholder), {
        target: { value: '+91 98765 11111' },
      });
      fireEvent.change(screen.getByPlaceholderText(S.emailPlaceholder), {
        target: { value: 'rohan@crossmode.test' },
      });

      global.fetch = jest.fn().mockResolvedValueOnce({
        status: 201,
        ok: true,
        json: async () => ({
          success: true,
          onboardingStatus: 'failed',
          warning: 'SMTP timeout during onboarding dispatch.',
          data: {
            id: 'v-cred-fail',
            name: 'Cross Mode Supplier',
            email: 'rohan@crossmode.test',
            phone: '+91 98765 11111',
            contactPerson: 'Rohan Mehta',
            majorCategory: categorySelect.value,
            minorCategories: [],
          },
        }),
      } as any);

      await act(async () => {
        fireEvent.submit(form);
      });

      await waitFor(() => {
        expect(mockShowToast).toHaveBeenCalledWith(
          UI_STRINGS.vendorOnboarding.credentialsFailedTitle,
          'SMTP timeout during onboarding dispatch.',
          'warning'
        );
      });
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/vendors',
        expect.objectContaining({
          body: expect.not.stringContaining('"majorCategory":"Uncategorized"'),
        })
      );
    });

    test('supports Division multi-select, 3-character Category search popup, Escape, and outside-click dismissal', async () => {
      (useApp as jest.Mock).mockReturnValue({
        showToast: mockShowToast,
        categoryTaxonomy: [
          { majorCategory: 'IT', minorCategories: ['Computer', 'Networking Equipment'] },
          { majorCategory: 'Engineering Spares - Mechanical', minorCategories: ['Compressors & Accessories', 'Bearings'] },
        ],
      });

      const itRfq: RFQItem = { ...RFQ, id: 'rfq-it-1', category: 'IT', sourcingMode: 'mode_2', extractedEntities: [] };
      render(<InviteVendorsModal isOpen={true} rfq={itRfq} onClose={mockOnClose} onInvited={mockOnInvited} />);

      fireEvent.click(screen.getByTestId('add-new-vendor-button'));
      const modal = screen.getByTestId('add-vendor-modal');

      // Remove pre-selected Division -> Category input is disabled and shows prompt
      fireEvent.click(within(modal).getByRole('button', { name: 'Remove IT' }));
      const categoryInput = within(modal).getByLabelText(UI_STRINGS.vendorCategorySelect.categoryLabel) as HTMLInputElement;
      expect(categoryInput).toBeDisabled();
      expect(within(modal).getByText(UI_STRINGS.vendorSelector.selectDivisionFirstHint)).toBeInTheDocument();

      // Re-select IT division -> Category search enabled and filtered to IT
      const divisionSelect = within(modal).getByRole('combobox', { name: UI_STRINGS.vendorCategorySelect.divisionLabel });
      fireEvent.change(divisionSelect, { target: { value: 'IT' } });
      expect(categoryInput).not.toBeDisabled();

      fireEvent.change(categoryInput, { target: { value: 'com' } });
      expect(within(modal).getByRole('option', { name: /Computer/i })).toBeInTheDocument();
      expect(within(modal).queryByRole('option', { name: /Compressors/i })).not.toBeInTheDocument();

      // Add second division Engineering Spares - Mechanical -> popup updates across both selected divisions
      fireEvent.change(divisionSelect, { target: { value: 'Engineering Spares - Mechanical' } });
      fireEvent.focus(categoryInput);
      expect(within(modal).getByRole('option', { name: /Compressors & Accessories/i })).toBeInTheDocument();

      // Escape closes popup cleanly; outside click closes popup cleanly
      fireEvent.keyDown(categoryInput, { key: 'Escape' });
      expect(within(modal).queryByRole('listbox')).not.toBeInTheDocument();
      fireEvent.focus(categoryInput);
      expect(within(modal).getByRole('listbox')).toBeInTheDocument();
      fireEvent.mouseDown(document.body);
      expect(within(modal).queryByRole('listbox')).not.toBeInTheDocument();

      // Empty Add Tag, placeholder Add Tag guard, tag add, and tag remove
      fireEvent.change(categoryInput, { target: { value: '   ' } });
      fireEvent.click(within(modal).getByRole('button', { name: UI_STRINGS.vendorSelector.addTagButton }));
      fireEvent.change(categoryInput, { target: { value: 'Uncategorized' } });
      fireEvent.click(within(modal).getByRole('button', { name: UI_STRINGS.vendorSelector.addTagButton }));
      expect(within(modal).getByText(UI_STRINGS.addVendorModal.invalidDivisionError)).toBeInTheDocument();

      fireEvent.change(categoryInput, { target: { value: 'com' } });
      fireEvent.click(within(modal).getByRole('option', { name: /Computer/i }));
      expect(within(modal).getByRole('button', { name: 'Remove Computer' })).toBeInTheDocument();

      fireEvent.change(categoryInput, { target: { value: 'com' } });
      fireEvent.click(within(modal).getByRole('option', { name: /Compressors & Accessories/i }));
      fireEvent.click(within(modal).getByRole('button', { name: 'Remove Computer' }));
      expect(within(modal).queryByRole('button', { name: 'Remove Computer' })).not.toBeInTheDocument();
      expect(within(modal).getByRole('button', { name: 'Remove Compressors & Accessories' })).toBeInTheDocument();
    });

    test('validates 10-digit Indian mobile and dummy pincode before Create & Select Vendor submit', () => {
      render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
      fireEvent.click(screen.getByTestId('add-new-vendor-button'));
      const modal = screen.getByTestId('add-vendor-modal');
      const form = modal.querySelector('form') as HTMLFormElement;

      fireEvent.change(within(modal).getByPlaceholderText(S.companyNamePlaceholder), { target: { value: 'Tech Mech Pvt Ltd' } });
      fireEvent.change(within(modal).getByPlaceholderText(S.contactPersonPlaceholder), { target: { value: 'Kavita Rao' } });
      fireEvent.change(within(modal).getByPlaceholderText(S.emailPlaceholder), { target: { value: 'kavita@techmech.test' } });
      fireEvent.change(within(modal).getByPlaceholderText(S.contactNumberPlaceholder), { target: { value: '12345' } });
      expect(within(modal).getByText(UI_STRINGS.vendorFormValidation.invalidPhoneError)).toBeInTheDocument();
      fireEvent.submit(form);
      expect(within(modal).getAllByText(UI_STRINGS.vendorFormValidation.invalidPhoneError).length).toBeGreaterThan(0);

      fireEvent.change(within(modal).getByPlaceholderText(S.contactNumberPlaceholder), { target: { value: '+91 98765 43210' } });
      fireEvent.change(within(modal).getByLabelText(/Pincode/i), { target: { value: '111111' } });
      fireEvent.submit(form);
      expect(within(modal).getAllByText(UI_STRINGS.pincodeVerification.invalidDummyPincode).length).toBeGreaterThan(0);

      fireEvent.change(within(modal).getByLabelText(/Pincode/i), { target: { value: '' } });
      fireEvent.change(within(modal).getByLabelText(UI_STRINGS.vendorCategorySelect.categoryLabel), { target: { value: 'Uncategorized' } });
      fireEvent.submit(form);
      expect(within(modal).getByText(UI_STRINGS.addVendorModal.invalidDivisionError)).toBeInTheDocument();
    });

    test('auto-fills State and City on valid 6-digit Pincode, preserves editability, and submits complete payload', async () => {
      const mockValidatePin = validationSchemas.validatePincode as jest.Mock;
      mockValidatePin.mockResolvedValueOnce({
        isValid: true,
        postOffices: [{ Name: 'Marathahalli', Pincode: '560037', District: 'Bangalore', State: 'Karnataka' }],
      });

      (useApp as jest.Mock).mockReturnValue({
        showToast: mockShowToast,
        categoryTaxonomy: [
          { majorCategory: 'IT', minorCategories: ['Computer'] },
          { majorCategory: 'Engineering Spares - Mechanical', minorCategories: ['Compressors & Accessories'] },
        ],
      });

      const itRfq: RFQItem = { ...RFQ, id: 'rfq-it-2', category: 'IT', sourcingMode: 'mode_2', extractedEntities: [] };
      render(<InviteVendorsModal isOpen={true} rfq={itRfq} onClose={mockOnClose} onInvited={mockOnInvited} />);

      fireEvent.click(screen.getByTestId('add-new-vendor-button'));
      const modal = screen.getByTestId('add-vendor-modal');

      const divisionSelect = within(modal).getByRole('combobox', { name: UI_STRINGS.vendorCategorySelect.divisionLabel });
      fireEvent.change(divisionSelect, { target: { value: 'Engineering Spares - Mechanical' } });
      const categoryInput = within(modal).getByLabelText(UI_STRINGS.vendorCategorySelect.categoryLabel);
      fireEvent.change(categoryInput, { target: { value: 'com' } });
      fireEvent.click(within(modal).getByRole('option', { name: /Compressors & Accessories/i }));

      fireEvent.change(within(modal).getByLabelText(/Pincode/i), { target: { value: '560037' } });
      await waitFor(() => expect(mockValidatePin).toHaveBeenCalledWith('560037'));
      await waitFor(() => expect(within(modal).getByText(UI_STRINGS.pincodeVerification.validBadge)).toBeInTheDocument());
      expect(within(modal).getByPlaceholderText(S.statePlaceholder)).toHaveValue('Karnataka');
      expect(within(modal).getByPlaceholderText(S.cityPlaceholder)).toHaveValue('Bangalore');

      fireEvent.change(within(modal).getByPlaceholderText(S.cityPlaceholder), { target: { value: 'Bengaluru' } });
      fireEvent.change(within(modal).getByPlaceholderText(S.companyNamePlaceholder), { target: { value: 'Tech Mech Pvt Ltd' } });
      fireEvent.change(within(modal).getByPlaceholderText(S.contactPersonPlaceholder), { target: { value: 'Kavita Rao' } });
      fireEvent.change(within(modal).getByPlaceholderText(S.emailPlaceholder), { target: { value: 'kavita@techmech.test' } });
      fireEvent.change(within(modal).getByPlaceholderText(S.contactNumberPlaceholder), { target: { value: '+91 98765 43210' } });

      global.fetch = jest.fn().mockResolvedValueOnce({
        status: 201,
        ok: true,
        json: async () => ({
          success: true,
          vendor: {
            id: 'v-cm-new-1',
            name: 'Tech Mech Pvt Ltd',
            email: 'kavita@techmech.test',
            phone: '9876543210',
            contactPerson: 'Kavita Rao',
            majorCategory: 'IT',
            minorCategories: ['Compressors & Accessories'],
            city: 'Bengaluru',
            state: 'Karnataka',
            pincode: '560037',
          },
        }),
      } as unknown as Response);

      await act(async () => {
        fireEvent.submit(modal.querySelector('form') as HTMLFormElement);
      });

      await waitFor(() => expect(screen.queryByTestId('add-vendor-modal')).not.toBeInTheDocument());
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/vendors',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            name: 'Tech Mech Pvt Ltd',
            contactPerson: 'Kavita Rao',
            email: 'kavita@techmech.test',
            phone: '9876543210',
            majorCategory: 'IT',
            majorCategories: ['IT', 'Engineering Spares - Mechanical'],
            minorCategories: ['Compressors & Accessories'],
            city: 'Bengaluru',
            state: 'Karnataka',
            pincode: '560037',
          }),
        })
      );
    });

    test('does not close Add New Vendor modal on outside backdrop clicks, preserves form data, and closes only via X/Cancel while parent modal still closes on backdrop click', async () => {
      render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
      await waitFor(() => expect(screen.getByText(S.noCandidates)).toBeInTheDocument());

      // Open Add New Vendor modal
      fireEvent.click(screen.getByTestId('add-new-vendor-button'));
      const addVendorBackdrop = screen.getByTestId('add-vendor-modal');

      // Populate form fields
      const companyInput = within(addVendorBackdrop).getByPlaceholderText(S.companyNamePlaceholder) as HTMLInputElement;
      const contactInput = within(addVendorBackdrop).getByPlaceholderText(S.contactPersonPlaceholder) as HTMLInputElement;
      const phoneInput = within(addVendorBackdrop).getByPlaceholderText(S.contactNumberPlaceholder) as HTMLInputElement;
      const emailInput = within(addVendorBackdrop).getByPlaceholderText(S.emailPlaceholder) as HTMLInputElement;

      fireEvent.change(companyInput, { target: { value: 'Preserved Vendor Co' } });
      fireEvent.change(contactInput, { target: { value: 'Rohan Mehta' } });
      fireEvent.change(phoneInput, { target: { value: '+91 98765 11111' } });
      fireEvent.change(emailInput, { target: { value: 'rohan@preserved.test' } });

      // Click outside on the Add New Vendor dark backdrop multiple times
      fireEvent.mouseDown(addVendorBackdrop);
      fireEvent.click(addVendorBackdrop);
      fireEvent.click(addVendorBackdrop);

      // Modal stays open and all entered data is preserved; parent modal also stays open
      expect(screen.getByTestId('add-vendor-modal')).toBeInTheDocument();
      expect(mockOnClose).not.toHaveBeenCalled();
      expect(companyInput.value).toBe('Preserved Vendor Co');
      expect(contactInput.value).toBe('Rohan Mehta');
      expect(phoneInput.value).toBe('9876511111');
      expect(emailInput.value).toBe('rohan@preserved.test');

      // Explicit close via top-right X button closes Add New Vendor cleanly without closing parent InviteVendorsModal
      fireEvent.click(within(addVendorBackdrop).getByRole('button', { name: S.closeAria }));
      expect(screen.queryByTestId('add-vendor-modal')).not.toBeInTheDocument();
      expect(mockOnClose).not.toHaveBeenCalled();

      // Parent InviteVendorsModal still closes on outside backdrop click
      fireEvent.click(screen.getByTestId('invite-vendors-modal'));
      expect(mockOnClose).toHaveBeenCalledTimes(1);
    });

    test('caps Contact Number at 10 digits on type/paste, strips hyphens/non-digits, and trims Email/text fields on paste and blur', () => {
      render(<InviteVendorsModal isOpen={true} rfq={RFQ} onClose={mockOnClose} onInvited={mockOnInvited} />);
      fireEvent.click(screen.getByTestId('add-new-vendor-button'));
      const modal = screen.getByTestId('add-vendor-modal');

      const companyInput = within(modal).getByPlaceholderText(S.companyNamePlaceholder) as HTMLInputElement;
      const contactInput = within(modal).getByPlaceholderText(S.contactPersonPlaceholder) as HTMLInputElement;
      const phoneInput = within(modal).getByPlaceholderText(S.contactNumberPlaceholder) as HTMLInputElement;
      const emailInput = within(modal).getByPlaceholderText(S.emailPlaceholder) as HTMLInputElement;

      // Typing/pasting >10 digits with hyphens caps at 10 digits and flags invalid leading digit
      fireEvent.change(phoneInput, { target: { value: '47658697089-80986767899878' } });
      expect(phoneInput.value).toBe('4765869708');
      expect(within(modal).getByText(UI_STRINGS.vendorFormValidation.invalidPhoneError)).toBeInTheDocument();

      // Pasting mobile with leading/trailing spaces preserves all 10 digits
      fireEvent.change(phoneInput, { target: { value: '' } });
      fireEvent.paste(phoneInput, {
        clipboardData: { getData: () => '  9381877098  ' },
      });
      expect(phoneInput.value).toBe('9381877098');
      expect(within(modal).queryByText(UI_STRINGS.vendorFormValidation.invalidPhoneError)).not.toBeInTheDocument();

      // Non-digits only are blocked
      fireEvent.change(phoneInput, { target: { value: 'abc' } });
      expect(phoneInput.value).toBe('');

      // Trims Email, Company Name, and Contact Person on paste and blur
      fireEvent.paste(emailInput, { clipboardData: { getData: () => '  vendor@example.com  ' } });
      expect(emailInput.value).toBe('vendor@example.com');
      fireEvent.change(emailInput, { target: { value: '  spaced@example.com  ' } });
      fireEvent.blur(emailInput);
      expect(emailInput.value).toBe('spaced@example.com');

      fireEvent.paste(companyInput, { clipboardData: { getData: () => '  Acme Co  ' } });
      expect(companyInput.value).toBe('Acme Co');
      fireEvent.change(companyInput, { target: { value: '  Acme Two  ' } });
      fireEvent.blur(companyInput);
      expect(companyInput.value).toBe('Acme Two');

      fireEvent.paste(contactInput, { clipboardData: { getData: () => '  Arun Kumar  ' } });
      expect(contactInput.value).toBe('Arun Kumar');

      const stateInput = within(modal).getByPlaceholderText(S.statePlaceholder) as HTMLInputElement;
      const cityInput = within(modal).getByPlaceholderText(S.cityPlaceholder) as HTMLInputElement;
      fireEvent.change(stateInput, { target: { value: '  Karnataka  ' } });
      fireEvent.blur(stateInput);
      expect(stateInput.value).toBe('Karnataka');
      fireEvent.change(cityInput, { target: { value: '  Bengaluru  ' } });
      fireEvent.blur(cityInput);
      expect(cityInput.value).toBe('Bengaluru');
    });
  });
});
