import {
  FRONTEND_RUBRIC_VERSION,
  FRONTEND_THRESHOLD_CONFIG_VERSION,
  FRONTEND_EVALUATION_THRESHOLDS,
  ALLOWED_EVALUATION_EXTENSIONS,
  CRITERION_REQUIRED_DETAILS,
  REQUIRED_EVIDENCE_UPLOAD_HINT,
  formatComplianceOptionLabel,
  formatRejectionReasonTooltip,
  formatVerifiedMatchBadge,
  getCriterionRequiredDetails,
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

    const capped = formatVerifiedMatchBadge({
      weightedScore: 2.5,
      maxWeight: 6.25,
      rawScore: 4,
      evidenceRawScore: 4,
      selfClaimedScore: 2,
      isContradiction: true,
    });
    expect(capped.label).toBe('Verified · 40% Match');
    expect(capped.isAmber).toBe(true);
    expect(capped.tooltip).toBe(
      'Capped at your selection: 2.50 / 6.25 pts (document supports 5.00 / 6.25 pts — update Compliance Option to claim higher).'
    );

    const noWeight = formatVerifiedMatchBadge({ weightedScore: 0, maxWeight: 0, rawScore: null, isContradiction: false });
    expect(noWeight.label).toBe('Verified');
    expect(noWeight.isAmber).toBe(false);
  });

  test('provides neutral related document data hints for all 24 criteria and formats rejection tooltips', () => {
    expect(Object.keys(CRITERION_REQUIRED_DETAILS)).toHaveLength(24);
    const forbiddenPattern = /\b(pan|gst|gstin)\b|required document|required details/i;
    expect(REQUIRED_EVIDENCE_UPLOAD_HINT).toContain('related document data');
    expect(REQUIRED_EVIDENCE_UPLOAD_HINT).not.toMatch(forbiddenPattern);
    for (const hint of Object.values(CRITERION_REQUIRED_DETAILS)) {
      expect(hint).toContain('related document data');
      expect(hint).not.toMatch(forbiddenPattern);
    }
    expect(getCriterionRequiredDetails('M1-Q1')).toContain('payment credit days/terms');
    expect(getCriterionRequiredDetails('M2-Q4')).toContain('support hours');
    expect(getCriterionRequiredDetails('M2-Q4')).toContain('SLA/response time');
    expect(getCriterionRequiredDetails('M2-Q4')).toContain('escalation contacts');
    expect(getCriterionRequiredDetails('UNKNOWN-REF')).toBe(REQUIRED_EVIDENCE_UPLOAD_HINT);

    expect(
      formatRejectionReasonTooltip(
        'IRRELEVANT_DOCUMENT',
        "Uploaded file 'Technical support.pdf' does not contain evidence for M2-Q4 (24/7 Technical Support)."
      )
    ).toBe(
      "Unrelated File: Uploaded file 'Technical support.pdf' does not contain evidence for M2-Q4 (24/7 Technical Support)."
    );
    expect(formatRejectionReasonTooltip('WRONG_DOCUMENT_TYPE', '   ')).toBe('Wrong File Type');
    expect(formatRejectionReasonTooltip('OCR_REQUIRED', null)).toBe('No Readable Text');
  });

  test('formats compliance option labels with true weighted points for M1/M2/M5/M6 and leaves M3/M4 unchanged', () => {
    // M1 (6.25p) — suffixes, standalone, prefix-in-parens, singular/plural, zero
    expect(formatComplianceOptionLabel('Net 60+ Days (5 pts - Optimal)', 5, 6.25)).toBe('Net 60+ Days (6.25 pts - Optimal)');
    expect(formatComplianceOptionLabel('Net 30 Days (4 pts - Standard)', 4, 6.25)).toBe('Net 30 Days (5.00 pts - Standard)');
    expect(formatComplianceOptionLabel('FOR Destination Only (3 pts)', 3, 6.25)).toBe('FOR Destination Only (3.75 pts)');
    expect(formatComplianceOptionLabel('Net 15 Days (2 pts)', 2, 6.25)).toBe('Net 15 Days (2.50 pts)');
    expect(formatComplianceOptionLabel('0% / No Volume Discount (1 pt)', 1, 6.25)).toBe('0% / No Volume Discount (1.25 pts)');
    expect(formatComplianceOptionLabel('100% Advance Payment (1 pt)', 1, 6.25)).toBe('100% Advance Payment (1.25 pts)');
    expect(formatComplianceOptionLabel('100% Advance Payment (0 pts)', 0, 6.25)).toBe('100% Advance Payment (0 pts)');
    expect(formatComplianceOptionLabel('Yes (Fixed 12 Months - 5 pts)', 5, 6.25)).toBe('Yes (Fixed 12 Months - 6.25 pts)');
    expect(formatComplianceOptionLabel('No (Variable Pricing - 1 pt)', 1, 6.25)).toBe('No (Variable Pricing - 1.25 pts)');
    expect(formatComplianceOptionLabel('Ex-Works Only (Freight Extra - 1 pt)', 1, 6.25)).toBe('Ex-Works Only (Freight Extra - 1.25 pts)');

    // M2 (3.75p) — all tiers
    expect(formatComplianceOptionLabel('100% Full Spec Compliance (5 pts)', 5, 3.75)).toBe('100% Full Spec Compliance (3.75 pts)');
    expect(formatComplianceOptionLabel('Sample Tier (4 pts)', 4, 3.75)).toBe('Sample Tier (3.00 pts)');
    expect(formatComplianceOptionLabel('Semi-Automated Lines (3 pts)', 3, 3.75)).toBe('Semi-Automated Lines (2.25 pts)');
    expect(formatComplianceOptionLabel('Partial Compliance / Deviations (2 pts)', 2, 3.75)).toBe('Partial Compliance / Deviations (1.50 pts)');
    expect(formatComplianceOptionLabel('Manual Machining Lines (1 pt)', 1, 3.75)).toBe('Manual Machining Lines (0.75 pts)');
    expect(formatComplianceOptionLabel('Non-Compliant (0 pts)', 0, 3.75)).toBe('Non-Compliant (0 pts)');

    // M3 & M4 (5.00p) — unchanged
    expect(formatComplianceOptionLabel('ISO 9001:2015 Verified Upload (5 pts)', 5, 5)).toBe('ISO 9001:2015 Verified Upload (5 pts)');
    expect(formatComplianceOptionLabel('> 1000 PPM (1 pt)', 1, 5)).toBe('> 1000 PPM (1 pt)');
    expect(formatComplianceOptionLabel('60% - 85% capacity utilization (5 pts - Optimal)', 5, 5)).toBe('60% - 85% capacity utilization (5 pts - Optimal)');

    // M5 & M6 (2.50p) — including nested/preceding parens
    expect(formatComplianceOptionLabel('>= 3x turnover (5 pts)', 5, 2.5)).toBe('>= 3x turnover (2.50 pts)');
    expect(formatComplianceOptionLabel('1.5x - 3x turnover (3 pts)', 3, 2.5)).toBe('1.5x - 3x turnover (1.50 pts)');
    expect(formatComplianceOptionLabel('Current ratio < 1.5 (2 pts)', 2, 2.5)).toBe('Current ratio < 1.5 (1.00 pts)');
    expect(formatComplianceOptionLabel('Sample 1 pt tier (1 pt)', 1, 2.5)).toBe('Sample 1 pt tier (0.50 pts)');
    expect(formatComplianceOptionLabel('< 1.5x turnover (0 pts)', 0, 2.5)).toBe('< 1.5x turnover (0 pts)');
    expect(formatComplianceOptionLabel('Investment Grade (AAA/A/BBB) (5 pts)', 5, 2.5)).toBe('Investment Grade (AAA/A/BBB) (2.50 pts)');
    expect(formatComplianceOptionLabel('GSTIN, PAN & statutory compliance verified (5 pts)', 5, 2.5)).toBe('GSTIN, PAN & statutory compliance verified (2.50 pts)');
    expect(formatComplianceOptionLabel('Pending verification (0 pts)', 0, 2.5)).toBe('Pending verification (0 pts)');
  });
});
