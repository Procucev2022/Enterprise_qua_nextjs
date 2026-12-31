'use client';

import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  FileText,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import EvaluationDocumentPreviewModal from '@/app/components/EvaluationDocumentPreviewModal';
import {
  DEFAULT_RAW_SCORE_MAX,
  EVALUATION_UI_LABELS,
  NOT_APPLICABLE_TOOLTIP,
  formatEvidenceMismatchLabel,
  formatVerifiedMatchBadge,
  formatWeightedPointsLabel,
  formatRejectionReasonTooltip,
  getCriterionRawMax,
  getEvidenceStatusLabel,
  getIdentityDisplayLabel,
  normalizeLegacyCriterionLabel,
  type CriterionEvidenceResult,
  type EvaluationAnalysisRun,
} from '@/lib/evaluationRubric';
import { fetchEvaluationDocumentBlob, submitEvidenceOverride } from '@/lib/vendorEvaluation360Client';

interface EvaluationEvidencePanelProps {
  evaluationId?: string | null;
  run: EvaluationAnalysisRun | null | undefined;
  allowOverride?: boolean;
  allowDownload?: boolean;
  showUploadedFilesList?: boolean;
  compactSummaryRow?: boolean;
  isVendorView?: boolean;
  isSubmitted?: boolean;
  manualReviewAttempts?: Record<string, number>;
  draftRescannedRefs?: string[];
  onOverrideSaved?: (updated: {
    verified_overall_score: number;
    indicator_score_found_only: number | null;
    evidence_coverage_pct: number;
    status: string;
    manual_review_required: boolean;
  }) => void;
}

const IDENTITY_BADGE_CLASSES: Record<string, string> = {
  MATCHED: 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800',
  PARTIAL_MATCH: 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800',
  MISMATCH: 'bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800',
  NOT_FOUND_IN_DOC: 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
};

const MATCH_BADGE_CLASSES: Record<string, string> = {
  VERIFIED_MATCH: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300',
  NEGATION_OR_LOW_TIER: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
  EXPIRED_CERT: 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300',
  CONFLICTING_DOCS: 'bg-orange-100 text-orange-800 dark:bg-orange-950/60 dark:text-orange-300',
  NEEDS_REFERENCE_VALUE: 'bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-300',
  UNVERIFIED_QUOTE: 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300',
  NEEDS_MANUAL_REVIEW: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
  NOT_FOUND: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400',
  NOT_APPLICABLE: 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
  IRRELEVANT_DOCUMENT: 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300',
  WRONG_DOCUMENT_TYPE: 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300',
  IDENTITY_MISMATCH: 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300',
  IDENTITY_UNVERIFIED: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
  EMPTY_FILE: 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300',
  INVALID_PDF: 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300',
  OCR_REQUIRED: 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300',
  PARSE_ERROR: 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300',
};

export default function EvaluationEvidencePanel({
  evaluationId,
  run,
  allowOverride = false,
  allowDownload = true,
  showUploadedFilesList = true,
  compactSummaryRow = false,
  isVendorView = false,
  isSubmitted = false,
  manualReviewAttempts,
  draftRescannedRefs,
  onOverrideSaved,
}: EvaluationEvidencePanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [editingRefId, setEditingRefId] = useState<string | null>(null);
  const [overrideScore, setOverrideScore] = useState<number>(0);
  const [overrideReason, setOverrideReason] = useState<string>('');
  const [overrideError, setOverrideError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [localOverrides, setLocalOverrides] = useState<Record<string, { overridden_score: number; overridden_by: string; override_reason: string; overridden_at: string }>>({});
  const [docActionError, setDocActionError] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<{
    isOpen: boolean;
    filename: string;
    contentType: string;
    blobUrl: string | null;
    loading: boolean;
    error: string | null;
  }>({
    isOpen: false,
    filename: '',
    contentType: '',
    blobUrl: null,
    loading: false,
    error: null,
  });

  useEffect(() => {
    const activeUrl = previewState.blobUrl;
    return () => {
      if (activeUrl) URL.revokeObjectURL(activeUrl);
    };
  }, [previewState.blobUrl]);

  const closePreview = () => {
    setPreviewState((prev) => {
      if (prev.blobUrl) URL.revokeObjectURL(prev.blobUrl);
      return { isOpen: false, filename: '', contentType: '', blobUrl: null, loading: false, error: null };
    });
  };

  const handleDocumentAction = async (docId: string, fallbackName: string, download: boolean) => {
    if (download && !allowDownload) return;
    setDocActionError(null);
    if (!allowDownload) {
      setPreviewState({
        isOpen: true,
        filename: fallbackName,
        contentType: '',
        blobUrl: null,
        loading: true,
        error: null,
      });
      const res = await fetchEvaluationDocumentBlob(evaluationId || 'pending', docId, false);
      if ('error' in res) {
        setPreviewState({
          isOpen: true,
          filename: fallbackName,
          contentType: '',
          blobUrl: null,
          loading: false,
          error: res.error,
        });
        return;
      }
      const url = URL.createObjectURL(res.blob);
      setPreviewState({
        isOpen: true,
        filename: res.filename || fallbackName,
        contentType: res.contentType,
        blobUrl: url,
        loading: false,
        error: null,
      });
      return;
    }
    const res = await fetchEvaluationDocumentBlob(evaluationId || 'pending', docId, download);
    if ('error' in res) {
      setDocActionError(res.error);
      return;
    }
    const url = URL.createObjectURL(res.blob);
    if (download) {
      const a = document.createElement('a');
      a.href = url;
      a.download = res.filename || fallbackName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  };

  if (!run) return null;

  const items: CriterionEvidenceResult[] = run.criteria_results || run.evidence || [];
  const uploadedDocs = Array.isArray(run.uploaded_documents) ? run.uploaded_documents : [];
  const securityFlags = Array.isArray(run.security_flags) ? run.security_flags : [];
  const identityClass = IDENTITY_BADGE_CLASSES[run.identity_status] || IDENTITY_BADGE_CLASSES.NOT_FOUND_IN_DOC;
  const identityLabel = getIdentityDisplayLabel(run.identity_status);
  const applicableItems = items.filter((c) => !c.is_not_applicable);
  const totalChecks = run.applicable_count ?? applicableItems.length;
  const verifiedChecksCount = applicableItems.filter(
    (c) => Boolean(c.override || (typeof c.raw_score === 'number' && c.match_status === 'VERIFIED_MATCH'))
  ).length;
  const computedFoundOnly = (() => {
    if (run.indicator_score_found_only !== null && run.indicator_score_found_only !== undefined) {
      return run.indicator_score_found_only;
    }
    const matchedWithMax = applicableItems.filter(
      (c) =>
        Boolean(c.override || (typeof c.raw_score === 'number' && c.match_status === 'VERIFIED_MATCH')) &&
        typeof c.max_weight === 'number' &&
        c.max_weight > 0
    );
    if (matchedWithMax.length === 0) return null;
    const earned = matchedWithMax.reduce((acc, c) => acc + Number(c.weighted_score || 0), 0);
    const maxSum = matchedWithMax.reduce((acc, c) => acc + Number(c.max_weight || 0), 0);
    return maxSum > 0 ? Math.round((earned / maxSum) * 1000) / 10 : null;
  })();
  const indicatorText = computedFoundOnly !== null ? `${computedFoundOnly}%` : 'N/A';
  const proofAddedText =
    totalChecks > 0 ? `${run.evidence_coverage_pct}% (${verifiedChecksCount}/${totalChecks})` : `${run.evidence_coverage_pct}%`;
  const overallScoreText =
    run.verified_overall_score !== null && run.verified_overall_score !== undefined && Number.isFinite(Number(run.verified_overall_score))
      ? `${run.verified_overall_score}%`
      : 'N/A';
  const hasAnyIssues = run.contradiction_count > 0 || run.conflict_count > 0 || securityFlags.length > 0;

  const handleSaveOverride = async (refId: string) => {
    if (!evaluationId) return;
    if (overrideReason.trim().length < 3) {
      setOverrideError('Please enter a reason (minimum 3 characters).');
      return;
    }
    setSaving(true);
    setOverrideError(null);
    const res = await submitEvidenceOverride({
      evaluationId,
      refId,
      overriddenScore: overrideScore,
      overrideReason: overrideReason.trim(),
    });
    setSaving(false);
    if (!res.success || !res.data) {
      setOverrideError(res.error || 'Failed to save override.');
      return;
    }
    setLocalOverrides((prev) => ({
      ...prev,
      [refId]: res.data!.override,
    }));
    setEditingRefId(null);
    setOverrideReason('');
    onOverrideSaved?.(res.data);
  };

  const renderFlagsPills = () => (
    <div className="flex items-center gap-1.5 flex-wrap text-[10px] font-bold">
      {run.contradiction_count > 0 && (
        <span className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800 whitespace-nowrap">
          {run.contradiction_count} Mismatch{run.contradiction_count > 1 ? 'es' : ''}
        </span>
      )}
      {run.conflict_count > 0 && (
        <span className="px-1.5 py-0.5 rounded bg-orange-100 text-orange-700 whitespace-nowrap">
          {run.conflict_count} Conflict{run.conflict_count > 1 ? 's' : ''}
        </span>
      )}
      {securityFlags.length > 0 && (
        <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-800 whitespace-nowrap">
          {securityFlags.length} Security
        </span>
      )}
      {!hasAnyIssues && (
        <span className="text-emerald-600 flex items-center gap-1 whitespace-nowrap">
          <CheckCircle2 size={12} /> 0 Issues
        </span>
      )}
    </div>
  );

  return (
    <div
      data-testid={compactSummaryRow ? 'compact-summary-row' : 'full-summary-panel'}
      className={
        compactSummaryRow
          ? 'px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-xs space-y-2 text-xs'
          : 'p-4 rounded-xl border border-slate-200 dark:border-gray-800 bg-slate-50/70 dark:bg-gray-900/60 space-y-3 text-xs'
      }
    >
      {compactSummaryRow ? (
        <div className="flex flex-wrap lg:flex-nowrap items-center justify-between gap-4 w-full lg:min-h-[32px]">
          <div className="flex-1 min-w-0 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[auto_repeat(4,minmax(0,1fr))] items-center gap-y-2.5 lg:gap-y-0">
            <div className="flex items-center gap-2 min-w-0 shrink-0 lg:pr-5 sm:col-span-2 lg:col-span-1">
              <span className="font-extrabold text-slate-900 dark:text-white flex items-center gap-1.5 whitespace-nowrap">
                {run.manual_review_required ? (
                  <ShieldAlert size={15} className="text-amber-600 shrink-0" />
                ) : (
                  <ShieldCheck size={15} className="text-emerald-600 shrink-0" />
                )}
                {EVALUATION_UI_LABELS.summaryTitle}
              </span>
            </div>

            <div className="min-w-0 px-0 lg:px-4 lg:border-l lg:border-slate-200 dark:lg:border-gray-800 whitespace-nowrap">
              <span className="text-[10px] font-semibold text-slate-500 block leading-tight">{EVALUATION_UI_LABELS.verifiedScore}</span>
              <span className="text-xs font-black font-mono text-slate-900 dark:text-white">{overallScoreText}</span>
            </div>
            <div className="min-w-0 px-0 lg:px-4 lg:border-l lg:border-slate-200 dark:lg:border-gray-800 whitespace-nowrap">
              <span className="text-[10px] font-semibold text-slate-500 block leading-tight">{EVALUATION_UI_LABELS.indicatorFoundOnly}</span>
              <span className="text-xs font-black font-mono text-slate-900 dark:text-white">{indicatorText}</span>
            </div>
            <div className="min-w-0 px-0 lg:px-4 lg:border-l lg:border-slate-200 dark:lg:border-gray-800 whitespace-nowrap">
              <span className="text-[10px] font-semibold text-slate-500 block leading-tight">{EVALUATION_UI_LABELS.evidenceCoverage}</span>
              <span className="text-xs font-black font-mono text-slate-900 dark:text-white">{proofAddedText}</span>
            </div>
            <div className="min-w-0 px-0 lg:px-4 lg:border-l lg:border-slate-200 dark:lg:border-gray-800 whitespace-nowrap">
              <span className="text-[10px] font-semibold text-slate-500 block leading-tight">{EVALUATION_UI_LABELS.issuesFound}</span>
              {renderFlagsPills()}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="btn btn-secondary btn-xs flex items-center gap-1 font-bold cursor-pointer whitespace-nowrap shrink-0"
          >
            <span>{expanded ? EVALUATION_UI_LABELS.hideAllChecks : EVALUATION_UI_LABELS.viewAllChecks(items.length)}</span>
            {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-extrabold text-slate-900 dark:text-white flex items-center gap-1.5">
                {run.manual_review_required ? (
                  <ShieldAlert size={15} className="text-amber-600" />
                ) : (
                  <ShieldCheck size={15} className="text-emerald-600" />
                )}
                {EVALUATION_UI_LABELS.summaryTitle}
              </span>
              <span
                className={`px-2 py-0.5 rounded-full border text-[10px] font-bold ${identityClass}`}
                title={`Identity status: ${run.identity_status}`}
              >
                {identityLabel}
              </span>
            </div>

            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="btn btn-secondary btn-xs flex items-center gap-1 font-bold cursor-pointer"
            >
              <span>{expanded ? EVALUATION_UI_LABELS.hideAllChecks : EVALUATION_UI_LABELS.viewAllChecks(items.length)}</span>
              {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          </div>

          {/* KPI Metrics */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="p-2.5 rounded-lg bg-white dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
              <span className="text-[10px] uppercase font-bold text-slate-500 block">{EVALUATION_UI_LABELS.verifiedScore}</span>
              <span className="text-base font-black font-mono text-slate-900 dark:text-white">
                {overallScoreText}
              </span>
            </div>
            <div className="p-2.5 rounded-lg bg-white dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
              <span className="text-[10px] uppercase font-bold text-slate-500 block">{EVALUATION_UI_LABELS.indicatorFoundOnly}</span>
              <span className="text-base font-black font-mono text-indigo-600 dark:text-indigo-400">
                {indicatorText}
              </span>
            </div>
            <div className="p-2.5 rounded-lg bg-white dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
              <span className="text-[10px] uppercase font-bold text-slate-500 block">{EVALUATION_UI_LABELS.evidenceCoverage}</span>
              <span className="text-base font-black font-mono text-emerald-600 dark:text-emerald-400">
                {proofAddedText}
              </span>
            </div>
            <div className="p-2.5 rounded-lg bg-white dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
              <span className="text-[10px] uppercase font-bold text-slate-500 block">{EVALUATION_UI_LABELS.issuesFound}</span>
              <div className="mt-0.5">{renderFlagsPills()}</div>
            </div>
          </div>
        </>
      )}

      {/* Warning Banners */}
      {run.has_ocr_required && (
        <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 flex items-center gap-2 text-[11px]">
          <AlertTriangle size={14} className="shrink-0" />
          <span>One or more scanned PDF pages required OCR (OCR_REQUIRED). Manual review is required.</span>
        </div>
      )}
      {securityFlags.length > 0 && (
        <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-300 text-[11px] space-y-1">
          <div className="font-bold flex items-center gap-1.5">
            <ShieldAlert size={14} /> Security / Prompt-Injection Flags Detected
          </div>
          {securityFlags.map((flag, idx) => (
            <div key={idx} className="font-mono text-[10px]">• {flag}</div>
          ))}
        </div>
      )}

      {/* Uploaded Files List (hidden on vendor form where top upload chips are the single list) */}
      {showUploadedFilesList && uploadedDocs.length > 0 && (
        <div className="p-2.5 rounded-lg bg-white dark:bg-gray-950 border border-slate-200 dark:border-gray-800 space-y-1.5">
          <div className="text-[10.5px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
            {EVALUATION_UI_LABELS.uploadedFiles} ({uploadedDocs.length})
          </div>
          <div className="divide-y divide-slate-100 dark:divide-gray-800">
            {uploadedDocs.map((doc, idx) => {
              const docId = doc.doc_id || doc.document_id || '';
              const canAccess = Boolean(docId) && doc.storage_available === true && doc.storage_provider !== 'unavailable';
              return (
                <div key={docId || `${doc.filename}-${idx}`} className="py-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <span className="flex items-center gap-1.5 font-mono text-slate-700 dark:text-gray-300">
                    <FileText size={12} className="text-slate-400" />
                    {doc.filename}
                    <span className="text-[10px] text-slate-400">({doc.mime_type})</span>
                  </span>
                  {canAccess ? (
                    <span className="inline-flex items-center gap-2 text-[10.5px]">
                      <button
                        type="button"
                        onClick={() => void handleDocumentAction(docId, doc.filename, false)}
                        className="inline-flex items-center gap-0.5 text-indigo-600 dark:text-indigo-400 font-bold hover:underline cursor-pointer"
                      >
                        <Eye size={11} /> View
                      </button>
                      {allowDownload && (
                        <button
                          type="button"
                          onClick={() => void handleDocumentAction(docId, doc.filename, true)}
                          className="inline-flex items-center gap-0.5 text-emerald-700 dark:text-emerald-400 font-bold hover:underline cursor-pointer"
                        >
                          <Download size={11} /> Download
                        </button>
                      )}
                    </span>
                  ) : (
                    <span className="text-[10px] italic text-slate-400">No file stored</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Expandable Criteria Evidence List */}
      {expanded && items.length > 0 && (
        <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
          {items.map((item) => {
            const activeOverride = localOverrides[item.ref_id] || run.overrides?.[item.ref_id] || item.override || null;
            const isVerifiedWithScore = Boolean(
              (activeOverride || item.match_status === 'VERIFIED_MATCH') && Number(item.weighted_score) > 0
            );
            const itemRawMax = getCriterionRawMax(item.raw_max ?? DEFAULT_RAW_SCORE_MAX);
            const itemDisplayMax = item.max_weight;
            const verifiedBadge = isVerifiedWithScore
              ? formatVerifiedMatchBadge({
                  weightedScore: item.weighted_score,
                  maxWeight: itemDisplayMax,
                  rawMax: itemRawMax,
                  rawScore: activeOverride ? activeOverride.overridden_score : item.raw_score,
                  evidenceRawScore: activeOverride ? activeOverride.overridden_score : (item.evidence_raw_score ?? item.raw_score),
                  selfClaimedScore: item.self_claimed_score,
                  isContradiction: item.is_contradiction,
                  hasOverride: Boolean(activeOverride),
                  cappedNote: activeOverride ? null : item.capped_note,
                })
              : null;
            const checkDisplayScore = activeOverride ? activeOverride.overridden_score : item.raw_score;
            const hasCheckScore = checkDisplayScore !== null && checkDisplayScore !== undefined && Number.isFinite(Number(checkDisplayScore));
            const checkPointsSummary = item.is_not_applicable && !activeOverride
              ? '0 (N/A)'
              : itemDisplayMax && itemDisplayMax > 0
              ? `${Number(item.weighted_score ?? 0).toFixed(2)} / ${itemDisplayMax.toFixed(2)} pts`
              : `${item.weighted_score} pts`;
            const badgeClass = verifiedBadge
              ? verifiedBadge.isAmber
                ? 'bg-amber-100 text-amber-800 border border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800'
                : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
              : MATCH_BADGE_CLASSES[item.match_status] || MATCH_BADGE_CLASSES.NOT_FOUND;

            return (
              <div
                key={item.ref_id}
                className="p-3 rounded-lg bg-white dark:bg-gray-950 border border-slate-200 dark:border-gray-800 space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono font-bold text-blue-700 dark:text-blue-300">{item.ref_id}</span>
                    {item.parameter && (
                      <span className="font-bold text-slate-800 dark:text-gray-200">
                        {normalizeLegacyCriterionLabel(item.parameter)}
                      </span>
                    )}
                    {(() => {
                      const copyOptions = isVendorView
                        ? {
                            isVendorView: true,
                            isSubmitted: Boolean(isSubmitted && !(draftRescannedRefs || []).includes(item.ref_id)),
                            attemptCount: manualReviewAttempts?.[item.ref_id] || 0,
                          }
                        : undefined;
                      return (
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${badgeClass}`}
                          title={
                            verifiedBadge
                              ? verifiedBadge.tooltip
                              : item.is_not_applicable && !activeOverride
                              ? NOT_APPLICABLE_TOOLTIP
                              : formatRejectionReasonTooltip(item.match_status, item.reasoning, copyOptions)
                          }
                        >
                          {verifiedBadge ? verifiedBadge.label : getEvidenceStatusLabel(item.match_status, copyOptions)}
                        </span>
                      );
                    })()}
                    {item.doc_authority && (
                      <span className="text-[10px] text-slate-500 font-mono">{item.doc_authority}</span>
                    )}
                    {item.is_contradiction && (
                      <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 text-[10px] font-bold">
                        {formatEvidenceMismatchLabel({
                          selfClaimedScore: item.self_claimed_score,
                          rawScore: checkDisplayScore,
                          maxWeight: item.max_weight,
                          rawMax: itemRawMax,
                          matchStatus: item.match_status,
                        })}
                      </span>
                    )}
                  </div>
                  <div className="font-mono font-bold text-[11px] text-slate-800 dark:text-gray-200">
                    Check: {item.is_not_applicable && !activeOverride ? 'N/A' : hasCheckScore ? (itemDisplayMax && itemDisplayMax > 0 ? formatWeightedPointsLabel(checkDisplayScore, itemDisplayMax, itemRawMax) : `${checkDisplayScore}/${itemRawMax}`) : 'Unverified'} • {checkPointsSummary}
                  </div>
                </div>

                {item.evidence_quote && (
                  <div className="text-[11px] italic text-slate-700 dark:text-gray-300 bg-slate-50 dark:bg-gray-900 p-2 rounded border border-slate-200 dark:border-gray-800 space-y-1">
                    <div>&ldquo;{item.evidence_quote}&rdquo;</div>
                    {item.filename && (
                      <div className="not-italic flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500">
                        <span className="flex items-center gap-1 flex-wrap">
                          <FileText size={11} /> {item.filename}
                          {item.unit_ref ? ` (${item.unit_type || 'page'} ${item.unit_ref})` : ''}
                          {item.quote_verified ? ' • Quote Verified' : ' • Unverified Quote'}
                          {item.expiry_date ? ` • Expiry: ${item.expiry_date}` : ''}
                        </span>
                        {item.document_id && item.storage_available === true ? (
                          <span className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleDocumentAction(item.document_id!, item.filename || 'document', false)}
                              className="inline-flex items-center gap-0.5 text-indigo-600 dark:text-indigo-400 font-bold hover:underline cursor-pointer"
                            >
                              <Eye size={11} /> View
                            </button>
                            {allowDownload && (
                              <button
                                type="button"
                                onClick={() => void handleDocumentAction(item.document_id!, item.filename || 'document', true)}
                                className="inline-flex items-center gap-0.5 text-emerald-700 dark:text-emerald-400 font-bold hover:underline cursor-pointer"
                              >
                                <Download size={11} /> Download
                              </button>
                            )}
                          </span>
                        ) : (
                          <span className="italic text-slate-400">No file stored</span>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {docActionError && (
                  <div className="text-[10px] text-rose-600 font-medium">{docActionError}</div>
                )}

                {item.conflict_notes && (
                  <div className="text-[10.5px] text-orange-700 dark:text-orange-300 font-medium">
                    Conflict: {item.conflict_notes}
                  </div>
                )}

                {activeOverride && (
                  <div className="p-2 rounded bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 text-[10.5px] text-indigo-900 dark:text-indigo-200">
                    <strong>Human Override: {activeOverride.overridden_score}/{itemRawMax}</strong> by {activeOverride.overridden_by} — &ldquo;{activeOverride.override_reason}&rdquo;
                  </div>
                )}

                {allowOverride && evaluationId && (
                  <div className="pt-1">
                    {editingRefId === item.ref_id ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          aria-label={`Override score for ${item.ref_id}`}
                          value={overrideScore}
                          onChange={(e) => setOverrideScore(Number(e.target.value))}
                          className="text-[11px] px-2 py-1 rounded border border-slate-300 dark:border-gray-700 bg-white dark:bg-gray-900"
                        >
                          {Array.from({ length: Math.max(1, Math.floor(itemRawMax)) + 1 }, (_, s) => (
                            <option key={s} value={s}>{s} / {itemRawMax}</option>
                          ))}
                        </select>
                        <input
                          type="text"
                          value={overrideReason}
                          onChange={(e) => setOverrideReason(e.target.value)}
                          placeholder="Required reason for override..."
                          className="flex-1 min-w-[160px] text-[11px] px-2 py-1 rounded border border-slate-300 dark:border-gray-700 bg-white dark:bg-gray-900"
                        />
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void handleSaveOverride(item.ref_id)}
                          className="btn btn-primary btn-xs font-bold cursor-pointer"
                        >
                          {saving ? 'Saving...' : 'Save'}
                        </button>
                        <button
                          type="button"
                          onClick={() => { setEditingRefId(null); setOverrideError(null); }}
                          className="btn btn-secondary btn-xs cursor-pointer"
                        >
                          Cancel
                        </button>
                        {overrideError && (
                          <span className="w-full text-[10px] text-rose-600 font-semibold">{overrideError}</span>
                        )}
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingRefId(item.ref_id);
                          setOverrideScore(activeOverride?.overridden_score ?? item.raw_score ?? 0);
                          setOverrideReason('');
                          setOverrideError(null);
                        }}
                        className="text-[10.5px] font-bold text-indigo-600 hover:underline cursor-pointer"
                      >
                        Override Score (Reviewer)
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      <EvaluationDocumentPreviewModal
        isOpen={previewState.isOpen}
        onClose={closePreview}
        filename={previewState.filename}
        contentType={previewState.contentType}
        blobUrl={previewState.blobUrl}
        loading={previewState.loading}
        error={previewState.error}
      />
    </div>
  );
}
