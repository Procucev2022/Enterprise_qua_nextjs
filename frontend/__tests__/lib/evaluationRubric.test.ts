import {
  FRONTEND_RUBRIC_VERSION,
  FRONTEND_THRESHOLD_CONFIG_VERSION,
  FRONTEND_EVALUATION_THRESHOLDS,
  ALLOWED_EVALUATION_EXTENSIONS,
  resolveFrontendQualificationStatus,
} from '@/lib/evaluationRubric';

describe('evaluationRubric', () => {
  test('exports v1.0 rubric and unified 80/65 thresholds', () => {
    expect(FRONTEND_RUBRIC_VERSION).toBe('v1.0');
    expect(FRONTEND_THRESHOLD_CONFIG_VERSION).toBe('v1.0');
    expect(FRONTEND_EVALUATION_THRESHOLDS.preferredMin).toBe(80);
    expect(FRONTEND_EVALUATION_THRESHOLDS.conditionalMin).toBe(65);
    expect(ALLOWED_EVALUATION_EXTENSIONS).toContain('.pdf');
    expect(ALLOWED_EVALUATION_EXTENSIONS).toContain('.docx');
  });

  test('resolves qualification status across all three bands', () => {
    expect(resolveFrontendQualificationStatus(85)).toBe('PREFERRED ENTERPRISE SUPPLIER');
    expect(resolveFrontendQualificationStatus(80)).toBe('PREFERRED ENTERPRISE SUPPLIER');
    expect(resolveFrontendQualificationStatus(70)).toBe('CONDITIONAL / UNDER REVIEW');
    expect(resolveFrontendQualificationStatus(65)).toBe('CONDITIONAL / UNDER REVIEW');
    expect(resolveFrontendQualificationStatus(40)).toBe('DISQUALIFIED SUPPLIER');
  });
});
