import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { OCR_PROCESSING_QUEUE, OCRFailureReason } from '../../../../shared/common/ocr-enums.js';
import { AuditTrailService } from '../../../../shared/contracts/audit-trail.service.abstract.js';
import { S3Service } from '../../../../shared/infrastructure/aws/s3.service.js';
import { TextractService } from '../../../../shared/infrastructure/aws/textract.service.js';
import DocumentEntity from '../../../../shared/infrastructure/database/entities/document.entity.js';
import OCRRequestHistoryEntity from '../../../../shared/infrastructure/database/entities/ocr-request-history.entity.js';
import RequirementEntity from '../../../../shared/infrastructure/database/entities/requirement.entity.js';
import TransactionEntity from '../../../../shared/infrastructure/database/entities/transaction.entity.js';
import TransactionServiceEntity from '../../../../shared/infrastructure/database/entities/transaction-service.entity.js';
import { ClassificationAuditService } from '../../../classification/services/classification-audit.service.js';
import { ClassificationService } from '../../../classification/services/classification.service.js';
import { IPdfSplitterService } from '../../../../shared/utils/pdf-splitter.service.abstract.js';
import { IPdfMergeService } from '../../../../shared/utils/pdf-merge.service.abstract.js';
import { DocumentConversionService } from '../../../../shared/utils/document-conversion.service.js';
import { ValidationService } from '../../../validation/services/validation.service.js';
import { RequirementDocumentGuardService } from '../../../validation/services/requirement-document-guard.service.js';
import { BatchUploadProcessor } from '../batch-upload.processor.js';
import { DocumentRoutingNotificationService } from '../../services/document-routing-notification.service.js';
import { ParentOcrCompletionService } from '../../services/parent-ocr-completion.service.js';
import { OcrPipelineService } from '../../../ocr/services/ocr-pipeline.service.js';

describe('BatchUploadProcessor', () => {
  let processor: BatchUploadProcessor;
  let mockS3Service: any;
  let mockTextractService: any;
  let mockClassificationService: any;
  let mockPdfMergeService: any;
  let mockDocumentConversionService: any;
  let mockValidationService: any;
  let mockRequirementDocumentGuardService: any;
  let mockAuditTrailService: any;
  let mockOcrHistoryRepo: any;
  let mockClassificationAuditService: any;
  let mockOcrQueue: any;
  let mockDocRepo: any;
  let mockReqRepo: any;
  let mockTxRepo: any;
  let mockTxServiceRepo: any;
  let mockDocumentRoutingNotificationService: any;
  let mockNotificationQueue: any;
  let mockParentOcrCompletionService: any;

  beforeEach(async () => {
    mockS3Service = {
      downloadFile: jest.fn().mockResolvedValue(Buffer.from('composite pdf')),
      uploadFile: jest.fn().mockResolvedValue('split-key.pdf'),
    };

    mockTextractService = {
      extractTextFromS3: jest.fn(),
      extractText: jest.fn(),
    };

    mockClassificationService = {
      classifyMultiPageDocument: jest.fn().mockResolvedValue([
        { requirementId: 'req-1', requirementName: 'Requirement 1', pages: [1], confidence: 0.9 },
        { requirementId: 'req-2', requirementName: 'Requirement 2', pages: [2], confidence: 0.9 },
      ]),
    };

    mockPdfMergeService = {
      stitchPages: jest.fn().mockResolvedValue(Buffer.from('stitched pdf')),
    };

    mockDocumentConversionService = {
      convertToPdf: jest.fn().mockImplementation((buffer: Buffer) => Promise.resolve(buffer)),
    };

    mockValidationService = {
      detectUnreadableConditions: jest.fn().mockReturnValue({ isReadable: true }),
    };

    mockRequirementDocumentGuardService = {
      hashContent: jest.fn().mockReturnValue('split-hash'),
      withAssignmentGuard: jest.fn(async (_request, operation) => {
        const decision = { allowed: true, outcome: 'ACCEPT', category: 'REQUIREMENT', requirementId: 'req-1' };
        return { decision, result: await operation(decision, { getRepository: jest.fn(() => mockDocRepo) }) };
      }),
    };

    mockAuditTrailService = { create: jest.fn().mockResolvedValue({ success: true }) };
    mockOcrHistoryRepo = { create: jest.fn((dto) => dto), save: jest.fn((entity) => Promise.resolve(entity)) };

    mockOcrQueue = { add: jest.fn().mockResolvedValue({ id: 'job-1' }) };
    mockDocumentRoutingNotificationService = { publish: jest.fn().mockResolvedValue(undefined) };
    mockParentOcrCompletionService = { completeParentIfReady: jest.fn().mockResolvedValue({ state: 'PENDING', childCount: 1 }) };
    mockNotificationQueue = { add: jest.fn().mockResolvedValue({ id: 'notification-1' }) };

    mockDocRepo = {
      create: jest.fn((dto) => ({ id: `doc-${Math.random()}`, ...dto })),
      save: jest.fn((entity) => Promise.resolve(entity)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      count: jest.fn().mockResolvedValue(0),
    };

    mockReqRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'req-1', name: 'Requirement 1', fileNameFormat: '{applicant_name}_{requirement_name}_{date}' }),
    };

    mockTxRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'tx-100', transactionNumber: 'TXN-100', user: { firstName: 'Juan', lastName: 'Dela Cruz' } }),
    };

    mockTxServiceRepo = { findOne: jest.fn().mockResolvedValue(null) };

    mockClassificationAuditService = { logClassification: jest.fn().mockResolvedValue({ id: 'audit-batch-1' }) };

    const mockOcrPipelineService = {
      processOcrWithLayoutFallback: jest.fn().mockResolvedValue({
        text: 'Page 1 text\nPage 2 text',
        confidence: 95,
        blocks: [
          { text: 'Page 1 text', confidence: 95, pageNumber: 1 },
          { text: 'Page 2 text', confidence: 95, pageNumber: 2 },
        ],
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BatchUploadProcessor,
        { provide: S3Service, useValue: mockS3Service },
        { provide: TextractService, useValue: mockTextractService },
        { provide: OcrPipelineService, useValue: mockOcrPipelineService },
        { provide: ClassificationService, useValue: mockClassificationService },
        { provide: IPdfSplitterService, useValue: {} },
        { provide: IPdfMergeService, useValue: mockPdfMergeService },
        { provide: DocumentConversionService, useValue: mockDocumentConversionService },
        { provide: ValidationService, useValue: mockValidationService },
        { provide: RequirementDocumentGuardService, useValue: mockRequirementDocumentGuardService },
        { provide: AuditTrailService, useValue: mockAuditTrailService },
        { provide: ClassificationAuditService, useValue: mockClassificationAuditService },
        { provide: DocumentRoutingNotificationService, useValue: mockDocumentRoutingNotificationService },
        { provide: ParentOcrCompletionService, useValue: mockParentOcrCompletionService },
        { provide: getQueueToken(OCR_PROCESSING_QUEUE), useValue: mockOcrQueue },
        { provide: getQueueToken('notify_single_queue'), useValue: mockNotificationQueue },
        { provide: getRepositoryToken(DocumentEntity), useValue: mockDocRepo },
        { provide: getRepositoryToken(OCRRequestHistoryEntity), useValue: mockOcrHistoryRepo },
        { provide: getRepositoryToken(RequirementEntity), useValue: mockReqRepo },
        { provide: getRepositoryToken(TransactionEntity), useValue: mockTxRepo },
        { provide: getRepositoryToken(TransactionServiceEntity), useValue: mockTxServiceRepo },
      ],
    }).compile();

    processor = module.get<BatchUploadProcessor>(BatchUploadProcessor);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(processor).toBeDefined();
  });

  describe('process', () => {
    it('marks a password-protected composite document unreadable without crashing', async () => {
      mockValidationService.detectUnreadableConditions.mockReturnValueOnce({
        isReadable: false,
        failureReason: OCRFailureReason.PASSWORD_PROTECTED,
      });

      const mockJob = {
        id: 'batch-password-job',
        data: {
          transactionId: 'tx-100',
          userId: 'user-1',
          documentId: 'parent-doc-1',
          s3Key: 'protected.pdf',
          fileName: 'protected.pdf',
          fileSize: 10000,
          fileType: 'application/pdf',
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(false);
      expect(result.reason).toContain('Password Protected File');
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        'parent-doc-1',
        expect.objectContaining({ ocrProcessed: true, ocrProcessFailedReason: OCRFailureReason.PASSWORD_PROTECTED })
      );
    });

    it('should split composite PDF into separate documents, format filenames and enqueue each for OCR', async () => {
      const mockJob = {
        data: {
          transactionId: 'tx-100',
          transactionServiceId: 'tx-srv-100',
          serviceId: 'srv-1',
          userId: 'user-1',
          files: [
             { s3Key: '1.pdf', fileName: '1.pdf', fileSize: 10000, fileType: 'application/pdf' },
             { s3Key: '2.pdf', fileName: '2.pdf', fileSize: 10000, fileType: 'application/pdf' }
          ]
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(true);
      expect(result.splitCount).toBe(3);
      expect(mockClassificationService.classifyMultiPageDocument).toHaveBeenCalled();
      expect(mockPdfMergeService.stitchPages).toHaveBeenCalled();
      expect(mockS3Service.uploadFile).toHaveBeenCalledTimes(3);
      expect(mockDocRepo.save).toHaveBeenCalledTimes(3);
      expect(mockOcrQueue.add).toHaveBeenCalledTimes(2);
    });

    it('should bypass AI classification and group all pages when isClassificationEnabled is false', async () => {
      mockReqRepo.findOne.mockResolvedValueOnce({
        id: 'req-pinned',
        name: 'Pinned Requirement',
        isClassificationEnabled: false,
        fileNameFormat: '{requirement_name}_{date}',
      });

      const mockJob = {
        data: {
          transactionId: 'tx-100',
          transactionServiceId: 'tx-srv-100',
          serviceId: 'srv-1',
          userId: 'user-1',
          requirementId: 'req-pinned',
          files: [
            { s3Key: '1.pdf', fileName: '1.pdf', fileSize: 10000, fileType: 'application/pdf' },
          ],
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(true);
      expect(result.splitCount).toBe(1);
      expect(mockClassificationService.classifyMultiPageDocument).not.toHaveBeenCalled();
      expect(mockClassificationAuditService.logClassification).toHaveBeenCalledWith(
        expect.objectContaining({
          resolutionMethod: 'PINNED',
          evidenceCategory: 'USER_PINNED',
        }),
      );
    });

    it('should create fallback orphan pages when classification returns empty groups', async () => {
      mockClassificationService.classifyMultiPageDocument.mockResolvedValueOnce([]);

      const mockJob = {
        data: {
          transactionId: 'tx-100',
          transactionServiceId: 'tx-srv-100',
          serviceId: 'srv-1',
          userId: 'user-1',
          files: [
            { s3Key: '1.pdf', fileName: '1.pdf', fileSize: 10000, fileType: 'application/pdf' },
          ],
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(true);
      expect(result.splitCount).toBe(1);
      expect(mockClassificationAuditService.logClassification).toHaveBeenCalledWith(
        expect.objectContaining({
          resolutionMethod: 'FALLBACK_ORPHAN_PAGES',
          requiresManualReview: true,
        }),
      );
    });
  });
});
