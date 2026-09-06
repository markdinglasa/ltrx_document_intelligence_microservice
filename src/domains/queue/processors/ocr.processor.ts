// @ts-ignore
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { IsNull, Not, Repository } from 'typeorm';
import {
  OCR_MODULE_NAME,
  OCR_PROCESSING_QUEUE,
  OCRAuditAction,
  OCRFailureReason,
  OCRHistoryStatus,
  OCRStatus,
} from '../../../shared/common/ocr-enums.js';
import { AuditTrailStatus } from '../../../shared/common/status.js';
import { AuditTrailService } from '../../../shared/contracts/audit-trail.service.abstract.js';
import { S3Service } from '../../../shared/infrastructure/aws/s3.service.js';
import { TextractService } from '../../../shared/infrastructure/aws/textract.service.js';
import DocumentEntity from '../../../shared/infrastructure/database/entities/document.entity.js';
import OCRRequestHistoryEntity from '../../../shared/infrastructure/database/entities/ocr-request-history.entity.js';
import RequirementEntity from '../../../shared/infrastructure/database/entities/requirement.entity.js';
import { ClassificationService } from '../../classification/services/classification.service.js';
import { ExtractionService } from '../../extraction/services/extraction.service.js';
import { ValidationService } from '../../validation/services/validation.service.js';
import { isValidGuid, sanitizeGuid } from '../../../shared/utils/guid.util.js';
import { OcrJobData } from '../ocr-queue.constants.js';
@Processor(OCR_PROCESSING_QUEUE)
export class OcrProcessor extends WorkerHost {
  private readonly logger = new Logger(OcrProcessor.name);

  constructor(
    private readonly s3Service: S3Service,
    private readonly textractService: TextractService,
    private readonly validationService: ValidationService,
    private readonly classificationService: ClassificationService,
    private readonly extractionService: ExtractionService,
    private readonly auditTrailService: AuditTrailService,
    @InjectRepository(DocumentEntity)
    private readonly documentRepo: Repository<DocumentEntity>,
    @InjectRepository(RequirementEntity)
    private readonly requirementRepo: Repository<RequirementEntity>,
    @InjectRepository(OCRRequestHistoryEntity)
    private readonly ocrHistoryRepo: Repository<OCRRequestHistoryEntity>,
  ) {
    super();
  }

  // SONARQUBE ISSUE: Refactor this function to reduce its Cognitive Complexity from 19 to the 15 allowed. [+15 locations]
  async process(job: Job<OcrJobData>): Promise<any> {
    const {
      documentId,
      transactionId,
      serviceId,
      userId,
      s3Key,
      fileName,
      requirementId: initialRequirementId,
    } = job.data;

    this.logger.log(`Starting OCR processing for documentId=${documentId}, file=${fileName}`);

    let activeRequirementId = sanitizeGuid(initialRequirementId);
    let requirementName = 'Unknown Requirement';

    if (activeRequirementId && isValidGuid(activeRequirementId)) {
      const req = await this.requirementRepo.findOne({
        where: { id: activeRequirementId, deletedDate: IsNull() },
      });
      if (req) {
        requirementName = req.name;
      }
    }

    try {
      // 1. Download file from S3
      const fileBuffer = await this.s3Service.downloadFile(s3Key);

      // 2. Pre-check for unreadable conditions (Blank, password-protected, unsupported format, etc.)
      const unreadableCheck = this.validationService.detectUnreadableConditions(
        fileBuffer,
        fileName,
        job.data.fileType,
      );
      if (!unreadableCheck.isReadable) {
        const failureReason = unreadableCheck.failureReason || OCRFailureReason.UNSUPPORTED_CONTENT;
        this.logger.warn(`Document ${documentId} is unreadable: ${failureReason}`);

        await this.handleUnreadableDocument(
          documentId,
          userId,
          transactionId,
          requirementName,
          fileName,
          failureReason,
          serviceId,
          activeRequirementId,
        );
        return {
          success: false,
          status: OCRStatus.NOT_READABLE,
          failureReason,
        };
      }

      // 3. Perform OCR via Textract
      let ocrResult;
      const isPdf = fileName.toLowerCase().endsWith('.pdf');
      try {
        if (isPdf) {
          try {
            ocrResult = await this.textractService.extractTextFromS3(s3Key);
          } catch {
            ocrResult = await this.textractService.extractText(fileBuffer);
          }
        } else {
          ocrResult = await this.textractService.extractText(fileBuffer);
        }
      } catch (ocrError: any) {
        if (
          ocrError.name === 'UnsupportedDocumentException' ||
          ocrError.__type === 'UnsupportedDocumentException' ||
          ocrError.message?.includes('unsupported document format') ||
          ocrError.name === 'BadDocumentException' ||
          ocrError.name === 'InvalidParameterException'
        ) {
          const failureReason = OCRFailureReason.UNSUPPORTED_CONTENT;
          this.logger.warn(
            `Textract reported unsupported document format for document ${documentId}: ${ocrError.message}`,
          );
          await this.handleUnreadableDocument(
            documentId,
            userId,
            transactionId,
            requirementName,
            fileName,
            failureReason,
            serviceId,
            activeRequirementId,
          );
          return {
            success: false,
            status: OCRStatus.NOT_READABLE,
            failureReason,
          };
        }
        throw ocrError;
      }

      if (!ocrResult?.text || ocrResult.text.trim().length === 0) {
        const failureReason = OCRFailureReason.TEXT_EXTRACTION_FAILED;
        await this.handleUnreadableDocument(
          documentId,
          userId,
          transactionId,
          requirementName,
          fileName,
          failureReason,
          serviceId,
          activeRequirementId,
        );
        return {
          success: false,
          status: OCRStatus.NOT_READABLE,
          failureReason,
        };
      }

      // 4. Document Classification (if not already classified)
      if (!activeRequirementId && serviceId && isValidGuid(serviceId)) {
        const classification = await this.classificationService.classifyDocument(
          ocrResult.text,
          serviceId,
        );
        if (
          classification &&
          classification.requirementId &&
          isValidGuid(classification.requirementId)
        ) {
          activeRequirementId = sanitizeGuid(classification.requirementId);
          requirementName = classification.requirementName;
          await this.documentRepo.update(documentId, {
            requirementId: activeRequirementId,
          });
        }
      }

      // 4b. Post-Classification Duplicate & MaxFiles Guard:
      // If the requirement already reached its maxFiles limit, route to Other Files and skip duplicate extraction
      if (activeRequirementId && isValidGuid(activeRequirementId)) {
        const requirement = await this.requirementRepo.findOne({
          where: { id: activeRequirementId, deletedDate: IsNull() },
        });
        const maxFiles = requirement?.maxFiles ?? 1;

        const existingActiveCount = await this.documentRepo.count({
          where: {
            transactionId,
            requirementId: activeRequirementId,
            id: Not(documentId),
            deletedDate: IsNull(),
          },
        });

        if (existingActiveCount >= maxFiles) {
          const failureReason = `Requirement '${requirementName}' has already reached its maximum allowed file(s) (${maxFiles}).`;
          this.logger.warn(
            `Document ${documentId} for transaction ${transactionId} exceeds maxFiles (${maxFiles}) for requirement '${requirementName}'. Re-routing to Other Files and skipping duplicate extraction.`,
          );

          await this.documentRepo.update(documentId, {
            category: 'OTHER_FILES',
            requirementId: null,
            ocrProcessed: true,
            ocrText: ocrResult.text.substring(0, 255),
            ocrConfidence: Number(ocrResult.confidence.toFixed(2)),
            ocrProcessFailedReason: failureReason,
            notes: failureReason,
            ocrProcessedDate: new Date(),
          });

          await this.ocrHistoryRepo.save(
            this.ocrHistoryRepo.create({
              id: randomUUID().toUpperCase(),
              documentId,
              userId,
              status: OCRHistoryStatus.FAILED_VALIDATION,
              response: null,
              payload: JSON.stringify({ fileName, s3Key, requirementId: activeRequirementId }),
              errorMessage: failureReason,
              timestamp: new Date(),
            }),
          );

          return {
            success: false,
            status: OCRStatus.PROCESSING_FAILED,
            failureReason,
          };
        }
      }

      // 5. Field Extraction
      let extractedFields: { field: string; value: string | null; confidence: number }[] = [];
      if (
        activeRequirementId &&
        isValidGuid(activeRequirementId) &&
        serviceId &&
        isValidGuid(serviceId)
      ) {
        extractedFields = await this.extractionService.extractFields(
          ocrResult.text,
          activeRequirementId,
          serviceId,
        );
        await this.extractionService.saveExtractedFields(documentId, extractedFields);
      }

      // 6. Update Document entity
      await this.documentRepo.update(documentId, {
        ocrProcessed: true,
        ocrText: ocrResult.text.substring(0, 255), // schema varchar(255)
        ocrConfidence: Number(ocrResult.confidence.toFixed(2)),
        ocrProcessFailedReason: null,
        ocrProcessedDate: new Date(),
      });

      // 7. Log to OCRRequestHistory
      await this.ocrHistoryRepo.save(
        this.ocrHistoryRepo.create({
          id: randomUUID().toUpperCase(),
          documentId,
          userId,
          status: OCRHistoryStatus.SUCCESS,
          response: JSON.stringify(extractedFields),
          payload: JSON.stringify({
            fileName,
            s3Key,
            serviceId,
            requirementId: activeRequirementId,
          }),
          errorMessage: null,
          timestamp: new Date(),
        }),
      );

      // 8. Record Audit Trail
      await this.auditTrailService.create({
        userId,
        action: OCRAuditAction.EXTRACTION_COMPLETED,
        entity: OCR_MODULE_NAME,
        details: JSON.stringify({
          transactionId,
          requirementName,
          fileName,
          ocrStatus: OCRStatus.SUCCESS,
          fieldsExtracted: extractedFields.length,
        }),
        result: AuditTrailStatus.SUCCESS,
      });

      this.logger.log(`OCR processing completed successfully for documentId=${documentId}`);
      return {
        success: true,
        status: OCRStatus.SUCCESS,
        extractedCount: extractedFields.length,
      };
    } catch (error: any) {
      this.logger.error(
        `Error processing OCR for documentId=${documentId}: ${error.message}`,
        error.stack,
      );

      // Persist failure info on document
      await this.documentRepo.update(documentId, {
        ocrProcessed: true,
        ocrProcessFailedReason: error.message,
        ocrProcessedDate: new Date(),
      });

      // Log to OCRRequestHistory
      await this.ocrHistoryRepo.save(
        this.ocrHistoryRepo.create({
          documentId,
          userId,
          status: OCRHistoryStatus.FAILED_OCR,
          response: null,
          payload: JSON.stringify({ fileName, s3Key }),
          errorMessage: error.message,
          timestamp: new Date(),
        }),
      );

      // Record Audit Trail
      await this.auditTrailService.create({
        userId,
        action: OCRAuditAction.EXTRACTION_COMPLETED,
        entity: OCR_MODULE_NAME,
        details: JSON.stringify({
          transactionId,
          requirementName,
          fileName,
          ocrStatus: OCRStatus.PROCESSING_FAILED,
          failureReason: error.message,
        }),
        result: AuditTrailStatus.ERROR,
      });

      // Re-throw so BullMQ can handle retry/DLQ if configured, but document is preserved
      throw error;
    }
  }

  // SONARQUBE ISSUE: Async method 'handleUnreadableDocument' has too many parameters (8). Maximum allowed is 7.
  private async handleUnreadableDocument(
    documentId: string,
    userId: string,
    transactionId: string,
    requirementName: string,
    fileName: string,
    failureReason: string,
    serviceId?: string | null,
    requirementId?: string | null,
  ): Promise<void> {
    // 1. Update Document entity
    await this.documentRepo.update(documentId, {
      ocrProcessed: true,
      ocrText: '',
      ocrConfidence: 0,
      ocrProcessFailedReason: failureReason,
      ocrProcessedDate: new Date(),
    });

    // 2. Create blank configured fields if requirement is known
    if (
      requirementId &&
      isValidGuid(requirementId) &&
      serviceId &&
      isValidGuid(serviceId)
    ) {
      const blankFields = await this.extractionService.extractFields('', requirementId, serviceId);
      if (blankFields && blankFields.length > 0) {
        await this.extractionService.saveExtractedFields(documentId, blankFields);
      }
    }

    // 3. Log to OCRRequestHistory
    await this.ocrHistoryRepo.save(
      this.ocrHistoryRepo.create({
        id: randomUUID().toUpperCase(),
        documentId,
        userId,
        status: OCRHistoryStatus.NOT_READABLE,
        response: null,
        payload: JSON.stringify({ fileName, failureReason }),
        errorMessage: failureReason,
        timestamp: new Date(),
      }),
    );

    // 4. Record Audit Trail
    await this.auditTrailService.create({
      userId,
      action: OCRAuditAction.DOCUMENT_NOT_READABLE,
      entity: OCR_MODULE_NAME,
      details: JSON.stringify({
        transactionNumber: transactionId,
        requirementName,
        fileName,
        failureReason,
        ocrStatus: OCRStatus.NOT_READABLE,
      }),
      result: AuditTrailStatus.FAILED,
    });
  }
}
