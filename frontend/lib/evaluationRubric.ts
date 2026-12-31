import { VENDOR_EVALUATION_GATE_SCORE } from './constants';

export const FRONTEND_RUBRIC_VERSION = 'v1.0';
export const FRONTEND_THRESHOLD_CONFIG_VERSION = 'v1.0';

export const FRONTEND_EVALUATION_THRESHOLDS = {
  version: FRONTEND_THRESHOLD_CONFIG_VERSION,
  preferredMin: VENDOR_EVALUATION_GATE_SCORE, // 80
  conditionalMin: 65,
} as const;

export const ALLOWED_EVALUATION_EXTENSIONS = [
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.txt',
  '.csv',
  '.eml',
  '.msg',
] as const;

export const MAX_EVALUATION_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_INLINE_IMAGE_OCR_BYTES = 10 * 1024 * 1024;
export const MAX_EVALUATION_BATCH_FILES = 10;

export const MAX_MANUAL_REVIEW_UPLOAD_ATTEMPTS = 3;
export const VENDOR_MANUAL_REVIEW_RETRY_MESSAGE = 'Please check your document and upload it again.';
export const VENDOR_MANUAL_REVIEW_CM_HANDOFF_MESSAGE = 'This file will be reviewed by a Category Manager.';
export const MANUAL_REVIEW_ATTEMPTS_STORAGE_PREFIX = 'vendor_eval_manual_review_attempts:';

export interface VendorManualReviewCopyOptions {
  isVendorView?: boolean;
  isSubmitted?: boolean;
  attemptCount?: number;
}

export function buildManualReviewAttemptsStorageKey(vendorScopeKey: string): string {
  return `${MANUAL_REVIEW_ATTEMPTS_STORAGE_PREFIX}${String(vendorScopeKey || 'anonymous').trim().toLowerCase()}`;
}

export function readManualReviewAttempts(vendorScopeKey: string): Record<string, number> {
  if (!vendorScopeKey || typeof window === 'undefined' || !window.localStorage) {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(buildManualReviewAttemptsStorageKey(vendorScopeKey));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) clean[k] = Math.floor(n);
    }
    return clean;
  } catch {
    return {};
  }
}

export function writeManualReviewAttempts(
  vendorScopeKey: string,
  attempts: Record<string, number>
): void {
  if (!vendorScopeKey || typeof window === 'undefined' || !window.localStorage) {
    return;
  }
  try {
    const key = buildManualReviewAttemptsStorageKey(vendorScopeKey);
    if (Object.keys(attempts).length === 0) {
      window.localStorage.removeItem(key);
      return;
    }
    window.localStorage.setItem(key, JSON.stringify(attempts));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function getVendorManualReviewStatusLabel(options?: VendorManualReviewCopyOptions): string {
  if (!options?.isVendorView) {
    return EVALUATION_STATUS_LABELS.NEEDS_MANUAL_REVIEW;
  }
  const attempts = Math.max(0, Number(options.attemptCount) || 0);
  if (options.isSubmitted || attempts >= MAX_MANUAL_REVIEW_UPLOAD_ATTEMPTS) {
    return VENDOR_MANUAL_REVIEW_CM_HANDOFF_MESSAGE;
  }
  return VENDOR_MANUAL_REVIEW_RETRY_MESSAGE;
}

export function getVendorManualReviewTooltip(
  reasoning?: string | null,
  options?: VendorManualReviewCopyOptions
): string {
  const cleanReason = typeof reasoning === 'string' ? reasoning.trim() : '';
  if (!options?.isVendorView) {
    const label = EVALUATION_STATUS_LABELS.NEEDS_MANUAL_REVIEW;
    return cleanReason ? `${label}: ${cleanReason}` : label;
  }
  const attempts = Math.max(0, Number(options.attemptCount) || 0);
  if (options.isSubmitted || attempts >= MAX_MANUAL_REVIEW_UPLOAD_ATTEMPTS) {
    return cleanReason
      ? `${cleanReason} (${VENDOR_MANUAL_REVIEW_CM_HANDOFF_MESSAGE})`
      : VENDOR_MANUAL_REVIEW_CM_HANDOFF_MESSAGE;
  }
  const displayAttempt = Math.min(MAX_MANUAL_REVIEW_UPLOAD_ATTEMPTS, Math.max(1, attempts));
  const suffix = `(Attempt ${displayAttempt} of ${MAX_MANUAL_REVIEW_UPLOAD_ATTEMPTS}.)`;
  return cleanReason ? `${cleanReason} ${suffix}` : `${VENDOR_MANUAL_REVIEW_RETRY_MESSAGE} ${suffix}`;
}

export const EVALUATION_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'] as const;

export function validateEvaluationFilesPreFlight(files: File[]): {
  validFiles: File[];
  error: string | null;
  warning: string | null;
} {
  if (!Array.isArray(files) || files.length === 0) {
    return { validFiles: [], error: null, warning: null };
  }
  const allowedSet = new Set<string>(ALLOWED_EVALUATION_EXTENSIONS);
  const imageExtSet = new Set<string>(EVALUATION_IMAGE_EXTENSIONS);
  const validFiles: File[] = [];
  const rejectedErrors: string[] = [];

  for (const file of files) {
    const name = file.name || '';
    const dotIdx = name.lastIndexOf('.');
    const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : '';
    if (!ext || !allowedSet.has(ext)) {
      rejectedErrors.push(
        `Unsupported file format "${ext || name}". Allowed: ${ALLOWED_EVALUATION_EXTENSIONS.join(', ')}.`
      );
      continue;
    }
    if (file.size > MAX_EVALUATION_FILE_BYTES) {
      rejectedErrors.push(`File "${name}" exceeds the maximum allowed size of 25 MB.`);
      continue;
    }
    if (imageExtSet.has(ext) && file.size > MAX_INLINE_IMAGE_OCR_BYTES) {
      rejectedErrors.push(
        `Image "${name}" exceeds 10 MB — automated scan requires images under 10 MB. Please compress it or convert to PDF.`
      );
      continue;
    }
    validFiles.push(file);
  }

  return {
    validFiles,
    error: rejectedErrors.length > 0 ? rejectedErrors[0] : null,
    warning: null,
  };
}

export type EvidenceMatchStatus =
  | 'VERIFIED_MATCH'
  | 'NEGATION_OR_LOW_TIER'
  | 'EXPIRED_CERT'
  | 'CONFLICTING_DOCS'
  | 'NEEDS_REFERENCE_VALUE'
  | 'NOT_FOUND'
  | 'IRRELEVANT_DOCUMENT'
  | 'WRONG_DOCUMENT_TYPE'
  | 'IDENTITY_MISMATCH'
  | 'IDENTITY_UNVERIFIED'
  | 'EMPTY_FILE'
  | 'INVALID_PDF'
  | 'INVALID_IMAGE'
  | 'IMAGE_TOO_LARGE'
  | 'OCR_REQUIRED'
  | 'PARSE_ERROR'
  | 'UNVERIFIED_QUOTE'
  | 'NEEDS_MANUAL_REVIEW';

export const DEFAULT_RAW_SCORE_MAX = 5;
export const NOT_APPLICABLE_OPTION_VALUE = 'NA' as const;
export const NOT_APPLICABLE_OPTION_LABEL = 'Not Applicable (N/A)' as const;
export const NOT_APPLICABLE_TOOLTIP = 'Excluded from section & overall total (0 pts).' as const;
export const NOT_APPLICABLE_REMARK_PLACEHOLDER = 'Required: Explain why not applicable...' as const;
export const EVALUATION_REVIEW_UPDATED_EVENT = 'procucev:evaluation-review-updated' as const;

export type ResolvedAttachmentStatus = 'Verified' | 'Rejected' | 'Pending Review';

export function resolveAttachmentAuditState(
  item?: {
    attachmentVerified?: boolean;
    attachmentStatus?: string | null;
    remark_status?: string | null;
  } | null,
  reviewRec?: { remark_status?: string | null } | null
): {
  status: ResolvedAttachmentStatus;
  verified: boolean;
} {
  const remarkStatus = String(reviewRec?.remark_status || item?.remark_status || '').toUpperCase();
  if (remarkStatus === 'APPROVED') {
    return { status: 'Verified', verified: true };
  }
  if (remarkStatus === 'REJECTED') {
    return { status: 'Rejected', verified: false };
  }
  const explicitStatus = String(item?.attachmentStatus || '').trim();
  if (explicitStatus === 'Verified' || item?.attachmentVerified === true) {
    return { status: 'Verified', verified: true };
  }
  if (explicitStatus === 'Rejected') {
    return { status: 'Rejected', verified: false };
  }
  return { status: 'Pending Review', verified: false };
}

export function isNotApplicableSelection(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toUpperCase();
  return normalized === NOT_APPLICABLE_OPTION_VALUE || normalized === 'NOT_APPLICABLE' || normalized === 'N/A';
}

export interface RubricModuleMeta {
  id: string;
  key: string;
  name: string;
  weight: number;
  module_max_weight: number;
  applicable_max_weight: number;
  total_count: number;
  applicable_count: number;
}

export interface RubricMeta {
  rubric_version: string;
  total_count: number;
  applicable_count: number;
  overall_max_weight: number;
  applicable_max_weight: number;
  weights_sum_valid: boolean;
  modules: RubricModuleMeta[];
}

export interface CriterionEvidenceResult {
  ref_id: string;
  module: string;
  parameter?: string;
  max_weight?: number;
  raw_max?: number;
  module_max_weight?: number;
  effective_max_weight?: number;
  is_not_applicable?: boolean;
  compliance_status?: string;
  raw_score: number | null;
  evidence_raw_score?: number | null;
  effective_score?: number;
  capped_by_selection?: boolean;
  capped_note?: string | null;
  weighted_score: number;
  selected_option: string | null;
  extracted_value: string | null;
  match_status: EvidenceMatchStatus | 'NOT_APPLICABLE';
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  doc_authority: 'OFFICIAL_CERT_OR_GOV' | 'SIGNED_POLICY_OR_CONTRACT' | 'SELF_DECLARED_PROFILE' | null;
  document_id: string | null;
  filename: string | null;
  unit_type: string | null;
  unit_ref: string | null;
  evidence_quote: string | null;
  quote_verified: boolean;
  storage_available?: boolean;
  expiry_date: string | null;
  conflict_notes: string | null;
  reasoning: string;
  self_claimed_score: number | null;
  is_contradiction: boolean;
  override?: {
    overridden_score: number;
    overridden_by: string;
    override_reason: string;
    overridden_at: string;
  } | null;
}

export interface UploadedEvaluationDocument {
  doc_id?: string;
  document_id?: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  storage_provider?: string;
  storage_available: boolean;
  download_url?: string | null;
}

export interface SecurityFlagDetail {
  message: string;
  document_id: string | null;
  filename: string | null;
}

export interface EvaluationAnalysisRun {
  run_id: string;
  rubric_version: string;
  prompt_version: string;
  model_id: string;
  threshold_config_version: string;
  identity_status: 'MATCHED' | 'PARTIAL_MATCH' | 'MISMATCH' | 'NOT_FOUND_IN_DOC';
  identity_details?: {
    extracted_gstin?: string | null;
    extracted_pan?: string | null;
    notes?: string;
  } | null;
  has_ocr_required?: boolean;
  doc_types?: Record<string, string>;
  identity_by_doc_id?: Record<string, 'MATCHED' | 'PARTIAL_MATCH' | 'MISMATCH' | 'NOT_FOUND_IN_DOC'>;
  verified_overall_score: number;
  verified_earned_points?: number;
  overall_max_weight?: number;
  applicable_max_weight?: number;
  applicable_count?: number;
  total_count?: number;
  rubric_meta?: RubricMeta;
  indicator_score_found_only: number | null;
  evidence_coverage_pct: number;
  status: string;
  contradiction_count: number;
  conflict_count: number;
  security_flags: string[];
  security_flag_details?: SecurityFlagDetail[];
  manual_review_required: boolean;
  criteria_results?: CriterionEvidenceResult[];
  evidence?: CriterionEvidenceResult[];
  uploaded_documents?: UploadedEvaluationDocument[];
  overrides?: Record<string, {
    overridden_score: number;
    overridden_by: string;
    override_reason: string;
    overridden_at: string;
  }>;
}

export const EVALUATION_UI_LABELS = {
  summaryTitle: 'Document Check Summary',
  verifiedScore: 'Verified Score',
  indicatorFoundOnly: 'Avg. on Matched Files',
  evidenceCoverage: 'Proof Added',
  issuesFound: 'Issues Found',
  uploadedFiles: 'Uploaded Files',
  viewAllChecks: (count: number) => `View All Checks (${count})`,
  hideAllChecks: 'Hide All Checks',
  yourSelection: (pct: number) => `Your Selection: ${pct}% (not checked)`,
  waitingToCheck: 'Waiting to Check',
} as const;

export const EVALUATION_IDENTITY_LABELS: Record<string, string> = {
  MATCHED: 'Company Matched',
  PARTIAL_MATCH: 'Name Matched',
  MISMATCH: 'Wrong Company',
  NOT_FOUND_IN_DOC: 'Company Not Found in Files',
};

export const EVALUATION_STATUS_LABELS: Record<string, string> = {
  VERIFIED_MATCH: 'Verified',
  NOT_FOUND: 'No Proof Found',
  IRRELEVANT_DOCUMENT: 'Unrelated File',
  WRONG_DOCUMENT_TYPE: 'Wrong File Type',
  IDENTITY_MISMATCH: 'Wrong Company',
  IDENTITY_UNVERIFIED: 'Company Not Found',
  EMPTY_FILE: 'Empty File',
  INVALID_PDF: 'Broken PDF',
  INVALID_IMAGE: 'Invalid Image',
  IMAGE_TOO_LARGE: 'Image Too Large (>10 MB)',
  OCR_REQUIRED: 'No Readable Text',
  PARSE_ERROR: 'Could Not Read File',
  EXPIRED_CERT: 'Expired',
  NEGATION_OR_LOW_TIER: 'In Progress',
  UNVERIFIED_QUOTE: 'Proof Text Unclear',
  NEEDS_REFERENCE_VALUE: 'Needs Target Value',
  NEEDS_MANUAL_REVIEW: 'Needs Review',
  CONFLICTING_DOCS: 'Conflicting Files',
  NOT_APPLICABLE: 'Not Applicable (N/A)',
  PENDING: EVALUATION_UI_LABELS.waitingToCheck,
};

export function getIdentityDisplayLabel(status?: string | null): string {
  return (status && EVALUATION_IDENTITY_LABELS[status]) || EVALUATION_IDENTITY_LABELS.NOT_FOUND_IN_DOC;
}

export interface VerifiedMatchBadge {
  label: string;
  pct: number;
  isAmber: boolean;
  tooltip: string;
}

export interface CappedCriterionScore {
  evidenceRawScore: number | null;
  effectiveRawScore: number;
  effectiveWeightedScore: number;
  evidenceWeightedScore: number;
  isCapped: boolean;
  cappedNote: string | null;
}

function roundTwo(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function getCriterionRawMax(
  optionsOrRawMax?: Array<{ value?: number; score?: number }> | number | null
): number {
  if (typeof optionsOrRawMax === 'number' && Number.isFinite(optionsOrRawMax) && optionsOrRawMax > 0) {
    return optionsOrRawMax;
  }
  if (Array.isArray(optionsOrRawMax)) {
    let max = 0;
    for (const opt of optionsOrRawMax) {
      const v = Number(opt?.value ?? opt?.score);
      if (Number.isFinite(v) && v > max) max = v;
    }
    if (max > 0) return max;
  }
  return DEFAULT_RAW_SCORE_MAX;
}

export function computeWeightedPoints(
  rawScore: number | null | undefined,
  maxWeight: number | null | undefined,
  rawMax: number = DEFAULT_RAW_SCORE_MAX
): number {
  const max = Number(maxWeight ?? 0);
  const denom = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : DEFAULT_RAW_SCORE_MAX;
  if (rawScore === null || rawScore === undefined || !Number.isFinite(Number(rawScore)) || max <= 0) {
    return 0;
  }
  return roundTwo((Number(rawScore) / denom) * max);
}

export function formatPointsValue(value: number | null | undefined): string {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num) || num === 0) return '0';
  return roundTwo(num).toFixed(2);
}

export function formatCompactPoints(value: number | null | undefined): string {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num) || num === 0) return '0';
  return String(roundTwo(num));
}

export interface ScoreSummaryInput {
  maxWeight: number;
  earnedWeighted: number;
  selectedWeighted: number;
  isNotApplicable?: boolean;
  isVerified?: boolean;
  isAttached?: boolean;
}

export interface ModuleScoreSummary {
  totalMax: number;
  applicableMax: number;
  earned: number;
  selected: number;
  pct: number | null;
  selectedPct: number | null;
  applicableCount: number;
  totalCount: number;
}

/**
 * Fixed per-question weight with N/A denominator reduction.
 * Each applicable criterion keeps its exact maxWeight from the rubric registry.
 * Marking a criterion N/A subtracts its maxWeight from applicableMax.
 */
export function computeModuleScoreSummary(items: ScoreSummaryInput[]): ModuleScoreSummary {
  let totalMax = 0;
  let applicableMax = 0;
  let earned = 0;
  let selected = 0;
  let applicableCount = 0;

  for (const item of items) {
    const w = Number(item.maxWeight ?? 0);
    totalMax += w;
    if (item.isNotApplicable) continue;
    applicableMax += w;
    applicableCount += 1;
    earned += Number(item.earnedWeighted ?? 0);
    selected += Number(item.selectedWeighted ?? 0);
  }

  const rTotalMax = roundTwo(totalMax);
  const rApplicableMax = roundTwo(applicableMax);
  const rEarned = roundTwo(earned);
  const rSelected = roundTwo(selected);
  return {
    totalMax: rTotalMax,
    applicableMax: rApplicableMax,
    earned: rEarned,
    selected: rSelected,
    pct: rApplicableMax > 0 ? roundTwo((rEarned / rApplicableMax) * 100) : null,
    selectedPct: rApplicableMax > 0 ? roundTwo((rSelected / rApplicableMax) * 100) : null,
    applicableCount,
    totalCount: items.length,
  };
}

export interface OverallScoreSummary extends ModuleScoreSummary {
  verifiedCount: number;
  attachedApplicableCount: number;
  proofAdded: string;
}

export function computeOverallScoreSummary(items: ScoreSummaryInput[]): OverallScoreSummary {
  const base = computeModuleScoreSummary(items);
  let verifiedCount = 0;
  let attachedApplicableCount = 0;
  for (const item of items) {
    if (item.isNotApplicable) continue;
    if (item.isVerified) verifiedCount += 1;
    if (item.isAttached) attachedApplicableCount += 1;
  }
  return {
    ...base,
    verifiedCount,
    attachedApplicableCount,
    proofAdded: `${attachedApplicableCount}/${base.applicableCount}`,
  };
}

export function formatWeightedPoints(
  rawScore: number | null | undefined,
  maxWeight: number | null | undefined,
  rawMax: number = DEFAULT_RAW_SCORE_MAX
): string {
  return formatPointsValue(computeWeightedPoints(rawScore, maxWeight, rawMax));
}

export function formatWeightedPointsLabel(
  rawScore: number | null | undefined,
  maxWeight: number | null | undefined,
  rawMax: number = DEFAULT_RAW_SCORE_MAX
): string {
  const value = computeWeightedPoints(rawScore, maxWeight, rawMax);
  const formatted = formatPointsValue(value);
  return `${formatted} ${value === 1 ? 'pt' : 'pts'}`;
}


export function formatSelectionCapNote(
  effectiveWeighted: number,
  evidenceWeighted: number,
  maxWeight: number
): string {
  return `Capped at your selection: ${effectiveWeighted.toFixed(2)} / ${maxWeight.toFixed(2)} pts (document supports ${evidenceWeighted.toFixed(2)} / ${maxWeight.toFixed(2)} pts — update Compliance Option to claim higher).`;
}

export function computeCappedCriterionScore(params: {
  evidenceRawScore?: number | null;
  weightedScore?: number | null;
  maxWeight?: number | null;
  rawMax?: number | null;
  selfClaimedScore?: number | null;
  hasOverride?: boolean;
}): CappedCriterionScore {
  const max = Number(params.maxWeight ?? 0);
  const rawMax = getCriterionRawMax(params.rawMax);
  const rawEv =
    params.evidenceRawScore !== null && params.evidenceRawScore !== undefined && Number.isFinite(Number(params.evidenceRawScore))
      ? Number(params.evidenceRawScore)
      : null;
  const hasClaim =
    params.selfClaimedScore !== null && params.selfClaimedScore !== undefined && Number.isFinite(Number(params.selfClaimedScore));

  if (rawEv === null || max <= 0) {
    const fallbackWeighted = roundTwo(Number(params.weightedScore ?? 0));
    return {
      evidenceRawScore: rawEv,
      effectiveRawScore: rawEv ?? 0,
      effectiveWeightedScore: fallbackWeighted,
      evidenceWeightedScore: fallbackWeighted,
      isCapped: false,
      cappedNote: null,
    };
  }

  const evidenceWeighted = computeWeightedPoints(rawEv, max, rawMax);
  if (!params.hasOverride && hasClaim && rawEv > Number(params.selfClaimedScore)) {
    const effectiveRaw = Math.max(0, Math.min(rawEv, Number(params.selfClaimedScore)));
    const effectiveWeighted = computeWeightedPoints(effectiveRaw, max, rawMax);
    return {
      evidenceRawScore: rawEv,
      effectiveRawScore: effectiveRaw,
      effectiveWeightedScore: effectiveWeighted,
      evidenceWeightedScore: evidenceWeighted,
      isCapped: true,
      cappedNote: formatSelectionCapNote(effectiveWeighted, evidenceWeighted, max),
    };
  }

  return {
    evidenceRawScore: rawEv,
    effectiveRawScore: rawEv,
    effectiveWeightedScore: params.hasOverride ? roundTwo(Number(params.weightedScore ?? evidenceWeighted)) : evidenceWeighted,
    evidenceWeightedScore: evidenceWeighted,
    isCapped: false,
    cappedNote: null,
  };
}

export function formatEvidenceMismatchLabel(params: {
  selfClaimedScore?: number | null;
  rawScore?: number | null;
  maxWeight?: number | null;
  rawMax?: number | null;
  matchStatus?: string | null;
}): string {
  const max = Number(params.maxWeight ?? 0);
  const rawMax = getCriterionRawMax(params.rawMax);
  const hasSelf =
    params.selfClaimedScore !== null && params.selfClaimedScore !== undefined && Number.isFinite(Number(params.selfClaimedScore));
  const hasCheck =
    params.rawScore !== null && params.rawScore !== undefined && Number.isFinite(Number(params.rawScore));
  const selfText = hasSelf
    ? max > 0
      ? formatWeightedPointsLabel(params.selfClaimedScore, max, rawMax)
      : `${params.selfClaimedScore}/${rawMax}`
    : 'N/A';
  const checkText = hasCheck
    ? max > 0
      ? formatWeightedPointsLabel(params.rawScore, max, rawMax)
      : `${params.rawScore}/${rawMax}`
    : params.matchStatus === 'NEEDS_MANUAL_REVIEW'
    ? 'Unverified'
    : 'Pending';
  return `Mismatch (Your Selection: ${selfText} vs Check: ${checkText})`;
}

export const LEGACY_CRITERION_LABEL_ALIASES: Record<string, string> = {
  'ISO 9001:2015 Certification': 'ISO Certification',
  'Defect Rate (PPM History)': 'Defect Rate (%)',
};

export const LEGACY_OPTION_LABEL_ALIASES: Record<string, Record<string, string>> = {
  'M1-Q1': {
    '100% advance payment': '50-100% Advance Payment',
  },
  'M1-Q3': {
    'for destination only': 'FOR Destination Only (No Door Delivery)',
  },
  'M3-Q1': {
    'iso 9001:2015 verified upload': 'ISO Certification Verified Upload',
  },
  'M3-Q2': {
    '< 500 ppm defect rate': '< 0.05% Defect Rate',
    '500 - 1000 ppm': '0.05% - 0.1%',
    '> 1000 ppm': '> 0.1%',
  },
  'M5-Q1': {
    '>= 3x turnover': 'More than ₹5 Cr',
    '1.5x - 3x turnover': '₹1 Cr to ₹5 Cr',
    '< 1.5x turnover': 'Less than ₹1 Cr',
  },
};

export function normalizeLegacyCriterionLabel(label?: string | null): string {
  if (!label) return '';
  return LEGACY_CRITERION_LABEL_ALIASES[label.trim()] || label;
}

export function normalizeLegacyOptionLabel(refId: string, label?: string | null): string {
  if (!label) return '';
  const cleaned = label.replace(/\s*\([^)]*pts?[^)]*\)\s*$/i, '').trim().toLowerCase();
  return LEGACY_OPTION_LABEL_ALIASES[refId]?.[cleaned] || label;
}

export function resolveLegacyAdvanceOptionScore(
  refId: string,
  savedScore: number | undefined,
  selectedOptionLabel?: string | null
): number | undefined {
  if (refId === 'M1-Q1' && typeof selectedOptionLabel === 'string' && /100%\s*advance\s*payment/i.test(selectedOptionLabel)) {
    return 0;
  }
  return savedScore;
}


export function formatVerifiedMatchBadge(params: {
  weightedScore?: number | null;
  maxWeight?: number | null;
  rawMax?: number | null;
  rawScore?: number | null;
  evidenceRawScore?: number | null;
  selfClaimedScore?: number | null;
  isContradiction?: boolean;
  hasOverride?: boolean;
  cappedNote?: string | null;
}): VerifiedMatchBadge {
  const max = Number(params.maxWeight ?? 0);
  const rawMax = getCriterionRawMax(params.rawMax);
  const rawInput = params.evidenceRawScore ?? params.rawScore ?? null;
  const capped = computeCappedCriterionScore({
    evidenceRawScore: rawInput,
    weightedScore: params.weightedScore,
    maxWeight: max,
    rawMax,
    selfClaimedScore: params.selfClaimedScore,
    hasOverride: params.hasOverride,
  });
  const weighted = capped.isCapped ? capped.effectiveWeightedScore : Number(params.weightedScore ?? 0);
  const pct = max > 0 && weighted > 0 ? Math.max(0, Math.min(100, Math.round((weighted / max) * 100))) : 0;
  const isAmber = Boolean((capped.isCapped && weighted > 0) || (weighted > 0 && params.isContradiction && pct < 100));
  const rawDisplay = capped.isCapped ? capped.effectiveRawScore : params.rawScore;
  const rawStr = rawDisplay !== null && rawDisplay !== undefined ? `${rawDisplay}/${rawMax}` : 'N/A';
  const earnedStr = weighted.toFixed(2);
  const maxStr = max > 0 ? max.toFixed(2) : '0.00';
  const hasClaim = params.selfClaimedScore !== null && params.selfClaimedScore !== undefined;
  const activeCapNote = params.cappedNote || capped.cappedNote;
  const tooltip = activeCapNote
    ? activeCapNote
    : !params.isContradiction
    ? `Verified: ${rawStr} (${earnedStr} / ${maxStr} pts) · Matches your selection`
    : `Verified: ${rawStr} (${earnedStr} / ${maxStr} pts) · Your Selection: ${hasClaim ? `${params.selfClaimedScore}/${rawMax}` : 'N/A'}`;
  return {
    label: max > 0 && weighted > 0 ? `Verified · ${pct}% Match` : EVALUATION_STATUS_LABELS.VERIFIED_MATCH,
    pct,
    isAmber,
    tooltip,
  };
}

export const REQUIRED_EVIDENCE_UPLOAD_HINT =
  'Include related document data matching your company profile and clear supporting terms/values for each criterion.';

export const CRITERION_REQUIRED_DETAILS: Record<string, string> = {
  'M1-Q1': 'Include related document data matching your company profile and clear payment credit days/terms (e.g., Net 60, Net 30, Net 15, or advance % such as 30% or 100%).',
  'M1-Q2': 'Include related document data showing fixed-price contract validity period (e.g., 12 months) or variable pricing terms.',
  'M1-Q3': 'Include related document data specifying Incoterms / freight terms (DDP, FOR Destination (No Door Delivery), or Ex-Works).',
  'M1-Q4': 'Include related document data showing volume/tier discount percentages and qualifying order thresholds.',
  'M2-Q1': 'Include related document data with your BOQ specification compliance statement or deviation sheet.',
  'M2-Q2': 'Include related document data listing equipment/production lines (automated, CNC, robotic, or manual).',
  'M2-Q3': 'Include related document data for in-house R&D/testing lab capabilities and accreditation validity.',
  'M2-Q4': 'Include related document data showing support hours, SLA/response time, on-site/remote scope, and escalation contacts.',
  'M3-Q1': 'Include related document data showing ISO quality management certificate number, issuer, scope, and expiry date.',
  'M3-Q2': 'Include related document data with defect/rejection rate (% or PPM equivalent) and measurement period.',
  'M3-Q3': 'Include related document data specifying warranty duration (months/years) and coverage terms.',
  'M3-Q4': 'Include related document data detailing batch/lot traceability process (RFID, barcode, or manual logs).',
  'M4-Q1': 'Include related document data showing verified OTIF delivery percentage and reporting period.',
  'M4-Q2': 'Include related document data specifying standard manufacturing/dispatch lead time in days (SLA).',
  'M4-Q3': 'Include related document data showing installed vs. utilized production capacity percentage.',
  'M4-Q4': 'Include related document data for your active Business Continuity / Disaster Recovery plan and last drill date.',
  'M5-Q1': 'Include related document data showing audited annual turnover amount in INR (₹ Cr / Lakhs) and financial year.',
  'M5-Q2': 'Include related document data showing credit rating agency (CRISIL/ICRA/CARE), grade, and validity date.',
  'M5-Q3': 'Include related document data showing current assets, current liabilities, and current liquidity ratio (FY).',
  'M5-Q4': 'Include related document data containing a signed declaration of active or nil litigation/arbitration/NCLT claims.',
  'M6-Q1': 'Include related document data for statutory and regulatory registration compliance details.',
  'M6-Q2': 'Include related document data showing ISO 14001 / ISO 45001 certificate numbers, issuer, and expiry dates.',
  'M6-Q3': 'Include related document data containing a signed Anti-Bribery / Code of Conduct & Ethics policy with date.',
  'M6-Q4': 'Include related document data showing ISO 27001 certificate or GDPR/DPDP privacy policy and validity date.',
};

export function getCriterionRequiredDetails(refId: string): string {
  return CRITERION_REQUIRED_DETAILS[refId] || REQUIRED_EVIDENCE_UPLOAD_HINT;
}

export function formatRejectionReasonTooltip(
  matchStatus?: string | null,
  reasoning?: string | null,
  options?: VendorManualReviewCopyOptions
): string {
  if (matchStatus === 'NEEDS_MANUAL_REVIEW' && options?.isVendorView) {
    return getVendorManualReviewTooltip(reasoning, options);
  }
  const label = getEvidenceStatusLabel(matchStatus, options);
  const cleanReason = typeof reasoning === 'string' ? reasoning.trim() : '';
  return cleanReason ? `${label}: ${cleanReason}` : label;
}

export function formatComplianceOptionLabel(
  label: string,
  rawScore: number,
  maxWeight: number,
  rawMax: number = DEFAULT_RAW_SCORE_MAX
): string {
  const value = computeWeightedPoints(rawScore, maxWeight, rawMax);
  const formatted = formatPointsValue(value);
  const unit = value === 1 ? 'pt' : 'pts';
  return label.replace(
    /(\([^)]*?\b)\d+(?:\.\d+)?(\s*)pts?(?=\s*(?:[)-]|$))/i,
    `$1${formatted}$2${unit}`
  );
}

export function getEvidenceStatusLabel(
  matchStatus?: string | null,
  options?: VendorManualReviewCopyOptions
): string {
  if (matchStatus === 'NEEDS_MANUAL_REVIEW' && options?.isVendorView) {
    return getVendorManualReviewStatusLabel(options);
  }
  return (matchStatus && EVALUATION_STATUS_LABELS[matchStatus]) || EVALUATION_STATUS_LABELS.NOT_FOUND;
}

export function resolveFrontendQualificationStatus(score: number): string {
  if (score >= FRONTEND_EVALUATION_THRESHOLDS.preferredMin) {
    return 'PREFERRED ENTERPRISE SUPPLIER';
  }
  if (score >= FRONTEND_EVALUATION_THRESHOLDS.conditionalMin) {
    return 'CONDITIONAL / UNDER REVIEW';
  }
  return 'DISQUALIFIED SUPPLIER';
}
