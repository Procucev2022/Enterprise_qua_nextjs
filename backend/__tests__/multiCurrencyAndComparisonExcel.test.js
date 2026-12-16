const zlib = require('zlib');
const {
  DEFAULT_CURRENCY,
  CUSTOM_CURRENCY_OPTION,
  SUPPORTED_CURRENCIES,
  SUPPORTED_CURRENCY_CODES,
  isPresetCurrencyCode,
  normalizeCurrencyName,
  resolveCurrencyNameForCode,
  normalizeCurrencyCode,
  getCurrencyConfig,
  getCurrencySymbol,
  getCurrencyHeaderTag,
  formatCurrencyNumber,
  formatCurrencyValue,
} = require('../src/config/constants');
const bidComparisonExcelService = require('../src/services/bidComparisonExcelService');
const mailerService = require('../src/services/mailerService');
const geminiService = require('../src/services/geminiService');
const rfqIngestionService = require('../src/services/rfqIngestionService');
const storeService = require('../src/services/storeService');
const emailGatewayService = require('../src/services/emailGatewayService');
const emailGatewayQueries = require('../src/db/emailGatewayQueries');
const pool = require('../src/db/pool');
const rfqChaserScheduler = require('../src/services/rfqChaserScheduler');
const quoteDocumentExtractor = require('../src/services/quoteDocumentExtractor');

function extractZipFileEntries(zipBuffer) {
  const entries = {};
  let offset = 0;
  while (offset + 30 <= zipBuffer.length) {
    const sig = zipBuffer.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compMethod = zipBuffer.readUInt16LE(offset + 8);
    const compSize = zipBuffer.readUInt32LE(offset + 18);
    const nameLen = zipBuffer.readUInt16LE(offset + 26);
    const extraLen = zipBuffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const fileName = zipBuffer.toString('utf8', nameStart, nameStart + nameLen);
    const rawData = zipBuffer.subarray(dataStart, dataStart + compSize);
    const contentBuf = compMethod === 8 ? zlib.inflateRawSync(rawData) : rawData;
    entries[fileName] = contentBuf.toString('utf8');
    offset = dataStart + compSize;
  }
  return entries;
}

describe('5-Currency Registry & Helpers (Backend)', () => {
  test('exposes INR default and 5 supported currencies with expected symbols and locales', () => {
    expect(DEFAULT_CURRENCY).toBe('INR');
    expect(SUPPORTED_CURRENCY_CODES).toEqual(['INR', 'USD', 'EUR', 'GBP', 'AED']);
    expect(SUPPORTED_CURRENCIES).toHaveLength(5);

    expect(getCurrencySymbol('INR')).toBe('₹');
    expect(getCurrencySymbol('USD')).toBe('$');
    expect(getCurrencySymbol('EUR')).toBe('€');
    expect(getCurrencySymbol('GBP')).toBe('£');
    expect(getCurrencySymbol('AED')).toBe('AED');

    expect(getCurrencyConfig('USD').locale).toBe('en-US');
    expect(getCurrencyConfig('EUR').locale).toBe('en-IE');
    expect(getCurrencyConfig('GBP').locale).toBe('en-GB');
    expect(getCurrencyConfig('AED').locale).toBe('en-AE');
    expect(getCurrencyConfig('INR').locale).toBe('en-IN');
  });

  test('normalizeCurrencyCode maps aliases and defaults invalid/missing inputs to INR', () => {
    expect(normalizeCurrencyCode(undefined)).toBe('INR');
    expect(normalizeCurrencyCode(null)).toBe('INR');
    expect(normalizeCurrencyCode('')).toBe('INR');
    expect(normalizeCurrencyCode('UNKNOWN')).toBe('INR');
    expect(normalizeCurrencyCode('usd')).toBe('USD');
    expect(normalizeCurrencyCode('$')).toBe('USD');
    expect(normalizeCurrencyCode('€')).toBe('EUR');
    expect(normalizeCurrencyCode('£')).toBe('GBP');
    expect(normalizeCurrencyCode(' aed ')).toBe('AED');
    expect(normalizeCurrencyCode('₹')).toBe('INR');
    expect(normalizeCurrencyCode('Rs.')).toBe('INR');
  });

  test('formatCurrencyValue formats numbers across all 5 currencies while preserving NA and dashes', () => {
    expect(formatCurrencyValue('NA', 'USD')).toBe('NA');
    expect(formatCurrencyValue('N/A', 'EUR')).toBe('N/A');
    expect(formatCurrencyValue('—', 'GBP')).toBe('—');
    expect(formatCurrencyValue('-', 'AED')).toBe('-');
    expect(formatCurrencyValue('', 'INR')).toBe('—');
    expect(formatCurrencyValue(null, 'USD')).toBe('—');
    expect(formatCurrencyValue('not-a-number', 'USD')).toBe('not-a-number');
    expect(formatCurrencyValue('1,250', 'USD')).toBe('$1,250');
    expect(formatCurrencyValue(-500, 'EUR')).toBe('-€500');
    expect(formatCurrencyValue(2500, 'GBP')).toBe('£2,500');
    expect(formatCurrencyValue(3000, 'AED')).toBe('AED 3,000');
    expect(formatCurrencyValue(100000, 'INR')).toBe('₹1,00,000');
    expect(formatCurrencyNumber(1250.5, 'USD', { minimumFractionDigits: 2 })).toBe('1,250.50');
    expect(formatCurrencyNumber(Number.NaN, 'USD')).toBe('0');
  });

  test('supports Others custom currency (Name + Code, no symbol) and header tag formatting', () => {
    expect(CUSTOM_CURRENCY_OPTION).toBe('OTHERS');
    expect(isPresetCurrencyCode('INR')).toBe(true);
    expect(isPresetCurrencyCode('usd')).toBe(true);
    expect(isPresetCurrencyCode('JPY')).toBe(false);
    expect(isPresetCurrencyCode('OTHERS')).toBe(false);
    expect(normalizeCurrencyName('  Japanese   Yen  ')).toBe('Japanese Yen');
    expect(normalizeCurrencyName(null)).toBe('');

    expect(normalizeCurrencyCode('jpy')).toBe('JPY');
    expect(normalizeCurrencyCode('OTHERS')).toBe('INR');

    expect(getCurrencyHeaderTag('INR')).toBe('INR, ₹');
    expect(getCurrencyHeaderTag('USD')).toBe('USD, $');
    expect(getCurrencyHeaderTag('EUR')).toBe('EUR, €');
    expect(getCurrencyHeaderTag('GBP')).toBe('GBP, £');
    expect(getCurrencyHeaderTag('AED')).toBe('AED');
    expect(getCurrencyHeaderTag('JPY', 'Japanese Yen')).toBe('Japanese Yen, JPY');
    expect(getCurrencyHeaderTag('JPY', 'JPY')).toBe('JPY');
    expect(getCurrencyHeaderTag('JPY')).toBe('JPY');

    expect(formatCurrencyValue(10000, 'JPY')).toBe('JPY 10,000');
  });
});

describe('Bid Comparison Excel Generator (Item-Wise & RFQ-Level Dual Exports)', () => {
  const sampleRfq = {
    id: 'rfq-cur-1',
    rfqNumber: 'RFQ2026USD01',
    title: 'Industrial Compressor & Valves',
    currency: 'USD',
    budget: 25000,
    extractedEntities: [
      { id: 'li-1', itemName: 'Rotary Air Compressor', technicalSpecs: '10HP, 3-Phase', quantity: 2, unit: 'Nos' },
      { id: 'li-2', itemName: 'Check Valve SS316', technicalSpecs: '2 inch', quantity: 10, unit: 'Pcs' },
    ],
  };

  const singleBidVendor = {
    id: 'q-1',
    vendorId: 'v-1',
    vendorName: 'Alpha Compressors Inc',
    submissionCount: 1,
    hasResubmitted: false,
    unitPrice: 4000,
    totalPrice: 9200,
    leadTimeDays: 14,
    warrantyYears: 2,
    paymentTerms: 'Net 30 Days',
    submittedAt: '2026-12-10T10:00:00.000Z',
    remarks: 'EXW Houston',
    lineItemQuotes: [
      {
        lineItemId: 'li-1',
        itemName: 'Rotary Air Compressor',
        quantity: 2,
        unitPrice: 4000,
        discountPercent: 10,
        gstPercent: 5,
        warrantyYears: 3,
        leadTimeDays: 10,
        totalPrice: 7560,
        initialUnitPrice: 4000,
        initialQuotedPrice: 7560,
        finalUnitPrice: null,
        finalNegotiatedPrice: null,
      },
      {
        lineItemId: 'li-2',
        itemName: 'Check Valve SS316',
        quantity: 10,
        unitPrice: 150,
        discountPercent: 0,
        gstPercent: 10,
        warrantyYears: 1,
        leadTimeDays: 5,
        totalPrice: 1650,
        initialUnitPrice: 150,
        initialQuotedPrice: 1650,
        finalUnitPrice: null,
        finalNegotiatedPrice: null,
      },
    ],
  };

  const resubmittedVendor = {
    id: 'q-2',
    vendorId: 'v-2',
    vendorName: 'Beta Industrial LLC',
    submissionCount: 2,
    hasResubmitted: true,
    unitPrice: 3500,
    totalPrice: 7500,
    paymentTerms: '50% Advance',
    submittedAt: '2026-12-11T12:00:00.000Z',
    remarks: 'Revised after negotiation',
    lineItemQuotes: [
      {
        lineItemId: 'li-1',
        itemName: 'Rotary Air Compressor',
        quantity: 2,
        unitPrice: 3500,
        discountPercent: 0,
        gstPercent: 0,
        warranty: '2 Years Onsite',
        leadTimeDays: 12,
        totalPrice: 7000,
        initialUnitPrice: 3800,
        initialQuotedPrice: 7600,
        finalUnitPrice: 3500,
        finalNegotiatedPrice: 7000,
      },
      {
        lineItemId: 'li-2',
        itemName: 'Check Valve SS316',
        quantity: 10,
        unitPrice: 50,
        discountPercent: 0,
        gstPercent: 0,
        warrantyYears: 1,
        leadTimeDays: 8,
        totalPrice: 500,
        initialUnitPrice: 70,
        initialQuotedPrice: 700,
        finalUnitPrice: 50,
        finalNegotiatedPrice: 500,
      },
    ],
  };

  test('hasQuoteResubmitted detects single bid vs resubmission including legacy quotes', () => {
    expect(bidComparisonExcelService.hasQuoteResubmitted(singleBidVendor)).toBe(false);
    expect(bidComparisonExcelService.hasQuoteResubmitted(resubmittedVendor)).toBe(true);
    expect(bidComparisonExcelService.hasQuoteResubmitted({ submissionCount: 1 })).toBe(false);
    expect(bidComparisonExcelService.hasQuoteResubmitted({ submissionCount: 3 })).toBe(true);
    // Legacy quotes without flags
    expect(
      bidComparisonExcelService.hasQuoteResubmitted({ initialQuotedPrice: 1000, finalNegotiatedPrice: 1000 })
    ).toBe(false);
    expect(
      bidComparisonExcelService.hasQuoteResubmitted({ initialQuotedPrice: 1000, finalNegotiatedPrice: 900 })
    ).toBe(true);
    expect(
      bidComparisonExcelService.hasQuoteResubmitted({ initialUnitPrice: 500, finalUnitPrice: 450 })
    ).toBe(true);
    expect(
      bidComparisonExcelService.hasQuoteResubmitted({
        lineItemQuotes: [{ initialUnitPrice: 200, finalUnitPrice: 180 }],
      })
    ).toBe(true);
  });

  test('builds exact Item-Wise (8-col) and RFQ-Level (6-col + overall summary) worksheet structures without Amount column', () => {
    const itemWiseModel = bidComparisonExcelService.buildComparisonWorksheetRows(
      sampleRfq,
      [singleBidVendor, resubmittedVendor],
      { includeItemWiseWarrantyLeadTime: true }
    );
    expect(itemWiseModel.currencyCode).toBe('USD');
    expect(itemWiseModel.currencySymbol).toBe('$');

    const iwHeader2 = itemWiseModel.rows[1].map((c) => c.value);
    expect(iwHeader2.slice(4, 12)).toEqual([
      'Initial Unit Price (USD, $)',
      'Final Unit Price (USD, $)',
      'Discount (%)',
      'GST %',
      'Warranty',
      'Lead Time',
      'Initial Total Amount (USD, $)',
      'Final Total Amount (USD, $)',
    ]);
    expect(iwHeader2.join(' | ')).not.toMatch(/^Amount \(/i);

    // L1 is Beta Industrial LLC (total 7500 < 9210), so first vendor block is resubmittedVendor, second is singleBidVendor
    const row1 = itemWiseModel.rows[2].map((c) => c.value);
    // Resubmitted vendor (cols 4..11)
    expect(row1.slice(4, 12)).toEqual([
      3800,
      3500,
      '—',
      '—',
      '2 Years Onsite',
      '12 Days',
      7600,
      7000,
    ]);
    // Single-bid vendor (cols 12..19): Final Unit Price and Final Total Amount must be 'NA'
    expect(row1.slice(12, 20)).toEqual([
      4000,
      'NA',
      '10%',
      '5%',
      '3 Year(s)',
      '10 Days',
      7560,
      'NA',
    ]);

    // RFQ-level workbook (6 cols per vendor + Overall Warranty & Overall Lead Time in summary)
    const rfqLevelModel = bidComparisonExcelService.buildComparisonWorksheetRows(
      { ...sampleRfq, currency: 'AED' },
      [singleBidVendor, resubmittedVendor],
      { includeItemWiseWarrantyLeadTime: false }
    );
    const rlHeader2 = rfqLevelModel.rows[1].map((c) => c.value);
    expect(rlHeader2.slice(4, 10)).toEqual([
      'Initial Unit Price (AED)',
      'Final Unit Price (AED)',
      'Discount (%)',
      'GST %',
      'Initial Total Amount (AED)',
      'Final Total Amount (AED)',
    ]);

    const summaryLabels = rfqLevelModel.rows.map((r) => r[1]?.value);
    expect(summaryLabels).toContain('Overall Warranty');
    expect(summaryLabels).toContain('Overall Lead Time');
    const overallWarrantyRow = rfqLevelModel.rows.find((r) => r[1]?.value === 'Overall Warranty');
    const overallLeadTimeRow = rfqLevelModel.rows.find((r) => r[1]?.value === 'Overall Lead Time');
    // Beta Industrial has line-item aggregated warranty/lead time; Alpha Compressors has header 2 Year(s) / 14 Days
    expect(overallWarrantyRow[4].value).toBe('2 Years Onsite, 1 Year(s)');
    expect(overallWarrantyRow[10].value).toBe('2 Year(s)');
    expect(overallLeadTimeRow[4].value).toBe('8–12 Days');
    expect(overallLeadTimeRow[10].value).toBe('14 Days');
  });

  test('buildComparisonExcelAttachments returns two valid OOXML xlsx files and mailer attaches both in comparison emails', () => {
    const attachments = bidComparisonExcelService.buildComparisonExcelAttachments(
      { ...sampleRfq, currency: 'EUR' },
      [singleBidVendor, resubmittedVendor]
    );
    expect(attachments).toHaveLength(2);
    expect(attachments[0].filename).toBe('RFQ2026USD01_ItemWise_Comparison.xlsx');
    expect(attachments[1].filename).toBe('RFQ2026USD01_RFQLevel_Comparison.xlsx');

    const itemWiseZip = extractZipFileEntries(Buffer.from(attachments[0].content, 'base64'));
    const rfqLevelZip = extractZipFileEntries(Buffer.from(attachments[1].content, 'base64'));
    expect(itemWiseZip['xl/workbook.xml']).toContain('Item-Wise Comparison');
    expect(rfqLevelZip['xl/workbook.xml']).toContain('RFQ-Level Comparison');
    expect(itemWiseZip['xl/styles.xml']).toContain('€');
    expect(itemWiseZip['xl/worksheets/sheet1.xml']).toContain('Initial Unit Price (EUR, €)');
    expect(itemWiseZip['xl/worksheets/sheet1.xml']).toContain('Final Unit Price (EUR, €)');
    expect(itemWiseZip['xl/worksheets/sheet1.xml']).toContain('>NA<');
    expect(rfqLevelZip['xl/worksheets/sheet1.xml']).toContain('Overall Warranty');
    expect(rfqLevelZip['xl/worksheets/sheet1.xml']).toContain('Overall Lead Time');

    const jpyAttachments = bidComparisonExcelService.buildComparisonExcelAttachments(
      { ...sampleRfq, currency: 'JPY', currencyName: 'Japanese Yen' },
      [singleBidVendor]
    );
    const jpyZip = extractZipFileEntries(Buffer.from(jpyAttachments[0].content, 'base64'));
    expect(jpyZip['xl/styles.xml']).toContain('&quot;JPY &quot;#,##0.00');
    expect(jpyZip['xl/worksheets/sheet1.xml']).toContain('Initial Unit Price (Japanese Yen, JPY)');
    expect(jpyZip['xl/worksheets/sheet1.xml']).toContain('Final Total Amount (Japanese Yen, JPY)');

    expect(bidComparisonExcelService.buildComparisonExcelAttachments(sampleRfq, [])).toEqual([]);

    const builtEmail = mailerService.buildRfqFinalComparisonEmail('buyer@acme.com', {
      rfq: { ...sampleRfq, currency: 'GBP', quotes: [singleBidVendor, resubmittedVendor] },
      quotes: [singleBidVendor, resubmittedVendor],
      recipientName: 'Procurement Lead',
    });
    expect(builtEmail.attachments).toHaveLength(2);
    expect(builtEmail.attachments[0].filename).toBe('RFQ2026USD01_ItemWise_Comparison.xlsx');
    expect(builtEmail.attachments[1].filename).toBe('RFQ2026USD01_RFQLevel_Comparison.xlsx');
    expect(builtEmail.html).toContain('£');
    expect(builtEmail.html).toContain('RFQ2026USD01_ItemWise_Comparison.xlsx');
    expect(builtEmail.html).toContain('RFQ2026USD01_RFQLevel_Comparison.xlsx');
  });

  test('mailer builders format monetary fields in RFQ currency (USD / AED)', () => {
    const invite = mailerService.buildRfqInviteEmail('vendor@acme.com', {
      rfq: {
        rfqNumber: 'RFQ-AED-99',
        title: 'Chiller Unit',
        currency: 'AED',
        budget: 120000,
        extractedEntities: [{ itemName: 'Chiller', quantity: 1, unit: 'Nos' }],
      },
    });
    expect(invite.html).toContain('Unit Price (AED)*');
    expect(invite.html).toContain('Total Amount (AED)');
    expect(invite.html).toContain('AED 120,000');

    const jpyInvite = mailerService.buildRfqInviteEmail('vendor@acme.com', {
      rfq: {
        rfqNumber: 'RFQ-JPY-99',
        title: 'Precision Bearing',
        currency: 'JPY',
        currencyName: 'Japanese Yen',
        budget: 500000,
        extractedEntities: [{ itemName: 'Bearing', quantity: 2, unit: 'Nos' }],
      },
    });
    expect(jpyInvite.html).toContain('Unit Price (Japanese Yen, JPY)*');
    expect(jpyInvite.html).toContain('Total Amount (Japanese Yen, JPY)');
    expect(jpyInvite.html).toContain('JPY 500,000');

    const ack = mailerService.buildQuoteAcknowledgementEmail('vendor@acme.com', {
      rfqNumber: 'RFQ-USD-10',
      rfq: { rfqNumber: 'RFQ-USD-10', currency: 'USD' },
      quote: { unitPrice: 250, totalPrice: 2500 },
    });
    expect(ack.html).toContain('$250');
    expect(ack.html).toContain('$2,500');

    const fail = mailerService.buildQuoteFailureEmail('vendor@acme.com', {
      rfqNumber: 'RFQ-EUR-20',
      currency: 'EUR',
      reason: 'Missing price',
    });
    expect(fail.html).toContain('Unit Price (EUR, €)*');
  });

  test('handles edge branches: 4+ vendors (L1-L4+, col > 26), legacy fallbacks, warrantyMonths, and empty items', () => {
    // 1. hasQuoteResubmitted edge branches
    expect(bidComparisonExcelService.hasQuoteResubmitted(null)).toBe(false);
    expect(bidComparisonExcelService.hasQuoteResubmitted({ lineItemQuotes: [null, { initialQuotedPrice: 500, finalNegotiatedPrice: 400 }] })).toBe(true);
    expect(bidComparisonExcelService.hasQuoteResubmitted({ lineItemQuotes: [{ initialUnitPrice: 100, finalUnitPrice: 100, initialQuotedPrice: 100, finalNegotiatedPrice: 100 }] })).toBe(false);

    // 2. Normalize fallback RFQ items from rfq.lineItems, quotes[0].lineItemQuotes, and empty RFQ title
    const fromQuotesModel = bidComparisonExcelService.buildComparisonWorksheetRows(
      { rfqNumber: 'R-FALLBACK-1', title: '' },
      [{ vendorId: 'v-a', unitPrice: 100, lineItemQuotes: [{ quantity: 0, uom: 'Set', specs: 'Spec A', taxRate: 18, discount: 5, leadTime: '9 Days', warrantyMonths: 6 }] }],
      { includeItemWiseWarrantyLeadTime: true }
    );
    expect(fromQuotesModel.rows[2][1].value).toContain('Item 1');
    expect(fromQuotesModel.rows[2][8].value).toBe('6 Month(s)');
    expect(fromQuotesModel.rows[2][9].value).toBe('9 Days');

    const emptyBothModel = bidComparisonExcelService.buildComparisonWorksheetRows(
      { rfqNumber: 'R-EMPTY' },
      [{ vendorId: 'v-empty', totalPrice: 500, lineItemQuotes: [] }],
      { includeItemWiseWarrantyLeadTime: false }
    );
    expect(emptyBothModel.rows[2][1].value).toBe('RFQ Line Item');
    expect(emptyBothModel.rows.find((r) => r[1]?.value === 'Overall Warranty')[4].value).toBe('—');
    expect(emptyBothModel.rows.find((r) => r[1]?.value === 'Overall Lead Time')[4].value).toBe('—');

    // 3. 4 vendors (L1, L2, L3, L4+ styling & > 26 cols generating AA..AF letters) with single-line item & header string fallback
    const fourVendors = [
      { vendorId: 'v1', vendorName: 'V1', totalPrice: 100, initialUnitPrice: 120, finalUnitPrice: 100, initialQuotedPrice: 120, finalNegotiatedPrice: 100, hasResubmitted: true, submissionCount: 2, lineItemQuotes: [] },
      { vendorId: 'v2', vendorName: 'V2', totalPrice: 200, unitPrice: 200, leadTime: '3 Weeks', warranty: 'Lifetime', lineItemQuotes: [{ itemName: 'Different Name', quantity: 1, unitPrice: 200, leadTimeDays: 10 }, { itemName: 'Extra', unitPrice: 200, leadTimeDays: 10 }] },
      { vendorId: 'v3', vendorName: 'V3', totalPrice: 300, unitPrice: 300, lineItemQuotes: [{ lineItemId: 'other', itemName: 'Unmatched', unitPrice: 300 }] },
      { vendorId: 'v4', totalPrice: 0, unitPrice: 400, remarks: 'Final note', submittedAt: '2026-12-12' },
    ];
    const fourModel = bidComparisonExcelService.buildComparisonWorksheetRows(
      { rfqNumber: 'R-4V', title: 'Single Line', lineItems: [{ id: 'single-1', description: 'Boiler', specification: 'SS', quantity: 1, uom: 'Set' }], currency: 'INR' },
      fourVendors,
      { includeItemWiseWarrantyLeadTime: true }
    );
    expect(fourModel.rankedVendorsCount).toBe(4);
    expect(fourModel.rows[0].length).toBe(4 + 4 * 8); // 36 cols -> covers A..AJ (beyond Z!)
    const fourBuf = bidComparisonExcelService.buildComparisonWorkbookBuffer(
      { rfqNumber: 'R-4V', lineItems: [{ id: 'single-1', description: 'Boiler', quantity: 1 }], currency: 'INR' },
      fourVendors,
      { includeItemWiseWarrantyLeadTime: true }
    );
    const extracted = extractZipFileEntries(fourBuf);
    expect(extracted['xl/worksheets/sheet1.xml']).toContain('AF');
    expect(extracted['xl/styles.xml']).toContain('₹');
    expect(bidComparisonExcelService.resolveOverallVendorLeadTime({ lineItemQuotes: [{ leadTimeDays: 5 }, { leadTimeDays: 5 }] })).toBe('5 Days');
    expect(bidComparisonExcelService.resolveLineItemPricing(null, null, null, 2).initialUnitPrice).toBe(0);
    expect(bidComparisonExcelService.resolveLineItemPricing({ hasResubmitted: true, unitPrice: 120 }, { unitRate: 120, gstRate: 18, taxPercent: 18 }, 0, 1).finalUnitPrice).toBe(120);
    expect(bidComparisonExcelService.resolveLineItemPricing({ hasResubmitted: true, submissionCount: 2, finalUnitPrice: 95, finalNegotiatedPrice: 190 }, { unitPrice: 95 }, 2, 1).finalTotalAmount).toBe(190);
    expect(bidComparisonExcelService.resolveLineItemPricing({ hasResubmitted: true, unitPrice: 120, discountPercent: 10, taxRate: 5 }, {}, 2, 2)).toMatchObject({ discPct: 10, gstPct: 5, finalUnitPrice: 120 });
    expect(bidComparisonExcelService.buildComparisonWorksheetRows({}, [], { includeItemWiseWarrantyLeadTime: true }).rankedVendorsCount).toBe(0);
    expect(bidComparisonExcelService.createZipBuffer([{ name: 'bin.dat', data: Buffer.from([1, 2, 3]) }]).length).toBeGreaterThan(30);
    // Cover XML escaping & quote-level discount/gst/amount fallbacks
    const escBuf = bidComparisonExcelService.buildComparisonWorkbookBuffer(
      { rfqNumber: 'R&<1>"\'', title: 'Valve & "Pipe" <1>', extractedEntities: [{ id: '1', itemName: 'Pipe & <Tee>', quantity: 1, unit: 'Nos' }] },
      [{ vendorId: 'v-q', vendorName: 'Q & Co', discountPercent: 10, gstPercent: 18, unitPrice: 200, totalPrice: 212.4, lineItemQuotes: [{ lineItemId: '1', itemName: 'Pipe', unitPrice: 200, amount: 212.4 }] }],
      { includeItemWiseWarrantyLeadTime: false }
    );
    expect(extractZipFileEntries(escBuf)['xl/worksheets/sheet1.xml']).toContain('&amp;');

    // Cover remaining branch paths: description-only RFQ item, null lineItemQuotes entry, fallbackQuote string leadTime, empty id fallback
    const altModel = bidComparisonExcelService.buildComparisonWorksheetRows(
      { id: 'r-alt', lineItems: [{ description: 'Desc Only', quantity: 2, unit: 'Kg' }] },
      [
        { vendorId: 'v-n', totalAmount: 200, leadTime: '6 Weeks', lineItemQuotes: [null, { itemName: 'Desc Only', unitPrice: 100 }] },
        { vendorId: 'v-z', totalPrice: 0, lineItemQuotes: [] },
      ],
      { includeItemWiseWarrantyLeadTime: true }
    );
    expect(altModel.rows[2][9].value).toBe('6 Weeks');
    expect(bidComparisonExcelService.buildComparisonExcelAttachments({ id: 'rfq-id-only' }, [{ vendorId: 'v1', unitPrice: 10 }])[0].filename).toBe('rfq-id-only_ItemWise_Comparison.xlsx');
    expect(bidComparisonExcelService.buildComparisonExcelAttachments({}, [{ vendorId: 'v1', unitPrice: 10 }])[0].filename).toBe('RFQ_ItemWise_Comparison.xlsx');
    expect(bidComparisonExcelService.buildRankedQuotes(null, [{ quantity: 1 }])).toEqual([]);
  });
});

describe('Currency Detection in AI/Email Extraction & Store Normalization', () => {
  test('detectCurrencyFromText, resolveExplicitCurrency, and buildRFQDraft preserve explicit currency and default to INR', async () => {
    expect(geminiService.resolveExplicitCurrency(null)).toBeNull();
    expect(geminiService.resolveExplicitCurrency('   ')).toBeNull();
    expect(geminiService.resolveExplicitCurrency('inr')).toBe('INR');
    expect(geminiService.resolveExplicitCurrency('₹')).toBe('INR');
    expect(geminiService.resolveExplicitCurrency('Rs.')).toBe('INR');
    expect(geminiService.resolveExplicitCurrency('Rupees')).toBe('INR');
    expect(geminiService.resolveExplicitCurrency('$')).toBe('USD');
    expect(geminiService.resolveExplicitCurrency('US$')).toBe('USD');
    expect(geminiService.resolveExplicitCurrency('US Dollars')).toBe('USD');
    expect(geminiService.resolveExplicitCurrency('€')).toBe('EUR');
    expect(geminiService.resolveExplicitCurrency('Euros')).toBe('EUR');
    expect(geminiService.resolveExplicitCurrency('£')).toBe('GBP');
    expect(geminiService.resolveExplicitCurrency('Pound Sterling')).toBe('GBP');
    expect(geminiService.resolveExplicitCurrency('UAE Dirham')).toBe('AED');
    expect(geminiService.resolveExplicitCurrency('Dirhams')).toBe('AED');
    expect(geminiService.resolveExplicitCurrency('JPY')).toBeNull();

    expect(geminiService.detectCurrencyFromText(null)).toBeNull();
    expect(geminiService.detectCurrencyFromText('Budget: $45,000 USD')).toBe('USD');
    expect(geminiService.detectCurrencyFromText('($) quote attached')).toBe('USD');
    expect(geminiService.detectCurrencyFromText('Rate €200 per unit')).toBe('EUR');
    expect(geminiService.detectCurrencyFromText('Quote in £500 GBP')).toBe('GBP');
    expect(geminiService.detectCurrencyFromText('Amount AED 15000')).toBe('AED');
    expect(geminiService.detectCurrencyFromText('Estimated ₹1,20,000')).toBe('INR');
    expect(geminiService.detectCurrencyFromText('Rs. 1,200 only')).toBe('INR');
    expect(geminiService.detectCurrencyFromText('No currency stated here')).toBeNull();

    const parsedTemplateEur = geminiService.parseTemplateATableReply(
      {
        subject: 'Quote in EUR',
        bodyText: 'S.No | Item Description | Qty | UOM | Unit Rate (€) | Discount (%) | GST (%) | Amount (€)\n1 | Valve | [5] | Nos | €120 | [none] | [e.g. 18] | €600\nFooter Note | Valid 30 days',
      },
      [{ itemName: 'Valve', quantity: 5, unit: 'Nos' }]
    );
    expect(parsedTemplateEur.currency).toBe('EUR');
    expect(parsedTemplateEur.unitPrice).toBe(120);

    const parsedTemplateNoRateHeader = geminiService.parseTemplateATableReply(
      { bodyText: 'Col A | Amount | Discount\n1 | 100 | 0' },
      []
    );
    expect(parsedTemplateNoRateHeader).toBeNull();

    const parsedTemplateA = geminiService.parseTemplateATableReply(
      {
        bodyText: 'S.No | Item Description | Qty | UOM | Unit Rate ($) | Discount (%) | GST (%) | Amount ($)\n1 | Copper Pipe | 10 | Mtr | $25 | 0 | 0 | $250',
      },
      [{ itemName: 'Copper Pipe', quantity: 10, unit: 'Mtr' }]
    );
    expect(parsedTemplateA).not.toBeNull();
    expect(parsedTemplateA.currency).toBe('USD');
    expect(parsedTemplateA.unitPrice).toBe(25);

    const draftUsd = await rfqIngestionService.buildRFQDraft({
      title: 'USD Bolts',
      currency: 'usd',
      lineItems: [{ itemName: 'Hex Bolt', quantity: 10, unit: 'Nos' }],
    });
    expect(draftUsd.draft.currency).toBe('USD');

    const draftDefault = await rfqIngestionService.buildRFQDraft({
      title: 'Default Currency RFQ',
      lineItems: [{ itemName: 'Steel Rod', quantity: 5, unit: 'MT' }],
    });
    expect(draftDefault.draft.currency).toBe('INR');

    const draftByCurrencyCode = await rfqIngestionService.buildRFQDraft({
      title: 'CurrencyCode EUR RFQ',
      currencyCode: 'EUR',
      lineItems: [{ itemName: 'Unknown Custom Part', quantity: 2, unit: 'Nos' }],
    });
    expect(draftByCurrencyCode.draft.currency).toBe('EUR');

    const fallbackMinorClass = rfqIngestionService.classifyLineItem({ itemName: 'Widget X' }, 'Plumbing', 'UnmappedMinor');
    expect(fallbackMinorClass.minorCategory).toBe('Plumbing');
    expect(rfqIngestionService.ensureFutureDeliveryDate('2099-02-31', 5)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test('storeService createRFQ & updateRFQ persist and normalize currency cleanly', () => {
    const created = storeService.createRFQ({
      title: 'AED Procurement Test',
      category: 'IT',
      currency: 'aed',
      budget: 50000,
    });
    expect(created.currency).toBe('AED');

    const updated = storeService.updateRFQ(created.id, { currency: 'EUR' });
    expect(updated.currency).toBe('EUR');
  });

  test('extractQuotationFromEmail inherits rfqContext.currency and forwards inline attachment parts', async () => {
    const prevKey = process.env.GEMINI_API_KEY_1;
    const prevFetch = global.fetch;
    process.env.GEMINI_API_KEY_1 = 'test-gemini-key-mc';
    geminiService.clearKeyCooldowns();

    jest.spyOn(quoteDocumentExtractor, 'extractVendorQuoteAttachments').mockReturnValue({
      extractedText: 'Quoted Rate: £200',
      inlineParts: [{ fileName: 'quote.pdf', mimeType: 'application/pdf', data: Buffer.from('pdf').toString('base64') }],
      processedAttachments: [{ format: 'pdf' }],
    });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [{
          content: {
            parts: [{ text: JSON.stringify({ unitPrice: 200, totalPrice: 400, lineItemQuotes: [{ itemName: 'Pump', quantity: 2, unitPrice: 200, totalPrice: 400 }] }) }],
          },
        }],
      }),
    });

    try {
      const extracted = await geminiService.extractQuotationFromEmail(
        {
          subject: 'Quotation',
          bodyText: 'Please see attached GBP quote.',
          attachments: [{ fileName: 'quote.pdf', contentType: 'application/pdf', content: 'cGRm' }],
        },
        {
          rfqNumber: 'RFQ-GBP-1',
          currency: 'GBP',
          extractedEntities: [{ itemName: 'Pump', quantity: 2, unit: 'Nos' }],
        }
      );
      expect(extracted.success).toBe(true);
      expect(extracted.currency).toBe('GBP');
      expect(extracted.unitPrice).toBe(200);
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY_1;
      else process.env.GEMINI_API_KEY_1 = prevKey;
      global.fetch = prevFetch;
    }
  });
});

describe('Email Gateway Multi-Currency Integration', () => {
  const vendorCfg = {
    enabled: true,
    user: 'vendor-intake@procucev.com',
    address: 'vendor-intake@procucev.com',
    isVendorMailbox: true,
  };

  beforeEach(() => {
    storeService.reset();
    emailGatewayService.resetAutoReplyMemory();
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(emailGatewayQueries, 'hasProcessed').mockResolvedValue(false);
    jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
    jest.spyOn(emailGatewayQueries, 'countRecentOutcomes').mockResolvedValue(0);
    jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgement').mockResolvedValue('claim-mc-1');
    jest.spyOn(emailGatewayQueries, 'completeClaimedAcknowledgement').mockResolvedValue(true);
    jest.spyOn(emailGatewayQueries, 'releaseClaimedAcknowledgement').mockResolvedValue(true);
    jest.spyOn(mailerService, 'isConfigured').mockReturnValue(true);
  });

  afterEach(() => {
    rfqChaserScheduler.clearScheduledChasers('all');
    storeService.reset();
    jest.restoreAllMocks();
  });

  test('propagates explicit extracted RFQ currency and inherits RFQ currency on vendor quote & failure notices', async () => {
    const buyer = {
      id: 'buyer-mc-1',
      organizationName: 'EuroMach Co',
      corporateEmail: 'buyer.mc@euromach.test',
      subscriptionPlan: 'version_1',
      city: 'Pune',
      state: 'Maharashtra',
      pincode: '411001',
    };
    storeService.buyerAccounts.push(buyer);

    const vendor = storeService.addVendor({
      name: 'Alpha Euro Supply',
      email: 'sales@alphaeuro.test',
      category: 'Industrial Machinery',
    });

    const buyerCfg = emailGatewayService.resolveConfig({
      EMAIL_GATEWAY_ENABLED: 'true',
      EMAIL_GATEWAY_USER: 'rfq@procucev.com',
      EMAIL_GATEWAY_ADDRESS: 'rfq@procucev.com',
    });

    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValueOnce({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      model: 'gemini-test',
      documentTitle: 'USD Valves',
      currency: 'USD',
      estimatedBudget: 20000,
      category: 'Industrial Machinery',
      lineItems: [{ itemName: 'Control Valve', quantity: 5, unit: 'Nos' }],
    });
    jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue({ sent: true });

    const rfqEmail = Buffer.from(
      'From: buyer.mc@euromach.test\r\nTo: rfq@procucev.com\r\nSubject: USD Control Valves\r\nMessage-ID: <mc-rfq-usd@euromach.test>\r\nContent-Type: text/plain\r\n\r\nPlease quote $20,000 USD for 5 Control Valves.',
      'utf8'
    );
    const rfqRes = await emailGatewayService.processMessage(rfqEmail, buyerCfg);
    expect(rfqRes.status).toBe(emailGatewayQueries.INGESTION_OUTCOME.INGESTED);
    const createdRfq = storeService.getRFQs()[0];
    expect(createdRfq.currency).toBe('USD');

    // Failure email when vendor quote has missing price uses RFQ currency symbol ($)
    const failSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail').mockResolvedValue({ sent: true });
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValueOnce({
      unitPrice: 0,
      totalPrice: null,
      leadTimeDays: 10,
    });
    const invalidQuoteEmail = Buffer.from(
      `From: ${vendor.email}\r\nTo: vendor-intake@procucev.com\r\nSubject: Re: Quote ${createdRfq.rfqNumber}\r\nMessage-ID: <mc-bad-usd@alphaeuro.test>\r\nContent-Type: text/plain\r\n\r\nDelivery in 10 days`,
      'utf8'
    );
    const invalidRes = await emailGatewayService.processMessage(invalidQuoteEmail, vendorCfg);
    expect(invalidRes.status).toBe(emailGatewayQueries.INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
    expect(failSpy).toHaveBeenCalledWith(
      vendor.email,
      expect.objectContaining({
        currency: 'USD',
        reason: 'Unit Price (USD, $) is mandatory and must be greater than 0.',
        missingFields: ['Unit Price (USD, $)'],
      })
    );

    // Valid vendor quote omitting extraction.currency inherits targetRfq.currency ('EUR')
    const eurRfq = {
      id: 'rfq-mc-eur-1',
      rfqNumber: 'RFQ-MC-EUR-01',
      title: 'EUR Bearings',
      currency: 'EUR',
      status: 'Quotes Pending',
      buyerEmail: buyer.corporateEmail,
      assignedVendors: [{ vendorId: vendor.id, name: vendor.name, email: vendor.email }],
      quotes: [],
      extractedEntities: [{ itemName: 'Ball Bearing', quantity: 10, unit: 'Nos' }],
    };
    storeService.rfqs.push(eurRfq);
    jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
    jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValueOnce({
      unitPrice: 120,
      totalPrice: 1200,
      leadTimeDays: 7,
      lineItemQuotes: [{ itemName: 'Ball Bearing', quantity: 10, unitPrice: 120, totalPrice: 1200 }],
    });
    const eurQuoteEmail = Buffer.from(
      `From: ${vendor.email}\r\nTo: vendor-intake@procucev.com\r\nSubject: Re: Quotation ${eurRfq.rfqNumber}\r\nMessage-ID: <mc-eur-quote@alphaeuro.test>\r\nContent-Type: text/plain\r\n\r\nUnit Price: 120`,
      'utf8'
    );
    const quoteRes = await emailGatewayService.processMessage(eurQuoteEmail, vendorCfg);
    expect(quoteRes.status).toBe(emailGatewayQueries.INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(storeService.getRFQById(eurRfq.id).quotes[0].currency).toBe('EUR');
  });

  test('persists, updates, and clears currencyName cleanly across constants, ingestion draft, and storeService', async () => {
    expect(resolveCurrencyNameForCode('JPY', '  Japanese   Yen  ')).toBe('Japanese Yen');
    expect(resolveCurrencyNameForCode('INR', 'Indian Rupee')).toBe('');
    expect(resolveCurrencyNameForCode('USD', 'US Dollar')).toBe('');

    const jpyDraft = await rfqIngestionService.buildRFQDraft({
      title: 'Precision Gears',
      currency: 'JPY',
      currencyName: 'Japanese Yen',
      lineItems: [{ itemName: 'Helical Gear', quantity: 5, unit: 'Nos' }],
    });
    expect(jpyDraft.draft.currency).toBe('JPY');
    expect(jpyDraft.draft.currencyName).toBe('Japanese Yen');

    const createdJpy = storeService.createRFQ({
      title: 'Custom Currency RFQ',
      category: 'Packaging & Printing',
      currency: 'JPY',
      currencyName: 'Japanese Yen',
      deliveryLocation: 'Chennai',
      deliveryPincode: '600001',
      targetDeliveryDate: '2026-12-30',
      extractedEntities: [{ itemName: 'Carton Box', quantity: 50, unit: 'Nos' }],
    }, { persist: false });
    expect(createdJpy.currency).toBe('JPY');
    expect(createdJpy.currencyName).toBe('Japanese Yen');

    storeService.addQuoteToRFQ(createdJpy.id, {
      vendorId: 'v-jpy-1',
      vendorName: 'Tokyo Pack',
      unitPrice: 400,
      totalPrice: 20000,
    }, { persist: false, notify: false });
    expect(storeService.getRFQById(createdJpy.id).quotes[0].currency).toBe('JPY');
    expect(storeService.getRFQById(createdJpy.id).quotes[0].currencyName).toBe('Japanese Yen');

    const titleOnlyUpdate = storeService.updateRFQ(createdJpy.id, { title: 'Custom Currency RFQ v2' }, { persist: false, notify: false });
    expect(titleOnlyUpdate.currency).toBe('JPY');
    expect(titleOnlyUpdate.currencyName).toBe('Japanese Yen');

    const durableUpdate = await storeService.updateRFQDurably(createdJpy.id, { currency: 'SGD', currencyName: 'Singapore Dollar' });
    expect(durableUpdate.currency).toBe('SGD');
    expect(durableUpdate.currencyName).toBe('Singapore Dollar');

    const resetToPreset = storeService.updateRFQ(createdJpy.id, { currency: 'INR', currencyName: 'Stale Name' }, { persist: false, notify: false });
    expect(resetToPreset.currency).toBe('INR');
    expect(resetToPreset.currencyName).toBeUndefined();
  });

  test('email gateway preserves custom currencyName across RFQ extraction, quote validation failure, and vendor quote ingestion', async () => {
    const buyer = {
      id: 'buyer-mc-jpy',
      organizationName: 'Tokyo Mills',
      corporateEmail: 'buyer.jpy@tokyomills.test',
      subscriptionPlan: 'version_1',
      city: 'Chennai',
      state: 'Tamil Nadu',
      pincode: '600001',
    };
    storeService.buyerAccounts.push(buyer);
    const vendor = storeService.addVendor({
      name: 'Osaka Bearings KK',
      email: 'sales@osakabearings.test',
      category: 'Industrial Machinery',
    });

    const buyerCfg = emailGatewayService.resolveConfig({
      EMAIL_GATEWAY_ENABLED: 'true',
      EMAIL_GATEWAY_USER: 'rfq@procucev.com',
      EMAIL_GATEWAY_ADDRESS: 'rfq@procucev.com',
    });

    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValueOnce({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      model: 'gemini-test',
      documentTitle: 'JPY Servo Drives',
      currency: 'JPY',
      currencyName: 'Japanese Yen',
      estimatedBudget: 350000,
      category: 'Industrial Machinery',
      lineItems: [{ itemName: 'AC Servo Drive', quantity: 5, unit: 'Nos', deliveryLocation: 'Chennai', deliveryPincode: '600001' }],
    });
    jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue({ sent: true });

    const rawRfq = Buffer.from(
      `From: ${buyer.corporateEmail}\r\nTo: rfq@procucev.com\r\nSubject: JPY Servo Drives\r\nMessage-ID: <jpy-rfq-gateway@test>\r\nContent-Type: text/plain\r\n\r\n5 AC Servo Drives`,
      'utf8'
    );
    const createdRes = await emailGatewayService.processMessage(rawRfq, buyerCfg);
    expect(createdRes.status).toBe(emailGatewayQueries.INGESTION_OUTCOME.INGESTED);
    const jpyRfq = storeService.rfqs.find((r) => r.currency === 'JPY' && r.currencyName === 'Japanese Yen');
    expect(jpyRfq).toBeTruthy();

    // Missing price triggers failure email with (Japanese Yen, JPY)
    const failSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail').mockResolvedValue({ sent: true });
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValueOnce({ unitPrice: 0, leadTimeDays: 12 });
    const badQuote = Buffer.from(
      `From: ${vendor.email}\r\nTo: vendor-intake@procucev.com\r\nSubject: Re: ${jpyRfq.rfqNumber}\r\nMessage-ID: <jpy-bad-quote@test>\r\nContent-Type: text/plain\r\n\r\nLead time 12 days`,
      'utf8'
    );
    const badRes = await emailGatewayService.processMessage(badQuote, vendorCfg);
    expect(badRes.status).toBe(emailGatewayQueries.INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
    expect(failSpy).toHaveBeenCalledWith(
      vendor.email,
      expect.objectContaining({
        currency: 'JPY',
        currencyName: 'Japanese Yen',
        reason: 'Unit Price (Japanese Yen, JPY) is mandatory and must be greater than 0.',
      })
    );

    // Valid quote inherits JPY + Japanese Yen and optional discount/gst/warranty fields
    jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
    jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValueOnce({
      unitPrice: 70000,
      totalPrice: 350000,
      leadTimeDays: 10,
      warranty: '2 Years',
      discountPercent: 5,
      gstPercent: 18,
      lineItemQuotes: [{ itemName: 'AC Servo Drive', quantity: 5, unitPrice: 70000, totalPrice: 350000 }],
    });
    const okQuote = Buffer.from(
      `From: ${vendor.email}\r\nTo: vendor-intake@procucev.com\r\nSubject: Re: Quote ${jpyRfq.rfqNumber}\r\nMessage-ID: <jpy-ok-quote@test>\r\nContent-Type: text/plain\r\n\r\nJPY 70000 per unit`,
      'utf8'
    );
    const okRes = await emailGatewayService.processMessage(okQuote, vendorCfg);
    expect(okRes.status).toBe(emailGatewayQueries.INGESTION_OUTCOME.QUOTE_INGESTED);
    const storedQuote = storeService.getRFQById(jpyRfq.id).quotes.find((q) => q.vendorId === vendor.id);
    expect(storedQuote.currency).toBe('JPY');
    expect(storedQuote.currencyName).toBe('Japanese Yen');
    expect(storedQuote.warranty).toBe('2 Years');
    expect(storedQuote.discountPercent).toBe(5);
    expect(storedQuote.gstPercent).toBe(18);
  });
});
