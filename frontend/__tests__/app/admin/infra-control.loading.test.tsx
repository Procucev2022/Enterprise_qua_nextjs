import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import InfraControl from '@/app/admin/infra-control';
import { AppProvider, useApp } from '@/lib/store';
import { logger } from '@/lib/logger';
import { DB_STATUS_ENDPOINT, LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';

// Mirrors admin.test.tsx: the real store, with every request answered by URL.
global.fetch = jest.fn();

const strings = UI_STRINGS.infraControl;
const BOOTSTRAP_URL = '/api/bootstrap';
// Label of the test-only button that starts a reference data re-fetch, as an admin navigation does.
const REFRESH_PROBE_LABEL = 'Refresh reference data';
// Model, temperature, provider, status icon and the three loaded-record counts.
const DATA_VALUE_COUNT = 7;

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

/**
 * Answers each request by a substring of its URL. A route may hold a pending promise, to keep it in
 * flight, or an Error, to simulate a network failure.
 */
function routeFetch(routes: Record<string, MockResponse | Promise<MockResponse> | Error>) {
  (global.fetch as jest.Mock).mockImplementation((url: string) => {
    const key = Object.keys(routes).find((route) => String(url).includes(route));
    const route = key ? routes[key] : jsonResponse({ success: true, data: {} });
    return route instanceof Error ? Promise.reject(route) : Promise.resolve(route);
  });
}

// Shaped like GET /api/db/status.
const CONNECTED_STATUS = {
  success: true,
  isConfigured: true,
  isConnected: true,
  providerLabel: 'Cloudflare D1',
  latencyMs: 12,
  loadedRecords: { isLoadedFromDatabase: true, buyerAccounts: 6, vendors: 15, rfqs: 12 },
};
const SERVER_SYSTEM_CONFIG = { aiModel: 'test-model-a', aiTemperature: 0.2 };
const SERVER_HEALTH_ROW = {
  service: 'Cloudflare D1 Database',
  status: 'ONLINE',
  latency: '12ms',
  uptime: '99.9%',
  details: '3 active account(s), 15 vendor(s), 9 RFQ(s).',
};
const BOOTSTRAP_WITH_DATA = jsonResponse({
  success: true,
  data: { systemConfig: SERVER_SYSTEM_CONFIG, azureHealth: [SERVER_HEALTH_ROW] },
});

function RefreshProbe() {
  const { refreshFromDB } = useApp();
  return (
    <button type="button" onClick={() => void refreshFromDB()}>
      {REFRESH_PROBE_LABEL}
    </button>
  );
}

function renderInfra() {
  return render(
    <AppProvider>
      <InfraControl onNavigateToAuditLog={jest.fn()} />
      <RefreshProbe />
    </AppProvider>
  );
}

/** The value element shown next to a label in the configuration and database panels. */
const valueFor = (label: string) => screen.getByText(label).nextSibling as HTMLElement;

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

  it('shows spinners, not "not available" or empty messages, until the reference data and the first status read arrive', async () => {
    const bootstrap = createDeferred<MockResponse>();
    const status = createDeferred<MockResponse>();
    routeFetch({ [BOOTSTRAP_URL]: bootstrap.promise, [DB_STATUS_ENDPOINT]: status.promise });

    renderInfra();

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(
      UI_STRINGS.loadingStates.messages.infraHealth
    );
    expect(screen.queryByText(strings.healthEmpty)).not.toBeInTheDocument();
    expect(screen.queryByText(strings.configEmpty)).not.toBeInTheDocument();
    expect(screen.queryByText(strings.notAvailable)).not.toBeInTheDocument();
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(DATA_VALUE_COUNT);
    expect(within(valueFor(strings.loadedVendors)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(valueFor(strings.configModelLabel)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();

    await act(async () => {
      status.resolve(jsonResponse(CONNECTED_STATUS));
    });

    expect(await screen.findByText(formatString(strings.databaseConnected, { latencyMs: 12 }))).toBeInTheDocument();
    expect(screen.getByText(CONNECTED_STATUS.providerLabel)).toBeInTheDocument();
    expect(valueFor(strings.loadedVendors)).toHaveTextContent('15');
    // The configuration is still on its first load.
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(2);
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toBeInTheDocument();

    await act(async () => {
      bootstrap.resolve(BOOTSTRAP_WITH_DATA);
    });

    expect(await screen.findByText(SERVER_HEALTH_ROW.service)).toBeInTheDocument();
    expect(valueFor(strings.configModelLabel)).toHaveTextContent(SERVER_SYSTEM_CONFIG.aiModel);
    expect(valueFor(strings.configTemperatureLabel)).toHaveTextContent(String(SERVER_SYSTEM_CONFIG.aiTemperature));
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('shows the real empty states once the server sends no health, no configuration and no record counts', async () => {
    routeFetch({
      [BOOTSTRAP_URL]: jsonResponse({ success: true, data: {} }),
      [DB_STATUS_ENDPOINT]: jsonResponse({ success: true, isConfigured: false, isConnected: false }),
    });

    renderInfra();

    expect(await screen.findByText(strings.healthEmpty)).toBeInTheDocument();
    expect(screen.getByText(strings.configEmpty)).toBeInTheDocument();
    expect(await screen.findByText(strings.databaseNotConfigured)).toBeInTheDocument();
    expect(valueFor(strings.configModelLabel)).toHaveTextContent(strings.notAvailable);
    expect(valueFor(strings.loadedRfqs)).toHaveTextContent(strings.notAvailable);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('shows "not available", not a spinner, when the status read fails', async () => {
    routeFetch({ [BOOTSTRAP_URL]: BOOTSTRAP_WITH_DATA, [DB_STATUS_ENDPOINT]: new Error('offline') });

    renderInfra();

    expect(await screen.findByRole('alert')).toHaveTextContent(strings.databaseStatusFailed);
    expect(await screen.findByText(SERVER_HEALTH_ROW.service)).toBeInTheDocument();
    expect(screen.getByText(strings.databaseStatusUnavailable)).toBeInTheDocument();
    expect(valueFor(strings.loadedVendors)).toHaveTextContent(strings.notAvailable);
    expect(valueFor(strings.databaseTitle)).toHaveTextContent(strings.notAvailable);
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('keeps the loaded values on screen during a reference data re-fetch and a Test Connection re-read', async () => {
    routeFetch({ [BOOTSTRAP_URL]: BOOTSTRAP_WITH_DATA, [DB_STATUS_ENDPOINT]: jsonResponse(CONNECTED_STATUS) });
    renderInfra();
    expect(await screen.findByText(SERVER_HEALTH_ROW.service)).toBeInTheDocument();
    expect(await screen.findByText(formatString(strings.databaseConnected, { latencyMs: 12 }))).toBeInTheDocument();

    const refetch = createDeferred<MockResponse>();
    const reread = createDeferred<MockResponse>();
    routeFetch({ [BOOTSTRAP_URL]: refetch.promise, [DB_STATUS_ENDPOINT]: reread.promise });
    fireEvent.click(screen.getByRole('button', { name: REFRESH_PROBE_LABEL }));
    fireEvent.click(screen.getByRole('button', { name: strings.testConnection }));

    expect(screen.getByText(SERVER_HEALTH_ROW.service)).toBeInTheDocument();
    expect(valueFor(strings.configModelLabel)).toHaveTextContent(SERVER_SYSTEM_CONFIG.aiModel);
    expect(valueFor(strings.loadedVendors)).toHaveTextContent('15');
    expect(screen.getByRole('button', { name: strings.testingConnection })).toBeDisabled();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);

    await act(async () => {
      refetch.resolve(BOOTSTRAP_WITH_DATA);
      reread.resolve(jsonResponse(CONNECTED_STATUS));
    });
    expect(await screen.findByRole('button', { name: strings.testConnection })).toBeEnabled();
    expect(valueFor(strings.loadedVendors)).toHaveTextContent('15');
  });
});
