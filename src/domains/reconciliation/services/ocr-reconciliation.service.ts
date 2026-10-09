import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Job, Queue } from 'bullmq';
import { IsNull, LessThan, Repository } from 'typeorm';
import { OCR_BATCH_QUEUE, OCR_PROCESSING_QUEUE } from '../../../shared/common/ocr-enums.js';
import { CronManagementService } from '../../../shared/cron/cron-management.service.js';
import DocumentEntity from '../../../shared/infrastructure/database/entities/document.entity.js';
import TransactionServiceEntity from '../../../shared/infrastructure/database/entities/transaction-service.entity.js';
import { BatchUploadJobData, OcrJobData } from '../../queue/ocr-queue.constants.js';
import {
  ParentOcrCompletionResult,
  ParentOcrCompletionService,
} from '../../queue/services/parent-ocr-completion.service.js';

export interface ReconciliationResult {
  scanned: number;
  enqueuedBatch: number;
  enqueuedSingle: number;
  skipped: number;
}

@Processor('ocr-reconciliation')
@Injectable()
export class OcrReconciliationService extends WorkerHost implements OnApplicationBootstrap {
  private readonly logger = new Logger(OcrReconciliationService.name);
  private isRunning = false;

  constructor(
    @InjectQueue(OCR_BATCH_QUEUE)
    private readonly ocrBatchQueue: Queue<BatchUploadJobData>,
    @InjectQueue(OCR_PROCESSING_QUEUE)
    private readonly ocrProcessingQueue: Queue<OcrJobData>,
    @InjectRepository(DocumentEntity)
    private readonly documentRepo: Repository<DocumentEntity>,
    @InjectRepository(TransactionServiceEntity)
    private readonly transactionServiceRepo: Repository<TransactionServiceEntity>,
    private readonly parentOcrCompletionService: ParentOcrCompletionService,
    @InjectQueue('ocr-reconciliation') private readonly cronQueue: Queue,
    private readonly cronManagementService: CronManagementService,
  ) {
    super();
  }

  async onApplicationBootstrap() {
    const pattern = process.env.OCR_RECONCILIATION_CRON || '*/1 * * * *';
    await this.cronManagementService.registerCronJob(this.cronQueue, 'ocr-reconciliation', pattern);
  }

  async process(job: Job): Promise<ReconciliationResult> {
    const isPaused = await this.cronManagementService.isCronJobPaused(
      this.cronQueue,
      'ocr-reconciliation',
    );
    if (isPaused) {
      this.logger.log('OCR reconciliation cron job is paused. Skipping execution.');
      return { scanned: 0, enqueuedBatch: 0, enqueuedSingle: 0, skipped: 0 };
    }

    if (this.isRunning) {
      this.logger.warn('Previous OCR reconciliation job is still running. Skipping this cycle.');
      return { scanned: 0, enqueuedBatch: 0, enqueuedSingle: 0, skipped: 0 };
    }

    this.isRunning = true;
    try {
      this.logger.log('=== Starting OCR Fallback Reconciliation Cron Job ===');
      const result = await this.reconcilePendingDocuments();
      this.logger.log(
        `=== Finished OCR Fallback Reconciliation: Scanned=${result.scanned}, BatchEnqueued=${result.enqueuedBatch}, SingleEnqueued=${result.enqueuedSingle}, Skipped=${result.skipped} ===`,
      );
      await this.cronManagementService.recordLastExecution(this.cronQueue, 'ocr-reconciliation');
      return result;
    } catch (error: any) {
      this.logger.error(`Error during OCR reconciliation: ${error.message}`, error.stack);
      return { scanned: 0, enqueuedBatch: 0, enqueuedSingle: 0, skipped: 0 };
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Main reconciliation logic.
   * Can be invoked by Cron or manually via API/testing.
   */

  private async shouldSkipCompositeParent(doc: DocumentEntity): Promise<boolean> {
    let parentResult: ParentOcrCompletionResult;
    try {
      parentResult = await this.parentOcrCompletionService.completeParentIfReady({
        parentDocumentId: doc.id,
        userId: doc.userId,
        transactionId: doc.transactionId,
      });
    } catch (error: unknown) {
      this.logger.error(
        `Could not inspect composite child state; skipping re-enqueue: parentId=${doc.id}, error=${(error as Error).message}`,
      );
      return true;
    }

    if (['ERROR', 'WARNING', 'COMPLETED'].includes(parentResult.state)) {
      this.logger.log(
        `Finalized composite parent from child state: parentId=${doc.id}, state=${parentResult.state}, childCount=${parentResult.childCount}`,
      );
      return true;
    }

    if (parentResult.state === 'PENDING') {
      this.logger.log(
        `Skipped composite parent re-enqueue because children are still active: parentId=${doc.id}, childCount=${parentResult.childCount}`,
      );
      return true;
    }

    return false;
  }

  private getReconciliationAttemptCount(currentNotes = ''): number {
    const retryMatch = new RegExp(/Reconciliation Attempt (\d+)/).exec(currentNotes);
    return retryMatch ? Number.parseInt(retryMatch[1], 10) : 0;
  }

  private async handleMaxAttemptsExceeded(
    doc: DocumentEntity,
    attemptCount: number,
  ): Promise<void> {
    this.logger.warn(
      `Document ${doc.id} reached maximum reconciliation attempts (${attemptCount}). Marking as permanently failed.`,
    );
    await this.documentRepo.update(doc.id, {
      ocrProcessed: true,
      ocrProcessFailedReason: 'Max reconciliation retries exceeded (3 attempts)',
      notes: 'OCR - Failed (Max retries exceeded)',
      ocrProcessedDate: new Date(),
    });
  }

  private async resolveServiceId(transactionServiceId?: string | null): Promise<string | null> {
    if (!transactionServiceId) return null;
    const txService = await this.transactionServiceRepo.findOne({
      where: { id: transactionServiceId },
    });
    return txService?.serviceId || null;
  }

  private async reEnqueueDocument(
    doc: DocumentEntity,
    nextAttempt: number,
    serviceId: string | null,
  ): Promise<'BATCH' | 'SINGLE'> {
    const nextNotes = `OCR - Reconciled (Reconciliation Attempt ${nextAttempt})`;

    if (doc.category === 'COMPOSITE') {
      await this.ocrBatchQueue.add(
        `batch-reconcile-${doc.id}-${Date.now()}`,
        {
          transactionId: doc.transactionId,
          transactionServiceId: doc.transactionServiceId || null,
          serviceId,
          documentId: doc.id,
          userId: doc.userId,
          s3Key: doc.fileURL,
          fileName: doc.originalFileName || 'composite_document.pdf',
          fileSize: Number(doc.fileSize || 0),
          fileType: doc.type || 'application/pdf',
        },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 10000 },
        },
      );

      await this.documentRepo.update(doc.id, { notes: nextNotes });
      this.logger.log(
        `Re-enqueued COMPOSITE document ${doc.id} (Attempt ${nextAttempt}) to batch queue.`,
      );
      return 'BATCH';
    }

    await this.ocrProcessingQueue.add(
      `ocr-reconcile-${doc.id}-${Date.now()}`,
      {
        documentId: doc.id,
        transactionId: doc.transactionId,
        transactionServiceId: doc.transactionServiceId || null,
        serviceId,
        userId: doc.userId,
        s3Key: doc.fileURL,
        fileName: doc.originalFileName || 'document.pdf',
        fileSize: Number(doc.fileSize || 0),
        fileType: doc.type || 'application/pdf',
        requirementId: doc.requirementId || null,
      },
      {
        attempts: 3,
        backoff: { type: 'exponential', delay: 10000 },
      },
    );

    await this.documentRepo.update(doc.id, { notes: nextNotes });
    this.logger.log(
      `Re-enqueued REQUIREMENT document ${doc.id} (Attempt ${nextAttempt}) to OCR processing queue.`,
    );
    return 'SINGLE';
  }

  private async reconcileSingleDocument(
    doc: DocumentEntity,
  ): Promise<'BATCH' | 'SINGLE' | 'SKIPPED'> {
    if (doc.category === 'COMPOSITE' && (await this.shouldSkipCompositeParent(doc))) {
      return 'SKIPPED';
    }

    const attemptCount = this.getReconciliationAttemptCount(doc?.notes || '');
    if (attemptCount >= 3) {
      await this.handleMaxAttemptsExceeded(doc, attemptCount);
      return 'SKIPPED';
    }

    const nextAttempt = attemptCount + 1;
    const serviceId = await this.resolveServiceId(doc.transactionServiceId);

    return await this.reEnqueueDocument(doc, nextAttempt, serviceId);
  }

  async reconcilePendingDocuments(
    stuckThresholdMinutes = 15,
    batchSize = 50,
  ): Promise<ReconciliationResult> {
    const thresholdDate = new Date(Date.now() - stuckThresholdMinutes * 60 * 1000);

    const stuckDocuments = await this.documentRepo.find({
      where: {
        isOCR: true,
        ocrProcessed: false,
        deletedDate: IsNull(),
        createdDate: LessThan(thresholdDate),
      },
      order: {
        createdDate: 'ASC',
      },
      take: batchSize,
    });

    if (stuckDocuments.length === 0) {
      this.logger.log('No stuck OCR documents found.');
      return { scanned: 0, enqueuedBatch: 0, enqueuedSingle: 0, skipped: 0 };
    }

    this.logger.log(`Found ${stuckDocuments.length} stuck OCR document(s) for reconciliation.`);

    let enqueuedBatch = 0;
    let enqueuedSingle = 0;
    let skipped = 0;

    for (const doc of stuckDocuments) {
      const outcome = await this.reconcileSingleDocument(doc);
      if (outcome === 'BATCH') enqueuedBatch++;
      else if (outcome === 'SINGLE') enqueuedSingle++;
      else skipped++;
    }

    return {
      scanned: stuckDocuments.length,
      enqueuedBatch,
      enqueuedSingle,
      skipped,
    };
  }
}
