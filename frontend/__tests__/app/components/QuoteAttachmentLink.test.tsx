import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import QuoteAttachmentLink from '@/app/components/QuoteAttachmentLink';
import { downloadQuoteAttachment, fetchQuoteAttachmentBlob } from '@/lib/rfqClient';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('@/lib/rfqClient', () => ({
  downloadQuoteAttachment: jest.fn(),
  fetchQuoteAttachmentBlob: jest.fn(),
}));

const mockedDownload = jest.mocked(downloadQuoteAttachment);
const mockedFetchBlob = jest.mocked(fetchQuoteAttachmentBlob);
const attachment = {
  id: 'attachment-1',
  fileName: 'vendor-quote.pdf',
  mimeType: 'application/pdf',
  size: 128,
  uploadedAt: '2026-10-10T00:00:00Z',
};

describe('QuoteAttachmentLink', () => {
  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('downloads the attachment and revokes its object URL when unmounted', async () => {
    const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    mockedDownload.mockResolvedValue({ success: true, url: 'blob:vendor-quote' });
    const { unmount } = render(<QuoteAttachmentLink rfqId="RFQ-1" attachment={attachment} />);

    fireEvent.click(screen.getByRole('button', { name: 'vendor-quote.pdf' }));

    const link = await screen.findByRole('link', { name: 'vendor-quote.pdf' });
    expect(link).toHaveAttribute('href', 'blob:vendor-quote');
    expect(link).toHaveAttribute('download', 'vendor-quote.pdf');
    expect(mockedDownload).toHaveBeenCalledWith('RFQ-1', attachment);

    unmount();
    expect(revoke).toHaveBeenCalledWith('blob:vendor-quote');
  });

  it('opens an inline preview modal via View button and closes cleanly', async () => {
    const createUrl = jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:inline-preview');
    const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const pdfBlob = new Blob(['%PDF-1.4'], { type: 'application/pdf' });
    mockedFetchBlob.mockResolvedValue({ success: true, blob: pdfBlob });

    render(<QuoteAttachmentLink rfqId="RFQ-1" attachment={attachment} />);

    fireEvent.click(screen.getByRole('button', { name: 'Open vendor-quote.pdf document preview' }));

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(mockedFetchBlob).toHaveBeenCalledWith('RFQ-1', attachment, { inline: true });
    expect(createUrl).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.rfqDetails.attachmentCloseAction }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(revoke).toHaveBeenCalledWith('blob:inline-preview');
  });

  it('shows preview error and retries when View fails initially', async () => {
    const createUrl = jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:retry-preview');
    jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    mockedFetchBlob
      .mockResolvedValueOnce({ success: false, error: 'Sealing window active' })
      .mockResolvedValueOnce({ success: true, blob: new Blob(['hello'], { type: 'text/plain' }) });

    render(<QuoteAttachmentLink rfqId="RFQ-1" attachment={{ ...attachment, mimeType: 'text/plain', fileName: 'notes.txt' }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Open notes.txt document preview' }));
    expect(await screen.findByText('Sealing window active')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.rfqDetails.attachmentRetryAction }));
    await waitFor(() => expect(mockedFetchBlob).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(createUrl).toHaveBeenCalled());
  });

  it('parses and previews .eml email quote attachments inline', async () => {
    jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:eml-preview');
    jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const emlContent = 'From: vendor@example.com\r\nTo: gmtrfq@example.com\r\nSubject: Quotation\r\n\r\nUnit price INR 500.';
    const emlBlob = {
      type: 'message/rfc822',
      text: async () => emlContent,
    } as unknown as Blob;
    mockedFetchBlob.mockResolvedValue({ success: true, blob: emlBlob, contentType: 'message/rfc822' });

    render(
      <QuoteAttachmentLink
        rfqId="RFQ-EML"
        attachment={{ ...attachment, fileName: 'vendor-reply.eml', mimeType: 'message/rfc822' }}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open vendor-reply.eml document preview' }));
    expect(await screen.findByText('Unit price INR 500.')).toBeInTheDocument();
  });

  it('handles legacy attachment metadata defaults, generic preview errors, and closing while loading', async () => {
    const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:retry-ok');

    // Legacy attachment with no fileName, mimeType, size, or uploadedAt uses safe fallbacks
    let resolvePending!: (val: { success: boolean; blob?: Blob; contentType?: string | null; error?: string }) => void;
    mockedFetchBlob
      .mockReturnValueOnce(new Promise((resolve) => { resolvePending = resolve; }))
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValueOnce({ success: true, blob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }), contentType: 'application/pdf' });

    const { rerender } = render(
      <QuoteAttachmentLink
        rfqId="RFQ-LEGACY"
        attachment={{ id: 'att-legacy', fileName: '', name: 'legacy-quote.pdf', mimeType: '', size: 0, uploadedAt: '' }}
      />
    );

    // Trigger View, then close modal before async fetch settles (exercises stale requestId guard + revoke on retry)
    fireEvent.click(screen.getByRole('button', { name: 'Open legacy-quote.pdf document preview' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.rfqDetails.attachmentCloseAction }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    resolvePending({ success: true, blob: new Blob(['late'], { type: 'application/pdf' }) });
    await waitFor(() => expect(mockedFetchBlob).toHaveBeenCalledTimes(1));

    // Re-render with omitted name/fields to cover default fileName fallback + generic error fallback
    rerender(
      <QuoteAttachmentLink
        rfqId="RFQ-LEGACY"
        attachment={{ id: 'att-anon', fileName: '', mimeType: undefined as unknown as string, size: undefined as unknown as number, uploadedAt: undefined as unknown as string }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: `Open ${UI_STRINGS.rfqDetails.quoteAttachmentDefaultName} document preview` }));
    expect(await screen.findByText(UI_STRINGS.rfqDetails.attachmentLoadFailed)).toBeInTheDocument();

    // Retry succeeds and renders ready preview
    fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.rfqDetails.attachmentRetryAction }));
    await waitFor(() => expect(mockedFetchBlob).toHaveBeenCalledTimes(3));
    expect(revoke).not.toHaveBeenCalledWith('stale');
  });

  it('shows a static badge without buttons when rfqId or attachment id is absent', () => {
    render(<QuoteAttachmentLink rfqId="" attachment={{ ...attachment, id: '' }} />);
    expect(screen.getByText('vendor-quote.pdf')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows the server error when the download cannot be prepared', async () => {
    mockedDownload.mockResolvedValue({ success: false, error: 'The quote has expired.' });
    render(<QuoteAttachmentLink rfqId="RFQ-2" attachment={attachment} />);

    fireEvent.click(screen.getByRole('button', { name: 'vendor-quote.pdf' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('The quote has expired.');
    expect(screen.getByRole('button', { name: 'vendor-quote.pdf' })).toBeEnabled();
  });

  it('disables the button while a download is in progress and uses the fallback error', async () => {
    let finishDownload!: (value: { success: boolean; error?: string }) => void;
    mockedDownload.mockReturnValue(new Promise((resolve) => {
      finishDownload = resolve;
    }));
    render(<QuoteAttachmentLink rfqId="RFQ-3" attachment={attachment} />);

    fireEvent.click(screen.getByRole('button', { name: 'vendor-quote.pdf' }));

    expect(screen.getByRole('button', { name: 'Preparing…' })).toBeDisabled();
    finishDownload({ success: false });
    await waitFor(() => expect(screen.getByRole('button', { name: 'vendor-quote.pdf' })).toBeEnabled());
    expect(screen.getByRole('alert')).toHaveTextContent('Download unavailable.');
  });
});
