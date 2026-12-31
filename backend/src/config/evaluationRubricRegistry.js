/**
 * Versioned Vendor Evaluation Rubric Registry (Single Source of Truth)
 *
 * All criteria, pillar weights, allowed options, reference field dependencies,
 * retrieval hints, and qualification thresholds are defined here so future
 * rubric revisions require zero prompt rewrites.
 */

const DEFAULT_RUBRIC_VERSION = 'v1.0';
const DEFAULT_THRESHOLD_CONFIG_VERSION = 'v1.0';
const DEFAULT_RAW_SCORE_MAX = 5;
const NOT_APPLICABLE_OPTION_VALUE = 'NA';

function roundTwo(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

function getCriterionRawMax(criterion) {
  const opts = Array.isArray(criterion?.allowedOptions) ? criterion.allowedOptions : [];
  let max = 0;
  for (const opt of opts) {
    const score = Number(opt?.score);
    if (Number.isFinite(score) && score > max) max = score;
  }
  return max > 0 ? max : DEFAULT_RAW_SCORE_MAX;
}

function computeWeightedScore(rawScore, criterionOrMaxWeight, rawMaxOverride) {
  const maxWeight =
    criterionOrMaxWeight && typeof criterionOrMaxWeight === 'object'
      ? Number(criterionOrMaxWeight.maxWeight ?? 0)
      : Number(criterionOrMaxWeight ?? 0);
  const resolvedRawMax =
    rawMaxOverride !== undefined && Number.isFinite(Number(rawMaxOverride)) && Number(rawMaxOverride) > 0
      ? Number(rawMaxOverride)
      : criterionOrMaxWeight && typeof criterionOrMaxWeight === 'object'
      ? getCriterionRawMax(criterionOrMaxWeight)
      : DEFAULT_RAW_SCORE_MAX;
  const raw = Number(rawScore);
  if (!Number.isFinite(raw) || maxWeight <= 0 || resolvedRawMax <= 0) return 0;
  return roundTwo((raw / resolvedRawMax) * maxWeight);
}

function isNotApplicableValue(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toUpperCase();
  return normalized === NOT_APPLICABLE_OPTION_VALUE || normalized === 'NOT_APPLICABLE' || normalized === 'N/A';
}

function isCriterionNotApplicable(item, options = {}) {
  if (!item) return false;
  if (options && options.hasOverride) return false;
  const hasExplicitOverride = Boolean(
    item.override &&
      item.override.overridden_score !== null &&
      item.override.overridden_score !== undefined &&
      Number.isFinite(Number(item.override.overridden_score))
  );
  if (hasExplicitOverride) return false;
  const status = String(item.compliance_status || item.match_status || '').toUpperCase();
  return Boolean(
    item.is_not_applicable === true ||
      item.isNotApplicable === true ||
      status === 'NOT_APPLICABLE' ||
      String(item.match_status || '').toUpperCase() === 'NOT_APPLICABLE' ||
      isNotApplicableValue(item.selected_option) ||
      isNotApplicableValue(item.score)
  );
}

/**
 * Compute rubric weight metadata with fixed per-question weights and N/A denominator reduction.
 * Each applicable criterion keeps its exact criterion.maxWeight from the rubric registry.
 * Marking a criterion N/A (without a manual override) subtracts its maxWeight from both its
 * module's applicable_max_weight and overall applicable_max_weight.
 */
function computeRubricMeta(rubric = getRubric(), criteriaItems = []) {
  const criteria = Array.isArray(rubric?.criteria) ? rubric.criteria : [];
  const itemsByRef = new Map();
  for (const item of Array.isArray(criteriaItems) ? criteriaItems : []) {
    if (item?.ref_id) itemsByRef.set(item.ref_id, item);
    else if (item?.refId) itemsByRef.set(item.refId, item);
  }
  const modulesMap = new Map();
  for (const p of Array.isArray(rubric?.pillars) ? rubric.pillars : []) {
    modulesMap.set(p.id, {
      id: p.id,
      key: p.key,
      name: p.name,
      weight: 0,
      module_max_weight: 0,
      applicable_max_weight: 0,
      total_count: 0,
      applicable_count: 0,
    });
  }

  let overallMaxWeight = 0;
  let applicableMaxWeight = 0;
  let applicableCount = 0;
  for (const c of criteria) {
    const w = Number(c.maxWeight ?? 0);
    const isNA = isCriterionNotApplicable(itemsByRef.get(c.refId));
    overallMaxWeight += w;
    if (!isNA) {
      applicableMaxWeight += w;
      applicableCount += 1;
    }
    const mod = modulesMap.get(c.module) || {
      id: c.module,
      key: c.pillarKey || c.module.toLowerCase(),
      name: c.module,
      weight: 0,
      module_max_weight: 0,
      applicable_max_weight: 0,
      total_count: 0,
      applicable_count: 0,
    };
    mod.module_max_weight = roundTwo(mod.module_max_weight + w);
    mod.weight = mod.module_max_weight;
    mod.total_count += 1;
    if (!isNA) {
      mod.applicable_max_weight = roundTwo(mod.applicable_max_weight + w);
      mod.applicable_count += 1;
    }
    modulesMap.set(c.module, mod);
  }

  const roundedOverall = roundTwo(overallMaxWeight);
  const roundedApplicable = roundTwo(applicableMaxWeight);
  const weightsSumValid = Math.abs(roundedOverall - 100) < 0.01;
  return {
    rubric_version: rubric?.version || DEFAULT_RUBRIC_VERSION,
    total_count: criteria.length,
    applicable_count: applicableCount,
    overall_max_weight: roundedOverall,
    applicable_max_weight: roundedApplicable,
    weights_sum_valid: weightsSumValid,
    modules: Array.from(modulesMap.values()),
  };
}

/**
 * Unified threshold configurations.
 * v1.0 defaults to 80 / 65 to match the existing frontend buyer gate
 * (`VENDOR_EVALUATION_GATE_SCORE = 80` and `qualification-form.tsx`).
 * Override via EVAL_PREFERRED_MIN_SCORE / EVAL_CONDITIONAL_MIN_SCORE env vars.
 */
function parseEnvThreshold(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 && num <= 100 ? num : fallback;
}

const THRESHOLD_CONFIGS = Object.freeze({
  'v1.0': Object.freeze({
    version: 'v1.0',
    preferredMin: parseEnvThreshold('EVAL_PREFERRED_MIN_SCORE', 80),
    conditionalMin: parseEnvThreshold('EVAL_CONDITIONAL_MIN_SCORE', 65),
    labels: Object.freeze({
      PREFERRED: 'PREFERRED ENTERPRISE SUPPLIER',
      CONDITIONAL: 'CONDITIONAL / UNDER REVIEW',
      DISQUALIFIED: 'DISQUALIFIED SUPPLIER',
    }),
    actions: Object.freeze({
      PREFERRED: 'Full Qualification Approved - Eligible for High-Value RFQs',
      CONDITIONAL: 'Conditional Qualification - Require Category Manager Approval for RFQs',
      DISQUALIFIED: 'Qualification Rejected - Remediation plan and additional evidence required',
    }),
  }),
});

const RUBRIC_V1_0 = Object.freeze({
  version: 'v1.0',
  title: '360° 6-Pillar Enterprise Vendor Qualification Rubric',
  pillars: Object.freeze([
    Object.freeze({ id: 'M1', key: 'commercial', name: 'Commercial Terms', weight: 25, maxWeightPerQuestion: 6.25 }),
    Object.freeze({ id: 'M2', key: 'technical', name: 'Technical Capabilities', weight: 15, maxWeightPerQuestion: 3.75 }),
    Object.freeze({ id: 'M3', key: 'quality', name: 'Quality & Warranty', weight: 20, maxWeightPerQuestion: 5.0 }),
    Object.freeze({ id: 'M4', key: 'delivery', name: 'Operational Delivery', weight: 20, maxWeightPerQuestion: 5.0 }),
    Object.freeze({ id: 'M5', key: 'financial', name: 'Financial Stability', weight: 10, maxWeightPerQuestion: 2.5 }),
    Object.freeze({ id: 'M6', key: 'governance', name: 'Governance & ESG', weight: 10, maxWeightPerQuestion: 2.5 }),
  ]),
  criteria: Object.freeze([
    // M1: Commercial Terms (25%, 6.25 pts/Q)
    Object.freeze({
      refId: 'M1-Q1',
      module: 'M1',
      pillarKey: 'commercial',
      parameter: 'Commercial Payment Terms',
      maxWeight: 6.25,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'Net 60+ Days', score: 5 }),
        Object.freeze({ label: 'Net 30 Days', score: 4 }),
        Object.freeze({ label: 'Net 15 Days', score: 2 }),
        Object.freeze({ label: 'Below 50% Advance Payment', score: 1 }),
        Object.freeze({ label: '50-100% Advance Payment', score: 0 }),
      ]),
      keywords: Object.freeze(['payment terms', 'net 60', 'net 45', 'net 30', 'net 15', 'advance payment', 'credit period', 'days credit', 'advance']),
      regexes: Object.freeze([/\bnet\s*\d+\b/i, /\b\d{1,3}%\s*advance\b/i, /\badvance\s+payment\b/i, /\bpayment\s+terms?\b/i]),
    }),
    Object.freeze({
      refId: 'M1-Q2',
      module: 'M1',
      pillarKey: 'commercial',
      parameter: 'Fixed Price Contract (12 Mo)',
      maxWeight: 6.25,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'Yes (Fixed 12 Months)', score: 5 }),
        Object.freeze({ label: 'No (Variable Pricing)', score: 1 }),
      ]),
      keywords: Object.freeze(['fixed price', 'rate contract', '12 months', 'annual price lock', 'price validity', 'variable pricing', 'price escalation']),
      regexes: Object.freeze([/\bfixed[\s-]+price\b/i, /\b12[\s-]+month/i, /\brate\s+contract\b/i]),
    }),
    Object.freeze({
      refId: 'M1-Q3',
      module: 'M1',
      pillarKey: 'commercial',
      parameter: 'Freight Inclusivity / DDP',
      maxWeight: 6.25,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'Full DDP / Door Delivery Included', score: 5 }),
        Object.freeze({ label: 'FOR Destination Only (No Door Delivery)', score: 3 }),
        Object.freeze({ label: 'Ex-Works Only (Freight Extra)', score: 1 }),
      ]),
      keywords: Object.freeze(['ddp', 'delivered duty paid', 'freight absorbed', 'door delivery', 'freight included', 'for destination', 'ex-works', 'ex works', 'incoterms']),
      regexes: Object.freeze([/\bddp\b/i, /\bex[\s-]?works\b/i, /\bfor\s+destination\b/i, /freight\s+(?:absorbed|included|extra)/i]),
    }),
    Object.freeze({
      refId: 'M1-Q4',
      module: 'M1',
      pillarKey: 'commercial',
      parameter: 'Volume Tier Discounting',
      maxWeight: 6.25,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: '> 5% Volume Discount', score: 5 }),
        Object.freeze({ label: '2% - 5% Volume Discount', score: 3 }),
        Object.freeze({ label: '0% / No Volume Discount', score: 1 }),
      ]),
      keywords: Object.freeze(['volume discount', 'tier discount', 'bulk discount', 'rebate', 'quantity discount', 'annual volume']),
      regexes: Object.freeze([/\b(?:volume|bulk|tier|quantity)\s+discount/i, /\brebate\b/i]),
    }),

    // M2: Technical Capabilities (15%, 3.75 pts/Q)
    Object.freeze({
      refId: 'M2-Q1',
      module: 'M2',
      pillarKey: 'technical',
      parameter: 'BOQ Spec Compliance',
      maxWeight: 3.75,
      requiresReferenceField: 'target_boq_summary',
      allowedOptions: Object.freeze([
        Object.freeze({ label: '100% Full Spec Compliance', score: 5 }),
        Object.freeze({ label: 'Partial Compliance / Deviations', score: 2 }),
        Object.freeze({ label: 'Non-Compliant', score: 0 }),
      ]),
      keywords: Object.freeze(['boq', 'bill of quantities', 'specification', 'spec compliance', 'technical compliance', 'deviation', 'datasheet', 'conformance']),
      regexes: Object.freeze([/\bboq\b/i, /\bspec(?:ification)?\s+compliance\b/i, /\btechnical\s+compliance\b/i]),
    }),
    Object.freeze({
      refId: 'M2-Q2',
      module: 'M2',
      pillarKey: 'technical',
      parameter: 'Equipment Automation',
      maxWeight: 3.75,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'Fully Automated / Robotic CNC Lines', score: 5 }),
        Object.freeze({ label: 'Semi-Automated Lines', score: 3 }),
        Object.freeze({ label: 'Manual Machining Lines', score: 1 }),
      ]),
      keywords: Object.freeze(['automation', 'fully automated', 'semi-automated', 'cnc', 'robotic', 'plc', 'scada', 'manual machining', 'production line']),
      regexes: Object.freeze([/\b(?:fully|semi)[\s-]?automated\b/i, /\bcnc\b/i, /\brobotic\b/i]),
    }),
    Object.freeze({
      refId: 'M2-Q3',
      module: 'M2',
      pillarKey: 'technical',
      parameter: 'In-House R&D / Testing',
      maxWeight: 3.75,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'Yes + Lab Accreditation Cert', score: 5 }),
        Object.freeze({ label: 'No In-House Lab', score: 1 }),
      ]),
      keywords: Object.freeze(['r&d', 'in-house lab', 'testing lab', 'nabl', 'iso 17025', 'accreditation', 'quality lab', 'research and development']),
      regexes: Object.freeze([/\bnabl\b/i, /\biso[\s/-]?17025\b/i, /\bin[\s-]?house\s+(?:lab|r&d|testing)/i]),
    }),
    Object.freeze({
      refId: 'M2-Q4',
      module: 'M2',
      pillarKey: 'technical',
      parameter: '24/7 Technical Support',
      maxWeight: 3.75,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: '24/7 On-Site Engineering Support', score: 5 }),
        Object.freeze({ label: 'Remote Engineering Support Only', score: 3 }),
        Object.freeze({ label: 'No Post-Sales Support', score: 0 }),
      ]),
      keywords: Object.freeze(['24/7', '24x7', 'technical support', 'on-site engineering', 'remote support', 'post-sales support', 'helpdesk', 'field engineer']),
      regexes: Object.freeze([/\b24\s*[/x]\s*7\b/i, /\bon[\s-]?site\s+(?:engineering|support)/i, /\bremote\s+support\b/i]),
    }),

    // M3: Quality & Warranty (20%, 5.00 pts/Q)
    Object.freeze({
      refId: 'M3-Q1',
      module: 'M3',
      pillarKey: 'quality',
      parameter: 'ISO Certification',
      maxWeight: 5.0,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'ISO Certification Verified Upload', score: 5 }),
        Object.freeze({ label: 'No ISO Quality Certification', score: 0 }),
      ]),
      keywords: Object.freeze(['iso 9001', 'iso certification', 'iso quality', 'qms', 'quality management system', 'quality certificate', 'tuv', 'sgs', 'bureau veritas', 'certificate number']),
      regexes: Object.freeze([/\biso[\s/-]?9001(?::\d{4})?\b/i, /\biso\s+(?:quality|certification|cert)\b/i, /\bqms\b/i]),
    }),
    Object.freeze({
      refId: 'M3-Q2',
      module: 'M3',
      pillarKey: 'quality',
      parameter: 'Defect Rate (%)',
      maxWeight: 5.0,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: '< 0.05% Defect Rate', score: 5 }),
        Object.freeze({ label: '0.05% - 0.1%', score: 3 }),
        Object.freeze({ label: '> 0.1%', score: 1 }),
      ]),
      keywords: Object.freeze(['defect rate', 'rejection rate', '%', 'ppm', 'six sigma', 'parts per million', 'quality yield', 'dppm']),
      regexes: Object.freeze([
        /\b\d+(?:\.\d+)?\s*%\s*(?:defect|rejection)/i,
        /\b(?:defect|rejection)\s+rate\s*[:=-]?\s*[<>=]?\s*\d+(?:\.\d+)?\s*%/i,
        /\b\d+(?:\.\d+)?\s*ppm\b/i,
        /\bdefect\s+rate\b/i,
        /\bsix\s+sigma\b/i,
      ]),
    }),
    Object.freeze({
      refId: 'M3-Q3',
      module: 'M3',
      pillarKey: 'quality',
      parameter: 'Comprehensive Warranty',
      maxWeight: 5.0,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: '>= 24 Months Warranty', score: 5 }),
        Object.freeze({ label: '12 - 23 Months Warranty', score: 3 }),
        Object.freeze({ label: '< 12 Months Warranty', score: 1 }),
      ]),
      keywords: Object.freeze(['warranty', 'guarantee', 'defect liability', 'months warranty', 'years warranty', 'replacement warranty']),
      regexes: Object.freeze([/\bwarranty\b/i, /\b\d+\s*(?:months?|years?)\s*(?:comprehensive\s*)?warranty\b/i]),
    }),
    Object.freeze({
      refId: 'M3-Q4',
      module: 'M3',
      pillarKey: 'quality',
      parameter: 'Batch Traceability (RFID)',
      maxWeight: 5.0,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'RFID batch tracing', score: 5 }),
        Object.freeze({ label: 'Manual log tracking', score: 3 }),
        Object.freeze({ label: 'No traceability', score: 0 }),
      ]),
      keywords: Object.freeze(['rfid', 'batch traceability', 'lot tracking', 'serial tracking', 'barcode', 'qr code', 'manual log']),
      regexes: Object.freeze([/\brfid\b/i, /\bbatch\s+traceability\b/i, /\blot\s+tracking\b/i]),
    }),

    // M4: Operational Delivery (20%, 5.00 pts/Q)
    Object.freeze({
      refId: 'M4-Q1',
      module: 'M4',
      pillarKey: 'delivery',
      parameter: 'Verified OTIF Rate',
      maxWeight: 5.0,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: '>= 95% OTIF delivery rate', score: 5 }),
        Object.freeze({ label: '90% - 94% OTIF', score: 3 }),
        Object.freeze({ label: '< 90% OTIF', score: 1 }),
      ]),
      keywords: Object.freeze(['otif', 'on time in full', 'on-time delivery', 'delivery performance', 'sla compliance']),
      regexes: Object.freeze([/\botif\b/i, /\bon[\s-]?time[\s-]?in[\s-]?full\b/i]),
    }),
    Object.freeze({
      refId: 'M4-Q2',
      module: 'M4',
      pillarKey: 'delivery',
      parameter: 'Manufacturing Lead Time',
      maxWeight: 5.0,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'Standard lead time <= 12 days', score: 5 }),
        Object.freeze({ label: '13 - 15 days', score: 3 }),
        Object.freeze({ label: '> 15 days', score: 1 }),
      ]),
      keywords: Object.freeze(['lead time', 'manufacturing lead time', 'dispatch time', 'turnaround time', 'delivery days', 'tat']),
      regexes: Object.freeze([/\blead\s+time\b/i, /\b\d+\s*(?:working\s+|business\s+)?days\b/i]),
    }),
    Object.freeze({
      refId: 'M4-Q3',
      module: 'M4',
      pillarKey: 'delivery',
      parameter: 'Capacity Utilization Rate',
      maxWeight: 5.0,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: '60% - 85% capacity utilization', score: 5 }),
        Object.freeze({ label: '86% - 95% capacity', score: 3 }),
        Object.freeze({ label: '> 95% or < 60% capacity', score: 1 }),
      ]),
      keywords: Object.freeze(['capacity utilization', 'plant capacity', 'installed capacity', 'production capacity', 'spare capacity']),
      regexes: Object.freeze([/\bcapacity\s+utilization\b/i, /\binstalled\s+capacity\b/i]),
    }),
    Object.freeze({
      refId: 'M4-Q4',
      module: 'M4',
      pillarKey: 'delivery',
      parameter: 'Disaster Recovery (BCP)',
      maxWeight: 5.0,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'Active tested BCP Plan', score: 5 }),
        Object.freeze({ label: 'No active BCP Plan', score: 0 }),
      ]),
      keywords: Object.freeze(['bcp', 'business continuity', 'disaster recovery', 'dr plan', 'contingency plan', 'backup facility', 'drill']),
      regexes: Object.freeze([/\bbcp\b/i, /\bbusiness\s+continuity\b/i, /\bdisaster\s+recovery\b/i]),
    }),

    // M5: Financial Stability (10%, 2.50 pts/Q)
    Object.freeze({
      refId: 'M5-Q1',
      module: 'M5',
      pillarKey: 'financial',
      parameter: 'Annual Financial Turnover',
      maxWeight: 2.5,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'More than ₹5 Cr', score: 5 }),
        Object.freeze({ label: '₹1 Cr to ₹5 Cr', score: 3 }),
        Object.freeze({ label: 'Less than ₹1 Cr', score: 0 }),
      ]),
      keywords: Object.freeze(['turnover', 'annual revenue', 'gross revenue', 'crore', 'cr', 'lakh', 'lakhs', 'inr', 'audited financial', 'revenue from operations']),
      regexes: Object.freeze([/\b(?:annual\s+)?turnover\b/i, /\b(?:rs\.?|inr|₹)\s*[\d,.]+\s*(?:cr(?:ore)?s?|lakhs?)?\b/i, /\b[\d,.]+\s*(?:cr(?:ore)?s?|lakhs?)\b/i]),
    }),
    Object.freeze({
      refId: 'M5-Q2',
      module: 'M5',
      pillarKey: 'financial',
      parameter: 'Credit Rating Score',
      maxWeight: 2.5,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'Investment Grade (AAA/A/BBB)', score: 5 }),
        Object.freeze({ label: 'Non-Investment Grade', score: 0 }),
      ]),
      keywords: Object.freeze(['credit rating', 'crisil', 'icra', 'care ratings', 'fitch', 'india ratings', 'investment grade', 'bbb', 'aaa']),
      regexes: Object.freeze([/\bcredit\s+rating\b/i, /\b(?:crisil|icra|care|fitch)\b/i]),
    }),
    Object.freeze({
      refId: 'M5-Q3',
      module: 'M5',
      pillarKey: 'financial',
      parameter: 'Current Liquidity Ratio',
      maxWeight: 2.5,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'Current ratio >= 1.5', score: 5 }),
        Object.freeze({ label: 'Current ratio < 1.5', score: 2 }),
      ]),
      keywords: Object.freeze(['current ratio', 'liquidity ratio', 'quick ratio', 'working capital', 'current assets', 'current liabilities']),
      regexes: Object.freeze([/\bcurrent\s+ratio\b/i, /\bliquidity\s+ratio\b/i]),
    }),
    Object.freeze({
      refId: 'M5-Q4',
      module: 'M5',
      pillarKey: 'financial',
      parameter: 'Active Litigation Claims',
      maxWeight: 2.5,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'No active litigation claims', score: 5 }),
        Object.freeze({ label: 'Active litigation claims', score: 0 }),
      ]),
      keywords: Object.freeze(['litigation', 'lawsuit', 'arbitration', 'legal dispute', 'court case', 'insolvency', 'nclt', 'pending claims']),
      regexes: Object.freeze([/\blitigation\b/i, /\barbitration\b/i, /\bnclt\b/i]),
    }),

    // M6: Governance & ESG (10%, 2.50 pts/Q)
    Object.freeze({
      refId: 'M6-Q1',
      module: 'M6',
      pillarKey: 'governance',
      parameter: 'Statutory KYC & Tax Uploads',
      maxWeight: 2.5,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'GSTIN, PAN & statutory compliance verified', score: 5 }),
        Object.freeze({ label: 'Pending verification', score: 0 }),
      ]),
      keywords: Object.freeze(['gstin', 'gst', 'pan', 'kyc', 'cin', 'certificate of incorporation', 'msme', 'udyam', 'tax registration']),
      regexes: Object.freeze([/\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/, /\b[A-Z]{5}\d{4}[A-Z]\b/, /\bgstin\b/i]),
    }),
    Object.freeze({
      refId: 'M6-Q2',
      module: 'M6',
      pillarKey: 'governance',
      parameter: 'ISO 14001 / ISO 45001 Certs',
      maxWeight: 2.5,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'ISO 14001 + 45001 certificates', score: 5 }),
        Object.freeze({ label: 'Single certificate only', score: 3 }),
        Object.freeze({ label: 'No certifications', score: 0 }),
      ]),
      keywords: Object.freeze(['iso 14001', 'iso 45001', 'ehs', 'environmental management', 'occupational health', 'ohsas', 'safety certification']),
      regexes: Object.freeze([/\biso[\s/-]?14001\b/i, /\biso[\s/-]?45001\b/i]),
    }),
    Object.freeze({
      refId: 'M6-Q3',
      module: 'M6',
      pillarKey: 'governance',
      parameter: 'Anti-Bribery & Ethics Policy',
      maxWeight: 2.5,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'Signed Code of Conduct & Ethics', score: 5 }),
        Object.freeze({ label: 'Pending Code signing', score: 0 }),
      ]),
      keywords: Object.freeze(['anti-bribery', 'anti-corruption', 'code of conduct', 'ethics policy', 'whistleblower', 'iso 37001', 'signed policy']),
      regexes: Object.freeze([/\banti[\s-]?bribery\b/i, /\bcode\s+of\s+conduct\b/i, /\bethics\s+policy\b/i]),
    }),
    Object.freeze({
      refId: 'M6-Q4',
      module: 'M6',
      pillarKey: 'governance',
      parameter: 'ISO 27001 / GDPR Privacy',
      maxWeight: 2.5,
      requiresReferenceField: null,
      allowedOptions: Object.freeze([
        Object.freeze({ label: 'ISO 27001 / GDPR Privacy', score: 5 }),
        Object.freeze({ label: 'GDPR compliance only', score: 3 }),
        Object.freeze({ label: 'No active privacy framework', score: 0 }),
      ]),
      keywords: Object.freeze(['iso 27001', 'gdpr', 'data privacy', 'information security', 'isms', 'dpdp', 'cybersecurity', 'soc 2']),
      regexes: Object.freeze([/\biso[\s/-]?27001\b/i, /\bgdpr\b/i, /\bdpdp\b/i]),
    }),
  ]),
});

const RUBRICS = Object.freeze({
  'v1.0': RUBRIC_V1_0,
});

function getRubric(version = DEFAULT_RUBRIC_VERSION) {
  return RUBRICS[version] || RUBRICS[DEFAULT_RUBRIC_VERSION];
}

function listRubricVersions() {
  return Object.keys(RUBRICS);
}

function getThresholdConfig(version = DEFAULT_THRESHOLD_CONFIG_VERSION) {
  const base = THRESHOLD_CONFIGS[version] || THRESHOLD_CONFIGS[DEFAULT_THRESHOLD_CONFIG_VERSION];
  if (version === 'v1.0') {
    return {
      ...base,
      preferredMin: parseEnvThreshold('EVAL_PREFERRED_MIN_SCORE', base.preferredMin),
      conditionalMin: parseEnvThreshold('EVAL_CONDITIONAL_MIN_SCORE', base.conditionalMin),
    };
  }
  return base;
}

function resolveQualificationStatus(score, thresholdConfig = getThresholdConfig()) {
  const numericScore = Number.isFinite(Number(score)) ? Number(score) : 0;
  if (numericScore >= thresholdConfig.preferredMin) {
    return {
      status: thresholdConfig.labels.PREFERRED,
      systemAction: thresholdConfig.actions.PREFERRED,
    };
  }
  if (numericScore >= thresholdConfig.conditionalMin) {
    return {
      status: thresholdConfig.labels.CONDITIONAL,
      systemAction: thresholdConfig.actions.CONDITIONAL,
    };
  }
  return {
    status: thresholdConfig.labels.DISQUALIFIED,
    systemAction: thresholdConfig.actions.DISQUALIFIED,
  };
}

function buildPromptRubricCriteria(rubric = getRubric()) {
  return rubric.criteria.map((c) => ({
    ref_id: c.refId,
    module: c.module,
    parameter: c.parameter,
    max_weight: c.maxWeight,
    raw_max: getCriterionRawMax(c),
    requires_reference_field: c.requiresReferenceField || null,
    allowed_options: c.allowedOptions.map((o) => ({ label: o.label, score: o.score })),
  }));
}

const LEGACY_OPTION_ALIASES = Object.freeze({
  'M1-Q1': Object.freeze({
    '100% advance payment': Object.freeze({ label: '50-100% Advance Payment', score: 0 }),
  }),
  'M1-Q3': Object.freeze({
    'for destination only': Object.freeze({ label: 'FOR Destination Only (No Door Delivery)', score: 3 }),
  }),
  'M3-Q1': Object.freeze({
    'iso 9001:2015 verified upload': Object.freeze({ label: 'ISO Certification Verified Upload', score: 5 }),
  }),
  'M3-Q2': Object.freeze({
    '< 500 ppm defect rate': Object.freeze({ label: '< 0.05% Defect Rate', score: 5 }),
    '500 - 1000 ppm': Object.freeze({ label: '0.05% - 0.1%', score: 3 }),
    '> 1000 ppm': Object.freeze({ label: '> 0.1%', score: 1 }),
  }),
  'M5-Q1': Object.freeze({
    '>= 3x turnover': Object.freeze({ label: 'More than ₹5 Cr', score: 5 }),
    '1.5x - 3x turnover': Object.freeze({ label: '₹1 Cr to ₹5 Cr', score: 3 }),
    '< 1.5x turnover': Object.freeze({ label: 'Less than ₹1 Cr', score: 0 }),
  }),
});

function normalizeLegacyOptionAlias(refId, rawLabel) {
  if (!refId || typeof rawLabel !== 'string') return null;
  const cleaned = rawLabel.replace(/\s*\([^)]*pts?[^)]*\)\s*$/i, '').trim().toLowerCase();
  const byRef = LEGACY_OPTION_ALIASES[refId];
  return (byRef && byRef[cleaned]) || null;
}

function parseAdvancePaymentRawScore(text) {
  const str = String(text || '');
  const match = /\b(\d+(?:\.\d+)?)\s*%\s*(?:advance(?:\s+payment)?|upfront)\b/i.exec(str)
    || /\badvance(?:\s+payment)?\s*(?:of|:|-)?\s*(\d+(?:\.\d+)?)\s*%/i.exec(str);
  if (!match) return null;
  const pct = Number(match[1]);
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return null;
  return pct < 50 ? 1 : 0;
}

function parseDefectRatePercent(text) {
  const str = String(text || '');
  const ppmMatch = /\b(\d+(?:,\d+)*(?:\.\d+)?)\s*ppm\b/i.exec(str);
  if (ppmMatch) {
    const ppm = Number(ppmMatch[1].replace(/,/g, ''));
    if (Number.isFinite(ppm) && ppm >= 0) {
      return { percent: ppm / 10000, source: 'ppm' };
    }
  }
  const pctMatch =
    /\b(?:defect|rejection)\s+rate\s*[:=-]?\s*[<>≤≥=]?\s*(\d+(?:\.\d+)?)\s*%/i.exec(str) ||
    /\b(\d+(?:\.\d+)?)\s*%\s*(?:defect|rejection)/i.exec(str) ||
    /[<>≤≥=]?\s*(\d+(?:\.\d+)?)\s*%/i.exec(str);
  if (pctMatch) {
    const pct = Number(pctMatch[1]);
    if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
      return { percent: pct, source: 'percent' };
    }
  }
  return null;
}

function mapDefectPercentToRawScore(percent) {
  if (!Number.isFinite(percent) || percent < 0) return null;
  if (percent < 0.05) return 5;
  if (percent <= 0.1) return 3;
  return 1;
}

function parseTurnoverInCrores(text) {
  const str = String(text || '');
  const crMatch = /\b(?:₹|rs\.?|inr)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:cr(?:ore)?s?)\b/i.exec(str);
  if (crMatch) {
    const val = Number(crMatch[1].replace(/,/g, ''));
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  const lakhMatch = /\b(?:₹|rs\.?|inr)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:lakhs?|lacs?)\b/i.exec(str);
  if (lakhMatch) {
    const val = Number(lakhMatch[1].replace(/,/g, ''));
    return Number.isFinite(val) && val >= 0 ? val / 100 : null;
  }
  const rupeeMatch = /(?:₹|rs\.?|inr)\s*(\d+(?:,\d+)+(?:\.\d+)?|\d{7,}(?:\.\d+)?)/i.exec(str);
  if (rupeeMatch) {
    const val = Number(rupeeMatch[1].replace(/,/g, ''));
    return Number.isFinite(val) && val >= 0 ? val / 10000000 : null;
  }
  return null;
}

function mapTurnoverCroresToRawScore(crores) {
  if (!Number.isFinite(crores) || crores < 0) return null;
  if (crores > 5) return 5;
  if (crores >= 1) return 3;
  return 0;
}


function formatSelectionCapNote(effectiveWeighted, evidenceWeighted, maxWeight) {
  const effStr = Number(effectiveWeighted ?? 0).toFixed(2);
  const evStr = Number(evidenceWeighted ?? 0).toFixed(2);
  const maxStr = Number(maxWeight ?? 0).toFixed(2);
  return `Capped at your selection: ${effStr} / ${maxStr} pts (document supports ${evStr} / ${maxStr} pts — update Compliance Option to claim higher).`;
}

function appendSelectionCapNote(reasoning, capNote) {
  const base = typeof reasoning === 'string' ? reasoning.trim() : '';
  if (!capNote) return base;
  const cleaned = base.replace(/\s*Capped at your selection:.*?update Compliance Option to claim higher\)\.\s*/gi, ' ').trim();
  return cleaned ? `${cleaned} ${capNote}` : capNote;
}

module.exports = {
  DEFAULT_RUBRIC_VERSION,
  DEFAULT_THRESHOLD_CONFIG_VERSION,
  DEFAULT_RAW_SCORE_MAX,
  NOT_APPLICABLE_OPTION_VALUE,
  RUBRICS,
  THRESHOLD_CONFIGS,
  LEGACY_OPTION_ALIASES,
  roundTwo,
  getCriterionRawMax,
  computeWeightedScore,
  isNotApplicableValue,
  isCriterionNotApplicable,
  computeRubricMeta,
  getRubric,
  listRubricVersions,
  getThresholdConfig,
  resolveQualificationStatus,
  buildPromptRubricCriteria,
  normalizeLegacyOptionAlias,
  parseAdvancePaymentRawScore,
  parseDefectRatePercent,
  mapDefectPercentToRawScore,
  parseTurnoverInCrores,
  mapTurnoverCroresToRawScore,
  formatSelectionCapNote,
  appendSelectionCapNote,
};
