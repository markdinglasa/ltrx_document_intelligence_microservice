import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { IsNull, Repository } from 'typeorm';
import { getOcrFailureMetadata } from '../../../shared/common/ocr-failure.util.js';
import { OCRStatus } from '../../../shared/common/ocr-enums.js';
import DocumentEntity from '../../../shared/infrastructure/database/entities/document.entity.js';
import { DocumentRoutingNotificationService } from './document-routing-notification.service.js';

function buildReviewReasonMessages(reasons: Set<string>): string[] {
  const messages: string[] = [];
  if (reasons.has('UNRESOLVED_REQUIREMENT')) {
    messages.push('The document type could not be matched to any requirement in the checklist.');
  }
  if (reasons.has('WEAK_ID_EVIDENCE')) {
    messages.push('The document text did not contain enough identifying keywords to confirm the document type.');
  }
  if (reasons.has('LOW_OCR_QUALITY')) {
    messages.push('The scan quality was too low for reliable automatic classification.');
  }
  if (reasons.has('LOW_MODEL_CONFIDENCE')) {
    messages.push('The AI classification confidence was below the required threshold.');
  }
  if (reasons.has('PARTY_IDENTITY_UNVERIFIED')) {
    messages.push('The identity of the document holder could not be verified against the transaction parties.');
  }
  return messages;
}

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
      select: ['id', 'category', 'ocrProcessed', 'ocrProcessFailedReason', 'notes', 'classificationReviewReason', 'originalFileName'],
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

    const otherFileChildren = children.filter((child) => child.category === 'OTHER_FILES');
    if (otherFileChildren.length > 0) {
      const fileNames = otherFileChildren
        .map((d) => d.originalFileName || 'Unknown file')
        .join(', ');

      const uniqueReasons = new Set(
        otherFileChildren.flatMap((d) =>
          (d.classificationReviewReason || d.notes || '').split(',').map((r) => r.trim()).filter(Boolean)
        )
      );

      const reviewReasonMessages = buildReviewReasonMessages(uniqueReasons);

      const message = otherFileChildren.length === 1
        ? `1 page could not be automatically matched to a checklist requirement and was moved to Other Files for manual review.`
        : `${otherFileChildren.length} pages could not be automatically matched to checklist requirements and were moved to Other Files for manual review.`;

      const details = [
        `Affected file(s): ${fileNames}.`,
        ...reviewReasonMessages,
        `Please review these documents manually and re-assign them to the correct requirement, or replace them if the scan quality is poor.`,
      ].join(' ');

      await this.documentRepo.update(input.parentDocumentId, {
        ocrProcessed: true,
        ocrProcessFailedReason: null,
        notes: 'OCR - Completed with Warnings',
        ocrProcessedDate: new Date(),
        category: 'COMPOSITE',
        requirementId: null,
      });
      await this.documentRoutingNotificationService.publish({
        userId: input.userId,
        transactionId: input.transactionId,
        documentId: input.parentDocumentId,
        fileName: parent.originalFileName || 'document',
        reason: 'UNCLASSIFIED',
        message,
        details,
        reviewReasonCodes: Array.from(uniqueReasons),
        affectedFileCount: otherFileChildren.length,
        link: `/transactions/${input.transactionId}`,
        children: otherFileChildren.map((c) => ({
          documentId: c.id,
          fileName: c.originalFileName || 'Unknown page',
        })),
      });
      this.logger.log(
        `Finalized parent OCR warning: parentId=${input.parentDocumentId}, childCount=${children.length}, affected=${otherFileChildren.length}`,
      );
      return { state: 'WARNING', childCount: children.length };
    }

    await this.documentRepo.update(input.parentDocumentId, {
      ocrProcessed: true,
      ocrProcessFailedReason: null,
      notes: 'OCR - Completed',
      ocrProcessedDate: new Date(),
      category: 'COMPOSITE',
      requirementId: null,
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
