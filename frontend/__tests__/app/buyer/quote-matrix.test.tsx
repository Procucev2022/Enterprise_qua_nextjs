import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import QuoteMatrix from '../../../app/buyer/quote-matrix';
import SharedBidComparisonMatrix from '../../../app/components/SharedBidComparisonMatrix';
import { useApp } from '../../../lib/store';
import { formatCurrency, formatIndianDate, formatIndianDateTime, parseRfqTimestamp } from '../../../lib/constants';
import { useRouter, useSearchParams } from 'next/navigation';
import { UI_STRINGS, formatString } from '../../../lib/uiStrings';
import type { RFQItem } from '../../../lib/types';

const mockFetchRFQById = jest.fn().mockResolvedValue({ success: false });
jest.mock('../../../lib/rfqClient', () => ({
  fetchRFQById: (...args: any[]) => mockFetchRFQById(...args),
}));

jest.mock('../../../lib/store', () => ({
  useApp: jest.fn(),
}));

jest.mock('next/navigation', () => ({
  useRouter: jest.fn(),
  useSearchParams: jest.fn(),
}));

jest.mock('../../../app/components/Modals', () => ({
  PurchaseOrderModal: ({ isOpen, onClose, onFinalized, vendorName }: any) =>
    isOpen ? (
      <div data-testid="po-modal">
        <span>PO Modal for {vendorName}</span>
        <button onClick={onClose}>Close PO Modal</button>
        <button onClick={() => onFinalized && onFinalized('PO-2026-9999')}>Finalize PO</button>
      </div>
    ) : null,
  RFQFollowUpDeepDiveModal: ({ isOpen, onClose, rfq }: any) =>
    isOpen ? (
      <div data-testid="deep-dive-modal">
        <span>Deep Dive for {rfq?.rfqNumber}</span>
        <button onClick={onClose}>Close Vendor Follow-Up Details</button>
      </div>
    ) : null,
}));

describe('QuoteMatrix Component Tests', () => {
  const mockShowToast = jest.fn();
  const mockSetSelectedRFQForMatrix = jest.fn();
  const mockOpenRFQDeepDive = jest.fn();
  const mockSetDeepDiveModalOpen = jest.fn();
  const mockOnBackToDashboard = jest.fn();
  const mockRefreshRFQs = jest.fn().mockResolvedValue(undefined);
  const mockPush = jest.fn();
  let mockRfqParam: string | null = null;

  const mockRFQs = [
    {
      id: 'rfq-1',
      rfqNumber: 'RFQ-2026-00421',
      title: 'High Pressure Centrifugal Water Pumps 500 GPM',
      category: 'Engineering Spares - Mechanical',
      intakeSource: 'email_gateway',
      creationDate: '2026-02-28',
      targetDeliveryDate: '2026-03-25',
      budget: 85000,
      quotesCount: 2,
      buyerAccountId: 'buyer-own',
      status: 'In Evaluation' as const,
      chasingActive: true,
      followUpData: {
        totalInvited: 5,
        respondedCount: 3,
        callStats: { total: 5, connected: 4, avgDuration: '1m 45s' },
        whatsappStats: { total: 5, delivered: 5, read: 4, replied: 3 },
        smsStats: { total: 5, delivered: 5, clicked: 4 },
        channels: [],
      },
      quotes: [
        {
          vendorId: 'v-1',
          vendorName: 'Apex Supplies Ltd.',
          vendorCategory: 'Procucev - AI Rec',
          unitPrice: 12500,
          gstPercent: 0,
          totalPrice: 75000,
          leadTimeDays: 14,
          aiMatchScore: 98,
          isBestPrice: true,
          isPreferred: true,
          warrantyYears: 3,
          complianceStatus: 'Fully Compliant',
          paymentTerms: 'Net 45 Days',
          remarks: 'OEM certified warranty with plant dispatch.',
          attachments: [],
        },
        {
          vendorId: 'v-2',
          vendorName: 'Kiran Valve Industries',
          vendorCategory: 'Client List',
          unitPrice: 13200,
          gstPercent: 0,
          totalPrice: 79200,
          leadTimeDays: 21,
          aiMatchScore: 88,
          isBestPrice: false,
          isPreferred: false,
          warrantyYears: 2,
          complianceStatus: 'Minor Exception',
          paymentTerms: 'Net 30 Days',
          remarks: 'Standard mechanical specifications.',
          attachments: [],
        },
      ],
      lineItems: [
        {
          id: 'li-1',
          itemName: 'Centrifugal Pump 500 GPM',
          quantity: 6,
          unit: 'Units',
          targetDate: '2026-03-25',
          technicalSpecs: '15 HP Motor, 500 GPM',
          confidence: 0.95,
          category: 'Pumps & Accessories',
        },
      ],
    },
    {
      id: 'rfq-2',
      rfqNumber: 'RFQ-2026-00422',
      title: 'LV Switchgear Modular Panels',
      category: 'Engineering Spares - Electrical',
      intakeSource: 'web_portal',
      creationDate: '2026-02-28',
      targetDeliveryDate: '2026-03-30',
      budget: 120000,
      quotesCount: 0,
      buyerAccountId: 'buyer-other',
      status: 'Quotes Pending' as const,
      quotes: [],
      lineItems: [],
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    mockRfqParam = null;
    (useRouter as jest.Mock).mockReturnValue({ push: mockPush });
    (useSearchParams as jest.Mock).mockReturnValue({
      get: (key: string) => (key === 'rfq' ? mockRfqParam : null),
    });
    (useApp as jest.Mock).mockReturnValue({
      currentRole: 'buyer',
      rfqs: mockRFQs,
      selectedRFQForMatrix: null,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      openRFQDeepDive: mockOpenRFQDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      selectedRFQForDeepDive: null,
      refreshRFQs: mockRefreshRFQs,
      buyerVendors: [],
    });
  });

  test('renders QuoteMatrix with RFQ switcher, and vendors comparison matrix', () => {
    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText(/Apex Supplies Ltd./i)).toBeInTheDocument();
    expect(screen.getByText(/Kiran Valve Industries/i)).toBeInTheDocument();
    expect(screen.getByText(formatCurrency(85000))).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.screens.quoteMatrix.rankL1Badge)).toBeInTheDocument();
    expect(screen.getByText('L2')).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.screens.quoteMatrix.matrixHeading)).toBeInTheDocument();
  });

  test('syncs RFQ from query parameter rfq when present in URL and matches an RFQ', () => {
    mockRfqParam = 'RFQ-2026-00422';
    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(mockSetSelectedRFQForMatrix).toHaveBeenCalledWith(mockRFQs[1]);
  });

  test('does not sync RFQ if rfqParam matches already-selected RFQ', () => {
    mockRfqParam = 'RFQ-2026-00421';
    (useApp as jest.Mock).mockReturnValue({
      rfqs: mockRFQs,
      selectedRFQForMatrix: mockRFQs[0],
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      openRFQDeepDive: mockOpenRFQDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      selectedRFQForDeepDive: null,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(mockSetSelectedRFQForMatrix).not.toHaveBeenCalled();
  });

  test('renders a line-item-wise comparison row per RFQ item, highlighting the lowest real price, and downloads an Excel file', () => {
    const itemizedRfq = {
      ...mockRFQs[0],
      id: 'rfq-itemized',
      rfqNumber: 'RFQ-2026-ITEM01',
      extractedEntities: [
        { id: 'li-a', itemName: 'Centrifugal Pump 500 GPM', quantity: 6, unit: 'Units' },
        { id: 'li-b', itemName: 'Mounting Bracket', quantity: 12, unit: 'Units' },
      ],
      quotes: [
        {
          ...mockRFQs[0].quotes[0],
          lineItemQuotes: [
            { lineItemId: 'li-a', itemName: 'Centrifugal Pump 500 GPM', quantity: 6, unitPrice: 12000, totalPrice: 72000 },
            { lineItemId: 'li-b', itemName: 'Mounting Bracket', quantity: 12, unitPrice: 300, totalPrice: 3600 },
          ],
        },
        {
          ...mockRFQs[0].quotes[1],
        },
      ],
    };
    (useApp as jest.Mock).mockReturnValue({
      rfqs: [itemizedRfq],
      selectedRFQForMatrix: itemizedRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      openRFQDeepDive: mockOpenRFQDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      selectedRFQForDeepDive: null,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

    expect(screen.getByText(UI_STRINGS.screens.quoteMatrix.matrixHeading)).toBeInTheDocument();
    expect(screen.getByText('Centrifugal Pump 500 GPM')).toBeInTheDocument();
    expect(screen.getByText('Mounting Bracket')).toBeInTheDocument();
    expect(screen.getByText('12,000')).toBeInTheDocument();
    expect(screen.queryByText(/not itemized/i)).not.toBeInTheDocument();

    const downloadBtn = screen.getByText(UI_STRINGS.screens.quoteMatrix.downloadFullQuotesExcel);
    expect(downloadBtn).toBeInTheDocument();
    expect(screen.queryByText('Download Excel')).not.toBeInTheDocument();

    const originalCreateObjectURL = URL.createObjectURL;
    URL.createObjectURL = jest.fn(() => 'blob:mock');
    URL.revokeObjectURL = jest.fn();
    fireEvent.click(downloadBtn);
    URL.createObjectURL = originalCreateObjectURL;
  });

  test('allows selecting a different RFQ from dropdown or ignoring non-matching selection', () => {
    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    const select = screen.getByRole('combobox');
    fireEvent.change(select, { target: { value: 'rfq-2' } });
    expect(mockSetSelectedRFQForMatrix).toHaveBeenCalledWith(mockRFQs[1]);

    fireEvent.change(select, { target: { value: 'unknown-id' } });
  });

  test('triggers PO generator modal for all vendor columns and closes modal', () => {
    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

    const selectApexBtn = screen.getByRole('button', { name: 'Select Apex' });
    fireEvent.click(selectApexBtn);

    expect(screen.getByTestId('po-modal')).toBeInTheDocument();
    const closeBtn = screen.getByText(/Close PO Modal/i);
    fireEvent.click(closeBtn);

    const selectKiranBtn = screen.getByRole('button', { name: 'Select Kiran' });
    fireEvent.click(selectKiranBtn);
    expect(screen.getByText(/PO Modal for Kiran Valve Industries/i)).toBeInTheDocument();
  });

  test('handles PO finalized flow, triggers toast, refreshRFQs, and router push', async () => {
    (useApp as jest.Mock).mockReturnValue({
      rfqs: mockRFQs,
      selectedRFQForMatrix: mockRFQs[0],
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      openRFQDeepDive: mockOpenRFQDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      selectedRFQForDeepDive: null,
      refreshRFQs: mockRefreshRFQs,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    const selectApexBtn = screen.getByRole('button', { name: 'Select Apex' });
    fireEvent.click(selectApexBtn);

    const finalizeBtn = screen.getByText('Finalize PO');
    fireEvent.click(finalizeBtn);

    expect(mockShowToast).toHaveBeenCalledWith('PPO Finalised', expect.stringContaining('PO-2026-9999'), 'success');
    expect(mockRefreshRFQs).toHaveBeenCalled();
    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith(`/buyer/rfq-details?rfq=${encodeURIComponent(mockRFQs[0].rfqNumber)}`);
    });
  });

  test('renders view finalised PO on awarded vendor and bid concluded on other vendors when PO is finalised', () => {
    const poFinalisedRfq = {
      ...mockRFQs[0],
      status: 'PO Generated' as const,
      poFinalised: true,
      poNumber: 'PO-2026-00421',
      awardedVendor: 'Apex Supplies Ltd.',
      awardedAmount: 75000,
      quotes: [
        { ...mockRFQs[0].quotes[0], status: 'Awarded', awarded: true },
        { ...mockRFQs[0].quotes[1], status: 'Submitted', awarded: false },
      ],
    };

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [poFinalisedRfq],
      selectedRFQForMatrix: poFinalisedRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      openRFQDeepDive: mockOpenRFQDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      selectedRFQForDeepDive: null,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

    expect(screen.getByText(/\[ VIEW FINALISED PRE-PURCHASE ORDER \]/i)).toBeInTheDocument();
    expect(screen.getByText(/Bid Concluded/i)).toBeInTheDocument();

    const viewDetailsBtn = screen.getByText(/View RFQ Details ↗/i);
    fireEvent.click(viewDetailsBtn);
    expect(mockPush).toHaveBeenCalledWith(`/buyer/rfq-details?rfq=${encodeURIComponent(poFinalisedRfq.rfqNumber)}`);
  });

  test('triggers openRFQDeepDive and closes deep dive modal with selectedRFQForDeepDive fallback to currentRFQ', () => {
    (useApp as jest.Mock).mockReturnValue({
      rfqs: mockRFQs,
      selectedRFQForMatrix: null,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      openRFQDeepDive: mockOpenRFQDeepDive,
      deepDiveModalOpen: true,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      selectedRFQForDeepDive: null,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText(/Deep Dive for RFQ-2026-00421/i)).toBeInTheDocument();

    const deepDiveBtn = screen.getByText(/Vendor Follow-Up Details \(.*Responded\)/i);
    fireEvent.click(deepDiveBtn);

    expect(mockOpenRFQDeepDive).toHaveBeenCalledWith(mockRFQs[0]);

    const closeDeepDiveBtn = screen.getByText(/Close Vendor Follow-Up Details/i);
    fireEvent.click(closeDeepDiveBtn);
    expect(mockSetDeepDiveModalOpen).toHaveBeenCalledWith(false);
  });

  test('triggers onBackToDashboard when back button is clicked', () => {
    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    const backBtn = screen.getByText(/Back to Command Center/i);
    fireEvent.click(backBtn);

    expect(mockOnBackToDashboard).toHaveBeenCalled();
  });

  test('renders Direct Email Quotes banner for mode_0, v0, and version_0 sourcing modes in buyer role', () => {
    const v0Rfq = {
      ...mockRFQs[0],
      sourcingMode: 'mode_0',
    };
    (useApp as jest.Mock).mockReturnValue({
      currentRole: 'buyer',
      rfqs: [v0Rfq],
      selectedRFQForMatrix: v0Rfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
    });

    const { rerender } = render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText(/Direct Email Quotes \(Version 0 Free Starter\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Check your inbox for vendor quotations/i)).toBeInTheDocument();

    const v0Alt = { ...mockRFQs[0], sourcingMode: 'v0' };
    (useApp as jest.Mock).mockReturnValue({
      currentRole: 'buyer',
      rfqs: [v0Alt],
      selectedRFQForMatrix: v0Alt,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
    });
    rerender(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText(/Direct Email Quotes/i)).toBeInTheDocument();

    const v0Alt2 = { ...mockRFQs[0], sourcingMode: 'version_0' };
    (useApp as jest.Mock).mockReturnValue({
      currentRole: 'buyer',
      rfqs: [v0Alt2],
      selectedRFQForMatrix: v0Alt2,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
    });
    rerender(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText(/Direct Email Quotes/i)).toBeInTheDocument();
  });

  test('renders Quotes Sealed banner when buyer role and quotesHidden is true', () => {
    const sealedRfq = {
      ...mockRFQs[0],
      quotesHidden: true,
      quotesHiddenReason: 'Quotes are sealed until bidding deadline.',
      quotesHiddenUntil: '2026-03-10T12:00:00.000Z',
    };
    (useApp as jest.Mock).mockReturnValue({
      currentRole: 'buyer',
      rfqs: [sealedRfq],
      selectedRFQForMatrix: sealedRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
    });

    const { rerender } = render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText(/Quotes Sealed — 48-Hour Bidding Period Active/i)).toBeInTheDocument();
    expect(screen.getByText(/Quotes are sealed until bidding deadline./i)).toBeInTheDocument();
    expect(screen.getByText(/Unseals on:/i)).toBeInTheDocument();

    const sealedFallback = {
      ...mockRFQs[0],
      quotesHidden: true,
      quotesHiddenReason: undefined,
      quotesHiddenUntil: undefined,
    };
    (useApp as jest.Mock).mockReturnValue({
      currentRole: 'buyer',
      rfqs: [sealedFallback],
      selectedRFQForMatrix: sealedFallback,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
    });
    rerender(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText(/Received quotations remain hidden/i)).toBeInTheDocument();
    expect(screen.getByText(/hidden from the buyer for 48 hours after release/i)).toBeInTheDocument();
  });

  test('renders quote attachments, vendor rank ties with lead time, and custom taxes/delivery charges', () => {
    const tieRfq = {
      ...mockRFQs[0],
      targetDeliveryDate: undefined,
      target_delivery_date: '2026-04-15',
      extractedEntities: [
        { id: 'li-1', itemName: 'Piping Spec', quantity: 2, technicalSpecs: 'Custom Heavy Grade', unit: 'Meters' },
        { id: 'li-2', itemName: 'Flange Pair', quantity: 4, technicalSpecs: 'Flange Pair', unit: '' },
        { id: 'li-3', itemName: 'Gasket Set', quantity: 10 },
      ],
      quotes: [
        {
          vendorId: 'v-tie-1',
          vendorName: 'Alpha Supplies',
          vendorCategory: 'Registered Supplier',
          unitPrice: 1000,
          totalPrice: 0,
          leadTimeDays: 10,
          taxes: 150,
          deliveryCharges: 50,
          isPreferred: true,
          attachments: [
            { id: 'att-1', fileName: 'Alpha_Warranty.pdf', sizeBytes: 2048, mimeType: 'application/pdf', uploadedAt: '2026-03-01' },
          ],
          lineItemQuotes: [
            { lineItemId: 'li-1', itemName: 'Piping Spec', unitPrice: 1000, totalPrice: 2000, leadTimeDays: 7 },
            { lineItemId: 'non-matching-id', itemName: 'Flange Pair', unitPrice: 500, totalPrice: 2000 },
            { lineItemId: 'li-3', itemName: 'Gasket Set', unitPrice: 0 },
          ],
          taxRate: 12,
        },
        {
          vendorId: 'v-tie-2',
          vendorName: 'Beta Supplies',
          vendorCategory: 'Verified Supplier',
          unitPrice: 1000,
          totalPrice: 2000,
          leadTimeDays: 5,
          attachments: [],
          lineItemQuotes: [],
        },
        {
          vendorId: 'v-tie-3',
          vendorName: 'Gamma Supplies',
          vendorCategory: 'Standard Supplier',
          unitPrice: 3000,
          totalPrice: 6000,
          leadTimeDays: 20,
          attachments: [],
          lineItemQuotes: [],
        },
      ],
    };

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [tieRfq],
      selectedRFQForMatrix: tieRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      openRFQDeepDive: mockOpenRFQDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      selectedRFQForDeepDive: null,
      activeBuyerAccount: { id: 'buyer-1', organizationName: 'Buyer Corp' },
      buyerVendors: [
        { id: 'v-tie-1', name: 'Alpha Supplies' },
        { id: 'v-other', name: 'Other Vendor' },
      ],
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

    expect(screen.getByText('Alpha_Warranty.pdf')).toBeInTheDocument();
    expect(screen.getByText('Download Full Quotes (Excel)')).toBeInTheDocument();

    const downloadFullBtn = screen.getByText('Download Full Quotes (Excel)');
    fireEvent.click(downloadFullBtn);
    expect(screen.getByRole('menuitem', { name: UI_STRINGS.screens.quoteMatrix.downloadExcelItemWise })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: UI_STRINGS.screens.quoteMatrix.downloadExcelRfqLevel })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: UI_STRINGS.screens.quoteMatrix.downloadExcelItemWise }));
    fireEvent.click(downloadFullBtn);
    fireEvent.click(screen.getByRole('menuitem', { name: UI_STRINGS.screens.quoteMatrix.downloadExcelRfqLevel }));

    const selectAlphaBtn = screen.getByRole('button', { name: 'Select Alpha' });
    fireEvent.click(selectAlphaBtn);
    if (screen.queryByRole('button', { name: /Proceed with Partial Award/i })) {
      fireEvent.click(screen.getByRole('button', { name: /Proceed with Partial Award/i }));
    }
    expect(screen.getByText(/PO Modal for Alpha Supplies/i)).toBeInTheDocument();
  });

  test('shows the GST Amount as unset dash when a quote has no tax rate', () => {
    const noRateRfq = {
      ...mockRFQs[0],
      extractedEntities: [
        { id: 'li-1', itemName: 'Piping Spec', quantity: 2, technicalSpecs: 'Custom Heavy Grade', unit: 'Meters' },
      ],
      quotes: [
        {
          vendorId: 'v-no-rate',
          vendorName: 'Delta Supplies',
          vendorCategory: 'Verified Supplier',
          unitPrice: 1000,
          totalPrice: 2000,
          leadTimeDays: 6,
          attachments: [],
          lineItemQuotes: [{ lineItemId: 'li-1', itemName: 'Piping Spec', unitPrice: 1000, totalPrice: 2000, leadTimeDays: 6 }],
        },
      ],
    };

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [noRateRfq],
      selectedRFQForMatrix: noRateRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      openRFQDeepDive: mockOpenRFQDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      selectedRFQForDeepDive: null,
      activeBuyerAccount: { id: 'buyer-1', organizationName: 'Buyer Corp' },
      buyerVendors: [],
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

    const gstRow = screen.getByText(UI_STRINGS.screens.quoteMatrix.rowGstAmount).closest('tr') as HTMLElement;
    expect(within(gstRow).getByText(UI_STRINGS.dataLoad.emptyCell)).toBeInTheDocument();
  });

  test('renders Basic Amount, GST Amount, and Total Amount accurately without double-counting tax', () => {
    const discountedRfq = {
      ...mockRFQs[0],
      extractedEntities: [
        { id: 'li-disc-1', itemName: 'Industrial Sensor', quantity: 2, unit: 'Nos' },
      ],
      quotes: [
        {
          vendorId: 'v-disc-1',
          vendorName: 'Discounted Supplies',
          vendorCategory: 'Verified Supplier' as const,
          unitPrice: 100,
          totalPrice: 188.8,
          leadTimeDays: 5,
          discountPercent: 20,
          discountAmount: 40,
          taxableAmount: 160,
          taxRate: 18,
          taxAmount: 28.8,
          lineItemQuotes: [
            {
              lineItemId: 'li-disc-1',
              itemName: 'Industrial Sensor',
              quantity: 2,
              unitPrice: 100,
              totalPrice: 188.8,
              discountPercent: 20,
              discountAmount: 40,
              taxableAmount: 160,
              taxRate: 18,
              taxAmount: 28.8,
            },
          ],
        },
      ],
    };

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [discountedRfq],
      selectedRFQForMatrix: discountedRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      openRFQDeepDive: mockOpenRFQDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      selectedRFQForDeepDive: null,
      activeBuyerAccount: { id: 'buyer-1', organizationName: 'Buyer Corp' },
      buyerVendors: [],
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

    const basicRow = screen.getByText(UI_STRINGS.screens.quoteMatrix.rowBasicAmount).closest('tr') as HTMLElement;
    const discountRow = screen.getByText(UI_STRINGS.screens.quoteMatrix.rowDiscountAmount).closest('tr') as HTMLElement;
    const gstRow = screen.getByText(UI_STRINGS.screens.quoteMatrix.rowGstAmount).closest('tr') as HTMLElement;
    const totalRow = screen.getByText(UI_STRINGS.screens.quoteMatrix.rowTotalAmount).closest('tr') as HTMLElement;

    expect(within(basicRow).getByText(formatCurrency(200))).toBeInTheDocument();
    expect(within(discountRow).getByText(formatCurrency(40))).toBeInTheDocument();
    expect(within(gstRow).getByText(formatCurrency(29))).toBeInTheDocument();
    expect(within(totalRow).getByText(formatCurrency(189))).toBeInTheDocument();
  });

  test('handles awarded vendor matching by awardedVendorId, awardedVendor name, and poFinalised flags', () => {
    const awardedByIdRfq = {
      ...mockRFQs[0],
      status: 'PO Generated' as const,
      poFinalised: true,
      poNumber: undefined,
      awardedVendor: undefined,
      awardedVendorId: 'v-2',
      quotes: [
        { ...mockRFQs[0].quotes[0], status: 'Submitted', awarded: false },
        { ...mockRFQs[0].quotes[1], status: 'Awarded', awarded: true },
      ],
    };

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [awardedByIdRfq],
      selectedRFQForMatrix: awardedByIdRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      openRFQDeepDive: mockOpenRFQDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      selectedRFQForDeepDive: null,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

    expect(screen.getByText(/PO Generated was officially finalised and recorded for awarded vendor/i)).toBeInTheDocument();
    const viewPoBtn = screen.getByText(/\[ VIEW FINALISED PRE-PURCHASE ORDER \]/i);
    fireEvent.click(viewPoBtn);
    expect(screen.getByText(/PO Modal for Kiran Valve Industries/i)).toBeInTheDocument();
  });

  test('handles fallback when all delivery dates are unassigned', () => {
    const unassignedDateRfq = {
      ...mockRFQs[0],
      targetDeliveryDate: undefined,
      target_delivery_date: undefined,
      deadline: undefined,
      chasingActive: false,
      followUpData: undefined,
    };

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [unassignedDateRfq],
      selectedRFQForMatrix: unassignedDateRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText(UI_STRINGS.rfqDetails.unsetValue)).toBeInTheDocument();
  });

  test('handles deadline date fallback when targetDeliveryDate and target_delivery_date are missing', () => {
    const deadlineRfq = {
      ...mockRFQs[0],
      targetDeliveryDate: undefined,
      target_delivery_date: undefined,
      deadline: '2026-05-20',
    };

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [deadlineRfq],
      selectedRFQForMatrix: deadlineRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText(formatIndianDate('2026-05-20'))).toBeInTheDocument();
  });

  test('renders line items with missing real prices and unitemized vendor without item quantity', () => {
    const zeroPriceRfq = {
      ...mockRFQs[0],
      extractedEntities: [
        { id: 'item-null', itemName: 'Mystery Valve', quantity: undefined, technicalSpecs: undefined },
      ],
      quotes: [
        {
          vendorId: 'v-zero-1',
          vendorName: 'Zero Price Vendor',
          vendorCategory: 'Standard',
          unitPrice: 0,
          totalPrice: 0,
          leadTimeDays: 10,
          attachments: undefined,
          lineItemQuotes: [
            { lineItemId: 'item-null', itemName: 'Mystery Valve', unitPrice: 0, totalPrice: 0 },
          ],
        },
      ],
    };

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [zeroPriceRfq],
      selectedRFQForMatrix: zeroPriceRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      buyerVendors: [{ id: 'other-id', name: 'Zero Price Vendor' }],
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText('Mystery Valve')).toBeInTheDocument();

    const selectBtn = screen.getByText(/Select Zero/i);
    fireEvent.click(selectBtn);
  });

  test('handles RFQ with undefined quotes and undefined extractedEntities', () => {
    const emptyQuotesRfq = {
      ...mockRFQs[0],
      quotes: undefined,
      extractedEntities: undefined,
    };
    (useApp as jest.Mock).mockReturnValue({
      rfqs: [emptyQuotesRfq],
      selectedRFQForMatrix: emptyQuotesRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText(/Quotes Pending for this RFQ/i)).toBeInTheDocument();
  });

  test('sorts quotes by lead time when total prices are identical, including undefined lead times', () => {
    const tieRfq = {
      ...mockRFQs[0],
      extractedEntities: [],
      quotes: [
        {
          vendorId: 'v-lead-1',
          vendorName: 'Lead 1 Vendor',
          unitPrice: 5000,
          totalPrice: 5000,
          leadTimeDays: undefined,
          isBestPrice: true,
        },
        {
          vendorId: 'v-lead-2',
          vendorName: 'Lead 2 Vendor',
          unitPrice: 5000,
          totalPrice: 5000,
          leadTimeDays: 14,
          isBestPrice: false,
        },
        {
          vendorId: 'v-lead-3',
          vendorName: 'Lead 3 Vendor',
          unitPrice: 5000,
          totalPrice: 5000,
          leadTimeDays: 7,
          isBestPrice: false,
        },
      ],
    };
    (useApp as jest.Mock).mockReturnValue({
      rfqs: [tieRfq],
      selectedRFQForMatrix: tieRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText('Lead 1 Vendor')).toBeInTheDocument();
    expect(screen.getByText('Lead 2 Vendor')).toBeInTheDocument();
    expect(screen.getByText('Lead 3 Vendor')).toBeInTheDocument();
  });

  test('handles dynamic vendorId fallback where vendor is not found in vendorRankMap', () => {
    let idCalls = 0;
    let idCalls2 = 0;
    const trickyRfq = {
      ...mockRFQs[0],
      extractedEntities: [
        { id: '', itemName: 'Unidentified Line', quantity: 1 },
      ],
      quotes: [
        {
          get vendorId() {
            idCalls++;
            return idCalls <= 2 ? 'v-dynamic-1' : 'v-missing-1';
          },
          vendorName: 'Dynamic Vendor 1',
          unitPrice: 2000,
          totalPrice: 2000,
          leadTimeDays: 10,
          isBestPrice: true,
          taxes: 200,
        },
        {
          get vendorId() {
            idCalls2++;
            return idCalls2 <= 2 ? 'v-dynamic-2' : 'v-missing-2';
          },
          vendorName: 'Dynamic Vendor 2',
          unitPrice: 3000,
          totalPrice: 3000,
          leadTimeDays: 12,
          isBestPrice: false,
        },
      ],
    };

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [trickyRfq],
      selectedRFQForMatrix: trickyRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getAllByText('Dynamic Vendor 1').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Dynamic Vendor 2').length).toBeGreaterThan(0);
  });

  test('matches line items by item description case-insensitively when lineItemId does not match', () => {
    const nameMatchRfq = {
      ...mockRFQs[0],
      extractedEntities: [
        { id: 'diff-id-1', itemName: 'Industrial Flange 2-Inch', quantity: 5 },
        { id: 'diff-id-2', itemName: '', quantity: 1 },
      ],
      quotes: [
        {
          vendorId: 'v-name-1',
          vendorName: 'Name Match Vendor',
          unitPrice: 400,
          totalPrice: 2000,
          lineItemQuotes: [
            { lineItemId: 'nomatch', itemName: '  industrial flange 2-inch  ', unitPrice: 400, totalPrice: 2000 },
            { lineItemId: 'nomatch2', itemName: '', unitPrice: 100 },
          ],
        },
      ],
    };

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [nameMatchRfq],
      selectedRFQForMatrix: nameMatchRfq,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText('Industrial Flange 2-Inch')).toBeInTheDocument();
  });

  test('renders empty quotes state when selected RFQ has zero quotes', () => {
    (useApp as jest.Mock).mockReturnValue({
      rfqs: mockRFQs,
      selectedRFQForMatrix: mockRFQs[1],
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      openRFQDeepDive: mockOpenRFQDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      selectedRFQForDeepDive: null,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText(/Quotes Pending for this RFQ/i)).toBeInTheDocument();
  });

  test('renders empty state when no RFQs exist', () => {
    (useApp as jest.Mock).mockReturnValue({
      rfqs: [],
      selectedRFQForMatrix: null,
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      openRFQDeepDive: mockOpenRFQDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      selectedRFQForDeepDive: null,
    });

    render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
    expect(screen.getByText(/No RFQs Available/i)).toBeInTheDocument();
  });

  describe('scopeToOwnBuyerAccount (the buyer route only — category manager leaves this off)', () => {
    test("renders the buyer's own (already-scoped) RFQ list and default selection", () => {
      (useApp as jest.Mock).mockReturnValue({
        rfqs: [mockRFQs[0]],
        selectedRFQForMatrix: null,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
        openRFQDeepDive: mockOpenRFQDeepDive,
        deepDiveModalOpen: false,
        setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
        selectedRFQForDeepDive: null,
      });

      render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} scopeToOwnBuyerAccount />);

      expect(screen.getByText('RFQ-2026-00421')).toBeInTheDocument();
      expect(screen.getByText(/Apex Supplies Ltd./i)).toBeInTheDocument();

      const select = screen.getByRole('combobox') as HTMLSelectElement;
      const optionValues = Array.from(select.options).map((o) => o.value);
      expect(optionValues).toEqual(['rfq-1']);
    });

    test("ignores a selectedRFQForMatrix left over from another role and falls back to this buyer's own list", () => {
      (useApp as jest.Mock).mockReturnValue({
        rfqs: [mockRFQs[0]],
        selectedRFQForMatrix: mockRFQs[1],
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
        openRFQDeepDive: mockOpenRFQDeepDive,
        deepDiveModalOpen: false,
        setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
        selectedRFQForDeepDive: null,
      });

      render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} scopeToOwnBuyerAccount />);

      expect(screen.getByText('RFQ-2026-00421')).toBeInTheDocument();
      expect(screen.queryByText('LV Switchgear Modular Panels')).not.toBeInTheDocument();
    });

    test('without the prop (category manager route), the full cross-buyer list is shown', () => {
      (useApp as jest.Mock).mockReturnValue({
        rfqs: mockRFQs,
        selectedRFQForMatrix: null,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
        openRFQDeepDive: mockOpenRFQDeepDive,
        deepDiveModalOpen: false,
        setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
        selectedRFQForDeepDive: null,
      });

      render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

      const select = screen.getByRole('combobox') as HTMLSelectElement;
      const optionValues = Array.from(select.options).map((o) => o.value);
      expect(optionValues).toEqual(['rfq-1', 'rfq-2']);
    });

    test('does not render the AI Quality / Match Score section (removed from vendor comparison)', () => {
      const rfqWithBreakdown = {
        ...mockRFQs[0],
        quotes: [
          {
            ...mockRFQs[0].quotes[0],
            aiMatchScore: 70,
            scoreBreakdown: {
              price: { score: 100, weighted: 45, maxWeight: 45 },
              leadTime: { score: 0, weighted: 0, maxWeight: 30 },
              warranty: { score: 100, weighted: 25, maxWeight: 25 },
            },
          },
        ],
      };

      (useApp as jest.Mock).mockReturnValue({
        rfqs: [rfqWithBreakdown],
        selectedRFQForMatrix: rfqWithBreakdown,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
        openRFQDeepDive: mockOpenRFQDeepDive,
        deepDiveModalOpen: false,
        setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
        selectedRFQForDeepDive: null,
      });

      render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
      expect(screen.queryByText('AI Quality / Match Score')).not.toBeInTheDocument();
      expect(screen.queryByText('P: 45')).not.toBeInTheDocument();
      expect(screen.queryByText('L: 0')).not.toBeInTheDocument();
      expect(screen.queryByText('W: 25')).not.toBeInTheDocument();
    });

    test('renders unified Bid Comparison Matrix columns and bottom rows for Portal and Email quotes without a Best Price row', () => {
      const rfqWithMixedSources = {
        ...mockRFQs[0],
        extractedEntities: [
          {
            id: 'li-m1',
            itemName: 'MPL-B320P-SJ72AA',
            technicalSpecs: 'MP-Series MPL Low-Inertia Brushless Servo Motor',
            quantity: 2,
            unit: 'Nos',
          },
        ],
        quotes: [
          {
            ...mockRFQs[0].quotes[0],
            vendorId: 'v-portal-1',
            vendorName: 'Plc Control Systems',
            source: 'portal' as const,
            unitPrice: 160000,
            totalPrice: 320000,
            gstPercent: undefined,
            taxes: 57600,
            warrantyYears: 2,
            paymentTerms: '',
            submittedAt: '2026-11-30T10:00:00.000Z',
            remarks: 'Quotation provided for items 1, 2, and 3 only.',
            lineItemQuotes: [
              { lineItemId: 'li-m1', itemName: 'MPL-B320P-SJ72AA', quantity: 2, unitPrice: 160000, totalPrice: 320000 },
            ],
          },
          {
            ...mockRFQs[0].quotes[1],
            vendorId: 'v-email-2',
            vendorName: 'Zancot Electronics',
            source: 'email' as const,
            unitPrice: 128799,
            totalPrice: 257598,
            gstPercent: undefined,
            taxes: 46368,
            warrantyYears: 2,
            paymentTerms: '100% prior to dispatch (50% against PI for order initiation)',
            submittedAt: '2026-12-01T10:00:00.000Z',
            remarks: '18% GST Extra, Freight and packing charges Extra.',
            lineItemQuotes: [
              { lineItemId: 'li-m1', itemName: 'MPL-B320P-SJ72AA', quantity: 2, unitPrice: 128799, totalPrice: 257598 },
            ],
          },
        ],
      };

      (useApp as jest.Mock).mockReturnValue({
        rfqs: [rfqWithMixedSources],
        selectedRFQForMatrix: rfqWithMixedSources,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
        openRFQDeepDive: mockOpenRFQDeepDive,
        deepDiveModalOpen: false,
        setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
        selectedRFQForDeepDive: null,
      });

      render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

      const card = screen.getByTestId('bid-comparison-matrix-card');
      expect(card).toHaveClass('h-auto');
      const table = within(card).getByRole('table');
      expect(table).toHaveClass('h-auto');

      // Two-tier headers & merged vendor columns
      const qm = UI_STRINGS.screens.quoteMatrix;
      const expectedInitialUnit = formatString(qm.colInitialUnitPrice, { tag: 'INR, ₹' });
      const expectedFinalUnit = formatString(qm.colFinalUnitPrice, { tag: 'INR, ₹' });
      const expectedInitialTotal = formatString(qm.colInitialTotalAmount, { tag: 'INR, ₹' });
      const expectedFinalTotal = formatString(qm.colFinalTotalAmount, { tag: 'INR, ₹' });

      expect(screen.getByText(qm.colSno)).toBeInTheDocument();
      expect(screen.getByText(qm.colItemDescription)).toBeInTheDocument();
      expect(screen.getAllByText(expectedInitialUnit)).toHaveLength(2);
      expect(screen.getAllByText(expectedFinalUnit)).toHaveLength(2);
      expect(screen.getAllByText(qm.colDiscountPercent)).toHaveLength(2);
      expect(screen.getAllByText(qm.colGstPercent)).toHaveLength(2);
      expect(screen.getAllByText(expectedInitialTotal)).toHaveLength(2);
      expect(screen.getAllByText(expectedFinalTotal)).toHaveLength(2);
      expect(screen.getByText('L2')).toBeInTheDocument();
      expect(screen.getByText(qm.rankL1Badge)).toBeInTheDocument();

      // Sub-header columns appear strictly in Initial Unit Price -> Final Unit Price -> Discount (%) -> GST % -> Initial Total Amount -> Final Total Amount order under each vendor
      const headerRows = within(table).getAllByRole('row').slice(0, 2);
      const subHeaders = within(headerRows[1]).getAllByRole('columnheader').map((cell) => cell.textContent?.trim());
      expect(subHeaders).toEqual([
        expectedInitialUnit,
        expectedFinalUnit,
        qm.colDiscountPercent,
        qm.colGstPercent,
        expectedInitialTotal,
        expectedFinalTotal,
        expectedInitialUnit,
        expectedFinalUnit,
        qm.colDiscountPercent,
        qm.colGstPercent,
        expectedInitialTotal,
        expectedFinalTotal,
      ]);

      // Vendor header cells span 6 sub-columns cleanly in compact mode, and GST % displays percentage-only (18%)
      const topHeaderCells = within(headerRows[0]).getAllByRole('columnheader');
      expect(topHeaderCells[4]).toHaveAttribute('colSpan', '6');
      expect(topHeaderCells[5]).toHaveAttribute('colSpan', '6');
      expect(screen.getAllByText('18%')).toHaveLength(2);

      // Exact row order in default compact mode: 2 header rows + 1 line item + 10 bottom rows (Warranty + Lead Time + commercial rows) = 13 rows total
      const allRows = within(table).getAllByRole('row');
      expect(allRows).toHaveLength(13);
      const tbodyRows = allRows.slice(2);
      expect(tbodyRows.map((row) => row.querySelectorAll('td')[1]?.textContent?.trim())).toEqual([
        'MPL-B320P-SJ72AASpec: MP-Series MPL Low-Inertia Brushless Servo Motor',
        UI_STRINGS.screens.quoteMatrix.rowBasicAmount,
        UI_STRINGS.screens.quoteMatrix.rowDiscountAmount,
        UI_STRINGS.screens.quoteMatrix.rowGstAmount,
        UI_STRINGS.screens.quoteMatrix.rowTotalAmount,
        UI_STRINGS.screens.quoteMatrix.rowWarranty,
        UI_STRINGS.screens.quoteMatrix.rowLeadTime,
        UI_STRINGS.screens.quoteMatrix.rowPaymentTerms,
        UI_STRINGS.screens.quoteMatrix.rowSubmitted,
        UI_STRINGS.screens.quoteMatrix.rowRemarks,
        UI_STRINGS.screens.quoteMatrix.rowSelectionAction,
      ]);
      expect(screen.queryByText(/^Best Price$/)).not.toBeInTheDocument();
      expect(screen.getByText('30/11/2026')).toBeInTheDocument();
      expect(screen.getByText('01/12/2026')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Select Plc' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Select Zancot' })).toBeInTheDocument();
    });

    it('renders followUpData AI strip with accurate responded and total invited counts and L2 rank badge', () => {
      const pastTime = new Date(Date.now() - 50 * 60 * 60 * 1000).toISOString();
      const rfqWithFollowUp: RFQItem = {
        ...mockRFQs[0],
        id: 'rfq-fup-deep',
        rfqNumber: 'RFQ-FUP-001',
        createdAt: pastTime,
        status: 'In Evaluation',
        sourcingMode: 'mode_1',
        chasingActive: true,
        extractedEntities: [],
        assignedVendors: [],
        procucevVendorCount: 4,
        quotesCount: 1,
        quotes: [
          {
            vendorId: 'v-1',
            vendorName: 'Apex Supplies Ltd.',
            vendorCategory: 'Procucev - AI Rec',
            unitPrice: 12500,
            gstPercent: 0,
            totalPrice: 75000,
            leadTimeDays: 14,
            aiMatchScore: 94,
            warrantyYears: 2,
            complianceStatus: 'Fully Compliant',
            paymentTerms: 'Net 30',
            remarks: 'Early shipment offered',
            isPreferred: true,
            isBestPrice: true,
            source: 'portal',
            submissionMethod: 'portal',
            status: 'submitted',
          },
          {
            vendorId: 'v-2',
            vendorName: 'Global Valves Ltd.',
            vendorCategory: 'Client List',
            unitPrice: 13000,
            gstPercent: 0,
            totalPrice: 78000,
            leadTimeDays: 10,
            aiMatchScore: 89,
            warrantyYears: 2,
            complianceStatus: 'Fully Compliant',
            paymentTerms: 'Net 45',
            remarks: 'Standard offer',
            isPreferred: false,
            isBestPrice: false,
            source: 'email',
            submissionMethod: 'email',
            status: 'submitted',
          },
          {
            vendorId: 'v-3',
            vendorName: 'Precision Engineering',
            vendorCategory: 'Procucev Network',
            unitPrice: 14000,
            gstPercent: 0,
            totalPrice: 84000,
            leadTimeDays: 20,
            aiMatchScore: 85,
            warrantyYears: 1,
            complianceStatus: 'Minor Exception',
            paymentTerms: 'Net 60',
            remarks: 'Extended lead time',
            isPreferred: false,
            isBestPrice: false,
            source: 'email',
            submissionMethod: 'email',
            status: 'submitted',
          },
        ],
        followUpData: {
          rfqNumber: 'RFQ-FUP-001',
          autoChasingEnabled: true,
          totalInvited: 0,
          respondedCount: 0,
          callStats: { total: 4, connected: 1, avgDuration: '45s' },
          whatsappStats: { total: 4, delivered: 4, read: 2, replied: 1 },
          smsStats: { total: 4, delivered: 4, clicked: 2 },
          emailStats: { total: 4, delivered: 4, sent24h: 4, opened: 3 },
          vendors: [
            {
              vendorId: 'v-1',
              vendorName: 'Apex Supplies Ltd.',
              phone: '9876543210',
              contactPerson: 'Contact One',
              bidStatus: 'Submitted',
              overallStatus: 'Responded',
              call: { status: 'connected', duration: '2m', lastAttempt: pastTime },
              whatsapp: { status: 'read', lastAttempt: pastTime },
              sms: { status: 'delivered', lastAttempt: pastTime },
              email: { status: 'delivered', lastAttempt: pastTime, is24hReminderSent: false },
              lastInteraction: pastTime,
              attemptsCount: 1,
            },
            {
              vendorId: 'v-2',
              vendorName: 'Global Valves Ltd.',
              phone: '9876543211',
              contactPerson: 'Contact Two',
              bidStatus: 'Submitted',
              overallStatus: 'Responded',
              call: { status: 'connected', duration: '1m', lastAttempt: pastTime },
              whatsapp: { status: 'delivered', lastAttempt: pastTime },
              sms: { status: 'sent', lastAttempt: pastTime },
              emailSent: true,
              lastInteraction: pastTime,
              attemptsCount: 1,
            },
            {
              vendorId: 'v-4',
              vendorName: 'Vendor Four',
              phone: '9876543213',
              contactPerson: 'Contact Four',
              bidStatus: 'Pending',
              overallStatus: 'Follow-up Active',
              call: { status: 'connected', duration: '0m', lastAttempt: pastTime },
              whatsapp: { status: 'delivered', lastAttempt: pastTime },
              sms: { status: 'pending', lastAttempt: pastTime },
              lastInteraction: pastTime,
              attemptsCount: 1,
            },
          ],
        },
      };

      (useApp as jest.Mock).mockReturnValue({
        rfqs: [rfqWithFollowUp],
        selectedRFQForMatrix: rfqWithFollowUp,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
        openRFQDeepDive: mockOpenRFQDeepDive,
        deepDiveModalOpen: false,
        setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
        selectedRFQForDeepDive: null,
      });

      render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

      expect(screen.getByText('AI FOLLOW-UP STATUS:')).toBeInTheDocument();
      expect(screen.getByText(/WA 4\/4/)).toBeInTheDocument();
      expect(screen.getByText(/SMS 4\/4/)).toBeInTheDocument();
      expect(screen.getByText(/Email 4\/4/)).toBeInTheDocument();
      expect(screen.getByText(/Vendor Follow-Up Details \(3\/4 Responded\)/)).toBeInTheDocument();
      expect(screen.getByText(/L2/)).toBeInTheDocument();
      expect(screen.getByText(/L3/)).toBeInTheDocument();

      const deepDiveBtn = screen.getByText(/Vendor Follow-Up Details \(3\/4 Responded\)/);
      fireEvent.click(deepDiveBtn);
      expect(mockOpenRFQDeepDive).toHaveBeenCalledWith(rfqWithFollowUp);
    });

    it('renders zero-default follow-up telemetry without followUpData and falls back to totalPrice when unitPrice is 0', () => {
      const bareRfq = {
        ...mockRFQs[0],
        id: 'rfq-bare-fup',
        rfqNumber: 'RFQ-BARE-001',
        followUpData: undefined,
        extractedEntities: [{ id: 'li-bare', itemName: 'Steel Flange', quantity: 5, unit: 'Nos' }],
        quotes: [
          {
            id: 'q-bare-1',
            vendorId: 'v-bare-1',
            vendorName: 'Bare Vendor One',
            vendorCategory: 'Client List',
            unitPrice: 0,
            totalPrice: 2500,
            leadTimeDays: 5,
            complianceStatus: 'Compliant',
            aiMatchScore: 88,
            isPreferred: false,
            lineItemQuotes: [],
          },
        ],
      };

      (useApp as jest.Mock).mockReturnValue({
        rfqs: [bareRfq],
        selectedRFQForMatrix: bareRfq,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        openRFQDeepDive: jest.fn(),
        showToast: mockShowToast,
      });

      render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
      expect(screen.getAllByText('Bare Vendor One').length).toBeGreaterThan(0);
      expect(screen.queryByText('AI FOLLOW-UP STATUS:')).not.toBeInTheDocument();
    });

    it('hides quotations on buyer view for In Evaluation RFQs before closing or 48h/deadline expiration', () => {
      const sealedInEvalRfq = {
        ...mockRFQs[0],
        id: 'rfq-sealed-uneval',
        rfqNumber: 'RFQ-SEALED-48H',
        status: 'In Evaluation' as const,
        quotesHidden: false,
        createdAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
        closingDeadline: new Date(Date.now() + 72 * 3600 * 1000).toISOString(),
      };

      (useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        rfqs: [sealedInEvalRfq],
        selectedRFQForMatrix: sealedInEvalRfq,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        openRFQDeepDive: jest.fn(),
        showToast: mockShowToast,
      });

      render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
      expect(screen.getByText(/Quotes Sealed — 48-Hour Bidding Period Active/i)).toBeInTheDocument();
      expect(screen.queryByText('Apex Supplies Ltd.')).not.toBeInTheDocument();
    });

    it('fetches standalone RFQ when rfqParam is present and not found in rfqs array', async () => {
      mockRfqParam = 'RFQ-STANDALONE-999';
      const mockStandaloneRfq: any = {
        id: 'rfq-standalone-id',
        rfqNumber: 'RFQ-STANDALONE-999',
        title: 'Authoritative Standalone Pump RFQ',
        category: 'Mechanical',
        targetDeliveryDate: '2026-05-15',
        budget: 500000,
        quotesCount: 1,
        status: 'In Evaluation',
        quotes: [
          {
            vendorId: 'v-standalone',
            vendorName: 'Direct Supplier Co',
            vendorCategory: 'Direct Pool',
            unitPrice: 50000,
            totalPrice: 50000,
            leadTimeDays: 7,
            complianceStatus: 'Compliant',
            warrantyYears: 2,
            paymentTerms: 'Immediate',
            remarks: 'Direct quote',
            attachments: [],
          },
        ],
      };
      mockFetchRFQById.mockResolvedValueOnce({ success: true, rfq: mockStandaloneRfq });

      (useApp as jest.Mock).mockReturnValue({
        currentRole: 'category_manager',
        rfqs: [],
        selectedRFQForMatrix: null,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        openRFQDeepDive: jest.fn(),
        showToast: mockShowToast,
        ensureRFQs: jest.fn().mockResolvedValue(undefined),
      });

      render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

      await waitFor(() => {
        expect(mockFetchRFQById).toHaveBeenCalledWith('RFQ-STANDALONE-999');
        expect(screen.getByText('Authoritative Standalone Pump RFQ')).toBeInTheDocument();
      });
      mockRfqParam = null;
    });

    it('renders safely when RFQ has null title, missing vendorName, and timestamp number targetDeliveryDate', () => {
      const edgeCaseRfq: any = {
        id: 'rfq-null-fields',
        rfqNumber: 'RFQ-EDGE-001',
        title: null,
        category: 'Spares',
        targetDeliveryDate: 1774396800000,
        budget: null,
        quotesCount: null,
        status: 'In Evaluation',
        quotes: [
          {
            vendorId: 'v-null-name',
            vendorName: null,
            vendorCategory: 'General',
            unitPrice: 1000,
            totalPrice: 2000,
            leadTimeDays: 5,
            complianceStatus: 'Compliant',
            warrantyYears: 1,
            paymentTerms: 'Net 30',
            remarks: 'Remarks',
            attachments: [],
          },
        ],
        extractedEntities: [
          {
            id: 'ent-1',
            itemName: null,
            technicalSpecs: null,
            quantity: 2,
            unit: null,
          },
        ],
      };

      (useApp as jest.Mock).mockReturnValue({
        currentRole: 'category_manager',
        rfqs: [edgeCaseRfq],
        selectedRFQForMatrix: edgeCaseRfq,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        openRFQDeepDive: jest.fn(),
        showToast: mockShowToast,
      });

      render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);
      expect(screen.getAllByText('Untitled RFQ').length).toBeGreaterThan(0);
      expect(screen.getAllByText('Vendor').length).toBeGreaterThan(0);
    });

    it('validates formatIndianDate, formatIndianDateTime, and parseRfqTimestamp with multiple types', () => {
      expect(formatIndianDate(undefined)).toBe('');
      expect(formatIndianDate(null)).toBe('');
      expect(formatIndianDate('')).toBe('');
      expect(formatIndianDate('   ')).toBe('');
      expect(formatIndianDate('2026-11-20')).toBe('20 Nov 2026');
      expect(formatIndianDate(1763683200000)).toMatch(/2025|2026/);
      expect(formatIndianDate(new Date('2026-11-20T00:00:00Z'))).toBe('20 Nov 2026');
      expect(formatIndianDate('invalid-date')).toBe('invalid-date');

      expect(formatIndianDateTime(undefined)).toBe('');
      expect(formatIndianDateTime(null)).toBe('');
      expect(formatIndianDateTime('')).toBe('');
      expect(formatIndianDateTime('20 Nov 2026, 10:00 am IST')).toBe('20 Nov 2026, 10:00 am IST');
      expect(formatIndianDateTime('2026-11-20 04:30:00 UTC')).toMatch(/IST/);
      expect(formatIndianDateTime(1763683200000)).toMatch(/IST/);
      expect(formatIndianDateTime(new Date('2026-11-20T04:30:00Z'))).toMatch(/IST/);

      expect(parseRfqTimestamp(null)).toBeNull();
      expect(parseRfqTimestamp(undefined)).toBeNull();
      expect(parseRfqTimestamp('')).toBeNull();
      expect(parseRfqTimestamp(123456789)).toBe(123456789);
      expect(parseRfqTimestamp(NaN)).toBeNull();
      expect(parseRfqTimestamp(new Date('2026-11-20T00:00:00Z'))).toBe(Date.parse('2026-11-20T00:00:00Z'));
      expect(parseRfqTimestamp(new Date('invalid'))).toBeNull();
      expect(parseRfqTimestamp('2026-11-20 12:00:00')).not.toBeNull();
      expect(parseRfqTimestamp('2026-11-20 12:00:00 UTC')).not.toBeNull();
      expect(parseRfqTimestamp('not-a-date')).toBeNull();
    });

    it('removes Direct Site Delivery text, displays Quantity field, and aligns with Excel format', () => {
      const excelAlignedRfq = {
        ...mockRFQs[0],
        id: 'rfq-excel-layout',
        rfqNumber: 'RFQ-EXCEL-001',
        extractedEntities: [
          { id: 'item-1', itemName: 'Laptop Core i7', quantity: 10, unit: 'Nos', technicalSpecs: '16GB RAM, 512GB SSD' },
        ],
        quotes: [
          {
            vendorId: 'v-101',
            vendorName: 'Veera Solutions',
            vendorCategory: 'Client List',
            unitPrice: 50000,
            totalPrice: 500000,
            leadTimeDays: 15,
            warrantyYears: 2,
            paymentTerms: '45 days',
            remarks: 'OEM warranty',
            attachments: [],
            lineItemQuotes: [
              { lineItemId: 'item-1', itemName: 'Laptop Core i7', quantity: 10, unitPrice: 50000, totalPrice: 500000 },
            ],
          },
        ],
      };

      (useApp as jest.Mock).mockReturnValue({
        rfqs: [excelAlignedRfq],
        selectedRFQForMatrix: excelAlignedRfq,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
      });

      render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

      // 1. "Direct site delivery" must be removed
      expect(screen.queryByText(/direct site delivery/i)).not.toBeInTheDocument();

      // 2. Quantity field is displayed in header and evaluation matrix
      expect(screen.getAllByText(/Quantity/i).length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('10 Nos').length).toBeGreaterThanOrEqual(1);

      // 3. Line items and summary rows matching Excel sheet
      expect(screen.getByText(UI_STRINGS.screens.quoteMatrix.colSno)).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.screens.quoteMatrix.colQty)).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.screens.quoteMatrix.colUom)).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.screens.quoteMatrix.rowBasicAmount)).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.screens.quoteMatrix.rowGstAmount)).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.screens.quoteMatrix.rowTotalAmount)).toBeInTheDocument();
    });

    it('supports SharedBidComparisonMatrix portal-specific backHref, onSelectVendor callback, and multi-item dynamic expansion', () => {
      const multiItemRfq = {
        ...mockRFQs[0],
        id: 'rfq-multi-1',
        rfqNumber: 'RFQ-MULTI-001',
        sourcingMode: 'mode_0',
        extractedEntities: [
          { id: 'm-1', itemName: 'Servo Motor', quantity: 2, unit: 'Nos', targetDate: '', technicalSpecs: '400W', confidence: 1, category: 'Automation', majorCategory: 'Automation', minorCategory: 'Motors' },
          { id: 'm-2', itemName: 'Servo Drive', quantity: 2, unit: 'Nos', targetDate: '', technicalSpecs: '230V', confidence: 1, category: 'Automation', majorCategory: 'Automation', minorCategory: 'Drives' },
          { id: 'm-3', itemName: 'Encoder Cable', quantity: 4, unit: 'Meters', targetDate: '', technicalSpecs: '5m Shielded', confidence: 1, category: 'Automation', majorCategory: 'Automation', minorCategory: 'Cables' },
        ],
        quotes: [
          {
            ...mockRFQs[0].quotes[0],
            vendorCategory: 'Procucev - AI Rec' as const,
            complianceStatus: 'Fully Compliant' as const,
            vendorId: 'v-m1',
            vendorName: 'Automation Prime',
            unitPrice: 1000,
            totalPrice: 2000,
            gstPercent: undefined,
            lineItemQuotes: [
              { lineItemId: 'm-1', itemName: 'Servo Motor', quantity: 2, unitPrice: 1000, totalPrice: 2000 },
            ],
          },
        ],
      } as unknown as RFQItem;

      const onSelectVendor = jest.fn();
      (useApp as jest.Mock).mockReturnValue({
        currentRole: 'category_manager',
        rfqs: [multiItemRfq],
        selectedRFQForMatrix: multiItemRfq,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
      });

      const { unmount } = render(
        <SharedBidComparisonMatrix
          portal="category_manager"
          backHref="/category-manager/all-rfqs"
          onSelectVendor={onSelectVendor}
        />
      );

      const table = within(screen.getByTestId('bid-comparison-matrix-card')).getByRole('table');
      // 2 header rows + 3 line items + 10 bottom rows = 15 rows
      expect(within(table).getAllByRole('row')).toHaveLength(15);

      fireEvent.click(screen.getByRole('button', { name: 'Select Automation' }));
      if (screen.queryByRole('button', { name: /Proceed with Partial Award/i })) {
        fireEvent.click(screen.getByRole('button', { name: /Proceed with Partial Award/i }));
      }
      expect(onSelectVendor).toHaveBeenCalledWith(multiItemRfq.quotes[0], multiItemRfq);

      fireEvent.click(screen.getByRole('button', { name: /Back to Command Center/i }));
      expect(mockPush).toHaveBeenCalledWith('/category-manager/all-rfqs');
      unmount();

      // Buyer portal fallback backHref -> /buyer/rfq-summary when onBackToDashboard omitted
      mockPush.mockClear();
      render(
        <SharedBidComparisonMatrix
          portal="buyer"
          rfq={{ ...multiItemRfq, sourcingMode: 'mode_1' }}
        />
      );
      fireEvent.click(screen.getByRole('button', { name: /Back to Command Center/i }));
      expect(mockPush).toHaveBeenCalledWith('/buyer/rfq-summary');
    });

    it('handles router fallback, nullish totals, loading state, and standalone RFQ switching branches', () => {
      // 1. Loading spinner when no RFQ is ready yet
      (useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        rfqs: undefined,
        selectedRFQForMatrix: null,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
        isLoadingRFQs: true,
      });
      const { unmount: unmountLoading } = render(<SharedBidComparisonMatrix />);
      expect(screen.getByText(UI_STRINGS.screens.quoteMatrix.loadingTitle)).toBeInTheDocument();
      unmountLoading();

      // 2. Router unavailable (throws) + nullish totals + missing followUp channel counts + backLabel prop
      (useRouter as jest.Mock).mockImplementationOnce(() => {
        throw new Error('router unavailable');
      });
      const sparseFollowUpRfq = {
        id: 'rfq-sparse',
        rfqNumber: 'RFQ-SPARSE-01',
        title: undefined,
        category: '',
        status: 'In Evaluation' as const,
        budget: 0,
        quotesCount: undefined,
        followUpData: {
          rfqNumber: 'RFQ-SPARSE-01',
          autoChasingEnabled: false,
          totalInvited: 0,
          respondedCount: 0,
          callStats: { total: 0, connected: 0, avgDuration: '0s' },
          whatsappStats: { total: 0, delivered: 0, read: 0, replied: 0 },
          smsStats: { total: 0, delivered: 0, clicked: 0 },
          vendors: [],
        },
        extractedEntities: [
          { id: 's-1', itemName: 'Item One', quantity: undefined, unit: undefined },
        ],
        quotes: [
          {
            vendorId: '',
            vendorName: '',
            vendorCategory: 'Client List' as const,
            unitPrice: undefined as any,
            totalPrice: undefined as any,
            leadTimeDays: 5,
            aiMatchScore: 0,
            warrantyYears: undefined as any,
            complianceStatus: 'Pending Review' as const,
            paymentTerms: '',
            remarks: '',
            lineItemQuotes: [],
          },
        ],
      } as unknown as RFQItem;

      (useApp as jest.Mock).mockReturnValue({
        currentRole: 'category_manager',
        rfqs: [sparseFollowUpRfq],
        selectedRFQForMatrix: sparseFollowUpRfq,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        openRFQDeepDive: mockOpenRFQDeepDive,
        showToast: mockShowToast,
      });

      render(
        <SharedBidComparisonMatrix
          backLabel="Back to All RFQs"
          backHref="/category-manager/all-rfqs"
        />
      );
      expect(screen.getByRole('button', { name: /Back to All RFQs/i })).toBeInTheDocument();
      expect(screen.getAllByText(UI_STRINGS.dataLoad.emptyCell).length).toBeGreaterThan(0);
      // Clicking back button with null router uses window.location fallback cleanly without throwing
      fireEvent.click(screen.getByRole('button', { name: /Back to All RFQs/i }));
    });

    it("displays 'Not Specified' when quotation has no warranty period provided instead of defaulting to 2 Years", () => {
      const rfqWithUnspecifiedWarranty: any = {
        id: 'rfq-unspec-war',
        rfqNumber: 'RFQ-UNSPEC-WAR',
        title: 'Security System Procurement',
        status: 'Closed',
        sourcingMode: 'mode_1',
        category: 'Security',
        createdAt: '2026-03-01T10:00:00.000Z',
        quotes: [
          {
            vendorId: 'v-unspec',
            vendorName: 'Jmv Fire Security System',
            unitPrice: 22500,
            totalPrice: 22500,
            leadTimeDays: 7,
            warrantyYears: null as any,
            complianceStatus: 'Pending Review',
            paymentTerms: 'GST-18 EXTRA',
            remarks: 'SHIPPING CHARGES 250',
          },
          {
            vendorId: 'v-zero',
            vendorName: 'Zero War Co',
            unitPrice: 23000,
            totalPrice: 23000,
            leadTimeDays: 5,
            warrantyYears: 0,
            complianceStatus: 'Compliant',
          },
        ],
      } as any;

      (useApp as jest.Mock).mockReturnValue({
        rfqs: [rfqWithUnspecifiedWarranty],
        selectedRFQForMatrix: rfqWithUnspecifiedWarranty,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
      });

      render(<QuoteMatrix onBackToDashboard={mockOnBackToDashboard} />);

      expect(screen.getByText('Not Specified')).toBeInTheDocument();
      expect(screen.getByText('None')).toBeInTheDocument();
    });

    it('fetches a missing standalone RFQ at most once when fetchRFQById fails or rejects', async () => {
      mockFetchRFQById.mockClear();
      mockFetchRFQById.mockResolvedValueOnce({ success: false, error: 'Not found' });
      mockRfqParam = 'RFQ-DOES-NOT-EXIST';

      (useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        rfqs: [],
        selectedRFQForMatrix: null,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
      });

      const { rerender, unmount } = render(<SharedBidComparisonMatrix portal="buyer" />);

      await waitFor(() => {
        expect(screen.getByText(UI_STRINGS.screens.quoteMatrix.noRfqsTitle)).toBeInTheDocument();
      });
      expect(mockFetchRFQById).toHaveBeenCalledTimes(1);

      // Re-rendering with unchanged rfqParam while rfqs remains empty must not loop
      rerender(<SharedBidComparisonMatrix portal="buyer" />);
      expect(mockFetchRFQById).toHaveBeenCalledTimes(1);
      unmount();

      // Rejection case must also settle cleanly without infinite retries
      mockFetchRFQById.mockClear();
      mockFetchRFQById.mockRejectedValueOnce(new Error('Network unavailable'));
      mockRfqParam = 'RFQ-NETWORK-FAIL';

      render(<SharedBidComparisonMatrix portal="buyer" />);
      await waitFor(() => {
        expect(screen.getByText(UI_STRINGS.screens.quoteMatrix.noRfqsTitle)).toBeInTheDocument();
      });
      expect(mockFetchRFQById).toHaveBeenCalledTimes(1);
      mockRfqParam = null;
    });

    it('renders identical Rate (₹), GST %, Amount (₹) columns across Category Manager and Buyer portals with up to 2 decimal places', () => {
      const gstFormatsRfq = {
        ...mockRFQs[0],
        id: 'rfq-gst-formats',
        rfqNumber: 'RFQ-GST-001',
        sourcingMode: 'mode_1',
        extractedEntities: [
          { id: 'gst-1', itemName: 'Transformer Core', quantity: 2, unit: 'Nos', targetDate: '', technicalSpecs: 'CRGO', confidence: 1, category: 'Electrical', majorCategory: 'Electrical', minorCategory: 'Transformers' },
          { id: 'gst-2', itemName: 'Copper Winding', quantity: 1, unit: 'Set', targetDate: '', technicalSpecs: 'Class H', confidence: 1, category: 'Electrical', majorCategory: 'Electrical', minorCategory: 'Windings' },
          { id: 'gst-3', itemName: 'Insulating Oil', quantity: 5, unit: 'Ltr', targetDate: '', technicalSpecs: 'Virgin', confidence: 1, category: 'Electrical', majorCategory: 'Electrical', minorCategory: 'Consumables' },
        ],
        quotes: [
          {
            ...mockRFQs[0].quotes[0],
            vendorId: 'v-gst-a',
            vendorName: 'Alpha Transformers',
            vendorCategory: 'Procucev - AI Rec' as const,
            complianceStatus: 'Fully Compliant' as const,
            unitPrice: 1000,
            totalPrice: 20000,
            gstPercent: undefined,
            taxes: 3800,
            lineItemQuotes: [
              { lineItemId: 'gst-1', itemName: 'Transformer Core', quantity: 2, unitPrice: 5000, totalPrice: 10000, taxRate: 18 },
              { lineItemId: 'gst-2', itemName: 'Copper Winding', quantity: 1, unitPrice: 9000, totalPrice: 9000, taxAmount: 2000 },
              { lineItemId: 'gst-3', itemName: 'Insulating Oil', quantity: 5, unitPrice: 200, totalPrice: 1000 },
            ],
          },
          {
            ...mockRFQs[0].quotes[1],
            vendorId: 'v-gst-b',
            vendorName: 'Beta Controls',
            vendorCategory: 'Client List' as const,
            complianceStatus: 'Fully Compliant' as const,
            unitPrice: 1000,
            totalPrice: 22000,
            gstPercent: undefined,
            taxRate: 12.5,
            taxes: 2750,
            lineItemQuotes: [
              { lineItemId: 'gst-1', itemName: 'Transformer Core', quantity: 2, unitPrice: 6000, totalPrice: 12000 },
              { lineItemId: 'gst-2', itemName: 'Copper Winding', quantity: 1, unitPrice: 10000, totalPrice: 10000 },
            ],
          },
        ],
      } as unknown as RFQItem;

      (useApp as jest.Mock).mockReturnValue({
        currentRole: 'category_manager',
        rfqs: [gstFormatsRfq],
        selectedRFQForMatrix: gstFormatsRfq,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
      });

      const portals: Array<'category_manager' | 'buyer'> = ['category_manager', 'buyer'];
      for (const portal of portals) {
        const { unmount } = render(
          <SharedBidComparisonMatrix portal={portal} rfq={gstFormatsRfq} />
        );

        const table = within(screen.getByTestId('bid-comparison-matrix-card')).getByRole('table');
        const rows = within(table).getAllByRole('row');
        const subHeaderLabels = within(rows[1]).getAllByRole('columnheader').map((el) => el.textContent?.trim());
        const qm = UI_STRINGS.screens.quoteMatrix;
        const expectedInitUnit = formatString(qm.colInitialUnitPrice, { tag: 'INR, ₹' });
        const expectedFinUnit = formatString(qm.colFinalUnitPrice, { tag: 'INR, ₹' });
        const expectedInitTotal = formatString(qm.colInitialTotalAmount, { tag: 'INR, ₹' });
        const expectedFinTotal = formatString(qm.colFinalTotalAmount, { tag: 'INR, ₹' });
        expect(subHeaderLabels).toEqual([
          expectedInitUnit,
          expectedFinUnit,
          qm.colDiscountPercent,
          qm.colGstPercent,
          expectedInitTotal,
          expectedFinTotal,
          expectedInitUnit,
          expectedFinUnit,
          qm.colDiscountPercent,
          qm.colGstPercent,
          expectedInitTotal,
          expectedFinTotal,
        ]);

        // Row 1 (item 1): Alpha Discount/GST at indices 6 & 7; Beta Discount/GST at indices 12 & 13 (single-submission bids show NA)
        const item1Cells = within(rows[2]).getAllByRole('cell');
        expect(item1Cells[5].textContent?.trim()).toBe('NA');
        expect(item1Cells[6].textContent?.trim()).toBe('NA');
        expect(item1Cells[7].textContent?.trim()).toBe('18%');
        expect(item1Cells[7].textContent).not.toContain('₹');
        expect(item1Cells[9].textContent?.trim()).toBe('NA');
        expect(item1Cells[12].textContent?.trim()).toBe('NA');
        expect(item1Cells[13].textContent?.trim()).toBe('12.5%');
        expect(item1Cells[13].textContent).not.toContain('₹');

        // Row 2 (item 2): Alpha derived 2000/9000 = 22.22%, Beta 12.5%
        const item2Cells = within(rows[3]).getAllByRole('cell');
        expect(item2Cells[7].textContent?.trim()).toBe('22.22%');
        expect(item2Cells[7].textContent).not.toContain('₹');
        expect(item2Cells[13].textContent?.trim()).toBe('12.5%');

        // Row 3 (item 3): quoted Alpha with omitted GST -> 'NM' (Not Mentioned); unquoted Beta item -> 'NA'
        const item3Cells = within(rows[4]).getAllByRole('cell');
        expect(item3Cells[7].textContent?.trim()).toBe('NM');
        expect(item3Cells[13].textContent?.trim()).toBe('NA');

        // All 9 bottom summary/commercial rows span all 6 sub-columns per vendor
        rows.slice(5).forEach((summaryRow) => {
          const cells = within(summaryRow).getAllByRole('cell');
          expect(cells[4]).toHaveAttribute('colSpan', '6');
          expect(cells[5]).toHaveAttribute('colSpan', '6');
        });

        unmount();
      }
    });

    it('renders 2-line clamped specs, multi-line ellipsis, dark-slate hover tooltip, Discount %, and L1 green CTA parity across portals', () => {
      const richRfq = {
        ...mockRFQs[0],
        id: 'rfq-tooltip-1',
        rfqNumber: 'RFQ-TOOLTIP-001',
        title: 'Hydraulic Actuators & Valves',
        sourcingMode: 'mode_1',
        extractedEntities: [
          {
            id: 't-1',
            itemName: 'Actuator Assembly',
            quantity: 2,
            unit: 'Nos',
            technicalSpecs: '316L Stainless Steel Body\nIP68 Waterproof Rating\n24V DC Control',
          },
          {
            id: 't-2',
            itemName: 'Seal Kit',
            quantity: 4,
            unit: 'Set',
            technicalSpecs: 'Viton High-Temp Seals',
          },
        ],
        quotes: [
          {
            ...mockRFQs[0].quotes[0],
            vendorId: 'v-l1',
            vendorName: 'Cyz Engineering',
            unitPrice: 1000,
            totalPrice: 2478,
            subtotal: 2400,
            discountAmount: 120,
            taxes: 398,
            warrantyYears: 2,
            lineItemQuotes: [
              {
                lineItemId: 't-1',
                itemName: 'Actuator Assembly',
                quantity: 2,
                unitPrice: 1000,
                discountPercent: 5,
                discountAmount: 100,
                taxableAmount: 1900,
                gstPercent: 18,
                taxAmount: 342,
                totalPrice: 2242,
                warrantyYears: 1,
                leadTimeDays: 10,
              },
              {
                lineItemId: 't-2',
                itemName: 'Seal Kit',
                quantity: 4,
                unitPrice: 100,
                discountPercent: 5,
                discountAmount: 20,
                taxableAmount: 380,
                gstPercent: 18,
                taxAmount: 68.4,
                totalPrice: 448.4,
                warrantyYears: 3,
                leadTimeDays: 12,
              },
            ],
          },
          {
            ...mockRFQs[0].quotes[1],
            vendorId: 'v-l2',
            vendorName: 'Beta Motors',
            unitPrice: 2000,
            totalPrice: 4000,
            lineItemQuotes: [
              {
                lineItemId: 't-1',
                itemName: 'Actuator Assembly',
                quantity: 2,
                unitPrice: 2000,
                discountPercent: 0.05,
                gstPercent: 18,
                totalPrice: 3998,
              },
            ],
          },
        ],
      } as unknown as RFQItem;

      (useApp as jest.Mock).mockReturnValue({
        currentRole: 'category_manager',
        rfqs: [richRfq],
        selectedRFQForMatrix: richRfq,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
      });

      const portals: Array<'category_manager' | 'buyer'> = ['category_manager', 'buyer'];
      for (const portal of portals) {
        const { unmount } = render(<SharedBidComparisonMatrix portal={portal} rfq={richRfq} />);

        // Multi-line spec clamps to first line + '...'
        expect(screen.getByText('Spec: 316L Stainless Steel Body...')).toBeInTheDocument();
        expect(screen.getByText('Spec: Viton High-Temp Seals')).toBeInTheDocument();
        expect(screen.getByText('RFQ #RFQ-TOOLTIP-001 • Hydraulic Actuators & Valves')).toBeInTheDocument();

        // Discount % cells render with max 2 decimal places
        expect(screen.getAllByText('5%')).toHaveLength(2);
        expect(screen.getByText('0.05%')).toBeInTheDocument();

        // Warranty and Lead Time ranges aggregated across differing line items in compact mode
        expect(screen.getByText('Item-wise: 1–3 Year(s)')).toBeInTheDocument();
        expect(screen.getByText('Item-wise: 10–12 Days')).toBeInTheDocument();

        // L1 green primary button vs L2 white bordered button
        const selectL1 = screen.getByRole('button', { name: 'Select Cyz' });
        const selectL2 = screen.getByRole('button', { name: 'Select Beta' });
        expect(selectL1).toHaveClass('btn-emerald', 'w-full');
        expect(selectL2).toHaveClass('bg-white', 'w-full');

        // Dark-slate hover tooltip opens on mouseEnter/mouseMove and closes on mouseLeave
        const itemCell = screen.getByText('Actuator Assembly').closest('td') as HTMLElement;
        fireEvent.mouseEnter(itemCell, { clientX: 120, clientY: 200 });
        fireEvent.mouseMove(itemCell, { clientX: 140, clientY: 220 });
        const tooltip = screen.getByTestId('spec-hover-tooltip');
        expect(tooltip).toHaveClass('bg-slate-900');
        expect(within(tooltip).getByText(UI_STRINGS.screens.quoteMatrix.fullSpecificationLabel)).toBeInTheDocument();
        expect(within(tooltip).getByText(/IP68 Waterproof Rating/)).toBeInTheDocument();
        expect(within(tooltip).getByText(/24V DC Control/)).toBeInTheDocument();
        fireEvent.mouseLeave(itemCell);
        expect(screen.queryByTestId('spec-hover-tooltip')).not.toBeInTheDocument();

        // Keyboard focus/blur also opens and closes tooltip
        fireEvent.focus(itemCell);
        expect(screen.getByTestId('spec-hover-tooltip')).toBeInTheDocument();
        fireEvent.blur(itemCell);
        expect(screen.queryByTestId('spec-hover-tooltip')).not.toBeInTheDocument();

        // Toggle Show Item-wise Warranty & Lead Time ON -> 8 sub-columns & unmounted bottom Warranty/Lead Time rows
        const matrixToggle = screen.getByRole('switch', { name: UI_STRINGS.screens.quoteMatrix.showItemWiseToggle });
        expect(matrixToggle).toHaveAttribute('aria-checked', 'false');
        fireEvent.click(matrixToggle);
        expect(matrixToggle).toHaveAttribute('aria-checked', 'true');

        const matrixTable = within(screen.getByTestId('bid-comparison-matrix-card')).getByRole('table');
        const expandedRows = within(matrixTable).getAllByRole('row');
        const vendorTopHeaders = within(expandedRows[0]).getAllByRole('columnheader');
        expect(vendorTopHeaders[4]).toHaveAttribute('colSpan', '8');
        expect(vendorTopHeaders[5]).toHaveAttribute('colSpan', '8');

        const qmExpanded = UI_STRINGS.screens.quoteMatrix;
        const initUnitHdr = formatString(qmExpanded.colInitialUnitPrice, { tag: 'INR, ₹' });
        const finUnitHdr = formatString(qmExpanded.colFinalUnitPrice, { tag: 'INR, ₹' });
        const initTotalHdr = formatString(qmExpanded.colInitialTotalAmount, { tag: 'INR, ₹' });
        const finTotalHdr = formatString(qmExpanded.colFinalTotalAmount, { tag: 'INR, ₹' });
        expect(within(expandedRows[1]).getAllByRole('columnheader').map((el) => el.textContent?.trim())).toEqual([
          initUnitHdr,
          finUnitHdr,
          qmExpanded.colDiscShort,
          qmExpanded.colGstPercent,
          qmExpanded.rowWarranty,
          qmExpanded.colLeadTime,
          initTotalHdr,
          finTotalHdr,
          initUnitHdr,
          finUnitHdr,
          qmExpanded.colDiscShort,
          qmExpanded.colGstPercent,
          qmExpanded.rowWarranty,
          qmExpanded.colLeadTime,
          initTotalHdr,
          finTotalHdr,
        ]);

        // Per-item Warranty & Lead Time cells visible for item rows, bottom summary rows removed
        expect(screen.getByText('1 Year(s)')).toBeInTheDocument();
        expect(screen.getByText('3 Year(s)')).toBeInTheDocument();
        expect(screen.getByText('10 Days')).toBeInTheDocument();
        expect(screen.getByText('12 Days')).toBeInTheDocument();
        expect(
          expandedRows.slice(4).map((row) => row.querySelectorAll('td')[1]?.textContent?.trim())
        ).toEqual([
          UI_STRINGS.screens.quoteMatrix.rowBasicAmount,
          UI_STRINGS.screens.quoteMatrix.rowDiscountAmount,
          UI_STRINGS.screens.quoteMatrix.rowGstAmount,
          UI_STRINGS.screens.quoteMatrix.rowTotalAmount,
          UI_STRINGS.screens.quoteMatrix.rowPaymentTerms,
          UI_STRINGS.screens.quoteMatrix.rowSubmitted,
          UI_STRINGS.screens.quoteMatrix.rowRemarks,
          UI_STRINGS.screens.quoteMatrix.rowSelectionAction,
        ]);

        unmount();
      }
    });

    it('renders 5-currency symbols dynamically, shows NA on first bid vs resubmission, and keeps Portal Excel item-wise when UI toggle is OFF', () => {
      const usdRfq = {
        ...mockRFQs[0],
        id: 'rfq-usd-matrix',
        rfqNumber: 'RFQ-USD-555',
        title: 'Hydraulic Assemblies USD',
        currency: 'USD' as const,
        budget: 50000,
        extractedEntities: [
          {
            id: 'usd-1',
            itemName: 'Precision Manifold',
            quantity: 2,
            unit: 'Nos',
            targetDate: '2027-01-15',
            technicalSpecs: 'Stainless Steel',
            confidence: 1,
            category: 'Mechanical',
            majorCategory: 'Mechanical',
            minorCategory: 'Valves',
          },
        ],
        quotes: [
          {
            ...mockRFQs[0].quotes[0],
            vendorId: 'v-single',
            vendorName: 'SingleBid Supply',
            submissionCount: 1,
            hasResubmitted: false,
            unitPrice: 1000,
            totalPrice: 2000,
            gstPercent: undefined,
            lineItemQuotes: [
              {
                lineItemId: 'usd-1',
                itemName: 'Precision Manifold',
                quantity: 2,
                unitPrice: 1000,
                totalPrice: 2000,
                initialUnitPrice: 1000,
                initialQuotedPrice: 2000,
                finalUnitPrice: null,
                finalNegotiatedPrice: null,
              },
            ],
          },
          {
            ...mockRFQs[0].quotes[1],
            vendorId: 'v-resub',
            vendorName: 'Resubmit Supply',
            submissionCount: 2,
            hasResubmitted: true,
            unitPrice: 800,
            totalPrice: 1600,
            gstPercent: undefined,
            lineItemQuotes: [
              {
                lineItemId: 'usd-1',
                itemName: 'Precision Manifold',
                quantity: 2,
                unitPrice: 800,
                totalPrice: 1600,
                initialUnitPrice: 950,
                initialQuotedPrice: 1900,
                finalUnitPrice: 800,
                finalNegotiatedPrice: 1600,
              },
            ],
          },
        ],
      } as unknown as RFQItem;

      (useApp as jest.Mock).mockReturnValue({
        currentRole: 'admin',
        rfqs: [usdRfq],
        selectedRFQForMatrix: usdRfq,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
      });

      render(<SharedBidComparisonMatrix portal="category_manager" rfq={usdRfq} />);
      expect(screen.getAllByText('Initial Unit Price (USD, $)')).toHaveLength(2);
      expect(screen.getAllByText('Final Unit Price (USD, $)')).toHaveLength(2);
      expect(screen.getAllByText('Initial Total Amount (USD, $)')).toHaveLength(2);
      expect(screen.getAllByText('Final Total Amount (USD, $)')).toHaveLength(2);
      // Budget & totals formatted in USD
      expect(screen.getByText('$50,000')).toBeInTheDocument();
      // First-submission vendor shows NA in Final Unit Price, Final Total Amount, and omitted Discount (4 NA cells) + NM for omitted GST on quoted rows (2 NM badges)
      expect(screen.getAllByText('NA')).toHaveLength(4);
      expect(screen.getAllByTestId('gst-not-mentioned-badge')).toHaveLength(2);
      // Resubmitted vendor displays both initial and final values
      expect(screen.getByText('950')).toBeInTheDocument();
      expect(screen.getByText('800')).toBeInTheDocument();
      expect(screen.getByText('1,900')).toBeInTheDocument();
      expect(screen.getByText('1,600')).toBeInTheDocument();
    });

    it('renders Others custom currency header tags (<Currency Name>, <CODE>) without symbol', () => {
      const customRfq = {
        ...mockRFQs[0],
        id: 'rfq-jpy-matrix',
        rfqNumber: 'RFQ-JPY-01',
        currency: 'JPY',
        currencyName: 'Japanese Yen',
        budget: 100000,
        extractedEntities: [
          { id: 'li-jpy', itemName: 'Servo Controller', quantity: 2, unit: 'Nos', targetDate: '', technicalSpecs: '', confidence: 1, category: 'Electrical', majorCategory: 'Electrical', minorCategory: 'Controls' },
        ],
        quotes: [
          {
            ...mockRFQs[0].quotes[0],
            vendorId: 'v-jpy',
            vendorName: 'Osaka Precision',
            submissionCount: 1,
            hasResubmitted: false,
            unitPrice: 5000,
            totalPrice: 10000,
            lineItemQuotes: [{ lineItemId: 'li-jpy', itemName: 'Servo Controller', quantity: 2, unitPrice: 5000, totalPrice: 10000 }],
          },
        ],
      } as unknown as RFQItem;

      (useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        rfqs: [customRfq],
        selectedRFQForMatrix: customRfq,
        setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
        showToast: mockShowToast,
      });

      render(<SharedBidComparisonMatrix portal="buyer" rfq={customRfq} />);
      expect(screen.getByText('Initial Unit Price (Japanese Yen, JPY)')).toBeInTheDocument();
      expect(screen.getByText('Final Unit Price (Japanese Yen, JPY)')).toBeInTheDocument();
      expect(screen.getByText('Initial Total Amount (Japanese Yen, JPY)')).toBeInTheDocument();
      expect(screen.getByText('Final Total Amount (Japanese Yen, JPY)')).toBeInTheDocument();
      expect(screen.getByText('JPY 100,000')).toBeInTheDocument();
    });
  });
});
