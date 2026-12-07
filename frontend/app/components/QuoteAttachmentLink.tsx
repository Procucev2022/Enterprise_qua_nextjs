'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Paperclip } from 'lucide-react';
import AttachmentPreviewModal from '@/app/components/AttachmentPreviewModal';
import { normalizeAttachmentBlob, parseEmlContent, readBlobAsText } from '@/lib/attachmentPreview';
import { downloadQuoteAttachment, fetchQuoteAttachmentBlob } from '@/lib/rfqClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type { AttachmentPreviewState, ParsedEmlPreview, RFQAttachment, RFQQuoteAttachment } from '@/lib/types';

const DETAILS = UI_STRINGS.rfqDetails;

type QuoteAttachmentWithLegacyName = RFQQuoteAttachment & { name?: string };

export default function QuoteAttachmentLink({
  rfqId,
  attachment,
}: {
  rfqId: string;
  attachment: QuoteAttachmentWithLegacyName;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<AttachmentPreviewState | null>(null);
  const previewObjectUrlRef = useRef<string | null>(null);
  const previewRequestIdRef = useRef(0);

  const displayFileName = attachment.fileName || attachment.name || DETAILS.quoteAttachmentDefaultName;
  const normalizedFile: RFQAttachment = {
    id: attachment.id || '',
    fileName: displayFileName,
    mimeType: attachment.mimeType || '',
    size: Number(attachment.size) || 0,
    uploadedAt: attachment.uploadedAt || '',
  };
  const canFetch = Boolean(rfqId && attachment.id);

  const revokePreviewUrl = useCallback(() => {
    if (previewObjectUrlRef.current) {
      URL.revokeObjectURL(previewObjectUrlRef.current);
      previewObjectUrlRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    if (url) URL.revokeObjectURL(url);
  }, [url]);

  useEffect(() => () => {
    revokePreviewUrl();
  }, [revokePreviewUrl]);

  const closePreview = useCallback(() => {
    previewRequestIdRef.current += 1;
    revokePreviewUrl();
    setPreview(null);
  }, [revokePreviewUrl]);

  const prepareDownload = async () => {
    if (!canFetch) return;
    setBusy(true);
    setError('');
    const result = await downloadQuoteAttachment(rfqId, normalizedFile);
    setBusy(false);
    if (!result.success || !result.url) {
      setError(result.error || DETAILS.quoteAttachmentDownloadUnavailable);
      return;
    }
    setUrl(result.url);
  };

  const openPreview = async () => {
    if (!canFetch) return;
    const requestId = previewRequestIdRef.current + 1;
    previewRequestIdRef.current = requestId;
    revokePreviewUrl();
    setError('');
    setPreview({
      file: normalizedFile,
      status: 'loading',
      previewKind: 'download',
      resolvedMime: normalizedFile.mimeType,
      objectUrl: null,
      textContent: null,
      emailPreview: null,
      errorMessage: null,
    });

    const result = await fetchQuoteAttachmentBlob(rfqId, normalizedFile, { inline: true });
    if (previewRequestIdRef.current !== requestId) return;

    if (!result.success || !result.blob) {
      setPreview({
        file: normalizedFile,
        status: 'error',
        previewKind: 'download',
        resolvedMime: normalizedFile.mimeType,
        objectUrl: null,
        textContent: null,
        emailPreview: null,
        errorMessage: result.error || DETAILS.attachmentLoadFailed,
      });
      return;
    }

    const normalized = normalizeAttachmentBlob(
      result.blob,
      displayFileName,
      result.contentType,
      normalizedFile.mimeType
    );
    let emailPreview: ParsedEmlPreview | null = null;
    let textContent: string | null = null;
    if (normalized.previewKind === 'email') {
      emailPreview = parseEmlContent(await readBlobAsText(normalized.blob));
    } else if (normalized.previewKind === 'text') {
      textContent = await readBlobAsText(normalized.blob);
    }

    if (previewRequestIdRef.current !== requestId) return;

    const objectUrl = URL.createObjectURL(normalized.blob);
    previewObjectUrlRef.current = objectUrl;
    setPreview({
      file: normalizedFile,
      status: 'ready',
      previewKind: normalized.previewKind,
      resolvedMime: normalized.resolvedMime,
      objectUrl,
      blob: normalized.blob,
      textContent,
      emailPreview,
      errorMessage: null,
    });
  };

  if (!canFetch) {
    return (
      <span className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-indigo-50 dark:bg-indigo-950/50 px-2 py-1 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
        <Paperclip size={11} className="shrink-0" />
        <span className="truncate">{displayFileName}</span>
      </span>
    );
  }

  return (
    <span className="inline-flex flex-col items-start">
      <span className="inline-flex max-w-full items-center gap-1">
        {url ? (
          <a
            href={url}
            download={displayFileName}
            className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-indigo-50 dark:bg-indigo-950/50 px-2 py-1 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300 hover:underline"
          >
            <Paperclip size={11} className="shrink-0" />
            <span className="truncate">{displayFileName}</span>
          </a>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => void prepareDownload()}
            className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-indigo-50 dark:bg-indigo-950/50 px-2 py-1 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300 hover:underline disabled:opacity-60"
          >
            <Paperclip size={11} className="shrink-0" />
            <span className="truncate">{busy ? DETAILS.quoteAttachmentPreparing : displayFileName}</span>
          </button>
        )}
        <button
          type="button"
          disabled={preview?.status === 'loading'}
          onClick={() => void openPreview()}
          aria-label={formatString(DETAILS.attachmentViewAria, { fileName: displayFileName })}
          className="inline-flex items-center gap-1 rounded-md border border-indigo-200 dark:border-indigo-800 bg-white dark:bg-gray-900 px-1.5 py-1 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 disabled:opacity-60"
        >
          <ExternalLink size={10} className="shrink-0" />
          <span>{preview?.status === 'loading' ? DETAILS.attachmentViewingAction : DETAILS.attachmentViewAction}</span>
        </button>
      </span>
      {error && <span role="alert" className="mt-1 text-[10px] text-rose-600">{error}</span>}
      {preview && (
        <AttachmentPreviewModal
          key={preview.file.id || displayFileName}
          preview={preview}
          onClose={closePreview}
          onRetry={() => void openPreview()}
        />
      )}
    </span>
  );
}
