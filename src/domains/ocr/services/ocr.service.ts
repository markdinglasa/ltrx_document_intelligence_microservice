// @ts-ignore
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { In, IsNull, Repository } from 'typeorm';
import {
  OCR_BATCH_QUEUE,
  OCR_MODULE_NAME,
  OCR_PROCESSING_FAILURE_PREFIX,
  OCR_PROCESSING_QUEUE,
  OCRAuditAction,
  OCRReasonCode,
  OCRStatus,
} from '../../../shared/common/ocr-enums.js';
import {
  getOcrFailureMetadata,
  getOcrProcessingFailureMetadata,
} from '../../../shared/common/ocr-failure.util.js';
import { AuditTrailStatus } from '../../../shared/common/status.js';
import { AuditTrailService } from '../../../shared/contracts/audit-trail.service.abstract.js';
import { ProcessCompositeBatchDto } from '../dtos/process-composite.dto.js';

import { S3Service } from '../../../shared/infrastructure/aws/s3.service.js';
import DocumentEntity from '../../../shared/infrastructure/database/entities/document.entity.js';
import ExtractedFieldEntity from '../../../shared/infrastructure/database/entities/extracted-field.entity.js';
import { ExtractionService } from '../../extraction/services/extraction.service.js';
import { BatchUploadJobData, OcrJobData } from '../../queue/ocr-queue.constants.js';
import { DocumentRoutingNotificationService } from '../../queue/services/document-routing-notification.service.js';
import { RequirementDocumentGuardService } from '../../validation/services/requirement-document-guard.service.js';
import { ValidationService } from '../../validation/services/validation.service.js';
import { ProcessBatchDto } from '../dtos/process-batch.dto.js';
import { ProcessReplacementDto } from '../dtos/process-replacement.dto.js';
import { UpdateFieldDto } from '../dtos/update-field.dto.js';
import { IOcrService } from './ocr.service.abstract.js';

@Injectable()
export class OcrService extends IOcrService {
  private readonly logger = new Logger(OcrService.name);

  constructor(
    @InjectQueue(OCR_PROCESSING_QUEUE)
    private readonly ocrProcessingQueue: Queue<OcrJobData>,
    @InjectQueue(OCR_BATCH_QUEUE)
    private readonly ocrBatchQueue: Queue<BatchUploadJobData>,
    private readonly validationService: ValidationService,
    private readonly requirementDocumentGuardService: RequirementDocumentGuardService,
    private readonly s3Service: S3Service,
    private readonly extractionService: ExtractionService,
    private readonly documentRoutingNotificationService: DocumentRoutingNotificationService,
    private readonly auditTrailService: AuditTrailService,
    @InjectRepository(DocumentEntity)
    private readonly documentRepo: Repository<DocumentEntity>,
    @InjectRepository(ExtractedFieldEntity)
    private readonly extractedFieldRepo: Repository<ExtractedFieldEntity>,
  ) {
    super();
  }

  /**
   * Process a batch of uploaded documents.
   * Validates each document, checks for duplicates, and enqueues valid documents.
   */
  async processBatch(dto: ProcessBatchDto): Promise<{
    success: boolean;
    results: {
      documentId: string;
      fileName: string;
      status: 'QUEUED' | 'REJECTED';
      message?: string;
    }[];
  }> {
    this.logger.log(
      `Processing batch upload of ${dto.documents.length} document(s) for transaction=${dto.transactionId}`,
    );
    const results: {
      documentId: string;
      fileName: string;
      status: 'QUEUED' | 'REJECTED';
      message?: string;
    }[] = [];

    for (const doc of dto.documents) {
      // 1. Duplicate check (FileName + FileSize + Requirement & Mapping match)
      const dupCheck = await this.validationService.checkDuplicate(
        doc.fileName,
        doc.fileSize,
        dto.transactionId,
        doc.requirementId,
        dto.serviceId,
      );

      if (dupCheck.isDuplicate) {
        await this.documentRoutingNotificationService.publish({
          userId: dto.userId,
          transactionId: dto.transactionId,
          documentId: doc.documentId,
          fileName: doc.fileName,
          reason: 'DUPLICATE',
          requirementId: dupCheck.requirementId || doc.requirementId || null,
          requirementName: dupCheck.requirementName || null,
          existingDocumentId: dupCheck.existingDocumentId || null,
          message:
            dupCheck.message ||
            'This document is a duplicate and was not added to the requirement.',
          details: dupCheck.message,
          link: `/transactions/${dto.transactionId}`,
        });
        results.push({
          documentId: doc.documentId,
          fileName: doc.fileName,
          status: 'REJECTED' as const,
          message: dupCheck.message,
        });
        continue;
      }

      // 2. Pre-validation against Requirement settings if requirementId provided
      if (doc.requirementId) {
        const valCheck = await this.validationService.validateFile(
          doc.fileName,
          doc.fileSize,
          doc.fileType,
          doc.requirementId,
          dto.transactionServiceId || null,
          1,
          dto.transactionId,
        );

        if (!valCheck.valid) {
          results.push({
            documentId: doc.documentId,
            fileName: doc.fileName,
            status: 'REJECTED' as const,
            message: valCheck.message,
          });
          continue;
        }

        const fileBuffer = await this.s3Service.downloadFile(doc.s3Key);
        const contentHash = this.requirementDocumentGuardService.hashContent(fileBuffer);
        const guarded = await this.requirementDocumentGuardService.withAssignmentGuard(
          {
            transactionId: dto.transactionId,
            transactionServiceId: dto.transactionServiceId || null,
            requirementId: doc.requirementId,
            documentId: doc.documentId,
            fileName: doc.fileName,
            fileSize: doc.fileSize,
            contentHash,
            source: 'DIRECT_UPLOAD',
          },
          async (decision, manager) => {
            if (decision.allowed) {
              await manager.getRepository(DocumentEntity).update(doc.documentId, { contentHash });
            }
            return decision;
          },
        );

        if (!guarded.decision.allowed) {
          if (guarded.decision.outcome === 'DUPLICATE') {
            await this.documentRoutingNotificationService.publish({
              userId: dto.userId,
              transactionId: dto.transactionId,
              documentId: doc.documentId,
              fileName: doc.fileName,
              reason: 'DUPLICATE',
              requirementId: doc.requirementId,
              requirementName: guarded.decision.requirementName || null,
              existingDocumentId: guarded.decision.existingDocumentId || null,
              message: guarded.decision.message || 'Duplicate document moved to Other Files.',
              details: guarded.decision.message,
              link: `/transactions/${dto.transactionId}`,
            });
          }
          results.push({
            documentId: doc.documentId,
            fileName: doc.fileName,
            status: 'REJECTED' as const,
            message: guarded.decision.message,
          });
          continue;
        }
      }

      // 3. Queue the successfully validated file for OCR processing
      await this.ocrProcessingQueue.add(`ocr-job-${doc.documentId}`, {
        documentId: doc.documentId,
        transactionId: dto.transactionId,
        serviceId: dto.serviceId,
        userId: dto.userId,
        s3Key: doc.s3Key,
        fileName: doc.fileName,
        fileSize: doc.fileSize,
        fileType: doc.fileType,
        requirementId: doc.requirementId,
      });

      results.push({
        documentId: doc.documentId,
        fileName: doc.fileName,
        status: 'QUEUED' as const,
        message: 'Enqueued for OCR processing',
      });
    }

    return {
      success: results.some((r) => r.status === 'QUEUED'),
      results,
    };
  }

  /**
   * Process a single replacement document for a failed requirement within a multi-doc PDF (AC 38-48).
   */
  async processReplacement(dto: ProcessReplacementDto): Promise<{
    success: boolean;
    message: string;
  }> {
    this.logger.log(
      `Processing replacement documentId=${dto.documentId} for requirement=${dto.requirementId}`,
    );

    // Validate replacement file against requirement validations (AC 40-41)
    const valCheck = await this.validationService.validateFile(
      dto.fileName,
      dto.fileSize,
      dto.fileType,
      dto.requirementId,
    );

    if (!valCheck.valid) {
      return {
        success: false,
        message: valCheck.message || 'Validation failed for replacement file',
      };
    }

    // Reset failure indicator on the document
    await this.documentRepo.update(dto.documentId, {
      ocrProcessed: false,
      ocrText: '',
      ocrConfidence: 0,
      ocrProcessFailedReason: null,
      notes: 'OCR - Replacement queued',
      contentHash: null,
      fileURL: dto.s3Key,
      fileSize: dto.fileSize,
      originalFileName: dto.fileName,
    });

    // Enqueue only this replacement file for OCR processing (AC 44-46)
    await this.ocrProcessingQueue.add(`ocr-job-${dto.documentId}`, {
      documentId: dto.documentId,
      transactionId: dto.transactionId,
      transactionServiceId: dto.transactionServiceId,
      serviceId: dto.serviceId,
      userId: dto.userId,
      s3Key: dto.s3Key,
      fileName: dto.fileName,
      fileSize: dto.fileSize,
      fileType: dto.fileType,
      requirementId: dto.requirementId,
      parentDocumentId: dto.parentDocumentId,
      isReplacement: true,
    });

    return {
      success: true,
      message: 'Replacement file queued for OCR processing',
    };
  }

  /**
   * Submit a large composite multi-requirement PDF for segregation and batch processing.
   */
  async processCompositeBatch(
    dto: ProcessCompositeBatchDto,
  ): Promise<{ success: boolean; message: string }> {
    const s3Files =
      dto.s3Key && dto.fileName
        ? [
            {
              s3Key: dto.s3Key,
              fileName: dto.fileName,
              fileSize: dto.fileSize || 0,
              fileType: dto.fileType || 'application/pdf',
            },
          ]
        : [];
    const files = dto.files?.length ? dto.files : s3Files;

    if (files.length === 0) {
      throw new Error('No files provided for composite batch processing');
    }

    const jobData = {
      transactionId: dto.transactionId,
      transactionServiceId: dto.transactionServiceId || null,
      serviceId: dto.serviceId || null,
      documentId: dto.documentId || null,
      requirementId: dto.requirementId || null,
      userId: dto.userId,
      files,
      // Keep these for backward compatibility in case some older jobs expect them
      s3Key: files[0].s3Key,
      fileName: files[0].fileName,
      fileSize: files[0].fileSize,
      fileType: files[0].fileType,
    };

    this.logger.log(
      `Enqueuing composite batch upload with ${files.length} file(s) for transactionId=${dto.transactionId}`,
    );
    await this.ocrBatchQueue.add(`batch-split-${dto.transactionId}`, jobData);
    return {
      success: true,
      message: 'Composite documents queued for segregation and OCR processing',
    };
  }

  /**
   * Get OCR statuses for a list of document IDs (AC 18-30).
   */
  async getStatus(documentIds: string[]): Promise<
    {
      documentId: string;
      status: OCRStatus;
      reasonCode: OCRReasonCode | null;
      confidence: number;
      failedReason: string | null;
      canReplace: boolean;
      canRetry: boolean;
      processedDate: Date | null;
    }[]
  > {
    if (!documentIds || documentIds.length === 0) {
      return [];
    }

    const documents = await this.documentRepo.find({
      where: { id: In(documentIds), deletedDate: IsNull() },
    });

    return documents.map((doc) => {
      let status: OCRStatus = OCRStatus.PROCESSING;
      let failureMetadata = getOcrFailureMetadata(null);

      if (doc.ocrProcessed) {
        if (doc.ocrProcessFailedReason) {
          const mappedFailure = getOcrFailureMetadata(doc.ocrProcessFailedReason);
          const isProcessingFailure =
            doc.ocrProcessFailedReason.startsWith(OCR_PROCESSING_FAILURE_PREFIX) ||
            mappedFailure.reasonCode === OCRReasonCode.OCR_SERVICE_UNAVAILABLE;
          status = isProcessingFailure ? OCRStatus.PROCESSING_FAILED : OCRStatus.NOT_READABLE;
          failureMetadata = isProcessingFailure
            ? getOcrProcessingFailureMetadata(
                doc.ocrProcessFailedReason.slice(OCR_PROCESSING_FAILURE_PREFIX.length).trim(),
              )
            : getOcrFailureMetadata(doc.ocrProcessFailedReason);
        } else {
          status = OCRStatus.SUCCESS;
        }
      }

      return {
        documentId: doc.id,
        status,
        reasonCode:
          status === OCRStatus.PROCESSING || status === OCRStatus.SUCCESS
            ? null
            : failureMetadata.reasonCode,
        confidence: Number(doc.ocrConfidence || 0),
        failedReason:
          status === OCRStatus.PROCESSING || status === OCRStatus.SUCCESS
            ? null
            : failureMetadata.message,
        canReplace: status === OCRStatus.NOT_READABLE && failureMetadata.canReplace,
        canRetry: status === OCRStatus.PROCESSING_FAILED && failureMetadata.canRetry,
        processedDate: doc.ocrProcessedDate,
      };
    });
  }

  /**
   * Manually update an OCR field value (AC 21-24, 45-46).
   */
  async updateField(
    dto: UpdateFieldDto,
  ): Promise<{ success: boolean; field: ExtractedFieldEntity }> {
    this.logger.log(
      `User ${dto.userId} manually updating field "${dto.fieldName}" on document ${dto.documentId}`,
    );

    let field = await this.extractedFieldRepo.findOne({
      where: { documentId: dto.documentId, field: dto.fieldName, deletedDate: IsNull() },
    });

    if (field) {
      field.value = dto.value;
      field.isUserModified = true;
    } else {
      field = this.extractedFieldRepo.create({
        documentId: dto.documentId,
        field: dto.fieldName,
        value: dto.value,
        isUserModified: true,
        extractedDate: new Date(),
        placeholder: dto.fieldName.trim(),
      });
    }

    const savedField = await this.extractedFieldRepo.save(field);

    // Record Audit Trail for manual modification (AC 45-46)
    await this.auditTrailService.create({
      userId: dto.userId,
      action: OCRAuditAction.VALUE_UPDATED,
      entity: OCR_MODULE_NAME,
      details: JSON.stringify({
        documentId: dto.documentId,
        fieldName: dto.fieldName,
        newValue: dto.value,
      }),
      result: AuditTrailStatus.SUCCESS,
    });

    return {
      success: true,
      field: savedField,
    };
  }

  /**
   * Get all extracted OCR fields for a document.
   */
  async getFields(documentId: string): Promise<ExtractedFieldEntity[]> {
    return this.extractionService.getFieldsByDocumentId(documentId);
  }

  /**
   * Cascading delete of OCR results when a document is removed (AC 8-9).
   */
  async removeDocumentOcr(documentId: string): Promise<void> {
    this.logger.log(`Removing OCR results for document ${documentId}`);
    await this.extractionService.deleteFieldsByDocumentId(documentId);
    await this.documentRepo.update(documentId, {
      ocrProcessed: false,
      ocrText: '',
      ocrConfidence: 0,
      ocrProcessFailedReason: null,
    });
  }

  /**
   * Handle re-execution with Overwrite / Keep Existing Values resolution (AC 36-38, 60-63).
   */
  async handleReExecution(
    documentId: string,
    newExtractedFields: {
      fieldName: string;
      value: string | null;
      confidence: number;
      placeholder?: string | null;
    }[],
    overwrite: boolean,
  ): Promise<ExtractedFieldEntity[]> {
    this.logger.log(`Handling re-execution for document ${documentId} (overwrite=${overwrite})`);

    const existingFields = await this.extractionService.getFieldsByDocumentId(documentId);
    const existingMap = new Map(existingFields.map((f) => [f.field, f]));

    const fieldsToSave: ExtractedFieldEntity[] = [];

    for (const newField of newExtractedFields) {
      const existing = existingMap.get(newField.fieldName);

      if (existing) {
        if (existing.isUserModified && !overwrite) {
          // Keep existing user modified values (AC 38, 63)
          fieldsToSave.push(existing);
        } else {
          // Overwrite with newly extracted OCR results (AC 37, 62)
          existing.value = newField.value;
          existing.confidence = newField.confidence;
          existing.placeholder = newField.placeholder?.trim() || newField.fieldName.trim();
          existing.isUserModified = false;
          fieldsToSave.push(existing);
        }
      } else {
        const created = this.extractedFieldRepo.create({
          documentId,
          field: newField.fieldName,
          value: newField.value,
          confidence: newField.confidence,
          isUserModified: false,
          extractedDate: new Date(),
          placeholder: newField.placeholder?.trim() || newField.fieldName.trim(),
        });
        fieldsToSave.push(created);
      }
    }

    return this.extractedFieldRepo.save(fieldsToSave);
  }
}
