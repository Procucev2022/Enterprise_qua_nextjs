import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import NotificationBell, { relativeTime } from '@/app/components/NotificationBell';
import * as storeModule from '@/lib/store';
import * as client from '@/lib/notificationClient';
import type { AppNotification } from '@/lib/types';

jest.mock('@/lib/store');
jest.mock('@/lib/notificationClient');

const push = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

const mockFetch = client.fetchNotifications as jest.Mock;
const mockMarkRead = client.markNotificationRead as jest.Mock;
const mockMarkAll = client.markAllNotificationsRead as jest.Mock;

function ntf(overrides: Partial<AppNotification> & { id: string }): AppNotification {
  return {
    recipientType: 'vendor',
    recipientId: 'v-1',
    kind: 'rfq_category_match',
    rfqId: 'rfq-1',
    rfqNumber: 'RFQ-2026-00500',
    title: 'New RFQ in Cables',
    message: 'Alpha Buyer raised RFQ-2026-00500.',
    read: false,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function mockStore(overrides: Record<string, unknown> = {}) {
  (storeModule.useApp as jest.Mock).mockReturnValue({
    currentRole: 'vendor',
    isLoggedIn: true,
    aiFeed: [],
    ...overrides,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStore();
  mockFetch.mockResolvedValue({ success: true, notifications: [], unreadCount: 0 });
  mockMarkRead.mockResolvedValue(true);
  mockMarkAll.mockResolvedValue(true);
});

describe('NotificationBell — recipient inbox', () => {
  it('fetches on mount and shows the unread badge count', async () => {
    mockFetch.mockResolvedValue({
      success: true,
      notifications: [ntf({ id: 'n1' }), ntf({ id: 'n2', read: true })],
      unreadCount: 1,
    });

    render(<NotificationBell />);

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(await screen.findByText('1')).toBeInTheDocument();
  });

  it('caps the badge at 9+', async () => {
    mockFetch.mockResolvedValue({ success: true, notifications: [], unreadCount: 25 });
    render(<NotificationBell />);
    expect(await screen.findByText('9+')).toBeInTheDocument();
  });

  it('opens the dropdown and lists notifications, newest state reflected', async () => {
    mockFetch.mockResolvedValue({
      success: true,
      notifications: [ntf({ id: 'n1', title: 'Pump RFQ' })],
      unreadCount: 1,
    });
    render(<NotificationBell />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());

    fireEvent.click(await screen.findByRole('button', { name: /unread notification/i }));

    expect(await screen.findByText('Pump RFQ')).toBeInTheDocument();
    // Opening re-fetches.
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
  });

  it('shows the empty state when there are no notifications', async () => {
    render(<NotificationBell />);
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText('You have no notifications yet.')).toBeInTheDocument();
  });

  it('marks one notification read and navigates on click (vendor → opportunity feed)', async () => {
    mockFetch.mockResolvedValue({ success: true, notifications: [ntf({ id: 'n1' })], unreadCount: 1 });
    render(<NotificationBell />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());

    fireEvent.click(await screen.findByRole('button', { name: /unread notification/i }));
    fireEvent.click(await screen.findByText('New RFQ in Cables'));

    await waitFor(() => expect(mockMarkRead).toHaveBeenCalledWith('n1'));
    expect(push).toHaveBeenCalledWith('/vendor/opportunity-feed');
  });

  it('navigates a buyer quote notification to the RFQ detail page', async () => {
    mockStore({ currentRole: 'buyer', isLoggedIn: true, aiFeed: [] });
    mockFetch.mockResolvedValue({
      success: true,
      notifications: [
        ntf({ id: 'n1', kind: 'quote_received', recipientType: 'buyer', title: 'New quote on RFQ-2026-00500', read: true }),
      ],
      unreadCount: 0,
    });
    render(<NotificationBell />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    fireEvent.click(await screen.findByText('New quote on RFQ-2026-00500'));

    expect(push).toHaveBeenCalledWith('/buyer/rfq-details?rfq=RFQ-2026-00500');
    // Already read → no mark-read call.
    expect(mockMarkRead).not.toHaveBeenCalled();
  });

  it('marks all read from the dropdown header', async () => {
    mockFetch.mockResolvedValue({
      success: true,
      notifications: [ntf({ id: 'n1' }), ntf({ id: 'n2' })],
      unreadCount: 2,
    });
    render(<NotificationBell />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());

    fireEvent.click(await screen.findByRole('button', { name: /unread notification/i }));
    fireEvent.click(await screen.findByText('Mark all read'));

    await waitFor(() => expect(mockMarkAll).toHaveBeenCalled());
    // Badge clears optimistically.
    await waitFor(() => expect(screen.queryByText('2')).not.toBeInTheDocument());
  });

  it('stays open when a click lands inside the dropdown', async () => {
    render(<NotificationBell />);
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    const heading = await screen.findByText('Notifications');

    fireEvent.mouseDown(heading);

    expect(screen.getByText('You have no notifications yet.')).toBeInTheDocument();
  });

  it('navigates without a mark-read call for an already-read notification', async () => {
    mockFetch.mockResolvedValue({
      success: true,
      notifications: [ntf({ id: 'n1', read: true, title: 'Already read RFQ' })],
      unreadCount: 0,
    });
    render(<NotificationBell />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    fireEvent.click(await screen.findByText('Already read RFQ'));

    expect(mockMarkRead).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith('/vendor/opportunity-feed');
  });

  it('closes on an outside click', async () => {
    render(
      <div>
        <NotificationBell />
        <button type="button">outside</button>
      </div>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText('You have no notifications yet.')).toBeInTheDocument();

    fireEvent.mouseDown(screen.getByText('outside'));
    await waitFor(() =>
      expect(screen.queryByText('You have no notifications yet.')).not.toBeInTheDocument()
    );
  });

  it('polls on an interval while mounted', async () => {
    jest.useFakeTimers();
    try {
      render(<NotificationBell />);
      await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
      act(() => {
        jest.advanceTimersByTime(46_000);
      });
      await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    } finally {
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
    }
  });

  it('stops polling in a hidden tab and refreshes once when the tab is shown again', async () => {
    const setVisibility = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    jest.useFakeTimers();
    try {
      render(<NotificationBell />);
      await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));

      act(() => {
        setVisibility('hidden');
        jest.advanceTimersByTime(5 * 46_000);
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      act(() => {
        setVisibility('visible');
      });
      await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      jest.runOnlyPendingTimers();
      jest.useRealTimers();
    }
  });

  it('keeps its last state when a refresh fails', async () => {
    mockFetch
      .mockResolvedValueOnce({ success: true, notifications: [ntf({ id: 'n1' })], unreadCount: 1 })
      .mockResolvedValueOnce({ success: false, notifications: [], unreadCount: 0, error: 'boom' });
    render(<NotificationBell />);
    await waitFor(() => expect(screen.getByText('1')).toBeInTheDocument());

    fireEvent.click(await screen.findByRole('button', { name: /unread notification/i })); // triggers a 2nd fetch that fails
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    // Badge still shows the last good value.
    expect(screen.getByText('1')).toBeInTheDocument();
  });
});

describe('relativeTime', () => {
  it('renders NaN for an unparseable date', () => {
    expect(relativeTime('not-a-date')).toBe('');
  });
  it('renders just now under a minute', () => {
    expect(relativeTime(new Date(Date.now() - 5_000).toISOString())).toBe('just now');
  });
  it('renders minutes', () => {
    expect(relativeTime(new Date(Date.now() - 5 * 60_000).toISOString())).toBe('5m ago');
  });
  it('renders hours', () => {
    expect(relativeTime(new Date(Date.now() - 3 * 3_600_000).toISOString())).toBe('3h ago');
  });
  it('renders days', () => {
    expect(relativeTime(new Date(Date.now() - 2 * 86_400_000).toISOString())).toBe('2d ago');
  });
});

describe('NotificationBell — routing edge cases', () => {
  it('closes without navigating when a notification has no usable target', async () => {
    mockStore({ currentRole: 'buyer', isLoggedIn: true, aiFeed: [] });
    mockFetch.mockResolvedValue({
      success: true,
      notifications: [ntf({ id: 'n1', kind: 'quote_received', recipientType: 'buyer', rfqNumber: null, title: 'Orphan quote' })],
      unreadCount: 1,
    });
    render(<NotificationBell />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());

    fireEvent.click(await screen.findByRole('button', { name: /unread notification/i }));
    fireEvent.click(await screen.findByText('Orphan quote'));

    await waitFor(() => expect(mockMarkRead).toHaveBeenCalledWith('n1'));
    expect(push).not.toHaveBeenCalled();
  });
});

describe('NotificationBell — non-inbox roles', () => {
  it('shows the AI chaser feed for a category manager and never calls the notifications API', async () => {
    mockStore({
      currentRole: 'category_manager',
      isLoggedIn: true,
      aiFeed: [
        { id: 'a1', title: 'WhatsApp Chaser', message: 'Sent', timestamp: '10:00', type: 'whatsapp' },
        { id: 'a2', title: 'Call Chaser', message: 'Connected', timestamp: '10:01', type: 'call' },
        { id: 'a3', title: 'SMS Chaser', message: 'Delivered', timestamp: '10:02', type: 'sms' },
        { id: 'a4', title: 'System Event', message: 'Scored', timestamp: '10:03', type: 'scoring' },
      ],
    });
    render(<NotificationBell />);

    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(screen.getByText('Vendor Follow Up Status')).toBeInTheDocument();
    expect(screen.getByText('WhatsApp Chaser')).toBeInTheDocument();
    expect(screen.getByText('📞 Call')).toBeInTheDocument();
    expect(screen.getByText('📱 SMS')).toBeInTheDocument();
    expect(screen.getByText('System Event')).toBeInTheDocument();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('renders nothing to fetch when signed out', () => {
    mockStore({ currentRole: 'vendor', isLoggedIn: false, aiFeed: [] });
    render(<NotificationBell />);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('routes correctly for po_approved, rfq_final_comparison, po_awarded, and rfq_closed', async () => {
    mockStore({ currentRole: 'buyer', isLoggedIn: true, aiFeed: [] });
    mockFetch.mockResolvedValue({
      success: true,
      notifications: [
        ntf({ id: 'n-po-app', kind: 'po_approved', rfqNumber: 'RFQ-POA-1', title: 'PO Approved' }),
        ntf({ id: 'n-final', kind: 'rfq_final_comparison', rfqNumber: 'RFQ-FIN-1', title: 'Final Comparison' }),
        ntf({ id: 'n-awarded', kind: 'po_awarded', rfqNumber: 'RFQ-AWD-1', title: 'PO Awarded' }),
        ntf({ id: 'n-closed', kind: 'rfq_closed', rfqNumber: 'RFQ-CLS-1', title: 'RFQ Closed' }),
      ],
      unreadCount: 4,
    });

    render(<NotificationBell />);
    await waitFor(() => expect(screen.getByText('4')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /unread notification/i }));

    // Click po_approved
    fireEvent.click(await screen.findByText('PO Approved'));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/buyer/quote-matrix?rfq=RFQ-POA-1'));

    // Open again and click rfq_final_comparison
    fireEvent.click(screen.getByRole('button', { name: /notification/i }));
    fireEvent.click(await screen.findByText('Final Comparison'));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/buyer/quote-matrix?rfq=RFQ-FIN-1'));

    // Open again and click po_awarded
    fireEvent.click(screen.getByRole('button', { name: /notification/i }));
    fireEvent.click(await screen.findByText('PO Awarded'));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/vendor/quotation-form?rfq=RFQ-AWD-1'));

    // Open again and click rfq_closed
    fireEvent.click(screen.getByRole('button', { name: /notification/i }));
    fireEvent.click(await screen.findByText('RFQ Closed'));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/vendor/quotation-form?rfq=RFQ-CLS-1'));
  });

  it('resets unread badge and refetches when active user session changes', async () => {
    mockStore({
      currentRole: 'buyer',
      isLoggedIn: true,
      currentUserSession: { id: 'buyer-a', email: 'a@example.com' },
      aiFeed: [],
    });
    mockFetch
      .mockResolvedValueOnce({ success: true, notifications: [ntf({ id: 'n-a' })], unreadCount: 14 })
      .mockResolvedValueOnce({ success: true, notifications: [ntf({ id: 'n-b1' }), ntf({ id: 'n-b2' })], unreadCount: 2 });

    const { rerender } = render(<NotificationBell />);
    expect(await screen.findByText('9+')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /14 unread notifications/i })).toHaveAttribute('title', '14 unread notifications');

    mockStore({
      currentRole: 'buyer',
      isLoggedIn: true,
      currentUserSession: { id: 'buyer-b', email: 'b@example.com' },
      aiFeed: [],
    });
    rerender(<NotificationBell />);

    expect(await screen.findByText('2')).toBeInTheDocument();
    expect(screen.queryByText('9+')).not.toBeInTheDocument();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('ignores stale in-flight refresh responses and resyncs when mark-read or mark-all fails', async () => {
    let resolveFirst!: (val: unknown) => void;
    const firstPromise = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    mockFetch
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce({
        success: true,
        notifications: [
          ntf({ id: 'n-fresh-1', title: 'Fresh RFQ One' }),
          ntf({ id: 'n-fresh-2', title: 'Fresh RFQ Two' }),
        ],
        unreadCount: 2,
      })
      .mockResolvedValueOnce({
        success: true,
        notifications: [
          ntf({ id: 'n-fresh-1', title: 'Fresh RFQ One' }),
          ntf({ id: 'n-fresh-2', title: 'Fresh RFQ Two' }),
        ],
        unreadCount: 2,
      })
      .mockResolvedValueOnce({
        success: true,
        notifications: [
          ntf({ id: 'n-fresh-1', title: 'Fresh RFQ One' }),
          ntf({ id: 'n-fresh-2', title: 'Fresh RFQ Two' }),
        ],
        unreadCount: 2,
      });

    render(<NotificationBell />);
    // Click bell while initial fetch is still in-flight -> triggers a newer refresh
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    });
    expect(await screen.findByText('2')).toBeInTheDocument();

    // Now the stale first response (unreadCount: 20 -> 9+) resolves late and MUST be ignored
    await act(async () => {
      resolveFirst({ success: true, notifications: [], unreadCount: 20 });
    });
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.queryByText('9+')).not.toBeInTheDocument();

    // Failed markAllRead triggers a server resync
    mockMarkAll.mockResolvedValueOnce(false);
    await act(async () => {
      fireEvent.click(await screen.findByText('Mark all read'));
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(3));

    // Failed single markRead triggers a server resync
    mockMarkRead.mockResolvedValueOnce(false);
    await act(async () => {
      fireEvent.click(await screen.findByText('Fresh RFQ One'));
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(4));
  });

  it('portals popover outside header scroll container and closes only on outside click', async () => {
    mockStore({
      currentRole: 'category_manager',
      isLoggedIn: true,
      aiFeed: [{ id: 'a-p1', title: 'Portal Event', message: 'Body', timestamp: '10:00', type: 'whatsapp' }],
    });
    const { container } = render(<NotificationBell />);
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));

    const heading = screen.getByText('Vendor Follow Up Status');
    expect(container.contains(heading)).toBe(false);
    fireEvent.mouseDown(heading);
    expect(screen.getByText('Vendor Follow Up Status')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByText('Vendor Follow Up Status')).not.toBeInTheDocument();
  });
});
