// @ts-ignore
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Job, Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { IsNull, Repository } from 'typeorm';
import { formatOcrUnreadableAuditMessage } from '../../../shared/common/audit-message.util.js';
import {
  OCR_BATCH_QUEUE,
  OCR_MODULE_NAME,
  OCR_PROCESSING_QUEUE,
  OCRAuditAction,
  OCRFailureReason,
  OCRHistoryStatus,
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
import { PdfSplitterService } from '../../../shared/utils/pdf-splitter.service.js';
import { ClassificationAuditService } from '../../classification/services/classification-audit.service.js';
import { ClassificationService } from '../../classification/services/classification.service.js';
import { BatchUploadJobData, OcrJobData } from '../ocr-queue.constants.js';

import { DocumentConversionService } from '../../../shared/utils/document-conversion.service.js';
import { RequirementDocumentGuardService } from '../../validation/services/requirement-document-guard.service.js';
import { ValidationService } from '../../validation/services/validation.service.js';

@Processor(OCR_BATCH_QUEUE)
export class BatchUploadProcessor extends WorkerHost {
  private readonly logger = new Logger(BatchUploadProcessor.name);

  constructor(
    private readonly s3Service: S3Service,
    private readonly textractService: TextractService,
    private readonly classificationService: ClassificationService,
    private readonly pdfSplitterService: PdfSplitterService,
    private readonly documentConversionService: DocumentConversionService,
    private readonly validationService: ValidationService,
    private readonly requirementDocumentGuardService: RequirementDocumentGuardService,
    private readonly classificationAuditService: ClassificationAuditService,
    private readonly auditTrailService: AuditTrailService,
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
        const reason = `File conversion failed for '${fileName}': ${conversionError.message}`;
        this.logger.warn(reason);

        // Gracefully mark the document as failed — do NOT throw/crash the worker
        if (job.data.documentId) {
          await this.documentRepo.update(job.data.documentId, {
            ocrProcessed: true,
            ocrProcessFailedReason: reason,
            notes: 'OCR - Failed: File could not be converted to PDF',
          });
        }

        return {
          success: false,
          reason,
        };
      }

      // 3. Perform OCR on the (now guaranteed) PDF
      let ocrResult;
      try {
        ocrResult = await this.textractService.extractTextFromS3(s3Key);
      } catch (error: any) {
        const permanentFailureReason = getPermanentTextractFailureReason(error);
        if (permanentFailureReason) {
          await this.handleUnreadableBatchDocument(job, permanentFailureReason);
          return { success: false, reason: permanentFailureReason };
        }
        throw error;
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
        requiresManualReview?: boolean;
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
          requirementId: g.requirementId,
          confidence: g.confidence,
          confidenceTier: g.confidenceTier,
          resolutionMethod: g.resolutionMethod,
          requiresManualReview: g.requiresManualReview,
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
        let wasRerouted = false;
        let rerouteReason: string | null = null;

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
            ocrProcessed: false,
            ocrText: '',
            ocrConfidence: 0,
            classificationConfidence: groupInfo.confidence,
            classificationTier: groupInfo.confidenceTier,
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
          }
        } else {
          savedDoc = await this.documentRepo.save(createDocument(this.documentRepo));
        }
        createdDocuments.push(savedDoc);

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
          wasRerouted,
          rerouteReason,
          requiresManualReview: groupInfo.requiresManualReview || wasRerouted,
        });

        // 7. Enqueue each split document into OCR processing queue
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

      this.logger.log(
        `Batch upload processing complete: created ${createdDocuments.length} child documents from composite PDF`,
      );

      return {
        success: true,
        splitCount: createdDocuments.length,
        documentIds: createdDocuments.map((d) => d.id),
      };
    } catch (error: any) {
      this.logger.error(`Error processing batch upload: ${error.message}`, error.stack);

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
      const permanentFailureReason = getPermanentTextractFailureReason(error);
      if (permanentFailureReason) {
        await this.handleUnreadableBatchDocument(job, permanentFailureReason);
      }
      const isNonRecoverable =
        nonRecoverablePatterns.some((pattern) => error.message?.includes(pattern)) ||
        Boolean(permanentFailureReason);

      // Gracefully persist failure info on the parent document so UI never hangs in "Processing"
      if (job.data.documentId) {
        try {
          await this.documentRepo.update(job.data.documentId, {
            ocrProcessed: true,
            ocrProcessFailedReason: error.message || 'Batch splitting failed',
            notes: isNonRecoverable ? `OCR - Failed: ${error.message}` : 'OCR - Failed',
          });
        } catch (dbErr: any) {
          this.logger.error(`Failed to update parent document failure state: ${dbErr.message}`);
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
      notes: `OCR - Not Readable: ${failureReason}`,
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
          message:
            failureReason === OCRFailureReason.PASSWORD_PROTECTED
              ? 'This PDF is password-protected. Please upload an unlocked PDF.'
              : `OCR could not read this document: ${failureReason}`,
          details: failureReason,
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
