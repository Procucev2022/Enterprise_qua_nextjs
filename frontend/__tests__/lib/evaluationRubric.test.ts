import {
  FRONTEND_RUBRIC_VERSION,
  FRONTEND_THRESHOLD_CONFIG_VERSION,
  FRONTEND_EVALUATION_THRESHOLDS,
  ALLOWED_EVALUATION_EXTENSIONS,
  MAX_EVALUATION_FILE_BYTES,
  MAX_INLINE_IMAGE_OCR_BYTES,
  VENDOR_MANUAL_REVIEW_RETRY_MESSAGE,
  VENDOR_MANUAL_REVIEW_CM_HANDOFF_MESSAGE,
  buildManualReviewAttemptsStorageKey,
  readManualReviewAttempts,
  writeManualReviewAttempts,
  getEvidenceStatusLabel,
  getVendorManualReviewStatusLabel,
  getVendorManualReviewTooltip,
  validateEvaluationFilesPreFlight,
  CRITERION_REQUIRED_DETAILS,
  REQUIRED_EVIDENCE_UPLOAD_HINT,
  formatComplianceOptionLabel,
  formatEvidenceMismatchLabel,
  formatRejectionReasonTooltip,
  formatVerifiedMatchBadge,
  formatWeightedPoints,
  formatWeightedPointsLabel,
  getCriterionRequiredDetails,
  normalizeLegacyCriterionLabel,
  normalizeLegacyOptionLabel,
  resolveFrontendQualificationStatus,
  resolveLegacyAdvanceOptionScore,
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
      weightedScore: 0.75,
      maxWeight: 3.75,
      rawScore: 5,
      evidenceRawScore: 5,
      selfClaimedScore: 1,
      isContradiction: true,
    });
    expect(capped.label).toBe('Verified · 20% Match');
    expect(capped.isAmber).toBe(true);
    expect(capped.tooltip).toBe(
      'Capped at your selection: 0.75 / 3.75 pts (document supports 3.75 / 3.75 pts — update Compliance Option to claim higher).'
    );

    const noWeight = formatVerifiedMatchBadge({ weightedScore: 0, maxWeight: 0, rawScore: null, isContradiction: false });
    expect(noWeight.label).toBe('Verified');
    expect(noWeight.isAmber).toBe(false);
  });

  test('formats weighted points, mismatch comparisons, and legacy aliases consistently', () => {
    expect(formatWeightedPoints(5, 6.25)).toBe('6.25');
    expect(formatWeightedPoints(1, 3.75)).toBe('0.75');
    expect(formatWeightedPoints(0, 3.75)).toBe('0');
    expect(formatWeightedPoints(null, 2.5)).toBe('0');
    expect(formatWeightedPointsLabel(3, 6.25)).toBe('3.75 pts');

    expect(formatEvidenceMismatchLabel({ selfClaimedScore: 5, rawScore: null, maxWeight: 2.5, matchStatus: 'NEEDS_MANUAL_REVIEW' })).toBe(
      'Mismatch (Your Selection: 2.50 pts vs Check: Unverified)'
    );
    expect(formatEvidenceMismatchLabel({ selfClaimedScore: 5, rawScore: null, maxWeight: 2.5, matchStatus: 'NOT_FOUND' })).toBe(
      'Mismatch (Your Selection: 2.50 pts vs Check: Pending)'
    );
    expect(formatEvidenceMismatchLabel({ selfClaimedScore: 5, rawScore: 4, maxWeight: 6.25 })).toBe(
      'Mismatch (Your Selection: 6.25 pts vs Check: 5.00 pts)'
    );
    expect(formatEvidenceMismatchLabel({ selfClaimedScore: null, rawScore: 2, maxWeight: 0 })).toBe(
      'Mismatch (Your Selection: N/A vs Check: 2/5)'
    );
    expect(formatEvidenceMismatchLabel({ selfClaimedScore: 3, rawScore: 1, maxWeight: 0 })).toBe(
      'Mismatch (Your Selection: 3/5 vs Check: 1/5)'
    );

    expect(normalizeLegacyCriterionLabel('ISO 9001:2015 Certification')).toBe('ISO Certification');
    expect(normalizeLegacyCriterionLabel('Defect Rate (PPM History)')).toBe('Defect Rate (%)');
    expect(normalizeLegacyCriterionLabel('Commercial Payment Terms')).toBe('Commercial Payment Terms');
    expect(normalizeLegacyCriterionLabel(null)).toBe('');

    expect(normalizeLegacyOptionLabel('M1-Q1', '100% Advance Payment (0 pts)')).toBe('50-100% Advance Payment');
    expect(normalizeLegacyOptionLabel('M1-Q3', 'FOR Destination Only')).toBe('FOR Destination Only (No Door Delivery)');
    expect(normalizeLegacyOptionLabel('M3-Q1', 'ISO 9001:2015 Verified Upload')).toBe('ISO Certification Verified Upload');
    expect(normalizeLegacyOptionLabel('M3-Q2', '< 500 PPM Defect Rate')).toBe('< 0.05% Defect Rate');
    expect(normalizeLegacyOptionLabel('M3-Q2', '500 - 1000 PPM')).toBe('0.05% - 0.1%');
    expect(normalizeLegacyOptionLabel('M3-Q2', '> 1000 PPM')).toBe('> 0.1%');
    expect(normalizeLegacyOptionLabel('M5-Q1', '>= 3x turnover')).toBe('More than ₹5 Cr');
    expect(normalizeLegacyOptionLabel('M5-Q1', '1.5x - 3x turnover')).toBe('₹1 Cr to ₹5 Cr');
    expect(normalizeLegacyOptionLabel('M5-Q1', '< 1.5x turnover')).toBe('Less than ₹1 Cr');
    expect(normalizeLegacyOptionLabel('M5-Q1', null)).toBe('');
    expect(resolveLegacyAdvanceOptionScore('M1-Q1', 1, '100% Advance Payment')).toBe(0);
    expect(resolveLegacyAdvanceOptionScore('M1-Q1', 1, 'Below 50% Advance Payment')).toBe(1);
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
    // M1 (6.25p) — updated labels
    expect(formatComplianceOptionLabel('Net 60+ Days (5 pts - Optimal)', 5, 6.25)).toBe('Net 60+ Days (6.25 pts - Optimal)');
    expect(formatComplianceOptionLabel('Net 30 Days (4 pts - Standard)', 4, 6.25)).toBe('Net 30 Days (5.00 pts - Standard)');
    expect(formatComplianceOptionLabel('FOR Destination Only (No Door Delivery) (3 pts)', 3, 6.25)).toBe('FOR Destination Only (No Door Delivery) (3.75 pts)');
    expect(formatComplianceOptionLabel('Net 15 Days (2 pts)', 2, 6.25)).toBe('Net 15 Days (2.50 pts)');
    expect(formatComplianceOptionLabel('Below 50% Advance Payment (1 pt)', 1, 6.25)).toBe('Below 50% Advance Payment (1.25 pts)');
    expect(formatComplianceOptionLabel('50-100% Advance Payment (0 pts)', 0, 6.25)).toBe('50-100% Advance Payment (0 pts)');
    expect(formatComplianceOptionLabel('0% / No Volume Discount (1 pt)', 1, 6.25)).toBe('0% / No Volume Discount (1.25 pts)');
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

    // M3 & M4 (5.00p) — formatted through shared helper
    expect(formatComplianceOptionLabel('ISO Certification Verified Upload (5 pts)', 5, 5)).toBe('ISO Certification Verified Upload (5.00 pts)');
    expect(formatComplianceOptionLabel('> 0.1% (1 pt)', 1, 5)).toBe('> 0.1% (1.00 pt)');
    expect(formatComplianceOptionLabel('60% - 85% capacity utilization (5 pts - Optimal)', 5, 5)).toBe('60% - 85% capacity utilization (5.00 pts - Optimal)');

    // M5 & M6 (2.50p) — updated INR turnover tiers
    expect(formatComplianceOptionLabel('More than ₹5 Cr (5 pts)', 5, 2.5)).toBe('More than ₹5 Cr (2.50 pts)');
    expect(formatComplianceOptionLabel('₹1 Cr to ₹5 Cr (3 pts)', 3, 2.5)).toBe('₹1 Cr to ₹5 Cr (1.50 pts)');
    expect(formatComplianceOptionLabel('Current ratio < 1.5 (2 pts)', 2, 2.5)).toBe('Current ratio < 1.5 (1.00 pt)');
    expect(formatComplianceOptionLabel('Sample 1 pt tier (1 pt)', 1, 2.5)).toBe('Sample 1 pt tier (0.50 pts)');
    expect(formatComplianceOptionLabel('Less than ₹1 Cr (0 pts)', 0, 2.5)).toBe('Less than ₹1 Cr (0 pts)');
    expect(formatComplianceOptionLabel('Investment Grade (AAA/A/BBB) (5 pts)', 5, 2.5)).toBe('Investment Grade (AAA/A/BBB) (2.50 pts)');
    expect(formatComplianceOptionLabel('GSTIN, PAN & statutory compliance verified (5 pts)', 5, 2.5)).toBe('GSTIN, PAN & statutory compliance verified (2.50 pts)');
    expect(formatComplianceOptionLabel('Pending verification (0 pts)', 0, 2.5)).toBe('Pending verification (0 pts)');
  });

  test('includes .webp parity and validates files pre-flight (unsupported ext, >25MB, >10MB image warning)', () => {
    expect(ALLOWED_EVALUATION_EXTENSIONS).toContain('.webp');
    expect(ALLOWED_EVALUATION_EXTENSIONS).not.toContain('.svg');
    expect(ALLOWED_EVALUATION_EXTENSIONS).not.toContain('.gif');

    const okWebp = new File([new Uint8Array(100)], 'cert.webp', { type: 'image/webp' });
    expect(validateEvaluationFilesPreFlight([okWebp])).toEqual({ validFiles: [okWebp], error: null, warning: null });

    const svgFile = new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' });
    const svgRes = validateEvaluationFilesPreFlight([svgFile]);
    expect(svgRes.validFiles).toHaveLength(0);
    expect(svgRes.error).toContain('.svg');

    const gifFile = new File(['GIF89a'], 'anim.gif', { type: 'image/gif' });
    expect(validateEvaluationFilesPreFlight([gifFile]).validFiles).toHaveLength(0);

    const hugePdf = new File([new Uint8Array(10)], 'huge.pdf', { type: 'application/pdf' });
    Object.defineProperty(hugePdf, 'size', { value: MAX_EVALUATION_FILE_BYTES + 1 });
    const hugeRes = validateEvaluationFilesPreFlight([hugePdf]);
    expect(hugeRes.validFiles).toHaveLength(0);
    expect(hugeRes.error).toContain('25 MB');

    const bigImg = new File([new Uint8Array(10)], 'phone_photo.jpg', { type: 'image/jpeg' });
    Object.defineProperty(bigImg, 'size', { value: MAX_INLINE_IMAGE_OCR_BYTES + 1 });
    const bigImgRes = validateEvaluationFilesPreFlight([bigImg]);
    expect(bigImgRes.validFiles).toHaveLength(0);
    expect(bigImgRes.error).toContain('10 MB');
    expect(bigImgRes.warning).toBeNull();

    expect(validateEvaluationFilesPreFlight([])).toEqual({ validFiles: [], error: null, warning: null });
  });

  test('vendor 3-attempt NEEDS_MANUAL_REVIEW messaging, role isolation, and vendor-scoped localStorage helpers', () => {
    // Admin / CM / Buyer (default, isVendorView unset or false) always keep reviewer label
    expect(getEvidenceStatusLabel('NEEDS_MANUAL_REVIEW')).toBe('Needs Review');
    expect(getVendorManualReviewStatusLabel({ isVendorView: false, attemptCount: 1 })).toBe('Needs Review');
    expect(getVendorManualReviewTooltip('OCR timed out', { isVendorView: false, attemptCount: 1 })).toBe('Needs Review: OCR timed out');
    expect(getVendorManualReviewTooltip('', { isVendorView: false })).toBe('Needs Review');

    // Vendor draft attempts 1 and 2
    expect(getEvidenceStatusLabel('NEEDS_MANUAL_REVIEW', { isVendorView: true, attemptCount: 1 })).toBe(VENDOR_MANUAL_REVIEW_RETRY_MESSAGE);
    expect(getEvidenceStatusLabel('NEEDS_MANUAL_REVIEW', { isVendorView: true, attemptCount: 2 })).toBe(VENDOR_MANUAL_REVIEW_RETRY_MESSAGE);
    expect(formatRejectionReasonTooltip('NEEDS_MANUAL_REVIEW', 'Unclear scan', { isVendorView: true, attemptCount: 1 })).toBe('Unclear scan (Attempt 1 of 3.)');
    expect(formatRejectionReasonTooltip('NEEDS_MANUAL_REVIEW', 'Unclear scan', { isVendorView: true, attemptCount: 2 })).toBe('Unclear scan (Attempt 2 of 3.)');
    expect(getVendorManualReviewTooltip('', { isVendorView: true, attemptCount: 1 })).toBe(`${VENDOR_MANUAL_REVIEW_RETRY_MESSAGE} (Attempt 1 of 3.)`);

    // Vendor draft attempt 3+ switches to Category Manager handoff
    expect(getEvidenceStatusLabel('NEEDS_MANUAL_REVIEW', { isVendorView: true, attemptCount: 3 })).toBe(VENDOR_MANUAL_REVIEW_CM_HANDOFF_MESSAGE);
    expect(getEvidenceStatusLabel('NEEDS_MANUAL_REVIEW', { isVendorView: true, attemptCount: 5 })).toBe(VENDOR_MANUAL_REVIEW_CM_HANDOFF_MESSAGE);
    expect(getVendorManualReviewTooltip('Unclear scan', { isVendorView: true, attemptCount: 3 })).toBe(`Unclear scan (${VENDOR_MANUAL_REVIEW_CM_HANDOFF_MESSAGE})`);
    expect(getVendorManualReviewTooltip('', { isVendorView: true, isSubmitted: true, attemptCount: 1 })).toBe(VENDOR_MANUAL_REVIEW_CM_HANDOFF_MESSAGE);

    // Submitted evaluation overrides even attempt 1/2
    expect(getEvidenceStatusLabel('NEEDS_MANUAL_REVIEW', { isVendorView: true, isSubmitted: true, attemptCount: 1 })).toBe(VENDOR_MANUAL_REVIEW_CM_HANDOFF_MESSAGE);

    // Specific statuses stay unchanged even in vendor view
    expect(getEvidenceStatusLabel('INVALID_IMAGE', { isVendorView: true, attemptCount: 1 })).toBe('Invalid Image');
    expect(getEvidenceStatusLabel('EXPIRED_CERT', { isVendorView: true, attemptCount: 3 })).toBe('Expired');
    expect(getEvidenceStatusLabel('WRONG_DOCUMENT_TYPE', { isVendorView: true, isSubmitted: true })).toBe('Wrong File Type');

    // Vendor-scoped localStorage persistence & edge cases
    window.localStorage.clear();
    expect(buildManualReviewAttemptsStorageKey('')).toContain('anonymous');
    expect(readManualReviewAttempts('')).toEqual({});
    expect(readManualReviewAttempts('v-1')).toEqual({});
    writeManualReviewAttempts('v-1', { 'M1-Q1': 2, 'M3-Q1': 1 });
    writeManualReviewAttempts('v-2', { 'M1-Q1': 1 });
    expect(readManualReviewAttempts('v-1')).toEqual({ 'M1-Q1': 2, 'M3-Q1': 1 });
    expect(readManualReviewAttempts('v-2')).toEqual({ 'M1-Q1': 1 });
    writeManualReviewAttempts('v-1', {});
    expect(readManualReviewAttempts('v-1')).toEqual({});
    window.localStorage.setItem(buildManualReviewAttemptsStorageKey('v-bad'), 'not-json');
    expect(readManualReviewAttempts('v-bad')).toEqual({});
    window.localStorage.setItem(buildManualReviewAttemptsStorageKey('v-arr'), '[1,2]');
    expect(readManualReviewAttempts('v-arr')).toEqual({});
    window.localStorage.setItem(buildManualReviewAttemptsStorageKey('v-mix'), JSON.stringify({ 'M1-Q1': 2.9, 'M2-Q1': 0, 'M3-Q1': 'bad' }));
    expect(readManualReviewAttempts('v-mix')).toEqual({ 'M1-Q1': 2 });
  });

  it('computes dropdown labels, module/overall summaries, N/A reduction, and rawMax dynamically without hardcoded weights', () => {
    const rubric = require('@/lib/evaluationRubric');
    // Changing weights away from 5.00 updates M3/M4 and M1 dropdown labels dynamically (handles 1 pt vs pts)
    expect(rubric.formatComplianceOptionLabel('ISO Certification Verified Upload (5 pts)', 5, 4)).toBe(
      'ISO Certification Verified Upload (4.00 pts)'
    );
    expect(rubric.formatComplianceOptionLabel('Yes (Fixed 12 Months - 5 pts)', 5, 8)).toBe(
      'Yes (Fixed 12 Months - 8.00 pts)'
    );
    expect(rubric.formatComplianceOptionLabel('Below 50% Advance Payment (1 pt)', 1, 5)).toBe(
      'Below 50% Advance Payment (1.00 pt)'
    );
    expect(rubric.formatComplianceOptionLabel('No (Variable Pricing - 1 pt)', 1, 6)).toBe(
      'No (Variable Pricing - 1.20 pts)'
    );
    expect(rubric.formatComplianceOptionLabel('Non-Compliant (0 pts)', 0, 8)).toBe(
      'Non-Compliant (0 pts)'
    );

    // Dynamic rawMax (e.g. 10-point scale)
    expect(rubric.getCriterionRawMax([{ value: 10 }, { value: 5 }, { value: 0 }])).toBe(10);
    expect(rubric.getCriterionRawMax(10)).toBe(10);
    expect(rubric.getCriterionRawMax([])).toBe(5);
    expect(rubric.computeWeightedPoints(5, 8, 10)).toBe(4);
    expect(rubric.computeWeightedPoints(null, 8, 10)).toBe(0);
    expect(rubric.formatWeightedPointsLabel(1, 5, 5)).toBe('1.00 pt');

    // Fixed per-question weights with N/A denominator reduction
    const modWithNA = rubric.computeModuleScoreSummary([
      { maxWeight: 8, earnedWeighted: 0, selectedWeighted: 0, isNotApplicable: true },
      { maxWeight: 4, earnedWeighted: 4, selectedWeighted: 4, isVerified: true, isAttached: true },
      { maxWeight: 4, earnedWeighted: 2, selectedWeighted: 4, isVerified: true, isAttached: true },
    ]);
    expect(modWithNA).toMatchObject({ totalMax: 16, applicableMax: 8, earned: 6, selected: 8, pct: 75, selectedPct: 100, applicableCount: 2, totalCount: 3 });

    // M1 (25): 1 N/A -> max 18.75; 5/5, 3/5, 0/5 -> 10 / 18.75 (53.33%)
    const m1OneNa = rubric.computeModuleScoreSummary([
      { maxWeight: 6.25, earnedWeighted: 0, selectedWeighted: 0, isNotApplicable: true },
      { maxWeight: 6.25, earnedWeighted: 6.25, selectedWeighted: 6.25 },
      { maxWeight: 6.25, earnedWeighted: 3.75, selectedWeighted: 3.75 },
      { maxWeight: 6.25, earnedWeighted: 0, selectedWeighted: 0 },
    ]);
    expect(m1OneNa).toMatchObject({ totalMax: 25, applicableMax: 18.75, earned: 10, pct: 53.33, applicableCount: 3 });

    // M1 (25): 2 N/A -> max 12.5; one full = 6.25 / 12.5 (50%)
    const m1TwoNa = rubric.computeModuleScoreSummary([
      { maxWeight: 6.25, earnedWeighted: 0, selectedWeighted: 0, isNotApplicable: true },
      { maxWeight: 6.25, earnedWeighted: 0, selectedWeighted: 0, isNotApplicable: true },
      { maxWeight: 6.25, earnedWeighted: 6.25, selectedWeighted: 6.25 },
      { maxWeight: 6.25, earnedWeighted: 0, selectedWeighted: 0 },
    ]);
    expect(m1TwoNa).toMatchObject({ totalMax: 25, applicableMax: 12.5, earned: 6.25, pct: 50, applicableCount: 2 });

    // M2 (15): 1 N/A -> max 11.25 (NOT 11.3); 3 full -> 11.25 / 11.25 (100%)
    const m2OneNa = rubric.computeModuleScoreSummary([
      { maxWeight: 3.75, earnedWeighted: 0, selectedWeighted: 0, isNotApplicable: true },
      { maxWeight: 3.75, earnedWeighted: 3.75, selectedWeighted: 3.75 },
      { maxWeight: 3.75, earnedWeighted: 3.75, selectedWeighted: 3.75 },
      { maxWeight: 3.75, earnedWeighted: 3.75, selectedWeighted: 3.75 },
    ]);
    expect(m2OneNa).toMatchObject({ totalMax: 15, applicableMax: 11.25, earned: 11.25, pct: 100, applicableCount: 3 });

    const allNA = rubric.computeModuleScoreSummary([
      { maxWeight: 8, earnedWeighted: 0, selectedWeighted: 0, isNotApplicable: true },
    ]);
    expect(allNA.pct).toBeNull();
    expect(allNA.selectedPct).toBeNull();
    expect(allNA.applicableMax).toBe(0);

    // Format points helpers keep 2 decimals for fractional values (11.25 stays 11.25)
    expect(rubric.formatPointsValue(11.25)).toBe('11.25');
    expect(rubric.formatCompactPoints(11.25)).toBe('11.25');
    expect(rubric.formatCompactPoints(25)).toBe('25');
    expect(rubric.formatPointsValue(0)).toBe('0');
    expect(rubric.isNotApplicableSelection('NA')).toBe(true);
    expect(rubric.isNotApplicableSelection(0)).toBe(false);
    expect(rubric.NOT_APPLICABLE_TOOLTIP).toBe('Excluded from section & overall total (0 pts).');

    // Overall summary proofAdded never hardcodes /24; M2-Q1 N/A -> applicable max 96.25, 11.25 / 96.25 = 11.69%
    const overall = rubric.computeOverallScoreSummary([
      { maxWeight: 3.75, earnedWeighted: 0, selectedWeighted: 0, isNotApplicable: true },
      { maxWeight: 11.25, earnedWeighted: 11.25, selectedWeighted: 11.25, isVerified: true, isAttached: true },
      { maxWeight: 85, earnedWeighted: 0, selectedWeighted: 0, isVerified: false, isAttached: false },
    ]);
    expect(overall.applicableMax).toBe(96.25);
    expect(overall.proofAdded).toBe('1/2');
    expect(overall.pct).toBe(11.69);

    // Custom rawMax propagates through cap, mismatch label, and verified match badge
    const capCustom = rubric.computeCappedCriterionScore({
      evidenceRawScore: 10,
      maxWeight: 8,
      rawMax: 10,
      selfClaimedScore: 5,
    });
    expect(capCustom.isCapped).toBe(true);
    expect(capCustom.effectiveWeightedScore).toBe(4);
    expect(rubric.formatEvidenceMismatchLabel({ selfClaimedScore: 5, rawScore: 10, rawMax: 10, maxWeight: 0 })).toContain('5/10');
    expect(rubric.formatVerifiedMatchBadge({ weightedScore: 4, maxWeight: 8, rawMax: 10, rawScore: 5 }).tooltip).toContain('5/10');
  });

  it('resolveAttachmentAuditState resolves Verified, Rejected, and Pending Review consistently across review and explicit fields', () => {
    const { resolveAttachmentAuditState, EVALUATION_REVIEW_UPDATED_EVENT } = require('@/lib/evaluationRubric');
    expect(EVALUATION_REVIEW_UPDATED_EVENT).toBe('procucev:evaluation-review-updated');
    expect(resolveAttachmentAuditState({ attachmentVerified: false, attachmentStatus: 'Pending Review' }, { remark_status: 'APPROVED' })).toEqual({
      status: 'Verified',
      verified: true,
    });
    expect(resolveAttachmentAuditState({ attachmentVerified: true, attachmentStatus: 'Verified' }, { remark_status: 'REJECTED' })).toEqual({
      status: 'Rejected',
      verified: false,
    });
    expect(resolveAttachmentAuditState({ attachmentVerified: true })).toEqual({ status: 'Verified', verified: true });
    expect(resolveAttachmentAuditState({ attachmentStatus: 'Verified' })).toEqual({ status: 'Verified', verified: true });
    expect(resolveAttachmentAuditState({ attachmentStatus: 'Rejected' })).toEqual({ status: 'Rejected', verified: false });
    expect(resolveAttachmentAuditState({ attachmentStatus: 'Pending Review' })).toEqual({ status: 'Pending Review', verified: false });
    expect(resolveAttachmentAuditState(null, null)).toEqual({ status: 'Pending Review', verified: false });
  });
});
