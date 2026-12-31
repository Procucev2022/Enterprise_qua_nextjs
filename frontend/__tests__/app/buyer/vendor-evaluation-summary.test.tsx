import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import VendorEvaluationSummary, {
  isBuyerUploaded,
  isProcucevVendor,
  isRfqOrPoSummary,
} from '@/app/buyer/vendor-evaluation-summary';
import { useApp } from '@/lib/store';
import { fetchEvaluationDocumentBlob, fetchVendorEvaluation360Requests } from '@/lib/vendorEvaluation360Client';
import { fetchAllVendors } from '@/lib/rfqClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import {
  LOADING_INDICATOR_TEST_IDS,
  VENDOR_EVALUATION_DOCUMENT_LIST_LIMIT,
  VENDOR_EVALUATION_GATE_SCORE,
  VENDOR_EVALUATION_PILLARS,
} from '@/lib/constants';
import type {
  QuestionEvaluationItem,
  VendorEntry,
  VendorEvaluation360Record,
  VendorEvaluationDocument,
  VendorEvaluationRecord,
} from '@/lib/types';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

jest.mock('@/lib/vendorEvaluation360Client', () => {
  const actual = jest.requireActual('@/lib/vendorEvaluation360Client');
  return {
    ...actual,
    fetchVendorEvaluation360Requests: jest.fn(),
  };
});

jest.mock('@/lib/rfqClient', () => ({
  fetchAllVendors: jest.fn(),
}));

const mockedUseApp = useApp as jest.Mock;
const mockedFetchEval360 = fetchVendorEvaluation360Requests as jest.MockedFunction<typeof fetchVendorEvaluation360Requests>;
const mockedFetchAllVendors = fetchAllVendors as jest.MockedFunction<typeof fetchAllVendors>;
const SUMMARY = UI_STRINGS.vendorEvaluationSummary;
const NOT_RECORDED = UI_STRINGS.recordPlaceholders.notRecorded;
const NOT_EVALUATED = UI_STRINGS.recordPlaceholders.notEvaluated;
const NOT_APPLICABLE = UI_STRINGS.recordPlaceholders.notApplicable;
const PICKER_LABEL = SUMMARY.pickerAriaLabel;
const SEARCH_PLACEHOLDER = SUMMARY.searchPlaceholder;

const QUESTIONS: QuestionEvaluationItem[] = [
  {
    refId: 'M1-Q1',
    pillarId: 'M1',
    pillarName: 'Commercial Terms',
    criteria: 'Payment terms compliance',
    attachmentName: 'terms.pdf',
    attachmentVerified: true,
    score: 4.8,
    weightedScore: 6,
    remarks: 'Confirmed Net 45 days.',
  },
  {
    refId: 'M2-Q1',
    pillarId: 'M2',
    pillarName: 'Technical Capabilities',
    criteria: 'Machining precision DIN standard',
    attachmentName: 'spec.pdf',
    attachmentVerified: false,
    score: 4.5,
    weightedScore: 3.5,
    remarks: 'All CNC tolerances within 0.01mm.',
  },
  {
    refId: 'M3-Q1',
    pillarId: 'M3',
    pillarName: 'Quality & Warranty',
    criteria: 'ISO 9001 certification',
    attachmentName: 'iso.pdf',
    attachmentVerified: true,
    score: 5,
    weightedScore: 5,
    remarks: 'Valid through 2028.',
  },
  {
    refId: 'M4-Q1',
    pillarId: 'M4',
    pillarName: 'Operational Delivery',
    criteria: 'On-time delivery performance history',
    attachmentName: 'log.xlsx',
    attachmentVerified: true,
    score: 4.6,
    weightedScore: 4.8,
    remarks: '98.5% on-time dispatch.',
  },
  {
    refId: 'M5-Q1',
    pillarId: 'M5',
    pillarName: 'Financial Stability',
    criteria: 'Audited financial balance sheets',
    attachmentName: 'audit.pdf',
    attachmentVerified: true,
    score: 4.7,
    weightedScore: 2.5,
    remarks: 'Positive working capital.',
  },
  {
    refId: 'M6-Q1',
    pillarId: 'M6',
    pillarName: 'Governance & ESG',
    criteria: 'ESG environmental policy adherence',
    attachmentName: '',
    attachmentVerified: false,
    score: 4.5,
    weightedScore: 2.5,
    remarks: 'Zero environmental violations.',
  },
];

function moduleScore(weightedScore: number, remarks: string) {
  return { score: weightedScore * 4, maxScore: 100, weight: 0, weightedScore, remarks };
}

function buildDocuments(count: number): VendorEvaluationDocument[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `doc-${i + 1}`,
    name: `Compliance_Doc_${i + 1}.pdf`,
    type: 'Quality Assurance',
    uploadDate: '2026-02-28',
    verified: i % 2 === 0,
    status: i % 2 === 0 ? 'Verified' : 'Pending Review',
  }));
}

function buildRecord(overrides: Partial<VendorEvaluationRecord> = {}): VendorEvaluationRecord {
  return {
    id: 'eval-1',
    vendorId: 'VN-100',
    vendorName: 'Alpha Pumps Ltd.',
    contactPerson: 'Asha Rao',
    email: 'asha@alpha.test',
    phone: '+91 90000 00001',
    category: 'Mechanical',
    submissionDate: '2026-02-28',
    status: 'PREFERRED ENTERPRISE SUPPLIER',
    overallScore: 94,
    moduleScores: {
      commercial: moduleScore(23.5, 'Fixed price for 12 months.'),
      technical: moduleScore(14.2, 'Robotic CNC lines in use.'),
      quality: moduleScore(19.1, 'ISO 9001 certified.'),
      delivery: moduleScore(18.8, 'Committed lead time.'),
      financial: moduleScore(9.4, 'Positive working capital.'),
      governance: moduleScore(9, 'ESG policy in force.'),
    },
    documents: [],
    questionBreakdown: QUESTIONS,
    systemAction: 'Full Qualification Approved',
    ...overrides,
  };
}

function buildVendor(overrides: Partial<VendorEntry>): VendorEntry {
  return {
    id: '',
    name: '',
    contactPerson: '',
    phone: '',
    email: '',
    majorCategory: '',
    minorCategories: [],
    location: '',
    rating: 0,
    source: 'buyer_uploaded',
    ...overrides,
  };
}

function mockStore(overrides: Record<string, unknown> = {}) {
  const store = {
    buyerVendors: [],
    vendorEvaluations: [],
    setActiveEvaluationRecord: jest.fn(),
    showToast: jest.fn(),
    ...overrides,
  };
  mockedUseApp.mockReturnValue(store);
  return store;
}

describe('isBuyerUploaded and isProcucevVendor', () => {
  it('treats missing supplier input as a Procucev supplier', () => {
    expect(isBuyerUploaded(null)).toBe(false);
    expect(isBuyerUploaded(undefined)).toBe(false);
    expect(isProcucevVendor(null)).toBe(true);
    expect(isProcucevVendor(undefined)).toBe(true);
  });

  it.each(['buyer_uploaded', 'vendor_master_ingestion', 'historical_purchase_dump', 'buyer_manual', 'buyer_excel', 'buyer', 'bulk_buyer_feed', 'ingestion_batch', 'po_purchase_dump'])(
    'classifies source %s as buyer-uploaded',
    (source) => {
      expect(isBuyerUploaded({ source })).toBe(true);
      expect(isProcucevVendor({ source })).toBe(false);
    }
  );

  it('classifies a supplier by its buyer ownership fields', () => {
    expect(isBuyerUploaded({ source: 'any', addedByBuyerCompany: 'Acme Ltd' })).toBe(true);
    expect(isBuyerUploaded({ source: 'any', buyerId: 'buyer-1' })).toBe(true);
    expect(isBuyerUploaded({ source: 'any', buyerAccountId: 'acc-1' })).toBe(true);
  });

  it('does not treat a Procucev source or a supplier with no ownership as buyer-uploaded', () => {
    expect(isBuyerUploaded({ source: 'procucev_network' })).toBe(false);
    expect(isBuyerUploaded({})).toBe(false);
    expect(isProcucevVendor({ source: 'procucev_network' })).toBe(true);
  });

  it('never infers ownership from the supplier id prefix', () => {
    for (const id of ['v-hist-001', 'v-navin-002', 'vm-003', 'v-ingest-004', 'v-buyer-005']) {
      expect(isBuyerUploaded({ id, source: 'any' } as Partial<VendorEntry>)).toBe(false);
    }
  });
});

describe('buyer evaluation summary: full evaluation record', () => {
  it('shows the simplified summary card with vendor name, evaluation status and vendor score only', () => {
    mockStore();
    const onBack = jest.fn();
    render(<VendorEvaluationSummary evaluationRecord={buildRecord()} onBack={onBack} />);

    const summaryTable = screen.getByTestId('vendor-evaluation-summary-table');
    expect(summaryTable).toBeInTheDocument();

    // Contains only vendor name, evaluation status, and vendor score
    expect(within(summaryTable).getByText('Alpha Pumps Ltd.')).toBeInTheDocument();
    expect(within(summaryTable).getByText('PREFERRED ENTERPRISE SUPPLIER')).toBeInTheDocument();
    expect(within(summaryTable).getByText('94%')).toBeInTheDocument();

    // Table header columns
    expect(within(summaryTable).getByText(SUMMARY.colVendorName)).toBeInTheDocument();
    expect(within(summaryTable).getByText(SUMMARY.colEvaluationStatus)).toBeInTheDocument();
    expect(within(summaryTable).getByText(SUMMARY.colVendorScore)).toBeInTheDocument();

    // Removed unnecessary details
    expect(within(summaryTable).queryByText('Asha Rao')).not.toBeInTheDocument();
    expect(within(summaryTable).queryByText('asha@alpha.test')).not.toBeInTheDocument();
    expect(within(summaryTable).queryByText('+91 90000 00001')).not.toBeInTheDocument();
    expect(within(summaryTable).queryByText(/2026-02-28/)).not.toBeInTheDocument();
    expect(within(summaryTable).queryByText('Full Qualification Approved')).not.toBeInTheDocument();
    expect(within(summaryTable).queryByText('VN-100')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: SUMMARY.backAction }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('no longer offers the export, override, CAPA or preview actions', () => {
    mockStore();
    render(<VendorEvaluationSummary evaluationRecord={buildRecord({ documents: buildDocuments(2) })} />);

    expect(screen.queryByText(/Export PDF Report/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Override AI Score/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Trigger CAPA Action/)).not.toBeInTheDocument();
    expect(screen.queryByText('Preview')).not.toBeInTheDocument();
  });

  it('shows each pillar with its name, weight and the score and remarks from the record', () => {
    mockStore();
    render(<VendorEvaluationSummary evaluationRecord={buildRecord()} />);

    for (const pillar of VENDOR_EVALUATION_PILLARS) {
      expect(screen.getAllByText(pillar.name).length).toBeGreaterThanOrEqual(1);
    }
    expect(screen.getByText(formatString(SUMMARY.pillarPoints, { score: 23.5, weight: 25 }))).toBeInTheDocument();
    expect(screen.getByText(formatString(SUMMARY.pillarPoints, { score: 9, weight: 10 }))).toBeInTheDocument();
    expect(screen.getByText('Fixed price for 12 months.')).toBeInTheDocument();
    expect(screen.getByText('ESG policy in force.')).toBeInTheDocument();
    expect(screen.queryByText(NOT_EVALUATED)).not.toBeInTheDocument();
  });

  it('lists the first attachments and counts the rest against the list limit on management view', () => {
    mockedFetchEval360.mockResolvedValue({
      records: [],
      summary: { totalRequests: 0, completedCount: 0, pendingCount: 0, totalDocuments: 0, totalEvaluated: 0, totalPending: 0 } as any,
    });
    mockedFetchAllVendors.mockResolvedValue({ vendors: [], total: 0 } as any);
    mockStore();
    const documents = buildDocuments(14);
    render(<VendorEvaluationSummary portalMode="management" evaluationRecord={buildRecord({ documents })} />);

    expect(screen.getByText(`Compliance_Doc_${VENDOR_EVALUATION_DOCUMENT_LIST_LIMIT}.pdf`)).toBeInTheDocument();
    expect(screen.queryByText('Compliance_Doc_13.pdf')).not.toBeInTheDocument();
    const rest = documents.length - VENDOR_EVALUATION_DOCUMENT_LIST_LIMIT;
    expect(screen.getByText(formatString(SUMMARY.docMoreCount, { count: rest }))).toBeInTheDocument();
    expect(screen.getByText(formatString(SUMMARY.documentsHeading, { count: 14 }))).toBeInTheDocument();
    expect(screen.getByText(formatString(SUMMARY.documentsBadgeVerified, { verified: 7, total: 14 }))).toBeInTheDocument();
    expect(screen.getAllByText(SUMMARY.docStatusVerified).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(SUMMARY.attachmentPendingReview).length).toBeGreaterThanOrEqual(1);
  });
});

describe('buyer evaluation summary: criteria matrix', () => {
  it('filters the matrix by pillar and shows every criterion for all pillars', () => {
    mockStore();
    render(<VendorEvaluationSummary evaluationRecord={buildRecord()} />);

    fireEvent.click(screen.getByRole('button', { name: 'M1' }));
    expect(screen.getByText('Payment terms compliance')).toBeInTheDocument();
    expect(screen.queryByText('Machining precision DIN standard')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'M2' }));
    expect(screen.getByText('Machining precision DIN standard')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'M3' }));
    expect(screen.getByText('ISO 9001 certification')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'M4' }));
    expect(screen.getByText('On-time delivery performance history')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'M5' }));
    expect(screen.getByText('Audited financial balance sheets')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'M6' }));
    expect(screen.getByText('ESG environmental policy adherence')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: SUMMARY.filterAll }));
    expect(screen.getByText('Payment terms compliance')).toBeInTheDocument();
    expect(screen.getByText('Machining precision DIN standard')).toBeInTheDocument();
  });

  it('shows the attachment state, score and remarks of each criterion on management view', () => {
    mockedFetchEval360.mockResolvedValue({
      records: [],
      summary: { totalRequests: 0, completedCount: 0, pendingCount: 0, totalDocuments: 0, totalEvaluated: 0, totalPending: 0 } as any,
    });
    mockedFetchAllVendors.mockResolvedValue({ vendors: [], total: 0 } as any);
    mockStore();
    render(<VendorEvaluationSummary portalMode="management" evaluationRecord={buildRecord()} />);

    expect(screen.getByText('terms.pdf')).toBeInTheDocument();
    expect(screen.getAllByText(SUMMARY.attachmentVerifiedBadge).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(SUMMARY.attachmentPendingReview).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(SUMMARY.noAttachmentOnRecord).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(formatString(SUMMARY.scoreOutOfFive, { score: '4.8' }))).toBeInTheDocument();
    expect(screen.getByText(formatString(SUMMARY.weightedPercent, { value: '6.00' }))).toBeInTheDocument();
    expect(screen.getByText('"Confirmed Net 45 days."')).toBeInTheDocument();
  });

  it('lists each pillar with its weight, and marks every score not evaluated when the record has no criteria (management view)', () => {
    mockedFetchEval360.mockResolvedValue({
      records: [],
      summary: { totalRequests: 0, completedCount: 0, pendingCount: 0, totalDocuments: 0, totalEvaluated: 0, totalPending: 0 } as any,
    });
    mockedFetchAllVendors.mockResolvedValue({ vendors: [], total: 0 } as any);
    mockStore();
    render(<VendorEvaluationSummary portalMode="management" evaluationRecord={buildRecord({ questionBreakdown: [] })} />);

    expect(screen.getByText(SUMMARY.matrixNoScores)).toBeInTheDocument();
    expect(screen.getByText(formatString(SUMMARY.pillarCriteriaName, { name: 'Commercial Terms', weight: 25 }))).toBeInTheDocument();
    expect(screen.getByText(formatString(SUMMARY.pillarCriteriaName, { name: 'Governance & ESG', weight: 10 }))).toBeInTheDocument();
    // Six matrix rows with two score cells each, plus one attachment status per pillar card.
    expect(screen.getAllByText(NOT_EVALUATED)).toHaveLength(18);
    expect(screen.getAllByText(SUMMARY.noCriteriaOnRecord)).toHaveLength(6);
    expect(screen.queryByText('0.0 / 5.0')).not.toBeInTheDocument();
    expect(screen.queryByText('Payment terms compliance')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'M3' }));
    expect(screen.getByText(formatString(SUMMARY.pillarCriteriaName, { name: 'Quality & Warranty', weight: 20 }))).toBeInTheDocument();
    expect(screen.queryByText(formatString(SUMMARY.pillarCriteriaName, { name: 'Commercial Terms', weight: 25 }))).not.toBeInTheDocument();
  });

  it('shows the pillar score as not evaluated when the record has no module scores (management view)', () => {
    mockedFetchEval360.mockResolvedValue({
      records: [],
      summary: { totalRequests: 0, completedCount: 0, pendingCount: 0, totalDocuments: 0, totalEvaluated: 0, totalPending: 0 } as any,
    });
    mockedFetchAllVendors.mockResolvedValue({ vendors: [], total: 0 } as any);
    mockStore();
    const record = buildRecord({
      questionBreakdown: [],
      moduleScores: undefined as unknown as VendorEvaluationRecord['moduleScores'],
    });
    render(<VendorEvaluationSummary portalMode="management" evaluationRecord={record} />);

    expect(screen.queryByText('24 / 25 pts')).not.toBeInTheDocument();
    expect(screen.queryByText('Fixed price for 12 months.')).not.toBeInTheDocument();
    // Six pillar scores, six attachment statuses and twelve matrix score cells.
    expect(screen.getAllByText(NOT_EVALUATED)).toHaveLength(24);
    expect(screen.getAllByText(NOT_RECORDED).length).toBeGreaterThanOrEqual(6);
  });

  it('shows each criterion with a missing reference, text or score as not recorded or not evaluated (management view)', () => {
    mockedFetchEval360.mockResolvedValue({
      records: [],
      summary: { totalRequests: 0, completedCount: 0, pendingCount: 0, totalDocuments: 0, totalEvaluated: 0, totalPending: 0 } as any,
    });
    mockedFetchAllVendors.mockResolvedValue({ vendors: [], total: 0 } as any);
    mockStore();
    const sparse = {
      refId: '',
      pillarId: 'M1',
      pillarName: 'Commercial Terms',
      criteria: '',
      attachmentName: '',
      attachmentVerified: false,
      score: undefined,
      weightedScore: undefined,
      remarks: '   ',
    } as unknown as QuestionEvaluationItem;
    render(<VendorEvaluationSummary portalMode="management" evaluationRecord={buildRecord({ questionBreakdown: [sparse] })} />);

    expect(screen.getAllByText(NOT_RECORDED).length).toBeGreaterThanOrEqual(3);
    // Two score cells on the sparse criterion, plus one attachment status for each of M2 to M6 (no criteria).
    expect(screen.getAllByText(NOT_EVALUATED)).toHaveLength(7);
  });

  it('summarises each pillar\'s attachments from the criteria the record holds (management view)', () => {
    mockedFetchEval360.mockResolvedValue({
      records: [],
      summary: { totalRequests: 0, completedCount: 0, pendingCount: 0, totalDocuments: 0, totalEvaluated: 0, totalPending: 0 } as any,
    });
    mockedFetchAllVendors.mockResolvedValue({ vendors: [], total: 0 } as any);
    mockStore();
    const questions: QuestionEvaluationItem[] = [
      { ...QUESTIONS[0], refId: 'M1-Q1', attachmentName: 'a.pdf', attachmentVerified: true },
      { ...QUESTIONS[0], refId: 'M1-Q2', attachmentName: 'b.pdf', attachmentVerified: false },
      { ...QUESTIONS[1], refId: 'M2-Q1', attachmentName: '', attachmentVerified: false },
      { ...QUESTIONS[2], refId: 'M3-Q1', attachmentName: 'c.pdf', attachmentVerified: true },
    ];
    render(<VendorEvaluationSummary portalMode="management" evaluationRecord={buildRecord({ questionBreakdown: questions })} />);

    expect(screen.getByText(formatString(SUMMARY.attachmentsUploaded, { uploaded: 2, total: 2 }))).toBeInTheDocument();
    expect(screen.getByText(formatString(SUMMARY.attachmentsVerified, { verified: 1, uploaded: 2 }))).toBeInTheDocument();
    expect(screen.getByText(formatString(SUMMARY.attachmentsUploaded, { uploaded: 0, total: 1 }))).toBeInTheDocument();
    expect(screen.getByText(formatString(SUMMARY.attachmentsUploaded, { uploaded: 1, total: 1 }))).toBeInTheDocument();
    expect(screen.getByText(SUMMARY.attachmentsAllVerified)).toBeInTheDocument();
    // M4, M5 and M6 have no criteria on the record.
    expect(screen.getAllByText(SUMMARY.noCriteriaOnRecord)).toHaveLength(3);
    expect(screen.getAllByText(NOT_EVALUATED)).toHaveLength(3);
  });
});

describe('buyer evaluation summary: values not on record', () => {
  it('omits contact, email, phone and category from the summary card and leaves out the submitted line', () => {
    mockStore();
    const record = buildRecord({
      vendorId: '',
      contactPerson: '',
      email: '   ',
      phone: '',
      category: '',
      submissionDate: '',
    });
    render(<VendorEvaluationSummary evaluationRecord={record} />);

    const summaryTable = screen.getByTestId('vendor-evaluation-summary-table');
    expect(within(summaryTable).queryByText(SUMMARY.submittedLabel, { exact: false })).not.toBeInTheDocument();
    for (const invented of ['Authorized Representative', 'Enterprise Supplier', 'General Industrial', 'N/A', 'v-001', '2026-03-01']) {
      expect(screen.queryByText(invented)).not.toBeInTheDocument();
    }
  });

  it('omits contact fields from the summary card even when provided on the record', () => {
    mockStore();
    render(<VendorEvaluationSummary evaluationRecord={buildRecord({ contactPerson: 'Jane Doe', email: 'jane@example.com', phone: '+91 99999 88888' })} />);

    const summaryTable = screen.getByTestId('vendor-evaluation-summary-table');
    expect(within(summaryTable).queryByText('Jane Doe')).not.toBeInTheDocument();
    expect(within(summaryTable).queryByText('jane@example.com')).not.toBeInTheDocument();
    expect(within(summaryTable).queryByText('+91 99999 88888')).not.toBeInTheDocument();
  });

  it('reads a numeric score sent as text and treats other text as not evaluated', () => {
    mockStore();
    const { unmount } = render(
      <VendorEvaluationSummary evaluationRecord={buildRecord({ overallScore: '88' as unknown as number })} />
    );
    expect(screen.getByText('88%')).toBeInTheDocument();
    unmount();

    for (const score of ['abc', '   ', null]) {
      const view = render(
        <VendorEvaluationSummary evaluationRecord={buildRecord({ overallScore: score as unknown as number })} />
      );
      expect(screen.getByText(NOT_APPLICABLE)).toBeInTheDocument();
      view.unmount();
    }
  });

  it('shows the evaluation status and score accurately when below the threshold', () => {
    mockStore();
    render(
      <VendorEvaluationSummary
        evaluationRecord={buildRecord({ overallScore: 72, status: 'CONDITIONAL / UNDER REVIEW' })}
      />
    );

    expect(screen.getByText('CONDITIONAL / UNDER REVIEW')).toBeInTheDocument();
    expect(screen.getByText('72%')).toBeInTheDocument();
  });

  it('shows a disqualified status and shows any other status exactly as written', () => {
    mockStore();
    const { unmount } = render(
      <VendorEvaluationSummary evaluationRecord={buildRecord({ overallScore: 54, status: 'DISQUALIFIED SUPPLIER' })} />
    );
    expect(screen.getByText('DISQUALIFIED SUPPLIER')).toBeInTheDocument();
    unmount();

    render(
      <VendorEvaluationSummary
        evaluationRecord={buildRecord({ status: 'NON-COMPLIANT / REJECTED' as unknown as VendorEvaluationRecord['status'] })}
      />
    );
    expect(screen.getByText('NON-COMPLIANT / REJECTED')).toBeInTheDocument();
  });

  it('shows a not-evaluated status when the record holds no status', () => {
    mockStore();
    render(<VendorEvaluationSummary evaluationRecord={buildRecord({ status: undefined as unknown as VendorEvaluationRecord['status'] })} />);

    expect(screen.getAllByText(NOT_EVALUATED).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('94%')).toBeInTheDocument();
  });

  it('shows the document area as empty when the record holds no attachments on management view', () => {
    mockedFetchEval360.mockResolvedValue({
      records: [],
      summary: { totalRequests: 0, completedCount: 0, pendingCount: 0, totalDocuments: 0, totalEvaluated: 0, totalPending: 0 } as any,
    });
    mockedFetchAllVendors.mockResolvedValue({ vendors: [], total: 0 } as any);
    mockStore();
    render(<VendorEvaluationSummary portalMode="management" evaluationRecord={buildRecord({ documents: [] })} />);

    expect(screen.getAllByText(SUMMARY.documentsEmptyTitle)).toHaveLength(2);
    expect(screen.getByText(SUMMARY.documentsEmptyBody)).toBeInTheDocument();
  });

  it('shows not recorded for attachment fields the record leaves blank on management view', () => {
    mockedFetchEval360.mockResolvedValue({
      records: [],
      summary: { totalRequests: 0, completedCount: 0, pendingCount: 0, totalDocuments: 0, totalEvaluated: 0, totalPending: 0 } as any,
    });
    mockedFetchAllVendors.mockResolvedValue({ vendors: [], total: 0 } as any);
    mockStore();
    const blank = { id: 'doc-blank', name: '', type: '', uploadDate: '', verified: false, status: '' } as unknown as VendorEvaluationDocument;
    render(<VendorEvaluationSummary portalMode="management" evaluationRecord={buildRecord({ documents: [blank] })} />);

    expect(screen.getAllByText(NOT_RECORDED).length).toBeGreaterThanOrEqual(4);
  });
});

describe('buyer evaluation summary: supplier picker', () => {
  const alpha = buildVendor({ id: 'v-101', name: 'Alpha Machining Works', majorCategory: 'Mechanical' });
  const beta = buildVendor({ id: 'v-102', name: 'Beta Polymer Systems', majorCategory: 'Polymers', source: 'buyer_manual' });
  const gamma = buildVendor({ id: 'v-103', name: 'Gamma Fabrication', majorCategory: 'Fabrication' });
  const procucev = buildVendor({ id: 'v-900', name: 'Procucev Net Co', source: 'procucev_network' });
  const betaRecord = buildRecord({
    id: 'eval-beta',
    vendorId: 'v-102',
    vendorName: 'Beta Polymer Systems',
    category: 'Polymers',
    overallScore: 76,
    status: 'CONDITIONAL / UNDER REVIEW',
  });
  const gammaRecord = buildRecord({
    id: 'eval-gamma',
    vendorId: 'v-103',
    vendorName: 'Gamma Fabrication',
    category: 'Fabrication',
    overallScore: 94,
  });

  it('lists buyer-uploaded suppliers, and selecting one with an evaluation shows its record', () => {
    const store = mockStore({
      buyerVendors: [alpha, beta, gamma, procucev],
      vendorEvaluations: [betaRecord, gammaRecord],
    });
    render(<VendorEvaluationSummary />);

    expect(screen.getAllByText('Alpha Machining Works').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Internal Vendor')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    expect(screen.queryByRole('button', { name: /Procucev Net Co/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Gamma Fabrication/ })).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), { target: { value: 'Beta' } });
    expect(screen.getByText(formatString(SUMMARY.foundOne, { count: 1 }))).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Beta Polymer Systems/ }));

    expect(store.setActiveEvaluationRecord).toHaveBeenCalledWith(expect.objectContaining({ vendorId: 'v-102' }));
    expect(store.showToast).toHaveBeenCalledWith(
      SUMMARY.companySelectedTitle,
      formatString(SUMMARY.companySelectedMessage, { name: 'Beta Polymer Systems' }),
      'info'
    );
    expect(screen.getByText('76%')).toBeInTheDocument();
    expect(screen.getByText('CONDITIONAL / UNDER REVIEW')).toBeInTheDocument();
  });

  it('shows a supplier without an evaluation with its own details and every score not evaluated', () => {
    const store = mockStore({ buyerVendors: [alpha, beta], vendorEvaluations: [betaRecord] });
    render(<VendorEvaluationSummary />);

    expect(screen.getAllByText('Alpha Machining Works').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(NOT_EVALUATED).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('Authorized Representative')).not.toBeInTheDocument();
    expect(store.setActiveEvaluationRecord).not.toHaveBeenCalled();
    expect(screen.getByText(NOT_APPLICABLE)).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    fireEvent.click(screen.getByRole('button', { name: /Beta Polymer Systems/ }));
    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    fireEvent.click(screen.getByRole('button', { name: /Alpha Machining Works/ }));
    expect(store.setActiveEvaluationRecord).toHaveBeenLastCalledWith(null);
  });

  it('shows each listed supplier score, or not evaluated when it has none', () => {
    mockStore({ buyerVendors: [alpha, beta, gamma], vendorEvaluations: [betaRecord, gammaRecord] });
    render(<VendorEvaluationSummary />);

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    expect(screen.getByRole('button', { name: /Alpha Machining Works/ })).toHaveTextContent(NOT_APPLICABLE);
    expect(screen.getByRole('button', { name: /Beta Polymer Systems/ })).toHaveTextContent('76%');
    expect(screen.getByRole('button', { name: /Gamma Fabrication/ })).toHaveTextContent('94%');
  });

  it('does not list Procucev network suppliers when none is buyer-uploaded', () => {
    mockStore({ buyerVendors: [procucev] });
    render(<VendorEvaluationSummary />);

    expect(screen.getByText('No evaluation record selected.')).toBeInTheDocument();
    expect(screen.queryByText(/Procucev Net Co/)).not.toBeInTheDocument();
  });

  it('shows the no-match message for a search that finds nothing', () => {
    mockStore({ buyerVendors: [alpha] });
    render(<VendorEvaluationSummary />);

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), { target: { value: 'Nonexistent Corp' } });
    expect(screen.getByText(formatString(SUMMARY.noSearchMatch, { query: 'Nonexistent Corp' }))).toBeInTheDocument();
    expect(screen.getByText(formatString(SUMMARY.foundMany, { count: 0 }))).toBeInTheDocument();
  });

  it('shows the no-suppliers message when the picker has nothing to list', () => {
    mockStore({ vendorEvaluations: [buildRecord({ vendorId: '' })] });
    render(<VendorEvaluationSummary evaluationRecord={buildRecord({ vendorId: '' })} />);

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    expect(screen.getByText(SUMMARY.noSuppliers)).toBeInTheDocument();
  });

  it('closes the picker on an outside click and keeps it open for a click inside', () => {
    mockStore({ buyerVendors: [alpha] });
    render(<VendorEvaluationSummary />);

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    fireEvent.mouseDown(screen.getByPlaceholderText(SEARCH_PLACEHOLDER));
    expect(screen.getByPlaceholderText(SEARCH_PLACEHOLDER)).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByPlaceholderText(SEARCH_PLACEHOLDER)).not.toBeInTheDocument();
  });

  it('shows the not-recorded placeholder in the toast for a supplier with no name', () => {
    const store = mockStore({ buyerVendors: [alpha, buildVendor({ id: 'v-nameless', name: '' })] });
    render(<VendorEvaluationSummary />);

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    fireEvent.click(screen.getByRole('button', { name: new RegExp(NOT_RECORDED) }));
    expect(store.showToast).toHaveBeenCalledWith(
      SUMMARY.companySelectedTitle,
      formatString(SUMMARY.companySelectedMessage, { name: NOT_RECORDED }),
      'info'
    );
  });

  it('selects a supplier without touching the store when no record setter is provided', () => {
    const store = mockStore({ buyerVendors: [alpha, beta], setActiveEvaluationRecord: undefined });
    render(<VendorEvaluationSummary />);

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    fireEvent.click(screen.getByRole('button', { name: /Beta Polymer Systems/ }));
    expect(store.showToast).toHaveBeenCalled();
    expect(screen.getAllByText('Beta Polymer Systems').length).toBeGreaterThanOrEqual(1);
  });

  it('keeps a selection that is still listed when the supplier list changes', () => {
    mockStore({ buyerVendors: [alpha, beta] });
    const { rerender } = render(<VendorEvaluationSummary />);
    expect(screen.getAllByText('Alpha Machining Works').length).toBeGreaterThanOrEqual(1);

    mockStore({ buyerVendors: [beta] });
    rerender(<VendorEvaluationSummary />);
    expect(screen.getAllByText('Beta Polymer Systems').length).toBeGreaterThanOrEqual(1);
  });

  it('skips a supplier with no id and an evaluation with no vendor id', () => {
    mockStore({
      buyerVendors: [buildVendor({ id: '', name: 'No Id Supplier' }), alpha, gamma],
      vendorEvaluations: [buildRecord({ vendorId: '', vendorName: 'Unlisted Record' }), gammaRecord],
    });
    render(<VendorEvaluationSummary />);

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    expect(screen.queryByRole('button', { name: /No Id Supplier/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Unlisted Record/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Gamma Fabrication/ })).toBeInTheDocument();
  });

  it('keeps the record passed in listed even when it is not a buyer upload', () => {
    mockStore({ buyerVendors: [alpha] });
    render(<VendorEvaluationSummary evaluationRecord={buildRecord({ vendorId: 'v-900', vendorName: 'Procucev Net Co' })} />);

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    expect(screen.getByRole('button', { name: /Procucev Net Co/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Alpha Machining Works/ })).toBeInTheDocument();
  });

  it('shows the stored evaluation for the first listed supplier when no record is passed', () => {
    mockStore({ vendorEvaluations: [buildRecord({ vendorId: 'EVAL-STORE-1', vendorName: 'Store Resolved Vendor' })] });
    render(<VendorEvaluationSummary />);

    expect(screen.getAllByText('Store Resolved Vendor').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('94%')).toBeInTheDocument();
  });

  it('shows the first stored evaluation when no supplier can be listed', () => {
    mockStore({ vendorEvaluations: [buildRecord({ vendorId: '', vendorName: 'Unlisted Vendor' })] });
    render(<VendorEvaluationSummary />);

    expect(screen.getAllByText('Unlisted Vendor').length).toBeGreaterThanOrEqual(1);
  });

  it('shows the empty state when the store holds no suppliers, evaluations or record', () => {
    mockStore({ buyerVendors: undefined, vendorEvaluations: undefined });
    render(<VendorEvaluationSummary />);

    expect(screen.getByText(SUMMARY.noEvaluationTitle)).toBeInTheDocument();
  });
});

describe('buyer evaluation summary: empty state', () => {
  it('explains that no evaluation record is selected, with a back action only when one is given', () => {
    mockStore();
    const onBack = jest.fn();
    const { unmount } = render(<VendorEvaluationSummary evaluationRecord={null} />);

    expect(screen.getByText(SUMMARY.noEvaluationTitle)).toBeInTheDocument();
    expect(screen.getByText(SUMMARY.noEvaluationBody)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: SUMMARY.backAction })).not.toBeInTheDocument();
    unmount();

    render(<VendorEvaluationSummary evaluationRecord={null} onBack={onBack} />);
    fireEvent.click(screen.getByRole('button', { name: SUMMARY.backAction }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('renders the summary without a back action when none is given', () => {
    mockStore();
    render(<VendorEvaluationSummary evaluationRecord={buildRecord()} />);

    expect(screen.queryByRole('button', { name: SUMMARY.backAction })).not.toBeInTheDocument();
    expect(screen.getByText('94%')).toBeInTheDocument();
  });
});

describe('buyer evaluation summary: failed reference load', () => {
  it('shows the load failure with a retry instead of the empty state', () => {
    const refreshFromDB = jest.fn();
    mockStore({ isLoadingDB: false, dbConnected: false, refreshFromDB });
    render(<VendorEvaluationSummary />);

    expect(screen.getByText(SUMMARY.loadFailedTitle)).toBeInTheDocument();
    expect(screen.getByText(SUMMARY.loadFailedBody)).toBeInTheDocument();
    expect(screen.queryByText(SUMMARY.noEvaluationTitle)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: SUMMARY.retryAction }));
    expect(refreshFromDB).toHaveBeenCalledTimes(1);
  });

  it('warns that the figures may be out of date when a summary is still shown after a failed load', () => {
    mockStore({ isLoadingDB: false, dbConnected: false });
    render(<VendorEvaluationSummary evaluationRecord={buildRecord()} />);

    expect(screen.getByRole('alert')).toHaveTextContent(SUMMARY.loadFailedStale);
    expect(screen.getByText('94%')).toBeInTheDocument();
  });

  it('shows a loading state, not a failure or the empty state, while the load is still running', () => {
    mockStore({ isLoadingDB: true, dbConnected: false });
    render(<VendorEvaluationSummary />);

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(
      UI_STRINGS.loadingStates.messages.evaluations
    );
    expect(screen.queryByText(SUMMARY.noEvaluationTitle)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('buyer evaluation summary: vendor code, overall score and submitted line', () => {
  const alpha = buildVendor({ id: 'v-101', name: 'Alpha Machining Works', majorCategory: 'Mechanical' });
  const beta = buildVendor({ id: 'v-102', name: 'Beta Polymer Systems', majorCategory: 'Polymers', source: 'buyer_manual' });

  it('does not show the vendor code in the details card or in the supplier picker, and keeps the category', () => {
    mockStore({ buyerVendors: [alpha, beta], vendorEvaluations: [] });
    render(
      <VendorEvaluationSummary
        evaluationRecord={buildRecord({ vendorId: 'v-102', vendorName: 'Beta Polymer Systems', category: 'Polymers' })}
      />
    );

    expect(screen.getAllByText('Polymers').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('v-102')).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    expect(screen.getByRole('button', { name: /Alpha Machining Works/ })).toBeInTheDocument();
    expect(screen.queryByText('v-101')).not.toBeInTheDocument();
    expect(screen.queryByText('v-102')).not.toBeInTheDocument();
  });

  it('shows NA as the overall score when the record holds none', () => {
    mockStore();
    render(<VendorEvaluationSummary evaluationRecord={buildRecord({ overallScore: null as unknown as number })} />);

    expect(screen.getByText(SUMMARY.scoreLabel)).toBeInTheDocument();
    expect(screen.getByText(NOT_APPLICABLE)).toBeInTheDocument();
    expect(screen.queryByText('94%')).not.toBeInTheDocument();
  });

  it('omits the submitted line from the summary card regardless of submission date', () => {
    mockStore();
    for (const submissionDate of ['', '   ', '2026-02-28']) {
      const view = render(<VendorEvaluationSummary evaluationRecord={buildRecord({ submissionDate })} />);
      expect(screen.queryByText(SUMMARY.submittedLabel, { exact: false })).not.toBeInTheDocument();
      expect(screen.queryByText('2026-02-28')).not.toBeInTheDocument();
      view.unmount();
    }
  });
});

describe('buyer evaluation summary: backend vendor roster with directory', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('includes all backend uploaded suppliers alongside manual store vendors and supports search by name, email, or contact', () => {
    const manualVendor = buildVendor({
      id: 'v-manual-1',
      name: 'rtger',
      contactPerson: 'tewrt',
      email: 'ewrfefdsfcsdf@gmail.com',
      majorCategory: 'Engineering Spares - Mechanical',
      source: 'buyer_manual',
    });

    const uploadedVendors = Array.from({ length: 10 }, (_, idx) =>
      buildVendor({
        id: `v-uploaded-${idx + 1}`,
        name: idx === 0 ? 'Veera Solutions Pvt LTD' : `Uploaded Supplier ${idx + 1}`,
        contactPerson: idx === 0 ? 'Veerababu' : `Contact ${idx + 1}`,
        email: idx === 0 ? 'veerababu@procucev.com' : `supplier${idx + 1}@example.com`,
        phone: '9381877013',
        majorCategory: 'Vendor Master',
        source: 'buyer_uploaded',
      })
    );

    const veeraEvaluation = buildRecord({
      id: 'eval-veera',
      vendorId: 'db-veera-id',
      vendorName: 'Veera Solutions Pvt LTD',
      email: 'veerababu@procucev.com',
      category: 'Vendor Master',
      overallScore: 88,
      status: 'PREFERRED ENTERPRISE SUPPLIER',
    });

    const store = mockStore({
      buyerVendors: [manualVendor, ...uploadedVendors],
      vendorEvaluations: [veeraEvaluation],
    });

    render(<VendorEvaluationSummary />);

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    expect(screen.getByText(formatString(SUMMARY.foundMany, { count: 11 }))).toBeInTheDocument();

    // Search by email finds uploaded supplier and loads its evaluation matched by name/email
    fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), {
      target: { value: 'veerababu@procucev.com' },
    });
    expect(screen.getByText(formatString(SUMMARY.foundOne, { count: 1 }))).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Veera Solutions Pvt LTD/ }));

    expect(store.setActiveEvaluationRecord).toHaveBeenCalledWith(expect.objectContaining({ id: 'eval-veera' }));
    expect(screen.getByText('88%')).toBeInTheDocument();

    // Re-open picker and search by contactPerson for another uploaded vendor without evaluation
    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), {
      target: { value: 'Contact 7' },
    });
    expect(screen.getByRole('button', { name: /Uploaded Supplier 7/ })).toBeInTheDocument();
  });

  it('ignores stale localStorage upload history and reflects backend buyerVendors updates consistently across browsers', () => {
    const manualVendor = buildVendor({
      id: 'v-manual-1',
      name: 'rtger',
      source: 'buyer_manual',
    });
    const syncedVendor = buildVendor({
      id: 'v-synced-later',
      name: 'Synced Later Co',
      email: 'later@co.test',
      source: 'buyer_uploaded',
    });

    localStorage.setItem(
      'procucev_vendor_upload_history',
      JSON.stringify([{ id: 'batch-stale', records: [{ name: 'Stale Local Vendor', email: 'stale@co.test' }] }])
    );

    mockStore({ buyerVendors: [manualVendor], currentRole: 'buyer' });
    const { rerender } = render(<VendorEvaluationSummary />);

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    expect(screen.queryByRole('button', { name: /Stale Local Vendor/ })).not.toBeInTheDocument();

    mockStore({ buyerVendors: [manualVendor, syncedVendor], currentRole: 'buyer' });
    rerender(<VendorEvaluationSummary />);
    expect(screen.getByRole('button', { name: /Synced Later Co/ })).toBeInTheDocument();

    mockStore({ buyerVendors: [manualVendor], currentRole: 'category_manager' });
    rerender(<VendorEvaluationSummary />);
    expect(screen.queryByRole('button', { name: /Synced Later Co/ })).not.toBeInTheDocument();
  });

  it('hides unevaluated inactive buyer vendors from future evaluation selection while preserving historical evaluated ones', () => {
    const unevaluatedInactive = buildVendor({
      id: 'v-eval-inact-none',
      name: 'Inactive Without Eval Co',
      source: 'buyer_uploaded',
      isActive: false,
      status: 'INACTIVE',
    });
    const evaluatedInactive = buildVendor({
      id: 'v-eval-inact-hist',
      name: 'Inactive Historical Eval Co',
      source: 'buyer_uploaded',
      isActive: false,
      status: 'INACTIVE',
    });
    const activeVendor = buildVendor({
      id: 'v-eval-act',
      name: 'Active Supplier Co',
      source: 'buyer_uploaded',
    });
    const histEvalRecord = {
      id: 'eval-hist-inactive',
      vendorId: 'v-eval-inact-hist',
      vendorName: 'Inactive Historical Eval Co',
      overallScore: 85,
      pillarScores: {},
    } as any;

    mockStore({
      buyerVendors: [unevaluatedInactive, evaluatedInactive, activeVendor],
      vendorEvaluations: [histEvalRecord],
    });
    render(<VendorEvaluationSummary />);

    fireEvent.click(screen.getByLabelText(PICKER_LABEL));
    expect(screen.getByRole('button', { name: /Active Supplier Co/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Inactive Historical Eval Co/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Inactive Without Eval Co/ })).not.toBeInTheDocument();
  });

  describe('RFQ and PO summary removal from supplier selection dropdown', () => {
    it('isRfqOrPoSummary identifies RFQ, PO summary, and dump candidates while preserving genuine vendor companies', () => {
      expect(isRfqOrPoSummary(null)).toBe(false);
      expect(isRfqOrPoSummary(undefined)).toBe(false);
      expect(isRfqOrPoSummary({})).toBe(false);

      // Positive RFQ candidates
      expect(isRfqOrPoSummary({ name: 'RFQ-001: Structural Steel' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'RFQ - Pipes and Fittings' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'RFQ: Precision Valves' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'RFQ #98432' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'RFQ 101' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'RFQ Summary' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'RFQ' })).toBe(true);
      expect(isRfqOrPoSummary({ id: 'rfq-2024-batch' })).toBe(true);
      expect(isRfqOrPoSummary({ category: 'RFQ Summary' })).toBe(true);
      expect(isRfqOrPoSummary({ majorCategory: 'RFQ' })).toBe(true);

      // Positive PO summary and dump candidates
      expect(isRfqOrPoSummary({ name: 'PO Summary' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'PO_Summary' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'PO-Summary' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'Purchase Order Summary' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'Purchase Orders Summary' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'Historical PO Dump' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'PO Purchase Dump' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'PO Dump' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'PO Data Batch' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'PO-2024-001' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'PO #4500' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'PO' })).toBe(true);
      expect(isRfqOrPoSummary({ name: 'Purchase Order' })).toBe(true);
      expect(isRfqOrPoSummary({ id: 'po-summary-local' })).toBe(true);
      expect(isRfqOrPoSummary({ id: 'po-9876' })).toBe(true);
      expect(isRfqOrPoSummary({ category: 'PO Summary' })).toBe(true);
      expect(isRfqOrPoSummary({ majorCategory: 'Purchase Order Dump' })).toBe(true);
      expect(isRfqOrPoSummary({ vendorName: 'PO Summary' })).toBe(true);

      // Negative genuine vendors
      expect(isRfqOrPoSummary({ id: 'v-1', name: 'Polycab India Limited' })).toBe(false);
      expect(isRfqOrPoSummary({ id: 'v-2', name: 'Polymer Technologies Ltd' })).toBe(false);
      expect(isRfqOrPoSummary({ id: 'v-3', name: 'Power Grid Corporation' })).toBe(false);
      expect(isRfqOrPoSummary({ id: 'v-4', name: 'Posco Steel India' })).toBe(false);
      expect(isRfqOrPoSummary({ id: 'v-5', name: 'Port of Nhava Sheva Logistics' })).toBe(false);
      expect(isRfqOrPoSummary({ id: 'v-6', name: 'Veera Solutions Pvt LTD' })).toBe(false);
      expect(isRfqOrPoSummary({ id: 'v-7', name: 'Alpha Pumps Ltd.' })).toBe(false);
    });

    it('strictly removes RFQs and PO summaries from the dropdown and search results while keeping genuine vendors', () => {
      const genuineVendor1 = buildVendor({
        id: 'v-poly-1',
        name: 'Polycab India Limited',
        source: 'buyer_uploaded',
        majorCategory: 'Electrical',
      });
      const genuineVendor2 = buildVendor({
        id: 'v-alpha-2',
        name: 'Alpha Pumps Ltd.',
        source: 'buyer_uploaded',
        majorCategory: 'Mechanical',
      });
      const genuineVendor3 = buildVendor({
        id: 'v-veera-3',
        name: 'Veera Solutions Pvt LTD',
        source: 'buyer_uploaded',
        majorCategory: 'Valves',
      });

      const rfqItem1 = buildVendor({
        id: 'rfq-item-1',
        name: 'RFQ-2024-001: Structural Steel',
        source: 'buyer_uploaded',
        majorCategory: 'Steel',
      });
      const rfqItem2 = buildVendor({
        id: 'v-rfq-sum',
        name: 'RFQ Summary',
        source: 'buyer_uploaded',
        majorCategory: 'RFQ Summary',
      });
      const poSummaryItem1 = buildVendor({
        id: 'po-sum-1',
        name: 'PO Summary',
        source: 'buyer_uploaded',
        majorCategory: 'Purchase Orders',
      });
      const poDumpItem = buildVendor({
        id: 'v-po-dump',
        name: 'Historical PO Dump',
        source: 'buyer_uploaded',
        majorCategory: 'PO Purchase Dump',
      });
      const poItemNumber = buildVendor({
        id: 'po-10023',
        name: 'PO-10023',
        source: 'buyer_uploaded',
        majorCategory: 'Orders',
      });

      const rfqEvalRecord = buildRecord({
        id: 'eval-rfq',
        vendorId: 'rfq-foreign-1',
        vendorName: 'RFQ #9901: Diesel Generator',
        category: 'Electrical',
      });
      const poEvalRecord = buildRecord({
        id: 'eval-po',
        vendorId: 'po-summary-eval',
        vendorName: 'PO_Summary',
        category: 'PO Summary',
      });

      mockStore({
        buyerVendors: [
          genuineVendor1,
          genuineVendor2,
          genuineVendor3,
          rfqItem1,
          rfqItem2,
          poSummaryItem1,
          poDumpItem,
          poItemNumber,
        ],
        vendorEvaluations: [rfqEvalRecord, poEvalRecord],
      });

      render(<VendorEvaluationSummary />);

      // Open supplier dropdown picker
      fireEvent.click(screen.getByLabelText(PICKER_LABEL));

      // Genuine vendors MUST be present
      expect(screen.getByRole('button', { name: /Polycab India Limited/ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Alpha Pumps Ltd\./ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Veera Solutions Pvt LTD/ })).toBeInTheDocument();

      // RFQs and PO summaries MUST NOT be present
      expect(screen.queryByRole('button', { name: /RFQ-2024-001/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /RFQ Summary/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /RFQ #9901/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /PO Summary/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /PO_Summary/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Historical PO Dump/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /PO-10023/ })).not.toBeInTheDocument();

      // Search for "PO": Genuine vendor "Polycab" matches, but PO summaries must NOT appear
      const searchInput = screen.getByPlaceholderText(SEARCH_PLACEHOLDER);
      fireEvent.change(searchInput, { target: { value: 'PO' } });

      expect(screen.getByRole('button', { name: /Polycab India Limited/ })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /PO Summary/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /PO_Summary/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Historical PO Dump/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /PO-10023/ })).not.toBeInTheDocument();

      // Search for "RFQ": No RFQs exist in options, shows no match
      fireEvent.change(searchInput, { target: { value: 'RFQ' } });
      expect(screen.queryByRole('button', { name: /RFQ-2024-001/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /RFQ Summary/ })).not.toBeInTheDocument();
      expect(screen.getByText(formatString(SUMMARY.noSearchMatch, { query: 'RFQ' }))).toBeInTheDocument();
    });
  });

  describe('Category Manager & Admin portalMode="management"', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    const build360Record = (overrides: Partial<VendorEvaluation360Record> = {}): VendorEvaluation360Record => ({
      id: 'eval360_v1',
      vendorId: 'v-buyer-1',
      vendorCode: 'VC-001',
      vendorName: 'Delta Valves Pvt Ltd',
      contactPerson: 'Ravi Kumar',
      vendorEmail: 'ravi@deltavalves.test',
      vendorPhone: '+91 9876543210',
      majorCategory: 'Mechanical',
      minorCategories: [],
      gstin: null,
      city: 'Pune',
      state: 'Maharashtra',
      pincode: '411001',
      location: 'Pune',
      rating: 4.5,
      vendorSource: 'buyer_uploaded',
      vendorStatus: 'ACTIVE',
      buyerId: 'buyer-org-1',
      buyerName: 'Anita Sharma',
      buyerCompanyName: 'Titan Heavy Industries',
      buyerEmail: 'anita@titan.test',
      buyerPhone: null,
      evaluationNotes: null,
      hasEvaluation: true,
      evaluationStatus: 'COMPLETED',
      evaluationGradeStatus: 'PREFERRED ENTERPRISE SUPPLIER',
      overallScore: 91,
      evaluation: buildRecord({
        id: 'eval-delta',
        vendorId: 'v-buyer-1',
        vendorName: 'Delta Valves Pvt Ltd',
        overallScore: 91,
      }),
      documents: [],
      documentsCount: 0,
      requestedAt: '2026-11-01T10:00:00Z',
      evaluatedAt: '2026-11-02T10:00:00Z',
      vendorCreatedAt: '2026-10-15T10:00:00Z',
      latestActivityAt: '2026-11-02T10:00:00Z',
      ...overrides,
    });

    it('renders the 3 live KPI cards + supplier dropdown toolbar, hides Back button, EVALUATING SUPPLIER COMPANY banner, and Column Settings gear icon, and preserves VENDOR SCORE', async () => {
      const platformVendor = buildVendor({
        id: 'v-proc-1',
        name: 'Veera Solutions Pvt LTD',
        source: 'procucev_network',
        majorCategory: 'Uncategorized (No Past POs)',
      });
      const buyer1Vendor = buildVendor({
        id: 'v-buyer-1',
        name: 'Delta Valves Pvt Ltd',
        source: 'buyer_uploaded',
        buyerId: 'buyer-org-1',
        addedByBuyerCompany: 'Titan Heavy Industries',
        majorCategory: 'Mechanical',
      });
      const buyer2Vendor = buildVendor({
        id: 'v-buyer-2',
        name: 'Sigma Fasteners Co',
        source: 'buyer_uploaded',
        buyerId: 'buyer-org-2',
        buyerEmail: 'ops@omega.test',
        majorCategory: 'Fasteners',
      });

      const completedRec = build360Record();
      const pendingRec = build360Record({
        id: 'eval360_v2',
        vendorId: 'v-buyer-2',
        vendorName: 'Sigma Fasteners Co',
        buyerId: 'buyer-org-2',
        buyerCompanyName: 'Omega Manufacturing',
        hasEvaluation: false,
        evaluationStatus: 'PENDING',
        evaluationGradeStatus: null,
        overallScore: null,
        evaluation: null,
      });

      mockedFetchEval360.mockResolvedValue({
        records: [completedRec, pendingRec],
        summary: { total: 128, completed: 84, pending: 44, withDocuments: 20, avgScore: 88.5 },
      });
      mockedFetchAllVendors
        .mockResolvedValueOnce({
          success: true,
          candidates: [buyer1Vendor, buyer2Vendor] as never,
          pagination: { page: 1, pageSize: 200, total: 2, totalPages: 1 },
        })
        .mockResolvedValueOnce({
          success: true,
          candidates: [platformVendor] as never,
          pagination: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
        });

      mockStore({
        buyerVendors: [platformVendor],
        buyerAccounts: [
          {
            id: 'buyer-org-2',
            organizationName: 'Omega Manufacturing',
            corporateEmail: 'ops@omega.test',
          },
        ],
        vendorEvaluations: [],
        fetchVendorEvaluation: jest.fn().mockResolvedValue(null),
      });

      render(<VendorEvaluationSummary portalMode="management" onBack={jest.fn()} />);

      await waitFor(() => {
        expect(screen.getByTestId('eval-kpi-total')).toHaveTextContent('128');
      });

      expect(screen.getByTestId('eval-kpi-total')).toHaveTextContent(SUMMARY.managementKpi.totalRequests);
      expect(screen.getByTestId('eval-kpi-completed')).toHaveTextContent(SUMMARY.managementKpi.totalCompleted);
      expect(screen.getByTestId('eval-kpi-completed')).toHaveTextContent('84');
      expect(screen.getByTestId('eval-kpi-pending')).toHaveTextContent(SUMMARY.managementKpi.totalPending);
      expect(screen.getByTestId('eval-kpi-pending')).toHaveTextContent('44');

      expect(screen.queryByRole('button', { name: SUMMARY.backAction })).not.toBeInTheDocument();
      expect(screen.queryByText(SUMMARY.pickerLabel)).not.toBeInTheDocument();
      expect(screen.queryByText(SUMMARY.pickerHelp)).not.toBeInTheDocument();
      expect(screen.queryByTestId('evaluation-summary-column-settings-btn')).not.toBeInTheDocument();

      const summaryTable = screen.getByTestId('vendor-evaluation-summary-table');
      expect(within(summaryTable).getByText(SUMMARY.colVendorName)).toBeInTheDocument();
      expect(within(summaryTable).getByText(SUMMARY.colEvaluationStatus)).toBeInTheDocument();
      expect(within(summaryTable).getByText(SUMMARY.colVendorScore)).toBeInTheDocument();
      expect(within(summaryTable).getByText(SUMMARY.scoreLabel)).toBeInTheDocument();

      fireEvent.click(screen.getByLabelText(PICKER_LABEL));
      expect(screen.getByText(SUMMARY.pickerHeadingManagement)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Delta Valves Pvt Ltd/ })).toHaveTextContent('Titan Heavy Industries');
      expect(screen.getByRole('button', { name: /Sigma Fasteners Co/ })).toHaveTextContent('Omega Manufacturing');
      expect(screen.getByRole('button', { name: /Veera Solutions Pvt LTD/ })).toBeInTheDocument();

      const searchInput = screen.getByPlaceholderText(SUMMARY.searchPlaceholderManagement);
      fireEvent.change(searchInput, { target: { value: 'Titan' } });
      expect(screen.getByRole('button', { name: /Delta Valves Pvt Ltd/ })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Sigma Fasteners Co/ })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Delta Valves Pvt Ltd/ }));
      expect(within(screen.getByTestId('vendor-evaluation-summary-table')).getByText('91%')).toBeInTheDocument();
      expect(within(screen.getByTestId('vendor-evaluation-summary-table')).getByText('Delta Valves Pvt Ltd')).toBeInTheDocument();
    });

    it('opens KPI popup with live filtered DB records on click or keyboard and closes on backdrop click or Escape', async () => {
      const completedRec = build360Record({
        vendorId: 'v-comp-1',
        vendorName: 'Alpha Completed Corp',
        buyerCompanyName: 'Buyer One Ltd',
        overallScore: 93,
      });
      const pendingRec = build360Record({
        id: 'eval360_v_pend',
        vendorId: 'v-pend-1',
        vendorName: 'Beta Pending Works',
        buyerCompanyName: null,
        buyerName: null,
        buyerEmail: null,
        buyerId: null,
        vendorSource: 'procucev_network',
        hasEvaluation: false,
        evaluationStatus: 'PENDING',
        evaluationGradeStatus: null,
        overallScore: null,
        evaluation: null,
      });

      mockedFetchEval360
        .mockResolvedValueOnce({
          records: [completedRec, pendingRec],
          summary: { total: 2, completed: 1, pending: 1, withDocuments: 0, avgScore: 93 },
        })
        .mockResolvedValueOnce({
          records: [completedRec, pendingRec],
          summary: { total: 2, completed: 1, pending: 1, withDocuments: 0, avgScore: 93 },
        })
        .mockResolvedValueOnce({
          records: [completedRec],
          summary: { total: 2, completed: 1, pending: 1, withDocuments: 0, avgScore: 93 },
        })
        .mockResolvedValueOnce({
          records: [pendingRec],
          summary: { total: 2, completed: 1, pending: 1, withDocuments: 0, avgScore: 93 },
        });

      mockedFetchAllVendors.mockResolvedValue({
        success: true,
        candidates: [],
        pagination: { page: 1, pageSize: 200, total: 0, totalPages: 1 },
      });

      mockStore({ buyerVendors: [], vendorEvaluations: [] });

      render(<VendorEvaluationSummary portalMode="management" />);

      await waitFor(() => {
        expect(screen.getByTestId('eval-kpi-total')).toHaveTextContent('2');
      });

      fireEvent.click(screen.getByTestId('eval-kpi-total'));
      await waitFor(() => {
        expect(mockedFetchEval360).toHaveBeenCalledWith({ status: 'all' });
      });
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByText(SUMMARY.managementKpi.popupTitleAll)).toBeInTheDocument();
      await waitFor(() => {
        expect(within(dialog).getByText('Alpha Completed Corp')).toBeInTheDocument();
        expect(within(dialog).getByText('Beta Pending Works')).toBeInTheDocument();
      });

      fireEvent.click(within(dialog).getByText('Alpha Completed Corp'));
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      fireEvent.click(dialog);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('eval-kpi-completed'));
      await waitFor(() => {
        expect(mockedFetchEval360).toHaveBeenCalledWith({ status: 'completed' });
      });
      expect(screen.getByRole('dialog')).toHaveTextContent(SUMMARY.managementKpi.popupTitleCompleted);

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      fireEvent.keyDown(screen.getByTestId('eval-kpi-pending'), { key: 'Enter' });
      await waitFor(() => {
        expect(mockedFetchEval360).toHaveBeenCalledWith({ status: 'pending' });
      });
      expect(screen.getByRole('dialog')).toHaveTextContent(SUMMARY.managementKpi.popupTitlePending);
    });

    it('supports live debounced vendor search in management dropdown and renders KPI toolbar even when empty', async () => {
      jest.useFakeTimers();
      try {
        mockedFetchEval360.mockResolvedValue({
          records: [],
          summary: { total: 0, completed: 0, pending: 0, withDocuments: 0, avgScore: null },
        });
        mockedFetchAllVendors
          .mockResolvedValueOnce({
            success: true,
            candidates: [],
            pagination: { page: 1, pageSize: 200, total: 0, totalPages: 1 },
          })
          .mockResolvedValueOnce({
            success: true,
            candidates: [],
            pagination: { page: 1, pageSize: 100, total: 0, totalPages: 1 },
          })
          .mockResolvedValueOnce({
            success: true,
            candidates: [
              buildVendor({
                id: 'v-remote-search',
                name: 'Remote Search Hydraulics',
                source: 'procucev_network',
                majorCategory: 'Hydraulics',
              }),
            ] as never,
            pagination: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
          });

        mockStore({ buyerVendors: [], vendorEvaluations: [] });

        render(<VendorEvaluationSummary portalMode="management" />);

        await waitFor(() => {
          expect(screen.getByTestId('management-evaluation-toolbar')).toBeInTheDocument();
        });
        expect(screen.getByText(SUMMARY.noEvaluationTitle)).toBeInTheDocument();

        fireEvent.click(screen.getByLabelText(PICKER_LABEL));
        fireEvent.change(screen.getByPlaceholderText(SUMMARY.searchPlaceholderManagement), {
          target: { value: 'Hydraulics' },
        });

        await act(async () => {
          jest.advanceTimersByTime(300);
        });

        await waitFor(() => {
          expect(mockedFetchAllVendors).toHaveBeenCalledWith({
            page: 1,
            pageSize: 100,
            search: 'Hydraulics',
          });
        });
        expect(screen.getByRole('button', { name: /Remote Search Hydraulics/ })).toBeInTheDocument();
      } finally {
        jest.useRealTimers();
      }
    });

    it('resolves buyer attribution from buyerAccounts and buyerEmail fallback, merges store vendorEvaluations, and loads fetched evaluations on select', async () => {
      const buyerMatchedByAccount = buildVendor({
        id: 'v-bu-acc',
        name: 'Account Matched Supplier',
        source: 'buyer_uploaded',
        buyerId: 'buyer-acc-99',
        majorCategory: 'Logistics',
      });
      const buyerMatchedByEmail = buildVendor({
        id: 'v-bu-email',
        name: 'Email Fallback Supplier',
        source: 'buyer_uploaded',
        buyerEmail: 'procurement@fallbackbuyer.test',
        majorCategory: 'Packaging',
      });
      const storeEval = buildRecord({
        id: 'eval-store-1',
        vendorId: 'v-bu-email',
        vendorName: 'Email Fallback Supplier',
        overallScore: 87,
      });
      const fetchedEval = buildRecord({
        id: 'eval-fetched-1',
        vendorId: 'v-bu-acc',
        vendorName: 'Account Matched Supplier',
        overallScore: 95,
      });
      const fetchVendorEvaluation = jest.fn().mockResolvedValue(fetchedEval);
      const setActiveEvaluationRecord = jest.fn();

      mockedFetchEval360.mockResolvedValue({
        records: [],
        summary: { total: 2, completed: 1, pending: 1, withDocuments: 0, avgScore: 91 },
      });
      mockedFetchAllVendors.mockResolvedValue({
        success: true,
        candidates: [buyerMatchedByAccount, buyerMatchedByEmail] as never,
        pagination: { page: 1, pageSize: 200, total: 2, totalPages: 1 },
      });

      mockStore({
        buyerVendors: [],
        buyerAccounts: [
          {
            id: 'buyer-acc-99',
            organizationName: 'Apex Energy Corp',
            corporateEmail: 'apex@energy.test',
          },
        ],
        vendorEvaluations: [storeEval],
        fetchVendorEvaluation,
        setActiveEvaluationRecord,
      });

      render(<VendorEvaluationSummary portalMode="management" />);

      await waitFor(() => {
        expect(screen.getByTestId('eval-kpi-total')).toHaveTextContent('2');
      });

      fireEvent.click(screen.getByLabelText(PICKER_LABEL));
      expect(screen.getByRole('button', { name: /Account Matched Supplier/ })).toHaveTextContent('Apex Energy Corp');
      expect(screen.getByRole('button', { name: /Email Fallback Supplier/ })).toHaveTextContent('procurement@fallbackbuyer.test');

      fireEvent.click(screen.getByRole('button', { name: /Account Matched Supplier/ }));
      await waitFor(() => {
        expect(fetchVendorEvaluation).toHaveBeenCalledWith('v-bu-acc');
        expect(setActiveEvaluationRecord).toHaveBeenCalledWith(fetchedEval);
      });
    });

    it('prefers newest evaluation (including tie-break by id and invalid dates) across vendorEvaluations list', async () => {
      const vLatest = buildVendor({ id: 'v-latest-sort', name: 'Sort Latest Co', email: 'sort@latest.test', source: 'buyer_uploaded' });
      const evalOld = {
        id: 'ev-a',
        vendorId: 'v-latest-sort',
        vendorName: 'Sort Latest Co',
        email: 'sort@latest.test',
        overallScore: 11,
        submissionDate: 'invalid-date',
        moduleScores: {},
      } as any;
      const evalMid = {
        id: 'ev-b',
        vendorId: 'v-latest-sort',
        vendorName: 'Sort Latest Co',
        email: 'sort@latest.test',
        overallScore: 33,
        submissionDate: '2026-12-23T10:00:00Z',
        moduleScores: {},
      } as any;
      const evalNew = {
        id: 'ev-c',
        vendorId: 'v-latest-sort',
        vendorName: 'Sort Latest Co',
        email: 'sort@latest.test',
        overallScore: 46,
        submissionDate: '2026-12-23T10:00:00Z',
        moduleScores: {},
      } as any;
      mockStore({
        buyerVendors: [vLatest],
        vendorEvaluations: [evalOld, evalMid, evalNew],
      });
      render(<VendorEvaluationSummary portalMode="management" />);
      await waitFor(() => {
        expect(screen.getByTestId('eval-kpi-total')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByLabelText(PICKER_LABEL));
      expect(screen.getByRole('button', { name: /Sort Latest Co/ })).toBeInTheDocument();

      // Reverse order (newest first, oldest second) exercises setIfNewer non-overwrite branch
      const vEmailFallback = buildVendor({ id: 'v-em-fb', name: 'Email Only Co', email: 'emailonly@test.com', source: 'buyer_uploaded' });
      const evalByEmail = {
        id: 'ev-em-1',
        vendorId: 'different-id',
        vendorName: 'Different Name',
        email: 'emailonly@test.com',
        overallScore: 72,
        submissionDate: '2026-12-23T12:00:00Z',
        moduleScores: {},
      } as any;
      mockStore({
        buyerVendors: [vLatest, vEmailFallback],
        vendorEvaluations: [evalNew, evalMid, evalOld, evalByEmail],
      });
      render(<VendorEvaluationSummary portalMode="management" />);
      await waitFor(() => {
        expect(screen.getAllByTestId('eval-kpi-total').length).toBeGreaterThan(0);
      });

      // Duplicate 360 records exercise setIfNewer branches (newer kept over older, missing dates)
      mockedFetchEval360.mockResolvedValueOnce({
        records: [
          {
            id: 'eval360_dup_new',
            vendorId: 'v-dup-1',
            vendorName: 'Dup Co',
            vendorEmail: 'dup@test.com',
            evaluationStatus: 'COMPLETED',
            overallScore: 88,
            documents: [],
            documentsCount: 0,
            hasEvaluation: true,
            evaluatedAt: '2026-12-23T12:00:00Z',
          } as any,
          {
            id: 'eval360_dup_old',
            vendorId: 'v-dup-1',
            vendorName: 'Dup Co',
            vendorEmail: 'dup@test.com',
            evaluationStatus: 'COMPLETED',
            overallScore: 22,
            documents: [],
            documentsCount: 0,
            hasEvaluation: true,
            evaluatedAt: '2026-12-20T12:00:00Z',
          } as any,
          {
            id: 'eval360_dup_nodate',
            vendorId: 'v-dup-2',
            vendorName: 'NoDate Co',
            vendorEmail: 'nodate@test.com',
            evaluationStatus: 'PENDING',
            overallScore: null,
            documents: [],
            documentsCount: 0,
            hasEvaluation: false,
            latestActivityAt: null,
            evaluatedAt: null,
          } as any,
        ],
        summary: { totalRequests: 2, completedCount: 1, pendingCount: 1, totalDocuments: 0, totalEvaluated: 1, totalPending: 1 } as any,
      });
      render(<VendorEvaluationSummary portalMode="management" />);
      await waitFor(() => {
        expect(screen.getAllByTestId('eval-kpi-total').length).toBeGreaterThan(0);
      });
    });

    it('renders REMARKS & REVIEW controls only for admin/category_manager and updates scores on approve/reject', async () => {
      const evalRec = {
        id: 'ev-review-ui-1',
        vendorId: 'v-rev-1',
        vendorName: 'Veera Solutions Pvt LTD',
        contactPerson: 'Veera',
        email: 'sales@veera.com',
        phone: '9999999999',
        category: 'Electrical',
        submissionDate: '2026-12-27T10:00:00Z',
        status: 'DISQUALIFIED SUPPLIER' as const,
        overallScore: 5,
        systemAction: 'Recorded',
        moduleScores: {
          commercial: { score: 1, maxScore: 5, weight: 25, weightedScore: 5, remarks: '' },
          technical: { score: 0, maxScore: 5, weight: 15, weightedScore: 0, remarks: '' },
          quality: { score: 0, maxScore: 5, weight: 20, weightedScore: 0, remarks: '' },
          delivery: { score: 0, maxScore: 5, weight: 20, weightedScore: 0, remarks: '' },
          financial: { score: 0, maxScore: 5, weight: 10, weightedScore: 0, remarks: '' },
          governance: { score: 0, maxScore: 5, weight: 10, weightedScore: 0, remarks: '' },
        },
        documents: [],
        questionBreakdown: [
          {
            refId: 'M1-Q1',
            pillarId: 'M1' as const,
            pillarName: 'Commercial Terms',
            criteria: 'Commercial Payment Terms',
            attachmentName: 'payment.pdf',
            attachmentVerified: false,
            score: 4,
            weightedScore: 5,
            remarks: 'Signed Net 60 addendum attached',
            vendor_remarks: 'Signed Net 60 addendum attached',
            remark_status: 'PENDING_REVIEW' as const,
            storage_available: false,
          },
        ],
      };

      // Buyer role must NOT see review buttons
      mockStore({
        buyerVendors: [{ id: 'v-rev-1', name: 'Veera Solutions Pvt LTD', status: 'Active', source: 'buyer_uploaded' } as any],
        vendorEvaluations: [evalRec],
        currentUserSession: { role: 'buyer', email: 'buyer@test.com', name: 'Buyer' },
      });
      const { unmount } = render(<VendorEvaluationSummary portalMode="management" evaluationRecord={evalRec} />);
      expect(screen.queryByTestId('approve-remark-M1-Q1')).not.toBeInTheDocument();
      unmount();

      // Category Manager sees Approve, Reject, and Review / Edit Score
      mockStore({
        buyerVendors: [{ id: 'v-rev-1', name: 'Veera Solutions Pvt LTD', status: 'Active', source: 'buyer_uploaded' } as any],
        vendorEvaluations: [evalRec],
        currentUserSession: { role: 'category_manager', email: 'cm@procucev.com', name: 'CM' },
      });
      const origFetch = global.fetch;
      global.fetch = jest.fn(async (url: RequestInfo | URL) => {
        if (String(url).includes('/criteria/M1-Q1/review')) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                evaluation_id: 'ev-review-ui-1',
                ref_id: 'M1-Q1',
                overallScore: 6.25,
                original_overall_score: 5,
                status: 'DISQUALIFIED SUPPLIER',
                systemAction: 'Updated',
                moduleScores: {
                  ...evalRec.moduleScores,
                  commercial: { score: 1.25, maxScore: 5, weight: 25, weightedScore: 6.25, remarks: '' },
                },
                criterionReview: {
                  evaluation_id: 'ev-review-ui-1',
                  ref_id: 'M1-Q1',
                  vendor_remarks: 'Signed Net 60 addendum attached',
                  remark_status: 'APPROVED',
                  reviewer_note: 'Approved after review',
                  original_ai_raw_score: 4,
                  original_ai_weighted_score: 5,
                  manual_override_raw_score: 5,
                  manual_override_weighted_score: 6.25,
                  reviewed_by_user_id: 'cm1',
                  reviewed_by_role: 'category_manager',
                  reviewed_by_name: 'CM',
                  reviewed_at: '2026-12-27T11:00:00Z',
                },
                questionItem: null,
                questionBreakdown: [
                  {
                    ...evalRec.questionBreakdown[0],
                    score: 5,
                    weightedScore: 6.25,
                    remark_status: 'APPROVED',
                    reviewer_note: 'Approved after review',
                    manual_override_raw_score: 5,
                    manual_override_weighted_score: 6.25,
                  },
                ],
                criterionReviews: {
                  'M1-Q1': {
                    evaluation_id: 'ev-review-ui-1',
                    ref_id: 'M1-Q1',
                    vendor_remarks: 'Signed Net 60 addendum attached',
                    remark_status: 'APPROVED',
                    reviewer_note: 'Approved after review',
                    original_ai_raw_score: 4,
                    original_ai_weighted_score: 5,
                    manual_override_raw_score: 5,
                    manual_override_weighted_score: 6.25,
                    reviewed_by_user_id: 'cm1',
                    reviewed_by_role: 'category_manager',
                    reviewed_by_name: 'CM',
                    reviewed_at: '2026-12-27T11:00:00Z',
                  },
                },
              },
            }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      }) as jest.Mock;

      try {
        render(<VendorEvaluationSummary portalMode="management" evaluationRecord={evalRec} />);
        expect(screen.getByTestId('approve-remark-M1-Q1')).toBeInTheDocument();

        // Open Review / Edit Score modal
        fireEvent.click(screen.getByTestId('edit-score-M1-Q1'));
        expect(screen.getByTestId('criterion-review-modal')).toBeInTheDocument();
        // Re-check disabled with tooltip when no stored file exists
        const recheckBtn = screen.getByRole('button', { name: /Re-check/i });
        expect(recheckBtn).toBeDisabled();
        expect(recheckBtn).toHaveAttribute('title', 'No stored file available to re-check');

        // Reject without note shows inline validation error
        fireEvent.click(screen.getByTestId('modal-reject-remark-btn'));
        expect(screen.getByText(/Reviewer Note is required/i)).toBeInTheDocument();

        // Approve & Save Score updates row, weighted %, subtotal, and top score immediately
        fireEvent.change(screen.getByTestId('review-score-input'), { target: { value: '5' } });
        fireEvent.change(screen.getByTestId('reviewer-note-input'), { target: { value: 'Approved after review' } });
        fireEvent.click(screen.getByTestId('modal-approve-score-btn'));

        await waitFor(() => {
          expect(screen.queryByTestId('criterion-review-modal')).not.toBeInTheDocument();
        });
        expect(screen.getAllByText('6.25%').length).toBeGreaterThan(0);
        expect(screen.getByText('Approved')).toBeInTheDocument();

        // Quick Approve button + invalid score validation + Reject flow + backdrop/close
        fireEvent.click(screen.getByTestId('approve-remark-M1-Q1'));
        await waitFor(() => {
          expect(screen.getByTestId('reject-remark-M1-Q1')).not.toBeDisabled();
        });

        fireEvent.click(screen.getByTestId('reject-remark-M1-Q1'));
        expect(screen.getByTestId('criterion-review-modal')).toBeInTheDocument();
        fireEvent.change(screen.getByTestId('review-score-input'), { target: { value: '9' } });
        fireEvent.click(screen.getByTestId('modal-approve-score-btn'));
        expect(screen.getByText(/Enter a valid score between 0 and 5/i)).toBeInTheDocument();

        fireEvent.change(screen.getByTestId('reviewer-note-input'), { target: { value: 'Insufficient proof' } });
        fireEvent.click(screen.getByTestId('modal-reject-remark-btn'));
        await waitFor(() => {
          expect(screen.queryByTestId('criterion-review-modal')).not.toBeInTheDocument();
        });

        // Close button and backdrop click
        fireEvent.click(screen.getByTestId('edit-score-M1-Q1'));
        fireEvent.click(screen.getByRole('button', { name: 'Close review modal' }));
        expect(screen.queryByTestId('criterion-review-modal')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('edit-score-M1-Q1'));
        fireEvent.click(screen.getByTestId('criterion-review-modal'));
        expect(screen.queryByTestId('criterion-review-modal')).not.toBeInTheDocument();
      } finally {
        global.fetch = origFetch;
      }
    });

    it('supports View & Re-check for stored R2 files and handles review/recheck errors cleanly', async () => {
      const origFetch = global.fetch;
      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      const origOpen = window.open;
      Object.defineProperty(URL, 'createObjectURL', { value: jest.fn(() => 'blob:mock-doc'), configurable: true, writable: true });
      Object.defineProperty(URL, 'revokeObjectURL', { value: jest.fn(), configurable: true, writable: true });
      window.open = jest.fn();

      const evalWithDoc = {
        id: 'ev-doc-recheck-1',
        vendorId: 'v-doc-1',
        vendorName: 'Doc Vendor Pvt LTD',
        contactPerson: 'Doc',
        email: 'doc@vendor.com',
        phone: '9999999999',
        category: 'Mechanical',
        submissionDate: '2026-12-27T10:00:00Z',
        status: 'DISQUALIFIED SUPPLIER' as const,
        overallScore: 5,
        systemAction: 'Recorded',
        moduleScores: {
          commercial: { score: 1, maxScore: 5, weight: 25, weightedScore: 5, remarks: '' },
          technical: { score: 0, maxScore: 5, weight: 15, weightedScore: 0, remarks: '' },
          quality: { score: 0, maxScore: 5, weight: 20, weightedScore: 0, remarks: '' },
          delivery: { score: 0, maxScore: 5, weight: 20, weightedScore: 0, remarks: '' },
          financial: { score: 0, maxScore: 5, weight: 10, weightedScore: 0, remarks: '' },
          governance: { score: 0, maxScore: 5, weight: 10, weightedScore: 0, remarks: '' },
        },
        documents: [],
        evidenceRun: {
          run_id: 'run_doc_1',
          rubric_version: 'v1.0',
          prompt_version: 'v2.0',
          model_id: 'mock',
          threshold_config_version: 'v1.0',
          identity_status: 'MATCHED' as const,
          verified_overall_score: 5,
          indicator_score_found_only: 80,
          evidence_coverage_pct: 4.17,
          status: 'DISQUALIFIED SUPPLIER',
          contradiction_count: 0,
          conflict_count: 0,
          security_flags: [],
          manual_review_required: false,
          criteria_results: [
            {
              ref_id: 'M1-Q1',
              module: 'M1',
              raw_score: 4,
              weighted_score: 5,
              max_weight: 6.25,
              selected_option: 'Net 30',
              extracted_value: 'Net 30',
              match_status: 'VERIFIED_MATCH' as const,
              confidence: 'HIGH' as const,
              doc_authority: null,
              document_id: 'doc_r2_1',
              filename: 'net30.pdf',
              unit_type: 'page',
              unit_ref: '1',
              evidence_quote: 'Net 30',
              quote_verified: true,
              expiry_date: null,
              conflict_notes: null,
              reasoning: 'Matched Net 30',
              self_claimed_score: 4,
              is_contradiction: false,
            },
          ],
          uploaded_documents: [
            {
              doc_id: 'doc_r2_1',
              filename: 'net30.pdf',
              mime_type: 'application/pdf',
              size_bytes: 512,
              storage_provider: 'r2',
              storage_available: true,
            },
          ],
        },
        questionBreakdown: [
          {
            refId: 'M1-Q1',
            pillarId: 'M1' as const,
            pillarName: 'Commercial Terms',
            criteria: 'Commercial Payment Terms',
            attachmentName: 'net30.pdf',
            attachmentVerified: true,
            score: 4,
            weightedScore: 5,
            remarks: 'Signed addendum',
            document_id: 'doc_r2_1',
            storage_available: true,
            remark_status: 'REJECTED' as const,
            reviewer_note: 'Old rejection',
          },
        ],
      };

      const setActiveMock = jest.fn();
      mockStore({
        buyerVendors: [{ id: 'v-doc-1', name: 'Doc Vendor Pvt LTD', status: 'Active', source: 'buyer_uploaded' } as any],
        vendorEvaluations: [evalWithDoc],
        currentUserSession: { role: 'admin', email: 'admin@procucev.com', name: 'Admin' },
        setActiveEvaluationRecord: setActiveMock,
      });

      global.fetch = jest.fn(async (url: RequestInfo | URL) => {
        const s = String(url);
        if (s.includes('/documents/doc_r2_1')) {
          return {
            ok: true,
            headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/pdf' : 'inline; filename="net30.pdf"') },
            blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
          } as unknown as Response;
        }
        if (s.includes('/analyze-documents')) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: 'run_recheck_1',
                criteria_results: [
                  { ref_id: 'M1-Q1', module: 'M1', raw_score: 5, weighted_score: 6.25, match_status: 'VERIFIED_MATCH', reasoning: 'Net 60 found' },
                ],
              },
            }),
          } as unknown as Response;
        }
        if (s.includes('/criteria/M1-Q1/review')) {
          return {
            ok: false,
            status: 500,
            json: async () => ({ error: 'Review save failed' }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      }) as jest.Mock;

      try {
        render(<VendorEvaluationSummary portalMode="management" evaluationRecord={evalWithDoc} />);
        expect(screen.getAllByText('Rejected').length).toBeGreaterThanOrEqual(2);
        expect(screen.getByText(/Old rejection/)).toBeInTheDocument();

        // Quick approve failure surfaces toast without crashing
        fireEvent.click(screen.getByTestId('approve-remark-M1-Q1'));
        await waitFor(() => {
          expect(screen.getByTestId('edit-score-M1-Q1')).not.toBeDisabled();
        });

        fireEvent.click(screen.getByTestId('edit-score-M1-Q1'));
        const modal = screen.getByTestId('criterion-review-modal');
        const viewBtn = within(modal).getByRole('button', { name: /^View$/i });
        const recheckBtn = within(modal).getByRole('button', { name: /Re-check/i });
        expect(viewBtn).not.toBeDisabled();
        expect(recheckBtn).not.toBeDisabled();

        fireEvent.click(viewBtn);
        await waitFor(() => {
          expect(window.open).toHaveBeenCalledWith('blob:mock-doc', '_blank', 'noopener,noreferrer');
        });

        fireEvent.click(recheckBtn);
        await waitFor(() => {
          expect(screen.getByText(/Re-check complete: VERIFIED_MATCH/i)).toBeInTheDocument();
        });

        // Re-check returning NOT_FOUND
        (global.fetch as jest.Mock)
          .mockResolvedValueOnce({
            ok: true,
            headers: { get: () => 'application/pdf' },
            blob: async () => new Blob(['%PDF'], { type: 'application/pdf' }),
          })
          .mockResolvedValueOnce({
            ok: true,
            json: async () => ({ success: true, data: { run_id: 'r2', criteria_results: [] } }),
          });
        fireEvent.click(recheckBtn);
        await waitFor(() => {
          expect(screen.getByText(/Re-check complete: NOT_FOUND/i)).toBeInTheDocument();
        });

        // Re-check failing analyze-documents
        (global.fetch as jest.Mock)
          .mockResolvedValueOnce({
            ok: true,
            headers: { get: () => 'application/pdf' },
            blob: async () => new Blob(['%PDF'], { type: 'application/pdf' }),
          })
          .mockResolvedValueOnce({
            ok: false,
            status: 500,
            json: async () => ({ error: 'Scan error' }),
          });
        fireEvent.click(recheckBtn);
        await waitFor(() => {
          expect(screen.getByText('Scan error')).toBeInTheDocument();
        });

        // Re-check & View blob fetch errors
        (global.fetch as jest.Mock).mockResolvedValueOnce({
          ok: false,
          status: 404,
          json: async () => ({ error: 'Blob missing' }),
        });
        fireEvent.click(viewBtn);
        await waitFor(() => {
          expect(screen.getByText('Blob missing')).toBeInTheDocument();
        });
        (global.fetch as jest.Mock).mockResolvedValueOnce({
          ok: false,
          status: 404,
          json: async () => ({ error: 'Blob missing 2' }),
        });
        fireEvent.click(recheckBtn);
        await waitFor(() => {
          expect(screen.getByText('Blob missing 2')).toBeInTheDocument();
        });

        // Modal submit API error surfaces inline
        fireEvent.change(screen.getByTestId('review-score-input'), { target: { value: '5' } });
        fireEvent.click(screen.getByTestId('modal-approve-score-btn'));
        await waitFor(() => {
          expect(screen.getByText('Review save failed')).toBeInTheDocument();
        });
      } finally {
        Object.defineProperty(URL, 'createObjectURL', { value: origCreateObjectURL, configurable: true, writable: true });
        Object.defineProperty(URL, 'revokeObjectURL', { value: origRevokeObjectURL, configurable: true, writable: true });
        window.open = origOpen;
        global.fetch = origFetch;
      }
    });
  });

  describe('Buyer subscription & own-vendor locked states', () => {
    it('renders locked state card on 403 SUBSCRIPTION_REQUIRED without crashing', () => {
      mockStore({
        buyerVendors: [],
        vendorEvaluations: [],
        evaluationAccessError: {
          code: 'SUBSCRIPTION_REQUIRED',
          error: 'Active subscription required to evaluate vendors. Upgrade from Mode 0 (Free Trial) to unlock evaluations.',
        },
      });
      render(<VendorEvaluationSummary onBack={jest.fn()} />);
      const card = screen.getByTestId('buyer-evaluation-locked-card');
      expect(card).toHaveTextContent('Subscription Required for Vendor Evaluation');
      expect(card).toHaveTextContent(/Active subscription required to evaluate vendors/i);
    });

    it('does not lock the entire evaluation summary page on stale 403 VENDOR_NOT_OWNED', async () => {
      const setEvaluationAccessError = jest.fn();
      mockStore({
        buyerVendors: [],
        vendorEvaluations: [],
        evaluationAccessError: {
          code: 'VENDOR_NOT_OWNED',
          error: 'You can only evaluate vendors belonging to your organization.',
        },
        setEvaluationAccessError,
      });
      render(<VendorEvaluationSummary onBack={jest.fn()} />);
      expect(screen.queryByTestId('buyer-evaluation-locked-card')).not.toBeInTheDocument();
      await waitFor(() => {
        expect(setEvaluationAccessError).toHaveBeenCalledWith(null);
      });
    });

    it('renders locked state fallback copy for mode_0 without explicit error text', () => {
      mockStore({
        buyerVendors: [],
        vendorEvaluations: [],
        currentMode: 'mode_0',
        evaluationQuota: null,
        evaluationAccessError: null,
      });
      render(<VendorEvaluationSummary />);
      expect(screen.getByTestId('buyer-evaluation-locked-card')).toHaveTextContent(/Upgrade from Mode 0/i);
    });
  });

  describe('Buyer view-only matrix & inline document preview', () => {
    it('omits REQUIRED MANDATORY ATTACHMENT wording on buyer view and opens view-only preview modal without Download', async () => {
      const clientMod = require('@/lib/vendorEvaluation360Client');
      const blobMock = jest.spyOn(clientMod, 'fetchEvaluationDocumentBlob').mockResolvedValue({
        blob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
        filename: 'iso9001.pdf',
        contentType: 'application/pdf',
      });
      const createUrlSpy = jest.fn().mockReturnValue('blob:buyer-matrix-doc');
      const revokeUrlSpy = jest.fn();
      Object.defineProperty(URL, 'createObjectURL', { writable: true, value: createUrlSpy });
      Object.defineProperty(URL, 'revokeObjectURL', { writable: true, value: revokeUrlSpy });

      const evalWithEvidence = buildRecord({
        id: 'eval-buyer-view-1',
        vendorId: 'v-buyer-view-1',
        vendorName: 'Buyer View Vendor',
        questionBreakdown: [
          {
            pillarId: 'M1',
            pillarName: 'Quality & Governance',
            refId: 'M1-Q1',
            criteria: 'ISO 9001 Certification',
            score: 5,
            weightedScore: 10,
            attachmentName: 'iso9001.pdf',
            attachmentVerified: true,
            remarks: 'Valid certificate',
          },
        ],
        evidenceRun: {
          run_id: 'run-buyer-1',
          evaluation_id: 'eval-buyer-view-1',
          identity_status: 'MATCHED',
          verified_overall_score: 85,
          indicator_score_found_only: 85,
          evidence_coverage_pct: 100,
          contradiction_count: 0,
          conflict_count: 0,
          security_flags: [],
          has_ocr_required: false,
          manual_review_required: false,
          status: 'VERIFIED',
          uploaded_documents: [
            { doc_id: 'doc-iso-1', filename: 'iso9001.pdf', mime_type: 'application/pdf', size_bytes: 1200, storage_available: true },
          ],
          criteria_results: [
            {
              ref_id: 'M1-Q1',
              parameter: 'ISO 9001 Certification',
              raw_score: 5,
              weighted_score: 10,
              max_weight: 10,
              self_claimed_score: 5,
              match_status: 'VERIFIED_MATCH',
              is_contradiction: false,
              document_id: 'doc-iso-1',
              filename: 'iso9001.pdf',
              storage_available: true,
            },
          ],
        } as any,
      });

      mockStore({
        buyerVendors: [buildVendor({ id: 'v-buyer-view-1', name: 'Buyer View Vendor', source: 'buyer_uploaded' })],
        vendorEvaluations: [evalWithEvidence],
      });

      render(<VendorEvaluationSummary evaluationRecord={evalWithEvidence} />);
      expect(screen.queryByText(/Mandatory File Attachments Audit Status/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/No compliance attachment is recorded for this supplier/i)).not.toBeInTheDocument();
      expect(screen.queryByText(SUMMARY.colPillarAttachments)).not.toBeInTheDocument();
      expect(screen.queryByText(/Required Mandatory Attachment/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/mandatory verified attachments/i)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Download/i })).not.toBeInTheDocument();
      expect(document.querySelector('a[download]')).toBeNull();
      expect(screen.getByText('Individual question scores and AI auditor justification remarks.')).toBeInTheDocument();

      const viewBtns = screen.getAllByRole('button', { name: /^View$/i });
      fireEvent.click(viewBtns[0]);
      await waitFor(() => {
        expect(blobMock).toHaveBeenCalledWith('eval-buyer-view-1', 'doc-iso-1', false);
        expect(screen.getByTestId('buyer-doc-preview-iframe')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole('button', { name: /^Close$/i }));
      expect(revokeUrlSpy).toHaveBeenCalledWith('blob:buyer-matrix-doc');
      blobMock.mockRestore();
    });

    it('preserves REQUIRED MANDATORY ATTACHMENT column and Download on management (Admin/CM) view', async () => {
      const evalMgmt = buildRecord({
        id: 'eval-mgmt-view-1',
        vendorId: 'v-mgmt-view-1',
        vendorName: 'Mgmt View Vendor',
        questionBreakdown: [
          {
            pillarId: 'M1',
            pillarName: 'Quality & Governance',
            refId: 'M1-Q1',
            criteria: 'ISO 9001 Certification',
            score: 5,
            weightedScore: 10,
            attachmentName: 'iso9001.pdf',
            attachmentVerified: true,
            remarks: 'Valid certificate',
          },
        ],
      });
      mockStore({
        buyerVendors: [buildVendor({ id: 'v-mgmt-view-1', name: 'Mgmt View Vendor', source: 'buyer_uploaded' })],
        vendorEvaluations: [evalMgmt],
      });
      render(<VendorEvaluationSummary portalMode="management" evaluationRecord={evalMgmt} />);
      expect(screen.getByText(/Required Mandatory Attachment/i)).toBeInTheDocument();
      expect(screen.getByText(/Mandatory File Attachments Audit Status/i)).toBeInTheDocument();
      expect(screen.getByText(SUMMARY.colPillarAttachments)).toBeInTheDocument();
    });

    it('clears stale per-vendor VENDOR_NOT_OWNED error and renders buyer evaluation summary instead of locking the page', async () => {
      const setEvaluationAccessError = jest.fn();
      const evalBuyer = buildRecord({
        id: 'eval-buyer-own-1',
        vendorId: 'v-buyer-own-1',
        vendorName: 'Owned Supplier Pvt Ltd',
      });
      mockStore({
        buyerVendors: [buildVendor({ id: 'v-buyer-own-1', name: 'Owned Supplier Pvt Ltd', source: 'buyer_uploaded' })],
        vendorEvaluations: [evalBuyer],
        evaluationAccessError: {
          code: 'VENDOR_NOT_OWNED',
          error: 'You can only evaluate vendors belonging to your organization.',
        },
        setEvaluationAccessError,
      });
      render(<VendorEvaluationSummary portalMode="buyer" evaluationRecord={evalBuyer} />);
      expect(screen.queryByTestId('buyer-evaluation-locked-card')).not.toBeInTheDocument();
      expect(screen.getAllByText('Owned Supplier Pvt Ltd').length).toBeGreaterThan(0);
      await waitFor(() => {
        expect(setEvaluationAccessError).toHaveBeenCalledWith(null);
      });
    });

    it('auto-selects latest submitted vendor by ISO timestamp DESC, supports per-row pending state, back-to-back Approve/Reject, failure recovery, and syncs attachment statuses + X/14 VERIFIED', async () => {
      const origFetch = global.fetch;
      const showToast = jest.fn();
      const make360 = (overrides: Partial<VendorEvaluation360Record> = {}): VendorEvaluation360Record => ({
        id: 'eval360_x',
        vendorId: 'v-x',
        vendorCode: null,
        vendorName: 'Vendor X',
        contactPerson: null,
        majorCategory: 'Mechanical',
        minorCategories: [],
        gstin: null,
        city: null,
        state: null,
        pincode: null,
        location: null,
        rating: null,
        vendorEmail: 'x@test.local',
        vendorPhone: '+919000000000',
        vendorSource: 'buyer_uploaded',
        vendorStatus: 'active',
        buyerId: 'b1',
        buyerCompanyName: 'Buyer One',
        buyerName: 'Buyer Rep',
        buyerEmail: 'rep@buyer.local',
        buyerPhone: null,
        evaluationNotes: null,
        hasEvaluation: true,
        evaluationStatus: 'COMPLETED',
        evaluationGradeStatus: 'DISQUALIFIED SUPPLIER',
        overallScore: 25,
        documentsCount: 0,
        documents: [],
        requestedAt: null,
        evaluatedAt: '2026-12-31T00:00:00.000Z',
        vendorCreatedAt: null,
        latestActivityAt: '2026-12-31T00:00:00.000Z',
        evaluation: null,
        ...overrides,
      });

      const olderEval = buildRecord({
        id: 'eval-older',
        vendorId: 'v-older',
        vendorName: 'Alpha Older Vendor',
        submissionDate: '2026-12-30T22:04:00.000Z',
        overallScore: 40,
      });
      const newerQuestions: QuestionEvaluationItem[] = [
        {
          refId: 'M1-Q1',
          pillarId: 'M1',
          pillarName: 'Commercial Terms',
          criteria: 'Commercial Payment Terms',
          attachmentName: '01_M1-Q1_Payment.pdf',
          attachmentVerified: false,
          attachmentStatus: 'Pending Review',
          score: 5,
          weightedScore: 6.25,
          remarks: 'Signed addendum',
          remark_status: 'PENDING_REVIEW',
        },
        {
          refId: 'M1-Q2',
          pillarId: 'M1',
          pillarName: 'Commercial Terms',
          criteria: 'Fixed Price Contract (12 Mo)',
          attachmentName: '02_M1-Q2_Fixed.pdf',
          attachmentVerified: false,
          attachmentStatus: 'Pending Review',
          score: 0,
          weightedScore: 0,
          remarks: 'Uploaded MSA',
          remark_status: 'PENDING_REVIEW',
        },
        {
          refId: 'M6-Q4',
          pillarId: 'M6',
          pillarName: 'Governance & ESG',
          criteria: 'ISO 27001 / GDPR Privacy',
          attachmentName: '',
          attachmentVerified: false,
          is_not_applicable: true,
          compliance_status: 'NOT_APPLICABLE',
          score: 0,
          weightedScore: 0,
          remarks: 'Not applicable',
          remark_status: 'PENDING_REVIEW',
        },
      ];
      const newerEval = buildRecord({
        id: 'eval-newer',
        vendorId: 'v-newer',
        vendorName: 'Zeta Newer Vendor',
        submissionDate: '2026-12-31T14:50:00.000Z',
        overallScore: 25,
        moduleScores: {
          commercial: { score: 25, maxScore: 100, weight: 25, weightedScore: 6.25 },
          technical: { score: 0, maxScore: 100, weight: 15, weightedScore: 0 },
          quality: { score: 0, maxScore: 100, weight: 20, weightedScore: 0 },
          delivery: { score: 0, maxScore: 100, weight: 20, weightedScore: 0 },
          financial: { score: 0, maxScore: 100, weight: 10, weightedScore: 0 },
          governance: { score: 0, maxScore: 100, weight: 10, weightedScore: 0 },
        },
        questionBreakdown: newerQuestions,
        documents: [
          { id: 'doc-1', name: '01_M1-Q1_Payment.pdf', type: 'Commercial Payment Terms', uploadDate: '2026-12-31', verified: false, status: 'Pending Review' },
          { id: 'doc-2', name: '02_M1-Q2_Fixed.pdf', type: 'Fixed Price Contract (12 Mo)', uploadDate: '2026-12-31', verified: false, status: 'Pending Review' },
          { id: 'doc-3', name: 'unmatched-name.pdf', type: 'Commercial Payment Terms', uploadDate: '2026-12-31', verified: false, status: 'Pending Review' },
        ],
      });

      mockedFetchEval360.mockResolvedValue({
        records: [
          make360({ id: 'r-old', vendorId: 'v-older', vendorName: 'Alpha Older Vendor', hasEvaluation: true, evaluation: olderEval, latestActivityAt: '2026-12-30T22:04:00.000Z' }),
          make360({ id: 'r-new', vendorId: 'v-newer', vendorName: 'Zeta Newer Vendor', hasEvaluation: true, evaluation: newerEval, latestActivityAt: '2026-12-31T14:50:00.000Z' }),
          make360({ id: 'r-pend', vendorId: 'v-pend', vendorName: 'AAA Unsubmitted Vendor', hasEvaluation: false, evaluation: null, latestActivityAt: '2026-12-31T23:59:00.000Z' }),
        ],
        summary: { total: 3, completed: 2, pending: 1, pendingReview: 2, withDocuments: 1, avgScore: 32.5 },
      });
      mockedFetchAllVendors.mockResolvedValue({ success: true, candidates: [], pagination: { page: 1, pageSize: 200, total: 0, totalPages: 1 } });
      mockStore({
        currentUserSession: { role: 'category_manager', email: 'cm@procucev.com', name: 'CM' },
        buyerVendors: [
          buildVendor({ id: 'v-older', name: 'Alpha Older Vendor' }),
          buildVendor({ id: 'v-newer', name: 'Zeta Newer Vendor' }),
          buildVendor({ id: 'v-pend', name: 'AAA Unsubmitted Vendor' }),
        ],
        vendorEvaluations: [olderEval, newerEval],
        showToast,
      });

      let resolveApproveQ1!: (val: Response) => void;
      let resolveFailQ2!: (val: Response) => void;
      let q2CalledOnce = false;
      global.fetch = jest.fn((url: RequestInfo | URL) => {
        const target = String(url);
        if (target.includes('/criteria/M1-Q1/review')) {
          return new Promise<Response>((resolve) => { resolveApproveQ1 = resolve; });
        }
        if (target.includes('/criteria/M1-Q2/review')) {
          if (q2CalledOnce) {
            return Promise.resolve({
              ok: true,
              json: async () => ({
                success: true,
                data: {
                  evaluation_id: 'eval-newer',
                  ref_id: 'M1-Q2',
                  overallScore: 6.25,
                  original_overall_score: 6.25,
                  status: 'DISQUALIFIED SUPPLIER',
                  systemAction: 'Review',
                  moduleScores: newerEval.moduleScores,
                  criterionReview: { evaluation_id: 'eval-newer', ref_id: 'M1-Q2', remark_status: 'REJECTED', reviewer_note: 'Blurry PDF' },
                  questionItem: { ...newerQuestions[1], remark_status: 'REJECTED', reviewer_note: 'Blurry PDF', attachmentVerified: false, attachmentStatus: 'Rejected' },
                  questionBreakdown: newerQuestions,
                  documents: newerEval.documents,
                  criterionReviews: { 'M1-Q2': { evaluation_id: 'eval-newer', ref_id: 'M1-Q2', remark_status: 'REJECTED', reviewer_note: 'Blurry PDF' } },
                },
              }),
            } as unknown as Response);
          }
          q2CalledOnce = true;
          return new Promise<Response>((resolve) => { resolveFailQ2 = resolve; });
        }
        if (target.includes('/criteria/M6-Q4/review')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: {
                evaluation_id: 'eval-newer',
                ref_id: 'M6-Q4',
                overallScore: 6.25,
                original_overall_score: 6.25,
                status: 'DISQUALIFIED SUPPLIER',
                systemAction: 'Review',
                moduleScores: newerEval.moduleScores,
                criterionReview: { evaluation_id: 'eval-newer', ref_id: 'M6-Q4', remark_status: 'APPROVED' },
                questionItem: { ...newerQuestions[2], remark_status: 'APPROVED' },
                questionBreakdown: newerQuestions,
                documents: newerEval.documents,
                criterionReviews: { 'M6-Q4': { evaluation_id: 'eval-newer', ref_id: 'M6-Q4', remark_status: 'APPROVED' } },
              },
            }),
          } as unknown as Response);
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response);
      }) as jest.Mock;

      try {
        render(<VendorEvaluationSummary portalMode="management" />);

        // Wait for auto-selection of the newest SUBMITTED vendor (NOT AAA Unsubmitted, NOT Alpha Older)
        await waitFor(() => {
          expect(within(screen.getByTestId('vendor-evaluation-summary-table')).getByText('Zeta Newer Vendor')).toBeInTheDocument();
        });
        expect(screen.getByText('0/3 Verified')).toBeInTheDocument();
        expect(screen.getByText('0/2 verified')).toBeInTheDocument();

        // Filter to M1 before approving -> must NOT reset active module filter after Approve
        fireEvent.click(screen.getByRole('button', { name: 'M1' }));
        expect(screen.getByTestId('approve-remark-M1-Q1')).toBeInTheDocument();
        expect(screen.queryByTestId('approve-remark-M6-Q4')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: SUMMARY.filterAll }));

        // Click M1-Q1 Approve -> ONLY M1-Q1 is disabled while M1-Q2 & M6-Q4 stay enabled
        fireEvent.click(screen.getByTestId('approve-remark-M1-Q1'));
        expect(screen.getByTestId('approve-remark-M1-Q1')).toBeDisabled();
        expect(screen.getByTestId('approve-remark-M1-Q1')).toHaveTextContent('Saving...');
        expect(screen.getByTestId('approve-remark-M1-Q2')).not.toBeDisabled();
        expect(screen.getByTestId('reject-remark-M1-Q2')).not.toBeDisabled();
        expect(screen.getByTestId('approve-remark-M6-Q4')).not.toBeDisabled();

        // Trigger concurrent Approve on M1-Q2 that fails -> clears ONLY M1-Q2 pending flag and preserves prior row status
        fireEvent.click(screen.getByTestId('approve-remark-M1-Q2'));
        expect(screen.getByTestId('approve-remark-M1-Q2')).toBeDisabled();

        resolveFailQ2({
          ok: false,
          status: 500,
          json: async () => ({ error: 'Network hiccup' }),
        } as unknown as Response);
        await waitFor(() => {
          expect(screen.getByTestId('approve-remark-M1-Q2')).not.toBeDisabled();
        });
        expect(screen.getByTestId('approve-remark-M1-Q1')).toBeDisabled();

        // Resolve M1-Q1 Approve -> updates inline pill, audit table, 1/2 Verified, pillar 1/2 verified; no Company Selected toast
        resolveApproveQ1({
          ok: true,
          json: async () => ({
            success: true,
            data: {
              evaluation_id: 'eval-newer',
              ref_id: 'M1-Q1',
              overallScore: 6.25,
              original_overall_score: 6.25,
              status: 'DISQUALIFIED SUPPLIER',
              systemAction: 'Review',
              moduleScores: newerEval.moduleScores,
              criterionReview: { evaluation_id: 'eval-newer', ref_id: 'M1-Q1', remark_status: 'APPROVED' },
              questionItem: { ...newerQuestions[0], remark_status: 'APPROVED', attachmentVerified: true, attachmentStatus: 'Verified' },
              questionBreakdown: newerQuestions,
              documents: [
                { id: 'doc-1', name: '01_M1-Q1_Payment.pdf', type: 'Commercial Payment Terms', uploadDate: '2026-12-31', verified: true, status: 'Verified' },
                { id: 'doc-2', name: '02_M1-Q2_Fixed.pdf', type: 'Fixed Price Contract (12 Mo)', uploadDate: '2026-12-31', verified: false, status: 'Pending Review' },
              ],
              criterionReviews: { 'M1-Q1': { evaluation_id: 'eval-newer', ref_id: 'M1-Q1', remark_status: 'APPROVED' } },
            },
          }),
        } as unknown as Response);
        await waitFor(() => {
          expect(screen.getByText('2/3 Verified')).toBeInTheDocument();
          expect(screen.getByTestId('approve-remark-M1-Q1')).not.toBeDisabled();
        });
        expect(screen.getByText('1/2 verified')).toBeInTheDocument();
        expect(showToast).not.toHaveBeenCalledWith(SUMMARY.companySelectedTitle, expect.anything(), expect.anything());

        // Reject M1-Q2 via modal -> marks Rejected (red badge) without incrementing 2/3 Verified
        fireEvent.click(screen.getByTestId('reject-remark-M1-Q2'));
        fireEvent.change(screen.getByTestId('reviewer-note-input'), { target: { value: 'Blurry PDF' } });
        fireEvent.click(screen.getByTestId('modal-reject-remark-btn'));
        await waitFor(() => {
          expect(screen.queryByTestId('criterion-review-modal')).not.toBeInTheDocument();
        });
        // Still 2/3 Verified (Reject did NOT increment), and BOTH M1-Q1 Approved + M1-Q2 Rejected remain intact!
        expect(screen.getByText('2/3 Verified')).toBeInTheDocument();
        expect(screen.getAllByText('Rejected').length).toBeGreaterThanOrEqual(2);
        expect(screen.getAllByText('Approved').length).toBeGreaterThanOrEqual(1);

        // Approving N/A row with no attachment (M6-Q4) leaves total document count strictly at 3 (no phantom row)
        fireEvent.click(screen.getByTestId('approve-remark-M6-Q4'));
        await waitFor(() => {
          expect(screen.getByText('2/3 Verified')).toBeInTheDocument();
        });
        expect(screen.getByText(/MANDATORY FILE ATTACHMENTS AUDIT STATUS \(3 FILES\)/i)).toBeInTheDocument();
      } finally {
        global.fetch = origFetch;
      }
    });

    it('respects explicit ?vendorId= deep link on initial management load', async () => {
      const origPath = window.location.pathname + window.location.search;
      window.history.replaceState({}, '', '/category-manager/vendor-evaluation-summary?vendorId=v-older');
      const olderEval = buildRecord({
        id: 'eval-older-dl',
        vendorId: 'v-older',
        vendorName: 'Alpha Older Vendor',
        submissionDate: '2026-12-30T22:04:00.000Z',
        overallScore: 40,
      });
      const newerEval = buildRecord({
        id: 'eval-newer-dl',
        vendorId: 'v-newer',
        vendorName: 'Zeta Newer Vendor',
        submissionDate: '2026-12-31T14:50:00.000Z',
        overallScore: 25,
      });
      mockedFetchEval360.mockResolvedValue({
        records: [],
        summary: { total: 2, completed: 2, pending: 0, pendingReview: 2, withDocuments: 0, avgScore: 32.5 },
      });
      mockedFetchAllVendors.mockResolvedValue({ success: true, candidates: [], pagination: { page: 1, pageSize: 200, total: 0, totalPages: 1 } });
      mockStore({
        currentUserSession: { role: 'category_manager', email: 'cm@procucev.com', name: 'CM' },
        buyerVendors: [
          buildVendor({ id: 'v-older', name: 'Alpha Older Vendor' }),
          buildVendor({ id: 'v-newer', name: 'Zeta Newer Vendor' }),
        ],
        vendorEvaluations: [olderEval, newerEval],
      });
      try {
        render(<VendorEvaluationSummary portalMode="management" />);
        await waitFor(() => {
          expect(within(screen.getByTestId('vendor-evaluation-summary-table')).getByText('Alpha Older Vendor')).toBeInTheDocument();
        });
      } finally {
        window.history.replaceState({}, '', origPath || '/');
      }
    });
  });
});
