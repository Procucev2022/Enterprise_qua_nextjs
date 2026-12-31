import {
  buildBidComparisonWorksheet,
  findVendorLineItemPrice,
  rankComparisonQuotes,
} from '@/lib/bidComparisonExport';
import type { QuoteComparison, RFQItem } from '@/lib/types';

describe('partial quote integration (bidComparisonExport)', () => {
  const rfq8 = {
    id: 'rfq-8',
    rfqNumber: 'RFQ262912563859',
    title: 'Mode 3 Test RFQ - 8 Line Items',
    currency: 'INR',
    extractedEntities: Array.from({ length: 8 }, (_, idx) => ({
      id: `item-${idx + 1}`,
      itemName: `Item ${idx + 1}`,
      quantity: idx === 0 ? 20 : 1,
      unit: 'Units',
    })),
  } as unknown as RFQItem;

  const makeFull = (id: string, name: string, total: number): QuoteComparison => ({
    vendorId: id,
    vendorName: name,
    vendorCategory: 'Client List',
    unitPrice: total / 8,
    totalPrice: total,
    leadTimeDays: 10,
    aiMatchScore: 90,
    warrantyYears: 1,
    complianceStatus: 'Fully Compliant',
    paymentTerms: 'Net 30',
    remarks: '',
    lineItemQuotes: rfq8.extractedEntities.map((item) => ({
      lineItemId: item.id,
      itemName: item.itemName,
      quantity: item.quantity,
      unitPrice: total / 8 / item.quantity,
      gstPercent: 0,
      totalPrice: total / 8,
      isQuoted: true,
    })),
  });

  const makePartial = (id: string, name: string, count: number, total: number): QuoteComparison => ({
    vendorId: id,
    vendorName: name,
    vendorCategory: 'Client List',
    unitPrice: total / count,
    totalPrice: total,
    leadTimeDays: 7,
    aiMatchScore: 80,
    warrantyYears: 1,
    complianceStatus: 'Pending Review',
    paymentTerms: 'Net 30',
    remarks: '',
    lineItemQuotes: rfq8.extractedEntities.map((item, idx) =>
      idx < count
        ? {
            lineItemId: item.id,
            itemName: item.itemName,
            quantity: item.quantity,
            unitPrice: total / count / item.quantity,
            totalPrice: total / count,
            isQuoted: true,
          }
        : {
            lineItemId: item.id,
            itemName: item.itemName,
            quantity: item.quantity,
            unitPrice: null,
            totalPrice: null,
            isQuoted: false,
          }
    ),
  });

  test('buildBidComparisonWorksheet orders Full L1/L2/L3 first, Partial Not Ranked after, and writes NA cells', () => {
    const quotes = [
      makePartial('d', 'Vendor D', 1, 20492),
      makeFull('c', 'Vendor C', 1500000),
      makePartial('f', 'Vendor F', 3, 400000),
      makeFull('a', 'Vendor A', 1000000),
      makePartial('e', 'Vendor E', 7, 950000),
      makeFull('b', 'Vendor B', 1200000),
    ];

    const ws = buildBidComparisonWorksheet(rfq8, quotes, { includeWarrantyAndLeadTime: false });
    const headerTexts = [
      ws['E1']?.v,
      ws['K1']?.v,
      ws['Q1']?.v,
      ws['W1']?.v,
      ws['AC1']?.v,
      ws['AI1']?.v,
    ].map(String);

    expect(headerTexts[0]).toContain('Vendor A');
    expect(headerTexts[0]).toContain('L1');
    expect(headerTexts[1]).toContain('Vendor B');
    expect(headerTexts[1]).toContain('L2');
    expect(headerTexts[2]).toContain('Vendor C');
    expect(headerTexts[2]).toContain('L3');
    expect(headerTexts[3]).toContain('Vendor E');
    expect(headerTexts[3]).toContain('Not Ranked');
    expect(headerTexts[3]).toContain('7/8 quoted');
    expect(headerTexts[4]).toContain('Vendor F');
    expect(headerTexts[4]).toContain('3/8 quoted');
    expect(headerTexts[5]).toContain('Vendor D');
    expect(headerTexts[5]).toContain('1/8 quoted');
    expect(headerTexts.some((h) => /\bL[456]\b/.test(h))).toBe(false);
    expect(ws['AI10']?.v).toBe('NA');
  });

  test('rankComparisonQuotes keeps all 10 full quotes ranked ahead of 3 partial quotes', () => {
    const full = Array.from({ length: 10 }, (_, idx) => makeFull(`f-${idx}`, `Full ${idx}`, 100000 + idx * 1000));
    const partial = Array.from({ length: 3 }, (_, idx) => makePartial(`p-${idx}`, `Partial ${idx}`, idx + 1, 5000));
    const rankMap = rankComparisonQuotes(rfq8, [...partial, ...full]);
    for (let i = 0; i < 10; i += 1) {
      expect(rankMap.get(`f-${i}`)?.rank).toBe(i + 1);
    }
    for (let i = 0; i < 3; i += 1) {
      expect(rankMap.get(`p-${i}`)?.rank).toBeNull();
      expect(rankMap.get(`p-${i}`)?.label).toBe('Not Ranked');
    }
  });

  test('rankComparisonQuotes handles 8 full + 5 partial without bumping any full quote', () => {
    const full = Array.from({ length: 8 }, (_, idx) => makeFull(`f-${idx}`, `Full ${idx}`, 200000 + idx * 5000));
    const partial = Array.from({ length: 5 }, (_, idx) => makePartial(`p-${idx}`, `Partial ${idx}`, idx + 1, 5000));
    const rankMap = rankComparisonQuotes(rfq8, [...partial, ...full]);
    for (let i = 0; i < 8; i += 1) {
      expect(rankMap.get(`f-${i}`)?.rank).toBe(i + 1);
    }
    for (let i = 0; i < 5; i += 1) {
      expect(rankMap.get(`p-${i}`)?.rank).toBeNull();
    }
  });

  test('0 full + 2 partial assigns NO L1 rank', () => {
    const rankMap = rankComparisonQuotes(rfq8, [makePartial('p1', 'P1', 3, 50000), makePartial('p2', 'P2', 1, 10000)]);
    expect(rankMap.get('p1')?.rank).toBeNull();
    expect(rankMap.get('p2')?.rank).toBeNull();
    expect(rankMap.get('p1')?.label).toBe('Not Ranked');
    expect(rankMap.get('p2')?.label).toBe('Not Ranked');
  });

  test('findVendorLineItemPrice avoids duplicate-name collision and positional shift', () => {
    const dupItems = [
      { id: 'd1', itemName: 'Bolt', quantity: 10, unit: 'Nos', technicalSpecs: '', targetDate: '', confidence: 1, category: '', majorCategory: '', minorCategory: '' },
      { id: 'd2', itemName: 'Bolt', quantity: 20, unit: 'Nos', technicalSpecs: '', targetDate: '', confidence: 1, category: '', majorCategory: '', minorCategory: '' },
    ];
    const quote = makePartial('p', 'P', 0, 0);
    quote.lineItemQuotes = [{ itemName: 'Bolt', quantity: 10, unitPrice: 99, totalPrice: 990, isQuoted: true }];
    expect(findVendorLineItemPrice(quote, dupItems[0], dupItems)).toBeUndefined();
  });
});
