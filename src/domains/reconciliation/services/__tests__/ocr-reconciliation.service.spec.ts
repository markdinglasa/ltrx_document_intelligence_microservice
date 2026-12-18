import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { OCR_BATCH_QUEUE, OCR_PROCESSING_QUEUE } from '../../../../shared/common/ocr-enums.js';
import DocumentEntity from '../../../../shared/infrastructure/database/entities/document.entity.js';
import TransactionServiceEntity from '../../../../shared/infrastructure/database/entities/transaction-service.entity.js';
import { ParentOcrCompletionService } from '../../../queue/services/parent-ocr-completion.service.js';
import { OcrReconciliationService } from '../ocr-reconciliation.service.js';
import { CronManagementService } from '../../../../shared/cron/cron-management.service.js';

describe('OcrReconciliationService', () => {
  let service: OcrReconciliationService;
  let mockBatchQueue: any;
  let mockProcessingQueue: any;
  let mockDocumentRepo: any;
  let mockTransactionServiceRepo: any;
  let mockParentOcrCompletionService: any;

  beforeEach(async () => {
    mockBatchQueue = {
      add: jest.fn().mockResolvedValue({ id: 'batch-reconcile-job' }),
    };

    mockProcessingQueue = {
      add: jest.fn().mockResolvedValue({ id: 'processing-reconcile-job' }),
    };

    mockDocumentRepo = {
      find: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockTransactionServiceRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'tx-srv-1', serviceId: 'srv-100' }),
    };
    mockParentOcrCompletionService = {
      completeParentIfReady: jest.fn().mockResolvedValue({ state: 'NO_CHILDREN', childCount: 0 }),
    };

    const mockCronQueue = {
      add: jest.fn(),
      getRepeatableJobs: jest.fn().mockResolvedValue([]),
      removeRepeatableByKey: jest.fn(),
    };

    const mockCronManagementService = {
      registerCronJob: jest.fn().mockResolvedValue(undefined),
      isCronJobPaused: jest.fn().mockResolvedValue(false),
      recordLastExecution: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OcrReconciliationService,
        { provide: getQueueToken(OCR_BATCH_QUEUE), useValue: mockBatchQueue },
        { provide: getQueueToken(OCR_PROCESSING_QUEUE), useValue: mockProcessingQueue },
        { provide: getRepositoryToken(DocumentEntity), useValue: mockDocumentRepo },
        {
          provide: getRepositoryToken(TransactionServiceEntity),
          useValue: mockTransactionServiceRepo,
        },
        { provide: ParentOcrCompletionService, useValue: mockParentOcrCompletionService },
        { provide: getQueueToken('ocr-reconciliation'), useValue: mockCronQueue },
        { provide: CronManagementService, useValue: mockCronManagementService },
      ],
    }).compile();

    service = module.get<OcrReconciliationService>(OcrReconciliationService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('reconcilePendingDocuments', () => {
    it('should return 0 counts when no stuck documents exist', async () => {
      mockDocumentRepo.find.mockResolvedValueOnce([]);

      const result = await service.reconcilePendingDocuments(15, 50);

      expect(result).toEqual({
        scanned: 0,
        enqueuedBatch: 0,
        enqueuedSingle: 0,
        skipped: 0,
      });
      expect(mockBatchQueue.add).not.toHaveBeenCalled();
      expect(mockProcessingQueue.add).not.toHaveBeenCalled();
    });

    it('should route COMPOSITE stuck documents to batch queue and update notes', async () => {
      const stuckCompositeDoc = {
        id: 'doc-comp-1',
        transactionId: 'tx-1',
        transactionServiceId: 'tx-srv-1',
        category: 'COMPOSITE',
        userId: 'user-1',
        fileURL: 'transactions/tx-1/doc.pdf',
        originalFileName: 'composite.pdf',
        fileSize: 5000,
        type: 'application/pdf',
        notes: 'OCR - Processing',
      };

      mockDocumentRepo.find.mockResolvedValueOnce([stuckCompositeDoc]);

      const result = await service.reconcilePendingDocuments(15, 50);

      expect(result.scanned).toBe(1);
      expect(result.enqueuedBatch).toBe(1);
      expect(result.enqueuedSingle).toBe(0);
      expect(mockDocumentRepo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            isOCR: true,
            ocrProcessed: false,
          }),
        }),
      );
      expect(mockBatchQueue.add).toHaveBeenCalledTimes(1);
      expect(mockDocumentRepo.update).toHaveBeenCalledWith('doc-comp-1', {
        notes: expect.stringContaining('Reconciliation Attempt 1'),
      });
    });

    it('should route REQUIREMENT stuck documents to processing queue', async () => {
      const stuckReqDoc = {
        id: 'doc-req-1',
        transactionId: 'tx-1',
        transactionServiceId: 'tx-srv-1',
        category: 'REQUIREMENT',
        requirementId: 'req-99',
        userId: 'user-1',
        fileURL: 'transactions/tx-1/req.pdf',
        originalFileName: 'req.pdf',
        fileSize: 2000,
        type: 'application/pdf',
        notes: null,
      };

      mockDocumentRepo.find.mockResolvedValueOnce([stuckReqDoc]);

      const result = await service.reconcilePendingDocuments(15, 50);

      expect(result.scanned).toBe(1);
      expect(result.enqueuedBatch).toBe(0);
      expect(result.enqueuedSingle).toBe(1);
      expect(mockProcessingQueue.add).toHaveBeenCalledTimes(1);
    });

    it('finalizes a composite parent with terminal children instead of re-enqueuing it', async () => {
      mockDocumentRepo.find.mockResolvedValueOnce([
        {
          id: 'doc-completed-parent',
          transactionId: 'tx-1',
          category: 'COMPOSITE',
          userId: 'user-1',
          fileURL: 'transactions/tx-1/composite.pdf',
          notes: 'OCR - Processing',
        },
      ]);
      mockParentOcrCompletionService.completeParentIfReady.mockResolvedValueOnce({
        state: 'WARNING',
        childCount: 2,
      });

      const result = await service.reconcilePendingDocuments(15, 50);

      expect(result).toEqual({ scanned: 1, enqueuedBatch: 0, enqueuedSingle: 0, skipped: 1 });
      expect(mockBatchQueue.add).not.toHaveBeenCalled();
      expect(mockParentOcrCompletionService.completeParentIfReady).toHaveBeenCalledWith(
        expect.objectContaining({ parentDocumentId: 'doc-completed-parent' }),
      );
    });

    it('does not re-enqueue a composite parent while child OCR is active', async () => {
      mockDocumentRepo.find.mockResolvedValueOnce([
        {
          id: 'doc-active-parent',
          transactionId: 'tx-1',
          category: 'COMPOSITE',
          userId: 'user-1',
          fileURL: 'transactions/tx-1/composite.pdf',
          notes: 'OCR - Processing',
        },
      ]);
      mockParentOcrCompletionService.completeParentIfReady.mockResolvedValueOnce({
        state: 'PENDING',
        childCount: 1,
      });

      const result = await service.reconcilePendingDocuments(15, 50);

      expect(result).toEqual({ scanned: 1, enqueuedBatch: 0, enqueuedSingle: 0, skipped: 1 });
      expect(mockBatchQueue.add).not.toHaveBeenCalled();
    });

    it('should skip and mark permanently failed when retry count reaches max (3)', async () => {
      const maxRetriedDoc = {
        id: 'doc-fail-1',
        transactionId: 'tx-1',
        category: 'COMPOSITE',
        userId: 'user-1',
        fileURL: 'transactions/tx-1/corrupted.pdf',
        notes: 'OCR - Reconciled (Reconciliation Attempt 3)',
      };

      mockDocumentRepo.find.mockResolvedValueOnce([maxRetriedDoc]);

      const result = await service.reconcilePendingDocuments(15, 50);

      expect(result.skipped).toBe(1);
      expect(result.enqueuedBatch).toBe(0);
      expect(mockBatchQueue.add).not.toHaveBeenCalled();
      expect(mockDocumentRepo.update).toHaveBeenCalledWith(
        'doc-fail-1',
        expect.objectContaining({
          ocrProcessed: true,
          notes: 'OCR - Failed (Max retries exceeded)',
        }),
      );
    });
  });
});
