'use strict';

const geminiService = require('../src/services/geminiService');
const rfqIngestionService = require('../src/services/rfqIngestionService');
const { applyVendorBuyerPrivacy } = require('../src/controllers/rfqController');

describe('RFQ-level commercial remarks & per-item remarks extraction', () => {
  test('EXTRACTION_RESPONSE_SCHEMA includes RFQ-level commercial fields and per-item rm key', () => {
    const props = geminiService.EXTRACTION_RESPONSE_SCHEMA.properties;
    expect(props.paymentTerms).toEqual({ type: 'STRING', nullable: true });
    expect(props.termsAndConditions).toEqual({ type: 'STRING', nullable: true });
    expect(props.remarks).toEqual({ type: 'STRING', nullable: true });
    expect(props.otherInformation).toEqual({
      type: 'ARRAY',
      items: { type: 'STRING' },
      nullable: true,
    });
    expect(props.items.items.properties.rm).toBeDefined();
    expect(props.items.items.properties.rm.type).toBe('STRING');
  });

  test('buildRFQDraft preserves RFQ-level paymentTerms, termsAndConditions, remarks, otherInformation and per-item remarks', async () => {
    const { draft } = await rfqIngestionService.buildRFQDraft({
      source: 'email_gateway',
      paymentTerms: 'Net 30 days from delivery',
      termsAndConditions: '12 months warranty, freight extra',
      remarks: 'Deliver to Gate 2 only',
      otherInformation: ['ISO 9001 certified suppliers preferred', 'Pack in wooden crates'],
      lineItems: [
        {
          itemName: 'CISCO UC PHONE 6901',
          quantity: 20,
          unit: 'Units',
          technicalSpecs: 'Enterprise IP desk phone, PoE supported',
          remarks: 'Urgent requirement',
        },
        {
          itemName: 'LENOVO THINKPAD LAPTOP I5',
          quantity: 15,
          unit: 'Units',
          technicalSpecs: 'Intel Core i5 12th Gen, 16GB RAM',
        },
      ],
    });

    expect(draft.paymentTerms).toBe('Net 30 days from delivery');
    expect(draft.termsAndConditions).toBe('12 months warranty, freight extra');
    expect(draft.remarks).toBe('Deliver to Gate 2 only');
    expect(draft.otherInformation).toEqual([
      'ISO 9001 certified suppliers preferred',
      'Pack in wooden crates',
    ]);
    expect(draft.extractedEntities[0].technicalSpecs).toBe('Enterprise IP desk phone, PoE supported');
    expect(draft.extractedEntities[0].remarks).toBe('Urgent requirement');
    expect(draft.extractedEntities[1].remarks).toBeUndefined();
  });

  test('buildRFQDraft omits RFQ-level commercial fields when absent', async () => {
    const { draft } = await rfqIngestionService.buildRFQDraft({
      source: 'email_gateway',
      lineItems: [
        {
          itemName: 'BALL BEARING 6205',
          quantity: 10,
          unit: 'Nos',
          technicalSpecs: '25x52x15mm',
        },
      ],
    });

    expect(draft.paymentTerms).toBeUndefined();
    expect(draft.termsAndConditions).toBeUndefined();
    expect(draft.remarks).toBeUndefined();
    expect(draft.otherInformation).toBeUndefined();
    expect(draft.extractedEntities[0].remarks).toBeUndefined();
  });

  test('Mode 3 double-blind vendor view redacts buyer contact, company name, GSTIN, phone, URL, and signature from remarks/terms/otherInfo/items', () => {
    const mode3Rfq = {
      id: 'rfq-m3-1',
      sourcingMode: 'mode_3',
      buyerCompany: 'Acme Precision Industries',
      buyerAccountName: 'Acme Precision',
      buyerName: 'Ramesh Nair',
      buyerEmail: 'ramesh.nair@acme.co.in',
      paymentTerms: 'Net 30 days. Contact ramesh.nair@acme.co.in or +91 98765 43210.',
      termsAndConditions: 'GSTIN 29ABCDE1234F1Z5 required. Visit https://acme.co.in/terms',
      remarks: 'Deliver to Acme Precision Industries gate 2.\nThanks & Regards,\nRamesh Nair\nProcurement Lead',
      otherInformation: ['Call 9876543210 before dispatch', '   '],
      extractedEntities: [
        { itemName: 'Pump', remarks: 'Urgent for Acme Precision, mail ramesh.nair@acme.co.in' },
      ],
      items: [
        { itemName: 'Pump', remarks: 'Sample needed per Ramesh Nair' },
      ],
    };

    const sanitized = applyVendorBuyerPrivacy(mode3Rfq, { id: 'vendor-1', email: 'v@supplier.com', name: 'Supplier One' });
    expect(sanitized.buyerDetailsHidden).toBe(true);
    expect(sanitized.paymentTerms).not.toContain('ramesh.nair@acme.co.in');
    expect(sanitized.paymentTerms).not.toContain('98765 43210');
    expect(sanitized.termsAndConditions).not.toContain('29ABCDE1234F1Z5');
    expect(sanitized.termsAndConditions).not.toContain('https://acme.co.in/terms');
    expect(sanitized.remarks).not.toContain('Acme Precision Industries');
    expect(sanitized.remarks).not.toContain('Thanks & Regards');
    expect(sanitized.otherInformation).toEqual(['Call [redacted] before dispatch']);
    expect(sanitized.extractedEntities[0].remarks).not.toContain('Acme Precision');
    expect(sanitized.extractedEntities[0].remarks).not.toContain('ramesh.nair@acme.co.in');
    expect(sanitized.items[0].remarks).not.toContain('Ramesh Nair');
  });

  test('Mode 3 linear phone redactor preserves specs/codes and finishes fast on long whitespace inputs', () => {
    const start = Date.now();
    const longInput = `Spec 1500x1200x400, CAT-5SL42107RC, Net 30 days, call +91 98765 43210, pad ${'1' + ' '.repeat(10000) + '2'}`;
    const sanitized = applyVendorBuyerPrivacy(
      { id: 'rfq-m3-redos', sourcingMode: 'mode_3', remarks: longInput },
      { id: 'v-1', email: 'v@sup.com', name: 'Sup' }
    );
    expect(Date.now() - start).toBeLessThan(1000);
    expect(sanitized.remarks).toContain('1500x1200x400');
    expect(sanitized.remarks).toContain('CAT-5SL42107RC');
    expect(sanitized.remarks).toContain('Net 30 days');
    expect(sanitized.remarks).not.toContain('98765 43210');
  });

  test('emailGatewayService.pickOptionalCommercialFields covers all optional commercial branches', () => {
    const { pickOptionalCommercialFields } = require('../src/services/emailGatewayService');
    expect(pickOptionalCommercialFields({})).toEqual({});
    expect(pickOptionalCommercialFields({ otherInformation: [] })).toEqual({});
    expect(pickOptionalCommercialFields({
      paymentTerms: 'Net 30',
      termsAndConditions: '1 yr warranty',
      remarks: 'Gate 2',
      otherInformation: ['ISO 9001'],
    })).toEqual({
      paymentTerms: 'Net 30',
      termsAndConditions: '1 yr warranty',
      remarks: 'Gate 2',
      otherInformation: ['ISO 9001'],
    });
  });

  test('geminiService.toRawLineItems maps compact array p10 remarks and object rm remarks', () => {
    const rows = geminiService.toRawLineItems({
      deliveryLocation: 'Pune',
      items: [
        ['Item A', 2, 'Nos', 'Spec A', null, null, 'Hardware', 'BrandX', '2027-01-20', 'Pune', 'Array remark'],
        ['Item B', 3, 'Nos', 'Spec B', null, null, 'Hardware', 'BrandY', '2027-01-20', 'Pune', '   '],
        { d: 'Item C', q: 5, u: 'Nos', s: 'Spec C', mc: 'Hardware', rm: 'Object remark' },
        { d: 'Item D', q: 1, u: 'Nos', s: 'Spec D', mc: 'Hardware', remarks: '   ' },
      ],
    });
    expect(rows[0].remarks).toBe('Array remark');
    expect(rows[1].remarks).toBeUndefined();
    expect(rows[2].remarks).toBe('Object remark');
    expect(rows[3].remarks).toBeUndefined();
  });

  test('geminiService.extractLineItems handles RFQ-level paymentTerms, termsAndConditions, remarks, and otherInformation (array/string/blank)', async () => {
    const responsePayload = {
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              documentTitle: 'Test RFQ',
              majorCategory: 'IT',
              minorCategory: 'Hardware',
              paymentTerms: '  Net 30  ',
              termsAndConditions: '   ',
              remarks: 'Gate 2 delivery',
              otherInformation: ['  Note A ', '', null, 'Note B'],
              items: [
                ['Item A', 2, 'Nos', 'Spec A', null, null, 'Hardware', 'BrandX', '2027-01-20', 'Pune', 'Array remark'],
                { d: 'Item B', q: 5, u: 'Nos', s: 'Spec B', mc: 'Hardware', rm: 'Object remark' },
              ],
            }),
          }],
        },
      }],
    };
    const mockFetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => responsePayload,
      text: async () => JSON.stringify(responsePayload),
    });

    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'test-key';
    let isolatedGemini;
    jest.isolateModules(() => {
      isolatedGemini = require('../src/services/geminiService');
    });
    try {
      const res = await isolatedGemini.extractLineItems({
        documentText: 'Item A 2 Nos Spec A\nItem B 5 Nos Spec B',
        fileName: 'test.txt',
      });
      expect(res.status).toBe(isolatedGemini.EXTRACTION_STATUS.SUCCESS);
      expect(res.paymentTerms).toBe('Net 30');
      expect(res.termsAndConditions).toBeNull();
      expect(res.remarks).toBe('Gate 2 delivery');
      expect(res.otherInformation).toEqual(['Note A', 'Note B']);
      expect(res.lineItems[0].remarks).toBe('Array remark');
      expect(res.lineItems[1].remarks).toBe('Object remark');
    } finally {
      mockFetch.mockRestore();
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });
});
