import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import DocumentVaultDashboard from '@/app/category-manager/components/DocumentVaultDashboard';
import { fetchDocuments, fetchDocumentVaultSummary } from '@/lib/documentVaultClient';
import type { DocumentVaultItem, DocumentVaultSummary } from '@/lib/types';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('@/lib/documentVaultClient', () => ({
  fetchDocuments: jest.fn(),
  fetchDocumentVaultSummary: jest.fn(),
  createDocument: jest.fn(),
  updateDocument: jest.fn(),
  deleteDocument: jest.fn(),
}));

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
}));

const mockFetchDocuments = fetchDocuments as jest.MockedFunction<typeof fetchDocuments>;
const mockFetchSummary = fetchDocumentVaultSummary as jest.MockedFunction<typeof fetchDocumentVaultSummary>;

const STAT_IDS = ['stat-total-documents', 'stat-active-documents', 'stat-total-storage', 'stat-categories-count'];

const DOCS: DocumentVaultItem[] = [
  {
    id: 'doc_1',
    documentName: 'Enterprise Sourcing ROI Deck',
    fileName: 'Enterprise_ROI_Deck.pdf',
    fileSize: 1024000,
    mimeType: 'application/pdf',
    category: 'marketing_overview',
    fileUrl: '/documents/Enterprise_ROI_Deck.pdf',
    description: 'Overview of enterprise ROI and savings benchmarks',
    uploadedBy: 'Growth Lead',
    isActive: true,
    createdAt: '2026-02-01T10:00:00Z',
    updatedAt: '2026-02-01T10:00:00Z',
  },
];

const SUMMARY: DocumentVaultSummary = {
  totalDocuments: 7,
  activeDocuments: 4,
  totalSizeBytes: 1536000,
  categoriesCount: 3,
};

const ZERO_SUMMARY: DocumentVaultSummary = {
  totalDocuments: 0,
  activeDocuments: 0,
  totalSizeBytes: 0,
  categoriesCount: 0,
};

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const expectStatValues = (values: string[]) => {
  STAT_IDS.forEach((id, index) => {
    expect(screen.getByTestId(id)).toHaveTextContent(values[index]);
    expect(within(screen.getByTestId(id)).queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });
};

describe('DocumentVaultDashboard loading states', () => {
  beforeEach(() => {
    mockFetchDocuments.mockReset();
    mockFetchSummary.mockReset();
  });

  it('shows a spinner in each count card, not a dash, until the first load finishes', async () => {
    const docsLoad = createDeferred<DocumentVaultItem[]>();
    const summaryLoad = createDeferred<DocumentVaultSummary>();
    mockFetchDocuments.mockReturnValueOnce(docsLoad.promise);
    mockFetchSummary.mockReturnValueOnce(summaryLoad.promise);

    render(<DocumentVaultDashboard />);

    for (const id of STAT_IDS) {
      const stat = screen.getByTestId(id);
      expect(within(stat).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
      expect(stat).not.toHaveTextContent(UI_STRINGS.dataLoad.emptyCell);
    }
    expect(screen.getByTestId('vault-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('vault-empty')).not.toBeInTheDocument();

    await act(async () => {
      docsLoad.resolve(DOCS);
      summaryLoad.resolve(SUMMARY);
    });

    expectStatValues(['7', '4', '1.5 MB', '3']);
    expect(screen.getByText('Enterprise Sourcing ROI Deck')).toBeInTheDocument();
  });

  it('shows real zero counts and the empty state once loaded with no documents', async () => {
    mockFetchDocuments.mockResolvedValueOnce([]);
    mockFetchSummary.mockResolvedValueOnce(ZERO_SUMMARY);

    render(<DocumentVaultDashboard />);

    expect(await screen.findByTestId('vault-empty')).toHaveTextContent(UI_STRINGS.actionCenter.documentVault.table.empty);
    expectStatValues(['0', '0', '0 KB', '0']);
  });

  it('shows dashes rather than spinners once the first load has failed', async () => {
    mockFetchDocuments.mockRejectedValueOnce(new Error('Network offline'));
    mockFetchSummary.mockResolvedValueOnce(SUMMARY);

    render(<DocumentVaultDashboard />);

    expect(await screen.findByTestId('vault-load-error')).toBeInTheDocument();
    for (const id of STAT_IDS) {
      expect(screen.getByTestId(id)).toHaveTextContent(UI_STRINGS.dataLoad.emptyCell);
    }
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('keeps the counts on screen while a filter change reloads the vault', async () => {
    mockFetchDocuments.mockResolvedValueOnce(DOCS);
    mockFetchSummary.mockResolvedValueOnce(SUMMARY);
    render(<DocumentVaultDashboard />);
    expect(await screen.findByText('Enterprise Sourcing ROI Deck')).toBeInTheDocument();
    expectStatValues(['7', '4', '1.5 MB', '3']);

    const docsReload = createDeferred<DocumentVaultItem[]>();
    const summaryReload = createDeferred<DocumentVaultSummary>();
    mockFetchDocuments.mockReturnValueOnce(docsReload.promise);
    mockFetchSummary.mockReturnValueOnce(summaryReload.promise);
    fireEvent.change(screen.getByTestId('vault-category-filter'), { target: { value: 'rate_cards' } });

    expect(mockFetchDocuments).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'rate_cards' }));
    expectStatValues(['7', '4', '1.5 MB', '3']);

    await act(async () => {
      docsReload.resolve([]);
      summaryReload.resolve({ ...SUMMARY, totalDocuments: 8 });
    });

    expect(screen.getByTestId('stat-total-documents')).toHaveTextContent('8');
    expect(await screen.findByTestId('vault-empty')).toHaveTextContent(
      UI_STRINGS.actionCenter.documentVault.table.emptyFiltered
    );
  });
});
