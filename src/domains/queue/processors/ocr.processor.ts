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
  getOcrFailureMetadata,
  getOcrProcessingFailureMetadata,
} from '../../../shared/common/ocr-failure.util.js';
import {
  OCR_MODULE_NAME,
  OCR_LOW_CONFIDENCE_THRESHOLD,
  OCR_PROCESSING_FAILURE_PREFIX,
  OCR_PROCESSING_QUEUE,
  OCRAuditAction,
  OCRFailureReason,
  OCRHistoryStatus,
  OCRStatus,
} from '../../../shared/common/ocr-enums.js';
import { AuditTrailStatus } from '../../../shared/common/status.js';
import { AuditTrailService } from '../../../shared/contracts/audit-trail.service.abstract.js';
import { S3Service } from '../../../shared/infrastructure/aws/s3.service.js';
import { getPermanentTextractFailureReason } from '../../../shared/infrastructure/aws/textract-error.util.js';
import { TextractService } from '../../../shared/infrastructure/aws/textract.service.js';
import DocumentEntity from '../../../shared/infrastructure/database/entities/document.entity.js';
import OCRRequestHistoryEntity from '../../../shared/infrastructure/database/entities/ocr-request-history.entity.js';
import RequirementEntity from '../../../shared/infrastructure/database/entities/requirement.entity.js';
import TransactionServiceEntity from '../../../shared/infrastructure/database/entities/transaction-service.entity.js';
import TransactionEntity from '../../../shared/infrastructure/database/entities/transaction.entity.js';
import { generateFileNameFromFormat } from '../../../shared/utils/file-name-generator.js';
import { isValidGuid, sanitizeGuid } from '../../../shared/utils/guid.util.js';
import { DocumentImagePreprocessorService } from '../../ocr/services/document-image-preprocessor.service.js';
import { IdLayoutAnalysisService } from '../../ocr/services/id-layout-analysis.service.js';
import { OcrPipelineService } from '../../ocr/services/ocr-pipeline.service.js';
import { ClassificationAuditService } from '../../classification/services/classification-audit.service.js';
import { ClassificationService } from '../../classification/services/classification.service.js';
import { ExtractionService } from '../../extraction/services/extraction.service.js';
import { RequirementDocumentGuardService } from '../../validation/services/requirement-document-guard.service.js';
import { ValidationService } from '../../validation/services/validation.service.js';
import { DocumentRoutingNotificationService } from '../services/document-routing-notification.service.js';
import { ParentOcrCompletionService } from '../services/parent-ocr-completion.service.js';
import { OcrJobData } from '../ocr-queue.constants.js';

@Processor(OCR_PROCESSING_QUEUE)
export class OcrProcessor extends WorkerHost {
  private readonly logger = new Logger(OcrProcessor.name);

  constructor(
    private readonly s3Service: S3Service,
    private readonly textractService: TextractService,
    private readonly documentImagePreprocessorService: DocumentImagePreprocessorService,
    private readonly idLayoutAnalysisService: IdLayoutAnalysisService,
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

  // SONARQUBE ISSUE: Refactor this function to reduce its Cognitive Complexity from 19 to the 15 allowed. [+15 locations]
  async process(job: Job<OcrJobData>): Promise<any> {
    const {
      documentId,
      transactionId,
      transactionServiceId,
      serviceId: initialServiceId,
      userId,
      s3Key,
      fileName,
      requirementId: initialRequirementId,
    } = job.data;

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

    this.logger.log(`Starting OCR processing for documentId=${documentId}, file=${fileName}`);

    let activeRequirementId = sanitizeGuid(initialRequirementId);
    let requirementName = 'Unknown Requirement';
    let isClassificationEnabled = true;

    if (activeRequirementId && isValidGuid(activeRequirementId)) {
      const req = await this.requirementRepo.findOne({
        where: { id: activeRequirementId, deletedDate: IsNull() },
      });
      if (req) {
        requirementName = req.name;
        isClassificationEnabled = req.isClassificationEnabled;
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
          resolvedServiceId,
          activeRequirementId,
        );
        return {
          success: false,
          status: OCRStatus.NOT_READABLE,
          failureReason,
        };
      }

      // 3. Perform OCR via Textract and Layout Analysis
      let ocrResult;
      let preprocessingApplied = false;
      try {
        const layoutOcrResult = await this.ocrPipelineService.processOcrWithLayoutFallback(fileBuffer, fileName, s3Key);
        ocrResult = layoutOcrResult;
        preprocessingApplied = layoutOcrResult.preprocessingApplied;
      } catch (ocrError: any) {
        const permanentFailureReason = getPermanentTextractFailureReason(ocrError);
        if (permanentFailureReason) {
          const failureReason = permanentFailureReason;
          this.logger.warn(
            `Textract reported permanent document failure for document ${documentId}, s3Key=${s3Key}, failureReason=${failureReason}: ${ocrError.message}`,
          );
          await this.handleUnreadableDocument(
            documentId,
            userId,
            transactionId,
            requirementName,
            fileName,
            failureReason,
            resolvedServiceId,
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
          resolvedServiceId,
          activeRequirementId,
        );
        return {
          success: false,
          status: OCRStatus.NOT_READABLE,
          failureReason,
        };
      }

      if (Number(ocrResult.confidence || 0) < OCR_LOW_CONFIDENCE_THRESHOLD) {
        const failureReason = OCRFailureReason.UNREADABLE_SCAN;
        await this.handleUnreadableDocument(
          documentId,
          userId,
          transactionId,
          requirementName,
          fileName,
          failureReason,
          resolvedServiceId,
          activeRequirementId,
        );
        return {
          success: false,
          status: OCRStatus.NOT_READABLE,
          failureReason,
        };
      }

      // 4. Document Classification (if not already classified)
      let classificationAuditInfo: {
        confidence?: number;
        confidenceTier?: 'HIGH' | 'MEDIUM' | 'LOW';
        resolutionMethod?: string;
        evidenceCategory?: string;
        requiresManualReview?: boolean;
      } | null = null;
      let classificationResolutionMethod: string | undefined;
      let classificationReviewReason: string | undefined;
      let classificationReviewRequirementName: string | undefined;

      if (activeRequirementId && !isClassificationEnabled) {
        // Bypass classification completely and pin it
        await this.documentRepo.update(documentId, {
          classificationReviewStatus: 'PINNED',
          classificationReviewReason: 'Classification disabled for this requirement.',
        });

        await this.classificationAuditService.logClassification({
          documentId,
          transactionId,
          serviceId: resolvedServiceId,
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

      if ((!activeRequirementId || isClassificationEnabled) && resolvedServiceId && isValidGuid(resolvedServiceId)) {
        const applicantName = [transaction?.user?.firstName, transaction?.user?.lastName]
          .filter((name): name is string => Boolean(name?.trim()))
          .join(' ');
        const classification = await this.classificationService.classifyDocument(
          ocrResult.text,
          resolvedServiceId,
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

          // Update BOTH requirementId AND category to 'REQUIREMENT', plus confidence telemetry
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
            serviceId: resolvedServiceId,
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

      if (!activeRequirementId) {
        const unclassifiedMessage =
          'We could not identify a matching requirement for this document. It was moved to Other Files for manual review.';
        await this.documentRepo.update(documentId, {
          category: 'OTHER_FILES',
          requirementId: null,
          ocrProcessed: true,
          ocrText: ocrResult.text.substring(0, 255),
          ocrConfidence: Number(ocrResult.confidence.toFixed(2)),
          ocrProcessFailedReason: null,
          classificationReviewStatus: classificationAuditInfo?.requiresManualReview
            ? 'MANUAL_REVIEW'
            : null,
          classificationReviewReason: classificationReviewReason || null,
          notes: `UNCLASSIFIED_DOCUMENT: ${unclassifiedMessage}`,
          ocrProcessedDate: new Date(),
        });

        if (classificationAuditInfo) {
          await this.classificationAuditService.logClassification({
            documentId,
            transactionId,
            serviceId: resolvedServiceId,
            requirementId: null,
            requirementName: classificationReviewRequirementName || null,
            confidence: classificationAuditInfo.confidence,
            confidenceTier: classificationAuditInfo.confidenceTier,
            resolutionMethod: classificationAuditInfo.resolutionMethod,
            evidenceCategory: classificationAuditInfo.evidenceCategory,
            preprocessingApplied,
            wasRerouted: true,
            rerouteReason: classificationReviewReason || 'No active requirement was resolved.',
            requiresManualReview: true,
          });
        }

        if (!job.data.parentDocumentId) {
          await this.documentRoutingNotificationService.publish({
            userId,
            transactionId,
            documentId,
            fileName,
            reason: 'UNCLASSIFIED',
            requirementId: null,
            requirementName: null,
            message: unclassifiedMessage,
            details: classificationResolutionMethod || 'UNRESOLVED',
            link: `/transactions/${transactionId}`,
          });
        }

        return {
          success: true,
          status: OCRStatus.SUCCESS,
          failureReason: 'UNCLASSIFIED_DOCUMENT',
        };
      }

      // 4b. Centralized duplicate and maxFiles guard.
      if (activeRequirementId && isValidGuid(activeRequirementId)) {
        const contentHash = this.requirementDocumentGuardService.hashContent(fileBuffer);
        const replacement = job.data.isReplacement ? 'OCR_RECLASSIFICATION' : 'DIRECT_UPLOAD';
        const guarded = await this.requirementDocumentGuardService.withAssignmentGuard(
          {
            transactionId,
            transactionServiceId,
            requirementId: activeRequirementId,
            documentId,
            fileName,
            fileSize: Number(job.data.fileSize || fileBuffer.length),
            contentHash,
            source: job.data.parentDocumentId ? 'COMPOSITE_UPLOAD' : replacement,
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
            serviceId: resolvedServiceId,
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

          if (guarded.decision.outcome === 'DUPLICATE' && !job.data.parentDocumentId) {
            await this.documentRoutingNotificationService.publish({
              userId,
              transactionId,
              documentId,
              fileName,
              reason: 'DUPLICATE',
              requirementId: activeRequirementId,
              requirementName: guarded.decision.requirementName || requirementName,
              existingDocumentId: guarded.decision.existingDocumentId || null,
              message: failureReason,
              details: failureReason,
              link: `/transactions/${transactionId}`,
            });
          }

          return {
            success: false,
            status: OCRStatus.PROCESSING_FAILED,
            failureReason,
          };
        }
      }

      // 5. Field Extraction
      let extractedFields: { field: string; value: string | null; confidence: number }[] = [];
      if (activeRequirementId && isValidGuid(activeRequirementId)) {
        extractedFields = await this.extractionService.extractFields(
          ocrResult.text,
          activeRequirementId,
          resolvedServiceId,
        );
        await this.extractionService.saveExtractedFields(documentId, extractedFields);
      }

      // 5b. Post-OCR Filename Reconciliation: Update document originalFileName if fileNameFormat contains extracted fields
      let finalFileName = fileName;
      if (activeRequirementId && extractedFields.length > 0) {
        const req = await this.requirementRepo.findOne({
          where: { id: activeRequirementId, deletedDate: IsNull() },
        });
        if (req?.fileNameFormat) {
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
            titleNumber ||
            aprn ||
            tin ||
            notarizationDate ||
            orNumber ||
            ownerName ||
            idName ||
            idNumber ||
            buyerName
          ) {
            let txnNumber = 'TXN';
            let applicantName = 'applicant';
            if (transactionId) {
              const tx = await this.transactionRepo.findOne({
                where: { id: transactionId, deletedDate: IsNull() },
                relations: ['user'],
              });
              if (tx?.transactionNumber) txnNumber = tx.transactionNumber;
              if (tx?.user) {
                applicantName = `${tx.user.firstName || ''}_${tx.user.lastName || ''}`
                  .trim()
                  .toLowerCase();
              }
            }

            finalFileName = generateFileNameFromFormat(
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

            this.logger.log(
              `Reconciled document ${documentId} fileName from '${fileName}' to '${finalFileName}' based on extracted fields.`,
            );
          }
        }
      }

      // 6. Update Document entity
      await this.documentRepo.update(documentId, {
        originalFileName: finalFileName,
        ocrProcessed: true,
        ocrText: ocrResult.text.substring(0, 255), // schema varchar(255)
        ocrConfidence: Number(ocrResult.confidence.toFixed(2)),
        contentHash: this.requirementDocumentGuardService.hashContent(fileBuffer),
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
            fileName: finalFileName,
            s3Key,
            serviceId: resolvedServiceId,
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
        details: formatOcrSuccessAuditMessage({
          transactionNumber,
          requirementName,
          fileName: finalFileName,
          fieldsExtracted: extractedFields.length,
        }),
        result: AuditTrailStatus.SUCCESS,
      });

      // 9. Emit per-document OCR_STATUS_UPDATE so the frontend progress widget updates this item
      try {
        await this.notificationQueue.add('ocr_status_update', {
          triggerUserId: userId,
          payload: {
            userId,
            type: 'OCR_STATUS_UPDATE',
            event: 'OCR_STATUS_UPDATE',
            documentId,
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
    } catch (error: any) {
      this.logger.error(
        `Error processing OCR for documentId=${documentId}: ${error.message}`,
        error.stack,
      );

      // Persist failure info on document
      const maxAttempts = Number(job.opts?.attempts || 1);
      const isFinalAttempt = (job.attemptsMade || 0) + 1 >= maxAttempts;
      if (isFinalAttempt) {
        await this.documentRepo.update(documentId, {
          ocrProcessed: true,
          ocrProcessFailedReason: `${OCR_PROCESSING_FAILURE_PREFIX} ${error.message}`,
          notes: 'OCR - Processing Failed',
          ocrProcessedDate: new Date(),
        });
      } else {
        await this.documentRepo.update(documentId, {
          ocrProcessed: false,
          ocrProcessFailedReason: null,
          notes: `OCR - Retrying (${(job.attemptsMade || 0) + 1}/${maxAttempts})`,
        });
      }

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

      if (isFinalAttempt) {
        const failureMetadata = getOcrProcessingFailureMetadata(error.message);

        // Record Audit Trail only once the retry budget is exhausted.
        await this.auditTrailService.create({
          userId,
          action: OCRAuditAction.PROCESSING_FAILED,
          entity: OCR_MODULE_NAME,
          details: formatOcrFailureAuditMessage({
            transactionNumber,
            requirementName,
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

      // Emit per-document OCR_STATUS_UPDATE for error so the frontend widget updates this item
      try {
        await this.notificationQueue.add('ocr_status_update', {
          triggerUserId: userId,
          payload: {
            userId,
            type: 'OCR_STATUS_UPDATE',
            event: 'OCR_STATUS_UPDATE',
            documentId,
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

      // Re-throw so BullMQ can handle retry/DLQ if configured, but document is preserved
      throw error;
    } finally {
      if (job.data.parentDocumentId) {
        try {
          await this.parentOcrCompletionService.completeParentIfReady({
            parentDocumentId: job.data.parentDocumentId,
            userId,
            transactionId,
          });
        } catch (error: unknown) {
          this.logger.error(
            `Failed to finalize composite parent status: parentId=${job.data.parentDocumentId}, error=${(error as Error).message}`,
          );
        }
      }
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
