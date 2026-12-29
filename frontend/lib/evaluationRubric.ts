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
  '.txt',
  '.csv',
  '.eml',
  '.msg',
] as const;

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
  | 'OCR_REQUIRED'
  | 'PARSE_ERROR'
  | 'UNVERIFIED_QUOTE'
  | 'NEEDS_MANUAL_REVIEW';

export interface CriterionEvidenceResult {
  ref_id: string;
  module: string;
  parameter?: string;
  max_weight?: number;
  raw_score: number | null;
  effective_score?: number;
  weighted_score: number;
  selected_option: string | null;
  extracted_value: string | null;
  match_status: EvidenceMatchStatus;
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
  OCR_REQUIRED: 'No Readable Text',
  PARSE_ERROR: 'Could Not Read File',
  EXPIRED_CERT: 'Expired',
  NEGATION_OR_LOW_TIER: 'In Progress',
  UNVERIFIED_QUOTE: 'Proof Text Unclear',
  NEEDS_REFERENCE_VALUE: 'Needs Target Value',
  NEEDS_MANUAL_REVIEW: 'Needs Review',
  CONFLICTING_DOCS: 'Conflicting Files',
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

export function formatVerifiedMatchBadge(params: {
  weightedScore?: number | null;
  maxWeight?: number | null;
  rawScore?: number | null;
  selfClaimedScore?: number | null;
  isContradiction?: boolean;
}): VerifiedMatchBadge {
  const weighted = Number(params.weightedScore ?? 0);
  const max = Number(params.maxWeight ?? 0);
  const pct = max > 0 && weighted > 0 ? Math.max(0, Math.min(100, Math.round((weighted / max) * 100))) : 0;
  const isAmber = Boolean(weighted > 0 && params.isContradiction && pct < 100);
  const rawStr = params.rawScore !== null && params.rawScore !== undefined ? `${params.rawScore}/5` : 'N/A';
  const earnedStr = weighted.toFixed(2);
  const maxStr = max > 0 ? max.toFixed(2) : '0.00';
  const hasClaim = params.selfClaimedScore !== null && params.selfClaimedScore !== undefined;
  const tooltip = !params.isContradiction
    ? `Verified: ${rawStr} (${earnedStr} / ${maxStr} pts) · Matches your selection`
    : `Verified: ${rawStr} (${earnedStr} / ${maxStr} pts) · Your Selection: ${hasClaim ? `${params.selfClaimedScore}/5` : 'N/A'}`;
  return {
    label: max > 0 && weighted > 0 ? `Verified · ${pct}% Match` : EVALUATION_STATUS_LABELS.VERIFIED_MATCH,
    pct,
    isAmber,
    tooltip,
  };
}

export const REQUIRED_EVIDENCE_UPLOAD_HINT =
  'Each file must include company name/GSTIN matching your vendor profile and clear supporting terms/values for that criterion.';

export const CRITERION_REQUIRED_DETAILS: Record<string, string> = {
  'M1-Q1': 'Company name/GSTIN + payment credit days/terms (e.g., Net 60, Net 30, Net 15, or advance).',
  'M1-Q2': 'Company name/GSTIN + fixed-price validity period (e.g., 12 months) or variable pricing terms.',
  'M1-Q3': 'Company name/GSTIN + Incoterms / freight terms (DDP, FOR Destination, or Ex-Works).',
  'M1-Q4': 'Company name/GSTIN + volume/tier discount percentages and qualifying order thresholds.',
  'M2-Q1': 'Company name/GSTIN + BOQ specification compliance statement or deviation sheet.',
  'M2-Q2': 'Company name/GSTIN + equipment/line list showing automated, CNC, robotic, or manual lines.',
  'M2-Q3': 'Company name/GSTIN + in-house R&D/testing lab details and NABL/ISO 17025 certificate validity.',
  'M2-Q4': 'Company name/GSTIN + support hours, SLA/response time, on-site/remote scope, and escalation contacts.',
  'M3-Q1': 'Company name/GSTIN + ISO 9001:2015 certificate number, issuer, scope, and expiry date.',
  'M3-Q2': 'Company name/GSTIN + defect/rejection rate (PPM) history and measurement period.',
  'M3-Q3': 'Company name/GSTIN + warranty duration (months/years) and coverage terms.',
  'M3-Q4': 'Company name/GSTIN + batch/lot traceability process (RFID, barcode, or manual logs).',
  'M4-Q1': 'Company name/GSTIN + verified OTIF delivery percentage and reporting period.',
  'M4-Q2': 'Company name/GSTIN + standard manufacturing/dispatch lead time in days (SLA).',
  'M4-Q3': 'Company name/GSTIN + installed vs. utilized production capacity percentage.',
  'M4-Q4': 'Company name/GSTIN + active Business Continuity / Disaster Recovery plan and last drill date.',
  'M5-Q1': 'Company name/GSTIN + audited annual turnover amount (INR) and financial year.',
  'M5-Q2': 'Company name/GSTIN + credit rating agency (CRISIL/ICRA/CARE), grade, and validity date.',
  'M5-Q3': 'Company name/GSTIN + current assets, current liabilities, and current liquidity ratio (FY).',
  'M5-Q4': 'Company name/GSTIN + signed declaration of active or nil litigation/arbitration/NCLT claims.',
  'M6-Q1': 'Company name/GSTIN + PAN and statutory registration certificate details.',
  'M6-Q2': 'Company name/GSTIN + ISO 14001 / ISO 45001 certificate numbers, issuer, and expiry dates.',
  'M6-Q3': 'Company name/GSTIN + signed Anti-Bribery / Code of Conduct & Ethics policy with date.',
  'M6-Q4': 'Company name/GSTIN + ISO 27001 certificate or GDPR/DPDP privacy policy and validity date.',
};

export function getCriterionRequiredDetails(refId: string): string {
  return CRITERION_REQUIRED_DETAILS[refId] || REQUIRED_EVIDENCE_UPLOAD_HINT;
}

export function formatRejectionReasonTooltip(matchStatus?: string | null, reasoning?: string | null): string {
  const label = getEvidenceStatusLabel(matchStatus);
  const cleanReason = typeof reasoning === 'string' ? reasoning.trim() : '';
  return cleanReason ? `${label}: ${cleanReason}` : label;
}

export function formatComplianceOptionLabel(
  label: string,
  rawScore: number,
  maxWeight: number
): string {
  if (maxWeight === 5) return label;
  const weighted = (rawScore / 5) * maxWeight;
  const formatted = weighted === 0 ? '0' : weighted.toFixed(2);
  return label.replace(
    /(\([^)]*?\b)\d+(?:\.\d+)?(\s*)pts?(?=\s*(?:[)-]|$))/i,
    `$1${formatted}$2pts`
  );
}

export function getEvidenceStatusLabel(matchStatus?: string | null): string {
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
