import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import BuyerRFQDetailsPage from '@/app/buyer/rfq-details/page';
import { fetchRFQById } from '@/lib/rfqClient';
import { useApp } from '@/lib/store';
import { UI_STRINGS } from '@/lib/uiStrings';

const mockPush = jest.fn();
let mockRfqParam: string | null = 'RFQ-2026-001';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => ({
    get: (key: string) => (key === 'rfq' ? mockRfqParam : null),
  }),
}));

jest.mock('@/lib/rfqClient', () => ({
  fetchRFQById: jest.fn(),
}));

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

jest.mock('@/app/buyer/rfq-details', () => {
  return function MockRFQDetails({ rfq, onBack, onUpdate }: { rfq: any; onBack: () => void; onUpdate: (r: any) => void }) {
    return (
      <div>
        <div data-testid="loaded-rfq-number">{rfq.rfqNumber}</div>
        <button type="button" onClick={onBack}>
          Mock Back
        </button>
        <button type="button" onClick={() => onUpdate({ ...rfq, rfqNumber: 'RFQ-UPDATED' })}>
          Mock Update
        </button>
      </div>
    );
  };
});

const DETAILS = UI_STRINGS.rfqDetails;

describe('BuyerRFQDetailsPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRfqParam = 'RFQ-2026-001';
    (useApp as jest.Mock).mockReturnValue({ rfqs: [] });
  });

  it('navigates back to /buyer/rfq-summary when Back is clicked from loaded RFQDetails', async () => {
    (fetchRFQById as jest.Mock).mockResolvedValueOnce({
      success: true,
      rfq: { id: 'rfq-1', rfqNumber: 'RFQ-2026-001', title: 'Test RFQ' },
    });

    render(<BuyerRFQDetailsPage />);

    expect(await screen.findByTestId('loaded-rfq-number')).toHaveTextContent('RFQ-2026-001');
    fireEvent.click(screen.getByRole('button', { name: 'Mock Back' }));
    expect(mockPush).toHaveBeenCalledWith('/buyer/rfq-summary');

    fireEvent.click(screen.getByRole('button', { name: 'Mock Update' }));
    expect(screen.getByTestId('loaded-rfq-number')).toHaveTextContent('RFQ-UPDATED');
  });

  it('navigates to /buyer/rfq-summary when rfq param is missing', () => {
    mockRfqParam = null;
    render(<BuyerRFQDetailsPage />);

    expect(screen.getByText(DETAILS.missingReferenceTitle)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: DETAILS.backAction }));
    expect(mockPush).toHaveBeenCalledWith('/buyer/rfq-summary');
  });

  it('handles retryable error and navigates to /buyer/rfq-summary on Back', async () => {
    (fetchRFQById as jest.Mock)
      .mockResolvedValueOnce({ success: false, error: 'Network error', reason: 'NETWORK_ERROR' })
      .mockResolvedValueOnce({ success: true, rfq: { id: 'rfq-1', rfqNumber: 'RFQ-2026-001' } });

    render(<BuyerRFQDetailsPage />);

    expect(await screen.findByText(DETAILS.loadFailedTitle)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: DETAILS.backAction }));
    expect(mockPush).toHaveBeenCalledWith('/buyer/rfq-summary');

    fireEvent.click(screen.getByRole('button', { name: DETAILS.retryAction }));
    await waitFor(() => expect(screen.getByTestId('loaded-rfq-number')).toHaveTextContent('RFQ-2026-001'));
  });

  it('uses cachedRfq when present in store and hides retry on NOT_FOUND', async () => {
    (useApp as jest.Mock).mockReturnValue({
      rfqs: [{ id: 'RFQ-2026-001', rfqNumber: 'RFQ-CACHED-1' }],
    });
    (fetchRFQById as jest.Mock).mockResolvedValueOnce({
      success: true,
      rfq: { id: 'RFQ-2026-001', rfqNumber: 'RFQ-CACHED-1' },
    });

    const { unmount } = render(<BuyerRFQDetailsPage />);
    expect(screen.getByTestId('loaded-rfq-number')).toHaveTextContent('RFQ-CACHED-1');
    await waitFor(() => expect(fetchRFQById).toHaveBeenCalledWith('RFQ-2026-001'));
    unmount();

    (useApp as jest.Mock).mockReturnValue({ rfqs: null });
    (fetchRFQById as jest.Mock).mockResolvedValueOnce({
      success: false,
      error: 'RFQ not found',
      reason: 'NOT_FOUND',
    });
    render(<BuyerRFQDetailsPage />);
    expect(await screen.findByText(DETAILS.notFoundTitle)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: DETAILS.retryAction })).not.toBeInTheDocument();
  });
});
