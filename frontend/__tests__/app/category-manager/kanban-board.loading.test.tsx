import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import KanbanBoard from '@/app/category-manager/kanban-board';
import * as storeModule from '@/lib/store';
import type { RFQItem } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

// Same setup as kanban-boardCoverage.test.tsx: the store returns a plain object and the
// dialogs the board opens are stubbed out.
jest.mock('@/lib/store');
jest.mock('@/app/buyer/RFQEditModal', () => ({ RFQEditModal: jest.fn(() => null) }));
jest.mock('@/app/components/Modals', () => ({
  MultiChannelChaserModal: jest.fn(() => null),
  VendorSurveyModal: jest.fn(() => null),
  RFQFollowUpDeepDiveModal: jest.fn(() => null),
}));

const KANBAN = UI_STRINGS.categoryManagerKanban;
const LOADING = UI_STRINGS.loadingStates;
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
// Copy the component writes inline rather than reading from UI_STRINGS.
const SUMMARY_LABELS = ['RFQs In Pipeline', 'Quotes Received', 'Vendor Response Rate', 'Total Invites', 'Awaiting Quotes'];
const EMPTY_COLUMN_MESSAGES = [
  'No RFQs currently at the OCR/parsing stage.',
  'No RFQs currently awaiting vendor quotes.',
  'No RFQs currently in evaluation or scored.',
];
const NO_SUMMARY_MATCHES = 'No RFQs found matching this criteria.';
const BATCH_BUTTON = /Batch Multi-Channel Chaser/i;

function makeRfq(overrides: Partial<RFQItem> = {}): RFQItem {
  return {
    id: 'loading-pipeline-rfq',
    rfqNumber: 'RFQ-LOADING-PIPELINE',
    title: 'Loading Pipeline Requirement',
    category: 'Civil Works',
    sourcingMode: 'mode_1',
    status: 'Quotes Pending',
    quotesCount: 2,
    targetDeliveryDate: '2026-12-01',
    createdAt: '2026-06-01',
    budget: 10000,
    extractedEntities: [],
    quotes: [],
    chasingActive: true,
    ...overrides,
  };
}

function mockApp(rfqs: RFQItem[], overrides: Record<string, unknown> = {}) {
  const showToast = jest.fn();
  (storeModule.useApp as jest.Mock).mockReturnValue({
    rfqs,
    triggerBatchChannelChaser: jest.fn(),
    showToast,
    setSelectedRFQForMatrix: jest.fn(),
    updateRFQ: jest.fn(),
    deepDiveModalOpen: false,
    setDeepDiveModalOpen: jest.fn(),
    selectedRFQForDeepDive: null,
    ...overrides,
  });
  return { showToast };
}

function summaryCard(label: string): HTMLElement {
  return screen.getByText(label).closest('button') as HTMLElement;
}

describe('KanbanBoard loading states', () => {
  beforeEach(() => jest.clearAllMocks());

  it('shows spinners in the summary strip and column counts, and loading states in the columns, while RFQs first load', () => {
    const { showToast } = mockApp([], { isLoadingRFQs: true });
    render(<KanbanBoard />);

    SUMMARY_LABELS.forEach((label) => {
      // The figure and its hint badge both wait for the RFQs.
      expect(within(summaryCard(label)).getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(2);
    });
    expect(screen.queryByText(/^0 /)).not.toBeInTheDocument();
    expect(screen.queryAllByText(EMPTY_VALUE)).toHaveLength(0);
    expect(screen.queryByText('No vendors invited yet')).not.toBeInTheDocument();

    // Column headings and the chasing counter show a spinner in place of a zero count.
    expect(screen.queryByText(/\(0\)/)).not.toBeInTheDocument();
    const parsingHeading = screen.getByRole('heading', { name: /Ingested \/ Parsing/ });
    expect(within(parsingHeading).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(screen.getByText('chasing')).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(screen.queryByText('0 chasing')).not.toBeInTheDocument();

    // Each column shows the loading state instead of its "no RFQs" message.
    const columnStates = screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.state);
    expect(columnStates).toHaveLength(3);
    columnStates.forEach((state) => expect(state).toHaveTextContent(LOADING.messages.rfqs));
    EMPTY_COLUMN_MESSAGES.forEach((message) => expect(screen.queryByText(message)).not.toBeInTheDocument());

    // The batch chaser cannot report "no pending RFQs" before they are known.
    const batchButton = screen.getByRole('button', { name: BATCH_BUTTON });
    expect(batchButton).toBeDisabled();
    expect(within(batchButton).getByRole('img', { name: LOADING.value })).toBeInTheDocument();
    fireEvent.click(batchButton);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('shows the loading state, not "no matches", in a summary list opened before the RFQs load', () => {
    mockApp([], { isLoadingRFQs: true });
    render(<KanbanBoard />);

    fireEvent.click(summaryCard('RFQs In Pipeline'));

    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.rfqs);
    expect(dialog.queryByText(NO_SUMMARY_MATCHES)).not.toBeInTheDocument();
  });

  it('shows the real empty board once loading has finished with no RFQs', () => {
    const { showToast } = mockApp([], { isLoadingRFQs: false });
    render(<KanbanBoard />);

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(within(summaryCard('RFQs In Pipeline')).getByText('0 Total')).toBeInTheDocument();
    expect(within(summaryCard('Vendor Response Rate')).getByText('No vendors invited yet')).toBeInTheDocument();
    EMPTY_COLUMN_MESSAGES.forEach((message) => expect(screen.getByText(message)).toBeInTheDocument());
    expect(screen.getByText('0 chasing')).toBeInTheDocument();

    const batchButton = screen.getByRole('button', { name: /Batch Multi-Channel Chaser \(0\)/i });
    expect(batchButton).toBeEnabled();
    fireEvent.click(batchButton);
    expect(showToast).toHaveBeenCalledWith(KANBAN.noPendingBatchTitle, KANBAN.noPendingBatchMessage, 'info');

    fireEvent.click(summaryCard('Awaiting Quotes'));
    expect(within(screen.getByRole('dialog')).getByText(NO_SUMMARY_MATCHES)).toBeInTheDocument();
  });

  it('shows the loaded figures and cards with no spinner, including while the bootstrap re-fetches', () => {
    mockApp([makeRfq()], { isLoadingRFQs: false, isLoadingDB: true });
    render(<KanbanBoard />);

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(within(summaryCard('RFQs In Pipeline')).getByText('1 Total')).toBeInTheDocument();
    expect(within(summaryCard('Quotes Received')).getByText('2 Total')).toBeInTheDocument();
    expect(screen.getByText('1 chasing')).toBeInTheDocument();
    expect(screen.getByText('Loading Pipeline Requirement')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Batch Multi-Channel Chaser \(1\)/i })).toBeEnabled();

    fireEvent.click(summaryCard('RFQs In Pipeline'));
    expect(within(screen.getByRole('dialog')).getByText('RFQ-LOADING-PIPELINE')).toBeInTheDocument();
  });
});
