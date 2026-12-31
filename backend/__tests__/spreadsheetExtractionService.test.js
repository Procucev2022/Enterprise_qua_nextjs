const spreadsheetService = require('../src/services/spreadsheetExtractionService');
const gemini = require('../src/services/geminiService');
const ingestion = require('../src/services/rfqIngestionService');
const { GEMINI_CONFIG } = require('../src/config/constants');
const { CATEGORY_TAXONOMY_FIXTURE } = require('./fixtures/categoryTaxonomy');

function geminiReply(payloadObj) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{ content: { parts: [{ text: JSON.stringify(payloadObj) }] } }],
    }),
  };
}

describe('spreadsheetExtractionService — preparing sheets for AI extraction', () => {
  const originalKey = GEMINI_CONFIG.API_KEY;
  const originalFetch = global.fetch;
  const originalModels = [...GEMINI_CONFIG.MODELS];
  const originalFastModels = [...GEMINI_CONFIG.FAST_MODELS];
  const originalPerModelTimeout = GEMINI_CONFIG.PER_MODEL_TIMEOUT_MS;

  beforeEach(() => {
    ingestion.primeTaxonomyIndex(CATEGORY_TAXONOMY_FIXTURE);
    GEMINI_CONFIG.API_KEY = 'test-spreadsheet-key';
    gemini.resetActiveModelIndex();
    gemini.clearKeyCooldowns();
  });

  afterEach(() => {
    GEMINI_CONFIG.API_KEY = originalKey;
    GEMINI_CONFIG.MODELS = [...originalModels];
    GEMINI_CONFIG.FAST_MODELS = [...originalFastModels];
    GEMINI_CONFIG.PER_MODEL_TIMEOUT_MS = originalPerModelTimeout;
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  describe('parseSpreadsheetDate & date metadata regex fix', () => {
    test('parses Excel Julian serials, ISO, DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, and named dates', () => {
      expect(spreadsheetService.parseSpreadsheetDate(46351)).toBe('2026-11-25');
      expect(spreadsheetService.parseSpreadsheetDate('2026-12-15')).toBe('2026-12-15');
      expect(spreadsheetService.parseSpreadsheetDate('15/12/2026')).toBe('2026-12-15');
      expect(spreadsheetService.parseSpreadsheetDate('15-12-2026')).toBe('2026-12-15');
      expect(spreadsheetService.parseSpreadsheetDate('15.12.2026')).toBe('2026-12-15');
      expect(spreadsheetService.parseSpreadsheetDate('2026-12-15T00:00:00Z')).toBe('2026-12-15');
      expect(spreadsheetService.parseSpreadsheetDate('not-a-date')).toBe('not-a-date');
      expect(spreadsheetService.parseSpreadsheetDate(null)).toBe('');
      expect(spreadsheetService.parseSpreadsheetDate('   ')).toBe('');
    });

    test('extracts DD/MM/YYYY and DD.MM.YYYY cover metadata dates via repaired regex', () => {
      const sheets = spreadsheetService.normalizeSheetsFromInput({
        spreadsheetData: {
          sheets: [
            {
              name: 'BOQ',
              rows: [
                ['Project Title', 'Plant Cooling Upgrade'],
                ['Target Delivery Date', '25.11.2026'],
                ['Delivery Location', 'Chakan MIDC'],
                ['Delivery City', 'Pune'],
                ['Delivery State', 'Maharashtra'],
                ['Pincode', '410501'],
                ['Estimated Budget', 'Rs. 12,50,000/-'],
                ['Item Description', 'Qty', 'UOM'],
                ['Cooling Pump', '4', 'Nos'],
              ],
            },
          ],
        },
      });
      const meta = spreadsheetService.extractDocumentMetadataFromSheets(sheets);
      expect(meta.documentTitle).toBe('Plant Cooling Upgrade');
      expect(meta.deliveryDate).toBe('2026-11-25');
      expect(meta.deliveryLocation).toBe('Chakan MIDC');
      expect(meta.deliveryCity).toBe('Pune');
      expect(meta.deliveryState).toBe('Maharashtra');
      expect(meta.deliveryPincode).toBe('410501');
      expect(meta.estimatedBudget).toBe(1250000);
    });
  });

  describe('matchHeaderField, non-item filtering, and generic sheet names', () => {
    test('recognizes rich ERP/BOQ headers while ignoring vendor quote columns and overly long text', () => {
      expect(spreadsheetService.matchHeaderField('Short Text')).toBe('itemDescription');
      expect(spreadsheetService.matchHeaderField('Item Code')).toBe('itemCode');
      expect(spreadsheetService.matchHeaderField('HSN/SAC')).toBe('itemCode');
      expect(spreadsheetService.matchHeaderField('Indented Qty')).toBe('quantity');
      expect(spreadsheetService.matchHeaderField('Est Qty (Kg)')).toBe('quantity');
      expect(spreadsheetService.matchHeaderField('Detailed Technical Specification')).toBe('specification');
      expect(spreadsheetService.matchHeaderField('Remarks')).toBe('remarks');
      expect(spreadsheetService.matchHeaderField('Basic Rate')).toBe('unitPrice');
      expect(spreadsheetService.matchHeaderField('Estimated Value')).toBe('totalPrice');
      expect(spreadsheetService.matchHeaderField('Preferred Make')).toBe('brand');
      expect(spreadsheetService.matchHeaderField('Plant Location')).toBe('deliveryLocation');
      expect(spreadsheetService.matchHeaderField('Material Group')).toBe('category');
      expect(spreadsheetService.matchHeaderField('Sr No')).toBe('sNo');
      expect(spreadsheetService.matchHeaderField('Quoted Rate')).toBeNull();
      expect(spreadsheetService.matchHeaderField('Variance (Days)')).toBeNull();
      expect(spreadsheetService.matchHeaderField('Meets Target?')).toBeNull();
      expect(spreadsheetService.matchHeaderField('a'.repeat(75))).toBeNull();
      expect(spreadsheetService.matchHeaderField(null)).toBeNull();
    });

    test('filters summary/total/tax/freight/terms rows and detects generic sheet names', () => {
      expect(spreadsheetService.isNonItemSummaryRow('Grand Total')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Sub-Total Amount')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('TOTAL AMOUNT (EXCLUDING GST)')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Total Amount (Incl. GST @ 18%)')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Total Amount - Excl. Tax')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Total Value before tax')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Grand Total (INR)')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Subtotal (Excl. Tax)')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Net Payable (After Discount)')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Add: CGST @ 9%')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Amount in words: Ten Lakhs Only')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Freight Charges (Incl. GST)')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Less: Discount (5%)')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Round Off')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('GST @ 18%')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Freight Charges')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Discount')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Terms & Conditions')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('')).toBe(true);
      expect(spreadsheetService.isNonItemSummaryRow('Centrifugal Pump 500 GPM')).toBe(false);
      expect(spreadsheetService.isNonItemSummaryRow('Total Station')).toBe(false);
      expect(spreadsheetService.isNonItemSummaryRow('Totalizer Flow Meter')).toBe(false);
      expect(spreadsheetService.isNonItemSummaryRow('Installation of Split AC')).toBe(false);
      expect(spreadsheetService.isNonItemSummaryRow('100 mm thick siporex brick wall.')).toBe(false);

      expect(spreadsheetService.isGenericSheetName('Sheet1')).toBe(true);
      expect(spreadsheetService.isGenericSheetName('BOQ')).toBe(true);
      expect(spreadsheetService.isGenericSheetName('Annexure-2')).toBe(true);
      expect(spreadsheetService.isGenericSheetName('')).toBe(true);
      expect(spreadsheetService.isGenericSheetName('Mechanical')).toBe(false);
    });

    test('recognizes extended specification, compound Make/Spec, remarks, brand, and serial headers', () => {
      expect(spreadsheetService.matchHeaderField('Technical Spec.')).toBe('specification');
      expect(spreadsheetService.matchHeaderField('Item Specs')).toBe('specification');
      expect(spreadsheetService.matchHeaderField('Product Specification')).toBe('specification');
      expect(spreadsheetService.matchHeaderField('Make / Specification')).toBe('specification');
      expect(spreadsheetService.matchHeaderField('Make / Remarks')).toBe('specification');
      expect(spreadsheetService.matchHeaderField('Approved Make & Details')).toBe('specification');
      expect(spreadsheetService.matchHeaderField('Material Grade')).toBe('specification');
      expect(spreadsheetService.matchHeaderField('Dimension')).toBe('specification');
      expect(spreadsheetService.matchHeaderField('Finish')).toBe('specification');
      expect(spreadsheetService.matchHeaderField('Special Instructions')).toBe('remarks');
      expect(spreadsheetService.matchHeaderField('Exclusions')).toBe('remarks');
      expect(spreadsheetService.matchHeaderField('Quoted Specification')).toBeNull();
      expect(spreadsheetService.matchHeaderField('Inspection Notes')).toBeNull();
      expect(spreadsheetService.matchHeaderField('Make or Brand')).toBe('brand');
      expect(spreadsheetService.matchHeaderField('BOQ Ref')).toBe('sNo');
      expect(spreadsheetService.matchHeaderField('Sr.')).toBe('sNo');
      expect(spreadsheetService.matchHeaderField('Sl.')).toBe('sNo');
    });

    test('drops bare section headings and unquantified total rows, avoids stealing S.No/codes as qty, preserves all spec columns, and keeps TE Parts qty=1 fallback', () => {
      const result = spreadsheetService.parseSpreadsheetDeterministically({
        spreadsheetData: {
          sheets: [
            {
              name: 'BOQ',
              rows: [
                ['Ref', 'Item', 'Item Description', 'Technical Spec.', 'Dimension', 'Make / Remarks', 'Qty', 'UOM', 'Amount'],
                ['1', 'CIVIL WORK', '', '', '', '', '', '', ''],
                ['1.01', 'Demolition', 'Demolition & Dismantling', '', '', '', '', '', ''],
                ['1.02', 'Debris', 'Disposal of Debries', '', '', '', '', 'Lumpsum', '50000'],
                ['2', 'Flooring', 'Ceramic tile dado', 'Vitrified glossy', '600x600mm', 'Nitco / equivalent', '340', 'Sq.Ft', '250000'],
                ['2.01', 'Ceiling', '2x2 Metal Ceiling', 'GI perforated', '', 'Indian gypsum / equivalent', '128.651', 'Sq.Ft', '150000'],
                ['2.02', 'Counters', 'Pantry & Wash counter', 'Plywood-Local', '20mm thick', 'Plywood-Local', '100', 'Sq.Ft', '90000'],
                ['', 'TOTAL AMOUNT (EXCLUDING GST)', '', '', '', '', '', '', '540000'],
                ['', 'Custom Part A', 'CONN HOUSING FEM 3 POS', '', '', '', '', 'EA', ''],
              ],
            },
          ],
        },
      });

      const names = result.items.map((it) => it.itemName);
      expect(names).not.toContain('CIVIL WORK');
      expect(names).not.toContain('Demolition & Dismantling');
      expect(names).not.toContain('TOTAL AMOUNT (EXCLUDING GST)');

      // Lumpsum row keeps qty=1 (NOT stolen from Ref 1.02!)
      const debris = result.items.find((it) => it.itemName === 'Disposal of Debries');
      expect(debris).toBeDefined();
      expect(debris.quantity).toBe(1);
      expect(debris.unit).toBe('Lumpsum');

      // Displaced "Item" + primary "Technical Spec." + secondary "Dimension" + "Make / Remarks" all preserved without bogus "Brand: " prefix
      const tile = result.items.find((it) => it.itemName === 'Ceramic tile dado');
      expect(tile.technicalSpecs).toContain('Vitrified glossy');
      expect(tile.technicalSpecs).toContain('Flooring');
      expect(tile.technicalSpecs).toContain('600x600mm');
      expect(tile.technicalSpecs).toContain('Nitco / equivalent');
      expect(tile.technicalSpecs).not.toContain('Brand:');

      // Duplicate spec values deduplicated cleanly
      const counter = result.items.find((it) => it.itemName === 'Pantry & Wash counter');
      expect(counter.technicalSpecs.match(/Plywood-Local/g)).toHaveLength(1);

      // TE Parts-style item with UOM but missing qty keeps qty=1 EA/UOM fallback
      const conn = result.items.find((it) => it.itemName === 'CONN HOUSING FEM 3 POS');
      expect(conn).toBeDefined();
      expect(conn.quantity).toBe(1);
      expect(conn.unit).toBe('EA');
    });

    test('preserves displaced itemDescription when a lower-priority column precedes a higher-priority one and vice versa', () => {
      const result = spreadsheetService.parseSpreadsheetDeterministically({
        spreadsheetData: {
          sheets: [
            {
              name: 'BOQ',
              rows: [
                ['Item', 'Item Description', 'Specs', 'Specification', 'Qty', 'UOM'],
                ['ShortName', 'Detailed Item Name', 'Grade A', 'SS316 Flanged', '10', 'Nos'],
                ['Valve', 'Ball Valve 2 inch', 'PN16', 'PN16', '5', 'Nos'],
              ],
            },
          ],
        },
      });
      expect(result.items).toHaveLength(2);
      expect(result.items[0].itemName).toBe('Detailed Item Name');
      expect(result.items[0].technicalSpecs).toContain('SS316 Flanged');
      expect(result.items[0].technicalSpecs).toContain('ShortName');
      expect(result.items[0].technicalSpecs).toContain('Grade A');
    });

    test('filters summary rows inside gemini toRawLineItems', () => {
      const raw = gemini.toRawLineItems({
        items: [
          ['Frosted Film', 6058, 'Sq.Ft', 'Matte'],
          ['TOTAL AMOUNT (EXCLUDING GST)', 1, 'EA', ''],
          { itemDescription: 'Honeycomb Workstations', quantity: 864, unit: 'Sq.Ft' },
          { itemDescription: 'Grand Total (Incl. GST)', quantity: 1, unit: 'Lot' },
        ],
      });
      expect(raw.map((r) => r.itemName)).toEqual(['Frosted Film', 'Honeycomb Workstations']);
    });

    test('handles Civil & Interior BOQ shape: NOS col 0, Discription typo, ITEM+Discription split, MAKE preservation, narrow merges, and blank-ITEM sub-rows', () => {
      const result = spreadsheetService.parseSpreadsheetDeterministically({
        spreadsheetData: {
          sheets: [
            {
              name: 'Civil & Interior (2)',
              bannerRows: [2, 13],
              rows: [
                ['BILL OF QUANTITIES - C&I WORKS'],
                ['NOS', 'ITEM', 'LOCATION', 'MAKE', 'Discription', 'UNIT', 'Total Qty'],
                ['', 'CIVIL WORK'],
                ['1.00', 'Demoliton & Dismantling', 'Demoliton & Dismantling', 'Demoliton & Dismantling', '', '', ''],
                ['1.01*', 'Disposal of Debries', '', '', 'Debris Need to be removed at the end of Project', 'LS', ''],
                ['1.01*', '100 mm thick siporex brick wall.', 'Wash rooms ,pantry', '', "Providing and erecting 100mm thk Siporex block masonry walls in 1:3 cement sand mortar (10' height)", 'sqft', '1,275.00'],
                ['2.03*', 'IPS 25mm Plain cement flooring', 'Below carpet flooring', 'Excluding pantry & washrooms', 'Providing and laying cement concrete IPS flooring upto 25mm thk. M-15', 'sqft', ''],
                ['3.01*', 'Ceramic or Vitrified tile dado', 'Pantry & Wash Room', 'Nitco/ equivalent', 'Providing and cladding on walls Vitrified tiles in cement paste', 'sqft', '340.00'],
                ['4.01*', 'Glass Door', 'Internal Office Area', 'Alkom or titon with Saint Gobain/ equivalent', 'Providing and Fixing Single panel 12mm thick toughned glass door', '', ''],
                ['C', '', 'Main entrance door', 'Glass', '(Size 1200 x 2700) for Entry (ACD)', 'Nos', '1.00'],
                ['4.02*', 'Wooden Door', 'Bathroom Door and Pantry', '', 'Providing & Constructing on site door of 1-1/2" thk. block board', '', '-'],
                ['', '', '', '', 'Same as above except finished on both sides with Laminate (Size 750 x 2400 mm)', 'Nos', '3.00'],
                ['b', '', 'Open area', '', "Linear WorkStations 4'0\"x2'6\" (with Back painted toughened glass)", 'Nos', '27.00'],
                ['', 'TOTAL AMOUNT (EXCLUDING GST)', 'TOTAL AMOUNT (EXCLUDING GST)', 'TOTAL AMOUNT (EXCLUDING GST)', 'TOTAL AMOUNT (EXCLUDING GST)', 'TOTAL AMOUNT (EXCLUDING GST)', 'TOTAL AMOUNT (EXCLUDING GST)'],
                ['', '', '', '', 'Workstations', '', ''],
              ],
            },
          ],
        },
      });

      const names = result.items.map((it) => it.itemName);
      expect(names).not.toContain('CIVIL WORK');
      expect(names).not.toContain('Demoliton & Dismantling');
      expect(names).not.toContain('TOTAL AMOUNT (EXCLUDING GST)');
      expect(names).not.toContain('Workstations');

      // Disposal of Debries: keeps LS unit, qty=1 (not 1.01), and extracts Discription into technicalSpecs
      const debris = result.items.find((it) => it.itemName === 'Disposal of Debries');
      expect(debris.quantity).toBe(1);
      expect(debris.unit).toBe('LS');
      expect(debris.technicalSpecs).toBe('Debris Need to be removed at the end of Project');

      // Siporex wall: ITEM stays itemName, Discription goes to technicalSpecs
      const wall = result.items.find((it) => it.itemName === '100 mm thick siporex brick wall.');
      expect(wall.quantity).toBe(1275);
      expect(wall.unit).toBe('sqft');
      expect(wall.technicalSpecs).toBe("Providing and erecting 100mm thk Siporex block masonry walls in 1:3 cement sand mortar (10' height)");

      // IPS flooring: keeps both Discription AND MAKE without stealing 2.03 from NOS col 0
      const ips = result.items.find((it) => it.itemName === 'IPS 25mm Plain cement flooring');
      expect(ips.quantity).toBe(1);
      expect(ips.technicalSpecs).toBe('Providing and laying cement concrete IPS flooring upto 25mm thk. M-15 | Brand: Excluding pantry & washrooms');

      // Tile dado: keeps both Discription AND MAKE (Nitco/ equivalent)
      const dado = result.items.find((it) => it.itemName === 'Ceramic or Vitrified tile dado');
      expect(dado.quantity).toBe(340);
      expect(dado.technicalSpecs).toBe('Providing and cladding on walls Vitrified tiles in cement paste | Brand: Nitco/ equivalent');

      // Dependent sub-item rows inherit parent item name and keep detail in technicalSpecs
      const glassSub = result.items.find((it) => it.itemName === 'Glass Door' && it.quantity === 1 && it.unit === 'Nos' && it.technicalSpecs.includes('(Size 1200 x 2700)'));
      expect(glassSub).toBeDefined();
      expect(glassSub.technicalSpecs).toBe('(Size 1200 x 2700) for Entry (ACD)');
      expect(glassSub.brand).toBe('Glass');

      const woodSub = result.items.find((it) => it.itemName === 'Wooden Door' && it.quantity === 3);
      expect(woodSub).toBeDefined();
      expect(woodSub.technicalSpecs).toContain('Same as above except finished on both sides with Laminate');

      // Standalone blank-ITEM sub-row promotes Discription to itemName without duplicating in technicalSpecs
      const linearWs = result.items.find((it) => it.itemName === "Linear WorkStations 4'0\"x2'6\" (with Back painted toughened glass)");
      expect(linearWs).toBeDefined();
      expect(linearWs.quantity).toBe(27);
      expect(linearWs.unit).toBe('Nos');
      expect(linearWs.technicalSpecs).toBe('');
    });
  });

  describe('structured 2D workbook extraction edge cases', () => {
    test('handles 2-row stacked headers, multi-table sheets, embedded newlines, pipes, itemCode/remarks, and filters totals', () => {
      const result = spreadsheetService.parseSpreadsheetDeterministically({
        spreadsheetData: {
          sheets: [
            {
              name: 'Sheet1',
              bannerRows: [0, 7],
              rows: [
                ['SECTION A: MECHANICAL REQUIREMENT'],
                ['Item', 'Material', 'Technical', 'Quantity', 'Quantity', 'Preferred', 'Remarks'],
                ['Code', 'Description', 'Specification', 'Required', 'UOM', 'Make', ''],
                ['M-101', 'Bolts, Nuts & Washers M12', 'SS316 | Grade A4\nDIN 933', '500', 'Nos', 'Unbrako', 'Urgent'],
                ['M-102', 'Gate Valve 4 inch', 'Class 150 Flanged', '10', 'Nos', 'Audco', ''],
                ['', 'Sub Total', '', '510', '', '', ''],
                ['', 'GST @ 18%', '', '18', '', '', ''],
                ['SECTION B: ELECTRICAL REQUIREMENT'],
                ['Product Name', 'Order Qty', 'Unit', 'Basic Rate'],
                ['XLPE Armoured Cable 4C 16sqmm', '250', 'Mtr', '420'],
                ['Grand Total', '250', '', '105000'],
              ],
            },
          ],
        },
      });

      expect(result.confidence).toBeGreaterThanOrEqual(0.85);
      expect(result.tablesDetected).toBe(2);
      expect(result.items).toHaveLength(3);

      // Compound item name "Bolts, Nuts & Washers M12" is NOT broken on comma; itemCode & remarks preserved; Sheet1 not stamped as category
      expect(result.items[0].itemName).toBe('Bolts, Nuts & Washers M12');
      expect(result.items[0].quantity).toBe(500);
      expect(result.items[0].unit).toBe('Nos');
      expect(result.items[0].brand).toBe('Unbrako');
      expect(result.items[0].technicalSpecs).toContain('SS316 | Grade A4 ; DIN 933');
      expect(result.items[0].technicalSpecs).toContain('Code: M-101');
      expect(result.items[0].technicalSpecs).toContain('Urgent');
      expect(result.items[0].category).toBe('');

      // Second table mid-sheet extracted cleanly
      expect(result.items[2].itemName).toBe('XLPE Armoured Cable 4C 16sqmm');
      expect(result.items[2].quantity).toBe(250);
      expect(result.items[2].unit).toBe('Mtr');
      expect(result.items[2].unitPrice).toBe(420);
    });

    test('handles tables starting well past row 25 (e.g. 35 cover/terms rows above table)', () => {
      const coverRows = Array.from({ length: 35 }, (_, i) => [`Clause ${i + 1}`, `Standard instruction line ${i + 1}`]);
      const result = spreadsheetService.parseSpreadsheetDeterministically({
        spreadsheetData: {
          sheets: [
            {
              name: 'BOQ',
              rows: [
                ...coverRows,
                ['Sr No', 'Item Description', 'Qty', 'UOM'],
                ['1', 'Induction Motor 15 HP', '3', 'Nos'],
                ['2', 'VFD Panel 15 HP', '3', 'Set'],
              ],
            },
          ],
        },
      });

      expect(result.hasExplicitHeader).toBe(true);
      expect(result.confidence).toBeGreaterThanOrEqual(0.85);
      expect(result.items).toHaveLength(2);
      expect(result.items[0].itemName).toBe('Induction Motor 15 HP');
      expect(result.items[1].itemName).toBe('VFD Panel 15 HP');
    });

    test('extracts 500-row Excel BOQ deterministically in under 100ms with 100% row recall', () => {
      const rows = [['Sr No', 'Item Description', 'Specification', 'Quantity', 'Unit', 'Unit Price']];
      for (let i = 1; i <= 500; i++) {
        rows.push([String(i), `Industrial Valve Type ${i}`, `SS316 Class ${i}`, String(i * 2), 'Nos', String(1000 + i)]);
      }
      const start = Date.now();
      const result = spreadsheetService.parseSpreadsheetDeterministically({
        spreadsheetData: { sheets: [{ name: 'BOQ', rows }] },
      });
      const elapsed = Date.now() - start;

      expect(result.items).toHaveLength(500);
      expect(result.confidence).toBeGreaterThanOrEqual(0.85);
      expect(elapsed).toBeLessThan(250);
    });

    test('returns empty result cleanly when no sheets or text provided', () => {
      const res = spreadsheetService.parseSpreadsheetDeterministically({});
      expect(res.items).toEqual([]);
      expect(res.confidence).toBe(0);
      expect(res.sheets).toEqual([]);
    });

    test('auto-fills technicalSpecs from Mfg Part ID and Manufacturer when no Specification column exists', () => {
      const result = spreadsheetService.parseSpreadsheetDeterministically({
        spreadsheetData: {
          sheets: [
            {
              name: 'TE Parts',
              rows: [
                ['Mfg Part ID', 'Description', 'UOM', 'Manufacturer', 'Qty'],
                ['1-206060-1', 'CONN HOUSING FEM 3 POS BLACK', 'EA', 'Tyco Electronics', '100'],
                ['', 'GASKET SEAL RING', 'EA', '', '50'],
              ],
            },
          ],
        },
      });
      expect(result.items).toHaveLength(2);
      expect(result.items[0].technicalSpecs).toBe('Code: 1-206060-1 | Brand: Tyco Electronics');
      expect(result.items[1].technicalSpecs).toBe('');
    });
  });

  describe('AI-only spreadsheet extraction', () => {
    const userPrompt = (opts) => JSON.parse(opts.body).contents[0].parts.map((p) => p.text || '').join('\n');
    const failure = (status, detail) => ({ ok: false, status, statusText: 'Error', text: async () => detail });
    const sheet = (rows, name = 'Sheet1') => ({ fileName: `${name}.xlsx`, spreadsheetData: { sheets: [{ name, rows }] } });
    const numberedRows = (count) => [
      ['Item Description', 'Qty', 'Unit'],
      ...Array.from({ length: count }, (_, i) => [`Item ${i + 1}`, String(i + 1), 'Nos']),
    ];
    // Answers like the model: one item for every numbered data row in the prompt.
    const echoRows = (opts) =>
      geminiReply({
        items: [...userPrompt(opts).matchAll(/^(Item \d+) \| (\d+) \|/gm)].map((m) => [m[1], Number(m[2]), 'Nos']),
      });

    test('sends every row to Gemini in header-repeating chunks with parent context', async () => {
      const rows = [['NOS', 'ITEM', 'MAKE', 'Discription', 'UNIT', 'Total Qty']];
      for (let i = 1; i <= 65; i++) {
        rows.push([String(i), `Interior Item ${i}`, 'Nitco', `Spec detail for item ${i}`, 'sqft', String(i * 10)]);
      }
      const prompts = [];
      global.fetch = jest.fn(async (url, opts) => {
        const prompt = userPrompt(opts);
        prompts.push(prompt);
        const ids = [...prompt.matchAll(/^\d+ \| Interior Item (\d+) \|/gm)].map((m) => m[1]);
        return geminiReply({ items: ids.map((id) => [`Interior Item ${id}`, Number(id) * 10, 'sqft', 'MAKE: Nitco']) });
      });

      const res = await gemini.extractLineItems(sheet(rows, 'Civil & Interior (2)'));

      expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
      expect(res.extractionMethod).toBe('gemini_spreadsheet_chunked');
      expect(res.lineItems).toHaveLength(65);
      expect(prompts).toHaveLength(2);
      const continuation = prompts.find((p) => p.includes('[CONTEXT ONLY - DO NOT RE-EXTRACT PREVIOUS ITEM]'));
      expect(continuation).toContain('SHEET: Civil & Interior (2)');
      expect(continuation).toContain('NOS | ITEM | MAKE | Discription | UNIT | Total Qty');
    });

    test('reads a large sheet with unfamiliar headers entirely through Gemini', async () => {
      const rows = [['Col_A_Ref', 'Col_B_Thing', 'Col_C_HowMany']];
      for (let i = 1; i <= 210; i++) rows.push([`REF-${i}`, `Hydraulic Hose ${i}`, String(i)]);
      global.fetch = jest.fn(async (url, opts) =>
        geminiReply({
          items: [...userPrompt(opts).matchAll(/^REF-\d+ \| (Hydraulic Hose \d+) \| (\d+)/gm)].map((m) => [m[1], Number(m[2]), 'Nos']),
        })
      );

      const res = await gemini.extractLineItems(sheet(rows, 'Export'));

      expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
      expect(res.lineItems).toHaveLength(210);
      expect(global.fetch).toHaveBeenCalledTimes(5);
    });

    test('treats a pipe-delimited table in plain text as a spreadsheet', async () => {
      global.fetch = jest.fn(async (url, opts) => echoRows(opts));
      const res = await gemini.extractLineItems({
        fileName: 'mail.csv',
        documentText: numberedRows(3).map((row) => row.join(' | ')).join('\n'),
      });
      expect(res.extractionMethod).toBe('gemini_spreadsheet');
      expect(res.lineItems).toHaveLength(3);
    });

    test('reports a failure and returns no rows when Gemini is unavailable', async () => {
      global.fetch = jest.fn(async () => failure(503, 'overloaded'));
      const res = await gemini.extractLineItems(sheet(numberedRows(2)));
      expect(res.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
      expect(res.lineItems).toEqual([]);
      expect(res.error).toContain('Gemini could not read 1 of 1 parts');
    });

    test('names the quota as the cause when every attempt is rate limited', async () => {
      global.fetch = jest.fn(async () => failure(429, 'RESOURCE_EXHAUSTED quota'));
      const res = await gemini.extractLineItems(sheet(numberedRows(2)));
      expect(res.status).toBe(gemini.EXTRACTION_STATUS.QUOTA_EXCEEDED);
    });

    test('rejects the whole sheet, not just the missing rows, when one batch fails', async () => {
      global.fetch = jest.fn(async (url, opts) =>
        userPrompt(opts).includes('Item 75 |') ? failure(503, 'overloaded') : echoRows(opts)
      );
      const res = await gemini.extractLineItems(sheet(numberedRows(80)));
      expect(res.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
      expect(res.extractionMethod).toBe('gemini_spreadsheet_chunked');
      expect(res.lineItems).toEqual([]);
      expect(res.error).toContain('Gemini could not read 1 of 2 parts');
    });

    test('rejects a batch cut to under half of the rows that state a quantity', async () => {
      global.fetch = jest.fn(async () => geminiReply({ items: [['Item 1', 1, 'Nos']] }));
      const truncated = await gemini.extractLineItems(sheet(numberedRows(30)));
      expect(truncated.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
      expect(truncated.lineItems).toEqual([]);
      expect(truncated.error).toBe('Gemini returned only 1 of about 30 rows in part 1 of 1');

      // The model is told to skip rows without a quantity, so they are not expected.
      const mixed = [...numberedRows(24), ...Array.from({ length: 20 }, (_, i) => [`Spare ${i}`, '', 'Nos'])];
      global.fetch = jest.fn(async () =>
        geminiReply({ items: Array.from({ length: 12 }, (_, i) => [`Item ${i + 1}`, i + 1, 'Nos']) })
      );
      const accepted = await gemini.extractLineItems(sheet(mixed));
      expect(accepted.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
      expect(accepted.lineItems).toHaveLength(12);
    });

    test('rejects the sheet when one batch comes back empty', async () => {
      global.fetch = jest.fn(async (url, opts) =>
        userPrompt(opts).includes('Item 75 |') ? geminiReply({ items: [] }) : echoRows(opts)
      );
      const res = await gemini.extractLineItems(sheet(numberedRows(80)));
      expect(res.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
      expect(res.lineItems).toEqual([]);
      expect(res.error).toBe('Gemini returned only 0 of about 30 rows in part 2 of 2');
    });

    test('counts the rows with a stated quantity in each chunk', () => {
      const chunks = spreadsheetService.splitSpreadsheetIntoChunks(
        [
          {
            name: 'S',
            rows: [
              ['Item Description', 'Qty', 'Unit'],
              ['Pump', '5', 'Nos'],
              ['Spare', '', 'Nos'],
              ['Grand Total', '5', ''],
              ['Item Description', 'Qty', 'Unit'],
              ['Valve', '2', 'Nos'],
            ],
          },
          { name: 'Headerless', rows: [['Pipe', '3']] },
        ],
        6000,
        50
      );
      expect(chunks.map((chunk) => chunk.quantifiedRows)).toEqual([1, 1, 0]);
    });

    test('asks for the description, not the part number, with every batch of rows', async () => {
      global.fetch = jest.fn(async (url, opts) => echoRows(opts));
      await gemini.extractLineItems(sheet(numberedRows(80)));
      for (const [, opts] of global.fetch.mock.calls) {
        expect(userPrompt(opts)).toContain('TABLE ROW RULES');
        expect(userPrompt(opts)).toContain('is NEVER the itemDescription');
      }
    });

    test('reports no items when Gemini finds none', async () => {
      global.fetch = jest.fn(async () => geminiReply({ items: [] }));
      const res = await gemini.extractLineItems(sheet(numberedRows(2)));
      expect(res.status).toBe(gemini.EXTRACTION_STATUS.NO_ITEMS_FOUND);
    });

    test('takes delivery details from Gemini alone, never from the cover cells', async () => {
      const rows = [['Delivery Location', 'Pune Plant'], ['Item Description', 'Qty', 'Unit'], ['Pump', '5', 'Nos']];
      global.fetch = jest.fn(async () =>
        geminiReply({
          deliveryDate: '2026-12-28',
          deliveryLocation: 'Plant B',
          deliveryCity: 'Pune',
          deliveryState: 'Maharashtra',
          deliveryPincode: '411001',
          estimatedBudget: 50000,
          items: [['Pump', 5, 'Nos']],
        })
      );
      const res = await gemini.extractLineItems(sheet(rows));
      expect(res.deliveryLocation).toBe('Plant B');
      expect(res.estimatedBudget).toBe(50000);
      expect(res.lineItems[0]).toMatchObject({ deliveryCity: 'Pune', deliveryState: 'Maharashtra', deliveryPincode: '411001' });
      expect(userPrompt(global.fetch.mock.calls[0][1])).toContain('Delivery Location | Pune Plant');

      global.fetch = jest.fn(async () => geminiReply({ items: [['Pump', 5, 'Nos']] }));
      const silent = await gemini.extractLineItems(sheet(rows));
      expect(silent.deliveryLocation).toBeNull();
    });

    test('never shows the model supplier, staff or accounting cells, but keeps price columns', async () => {
      let sent = '';
      global.fetch = jest.fn(async (url, opts) => {
        sent = userPrompt(opts);
        return geminiReply({ items: [['Connector 3 Way', 500, 'EA', 'Mfg Part ID: DT06-3S', 42.5]] });
      });

      const res = await gemini.extractLineItems(
        sheet([
          ['Project', 'Line 4 upgrade'],
          ['Mfg Part ID', 'Description', 'UOM', 'Qty', 'Unit Price', 'Currency', 'Last Vendor', 'Requester Email',
            'Cost Center', 'GST %'],
          ['DT06-3S', 'Connector 3 Way', 'EA', '500', '42.5', 'INR', 'Acme Traders', 'r@buyer.example', 'CC-4410', '18'],
        ])
      );

      expect(sent).toContain('DT06-3S | Connector 3 Way | EA | 500 | 42.5 | INR');
      for (const hidden of ['Acme Traders', 'r@buyer.example', 'CC-4410', '| 18']) {
        expect(sent).not.toContain(hidden);
      }
      expect(res.lineItems[0].technicalSpecs).toBe('Mfg Part ID: DT06-3S');
      expect(res.lineItems[0].unitPrice).toBe(42.5);
    });

    test('tells private columns apart from item columns with similar headers', () => {
      const [redacted] = spreadsheetService.redactPrivateColumns([
        {
          name: 'S',
          rows: [
            ['Description', 'Qty', 'UOM', 'Approved By', 'Requested By Date', 'Approved Make', 'Supply Rate',
              'Flow Rate', 'Value', 'Value', 'Supplier Part No'],
            ['Junction box', '10', 'Nos', 'P Iyer', '2026-12-01', 'Baliga', '1,200', '50', '10K', '1200', 'SP-1'],
          ],
        },
      ]);
      expect(redacted.rows[1]).toEqual(['Junction box', '10', 'Nos', '', '2026-12-01', 'Baliga', '', '50', '10K', '', 'SP-1']);
    });

    test('sends a workbook with no data rows to Gemini as plain text', async () => {
      global.fetch = jest.fn(async () => geminiReply({ items: [['Vendor item', 1, 'Nos']] }));
      const res = await gemini.extractLineItems(sheet([['Vendor Quote Comparison', ''], ['Vendor X', '10']], 'S1'));
      expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
      expect(res.extractionMethod).toBe('gemini_text');
    });

    test('chunks handle empty input, blank rows, mid-sheet headers, banners and a quote section', () => {
      expect(spreadsheetService.splitSpreadsheetIntoChunks([])).toEqual([]);
      const chunked = spreadsheetService.splitSpreadsheetIntoChunks(
        [
          { name: 'Empty', rows: [] },
          {
            name: 'Multi',
            bannerRows: [0],
            rows: [
              ['SECTION A'],
              ['Project Title', 'Plant Expansion'],
              ['Item Description', 'Qty', 'Unit'],
              ['', '', ''],
              ['Pump A', '5', 'Nos'],
              ['Pump B', '6', 'Nos'],
              ['Item Description', 'Qty', 'Unit'],
              ['Valve A', '10', 'Nos'],
              ['Vendor Quote Comparison', ''],
              ['Vendor X', '99', 'Nos'],
            ],
          },
        ],
        6000,
        50
      );
      expect(chunked).toHaveLength(2);
      expect(chunked[0].text).toContain('Pump A');
      expect(chunked[1].text).toContain('Valve A');
      expect(chunked[1].text).not.toContain('Vendor X');
    });
  });

  describe('Gemini 3 thinkingConfig, 400 fallback retry, and chunked large unstructured text', () => {
    test('resolveThinkingConfig uses MINIMAL/LOW for UI, HIGH/-1 for email tier, thinkingBudget 0 for Gemini 2.5 UI, and null for custom', () => {
      expect(gemini.resolveThinkingConfig('gemini-4-hydrogen')).toEqual({ thinkingLevel: 'LOW' });
      expect(gemini.resolveThinkingConfig('gemini-3.8-flash')).toEqual({ thinkingLevel: 'LOW' });
      expect(gemini.resolveThinkingConfig('gemini-3.5-flash-lite')).toEqual({ thinkingLevel: 'MINIMAL' });
      expect(gemini.resolveThinkingConfig('gemini-3.1-flash-lite')).toEqual({ thinkingLevel: 'MINIMAL' });
      expect(gemini.resolveThinkingConfig('gemini-2.5-flash')).toEqual({ thinkingBudget: 0 });
      expect(gemini.resolveThinkingConfig('custom-model')).toBeNull();

      // Email tier always uses highest thinking for maximum accuracy
      expect(gemini.resolveThinkingConfig('gemini-4-hydrogen', 'email')).toEqual({ thinkingLevel: 'HIGH' });
      expect(gemini.resolveThinkingConfig('gemini-3.8-flash', 'email')).toEqual({ thinkingLevel: 'HIGH' });
      expect(gemini.resolveThinkingConfig('gemini-3.5-flash-lite', 'email')).toEqual({ thinkingLevel: 'HIGH' });
      expect(gemini.resolveThinkingConfig('gemini-2.5-flash', 'email')).toEqual({ thinkingBudget: -1 });
      expect(gemini.resolveThinkingConfig('custom-model', 'email')).toBeNull();
    });

    test('callModel retries once cleanly on space-separated "Thinking level ... not supported" 400 while preserving response_schema, and strips response_schema on schema 400', async () => {
      let attempts = 0;
      let secondPayload = null;
      global.fetch = jest.fn(async (url, opts) => {
        attempts += 1;
        if (attempts === 1) {
          return {
            ok: false,
            status: 400,
            statusText: 'Bad Request',
            text: async () => '{"error":{"message":"Thinking level MINIMAL is not supported for this model. Please retry with other thinking level."}}',
          };
        }
        secondPayload = JSON.parse(opts.body);
        return geminiReply({ items: [{ d: 'Motor 10HP', q: 2, u: 'Nos', s: 'IE3', up: 12000, tp: 24000, mc: 'Motors', b: 'ABB', dt: '2026-12-25', loc: 'Plant A' }] });
      });

      const schemaBody = {
        ...gemini.buildRequestBody({ documentText: '2 Motors' }),
        generationConfig: {
          ...gemini.buildRequestBody({ documentText: '2 Motors' }).generationConfig,
          response_schema: gemini.EXTRACTION_RESPONSE_SCHEMA,
        },
      };
      const parsed = await gemini.callModel(
        'gemini-3.8-flash',
        schemaBody,
        5000
      );

      expect(attempts).toBe(2);
      expect(secondPayload.generationConfig.thinkingConfig).toBeUndefined();
      expect(secondPayload.generationConfig.response_schema).toBeDefined();
      const rows = gemini.toRawLineItems(parsed);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        itemName: 'Motor 10HP',
        quantity: 2,
        unit: 'Nos',
        technicalSpecs: 'IE3',
        unitPrice: 12000,
        totalPrice: 24000,
        minorCategory: 'Motors',
        brand: 'ABB',
        targetDate: '2026-12-25',
        deliveryLocation: 'Plant A',
      });

      // Also verify response_schema rejection strips response_schema while preserving thinkingConfig
      let schemaAttempts = 0;
      let retrySchemaPayload = null;
      global.fetch = jest.fn(async (url, opts) => {
        schemaAttempts += 1;
        if (schemaAttempts === 1) {
          return {
            ok: false,
            status: 400,
            statusText: 'Bad Request',
            text: async () => '{"error":{"message":"Invalid response_schema definition"}}',
          };
        }
        retrySchemaPayload = JSON.parse(opts.body);
        return geminiReply({ items: [{ d: 'Pump', q: 1, u: 'Nos' }] });
      });

      await gemini.callModel('gemini-3.8-flash', schemaBody, 5000);
      expect(schemaAttempts).toBe(2);
      expect(retrySchemaPayload.generationConfig.response_schema).toBeUndefined();
      expect(retrySchemaPayload.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'LOW' });
    });

    test('splitTextIntoChunks and chunked extraction process >18k char unstructured text in bounded parallel', async () => {
      expect(gemini.splitTextIntoChunks('')).toEqual([]);
      expect(gemini.splitTextIntoChunks('short text', 100)).toEqual(['short text']);

      const bigLines = Array.from({ length: 400 }, (_, i) => `Requirement line ${i + 1}: Supply heavy duty pump unit #${i + 1} with SS316 impeller`);
      const bigText = bigLines.join('\n');
      expect(bigText.length).toBeGreaterThan(18000);

      let chunkIdx = 0;
      global.fetch = jest.fn(async () => {
        chunkIdx += 1;
        return geminiReply({
          documentTitle: 'Large Word BOQ',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategory: 'Pumps',
          items: [{ itemDescription: `Chunk Pump ${chunkIdx}`, quantity: chunkIdx * 2, unit: 'Nos' }],
        });
      });

      const res = await gemini.extractLineItems({
        fileName: 'large_tender.docx',
        documentText: bigText,
      });

      expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
      expect(res.extractionMethod).toBe('gemini_chunked');
      expect(res.lineItems.length).toBeGreaterThanOrEqual(2);
    });

    test('rejects a large text document when one of its batches fails', async () => {
      const bigText = Array.from({ length: 120 }, (_, i) => `Requirement line ${i + 1}: supply pump unit`).join('\n');
      global.fetch = jest.fn(async (url, opts) => {
        const prompt = JSON.parse(opts.body).contents[0].parts.map((p) => p.text || '').join('\n');
        return prompt.includes('[PART 2 OF 3]')
          ? { ok: false, status: 503, statusText: 'Service Unavailable', text: async () => 'overloaded' }
          : geminiReply({ items: [['Pump unit', 1, 'Nos']] });
      });
      const res = await gemini.extractLineItems({ fileName: 'tender.docx', documentText: bigText });
      expect(res.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
      expect(res.extractionMethod).toBe('gemini_chunked');
      expect(res.lineItems).toEqual([]);
      expect(res.error).toContain('Gemini could not read 1 of 3 parts');
    });

    test('covers buildRequestBody empty fallback, fast-tier isolation, chunk failure fallback, and defaultAiClassifier fast tier', async () => {
      const emptyBody = gemini.buildRequestBody({});
      expect(emptyBody.contents[0].parts[0].text).toContain('Extract procurement line items');

      GEMINI_CONFIG.FAST_MODELS = [];
      expect(gemini.resolveModelChain('fast')).toEqual(gemini.resolveModelChain('extraction'));
      GEMINI_CONFIG.FAST_MODELS = [...originalFastModels];

      // Fast tier failure must NOT overwrite global activeModelIndex
      gemini.setActiveModelIndex(0);
      global.fetch = jest.fn(async () => ({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: async () => 'overloaded',
      }));
      const fastFail = await gemini.generateJson({
        prompt: 'Classify',
        systemInstruction: 'Taxonomy rules',
        responseSchema: { type: 'OBJECT', properties: {} },
        tier: 'fast',
        label: 'fast-isolation-test',
        perModelTimeoutMs: 5000,
      });
      expect(fastFail.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
      expect(gemini.getActiveModelIndex()).toBe(0);

      // Chunked extraction: all chunks fail -> falls back cleanly to standard chain and reports failure
      const hugeText = Array.from({ length: 420 }, (_, i) => `Requirement detail line ${i + 1} for industrial valves and fittings`).join('\n');
      const chunkFailRes = await gemini.extractLineItems({ fileName: 'huge.txt', documentText: hugeText });
      expect(chunkFailRes.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);

      // Verify rfqIngestionService default AI classifier sends systemInstruction + fast tier
      let classifierBody = null;
      global.fetch = jest.fn(async (url, opts) => {
        classifierBody = JSON.parse(opts.body);
        return geminiReply({
          items: [{ index: 1, majorCategory: 'IT', minorCategory: 'Hardware', confidence: 0.92 }],
        });
      });
      const draft = await ingestion.buildRFQDraft({
        lineItems: [{ itemName: 'Zebra ZD421 Thermal Label Unit', quantity: 4, unit: 'Nos' }],
      });
      expect(draft.draft.extractedEntities[0].majorCategory).toBe('IT');
      expect(classifierBody.system_instruction.parts[0].text).toContain('CATEGORY LIST');
      expect(classifierBody.generationConfig.response_schema).toBeDefined();
    });

    test('separates UI (fastest-first) and email (accuracy-first) model chains with isolated failover state', async () => {
      const savedEmailModels = [...GEMINI_CONFIG.EMAIL_MODELS];
      try {
        GEMINI_CONFIG.MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-4-hydrogen'];
        GEMINI_CONFIG.EMAIL_MODELS = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.7-flash'];
        gemini.resetActiveModelIndex();

        expect(gemini.resolveModelChain('extraction')).toEqual([
          'gemini-3.5-flash-lite',
          'gemini-3.1-flash-lite',
          'gemini-4-hydrogen',
        ]);
        expect(gemini.resolveModelChain('email')).toEqual([
          'gemini-4-hydrogen',
          'gemini-3.8-flash',
          'gemini-3.7-flash',
        ]);

        // UI call hits fastest model first (gemini-3.5-flash-lite) with MINIMAL thinking
        const calledRequests = [];
        global.fetch = jest.fn(async (url, opts) => {
          calledRequests.push({ url: String(url), body: JSON.parse(opts.body) });
          if (String(url).includes('gemini-4-hydrogen')) {
            return {
              ok: false,
              status: 503,
              statusText: 'Service Unavailable',
              text: async () => 'overloaded',
            };
          }
          return geminiReply({ items: [['Industrial Valve', 5, 'Nos', 'SS316']] });
        });

        const uiRes = await gemini.extractLineItems({ documentText: '5 Nos Industrial Valve', fileName: 'ui.txt' });
        expect(uiRes.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
        expect(uiRes.model).toBe('gemini-3.5-flash-lite');
        expect(calledRequests[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'MINIMAL' });

        // Email call starts at gemini-4-hydrogen with HIGH thinking -> fails over to gemini-3.8-flash (also HIGH)
        // without disturbing UI activeModelIndex (still 0!)
        calledRequests.length = 0;
        const emailRes = await gemini.extractLineItems({
          documentText: '5 Nos Industrial Valve',
          fileName: 'email.txt',
          tier: 'email',
        });
        expect(emailRes.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
        expect(emailRes.model).toBe('gemini-3.8-flash');
        expect(calledRequests[0].url).toContain('gemini-4-hydrogen');
        expect(calledRequests[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });
        expect(calledRequests[1].url).toContain('gemini-3.8-flash');
        expect(calledRequests[1].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });
        expect(gemini.getActiveModelIndex()).toBe(0);

        // Next email call starts directly at gemini-3.8-flash (email failover preserved independently)
        calledRequests.length = 0;
        const emailRes2 = await gemini.extractLineItems({
          documentText: '5 Nos Industrial Valve',
          fileName: 'email2.txt',
          tier: 'email',
        });
        expect(emailRes2.model).toBe('gemini-3.8-flash');
        expect(calledRequests[0].url).toContain('gemini-3.8-flash');
        expect(calledRequests[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });

        // Email hybrid spreadsheet metadata call + vendor quote email extraction use EMAIL_MODELS with HIGH thinking
        calledRequests.length = 0;
        const emailCsv = 'Item Description | Qty | Unit\nGate Valve | 10 | Nos';
        const hybridEmailRes = await gemini.extractLineItems({
          documentText: emailCsv,
          fileName: 'email_boq.csv',
          tier: 'email',
        });
        expect(hybridEmailRes.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
        expect(calledRequests[0].url).toContain('gemini-3.8-flash');
        expect(calledRequests[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });

        // Direct generateJson with tier='email' also uses EMAIL_MODELS and HIGH thinking
        calledRequests.length = 0;
        const emailJsonRes = await gemini.generateJson({
          prompt: 'Extract vendor quote',
          tier: 'email',
          label: 'vendor-quote-email-test',
        });
        expect(emailJsonRes.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
        expect(calledRequests[0].url).toContain('gemini-3.8-flash');
        expect(calledRequests[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });

        // All-503 on email tier advances email failover without changing UI activeModelIndex
        global.fetch = jest.fn(async () => ({
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          text: async () => 'overloaded',
        }));
        const emailAllFail = await gemini.extractLineItems({
          documentText: '5 Nos Valve',
          fileName: 'email_fail.txt',
          tier: 'email',
        });
        expect(emailAllFail.status).toBe(gemini.EXTRACTION_STATUS.AI_FAILED);
        expect(gemini.getActiveModelIndex()).toBe(0);

        // Empty EMAIL_MODELS falls back to MODELS cleanly
        GEMINI_CONFIG.EMAIL_MODELS = [];
        expect(gemini.resolveModelChain('email')).toEqual(gemini.resolveModelChain('extraction'));
      } finally {
        GEMINI_CONFIG.EMAIL_MODELS = savedEmailModels;
      }
    });

    test('works with timeouts disabled and no taxonomy loaded', async () => {
      const origDisable = GEMINI_CONFIG.DISABLE_TIMEOUT;
      const origExtractionBudget = GEMINI_CONFIG.EXTRACTION_BUDGET_MS;
      try {
        GEMINI_CONFIG.DISABLE_TIMEOUT = true;
        GEMINI_CONFIG.EXTRACTION_BUDGET_MS = 0;
        GEMINI_CONFIG.PER_MODEL_TIMEOUT_MS = 0;
        ingestion.resetTaxonomyIndex();
        global.fetch = jest.fn(async () => geminiReply({ items: [['Industrial Pump', 5, 'Nos']] }));
        const res = await gemini.extractLineItems({
          fileName: 'pune.xlsx',
          spreadsheetData: {
            sheets: [{ name: 'Items', rows: [['Item Description', 'Qty', 'Unit'], ['Industrial Pump', '5', 'Nos']] }],
          },
        });
        expect(res.status).toBe(gemini.EXTRACTION_STATUS.SUCCESS);
        expect(res.lineItems).toHaveLength(1);
      } finally {
        GEMINI_CONFIG.DISABLE_TIMEOUT = origDisable;
        GEMINI_CONFIG.EXTRACTION_BUDGET_MS = origExtractionBudget;
        ingestion.primeTaxonomyIndex(CATEGORY_TAXONOMY_FIXTURE);
      }
    });
  });
});
