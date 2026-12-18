import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';

export type DocumentRoutingWarningReason =
  | 'DUPLICATE'
  | 'MAX_FILES_REACHED'
  | 'UNCLASSIFIED'
  | 'ORPHAN_PAGE'
  | 'INVALID_CLASSIFICATION'
  | 'FALLBACK_ALL_PAGES';

export interface DocumentRoutingWarning {
  userId: string;
  transactionId: string;
  documentId: string;
  fileName: string;
  reason: DocumentRoutingWarningReason;
  requirementId?: string | null;
  requirementName?: string | null;
  existingDocumentId?: string | null;
  message: string;
  details?: string | null;
  link?: string | null;
  reviewReasonCodes?: string[];
  affectedFileCount?: number;
  children?: {
    documentId: string;
    fileName: string;
    status?: string;
    message?: string;
    reasonCode?: string;
    category?: string;
    requirementId?: string | null;
    requirementName?: string | null;
  }[];
}

@Injectable()
export class DocumentRoutingNotificationService {
  private readonly logger = new Logger(DocumentRoutingNotificationService.name);

  constructor(
    @InjectQueue('notify_single_queue')
    private readonly notificationQueue: Queue,
  ) {}

  async publish(notification: DocumentRoutingWarning): Promise<void> {
    try {
      await this.notificationQueue.add(
        'mismatch_notification',
        {
          triggerUserId: notification.userId,
          payload: {
            ...notification,
            type: 'DOCUMENT_ROUTING_WARNING',
            event: 'DOCUMENT_ROUTING_WARNING',
            status: 'OTHER_FILES',
          },
        },
        {
          jobId: `document-routing-warning-${notification.documentId}-${notification.reason}`,
        },
      );
    } catch (error: any) {
      this.logger.warn(
        `Failed to publish ${notification.reason} routing warning for document ${notification.documentId}: ${error.message}`,
      );
    }
  }
}
