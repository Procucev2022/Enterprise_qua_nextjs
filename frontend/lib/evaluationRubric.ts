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
  verified_overall_score: number;
  indicator_score_found_only: number | null;
  evidence_coverage_pct: number;
  status: string;
  contradiction_count: number;
  conflict_count: number;
  security_flags: string[];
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

export function resolveFrontendQualificationStatus(score: number): string {
  if (score >= FRONTEND_EVALUATION_THRESHOLDS.preferredMin) {
    return 'PREFERRED ENTERPRISE SUPPLIER';
  }
  if (score >= FRONTEND_EVALUATION_THRESHOLDS.conditionalMin) {
    return 'CONDITIONAL / UNDER REVIEW';
  }
  return 'DISQUALIFIED SUPPLIER';
}
