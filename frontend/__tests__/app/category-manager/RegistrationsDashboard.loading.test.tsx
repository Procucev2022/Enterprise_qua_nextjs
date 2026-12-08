import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import RegistrationsDashboard from '@/app/category-manager/components/RegistrationsDashboard';
import { authClient } from '@/lib/authClient';
import type { RegisteredClient } from '@/lib/types';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
}));

jest.mock('@/lib/reportsClient', () => {
  const actual = jest.requireActual('@/lib/reportsClient');
  return {
    ...actual,
    exportReportToCsv: jest.fn(),
  };
});

type RegistrationsPayload = {
  success: boolean;
  total?: number;
  data?: RegisteredClient[];
  error?: string;
};
type FetchResponse = { ok: boolean; json: () => Promise<RegistrationsPayload> };

const strings = UI_STRINGS.actionCenter.registrationsDashboard;
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
const SOURCE_CARD_LABELS = [strings.kpiWebApp, strings.kpiWhatsApp, strings.kpiEmail];
const KPI_LABELS = [strings.kpiTotalClients, ...SOURCE_CARD_LABELS];
// The source cards print their count followed by this suffix, which the component hard-codes.
const CLIENTS_SUFFIX = 'clients';

const client = (id: string, sourceType: RegisteredClient['sourceType']): RegisteredClient => ({
  id,
  userName: `User ${id}`,
  companyName: `Company ${id}`,
  phoneNumber: '+919800000000',
  userEmail: `${id}@example.test`,
  regDate: '2026-06-30T10:30:00.000Z',
  status: 'Accepted',
  sourceType,
  isApproved: true,
});

// 3 web, 2 WhatsApp and 1 email registration, so every card shows a different figure.
const CLIENTS: RegisteredClient[] = [
  client('reg-1', 'Web App'),
  client('reg-2', 'Web App'),
  client('reg-3', 'Web App'),
  client('reg-4', 'WhatsApp'),
  client('reg-5', 'WhatsApp'),
  client('reg-6', 'Email'),
];

const respond = (payload: RegistrationsPayload): FetchResponse => ({
  ok: true,
  json: () => Promise.resolve(payload),
});
const loadedList = (data: RegisteredClient[]): FetchResponse => respond({ success: true, total: data.length, data });

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const fetchMock = jest.fn();
const originalFetch = global.fetch;

/** The summary card whose label is `label`. The same words also appear in the source filter and the table. */
function kpiCard(label: string): HTMLElement {
  const card = screen.getAllByRole('group').find((group) => within(group).queryByText(label) !== null);
  if (!card) {
    throw new Error(`No summary card labelled "${label}"`);
  }
  return card;
}

const kpiSpinners = (): HTMLElement[] => screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value);
const sourceCount = (count: number | string): string => `${count} ${CLIENTS_SUFFIX}`;

const expectLoadedCounts = (): void => {
  expect(within(kpiCard(strings.kpiTotalClients)).getByText(String(CLIENTS.length))).toBeInTheDocument();
  expect(within(kpiCard(strings.kpiWebApp)).getByText(sourceCount(3))).toBeInTheDocument();
  expect(within(kpiCard(strings.kpiWhatsApp)).getByText(sourceCount(2))).toBeInTheDocument();
  expect(within(kpiCard(strings.kpiEmail)).getByText(sourceCount(1))).toBeInTheDocument();
};

const expectDashedCounts = (): void => {
  expect(within(kpiCard(strings.kpiTotalClients)).getByText(EMPTY_VALUE)).toBeInTheDocument();
  SOURCE_CARD_LABELS.forEach((label) => {
    expect(within(kpiCard(label)).getByText(sourceCount(EMPTY_VALUE))).toBeInTheDocument();
  });
};

async function renderLoaded(): Promise<void> {
  fetchMock.mockResolvedValueOnce(loadedList(CLIENTS));
  render(<RegistrationsDashboard />);
  expect(await screen.findByText('User reg-1')).toBeInTheDocument();
}

describe('RegistrationsDashboard loading states', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    jest.spyOn(authClient, 'getToken').mockReturnValue('registration-session-token');
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('shows a spinner in every summary card, not a zero, until the first list arrives', async () => {
    const firstLoad = createDeferred<FetchResponse>();
    fetchMock.mockReturnValueOnce(firstLoad.promise);

    render(<RegistrationsDashboard />);

    KPI_LABELS.forEach((label) => {
      expect(within(kpiCard(label)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    });
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(screen.queryByText(EMPTY_VALUE)).not.toBeInTheDocument();
    expect(screen.getByText(strings.loadingClients)).toBeInTheDocument();
    expect(screen.queryByText(strings.noClientsFound)).not.toBeInTheDocument();

    await act(async () => {
      firstLoad.resolve(loadedList(CLIENTS));
    });

    expect(kpiSpinners()).toHaveLength(0);
    expectLoadedCounts();
    expect(screen.getByText('User reg-6')).toBeInTheDocument();
  });

  it('shows real zero counts and the empty-table message once loaded with no registrations', async () => {
    fetchMock.mockResolvedValueOnce(loadedList([]));

    render(<RegistrationsDashboard />);

    expect(await screen.findByText(strings.noClientsFound)).toBeInTheDocument();
    expect(within(kpiCard(strings.kpiTotalClients)).getByText('0')).toBeInTheDocument();
    SOURCE_CARD_LABELS.forEach((label) => {
      expect(within(kpiCard(label)).getByText(sourceCount(0))).toBeInTheDocument();
    });
    expect(kpiSpinners()).toHaveLength(0);
  });

  it('shows dashes, not spinners or zeros, once the first load has failed', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Internal server timeout'));

    render(<RegistrationsDashboard />);

    expect(await screen.findByText('Internal server timeout')).toBeInTheDocument();
    expect(kpiSpinners()).toHaveLength(0);
    expectDashedCounts();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });

  it('shows dashes when the server answers without a registration list', async () => {
    fetchMock.mockResolvedValueOnce(respond({ success: false, error: 'Database access denied' }));

    render(<RegistrationsDashboard />);

    expect(await screen.findByText('Database access denied')).toBeInTheDocument();
    expect(kpiSpinners()).toHaveLength(0);
    expectDashedCounts();
  });

  it('returns to the spinner when a failed first load is retried, then shows the counts', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Internal server timeout'));
    render(<RegistrationsDashboard />);
    expect(await screen.findByText('Internal server timeout')).toBeInTheDocument();

    const retry = createDeferred<FetchResponse>();
    fetchMock.mockReturnValueOnce(retry.promise);
    fireEvent.click(screen.getByTestId('registrations-refresh-btn'));

    expect(kpiSpinners()).toHaveLength(KPI_LABELS.length);
    expect(screen.queryByText(EMPTY_VALUE)).not.toBeInTheDocument();

    await act(async () => {
      retry.resolve(loadedList(CLIENTS));
    });

    expect(kpiSpinners()).toHaveLength(0);
    expectLoadedCounts();
  });

  it('keeps the counts on screen while a refresh or a filter re-query is in flight', async () => {
    await renderLoaded();

    const refresh = createDeferred<FetchResponse>();
    fetchMock.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByTestId('registrations-refresh-btn'));

    expect(screen.getByText(strings.loadingClients)).toBeInTheDocument();
    expect(kpiSpinners()).toHaveLength(0);
    expectLoadedCounts();

    await act(async () => {
      refresh.resolve(loadedList(CLIENTS));
    });
    expectLoadedCounts();

    const filtered = createDeferred<FetchResponse>();
    fetchMock.mockReturnValueOnce(filtered.promise);
    fireEvent.change(screen.getByLabelText(strings.sourceTypeLabel), { target: { value: 'WhatsApp' } });

    expect(fetchMock).toHaveBeenLastCalledWith(expect.stringContaining('sourceType=WhatsApp'), expect.anything());
    expect(kpiSpinners()).toHaveLength(0);
    expectLoadedCounts();

    await act(async () => {
      filtered.resolve(loadedList(CLIENTS.filter((c) => c.sourceType === 'WhatsApp')));
    });

    expect(kpiSpinners()).toHaveLength(0);
    expectLoadedCounts();
  });
});
