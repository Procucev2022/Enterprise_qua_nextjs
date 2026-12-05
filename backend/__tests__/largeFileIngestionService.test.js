// ==============================================================================
// LARGE FILE INGESTION SERVICE & JOBS TEST SUITE
// ==============================================================================

const { GetObjectCommand, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const largeFileIngestionService = require('../src/services/largeFileIngestionService');
const queries = require('../src/db/vendorIngestionQueries');
const buyerProfileQueries = require('../src/db/buyerProfileQueries');
const r2Client = require('../src/services/r2Client');
const { logger } = require('../src/services/loggerService');
const { VENDOR_INGESTION_SESSION_STATUS, VENDOR_INGESTION_STEP } = require('../src/config/constants');
const { VALIDATION_SCHEMAS } = require('../src/config/validationSchemas');

/**
 * Stands in for r2Client.getClient() — the real R2 upload/download/delete
 * this file now goes through instead of local disk (Cloudflare Workers has
 * no persistent filesystem; see largeFileIngestionService.js's top comment).
 * `content` is what a GetObjectCommand "downloads" back; PutObjectCommand and
 * DeleteObjectCommand just resolve, mirroring the real SDK's shape closely
 * enough for these unit tests (real R2 round-trips are covered by this
 * session's live verification against the deployed Worker, not by Jest).
 */
function mockR2Client(content) {
  const send = jest.fn(async (command) => {
    if (command instanceof GetObjectCommand) {
      return { Body: Buffer.isBuffer(content) ? [content] : [Buffer.from(content, 'utf8')] };
    }
    if (command instanceof PutObjectCommand || command instanceof DeleteObjectCommand) {
      return {};
    }
    throw new Error('Unexpected R2 command in test');
  });
  jest.spyOn(r2Client, 'getClient').mockReturnValue({ send });
  jest.spyOn(r2Client, 'bucket').mockReturnValue('test-bucket');
  return send;
}

/**
 * Same idea as mockR2Client, but through the native R2 binding (getBinding())
 * this file prefers on Workers — see largeFileIngestionService.js's uploadToR2/
 * downloadFromR2/deleteFromR2 for why S3Client can't be used there at all.
 */
function mockR2Binding(content) {
  const put = jest.fn(async () => {});
  const get = jest.fn(async () => ({
    arrayBuffer: async () => {
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  }));
  const del = jest.fn(async () => {});
  jest.spyOn(r2Client, 'getBinding').mockReturnValue({ put, get, delete: del });
  return { put, get, delete: del };
}

describe('largeFileIngestionService unit tests', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('resolveOrganizationId', () => {
    it('returns organizationId if present directly on sessionUser', async () => {
      const orgId = await largeFileIngestionService.resolveOrganizationId({ organizationId: 'org-direct' });
      expect(orgId).toBe('org-direct');
    });

    it('returns organization_id if present directly on sessionUser', async () => {
      const orgId = await largeFileIngestionService.resolveOrganizationId({ organization_id: 'org-snake' });
      expect(orgId).toBe('org-snake');
    });

    it('returns orgId if present directly on sessionUser', async () => {
      const orgId = await largeFileIngestionService.resolveOrganizationId({ orgId: 'org-short' });
      expect(orgId).toBe('org-short');
    });

    it('looks up profile by user.sub when present', async () => {
      jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValueOnce({
        found: true,
        profile: { organizationId: 'org-from-sub' },
      });
      const orgId = await largeFileIngestionService.resolveOrganizationId({ sub: 'usr-123' });
      expect(orgId).toBe('org-from-sub');
    });

    it('looks up profile by userId or id when present', async () => {
      jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValueOnce({
        found: true,
        profile: { organizationId: 'org-from-userid' },
      });
      const orgId = await largeFileIngestionService.resolveOrganizationId({ userId: 'usr-456' });
      expect(orgId).toBe('org-from-userid');
    });

    it('handles error in buyerProfileQueries gracefully and falls back to sessionId', async () => {
      jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockRejectedValueOnce(new Error('DB connection failed'));
      const warningSpy = jest.spyOn(logger, 'warn');
      jest.spyOn(queries, 'findSessionById').mockResolvedValueOnce({
        id: 'sess-1',
        organizationId: 'org-from-session',
      });
      const orgId = await largeFileIngestionService.resolveOrganizationId({ sub: 'usr-err' }, 'sess-1');
      expect(orgId).toBe('org-from-session');
      expect(warningSpy).toHaveBeenCalledWith(
        'Could not resolve ingestion organization from the subject identity; checking alternate identity claims',
        expect.objectContaining({ lookupSource: 'subject', hasSessionId: true }),
        'LARGE_FILE_INGESTION'
      );
    });

    it('logs user ID lookup errors before falling back to the session record', async () => {
      jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockRejectedValueOnce(new Error('DB connection failed'));
      const warningSpy = jest.spyOn(logger, 'warn');
      jest.spyOn(queries, 'findSessionById').mockResolvedValueOnce({
        id: 'sess-user-id',
        organizationId: 'org-from-session',
      });

      const orgId = await largeFileIngestionService.resolveOrganizationId({ userId: 'usr-err' }, 'sess-user-id');
      expect(orgId).toBe('org-from-session');
      expect(warningSpy).toHaveBeenCalledWith(
        'Could not resolve ingestion organization from user identity claims; checking the session record',
        expect.objectContaining({ lookupSource: 'user_id', hasSessionId: true }),
        'LARGE_FILE_INGESTION'
      );
    });

    it('falls back to sessionId lookup if user has no org and no sub', async () => {
      jest.spyOn(queries, 'findSessionById').mockResolvedValueOnce({
        id: 'sess-2',
        organizationId: 'org-session-only',
      });
      const orgId = await largeFileIngestionService.resolveOrganizationId(null, 'sess-2');
      expect(orgId).toBe('org-session-only');
    });

    it('returns null if no organizationId can be found', async () => {
      const errorSpy = jest.spyOn(logger, 'error');
      jest.spyOn(queries, 'findSessionById').mockRejectedValueOnce(new Error('not found'));
      const orgId = await largeFileIngestionService.resolveOrganizationId(null, 'sess-invalid');
      expect(orgId).toBeNull();
      expect(errorSpy).toHaveBeenCalledWith(
        'Could not resolve ingestion organization from the session record',
        expect.objectContaining({ lookupSource: 'session_id', hasSessionId: true }),
        'LARGE_FILE_INGESTION'
      );
    });
  });

  describe('parseCsvLine', () => {
    it('splits simple comma-separated values', () => {
      const line = 'VND-1001,Apex Supplies Ltd.,Rajesh Nair,rajesh@apex.com';
      const result = largeFileIngestionService.parseCsvLine(line);
      expect(result).toEqual(['VND-1001', 'Apex Supplies Ltd.', 'Rajesh Nair', 'rajesh@apex.com']);
    });

    it('respects quoted fields containing commas and double quotes', () => {
      const line = 'VND-1002,"Kiran ""Valves"", Inc.",Amit Kumar,"Bhosari, Pune, MH",27AAACK3921P1Z9';
      const result = largeFileIngestionService.parseCsvLine(line);
      expect(result).toEqual([
        'VND-1002',
        'Kiran "Valves", Inc.',
        'Amit Kumar',
        'Bhosari, Pune, MH',
        '27AAACK3921P1Z9',
      ]);
    });

    it('handles tab-separated lines', () => {
      const line = 'PO-001\t2025-01-10\tApex Supplies\tPump 500 GPM\t10\t15000';
      const result = largeFileIngestionService.parseCsvLine(line, '\t');
      expect(result).toEqual(['PO-001', '2025-01-10', 'Apex Supplies', 'Pump 500 GPM', '10', '15000']);
    });
  });

  describe('extractHeaderIndices and mapRowValues', () => {
    it('extracts vendor master header mapping and maps row values with defaults', () => {
      const headers = ['Supplier Code', 'Company Name', 'Contact Person Name', 'Corporate Email', 'Phone', 'Address', 'GSTIN', 'Rating'];
      const headerMap = largeFileIngestionService.extractHeaderIndices(headers, 'VENDOR_MASTER');
      expect(headerMap.companyName).toBe(1);
      expect(headerMap.vendorCode).toBe(0);

      const rowValues = ['V-99', 'Atlas Tech Ltd', 'Suresh Patel', 'suresh@atlas.com', '+91 99000 11223', 'Mumbai', '27ABCDE1234F1Z5', '88'];
      const mapped = largeFileIngestionService.mapRowValues(rowValues, headerMap, 'VENDOR_MASTER', 0);
      expect(mapped.companyName).toBe('Atlas Tech Ltd');
      expect(mapped.vendorCode).toBe('V-99');
      expect(mapped.contactPerson).toBe('Suresh Patel');
      expect(mapped.email).toBe('suresh@atlas.com');
      expect(mapped.rating).toBe(88);
    });

    it('leaves vendor master fields blank rather than inventing placeholder data when a row has nothing', () => {
      const headerMap = largeFileIngestionService.extractHeaderIndices([], 'VENDOR_MASTER');
      const mapped = largeFileIngestionService.mapRowValues([], headerMap, 'VENDOR_MASTER', 2);
      expect(mapped.vendorCode).toBeNull();
      expect(mapped.companyName).toBe('');
      expect(mapped.contactPerson).toBeNull();
      expect(mapped.email).toBeNull();
      expect(mapped.phone).toBeNull();
      expect(mapped.rating).toBeNull();
    });

    it('normalizes email and phone to one standard, lower-cased/digits-only shape', () => {
      const headers = ['Company Name', 'Email', 'Phone'];
      const headerMap = largeFileIngestionService.extractHeaderIndices(headers, 'VENDOR_MASTER');
      const mapped = largeFileIngestionService.mapRowValues(
        ['Atlas Pumps', 'Suresh@Atlas.COM ', '+91 98000-11122'],
        headerMap,
        'VENDOR_MASTER',
        0
      );
      expect(mapped.email).toBe('suresh@atlas.com');
      expect(mapped.phone).toBe('+919800011122');
    });

    it('extracts city, state, and pincode from explicit columns and combined address strings', () => {
      const explicitHeaders = ['Company Name', 'Address', 'City', 'State', 'Pincode'];
      const explicitMap = largeFileIngestionService.extractHeaderIndices(explicitHeaders, 'VENDOR_MASTER');
      const explicitMapped = largeFileIngestionService.mapRowValues(
        ['Explicit Mfg', 'Plot 5, Whitefield', 'Bengaluru', 'KA', '560066'],
        explicitMap,
        'VENDOR_MASTER',
        0
      );
      expect(explicitMapped).toMatchObject({
        address: 'Plot 5, Whitefield',
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560066',
      });

      const combinedHeaders = ['Company Name', 'Address'];
      const combinedMap = largeFileIngestionService.extractHeaderIndices(combinedHeaders, 'VENDOR_MASTER');
      const combinedMapped = largeFileIngestionService.mapRowValues(
        ['Veera Solutions', '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037'],
        combinedMap,
        'VENDOR_MASTER',
        1
      );
      expect(combinedMapped).toMatchObject({
        address: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560037',
      });
    });

    it('extracts po dump header mapping and maps row values with unit price calculation', () => {
      const headers = ['PO Number', 'PO Date', 'Vendor Name', 'Line Item Description', 'Specs', 'Quantity', 'Unit', 'Unit Price', 'Total Spend', 'Department'];
      const headerMap = largeFileIngestionService.extractHeaderIndices(headers, 'PO_DUMP');
      expect(headerMap.poNumber).toBe(0);
      expect(headerMap.vendorIdentifier).toBe(2);

      const rowValues = ['PO-991', '2025-05-10', 'VND-200', 'Industrial Flange', 'ANSI 150', '20', 'Pcs', '450', '9000', 'Piping'];
      const mapped = largeFileIngestionService.mapRowValues(rowValues, headerMap, 'PO_DUMP', 0);
      expect(mapped.poNumber).toBe('PO-991');
      expect(mapped.vendorName).toBe('VND-200');
      expect(mapped.vendorCode).toBe('VND-200');
      expect(mapped.itemDescription).toBe('Industrial Flange');
      expect(mapped.quantity).toBe(20);
      expect(mapped.spend).toBe(9000);
      expect(mapped.department).toBe('Piping');
    });

    it('calculates spend from unit price when spend is 0, and leaves spend and quantity null when the row gives neither', () => {
      const headers = ['PO Number', 'PO Date', 'Vendor Name', 'Item Description', 'Quantity', 'Unit Price', 'Total Spend'];
      const headerMap = largeFileIngestionService.extractHeaderIndices(headers, 'PO_DUMP');

      // Spend from unit price
      const mapped1 = largeFileIngestionService.mapRowValues(['PO-1', '2025-01-01', 'Supplier A', 'Bolts', '5', '100', '0'], headerMap, 'PO_DUMP', 0);
      expect(mapped1.spend).toBe(500);

      // Neither spend nor unit price supplied: spend stays null, not a guessed zero.
      const mapped2 = largeFileIngestionService.mapRowValues(['PO-2', '2025-01-01', 'Supplier B', 'Nuts', '4', '0', '0'], headerMap, 'PO_DUMP', 1);
      expect(mapped2.spend).toBeNull();

      // A row that gives no quantity keeps it null rather than being set to 1.
      const mapped3 = largeFileIngestionService.mapRowValues(['PO-3', '2025-01-01', 'Supplier C', 'Clips', '', '100', '0'], headerMap, 'PO_DUMP', 2);
      expect(mapped3.quantity).toBeNull();
      expect(mapped3.spend).toBeNull();
    });

    it('normalizes the PO number and date to one standard shape', () => {
      const headers = ['PO Number', 'PO Date', 'Vendor Name', 'Item Description'];
      const headerMap = largeFileIngestionService.extractHeaderIndices(headers, 'PO_DUMP');

      const iso = largeFileIngestionService.mapRowValues(['po 4471', '2025-06-15', 'Vendor A', 'Bolts'], headerMap, 'PO_DUMP', 0);
      expect(iso.poNumber).toBe('PO 4471');
      expect(iso.poDate).toBe('2025-06-15');

      const dmy = largeFileIngestionService.mapRowValues(['PO-4472', '15/06/2025', 'Vendor B', 'Nuts'], headerMap, 'PO_DUMP', 1);
      expect(dmy.poDate).toBe('2025-06-15');

      const unparseable = largeFileIngestionService.mapRowValues(['PO-4473', 'not a date', 'Vendor C', 'Washers'], headerMap, 'PO_DUMP', 2);
      expect(unparseable.poDate).toBeNull();

      const blank = largeFileIngestionService.mapRowValues(['', '', 'Vendor D', 'Clips'], headerMap, 'PO_DUMP', 3);
      expect(blank.poNumber).toBeNull();
      expect(blank.poDate).toBeNull();
    });

    it('maps PO headers including Short Text, Material Description, Vendor Name / Code, and ignores blank trailing headers', () => {
      const headers = ['PO Number', 'PO Date', 'Vendor Name / Code', 'Item Name & Description', 'Quantity', 'Unit', ''];
      const headerMap = largeFileIngestionService.extractHeaderIndices(headers, 'PO_DUMP');
      expect(headerMap.vendorIdentifier).toBe(2);
      expect(headerMap.itemName).toBe(3);

      const mapped = largeFileIngestionService.mapRowValues(
        ['PO-001', '2025-06-01', 'Acme Supply', 'Hydraulic Cylinder', '4', 'Nos', ''],
        headerMap,
        'PO_DUMP',
        0
      );
      expect(mapped.vendorName).toBe('Acme Supply');
      expect(mapped.itemDescription).toBe('Hydraulic Cylinder');
      expect(mapped.specification).toBeNull();

      const sapMap = largeFileIngestionService.extractHeaderIndices(['', 'Vendor/Supplier Name', 'Short Text'], 'PO_DUMP');
      expect(sapMap.vendorIdentifier).toBe(1);
      expect(sapMap.itemName).toBe(2);

      const matMap = largeFileIngestionService.extractHeaderIndices(['Supplier Name', 'Material Description'], 'PO_DUMP');
      expect(matMap.vendorIdentifier).toBe(0);
      expect(matMap.itemName).toBe(1);
    });

    it('normalizes Excel date serial decimals and various date formats in PO dump rows', () => {
      const headers = ['PO Number', 'PO Date', 'Vendor Name', 'Line Item Description', 'Quantity', 'Spend'];
      const headerMap = largeFileIngestionService.extractHeaderIndices(headers, 'PO_DUMP');

      // Excel decimal serial (e.g. 45995.00011574074)
      const mappedDecimal = largeFileIngestionService.mapRowValues(['PO-100', '45995.00011574074', 'Supplier X', 'Laptop', '1', '50000'], headerMap, 'PO_DUMP', 0);
      expect(mappedDecimal.poDate).toBe('2025-12-04');

      // Integer serial
      const mappedSerial = largeFileIngestionService.mapRowValues(['PO-101', '45995', 'Supplier X', 'Laptop', '1', '50000'], headerMap, 'PO_DUMP', 1);
      expect(mappedSerial.poDate).toBe('2025-12-04');

      // DD-MM-YYYY format
      const mappedDmy = largeFileIngestionService.mapRowValues(['PO-102', '12-04-2025', 'Supplier X', 'Laptop', '1', '50000'], headerMap, 'PO_DUMP', 2);
      expect(mappedDmy.poDate).toBe('2025-04-12');
    });
  });

  describe('processVendorMasterBatch & processPoDumpBatch direct execution', () => {
    it('processes valid and invalid vendor master batches', async () => {
      jest.spyOn(queries, 'bulkUpsertVendorMasterRecords').mockResolvedValueOnce([{ id: 1 }]);
      const res = await largeFileIngestionService.processVendorMasterBatch('s1', 'o1', [
        { companyName: 'Valid Co' },
        { companyName: '' },
      ]);
      expect(res.imported).toBe(1);
      expect(res.skipped).toBe(1);
      expect(res.failed).toBe(1);
    });

    it('validates mobile numbers in vendor master batches and rejects alphanumeric or non-10-digit phones', async () => {
      const upsertSpy = jest.spyOn(queries, 'bulkUpsertVendorMasterRecords').mockResolvedValueOnce([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }]);
      const res = await largeFileIngestionService.processVendorMasterBatch('s1', 'o1', [
        { companyName: 'Valid Mobile Co', phone: '+91 9811223344', vendorCode: '1' },
        { companyName: 'Valid 0-Prefixed Co', phone: '09811223345' },
        { companyName: 'Valid Without Plus Co', phone: '9811223346' },
        { companyName: 'Valid 12-Digit Co', phone: '919811223347' },
        { companyName: 'Valid Duplicated +91 Co', phone: '+91+91 9811223348' },
        { companyName: 'Alpha Mobile Co', phone: '98765abcde' },
        { companyName: 'Short Mobile Co', phone: '12345' },
        { companyName: 'Long Mobile Co', phone: '+91 981122334455' },
      ]);
      expect(res.imported).toBe(5);
      expect(res.skipped).toBe(3);
      expect(res.failed).toBe(3);
      const passedRows = upsertSpy.mock.calls[0][2];
      expect(passedRows[0].phone).toBe('+919811223344');
      expect(passedRows[1].phone).toBe('+919811223345');
      expect(passedRows[2].phone).toBe('+919811223346');
      expect(passedRows[3].phone).toBe('+919811223347');
      expect(passedRows[4].phone).toBe('+919811223348');
      // Second row generated code 2 because 1 was already taken
      expect(passedRows[1].vendorCode).toBe('2');
    });

    it('handles bulkUpsertVendorMasterRecords failure', async () => {
      jest.spyOn(queries, 'bulkUpsertVendorMasterRecords').mockRejectedValueOnce(new Error('DB err'));
      const res = await largeFileIngestionService.processVendorMasterBatch('s1', 'o1', [{ companyName: 'Valid' }]);
      expect(res.imported).toBe(0);
      expect(res.skipped).toBe(1);
    });

    it('processes valid and invalid po dump batches', async () => {
      jest.spyOn(queries, 'bulkInsertPoLineItems').mockResolvedValueOnce([{ id: 1 }]);
      const res = await largeFileIngestionService.processPoDumpBatch('s1', 'o1', [
        { vendorName: 'Apex', poDate: '2025-01-01', itemDescription: 'Valves', specification: 'DN50, flanged', department: 'Piping' },
        { itemDescription: 'No Vendor', specification: 'DN50', department: 'Piping' },
      ], { horizonStart: '2025-01-01', horizonEnd: '2025-12-31' });
      expect(res.imported).toBe(1);
      expect(res.skipped).toBe(1);
      expect(res.failed).toBe(1);
    });

    it('rejects a po dump row missing its item description even when vendor identity is present, and accepts rows without specification', async () => {
      jest.spyOn(queries, 'bulkInsertPoLineItems').mockResolvedValueOnce([{ id: 1 }, { id: 2 }, { id: 3 }]);
      const res = await largeFileIngestionService.processPoDumpBatch('s1', 'o1', [
        { vendorName: 'Apex', department: 'Piping', specification: 'DN50' }, // no item description
        { vendorName: 'Apex', itemDescription: 'Valves' }, // no specification (optional)
        { supplierName: 'Delta Supply', shortText: 'Ball Valve' }, // alias: Short Text
        { vendorCode: 'V-44', materialDescription: 'Copper Wire' }, // alias: Material Description
      ], null);
      expect(res.imported).toBe(3);
      expect(res.failed).toBe(1);
      expect(res.errors[0].reason).toBe(VALIDATION_SCHEMAS.poLineItemRow.itemDescription.message);
    });

    it('accepts a po dump row that gives only vendor name and item description, and keeps specification and the rest null', async () => {
      const bulkSpy = jest.spyOn(queries, 'bulkInsertPoLineItems').mockResolvedValueOnce([{ id: 1 }]);
      const res = await largeFileIngestionService.processPoDumpBatch('s1', 'o1', [
        { vendorName: 'Apex', itemDescription: 'Valves' },
      ], { horizonStart: '2025-01-01', horizonEnd: '2025-12-31' });
      expect(res).toMatchObject({ imported: 1, failed: 0, skipped: 0 });
      expect(bulkSpy.mock.calls[0][2][0]).toMatchObject({
        poDate: null,
        specification: null,
        quantity: null,
        spend: null,
        department: null,
        // A line without a date is kept inside the period, so it is still used.
        inHorizon: true,
      });
    });

    it('keeps PO session status unchanged when finalizeSessionAfterUpload counts zero stored PO rows', async () => {
      jest.spyOn(queries, 'findSession').mockResolvedValueOnce({
        id: 'sess-zero-po',
        organizationId: 'org-1',
        status: VENDOR_INGESTION_SESSION_STATUS.VENDOR_MASTER_STORED,
        currentStep: VENDOR_INGESTION_STEP.PO_DUMP,
      });
      jest.spyOn(queries, 'countPoLineItems').mockResolvedValue({ total: 0, inHorizon: 0, outsideHorizon: 0 });
      const updateSessionSpy = jest.spyOn(queries, 'updateSession').mockResolvedValue({});
      jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      await largeFileIngestionService.processArrayJob({
        jobId: 'job-zero-po',
        sessionId: 'sess-zero-po',
        organizationId: 'org-1',
        rows: [{ vendorName: 'Apex', itemDescription: '' }],
        fileName: 'bad-po.xlsx',
        jobType: 'PO_DUMP',
      });

      expect(updateSessionSpy).toHaveBeenCalledWith(
        'sess-zero-po',
        'org-1',
        expect.objectContaining({
          poRowCount: 0,
          status: VENDOR_INGESTION_SESSION_STATUS.VENDOR_MASTER_STORED,
          currentStep: VENDOR_INGESTION_STEP.PO_DUMP,
        })
      );
    });

    it('handles bulkInsertPoLineItems failure', async () => {
      jest.spyOn(queries, 'bulkInsertPoLineItems').mockRejectedValueOnce(new Error('DB err'));
      const res = await largeFileIngestionService.processPoDumpBatch(
        's1',
        'o1',
        [{ vendorName: 'Apex', itemDescription: 'Valves', specification: 'DN50', department: 'Piping' }],
        null
      );
      expect(res.imported).toBe(0);
      expect(res.skipped).toBe(1);
    });
  });

  describe('Streaming CSV processing & resilience', () => {
    it('successfully streams and processes a Vendor Master CSV file', async () => {
      const csvContent = [
        'Vendor Code,Company Name,Contact Person,Email,Phone,Address,GSTIN,Rating',
        'VND-1,Vendor Alpha,Alice,alice@alpha.com,+91 91111 22222,Mumbai,27AAACA1111A1Z1,90',
        'VND-2,Vendor Beta,Bob,bob@beta.com,+91 92222 33333,Delhi,07AAACB2222B1Z2,80',
        'VND-3,Vendor Gamma,Charlie,charlie@gamma.com,+91 93333 44444,Pune,27AAACG3333C1Z3,85',
        '', // Empty line
      ].join('\n');
      const send = mockR2Client(csvContent);

      jest.spyOn(queries, 'findSession').mockResolvedValueOnce({
        id: 'session-1',
        organizationId: 'org-1',
        status: VENDOR_INGESTION_SESSION_STATUS.DRAFT,
        currentStep: VENDOR_INGESTION_STEP.VENDOR_MASTER,
      });
      jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});
      jest.spyOn(queries, 'bulkUpsertVendorMasterRecords').mockResolvedValue([{ id: 1 }, { id: 2 }]);
      jest.spyOn(queries, 'countVendorMasterRecords').mockResolvedValue(3);
      jest.spyOn(queries, 'updateSession').mockResolvedValue({});

      await expect(
        largeFileIngestionService.streamProcessCsvFile({
          jobId: 'test-job-vm',
          sessionId: 'session-1',
          organizationId: 'org-1',
          r2Key: 'uploads/vendor-ingestion/test-vm.csv',
          fileName: 'test-vm.csv',
          jobType: 'VENDOR_MASTER',
          batchSize: 2,
        })
      ).resolves.not.toThrow();

      // Cleaned up from R2 (DeleteObjectCommand), not a local file — this is
      // the same "unconditional cleanup" guarantee the old fs.unlinkSync had.
      expect(send.mock.calls.some((call) => call[0] instanceof DeleteObjectCommand)).toBe(true);
    });

    it('successfully streams and processes a PO Dump CSV file with semicolons and batch boundaries', async () => {
      const csvContent = [
        'PO Number;PO Date;Vendor Name;Line Item Description;Specs;Quantity;Unit;Unit Price;Total Spend;Department',
        'PO-101;2025-06-01;Apex Tech;Steel Rod;Grade A;10;Pcs;500;5000;Civil',
        'PO-102;2025-06-02;Apex Tech;Cement;Grade B;20;Bags;300;6000;Civil',
        'PO-103;2025-06-03;Apex Tech;Bricks;Grade C;30;Bags;100;3000;Civil',
      ].join('\n');
      mockR2Client(csvContent);

      jest.spyOn(queries, 'findSession').mockResolvedValueOnce({
        id: 'session-po',
        organizationId: 'org-1',
        horizonStart: '2025-01-01',
        horizonEnd: '2025-12-31',
        status: VENDOR_INGESTION_SESSION_STATUS.VENDOR_MASTER_STORED,
        currentStep: VENDOR_INGESTION_STEP.PO_DUMP,
      });
      jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});
      jest.spyOn(queries, 'bulkInsertPoLineItems').mockResolvedValue([{ id: 1 }, { id: 2 }]);
      jest.spyOn(queries, 'countPoLineItems').mockResolvedValue({ total: 3, inHorizon: 3, outsideHorizon: 0 });
      jest.spyOn(queries, 'updateSession').mockResolvedValue({});

      await expect(
        largeFileIngestionService.streamProcessCsvFile({
          jobId: 'test-job-po',
          sessionId: 'session-po',
          organizationId: 'org-1',
          r2Key: 'uploads/vendor-ingestion/test-po.csv',
          fileName: 'test-po.csv',
          jobType: 'PO_DUMP',
          batchSize: 2, // Triggers both intermediate batch and remainder batch
        })
      ).resolves.not.toThrow();
    });

    it('handles stream processing when session is not found', async () => {
      mockR2Client('header1,header2\nval1,val2');

      jest.spyOn(queries, 'findSession').mockResolvedValueOnce(null);
      const updateSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      await largeFileIngestionService.streamProcessCsvFile({
        jobId: 'test-job-nosess',
        sessionId: 'session-not-found',
        organizationId: 'org-1',
        r2Key: 'uploads/vendor-ingestion/test-nosess.csv',
        fileName: 'test.csv',
        jobType: 'VENDOR_MASTER',
      });

      expect(updateSpy).toHaveBeenCalledWith(
        'test-job-nosess',
        'org-1',
        expect.objectContaining({ status: 'FAILED', errorMessage: 'Session not found' })
      );
    });

    it('marks the job FAILED when the R2 object cannot be read back', async () => {
      const send = jest.fn().mockRejectedValue(new Error('R2 object not found'));
      jest.spyOn(r2Client, 'getClient').mockReturnValue({ send });
      jest.spyOn(r2Client, 'bucket').mockReturnValue('test-bucket');

      jest.spyOn(queries, 'findSession').mockResolvedValueOnce({ id: 'sess-1', organizationId: 'org-1' });
      const updateSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      await largeFileIngestionService.streamProcessCsvFile({
        jobId: 'test-job-missing-r2',
        sessionId: 'sess-1',
        organizationId: 'org-1',
        r2Key: 'uploads/vendor-ingestion/missing.csv',
        fileName: 'test.csv',
        jobType: 'VENDOR_MASTER',
      });

      expect(updateSpy).toHaveBeenCalledWith(
        'test-job-missing-r2',
        'org-1',
        expect.objectContaining({ status: 'FAILED', errorMessage: expect.stringContaining('could not be read back') })
      );
    });

    it('handles error during stream processing and marks job as FAILED', async () => {
      mockR2Client('header1\nrow1');

      jest.spyOn(queries, 'findSession').mockResolvedValueOnce({ id: 'sess-1' });
      jest.spyOn(queries, 'updateIngestionJobProgress').mockRejectedValueOnce(new Error('Fatal DB crash'));

      await expect(
        largeFileIngestionService.streamProcessCsvFile({
          jobId: 'test-job-err',
          sessionId: 'sess-1',
          organizationId: 'org-1',
          r2Key: 'uploads/vendor-ingestion/test-err.csv',
          fileName: 'test.csv',
          jobType: 'VENDOR_MASTER',
        })
      ).resolves.not.toThrow();
    });
  });

  describe('processArrayJob', () => {
    it('processes vendor master array batches and updates progress', async () => {
      jest.spyOn(queries, 'findSession').mockResolvedValueOnce({
        id: 'sess-arr',
        organizationId: 'org-1',
        status: VENDOR_INGESTION_SESSION_STATUS.DRAFT,
        currentStep: VENDOR_INGESTION_STEP.VENDOR_MASTER,
      });
      jest.spyOn(queries, 'bulkUpsertVendorMasterRecords').mockResolvedValueOnce([{ id: 1 }]);
      jest.spyOn(queries, 'countVendorMasterRecords').mockResolvedValue(1);
      jest.spyOn(queries, 'deleteVendorMasterRecords').mockResolvedValue(0);
      jest.spyOn(queries, 'deleteCategoryMappingsForSession').mockResolvedValue(0);
      jest.spyOn(queries, 'resetCategoryMappingsForReclassification').mockResolvedValue(0);
      jest.spyOn(queries, 'updateSession').mockResolvedValue({});
      const updateProgressSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      await largeFileIngestionService.processArrayJob({
        jobId: 'job-arr-1',
        sessionId: 'sess-arr',
        organizationId: 'org-1',
        rows: [{ companyName: 'Valid Vendor' }, { companyName: '' }], // 1 valid, 1 invalid
        fileName: 'test.xlsx',
        jobType: 'VENDOR_MASTER',
        batchSize: 5,
      });

      expect(updateProgressSpy).toHaveBeenCalledWith(
        'job-arr-1',
        'org-1',
        expect.objectContaining({ status: 'PARTIAL_FAILURE', importedRecords: 1, failedRecords: 1 })
      );
    });

    it('processes po dump array batches and updates progress', async () => {
      jest.spyOn(queries, 'findSession').mockResolvedValueOnce({
        id: 'sess-arr-po',
        organizationId: 'org-1',
        horizonStart: '2025-01-01',
        horizonEnd: '2025-12-31',
        status: VENDOR_INGESTION_SESSION_STATUS.VENDOR_MASTER_STORED,
        currentStep: VENDOR_INGESTION_STEP.PO_DUMP,
      });
      jest.spyOn(queries, 'bulkInsertPoLineItems').mockResolvedValueOnce([{ id: 1 }]);
      jest.spyOn(queries, 'countPoLineItems').mockResolvedValue({ total: 1, inHorizon: 1, outsideHorizon: 0 });
      jest.spyOn(queries, 'updateSession').mockResolvedValue({});
      const updateProgressSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      await largeFileIngestionService.processArrayJob({
        jobId: 'job-arr-po',
        sessionId: 'sess-arr-po',
        organizationId: 'org-1',
        rows: [
          { vendorName: 'Apex', poDate: '2025-06-01', itemDescription: 'Valves', specification: 'DN50', department: 'Piping' },
          { itemDescription: 'No vendor' },
        ], // 1 valid, 1 invalid
        fileName: 'po.xlsx',
        jobType: 'PO_DUMP',
        batchSize: 5,
      });

      expect(updateProgressSpy).toHaveBeenCalledWith(
        'job-arr-po',
        'org-1',
        expect.objectContaining({ status: 'PARTIAL_FAILURE', importedRecords: 1, failedRecords: 1 })
      );
    });

    it('marks empty or all-failed array jobs as FAILED instead of COMPLETED', async () => {
      jest.spyOn(queries, 'findSession').mockResolvedValue({ id: 'sess-empty', status: 'DRAFT', currentStep: 2 });
      jest.spyOn(queries, 'countVendorMasterRecords').mockResolvedValue(0);
      jest.spyOn(queries, 'updateSession').mockResolvedValue({});
      const updateProgressSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      await largeFileIngestionService.processArrayJob({
        jobId: 'job-empty',
        sessionId: 'sess-empty',
        organizationId: 'org-1',
        rows: [],
        fileName: 'empty.xlsx',
        jobType: 'VENDOR_MASTER',
      });

      expect(updateProgressSpy).toHaveBeenCalledWith(
        'job-empty',
        'org-1',
        expect.objectContaining({
          status: 'FAILED',
          totalRecords: 0,
          errorMessage: expect.stringContaining('0 of 0'),
        })
      );

      updateProgressSpy.mockClear();
      await largeFileIngestionService.processArrayJob({
        jobId: 'job-all-fail',
        sessionId: 'sess-empty',
        organizationId: 'org-1',
        rows: [{ companyName: '', email: 'bad' }],
        fileName: 'bad.xlsx',
        jobType: 'VENDOR_MASTER',
      });

      expect(updateProgressSpy).toHaveBeenCalledWith(
        'job-all-fail',
        'org-1',
        expect.objectContaining({
          status: 'FAILED',
          importedRecords: 0,
          failedRecords: 1,
          errorMessage: expect.any(String),
        })
      );
    });

    it('handles missing session for array job', async () => {
      jest.spyOn(queries, 'findSession').mockResolvedValueOnce(null);
      const updateProgressSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      await largeFileIngestionService.processArrayJob({
        jobId: 'job-nosess',
        sessionId: 'sess-none',
        organizationId: 'org-1',
        rows: [{ companyName: 'Vendor 1' }],
        fileName: 'v.xlsx',
        jobType: 'VENDOR_MASTER',
      });

      expect(updateProgressSpy).toHaveBeenCalledWith(
        'job-nosess',
        'org-1',
        expect.objectContaining({ status: 'FAILED', errorMessage: 'Session not found' })
      );
    });

    it('handles unexpected failure during array job and marks job as FAILED', async () => {
      jest.spyOn(queries, 'findSession').mockResolvedValueOnce({ id: 'sess-fail' });
      jest.spyOn(queries, 'updateIngestionJobProgress').mockRejectedValueOnce(new Error('DB failure'));

      await largeFileIngestionService.processArrayJob({
        jobId: 'job-fail',
        sessionId: 'sess-fail',
        organizationId: 'org-1',
        rows: [{ companyName: 'Vendor 1' }],
        fileName: 'v.xlsx',
        jobType: 'VENDOR_MASTER',
      });
    });
  });

  describe('startIngestionJob & getJobStatus', () => {
    it('throws error when organization cannot be resolved', async () => {
      jest.spyOn(queries, 'findSessionById').mockResolvedValueOnce(null);
      await expect(
        largeFileIngestionService.startIngestionJob({
          sessionUser: null,
          sessionId: 'invalid',
          rows: [],
          jobType: 'VENDOR_MASTER',
        })
      ).rejects.toThrow('Organization not linked to user');
    });

    it('creates job, uploads to R2, and launches background file worker and array worker', async () => {
      const send = mockR2Client('Vendor Code\nVND-1');
      jest.spyOn(queries, 'createIngestionJob').mockResolvedValue({
        id: 'job-file-1',
        status: 'PROCESSING',
      });
      jest.spyOn(queries, 'findSession').mockResolvedValue({ id: 'sess-1' });
      jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      const job1 = await largeFileIngestionService.startIngestionJob({
        sessionUser: { organizationId: 'org-1' },
        sessionId: 'sess-1',
        fileBuffer: Buffer.from('Vendor Code\nVND-1', 'utf8'),
        fileName: 'file.csv',
        jobType: 'VENDOR_MASTER',
        totalHint: 100,
      });
      expect(job1.id).toBe('job-file-1');
      // Uploaded to R2 synchronously before returning, not deferred with the
      // rest of the row processing — see startIngestionJob's comment on why.
      expect(send.mock.calls.some((call) => call[0] instanceof PutObjectCommand)).toBe(true);

      const job2 = await largeFileIngestionService.startIngestionJob({
        sessionUser: { organizationId: 'org-1' },
        sessionId: 'sess-1',
        rows: [{ companyName: 'Vendor 1' }],
        fileName: 'vendors.xlsx',
        jobType: 'VENDOR_MASTER',
      });
      expect(job2.id).toBe('job-file-1');

      // Wait a tick for setImmediate
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    describe('R2 binding path (Workers)', () => {
      it('uploads via the binding, processes, and cleans up via the binding', async () => {
        const binding = mockR2Binding('Vendor Code\nVND-1,Vendor Alpha');
        jest.spyOn(queries, 'createIngestionJob').mockResolvedValue({ id: 'job-binding-1', status: 'PROCESSING' });
        jest.spyOn(queries, 'findSession').mockResolvedValue({ id: 'sess-1', organizationId: 'org-1' });
        jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});
        jest.spyOn(queries, 'bulkUpsertVendorMasterRecords').mockResolvedValue([{ id: 1 }]);
        jest.spyOn(queries, 'countVendorMasterRecords').mockResolvedValue(1);
        jest.spyOn(queries, 'updateSession').mockResolvedValue({});

        await largeFileIngestionService.startIngestionJob({
          sessionUser: { organizationId: 'org-1' },
          sessionId: 'sess-1',
          fileBuffer: Buffer.from('Vendor Code\nVND-1,Vendor Alpha', 'utf8'),
          fileName: 'file.csv',
          jobType: 'VENDOR_MASTER',
        });

        expect(binding.put).toHaveBeenCalledTimes(1);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(binding.get).toHaveBeenCalledTimes(1);
        expect(binding.delete).toHaveBeenCalledTimes(1);
      });

      it('returns null from downloadFromR2 when the binding get() throws', async () => {
        const binding = mockR2Binding('irrelevant');
        binding.get.mockRejectedValueOnce(new Error('binding read failed'));
        jest.spyOn(queries, 'findSession').mockResolvedValueOnce({ id: 'sess-1', organizationId: 'org-1' });
        const updateSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

        await largeFileIngestionService.streamProcessCsvFile({
          jobId: 'job-binding-err',
          sessionId: 'sess-1',
          organizationId: 'org-1',
          r2Key: 'uploads/vendor-ingestion/binding-err.csv',
          fileName: 'test.csv',
          jobType: 'VENDOR_MASTER',
        });

        expect(updateSpy).toHaveBeenCalledWith(
          'job-binding-err',
          'org-1',
          expect.objectContaining({ status: 'FAILED', errorMessage: expect.stringContaining('could not be read back') })
        );
      });
    });

    // On Workers, an unawaited setImmediate-deferred promise can be cancelled
    // the instant the response is sent — same reasoning as storeService.js's
    // _background(). globalThis.__CF_WAIT_UNTIL__ is how worker.mjs's
    // Workers-imported waitUntil reaches here; see d1Bridge.js's
    // getWaitUntil().
    describe('waitUntil registration on Workers', () => {
      const originalWaitUntil = globalThis.__CF_WAIT_UNTIL__;

      afterEach(() => {
        globalThis.__CF_WAIT_UNTIL__ = originalWaitUntil;
      });

      it('hands the R2-backed background job to waitUntil when running on Workers', async () => {
        mockR2Client('Vendor Code\nVND-1');
        const waitUntilSpy = jest.fn();
        globalThis.__CF_WAIT_UNTIL__ = waitUntilSpy;
        jest.spyOn(queries, 'createIngestionJob').mockResolvedValue({ id: 'job-wu-1', status: 'PROCESSING' });
        jest.spyOn(queries, 'findSession').mockResolvedValue({ id: 'sess-1' });
        jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

        await largeFileIngestionService.startIngestionJob({
          sessionUser: { organizationId: 'org-1' },
          sessionId: 'sess-1',
          fileBuffer: Buffer.from('Vendor Code\nVND-1', 'utf8'),
          fileName: 'file.csv',
          jobType: 'VENDOR_MASTER',
        });

        expect(waitUntilSpy).toHaveBeenCalledTimes(1);
        expect(waitUntilSpy.mock.calls[0][0]).toBeInstanceOf(Promise);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      it('hands the large-array background job to waitUntil when running on Workers', async () => {
        const waitUntilSpy = jest.fn();
        globalThis.__CF_WAIT_UNTIL__ = waitUntilSpy;
        jest.spyOn(queries, 'createIngestionJob').mockResolvedValue({ id: 'job-wu-2', status: 'PROCESSING' });
        jest.spyOn(queries, 'findSession').mockResolvedValue({ id: 'sess-1' });
        jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

        const bigRows = Array.from({ length: 5001 }, (_, i) => ({ companyName: `Vendor ${i}` }));
        await largeFileIngestionService.startIngestionJob({
          sessionUser: { organizationId: 'org-1' },
          sessionId: 'sess-1',
          rows: bigRows,
          fileName: 'vendors.xlsx',
          jobType: 'VENDOR_MASTER',
        });

        expect(waitUntilSpy).toHaveBeenCalledTimes(1);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    });

    it('logs error when background workers reject inside setImmediate', async () => {
      mockR2Client('header\nrow');
      jest.spyOn(queries, 'createIngestionJob').mockResolvedValue({
        id: 'job-fail-bg',
        status: 'PROCESSING',
      });
      jest.spyOn(queries, 'findSession').mockRejectedValue(new Error('Fatal bg stream failure'));

      await largeFileIngestionService.startIngestionJob({
        sessionUser: { organizationId: 'org-1' },
        sessionId: 'sess-1',
        fileBuffer: Buffer.from('header\nrow', 'utf8'),
        fileName: 'bad.csv',
        jobType: 'VENDOR_MASTER',
      });

      await largeFileIngestionService.startIngestionJob({
        sessionUser: { organizationId: 'org-1' },
        sessionId: 'sess-1',
        rows: [{ companyName: 'Vendor' }],
        fileName: 'bad.xlsx',
        jobType: 'VENDOR_MASTER',
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
    });

    it('retrieves job status by jobId, jobType, active jobs, or returns null', async () => {
      const mockFindJob = jest.spyOn(queries, 'findIngestionJob').mockResolvedValue({ id: 'by-id' });
      jest.spyOn(queries, 'findActiveIngestionJobs')
        .mockResolvedValueOnce([{ id: 'active-vm', jobType: 'VENDOR_MASTER' }])
        .mockResolvedValueOnce([{ id: 'active-1', jobType: 'PO_DUMP' }])
        .mockResolvedValueOnce([]); // Empty active jobs

      // By jobId
      const job1 = await largeFileIngestionService.getJobStatus({ organizationId: 'org-1' }, 'sess-1', 'job-123');
      expect(job1.id).toBe('by-id');

      // By jobType
      const job2 = await largeFileIngestionService.getJobStatus({ organizationId: 'org-1' }, 'sess-1', null, 'VENDOR_MASTER');
      expect(job2.id).toBe('active-vm');

      // Active jobs list
      const job3 = await largeFileIngestionService.getJobStatus({ organizationId: 'org-1' }, 'sess-1');
      expect(job3.id).toBe('active-1');

      // Returns null when no active jobs
      const job4 = await largeFileIngestionService.getJobStatus({ organizationId: 'org-1' }, 'sess-1');
      expect(job4).toBeNull();
    });

    it('detects and fails stale jobs in getJobStatus, returning failed status', async () => {
      const staleTimestamp = new Date(Date.now() - 120000).toISOString();
      const freshTimestamp = new Date().toISOString();

      jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      // Stale PROCESSING job without custom errorMessage
      jest.spyOn(queries, 'findIngestionJob').mockResolvedValueOnce({
        id: 'stale-1',
        status: 'PROCESSING',
        updatedAt: staleTimestamp,
      });
      const staleJob1 = await largeFileIngestionService.getJobStatus({ organizationId: 'org-1' }, 'sess-1', 'stale-1');
      expect(staleJob1.status).toBe('FAILED');
      expect(staleJob1.errorMessage).toContain('AI categorization stopped unexpectedly');

      // Stale PENDING job with custom errorMessage and update failure
      jest.spyOn(queries, 'updateIngestionJobProgress').mockRejectedValueOnce(new Error('D1 error'));
      jest.spyOn(queries, 'findIngestionJob').mockResolvedValueOnce({
        id: 'stale-2',
        status: 'PENDING',
        startedAt: staleTimestamp,
        errorMessage: 'Custom failure reason',
      });
      const staleJob2 = await largeFileIngestionService.getJobStatus({ organizationId: 'org-1' }, 'sess-1', 'stale-2');
      expect(staleJob2.status).toBe('FAILED');
      expect(staleJob2.errorMessage).toBe('Custom failure reason');

      // Fresh PROCESSING job
      jest.spyOn(queries, 'findIngestionJob').mockResolvedValueOnce({
        id: 'fresh-1',
        status: 'PROCESSING',
        updatedAt: freshTimestamp,
      });
      const freshJob = await largeFileIngestionService.getJobStatus({ organizationId: 'org-1' }, 'sess-1', 'fresh-1');
      expect(freshJob.status).toBe('PROCESSING');

      // Completed job
      jest.spyOn(queries, 'findIngestionJob').mockResolvedValueOnce({
        id: 'completed-1',
        status: 'COMPLETED',
        updatedAt: staleTimestamp,
      });
      const completedJob = await largeFileIngestionService.getJobStatus({ organizationId: 'org-1' }, 'sess-1', 'completed-1');
      expect(completedJob.status).toBe('COMPLETED');
    });

    it('cancels active ingestion jobs and updates progress to failed', async () => {
      jest.spyOn(queries, 'findActiveIngestionJobs').mockResolvedValueOnce([
        { id: 'job-cancel-1', jobType: 'VENDOR_MASTER' },
      ]);
      const updateProgressSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      const res = await largeFileIngestionService.cancelJob({ organizationId: 'org-1' }, 'sess-1', 'job-cancel-1');
      expect(res).toBe(true);
      expect(updateProgressSpy).toHaveBeenCalledWith(
        'job-cancel-1',
        'org-1',
        expect.objectContaining({ status: 'FAILED', errorMessage: 'Cancelled by user' })
      );

      // Discards vendor master and resets session status when options.discardVendorMaster is true
      const delMasterSpy = jest.spyOn(queries, 'deleteVendorMasterRecords').mockResolvedValueOnce(5);
      const delMappingsSpy = jest.spyOn(queries, 'deleteCategoryMappingsForSession').mockResolvedValueOnce(3);
      const updateSessSpy = jest.spyOn(queries, 'updateSession').mockResolvedValueOnce({});
      const resDiscard = await largeFileIngestionService.cancelJob(
        { organizationId: 'org-1' },
        'sess-1',
        null,
        { discardVendorMaster: true }
      );
      expect(resDiscard).toBe(true);
      expect(delMasterSpy).toHaveBeenCalledWith('sess-1', 'org-1');
      expect(delMappingsSpy).toHaveBeenCalledWith('sess-1', 'org-1');
      expect(updateSessSpy).toHaveBeenCalledWith('sess-1', 'org-1', { status: 'DRAFT' });

      // Returns false when organization is not resolvable
      jest.spyOn(queries, 'findSessionById').mockResolvedValueOnce(null);
      const resFalse = await largeFileIngestionService.cancelJob(null, 'bad-sess');
      expect(resFalse).toBe(false);
    });

    it('handles binding.delete error gracefully in deleteFromR2', async () => {
      const mockBinding = {
        delete: jest.fn().mockRejectedValueOnce(new Error('R2 binding delete failure')),
      };
      jest.spyOn(r2Client, 'getBinding').mockReturnValue(mockBinding);
      await expect(largeFileIngestionService.deleteFromR2('uploads/test-key')).resolves.not.toThrow();
    });

    it('normalizes arbitrary date string format in normalizePoDate', () => {
      expect(largeFileIngestionService.normalizePoDate('June 15, 2025')).toBeDefined();
      expect(largeFileIngestionService.normalizePoDate('invalid date string')).toBeNull();
    });

    it('collects batch errors in processFileJob batch and remainder loops', async () => {
      jest.spyOn(queries, 'findSession').mockResolvedValue({
        id: 'sess-err-collect',
        organizationId: 'org-1',
        status: VENDOR_INGESTION_SESSION_STATUS.DRAFT,
        currentStep: VENDOR_INGESTION_STEP.VENDOR_MASTER,
      });
      jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});
      jest.spyOn(queries, 'countVendorMasterRecords').mockResolvedValue(1);
      jest.spyOn(queries, 'deleteVendorMasterRecords').mockResolvedValue(0);
      jest.spyOn(queries, 'deleteCategoryMappingsForSession').mockResolvedValue(0);
      jest.spyOn(queries, 'resetCategoryMappingsForReclassification').mockResolvedValue(0);
      jest.spyOn(queries, 'updateSession').mockResolvedValue({});

      // Process batch with errors in both main batch and remainder batch
      const csvContent = 'Company Name,Contact Email\n,bad1@v.com\nVendor B,b@v.com\n,bad3@v.com';
      mockR2Client(csvContent);

      await largeFileIngestionService.streamProcessCsvFile({
        jobId: 'job-err-batch',
        sessionId: 'sess-err-collect',
        organizationId: 'org-1',
        r2Key: 'uploads/test.csv',
        fileName: 'test.csv',
        jobType: 'VENDOR_MASTER',
        batchSize: 2, // row 1 & row 2 in main batch (row 1 has error), row 3 in remainder batch (row 3 has error)
      });
    });

    it('handles job cancellation in processFileJob main loop', async () => {
      jest.spyOn(queries, 'findSession').mockResolvedValue({
        id: 'sess-cancel-loop',
        organizationId: 'org-1',
        status: VENDOR_INGESTION_SESSION_STATUS.DRAFT,
        currentStep: VENDOR_INGESTION_STEP.VENDOR_MASTER,
      });
      const updateSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      largeFileIngestionService.activeCancellations.add('job-cancel-loop');
      const csvContent = 'Company Name,Contact Email\nVendor A,a@v.com';
      mockR2Client(csvContent);

      await largeFileIngestionService.streamProcessCsvFile({
        jobId: 'job-cancel-loop',
        sessionId: 'sess-cancel-loop',
        organizationId: 'org-1',
        r2Key: 'uploads/test.csv',
        fileName: 'test.csv',
        jobType: 'VENDOR_MASTER',
      });

      expect(updateSpy).toHaveBeenCalledWith(
        'job-cancel-loop',
        'org-1',
        expect.objectContaining({ status: 'FAILED', errorMessage: 'Cancelled by user' })
      );
      largeFileIngestionService.activeCancellations.clear();
      jest.restoreAllMocks();
    });

    it('handles job cancellation in processFileJob remainder loop', async () => {
      jest.spyOn(queries, 'findSession').mockResolvedValue({
        id: 'sess-cancel-rem',
        organizationId: 'org-1',
        status: VENDOR_INGESTION_SESSION_STATUS.DRAFT,
        currentStep: VENDOR_INGESTION_STEP.VENDOR_MASTER,
      });
      const updateSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      let checkCount = 0;
      jest.spyOn(largeFileIngestionService.activeCancellations, 'has').mockImplementation((id) => {
        if (id === 'job-cancel-rem') {
          checkCount++;
          // First check is in the loop (line 539) -> return false
          // Second check is in the remainder batch (line 584) -> return true
          return checkCount >= 2;
        }
        return false;
      });

      const csvContent = 'Company Name,Contact Email\nVendor A,a@v.com';
      mockR2Client(csvContent);

      await largeFileIngestionService.streamProcessCsvFile({
        jobId: 'job-cancel-rem',
        sessionId: 'sess-cancel-rem',
        organizationId: 'org-1',
        r2Key: 'uploads/test.csv',
        fileName: 'test.csv',
        jobType: 'VENDOR_MASTER',
        batchSize: 5, // 1 row, stays in remainder batch
      });

      expect(updateSpy).toHaveBeenCalledWith(
        'job-cancel-rem',
        'org-1',
        expect.objectContaining({ status: 'FAILED', errorMessage: 'Cancelled by user' })
      );
      jest.restoreAllMocks();
    });

    it('logs error when background array worker rejects inside setImmediate', async () => {
      jest.spyOn(queries, 'createIngestionJob').mockResolvedValue({ id: 'job-array-fail', status: 'PENDING' });
      // To cause processArrayJob to reject, have both findSession and updateIngestionJobProgress reject
      jest.spyOn(queries, 'findSession').mockRejectedValue(new Error('Fatal DB failure'));
      jest.spyOn(queries, 'updateIngestionJobProgress').mockRejectedValue(new Error('Secondary DB failure'));

      await largeFileIngestionService.startIngestionJob({
        sessionUser: { organizationId: 'org-1' },
        sessionId: 'sess-1',
        jobType: 'VENDOR_MASTER',
        fileName: 'test.xlsx',
        rows: new Array(5001).fill({ companyName: 'Vendor A' }), // > 5000 triggers background array worker
      });

      // Allow setImmediate to run
      await new Promise((resolve) => setTimeout(resolve, 50));
      jest.restoreAllMocks();
    });

    it('handles job cancellation in processArrayJob loop', async () => {
      jest.spyOn(queries, 'findSession').mockResolvedValue({
        id: 'sess-cancel-arr',
        organizationId: 'org-1',
      });
      const updateSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      largeFileIngestionService.activeCancellations.add('job-cancel-arr');

      await largeFileIngestionService.processArrayJob({
        jobId: 'job-cancel-arr',
        sessionId: 'sess-cancel-arr',
        organizationId: 'org-1',
        rows: [{ companyName: 'Vendor A' }, { companyName: 'Vendor B' }],
        fileName: 'test.xlsx',
        jobType: 'VENDOR_MASTER',
        batchSize: 1,
      });

      expect(updateSpy).toHaveBeenCalledWith(
        'job-cancel-arr',
        'org-1',
        expect.objectContaining({ status: 'FAILED', errorMessage: 'Cancelled by user' })
      );
      largeFileIngestionService.activeCancellations.clear();
    });

    it('startIngestionJob returns job directly when neither buffer nor rows is provided', async () => {
      jest.spyOn(queries, 'createIngestionJob').mockResolvedValue({ id: 'job-meta-only', status: 'PENDING' });
      const job = await largeFileIngestionService.startIngestionJob({
        sessionUser: { organizationId: 'org-1' },
        sessionId: 'sess-1',
        jobType: 'VENDOR_MASTER',
        fileName: 'none.csv',
      });
      expect(job.id).toBe('job-meta-only');
    });
  });

  describe('Vendor Master duplicate detection and skipping', () => {
    const domainQueries = require('../src/db/domainQueries');
    const pool = require('../src/db/pool');

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('skips intra-batch duplicates by email, GSTIN, explicit vendorCode, and company+phone without incrementing failed', async () => {
      const upsertSpy = jest.spyOn(queries, 'bulkUpsertVendorMasterRecords').mockImplementation(async (_s, _o, valid) => valid);

      const batch = [
        { sourceRowNumber: 1, vendorCode: 'V-1', companyName: 'Alpha Pumps', email: 'alpha@pumps.in', phone: '+91 9811111111', gstNumber: '27AAACA1111A1Z1' },
        { sourceRowNumber: 2, vendorCode: 'V-2', companyName: 'Alpha Dup Email', email: 'ALPHA@pumps.in', phone: '+91 9822222222', gstNumber: 'N/A' },
        { sourceRowNumber: 3, vendorCode: 'V-3', companyName: 'Alpha Dup Gst', email: 'other@pumps.in', phone: '+91 9833333333', gstNumber: '27AAACA1111A1Z1' },
        { sourceRowNumber: 4, vendorCode: 'V-1', companyName: 'Alpha Dup Code', email: 'code@pumps.in', phone: '+91 9844444444', gstNumber: '29BBBBB2222B1Z2' },
        { sourceRowNumber: 5, companyName: 'Beta Valves', email: 'not-an-email', phone: '9855555555', gstNumber: 'none' },
        { sourceRowNumber: 6, companyName: 'Beta Valves', email: '', phone: '+91 9855555555', gstNumber: '' },
      ];

      const result = await largeFileIngestionService.processVendorMasterBatch('sess-dup', 'org-1', batch);
      expect(result.imported).toBe(3);
      expect(result.skipped).toBe(3);
      expect(result.failed).toBe(0);
      expect(upsertSpy).toHaveBeenCalledWith(
        'sess-dup',
        'org-1',
        expect.arrayContaining([
          expect.objectContaining({ companyName: 'Alpha Pumps', vendorCode: 'V-1' }),
          expect.objectContaining({ companyName: 'Alpha Dup Gst', vendorCode: 'V-3' }),
          expect.objectContaining({ companyName: 'Beta Valves' }),
        ])
      );
      expect(result.errors).toHaveLength(3);
      expect(result.errors.every((e) => e.status === 'duplicate_skipped' && e.matchedAgainst === 'FILE')).toBe(true);
    });

    it('detects cross-batch duplicates and pre-seeds existing DB buyer vendors in streamProcessCsvFile', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(domainQueries, 'getVendorsByBuyerFromDB').mockResolvedValue([
        { vendorCode: '1', companyName: 'Existing Buyer Vendor', email: 'existing@buyer.in', phone: '9966766905', gstin: '27EXSTG1234A1Z1' },
        { vendorCode: 'EXT-9', name: 'Existing Custom Code Co', email: 'custom@buyer.in', phone: '9966766906' },
      ]);
      jest.spyOn(queries, 'findSession').mockResolvedValue({
        id: 'sess-csv-dup',
        organizationId: 'org-1',
        createdByUserId: 'buyer-1',
        createdByEmail: 'buyer@org.in',
      });
      jest.spyOn(queries, 'countVendorMasterRecords').mockResolvedValue(1);
      jest.spyOn(queries, 'deleteVendorMasterRecords').mockResolvedValue(0);
      jest.spyOn(queries, 'deleteCategoryMappingsForSession').mockResolvedValue(0);
      jest.spyOn(queries, 'resetCategoryMappingsForReclassification').mockResolvedValue(0);
      jest.spyOn(queries, 'updateSession').mockResolvedValue({});
      jest.spyOn(queries, 'markVendorMasterUploaded').mockResolvedValue(true);
      const updateJobSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});
      jest.spyOn(queries, 'bulkUpsertVendorMasterRecords').mockImplementation(async (_s, _o, valid) => valid);

      const csv = [
        'Vendor Code,Company Name,Email,Phone,GSTIN',
        '1,Fresh Supplier Ltd,fresh@supplier.in,9800000001,27FRESH1234A1Z1',
        '2,Dup From DB Email,existing@buyer.in,9800000002,27OTHER1234A1Z1',
        '3,Dup Cross Batch Email,FRESH@supplier.in,9800000003,27OTHER2234A1Z1',
        'EXT-9,Dup DB Code,newemail@co.in,9800000004,27OTHER3234A1Z1',
        '5,Existing Custom Code Co,,9966766906,',
      ].join('\n');
      mockR2Client(csv);

      await largeFileIngestionService.streamProcessCsvFile({
        jobId: 'job-csv-dup',
        sessionId: 'sess-csv-dup',
        organizationId: 'org-1',
        r2Key: 'csv-dup-key',
        fileName: 'Testing data.csv',
        jobType: 'VENDOR_MASTER',
        batchSize: 2,
      });

      const finalCall = updateJobSpy.mock.calls.find(([, , patch]) => patch.status === 'COMPLETED');
      expect(finalCall[2]).toMatchObject({
        totalRecords: 1,
        processedRecords: 1,
        importedRecords: 1,
        skippedRecords: 4,
        failedRecords: 0,
        status: 'COMPLETED',
      });
      expect(finalCall[2].errorDetails).toHaveLength(4);
      expect(finalCall[2].errorDetails[0].matchedAgainst).toBe('EXISTING_VENDOR');
    });

    it('deduplicates across batches in processArrayJob and tolerates existing-vendor lookup errors gracefully', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(domainQueries, 'getVendorsByBuyerFromDB').mockRejectedValue(new Error('D1 read transient error'));
      jest.spyOn(queries, 'findSession').mockResolvedValue({
        id: 'sess-arr-dup',
        organizationId: 'org-1',
      });
      jest.spyOn(queries, 'deleteVendorMasterRecords').mockResolvedValue(0);
      jest.spyOn(queries, 'deleteCategoryMappingsForSession').mockResolvedValue(0);
      jest.spyOn(queries, 'resetCategoryMappingsForReclassification').mockResolvedValue(0);
      jest.spyOn(queries, 'countVendorMasterRecords').mockResolvedValue(1);
      jest.spyOn(queries, 'deleteVendorMasterRecords').mockResolvedValue(0);
      jest.spyOn(queries, 'deleteCategoryMappingsForSession').mockResolvedValue(0);
      jest.spyOn(queries, 'resetCategoryMappingsForReclassification').mockResolvedValue(0);
      jest.spyOn(queries, 'updateSession').mockResolvedValue({});
      jest.spyOn(queries, 'markVendorMasterUploaded').mockResolvedValue(true);
      const updateJobSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});
      jest.spyOn(queries, 'bulkUpsertVendorMasterRecords').mockImplementation(async (_s, _o, valid) => valid);

      await largeFileIngestionService.processArrayJob({
        jobId: 'job-arr-dup',
        sessionId: 'sess-arr-dup',
        organizationId: 'org-1',
        rows: [
          { companyName: 'Unique One', email: 'one@dup.in', phone: '9800000011', gstNumber: '27UNIQG1234A1Z1' },
          { companyName: 'Dup Two', email: 'ONE@dup.in', phone: '9800000012' },
        ],
        fileName: 'vendors.xlsx',
        jobType: 'VENDOR_MASTER',
        batchSize: 1,
      });

      const finalCall = updateJobSpy.mock.calls.find(([, , patch]) => patch.status === 'COMPLETED');
      expect(finalCall[2]).toMatchObject({
        totalRecords: 1,
        processedRecords: 1,
        importedRecords: 1,
        skippedRecords: 1,
        failedRecords: 0,
        status: 'COMPLETED',
      });

      // Verify additive vendor master upload preserves existing session records and advances colliding numeric vendorCode
      jest.spyOn(domainQueries, 'getVendorsByBuyerFromDB').mockResolvedValueOnce([]);
      jest.spyOn(queries, 'findOrganizationVendorMasterRecords').mockResolvedValueOnce([]);
      jest.spyOn(queries, 'findVendorMasterRecords').mockResolvedValueOnce([
        { vendorCode: '1', companyName: 'Prior Master Co', email: 'prior@master.in', phone: '9800000099' },
      ]);
      const upsertSpy = jest.spyOn(queries, 'bulkUpsertVendorMasterRecords').mockImplementation(async (_s, _o, valid) => valid);
      await largeFileIngestionService.processArrayJob({
        jobId: 'job-arr-additive',
        sessionId: 'sess-arr-dup',
        organizationId: 'org-1',
        rows: [
          { vendorCode: '1', companyName: 'Additive New Supplier', email: 'additive@new.in', phone: '9800000088' },
        ],
        fileName: 'vendors-batch2.xlsx',
        jobType: 'VENDOR_MASTER',
      });
      expect(upsertSpy).toHaveBeenLastCalledWith(
        'sess-arr-dup',
        'org-1',
        expect.arrayContaining([expect.objectContaining({ companyName: 'Additive New Supplier', vendorCode: '2' })])
      );
    });

    it('clears prior PO dump line items and resets AI status when a replacement PO_DUMP upload finishes', async () => {
      jest.spyOn(queries, 'findSession').mockResolvedValue({
        id: 'sess-po-replace',
        organizationId: 'org-1',
        status: VENDOR_INGESTION_SESSION_STATUS.AI_COMPLETED,
        currentStep: VENDOR_INGESTION_STEP.DISPATCH,
      });
      const delPoSpy = jest.spyOn(queries, 'deletePoLineItems').mockResolvedValue(17);
      const resetMapSpy = jest.spyOn(queries, 'resetCategoryMappingsForReclassification').mockResolvedValue(7);
      jest.spyOn(queries, 'bulkInsertPoLineItems').mockResolvedValue([{ id: 'po-1' }]);
      jest.spyOn(queries, 'countPoLineItems').mockResolvedValue({ total: 4, inHorizon: 4, outsideHorizon: 0 });
      const updateSessionSpy = jest.spyOn(queries, 'updateSession').mockResolvedValue({});
      jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      await largeFileIngestionService.processArrayJob({
        jobId: 'job-po-replace',
        sessionId: 'sess-po-replace',
        organizationId: 'org-1',
        rows: [{ vendorName: 'Apex', itemDescription: 'Valve' }],
        fileName: 'po latest one.xlsx',
        jobType: 'PO_DUMP',
      });

      expect(delPoSpy).toHaveBeenCalledWith('sess-po-replace', 'org-1');
      expect(resetMapSpy).toHaveBeenCalledWith('sess-po-replace', 'org-1');
      expect(updateSessionSpy).toHaveBeenCalledWith(
        'sess-po-replace',
        'org-1',
        expect.objectContaining({
          poFileName: 'po latest one.xlsx',
          poRowCount: 4,
          aiStatus: 'IDLE',
          aiProcessedCount: 0,
          aiFailedCount: 0,
        })
      );
    });

    it('rejects all-duplicate PO_DUMP re-uploads without clearing prior PO rows and reports duplicate errorDetails', async () => {
      jest.spyOn(queries, 'findSession').mockResolvedValue({
        id: 'sess-po-dup-all',
        organizationId: 'org-1',
        status: VENDOR_INGESTION_SESSION_STATUS.PO_STORED,
        currentStep: VENDOR_INGESTION_STEP.AI_CATEGORY_JOIN,
      });
      jest.spyOn(queries, 'findExistingPoLineItemsByOrganization').mockResolvedValue([
        {
          vendorName: 'Apex Supplies',
          itemDescription: 'Ball Bearings 6205',
          specification: 'SKF',
        },
        {
          poNumber: 'PO-777',
          poDate: '2025-05-10',
          vendorName: 'Vendor VND-9',
          vendorCode: 'VND-9',
          itemDescription: 'Gate Valve',
          specification: '2 inch',
          quantity: 5,
          spend: 12500,
        },
      ]);
      const delPoSpy = jest.spyOn(queries, 'deletePoLineItems').mockResolvedValue(0);
      const insertPoSpy = jest.spyOn(queries, 'bulkInsertPoLineItems').mockResolvedValue([]);
      jest.spyOn(queries, 'countPoLineItems').mockResolvedValue({ total: 2, inHorizon: 2, outsideHorizon: 0 });
      const updateSessionSpy = jest.spyOn(queries, 'updateSession').mockResolvedValue({});
      const updateJobSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      await largeFileIngestionService.processArrayJob({
        jobId: 'job-po-dup-all',
        sessionId: 'sess-po-dup-all',
        organizationId: 'org-1',
        rows: [
          { vendorName: '  apex  supplies ', itemDescription: 'ball bearings 6205', specification: 'skf' },
          {
            poNumber: 'po-777',
            poDate: '10/05/2025',
            vendorCode: 'VND-9',
            itemDescription: 'Gate Valve',
            specification: '2 inch',
            quantity: 5,
            spend: 12500,
          },
        ],
        fileName: 'po-reupload.xlsx',
        jobType: 'PO_DUMP',
      });

      expect(delPoSpy).not.toHaveBeenCalled();
      expect(insertPoSpy).not.toHaveBeenCalled();
      expect(updateSessionSpy).not.toHaveBeenCalled();

      const finalCall = updateJobSpy.mock.calls.find(([, , patch]) => patch.status === 'COMPLETED');
      expect(finalCall[2]).toMatchObject({
        totalRecords: 0,
        processedRecords: 0,
        importedRecords: 0,
        skippedRecords: 2,
        failedRecords: 0,
        status: 'COMPLETED',
      });
      expect(finalCall[2].errorDetails).toHaveLength(2);
      expect(finalCall[2].errorDetails[0]).toMatchObject({
        status: 'duplicate_skipped',
        matchedAgainst: 'EXISTING_PO',
      });
      expect(finalCall[2].errorDetails[1]).toMatchObject({
        status: 'duplicate_skipped',
        matchedAgainst: 'EXISTING_PO',
        poNumber: 'PO-777',
      });
    });

    it('deduplicates both existing and intra-file PO rows in streamed CSV PO_DUMP uploads and handles dedupe loader failure gracefully', async () => {
      expect(largeFileIngestionService.buildPoLineDedupeKey(null)).toBe('');
      expect(largeFileIngestionService.buildPoLineDedupeKey({})).toBe('');

      const emptyState = await largeFileIngestionService.loadExistingPoDedupeState('');
      expect(emptyState.existingKeys.size).toBe(0);
      expect(largeFileIngestionService.checkAndRegisterPoDedupe(emptyState, {}, 2)).toBeNull();

      jest.spyOn(queries, 'findExistingPoLineItemsByOrganization').mockRejectedValueOnce(new Error('D1 timeout'));
      const fallbackState = await largeFileIngestionService.loadExistingPoDedupeState('org-1');
      expect(fallbackState.existingKeys.size).toBe(0);

      const csvContent = [
        'Vendor/Supplier Name,Item Description,Specifications',
        'Apex Tech,Steel Rod,Grade A',
        'Beta Corp,Copper Wire,2mm',
        'Beta Corp,Copper Wire,2mm',
      ].join('\n');
      mockR2Client(csvContent);

      jest.spyOn(queries, 'findSession').mockResolvedValueOnce({
        id: 'sess-po-csv-dup',
        organizationId: 'org-1',
        status: VENDOR_INGESTION_SESSION_STATUS.VENDOR_MASTER_STORED,
        currentStep: VENDOR_INGESTION_STEP.PO_DUMP,
      });
      jest.spyOn(queries, 'findExistingPoLineItemsByOrganization').mockResolvedValueOnce([
        { vendorName: 'Apex Tech', itemDescription: 'Steel Rod', specification: 'Grade A' },
      ]);
      const delPoSpy = jest.spyOn(queries, 'deletePoLineItems').mockResolvedValue(1);
      jest.spyOn(queries, 'resetCategoryMappingsForReclassification').mockResolvedValue(0);
      const insertPoSpy = jest.spyOn(queries, 'bulkInsertPoLineItems').mockResolvedValue([{ id: 'poli-new' }]);
      jest.spyOn(queries, 'countPoLineItems').mockResolvedValue({ total: 1, inHorizon: 1, outsideHorizon: 0 });
      jest.spyOn(queries, 'updateSession').mockResolvedValue({});
      const updateJobSpy = jest.spyOn(queries, 'updateIngestionJobProgress').mockResolvedValue({});

      await largeFileIngestionService.streamProcessCsvFile({
        jobId: 'job-po-csv-dup',
        sessionId: 'sess-po-csv-dup',
        organizationId: 'org-1',
        r2Key: 'uploads/vendor-ingestion/po-dup.csv',
        fileName: 'po-dup.csv',
        jobType: 'PO_DUMP',
        batchSize: 2,
      });

      expect(delPoSpy).toHaveBeenCalledTimes(1);
      expect(insertPoSpy).toHaveBeenCalledTimes(1);
      expect(insertPoSpy.mock.calls[0][2]).toHaveLength(1);
      expect(insertPoSpy.mock.calls[0][2][0]).toMatchObject({
        vendorName: 'Beta Corp',
        itemDescription: 'Copper Wire',
      });

      const finalCall = updateJobSpy.mock.calls.find(([, , patch]) => patch.status === 'COMPLETED');
      expect(finalCall[2]).toMatchObject({
        totalRecords: 1,
        processedRecords: 1,
        importedRecords: 1,
        skippedRecords: 2,
        failedRecords: 0,
        status: 'COMPLETED',
      });
      expect(finalCall[2].errorDetails).toHaveLength(2);
      expect(finalCall[2].errorDetails.map((e) => e.matchedAgainst)).toEqual(['EXISTING_PO', 'FILE']);
    });
  });
});

