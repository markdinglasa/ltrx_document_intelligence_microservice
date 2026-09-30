// @ts-ignore
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Job, Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { IsNull, Repository } from 'typeorm';
import {
  OCR_BATCH_QUEUE,
  OCR_LOW_CONFIDENCE_THRESHOLD,
  OCR_PROCESSING_FAILURE_PREFIX,
  OCR_PROCESSING_QUEUE,
  OCRFailureReason,
  OCRHistoryStatus,
} from '../../../shared/common/ocr-enums.js';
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
import { IPdfMergeService } from '../../../shared/utils/pdf-merge.service.abstract.js';
import { IPdfSplitterService } from '../../../shared/utils/pdf-splitter.service.abstract.js';
import { ClassificationAuditService } from '../../classification/services/classification-audit.service.js';
import { ClassificationService } from '../../classification/services/classification.service.js';
import { OcrPipelineService } from '../../ocr/services/ocr-pipeline.service.js';
import { BatchUploadJobData, OcrJobData } from '../ocr-queue.constants.js';

import { DocumentConversionService } from '../../../shared/utils/document-conversion.service.js';
import { RequirementDocumentGuardService } from '../../validation/services/requirement-document-guard.service.js';
import { ValidationService } from '../../validation/services/validation.service.js';
import { DocumentRoutingNotificationService } from '../services/document-routing-notification.service.js';
import { ParentOcrCompletionService } from '../services/parent-ocr-completion.service.js';

interface LocalPageMapping {
  globalPage: number;
  sourceIndex: number;
  localPage: number;
}

@Processor(OCR_BATCH_QUEUE)
export class BatchUploadProcessor extends WorkerHost {
  private readonly logger = new Logger(BatchUploadProcessor.name);

  constructor(
    private readonly s3Service: S3Service,
    private readonly textractService: TextractService,
    private readonly ocrPipelineService: OcrPipelineService,
    private readonly classificationService: ClassificationService,
    private readonly pdfSplitterService: IPdfSplitterService,
    private readonly pdfMergeService: IPdfMergeService,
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

  async process(job: Job<BatchUploadJobData>): Promise<any> {
    const { transactionId, transactionServiceId, serviceId: initialServiceId, files } = job.data;

    // Default to backwards compatibility
    const jobFiles = files || [
      {
        s3Key: job.data.s3Key || '',
        fileName: job.data.fileName || '',
        fileSize: job.data.fileSize || 0,
        fileType: job.data.fileType || 'application/pdf',
      },
    ];

    this.logger.log(
      `Processing batch upload for transactionId=${transactionId}, ${jobFiles.length} file(s)`,
    );

    let resolvedServiceId = initialServiceId || null;
    if (!resolvedServiceId && transactionServiceId) {
      const txService = await this.transactionServiceRepo.findOne({
        where: { id: transactionServiceId, deletedDate: IsNull() },
      });
      if (txService?.serviceId) resolvedServiceId = txService.serviceId;
    }
    if (!resolvedServiceId && transactionId) {
      const txService = await this.transactionServiceRepo.findOne({
        where: { transactionId, deletedDate: IsNull() },
      });
      if (txService?.serviceId) resolvedServiceId = txService.serviceId;
    }

    try {
      // 1. Download, Convert & Extract Text across all files
      const { sourceBuffers, globalPageTexts, pageMapping } = await this.downloadAndExtractText(
        job,
        jobFiles,
      );

      // 2. Classify global pages
      const transaction = await this.transactionRepo.findOne({
        where: { id: transactionId, deletedDate: IsNull() },
        relations: ['user'],
      });
      const splitGroups = await this.groupAndValidatePages(
        globalPageTexts,
        sourceBuffers,
        resolvedServiceId,
        transaction,
        jobFiles,
        job.data.documentId,
        job.data.requirementId,
        job.data.transactionServiceId,
      );

      // 3. Stitch and save groups
      const createdDocuments = await this.stitchAndSaveGroups(
        splitGroups,
        sourceBuffers,
        pageMapping,
        job,
        resolvedServiceId,
        transaction,
      );

      try {
        await this.parentOcrCompletionService.completeParentIfReady({
          parentDocumentId: job.data.documentId,
          userId: job.data.userId,
          transactionId,
        });
      } catch (error: any) {
        this.logger.error(
          `Failed to finalize composite parent status: parentId=${job.data.documentId || 'unknown'}, error=${error.message}`,
        );
      }

      return {
        success: true,
        splitCount: createdDocuments.length,
        documentIds: createdDocuments.map((d) => d.id),
      };
    } catch (error: any) {
      this.logger.error(
        `Error processing batch upload for transactionId=${transactionId}: ${error.message}`,
        error.stack,
      );
      const isNonRecoverable =
        Boolean(getPermanentTextractFailureReason(error)) ||
        error.message?.includes('unreadable') ||
        error.message?.includes("reading 'node'");
      await this.handleProcessingError(error, job);
      if (isNonRecoverable) {
        return { success: false, reason: error.message };
      }
      throw error;
    }
  }

  // SONARQUBE ISSUE: Refactor this function to reduce its Cognitive Complexity from 24 to the 15 allowed. [+11 locations]sonarqube(typescript:S3776)
  private async downloadAndExtractText(
    job: Job<BatchUploadJobData>,
    files: { s3Key: string; fileName: string; fileType: string }[],
  ) {
    const sourceBuffers: Buffer[] = [];
    const globalPageTexts: { pageNumber: number; text: string }[] = [];
    const pageMapping: LocalPageMapping[] = [];
    let globalPageCounter = 0;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const rawFileBuffer = await this.s3Service.downloadFile(file.s3Key);

      const fileExtension = file.fileName.split('.').pop()?.toLowerCase() || '';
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
          file.fileName,
          file.fileType,
        );
        if (!unreadableCheck.isReadable) {
          const failureReason =
            unreadableCheck.failureReason || OCRFailureReason.UNSUPPORTED_CONTENT;
          await this.handleUnreadableBatchDocument(job, file.fileName, file.s3Key, failureReason);
          throw new Error(`File ${file.fileName} unreadable: ${failureReason}`);
        }
      }

      let fileBuffer: Buffer;
      try {
        fileBuffer = await this.documentConversionService.convertToPdf(
          rawFileBuffer,
          file.fileName,
        );
      } catch (conversionError: any) {
        const failureReason =
          getPermanentTextractFailureReason(conversionError) || OCRFailureReason.CORRUPTED_FILE;
        await this.handleUnreadableBatchDocument(job, file.fileName, file.s3Key, failureReason);
        throw new Error(`Conversion failed for ${file.fileName}: ${failureReason}`);
      }

      sourceBuffers.push(fileBuffer);

      const isRawImage = /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(file.fileName);
      const ocrBuffer = isRawImage ? rawFileBuffer : fileBuffer;

      let ocrResult;
      try {
        ocrResult = await this.ocrPipelineService.processOcrWithLayoutFallback(
          ocrBuffer,
          file.fileName,
          file.s3Key,
        );
      } catch (error: any) {
        const failureReason = getPermanentTextractFailureReason(error) || error.message;
        await this.handleUnreadableBatchDocument(job, file.fileName, file.s3Key, failureReason);
        throw error;
      }

      if (
        !ocrResult?.text ||
        ocrResult.text.trim().length === 0 ||
        Number(ocrResult.confidence || 0) < OCR_LOW_CONFIDENCE_THRESHOLD
      ) {
        const failureReason = !ocrResult?.text
          ? OCRFailureReason.TEXT_EXTRACTION_FAILED
          : OCRFailureReason.UNREADABLE_SCAN;
        await this.handleUnreadableBatchDocument(job, file.fileName, file.s3Key, failureReason);
        throw new Error(failureReason);
      }

      // Extract text pages
      const pagesMap = new Map<number, string>();
      for (const block of ocrResult.blocks) {
        const current = pagesMap.get(block.pageNumber) || '';
        pagesMap.set(block.pageNumber, current + (current ? '\n' : '') + block.text);
      }

      const localPages = Array.from(pagesMap.entries()).sort((a, b) => a[0] - b[0]);

      // We assume local page numbers from OCR are 1-based, we'll map them 0-based for pdf-lib
      for (const [localPage1Based, text] of localPages) {
        const localPage0Based = localPage1Based - 1;
        // Send 1-based page numbers to Bedrock so it correctly returns 1-based pages
        globalPageTexts.push({ pageNumber: globalPageCounter + 1, text });
        pageMapping.push({
          globalPage: globalPageCounter,
          sourceIndex: i,
          localPage: localPage0Based,
        });
        globalPageCounter++;
      }
    }

    return { sourceBuffers, globalPageTexts, pageMapping };
  }

  // SONARQUBE ISSUE: Refactor this function to reduce its Cognitive Complexity from 26 to the 15 allowed. [+18 locations]sonarqube(typescript:S3776)
  private async groupAndValidatePages(
    globalPageTexts: any[],
    sourceBuffers: Buffer[],
    serviceId: string | null,
    transaction: TransactionEntity | null,
    jobFiles?: any[],
    parentDocumentId?: string | null,
    jobRequirementId?: string | null,
    transactionServiceId?: string | null,
  ) {
    const buyerFullName = transaction?.user
      ? `${transaction.user.firstName || ''} ${transaction.user.lastName || ''}`.trim()
      : '';

    let isClassificationEnabled = true;
    let pinnedRequirementId: string | null = null;
    let pinnedRequirementName: string | null = null;
    let resolvedRequirement: any = null;

    if (jobRequirementId) {
      resolvedRequirement = await this.requirementRepo.findOne({
        where: { id: jobRequirementId, deletedDate: IsNull() },
      });
    }

    if (!resolvedRequirement && parentDocumentId) {
      const parentDoc = await this.documentRepo.findOne({
        where: { id: parentDocumentId, deletedDate: IsNull() },
        relations: ['requirement'],
      });
      resolvedRequirement = parentDoc?.requirement;
    }

    if (resolvedRequirement) {
      const rawVal = resolvedRequirement.isClassificationEnabled;
      const isClassificationEnabledFromDb =
        rawVal === true ||
        rawVal === 1 ||
        rawVal === '1' ||
        (Buffer.isBuffer(rawVal) && rawVal[0] === 1);

      if (!isClassificationEnabledFromDb) {
        isClassificationEnabled = false;
        pinnedRequirementId = resolvedRequirement.id;
        pinnedRequirementName = resolvedRequirement.name;
      }
    }

    let groups: any[] = [];
    if (isClassificationEnabled) {
      groups = await this.classificationService.classifyMultiPageDocument(
        globalPageTexts,
        serviceId || '',
        {
          buyerName: buyerFullName || undefined,
          applicantName: buyerFullName || undefined,
          transactionNumber: transaction?.transactionNumber || undefined,
          ocrConfidence: 0.99, // aggregated confidence
          fileName: jobFiles?.map((f) => f.fileName).join(', ') || 'composite_batch',
        },
      );
    } else {
      // Bypass classification: lump all pages into a single group under the pinned requirement
      groups = [
        {
          requirementName: pinnedRequirementName,
          requirementId: pinnedRequirementId,
          pages: Array.from({ length: globalPageTexts.length }, (_, i) => i + 1), // 1-based index as expected by loop below
          confidence: null,
          confidenceTier: null,
          resolutionMethod: 'PINNED',
          evidenceCategory: 'USER_PINNED',
          requiresManualReview: false,
          reviewReason: 'Classification disabled for this requirement.',
        },
      ];
    }

    // We must validate that the global pages returned by AI are within bounds
    const totalGlobalPages = globalPageTexts.length;
    const assignedPages = new Set<number>();
    const sanitizedGroups: any[] = [];

    for (const g of groups) {
      const rawPages = Array.isArray(g.pages) ? g.pages : [];
      // AI returns 1-based indices, convert to 0-based
      const validGroupPages: number[] = Array.from(
        new Set<number>(
          rawPages
            .map((p: any) => (typeof p === 'number' ? p - 1 : Number.NaN))
            .filter((p: number) => Number.isInteger(p) && p >= 0 && p < totalGlobalPages),
        ),
      ).sort((a: number, b: number) => a - b);

      if (validGroupPages.length === 0) continue;

      for (const p of validGroupPages) assignedPages.add(p);

      let groupReqId = g.requiresManualReview ? null : g.requirementId;
      let groupLabel = g.requirementName;
      if (g.requiresManualReview && jobRequirementId && transactionServiceId) {
        groupReqId = jobRequirementId;
        groupLabel = resolvedRequirement?.name || g.requirementName || 'Manual Upload';
      }

      sanitizedGroups.push({
        label: groupLabel,
        pages: validGroupPages,
        requirementId: groupReqId,
        confidence: g.requiresManualReview ? Math.min(g.confidence, 0.59) : g.confidence,
        confidenceTier: g.requiresManualReview ? 'LOW' : g.confidenceTier,
        resolutionMethod: g.resolutionMethod,
        evidenceCategory: g.evidenceCategory,
        requiresManualReview: g.requiresManualReview,
        reviewReason: g.reviewReason,
      });
    }

    const orphanPages: number[] = [];
    for (let p = 0; p < totalGlobalPages; p++) {
      if (!assignedPages.has(p)) orphanPages.push(p);
    }

    const fallbackReqId = (jobRequirementId && transactionServiceId) ? jobRequirementId : null;
    const fallbackLabel = (jobRequirementId && transactionServiceId) ? (resolvedRequirement?.name || 'Manual Upload') : 'Other Unclassified Pages';

    if (orphanPages.length > 0) {
      sanitizedGroups.push({
        label: fallbackLabel,
        pages: orphanPages,
        requirementId: fallbackReqId,
        confidence: 1.0,
        confidenceTier: 'HIGH' as const,
        resolutionMethod: 'FALLBACK_ORPHAN_PAGES',
        requiresManualReview: true,
      });
    }

    if (sanitizedGroups.length === 0 && totalGlobalPages > 0) {
      sanitizedGroups.push({
        label: fallbackLabel,
        pages: Array.from({ length: totalGlobalPages }, (_, i) => i),
        requirementId: fallbackReqId,
        confidence: 0,
        confidenceTier: 'LOW' as const,
        resolutionMethod: 'FALLBACK_ALL_PAGES',
        requiresManualReview: true,
      });
    }

    return sanitizedGroups;
  }

  private async stitchAndSaveGroups(
    groups: any[],
    sourceBuffers: Buffer[],
    pageMapping: LocalPageMapping[],
    job: Job<BatchUploadJobData>,
    serviceId: string | null,
    transaction: TransactionEntity | null,
  ) {
    const createdDocuments: DocumentEntity[] = [];
    const { transactionId, transactionServiceId, userId, documentId } = job.data;

    const applicantName = transaction?.user
      ? `${transaction.user.firstName || ''}_${transaction.user.lastName || ''}`
          .trim()
          .toLowerCase()
      : 'applicant';

    for (const element of groups) {
      const groupInfo = element;

      // Map global pages to local page references
      const pageReferences = groupInfo.pages.map((globalPage: number) => {
        const mapping = pageMapping.find((m) => m.globalPage === globalPage);
        if (!mapping) throw new Error(`Missing page mapping for global page ${globalPage}`);
        return { sourceIndex: mapping.sourceIndex, localPageIndex: mapping.localPage };
      });

      // Stitch PDF
      const mergedPdfBuffer = await this.pdfMergeService.stitchPages(sourceBuffers, pageReferences);

      // Save to S3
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
          requirementName: requirement?.name || groupInfo.label,
          requirementCode: requirement?.requirementCode || 'REQ',
          documentName: requirement?.name || groupInfo.label,
          documentIdentifier: groupInfo.label,
          date: new Date().toISOString().split('T')[0],
        },
        `${groupInfo.label}.pdf`,
      );

      const splitKey = `transactions/${transactionId}/${formattedFileName}`;
      await this.s3Service.uploadFile(splitKey, mergedPdfBuffer, 'application/pdf');

      let finalCategory = groupInfo.requirementId ? 'REQUIREMENT' : 'OTHER_FILES';
      let finalRequirementId = groupInfo.requirementId || null;
      const finalRequirement = finalRequirementId ? 'AUTO_ACCEPTED' : null;
      let notes: string | null = null;
      let wasRerouted = Boolean(groupInfo.requiresManualReview);
      let rerouteReason = groupInfo.reviewReason || null;
      if (groupInfo.requiresManualReview)
        notes = rerouteReason || 'Classification requires manual review.';

      const contentHash = this.requirementDocumentGuardService.hashContent(mergedPdfBuffer);

      const createDocument = (repository: Repository<DocumentEntity>) =>
        repository.create({
          fileURL: splitKey,
          category: finalCategory,
          userId,
          fileSize: mergedPdfBuffer.length,
          originalFileName: formattedFileName,
          contentHash,
          transactionId,
          transactionServiceId: transactionServiceId || null,
          requirementId: finalRequirementId,
          parentDocumentId: documentId || null,
          type: 'application/pdf',
          isOCR: true,
          ocrProcessed: finalRequirementId === null,
          ocrText: '',
          ocrConfidence: 0,
          classificationConfidence: groupInfo.confidence,
          classificationTier: groupInfo.confidenceTier,
          classificationReviewStatus: groupInfo.requiresManualReview
            ? 'MANUAL_REVIEW'
            : finalRequirement,
          classificationReviewReason: rerouteReason,
          ocrProcessFailedReason: null,
          notes,
          ocrProcessedDate: new Date(),
          createdDate: new Date(),
          updatedDate: null,
        });

      let savedDoc: DocumentEntity;
      if (finalRequirementId) {
        const guarded = await this.requirementDocumentGuardService.withAssignmentGuard(
          {
            transactionId,
            transactionServiceId,
            requirementId: finalRequirementId,
            parentDocumentId: documentId || null,
            fileName: formattedFileName,
            fileSize: mergedPdfBuffer.length,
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
      } else {
        savedDoc = await this.documentRepo.save(createDocument(this.documentRepo));
      }
      createdDocuments.push(savedDoc);

      await this.classificationAuditService.logClassification({
        documentId: savedDoc.id,
        transactionId,
        serviceId: serviceId || undefined,
        requirementId: groupInfo.requirementId || undefined,
        requirementName: requirement?.name || groupInfo.label,
        confidence: groupInfo.confidence,
        confidenceTier: groupInfo.confidenceTier,
        resolutionMethod: groupInfo.resolutionMethod,
        evidenceCategory: groupInfo.evidenceCategory,
        preprocessingApplied: false,
        wasRerouted,
        rerouteReason,
        requiresManualReview: groupInfo.requiresManualReview || wasRerouted,
      });

      if (finalRequirementId) {
        await this.ocrProcessingQueue.add(`ocr-job-${savedDoc.id}`, {
          documentId: savedDoc.id,
          transactionId,
          transactionServiceId: transactionServiceId || null,
          serviceId: serviceId || null,
          userId,
          s3Key: splitKey,
          fileName: savedDoc.originalFileName || formattedFileName,
          fileSize: savedDoc.fileSize,
          fileType: 'application/pdf',
          requirementId: finalRequirementId,
          requirementName: groupInfo.label,
          parentDocumentId: documentId || null,
        });
      }
    }
    return createdDocuments;
  }

  private async handleProcessingError(error: any, job: Job<BatchUploadJobData>) {
    const isNonRecoverable =
      Boolean(getPermanentTextractFailureReason(error)) || error.message?.includes('unreadable');
    const maxAttempts = Number(job.opts?.attempts || 1);
    const isFinalAttempt = (job.attemptsMade || 0) + 1 >= maxAttempts || isNonRecoverable;

    if (job.data.documentId) {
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
  }

  private async handleUnreadableBatchDocument(
    job: Job<BatchUploadJobData>,
    fileName: string,
    s3Key: string,
    failureReason: string,
  ): Promise<void> {
    const { documentId, userId } = job.data;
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
  }
}
