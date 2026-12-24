import {
  FRONTEND_RUBRIC_VERSION,
  FRONTEND_THRESHOLD_CONFIG_VERSION,
  FRONTEND_EVALUATION_THRESHOLDS,
  ALLOWED_EVALUATION_EXTENSIONS,
  formatVerifiedMatchBadge,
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

  test('formats Verified · <pct>% Match badge with green/amber color and clear tooltip', () => {
    const full = formatVerifiedMatchBadge({ weightedScore: 6.25, maxWeight: 6.25, rawScore: 5, selfClaimedScore: 5, isContradiction: false });
    expect(full.label).toBe('Verified · 100% Match');
    expect(full.isAmber).toBe(false);
    expect(full.tooltip).toBe('Verified: 5/5 (6.25 / 6.25 pts) · Matches your selection');

    const partialAligned = formatVerifiedMatchBadge({ weightedScore: 5, maxWeight: 6.25, rawScore: 4, selfClaimedScore: 4, isContradiction: false });
    expect(partialAligned.label).toBe('Verified · 80% Match');
    expect(partialAligned.isAmber).toBe(false);

    const partialDiff = formatVerifiedMatchBadge({ weightedScore: 3.75, maxWeight: 6.25, rawScore: 3, selfClaimedScore: 5, isContradiction: true });
    expect(partialDiff.label).toBe('Verified · 60% Match');
    expect(partialDiff.isAmber).toBe(true);
    expect(partialDiff.tooltip).toBe('Verified: 3/5 (3.75 / 6.25 pts) · Your Selection: 5/5');

    const half = formatVerifiedMatchBadge({ weightedScore: 2.5, maxWeight: 5, rawScore: 2.5, selfClaimedScore: null, isContradiction: true });
    expect(half.label).toBe('Verified · 50% Match');
    expect(half.isAmber).toBe(true);
    expect(half.tooltip).toContain('Your Selection: N/A');

    const noWeight = formatVerifiedMatchBadge({ weightedScore: 0, maxWeight: 0, rawScore: null, isContradiction: false });
    expect(noWeight.label).toBe('Verified');
    expect(noWeight.isAmber).toBe(false);
  });
});
