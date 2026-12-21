import {
  fetchAccountDocuments,
  uploadAccountDocument,
  deleteAccountDocument,
  createCreditApprovalIdempotencyKey,
  requestBuyerCreditApproval,
  requestSellerQuoteCreditApproval,
  addSellerQuoteCredits,
  fetchSellerDirectoryKPIStats,
  fetchSubscriptionVendorsPage,
} from '../../lib/accountDocumentsClient';
import { authClient } from '../../lib/authClient';
import { UI_STRINGS, formatString } from '../../lib/uiStrings';

describe('accountDocumentsClient', () => {
  const origFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(authClient, 'getToken').mockReturnValue('mock-token-xyz');
  });

  afterEach(() => {
    global.fetch = origFetch;
  });

  it('creates a UUID idempotency key when crypto.randomUUID is unavailable', () => {
    const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const getRandomValues = jest.fn((bytes: Uint8Array) => bytes);
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues } });

    try {
      expect(createCreditApprovalIdempotencyKey()).toMatch(
        /^00000000-0000-4000-8000-000000000000$/i
      );
      expect(getRandomValues).toHaveBeenCalledWith(expect.any(Uint8Array));
    } finally {
      if (originalCrypto) Object.defineProperty(globalThis, 'crypto', originalCrypto);
      else delete (globalThis as { crypto?: Crypto }).crypto;
    }
  });

  it('throws the secure-ID message when the Web Crypto API is unavailable', () => {
    const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });

    try {
      expect(() => createCreditApprovalIdempotencyKey()).toThrow(UI_STRINGS.dataLoad.secureIdUnavailable);
    } finally {
      if (originalCrypto) Object.defineProperty(globalThis, 'crypto', originalCrypto);
      else delete (globalThis as { crypto?: Crypto }).crypto;
    }
  });

  describe('fetchAccountDocuments', () => {
    it('handles auth token absent', async () => {
      jest.spyOn(authClient, 'getToken').mockReturnValue(null);
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, documents: [] }),
      } as unknown as Response);

      await fetchAccountDocuments('buyer', 'b-notoken');
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/buyer-accounts/b-notoken/documents',
        expect.objectContaining({
          headers: expect.not.objectContaining({ Authorization: expect.anything() }),
        })
      );
    });

    it('handles fallbacks for upload error, request error, and add credits error when error string is missing', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({ success: false }),
      } as unknown as Response);

      const noFileRes = await uploadAccountDocument('buyer', 'b-1', { documentName: 'D', category: 'C' });
      expect(noFileRes.success).toBe(false);
      expect(noFileRes.error).toBe(UI_STRINGS.dataLoad.documentFileRequired);

      const upRes = await uploadAccountDocument('buyer', 'b-1', { documentName: 'D', category: 'C', fileName: 'd.pdf' });
      expect(upRes.error).toBe('Failed to upload document.');

      const reqRes = await requestBuyerCreditApproval('b-1', { amount: 5, approverName: 'Srinu Sir', initiatorName: 'Govardhan' });
      expect(reqRes.error).toBe('Failed to submit credit approval request.');

      const addRes = await addSellerQuoteCredits('v-1', { amount: 1 });
      expect(addRes.error).toBe('Failed to add quote credits.');
    });

    it('fetches buyer documents with query parameters', async () => {
      const mockDocs = [{ id: 'doc-1', documentName: 'GST' }];
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, documents: mockDocs }),
      } as unknown as Response);

      const docs = await fetchAccountDocuments('buyer', 'buyer-1', {
        category: 'GST',
        type: 'PDF',
        search: 'cert',
        sortOrder: 'asc',
      });

      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/buyer-accounts/buyer-1/documents?category=GST&type=PDF&search=cert&sortOrder=asc'),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer mock-token-xyz',
          }),
        })
      );
      expect(docs).toEqual({ documents: mockDocs });
    });

    it('fetches seller documents with bare URL and ignores all/default filters', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, documents: [] }),
      } as unknown as Response);

      const docs = await fetchAccountDocuments('seller', 'seller-1', {
        category: 'all',
        type: 'All Types',
      });

      expect(global.fetch).toHaveBeenCalledWith(
        '/api/vendors/seller-1/documents',
        expect.anything()
      );
      expect(docs).toEqual({ documents: [] });
    });

    it('returns no documents and an error when the response is not ok', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 500,
      } as unknown as Response);

      const docs = await fetchAccountDocuments('buyer', 'b-err');
      expect(docs.documents).toEqual([]);
      expect(docs.error).toBe(
        formatString(UI_STRINGS.dataLoad.failedWithStatus, {
          resource: UI_STRINGS.dataLoad.resources.accountDocuments,
          status: 500,
        })
      );
    });

    it('returns no documents and an error when the network request throws', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Network offline'));
      const docs = await fetchAccountDocuments('seller', 's-err');
      expect(docs.documents).toEqual([]);
      expect(docs.error).toBe(
        formatString(UI_STRINGS.dataLoad.networkFailed, {
          resource: UI_STRINGS.dataLoad.resources.accountDocuments,
        })
      );
    });

    it('returns unexpectedResponse when json.documents is not an array', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ documents: null }),
      } as unknown as Response);

      const docs = await fetchAccountDocuments('buyer', 'b-invalid');
      expect(docs.documents).toEqual([]);
      expect(docs.error).toBe(
        formatString(UI_STRINGS.dataLoad.unexpectedResponse, {
          resource: UI_STRINGS.dataLoad.resources.accountDocuments,
        })
      );
    });
  });

  describe('uploadAccountDocument', () => {
    it('uploads buyer document successfully with json payload', async () => {
      const mockUploaded = { id: 'doc-123', documentName: 'Uploaded Doc' };
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, document: mockUploaded }),
      } as unknown as Response);

      const result = await uploadAccountDocument('buyer', 'buyer-1', {
        documentName: 'Uploaded Doc',
        category: 'Registration',
        description: 'Details',
        fileName: 'upload.pdf',
        fileSize: 5000,
        mimeType: 'application/pdf',
      });

      expect(result.success).toBe(true);
      expect(result.document).toEqual(mockUploaded);
    });

    it('uploads seller document using File object fallback properties', async () => {
      const mockFile = new File(['content'], 'seller_file.png', { type: 'image/png' });
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, document: { id: 'seller-doc-1' } }),
      } as unknown as Response);

      const result = await uploadAccountDocument('seller', 'seller-1', {
        documentName: 'Image Doc',
        category: 'Other',
        file: mockFile,
      });

      expect(result.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/vendors/seller-1/documents',
        expect.objectContaining({
          method: 'POST',
        })
      );
    });

    it('returns error when upload response is not ok', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({ success: false, error: 'File size exceeded' }),
      } as unknown as Response);

      const result = await uploadAccountDocument('buyer', 'buyer-1', {
        documentName: 'Large Doc',
        fileName: 'large.pdf',
        category: 'PAN',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('File size exceeded');
    });

    it('handles upload network throw', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Upload socket drop'));
      const result = await uploadAccountDocument('seller', 's-1', {
        documentName: 'Doc',
        fileName: 'doc.pdf',
        category: 'Other',
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('Upload socket drop');
    });
  });

  describe('deleteAccountDocument', () => {
    it('deletes buyer document successfully', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true }),
      } as unknown as Response);

      const result = await deleteAccountDocument('buyer', 'buyer-1', 'doc-123');
      expect(result.success).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/buyer-accounts/buyer-1/documents/doc-123',
        expect.objectContaining({ method: 'DELETE' })
      );
    });

    it('deletes seller document with failure handling', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 404,
        json: async () => ({ success: false, error: 'Document not found' }),
      } as unknown as Response);

      const result = await deleteAccountDocument('seller', 's-1', 'doc-404');
      expect(result.success).toBe(false);
      expect(result.error).toBe('Document not found');
    });

    it('handles delete network throw', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Delete timeout'));
      const result = await deleteAccountDocument('buyer', 'b-1', 'doc-1');
      expect(result.success).toBe(false);
      expect(result.error).toContain('Delete timeout');
    });
  });

  describe('requestBuyerCreditApproval', () => {
    it('submits buyer credit approval request successfully', async () => {
      const mockTask = { id: 'TASK-101', status: 'Pending Approval' };
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, message: 'Request submitted', task: mockTask }),
      } as unknown as Response);

      const result = await requestBuyerCreditApproval('buyer-1', {
        amount: 10,
        reason: 'Monthly allocation',
        approverName: 'Srinu Sir',
        initiatorName: 'Govardhan',
      });

      expect(result.success).toBe(true);
      expect(result.task).toEqual(mockTask);
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/buyer-accounts/buyer-1/request-credit-approval',
        expect.objectContaining({
          method: 'POST',
        })
      );
      const requestOptions = (global.fetch as jest.Mock).mock.calls[0][1];
      expect(JSON.parse(requestOptions.body).idempotencyKey).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      );
    });

    it('handles failure when server rejects credit request', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({ success: false, error: 'Invalid approver' }),
      } as unknown as Response);

      const result = await requestBuyerCreditApproval('buyer-1', {
        amount: 0,
        approverName: 'Unknown',
        initiatorName: 'Govardhan',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid approver');
    });

    it('surfaces specific validation details from buyer credit approval rejection', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({
          success: false,
          error: 'Validation failed on credit approval request.',
          details: { amount: 'Payment amount must be a positive number with up to 2 decimal places.' },
        }),
      } as unknown as Response);

      const result = await requestBuyerCreditApproval('buyer-1', {
        requestType: 'Offline Payments',
        amount: 855.555,
        paymentAmount: 855.555,
        approverName: 'Sudheer Sir',
        initiatorName: 'Govardhan',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Payment amount must be a positive number with up to 2 decimal places.');
    });

    it('handles network throw during credit request', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Server unavailable'));
      const result = await requestBuyerCreditApproval('buyer-1', {
        amount: 5,
        approverName: 'Sudheer Sir',
        initiatorName: 'Krishna',
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('Server unavailable');
    });
  });

  describe('requestSellerQuoteCreditApproval', () => {
    it('submits seller quote credit approval request successfully', async () => {
      const mockTask = { id: 'TASK-202', status: 'Pending Approval' };
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, message: 'Quote credit request submitted', task: mockTask }),
      } as unknown as Response);

      const result = await requestSellerQuoteCreditApproval('vendor-1', {
        amount: 5,
        reason: 'Authorized quota increase',
        approverName: 'Srinu Sir',
        initiatorName: 'Govardhan',
      });

      expect(result.success).toBe(true);
      expect(result.task).toEqual(mockTask);
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/vendors/vendor-1/request-credit-approval',
        expect.objectContaining({
          method: 'POST',
        })
      );
      const requestOptions = (global.fetch as jest.Mock).mock.calls[0][1];
      expect(JSON.parse(requestOptions.body).idempotencyKey).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      );
    });

    it('handles failure when server rejects quote credit request', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({ success: false, error: 'Invalid approver' }),
      } as unknown as Response);

      const result = await requestSellerQuoteCreditApproval('vendor-1', {
        amount: 0,
        approverName: 'Unknown',
        initiatorName: 'Govardhan',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid approver');
    });

    it('surfaces specific validation details from seller credit approval rejection', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({
          success: false,
          error: 'Validation failed on credit approval request.',
          details: { paymentAmount: 'Payment amount must be a positive number with up to 2 decimal places.' },
        }),
      } as unknown as Response);

      const result = await requestSellerQuoteCreditApproval('vendor-1', {
        requestType: 'Offline Payments',
        amount: 855.555,
        paymentAmount: 855.555,
        approverName: 'Sudheer Sir',
        initiatorName: 'Govardhan',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Payment amount must be a positive number with up to 2 decimal places.');
    });

    it('handles network throw during quote credit request', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Server offline'));
      const result = await requestSellerQuoteCreditApproval('vendor-1', {
        amount: 5,
        approverName: 'Sudheer Sir',
        initiatorName: 'Krishna',
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('Server offline');
    });
  });

  describe('addSellerQuoteCredits', () => {
    it('adds quote credits for seller successfully', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, message: '3 credits added', updatedBalance: 8 }),
      } as unknown as Response);

      const result = await addSellerQuoteCredits('vendor-1', {
        amount: 3,
        reason: 'Manual extension',
      });

      expect(result.success).toBe(true);
      expect(result.updatedBalance).toBe(8);
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/vendors/vendor-1/add-quote-credits',
        expect.objectContaining({ method: 'POST' })
      );
    });

    it('handles validation error when quote credits amount is out of range', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({ success: false, error: 'Amount must be between 1 and 5' }),
      } as unknown as Response);

      const result = await addSellerQuoteCredits('vendor-1', { amount: 6 });
      expect(result.success).toBe(false);
      expect(result.error).toBe('Amount must be between 1 and 5');
    });

    it('handles network throw when adding quote credits', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Connection reset'));
      const result = await addSellerQuoteCredits('vendor-1', { amount: 2 });
      expect(result.success).toBe(false);
      expect(result.error).toContain('Connection reset');
    });
  });

  describe('fetchSellerDirectoryKPIStats', () => {
    it('fetches live seller directory KPI stats successfully', async () => {
      const mockKPI = { success: true, totalSuppliers: 650, networkSuppliers: 450, buyerUploaded: 200, verifiedActive: 500 };
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => mockKPI,
      } as unknown as Response);

      const res = await fetchSellerDirectoryKPIStats();
      expect(res).toEqual(mockKPI);
      expect(global.fetch).toHaveBeenCalledWith('/api/vendors/kpi-stats', expect.any(Object));
    });

    it('returns error object when json format is invalid or response is empty', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => null,
      } as unknown as Response);

      const resNull = await fetchSellerDirectoryKPIStats();
      expect(resNull.success).toBe(false);
      expect(resNull.totalSuppliers).toBe(0);

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ invalid: true }),
      } as unknown as Response);

      const res = await fetchSellerDirectoryKPIStats();
      expect(res.success).toBe(false);
      expect(res.totalSuppliers).toBe(0);
      expect(res.error).toBe('Invalid KPI stats response');
    });

    it('handles network throw when fetching seller KPI stats', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('Network error'));
      const res = await fetchSellerDirectoryKPIStats();
      expect(res.success).toBe(false);
      expect(res.totalSuppliers).toBe(0);
      expect(res.error).toBe('Network error');

      global.fetch = jest.fn().mockRejectedValue({});
      const resNoMsg = await fetchSellerDirectoryKPIStats();
      expect(resNoMsg.success).toBe(false);
      expect(resNoMsg.error).toBe('Failed to fetch seller KPI stats.');
    });
  });

  describe('fetchSubscriptionVendorsPage', () => {
    it('fetches paginated subscription vendors with optional search, limit, offset, and signal', async () => {
      const controller = new AbortController();
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, data: [{ id: 'v1' }], totalCount: 1 }),
      } as unknown as Response);

      const res = await fetchSubscriptionVendorsPage({ search: '  acme  ', limit: 25, offset: 5, signal: controller.signal });
      expect(res).toEqual({ success: true, data: [{ id: 'v1' }], totalCount: 1 });
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/vendors/subscription-vendors?search=acme&limit=25&offset=5',
        expect.objectContaining({ method: 'GET', signal: controller.signal })
      );

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, data: [{ id: 'v2' }] }),
      } as unknown as Response);
      const resNoTotal = await fetchSubscriptionVendorsPage();
      expect(resNoTotal).toEqual({ success: true, data: [{ id: 'v2' }], totalCount: 1 });
    });

    it('returns failure on non-ok response, invalid payload, and network errors', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ error: 'Forbidden' }),
      } as unknown as Response);
      expect(await fetchSubscriptionVendorsPage()).toEqual({ success: false, data: [], error: 'Forbidden' });

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ success: false }),
      } as unknown as Response);
      expect(await fetchSubscriptionVendorsPage()).toEqual({
        success: false,
        data: [],
        error: 'Failed to fetch subscription vendors',
      });

      global.fetch = jest.fn().mockRejectedValue(new Error('offline'));
      expect(await fetchSubscriptionVendorsPage()).toEqual({ success: false, data: [], error: 'offline' });

      global.fetch = jest.fn().mockRejectedValue({});
      expect(await fetchSubscriptionVendorsPage()).toEqual({
        success: false,
        data: [],
        error: 'Failed to fetch subscription vendors.',
      });
    });
  });
});

describe('createCreditApprovalIdempotencyKey without a secure random source', () => {
  it('throws the secure-ID message instead of falling back to Math.random', () => {
    const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
    try {
      expect(() => createCreditApprovalIdempotencyKey()).toThrow(UI_STRINGS.dataLoad.secureIdUnavailable);
    } finally {
      if (originalCrypto) Object.defineProperty(globalThis, 'crypto', originalCrypto);
    }
  });
});
