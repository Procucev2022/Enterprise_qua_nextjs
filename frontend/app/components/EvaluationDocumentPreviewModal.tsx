'use client';

import React from 'react';
import { Eye, FileText, ShieldAlert, X } from 'lucide-react';
import { UI_STRINGS } from '@/lib/uiStrings';

const SUMMARY = UI_STRINGS.vendorEvaluationSummary;

export interface EvaluationDocumentPreviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  filename: string;
  contentType: string;
  blobUrl: string | null;
  loading?: boolean;
  error?: string | null;
}

export default function EvaluationDocumentPreviewModal({
  isOpen,
  onClose,
  filename,
  contentType,
  blobUrl,
  loading = false,
  error = null,
}: EvaluationDocumentPreviewModalProps) {
  if (!isOpen) return null;

  const normalizedMime = String(contentType || '').split(';')[0].trim().toLowerCase();
  const isPdf = normalizedMime === 'application/pdf' || filename.toLowerCase().endsWith('.pdf');
  const isImage = normalizedMime.startsWith('image/');

  return (
    <div
      data-testid="buyer-doc-preview-modal-backdrop"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 backdrop-blur-xs p-4"
    >
      <div
        data-testid="buyer-doc-preview-modal"
        role="dialog"
        aria-modal="true"
        aria-label={filename || 'Document Preview'}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-4xl rounded-2xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
      >
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-950">
          <div className="flex items-center gap-2 min-w-0">
            <Eye size={16} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
            <span className="text-xs font-bold text-slate-900 dark:text-white truncate font-mono">
              {filename || 'Document'}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={SUMMARY.previewModalClose}
            className="btn btn-secondary btn-xs flex items-center gap-1 font-bold cursor-pointer shrink-0"
          >
            <X size={13} /> {SUMMARY.previewModalClose}
          </button>
        </div>

        <div className="p-4 overflow-auto flex-1 bg-slate-100/70 dark:bg-gray-950/70 flex items-center justify-center min-h-[300px]">
          {loading ? (
            <div className="text-xs font-semibold text-slate-600 dark:text-gray-300">
              {SUMMARY.previewLoading}
            </div>
          ) : error ? (
            <div
              role="alert"
              className="p-4 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-xs font-semibold flex items-center gap-2 max-w-lg"
            >
              <ShieldAlert size={16} className="shrink-0" />
              <span>{error}</span>
            </div>
          ) : !blobUrl ? (
            <div className="text-xs text-slate-500 dark:text-gray-400">
              {SUMMARY.previewUnsupportedType}
            </div>
          ) : isPdf ? (
            <iframe
              data-testid="buyer-doc-preview-iframe"
              title={filename || 'PDF Preview'}
              src={`${blobUrl}#toolbar=0&navpanes=0&scrollbar=1`}
              className="w-full h-[70vh] rounded-lg border border-slate-200 dark:border-gray-800 bg-white"
            />
          ) : isImage ? (
            <img
              data-testid="buyer-doc-preview-image"
              src={blobUrl}
              alt={filename || 'Document Preview'}
              draggable={false}
              onContextMenu={(e) => e.preventDefault()}
              className="max-h-[70vh] max-w-full mx-auto rounded-lg object-contain select-none"
            />
          ) : (
            <div
              data-testid="buyer-doc-preview-unsupported"
              className="p-6 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-center space-y-2 max-w-md"
            >
              <FileText size={28} className="mx-auto text-slate-400" />
              <p className="text-xs font-semibold text-slate-700 dark:text-gray-300">
                {SUMMARY.previewUnsupportedType}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
