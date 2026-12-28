import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { prClient, type PurchaseRequisition } from '@/lib/prClient';
import PurchaseRequisitionsPage from '@/app/buyer/purchase-requisitions/page';
import CreatePrPage from '@/app/buyer/purchase-requisitions/new/page';
import PrDetailPage from '@/app/buyer/purchase-requisitions/detail/page';
import ConvertPrPage from '@/app/buyer/purchase-requisitions/convert/page';
import BuyerIngestionWizardPage from '@/app/buyer/ingestion-wizard/page';

const mockPush = jest.fn();
let mockQueryId = 'pr-1';
let mockPrIdParam: string | null = null;

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => ({
    get: (key: string) => {
      if (key === 'id') return mockQueryId;
      if (key === 'prId') return mockPrIdParam;
      return null;
    },
  }),
}));

jest.mock('@/app/buyer/ingestion-wizard', () => function MockIngestionWizard(props: { onComplete?: () => void }) {
  return (
    <button type="button" data-testid="mock-ingestion-wizard" onClick={props.onComplete}>
      Mock IngestionWizard
    </button>
  );
});

jest.mock('@/lib/authClient', () => ({
  authClient: {
    getToken: jest.fn(() => 'test-token'),
  },
}));

const samplePr: PurchaseRequisition = {
  id: 'pr-1',
  prNumber: 'PR-2026-001',
  buyerAccountId: 'buyer-1',
  requesterName: 'Ananya Mehta',
  requesterEmail: 'ananya@demo.com',
  department: 'Production',
  plantLocation: 'Bengaluru Plant',
  costCentre: 'PROD-BLR-014',
  purchaseCategory: 'Packaging',
  requiredDeliveryDate: '2027-01-20',
  justification: 'Line expansion',
  estimatedTotal: 120000,
  status: 'Pending Approval',
  currentLevel: 1,
  approvalRoute: [
    { levelNo: 1, levelName: 'Department Manager', approverRole: 'department_manager' },
    { levelNo: 2, levelName: 'HOD', approverRole: 'hod' },
  ],
  submittedAt: '2026-12-28T05:00:00Z',
  approvedAt: null,
  createdAt: '2026-12-28T04:50:00Z',
  updatedAt: '2026-12-28T05:00:00Z',
  items: [
    {
      id: 'pri-1',
      prId: 'pr-1',
      lineNumber: 1,
      itemCode: 'BOX-1',
      itemDescription: 'Corrugated Box',
      specification: '5-ply',
      quantity: 1000,
      unit: 'Nos',
      estimatedUnitPrice: 120,
      estimatedLineTotal: 120000,
      convertedQuantity: 200,
      availableQuantity: 800,
    },
  ],
  approvals: [
    {
      id: 'pra-1',
      levelNo: 1,
      levelName: 'Department Manager',
      approverRole: 'department_manager',
      approverEmail: 'mgr@demo.com',
      approverName: 'Rakesh',
      status: 'Pending',
      comments: 'Please expedite',
      actedAt: null,
    },
  ],
  conversions: [
    {
      id: 'conv-1',
      prItemId: 'pri-1',
      rfqId: 'rfq-1',
      rfqNumber: 'RFQ26120001',
      convertedQuantity: 200,
      convertedBy: 'ananya@demo.com',
      createdAt: '2026-12-28T05:10:00Z',
    },
  ],
};

describe('Purchase Requisition Client & Pages', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQueryId = 'pr-1';
    global.fetch = jest.fn();
  });

  it('exercises all prClient endpoints and error paths', async () => {
    const okJson = (data: unknown) =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data }) } as Response);

    (global.fetch as jest.Mock).mockImplementation(() => okJson([samplePr]));
    await prClient.list({ status: 'Approved', plant: 'Bengaluru Plant', search: 'PR', mine: true });
    await prClient.list();

    (global.fetch as jest.Mock).mockImplementation(() => okJson(samplePr));
    await prClient.get('pr-1');
    await prClient.create({ department: 'Prod' });
    await prClient.update('pr-1', { department: 'Prod' });
    await prClient.submit('pr-1');
    await prClient.approve('pr-1', 'ok');
    await prClient.approve('pr-1');
    await prClient.reject('pr-1', 'no budget');
    await prClient.returnForClarification('pr-1', 'need spec');
    await prClient.cancel('pr-1');
    await prClient.convertToRfq('pr-1', { items: [] });

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ success: false, error: 'Bad request' }),
    } as Response);
    await expect(prClient.get('pr-1')).rejects.toThrow('Bad request');

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: () => Promise.reject(new Error('invalid json')),
    } as Response);
    await expect(prClient.get('pr-1')).rejects.toThrow('Request failed (500)');
  });

  it('renders PurchaseRequisitionsPage with tabs, search, plant filter, and error state', async () => {
    const listData: PurchaseRequisition[] = [
      samplePr,
      { ...samplePr, id: 'pr-2', prNumber: 'PR-2026-002', status: 'Approved', plantLocation: 'Chennai Plant' },
      { ...samplePr, id: 'pr-3', prNumber: 'PR-2026-003', status: 'Rejected', plantLocation: 'Pune Plant' },
      { ...samplePr, id: 'pr-4', prNumber: 'PR-2026-004', status: 'Converted to RFQ', plantLocation: 'Bengaluru Plant' },
      { ...samplePr, id: 'pr-5', prNumber: 'PR-2026-005', status: 'Draft', plantLocation: 'Bengaluru Plant' },
      { ...samplePr, id: 'pr-6', prNumber: 'PR-2026-006', status: 'Partially Approved', plantLocation: 'Bengaluru Plant' },
      { ...samplePr, id: 'pr-7', prNumber: 'PR-2026-007', status: 'Partially Converted', plantLocation: 'Bengaluru Plant' },
      { ...samplePr, id: 'pr-8', prNumber: 'PR-2026-008', status: 'Cancelled', plantLocation: 'Bengaluru Plant' },
    ];
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true, data: listData }),
    } as Response);

    render(<PurchaseRequisitionsPage />);
    await waitFor(() => expect(screen.getByText('PR-2026-001')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Pending Approval' }));
    await waitFor(() => expect(screen.getByText('PR-2026-001')).toBeInTheDocument());
    expect(screen.queryByText('PR-2026-002')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Approved' }));
    await waitFor(() => expect(screen.getByText('PR-2026-002')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Converted / Partially Converted' }));
    await waitFor(() => expect(screen.getByText('PR-2026-004')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'All Requisitions' }));
    await waitFor(() => expect(screen.getByText('PR-2026-001')).toBeInTheDocument());
    const searchInput = screen.getByPlaceholderText(/Search PR number/i);
    fireEvent.change(searchInput, { target: { value: 'PR-2026-003' } });
    expect(screen.getByText('PR-2026-003')).toBeInTheDocument();
    expect(screen.queryByText('PR-2026-001')).not.toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: 'NONEXISTENT' } });
    expect(screen.getByText(/No Purchase Requisitions found/i)).toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: '' } });
    const plantSelect = screen.getByRole('combobox');
    fireEvent.change(plantSelect, { target: { value: 'Chennai Plant' } });
    expect(screen.getByText('PR-2026-002')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'My PRs' }));
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: () => Promise.resolve({ success: false, error: 'Load failed' }),
    } as Response);
    fireEvent.click(screen.getByRole('button', { name: 'All Requisitions' }));
    await waitFor(() => expect(screen.getByText('Load failed')).toBeInTheDocument());
  });

  it('walks through the 3-step CreatePrPage wizard with validation and submission', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true, data: samplePr }),
    } as Response);

    render(<CreatePrPage />);
    expect(screen.getByText('A. Requisition Information')).toBeInTheDocument();

    // Missing header fields blocks advancing to Step 2
    fireEvent.click(screen.getByRole('button', { name: /Next: Item Details/i }));
    expect(screen.getByText(/Please complete all required Header Details/i)).toBeInTheDocument();

    fireEvent.change(screen.getByDisplayValue('Production'), { target: { value: 'Maintenance' } });
    fireEvent.change(screen.getByDisplayValue('Bengaluru Plant'), { target: { value: 'Pune Plant' } });
    fireEvent.change(screen.getByDisplayValue('Engineering Spares - Mechanical'), { target: { value: 'Spares' } });
    fireEvent.change(screen.getByPlaceholderText('e.g. PROD-BLR-014'), { target: { value: 'CC-01' } });
    const dateInput = document.querySelector('input[type="date"]') as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '2027-02-01' } });
    fireEvent.change(screen.getByPlaceholderText(/Explain business purpose/i), { target: { value: 'Urgent stock' } });

    fireEvent.click(screen.getByRole('button', { name: /Next: Item Details/i }));
    expect(screen.getByText('B. Item Details')).toBeInTheDocument();

    // Missing item description blocks advancing to Step 3
    fireEvent.click(screen.getByRole('button', { name: /Next: Review & Submit/i }));
    expect(screen.getByText(/Line 1: Item description is required/i)).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/Corrugated Box/i), { target: { value: 'Steel Bolt' } });
    fireEvent.change(screen.getByPlaceholderText(/5-ply/i), { target: { value: 'M8 SS304' } });
    const numberInputs = document.querySelectorAll('input[type="number"]');
    fireEvent.change(numberInputs[0], { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /Next: Review & Submit/i }));
    expect(screen.getByText(/Quantity must be greater than zero/i)).toBeInTheDocument();

    fireEvent.change(numberInputs[0], { target: { value: '600' } });
    const unitInput = screen.getByPlaceholderText('Nos');
    fireEvent.change(unitInput, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /Next: Review & Submit/i }));
    expect(screen.getByText(/UOM is required/i)).toBeInTheDocument();
    fireEvent.change(unitInput, { target: { value: 'Kg' } });

    // Exercise <=5L, >5L and >25L approval route previews
    fireEvent.change(numberInputs[1], { target: { value: '200' } });
    expect(screen.getByText(/Department Manager → HOD → Finance/)).toBeInTheDocument();
    fireEvent.change(numberInputs[1], { target: { value: '1000' } });
    expect(screen.getByText(/Procurement Head/)).toBeInTheDocument();
    fireEvent.change(numberInputs[1], { target: { value: '5000' } });
    expect(screen.getByText(/Management/)).toBeInTheDocument();

    // Add second item without specification to cover '—' fallback in Step 3
    fireEvent.click(screen.getByRole('button', { name: /Add Item/i }));
    const descInputs = screen.getAllByPlaceholderText(/Corrugated Box/i);
    fireEvent.change(descInputs[1], { target: { value: 'Washer' } });
    const removeButtons = screen.getAllByTitle('Remove line item');
    fireEvent.click(removeButtons[1]);
    fireEvent.click(screen.getByRole('button', { name: /Add Item/i }));
    const descInputs2 = screen.getAllByPlaceholderText(/Corrugated Box/i);
    fireEvent.change(descInputs2[1], { target: { value: 'Washer' } });

    // Back to Step 1 and forward again
    fireEvent.click(screen.getByRole('button', { name: /Back: Header Details/i }));
    expect(screen.getByText('A. Requisition Information')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Next: Item Details/i }));

    // Advance to Step 3, test Edit Header / Edit Items / Back, then Submit
    fireEvent.click(screen.getByRole('button', { name: /Next: Review & Submit/i }));
    expect(screen.getByText('C. Review Requisition')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Edit Header/i }));
    expect(screen.getByText('A. Requisition Information')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /3\. Review & Submit/i }));
    fireEvent.click(screen.getByRole('button', { name: /Edit Items/i }));
    expect(screen.getByText('B. Item Details')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Next: Review & Submit/i }));
    fireEvent.click(screen.getByRole('button', { name: /Back: Item Details/i }));
    fireEvent.click(screen.getByRole('button', { name: /Next: Review & Submit/i }));

    // Submit for Approval
    fireEvent.click(screen.getByRole('button', { name: /Submit for Approval/i }));
    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith('/buyer/purchase-requisitions/detail?id=pr-1')
    );

    // Save as Draft error handling
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ success: false, error: 'Save error' }),
    } as Response);
    fireEvent.click(screen.getByRole('button', { name: /Save as Draft/i }));
    await waitFor(() => expect(screen.getByText('Save error')).toBeInTheDocument());
  });

  it('renders PrDetailPage actions (approve, reject, return, submit, convert link, missing id)', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true, data: samplePr }),
    } as Response);

    render(<PrDetailPage />);
    await waitFor(() => expect(screen.getByText(/PR-2026-001 · Details & Tracking/)).toBeInTheDocument());

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Looks good' } });
    fireEvent.click(screen.getByRole('button', { name: /Approve Current Level/i }));
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/pr/pr-1/approve', expect.anything()));

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Need spec' } });
    fireEvent.click(screen.getByRole('button', { name: /Return for Clarification/i }));
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/pr/pr-1/return', expect.anything()));

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Out of budget' } });
    fireEvent.click(screen.getByRole('button', { name: /^Reject$/i }));
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/pr/pr-1/reject', expect.anything()));

    // Action non-Error rejection
    (global.fetch as jest.Mock).mockRejectedValueOnce('action str err');
    fireEvent.click(screen.getByRole('button', { name: /Approve Current Level/i }));
    await waitFor(() => expect(screen.getByText('Action failed.')).toBeInTheDocument());

    // Partially Approved with approval without approverName/comments
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({
        success: true,
        data: {
          ...samplePr,
          status: 'Partially Approved',
          approvals: [{ ...(samplePr.approvals![0]), approverName: null, comments: '' }],
        },
      }),
    } as Response);
    render(<PrDetailPage />);
    await waitFor(() => expect(screen.getByText('Partially Approved')).toBeInTheDocument());

    // Load error path
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: () => Promise.resolve({ success: false, error: 'PR load error' }),
    } as Response);
    render(<PrDetailPage />);
    await waitFor(() => expect(screen.getByText('PR load error')).toBeInTheDocument());

    // Draft PR shows Submit for Approval
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { ...samplePr, status: 'Draft', approvals: [], conversions: [] } }),
    } as Response);
    render(<PrDetailPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Submit for Approval/i })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /Submit for Approval/i }));

    // Approved PR shows Convert to RFQ link
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { ...samplePr, status: 'Approved' } }),
    } as Response);
    render(<PrDetailPage />);
    await waitFor(() => expect(screen.getByText(/Convert to RFQ/i)).toBeInTheDocument());

    // Partially Converted with 0 totals covers || 0 and canConvert branches
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({
        success: true,
        data: {
          ...samplePr,
          status: 'Partially Converted',
          estimatedTotal: 0,
          items: [{ ...(samplePr.items![0]), estimatedLineTotal: 0 }],
        },
      }),
    } as Response);
    render(<PrDetailPage />);
    await waitFor(() => expect(screen.getByText('Partially Converted')).toBeInTheDocument());

    // Non-Error rejection & empty items/approvals/conversions
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { ...samplePr, status: 'Returned for Clarification', items: undefined, approvals: undefined, conversions: undefined } }),
    } as Response);
    render(<PrDetailPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Submit for Approval/i })).toBeInTheDocument());

    (global.fetch as jest.Mock).mockRejectedValueOnce('string error');
    render(<PrDetailPage />);
    await waitFor(() => expect(screen.getByText('Failed to load PR.')).toBeInTheDocument());

    // Missing ID
    mockQueryId = '';
    render(<PrDetailPage />);
    await waitFor(() => expect(screen.getByText('Missing PR ID.')).toBeInTheDocument());
  });

  it('renders ConvertPrPage and converts selected quantities to RFQ', async () => {
    // Approved PR with 0-available item and non-Error rejection
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({
        success: true,
        data: {
          ...samplePr,
          status: 'Approved',
          items: [
            ...(samplePr.items || []),
            { ...(samplePr.items![0]), id: 'pri-2', itemDescription: 'Done Item', availableQuantity: 0, convertedQuantity: 1000 },
          ],
        },
      }),
    } as Response);

    render(<ConvertPrPage />);
    await waitFor(() => expect(screen.getByText('Convert Approved PR to RFQ')).toBeInTheDocument());

    const qtyInput = document.querySelector('input[type="number"]') as HTMLInputElement;
    fireEvent.change(qtyInput, { target: { value: '500' } });
    const checkbox = document.querySelector('input[type="checkbox"]') as HTMLInputElement;
    fireEvent.click(checkbox);
    fireEvent.click(checkbox);
    fireEvent.change(screen.getByDisplayValue(/Packaging — PR-2026-001/i), { target: { value: 'Updated Title' } });
    const convDate = document.querySelector('input[type="date"]') as HTMLInputElement;
    fireEvent.change(convDate, { target: { value: '2027-03-01' } });
    fireEvent.change(screen.getByDisplayValue('Bengaluru Plant'), { target: { value: 'Mumbai Hub' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'mode_3' } });

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { pr: samplePr, rfqNumber: 'RFQ-NEW', rfqId: 'rfq-2' } }),
    } as Response);

    fireEvent.click(screen.getByRole('button', { name: /Create RFQ from Approved PR/i }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/buyer/rfq-summary'));

    // Error state on convert (Error and non-Error)
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: () => Promise.resolve({ success: false, error: 'Quantity exceeded' }),
    } as Response);
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ from Approved PR/i }));
    await waitFor(() => expect(screen.getByText('Quantity exceeded')).toBeInTheDocument());

    (global.fetch as jest.Mock).mockRejectedValueOnce('conv str err');
    fireEvent.click(screen.getByRole('button', { name: /Create RFQ from Approved PR/i }));
    await waitFor(() => expect(screen.getByText('Conversion failed.')).toBeInTheDocument());

    // Non-Error rejection & undefined items
    mockQueryId = 'pr-empty-items';
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { ...samplePr, status: 'Approved', items: undefined } }),
    } as Response);
    render(<ConvertPrPage />);
    await waitFor(() => expect(screen.getByText('Convert Approved PR to RFQ')).toBeInTheDocument());

    mockQueryId = 'pr-str-err';
    (global.fetch as jest.Mock).mockRejectedValueOnce('str');
    render(<ConvertPrPage />);
    await waitFor(() => expect(screen.getByText('Failed to load PR.')).toBeInTheDocument());

    // Missing ID
    mockQueryId = '';
    render(<ConvertPrPage />);
    await waitFor(() => expect(screen.getByText('Missing PR ID.')).toBeInTheDocument());

    // Load error
    mockQueryId = 'pr-bad';
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: () => Promise.resolve({ success: false, error: 'Convert load failed' }),
    } as Response);
    render(<ConvertPrPage />);
    await waitFor(() => expect(screen.getByText('Convert load failed')).toBeInTheDocument());
  });

  it('routes BuyerIngestionWizardPage to Create PR first and gates RFQ behind Approved PR', async () => {
    mockPrIdParam = null;
    render(<BuyerIngestionWizardPage />);
    expect(screen.getByText(/PR-First Procurement:/i)).toBeInTheDocument();
    expect(screen.getByText('Create Purchase Requisition')).toBeInTheDocument();

    mockPrIdParam = 'pr-pending';
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { ...samplePr, status: 'Pending Approval' } }),
    } as Response);
    render(<BuyerIngestionWizardPage />);
    await waitFor(() => expect(screen.getByText(/Approval Required:/i)).toBeInTheDocument());

    mockPrIdParam = 'pr-approved';
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { ...samplePr, status: 'Approved' } }),
    } as Response);
    render(<BuyerIngestionWizardPage />);
    await waitFor(() => expect(screen.getByTestId('mock-ingestion-wizard')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('mock-ingestion-wizard'));
    expect(mockPush).toHaveBeenCalledWith('/buyer/dashboard');

    mockPrIdParam = 'pr-partial';
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { ...samplePr, status: 'Partially Converted' } }),
    } as Response);
    render(<BuyerIngestionWizardPage />);
    await waitFor(() => expect(screen.getAllByTestId('mock-ingestion-wizard').length).toBeGreaterThan(0));

    mockPrIdParam = 'pr-err';
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: () => Promise.resolve({ success: false, error: 'PR not found' }),
    } as Response);
    render(<BuyerIngestionWizardPage />);
    await waitFor(() => expect(screen.getByText('PR not found')).toBeInTheDocument());

    mockPrIdParam = 'pr-str-err';
    (global.fetch as jest.Mock).mockRejectedValueOnce('boom');
    render(<BuyerIngestionWizardPage />);
    await waitFor(() => expect(screen.getByText('Failed to load PR.')).toBeInTheDocument());
  });
});
