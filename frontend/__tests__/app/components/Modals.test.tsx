import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import {
  PurchaseOrderModal,
  MultiChannelChaserModal,
  WhatsAppChaserModal,
  RFQFollowUpDeepDiveModal,
  VendorSurveyModal,
  VendorEvaluationSummaryModal,
  ActivePipelineModal,
  IntakeSourcesModal,
  SupplierQuotesModal,
  SubscriptionPaymentModal,
  LiveOutreachModal,
  getCallBadge,
  getWhatsAppBadge,
  getSMSBadge,
  getEmailBadge,
  numberToIndianWords,
} from '@/app/components/Modals';
import * as storeModule from '@/lib/store';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { VENDOR_QUOTATION_ROUTE, STORE_MESSAGES } from '@/lib/constants';
import { QuoteComparison, RFQItem, VendorEvaluationRecord } from '@/lib/types';

jest.mock('@/lib/store');

describe('Modals.tsx', () => {
  const mockApprovePO = jest.fn().mockResolvedValue({
    success: true,
    poNumber: 'PO-2026-001',
    issueDate: '2026-09-02',
    shaSignature: 'a'.repeat(64),
    lineItems: [{ description: 'Test Item', quantity: 5, unit: 'Nos' }],
  });
  const mockShowToast = jest.fn();
  const mockTriggerEscalation = jest.fn();
  const mockTriggerChannelChaser = jest.fn();
  const mockTriggerBatchChannelChaser = jest.fn();
  const mockAddAuditLog = jest.fn();

  beforeEach(() => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      approvePO: mockApprovePO,
      showToast: mockShowToast,
      triggerEscalation: mockTriggerEscalation,
      triggerChannelChaser: mockTriggerChannelChaser,
      triggerBatchChannelChaser: mockTriggerBatchChannelChaser,
      addAuditLog: mockAddAuditLog,
      vendorOpportunities: [],
      selectedVendorEvaluation: null,
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('PurchaseOrderModal', () => {
    const mockOnClose = jest.fn();
    // A quote that records only a tax amount, which is the input GST and the grand total are computed from.
    const taxOnly = (taxes: number) => ({ taxes } as Partial<QuoteComparison>) as QuoteComparison;

    const baseLineItems = [{ description: 'Centrifugal Water Pump', quantity: 12, unit: 'Nos' }];

    it('returns null when closed', () => {
      const { container } = render(
        <PurchaseOrderModal
          isOpen={false}
          onClose={mockOnClose}
          rfqNumber="RFQ-2026-001"
          vendorId="v-001"
          vendorName="Apex Industrial"
          totalAmount={150000}
          unitPrice={37500}
          leadTime={14}
          deliveryDate="2026-09-20"
          lineItems={baseLineItems}
        />
      );
      expect(container.firstChild).toBeNull();
    });

    it('renders and handles PO approval, export PDF, print, cancel and close', async () => {
      jest.useFakeTimers();
      window.print = jest.fn();

      render(
        <PurchaseOrderModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-2026-001"
          vendorId="v-001"
          vendorName="Apex Industrial"
          totalAmount={150000}
          unitPrice={37500}
          leadTime={14}
          deliveryDate="2026-09-20"
          lineItems={baseLineItems}
        />
      );

      expect(screen.getByText('Pre-Purchase Order Generation & Dispatch')).toBeInTheDocument();
      // Before approval the server has issued no number, so the preview says so instead of showing a built number.
      expect(screen.getByText(`PRE-PURCHASE ORDER: ${UI_STRINGS.modals.purchaseOrder.notIssuedYet}`)).toBeInTheDocument();
      expect(screen.queryByText(/PO-2026-/)).not.toBeInTheDocument();

      // Export PDF button — now just triggers the browser print dialog
      const exportBtn = screen.getByText(/Export PDF/);
      fireEvent.click(exportBtn);
      expect(window.print).toHaveBeenCalled();

      // Print button
      const printBtn = screen.getByText(/Print/);
      fireEvent.click(printBtn);
      expect(window.print).toHaveBeenCalledTimes(2);

      // Cancel button
      const cancelBtn = screen.getByText('Cancel');
      fireEvent.click(cancelBtn);
      expect(mockOnClose).toHaveBeenCalled();

      // Notes input starts empty. No sign-off note is supplied unless the approver types one.
      const notesInput = screen.getByRole('textbox');
      expect(notesInput).toHaveValue('');
      fireEvent.change(notesInput, { target: { value: 'Custom approver note' } });

      // Approve button — approvePO is now async and only resolves via the
      // real backend response
      const approveBtn = screen.getByText(/APPROVE & GENERATE PRE-PURCHASE ORDER/);
      await act(async () => {
        fireEvent.click(approveBtn);
        await Promise.resolve();
      });

      expect(mockApprovePO).toHaveBeenCalledWith('RFQ-2026-001', 'v-001', 'Apex Industrial', 150000, 'Custom approver note');

      act(() => {
        jest.advanceTimersByTime(1900);
      });
      expect(mockOnClose).toHaveBeenCalled();
      jest.useRealTimers();
    });

    it('handles onFinalized callback, lineItemQuotes, vendor/buyer mapping, and validation errors', async () => {
      jest.useFakeTimers();
      const mockOnFinalized = jest.fn();
      const mockPrintOpen = jest.fn();
      const mockPrintWrite = jest.fn();
      const mockPrintClose = jest.fn();
      const mockPrintFocus = jest.fn();
      const mockPrintPrint = jest.fn();
      window.open = jest.fn().mockReturnValue({
        document: { open: mockPrintOpen, write: mockPrintWrite, close: mockPrintClose },
        focus: mockPrintFocus,
        print: mockPrintPrint,
      });

      const { rerender } = render(
        <PurchaseOrderModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-2026-002"
          vendorId=""
          vendorName=""
          totalAmount={0}
          unitPrice={0}
          leadTime={10}
          deliveryDate="2026-10-15"
          lineItems={[]}
        />
      );

      // Validation error when vendorName or totalAmount missing
      const approveBtn = screen.getByText(/APPROVE & GENERATE PRE-PURCHASE ORDER/);
      fireEvent.click(approveBtn);
      expect(mockShowToast).toHaveBeenCalledWith('Validation Error', expect.any(String), 'warning');

      // Now render with rich props
      const quoteWithLines = {
        vendorName: 'Global Valves Ltd',
        vendorEmail: 'sales@globalvalves.com',
        paymentTerms: 'Net 45 Days',
        warrantyYears: 2,
        leadTimeDays: 20,
        lineItemQuotes: [
          { lineItemId: 'li-1', itemName: 'Gate Valve 100mm', quantity: 10, unitPrice: 2500, totalPrice: 25000 },
        ],
      } as any;

      const buyerAccount = {
        name: 'ACME Corp',
        address: 'Sector 5, Airoli',
        city: 'Navi Mumbai',
        state: 'Maharashtra',
        pincode: '400708',
        taxId: '27ACME1234F1Z1',
      } as any;

      const vendorRecord = {
        name: 'Global Valves Ltd',
        contactPerson: 'Suresh Patel',
        email: 'suresh@globalvalves.com',
        phone: '+91 91234 56789',
        address: 'MIDC Rabale',
        city: 'Thane',
        state: 'Maharashtra',
        pincode: '400701',
        gstin: '27AABCG9876K1Z9',
      } as any;

      const rfqItem: RFQItem = {
        id: 'rfq-2',
        rfqNumber: 'RFQ-2026-002',
        title: 'High Pressure Valves',
        category: 'Mechanical',
        sourcingMode: 'mode_2',
        status: 'Quotes Received',
        quotesCount: 3,
        targetDeliveryDate: '2026-11-01',
        deliveryLocation: 'Warehouse 4B',
        deliveryPincode: '400708',
        budget: 50000,
        createdAt: '2026-09-01T00:00:00.000Z',
        extractedEntities: [],
        quotes: [],
        chasingActive: false,
      };

      rerender(
        <PurchaseOrderModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-2026-002"
          vendorId="v-002"
          vendorName="Global Valves Ltd"
          totalAmount={25000}
          unitPrice={2500}
          leadTime={20}
          deliveryDate="2026-10-15"
          lineItems={baseLineItems}
          quote={quoteWithLines}
          rfq={rfqItem}
          buyerAccount={buyerAccount}
          vendorRecord={vendorRecord}
          onFinalized={mockOnFinalized}
        />
      );

      expect(screen.getByText('Global Valves Ltd')).toBeInTheDocument();
      expect(screen.getByText(/Gate Valve 100mm/)).toBeInTheDocument();

      // Export PDF with window.open
      const exportPdfBtn = screen.getByText(/Export PDF/);
      fireEvent.click(exportPdfBtn);
      expect(window.open).toHaveBeenCalled();
      expect(mockPrintWrite).toHaveBeenCalled();

      // Approve PO
      const validApproveBtn = screen.getByText(/APPROVE & GENERATE PRE-PURCHASE ORDER/);
      await act(async () => {
        fireEvent.click(validApproveBtn);
        await Promise.resolve();
      });

      act(() => {
        jest.advanceTimersByTime(1900);
      });

      expect(mockOnFinalized).toHaveBeenCalledWith('PO-2026-001');
      expect(mockOnClose).toHaveBeenCalled();
      jest.useRealTimers();
    });

    it('shows the PO number, issue date and seal the server returns after approval', async () => {
      jest.useFakeTimers();
      mockApprovePO.mockResolvedValueOnce({
        success: true,
        poNumber: 'PO-SERVER-9',
        issueDate: '2026-09-05',
        shaSignature: 'c'.repeat(64),
      });

      render(
        <PurchaseOrderModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-2026-088"
          vendorId="v-088"
          vendorName="Seal Vendor"
          totalAmount={1000}
          unitPrice={1000}
          leadTime={5}
          deliveryDate="2026-09-30"
          lineItems={baseLineItems}
        />
      );

      await act(async () => {
        fireEvent.click(screen.getByText(/APPROVE & GENERATE PRE-PURCHASE ORDER/));
        await Promise.resolve();
      });

      expect(screen.getByText('PRE-PURCHASE ORDER: PO-SERVER-9')).toBeInTheDocument();
      expect(screen.getByText('Issue Date: 2026-09-05')).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.modals.purchaseOrder.sealedBadge)).toBeInTheDocument();
      expect(mockShowToast).toHaveBeenCalledWith(
        'Pre-Purchase Order Finalised',
        formatString(UI_STRINGS.modals.purchaseOrder.finalisedToast, { poNumber: 'PO-SERVER-9', vendorName: 'Seal Vendor' }),
        'success'
      );

      act(() => {
        jest.advanceTimersByTime(1900);
      });
      jest.useRealTimers();
    });

    it('reports an approval that returns no PO number without inventing one', async () => {
      jest.useFakeTimers();
      mockApprovePO.mockResolvedValueOnce({ success: true });
      const mockOnFinalized = jest.fn();

      render(
        <PurchaseOrderModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-2026-089"
          vendorId="v-089"
          vendorName="Silent Vendor"
          totalAmount={1000}
          unitPrice={1000}
          leadTime={5}
          deliveryDate="2026-09-30"
          lineItems={baseLineItems}
          onFinalized={mockOnFinalized}
        />
      );

      await act(async () => {
        fireEvent.click(screen.getByText(/APPROVE & GENERATE PRE-PURCHASE ORDER/));
        await Promise.resolve();
      });

      expect(mockShowToast).toHaveBeenCalledWith(
        'Pre-Purchase Order Finalised',
        formatString(UI_STRINGS.modals.purchaseOrder.finalisedWithoutNumberToast, { vendorName: 'Silent Vendor' }),
        'success'
      );
      expect(screen.getByText(`PRE-PURCHASE ORDER: ${UI_STRINGS.modals.purchaseOrder.notIssuedYet}`)).toBeInTheDocument();

      act(() => {
        jest.advanceTimersByTime(1900);
      });
      expect(mockOnFinalized).toHaveBeenCalledWith('');
      jest.useRealTimers();
    });

    it('shows placeholders, never zero or a default party or term, for values the record does not hold', () => {
      const mockWrite = jest.fn();
      window.open = jest.fn().mockReturnValue({
        document: { open: jest.fn(), write: mockWrite, close: jest.fn() },
        focus: jest.fn(),
        print: jest.fn(),
      });

      render(
        <PurchaseOrderModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-2026-090"
          vendorId="v-090"
          vendorName="Blank Vendor"
          totalAmount={0}
          unitPrice={0}
          leadTime={0}
          deliveryDate=""
          lineItems={[{ description: '', quantity: 0, unit: '' }]}
        />
      );

      expect(screen.queryByText('₹0')).not.toBeInTheDocument();
      expect(screen.queryByText('Net 30 Days')).not.toBeInTheDocument();
      expect(screen.queryByText('Purchasing Entity')).not.toBeInTheDocument();
      expect(screen.getAllByText(UI_STRINGS.recordPlaceholders.notAvailable).length).toBeGreaterThanOrEqual(2);
      expect(screen.getAllByText('NA').length).toBeGreaterThanOrEqual(2);
      expect(screen.getAllByText(UI_STRINGS.recordPlaceholders.notRecorded).length).toBeGreaterThanOrEqual(3);

      fireEvent.click(screen.getByText(/Export PDF/));
      const html = String(mockWrite.mock.calls[0][0]);
      expect(html).not.toContain('PO-2026-');
      expect(html).not.toContain('Purchasing Entity');
      expect(html).not.toContain('₹0');
      expect(html).toContain(UI_STRINGS.modals.purchaseOrder.notIssuedYet);
    });

    it('displays grand total in words for various amounts', () => {
      const { rerender } = render(
        <PurchaseOrderModal
          isOpen={true}
          onClose={jest.fn()}
          rfqNumber="RFQ-WORDS-01"
          vendorId="v-words"
          vendorName="Words Vendor"
          totalAmount={20000000}
          unitPrice={20000000}
          quote={taxOnly(5000000)}
          leadTime={10}
          deliveryDate="2026-12-01"
          lineItems={[{ description: 'Heavy Turbine', quantity: 1, unit: 'Nos' }]}
        />
      );

      expect(screen.getByText(/Rupees Two Crore/)).toBeInTheDocument();

      rerender(
        <PurchaseOrderModal
          isOpen={true}
          onClose={jest.fn()}
          rfqNumber="RFQ-WORDS-02"
          vendorId="v-words"
          vendorName="Words Vendor"
          totalAmount={1000000000000}
          unitPrice={1000000000000}
          quote={taxOnly(100)}
          leadTime={10}
          deliveryDate="2026-12-01"
          lineItems={[{ description: 'Mega Project', quantity: 1, unit: 'Nos' }]}
        />
      );
      expect(screen.queryByText(/Rupees/)).not.toBeInTheDocument();
    });

    it('renders Discount, Final Taxable Base, GST / Taxes, and Grand Total on PO matching user example', () => {
      const mockQuoteWithDiscAndGst = {
        vendorId: 'v-po-gst',
        vendorName: 'Apex Electronics',
        unitPrice: 100,
        subtotal: 100,
        discountPercent: 20,
        discountAmount: 20,
        taxableAmount: 80,
        taxRate: 18,
        taxAmount: 14.4,
        totalPrice: 94.4,
        leadTimeDays: 5,
        warrantyYears: 1,
        paymentTerms: '30 Days Net',
        remarks: 'Standard bid',
        vendorCategory: 'Client List' as const,
        aiMatchScore: 90,
        complianceStatus: 'Fully Compliant' as const,
        lineItemQuotes: [
          {
            lineItemId: 'li-1',
            itemName: 'Laptops',
            quantity: 1,
            unitPrice: 100,
            discountPercent: 20,
            discountAmount: 20,
            taxableAmount: 80,
            taxRate: 18,
            taxAmount: 14.4,
            totalPrice: 94.4,
          },
        ],
      };

      render(
        <PurchaseOrderModal
          isOpen={true}
          onClose={jest.fn()}
          rfqNumber="RFQ-PO-GST-01"
          vendorId="v-po-gst"
          vendorName="Apex Electronics"
          totalAmount={94.4}
          unitPrice={100}
          quote={mockQuoteWithDiscAndGst}
          leadTime={5}
          deliveryDate="2026-12-01"
          lineItems={[{ description: 'Laptops', quantity: 1, unit: 'Nos', unitPrice: 100, totalPrice: 94.4 }]}
        />
      );

      expect(screen.getByText('Subtotal (Base):')).toBeInTheDocument();
      expect(screen.getAllByText('₹100').length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText('Discount (20%):')).toBeInTheDocument();
      expect(screen.getByText('-₹20')).toBeInTheDocument();
      expect(screen.getByText('Final Quote Price (Taxable Base):')).toBeInTheDocument();
      expect(screen.getByText('₹80')).toBeInTheDocument();
      expect(screen.getByText('GST / Taxes (18%):')).toBeInTheDocument();
      expect(screen.getByText('+₹14.4')).toBeInTheDocument();
      expect(screen.getByText('Grand Total:')).toBeInTheDocument();
      expect(screen.getAllByText('₹94.4').length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('MultiChannelChaserModal & WhatsAppChaserModal', () => {
    const mockOnClose = jest.fn();

    it('returns null when closed', () => {
      const { container } = render(
        <MultiChannelChaserModal
          isOpen={false}
          onClose={mockOnClose}
          rfqNumber="RFQ-2026-001"
          vendorName="Precision Hydro"
          initialChannel="whatsapp"
        />
      );
      expect(container.firstChild).toBeNull();
    });

    it('renders and dispatches chasing message with channel selection, templates, and scripts for call, whatsapp, and sms channels', () => {
      // Buyers and category managers see the call option.
      (storeModule.useApp as jest.Mock).mockReturnValue({ ...(storeModule.useApp as jest.Mock)(), currentRole: 'category_manager' });
      // Test 1: Start with call
      const { unmount: unmount1 } = render(
        <MultiChannelChaserModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-2026-001"
          vendorName="Precision Hydro"
          initialChannel="call"
        />
      );
      expect(screen.getByText(/CALL/)).toBeInTheDocument();
      const callSendBtn = screen.getByText(/Initiate AI Voice Call/);
      fireEvent.click(callSendBtn);
      expect(mockTriggerChannelChaser).toHaveBeenCalledWith(
        'RFQ-2026-001',
        'call',
        'Precision Hydro',
        expect.any(String)
      );
      unmount1();

      // Test 2: Start with whatsapp
      const { unmount: unmount2 } = render(
        <MultiChannelChaserModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-2026-001"
          vendorName="Precision Hydro"
          initialChannel="whatsapp"
        />
      );
      // Change template to technical_request and back
      const templateSelect = screen.getByRole('combobox');
      fireEvent.change(templateSelect, { target: { value: 'technical_request' } });
      fireEvent.change(templateSelect, { target: { value: 'urgent_reminder' } });

      const waSendBtn = screen.getByText(/Send WhatsApp Chaser/);
      fireEvent.click(waSendBtn);
      expect(mockTriggerChannelChaser).toHaveBeenCalledWith(
        'RFQ-2026-001',
        'whatsapp',
        'Precision Hydro',
        expect.any(String)
      );
      unmount2();

      // Test 3: Start with sms and test switching tabs and typing
      render(
        <MultiChannelChaserModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-2026-001"
          vendorName="Precision Hydro"
          initialChannel="sms"
        />
      );

      // Switch to call tab
      fireEvent.click(screen.getByText(/AI Voice Call/));
      const textareas = screen.getAllByRole('textbox');
      if (textareas.length > 0) {
        fireEvent.change(textareas[textareas.length - 1], { target: { value: 'Custom call script' } });
      }

      // Switch to WhatsApp tab
      fireEvent.click(screen.getByText(/WhatsApp Bot/));

      // Switch to SMS tab
      fireEvent.click(screen.getByText(/SMS Direct/));

      // Change phone number
      const inputs = screen.getAllByRole('textbox');
      if (inputs.length > 1) {
        fireEvent.change(inputs[1], { target: { value: '+91 98888 77777' } });
      }

      // Click Dispatch
      const dispatchBtn = screen.getByText(/Broadcast SMS Alert/);
      fireEvent.click(dispatchBtn);

      expect(mockTriggerChannelChaser).toHaveBeenCalledWith(
        'RFQ-2026-001',
        'sms',
        'Precision Hydro',
        expect.any(String)
      );
      expect(mockOnClose).toHaveBeenCalled();
    });

    it('WhatsAppChaserModal alias works identically', () => {
      render(
        <WhatsAppChaserModal
          isOpen={true}
          onClose={mockOnClose}
          rfqNumber="RFQ-2026-002"
          vendorName="Apex"
          initialChannel="whatsapp"
        />
      );
      expect(screen.getByText(/Dispatch AI Follow-Up/)).toBeInTheDocument();
      const sendBtn = screen.getByText(/Send WhatsApp Chaser/);
      fireEvent.click(sendBtn);
      expect(mockTriggerChannelChaser).toHaveBeenCalledWith(
        'RFQ-2026-002',
        'whatsapp',
        'Apex',
        expect.any(String)
      );
    });
  });

  describe('MultiChannelChaserModal quotation link and templates', () => {
    const mockOnCloseChaser = jest.fn();

    it('links the urgent message to the vendor quotation form on this origin, with no guessed domain or deadline', () => {
      render(
        <MultiChannelChaserModal
          isOpen={true}
          onClose={mockOnCloseChaser}
          rfqNumber="RFQ-2026-001"
          vendorName="Apex Industrial"
          initialChannel="whatsapp"
        />
      );

      const quotationLink = `${window.location.origin}${VENDOR_QUOTATION_ROUTE}?rfq=RFQ-2026-001`;
      expect(
        screen.getByText(
          formatString(UI_STRINGS.modals.chaser.urgentReminderWithLink, {
            vendorName: 'Apex Industrial',
            rfqNumber: 'RFQ-2026-001',
            quotationLink,
          })
        )
      ).toBeInTheDocument();
      expect(screen.queryByText(/portal\.procucev\.com/)).not.toBeInTheDocument();
      expect(screen.queryByText(/within 24 hours/)).not.toBeInTheDocument();
    });

    it('switches between the urgent and technical templates', () => {
      render(
        <MultiChannelChaserModal
          isOpen={true}
          onClose={mockOnCloseChaser}
          rfqNumber="RFQ-2026-002"
          vendorName="Beta Tools"
          initialChannel="sms"
        />
      );

      const templateSelect = screen.getByRole('combobox');
      fireEvent.change(templateSelect, { target: { value: 'technical_request' } });
      expect(
        screen.getByText(formatString(UI_STRINGS.modals.chaser.technicalRequestTemplate, { rfqNumber: 'RFQ-2026-002' }))
      ).toBeInTheDocument();

      fireEvent.change(templateSelect, { target: { value: 'urgent_reminder' } });
      expect(
        screen.getByText(
          formatString(UI_STRINGS.modals.chaser.urgentReminderWithLink, {
            vendorName: 'Beta Tools',
            rfqNumber: 'RFQ-2026-002',
            quotationLink: `${window.location.origin}${VENDOR_QUOTATION_ROUTE}?rfq=RFQ-2026-002`,
          })
        )
      ).toBeInTheDocument();
    });

    it('shows the AI voice script without an invented 4:00 PM deadline', () => {
      // Buyers and category managers see the call option.
      (storeModule.useApp as jest.Mock).mockReturnValue({ ...(storeModule.useApp as jest.Mock)(), currentRole: 'category_manager' });
      render(
        <MultiChannelChaserModal
          isOpen={true}
          onClose={mockOnCloseChaser}
          rfqNumber="RFQ-2026-003"
          vendorName="Gamma Pumps"
          initialChannel="call"
        />
      );

      expect(
        screen.getByDisplayValue(formatString(UI_STRINGS.modals.chaser.callScript, { rfqNumber: 'RFQ-2026-003' }))
      ).toBeInTheDocument();
      expect(screen.queryByDisplayValue(/4:00 PM/)).not.toBeInTheDocument();
    });
  });

  describe('RFQFollowUpDeepDiveModal rows with no outreach record', () => {
    const rfqWithoutOutreach = {
      id: 'rfq-quiet',
      rfqNumber: 'RFQ-2026-004',
      title: 'Quiet RFQ',
      category: 'Mechanical',
      sourcingMode: 'mode_1',
      status: 'Quotes Pending',
      quotesCount: 0,
      createdAt: '2026-08-29',
      assignedVendors: [{ id: 'av-quiet', name: 'Quiet Vendor', contactPerson: '', phone: '' }],
    } as unknown as RFQItem;

    it('marks every channel not dispatched/pending/queued and invents no attempt count, escalation or statistic', () => {
      render(<RFQFollowUpDeepDiveModal isOpen={true} onClose={jest.fn()} rfq={rfqWithoutOutreach} />);

      expect(screen.getByTestId('followup-excel-table')).toBeInTheDocument();
      expect(screen.getByText('PENDING')).toBeInTheDocument();
      expect(screen.getByText('NOT DISPATCHED')).toBeInTheDocument();
      expect(screen.getByText('QUEUED')).toBeInTheDocument();
      expect(screen.getByText('PENDING 24H')).toBeInTheDocument();
      expect(screen.getByText(/Target Delivery: Not recorded/)).toBeInTheDocument();
      expect(screen.queryByText(/Attempt #/)).not.toBeInTheDocument();
      expect(screen.queryByText('0 / 0')).not.toBeInTheDocument();
      // The stat cards and tab counts read "Not available" where the server sent no count.
      expect(screen.getAllByText(new RegExp(UI_STRINGS.recordPlaceholders.notAvailable)).length).toBeGreaterThan(0);
      // 2026-08-29 is 05:30 IST (before 9 AM), so AI call starts at 09:00 AM and completes at 03:00 pm IST.
      expect(screen.getByTestId('next-follow-up-call')).toHaveTextContent(
        `${UI_STRINGS.modals.followUp.nextFollowUpLabel} 29 Aug 2026, 03:00 pm IST`
      );
    });
  });

  describe('VendorEvaluationSummaryModal recorded and unrecorded values', () => {
    it('shows placeholders for unrecorded scores and remarks and checks only documents that are verified', () => {
      const record = {
        vendorName: 'Check Vendor',
        category: 'Electrical',
        submissionDate: '2026-08-30',
        overallScore: 80,
        status: 'PREFERRED ENTERPRISE SUPPLIER',
        systemAction: 'Review',
        moduleScores: {
          commercial: { score: 20, weightedScore: 20, maxScore: 25, weight: 25 },
        },
        documents: [
          { id: 'd-1', name: 'Verified Cert.pdf', status: 'Verified', verified: true },
          { id: 'd-2', name: 'Pending Cert.pdf', status: 'Pending Review', verified: false },
        ],
      } as unknown as VendorEvaluationRecord;

      render(<VendorEvaluationSummaryModal isOpen={true} onClose={jest.fn()} record={record} />);

      expect(screen.getByText('20 / 25 pts')).toBeInTheDocument();
      expect(screen.getAllByText(UI_STRINGS.recordPlaceholders.notEvaluated)).toHaveLength(5);
      expect(screen.getAllByText(UI_STRINGS.recordPlaceholders.notRecorded)).toHaveLength(6);
      expect(screen.getByText(UI_STRINGS.modals.evaluation.documentsHeading)).toBeInTheDocument();
      expect(screen.queryByText('Verified Statutory PDFs & Certifications')).not.toBeInTheDocument();
      expect(screen.getByText('✓ Verified')).toBeInTheDocument();
      expect(screen.getByText('Pending Review')).toBeInTheDocument();
      expect(screen.queryByText('✓ Pending Review')).not.toBeInTheDocument();
    });

    it('shows not-evaluated in place of an overall score the record does not hold', () => {
      const record = {
        vendorName: 'Unscored Vendor',
        category: 'Electrical',
        submissionDate: '2026-08-30',
        status: 'REGISTERED / NOT EVALUATED',
        systemAction: 'Review',
      } as unknown as VendorEvaluationRecord;

      render(<VendorEvaluationSummaryModal isOpen={true} onClose={jest.fn()} record={record} />);

      // The overall score plus the six module scores.
      expect(screen.getAllByText(UI_STRINGS.recordPlaceholders.notEvaluated)).toHaveLength(7);
      expect(screen.queryByText(/%$/)).not.toBeInTheDocument();
    });
  });

  describe('RFQFollowUpDeepDiveModal', () => {
    const mockOnClose = jest.fn();
    const sampleRfq: RFQItem = {
      id: 'rfq-1',
      rfqNumber: 'RFQ-2026-001',
      title: 'Centrifugal Slurry Pumps',
      category: 'Mechanical',
      createdAt: '2026-08-29',
      targetDeliveryDate: '2026-09-20',
      status: 'Quotes Pending',
      sourcingMode: 'mode_1',
      quotesCount: 2,
      budget: 500000,
      extractedEntities: [],
      quotes: [],
      chasingActive: true,
      followUpData: {
        totalTargetVendors: 6,
        respondedVendors: 2,
        pendingVendors: 4,
        nextScheduledChaser: 'Today 04:00 PM',
        channelStats: {
          whatsappDelivered: 6,
          whatsappRead: 3,
          callsConnected: 3,
          smsSent: 6,
        },
        callStats: { connected: 3, total: 6, avgDuration: '1m 45s' },
        whatsappStats: { read: 3, total: 6, responseRate: '50%' },
        smsStats: { delivered: 6, total: 6 },
        emailStats: { opened: 3, total: 6 },
        vendors: [
          {
            vendorId: 'v-001',
            vendorName: 'Apex Industrial Dynamics Pvt Ltd',
            phone: '+91 98201 44820',
            contactPerson: 'Rajesh Nair',
            call: { status: 'completed', lastAttempt: '2h ago', duration: '1m 45s', transcriptSnippet: 'Vendor agreed to submit by 5 PM.', summary: 'Call connected' },
            whatsapp: { status: 'replied', lastAttempt: '1h ago', messagePreview: 'Quote uploaded', linkClicked: true },
            sms: { status: 'delivered', lastAttempt: '3h ago', deliveryReport: 'DELIVRD-AIRTEL' },
            email24h: { is24hReminderSent: true, lastAttempt: '1h ago' },
            overallStatus: 'Responded',
            lastInteraction: '1h ago',
            attemptsCount: 3,
            bidStatus: 'Submitted',
          },
          {
            vendorId: 'v-002',
            vendorName: 'Precision Hydro Pumps',
            phone: '+91 98201 44999',
            contactPerson: 'Karan Sharma',
            call: { status: 'connected', lastAttempt: '4h ago', duration: '30s' },
            whatsapp: { status: 'read', lastAttempt: '2h ago', linkClicked: false },
            sms: { status: 'clicked', lastAttempt: '4h ago' },
            email24h: { is24hReminderSent: false, lastAttempt: '2h ago' },
            overallStatus: 'Responded',
            lastInteraction: '2h ago',
            attemptsCount: 2,
            bidStatus: 'In Review',
          },
          {
            vendorId: 'v-003',
            vendorName: 'FlowTech Systems',
            phone: '+91 98201 44111',
            contactPerson: 'Sunil Rao',
            call: { status: 'voicemail', lastAttempt: '5h ago' },
            whatsapp: { status: 'delivered', lastAttempt: '3h ago' },
            sms: { status: 'sent', lastAttempt: '5h ago' },
            email24h: { is24hReminderSent: false },
            overallStatus: 'Pending',
            lastInteraction: '3h ago',
            attemptsCount: 1,
            bidStatus: 'Pending',
          },
          {
            vendorId: 'v-004',
            vendorName: 'Sterling Valves & Pipes',
            phone: '+91 98201 44222',
            contactPerson: 'Priya Mehra',
            call: { status: 'scheduled', lastAttempt: '6h ago' },
            whatsapp: { status: 'pending', lastAttempt: '4h ago' },
            sms: { status: 'queued', lastAttempt: '6h ago' },
            email24h: { is24hReminderSent: false },
            overallStatus: 'Pending',
            lastInteraction: '4h ago',
            attemptsCount: 1,
            bidStatus: 'Pending',
          },
          {
            vendorId: 'v-005',
            vendorName: 'Delta Turbo Equipments',
            phone: '+91 98201 44333',
            contactPerson: 'Anil Sen',
            call: { status: 'failed', lastAttempt: '7h ago' },
            whatsapp: { status: 'failed', lastAttempt: '5h ago' },
            sms: { status: 'failed', lastAttempt: '7h ago' },
            email24h: { is24hReminderSent: false },
            overallStatus: 'Pending',
            lastInteraction: '5h ago',
            attemptsCount: 1,
            bidStatus: 'Pending',
          },
          {
            vendorId: 'v-006',
            vendorName: 'Unknown Dynamics',
            phone: '+91 98201 44444',
            contactPerson: 'Ramesh Gupta',
            call: { status: 'other_call_status', lastAttempt: '8h ago' },
            whatsapp: { status: 'other_wa_status', lastAttempt: '6h ago' },
            sms: { status: 'other_sms_status', lastAttempt: '8h ago' },
            email24h: { is24hReminderSent: false },
            overallStatus: 'Pending',
            lastInteraction: '6h ago',
            attemptsCount: 1,
            bidStatus: 'Pending',
          },
        ],
      } as any,
    };

    it('returns null when closed or rfq is null', () => {
      const { container } = render(
        <RFQFollowUpDeepDiveModal isOpen={false} onClose={mockOnClose} rfq={null} />
      );
      expect(container.firstChild).toBeNull();
    });

    it('renders deep dive modal with all badge variants and channel filter tabs and sub-modals', () => {
      render(
        <RFQFollowUpDeepDiveModal isOpen={true} onClose={mockOnClose} rfq={sampleRfq} />
      );

      expect(screen.getByText('Vendor Follow-Up Details')).toBeInTheDocument();
      expect(screen.getByText('Apex Industrial Dynamics Pvt Ltd')).toBeInTheDocument();
      expect(screen.getByText('Precision Hydro Pumps')).toBeInTheDocument();

      // Enforce confidentiality: vendor company name only; personal contact names and mobile numbers are hidden
      expect(screen.queryByText('+91 98201 44999')).not.toBeInTheDocument();
      expect(screen.queryByText('Karan Sharma')).not.toBeInTheDocument();
      expect(screen.queryByText(/Contact:/i)).not.toBeInTheDocument();

      // Test all channel filter tabs using button role
      const tabButtons = screen.getAllByRole('button');
      const callTab = tabButtons.find((b) => b.textContent?.includes('Calls ('));
      if (callTab) fireEvent.click(callTab);

      const waTab = tabButtons.find((b) => b.textContent?.includes('WhatsApp ('));
      if (waTab) fireEvent.click(waTab);

      const smsTab = tabButtons.find((b) => b.textContent?.includes('SMS ('));
      if (smsTab) fireEvent.click(smsTab);

      const allTab = tabButtons.find((b) => b.textContent?.includes('All Channels ('));
      if (allTab) fireEvent.click(allTab);

      // No role is signed in here, so the manual Call button is hidden (buyers and category managers only).
      expect(screen.queryByRole('button', { name: /^Call$/ })).not.toBeInTheDocument();
      const callTextElements = screen.queryAllByRole('button', { name: /^Call$/ });
      if (callTextElements.length > 0) {
        fireEvent.click(callTextElements[0]);
        expect(screen.getByText(/Dispatch AI Follow-Up/)).toBeInTheDocument();
        expect(screen.getByText('Target Vendor')).toBeInTheDocument();
        expect(screen.queryByText('Target Vendor & Phone Number')).not.toBeInTheDocument();
        fireEvent.click(screen.getByText('Cancel'));
      }

      // Click on vendor WhatsApp button
      const waTextElements = screen.getAllByText('WhatsApp');
      if (waTextElements.length > 0) {
        fireEvent.click(waTextElements[0]);
        expect(screen.getByText(/Dispatch AI Follow-Up/)).toBeInTheDocument();
        fireEvent.click(screen.getByText('Cancel'));
      }

      // Click on vendor SMS button
      const smsTextElements = screen.getAllByText('SMS');
      if (smsTextElements.length > 0) {
        fireEvent.click(smsTextElements[0]);
        expect(screen.getByText(/Dispatch AI Follow-Up/)).toBeInTheDocument();
        fireEvent.click(screen.getByText('Cancel'));
      }

      // Close Deep Dive
      fireEvent.click(screen.getByText('Close Vendor Follow-Up Details'));
      expect(mockOnClose).toHaveBeenCalled();
    });

    it('renders fallback when followUp is null or vendors list is empty', () => {
      const emptyRfq: RFQItem = {
        ...sampleRfq,
        followUpData: {
          ...sampleRfq.followUpData,
          vendors: [],
        } as any,
      };

      const { unmount } = render(
        <RFQFollowUpDeepDiveModal isOpen={true} onClose={mockOnClose} rfq={emptyRfq} />
      );
      expect(screen.getByText('No vendors found for this channel filter.')).toBeInTheDocument();
      unmount();

      const nullFollowUpRfq: RFQItem = {
        ...sampleRfq,
        followUpData: undefined,
        assignedVendors: [
          { id: 'av-1', name: 'Assigned Vendor 1', contactPerson: 'Bob', phone: '+91 99999 22222' },
        ],
      };
      const { unmount: unmountNull } = render(
        <RFQFollowUpDeepDiveModal isOpen={true} onClose={mockOnClose} rfq={nullFollowUpRfq} />
      );
      // The next follow-up times come from the RFQ creation time, so they show even without follow-up data.
      expect(screen.getByTestId('next-follow-up-call')).toHaveTextContent(
        `${UI_STRINGS.modals.followUp.nextFollowUpLabel} 29 Aug 2026, 03:00 pm IST`
      );
      expect(screen.queryByText('Today 03:00 PM')).not.toBeInTheDocument();
      expect(screen.getByText('Assigned Vendor 1')).toBeInTheDocument();
      unmountNull();
    });

    it('shows the next follow-up for each channel, counted from the RFQ creation time', () => {
      render(<RFQFollowUpDeepDiveModal isOpen={true} onClose={mockOnClose} rfq={sampleRfq} />);

      // sampleRfq is created on 2026-08-29 at 05:30 IST, before the business window opens at 09:00.
      expect(screen.getByTestId('next-follow-up-call')).toHaveTextContent(
        /(Next follow-up:|Triggered:) 29 Aug 2026, 03:00 pm IST/
      );
      expect(screen.getByTestId('next-follow-up-whatsapp')).toHaveTextContent(
        /(Next follow-up:|Triggered:) 29 Aug 2026, 09:00 pm IST/
      );
      expect(screen.getByTestId('next-follow-up-sms')).toHaveTextContent(
        /(Next follow-up:|Sent at:) 29 Aug 2026, 05:35 am IST/
      );
      expect(screen.getByTestId('next-follow-up-email')).toHaveTextContent(
        /(Next follow-up:|Triggered:) 30 Aug 2026, 05:30 am IST/
      );
      // Only the AI call and WhatsApp times count 9 AM - 9 PM IST business hours.
      expect(screen.getAllByText(UI_STRINGS.modals.followUp.businessHoursNote)).toHaveLength(2);
    });

    it('shows the not-recorded placeholder on every channel when the RFQ creation time is unreadable', () => {
      render(<RFQFollowUpDeepDiveModal isOpen={true} onClose={mockOnClose} rfq={{ ...sampleRfq, createdAt: '' }} />);

      for (const channel of ['call', 'whatsapp', 'sms', 'email']) {
        expect(screen.getByTestId(`next-follow-up-${channel}`)).toHaveTextContent(
          new RegExp(`(Next follow-up:|Triggered:|Sent at:) ${UI_STRINGS.recordPlaceholders.notRecorded}`)
        );
      }
    });
  });

  describe('VendorSurveyModal', () => {
    const mockOnClose = jest.fn();

    it('returns null when closed', () => {
      const { container } = render(<VendorSurveyModal isOpen={false} onClose={mockOnClose} />);
      expect(container.firstChild).toBeNull();
    });

    it('states that no survey is connected, offers no dispatch action and sends nothing', () => {
      const { unmount } = render(<VendorSurveyModal isOpen={true} onClose={mockOnClose} />);
      expect(screen.getByText('Mode 3 AI Vendor Survey')).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.vendorSurvey.notConnected)).toBeInTheDocument();
      expect(screen.queryByText(/Execute Mode 3 Survey/)).not.toBeInTheDocument();
      expect(screen.queryByText(/24/)).not.toBeInTheDocument();
      expect(mockShowToast).not.toHaveBeenCalled();

      fireEvent.click(screen.getByText(UI_STRINGS.vendorSurvey.closeButton));
      expect(mockOnClose).toHaveBeenCalled();
      unmount();

      // Test top X button
      render(<VendorSurveyModal isOpen={true} onClose={mockOnClose} />);
      const topX = screen.getAllByRole('button')[0];
      fireEvent.click(topX);
      expect(mockOnClose).toHaveBeenCalledTimes(2);
    });
  });

  describe('VendorEvaluationSummaryModal', () => {
    const mockOnClose = jest.fn();
    const sampleRecord: VendorEvaluationRecord = {
      id: 'eval-1',
      vendorId: 'v-001',
      vendorName: 'Apex Industrial Dynamics Pvt Ltd',
      contactPerson: 'Rajesh Nair',
      email: 'rajesh@apexindustrial.in',
      phone: '+91 98201 44820',
      category: 'Engineering Spares - Mechanical',
      submissionDate: '2026-08-29',
      status: 'PREFERRED ENTERPRISE SUPPLIER',
      overallScore: 92.4,
      systemAction: 'Auto-Promoted to Preferred Tier',
      capaRequired: false,
      capaNotes: 'None required.',
      questionBreakdown: [
        {
          refId: 'Q1',
          pillarId: 'M1',
          pillarName: 'Commercial Competitiveness',
          criteria: 'Pricing consistency',
          attachmentName: 'RateCard.pdf',
          attachmentVerified: true,
          score: 95,
          weightedScore: 23.75,
          remarks: 'Within benchmark',
        },
      ],
      moduleScores: {
        commercial: { score: 92, weightedScore: 23.0, maxScore: 25, weight: 25, remarks: 'Fair price' },
        technical: { score: 90, weightedScore: 13.5, maxScore: 15, weight: 15, remarks: 'High tech' },
        quality: { score: 94, weightedScore: 18.8, maxScore: 20, weight: 20, remarks: 'High quality' },
        delivery: { score: 93, weightedScore: 18.6, maxScore: 20, weight: 20, remarks: 'Fast delivery' },
        financial: { score: 80, weightedScore: 8.0, maxScore: 10, weight: 10, remarks: 'Solid finances' },
        governance: { score: 94, weightedScore: 9.4, maxScore: 10, weight: 10, remarks: 'Compliant' },
      },
      documents: [
        { id: 'doc-1', name: 'ISO 9001 Certificate.pdf', type: 'Quality Certification', uploadDate: '2026-08-29', verified: true, status: 'Verified' },
        { id: 'doc-2', name: 'GST Certificate.pdf', type: 'Tax ID', uploadDate: '2026-08-29', verified: false, status: 'Pending Review' },
      ],
    };

    it('returns null when closed or record is null', () => {
      const { container } = render(
        <VendorEvaluationSummaryModal isOpen={false} onClose={mockOnClose} record={null} />
      );
      expect(container.firstChild).toBeNull();
    });

    it('renders evaluation summary report from props and handles download report and close', () => {
      render(
        <VendorEvaluationSummaryModal isOpen={true} onClose={mockOnClose} record={sampleRecord} />
      );

      expect(screen.getByText('Mode 3 Vendor Evaluation Summary Report')).toBeInTheDocument();
      expect(screen.getByText('Apex Industrial Dynamics Pvt Ltd')).toBeInTheDocument();
      expect(screen.getByText('92.4%')).toBeInTheDocument();

      // Download PDF button
      const downloadBtn = screen.getByText(/Download Report \(PDF\)/);
      fireEvent.click(downloadBtn);
      expect(mockOnClose).toHaveBeenCalled();
    });

    it('renders evaluation summary report with conditional and disqualified statuses and store selectedVendorEvaluation fallback', () => {
      const conditionalRecord: VendorEvaluationRecord = {
        ...sampleRecord,
        status: 'CONDITIONAL / UNDER REVIEW',
        overallScore: 68.5,
        capaRequired: true,
      };

      const { unmount } = render(
        <VendorEvaluationSummaryModal isOpen={true} onClose={mockOnClose} record={conditionalRecord} />
      );
      expect(screen.getByText('CONDITIONAL / UNDER REVIEW')).toBeInTheDocument();
      unmount();

      const disqualifiedRecord: VendorEvaluationRecord = {
        ...sampleRecord,
        status: 'DISQUALIFIED SUPPLIER',
        overallScore: 42.0,
        capaRequired: false,
      };

      const { unmount: unmount2 } = render(
        <VendorEvaluationSummaryModal isOpen={true} onClose={mockOnClose} record={disqualifiedRecord} />
      );
      expect(screen.getByText('DISQUALIFIED SUPPLIER')).toBeInTheDocument();
      unmount2();

      // Test fallback when moduleScores and documents are missing
      const minimalRecord = {
        vendorName: 'Minimal Vendor Ltd',
        category: 'Mechanical',
        submissionDate: '2026-08-29',
        overallScore: 75,
        status: 'PREFERRED ENTERPRISE SUPPLIER',
        systemAction: 'Review',
      };

      const { unmount: unmount3 } = render(
        <VendorEvaluationSummaryModal isOpen={true} onClose={mockOnClose} record={minimalRecord} />
      );
      expect(screen.getByText('Minimal Vendor Ltd')).toBeInTheDocument();
      // Each module with no recorded score shows the not-evaluated placeholder, never a substitute number.
      expect(screen.getAllByText(UI_STRINGS.recordPlaceholders.notEvaluated)).toHaveLength(6);
      expect(screen.queryByText('24 / 25 pts')).not.toBeInTheDocument();
      unmount3();

      (storeModule.useApp as jest.Mock).mockReturnValue({
        selectedVendorEvaluation: sampleRecord,
      });

      render(
        <VendorEvaluationSummaryModal isOpen={true} onClose={mockOnClose} />
      );

      expect(screen.getByText('Mode 3 Vendor Evaluation Summary Report')).toBeInTheDocument();
      expect(screen.getByText('Apex Industrial Dynamics Pvt Ltd')).toBeInTheDocument();
    });
  });

  describe('ActivePipelineModal', () => {
    const mockOnClose = jest.fn();
    const mockOnOpenDeepDive = jest.fn();
    const mockOnNavigateToMatrix = jest.fn();

    const sampleRfqs: RFQItem[] = [
      {
        id: 'rfq-1',
        rfqNumber: 'RFQ-2026-001',
        title: 'Industrial Centrifugal Pumps',
        category: 'Mechanical',
        sourcingMode: 'mode_1',
        status: 'In Evaluation',
        quotesCount: 3,
        targetDeliveryDate: '2026-09-30',
        budget: 450000,
        createdAt: '2026-08-20',
        extractedEntities: [],
        quotes: [],
        chasingActive: true,
        source: 'email_gateway',
      },
      {
        id: 'rfq-2',
        rfqNumber: 'RFQ-2026-002',
        title: 'High Pressure Titanium Valves',
        category: 'Piping',
        sourcingMode: 'mode_2',
        status: 'AI Recommended',
        quotesCount: 2,
        targetDeliveryDate: '2026-10-15',
        budget: 250000,
        createdAt: '2026-08-22',
        extractedEntities: [],
        quotes: [],
        chasingActive: false,
        source: 'manual_entry',
      },
    ];

    it('returns null when closed', () => {
      const { container } = render(
        <ActivePipelineModal
          isOpen={false}
          onClose={mockOnClose}
          rfqs={sampleRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
          onNavigateToMatrix={mockOnNavigateToMatrix}
        />
      );
      expect(container.firstChild).toBeNull();
    });

    it('renders list of active RFQs, filters, and handles actions', () => {
      render(
        <ActivePipelineModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={sampleRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
          onNavigateToMatrix={mockOnNavigateToMatrix}
        />
      );

      expect(screen.getByText('Active Procurement Pipeline')).toBeInTheDocument();
      expect(screen.getByText('Industrial Centrifugal Pumps')).toBeInTheDocument();
      expect(screen.getByText('High Pressure Titanium Valves')).toBeInTheDocument();

      // Filter by search input
      const searchInput = screen.getByPlaceholderText(/Search by RFQ number, title, category, or status/i);
      fireEvent.change(searchInput, { target: { value: 'Mechanical' } });
      expect(screen.getByText('Industrial Centrifugal Pumps')).toBeInTheDocument();

      fireEvent.change(searchInput, { target: { value: 'email_gateway' } });
      expect(screen.getByText('Industrial Centrifugal Pumps')).toBeInTheDocument();

      fireEvent.change(searchInput, { target: { value: 'In Evaluation' } });
      expect(screen.getByText('Industrial Centrifugal Pumps')).toBeInTheDocument();

      fireEvent.change(searchInput, { target: { value: 'ZZZNoMatch' } });
      expect(screen.getByText('No matching requisitions found')).toBeInTheDocument();

      // Reset search
      fireEvent.change(searchInput, { target: { value: '' } });

      // Trigger View Quotes action
      const quoteBtns = screen.getAllByTitle('View Quotes');
      fireEvent.click(quoteBtns[0]);
      expect(mockOnNavigateToMatrix).toHaveBeenCalledWith(sampleRfqs[0]);
      expect(mockOnClose).toHaveBeenCalled();
    });
  });

  describe('IntakeSourcesModal', () => {
    const mockOnClose = jest.fn();
    const mockOnOpenDeepDive = jest.fn();

    const sampleRfqs: RFQItem[] = [
      {
        id: 'rfq-1',
        rfqNumber: 'RFQ-2026-001',
        title: 'Industrial Centrifugal Pumps',
        category: 'Mechanical',
        sourcingMode: 'mode_1',
        status: 'In Evaluation',
        quotesCount: 3,
        targetDeliveryDate: '2026-09-30',
        budget: 450000,
        createdAt: '2026-08-20',
        extractedEntities: [],
        quotes: [],
        chasingActive: true,
        source: 'email_gateway',
        sourceEmail: 'rfqs@client.com',
      },
      {
        id: 'rfq-2',
        rfqNumber: 'RFQ-2026-002',
        title: 'High Pressure Titanium Valves',
        category: 'Piping',
        sourcingMode: 'mode_2',
        status: 'AI Recommended',
        quotesCount: 2,
        targetDeliveryDate: '2026-10-15',
        budget: 250000,
        createdAt: '2026-08-22',
        extractedEntities: [],
        quotes: [],
        chasingActive: false,
        source: 'manual_entry',
      },
      {
        id: 'rfq-3',
        rfqNumber: 'RFQ-2026-003',
        title: 'Uploaded BOQ Sheet',
        category: 'Electrical',
        sourcingMode: 'mode_1',
        status: 'Parsing',
        quotesCount: 0,
        targetDeliveryDate: '2026-10-20',
        budget: 100000,
        createdAt: '2026-08-23',
        extractedEntities: [],
        quotes: [],
        chasingActive: false,
        source: 'web_portal',
        sourceFileName: 'electrical_boq.pdf',
      },
    ];

    it('returns null when closed', () => {
      const { container } = render(
        <IntakeSourcesModal
          isOpen={false}
          onClose={mockOnClose}
          rfqs={sampleRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
        />
      );
      expect(container.firstChild).toBeNull();
    });

    it('renders intake source breakdown and channel filtering', () => {
      render(
        <IntakeSourcesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={sampleRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
        />
      );

      expect(screen.getByText('Requisitions by Intake Source')).toBeInTheDocument();
      expect(screen.getByText(/Autonomous Ingestion · Auto-circulated/i)).toBeInTheDocument();

      // Click card for Email Gateway
      const emailCard = screen.getByText(/Autonomous Ingestion · Auto-circulated/i);
      fireEvent.click(emailCard);
      expect(screen.getByText('Industrial Centrifugal Pumps')).toBeInTheDocument();

      // Click card for Web Portal
      const webPortalCard = screen.getByText(/Web Portal BOQ PDF\/Excel Ingest/i);
      fireEvent.click(webPortalCard);
      expect(screen.getByText('Uploaded BOQ Sheet')).toBeInTheDocument();

      // Click card for Manual RFQ
      const manualCard = screen.getByText(/Parametric Line-Item Entry Form/i);
      fireEvent.click(manualCard);
      expect(screen.getByText('High Pressure Titanium Valves')).toBeInTheDocument();

      // Click tab buttons
      const emailTab = screen.getByRole('button', { name: /via Email Upload \(/i });
      fireEvent.click(emailTab);

      const webTab = screen.getByRole('button', { name: /AI RFQ Create \(/i });
      fireEvent.click(webTab);

      const manualTab = screen.getByRole('button', { name: /Manual RFQ \(/i });
      fireEvent.click(manualTab);

      // Click All Channels tab
      const allChannelsBtn = screen.getByRole('button', { name: /All Channels/i });
      fireEvent.click(allChannelsBtn);

      // Search filtering by filename
      const searchInput = screen.getByPlaceholderText(/Filter by origin or title/i);
      fireEvent.change(searchInput, { target: { value: 'electrical_boq.pdf' } });
      expect(screen.getByText('Uploaded BOQ Sheet')).toBeInTheDocument();

      // Search filtering by email
      fireEvent.change(searchInput, { target: { value: 'rfqs@client.com' } });
      expect(screen.getByText('Industrial Centrifugal Pumps')).toBeInTheDocument();

      // View Quotes button click (fallback to onOpenDeepDive)
      const viewQuotesBtns = screen.getAllByTitle('View Quotes');
      if (viewQuotesBtns.length > 0) {
        fireEvent.click(viewQuotesBtns[0]);
        expect(mockOnOpenDeepDive).toHaveBeenCalled();
        expect(mockOnClose).toHaveBeenCalled();
      }
    });

    it('renders and handles onNavigateToMatrix when provided', () => {
      const mockOnNavigateToMatrix = jest.fn();
      render(
        <IntakeSourcesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={sampleRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
          onNavigateToMatrix={mockOnNavigateToMatrix}
        />
      );

      const viewQuotesBtns = screen.getAllByTitle('View Quotes');
      if (viewQuotesBtns.length > 0) {
        fireEvent.click(viewQuotesBtns[0]);
        expect(mockOnNavigateToMatrix).toHaveBeenCalled();
        expect(mockOnClose).toHaveBeenCalled();
      }
    });

    it('renders empty state when no rfqs match', () => {
      render(
        <IntakeSourcesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={[]}
          onOpenDeepDive={mockOnOpenDeepDive}
        />
      );
      expect(screen.getByText('No requisitions from this intake source')).toBeInTheDocument();
    });
  });

  describe('SupplierQuotesModal', () => {
    const mockOnClose = jest.fn();
    const mockOnNavigateToMatrix = jest.fn();
    const mockOnOpenDeepDive = jest.fn();

    const sampleRfqs: RFQItem[] = [
      {
        id: 'rfq-1',
        rfqNumber: 'RFQ-2026-001',
        title: 'Industrial Centrifugal Pumps',
        category: 'Mechanical',
        sourcingMode: 'mode_1',
        status: 'In Evaluation',
        quotesCount: 1,
        targetDeliveryDate: '2026-09-30',
        budget: 450000,
        createdAt: '2026-08-20',
        extractedEntities: [],
        quotes: [
          {
            vendorId: 'v-01',
            vendorName: 'Apex Fluid Dynamics',
            vendorCategory: 'Client List',
            unitPrice: 420000,
            totalPrice: 420000,
            leadTimeDays: 14,
            aiMatchScore: 94,
            isBestPrice: true,
            warrantyYears: 2,
            complianceStatus: 'Fully Compliant',
            paymentTerms: '30 Days Net',
            remarks: 'Standard delivery',
          },
          {
            vendorId: 'v-02',
            vendorName: 'Global Valves Ltd',
            vendorCategory: 'Procucev Network',
            unitPrice: 435000,
            totalPrice: 435000,
            leadTimeDays: 20,
            aiMatchScore: 88,
            isBestPrice: false,
            warrantyYears: 1,
            complianceStatus: 'Minor Exception',
            paymentTerms: '45 Days Net',
            remarks: 'Alternative seal material',
          },
          {
            vendorId: 'v-03',
            vendorName: 'Precision Dynamics',
            vendorCategory: 'Procucev - AI Rec',
            unitPrice: 450000,
            totalPrice: 450000,
            leadTimeDays: 25,
            aiMatchScore: 82,
            isBestPrice: false,
            warrantyYears: 1,
            complianceStatus: 'Pending Review' as any,
            paymentTerms: '30 Days Net',
            remarks: 'Pending test reports',
          },
        ],
        chasingActive: true,
      },
      {
        id: 'rfq-2',
        rfqNumber: 'RFQ-2026-002',
        title: 'Titanium Valves',
        category: 'Piping',
        sourcingMode: 'mode_1',
        status: 'Quotes Pending',
        quotesCount: 0,
        targetDeliveryDate: '2026-09-30',
        budget: 0,
        createdAt: '2026-08-20',
        extractedEntities: [],
        quotes: [],
        followUpData: {
          rfqNumber: 'RFQ-2026-002',
          totalInvited: 2,
          respondedCount: 1,
          autoChasingEnabled: true,
          callStats: { total: 2, connected: 1, avgDuration: '2m' },
          whatsappStats: { total: 2, delivered: 2, read: 1, replied: 1 },
          smsStats: { total: 2, delivered: 2, clicked: 1 },
          vendors: [],
        },
        chasingActive: true,
      },
    ];

    it('returns null when closed', () => {
      const { container } = render(
        <SupplierQuotesModal
          isOpen={false}
          onClose={mockOnClose}
          rfqs={sampleRfqs}
          onNavigateToMatrix={mockOnNavigateToMatrix}
          onOpenDeepDive={mockOnOpenDeepDive}
        />
      );
      expect(container.firstChild).toBeNull();
    });

    it('renders supplier quotes, handles search filtering, view quotes button and matrix navigation', () => {
      render(
        <SupplierQuotesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={sampleRfqs}
          onNavigateToMatrix={mockOnNavigateToMatrix}
          onOpenDeepDive={mockOnOpenDeepDive}
        />
      );

      expect(screen.getByText('Supplier Quotes & Evaluation Matrix')).toBeInTheDocument();
      expect(screen.getAllByText('Apex Fluid Dynamics').length).toBeGreaterThan(0);
      expect(screen.getAllByText(/Lowest Quoted Price/i).length).toBeGreaterThan(0);
      expect(screen.getByText(/Minor Exception/i)).toBeInTheDocument();
      expect(screen.getByText(/Pending Review/i)).toBeInTheDocument();

      // Search by vendor name
      const searchInput = screen.getByPlaceholderText(/Search by vendor name, item title, or RFQ/i);
      fireEvent.change(searchInput, { target: { value: 'Apex' } });
      expect(screen.getByText('Apex Fluid Dynamics')).toBeInTheDocument();

      // Search by RFQ number
      fireEvent.change(searchInput, { target: { value: 'RFQ-2026-001' } });
      expect(screen.getByText('Apex Fluid Dynamics')).toBeInTheDocument();

      // Search by title
      fireEvent.change(searchInput, { target: { value: 'Centrifugal' } });
      expect(screen.getByText('Apex Fluid Dynamics')).toBeInTheDocument();

      // Search by compliance status
      fireEvent.change(searchInput, { target: { value: 'Minor Exception' } });
      expect(screen.getByText('Global Valves Ltd')).toBeInTheDocument();

      // View RFQ details links
      const viewRfqLinks = screen.getAllByTitle('View RFQ Details');
      expect(viewRfqLinks.length).toBeGreaterThan(0);

      // View Quotes action
      const viewQuotesBtns = screen.getAllByTitle('View Quotes');
      if (viewQuotesBtns.length > 0) {
        fireEvent.click(viewQuotesBtns[0]);
        expect(mockOnNavigateToMatrix).toHaveBeenCalled();
        expect(mockOnClose).toHaveBeenCalled();
      }

      // Search with non-matching query to test empty results within non-empty list
      fireEvent.change(searchInput, { target: { value: 'ZZZNonExistent' } });
      expect(screen.getByText('No supplier quotes found')).toBeInTheDocument();

      // Click fallback View Quotes button in empty state
      const fallbackBtn = screen.getByRole('button', { name: /View Quotes/i });
      fireEvent.click(fallbackBtn);
      expect(mockOnNavigateToMatrix).toHaveBeenCalledWith(sampleRfqs[0]);
      expect(mockOnClose).toHaveBeenCalled();
    });

    it('renders empty state when no quotes found', () => {
      render(
        <SupplierQuotesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={[]}
          onNavigateToMatrix={mockOnNavigateToMatrix}
          onOpenDeepDive={mockOnOpenDeepDive}
        />
      );
      expect(screen.getByText('No supplier quotes found')).toBeInTheDocument();
    });
  });

  describe('SubscriptionPaymentModal', () => {
    const mockOnClose = jest.fn();
    const mockCreatePaymentLink = jest.fn();

    it('returns null when closed', () => {
      const { container } = render(
        <SubscriptionPaymentModal
          isOpen={false}
          onClose={mockOnClose}
          planId="plan-enterprise"
          planName="Enterprise Tier"
          price="₹9,999/mo"
          createPaymentLink={mockCreatePaymentLink}
        />
      );
      expect(container.firstChild).toBeNull();
    });

    it('renders payment modal and handles successful checkout link creation', async () => {
      mockCreatePaymentLink.mockResolvedValue('https://checkout.zoho.com/test');

      render(
        <SubscriptionPaymentModal
          isOpen={true}
          onClose={mockOnClose}
          planId="plan-enterprise"
          planName="Enterprise Tier"
          price="₹9,999/mo"
          createPaymentLink={mockCreatePaymentLink}
        />
      );

      expect(screen.getByText('Secure Payment')).toBeInTheDocument();
      expect(screen.getByText('Enterprise Tier')).toBeInTheDocument();

      const payBtn = screen.getByRole('button', { name: /Pay ₹9,999\/mo/i });
      await act(async () => {
        fireEvent.click(payBtn);
      });

      expect(mockCreatePaymentLink).toHaveBeenCalledWith('plan-enterprise');
    });

    it('accepts billingDurationLabel prop without breaking modal rendering', () => {
      render(
        <SubscriptionPaymentModal
          isOpen={true}
          onClose={mockOnClose}
          planId="version_1"
          planName="Version 1 Plan"
          price="₹4,999"
          billingDurationLabel="12 Months (Recommended)"
          createPaymentLink={mockCreatePaymentLink}
        />
      );

      expect(screen.getByText('Version 1 Plan')).toBeInTheDocument();
      expect(screen.getByText('₹4,999')).toBeInTheDocument();
    });

    it('renders base price and GST breakdown when provided', () => {
      render(
        <SubscriptionPaymentModal
          isOpen={true}
          onClose={mockOnClose}
          planId="version_1"
          planName="Version 1 Plan"
          price="₹5,898.82"
          billingDurationLabel="12 Months (Recommended)"
          breakdown={{
            basePrice: '₹4,999',
            gstAmount: '₹899.82',
          }}
          createPaymentLink={mockCreatePaymentLink}
        />
      );

      expect(screen.getByText('Base Plan Price')).toBeInTheDocument();
      expect(screen.getByText('₹4,999')).toBeInTheDocument();
      // No GST rate is supplied with this breakdown, so the label carries no percentage.
      expect(screen.getByText(UI_STRINGS.modals.subscriptionPayment.gstLabel)).toBeInTheDocument();
      expect(screen.queryByText(/GST \(\d+%\)/)).not.toBeInTheDocument();
      expect(screen.getByText('₹899.82')).toBeInTheDocument();
      expect(screen.getByText('Final Payable Amount')).toBeInTheDocument();
      expect(screen.getByText('₹5,898.82')).toBeInTheDocument();
    });

    it('renders transparent upgrade discount breakdown and available credits', () => {
      render(
        <SubscriptionPaymentModal
          isOpen={true}
          onClose={mockOnClose}
          planId="select"
          planName="Select Model (100 RFQ Downloads)"
          price="₹8,850"
          billingDurationLabel="12 Months (Recommended)"
          breakdown={{
            basePrice: '₹7,500',
            gstAmount: '₹1,350',
            gstPercent: 18,
            isUpgradeDiscount: true,
            originalBasePrice: '₹14,999',
            originalGstAmount: '₹2,700',
            originalTotalWithGst: '₹17,699',
            discountAmount: '₹7,499',
            discountLabel: 'Connect Plan Upgrade Credit',
            availableCredits: 297,
          }}
          createPaymentLink={mockCreatePaymentLink}
        />
      );

      expect(screen.getByText('Upgrade Discount Applied')).toBeInTheDocument();
      expect(screen.getByText('Original Plan Price (Base)')).toBeInTheDocument();
      expect(screen.getByText('₹14,999')).toBeInTheDocument();
      expect(screen.getByText('Connect Plan Upgrade Credit')).toBeInTheDocument();
      expect(screen.getByText('− ₹7,499')).toBeInTheDocument();
      expect(screen.getByText('Discounted Base Price')).toBeInTheDocument();
      expect(screen.getByText('₹7,500')).toBeInTheDocument();
      expect(screen.getByText('₹1,350')).toBeInTheDocument();
      expect(screen.getByText('₹17,699')).toBeInTheDocument();
      expect(screen.getByText('₹8,850')).toBeInTheDocument();
      expect(screen.getByText('297')).toBeInTheDocument();
      expect(screen.queryByText(/Billing Cycle:/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Available RFQ Credits \(Account Balance\)/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/256-bit SSL Encrypted Checkout/i)).not.toBeInTheDocument();
    });

    it('shows the GST rate in the label only when the pricing data supplies it', () => {
      render(
        <SubscriptionPaymentModal
          isOpen={true}
          onClose={mockOnClose}
          planId="version_1"
          planName="Version 1 Plan"
          price="₹5,898.82"
          breakdown={{
            basePrice: '₹4,999',
            gstAmount: '₹899.82',
            gstPercent: 18,
          }}
          createPaymentLink={mockCreatePaymentLink}
        />
      );

      expect(screen.getByText(formatString(UI_STRINGS.modals.subscriptionPayment.gstLabelWithRate, { gstPercent: 18 }))).toBeInTheDocument();
      expect(screen.queryByText(UI_STRINGS.modals.subscriptionPayment.gstLabel)).not.toBeInTheDocument();
    });

    it('handles checkout error when payment link creation fails', async () => {
      mockCreatePaymentLink.mockResolvedValue(null);

      render(
        <SubscriptionPaymentModal
          isOpen={true}
          onClose={mockOnClose}
          planId="plan-enterprise"
          planName="Enterprise Tier"
          price="₹9,999/mo"
          createPaymentLink={mockCreatePaymentLink}
        />
      );

      const payBtn = screen.getByRole('button', { name: /Pay ₹9,999\/mo/i });
      await act(async () => {
        fireEvent.click(payBtn);
      });

      expect(screen.getByText('Could not start checkout. Please try again.')).toBeInTheDocument();

      const cancelBtn = screen.getByRole('button', { name: /Cancel/i });
      fireEvent.click(cancelBtn);
      expect(mockOnClose).toHaveBeenCalled();
    });
  });

  describe('ActivePipelineModal null-safety & extended search', () => {
    const mockOnClose = jest.fn();
    const mockRfqs: RFQItem[] = [
      {
        id: 'rfq-1',
        rfqNumber: 'RFQ-2026-001',
        title: 'Hydraulic Seals',
        category: 'Mechanical',
        status: 'In Evaluation',
        source: 'email_gateway',
        sourcingMode: 'cb_open',
        quotesCount: 3,
        assignedVendors: [{ id: 'v1', name: 'Vendor Alpha', contactPerson: 'John', email: 'john@alpha.com', score: 90 }],
        extractedEntities: [{ id: 'ent-1', itemName: 'High pressure seal', technicalSpecs: 'Specs A', quantity: 10, unit: 'Nos', category: 'Mechanical', majorCategory: 'Mechanical', minorCategory: 'Seals', confidence: 0.95, targetDate: '2026-09-15' }],
        lineItems: [],
        createdAt: '2026-09-01',
        targetDeliveryDate: '2026-09-15',
      },
      {
        id: 'rfq-2',
        rfqNumber: 'RFQ-2026-002',
        title: 'Servo Motors',
        category: 'Electrical',
        status: 'AI Recommended',
        source: 'manual_entry',
        sourcingMode: 'sole_source',
        quotesCount: 1,
        assignedVendors: [],
        extractedEntities: [],
        lineItems: [{ description: 'AC Servo Motor' } as any],
        createdAt: '2026-09-02',
      } as any,
    ];

    it('renders and filters by search input safely with nullish fields', () => {
      const onDeepDive = jest.fn();
      const onMatrix = jest.fn();
      render(
        <ActivePipelineModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={mockRfqs}
          onOpenDeepDive={onDeepDive}
          onNavigateToMatrix={onMatrix}
        />
      );

      expect(screen.getByText('Active Procurement Pipeline')).toBeInTheDocument();
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();
      expect(screen.getByText('RFQ-2026-002')).toBeInTheDocument();

      const searchInput = screen.getByPlaceholderText('Search by RFQ number, title, category, or status...');
      fireEvent.change(searchInput, { target: { value: 'Hydraulic' } });
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();
      expect(screen.queryByText('RFQ-2026-002')).not.toBeInTheDocument();

      // Test searching by vendor and line item
      fireEvent.change(searchInput, { target: { value: 'Alpha' } });
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();

      // Test reset filters button
      const resetBtn = screen.getByText('Reset Filters');
      fireEvent.click(resetBtn);
      expect(screen.getByText('RFQ-2026-002')).toBeInTheDocument();
    });
  });

  describe('IntakeSourcesModal null-safety & extended search', () => {
    const mockOnClose = jest.fn();
    const mockRfqs: RFQItem[] = [
      {
        id: 'rfq-1',
        rfqNumber: 'RFQ-2026-001',
        title: 'Email Order RFQ',
        category: 'Pneumatics',
        status: 'Quotes Received',
        source: 'email_gateway',
        sourceEmail: 'orders@supplier.com',
        sourceFileName: 'order.pdf',
        quotes: [],
        createdAt: '2026-09-01',
      } as any,
      {
        id: 'rfq-2',
        rfqNumber: 'RFQ-2026-002',
        title: 'Portal Ingest RFQ',
        category: 'Electronics',
        status: 'AI Recommended',
        source: 'web_portal',
        quotes: [],
        createdAt: '2026-09-02',
      } as any,
    ];

    it('renders tabs and filters safely by search input', () => {
      render(
        <IntakeSourcesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={mockRfqs}
          onOpenDeepDive={jest.fn()}
        />
      );

      expect(screen.getByText('Requisitions by Intake Source')).toBeInTheDocument();
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();

      const searchInput = screen.getByPlaceholderText('Filter by origin or title...');
      fireEvent.change(searchInput, { target: { value: 'orders@supplier.com' } });
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();
      expect(screen.queryByText('RFQ-2026-002')).not.toBeInTheDocument();
    });
  });

  describe('SupplierQuotesModal null-safety & extended search', () => {
    const mockOnClose = jest.fn();
    const mockRfqs: RFQItem[] = [
      {
        id: 'rfq-1',
        rfqNumber: 'RFQ-2026-001',
        title: 'Valves',
        category: 'Mechanical',
        status: 'In Evaluation',
        quotes: [
          {
            vendorId: 'v1',
            vendorName: 'Apex Hydraulics',
            vendorCategory: 'Client List',
            unitPrice: 1200,
            totalPrice: 12000,
            leadTimeDays: 7,
            complianceStatus: 'Fully Compliant',
            aiMatchScore: 94,
          } as any,
        ],
        createdAt: '2026-09-01',
      } as any,
    ];

    it('renders supplier quotes and handles search filtering without throwing errors', () => {
      const onMatrix = jest.fn();
      const onDeepDive = jest.fn();
      render(
        <SupplierQuotesModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={mockRfqs}
          onNavigateToMatrix={onMatrix}
          onOpenDeepDive={onDeepDive}
        />
      );

      expect(screen.getByText('Supplier Quotes & Evaluation Matrix')).toBeInTheDocument();
      expect(screen.getByText('Apex Hydraulics')).toBeInTheDocument();

      const searchInput = screen.getByPlaceholderText('Search by vendor name, item title, or RFQ...');
      fireEvent.change(searchInput, { target: { value: 'Apex' } });
      expect(screen.getByText('Apex Hydraulics')).toBeInTheDocument();

      fireEvent.change(searchInput, { target: { value: 'Nonexistent' } });
      expect(screen.getByText('No supplier quotes found')).toBeInTheDocument();
    });
  });

  describe('RFQFollowUpDeepDiveModal live telemetry & vendor normalization', () => {
    it('displays sent SMS, WA delivered/replied, 24h Email escalation counts, and falls back to live store RFQs & vendor names', () => {
      const prevImpl = (storeModule.useApp as jest.Mock).getMockImplementation();
      const baseCtx = (storeModule.useApp as jest.Mock)() || {};
      const staleRfq: RFQItem = {
        id: 'rfq-deepdive-live',
        rfqNumber: 'RFQ261711300896',
        title: 'Live DeepDive Count Sync',
        category: 'Logistics',
        createdAt: '2026-11-17T08:00:00.000Z',
        deadline: '2026-11-26',
        targetDeliveryDate: '2026-11-26',
        budget: 100000,
        quotes: [],
        chasingActive: true,
        status: 'In Evaluation',
        sourcingMode: 'mode_1',
        quotesCount: 0,
        source: 'web_portal',
        extractedEntities: [],
        assignedVendors: [{ id: 'v-raw-1', name: 'Bharat Freight Lines' }],
        followUpData: {
          rfqNumber: 'RFQ261711300896',
          autoChasingEnabled: true,
          totalInvited: 125,
          respondedCount: 0,
          callStats: { total: 0, connected: 0, avgDuration: '0s' },
          whatsappStats: { total: 125, sent: 0, delivered: 0, read: 0, replied: 0 },
          smsStats: { total: 125, sent: 0, delivered: 0, clicked: 0 },
          emailStats: { total: 125, sent24h: 0, delivered: 0, opened: 0 },
          vendors: [],
        },
      };

      const liveRfq: RFQItem = {
        ...staleRfq,
        followUpData: {
          rfqNumber: 'RFQ261711300896',
          autoChasingEnabled: true,
          totalInvited: 125,
          respondedCount: 0,
          callStats: { total: 0, connected: 0, avgDuration: '0s' },
          whatsappStats: { total: 125, sent: 40, delivered: 40, read: 10, replied: 0 },
          smsStats: { total: 125, sent: 125, delivered: 125, clicked: 0 },
          emailStats: { total: 125, sent24h: 12, delivered: 0, opened: 0 },
          vendors: [
            {
              id: 'v-raw-1',
              name: 'Bharat Freight Lines',
              vendorCategory: 'Buyer Vendors',
              lastInteraction: '',
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'queued', lastAttempt: '' },
              sms: { status: 'sent', lastAttempt: '2026-11-17T10:05:22.239Z' },
              email24h: { is24hReminderSent: true, status: 'sent', lastAttempt: '2026-11-17T11:00:00.000Z' },
            } as unknown as NonNullable<RFQItem['followUpData']>['vendors'][number],
          ],
        },
      };

      try {
        (storeModule.useApp as jest.Mock).mockReturnValue({
          ...baseCtx,
          rfqs: [liveRfq],
          isChasingActive: true,
          toggleChasing: jest.fn(),
        });

        render(
          <RFQFollowUpDeepDiveModal isOpen={true} onClose={jest.fn()} rfq={staleRfq} />
        );

        expect(screen.getByText(UI_STRINGS.actions.vendorFollowUpDetails)).toBeInTheDocument();
        expect(screen.getByText('Bharat Freight Lines')).toBeInTheDocument();
        expect(screen.getByText('125 / 125')).toBeInTheDocument();
        expect(screen.getByText('40 / 125')).toBeInTheDocument();
        expect(screen.getByText('12 / 125')).toBeInTheDocument();
        expect(screen.getByText('REMINDER SENT')).toBeInTheDocument();
      } finally {
        if (prevImpl) {
          (storeModule.useApp as jest.Mock).mockImplementation(prevImpl);
        } else {
          (storeModule.useApp as jest.Mock).mockReturnValue(baseCtx);
        }
      }
    });
  });

  describe('SupplierQuotesModal confidentiality sealing', () => {
    it('omits quotations from sealed or V0 RFQs while showing unsealed quotes', () => {
      const sealedRfq: RFQItem = {
        id: 'rfq-modal-sealed',
        rfqNumber: 'RFQ-MODAL-SEALED',
        title: 'Sealed Modal Bid',
        category: 'IT',
        createdAt: new Date(Date.now() - 3600 * 1000).toISOString(),
        targetDeliveryDate: '2026-12-20',
        budget: 50000,
        quotes: [
          {
            vendorId: 'v-hidden',
            vendorName: 'Hidden Modal Supplier',
            vendorCategory: 'Client List',
            unitPrice: 12000,
            totalPrice: 12000,
            leadTimeDays: 7,
            aiMatchScore: 91,
            isBestPrice: true,
            warrantyYears: 1,
            complianceStatus: 'Fully Compliant',
            paymentTerms: 'Net 30',
            remarks: '',
          },
        ],
        chasingActive: false,
        status: 'In Evaluation',
        sourcingMode: 'mode_1',
        quotesCount: 1,
        source: 'web_portal',
        extractedEntities: [],
      };
      const v0Rfq: RFQItem = {
        ...sealedRfq,
        id: 'rfq-modal-v0',
        rfqNumber: 'RFQ-MODAL-V0',
        sourcingMode: 'mode_0',
        createdAt: '2026-08-01T00:00:00.000Z',
        quotes: [{ ...sealedRfq.quotes[0], vendorName: 'V0 Hidden Supplier' }],
      };
      const closedRfq: RFQItem = {
        ...sealedRfq,
        id: 'rfq-modal-closed',
        rfqNumber: 'RFQ-MODAL-CLOSED',
        status: 'Closed',
        quotes: [{ ...sealedRfq.quotes[0], vendorName: 'Unsealed Closed Supplier' }],
      };

      render(
        <SupplierQuotesModal
          isOpen={true}
          onClose={jest.fn()}
          rfqs={[sealedRfq, v0Rfq, closedRfq]}
          onNavigateToMatrix={jest.fn()}
          onOpenDeepDive={jest.fn()}
        />
      );

      expect(screen.getByText('Unsealed Closed Supplier')).toBeInTheDocument();
      expect(screen.queryByText('Hidden Modal Supplier')).not.toBeInTheDocument();
      expect(screen.queryByText('V0 Hidden Supplier')).not.toBeInTheDocument();
    });
  });

  describe('LiveOutreachModal', () => {
    const mockOnClose = jest.fn();
    const mockOnOpenDeepDive = jest.fn();
    const mockOnNavigateToMatrix = jest.fn();

    const sampleMultiRfqs: RFQItem[] = [
      {
        id: 'rfq-out-1',
        rfqNumber: 'RFQ-2026-001',
        title: 'Centrifugal Slurry Pumps',
        category: 'Mechanical',
        sourcingMode: 'mode_1',
        status: 'AI Recommended',
        quotesCount: 2,
        budget: 500000,
        quotes: [],
        chasingActive: true,
        createdAt: '2026-08-29',
        targetDeliveryDate: '2026-09-20',
        extractedEntities: [],
        assignedVendors: [
          { id: 'v-1', name: 'Apex Engineering', contactPerson: 'Rajesh Kumar', phone: '+919876543210', email: 'rajesh@apex.com' },
          { id: 'v-2', name: 'Flowserve India', contactPerson: 'Amit Shah', phone: '+919876543211', email: 'amit@flowserve.com' },
        ],
        followUpData: {
          rfqNumber: 'RFQ-2026-001',
          totalInvited: 2,
          respondedCount: 1,
          autoChasingEnabled: true,
          callStats: { total: 2, connected: 1, avgDuration: '1m 20s' },
          whatsappStats: { total: 2, delivered: 2, read: 1, replied: 1 },
          smsStats: { total: 2, delivered: 2, clicked: 1 },
          emailStats: { total: 2, delivered: 2, sent24h: 1, opened: 1 },
          vendors: [
            {
              vendorId: 'v-1',
              vendorName: 'Apex Engineering',
              contactPerson: 'Rajesh Kumar',
              phone: '+919876543210',
              attemptsCount: 1,
              call: { status: 'completed', lastAttempt: '2026-08-30T10:00:00.000Z' },
              whatsapp: { status: 'replied', lastAttempt: '2026-08-30T10:00:00.000Z' },
              sms: { status: 'clicked', lastAttempt: '2026-08-30T10:00:00.000Z' },
              emailSent: true,
              overallStatus: 'Responded',
              bidStatus: 'Submitted',
              lastInteraction: '2026-08-30T10:00:00.000Z',
            },
            {
              vendorId: 'v-2',
              vendorName: 'Flowserve India',
              contactPerson: 'Amit Shah',
              phone: '+919876543211',
              attemptsCount: 1,
              call: { status: 'voicemail', lastAttempt: '2026-08-30T11:00:00.000Z' },
              whatsapp: { status: 'delivered', lastAttempt: '2026-08-30T11:00:00.000Z' },
              sms: { status: 'delivered', lastAttempt: '2026-08-30T11:00:00.000Z' },
              emailSent: true,
              overallStatus: 'Follow-up Active',
              bidStatus: 'In Progress',
              lastInteraction: '2026-08-30T11:00:00.000Z',
            },
          ],
        },
      },
      {
        id: 'rfq-out-2',
        rfqNumber: 'RFQ-2026-002',
        title: 'Titanium Valves',
        category: 'Piping',
        sourcingMode: 'mode_2',
        status: 'In Evaluation',
        quotesCount: 0,
        budget: 400000,
        quotes: [],
        chasingActive: true,
        createdAt: '2026-08-30',
        targetDeliveryDate: '2026-09-25',
        extractedEntities: [],
        assignedVendors: [
          { id: 'v-3', name: 'Valvitalia SpA', contactPerson: 'Marco Rossi', phone: '+919876543212', email: 'marco@valvitalia.com' },
        ],
        followUpData: {
          rfqNumber: 'RFQ-2026-002',
          totalInvited: 2,
          respondedCount: 0,
          autoChasingEnabled: true,
          callStats: { total: 1, connected: 0, avgDuration: '0s' },
          whatsappStats: { total: 2, delivered: 1, read: 0, replied: 0 },
          smsStats: { total: 1, delivered: 1, clicked: 0 },
          emailStats: { total: 1, delivered: 1, sent24h: 0, opened: 0 },
          vendors: [
            {
              vendorId: 'v-3',
              vendorName: 'Valvitalia SpA',
              contactPerson: 'Marco Rossi',
              phone: '+919876543212',
              attemptsCount: 1,
              call: { status: 'scheduled', lastAttempt: '2026-08-31T09:00:00.000Z' },
              whatsapp: { status: 'pending', lastAttempt: '2026-08-31T09:00:00.000Z' },
              sms: { status: 'sent', lastAttempt: '2026-08-31T09:00:00.000Z' },
              emailSent: false,
              overallStatus: 'Pending',
              bidStatus: 'Pending',
              lastInteraction: '2026-08-31T09:00:00.000Z',
            },
          ],
        },
      },
    ];

    it('returns null when closed', () => {
      const { container } = render(
        <LiveOutreachModal
          isOpen={false}
          onClose={mockOnClose}
          rfqs={sampleMultiRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
          onNavigateToMatrix={mockOnNavigateToMatrix}
        />
      );
      expect(container.firstChild).toBeNull();
    });

    it('displays multiple RFQs and aggregate telemetry across all relevant RFQs', () => {
      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={sampleMultiRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
          onNavigateToMatrix={mockOnNavigateToMatrix}
        />
      );

      // Verify Modal Title and Badge
      expect(screen.getByText('Live Multi-Channel Outreach')).toBeInTheDocument();
      expect(screen.getByText('2 Active RFQs')).toBeInTheDocument();

      // Verify BOTH RFQs are visible in Grouped View
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();
      expect(screen.getByText('Centrifugal Slurry Pumps')).toBeInTheDocument();
      expect(screen.getByText('RFQ-2026-002')).toBeInTheDocument();
      expect(screen.getByText('Titanium Valves')).toBeInTheDocument();

      // Verify vendor names across multiple RFQs
      expect(screen.getByText('Apex Engineering')).toBeInTheDocument();
      expect(screen.getByText('Flowserve India')).toBeInTheDocument();
      expect(screen.getByText('Valvitalia SpA')).toBeInTheDocument();

      // Verify Aggregate KPI strip
      // Total outreach messages: WA(2+2=4) + SMS(2+1=3) + Email(2+1=3) = 10
      expect(screen.getByText('Total Outreach').parentElement).toHaveTextContent('10');
    });

    it('handles search filtering by RFQ number, title, and vendor name', () => {
      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={sampleMultiRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
          onNavigateToMatrix={mockOnNavigateToMatrix}
        />
      );

      const searchInput = screen.getByPlaceholderText(/Search across all RFQs/i);

      // Search for specific vendor in RFQ-2
      fireEvent.change(searchInput, { target: { value: 'Valvitalia' } });
      expect(screen.getByText('RFQ-2026-002')).toBeInTheDocument();
      expect(screen.queryByText('RFQ-2026-001')).not.toBeInTheDocument();

      // Clear search
      fireEvent.change(searchInput, { target: { value: '' } });
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();
      expect(screen.getByText('RFQ-2026-002')).toBeInTheDocument();
    });

    it('handles channel tabs and status filters', () => {
      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={sampleMultiRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
          onNavigateToMatrix={mockOnNavigateToMatrix}
        />
      );

      // Click WhatsApp channel tab
      fireEvent.click(screen.getByRole('button', { name: /WhatsApp/i }));
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();

      // Click Voice Calls channel tab
      fireEvent.click(screen.getByRole('button', { name: /Voice Calls/i }));
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();

      // Click SMS channel tab
      fireEvent.click(screen.getByRole('button', { name: /SMS/i }));
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();

      // Click Email channel tab
      fireEvent.click(screen.getByRole('button', { name: /Email/i }));
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();

      // Click All Channels tab
      fireEvent.click(screen.getByRole('button', { name: /All Channels/i }));
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();

      // Status filters
      fireEvent.click(screen.getByRole('button', { name: /Responded \/ Connected/i }));
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();
      expect(screen.queryByText('RFQ-2026-002')).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /^delivered$/i }));
      fireEvent.click(screen.getByRole('button', { name: /^pending$/i }));
      fireEvent.click(screen.getByRole('button', { name: /^all$/i }));
      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();
    });

    it('toggles View Mode to All Records Table, filters, sorts, and triggers Deep Dive callback', () => {
      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={sampleMultiRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
          onNavigateToMatrix={mockOnNavigateToMatrix}
        />
      );

      // Toggle to All Records Table view
      fireEvent.click(screen.getByRole('button', { name: /All Records Table/i }));
      expect(screen.getByText('Empanelled Vendor')).toBeInTheDocument();
      expect(screen.getAllByText('WhatsApp Bot').length).toBeGreaterThan(0);

      // Verify rows exist for vendors across both RFQs
      expect(screen.getByText('Rajesh Kumar')).toBeInTheDocument();
      expect(screen.getByText('Marco Rossi')).toBeInTheDocument();

      // Test RFQ selector dropdown
      const rfqSelect = screen.getByLabelText('Filter by RFQ');
      fireEvent.change(rfqSelect, { target: { value: 'RFQ-2026-001' } });
      expect(screen.getByText('Rajesh Kumar')).toBeInTheDocument();
      expect(screen.queryByText('Marco Rossi')).not.toBeInTheDocument();

      // Reset RFQ dropdown
      fireEvent.change(rfqSelect, { target: { value: 'all' } });
      expect(screen.getByText('Marco Rossi')).toBeInTheDocument();

      // Sort selection
      const sortSelect = screen.getByLabelText('Sort Outreach Items');
      fireEvent.change(sortSelect, { target: { value: 'vendors' } });
      fireEvent.change(sortSelect, { target: { value: 'engagement' } });
      fireEvent.change(sortSelect, { target: { value: 'newest' } });
      fireEvent.change(sortSelect, { target: { value: 'activity' } });

      // Click Deep Dive on a table row
      const deepDiveBtns = screen.getAllByRole('button', { name: 'Deep Dive' });
      fireEvent.click(deepDiveBtns[0]);
      expect(mockOnClose).toHaveBeenCalled();
      expect(mockOnOpenDeepDive).toHaveBeenCalledWith(sampleMultiRfqs[0]);
    });

    it('handles Grouped View action buttons: Deep Dive, Quotes, and Close', () => {
      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={sampleMultiRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
          onNavigateToMatrix={mockOnNavigateToMatrix}
        />
      );

      // Click Quotes Matrix button for RFQ-1
      const quotesBtns = screen.getAllByRole('button', { name: /Quotes/i });
      fireEvent.click(quotesBtns[0]);
      expect(mockOnClose).toHaveBeenCalled();
      expect(mockOnNavigateToMatrix).toHaveBeenCalledWith(sampleMultiRfqs[0]);

      // Click Close button
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(mockOnClose).toHaveBeenCalled();
    });

    it('renders empty state when search matches nothing and allows clearing filters', () => {
      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={sampleMultiRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
          onNavigateToMatrix={mockOnNavigateToMatrix}
        />
      );

      const searchInput = screen.getByPlaceholderText(/Search across all RFQs/i);
      fireEvent.change(searchInput, { target: { value: 'NonexistentSearchStringXYZ' } });

      expect(screen.getByText('No Requisitions Found')).toBeInTheDocument();
      const clearBtn = screen.getByRole('button', { name: 'Clear Filters' });
      fireEvent.click(clearBtn);

      expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();
    });

    it('is robust against nullish rfqs and vendor fields', () => {
      const oddRfqs: any[] = [
        null,
        {
          id: 'rfq-nulls',
          rfqNumber: 'RFQ-NULLS',
          assignedVendors: [null, 'PlainStringVendor'],
          followUpData: null,
        },
      ];

      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={mockOnClose}
          rfqs={oddRfqs}
          onOpenDeepDive={mockOnOpenDeepDive}
        />
      );

      expect(screen.getAllByText('RFQ-NULLS').length).toBeGreaterThan(0);
    });

    it('covers all badge variants for call, whatsapp, sms, and email', () => {
      // Call badges
      expect(render(getCallBadge('completed')).container.textContent).toContain('Connected');
      expect(render(getCallBadge('connected')).container.textContent).toContain('In Call');
      expect(render(getCallBadge('voicemail')).container.textContent).toContain('Voicemail Left');
      expect(render(getCallBadge('scheduled')).container.textContent).toContain('Callback Queued');
      expect(render(getCallBadge('not_dispatched')).container.textContent).toContain(UI_STRINGS.recordPlaceholders.notDispatched);
      expect(render(getCallBadge('ringing')).container.textContent).toContain('ringing');

      // WhatsApp badges
      expect(render(getWhatsAppBadge('replied')).container.textContent).toContain('Replied / Bid In');
      expect(render(getWhatsAppBadge('read')).container.textContent).toContain('Read (Link Clicked)');
      expect(render(getWhatsAppBadge('delivered')).container.textContent).toContain('Delivered');
      expect(render(getWhatsAppBadge('pending')).container.textContent).toContain('Queued');
      expect(render(getWhatsAppBadge('not_dispatched')).container.textContent).toContain(UI_STRINGS.recordPlaceholders.notDispatched);
      expect(render(getWhatsAppBadge('custom_wa')).container.textContent).toContain('custom_wa');

      // SMS badges
      expect(render(getSMSBadge('clicked')).container.textContent).toContain('Link Clicked');
      expect(render(getSMSBadge('delivered')).container.textContent).toContain('Delivered (DLT)');
      expect(render(getSMSBadge('sent')).container.textContent).toContain('Sent');
      expect(render(getSMSBadge('not_dispatched')).container.textContent).toContain(UI_STRINGS.recordPlaceholders.notDispatched);
      expect(render(getSMSBadge('custom_sms')).container.textContent).toContain('custom_sms');

      // Email badges
      expect(render(getEmailBadge('replied')).container.textContent).toContain('Opened / Replied');
      expect(render(getEmailBadge('opened')).container.textContent).toContain('Opened / Replied');
      expect(render(getEmailBadge('delivered')).container.textContent).toContain('Delivered');
      expect(render(getEmailBadge('escalated')).container.textContent).toContain('Escalated (24h)');
      expect(render(getEmailBadge('sent')).container.textContent).toContain('Escalated (24h)');
      expect(render(getEmailBadge('not_dispatched')).container.textContent).toContain(UI_STRINGS.recordPlaceholders.notDispatched);
      expect(render(getEmailBadge('bounced')).container.textContent).toContain('bounced');
    });

    it('allows switching RFQs in RFQFollowUpDeepDiveModal when multiple RFQs exist', () => {
      const mockSetSelected = jest.fn();
      (storeModule.useApp as jest.Mock).mockReturnValue({
        rfqs: sampleMultiRfqs,
        setSelectedRFQForDeepDive: mockSetSelected,
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: jest.fn(),
      });

      render(
        <RFQFollowUpDeepDiveModal
          isOpen={true}
          onClose={jest.fn()}
          rfq={sampleMultiRfqs[0]}
        />
      );

      const switchSelect = screen.getByLabelText('Switch Deep Dive RFQ');
      fireEvent.change(switchSelect, { target: { value: 'RFQ-2026-002' } });
      expect(mockSetSelected).toHaveBeenCalledWith(sampleMultiRfqs[1]);
    });

    it('handles pagination across multiple RFQs and records, and covers remaining branches', () => {
      const eightRfqs: RFQItem[] = Array.from({ length: 8 }).map((_, i) => ({
        id: `rfq-page-${i + 1}`,
        rfqNumber: `RFQ-PAGE-00${i + 1}`,
        title: `Requisition Title ${i + 1}`,
        category: i % 2 === 0 ? 'Mechanical' : 'Piping',
        sourcingMode: i === 0 ? 'mode_3' : i === 1 ? 'mode_2' : (undefined as any),
        status: i === 0 ? 'PO Generated' : i === 1 ? 'Parsing' : i === 2 ? 'Closed' : i === 3 ? 'Quotes Received' : ('CustomStatus' as any),
        quotesCount: i === 0 ? 1 : 0,
        budget: 100000 * (i + 1),
        quotes: i === 0 ? [{ vendorId: 'v-q', vendorName: 'Quoted Vendor', totalPrice: 100000 } as any] : [],
        chasingActive: true,
        createdAt: `2026-08-0${i + 1}`,
        targetDeliveryDate: `2026-09-0${i + 1}`,
        extractedEntities: [],
        assignedVendors: i === 0 ? [
          { id: 'v-b1', name: 'Vendor 1' },
          { id: 'v-b2', name: 'Vendor 2' },
        ] : [],
        followUpData: {
          rfqNumber: `RFQ-PAGE-00${i + 1}`,
          totalInvited: i === 0 ? 7 : 1,
          respondedCount: 1,
          autoChasingEnabled: true,
          callStats: { total: 1, connected: 1, avgDuration: '1m' },
          whatsappStats: { total: 1, delivered: 1, read: 1, replied: 0 },
          smsStats: { total: 1, delivered: 1, clicked: 0 },
          emailStats: { total: 1, delivered: 1, sent24h: 0, opened: 0 },
          vendors: i === 0 ? [
            {
              vendorId: 'v-b1',
              vendorName: 'Vendor 1',
              contactPerson: 'Contact 1',
              phone: '',
              email: { address: 'email1@test.com' } as any,
              attemptsCount: 1,
              call: { status: 'connected', lastAttempt: '2026-08-01' },
              whatsapp: { status: 'read', lastAttempt: '2026-08-01' },
              sms: { status: 'delivered', lastAttempt: '2026-08-01' },
              emailSent: true,
              overallStatus: 'Responded',
              bidStatus: 'Submitted',
              lastInteraction: '2026-08-01',
            },
            {
              vendorId: 'v-procucev',
              vendorName: 'Procucev Sourced Vendor',
              contactPerson: 'Contact 2',
              phone: '',
              email: undefined,
              attemptsCount: 1,
              call: { status: 'completed', lastAttempt: '2026-08-01' },
              whatsapp: { status: 'replied', lastAttempt: '2026-08-01' },
              sms: { status: 'clicked', lastAttempt: '2026-08-01' },
              emailSent: false,
              overallStatus: 'Responded',
              bidStatus: 'Submitted',
              lastInteraction: '2026-08-01',
            },
            {
              vendorId: 'v-3',
              vendorName: 'Vendor 3',
              contactPerson: 'Contact 3',
              phone: '123',
              email: 'v3@test.com',
              attemptsCount: 1,
              call: { status: 'scheduled', lastAttempt: '2026-08-01' },
              whatsapp: { status: 'pending', lastAttempt: '2026-08-01' },
              sms: { status: 'sent', lastAttempt: '2026-08-01' },
              emailSent: false,
              overallStatus: 'Pending',
              bidStatus: 'Pending',
              lastInteraction: '2026-08-01',
            },
            { vendorId: 'v-4', vendorName: 'Vendor 4', contactPerson: '', phone: '', attemptsCount: 0, call: { status: 'not_dispatched', lastAttempt: '' }, whatsapp: { status: 'not_dispatched', lastAttempt: '' }, sms: { status: 'not_dispatched', lastAttempt: '' }, overallStatus: 'Pending', bidStatus: 'Pending', lastInteraction: '' },
            { vendorId: 'v-5', vendorName: 'Vendor 5', contactPerson: '', phone: '', attemptsCount: 0, call: { status: 'not_dispatched', lastAttempt: '' }, whatsapp: { status: 'not_dispatched', lastAttempt: '' }, sms: { status: 'not_dispatched', lastAttempt: '' }, overallStatus: 'Pending', bidStatus: 'Pending', lastInteraction: '' },
            { vendorId: 'v-6', vendorName: 'Vendor 6', contactPerson: '', phone: '', attemptsCount: 0, call: { status: 'not_dispatched', lastAttempt: '' }, whatsapp: { status: 'not_dispatched', lastAttempt: '' }, sms: { status: 'not_dispatched', lastAttempt: '' }, overallStatus: 'Pending', bidStatus: 'Pending', lastInteraction: '' },
            { vendorId: 'v-7', vendorName: 'Vendor 7', contactPerson: '', phone: '', attemptsCount: 0, call: { status: 'not_dispatched', lastAttempt: '' }, whatsapp: { status: 'not_dispatched', lastAttempt: '' }, sms: { status: 'not_dispatched', lastAttempt: '' }, overallStatus: 'Pending', bidStatus: 'Pending', lastInteraction: '' },
          ] : [
            {
              vendorId: `v-${i}`,
              vendorName: `Single Vendor ${i}`,
              contactPerson: 'Solo',
              phone: '999',
              email: 'solo@test.com',
              attemptsCount: 1,
              call: { status: 'completed', lastAttempt: '2026-08-01' },
              whatsapp: { status: 'delivered', lastAttempt: '2026-08-01' },
              sms: { status: 'sent', lastAttempt: '2026-08-01' },
              emailSent: true,
              overallStatus: 'Responded',
              bidStatus: 'Submitted',
              lastInteraction: '2026-08-01',
            },
          ],
        },
      }));

      const mockOpenDeepDive = jest.fn();
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'category_manager',
        currentUserSession: { role: 'category_manager', email: 'cm@procucev.com', emailVerified: true },
        rfqs: eightRfqs,
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: jest.fn(),
      });

      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={jest.fn()}
          rfqs={eightRfqs}
          onOpenDeepDive={mockOpenDeepDive}
        />
      );

      // Verify +3 more is displayed (7 follow-up rows + 1 missing assignedVendor v-b2 = 8 total)
      expect(screen.getByText('+3 more')).toBeInTheDocument();

      // Verify Procucev Network vendor tag
      expect(screen.getByText('Procucev Sourced Vendor')).toBeInTheDocument();

      // Test fallback when onNavigateToMatrix is not provided
      const quotesBtn = screen.getAllByRole('button', { name: /Quotes/i })[0];
      fireEvent.click(quotesBtn);
      expect(mockOpenDeepDive).toHaveBeenCalledWith(eightRfqs[0]);

      // Pagination controls in Grouped mode (8 items, pageSize 6 => 2 pages)
      const paginationButtons = screen.getAllByRole('button').filter(b => b.querySelector('svg.lucide-chevron-right') || b.querySelector('svg.lucide-chevron-left'));
      const prevBtn = paginationButtons[0];
      const pageNextBtn = paginationButtons[1];

      if (pageNextBtn) {
        fireEvent.click(pageNextBtn);
        expect(screen.getByText('2 / 2')).toBeInTheDocument();
        if (prevBtn) {
          fireEvent.click(prevBtn);
          expect(screen.getByText('1 / 2')).toBeInTheDocument();
        }
      }

      // Switch to All Records Table mode
      fireEvent.click(screen.getByRole('button', { name: /All Records Table/i }));

      // Search in Records Table matching contact, phone, email
      const searchInput = screen.getByPlaceholderText(/Search across all RFQs/i);
      fireEvent.change(searchInput, { target: { value: 'email1@test.com' } });
      expect(screen.getByText('Vendor 1')).toBeInTheDocument();

      // Search matching non-existent string in records table
      fireEvent.change(searchInput, { target: { value: 'ZeroMatchRecordXYZ' } });
      expect(screen.getByText('No Outreach Records Found')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Clear Filters' }));
      expect(screen.getByText('Vendor 1')).toBeInTheDocument();
    });

    it('covers RFQ dropdown filter, category/status search, table pagination, and zero items display', () => {
      const mockNav = jest.fn();
      const mockDD = jest.fn();
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'category_manager',
        currentUserSession: { role: 'category_manager', email: 'cm@procucev.com', emailVerified: true },
        rfqs: [],
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: jest.fn(),
      });

      const twelveVendors = Array.from({ length: 12 }).map((_, i) => ({
        vendorId: `v-${i + 1}`,
        vendorName: `Vendor ${i + 1}`,
        contactPerson: `Contact ${i + 1}`,
        phone: `+9190000000${i}`,
        email: `v${i + 1}@corp.com`,
        attemptsCount: 1,
        call: { status: (i % 2 === 0 ? 'connected' : 'voicemail') as any, lastAttempt: '2026-08-01' },
        whatsapp: { status: (i % 2 === 0 ? 'read' : 'delivered') as any, lastAttempt: '2026-08-01' },
        sms: { status: (i % 2 === 0 ? 'clicked' : 'delivered') as any, lastAttempt: '2026-08-01' },
        emailSent: true,
        overallStatus: 'Responded' as const,
        bidStatus: 'Submitted' as const,
        lastInteraction: '2026-08-01',
      }));

      const rfqsWithMany: RFQItem[] = [
        {
          id: 'rfq-many-1',
          rfqNumber: 'RFQ-MANY-001',
          title: 'Specialized Industrial Turbines',
          category: 'Turbomachinery',
          sourcingMode: 'mode_1',
          status: 'In Evaluation',
          quotesCount: 3,
          budget: 900000,
          quotes: [{ vendorId: 'v-1', vendorName: 'Vendor 1', totalPrice: 900000 } as any],
          chasingActive: true,
          createdAt: '2026-08-15',
          targetDeliveryDate: '2026-09-15',
          extractedEntities: [],
          assignedVendors: twelveVendors.map((v) => ({ id: v.vendorId, name: v.vendorName })),
          followUpData: {
            rfqNumber: 'RFQ-MANY-001',
            totalInvited: 12,
            respondedCount: 6,
            autoChasingEnabled: true,
            callStats: { total: 12, connected: 6, avgDuration: '1m' },
            whatsappStats: { total: 12, delivered: 12, read: 6, replied: 3 },
            smsStats: { total: 12, delivered: 12, clicked: 6 },
            emailStats: { total: 12, delivered: 12, sent24h: 3, opened: 2 },
            vendors: twelveVendors,
          },
        },
        {
          id: 'rfq-many-2',
          rfqNumber: 'RFQ-MANY-002',
          title: 'Seamless Steel Pipes',
          category: 'Piping',
          sourcingMode: 'mode_0',
          status: 'Closed',
          quotesCount: 0,
          budget: 300000,
          quotes: [],
          chasingActive: false,
          createdAt: '2026-08-10',
          targetDeliveryDate: '2026-08-30',
          extractedEntities: [],
          assignedVendors: [],
          followUpData: undefined,
        },
      ];

      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={jest.fn()}
          rfqs={rfqsWithMany}
          onOpenDeepDive={mockDD}
          onNavigateToMatrix={mockNav}
        />
      );

      // 1. Filter by RFQ dropdown in Grouped view
      const rfqSelect = screen.getByLabelText('Filter by RFQ');
      fireEvent.change(rfqSelect, { target: { value: 'RFQ-MANY-001' } });
      expect(screen.getByText('Specialized Industrial Turbines')).toBeInTheDocument();
      expect(screen.queryByText('Seamless Steel Pipes')).not.toBeInTheDocument();

      // Reset dropdown
      fireEvent.change(rfqSelect, { target: { value: 'all' } });
      expect(screen.getByText('Seamless Steel Pipes')).toBeInTheDocument();

      // 2. Search by category in Grouped view
      const searchInput = screen.getByPlaceholderText(/Search across all RFQs/i);
      fireEvent.change(searchInput, { target: { value: 'Turbomachinery' } });
      expect(screen.getByText('Specialized Industrial Turbines')).toBeInTheDocument();
      expect(screen.queryByText('Seamless Steel Pipes')).not.toBeInTheDocument();

      // Clear search via clear button
      const clearBtn = searchInput.parentElement?.querySelector('button');
      if (clearBtn) {
        fireEvent.click(clearBtn);
        expect((searchInput as HTMLInputElement).value).toBe('');
      }

      // 3. Search by status in Grouped view
      fireEvent.change(searchInput, { target: { value: 'Closed' } });
      expect(screen.getByText('Seamless Steel Pipes')).toBeInTheDocument();
      expect(screen.queryByText('Specialized Industrial Turbines')).not.toBeInTheDocument();

      // 4. Search by vendor contact person in Grouped view
      fireEvent.change(searchInput, { target: { value: 'Contact 10' } });
      expect(screen.getByText('Specialized Industrial Turbines')).toBeInTheDocument();

      // 5. Search by vendor phone in Grouped view
      fireEvent.change(searchInput, { target: { value: '900000005' } });
      expect(screen.getByText('Specialized Industrial Turbines')).toBeInTheDocument();

      // Clear search
      fireEvent.change(searchInput, { target: { value: '' } });

      // Test all sort options in Grouped view
      const sortSelect = screen.getByLabelText('Sort Outreach Items');
      fireEvent.change(sortSelect, { target: { value: 'vendors' } });
      fireEvent.change(sortSelect, { target: { value: 'engagement' } });
      fireEvent.change(sortSelect, { target: { value: 'newest' } });
      fireEvent.change(sortSelect, { target: { value: 'activity' } });

      // Click Deep Dive on the first card
      const deepDiveBtns = screen.getAllByRole('button', { name: /Deep Dive/i });
      fireEvent.click(deepDiveBtns[0]);
      expect(mockDD).toHaveBeenCalled();

      // 6. Switch to All Records Table mode and test table pagination (12 records, pageSize 10 => 2 pages)
      fireEvent.click(screen.getByRole('button', { name: /All Records Table/i }));
      expect(screen.getByText(/1–10 of 12 vendor outreach records/)).toBeInTheDocument();

      // Test all sort options in Records view
      fireEvent.change(sortSelect, { target: { value: 'vendors' } });
      fireEvent.change(sortSelect, { target: { value: 'engagement' } });
      fireEvent.change(sortSelect, { target: { value: 'newest' } });
      fireEvent.change(sortSelect, { target: { value: 'activity' } });

      // Test channel filters in Records view
      const waTab = screen.getByRole('button', { name: /WhatsApp/i });
      fireEvent.click(waTab);
      const callTab = screen.getByRole('button', { name: /Voice Calls/i });
      fireEvent.click(callTab);
      const smsTab = screen.getByRole('button', { name: /SMS/i });
      fireEvent.click(smsTab);
      const allChannelsTab = screen.getByRole('button', { name: /All Channels/i });
      fireEvent.click(allChannelsTab);

      // Test status filters in Records view
      const engagedBtn = screen.getByRole('button', { name: /Responded \/ Connected/i });
      fireEvent.click(engagedBtn);
      const deliveredBtn = screen.getByRole('button', { name: /delivered/i });
      fireEvent.click(deliveredBtn);
      const pendingBtn = screen.getByRole('button', { name: /pending/i });
      fireEvent.click(pendingBtn);
      const allStatusBtn = screen.getByRole('button', { name: /^all$/i });
      fireEvent.click(allStatusBtn);

      // Search inside Records view matching email and phone
      fireEvent.change(searchInput, { target: { value: 'user@domain.com' } });
      fireEvent.change(searchInput, { target: { value: '' } });

      // Switch back to Grouped view
      fireEvent.click(screen.getByRole('button', { name: /Grouped by RFQ/i }));
      expect(screen.getByText('Specialized Industrial Turbines')).toBeInTheDocument();

      // Switch back to Records view
      fireEvent.click(screen.getByRole('button', { name: /All Records Table/i }));

      // Click Next page button in records mode
      const pageButtons = screen.getAllByRole('button').filter(b => b.querySelector('svg.lucide-chevron-right') || b.querySelector('svg.lucide-chevron-left'));
      const prevPageBtn = pageButtons[0];
      const nextPageBtn = pageButtons[1];

      if (nextPageBtn) {
        fireEvent.click(nextPageBtn);
        expect(screen.getByText(/11–12 of 12 vendor outreach records/)).toBeInTheDocument();
        if (prevPageBtn) {
          fireEvent.click(prevPageBtn);
          expect(screen.getByText(/1–10 of 12 vendor outreach records/)).toBeInTheDocument();
        }
      }
    });

    it('handles Quotes button fallback to Deep Dive when onNavigateToMatrix is not provided', () => {
      const mockDD = jest.fn();
      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={jest.fn()}
          rfqs={[
            {
              id: 'rfq-fallback',
              rfqNumber: 'RFQ-FALLBACK',
              title: 'Fallback RFQ',
              category: 'IT',
              status: 'Quotes Received',
              createdAt: '2026-08-01',
              budget: 10000,
              quotesCount: 3,
              quotes: [{ vendorName: 'V1', totalPrice: 1000 }],
              extractedEntities: [],
              assignedVendors: ['Vendor 1'],
            } as any,
          ]}
          onOpenDeepDive={mockDD}
        />
      );

      const quotesBtn = screen.getByRole('button', { name: /Quotes/i });
      fireEvent.click(quotesBtn);
      expect(mockDD).toHaveBeenCalled();
    });

    it('covers numberToIndianWords comprehensively with all edge cases and boundaries', () => {
      expect(numberToIndianWords(0)).toBe('');
      expect(numberToIndianWords(-5)).toBe('');
      expect(numberToIndianWords(NaN)).toBe('');
      expect(numberToIndianWords(Infinity)).toBe('');
      expect(numberToIndianWords(100000000000)).toBe('');
      expect(numberToIndianWords(500)).toBe('Rupees Five Hundred Only');
      expect(numberToIndianWords(525)).toBe('Rupees Five Hundred and Twenty Five Only');
      expect(numberToIndianWords(1000)).toBe('Rupees One Thousand Only');
      expect(numberToIndianWords(100000)).toBe('Rupees One Lakh Only');
      expect(numberToIndianWords(10000000)).toBe('Rupees One Crore Only');
      expect(numberToIndianWords(123456789)).toBe('Rupees Twelve Crore Thirty Four Lakh Fifty Six Thousand Seven Hundred and Eighty Nine Only');
    });
  });

  describe('Domain-Restricted Vendor Contact Visibility (@procucev.com)', () => {
    const modeTestRfq: RFQItem = {
      id: 'rfq-domain-vis-1',
      rfqNumber: 'RFQ-DOM-001',
      title: 'Precision Valves Assembly',
      category: 'Industrial Valves',
      sourcingMode: 'mode_2',
      status: 'Quotes Pending',
      chasingActive: true,
      createdAt: '2026-10-01',
      targetDeliveryDate: '2026-11-15',
      budget: 500000,
      quotesCount: 0,
      quotes: [],
      extractedEntities: [],
      assignedVendors: [
        {
          id: 'v-net-1',
          name: 'Apex Precision Valves Pvt Ltd',
          companyName: 'Apex Precision Valves Pvt Ltd',
          email: 'bids@apexvalves.in',
          phone: '+91 98200 11223',
          source: 'procucev_network',
        },
        {
          id: 'v-own-1',
          name: 'Buyer Own Supplier',
          companyName: 'Buyer Own Supplier',
          email: 'sales@ownsupplier.com',
          phone: '+91 98111 22334',
          source: 'buyer_vendors',
        },
      ],
      followUpData: {
        rfqNumber: 'RFQ-DOM-001',
        totalInvited: 2,
        respondedCount: 0,
        autoChasingEnabled: true,
        callStats: { total: 2, connected: 0, avgDuration: '0m' },
        whatsappStats: { total: 2, delivered: 2, read: 0, replied: 0 },
        smsStats: { total: 2, delivered: 2, clicked: 0 },
        emailStats: { total: 2, delivered: 2, sent24h: 0, opened: 0 },
        vendors: [
          {
            vendorId: 'v-net-1',
            vendorName: 'Apex Precision Valves Pvt Ltd',
            companyName: 'Apex Precision Valves Pvt Ltd',
            contactPerson: 'Rohan Sharma',
            phone: '+91 98200 11223',
            email: 'bids@apexvalves.in',
            attemptsCount: 1,
            call: { status: 'not_dispatched', lastAttempt: '' },
            whatsapp: { status: 'pending', lastAttempt: '' },
            sms: { status: 'sent', lastAttempt: '2026-10-02' },
            emailSent: false,
            overallStatus: 'Pending',
            bidStatus: 'Pending',
            lastInteraction: '2026-10-02',
          },
          {
            vendorId: 'v-own-1',
            vendorName: 'Buyer Own Supplier',
            companyName: 'Buyer Own Supplier',
            contactPerson: 'Neha Verma',
            phone: '+91 98111 22334',
            email: 'sales@ownsupplier.com',
            attemptsCount: 1,
            call: { status: 'connected', lastAttempt: '2026-10-02' },
            whatsapp: { status: 'delivered', lastAttempt: '2026-10-02' },
            sms: { status: 'delivered', lastAttempt: '2026-10-02' },
            emailSent: true,
            overallStatus: 'Pending',
            bidStatus: 'Pending',
            lastInteraction: '2026-10-02',
          },
        ],
      },
    };

    it('shows vendor company name, email, and phone in Deep Dive and Call modal for verified @procucev.com buyer', () => {
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        currentUserSession: {
          role: 'buyer',
          email: 'sourcer@procucev.com',
          emailVerified: true,
          verificationStatus: 'VERIFIED',
        },
        rfqs: [modeTestRfq],
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: jest.fn(),
      });

      render(
        <RFQFollowUpDeepDiveModal
          isOpen={true}
          onClose={jest.fn()}
          rfq={modeTestRfq}
        />
      );

      expect(screen.getAllByText('Apex Precision Valves Pvt Ltd').length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText('bids@apexvalves.in')).toBeInTheDocument();
      expect(screen.getByText('+91 98200 11223')).toBeInTheDocument();
      expect(screen.getByText('sales@ownsupplier.com')).toBeInTheDocument();
      expect(screen.getByText('+91 98111 22334')).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.modals.followUp.procucevInternalViewBadge)).toBeInTheDocument();
      expect(screen.getByTestId('followup-export-sheet-btn')).toBeInTheDocument();
      expect(screen.getAllByRole('columnheader')).toHaveLength(11);

      // Open MultiChannelChaserModal via Call button and confirm phone number input is populated (hidePhone={false})
      const callButtons = screen.getAllByRole('button', { name: /^Call$/i });
      fireEvent.click(callButtons[0]);
      expect(screen.getByText('Target Vendor & Phone Number')).toBeInTheDocument();
      expect(screen.getByDisplayValue('+91 98200 11223')).toBeInTheDocument();
    });

    it('says the RFQ is closed instead of opening the call form when a buyer clicks Call on a closed RFQ', () => {
      const closedRfq = { ...modeTestRfq, status: 'Closed' as const };
      const showToast = jest.fn();
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        currentUserSession: { role: 'buyer', email: 'sourcer@procucev.com', emailVerified: true, verificationStatus: 'VERIFIED' },
        rfqs: [closedRfq],
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast,
      });

      render(<RFQFollowUpDeepDiveModal isOpen={true} onClose={jest.fn()} rfq={closedRfq} />);

      fireEvent.click(screen.getAllByRole('button', { name: /^Call$/i })[0]);
      expect(showToast).toHaveBeenCalledWith(STORE_MESSAGES.callNotPlacedTitle, STORE_MESSAGES.callRfqClosed, 'warning');
      expect(screen.queryByText('Target Vendor & Phone Number')).not.toBeInTheDocument();
    });

    it('masks Procucev vendor names and hides emails/phones in Deep Dive and Call modal for external buyers', () => {
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        currentUserSession: {
          role: 'buyer',
          email: 'procurement@externalcorp.com',
          emailVerified: true,
          verificationStatus: 'VERIFIED',
        },
        rfqs: [modeTestRfq],
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: jest.fn(),
      });

      render(
        <RFQFollowUpDeepDiveModal
          isOpen={true}
          onClose={jest.fn()}
          rfq={modeTestRfq}
        />
      );

      expect(screen.queryByText('Apex Precision Valves Pvt Ltd')).not.toBeInTheDocument();
      expect(screen.getByText('Procucev Verified Vendor #1')).toBeInTheDocument();
      expect(screen.queryByText(UI_STRINGS.modals.followUp.procucevInternalViewBadge)).not.toBeInTheDocument();
      expect(screen.queryByTestId('followup-export-sheet-btn')).not.toBeInTheDocument();
      expect(screen.getAllByRole('columnheader')).toHaveLength(9);
      expect(screen.queryByRole('columnheader', { name: 'Email' })).not.toBeInTheDocument();
      expect(screen.queryByText('Phone Number')).not.toBeInTheDocument();
      expect(screen.queryByText('bids@apexvalves.in')).not.toBeInTheDocument();
      expect(screen.queryByText(/\+91 98200 11223/)).not.toBeInTheDocument();
      expect(screen.queryByText('sales@ownsupplier.com')).not.toBeInTheDocument();
      expect(screen.queryByText(/\+91 98111 22334/)).not.toBeInTheDocument();

      // Open Call modal: phone must stay hidden (hidePhone={true})
      const callButtons = screen.getAllByRole('button', { name: /^Call$/i });
      fireEvent.click(callButtons[0]);
      expect(screen.getByText('Target Vendor')).toBeInTheDocument();
      expect(screen.queryByText('Target Vendor & Phone Number')).not.toBeInTheDocument();
      expect(screen.queryByText(/\+91 98200 11223/)).not.toBeInTheDocument();
      expect(screen.queryByDisplayValue('+91 98200 11223')).not.toBeInTheDocument();
    });

    it('hides vendor contacts when @procucev.com buyer session is unverified (pending OTP)', () => {
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        currentUserSession: {
          role: 'buyer',
          email: 'unverified@procucev.com',
          emailVerified: false,
          verificationStatus: 'PENDING_EMAIL_OTP',
        },
        rfqs: [modeTestRfq],
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: jest.fn(),
      });

      render(
        <RFQFollowUpDeepDiveModal
          isOpen={true}
          onClose={jest.fn()}
          rfq={modeTestRfq}
        />
      );

      expect(screen.queryByText('Apex Precision Valves Pvt Ltd')).not.toBeInTheDocument();
      expect(screen.getByText('Procucev Verified Vendor #1')).toBeInTheDocument();
      expect(screen.queryByText(UI_STRINGS.modals.followUp.emailLabel)).not.toBeInTheDocument();
      expect(screen.queryByText('bids@apexvalves.in')).not.toBeInTheDocument();
      expect(screen.queryByText(/\+91 98200 11223/)).not.toBeInTheDocument();
    });

    it('isolates Procucev vendor names, emails, and phones in LiveOutreachModal for external vs verified @procucev.com buyers', () => {
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        currentUserSession: {
          role: 'buyer',
          email: 'buyer@external-domain.org',
          emailVerified: true,
        },
        rfqs: [modeTestRfq],
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: jest.fn(),
      });

      const { unmount } = render(
        <LiveOutreachModal
          isOpen={true}
          onClose={jest.fn()}
          rfqs={[modeTestRfq]}
          onOpenDeepDive={jest.fn()}
        />
      );

      expect(screen.queryByText('Apex Precision Valves Pvt Ltd')).not.toBeInTheDocument();
      expect(screen.getByText('Procucev Verified Vendor #1')).toBeInTheDocument();
      expect(screen.getByText('Buyer Own Supplier')).toBeInTheDocument();

      // Switch to All Records Table and verify email/phone are not exposed
      fireEvent.click(screen.getByRole('button', { name: /All Records Table/i }));
      expect(screen.queryByText('bids@apexvalves.in')).not.toBeInTheDocument();
      expect(screen.queryByText('+91 98200 11223')).not.toBeInTheDocument();
      unmount();

      // Re-render as verified @procucev.com buyer
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        currentUserSession: {
          role: 'buyer',
          email: 'verified.buyer@procucev.com',
          emailVerified: true,
        },
        rfqs: [modeTestRfq],
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: jest.fn(),
      });

      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={jest.fn()}
          rfqs={[modeTestRfq]}
          onOpenDeepDive={jest.fn()}
        />
      );

      expect(screen.getByText('Apex Precision Valves Pvt Ltd')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /All Records Table/i }));
      expect(screen.getByText('bids@apexvalves.in')).toBeInTheDocument();
      expect(screen.getByText('+91 98200 11223')).toBeInTheDocument();
    });

    it('covers edge branches for pre-masked names, nullish assignedVendors, string entries, and missing contacts', () => {
      const edgeRfq: RFQItem = {
        ...modeTestRfq,
        id: 'rfq-domain-edge-1',
        rfqNumber: 'RFQ-EDGE-1',
        sourcingMode: 'mode_3',
        assignedVendors: [
          null as any,
          'String Buyer Vendor' as any,
          { id: 'v-cm-src', name: 'CM Uploaded Supplier', source: 'category_manager_upload' },
          { id: 'v-cat-tag', name: 'Tagged Net Vendor', vendorCategory: 'Procucev Network' },
        ],
        followUpData: {
          ...modeTestRfq.followUpData!,
          vendors: [
            {
              vendorId: '',
              vendorName: 'Procucev Verified Vendor #9',
              contactPerson: '',
              phone: '',
              email: '',
              attemptsCount: 0,
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'not_dispatched', lastAttempt: '' },
              sms: { status: 'not_dispatched', lastAttempt: '' },
              emailSent: false,
              overallStatus: 'Pending',
              bidStatus: 'Pending',
              lastInteraction: '',
            },
            {
              vendorId: 'v-cm-src',
              vendorName: 'CM Uploaded Supplier',
              contactPerson: '',
              phone: '',
              email: '',
              attemptsCount: 0,
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'not_dispatched', lastAttempt: '' },
              sms: { status: 'not_dispatched', lastAttempt: '' },
              emailSent: false,
              overallStatus: 'Pending',
              bidStatus: 'Pending',
              lastInteraction: '',
            },
          ],
        },
      };

      // 1. Authorized buyer with missing email/phone covers Not Recorded fallbacks & WA/SMS undefined phone
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        currentUserSession: { role: 'buyer', email: 'ops@procucev.com', emailVerified: true },
        rfqs: [edgeRfq],
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: jest.fn(),
      });
      const { unmount: unmountAuth } = render(
        <RFQFollowUpDeepDiveModal isOpen={true} onClose={jest.fn()} rfq={edgeRfq} />
      );
      expect(screen.getAllByText('CM Uploaded Supplier').length).toBeGreaterThanOrEqual(1);
      // Click WhatsApp & SMS with empty resolvedVendorPhone
      fireEvent.click(screen.getAllByText('WhatsApp')[0]);
      fireEvent.click(screen.getByText('Cancel'));
      fireEvent.click(screen.getAllByText('SMS')[0]);
      fireEvent.click(screen.getByText('Cancel'));
      unmountAuth();

      // 2. External buyer with pre-masked vendor name preserves pre-masked string across DeepDive & LiveOutreach
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        currentUserSession: { role: 'buyer', email: 'ext@vendor-client.com', emailVerified: true },
        rfqs: [edgeRfq],
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: jest.fn(),
      });
      const { unmount: unmountExt } = render(
        <RFQFollowUpDeepDiveModal isOpen={true} onClose={jest.fn()} rfq={edgeRfq} />
      );
      expect(screen.getByText('Procucev Verified Vendor #9')).toBeInTheDocument();
      expect(screen.queryByText('CM Uploaded Supplier')).not.toBeInTheDocument();
      unmountExt();

      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={jest.fn()}
          rfqs={[edgeRfq, { ...edgeRfq, id: 'rfq-no-assigned', rfqNumber: 'RFQ-EDGE-2', assignedVendors: undefined, followUpData: undefined } as any]}
          onOpenDeepDive={jest.fn()}
        />
      );
      expect(screen.getByText('Procucev Verified Vendor #9')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /All Records Table/i }));
      expect(screen.getByText('Procucev Verified Vendor #9')).toBeInTheDocument();
    });

    it('gates Follow-Up Hub All Records search and DeepDive assignedVendors aliases cleanly between @procucev.com and external buyers', () => {
      const aliasRfq: RFQItem = {
        ...modeTestRfq,
        id: 'rfq-alias-1',
        rfqNumber: 'RFQ-ALIAS-1',
        assignedVendors: [
          {
            id: 'v-alias-proc',
            name: 'Excel Engineers',
            vendorCategory: 'Procucev Network',
            corporateEmail: 'excel@engineers.in',
            mobileNumber: '9849040874',
          } as any,
        ],
        followUpData: {
          ...modeTestRfq.followUpData!,
          vendors: [
            {
              vendorId: 'v-alias-proc',
              vendorName: 'Excel Engineers',
              contactPerson: 'M. Verma',
              phone: '',
              email: 'Not recorded',
              attemptsCount: 1,
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'pending', lastAttempt: '' },
              sms: { status: 'sent', lastAttempt: '' },
              emailSent: false,
              overallStatus: 'Pending',
              bidStatus: 'Pending',
              lastInteraction: '',
            },
            {
              vendorId: 'v-own-1',
              vendorName: 'Buyer Listed Co',
              contactPerson: 'R. Mehta',
              phone: '9911223344',
              email: 'owner@buyerlisted.com',
              attemptsCount: 1,
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'pending', lastAttempt: '' },
              sms: { status: 'sent', lastAttempt: '' },
              emailSent: false,
              overallStatus: 'Pending',
              bidStatus: 'Pending',
              lastInteraction: '',
            },
          ],
        },
      };

      // 1. @procucev.com buyer sees corporateEmail & mobileNumber hydrated from assignedVendors and never sees fake 'Not recorded'
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        currentUserSession: { role: 'buyer', email: 'buyer@procucev.com', emailVerified: true },
        rfqs: [aliasRfq],
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: jest.fn(),
      });
      const { unmount: unmountProc } = render(
        <RFQFollowUpDeepDiveModal isOpen={true} onClose={jest.fn()} rfq={aliasRfq} />
      );
      expect(screen.getByTestId('followup-vendor-email-v-alias-proc')).toHaveTextContent('excel@engineers.in');
      expect(screen.getByTestId('followup-vendor-phone-v-alias-proc')).toHaveTextContent('9849040874');
      unmountProc();

      // 2. External @gmail.com buyer cannot search by hidden phone/email in All Records Table and sees zero emails/phones
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        currentUserSession: { role: 'buyer', email: 'external@gmail.com', emailVerified: true },
        rfqs: [aliasRfq],
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: jest.fn(),
      });
      render(
        <LiveOutreachModal
          isOpen={true}
          onClose={jest.fn()}
          rfqs={[aliasRfq]}
          onOpenDeepDive={jest.fn()}
        />
      );
      fireEvent.click(screen.getByRole('button', { name: /All Records Table/i }));
      expect(screen.queryByText('excel@engineers.in')).not.toBeInTheDocument();
      expect(screen.queryByText('9849040874')).not.toBeInTheDocument();
      expect(screen.queryByText('owner@buyerlisted.com')).not.toBeInTheDocument();
      expect(screen.queryByText('9911223344')).not.toBeInTheDocument();

      const searchInput = screen.getByPlaceholderText(/Search across all RFQs by number/i);
      fireEvent.change(searchInput, { target: { value: '9911223344' } });
      expect(screen.queryByText('Buyer Listed Co')).not.toBeInTheDocument();
    });

    it('renders Quote Submitted and STOPPED (QUOTED) pills, filters by search, and exports CSV for @procucev.com buyer', () => {
      const quotedRfq: RFQItem = {
        id: 'rfq-quoted-sheet',
        rfqNumber: 'RFQ-QUOTED-1',
        title: 'Quoted Sheet RFQ',
        category: 'IT',
        createdAt: '2026-12-09T12:30:00.000Z', // 6:00 PM IST
        sourcingMode: 'mode_2',
        quotes: [
          {
            vendorId: 'v-q-1',
            vendorName: 'Quoted Vendor Ltd',
            unitPrice: 100,
            totalPrice: 100,
            leadTimeDays: 5,
          } as any,
        ],
        followUpData: {
          rfqNumber: 'RFQ-QUOTED-1',
          totalInvited: 2,
          respondedCount: 1,
          autoChasingEnabled: true,
          callStats: { total: 2, connected: 1, avgDuration: '30s' },
          whatsappStats: { total: 2, sent: 1, delivered: 1, read: 0, replied: 0 },
          smsStats: { total: 2, sent: 2, delivered: 2, clicked: 0 },
          emailStats: { total: 2, sent24h: 0, opened: 0 },
          vendors: [
            {
              vendorId: 'v-q-1',
              vendorName: 'Quoted Vendor Ltd',
              vendorEmail: 'sales@quoted.in',
              phone: '9800011122',
              bidStatus: 'Quote Submitted',
              overallStatus: 'Responded',
              lastInteraction: '2026-12-09T13:00:00.000Z',
              sms: { status: 'sent', lastAttempt: '2026-12-09T12:35:00.000Z' },
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'not_dispatched', lastAttempt: '' },
              email24h: { status: 'pending', lastAttempt: '', is24hReminderSent: false },
            } as any,
            {
              vendorId: 'v-nq-2',
              vendorName: 'Pending Vendor Co',
              vendorEmail: 'info@pending.in',
              phone: '9800033344',
              bidStatus: 'Not Quoted',
              overallStatus: 'Pending',
              lastInteraction: '',
              sms: { status: 'delivered', lastAttempt: '2026-12-09T12:35:00.000Z' },
              call: { status: 'no_answer', lastAttempt: '2026-12-10T06:30:00.000Z' },
              whatsapp: { status: 'delivered', lastAttempt: '2026-12-10T12:30:00.000Z' },
              email24h: { status: 'pending', lastAttempt: '', is24hReminderSent: false },
            } as any,
          ],
        },
      } as unknown as RFQItem;

      const showToastMock = jest.fn();
      (storeModule.useApp as jest.Mock).mockReturnValue({
        currentRole: 'buyer',
        currentUserSession: { role: 'buyer', email: 'ops@procucev.com', emailVerified: true },
        rfqs: [quotedRfq],
        setSelectedRFQForDeepDive: jest.fn(),
        triggerChannelChaser: jest.fn(),
        triggerBatchChannelChaser: jest.fn(),
        showToast: showToastMock,
      });

      const originalCreateObjectURL = URL.createObjectURL;
      const originalRevokeObjectURL = URL.revokeObjectURL;
      URL.createObjectURL = jest.fn(() => 'blob:mock-sheet');
      URL.revokeObjectURL = jest.fn();

      try {
        render(<RFQFollowUpDeepDiveModal isOpen={true} onClose={jest.fn()} rfq={quotedRfq} />);

        expect(screen.getByText('Quote Submitted')).toBeInTheDocument();
        expect(screen.getByText('Not Quoted')).toBeInTheDocument();
        expect(screen.getAllByText('STOPPED (QUOTED)').length).toBeGreaterThanOrEqual(3);
        expect(screen.getByText('NO ANSWER')).toBeInTheDocument();
        expect(screen.getAllByText('DELIVERED')).toHaveLength(2);
        expect(screen.getByText('PENDING 24H')).toBeInTheDocument();

        // 6:00 PM IST created -> AI Call 12:00 pm IST next day, WhatsApp 06:00 pm IST next day
        expect(screen.getByTestId('next-follow-up-call')).toHaveTextContent('10 Dec 2026, 12:00 pm IST');
        expect(screen.getByTestId('next-follow-up-whatsapp')).toHaveTextContent('10 Dec 2026, 06:00 pm IST');

        // Search by email
        const searchBox = screen.getByPlaceholderText(UI_STRINGS.modals.followUp.searchPlaceholderInternal);
        fireEvent.change(searchBox, { target: { value: 'sales@quoted.in' } });
        expect(screen.getByText('Quoted Vendor Ltd')).toBeInTheDocument();
        expect(screen.queryByText('Pending Vendor Co')).not.toBeInTheDocument();

        // Export Sheet CSV
        fireEvent.click(screen.getByTestId('followup-export-sheet-btn'));
        expect(URL.createObjectURL).toHaveBeenCalled();
        expect(showToastMock).toHaveBeenCalledWith('Follow-up sheet exported.', 'success');
      } finally {
        URL.createObjectURL = originalCreateObjectURL;
        URL.revokeObjectURL = originalRevokeObjectURL;
      }
    });

    it('renders Email action button and opens contact popup only for buyer-owned vendors', () => {
      const triggerChannelChaserMock = jest.fn();
      (storeModule.useApp as jest.Mock).mockReturnValue({
        rfqs: [
          {
            id: 'rfq-own-net',
            rfqNumber: 'RFQ-MIXED-01',
            title: 'Mixed Vendor RFQ',
            createdAt: '2026-12-10T06:00:00Z',
            targetDeliveryDate: '2026-12-30',
            sourcingMode: 'mode_2',
            assignedVendors: [{ id: 'v-own', name: 'Own Roster Co' }],
            followUpData: {
              rfqNumber: 'RFQ-MIXED-01',
              totalInvited: 2,
              respondedCount: 0,
              callStats: { total: 2, connected: 0, avgDuration: '0m' },
              whatsappStats: { total: 2, delivered: 0, read: 0, replied: 0 },
              smsStats: { total: 2, delivered: 0, clicked: 0 },
              vendors: [
                {
                  vendorId: 'v-own',
                  vendorName: 'Own Roster Co',
                  email: 'own@roster.com',
                  phone: '+91 98765 00001',
                  sms: { status: 'sent' },
                  call: { status: 'not_dispatched' },
                  whatsapp: { status: 'queued' },
                },
                {
                  vendorId: 'v-net',
                  vendorName: 'Procucev Network Co',
                  email: 'hidden@network.com',
                  phone: '+91 99999 00002',
                  sms: { status: 'sent' },
                  call: { status: 'not_dispatched' },
                  whatsapp: { status: 'queued' },
                },
              ],
            },
          },
        ],
        buyerVendors: [{ id: 'v-own', name: 'Own Roster Co', email: 'own@roster.com', phone: '+91 98765 00001' }],
        currentRole: 'buyer',
        currentUserSession: { role: 'buyer', email: 'buyer@co.com' },
        triggerChannelChaser: triggerChannelChaserMock,
        showToast: jest.fn(),
        setSelectedRFQForDeepDive: jest.fn(),
      });

      render(
        <RFQFollowUpDeepDiveModal
          isOpen
          onClose={jest.fn()}
          rfq={{ id: 'rfq-own-net', rfqNumber: 'RFQ-MIXED-01' } as unknown as React.ComponentProps<typeof RFQFollowUpDeepDiveModal>['rfq']}
        />
      );

      // Buyer-owned vendor name is clickable and opens Vendor Contact Details popup
      const ownBtn = screen.getByRole('button', { name: 'Own Roster Co' });
      fireEvent.click(ownBtn);
      expect(screen.getByRole('dialog', { name: 'Vendor Contact Details' })).toBeInTheDocument();
      expect(screen.getByText('own@roster.com')).toBeInTheDocument();
      expect(screen.getByText('+91 98765 00001')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('dialog', { name: 'Vendor Contact Details' })).not.toBeInTheDocument();

      // Procucev network vendor name is anonymized and not clickable
      expect(screen.queryByRole('button', { name: /Procucev Network Co|Procucev Verified Vendor/i })).not.toBeInTheDocument();
      expect(screen.queryByText('hidden@network.com')).not.toBeInTheDocument();

      // Actions column includes Email button and dispatches email chaser
      const emailButtons = screen.getAllByRole('button', { name: 'Email' });
      expect(emailButtons.length).toBe(2);
      fireEvent.click(emailButtons[0]);
      expect(screen.getByText(/Dispatch AI Follow-Up \(EMAIL\)/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Send Email Reminder/i }));
      expect(triggerChannelChaserMock).toHaveBeenCalledWith(
        'RFQ-MIXED-01',
        'email',
        'Own Roster Co',
        expect.any(String),
        false,
        'v-own'
      );
    });

    it('unblocks Internal Vendor (vendor_master_ingestion) contact details popup in Mode 2 RFQFollowUpDeepDiveModal', () => {
      const internalRfq: RFQItem = {
        id: 'rfq-internal-m2',
        rfqNumber: 'RFQ-INT-M2',
        title: 'Internal Vendor Mode 2 Test',
        category: 'Customised Parts',
        budget: 100000,
        status: 'Quotes Pending',
        sourcingMode: 'mode_2',
        createdAt: '2026-12-10T10:00:00.000Z',
        assignedVendors: [],
        quotes: [],
        followUpData: {
          vendors: [
            {
              vendorId: 'v-int-master',
              vendorName: 'Govardhan Solutions pvt LTD',
              contactPerson: 'Govardhan',
              email: 'govardhan.kilari@procucev.com',
              phone: '+91 9966766905',
              source: 'vendor_master_ingestion',
              isBuyerUploaded: true,
              sms: { status: 'sent' },
              call: { status: 'not_dispatched' },
              whatsapp: { status: 'queued' },
            } as unknown as NonNullable<RFQItem['followUpData']>['vendors'][number],
          ],
        },
      } as unknown as RFQItem;

      (storeModule.useApp as jest.Mock).mockReturnValue({
        rfqs: [internalRfq],
        buyerVendors: [],
        currentRole: 'buyer',
        currentUserSession: { role: 'buyer', email: 'veera@external-buyer.in' },
        triggerChannelChaser: jest.fn(),
        showToast: jest.fn(),
        setSelectedRFQForDeepDive: jest.fn(),
      });

      render(<RFQFollowUpDeepDiveModal isOpen rfq={internalRfq} onClose={jest.fn()} />);

      const vendorBtn = screen.getByRole('button', { name: 'Govardhan Solutions pvt LTD' });
      fireEvent.click(vendorBtn);
      expect(screen.getByRole('dialog', { name: 'Vendor Contact Details' })).toBeInTheDocument();
      expect(screen.getByText('govardhan.kilari@procucev.com')).toBeInTheDocument();
      expect(screen.getByText('+91 9966766905')).toBeInTheDocument();
    });

    it('unmasks persisted confidential snapshot names for authorized Mode 3 viewers and filters SMS tab strictly to dispatched rows', () => {
      const rfq = {
        id: 'rfq-m3-unmask',
        rfqNumber: 'RFQ-M3-UNMASK',
        title: 'Mode 3 Unmask Snapshot',
        sourcingMode: 'mode_3',
        createdAt: '2026-12-22T12:00:00.000Z',
        assignedVendors: [
          {
            id: 'v-snap-1',
            name: 'Unmasked Motors Pvt Ltd',
            companyName: 'Unmasked Motors Pvt Ltd',
            email: 'sales@unmaskedmotors.in',
            phone: '9876500001',
          },
          {
            id: 'v-priv-1',
            name: 'Buyer Private Co',
            companyName: 'Buyer Private Co',
            email: 'desk@buyerpriv.in',
            phone: '9876500002',
            source: 'buyer_uploaded',
            isBuyerUploaded: true,
          },
        ],
        quotes: [],
        followUpData: {
          rfqNumber: 'RFQ-M3-UNMASK',
          totalInvited: 2,
          vendors: [
            {
              vendorId: 'v-snap-1',
              vendorName: 'Procucev Verified Vendor #1',
              companyName: 'Procucev Verified Vendor #1',
              vendorCategory: 'Procucev Network',
              sms: { status: 'sent', lastAttempt: '' },
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'pending', lastAttempt: '' },
            },
          ],
        },
      } as unknown as RFQItem;

      (storeModule.useApp as jest.Mock).mockReturnValue({
        rfqs: [rfq],
        buyerVendors: [{ id: 'v-snap-1', name: 'Roster Motors Pvt Ltd', email: 'r@m.in', phone: '90000' }],
        activeBuyerAccount: { id: 'b-m3', unlimitedRfqAccess: true, rfqMode: 'mode_3' },
        currentRole: 'buyer',
        currentUserSession: { role: 'buyer', email: 'proc@external-m3.com', emailVerified: true },
        triggerChannelChaser: jest.fn(),
        showToast: jest.fn(),
        setSelectedRFQForDeepDive: jest.fn(),
      });

      render(<RFQFollowUpDeepDiveModal isOpen rfq={rfq} onClose={jest.fn()} />);

      // Unmasks snapshot via assignedObj and shows merged private vendor in All Channels (2)
      expect(screen.getByText('All Channels (2)')).toBeInTheDocument();
      expect(screen.getByText('Unmasked Motors Pvt Ltd')).toBeInTheDocument();
      expect(screen.getByText('Buyer Private Co')).toBeInTheDocument();

      // SMS 5m tab hides un-dispatched merged private row
      fireEvent.click(screen.getByRole('button', { name: /SMS 5m/i }));
      expect(screen.getByText('Unmasked Motors Pvt Ltd')).toBeInTheDocument();
      expect(screen.queryByText('Buyer Private Co')).not.toBeInTheDocument();
    });

    it('classifies Mode 0, excel-source, and masked rows as Procucev Vendors and keeps unsent tab counts at 0', () => {
      const mode0Rfq = {
        id: 'rfq-m0-source',
        rfqNumber: 'RFQ-M0-SRC',
        title: 'Mode 0 Source Check',
        sourcingMode: 'mode_0',
        status: 'Quotes Pending',
        createdAt: '2026-12-23T09:53:00.000Z',
        targetDeliveryDate: '2026-12-24',
        assignedVendors: [],
        quotes: [],
        followUpData: {
          rfqNumber: 'RFQ-M0-SRC',
          totalInvited: 3,
          smsStats: { total: 3, delivered: 0, sent: 0, clicked: 0 },
          whatsappStats: { total: 3, delivered: 0, sent: 0, read: 0, replied: 0 },
          callStats: { total: 0, connected: 0, avgDuration: null },
          emailStats: { total: 3, delivered: 0, sent24h: 0, opened: 0 },
          vendors: [
            {
              vendorId: 'v-m0-fallback',
              vendorName: 'Procucev Verified Vendor #1',
              companyName: 'Procucev Verified Vendor #1',
              sms: { status: 'pending', lastAttempt: '' },
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'queued', lastAttempt: '' },
            },
            {
              vendorId: 'v-m0-excel',
              vendorName: 'Legacy Excel Network Supplier',
              companyName: 'Legacy Excel Network Supplier',
              source: 'excel',
              sms: { status: 'pending', lastAttempt: '' },
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'queued', lastAttempt: '' },
            },
            {
              vendorId: 'v-m0-stamped',
              vendorName: 'Procucev Verified Vendor #3',
              companyName: 'Procucev Verified Vendor #3',
              vendorCategory: 'Procucev Network',
              isProcucevNetwork: true,
              sms: { status: 'pending', lastAttempt: '' },
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'queued', lastAttempt: '' },
            },
          ],
        },
      } as unknown as RFQItem;

      (storeModule.useApp as jest.Mock).mockReturnValue({
        rfqs: [mode0Rfq],
        buyerVendors: [],
        activeBuyerAccount: { id: 'b-ext', rfqMode: 'mode_0' },
        currentRole: 'buyer',
        currentUserSession: { role: 'buyer', email: 'buyer@externalcorp.com', emailVerified: true },
        triggerChannelChaser: jest.fn(),
        showToast: jest.fn(),
        setSelectedRFQForDeepDive: jest.fn(),
      });

      const { unmount } = render(<RFQFollowUpDeepDiveModal isOpen rfq={mode0Rfq} onClose={jest.fn()} />);

      expect(screen.getByTestId('vendor-type-v-m0-fallback')).toHaveTextContent('Procucev Vendors');
      expect(screen.getByTestId('vendor-type-v-m0-excel')).toHaveTextContent('Procucev Vendors');
      expect(screen.getByTestId('vendor-type-v-m0-stamped')).toHaveTextContent('Procucev Vendors');

      // All unsent channel tabs consistently show (0) instead of falling back to total (3)
      expect(screen.getByRole('button', { name: /All Channels \(3\)/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /SMS 5m \(0\)/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /AI Call 6h \(0\)/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /WhatsApp 12h \(0\)/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /24h Reminder \(0\)/i })).toBeInTheDocument();
      unmount();

      // Last-resort fallback: masked prefix classifies as Procucev even under mode_1 with no flags
      const maskedMode1Rfq = {
        ...mode0Rfq,
        id: 'rfq-m1-masked',
        rfqNumber: 'RFQ-M1-MASK',
        sourcingMode: 'mode_1',
        followUpData: {
          ...mode0Rfq.followUpData,
          totalInvited: 1,
          vendors: [
            {
              vendorId: 'v-m1-masked',
              vendorName: 'Procucev Verified Vendor #1',
              sms: { status: 'pending', lastAttempt: '' },
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'queued', lastAttempt: '' },
            },
          ],
        },
      } as unknown as RFQItem;

      render(<RFQFollowUpDeepDiveModal isOpen rfq={maskedMode1Rfq} onClose={jest.fn()} />);
      expect(screen.getByTestId('vendor-type-v-m1-masked')).toHaveTextContent('Procucev Vendors');
    });

    it('shows Awaiting Evaluation bid status for Evaluate & Send Mode 3 Procucev vendors pending evaluation', () => {
      const m3EvalFirstRfq = {
        id: 'rfq-m3-awaiting',
        rfqNumber: 'RFQ-M3-AWAIT',
        title: 'Mode 3 Awaiting Eval',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: 'evaluate_and_send',
        createdAt: '2026-12-27T10:00:00Z',
        assignedVendors: [],
        quotes: [],
        followUpData: {
          rfqNumber: 'RFQ-M3-AWAIT',
          totalInvited: 1,
          respondedCount: 0,
          callStats: { total: 1, connected: 0 },
          whatsappStats: { total: 1, delivered: 0, read: 0, replied: 0 },
          smsStats: { total: 1, delivered: 0, clicked: 0 },
          emailStats: { total: 1, delivered: 0, opened: 0 },
          vendors: [
            {
              vendorId: 'v-m3-await',
              vendorName: 'Procucev Verified Vendor #1',
              isProcucevNetwork: true,
              evaluationGateStatus: 'Awaiting Evaluation',
              sms: { status: 'pending', lastAttempt: '' },
              call: { status: 'not_dispatched', lastAttempt: '' },
              whatsapp: { status: 'queued', lastAttempt: '' },
            },
          ],
        },
      } as unknown as RFQItem;

      render(<RFQFollowUpDeepDiveModal isOpen rfq={m3EvalFirstRfq} onClose={jest.fn()} />);
      expect(screen.getByTestId('followup-bid-status-v-m3-await')).toHaveTextContent('Awaiting Evaluation');
    });
  });
});
