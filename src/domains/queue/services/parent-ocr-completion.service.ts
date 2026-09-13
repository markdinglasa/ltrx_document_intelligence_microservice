import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { IsNull, Repository } from 'typeorm';
import { getOcrFailureMetadata } from '../../../shared/common/ocr-failure.util.js';
import { OCRStatus } from '../../../shared/common/ocr-enums.js';
import DocumentEntity from '../../../shared/infrastructure/database/entities/document.entity.js';
import { DocumentRoutingNotificationService } from './document-routing-notification.service.js';

export type ParentOcrCompletionState =
  'NO_CHILDREN' | 'ALREADY_TERMINAL' | 'PENDING' | 'ERROR' | 'WARNING' | 'COMPLETED';

export interface ParentOcrCompletionInput {
  parentDocumentId: string | null | undefined;
  userId: string;
  transactionId: string;
}

export interface ParentOcrCompletionResult {
  state: ParentOcrCompletionState;
  childCount: number;
}

@Injectable()
export class ParentOcrCompletionService {
  private readonly logger = new Logger(ParentOcrCompletionService.name);

  constructor(
    @InjectRepository(DocumentEntity)
    private readonly documentRepo: Repository<DocumentEntity>,
    @InjectQueue('notify_single_queue')
    private readonly notificationQueue: Queue,
    private readonly documentRoutingNotificationService: DocumentRoutingNotificationService,
  ) {}

  async completeParentIfReady(input: ParentOcrCompletionInput): Promise<ParentOcrCompletionResult> {
    if (!input.parentDocumentId) return { state: 'NO_CHILDREN', childCount: 0 };

    const parent = await this.documentRepo.findOne({
      where: { id: input.parentDocumentId, deletedDate: IsNull() },
    });
    if (!parent?.isOCR || parent.ocrProcessed) {
      return { state: 'ALREADY_TERMINAL', childCount: 0 };
    }

    const children = await this.documentRepo.find({
      where: { parentDocumentId: input.parentDocumentId, deletedDate: IsNull() },
      select: ['id', 'category', 'ocrProcessed', 'ocrProcessFailedReason', 'notes'],
    });

    if (children.length === 0) return { state: 'NO_CHILDREN', childCount: 0 };
    if (children.some((child) => !child.ocrProcessed)) {
      this.logger.log(
        `Parent OCR remains active: parentId=${input.parentDocumentId}, childCount=${children.length}`,
      );
      return { state: 'PENDING', childCount: children.length };
    }

    const failedChild = children.find(
      (child) => child.category !== 'OTHER_FILES' && child.ocrProcessFailedReason,
    );
    if (failedChild?.ocrProcessFailedReason) {
      const failureReason = failedChild.ocrProcessFailedReason;
      const failure = getOcrFailureMetadata(failureReason);
      await this.documentRepo.update(input.parentDocumentId, {
        ocrProcessed: true,
        ocrProcessFailedReason: failureReason,
        notes: 'OCR - Needs Replacement',
        ocrProcessedDate: new Date(),
      });
      await this.emitOcrStatus(input.parentDocumentId, input.userId, input.transactionId, parent, {
        status:
          failure.canReplace && !failure.canRetry
            ? OCRStatus.NOT_READABLE
            : OCRStatus.PROCESSING_FAILED,
        reasonCode: failure.reasonCode,
        message: failure.message,
        canReplace: failure.canReplace,
        canRetry: failure.canRetry,
      });
      this.logger.log(
        `Finalized parent OCR error: parentId=${input.parentDocumentId}, childCount=${children.length}, reasonCode=${failure.reasonCode}`,
      );
      return { state: 'ERROR', childCount: children.length };
    }

    if (children.some((child) => child.category === 'OTHER_FILES')) {
      const message =
        'Some pages could not be matched to a checklist requirement. They were moved to Other Files for manual review.';
      await this.documentRepo.update(input.parentDocumentId, {
        ocrProcessed: true,
        ocrProcessFailedReason: null,
        notes: 'OCR - Completed with Warnings',
        ocrProcessedDate: new Date(),
      });
      await this.documentRoutingNotificationService.publish({
        userId: input.userId,
        transactionId: input.transactionId,
        documentId: input.parentDocumentId,
        fileName: parent.originalFileName || 'document',
        reason: 'UNCLASSIFIED',
        message,
        details: 'COMPOSITE_PARENT_WARNING',
        link: `/transactions/${input.transactionId}`,
      });
      this.logger.log(
        `Finalized parent OCR warning: parentId=${input.parentDocumentId}, childCount=${children.length}`,
      );
      return { state: 'WARNING', childCount: children.length };
    }

    await this.documentRepo.update(input.parentDocumentId, {
      ocrProcessed: true,
      ocrProcessFailedReason: null,
      notes: 'OCR - Completed',
      ocrProcessedDate: new Date(),
    });
    await this.emitOcrStatus(input.parentDocumentId, input.userId, input.transactionId, parent, {
      status: 'Completed',
      message: 'All documentary requirements have been successfully classified and extracted.',
    });
    this.logger.log(
      `Finalized parent OCR completed: parentId=${input.parentDocumentId}, childCount=${children.length}`,
    );
    return { state: 'COMPLETED', childCount: children.length };
  }

  private async emitOcrStatus(
    parentDocumentId: string,
    userId: string,
    transactionId: string,
    parent: DocumentEntity,
    payload: {
      status: string;
      message: string;
      reasonCode?: string;
      canReplace?: boolean;
      canRetry?: boolean;
    },
  ): Promise<void> {
    try {
      await this.notificationQueue.add('ocr_status_update', {
        triggerUserId: userId,
        payload: {
          userId,
          type: 'OCR_STATUS_UPDATE',
          event: 'OCR_STATUS_UPDATE',
          documentId: parentDocumentId,
          fileName: parent.originalFileName || 'document',
          ...payload,
          details: payload.message,
          link: `/transactions/${transactionId}`,
        },
      });
    } catch (error: unknown) {
      this.logger.warn(
        `Failed to emit parent OCR status: parentId=${parentDocumentId}, error=${(error as Error).message}`,
      );
    }
  }
}
