import React from 'react';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import NotificationBell from '@/app/components/NotificationBell';
import * as storeModule from '@/lib/store';
import * as client from '@/lib/notificationClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import type { AIBotFeedItem, AppNotification } from '@/lib/types';

jest.mock('@/lib/store');
jest.mock('@/lib/notificationClient');
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));

const N = UI_STRINGS.notifications;
const LOADING = UI_STRINGS.loadingStates;
const mockFetch = client.fetchNotifications as jest.Mock;

function ntf(overrides: Partial<AppNotification> & { id: string }): AppNotification {
  return {
    recipientType: 'buyer',
    recipientId: 'b-1',
    kind: 'quote_received',
    rfqId: 'rfq-1',
    rfqNumber: 'RFQ-2026-00500',
    title: 'New quote on RFQ-2026-00500',
    message: 'Apex Supplies quoted on RFQ-2026-00500.',
    read: false,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

const FEED_EVENT: AIBotFeedItem = {
  id: 'a1',
  title: 'WhatsApp Chaser',
  message: 'Sent',
  timestamp: '10:00',
  timeAgo: '1m ago',
  type: 'whatsapp',
  status: 'delivered',
};

/** A fetch that stays in flight until the test resolves it. */
function deferredFetch() {
  let resolve: (value: client.NotificationListResult) => void = () => undefined;
  const promise = new Promise<client.NotificationListResult>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function mockStore(overrides: Record<string, unknown> = {}) {
  (storeModule.useApp as jest.Mock).mockReturnValue({
    currentRole: 'buyer',
    isLoggedIn: true,
    currentUserSession: { id: 'buyer-a', email: 'a@example.com' },
    aiFeed: [],
    isLoadingAIFeed: false,
    ...overrides,
  });
}

const bellButton = () => screen.getByRole('button', { name: new RegExp(N.bellAria, 'i') });

beforeEach(() => {
  jest.clearAllMocks();
  mockStore();
});

describe('NotificationBell inbox loading states', () => {
  it('shows a neutral spinner badge and a loading panel until the first read returns', async () => {
    const first = deferredFetch();
    mockFetch.mockReturnValue(first.promise);
    render(<NotificationBell />);

    const badgeSpinner = within(bellButton()).getByTestId(LOADING_INDICATOR_TEST_IDS.value);
    expect(badgeSpinner).toHaveAccessibleName(LOADING.messages.notifications);
    expect(badgeSpinner.parentElement).not.toHaveClass('bg-rose-500');

    fireEvent.click(bellButton());
    const panel = screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state);
    expect(within(panel).getByText(LOADING.messages.notifications)).toBeInTheDocument();
    expect(screen.queryByText(N.empty)).not.toBeInTheDocument();
    expect(screen.queryByText(N.markAllRead)).not.toBeInTheDocument();

    await act(async () => {
      first.resolve({ success: true, notifications: [ntf({ id: 'n1' })], unreadCount: 1 });
    });

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.getByText('New quote on RFQ-2026-00500')).toBeInTheDocument();
    expect(within(bellButton()).getByText('1')).toBeInTheDocument();
    expect(within(bellButton()).queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.getByText(N.markAllRead)).toBeInTheDocument();
  });

  it('shows the real empty state once the first read returns no notifications', async () => {
    mockFetch.mockResolvedValue({ success: true, notifications: [], unreadCount: 0 });
    render(<NotificationBell />);
    await act(async () => {});

    fireEvent.click(bellButton());
    await act(async () => {});

    expect(screen.getByText(N.empty)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(within(bellButton()).queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });

  it('says the inbox could not be loaded when the first read fails, not that it is empty', async () => {
    mockFetch.mockResolvedValue({ success: false, notifications: [], unreadCount: 0, error: N.loadFailed });
    render(<NotificationBell />);
    await act(async () => {});

    expect(within(bellButton()).queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    fireEvent.click(bellButton());
    await act(async () => {});

    expect(screen.getByText(N.loadFailed)).toBeInTheDocument();
    expect(screen.queryByText(N.empty)).not.toBeInTheDocument();
  });

  it('keeps the loaded list when a later refresh fails', async () => {
    mockFetch
      .mockResolvedValueOnce({ success: true, notifications: [ntf({ id: 'n1', read: true })], unreadCount: 0 })
      .mockResolvedValueOnce({ success: false, notifications: [], unreadCount: 0, error: N.loadFailed });
    render(<NotificationBell />);
    await act(async () => {});

    fireEvent.click(bellButton());
    await act(async () => {});

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(screen.getByText('New quote on RFQ-2026-00500')).toBeInTheDocument();
    expect(screen.queryByText(N.loadFailed)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  it('never shows the previous session count while the next session loads', async () => {
    mockFetch.mockResolvedValueOnce({ success: true, notifications: [ntf({ id: 'n-a' })], unreadCount: 14 });
    const { rerender } = render(<NotificationBell />);
    await act(async () => {});
    expect(within(bellButton()).getByText('9+')).toBeInTheDocument();

    const next = deferredFetch();
    mockFetch.mockReturnValueOnce(next.promise);
    mockStore({ currentUserSession: { id: 'buyer-b', email: 'b@example.com' } });
    rerender(<NotificationBell />);

    expect(within(bellButton()).queryByText('9+')).not.toBeInTheDocument();
    expect(within(bellButton()).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(bellButton()).toHaveAccessibleName(N.bellAria);

    await act(async () => {
      next.resolve({ success: true, notifications: [ntf({ id: 'n-b' })], unreadCount: 2 });
    });
    expect(within(bellButton()).getByText('2')).toBeInTheDocument();
    expect(bellButton()).toHaveAccessibleName(formatString(N.bellAriaUnread, { count: 2 }));
  });
});

describe('NotificationBell AI feed loading states (category manager)', () => {
  it('shows a loading panel and count spinner while the feed has not loaded', () => {
    mockStore({ currentRole: 'category_manager', aiFeed: [], isLoadingAIFeed: true });
    render(<NotificationBell />);

    fireEvent.click(bellButton());

    const panel = screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state);
    expect(within(panel).getByText(LOADING.messages.outreachFeed)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: LOADING.messages.outreachFeed })).toBeInTheDocument();
    expect(screen.queryByText(formatString(N.aiFeedEventCount, { count: 0 }))).not.toBeInTheDocument();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('shows the real zero count once the feed has loaded empty', () => {
    mockStore({ currentRole: 'category_manager', aiFeed: [], isLoadingAIFeed: false });
    render(<NotificationBell />);

    fireEvent.click(bellButton());

    expect(screen.getByText(formatString(N.aiFeedEventCount, { count: 0 }))).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  it('keeps loaded events on screen while the feed is refreshed', () => {
    mockStore({ currentRole: 'admin', aiFeed: [FEED_EVENT], isLoadingAIFeed: true });
    render(<NotificationBell />);

    fireEvent.click(bellButton());

    expect(screen.getByText(FEED_EVENT.title)).toBeInTheDocument();
    expect(screen.getByText(formatString(N.aiFeedEventCount, { count: 1 }))).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });
});
