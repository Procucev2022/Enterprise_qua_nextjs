const {
  VALIDATION_SCHEMAS,
  CLIENT_LOG_LIMITS,
  validatePayload,
  EMAIL_REGEX,
  GSTIN_REGEX,
  PHONE_REGEX,
  INDIAN_MOBILE_REGEX,
  INDIAN_MOBILE_MESSAGE,
} = require('../src/config/validationSchemas');

describe('Backend Validation Schemas Unit Tests', () => {
  test('validates category update recipient data and optional idempotency keys', () => {
    const schema = VALIDATION_SCHEMAS.requestVendorCategoryUpdate;
    expect(validatePayload(schema, { vendorEmail: 'vendor@example.test' }).isValid).toBe(true);
    expect(EMAIL_REGEX.test('http://www.google.co.in/maps/@17.0380803,82.1494328,885a')).toBe(false);
    expect(validatePayload(schema, { vendorEmail: 'http://www.google.co.in/maps/@17.0380803,82.1494328,885a' }).isValid).toBe(false);
    expect(validatePayload(schema, {
      vendorEmail: 'vendor@example.test',
      idempotencyKey: '9a1e9b1a-18d7-4ab3-8ea0-4a00418df17f',
    }).isValid).toBe(true);
    expect(validatePayload(schema, { vendorEmail: 'invalid' }).errors.vendorEmail).toMatch(/valid vendor email/);
    expect(validatePayload(schema, {
      vendorEmail: 'vendor@example.test',
      idempotencyKey: 'not-a-uuid',
    }).errors.idempotencyKey).toMatch(/UUID/);
  });

  test('takes the approver list from APPROVER_CONFIG and does not validate an initiator name', () => {
    const { CREDIT_APPROVAL_APPROVERS } = require('../src/config/constants');
    const schema = VALIDATION_SCHEMAS.buyerCreditApprovalRequest;
    expect(schema.approverName.enum).toEqual(CREDIT_APPROVAL_APPROVERS);
    expect(VALIDATION_SCHEMAS.approvalAction.approverName.enum).toEqual(CREDIT_APPROVAL_APPROVERS);
    expect(schema.initiatorName).toBeUndefined();

    const unlisted = validatePayload(schema, { amount: 5, approverName: 'Unlisted Approver' });
    expect(unlisted.isValid).toBe(false);
    expect(unlisted.errors.approverName).toMatch(/must be one of: Srinu Sir, (?:Rao Sir, )?Sudheer Sir/);
  });

  test('validates optional credit approval request idempotency UUIDs', () => {
    const request = {
      amount: 5,
      approverName: 'Srinu Sir',
    };
    expect(validatePayload(VALIDATION_SCHEMAS.buyerCreditApprovalRequest, request).isValid).toBe(true);
    expect(validatePayload(VALIDATION_SCHEMAS.buyerCreditApprovalRequest, {
      ...request,
      idempotencyKey: '00000000-0000-4000-8000-000000000001',
    }).isValid).toBe(true);
    expect(validatePayload(VALIDATION_SCHEMAS.buyerCreditApprovalRequest, {
      ...request,
      idempotencyKey: 'not-a-uuid',
    }).errors.idempotencyKey).toMatch(/UUID/);
  });

  test('validates AI feed creation content and allowed channel details', () => {
    expect(validatePayload('createAIFeedItem', {
      title: 'Vendor reminder',
      message: 'A reminder was sent.',
      type: 'reminder',
      channel: 'email',
      rfqNumber: 'RFQ-100',
      channelDetails: { actionOutcome: 'sent' },
    }).isValid).toBe(true);

    expect(validatePayload('createAIFeedItem', { title: '', message: 'x' }).isValid).toBe(false);
    expect(validatePayload('createAIFeedItem', { title: 'x', message: 'y', type: 'unknown' }).isValid).toBe(false);
    expect(validatePayload('createAIFeedItem', {
      title: 'x', message: 'y', channelDetails: { rawPayload: 'sensitive' },
    }).isValid).toBe(false);
  });

  test('validates unique bounded bulk-import invitation IDs', () => {
    const schema = VALIDATION_SCHEMAS.vendorBulkImportInvitations;
    expect(validatePayload(schema, { vendorIds: [' v-bulk-1 ', 'vendor:2'] }).isValid).toBe(true);
    expect(validatePayload(schema, { vendorIds: [] }).errors.vendorIds).toMatch(/at least one/);
    expect(validatePayload(schema, { vendorIds: ['v-1', 'V-1'] }).errors.vendorIds).toMatch(/unique/);
    expect(validatePayload(schema, { vendorIds: ['../secret'] }).errors.vendorIds).toMatch(/identifier/);
    expect(validatePayload(schema, { vendorIds: Array.from({ length: 16 }, (_item, index) => `v-${index}`) }).errors.vendorIds)
      .toMatch(/no more than 15/);
  });

  test('validates bot bridge email recipients, bounded attachments, and generic validator fallbacks', () => {
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeEmail, {
      to: [' buyer@example.com ', 'copy@example.com'],
      cc: 'cc@example.com',
      bcc: ['bcc@example.com'],
      subject: ' RFQ update ',
      text: ' Plain text ',
      html: '<p>HTML</p>',
      attachments: [
        { fileName: 'one-byte.txt', contentType: 'text/plain', fileData: 'QQ==' },
        { fileName: 'two-byte.txt', contentType: 'text/plain', fileData: 'QUI=' },
        { fileName: 'three-byte.txt', contentType: 'text/plain', fileData: 'QUJD' },
      ],
    }).isValid).toBe(true);
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeEmail, { to: [] }).errors.to).toMatch(/recipient/);
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeEmail, {
      to: Array.from({ length: 51 }, (_item, index) => `user${index}@example.com`),
    }).errors.to).toMatch(/no more than 50/);
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeEmail, { to: ['ok@example.com', 12] }).errors.to).toMatch(/valid email/);
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeEmail, { to: 'buyer@example.com', cc: {} }).errors.cc).toMatch(/valid email/);
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeEmail, { to: 'buyer@example.com', bcc: ['bad'] }).errors.bcc).toMatch(/valid email/);

    const baseAttachment = { fileName: 'a.txt', contentType: 'text/plain', fileData: 'QQ==' };
    const invalidAttachments = [
      null,
      [],
      { ...baseAttachment, extra: 'not allowed' },
      { ...baseAttachment, fileName: '' },
      { ...baseAttachment, fileName: 'a'.repeat(256) },
      { ...baseAttachment, contentType: '' },
      { ...baseAttachment, contentType: 't'.repeat(256) },
      { ...baseAttachment, fileData: '' },
      { ...baseAttachment, fileData: 'not base64' },
      { ...baseAttachment, fileData: 12 },
    ];
    invalidAttachments.forEach((attachment) => {
      expect(validatePayload(VALIDATION_SCHEMAS.botBridgeEmail, { to: 'buyer@example.com', attachments: [attachment] }).errors.attachments).toBeDefined();
    });
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeEmail, {
      to: 'buyer@example.com',
      attachments: [{ ...baseAttachment, fileData: 'A'.repeat(7_000_000) }],
    }).errors.attachments).toMatch(/5 MB/);
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeEmail, {
      to: 'buyer@example.com',
      attachments: Array.from({ length: 11 }, () => baseAttachment),
    }).errors.attachments).toMatch(/no more than 10/);
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeEmail, {
      to: 'buyer@example.com', attachments: 'not a list',
    }).errors.attachments).toMatch(/list/);
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeEmail, { to: 'buyer@example.com', subject: 's'.repeat(999) }).errors.subject).toBeDefined();
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeEmail, { to: 'buyer@example.com', text: 'x'.repeat(1_000_001) }).errors.text).toBeDefined();

    const statusSchema = VALIDATION_SCHEMAS.botBridgeWhatsAppStatus;
    expect(validatePayload(statusSchema, { registeredViaWhatsApp: false }).isValid).toBe(true);
    expect(validatePayload(statusSchema, { registeredViaWhatsApp: 'false' }).errors.registeredViaWhatsApp).toBeDefined();
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeOptOut, { optedOut: true }).isValid).toBe(true);
    expect(validatePayload(VALIDATION_SCHEMAS.botBridgeIdParams, { id: 'x'.repeat(129) }).isValid).toBe(false);
  });

  test('covers conditional validators for buyer onboarding, AI-feed details, and validatePayload defaults', () => {
    const onboardingMobile = VALIDATION_SCHEMAS.completeBuyerOnboarding.mobile.custom;
    expect(onboardingMobile('')).toBeNull();
    expect(validatePayload(VALIDATION_SCHEMAS.completeBuyerOnboarding, {
      emailOtp: '123456',
      mobile: '9876543210',
      mobileOtp: '123456',
      currentPassword: 'temporary',
      newPassword: 'Strong#Password1',
      companyName: 'Acme Corp',
    }).isValid).toBe(true);

    const channelDetails = VALIDATION_SCHEMAS.createAIFeedItem.channelDetails.custom;
    expect(channelDetails(null)).toMatch(/JSON object/);
    expect(channelDetails('invalid')).toMatch(/JSON object/);
    expect(channelDetails([])).toMatch(/JSON object/);
    expect(channelDetails({ unknown: 'x' })).toMatch(/not supported/);
    expect(channelDetails({ duration: 5 })).toMatch(/must be a string/);
    expect(channelDetails({ transcriptSummary: 's'.repeat(2001) })).toMatch(/must be a string/);
    expect(channelDetails({ transcriptSummary: 'summary', actionOutcome: 'sent' })).toBeNull();

    expect(validatePayload(VALIDATION_SCHEMAS.enterpriseInquiryId)).toEqual({
      isValid: false,
      errors: { id: expect.any(String) },
      sanitizedData: {},
    });
    expect(validatePayload({ id: { type: 'string', pattern: /^safe$/ } }, { id: 'unsafe' }).errors.id)
      .toMatch(/invalid format/);
  });

  test('validates bounded audit event descriptions and RFQ identifiers', () => {
    expect(validatePayload('auditLogEntry', { action: 'Updated account', rfqNumber: 'RFQ-1' }).isValid).toBe(true);
    expect(validatePayload('auditLogEntry', { action: '' }).isValid).toBe(false);
    expect(validatePayload('auditLogEntry', { action: 'x'.repeat(5001) }).isValid).toBe(false);
  });

  test('validates client log payload size, level, and metadata boundaries', () => {
    const valid = validatePayload('clientLogEntry', {
      level: 'ERROR',
      message: 'Request failed',
      category: 'CLIENT_ERROR',
      stackTrace: 'Error: request failed',
      metadata: { requestId: 'req-1' },
    });
    expect(valid.isValid).toBe(true);
    expect(valid.sanitizedData.message).toBe('Request failed');

    expect(validatePayload('clientLogEntry', { level: 'TRACE', message: 'Invalid level' }).isValid).toBe(false);
    expect(validatePayload('clientLogEntry', { message: 'x'.repeat(CLIENT_LOG_LIMITS.MESSAGE_LENGTH + 1) }).isValid).toBe(false);
    expect(validatePayload('clientLogEntry', { message: 'x', stackTrace: 's'.repeat(CLIENT_LOG_LIMITS.STACK_TRACE_LENGTH + 1) }).isValid).toBe(false);
    expect(validatePayload('clientLogEntry', { message: 'x', metadata: [] }).errors.metadata).toMatch(/JSON object/);

    const tooManyMetadataFields = Object.fromEntries(
      Array.from({ length: CLIENT_LOG_LIMITS.METADATA_KEYS + 1 }, (_item, index) => [`field${index}`, index])
    );
    expect(validatePayload('clientLogEntry', { message: 'x', metadata: tooManyMetadataFields }).errors.metadata).toMatch(/no more than/);
  });

  test('validates enterprise inquiry create, list, update, and path inputs at the API boundary', () => {
    const inquiry = validatePayload(VALIDATION_SCHEMAS.createEnterpriseInquiry, {
      companyName: '  Demo Company  ',
      email: 'buyer@example.test',
      mobile: '+919876543210',
      notes: '  Follow up  ',
      buyerAccountId: 'untrusted-client-link',
    });
    expect(inquiry.isValid).toBe(true);
    expect(inquiry.sanitizedData.companyName).toBe('Demo Company');
    expect(inquiry.sanitizedData.notes).toBe('Follow up');

    const invalidInquiry = validatePayload(VALIDATION_SCHEMAS.createEnterpriseInquiry, {
      companyName: 'X', email: 'bad-email', mobile: '123', notes: 'n'.repeat(2001),
    });
    expect(invalidInquiry.isValid).toBe(false);
    expect(invalidInquiry.errors.companyName).toBeDefined();
    expect(invalidInquiry.errors.email).toBeDefined();
    expect(invalidInquiry.errors.mobile).toBeDefined();
    expect(invalidInquiry.errors.notes).toBeDefined();

    expect(validatePayload(VALIDATION_SCHEMAS.listEnterpriseInquiries, { limit: '500' }).isValid).toBe(true);
    expect(validatePayload(VALIDATION_SCHEMAS.listEnterpriseInquiries, { limit: '1.5' }).isValid).toBe(false);
    expect(validatePayload(VALIDATION_SCHEMAS.enterpriseInquiryId, { id: 'ent-inq-1' }).isValid).toBe(true);
    expect(validatePayload(VALIDATION_SCHEMAS.enterpriseInquiryId, { id: '' }).isValid).toBe(false);
    expect(validatePayload(VALIDATION_SCHEMAS.enterpriseInquiryIdempotencyKey, {
      idempotencyKey: 'b714f6d8-83a1-4f34-9d89-72ebddb1186d',
    }).isValid).toBe(true);
    expect(validatePayload(VALIDATION_SCHEMAS.enterpriseInquiryIdempotencyKey, {
      idempotencyKey: 'bad-key',
    }).isValid).toBe(false);
    expect(validatePayload(VALIDATION_SCHEMAS.updateEnterpriseInquiry, { status: 'CLOSED' }).isValid).toBe(true);
    expect(validatePayload(VALIDATION_SCHEMAS.updateEnterpriseInquiry, { status: 'INVALID' }).isValid).toBe(false);

    const credit = validatePayload(VALIDATION_SCHEMAS.addBuyerCredit, {
      amount: '5', reason: '  Manual allocation  ', source: '  Admin console  ',
    });
    expect(credit.isValid).toBe(true);
    expect(credit.sanitizedData.amount).toBe(5);
    expect(credit.sanitizedData.reason).toBe('Manual allocation');
    expect(validatePayload(VALIDATION_SCHEMAS.addBuyerCredit, { amount: 1.5 }).isValid).toBe(false);
    expect(validatePayload(VALIDATION_SCHEMAS.addBuyerCredit, { amount: 0 }).isValid).toBe(false);
    expect(validatePayload(VALIDATION_SCHEMAS.addBuyerCredit, { amount: 5, source: 'x'.repeat(101) }).isValid).toBe(false);
  });

  describe('login schema mobile number', () => {
    const base = { email: 'buyer@procucev.com', password: 'Pass@123' };

    test.each(['9157154504', '09157154504', '919157154504', '+919157154504', '+91 9157154504'])(
      'accepts %s',
      (mobile) => {
        expect(INDIAN_MOBILE_REGEX.test(mobile)).toBe(true);
        expect(validatePayload(VALIDATION_SCHEMAS.login, { ...base, mobile }).isValid).toBe(true);
      }
    );

    test.each(['12345', '5157154504', '91571545040', 'nine1five'])('rejects %s', (mobile) => {
      const res = validatePayload(VALIDATION_SCHEMAS.login, { ...base, mobile });
      expect(res.isValid).toBe(false);
      expect(res.errors.mobile).toBe(INDIAN_MOBILE_MESSAGE);
    });

    // The OTP branch of POST /api/auth/login identifies the account by email
    // alone, so an absent mobile number must not fail schema validation.
    test('treats an absent mobile number as valid so the OTP branch still works', () => {
      const res = validatePayload(VALIDATION_SCHEMAS.login, { email: base.email, code: '123456' });
      expect(res.isValid).toBe(true);
    });

    test('applies the same mobile pattern to the register schema', () => {
      const payload = { email: base.email, password: base.password, name: 'Buyer' };
      expect(validatePayload(VALIDATION_SCHEMAS.register, { ...payload, mobile: '9157154504' }).isValid).toBe(
        true
      );

      const bad = validatePayload(VALIDATION_SCHEMAS.register, { ...payload, mobile: '12345' });
      expect(bad.isValid).toBe(false);
      expect(bad.errors.mobile).toBe(INDIAN_MOBILE_MESSAGE);
    });
  });

  test('validates createRFQ schema with valid data', () => {
    const validRFQ = {
      title: 'High Pressure Water Pump',
      category: 'Mechanical',
      budget: 50000,
      targetDeliveryDate: '2026-04-15',
      deliveryLocation: 'Navi Mumbai Plant, Gate 3',
      deliveryPincode: '400701',
      lineItems: [{ name: 'Pump', qty: 2 }],
    };
    const res = validatePayload(VALIDATION_SCHEMAS.createRFQ, validRFQ);
    expect(res.isValid).toBe(true);
    expect(res.errors).toEqual({});
  });

  test('flags missing required fields in createRFQ schema', () => {
    const invalidRFQ = {
      title: 'Hi', // too short
      category: '',
      budget: -10, // below min
    };
    const res = validatePayload(VALIDATION_SCHEMAS.createRFQ, invalidRFQ);
    expect(res.isValid).toBe(false);
    expect(res.errors.title).toBeDefined();
    expect(res.errors.budget).toBeDefined();
    expect(res.errors.targetDeliveryDate).toBeDefined();
  });

  test('validates RFQ title special characters and alphanumeric requirements', () => {
    const invalidTitleRFQ = {
      title: 'jfuehui8744827992008!@@#$*7*(|_+/?*@@@@&^@22(@(876787556t',
      budget: 1000,
      deliveryLocation: 'Mumbai',
      deliveryPincode: '400701',
      targetDeliveryDate: '2026-05-01',
    };
    const res = validatePayload(VALIDATION_SCHEMAS.createRFQ, invalidTitleRFQ);
    expect(res.isValid).toBe(false);
    expect(res.errors.title).toBeDefined();

    const symbolsOnly = {
      title: '--- ... & ()',
      budget: 1000,
      deliveryLocation: 'Mumbai',
      deliveryPincode: '400701',
      targetDeliveryDate: '2026-05-01',
    };
    const symbolsRes = validatePayload(VALIDATION_SCHEMAS.createRFQ, symbolsOnly);
    expect(symbolsRes.isValid).toBe(false);
    expect(symbolsRes.errors.title).toContain('letters or numbers');

    const validTitle = {
      title: 'Electrical Cable Supply & Installation - Phase 1 (2026)',
      budget: 1000,
      deliveryLocation: 'Mumbai',
      deliveryPincode: '400701',
      targetDeliveryDate: '2026-05-01',
    };
    const validRes = validatePayload(VALIDATION_SCHEMAS.createRFQ, validTitle);
    expect(validRes.errors.title).toBeUndefined();
  });

  // Major/Minor Category are optional per line item (manualRfqModel.ts) — an
  // RFQ with no categorized line item has no derivable top-level category
  // either, and that must not block dispatch.
  test('does not require category on createRFQ — an uncategorised RFQ can still dispatch', () => {
    const rfqWithNoCategory = {
      title: 'Uncategorised RFQ',
      deliveryLocation: 'Pune',
      deliveryPincode: '411001',
      lineItems: [{ name: 'Widget', qty: 5 }],
    };
    const res = validatePayload(VALIDATION_SCHEMAS.createRFQ, rfqWithNoCategory);
    expect(res.errors.category).toBeUndefined();
  });

  test('validates vendorRegistration schema including email and GSTIN format', () => {
    const validVendor = {
      name: 'Apex Industrial Supplies',
      corporateEmail: 'procurement@apexsupplies.com',
      gstin: '29ABCDE1234F1Z5',
      majorCategory: 'Engineering',
      contactPhone: '+91 9876543210',
    };
    const res = validatePayload(VALIDATION_SCHEMAS.vendorRegistration, validVendor);
    expect(res.isValid).toBe(true);
  });

  test('flags invalid email and invalid phone in vendorRegistration', () => {
    const invalidVendor = {
      name: 'Apex',
      corporateEmail: 'invalid-email',
      gstin: '123-bad-gstin',
      majorCategory: 'Engineering',
      contactPhone: 'bad-phone',
    };
    const res = validatePayload(VALIDATION_SCHEMAS.vendorRegistration, invalidVendor);
    expect(res.isValid).toBe(false);
    expect(res.errors.corporateEmail).toBeDefined();
    expect(res.errors.gstin).toBeDefined();
    expect(res.errors.contactPhone).toBeDefined();
  });

  test('validates submitQuote schema with numeric boundaries', () => {
    const quote = {
      rfqId: 'rfq-1',
      vendorId: 'v-1',
      unitPrice: 1500,
      totalPrice: 15000,
      leadTimeDays: 10,
      warrantyYears: 2,
    };
    const res = validatePayload(VALIDATION_SCHEMAS.submitQuote, quote);
    expect(res.isValid).toBe(true);
  });

  test('validates rating revision score boundaries (0 to 100)', () => {
    const validRevision = {
      vendorId: 'v-1',
      revisedScore: 85,
      revisionReason: 'Consistent on-time delivery across Q1 projects.',
    };
    const resValid = validatePayload(VALIDATION_SCHEMAS.updateRatingRevision, validRevision);
    expect(resValid.isValid).toBe(true);

    const invalidRevision = {
      vendorId: 'v-1',
      revisedScore: 150, // exceeds max
      revisionReason: 'Bad', // too short
    };
    const resInvalid = validatePayload(VALIDATION_SCHEMAS.updateRatingRevision, invalidRevision);
    expect(resInvalid.isValid).toBe(false);
    expect(resInvalid.errors.revisedScore).toBeDefined();
    expect(resInvalid.errors.revisionReason).toBeDefined();
  });

  test('validates audit query parameters with enum checking', () => {
    const validQuery = {
      page: 1,
      limit: 50,
      severity: 'ERROR',
    };
    const res = validatePayload(VALIDATION_SCHEMAS.auditQuery, validQuery);
    expect(res.isValid).toBe(true);

    const invalidQuery = {
      page: 'not-a-number',
      severity: 'SUPER_CRITICAL', // invalid enum
    };
    const resInvalid = validatePayload(VALIDATION_SCHEMAS.auditQuery, invalidQuery);
    expect(resInvalid.isValid).toBe(false);
    expect(resInvalid.errors.page).toBeDefined();
    expect(resInvalid.errors.severity).toBeDefined();
  });

  test('handles empty or null schema gracefully', () => {
    const res = validatePayload(null, { any: 'data' });
    expect(res.isValid).toBe(true);
  });

  test('handles invalid array type rule', () => {
    const schema = { items: { type: 'array', required: true } };
    const res = validatePayload(schema, { items: 'not-an-array' });
    expect(res.isValid).toBe(false);
    expect(res.errors.items).toBeDefined();
  });

  test('validates crypto validation schemas', () => {
    const validEncrypt = { plaintext: 'Secret RFQ budget' };
    const encRes = validatePayload(VALIDATION_SCHEMAS.encryptPayload, validEncrypt);
    expect(encRes.isValid).toBe(true);

    const invalidEncrypt = { plaintext: '' };
    const encBadRes = validatePayload(VALIDATION_SCHEMAS.encryptPayload, invalidEncrypt);
    expect(encBadRes.isValid).toBe(false);

    const validDecrypt = {
      ciphertext: '0123456789abcdef',
      iv: '0123456789abcdef',
      authTag: '0123456789abcdef0123456789abcdef',
    };
    const decRes = validatePayload(VALIDATION_SCHEMAS.decryptPayload, validDecrypt);
    expect(decRes.isValid).toBe(true);

    const validIntegrity = {
      ciphertext: '0123456789abcdef',
      iv: '0123456789abcdef',
      authTag: '0123456789abcdef0123456789abcdef',
    };
    const intRes = validatePayload(VALIDATION_SCHEMAS.verifyCryptoIntegrity, validIntegrity);
    expect(intRes.isValid).toBe(true);
  });

  describe('normalizePoDate', () => {
    const { normalizePoDate } = require('../src/config/constants');

    it('returns empty string for empty inputs', () => {
      expect(normalizePoDate(null)).toBe('');
      expect(normalizePoDate(undefined)).toBe('');
      expect(normalizePoDate('')).toBe('');
      expect(normalizePoDate('   ')).toBe('');
    });

    it('handles Date instances', () => {
      expect(normalizePoDate(new Date('2025-12-04T00:00:00Z'))).toBe('2025-12-04');
      expect(normalizePoDate(new Date('invalid'))).toBe('');
    });

    it('converts Excel serial numbers and decimal strings to ISO dates', () => {
      expect(normalizePoDate(45995)).toBe('2025-12-04');
      expect(normalizePoDate(45995.00011574074)).toBe('2025-12-04');
      expect(normalizePoDate('45995.00011574074')).toBe('2025-12-04');
      expect(normalizePoDate('45995')).toBe('2025-12-04');
      expect(normalizePoDate(25569)).toBe('1970-01-01');
      expect(normalizePoDate(0)).toBe('');
    });

    it('handles ISO and slash date formats', () => {
      expect(normalizePoDate('2025-12-04')).toBe('2025-12-04');
      expect(normalizePoDate('2025/12/04')).toBe('2025-12-04');
      expect(normalizePoDate('2025.12.04')).toBe('2025-12-04');
    });

    it('handles DD-MM-YYYY and DD/MM/YYYY formats', () => {
      expect(normalizePoDate('12-04-2025')).toBe('2025-04-12');
      expect(normalizePoDate('25-12-2025')).toBe('2025-12-25');
      expect(normalizePoDate('05/12/2025')).toBe('2025-12-05');
      expect(normalizePoDate('12/25/2025')).toBe('2025-12-25');
    });

    it('handles generic date strings and non-parseable fallbacks', () => {
      expect(normalizePoDate('Dec 4, 2025')).toBe('2025-12-04');
      expect(normalizePoDate('invalid-date')).toBe('invalid-date');
    });
  });

  describe('isDummyPincode and custom schema validators', () => {
    const { isDummyPincode } = require('../src/config/validationSchemas');

    test('isDummyPincode identifies dummy and repetitive pincodes', () => {
      expect(isDummyPincode('')).toBe(false);
      expect(isDummyPincode(null)).toBe(false);
      expect(isDummyPincode('   ')).toBe(false);
      expect(isDummyPincode('123456')).toBe(true);
      expect(isDummyPincode('000000')).toBe(true);
      expect(isDummyPincode('888888')).toBe(true);
      expect(isDummyPincode('560001')).toBe(false);
    });

    test('createRFQ and updateRFQ custom deliveryPincode validator flags dummy pincodes', () => {
      const createCustom = VALIDATION_SCHEMAS.createRFQ.deliveryPincode.custom;
      expect(createCustom('123456')).toMatch(/Dummy or sequential/);
      expect(createCustom('560001')).toBeNull();

      const updateCustom = VALIDATION_SCHEMAS.updateRFQ.deliveryPincode.custom;
      expect(updateCustom('123456')).toMatch(/Dummy or sequential/);
      expect(updateCustom('560001')).toBeNull();

      const res = validatePayload(VALIDATION_SCHEMAS.createRFQ, {
        title: 'Valid RFQ',
        budget: 1000,
        deliveryLocation: 'Mumbai',
        deliveryPincode: '123456',
        targetDeliveryDate: '2026-05-01',
        lineItems: [{ name: 'Item' }],
      });
      expect(res.isValid).toBe(false);
      expect(res.errors.deliveryPincode).toMatch(/Dummy or sequential/);

      const updateRes = validatePayload(VALIDATION_SCHEMAS.updateRFQ, {
        deliveryPincode: '123456',
        isExtended: true,
      });
      expect(updateRes.isValid).toBe(false);
      expect(updateRes.errors.deliveryPincode).toMatch(/Dummy or sequential/);
      expect(updateRes.sanitizedData.isExtended).toBe(true);
    });

    test('extendRFQ custom days validator allows whole days 1 to 30 and rejects others', () => {
      const customFn = VALIDATION_SCHEMAS.extendRFQ.days.custom;
      expect(customFn(1)).toBeNull();
      expect(customFn(30)).toBeNull();
      expect(customFn(31)).toMatch(/whole number of days from 1 to 30/);
      expect(customFn(2.5)).toMatch(/whole number of days from 1 to 30/);

      const res = validatePayload(VALIDATION_SCHEMAS.extendRFQ, { days: 31 });
      expect(res.isValid).toBe(false);
      expect(res.errors.days).toMatch(/whole number of days from 1 to 30/);
    });

    test('completeBuyerOnboarding mobile validator flags placeholder 9999999999', () => {
      const customFn = VALIDATION_SCHEMAS.completeBuyerOnboarding.mobile.custom;
      expect(customFn('9999999999')).toMatch(/Placeholder phone number/);
      expect(customFn('+91 9999999999')).toMatch(/Placeholder phone number/);
      expect(customFn('9876543210')).toBeNull();
    });

    test('validatePayload handles maxLength, custom string, and non-string types', () => {
      // maxLength
      const maxRes = validatePayload(VALIDATION_SCHEMAS.createRFQ, {
        title: 'A'.repeat(250),
        budget: 100,
      });
      expect(maxRes.isValid).toBe(false);
      expect(maxRes.errors.title).toMatch(/must not exceed 200 characters/);

      // Boolean and other types sanitized
      const boolRes = validatePayload(VALIDATION_SCHEMAS.createRFQ, {
        title: 'Proper RFQ Title',
        budget: 500,
        isExtended: true,
      });
      expect(boolRes.sanitizedData.isExtended).toBe(true);

      // Enum violation
      const enumRes = validatePayload(VALIDATION_SCHEMAS.auditQuery, {
        severity: 'INVALID_LEVEL',
      });
      expect(enumRes.isValid).toBe(false);
      expect(enumRes.errors.severity).toMatch(/must be one of/);
    });

    test('actionCenterCommunicationSend scheduleFollowup custom validator branches', () => {
      const customFn = VALIDATION_SCHEMAS.actionCenterCommunicationSend.scheduleFollowup.custom;
      expect(customFn(null)).toBeNull();
      expect(customFn(undefined)).toBeNull();
      expect(customFn('')).toBeNull();
      expect(customFn('not-an-object')).toMatch(/must be a valid object/);
      expect(customFn(['array'])).toMatch(/must be a valid object/);
      expect(customFn({})).toMatch(/dueDate is required/);
      expect(customFn({ dueDate: 'invalid-date' })).toMatch(/must be a valid date/);
      expect(customFn({ dueDate: '2026-12-31', priority: 'InvalidPriority' })).toMatch(/priority must be one of/);
      expect(customFn({ dueDate: '2026-12-31', priority: 'High' })).toBeNull();
      expect(customFn({ dueDate: '2026-12-31', priority: 'Critical' })).toBeNull();
      expect(customFn({ dueDate: '2026-12-31' })).toBeNull();
    });
  });
});




describe('Ticket and batch chaser schema contract', () => {
  const { BATCH_CHASER_CHANNELS } = require('../src/config/constants');

  const completeTicket = {
    subject: 'Supplier delivery delay',
    customerName: 'Tata Steel Ltd',
    customerEmail: 'buyer@example.test',
    customerPhone: '+15555550100',
    assignedToName: 'Test Assignee',
  };

  test('accepts a ticket that names the customer and the assignee', () => {
    expect(validatePayload(VALIDATION_SCHEMAS.ticketCreate, completeTicket).isValid).toBe(true);
  });

  test.each([
    ['customerName', 'Customer name is required'],
    ['customerEmail', 'Customer email is required'],
    ['customerPhone', 'Customer phone is required'],
    ['assignedToName', 'Assigned to name is required'],
  ])('requires %s and the message names the missing field', (field, expectedMessage) => {
    const result = validatePayload(VALIDATION_SCHEMAS.ticketCreate, { ...completeTicket, [field]: '' });
    expect(result.isValid).toBe(false);
    expect(result.errors[field]).toContain(expectedMessage);
  });

  test('rejects a customer email and a customer phone that are not in a valid format', () => {
    const result = validatePayload(VALIDATION_SCHEMAS.ticketCreate, {
      ...completeTicket,
      customerEmail: 'not-an-email',
      customerPhone: 'call me now',
    });
    expect(result.errors.customerEmail).toContain('valid email address');
    expect(result.errors.customerPhone).toContain('valid phone number');
  });

  describe('batchChaserChannels', () => {
    const schema = VALIDATION_SCHEMAS.batchChaserChannels;

    test('accepts one to four distinct channels from the supported list', () => {
      expect(BATCH_CHASER_CHANNELS).toEqual(['call', 'whatsapp', 'sms', 'email']);
      for (const channels of [['call'], ['email'], ['sms', 'whatsapp'], ['whatsapp', 'sms', 'call', 'email']]) {
        expect(validatePayload(schema, { channels }).isValid).toBe(true);
      }
    });

    test('requires the channels field and at least one channel', () => {
      expect(validatePayload(schema, {}).errors.channels).toContain('Choose at least one chaser channel');
      expect(validatePayload(schema, { channels: [] }).errors.channels).toContain('Choose at least one chaser channel');
    });

    test('names an unsupported channel such as fax', () => {
      const result = validatePayload(schema, { channels: ['sms', 'fax'] });
      expect(result.isValid).toBe(false);
      expect(result.errors.channels).toContain('"fax" is not supported');
    });

    test('rejects a channel listed twice', () => {
      expect(validatePayload(schema, { channels: ['sms', 'sms'] }).errors.channels).toContain('chosen only once');
    });

    test('rejects more than four channels', () => {
      expect(validatePayload(schema, { channels: ['call', 'sms', 'whatsapp', 'email', 'sms'] }).errors.channels).toContain('no more than 4');
    });

    test('rejects a value that is not a list', () => {
      expect(validatePayload(schema, { channels: 'sms' }).errors.channels).toBe('channels must be an array.');
    });
  });

  describe('dummy PAN helpers', () => {
    const {
      DUMMY_PANS,
      isDummyPan,
      usablePan,
      clearDummyPanFields,
    } = require('../src/config/validationSchemas');

    test('detects placeholder and repeated-letter dummy PANs', () => {
      expect(DUMMY_PANS.has('ABCPE1234F')).toBe(true);
      expect(isDummyPan('abcpe1234f')).toBe(true);
      expect(isDummyPan('ABCDE1234F')).toBe(true);
      expect(isDummyPan('AAACL1234F')).toBe(true);
      expect(isDummyPan('AAAAA0000A')).toBe(true);
      expect(isDummyPan('')).toBe(false);
      expect(isDummyPan(null)).toBe(false);
      expect(isDummyPan('AAMCP4349L')).toBe(false);
    });

    test('usablePan normalizes genuine PANs and returns null for dummy or invalid values', () => {
      expect(usablePan(' aamcp4349l ')).toBe('AAMCP4349L');
      expect(usablePan('ABCPE1234F')).toBeNull();
      expect(usablePan('INVALID')).toBeNull();
      expect(usablePan(undefined)).toBeNull();
    });

    test('clearDummyPanFields strips only dummy PAN fields in place', () => {
      expect(clearDummyPanFields(null)).toBeNull();
      expect(clearDummyPanFields({ pan: 'ABCPE1234F', panNumber: 'AAACL1234F', gst: '29AAMCP4349L1Z0' })).toEqual({
        gst: '29AAMCP4349L1Z0',
      });
      expect(clearDummyPanFields({ pan: 'AAMCP4349L', panNumber: 'BGLPK1234M' })).toEqual({
        pan: 'AAMCP4349L',
        panNumber: 'BGLPK1234M',
      });
    });

    test('derivePanFromGstin and parsePrimaryPlantLocation handle real, dummy, and empty values', () => {
      const { derivePanFromGstin, parsePrimaryPlantLocation } = require('../src/config/validationSchemas');
      expect(derivePanFromGstin(' 27aaack3921p1z9 ')).toBe('AAACK3921P');
      expect(derivePanFromGstin('27AAAAA0000A1Z5')).toBe('');
      expect(derivePanFromGstin('27AAACL1234F1Z5')).toBe('');
      expect(derivePanFromGstin('INVALID')).toBe('');
      expect(derivePanFromGstin(null)).toBe('');

      expect(parsePrimaryPlantLocation('Bengaluru, Karnataka (560037)')).toEqual({
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560037',
      });
      expect(parsePrimaryPlantLocation('Pune, Maharashtra')).toEqual({
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '',
      });
      expect(parsePrimaryPlantLocation('')).toEqual({ city: '', state: '', pincode: '' });
      expect(parsePrimaryPlantLocation(undefined)).toEqual({ city: '', state: '', pincode: '' });
    });
  });

  describe('validateRFQLineItemsForCreate and custom validators coverage', () => {
    const { validateRFQLineItemsForCreate } = require('../src/config/validationSchemas');

    test('validates RFQ line items for create with empty, invalid, and category constraints', () => {
      expect(validateRFQLineItemsForCreate(null).isValid).toBe(false);
      expect(validateRFQLineItemsForCreate([]).isValid).toBe(false);

      const invalidRow = validateRFQLineItemsForCreate([{}]);
      expect(invalidRow.isValid).toBe(false);

      const allCatWithMinor = validateRFQLineItemsForCreate([{
        itemName: 'Steel Pipe',
        technicalSpecs: 'Steel Grade A',
        quantity: 10,
        unit: 'Nos',
        majorCategory: 'All Categories',
        minorCategory: 'Pipes',
      }]);
      expect(allCatWithMinor.isValid).toBe(false);
      expect(allCatWithMinor.errors['lineItems[0].minorCategory']).toContain('does not apply to All Categories');

      const majorWithoutMinor = validateRFQLineItemsForCreate([{
        itemName: 'Steel Pipe',
        technicalSpecs: 'Steel Grade A',
        quantity: 10,
        unit: 'Nos',
        majorCategory: 'Metals',
      }]);
      expect(majorWithoutMinor.isValid).toBe(false);
      expect(majorWithoutMinor.errors['lineItems[0].minorCategory']).toContain('needs a minor category');

      const validItems = validateRFQLineItemsForCreate([{
        itemName: 'Steel Pipe',
        technicalSpecs: 'Steel Grade A',
        quantity: 10,
        unit: 'Nos',
        majorCategory: 'Metals',
        minorCategory: 'Steel Bars',
      }]);
      expect(validItems.isValid).toBe(true);
    });

    test('validates sellerAddQuoteCredits amount custom validator', () => {
      const custom = VALIDATION_SCHEMAS.sellerAddQuoteCredits.amount.custom;
      expect(custom(0)).toContain('must be an integer');
      expect(custom(1.5)).toContain('must be an integer');
      expect(custom(6)).toContain('must be an integer');
      expect(custom(3)).toBeNull();
    });

    test('validates createRFQLineItem quantity custom validator', () => {
      const custom = VALIDATION_SCHEMAS.createRFQLineItem.quantity.custom;
      expect(custom(0)).toContain('needs a quantity above zero');
      expect(custom(-5)).toContain('needs a quantity above zero');
      expect(custom(10)).toBeNull();
    });

    test('validates bot email attachment byte size limit', () => {
      const custom = VALIDATION_SCHEMAS.botBridgeEmail.attachments.custom;
      // 5 MB = 5242880 bytes. Create base64 string exceeding this size.
      const largeBase64 = 'AAAA'.repeat(1800000); // ~7.2 MB
      const result = custom([{ fileName: 'large.bin', contentType: 'application/octet-stream', fileData: largeBase64 }]);
      expect(result).toContain('smaller');
    });

    test('validates registrationList schema with date parameters', () => {
      const res = validatePayload(VALIDATION_SCHEMAS.registrationList, {
        startDate: '2026-11-06',
        endDate: '2026-11-16',
        dateRangePreset: 'last10',
      });
      expect(res.isValid).toBe(true);
      expect(res.sanitizedData.startDate).toBe('2026-11-06');
      expect(res.sanitizedData.endDate).toBe('2026-11-16');
      expect(res.sanitizedData.dateRangePreset).toBe('last10');
    });

    test('validates vendorDirectoryQuery search length for 20+ vendor email queries', () => {
      const { VENDOR_DIRECTORY_SEARCH_MAX_LENGTH } = require('../src/config/validationSchemas');
      const twentyEmails = Array.from(
        { length: 20 },
        (_, i) => `sales.vendor${i + 1}@enterprise-cable-supplier.example.com`
      ).join(', ');
      expect(twentyEmails.length).toBeGreaterThan(200);
      expect(twentyEmails.length).toBeLessThanOrEqual(VENDOR_DIRECTORY_SEARCH_MAX_LENGTH);

      const validRes = validatePayload(VALIDATION_SCHEMAS.vendorDirectoryQuery, {
        buyerId: 'all',
        search: twentyEmails,
      });
      expect(validRes.isValid).toBe(true);

      const tooLongRes = validatePayload(VALIDATION_SCHEMAS.vendorDirectoryQuery, {
        search: 'x'.repeat(VENDOR_DIRECTORY_SEARCH_MAX_LENGTH + 1),
      });
      expect(tooLongRes.isValid).toBe(false);
      expect(tooLongRes.errors.search).toContain(String(VENDOR_DIRECTORY_SEARCH_MAX_LENGTH));
    });

    test('accepts up to 2 decimal places for Offline Payments and rejects >2 decimals, non-positive values, or invalid target mode', () => {
      for (const validAmt of [855.55, 8848.82, 855.5, 0.55, 25000]) {
        const res = validatePayload(VALIDATION_SCHEMAS.buyerCreditApprovalRequest, {
          requestType: 'Offline Payments',
          amount: validAmt,
          paymentAmount: validAmt,
          targetMode: 'Mode 2',
          subscriptionMode: 'mode_2',
          approverName: 'Sudheer Sir',
        });
        expect(res.isValid).toBe(true);
      }

      const amountOnlyRes = validatePayload(VALIDATION_SCHEMAS.buyerCreditApprovalRequest, {
        requestType: 'Offline Payments',
        amount: 855.55,
        buyerSourceMode: 'Mode 3',
        approverName: 'Sudheer Sir',
      });
      expect(amountOnlyRes.isValid).toBe(true);

      const paymentOnlyRes = validatePayload(VALIDATION_SCHEMAS.buyerCreditApprovalRequest, {
        requestType: 'Offline Payments',
        paymentAmount: 8848.82,
        sellerSourceMode: 'Select Model',
        approverName: 'Sudheer Sir',
      });
      expect(paymentOnlyRes.isValid).toBe(true);

      const missingModeRes = validatePayload(VALIDATION_SCHEMAS.buyerCreditApprovalRequest, {
        requestType: 'Offline Payments',
        amount: 855.55,
        approverName: 'Sudheer Sir',
      });
      expect(missingModeRes.isValid).toBe(false);
      expect(missingModeRes.errors.requestType).toContain('target subscription mode');

      const invalidModeRes = validatePayload(VALIDATION_SCHEMAS.buyerCreditApprovalRequest, {
        requestType: 'Offline Payments',
        amount: 855.55,
        targetMode: 'UnknownMode',
        subscriptionMode: 'invalid_mode',
        approverName: 'Sudheer Sir',
      });
      expect(invalidModeRes.isValid).toBe(false);
      expect(invalidModeRes.errors.targetMode).toContain('target subscription mode');
      expect(invalidModeRes.errors.subscriptionMode).toContain('target subscription mode');

      for (const badAmt of [855.555, 0]) {
        const res = validatePayload(VALIDATION_SCHEMAS.buyerCreditApprovalRequest, {
          requestType: 'Offline Payments',
          amount: badAmt,
          paymentAmount: badAmt,
          targetMode: 'Mode 2',
          approverName: 'Sudheer Sir',
        });
        expect(res.isValid).toBe(false);
        expect(res.errors.paymentAmount || res.errors.amount).toContain('up to 2 decimal places');
      }

      const negRes = validatePayload(VALIDATION_SCHEMAS.buyerCreditApprovalRequest, {
        requestType: 'Offline Payments',
        amount: -5.25,
        paymentAmount: -5.25,
        targetMode: 'Mode 2',
        approverName: 'Sudheer Sir',
      });
      expect(negRes.isValid).toBe(false);
      expect(negRes.errors.paymentAmount || negRes.errors.amount).toBeDefined();

      const creditDecimalRes = validatePayload(VALIDATION_SCHEMAS.buyerCreditApprovalRequest, {
        requestType: 'Buyer Credit Addition',
        amount: 855.55,
        approverName: 'Sudheer Sir',
      });
      expect(creditDecimalRes.isValid).toBe(false);
      expect(creditDecimalRes.errors.amount).toBe('Credit amount must be a positive integer.');
    });

    test('resolves buyer and seller offline payment plans and formats decimal INR amounts', () => {
      const {
        resolveBuyerOfflinePaymentPlan,
        resolveSellerOfflinePaymentPlan,
        formatCurrencyAmount,
      } = require('../src/config/constants');

      expect(resolveBuyerOfflinePaymentPlan('Mode 1')).toEqual({ sourcingMode: 'mode_1', subscriptionPlan: 'version_1' });
      expect(resolveBuyerOfflinePaymentPlan('Mode 2')).toEqual({ sourcingMode: 'mode_2', subscriptionPlan: 'version_2' });
      expect(resolveBuyerOfflinePaymentPlan('mode_3')).toEqual({ sourcingMode: 'mode_3', subscriptionPlan: 'version_3' });
      expect(resolveBuyerOfflinePaymentPlan('Mode 0')).toEqual({ sourcingMode: 'mode_0', subscriptionPlan: 'free_trial' });
      expect(resolveBuyerOfflinePaymentPlan('v2')).toEqual({ sourcingMode: 'mode_2', subscriptionPlan: 'version_2' });
      expect(resolveBuyerOfflinePaymentPlan('')).toBeNull();

      expect(resolveSellerOfflinePaymentPlan('Connect Model')).toBe('connect');
      expect(resolveSellerOfflinePaymentPlan('Select Model')).toBe('select');
      expect(resolveSellerOfflinePaymentPlan('Mode 2')).toBe('select');
      expect(resolveSellerOfflinePaymentPlan('Premium Model')).toBe('premium');
      expect(resolveSellerOfflinePaymentPlan('')).toBeNull();

      expect(formatCurrencyAmount(8848.82)).toBe('8,848.82');
      expect(formatCurrencyAmount(855.5)).toBe('855.50');
      expect(formatCurrencyAmount(25000)).toBe('25,000');
      expect(formatCurrencyAmount('invalid')).toBe('0');
    });

    test('validates GSTIN / PAN / State cross-checks accurately', () => {
      const { validateGstinPanState } = require('../src/config/validationSchemas');

      expect(validateGstinPanState({ gstin: '', pan: 'AAMCP4349L', state: 'Karnataka' }).isValid).toBe(false);
      expect(validateGstinPanState({ gstin: '99AAMCP4349L1ZO', pan: 'AAMCP4349L', state: 'Karnataka' }).isValid).toBe(false);
      expect(validateGstinPanState({ gstin: '29AAMCP4349L1ZO', pan: '', state: 'Karnataka' }).isValid).toBe(false);
      expect(validateGstinPanState({ gstin: '29AAMCP4349L1ZO', pan: 'ZZZZZ9999Z', state: 'Karnataka' }).isValid).toBe(false);
      expect(validateGstinPanState({ gstin: '29AAMCP4349L1ZO', pan: 'AAMCP4349L', state: 'Andhra Pradesh' })).toEqual({
        isValid: false,
        error: expect.stringContaining('29 (Karnataka) does not match selected state Andhra Pradesh (37)'),
      });
      expect(validateGstinPanState({ gstin: '29AAMCP4349L1ZO', pan: 'AAMCP4349L', state: 'Karnataka' })).toEqual({
        isValid: true,
      });
    });
  });
});
