'use client';

import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useApp } from '@/lib/store';
import {
  BUYER_EVALUATION_SUMMARY_COLUMNS,
  createBooleanSetterHandler,
  createColumnResetHandler,
  createColumnSortClickHandler,
  getSortIndicatorSymbol,
  getTableAriaSort,
  getTableColumnClass,
  VENDOR_EVALUATION_DOCUMENT_LIST_LIMIT,
  VENDOR_EVALUATION_GATE_SCORE,
  VENDOR_EVALUATION_PILLARS,
  isBuyerUploadedVendor,
  isProcucevNetworkVendor,
  isRfqOrPoSummaryEntity,
  isVendorActive,
  type TableColumnOption,
  type TableSortState,
} from '@/lib/constants';
import ColumnSettingsPopup from '@/app/category-manager/components/ColumnSettingsPopup';
import { LoadingState, LoadingValue } from '@/app/components/LoadingIndicators';
import ActionCenterSummaryPopupModal from '@/app/category-manager/components/ActionCenterSummaryPopupModal';
import {
  analyzeEvaluationDocuments,
  fetchEvaluationDocumentBlob,
  fetchVendorEvaluation360Requests,
  markEvaluationsAsSeen,
  notifyEvaluationReviewUpdated,
  submitCriterionRemarkReview,
} from '@/lib/vendorEvaluation360Client';
import { fetchAllVendors } from '@/lib/rfqClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type {
  ActionCenterSummaryPopupColumn,
  BuyerAccount,
  CriterionReviewRecord,
  QuestionEvaluationItem,
  VendorEntry,
  VendorEvaluation360Record,
  VendorEvaluation360Summary,
  VendorEvaluationPillarId,
  VendorEvaluationPillarView,
  VendorEvaluationRecord,
  VendorEvaluationSelectOption,
  VendorEvaluationSummaryProps,
  VendorEvaluationSummaryView,
} from '@/lib/types';
import {
  ArrowLeft,
  Building2,
  Check,
  ChevronDown,
  Clock,
  Eye,
  FileCheck,
  FileText,
  Loader2,
  Paperclip,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  UploadCloud,
  X,
} from 'lucide-react';
import CompanyHoverTooltip from '@/app/components/CompanyHoverTooltip';
import EvaluationDocumentPreviewModal from '@/app/components/EvaluationDocumentPreviewModal';
import EvaluationEvidencePanel from '@/app/components/EvaluationEvidencePanel';
import { normalizeLegacyCriterionLabel, resolveAttachmentAuditState } from '@/lib/evaluationRubric';

const SUMMARY = UI_STRINGS.vendorEvaluationSummary;
const NOT_RECORDED = UI_STRINGS.recordPlaceholders.notRecorded;
const NOT_EVALUATED = UI_STRINGS.recordPlaceholders.notEvaluated;
const NOT_APPLICABLE = UI_STRINGS.recordPlaceholders.notApplicable;

// Classification helpers shared with Buyer Vendor Directory.
export const isBuyerUploaded = isBuyerUploadedVendor;
export const isProcucevVendor = isProcucevNetworkVendor;
export const isRfqOrPoSummary = isRfqOrPoSummaryEntity;

/** A finite number from a number or a numeric string. Anything else counts as not on record. */
function toScore(value: unknown): number | null {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null;
}

/** Trimmed text, or null when the value is missing or blank. */
function toText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function evaluationTimeMs(record: Partial<VendorEvaluationRecord> | null | undefined): number {
  if (!record?.submissionDate) return 0;
  const parsed = Date.parse(record.submissionDate);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareNewestEvaluation(a: VendorEvaluationRecord, b: VendorEvaluationRecord): number {
  const diff = evaluationTimeMs(b) - evaluationTimeMs(a);
  if (diff !== 0) return diff;
  return String(b.id || '').localeCompare(String(a.id || ''));
}

function findEvaluation(
  records: VendorEvaluationRecord[] | undefined,
  vendorId: string,
  vendorName?: string | null,
  vendorEmail?: string | null
): VendorEvaluationRecord | null {
  const list = records || [];
  const lowerId = vendorId.toLowerCase();
  const lowerName = (vendorName || '').trim().toLowerCase();
  const lowerEmail = (vendorEmail || '').trim().toLowerCase();
  const idMatches = list.filter((e) => e.vendorId === vendorId || (e.vendorName || '').toLowerCase() === lowerId);
  if (idMatches.length > 0) {
    return [...idMatches].sort(compareNewestEvaluation)[0];
  }
  const fallbackMatches = list.filter(
    (e) =>
      (lowerEmail !== '' && (e.email || '').trim().toLowerCase() === lowerEmail) ||
      (lowerName !== '' && (e.vendorName || '').trim().toLowerCase() === lowerName)
  );
  if (fallbackMatches.length > 0) {
    return [...fallbackMatches].sort(compareNewestEvaluation)[0];
  }
  return null;
}

function resolveBuyerAttribution(
  vendor: Partial<VendorEntry> & { buyerEmail?: string; buyerAccountId?: string },
  buyerAccounts: BuyerAccount[],
  eval360Match?: VendorEvaluation360Record | null
): string | null {
  const direct = toText(vendor.addedByBuyerCompany);
  if (direct) return direct;
  if (eval360Match) {
    const fromEval = toText(eval360Match.buyerCompanyName) || toText(eval360Match.buyerName) || toText(eval360Match.buyerEmail);
    if (fromEval) return fromEval;
  }
  const candidateIds = [vendor.buyerId, vendor.buyerAccountId].filter(Boolean).map((v) => String(v).toLowerCase());
  const candidateEmail = toText(vendor.buyerEmail)?.toLowerCase();
  const matchedBuyer = buyerAccounts.find(
    (acc) =>
      (acc.id && candidateIds.includes(acc.id.toLowerCase())) ||
      (candidateEmail && (acc.corporateEmail || '').toLowerCase() === candidateEmail)
  );
  if (matchedBuyer) {
    return toText(matchedBuyer.organizationName) || toText(matchedBuyer.contactPerson) || toText(matchedBuyer.corporateEmail);
  }
  return toText(vendor.buyerEmail);
}

function buildSelectOption(
  vendor: VendorEntry,
  overallScore: number | null,
  buyerAttribution?: string | null,
  meta?: { hasEvaluation?: boolean; latestSubmittedAt?: string | null; latestActivityAt?: string | null }
): VendorEvaluationSelectOption {
  return {
    id: vendor.id,
    name: toText(vendor.name),
    category: toText(vendor.majorCategory),
    contactPerson: toText(vendor.contactPerson),
    email: toText(vendor.email),
    phone: toText(vendor.phone),
    isBuyerUploaded: isBuyerUploaded(vendor),
    overallScore,
    buyerAttribution: buyerAttribution ?? null,
    hasEvaluation: meta?.hasEvaluation ?? false,
    latestSubmittedAt: meta?.latestSubmittedAt ?? null,
    latestActivityAt: meta?.latestActivityAt ?? null,
  };
}

function buildOptionFromRecord(record: VendorEvaluationRecord): VendorEvaluationSelectOption {
  return {
    id: record.vendorId,
    name: toText(record.vendorName),
    category: toText(record.category),
    contactPerson: toText(record.contactPerson),
    email: toText(record.email),
    phone: toText(record.phone),
    isBuyerUploaded: false,
    overallScore: toScore(record.overallScore),
    buyerAttribution: null,
    hasEvaluation: typeof record.overallScore === 'number',
    latestSubmittedAt: toText(record.submissionDate),
    latestActivityAt: toText(record.submissionDate),
  };
}

function parseIsoEpochMs(value?: string | null): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function buildPillarView(
  record: VendorEvaluationRecord | null,
  pillar: (typeof VENDOR_EVALUATION_PILLARS)[number]
): VendorEvaluationPillarView {
  const moduleScore = record?.moduleScores?.[pillar.moduleKey];
  return {
    pillarId: pillar.id,
    name: pillar.name,
    weight: pillar.weight,
    weightedScore: toScore(moduleScore?.weightedScore),
    remarks: toText(moduleScore?.remarks),
  };
}

/**
 * The supplier evaluation the summary shows. Scores and remarks come only from the evaluation record. Identity and
 * contact fields fall back to the supplier's own record. A null field means nothing is on record for it.
 */
function buildSummaryView(
  record: VendorEvaluationRecord | null,
  option: VendorEvaluationSelectOption | null
): VendorEvaluationSummaryView {
  const questions = record?.questionBreakdown;
  const documents = record?.documents;
  return {
    isBuyerUploaded: option?.isBuyerUploaded ?? false,
    vendorId: toText(record?.vendorId) ?? option?.id ?? null,
    vendorName: toText(record?.vendorName) ?? option?.name ?? null,
    contactPerson: toText(record?.contactPerson) ?? option?.contactPerson ?? null,
    email: toText(record?.email) ?? option?.email ?? null,
    phone: toText(record?.phone) ?? option?.phone ?? null,
    category: toText(record?.category) ?? option?.category ?? null,
    submissionDate: toText(record?.submissionDate),
    status: record?.status ?? null,
    overallScore: toScore(record?.overallScore),
    systemAction: toText(record?.systemAction),
    pillars: VENDOR_EVALUATION_PILLARS.map((pillar) => buildPillarView(record, pillar)),
    questions: Array.isArray(questions) ? questions : [],
    documents: Array.isArray(documents) ? documents : [],
  };
}

function syncDocumentsWithAuditState<T extends { name?: string | null; type?: string | null; verified?: boolean; status?: string | null }>(
  docs: T[],
  questions: QuestionEvaluationItem[],
  criterionReviews?: Record<string, CriterionReviewRecord>
): T[] {
  const byName = new Map<string, ReturnType<typeof resolveAttachmentAuditState>>();
  const byCriteria = new Map<string, ReturnType<typeof resolveAttachmentAuditState>>();
  for (const q of questions) {
    if (!q.attachmentName || q.is_not_applicable || q.compliance_status === 'NOT_APPLICABLE') continue;
    const state = resolveAttachmentAuditState(q, criterionReviews?.[q.refId]);
    byName.set(q.attachmentName.trim().toLowerCase(), state);
    if (q.criteria?.trim()) {
      byCriteria.set(q.criteria.trim().toLowerCase(), state);
    }
  }
  return docs.map((doc) => {
    const nameKey = (doc.name || '').trim().toLowerCase();
    const typeKey = (doc.type || '').trim().toLowerCase();
    const matched = (nameKey && byName.get(nameKey)) || (typeKey && byCriteria.get(typeKey)) || null;
    if (matched) {
      return { ...doc, verified: matched.verified, status: matched.status };
    }
    const rawStatus = toText(doc.status);
    if (!rawStatus && !doc.verified) return doc;
    const fallback = resolveAttachmentAuditState({ attachmentVerified: doc.verified, attachmentStatus: rawStatus });
    return { ...doc, verified: fallback.verified, status: fallback.status };
  });
}

/** Attachment line under a pillar's bar, using the single shared resolveAttachmentAuditState helper. */
function attachmentSummaryFor(
  questions: QuestionEvaluationItem[],
  pillarId: VendorEvaluationPillarId,
  criterionReviews?: Record<string, CriterionReviewRecord>
) {
  const pillarQuestions = questions.filter((q) => q.pillarId === pillarId);
  const total = pillarQuestions.length;
  if (total === 0) {
    return {
      label: SUMMARY.noCriteriaOnRecord,
      statusLabel: NOT_EVALUATED,
      statusClass: 'text-slate-500 dark:text-gray-400 font-medium',
    };
  }
  const uploadedItems = pillarQuestions.filter((q) => Boolean(q.attachmentName));
  const uploaded = uploadedItems.length;
  const verified = uploadedItems.filter(
    (q) => resolveAttachmentAuditState(q, criterionReviews?.[q.refId]).verified
  ).length;
  const label = formatString(SUMMARY.attachmentsUploaded, { uploaded, total });
  if (uploaded === 0) {
    return {
      label,
      statusLabel: SUMMARY.noAttachmentOnRecord,
      statusClass: 'text-amber-600 dark:text-amber-400 font-semibold',
    };
  }
  if (verified === uploaded && uploaded > 0) {
    return {
      label,
      statusLabel: uploaded === total ? SUMMARY.attachmentsAllVerified : formatString(SUMMARY.attachmentsVerified, { verified, uploaded }),
      statusClass: 'text-emerald-700 dark:text-emerald-400 font-bold',
    };
  }
  return {
    label,
    statusLabel: formatString(SUMMARY.attachmentsVerified, { verified, uploaded }),
    statusClass: 'text-indigo-600 dark:text-indigo-400 font-medium',
  };
}

function renderStatusBadge(status: VendorEvaluationSummaryView['status']) {
  const badgeBase =
    'inline-flex items-center justify-center text-center whitespace-nowrap leading-tight shrink-0 px-3.5 py-1.5 rounded-full text-xs font-black uppercase tracking-wider max-w-full';
  if (status === null) {
    return (
      <span className={`${badgeBase} bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-300 dark:border-slate-600`}>
        {NOT_EVALUATED}
      </span>
    );
  }
  if (status === 'PREFERRED ENTERPRISE SUPPLIER') {
    return (
      <span className={`${badgeBase} bg-emerald-100 dark:bg-emerald-500/20 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-500/40`}>
        {status}
      </span>
    );
  }
  if (status === 'CONDITIONAL / UNDER REVIEW') {
    return (
      <span className={`${badgeBase} bg-amber-100 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-500/40`}>
        {status}
      </span>
    );
  }
  if (status === 'DISQUALIFIED SUPPLIER') {
    return (
      <span className={`${badgeBase} bg-rose-100 dark:bg-rose-500/20 text-rose-800 dark:text-rose-300 border border-rose-300 dark:border-rose-500/40`}>
        {status}
      </span>
    );
  }
  // A status the record holds that this screen has no colour for is shown as written.
  return (
    <span className={`${badgeBase} bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-600`}>
      {status}
    </span>
  );
}

export default function VendorEvaluationSummary({
  evaluationRecord,
  vendorEvaluation,
  onBack,
  portalMode = 'buyer',
}: VendorEvaluationSummaryProps) {
  const {
    buyerVendors,
    buyerAccounts = [],
    vendorEvaluations,
    setActiveEvaluationRecord,
    showToast,
    dbConnected,
    isLoadingDB,
    refreshFromDB,
    fetchVendorEvaluation,
    currentUserSession,
    evaluationAccessError,
    setEvaluationAccessError,
    evaluationQuota,
    currentMode,
  } = useApp();

  const isManagementMode = portalMode === 'management';
  const sessionRole = String(currentUserSession?.role || '').toLowerCase();
  const canReviewRemarks =
    isManagementMode && (sessionRole === 'admin' || sessionRole === 'category_manager');

  const [reviewedEvalsById, setReviewedEvalsById] = useState<Record<string, VendorEvaluationRecord>>({});
  const reviewedEvalsRef = useRef<Record<string, VendorEvaluationRecord>>({});
  const [reviewModalItem, setReviewModalItem] = useState<{
    evaluationId: string;
    vendorId: string;
    question: QuestionEvaluationItem;
    maxWeight: number;
    aiRawScore: number | null;
    docId: string | null;
    storageAvailable: boolean;
  } | null>(null);
  const [reviewScoreInput, setReviewScoreInput] = useState<string>('');
  const [reviewNoteInput, setReviewNoteInput] = useState<string>('');
  const [reviewModalError, setReviewModalError] = useState<string | null>(null);
  const [pendingReviews, setPendingReviews] = useState<Record<string, 'approve' | 'reject' | 'edit'>>({});
  const [modalSaving, setModalSaving] = useState<boolean>(false);
  const [recheckRunning, setRecheckRunning] = useState<boolean>(false);
  const [recheckMessage, setRecheckMessage] = useState<string | null>(null);

  // Management portal state: Action Center 360° KPI counts, popup modal, and remote buyer-uploaded + platform vendors.
  const [eval360Summary, setEval360Summary] = useState<VendorEvaluation360Summary | null>(null);
  const [eval360Records, setEval360Records] = useState<VendorEvaluation360Record[]>([]);
  const [isLoadingEval360, setIsLoadingEval360] = useState<boolean>(isManagementMode);
  const [managementRemoteVendors, setManagementRemoteVendors] = useState<VendorEntry[]>([]);
  const [kpiModalType, setKpiModalType] = useState<'all' | 'completed' | 'pending' | null>(null);
  const [kpiPopupRecords, setKpiPopupRecords] = useState<VendorEvaluation360Record[]>([]);
  const [isLoadingKpiPopup, setIsLoadingKpiPopup] = useState<boolean>(false);
  const [kpiPopupError, setKpiPopupError] = useState<string | null>(null);
  const [buyerDocPreview, setBuyerDocPreview] = useState<{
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
    const activeUrl = buyerDocPreview.blobUrl;
    return () => {
      if (activeUrl) URL.revokeObjectURL(activeUrl);
    };
  }, [buyerDocPreview.blobUrl]);

  const closeBuyerDocPreview = useCallback(() => {
    setBuyerDocPreview((prev) => {
      if (prev.blobUrl) URL.revokeObjectURL(prev.blobUrl);
      return { isOpen: false, filename: '', contentType: '', blobUrl: null, loading: false, error: null };
    });
  }, []);

  const openBuyerDocPreview = useCallback(async (evalId: string, docId: string, filename: string) => {
    setBuyerDocPreview({
      isOpen: true,
      filename,
      contentType: '',
      blobUrl: null,
      loading: true,
      error: null,
    });
    const res = await fetchEvaluationDocumentBlob(evalId, docId, false);
    if ('error' in res) {
      setBuyerDocPreview({
        isOpen: true,
        filename,
        contentType: '',
        blobUrl: null,
        loading: false,
        error: res.error,
      });
      return;
    }
    const url = URL.createObjectURL(res.blob);
    setBuyerDocPreview({
      isOpen: true,
      filename: res.filename || filename,
      contentType: res.contentType,
      blobUrl: url,
      loading: false,
      error: null,
    });
  }, []);

  // All buyer vendors come exclusively from backend API state (never localStorage).
  const reconciledBuyerVendors = useMemo<VendorEntry[]>(
    () => buyerVendors || [],
    [buyerVendors]
  );

  const effectiveVendors = useMemo<VendorEntry[]>(() => {
    if (!isManagementMode) return reconciledBuyerVendors;
    const byKey = new Map<string, VendorEntry>();
    const addVendor = (v: VendorEntry) => {
      if (!v || !v.id) return;
      const key = v.id;
      if (!byKey.has(key)) {
        byKey.set(key, v);
      }
    };
    managementRemoteVendors.forEach(addVendor);
    reconciledBuyerVendors.forEach(addVendor);
    return Array.from(byKey.values());
  }, [isManagementMode, managementRemoteVendors, reconciledBuyerVendors]);

  const effectiveEvaluations = useMemo<VendorEvaluationRecord[]>(() => {
    const base = vendorEvaluations || [];
    if (!isManagementMode) return base;
    const byVendor = new Map<string, VendorEvaluationRecord>();
    const setIfNewer = (ev: VendorEvaluationRecord | null | undefined) => {
      if (!ev?.vendorId) return;
      const key = ev.vendorId.toLowerCase();
      const existing = byVendor.get(key);
      if (!existing || compareNewestEvaluation(ev, existing) < 0) {
        byVendor.set(key, ev);
      }
    };
    base.forEach(setIfNewer);
    [...eval360Records, ...kpiPopupRecords].forEach((rec) => {
      if (rec.evaluation) setIfNewer(rec.evaluation);
    });
    return Array.from(byVendor.values());
  }, [isManagementMode, vendorEvaluations, eval360Records, kpiPopupRecords]);

  // The reference load that carries the suppliers and their evaluations has finished and failed. An empty list then
  // does not mean nothing is on record, so the screen says the load failed.
  const loadFailed = isLoadingDB === false && dbConnected === false;
  // The same load is still running and nothing has arrived from it yet, so an empty picker is not yet "nothing
  // evaluated". The flag is also set during a re-fetch, which keeps the suppliers already listed on screen.
  const isReferenceDataLoading =
    Boolean(isLoadingDB) && reconciledBuyerVendors.length === 0 && (vendorEvaluations || []).length === 0;

  const activeRecord = evaluationRecord || vendorEvaluation;

  // Every supplier the picker knows about. The overall score is the score on its evaluation record, or null when it has none.
  const allOptions = useMemo<VendorEvaluationSelectOption[]>(() => {
    const evaluationById = new Map<string, VendorEvaluationRecord>();
    const allEvaluations: VendorEvaluationRecord[] = [];
    if (evaluationRecord?.vendorId) {
      evaluationById.set(evaluationRecord.vendorId, evaluationRecord);
      allEvaluations.push(evaluationRecord);
    }
    effectiveEvaluations.forEach((e) => {
      if (e.vendorId && !evaluationById.has(e.vendorId)) evaluationById.set(e.vendorId, e);
      allEvaluations.push(e);
    });

    const eval360ByVendor = new Map<string, VendorEvaluation360Record>();
    if (isManagementMode) {
      const setIfNewer = (key: string, rec: VendorEvaluation360Record) => {
        const existing = eval360ByVendor.get(key);
        const recMs = Date.parse(rec.evaluatedAt || rec.latestActivityAt || '') || 0;
        const extMs = existing ? Date.parse(existing.evaluatedAt || existing.latestActivityAt || '') || 0 : -1;
        if (!existing || recMs >= extMs) {
          eval360ByVendor.set(key, rec);
        }
      };
      eval360Records.forEach((rec) => {
        if (rec.vendorId) setIfNewer(rec.vendorId.toLowerCase(), rec);
        if (rec.vendorEmail) setIfNewer(rec.vendorEmail.toLowerCase(), rec);
        if (rec.vendorName) setIfNewer(rec.vendorName.toLowerCase(), rec);
      });
    }

    const optionById = new Map<string, VendorEvaluationSelectOption>();
    const matchedEvaluationRefs = new Set<VendorEvaluationRecord>();
    effectiveVendors.forEach((v) => {
      if (!v.id || isRfqOrPoSummaryEntity(v)) return;
      const matchedEval = findEvaluation(allEvaluations, v.id, v.name, v.email);
      // Inactive buyer vendors remain accessible when viewing a historical evaluation record,
      // but unevaluated inactive suppliers stay excluded from future evaluation selection.
      if (!isVendorActive(v) && !matchedEval && evaluationRecord?.vendorId !== v.id) return;
      if (matchedEval) matchedEvaluationRefs.add(matchedEval);
      const eval360Match = isManagementMode
        ? eval360ByVendor.get(v.id.toLowerCase()) ||
          (v.email ? eval360ByVendor.get(v.email.toLowerCase()) : undefined) ||
          (v.name ? eval360ByVendor.get(v.name.toLowerCase()) : undefined)
        : undefined;
      const buyerAttribution = isManagementMode && isBuyerUploaded(v)
        ? resolveBuyerAttribution(v, buyerAccounts, eval360Match)
        : null;
      optionById.set(
        v.id,
        buildSelectOption(
          v,
          toScore(matchedEval?.overallScore ?? eval360Match?.overallScore ?? (v as { evaluationScore?: unknown }).evaluationScore),
          buyerAttribution,
          {
            hasEvaluation: Boolean(matchedEval || eval360Match?.hasEvaluation),
            latestSubmittedAt: matchedEval?.submissionDate || eval360Match?.evaluatedAt || null,
            latestActivityAt: matchedEval?.submissionDate || eval360Match?.latestActivityAt || (v as { evaluationRequestedAt?: string; createdAt?: string }).evaluationRequestedAt || (v as { createdAt?: string }).createdAt || null,
          }
        )
      );
    });

    if (isManagementMode) {
      eval360Records.forEach((rec) => {
        const vid = rec.vendorId || rec.id;
        if (!vid || optionById.has(vid)) return;
        if (isRfqOrPoSummaryEntity({ id: vid, name: rec.vendorName, category: rec.majorCategory })) return;
        const isBuyer = isBuyerUploadedVendor({
          source: rec.vendorSource || undefined,
          buyerId: rec.buyerId || undefined,
          addedByBuyerCompany: rec.buyerCompanyName || undefined,
        });
        const buyerAttribution = isBuyer
          ? toText(rec.buyerCompanyName) || toText(rec.buyerName) || toText(rec.buyerEmail)
          : null;
        optionById.set(vid, {
          id: vid,
          name: toText(rec.vendorName),
          category: toText(rec.majorCategory),
          contactPerson: toText(rec.contactPerson),
          email: toText(rec.vendorEmail),
          phone: toText(rec.vendorPhone),
          isBuyerUploaded: isBuyer,
          overallScore: toScore(rec.overallScore),
          buyerAttribution,
          hasEvaluation: Boolean(rec.hasEvaluation),
          latestSubmittedAt: rec.evaluatedAt || rec.evaluation?.submissionDate || null,
          latestActivityAt: rec.latestActivityAt || rec.requestedAt || null,
        });
      });
    }

    evaluationById.forEach((e, id) => {
      if (isRfqOrPoSummaryEntity({ id: e.vendorId || id, name: e.vendorName, category: e.category })) return;
      if (!optionById.has(id) && !matchedEvaluationRefs.has(e)) optionById.set(id, buildOptionFromRecord(e));
    });
    return Array.from(optionById.values()).filter((opt) => !isRfqOrPoSummaryEntity(opt));
  }, [effectiveVendors, effectiveEvaluations, evaluationRecord, isManagementMode, eval360Records, buyerAccounts]);

  // Only buyer-uploaded suppliers (or an explicitly opened evaluation record) belong in the buyer evaluation picker.
  // In Category Manager and Admin portals, submitted evaluations appear FIRST sorted strictly by raw ISO latest submission timestamp DESC,
  // followed by unsubmitted requests sorted by latest request timestamp DESC.
  const companyOptions = useMemo(() => {
    const validOptions = allOptions.filter((c) => !isRfqOrPoSummaryEntity(c));
    if (isManagementMode) {
      return [...validOptions].sort((a, b) => {
        const aSub = Boolean(a.hasEvaluation);
        const bSub = Boolean(b.hasEvaluation);
        if (aSub !== bSub) return aSub ? -1 : 1;
        if (aSub && bSub) {
          const diff = parseIsoEpochMs(b.latestSubmittedAt) - parseIsoEpochMs(a.latestSubmittedAt);
          if (diff !== 0) return diff;
        }
        const actDiff = parseIsoEpochMs(b.latestActivityAt) - parseIsoEpochMs(a.latestActivityAt);
        if (actDiff !== 0) return actDiff;
        return String(a.id).localeCompare(String(b.id));
      });
    }
    return validOptions.filter(
      (c) => c.isBuyerUploaded || (evaluationRecord ? c.id === evaluationRecord.vendorId : false)
    );
  }, [allOptions, evaluationRecord, isManagementMode]);

  const urlVendorId =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('vendorId') || '' : '';
  const hasAutoSelectedRef = useRef(false);
  const manualSelectionRef = useRef(false);

  const initialVendorId =
    (activeRecord?.vendorId &&
    !isRfqOrPoSummaryEntity({
      id: activeRecord.vendorId,
      name: activeRecord.vendorName,
      category: activeRecord.category,
    })
      ? activeRecord.vendorId
      : '') ||
    companyOptions[0]?.id ||
    effectiveEvaluations.find(
      (e) => !isRfqOrPoSummaryEntity({ id: e.vendorId, name: e.vendorName, category: e.category })
    )?.vendorId ||
    '';
  const [selectedVendorId, setSelectedVendorId] = useState<string>(initialVendorId);
  const [dropdownOpen, setDropdownOpen] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedPillarFilter, setSelectedPillarFilter] = useState<'ALL' | VendorEvaluationPillarId>('ALL');
  const [evalTableSort, setEvalTableSort] = useState<TableSortState>({ key: null, dir: 'asc' });
  const [evalColumns, setEvalColumns] = useState<TableColumnOption[]>(() =>
    BUYER_EVALUATION_SUMMARY_COLUMNS.map((col) => ({ ...col }))
  );
  const [showEvalColumnSettings, setShowEvalColumnSettings] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Close dropdown on outside click
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Update selectedVendorId if evaluationRecord prop changes
  useEffect(() => {
    if (evaluationRecord?.vendorId) {
      setSelectedVendorId(evaluationRecord.vendorId);
    }
  }, [evaluationRecord]);

  // Synchronize selectedVendorId when navigating directly without evaluationRecord.
  // Respects explicit ?vendorId= deep link once, auto-selects index 0 (newest submitted vendor) once loaded,
  // and never snaps back after a user makes a manual selection or during background refreshes.
  useEffect(() => {
    if (evaluationRecord || companyOptions.length === 0) return;
    if (manualSelectionRef.current && selectedVendorId && companyOptions.some((c) => c.id === selectedVendorId)) {
      return;
    }
    if (!hasAutoSelectedRef.current && urlVendorId && companyOptions.some((c) => c.id === urlVendorId)) {
      hasAutoSelectedRef.current = true;
      setSelectedVendorId(urlVendorId);
      return;
    }
    if (!selectedVendorId || !companyOptions.some((c) => c.id === selectedVendorId)) {
      setSelectedVendorId(companyOptions[0].id);
      return;
    }
    if (isManagementMode && !isLoadingEval360 && !hasAutoSelectedRef.current && !manualSelectionRef.current) {
      hasAutoSelectedRef.current = true;
      if (companyOptions[0].id !== selectedVendorId) {
        setSelectedVendorId(companyOptions[0].id);
      }
    }
  }, [evaluationRecord, companyOptions, selectedVendorId, urlVendorId, isManagementMode, isLoadingEval360]);

  const hasRefreshedBuyerOnMountRef = useRef(false);
  // Buyer mode: refresh evaluations and buyer vendors from DB once on mount when connected so newly submitted vendor evaluations appear immediately.
  useEffect(() => {
    if (hasRefreshedBuyerOnMountRef.current || isManagementMode || !dbConnected || typeof refreshFromDB !== 'function') {
      return;
    }
    hasRefreshedBuyerOnMountRef.current = true;
    void refreshFromDB();
  }, [isManagementMode, dbConnected, refreshFromDB]);

  // Management mode: fetch live 360° KPI counts + all buyer-uploaded vendors across all buyers + platform vendors
  useEffect(() => {
    if (!isManagementMode) return;
    let active = true;
    setIsLoadingEval360(true);

    void Promise.all([
      fetchVendorEvaluation360Requests(),
      fetchAllVendors({ page: 1, pageSize: 200, buyerUploadedOnly: true }),
      fetchAllVendors({ page: 1, pageSize: 100 }),
    ]).then(([evalRes, buyerVendorsRes, platformVendorsRes]) => {
      if (!active) return;
      setEval360Summary(evalRes.summary);
      setEval360Records(evalRes.records);
      setIsLoadingEval360(false);
      // Only mark evaluations seen once the fetch succeeded (never on error or while loading).
      if (!evalRes.error && typeof markEvaluationsAsSeen === 'function') {
        void markEvaluationsAsSeen(evalRes.records, evalRes.summary);
      }

      const combined: VendorEntry[] = [];
      if (buyerVendorsRes.success && Array.isArray(buyerVendorsRes.candidates)) {
        combined.push(...(buyerVendorsRes.candidates as unknown as VendorEntry[]));
      }
      if (platformVendorsRes.success && Array.isArray(platformVendorsRes.candidates)) {
        combined.push(...(platformVendorsRes.candidates as unknown as VendorEntry[]));
      }
      if (combined.length > 0) {
        setManagementRemoteVendors((prev) => {
          const map = new Map<string, VendorEntry>();
          prev.forEach((v) => v.id && map.set(v.id, v));
          combined.forEach((v) => v.id && map.set(v.id, v));
          return Array.from(map.values());
        });
      }
    });

    return () => {
      active = false;
    };
  }, [isManagementMode]);

  // Management mode: live DB search across all vendors when typing in the supplier dropdown
  useEffect(() => {
    if (!isManagementMode || !dropdownOpen) return;
    const trimmed = searchQuery.trim();
    if (!trimmed) return;
    let active = true;
    const timer = setTimeout(() => {
      void fetchAllVendors({ page: 1, pageSize: 100, search: trimmed }).then((res) => {
        if (!active || !res.success || !Array.isArray(res.candidates)) return;
        const found = res.candidates as unknown as VendorEntry[];
        if (found.length === 0) return;
        setManagementRemoteVendors((prev) => {
          const map = new Map<string, VendorEntry>();
          prev.forEach((v) => v.id && map.set(v.id, v));
          found.forEach((v) => v.id && map.set(v.id, v));
          return Array.from(map.values());
        });
      });
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [isManagementMode, dropdownOpen, searchQuery]);

  const handleKpiCardClick = useCallback(async (type: 'all' | 'completed' | 'pending') => {
    setKpiModalType(type);
    setIsLoadingKpiPopup(true);
    setKpiPopupError(null);
    const res = await fetchVendorEvaluation360Requests({ status: type });
    setKpiPopupRecords(res.records);
    if (res.summary) setEval360Summary(res.summary);
    setKpiPopupError(res.error ?? null);
    setIsLoadingKpiPopup(false);
  }, []);

  const handleCloseKpiModal = useCallback(() => {
    setKpiModalType(null);
    setKpiPopupError(null);
  }, []);

  const handleKpiCardKeyDown = (e: React.KeyboardEvent, type: 'all' | 'completed' | 'pending') => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      void handleKpiCardClick(type);
    }
  };

  // Resolve the supplier shown on screen
  const activeEvalForSummary = useMemo<VendorEvaluationRecord | null>(() => {
    const withLocalPatch = (rec: VendorEvaluationRecord | null | undefined): VendorEvaluationRecord | null => {
      if (!rec) return null;
      return reviewedEvalsById[rec.id] || rec;
    };

    if (evaluationRecord && (!selectedVendorId || evaluationRecord.vendorId === selectedVendorId)) {
      return withLocalPatch(evaluationRecord);
    }
    if (selectedVendorId) {
      const option = allOptions.find((c) => c.id === selectedVendorId) ?? null;
      const stored = findEvaluation(effectiveEvaluations, selectedVendorId, option?.name, option?.email);
      if (stored) return withLocalPatch(stored);
      if (option) return null;
    }
    if (evaluationRecord) return withLocalPatch(evaluationRecord);
    const first = companyOptions[0];
    if (first) return withLocalPatch(findEvaluation(effectiveEvaluations, first.id, first.name, first.email));
    const storedFirst = effectiveEvaluations.find(
      (e) => !isRfqOrPoSummaryEntity({ id: e.vendorId, name: e.vendorName, category: e.category })
    );
    return withLocalPatch(storedFirst || null);
  }, [evaluationRecord, selectedVendorId, effectiveEvaluations, allOptions, companyOptions, reviewedEvalsById]);

  const summary: VendorEvaluationSummaryView | null = useMemo(() => {
    if (activeEvalForSummary) {
      const option =
        allOptions.find((c) => c.id === activeEvalForSummary.vendorId) ??
        (selectedVendorId ? allOptions.find((c) => c.id === selectedVendorId) ?? null : null);
      return buildSummaryView(activeEvalForSummary, option);
    }
    if (selectedVendorId) {
      const option = allOptions.find((c) => c.id === selectedVendorId) ?? null;
      if (option) return buildSummaryView(null, option);
    }
    return null;
  }, [activeEvalForSummary, selectedVendorId, allOptions]);

  const getCriterionMaxWeight = (q: QuestionEvaluationItem): number => {
    const activeRun = activeEvalForSummary?.evidenceRun || activeEvalForSummary?.analysisRun;
    const evMatch = (activeRun?.criteria_results || activeRun?.evidence || []).find((e) => e.ref_id === q.refId);
    if (typeof evMatch?.max_weight === 'number' && evMatch.max_weight > 0) {
      return evMatch.max_weight;
    }
    const modMeta = activeRun?.rubric_meta?.modules?.find((m) => m.id === q.pillarId);
    if (modMeta && modMeta.total_count > 0 && modMeta.module_max_weight > 0) {
      return Math.round((modMeta.module_max_weight / modMeta.total_count) * 100) / 100;
    }
    const countInPillar = (activeEvalForSummary?.questionBreakdown || []).filter((item) => item.pillarId === q.pillarId).length;
    const pillar = VENDOR_EVALUATION_PILLARS.find((p) => p.id === q.pillarId);
    const denom = countInPillar > 0 ? countInPillar : 1;
    return pillar ? Math.round((pillar.weight / denom) * 100) / 100 : 0;
  };

  const openReviewModal = (q: QuestionEvaluationItem, focusReject = false) => {
    if (!activeEvalForSummary) return;
    const activeRun = activeEvalForSummary.evidenceRun || activeEvalForSummary.analysisRun;
    const runEvidence = (activeRun?.criteria_results || activeRun?.evidence || []).find((e) => e.ref_id === q.refId);
    const storedDoc =
      (activeRun?.uploaded_documents || []).find(
        (d) => (q.document_id && (d.doc_id === q.document_id || d.document_id === q.document_id)) || (q.attachmentName && d.filename === q.attachmentName)
      ) || null;
    const docId = storedDoc?.doc_id || storedDoc?.document_id || q.document_id || runEvidence?.document_id || null;
    const storageAvailable = Boolean(storedDoc ? storedDoc.storage_available : q.storage_available);
    const existingReview = activeEvalForSummary.criterionReviews?.[q.refId];
    const aiRaw =
      existingReview?.original_ai_raw_score ??
      q.original_ai_raw_score ??
      (runEvidence && typeof runEvidence.raw_score === 'number' ? runEvidence.raw_score : null);
    const initialScore =
      existingReview?.manual_override_raw_score ??
      q.manual_override_raw_score ??
      aiRaw ??
      0;

    setReviewModalItem({
      evaluationId: activeEvalForSummary.id,
      vendorId: activeEvalForSummary.vendorId,
      question: q,
      maxWeight: getCriterionMaxWeight(q),
      aiRawScore: aiRaw,
      docId,
      storageAvailable,
    });
    setReviewScoreInput(String(initialScore));
    setReviewNoteInput(existingReview?.reviewer_note ?? q.reviewer_note ?? '');
    setReviewModalError(focusReject ? 'Please enter a reviewer note before rejecting this remark.' : null);
    setRecheckMessage(null);
  };

  const applyReviewUpdateToState = (
    targetEval: VendorEvaluationRecord,
    data: NonNullable<Awaited<ReturnType<typeof submitCriterionRemarkReview>>['data']>
  ) => {
    const mergeEval = (base: VendorEvaluationRecord): VendorEvaluationRecord => {
      const mergedReviews: Record<string, CriterionReviewRecord> = {
        ...(base.criterionReviews || {}),
        ...(data.criterionReview ? { [data.ref_id]: data.criterionReview } : {}),
      };
      // Preserve any concurrent row patches on sibling refIds.
      for (const [k, v] of Object.entries(data.criterionReviews || {})) {
        if (k === data.ref_id || !mergedReviews[k]) {
          mergedReviews[k] = v;
        }
      }

      const incomingRow =
        data.questionItem ||
        (Array.isArray(data.questionBreakdown)
          ? data.questionBreakdown.find((item) => item.refId === data.ref_id) || null
          : null);
      const baseBreakdown = Array.isArray(base.questionBreakdown) && base.questionBreakdown.length > 0
        ? base.questionBreakdown
        : (Array.isArray(data.questionBreakdown) ? data.questionBreakdown : []);
      const mergedBreakdown = baseBreakdown.map((item) => {
        const candidate = item.refId === data.ref_id && incomingRow ? incomingRow : item;
        const resolved = resolveAttachmentAuditState(candidate, mergedReviews[candidate.refId]);
        const hasAttachment = Boolean(candidate.attachmentName && !candidate.is_not_applicable && candidate.compliance_status !== 'NOT_APPLICABLE');
        return {
          ...candidate,
          attachmentVerified: hasAttachment ? resolved.verified : Boolean(candidate.attachmentVerified),
          attachmentStatus: hasAttachment ? resolved.status : candidate.attachmentStatus,
        };
      });

      // Update only EXISTING document rows — never create phantom entries for N/A or unattached rows.
      const baseDocs = Array.isArray(base.documents) && base.documents.length > 0
        ? base.documents
        : (Array.isArray(data.documents) ? data.documents : []);
      const mergedDocuments = syncDocumentsWithAuditState(baseDocs, mergedBreakdown, mergedReviews);

      return {
        ...base,
        overallScore: data.overallScore,
        original_overall_score: data.original_overall_score,
        status: data.status,
        systemAction: data.systemAction,
        moduleScores: data.moduleScores,
        questionBreakdown: mergedBreakdown,
        documents: mergedDocuments,
        criterionReviews: mergedReviews,
      };
    };

    const mergedSnapshot = mergeEval(reviewedEvalsRef.current[targetEval.id] || targetEval);
    reviewedEvalsRef.current = {
      ...reviewedEvalsRef.current,
      [mergedSnapshot.id]: mergedSnapshot,
    };
    setReviewedEvalsById((prev) => {
      const base = prev[targetEval.id] || mergedSnapshot;
      const next = mergeEval(base);
      reviewedEvalsRef.current = {
        ...prev,
        [next.id]: next,
      };
      return reviewedEvalsRef.current;
    });
    if (setActiveEvaluationRecord && evaluationRecord?.id === targetEval.id) {
      setActiveEvaluationRecord(mergedSnapshot);
    }
    notifyEvaluationReviewUpdated();
    if (isManagementMode) {
      void fetchVendorEvaluation360Requests().then((r) => {
        if (r.summary) setEval360Summary(r.summary);
      });
    }
  };

  const handleQuickApprove = async (q: QuestionEvaluationItem) => {
    const targetEval = activeEvalForSummary;
    if (!targetEval) return;
    setPendingReviews((prev) => ({ ...prev, [q.refId]: 'approve' }));
    try {
      const res = await submitCriterionRemarkReview({
        evaluationId: targetEval.id,
        refId: q.refId,
        action: 'APPROVE',
        reviewerNote: q.reviewer_note || undefined,
      });
      if (!res.success || !res.data) {
        showToast('Review Failed', res.error || 'Could not approve remark.', 'warning');
        return;
      }
      applyReviewUpdateToState(targetEval, res.data);
      showToast('Remark Approved', `${q.refId} marked Approved. Overall score: ${res.data.overallScore}%.`, 'success');
    } finally {
      setPendingReviews((prev) => {
        const next = { ...prev };
        delete next[q.refId];
        return next;
      });
    }
  };

  const handleSubmitReviewModal = async (action: 'APPROVE' | 'REJECT') => {
    const targetEval = activeEvalForSummary;
    if (!reviewModalItem || !targetEval) return;
    const trimmedNote = reviewNoteInput.trim();
    if (action === 'REJECT' && !trimmedNote) {
      setReviewModalError('Reviewer Note is required when rejecting a remark.');
      return;
    }
    const parsedScore = reviewScoreInput.trim() === '' ? null : Number(reviewScoreInput);
    if (action === 'APPROVE') {
      if (parsedScore === null || !Number.isFinite(parsedScore) || parsedScore < 0 || parsedScore > 5) {
        setReviewModalError('Enter a valid score between 0 and 5.');
        return;
      }
    }
    const targetRefId = reviewModalItem.question.refId;
    setModalSaving(true);
    setPendingReviews((prev) => ({ ...prev, [targetRefId]: action === 'REJECT' ? 'reject' : 'edit' }));
    setReviewModalError(null);
    try {
      const res = await submitCriterionRemarkReview({
        evaluationId: reviewModalItem.evaluationId,
        refId: targetRefId,
        action,
        newRawScore: action === 'APPROVE' ? parsedScore : undefined,
        reviewerNote: trimmedNote || undefined,
      });
      if (!res.success || !res.data) {
        setReviewModalError(res.error || 'Could not save review decision.');
        return;
      }
      applyReviewUpdateToState(targetEval, res.data);
      showToast(
        action === 'APPROVE' ? 'Score Updated & Approved' : 'Remark Rejected',
        `${targetRefId} saved. Overall score: ${res.data.overallScore}% (${res.data.status}).`,
        action === 'APPROVE' ? 'success' : 'info'
      );
      setReviewModalItem(null);
    } finally {
      setModalSaving(false);
      setPendingReviews((prev) => {
        const next = { ...prev };
        delete next[targetRefId];
        return next;
      });
    }
  };

  const handlePreviewModalDoc = async () => {
    if (!reviewModalItem?.docId || !reviewModalItem.storageAvailable) return;
    const res = await fetchEvaluationDocumentBlob(reviewModalItem.evaluationId, reviewModalItem.docId, false);
    if ('error' in res) {
      setRecheckMessage(res.error);
      return;
    }
    const url = URL.createObjectURL(res.blob);
    window.open(url, '_blank', 'noopener,noreferrer');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const handleRecheckModalDoc = async () => {
    if (!reviewModalItem?.docId || !reviewModalItem.storageAvailable) return;
    setRecheckRunning(true);
    setRecheckMessage(null);
    try {
      const fetched = await fetchEvaluationDocumentBlob(reviewModalItem.evaluationId, reviewModalItem.docId, false);
      if ('error' in fetched) {
        setRecheckMessage(fetched.error);
        return;
      }
      const file = new File([fetched.blob], fetched.filename || reviewModalItem.question.attachmentName || 'document.pdf', {
        type: fetched.contentType,
      });
      const scanRes = await analyzeEvaluationDocuments({
        files: [file],
        vendorId: reviewModalItem.vendorId || undefined,
        targetRefId: reviewModalItem.question.refId,
      });
      if (!scanRes.success || !scanRes.data) {
        setRecheckMessage(scanRes.error || 'Re-check failed.');
        return;
      }
      const hit = (scanRes.data.criteria_results || []).find((c) => c.ref_id === reviewModalItem.question.refId);
      if (hit && typeof hit.raw_score === 'number') {
        const hitRawMax = hit.raw_max ?? 5;
        setRecheckMessage(`Re-check complete: ${hit.match_status} (${hit.raw_score}/${hitRawMax}, ${hit.weighted_score} pts).`);
      } else {
        setRecheckMessage(`Re-check complete: ${hit?.match_status || 'NOT_FOUND'} — ${hit?.reasoning || 'No matching evidence.'}`);
      }
    } finally {
      setRecheckRunning(false);
    }
  };

  const reviewModalRawMax = (() => {
    if (!reviewModalItem || !activeEvalForSummary) return 5;
    const activeRun = activeEvalForSummary.evidenceRun || activeEvalForSummary.analysisRun;
    const evMatch = (activeRun?.criteria_results || activeRun?.evidence || []).find((e) => e.ref_id === reviewModalItem.question.refId);
    return typeof evMatch?.raw_max === 'number' && evMatch.raw_max > 0 ? evMatch.raw_max : 5;
  })();

  const selectedOption = useMemo(
    () => (summary?.vendorId ? allOptions.find((c) => c.id === summary.vendorId) ?? null : null),
    [allOptions, summary]
  );

  const filteredCompanyOptions = useMemo(() => {
    const validBase = companyOptions.filter((c) => !isRfqOrPoSummaryEntity(c));
    if (!searchQuery.trim()) return validBase;
    const q = searchQuery.toLowerCase();
    return validBase.filter(
      (c) =>
        (c.name || '').toLowerCase().includes(q) ||
        (c.category || '').toLowerCase().includes(q) ||
        (c.email || '').toLowerCase().includes(q) ||
        (c.contactPerson || '').toLowerCase().includes(q) ||
        (c.buyerAttribution || '').toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q)
    );
  }, [companyOptions, searchQuery]);

  const handleSelectCompany = (vendorId: string) => {
    manualSelectionRef.current = true;
    setSelectedVendorId(vendorId);
    setDropdownOpen(false);
    setSearchQuery('');
    const option = allOptions.find((c) => c.id === vendorId);
    if (!option) return;
    const existingRec = findEvaluation(effectiveEvaluations, vendorId, option.name, option.email);
    if (setActiveEvaluationRecord) {
      setActiveEvaluationRecord(existingRec);
    }
    if (!existingRec && fetchVendorEvaluation) {
      void fetchVendorEvaluation(vendorId).then((fetched) => {
        if (fetched && setActiveEvaluationRecord) {
          setActiveEvaluationRecord(fetched);
        }
      });
    }
    showToast(
      SUMMARY.companySelectedTitle,
      formatString(SUMMARY.companySelectedMessage, { name: option.name ?? NOT_RECORDED }),
      'info'
    );
  };

  const kpiModalColumns = useMemo<ActionCenterSummaryPopupColumn<VendorEvaluation360Record>[]>(() => {
    const kpiStr = SUMMARY.managementKpi;
    return [
      {
        key: 'vendorName',
        label: kpiStr.colSupplierDetails,
        render: (rec) => (
          <div>
            <div className="font-bold text-slate-900 dark:text-white">{rec.vendorName || NOT_RECORDED}</div>
            <div className="text-[10px] text-slate-500 dark:text-slate-400">
              {[rec.majorCategory, rec.vendorEmail, rec.vendorPhone].filter(Boolean).join(' · ') || NOT_RECORDED}
            </div>
          </div>
        ),
      },
      {
        key: 'buyerCompanyName',
        label: kpiStr.colBuyerSource,
        render: (rec) => {
          const buyerLabel = rec.buyerCompanyName || rec.buyerName || rec.buyerEmail;
          const isBuyer = Boolean(
            buyerLabel ||
            isBuyerUploadedVendor({
              source: rec.vendorSource || undefined,
              buyerId: rec.buyerId || undefined,
              addedByBuyerCompany: rec.buyerCompanyName || undefined,
            })
          );
          return (
            <div>
              <span
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider ${
                  isBuyer
                    ? 'bg-indigo-50 text-indigo-700 border border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800'
                    : 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800'
                }`}
              >
                {isBuyer ? kpiStr.buyerUploadedTag : kpiStr.procucevVendorTag}
              </span>
              <div className="text-[10px] text-slate-600 dark:text-slate-400 mt-0.5">
                {buyerLabel || kpiStr.noBuyerAttribution}
              </div>
            </div>
          );
        },
      },
      {
        key: 'evaluationStatus',
        label: kpiStr.colStatus,
        render: (rec) => (
          <div>
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                rec.hasEvaluation
                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                  : 'bg-rose-100 text-rose-800 dark:bg-rose-950/60 dark:text-rose-300'
              }`}
            >
              {rec.hasEvaluation ? kpiStr.badgeCompleted : kpiStr.badgePending}
            </span>
            {rec.evaluationGradeStatus && (
              <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                {rec.evaluationGradeStatus}
              </div>
            )}
          </div>
        ),
      },
      {
        key: 'overallScore',
        label: kpiStr.colScore360,
        render: (rec) => (
          <span className="font-mono font-bold text-slate-900 dark:text-white">
            {typeof rec.overallScore === 'number' ? `${rec.overallScore}%` : NOT_APPLICABLE}
          </span>
        ),
      },
    ];
  }, []);

  const renderDropdownPopover = () => (
    dropdownOpen && (
      <div className="absolute right-0 top-full mt-1.5 w-full sm:w-96 max-w-[calc(100vw-2rem)] bg-white dark:bg-gray-900 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-700 z-50 overflow-hidden animate-fade-in">
        {/* Header */}
        <div className="p-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-100/70 dark:bg-gray-950 flex items-center justify-between">
          <span className="text-[11px] font-bold text-slate-700 dark:text-gray-300 flex items-center gap-1.5">
            <UploadCloud size={13} className="text-indigo-600" />
            <span>{isManagementMode ? SUMMARY.pickerHeadingManagement : SUMMARY.pickerHeading}</span>
          </span>
          <span className="px-1.5 py-0.5 rounded-full text-[9px] font-mono bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 border border-indigo-200/50">
            <LoadingValue loading={isReferenceDataLoading} size={9} label={UI_STRINGS.loadingStates.messages.vendors}>
              {companyOptions.length}
            </LoadingValue>
          </span>
        </div>

        {/* Search Bar */}
        <div className="p-2.5 border-b border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-gray-950/60">
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-2.5 text-slate-400" />
            <input
              type="text"
              placeholder={isManagementMode ? SUMMARY.searchPlaceholderManagement : SUMMARY.searchPlaceholder}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-8 pr-3 py-1.5 text-xs rounded-md bg-white dark:bg-gray-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 focus:outline-none focus:border-indigo-500"
              autoFocus
            />
          </div>
          <div className="flex items-center justify-between text-[10px] text-slate-400 mt-1 px-1">
            <span>
              <LoadingValue loading={isReferenceDataLoading} size={10} label={UI_STRINGS.loadingStates.messages.vendors}>
                {formatString(
                  filteredCompanyOptions.length === 1 ? SUMMARY.foundOne : SUMMARY.foundMany,
                  { count: filteredCompanyOptions.length }
                )}
              </LoadingValue>
            </span>
            <span>{SUMMARY.clickToInspect}</span>
          </div>
        </div>

        {/* Options List */}
        <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
          {filteredCompanyOptions.length === 0 && isReferenceDataLoading ? (
            <LoadingState compact message={UI_STRINGS.loadingStates.messages.vendors} />
          ) : filteredCompanyOptions.length === 0 ? (
            <div className="p-4 text-center text-xs text-slate-400">
              {searchQuery.trim()
                ? formatString(SUMMARY.noSearchMatch, { query: searchQuery })
                : (isManagementMode ? SUMMARY.noSuppliersManagement : SUMMARY.noSuppliers)}
            </div>
          ) : (
            filteredCompanyOptions.map((c) => {
              const isSelected = c.id === summary?.vendorId;
              const optionTag = c.isBuyerUploaded
                ? (isManagementMode ? SUMMARY.managementKpi.buyerUploadedTag : SUMMARY.optionTagBuyer)
                : (isManagementMode ? SUMMARY.tagProcucevVendor : SUMMARY.optionTagProcucev);
              const subtitleParts = [c.category ?? NOT_RECORDED];
              if (isManagementMode && c.isBuyerUploaded && c.buyerAttribution) {
                subtitleParts.push(formatString(SUMMARY.managementKpi.buyerPrefix, { buyer: c.buyerAttribution }));
              }
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => handleSelectCompany(c.id)}
                  className={`w-full text-left p-2.5 flex items-center justify-between gap-2 hover:bg-indigo-50/60 dark:hover:bg-indigo-950/40 transition-colors ${
                    isSelected ? 'bg-indigo-50 dark:bg-indigo-950/60 font-bold' : ''
                  }`}
                >
                  <div className="truncate">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs font-bold text-slate-900 dark:text-white truncate">
                        {c.name ?? NOT_RECORDED}
                      </span>
                      <span
                        className={`text-[9px] px-1.5 py-0.2 rounded font-medium flex items-center gap-1 uppercase tracking-wider ${
                          c.isBuyerUploaded
                            ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800'
                            : 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                        }`}
                      >
                        {c.isBuyerUploaded ? <UploadCloud size={9} /> : <ShieldCheck size={9} />}
                        {optionTag}
                      </span>
                    </div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                      {subtitleParts.join(' · ')}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span
                      className={`text-xs font-mono font-bold ${
                        c.overallScore === null
                          ? 'text-slate-500 dark:text-slate-400'
                          : c.overallScore >= VENDOR_EVALUATION_GATE_SCORE
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400'
                      }`}
                    >
                      {c.overallScore === null ? NOT_APPLICABLE : `${c.overallScore}%`}
                    </span>
                    {isSelected && <Check size={14} className="text-indigo-600 dark:text-indigo-400" />}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    )
  );

  const renderManagementToolbar = () => {
    const kpiStr = SUMMARY.managementKpi;
    const selectedSubtitle = [
      summary?.category ?? NOT_RECORDED,
      summary?.isBuyerUploaded && selectedOption?.buyerAttribution
        ? formatString(kpiStr.buyerPrefix, { buyer: selectedOption.buyerAttribution })
        : null,
    ]
      .filter(Boolean)
      .join(' · ');
    const badgeLabel = summary?.isBuyerUploaded ? kpiStr.buyerUploadedTag : SUMMARY.tagProcucevVendor;

    const kpiCards: Array<{
      type: 'all' | 'completed' | 'pending';
      label: string;
      count: number;
      testId: string;
      cardClass: string;
      labelClass: string;
      countClass: string;
    }> = [
      {
        type: 'all',
        label: kpiStr.totalRequests,
        count: eval360Summary?.total ?? 0,
        testId: 'eval-kpi-total',
        cardClass: 'bg-[#0B1528] border-transparent text-white',
        labelClass: 'text-slate-300',
        countClass: 'text-white',
      },
      {
        type: 'completed',
        label: kpiStr.totalCompleted,
        count: eval360Summary?.completed ?? 0,
        testId: 'eval-kpi-completed',
        cardClass: 'bg-white dark:bg-slate-900 border-slate-200/80 dark:border-slate-800',
        labelClass: 'text-slate-500 dark:text-slate-400',
        countClass: 'text-[#065F46] dark:text-emerald-400',
      },
      {
        type: 'pending',
        label: kpiStr.totalPending,
        count: eval360Summary?.pending ?? 0,
        testId: 'eval-kpi-pending',
        cardClass: 'bg-white dark:bg-slate-900 border-slate-200/80 dark:border-slate-800',
        labelClass: 'text-slate-500 dark:text-slate-400',
        countClass: 'text-[#881337] dark:text-rose-400',
      },
    ];

    return (
      <div
        data-testid="management-evaluation-toolbar"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5 items-stretch relative z-30 min-w-0 max-w-full"
      >
        {kpiCards.map((card) => (
          <div
            key={card.type}
            role="button"
            tabIndex={0}
            onClick={() => void handleKpiCardClick(card.type)}
            onKeyDown={(e) => handleKpiCardKeyDown(e, card.type)}
            data-testid={card.testId}
            className={`flex flex-col justify-between p-4 rounded-2xl shadow-sm hover:shadow-md cursor-pointer transition-all border ${card.cardClass}`}
          >
            <span className={`text-[11px] font-semibold tracking-wider uppercase ${card.labelClass}`}>
              {card.label}
            </span>
            <span className={`text-2xl sm:text-3xl font-bold tracking-tight mt-3 ${card.countClass}`}>
              {isLoadingEval360 ? '...' : card.count.toLocaleString()}
            </span>
          </div>
        ))}

        {/* 4. Right-aligned Supplier Selector Dropdown Button matching KPI card height */}
        <div className="relative z-40 w-full min-w-0 flex" ref={dropdownRef}>
          <button
            type="button"
            onClick={() => setDropdownOpen((prev) => !prev)}
            aria-label={SUMMARY.pickerAriaLabel}
            className="flex items-center justify-between gap-3 p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 hover:border-indigo-500 text-xs font-bold text-slate-800 dark:text-slate-100 shadow-sm hover:shadow-md w-full h-full transition-all cursor-pointer text-left"
          >
            <div className="flex items-center gap-2.5 min-w-0 truncate">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 shrink-0" />
              <div className="min-w-0 truncate">
                <div className="flex items-center gap-1.5 truncate">
                  <span className="font-black text-slate-900 dark:text-white truncate">
                    {summary?.vendorName ?? NOT_RECORDED}
                  </span>
                  <span
                    className={`text-[9px] px-1.5 py-0.5 rounded font-bold uppercase tracking-wider flex items-center gap-1 shrink-0 ${
                      summary?.isBuyerUploaded
                        ? 'bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800'
                        : 'bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                    }`}
                  >
                    {summary?.isBuyerUploaded ? <UploadCloud size={9} /> : <ShieldCheck size={9} />}
                    {badgeLabel}
                  </span>
                </div>
                <span className="text-[10px] text-slate-500 dark:text-slate-400 font-normal truncate block mt-1">
                  {selectedSubtitle}
                </span>
              </div>
            </div>
            <ChevronDown size={15} className={`text-slate-400 transition-transform shrink-0 ${dropdownOpen ? 'rotate-180' : ''}`} />
          </button>
          {renderDropdownPopover()}
        </div>
      </div>
    );
  };

  const kpiModalTitle =
    kpiModalType === 'completed'
      ? SUMMARY.managementKpi.popupTitleCompleted
      : kpiModalType === 'pending'
      ? SUMMARY.managementKpi.popupTitlePending
      : SUMMARY.managementKpi.popupTitleAll;

  const renderKpiPopupModal = () =>
    isManagementMode && (
      <ActionCenterSummaryPopupModal<VendorEvaluation360Record>
        isOpen={kpiModalType !== null}
        onClose={handleCloseKpiModal}
        title={kpiModalTitle}
        subtitle={SUMMARY.managementKpi.popupSubtitle}
        totalCount={kpiPopupRecords.length}
        columns={kpiModalColumns}
        records={kpiPopupRecords}
        searchPlaceholder={SUMMARY.managementKpi.popupSearchPlaceholder}
        searchKeys={['vendorName', 'vendorEmail', 'majorCategory', 'buyerCompanyName', 'buyerName', 'buyerEmail', 'evaluationStatus']}
        isLoading={isLoadingKpiPopup}
        error={kpiPopupError}
      />
    );

  // Clear any stale per-vendor VENDOR_NOT_OWNED error so the buyer can view their own evaluations.
  useEffect(() => {
    if (!isManagementMode && evaluationAccessError?.code === 'VENDOR_NOT_OWNED') {
      setEvaluationAccessError?.(null);
    }
  }, [isManagementMode, evaluationAccessError, setEvaluationAccessError]);

  const isBuyerAccessBlocked =
    !isManagementMode &&
    Boolean(
      (evaluationAccessError && evaluationAccessError.code !== 'VENDOR_NOT_OWNED') ||
        (evaluationQuota && !evaluationQuota.canEvaluate) ||
        (!evaluationQuota && currentMode === 'mode_0')
    );

  if (isBuyerAccessBlocked) {
    const blockTitle = 'Subscription Required for Vendor Evaluation';
    const blockBody =
      evaluationAccessError?.error ||
      'Active subscription required to evaluate vendors. Upgrade from Mode 0 (Free Trial) to unlock evaluations.';

    return (
      <div className="space-y-4 animate-fade-in pb-4">
        <div
          data-testid="buyer-evaluation-locked-card"
          className="space-y-4 p-8 text-center glass-panel rounded-2xl border border-amber-200 dark:border-amber-800/60 max-w-xl mx-auto my-12"
        >
          <div className="w-12 h-12 mx-auto rounded-full bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center">
            <ShieldCheck size={24} />
          </div>
          <h3 className="text-base font-bold text-slate-800 dark:text-slate-100">
            {blockTitle}
          </h3>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            {blockBody}
          </p>
          {onBack && (
            <div className="pt-2">
              <button onClick={onBack} className="btn btn-secondary btn-sm">
                <ArrowLeft size={14} /> {SUMMARY.backAction}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (!summary) {
    return (
      <div className="space-y-4 animate-fade-in pb-4">
        {isManagementMode && renderManagementToolbar()}
        {renderKpiPopupModal()}
        <div className="space-y-4 p-8 text-center glass-panel rounded-2xl border border-slate-200 dark:border-slate-800 max-w-xl mx-auto my-12">
          {isReferenceDataLoading ? (
            <LoadingState message={UI_STRINGS.loadingStates.messages.evaluations} />
          ) : (
            <>
              <div className="w-12 h-12 mx-auto rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500 flex items-center justify-center">
                <Building2 size={24} />
              </div>
              <h3 className="text-base font-bold text-slate-800 dark:text-slate-100">
                {loadFailed ? SUMMARY.loadFailedTitle : SUMMARY.noEvaluationTitle}
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {loadFailed ? SUMMARY.loadFailedBody : SUMMARY.noEvaluationBody}
              </p>
              {loadFailed && (
                <div className="pt-1">
                  <button type="button" onClick={() => void refreshFromDB()} className="btn btn-primary btn-sm">
                    {SUMMARY.retryAction}
                  </button>
                </div>
              )}
            </>
          )}
          {!isManagementMode && onBack && (
            <div className="pt-2">
              <button onClick={onBack} className="btn btn-secondary btn-sm">
                <ArrowLeft size={14} /> {SUMMARY.backAction}
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const questions = summary.questions;
  const filteredQuestions = selectedPillarFilter === 'ALL'
    ? questions
    : questions.filter((q) => q.pillarId === selectedPillarFilter);
  const visiblePillars = selectedPillarFilter === 'ALL'
    ? summary.pillars
    : summary.pillars.filter((p) => p.pillarId === selectedPillarFilter);
  const pillarFilterOptions: Array<'ALL' | VendorEvaluationPillarId> = ['ALL', ...VENDOR_EVALUATION_PILLARS.map((p) => p.id)];

  const documents = syncDocumentsWithAuditState(
    summary.documents,
    questions,
    activeEvalForSummary?.criterionReviews
  );
  const verifiedDocumentCount = documents.filter((d) => d.verified).length;
  const visibleDocuments = documents.slice(0, VENDOR_EVALUATION_DOCUMENT_LIST_LIMIT);
  const overallScore = summary.overallScore;

  return (
    <div className="space-y-2.5 animate-fade-in pb-4">
      {/* Top Bar Navigation (Buyer Portal only) */}
      {!isManagementMode && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {onBack && (
              <button onClick={onBack} className="btn btn-secondary btn-sm">
                <ArrowLeft size={14} /> {SUMMARY.backAction}
              </button>
            )}
          </div>
        </div>
      )}

      {loadFailed && (
        <div role="alert" className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/30 text-xs text-amber-800 dark:text-amber-300">
          {SUMMARY.loadFailedStale}
        </div>
      )}

      {/* Management Mode: Unified Top KPI Toolbar + Right-Aligned Supplier Dropdown & Popup Modal */}
      {isManagementMode ? (
        <>
          {renderManagementToolbar()}
          {renderKpiPopupModal()}
        </>
      ) : (
        /* Buyer Portal: Interactive Company / Supplier Selection Dropdown Bar (unchanged) */
        <div className="glass-panel p-2.5 sm:p-3 rounded-xl border border-indigo-200/80 dark:border-indigo-900/50 bg-gradient-to-r from-indigo-50/70 via-white to-sky-50/70 dark:from-indigo-950/30 dark:via-gray-900/90 dark:to-sky-950/30 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-2.5 relative z-30 min-w-0 max-w-full">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-indigo-600 text-white flex items-center justify-center shrink-0 shadow-sm">
              <Building2 size={15} />
            </div>
            <div className="min-w-0">
              <div className="text-[10px] uppercase font-bold text-indigo-700 dark:text-indigo-400 tracking-wider">
                {SUMMARY.pickerLabel}
              </div>
              <div className="text-xs font-semibold text-slate-800 dark:text-slate-200 truncate">
                {SUMMARY.pickerHelp}
              </div>
            </div>
          </div>

          {/* Company Select Dropdown */}
          <div className="relative z-40 w-full md:w-auto min-w-0 max-w-full" ref={dropdownRef}>
            <button
              type="button"
              onClick={() => setDropdownOpen((prev) => !prev)}
              aria-label={SUMMARY.pickerAriaLabel}
              className="flex items-center justify-between gap-3 px-3.5 py-2 rounded-lg bg-white dark:bg-gray-800 border border-slate-300 dark:border-slate-700 hover:border-indigo-500 text-xs font-bold text-slate-800 dark:text-slate-100 shadow-sm w-full md:w-auto min-w-0 sm:min-w-[280px] md:min-w-[320px] max-w-full transition-all cursor-pointer text-left"
            >
              <div className="flex items-center gap-2 truncate">
                <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
                <div className="truncate">
                  <div className="flex items-center gap-1.5 truncate">
                    <span className="font-black text-slate-900 dark:text-white truncate">
                      {summary.vendorName ?? NOT_RECORDED}
                    </span>
                    <span
                      className={`text-[9px] px-1.5 py-0.2 rounded font-bold uppercase tracking-wider flex items-center gap-1 shrink-0 ${
                        summary.isBuyerUploaded
                          ? 'bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800'
                          : 'bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                      }`}
                    >
                      {summary.isBuyerUploaded ? <UploadCloud size={9} /> : <ShieldCheck size={9} />}
                      {summary.isBuyerUploaded ? SUMMARY.tagBuyerUploaded : SUMMARY.tagProcucevVendor}
                    </span>
                  </div>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 font-normal truncate block mt-0.5">
                    {summary.category ?? NOT_RECORDED}
                  </span>
                </div>
              </div>
              <ChevronDown size={15} className={`text-slate-400 transition-transform shrink-0 ${dropdownOpen ? 'rotate-180' : ''}`} />
            </button>
            {renderDropdownPopover()}
          </div>
        </div>
      )}

      {/* Main Vendor Evaluation Summary Table */}
      <div className="glass-panel p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900 shadow-sm relative z-10 space-y-2 min-w-0 max-w-full overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-slate-100 dark:border-gray-800">
          <h3 className="text-xs sm:text-sm font-bold uppercase tracking-wider text-slate-800 dark:text-gray-200 flex items-center gap-2">
            <FileCheck size={15} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
            <span>{SUMMARY.tableHeading}</span>
          </h3>
          {!isManagementMode && (
            <button
              type="button"
              onClick={createBooleanSetterHandler(setShowEvalColumnSettings, true)}
              data-testid="evaluation-summary-column-settings-btn"
              aria-label="Column Settings"
              title="Column Settings"
              className="btn btn-secondary btn-xs inline-flex items-center gap-1 font-semibold shrink-0"
            >
              <Settings size={12} />
              <span>Column Settings</span>
            </button>
          )}
        </div>

        {!isManagementMode && (
          <ColumnSettingsPopup
            isOpen={showEvalColumnSettings}
            onClose={createBooleanSetterHandler(setShowEvalColumnSettings, false)}
            columns={evalColumns}
            onSave={setEvalColumns}
            onReset={createColumnResetHandler(BUYER_EVALUATION_SUMMARY_COLUMNS, setEvalColumns)}
            title="Column Settings"
          />
        )}

        <div className="overflow-x-auto w-full max-w-full">
          <table className="w-full text-left text-xs border-collapse min-w-[360px] sm:min-w-full" data-testid="vendor-evaluation-summary-table">
            <thead>
              <tr className="border-b border-slate-200 dark:border-gray-800 text-slate-500 dark:text-gray-400 uppercase tracking-wider text-[10px] bg-slate-50/70 dark:bg-gray-950/70">
                <th
                  onClick={createColumnSortClickHandler('vendorName', setEvalTableSort)}
                  aria-sort={getTableAriaSort(evalTableSort, 'vendorName')}
                  className={getTableColumnClass(evalColumns, 'vendorName', 'py-2 px-2.5 min-w-[180px] sm:min-w-[200px] cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center gap-1">{SUMMARY.colVendorName} <span aria-hidden="true">{getSortIndicatorSymbol(evalTableSort, 'vendorName')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('status', setEvalTableSort)}
                  aria-sort={getTableAriaSort(evalTableSort, 'status')}
                  className={getTableColumnClass(evalColumns, 'status', 'py-2 px-2.5 text-center min-w-[140px] cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center justify-center gap-1">{SUMMARY.colEvaluationStatus} <span aria-hidden="true">{getSortIndicatorSymbol(evalTableSort, 'status')}</span></span>
                </th>
                <th
                  onClick={createColumnSortClickHandler('overallScore', setEvalTableSort)}
                  aria-sort={getTableAriaSort(evalTableSort, 'overallScore')}
                  className={getTableColumnClass(evalColumns, 'overallScore', 'py-2 px-2.5 text-center min-w-[120px] cursor-pointer select-none whitespace-nowrap hover:bg-slate-100 dark:hover:bg-gray-800')}
                >
                  <span className="inline-flex items-center justify-center gap-1">{SUMMARY.colVendorScore} <span aria-hidden="true">{getSortIndicatorSymbol(evalTableSort, 'overallScore')}</span></span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-gray-800/80">
              <tr className="hover:bg-slate-50/50 dark:hover:bg-gray-800/30 transition-colors align-middle">
                {/* 1. Vendor Name */}
                <td className={getTableColumnClass(evalColumns, 'vendorName', 'py-2.5 px-2.5 align-middle min-w-[180px]')}>
                  <div className="text-xs sm:text-sm font-black text-slate-900 dark:text-white flex items-center gap-1.5 min-w-0">
                    <CompanyHoverTooltip
                      name={summary.vendorName ?? ''}
                      type="vendor"
                      contact={{
                        contactPerson: summary.contactPerson ?? undefined,
                        mobile: summary.phone ?? undefined,
                        email: summary.email ?? undefined,
                        verified: summary.status === 'PREFERRED ENTERPRISE SUPPLIER',
                      }}
                    />
                    <ShieldCheck className="text-emerald-500 shrink-0" size={15} />
                  </div>
                </td>

                {/* 2. Evaluation Status */}
                <td className={getTableColumnClass(evalColumns, 'status', 'py-2.5 px-2.5 text-center align-middle whitespace-nowrap min-w-[140px]')}>
                  <div className="inline-flex items-center justify-center max-w-full">
                    {renderStatusBadge(summary.status)}
                  </div>
                </td>

                {/* 3. Vendor Score */}
                <td className={getTableColumnClass(evalColumns, 'overallScore', 'py-2.5 px-2.5 text-center align-middle space-y-0.5 whitespace-nowrap min-w-[120px]')}>
                  <div className="text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400 tracking-wider">
                    {SUMMARY.scoreLabel}
                  </div>
                  <div className="text-xl sm:text-2xl font-black mono text-emerald-600 dark:text-emerald-400">
                    {overallScore === null ? NOT_APPLICABLE : `${overallScore}%`}
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      {/* 6-Pillar Subtotal Summary & Auditor Remarks Table */}
      <div className="glass-panel p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900 shadow-sm space-y-2 min-w-0 max-w-full overflow-hidden">
        <div className="flex items-center justify-between pb-1.5 border-b border-slate-100 dark:border-gray-800">
          <h3 className="text-xs sm:text-sm font-bold uppercase tracking-wider text-slate-800 dark:text-gray-200 flex items-center gap-2">
            <Sparkles size={15} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
            <span>{SUMMARY.pillarsHeading}</span>
          </h3>
        </div>

        <div className="overflow-x-auto w-full max-w-full">
          <table className="w-full text-left text-xs border-collapse min-w-[550px]">
            <thead>
              <tr className="border-b border-slate-200 dark:border-gray-800 text-slate-500 dark:text-gray-400 uppercase tracking-wider text-[10px] bg-slate-50/70 dark:bg-gray-950/70">
                <th className="py-2 px-2.5">{SUMMARY.colPillarName}</th>
                <th className="py-2 px-2.5 text-center">{SUMMARY.colPillarWeight}</th>
                <th className="py-2 px-2.5 text-center">{SUMMARY.colPillarScore}</th>
                <th className="py-2 px-2.5 min-w-[120px]">{SUMMARY.colPillarBar}</th>
                {isManagementMode && (
                  <th className="py-2 px-2.5 min-w-[140px]">{SUMMARY.colPillarAttachments}</th>
                )}
                <th className="py-2 px-2.5 min-w-[180px]">{SUMMARY.colPillarRemarks}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-gray-800/80">
              {VENDOR_EVALUATION_PILLARS.map((pillar) => {
                const viewPillar = summary.pillars.find((p) => p.pillarId === pillar.id);
                const weightedScore = viewPillar?.weightedScore ?? null;
                const remarks = viewPillar?.remarks ?? null;
                const attachment = attachmentSummaryFor(questions, pillar.id, activeEvalForSummary?.criterionReviews);
                const barPercent = weightedScore === null ? 0 : Math.min(100, (weightedScore / pillar.weight) * 100);
                return (
                  <tr key={pillar.id} className="hover:bg-slate-50/80 dark:hover:bg-gray-800/40 transition-colors">
                    <td className="py-2 px-2.5 font-bold text-slate-800 dark:text-gray-200 whitespace-nowrap">
                      <span className={`inline-flex items-center justify-center w-5 h-5 rounded mr-2 text-[10px] font-bold ${pillar.accent.badge}`}>
                        {pillar.id}
                      </span>
                      <span>{pillar.name}</span>
                    </td>
                    <td className="py-2 px-2.5 text-center font-mono text-slate-600 dark:text-gray-400 font-semibold">
                      {pillar.weight}%
                    </td>
                    <td
                      className={`py-2 px-2.5 text-center font-mono font-bold whitespace-nowrap ${
                        weightedScore === null ? 'text-slate-500 dark:text-gray-400' : pillar.accent.score
                      }`}
                    >
                      {weightedScore === null
                        ? NOT_EVALUATED
                        : formatString(SUMMARY.pillarPoints, { score: weightedScore, weight: pillar.weight })}
                    </td>
                    <td className="py-2 px-2.5">
                      <div className="w-full bg-slate-100 dark:bg-gray-800 rounded-full h-1.5 overflow-hidden min-w-[80px]">
                        <div className={`${pillar.accent.bar} h-full rounded-full`} style={{ width: `${barPercent}%` }} />
                      </div>
                    </td>
                    {isManagementMode && (
                      <td className="py-2 px-2.5 text-[10px] min-w-[120px]">
                        <div className="flex flex-col">
                          <span className="text-slate-500">{attachment.label}</span>
                          <span className={attachment.statusClass}>{attachment.statusLabel}</span>
                        </div>
                      </td>
                    )}
                    <td className="py-2 px-2.5 text-[10px] min-w-[160px] max-w-[280px]">
                      <div className={`p-1.5 rounded break-words ${pillar.accent.remarksBox}`}>
                        <div className={`font-bold mb-0.5 ${pillar.accent.remarksTitle}`}>
                          💬 {formatString(SUMMARY.pillarRemarksTitle, { pillarId: pillar.id })}
                        </div>
                        <span className="text-slate-700 dark:text-gray-300 italic">{remarks ?? NOT_RECORDED}</span>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Evaluation Matrix */}
      <div className="glass-panel p-3 sm:p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 space-y-3 shadow-sm min-w-0 max-w-full overflow-hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2 border-b border-slate-100 dark:border-gray-800 min-w-0">
          <div className="min-w-0">
            <h3 className="text-xs sm:text-sm font-bold uppercase tracking-wider text-slate-800 dark:text-gray-200 flex items-center gap-2">
              <FileText size={15} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
              <span>{SUMMARY.matrixTitle}</span>
              {questions.length > 0 && formatString(SUMMARY.matrixCount, { count: questions.length })}
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-gray-400 truncate">
              {questions.length > 0
                ? (isManagementMode ? SUMMARY.matrixSubtitle : SUMMARY.matrixSubtitleBuyer)
                : SUMMARY.matrixNoScores}
            </p>
          </div>

          {/* Pillar Filter Pills */}
          <div className="flex items-center gap-1 overflow-x-auto text-xs pb-1 flex-wrap sm:flex-nowrap max-w-full">
            {pillarFilterOptions.map((p) => (
              <button
                key={p}
                onClick={() => setSelectedPillarFilter(p)}
                className={`px-2.5 py-1 rounded-md font-bold transition-all shrink-0 whitespace-nowrap ${
                  selectedPillarFilter === p
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'text-slate-600 dark:text-gray-400 hover:bg-slate-100 dark:hover:bg-gray-800'
                }`}
              >
                {p === 'ALL' ? SUMMARY.filterAll : p}
              </button>
            ))}
          </div>
        </div>

        <div className="w-full overflow-hidden">
          <table className="w-full table-fixed text-left text-xs border-collapse">
            <colgroup>
              <col className="w-[7%]" />
              <col className="w-[18%]" />
              <col className="w-[18%]" />
              <col className="w-[9%]" />
              <col className="w-[9%]" />
              <col className="w-[39%]" />
            </colgroup>
            <thead>
              <tr className="border-b border-slate-200 dark:border-gray-800 text-slate-400 dark:text-gray-500 uppercase tracking-wider text-[10px] bg-slate-50/50 dark:bg-gray-950/50">
                <th className="py-2 px-2 overflow-hidden truncate">{SUMMARY.colRef}</th>
                <th className="py-2 px-2 overflow-hidden truncate">{SUMMARY.colCriteria}</th>
                <th className="py-2 px-2 overflow-hidden truncate">{isManagementMode ? SUMMARY.colAttachment : SUMMARY.colDocumentBuyer}</th>
                <th className="py-2 px-2 text-center overflow-hidden truncate">{SUMMARY.colScore}</th>
                <th className="py-2 px-2 text-right overflow-hidden truncate">{SUMMARY.colWeighted}</th>
                <th className="py-2 px-2 overflow-hidden truncate">{SUMMARY.colRemarks}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-gray-800/80">
              {questions.length > 0
                ? filteredQuestions.map((q, idx) => {
                    const reviewRec: CriterionReviewRecord | undefined = activeEvalForSummary?.criterionReviews?.[q.refId];
                    const hasManualOv = Boolean(
                      reviewRec &&
                        reviewRec.manual_override_raw_score !== null &&
                        reviewRec.manual_override_raw_score !== undefined &&
                        Number.isFinite(Number(reviewRec.manual_override_raw_score))
                    );
                    const evRowMatch = (activeEvalForSummary?.evidenceRun?.criteria_results || activeEvalForSummary?.evidenceRun?.evidence || []).find(
                      (ev) => ev?.ref_id === q.refId
                    );
                    const isRowNA =
                      !hasManualOv &&
                      Boolean(
                        q.is_not_applicable === true ||
                          q.compliance_status === 'NOT_APPLICABLE' ||
                          evRowMatch?.is_not_applicable === true ||
                          evRowMatch?.match_status === 'NOT_APPLICABLE'
                      );
                    const score = toScore(reviewRec?.manual_override_raw_score ?? q.manual_override_raw_score ?? q.score);
                    const weighted = toScore(reviewRec?.manual_override_weighted_score ?? q.manual_override_weighted_score ?? q.weightedScore);
                    const remarks = toText(reviewRec?.vendor_remarks ?? q.vendor_remarks ?? q.remarks);
                    const remarkStatus = reviewRec?.remark_status || q.remark_status || (remarks ? 'PENDING_REVIEW' : 'NONE');
                    const reviewerNote = toText(reviewRec?.reviewer_note ?? q.reviewer_note);
                    return (
                      <tr key={q.refId ? `${q.refId}-${idx}` : `q-${idx}`} className="hover:bg-slate-50/80 dark:hover:bg-gray-800/40 transition-colors align-top">
                        <td className="py-2 px-2 overflow-hidden">
                          <span className="font-mono font-bold text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 inline-block whitespace-nowrap">
                            {toText(q.refId) ?? NOT_RECORDED}
                          </span>
                        </td>
                        <td className="py-2 px-2 font-semibold text-slate-800 dark:text-gray-200 break-words overflow-hidden">
                          {normalizeLegacyCriterionLabel(toText(q.criteria)) || NOT_RECORDED}
                        </td>
                        <td className="py-2 px-2 overflow-hidden">
                          {isManagementMode ? (
                            q.attachmentName ? (
                              <div className="flex items-center gap-1 font-mono text-[11px] text-indigo-600 dark:text-indigo-400 font-medium min-w-0">
                                <Paperclip size={12} className="shrink-0" />
                                <span className="truncate flex-1 min-w-0" title={q.attachmentName}>{q.attachmentName}</span>
                                {(() => {
                                  const attachState = resolveAttachmentAuditState(q, reviewRec);
                                  if (attachState.status === 'Verified') {
                                    return (
                                      <span className="text-[9px] px-1 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0 whitespace-nowrap">
                                        {SUMMARY.attachmentVerifiedBadge}
                                      </span>
                                    );
                                  }
                                  if (attachState.status === 'Rejected') {
                                    return (
                                      <span className="text-[9px] px-1 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 shrink-0 whitespace-nowrap">
                                        {SUMMARY.attachmentRejectedBadge}
                                      </span>
                                    );
                                  }
                                  return (
                                    <span className="text-[9px] px-1 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 shrink-0 whitespace-nowrap">
                                      {SUMMARY.attachmentPendingReview}
                                    </span>
                                  );
                                })()}
                              </div>
                            ) : (
                              <div className="flex items-center gap-1 text-[10px] text-amber-700 dark:text-amber-400 font-medium">
                                <Clock size={11} className="shrink-0" />
                                <span className="truncate">{SUMMARY.noAttachmentOnRecord}</span>
                              </div>
                            )
                          ) : (() => {
                            const activeRec =
                              evaluationRecord ??
                              (summary.vendorId
                                ? findEvaluation(effectiveEvaluations, summary.vendorId, summary.vendorName, summary.email)
                                : null);
                            const run = activeRec?.evidenceRun || activeRec?.analysisRun;
                            const evidenceItems = run?.criteria_results || run?.evidence || [];
                            const matchedDoc = evidenceItems.find(
                              (ev) =>
                                ev &&
                                ((q.refId && ev.ref_id === q.refId) || (q.attachmentName && ev.filename === q.attachmentName)) &&
                                ev.document_id &&
                                ev.storage_available === true
                            );
                            if (!activeRec?.id || !matchedDoc?.document_id) {
                              return <span className="text-slate-400 dark:text-gray-500">{NOT_RECORDED}</span>;
                            }
                            return (
                              <button
                                type="button"
                                onClick={() => void openBuyerDocPreview(activeRec.id, matchedDoc.document_id!, matchedDoc.filename || q.attachmentName || 'document')}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-bold text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 cursor-pointer"
                              >
                                <Eye size={12} /> {SUMMARY.viewDocumentButton}
                              </button>
                            );
                          })()}
                        </td>
                        <td className="py-2 px-2 text-center font-bold text-slate-800 dark:text-gray-200 mono whitespace-nowrap overflow-hidden">
                          {isRowNA ? 'N/A' : score === null ? NOT_EVALUATED : formatString(SUMMARY.scoreOutOfFive, { score: score.toFixed(1) })}
                        </td>
                        <td className="py-2 px-2 text-right font-bold text-indigo-600 dark:text-indigo-400 mono whitespace-nowrap overflow-hidden">
                          {isRowNA ? '0 (N/A)' : weighted === null ? NOT_EVALUATED : formatString(SUMMARY.weightedPercent, { value: weighted.toFixed(2) })}
                        </td>
                        <td className="py-2 px-2 text-[11px] text-slate-600 dark:text-gray-300 space-y-1.5 overflow-hidden">
                          <div className="flex items-start justify-between gap-2">
                            <span className="italic break-words min-w-0 flex-1" title={remarks ?? undefined}>
                              {remarks === null ? NOT_RECORDED : <>&quot;{remarks}&quot;</>}
                            </span>
                            {isRowNA && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-slate-200 text-slate-700 border border-slate-300 dark:bg-gray-800 dark:text-gray-300 dark:border-gray-700 shrink-0 whitespace-nowrap">
                                Not Applicable (N/A)
                              </span>
                            )}
                            {remarkStatus === 'PENDING_REVIEW' && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-100 text-amber-800 border border-amber-300 shrink-0 whitespace-nowrap">
                                Pending Review
                              </span>
                            )}
                            {remarkStatus === 'APPROVED' && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300 shrink-0 whitespace-nowrap">
                                Approved
                              </span>
                            )}
                            {remarkStatus === 'REJECTED' && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-rose-100 text-rose-800 border border-rose-300 shrink-0 whitespace-nowrap">
                                Rejected
                              </span>
                            )}
                          </div>
                          {reviewerNote && (
                            <div className="text-[10px] text-slate-500 dark:text-gray-400 break-words">
                              <strong>Reviewer:</strong> {reviewerNote}
                            </div>
                          )}
                          {canReviewRemarks && activeEvalForSummary && (() => {
                            const rowPendingAction = pendingReviews[q.refId];
                            const isRowBusy = Boolean(rowPendingAction);
                            return (
                              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                <button
                                  type="button"
                                  disabled={isRowBusy}
                                  onClick={() => void handleQuickApprove(q)}
                                  data-testid={`approve-remark-${q.refId}`}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer disabled:opacity-60 disabled:cursor-wait"
                                >
                                  {rowPendingAction === 'approve' && <Loader2 size={10} className="animate-spin" />}
                                  {rowPendingAction === 'approve' ? 'Saving...' : 'Approve'}
                                </button>
                                <button
                                  type="button"
                                  disabled={isRowBusy}
                                  onClick={() => openReviewModal(q, true)}
                                  data-testid={`reject-remark-${q.refId}`}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-rose-600 hover:bg-rose-700 text-white cursor-pointer disabled:opacity-60 disabled:cursor-wait"
                                >
                                  {rowPendingAction === 'reject' && <Loader2 size={10} className="animate-spin" />}
                                  {rowPendingAction === 'reject' ? 'Saving...' : 'Reject'}
                                </button>
                                <button
                                  type="button"
                                  disabled={isRowBusy}
                                  onClick={() => openReviewModal(q, false)}
                                  data-testid={`edit-score-${q.refId}`}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 cursor-pointer disabled:opacity-60 disabled:cursor-wait"
                                >
                                  {rowPendingAction === 'edit' && <Loader2 size={10} className="animate-spin" />}
                                  {rowPendingAction === 'edit' ? 'Saving...' : 'Review / Edit Score'}
                                </button>
                              </div>
                            );
                          })()}
                        </td>
                      </tr>
                    );
                  })
                : visiblePillars.map((pillar) => (
                    <tr key={pillar.pillarId} className="hover:bg-slate-50/80 dark:hover:bg-gray-800/40 transition-colors">
                      <td className="py-2 px-2">
                        <span className="font-mono font-bold text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                          {pillar.pillarId}
                        </span>
                      </td>
                      <td className="py-2 px-2 font-semibold text-slate-800 dark:text-gray-200 break-words">
                        {formatString(SUMMARY.pillarCriteriaName, { name: pillar.name, weight: pillar.weight })}
                      </td>
                      <td className="py-2 px-2 text-[10px] text-slate-500 dark:text-gray-400">{NOT_RECORDED}</td>
                      <td className="py-2 px-2 text-center text-slate-500 dark:text-gray-400 mono">{NOT_EVALUATED}</td>
                      <td className="py-2 px-2 text-right text-slate-500 dark:text-gray-400 mono">{NOT_EVALUATED}</td>
                      <td className="py-2 px-2 text-[11px] text-slate-600 dark:text-gray-300 italic break-words">
                        {pillar.remarks === null ? NOT_RECORDED : <>&quot;{pillar.remarks}&quot;</>}
                      </td>
                    </tr>
                  ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* AI Evidence Verification Panel (shown when an analysis run exists; legacy rows stay unchanged) */}
      {(() => {
        const activeRecord =
          evaluationRecord ??
          (summary.vendorId
            ? findEvaluation(effectiveEvaluations, summary.vendorId, summary.vendorName, summary.email)
            : null);
        const activeRun = activeRecord?.evidenceRun || activeRecord?.analysisRun;
        if (!activeRecord || !activeRun) return null;
        return (
          <EvaluationEvidencePanel
            evaluationId={activeRecord.id}
            run={activeRun}
            allowOverride={isManagementMode}
            allowDownload={isManagementMode}
          />
        );
      })()}

      {/* Review / Edit Score Modal (Admin & Category Manager only) */}
      {reviewModalItem && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Review ${reviewModalItem.question.refId}`}
          data-testid="criterion-review-modal"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs"
          onClick={(e) => {
            if (e.target === e.currentTarget && !modalSaving) setReviewModalItem(null);
          }}
        >
          <div className="bg-white dark:bg-gray-900 rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 dark:border-gray-800 space-y-4">
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100 dark:border-gray-800">
              <div>
                <h3 className="text-sm font-black text-slate-900 dark:text-white">
                  Review Remark &amp; Score — {reviewModalItem.question.refId}
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-gray-400">
                  {normalizeLegacyCriterionLabel(reviewModalItem.question.criteria)} (Max {reviewModalItem.maxWeight.toFixed(2)}%)
                </p>
              </div>
              <button
                type="button"
                aria-label="Close review modal"
                onClick={() => setReviewModalItem(null)}
                className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800 text-slate-400 cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>

            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800 text-xs space-y-1">
              <div className="text-[10px] font-bold uppercase text-slate-500">Vendor Remark</div>
              <div className="text-slate-800 dark:text-gray-200 italic">
                {toText(reviewModalItem.question.vendor_remarks ?? reviewModalItem.question.remarks) ?? NOT_RECORDED}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg border border-slate-200 dark:border-gray-800 text-xs">
              <div className="flex items-center gap-1.5 min-w-0 truncate">
                <Paperclip size={13} className="text-indigo-500 shrink-0" />
                <span className="truncate font-mono text-[11px]">
                  {reviewModalItem.question.attachmentName || 'No file attached'}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={!reviewModalItem.storageAvailable}
                  title={reviewModalItem.storageAvailable ? 'View attached file' : 'No stored file available to re-check'}
                  onClick={() => void handlePreviewModalDoc()}
                  className="btn btn-secondary btn-xs inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Eye size={11} /> View
                </button>
                <button
                  type="button"
                  disabled={!reviewModalItem.storageAvailable || recheckRunning}
                  title={reviewModalItem.storageAvailable ? 'Re-check stored document against rubric' : 'No stored file available to re-check'}
                  onClick={() => void handleRecheckModalDoc()}
                  className="btn btn-secondary btn-xs inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <RefreshCw size={11} className={recheckRunning ? 'animate-spin' : ''} />
                  {recheckRunning ? 'Checking...' : 'Re-check'}
                </button>
              </div>
            </div>
            {recheckMessage && (
              <div className="text-[11px] px-2.5 py-1.5 rounded bg-indigo-50 dark:bg-indigo-950/40 text-indigo-800 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                {recheckMessage}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
                <span className="text-[10px] font-bold uppercase text-slate-500 block">Read-only AI Score</span>
                <span className="font-mono font-bold text-slate-800 dark:text-gray-200">
                  {reviewModalItem.aiRawScore !== null ? `${reviewModalItem.aiRawScore} / ${reviewModalRawMax}` : 'Not verified'}
                </span>
              </div>
              <div className="space-y-1">
                <label htmlFor="review-score-input" className="text-[10px] font-bold uppercase text-slate-500 block">
                  New Score (0–{reviewModalRawMax})
                </label>
                <input
                  id="review-score-input"
                  data-testid="review-score-input"
                  type="number"
                  min={0}
                  max={reviewModalRawMax}
                  step={0.5}
                  value={reviewScoreInput}
                  onChange={(e) => setReviewScoreInput(e.target.value)}
                  className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs font-mono font-bold"
                />
                <div className="text-[10px] text-indigo-600 dark:text-indigo-400 font-mono">
                  Weighted preview:{' '}
                  {Number.isFinite(Number(reviewScoreInput)) && Number(reviewScoreInput) >= 0 && Number(reviewScoreInput) <= reviewModalRawMax
                    ? `${(Math.round((Number(reviewScoreInput) / reviewModalRawMax) * reviewModalItem.maxWeight * 100) / 100).toFixed(2)}%`
                    : '—'}
                </div>
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="reviewer-note-input" className="text-[10px] font-bold uppercase text-slate-500 block">
                Reviewer Note (required when rejecting)
              </label>
              <textarea
                id="reviewer-note-input"
                data-testid="reviewer-note-input"
                rows={3}
                value={reviewNoteInput}
                onChange={(e) => setReviewNoteInput(e.target.value)}
                placeholder="Explain your approval, score update, or rejection reason..."
                className="w-full px-2.5 py-2 rounded-lg border border-slate-300 dark:border-gray-700 bg-white dark:bg-gray-800 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            {reviewModalError && (
              <div className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                {reviewModalError}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-gray-800">
              <button
                type="button"
                disabled={modalSaving}
                onClick={() => setReviewModalItem(null)}
                className="btn btn-secondary btn-sm cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={modalSaving}
                onClick={() => void handleSubmitReviewModal('REJECT')}
                data-testid="modal-reject-remark-btn"
                className="btn btn-sm bg-rose-600 hover:bg-rose-700 text-white font-bold cursor-pointer disabled:opacity-60"
              >
                Reject Remark
              </button>
              <button
                type="button"
                disabled={modalSaving}
                onClick={() => void handleSubmitReviewModal('APPROVE')}
                data-testid="modal-approve-score-btn"
                className="btn btn-sm bg-emerald-600 hover:bg-emerald-700 text-white font-bold cursor-pointer disabled:opacity-60"
              >
                {modalSaving ? 'Saving...' : 'Approve & Save Score'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mandatory Compliance Documents Table (Admin & Category Manager only) */}
      {isManagementMode && (
        <div className="glass-panel p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900 shadow-sm space-y-2 min-w-0 max-w-full overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-800 dark:text-gray-200 flex items-center gap-2">
              <Paperclip size={15} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
              <span>{formatString(SUMMARY.documentsHeading, { count: documents.length })}</span>
            </h3>
            {documents.length === 0 ? (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-500/40 whitespace-nowrap">
                {SUMMARY.documentsEmptyTitle}
              </span>
            ) : (
              <span className="badge badge-emerald whitespace-nowrap">
                {formatString(SUMMARY.documentsBadgeVerified, { verified: verifiedDocumentCount, total: documents.length })}
              </span>
            )}
          </div>

          {documents.length === 0 ? (
            <div className="py-6 px-4 rounded-lg border border-dashed border-amber-200 dark:border-amber-800/60 bg-amber-50/50 dark:bg-amber-950/20 text-center">
              <Clock size={28} className="mx-auto mb-2 text-amber-600 dark:text-amber-400 opacity-80" />
              <h4 className="text-xs font-bold text-slate-800 dark:text-gray-200 mb-1">
                {SUMMARY.documentsEmptyTitle}
              </h4>
              <p className="text-[11px] text-slate-600 dark:text-gray-400 max-w-md mx-auto">
                {SUMMARY.documentsEmptyBody}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto w-full max-w-full">
              <table className="w-full text-left text-xs min-w-[450px]">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-gray-800 text-slate-400 dark:text-gray-500 uppercase tracking-wider text-[10px]">
                    <th className="py-2 px-2">{SUMMARY.docColTitle}</th>
                    <th className="py-2 px-2">{SUMMARY.docColType}</th>
                    <th className="py-2 px-2">{SUMMARY.docColUploaded}</th>
                    <th className="py-2 px-2">{SUMMARY.docColStatus}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                  {visibleDocuments.map((doc) => (
                    <tr key={doc.id} className="hover:bg-slate-50 dark:hover:bg-gray-800/40">
                      <td className="py-2 px-2 font-semibold text-slate-800 dark:text-gray-200 flex items-center gap-2">
                        <FileText size={14} className="text-indigo-500 shrink-0" />
                        <span>{toText(doc.name) ?? NOT_RECORDED}</span>
                      </td>
                      <td className="py-2 px-2 text-slate-600 dark:text-gray-400">{toText(doc.type) ?? NOT_RECORDED}</td>
                      <td className="py-2 px-2 text-slate-400 dark:text-gray-500 mono">{toText(doc.uploadDate) ?? NOT_RECORDED}</td>
                      <td className="py-2 px-2">
                        {doc.status === 'Verified' ? (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-500/30">
                            {SUMMARY.docStatusVerified}
                          </span>
                        ) : doc.status === 'Rejected' ? (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-400 border border-rose-200 dark:border-rose-500/30">
                            {SUMMARY.docStatusRejected}
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400 border border-amber-200 dark:border-amber-500/30">
                            {toText(doc.status) ?? NOT_RECORDED}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {documents.length > VENDOR_EVALUATION_DOCUMENT_LIST_LIMIT && (
                <div className="text-center py-2 text-xs text-indigo-600 font-bold">
                  {formatString(SUMMARY.docMoreCount, { count: documents.length - VENDOR_EVALUATION_DOCUMENT_LIST_LIMIT })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      <EvaluationDocumentPreviewModal
        isOpen={buyerDocPreview.isOpen}
        onClose={closeBuyerDocPreview}
        filename={buyerDocPreview.filename}
        contentType={buyerDocPreview.contentType}
        blobUrl={buyerDocPreview.blobUrl}
        loading={buyerDocPreview.loading}
        error={buyerDocPreview.error}
      />
    </div>
  );
}
