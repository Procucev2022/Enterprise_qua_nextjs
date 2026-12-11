import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import AuditLog from '@/app/admin/audit-log';
import { AppProvider, useApp } from '@/lib/store';
import { logger } from '@/lib/logger';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS } from '@/lib/uiStrings';
import type { AuditLogEntry, AuditVerificationReport } from '@/lib/types';

// Mirrors admin.test.tsx: the real store, with every request answered by URL.
global.fetch = jest.fn();

const strings = UI_STRINGS.screens.auditLogs;
const BOOTSTRAP_URL = '/api/bootstrap';
const VERIFY_URL = '/api/audit/verify';
// Label of the test-only button that starts a reference data re-fetch, as an admin navigation does.
const REFRESH_PROBE_LABEL = 'Refresh reference data';
const VERIFICATION_FAILURE = 'Database migration is required.';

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

/** Answers each request by a substring of its URL. A route may hold a pending promise, to keep it in flight. */
function routeFetch(routes: Record<string, MockResponse | Promise<MockResponse>>) {
  (global.fetch as jest.Mock).mockImplementation((url: string) => {
    const key = Object.keys(routes).find((route) => String(url).includes(route));
    return key ? Promise.resolve(routes[key]) : Promise.resolve(jsonResponse({ success: true, data: {} }));
  });
}

const AUDIT_ENTRIES: AuditLogEntry[] = [
  {
    id: 'audit-101',
    timestamp: '2026-08-29 14:30:22 UTC',
    user: 'VP Procurement Manager',
    userEmail: 'procurement@lt.com',
    action: 'Dispatched RFQ-2026-0881 to 5 Mode 3 Qualified Vendors',
    rfqNumber: 'RFQ-2026-0881',
    shaSignature: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  },
  {
    id: 'audit-102',
    timestamp: '2026-08-29 15:00:00 UTC',
    user: 'System Bot',
    action: 'Automated database health probe',
    shaSignature: 'f5a8c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b999',
  },
];

const VERIFIED_REPORT: AuditVerificationReport = {
  valid: true,
  complete: true,
  source: 'persisted',
  expectedCount: 24,
  verifiedCount: 24,
  compromisedEntries: [],
};

const bootstrapResponse = (auditLogs: AuditLogEntry[]) => jsonResponse({ success: true, data: { auditLogs } });
const verifyResponse = (report: AuditVerificationReport) => jsonResponse({ success: true, report });

function RefreshProbe() {
  const { refreshFromDB } = useApp();
  return (
    <button type="button" onClick={() => void refreshFromDB()}>
      {REFRESH_PROBE_LABEL}
    </button>
  );
}

function renderAuditLog() {
  return render(
    <AppProvider>
      <AuditLog onBackToInfra={jest.fn()} />
      <RefreshProbe />
    </AppProvider>
  );
}

/** The "Total Recorded Events: n" counter. */
const totalCounter = () => screen.getByText(new RegExp(`${strings.totalRecordedEvents}:`));

describe('AuditLog loading states', () => {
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

  it('shows a loading row and a spinner for the total, not "no events" or 0, until the entries and the verification arrive', async () => {
    const bootstrap = createDeferred<MockResponse>();
    const verification = createDeferred<MockResponse>();
    routeFetch({ [BOOTSTRAP_URL]: bootstrap.promise, [VERIFY_URL]: verification.promise });

    renderAuditLog();

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toHaveTextContent(
      UI_STRINGS.loadingStates.messages.auditLogs
    );
    expect(screen.queryByText(strings.noEvents)).not.toBeInTheDocument();
    expect(within(totalCounter()).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(totalCounter()).not.toHaveTextContent('0');

    await act(async () => {
      bootstrap.resolve(bootstrapResponse(AUDIT_ENTRIES));
    });

    // The entries are on screen. The total still waits for the verified chain length, so it does not jump.
    expect(await screen.findByText(AUDIT_ENTRIES[0].action)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(within(totalCounter()).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();

    await act(async () => {
      verification.resolve(verifyResponse(VERIFIED_REPORT));
    });

    await waitFor(() => expect(totalCounter()).toHaveTextContent(String(VERIFIED_REPORT.expectedCount)));
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('shows the real empty state and a zero total once both requests return nothing', async () => {
    routeFetch({
      [BOOTSTRAP_URL]: bootstrapResponse([]),
      [VERIFY_URL]: verifyResponse({ ...VERIFIED_REPORT, expectedCount: 0, verifiedCount: 0 }),
    });

    renderAuditLog();

    expect(await screen.findByText(strings.noEvents)).toBeInTheDocument();
    await waitFor(() => expect(totalCounter()).toHaveTextContent('0'));
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('counts the loaded entries, without a spinner, when verification fails, and keeps them during Verify Again', async () => {
    routeFetch({
      [BOOTSTRAP_URL]: bootstrapResponse(AUDIT_ENTRIES),
      [VERIFY_URL]: jsonResponse({ success: false, error: VERIFICATION_FAILURE }, 503),
    });

    renderAuditLog();

    expect(await screen.findByText(VERIFICATION_FAILURE)).toBeInTheDocument();
    await waitFor(() => expect(totalCounter()).toHaveTextContent(String(AUDIT_ENTRIES.length)));
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);

    const retry = createDeferred<MockResponse>();
    routeFetch({ [BOOTSTRAP_URL]: bootstrapResponse(AUDIT_ENTRIES), [VERIFY_URL]: retry.promise });
    fireEvent.click(screen.getByRole('button', { name: strings.verifyAgain }));

    // Only the status icon spins. The count already on screen stays.
    expect(screen.getByText(strings.verificationLoading)).toBeInTheDocument();
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(1);
    expect(within(totalCounter()).queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(totalCounter()).toHaveTextContent(String(AUDIT_ENTRIES.length));

    await act(async () => {
      retry.resolve(verifyResponse(VERIFIED_REPORT));
    });
    await waitFor(() => expect(totalCounter()).toHaveTextContent(String(VERIFIED_REPORT.expectedCount)));
  });

  it('keeps the entries and the total on screen while the reference data is fetched again', async () => {
    routeFetch({ [BOOTSTRAP_URL]: bootstrapResponse(AUDIT_ENTRIES), [VERIFY_URL]: verifyResponse(VERIFIED_REPORT) });
    renderAuditLog();
    await waitFor(() => expect(totalCounter()).toHaveTextContent(String(VERIFIED_REPORT.expectedCount)));
    expect(screen.getByText(AUDIT_ENTRIES[1].action)).toBeInTheDocument();

    const refetch = createDeferred<MockResponse>();
    routeFetch({ [BOOTSTRAP_URL]: refetch.promise, [VERIFY_URL]: verifyResponse(VERIFIED_REPORT) });
    fireEvent.click(screen.getByRole('button', { name: REFRESH_PROBE_LABEL }));

    expect(screen.getByText(AUDIT_ENTRIES[0].action)).toBeInTheDocument();
    expect(screen.getByText(AUDIT_ENTRIES[1].action)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);

    await act(async () => {
      refetch.resolve(bootstrapResponse(AUDIT_ENTRIES));
    });
    expect(screen.getByText(AUDIT_ENTRIES[0].action)).toBeInTheDocument();
  });

  it('filters by date presets, custom start/end dates, and dynamic Admin User dropdown while showing immutable non-deletable badge', async () => {
    routeFetch({
      [BOOTSTRAP_URL]: bootstrapResponse(AUDIT_ENTRIES),
      [VERIFY_URL]: verifyResponse(VERIFIED_REPORT),
      '/api/audit?': jsonResponse({ success: true, source: 'persisted', data: [AUDIT_ENTRIES[0]] }),
    });

    renderAuditLog();
    expect(await screen.findByText(AUDIT_ENTRIES[0].action)).toBeInTheDocument();
    expect(screen.getByText(strings.immutableBadge)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /delete/i })).not.toBeInTheDocument();

    // Dynamic actor dropdown includes distinct userEmail without hardcoded admin addresses
    const actorSelect = screen.getByTestId('audit-actor-filter') as HTMLSelectElement;
    expect(within(actorSelect).getByText('VP Procurement Manager (procurement@lt.com)')).toBeInTheDocument();

    fireEvent.change(actorSelect, { target: { value: 'procurement@lt.com' } });
    await waitFor(() => expect(screen.queryByText(AUDIT_ENTRIES[1].action)).not.toBeInTheDocument());
    expect(screen.getByText(AUDIT_ENTRIES[0].action)).toBeInTheDocument();

    // Quick date presets and custom date inputs
    fireEvent.click(screen.getByTestId('audit-preset-today'));
    fireEvent.click(screen.getByTestId('audit-preset-last7'));
    fireEvent.click(screen.getByTestId('audit-preset-last30'));
    fireEvent.change(screen.getByTestId('audit-start-date-input'), { target: { value: '2026-08-29' } });
    fireEvent.change(screen.getByTestId('audit-end-date-input'), { target: { value: '2026-08-30' } });
    await waitFor(() => expect(screen.getByText(AUDIT_ENTRIES[0].action)).toBeInTheDocument());

    // Reset restores full trail
    fireEvent.click(screen.getByTestId('audit-reset-filters'));
    expect(await screen.findByText(AUDIT_ENTRIES[1].action)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('audit-preset-all'));
  });
});
