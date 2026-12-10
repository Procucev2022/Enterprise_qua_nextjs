import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import VendorEvaluationSummary from '@/app/buyer/vendor-evaluation-summary';
import { useApp } from '@/lib/store';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import type { VendorEntry, VendorEvaluationRecord } from '@/lib/types';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

const LOADING = UI_STRINGS.loadingStates;
const SUMMARY = UI_STRINGS.vendorEvaluationSummary;

function moduleScore(weightedScore: number) {
  return { score: weightedScore * 4, maxScore: 100, weight: 0, weightedScore, remarks: 'On record.' };
}

function buildRecord(overrides: Partial<VendorEvaluationRecord> = {}): VendorEvaluationRecord {
  return {
    id: 'eval-load-1',
    vendorId: 'VN-LOAD-1',
    vendorName: 'Kirloskar Pumps Ltd.',
    contactPerson: 'Meera Joshi',
    email: 'meera@kirloskar.test',
    phone: '+91 90000 00009',
    category: 'Mechanical',
    submissionDate: '2026-03-02',
    status: 'PREFERRED ENTERPRISE SUPPLIER',
    overallScore: 91,
    moduleScores: {
      commercial: moduleScore(23),
      technical: moduleScore(14),
      quality: moduleScore(18),
      delivery: moduleScore(18),
      financial: moduleScore(9),
      governance: moduleScore(9),
    },
    documents: [],
    questionBreakdown: [],
    systemAction: 'Full Qualification Approved',
    ...overrides,
  };
}

function buildVendor(overrides: Partial<VendorEntry> = {}): VendorEntry {
  return {
    id: 'v-network-load',
    name: 'Network Only Supplier',
    contactPerson: 'Network Contact',
    phone: '',
    email: 'network@supplier.test',
    majorCategory: 'Electrical',
    minorCategories: [],
    location: '',
    rating: 0,
    source: 'procucev_network',
    ...overrides,
  };
}

describe('VendorEvaluationSummary loading states', () => {
  const mockStore = (overrides: Record<string, unknown> = {}) => {
    (useApp as jest.Mock).mockReturnValue({
      buyerVendors: [],
      vendorEvaluations: [],
      setActiveEvaluationRecord: jest.fn(),
      showToast: jest.fn(),
      refreshFromDB: jest.fn(),
      isLoadingDB: false,
      dbConnected: true,
      ...overrides,
    });
  };

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('with no supplier to show', () => {
    it('shows the evaluations loading state while the reference data loads, and keeps the back action', () => {
      const onBack = jest.fn();
      mockStore({ isLoadingDB: true, dbConnected: false });
      render(<VendorEvaluationSummary onBack={onBack} />);

      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.evaluations);
      expect(screen.queryByText(SUMMARY.noEvaluationTitle)).not.toBeInTheDocument();
      expect(screen.queryByText(SUMMARY.loadFailedTitle)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: SUMMARY.backAction }));
      expect(onBack).toHaveBeenCalledTimes(1);
    });

    it('treats a store with no evaluation list yet as still loading', () => {
      mockStore({ isLoadingDB: true, vendorEvaluations: undefined });
      render(<VendorEvaluationSummary />);

      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.evaluations);
    });

    it('shows the real empty state once the reference data has loaded with nothing evaluated', () => {
      mockStore();
      render(<VendorEvaluationSummary />);

      expect(screen.getByText(SUMMARY.noEvaluationTitle)).toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    });

    it('keeps the empty state on screen while suppliers already listed are refreshed', () => {
      mockStore({ isLoadingDB: true, buyerVendors: [buildVendor()] });
      render(<VendorEvaluationSummary />);

      expect(screen.getByText(SUMMARY.noEvaluationTitle)).toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    });
  });

  describe('supplier picker for an opened evaluation record', () => {
    const openPicker = () => fireEvent.click(screen.getByLabelText(SUMMARY.pickerAriaLabel));
    const searchPicker = (query: string) =>
      fireEvent.change(screen.getByPlaceholderText(SUMMARY.searchPlaceholder), { target: { value: query } });

    it('shows spinners for the supplier counts and a loading list while the suppliers load', () => {
      mockStore({ isLoadingDB: true });
      render(<VendorEvaluationSummary evaluationRecord={buildRecord()} />);

      // The opened record still shows in full.
      expect(screen.getByText('91%')).toBeInTheDocument();
      openPicker();

      const counts = screen.getAllByRole('img', { name: LOADING.messages.vendors });
      expect(counts).toHaveLength(2);
      expect(screen.queryByText(formatString(SUMMARY.foundOne, { count: 1 }))).not.toBeInTheDocument();

      searchPicker('no such supplier');
      const list = screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state);
      expect(within(list).getByText(LOADING.messages.vendors)).toBeInTheDocument();
      expect(screen.queryByText(formatString(SUMMARY.noSearchMatch, { query: 'no such supplier' }))).not.toBeInTheDocument();
    });

    it('shows the supplier counts and the no-match message once the suppliers have loaded', () => {
      mockStore();
      render(<VendorEvaluationSummary evaluationRecord={buildRecord()} />);
      openPicker();

      expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
      expect(screen.getByText(formatString(SUMMARY.foundOne, { count: 1 }))).toBeInTheDocument();

      searchPicker('no such supplier');
      expect(screen.getByText(formatString(SUMMARY.noSearchMatch, { query: 'no such supplier' }))).toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    });
  });
});
