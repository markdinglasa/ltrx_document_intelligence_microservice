// @ts-ignore
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Job, Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { IsNull, Repository } from 'typeorm';
import {
  formatOcrFailureAuditMessage,
  formatOcrSuccessAuditMessage,
  formatOcrUnreadableAuditMessage,
} from '../../../shared/common/audit-message.util.js';
import {
  OCR_LOW_CONFIDENCE_THRESHOLD,
  OCR_MODULE_NAME,
  OCR_PROCESSING_FAILURE_PREFIX,
  OCR_PROCESSING_QUEUE,
  OCRAuditAction,
  OCRFailureReason,
  OCRHistoryStatus,
  OCRStatus,
} from '../../../shared/common/ocr-enums.js';
import {
  getOcrFailureMetadata,
  getOcrProcessingFailureMetadata,
} from '../../../shared/common/ocr-failure.util.js';
import { AuditTrailStatus } from '../../../shared/common/status.js';
import { AuditTrailService } from '../../../shared/contracts/audit-trail.service.abstract.js';
import { S3Service } from '../../../shared/infrastructure/aws/s3.service.js';
import { getPermanentTextractFailureReason } from '../../../shared/infrastructure/aws/textract-error.util.js';
import DocumentEntity from '../../../shared/infrastructure/database/entities/document.entity.js';
import OCRRequestHistoryEntity from '../../../shared/infrastructure/database/entities/ocr-request-history.entity.js';
import RequirementEntity from '../../../shared/infrastructure/database/entities/requirement.entity.js';
import TransactionServiceEntity from '../../../shared/infrastructure/database/entities/transaction-service.entity.js';
import TransactionEntity from '../../../shared/infrastructure/database/entities/transaction.entity.js';
import { generateFileNameFromFormat } from '../../../shared/utils/file-name-generator.js';
import { isValidGuid, sanitizeGuid } from '../../../shared/utils/guid.util.js';
import { describeQueueWait, timeStage } from '../../../shared/utils/stage-timer.util.js';
import { ClassificationAuditService } from '../../classification/services/classification-audit.service.js';
import { ClassificationService } from '../../classification/services/classification.service.js';
import { ExtractionService } from '../../extraction/services/extraction.service.js';
import { OcrPipelineService } from '../../ocr/services/ocr-pipeline.service.js';
import { RequirementDocumentGuardService } from '../../validation/services/requirement-document-guard.service.js';
import { ValidationService } from '../../validation/services/validation.service.js';
import { OcrJobData } from '../ocr-queue.constants.js';
import { DocumentRoutingNotificationService } from '../services/document-routing-notification.service.js';
import { ParentOcrCompletionService } from '../services/parent-ocr-completion.service.js';
import { OcrProcessResponse, UnreadableDocumentParams } from '../types/ocr.processor.types.js';

interface OcrProcessingContext {
  resolvedServiceId: string | null;
  transaction: TransactionEntity | null;
  transactionNumber: string;
  activeRequirementId: string | null;
  requirementName: string;
  isClassificationEnabled: boolean;
}

interface ClassificationAuditInfo {
  confidence?: number;
  confidenceTier?: 'HIGH' | 'MEDIUM' | 'LOW';
  resolutionMethod?: string;
  evidenceCategory?: string;
  requiresManualReview?: boolean;
}

interface ClassificationResultState {
  activeRequirementId: string | null;
  requirementName: string;
  classificationAuditInfo: ClassificationAuditInfo | null;
  classificationResolutionMethod?: string;
  classificationReviewReason?: string;
  classificationReviewRequirementName?: string;
}

@Processor(OCR_PROCESSING_QUEUE)
export class OcrProcessor extends WorkerHost {
  private readonly logger = new Logger(OcrProcessor.name);

  constructor(
    private readonly s3Service: S3Service,
    private readonly ocrPipelineService: OcrPipelineService,
    private readonly validationService: ValidationService,
    private readonly requirementDocumentGuardService: RequirementDocumentGuardService,
    private readonly classificationService: ClassificationService,
    private readonly extractionService: ExtractionService,
    private readonly auditTrailService: AuditTrailService,
    private readonly classificationAuditService: ClassificationAuditService,
    private readonly documentRoutingNotificationService: DocumentRoutingNotificationService,
    private readonly parentOcrCompletionService: ParentOcrCompletionService,
    @InjectQueue('notify_single_queue')
    private readonly notificationQueue: Queue,
    @InjectRepository(DocumentEntity)
    private readonly documentRepo: Repository<DocumentEntity>,
    @InjectRepository(RequirementEntity)
    private readonly requirementRepo: Repository<RequirementEntity>,
    @InjectRepository(OCRRequestHistoryEntity)
    private readonly ocrHistoryRepo: Repository<OCRRequestHistoryEntity>,
    @InjectRepository(TransactionEntity)
    private readonly transactionRepo: Repository<TransactionEntity>,
    @InjectRepository(TransactionServiceEntity)
    private readonly transactionServiceRepo: Repository<TransactionServiceEntity>,
  ) {
    super();
  }

  private isClassificationFlagActive(rawVal: any): boolean {
    if (rawVal === true || rawVal === 1 || rawVal === '1') return true;
    if (Buffer.isBuffer(rawVal) && rawVal[0] === 1) return true;
    return false;
  }

  private async resolveServiceAndRequirementContext(
    jobData: OcrJobData,
  ): Promise<OcrProcessingContext> {
    const {
      transactionId,
      transactionServiceId,
      serviceId: initialServiceId,
      requirementId: initialRequirementId,
    } = jobData;

    let resolvedServiceId = initialServiceId || null;
    if (!resolvedServiceId && transactionServiceId) {
      const ts = await this.transactionServiceRepo.findOne({
        where: { id: transactionServiceId, deletedDate: IsNull() },
      });
      if (ts?.serviceId) {
        resolvedServiceId = ts.serviceId;
      }
    }
    if (!resolvedServiceId && transactionId) {
      const ts = await this.transactionServiceRepo.findOne({
        where: { transactionId, deletedDate: IsNull() },
      });
      if (ts?.serviceId) {
        resolvedServiceId = ts.serviceId;
      }
    }

    const transaction = transactionId
      ? await this.transactionRepo.findOne({
          where: { id: transactionId, deletedDate: IsNull() },
          relations: ['user'],
        })
      : null;
    const transactionNumber =
      transaction?.transactionNumber || transactionId || 'Unknown transaction';

    const activeRequirementId = sanitizeGuid(initialRequirementId);
    let requirementName = 'Unknown Requirement';
    let isClassificationEnabled = true;

    if (activeRequirementId && isValidGuid(activeRequirementId)) {
      const req = await this.requirementRepo.findOne({
        where: { id: activeRequirementId, deletedDate: IsNull() },
      });
      if (req) {
        requirementName = req.name;
        isClassificationEnabled = this.isClassificationFlagActive(req.isClassificationEnabled);
      }
    }

    return {
      resolvedServiceId,
      transaction,
      transactionNumber,
      activeRequirementId,
      requirementName,
      isClassificationEnabled,
    };
  }

  private async downloadAndValidateFile(
    job: Job<OcrJobData>,
    context: OcrProcessingContext,
  ): Promise<{ isReadable: boolean; fileBuffer?: Buffer; failureReason?: string }> {
    const { documentId, userId, transactionId, s3Key, fileName, fileType, parentDocumentId } =
      job.data;
    const fileBuffer = await this.s3Service.downloadFile(s3Key);

    const unreadableCheck = this.validationService.detectUnreadableConditions(
      fileBuffer,
      fileName,
      fileType,
    );
    if (!unreadableCheck.isReadable) {
      const failureReason = unreadableCheck.failureReason || OCRFailureReason.UNSUPPORTED_CONTENT;
      this.logger.warn(`Document ${documentId} is unreadable: ${failureReason}`);

      await this.handleUnreadableDocument({
        documentId,
        userId,
        transactionId,
        requirementName: context.requirementName,
        fileName,
        failureReason,
        serviceId: context.resolvedServiceId,
        requirementId: context.activeRequirementId,
        parentDocumentId,
      });
      return { isReadable: false, failureReason };
    }

    return { isReadable: true, fileBuffer };
  }

  private async executeOcrPipeline(
    fileBuffer: Buffer,
    job: Job<OcrJobData>,
    context: OcrProcessingContext,
  ): Promise<{
    success: boolean;
    ocrResult?: any;
    preprocessingApplied?: boolean;
    failureReason?: string;
  }> {
    const { documentId, userId, transactionId, s3Key, fileName, parentDocumentId } = job.data;
    let ocrResult: any;
    let preprocessingApplied = false;

    try {
      const layoutOcrResult = await this.ocrPipelineService.processOcrWithLayoutFallback(
        fileBuffer,
        fileName,
        s3Key,
      );
      ocrResult = layoutOcrResult;
      preprocessingApplied = layoutOcrResult.preprocessingApplied;
    } catch (ocrError: any) {
      const permanentFailureReason = getPermanentTextractFailureReason(ocrError);
      if (permanentFailureReason) {
        this.logger.warn(
          `Textract reported permanent document failure for document ${documentId}, s3Key=${s3Key}, failureReason=${permanentFailureReason}: ${ocrError.message}`,
        );
        await this.handleUnreadableDocument({
          documentId,
          userId,
          transactionId,
          requirementName: context.requirementName,
          fileName,
          failureReason: permanentFailureReason,
          serviceId: context.resolvedServiceId,
          requirementId: context.activeRequirementId,
          parentDocumentId,
        });
        return { success: false, failureReason: permanentFailureReason };
      }
      throw ocrError;
    }

    if (!ocrResult?.text || ocrResult.text.trim().length === 0) {
      const failureReason = OCRFailureReason.TEXT_EXTRACTION_FAILED;
      await this.handleUnreadableDocument({
        documentId,
        userId,
        transactionId,
        requirementName: context.requirementName,
        fileName,
        failureReason,
        serviceId: context.resolvedServiceId,
        requirementId: context.activeRequirementId,
        parentDocumentId,
      });
      return { success: false, failureReason };
    }

    if (Number(ocrResult.confidence || 0) < OCR_LOW_CONFIDENCE_THRESHOLD) {
      const failureReason = OCRFailureReason.UNREADABLE_SCAN;
      await this.handleUnreadableDocument({
        documentId,
        userId,
        transactionId,
        requirementName: context.requirementName,
        fileName,
        failureReason,
        serviceId: context.resolvedServiceId,
        requirementId: context.activeRequirementId,
        parentDocumentId,
      });
      return { success: false, failureReason };
    }

    return { success: true, ocrResult, preprocessingApplied };
  }

  private async performDocumentClassification(
    ocrResult: any,
    preprocessingApplied: boolean,
    job: Job<OcrJobData>,
    context: OcrProcessingContext,
  ): Promise<ClassificationResultState> {
    const { documentId, transactionId, fileName } = job.data;
    let activeRequirementId = context.activeRequirementId;
    let requirementName = context.requirementName;

    let classificationAuditInfo: ClassificationAuditInfo | null = null;
    let classificationResolutionMethod: string | undefined;
    let classificationReviewReason: string | undefined;
    let classificationReviewRequirementName: string | undefined;

    if (activeRequirementId && (!context.isClassificationEnabled || job.data.isReplacement)) {
      const reason = job.data.isReplacement
        ? 'Manual mapping replacement job.'
        : 'Classification disabled for this requirement.';

      await this.documentRepo.update(documentId, {
        classificationReviewStatus: 'PINNED',
        classificationReviewReason: reason,
      });

      await this.classificationAuditService.logClassification({
        documentId,
        transactionId,
        serviceId: context.resolvedServiceId,
        requirementId: activeRequirementId,
        requirementName,
        confidence: null,
        confidenceTier: null,
        resolutionMethod: 'PINNED',
        evidenceCategory: 'USER_PINNED',
        preprocessingApplied,
        wasRerouted: false,
        requiresManualReview: false,
      });
    }

    if (
      (!activeRequirementId || (context.isClassificationEnabled && !job.data.isReplacement)) &&
      context.resolvedServiceId &&
      isValidGuid(context.resolvedServiceId)
    ) {
      const applicantName = [
        context.transaction?.user?.firstName,
        context.transaction?.user?.lastName,
      ]
        .filter((name): name is string => Boolean(name?.trim()))
        .join(' ');
      const classification = await this.classificationService.classifyDocument(
        ocrResult.text,
        context.resolvedServiceId,
        {
          ocrConfidence: Number(ocrResult.confidence || 0),
          fileName,
          ...(applicantName ? { applicantName } : {}),
        },
      );
      classificationResolutionMethod = classification?.resolutionMethod;
      classificationReviewReason = classification?.reviewReason;
      classificationReviewRequirementName = classification?.requirementName;
      if (classification) {
        classificationAuditInfo = {
          confidence: classification.confidence,
          confidenceTier: classification.confidenceTier,
          resolutionMethod: classification.resolutionMethod,
          evidenceCategory: classification.evidenceCategory,
          requiresManualReview: classification.requiresManualReview,
        };
      }
      if (classification?.requirementId && isValidGuid(classification.requirementId)) {
        activeRequirementId = sanitizeGuid(classification.requirementId);
        requirementName = classification.requirementName;

        await this.documentRepo.update(documentId, {
          requirementId: activeRequirementId,
          category: 'REQUIREMENT',
          classificationConfidence: classification.confidence,
          classificationTier: classification.confidenceTier,
          classificationReviewStatus: 'AUTO_ACCEPTED',
          classificationReviewReason: null,
        });

        await this.classificationAuditService.logClassification({
          documentId,
          transactionId,
          serviceId: context.resolvedServiceId,
          requirementId: activeRequirementId,
          requirementName,
          confidence: classification.confidence,
          confidenceTier: classification.confidenceTier,
          resolutionMethod: classification.resolutionMethod,
          evidenceCategory: classification.evidenceCategory,
          preprocessingApplied,
          aiRawResponse: JSON.stringify(classification),
          wasRerouted: false,
          requiresManualReview: classification.requiresManualReview,
        });
      } else {
        activeRequirementId = null;
        requirementName = 'Unknown Requirement';
      }
    }

    return {
      activeRequirementId,
      requirementName,
      classificationAuditInfo,
      classificationResolutionMethod,
      classificationReviewReason,
      classificationReviewRequirementName,
    };
  }

  private async handleUnclassifiedDocument(
    ocrResult: any,
    preprocessingApplied: boolean,
    classificationState: ClassificationResultState,
    job: Job<OcrJobData>,
    context: OcrProcessingContext,
  ): Promise<OcrProcessResponse> {
    const { documentId, transactionId, userId, fileName, parentDocumentId } = job.data;
    const unclassifiedMessage =
      'We could not identify a matching requirement for this document. It was moved to Other Files for manual review.';

    await this.documentRepo.update(documentId, {
      category: 'OTHER_FILES',
      requirementId: null,
      ocrProcessed: true,
      ocrText: ocrResult.text.substring(0, 255),
      ocrConfidence: Number(ocrResult.confidence.toFixed(2)),
      ocrProcessFailedReason: null,
      classificationReviewStatus: classificationState.classificationAuditInfo?.requiresManualReview
        ? 'MANUAL_REVIEW'
        : null,
      classificationReviewReason: classificationState.classificationReviewReason || null,
      notes: `UNCLASSIFIED_DOCUMENT: ${unclassifiedMessage}`,
      ocrProcessedDate: new Date(),
    });

    if (classificationState.classificationAuditInfo) {
      await this.classificationAuditService.logClassification({
        documentId,
        transactionId,
        serviceId: context.resolvedServiceId,
        requirementId: null,
        requirementName: classificationState.classificationReviewRequirementName || null,
        confidence: classificationState.classificationAuditInfo.confidence,
        confidenceTier: classificationState.classificationAuditInfo.confidenceTier,
        resolutionMethod: classificationState.classificationAuditInfo.resolutionMethod,
        evidenceCategory: classificationState.classificationAuditInfo.evidenceCategory,
        preprocessingApplied,
        wasRerouted: true,
        rerouteReason:
          classificationState.classificationReviewReason || 'No active requirement was resolved.',
        requiresManualReview: true,
      });
    }

    if (!parentDocumentId) {
      await this.documentRoutingNotificationService.publish({
        userId,
        transactionId,
        documentId,
        fileName,
        reason: 'UNCLASSIFIED',
        requirementId: null,
        requirementName: null,
        message: unclassifiedMessage,
        details: classificationState.classificationResolutionMethod || 'UNRESOLVED',
        link: `/transactions/${transactionId}`,
      });
    }

    return {
      success: true,
      status: OCRStatus.SUCCESS,
      failureReason: 'UNCLASSIFIED_DOCUMENT',
    };
  }

  private async validateAssignmentGuard(
    fileBuffer: Buffer,
    ocrResult: any,
    classificationState: ClassificationResultState,
    job: Job<OcrJobData>,
    context: OcrProcessingContext,
  ): Promise<{ allowed: boolean; failureReason?: string }> {
    const {
      documentId,
      transactionId,
      transactionServiceId,
      userId,
      fileName,
      s3Key,
      fileSize,
      parentDocumentId,
      isReplacement,
    } = job.data;
    const { activeRequirementId, requirementName, classificationAuditInfo } = classificationState;

    if (!activeRequirementId || !isValidGuid(activeRequirementId)) {
      return { allowed: true };
    }

    const contentHash = this.requirementDocumentGuardService.hashContent(fileBuffer);
    const replacement = isReplacement ? 'OCR_RECLASSIFICATION' : 'DIRECT_UPLOAD';
    const guarded = await this.requirementDocumentGuardService.withAssignmentGuard(
      {
        transactionId,
        transactionServiceId,
        requirementId: activeRequirementId,
        documentId,
        parentDocumentId: parentDocumentId || null,
        fileName,
        fileSize: Number(fileSize || fileBuffer.length),
        contentHash,
        source: parentDocumentId ? 'COMPOSITE_UPLOAD' : replacement,
      },
      async (decision, manager) => {
        const documentRepository = manager.getRepository(DocumentEntity);
        if (decision.allowed) {
          await documentRepository.update(documentId, { contentHash });
        } else {
          await documentRepository.update(documentId, {
            category: 'OTHER_FILES',
            requirementId: null,
            contentHash,
            ocrProcessed: true,
            ocrText: ocrResult.text.substring(0, 255),
            ocrConfidence: Number(ocrResult.confidence.toFixed(2)),
            ocrProcessFailedReason: decision.message,
            classificationReviewStatus: 'MANUAL_REVIEW',
            classificationReviewReason: decision.message,
            notes: decision.message,
            ocrProcessedDate: new Date(),
            updatedDate: new Date(),
          });
        }
        return decision;
      },
    );

    if (!guarded.decision.allowed) {
      const failureReason = guarded.decision.message || 'Requirement assignment rejected.';
      this.logger.warn(
        `Document ${documentId} for transaction ${transactionId} was rerouted to OTHER_FILES: ${failureReason}`,
      );

      await this.classificationAuditService.logClassification({
        documentId,
        transactionId,
        serviceId: context.resolvedServiceId,
        requirementId: activeRequirementId,
        requirementName,
        confidence: classificationAuditInfo?.confidence,
        confidenceTier: classificationAuditInfo?.confidenceTier,
        resolutionMethod: classificationAuditInfo?.resolutionMethod,
        wasRerouted: true,
        rerouteReason: failureReason,
        requiresManualReview: true,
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

      if (
        guarded.decision.outcome === 'DUPLICATE' ||
        (guarded.decision.outcome === 'MAX_FILES_REACHED' &&
          guarded.decision.existingDocumentId)
      ) {
        await this.documentRoutingNotificationService.publish({
          userId,
          transactionId,
          documentId,
          fileName,
          reason: guarded.decision.outcome === 'DUPLICATE' ? 'DUPLICATE' : 'MAX_FILES_REACHED',
          requirementId: activeRequirementId,
          requirementName: guarded.decision.requirementName || requirementName,
          existingDocumentId: guarded.decision.existingDocumentId || null,
          message: failureReason,
          details: failureReason,
          link: `/transactions/${transactionId}`,
        });
      }

      return { allowed: false, failureReason };
    }

    return { allowed: true };
  }

  private async finalizeOcrSuccess(
    fileBuffer: Buffer,
    ocrResult: any,
    classificationState: ClassificationResultState,
    job: Job<OcrJobData>,
    context: OcrProcessingContext,
  ): Promise<OcrProcessResponse> {
    const { documentId, userId, transactionId, s3Key, fileName, parentDocumentId } = job.data;
    const { activeRequirementId, requirementName } = classificationState;

    const { extractedFields, finalFileName } = await this.performExtraction(
      documentId,
      ocrResult.text,
      activeRequirementId,
      context.resolvedServiceId,
      fileName,
      transactionId,
    );

    await this.documentRepo.update(documentId, {
      originalFileName: finalFileName,
      ocrProcessed: true,
      ocrText: ocrResult.text.substring(0, 255),
      ocrConfidence: Number(ocrResult.confidence.toFixed(2)),
      contentHash: this.requirementDocumentGuardService.hashContent(fileBuffer),
      ocrProcessFailedReason: null,
      notes: null,
      ocrProcessedDate: new Date(),
    });

    await this.ocrHistoryRepo.save(
      this.ocrHistoryRepo.create({
        id: randomUUID().toUpperCase(),
        documentId,
        userId,
        status: OCRHistoryStatus.SUCCESS,
        response: JSON.stringify(extractedFields),
        payload: JSON.stringify({
          fileName: finalFileName,
          s3Key,
          serviceId: context.resolvedServiceId,
          requirementId: activeRequirementId,
        }),
        errorMessage: null,
        timestamp: new Date(),
      }),
    );

    await this.auditTrailService.create({
      userId,
      action: OCRAuditAction.EXTRACTION_COMPLETED,
      entity: OCR_MODULE_NAME,
      details: formatOcrSuccessAuditMessage({
        transactionNumber: context.transactionNumber,
        requirementName,
        fileName: finalFileName,
        fieldsExtracted: extractedFields.length,
      }),
      result: AuditTrailStatus.SUCCESS,
    });

    try {
      await this.notificationQueue.add('ocr_status_update', {
        triggerUserId: userId,
        payload: {
          userId,
          type: 'OCR_STATUS_UPDATE',
          event: 'OCR_STATUS_UPDATE',
          documentId,
          parentDocumentId,
          fileName: finalFileName,
          status: 'Completed',
          message: `OCR processing completed for ${finalFileName}`,
          details: null,
          link: null,
        },
      });
    } catch (emitErr: any) {
      this.logger.warn(
        `Failed to emit per-document OCR_STATUS_UPDATE for ${documentId}: ${emitErr.message}`,
      );
    }

    this.logger.log(`OCR processing completed successfully for documentId=${documentId}`);
    return {
      success: true,
      status: OCRStatus.SUCCESS,
      extractedCount: extractedFields.length,
    };
  }

  private async handleProcessError(
    error: any,
    job: Job<OcrJobData>,
    context: OcrProcessingContext,
  ): Promise<void> {
    const { documentId, userId, transactionId, fileName, s3Key, parentDocumentId } = job.data;
    this.logger.error(
      `Error processing OCR for documentId=${documentId}: ${error.message}`,
      error.stack,
    );

    const maxAttempts = Number(job.opts?.attempts || 1);
    const isPageLimit = error.message?.includes('DOCUMENT_PAGE_LIMIT_EXCEEDED');
    const isFinalAttempt = (job.attemptsMade || 0) + 1 >= maxAttempts || isPageLimit;
    if (isFinalAttempt) {
      await this.documentRepo.update(documentId, {
        ocrProcessed: true,
        ocrProcessFailedReason: isPageLimit ? OCRFailureReason.PAGE_LIMIT_EXCEEDED : `${OCR_PROCESSING_FAILURE_PREFIX} ${error.message}`,
        notes: isPageLimit ? 'OCR - Needs Replacement' : 'OCR - Processing Failed',
        ocrProcessedDate: new Date(),
      });
    } else {
      await this.documentRepo.update(documentId, {
        ocrProcessed: false,
        ocrProcessFailedReason: null,
        notes: `OCR - Retrying (${(job.attemptsMade || 0) + 1}/${maxAttempts})`,
      });
    }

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

    if (isFinalAttempt) {
      const failureMetadata = getOcrProcessingFailureMetadata(error.message);

      await this.auditTrailService.create({
        userId,
        action: OCRAuditAction.PROCESSING_FAILED,
        entity: OCR_MODULE_NAME,
        details: formatOcrFailureAuditMessage({
          transactionNumber: context.transactionNumber,
          requirementName: context.requirementName,
          fileName,
          failureReason: failureMetadata.message,
        }),
        result: AuditTrailStatus.ERROR,
      });

      try {
        await this.notificationQueue.add('ocr_status_update', {
          triggerUserId: userId,
          payload: {
            userId,
            type: 'OCR_STATUS_UPDATE',
            event: 'OCR_STATUS_UPDATE',
            documentId,
            parentDocumentId,
            fileName,
            status: OCRStatus.PROCESSING_FAILED,
            reasonCode: failureMetadata.reasonCode,
            message: failureMetadata.message,
            details: failureMetadata.message,
            canReplace: failureMetadata.canReplace,
            canRetry: failureMetadata.canRetry,
            link: `/transactions/${transactionId}`,
          },
        });
      } catch (notificationError: any) {
        this.logger.warn(
          `Failed to notify processing failure for ${documentId}: ${notificationError.message}`,
        );
      }
    }

    try {
      await this.notificationQueue.add('ocr_status_update', {
        triggerUserId: userId,
        payload: {
          userId,
          type: 'OCR_STATUS_UPDATE',
          event: 'OCR_STATUS_UPDATE',
          documentId,
          parentDocumentId,
          fileName,
          status: 'Error',
          message: `OCR processing failed: ${error.message}`,
          details: null,
          link: null,
        },
      });
    } catch (emitErr: any) {
      this.logger.warn(
        `Failed to emit per-document OCR_STATUS_UPDATE error for ${documentId}: ${emitErr.message}`,
      );
    }
  }

  private async finalizeParentCompletion(job: Job<OcrJobData>): Promise<void> {
    if (job.data.parentDocumentId) {
      try {
        await this.parentOcrCompletionService.completeParentIfReady({
          parentDocumentId: job.data.parentDocumentId,
          userId: job.data.userId,
          transactionId: job.data.transactionId,
        });
      } catch (error: unknown) {
        this.logger.error(
          `Failed to finalize composite parent status: parentId=${job.data.parentDocumentId}, error=${(error as Error).message}`,
        );
      }
    }
  }

  async process(job: Job<OcrJobData>): Promise<OcrProcessResponse> {
    const tag = `ocr doc=${job.data.documentId} parent=${job.data.parentDocumentId || '-'}`;
    this.logger.log(`${describeQueueWait(job)} ${tag}`);
    const context = await timeStage(this.logger, `${tag} stage=context`, () =>
      this.resolveServiceAndRequirementContext(job.data),
    );
    this.logger.log(
      `Starting OCR processing for documentId=${job.data.documentId}, file=${job.data.fileName}`,
    );

    try {
      return await timeStage(this.logger, `${tag} stage=total`, () =>
        this.runOcrStages(job, context, tag),
      );
    } catch (error: unknown) {
      await this.handleProcessError(error, job, context);
      throw error;
    } finally {
      await timeStage(this.logger, `${tag} stage=parentCompletion`, () =>
        this.finalizeParentCompletion(job),
      );
    }
  }

  private async runOcrStages(
    job: Job<OcrJobData>,
    context: OcrProcessingContext,
    tag: string,
  ): Promise<OcrProcessResponse> {
    const fileRes = await timeStage(this.logger, `${tag} stage=download`, () =>
      this.downloadAndValidateFile(job, context),
    );
    if (!fileRes.isReadable || !fileRes.fileBuffer) {
      return {
        success: false,
        status: OCRStatus.NOT_READABLE,
        failureReason: fileRes.failureReason,
      };
    }
    const fileBuffer = fileRes.fileBuffer;

    const ocrRes = await timeStage(this.logger, `${tag} stage=ocrPipeline`, () =>
      this.executeOcrPipeline(fileBuffer, job, context),
    );
    if (!ocrRes.success || !ocrRes.ocrResult) {
      return {
        success: false,
        status: OCRStatus.NOT_READABLE,
        failureReason: ocrRes.failureReason,
      };
    }

    const classificationState = await timeStage(this.logger, `${tag} stage=classification`, () =>
      this.performDocumentClassification(
        ocrRes.ocrResult,
        Boolean(ocrRes.preprocessingApplied),
        job,
        context,
      ),
    );

    if (!classificationState.activeRequirementId) {
      return await this.handleUnclassifiedDocument(
        ocrRes.ocrResult,
        Boolean(ocrRes.preprocessingApplied),
        classificationState,
        job,
        context,
      );
    }

    const guardRes = await timeStage(this.logger, `${tag} stage=assignmentGuard`, () =>
      this.validateAssignmentGuard(fileBuffer, ocrRes.ocrResult, classificationState, job, context),
    );
    if (!guardRes.allowed) {
      return {
        success: false,
        status: OCRStatus.PROCESSING_FAILED,
        failureReason: guardRes.failureReason,
      };
    }

    return await timeStage(this.logger, `${tag} stage=extractAndFinalize`, () =>
      this.finalizeOcrSuccess(fileBuffer, ocrRes.ocrResult, classificationState, job, context),
    );
  }

  private async resolveDynamicFileName(
    fileName: string,
    activeRequirementId: string | null,
    extractedFields: { field: string; value: string | null; confidence: number }[],
    transactionId?: string,
  ): Promise<string> {
    if (!activeRequirementId || extractedFields.length === 0) return fileName;

    const req = await this.requirementRepo.findOne({
      where: { id: activeRequirementId, deletedDate: IsNull() },
    });

    if (!req?.fileNameFormat) return fileName;

    const fieldMap = new Map<string, string>();
    for (const ef of extractedFields) {
      if (ef.field && ef.value) {
        fieldMap.set(ef.field.toLowerCase().trim(), ef.value);
      }
    }

    const titleNumber =
      fieldMap.get('title no.') ||
      fieldMap.get('title number') ||
      fieldMap.get('title no') ||
      undefined;
    const aprn = fieldMap.get('aprn') || undefined;
    const tin = fieldMap.get('tin') || undefined;
    const notarizationDate =
      fieldMap.get('notarization date') || fieldMap.get('notarized date') || undefined;
    const orNumber =
      fieldMap.get('or number') ||
      fieldMap.get('official receipt number') ||
      fieldMap.get('receipt number') ||
      undefined;
    const ownerName =
      fieldMap.get("owner's name") ||
      fieldMap.get('owner name') ||
      fieldMap.get('client name') ||
      undefined;
    const idName = fieldMap.get('id name') || fieldMap.get('id type') || undefined;
    const idNumber = fieldMap.get('id number') || undefined;
    const buyerName =
      fieldMap.get("buyer's name") ||
      fieldMap.get('buyer name') ||
      fieldMap.get('vendee/buyer') ||
      undefined;

    if (
      !titleNumber &&
      !aprn &&
      !tin &&
      !notarizationDate &&
      !orNumber &&
      !ownerName &&
      !idName &&
      !idNumber &&
      !buyerName
    ) {
      return fileName;
    }

    let txnNumber = 'TXN';
    let applicantName = 'applicant';
    if (transactionId) {
      const tx = await this.transactionRepo.findOne({
        where: { id: transactionId, deletedDate: IsNull() },
        relations: ['user'],
      });
      if (tx?.transactionNumber) txnNumber = tx.transactionNumber;
      if (tx?.user) {
        applicantName = `${tx.user.firstName || ''}_${tx.user.lastName || ''}`.trim().toLowerCase();
      }
    }

    return generateFileNameFromFormat(
      req.fileNameFormat,
      {
        applicantName,
        transactionNumber: txnNumber,
        requirementName: req.name,
        requirementCode: req.requirementCode,
        documentName: req.name,
        documentIdentifier: req.name,
        titleNumber,
        aprn,
        tin,
        notarizationDate,
        orNumber,
        ownerName,
        idName,
        idNumber,
        buyerName,
        date: new Date().toISOString().split('T')[0],
      },
      fileName,
    );
  }

  private async performExtraction(
    documentId: string,
    ocrText: string,
    activeRequirementId: string | null,
    resolvedServiceId: string | null,
    fileName: string,
    transactionId?: string,
  ): Promise<{
    extractedFields: { field: string; value: string | null; confidence: number }[];
    finalFileName: string;
  }> {
    let extractedFields: { field: string; value: string | null; confidence: number }[] = [];
    const tag = `ocr doc=${documentId}`;
    if (activeRequirementId && isValidGuid(activeRequirementId)) {
      extractedFields = await timeStage(this.logger, `${tag} stage=extractFields(bedrock)`, () =>
        this.extractionService.extractFields(ocrText, activeRequirementId, resolvedServiceId),
      );
      await timeStage(this.logger, `${tag} stage=saveExtractedFields`, () =>
        this.extractionService.saveExtractedFields(documentId, extractedFields),
      );
    }

    const finalFileName = await timeStage(this.logger, `${tag} stage=resolveFileName`, () =>
      this.resolveDynamicFileName(fileName, activeRequirementId, extractedFields, transactionId),
    );

    return { extractedFields, finalFileName };
  }

  private async handleUnreadableDocument(params: UnreadableDocumentParams): Promise<void> {
    const {
      documentId,
      userId,
      transactionId,
      requirementName,
      fileName,
      failureReason,
      serviceId,
      requirementId,
      parentDocumentId,
    } = params;

    // 1. Update Document entity
    await this.documentRepo.update(documentId, {
      ocrProcessed: true,
      ocrText: '',
      ocrConfidence: 0,
      ocrProcessFailedReason: failureReason,
      classificationReviewStatus: 'UNREADABLE',
      classificationReviewReason: failureReason,
      notes: 'OCR - Needs Replacement',
      ocrProcessedDate: new Date(),
    });

    // 2. Create blank configured fields if requirement is known
    if (requirementId && isValidGuid(requirementId) && serviceId && isValidGuid(serviceId)) {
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
      details: formatOcrUnreadableAuditMessage({
        transactionNumber:
          (transactionId &&
            (
              await this.transactionRepo.findOne({
                where: { id: transactionId, deletedDate: IsNull() },
              })
            )?.transactionNumber) ||
          transactionId ||
          'Unknown transaction',
        requirementName,
        fileName,
        failureReason,
      }),
      result: AuditTrailStatus.FAILED,
    });

    const failureMetadata = getOcrFailureMetadata(failureReason);
    try {
      await this.notificationQueue.add('ocr_status_update', {
        triggerUserId: userId,
        payload: {
          userId,
          type: 'OCR_STATUS_UPDATE',
          event: 'OCR_STATUS_UPDATE',
          documentId,
          parentDocumentId: parentDocumentId,
          fileName,
          status: OCRStatus.NOT_READABLE,
          reasonCode: failureMetadata.reasonCode,
          message: failureMetadata.message,
          details: failureMetadata.message,
          canReplace: failureMetadata.canReplace,
          canRetry: failureMetadata.canRetry,
          link: `/transactions/${transactionId}`,
        },
      });
    } catch (notificationError: any) {
      this.logger.warn(
        `Failed to notify unreadable document ${documentId}: ${notificationError.message}`,
      );
    }
  }
}
