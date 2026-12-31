'use client';

import React, { useEffect, useState } from 'react';
import {
  X,
  Building2,
  UserCheck,
  Mail,
  Phone,
  FileText,
  Download,
  Eye,
  ExternalLink,
  CheckCircle2,
  Clock,
  ShieldCheck,
  Sparkles,
  Calendar,
  Paperclip,
  MapPin,
} from 'lucide-react';
import { VENDOR_EVALUATION_GATE_SCORE, VENDOR_EVALUATION_PILLARS } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { exportBatchDocumentCsv } from '@/lib/vendorEvaluation360Client';
import EvaluationEvidencePanel from '@/app/components/EvaluationEvidencePanel';
import type { VendorEvaluation360Document, VendorEvaluation360Record } from '@/lib/types';

interface VendorEvaluation360DetailModalProps {
  record: VendorEvaluation360Record | null;
  onClose: () => void;
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return UI_STRINGS.dataLoad.emptyCell;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return UI_STRINGS.dataLoad.emptyCell;
  return date.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

function formatFileSize(bytes?: number | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return UI_STRINGS.dataLoad.emptyCell;
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function detectPreviewKind(doc: VendorEvaluation360Document): 'image' | 'pdf' | 'batch' | 'other' {
  if (doc.source === 'vendor_upload_history' && Array.isArray(doc.records) && doc.records.length > 0) {
    return 'batch';
  }
  const mime = (doc.mimeType || '').toLowerCase();
  const fn = (doc.fileName || doc.documentName || '').toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpe?g|webp|svg|gif)$/i.test(fn)) return 'image';
  if (mime.includes('pdf') || fn.endsWith('.pdf')) return 'pdf';
  return 'other';
}

function sourceBadgeLabel(source: VendorEvaluation360Document['source']): string {
  const details = UI_STRINGS.actionCenter.vendorEvaluation360.details;
  switch (source) {
    case 'buyer_upload':
      return details.docSourceBuyerUpload;
    case 'seller_dossier':
      return details.docSourceSellerDossier;
    case 'vendor_upload_history':
      return details.docSourceUploadBatch;
    default:
      return details.docSourceEvaluation;
  }
}

export default function VendorEvaluation360DetailModal({
  record,
  onClose,
}: VendorEvaluation360DetailModalProps) {
  const strings = UI_STRINGS.actionCenter.vendorEvaluation360;
  const details = strings.details;
  const emptyCell = UI_STRINGS.dataLoad.emptyCell;
  const [previewDoc, setPreviewDoc] = useState<VendorEvaluation360Document | null>(null);

  useEffect(() => {
    setPreviewDoc(null);
  }, [record?.id]);

  useEffect(() => {
    if (!record) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (previewDoc) {
          setPreviewDoc(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [record, previewDoc, onClose]);

  if (!record) return null;

  const evaluation = record.evaluation;
  const locationText =
    record.location ||
    [record.city, record.state, record.pincode].filter(Boolean).join(', ') ||
    emptyCell;

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="eval360-detail-title"
        data-testid="eval360-detail-backdrop"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
        className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-3 sm:p-4 animate-in fade-in duration-150"
      >
        <div
          onClick={(e) => e.stopPropagation()}
          data-testid="eval360-detail-modal"
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-4xl max-h-[88vh] flex flex-col overflow-hidden shadow-2xl text-xs"
        >
          {/* Header */}
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="p-2 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 id="eval360-detail-title" className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
                    {details.modalTitle}
                  </h3>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                      record.hasEvaluation
                        ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                        : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                    }`}
                  >
                    {record.hasEvaluation ? <CheckCircle2 size={11} /> : <Clock size={11} />}
                    <span>
                      {record.hasEvaluation ? strings.table.badgeCompleted : strings.table.badgePending}
                    </span>
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                  {record.vendorName} {record.vendorCode ? `(${record.vendorCode})` : ''}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label={strings.actions.closeDetails}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
            >
              <X size={18} />
            </button>
          </div>

          {/* Scrollable Body */}
          <div className="flex-1 overflow-y-auto p-5 space-y-5">
            {/* Buyer & Vendor Summary Grid */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Buyer Details */}
              <section className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 bg-slate-50/50 dark:bg-slate-800/30 space-y-2.5">
                <h4 className="text-xs font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-400 flex items-center gap-1.5">
                  <UserCheck size={14} />
                  <span>{details.buyerSectionTitle}</span>
                </h4>
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-400">{details.buyerCompanyLabel}</div>
                    <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                      {record.buyerCompanyName || emptyCell}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-400">{details.buyerNameLabel}</div>
                    <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                      {record.buyerName || emptyCell}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-400">{details.buyerEmailLabel}</div>
                    <div className="font-mono text-[11px] text-slate-700 dark:text-slate-300 mt-0.5 break-all flex items-center gap-1">
                      <Mail size={11} className="text-slate-400 shrink-0" />
                      <span>{record.buyerEmail || emptyCell}</span>
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-400">{details.buyerIdLabel}</div>
                    <div className="font-mono text-[11px] text-slate-600 dark:text-slate-400 mt-0.5 truncate">
                      {record.buyerId || emptyCell}
                    </div>
                  </div>
                </div>
                {record.buyerPhone && (
                  <div className="text-[11px] text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
                    <Phone size={11} className="text-slate-400 shrink-0" />
                    <span className="font-mono">{record.buyerPhone}</span>
                  </div>
                )}
                {record.evaluationNotes && (
                  <div className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                    <div className="text-[10px] font-semibold uppercase text-slate-400">{details.requestNotesLabel}</div>
                    <p className="text-slate-700 dark:text-slate-300 mt-0.5">{record.evaluationNotes}</p>
                  </div>
                )}
              </section>

              {/* Vendor Details */}
              <section className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 bg-slate-50/50 dark:bg-slate-800/30 space-y-2.5">
                <h4 className="text-xs font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5">
                  <Building2 size={14} />
                  <span>{details.vendorSectionTitle}</span>
                </h4>
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-400">{details.vendorCompanyLabel}</div>
                    <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                      {record.vendorName}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-400">{details.contactPersonLabel}</div>
                    <div className="font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                      {record.contactPerson || emptyCell}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-400">{details.vendorEmailLabel}</div>
                    <div className="font-mono text-[11px] text-slate-700 dark:text-slate-300 mt-0.5 break-all flex items-center gap-1">
                      <Mail size={11} className="text-slate-400 shrink-0" />
                      <span>{record.vendorEmail || emptyCell}</span>
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-400">{details.vendorPhoneLabel}</div>
                    <div className="font-mono text-[11px] text-slate-700 dark:text-slate-300 mt-0.5 flex items-center gap-1">
                      <Phone size={11} className="text-slate-400 shrink-0" />
                      <span>{record.vendorPhone || emptyCell}</span>
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-400">{details.categoryLabel}</div>
                    <div className="text-slate-800 dark:text-slate-200 mt-0.5">
                      {record.majorCategory || emptyCell}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-400">{details.gstinLabel}</div>
                    <div className="font-mono text-slate-800 dark:text-slate-200 mt-0.5">
                      {record.gstin || emptyCell}
                    </div>
                  </div>
                  <div className="col-span-2 flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300">
                    <MapPin size={11} className="text-slate-400 shrink-0" />
                    <span>{locationText}</span>
                    {record.vendorSource && (
                      <span className="ml-auto px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-slate-700 text-[10px] font-medium">
                        {record.vendorSource}
                      </span>
                    )}
                  </div>
                </div>
              </section>
            </div>

            {/* Timestamps */}
            <section className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-3">
                <div className="text-[10px] font-semibold uppercase text-slate-400 flex items-center gap-1">
                  <Calendar size={11} />
                  <span>{details.requestedAtLabel}</span>
                </div>
                <div className="font-semibold text-slate-800 dark:text-slate-200 mt-1">
                  {formatDateTime(record.requestedAt)}
                </div>
              </div>
              <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-3">
                <div className="text-[10px] font-semibold uppercase text-slate-400 flex items-center gap-1">
                  <Calendar size={11} />
                  <span>{details.evaluatedAtLabel}</span>
                </div>
                <div className="font-semibold text-slate-800 dark:text-slate-200 mt-1">
                  {formatDateTime(record.evaluatedAt)}
                </div>
              </div>
              <div className="border border-slate-200 dark:border-slate-800 rounded-lg p-3">
                <div className="text-[10px] font-semibold uppercase text-slate-400 flex items-center gap-1">
                  <Calendar size={11} />
                  <span>{details.vendorCreatedAtLabel}</span>
                </div>
                <div className="font-semibold text-slate-800 dark:text-slate-200 mt-1">
                  {formatDateTime(record.vendorCreatedAt)}
                </div>
              </div>
            </section>

            {/* 360° Evaluation Breakdown */}
            <section className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100 dark:border-slate-800">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                  <Sparkles size={14} className="text-indigo-500" />
                  <span>{details.evaluationSectionTitle}</span>
                </h4>
                {record.hasEvaluation && record.overallScore !== null && (
                  <div className="flex items-center gap-2">
                    <span
                      className={`text-base font-black font-mono ${
                        record.overallScore >= VENDOR_EVALUATION_GATE_SCORE
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400'
                      }`}
                    >
                      {record.overallScore}%
                    </span>
                    {record.evaluationGradeStatus && (
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                        {record.evaluationGradeStatus}
                      </span>
                    )}
                  </div>
                )}
              </div>

              {!record.hasEvaluation || !evaluation ? (
                <div className="p-4 rounded-lg bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800/60 text-amber-800 dark:text-amber-300 flex items-start gap-2">
                  <Clock size={16} className="shrink-0 mt-0.5" />
                  <p className="text-xs leading-relaxed">{details.pendingEvaluationNotice}</p>
                </div>
              ) : (
                <div className="space-y-3">
                  {evaluation.systemAction && (
                    <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase text-slate-400">{details.systemActionLabel}</span>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">{evaluation.systemAction}</span>
                    </div>
                  )}

                  {evaluation.capaNotes && (
                    <div className="p-2.5 rounded-lg bg-rose-50/60 dark:bg-rose-950/20 border border-rose-200 dark:border-rose-800">
                      <div className="text-[10px] font-semibold uppercase text-rose-600 dark:text-rose-400">{details.capaLabel}</div>
                      <p className="text-slate-700 dark:text-slate-300 mt-0.5">{evaluation.capaNotes}</p>
                    </div>
                  )}

                  <div className="text-[11px] font-bold text-slate-700 dark:text-slate-300">{details.pillarsTitle}</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    {VENDOR_EVALUATION_PILLARS.map((pillar) => {
                      const modScore = evaluation.moduleScores?.[pillar.moduleKey];
                      const modRecord = modScore as (typeof modScore & { applicableMaxWeight?: number }) | undefined;
                      const isModuleNA = modRecord?.applicableMaxWeight === 0;
                      const modWeight = isModuleNA
                        ? 0
                        : typeof modRecord?.applicableMaxWeight === 'number' && modRecord.applicableMaxWeight > 0
                        ? modRecord.applicableMaxWeight
                        : typeof modScore?.weight === 'number' && modScore.weight > 0
                        ? modScore.weight
                        : pillar.weight;
                      const weighted = typeof modScore?.weightedScore === 'number' ? modScore.weightedScore : null;
                      const pct = !isModuleNA && weighted !== null && modWeight > 0 ? Math.min(100, (weighted / modWeight) * 100) : 0;
                      return (
                        <div key={pillar.id} className="p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950/40 space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-bold text-slate-800 dark:text-slate-200 truncate">
                              <span className={`inline-block px-1.5 py-0.5 rounded mr-1.5 text-[10px] ${pillar.accent.badge}`}>
                                {pillar.id}
                              </span>
                              {pillar.name}
                            </span>
                            <span className="font-mono font-bold text-slate-900 dark:text-white shrink-0">
                              {isModuleNA ? 'N/A' : weighted !== null ? `${weighted}/${modWeight}%` : emptyCell}
                            </span>
                          </div>
                          <div className="w-full h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                            <div className={`${pillar.accent.bar} h-full rounded-full`} style={{ width: `${pct}%` }} />
                          </div>
                          {modScore?.remarks && (
                            <p className="text-[10px] text-slate-500 dark:text-slate-400 line-clamp-2 italic">
                              {modScore.remarks}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>

            {record.evidenceRun && (
              <EvaluationEvidencePanel
                evaluationId={evaluation?.id ?? null}
                run={record.evidenceRun}
                allowOverride={true}
              />
            )}

            {/* Buyer-Uploaded & Evaluation Documents */}
            <section className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-3">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                <Paperclip size={14} className="text-indigo-500" />
                <span>{formatString(details.documentsSectionTitle, { count: record.documents.length })}</span>
              </h4>

              {record.documents.length === 0 ? (
                <div className="py-5 text-center text-slate-400 dark:text-slate-500 border border-dashed border-slate-200 dark:border-slate-700 rounded-lg">
                  {details.noDocumentsAttached}
                </div>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden">
                  {record.documents.map((doc) => {
                    const isBatch = doc.source === 'vendor_upload_history' && Array.isArray(doc.records) && doc.records.length > 0;
                    const canPreview = Boolean(doc.fileUrl) || isBatch;
                    return (
                      <div
                        key={doc.id}
                        className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-white dark:bg-slate-900/60 hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                      >
                        <div className="flex items-start gap-2.5 min-w-0">
                          <div className="p-1.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 shrink-0">
                            <FileText size={15} />
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                                {doc.documentName}
                              </span>
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                {sourceBadgeLabel(doc.source)}
                              </span>
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate">
                              {doc.fileName} · {formatFileSize(doc.fileSize)} · {formatDateTime(doc.uploadedAt)}
                            </div>
                            {doc.uploadedBy && (
                              <div className="text-[10px] text-slate-400 mt-0.5">
                                {doc.uploadedBy}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {canPreview && (
                            <button
                              type="button"
                              onClick={() => setPreviewDoc(doc)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:border-indigo-400 hover:text-indigo-600 transition-colors cursor-pointer"
                            >
                              <Eye size={12} />
                              <span>{strings.actions.viewDetails ? strings.actions.previewDocument : 'View'}</span>
                            </button>
                          )}
                          {doc.fileUrl && (
                            <>
                              <a
                                href={doc.fileUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:border-sky-400 hover:text-sky-600 transition-colors"
                              >
                                <ExternalLink size={12} />
                                <span>{strings.actions.openExternal}</span>
                              </a>
                              <a
                                href={doc.fileUrl}
                                download={doc.fileName}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white font-semibold transition-colors"
                              >
                                <Download size={12} />
                                <span>{strings.actions.downloadDocument}</span>
                              </a>
                            </>
                          )}
                          {!doc.fileUrl && isBatch && (
                            <button
                              type="button"
                              onClick={() => exportBatchDocumentCsv(doc)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white font-semibold transition-colors cursor-pointer"
                            >
                              <Download size={12} />
                              <span>{strings.actions.downloadDocument}</span>
                            </button>
                          )}
                          {!doc.fileUrl && !isBatch && (
                            <span className="text-[10px] text-slate-400 italic">{details.docMetadataOnly}</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>

          {/* Footer */}
          <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex justify-end shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 font-semibold hover:opacity-90 transition-opacity cursor-pointer"
            >
              {strings.actions.closeDetails}
            </button>
          </div>
        </div>
      </div>

      {/* Document Preview Sub-Modal */}
      {previewDoc && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={details.previewModalTitle}
          data-testid="eval360-doc-preview-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPreviewDoc(null);
          }}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/75 backdrop-blur-xs p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-3xl max-h-[85vh] flex flex-col overflow-hidden shadow-2xl text-xs"
          >
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800/60">
              <div className="min-w-0">
                <h4 className="font-bold text-slate-900 dark:text-white truncate">{previewDoc.documentName}</h4>
                <p className="text-[11px] font-mono text-slate-500 truncate">{previewDoc.fileName}</p>
              </div>
              <button
                type="button"
                onClick={() => setPreviewDoc(null)}
                aria-label={strings.actions.closeDetails}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>
            <div className="flex-1 overflow-auto p-4 bg-slate-100 dark:bg-slate-950 flex items-center justify-center">
              {detectPreviewKind(previewDoc) === 'image' && previewDoc.fileUrl ? (
                <img
                  src={previewDoc.fileUrl}
                  alt={previewDoc.documentName}
                  className="max-h-[65vh] max-w-full object-contain rounded-lg shadow-md"
                />
              ) : detectPreviewKind(previewDoc) === 'pdf' && previewDoc.fileUrl ? (
                <iframe
                  src={previewDoc.fileUrl}
                  title={previewDoc.documentName}
                  className="w-full h-[65vh] rounded-lg bg-white border-0"
                />
              ) : detectPreviewKind(previewDoc) === 'batch' && previewDoc.records ? (
                <pre className="w-full max-h-[65vh] overflow-auto p-3 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-mono text-[11px] text-slate-800 dark:text-slate-200">
                  {JSON.stringify(previewDoc.records, null, 2)}
                </pre>
              ) : (
                <div className="text-center p-6 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 max-w-sm space-y-3">
                  <FileText size={28} className="mx-auto text-indigo-500" />
                  <p className="text-slate-600 dark:text-slate-300">{details.previewUnsupported}</p>
                  {previewDoc.fileUrl && (
                    <a
                      href={previewDoc.fileUrl}
                      download={previewDoc.fileName}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold"
                    >
                      <Download size={13} />
                      <span>{strings.actions.downloadDocument}</span>
                    </a>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
