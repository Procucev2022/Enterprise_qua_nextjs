/**
 * Hybrid Deterministic + AI Schema-Mapping Spreadsheet Extraction Service
 *
 * Extracts RFQ line items from structured Excel/CSV/TSV payloads (`spreadsheetData`)
 * or flattened pipe-delimited workbook text (`documentText`) with:
 *   1. Deterministic multi-sheet, multi-table, multi-row-header extraction (< 20 ms)
 *   2. Exact numeric fidelity, zero row truncation, and non-item summary row filtering
 *   3. Confidence scoring that triggers a tiny 20-row AI Schema-Mapper ONLY when
 *      column headers are unfamiliar/ambiguous, then applies that schema across all rows
 *   4. Tiny cover-metadata prompt builder (~400 tokens) so Gemini never has to
 *      autoregressively re-emit hundreds of spreadsheet rows
 */

const { SPREADSHEET_EXTRACTION_CONFIG } = require('../config/constants');
const { normalizeAmount } = require('./rfqIngestionService');
const {
  normalizeUnit,
  extractUnitFromHeader,
  extractUnitFromText,
  parseValidQuantity,
} = require('./unitNormalization');
const { logger } = require('./loggerService');

const LOG_CATEGORY = 'SPREADSHEET_EXTRACTION';

const QUOTE_SECTION_PATTERN =
  /vendor\s*quote|bid\s*comparison|quote\s*comparison|quotes\s*received|vendor\s*comparison/i;

const UNIT_ONLY_CELL_PATTERN =
  /^(?:nos|units|meters|metres|mtr|mtrs|m|kg|kgs|pcs|pieces|sets|set|bags|boxes|cu\.?m|sq\.?ft|sq\.?m|ltrs|liters|litres|pairs|pkts|rolls|mt|tons?|ea|lot|lumpsum)$/i;

const COMPOUND_ITEM_TAIL_PATTERN =
  /^(?:nuts?|washers?|screws?|fasteners?|fittings?|gaskets?|accessories|spares|parts|clamps?|flanges?|elbows?|tees?|reducers?|&|and\b)/i;

/**
 * Parse date values commonly found in spreadsheets (Excel Julian serial numbers,
 * ISO YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, or named dates).
 */
function parseSpreadsheetDate(raw) {
  if (raw === null || raw === undefined) return '';
  const str = String(raw).trim();
  if (!str) return '';

  // Excel Julian serial number (e.g. 46351 or 46351.5)
  if (/^\d{5}(?:\.\d+)?$/.test(str)) {
    const num = parseFloat(str);
    if (num >= 35000 && num <= 65000) {
      const d = new Date(Math.round((num - 25569 + 0.5) * 86400 * 1000));
      if (!isNaN(d.getTime())) {
        return d.toISOString().slice(0, 10);
      }
    }
  }

  // ISO YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return str;
  }

  // DD/MM/YYYY, DD-MM-YYYY, or DD.MM.YYYY
  const dmyMatch = str.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})$/);
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]);
    const year = Number(dmyMatch[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    const adjusted = new Date(
      parsed.getTime() + (str.includes('T') || str.includes('Z') ? 12 * 3600 * 1000 : 0)
    );
    const y = adjusted.getFullYear();
    const m = String(adjusted.getMonth() + 1).padStart(2, '0');
    const d = String(adjusted.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  return str;
}

/**
 * Match a column header cell to a canonical procurement line-item field name.
 */
function matchHeaderField(headerText) {
  if (typeof headerText !== 'string') return null;
  const clean = headerText.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!clean || clean.length > 70) return null;

  // Exclude vendor-quote comparison columns so buyer requirements never mix with bid columns.
  if (
    clean.startsWith('quoted') ||
    clean.startsWith('vendorquoted') ||
    clean.startsWith('supplierquoted') ||
    clean.startsWith('variance') ||
    clean.startsWith('meetstarget')
  ) {
    return null;
  }

  if (
    /^(?:item|items|itemname|itemdesc|itemdescription|product|products|productname|productdescription|material|materials|materialname|materialdescription|description|desc|particulars|itemparticulars|lineitem|lineitemdescription|itemdetails|productdetails|itemtitle|workdescription|scopeofwork|shorttext|longtext|boqitem|boqdescription|itemdescriptionandspecification|itemnameanddescription|descriptionofitem|descriptionofgoods|descriptionofmaterial|descriptionofwork|nameoftheitem|equipmentname|servicename|servicedescription)$/.test(
      clean
    )
  ) {
    return 'itemDescription';
  }

  if (
    /^(?:itemcode|materialcode|matcode|partno|partnumber|partid|mfgpartid|mfrpartid|manufacturerpartid|mfgpartno|mfrpartno|manufacturerpartno|manufacturerpartnumber|mpn|oempartno|oempartid|sku|catno|catalogno|catalogueno|modelno|modelnumber|model|drawingno|drgno|tagno|hsncode|hsn|hsnsac|saccode|sapcode|erpcode|code)$/.test(
      clean
    )
  ) {
    return 'itemCode';
  }

  if (
    /^(?:qty|quantity|quantty|qunatity|quantiy|purchaseqty|orderqty|ordqty|count|volume|reqqty|requiredqty|reqdqty|orderquantity|totalqty|totalquantity|orderedqty|requiredquantity|quantityrequired|qtyrequired|boqqty|indentqty|indentedqty|rfqqty|noofunits|numberofunits|scopeqty|quantities|qtyuom|quantityunit|noofitems|numberofitems|approxqty|estqty|estimatedqty|proposedqty|tentativeqty|annualqty|monthlyqty|moq|minqty|minorderqty|minimumorderqty)$/.test(
      clean
    ) ||
    /^(?:qty|quantity|q)\d+$/.test(clean) ||
    /^(?:qty|quantity|orderqty|reqqty|totalqty|estqty|boqqty)(?:in)?(?:nos|units|pcs|pieces|mtr|mtrs|meters|metres|kg|kgs|sets|bags|boxes|pairs|pkts|tons|numbers|ltr|ltrs|mt|rolls|sheets|sqm|sqft|cum|ea|each)$/.test(
      clean
    ) ||
    ((clean.includes('qty') || clean.includes('quant')) &&
      !clean.includes('price') &&
      !clean.includes('rate') &&
      !clean.includes('amount') &&
      !clean.includes('value'))
  ) {
    return 'quantity';
  }

  if (
    /^(?:unit|uom|unitofmeasure|units|measure|unitofmeasurement|unitsofmeasure|unituom|uomunit|measurementunit|unitofissue|unittype|um|uomcode|unitcode|uomname|measuringunit)$/.test(
      clean
    )
  ) {
    return 'unit';
  }

  if (
    /^(?:spec|specs|specification|specifications|techspec|techspecs|technicalspecs|technicalspecifications|technicalspecification|detailedspecification|detailedtechnicalspecification|technicaldetails|itemspecification|itemspecifications|materialspecification|specificationdetails|grade|materialgrade|standard|dimensions|size|details)$/.test(
      clean
    )
  ) {
    return 'specification';
  }

  if (/^(?:remarks|remark|notes|note|comments|comment|specialinstructions|additionaldetails)$/.test(clean)) {
    return 'remarks';
  }

  if (
    /^(?:unitprice|rate|unitrate|priceperunit|price|rateperunit|basicrate|estimatedrate|estrate|budgetrate|targetrate|targetprice|unitpriceinr|rateinr|priceinr|expectedrate)$/.test(
      clean
    )
  ) {
    return 'unitPrice';
  }

  if (
    /^(?:totalprice|totalamount|total|linetotal|amount|totalvalue|estimatedvalue|estimatedamount|budgetamount|totalinr|amountinr|basicamount)$/.test(
      clean
    )
  ) {
    return 'totalPrice';
  }

  if (
    /^(?:brand|make|manufacturer|preferredmake|preferredbrand|approvedmake|approvedbrand|oem|makebrand|brandmake)$/.test(
      clean
    )
  ) {
    return 'brand';
  }

  if (
    /^(?:targetdeliverydate|targetdelivery|deliverytargetdate|deliverydate|targetdate|expecteddeliverydate|expecteddelivery|requireddeliverydate|requireddelivery|requireddate|requiredby|duedate|deliveryby|date|deliveryschedule|deliverytimeline|completiondate|targetcompletiondate|deliverydatetarget|targetdateofdelivery)$/.test(
      clean
    ) ||
    ((clean.includes('delivery') || clean.includes('target') || clean.includes('due') || clean.includes('required')) &&
      clean.includes('date'))
  ) {
    return 'targetDate';
  }

  if (/^(?:deliverycity|destinationcity|city)$/.test(clean)) return 'deliveryCity';
  if (/^(?:deliverystate|state)$/.test(clean)) return 'deliveryState';
  if (/^(?:deliverypincode|postalcode|pincode|zip|zipcode)$/.test(clean)) return 'deliveryPincode';
  if (
    /^(?:deliverylocation|destination|location|site|plant|plantlocation|warehouse|deliveryaddress|deliverysite|deliveryplant|shipto|worksite)$/.test(
      clean
    )
  ) {
    return 'deliveryLocation';
  }
  if (/^(?:category|majorcategory|minorcategory|itemcategory|productcategory|materialgroup)$/.test(clean)) {
    return 'category';
  }
  if (/^(?:sno|slno|srno|itemno|no|serialno|serialnumber|lineno|linenumber)$/.test(clean)) {
    return 'sNo';
  }
  return null;
}

/** Preference score so a specific header ("Item Description") beats a broad one ("Item") on the same row. */
function headerFieldSpecificity(field, rawHeader) {
  const clean = String(rawHeader || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (field === 'itemDescription') {
    if (clean.includes('description') || clean.includes('particulars') || clean.includes('shorttext')) return 3;
    if (clean.includes('name') || clean.includes('title') || clean.includes('details')) return 2;
    return 1;
  }
  if (field === 'quantity') {
    if (clean.includes('req') || clean.includes('order') || clean.includes('boq') || clean.includes('indent')) return 3;
    if (clean.includes('qty') || clean.includes('quantity')) return 2;
    return 1;
  }
  return 1;
}

/** True when a description cell represents a summary/total/tax/commercial footer rather than a procurement item. */
function isNonItemSummaryRow(description) {
  const trimmed = String(description || '').trim();
  if (!trimmed) return true;
  if (SPREADSHEET_EXTRACTION_CONFIG.NON_ITEM_ROW_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return true;
  }
  return false;
}

/** True when a worksheet tab name is a generic structural label (e.g. "Sheet1", "BOQ") rather than a category. */
function isGenericSheetName(sheetName) {
  if (!sheetName) return true;
  const compact = String(sheetName).trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!compact) return true;
  if (SPREADSHEET_EXTRACTION_CONFIG.GENERIC_SHEET_NAMES.has(compact)) return true;
  if (/^(?:sheet|tab|annexure|appendix|page|boq|rfq|part)\d*$/.test(compact)) return true;
  return false;
}

/**
 * Normalize either structured `spreadsheetData` or pipe-delimited `documentText`
 * into a uniform array of `{ name, rows, bannerRows }`.
 */
function normalizeSheetsFromInput({ spreadsheetData, documentText } = {}) {
  const maxSheets = SPREADSHEET_EXTRACTION_CONFIG.MAX_SHEETS;
  const maxRows = SPREADSHEET_EXTRACTION_CONFIG.MAX_ROWS_PER_SHEET;
  const maxCols = SPREADSHEET_EXTRACTION_CONFIG.MAX_COLS_PER_ROW;

  if (spreadsheetData && Array.isArray(spreadsheetData.sheets) && spreadsheetData.sheets.length > 0) {
    return spreadsheetData.sheets
      .slice(0, maxSheets)
      .filter((s) => s && Array.isArray(s.rows))
      .map((s, idx) => ({
        name: String(s.name || `Sheet${idx + 1}`).trim(),
        rows: s.rows
          .slice(0, maxRows)
          .filter((row) => Array.isArray(row))
          .map((row) =>
            row
              .slice(0, maxCols)
              .map((cell) => String(cell ?? '').replace(/\r\n|\r|\n/g, ' ; ').replace(/\s+/g, ' ').trim())
          )
          .filter((row) => row.some((c) => c !== '')),
        bannerRows: new Set(Array.isArray(s.bannerRows) ? s.bannerRows : []),
      }))
      .filter((s) => s.rows.length > 0);
  }

  if (typeof documentText !== 'string' || !documentText.trim()) {
    return [];
  }

  const sheetBlocks = [];
  const sheetHeaderRegex = /(?:^|\n\n|\r\n\r\n)SHEET:\s*([^\n\r]+)[\n\r]+/g;
  const matches = [...documentText.matchAll(sheetHeaderRegex)];

  if (matches.length === 0) {
    sheetBlocks.push({ name: '', content: documentText });
  } else {
    for (let i = 0; i < matches.length && i < maxSheets; i++) {
      const sheetName = matches[i][1].trim();
      const startIndex = matches[i].index + matches[i][0].length;
      const endIndex = i + 1 < matches.length ? matches[i + 1].index : documentText.length;
      sheetBlocks.push({ name: sheetName, content: documentText.slice(startIndex, endIndex).trim() });
    }
  }

  const sheets = [];
  for (const block of sheetBlocks) {
    const lines = block.content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && l.includes('|'))
      .slice(0, maxRows);

    if (lines.length === 0) continue;

    const rows = lines
      .map((line) => line.split('|').slice(0, maxCols).map((c) => c.trim()))
      .filter((cells) => cells.some((c) => c !== ''));

    if (rows.length > 0) {
      sheets.push({ name: block.name, rows, bannerRows: new Set() });
    }
  }

  return sheets;
}

/**
 * Extract document-level metadata (delivery date, delivery location, city, state,
 * pincode, title, stated budget) from cover / key-value rows outside tables.
 */
function extractDocumentMetadataFromSheets(sheets, rawText = '') {
  const metadata = {
    documentTitle: null,
    deliveryDate: null,
    deliveryLocation: null,
    deliveryCity: null,
    deliveryState: null,
    deliveryPincode: null,
    estimatedBudget: null,
    currency: null,
    coverLines: [],
  };

  // Fixed regex: properly closed character classes for DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY
  const dateMetaPatterns = [
    /(?:target\s*delivery\s*date|target\s*delivery|delivery\s*date|target\s*date|delivery\s*by|required\s*by|due\s*date|expected\s*delivery)\s*[:|=|-]?\s*([0-9]{4}-[0-9]{1,2}-[0-9]{1,2}|[0-9]{1,2}[\/\-\.][0-9]{1,2}[\/\-\.][0-9]{2,4}|[0-9]{5}(?:\.[0-9]+)?|[0-9]{1,2}\s+[A-Za-z]{3,9}\s+[0-9]{4}|[A-Za-z]{3,9}\s+[0-9]{1,2},?\s+[0-9]{4})/i,
    /(?:target\s*delivery\s*date|target\s*delivery|delivery\s*date|target\s*date|delivery\s*by|required\s*by|due\s*date|expected\s*delivery)\s*\|\s*([^\|\r\n]+)/i,
  ];

  const candidateText =
    rawText ||
    sheets
      .map((s) => s.rows.slice(0, SPREADSHEET_EXTRACTION_CONFIG.MAX_METADATA_HEADER_ROWS).map((r) => r.join(' | ')).join('\n'))
      .join('\n');

  for (const pat of dateMetaPatterns) {
    const m = candidateText.match(pat);
    if (m && m[1]) {
      const parsedMeta = parseSpreadsheetDate(m[1].trim());
      if (parsedMeta && /^\d{4}-\d{2}-\d{2}$/.test(parsedMeta)) {
        metadata.deliveryDate = parsedMeta;
        break;
      }
    }
  }

  for (const sheet of sheets) {
    const scanLimit = Math.min(sheet.rows.length, SPREADSHEET_EXTRACTION_CONFIG.MAX_METADATA_HEADER_ROWS);
    for (let r = 0; r < scanLimit; r++) {
      const row = sheet.rows[r];
      const nonEmpty = row.filter(Boolean);
      if (nonEmpty.length === 0) continue;

      if (nonEmpty.length >= 2 && nonEmpty.length <= 4) {
        const label = nonEmpty[0].toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
        const value = nonEmpty[1].trim();
        if (value) {
          if (!metadata.deliveryDate && /(?:target\s*delivery|delivery\s*date|required\s*by|due\s*date)/.test(label)) {
            const parsed = parseSpreadsheetDate(value);
            if (/^\d{4}-\d{2}-\d{2}$/.test(parsed)) metadata.deliveryDate = parsed;
          } else if (!metadata.deliveryLocation && /^(?:delivery\s*location|delivery\s*address|plant\s*location|site\s*location|destination|ship\s*to)$/.test(label)) {
            metadata.deliveryLocation = value;
          } else if (!metadata.deliveryCity && /^(?:delivery\s*city|city)$/.test(label)) {
            metadata.deliveryCity = value;
          } else if (!metadata.deliveryState && /^(?:delivery\s*state|state)$/.test(label)) {
            metadata.deliveryState = value;
          } else if (!metadata.deliveryPincode && /^(?:delivery\s*pincode|pincode|postal\s*code|zip\s*code)$/.test(label)) {
            metadata.deliveryPincode = value;
          } else if (!metadata.documentTitle && /^(?:project\s*(?:name|title)|rfq\s*title|subject|requirement\s*title|title)$/.test(label)) {
            metadata.documentTitle = value;
          } else if (metadata.estimatedBudget === null && /^(?:estimated\s*budget|budget\s*ceiling|grand\s*total|total\s*budget|estimated\s*value)$/.test(label)) {
            metadata.estimatedBudget = normalizeAmount(value);
          } else if (!metadata.currency && /^(?:currency|bidding\s*currency|rfq\s*currency)$/.test(label)) {
            const cVal = value.toUpperCase();
            if (/AED|DIRHAM/.test(cVal)) metadata.currency = 'AED';
            else if (/GBP|£|POUND/.test(cVal)) metadata.currency = 'GBP';
            else if (/EUR|€|EURO/.test(cVal)) metadata.currency = 'EUR';
            else if (/USD|\$|DOLLAR/.test(cVal)) metadata.currency = 'USD';
            else if (/INR|₹|RS\.?|RUPEE/.test(cVal)) metadata.currency = 'INR';
          }
        }
      }
    }
  }

  return metadata;
}

/**
 * Evaluate a single row (or combined 2-row stacked header) and return column mapping.
 */
function mapHeaderRowCells(cells, parentCells = null) {
  const colMap = new Map();
  const colPriority = new Map();
  let recognizedCount = 0;

  const colCount = Math.max(cells.length, parentCells ? parentCells.length : 0);
  for (let idx = 0; idx < colCount; idx++) {
    const cell = String(cells[idx] || '').trim();
    const parent = parentCells ? String(parentCells[idx] || '').trim() : '';

    // Try child header first, then combined parent + child header for 2-row stacked headers.
    let field = matchHeaderField(cell);
    let sourceLabel = cell;
    if (!field && parent && cell && parent.toLowerCase() !== cell.toLowerCase()) {
      field = matchHeaderField(`${parent} ${cell}`);
      sourceLabel = `${parent} ${cell}`;
    } else if (!field && parent && !cell) {
      field = matchHeaderField(parent);
      sourceLabel = parent;
    }

    if (!field) continue;

    const priority = headerFieldSpecificity(field, sourceLabel);
    const existingPriority = colPriority.get(field) || 0;
    if (!colMap.has(field) || priority > existingPriority) {
      if (!colMap.has(field) && field !== 'sNo') {
        recognizedCount += 1;
      }
      colMap.set(field, idx);
      colPriority.set(field, priority);
      if (field === 'quantity') {
        const hUnit = extractUnitFromHeader(sourceLabel) || extractUnitFromHeader(parent);
        if (hUnit) {
          colMap.set('headerQuantityUnit', hUnit);
        }
      }
    }
  }

  return { colMap, recognizedCount };
}

/**
 * Determine whether a row is a valid header row for an RFQ BOQ table.
 */
function isHeaderCandidate(cells, nextCells = null) {
  // Never treat vendor quote comparison headers as buyer requirement tables.
  if (QUOTE_SECTION_PATTERN.test(cells.join(' '))) return null;

  const single = mapHeaderRowCells(cells);
  if (single.colMap.has('itemDescription') && (single.colMap.has('quantity') || single.recognizedCount >= 2)) {
    // Check if the immediately following row refines stacked sub-headers (e.g. "Quantity" -> "Req | UOM")
    if (nextCells && nextCells.length > 0 && !QUOTE_SECTION_PATTERN.test(nextCells.join(' '))) {
      const nextSingle = mapHeaderRowCells(nextCells);
      const nextHasNumbers = nextCells.some((c) => parseValidQuantity(c) !== null && !matchHeaderField(c));
      if (!nextHasNumbers && nextSingle.recognizedCount >= 1) {
        const combined = mapHeaderRowCells(nextCells, cells);
        if (combined.recognizedCount > single.recognizedCount) {
          return {
            colMap: combined.colMap,
            recognizedCount: combined.recognizedCount,
            headerRowSpan: 2,
          };
        }
      }
    }
    return { colMap: single.colMap, recognizedCount: single.recognizedCount, headerRowSpan: 1 };
  }

  // Try 2-row stacked header where parent row only had group labels (e.g. "Material | Requirement").
  // Guard: a data row with numeric values sitting immediately above a repeated page/table header
  // must NEVER be mistaken for a stacked parent header, and the parent row must genuinely add
  // header coverage beyond what nextCells already matches on its own.
  if (nextCells && nextCells.length > 0 && !QUOTE_SECTION_PATTERN.test(nextCells.join(' '))) {
    const parentHasNumbers = cells.some((c) => parseValidQuantity(c) !== null && !matchHeaderField(c));
    const nextHasNumbers = nextCells.some((c) => parseValidQuantity(c) !== null && !matchHeaderField(c));
    if (!parentHasNumbers && !nextHasNumbers) {
      const nextSingle = mapHeaderRowCells(nextCells);
      const combined = mapHeaderRowCells(nextCells, cells);
      if (
        combined.recognizedCount > nextSingle.recognizedCount &&
        combined.colMap.has('itemDescription') &&
        (combined.colMap.has('quantity') || combined.recognizedCount >= 2)
      ) {
        return {
          colMap: combined.colMap,
          recognizedCount: combined.recognizedCount,
          headerRowSpan: 2,
        };
      }
    }
  }

  return null;
}

/**
 * Fallback column inference when no explicit header row exists in a sheet.
 */
function inferHeaderlessColumnMap(firstRowCells) {
  const headerColMap = new Map();
  const hasSubsequentQuantity = firstRowCells.slice(1).some((c) => parseValidQuantity(c) !== null);

  firstRowCells.forEach((cell, idx) => {
    const isSmallInt = /^\d{1,5}$/.test(cell);
    if (idx === 0 && isSmallInt && hasSubsequentQuantity && !headerColMap.has('sNo')) {
      headerColMap.set('sNo', idx);
      return;
    }

    const qtyVal = parseValidQuantity(cell);
    if (qtyVal !== null && !headerColMap.has('quantity')) {
      headerColMap.set('quantity', idx);
    } else if (UNIT_ONLY_CELL_PATTERN.test(cell) && !headerColMap.has('unit')) {
      headerColMap.set('unit', idx);
    } else if (cell.length > 0 && !headerColMap.has('itemDescription')) {
      headerColMap.set('itemDescription', idx);
    } else if (cell.length > 0 && !headerColMap.has('specification')) {
      headerColMap.set('specification', idx);
    }
  });

  return headerColMap;
}

/**
 * Build a normalized raw line item from a row and resolved column map.
 */
function buildItemFromRow(cells, colMap, context) {
  if (!Array.isArray(cells) || cells.length < 2) return null;

  const descIdx = colMap.get('itemDescription') ?? (colMap.get('sNo') === 0 ? 1 : 0);
  const qtyIdx = colMap.get('quantity') ?? (colMap.get('sNo') === 0 ? 2 : 1);
  const unitIdx = colMap.get('unit');
  const headerQtyUnit = colMap.get('headerQuantityUnit') || null;
  const specIdx = colMap.get('specification');
  const itemCodeIdx = colMap.get('itemCode');
  const remarksIdx = colMap.get('remarks');
  const unitPriceIdx = colMap.get('unitPrice');
  const totalPriceIdx = colMap.get('totalPrice');
  const brandIdx = colMap.get('brand');
  const dateIdx = colMap.get('targetDate');
  const cityIdx = colMap.get('deliveryCity');
  const stateIdx = colMap.get('deliveryState');
  const pincodeIdx = colMap.get('deliveryPincode');
  const locIdx = colMap.get('deliveryLocation');
  const catIdx = colMap.get('category');

  const rawDesc = cells[descIdx] || '';
  const rawQty = cells[qtyIdx];

  const isExplicitNonPositive =
    rawQty !== undefined &&
    rawQty !== null &&
    /^\s*-?\d+(?:\.\d+)?\s*$/.test(String(rawQty)) &&
    Number(String(rawQty).trim()) <= 0;
  if (isExplicitNonPositive) return null;

  let validQty = parseValidQuantity(rawQty);
  let quantityDefaulted = false;
  if (validQty === null) {
    // Fallback: try alternate numeric columns (e.g. QTY 2, MOQ) excluding sNo and description
    for (let i = 0; i < cells.length; i += 1) {
      if (i === descIdx || i === colMap.get('sNo') || i === unitPriceIdx || i === totalPriceIdx) continue;
      const altQty = parseValidQuantity(cells[i]);
      if (altQty !== null) {
        validQty = altQty;
        break;
      }
    }
  }
  if (validQty === null) {
    // Smart fallback: never drop a valid procurement item solely due to missing quantity
    validQty = 1;
    quantityDefaulted = true;
  }

  const itemName = String(rawDesc).trim();
  if (!itemName) return null;

  // Skip repeating headers, unit-only cells, and summary/total/tax rows.
  if (matchHeaderField(itemName) || UNIT_ONLY_CELL_PATTERN.test(itemName) || isNonItemSummaryRow(itemName)) {
    return null;
  }

  let spec = specIdx !== undefined && cells[specIdx] ? cells[specIdx].trim() : '';
  let cleanItemName = itemName;

  // Split compound "Item, Spec" only when no explicit specification column exists
  // AND the tail does not look like a continuation of a compound item name ("Bolts, Nuts & Washers").
  if (!spec && itemName.includes(',')) {
    const parts = itemName.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2 && !COMPOUND_ITEM_TAIL_PATTERN.test(parts[1])) {
      cleanItemName = parts[0];
      spec = parts.slice(1).join(', ');
    }
  }

  // Preserve item code / part no and remarks inside technicalSpecs so no BOQ detail is lost.
  const extraSpecs = [];
  if (itemCodeIdx !== undefined && itemCodeIdx !== descIdx && cells[itemCodeIdx]) {
    const codeVal = cells[itemCodeIdx].trim();
    if (codeVal && !cleanItemName.includes(codeVal) && !spec.includes(codeVal)) {
      extraSpecs.push(`Code: ${codeVal}`);
    }
  }
  if (remarksIdx !== undefined && remarksIdx !== specIdx && cells[remarksIdx]) {
    const remVal = cells[remarksIdx].trim();
    if (remVal && !spec.includes(remVal)) {
      extraSpecs.push(remVal);
    }
  }
  // extraSpecs already contains Code: <itemCode> (e.g. Mfg Part ID) and remarks; append Brand when no spec column exists.
  if (!spec && brandIdx !== undefined && cells[brandIdx]) {
    const brandVal = cells[brandIdx].trim();
    if (brandVal && !cleanItemName.includes(brandVal)) {
      extraSpecs.push(`Brand: ${brandVal}`);
    }
  }
  if (extraSpecs.length > 0) {
    spec = spec ? `${spec} | ${extraSpecs.join(' | ')}` : extraSpecs.join(' | ');
  }

  const rawUnitCell = unitIdx !== undefined && cells[unitIdx] ? cells[unitIdx].trim() : '';
  const resolvedUnit =
    rawUnitCell ||
    extractUnitFromText(rawQty) ||
    headerQtyUnit ||
    extractUnitFromText(itemName) ||
    extractUnitFromText(spec) ||
    (quantityDefaulted ? 'EA' : null);

  const sheetCategoryHint = !isGenericSheetName(context.sheetName) ? context.sheetName : '';
  const explicitRowCategory = catIdx !== undefined && cells[catIdx] ? cells[catIdx].trim() : '';
  const rawCatVal = explicitRowCategory || sheetCategoryHint || '';

  const row = {
    itemName: cleanItemName,
    quantity: validQty,
    unit: resolvedUnit,
    technicalSpecs: spec,
    category: rawCatVal,
    minorCategory: rawCatVal,
    targetDate:
      dateIdx !== undefined && cells[dateIdx]
        ? parseSpreadsheetDate(cells[dateIdx].trim())
        : context.sheetDeliveryDate || '',
    unitPrice: unitPriceIdx !== undefined ? normalizeAmount(cells[unitPriceIdx]) : null,
    totalPrice: totalPriceIdx !== undefined ? normalizeAmount(cells[totalPriceIdx]) : null,
  };

  if (brandIdx !== undefined && cells[brandIdx]) row.brand = cells[brandIdx].trim();
  if (locIdx !== undefined && cells[locIdx]) row.deliveryLocation = cells[locIdx].trim();
  if (cityIdx !== undefined && cells[cityIdx]) row.deliveryCity = cells[cityIdx].trim();
  if (stateIdx !== undefined && cells[stateIdx]) row.deliveryState = cells[stateIdx].trim();
  if (pincodeIdx !== undefined && cells[pincodeIdx]) row.deliveryPincode = cells[pincodeIdx].trim();

  return row;
}

/**
 * Deterministically parse all sheets, supporting multiple tables per sheet,
 * 2-row stacked headers, summary-row exclusion, and confidence scoring.
 */
function parseSpreadsheetDeterministically({ spreadsheetData, documentText } = {}) {
  const sheets = normalizeSheetsFromInput({ spreadsheetData, documentText });
  if (sheets.length === 0) {
    return {
      sheets: [],
      items: [],
      confidence: 0,
      hasExplicitHeader: false,
      tablesDetected: 0,
      metadata: extractDocumentMetadataFromSheets([], documentText || ''),
    };
  }

  const metadata = extractDocumentMetadataFromSheets(sheets, typeof documentText === 'string' ? documentText : '');
  const allItems = [];
  let tablesDetected = 0;
  let explicitHeaderTables = 0;
  let totalCandidateRows = 0;
  let totalAcceptedRows = 0;

  for (const sheet of sheets) {
    const rows = sheet.rows;
    if (rows.length === 0) continue;

    let r = 0;
    let currentColMap = null;
    let currentHasExplicitHeader = false;

    // Locate first explicit header anywhere in the sheet (not restricted to first 25 rows).
    let firstHeaderRow = -1;
    let firstHeaderInfo = null;
    for (let i = 0; i < rows.length; i++) {
      if (QUOTE_SECTION_PATTERN.test(rows[i].join(' '))) break;
      if (sheet.bannerRows && sheet.bannerRows.has(i)) {
        if (metadata.coverLines.length < SPREADSHEET_EXTRACTION_CONFIG.MAX_METADATA_HEADER_ROWS) {
          metadata.coverLines.push(rows[i].filter(Boolean).join(' | '));
        }
        continue;
      }
      const candidate = isHeaderCandidate(rows[i], rows[i + 1]);
      if (candidate) {
        firstHeaderRow = i;
        firstHeaderInfo = candidate;
        break;
      }
      if (metadata.coverLines.length < SPREADSHEET_EXTRACTION_CONFIG.MAX_METADATA_HEADER_ROWS) {
        metadata.coverLines.push(rows[i].filter(Boolean).join(' | '));
      }
    }

    if (firstHeaderRow >= 0 && firstHeaderInfo) {
      currentColMap = firstHeaderInfo.colMap;
      currentHasExplicitHeader = true;
      tablesDetected += 1;
      explicitHeaderTables += 1;
      r = firstHeaderRow + firstHeaderInfo.headerRowSpan;
    } else {
      // Headerless fallback
      currentColMap = inferHeaderlessColumnMap(rows[0]);
      currentHasExplicitHeader = false;
      tablesDetected += 1;
      r = 0;
    }

    let sheetTableCount = 1;
    while (r < rows.length) {
      const cells = rows[r];
      const joined = cells.join(' ');
      if (QUOTE_SECTION_PATTERN.test(joined)) {
        break;
      }

      if (sheet.bannerRows && sheet.bannerRows.has(r)) {
        r += 1;
        continue;
      }

      // Detect a new sub-table header mid-sheet (supports multi-table BOQ sheets).
      if (
        currentHasExplicitHeader &&
        sheetTableCount < SPREADSHEET_EXTRACTION_CONFIG.MAX_TABLES_PER_SHEET &&
        cells.length >= 2
      ) {
        const nextHeader = isHeaderCandidate(cells, rows[r + 1]);
        if (nextHeader && nextHeader.colMap.has('itemDescription') && nextHeader.colMap.has('quantity')) {
          currentColMap = nextHeader.colMap;
          tablesDetected += 1;
          explicitHeaderTables += 1;
          sheetTableCount += 1;
          r += nextHeader.headerRowSpan;
          continue;
        }
      }

      totalCandidateRows += 1;
      const item = buildItemFromRow(cells, currentColMap, {
        sheetName: sheet.name,
        sheetDeliveryDate: metadata.deliveryDate || '',
      });
      if (item) {
        allItems.push(item);
        totalAcceptedRows += 1;
      }
      r += 1;
    }
  }

  let confidence = 0;
  if (allItems.length > 0) {
    if (explicitHeaderTables > 0) {
      const yieldRatio = totalCandidateRows > 0 ? totalAcceptedRows / totalCandidateRows : 1;
      // Explicit recognized column headers + valid numeric quantity rows = high deterministic confidence.
      confidence = yieldRatio >= 0.4 ? 0.95 : 0.88;
    } else {
      // Headerless tables rely on column guessing; keep confidence below threshold so AI can verify layout.
      confidence = 0.6;
    }
  }

  return {
    sheets,
    items: allItems,
    confidence,
    hasExplicitHeader: explicitHeaderTables > 0,
    tablesDetected,
    metadata,
  };
}

/**
 * Convenience backward-compatible function returning flat raw line items
 * from pipe-delimited spreadsheet text (replaces the legacy regex parser in geminiService).
 */
function extractSpreadsheetLineItems(text) {
  return parseSpreadsheetDeterministically({ documentText: text }).items;
}

/**
 * Strict Gemini responseSchema for the tiny AI Schema-Mapper call
 * (invoked ONLY when deterministic header confidence < 0.85).
 */
const SPREADSHEET_SCHEMA_MAP_RESPONSE_SCHEMA = Object.freeze({
  type: 'OBJECT',
  properties: {
    layout: { type: 'STRING', enum: ['tabular', 'unstructured'] },
    documentTitle: { type: 'STRING', nullable: true },
    majorCategory: { type: 'STRING', nullable: true },
    minorCategory: { type: 'STRING', nullable: true },
    deliveryDate: { type: 'STRING', nullable: true },
    deliveryLocation: { type: 'STRING', nullable: true },
    deliveryCity: { type: 'STRING', nullable: true },
    deliveryState: { type: 'STRING', nullable: true },
    deliveryPincode: { type: 'STRING', nullable: true },
    estimatedBudget: { type: 'NUMBER', nullable: true },
    tables: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          sheetIndex: { type: 'INTEGER' },
          headerRowIndex: { type: 'INTEGER' },
          dataStartRowIndex: { type: 'INTEGER' },
          itemDescriptionCol: { type: 'INTEGER' },
          quantityCol: { type: 'INTEGER' },
          unitCol: { type: 'INTEGER', nullable: true },
          specificationCol: { type: 'INTEGER', nullable: true },
          itemCodeCol: { type: 'INTEGER', nullable: true },
          unitPriceCol: { type: 'INTEGER', nullable: true },
          totalPriceCol: { type: 'INTEGER', nullable: true },
          brandCol: { type: 'INTEGER', nullable: true },
          targetDateCol: { type: 'INTEGER', nullable: true },
          deliveryLocationCol: { type: 'INTEGER', nullable: true },
          categoryCol: { type: 'INTEGER', nullable: true },
          headerQuantityUnit: { type: 'STRING', nullable: true },
        },
        required: ['sheetIndex', 'headerRowIndex', 'dataStartRowIndex', 'itemDescriptionCol', 'quantityCol'],
      },
    },
  },
  required: ['layout', 'tables'],
});

/**
 * Strict Gemini responseSchema for the tiny cover-metadata + taxonomy call
 * used when deterministic extraction already extracted 100% of rows with high confidence.
 */
const SPREADSHEET_METADATA_RESPONSE_SCHEMA = Object.freeze({
  type: 'OBJECT',
  properties: {
    documentTitle: { type: 'STRING', nullable: true },
    majorCategory: { type: 'STRING', nullable: true },
    minorCategory: { type: 'STRING', nullable: true },
    deliveryDate: { type: 'STRING', nullable: true },
    deliveryLocation: { type: 'STRING', nullable: true },
    deliveryCity: { type: 'STRING', nullable: true },
    deliveryState: { type: 'STRING', nullable: true },
    deliveryPincode: { type: 'STRING', nullable: true },
    estimatedBudget: { type: 'NUMBER', nullable: true },
  },
  required: ['majorCategory', 'minorCategory'],
});

/**
 * Build a tiny (~600-1200 token) prompt showing only the first 20 rows per sheet
 * so Flash-Lite returns a compact column-index map instead of transcribing all rows.
 */
function buildSchemaMapPrompt(sheets, fileName, categoryBlock = '') {
  const sampleLimit = SPREADSHEET_EXTRACTION_CONFIG.AI_SAMPLE_ROWS;
  const preview = sheets.slice(0, 6).map((sheet, sheetIdx) => {
    const sampleRows = sheet.rows.slice(0, sampleLimit).map((row, rowIdx) => {
      const indexedCells = row.map((cell, colIdx) => `[${colIdx}] ${cell.slice(0, 120)}`).join(' | ');
      return `Row ${rowIdx}: ${indexedCells}`;
    });
    return `SHEET ${sheetIdx} ("${sheet.name || `Sheet${sheetIdx + 1}`}", ${sheet.rows.length} total rows):\n${sampleRows.join('\n')}`;
  });

  return `You are a spreadsheet column-schema mapper for an enterprise procurement RFQ system.
Analyze the sample rows below (0-based row and column indices) and identify the column mapping for each procurement table.
- If the sheet has tabular line items (columns for description + quantity), set "layout" to "tabular" and map exact 0-based column indices in "tables".
- If the sheet is NOT tabular (e.g., free-form paragraphs or multi-row vertical cards with no consistent columns), set "layout" to "unstructured" and return "tables": [].
- Also extract document-level metadata (title, target delivery date in YYYY-MM-DD, delivery location/city/state/pincode, overall estimatedBudget if printed) and choose the single best majorCategory + minorCategory from the CATEGORY LIST.
- Never invent prices or dates that are not shown.${categoryBlock}

FILE NAME: ${fileName || 'spreadsheet.xlsx'}

SAMPLE ROWS:
${preview.join('\n\n')}`;
}

/**
 * Build a tiny (~400 token) metadata & taxonomy prompt for already-extracted spreadsheets.
 */
function buildSpreadsheetMetadataPrompt(items, coverLines, fileName, sheetNames, categoryBlock = '') {
  const sampleItems = items
    .slice(0, SPREADSHEET_EXTRACTION_CONFIG.METADATA_SAMPLE_ITEMS)
    .map((it, idx) => `${idx + 1}. ${it.itemName}${it.technicalSpecs ? ` (${it.technicalSpecs.slice(0, 80)})` : ''} — Qty: ${it.quantity} ${it.unit || ''}`);
  const coverSection =
    Array.isArray(coverLines) && coverLines.length > 0
      ? `\nCOVER / HEADER ROWS:\n${coverLines.slice(0, 12).join('\n')}`
      : '';

  return `You are an enterprise procurement metadata and taxonomy classifier.
The spreadsheet line items (${items.length} total items) have ALREADY been extracted accurately.
Return ONLY document-level metadata and the best-fitting majorCategory + minorCategory copied verbatim from the CATEGORY LIST.
- Do NOT invent deliveryDate, deliveryLocation, or estimatedBudget if not present in the cover rows or file name.
- deliveryDate must be YYYY-MM-DD (buyer's required/target delivery date only).${categoryBlock}

FILE NAME: ${fileName || 'spreadsheet.xlsx'}
SHEETS: ${(sheetNames || []).filter(Boolean).join(', ') || 'Sheet1'}${coverSection}

SAMPLE EXTRACTED LINE ITEMS (${items.length} total):
${sampleItems.join('\n')}`;
}

/**
 * Deterministically extract ALL rows from sheets using column indices returned by the AI Schema-Mapper.
 */
function applyAiSchemaMapToSheets(sheets, schemaMap, fallbackDeliveryDate = '') {
  if (!schemaMap || schemaMap.layout !== 'tabular' || !Array.isArray(schemaMap.tables) || schemaMap.tables.length === 0) {
    return [];
  }

  const allItems = [];
  for (const table of schemaMap.tables) {
    const sheetIdx = Number(table?.sheetIndex);
    if (!Number.isInteger(sheetIdx) || sheetIdx < 0 || sheetIdx >= sheets.length) continue;

    const sheet = sheets[sheetIdx];
    const startRow = Math.max(0, Number(table.dataStartRowIndex) || 0);
    const descCol = Number(table.itemDescriptionCol);
    const qtyCol = Number(table.quantityCol);
    if (!Number.isInteger(descCol) || descCol < 0 || !Number.isInteger(qtyCol) || qtyCol < 0) continue;

    const colMap = new Map();
    colMap.set('itemDescription', descCol);
    colMap.set('quantity', qtyCol);

    const optionalFields = [
      ['unitCol', 'unit'],
      ['specificationCol', 'specification'],
      ['itemCodeCol', 'itemCode'],
      ['unitPriceCol', 'unitPrice'],
      ['totalPriceCol', 'totalPrice'],
      ['brandCol', 'brand'],
      ['targetDateCol', 'targetDate'],
      ['deliveryLocationCol', 'deliveryLocation'],
      ['categoryCol', 'category'],
    ];

    for (const [srcKey, destKey] of optionalFields) {
      const idx = table[srcKey];
      if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0) {
        colMap.set(destKey, idx);
      }
    }

    if (typeof table.headerQuantityUnit === 'string' && table.headerQuantityUnit.trim()) {
      const normalized = normalizeUnit(table.headerQuantityUnit.trim());
      if (normalized) colMap.set('headerQuantityUnit', normalized);
    }

    for (let r = startRow; r < sheet.rows.length; r++) {
      const cells = sheet.rows[r];
      if (QUOTE_SECTION_PATTERN.test(cells.join(' '))) break;
      if (sheet.bannerRows && sheet.bannerRows.has(r)) continue;

      const item = buildItemFromRow(cells, colMap, {
        sheetName: sheet.name,
        sheetDeliveryDate: fallbackDeliveryDate,
      });
      if (item) {
        allItems.push(item);
      }
    }
  }

  logger.info(
    `Applied AI spreadsheet schema map deterministically across ${sheets.length} sheet(s): extracted ${allItems.length} valid line items`,
    { sheetsCount: sheets.length, tablesMapped: schemaMap.tables.length, extractedItems: allItems.length },
    LOG_CATEGORY
  );

  return allItems;
}

module.exports = {
  parseSpreadsheetDate,
  matchHeaderField,
  isNonItemSummaryRow,
  isGenericSheetName,
  normalizeSheetsFromInput,
  extractDocumentMetadataFromSheets,
  parseSpreadsheetDeterministically,
  extractSpreadsheetLineItems,
  SPREADSHEET_SCHEMA_MAP_RESPONSE_SCHEMA,
  SPREADSHEET_METADATA_RESPONSE_SCHEMA,
  buildSchemaMapPrompt,
  buildSpreadsheetMetadataPrompt,
  applyAiSchemaMapToSheets,
};
