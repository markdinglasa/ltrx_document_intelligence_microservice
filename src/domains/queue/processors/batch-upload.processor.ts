// @ts-ignore
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Job, Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { IsNull, Repository } from 'typeorm';
import { formatOcrUnreadableAuditMessage } from '../../../shared/common/audit-message.util.js';
import {
  getOcrFailureMetadata,
  getOcrProcessingFailureMetadata,
} from '../../../shared/common/ocr-failure.util.js';
import {
  OCR_BATCH_QUEUE,
  OCR_LOW_CONFIDENCE_THRESHOLD,
  OCR_MODULE_NAME,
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
import { OcrPipelineService } from '../../ocr/services/ocr-pipeline.service.js';
import DocumentEntity from '../../../shared/infrastructure/database/entities/document.entity.js';
import OCRRequestHistoryEntity from '../../../shared/infrastructure/database/entities/ocr-request-history.entity.js';
import RequirementEntity from '../../../shared/infrastructure/database/entities/requirement.entity.js';
import TransactionServiceEntity from '../../../shared/infrastructure/database/entities/transaction-service.entity.js';
import TransactionEntity from '../../../shared/infrastructure/database/entities/transaction.entity.js';
import { generateFileNameFromFormat } from '../../../shared/utils/file-name-generator.js';
import { PdfSplitterService } from '../../../shared/utils/pdf-splitter.service.js';
import { ClassificationAuditService } from '../../classification/services/classification-audit.service.js';
import { ClassificationService } from '../../classification/services/classification.service.js';
import { BatchUploadJobData, OcrJobData } from '../ocr-queue.constants.js';

import { DocumentConversionService } from '../../../shared/utils/document-conversion.service.js';
import { RequirementDocumentGuardService } from '../../validation/services/requirement-document-guard.service.js';
import { ValidationService } from '../../validation/services/validation.service.js';
import { DocumentRoutingNotificationService } from '../services/document-routing-notification.service.js';
import { ParentOcrCompletionService } from '../services/parent-ocr-completion.service.js';

@Processor(OCR_BATCH_QUEUE)
export class BatchUploadProcessor extends WorkerHost {
  private readonly logger = new Logger(BatchUploadProcessor.name);

  constructor(
    private readonly s3Service: S3Service,
    private readonly textractService: TextractService,
    private readonly ocrPipelineService: OcrPipelineService,
    private readonly classificationService: ClassificationService,
    private readonly pdfSplitterService: PdfSplitterService,
    private readonly documentConversionService: DocumentConversionService,
    private readonly validationService: ValidationService,
    private readonly requirementDocumentGuardService: RequirementDocumentGuardService,
    private readonly classificationAuditService: ClassificationAuditService,
    private readonly auditTrailService: AuditTrailService,
    private readonly documentRoutingNotificationService: DocumentRoutingNotificationService,
    private readonly parentOcrCompletionService: ParentOcrCompletionService,
    @InjectQueue(OCR_PROCESSING_QUEUE)
    private readonly ocrProcessingQueue: Queue<OcrJobData>,
    @InjectQueue('notify_single_queue')
    private readonly notificationQueue: Queue,
    @InjectRepository(DocumentEntity)
    private readonly documentRepo: Repository<DocumentEntity>,
    @InjectRepository(OCRRequestHistoryEntity)
    private readonly ocrHistoryRepo: Repository<OCRRequestHistoryEntity>,
    @InjectRepository(RequirementEntity)
    private readonly requirementRepo: Repository<RequirementEntity>,
    @InjectRepository(TransactionEntity)
    private readonly transactionRepo: Repository<TransactionEntity>,
    @InjectRepository(TransactionServiceEntity)
    private readonly transactionServiceRepo: Repository<TransactionServiceEntity>,
  ) {
    super();
  }

  // SONARQUBE ISSUE: Refactor this function to reduce its Cognitive Complexity from 46 to the 15 allowed. [+27 locations]sonarqube(typescript:S3776)
  async process(job: Job<BatchUploadJobData>): Promise<any> {
    const {
      transactionId,
      transactionServiceId,
      serviceId: initialServiceId,
      userId,
      s3Key,
      fileName,
    } = job.data;
    this.logger.log(
      `Processing composite batch upload for transactionId=${transactionId}, transactionServiceId=${transactionServiceId}, file=${fileName}`,
    );

    let resolvedServiceId = initialServiceId || null;
    if (!resolvedServiceId && transactionServiceId) {
      const txService = await this.transactionServiceRepo.findOne({
        where: { id: transactionServiceId, deletedDate: IsNull() },
      });
      if (txService?.serviceId) {
        resolvedServiceId = txService.serviceId;
      }
    }
    if (!resolvedServiceId && transactionId) {
      const txService = await this.transactionServiceRepo.findOne({
        where: { transactionId, deletedDate: IsNull() },
      });
      if (txService?.serviceId) {
        resolvedServiceId = txService.serviceId;
      }
    }

    try {
      // 1. Download file from S3
      const rawFileBuffer = await this.s3Service.downloadFile(s3Key);

      const fileExtension = fileName.split('.').pop()?.toLowerCase() || '';
      const officeExtensions = new Set([
        'doc',
        'docx',
        'xls',
        'xlsx',
        'ppt',
        'pptx',
        'txt',
        'csv',
        'rtf',
      ]);
      if (!officeExtensions.has(fileExtension)) {
        const unreadableCheck = this.validationService.detectUnreadableConditions(
          rawFileBuffer,
          fileName,
          job.data.fileType,
        );
        if (!unreadableCheck.isReadable) {
          const failureReason =
            unreadableCheck.failureReason || OCRFailureReason.UNSUPPORTED_CONTENT;
          await this.handleUnreadableBatchDocument(job, failureReason);
          return { success: false, reason: failureReason };
        }
      }

      // 2. Convert to PDF if necessary (handles images and office documents)
      let fileBuffer: Buffer;
      try {
        fileBuffer = await this.documentConversionService.convertToPdf(rawFileBuffer, fileName);
        if (fileBuffer !== rawFileBuffer) {
          this.logger.log(`File '${fileName}' was converted to PDF before processing`);
        }
      } catch (conversionError: any) {
        const failureReason =
          getPermanentTextractFailureReason(conversionError) || OCRFailureReason.CORRUPTED_FILE;
        this.logger.warn(
          `Permanent document conversion failure for '${fileName}': ${failureReason}`,
        );
        await this.handleUnreadableBatchDocument(job, failureReason);

        return { success: false, reason: failureReason };
      }

      // 3. Perform OCR using pipeline
      // If the upload was originally an image, pass the raw image buffer to avoid rasterizing the newly created PDF
      const isRawImage = /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(fileName);
      const ocrBuffer = isRawImage ? rawFileBuffer : fileBuffer;
      let ocrResult;
      try {
        ocrResult = await this.ocrPipelineService.processOcrWithLayoutFallback(ocrBuffer, fileName, s3Key);
      } catch (error: any) {
        const permanentFailureReason = getPermanentTextractFailureReason(error);
        if (permanentFailureReason) {
          await this.handleUnreadableBatchDocument(job, permanentFailureReason);
          return { success: false, reason: permanentFailureReason };
        }
        throw error;
      }

      if (!ocrResult?.text || ocrResult.text.trim().length === 0) {
        await this.handleUnreadableBatchDocument(job, OCRFailureReason.TEXT_EXTRACTION_FAILED);
        return { success: false, reason: OCRFailureReason.TEXT_EXTRACTION_FAILED };
      }

      if (Number(ocrResult.confidence || 0) < OCR_LOW_CONFIDENCE_THRESHOLD) {
        await this.handleUnreadableBatchDocument(job, OCRFailureReason.UNREADABLE_SCAN);
        return { success: false, reason: OCRFailureReason.UNREADABLE_SCAN };
      }

      // Group text blocks by page
      const pagesMap = new Map<number, string>();
      for (const block of ocrResult.blocks) {
        const current = pagesMap.get(block.pageNumber) || '';
        pagesMap.set(block.pageNumber, current + (current ? '\n' : '') + block.text);
      }

      const pageTexts = Array.from(pagesMap.entries()).map(([pageNumber, text]) => ({
        pageNumber,
        text,
      }));

      // 3. Fetch transaction for classification context & filename formatting
      const transaction = await this.transactionRepo.findOne({
        where: { id: transactionId, deletedDate: IsNull() },
        relations: ['user'],
      });

      const buyerFullName = transaction?.user
        ? `${transaction.user.firstName || ''} ${transaction.user.lastName || ''}`.trim()
        : '';
      const applicantName = transaction?.user
        ? `${transaction.user.firstName || ''}_${transaction.user.lastName || ''}`
            .trim()
            .toLowerCase()
        : 'applicant';

      // 4. Classify pages into requirement groups with transaction context
      const groups = await this.classificationService.classifyMultiPageDocument(
        pageTexts,
        resolvedServiceId || '',
        {
          buyerName: buyerFullName || undefined,
          applicantName: buyerFullName || undefined,
          transactionNumber: transaction?.transactionNumber || undefined,
          ocrConfidence: Number(ocrResult.confidence || 0),
          fileName,
        },
      );

      // 5. Inspect total page count of source PDF to validate page boundaries
      const totalPages = await this.pdfSplitterService.getPageCount(fileBuffer);
      this.logger.log(
        `Document '${fileName}' has ${totalPages} total page(s). Validating AI classification boundaries...`,
      );

      // Track all assigned 0-based page indices
      const assignedPages = new Set<number>();
      interface SanitizedSplitGroup {
        label: string;
        pages: number[];
        requirementId: string | null;
        confidence: number;
        confidenceTier?: 'HIGH' | 'MEDIUM' | 'LOW';
        resolutionMethod?: string;
        evidenceCategory?: 'GOVERNMENT_ID' | 'REQUIREMENT_TEXT' | 'NONE';
        requiresManualReview?: boolean;
        reviewReason?: string;
      }
      const sanitizedGroups: SanitizedSplitGroup[] = [];

      for (const g of groups) {
        const rawPages = Array.isArray(g.pages) ? g.pages : [];
        // Convert 1-based page numbers from AI into 0-based, filter valid bounds [0..totalPages - 1]
        const validGroupPages = Array.from(
          new Set(
            rawPages
              .map((p) => (typeof p === 'number' ? p - 1 : Number.NaN))
              .filter((p) => Number.isInteger(p) && p >= 0 && p < totalPages),
          ),
        ).sort((a, b) => a - b);

        if (validGroupPages.length === 0) {
          this.logger.warn(
            `Classification group '${g.requirementName}' has no valid pages within [0..${totalPages - 1}] (AI provided: [${rawPages.join(', ')}]). Skipping empty group.`,
          );
          continue;
        }

        if (validGroupPages.length < rawPages.length) {
          const invalidPages = rawPages.filter(
            (p) =>
              typeof p !== 'number' || !Number.isInteger(p) || p - 1 < 0 || p - 1 >= totalPages,
          );
          this.logger.warn(
            `Group '${g.requirementName}': Ignored invalid/hallucinated page indices [${invalidPages.join(', ')}]. Kept 0-based pages: [${validGroupPages.join(', ')}].`,
          );
        }

        for (const p of validGroupPages) {
          assignedPages.add(p);
        }

        sanitizedGroups.push({
          label: g.requirementName,
          pages: validGroupPages,
          requirementId: g.requiresManualReview ? null : g.requirementId,
          confidence: g.requiresManualReview ? Math.min(g.confidence, 0.59) : g.confidence,
          confidenceTier: g.requiresManualReview ? 'LOW' : g.confidenceTier,
          resolutionMethod: g.resolutionMethod,
          evidenceCategory: g.evidenceCategory,
          requiresManualReview: g.requiresManualReview,
          reviewReason: g.reviewReason,
        });
      }

      // Check for orphan/unassigned pages in the document and route them to Other Files
      const orphanPages: number[] = [];
      for (let p = 0; p < totalPages; p++) {
        if (!assignedPages.has(p)) {
          orphanPages.push(p);
        }
      }

      if (orphanPages.length > 0) {
        this.logger.warn(
          `Document '${fileName}' has ${orphanPages.length} unassigned/orphan page(s): [${orphanPages.map((p) => p + 1).join(', ')}]. Collecting into Other Files.`,
        );
        sanitizedGroups.push({
          label: 'Other Unclassified Pages',
          pages: orphanPages,
          requirementId: null,
          confidence: 1.0,
          confidenceTier: 'HIGH' as const,
          resolutionMethod: 'FALLBACK_ORPHAN_PAGES',
          requiresManualReview: true,
        });
      }

      // Fallback: If all groups were invalid and document has pages, route entire document to Other Files
      if (sanitizedGroups.length === 0 && totalPages > 0) {
        this.logger.warn(
          `All classification groups for '${fileName}' were empty or invalid. Routing all ${totalPages} page(s) to Other Files.`,
        );
        sanitizedGroups.push({
          label: 'Other Unclassified Pages',
          pages: Array.from({ length: totalPages }, (_, i) => i),
          requirementId: null,
          confidence: 0,
          confidenceTier: 'LOW' as const,
          resolutionMethod: 'FALLBACK_ALL_PAGES',
          requiresManualReview: true,
        });
      }

      const splitGroups = sanitizedGroups;

      // 6. Split PDF into segments
      const splitPdfs = await this.pdfSplitterService.splitByPages(fileBuffer, splitGroups);

      // 6. Upload segments and create child Document entities
      const createdDocuments: DocumentEntity[] = [];

      let expectedRequirementName: string | null = null;
      if ((job.data as unknown as { requirementId?: string })?.requirementId) {
        const expectedReq = await this.requirementRepo.findOne({
          where: {
            id: (job.data as unknown as { requirementId?: string })?.requirementId,
            deletedDate: IsNull(),
          },
        });
        if (expectedReq) {
          expectedRequirementName = expectedReq.name;
        }
      }

      for (let i = 0; i < splitPdfs.length; i++) {
        const split = splitPdfs[i];
        const groupInfo = splitGroups[i];

        // Fetch requirement to apply fileNameFormat if configured
        let requirement: RequirementEntity | null = null;
        if (groupInfo.requirementId) {
          requirement = await this.requirementRepo.findOne({
            where: { id: groupInfo.requirementId, deletedDate: IsNull() },
          });
        }

        const formattedFileName = generateFileNameFromFormat(
          requirement?.fileNameFormat,
          {
            applicantName,
            transactionNumber: transaction?.transactionNumber || 'TXN',
            requirementName: requirement?.name || split.label,
            requirementCode: requirement?.requirementCode || 'REQ',
            documentName: requirement?.name || split.label,
            documentIdentifier: split.label,
            date: new Date().toISOString().split('T')[0],
          },
          `${split.label}.pdf`,
        );

        const splitKey = `transactions/${transactionId}/${formattedFileName}`;

        await this.s3Service.uploadFile(splitKey, split.buffer, 'application/pdf');

        let finalCategory = groupInfo.requirementId ? 'REQUIREMENT' : 'OTHER_FILES';
        let finalRequirementId: string | null = groupInfo.requirementId || null;
        let notes: string | null = null;
        let wasRerouted = Boolean(groupInfo.requiresManualReview);
        let rerouteReason: string | null = groupInfo.reviewReason || null;
        if (groupInfo.requiresManualReview) {
          notes = rerouteReason || 'Classification requires manual review.';
        }

        // Validation for Direct Uploads
        if ((job.data as unknown as { requirementId?: string })?.requirementId) {
          if (
            groupInfo.requirementId ===
            (job.data as unknown as { requirementId?: string })?.requirementId
          ) {
            notes = 'Direct Upload: Validation passed.';
          } else if (groupInfo.requirementId) {
            notes = `Validation Failed: Mismatched requirement. Expected '${expectedRequirementName || (job.data as unknown as { requirementId?: string })?.requirementId}', but AI classified as '${requirement?.name || groupInfo.requirementId}'. Auto-corrected to detected requirement.`;

            // Emit WS Warning
            await this.notificationQueue.add('mismatch_notification', {
              triggerUserId: userId,
              payload: {
                userId,
                type: 'DOCUMENT_MISMATCH_WARNING',
                details: `You uploaded a ${requirement?.name || 'document'} to the ${expectedRequirementName || 'checklist'} requirement. We have automatically routed it to the correct checklist.`,
                link: `/transactions/${transactionId}`,
              },
            });
          } else {
            finalCategory = 'OTHER_FILES';
            finalRequirementId = null;
            wasRerouted = true;
            rerouteReason = `Validation Failed: Could not verify document as the expected requirement (${expectedRequirementName || (job.data as unknown as { requirementId?: string })?.requirementId}). Moved to Other Files.`;
            notes = rerouteReason;

            // Emit WS Warning
            await this.notificationQueue.add('mismatch_notification', {
              triggerUserId: userId,
              payload: {
                userId,
                type: 'DOCUMENT_MISMATCH_WARNING',
                details: `The document uploaded to ${expectedRequirementName || 'checklist'} could not be verified. It has been moved to Other Files.`,
                link: `/transactions/${transactionId}`,
              },
            });
          }
        }

        const contentHash = this.requirementDocumentGuardService.hashContent(split.buffer);
        let savedDoc: DocumentEntity;
        const createDocument = (repository: Repository<DocumentEntity>) =>
          repository.create({
            fileURL: splitKey,
            category: finalCategory,
            userId,
            fileSize: split.buffer.length,
            originalFileName: formattedFileName,
            contentHash,
            transactionId,
            transactionServiceId: transactionServiceId || null,
            requirementId: finalRequirementId,
            parentDocumentId: job.data.documentId || null,
            type: 'application/pdf',
            isOCR: true,
            ocrProcessed: finalRequirementId === null,
            ocrText: '',
            ocrConfidence: 0,
            classificationConfidence: groupInfo.confidence,
            classificationTier: groupInfo.confidenceTier,
            classificationReviewStatus: groupInfo.requiresManualReview
              ? 'MANUAL_REVIEW'
              : finalRequirementId
                ? 'AUTO_ACCEPTED'
                : null,
            classificationReviewReason: rerouteReason,
            ocrProcessFailedReason: null,
            notes,
            ocrProcessedDate: new Date(),
          });

        if (finalRequirementId) {
          const guarded = await this.requirementDocumentGuardService.withAssignmentGuard(
            {
              transactionId,
              transactionServiceId,
              requirementId: finalRequirementId,
              fileName: formattedFileName,
              fileSize: split.buffer.length,
              contentHash,
              source: 'COMPOSITE_UPLOAD',
            },
            async (decision, manager) => {
              if (!decision.allowed) {
                finalCategory = 'OTHER_FILES';
                finalRequirementId = null;
                wasRerouted = true;
                rerouteReason = decision.message || 'Requirement assignment rejected.';
                notes = rerouteReason;
              }
              return manager
                .getRepository(DocumentEntity)
                .save(createDocument(manager.getRepository(DocumentEntity)));
            },
          );
          savedDoc = guarded.result;

          if (!guarded.decision.allowed) {
            await this.notificationQueue.add('mismatch_notification', {
              triggerUserId: userId,
              payload: {
                userId,
                type: 'DOCUMENT_MISMATCH_WARNING',
                details: guarded.decision.message,
                link: `/transactions/${transactionId}`,
              },
            });

            if (guarded.decision.outcome === 'DUPLICATE') {
              await this.documentRoutingNotificationService.publish({
                userId,
                transactionId,
                documentId: savedDoc.id,
                fileName: savedDoc.originalFileName || formattedFileName,
                reason: 'DUPLICATE',
                requirementId: groupInfo.requirementId,
                requirementName: guarded.decision.requirementName || requirement?.name || null,
                existingDocumentId: guarded.decision.existingDocumentId || null,
                message: guarded.decision.message || 'Duplicate document moved to Other Files.',
                details: guarded.decision.message,
                link: `/transactions/${transactionId}`,
              });
            }
          }
        } else {
          savedDoc = await this.documentRepo.save(createDocument(this.documentRepo));
        }
        createdDocuments.push(savedDoc);

        if (!groupInfo.requirementId && !job.data.documentId) {
          const invalidClassification =
            groupInfo.resolutionMethod === 'INVALID_CLASSIFICATION'
              ? 'INVALID_CLASSIFICATION'
              : 'UNCLASSIFIED';
          const resolutionMethod =
            groupInfo.resolutionMethod === 'FALLBACK_ALL_PAGES'
              ? 'FALLBACK_ALL_PAGES'
              : invalidClassification;
          const unclassifiedMessage =
            'We could not identify a matching requirement for this document. It was moved to Other Files for manual review.';
          const reason =
            groupInfo.resolutionMethod === 'FALLBACK_ORPHAN_PAGES'
              ? 'ORPHAN_PAGE'
              : resolutionMethod;
          await this.documentRoutingNotificationService.publish({
            userId,
            transactionId,
            documentId: savedDoc.id,
            fileName: savedDoc.originalFileName || formattedFileName,
            reason,
            requirementId: null,
            requirementName: split.label,
            message: unclassifiedMessage,
            details: groupInfo.resolutionMethod || null,
            link: `/transactions/${transactionId}`,
          });
        }

        // Record classification audit telemetry for this segment
        await this.classificationAuditService.logClassification({
          documentId: savedDoc.id,
          transactionId,
          serviceId: resolvedServiceId || undefined,
          requirementId: groupInfo.requirementId || undefined,
          requirementName: requirement?.name || split.label,
          confidence: groupInfo.confidence,
          confidenceTier: groupInfo.confidenceTier,
          resolutionMethod: groupInfo.resolutionMethod,
          evidenceCategory: groupInfo.evidenceCategory,
          preprocessingApplied: false,
          wasRerouted,
          rerouteReason,
          requiresManualReview: groupInfo.requiresManualReview || wasRerouted,
        });

        // 7. Only requirement-assigned documents need a second OCR pass.
        // Unclassified and rerouted documents are already finalized as Other Files.
        if (finalRequirementId) {
          await this.ocrProcessingQueue.add(`ocr-job-${savedDoc.id}`, {
            documentId: savedDoc.id,
            transactionId,
            transactionServiceId: transactionServiceId || null,
            serviceId: resolvedServiceId || null,
            userId,
            s3Key: splitKey,
            fileName: savedDoc.originalFileName || formattedFileName,
            fileSize: savedDoc.fileSize,
            fileType: 'application/pdf',
            requirementId: finalRequirementId,
            requirementName: split.label,
            parentDocumentId: job.data.documentId || null,
          });
        }
      }

      this.logger.log(
        `Batch upload processing complete: created ${createdDocuments.length} child documents from composite PDF`,
      );

      try {
        await this.parentOcrCompletionService.completeParentIfReady({
          parentDocumentId: job.data.documentId,
          userId,
          transactionId,
        });
      } catch (error: unknown) {
        this.logger.error(
          `Failed to finalize composite parent status: parentId=${job.data.documentId || 'unknown'}, error=${(error as Error).message}`,
        );
      }

      return {
        success: true,
        splitCount: createdDocuments.length,
        documentIds: createdDocuments.map((d) => d.id),
      };
    } catch (error: any) {
      // Determine if this is a non-recoverable error (retrying won't help)
      const nonRecoverablePatterns = [
        'No PDF header found',
        'Invalid PDF',
        'Failed to parse PDF',
        'Unsupported file format',
        'conversion failed',
        "reading 'node'",
        'Cannot read properties of undefined',
        'has no pages',
        'Failed to extract pages',
      ];
      const permanentFailureReason =
        getPermanentTextractFailureReason(error) ||
        (error.message?.toLowerCase().includes('unsupported file format')
          ? OCRFailureReason.UNSUPPORTED_CONTENT
          : nonRecoverablePatterns.some((pattern) => error.message?.includes(pattern))
            ? OCRFailureReason.CORRUPTED_FILE
            : undefined);
      if (permanentFailureReason) {
        this.logger.warn(
          `Permanent document failure for batch job ${job.id}: ${permanentFailureReason}`,
        );
      } else {
        this.logger.error(`Error processing batch upload: ${error.message}`, error.stack);
      }
      if (permanentFailureReason) {
        await this.handleUnreadableBatchDocument(job, permanentFailureReason);
      }
      const isNonRecoverable =
        nonRecoverablePatterns.some((pattern) => error.message?.includes(pattern)) ||
        Boolean(permanentFailureReason);

      const maxAttempts = Number(job.opts?.attempts || 1);
      const isFinalAttempt = (job.attemptsMade || 0) + 1 >= maxAttempts;

      // Permanent file failures are finalized by handleUnreadableBatchDocument.
      if (job.data.documentId && !permanentFailureReason) {
        try {
          await this.documentRepo.update(job.data.documentId, {
            ocrProcessed: isFinalAttempt,
            ocrProcessFailedReason: isFinalAttempt
              ? `${OCR_PROCESSING_FAILURE_PREFIX} ${error.message || 'Batch splitting failed'}`
              : null,
            notes: isFinalAttempt
              ? 'OCR - Processing Failed'
              : `OCR - Retrying (${(job.attemptsMade || 0) + 1}/${maxAttempts})`,
            ...(isFinalAttempt ? { ocrProcessedDate: new Date() } : {}),
          });
        } catch (dbErr: any) {
          this.logger.error(`Failed to update parent document failure state: ${dbErr.message}`);
        }
      }

      if (!permanentFailureReason && isFinalAttempt) {
        const failureMetadata = getOcrProcessingFailureMetadata(error.message);
        await this.auditTrailService.create({
          userId: job.data.userId,
          action: OCRAuditAction.PROCESSING_FAILED,
          entity: OCR_MODULE_NAME,
          details: `The composite document "${job.data.fileName}" could not be processed. ${failureMetadata.message}`,
          result: AuditTrailStatus.ERROR,
        });

        try {
          await this.notificationQueue.add('ocr_status_update', {
            triggerUserId: job.data.userId,
            payload: {
              userId: job.data.userId,
              type: 'OCR_STATUS_UPDATE',
              event: 'OCR_STATUS_UPDATE',
              documentId: job.data.documentId,
              fileName: job.data.fileName,
              status: OCRStatus.PROCESSING_FAILED,
              reasonCode: failureMetadata.reasonCode,
              message: failureMetadata.message,
              details: failureMetadata.message,
              canReplace: failureMetadata.canReplace,
              canRetry: failureMetadata.canRetry,
              link: `/transactions/${job.data.transactionId}`,
            },
          });
        } catch (notificationError: any) {
          this.logger.warn(
            `Failed to notify batch processing failure for ${job.data.documentId}: ${notificationError.message}`,
          );
        }
      }

      // Non-recoverable errors: complete the job gracefully (no BullMQ retry)
      if (isNonRecoverable) {
        this.logger.warn(
          `Non-recoverable error for job ${job.id} — marking as failed without retry: ${error.message}`,
        );
        return {
          success: false,
          reason: error.message,
        };
      }

      // Transient errors: re-throw so BullMQ retries the job
      throw error;
    }
  }

  private async handleUnreadableBatchDocument(
    job: Job<BatchUploadJobData>,
    failureReason: string,
  ): Promise<void> {
    const { documentId, userId, transactionId, fileName, s3Key } = job.data;
    if (!documentId) return;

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

    await this.ocrHistoryRepo.save(
      this.ocrHistoryRepo.create({
        id: randomUUID().toUpperCase(),
        documentId,
        userId,
        status: OCRHistoryStatus.NOT_READABLE,
        response: null,
        payload: JSON.stringify({ fileName, s3Key, failureReason }),
        errorMessage: failureReason,
        timestamp: new Date(),
      }),
    );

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
        requirementName: 'uploaded document',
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
        `Failed to notify unreadable batch document ${documentId}: ${notificationError.message}`,
      );
    }
  }
}
