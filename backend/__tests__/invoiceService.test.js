const { generateReceiptPdf, generatePureReceiptPdf, formatReceiptStatus, computeInvoiceGstBreakdown } = require('../src/services/invoiceService');

describe('invoiceService', () => {
  describe('computeInvoiceGstBreakdown', () => {
    it('backs out 18% GST from GST-inclusive Connect amount (₹8,848.82) without double-taxing', () => {
      expect(computeInvoiceGstBreakdown({ amount: 8848.82 }, 0.18)).toEqual({
        baseAmount: 7499,
        gstAmount: 1349.82,
        gstPercent: 18,
        totalAmount: 8848.82,
      });
    });

    it('uses explicit baseAmount and gstAmount when already persisted', () => {
      expect(computeInvoiceGstBreakdown({ amount: 8848.82, baseAmount: 7499, gstAmount: 1349.82 })).toEqual({
        baseAmount: 7499,
        gstAmount: 1349.82,
        gstPercent: 18,
        totalAmount: 8848.82,
      });
    });
  });

  describe('formatReceiptStatus', () => {
    it('should return "Paid & Activated" for activated payment links', () => {
      const link = { activated: true, status: 'PAID' };
      expect(formatReceiptStatus(link)).toBe('Paid & Activated');
    });

    it('should return "Paid" for status=paid', () => {
      const link = { activated: false, status: 'paid' };
      expect(formatReceiptStatus(link)).toBe('Paid');
    });

    it('should return "Cancelled" for cancelled status', () => {
      const link = { status: 'cancelled' };
      expect(formatReceiptStatus(link)).toBe('Cancelled');
    });

    it('should return "Cancelled" for canceled status', () => {
      const link = { status: 'canceled' };
      expect(formatReceiptStatus(link)).toBe('Cancelled');
    });

    it('should return "Failed" for expired status', () => {
      const link = { status: 'expired' };
      expect(formatReceiptStatus(link)).toBe('Failed');
    });

    it('should return "Failed" for failed status', () => {
      const link = { status: 'failed' };
      expect(formatReceiptStatus(link)).toBe('Failed');
    });

    it('should return "Unpaid / Pending" for pending status', () => {
      const link = { status: 'pending' };
      expect(formatReceiptStatus(link)).toBe('Unpaid / Pending');
    });

    it('should return "Unpaid / Pending" for created status', () => {
      const link = { status: 'created' };
      expect(formatReceiptStatus(link)).toBe('Unpaid / Pending');
    });

    it('should return "Unpaid / Pending" for active status (not activated)', () => {
      const link = { activated: false, status: 'active' };
      expect(formatReceiptStatus(link)).toBe('Unpaid / Pending');
    });

    it('should return "Unpaid / Pending" for missing status', () => {
      const link = { activated: false };
      expect(formatReceiptStatus(link)).toBe('Unpaid / Pending');
    });

    it('should return "Unpaid / Pending" for null link', () => {
      expect(formatReceiptStatus(null)).toBe('Unpaid / Pending');
    });

    it('should return "Unpaid / Pending" for undefined link', () => {
      expect(formatReceiptStatus(undefined)).toBe('Unpaid / Pending');
    });

    it('should handle case-insensitive status strings', () => {
      expect(formatReceiptStatus({ status: 'PAID' })).toBe('Paid');
      expect(formatReceiptStatus({ status: 'CANCELLED' })).toBe('Cancelled');
      expect(formatReceiptStatus({ status: 'EXPIRED' })).toBe('Failed');
    });

    it('should return status string for unrecognized status', () => {
      const link = { status: 'unknown_status' };
      expect(formatReceiptStatus(link)).toBe('unknown_status');
    });
  });

  describe('generatePureReceiptPdf', () => {
    it('should generate a valid PDF buffer', () => {
      const link = {
        id: 'pl-test-123',
        zohoPaymentLinkId: 'zoho-123',
        planId: 'connect',
        amount: 11800,
        status: 'paid',
        updatedAt: new Date().toISOString(),
      };
      const pdf = generatePureReceiptPdf({
        link,
        payerName: 'Acme (India) \\ Ltd',
        payerEmail: 'acme@example.com',
        planLabel: 'Connect Plan',
      });
      expect(Buffer.isBuffer(pdf)).toBe(true);
      expect(pdf.subarray(0, 4).toString('utf8')).toBe('%PDF');
      const text = pdf.toString('utf8');
      expect(text).toContain('Procucev');
      expect(text).toContain('Acme \\(India\\) \\\\ Ltd');
      expect(text).toContain('acme@example.com');
      expect(text).toContain('Rs. 11800.00');
    });

    test('generates valid PDF buffer when optional fields are omitted', () => {
      const pdf = generatePureReceiptPdf({});
      expect(Buffer.isBuffer(pdf)).toBe(true);
      expect(pdf.subarray(0, 4).toString('utf8')).toBe('%PDF');
    });

    test('formats unpaid active payment link status as Unpaid / Pending instead of active', () => {
      expect(formatReceiptStatus({ status: 'active', activated: false })).toBe('Unpaid / Pending');
      expect(formatReceiptStatus({ status: 'created' })).toBe('Unpaid / Pending');
      expect(formatReceiptStatus({ status: 'pending' })).toBe('Unpaid / Pending');
      expect(formatReceiptStatus({ status: 'cancelled' })).toBe('Cancelled');
      expect(formatReceiptStatus({ status: 'canceled' })).toBe('Cancelled');
      expect(formatReceiptStatus({ status: 'expired' })).toBe('Failed');
      expect(formatReceiptStatus({ status: 'paid' })).toBe('Paid');
      expect(formatReceiptStatus({ status: 'active', activated: true })).toBe('Paid & Activated');
      expect(formatReceiptStatus({ status: 'failed' })).toBe('Failed');

      const pdf = generatePureReceiptPdf({
        link: { id: 'pl-active-1', planId: 'connect', amount: 8848.82, status: 'active', activated: false },
        payerName: 'procucev',
      });
      const text = pdf.toString('utf8');
      expect(text).toContain('Unpaid / Pending');
      expect(text).not.toContain('(active)');
    });
  });

  describe('generateReceiptPdf', () => {
    test('returns a non-empty PDF buffer starting with the %PDF magic bytes', async () => {
      const link = {
        id: 'pl-test-1',
        zohoPaymentLinkId: 'zoho-1',
        planId: 'connect',
        amount: 2.36,
        status: 'paid',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const pdf = await generateReceiptPdf({
        link,
        payerName: 'Test Vendor Co',
        payerEmail: 'vendor@example.com',
        planLabel: 'Connect Model (Marketplace Expansion)',
      });

      expect(pdf).toBeInstanceOf(Buffer);
      expect(pdf.length).toBeGreaterThan(0);
      expect(pdf.toString('utf8').includes('PDF')).toBe(true);
    });

    it('should include payer name in PDF', () => {
      const link = {
        id: 'pl-test-123',
        status: 'paid',
      };
      const pdf = generatePureReceiptPdf({
        link,
        payerName: 'Acme Corp',
        payerEmail: 'contact@acme.com',
        planLabel: 'Connect',
      });

      expect(pdf.toString('utf8')).toContain('Acme Corp');
    });

    it('should include payer email in PDF when provided', () => {
      const link = {
        id: 'pl-test-123',
        status: 'paid',
      };
      const pdf = generatePureReceiptPdf({
        link,
        payerName: 'Test Vendor',
        payerEmail: 'vendor@example.com',
        planLabel: 'Select',
      });

      expect(pdf.toString('utf8')).toContain('vendor@example.com');
    });

    it('should include plan label in PDF', () => {
      const link = {
        id: 'pl-test-123',
        planId: 'select',
        status: 'paid',
      };
      const pdf = generatePureReceiptPdf({
        link,
        payerName: 'Test',
        payerEmail: 'test@test.com',
        planLabel: 'Select Model - 50 Credits',
      });

      expect(pdf.toString('utf8')).toContain('Select');
    });

    it('should include amount in PDF', () => {
      const link = {
        id: 'pl-test-123',
        amount: 11800,
        status: 'paid',
      };
      const pdf = generatePureReceiptPdf({
        link,
        payerName: 'Test',
        payerEmail: 'test@test.com',
        planLabel: 'Connect',
      });

      expect(pdf.toString('utf8')).toContain('11800');
    });

    it('should include payment status in PDF', () => {
      const link = {
        id: 'pl-test-123',
        status: 'paid',
        activated: true,
      };
      const pdf = generatePureReceiptPdf({
        link,
        payerName: 'Test',
        payerEmail: 'test@test.com',
        planLabel: 'Connect',
      });

      const pdfText = pdf.toString('utf8');
      expect(pdfText).toContain('Paid & Activated');
    });

    it('should include payment reference IDs in PDF', () => {
      const link = {
        id: 'pl-test-123',
        zohoPaymentLinkId: 'zoho-ref-999',
        status: 'paid',
      };
      const pdf = generatePureReceiptPdf({
        link,
        payerName: 'Test',
        payerEmail: 'test@test.com',
        planLabel: 'Connect',
      });

      const pdfText = pdf.toString('utf8');
      expect(pdfText).toContain('pl-test-123');
      expect(pdfText).toContain('zoho-ref-999');
    });

    it('should handle missing payer email gracefully', () => {
      const link = {
        id: 'pl-test-123',
        status: 'paid',
      };
      const pdf = generatePureReceiptPdf({
        link,
        payerName: 'Test Vendor',
        payerEmail: undefined,
        planLabel: 'Connect',
      });

      expect(pdf).toBeInstanceOf(Buffer);
      expect(pdf.length).toBeGreaterThan(0);
    });

    it('should include disclaimer text in PDF', () => {
      const link = {
        id: 'pl-test-123',
        status: 'paid',
      };
      const pdf = generatePureReceiptPdf({
        link,
        payerName: 'Test',
        payerEmail: 'test@test.com',
        planLabel: 'Connect',
      });

      const pdfText = pdf.toString('utf8');
      expect(pdfText.toLowerCase()).toContain('system-generated receipt');
    });

    it('should handle null link gracefully', () => {
      const pdf = generatePureReceiptPdf({
        link: null,
        payerName: 'Test',
        payerEmail: 'test@test.com',
        planLabel: 'Connect',
      });

      expect(pdf).toBeInstanceOf(Buffer);
      expect(pdf.length).toBeGreaterThan(0);
    });

    it('should properly escape special PDF characters', () => {
      const link = {
        id: 'pl-test-123',
        status: 'paid',
      };
      // Test with parentheses and backslashes which need PDF escaping
      const pdf = generatePureReceiptPdf({
        link,
        payerName: 'Test (Company)',
        payerEmail: 'test@test.com',
        planLabel: 'Connect\\Select',
      });

      expect(pdf).toBeInstanceOf(Buffer);
      expect(pdf.length).toBeGreaterThan(0);
    });

    test('formats unpaid active payment link status as Unpaid / Pending instead of active', () => {
      expect(formatReceiptStatus({ status: 'active', activated: false })).toBe('Unpaid / Pending');
      expect(formatReceiptStatus({ status: 'created' })).toBe('Unpaid / Pending');
      expect(formatReceiptStatus({ status: 'pending' })).toBe('Unpaid / Pending');
      expect(formatReceiptStatus({ status: 'cancelled' })).toBe('Cancelled');
      expect(formatReceiptStatus({ status: 'canceled' })).toBe('Cancelled');
      expect(formatReceiptStatus({ status: 'expired' })).toBe('Failed');
      expect(formatReceiptStatus({ status: 'paid' })).toBe('Paid');
      expect(formatReceiptStatus({ status: 'active', activated: true })).toBe('Paid & Activated');
      expect(formatReceiptStatus({ status: 'failed' })).toBe('Failed');

      const pdf = generatePureReceiptPdf({
        link: { id: 'pl-active-1', planId: 'connect', amount: 8848.82, status: 'active', activated: false },
        payerName: 'procucev',
      });
      const text = pdf.toString('utf8');
      expect(text).toContain('Unpaid / Pending');
      expect(text).not.toContain('(active)');
    });
  });
});
