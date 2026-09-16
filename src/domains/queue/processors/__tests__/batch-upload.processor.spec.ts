import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { OCR_PROCESSING_QUEUE } from '../../../../shared/common/ocr-enums.js';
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
import { PdfSplitterService } from '../../../../shared/utils/pdf-splitter.service.js';
import { DocumentConversionService } from '../../../../shared/utils/document-conversion.service.js';
import { ValidationService } from '../../../validation/services/validation.service.js';
import { RequirementDocumentGuardService } from '../../../validation/services/requirement-document-guard.service.js';
import { OCRFailureReason } from '../../../../shared/common/ocr-enums.js';
import { BatchUploadProcessor } from '../batch-upload.processor.js';
import { DocumentRoutingNotificationService } from '../../services/document-routing-notification.service.js';
import { ParentOcrCompletionService } from '../../services/parent-ocr-completion.service.js';
import { OcrPipelineService } from '../../../ocr/services/ocr-pipeline.service.js';

describe('BatchUploadProcessor', () => {
  let processor: BatchUploadProcessor;
  let mockS3Service: any;
  let mockTextractService: any;
  let mockClassificationService: any;
  let mockPdfSplitterService: any;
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
      extractTextFromS3: jest.fn().mockResolvedValue({
        text: 'Page 1 text\nPage 2 text',
        confidence: 95,
        blocks: [
          { text: 'Page 1 text', confidence: 95, pageNumber: 1 },
          { text: 'Page 2 text', confidence: 95, pageNumber: 2 },
        ],
      }),
    };

    mockClassificationService = {
      classifyMultiPageDocument: jest.fn().mockResolvedValue([
        { requirementId: 'req-1', requirementName: 'Requirement 1', pages: [1], confidence: 0.9 },
        { requirementId: 'req-2', requirementName: 'Requirement 2', pages: [2], confidence: 0.9 },
      ]),
    };

    mockPdfSplitterService = {
      getPageCount: jest.fn().mockResolvedValue(2),
      splitByPages: jest.fn().mockResolvedValue([
        { label: 'Requirement 1', buffer: Buffer.from('req 1 pdf') },
        { label: 'Requirement 2', buffer: Buffer.from('req 2 pdf') },
      ]),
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
        const decision = {
          allowed: true,
          outcome: 'ACCEPT',
          category: 'REQUIREMENT',
          requirementId: 'req-1',
        };
        return {
          decision,
          result: await operation(decision, { getRepository: jest.fn(() => mockDocRepo) }),
        };
      }),
    };

    mockAuditTrailService = { create: jest.fn().mockResolvedValue({ success: true }) };
    mockOcrHistoryRepo = {
      create: jest.fn((dto) => dto),
      save: jest.fn((entity) => Promise.resolve(entity)),
    };

    mockOcrQueue = {
      add: jest.fn().mockResolvedValue({ id: 'job-1' }),
    };
    mockDocumentRoutingNotificationService = { publish: jest.fn().mockResolvedValue(undefined) };
    mockParentOcrCompletionService = {
      completeParentIfReady: jest.fn().mockResolvedValue({ state: 'PENDING', childCount: 1 }),
    };
    mockNotificationQueue = { add: jest.fn().mockResolvedValue({ id: 'notification-1' }) };

    mockDocRepo = {
      create: jest.fn((dto) => ({ id: `doc-${Math.random()}`, ...dto })),
      save: jest.fn((entity) => Promise.resolve(entity)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      count: jest.fn().mockResolvedValue(0),
    };

    mockReqRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 'req-1',
        name: 'Requirement 1',
        fileNameFormat: '{applicant_name}_{requirement_name}_{date}',
      }),
    };

    mockTxRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 'tx-100',
        transactionNumber: 'TXN-100',
        user: { firstName: 'Juan', lastName: 'Dela Cruz' },
      }),
    };

    mockTxServiceRepo = {
      findOne: jest.fn().mockResolvedValue(null),
    };

    mockClassificationAuditService = {
      logClassification: jest.fn().mockResolvedValue({ id: 'audit-batch-1' }),
    };

    const mockOcrPipelineService = {
      processOcrWithLayoutFallback: jest.fn().mockImplementation(async (buffer: Buffer, fileName: string, s3Key?: string) => {
        if (s3Key) {
          return mockTextractService.extractTextFromS3(s3Key);
        }
        return mockTextractService.extractText(buffer);
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BatchUploadProcessor,
        { provide: S3Service, useValue: mockS3Service },
        { provide: TextractService, useValue: mockTextractService },
        { provide: OcrPipelineService, useValue: mockOcrPipelineService },
        { provide: ClassificationService, useValue: mockClassificationService },
        { provide: PdfSplitterService, useValue: mockPdfSplitterService },
        { provide: DocumentConversionService, useValue: mockDocumentConversionService },
        { provide: ValidationService, useValue: mockValidationService },
        { provide: RequirementDocumentGuardService, useValue: mockRequirementDocumentGuardService },
        { provide: AuditTrailService, useValue: mockAuditTrailService },
        { provide: ClassificationAuditService, useValue: mockClassificationAuditService },
        {
          provide: DocumentRoutingNotificationService,
          useValue: mockDocumentRoutingNotificationService,
        },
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
    it('marks a password-protected composite document unreadable without calling Textract or creating children', async () => {
      mockValidationService.detectUnreadableConditions.mockReturnValueOnce({
        isReadable: false,
        failureReason: OCRFailureReason.PASSWORD_PROTECTED,
      });

      const mockJob = {
        id: 'batch-password-job',
        data: {
          transactionId: 'tx-100',
          transactionServiceId: 'tx-srv-100',
          serviceId: 'srv-1',
          userId: 'user-1',
          documentId: 'parent-doc-1',
          s3Key: 'protected.pdf',
          fileName: 'protected.pdf',
          fileSize: 10000,
          fileType: 'application/pdf',
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result).toEqual({
        success: false,
        reason: OCRFailureReason.PASSWORD_PROTECTED,
      });
      expect(mockTextractService.extractTextFromS3).not.toHaveBeenCalled();
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        'parent-doc-1',
        expect.objectContaining({
          ocrProcessed: true,
          ocrProcessFailedReason: OCRFailureReason.PASSWORD_PROTECTED,
        }),
      );
      expect(mockOcrQueue.add).not.toHaveBeenCalled();
    });

    it('marks an empty Textract result unreadable before classification', async () => {
      mockTextractService.extractTextFromS3.mockResolvedValueOnce({
        text: '   ',
        confidence: 0,
        blocks: [],
      });
      const mockJob = {
        data: {
          transactionId: 'tx-100',
          userId: 'user-1',
          documentId: 'parent-empty-doc',
          s3Key: 'blank.pdf',
          fileName: 'blank.pdf',
          fileType: 'application/pdf',
        },
      } as unknown as Job;

      await expect(processor.process(mockJob)).resolves.toEqual({
        success: false,
        reason: OCRFailureReason.TEXT_EXTRACTION_FAILED,
      });
      expect(mockClassificationService.classifyMultiPageDocument).not.toHaveBeenCalled();
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        'parent-empty-doc',
        expect.objectContaining({
          ocrProcessed: true,
          ocrProcessFailedReason: OCRFailureReason.TEXT_EXTRACTION_FAILED,
        }),
      );
    });

    it('marks a low-confidence composite unreadable before classification', async () => {
      mockTextractService.extractTextFromS3.mockResolvedValueOnce({
        text: 'barely readable text',
        confidence: 10,
        blocks: [{ text: 'barely readable text', confidence: 10, pageNumber: 1 }],
      });
      const mockJob = {
        data: {
          transactionId: 'tx-100',
          userId: 'user-1',
          documentId: 'parent-blurred-doc',
          s3Key: 'blurred.pdf',
          fileName: 'blurred.pdf',
          fileType: 'application/pdf',
        },
      } as unknown as Job;

      await expect(processor.process(mockJob)).resolves.toEqual({
        success: false,
        reason: OCRFailureReason.UNREADABLE_SCAN,
      });
      expect(mockClassificationService.classifyMultiPageDocument).not.toHaveBeenCalled();
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        'parent-blurred-doc',
        expect.objectContaining({
          ocrProcessed: true,
          ocrProcessFailedReason: OCRFailureReason.UNREADABLE_SCAN,
        }),
      );
    });

    it('should split composite PDF into separate documents, format filenames and enqueue each for OCR', async () => {
      const mockJob = {
        data: {
          transactionId: 'tx-100',
          transactionServiceId: 'tx-srv-100',
          serviceId: 'srv-1',
          userId: 'user-1',
          s3Key: 'composite.pdf',
          fileName: 'composite.pdf',
          fileSize: 10000,
          fileType: 'application/pdf',
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(true);
      expect(result.splitCount).toBe(2);
      expect(mockClassificationService.classifyMultiPageDocument).toHaveBeenCalledWith(
        expect.any(Array),
        'srv-1',
        {
          buyerName: 'Juan Dela Cruz',
          applicantName: 'Juan Dela Cruz',
          transactionNumber: 'TXN-100',
          ocrConfidence: 95,
          fileName: 'composite.pdf',
        },
      );
      expect(mockPdfSplitterService.splitByPages).toHaveBeenCalled();
      expect(mockS3Service.uploadFile).toHaveBeenCalledTimes(2);
      expect(mockDocRepo.save).toHaveBeenCalledTimes(2);
      expect(mockOcrQueue.add).toHaveBeenCalledTimes(2);
    });

    it('finalizes a parent warning once when every composite child is routed to Other Files', async () => {
      mockClassificationService.classifyMultiPageDocument.mockResolvedValueOnce([
        {
          requirementId: null,
          requirementName: 'Other Unclassified Pages',
          pages: [1, 2],
          confidence: 0,
        },
      ]);
      mockPdfSplitterService.splitByPages.mockResolvedValueOnce([
        { label: 'Other Unclassified Pages', buffer: Buffer.from('other-pages') },
      ]);

      const mockJob = {
        data: {
          documentId: 'parent-other-files',
          transactionId: 'tx-100',
          transactionServiceId: 'tx-srv-100',
          userId: 'user-1',
          s3Key: 'composite.pdf',
          fileName: 'composite.pdf',
          fileType: 'application/pdf',
        },
      } as unknown as Job;

      await processor.process(mockJob);

      expect(mockDocumentRoutingNotificationService.publish).not.toHaveBeenCalled();
      expect(mockParentOcrCompletionService.completeParentIfReady).toHaveBeenCalledWith({
        parentDocumentId: 'parent-other-files',
        transactionId: 'tx-100',
        userId: 'user-1',
      });
    });

    it('finalizes INVALID_DOCUMENT_TYPE as unsupported content without retrying', async () => {
      mockValidationService.detectUnreadableConditions.mockReturnValueOnce({ isReadable: true });
      mockTextractService.extractTextFromS3.mockRejectedValueOnce(
        new Error('Textract job textract-job-1 failed: INVALID_DOCUMENT_TYPE'),
      );

      const mockJob = {
        id: 'batch-invalid-type',
        attemptsMade: 0,
        opts: { attempts: 3 },
        data: {
          transactionId: 'tx-100',
          userId: 'user-1',
          documentId: 'parent-invalid-type',
          s3Key: 'invalid.pdf',
          fileName: 'invalid.pdf',
          fileSize: 10000,
          fileType: 'application/pdf',
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result).toEqual({
        success: false,
        reason: OCRFailureReason.UNSUPPORTED_CONTENT,
      });
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        'parent-invalid-type',
        expect.objectContaining({
          ocrProcessed: true,
          ocrConfidence: 0,
          ocrProcessFailedReason: OCRFailureReason.UNSUPPORTED_CONTENT,
          notes: 'OCR - Needs Replacement',
        }),
      );
      expect(mockOcrQueue.add).not.toHaveBeenCalled();
      expect(mockAuditTrailService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'OCR Document Not Readable',
          details: expect.stringContaining('file type is not supported'),
        }),
      );
      expect(mockNotificationQueue.add).toHaveBeenCalledWith(
        'ocr_status_update',
        expect.objectContaining({
          payload: expect.objectContaining({
            reasonCode: 'UNSUPPORTED_CONTENT',
            canReplace: true,
            canRetry: false,
            message: expect.not.stringContaining('INVALID_DOCUMENT_TYPE'),
          }),
        }),
      );
    });

    it('should route segment to OTHER_FILES when requirement has reached maxFiles limit', async () => {
      // Simulate req-1 having reached maxFiles
      mockReqRepo.findOne.mockImplementation(({ where }: any) => {
        if (where.id === 'req-1') {
          return Promise.resolve({ id: 'req-1', name: 'Requirement 1', maxFiles: 1 });
        }
        return Promise.resolve({ id: 'req-2', name: 'Requirement 2', maxFiles: 5 });
      });

      // Existing count is 1 for req-1 (limit reached), 0 for req-2
      mockDocRepo.count.mockImplementation(({ where }: any) => {
        if (where.requirementId === 'req-1') return Promise.resolve(1);
        return Promise.resolve(0);
      });
      mockRequirementDocumentGuardService.withAssignmentGuard.mockImplementation(
        async (
          request: { requirementId: string },
          operation: (decision: unknown, manager: unknown) => Promise<unknown>,
        ) => {
          const decision =
            request.requirementId === 'req-1'
              ? {
                  allowed: false,
                  outcome: 'MAX_FILES_REACHED',
                  category: 'OTHER_FILES',
                  requirementId: null,
                  message:
                    "Max files (1) limit reached for requirement 'Requirement 1'. Placed in Other Files.",
                }
              : {
                  allowed: true,
                  outcome: 'ACCEPT',
                  category: 'REQUIREMENT',
                  requirementId: request.requirementId,
                };
          return {
            decision,
            result: await operation(decision, { getRepository: jest.fn(() => mockDocRepo) }),
          };
        },
      );

      const mockJob = {
        data: {
          transactionId: 'tx-100',
          transactionServiceId: 'tx-srv-100',
          serviceId: 'srv-1',
          userId: 'user-1',
          s3Key: 'composite.pdf',
          fileName: 'composite.pdf',
          fileSize: 10000,
          fileType: 'application/pdf',
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(true);
      // Segment 1 should be created with category OTHER_FILES and requirementId null
      expect(mockDocRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'OTHER_FILES',
          requirementId: null,
          notes: expect.stringContaining('Max files (1) limit reached'),
        }),
      );
      // Segment 2 should be created with category REQUIREMENT and requirementId req-2
      expect(mockDocRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'REQUIREMENT',
          requirementId: 'req-2',
        }),
      );
    });

    it('should gracefully update parent document state on processing failure', async () => {
      mockS3Service.downloadFile.mockRejectedValueOnce(new Error('S3 download network error'));

      const mockJob = {
        data: {
          documentId: 'parent-doc-123',
          transactionId: 'tx-100',
          userId: 'user-1',
          s3Key: 'composite.pdf',
          fileName: 'composite.pdf',
          fileSize: 10000,
          fileType: 'application/pdf',
        },
      } as unknown as Job;

      await expect(processor.process(mockJob)).rejects.toThrow('S3 download network error');

      expect(mockDocRepo.update).toHaveBeenCalledWith(
        'parent-doc-123',
        expect.objectContaining({
          ocrProcessed: true,
          ocrProcessFailedReason: 'OCR_PROCESSING_FAILED: S3 download network error',
          notes: 'OCR - Processing Failed',
        }),
      );
    });

    it('should ignore hallucinated page numbers and route unassigned orphan pages to OTHER_FILES', async () => {
      // Document has 3 pages
      mockPdfSplitterService.getPageCount.mockResolvedValue(3);

      // AI returns page 1 for req-1, and invalid page 99 for req-2. Page 2 and 3 are unassigned!
      mockClassificationService.classifyMultiPageDocument.mockResolvedValue([
        { requirementId: 'req-1', requirementName: 'Requirement 1', pages: [1], confidence: 0.95 },
        { requirementId: 'req-2', requirementName: 'Requirement 2', pages: [99], confidence: 0.8 },
      ]);

      mockPdfSplitterService.splitByPages.mockImplementation(async (_buf: any, groups: any[]) => {
        return groups.map((g: any) => ({
          label: g.label,
          buffer: Buffer.from(`${g.label} buffer`),
          pages: g.pages,
        }));
      });

      const mockJob = {
        data: {
          transactionId: 'tx-100',
          userId: 'user-1',
          s3Key: 'composite.pdf',
          fileName: 'composite.pdf',
          fileSize: 10000,
          fileType: 'application/pdf',
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(true);
      // Requirement 1 has valid page [0]
      // Requirement 2 had [99] which was invalid -> skipped!
      // Orphan pages [1, 2] (pages 2 and 3) -> collected into 'Other Unclassified Pages'
      expect(result.splitCount).toBe(2);

      expect(mockPdfSplitterService.splitByPages).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.arrayContaining([
          expect.objectContaining({ label: 'Requirement 1', pages: [0] }),
          expect.objectContaining({ label: 'Other Unclassified Pages', pages: [1, 2] }),
        ]),
      );
      expect(mockDocumentRoutingNotificationService.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: 'ORPHAN_PAGE',
          transactionId: 'tx-100',
        }),
      );
    });

    it('should gracefully handle non-recoverable TypeError reading node without crashing BullMQ', async () => {
      mockPdfSplitterService.splitByPages.mockRejectedValueOnce(
        new TypeError("Cannot read properties of undefined (reading 'node')"),
      );

      const mockJob = {
        id: 'job-err-1',
        data: {
          documentId: 'doc-node-err',
          transactionId: 'tx-100',
          userId: 'user-1',
          s3Key: 'composite.pdf',
          fileName: 'composite.pdf',
          fileSize: 10000,
          fileType: 'application/pdf',
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(false);
      expect(result.reason).toContain("reading 'node'");

      expect(mockDocRepo.update).toHaveBeenCalledWith(
        'doc-node-err',
        expect.objectContaining({
          ocrProcessed: true,
          ocrProcessFailedReason: 'Corrupted File',
          notes: 'OCR - Needs Replacement',
        }),
      );
    });
  });
});
