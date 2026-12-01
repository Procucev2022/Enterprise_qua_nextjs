// ==============================================================================
// VENDOR INGESTION CONTROLLER & ROUTES TEST SUITE
// ==============================================================================

const controller = require('../src/controllers/vendorIngestionController');
const largeFileIngestionService = require('../src/services/largeFileIngestionService');
const queries = require('../src/db/vendorIngestionQueries');

describe('vendorIngestionController unit tests', () => {
  let mockReq, mockRes, mockNext;

  beforeEach(() => {
    mockReq = {
      user: { sub: 'usr-1', organizationId: 'org-1' },
      params: { sessionId: 'sess-1', jobId: 'job-1' },
      body: {},
      query: {},
    };
    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    mockNext = jest.fn();
    jest.clearAllMocks();
  });

  describe('cancelIngestionJob', () => {
    it('successfully cancels active job and returns 200', async () => {
      jest.spyOn(largeFileIngestionService, 'cancelJob').mockResolvedValueOnce(true);

      await controller.cancelIngestionJob(mockReq, mockRes, mockNext);

      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: { cancelled: true },
      });
    });

    it('handles unexpected errors and passes to next middleware', async () => {
      const err = new Error('Cancel failed');
      jest.spyOn(largeFileIngestionService, 'cancelJob').mockRejectedValueOnce(err);

      await controller.cancelIngestionJob(mockReq, mockRes, mockNext);

      expect(mockNext).toHaveBeenCalledWith(err);
    });
  });

  describe('startIngestionJob', () => {
    it('starts an ingestion job and returns 202', async () => {
      mockReq.body = { rows: [{ companyName: 'V1' }], fileName: 'v.xlsx', jobType: 'VENDOR_MASTER' };
      jest.spyOn(largeFileIngestionService, 'startIngestionJob').mockResolvedValueOnce({ id: 'job-1' });

      await controller.startIngestionJob(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(202);
      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: { job: { id: 'job-1' } },
      });
    });

    it('handles error in startIngestionJob and passes to next middleware', async () => {
      const err = new Error('Job start fail');
      jest.spyOn(largeFileIngestionService, 'startIngestionJob').mockRejectedValueOnce(err);

      await controller.startIngestionJob(mockReq, mockRes, mockNext);

      expect(mockNext).toHaveBeenCalledWith(err);
    });
  });

  describe('getActiveJobStatus & getJobById', () => {
    it('returns active job status', async () => {
      mockReq.query = { type: 'VENDOR_MASTER' };
      jest.spyOn(largeFileIngestionService, 'getJobStatus').mockResolvedValueOnce({ id: 'job-act' });

      await controller.getActiveJobStatus(mockReq, mockRes, mockNext);

      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: { job: { id: 'job-act' } },
      });
    });

    it('returns 404 if job by id is not found', async () => {
      jest.spyOn(largeFileIngestionService, 'getJobStatus').mockResolvedValueOnce(null);

      await controller.getJobById(mockReq, mockRes, mockNext);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: false, error: 'Ingestion job not found' })
      );
    });

    it('returns 200 with job by id', async () => {
      jest.spyOn(largeFileIngestionService, 'getJobStatus').mockResolvedValueOnce({ id: 'job-1' });

      await controller.getJobById(mockReq, mockRes, mockNext);

      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: { job: { id: 'job-1' } },
      });
    });
  });

  describe('categorizeDirect', () => {
    it('executes direct AI categorization and returns 200 with result', async () => {
      const vendorIngestionService = require('../src/services/vendorIngestionService');
      jest.spyOn(vendorIngestionService, 'runDirectCategorization').mockResolvedValueOnce({
        job: { id: 'job-1', status: 'COMPLETED' },
        mappings: [{ id: 'm-1' }],
      });

      await controller.categorizeDirect(mockReq, mockRes, mockNext);

      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: expect.objectContaining({
          job: expect.objectContaining({ status: 'COMPLETED' }),
          mappings: expect.any(Array),
        }),
      });
    });

    it('handles error in categorizeDirect and responds with error', async () => {
      const vendorIngestionService = require('../src/services/vendorIngestionService');
      const err = new Error('Categorization failed');
      jest.spyOn(vendorIngestionService, 'runDirectCategorization').mockRejectedValueOnce(err);

      await controller.categorizeDirect(mockReq, mockRes, mockNext);

      expect(mockNext).toHaveBeenCalledWith(err);
    });
  });

  describe('clearPoDump', () => {
    it('clears PO dump and returns 200 with updated session', async () => {
      const vendorIngestionService = require('../src/services/vendorIngestionService');
      jest.spyOn(vendorIngestionService, 'clearSessionPoDump').mockResolvedValueOnce({
        id: 'sess-1',
        poRowCount: 0,
        poFileName: null,
      });

      await controller.clearPoDump(mockReq, mockRes, mockNext);

      expect(mockRes.json).toHaveBeenCalledWith({
        success: true,
        data: expect.objectContaining({ poRowCount: 0, poFileName: null }),
      });
    });

    it('handles error in clearPoDump and passes to error responder', async () => {
      const vendorIngestionService = require('../src/services/vendorIngestionService');
      const err = new Error('Clear failed');
      jest.spyOn(vendorIngestionService, 'clearSessionPoDump').mockRejectedValueOnce(err);

      await controller.clearPoDump(mockReq, mockRes, mockNext);

      expect(mockNext).toHaveBeenCalledWith(err);
    });
  });
});
