import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import AccountDocumentsTab from '@/app/category-manager/components/AccountDocumentsTab';
import * as accountDocsClient from '@/lib/accountDocumentsClient';
import type { AccountDocument } from '@/lib/types';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';

jest.mock('@/lib/accountDocumentsClient');

type DocumentsResult = Awaited<ReturnType<typeof accountDocsClient.fetchAccountDocuments>>;

const strings = UI_STRINGS.buyerDirectory.dossier.documents;
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
const LOAD_FAILURE = formatString(UI_STRINGS.dataLoad.failedWithStatus, {
  resource: UI_STRINGS.dataLoad.resources.accountDocuments,
  status: 500,
});

const doc = (id: string, documentName: string): AccountDocument => ({
  id,
  accountType: 'buyer',
  accountId: 'buyer-1',
  documentName,
  fileName: `${id}.pdf`,
  fileSize: 2048,
  mimeType: 'application/pdf',
  category: 'GST',
  fileUrl: `/documents/${id}.pdf`,
  description: '',
  uploadedBy: 'Govardhan',
  uploadDate: '2026-05-15T10:00:00.000Z',
  isActive: true,
});

const DOCUMENTS = [doc('doc-a', 'GST Registration Certificate'), doc('doc-b', 'PAN Card Copy')];

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** The "Total Documents: n" line in the filter bar. */
const countArea = (): HTMLElement => screen.getByText(`${strings.totalDocuments}:`);

const renderTab = () =>
  render(<AccountDocumentsTab accountType="buyer" accountId="buyer-1" accountName="Veera Babu Buyer Org" />);

describe('AccountDocumentsTab loading states', () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    fetchSpy = jest.spyOn(accountDocsClient, 'fetchAccountDocuments');
  });

  it('shows a spinner for the document count, not a dash, while the list loads', async () => {
    const firstLoad = createDeferred<DocumentsResult>();
    fetchSpy.mockReturnValueOnce(firstLoad.promise);

    renderTab();

    expect(within(countArea()).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(countArea()).queryByText(EMPTY_VALUE)).not.toBeInTheDocument();
    expect(screen.getByText(strings.loadingDocuments)).toBeInTheDocument();
    expect(screen.queryByText(strings.noDocuments)).not.toBeInTheDocument();

    await act(async () => {
      firstLoad.resolve({ documents: DOCUMENTS });
    });

    expect(within(countArea()).getByText(String(DOCUMENTS.length))).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    expect(screen.getByText('PAN Card Copy')).toBeInTheDocument();
  });

  it('shows a real zero count and the empty state once loaded with no documents', async () => {
    fetchSpy.mockResolvedValueOnce({ documents: [] });

    renderTab();

    expect(await screen.findByText(strings.noDocuments)).toBeInTheDocument();
    expect(within(countArea()).getByText('0')).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('keeps the dash, not a spinner, when the list could not be loaded', async () => {
    fetchSpy.mockResolvedValueOnce({ documents: [], error: LOAD_FAILURE });

    renderTab();

    expect(await screen.findByText(LOAD_FAILURE)).toBeInTheDocument();
    expect(within(countArea()).getByText(EMPTY_VALUE)).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('shows the spinner again while a search re-queries the list, then the new count', async () => {
    fetchSpy.mockResolvedValueOnce({ documents: DOCUMENTS });
    renderTab();
    expect(await screen.findByText('PAN Card Copy')).toBeInTheDocument();

    const searchLoad = createDeferred<DocumentsResult>();
    fetchSpy.mockReturnValueOnce(searchLoad.promise);
    fireEvent.change(screen.getByPlaceholderText(strings.searchPlaceholder), { target: { value: 'PAN' } });

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenLastCalledWith('buyer', 'buyer-1', expect.objectContaining({ search: 'PAN' }));
    });
    expect(within(countArea()).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();

    await act(async () => {
      searchLoad.resolve({ documents: [DOCUMENTS[1]] });
    });

    expect(within(countArea()).getByText('1')).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });
});
