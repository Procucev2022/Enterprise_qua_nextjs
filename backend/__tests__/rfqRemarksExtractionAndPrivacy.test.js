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
});
