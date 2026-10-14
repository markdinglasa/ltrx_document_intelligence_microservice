import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import {
  OCRAuditAction,
  OCRFailureReason,
  OCRHistoryStatus,
  OCRStatus,
} from '../../../../shared/common/ocr-enums.js';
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
import { ExtractionService } from '../../../extraction/services/extraction.service.js';
import { ValidationService } from '../../../validation/services/validation.service.js';
import { RequirementDocumentGuardService } from '../../../validation/services/requirement-document-guard.service.js';
import { OcrProcessor } from '../ocr.processor.js';
import { DocumentRoutingNotificationService } from '../../services/document-routing-notification.service.js';
import { ParentOcrCompletionService } from '../../services/parent-ocr-completion.service.js';
import { DocumentImagePreprocessorService } from '../../../ocr/services/document-image-preprocessor.service.js';
import { IdLayoutAnalysisService } from '../../../ocr/services/id-layout-analysis.service.js';
import { OcrPipelineService } from '../../../ocr/services/ocr-pipeline.service.js';

describe('OcrProcessor', () => {
  let processor: OcrProcessor;
  let mockS3Service: any;
  let mockTextractService: any;
  let mockValidationService: any;
  let mockClassificationService: any;
  let mockExtractionService: any;
  let mockAuditTrailService: any;
  let mockClassificationAuditService: any;
  let mockOcrPipelineService: any;
  let mockDocRepo: any;
  let mockReqRepo: any;
  let mockOcrHistoryRepo: any;
  let mockTxRepo: any;
  let mockTxServiceRepo: any;
  let mockNotificationQueue: any;
  let mockParentOcrCompletionService: any;
  let mockRequirementDocumentGuardService: any;
  let mockDocumentRoutingNotificationService: any;
  let mockDocumentImagePreprocessorService: any;

  const MOCK_DOC_ID = 'E8C6423E-F36B-1410-8D44-00E1D81F6239';
  const MOCK_TX_ID = '6A528C54-7827-48AC-AD78-5E064BEA959D';
  const MOCK_SERVICE_ID = '825585DE-714C-41DC-A8A7-7E3513F8F20E';
  const MOCK_USER_ID = 'AC5E56D5-53A3-4790-9F14-F31B95F2EC66';
  const MOCK_REQ_ID = '4C5DDBCB-890F-4C4F-B225-D5FDBA8DFE61';

  beforeEach(async () => {
    mockNotificationQueue = {
      add: jest.fn().mockResolvedValue({ id: 'job-1' }),
    };
    mockS3Service = {
      downloadFile: jest.fn().mockResolvedValue(Buffer.from('sample pdf content')),
    };

    mockTextractService = {
      extractText: jest.fn().mockResolvedValue({
        text: 'TRANSFER CERTIFICATE OF TITLE No. 123456',
        confidence: 98.5,
        blocks: [],
      }),
      extractTextFromS3: jest.fn().mockResolvedValue({
        text: 'TRANSFER CERTIFICATE OF TITLE No. 123456',
        confidence: 98.5,
        blocks: [],
      }),
    };

    mockValidationService = {
      detectUnreadableConditions: jest.fn().mockReturnValue({ isReadable: true }),
    };
    mockDocumentImagePreprocessorService = {
      preprocess: jest.fn().mockResolvedValue(Buffer.from('enhanced image')),
    };

    mockRequirementDocumentGuardService = {
      hashContent: jest.fn().mockReturnValue('content-hash'),
      withAssignmentGuard: jest.fn(async (_request, operation) => {
        const decision = {
          allowed: true,
          outcome: 'ACCEPT',
          category: 'REQUIREMENT',
          requirementId: MOCK_REQ_ID,
        };
        return {
          decision,
          result: await operation(decision, { getRepository: jest.fn(() => mockDocRepo) }),
        };
      }),
    };
    mockDocumentRoutingNotificationService = { publish: jest.fn().mockResolvedValue(undefined) };
    mockParentOcrCompletionService = {
      completeParentIfReady: jest.fn().mockResolvedValue({ state: 'COMPLETED', childCount: 1 }),
    };

    mockClassificationService = {
      classifyDocument: jest.fn().mockResolvedValue({
        requirementId: MOCK_REQ_ID,
        requirementName: 'Transfer Certificate of Title',
        confidence: 0.95,
      }),
    };

    mockExtractionService = {
      extractFields: jest
        .fn()
        .mockResolvedValue([{ field: 'Title No.', value: '123456', confidence: 0.99 }]),
      saveExtractedFields: jest.fn().mockResolvedValue([]),
    };

    mockAuditTrailService = {
      create: jest.fn().mockResolvedValue({ success: true }),
    };

    mockDocRepo = {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      count: jest.fn().mockResolvedValue(0),
    };

    mockReqRepo = {
      findOne: jest
        .fn()
        .mockResolvedValue({ id: MOCK_REQ_ID, name: 'Transfer Certificate of Title' }),
    };

    mockOcrHistoryRepo = {
      create: jest.fn((dto) => dto),
      save: jest.fn((entity) => Promise.resolve(entity)),
    };

    mockTxRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: MOCK_TX_ID,
        transactionNumber: 'TXN-100',
        user: { firstName: 'Juan', lastName: 'Dela Cruz' },
      }),
    };

    mockTxServiceRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 'ts-1',
        serviceId: MOCK_SERVICE_ID,
      }),
    };

    mockClassificationAuditService = {
      logClassification: jest.fn().mockResolvedValue({ id: 'audit-1' }),
    };

    const mockIdLayoutAnalysisService = {
      analyzeLayout: jest.fn().mockResolvedValue({
        normalizedPage: Buffer.from('mock-normalized'),
        regions: [],
      }),
    };

    mockOcrPipelineService = {
      processOcrWithLayoutFallback: jest.fn().mockImplementation(async (buffer: Buffer, fileName: string, s3Key?: string) => {
        if (fileName?.toLowerCase().endsWith('.pdf') && s3Key) {
          return mockTextractService.extractTextFromS3(s3Key);
        }
        return mockTextractService.extractText(buffer);
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OcrProcessor,
        { provide: S3Service, useValue: mockS3Service },
        { provide: TextractService, useValue: mockTextractService },
        { provide: ValidationService, useValue: mockValidationService },
        { provide: DocumentImagePreprocessorService, useValue: mockDocumentImagePreprocessorService },
        { provide: IdLayoutAnalysisService, useValue: mockIdLayoutAnalysisService },
        { provide: OcrPipelineService, useValue: mockOcrPipelineService },
        { provide: RequirementDocumentGuardService, useValue: mockRequirementDocumentGuardService },
        { provide: ClassificationService, useValue: mockClassificationService },
        { provide: ExtractionService, useValue: mockExtractionService },
        { provide: AuditTrailService, useValue: mockAuditTrailService },
        { provide: ClassificationAuditService, useValue: mockClassificationAuditService },
        {
          provide: DocumentRoutingNotificationService,
          useValue: mockDocumentRoutingNotificationService,
        },
        { provide: ParentOcrCompletionService, useValue: mockParentOcrCompletionService },
        { provide: getQueueToken('notify_single_queue'), useValue: mockNotificationQueue },
        { provide: getRepositoryToken(DocumentEntity), useValue: mockDocRepo },
        { provide: getRepositoryToken(RequirementEntity), useValue: mockReqRepo },
        { provide: getRepositoryToken(OCRRequestHistoryEntity), useValue: mockOcrHistoryRepo },
        { provide: getRepositoryToken(TransactionEntity), useValue: mockTxRepo },
        { provide: getRepositoryToken(TransactionServiceEntity), useValue: mockTxServiceRepo },
      ],
    }).compile();

    processor = module.get<OcrProcessor>(OcrProcessor);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(processor).toBeDefined();
  });

  describe('process (happy path)', () => {
    it('should complete full OCR extraction and log success audit trail (AC 19, 43-44)', async () => {
      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/doc-1.pdf',
          fileName: 'title.pdf',
          requirementId: MOCK_REQ_ID,
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(true);
      expect(result.status).toBe(OCRStatus.SUCCESS);
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        MOCK_DOC_ID,
        expect.objectContaining({
          ocrProcessed: true,
          ocrConfidence: 98.5,
        }),
      );
      expect(mockOcrHistoryRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          documentId: MOCK_DOC_ID,
          status: OCRHistoryStatus.SUCCESS,
        }),
      );
      expect(mockAuditTrailService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          action: OCRAuditAction.EXTRACTION_COMPLETED,
          details:
            'Document "title.pdf" was processed successfully for transaction TXN-100 with a requirement of "Transfer Certificate of Title". 1 field was extracted.',
        }),
      );
    });

    it('passes the transaction applicant name to classification for ID ownership matching', async () => {
      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/doc-1.pdf',
          fileName: 'title.pdf',
        },
      } as unknown as Job;

      await processor.process(mockJob);

      expect(mockClassificationService.classifyDocument).toHaveBeenCalledWith(
        'TRANSFER CERTIFICATE OF TITLE No. 123456',
        MOCK_SERVICE_ID,
        expect.objectContaining({
          applicantName: 'Juan Dela Cruz',
          ocrConfidence: 98.5,
        }),
      );
    });

    it('sends a normalized image buffer to Textract while preserving the original upload for storage', async () => {
      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/doc-1.jpg',
          fileName: 'captured-id.jpg',
          requirementId: MOCK_REQ_ID,
        },
      } as unknown as Job;

      await processor.process(mockJob);

      expect(mockOcrPipelineService.processOcrWithLayoutFallback).toHaveBeenCalledWith(
        Buffer.from('sample pdf content'),
        'captured-id.jpg',
        'docs/doc-1.jpg',
      );
      expect(mockRequirementDocumentGuardService.hashContent).toHaveBeenCalledWith(
        Buffer.from('sample pdf content'),
      );
    });

    it('should reconcile filename when extracted fields like titleNumber are present', async () => {
      mockReqRepo.findOne.mockResolvedValue({
        id: MOCK_REQ_ID,
        name: 'CTC of Original Certificate of Title',
        fileNameFormat: '{requirement_name}_{title_no}_{date}',
      });

      mockExtractionService.extractFields.mockResolvedValueOnce([
        { field: 'Title No.', value: 'T-998877', confidence: 0.99 },
      ]);

      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          transactionServiceId: 'ts-1',
          userId: MOCK_USER_ID,
          s3Key: 'docs/doc-1.pdf',
          fileName: 'ctc_title.pdf',
          requirementId: MOCK_REQ_ID,
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(true);
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        MOCK_DOC_ID,
        expect.objectContaining({
          originalFileName: expect.stringMatching(
            /^ctc_of_original_certificate_of_title_t-998877_/i,
          ),
        }),
      );
    });

    it('should classify unassigned document, update category to REQUIREMENT, set confidence, and log audit', async () => {
      mockClassificationService.classifyDocument.mockResolvedValueOnce({
        requirementId: MOCK_REQ_ID,
        requirementName: 'Transfer Certificate of Title',
        confidence: 0.95,
        confidenceTier: 'HIGH',
        resolutionMethod: 'SLASH_COMPONENT',
        requiresManualReview: false,
      });

      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          transactionServiceId: 'ts-1',
          userId: MOCK_USER_ID,
          s3Key: 'docs/doc-1.pdf',
          fileName: 'unknown_file.pdf',
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(true);
      expect(mockClassificationService.classifyDocument).toHaveBeenCalled();
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        MOCK_DOC_ID,
        expect.objectContaining({
          requirementId: MOCK_REQ_ID,
          category: 'REQUIREMENT',
          classificationConfidence: 0.95,
          classificationTier: 'HIGH',
        }),
      );
      expect(mockClassificationAuditService.logClassification).toHaveBeenCalledWith(
        expect.objectContaining({
          documentId: MOCK_DOC_ID,
          requirementId: MOCK_REQ_ID,
          confidence: 0.95,
          confidenceTier: 'HIGH',
          resolutionMethod: 'SLASH_COMPONENT',
          wasRerouted: false,
        }),
      );
    });

    it('should complete an unclassified document as OTHER_FILES and publish a warning', async () => {
      mockClassificationService.classifyDocument.mockResolvedValueOnce(null);

      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/unknown.pdf',
          fileName: 'unknown.pdf',
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result).toEqual(expect.objectContaining({ success: true, status: OCRStatus.SUCCESS }));
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        MOCK_DOC_ID,
        expect.objectContaining({
          category: 'OTHER_FILES',
          requirementId: null,
          notes: expect.stringContaining('UNCLASSIFIED_DOCUMENT'),
          ocrProcessFailedReason: null,
        }),
      );
      expect(mockDocumentRoutingNotificationService.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          documentId: MOCK_DOC_ID,
          reason: 'UNCLASSIFIED',
          userId: MOCK_USER_ID,
        }),
      );
      expect(mockExtractionService.saveExtractedFields).not.toHaveBeenCalled();
    });

    it('defers a composite child routing warning to the parent summary', async () => {
      mockClassificationService.classifyDocument.mockResolvedValueOnce(null);
      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/unknown.pdf',
          fileName: 'unknown.pdf',
          parentDocumentId: 'parent-doc-1',
        },
      } as unknown as Job;

      await processor.process(mockJob);

      expect(mockDocumentRoutingNotificationService.publish).not.toHaveBeenCalled();
      expect(mockParentOcrCompletionService.completeParentIfReady).toHaveBeenCalledWith({
        parentDocumentId: 'parent-doc-1',
        transactionId: MOCK_TX_ID,
        userId: MOCK_USER_ID,
      });
    });
  });

  describe('process (maxFiles / duplicate guard)', () => {
    it('should publish a duplicate warning when the guard reroutes the document', async () => {
      mockClassificationService.classifyDocument.mockResolvedValueOnce({
        requirementId: MOCK_REQ_ID,
        requirementName: 'Transfer Certificate of Title',
        confidence: 0.95,
      });
      mockRequirementDocumentGuardService.withAssignmentGuard.mockImplementationOnce(
        async (
          _request: unknown,
          operation: (decision: unknown, manager: unknown) => Promise<unknown>,
        ) => {
          const decision = {
            allowed: false,
            outcome: 'DUPLICATE',
            category: 'OTHER_FILES',
            requirementId: null,
            requirementName: 'Transfer Certificate of Title',
            existingDocumentId: 'existing-doc',
            message:
              "The document is a duplicate of an existing 'Transfer Certificate of Title' document.",
          };
          return {
            decision,
            result: await operation(decision, { getRepository: jest.fn(() => mockDocRepo) }),
          };
        },
      );

      const result = await processor.process({
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/duplicate.pdf',
          fileName: 'duplicate.pdf',
        },
      } as unknown as Job);

      expect(result.success).toBe(false);
      expect(mockDocumentRoutingNotificationService.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          documentId: MOCK_DOC_ID,
          reason: 'DUPLICATE',
          existingDocumentId: 'existing-doc',
          requirementName: 'Transfer Certificate of Title',
        }),
      );
    });

    it('should re-route to OTHER_FILES and skip field extraction when requirement has reached maxFiles limit', async () => {
      mockClassificationService.classifyDocument.mockResolvedValueOnce({
        requirementId: MOCK_REQ_ID,
        requirementName: 'Transfer Certificate of Title',
        confidence: 0.95,
      });

      mockReqRepo.findOne.mockResolvedValueOnce({
        id: MOCK_REQ_ID,
        name: 'Transfer Certificate of Title',
        maxFiles: 1,
      });

      // 1 file already exists for this requirement
      mockRequirementDocumentGuardService.withAssignmentGuard.mockImplementationOnce(
        async (
          _request: unknown,
          operation: (decision: unknown, manager: unknown) => Promise<unknown>,
        ) => {
          const decision = {
            allowed: false,
            outcome: 'MAX_FILES_REACHED',
            category: 'OTHER_FILES',
            requirementId: null,
            message:
              "Requirement 'Transfer Certificate of Title' has reached its maximum allowed file(s) (1).",
          };
          return {
            decision,
            result: await operation(decision, { getRepository: jest.fn(() => mockDocRepo) }),
          };
        },
      );

      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/duplicate-title.pdf',
          fileName: 'duplicate-title.pdf',
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(false);
      expect(result.status).toBe(OCRStatus.PROCESSING_FAILED);
      expect(result.failureReason).toContain('has reached its maximum allowed file(s)');

      expect(mockDocRepo.update).toHaveBeenCalledWith(
        MOCK_DOC_ID,
        expect.objectContaining({
          category: 'OTHER_FILES',
          requirementId: null,
          ocrProcessed: true,
        }),
      );

      expect(mockExtractionService.saveExtractedFields).not.toHaveBeenCalled();

      expect(mockOcrHistoryRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          documentId: MOCK_DOC_ID,
          status: OCRHistoryStatus.FAILED_VALIDATION,
        }),
      );
    });

    it('should emit DOCUMENT_ROUTING_WARNING with reason MAX_FILES_REACHED when existingDocumentId is present', async () => {
      mockClassificationService.classifyDocument.mockResolvedValueOnce({
        requirementId: MOCK_REQ_ID,
        requirementName: 'Transfer Certificate of Title',
        confidence: 0.95,
      });

      mockReqRepo.findOne.mockResolvedValueOnce({
        id: MOCK_REQ_ID,
        name: 'Transfer Certificate of Title',
        maxFiles: 1,
      });

      mockRequirementDocumentGuardService.withAssignmentGuard.mockImplementationOnce(
        async (
          _request: unknown,
          operation: (decision: unknown, manager: unknown) => Promise<unknown>,
        ) => {
          const decision = {
            allowed: false,
            outcome: 'MAX_FILES_REACHED',
            category: 'OTHER_FILES',
            requirementId: null,
            existingDocumentId: 'existing-doc-123',
            requirementName: 'Transfer Certificate of Title',
            message:
              "Requirement 'Transfer Certificate of Title' has reached its maximum allowed file(s) (1).",
          };
          return {
            decision,
            result: await operation(decision, { getRepository: jest.fn(() => mockDocRepo) }),
          };
        },
      );

      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/duplicate-title.pdf',
          fileName: 'duplicate-title.pdf',
        },
      } as unknown as Job;

      await processor.process(mockJob);

      expect(mockDocumentRoutingNotificationService.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          documentId: MOCK_DOC_ID,
          reason: 'MAX_FILES_REACHED',
          existingDocumentId: 'existing-doc-123',
          requirementName: 'Transfer Certificate of Title',
        }),
      );
    });
  });

  describe('process (unreadable document)', () => {
    it('should handle unreadable document gracefully, create blank fields, and log unreadable audit trail (AC 1-15, 64-69)', async () => {
      mockValidationService.detectUnreadableConditions.mockReturnValueOnce({
        isReadable: false,
        failureReason: OCRFailureReason.BLANK_DOCUMENT,
      });

      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/blank.pdf',
          fileName: 'blank.pdf',
          requirementId: MOCK_REQ_ID,
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(false);
      expect(result.status).toBe(OCRStatus.NOT_READABLE);
      expect(result.failureReason).toBe(OCRFailureReason.BLANK_DOCUMENT);

      // Verify document was updated with failure reason but not deleted (AC 4, 5)
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        MOCK_DOC_ID,
        expect.objectContaining({
          ocrProcessed: true,
          ocrProcessFailedReason: OCRFailureReason.BLANK_DOCUMENT,
        }),
      );

      // Verify blank fields were created (AC 11, 12)
      expect(mockExtractionService.saveExtractedFields).toHaveBeenCalled();

      // Verify OCRRequestHistory entry (AC 64-69)
      expect(mockOcrHistoryRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          documentId: MOCK_DOC_ID,
          status: OCRHistoryStatus.NOT_READABLE,
          errorMessage: OCRFailureReason.BLANK_DOCUMENT,
        }),
      );

      // Verify Audit Trail entry (AC 66-69)
      expect(mockAuditTrailService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          action: OCRAuditAction.DOCUMENT_NOT_READABLE,
          details: expect.stringContaining('transaction TXN-100'),
        }),
      );
    });

    it('should handle UnsupportedDocumentException as NOT_READABLE with UNSUPPORTED_CONTENT (AC 3)', async () => {
      const unsupportedError = new Error('Request has unsupported document format');
      unsupportedError.name = 'UnsupportedDocumentException';
      mockTextractService.extractText.mockRejectedValueOnce(unsupportedError);

      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/dashboard.zip',
          fileName: 'dashboard.zip',
          requirementId: MOCK_REQ_ID,
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(false);
      expect(result.status).toBe(OCRStatus.NOT_READABLE);
      expect(result.failureReason).toBe(OCRFailureReason.UNSUPPORTED_CONTENT);

      expect(mockDocRepo.update).toHaveBeenCalledWith(
        MOCK_DOC_ID,
        expect.objectContaining({
          ocrProcessed: true,
          ocrProcessFailedReason: OCRFailureReason.UNSUPPORTED_CONTENT,
        }),
      );
    });

    it('should handle Textract password-protected errors as NOT_READABLE without a synchronous PDF fallback', async () => {
      const passwordError = new Error('Textract job job-123 failed: PASSWORD_PROTECTED_DOCUMENT');
      mockTextractService.extractTextFromS3.mockRejectedValueOnce(passwordError);

      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/secure.pdf',
          fileName: 'secure.pdf',
          requirementId: MOCK_REQ_ID,
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(false);
      expect(result.status).toBe(OCRStatus.NOT_READABLE);
      expect(result.failureReason).toBe(OCRFailureReason.PASSWORD_PROTECTED);
      expect(mockTextractService.extractText).not.toHaveBeenCalled();
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        MOCK_DOC_ID,
        expect.objectContaining({
          ocrProcessed: true,
          ocrProcessFailedReason: OCRFailureReason.PASSWORD_PROTECTED,
        }),
      );
    });

    it('should handle INVALID_DOCUMENT_TYPE from a Textract job as NOT_READABLE', async () => {
      mockTextractService.extractText.mockRejectedValueOnce(
        new Error('Textract job job-456 failed: INVALID_DOCUMENT_TYPE'),
      );

      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/unsupported.bin',
          fileName: 'unsupported.bin',
          requirementId: MOCK_REQ_ID,
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.success).toBe(false);
      expect(result.status).toBe(OCRStatus.NOT_READABLE);
      expect(result.failureReason).toBe(OCRFailureReason.UNSUPPORTED_CONTENT);
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        MOCK_DOC_ID,
        expect.objectContaining({
          ocrProcessed: true,
          ocrProcessFailedReason: OCRFailureReason.UNSUPPORTED_CONTENT,
        }),
      );
    });

    it('should classify very low OCR confidence as an unreadable scan', async () => {
      mockTextractService.extractTextFromS3.mockResolvedValueOnce({
        text: 'indistinct text',
        confidence: 20,
        blocks: [],
      });

      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/blurred.pdf',
          fileName: 'blurred.pdf',
          requirementId: MOCK_REQ_ID,
        },
      } as unknown as Job;

      const result = await processor.process(mockJob);

      expect(result.status).toBe(OCRStatus.NOT_READABLE);
      expect(result.failureReason).toBe(OCRFailureReason.UNREADABLE_SCAN);
      expect(mockExtractionService.extractFields).toHaveBeenCalledWith(
        '',
        MOCK_REQ_ID,
        MOCK_SERVICE_ID,
      );
      expect(mockDocRepo.update).toHaveBeenCalledWith(
        MOCK_DOC_ID,
        expect.objectContaining({
          ocrProcessFailedReason: OCRFailureReason.UNREADABLE_SCAN,
          notes: 'OCR - Needs Replacement',
        }),
      );
    });

    it('should finalize an exhausted transient error as processing failed and re-throw', async () => {
      mockTextractService.extractTextFromS3.mockRejectedValueOnce(
        new Error('Textract service down'),
      );
      mockTextractService.extractText.mockRejectedValueOnce(new Error('Textract service down'));

      const mockJob = {
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/err.pdf',
          fileName: 'err.pdf',
          requirementId: MOCK_REQ_ID,
        },
      } as unknown as Job;

      await expect(processor.process(mockJob)).rejects.toThrow('Textract service down');

      expect(mockDocRepo.update).toHaveBeenCalledWith(
        MOCK_DOC_ID,
        expect.objectContaining({
          ocrProcessed: true,
          ocrProcessFailedReason: 'OCR_PROCESSING_FAILED: Textract service down',
          notes: 'OCR - Processing Failed',
        }),
      );

      expect(mockOcrHistoryRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          documentId: MOCK_DOC_ID,
          status: OCRHistoryStatus.FAILED_OCR,
        }),
      );
    });

    it('keeps a transient failure processing when retry attempts remain', async () => {
      mockTextractService.extractTextFromS3.mockRejectedValueOnce(new Error('Textract timeout'));

      const mockJob = {
        attemptsMade: 0,
        opts: { attempts: 3 },
        data: {
          documentId: MOCK_DOC_ID,
          transactionId: MOCK_TX_ID,
          serviceId: MOCK_SERVICE_ID,
          userId: MOCK_USER_ID,
          s3Key: 'docs/retry.pdf',
          fileName: 'retry.pdf',
          requirementId: MOCK_REQ_ID,
        },
      } as unknown as Job;

      await expect(processor.process(mockJob)).rejects.toThrow('Textract timeout');

      expect(mockDocRepo.update).toHaveBeenCalledWith(MOCK_DOC_ID, {
        ocrProcessed: false,
        ocrProcessFailedReason: null,
        notes: 'OCR - Retrying (1/3)',
      });
      expect(mockAuditTrailService.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: OCRAuditAction.PROCESSING_FAILED }),
      );
    });
  });
});
