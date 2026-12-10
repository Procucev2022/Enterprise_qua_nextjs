import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import LoginLogsDashboard from '@/app/category-manager/components/LoginLogsDashboard';
import {
  fetchLoginLogs,
  fetchLoginLogsSummary,
  type LoginLogsResult,
  type LoginLogsSummaryResult,
} from '@/lib/loginLogsClient';
import type { LoginLogEntry, LoginLogsSummary } from '@/lib/types';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('@/lib/loginLogsClient', () => ({
  fetchLoginLogs: jest.fn(),
  fetchLoginLogsSummary: jest.fn(),
}));

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
}));

const mockFetchLogs = fetchLoginLogs as jest.MockedFunction<typeof fetchLoginLogs>;
const mockFetchSummary = fetchLoginLogsSummary as jest.MockedFunction<typeof fetchLoginLogsSummary>;

const strings = UI_STRINGS.actionCenter.loginLogs;

const LOGS: LoginLogEntry[] = [
  {
    id: 'log_1',
    userId: 'BUYER-001',
    userName: 'Rajesh Sharma',
    email: 'rajesh.sharma@tatamotors.com',
    phoneNumber: '+91 98201 44521',
    companyName: 'Tata Motors Ltd',
    userType: 'buyer',
    loginAt: new Date().toISOString(),
    logoutAt: null,
    durationSeconds: 1200,
    status: 'ACTIVE',
    ipAddress: '103.21.244.12',
    deviceInfo: 'Chrome 128 / Windows 11',
    location: 'Mumbai, Maharashtra',
    userAgent: 'Mozilla/5.0 Chrome/128.0.0.0',
    createdAt: new Date().toISOString(),
  },
];

const SUMMARY: LoginLogsSummary = {
  totalToday: 148,
  activeNow: 24,
  buyerLogins: 82,
  sellerLogins: 66,
  avgDurationMinutes: 42,
};

const ZERO_SUMMARY: LoginLogsSummary = {
  totalToday: 0,
  activeNow: 0,
  buyerLogins: 0,
  sellerLogins: 0,
  avgDurationMinutes: 0,
};

const logsResult = (logs: LoginLogEntry[]): LoginLogsResult => ({
  logs,
  total: logs.length,
  page: 1,
  totalPages: 1,
});

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe('LoginLogsDashboard loading states', () => {
  beforeEach(() => {
    mockFetchLogs.mockReset();
    mockFetchSummary.mockReset();
  });

  it('shows spinners for the KPI figures and record counts until the first load finishes', async () => {
    const logsLoad = createDeferred<LoginLogsResult>();
    const summaryLoad = createDeferred<LoginLogsSummaryResult>();
    mockFetchLogs.mockReturnValueOnce(logsLoad.promise);
    mockFetchSummary.mockReturnValueOnce(summaryLoad.promise);

    render(<LoginLogsDashboard />);

    // Five KPI figures and the two footer counts, with no dash or zero standing in for them.
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(7);
    expect(screen.queryByText(UI_STRINGS.dataLoad.emptyCell)).not.toBeInTheDocument();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(screen.queryByText(strings.table.emptyState)).not.toBeInTheDocument();

    await act(async () => {
      logsLoad.resolve(logsResult(LOGS));
      summaryLoad.resolve({ summary: SUMMARY });
    });

    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    expect(screen.getByText('148')).toBeInTheDocument();
    expect(screen.getByText('24')).toBeInTheDocument();
    expect(screen.getByText('82')).toBeInTheDocument();
    expect(screen.getByText('66')).toBeInTheDocument();
    expect(screen.getByText('42m')).toBeInTheDocument();
    expect(screen.getByText('Rajesh Sharma')).toBeInTheDocument();
  });

  it('shows real zero figures and the empty-table message once loaded with no sessions', async () => {
    mockFetchLogs.mockResolvedValueOnce(logsResult([]));
    mockFetchSummary.mockResolvedValueOnce({ summary: ZERO_SUMMARY });

    render(<LoginLogsDashboard />);

    expect(await screen.findByText(strings.table.emptyState)).toBeInTheDocument();
    expect(screen.getByText('0m')).toBeInTheDocument();
    // Four zero KPI figures plus the two zero footer counts.
    expect(screen.getAllByText('0')).toHaveLength(6);
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('shows dashes rather than spinners once the summary request has failed', async () => {
    const summaryError = UI_STRINGS.dataLoad.requestNetworkFailed;
    mockFetchLogs.mockResolvedValueOnce(logsResult(LOGS));
    mockFetchSummary.mockResolvedValueOnce({ summary: null, error: summaryError });

    render(<LoginLogsDashboard />);

    expect(await screen.findByText(summaryError)).toBeInTheDocument();
    expect(screen.getAllByText(UI_STRINGS.dataLoad.emptyCell)).toHaveLength(5);
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('keeps the figures on screen while the refresh button reloads them', async () => {
    mockFetchLogs.mockResolvedValueOnce(logsResult(LOGS));
    mockFetchSummary.mockResolvedValueOnce({ summary: SUMMARY });
    render(<LoginLogsDashboard />);
    expect(await screen.findByText('148')).toBeInTheDocument();

    const logsRefresh = createDeferred<LoginLogsResult>();
    const summaryRefresh = createDeferred<LoginLogsSummaryResult>();
    mockFetchLogs.mockReturnValueOnce(logsRefresh.promise);
    mockFetchSummary.mockReturnValueOnce(summaryRefresh.promise);
    fireEvent.click(screen.getByRole('button', { name: strings.actions.refresh }));

    expect(mockFetchSummary).toHaveBeenCalledTimes(2);
    expect(screen.getByText('148')).toBeInTheDocument();
    expect(screen.getByText('Rajesh Sharma')).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);

    await act(async () => {
      logsRefresh.resolve(logsResult(LOGS));
      summaryRefresh.resolve({ summary: { ...SUMMARY, totalToday: 151 } });
    });

    expect(screen.getByText('151')).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });
});
