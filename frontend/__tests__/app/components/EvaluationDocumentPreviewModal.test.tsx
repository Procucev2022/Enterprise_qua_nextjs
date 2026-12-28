import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import EvaluationDocumentPreviewModal from '@/app/components/EvaluationDocumentPreviewModal';
import { UI_STRINGS } from '@/lib/uiStrings';

const SUMMARY = UI_STRINGS.vendorEvaluationSummary;

describe('EvaluationDocumentPreviewModal', () => {
  it('renders nothing when closed', () => {
    const { container } = render(
      <EvaluationDocumentPreviewModal
        isOpen={false}
        onClose={jest.fn()}
        filename="iso.pdf"
        contentType="application/pdf"
        blobUrl="blob:1"
      />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders loading, error, and missing blobUrl states', () => {
    const onClose = jest.fn();
    const { rerender } = render(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename=""
        contentType=""
        blobUrl={null}
        loading={true}
      />
    );
    expect(screen.getByText(SUMMARY.previewLoading)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-label', 'Document Preview');
    expect(screen.getByText('Document')).toBeInTheDocument();

    rerender(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename="report.pdf"
        contentType="application/pdf"
        blobUrl={null}
        loading={false}
        error="Failed to load file"
      />
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to load file');

    rerender(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename="report.pdf"
        contentType="application/pdf"
        blobUrl={null}
      />
    );
    expect(screen.getByText(SUMMARY.previewUnsupportedType)).toBeInTheDocument();
  });

  it('renders PDF iframe, image preview with context menu blocked, and unsupported fallback, and handles close/backdrop clicks', () => {
    const onClose = jest.fn();
    const { rerender } = render(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename=""
        contentType="application/pdf; charset=utf-8"
        blobUrl="blob:pdf-1"
      />
    );
    const iframe = screen.getByTestId('buyer-doc-preview-iframe');
    expect(iframe).toHaveAttribute('src', 'blob:pdf-1#toolbar=0&navpanes=0&scrollbar=1');
    expect(iframe).toHaveAttribute('title', 'PDF Preview');

    // Stop propagation inside dialog
    fireEvent.click(screen.getByTestId('buyer-doc-preview-modal'));
    expect(onClose).not.toHaveBeenCalled();

    // Backdrop closes modal
    fireEvent.click(screen.getByTestId('buyer-doc-preview-modal-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Close button closes modal
    fireEvent.click(screen.getByRole('button', { name: SUMMARY.previewModalClose }));
    expect(onClose).toHaveBeenCalledTimes(2);

    // .pdf filename fallback when contentType is empty
    rerender(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename="cert.PDF"
        contentType=""
        blobUrl="blob:pdf-2"
      />
    );
    expect(screen.getByTestId('buyer-doc-preview-iframe')).toHaveAttribute('title', 'cert.PDF');

    // Image preview prevents context menu
    rerender(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename="photo.png"
        contentType="image/png"
        blobUrl="blob:img-1"
      />
    );
    const img = screen.getByTestId('buyer-doc-preview-image');
    expect(img).toHaveAttribute('src', 'blob:img-1');
    const ctxEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    img.dispatchEvent(ctxEvent);
    expect(ctxEvent.defaultPrevented).toBe(true);

    rerender(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename=""
        contentType="image/jpeg"
        blobUrl="blob:img-2"
      />
    );
    expect(screen.getByTestId('buyer-doc-preview-image')).toHaveAttribute('alt', 'Document Preview');

    // Unsupported file type
    rerender(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename="archive.zip"
        contentType="application/zip"
        blobUrl="blob:zip-1"
      />
    );
    expect(screen.getByTestId('buyer-doc-preview-unsupported')).toHaveTextContent(SUMMARY.previewUnsupportedType);
  });
});
