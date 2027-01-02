const {
  redactPhoneNumbersLinear,
  redactBlindRfqText,
  redactBlindRfqCommercialFields,
  isVendorOwnedByRfqBuyer,
  formatMaskedVendorLabel,
} = require('../src/services/blindRedaction');

describe('blindRedaction shared helper (G-11/G-12/G-34/G-35/G-36/G-71)', () => {
  describe('redactPhoneNumbersLinear', () => {
    test('redacts 10-15 digit phone numbers with country codes, spaces, dashes, dots, and parentheses', () => {
      expect(redactPhoneNumbersLinear('Call +91 (987) 654-3210 today')).toBe('Call [redacted] today');
      expect(redactPhoneNumbersLinear('Tel: 987.654.3210')).toBe('Tel: [redacted]');
      expect(redactPhoneNumbersLinear('9876543210')).toBe('[redacted]');
    });

    test('preserves short numbers, alphanumeric tokens, and 16+ digit reference IDs', () => {
      expect(redactPhoneNumbersLinear('Qty 500 units, REF1234567890, PO 1234567890123456')).toBe(
        'Qty 500 units, REF1234567890, PO 1234567890123456'
      );
      expect(redactPhoneNumbersLinear('9876543210abc')).toBe('9876543210abc');
      expect(redactPhoneNumbersLinear('Phone ends with +')).toBe('Phone ends with +');
      expect(redactPhoneNumbersLinear('Trailing dash 9876543210-')).toBe('Trailing dash [redacted]-');
    });
  });

  describe('redactBlindRfqText', () => {
    test('returns empty/non-string inputs untouched', () => {
      expect(redactBlindRfqText('')).toBe('');
      expect(redactBlindRfqText('   ')).toBe('   ');
      expect(redactBlindRfqText(null)).toBeNull();
      expect(redactBlindRfqText(undefined)).toBeUndefined();
    });

    test('redacts emails, URLs, GSTINs, phones, signatures, and identity tokens case-insensitively', () => {
      const sourceRfq = {
        buyerCompany: 'Acme Heavy Industries',
        buyerAccountName: 'Acme Corp',
        buyerName: 'Jane Doe',
        raisedByName: 'A', // shorter than 3 chars — ignored
        buyerEmail: 'jane@acme.in',
        raisedByEmail: null,
      };
      const raw = [
        'Urgent inquiry from acme heavy industries (Acme Corp).',
        'Contact Jane Doe at jane@acme.in or https://acme.in or www.acme.in.',
        'GSTIN 27ABCDE1234F1Z5, phone +91 98765 43210.',
        '',
        'Warm Regards,',
        'Jane Doe, VP Procurement',
      ].join('\n');

      const out = redactBlindRfqText(raw, sourceRfq);
      expect(out).not.toMatch(/acme/i);
      expect(out).not.toMatch(/jane/i);
      expect(out).not.toContain('27ABCDE1234F1Z5');
      expect(out).not.toContain('98765');
      expect(out).not.toMatch(/Warm Regards/i);
      expect(out).toContain('[redacted]');
    });

    test('handles text with no matching identity tokens', () => {
      expect(redactBlindRfqText('Deliver 100 steel flanges within 14 days', { buyerCompany: 'OtherCo' }))
        .toBe('Deliver 100 steel flanges within 14 days');
    });
  });

  describe('redactBlindRfqCommercialFields', () => {
    test('returns null/undefined inputs unchanged', () => {
      expect(redactBlindRfqCommercialFields(null)).toBeNull();
      expect(redactBlindRfqCommercialFields(undefined)).toBeUndefined();
    });

    test('redacts free-form fields, pincode, otherInformation, items, extractedEntities, and attachment fileNames', () => {
      const input = {
        title: 'Valves for Acme Metals',
        description: 'Email buyer@acme.in',
        paymentTerms: 'Net 30 per https://acme.in/terms',
        termsAndConditions: 'Call +91 9876543210',
        remarks: 'GSTIN 27ABCDE1234F1Z5',
        deliveryLocation: 'Acme Metals Plant 2',
        deliveryPincode: '560001',
        otherInformation: ['Contact buyer@acme.in', '', '   ', null, { note: 'keep' }],
        extractedEntities: [
          null,
          'raw-entry',
          { itemName: 'Gate Valve Acme Metals', technicalSpecs: 'Call 9876543210', remarks: 'buyer@acme.in' },
          { itemName: 42 },
        ],
        items: [{ itemName: 'Flange', remarks: 'Acme Metals spec' }],
        attachments: [{ id: 'a1', fileName: 'Acme-PO-Template.pdf' }, 'legacy-string'],
      };

      const redacted = redactBlindRfqCommercialFields(input, { buyerCompany: 'Acme Metals' });
      expect(redacted.title).toBe('Valves for [redacted]');
      expect(redacted.description).toBe('Email [redacted]');
      expect(redacted.paymentTerms).toBe('Net 30 per [redacted]');
      expect(redacted.termsAndConditions).toBe('Call [redacted]');
      expect(redacted.remarks).toBe('GSTIN [redacted]');
      expect(redacted.deliveryLocation).toBe('[redacted] Plant 2');
      expect(redacted.deliveryPincode).toBe('560XXX');
      expect(redacted.otherInformation).toEqual(['Contact [redacted]', { note: 'keep' }]);
      expect(redacted.extractedEntities[0]).toBeNull();
      expect(redacted.extractedEntities[1]).toBe('raw-entry');
      expect(redacted.extractedEntities[2]).toEqual({
        itemName: 'Gate Valve [redacted]',
        technicalSpecs: 'Call [redacted]',
        remarks: '[redacted]',
      });
      expect(redacted.extractedEntities[3]).toEqual({ itemName: 42 });
      expect(redacted.items[0]).toEqual({ itemName: 'Flange', remarks: '[redacted] spec' });
      expect(redacted.attachments).toEqual([{ id: 'a1', fileName: 'RFQ-Attachment-1' }, 'legacy-string']);
    });

    test('uses targetRfq itself when sourceRfq is omitted and handles non-string fields gracefully', () => {
      const out = redactBlindRfqCommercialFields({
        buyerCompany: 'Solo Buyer Ltd',
        title: 'Solo Buyer Ltd RFQ',
        deliveryPincode: '   ',
        otherInformation: 'not-array',
      });
      expect(out.title).toBe('[redacted] RFQ');
      expect(out.deliveryPincode).toBe('   ');
    });
  });

  describe('isVendorOwnedByRfqBuyer', () => {
    test('returns false when vendor or RFQ tenant metadata is missing', () => {
      expect(isVendorOwnedByRfqBuyer(null, { buyerAccountId: 'b1' })).toBe(false);
      expect(isVendorOwnedByRfqBuyer({ buyerId: 'b1' }, {})).toBe(false);
    });

    test('matches owner IDs across buyerAccountId/buyerId/organizationId and rejects cross-tenant IDs', () => {
      expect(isVendorOwnedByRfqBuyer({ buyerId: 'B1' }, { buyerAccountId: 'b1' })).toBe(true);
      expect(isVendorOwnedByRfqBuyer({ organizationId: 'org-1' }, { orgId: 'ORG-1' })).toBe(true);
      expect(isVendorOwnedByRfqBuyer({ buyerId: 'buyer-a' }, { buyerAccountId: 'buyer-b' })).toBe(false);
      // Vendor with explicit ID does not fall back to matching buyerEmail when RFQ has no IDs.
      expect(isVendorOwnedByRfqBuyer({ buyerId: 'buyer-a', buyerEmail: 'a@x.com' }, { buyerEmail: 'a@x.com' })).toBe(false);
    });

    test('falls back to buyerEmail and addedByBuyerCompany when vendor has no owner IDs', () => {
      expect(isVendorOwnedByRfqBuyer({ buyerEmail: 'A@X.COM' }, { raisedByEmail: 'a@x.com' })).toBe(true);
      expect(isVendorOwnedByRfqBuyer({ buyerEmail: 'other@x.com' }, { buyerEmail: 'a@x.com' })).toBe(false);
      expect(isVendorOwnedByRfqBuyer({ addedByBuyerCompany: 'Acme Co' }, { buyerAccountName: 'acme co' })).toBe(true);
      expect(isVendorOwnedByRfqBuyer({ addedByBuyerCompany: 'Other' }, { buyerCompany: 'Acme Co' })).toBe(false);
      expect(isVendorOwnedByRfqBuyer({ name: 'Public Network Vendor' }, { buyerAccountId: 'b1' })).toBe(false);
    });
  });

  describe('formatMaskedVendorLabel', () => {
    test('formats masked vendor labels without double hash marks', () => {
      expect(formatMaskedVendorLabel(1)).toBe('Procucev Verified Vendor #1');
      expect(formatMaskedVendorLabel(12)).toBe('Procucev Verified Vendor #12');
    });
  });
});
