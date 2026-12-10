import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import PaymentDuesDashboard from '@/app/category-manager/components/PaymentDuesDashboard';
import * as paymentDuesClient from '@/lib/paymentDuesClient';
import type { PaymentDuesHistoryResult } from '@/lib/paymentDuesClient';
import type { PaymentDuesAccount, PaymentDuesCommunication, PaymentDuesSummary } from '@/lib/types';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
}));

jest.mock('@/lib/paymentDuesClient', () => {
  const actual = jest.requireActual('@/lib/paymentDuesClient');
  return {
    ...actual,
    fetchPaymentDues: jest.fn(),
    fetchPaymentDuesSummary: jest.fn(),
    fetchPaymentDuesHistory: jest.fn(),
    sendPaymentDuesEmail: jest.fn(),
    sendPaymentDuesMessage: jest.fn(),
    sendPaymentDuesWhatsApp: jest.fn(),
    updatePaymentDuesAcknowledgement: jest.fn(),
    getPaymentDuesExportUrl: jest.fn().mockReturnValue('/api/payment-dues/export'),
  };
});

// The dossier drawers are not under test here and pull in deep dependencies.
jest.mock('@/app/category-manager/components/SupplierDossierDrawer', () => function MockSupplierDossierDrawer() {
  return null;
});
jest.mock('@/app/category-manager/components/BuyerDossierDrawer', () => function MockBuyerDossierDrawer() {
  return null;
});

type PaymentDuesListResult = Awaited<ReturnType<typeof paymentDuesClient.fetchPaymentDues>>;

const mockFetchPaymentDues = paymentDuesClient.fetchPaymentDues as jest.MockedFunction<
  typeof paymentDuesClient.fetchPaymentDues
>;
const mockFetchHistory = paymentDuesClient.fetchPaymentDuesHistory as jest.MockedFunction<
  typeof paymentDuesClient.fetchPaymentDuesHistory
>;

const strings = UI_STRINGS.actionCenter.paymentDues;
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
const KPI_CARD_COUNT = 6;
const HISTORY_LOADING_MESSAGE = formatString(UI_STRINGS.loadingStates.fetchingResource, {
  resource: UI_STRINGS.dataLoad.resources.paymentDuesHistory,
});
const LOAD_ERROR = formatString(UI_STRINGS.dataLoad.failedWithStatus, {
  resource: UI_STRINGS.dataLoad.resources.paymentDues,
  status: 503,
});

// Distinct figures, so each KPI card can be found by its value.
const SUMMARY: PaymentDuesSummary = {
  totalLowCreditAccounts: 47,
  totalBuyers: 19,
  totalSellers: 28,
  zeroCredits: 13,
  oneToTwoCredits: 34,
  acknowledgementPending: 8,
};
const SUMMARY_FIGURES = ['47', '19', '28', '13', '34', '8'];

const ZERO_SUMMARY: PaymentDuesSummary = {
  totalLowCreditAccounts: 0,
  totalBuyers: 0,
  totalSellers: 0,
  zeroCredits: 0,
  oneToTwoCredits: 0,
  acknowledgementPending: 0,
};

const ACCOUNT: PaymentDuesAccount = {
  accountId: 'acc-buyer-77',
  accountType: 'buyer',
  companyName: 'Kestrel Forgings',
  contactPerson: 'Meera Iyer',
  email: 'meera@kestrel.test',
  phoneNumber: '9876500077',
  availableCredits: 0,
  totalCredits: 5,
  creditsUsed: 5,
  accountStatus: 'Active',
  registrationDate: '2026-01-01T00:00:00.000Z',
  lastActivity: '2026-02-01T00:00:00.000Z',
  assignedExecutive: 'Devin',
  lastNotification: null,
  notificationChannel: 'email',
  acknowledgementStatus: 'Not Notified',
};

const HISTORY_ENTRY: PaymentDuesCommunication = {
  id: 'comm-77',
  accountId: ACCOUNT.accountId,
  accountType: 'buyer',
  channel: 'email',
  recipient: ACCOUNT.email,
  subject: 'Low credit balance reminder',
  message: 'Your balance needs a top-up before the next RFQ.',
  notificationStatus: 'Delivered',
  deliveryStatus: 'Delivered',
  acknowledgementStatus: 'Delivered',
  communicatedBy: 'Devin',
  sentAt: '2026-02-02T00:00:00.000Z',
  createdAt: '2026-02-02T00:00:00.000Z',
  updatedAt: '2026-02-02T00:00:00.000Z',
};

const listResult = (
  accounts: PaymentDuesAccount[],
  summary: PaymentDuesSummary | null,
  error?: string
): PaymentDuesListResult => ({
  accounts,
  total: accounts.length,
  summary,
  page: 1,
  limit: 25,
  ...(error ? { error } : {}),
});

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const kpiSpinners = (): HTMLElement[] => screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value);

async function renderLoaded(): Promise<void> {
  mockFetchPaymentDues.mockResolvedValueOnce(listResult([ACCOUNT], SUMMARY));
  render(<PaymentDuesDashboard />);
  expect(await screen.findByText(ACCOUNT.companyName)).toBeInTheDocument();
}

const openHistory = (): void => {
  fireEvent.click(screen.getByTitle(strings.actions.viewHistory));
};

describe('PaymentDuesDashboard loading states', () => {
  beforeEach(() => {
    mockFetchPaymentDues.mockReset();
    mockFetchHistory.mockReset();
  });

  it('shows a spinner in every KPI card, instead of a dash, until the first summary arrives', async () => {
    const firstLoad = createDeferred<PaymentDuesListResult>();
    mockFetchPaymentDues.mockReturnValueOnce(firstLoad.promise);

    render(<PaymentDuesDashboard />);

    expect(kpiSpinners()).toHaveLength(KPI_CARD_COUNT);
    expect(screen.queryByText(EMPTY_VALUE)).not.toBeInTheDocument();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(screen.queryByText(strings.emptyState)).not.toBeInTheDocument();

    await act(async () => {
      firstLoad.resolve(listResult([ACCOUNT], SUMMARY));
    });

    expect(kpiSpinners()).toHaveLength(0);
    SUMMARY_FIGURES.forEach((figure) => expect(screen.getByText(figure)).toBeInTheDocument());
    expect(screen.getByText(ACCOUNT.companyName)).toBeInTheDocument();
  });

  it('shows real zero figures and the empty-table message once loaded with no low-credit accounts', async () => {
    mockFetchPaymentDues.mockResolvedValueOnce(listResult([], ZERO_SUMMARY));

    render(<PaymentDuesDashboard />);

    expect(await screen.findByText(strings.emptyState)).toBeInTheDocument();
    expect(screen.getAllByText('0')).toHaveLength(KPI_CARD_COUNT);
    expect(kpiSpinners()).toHaveLength(0);
  });

  it('shows dashes, not spinners, once the first load has failed', async () => {
    mockFetchPaymentDues.mockResolvedValueOnce(listResult([], null, LOAD_ERROR));

    render(<PaymentDuesDashboard />);

    expect(await screen.findByText(LOAD_ERROR)).toBeInTheDocument();
    expect(screen.getAllByText(EMPTY_VALUE)).toHaveLength(KPI_CARD_COUNT);
    expect(kpiSpinners()).toHaveLength(0);
  });

  it('shows dashes, not spinners, when the request itself throws', async () => {
    mockFetchPaymentDues.mockRejectedValueOnce(new Error(LOAD_ERROR));

    render(<PaymentDuesDashboard />);

    expect(await screen.findByText(LOAD_ERROR)).toBeInTheDocument();
    expect(screen.getAllByText(EMPTY_VALUE)).toHaveLength(KPI_CARD_COUNT);
    expect(kpiSpinners()).toHaveLength(0);
  });

  it('keeps the KPI figures on screen while a filter re-query is in flight', async () => {
    await renderLoaded();

    const refresh = createDeferred<PaymentDuesListResult>();
    mockFetchPaymentDues.mockReturnValueOnce(refresh.promise);
    fireEvent.change(screen.getByLabelText(strings.toolbar.accountTypeFilter), { target: { value: 'buyer' } });

    expect(mockFetchPaymentDues).toHaveBeenLastCalledWith(expect.objectContaining({ accountType: 'buyer' }));
    SUMMARY_FIGURES.forEach((figure) => expect(screen.getByText(figure)).toBeInTheDocument());
    expect(kpiSpinners()).toHaveLength(0);

    await act(async () => {
      refresh.resolve(listResult([ACCOUNT], { ...SUMMARY, totalBuyers: 20 }));
    });

    expect(screen.getByText('20')).toBeInTheDocument();
    expect(kpiSpinners()).toHaveLength(0);
  });

  it('shows a loading state in the history modal until the history arrives, then the real empty state', async () => {
    await renderLoaded();
    const historyLoad = createDeferred<PaymentDuesHistoryResult>();
    mockFetchHistory.mockReturnValueOnce(historyLoad.promise);

    openHistory();

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(HISTORY_LOADING_MESSAGE);
    expect(within(dialog).queryByText(strings.modals.noHistoryFound)).not.toBeInTheDocument();
    expect(mockFetchHistory).toHaveBeenCalledWith(ACCOUNT.accountId);

    await act(async () => {
      historyLoad.resolve({ history: [] });
    });

    expect(within(dialog).getByText(strings.modals.noHistoryFound)).toBeInTheDocument();
    expect(within(dialog).queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  it('hides the previously opened history while the next one loads, then shows the loaded entries', async () => {
    await renderLoaded();
    mockFetchHistory.mockResolvedValueOnce({ history: [HISTORY_ENTRY] });
    openHistory();
    expect(await screen.findByText(HISTORY_ENTRY.message)).toBeInTheDocument();
    // The footer button; the header icon button shares its accessible name.
    fireEvent.click(screen.getByText(strings.modals.close));

    const reopen = createDeferred<PaymentDuesHistoryResult>();
    mockFetchHistory.mockReturnValueOnce(reopen.promise);
    openHistory();

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(HISTORY_LOADING_MESSAGE);
    expect(screen.queryByText(HISTORY_ENTRY.message)).not.toBeInTheDocument();

    await act(async () => {
      reopen.resolve({ history: [HISTORY_ENTRY] });
    });

    expect(screen.getByText(HISTORY_ENTRY.message)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  it('replaces the history loading state with the error when the history request fails', async () => {
    await renderLoaded();
    mockFetchHistory.mockRejectedValueOnce(new Error('offline'));

    openHistory();

    expect(
      await screen.findByText(
        formatString(UI_STRINGS.dataLoad.networkFailed, { resource: UI_STRINGS.dataLoad.resources.paymentDuesHistory })
      )
    ).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.queryByText(strings.modals.noHistoryFound)).not.toBeInTheDocument();
  });
});
