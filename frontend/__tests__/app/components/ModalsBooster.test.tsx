import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import {
  PurchaseOrderModal,
  MultiChannelChaserModal,
  ActivePipelineModal,
  SupplierQuotesModal,
  RFQFollowUpDeepDiveModal,
  IntakeSourcesModal,
} from '@/app/components/Modals';
import type { RFQItem, QuoteComparison } from '@/lib/types';
import * as storeModule from '@/lib/store';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('@/lib/store');

const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
  }),
}));

describe('ModalsBooster — branch boost suite for Modals.tsx', () => {
  const mockOnClose = jest.fn();
  const mockTriggerChannelChaser = jest.fn();
  const mockApprovePO = jest.fn().mockResolvedValue({
    success: true,
    poNumber: 'PO-2026-RFQ-PO-ROUTER',
  });
  const mockShowToast = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    (storeModule.useApp as jest.Mock).mockReturnValue({
      approvePO: mockApprovePO,
      triggerChannelChaser: mockTriggerChannelChaser,
      showToast: mockShowToast,
    });
  });

  describe('MultiChannelChaserModal comprehensive branches', () => {
    it('returns null when isOpen is false', () => {
      const { container } = render(
        <MultiChannelChaserModal
          isOpen={false}
          onClose={mockOnClose}
          rfqNumber="RFQ-MC-001"
          vendorName="Apex Tools"
        />
      );
      expect(container.firstChild).toBeNull();
    });

    it('handles channel switching (call, whatsapp, sms), template changes, and dispatch', () => {
      // Only category managers see the call option.
      (storeModule.useApp as jest.Mock).mockReturnValue({ ...(storeModule.useApp as jest.Mock)(), currentRole: 'category_manager' });
      const { rerender } = render(
        <MultiChannelChaserModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-MC-001"
          vendorName="Apex Tools"
          vendorPhone="+91 98888 77777"
          initialChannel="whatsapp"
        />
      );

      expect(screen.getByText(/Dispatch AI Follow-Up \(WHATSAPP\)/i)).toBeInTheDocument();

      // Switch to AI Voice Call
      const callChannelBtn = screen.getByRole('button', { name: /AI Voice Call/i });
      fireEvent.click(callChannelBtn);
      expect(screen.getByText(/Dispatch AI Follow-Up \(CALL\)/i)).toBeInTheDocument();

      // Edit call script
      const scriptInput = screen.getByDisplayValue(/Hello, this is Procucev Autonomous Voice Bot/i);
      fireEvent.change(scriptInput, { target: { value: 'Custom call script' } });

      // Click Send Call
      const sendCallBtn = screen.getByText(/Initiate AI Voice Call/i);
      fireEvent.click(sendCallBtn);
      expect(mockTriggerChannelChaser).toHaveBeenCalledWith('RFQ-MC-001', 'call', 'Apex Tools', 'Custom call script');
      expect(mockOnClose).toHaveBeenCalled();

      // Rerender with SMS initialChannel
      rerender(
        <MultiChannelChaserModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-MC-001"
          vendorName="Apex Tools"
          initialChannel="sms"
        />
      );

      expect(screen.getByText(/Dispatch AI Follow-Up \(SMS\)/i)).toBeInTheDocument();

      // Change chasing template
      const templateSelect = screen.getByRole('combobox');
      fireEvent.change(templateSelect, { target: { value: 'technical_request' } });
      expect(screen.getByText(/Technical Compliance & Specification Clarification/i)).toBeInTheDocument();

      fireEvent.change(templateSelect, { target: { value: 'urgent_reminder' } });
      expect(screen.getByText(UI_STRINGS.modals.chaser.urgentTemplateLabel)).toBeInTheDocument();

      // Broadcast SMS
      const broadcastSmsBtn = screen.getByText(/Broadcast SMS Alert/i);
      fireEvent.click(broadcastSmsBtn);
      expect(mockTriggerChannelChaser).toHaveBeenCalled();
    });
  });

  describe('PurchaseOrderModal router fallback and PDF branches', () => {
    it('handles approval completion and redirects via router when onFinalized is omitted', async () => {
      jest.useFakeTimers();

      render(
        <PurchaseOrderModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-PO-ROUTER"
          vendorId="v-router"
          vendorName="Router Vendor Ltd"
          unitPrice={25000}
          totalAmount={50000}
          leadTime={10}
          deliveryDate="2026-12-15"
          lineItems={[{ description: 'Test Item', quantity: 2, unit: 'Nos' }]}
        />
      );

      const approveBtn = screen.getByText(/APPROVE & GENERATE PRE-PURCHASE ORDER/i);
      await act(async () => {
        fireEvent.click(approveBtn);
      });

      // Advance timers for setTimeout 1500ms
      act(() => {
        jest.advanceTimersByTime(1600);
      });

      expect(mockPush).toHaveBeenCalledWith('/buyer/rfq-details?rfq=RFQ-PO-ROUTER');
      expect(mockOnClose).toHaveBeenCalled();

      jest.useRealTimers();
    });

    it('handles handleExportPDF when window.open succeeds and writes HTML document', () => {
      const mockPrintDoc = {
        open: jest.fn(),
        write: jest.fn(),
        close: jest.fn(),
      };
      const mockPrintWin = {
        document: mockPrintDoc,
        focus: jest.fn(),
        print: jest.fn(),
      };
      const origOpen = window.open;
      window.open = jest.fn().mockReturnValue(mockPrintWin as any);

      render(
        <PurchaseOrderModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-PO-PRINT"
          vendorId="v-print"
          vendorName="Print Vendor Ltd"
          unitPrice={10000}
          totalAmount={20000}
          leadTime={7}
          deliveryDate="2026-10-10"
          lineItems={[{ description: 'Item 1', quantity: 2, unit: 'Sets' }]}
        />
      );

      const exportPdfBtn = screen.getByTitle('Export complete Pre-Purchase Order as PDF document');
      fireEvent.click(exportPdfBtn);

      expect(window.open).toHaveBeenCalled();
      expect(mockPrintDoc.write).toHaveBeenCalled();
      expect(mockPrintDoc.close).toHaveBeenCalled();
      expect(mockPrintWin.focus).toHaveBeenCalled();

      window.open = origOpen;
    });

    it('handles handleExportPDF when quote has discount and GST', () => {
      const mockPrintDoc = {
        open: jest.fn(),
        write: jest.fn(),
        close: jest.fn(),
      };
      const mockPrintWin = {
        document: mockPrintDoc,
        focus: jest.fn(),
        print: jest.fn(),
      };
      const origOpen = window.open;
      window.open = jest.fn().mockReturnValue(mockPrintWin as any);

      render(
        <PurchaseOrderModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-PO-PRINT-DISC"
          vendorId="v-print"
          vendorName="Print Vendor Ltd"
          unitPrice={100}
          totalAmount={94.4}
          leadTime={7}
          deliveryDate="2026-10-10"
          quote={{
            subtotal: 100,
            discountPercent: 20,
            discountAmount: 20,
            taxableAmount: 80,
            taxRate: 18,
            taxAmount: 14.4,
            totalPrice: 94.4,
          } as any}
          lineItems={[{ description: 'Item 1', quantity: 1, unit: 'Sets' }]}
        />
      );

      const exportPdfBtn = screen.getByTitle('Export complete Pre-Purchase Order as PDF document');
      fireEvent.click(exportPdfBtn);

      expect(window.open).toHaveBeenCalled();
      expect(mockPrintDoc.write).toHaveBeenCalledWith(expect.stringContaining('Discount (20%):'));
      expect(mockPrintDoc.write).toHaveBeenCalledWith(expect.stringContaining('Final Quote Price (Taxable Base):'));
      expect(mockPrintDoc.close).toHaveBeenCalled();

      window.open = origOpen;
    });
  });

  describe('ActivePipelineModal source filters and metric card clicks', () => {
    const mixedRfqs: RFQItem[] = [
      {
        id: 'rfq-m1',
        rfqNumber: 'RFQ-M1',
        title: 'Gate Valves',
        category: 'Valves',
        status: 'In Evaluation',
        source: 'email_gateway',
        quotesCount: 2,
      } as any,
      {
        id: 'rfq-m2',
        rfqNumber: 'RFQ-M2',
        title: 'Check Valves',
        category: 'Valves',
        status: 'AI Recommended',
        source: 'web_portal',
        quotesCount: 3,
      } as any,
      {
        id: 'rfq-m3',
        rfqNumber: 'RFQ-M3',
        title: 'Globe Valves',
        category: 'Valves',
        status: 'Quotes Received',
        source: 'manual_entry',
        quotesCount: 1,
      } as any,
    ];

    it('clicks through all metric cards and source filters', () => {
      render(
        <ActivePipelineModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={mixedRfqs}
          onNavigateToMatrix={jest.fn()}
          onOpenDeepDive={jest.fn()}
        />
      );

      // Click "Total Active Requisitions" card. It has no invented schedule line beneath the count.
      expect(screen.queryByText('100% On Schedule')).not.toBeInTheDocument();
      fireEvent.click(screen.getByText('Total Active Requisitions'));

      // Click "Quotes Received" card
      fireEvent.click(screen.getByText('Across All Modes'));
      expect(screen.getByText('Globe Valves')).toBeInTheDocument();

      // Source filter: via Email Upload
      fireEvent.click(screen.getByRole('button', { name: 'via Email Upload' }));

      // Source filter: AI RFQ Ingestion
      fireEvent.click(screen.getByRole('button', { name: 'AI RFQ Ingestion' }));

      // Source filter: Manual RFQ
      fireEvent.click(screen.getByRole('button', { name: 'Manual RFQ' }));

      // Source filter: All
      fireEvent.click(screen.getByRole('button', { name: 'All' }));
    });
  });

  describe('ActivePipelineModal receipts and placeholders', () => {
    const staleRfq = {
      id: 'rfq-stale',
      rfqNumber: 'RFQ-STALE-1',
      title: 'Old Seals',
      category: 'Seals',
      status: 'Quotes Pending',
      source: 'manual_entry',
      createdAt: '2020-01-01T00:00:00.000Z',
      quotesCount: 0,
      assignedVendors: [
        { id: 'av-1', name: 'Seal Co A', contactPerson: '', phone: '' },
        { id: 'av-2', name: 'Seal Co B', contactPerson: '', phone: '' },
      ],
    } as unknown as RFQItem;

    it('counts reads and deliveries only from recorded receipts, however old the RFQ is', () => {
      render(
        <ActivePipelineModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={[staleRfq]}
          onNavigateToMatrix={jest.fn()}
          onOpenDeepDive={jest.fn()}
        />
      );

      // No receipt is recorded, so elapsed time does not turn into a read or a delivery.
      expect(screen.getByText('WA 0/2')).toBeInTheDocument();
      expect(screen.getByText('SMS 0/2')).toBeInTheDocument();
      expect(screen.getByText(/Target Delivery:/)).toHaveTextContent(UI_STRINGS.recordPlaceholders.notRecorded);
      expect(screen.queryByText('100% On Schedule')).not.toBeInTheDocument();
    });
  });

  describe('IntakeSourcesModal placeholders', () => {
    it('shows not-recorded for a web portal intake with no file name or extracted items, never a substitute', () => {
      const bareWebRfqs = [
        {
          id: 'bare-web',
          rfqNumber: 'RFQ-BARE-1',
          title: 'Bare Web Requisition',
          category: 'Spares',
          status: 'Draft',
          source: 'web_portal',
          quotesCount: 0,
          quotes: [],
        },
      ] as unknown as RFQItem[];

      render(
        <IntakeSourcesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={bareWebRfqs}
          onOpenDeepDive={jest.fn()}
          onNavigateToMatrix={jest.fn()}
        />
      );

      fireEvent.click(screen.getByText('AI RFQ Create'));
      expect(screen.getByText(`Document: ${UI_STRINGS.recordPlaceholders.notRecorded}`)).toBeInTheDocument();
      expect(screen.queryByText('Uploaded BOQ Document')).not.toBeInTheDocument();
      expect(screen.getByText(/Extracted Items:/)).toHaveTextContent(UI_STRINGS.recordPlaceholders.notRecorded);
      expect(screen.getByText(/Extracted Items:/)).not.toHaveTextContent('1 items');
    });
  });

  describe('RFQFollowUpDeepDiveModal status badges and hybrid modes', () => {
    it('covers all channel status badges and hybrid vendor attribution', () => {
      (storeModule.useApp as jest.Mock).mockReturnValue({
        approvePO: mockApprovePO,
        triggerChannelChaser: mockTriggerChannelChaser,
        showToast: mockShowToast,
        currentRole: 'category_manager',
        currentUserSession: { role: 'category_manager', email: 'cm@procucev.com', emailVerified: true },
      });
      const complexRfq: RFQItem = {
        id: 'rfq-complex-fu',
        rfqNumber: 'RFQ-COMPLEX-001',
        title: 'Turbine Spares',
        sourcingMode: 'mode_2',
        assignedVendors: [
          { id: 'v-assigned', name: 'Assigned Vendor', contactPerson: 'Raj', email: 'raj@test.com' } as any,
        ],
        followUpData: {
          vendors: [
            {
              vendorId: 'v-assigned',
              vendorName: 'Assigned Vendor',
              call: { status: 'completed', lastAttempt: '1h ago', duration: '60s' },
              whatsapp: { status: 'read', lastAttempt: '1h ago' },
              sms: { status: 'sent', lastAttempt: '1h ago' },
            } as any,
            {
              vendorId: 'v-procucev-net',
              vendorName: 'Procucev Network Partner',
              call: { status: 'voicemail', lastAttempt: '2h ago' },
              whatsapp: { status: 'pending', lastAttempt: '2h ago' },
              sms: { status: 'delivered', lastAttempt: '2h ago' },
            } as any,
            {
              vendorId: 'v-failed-vendor',
              vendorName: 'Failed Vendor',
              call: { status: 'failed', lastAttempt: '3h ago' },
              whatsapp: { status: 'failed', lastAttempt: '3h ago' },
              sms: { status: 'failed', lastAttempt: '3h ago' },
            } as any,
            {
              vendorId: 'v-queued-vendor',
              vendorName: 'Queued Vendor',
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'not_dispatched', lastAttempt: '' },
              sms: { status: 'not_dispatched', lastAttempt: '' },
            } as any,
          ],
          callStats: { total: 4, connected: 1, voicemails: 1, failed: 1 },
          whatsappStats: { total: 4, delivered: 2, read: 1, replied: 0, failed: 1 },
          smsStats: { total: 4, delivered: 2, clicked: 0, failed: 1 },
          emailStats: { total: 4, sent24h: 2, opened: 1, clicked: 1, failed: 0 },
        },
      } as any;

      render(
        <RFQFollowUpDeepDiveModal
          isOpen={true}
          onClose={mockOnClose}
          rfq={complexRfq}
        />
      );

      expect(screen.getAllByText('Assigned Vendor').length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText('Procucev Network Partner').length).toBeGreaterThanOrEqual(1);

      // Check SMS 5m, AI Call 6h, WhatsApp 12h, and 24h Reminder tabs
      fireEvent.click(screen.getByText(/SMS 5m \(/i));
      fireEvent.click(screen.getByText(/AI Call 6h \(/i));
      fireEvent.click(screen.getByText(/WhatsApp 12h \(/i));
      fireEvent.click(screen.getByText(/24h Reminder \(/i));
    });

    it('ignores the server next-chaser value and shows follow-up times from the RFQ creation time', () => {
      const rfqWithChaser: RFQItem = {
        id: 'rfq-chaser',
        rfqNumber: 'RFQ-CHASER-1',
        title: 'Chaser RFQ',
        createdAt: '2026-11-11T07:10:00.000Z',
        followUpData: {
          nextScheduledChaser: 'Tomorrow at 09:00 AM',
          vendors: [],
          callStats: { total: 0, connected: 0, voicemails: 0, failed: 0 },
          whatsappStats: { total: 0, delivered: 0, read: 0, replied: 0, failed: 0 },
          smsStats: { total: 0, delivered: 0, clicked: 0, failed: 0 },
          emailStats: { total: 0, sent24h: 0, opened: 0, clicked: 0, failed: 0 },
        },
      } as any;

      render(
        <RFQFollowUpDeepDiveModal
          isOpen={true}
          onClose={mockOnClose}
          rfq={rfqWithChaser}
        />
      );

      expect(screen.queryByText('Tomorrow at 09:00 AM')).not.toBeInTheDocument();
      // 07:10 UTC is 12:40 IST, so +6h in 9 AM - 9 PM IST completes same day at 18:40 (06:40 pm IST).
      expect(screen.getByTestId('next-follow-up-call')).toHaveTextContent(
        `${UI_STRINGS.modals.followUp.nextFollowUpLabel} 11 Nov 2026, 06:40 pm IST`
      );
    });

    it('covers all Excel table status pill variants, external search, and action buttons', () => {
      (storeModule.useApp as jest.Mock).mockReturnValue({
        approvePO: mockApprovePO,
        triggerChannelChaser: mockTriggerChannelChaser,
        showToast: mockShowToast,
        currentRole: 'buyer',
        currentUserSession: { role: 'buyer', email: 'ext@external.com', emailVerified: true },
      });

      const variantRfq: RFQItem = {
        id: 'rfq-variants',
        rfqNumber: 'RFQ-VAR-1',
        title: 'Variant Sheet',
        sourcingMode: 'mode_2',
        createdAt: '2026-12-09T01:30:00.000Z',
        followUpData: {
          rfqNumber: 'RFQ-VAR-1',
          totalInvited: 3,
          respondedCount: 1,
          autoChasingEnabled: true,
          callStats: { total: 3, connected: 1, avgDuration: '20s' },
          whatsappStats: { total: 3, sent: 2, delivered: 1, read: 1, replied: 0 },
          smsStats: { total: 3, sent: 2, delivered: 1, clicked: 0 },
          emailStats: { total: 3, sent24h: 1, opened: 0 },
          vendors: [
            {
              vendorId: 'v-1',
              vendorName: 'Alpha Buyer Co',
              isBuyerUploaded: true,
              bidStatus: 'Quote Submitted',
              overallStatus: 'Responded',
              sms: { status: 'STOPPED (QUOTED)', lastAttempt: '' },
              call: { status: 'connected', lastAttempt: '1h ago' },
              whatsapp: { status: 'sent', lastAttempt: '1h ago' },
              email24h: { status: 'STOPPED (QUOTED)', is24hReminderSent: false },
            } as any,
            {
              vendorId: 'v-2',
              vendorName: 'Beta Supplier',
              isBuyerUploaded: true,
              bidStatus: 'Not Quoted',
              overallStatus: 'Pending',
              sms: { status: 'sent', lastAttempt: '1h ago' },
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'read', lastAttempt: '1h ago' },
              email24h: { status: 'reminded_24h', is24hReminderSent: true },
            } as any,
          ],
        },
        assignedVendors: [
          { id: 'v-1', name: 'Alpha Buyer Co' } as any,
          { id: 'v-2', name: 'Beta Supplier' } as any,
        ],
      } as any;

      render(<RFQFollowUpDeepDiveModal isOpen={true} onClose={mockOnClose} rfq={variantRfq} />);

      expect(screen.getByText('CONNECTED')).toBeInTheDocument();
      expect(screen.getByText('READ')).toBeInTheDocument();
      expect(screen.getByText('REMINDER SENT')).toBeInTheDocument();
      expect(screen.getAllByText('SENT').length).toBeGreaterThanOrEqual(2);
      expect(screen.getAllByText('STOPPED (QUOTED)').length).toBeGreaterThanOrEqual(2);

      // Click WhatsApp & SMS buttons in Actions column
      fireEvent.click(screen.getAllByRole('button', { name: /^WhatsApp$/i })[0]);
      expect(screen.getByText(/Dispatch AI Follow-Up/i)).toBeInTheDocument();
      fireEvent.click(screen.getByText('Cancel'));

      fireEvent.click(screen.getAllByRole('button', { name: /^SMS$/i })[0]);
      expect(screen.getByText(/Dispatch AI Follow-Up/i)).toBeInTheDocument();
      fireEvent.click(screen.getByText('Cancel'));

      // External buyer search by vendor name
      const searchBox = screen.getByPlaceholderText(UI_STRINGS.modals.followUp.searchPlaceholderBuyer);
      fireEvent.change(searchBox, { target: { value: 'Beta' } });
      expect(screen.getByText('Beta Supplier')).toBeInTheDocument();
      expect(screen.queryByText('Alpha Buyer Co')).not.toBeInTheDocument();

      // Switch to 24h Reminder tab when search returns empty
      fireEvent.change(searchBox, { target: { value: 'NonExistentVendorXYZ' } });
      expect(screen.getByText('No vendors found for this channel filter.')).toBeInTheDocument();

      // Clear search and test 24h Reminder tab filtering + long RFQ title switcher
      fireEvent.change(searchBox, { target: { value: '' } });
      fireEvent.click(screen.getByText(/24h Reminder \(/i));
      expect(screen.getByText('Beta Supplier')).toBeInTheDocument();
      expect(screen.queryByText('Alpha Buyer Co')).not.toBeInTheDocument();
    });

    it('covers missing channel objects, email/name quote matching, and empty contact export fallback', () => {
      (storeModule.useApp as jest.Mock).mockReturnValue({
        approvePO: mockApprovePO,
        triggerChannelChaser: mockTriggerChannelChaser,
        showToast: mockShowToast,
        currentRole: 'admin',
        currentUserSession: { role: 'admin', email: 'admin@procucev.com', emailVerified: true },
      });

      const originalCreateObjectURL = URL.createObjectURL;
      const originalRevokeObjectURL = URL.revokeObjectURL;
      URL.createObjectURL = jest.fn(() => 'blob:mock-empty-export');
      URL.revokeObjectURL = jest.fn();

      try {
        const minimalRfq: RFQItem = {
          id: 'rfq-min-1',
          rfqNumber: '',
          title: 'Minimal RFQ',
          sourcingMode: 'mode_2',
          createdAt: '2026-12-09T01:30:00.000Z',
          quotes: [
            { vendorEmail: 'match@email.in' } as any,
            { vendorName: 'Name Match Vendor' } as any,
          ],
          followUpData: {
            rfqNumber: '',
            totalInvited: 2,
            respondedCount: 2,
            autoChasingEnabled: true,
            vendors: [
              {
                vendorId: '',
                vendorName: 'Email Match Vendor',
                vendorEmail: 'match@email.in',
                phone: '',
                bidStatus: 'Pending',
                overallStatus: 'Pending',
                call: { status: undefined as any, lastAttempt: '' },
                whatsapp: { status: undefined as any, lastAttempt: '' },
                sms: { status: undefined as any, lastAttempt: '' },
              } as any,
              {
                vendorId: 'v-name-match',
                vendorName: 'Name Match Vendor',
                email: null as any,
                phone: '',
                bidStatus: 'Pending',
                overallStatus: 'Pending',
                call: undefined as any,
                whatsapp: undefined as any,
                sms: undefined as any,
              } as any,
            ],
          },
        } as any;

        render(<RFQFollowUpDeepDiveModal isOpen={true} onClose={mockOnClose} rfq={minimalRfq} />);
        expect(screen.getAllByText('Quote Submitted')).toHaveLength(2);
        expect(screen.getAllByText('STOPPED (QUOTED)').length).toBeGreaterThanOrEqual(6);
        fireEvent.click(screen.getByTestId('followup-export-sheet-btn'));
        expect(URL.createObjectURL).toHaveBeenCalled();
      } finally {
        URL.createObjectURL = originalCreateObjectURL;
        URL.revokeObjectURL = originalRevokeObjectURL;
      }
    });
  });

  describe('PurchaseOrderModal with no recorded values', () => {
    it('shows placeholders instead of invented party, term, tax and total values', () => {
      render(
        <PurchaseOrderModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-PO-EMPTY"
          vendorId={null}
          vendorName=""
          unitPrice={0}
          totalAmount={0}
          leadTime={0}
          deliveryDate=""
          lineItems={[{ description: '', quantity: 0, unit: '', technicalSpecs: 'Standard Specification' }]}
        />
      );

      // No tax was recorded, so GST and the grand total are not available and no amount in words is shown.
      expect(screen.getAllByText(UI_STRINGS.recordPlaceholders.notAvailable).length).toBeGreaterThanOrEqual(2);
      expect(screen.queryByText(/Rupees/)).not.toBeInTheDocument();
      // The vendor name, item description, unit and lead time were not recorded.
      expect(screen.getAllByText(UI_STRINGS.recordPlaceholders.notRecorded).length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('SupplierQuotesModal with unrecorded quote fields', () => {
    it('keeps incomplete quotes searchable and shows placeholders where a value is missing', () => {
      const incompleteRfq = {
        status: 'In Evaluation',
        quotes: [
          { quoteId: 'q-gap-1' },
          { quoteId: 'q-gap-2', vendorName: 'Gap Vendor', unitPrice: 1500, complianceStatus: 'Minor Exception' },
        ],
      } as unknown as RFQItem;

      render(
        <SupplierQuotesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={[incompleteRfq]}
          onNavigateToMatrix={jest.fn()}
          onOpenDeepDive={jest.fn()}
        />
      );

      const searchInput = screen.getByPlaceholderText(/Search by vendor name, item title, or RFQ/i);
      fireEvent.change(searchInput, { target: { value: 'no-such-value' } });
      expect(screen.getByText('No supplier quotes found')).toBeInTheDocument();

      fireEvent.change(searchInput, { target: { value: '' } });
      expect(screen.getByText('₹1,500')).toBeInTheDocument();
      expect(screen.getAllByText(UI_STRINGS.recordPlaceholders.notAvailable).length).toBeGreaterThan(0);
      expect(screen.getAllByText(UI_STRINGS.recordPlaceholders.notRecorded).length).toBeGreaterThan(0);
    });
  });

  describe('PurchaseOrderModal multi-item and quote fallback branches', () => {
    it('covers multi-item lineItems mapping when lineItemQuotes is absent', () => {
      render(
        <PurchaseOrderModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-PO-MULTI"
          vendorId="v-multi"
          vendorName="Multi Items Vendor"
          unitPrice={25000}
          totalAmount={50000}
          leadTime={10}
          deliveryDate="2026-11-20"
          lineItems={[
            { description: 'Turbine Blade A', quantity: 2, unit: 'Sets', technicalSpecs: 'Inconel 718' },
            { description: '', quantity: 0, unit: '', technicalSpecs: '' },
          ]}
        />
      );

      expect(screen.getByText('Turbine Blade A')).toBeInTheDocument();
      // The second line has no description or unit, so both cells show the not-recorded placeholder.
      expect(screen.getAllByText(UI_STRINGS.recordPlaceholders.notRecorded).length).toBeGreaterThanOrEqual(2);
    });

    it('covers lineItemQuotes with missing fields and quote commercial terms', () => {
      render(
        <PurchaseOrderModal
          {...({
            isOpen: true,
            onClose: mockOnClose,
            rfqNumber: 'RFQ-PO-FALLBACKS',
            vendorId: 'v-fallback',
            vendorName: 'Fallback Vendor',
            unitPrice: 1000,
            totalAmount: 2000,
            leadTime: undefined,
            deliveryDate: undefined,
            quote: {
              paymentTerms: 'Immediate 100% Advance',
              warrantyYears: 3,
              leadTimeDays: 21,
              lineItemQuotes: [
                { lineItemId: '', itemName: '', quantity: 0, unitPrice: 0, totalPrice: 0 },
              ],
            },
            lineItems: [
              { description: '', quantity: 0, unit: '', technicalSpecs: '' },
            ],
          } as any)}
        />
      );

      expect(screen.getByText('Immediate 100% Advance')).toBeInTheDocument();
      expect(screen.getByText('3 Year(s) Manufacturer Warranty')).toBeInTheDocument();
      // No item description or unit was recorded, so the table shows the placeholder instead of an invented label.
      expect(screen.getAllByText(UI_STRINGS.recordPlaceholders.notRecorded).length).toBeGreaterThanOrEqual(2);
    });

    it('handles default empty lineItems parameter', () => {
      render(
        <PurchaseOrderModal
          {...({
            isOpen: true,
            onClose: mockOnClose,
            rfqNumber: 'RFQ-PO-DEFAULTS',
            vendorId: 'v-def',
            vendorName: 'Default Vendor',
            unitPrice: 5000,
            totalAmount: 5000,
            leadTime: 7,
            deliveryDate: '2026-10-10',
            lineItems: undefined,
          } as any)}
        />
      );

      expect(screen.getByText('Default Vendor')).toBeInTheDocument();
    });

    it('covers PurchaseOrderModal with GST tax rate and discount calculations', () => {
      render(
        <PurchaseOrderModal
          {...({
            isOpen: true,
            onClose: mockOnClose,
            rfqNumber: 'RFQ-PO-GST-ONLY',
            vendorId: 'v-gst',
            vendorName: 'GST Vendor',
            unitPrice: 100,
            totalAmount: 118,
            quote: {
              subtotal: 100,
              discountPercent: 10,
              discountAmount: 10,
              taxableAmount: 90,
              gstPercent: 18,
              taxAmount: 16.2,
            },
          } as any)}
        />
      );
      expect(screen.getByText('Discount (10%):')).toBeInTheDocument();
      expect(screen.getByText('-₹10')).toBeInTheDocument();
      expect(screen.getByText('GST / Taxes (18%):')).toBeInTheDocument();
      expect(screen.getByText('+₹16.2')).toBeInTheDocument();
    });

    it('covers PurchaseOrderModal with taxes amount fallback to compute rate', () => {
      render(
        <PurchaseOrderModal
          {...({
            isOpen: true,
            onClose: mockOnClose,
            rfqNumber: 'RFQ-PO-TAX-FALLBACK',
            vendorId: 'v-tax-fb',
            vendorName: 'Tax Fallback Vendor',
            unitPrice: 200,
            totalAmount: 236,
            quote: {
              subtotal: 200,
              taxes: 36,
            },
          } as any)}
        />
      );
      expect(screen.getByText('GST / Taxes (18%):')).toBeInTheDocument();
      expect(screen.getByText('+₹36')).toBeInTheDocument();
    });
  });

  describe('ActivePipelineModal card toggle and search branches', () => {
    const rfqsWithEntities: RFQItem[] = [
      {
        id: 'rfq-e1',
        rfqNumber: 'RFQ-ENT-001',
        title: 'Centrifugal Pump Unit',
        category: 'Pumping Systems',
        status: 'In Evaluation',
        source: 'email_upload',
        sourcingMode: 'mode_1',
        targetDeliveryDate: '2026-12-01',
        budget: 500000,
        quotesCount: 3,
        extractedEntities: [
          { itemName: 'Impeller High-Flow', technicalSpecs: 'Stainless Steel 316', category: 'Pump Spares' } as any,
        ],
        assignedVendors: [
          { id: 'v-e1', name: 'Flowserve India', contactPerson: 'Arun Kumar', email: 'arun@flowserve.com' } as any,
        ],
        followUpData: {
          totalInvited: 5,
          respondedCount: 3,
          callStats: { total: 5, connected: 3, voicemails: 0, failed: 0 },
          whatsappStats: { total: 5, delivered: 4, read: 3, replied: 2, failed: 0 },
          smsStats: { total: 5, delivered: 5, clicked: 1, failed: 0 },
          emailStats: { total: 5, sent24h: 5, opened: 4, clicked: 2, failed: 0 },
        },
      } as any,
      {
        id: 'rfq-e2',
        rfqNumber: 'RFQ-ENT-002',
        title: 'Hydraulic Motor',
        category: 'Hydraulics',
        status: 'AI Recommended',
        source: 'ai_extraction',
        sourcingMode: 'mode_2',
        quotes: [{ id: 'q-1' } as any],
        extractedEntities: [],
        assignedVendors: [],
      } as any,
      {
        id: 'rfq-e3',
        rfqNumber: 'RFQ-ENT-003',
        title: 'Servo Valve',
        category: 'Hydraulics',
        status: 'Quotes Received',
        source: 'manual_entry',
        quotesCount: 0,
        quotes: [],
        budget: 0,
      } as any,
    ];

    it('toggles metric cards on and off, exercises search, and triggers matrix navigation', () => {
      const mockNavigateToMatrix = jest.fn();
      const mockOpenDeepDive = jest.fn();

      render(
        <ActivePipelineModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={rfqsWithEntities}
          onNavigateToMatrix={mockNavigateToMatrix}
          onOpenDeepDive={mockOpenDeepDive}
        />
      );

      // 1. Toggle "In Evaluation" card on then off
      const inEvalText = screen.getByText('Parametric Scoring Active');
      fireEvent.click(inEvalText);
      expect(screen.getByText('Centrifugal Pump Unit')).toBeInTheDocument();
      expect(screen.queryByText('Hydraulic Motor')).not.toBeInTheDocument();
      fireEvent.click(inEvalText); // toggle off
      expect(screen.getByText('Hydraulic Motor')).toBeInTheDocument();

      // 2. Toggle "AI Recommended" card on then off
      const aiRecText = screen.getByText('Ready for PO Approval');
      fireEvent.click(aiRecText);
      expect(screen.getByText('Hydraulic Motor')).toBeInTheDocument();
      expect(screen.queryByText('Centrifugal Pump Unit')).not.toBeInTheDocument();
      fireEvent.click(aiRecText); // toggle off
      expect(screen.getByText('Centrifugal Pump Unit')).toBeInTheDocument();

      // 3. Toggle "Quotes Received" card on then off
      const quotesRecText = screen.getByText('Across All Modes');
      fireEvent.click(quotesRecText);
      fireEvent.click(quotesRecText); // toggle off

      // 4. Search by extracted entity item name
      const searchInput = screen.getByPlaceholderText(/Search by RFQ number, title, category, or status/i);
      fireEvent.change(searchInput, { target: { value: 'Impeller' } });
      expect(screen.getByText('Centrifugal Pump Unit')).toBeInTheDocument();
      expect(screen.queryByText('Hydraulic Motor')).not.toBeInTheDocument();

      // Search by vendor contact person
      fireEvent.change(searchInput, { target: { value: 'Arun Kumar' } });
      expect(screen.getByText('Centrifugal Pump Unit')).toBeInTheDocument();

      // Search by sourcing mode
      fireEvent.change(searchInput, { target: { value: 'mode_2' } });
      expect(screen.getByText('Hydraulic Motor')).toBeInTheDocument();

      // Search with whitespace only
      fireEvent.change(searchInput, { target: { value: '   ' } });
      expect(screen.getByText('Centrifugal Pump Unit')).toBeInTheDocument();

      // Clear search
      fireEvent.change(searchInput, { target: { value: '' } });

      // Click "View Quotes"
      const viewQuotesBtns = screen.getAllByTitle('View Quotes');
      if (viewQuotesBtns.length > 0) {
        fireEvent.click(viewQuotesBtns[0]);
        expect(mockNavigateToMatrix).toHaveBeenCalled();
        expect(mockOnClose).toHaveBeenCalled();
      }
    });
  });

  describe('IntakeSourcesModal tab switching and search branches', () => {
    const intakeRfqs: RFQItem[] = [
      {
        id: 'rfq-in-1',
        rfqNumber: 'RFQ-IN-001',
        title: 'Intake Requisition Email',
        category: 'Spares',
        status: 'Quotes Pending',
        source: 'email_gateway',
        sourceEmail: 'rfq-ops@plant.com',
        sourceFileName: 'rfq-specs.pdf',
        quotesCount: 2,
      } as any,
      {
        id: 'rfq-in-2',
        rfqNumber: 'RFQ-IN-002',
        title: 'Intake Requisition Web',
        category: 'Instrumentation',
        status: 'In Evaluation',
        source: 'web_portal',
        sourceFileName: 'boq.xlsx',
        quotesCount: 1,
      } as any,
      {
        id: 'rfq-in-3',
        rfqNumber: 'RFQ-IN-003',
        title: 'Intake Requisition Manual',
        category: 'Electrical',
        status: 'Draft',
        source: 'manual_entry',
        quotesCount: 0,
      } as any,
    ];

    it('shows a not-recorded origin for an email upload with no sender or file, and searches incomplete records safely', () => {
      const gapRfqs = [
        { id: 'gap-web', rfqNumber: undefined, title: undefined, category: undefined, status: undefined, source: undefined, quotes: [] },
        { id: 'gap-email', rfqNumber: 'RFQ-GAP-EMAIL', title: 'Gap Email Requisition', source: 'email_upload', quotes: [] },
      ] as unknown as RFQItem[];

      render(
        <IntakeSourcesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={gapRfqs}
          onOpenDeepDive={jest.fn()}
          onNavigateToMatrix={jest.fn()}
        />
      );

      fireEvent.click(screen.getByText('⚡ Autonomous Ingestion · Auto-circulated'));
      expect(screen.getByText(/Origin:/)).toHaveTextContent(UI_STRINGS.recordPlaceholders.notRecorded);

      fireEvent.click(screen.getByText('AI RFQ Create'));
      const searchInput = screen.getByPlaceholderText(/Filter by origin or title/i);
      fireEvent.change(searchInput, { target: { value: 'no-such-value' } });
      expect(screen.queryByText('Gap Email Requisition')).not.toBeInTheDocument();
    });

    it('filters by intake source cards and search input', () => {
      render(
        <IntakeSourcesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={intakeRfqs}
          onOpenDeepDive={jest.fn()}
          onNavigateToMatrix={jest.fn()}
        />
      );

      // Email Upload card
      fireEvent.click(screen.getByText('⚡ Autonomous Ingestion · Auto-circulated'));
      expect(screen.getByText('Intake Requisition Email')).toBeInTheDocument();
      expect(screen.queryByText('Intake Requisition Web')).not.toBeInTheDocument();

      // Web Portal card
      fireEvent.click(screen.getByText('AI RFQ Create'));
      expect(screen.getByText('Intake Requisition Web')).toBeInTheDocument();

      // Manual Entry tab button
      fireEvent.click(screen.getByRole('button', { name: /Manual RFQ/i }));
      expect(screen.getByText('Intake Requisition Manual')).toBeInTheDocument();

      // Search inside tab
      const searchInput = screen.getByPlaceholderText(/Filter by origin or title/i);
      fireEvent.change(searchInput, { target: { value: 'Electrical' } });
      expect(screen.getByText('Intake Requisition Manual')).toBeInTheDocument();

      // Search with no match
      fireEvent.change(searchInput, { target: { value: 'Nonexistent' } });
      expect(screen.getByText('No requisitions from this intake source')).toBeInTheDocument();
    });
  });

  describe('SupplierQuotesModal compliance status and filter branches', () => {
    const rfqsWithQuotes: RFQItem[] = [
      {
        id: 'rfq-sq-1',
        rfqNumber: 'RFQ-SQ-001',
        title: 'Turbine Rotor Spares',
        category: 'Turbines',
        status: 'In Evaluation',
        quotes: [
          {
            vendorName: 'Siemens Energy',
            vendorCategory: 'OEM',
            aiMatchScore: 95,
            complianceStatus: 'Fully Compliant',
            unitPrice: 150000,
            leadTimeDays: 14,
          } as any,
          {
            vendorName: 'Bharat Heavy Electricals',
            vendorCategory: 'PSU',
            aiMatchScore: 88,
            complianceStatus: 'Minor Exception',
            unitPrice: 140000,
            leadTimeDays: 28,
          } as any,
          {
            vendorName: 'Generic Supplier',
            vendorCategory: 'Trader',
            aiMatchScore: 70,
            complianceStatus: 'Pending Review' as any,
            unitPrice: 120000,
            leadTimeDays: 30,
          } as any,
        ],
      } as any,
    ];

    it('renders quotes with various compliance badges and filters by search', () => {
      const mockNavigateToMatrix = jest.fn();

      render(
        <SupplierQuotesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={rfqsWithQuotes}
          onNavigateToMatrix={mockNavigateToMatrix}
          onOpenDeepDive={jest.fn()}
        />
      );

      expect(screen.getByText('Siemens Energy')).toBeInTheDocument();
      expect(screen.getByText('Bharat Heavy Electricals')).toBeInTheDocument();
      expect(screen.getByText('✓ Fully Compliant')).toBeInTheDocument();
      expect(screen.getByText('⚠ Minor Exception')).toBeInTheDocument();

      // Search by vendor name
      const searchInput = screen.getByPlaceholderText(/Search by vendor name, item title, or RFQ/i);
      fireEvent.change(searchInput, { target: { value: 'Siemens' } });
      expect(screen.getByText('Siemens Energy')).toBeInTheDocument();
      expect(screen.queryByText('Bharat Heavy Electricals')).not.toBeInTheDocument();

      // Search by compliance status
      fireEvent.change(searchInput, { target: { value: 'Minor Exception' } });
      expect(screen.getByText('Bharat Heavy Electricals')).toBeInTheDocument();

      // Click "View Quotes"
      const viewQuotesBtns = screen.getAllByTitle('View Quotes');
      fireEvent.click(viewQuotesBtns[0]);
      expect(mockNavigateToMatrix).toHaveBeenCalled();
      expect(mockOnClose).toHaveBeenCalled();
    });

    it('renders empty state when no quotes exist', () => {
      render(
        <SupplierQuotesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={[]}
          onNavigateToMatrix={jest.fn()}
          onOpenDeepDive={jest.fn()}
        />
      );

      expect(screen.getByText(/No supplier quotes found/i)).toBeInTheDocument();
    });
  });
});
