'use client';

import React, { useState, useEffect } from 'react';
import { useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { createBackdropClickHandler, formatIndianDateTime } from '@/lib/constants';
import { UI_STRINGS } from '@/lib/uiStrings';
import {
  ALLOWED_EVALUATION_EXTENSIONS,
  EVALUATION_UI_LABELS,
  NOT_APPLICABLE_OPTION_LABEL,
  NOT_APPLICABLE_OPTION_VALUE,
  NOT_APPLICABLE_REMARK_PLACEHOLDER,
  NOT_APPLICABLE_TOOLTIP,
  computeCappedCriterionScore,
  computeModuleScoreSummary,
  computeOverallScoreSummary,
  computeWeightedPoints,
  formatComplianceOptionLabel,
  formatCompactPoints,
  formatPointsValue,
  formatRejectionReasonTooltip,
  formatVerifiedMatchBadge,
  getCriterionRawMax,
  getCriterionRequiredDetails,
  getEvidenceStatusLabel,
  isNotApplicableSelection,
  readManualReviewAttempts,
  resolveLegacyAdvanceOptionScore,
  validateEvaluationFilesPreFlight,
  writeManualReviewAttempts,
  type CriterionEvidenceResult,
  type EvaluationAnalysisRun,
  type SecurityFlagDetail,
} from '@/lib/evaluationRubric';
import { analyzeEvaluationDocuments, fetchEvaluationDocumentBlob } from '@/lib/vendorEvaluation360Client';
import EvaluationEvidencePanel from '@/app/components/EvaluationEvidencePanel';
import ExpandableCellInput from '@/app/components/ExpandableCellInput';
import type { CriterionReviewRecord, QuestionEvaluationItem, VendorEntry, VendorEvaluationRecord } from '@/lib/types';
import {
  FileCheck,
  Award,
  CheckCircle2,
  AlertTriangle,
  UploadCloud,
  Download,
  FileText,
  Building2,
  ShieldCheck,
  Zap,
  ArrowRight,
  ArrowLeft,
  Sparkles,
  ChevronRight,
  ChevronLeft,
  Lock,
  Cpu,
  Clock,
  Briefcase,
  X,
  FileCode,
  Send,
  Paperclip,
  RotateCcw,
  Check,
  Layers,
  Eye,
  Star,
  Loader2,
} from 'lucide-react';

interface VendorQualificationFormProps {
  onBack: () => void;
  onSuccess?: (evaluationRecord: VendorEvaluationRecord) => void;
}

interface QuestionFormState {
  refId: string;
  pillarId: 'M1' | 'M2' | 'M3' | 'M4' | 'M5' | 'M6';
  pillarName: string;
  criteria: string;
  attachmentName: string;
  score: number;
  weightedScore: number;
  maxWeight: number;
  isNotApplicable?: boolean;
  remarks: string;
  options: { label: string; value: number }[];
}

/**
 * Stored with each self-assessment in place of an automated action. Saving the record
 * does not dispatch RFQs or change any roster, so the record must not say that it did.
 */
const SELF_ASSESSMENT_SYSTEM_ACTION = 'Self-assessment recorded. No RFQ dispatch was triggered by this submission.';

const ZERO_SCORE_STATUSES = [
  'NOT_FOUND',
  'IRRELEVANT_DOCUMENT',
  'WRONG_DOCUMENT_TYPE',
  'IDENTITY_MISMATCH',
  'IDENTITY_UNVERIFIED',
  'EMPTY_FILE',
  'INVALID_PDF',
  'INVALID_IMAGE',
  'IMAGE_TOO_LARGE',
  'OCR_REQUIRED',
  'PARSE_ERROR',
  'EXPIRED_CERT',
  'UNVERIFIED_QUOTE',
  'NEEDS_REFERENCE_VALUE',
  'NEEDS_MANUAL_REVIEW',
  'NOT_APPLICABLE',
];
const REJECTED_MATCH_STATUSES = [
  'IRRELEVANT_DOCUMENT',
  'WRONG_DOCUMENT_TYPE',
  'IDENTITY_MISMATCH',
  'IDENTITY_UNVERIFIED',
  'EMPTY_FILE',
  'INVALID_PDF',
  'INVALID_IMAGE',
  'IMAGE_TOO_LARGE',
  'OCR_REQUIRED',
  'PARSE_ERROR',
  'NOT_FOUND',
  'EXPIRED_CERT',
  'UNVERIFIED_QUOTE',
  'NEEDS_MANUAL_REVIEW',
];

interface RowScanEntry {
  status: 'scanning' | 'verified' | 'rejected' | 'error';
  filename?: string;
  file?: File;
  error?: string;
}

const IDENTITY_AGGREGATE_PRIORITY: Record<string, number> = {
  MISMATCH: 4,
  MATCHED: 3,
  PARTIAL_MATCH: 2,
  NOT_FOUND_IN_DOC: 1,
};

function isCriterionResultVerified(c: CriterionEvidenceResult | undefined): boolean {
  return Boolean(c && (c.override || (typeof c.raw_score === 'number' && !ZERO_SCORE_STATUSES.includes(c.match_status))));
}

function upsertSecurityFlagDetail(
  byMessage: Map<string, SecurityFlagDetail>,
  message: string,
  document_id: string | null,
  filename: string | null
) {
  const clean = message.trim();
  if (!clean) return;
  const prev = byMessage.get(clean);
  if (!prev || (!prev.document_id && !prev.filename && (document_id || filename))) {
    byMessage.set(clean, { message: clean, document_id, filename });
  }
}

function normalizeSecurityFlagDetails(run: EvaluationAnalysisRun): SecurityFlagDetail[] {
  const docs = run.uploaded_documents || [];
  const docsByNameDesc = docs
    .filter((d) => Boolean(d.filename))
    .sort((a, b) => b.filename.length - a.filename.length);
  const singleDoc = docs.length === 1 ? docs[0] : null;
  const byMessage = new Map<string, SecurityFlagDetail>();

  for (const d of run.security_flag_details || []) {
    upsertSecurityFlagDetail(byMessage, d.message, d.document_id || null, d.filename || null);
  }
  for (const msg of run.security_flags || []) {
    const lower = msg.toLowerCase();
    const matchedDoc = docsByNameDesc.find((d) => lower.includes(d.filename.toLowerCase()));
    const targetDoc = matchedDoc || singleDoc;
    upsertSecurityFlagDetail(
      byMessage,
      msg,
      targetDoc ? targetDoc.doc_id || targetDoc.document_id || null : null,
      targetDoc ? targetDoc.filename : null
    );
  }
  return Array.from(byMessage.values());
}

function mergeSecurityFlagDetails(a: SecurityFlagDetail[], b: SecurityFlagDetail[]): SecurityFlagDetail[] {
  const byMessage = new Map<string, SecurityFlagDetail>();
  for (const entry of [...a, ...b]) {
    upsertSecurityFlagDetail(byMessage, entry.message, entry.document_id, entry.filename);
  }
  return Array.from(byMessage.values());
}

function mergeAnalysisRuns(
  prev: EvaluationAnalysisRun | null,
  incoming: EvaluationAnalysisRun,
  targetRefId?: string
): EvaluationAnalysisRun {
  if (!prev) return incoming;
  const nextCriteriaMap = new Map((prev.criteria_results || []).map((c) => [c.ref_id, c]));

  for (const item of incoming.criteria_results || []) {
    if (targetRefId && item.ref_id !== targetRefId) continue;
    const hasSignal =
      Boolean(targetRefId) ||
      Boolean(item.document_id) ||
      item.match_status !== 'NOT_FOUND' ||
      typeof item.raw_score === 'number';
    if (hasSignal || !nextCriteriaMap.has(item.ref_id)) {
      nextCriteriaMap.set(item.ref_id, item);
    }
  }

  const mergedCriteria = Array.from(nextCriteriaMap.values());
  const verifiedItems = mergedCriteria.filter(isCriterionResultVerified);
  const totalWeighted = Math.round(verifiedItems.reduce((acc, c) => acc + c.weighted_score, 0) * 100) / 100;
  const coveragePct = mergedCriteria.length > 0
    ? Math.round((verifiedItems.length / mergedCriteria.length) * 10000) / 100
    : incoming.evidence_coverage_pct;

  const verifiedMaxWeight = verifiedItems.reduce((acc, c) => acc + (typeof c.max_weight === 'number' ? c.max_weight : 0), 0);
  const indicatorFoundOnly =
    verifiedItems.length > 0 && verifiedMaxWeight > 0
      ? Math.round((totalWeighted / verifiedMaxWeight) * 1000) / 10
      : null;

  const mergedDocTypes = {
    ...(prev.doc_types || {}),
    ...(incoming.doc_types || {}),
  };
  const mergedIdentityByDocId = {
    ...(prev.identity_by_doc_id || {}),
    ...(incoming.identity_by_doc_id || {}),
  };
  const identityCandidates = [
    prev.identity_status,
    incoming.identity_status,
    ...Object.values(mergedIdentityByDocId),
  ].filter(Boolean);
  const mergedIdentityStatus =
    identityCandidates.reduce(
      (best, cur) => ((IDENTITY_AGGREGATE_PRIORITY[cur] || 0) > (IDENTITY_AGGREGATE_PRIORITY[best] || 0) ? cur : best),
      'NOT_FOUND_IN_DOC'
    ) as EvaluationAnalysisRun['identity_status'];

  const docsMap = new Map<string, NonNullable<EvaluationAnalysisRun['uploaded_documents']>[number]>();
  for (const d of [...(prev.uploaded_documents || []), ...(incoming.uploaded_documents || [])]) {
    docsMap.set(d.doc_id || d.document_id || d.filename, d);
  }

  const mergedFlagDetails = mergeSecurityFlagDetails(
    normalizeSecurityFlagDetails(prev),
    normalizeSecurityFlagDetails(incoming)
  );
  const mergedSecurityFlags = mergedFlagDetails.map((d) => d.message);

  return {
    ...incoming,
    identity_status: mergedIdentityStatus,
    doc_types: mergedDocTypes,
    identity_by_doc_id: mergedIdentityByDocId,
    has_ocr_required: Boolean(
      prev.has_ocr_required ||
        incoming.has_ocr_required ||
        mergedCriteria.some((c) => c.match_status === 'OCR_REQUIRED')
    ),
    criteria_results: mergedCriteria,
    uploaded_documents: Array.from(docsMap.values()),
    verified_overall_score: totalWeighted,
    indicator_score_found_only: indicatorFoundOnly,
    evidence_coverage_pct: coveragePct,
    manual_review_required: Boolean(prev.manual_review_required || incoming.manual_review_required || mergedSecurityFlags.length > 0),
    contradiction_count: mergedCriteria.filter((c) => c.is_contradiction).length,
    security_flags: mergedSecurityFlags,
    security_flag_details: mergedFlagDetails,
  };
}

function recomputeAnalysisRunAfterRemoval(
  prev: EvaluationAnalysisRun,
  removedRefIds: Set<string>,
  removedFilenames: Set<string>,
  removedDocIds: Set<string>,
  remainingFilesCount: number,
  remainingRowAttachmentsCount: number
): EvaluationAnalysisRun | null {
  const updatedCriteria = (prev.criteria_results || []).map((c) => {
    const shouldClear =
      removedRefIds.has(c.ref_id) ||
      Boolean(c.filename && removedFilenames.has(c.filename)) ||
      Boolean(c.document_id && removedDocIds.has(c.document_id));
    if (!shouldClear) return c;
    return {
      ...c,
      raw_score: null,
      effective_score: 0,
      weighted_score: 0,
      selected_option: null,
      extracted_value: null,
      match_status: 'NOT_FOUND' as const,
      confidence: 'LOW' as const,
      doc_authority: null,
      document_id: null,
      filename: null,
      unit_type: null,
      unit_ref: null,
      evidence_quote: null,
      quote_verified: false,
      storage_available: false,
      expiry_date: null,
      conflict_notes: null,
      reasoning: '',
      is_contradiction: false,
      override: null,
    };
  });

  const stillReferencedFilenames = new Set(
    updatedCriteria.map((c) => c.filename).filter(Boolean) as string[]
  );
  const remainingDocs = (prev.uploaded_documents || []).filter((d) => {
    const docId = d.doc_id || d.document_id || '';
    const isRemovedById = Boolean(docId && removedDocIds.has(docId));
    const isRemovedByName = removedFilenames.has(d.filename);
    return !(isRemovedById || isRemovedByName) || stillReferencedFilenames.has(d.filename);
  });
  const remainingDocIds = new Set(
    remainingDocs.map((d) => d.doc_id || d.document_id).filter(Boolean) as string[]
  );

  const nextDocTypes = Object.fromEntries(
    Object.entries(prev.doc_types || {}).filter(([docId]) => remainingDocIds.has(docId))
  );
  const nextIdentityByDocId = Object.fromEntries(
    Object.entries(prev.identity_by_doc_id || {}).filter(([docId]) => remainingDocIds.has(docId))
  ) as Record<string, EvaluationAnalysisRun['identity_status']>;
  const nextIdentityStatus = Object.values(nextIdentityByDocId).reduce(
    (best, cur) => ((IDENTITY_AGGREGATE_PRIORITY[cur] || 0) > (IDENTITY_AGGREGATE_PRIORITY[best] || 0) ? cur : best),
    'NOT_FOUND_IN_DOC' as EvaluationAnalysisRun['identity_status']
  );

  const verifiedItems = updatedCriteria.filter(isCriterionResultVerified);
  if (
    remainingFilesCount === 0 &&
    remainingRowAttachmentsCount === 0
  ) {
    return null;
  }

  const normalizedFlags = normalizeSecurityFlagDetails(prev);
  const removedNamesLower = Array.from(removedFilenames).map((n) => n.toLowerCase());
  const remainingFlagDetails =
    remainingDocs.length === 0 && remainingFilesCount === 0
      ? []
      : normalizedFlags.filter((entry) => {
          const removedById = Boolean(
            entry.document_id && removedDocIds.has(entry.document_id) && !remainingDocIds.has(entry.document_id)
          );
          const removedByName = Boolean(
            entry.filename && removedFilenames.has(entry.filename) && !stillReferencedFilenames.has(entry.filename)
          );
          const removedByText =
            !entry.document_id &&
            !entry.filename &&
            removedNamesLower.some((name) => entry.message.toLowerCase().includes(name));
          return !removedById && !removedByName && !removedByText;
        });
  const remainingSecurityFlags = remainingFlagDetails.map((d) => d.message);

  const totalWeighted = Math.round(verifiedItems.reduce((acc, c) => acc + c.weighted_score, 0) * 100) / 100;
  const coveragePct = updatedCriteria.length > 0
    ? Math.round((verifiedItems.length / updatedCriteria.length) * 10000) / 100
    : 0;
  const verifiedMaxWeight = verifiedItems.reduce((acc, c) => acc + (c.max_weight ?? 0), 0);
  const indicatorFoundOnly =
    verifiedItems.length > 0 && verifiedMaxWeight > 0
      ? Math.round((totalWeighted / verifiedMaxWeight) * 1000) / 10
      : null;

  const conflictCount = updatedCriteria.filter((c) => c.match_status === 'CONFLICTING_DOCS').length;
  const contradictionCount = updatedCriteria.filter((c) => c.is_contradiction).length;
  const hasOcrRequired = updatedCriteria.some((c) => c.match_status === 'OCR_REQUIRED');
  const hasReviewStatus = updatedCriteria.some(
    (c) =>
      c.is_contradiction ||
      (c.match_status !== 'NOT_FOUND' && REJECTED_MATCH_STATUSES.includes(c.match_status))
  );

  return {
    ...prev,
    identity_status: nextIdentityStatus,
    doc_types: nextDocTypes,
    identity_by_doc_id: nextIdentityByDocId,
    has_ocr_required: hasOcrRequired,
    criteria_results: updatedCriteria,
    uploaded_documents: remainingDocs,
    verified_overall_score: totalWeighted,
    indicator_score_found_only: indicatorFoundOnly,
    evidence_coverage_pct: coveragePct,
    contradiction_count: contradictionCount,
    conflict_count: conflictCount,
    security_flags: remainingSecurityFlags,
    security_flag_details: remainingFlagDetails,
    manual_review_required: Boolean(
      nextIdentityStatus === 'MISMATCH' ||
        hasOcrRequired ||
        conflictCount > 0 ||
        contradictionCount > 0 ||
        hasReviewStatus ||
        remainingSecurityFlags.length > 0
    ),
  };
}

const MODULE_TABS = [
  { id: 'M1', code: 'Module 1', name: 'Commercial Terms', moduleKey: 'commercial', activeColor: 'bg-indigo-600 text-white shadow-md shadow-indigo-600/30' },
  { id: 'M2', code: 'Module 2', name: 'Technical Capabilities', moduleKey: 'technical', activeColor: 'bg-sky-600 text-white shadow-md shadow-sky-600/30' },
  { id: 'M3', code: 'Module 3', name: 'Quality & Warranty', moduleKey: 'quality', activeColor: 'bg-emerald-600 text-white shadow-md shadow-emerald-600/30' },
  { id: 'M4', code: 'Module 4', name: 'Operational Delivery', moduleKey: 'delivery', activeColor: 'bg-purple-600 text-white shadow-md shadow-purple-600/30' },
  { id: 'M5', code: 'Module 5', name: 'Financial Stability', moduleKey: 'financial', activeColor: 'bg-amber-600 text-white shadow-md shadow-amber-600/30' },
  { id: 'M6', code: 'Module 6', name: 'Governance & ESG', moduleKey: 'governance', activeColor: 'bg-rose-600 text-white shadow-md shadow-rose-600/30' },
] as const;

export default function VendorQualificationForm({ onBack, onSuccess }: VendorQualificationFormProps) {
  const {
    addVendorEvaluation,
    addAuditLog,
    addFeedItem,
    showToast,
    setVendorSelfEvaluationCompleted,
    setVendorSelfEvaluationScore,
    currentUserSession,
  } = useApp();

  // The evaluation is attributed to the logged-in vendor. This loads that vendor's own
  // record, so the saved identity is the real one and not a fixed placeholder.
  const [myVendorRecord, setMyVendorRecord] = useState<VendorEntry | null>(null);
  useEffect(() => {
    let cancelled = false;
    async function loadMyVendorRecord() {
      const email = currentUserSession?.email;
      if (!email) return;
      try {
        const token = authClient.getToken();
        const res = await fetch(`/api/vendors/${encodeURIComponent(email)}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled && data.success && data.data) setMyVendorRecord(data.data);
      } catch {
        // Leave myVendorRecord null — falls back to session-derived identity below.
      }
    }
    loadMyVendorRecord();
    return () => {
      cancelled = true;
    };
  }, [currentUserSession?.email]);

  // Load previously submitted evaluation so the vendor can view and update it (always newest, no stale cache).
  const hasLoadedEvalRef = React.useRef(false);
  const isMountedRef = React.useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const [isLoadingEvaluation, setIsLoadingEvaluation] = useState<boolean>(Boolean(currentUserSession?.email));
  const fetchLatestEvaluation = React.useCallback(async (isCancelled: () => boolean = () => false, options?: { replace?: boolean }) => {
    const email = currentUserSession?.email;
    if (!email) {
      if (isMountedRef.current) setIsLoadingEvaluation(false);
      return;
    }
    if (!hasLoadedEvalRef.current && isMountedRef.current) {
      setIsLoadingEvaluation(true);
    }
    try {
      const token = authClient.getToken();
      const res = await fetch('/api/evaluations?limit=20', {
        cache: 'no-store',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) return;
      const json = await res.json();
      const list: VendorEvaluationRecord[] = Array.isArray(json?.data) ? json.data : [];
      if (isCancelled() || list.length === 0) return;

      const sorted = [...list].sort((a, b) => {
        const bMs = Date.parse(b.submissionDate) || 0;
        const aMs = Date.parse(a.submissionDate) || 0;
        if (bMs !== aMs) return bMs - aMs;
        return String(b.id).localeCompare(String(a.id));
      });
      const latest = sorted[0];

      setExistingEvalId(latest.id);
      setPreviousSubmission({
        submissionDate: latest.submissionDate,
        overallScore: Number(latest.overallScore) || 0,
        status: latest.status,
      });
      const excludedRefSet = new Set(latest.excluded_ref_ids || []);
      const retainedRefSet = Array.isArray(latest.retained_ref_ids) ? new Set(latest.retained_ref_ids) : null;
      const naRefSet = new Set(latest.not_applicable_ref_ids || []);
      if (Array.isArray(latest.questionBreakdown)) {
        for (const qb of latest.questionBreakdown) {
          if (qb?.refId && (qb.is_not_applicable === true || qb.compliance_status === 'NOT_APPLICABLE')) {
            naRefSet.add(qb.refId);
          }
        }
      }
      if (latest.evidenceRun) {
        const rawHydratedCriteria = latest.evidenceRun.criteria_results || latest.evidenceRun.evidence || [];
        const hydratedCriteria = rawHydratedCriteria.map((c) => {
          const rev = latest.criterionReviews?.[c.ref_id];
          const hasManualOv = Boolean(
            rev &&
              rev.manual_override_raw_score !== null &&
              rev.manual_override_raw_score !== undefined &&
              Number.isFinite(Number(rev.manual_override_raw_score))
          );
          if (!hasManualOv && (naRefSet.has(c.ref_id) || c.is_not_applicable === true || c.match_status === 'NOT_APPLICABLE')) {
            return {
              ...c,
              is_not_applicable: true,
              compliance_status: 'NOT_APPLICABLE',
              effective_max_weight: 0,
              raw_score: null,
              effective_score: 0,
              weighted_score: 0,
              match_status: 'NOT_APPLICABLE' as const,
              document_id: null,
              filename: null,
              evidence_quote: null,
              quote_verified: false,
              storage_available: false,
              reasoning: '',
              is_contradiction: false,
              override: null,
            };
          }
          const isExcluded = excludedRefSet.has(c.ref_id) || (retainedRefSet !== null && !retainedRefSet.has(c.ref_id));
          if (!isExcluded) return c;
          return {
            ...c,
            raw_score: null,
            effective_score: 0,
            weighted_score: 0,
            match_status: 'NOT_FOUND' as const,
            document_id: null,
            filename: null,
            evidence_quote: null,
            quote_verified: false,
            storage_available: false,
            reasoning: '',
            is_contradiction: false,
            override: null,
          };
        });
        const normalizedHydratedRun: EvaluationAnalysisRun = {
          ...latest.evidenceRun,
          criteria_results: hydratedCriteria,
        };
        if (options?.replace) {
          rowRunIdRef.current = {};
        }
        if (normalizedHydratedRun.run_id) {
          for (const c of hydratedCriteria) {
            if (c?.ref_id && (c.filename || c.document_id) && !rowRunIdRef.current[c.ref_id]) {
              rowRunIdRef.current[c.ref_id] = normalizedHydratedRun.run_id;
            }
          }
        }
        setAnalysisRun((prev) => (options?.replace ? normalizedHydratedRun : prev || normalizedHydratedRun));
      } else if (options?.replace) {
        setAnalysisRun(null);
      }
      if (latest.criterionReviews && typeof latest.criterionReviews === 'object') {
        setCriterionReviews(latest.criterionReviews);
      } else if (Array.isArray(latest.questionBreakdown)) {
        const derived: Record<string, CriterionReviewRecord> = {};
        for (const item of latest.questionBreakdown) {
          if (item?.refId && (item.remark_status === 'APPROVED' || item.remark_status === 'REJECTED' || item.reviewer_note)) {
            derived[item.refId] = {
              evaluation_id: latest.id,
              ref_id: item.refId,
              vendor_remarks: item.vendor_remarks ?? item.remarks ?? '',
              remark_status: item.remark_status || 'NONE',
              reviewer_note: item.reviewer_note ?? null,
              original_ai_raw_score: item.original_ai_raw_score ?? null,
              original_ai_weighted_score: item.original_ai_weighted_score ?? null,
              manual_override_raw_score: item.manual_override_raw_score ?? null,
              manual_override_weighted_score: item.manual_override_weighted_score ?? null,
              reviewed_by_user_id: item.reviewed_by_user_id ?? null,
              reviewed_by_role: item.reviewed_by_role ?? null,
              reviewed_by_name: item.reviewed_by_name ?? null,
              reviewed_at: item.reviewed_at ?? null,
            };
          }
        }
        setCriterionReviews(derived);
      } else if (options?.replace) {
        setCriterionReviews({});
      }

      if (Array.isArray(latest.questionBreakdown) && latest.questionBreakdown.length > 0) {
        const byRef = new Map(latest.questionBreakdown.map((item) => [item.refId, item]));
        const hydratedCriteria = latest.evidenceRun?.criteria_results || latest.evidenceRun?.evidence || [];
        const criteriaByRef = new Map(hydratedCriteria.map((c) => [c.ref_id, c]));
        const activeRunFilenames = new Set(
          [
            ...(latest.evidenceRun?.uploaded_documents || []).map((d) => d.filename),
            ...hydratedCriteria
              .filter((c) => !excludedRefSet.has(c.ref_id) && (retainedRefSet === null || retainedRefSet.has(c.ref_id)))
              .map((c) => c.filename),
          ].filter(Boolean) as string[]
        );
        const docsByCriteria = new Map(
          latest.documents.map((doc) => [doc.type, doc.name === 'Not Provided (Optional)' ? '' : doc.name])
        );
        setQState((prev) => {
          const next = { ...prev };
          for (const [refId, current] of Object.entries(prev)) {
            const saved = byRef.get(refId);
            const ev = criteriaByRef.get(refId);
            if (!saved && !ev) continue;
            const isExcluded = excludedRefSet.has(refId) || (retainedRefSet !== null && !retainedRefSet.has(refId));
            const rev = latest.criterionReviews?.[refId];
            const hasManualOv = Boolean(
              rev &&
                rev.manual_override_raw_score !== null &&
                rev.manual_override_raw_score !== undefined &&
                Number.isFinite(Number(rev.manual_override_raw_score))
            );
            const isNA =
              !hasManualOv &&
              Boolean(
                naRefSet.has(refId) ||
                  saved?.is_not_applicable === true ||
                  saved?.compliance_status === 'NOT_APPLICABLE' ||
                  ev?.is_not_applicable === true ||
                  ev?.match_status === 'NOT_APPLICABLE'
              );
            // Never fall back to stale evidenceRun filename when the submitted breakdown recorded an empty attachmentName
            const candidateName = isExcluded || isNA
              ? ''
              : saved !== undefined
              ? saved.attachmentName || ''
              : docsByCriteria.get(current.criteria) || ev?.filename || '';
            const activeAttachmentName =
              candidateName && activeRunFilenames.has(candidateName) ? candidateName : '';
            const dynamicMaxWeight =
              ev && typeof ev.max_weight === 'number' && ev.max_weight > 0 ? ev.max_weight : current.maxWeight;
            const dynamicRawMax = getCriterionRawMax(ev?.raw_max ?? current.options);
            const resolvedScore = resolveLegacyAdvanceOptionScore(
              refId,
              saved && typeof saved.score === 'number' ? saved.score : undefined,
              ev?.selected_option
            );
            const nextScore = isNA ? 0 : typeof resolvedScore === 'number' ? resolvedScore : current.score;
            const nextWeighted = isNA
              ? 0
              : dynamicMaxWeight !== current.maxWeight || (typeof resolvedScore === 'number' && resolvedScore !== saved?.score)
              ? computeWeightedPoints(nextScore, dynamicMaxWeight, dynamicRawMax)
              : saved && typeof saved.weightedScore === 'number'
              ? saved.weightedScore
              : computeWeightedPoints(nextScore, dynamicMaxWeight, dynamicRawMax);
            next[refId] = {
              ...current,
              maxWeight: dynamicMaxWeight,
              isNotApplicable: isNA,
              score: nextScore,
              weightedScore: nextWeighted,
              attachmentName: activeAttachmentName,
              remarks: saved?.remarks || '',
            };
          }
          return next;
        });
      }
    } catch {
      // Leave default form state if no previous evaluation can be fetched.
    } finally {
      hasLoadedEvalRef.current = true;
      if (isMountedRef.current && !isCancelled()) setIsLoadingEvaluation(false);
    }
  }, [currentUserSession?.email]);

  useEffect(() => {
    let cancelled = false;
    void fetchLatestEvaluation(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [fetchLatestEvaluation]);

  const [activeTab, setActiveTab] = useState<'M1' | 'M2' | 'M3' | 'M4' | 'M5' | 'M6'>('M1');
  const [viewAllModules, setViewAllModules] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [evaluationResult, setEvaluationResult] = useState<VendorEvaluationRecord | null>(null);
  const [existingEvalId, setExistingEvalId] = useState<string | null>(null);
  const [previousSubmission, setPreviousSubmission] = useState<{ submissionDate: string; overallScore: number; status: string } | null>(null);
  const [manualReviewAttempts, setManualReviewAttempts] = useState<Record<string, number>>({});
  const [draftRescannedRefs, setDraftRescannedRefs] = useState<string[]>([]);
  const manualReviewScopeKey = currentUserSession?.id || currentUserSession?.email || '';

  useEffect(() => {
    if (!manualReviewScopeKey) {
      setManualReviewAttempts({});
      return;
    }
    setManualReviewAttempts(readManualReviewAttempts(manualReviewScopeKey));
  }, [manualReviewScopeKey]);

  const recordScanOutcomeAttempts = (
    criteriaResults: CriterionEvidenceResult[] | undefined,
    targetRefId?: string
  ) => {
    if (!Array.isArray(criteriaResults) || criteriaResults.length === 0) return;
    const touchedDraftRefs: string[] = [];
    const clearedDraftRefs: string[] = [];
    for (const c of criteriaResults) {
      if (!c?.ref_id) continue;
      if (targetRefId && c.ref_id !== targetRefId) continue;
      if (c.match_status === 'NEEDS_MANUAL_REVIEW') {
        touchedDraftRefs.push(c.ref_id);
      } else if (c.match_status === 'VERIFIED_MATCH') {
        clearedDraftRefs.push(c.ref_id);
      }
    }
    if (touchedDraftRefs.length === 0 && clearedDraftRefs.length === 0) return;

    setManualReviewAttempts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const rid of touchedDraftRefs) {
        next[rid] = (next[rid] || 0) + 1;
        changed = true;
      }
      for (const rid of clearedDraftRefs) {
        if (next[rid]) {
          delete next[rid];
          changed = true;
        }
      }
      if (changed && manualReviewScopeKey) {
        writeManualReviewAttempts(manualReviewScopeKey, next);
      }
      return changed ? next : prev;
    });

    setDraftRescannedRefs((prev) => {
      const nextSet = new Set(prev);
      for (const rid of touchedDraftRefs) nextSet.add(rid);
      for (const rid of clearedDraftRefs) nextSet.delete(rid);
      return Array.from(nextSet);
    });
  };

  const getManualReviewCopyOptions = (refId: string) => ({
    isVendorView: true,
    isSubmitted: Boolean(existingEvalId && !draftRescannedRefs.includes(refId)),
    attemptCount: manualReviewAttempts[refId] || 0,
  });
  const [showDetailedReportModal, setShowDetailedReportModal] = useState(false);
  const [uploadedFiles, setUploadedFiles] = useState<File[]>([]);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [analyzingDocs, setAnalyzingDocs] = useState(false);
  const [analysisRun, setAnalysisRun] = useState<EvaluationAnalysisRun | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [rowScanState, setRowScanState] = useState<Record<string, RowScanEntry>>({});
  const [scannedRunIds, setScannedRunIds] = useState<string[]>([]);
  const [criterionReviews, setCriterionReviews] = useState<Record<string, CriterionReviewRecord>>({});
  const [lowMatchNote, setLowMatchNote] = useState<{ items: Array<{ refId: string; pct: number }>; key: number } | null>(null);
  const [lowMatchRefs, setLowMatchRefs] = useState<Record<string, number>>({});
  const lowMatchTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const rowScanSeqRef = React.useRef<Record<string, number>>({});
  const rowRunIdRef = React.useRef<Record<string, string>>({});
  const topScanSeqRef = React.useRef(0);
  const scanQueueRef = React.useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    return () => {
      if (lowMatchTimerRef.current) {
        clearTimeout(lowMatchTimerRef.current);
        lowMatchTimerRef.current = null;
      }
    };
  }, []);

  const dismissLowMatchNote = React.useCallback(() => {
    if (lowMatchTimerRef.current) {
      clearTimeout(lowMatchTimerRef.current);
      lowMatchTimerRef.current = null;
    }
    setLowMatchNote(null);
  }, []);

  const triggerLowMatchNoteFromResults = React.useCallback(
    (results: CriterionEvidenceResult[] | undefined, sourceQState: Record<string, QuestionFormState>, targetRefId?: string) => {
      if (!Array.isArray(results) || results.length === 0) return;
      const qualifying: Array<{ refId: string; pct: number }> = [];
      const clearedRefs: string[] = [];

      for (const item of results) {
        if (!item || !item.ref_id) continue;
        if (targetRefId && item.ref_id !== targetRefId) continue;
        const maxWeight = sourceQState[item.ref_id]?.maxWeight ?? item.max_weight ?? 0;
        const isVerified = isCriterionResultVerified(item);
        if (!isVerified || !(Number(item.weighted_score) > 0) || !(maxWeight > 0)) {
          clearedRefs.push(item.ref_id);
          continue;
        }
        const badge = formatVerifiedMatchBadge({
          weightedScore: item.weighted_score,
          maxWeight,
          rawScore: item.raw_score,
          evidenceRawScore: item.evidence_raw_score ?? item.raw_score,
          selfClaimedScore: sourceQState[item.ref_id]?.score,
          isContradiction: item.is_contradiction,
          hasOverride: Boolean(item.override),
        });
        if (badge.pct > 0 && badge.pct < 95) {
          qualifying.push({ refId: item.ref_id, pct: badge.pct });
        } else {
          clearedRefs.push(item.ref_id);
        }
      }

      if (clearedRefs.length > 0 || qualifying.length > 0) {
        setLowMatchRefs((prev) => {
          const next = { ...prev };
          for (const ref of clearedRefs) delete next[ref];
          for (const q of qualifying) next[q.refId] = q.pct;
          return next;
        });
      }

      if (qualifying.length === 0) return;
      if (lowMatchTimerRef.current) {
        clearTimeout(lowMatchTimerRef.current);
      }
      setLowMatchNote({ items: qualifying, key: Date.now() });
      lowMatchTimerRef.current = setTimeout(() => {
        setLowMatchNote(null);
        lowMatchTimerRef.current = null;
      }, 10_000);
    },
    []
  );

  const localPreviewUrlsRef = React.useRef<Map<string, string>>(new Map());
  useEffect(() => {
    const urls = localPreviewUrlsRef.current;
    return () => {
      urls.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke failures on unmounted environment mocks
        }
      });
      urls.clear();
    };
  }, []);

  const INLINE_PREVIEW_MIMES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
  const revokeFilePreviewUrl = (fileKey: string) => {
    const existing = localPreviewUrlsRef.current.get(fileKey);
    if (existing) {
      URL.revokeObjectURL(existing);
      localPreviewUrlsRef.current.delete(fileKey);
    }
  };

  const handlePreviewLocalFile = (file: File) => {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
    const key = `${file.name}::${file.size}`;
    let objectUrl = localPreviewUrlsRef.current.get(key);
    if (!objectUrl) {
      objectUrl = URL.createObjectURL(file);
      localPreviewUrlsRef.current.set(key, objectUrl);
    }
    const mime = file.type.split(';')[0].trim().toLowerCase();
    if (INLINE_PREVIEW_MIMES.has(mime) || /\.pdf$/i.test(file.name)) {
      window.open(objectUrl, '_blank', 'noopener,noreferrer');
    } else {
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = file.name;
      a.click();
    }
  };

  const handlePreviewRowAttachment = async (filename: string, download = false) => {
    if (!download) {
      const localFile = uploadedFiles.find((f) => f.name === filename);
      if (localFile) {
        handlePreviewLocalFile(localFile);
        return;
      }
    }
    const storedDoc = (analysisRun?.uploaded_documents || []).find(
      (d) => d.filename === filename && d.storage_available
    );
    const storedDocId = storedDoc?.doc_id || storedDoc?.document_id;
    if (!storedDocId) return;
    const res = await fetchEvaluationDocumentBlob(existingEvalId || 'pending', storedDocId, download);
    if ('error' in res) {
      showToast(download ? 'Download Failed' : 'Preview Failed', res.error, 'warning');
      return;
    }
    const objectUrl = URL.createObjectURL(res.blob);
    const mime = res.contentType.split(';')[0].trim().toLowerCase();
    if (!download && INLINE_PREVIEW_MIMES.has(mime)) {
      window.open(objectUrl, '_blank', 'noopener,noreferrer');
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    } else {
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = res.filename || filename;
      a.click();
      URL.revokeObjectURL(objectUrl);
    }
  };

  // 24 Detailed Question States with their specific descriptive options
  const [qState, setQState] = useState<Record<string, QuestionFormState>>({
    // Every question below used to start pre-filled with a fake attachment, a
    // near-max score, and a fabricated "verified" remark — a vendor could
    // submit without touching anything and score ~94% on fictitious evidence
    // (BUGS.md #50). Defaults now start at the *lowest* value actually offered
    // by that question's own options (the "unproven / no evidence" answer,
    // since not every question offers a literal 0), with no attachment and no
    // remarks, so a genuine compliance claim requires the vendor to actually
    // make it.
    'M1-Q1': {
      refId: 'M1-Q1', pillarId: 'M1', pillarName: 'Commercial Terms (25%)', criteria: 'Commercial Payment Terms', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 6.25, remarks: '',
      options: [
        { label: 'Net 60+ Days (5 pts - Optimal)', value: 5 },
        { label: 'Net 30 Days (4 pts - Standard)', value: 4 },
        { label: 'Net 15 Days (2 pts)', value: 2 },
        { label: 'Below 50% Advance Payment (1 pt)', value: 1 },
        { label: '50-100% Advance Payment (0 pts)', value: 0 }
      ]
    },
    'M1-Q2': {
      refId: 'M1-Q2', pillarId: 'M1', pillarName: 'Commercial Terms (25%)', criteria: 'Fixed Price Contract (12 Mo)', attachmentName: '', score: 1, weightedScore: 1.25, maxWeight: 6.25, remarks: '',
      options: [
        { label: 'Yes (Fixed 12 Months - 5 pts)', value: 5 },
        { label: 'No (Variable Pricing - 1 pt)', value: 1 }
      ]
    },
    'M1-Q3': {
      refId: 'M1-Q3', pillarId: 'M1', pillarName: 'Commercial Terms (25%)', criteria: 'Inclusivity of Freight (DDP)', attachmentName: '', score: 1, weightedScore: 1.25, maxWeight: 6.25, remarks: '',
      options: [
        { label: 'Full DDP / Door Delivery Included (5 pts)', value: 5 },
        { label: 'FOR Destination Only (No Door Delivery) (3 pts)', value: 3 },
        { label: 'Ex-Works Only (Freight Extra - 1 pt)', value: 1 }
      ]
    },
    'M1-Q4': {
      refId: 'M1-Q4', pillarId: 'M1', pillarName: 'Commercial Terms (25%)', criteria: 'Volume Tier Discounting', attachmentName: '', score: 1, weightedScore: 1.25, maxWeight: 6.25, remarks: '',
      options: [
        { label: '> 5% Volume Discount (5 pts)', value: 5 },
        { label: '2% - 5% Volume Discount (3 pts)', value: 3 },
        { label: '0% / No Volume Discount (1 pt)', value: 1 }
      ]
    },

    'M2-Q1': {
      refId: 'M2-Q1', pillarId: 'M2', pillarName: 'Technical Capabilities (15%)', criteria: 'BOQ Spec Compliance', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 3.75, remarks: '',
      options: [
        { label: '100% Full Spec Compliance (5 pts)', value: 5 },
        { label: 'Partial Compliance / Deviations (2 pts)', value: 2 },
        { label: 'Non-Compliant (0 pts)', value: 0 }
      ]
    },
    'M2-Q2': {
      refId: 'M2-Q2', pillarId: 'M2', pillarName: 'Technical Capabilities (15%)', criteria: 'Equipment Automation', attachmentName: '', score: 1, weightedScore: 0.75, maxWeight: 3.75, remarks: '',
      options: [
        { label: 'Fully Automated / Robotic CNC Lines (5 pts)', value: 5 },
        { label: 'Semi-Automated Lines (3 pts)', value: 3 },
        { label: 'Manual Machining Lines (1 pt)', value: 1 }
      ]
    },
    'M2-Q3': {
      refId: 'M2-Q3', pillarId: 'M2', pillarName: 'Technical Capabilities (15%)', criteria: 'In-House R&D / Testing', attachmentName: '', score: 1, weightedScore: 0.75, maxWeight: 3.75, remarks: '',
      options: [
        { label: 'Yes + Lab Accreditation Cert (5 pts)', value: 5 },
        { label: 'No In-House Lab (1 pt)', value: 1 }
      ]
    },
    'M2-Q4': {
      refId: 'M2-Q4', pillarId: 'M2', pillarName: 'Technical Capabilities (15%)', criteria: '24/7 Technical Support', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 3.75, remarks: '',
      options: [
        { label: '24/7 On-Site Engineering Support (5 pts)', value: 5 },
        { label: 'Remote Engineering Support Only (3 pts)', value: 3 },
        { label: 'No Post-Sales Support (0 pts)', value: 0 }
      ]
    },

    'M3-Q1': {
      refId: 'M3-Q1', pillarId: 'M3', pillarName: 'Quality & Warranty (20%)', criteria: 'ISO Certification', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 5.00, remarks: '',
      options: [
        { label: 'ISO Certification Verified Upload (5 pts)', value: 5 },
        { label: 'No ISO Quality Certification (0 pts)', value: 0 }
      ]
    },
    'M3-Q2': {
      refId: 'M3-Q2', pillarId: 'M3', pillarName: 'Quality & Warranty (20%)', criteria: 'Defect Rate (%)', attachmentName: '', score: 1, weightedScore: 1.00, maxWeight: 5.00, remarks: '',
      options: [
        { label: '< 0.05% Defect Rate (5 pts - Six Sigma)', value: 5 },
        { label: '0.05% - 0.1% (3 pts)', value: 3 },
        { label: '> 0.1% (1 pt)', value: 1 }
      ]
    },
    'M3-Q3': {
      refId: 'M3-Q3', pillarId: 'M3', pillarName: 'Quality & Warranty (20%)', criteria: 'Comprehensive Warranty', attachmentName: '', score: 1, weightedScore: 1.00, maxWeight: 5.00, remarks: '',
      options: [
        { label: '≥ 24 Months Warranty (5 pts)', value: 5 },
        { label: '12 - 23 Months Warranty (3 pts)', value: 3 },
        { label: '< 12 Months Warranty (1 pt)', value: 1 }
      ]
    },
    'M3-Q4': {
      refId: 'M3-Q4', pillarId: 'M3', pillarName: 'Quality & Warranty (20%)', criteria: 'Batch Traceability (RFID)', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 5.00, remarks: '',
      options: [
        { label: 'RFID batch tracing (5 pts)', value: 5 },
        { label: 'Manual log tracking (3 pts)', value: 3 },
        { label: 'No traceability (0 pts)', value: 0 }
      ]
    },

    'M4-Q1': {
      refId: 'M4-Q1', pillarId: 'M4', pillarName: 'Operational Delivery (20%)', criteria: 'Verified OTIF Rate', attachmentName: '', score: 1, weightedScore: 1.00, maxWeight: 5.00, remarks: '',
      options: [
        { label: '≥ 95% OTIF delivery rate (5 pts)', value: 5 },
        { label: '90% - 94% OTIF (3 pts)', value: 3 },
        { label: '< 90% OTIF (1 pt)', value: 1 }
      ]
    },
    'M4-Q2': {
      refId: 'M4-Q2', pillarId: 'M4', pillarName: 'Operational Delivery (20%)', criteria: 'Manufacturing Lead Time', attachmentName: '', score: 1, weightedScore: 1.00, maxWeight: 5.00, remarks: '',
      options: [
        { label: 'Standard lead time <= 12 days (SLA) (5 pts)', value: 5 },
        { label: '13-15 days (3 pts)', value: 3 },
        { label: '> 15 days (1 pt)', value: 1 }
      ]
    },
    'M4-Q3': {
      refId: 'M4-Q3', pillarId: 'M4', pillarName: 'Operational Delivery (20%)', criteria: 'Capacity Utilization Rate', attachmentName: '', score: 1, weightedScore: 1.00, maxWeight: 5.00, remarks: '',
      options: [
        { label: '60% - 85% capacity utilization (5 pts - Optimal)', value: 5 },
        { label: '86% - 95% capacity (3 pts)', value: 3 },
        { label: '> 95% or < 60% capacity (1 pt)', value: 1 }
      ]
    },
    'M4-Q4': {
      refId: 'M4-Q4', pillarId: 'M4', pillarName: 'Operational Delivery (20%)', criteria: 'Disaster Recovery (BCP)', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 5.00, remarks: '',
      options: [
        { label: 'Active tested BCP Plan (5 pts)', value: 5 },
        { label: 'No active BCP Plan (0 pts)', value: 0 }
      ]
    },

    'M5-Q1': {
      refId: 'M5-Q1', pillarId: 'M5', pillarName: 'Financial Stability (10%)', criteria: 'Annual Financial Turnover', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 2.50, remarks: '',
      options: [
        { label: 'More than ₹5 Cr (5 pts)', value: 5 },
        { label: '₹1 Cr to ₹5 Cr (3 pts)', value: 3 },
        { label: 'Less than ₹1 Cr (0 pts)', value: 0 }
      ]
    },
    'M5-Q2': {
      refId: 'M5-Q2', pillarId: 'M5', pillarName: 'Financial Stability (10%)', criteria: 'Credit Rating Score', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 2.50, remarks: '',
      options: [
        { label: 'Investment Grade (AAA/A/BBB) (5 pts)', value: 5 },
        { label: 'Non-Investment Grade (0 pts)', value: 0 }
      ]
    },
    'M5-Q3': {
      refId: 'M5-Q3', pillarId: 'M5', pillarName: 'Financial Stability (10%)', criteria: 'Current Liquidity Ratio', attachmentName: '', score: 2, weightedScore: 1.00, maxWeight: 2.50, remarks: '',
      options: [
        { label: 'Current ratio >= 1.5 (5 pts)', value: 5 },
        { label: 'Current ratio < 1.5 (2 pts)', value: 2 }
      ]
    },
    'M5-Q4': {
      refId: 'M5-Q4', pillarId: 'M5', pillarName: 'Financial Stability (10%)', criteria: 'Active Litigation Claims', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 2.50, remarks: '',
      options: [
        { label: 'No active litigation claims (5 pts)', value: 5 },
        { label: 'Active litigation claims (0 pts)', value: 0 }
      ]
    },

    'M6-Q1': {
      refId: 'M6-Q1', pillarId: 'M6', pillarName: 'Governance & ESG (10%)', criteria: 'Statutory KYC & Tax Uploads', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 2.50, remarks: '',
      options: [
        { label: 'GSTIN, PAN & statutory compliance verified (5 pts)', value: 5 },
        { label: 'Pending verification (0 pts)', value: 0 }
      ]
    },
    'M6-Q2': {
      refId: 'M6-Q2', pillarId: 'M6', pillarName: 'Governance & ESG (10%)', criteria: 'ISO 14001 / ISO 45001 Certs', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 2.50, remarks: '',
      options: [
        { label: 'ISO 14001 + 45001 certificates (5 pts)', value: 5 },
        { label: 'Single certificate only (3 pts)', value: 3 },
        { label: 'No certifications (0 pts)', value: 0 }
      ]
    },
    'M6-Q3': {
      refId: 'M6-Q3', pillarId: 'M6', pillarName: 'Governance & ESG (10%)', criteria: 'Anti-Bribery & Ethics Policy', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 2.50, remarks: '',
      options: [
        { label: 'Signed Code of Conduct & Ethics (5 pts)', value: 5 },
        { label: 'Pending Code signing (0 pts)', value: 0 }
      ]
    },
    'M6-Q4': {
      refId: 'M6-Q4', pillarId: 'M6', pillarName: 'Governance & ESG (10%)', criteria: 'ISO 27001 / GDPR Privacy', attachmentName: '', score: 0, weightedScore: 0, maxWeight: 2.50, remarks: '',
      options: [
        { label: 'ISO 27001 / GDPR Privacy (5 pts)', value: 5 },
        { label: 'GDPR compliance only (3 pts)', value: 3 },
        { label: 'No active privacy framework (0 pts)', value: 0 }
      ]
    }
  });

  const [naRemarkFocus, setNaRemarkFocus] = useState<{ refId: string; key: number } | null>(null);
  const [naValidationMissingRefs, setNaValidationMissingRefs] = useState<string[]>([]);

  const updateQuestionScore = (refId: string, rawValue: string | number) => {
    if (isNotApplicableSelection(rawValue)) {
      const removedFileName = qState[refId]?.attachmentName || '';
      rowScanSeqRef.current[refId] = (rowScanSeqRef.current[refId] || 0) + 1;
      delete rowRunIdRef.current[refId];
      setRowScanState((prev) => {
        if (!prev[refId]) return prev;
        const next = { ...prev };
        delete next[refId];
        return next;
      });
      setLowMatchRefs((prev) => {
        if (!(refId in prev)) return prev;
        const next = { ...prev };
        delete next[refId];
        return next;
      });
      if (removedFileName) {
        setUploadedFiles((prev) => {
          const stillUsed = Object.values(qState).some(
            (q) => q.refId !== refId && q.attachmentName === removedFileName
          );
          if (stillUsed) return prev;
          return prev.filter((f) => f.name !== removedFileName);
        });
      }
      setQState((prev) => {
        const q = prev[refId];
        return {
          ...prev,
          [refId]: { ...q, isNotApplicable: true, score: 0, weightedScore: 0, attachmentName: '' },
        };
      });
      return;
    }
    const value = Number(rawValue);
    setNaValidationMissingRefs((prev) => (prev.includes(refId) ? prev.filter((r) => r !== refId) : prev));
    setQState((prev) => {
      const q = prev[refId];
      const newWeighted = computeWeightedPoints(value, q.maxWeight, getCriterionRawMax(q.options));
      return {
        ...prev,
        [refId]: { ...q, isNotApplicable: false, score: value, weightedScore: newWeighted },
      };
    });
  };

  const updateQuestionRemarks = (refId: string, text: string) => {
    if (text.trim()) {
      setNaValidationMissingRefs((prev) => (prev.includes(refId) ? prev.filter((r) => r !== refId) : prev));
    }
    setQState((prev) => ({
      ...prev,
      [refId]: { ...prev[refId], remarks: text },
    }));
  };

  const buildSelfScores = (sourceState: Record<string, QuestionFormState>) => {
    const scores: Record<string, number> = {};
    for (const [id, q] of Object.entries(sourceState)) {
      scores[id] = q.score;
    }
    return scores;
  };

  const runRowAutoScan = (
    refId: string,
    fileObj: File,
    currentQState: Record<string, QuestionFormState>,
    initialWarning?: string | null
  ) => {
    const nextSeq = (rowScanSeqRef.current[refId] || 0) + 1;
    rowScanSeqRef.current[refId] = nextSeq;

    setRowScanState((prev) => ({
      ...prev,
      [refId]: { status: 'scanning', filename: fileObj.name, file: fileObj },
    }));
    setAnalysisError(initialWarning ?? null);

    scanQueueRef.current = scanQueueRef.current
      .catch(() => {})
      .then(async () => {
        if (!isMountedRef.current || rowScanSeqRef.current[refId] !== nextSeq) return;
        const selfScores = buildSelfScores(currentQState);
        const res = await analyzeEvaluationDocuments({
          files: [fileObj],
          selfScores,
          targetRefId: refId,
        });
        if (!isMountedRef.current || rowScanSeqRef.current[refId] !== nextSeq) return;
        if (!res.success || !res.data) {
          const msg = res.error || 'Document scan failed. Click Retry to try again.';
          setRowScanState((prev) => ({
            ...prev,
            [refId]: { status: 'error', filename: fileObj.name, file: fileObj, error: msg },
          }));
          setAnalysisError(msg);
          return;
        }
        const scanData = res.data;
        if (scanData.run_id) {
          const prevRowRunId = rowRunIdRef.current[refId];
          rowRunIdRef.current[refId] = scanData.run_id;
          setScannedRunIds((prev) => {
            const filtered =
              prevRowRunId && prevRowRunId !== scanData.run_id
                ? prev.filter((id) => id !== prevRowRunId)
                : prev;
            return filtered.includes(scanData.run_id) ? filtered : [...filtered, scanData.run_id];
          });
        }
        setAnalysisRun((prev) => mergeAnalysisRuns(prev, scanData, refId));
        recordScanOutcomeAttempts(scanData.criteria_results, refId);
        const matched = (scanData.criteria_results || []).find((c) => c.ref_id === refId);
        const isVerified = isCriterionResultVerified(matched);
        setRowScanState((prev) => ({
          ...prev,
          [refId]: {
            status: isVerified ? 'verified' : 'rejected',
            filename: fileObj.name,
            file: fileObj,
          },
        }));
        triggerLowMatchNoteFromResults(scanData.criteria_results, currentQState, refId);
      });
  };

  const handleFileUpload = (refId: string, filename: string, fileObj?: File) => {
    if (fileObj) {
      const preFlight = validateEvaluationFilesPreFlight([fileObj]);
      if (preFlight.error) {
        setAnalysisError(preFlight.error);
        return;
      }
      const updatedQState = {
        ...qState,
        [refId]: { ...qState[refId], attachmentName: filename },
      };
      setQState(updatedQState);
      setUploadedFiles((prev) => (prev.some((f) => f.name === fileObj.name && f.size === fileObj.size) ? prev : [...prev, fileObj]));
      if (preFlight.warning) {
        setAnalysisError(preFlight.warning);
      }
      runRowAutoScan(refId, fileObj, updatedQState, preFlight.warning);
      return;
    }
    const updatedQState = {
      ...qState,
      [refId]: { ...qState[refId], attachmentName: filename },
    };
    setQState(updatedQState);
    showToast('File Attached', `Document "${filename}" attached to ${refId}.`, 'success');
  };

  const handleRemoveAttachedFile = ({ refId, fileIndex }: { refId?: string; fileIndex?: number }) => {
    const targetFile = typeof fileIndex === 'number' ? uploadedFiles[fileIndex] : undefined;
    const targetFilename = targetFile?.name || (refId ? qState[refId]?.attachmentName || '' : '');
    const boundAffectedRefs = refId
      ? [refId]
      : Object.values(qState)
          .filter((q) => q.attachmentName === targetFilename)
          .map((q) => q.refId);
    const affectedRefSet = new Set(boundAffectedRefs);
    const sharedByOtherRow =
      Boolean(refId) &&
      Object.values(qState).some((q) => q.refId !== refId && q.attachmentName === targetFilename);
    const shouldDropFile = typeof fileIndex === 'number' || !sharedByOtherRow;

    const removedFilenames = new Set<string>(shouldDropFile && targetFilename ? [targetFilename] : []);
    const removedDocIds = new Set<string>();
    if (shouldDropFile && targetFilename) {
      for (const d of analysisRun?.uploaded_documents || []) {
        if (d.filename === targetFilename) {
          const docId = d.doc_id || d.document_id;
          if (docId) removedDocIds.add(docId);
        }
      }
      for (const c of analysisRun?.criteria_results || []) {
        if (c.filename === targetFilename || (c.document_id && removedDocIds.has(c.document_id))) {
          affectedRefSet.add(c.ref_id);
        }
      }
    }
    const affectedRefs = Array.from(affectedRefSet);

    const removedRunIds = new Set<string>();
    const erroredMessages: string[] = [];
    for (const rid of affectedRefs) {
      rowScanSeqRef.current[rid] = (rowScanSeqRef.current[rid] || 0) + 1;
      const runId = rowRunIdRef.current[rid];
      if (runId) {
        removedRunIds.add(runId);
        delete rowRunIdRef.current[rid];
      }
      const scanEntry = rowScanState[rid];
      if (scanEntry?.status === 'error' && scanEntry.error) {
        erroredMessages.push(scanEntry.error);
      }
    }

    const nextUploadedFiles = shouldDropFile
      ? typeof fileIndex === 'number'
        ? uploadedFiles.filter((_, i) => i !== fileIndex)
        : uploadedFiles.filter((f) => f.name !== targetFilename)
      : uploadedFiles;
    const remainingRowAttachmentsCount = Object.values(qState).filter(
      (q) => !affectedRefSet.has(q.refId) && Boolean(q.attachmentName)
    ).length;

    if (shouldDropFile) {
      const filesToRevoke = targetFile
        ? [targetFile]
        : uploadedFiles.filter((f) => f.name === targetFilename);
      filesToRevoke.forEach((f) => revokeFilePreviewUrl(`${f.name}::${f.size}`));
      setUploadedFiles(nextUploadedFiles);
    }

    if (affectedRefs.length > 0) {
      setQState((prev) => {
        const next = { ...prev };
        for (const rid of affectedRefs) {
          next[rid] = { ...next[rid], attachmentName: '' };
        }
        return next;
      });
      setRowScanState((prev) => {
        const next = { ...prev };
        for (const rid of affectedRefs) delete next[rid];
        return next;
      });
      setLowMatchRefs((prev) => {
        const next = { ...prev };
        for (const rid of affectedRefs) delete next[rid];
        return next;
      });
      setLowMatchNote((prev) => {
        if (!prev) return null;
        const remaining = prev.items.filter((item) => !affectedRefSet.has(item.refId));
        if (remaining.length === 0) {
          if (lowMatchTimerRef.current) {
            clearTimeout(lowMatchTimerRef.current);
            lowMatchTimerRef.current = null;
          }
          return null;
        }
        return { ...prev, items: remaining };
      });
      if (erroredMessages.length > 0) {
        setAnalysisError((prev) => (prev && erroredMessages.includes(prev) ? null : prev));
      }
    }

    const activeRunIds = new Set(Object.values(rowRunIdRef.current));
    if (nextUploadedFiles.length === 0 && remainingRowAttachmentsCount === 0) {
      setScannedRunIds([]);
      setAnalysisError(null);
    } else if (removedRunIds.size > 0) {
      setScannedRunIds((prev) => prev.filter((id) => !removedRunIds.has(id) || activeRunIds.has(id)));
    }

    setAnalysisRun((prev) =>
      prev
        ? recomputeAnalysisRunAfterRemoval(
            prev,
            affectedRefSet,
            removedFilenames,
            removedDocIds,
            nextUploadedFiles.length,
            remainingRowAttachmentsCount
          )
        : prev
    );
  };

  const handleResetStagedDocuments = () => {
    for (const rid of Object.keys(rowScanSeqRef.current)) {
      rowScanSeqRef.current[rid] = (rowScanSeqRef.current[rid] || 0) + 1;
    }
    topScanSeqRef.current += 1;
    rowRunIdRef.current = {};
    localPreviewUrlsRef.current.forEach((url) => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors during cleanup
      }
    });
    localPreviewUrlsRef.current.clear();

    setUploadedFiles([]);
    setRowScanState({});
    setScannedRunIds([]);
    setAnalysisRun(null);
    setAnalysisError(null);
    setAnalyzingDocs(false);
    setLowMatchRefs({});
    setManualReviewAttempts({});
    setDraftRescannedRefs([]);
    if (manualReviewScopeKey) {
      writeManualReviewAttempts(manualReviewScopeKey, {});
    }
    dismissLowMatchNote();
    setConfirmingReset(false);
    setQState((prev) => {
      const next = { ...prev };
      for (const [rid, item] of Object.entries(prev)) {
        if (item.attachmentName) {
          next[rid] = { ...item, attachmentName: '' };
        }
      }
      return next;
    });
  };

  const handleScanAndMatchDocuments = async (filesOverride?: File[], totalStagedCountOverride?: number) => {
    const filesToScan = filesOverride && filesOverride.length > 0 ? filesOverride : uploadedFiles;
    if (filesToScan.length === 0) {
      setAnalysisError('Please upload at least one supporting document (PDF, TXT, CSV, DOCX, XLSX, or image) first.');
      return;
    }
    const preFlight = validateEvaluationFilesPreFlight(filesToScan);
    if (preFlight.error) {
      setAnalysisError(preFlight.error);
      return;
    }
    const seq = topScanSeqRef.current + 1;
    topScanSeqRef.current = seq;
    setAnalyzingDocs(true);
    setAnalysisError(preFlight.warning);
    const runTask = async () => {
      const selfScores = buildSelfScores(qState);
      const res = await analyzeEvaluationDocuments({
        files: filesToScan,
        selfScores,
      });
      if (!isMountedRef.current || topScanSeqRef.current !== seq) return;
      setAnalyzingDocs(false);
      if (!res.success || !res.data) {
        const baseError = res.error || 'Document analysis failed. You can still review and submit manually.';
        const stagedTotal = totalStagedCountOverride ?? uploadedFiles.length;
        const contextualError =
          filesOverride && /^Too many files/i.test(baseError) && stagedTotal > filesOverride.length
            ? `${baseError} (${filesOverride.length} in this batch; ${stagedTotal} total files staged — click Reset to clear.)`
            : baseError;
        setAnalysisError(contextualError);
        return;
      }
      const scanData = res.data;
      const normalizedScanData: EvaluationAnalysisRun = {
        ...scanData,
        security_flag_details: normalizeSecurityFlagDetails(scanData),
      };
      if (scanData.run_id) {
        setScannedRunIds((prev) => (prev.includes(scanData.run_id) ? prev : [...prev, scanData.run_id]));
      }
      setAnalysisRun((prev) => (filesOverride ? mergeAnalysisRuns(prev, normalizedScanData) : normalizedScanData));
      recordScanOutcomeAttempts(scanData.criteria_results);

      // Bind verified top-uploaded documents directly into every matched row's Evidence cell
      const docFilenameById = new Map<string, string>();
      for (const d of scanData.uploaded_documents || []) {
        const docId = d.doc_id || d.document_id;
        if (docId && d.filename) docFilenameById.set(docId, d.filename);
      }
      const matchedBindings: Record<string, string> = {};
      for (const c of scanData.criteria_results || []) {
        if (!isCriterionResultVerified(c)) continue;
        const boundName = c.filename || (c.document_id ? docFilenameById.get(c.document_id) : undefined);
        if (boundName && qState[c.ref_id]) {
          matchedBindings[c.ref_id] = boundName;
        }
      }
      const matchedRefIds = Object.keys(matchedBindings);
      if (matchedRefIds.length > 0) {
        if (scanData.run_id) {
          for (const rid of matchedRefIds) {
            rowRunIdRef.current[rid] = scanData.run_id;
          }
        }
        setQState((prev) => {
          const next = { ...prev };
          for (const [rid, boundName] of Object.entries(matchedBindings)) {
            next[rid] = { ...next[rid], attachmentName: boundName };
          }
          return next;
        });
        setRowScanState((prev) => {
          const next = { ...prev };
          for (const [rid, boundName] of Object.entries(matchedBindings)) {
            const localFile = filesToScan.find((f) => f.name === boundName);
            next[rid] = { status: 'verified', filename: boundName, file: localFile };
          }
          return next;
        });
      }

      triggerLowMatchNoteFromResults(scanData.criteria_results, qState);
      showToast(
        'Document Scan Complete',
        `Identity: ${scanData.identity_status} • Verified Score: ${scanData.verified_overall_score}% • Coverage: ${scanData.evidence_coverage_pct}%`,
        scanData.manual_review_required ? 'warning' : 'success'
      );
    };
    scanQueueRef.current = scanQueueRef.current.catch(() => {}).then(runTask);
    await scanQueueRef.current;
  };

  // Stepper calculations
  const currentTabIndex = MODULE_TABS.findIndex(t => t.id === activeTab);
  const activeModuleMeta = MODULE_TABS[currentTabIndex];

  const getPillarTotal = (pillarId: string) => {
    const qList = Object.values(qState).filter(q => q.pillarId === pillarId);
    if (qList.length === 0) return { avg: 0, weighted: 0, maxWeight: 0, rawMax: getCriterionRawMax() };
    const summary = computeModuleScoreSummary(
      qList.map((q) => {
        const rev = criterionReviews[q.refId];
        const hasManualOv = Boolean(
          rev &&
            rev.manual_override_raw_score !== null &&
            rev.manual_override_raw_score !== undefined &&
            Number.isFinite(Number(rev.manual_override_raw_score))
        );
        const isNA = Boolean(q.isNotApplicable && !hasManualOv);
        return {
          maxWeight: q.maxWeight,
          earnedWeighted: 0,
          selectedWeighted: isNA ? 0 : q.weightedScore,
          isNotApplicable: isNA,
        };
      })
    );
    const applicableQs = qList.filter((q) => {
      const rev = criterionReviews[q.refId];
      const hasManualOv = Boolean(
        rev &&
          rev.manual_override_raw_score !== null &&
          rev.manual_override_raw_score !== undefined &&
          Number.isFinite(Number(rev.manual_override_raw_score))
      );
      return !(q.isNotApplicable && !hasManualOv);
    });
    const scoreSum = applicableQs.reduce((acc, q) => acc + q.score, 0);
    const rawMax = getCriterionRawMax(qList[0].options);
    return {
      avg: applicableQs.length > 0 ? Math.round((scoreSum / applicableQs.length) * 10) / 10 : 0,
      weighted: summary.selected,
      maxWeight: summary.applicableMax,
      rawMax,
    };
  };

  const activeTotal = getPillarTotal(activeTab);

  // Overall self-claim percentage normalized across all non-NA modules (NEVER awarded as official verified score)
  const overallSelectionSummary = React.useMemo(
    () =>
      computeOverallScoreSummary(
        Object.values(qState).map((q) => {
          const rev = criterionReviews[q.refId];
          const hasManualOv = Boolean(
            rev &&
              rev.manual_override_raw_score !== null &&
              rev.manual_override_raw_score !== undefined &&
              Number.isFinite(Number(rev.manual_override_raw_score))
          );
          const isNA = Boolean(q.isNotApplicable && !hasManualOv);
          return {
            maxWeight: q.maxWeight,
            earnedWeighted: 0,
            selectedWeighted: isNA ? 0 : q.weightedScore,
            isNotApplicable: isNA,
          };
        })
      ),
    [qState, criterionReviews]
  );
  const totalScorePercent = overallSelectionSummary.selectedPct !== null ? Math.round(overallSelectionSummary.selectedPct) : 0;

  // Verified score helpers sourced strictly from the server-verified analysis run,
  // dynamically capped at the vendor's selected Compliance Option, and zeroed if no document is linked.
  const isCriterionVerified = isCriterionResultVerified;

  const liveAnalysisRun = React.useMemo<EvaluationAnalysisRun | null>(() => {
    const reviewEntriesWithOverride = Object.values(criterionReviews).filter(
      (r) =>
        r &&
        r.manual_override_raw_score !== null &&
        r.manual_override_raw_score !== undefined &&
        Number.isFinite(Number(r.manual_override_raw_score))
    );
    const hasNAInQState = Object.values(qState).some((q) => Boolean(q.isNotApplicable));
    const hasReviewOverrides = reviewEntriesWithOverride.length > 0;
    if (!analysisRun && !hasReviewOverrides && !hasNAInQState) return null;

    const baseItems: CriterionEvidenceResult[] = analysisRun
      ? analysisRun.criteria_results || analysisRun.evidence || []
      : [];
    const seenRefs = new Set(baseItems.map((i) => i.ref_id));
    const mergedSourceItems: CriterionEvidenceResult[] = [...baseItems];
    if (hasNAInQState) {
      for (const q of Object.values(qState)) {
        if (!q.isNotApplicable || seenRefs.has(q.refId)) continue;
        seenRefs.add(q.refId);
        mergedSourceItems.push({
          ref_id: q.refId,
          module: q.pillarId,
          parameter: q.criteria,
          max_weight: q.maxWeight,
          effective_max_weight: 0,
          is_not_applicable: true,
          compliance_status: 'NOT_APPLICABLE',
          raw_score: null,
          effective_score: 0,
          weighted_score: 0,
          selected_option: null,
          extracted_value: null,
          match_status: 'NOT_APPLICABLE',
          confidence: 'LOW',
          doc_authority: null,
          document_id: null,
          filename: null,
          unit_type: null,
          unit_ref: null,
          evidence_quote: null,
          quote_verified: false,
          expiry_date: null,
          conflict_notes: null,
          reasoning: q.remarks || 'Not applicable',
          self_claimed_score: null,
          is_contradiction: false,
          override: null,
        });
      }
    }
    if (hasReviewOverrides) {
      for (const rev of reviewEntriesWithOverride) {
        if (seenRefs.has(rev.ref_id)) continue;
        const q = qState[rev.ref_id];
        const rawVal = Number(rev.manual_override_raw_score);
        const maxW = q?.maxWeight ?? 0;
        const rawMax = getCriterionRawMax(q?.options);
        const weightedVal =
          rev.manual_override_weighted_score !== null &&
          rev.manual_override_weighted_score !== undefined &&
          Number.isFinite(Number(rev.manual_override_weighted_score))
            ? Number(rev.manual_override_weighted_score)
            : maxW > 0
            ? computeWeightedPoints(rawVal, maxW, rawMax)
            : 0;
        mergedSourceItems.push({
          ref_id: rev.ref_id,
          module: q?.pillarId || 'M1',
          parameter: q?.criteria || rev.ref_id,
          max_weight: maxW,
          raw_score: rawVal,
          effective_score: rawVal,
          weighted_score: weightedVal,
          selected_option: null,
          extracted_value: null,
          match_status: 'VERIFIED_MATCH',
          confidence: 'HIGH',
          doc_authority: null,
          document_id: null,
          filename: null,
          unit_type: null,
          unit_ref: null,
          evidence_quote: null,
          quote_verified: false,
          expiry_date: null,
          conflict_notes: null,
          reasoning: rev.reviewer_note || 'Approved by reviewer',
          self_claimed_score: q?.score ?? null,
          is_contradiction: false,
          override: {
            overridden_score: rawVal,
            overridden_by: rev.reviewed_by_name || rev.reviewed_by_role || 'reviewer',
            override_reason: rev.reviewer_note || 'Approved by reviewer',
            overridden_at: rev.reviewed_at || '',
          },
        });
      }
    }

    if (mergedSourceItems.length === 0) return analysisRun;
    let contradictionCount = 0;

    // First pass: resolve effective NA flag and effective raw score per criterion
    const preItems = mergedSourceItems.map((item) => {
      const q = qState[item.ref_id];
      const maxWeight = q?.maxWeight ?? item.max_weight ?? 0;
      const itemRawMax = getCriterionRawMax(item.raw_max ?? q?.options);
      const rev = criterionReviews[item.ref_id];
      const hasReviewOverride = Boolean(
        rev &&
          rev.manual_override_raw_score !== null &&
          rev.manual_override_raw_score !== undefined &&
          Number.isFinite(Number(rev.manual_override_raw_score))
      );
      const effectiveOverride = hasReviewOverride
        ? {
            overridden_score: Number(rev.manual_override_raw_score),
            overridden_by: rev.reviewed_by_name || rev.reviewed_by_role || 'reviewer',
            override_reason: rev.reviewer_note || 'Approved by reviewer',
            overridden_at: rev.reviewed_at || '',
          }
        : item.override || null;
      const hasOverride = Boolean(effectiveOverride);
      const isNA = !hasOverride && Boolean(q?.isNotApplicable ?? item.is_not_applicable ?? item.match_status === 'NOT_APPLICABLE');
      const hasLinkedEvidence = !isNA && Boolean(hasOverride || q?.attachmentName || item.filename || item.document_id);
      const verified = !isNA && (hasOverride || (hasLinkedEvidence && isCriterionResultVerified(item)));
      const selfClaimed = !isNA && q ? q.score : item.self_claimed_score;
      const evidenceRaw = isNA ? null : (item.evidence_raw_score ?? item.raw_score);
      let effectiveRaw = 0;
      let isCapped = false;
      if (verified) {
        if (hasOverride && effectiveOverride) {
          effectiveRaw = Number(effectiveOverride.overridden_score);
        } else if (typeof evidenceRaw === 'number') {
          if (selfClaimed !== null && selfClaimed !== undefined && evidenceRaw > selfClaimed) {
            effectiveRaw = Math.max(0, Math.min(evidenceRaw, selfClaimed));
            isCapped = true;
          } else {
            effectiveRaw = evidenceRaw;
          }
        }
      }
      return { item, q, maxWeight, itemRawMax, effectiveOverride, hasOverride, isNA, hasLinkedEvidence, verified, selfClaimed, evidenceRaw, effectiveRaw, isCapped };
    });

    // Compute fixed-weight scores with N/A denominator reduction
    const preByRef = new Map(preItems.map((p) => [p.item.ref_id, p]));
    const allQValues = Object.values(qState);
    let matchedMaxWeight = 0;
    let matchedWeighted = 0;

    const updatedItems = preItems.map((p) => {
      const { item, q, maxWeight, itemRawMax, effectiveOverride, hasOverride, isNA, hasLinkedEvidence, verified, selfClaimed, evidenceRaw, effectiveRaw, isCapped } = p;
      const capped = verified && !isNA
        ? computeCappedCriterionScore({
            evidenceRawScore: hasOverride && effectiveOverride ? effectiveOverride.overridden_score : evidenceRaw,
            weightedScore: computeWeightedPoints(effectiveRaw, maxWeight, itemRawMax),
            maxWeight,
            rawMax: itemRawMax,
            selfClaimedScore: selfClaimed,
            hasOverride,
          })
        : null;
      const nextWeighted = isNA ? 0 : (capped ? capped.effectiveWeightedScore : 0);
      const effectiveMatchStatus = isNA
        ? ('NOT_APPLICABLE' as const)
        : !hasLinkedEvidence && item.match_status === 'VERIFIED_MATCH'
        ? ('NOT_FOUND' as const)
        : item.match_status;
      const isContra = Boolean(
        !isNA &&
          !hasOverride &&
          ((!verified &&
            item.is_contradiction &&
            (item.self_claimed_score === undefined ||
              item.self_claimed_score === null ||
              item.self_claimed_score === selfClaimed)) ||
            (selfClaimed !== null &&
              selfClaimed !== undefined &&
              ((typeof evidenceRaw === 'number' && hasLinkedEvidence && selfClaimed !== evidenceRaw) ||
                (selfClaimed > 0 && (!hasLinkedEvidence || (evidenceRaw === null && ZERO_SCORE_STATUSES.includes(effectiveMatchStatus)))))))
      );
      if (isContra) contradictionCount += 1;
      if (verified && !isNA) {
        matchedWeighted += nextWeighted;
        matchedMaxWeight += maxWeight;
      }
      return {
        ...item,
        override: isNA ? null : effectiveOverride,
        is_not_applicable: isNA,
        compliance_status: isNA ? 'NOT_APPLICABLE' : 'APPLICABLE',
        match_status: effectiveMatchStatus,
        max_weight: maxWeight > 0 ? maxWeight : item.max_weight,
        raw_max: itemRawMax,
        raw_score: isNA ? null : item.raw_score,
        evidence_raw_score: isNA ? null : (hasOverride ? item.evidence_raw_score : (verified ? evidenceRaw : null)),
        effective_score: isNA ? 0 : (capped ? capped.effectiveRawScore : effectiveRaw),
        weighted_score: nextWeighted,
        capped_by_selection: Boolean(!isNA && (capped?.isCapped || isCapped)),
        capped_note: isNA ? null : (capped?.cappedNote ?? null),
        self_claimed_score: isNA ? null : (selfClaimed ?? null),
        is_contradiction: isContra,
      };
    });

    const updatedByRef = new Map(updatedItems.map((i) => [i.ref_id, i]));
    const overallSummary = computeOverallScoreSummary(
      allQValues.map((q) => {
        const p = preByRef.get(q.refId);
        const upd = updatedByRef.get(q.refId);
        const isNA = p ? p.isNA : Boolean(q.isNotApplicable);
        const verified = p ? p.verified : false;
        return {
          maxWeight: q.maxWeight,
          earnedWeighted: verified && upd ? upd.weighted_score : 0,
          selectedWeighted: isNA ? 0 : q.weightedScore,
          isNotApplicable: isNA,
          isVerified: verified,
          isAttached: !isNA && Boolean(q.attachmentName),
        };
      })
    );
    const verifiedEarned = overallSummary.earned;
    const totalDenom = overallSummary.totalMax;
    const applicableDenom = overallSummary.applicableMax;
    const applicableCount = overallSummary.applicableCount;
    const verifiedOverall = overallSummary.pct ?? 0;
    const foundOnly =
      matchedMaxWeight > 0
        ? Math.round(((matchedWeighted / matchedMaxWeight) * 100 + Number.EPSILON) * 10) / 10
        : null;

    if (!analysisRun) {
      const verifiedCount = updatedItems.filter((c) => !c.is_not_applicable && isCriterionResultVerified(c)).length;
      return {
        run_id: `reviewed-${existingEvalId || 'eval'}`,
        rubric_version: 'v1.0',
        prompt_version: 'v1.0',
        model_id: 'manual-review',
        threshold_config_version: 'v1.0',
        identity_status: 'NOT_FOUND_IN_DOC',
        verified_overall_score: verifiedOverall,
        verified_earned_points: verifiedEarned,
        overall_max_weight: Math.round(totalDenom * 100) / 100,
        applicable_max_weight: Math.round(applicableDenom * 100) / 100,
        applicable_count: applicableCount,
        total_count: allQValues.length,
        indicator_score_found_only: foundOnly,
        evidence_coverage_pct: applicableCount > 0 ? Math.round((verifiedCount / applicableCount) * 10000) / 100 : 0,
        status:
          verifiedOverall >= 80
            ? 'PREFERRED ENTERPRISE SUPPLIER'
            : verifiedOverall >= 65
            ? 'CONDITIONAL / UNDER REVIEW'
            : 'DISQUALIFIED SUPPLIER',
        contradiction_count: contradictionCount,
        conflict_count: 0,
        security_flags: [],
        manual_review_required: false,
        criteria_results: updatedItems,
        evidence: updatedItems,
      };
    }

    return {
      ...analysisRun,
      criteria_results: updatedItems,
      evidence: updatedItems,
      verified_overall_score: verifiedOverall,
      verified_earned_points: verifiedEarned,
      overall_max_weight: Math.round(totalDenom * 100) / 100,
      applicable_max_weight: Math.round(applicableDenom * 100) / 100,
      applicable_count: applicableCount,
      total_count: allQValues.length,
      indicator_score_found_only: foundOnly,
      contradiction_count: contradictionCount,
    };
  }, [analysisRun, qState, criterionReviews, existingEvalId]);

  const getCriterionEvidence = (refId: string) =>
    liveAnalysisRun?.criteria_results?.find((c) => c.ref_id === refId);

  const getPillarScoreSummary = (pillarId: string) => {
    const qList = Object.values(qState).filter((q) => q.pillarId === pillarId);
    const evList = liveAnalysisRun?.criteria_results || [];
    const evByRef = new Map(evList.map((c) => [c.ref_id, c]));
    return computeModuleScoreSummary(
      qList.map((q) => {
        const ev = evByRef.get(q.refId);
        const hasOverride = Boolean(ev?.override);
        const isNA = !hasOverride && Boolean(q.isNotApplicable ?? ev?.is_not_applicable);
        const verified = Boolean(ev && !isNA && isCriterionVerified(ev));
        const rawMax = getCriterionRawMax(ev?.raw_max ?? q.options);
        return {
          maxWeight: q.maxWeight,
          earnedWeighted: verified && ev ? ev.weighted_score : 0,
          selectedWeighted: isNA ? 0 : q.weightedScore,
          isNotApplicable: isNA,
          isVerified: verified,
          isAttached: !isNA && Boolean(q.attachmentName),
        };
      })
    );
  };

  const getVerifiedPillarWeighted = (pillarId: string) => {
    return getPillarScoreSummary(pillarId).earned;
  };

  const verifiedScorePercent = liveAnalysisRun
    ? Math.round(liveAnalysisRun.verified_overall_score)
    : 0;

  const getQualificationStatus = (score: number) => {
    if (score >= 80) return 'PREFERRED ENTERPRISE SUPPLIER';
    if (score >= 65) return 'CONDITIONAL / UNDER REVIEW';
    return 'DISQUALIFIED SUPPLIER';
  };

  const currentStatus = getQualificationStatus(totalScorePercent);

  const handleNextTab = () => {
    if (currentTabIndex < MODULE_TABS.length - 1) {
      setActiveTab(MODULE_TABS[currentTabIndex + 1].id);
    }
  };

  const handlePrevTab = () => {
    if (currentTabIndex > 0) {
      setActiveTab(MODULE_TABS[currentTabIndex - 1].id);
    }
  };

  const isFirstTab = currentTabIndex === 0;
  const isLastTab = currentTabIndex === MODULE_TABS.length - 1;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    const allQuestions = Object.values(qState);
    const naQuestions = allQuestions.filter((q) => Boolean(q.isNotApplicable));
    const missingRemarkQuestions = naQuestions.filter((q) => !q.remarks.trim());
    if (missingRemarkQuestions.length > 0) {
      const firstMissing = missingRemarkQuestions[0];
      setNaValidationMissingRefs(missingRemarkQuestions.map((q) => q.refId));
      setViewAllModules(false);
      setActiveTab(firstMissing.pillarId);
      setNaRemarkFocus({ refId: firstMissing.refId, key: Date.now() });
      showToast(
        'Justification Required',
        `Please add a justification remark for Not Applicable criteria: ${missingRemarkQuestions.map((q) => q.refId).join(', ')}.`,
        'warning'
      );
      return;
    }

    if (allQuestions.length > 0 && naQuestions.length === allQuestions.length) {
      showToast(
        'Cannot Submit Evaluation',
        'At least one evaluation criterion must be applicable before submitting.',
        'warning'
      );
      return;
    }

    setNaValidationMissingRefs([]);
    setSubmitting(true);

    const notApplicableRefIds = naQuestions.map((q) => q.refId);
    const retainedRefIds = allQuestions.filter((q) => !q.isNotApplicable && Boolean(q.attachmentName)).map((q) => q.refId);
    const removedRefIds = allQuestions.filter((q) => !q.isNotApplicable && !q.attachmentName).map((q) => q.refId);
    const hasRetainedAttachments = retainedRefIds.length > 0;
    const retainedRunIdsFromRows = Array.from(
      new Set(retainedRefIds.map((rid) => rowRunIdRef.current[rid]).filter(Boolean))
    );
    const activeRunIds = !hasRetainedAttachments
      ? []
      : retainedRunIdsFromRows.length > 0
      ? retainedRunIdsFromRows
      : scannedRunIds.length > 0
      ? scannedRunIds
      : analysisRun?.run_id && !analysisRun.run_id.startsWith('reviewed-')
      ? [analysisRun.run_id]
      : [];

    const questionItems: QuestionEvaluationItem[] = allQuestions.map((q) => ({
      refId: q.refId,
      pillarId: q.pillarId,
      pillarName: q.pillarName,
      criteria: q.criteria,
      attachmentName: q.isNotApplicable ? '' : q.attachmentName || '',
      attachmentVerified: false,
      score: q.isNotApplicable ? 0 : q.score,
      weightedScore: q.isNotApplicable ? 0 : q.weightedScore,
      is_not_applicable: Boolean(q.isNotApplicable),
      compliance_status: q.isNotApplicable ? 'NOT_APPLICABLE' : 'APPLICABLE',
      remarks: q.remarks || '',
      vendor_remarks: q.remarks || '',
    }));

    const newEvalId = `eval-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const submittedAt = new Date().toISOString().replace('T', ' ').substring(0, 19) + ' UTC';
    const record: VendorEvaluationRecord = {
      id: newEvalId,
      vendorId: myVendorRecord?.id || '',
      vendorName: myVendorRecord?.name || currentUserSession?.orgName || currentUserSession?.name || 'Vendor',
      contactPerson: myVendorRecord?.contactPerson || currentUserSession?.name || '',
      email: currentUserSession?.email || myVendorRecord?.email || '',
      phone: myVendorRecord?.phone || '',
      category: myVendorRecord?.majorCategory || '',
      submissionDate: submittedAt,
      status: currentStatus,
      overallScore: totalScorePercent,
      systemAction: SELF_ASSESSMENT_SYSTEM_ACTION,
      moduleScores: {
        commercial: { score: getPillarTotal('M1').avg, maxScore: getPillarTotal('M1').rawMax, weight: getPillarTotal('M1').maxWeight, weightedScore: getPillarTotal('M1').weighted, remarks: qState['M1-Q1']?.remarks || '' },
        technical: { score: getPillarTotal('M2').avg, maxScore: getPillarTotal('M2').rawMax, weight: getPillarTotal('M2').maxWeight, weightedScore: getPillarTotal('M2').weighted, remarks: qState['M2-Q1']?.remarks || '' },
        quality: { score: getPillarTotal('M3').avg, maxScore: getPillarTotal('M3').rawMax, weight: getPillarTotal('M3').maxWeight, weightedScore: getPillarTotal('M3').weighted, remarks: qState['M3-Q1']?.remarks || '' },
        delivery: { score: getPillarTotal('M4').avg, maxScore: getPillarTotal('M4').rawMax, weight: getPillarTotal('M4').maxWeight, weightedScore: getPillarTotal('M4').weighted, remarks: qState['M4-Q1']?.remarks || '' },
        financial: { score: getPillarTotal('M5').avg, maxScore: getPillarTotal('M5').rawMax, weight: getPillarTotal('M5').maxWeight, weightedScore: getPillarTotal('M5').weighted, remarks: qState['M5-Q1']?.remarks || '' },
        governance: { score: getPillarTotal('M6').avg, maxScore: getPillarTotal('M6').rawMax, weight: getPillarTotal('M6').maxWeight, weightedScore: getPillarTotal('M6').weighted, remarks: qState['M6-Q1']?.remarks || '' },
      },
      documents: allQuestions
        .filter((q) => Boolean(q.attachmentName))
        .map((q) => ({
          id: `doc-${q.refId}`,
          name: q.attachmentName,
          type: q.criteria,
          uploadDate: new Date().toISOString().substring(0, 10),
          verified: false,
          status: 'Pending Review' as const,
        })),
      questionBreakdown: questionItems,
      retained_ref_ids: retainedRefIds,
      removed_ref_ids: removedRefIds,
      ...(notApplicableRefIds.length > 0 ? { not_applicable_ref_ids: notApplicableRefIds } : {}),
      ...(existingEvalId ? { previous_evaluation_id: existingEvalId } : {}),
      ...(activeRunIds.length > 0
        ? { run_id: activeRunIds[activeRunIds.length - 1], run_ids: activeRunIds }
        : {}),
    };
    // Preserve backward compatibility with POST /api/evaluations non-empty document gate
    if (record.documents.length === 0) {
      record.documents = [{
        id: 'doc-self-assessment',
        name: 'Self-Assessment Declaration',
        type: 'Self-Assessment',
        uploadDate: new Date().toISOString().substring(0, 10),
        verified: false,
        status: 'Missing',
      }];
    }

    // The evaluation is saved through the real endpoint. Success is shown only when
    // that call confirms the save. The server stores the record as sent and does not
    // dispatch RFQs, so no dispatch is reported here.
    let submitErrorMessage = 'Could not save your qualification evaluation. Please try again.';
    let savedRecordFromServer: VendorEvaluationRecord | null = null;
    const saved = await addVendorEvaluation(
      record,
      (msg) => {
        if (msg) submitErrorMessage = msg;
      },
      (savedRec) => {
        savedRecordFromServer = savedRec;
      }
    );
    setSubmitting(false);
    if (!saved) {
      showToast(
        'Submission Failed',
        submitErrorMessage,
        'warning'
      );
      return;
    }

    const finalRecord: VendorEvaluationRecord = savedRecordFromServer || record;
    const nextEvalId = finalRecord.id || record.id;
    const nextSubmissionDate = finalRecord.submissionDate || record.submissionDate;
    const nextVerifiedScore =
      typeof finalRecord.overallScore === 'number' && Number.isFinite(finalRecord.overallScore)
        ? finalRecord.overallScore
        : 0;
    const nextEvidenceRun: EvaluationAnalysisRun | null =
      finalRecord.evidenceRun
        ? {
            ...finalRecord.evidenceRun,
            criteria_results: finalRecord.evidenceRun.criteria_results || finalRecord.evidenceRun.evidence || [],
          }
        : null;
    const nextReviews: Record<string, CriterionReviewRecord> =
      finalRecord.criterionReviews && typeof finalRecord.criterionReviews === 'object'
        ? finalRecord.criterionReviews
        : {};

    // Clear all previous submission/draft transient state and replace strictly with the new submission snapshot
    for (const rid of Object.keys(rowScanSeqRef.current)) {
      rowScanSeqRef.current[rid] = (rowScanSeqRef.current[rid] || 0) + 1;
    }
    topScanSeqRef.current += 1;
    rowRunIdRef.current = {};
    localPreviewUrlsRef.current.forEach((url) => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors during cleanup
      }
    });
    localPreviewUrlsRef.current.clear();
    setUploadedFiles([]);
    setRowScanState({});
    setScannedRunIds([]);
    setLowMatchRefs({});
    dismissLowMatchNote();
    setAnalysisError(null);
    setConfirmingReset(false);
    setDraftRescannedRefs([]);
    setManualReviewAttempts({});
    if (manualReviewScopeKey) {
      writeManualReviewAttempts(manualReviewScopeKey, {});
    }

    addAuditLog(
      `Mode 3 Vendor Qualification Survey submitted by ${record.vendorName}. Self-selection: ${totalScorePercent}%, Verified: ${nextVerifiedScore}%`
    );

    void addFeedItem(
      `Mode 3 Qualification Submitted (${nextVerifiedScore}%)`,
      `${record.vendorName} submitted a 360° evaluation. Once verified, the score will be updated.`,
      'scoring',
      undefined,
      record.vendorName
    );

    setVendorSelfEvaluationCompleted(true);
    setVendorSelfEvaluationScore(nextVerifiedScore);
    setExistingEvalId(nextEvalId);
    setPreviousSubmission({
      submissionDate: nextSubmissionDate,
      overallScore: nextVerifiedScore,
      status: finalRecord.status || record.status,
    });
    setCriterionReviews(nextReviews);
    if (nextEvidenceRun?.run_id) {
      for (const c of nextEvidenceRun.criteria_results || []) {
        if (c?.ref_id && (c.filename || c.document_id)) {
          rowRunIdRef.current[c.ref_id] = nextEvidenceRun.run_id;
        }
      }
    }
    setAnalysisRun(nextEvidenceRun);
    setEvaluationResult(finalRecord);
    setShowDetailedReportModal(true);
    onSuccess?.(finalRecord);

    showToast(
      'Evaluation Submitted',
      'Once your data has been verified, your score will be updated.',
      'success'
    );
  };

  const activeQuestions = Object.values(qState).filter((q) => q.pillarId === activeTab);
  const hasStagedFiles = uploadedFiles.length > 0 || Object.values(qState).some((q) => Boolean(q.attachmentName));
  const hasStagedOrScanned =
    hasStagedFiles ||
    Boolean(analysisRun) ||
    Boolean(analysisError) ||
    Object.keys(rowScanState).length > 0;
  const vendorName = myVendorRecord?.name || currentUserSession?.orgName || currentUserSession?.name || 'Vendor';
  const vendorInitials = vendorName.split(' ').map((n) => n[0]).filter(Boolean).slice(0, 2).join('').toUpperCase() || 'VE';

  if (isLoadingEvaluation) {
    return (
      <div className="w-full max-w-none space-y-2.5 animate-fade-in pb-6" data-testid="evaluation-loading-skeleton">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-slate-200 dark:border-slate-800">
          <div className="space-y-1">
            <h1 className="text-lg sm:text-xl font-black text-slate-900 dark:text-white tracking-tight">
              Premium Vendor: 360-Degree AI Self-Evaluation
            </h1>
            <p className="text-xs text-slate-500 dark:text-gray-400">
              Loading your latest saved evaluation...
            </p>
          </div>
          <button type="button" onClick={onBack} className="btn btn-secondary btn-sm self-start sm:self-auto cursor-pointer">
            ← Back to Workspace
          </button>
        </div>
        <div className="h-14 rounded-xl bg-slate-200 dark:bg-gray-800 animate-pulse" />
        <div className="h-10 rounded-xl bg-slate-200 dark:bg-gray-800 animate-pulse" />
        <div className="h-56 rounded-xl bg-slate-200 dark:bg-gray-800 animate-pulse" />
      </div>
    );
  }

  return (
    <div className="w-full max-w-none space-y-2.5 animate-fade-in pb-6">
      {/* Header — compact single row, subtitle removed */}
      <div className="flex items-center justify-between gap-3 pb-2 border-b border-slate-200 dark:border-slate-800">
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <span className="text-lg">⭐</span>
          <h1 className="text-lg sm:text-xl font-black text-slate-900 dark:text-white tracking-tight">
            Premium Vendor: 360-Degree AI Self-Evaluation
          </h1>
          <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase tracking-wide bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 shrink-0">
            Multi-Section Assessment
          </span>
        </div>
        <button type="button" onClick={onBack} className="btn btn-secondary btn-sm shrink-0 cursor-pointer">
          ← Back to Workspace
        </button>
      </div>

      {/* Compact Executive Score Bar — Verified Score primary, Self-Claim secondary, submission timestamp */}
      <div className="px-3.5 py-2.5 rounded-xl bg-slate-900 dark:bg-gray-950 text-white shadow-md border border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-blue-600/30 border border-blue-400/40 text-blue-300 font-black text-[11px] flex items-center justify-center shrink-0 shadow-inner">
            {vendorInitials}
          </div>
          <div className="min-w-0">
            <div className="text-xs font-extrabold text-slate-100 uppercase tracking-wider truncate" title={vendorName}>
              {vendorName}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3 shrink-0 self-end md:self-auto">
          <div className="text-right flex flex-col items-end">
            <div className="flex items-center gap-2.5">
              <div className="flex items-baseline gap-1.5">
                <span className="text-[10px] text-slate-400 uppercase font-extrabold tracking-wider">
                  Verified Score:
                </span>
                <span
                  data-testid="banner-verified-score"
                  className={`text-lg font-black mono ${
                    verifiedScorePercent >= 80
                      ? 'text-emerald-400'
                      : 'text-amber-400'
                  }`}
                >
                  {verifiedScorePercent}%
                </span>
              </div>
              <span
                data-testid="banner-self-claim-score"
                className="text-[11px] text-slate-400 font-medium whitespace-nowrap"
              >
                {EVALUATION_UI_LABELS.yourSelection(totalScorePercent)}
              </span>
            </div>
            {previousSubmission?.submissionDate && (
              <span
                data-testid="banner-submission-timestamp"
                className="text-[10px] text-slate-400 font-medium whitespace-nowrap leading-tight"
              >
                {formatIndianDateTime(previousSubmission.submissionDate)}
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={() => setShowDetailedReportModal(true)}
            className="btn btn-sm bg-rose-950/90 hover:bg-rose-900 text-rose-200 border border-rose-850 rounded-lg px-3 py-1.5 flex items-center gap-1.5 font-bold text-[11px] uppercase tracking-wider cursor-pointer shadow-sm transition-all whitespace-nowrap"
          >
            <Eye size={13} className="text-rose-400" />
            <span>View Detailed Report</span>
          </button>
        </div>
      </div>

      {/* Multi-File Evidence Upload & Scan Panel (compact) */}
      <div className="px-3.5 py-2.5 rounded-xl bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 shadow-xs space-y-2">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-xs font-extrabold text-slate-900 dark:text-white flex items-center gap-1.5">
              <UploadCloud size={15} className="text-blue-600 shrink-0" />
              Upload Supporting Documents &amp; Run Evidence Match
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-gray-400">
              Upload PDF, Word, Excel, image, CSV, text, or email files (max 25 MB each).
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
            <label className="btn btn-secondary btn-sm cursor-pointer inline-flex items-center gap-1.5 font-bold py-1.5">
              <Paperclip size={13} />
              <span>Add Files ({uploadedFiles.length})</span>
              <input
                type="file"
                multiple
                accept={ALLOWED_EVALUATION_EXTENSIONS.join(',')}
                className="hidden"
                onChange={(e) => {
                  const picked = e.target.files ? Array.from(e.target.files) : [];
                  e.target.value = '';
                  if (picked.length > 0) {
                    const seenKeys = new Set(uploadedFiles.map((x) => `${x.name}::${x.size}`));
                    const newlyAdded: File[] = [];
                    for (const p of picked) {
                      const k = `${p.name}::${p.size}`;
                      if (!seenKeys.has(k)) {
                        seenKeys.add(k);
                        newlyAdded.push(p);
                      }
                    }
                    if (newlyAdded.length > 0) {
                      const preFlight = validateEvaluationFilesPreFlight(newlyAdded);
                      if (preFlight.validFiles.length === 0) {
                        setAnalysisError(preFlight.error);
                        return;
                      }
                      const accepted = preFlight.validFiles;
                      const nextTotal = uploadedFiles.length + accepted.length;
                      setConfirmingReset(false);
                      setUploadedFiles((prev) => [...prev, ...accepted]);
                      if (preFlight.error) {
                        setAnalysisError(preFlight.error);
                      } else if (preFlight.warning) {
                        setAnalysisError(preFlight.warning);
                      }
                      void handleScanAndMatchDocuments(accepted, nextTotal);
                    }
                  }
                }}
              />
            </label>
            <button
              type="button"
              disabled={analyzingDocs || uploadedFiles.length === 0}
              onClick={() => void handleScanAndMatchDocuments()}
              title={analyzingDocs ? 'Text scan completes in under 1 min' : 'Scan uploaded documents against rubric'}
              className="btn btn-primary btn-sm inline-flex items-center gap-1.5 font-bold py-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              <Sparkles size={13} />
              <span>{analyzingDocs ? 'Scanning...' : 'Scan & Match Documents'}</span>
            </button>
            {confirmingReset ? (
              <div className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-[11px]">
                <span className="font-semibold text-rose-800 dark:text-rose-200 whitespace-nowrap">Clear staged?</span>
                <button
                  type="button"
                  onClick={handleResetStagedDocuments}
                  data-testid="confirm-reset-docs"
                  className="px-2 py-0.5 rounded bg-rose-600 text-white font-bold hover:bg-rose-700 cursor-pointer whitespace-nowrap"
                >
                  Confirm
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingReset(false)}
                  className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-700 dark:text-gray-200 font-semibold hover:bg-slate-100 cursor-pointer whitespace-nowrap"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={!hasStagedOrScanned}
                onClick={() => {
                  if (hasStagedFiles) {
                    setConfirmingReset(true);
                  } else {
                    handleResetStagedDocuments();
                  }
                }}
                data-testid="reset-staged-docs"
                title={
                  hasStagedOrScanned
                    ? 'Clear staged files, warnings, and active checks (saved evaluation record stays until resubmit)'
                    : 'Nothing to reset'
                }
                className="btn btn-secondary btn-sm inline-flex items-center gap-1 font-bold py-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                <RotateCcw size={13} />
                <span>Reset</span>
              </button>
            )}
          </div>
        </div>
        {uploadedFiles.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {uploadedFiles.map((file, idx) => {
              const boundRefs = Object.values(qState)
                .filter((q) => q.attachmentName === file.name)
                .map((q) => q.refId);
              const verifiedRefs = (analysisRun?.criteria_results || [])
                .filter((c) => c.filename === file.name && isCriterionResultVerified(c))
                .map((c) => c.ref_id);
              const chipRefs = Array.from(new Set([...boundRefs, ...verifiedRefs]));
              const chipLabel = chipRefs.length > 0 ? `📄 ${chipRefs.join(', ')}` : `📄 File ${idx + 1}`;
              const rejectedMatch = (analysisRun?.criteria_results || []).find(
                (c) =>
                  c.filename === file.name &&
                  c.match_status !== 'NOT_FOUND' &&
                  REJECTED_MATCH_STATUSES.includes(c.match_status)
              );
              const chipTooltip =
                chipRefs.length === 0 && rejectedMatch
                  ? `${file.name} — ${formatRejectionReasonTooltip(
                      rejectedMatch.match_status,
                      rejectedMatch.reasoning,
                      getManualReviewCopyOptions(rejectedMatch.ref_id)
                    )}`
                  : file.name;
              const storedDoc = (analysisRun?.uploaded_documents || []).find(
                (d) => d.filename === file.name && d.storage_available === true && d.storage_provider !== 'unavailable'
              );
              const storedDocId = storedDoc?.doc_id || storedDoc?.document_id || '';
              return (
                <span
                  key={`${file.name}-${idx}`}
                  title={chipTooltip}
                  aria-label={file.name}
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-gray-800 text-[11px] font-mono text-slate-700 dark:text-gray-300"
                >
                  <span className="font-semibold">{chipLabel}</span>
                  <button
                    type="button"
                    onClick={() => handlePreviewLocalFile(file)}
                    className="inline-flex items-center text-blue-600 dark:text-blue-400 hover:opacity-80 cursor-pointer"
                    aria-label={`View ${file.name}`}
                    title={`View ${file.name}`}
                  >
                    <span aria-hidden="true">👁</span>
                  </button>
                  {storedDocId && (
                    <button
                      type="button"
                      onClick={() => void handlePreviewRowAttachment(file.name, true)}
                      className="inline-flex items-center text-emerald-700 dark:text-emerald-400 hover:opacity-80 cursor-pointer"
                      aria-label={`Download ${file.name}`}
                      title={`Download ${file.name}`}
                    >
                      <Download size={11} />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleRemoveAttachedFile({ fileIndex: idx })}
                    className="text-slate-400 hover:text-rose-600 cursor-pointer"
                    aria-label={`Remove ${file.name}`}
                    title="Remove file"
                  >
                    <X size={11} />
                  </button>
                </span>
              );
            })}
          </div>
        )}
        {analysisError && (
          <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-300 flex items-center gap-2">
            <AlertTriangle size={14} />
            <span>{analysisError}</span>
          </div>
        )}
      </div>
      {liveAnalysisRun && (
        <EvaluationEvidencePanel
          evaluationId={existingEvalId}
          run={liveAnalysisRun}
          allowOverride={false}
          showUploadedFilesList={false}
          compactSummaryRow={true}
          isVendorView={true}
          isSubmitted={Boolean(existingEvalId)}
          manualReviewAttempts={manualReviewAttempts}
          draftRescannedRefs={draftRescannedRefs}
        />
      )}

      {/* ── MODULE TABS BAR — scrollable pills on narrow viewports, full readable labels ── */}
      <div className="flex items-center gap-1.5 overflow-x-auto flex-nowrap p-1.5 rounded-xl bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 shadow-xs">
        <button
          type="button"
          onClick={() => setViewAllModules(!viewAllModules)}
          className="sr-only"
        >
          <span>{viewAllModules ? '✓ All 6 Modules (Single Window)' : 'View All 6 Modules (Single Window)'}</span>
        </button>

        {MODULE_TABS.map((tab, idx) => {
          const isSelected = !viewAllModules && activeTab === tab.id;
          const pSummary = getPillarScoreSummary(tab.id);
          const verifiedPercent = pSummary.pct !== null ? Math.round(pSummary.pct) : null;
          const claimPercent = pSummary.selectedPct !== null ? Math.round(pSummary.selectedPct) : null;
          const tabBadgeText = verifiedPercent !== null ? `${verifiedPercent}%` : 'N/A';
          return (
            <button
              key={tab.id}
              type="button"
              aria-label={`${idx + 1} ${tab.name}`}
              title={`${idx + 1}. ${tab.name} — Verified: ${tabBadgeText} • Self-claim: ${claimPercent !== null ? `${claimPercent}%` : 'N/A'}`}
              onClick={() => {
                setViewAllModules(false);
                setActiveTab(tab.id);
              }}
              className={`shrink-0 flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold transition-all whitespace-nowrap cursor-pointer ${
                isSelected
                  ? 'bg-blue-600 text-white shadow-xs'
                  : 'bg-slate-50 dark:bg-gray-850/60 text-slate-700 dark:text-gray-300 border border-slate-200/80 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800'
              }`}
            >
              <span className="whitespace-nowrap">{idx + 1}. {tab.name}</span>
              <span className={`text-[10px] font-bold px-1 py-0.5 rounded shrink-0 ${
                isSelected
                  ? 'bg-blue-700/80 text-white'
                  : verifiedPercent !== null && verifiedPercent > 0
                  ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400'
                  : 'bg-slate-200/70 dark:bg-gray-800 text-slate-600 dark:text-gray-400'
              }`}>
                {tabBadgeText}
              </span>
            </button>
          );
        })}
      </div>

      {/* ── TABULAR MODULE EVALUATION VIEW (Single-line Excel-style grid) ── */}
      <form onSubmit={handleSubmit} className="space-y-3">
        {MODULE_TABS.map((tabMeta) => {
          if (!viewAllModules && activeTab !== tabMeta.id) return null;
          const questions = Object.values(qState).filter((q) => q.pillarId === tabMeta.id);
          const pSummary = getPillarScoreSummary(tabMeta.id);
          const pTotal = getPillarTotal(tabMeta.id);
          const verifiedWeighted = getVerifiedPillarWeighted(tabMeta.id);
          const modDenom = pSummary.applicableMax;

          return (
            <div
              key={tabMeta.id}
              id={`module-${tabMeta.id}`}
              className="p-3 rounded-xl space-y-2.5 border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 shadow-xs"
            >
              {/* Compact Module Header */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-slate-100 dark:border-gray-800">
                <div className="flex items-center gap-2">
                  <span className="w-7 h-7 rounded-md bg-blue-50 dark:bg-blue-950 text-blue-700 dark:text-blue-300 font-mono font-bold text-[11px] flex items-center justify-center border border-blue-200 dark:border-blue-800 shrink-0">
                    {tabMeta.id}
                  </span>
                  <div className="flex items-baseline gap-2 flex-wrap">
                    <h2 className="text-sm font-extrabold text-slate-900 dark:text-white">
                      {tabMeta.code}: {tabMeta.name}
                    </h2>
                    <span className="text-[11px] text-slate-400">
                      ({modDenom > 0 ? `${formatCompactPoints(modDenom)}% weight` : 'N/A'})
                    </span>
                  </div>
                </div>

                <span className="text-[11px] font-mono font-bold text-slate-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 px-2.5 py-1 rounded-md border border-emerald-200 dark:border-emerald-800 whitespace-nowrap self-start sm:self-auto">
                  {modDenom > 0
                    ? `Verified: ${formatCompactPoints(verifiedWeighted)} / ${formatCompactPoints(modDenom)} pts • Your Selection: ${formatCompactPoints(pTotal.weighted)} / ${formatCompactPoints(modDenom)}`
                    : 'N/A (No applicable criteria)'}
                </span>
              </div>

              {/* Full-width Excel-style single-line table (strictly bounded inside card/cell borders) */}
              <div className="w-full overflow-hidden rounded-lg border border-slate-200 dark:border-gray-800">
                <table className="w-full table-fixed text-left text-xs border-collapse">
                  <colgroup>
                    <col className="w-[4%]" />
                    <col className="w-[6%]" />
                    <col className="w-[14%]" />
                    <col className="w-[19%]" />
                    <col className="w-[25%]" />
                    <col className="w-[24%]" />
                    <col className="w-[8%]" />
                  </colgroup>
                  <thead>
                    <tr className="bg-slate-100/80 dark:bg-gray-950 text-[11px] font-bold text-slate-700 dark:text-gray-300">
                      <th className="px-1 py-2 text-center whitespace-nowrap border-b border-r border-slate-200 dark:border-gray-800" title="S.No">S.No</th>
                      <th className="px-1.5 py-2 text-center whitespace-nowrap truncate overflow-hidden min-w-0 border-b border-r border-slate-200 dark:border-gray-800" title="ID">ID</th>
                      <th className="px-2 py-2 whitespace-nowrap truncate overflow-hidden min-w-0 border-b border-r border-slate-200 dark:border-gray-800" title="Parameter">Parameter</th>
                      <th className="px-2 py-2 whitespace-nowrap truncate overflow-hidden min-w-0 border-b border-r border-slate-200 dark:border-gray-800" title="Compliance Option">Compliance Option</th>
                      <th className="px-2 py-2 whitespace-nowrap truncate overflow-hidden min-w-0 border-b border-r border-slate-200 dark:border-gray-800" title="Evidence">Evidence</th>
                      <th className="px-2 py-2 whitespace-nowrap truncate overflow-hidden min-w-0 border-b border-r border-slate-200 dark:border-gray-800" title="Remarks">Remarks</th>
                      <th className="px-1.5 py-2 text-right whitespace-nowrap truncate overflow-hidden min-w-0 border-b border-slate-200 dark:border-gray-800" title="Score">Score</th>
                    </tr>
                  </thead>
                  <tbody>
                    {questions.map((q, idx) => {
                      const ev = getCriterionEvidence(q.refId);
                      const rowScan = rowScanState[q.refId];
                      const isRowScanning = rowScan?.status === 'scanning';
                      const isRowError = rowScan?.status === 'error';
                      const hasOverride = Boolean(ev?.override);
                      const isRowNA = !hasOverride && Boolean(q.isNotApplicable ?? ev?.is_not_applicable);
                      const effectiveRowMax = isRowNA ? 0 : q.maxWeight;
                      const verified = Boolean(
                        !isRowNA &&
                          isCriterionVerified(ev) &&
                          (hasOverride || q.attachmentName) &&
                          (!ev?.filename || !q.attachmentName || ev.filename === q.attachmentName)
                      );
                      const isDocInCurrentRun = Boolean(
                        rowScan ||
                          (ev?.filename && ev.filename === q.attachmentName) ||
                          (liveAnalysisRun?.uploaded_documents || []).some((d) => d.filename === q.attachmentName)
                      );
                      const rejected = Boolean(
                        !isRowNA &&
                          ev &&
                          REJECTED_MATCH_STATUSES.includes(ev.match_status) &&
                          (ev.match_status !== 'NOT_FOUND' || isDocInCurrentRun) &&
                          (!ev.filename || !q.attachmentName || ev.filename === q.attachmentName)
                      );
                      const evidenceRaw = ev ? (hasOverride ? ev.override?.overridden_score : (ev.evidence_raw_score ?? ev.raw_score)) : null;
                      const isClaimMismatch = Boolean(
                        verified && ev && typeof evidenceRaw === 'number' && evidenceRaw !== q.score
                      );
                      const qRawMax = getCriterionRawMax(ev?.raw_max ?? q.options);
                      const verifiedBadge =
                        verified && ev
                          ? formatVerifiedMatchBadge({
                              weightedScore: ev.weighted_score,
                              maxWeight: effectiveRowMax,
                              rawMax: qRawMax,
                              rawScore: ev.raw_score,
                              evidenceRawScore: evidenceRaw,
                              selfClaimedScore: q.score,
                              isContradiction: isClaimMismatch,
                              hasOverride,
                              cappedNote: ev.capped_note,
                            })
                          : null;
                      const canPreview =
                        Boolean(q.attachmentName) &&
                        (uploadedFiles.some((f) => f.name === q.attachmentName) ||
                          (liveAnalysisRun?.uploaded_documents || []).some(
                            (d) => d.filename === q.attachmentName && d.storage_available
                          ));
                      const maxWeightLabel = effectiveRowMax.toFixed(2);
                      const requiredDetails = getCriterionRequiredDetails(q.refId);
                      const selectedOpt = q.options.find((o) => o.value === q.score);
                      const selectedOptLabel = isRowNA
                        ? NOT_APPLICABLE_OPTION_LABEL
                        : selectedOpt
                        ? formatComplianceOptionLabel(selectedOpt.label, selectedOpt.value, effectiveRowMax, qRawMax)
                        : undefined;
                      return (
                        <tr
                          key={q.refId}
                          className="h-11 bg-white dark:bg-gray-900 even:bg-slate-50/50 dark:even:bg-gray-850/20 hover:bg-blue-50/30 dark:hover:bg-gray-800/40 transition-colors"
                        >
                          <td className="px-1.5 py-1.5 font-semibold text-slate-600 dark:text-gray-300 text-center align-middle whitespace-nowrap truncate overflow-hidden min-w-0 border-b border-r border-slate-200/80 dark:border-gray-800">
                            {idx + 1}
                          </td>
                          <td className="px-1.5 py-1.5 align-middle text-center whitespace-nowrap truncate overflow-hidden min-w-0 border-b border-r border-slate-200/80 dark:border-gray-800">
                            <span className="inline-flex items-center justify-center px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 font-bold font-mono text-[10px] border border-blue-200 dark:border-blue-800/60 whitespace-nowrap">
                              {q.refId}
                            </span>
                          </td>
                          <td className="px-2 py-1.5 align-middle overflow-hidden min-w-0 border-b border-r border-slate-200/80 dark:border-gray-800">
                            <span
                              tabIndex={0}
                              data-testid={`parameter-hint-${q.refId}`}
                              title={`${q.criteria} — ${requiredDetails}`}
                              className="block truncate font-bold text-slate-900 dark:text-white text-[11px] cursor-help hover:underline hover:decoration-dotted hover:decoration-slate-400 focus:outline-none focus:underline focus:decoration-dotted underline-offset-2"
                            >
                              {q.criteria}
                            </span>
                          </td>
                          <td className="px-1.5 py-1.5 align-middle overflow-hidden min-w-0 border-b border-r border-slate-200/80 dark:border-gray-800">
                            <select
                              aria-label={`Compliance option for ${q.refId}`}
                              data-testid={`compliance-select-${q.refId}`}
                              value={isRowNA ? NOT_APPLICABLE_OPTION_VALUE : q.score}
                              onChange={(e) => updateQuestionScore(q.refId, e.target.value)}
                              title={selectedOptLabel}
                              className="h-8 w-full min-w-0 truncate text-[11px] font-semibold px-2 rounded-md border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-800 dark:text-gray-200 focus:ring-2 focus:ring-blue-500/20"
                            >
                              {q.options.map((opt, oIdx) => (
                                <option key={oIdx} value={opt.value}>
                                  {formatComplianceOptionLabel(opt.label, opt.value, q.maxWeight, qRawMax)}
                                </option>
                              ))}
                              <option value={NOT_APPLICABLE_OPTION_VALUE}>{NOT_APPLICABLE_OPTION_LABEL}</option>
                            </select>
                          </td>
                          <td className="px-1.5 py-1.5 align-middle overflow-hidden min-w-0 border-b border-r border-slate-200/80 dark:border-gray-800">
                            {isRowNA ? (
                              <span
                                data-testid={`evidence-na-${q.refId}`}
                                className="text-[11px] font-medium text-slate-400 dark:text-gray-500 italic"
                              >
                                Not Required
                              </span>
                            ) : (
                            <div className="flex items-center gap-1 flex-nowrap overflow-hidden min-w-0 w-full">
                              <label className="h-7 px-2 inline-flex items-center gap-1 text-[11px] font-bold rounded-md border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-700 dark:text-gray-200 hover:bg-slate-50 dark:hover:bg-gray-700 cursor-pointer whitespace-nowrap shrink-0">
                                <UploadCloud size={11} className="shrink-0" />
                                <span>{q.attachmentName ? 'Change' : 'Attach'}</span>
                                <input
                                  type="file"
                                  accept={ALLOWED_EVALUATION_EXTENSIONS.join(',')}
                                  className="hidden"
                                  onChange={(e) => {
                                    const file = e.target.files?.[0];
                                    e.target.value = '';
                                    if (file) {
                                      handleFileUpload(q.refId, file.name, file);
                                    }
                                  }}
                                />
                              </label>
                              {q.attachmentName ? (
                                <>
                                  <span
                                    className="text-[11px] font-mono text-slate-700 dark:text-gray-200 min-w-0 flex-1 truncate"
                                    title={q.attachmentName}
                                    aria-label={q.attachmentName}
                                  >
                                    {q.attachmentName}
                                  </span>
                                  {canPreview && (
                                    <button
                                      type="button"
                                      onClick={() => void handlePreviewRowAttachment(q.attachmentName)}
                                      className="inline-flex items-center text-[11px] text-blue-600 dark:text-blue-400 hover:opacity-80 cursor-pointer shrink-0 whitespace-nowrap"
                                      aria-label={`View ${q.attachmentName}`}
                                      title={`View ${q.attachmentName}`}
                                    >
                                      <span aria-hidden="true">👁</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveAttachedFile({ refId: q.refId })}
                                    className="inline-flex items-center text-slate-400 hover:text-rose-600 cursor-pointer shrink-0 whitespace-nowrap"
                                    aria-label={`Remove file for ${q.refId}`}
                                    title="Remove file"
                                  >
                                    <X size={11} />
                                  </button>
                                  {isRowScanning ? (
                                    <span
                                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 shrink-0 whitespace-nowrap"
                                      title="Text scan completes in under 1 min"
                                    >
                                      <Loader2 size={9} className="animate-spin" />
                                      Scanning...
                                    </span>
                                  ) : isRowError ? (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        if (rowScan?.file) runRowAutoScan(q.refId, rowScan.file, qState);
                                      }}
                                      className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300 shrink-0 whitespace-nowrap cursor-pointer hover:bg-rose-200"
                                      title={rowScan?.error || 'Scan failed — click to retry'}
                                    >
                                      Error · Retry
                                    </button>
                                  ) : verifiedBadge ? (
                                    <span
                                      className={`px-1.5 py-0.5 rounded text-[9px] font-bold shrink-0 whitespace-nowrap ${
                                        verifiedBadge.isAmber
                                          ? 'bg-amber-100 text-amber-800 border border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800'
                                          : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                                      }`}
                                      title={verifiedBadge.tooltip}
                                    >
                                      {verifiedBadge.label}
                                    </span>
                                  ) : rejected && ev ? (
                                    ev.match_status === 'NEEDS_MANUAL_REVIEW' ? null : (
                                      <span
                                        className="px-1.5 py-0.5 rounded text-[9px] font-bold shrink-0 whitespace-nowrap bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300"
                                        title={formatRejectionReasonTooltip(
                                          ev.match_status,
                                          ev.reasoning,
                                          getManualReviewCopyOptions(q.refId)
                                        )}
                                      >
                                        {getEvidenceStatusLabel(ev.match_status, getManualReviewCopyOptions(q.refId))}
                                      </span>
                                    )
                                  ) : (
                                    <span
                                      className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 shrink-0 whitespace-nowrap"
                                      title="Not OCR-Verified — queued in Scan & Match Documents above"
                                    >
                                      {EVALUATION_UI_LABELS.waitingToCheck}
                                    </span>
                                  )}
                                </>
                              ) : (
                                <span className="text-[11px] text-slate-400 italic truncate">No file</span>
                              )}
                            </div>
                            )}
                            {!isRowNA && q.attachmentName && !isRowScanning && !isRowError && !verifiedBadge && rejected && ev?.match_status === 'NEEDS_MANUAL_REVIEW' && (
                              <div
                                className="mt-1 px-1.5 py-0.5 rounded text-[10px] font-semibold leading-snug bg-amber-100 text-amber-800 border border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800 whitespace-normal break-words"
                                title={formatRejectionReasonTooltip(
                                  ev.match_status,
                                  ev.reasoning,
                                  getManualReviewCopyOptions(q.refId)
                                )}
                              >
                                {getEvidenceStatusLabel(ev.match_status, getManualReviewCopyOptions(q.refId))}
                              </div>
                            )}
                          </td>
                          <td className="px-1.5 py-1.5 align-middle overflow-hidden min-w-0 border-b border-r border-slate-200/80 dark:border-gray-800">
                            {(() => {
                              const review = criterionReviews[q.refId];
                              const reviewOutcome = review?.remark_status === 'APPROVED' || review?.remark_status === 'REJECTED' ? review : null;
                              const isMissingNARemark = isRowNA && !q.remarks.trim();
                              const isNARemarkInvalid = isMissingNARemark && naValidationMissingRefs.includes(q.refId);
                              const isLowMatchHighlighted = Boolean(
                                !isRowNA &&
                                  !q.remarks.trim() &&
                                  !reviewOutcome &&
                                  ((verifiedBadge && verifiedBadge.pct > 0 && verifiedBadge.pct < 95) ||
                                    (lowMatchRefs[q.refId] !== undefined && lowMatchRefs[q.refId] < 95))
                              );
                              const remarkTooltip = reviewOutcome
                                ? `${reviewOutcome.remark_status === 'APPROVED' ? 'Approved' : 'Rejected'}${reviewOutcome.reviewer_note ? `: ${reviewOutcome.reviewer_note}` : ''}`
                                : isMissingNARemark
                                ? 'Required: Explain why this criterion is not applicable.'
                                : isLowMatchHighlighted
                                ? 'Add details & justification for Admin/CM review to reach 100%'
                                : undefined;
                              return (
                                <div className="flex items-center gap-1 min-w-0 w-full" title={remarkTooltip}>
                                  <div className="min-w-0 flex-1">
                                    <ExpandableCellInput
                                      testId={`remark-input-${q.refId}`}
                                      label={isRowNA ? 'NOT APPLICABLE JUSTIFICATION' : 'JUSTIFICATION REMARKS'}
                                      value={q.remarks}
                                      onChange={(val) => updateQuestionRemarks(q.refId, val)}
                                      required={isRowNA}
                                      invalid={isNARemarkInvalid}
                                      focusKey={naRemarkFocus?.refId === q.refId ? naRemarkFocus.key : undefined}
                                      placeholder={
                                        isRowNA
                                          ? NOT_APPLICABLE_REMARK_PLACEHOLDER
                                          : isLowMatchHighlighted
                                          ? 'Add details & justification for Admin/CM review to reach 100%'
                                          : 'Add remark...'
                                      }
                                      className={`h-8 w-full min-w-0 truncate px-2 text-[11px] font-medium rounded-md border bg-white dark:bg-gray-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 ${
                                        isNARemarkInvalid
                                          ? 'border-rose-500 ring-2 ring-rose-200/80 dark:border-rose-500 dark:ring-rose-900/50 focus:ring-rose-400/50'
                                          : isMissingNARemark || isLowMatchHighlighted
                                          ? 'border-amber-400 ring-2 ring-amber-200/70 dark:border-amber-500 dark:ring-amber-900/50 focus:ring-amber-400/50'
                                          : 'border-slate-200 dark:border-gray-700 focus:ring-blue-500/20'
                                      }`}
                                    />
                                  </div>
                                  {isMissingNARemark && (
                                    <span
                                      data-testid={`na-required-hint-${q.refId}`}
                                      className={`px-1 py-0.5 rounded text-[9px] font-bold shrink-0 whitespace-nowrap ${
                                        isNARemarkInvalid
                                          ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                                          : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                                      }`}
                                    >
                                      Required
                                    </span>
                                  )}
                                  {reviewOutcome && (
                                    <span
                                      data-testid={`vendor-review-badge-${q.refId}`}
                                      className={`px-1 py-0.5 rounded text-[9px] font-bold shrink-0 whitespace-nowrap ${
                                        reviewOutcome.remark_status === 'APPROVED'
                                          ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                                          : 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                                      }`}
                                      title={remarkTooltip}
                                    >
                                      {reviewOutcome.remark_status === 'APPROVED' ? 'Approved' : 'Rejected'}
                                    </span>
                                  )}
                                </div>
                              );
                            })()}
                          </td>
                          <td className="px-1.5 py-1.5 text-right align-middle whitespace-nowrap truncate overflow-hidden min-w-0 border-b border-slate-200/80 dark:border-gray-800">
                            {isRowScanning ? (
                              <span
                                className="inline-flex items-center gap-1 font-bold text-blue-600 dark:text-blue-400 font-mono text-[10px]"
                                title="Text scan completes in under 1 min"
                              >
                                <Loader2 size={10} className="animate-spin" />
                                Scanning...
                              </span>
                            ) : isRowError ? (
                              <span
                                className="font-medium text-slate-500 dark:text-gray-400 font-mono text-[11px]"
                                title={rowScan?.error || 'Scan error'}
                              >
                                0 / {maxWeightLabel}
                              </span>
                            ) : isRowNA ? (
                              <span
                                data-testid={`score-na-${q.refId}`}
                                className="font-medium text-slate-500 dark:text-gray-400 font-mono text-[11px]"
                                title={NOT_APPLICABLE_TOOLTIP}
                              >
                                0 (N/A)
                              </span>
                            ) : verified && ev ? (
                              <span
                                className="font-bold text-emerald-600 dark:text-emerald-400 font-mono text-[11px]"
                                title={verifiedBadge ? verifiedBadge.tooltip : `Verified · Raw: ${ev.raw_score}/${qRawMax}`}
                              >
                                +{Number(ev.weighted_score).toFixed(2)} / {maxWeightLabel}
                              </span>
                            ) : rejected && ev ? (
                              <span
                                className="font-bold text-rose-600 dark:text-rose-400 font-mono text-[11px]"
                                title={`${ev.match_status}: ${ev.reasoning} · Self-claim: ${q.score}/${qRawMax}`}
                              >
                                0 / {maxWeightLabel}
                              </span>
                            ) : q.attachmentName ? (
                              <span
                                className="font-bold text-amber-700 dark:text-amber-300 font-mono text-[11px]"
                                title={`${EVALUATION_UI_LABELS.waitingToCheck} · Your Selection: ${q.score}/${qRawMax} (not checked)`}
                              >
                                0 / {maxWeightLabel}
                              </span>
                            ) : (
                              <span
                                className="font-medium text-slate-500 dark:text-gray-400 font-mono text-[11px]"
                                title={`0 / ${maxWeightLabel} verified · Self-claim: ${q.score}/${qRawMax} (unverified)`}
                              >
                                0 / {maxWeightLabel}
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          );
        })}

        {/* ── STEPPER NAVIGATION FOOTER BAR ── */}
        <div className="flex items-center justify-between px-3.5 py-2.5 rounded-xl bg-white dark:bg-gray-900 border border-slate-200 dark:border-slate-800 shadow-xs">
          <button
            type="button"
            onClick={handlePrevTab}
            disabled={isFirstTab && !viewAllModules}
            className={`btn btn-secondary btn-sm flex items-center gap-1.5 font-bold ${isFirstTab && !viewAllModules ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'}`}
          >
            <ChevronLeft size={15} /> Previous Module
          </button>

          <div className="text-xs font-bold text-slate-600 dark:text-gray-300">
            {viewAllModules ? 'Viewing All 6 Evaluation Modules' : `Step ${currentTabIndex + 1} of ${MODULE_TABS.length}: ${activeModuleMeta.name}`}
          </div>

          <div className="flex items-center gap-2">
            {!isLastTab && !viewAllModules && (
              <button
                type="button"
                onClick={handleNextTab}
                className="btn btn-primary btn-sm flex items-center gap-1.5 font-bold cursor-pointer"
              >
                Next Module ({MODULE_TABS[currentTabIndex + 1].name}) <ChevronRight size={15} />
              </button>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="btn btn-primary btn-sm flex items-center gap-1.5 font-bold cursor-pointer"
            >
              {submitting ? (
                <>
                  <Clock className="animate-spin" size={15} /> Evaluating...
                </>
              ) : (
                <>
                  <Send size={14} /> Submit Final Qualification
                </>
              )}
            </button>
          </div>
        </div>
      </form>

      {/* Detailed Report Modal */}
      {showDetailedReportModal && (
        <div
          onClick={createBackdropClickHandler(setShowDetailedReportModal, false)}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-fade-in"
        >
          <div className="bg-white dark:bg-gray-900 rounded-2xl max-w-2xl w-full p-6 shadow-2xl border border-slate-200 dark:border-gray-800 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-gray-800">
              <div className="flex items-center gap-2">
                <FileCheck className="text-blue-600" size={20} />
                <h3 className="text-lg font-black text-slate-900 dark:text-white">
                  360° AI Evaluation Comprehensive Report
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowDetailedReportModal(false)}
                className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800 text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-4 rounded-xl bg-slate-900 text-white flex items-center justify-between">
              <div>
                <span className="text-[10px] text-slate-400 uppercase font-bold block">Vendor Organization</span>
                <span className="text-base font-extrabold text-white">{vendorName}</span>
                {previousSubmission?.submissionDate && (
                  <span className="block text-[11px] text-slate-300 font-medium mt-0.5">
                    {formatIndianDateTime(previousSubmission.submissionDate)}
                  </span>
                )}
              </div>
              <div className="text-right">
                <span className="text-[10px] text-slate-400 uppercase font-bold block">Verified Score</span>
                <span className="text-3xl font-black text-emerald-400 mono">{verifiedScorePercent}%</span>
                <span className="block text-[10px] text-slate-400 mt-0.5">{EVALUATION_UI_LABELS.yourSelection(totalScorePercent)}</span>
              </div>
            </div>

            <div
              data-testid="detailed-report-verification-notice"
              className="p-3 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/70 text-xs font-semibold text-blue-900 dark:text-blue-200 flex items-center gap-2"
            >
              <Clock size={14} className="text-blue-600 dark:text-blue-400 shrink-0" />
              <span>Once your data has been verified, your score will be updated.</span>
            </div>

            <div className="space-y-2">
              <h4 className="text-xs font-bold text-slate-700 dark:text-gray-300 uppercase tracking-wider">Module Breakdown</h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {MODULE_TABS.map((tab, idx) => {
                  const pSummary = getPillarScoreSummary(tab.id);
                  const pTotal = getPillarTotal(tab.id);
                  const verifiedW = getVerifiedPillarWeighted(tab.id);
                  const pctLabel = pSummary.pct !== null ? `${Math.round(pSummary.pct)}%` : 'N/A';
                  return (
                    <div key={tab.id} className="p-3 rounded-xl border border-slate-200 dark:border-gray-800 bg-slate-50/50 dark:bg-gray-850/50 flex items-center justify-between">
                      <div>
                        <span className="text-[11px] font-bold text-slate-800 dark:text-gray-200 block">
                          {idx + 1}. {tab.name}
                        </span>
                        <span className="text-[10px] text-slate-500 dark:text-gray-400">
                          {pSummary.applicableMax > 0
                            ? `Verified: ${formatCompactPoints(verifiedW)}/${formatCompactPoints(pSummary.applicableMax)} pts • Your Selection: ${formatCompactPoints(pTotal.weighted)}/${formatCompactPoints(pSummary.applicableMax)}`
                            : 'N/A (No applicable criteria)'}
                        </span>
                      </div>
                      <span className="text-xs font-bold text-emerald-600 dark:text-emerald-400 font-mono">
                        {pctLabel}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {(() => {
              const remarkEntries = Object.values(qState)
                .map((q) => {
                  const rev = criterionReviews[q.refId];
                  const vendorRemark = (q.remarks || rev?.vendor_remarks || '').trim();
                  const reviewerNote = (rev?.reviewer_note || '').trim();
                  const rawStatus = rev?.remark_status;
                  const ev = getCriterionEvidence(q.refId);
                  const hasOv = Boolean(ev?.override);
                  const isNA = !hasOv && Boolean(q.isNotApplicable ?? ev?.is_not_applicable);
                  const statusLabel =
                    rawStatus === 'APPROVED'
                      ? 'Approved'
                      : rawStatus === 'REJECTED'
                      ? 'Rejected'
                      : isNA
                      ? 'N/A'
                      : vendorRemark || rawStatus === 'PENDING_REVIEW'
                      ? 'Pending'
                      : null;
                  if (!isNA && !vendorRemark && !reviewerNote && !statusLabel) return null;
                  const hasScore = Boolean(!isNA && ev && (ev.override || isCriterionVerified(ev)));
                  const scoreVal = hasScore && ev ? Number(ev.weighted_score || 0) : 0;
                  return {
                    refId: q.refId,
                    criteria: q.criteria,
                    vendorRemark,
                    reviewerNote,
                    statusLabel,
                    isNA,
                    scoreVal,
                    maxWeight: isNA ? 0 : q.maxWeight,
                  };
                })
                .filter((x): x is NonNullable<typeof x> => x !== null);

              return (
                <div className="space-y-2" data-testid="detailed-report-reviews">
                  <h4 className="text-xs font-bold text-slate-700 dark:text-gray-300 uppercase tracking-wider">Remarks</h4>
                  {remarkEntries.length === 0 ? (
                    <div className="p-3 rounded-lg border border-dashed border-slate-200 dark:border-gray-800 text-xs text-slate-500 dark:text-gray-400">
                      No remarks added for this submission.
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {remarkEntries.map((entry) => (
                        <div
                          key={entry.refId}
                          className="p-2.5 rounded-lg border border-slate-200 dark:border-gray-800 bg-slate-50/70 dark:bg-gray-850/50 text-xs flex flex-col gap-1"
                        >
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="font-mono font-bold text-blue-700 dark:text-blue-300 shrink-0">{entry.refId}</span>
                              <span className="font-semibold text-slate-800 dark:text-gray-200 truncate">{entry.criteria}</span>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <span className="font-mono text-[10px] font-bold text-slate-600 dark:text-gray-300">
                                {entry.isNA ? '0 (N/A)' : `${entry.scoreVal.toFixed(2)} / ${entry.maxWeight.toFixed(2)} pts`}
                              </span>
                              {entry.statusLabel && (
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                    entry.statusLabel === 'Approved'
                                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                                      : entry.statusLabel === 'Rejected'
                                      ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                                      : entry.statusLabel === 'N/A'
                                      ? 'bg-slate-200 text-slate-700 dark:bg-gray-800 dark:text-gray-300'
                                      : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                                  }`}
                                >
                                  {entry.statusLabel === 'N/A' ? NOT_APPLICABLE_OPTION_LABEL : entry.statusLabel}
                                </span>
                              )}
                            </div>
                          </div>
                          {entry.vendorRemark && (
                            <div className="text-[11px] text-slate-700 dark:text-gray-200 italic break-words">
                              &ldquo;{entry.vendorRemark}&rdquo;
                            </div>
                          )}
                          {entry.reviewerNote && (
                            <div className="text-[11px] text-slate-600 dark:text-gray-300 break-words">
                              Reviewer note: {entry.reviewerNote}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="flex justify-end pt-3 border-t border-slate-100 dark:border-gray-800">
              <button
                type="button"
                onClick={() => setShowDetailedReportModal(false)}
                className="btn btn-secondary btn-sm font-bold cursor-pointer"
              >
                Close Report
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Non-blocking 10-second floating note for verified match < 95% */}
      {lowMatchNote && (
        <div
          key={lowMatchNote.key}
          role="status"
          aria-live="polite"
          data-testid="low-match-10s-note"
          className="fixed bottom-4 right-4 z-50 w-full max-w-sm rounded-xl border border-amber-300 dark:border-amber-700 bg-white dark:bg-gray-900 shadow-2xl overflow-hidden"
        >
          <div className="p-3.5 flex items-start gap-2.5">
            <AlertTriangle size={16} className="text-amber-500 shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="text-xs font-extrabold text-slate-900 dark:text-white">
                Want to reach a 100% score?
              </div>
              <p className="text-[11px] leading-relaxed text-slate-600 dark:text-gray-300">
                {lowMatchNote.items.length === 1
                  ? `Your document for ${lowMatchNote.items[0].refId} was verified at ${lowMatchNote.items[0].pct}% Match (below 95%). Add all supporting details and justification in the Remarks column — our Category Manager or Admin will review it and can update your score up to 100%.`
                  : `Your documents for ${lowMatchNote.items.map((i) => i.refId).join(', ')} matched below 95%. Add all supporting details and justification in the Remarks column so our Category Manager or Admin can review and update your score up to 100%.`}
              </p>
            </div>
            <button
              type="button"
              onClick={dismissLowMatchNote}
              aria-label="Close note"
              className="p-0.5 rounded text-slate-400 hover:text-slate-700 dark:hover:text-gray-200 cursor-pointer shrink-0"
            >
              <X size={14} />
            </button>
          </div>
          <div className="h-1 w-full bg-amber-100 dark:bg-amber-950/60 overflow-hidden">
            <div
              data-testid="low-match-progress-bar"
              className="h-full bg-amber-500 origin-left"
              style={{
                animation: 'evalShrinkBar 10s linear forwards',
              }}
            />
          </div>
          <style>{`@keyframes evalShrinkBar { from { transform: scaleX(1); } to { transform: scaleX(0); } }`}</style>
        </div>
      )}
    </div>
  );
}
