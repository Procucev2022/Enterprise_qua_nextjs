import * as XLSX from 'xlsx';
import XLSXStyle from 'xlsx-js-style';
import {
  downloadBidComparisonExcel,
  downloadVendorQuotationExcel,
  downloadFullQuotesExcel,
  downloadSingleVendorQuoteExcel,
  downloadMultiSheetWorkbook,
  buildBidComparisonWorksheet,
  computeQuoteSummary,
  resolveLineItemPricing,
  resolveLineItemDiscountPercent,
  formatDiscountPercentLabel,
  resolveLineItemGstPercent,
  formatGstPercentLabel,
  resolveLineItemWarrantyLabel,
  resolveLineItemLeadTimeLabel,
  resolveLineItemInitialUnitPrice,
  resolveLineItemFinalUnitPrice,
  resolveLineItemInitialQuotedPrice,
  resolveLineItemFinalNegotiatedPrice,
  hasQuoteResubmitted,
  resolveQuoteLeadTimeLabel,
  resolveQuoteWarrantyLabel,
  rankComparisonQuotes,
  formatWarrantyLabel,
  getRfqLineItems,
  getDistinctItemSubtitle,
} from '@/lib/bidComparisonExport';
import type { RFQItem, QuoteComparison, LineItemBid } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('xlsx', () => ({
  utils: {
    json_to_sheet: jest.fn(() => ({})),
    aoa_to_sheet: jest.fn(() => ({})),
    encode_cell: jest.fn(({ r, c }: { r: number; c: number }) => `C${c}R${r}`),
  },
  write: jest.fn(() => new Uint8Array([1, 2, 3])),
}));

jest.mock('xlsx-js-style', () => ({
  __esModule: true,
  default: {
    write: jest.fn(() => new Uint8Array([1, 2, 3])),
  },
}));

function makeRfq(overrides: Partial<RFQItem> = {}): RFQItem {
  return {
    rfqNumber: 'RFQ-2026-TEST01',
    extractedEntities: [
      { id: 'li-1', itemName: 'Pump', quantity: 2, unit: 'Nos', targetDate: '', technicalSpecs: '', confidence: 1, category: 'IT', minorCategory: '' },
      { id: 'li-2', itemName: 'Valve', quantity: 5, unit: 'Nos', targetDate: '', technicalSpecs: '', confidence: 1, category: 'IT', minorCategory: '' },
    ],
    ...overrides,
  } as RFQItem;
}

function makeQuote(overrides: Partial<QuoteComparison> = {}): QuoteComparison {
  return {
    vendorId: 'v-1',
    vendorName: 'Acme Co',
    vendorCategory: 'Client List',
    unitPrice: 100,
    totalPrice: 1000,
    leadTimeDays: 10,
    aiMatchScore: 80,
    warrantyYears: 1,
    complianceStatus: 'Fully Compliant',
    paymentTerms: 'Net 30',
    remarks: '',
    ...overrides,
  } as QuoteComparison;
}

describe('downloadMultiSheetWorkbook', () => {
  let createObjectURLSpy: jest.SpyInstance;
  let revokeObjectURLSpy: jest.SpyInstance;
  let clickSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    createObjectURLSpy = jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:multi-sheet');
    revokeObjectURLSpy = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });

  afterEach(() => {
    createObjectURLSpy.mockRestore();
    revokeObjectURLSpy.mockRestore();
    clickSpy.mockRestore();
  });

  test('uses optional headers and truncates sheet names to Excel limits before downloading', () => {
    const longName = 'A worksheet name that exceeds thirty-one characters';
    downloadMultiSheetWorkbook([
      { name: longName, rows: [{ Item: 'Pump' }], header: ['Item', 'Quantity'] },
      { name: 'Overview', rows: [{ Vendor: 'Acme' }] },
    ], 'Quotes.xlsx');

    expect(XLSX.utils.json_to_sheet).toHaveBeenNthCalledWith(1, [{ Item: 'Pump' }], { header: ['Item', 'Quantity'] });
    expect(XLSX.utils.json_to_sheet).toHaveBeenNthCalledWith(2, [{ Vendor: 'Acme' }]);
    expect(XLSX.write).toHaveBeenCalledWith(
      expect.objectContaining({
        SheetNames: [longName.slice(0, 31), 'Overview'],
      }),
      { bookType: 'xlsx', type: 'array' },
    );
    expect(clickSpy).toHaveBeenCalled();
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:multi-sheet');
  });
});

describe('downloadBidComparisonExcel and buildBidComparisonWorksheet', () => {
  let createObjectURLSpy: jest.SpyInstance;
  let revokeObjectURLSpy: jest.SpyInstance;
  let clickSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    createObjectURLSpy = jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
    revokeObjectURLSpy = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });

  afterEach(() => {
    createObjectURLSpy.mockRestore();
    revokeObjectURLSpy.mockRestore();
    clickSpy.mockRestore();
  });

  test('builds enterprise format with 2 header rows, 8 vendor sub-columns, and BasicAmount summary', () => {
    const quote = makeQuote({
      lineItemQuotes: [
        { lineItemId: 'li-1', itemName: 'Pump', quantity: 2, unitPrice: 500, totalPrice: 1000 },
        { lineItemId: 'li-2', itemName: 'Valve', quantity: 5, unitPrice: 50, totalPrice: 250 },
      ],
    });

    downloadBidComparisonExcel(makeRfq(), [quote]);

    expect(XLSX.utils.aoa_to_sheet).toHaveBeenCalledWith([
      ['S.No', 'Item / Vendor Description', 'Qty', 'UOM', 'Acme Co (GST Pending (NM))', '', '', '', '', '', '', ''],
      ['', '', '', '', 'Initial Unit Price (INR, ₹)', 'Final Unit Price (INR, ₹)', 'Discount (%)', 'GST %', 'Warranty', 'Lead Time', 'Initial Total Amount (INR, ₹)', 'Final Total Amount (INR, ₹)'],
      [1, 'Pump', 2, 'Nos', 500, 'NA', 'NA', 'NM', '1 Year(s)', '10 Days', 1000, 'NA'],
      [2, 'Valve', 5, 'Nos', 50, 'NA', 'NA', 'NM', '1 Year(s)', '10 Days', 250, 'NA'],
      ['', 'Basic Amount', '', '', '₹1,250', '', '', '', '', '', '', ''],
      ['', 'Discount Amount', '', '', '', '', '', '', '', '', '', ''],
      ['', 'GST Amount', '', '', '', '', '', '', '', '', '', ''],
      ['', 'Total Amount', '', '', '₹1,250 (Excl. GST — NM)', '', '', '', '', '', '', ''],
      ['', 'Payment Terms', '', '', 'Net 30', '', '', '', '', '', '', ''],
      ['', 'Submitted', '', '', UI_STRINGS.dataLoad.emptyCell, '', '', '', '', '', '', ''],
      ['', 'Remarks', '', '', UI_STRINGS.dataLoad.emptyCell, '', '', '', '', '', '', ''],
      ['', 'NM = Not Mentioned (GST missing)', '', ''],
    ]);

    const passedAoa = (XLSX.utils.aoa_to_sheet as jest.Mock).mock.calls[0][0] as unknown[][];
    expect(passedAoa.some((row) => row.includes('Best Price'))).toBe(false);
    expect(passedAoa.some((row) => row.every((cell) => cell === ''))).toBe(false);

    expect(XLSXStyle.write).toHaveBeenCalledWith(
      expect.objectContaining({
        SheetNames: ['Sheet1'],
      }),
      { bookType: 'xlsx', type: 'array' }
    );
  });

  test('handles blended quotes and populates GSTAmount and TotalAmount when taxes are present', () => {
    const quoteWithTaxes = makeQuote({
      vendorName: 'Beta Industrial',
      unitPrice: 200,
      totalPrice: 1400,
      taxes: 252,
    });

    downloadBidComparisonExcel(makeRfq(), [quoteWithTaxes]);

    expect(XLSX.utils.aoa_to_sheet).toHaveBeenCalledWith(
      expect.arrayContaining([
        ['', 'Basic Amount', '', '', '₹1,400', '', '', '', '', '', '', ''],
        ['', 'Discount Amount', '', '', '', '', '', '', '', '', '', ''],
        ['', 'GST Amount', '', '', '₹252', '', '', '', '', '', '', ''],
        ['', 'Total Amount', '', '', '₹1,652', '', '', '', '', '', '', ''],
      ])
    );
  });

  test('matches vendor item by name when id is not present or does not match', () => {
    const quote = makeQuote({
      lineItemQuotes: [
        { itemName: 'Pump', quantity: 2, unitPrice: 520, totalPrice: 1040 },
        { itemName: 'Unknown', quantity: 1, unitPrice: 10, totalPrice: 10 },
      ],
    });
    const rfq = makeRfq({
      extractedEntities: [
        { id: '', itemName: ' Pump ', quantity: 2, unit: 'Nos', targetDate: '', technicalSpecs: '', confidence: 1, category: 'IT', majorCategory: 'IT', minorCategory: '' },
        { id: 'li-999', itemName: '', quantity: 1, unit: 'Nos', targetDate: '', technicalSpecs: '', confidence: 1, category: 'IT', majorCategory: 'IT', minorCategory: '' },
      ],
    });

    downloadBidComparisonExcel(rfq, [quote]);

    expect(XLSX.utils.aoa_to_sheet).toHaveBeenCalledWith(
      expect.arrayContaining([
        [1, ' Pump ', 2, 'Nos', 520, 'NA', 'NA', 'NM', '1 Year(s)', '10 Days', 1040, 'NA'],
        [2, '', 1, 'Nos', 100, 'NA', 'NA', 'NM', '1 Year(s)', '10 Days', 100, 'NA'],
      ])
    );
  });

  test('triggers a download with the RFQ number in the filename', () => {
    downloadBidComparisonExcel(makeRfq(), [makeQuote()]);

    expect(XLSXStyle.write).toHaveBeenCalledWith(expect.anything(), { bookType: 'xlsx', type: 'array' });
    expect(createObjectURLSpy).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:mock-url');
  });
});

describe('downloadVendorQuotationExcel', () => {
  let createObjectURLSpy: jest.SpyInstance;
  let revokeObjectURLSpy: jest.SpyInstance;
  let clickSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    createObjectURLSpy = jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
    revokeObjectURLSpy = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });

  afterEach(() => {
    createObjectURLSpy.mockRestore();
    revokeObjectURLSpy.mockRestore();
    clickSpy.mockRestore();
  });

  const lineItems: LineItemBid[] = [
    { id: 'li-1', description: 'Pump', quantity: 2, unit: 'Nos', unitPrice: 0, leadTimeDays: 0, marketBandStatus: 'optimal', paymentTerms: '' },
    { id: 'li-2', description: 'Valve', quantity: 5, unit: 'Nos', unitPrice: 0, leadTimeDays: 0, marketBandStatus: 'optimal', paymentTerms: '' },
  ];

  test('exports strictly 7 columns by default when includeWarrantyAndLeadTime is false', () => {
    downloadVendorQuotationExcel(
      'RFQ-2026-TEST01',
      lineItems,
      { 'li-1': '500', 'li-2': '50' },
      { 'li-1': '10' },
      { 'li-1': '18' }
    );

    expect(XLSX.utils.json_to_sheet).toHaveBeenCalledWith(
      [
        {
          Item: 'Pump',
          Quantity: 2,
          UOM: 'Nos',
          'Unit Price (INR, ₹)': 500,
          'Discount (%)': 10,
          'GST (%)': 18,
          'Total Amount (INR, ₹)': 1062,
        },
        {
          Item: 'Valve',
          Quantity: 5,
          UOM: 'Nos',
          'Unit Price (INR, ₹)': 50,
          'Discount (%)': '',
          'GST (%)': '',
          'Total Amount (INR, ₹)': 250,
        },
        {
          Item: 'Overall Lead Time (Days)',
          Quantity: '',
          UOM: '',
          'Unit Price (INR, ₹)': '',
          'Discount (%)': '',
          'GST (%)': '',
          'Total Amount (INR, ₹)': '',
        },
        {
          Item: 'Overall Warranty (Years)',
          Quantity: '',
          UOM: '',
          'Unit Price (INR, ₹)': '',
          'Discount (%)': '',
          'GST (%)': '',
          'Total Amount (INR, ₹)': '',
        },
      ],
      {
        header: ['Item', 'Quantity', 'UOM', 'Unit Price (INR, ₹)', 'Discount (%)', 'GST (%)', 'Total Amount (INR, ₹)'],
      }
    );
  });

  test('builds one row per line item with all 9 columns when includeWarrantyAndLeadTime is true', () => {
    downloadVendorQuotationExcel(
      'RFQ-2026-TEST01',
      lineItems,
      { 'li-1': '500', 'li-2': '50' },
      { 'li-1': '10' },
      { 'li-1': '18' },
      { 'li-1': '2', 'li-2': '1' },
      { 'li-1': '14', 'li-2': '7' },
      true
    );

    expect(XLSX.utils.json_to_sheet).toHaveBeenCalledWith(
      [
        {
          Item: 'Pump',
          Quantity: 2,
          UOM: 'Nos',
          'Unit Price (INR, ₹)': 500,
          'Discount (%)': 10,
          'GST (%)': 18,
          'Warranty (Years)': 2,
          'Lead Time (Days)': 14,
          'Total Amount (INR, ₹)': 1062,
        },
        {
          Item: 'Valve',
          Quantity: 5,
          UOM: 'Nos',
          'Unit Price (INR, ₹)': 50,
          'Discount (%)': '',
          'GST (%)': '',
          'Warranty (Years)': 1,
          'Lead Time (Days)': 7,
          'Total Amount (INR, ₹)': 250,
        },
      ],
      {
        header: [
          'Item',
          'Quantity',
          'UOM',
          'Unit Price (INR, ₹)',
          'Discount (%)',
          'GST (%)',
          'Warranty (Years)',
          'Lead Time (Days)',
          'Total Amount (INR, ₹)',
        ],
      }
    );
  });

  test('leaves rate/amount blank (not 0) for a line item not yet priced (both 7-col and 9-col modes)', () => {
    downloadVendorQuotationExcel('RFQ-2026-TEST01', lineItems, { 'li-1': '500' });

    expect(XLSX.utils.json_to_sheet).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          Item: 'Valve',
          'Unit Price (INR, ₹)': '',
          'Discount (%)': '',
          'GST (%)': '',
          'Total Amount (INR, ₹)': '',
        }),
      ]),
      expect.anything(),
    );

    downloadVendorQuotationExcel('RFQ-2026-TEST01', lineItems, { 'li-1': '500' }, {}, {}, {}, {}, true);

    expect(XLSX.utils.json_to_sheet).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          Item: 'Valve',
          'Unit Price (INR, ₹)': '',
          'Discount (%)': '',
          'GST (%)': '',
          'Warranty (Years)': '',
          'Lead Time (Days)': '',
          'Total Amount (INR, ₹)': '',
        }),
      ]),
      expect.anything(),
    );
  });

  test('triggers a download with the RFQ number in the filename', () => {
    downloadVendorQuotationExcel('RFQ-2026-TEST01', lineItems, { 'li-1': '500', 'li-2': '50' });

    expect(XLSX.write).toHaveBeenCalledWith(expect.anything(), { bookType: 'xlsx', type: 'array' });
    expect(createObjectURLSpy).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:mock-url');
  });
});

describe('downloadFullQuotesExcel', () => {
  let createObjectURLSpy: jest.SpyInstance;
  let revokeObjectURLSpy: jest.SpyInstance;
  let clickSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    createObjectURLSpy = jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
    revokeObjectURLSpy = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });

  afterEach(() => {
    createObjectURLSpy.mockRestore();
    revokeObjectURLSpy.mockRestore();
    clickSpy.mockRestore();
  });

  test('exports multi-tab workbook with itemized and non-itemized quotes', () => {
    const itemizedQuote = makeQuote({
      vendorId: 'v-1',
      vendorName: 'Acme Co',
      isBestPrice: true,
      lineItemQuotes: [
        { lineItemId: 'li-1', itemName: 'Pump', quantity: 2, unitPrice: 500, totalPrice: 1000 },
      ],
    });

    const nonItemizedQuote = makeQuote({
      vendorId: 'v-2',
      vendorName: 'Beta Ltd',
      isBestPrice: false,
      unitPrice: 300,
      totalPrice: 2100,
    });

    downloadFullQuotesExcel(makeRfq(), [itemizedQuote, nonItemizedQuote]);

    expect(XLSXStyle.write).toHaveBeenCalledWith(
      expect.objectContaining({
        SheetNames: ['Sheet1'],
      }),
      { bookType: 'xlsx', type: 'array' }
    );
    expect(createObjectURLSpy).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
  });
});

describe('downloadSingleVendorQuoteExcel', () => {
  let createObjectURLSpy: jest.SpyInstance;
  let revokeObjectURLSpy: jest.SpyInstance;
  let clickSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    createObjectURLSpy = jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
    revokeObjectURLSpy = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });

  afterEach(() => {
    createObjectURLSpy.mockRestore();
    revokeObjectURLSpy.mockRestore();
    clickSpy.mockRestore();
  });

  test('exports single vendor quote with itemized line items and totals', () => {
    const quote = makeQuote({
      vendorName: 'Delta Systems',
      lineItemQuotes: [
        { lineItemId: 'li-1', itemName: 'Pump', quantity: 2, unitPrice: 500, totalPrice: 1000 },
      ],
    });

    downloadSingleVendorQuoteExcel(makeRfq(), quote);

    expect(XLSX.utils.json_to_sheet).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ 'Item Name': 'Pump', 'Unit Price (INR, ₹)': 500 }),
        expect.objectContaining({ 'Item Name': 'TOTAL BID AMOUNT', 'Total Amount (INR, ₹)': 1000 }),
      ]),
      expect.anything()
    );
    expect(createObjectURLSpy).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
  });

  test('exports single vendor quote when lineItemQuotes is empty and handles special character vendor name', () => {
    const quoteWithoutLineItems = makeQuote({
      vendorName: 'Delta & Sons / Ltd.',
      lineItemQuotes: undefined,
      totalPrice: 2000,
      unitPrice: 200,
      leadTimeDays: 15,
      warrantyYears: 2,
    });

    downloadSingleVendorQuoteExcel(
      makeRfq({
        extractedEntities: [
          { id: 'li-x', itemName: 'Spare Part', quantity: 10, unit: undefined } as any,
        ],
      }),
      quoteWithoutLineItems
    );

    // The unit is left blank when the RFQ line has none, and the quote total is not copied onto each line.
    expect(XLSX.utils.json_to_sheet).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ 'Item Name': 'Spare Part', 'Unit': '', 'Unit Price (INR, ₹)': '', 'Total Amount (INR, ₹)': '' }),
      ]),
      expect.anything()
    );
  });
});

describe('bidComparisonExport Additional Branch Coverage', () => {
  let createObjectURLSpy: jest.SpyInstance;
  let revokeObjectURLSpy: jest.SpyInstance;
  let clickSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    createObjectURLSpy = jest.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
    revokeObjectURLSpy = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });

  afterEach(() => {
    createObjectURLSpy.mockRestore();
    revokeObjectURLSpy.mockRestore();
    clickSpy.mockRestore();
  });

  test('downloadFullQuotesExcel covers score breakdown, missing fallbacks, and non-itemized remarks', () => {
    const fullScoreQuote = makeQuote({
      vendorName: 'Alpha Tech',
      scoreBreakdown: {
        price: { raw: 100, weighted: 45 },
        leadTime: { raw: 90, weighted: 27 },
        warranty: { raw: 80, weighted: 20 },
      } as any,
      aiMatchScore: undefined,
      isBestPrice: true,
      leadTimeDays: undefined,
      warrantyYears: undefined,
      complianceStatus: undefined,
      paymentTerms: undefined,
      submittedAt: '2026-05-01T12:00:00Z',
      remarks: undefined,
      vendorCategory: undefined,
      totalPrice: undefined,
      unitPrice: undefined,
      lineItemQuotes: [
        {
          lineItemId: undefined,
          itemName: 'Item Without ID',
          quantity: 1,
          unit: undefined,
          unitPrice: 50,
          totalPrice: 50,
          leadTimeDays: undefined,
          warrantyYears: undefined,
        } as any,
      ],
    });

    const fallbackQuote = makeQuote({
      vendorName: 'Beta Tech',
      scoreBreakdown: undefined,
      aiMatchScore: 75,
      isBestPrice: false,
      leadTimeDays: 0,
      warrantyYears: 0,
      paymentTerms: '50% advance',
      submittedAt: undefined,
      remarks: 'Fast delivery',
      lineItemQuotes: [],
    });

    const rfqWithEmptyFields: RFQItem = {
      rfqNumber: 'RFQ-EMPTY-01',
      title: 'Empty Fields RFQ',
      category: undefined,
      extractedEntities: [
        {
          id: undefined,
          itemName: '',
          quantity: undefined,
          unit: undefined,
          majorCategory: undefined,
          minorCategory: undefined,
          targetDate: undefined,
          technicalSpecs: undefined,
        } as any,
      ],
    } as any;

    downloadFullQuotesExcel(rfqWithEmptyFields, [fullScoreQuote, fallbackQuote]);
    expect(XLSXStyle.write).toHaveBeenCalled();
  });

  test('downloadBidComparisonExcel and downloadVendorQuotationExcel handle empty and unpriced lines', () => {
    // Empty extractedEntities in rfq
    downloadBidComparisonExcel({ rfqNumber: 'RFQ-NONE', extractedEntities: undefined } as any, []);

    // Line items with and without rates
    const lineBids: LineItemBid[] = [
      { id: 'lb-1', description: 'Item 1', quantity: 5, unit: undefined, unitPrice: 0, leadTimeDays: 0, marketBandStatus: 'optimal' as const, paymentTerms: 'Net 30' },
      { id: 'lb-2', description: 'Item 2', quantity: 2, unit: 'Kg', unitPrice: 150, leadTimeDays: 5, marketBandStatus: 'optimal' as const, paymentTerms: 'Net 30' },
    ];
    downloadVendorQuotationExcel('RFQ-RATE-TEST', lineBids, { 'lb-2': '150' });

    expect(XLSX.utils.json_to_sheet).toHaveBeenCalled();
  });

  test('covers all variations of downloadMultiSheetWorkbook', () => {
    downloadMultiSheetWorkbook([
      { name: 'DirectSheet', worksheet: {} as any },
      { name: 'EmptySheet' },
      { name: 'RowsNoHeader', rows: [{ col: 'val' }] },
      { name: 'RowsWithHeader', rows: [{ col: 'val' }], header: ['col'] },
    ], 'AllSheets.xlsx');

    expect(XLSX.write).toHaveBeenCalled();
  });

  test('covers all branches of buildBidComparisonWorksheet and format generation', () => {
    // 1. Null/undefined inputs
    buildBidComparisonWorksheet(null as any, null as any);

    // 2. Extracted entities variations (mock specs, matching specs, distinct specs, invalid qty)
    const complexRfq = makeRfq({
      rfqNumber: '', // test fallback to 'RFQ'
      extractedEntities: [
        { id: 'e-1', itemName: 'Industrial Pump', technicalSpecs: 'standard enterprise specification', quantity: 2, unit: 'Nos' } as any,
        { id: 'e-2', itemName: 'Motor', technicalSpecs: 'industrial grade', quantity: '5' as any, unit: 'Sets' } as any,
        { id: 'e-3', itemName: 'Valve', technicalSpecs: 'Valve', quantity: 'invalid_qty' as any, unit: '' } as any,
        { id: 'e-4', itemName: 'Pipe', technicalSpecs: 'Seamless SS316', quantity: 0, unit: 'Meters' } as any,
        { id: 'e-5', itemName: '', technicalSpecs: '', quantity: 1, unit: 'Nos' } as any,
      ],
    });

    // 3. Quotes with varied itemized and blended structures
    const quote1 = makeQuote({
      vendorName: '', // test fallback to 'Vendor 1'
      isBestPrice: true,
      warrantyYears: 0, // tests 'None' branch
      paymentTerms: 'Immediate',
      submittedAt: '2026-06-15T09:00:00Z',
      remarks: 'Best rate',
      taxRate: 12, // custom taxRate
      taxes: 120, // explicit taxes
      lineItemQuotes: [
        { lineItemId: 'e-1', itemName: 'Industrial Pump', quantity: 2, unitPrice: '500' as any, totalPrice: '1000' as any } as any, // string prices
        { lineItemId: 'e-2', itemName: 'Motor', quantity: 5, unitPrice: 'invalid' as any, totalPrice: 'invalid' as any } as any, // invalid strings
        { lineItemId: 'e-3', itemName: 'Valve', quantity: 1, unitPrice: 80, totalPrice: undefined as any } as any, // rate * qty fallback with invalid qty
        { lineItemId: 'e-4', itemName: 'Pipe', quantity: 0, unitPrice: 20, totalPrice: undefined as any } as any, // rate * qty with qty = 0
      ],
    } as any);

    const quote2 = makeQuote({
      vendorName: 'Global Supplier',
      isBestPrice: false, // tests 'No' branch
      warrantyYears: undefined, // tests 'N/A' branch
      paymentTerms: undefined, // tests 'N/A' branch
      submittedAt: undefined, // tests 'N/A' branch
      remarks: undefined, // tests 'None' branch
      totalPrice: 0, // basicAmount 0
      unitPrice: 100, // blended unit price
      taxes: undefined, // taxes calculation from taxRate
      lineItemQuotes: undefined, // blended quote, not matched
    });

    const quote3 = makeQuote({
      vendorName: 'Super Vendor',
      warrantyYears: -1, // tests 'N/A' branch
      unitPrice: 0,
      totalPrice: 500, // blended totalPrice fallback when qty is 0
      taxes: undefined,
      lineItemQuotes: [],
    });

    downloadBidComparisonExcel(complexRfq, [quote1, quote2, quote3]);
    downloadFullQuotesExcel(complexRfq, [quote1, quote2, quote3]);

    expect(XLSX.utils.aoa_to_sheet).toHaveBeenCalled();
    expect(XLSXStyle.write).toHaveBeenCalled();
  });

  test('covers all branches of downloadSingleVendorQuoteExcel', () => {
    // 1. Line item quotes with individual leadTime and warranty
    const detailedQuote = makeQuote({
      vendorName: 'Alpha_100',
      leadTimeDays: 15,
      warrantyYears: 2,
      lineItemQuotes: [
        { lineItemId: 'li-1', itemName: 'Item A', quantity: 2, unit: 'Nos', unitPrice: 100, totalPrice: 200, leadTimeDays: 7, warrantyYears: 1 } as any,
        { lineItemId: '', itemName: 'Item B', quantity: 1, unit: '', unitPrice: 50, totalPrice: 50, leadTimeDays: undefined, warrantyYears: undefined } as any,
      ],
    });

    downloadSingleVendorQuoteExcel(makeRfq(), detailedQuote);

    // 2. Line item quotes undefined, empty extracted entities, undefined leadTime/warranty
    const emptyQuote = makeQuote({
      vendorName: 'Empty Vendor',
      leadTimeDays: undefined,
      warrantyYears: undefined,
      totalPrice: 0,
      unitPrice: 0,
      lineItemQuotes: undefined,
    });

    downloadSingleVendorQuoteExcel({ rfqNumber: 'RFQ-000', extractedEntities: undefined } as any, emptyQuote);

    expect(XLSX.utils.json_to_sheet).toHaveBeenCalled();
  });

  test('covers shared quote summary, line-item fallback, tax rate, and warranty edge cases', () => {
    const emptyRfq = makeRfq({ extractedEntities: [], lineItems: [{ id: 'leg-1', itemName: 'Legacy Valve', quantity: 2, unit: 'Nos' }] } as any);
    expect(getRfqLineItems(emptyRfq)).toHaveLength(1);
    expect(getDistinctItemSubtitle({ itemName: 'Motor', technicalSpecs: 'Motor' })).toBeNull();
    expect(getDistinctItemSubtitle({ itemName: 'Motor', itemDescription: '3-Phase IE3' })).toBe('3-Phase IE3');

    const taxableOnlyQuote = makeQuote({
      taxableAmount: 1000,
      subtotal: undefined,
      totalPrice: undefined as any,
      unitPrice: undefined as any,
      taxRate: 18,
      taxes: undefined,
      lineItemQuotes: [],
    });
    expect(computeQuoteSummary({ rfqNumber: 'R1', extractedEntities: [] } as any, taxableOnlyQuote)).toEqual({
      basicAmount: 1000,
      discountAmount: null,
      gstAmount: 180,
      totalAmount: 1180,
      deliveryCharges: 0,
    });

    const subtotalOnlyQuote = makeQuote({
      taxableAmount: undefined,
      subtotal: 800,
      totalPrice: undefined as any,
      unitPrice: undefined as any,
      lineItemQuotes: [{ itemName: 'Part', quantity: 1, unitPrice: 800, totalPrice: 800, taxAmount: 144 }],
    });
    expect(computeQuoteSummary({ rfqNumber: 'R1', extractedEntities: [] } as any, subtotalOnlyQuote)).toEqual({
      basicAmount: 800,
      discountAmount: null,
      gstAmount: 144,
      totalAmount: 944,
      deliveryCharges: 0,
    });

    const unitOnlyQuote = makeQuote({
      taxableAmount: undefined,
      subtotal: undefined,
      totalPrice: undefined as any,
      unitPrice: 250,
      taxes: undefined,
      lineItemQuotes: [],
    });
    expect(computeQuoteSummary({ rfqNumber: 'R1', quantity: 4, extractedEntities: [] } as any, unitOnlyQuote)).toEqual({
      basicAmount: 1000,
      discountAmount: null,
      gstAmount: null,
      totalAmount: 1000,
      deliveryCharges: 0,
    });

    const partialQuote = makeQuote({
      unitPrice: 500,
      lineItemQuotes: [{ lineItemId: 'other', itemName: 'Other Item', quantity: 1, unitPrice: 500, totalPrice: 500 }],
    });
    expect(resolveLineItemPricing(partialQuote, { id: 'x', itemName: 'Named Item', quantity: 2 } as any, 2)).toEqual({
      rate: null,
      amount: null,
      matched: undefined,
    });
    expect(resolveLineItemPricing({ unitPrice: 0, totalPrice: 600, lineItemQuotes: [] } as any, { id: 'x', itemName: 'Single', quantity: 3 } as any, 1)).toEqual({
      rate: 200,
      amount: 600,
      matched: undefined,
    });

    expect(formatWarrantyLabel(0)).toBe(UI_STRINGS.screens.quoteMatrix.warrantyNone);
    expect(formatWarrantyLabel(null)).toBe(UI_STRINGS.screens.quoteMatrix.warrantyNotSpecified);
    expect(rankComparisonQuotes(null, []).size).toBe(0);
  });

  test('exports Rate, Discount %, GST %, Warranty, Lead Time, Amount and full untruncated specs in downloadFullQuotesExcel', () => {
    const gstRfq = makeRfq({
      extractedEntities: [
        {
          id: 'g-1',
          itemName: 'Servo Motor',
          quantity: 2,
          unit: 'Nos',
          targetDate: '',
          technicalSpecs: '400W Brushless AC\nIP65 Enclosure\n230V Input',
          confidence: 1,
          category: 'Auto',
          majorCategory: 'Auto',
          minorCategory: '',
        },
        { id: 'g-2', itemName: 'Drive Unit', quantity: 1, unit: 'Nos', targetDate: '', technicalSpecs: '', confidence: 1, category: 'Auto', majorCategory: 'Auto', minorCategory: '' },
        { id: 'g-3', itemName: 'Sensor', quantity: 1, unit: 'Nos', targetDate: '', technicalSpecs: '', confidence: 1, category: 'Auto', majorCategory: 'Auto', minorCategory: '' },
      ],
    });

    const portalQuote = makeQuote({
      vendorId: 'v-g1',
      vendorName: 'Precision Motors',
      taxRate: 12.5,
      taxes: 2450,
      warrantyYears: 2,
      leadTimeDays: 14,
      lineItemQuotes: [
        {
          lineItemId: 'g-1',
          itemName: 'Servo Motor',
          quantity: 2,
          unitPrice: 5000,
          discountPercent: 5,
          discountAmount: 500,
          taxableAmount: 9500,
          totalPrice: 9500,
          initialQuotedPrice: 10000,
          finalNegotiatedPrice: 9500,
          taxRate: 18,
          warrantyYears: 3,
          leadTimeDays: 10,
        },
        { lineItemId: 'g-2', itemName: 'Drive Unit', quantity: 1, unitPrice: 9000, totalPrice: 9000, taxAmount: 2000, warrantyYears: 1, leadTimeDays: 20 },
        { lineItemId: 'g-3', itemName: 'Sensor', quantity: 1, unitPrice: 1000, totalPrice: 1000 },
      ],
    });

    const emailQuote = makeQuote({
      vendorId: 'v-g2',
      vendorName: 'Eastern Electricals',
      totalPrice: 19000,
      taxes: 3420,
      warrantyYears: 1,
      leadTimeDays: 12,
      lineItemQuotes: [
        { lineItemId: 'g-1', itemName: 'Servo Motor', quantity: 2, unitPrice: 5000, totalPrice: 10000 },
        { lineItemId: 'g-2', itemName: 'Drive Unit', quantity: 1, unitPrice: 9000, totalPrice: 9000 },
      ],
    });

    const l3Quote = makeQuote({
      vendorId: 'v-g3',
      vendorName: 'Gamma Traders',
      totalPrice: 25000,
      taxes: 4500,
      warrantyYears: 1,
      leadTimeDays: 15,
      lineItemQuotes: [
        { lineItemId: 'g-1', itemName: 'Servo Motor', quantity: 2, unitPrice: 7000, totalPrice: 14000 },
        { lineItemId: 'g-2', itemName: 'Drive Unit', quantity: 1, unitPrice: 11000, totalPrice: 11000 },
      ],
    });

    const l4Quote = makeQuote({
      vendorId: 'v-g4',
      vendorName: 'Delta Corp',
      totalPrice: 30000,
      taxes: 5400,
      warrantyYears: 1,
      leadTimeDays: 18,
      lineItemQuotes: [
        { lineItemId: 'g-1', itemName: 'Servo Motor', quantity: 2, unitPrice: 9000, totalPrice: 18000 },
        { lineItemId: 'g-2', itemName: 'Drive Unit', quantity: 1, unitPrice: 12000, totalPrice: 12000 },
      ],
    });

    (XLSX.utils.aoa_to_sheet as jest.Mock).mockReturnValueOnce({
      C1R2: { v: 'Servo Motor\nSpec: 400W Brushless AC\nIP65 Enclosure\n230V Input', t: 's' },
    });

    downloadFullQuotesExcel(gstRfq, [portalQuote, emailQuote]);

    expect(XLSX.utils.aoa_to_sheet).toHaveBeenCalledWith([
      ['S.No', 'Item / Vendor Description', 'Qty', 'UOM', 'Precision Motors (GST Pending (NM))', '', '', '', '', '', '', '', 'Eastern Electricals (Not Ranked — Did not submit all line items (2/3 quoted))', '', '', '', '', '', '', ''],
      ['', '', '', '', 'Initial Unit Price (INR, ₹)', 'Final Unit Price (INR, ₹)', 'Discount (%)', 'GST %', 'Warranty', 'Lead Time', 'Initial Total Amount (INR, ₹)', 'Final Total Amount (INR, ₹)', 'Initial Unit Price (INR, ₹)', 'Final Unit Price (INR, ₹)', 'Discount (%)', 'GST %', 'Warranty', 'Lead Time', 'Initial Total Amount (INR, ₹)', 'Final Total Amount (INR, ₹)'],
      [1, 'Servo Motor\nSpec: 400W Brushless AC\nIP65 Enclosure\n230V Input', 2, 'Nos', 5000, 5000, '5%', '18%', '3 Year(s)', '10 Days', 10000, 9500, 5000, 'NA', 'NA', '18%', '1 Year(s)', '12 Days', 10000, 'NA'],
      [2, 'Drive Unit', 1, 'Nos', 9000, 9000, 'NA', '22.22%', '1 Year(s)', '20 Days', 9000, 9000, 9000, 'NA', 'NA', '18%', '1 Year(s)', '12 Days', 9000, 'NA'],
      [3, 'Sensor', 1, 'Nos', 1000, 1000, 'NA', '12.5%', '', '', 1000, 1000, 'NA', 'NA', 'NA', 'NA', 'NA', 'NA', 'NA', 'NA'],
      ['', 'Basic Amount', '', '', '₹20,000', '', '', '', '', '', '', '', '₹19,000', '', '', '', '', '', '', ''],
      ['', 'Discount Amount', '', '', '₹500', '', '', '', '', '', '', '', '', '', '', '', '', '', '', ''],
      ['', 'GST Amount', '', '', '₹2,450', '', '', '', '', '', '', '', '₹3,420', '', '', '', '', '', '', ''],
      ['', 'Total Amount', '', '', '₹21,950 (Excl. GST — NM)', '', '', '', '', '', '', '', '₹22,420 (Excl. GST — NM)', '', '', '', '', '', '', ''],
      ['', 'Payment Terms', '', '', 'Net 30', '', '', '', '', '', '', '', 'Net 30', '', '', '', '', '', '', ''],
      ['', 'Submitted', '', '', UI_STRINGS.dataLoad.emptyCell, '', '', '', '', '', '', '', UI_STRINGS.dataLoad.emptyCell, '', '', '', '', '', '', ''],
      ['', 'Remarks', '', '', UI_STRINGS.dataLoad.emptyCell, '', '', '', '', '', '', '', UI_STRINGS.dataLoad.emptyCell, '', '', '', '', '', '', ''],
      ['', 'NM = Not Mentioned (GST missing)', '', ''],
    ]);

    const builtWs = buildBidComparisonWorksheet(gstRfq, [portalQuote, emailQuote, l3Quote, l4Quote]) as Record<string, any>;
    expect(builtWs['!rows']).toBeDefined();
    expect(builtWs['!rows']?.[2]?.hpt).toBeGreaterThanOrEqual(50);

    // G-73 + G-41: all 4 fixtures in this block have missing per-line GST or partial lines,
    // so every unranked vendor header correctly receives neutral gray fill (F1F5F9).
    expect(builtWs.C4R0?.s?.fill?.fgColor?.rgb).toBe('F1F5F9');
    expect(builtWs.C12R0?.s?.fill?.fgColor?.rgb).toBe('F1F5F9');
    expect(builtWs.C20R0?.s?.fill?.fgColor?.rgb).toBe('F1F5F9');
    expect(builtWs.C28R0?.s?.fill?.fgColor?.rgb).toBe('F1F5F9');
    expect(builtWs.C4R1?.s?.fill).toBeUndefined();
    expect(builtWs.C4R2?.s?.fill).toBeUndefined();

    // Bold medium vertical borders separating every 8-column vendor block from Row 0 to last Row (11)
    expect(builtWs.C4R0?.s?.border?.left?.style).toBe('medium');
    expect(builtWs.C12R2?.s?.border?.left?.style).toBe('medium');
    expect(builtWs.C20R11?.s?.border?.left?.style).toBe('medium');
    expect(builtWs.C28R0?.s?.border?.left?.style).toBe('medium');
    expect(builtWs.C35R11?.s?.border?.right?.style).toBe('medium');

    // Direct helper edge checks for Initial/Final Unit Price & Initial/Final Total Amount
    expect(hasQuoteResubmitted(makeQuote({ hasResubmitted: false, submissionCount: 1 }))).toBe(false);
    expect(hasQuoteResubmitted(makeQuote({ hasResubmitted: true, submissionCount: 2 }))).toBe(true);
    expect(hasQuoteResubmitted(makeQuote({ initialUnitPrice: 500, finalUnitPrice: 450 }))).toBe(true);
    expect(hasQuoteResubmitted(makeQuote({ lineItemQuotes: [{ initialUnitPrice: 500, finalUnitPrice: 420 } as any] }))).toBe(true);

    expect(
      resolveLineItemInitialUnitPrice(
        makeQuote({ initialUnitPrice: 600, lineItemQuotes: [] }),
        { rate: 600, amount: 1200, matched: undefined }
      )
    ).toBe(600);
    expect(
      resolveLineItemFinalUnitPrice(
        makeQuote({ hasResubmitted: false, submissionCount: 1, lineItemQuotes: [] }),
        { rate: 600, amount: 1200, matched: undefined }
      )
    ).toBeNull();
    expect(
      resolveLineItemFinalUnitPrice(
        makeQuote({ hasResubmitted: true, submissionCount: 2, finalUnitPrice: 550, lineItemQuotes: [] }),
        { rate: 550, amount: 1100, matched: undefined }
      )
    ).toBe(550);

    expect(
      resolveLineItemInitialQuotedPrice(
        makeQuote({ initialQuotedPrice: 1200, lineItemQuotes: [] }),
        { rate: 1200, amount: 1200, matched: undefined }
      )
    ).toBe(1200);
    expect(
      resolveLineItemInitialQuotedPrice(
        makeQuote(),
        { rate: null, amount: null, matched: undefined }
      )
    ).toBeNull();
    expect(
      resolveLineItemFinalNegotiatedPrice(
        makeQuote({ hasResubmitted: true, submissionCount: 2, finalNegotiatedPrice: 1100, lineItemQuotes: [] }),
        { rate: 1100, amount: 1100, matched: undefined }
      )
    ).toBe(1100);
    expect(
      resolveLineItemFinalNegotiatedPrice(
        makeQuote({ hasResubmitted: false, submissionCount: 1, finalNegotiatedPrice: null, lineItemQuotes: [] }),
        { rate: 1100, amount: 1100, matched: undefined }
      )
    ).toBeNull();
    expect(
      resolveLineItemFinalNegotiatedPrice(
        makeQuote(),
        { rate: null, amount: null, matched: undefined }
      )
    ).toBeNull();

    // Verify RFQ-Level (6-column + Overall Warranty/Lead Time) and USD/EUR/Others currency headers
    jest.clearAllMocks();
    buildBidComparisonWorksheet(makeRfq({ currency: 'USD' }), [emailQuote], { includeWarrantyAndLeadTime: false });
    expect(XLSX.utils.aoa_to_sheet).toHaveBeenCalledWith(
      expect.arrayContaining([
        ['', '', '', '', 'Initial Unit Price (USD, $)', 'Final Unit Price (USD, $)', 'Discount (%)', 'GST %', 'Initial Total Amount (USD, $)', 'Final Total Amount (USD, $)'],
        ['', 'Overall Warranty', '', '', '1 Year(s)', '', '', '', '', ''],
        ['', 'Overall Lead Time', '', '', '12 Days', '', '', '', '', ''],
      ])
    );

    jest.clearAllMocks();
    buildBidComparisonWorksheet(makeRfq({ currency: 'JPY', currencyName: 'Japanese Yen' }), [emailQuote], { includeWarrantyAndLeadTime: true });
    expect(XLSX.utils.aoa_to_sheet).toHaveBeenCalledWith(
      expect.arrayContaining([
        ['', '', '', '', 'Initial Unit Price (Japanese Yen, JPY)', 'Final Unit Price (Japanese Yen, JPY)', 'Discount (%)', 'GST %', 'Warranty', 'Lead Time', 'Initial Total Amount (Japanese Yen, JPY)', 'Final Total Amount (Japanese Yen, JPY)'],
      ])
    );

    jest.clearAllMocks();
    downloadVendorQuotationExcel('RFQ-EUR-01', [{ id: 'li-1', description: 'Pump', quantity: 2, unit: 'Nos', unitPrice: 0, leadTimeDays: 0, marketBandStatus: 'optimal', paymentTerms: '' }], { 'li-1': '100' }, {}, {}, {}, {}, false, 'EUR', undefined, '14', '2');
    expect(XLSX.utils.json_to_sheet).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ 'Unit Price (EUR, €)': 100, 'Total Amount (EUR, €)': 200 }),
        expect.objectContaining({ Item: 'Overall Lead Time (Days)', Quantity: '14' }),
        expect.objectContaining({ Item: 'Overall Warranty (Years)', Quantity: '2' }),
      ]),
      expect.objectContaining({ header: ['Item', 'Quantity', 'UOM', 'Unit Price (EUR, €)', 'Discount (%)', 'GST (%)', 'Total Amount (EUR, €)'] })
    );

    // Direct helper edge checks: mixed per-line GST suppresses quote-level average fallback
    const mixedLineQuote = makeQuote({
      taxes: 180,
      discountPercent: 10,
      lineItemQuotes: [
        { lineItemId: 'g-1', itemName: 'Taxed', quantity: 1, unitPrice: 1000, totalPrice: 1000, gstPercent: 18, discountPercent: 5 },
        { lineItemId: 'g-2', itemName: 'Exempt', quantity: 1, unitPrice: 1000, totalPrice: 1000 },
      ],
    });
    expect(
      resolveLineItemGstPercent(
        mixedLineQuote,
        { rate: 1000, amount: 1000, matched: mixedLineQuote.lineItemQuotes?.[1] },
        { basicAmount: 2000, discountAmount: 50, gstAmount: 180, totalAmount: 2130, deliveryCharges: 0 }
      )
    ).toBeNull();
    expect(
      resolveLineItemGstPercent(
        makeQuote(),
        { rate: null, amount: null, matched: undefined },
        { basicAmount: 1000, discountAmount: null, gstAmount: 180, totalAmount: 1180, deliveryCharges: 0 }
      )
    ).toBeNull();
    expect(
      resolveLineItemDiscountPercent(
        mixedLineQuote,
        { rate: 1000, amount: 1000, matched: mixedLineQuote.lineItemQuotes?.[1] }
      )
    ).toBeNull();
    expect(
      resolveLineItemDiscountPercent(
        makeQuote({ discountPercent: 7.5 }),
        { rate: 1000, amount: 1000, matched: undefined }
      )
    ).toBe(7.5);
    expect(
      resolveLineItemDiscountPercent(
        makeQuote(),
        { rate: 1000, amount: 900, matched: { itemName: 'Item', quantity: 1, unitPrice: 1000, totalPrice: 900, discountAmount: 100 } }
      )
    ).toBe(10);

    expect(formatDiscountPercentLabel(5)).toBe('5%');
    expect(formatDiscountPercentLabel(0.05)).toBe('0.05%');
    expect(formatDiscountPercentLabel(0)).toBe(UI_STRINGS.dataLoad.emptyCell);
    expect(formatDiscountPercentLabel(null, '')).toBe('');

    expect(resolveQuoteWarrantyLabel(portalQuote)).toBe('Item-wise: 1–3 Year(s)');
    expect(resolveQuoteWarrantyLabel(emailQuote)).toBe('1 Year(s)');
    expect(resolveQuoteLeadTimeLabel(portalQuote)).toBe('Item-wise: 10–20 Days');
    expect(resolveQuoteLeadTimeLabel(emailQuote)).toBe('12 Days');
    expect(
      resolveQuoteLeadTimeLabel(
        makeQuote({
          leadTimeDays: 0,
          lineItemQuotes: [{ itemName: 'Uniform', quantity: 1, unitPrice: 100, totalPrice: 100, leadTimeDays: 5 }],
        })
      )
    ).toBe('5 Days');
    expect(resolveQuoteLeadTimeLabel(makeQuote({ leadTimeDays: 0, lineItemQuotes: [] }))).toBe(UI_STRINGS.dataLoad.emptyCell);
    expect(resolveLineItemWarrantyLabel(portalQuote, { rate: null, amount: null, matched: undefined })).toBe(UI_STRINGS.dataLoad.emptyCell);
    expect(resolveLineItemLeadTimeLabel(portalQuote, { rate: null, amount: null, matched: undefined })).toBe(UI_STRINGS.dataLoad.emptyCell);

    expect(formatGstPercentLabel(18)).toBe('18%');
    expect(formatGstPercentLabel(22.224)).toBe('22.22%');
    expect(formatGstPercentLabel(12.5)).toBe('12.5%');
    expect(formatGstPercentLabel(null)).toBe(UI_STRINGS.dataLoad.emptyCell);
    expect(formatGstPercentLabel(0, '')).toBe('0%'); // G-18: explicit 0% GST is valid, never empty/NM
    expect(formatGstPercentLabel(-1, '')).toBe('');
  });
});
