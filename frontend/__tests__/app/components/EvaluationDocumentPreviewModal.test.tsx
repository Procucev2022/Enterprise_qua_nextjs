import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import EvaluationDocumentPreviewModal from '@/app/components/EvaluationDocumentPreviewModal';

describe('EvaluationDocumentPreviewModal', () => {
  it('renders nothing when closed', () => {
    const { container } = render(
      <EvaluationDocumentPreviewModal
        isOpen={false}
        onClose={jest.fn()}
        filename="test.pdf"
        contentType="application/pdf"
        blobUrl="blob:x"
      />
    );
    expect(container.firstChild).toBeNull();
  });

  it('covers loading, error, empty blobUrl, empty filename/contentType fallbacks, PDF-by-extension, image, and unsupported types', () => {
    const onClose = jest.fn();

    // 1. Loading with empty filename & contentType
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
    expect(screen.getByText(/Loading document preview/i)).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Document Preview' })).toBeInTheDocument();

    // 2. Error state
    rerender(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename=""
        contentType=""
        blobUrl={null}
        loading={false}
        error="Access denied"
      />
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Access denied');

    // 3. !blobUrl fallback (no loading, no error, no blobUrl)
    rerender(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename="missing.pdf"
        contentType="application/pdf"
        blobUrl={null}
      />
    );
    expect(screen.getByText(/Inline preview is not available/i)).toBeInTheDocument();

    // 4. PDF detected by .pdf extension when contentType is octet-stream
    rerender(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename="scan.PDF"
        contentType="application/octet-stream"
        blobUrl="blob:pdf-ext"
      />
    );
    expect(screen.getByTestId('buyer-doc-preview-iframe')).toHaveAttribute(
      'src',
      'blob:pdf-ext#toolbar=0&navpanes=0&scrollbar=1'
    );

    // 5. Image with empty filename fallback
    rerender(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename=""
        contentType="image/jpeg"
        blobUrl="blob:img-1"
      />
    );
    const img = screen.getByTestId('buyer-doc-preview-image');
    expect(img).toHaveAttribute('alt', 'Document Preview');
    fireEvent.contextMenu(img);

    // 6. PDF with empty filename but application/pdf contentType
    rerender(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename=""
        contentType="application/pdf; charset=utf-8"
        blobUrl="blob:pdf-mime"
      />
    );
    expect(screen.getByTestId('buyer-doc-preview-iframe')).toHaveAttribute('title', 'PDF Preview');

    // 7. Unsupported file type + close
    rerender(
      <EvaluationDocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        filename="sheet.xlsx"
        contentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        blobUrl="blob:xlsx-1"
      />
    );
    expect(screen.getByTestId('buyer-doc-preview-unsupported')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Close/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
