'use client';

import React, { useState, useRef } from 'react';
import * as XLSX from 'xlsx';
import { useApp, getLastHistoricalDataError } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { startVisibleInterval } from '@/lib/visibleInterval';
import { deleteVendorUploadHistoryBatch, saveVendorUploadHistoryBatch } from '@/lib/vendorUploadHistoryClient';
import {
  formatCurrency,
  normalizePoDate,
  PO_DUMP_TEMPLATE_HEADERS,
  resolveVendorLocationFields,
  PERIOD_BY_VENDOR_INGESTION_HORIZON,
  VENDOR_INGESTION_HORIZON_BY_PERIOD,
  VENDOR_MAPPING_PAGE_SIZE,
  collectExistingBuyerVendorCodes,
  isPlaceholderVendorCategory,
  normalizeVendorCategoryList,
} from '@/lib/constants';
import { autoCategorizeItem, resolveMinorCategory } from '@/lib/categoryTaxonomy';
import { isBuyerUploaded } from '@/app/buyer/vendor-evaluation-summary';
import type {
  ExistingPoDedupeCandidate,
  HistoricalPurchaseVendorRecord,
  IngestionJobState,
  IngestionSummary,
  PoDuplicatePartitionCandidate,
  PurchaseOrderLineItemRecord,
  SkippedDuplicatePoRecord,
  SkippedDuplicateVendorRecord,
  VendorCategoryMapping,
  VendorDedupeSummary,
  VendorDuplicatePartitionCandidate,
  VendorIngestionSession,
  VendorMasterUploadRecord,
} from '@/lib/types';
import {
  extractSkippedDuplicatesFromJob,
  extractSkippedDuplicatePosFromJob,
  partitionDuplicatePoRows,
  partitionDuplicateVendorMasterRows,
  downloadSkippedDuplicatePosCsv,
  downloadSkippedDuplicatesCsv,
  reconcileVendorJobProgress,
} from '@/lib/vendorUploadClient';

export type { IngestionJobState };
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { logger } from '@/lib/logger';
import { findMissingPoDumpFields, findMissingPoDumpHeaders, validateGstin } from '@/lib/validationSchemas';
import {
  UploadCloud,
  FileSpreadsheet,
  CheckCircle2,
  Sparkles,
  ArrowRight,
  ShieldCheck,
  Building2,
  Mail,
  Phone,
  MapPin,
  FileText,
  Star,
  Clock,
  Download,
  AlertCircle,
  AlertTriangle,
  Tag,
  Zap,
  X,
  Layers,
  ChevronRight,
  Plus,
  Trash2,
  SlidersHorizontal,
  Check,
  Database,
  Pencil,
  RefreshCw,
  RotateCcw,
  ChevronDown,
} from 'lucide-react';

function buildStartJobStateFromResponse(params: {
  jobType: 'VENDOR_MASTER' | 'PO_DUMP';
  fileName: string;
  rawTotal: number;
  uniqueCount: number;
  skippedDuplicates: number;
  ok: boolean;
  payload: { data?: { job?: Partial<IngestionJobState> }; error?: string; message?: string };
}): { jobState: IngestionJobState; failureMessage: string | null } {
  const { jobType, fileName, rawTotal, uniqueCount, skippedDuplicates, ok, payload } = params;
  const fallbackId = `${jobType === 'PO_DUMP' ? 'job-po' : 'job'}-${Date.now()}`;
  if (!ok) {
    const failureMessage =
      payload?.error ||
      payload?.message ||
      UI_STRINGS.vendorPoIngestion.vendorMaster.jobFailureFallbackReason;
    return {
      jobState: {
        id: `${fallbackId}-failed`,
        jobType,
        fileName,
        status: 'FAILED',
        uploadedRecords: rawTotal,
        totalRecords: uniqueCount,
        processedRecords: 0,
        importedRecords: 0,
        skippedRecords: skippedDuplicates,
        failedRecords: uniqueCount,
        errorMessage: failureMessage,
      },
      failureMessage,
    };
  }

  const j = payload?.data?.job;
  const totalRecords = j?.totalRecords ?? uniqueCount;
  const processedRecords = j?.processedRecords ?? uniqueCount;
  const importedRecords = j?.importedRecords ?? uniqueCount;
  const skippedRecords = (j?.skippedRecords || 0) + skippedDuplicates;
  const failedRecords = j?.failedRecords || 0;
  const serverStatus = j?.status || 'COMPLETED';
  const status: IngestionJobState['status'] =
    serverStatus === 'FAILED' ||
      (failedRecords > 0 && importedRecords === 0) ||
      (totalRecords > 0 && processedRecords === 0 && serverStatus === 'COMPLETED')
      ? 'FAILED'
      : failedRecords > 0
        ? 'PARTIAL_FAILURE'
        : serverStatus;

  return {
    jobState: {
      id: j?.id || fallbackId,
      jobType,
      fileName,
      status,
      uploadedRecords: rawTotal,
      totalRecords,
      processedRecords,
      importedRecords,
      skippedRecords,
      failedRecords,
      errorMessage: j?.errorMessage || null,
      errorDetails: j?.errorDetails || [],
    },
    failureMessage: null,
  };
}

export function IngestionProgressCard({
  job,
  title,
  unit = 'records',
}: {
  job: IngestionJobState;
  title: string;
  unit?: string;
}) {
  const total = job.totalRecords || 0;
  const processed = job.processedRecords || 0;
  const imported = job.importedRecords || 0;
  const skipped = job.skippedRecords || 0;
  const failed = job.failedRecords || 0;
  const vmStrings = UI_STRINGS.vendorPoIngestion.vendorMaster;

  const isVendorMaster = job.jobType === 'VENDOR_MASTER';
  const isPoDump = job.jobType === 'PO_DUMP';
  const isUploadJob = isVendorMaster || isPoDump;
  const isAiCategory = job.jobType === 'AI_CATEGORY';
  const uploadedTotal =
    typeof job.uploadedRecords === 'number' && job.uploadedRecords > 0
      ? job.uploadedRecords
      : isUploadJob && skipped > 0
        ? total + skipped
        : total || processed;

  const isAllDuplicates =
    isUploadJob &&
    total === 0 &&
    imported === 0 &&
    skipped > 0 &&
    failed === 0 &&
    job.status === 'COMPLETED';
  const isZeroProcessedFailure =
    total > 0 && processed === 0 && (job.status === 'COMPLETED' || job.status === 'FAILED');
  const isTotalFailure =
    job.status === 'FAILED' ||
    isZeroProcessedFailure ||
    (failed > 0 && imported === 0 && skipped === 0);
  const isPartialFailure =
    !isTotalFailure &&
    job.status !== 'PROCESSING' &&
    job.status !== 'PENDING' &&
    (job.status === 'PARTIAL_FAILURE' || failed > 0);
  const isPureCompleted =
    !isTotalFailure && !isPartialFailure && !isAllDuplicates && job.status === 'COMPLETED';

  const percentage =
    isTotalFailure && processed === 0
      ? 0
      : total > 0
        ? Math.min(100, Math.round((processed / total) * 100))
        : isAllDuplicates || isPureCompleted || processed > 0
          ? 100
          : 0;

  const firstFailureDetail = Array.isArray(job.errorDetails)
    ? job.errorDetails.find((entry) => entry && entry.status !== 'duplicate_skipped' && entry.reason)
    : undefined;
  const displayErrorMessage =
    job.errorMessage ||
    (isTotalFailure || isPartialFailure
      ? firstFailureDetail?.reason || vmStrings.jobFailureFallbackReason
      : null);

  const formatNumber = (n: number) => n.toLocaleString('en-IN');

  return (
    <div className="p-4 sm:p-5 rounded-2xl bg-gradient-to-br from-slate-900 via-indigo-950 to-slate-900 border-2 border-indigo-500/40 text-white shadow-xl space-y-4 animate-fade-in">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2.5">
          <div className="w-10 h-10 rounded-xl bg-indigo-600/30 border border-indigo-400/40 flex items-center justify-center text-indigo-400 shrink-0 shadow-md shadow-indigo-600/20">
            <Database size={20} />
          </div>
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <h4 className="text-sm font-black tracking-wide text-white">
                {title} Ingestion
              </h4>
              {job.status === 'PROCESSING' && !isTotalFailure && (
                <span className="inline-flex items-center gap-1.5 text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-400/30 animate-pulse">
                  <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-ping" />
                  Processing...
                </span>
              )}
              {isPureCompleted && (
                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-400/30 shadow-xs">
                  <CheckCircle2 size={11} className="text-emerald-400" />
                  Completed
                </span>
              )}
              {(isPartialFailure || isAllDuplicates) && (
                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-400/30">
                  <AlertCircle size={11} className="text-amber-400" />
                  {isPartialFailure ? 'Completed with Errors' : 'All Duplicates'}
                </span>
              )}
              {isTotalFailure && (
                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-400/30">
                  <AlertCircle size={11} className="text-rose-400" />
                  Failed
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-400 font-mono mt-0.5">
              File: <span className="text-indigo-300 font-semibold">{job.fileName}</span>
            </p>
          </div>
        </div>

        <div className="text-right">
          <span className="text-2xl sm:text-3xl font-black font-mono tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-indigo-300 via-purple-200 to-emerald-300">
            {percentage}%
          </span>
          <span className="block text-[10px] text-slate-400 font-medium">
            {formatNumber(processed)} / {formatNumber(total || processed)} {unit} processed ({percentage}%)
          </span>
        </div>
      </div>

      {/* Real-time Progress Bar */}
      <div className="space-y-1.5">
        <div className="w-full h-3.5 bg-slate-800/80 rounded-full overflow-hidden border border-slate-700/60 p-0.5 shadow-inner">
          <div
            className={`h-full rounded-full transition-all duration-300 shadow-sm ${isTotalFailure
              ? 'bg-rose-500'
              : isPartialFailure || isAllDuplicates
                ? 'bg-amber-500'
                : isPureCompleted
                  ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                  : 'bg-gradient-to-r from-indigo-500 via-purple-500 to-emerald-400'
              }`}
            style={{ width: `${Math.max(2, Math.min(100, percentage))}%` }}
          />
        </div>
      </div>

      {/* Metrics Breakdown Grid */}
      <div className={`grid grid-cols-2 ${isUploadJob && skipped > 0 ? 'sm:grid-cols-6' : 'sm:grid-cols-5'} gap-2 text-center text-xs`}>
        {isUploadJob && skipped > 0 && (
          <div className="p-2.5 rounded-xl bg-slate-800/70 border border-slate-700/60">
            <span className="text-[10px] uppercase font-bold text-slate-400 block">{vmStrings.jobUploadedStat}</span>
            <span className="font-mono font-black text-slate-100 text-sm">{formatNumber(uploadedTotal)}</span>
          </div>
        )}
        <div className="p-2.5 rounded-xl bg-slate-800/70 border border-slate-700/60">
          <span className="text-[10px] uppercase font-bold text-slate-400 block">
            {isUploadJob ? 'Stored Total' : 'Total'}
          </span>
          <span className="font-mono font-black text-slate-100 text-sm">{formatNumber(total || processed)}</span>
        </div>
        <div className="p-2.5 rounded-xl bg-indigo-950/60 border border-indigo-800/60">
          <span className="text-[10px] uppercase font-bold text-indigo-300 block">Processed</span>
          <span className="font-mono font-black text-indigo-100 text-sm">{formatNumber(processed)}</span>
        </div>
        <div className="p-2.5 rounded-xl bg-emerald-950/60 border border-emerald-800/60">
          <span className="text-[10px] uppercase font-bold text-emerald-300 block">
            {isAiCategory ? 'PO Mapped' : 'Imported'}
          </span>
          <span className="font-mono font-black text-emerald-200 text-sm">{formatNumber(imported)}</span>
        </div>
        <div className="p-2.5 rounded-xl bg-amber-950/60 border border-amber-800/60">
          <span className="text-[10px] uppercase font-bold text-amber-300 block">
            {isUploadJob ? vmStrings.jobDuplicatesRemovedStat : isAiCategory ? 'Self-Map' : 'Skipped'}
          </span>
          <span className="font-mono font-black text-amber-200 text-sm">{formatNumber(skipped)}</span>
        </div>
        <div className="p-2.5 rounded-xl bg-rose-950/60 border border-rose-800/60 col-span-2 sm:col-span-1">
          <span className="text-[10px] uppercase font-bold text-rose-300 block">Failed</span>
          <span className="font-mono font-black text-rose-200 text-sm">{formatNumber(failed)}</span>
        </div>
      </div>

      {displayErrorMessage && (
        <div
          data-testid="ingestion-job-error-banner"
          className={`p-2.5 rounded-xl border text-xs flex items-center gap-2 ${isTotalFailure
            ? 'bg-rose-950/70 border-rose-800/70 text-rose-200'
            : 'bg-amber-950/70 border-amber-700/70 text-amber-200'
            }`}
        >
          <AlertCircle size={14} className={`shrink-0 ${isTotalFailure ? 'text-rose-400' : 'text-amber-400'}`} />
          <span>{displayErrorMessage}</span>
        </div>
      )}

      <div className="flex items-center justify-between text-[11px] text-slate-400 pt-1 border-t border-slate-800/60 flex-wrap gap-1">
        <span>
          Status:{' '}
          <strong className={isTotalFailure ? 'text-rose-300' : isPartialFailure || isAllDuplicates ? 'text-amber-300' : 'text-slate-200'}>
            {isTotalFailure
              ? vmStrings.jobStatusFailed
              : isPartialFailure
                ? vmStrings.jobStatusPartialFailure
                : isAllDuplicates
                  ? vmStrings.jobStatusAllDuplicates
                  : job.status === 'PROCESSING'
                    ? vmStrings.jobStatusProcessing
                    : job.status === 'COMPLETED'
                      ? vmStrings.jobStatusCompleted
                      : vmStrings.jobStatusPending}
          </strong>
        </span>
      </div>
    </div>
  );
}

// Parse vendor mobile number: accepts with or without +91 country code,
// validates exactly 10 digits after country code, and stores country code without duplication.
export interface ParsedVendorMobile {
  isValid: boolean;
  nationalNumber: string;
  storedNumber: string;
}

export const parseVendorMobile = (phone: string | undefined | null): ParsedVendorMobile => {
  if (!phone || typeof phone !== 'string') {
    return { isValid: true, nationalNumber: '', storedNumber: '' };
  }
  const trimmed = phone.trim();
  if (trimmed === '') {
    return { isValid: true, nationalNumber: '', storedNumber: '' };
  }

  // Reject alphanumeric characters
  if (/[a-zA-Z]/.test(trimmed)) {
    return { isValid: false, nationalNumber: '', storedNumber: trimmed };
  }

  // Reject invalid symbols (only digits, +, -, spaces, parentheses allowed)
  if (!/^[\d\s+\-()]+$/.test(trimmed)) {
    return { isValid: false, nationalNumber: '', storedNumber: trimmed };
  }

  // Strip duplicate or multiple leading country code indicators (+91, + 91, (+91), leading +, etc.)
  let remainder = trimmed;
  while (/^\s*(?:\+\s*91|\(\s*\+?91\s*\)|\+\s*)/.test(remainder)) {
    remainder = remainder.replace(/^\s*(?:\+\s*91|\(\s*\+?91\s*\)|\+\s*)/, '').trim();
  }

  // Extract all digits from remainder
  let digits = remainder.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  // Must be numeric value with exactly 10 digits after country code
  if (digits.length === 10 && /^\d{10}$/.test(digits)) {
    return {
      isValid: true,
      nationalNumber: digits,
      storedNumber: `+91 ${digits}`,
    };
  }

  return { isValid: false, nationalNumber: '', storedNumber: trimmed };
};

/**
 * Every supplier mapping the server holds for a session, read in pages of VENDOR_MAPPING_PAGE_SIZE.
 * Throws when a page cannot be read, so the caller can tell the buyer the results are unavailable.
 */
async function fetchVendorMappingPages(sessionId: string, headers: Record<string, string>): Promise<VendorCategoryMapping[]> {
  const mappings: VendorCategoryMapping[] = [];
  let total = Number.POSITIVE_INFINITY;
  while (mappings.length < total) {
    const res = await fetch(
      `/api/vendor-ingestion/${sessionId}/vendors?limit=${VENDOR_MAPPING_PAGE_SIZE}&offset=${mappings.length}`,
      { headers }
    );
    if (!res.ok) throw new Error(`Supplier categories could not be loaded (HTTP ${res.status}).`);
    const json = await res.json();
    const page: VendorCategoryMapping[] = Array.isArray(json?.data?.vendors) ? json.data.vendors : [];
    total = Number(json?.data?.total) || 0;
    if (page.length === 0) break;
    mappings.push(...page);
  }
  return mappings;
}

export default function InitialSetupModal() {
  const {
    initialSetupModalOpen,
    setInitialSetupModalOpen,
    historicalPurchaseDataPeriod,
    setHistoricalPurchaseDataPeriod,
    processHistoricalPurchaseData,
    lastIngestionSummary,
    lastIngestionError,
    initialSetupCompleted,
    setInitialSetupCompleted,
    currentUserSession,
    activeBuyerAccount,
    buyerVendors,
    isLoadingDB,
    isLoadingVendors,
    showToast,
  } = useApp();

  const [completionSummary, setCompletionSummary] = useState<IngestionSummary | null>(null);
  const [isRetryingFailedEmails, setIsRetryingFailedEmails] = useState(false);

  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);

  React.useEffect(() => {
    if (lastIngestionSummary) {
      setCompletionSummary(lastIngestionSummary);
    }
  }, [lastIngestionSummary]);
  const [selectedPeriod, setSelectedPeriod] = useState<'1_year' | '2_years' | '3_years'>(historicalPurchaseDataPeriod || '2_years');

  // Active Session & Ingestion Job States
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [vendorJob, setVendorJob] = useState<IngestionJobState | null>(null);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [vendorUploadError, setVendorUploadError] = useState<string | null>(null);
  const [, setPoUploadError] = useState<string | null>(null);
  const [poJob, setPoJob] = useState<IngestionJobState | null>(null);

  // Separate Upload States & File Handlers
  const [storedVendors, setStoredVendors] = useState<VendorMasterUploadRecord[]>([]);
  const [skippedDuplicateVendors, setSkippedDuplicateVendors] = useState<SkippedDuplicateVendorRecord[]>([]);
  const [vendorMasterUploaded, setVendorMasterUploaded] = useState(false);
  const [vendorFileName, setVendorFileName] = useState<string>('');
  const [isDraggingVendor, setIsDraggingVendor] = useState<boolean>(false);
  const [isParsingVendor, setIsParsingVendor] = useState<boolean>(false);
  const [isEditingVendorTable, setIsEditingVendorTable] = useState<boolean>(false);
  const [vendorDataNeedsRecheck, setVendorDataNeedsRecheck] = useState<boolean>(false);
  const [isRecheckingVendorData, setIsRecheckingVendorData] = useState<boolean>(false);
  const vendorDedupeSummaryRef = useRef<VendorDedupeSummary | null>(null);
  const currentUploadBatchIdRef = useRef<string | null>(null);

  const [poLineItems, setPoLineItems] = useState<PurchaseOrderLineItemRecord[]>([]);
  const [existingOrgPoRecords, setExistingOrgPoRecords] = useState<ExistingPoDedupeCandidate[]>([]);
  const [skippedDuplicatePoRows, setSkippedDuplicatePoRows] = useState<SkippedDuplicatePoRecord[]>([]);
  const [poDataUploaded, setPoDataUploaded] = useState(false);
  const [poFileName, setPoFileName] = useState<string>(`PO_Purchase_Dump_${selectedPeriod}.xlsx`);
  const [isDraggingPo, setIsDraggingPo] = useState<boolean>(false);
  const [isParsingPo, setIsParsingPo] = useState<boolean>(false);
  const poDedupeSummaryRef = useRef<VendorDedupeSummary | null>(null);

  const [vendorPreviewLimit, setVendorPreviewLimit] = useState<number>(50);
  const [poPreviewLimit, setPoPreviewLimit] = useState<number>(50);

  const vendorFileInputRef = useRef<HTMLInputElement>(null);
  const poFileInputRef = useRef<HTMLInputElement>(null);

  const [isProcessingPOJoin, setIsProcessingPOJoin] = useState(false);
  const [isConfirmingIngestion, setIsConfirmingIngestion] = useState(false);
  const [apiJoinedVendors, setApiJoinedVendors] = useState<HistoricalPurchaseVendorRecord[] | null>(null);

  // Background AI category job for this session. The server reads the stored PO rows and extracts a
  // category per supplier, so the wizard polls its progress the same way it polls the upload jobs.
  const [aiJob, setAiJob] = useState<IngestionJobState | null>(null);
  const isAiRunning = aiJob?.status === 'PENDING' || aiJob?.status === 'PROCESSING';
  // Historical PO dump is mandatory in Buyer vendor upload before proceeding to Step 4.
  const hasPoDump = poDataUploaded || poLineItems.length > 0;
  const poSkippedDisplayCount = Math.max(poJob?.skippedRecords || 0, skippedDuplicatePoRows.length);
  const isPoAllDuplicatesCard = poLineItems.length === 0 && poSkippedDisplayCount > 0;
  const poDisplayFileName = poFileName || poJob?.fileName || 'PO_Purchase_Dump.xlsx';

  // Validate vendor mobile number: accepts with or without +91, exactly 10 numeric digits after country code
  const isValidVendorMobile = (phone: string | undefined | null): boolean => {
    if (!phone || typeof phone !== 'string') return true;
    const trimmed = phone.trim();
    if (trimmed === '') return true;

    return parseVendorMobile(trimmed).isValid;
  };

  // Validate a vendor row for required fields
  const getVendorRowErrors = (v: VendorMasterUploadRecord): string[] => {
    const errs: string[] = [];
    if (!v.companyName || v.companyName.trim() === '') {
      errs.push('Company Name is required');
    }
    if (v.email && v.email.trim() !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email.trim())) {
      errs.push('Invalid email format');
    }
    if (v.phone && v.phone.trim() !== '' && !isValidVendorMobile(v.phone)) {
      errs.push('Mobile number must be a 10-digit numeric value');
    }
    if (v.gstNumber && v.gstNumber.trim() !== '') {
      const gstinVal = validateGstin(v.gstNumber.trim().toUpperCase());
      if (!gstinVal.isValid) {
        errs.push(gstinVal.error || 'Invalid GSTIN');
      }
    }
    return errs;
  };

  const invalidVendors = storedVendors.filter((v) => getVendorRowErrors(v).length > 0);
  const vendorJobStatusUpper = String(vendorJob?.status || '').toUpperCase();
  const hasAllVendorDuplicates =
    vendorJobStatusUpper === 'COMPLETED' &&
    Number(vendorJob?.importedRecords || 0) === 0 &&
    Number(vendorJob?.skippedRecords || 0) > 0;
  const hasVendorJobFailed =
    vendorJobStatusUpper === 'FAILED' ||
    (Number(vendorJob?.failedRecords || 0) > 0 && Number(vendorJob?.importedRecords || 0) === 0);
  const canProceedToPoDump =
    storedVendors.length > 0 &&
    invalidVendors.length === 0 &&
    !vendorUploadError &&
    !hasVendorJobFailed &&
    !hasAllVendorDuplicates &&
    !vendorDataNeedsRecheck &&
    !isRecheckingVendorData;

  /** PO lines that name this supplier by company name or vendor code. Shown for context only, never used for categories. */
  const matchPoLinesForVendor = (v: VendorMasterUploadRecord): PurchaseOrderLineItemRecord[] =>
    poLineItems.filter(
      (po) =>
        po.vendorIdentifier.toLowerCase().includes(v.companyName.toLowerCase()) ||
        v.companyName.toLowerCase().includes(po.vendorIdentifier.toLowerCase()) ||
        (v.vendorCode && po.vendorIdentifier.toLowerCase().includes(v.vendorCode.toLowerCase()))
    );

  /**
   * Step 4 vendor records built from the server's AI results. Categories are the supplier's final category
   * from the AI job. Contact details come from the local Vendor Master, matched by vendor code or email.
   */
  const recordsFromMappings = (mappings: VendorCategoryMapping[]): HistoricalPurchaseVendorRecord[] =>
    mappings.map((mapping) => {
      const local = storedVendors.find(
        (v) =>
          (mapping.vendorCode !== '' && v.vendorCode === mapping.vendorCode) ||
          (mapping.email !== '' && (v.email || '').toLowerCase() === mapping.email.toLowerCase())
      );
      const locFields = resolveVendorLocationFields({
        address: local?.address,
        city: local?.city,
        state: local?.state,
        pincode: local?.pincode,
      });
      const localPoLines = local ? matchPoLinesForVendor(local) : [];
      let derivedMajor = mapping.finalMajorCategory || mapping.buyerMajorCategory || mapping.aiSuggestion?.majorCategory || '';
      let finalMinors = normalizeVendorCategoryList(mapping.finalMinorCategories || mapping.buyerMinorCategories || mapping.aiSuggestion?.minorCategories || []);

      if (!derivedMajor && localPoLines.length > 0) {
        for (const p of localPoLines) {
          const auto = autoCategorizeItem(p.itemName, p.specs);
          if (auto?.majorCategory) {
            derivedMajor = auto.majorCategory;
            if (auto.minorCategory && !finalMinors.includes(auto.minorCategory)) {
              finalMinors.push(auto.minorCategory);
            }
            break;
          }
        }
      }

      const isMappedVendor = mapping.hasPoHistory && derivedMajor !== '';
      if (isMappedVendor && finalMinors.length === 0 && localPoLines.length > 0) {
        finalMinors = Array.from(
          new Set(
            localPoLines
              .map((p) => resolveMinorCategory(p.itemName, p.specs, derivedMajor))
              .filter((m) => Boolean(m) && !isPlaceholderVendorCategory(m))
          )
        );
      }
      return {
        id: mapping.vendorRecordId,
        vendorCode: mapping.vendorCode || undefined,
        companyName: mapping.companyName,
        email: mapping.email,
        contactPerson: local?.contactPerson,
        phone: local?.phone ?? '',
        address: locFields.location,
        ...(locFields.city ? { city: locFields.city } : {}),
        ...(locFields.state ? { state: locFields.state } : {}),
        ...(locFields.pincode ? { pincode: locFields.pincode } : {}),
        gstNumber: local?.gstNumber ?? '',
        vendorRatingScore: local?.vendorRatingScore,
        hasPoHistory: mapping.hasPoHistory,
        categoriesMappedByBuyer: isMappedVendor,
        itemsSupplied: localPoLines.map((p) => p.itemName),
        pastPoSpend: mapping.hasPoHistory
          ? `${formatCurrency(mapping.totalSpend)} (${mapping.poCount} POs)`
          : 'No PO History in Dump',
        poCount: mapping.poCount,
        firstSetMajorCategory: isMappedVendor ? derivedMajor : '',
        secondSetMinorCategories: finalMinors,
        secondSetSecondaryMajors: [],
      };
    });

  /** Refuse PO changes while the AI job reads the stored rows. Shows the PO banner and returns true when blocked. */
  const blockIfAiRunning = (): boolean => {
    if (!isAiRunning) return false;
    setPoUploadError(UI_STRINGS.vendorPoIngestion.aiCategory.blockedWhileRunning);
    return true;
  };

  const navigateToStep = (targetStep: 1 | 2 | 3 | 4): boolean => {
    // Backward navigation to Step 1 or 2 is always allowed
    if (targetStep <= 2) {
      setStep(targetStep);
      return true;
    }

    // Moving forward to Step 3 or 4 requires at least 1 vendor in Vendor Master
    if (storedVendors.length === 0) {
      const msg = 'Vendor Master is required. Please upload your Vendor Master spreadsheet or add vendor records before proceeding.';
      setVendorUploadError(msg);
      showToast('Vendor Master Required', msg, 'warning');
      setStep(2);
      return false;
    }

    // Moving forward to Step 3 or 4 requires all Vendor Master rows to pass required-field validation
    if (invalidVendors.length > 0 || vendorDataNeedsRecheck || hasVendorJobFailed || hasAllVendorDuplicates || vendorUploadError) {
      const msg = invalidVendors.length > 0
        ? `Cannot proceed: ${invalidVendors.length} vendor record(s) contain missing or invalid required fields (Company Name, Email, or Mobile). Please click 'Edit Data' to fix them before continuing.`
        : 'Please click "Recheck Data" to validate your updated Vendor Master records before proceeding to PO Dump.';
      showToast('Validation Error in Vendor Master', msg, 'warning');
      setStep(2);
      return false;
    }

    // If ingestion was completed in the current session, allow viewing the Step 4 (dispatch) summary
    if (targetStep === 4 && (completionSummary || (lastIngestionSummary && hasPoDump))) {
      setStep(4);
      return true;
    }

    // PO dump data is mandatory in Buyer vendor upload before proceeding to Step 4.
    if (targetStep === 4 && !hasPoDump) {
      const msg = UI_STRINGS.vendorPoIngestion.poDump.requiredError;
      setPoUploadError(msg);
      showToast(UI_STRINGS.vendorPoIngestion.poDump.requiredTitle, msg, 'warning');
      setStep(3);
      return false;
    }

    // Once the PO dump is stored, its suppliers' categories come from the AI job, so review waits for that job.
    if (targetStep === 4 && apiJoinedVendors === null) {
      setPoUploadError(UI_STRINGS.vendorPoIngestion.aiCategory.runFirst);
      setStep(3);
      return false;
    }

    setVendorUploadError(null);
    setPoUploadError(null);
    setStep(targetStep);
    return true;
  };

  const authFetchHeaders = (): Record<string, string> => {
    const token = authClient.getToken();
    return {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  };

  // Live job progress polling — setVendorJob/setPoJob were previously only
  // ever set once, from the upload response, at the instant the background
  // job had barely started (0 processed). "Progress is tracked live" was
  // never actually true: nothing re-fetched the job afterward, so the
  // progress card just froze at that first snapshot until the buyer
  // reloaded the page. Polls GET /:sessionId/jobs/:jobId every 2s while a
  // job is PENDING/PROCESSING and stops itself once it lands on a terminal
  // status (or the session/modal goes away).
  React.useEffect(() => {
    if (!sessionId) return;
    const pollableJobs: Array<['vendor' | 'po' | 'ai', IngestionJobState | null]> = [
      ['vendor', vendorJob],
      ['po', poJob],
      ['ai', aiJob],
    ];
    const active = pollableJobs.filter(
      ([, job]) => job && (job.status === 'PENDING' || job.status === 'PROCESSING')
    );
    if (active.length === 0) return;

    let cancelled = false;
    let inFlight = false;
    const pollActiveJobs = async () => {
      if (inFlight || cancelled) return;
      inFlight = true;
      try {
        for (const [which, job] of active) {
          if (!job || cancelled) continue;
          try {
            const res = await fetch(`/api/vendor-ingestion/${sessionId}/jobs/${job.id}`, {
              headers: {
                ...authFetchHeaders(),
                'Cache-Control': 'no-cache, no-store',
                Pragma: 'no-cache',
              },
              cache: 'no-store',
            });
            if (!res.ok || cancelled) continue;
            const json = await res.json();
            const freshJob: IngestionJobState | undefined = json?.data?.job;
            if (!freshJob || cancelled) continue;
            if (which === 'vendor') {
              setVendorJob(reconcileVendorJobProgress(freshJob, vendorDedupeSummaryRef.current));
              const serverSkippedList = extractSkippedDuplicatesFromJob(freshJob);
              if (serverSkippedList.length > 0) {
                setSkippedDuplicateVendors((prev) => (prev.length > 0 ? prev : serverSkippedList));
              }
            } else if (which === 'po') {
              const reconciledPo = reconcileVendorJobProgress(freshJob, poDedupeSummaryRef.current);
              setPoJob(reconciledPo);
              const serverSkippedPos = extractSkippedDuplicatePosFromJob(freshJob);
              if (serverSkippedPos.length > 0) {
                setSkippedDuplicatePoRows((prev) => (prev.length > 0 ? prev : serverSkippedPos));
              }
              if (
                reconciledPo.status === 'COMPLETED' &&
                reconciledPo.importedRecords === 0 &&
                reconciledPo.skippedRecords > 0 &&
                reconciledPo.failedRecords === 0
              ) {
                setPoLineItems([]);
                setPoDataUploaded(false);
                setPoUploadError(
                  formatString(UI_STRINGS.vendorPoIngestion.poDump.allDuplicatesError, {
                    count: reconciledPo.skippedRecords,
                    fileName: reconciledPo.fileName || poFileName,
                  })
                );
              }
            } else setAiJob((prev) => ({ ...freshJob, fileName: freshJob.fileName || prev?.fileName || '' }));
          } catch (err) {
            logger.log('WARN', 'Could not refresh ingestion job progress', { error: err, jobType: which }, 'VENDOR_INGESTION');
          }
        }
      } finally {
        inFlight = false;
      }
    };

    const stopPolling = startVisibleInterval(() => {
      void pollActiveJobs();
    }, 2000);

    return () => {
      cancelled = true;
      stopPolling();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, vendorJob?.id, vendorJob?.status, poJob?.id, poJob?.status, aiJob?.id, aiJob?.status]);

  // When the AI category job completes, read the supplier mappings it stored and open the review.
  React.useEffect(() => {
    if (!sessionId || aiJob?.status !== 'COMPLETED') return;
    let cancelled = false;
    const loadResults = async () => {
      try {
        const mappings = await fetchVendorMappingPages(sessionId, authFetchHeaders());
        if (cancelled) return;
        setApiJoinedVendors(recordsFromMappings(mappings));
        setStep(4);
        logger.log('INFO', 'AI category results loaded', { sessionId, suppliers: mappings.length }, 'VENDOR_INGESTION');
      } catch (err) {
        if (cancelled) return;
        logger.log('ERROR', 'Could not load AI category results', { error: err }, 'VENDOR_INGESTION');
        setPoUploadError(UI_STRINGS.vendorPoIngestion.aiCategory.resultsFailed);
        showToast('AI Category Results', UI_STRINGS.vendorPoIngestion.aiCategory.resultsFailed, 'warning');
      }
    };
    loadResults();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, aiJob]);

  const handleCloseModal = async () => {
    const hasUnconfirmedUpload = !poDataUploaded && Boolean(vendorFileName || currentUploadBatchIdRef.current || vendorMasterUploaded);
    const hasProcessingJob = vendorJob?.status === 'PROCESSING' || poJob?.status === 'PROCESSING';

    if (sessionId && (hasProcessingJob || hasUnconfirmedUpload)) {
      try {
        await fetch(`/api/vendor-ingestion/${sessionId}/jobs/cancel`, {
          method: 'POST',
          headers: {
            ...authFetchHeaders(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            discardVendorMaster: hasUnconfirmedUpload,
            discardIncomplete: hasUnconfirmedUpload,
          }),
        });
      } catch (e) {
        logger.log('WARN', 'Could not cancel background ingestion job when closing setup', { error: e }, 'VENDOR_INGESTION');
      }
    }

    if (hasUnconfirmedUpload) {
      const activeBatchId = currentUploadBatchIdRef.current;
      const activeFileName = vendorFileName;
      if (activeBatchId || activeFileName) {
        try {
          await deleteVendorUploadHistoryBatch(activeBatchId || '', activeFileName || undefined);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new Event('vendor_upload_history_updated'));
          }
        } catch (e) {
          logger.log('WARN', 'Could not delete unconfirmed vendor upload history batch', { error: e }, 'VENDOR_INGESTION');
        }
      }
      currentUploadBatchIdRef.current = null;
      setStoredVendors([]);
      setVendorMasterUploaded(false);
      setVendorFileName('');
      setVendorUploadError(null);
      setSkippedDuplicateVendors([]);
    }

    setVendorJob(null);
    setPoJob(null);
    setAiJob(null);
    if (typeof window !== 'undefined') {
      sessionStorage.removeItem('procucev_initial_setup_auto_open');
    }
    setInitialSetupModalOpen(false);
  };

  // Re-establish the session on open. A first visit has none, so one is created here: uploads and the AI
  // job are stored against it, and the server needs the chosen period as its time horizon.
  React.useEffect(() => {
    if (!initialSetupModalOpen) {
      setVendorJob(null);
      setPoJob(null);
      setAiJob(null);
      return;
    }

    // Always start Vendor Master and PO Dump upload sections clean on open without rendering old uploaded data
    setStoredVendors([]);
    setVendorMasterUploaded(false);
    setVendorFileName('');
    setVendorUploadError(null);
    setSkippedDuplicateVendors([]);
    setSkippedDuplicatePoRows([]);
    setPoLineItems([]);
    setPoDataUploaded(false);
    setPoFileName(`PO_Purchase_Dump_${selectedPeriod}.xlsx`);
    setPoUploadError(null);
    setApiJoinedVendors(null);
    setAiJob(null);
    setPoJob(null);
    poDedupeSummaryRef.current = null;
    currentUploadBatchIdRef.current = null;

    const initSession = async () => {
      try {
        const res = await fetch('/api/vendor-ingestion/session', { headers: authFetchHeaders() });
        if (!res.ok) return;
        const json = await res.json();
        if (Array.isArray(json?.data?.existingPoRecords)) {
          setExistingOrgPoRecords(json.data.existingPoRecords);
        }
        let sess: VendorIngestionSession | null = json?.data?.session ?? null;
        if (!sess?.id || sess.status === 'AI_COMPLETED' || sess.status === 'DISPATCHED') {
          const created = await fetch('/api/vendor-ingestion/session', {
            method: 'POST',
            headers: authFetchHeaders(),
            body: JSON.stringify({ horizonType: VENDOR_INGESTION_HORIZON_BY_PERIOD[selectedPeriod] }),
          });
          if (!created.ok) return;
          sess = (await created.json())?.data ?? null;
        }
        if (!sess?.id) return;
        setSessionId(sess.id);
        // The saved session's period wins, so the buyer sees the window the server actually uses.
        const savedPeriod = sess.horizonType ? PERIOD_BY_VENDOR_INGESTION_HORIZON[sess.horizonType] : undefined;
        if (savedPeriod) {
          setSelectedPeriod(savedPeriod);
          setHistoricalPurchaseDataPeriod(savedPeriod);
        }
        // Neither Vendor Master nor PO Dump hydrates old records, ensuring each setup session starts clean and fresh
      } catch (err) {
        logger.log('WARN', 'Could not initialize vendor ingestion session', { error: err }, 'VENDOR_INGESTION');
      }
    };

    initSession();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSetupModalOpen]);



  const isAutoOpenedFromLogin =
    typeof window !== 'undefined' && sessionStorage.getItem('procucev_initial_setup_auto_open') === '1';

  React.useEffect(() => {
    if (!initialSetupModalOpen || !isAutoOpenedFromLogin) return;
    if (isLoadingDB || isLoadingVendors) return;
    sessionStorage.removeItem('procucev_initial_setup_auto_open');
    const hasUploadedVendor =
      currentUserSession?.vendorMasterUploaded === true ||
      (buyerVendors || []).some((v) => isBuyerUploaded(v));
    if (hasUploadedVendor) {
      setInitialSetupModalOpen(false);
    }
  }, [
    initialSetupModalOpen,
    isAutoOpenedFromLogin,
    isLoadingDB,
    isLoadingVendors,
    currentUserSession,
    buyerVendors,
    setInitialSetupModalOpen,
  ]);

  if (!initialSetupModalOpen || (isAutoOpenedFromLogin && (isLoadingDB || isLoadingVendors))) return null;

  const ALLOWED_UPLOAD_EXTENSIONS = ['.xlsx', '.xls', '.csv', '.tsv', '.txt'];
  const isAllowedSpreadsheetFile = (file: File): boolean => {
    const name = file.name.toLowerCase();
    return ALLOWED_UPLOAD_EXTENSIONS.some((ext) => name.endsWith(ext));
  };

  // Real File Upload & SheetJS/CSV Parsing for File 1: Vendor Master
  const handleVendorFileUpload = (file: File) => {
    if (!file) return;
    if (!isAllowedSpreadsheetFile(file)) {
      showToast('Unsupported File Type', `"${file.name}" is not a supported spreadsheet file. Accepted: ${ALLOWED_UPLOAD_EXTENSIONS.join(', ')}.`, 'warning');
      return;
    }

    setVendorFileName(file.name);
    setSkippedDuplicateVendors([]);
    vendorDedupeSummaryRef.current = null;
    setIsParsingVendor(true);

    // Set initial active job state
    setVendorJob({
      id: `job-vm-${Date.now()}`,
      jobType: 'VENDOR_MASTER',
      fileName: file.name,
      status: 'PROCESSING',
      totalRecords: 0,
      processedRecords: 0,
      importedRecords: 0,
      skippedRecords: 0,
      failedRecords: 0,
    });

    const isCsvOrText = file.name.endsWith('.csv') || file.name.endsWith('.tsv') || file.name.endsWith('.txt');
    setVendorFileName(file.name);

    if (isCsvOrText && sessionId) {
      // Stream directly to backend for large files / session tracking in parallel
      (async () => {
        try {
          const token = authClient.getToken();

          const res = await fetch(`/api/vendor-ingestion/${sessionId}/stream-upload?type=VENDOR_MASTER&fileName=${encodeURIComponent(file.name)}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'text/csv',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: file,
          });

          if (res.ok) {
            const json = await res.json();
            if (json?.data?.job) {
              const streamJob: IngestionJobState = json.data.job;
              const summary = vendorDedupeSummaryRef.current;
              if (summary?.fileName === file.name && summary.allSkippedClientSide && streamJob.status !== 'COMPLETED') {
                return;
              }
              setVendorJob(reconcileVendorJobProgress(streamJob, summary));
              const streamSkippedList = extractSkippedDuplicatesFromJob(streamJob);
              if (streamSkippedList.length > 0) {
                setSkippedDuplicateVendors((prev) => (prev.length > 0 ? prev : streamSkippedList));
              }
              showToast('Ingestion Started', `Started background streaming ingestion for ${file.name}. Progress is tracked live.`, 'info');
            }
          } else {
            const errJson = await res.json().catch(() => null);
            const errMsg = errJson?.error || errJson?.message || `Server returned ${res.status}: ${res.statusText}`;
            setVendorUploadError(errMsg);
            showToast('Upload Error', errMsg, 'warning');
          }
        } catch (err: any) {
          logger.log('ERROR', 'Vendor master streaming upload failed', { error: err }, 'VENDOR_INGESTION');
          const errMsg = err?.message || 'Streaming upload failed';
          setVendorUploadError(errMsg);
          showToast('Upload Error', errMsg, 'warning');
        }
      })();
    }

    // Always parse file client-side so storedVendors and table UI are populated immediately
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });
        const firstSheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[firstSheetName];
        const rawJson: any[] = XLSX.utils.sheet_to_json(worksheet, { defval: '' });

        if (!rawJson || rawJson.length === 0) {
          const errMsg = 'The uploaded Vendor Master file has no readable data rows.';
          setVendorUploadError(errMsg);
          showToast('Empty File', errMsg, 'warning');
          setIsParsingVendor(false);
          setVendorJob(null);
          return;
        }

        const headerKeys = Object.keys(rawJson[0]);
        const hasCompanyName = headerKeys.some((k) => {
          const clean = k.toLowerCase().replace(/[^a-z0-9]/g, '');
          return ['companyname', 'company', 'vendorname', 'vendor', 'suppliername', 'supplier', 'name', 'organization'].some(
            (c) => clean === c || (clean.includes(c) && !clean.includes('code') && !clean.includes('mail') && !clean.includes('phone') && !clean.includes('contact'))
          );
        });
        const hasEmail = headerKeys.some((k) => {
          const clean = k.toLowerCase().replace(/[^a-z0-9]/g, '');
          return ['email', 'emailid', 'emailaddress', 'mail', 'corporateemail', 'companyemail', 'vendoremail'].some((c) => clean.includes(c));
        });
        const hasPhone = headerKeys.some((k) => {
          const clean = k.toLowerCase().replace(/[^a-z0-9]/g, '');
          return ['phone', 'mobile', 'contactnumber', 'phonenumber', 'telephone', 'mobileno', 'contactno', 'cell', 'whatsapp'].some((c) => clean.includes(c));
        });
        const hasVendorCode = headerKeys.some((k) => {
          const clean = k.toLowerCase().replace(/[^a-z0-9]/g, '');
          return ['vendorcode', 'suppliercode', 'vendorid', 'supplierid', 'vcode', 'vendorno', 'vndcode'].some((c) => clean.includes(c));
        });

        if (!hasCompanyName && !hasEmail && !hasPhone && !hasVendorCode) {
          const foundHeaders = headerKeys.filter(Boolean).slice(0, 6).join(', ') || 'None';
          const errMsg = `Sheet headers do not match Vendor Master required fields. Expected: Company Name, Email ID, Mobile No. (Found: [${foundHeaders}]). Please download and use the official Vendor Master template.`;
          setVendorUploadError(errMsg);
          showToast('Invalid Sheet Headers', errMsg, 'warning');
          setIsParsingVendor(false);
          setVendorJob(null);
          if (vendorFileInputRef.current) vendorFileInputRef.current.value = '';
          return;
        }

        const vendorCodeAliases = [
          'vendorcode', 'vendor code', 'vendor_code', 'suppliercode', 'supplier code',
          'vendor id', 'supplier id', 'vcode', 'vnd code', 'vendorno', 'vendor no',
          'vendor number', 'supplier number', 'vendor identifier'
        ];

        const getRowVal = (row: any, possibleKeys: string[], excludeSubstrings: string[] = []): string => {
          const keys = Object.keys(row);
          // Pass 1: Exact matches (after stripping non-alphanumeric)
          for (const pk of possibleKeys) {
            const pkClean = pk.toLowerCase().replace(/[^a-z0-9]/g, '');
            const matchedKey = keys.find((k) => {
              const kClean = k.toLowerCase().trim().replace(/[^a-z0-9]/g, '');
              if (excludeSubstrings.some((ex) => kClean.includes(ex.toLowerCase().replace(/[^a-z0-9]/g, '')))) return false;
              return kClean === pkClean;
            });
            if (matchedKey && row[matchedKey] !== undefined && row[matchedKey] !== '') {
              return String(row[matchedKey]).trim();
            }
          }
          // Pass 2: Fuzzy matches (only for keys with 4+ alphanumeric chars)
          for (const pk of possibleKeys) {
            const pkClean = pk.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (!pkClean || pkClean.length < 4) continue;
            const matchedKey = keys.find((k) => {
              const kClean = k.toLowerCase().trim().replace(/[^a-z0-9]/g, '');
              if (excludeSubstrings.some((ex) => kClean.includes(ex.toLowerCase().replace(/[^a-z0-9]/g, '')))) return false;
              return kClean.includes(pkClean);
            });
            if (matchedKey && row[matchedKey] !== undefined && row[matchedKey] !== '') {
              return String(row[matchedKey]).trim();
            }
          }
          return '';
        };

          // Collect all explicitly provided vendor codes (including existing buyer vendors) to avoid overwriting or duplicate collisions
          const explicitlyProvidedCodes = collectExistingBuyerVendorCodes(buyerVendors);
          rawJson.forEach((row) => {
            let code = getRowVal(row, vendorCodeAliases, ['email', 'mail', 'phone', 'contact', 'gst']);
            if (code && (code.includes('@') || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(code))) {
              code = '';
            }
            if (code.trim()) {
              explicitlyProvidedCodes.add(code.trim().toLowerCase());
            }
          });

        // Unique sequential code generator: 1, 2, 3, etc. skipping any explicitly provided codes
        let nextSequentialVendorCode = 1;
        const getNextUniqueSequentialVendorCode = (): string => {
          while (explicitlyProvidedCodes.has(String(nextSequentialVendorCode).toLowerCase())) {
            nextSequentialVendorCode++;
          }
          const generated = String(nextSequentialVendorCode);
          explicitlyProvidedCodes.add(generated.toLowerCase());
          nextSequentialVendorCode++;
          return generated;
        };

        const parsedCandidatePairs: VendorDuplicatePartitionCandidate[] = rawJson.map((row, idx): VendorDuplicatePartitionCandidate => {
          const getVal = (possibleKeys: string[], excludeSubstrings: string[] = []): string =>
            getRowVal(row, possibleKeys, excludeSubstrings);

          let rawVendorCode = getVal(
            vendorCodeAliases,
            ['email', 'mail', 'phone', 'contact', 'gst']
          );
          // If the resolved vendorCode is an email address, discard it so it doesn't take email as vendor code
          if (rawVendorCode && (rawVendorCode.includes('@') || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawVendorCode))) {
            rawVendorCode = '';
          }
          const explicitVendorCode = rawVendorCode.trim();
          // If a vendor code is provided, retain and use that code.
          // If no vendor code is provided, automatically generate sequential vendor codes: 1, 2, 3, etc.
          const vendorCode = explicitVendorCode ? explicitVendorCode : getNextUniqueSequentialVendorCode();
          const companyName = getVal(['companyname', 'company name', 'vendor name', 'supplier name', 'supplier', 'company', 'organization', 'vendor', 'name'], ['email', 'mail', 'phone', 'contactperson', 'code']);
          const contactPerson = getVal(['contactperson', 'contact person', 'contact person name', 'representative', 'person name', 'contact name', 'person', 'poc'], ['email', 'mail', 'phone', 'mobile']);
          const email = getVal(['email', 'email id', 'email_id', 'emailid', 'email address', 'emailaddress', 'mail', 'corporate email', 'company email', 'vendor email']);
          const rawPhone = getVal(['phone', 'mobile', 'contact number', 'phone number', 'telephone', 'mobile number', 'contact no', 'phone no', 'mobile no', 'cell', 'whatsapp'], ['email', 'mail', 'person', 'contactperson']);
          const parsedPhone = parseVendorMobile(rawPhone);
          // Accept mobile numbers with or without +91, validate 10 digits after country code, and store with country code without duplication
          const phone = parsedPhone.isValid && parsedPhone.nationalNumber
            ? `+91 ${parsedPhone.nationalNumber}`
            : rawPhone;
          const explicitAddress = getVal(['address', 'location', 'plant location', 'street', 'office address', 'plant']);
          const explicitCity = getVal(['city', 'town', 'district']);
          const explicitState = getVal(['state', 'province', 'region']);
          const explicitPincode = getVal(['pincode', 'pin code', 'pin', 'zip', 'zipcode', 'zip code', 'postal code']);
          const resolvedLoc = resolveVendorLocationFields({
            address: explicitAddress || explicitCity || explicitState || explicitPincode,
            city: explicitCity,
            state: explicitState,
            pincode: explicitPincode,
          });
          const address = resolvedLoc.location;
          const city = resolvedLoc.city;
          const state = resolvedLoc.state;
          const pincode = resolvedLoc.pincode;
          const gstNumber = getVal(['gstnumber', 'gstin', 'gst', 'gst number', 'tax id', 'gst no', 'taxid', 'tax number', 'gstin number']).toUpperCase().trim();
          const ratingRaw = getVal(['vendorratingscore', 'rating', 'score', 'vendor rating', 'rating 0 100', 'performance score', 'vendor rating score', 'rating optional', 'rating 0-100', 'rating0100']);
          let vendorRatingScore: number | undefined = undefined;
          if (ratingRaw && !isNaN(Number(ratingRaw))) {
            const num = Number(ratingRaw);
            if (num > 0 && num <= 5) {
              vendorRatingScore = Math.round(num * 20);
            } else {
              vendorRatingScore = Math.min(100, Math.max(0, Math.round(num)));
            }
          }

          return {
            rowNumber: idx + 2,
            explicitVendorCode,
            vendor: {
              id: `vm-upload-${Date.now()}-${idx}`,
              vendorCode,
              companyName,
              contactPerson,
              email,
              phone,
              address,
              ...(city ? { city } : {}),
              ...(state ? { state } : {}),
              ...(pincode ? { pincode } : {}),
              gstNumber,
              vendorRatingScore,
            },
          };
        }).filter((entry) => Boolean(
          entry.vendor.companyName?.trim() ||
          entry.vendor.email?.trim() ||
          entry.vendor.phone?.trim() ||
          entry.vendor.gstNumber?.trim() ||
          entry.vendor.contactPerson?.trim()
        ));

        if (parsedCandidatePairs.length === 0) {
          const errMsg = 'The uploaded Vendor Master file has no recognizable supplier rows. Please verify your file.';
          setVendorUploadError(errMsg);
          showToast('Invalid Vendor File', errMsg, 'warning');
          setIsParsingVendor(false);
          setVendorJob(null);
          if (vendorFileInputRef.current) vendorFileInputRef.current.value = '';
          return;
        }

        const { uniqueRecords: parsedVendors, skippedDuplicates } = partitionDuplicateVendorMasterRows(
          parsedCandidatePairs,
          buyerVendors
        );
        const totalCandidateCount = parsedCandidatePairs.length;
        const vmStrings = UI_STRINGS.vendorPoIngestion.vendorMaster;

        vendorDedupeSummaryRef.current = {
          fileName: file.name,
          totalCount: totalCandidateCount,
          skippedCount: skippedDuplicates.length,
          isExcelOnly: !isCsvOrText,
          allSkippedClientSide: parsedVendors.length === 0 && skippedDuplicates.length > 0,
        };
        setSkippedDuplicateVendors(skippedDuplicates);

        if (parsedVendors.length === 0 && skippedDuplicates.length > 0) {
          const allDupErr = formatString(vmStrings.allDuplicatesError, {
            count: skippedDuplicates.length,
            fileName: file.name,
          });
          setStoredVendors([]);
          setVendorMasterUploaded(false);
          setVendorFileName(file.name);
          setIsEditingVendorTable(false);
          setVendorUploadError(allDupErr);
          setVendorJob({
            id: `job-${Date.now()}`,
            jobType: 'VENDOR_MASTER',
            fileName: file.name,
            status: 'COMPLETED',
            uploadedRecords: totalCandidateCount,
            totalRecords: 0,
            processedRecords: 0,
            importedRecords: 0,
            skippedRecords: skippedDuplicates.length,
            failedRecords: 0,
          });
          const batchId = `up-${Date.now()}`;
          currentUploadBatchIdRef.current = batchId;
          void saveVendorUploadHistoryBatch({
            id: batchId,
            fileName: file.name,
            total: totalCandidateCount,
            imported: 0,
            duplicates: skippedDuplicates.length,
            failed: 0,
            ...(activeBuyerAccount?.id ? { buyerId: activeBuyerAccount.id } : {}),
            ...(activeBuyerAccount?.corporateEmail ? { buyerEmail: activeBuyerAccount.corporateEmail } : {}),
            records: [],
          });
          showToast(
            vmStrings.duplicatesWarningToastTitle,
            formatString(vmStrings.allDuplicatesToastBody, {
              skipped: skippedDuplicates.length.toLocaleString('en-IN'),
              fileName: file.name,
            }),
            'warning'
          );
          return;
        }

        const invalidMobiles = parsedVendors.filter(
          (v) => v.phone && v.phone.trim() !== '' && !isValidVendorMobile(v.phone)
        );
        if (invalidMobiles.length > 0) {
          const sample = invalidMobiles[0].phone;
          const errMsg = `${invalidMobiles.length} vendor record(s) contain invalid or alphanumeric mobile numbers (e.g. "${sample}"). Mobile numbers must be numeric values with exactly 10 digits. Please click 'Edit Data' to correct them.`;
          showToast('Invalid Mobile Numbers', errMsg, 'warning');
        }
        setVendorUploadError(null);

        setStoredVendors(parsedVendors);
        setVendorMasterUploaded(true);
        setVendorFileName(file.name);
        setIsEditingVendorTable(false);
        setVendorDataNeedsRecheck(false);

        const localFallbackJob: IngestionJobState = {
          id: `job-${Date.now()}`,
          jobType: 'VENDOR_MASTER',
          fileName: file.name,
          status: parsedVendors.length > 0 ? 'COMPLETED' : 'FAILED',
          uploadedRecords: totalCandidateCount,
          totalRecords: parsedVendors.length,
          processedRecords: parsedVendors.length,
          importedRecords: parsedVendors.length,
          skippedRecords: skippedDuplicates.length,
          failedRecords: 0,
          ...(parsedVendors.length === 0
            ? { errorMessage: UI_STRINGS.vendorPoIngestion.vendorMaster.jobFailureFallbackReason }
            : {}),
        };

          if (sessionId && !isCsvOrText) {
            try {
              const jobRes = await fetch(`/api/vendor-ingestion/${sessionId}/start-job`, {
                method: 'POST',
                headers: authFetchHeaders(),
                body: JSON.stringify({
                  rows: parsedVendors,
                  fileName: file.name,
                  jobType: 'VENDOR_MASTER',
                }),
              });
              const jobJson = await jobRes.json().catch(() => ({}));
              const { jobState, failureMessage } = buildStartJobStateFromResponse({
                jobType: 'VENDOR_MASTER',
                fileName: file.name,
                rawTotal: totalCandidateCount,
                uniqueCount: parsedVendors.length,
                skippedDuplicates: skippedDuplicates.length,
                ok: jobRes.ok,
                payload: jobJson,
              });
              setVendorJob(jobState);
              if (failureMessage) {
                showToast(
                  UI_STRINGS.vendorPoIngestion.vendorMaster.jobStatusFailed,
                  failureMessage,
                  'warning'
                );
              }
            } catch (e) {
              logger.log('WARN', 'Vendor master background job could not start; local parsing fallback will be used', { error: e }, 'VENDOR_INGESTION');
              setVendorJob(localFallbackJob);
            }
          } else {
            setVendorJob(localFallbackJob);
          }

        const batchId = `up-${Date.now()}`;
        currentUploadBatchIdRef.current = batchId;
        void saveVendorUploadHistoryBatch({
          id: batchId,
          fileName: file.name,
          total: totalCandidateCount,
          imported: parsedVendors.length,
          duplicates: skippedDuplicates.length,
          failed: 0,
          ...(activeBuyerAccount?.id ? { buyerId: activeBuyerAccount.id } : {}),
          ...(activeBuyerAccount?.corporateEmail ? { buyerEmail: activeBuyerAccount.corporateEmail } : {}),
          records: parsedVendors.slice(0, 100).map((v) => {
            const loc = resolveVendorLocationFields({
              address: v.address,
              city: v.city,
              state: v.state,
              pincode: v.pincode,
            });
            return {
              vendorCode: v.vendorCode,
              name: v.companyName,
              contactPerson: v.contactPerson,
              email: v.email,
              phone: v.phone,
              gstin: v.gstNumber,
              category: '',
              address: loc.address || v.address,
              city: loc.city,
              ...(loc.state ? { state: loc.state } : {}),
              ...(loc.pincode ? { pincode: loc.pincode } : {}),
              rating: v.vendorRatingScore,
            };
          }),
        });

        if (skippedDuplicates.length > 0) {
          showToast(
            vmStrings.duplicatesWarningToastTitle,
            formatString(vmStrings.duplicatesWarningToastBody, {
              imported: parsedVendors.length.toLocaleString('en-IN'),
              skipped: skippedDuplicates.length.toLocaleString('en-IN'),
              fileName: file.name,
            }),
            'warning'
          );
        } else {
          showToast('Vendor Master Uploaded', `Loaded ${parsedVendors.length.toLocaleString('en-IN')} vendors from ${file.name}.`, 'success');
        }
      } catch (err: any) {
        logger.log('ERROR', 'Vendor master file parsing failed', { error: err }, 'VENDOR_INGESTION');
        showToast('Parsing Error', `Could not parse file: ${err.message || 'Unknown format'}`, 'warning');
        setVendorJob(null);
      } finally {
        setIsParsingVendor(false);
      }
    };

    reader.onerror = () => {
      showToast('File Read Error', 'Failed to read file from disk.', 'warning');
      setIsParsingVendor(false);
      setVendorJob(null);
    };

    reader.readAsArrayBuffer(file);
  };

  // Real File Upload & SheetJS/CSV Parsing for File 2: PO Purchase Dump
  const handlePODataFileUpload = (file: File) => {
    if (!file) return;
    if (blockIfAiRunning()) return;
    if (!isAllowedSpreadsheetFile(file)) {
      showToast('Unsupported File Type', `"${file.name}" is not a supported spreadsheet file. Accepted: ${ALLOWED_UPLOAD_EXTENSIONS.join(', ')}.`, 'warning');
      return;
    }

    setPoFileName(file.name);
    setSkippedDuplicatePoRows([]);
    poDedupeSummaryRef.current = null;
    setIsParsingPo(true);

    // Set initial active job state
    setPoJob({
      id: `local-po-${Date.now()}`,
      jobType: 'PO_DUMP',
      fileName: file.name,
      status: 'PROCESSING',
      totalRecords: 0,
      processedRecords: 0,
      importedRecords: 0,
      skippedRecords: 0,
      failedRecords: 0,
    });

    const isCsvOrText = file.name.endsWith('.csv') || file.name.endsWith('.tsv') || file.name.endsWith('.txt');
    setPoFileName(file.name);

    if (isCsvOrText && sessionId) {
      // Direct stream upload for large PO dumps / session tracking in parallel
      (async () => {
        try {
          const token = authClient.getToken();

          const res = await fetch(`/api/vendor-ingestion/${sessionId}/stream-upload?type=PO_DUMP&fileName=${encodeURIComponent(file.name)}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'text/csv',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: file,
          });

          if (res.ok) {
            const json = await res.json();
            if (json?.data?.job) {
              const streamJob: IngestionJobState = json.data.job;
              const summary = poDedupeSummaryRef.current;
              if (summary?.fileName === file.name && summary.allSkippedClientSide && streamJob.status !== 'COMPLETED') {
                return;
              }
              setPoJob(reconcileVendorJobProgress(streamJob, summary));
              const streamSkippedPos = extractSkippedDuplicatePosFromJob(streamJob);
              if (streamSkippedPos.length > 0) {
                setSkippedDuplicatePoRows((prev) => (prev.length > 0 ? prev : streamSkippedPos));
              }
              showToast('Ingestion Started', `Started background streaming ingestion for PO dump ${file.name}. Progress is tracked live.`, 'info');
            }
          } else {
            const errJson = await res.json().catch(() => null);
            const errMsg = errJson?.error || errJson?.message || `PO upload stream error: ${res.statusText}`;
            setPoUploadError(errMsg);
            showToast('PO Upload Error', errMsg, 'warning');
          }
        } catch (err: any) {
          logger.log('ERROR', 'Purchase order streaming upload failed', { error: err }, 'PURCHASE_ORDER_INGESTION');
          const errMsg = err?.message || 'Streaming PO upload failed';
          setPoUploadError(errMsg);
          showToast('Upload Error', errMsg, 'warning');
        }
      })();
    }

    // Always parse file client-side so poLineItems and table UI are populated immediately
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array', cellDates: true });
        const firstSheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[firstSheetName];
        const rawJson: any[] = XLSX.utils.sheet_to_json(worksheet, { defval: '' });

        if (!rawJson || rawJson.length === 0) {
          const errMsg = 'The uploaded PO dump file has no readable data rows.';
          setPoUploadError(errMsg);
          showToast('Empty PO File', errMsg, 'warning');
          setIsParsingPo(false);
          setPoJob(null);
          return;
        }

        const headerKeys = Object.keys(rawJson[0]);
        // Only two columns are mandatory: Vendor/Supplier Name and Item Description/Short Text/Material Description.
        // Specifications and other PO columns are optional.
        const missingHeaders = findMissingPoDumpHeaders(headerKeys);

        if (missingHeaders.length > 0) {
          const foundHeaders = headerKeys.filter(Boolean).slice(0, 6).join(', ') || UI_STRINGS.vendorPoIngestion.poDump.noHeadersFound;
          const errMsg = formatString(UI_STRINGS.vendorPoIngestion.poDump.missingColumnsTemplate, {
            columns: missingHeaders.join(', '),
            found: foundHeaders,
          });
          setPoUploadError(errMsg);
          showToast(UI_STRINGS.vendorPoIngestion.poDump.invalidHeadersTitle, errMsg, 'warning');
          setIsParsingPo(false);
          setPoJob(null);
          if (poFileInputRef.current) poFileInputRef.current.value = '';
          return;
        }

        const invalidPoRows: string[] = [];
        const parsedPoCandidates: PoDuplicatePartitionCandidate[] = rawJson
          .map((row, idx): PoDuplicatePartitionCandidate => {
            const keys = Object.keys(row);
            const getRawVal = (possibleKeys: string[], excludeSubstrings: string[] = []): unknown => {
              for (const pk of possibleKeys) {
                const pkClean = pk.toLowerCase().replace(/[^a-z0-9]/g, '');
                const matchedKey = keys.find((k) => k.toLowerCase().trim().replace(/[^a-z0-9]/g, '') === pkClean);
                if (matchedKey && row[matchedKey] !== undefined && row[matchedKey] !== '') {
                  return row[matchedKey];
                }
              }
              for (const pk of possibleKeys) {
                const pkClean = pk.toLowerCase().replace(/[^a-z0-9]/g, '');
                if (!pkClean || pkClean.length < 3) continue;
                const matchedKey = keys.find((k) => {
                  const kClean = k.toLowerCase().trim().replace(/[^a-z0-9]/g, '');
                  if (excludeSubstrings.some((ex) => kClean.includes(ex.toLowerCase().replace(/[^a-z0-9]/g, '')))) return false;
                  return kClean.includes(pkClean);
                });
                if (matchedKey && row[matchedKey] !== undefined && row[matchedKey] !== '') {
                  return row[matchedKey];
                }
              }
              return undefined;
            };

            const getVal = (possibleKeys: string[], excludeSubstrings: string[] = []): string => {
              const raw = getRawVal(possibleKeys, excludeSubstrings);
              return raw !== undefined && raw !== null ? String(raw).trim() : '';
            };

            const poNumber = getVal(['ponumber', 'po number', 'po #', 'po no', 'pono', 'order id', 'order number', 'order no']);
            const rawPoDate = getRawVal(['podate', 'po date', 'date', 'order date', 'creation date']);
            const poDate = normalizePoDate(rawPoDate) || '';
            const vendorIdentifier = getVal([
              'vendor name',
              'supplier name',
              'vendor/supplier name',
              'vendor name / code',
              'vendor identifier',
              'company name',
              'vendor code',
              'supplier code',
              'vendor id',
              'supplier id',
              'vendor',
              'supplier',
            ]);
            const itemName = getVal([
              'item description',
              'short text',
              'material description',
              'line item description',
              'item name & description',
              'item name',
              'product description',
              'product name',
              'service description',
              'line item',
              'description',
              'material',
              'service',
              'item',
            ]);
            const specs = getVal(['specs', 'specification', 'technical specs', 'specifications', 'details', 'item specs', 'grade']);

            const qtyRaw = getVal(['quantity', 'qty', 'units', 'count', 'ordered qty', 'volume']);
            // 0 means no usable quantity. The row is rejected below rather than set to 1.
            const quantity = qtyRaw && !isNaN(Number(String(qtyRaw).replace(/[^0-9.]/g, ''))) ? Math.round(Number(String(qtyRaw).replace(/[^0-9.]/g, ''))) : 0;

            const unit = getVal(['unit', 'uom', 'unit of measure', 'units']);

            const unitPriceRaw = getVal(['unit price inr', 'unit price', 'unit rate', 'rate inr', 'rate', 'price inr', 'price', 'item price']);
            const totalSpendRaw = getVal(['total spend inr', 'total spend (inr)', 'total spend rs', 'total spend', 'total amount inr', 'total amount (inr)', 'total amount', 'total inr', 'total (inr)', 'spend inr', 'spend', 'amount inr', 'amount', 'total value', 'po amount', 'total']);

            const parsedUnitPrice = unitPriceRaw && !isNaN(Number(String(unitPriceRaw).replace(/[^0-9.]/g, ''))) ? Number(String(unitPriceRaw).replace(/[^0-9.]/g, '')) : 0;
            const parsedTotalSpend = totalSpendRaw && !isNaN(Number(String(totalSpendRaw).replace(/[^0-9.]/g, ''))) ? Number(String(totalSpendRaw).replace(/[^0-9.]/g, '')) : 0;

            let totalSpend = parsedTotalSpend;
            let unitPrice = parsedUnitPrice;

            if (totalSpend > 0 && unitPrice === 0 && quantity > 0) {
              unitPrice = Math.round(totalSpend / quantity);
            } else if (totalSpend === 0 && unitPrice > 0) {
              totalSpend = unitPrice * quantity;
            }
            // With neither a unit price nor a spend figure, the row is rejected below. It is not priced at a guess.

            const department = getVal(['department', 'dept', 'cost center', 'plant', 'division', 'function']);

            // Rows the filter below would drop as blank are skipped here. Any other row must name every
            // required field it lacks. Nothing is substituted for a missing value. Category is not read from the
            // file: the AI job extracts it per supplier from the stored PO history.
            const isBlankRow = !vendorIdentifier && !itemName && !department;
            const missingFields = findMissingPoDumpFields({ vendorIdentifier, itemName });
            if (!isBlankRow && missingFields.length > 0) {
              invalidPoRows.push(`${formatString(UI_STRINGS.vendorPoIngestion.validation.errorRowTemplate, { row: idx + 2 })}: ${missingFields.join(', ')}`);
            }

            return {
              rowNumber: idx + 2,
              record: {
                id: `po-upload-${Date.now()}-${idx}`,
                poNumber,
                poDate,
                vendorName: vendorIdentifier,
                vendorIdentifier,
                itemName,
                itemDescription: itemName,
                specs,
                specification: specs,
                quantity,
                unit,
                uom: unit,
                unitPrice,
                totalSpend,
                spend: totalSpend,
                department: department || '',
              },
            };
          })
          .filter((entry) =>
            Boolean(
              entry.record.vendorIdentifier?.trim() ||
              entry.record.vendorName?.trim() ||
              entry.record.itemName?.trim() ||
              entry.record.itemDescription?.trim() ||
              entry.record.department?.trim()
            )
          );

        // Any incomplete row rejects the whole file, so no partial PO dump is stored.
        if (invalidPoRows.length > 0) {
          const errMsg = `Nothing was imported. Fix these rows and upload the PO dump again: ${invalidPoRows.join('; ')}.`;
          setPoUploadError(errMsg);
          showToast('Invalid PO File', errMsg, 'warning');
          setIsParsingPo(false);
          setPoJob(null);
          if (poFileInputRef.current) poFileInputRef.current.value = '';
          return;
        }

        if (parsedPoCandidates.length === 0) {
          const errMsg = 'The uploaded PO dump file contains no recognizable purchase order records. Please verify your file.';
          setPoUploadError(errMsg);
          showToast('Invalid PO File', errMsg, 'warning');
          setIsParsingPo(false);
          setPoJob(null);
          if (poFileInputRef.current) poFileInputRef.current.value = '';
          return;
        }

        const { uniqueRecords: uniquePoRows, skippedDuplicates: skippedPoDuplicates } = partitionDuplicatePoRows(
          parsedPoCandidates,
          existingOrgPoRecords
        );
        const parsedPOs = [...uniquePoRows].sort(
          (a, b) => new Date(b.poDate || 0).getTime() - new Date(a.poDate || 0).getTime()
        );
        const totalPoCandidateCount = parsedPoCandidates.length;
        const poStrings = UI_STRINGS.vendorPoIngestion.poDump;

        poDedupeSummaryRef.current = {
          fileName: file.name,
          totalCount: totalPoCandidateCount,
          skippedCount: skippedPoDuplicates.length,
          isExcelOnly: !isCsvOrText,
          allSkippedClientSide: parsedPOs.length === 0 && skippedPoDuplicates.length > 0,
        };
        setSkippedDuplicatePoRows(skippedPoDuplicates);

        if (parsedPOs.length === 0 && skippedPoDuplicates.length > 0) {
          const allDupErr = formatString(poStrings.allDuplicatesError, {
            count: skippedPoDuplicates.length,
            fileName: file.name,
          });
          logger.log(
            'WARN',
            'Rejected PO dump upload because all records were duplicates',
            { fileName: file.name, skippedCount: skippedPoDuplicates.length },
            'PURCHASE_ORDER_INGESTION'
          );
          setPoLineItems([]);
          setPoDataUploaded(false);
          setPoFileName(file.name);
          setApiJoinedVendors(null);
          setAiJob(null);
          setPoUploadError(allDupErr);
          setPoJob({
            id: `job-po-${Date.now()}`,
            jobType: 'PO_DUMP',
            fileName: file.name,
            status: 'COMPLETED',
            uploadedRecords: totalPoCandidateCount,
            totalRecords: 0,
            processedRecords: 0,
            importedRecords: 0,
            skippedRecords: skippedPoDuplicates.length,
            failedRecords: 0,
          });
          showToast(
            poStrings.duplicatesWarningToastTitle,
            formatString(poStrings.allDuplicatesToastBody, {
              skipped: skippedPoDuplicates.length.toLocaleString('en-IN'),
              fileName: file.name,
            }),
            'warning'
          );
          return;
        }

        setPoUploadError(null);
        setPoLineItems(parsedPOs);
        setPoDataUploaded(true);
        // A new dump replaces the PO history that an earlier AI result was built from.
        setApiJoinedVendors(null);
        setAiJob(null);

        const localPoFallbackJob: IngestionJobState = {
          id: `local-po-${Date.now()}`,
          jobType: 'PO_DUMP',
          fileName: file.name,
          status: 'COMPLETED',
          uploadedRecords: totalPoCandidateCount,
          totalRecords: parsedPOs.length,
          processedRecords: parsedPOs.length,
          importedRecords: parsedPOs.length,
          skippedRecords: skippedPoDuplicates.length,
          failedRecords: 0,
        };

        let effectiveSkippedCount = skippedPoDuplicates.length;
        if (sessionId && !isCsvOrText) {
          try {
            const jobRes = await fetch(`/api/vendor-ingestion/${sessionId}/start-job`, {
              method: 'POST',
              headers: authFetchHeaders(),
              body: JSON.stringify({
                rows: parsedPOs,
                fileName: file.name,
                jobType: 'PO_DUMP',
              }),
            });
            const jobJson = await jobRes.json().catch(() => ({}));
            const { jobState, failureMessage } = buildStartJobStateFromResponse({
              jobType: 'PO_DUMP',
              fileName: file.name,
              rawTotal: totalPoCandidateCount,
              uniqueCount: parsedPOs.length,
              skippedDuplicates: skippedPoDuplicates.length,
              ok: jobRes.ok,
              payload: jobJson,
            });
            setPoJob(jobState);
            const serverSkippedPos = extractSkippedDuplicatePosFromJob(jobState);
            if (serverSkippedPos.length > 0) {
              setSkippedDuplicatePoRows((prev) => (prev.length > 0 ? prev : serverSkippedPos));
            }
            effectiveSkippedCount = Math.max(jobState.skippedRecords || 0, skippedPoDuplicates.length);
            if (
              jobState.status === 'COMPLETED' &&
              jobState.importedRecords === 0 &&
              jobState.skippedRecords > 0 &&
              jobState.failedRecords === 0
            ) {
              const serverAllDupErr = formatString(poStrings.allDuplicatesError, {
                count: jobState.skippedRecords,
                fileName: file.name,
              });
              setPoLineItems([]);
              setPoDataUploaded(false);
              setPoUploadError(serverAllDupErr);
              showToast(
                poStrings.duplicatesWarningToastTitle,
                formatString(poStrings.allDuplicatesToastBody, {
                  skipped: jobState.skippedRecords.toLocaleString('en-IN'),
                  fileName: file.name,
                }),
                'warning'
              );
              return;
            }
            if (failureMessage) {
              showToast(
                UI_STRINGS.vendorPoIngestion.vendorMaster.jobStatusFailed,
                failureMessage,
                'warning'
              );
            }
          } catch (e) {
            logger.log('WARN', 'Purchase order background job could not start; local parsing fallback will be used', { error: e }, 'PURCHASE_ORDER_INGESTION');
            setPoJob(localPoFallbackJob);
          }
        } else {
          setPoJob((prev) =>
            isCsvOrText && sessionId && prev && !prev.id.startsWith('local-po-') ? prev : localPoFallbackJob
          );
        }

        setExistingOrgPoRecords((prev) => [...prev, ...parsedPOs]);

        if (effectiveSkippedCount > 0) {
          showToast(
            poStrings.duplicatesWarningToastTitle,
            formatString(poStrings.duplicatesWarningToastBody, {
              imported: parsedPOs.length.toLocaleString('en-IN'),
              skipped: effectiveSkippedCount.toLocaleString('en-IN'),
              fileName: file.name,
            }),
            'warning'
          );
        } else {
          showToast('PO Dump Uploaded', `Successfully parsed & loaded ${parsedPOs.length.toLocaleString('en-IN')} PO line items from ${file.name}.`, 'success');
        }
      } catch (err: any) {
        logger.log('ERROR', 'Purchase order dump parsing failed', { error: err }, 'PURCHASE_ORDER_INGESTION');
        const errMsg = `Could not parse PO file: ${err.message || 'Unknown format'}`;
        setPoUploadError(errMsg);
        showToast('Parsing Error', errMsg, 'warning');
        setPoJob(null);
      } finally {
        setIsParsingPo(false);
        if (poFileInputRef.current) poFileInputRef.current.value = '';
      }
    };

    reader.onerror = () => {
      const errMsg = 'Failed to read file from disk.';
      setPoUploadError(errMsg);
      showToast('File Read Error', errMsg, 'warning');
      setIsParsingPo(false);
      setPoJob(null);
    };

    reader.readAsArrayBuffer(file);
  };

  const clearVendorMasterData = () => {
    setStoredVendors([]);
    setSkippedDuplicateVendors([]);
    vendorDedupeSummaryRef.current = null;
    setApiJoinedVendors(null);
    setVendorMasterUploaded(false);
    setVendorFileName('');
    setVendorUploadError(null);
    setIsEditingVendorTable(false);
    setVendorDataNeedsRecheck(false);
    if (vendorFileInputRef.current) {
      vendorFileInputRef.current.value = '';
    }
    showToast('Selection Cleared', 'Vendor Master selection has been removed. Please upload a file.', 'info');
  };

  /** Clear the PO dump held in the browser, and any AI result or job built from it. */
  const clearPoDumpState = (period: '1_year' | '2_years' | '3_years') => {
    setPoLineItems([]);
    setSkippedDuplicatePoRows([]);
    poDedupeSummaryRef.current = null;
    setApiJoinedVendors(null);
    setAiJob(null);
    setPoJob(null);
    setPoFileName(`PO_Purchase_Dump_${period}.xlsx`);
    setPoDataUploaded(false);
    setPoUploadError(null);
    if (poFileInputRef.current) {
      poFileInputRef.current.value = '';
    }
  };

  const resetPoUpload = () => {
    if (blockIfAiRunning()) return;
    clearPoDumpState(selectedPeriod);
    showToast('Reset Complete', 'PO Dump line items cleared. Please upload your spreadsheet.', 'info');
    if (sessionId) {
      fetch(`/api/vendor-ingestion/${sessionId}/po-dump/clear`, {
        method: 'POST',
        headers: authFetchHeaders(),
      }).catch(() => {});
    }
  };

  /**
   * Save the chosen period on the server, which is the window the AI job reads. The server clears any stored
   * PO rows when the window changes, so the browser clears its copy to match.
   */
  const choosePeriod = async (period: '1_year' | '2_years' | '3_years') => {
    if (isAiRunning) {
      showToast('Period Locked', UI_STRINGS.vendorPoIngestion.aiCategory.blockedWhileRunning, 'warning');
      return;
    }
    setSelectedPeriod(period);
    setHistoricalPurchaseDataPeriod(period);
    if (!sessionId) return;
    try {
      const res = await fetch(`/api/vendor-ingestion/session/${sessionId}/time-horizon`, {
        method: 'PUT',
        headers: authFetchHeaders(),
        body: JSON.stringify({ horizonType: VENDOR_INGESTION_HORIZON_BY_PERIOD[period] }),
      });
      if (!res.ok) throw new Error(`Time horizon update failed with HTTP ${res.status}.`);
      const json = await res.json();
      if (json?.poDataCleared) {
        clearPoDumpState(period);
        setExistingOrgPoRecords([]);
        showToast('PO Dump Cleared', UI_STRINGS.vendorPoIngestion.horizon.changeWarning, 'info');
      }
    } catch (err) {
      logger.log('WARN', 'Could not save the historical period on the server', { error: err }, 'VENDOR_INGESTION');
      showToast('Period Not Saved', UI_STRINGS.vendorPoIngestion.aiCategory.periodNotSaved, 'warning');
    }
  };

  // Browser-side join between the Vendor Master and the PO lines. Derives vendor categories from actual PO line items.
  const computeJoinedRecords = (): HistoricalPurchaseVendorRecord[] => {
    return storedVendors.map((v) => {
      const matchingPOs = matchPoLinesForVendor(v);
      const hasMatchingPOs = matchingPOs.length > 0;
      const items = matchingPOs.map((p) => p.itemName);
      const totalAmount = matchingPOs.reduce((acc, p) => acc + p.totalSpend, 0);

      const parsedP = parseVendorMobile(v.phone);
      const cleanPhone = parsedP.isValid && parsedP.nationalNumber ? `+91 ${parsedP.nationalNumber}` : v.phone;

      const locFields = resolveVendorLocationFields({
        address: v.address,
        city: v.city,
        state: v.state,
        pincode: v.pincode,
      });

      return {
        id: v.id,
        vendorCode: v.vendorCode,
        companyName: v.companyName,
        email: v.email,
        contactPerson: v.contactPerson,
        phone: cleanPhone,
        address: locFields.location || v.address,
        ...(locFields.city ? { city: locFields.city } : {}),
        ...(locFields.state ? { state: locFields.state } : {}),
        ...(locFields.pincode ? { pincode: locFields.pincode } : {}),
        gstNumber: v.gstNumber,
        vendorRatingScore: v.vendorRatingScore,
        hasPoHistory: hasMatchingPOs,
        categoriesMappedByBuyer: false,
        itemsSupplied: items,
        pastPoSpend: hasMatchingPOs
          ? `${formatCurrency(totalAmount)} (${matchingPOs.length} POs)`
          : 'No PO History in Dump',
        poCount: matchingPOs.length,
        firstSetMajorCategory: '',
        secondSetMinorCategories: [],
        secondSetSecondaryMajors: [],
      };
    });
  };

  // Editable Vendor Master Table Handlers
  const handleUpdateVendorField = (id: string, field: keyof VendorMasterUploadRecord, value: any) => {
    setVendorDataNeedsRecheck(true);
    setStoredVendors((prev) =>
      prev.map((v) => {
        if (v.id !== id) return v;
        if (field === 'address') {
          const nextAddress = String(value || '');
          const loc = resolveVendorLocationFields({ address: nextAddress });
          return {
            ...v,
            address: nextAddress,
            city: loc.city,
            state: loc.state,
            pincode: loc.pincode,
          };
        }
        return { ...v, [field]: value };
      })
    );
  };

  const handleDeleteVendorRow = (id: string) => {
    setStoredVendors((prev) => {
      const updated = prev.filter((v) => v.id !== id);
      if (updated.length === 0) {
        setVendorMasterUploaded(false);
        setVendorDataNeedsRecheck(false);
      } else {
        setVendorDataNeedsRecheck(true);
      }
      setVendorJob((job) =>
        job && String(job.status || '').toUpperCase() !== 'FAILED'
          ? {
            ...job,
            totalRecords: updated.length,
            processedRecords: updated.length,
            importedRecords: updated.length,
          }
          : job
      );
      return updated;
    });
  };

  const handleAddVendorRow = () => {
    const usedCodes = new Set(
      storedVendors.map((v) => String(v.vendorCode || '').trim().toLowerCase()).filter(Boolean)
    );
    let nextSeq = 1;
    while (usedCodes.has(String(nextSeq).toLowerCase())) {
      nextSeq++;
    }
    const newVendor: VendorMasterUploadRecord = {
      id: globalThis.crypto.randomUUID(),
      vendorCode: String(nextSeq),
      companyName: '',
      contactPerson: '',
      email: '',
      phone: '',
      address: '',
      gstNumber: '',
      vendorRatingScore: undefined,
    };
    setStoredVendors((prev) => [...prev, newVendor]);
    setVendorMasterUploaded(true);
    setVendorDataNeedsRecheck(true);
    setIsEditingVendorTable(true);
  };

  const handleRecheckVendorData = async () => {
    if (storedVendors.length === 0 || isRecheckingVendorData) return;
    setIsRecheckingVendorData(true);
    const vmStrings = UI_STRINGS.vendorPoIngestion.vendorMaster;
    const activeFileName = vendorFileName || vendorJob?.fileName || 'vendor-master.xlsx';
    try {
      const currentInvalid = storedVendors.filter((v) => getVendorRowErrors(v).length > 0);
      if (currentInvalid.length > 0) {
        const firstErr = getVendorRowErrors(currentInvalid[0])[0];
        const errMsg = `${currentInvalid.length} vendor record(s) still fail validation (${firstErr}). Please click 'Edit Data' to fix them.`;
        setVendorUploadError(errMsg);
        setVendorDataNeedsRecheck(true);
        setVendorJob({
          id: vendorJob?.id || `job-${Date.now()}`,
          jobType: 'VENDOR_MASTER',
          fileName: activeFileName,
          status: 'FAILED',
          uploadedRecords: storedVendors.length,
          totalRecords: storedVendors.length,
          processedRecords: storedVendors.length,
          importedRecords: 0,
          skippedRecords: skippedDuplicateVendors.length,
          failedRecords: currentInvalid.length,
          errorMessage: firstErr,
        });
        showToast('Vendor Master Validation Failed', errMsg, 'warning');
        return;
      }

      if (sessionId) {
        try {
          const jobRes = await fetch(`/api/vendor-ingestion/${sessionId}/start-job`, {
            method: 'POST',
            headers: authFetchHeaders(),
            body: JSON.stringify({
              rows: storedVendors,
              fileName: activeFileName,
              jobType: 'VENDOR_MASTER',
            }),
          });
          const jobJson = await jobRes.json().catch(() => ({}));
          const { jobState, failureMessage } = buildStartJobStateFromResponse({
            jobType: 'VENDOR_MASTER',
            fileName: activeFileName,
            rawTotal: storedVendors.length + skippedDuplicateVendors.length,
            uniqueCount: storedVendors.length,
            skippedDuplicates: skippedDuplicateVendors.length,
            ok: jobRes.ok,
            payload: jobJson,
          });
          setVendorJob(jobState);
          const jobFailed = Boolean(failureMessage) || String(jobState.status).toUpperCase() === 'FAILED';
          if (jobFailed) {
            const msg = failureMessage || vmStrings.jobFailureFallbackReason;
            setVendorUploadError(msg);
            setVendorDataNeedsRecheck(true);
            showToast(vmStrings.jobStatusFailed, msg, 'warning');
            return;
          }
          setVendorUploadError(null);
          setVendorDataNeedsRecheck(false);
          showToast('Vendor Master Validated', `${storedVendors.length} vendor record(s) passed validation.`, 'success');
          return;
        } catch (e) {
          logger.log('WARN', 'Vendor master recheck API call failed; using local validation fallback', { error: e }, 'VENDOR_INGESTION');
        }
      }

      setVendorJob({
        id: vendorJob?.id || `job-${Date.now()}`,
        jobType: 'VENDOR_MASTER',
        fileName: activeFileName,
        status: 'COMPLETED',
        uploadedRecords: storedVendors.length + skippedDuplicateVendors.length,
        totalRecords: storedVendors.length,
        processedRecords: storedVendors.length,
        importedRecords: storedVendors.length,
        skippedRecords: skippedDuplicateVendors.length,
        failedRecords: 0,
      });
      setVendorUploadError(null);
      setVendorDataNeedsRecheck(false);
      showToast('Vendor Master Validated', `${storedVendors.length} vendor record(s) passed validation.`, 'success');
    } finally {
      setIsRecheckingVendorData(false);
    }
  };

  const fallbackJoined = computeJoinedRecords();
  const joinedVendors = apiJoinedVendors || fallbackJoined;
  const mappedVendors = joinedVendors.filter((v) => v.categoriesMappedByBuyer);
  const unmappedVendors = joinedVendors.filter((v) => !v.categoriesMappedByBuyer);

  // Download the Vendor Master template (.xlsx)
  const handleDownloadVendorMasterExcel = () => {
    // Headers only. The template carries no sample vendors, so nothing is pre-filled.
    const worksheet = XLSX.utils.aoa_to_sheet([
      ['Vendor Code', 'Company Name', 'Contact Person', 'Email ID', 'Phone', 'Address', 'GSTIN', 'Rating (0-100 Optional)'],
    ]);
    const workbook: XLSX.WorkBook = {
      Sheets: { 'Vendor Master': worksheet },
      SheetNames: ['Vendor Master'],
    };
    const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'Procucev_Template_1_Vendor_Master.xlsx';
    link.click();
    showToast('Template Downloaded', 'Vendor Master Excel template downloaded.', 'success');
  };
  const handleDownloadVendorMasterCsv = handleDownloadVendorMasterExcel;

  // Download the PO Purchase Dump template (.xlsx)
  const handleDownloadPoDataExcel = () => {
    // Headers only, matching the mandatory & optional fields displayed on the Step 3 upload screen.
    const worksheet = XLSX.utils.aoa_to_sheet([[...PO_DUMP_TEMPLATE_HEADERS]]);
    worksheet['!cols'] = PO_DUMP_TEMPLATE_HEADERS.map((header) => ({
      wch: Math.max(header.length + 4, 24),
    }));
    const workbook: XLSX.WorkBook = {
      Sheets: { 'PO Purchase Dump': worksheet },
      SheetNames: ['PO Purchase Dump'],
    };
    const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Procucev_Template_2_PO_Purchase_Dump_${selectedPeriod}.xlsx`;
    link.click();
    showToast('Template Downloaded', 'PO Purchase Dump Excel template downloaded.', 'success');
  };
  const handleDownloadPoDataCsv = handleDownloadPoDataExcel;

  /**
   * Run the AI Category Cross-Match. The PO dump is mandatory in Buyer vendor upload: the server
   * runs the join and AI category extraction as a background job; the progress card polls it, and
   * the completion effect opens the Step 4 review.
   */
  const handleSimulatePOJoin = async () => {
    if (isProcessingPOJoin || isAiRunning) return;
    if (storedVendors.length === 0) {
      const msg = 'Vendor Master is required. Please upload your Vendor Master spreadsheet before running AI Category Cross-Match.';
      setVendorUploadError(msg);
      showToast('Vendor Master Required', msg, 'warning');
      setStep(2);
      return;
    }
    if (invalidVendors.length > 0) {
      const msg = `Cannot proceed: ${invalidVendors.length} vendor record(s) contain missing or invalid required fields (Company Name, Email, or Mobile). Please fix them before continuing.`;
      showToast('Validation Error in Vendor Master', msg, 'warning');
      setStep(2);
      return;
    }

    if (!hasPoDump || poLineItems.length === 0) {
      const msg = UI_STRINGS.vendorPoIngestion.poDump.requiredError;
      setPoUploadError(msg);
      showToast(UI_STRINGS.vendorPoIngestion.poDump.requiredTitle, msg, 'warning');
      return;
    }

    if (!sessionId) {
      setPoUploadError(UI_STRINGS.vendorPoIngestion.aiCategory.sessionNotReady);
      return;
    }

    setIsProcessingPOJoin(true);
    setPoUploadError(null);
    try {
      // 1. Direct AI categorization: classify all suppliers in one single request without multi-step polling
      const directRes = await fetch(`/api/vendor-ingestion/${sessionId}/ai-categorize-direct`, {
        method: 'POST',
        headers: authFetchHeaders(),
      });
      const directJson = await directRes.json().catch(() => null);

      if (directRes.ok && directJson?.data?.job) {
        const directJob: IngestionJobState = directJson.data.job;
        setAiJob({ ...directJob, fileName: directJob.fileName || poFileName });
        setApiJoinedVendors(recordsFromMappings(directJson.data.mappings || []));
        setStep(4);
        logger.log('INFO', 'AI category direct execution finished', { sessionId, jobId: directJob.id, status: directJob.status }, 'VENDOR_INGESTION');
        return;
      }

      // 2. Fallback to background job endpoint only if direct route is 404 (legacy server)
      if (directRes.status === 404) {
        const res = await fetch(`/api/vendor-ingestion/${sessionId}/ai-categorize-job`, {
          method: 'POST',
          headers: authFetchHeaders(),
        });
        const json = await res.json().catch(() => null);
        const job: IngestionJobState | undefined = json?.data?.job;
        if (!res.ok || !job) {
          const msg: string = json?.error || UI_STRINGS.vendorPoIngestion.aiCategory.startFailed;
          setPoUploadError(msg);
          showToast('AI Category Cross-Match', msg, 'warning');
          return;
        }
        setAiJob({ ...job, fileName: job.fileName || poFileName });
        logger.log('INFO', 'AI category job started', { sessionId, jobId: job.id, status: job.status }, 'VENDOR_INGESTION');
        return;
      }

      const msg: string = directJson?.error || UI_STRINGS.vendorPoIngestion.aiCategory.startFailed;
      setPoUploadError(msg);
      showToast('AI Category Cross-Match', msg, 'warning');
    } catch (err) {
      logger.log('ERROR', 'Could not start the AI category job', { error: err }, 'VENDOR_INGESTION');
      setPoUploadError(UI_STRINGS.vendorPoIngestion.aiCategory.startFailed);
      showToast('AI Category Cross-Match', UI_STRINGS.vendorPoIngestion.aiCategory.startFailed, 'warning');
    } finally {
      setIsProcessingPOJoin(false);
    }
  };

  const handleConfirmFinalIngestion = async () => {
    if (isConfirmingIngestion) return;
    setSubmissionError(null);
    setIsConfirmingIngestion(true);
    try {
      if (joinedVendors.length === 0) {
        const msg = 'No vendor records found to ingest. Please upload a valid Vendor Master file first.';
        setSubmissionError(msg);
        showToast('Ingestion Error', msg, 'warning');
        return;
      }
      const imported = await processHistoricalPurchaseData(selectedPeriod, joinedVendors);
      const actualError = lastIngestionError || (typeof getLastHistoricalDataError === 'function' ? getLastHistoricalDataError() : null);
      if (actualError) {
        setSubmissionError(actualError);
        showToast('Ingestion Error', actualError, 'warning');
        return;
      }
      const summary = lastIngestionSummary;
      if (summary) {
        setCompletionSummary(summary);
      }
      if (summary && ((summary.skippedCount && summary.skippedCount > 0) || (summary.failedEmailCount && summary.failedEmailCount > 0))) {
        setInitialSetupModalOpen(false);
        showToast(
          'Ingestion Completed with Warnings',
          `${imported} vendor(s) uploaded successfully, but ${summary.skippedCount || 0} record(s) failed or were skipped.`,
          'warning'
        );
        return;
      }
      setInitialSetupModalOpen(false);
      showToast(
        'Setup Complete',
        `Dual-file vendor master and PO data ingested successfully for ${selectedPeriod === '1_year' ? '1 Year' : selectedPeriod === '2_years' ? '2 Years' : '3 Years'} (${imported} suppliers processed).`,
        'success'
      );
    } catch (err: any) {
      logger.log('ERROR', 'Historical purchase ingestion confirmation failed', { error: err }, 'HISTORICAL_INGESTION');
      const msg = err?.message || 'An unexpected error occurred during ingestion. Please try again.';
      setSubmissionError(msg);
      showToast('Ingestion Error', msg, 'warning');
    } finally {
      setIsConfirmingIngestion(false);
    }
  };

  const handleRetryFailedEmails = async () => {
    if (isRetryingFailedEmails) return;
    setIsRetryingFailedEmails(true);
    try {
      await processHistoricalPurchaseData(selectedPeriod, joinedVendors);
      showToast(
        'Retrying Dispatches',
        'Re-attempting emails for failed vendors. Already sent emails were preserved.',
        'info'
      );
    } catch (err) {
      logger.log('ERROR', 'Historical purchase onboarding retry failed', { error: err }, 'HISTORICAL_INGESTION');
      showToast('Retry Failed', 'Could not complete retry dispatch.', 'warning');
    } finally {
      setIsRetryingFailedEmails(false);
    }
  };

  const handleCompleteAndClose = () => {
    if (setInitialSetupCompleted) {
      setInitialSetupCompleted(true);
    }
    setInitialSetupModalOpen(false);
    setCompletionSummary(null);
  };

  return (
    <div
      data-testid="initial-setup-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          void handleCloseModal();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-fade-in"
    >
      <div className="glass-panel w-full max-w-4xl max-h-[92vh] overflow-y-auto rounded-3xl p-6 sm:p-8 bg-white dark:bg-gray-900 border-2 border-indigo-500/30 dark:border-indigo-500/40 shadow-2xl space-y-6 animate-scale-up">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-100 dark:border-gray-800 pb-5">
          <div className="flex items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-indigo-600 via-purple-600 to-amber-600 flex items-center justify-center text-white shadow-lg shadow-indigo-600/30 shrink-0">
              <Building2 size={24} />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg sm:text-xl font-black text-slate-900 dark:text-white">
                  Buyer Initial Setup: Vendor Master & PO Data Ingestion
                </h2>
              </div>
              <p className="text-xs text-slate-500 dark:text-gray-400 mt-1 leading-relaxed">
                {activeBuyerAccount?.organizationName ? <>Organization: <strong>{activeBuyerAccount.organizationName}</strong> · </> : null}Upload Vendor Master and PO purchase dump separately for AI category cross-mapping.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCloseModal}
              className="p-2 rounded-xl text-slate-400 hover:text-slate-600 hover:bg-slate-100 dark:hover:bg-gray-800 transition-colors"
              title="Dismiss setup (you can resume from the blinking corner badge)"
            >
              <X size={20} />
            </button>
          </div>
        </div>


        {/* Step Progress Indicators */}
        <div className="grid grid-cols-4 gap-1.5 text-center text-[11px] font-bold">
          {[
            { num: 1, label: '1. Time Horizon' },
            { num: 2, label: '2. Vendor Master' },
            { num: 3, label: '3. PO Dump' },
            { num: 4, label: '4. Dispatch Emails' },
          ].map((s) => (
            <button
              key={s.num}
              type="button"
              disabled={s.num >= 3 && !canProceedToPoDump}
              onClick={() => navigateToStep(s.num as any)}
              className={`p-2 rounded-xl border transition-all disabled:opacity-50 disabled:cursor-not-allowed ${step === s.num
                ? 'bg-indigo-600 text-white border-indigo-600 shadow-md shadow-indigo-600/20'
                : step > s.num
                  ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300 border-emerald-200'
                  : 'bg-slate-50 dark:bg-gray-800/60 text-slate-400 dark:text-gray-500 border-slate-200 dark:border-gray-800'
                }`}
            >
              {s.label}
            </button>
          ))}
        </div>

        {/* STEP 1: CHOOSE TIME HORIZON */}
        {step === 1 && (
          <div className="space-y-4 animate-fade-in">
            <div>
              <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                Step 1: Choose Historical Purchase Period
              </h3>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {[
                {
                  id: '1_year' as const,
                  title: 'Last 1 Year (12 Months)',
                  desc: 'Fast bootstrap focusing on recent high-velocity procurement spares.',
                  badge: 'Quick Ingestion',
                },
                {
                  id: '2_years' as const,
                  title: 'Last 2 Years (24 Months)',
                  desc: 'Recommended baseline covering seasonal maintenance & capex cycles.',
                  badge: '⭐ Recommended',
                },
                {
                  id: '3_years' as const,
                  title: 'Last 3 Years (36 Months)',
                  desc: 'Complete historical enterprise audit and comprehensive supplier discovery.',
                  badge: 'Full Enterprise Audit',
                },
              ].map((opt) => (
                <div
                  key={opt.id}
                  onClick={() => {
                    void choosePeriod(opt.id);
                  }}
                  className={`p-4 rounded-2xl border-2 transition-all cursor-pointer flex flex-col justify-between space-y-3 ${selectedPeriod === opt.id
                    ? 'border-indigo-600 bg-indigo-50/60 dark:bg-indigo-950/40 ring-2 ring-indigo-500/20 shadow-md'
                    : 'border-slate-200 dark:border-gray-800 hover:border-slate-300 dark:hover:border-gray-700 bg-slate-50/50 dark:bg-gray-850/40'
                    }`}
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${selectedPeriod === opt.id
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-200 dark:bg-gray-800 text-slate-700 dark:text-gray-300'
                          }`}
                      >
                        {opt.badge}
                      </span>
                      <Clock size={15} className={selectedPeriod === opt.id ? 'text-indigo-600' : 'text-slate-400'} />
                    </div>
                    <h4 className="text-xs font-black text-slate-900 dark:text-white mt-1">{opt.title}</h4>
                    <p className="text-[11px] text-slate-500 dark:text-gray-400 leading-relaxed">{opt.desc}</p>
                  </div>
                </div>
              ))}
            </div>

            <div className="flex justify-end pt-4 border-t border-slate-100 dark:border-gray-800">
              <button
                type="button"
                onClick={() => navigateToStep(2)}
                className="btn btn-primary font-bold text-xs py-2.5 px-5 flex items-center gap-1.5"
              >
                Continue to File 1: Vendor Master <ArrowRight size={14} />
              </button>
            </div>
          </div>
        )}

        {/* STEP 2: FILE 1 — VENDOR MASTER DATA INGESTION */}
        {step === 2 && (
          <div className="space-y-4 animate-fade-in">
            {/* Hidden native file input */}
            <input
              type="file"
              ref={vendorFileInputRef}
              className="hidden"
              accept=".xlsx,.xls,.csv,.tsv,.txt"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) handleVendorFileUpload(file);
              }}
            />

            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                Step 2: Upload File 1 — Vendor Master
              </h3>
              {storedVendors.length > 0 && (
                <button
                  type="button"
                  onClick={clearVendorMasterData}
                  className="text-[11px] text-rose-600 hover:text-rose-700 dark:text-rose-400 underline font-medium"
                >
                  Clear Selection
                </button>
              )}
            </div>

            {/* Vendor Master Template & Required Columns Banner */}
            <div className="p-3.5 rounded-2xl border border-indigo-200 dark:border-indigo-900/60 bg-gradient-to-r from-indigo-50/70 via-purple-50/30 to-blue-50/70 dark:from-indigo-950/40 dark:via-purple-950/20 dark:to-blue-950/40 flex items-center justify-between gap-3 shadow-xs flex-wrap sm:flex-nowrap">
              <div className="flex items-center gap-2 min-w-0">
                <span className="badge badge-indigo font-bold text-[10px] shrink-0">Required Columns</span>
                <span className="text-xs text-slate-700 dark:text-gray-300 font-medium">
                  Vendor Code, Company Name, Contact Person, Mobile, Email, GSTIN &amp; Location
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleDownloadVendorMasterExcel}
                  className="btn btn-secondary btn-sm font-bold inline-flex items-center gap-1.5 shadow-xs"
                >
                  <Download size={13} /> Download Vendor Master Template
                </button>
              </div>
            </div>

            {/* Error Banner if Vendor Upload has issues (only shown when not already covered by validation warning or duplicate banner) */}
            {vendorUploadError &&
              !(storedVendors.length > 0 && invalidVendors.length > 0) &&
              !(storedVendors.length === 0 && skippedDuplicateVendors.length > 0) && (
              <div
                data-testid="vendor-upload-error-banner"
                className="p-3.5 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-xs flex items-start gap-2.5 shadow-xs animate-shake"
              >
                <AlertCircle className="text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" size={16} />
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-rose-900 dark:text-rose-100">Vendor Master Upload / Validation Error</p>
                  <p className="mt-0.5 text-[11px] leading-relaxed">{vendorUploadError}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setVendorUploadError(null)}
                  className="text-rose-500 hover:text-rose-700 dark:text-rose-400 p-0.5"
                >
                  <X size={14} />
                </button>
              </div>
            )}

            {/* Validation Warning Banner if some stored vendors are missing required fields */}
            {storedVendors.length > 0 && invalidVendors.length > 0 && (
              <div
                data-testid="vendor-validation-warning-banner"
                className="p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-xs flex items-start gap-2.5 shadow-xs"
              >
                <AlertTriangle className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" size={16} />
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-amber-900 dark:text-amber-100">
                    {invalidVendors.length} Supplier Record{invalidVendors.length > 1 ? 's' : ''} Missing Required Fields
                  </p>
                  <p className="mt-0.5 text-[11px] text-amber-800 dark:text-amber-300 leading-relaxed">
                    Required field: <strong>Company Name</strong> (mobile numbers must be 10-digit numeric values, and GSTIN must be a valid 15-character format if provided).
                    Please click &apos;Edit Data&apos; to fix records with missing or invalid details before continuing.
                  </p>
                  {!isEditingVendorTable && (
                    <button
                      type="button"
                      onClick={() => setIsEditingVendorTable(true)}
                      className="btn btn-secondary btn-xs font-bold text-[10px] mt-2 border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/50 flex items-center gap-1"
                    >
                      <Pencil size={11} /> Edit and Fix Incomplete Records
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Progress Card when upload is active or completed */}
            {vendorJob && (
              <IngestionProgressCard job={vendorJob} title="Vendor Master" unit="vendors" />
            )}

            {/* Skipped Duplicate Vendors Banner & Table */}
            {skippedDuplicateVendors.length > 0 && (
              <div
                data-testid="vendor-duplicate-skipped-banner"
                className="rounded-2xl border border-amber-300/80 dark:border-amber-700/60 bg-amber-50/70 dark:bg-amber-950/30 p-4 space-y-3 shadow-sm"
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle size={18} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                    <div className="space-y-0.5">
                      <h4 className="text-xs font-black uppercase tracking-wider text-amber-900 dark:text-amber-200">
                        {formatString(UI_STRINGS.vendorPoIngestion.vendorMaster.duplicatesSkippedBannerTitle, {
                          count: skippedDuplicateVendors.length,
                          rowWord:
                            skippedDuplicateVendors.length === 1
                              ? UI_STRINGS.vendorPoIngestion.vendorMaster.duplicateRowSingular
                              : UI_STRINGS.vendorPoIngestion.vendorMaster.duplicateRowPlural,
                        })}
                      </h4>
                      <p className="text-[11px] text-amber-800/90 dark:text-amber-300/90 font-medium">
                        {UI_STRINGS.vendorPoIngestion.vendorMaster.duplicatesSkippedBannerHint}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 flex-wrap">
                    <button
                      type="button"
                      onClick={() => downloadSkippedDuplicatesCsv(skippedDuplicateVendors)}
                      className="btn btn-secondary btn-xs text-[10px] font-bold flex items-center gap-1 border-amber-300 dark:border-amber-700 bg-white dark:bg-gray-900 text-amber-900 dark:text-amber-200"
                    >
                      <Download size={12} /> {UI_STRINGS.vendorPoIngestion.vendorMaster.downloadDuplicatesCsv}
                    </button>
                    {storedVendors.length === 0 && (
                      <button
                        type="button"
                        onClick={() => vendorFileInputRef.current?.click()}
                        className="btn btn-secondary btn-xs text-[10px] font-bold flex items-center gap-1 border-slate-300 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-700 dark:text-gray-200"
                      >
                        <UploadCloud size={12} /> Choose Another File
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setSkippedDuplicateVendors([]);
                        if (storedVendors.length === 0) {
                          clearVendorMasterData();
                          setVendorJob(null);
                        }
                      }}
                      className="btn btn-secondary btn-xs text-[10px] font-bold border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-300"
                    >
                      {UI_STRINGS.vendorPoIngestion.vendorMaster.dismissDuplicatesAction}
                    </button>
                  </div>
                </div>

                <div className="max-h-56 overflow-auto rounded-xl border border-amber-200/80 dark:border-amber-800/60 bg-white/90 dark:bg-gray-900/80">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead className="sticky top-0 bg-amber-100/80 dark:bg-amber-950/90 text-amber-900 dark:text-amber-200 uppercase text-[10px] font-bold">
                      <tr>
                        <th className="px-3 py-2">{UI_STRINGS.vendorPoIngestion.vendorMaster.duplicateColumnRow}</th>
                        <th className="px-3 py-2">{UI_STRINGS.vendorPoIngestion.vendorMaster.columnCode}</th>
                        <th className="px-3 py-2">{UI_STRINGS.vendorPoIngestion.vendorMaster.columnCompany}</th>
                        <th className="px-3 py-2">{UI_STRINGS.vendorPoIngestion.vendorMaster.columnContact}</th>
                        <th className="px-3 py-2">{UI_STRINGS.vendorPoIngestion.vendorMaster.columnGstin}</th>
                        <th className="px-3 py-2">{UI_STRINGS.vendorPoIngestion.vendorMaster.duplicateColumnReason}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-amber-100 dark:divide-amber-900/40">
                      {skippedDuplicateVendors.map((dup, idx) => (
                        <tr key={`dup-row-${dup.rowNumber}-${dup.email || dup.vendorCode || idx}`} className="hover:bg-amber-50/50 dark:hover:bg-amber-950/20">
                          <td className="px-3 py-2 font-mono font-bold text-amber-800 dark:text-amber-300 whitespace-nowrap">
                            {dup.rowNumber > 0 ? `#${dup.rowNumber}` : '—'}
                          </td>
                          <td className="px-3 py-2 font-mono text-slate-700 dark:text-slate-300 whitespace-nowrap">
                            {dup.vendorCode || '—'}
                          </td>
                          <td className="px-3 py-2 font-semibold text-slate-900 dark:text-slate-100">
                            {dup.companyName || '—'}
                          </td>
                          <td className="px-3 py-2 text-slate-700 dark:text-slate-300">
                            <div className="font-mono">{dup.email || '—'}</div>
                            {dup.phone ? <div className="text-[10px] text-slate-500">{dup.phone}</div> : null}
                          </td>
                          <td className="px-3 py-2 font-mono text-slate-700 dark:text-slate-300 whitespace-nowrap">
                            {dup.gstNumber || '—'}
                          </td>
                          <td className="px-3 py-2 text-amber-800 dark:text-amber-300 font-medium">
                            {dup.reason}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Drag & Drop Vendor Master Area or Uploaded State Banner */}
            {storedVendors.length > 0 || (vendorJob?.status === 'COMPLETED' && skippedDuplicateVendors.length === 0 && !(vendorJob?.skippedRecords)) ? (
              (() => {
                const cardState = (hasVendorJobFailed || invalidVendors.length > 0 || hasAllVendorDuplicates)
                  ? 'failed'
                  : vendorDataNeedsRecheck
                  ? 'recheck'
                  : 'valid';
                const cardStyles = {
                  failed: {
                    box: 'bg-rose-50/70 dark:bg-rose-950/30 border-rose-400/50 dark:border-rose-500/30',
                    icon: 'bg-rose-600/20 text-rose-700 dark:text-rose-400 border-rose-500/30',
                    titleCls: 'text-rose-800 dark:text-rose-300',
                    title: hasAllVendorDuplicates ? 'All Uploaded Vendors Were Duplicates (0 New)' : 'Vendor Master Validation Failed',
                    badgeCls: 'bg-rose-200/60 dark:bg-rose-900/60 text-rose-900 dark:text-rose-200 border-rose-400/40',
                    badge: hasAllVendorDuplicates ? 'All Duplicates' : 'Needs Fix',
                  },
                  recheck: {
                    box: 'bg-amber-50/70 dark:bg-amber-950/30 border-amber-400/50 dark:border-amber-500/30',
                    icon: 'bg-amber-600/20 text-amber-700 dark:text-amber-400 border-amber-500/30',
                    titleCls: 'text-amber-800 dark:text-amber-300',
                    title: 'Vendor Master Edited — Recheck Required',
                    badgeCls: 'bg-amber-200/60 dark:bg-amber-900/60 text-amber-900 dark:text-amber-200 border-amber-400/40',
                    badge: 'Pending Recheck',
                  },
                  valid: {
                    box: 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-500/40 dark:border-emerald-500/30',
                    icon: 'bg-emerald-600/20 text-emerald-700 dark:text-emerald-400 border-emerald-500/30',
                    titleCls: 'text-emerald-800 dark:text-emerald-300',
                    title: 'Vendor Master Uploaded Successfully',
                    badgeCls: 'bg-emerald-200/60 dark:bg-emerald-900/60 text-emerald-900 dark:text-emerald-200 border-emerald-400/40',
                    badge: 'Active',
                  },
                }[cardState];
                return (
              <div
                data-testid="vendor-master-uploaded-card"
                className={`p-5 rounded-2xl border-2 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 shadow-sm animate-fade-in ${cardStyles.box}`}
              >
                <div className="flex items-center gap-3.5">
                  <div className={`w-12 h-12 rounded-2xl border flex items-center justify-center shrink-0 shadow-sm ${cardStyles.icon}`}>
                    {cardState === 'valid' ? <CheckCircle2 size={24} /> : <AlertTriangle size={24} />}
                  </div>
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={`text-xs font-black uppercase tracking-wider ${cardStyles.titleCls}`}>
                        {cardStyles.title}
                      </span>
                      {storedVendors.length > 0 && (
                        <span className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border ${cardStyles.badgeCls}`}>
                          {cardState === 'valid' && <Check size={10} />} {cardStyles.badge}
                        </span>
                      )}
                    </div>
                    <p className="text-sm font-black font-mono text-slate-900 dark:text-white">
                      {vendorFileName || vendorJob?.fileName || '—'}
                    </p>
                    <p className="text-[11px] font-medium text-emerald-800/80 dark:text-emerald-300/80">
                      {`${(vendorJob?.importedRecords || storedVendors.length).toLocaleString('en-IN')} suppliers parsed and loaded into vendor master${Math.max(vendorJob?.skippedRecords || 0, skippedDuplicateVendors.length) > 0
                        ? formatString(UI_STRINGS.vendorPoIngestion.vendorMaster.duplicatesSummaryInline, {
                          count: Math.max(vendorJob?.skippedRecords || 0, skippedDuplicateVendors.length),
                        })
                        : ''
                      }`}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                  <button
                    type="button"
                    onClick={() => vendorFileInputRef.current?.click()}
                    className="btn btn-secondary btn-sm font-bold text-xs flex items-center gap-1.5 border-slate-300 dark:border-gray-700 text-slate-700 dark:text-gray-200 hover:bg-slate-100 dark:hover:bg-gray-800"
                    title="Replace or upload a different Vendor Master file"
                  >
                    <UploadCloud size={13} /> Choose Another File
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      clearVendorMasterData();
                      setVendorJob(null);
                    }}
                    className="btn btn-secondary btn-sm font-bold text-xs text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border-rose-200 dark:border-rose-900/50 flex items-center gap-1.5"
                    title="Clear uploaded Vendor Master file"
                  >
                    <Trash2 size={13} /> Clear
                  </button>
                </div>
              </div>
                );
              })()
            ) : (
              <div
                onClick={() => vendorFileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingVendor(true);
                }}
                onDragLeave={() => setIsDraggingVendor(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingVendor(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) handleVendorFileUpload(file);
                }}
                className={`border-2 border-dashed rounded-2xl p-6 text-center transition-all cursor-pointer group ${isDraggingVendor
                  ? 'border-indigo-600 bg-indigo-100/70 dark:bg-indigo-900/50 scale-[1.01]'
                  : 'border-indigo-300 dark:border-indigo-500/50 hover:border-indigo-600 bg-indigo-50/40 dark:bg-indigo-950/20 hover:bg-indigo-50/80'
                  }`}
              >
                <div className="w-10 h-10 rounded-xl bg-indigo-100 dark:bg-indigo-600/20 flex items-center justify-center mx-auto text-indigo-600 dark:text-indigo-400 group-hover:scale-110 transition-transform">
                  <UploadCloud size={20} />
                </div>
                <div className="text-xs font-bold text-slate-800 dark:text-white mt-2">
                  {isParsingVendor || vendorJob?.status === 'PROCESSING'
                    ? 'Streaming and Processing Vendor Records in Background...'
                    : 'Click to browse or drag & drop Vendor Master (.xlsx, .csv, .xls)'}
                </div>
                <div className="mt-2 flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      vendorFileInputRef.current?.click();
                    }}
                    className="btn btn-primary btn-xs font-bold text-[10px] inline-flex items-center gap-1 shadow-xs"
                  >
                    <UploadCloud size={11} /> Browse File
                  </button>
                  <span className="text-[10px] text-slate-400">Supported formats: .xlsx, .csv, .xls (Max 10MB)</span>
                </div>
              </div>
            )}

            {/* Table of Stored Vendor Master or Empty State */}
            {storedVendors.length > 0 ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] uppercase font-bold text-slate-400 block">
                      {isEditingVendorTable ? 'Editing Vendor Master Records' : 'Stored Vendor Master Records'} ({storedVendors.length.toLocaleString('en-IN')} Suppliers):
                    </span>
                    {isEditingVendorTable && (
                      <span className="text-[10px] font-semibold text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/70 border border-amber-200 dark:border-amber-800/50 px-2 py-0.5 rounded-full flex items-center gap-1">
                        <Sparkles size={10} /> Edit Mode Active
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {isEditingVendorTable ? (
                      <>
                        <button
                          type="button"
                          onClick={handleAddVendorRow}
                          className="btn btn-secondary btn-xs font-bold text-[10px] flex items-center gap-1"
                        >
                          <Plus size={11} /> Add Vendor Row
                        </button>
                        <button
                          type="button"
                          onClick={() => setIsEditingVendorTable(false)}
                          className="btn btn-primary btn-xs font-bold text-[10px] flex items-center gap-1 shadow-xs"
                        >
                          <Check size={11} /> Done Editing
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleRecheckVendorData()}
                          disabled={isRecheckingVendorData}
                          className="btn btn-primary btn-xs font-bold text-[10px] flex items-center gap-1 shadow-xs disabled:opacity-50"
                        >
                          <RefreshCw size={11} className={isRecheckingVendorData ? 'animate-spin' : ''} /> {isRecheckingVendorData ? 'Rechecking...' : 'Recheck Data'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setIsEditingVendorTable(true)}
                          className="btn btn-secondary btn-xs font-bold text-[10px] flex items-center gap-1 shadow-xs border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/50"
                        >
                          <Pencil size={11} /> Edit Data
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {isEditingVendorTable ? (
                  /* EDITABLE MODE TABLE */
                  <div className="border border-indigo-200 dark:border-indigo-800 rounded-xl overflow-hidden max-h-96 overflow-y-auto overflow-x-auto text-xs bg-white dark:bg-gray-900 shadow-inner ring-1 ring-indigo-500/20">
                    <table className="w-full text-left border-collapse min-w-[960px]">
                      <thead className="bg-indigo-50/70 dark:bg-gray-800 text-[10px] uppercase font-bold text-indigo-900 dark:text-gray-300 sticky top-0 z-10">
                        <tr>
                          <th className="p-2 w-28">Vendor Code</th>
                          <th className="p-2 min-w-[140px]">Company Name *</th>
                          <th className="p-2 min-w-[120px]">Contact Person</th>
                          <th className="p-2 min-w-[140px]">Email Address</th>
                          <th className="p-2 min-w-[110px]">Phone</th>
                          <th className="p-2 min-w-[120px]">GSTIN</th>
                          <th className="p-2 min-w-[140px]">Address / Location</th>
                          <th className="p-2 min-w-[110px]">Rating</th>
                          <th className="p-2 w-10 text-center">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                        {storedVendors.slice(0, vendorPreviewLimit).map((v) => {
                          const rowErrors = getVendorRowErrors(v);
                          const hasErrors = rowErrors.length > 0;
                          const isNameInvalid = !v.companyName || v.companyName.trim() === '';
                          const isEmailInvalid = Boolean(v.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email.trim()));
                          const isPhoneInvalid = Boolean(v.phone && v.phone.trim() !== '' && !isValidVendorMobile(v.phone));
                          const isGstinInvalid = Boolean(v.gstNumber && v.gstNumber.trim() !== '' && !validateGstin(v.gstNumber.trim().toUpperCase()).isValid);
                          const gstinValidationError = v.gstNumber && v.gstNumber.trim() !== ''
                            ? validateGstin(v.gstNumber.trim().toUpperCase()).error
                            : null;

                          return (
                            <tr
                              key={v.id}
                              className={`transition-colors ${hasErrors
                                ? 'bg-rose-50/50 dark:bg-rose-950/20'
                                : 'hover:bg-indigo-50/30 dark:hover:bg-gray-800/50'
                                } group`}
                            >
                              <td className="p-1.5 align-top">
                                <input
                                  type="text"
                                  value={v.vendorCode || ''}
                                  onChange={(e) => handleUpdateVendorField(v.id, 'vendorCode', e.target.value)}
                                  placeholder="VND-CODE"
                                  className="w-full font-mono text-[10px] font-bold px-1.5 py-1 rounded bg-slate-50 dark:bg-gray-800/80 border border-slate-200 dark:border-gray-700 text-slate-700 dark:text-gray-300 focus:border-indigo-500 focus:bg-white dark:focus:bg-gray-900 focus:outline-none transition-all"
                                />
                              </td>
                              <td className="p-1.5 align-top">
                                <input
                                  type="text"
                                  value={v.companyName || ''}
                                  onChange={(e) => handleUpdateVendorField(v.id, 'companyName', e.target.value)}
                                  placeholder="Company name"
                                  className={`w-full font-bold text-xs px-1.5 py-1 rounded focus:outline-none transition-all ${isNameInvalid
                                    ? 'border border-rose-400 bg-rose-50/70 dark:bg-rose-950/40 text-rose-900 dark:text-rose-100 focus:border-rose-500'
                                    : 'border border-slate-200 dark:border-gray-700 bg-slate-50 dark:bg-gray-800/80 text-slate-900 dark:text-white focus:border-indigo-500 focus:bg-white dark:focus:bg-gray-900'
                                    }`}
                                />
                                {isNameInvalid && (
                                  <span className="text-[9px] text-rose-600 dark:text-rose-400 font-bold block mt-0.5">Required</span>
                                )}
                              </td>
                              <td className="p-1.5 align-top">
                                <input
                                  type="text"
                                  value={v.contactPerson || ''}
                                  onChange={(e) => handleUpdateVendorField(v.id, 'contactPerson', e.target.value)}
                                  placeholder="Contact Name"
                                  className="w-full text-[10px] px-1.5 py-1 rounded bg-slate-50 dark:bg-gray-800/80 border border-slate-200 dark:border-gray-700 text-slate-700 dark:text-gray-300 focus:border-indigo-500 focus:bg-white dark:focus:bg-gray-900 focus:outline-none transition-all"
                                />
                              </td>
                              <td className="p-1.5 align-top">
                                <input
                                  type="email"
                                  value={v.email || ''}
                                  onChange={(e) => handleUpdateVendorField(v.id, 'email', e.target.value)}
                                  placeholder="email@domain.com"
                                  className={`w-full font-mono text-[10px] font-semibold px-1.5 py-1 rounded focus:outline-none transition-all ${isEmailInvalid
                                    ? 'border border-rose-400 bg-rose-50/70 dark:bg-rose-950/40 text-rose-900 dark:text-rose-100 focus:border-rose-500'
                                    : 'border border-slate-200 dark:border-gray-700 bg-slate-50 dark:bg-gray-800/80 text-indigo-600 dark:text-indigo-400 focus:border-indigo-500 focus:bg-white dark:focus:bg-gray-900'
                                    }`}
                                />
                                {isEmailInvalid && (
                                  <span className="text-[9px] text-rose-600 dark:text-rose-400 font-bold block mt-0.5">
                                    Invalid Email
                                  </span>
                                )}
                              </td>
                              <td className="p-1.5 align-top">
                                <input
                                  type="text"
                                  value={v.phone || ''}
                                  onChange={(e) => handleUpdateVendorField(v.id, 'phone', e.target.value)}
                                  onBlur={(e) => {
                                    const parsed = parseVendorMobile(e.target.value);
                                    if (parsed.isValid && parsed.nationalNumber) {
                                      handleUpdateVendorField(v.id, 'phone', `+91 ${parsed.nationalNumber}`);
                                    }
                                  }}
                                  placeholder="+91 Phone"
                                  className={`w-full text-[10px] px-1.5 py-1 rounded focus:outline-none transition-all ${isPhoneInvalid
                                    ? 'border border-rose-400 bg-rose-50/70 dark:bg-rose-950/40 text-rose-900 dark:text-rose-100 focus:border-rose-500'
                                    : 'border border-slate-200 dark:border-gray-700 bg-slate-50 dark:bg-gray-800/80 text-slate-500 dark:text-gray-400 focus:border-indigo-500 focus:bg-white dark:focus:bg-gray-900'
                                    }`}
                                />
                                {isPhoneInvalid && (
                                  <span className="text-[9px] text-rose-600 dark:text-rose-400 font-bold block mt-0.5">Must be 10 numeric digits</span>
                                )}
                              </td>
                              <td className="p-1.5 align-top">
                                <input
                                  type="text"
                                  value={v.gstNumber || ''}
                                  onChange={(e) => handleUpdateVendorField(v.id, 'gstNumber', e.target.value.toUpperCase())}
                                  placeholder="GSTIN"
                                  className={`w-full font-mono text-[10px] font-bold px-1.5 py-1 rounded focus:outline-none transition-all uppercase ${isGstinInvalid
                                    ? 'border border-rose-400 bg-rose-50/70 dark:bg-rose-950/40 text-rose-900 dark:text-rose-100 focus:border-rose-500'
                                    : 'border border-slate-200 dark:border-gray-700 bg-slate-50 dark:bg-gray-800/80 text-slate-700 dark:text-gray-200 focus:border-indigo-500 focus:bg-white dark:focus:bg-gray-900'
                                    }`}
                                />
                                {isGstinInvalid && (
                                  <span className="text-[9px] text-rose-600 dark:text-rose-400 font-bold block mt-0.5">
                                    {gstinValidationError || 'Invalid GSTIN'}
                                  </span>
                                )}
                              </td>
                              <td className="p-1.5 align-top">
                                <input
                                  type="text"
                                  value={v.address || ''}
                                  onChange={(e) => handleUpdateVendorField(v.id, 'address', e.target.value)}
                                  placeholder="City, State / Address"
                                  className="w-full text-[10px] px-1.5 py-1 rounded bg-slate-50 dark:bg-gray-800/80 border border-slate-200 dark:border-gray-700 text-slate-500 dark:text-gray-400 focus:border-indigo-500 focus:bg-white dark:focus:bg-gray-900 focus:outline-none transition-all"
                                />
                              </td>
                              <td className="p-1.5 align-top">
                                <div className="flex items-center gap-1.5">
                                  <input
                                    type="number"
                                    min="0"
                                    max="100"
                                    value={v.vendorRatingScore !== undefined ? v.vendorRatingScore : ''}
                                    onChange={(e) => {
                                      const raw = e.target.value.trim();
                                      handleUpdateVendorField(
                                        v.id,
                                        'vendorRatingScore',
                                        raw === '' ? undefined : Math.min(100, Math.max(0, Math.round(Number(raw))))
                                      );
                                    }}
                                    placeholder="0-100"
                                    className="w-16 text-center font-bold text-xs px-2 py-1 rounded bg-amber-50/80 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-400 placeholder:text-amber-400/60 focus:border-amber-500 focus:outline-none transition-all [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                  />
                                  <span className="text-[10px] text-slate-400 font-bold shrink-0">/100</span>
                                </div>
                              </td>
                              <td className="p-1.5 align-top text-center">
                                <button
                                  type="button"
                                  onClick={() => handleDeleteVendorRow(v.id)}
                                  className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50 transition-all opacity-70 group-hover:opacity-100"
                                  title={`Delete ${v.companyName || 'Row'}`}
                                >
                                  <Trash2 size={13} />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  /* DEFAULT READ-ONLY TABLE WITH ALL DISTINCT COLUMNS */
                  <div className="border border-slate-200 dark:border-gray-800 rounded-xl overflow-hidden max-h-96 overflow-y-auto overflow-x-auto text-xs bg-white dark:bg-gray-900/60 shadow-xs">
                    <table className="w-full text-left border-collapse min-w-[960px]">
                      <thead className="bg-slate-100 dark:bg-gray-800 text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400 sticky top-0 z-10">
                        <tr>
                          <th className="p-2.5">Vendor Code</th>
                          <th className="p-2.5">Company Name</th>
                          <th className="p-2.5">Contact Person</th>
                          <th className="p-2.5">Email Address</th>
                          <th className="p-2.5">Phone Number</th>
                          <th className="p-2.5">GSTIN</th>
                          <th className="p-2.5">Address / Location</th>
                          <th className="p-2.5">Rating (0-100)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                        {storedVendors.slice(0, vendorPreviewLimit).map((v) => {
                          const rowErrors = getVendorRowErrors(v);
                          const hasErrors = rowErrors.length > 0;
                          const isNameInvalid = !v.companyName || v.companyName.trim() === '';
                          const isEmailInvalid = Boolean(v.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email.trim()));
                          const isPhoneInvalid = Boolean(v.phone && v.phone.trim() !== '' && !isValidVendorMobile(v.phone));
                          const isGstinInvalid = Boolean(v.gstNumber && v.gstNumber.trim() !== '' && !validateGstin(v.gstNumber.trim().toUpperCase()).isValid);
                          const gstinValidationError = v.gstNumber && v.gstNumber.trim() !== ''
                            ? validateGstin(v.gstNumber.trim().toUpperCase()).error
                            : null;

                          return (
                            <tr
                              key={v.id}
                              className={`transition-colors ${hasErrors
                                ? 'bg-rose-50/70 dark:bg-rose-950/30 border-l-4 border-l-rose-500'
                                : 'hover:bg-slate-50 dark:hover:bg-gray-800/40'
                                }`}
                            >
                              <td className="p-2.5 font-mono text-[10px] text-slate-500 max-w-[100px] truncate" title={v.vendorCode || '1'}>
                                {v.vendorCode || '1'}
                              </td>
                              <td className="p-2.5 font-bold text-slate-800 dark:text-white max-w-[180px]">
                                {isNameInvalid ? (
                                  <span className="text-rose-600 dark:text-rose-400 font-bold inline-flex items-center gap-1">
                                    <AlertCircle size={11} /> Required
                                  </span>
                                ) : (
                                  <span className="truncate block" title={v.companyName}>
                                    {v.companyName}
                                  </span>
                                )}
                              </td>
                              <td className="p-2.5 text-slate-700 dark:text-gray-300 font-medium max-w-[140px]">
                                <span className="truncate block" title={v.contactPerson || undefined}>
                                  {v.contactPerson || '—'}
                                </span>
                              </td>
                              <td className="p-2.5 font-mono text-[11px] max-w-[180px]">
                                {isEmailInvalid ? (
                                  <span className="text-rose-600 dark:text-rose-400 font-bold inline-flex items-center gap-1">
                                    <AlertCircle size={11} /> Invalid Email
                                  </span>
                                ) : (
                                  <span className="text-indigo-600 dark:text-indigo-400 font-semibold truncate block" title={v.email || undefined}>
                                    {v.email || '—'}
                                  </span>
                                )}
                              </td>
                              <td className="p-2.5 font-mono text-[11px] max-w-[130px]">
                                {isPhoneInvalid ? (
                                  <span className="text-rose-600 dark:text-rose-400 font-bold inline-flex items-center gap-1">
                                    <AlertCircle size={11} /> Invalid Mobile ({v.phone})
                                  </span>
                                ) : (
                                  <span className="text-slate-600 dark:text-gray-400 truncate block" title={v.phone || undefined}>
                                    {v.phone || '—'}
                                  </span>
                                )}
                              </td>
                              <td className="p-2.5 font-mono text-[10px] text-slate-700 dark:text-gray-200 font-bold max-w-[130px]">
                                {isGstinInvalid ? (
                                  <span className="text-rose-600 dark:text-rose-400 font-bold inline-flex items-center gap-1" title={gstinValidationError || 'Invalid GSTIN'}>
                                    <AlertCircle size={11} /> Invalid GSTIN ({v.gstNumber})
                                  </span>
                                ) : (
                                  <span className="truncate block" title={v.gstNumber || undefined}>
                                    {v.gstNumber || '—'}
                                  </span>
                                )}
                              </td>
                              <td className="p-2.5 text-slate-600 dark:text-gray-400 text-[11px] max-w-[200px]">
                                <span className="truncate block" title={v.address || undefined}>
                                  {v.address || '—'}
                                </span>
                              </td>
                              <td className="p-2.5 font-bold">
                                {v.vendorRatingScore !== undefined && v.vendorRatingScore !== null ? (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-400 border border-amber-200 dark:border-amber-800">
                                    <Star size={11} className="fill-amber-400 text-amber-500" /> {v.vendorRatingScore}/100
                                  </span>
                                ) : (
                                  <span className="text-slate-400 text-[10px]">Optional (N/A)</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* Vendor Master Pagination / Show More Bar */}
                {storedVendors.length > 50 && (
                  <div className="flex items-center justify-between p-2.5 bg-slate-50 dark:bg-gray-800/60 rounded-xl border border-slate-200 dark:border-gray-800 text-xs flex-wrap gap-2">
                    <span className="text-[11px] text-slate-600 dark:text-gray-300 font-medium">
                      Showing <strong>1 – {Math.min(vendorPreviewLimit, storedVendors.length).toLocaleString('en-IN')}</strong> of <strong>{storedVendors.length.toLocaleString('en-IN')}</strong> suppliers
                    </span>
                    <div className="flex items-center gap-2">
                      {vendorPreviewLimit < storedVendors.length && (
                        <button
                          type="button"
                          onClick={() => setVendorPreviewLimit((prev) => Math.min(prev + 50, storedVendors.length))}
                          className="btn btn-secondary btn-xs font-bold text-[11px] flex items-center gap-1 hover:border-indigo-400"
                        >
                          <ChevronDown size={12} /> Show More (+50)
                        </button>
                      )}
                      {vendorPreviewLimit < Math.min(500, storedVendors.length) && (
                        <button
                          type="button"
                          onClick={() => setVendorPreviewLimit(Math.min(500, storedVendors.length))}
                          className="btn btn-secondary btn-xs font-bold text-[11px] text-indigo-600 dark:text-indigo-400 hover:border-indigo-400"
                        >
                          Show All (up to 500)
                        </button>
                      )}
                      {vendorPreviewLimit > 50 && (
                        <button
                          type="button"
                          onClick={() => setVendorPreviewLimit(50)}
                          className="text-[11px] text-slate-400 hover:text-slate-600 underline font-medium px-1"
                        >
                          Collapse to 50
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="p-6 text-center text-slate-500 border border-dashed border-slate-200 dark:border-gray-800 rounded-xl bg-slate-50/50 dark:bg-gray-950/40 space-y-2">
                <FileSpreadsheet className="mx-auto text-slate-400" size={24} />
                <p className="text-xs font-semibold text-slate-700 dark:text-gray-300">
                  No Vendor Master file selected
                </p>
                <p className="text-[11px] text-slate-400 max-w-sm mx-auto">
                  Upload your vendor master spreadsheet (.xlsx, .csv, .xls) or manually add suppliers to the table.
                </p>
                <button
                  type="button"
                  onClick={handleAddVendorRow}
                  className="btn btn-secondary btn-xs font-bold text-[11px] inline-flex items-center gap-1 mt-1"
                >
                  <Plus size={12} /> Add Vendor Manually
                </button>
              </div>
            )}

            <div className="flex items-center justify-between pt-4 border-t border-slate-100 dark:border-gray-800">
              <button type="button" onClick={() => navigateToStep(1)} className="btn btn-secondary btn-sm">
                Back to Period
              </button>
              <button
                type="button"
                disabled={!canProceedToPoDump}
                onClick={() => navigateToStep(3)}
                className="btn btn-primary font-bold text-xs py-2.5 px-5 flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Proceed to File 2: PO Dump <ArrowRight size={14} />
              </button>
            </div>
          </div>
        )}

        {/* STEP 3: FILE 2 — PO PURCHASE DATA INGESTION */}
        {step === 3 && (
          <div className="space-y-4 animate-fade-in">
            {/* Hidden native file input */}
            <input
              type="file"
              ref={poFileInputRef}
              className="hidden"
              accept=".xlsx,.xls,.csv,.tsv,.txt"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) handlePODataFileUpload(file);
              }}
            />

            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                  Step 3: Upload File 2 — Historical PO Purchase Dump
                </h3>
                <span className="badge badge-purple font-bold text-[10px]">
                  {selectedPeriod === '1_year' ? '1 Year' : selectedPeriod === '2_years' ? '2 Years' : '3 Years'}
                </span>
              </div>
            </div>

            {/* Single-line Simplified PO Dump Info & Download Banner */}
            <div className="p-3.5 rounded-2xl border border-purple-200 dark:border-purple-900/60 bg-gradient-to-r from-purple-50/70 via-indigo-50/30 to-blue-50/70 dark:from-purple-950/40 dark:via-indigo-950/20 dark:to-blue-950/40 flex items-center justify-between gap-3 shadow-xs">
              <div className="flex items-center gap-2 min-w-0">
                <span className="badge badge-purple font-bold text-[10px] shrink-0">{UI_STRINGS.vendorPoIngestion.poDump.requiredBadge}</span>
                <span className="text-xs text-slate-700 dark:text-gray-300 font-medium">
                  {UI_STRINGS.vendorPoIngestion.poDump.requiredColumnsBanner}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleDownloadPoDataExcel}
                  className="btn btn-secondary btn-sm font-bold inline-flex items-center gap-1.5 shadow-xs"
                >
                  <Download size={13} /> Download PO Dump Template (.xlsx)
                </button>
                <button
                  type="button"
                  onClick={resetPoUpload}
                  className="text-[11px] text-slate-500 hover:text-slate-700 dark:text-gray-400 dark:hover:text-gray-200 underline font-medium"
                >
                  Reset Template
                </button>
              </div>
            </div>

            {/* Failure of the AI category job, with the server's reason */}
            {(aiJob?.status === 'FAILED' || (aiJob?.failedRecords ?? 0) > 0) && (
              <div
                data-testid="ai-job-error-banner"
                className="p-3.5 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 shadow-xs"
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <AlertCircle className="text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" size={16} />
                  <div className="flex-1 min-w-0">
                    <p className="font-bold text-rose-900 dark:text-rose-100">{UI_STRINGS.vendorPoIngestion.aiCategory.failedTitle}</p>
                    <p className="mt-0.5 text-[11px] leading-relaxed">
                      {aiJob?.errorMessage || UI_STRINGS.vendorPoIngestion.aiCategory.genericFailure}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                  <button
                    type="button"
                    onClick={handleSimulatePOJoin}
                    disabled={isProcessingPOJoin || isAiRunning}
                    className="btn btn-rose btn-xs font-bold px-3 py-1.5"
                  >
                    Retry AI Match
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setApiJoinedVendors(computeJoinedRecords());
                      setStep(4);
                    }}
                    className="btn btn-secondary btn-xs font-bold px-3 py-1.5 text-slate-700 dark:text-gray-200"
                  >
                    Skip to Step 4
                  </button>
                </div>
              </div>
            )}

            {/* Progress Card when PO upload is active or completed */}
            {poJob && (
              <IngestionProgressCard job={poJob} title="PO Dump" unit="PO records" />
            )}

            {/* Progress of the AI category job, read from the server while it runs */}
            {hasPoDump && aiJob && (
              <IngestionProgressCard
                job={aiJob}
                title={UI_STRINGS.vendorPoIngestion.aiCategory.progressTitle}
                unit={UI_STRINGS.vendorPoIngestion.aiCategory.progressUnit}
              />
            )}

            {/* Skipped Duplicate PO Records Warning Banner & Table */}
            {skippedDuplicatePoRows.length > 0 && (
              <div
                data-testid="skipped-duplicate-pos-banner"
                className="p-4 rounded-2xl bg-amber-50/90 dark:bg-amber-950/35 border-2 border-amber-300 dark:border-amber-700/70 space-y-3 shadow-xs animate-fade-in"
              >
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <AlertTriangle className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" size={18} />
                    <div className="min-w-0">
                      <p className="text-xs font-black uppercase tracking-wider text-amber-900 dark:text-amber-200">
                        {formatString(UI_STRINGS.vendorPoIngestion.poDump.duplicatesSkippedBannerTitle, {
                          count: skippedDuplicatePoRows.length,
                          rowWord:
                            skippedDuplicatePoRows.length === 1
                              ? UI_STRINGS.vendorPoIngestion.poDump.duplicateRowSingular
                              : UI_STRINGS.vendorPoIngestion.poDump.duplicateRowPlural,
                        })}
                      </p>
                      <p className="text-[11px] text-amber-800/90 dark:text-amber-300/90 mt-0.5">
                        {UI_STRINGS.vendorPoIngestion.poDump.duplicatesSkippedBannerHint}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 flex-wrap">
                    <button
                      type="button"
                      onClick={() => downloadSkippedDuplicatePosCsv(skippedDuplicatePoRows)}
                      className="btn btn-secondary btn-xs text-[10px] font-bold flex items-center gap-1 border-amber-300 dark:border-amber-700 bg-white dark:bg-gray-900 text-amber-900 dark:text-amber-200"
                    >
                      <Download size={12} /> {UI_STRINGS.vendorPoIngestion.poDump.downloadDuplicatesCsv}
                    </button>
                    <button
                      type="button"
                      onClick={() => setSkippedDuplicatePoRows([])}
                      className="btn btn-secondary btn-xs text-[10px] font-bold border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-300"
                    >
                      {UI_STRINGS.vendorPoIngestion.poDump.dismissDuplicatesAction}
                    </button>
                  </div>
                </div>

                <div className="max-h-56 overflow-auto rounded-xl border border-amber-200/80 dark:border-amber-800/60 bg-white/90 dark:bg-gray-900/80">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead className="sticky top-0 bg-amber-100/80 dark:bg-amber-950/90 text-amber-900 dark:text-amber-200 uppercase text-[10px] font-bold">
                      <tr>
                        <th className="px-3 py-2">{UI_STRINGS.vendorPoIngestion.poDump.duplicateColumnRow}</th>
                        <th className="px-3 py-2">{UI_STRINGS.vendorPoIngestion.poDump.duplicateColumnPoNumber}</th>
                        <th className="px-3 py-2">{UI_STRINGS.vendorPoIngestion.poDump.duplicateColumnVendor}</th>
                        <th className="px-3 py-2">{UI_STRINGS.vendorPoIngestion.poDump.duplicateColumnItem}</th>
                        <th className="px-3 py-2">{UI_STRINGS.vendorPoIngestion.poDump.duplicateColumnSpecs}</th>
                        <th className="px-3 py-2">{UI_STRINGS.vendorPoIngestion.poDump.duplicateColumnReason}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-amber-100 dark:divide-amber-900/40">
                      {skippedDuplicatePoRows.map((dup, idx) => (
                        <tr
                          key={`po-dup-row-${dup.rowNumber}-${dup.poNumber || dup.vendorName}-${idx}`}
                          className="hover:bg-amber-50/50 dark:hover:bg-amber-950/20"
                        >
                          <td className="px-3 py-2 font-mono font-bold text-amber-800 dark:text-amber-300 whitespace-nowrap">
                            {dup.rowNumber > 0 ? `#${dup.rowNumber}` : '—'}
                          </td>
                          <td className="px-3 py-2 font-mono text-slate-700 dark:text-slate-300 whitespace-nowrap">
                            {dup.poNumber || '—'}
                          </td>
                          <td className="px-3 py-2 font-semibold text-slate-900 dark:text-slate-100">
                            {dup.vendorName}
                          </td>
                          <td className="px-3 py-2 text-slate-800 dark:text-slate-200">
                            {dup.itemDescription}
                          </td>
                          <td className="px-3 py-2 text-slate-600 dark:text-slate-400">
                            {dup.specification || '—'}
                          </td>
                          <td className="px-3 py-2 text-amber-800 dark:text-amber-300 font-medium">
                            {dup.reason}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Drag & Drop PO Dump Area or Uploaded State Banner */}
            {poLineItems.length > 0 ||
              (poJob?.status === 'COMPLETED' && ((poJob.importedRecords ?? 0) > 0 || poSkippedDisplayCount > 0)) ? (
              <div
                data-testid="po-dump-uploaded-card"
                className={`p-5 rounded-2xl border-2 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 shadow-sm animate-fade-in ${isPoAllDuplicatesCard
                  ? 'bg-amber-50/70 dark:bg-amber-950/30 border-amber-400/60 dark:border-amber-600/40'
                  : 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-500/40 dark:border-emerald-500/30'
                  }`}
              >
                <div className="flex items-center gap-3.5">
                  <div
                    className={`w-12 h-12 rounded-2xl border flex items-center justify-center shrink-0 shadow-sm ${isPoAllDuplicatesCard
                      ? 'bg-amber-500/20 text-amber-700 dark:text-amber-400 border-amber-500/30'
                      : 'bg-emerald-600/20 text-emerald-700 dark:text-emerald-400 border-emerald-500/30'
                      }`}
                  >
                    {isPoAllDuplicatesCard ? (
                      <AlertTriangle size={24} />
                    ) : (
                      <CheckCircle2 size={24} />
                    )}
                  </div>
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`text-xs font-black uppercase tracking-wider ${isPoAllDuplicatesCard
                          ? 'text-amber-900 dark:text-amber-300'
                          : 'text-emerald-800 dark:text-emerald-300'
                          }`}
                      >
                        {isPoAllDuplicatesCard
                          ? formatString(UI_STRINGS.vendorPoIngestion.poDump.allDuplicatesBannerTitle, {
                            count: poSkippedDisplayCount,
                          })
                          : 'PO Dump Uploaded Successfully'}
                      </span>
                      {poLineItems.length > 0 && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-200/60 dark:bg-emerald-900/60 text-emerald-900 dark:text-emerald-200 border border-emerald-400/40">
                          <Check size={10} /> Active
                        </span>
                      )}
                    </div>
                    <p className="text-sm font-black font-mono text-slate-900 dark:text-white">
                      {poDisplayFileName}
                    </p>
                    <p
                      className={`text-[11px] font-medium ${isPoAllDuplicatesCard
                        ? 'text-amber-800/90 dark:text-amber-300/90'
                        : 'text-emerald-800/80 dark:text-emerald-300/80'
                        }`}
                    >
                      {isPoAllDuplicatesCard
                        ? formatString(UI_STRINGS.vendorPoIngestion.poDump.allDuplicatesBannerHint, {
                          fileName: poDisplayFileName,
                        })
                        : `${(poJob?.importedRecords || poLineItems.length).toLocaleString('en-IN')} PO records loaded for period (${selectedPeriod === '1_year' ? '1 Year' : selectedPeriod === '2_years' ? '2 Years' : '3 Years'})${poSkippedDisplayCount > 0
                          ? formatString(UI_STRINGS.vendorPoIngestion.poDump.duplicatesSummaryInline, {
                            count: poSkippedDisplayCount,
                          })
                          : ''
                        }`}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                  <button
                    type="button"
                    onClick={() => poFileInputRef.current?.click()}
                    className="btn btn-secondary btn-sm font-bold text-xs flex items-center gap-1.5 border-slate-300 dark:border-gray-700 text-slate-700 dark:text-gray-200 hover:bg-slate-100 dark:hover:bg-gray-800"
                    title="Replace or upload a different PO Dump file"
                  >
                    <UploadCloud size={13} /> Choose Another File
                  </button>
                  <button
                    type="button"
                    onClick={resetPoUpload}
                    className="btn btn-secondary btn-sm font-bold text-xs text-slate-600 dark:text-gray-300 hover:bg-slate-100 dark:hover:bg-gray-800 border-slate-300 dark:border-gray-700 flex items-center gap-1.5"
                    title="Reset PO data"
                  >
                    <RotateCcw size={13} /> Reset
                  </button>
                </div>
              </div>
            ) : (
              <div
                onClick={() => poFileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingPo(true);
                }}
                onDragLeave={() => setIsDraggingPo(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingPo(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) handlePODataFileUpload(file);
                }}
                className={`border-2 border-dashed rounded-2xl p-6 text-center transition-all cursor-pointer group ${isDraggingPo
                  ? 'border-purple-600 bg-purple-100/70 dark:bg-purple-900/50 scale-[1.01]'
                  : 'border-purple-300 dark:border-purple-500/50 hover:border-purple-600 bg-purple-50/40 dark:bg-purple-950/20 hover:bg-purple-50/80'
                  }`}
              >
                <div className="w-10 h-10 rounded-xl bg-purple-100 dark:bg-purple-600/20 flex items-center justify-center mx-auto text-purple-600 dark:text-purple-400 group-hover:scale-110 transition-transform">
                  <FileSpreadsheet size={20} />
                </div>
                <div className="text-xs font-bold text-slate-800 dark:text-white mt-2">
                  {isParsingPo || poJob?.status === 'PROCESSING'
                    ? 'Streaming and Processing PO Dump Records in Background...'
                    : 'Click to browse or drag & drop PO Purchase Dump (.xlsx, .csv, .xls)'}
                </div>
                <div className="mt-2 flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      poFileInputRef.current?.click();
                    }}
                    className="btn btn-primary btn-xs font-bold text-[10px] inline-flex items-center gap-1 shadow-xs"
                  >
                    <UploadCloud size={11} /> Browse File
                  </button>
                  <span className="text-[10px] text-slate-400">Supported formats: .xlsx, .csv, .xls (Max 10MB)</span>
                </div>
              </div>
            )}

            {/* PO Line Items Preview */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[10px] uppercase font-bold text-slate-400 block">
                    PO Line Items Preview ({poLineItems.length.toLocaleString('en-IN')} Line Items):
                  </span>
                </div>
              </div>

              <div className="border border-slate-200 dark:border-gray-800 rounded-xl overflow-hidden max-h-56 overflow-y-auto overflow-x-auto text-xs bg-white dark:bg-gray-900/60 shadow-xs">
                <table className="w-full text-left border-collapse">
                  <thead className="bg-slate-100 dark:bg-gray-800 text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400 sticky top-0 z-10">
                    <tr>
                      <th className="p-2.5">{UI_STRINGS.vendorPoIngestion.poDump.fieldVendor}</th>
                      <th className="p-2.5">{UI_STRINGS.vendorPoIngestion.poDump.fieldDescription}</th>
                      <th className="p-2.5">{UI_STRINGS.vendorPoIngestion.poDump.fieldSpecsOptional}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-gray-800 bg-white dark:bg-gray-900/60">
                    {poLineItems.slice(0, poPreviewLimit).map((p) => (
                      <tr key={p.id} className="hover:bg-slate-50 dark:hover:bg-gray-800/40">
                        <td className="p-2.5 font-bold text-slate-800 dark:text-white max-w-[240px]">
                          <span className="truncate block" title={p.vendorIdentifier}>{p.vendorIdentifier}</span>
                        </td>
                        <td className="p-2.5 font-semibold text-slate-800 dark:text-gray-200 max-w-[320px]">
                          <span className="truncate block" title={p.itemName}>{p.itemName}</span>
                        </td>
                        <td className="p-2.5 text-slate-400 text-[10px] max-w-[260px]">
                          <span className="truncate block" title={p.specs || undefined}>{p.specs || '—'}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* PO Dump Pagination / Show More Bar */}
              {poLineItems.length > 50 && (
                <div className="flex items-center justify-between p-2.5 bg-slate-50 dark:bg-gray-800/60 rounded-xl border border-slate-200 dark:border-gray-800 text-xs flex-wrap gap-2">
                  <span className="text-[11px] text-slate-600 dark:text-gray-300 font-medium">
                    Showing <strong>1 – {Math.min(poPreviewLimit, poLineItems.length).toLocaleString('en-IN')}</strong> of <strong>{poLineItems.length.toLocaleString('en-IN')}</strong> PO line items
                  </span>
                  <div className="flex items-center gap-2">
                    {poPreviewLimit < poLineItems.length && (
                      <button
                        type="button"
                        onClick={() => setPoPreviewLimit((prev) => Math.min(prev + 50, poLineItems.length))}
                        className="btn btn-secondary btn-xs font-bold text-[11px] flex items-center gap-1 hover:border-purple-400"
                      >
                        <ChevronDown size={12} /> Show More (+50)
                      </button>
                    )}
                    {poPreviewLimit < Math.min(500, poLineItems.length) && (
                      <button
                        type="button"
                        onClick={() => setPoPreviewLimit(Math.min(500, poLineItems.length))}
                        className="btn btn-secondary btn-xs font-bold text-[11px] text-purple-600 dark:text-purple-400 hover:border-purple-400"
                      >
                        Show All (up to 500)
                      </button>
                    )}
                    {poPreviewLimit > 50 && (
                      <button
                        type="button"
                        onClick={() => setPoPreviewLimit(50)}
                        className="text-[11px] text-slate-400 hover:text-slate-600 underline font-medium px-1"
                      >
                        Collapse to 50
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between pt-4 border-t border-slate-100 dark:border-gray-800">
              <button type="button" onClick={() => navigateToStep(2)} className="btn btn-secondary btn-sm">
                Back to Vendor Master
              </button>
              <div className="flex items-center gap-2">
                {(aiJob?.status === 'FAILED' || (aiJob?.failedRecords ?? 0) > 0) && (
                  <button
                    type="button"
                    onClick={() => {
                      setApiJoinedVendors(computeJoinedRecords());
                      setStep(4);
                    }}
                    className="btn btn-secondary font-bold text-xs py-2.5 px-4 text-slate-700 dark:text-gray-200"
                  >
                    Continue to Step 4 (Self-Map Required)
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleSimulatePOJoin}
                  disabled={isProcessingPOJoin || isAiRunning}
                  className="btn btn-primary font-bold text-xs py-2.5 px-5 flex items-center gap-1.5 disabled:opacity-60"
                >
                  {isProcessingPOJoin || isAiRunning
                    ? UI_STRINGS.vendorPoIngestion.aiCategory.runningAction
                    : (aiJob?.status === 'FAILED' || (aiJob?.failedRecords ?? 0) > 0)
                      ? 'Retry AI Category Cross-Match'
                      : UI_STRINGS.vendorPoIngestion.aiCategory.runAction}{' '}
                  <ArrowRight size={14} />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* STEP 4: FINAL CONFIRMATION & TAILORED EMAIL PREVIEWS */}
        {step === 4 && (
          <div className="space-y-4 animate-fade-in">
            <div>
              <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                Step 4: Confirm Ingestion & Dispatch Tailored Onboarding Emails
              </h3>
              <p className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">
                The platform will dispatch tailored credentials and category notices based on PO correlation.
              </p>
            </div>

            {/* Dispatch Communication Information Boxes */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-left">
              <div
                data-testid="step4-mapped-vendors-info"
                className="p-3 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/50 flex items-start gap-2.5"
              >
                <Mail size={16} className="text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div>
                  <h4 className="text-xs font-extrabold text-emerald-800 dark:text-emerald-300">
                    {UI_STRINGS.vendorPoIngestion.dispatch.mappedVendorsInfoTitle}
                  </h4>
                  <p className="text-[11px] text-emerald-900/90 dark:text-emerald-200/90 mt-0.5 leading-relaxed">
                    {UI_STRINGS.vendorPoIngestion.dispatch.mappedVendorsInfoBody}
                  </p>
                </div>
              </div>
              <div
                data-testid="step4-unmapped-vendors-info"
                className="p-3 rounded-xl bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/50 flex items-start gap-2.5"
              >
                <AlertCircle size={16} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <h4 className="text-xs font-extrabold text-amber-800 dark:text-amber-300">
                    {UI_STRINGS.vendorPoIngestion.dispatch.unmappedVendorsInfoTitle}
                  </h4>
                  <p className="text-[11px] text-amber-900/90 dark:text-amber-200/90 mt-0.5 leading-relaxed">
                    {UI_STRINGS.vendorPoIngestion.dispatch.unmappedVendorsInfoBody}
                  </p>
                </div>
              </div>
            </div>

            {/* Upload & Mapping Reconciliation Trail (when duplicates were removed) */}
            {(vendorJob?.skippedRecords || skippedDuplicateVendors.length) > 0 && (
              <div
                data-testid="step4-reconciliation-banner"
                className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-800/70 border border-slate-200 dark:border-gray-700 flex flex-wrap items-center justify-between gap-2 text-[11px]"
              >
                <span className="font-semibold text-slate-700 dark:text-slate-200">
                  {UI_STRINGS.vendorPoIngestion.vendorMaster.reconciliationUploadedLabel}:{' '}
                  <strong>
                    {vendorJob?.uploadedRecords ||
                      joinedVendors.length + Math.max(vendorJob?.skippedRecords || 0, skippedDuplicateVendors.length)}
                  </strong>{' '}
                  &rarr; {UI_STRINGS.vendorPoIngestion.vendorMaster.reconciliationDuplicatesLabel}:{' '}
                  <strong className="text-amber-600 dark:text-amber-400">
                    {Math.max(vendorJob?.skippedRecords || 0, skippedDuplicateVendors.length)}
                  </strong>{' '}
                  &rarr; {UI_STRINGS.vendorPoIngestion.vendorMaster.reconciliationStoredLabel}:{' '}
                  <strong className="text-indigo-600 dark:text-indigo-400">{joinedVendors.length}</strong>{' '}
                  ({UI_STRINGS.vendorPoIngestion.vendorMaster.reconciliationPoMappedLabel}:{' '}
                  <strong className="text-emerald-600 dark:text-emerald-400">{mappedVendors.length}</strong> +{' '}
                  {UI_STRINGS.vendorPoIngestion.vendorMaster.reconciliationSelfMapLabel}:{' '}
                  <strong className="text-amber-600 dark:text-amber-400">{unmappedVendors.length}</strong>)
                </span>
                {skippedDuplicateVendors.length > 0 && (
                  <button
                    type="button"
                    onClick={() => downloadSkippedDuplicatesCsv(skippedDuplicateVendors)}
                    className="inline-flex items-center gap-1 text-[10px] font-bold text-amber-700 dark:text-amber-300 underline hover:no-underline"
                  >
                    <Download size={11} /> {UI_STRINGS.vendorPoIngestion.vendorMaster.downloadDuplicatesCsv}
                  </button>
                )}
              </div>
            )}

            {/* Ingestion Totals Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-center text-xs">
              <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-800 border border-slate-200 dark:border-gray-700">
                <span className="text-[10px] text-slate-400 block">Total Stored</span>
                <span className="font-black text-slate-900 dark:text-white text-sm">{joinedVendors.length} Vendors</span>
              </div>
              <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/50">
                <span className="text-[10px] text-emerald-600 dark:text-emerald-400 block">PO Mapped</span>
                <span className="font-black text-emerald-700 dark:text-emerald-300 text-sm">{mappedVendors.length} Suppliers</span>
              </div>
              <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/50">
                <span className="text-[10px] text-amber-600 dark:text-amber-400 block">Self-Map Required</span>
                <span className="font-black text-amber-700 dark:text-amber-300 text-sm">{unmappedVendors.length} Suppliers</span>
              </div>
            </div>

            {/* Submission Error Banner */}
            {submissionError && (
              <div
                data-testid="dispatch-submission-error-banner"
                className="p-4 rounded-2xl bg-rose-50/90 dark:bg-rose-950/50 border-2 border-rose-300 dark:border-rose-800/80 text-rose-900 dark:text-rose-200 flex items-start justify-between gap-3 animate-fade-in shadow-sm"
              >
                <div className="flex items-start gap-3">
                  <AlertCircle size={20} className="text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <h5 className="font-bold text-xs uppercase tracking-wide text-rose-800 dark:text-rose-300">
                      Ingestion &amp; Dispatch Error
                    </h5>
                    <p className="text-xs font-medium leading-relaxed">{submissionError}</p>
                    <p className="text-[11px] text-rose-700/80 dark:text-rose-400/80">
                      Please verify your file data, network, or server connection and retry.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSubmissionError(null)}
                  className="p-1 text-rose-400 hover:text-rose-600 rounded-lg shrink-0"
                  title="Dismiss error"
                >
                  <X size={16} />
                </button>
              </div>
            )}

            <div className="flex items-center justify-between pt-4 border-t border-slate-100 dark:border-gray-800">
              <button
                type="button"
                onClick={() => navigateToStep(3)}
                className="btn btn-secondary btn-sm"
                disabled={isConfirmingIngestion}
              >
                Back to PO Dump
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleConfirmFinalIngestion}
                  disabled={isConfirmingIngestion}
                  className="btn btn-primary font-bold text-xs py-3 px-6 shadow-lg shadow-indigo-600/30 flex items-center gap-2 disabled:opacity-60"
                >
                  <CheckCircle2 size={16} />{' '}
                  {isConfirmingIngestion ? 'PROCESSING...' : `[ COMPLETE SETUP & INGEST ${joinedVendors.length} VENDORS ]`}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
