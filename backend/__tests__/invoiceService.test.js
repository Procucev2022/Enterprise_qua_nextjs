const { generateReceiptPdf, generatePureReceiptPdf, formatReceiptStatus } = require('../src/services/invoiceService');

describe('invoiceService', () => {
  describe('generatePureReceiptPdf', () => {
    test('generates valid PDF buffer with all fields provided and escaped characters', () => {
      const link = {
        id: 'pl-pure-1 (test)',
        zohoPaymentLinkId: 'zoho\\1',
        planId: 'connect',
        amount: 1500,
        status: 'PAID',
        createdAt: '2026-11-20T10:00:00.000Z',
        updatedAt: '2026-11-20T10:00:00.000Z',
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
      expect(text).toContain('Rs. 1500.00');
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
      expect(formatReceiptStatus({ status: 'expired' })).toBe('Expired');
      expect(formatReceiptStatus({ status: 'paid' })).toBe('Paid');
      expect(formatReceiptStatus({ status: 'active', activated: true })).toBe('Paid & Activated');
      expect(formatReceiptStatus({ status: 'failed' })).toBe('failed');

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

      expect(Buffer.isBuffer(pdf)).toBe(true);
      expect(pdf.length).toBeGreaterThan(0);
      expect(pdf.subarray(0, 4).toString('utf8')).toBe('%PDF');
    });

    test('falls back gracefully when amount and status are missing', async () => {
      const link = {
        id: 'pl-test-3',
        zohoPaymentLinkId: 'zoho-3',
        planId: 'select',
        amount: undefined,
        status: undefined,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const pdf = await generateReceiptPdf({ link, payerName: 'Test Co', payerEmail: 'a@b.com', planLabel: 'Select' });
      expect(Buffer.isBuffer(pdf)).toBe(true);
      expect(pdf.subarray(0, 4).toString('utf8')).toBe('%PDF');
    });

    test('does not throw when payerName/payerEmail are missing', async () => {
      const link = {
        id: 'pl-test-2',
        zohoPaymentLinkId: null,
        planId: 'version_1',
        amount: 2,
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: null,
      };

      const pdf = await generateReceiptPdf({ link });
      expect(Buffer.isBuffer(pdf)).toBe(true);
      expect(pdf.subarray(0, 4).toString('utf8')).toBe('%PDF');
    });

    test('formats unpaid active payment link status as Unpaid / Pending instead of active', () => {
      expect(formatReceiptStatus({ status: 'active', activated: false })).toBe('Unpaid / Pending');
      expect(formatReceiptStatus({ status: 'created' })).toBe('Unpaid / Pending');
      expect(formatReceiptStatus({ status: 'pending' })).toBe('Unpaid / Pending');
      expect(formatReceiptStatus({ status: 'cancelled' })).toBe('Cancelled');
      expect(formatReceiptStatus({ status: 'canceled' })).toBe('Cancelled');
      expect(formatReceiptStatus({ status: 'expired' })).toBe('Expired');
      expect(formatReceiptStatus({ status: 'paid' })).toBe('Paid');
      expect(formatReceiptStatus({ status: 'active', activated: true })).toBe('Paid & Activated');
      expect(formatReceiptStatus({ status: 'failed' })).toBe('failed');

      const pdf = generatePureReceiptPdf({
        link: { id: 'pl-active-1', planId: 'connect', amount: 8848.82, status: 'active', activated: false },
        payerName: 'procucev',
      });
      const text = pdf.toString('utf8');
      expect(text).toContain('Unpaid / Pending');
      expect(text).not.toContain('(active)');
    });
  });

  describe('fallback branches', () => {
    afterEach(() => {
      jest.resetModules();
      jest.restoreAllMocks();
    });

    test('falls back to pure PDF when PDFDocument constructor throws', async () => {
      let isolatedGenerate;
      jest.isolateModules(() => {
        jest.doMock('pdfkit', () => {
          return function MockPDFDocument() {
            throw new Error('AFM font not found');
          };
        });
        isolatedGenerate = require('../src/services/invoiceService').generateReceiptPdf;
      });
      const pdf = await isolatedGenerate({
        link: { id: 'pl-throw', amount: 500 },
        payerName: 'Fallback Payer',
      });
      expect(Buffer.isBuffer(pdf)).toBe(true);
      expect(pdf.subarray(0, 4).toString('utf8')).toBe('%PDF');
    });

    test('falls back to pure PDF when doc emits error', async () => {
      let isolatedGenerate;
      jest.isolateModules(() => {
        const EventEmitter = require('events');
        jest.doMock('pdfkit', () => {
          return function MockPDFDocument() {
            const ee = new EventEmitter();
            ee.fontSize = () => ee;
            ee.font = () => ee;
            ee.fillColor = () => ee;
            ee.text = () => ee;
            ee.moveDown = () => ee;
            ee.y = 100;
            ee.end = () => {
              process.nextTick(() => ee.emit('error', new Error('Stream error')));
            };
            return ee;
          };
        });
        isolatedGenerate = require('../src/services/invoiceService').generateReceiptPdf;
      });
      const pdf = await isolatedGenerate({
        link: { id: 'pl-err', amount: 500 },
        payerName: 'Fallback Error Payer',
      });
      expect(Buffer.isBuffer(pdf)).toBe(true);
      expect(pdf.subarray(0, 4).toString('utf8')).toBe('%PDF');
    });

    test('falls back to pure PDF when pdfkit cannot be required', async () => {
      let isolatedGenerate;
      jest.isolateModules(() => {
        jest.doMock('pdfkit', () => {
          throw new Error('Cannot find module pdfkit');
        });
        isolatedGenerate = require('../src/services/invoiceService').generateReceiptPdf;
      });
      const pdf = await isolatedGenerate({
        link: { id: 'pl-no-module', amount: 300 },
        payerName: 'No Module Payer',
      });
      expect(Buffer.isBuffer(pdf)).toBe(true);
      expect(pdf.subarray(0, 4).toString('utf8')).toBe('%PDF');
    });

    test('formats unpaid active payment link status as Unpaid / Pending instead of active', () => {
      expect(formatReceiptStatus({ status: 'active', activated: false })).toBe('Unpaid / Pending');
      expect(formatReceiptStatus({ status: 'created' })).toBe('Unpaid / Pending');
      expect(formatReceiptStatus({ status: 'pending' })).toBe('Unpaid / Pending');
      expect(formatReceiptStatus({ status: 'cancelled' })).toBe('Cancelled');
      expect(formatReceiptStatus({ status: 'canceled' })).toBe('Cancelled');
      expect(formatReceiptStatus({ status: 'expired' })).toBe('Expired');
      expect(formatReceiptStatus({ status: 'paid' })).toBe('Paid');
      expect(formatReceiptStatus({ status: 'active', activated: true })).toBe('Paid & Activated');
      expect(formatReceiptStatus({ status: 'failed' })).toBe('failed');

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
