import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import VendorEvaluation360Dashboard from '@/app/category-manager/components/VendorEvaluation360Dashboard';
import * as client from '@/lib/vendorEvaluation360Client';
import type { VendorEvaluation360Record, VendorEvaluation360Summary } from '@/lib/types';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';

jest.mock('@/lib/vendorEvaluation360Client', () => {
  const actual = jest.requireActual('@/lib/vendorEvaluation360Client');
  return {
    ...actual,
    fetchVendorEvaluation360Requests: jest.fn(),
    exportVendorEvaluation360Csv: jest.fn(),
    exportBatchDocumentCsv: jest.fn(),
  };
});

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
}));

type Eval360Result = Awaited<ReturnType<typeof client.fetchVendorEvaluation360Requests>>;

const mockFetch = client.fetchVendorEvaluation360Requests as jest.MockedFunction<
  typeof client.fetchVendorEvaluation360Requests
>;

const strings = UI_STRINGS.actionCenter.vendorEvaluation360;
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
const KPI_CARD_IDS = [
  'card-eval360-total',
  'card-eval360-completed',
  'card-eval360-pending',
  'card-eval360-docs',
  'card-eval360-avg-score',
];
// Five KPI figures and the record count in the table footer.
const FIRST_LOAD_SPINNERS = KPI_CARD_IDS.length + 1;

const record = (id: string, vendorName: string, hasEvaluation: boolean): VendorEvaluation360Record => ({
  id,
  vendorId: `v-${id}`,
  vendorCode: null,
  vendorName,
  contactPerson: null,
  vendorEmail: `${id}@vendor.test`,
  vendorPhone: null,
  majorCategory: 'Chemicals',
  minorCategories: [],
  gstin: null,
  city: null,
  state: null,
  pincode: null,
  location: null,
  rating: null,
  vendorSource: null,
  vendorStatus: null,
  buyerId: 'buyer-9',
  buyerName: 'Suresh Menon',
  buyerCompanyName: 'Reliance Industries',
  buyerEmail: 'suresh@reliance.test',
  buyerPhone: null,
  evaluationNotes: null,
  hasEvaluation,
  evaluationStatus: hasEvaluation ? 'COMPLETED' : 'PENDING',
  evaluationGradeStatus: null,
  overallScore: null,
  evaluation: null,
  documents: [],
  documentsCount: 0,
  requestedAt: '2026-11-25T09:00:00.000Z',
  evaluatedAt: null,
  vendorCreatedAt: null,
  latestActivityAt: '2026-11-25T09:00:00.000Z',
});

const RECORDS = [record('r1', 'Orchid Polymers Ltd', true), record('r2', 'Saffron Alloys Pvt Ltd', false)];

// Distinct figures, so each KPI card can be checked by its value.
const SUMMARY: VendorEvaluation360Summary = { total: 7, completed: 4, pending: 3, withDocuments: 2, avgScore: 86 };
const SUMMARY_FIGURES: Record<string, string> = {
  'card-eval360-total': '7',
  'card-eval360-completed': '4',
  'card-eval360-pending': '3',
  'card-eval360-docs': '2',
  'card-eval360-avg-score': '86%',
};

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const valueSpinners = (): HTMLElement[] => screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value);
const showingRecords = (showing: number, total: number): string =>
  formatString(strings.table.showingRecords, { showing, total });

const expectSummaryFigures = (): void => {
  KPI_CARD_IDS.forEach((id) => {
    expect(within(screen.getByTestId(id)).getByText(SUMMARY_FIGURES[id])).toBeInTheDocument();
  });
};

describe('VendorEvaluation360Dashboard loading states', () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it('shows spinners in the KPI cards and the record count, not dashes or zeros, until the first load finishes', async () => {
    const firstLoad = createDeferred<Eval360Result>();
    mockFetch.mockReturnValueOnce(firstLoad.promise);

    render(<VendorEvaluation360Dashboard />);

    KPI_CARD_IDS.forEach((id) => {
      expect(within(screen.getByTestId(id)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    });
    expect(valueSpinners()).toHaveLength(FIRST_LOAD_SPINNERS);
    expect(screen.queryByText(EMPTY_VALUE)).not.toBeInTheDocument();
    expect(screen.queryByText(showingRecords(0, 0))).not.toBeInTheDocument();
    expect(screen.getByText(strings.table.loading)).toBeInTheDocument();
    expect(screen.queryByText(strings.table.empty)).not.toBeInTheDocument();

    await act(async () => {
      firstLoad.resolve({ records: RECORDS, summary: SUMMARY });
    });

    expect(valueSpinners()).toHaveLength(0);
    expectSummaryFigures();
    expect(screen.getByText(showingRecords(2, 2))).toBeInTheDocument();
    expect(screen.getByText('Orchid Polymers Ltd')).toBeInTheDocument();
  });

  it('shows real zero figures, the not-reported average and the empty table once loaded with no requests', async () => {
    mockFetch.mockResolvedValueOnce({
      records: [],
      summary: { total: 0, completed: 0, pending: 0, withDocuments: 0, avgScore: null },
    });

    render(<VendorEvaluation360Dashboard />);

    expect(await screen.findByText(strings.table.empty)).toBeInTheDocument();
    KPI_CARD_IDS.slice(0, 4).forEach((id) => {
      expect(within(screen.getByTestId(id)).getByText('0')).toBeInTheDocument();
    });
    expect(within(screen.getByTestId('card-eval360-avg-score')).getByText(EMPTY_VALUE)).toBeInTheDocument();
    expect(screen.getByText(showingRecords(0, 0))).toBeInTheDocument();
    expect(valueSpinners()).toHaveLength(0);
  });

  it('shows dashes, not spinners, once the first load has failed', async () => {
    mockFetch.mockResolvedValueOnce({ records: [], summary: null, error: 'Unable to reach evaluation service' });

    render(<VendorEvaluation360Dashboard />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to reach evaluation service');
    KPI_CARD_IDS.forEach((id) => {
      expect(within(screen.getByTestId(id)).getByText(EMPTY_VALUE)).toBeInTheDocument();
    });
    expect(valueSpinners()).toHaveLength(0);
  });

  it('keeps the KPI figures and rows on screen while the refresh button reloads them', async () => {
    mockFetch.mockResolvedValueOnce({ records: RECORDS, summary: SUMMARY });
    render(<VendorEvaluation360Dashboard />);
    expect(await screen.findByText('Orchid Polymers Ltd')).toBeInTheDocument();

    const refresh = createDeferred<Eval360Result>();
    mockFetch.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByTestId('eval360-refresh-btn'));

    expect(screen.getByTestId('eval360-refresh-btn')).toBeDisabled();
    expect(valueSpinners()).toHaveLength(0);
    expectSummaryFigures();
    expect(screen.getByText('Saffron Alloys Pvt Ltd')).toBeInTheDocument();

    await act(async () => {
      refresh.resolve({ records: RECORDS, summary: { ...SUMMARY, total: 8 } });
    });

    expect(within(screen.getByTestId('card-eval360-total')).getByText('8')).toBeInTheDocument();
    expect(screen.getByTestId('eval360-refresh-btn')).toBeEnabled();
    expect(valueSpinners()).toHaveLength(0);
  });
});
