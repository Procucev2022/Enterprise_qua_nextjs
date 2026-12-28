import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import InfraControl from '@/app/admin/infra-control';
import { AppProvider } from '@/lib/store';
import { logger } from '@/lib/logger';
import { ADMIN_ACCOUNTS_ENDPOINT, DB_STATUS_ENDPOINT, LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';

global.fetch = jest.fn();

const strings = UI_STRINGS.infraControl;

interface MockResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

function jsonResponse(body: unknown, status = 200): MockResponse {
  return { ok: status < 400, status, json: async () => body };
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function routeFetch(routes: Record<string, MockResponse | Promise<MockResponse> | Error>) {
  (global.fetch as jest.Mock).mockImplementation((url: string) => {
    const key = Object.keys(routes).find((route) => String(url).includes(route));
    const route = key ? routes[key] : jsonResponse({ success: true, data: {} });
    return route instanceof Error ? Promise.reject(route) : Promise.resolve(route);
  });
}

const CONNECTED_STATUS = {
  success: true,
  isConfigured: true,
  isConnected: true,
  provider: 'cloudflare_d1',
  providerLabel: 'Cloudflare D1',
  database: 'enterprise-qua-d1',
  latencyMs: 12,
};

const ACCOUNTS_SNAPSHOT = {
  success: true,
  accounts: [
    {
      id: 'usr-load-1',
      companyName: 'Apex Steel Works',
      name: 'Rohan Sharma',
      email: 'rohan@apexsteel.com',
      phone: '+919876543210',
      address: 'Mumbai',
      registerDate: '2026-01-01T00:00:00.000Z',
      role: 'buyer',
      status: 'Active',
    },
  ],
  counts: { allAccountsCount: 1, buyersCount: 1, vendorsCount: 0, rfqsCount: 4 },
  totalMatching: 1,
  hasMore: false,
};

function renderInfra() {
  return render(
    <AppProvider>
      <InfraControl onNavigateToAuditLog={jest.fn()} />
    </AppProvider>
  );
}

describe('InfraControl loading states', () => {
  const originalRemoteSync = logger.isRemoteSyncEnabled;

  beforeEach(() => {
    jest.clearAllMocks();
    logger.isRemoteSyncEnabled = false;
    logger.clearLogs();
  });

  afterAll(() => {
    logger.isRemoteSyncEnabled = originalRemoteSync;
    logger.clearLogs();
  });

  it('shows checking and loading indicators until status and accounts arrive', async () => {
    const status = createDeferred<MockResponse>();
    const accounts = createDeferred<MockResponse>();
    routeFetch({ [DB_STATUS_ENDPOINT]: status.promise, [ADMIN_ACCOUNTS_ENDPOINT]: accounts.promise });

    renderInfra();

    expect(screen.getByTestId('db-engine-value')).toHaveTextContent(strings.databaseChecking);
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(strings.loadingAccounts);
    expect(screen.queryByText(strings.emptyAccountsTitle)).not.toBeInTheDocument();
    expect(within(screen.getByTestId('telemetry-buyers-count')).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(screen.getByTestId('telemetry-vendors-count')).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(screen.getByTestId('telemetry-rfqs-count')).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(screen.getByTestId('role-tab-all')).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(screen.getByTestId('role-tab-buyer')).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(screen.getByTestId('role-tab-vendor')).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(screen.queryByText('All Accounts (0)')).not.toBeInTheDocument();

    await act(async () => {
      status.resolve(jsonResponse(CONNECTED_STATUS));
      accounts.resolve(jsonResponse(ACCOUNTS_SNAPSHOT));
    });

    expect(await screen.findByText(formatString(strings.databaseConnected, { latencyMs: 12 }))).toBeInTheDocument();
    expect(screen.getByText('Apex Steel Works')).toBeInTheDocument();
    expect(screen.queryByText(strings.loadingAccounts)).not.toBeInTheDocument();
    expect(screen.getByTestId('telemetry-buyers-count')).toHaveTextContent('Buyer Logins: 1');
    expect(screen.getByTestId('telemetry-vendors-count')).toHaveTextContent('Vendor Logins: 0');
    expect(screen.getByTestId('telemetry-rfqs-count')).toHaveTextContent('RFQs: 4');
    expect(screen.getByTestId('role-tab-all')).toHaveTextContent('All Accounts (1)');
  });

  it('shows unconfigured and empty account states when no database or accounts exist', async () => {
    routeFetch({
      [DB_STATUS_ENDPOINT]: jsonResponse({ success: true, isConfigured: false, isConnected: false }),
      [ADMIN_ACCOUNTS_ENDPOINT]: jsonResponse({
        success: true,
        accounts: [],
        counts: { allAccountsCount: 0, buyersCount: 0, vendorsCount: 0, rfqsCount: 0 },
        totalMatching: 0,
        hasMore: false,
      }),
    });

    renderInfra();

    expect(await screen.findByText(strings.databaseNotConfigured)).toBeInTheDocument();
    expect(await screen.findByText(strings.emptyAccountsTitle)).toBeInTheDocument();
  });

  it('shows unavailable alert when the database status read fails', async () => {
    routeFetch({
      [DB_STATUS_ENDPOINT]: new Error('offline'),
      [ADMIN_ACCOUNTS_ENDPOINT]: jsonResponse(ACCOUNTS_SNAPSHOT),
    });

    renderInfra();

    expect(await screen.findByRole('alert')).toHaveTextContent(strings.databaseStatusFailed);
    expect(screen.getByText(strings.databaseStatusUnavailable)).toBeInTheDocument();
  });

  it('keeps loaded rows visible and disables the refresh button while re-fetching', async () => {
    routeFetch({
      [DB_STATUS_ENDPOINT]: jsonResponse(CONNECTED_STATUS),
      [ADMIN_ACCOUNTS_ENDPOINT]: jsonResponse(ACCOUNTS_SNAPSHOT),
    });

    renderInfra();

    expect(await screen.findByText('Apex Steel Works')).toBeInTheDocument();
    expect(await screen.findByText(formatString(strings.databaseConnected, { latencyMs: 12 }))).toBeInTheDocument();

    const statusRefetch = createDeferred<MockResponse>();
    const accountsRefetch = createDeferred<MockResponse>();
    routeFetch({
      [DB_STATUS_ENDPOINT]: statusRefetch.promise,
      [ADMIN_ACCOUNTS_ENDPOINT]: accountsRefetch.promise,
    });

    const refreshBtn = screen.getByTestId('toolbar-refresh-btn');
    fireEvent.click(refreshBtn);

    expect(refreshBtn).toBeDisabled();
    expect(screen.getByText('Apex Steel Works')).toBeInTheDocument();

    await act(async () => {
      statusRefetch.resolve(jsonResponse(CONNECTED_STATUS));
      accountsRefetch.resolve(jsonResponse(ACCOUNTS_SNAPSHOT));
    });

    await waitFor(() => expect(refreshBtn).toBeEnabled());
  });
});
