const {
  parseOptionalPercentToken,
  partitionAndRankQuotes,
  GST_PENDING_RANK_LABEL,
  NM_LEGEND_TEXT,
} = require('../src/services/partialQuoteHelper');
const {
  buildRankedQuotes,
  buildComparisonWorksheetRows,
} = require('../src/services/bidComparisonExcelService');
const emailGatewayService = require('../src/services/emailGatewayService');
const mailerService = require('../src/services/mailerService');
const geminiService = require('../src/services/geminiService');
const storeService = require('../src/services/storeService');

describe('email GST missing / invalid handling & acknowledgment email', () => {
  function setupRfqAndVendor(suffix) {
    const email = `gst-email-vendor-${suffix}@example.com`;
    const vendor = storeService.addVendor({
      name: `GST Test Vendor ${suffix}`,
      contactEmail: email,
      category: 'IT',
      status: 'active',
    });
    const rfq = storeService.createRFQ({
      rfqNumber: `RFQ-GST-EMAIL-${suffix}-${Date.now()}`,
      title: `GST Email RFQ ${suffix}`,
      status: 'Sent to Vendors',
      category: 'IT',
      currency: 'INR',
      sourcingMode: 'mode_1',
      deadline: new Date(Date.now() + 86400000 * 7).toISOString(),
      extractedEntities: [
        { id: `g1-${suffix}`, itemName: 'Cisco Phone', quantity: 10, unit: 'Units' },
        { id: `g2-${suffix}`, itemName: 'ThinkPad Laptop', quantity: 5, unit: 'Units' },
      ],
    });
    storeService.updateRFQ(rfq.id, {
      assignedVendors: [
        { id: vendor.id, email, name: vendor.name },
        { id: `other-${suffix}`, email: `other-${suffix}@example.com`, name: 'Other Vendor' },
      ],
    });
    return { rfq, vendor, email };
  }

  it('builds a properly formatted missing-GST acknowledgment email with reply threading', () => {
    const mail = mailerService.buildMissingGstAcknowledgementEmail('vendor@example.com', {
      rfqNumber: 'RFQ262912563859',
      rfqTitle: 'Mode 3 Test RFQ',
      vendorName: 'Acme Supplies',
      missingItems: [
        { itemName: 'Cisco Phone', quantity: 20, unitPrice: 1500, discountPercent: 0, invalidReason: null },
        { itemName: 'ThinkPad Laptop', quantity: 15, unitPrice: 65000, discountPercent: 5, invalidReason: 'GST (%) must be between 0 and 99.99.' },
      ],
      inReplyTo: '<orig-msg-1@example.com>',
      references: '<orig-msg-1@example.com>',
    });
    expect(mail.to).toBe('vendor@example.com');
    expect(mail.subject).toBe('Action Required: Complete RFQ & GST Details — RFQ262912563859');
    expect(mail.inReplyTo).toBe('<orig-msg-1@example.com>');
    expect(mail.html).toContain('Cisco Phone');
    expect(mail.html).toContain('ThinkPad Laptop');
    expect(mail.html).toContain('0 and 99.99');
    expect(mail.html).toContain('NM (Not Mentioned)');
    expect(mail.html).toContain('GST (%) must be between 0 and 99.99.');
  });

  it('saves valid GST (0, 18, 99.99) without sending missing-GST ack', async () => {
    const { rfq, vendor, email } = setupRfqAndVendor('valid');
    const extractSpy = jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValueOnce({
      success: true,
      unitPrice: 1000,
      lineItemQuotes: [
        { lineItemId: 'g1-valid', itemName: 'Cisco Phone', unitPrice: 1000, quantity: 10, gstPercent: 0 },
        { lineItemId: 'g2-valid', itemName: 'ThinkPad Laptop', unitPrice: 2000, quantity: 5, gstPercent: 99.99 },
      ],
    });
    const ackSpy = jest.spyOn(mailerService, 'sendMissingGstAcknowledgementEmail').mockResolvedValue({ accepted: true });
    try {
      const res = await emailGatewayService.processVendorQuoteMessage(
        { messageId: `msg-valid-${Date.now()}`, fromAddress: email, subject: `Re: ${rfq.rfqNumber}`, bodyText: 'Valid GST rates' },
        rfq,
        vendor,
        {}
      );
      expect(res.status).toBe('QUOTE_INGESTED');
      expect(res.quote.lineItemQuotes[0].gstPercent).toBe(0);
      expect(res.quote.lineItemQuotes[1].gstPercent).toBe(99.99);
      expect(ackSpy).not.toHaveBeenCalled();
    } finally {
      extractSpy.mockRestore();
      ackSpy.mockRestore();
    }
  });

  it('preserves gst: null on missing/invalid GST (100, -5), sends one idempotent ack per messageId, and clears NM on email resubmit', async () => {
    const { rfq, vendor, email } = setupRfqAndVendor('nm');
    const extractSpy = jest.spyOn(geminiService, 'extractQuotationFromEmail');
    const ackSpy = jest.spyOn(mailerService, 'sendMissingGstAcknowledgementEmail').mockResolvedValue({ accepted: true });
    try {
      const msgId = `msg-nm-${Date.now()}`;
      extractSpy.mockResolvedValue({
        success: true,
        unitPrice: 1500,
        gstPercent: null,
        lineItemQuotes: [
          { lineItemId: 'g1-nm', itemName: 'Cisco Phone', unitPrice: 1500, quantity: 10, gstPercent: null },
          { lineItemId: 'g2-nm', itemName: 'ThinkPad Laptop', unitPrice: 5000, quantity: 5, gstPercent: 100 },
        ],
      });
      const first = await emailGatewayService.processVendorQuoteMessage(
        { messageId: msgId, fromAddress: email, subject: `Re: ${rfq.rfqNumber}`, bodyText: 'Rates without valid GST' },
        rfq,
        vendor,
        {}
      );
      expect(first.status).toBe('QUOTE_INGESTED');
      expect(first.quote.lineItemQuotes[0].gstPercent).toBeNull();
      expect(first.quote.lineItemQuotes[1].gstPercent).toBeNull();
      expect(ackSpy).toHaveBeenCalledTimes(1);
      expect(ackSpy.mock.calls[0][1].missingItems).toHaveLength(2);

      // Duplicate webhook retry with the exact same messageId must NOT send a second ack
      await emailGatewayService.processVendorQuoteMessage(
        { messageId: msgId, fromAddress: email, subject: `Re: ${rfq.rfqNumber}`, bodyText: 'Rates without valid GST' },
        first.rfq,
        vendor,
        {}
      );
      expect(ackSpy).toHaveBeenCalledTimes(1);

      // Partial resubmit fills GST on Cisco Phone only -> ThinkPad stays null (NM), ack lists only ThinkPad
      ackSpy.mockClear();
      extractSpy.mockResolvedValueOnce({
        success: true,
        unitPrice: 1500,
        gstPercent: null,
        lineItemQuotes: [
          { lineItemId: 'g1-nm', itemName: 'Cisco Phone', unitPrice: 1500, quantity: 10, gstPercent: 18 },
        ],
      });
      const partialResub = await emailGatewayService.processVendorQuoteMessage(
        { messageId: `msg-resub1-${Date.now()}`, fromAddress: email, subject: `Re: ${rfq.rfqNumber}`, bodyText: 'Cisco Phone GST 18%' },
        first.rfq,
        vendor,
        {}
      );
      expect(partialResub.status).toBe('QUOTE_UPDATED');
      const mergedQuotes = partialResub.rfq.quotes.filter((q) => q.vendorId === vendor.id);
      expect(mergedQuotes).toHaveLength(1); // no duplicate vendor row
      const line1 = mergedQuotes[0].lineItemQuotes.find((l) => l.lineItemId === 'g1-nm');
      const line2 = mergedQuotes[0].lineItemQuotes.find((l) => l.lineItemId === 'g2-nm');
      expect(line1.gstPercent).toBe(18);
      expect(line2.gstPercent).toBeNull();
      expect(ackSpy).toHaveBeenCalledTimes(1);
      expect(ackSpy.mock.calls[0][1].missingItems).toHaveLength(1);
      expect(ackSpy.mock.calls[0][1].missingItems[0].itemName).toBe('ThinkPad Laptop');
    } finally {
      extractSpy.mockRestore();
      ackSpy.mockRestore();
    }
  });

  it('parseOptionalPercentToken handles 0, 0%, 0.00, 18%, 99.99, 100, -5, empty, NA, and free-text tokens accurately', () => {
    expect(parseOptionalPercentToken('0', 'GST (%)')).toEqual({ status: 'value', value: 0 });
    expect(parseOptionalPercentToken('0%', 'GST (%)')).toEqual({ status: 'value', value: 0 });
    expect(parseOptionalPercentToken('0.00', 'GST (%)')).toEqual({ status: 'value', value: 0 });
    expect(parseOptionalPercentToken('18%', 'GST (%)')).toEqual({ status: 'value', value: 18 });
    expect(parseOptionalPercentToken('99.99', 'GST (%)')).toEqual({ status: 'value', value: 99.99 });
    expect(parseOptionalPercentToken('100', 'GST (%)').status).toBe('invalid');
    expect(parseOptionalPercentToken('-5', 'GST (%)').status).toBe('invalid');
    expect(parseOptionalPercentToken('', 'GST (%)').status).toBe('empty');
    expect(parseOptionalPercentToken('NA', 'GST (%)').status).toBe('empty');
    expect(parseOptionalPercentToken('extra', 'GST (%)').status).toBe('invalid');
    expect(parseOptionalPercentToken('as applicable', 'GST (%)').status).toBe('invalid');
  });

  it('holds NM quotes out of L1/L2/L3 ranking, lets explicit 0% GST compete, and adds NM legend + Excl. GST (NM) in Excel', () => {
    const rfq = {
      rfqNumber: 'RFQ-NM-RANK-1',
      currency: 'INR',
      extractedEntities: [{ id: 'i1', itemName: 'Pump', quantity: 10, unit: 'Nos' }],
    };
    const q18 = {
      vendorId: 'v-18',
      vendorName: 'Full 18% Vendor',
      lineItemQuotes: [{ lineItemId: 'i1', itemName: 'Pump', quantity: 10, unitPrice: 100, gstPercent: 18, totalPrice: 1180, isQuoted: true }],
    };
    const q0 = {
      vendorId: 'v-0',
      vendorName: 'Explicit 0% Vendor',
      lineItemQuotes: [{ lineItemId: 'i1', itemName: 'Pump', quantity: 10, unitPrice: 110, gstPercent: 0, totalPrice: 1100, isQuoted: true }],
    };
    const qNm = {
      vendorId: 'v-nm',
      vendorName: 'Missing GST Vendor',
      lineItemQuotes: [{ lineItemId: 'i1', itemName: 'Pump', quantity: 10, unitPrice: 90, gstPercent: null, totalPrice: 900, isQuoted: true }],
    };

    const res = partitionAndRankQuotes(rfq, [qNm, q18, q0]);
    expect(res.fullQuotes.map((e) => e.quote.vendorId)).toEqual(['v-0', 'v-18']); // 1100 beats 1180
    expect(res.fullQuotes[0].rankLabel).toBe('L1');
    expect(res.fullQuotes[1].rankLabel).toBe('L2');
    expect(res.gstPendingQuotes).toHaveLength(1);
    expect(res.gstPendingQuotes[0].quote.vendorId).toBe('v-nm');
    expect(res.gstPendingQuotes[0].rank).toBeNull();
    expect(res.gstPendingQuotes[0].rankLabel).toBe(GST_PENDING_RANK_LABEL);

    const ranked = buildRankedQuotes([qNm, q18, q0], rfq.extractedEntities);
    expect(ranked[2].rankLabel).toBe(GST_PENDING_RANK_LABEL);

    const sheet = buildComparisonWorksheetRows(rfq, [qNm, q18, q0], { includeItemWiseWarrantyLeadTime: false });
    const flatText = sheet.rows.flat().map((c) => String(c?.value ?? '')).join(' | ');
    expect(flatText).toContain('0%');
    expect(flatText).toContain('NM');
    expect(flatText).not.toContain('undefined%');
    expect(flatText).toContain('(Excl. GST — NM)');
    expect(flatText).toContain(NM_LEGEND_TEXT);
  });
});
