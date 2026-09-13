import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { DocumentRoutingNotificationService } from '../document-routing-notification.service.js';

describe('DocumentRoutingNotificationService', () => {
  it('publishes a user-scoped routing warning with a deterministic job id', async () => {
    const queue = { add: jest.fn().mockResolvedValue({ id: 'job-1' }) };
    const module = await Test.createTestingModule({
      providers: [
        DocumentRoutingNotificationService,
        { provide: getQueueToken('notify_single_queue'), useValue: queue },
      ],
    }).compile();

    await module.get(DocumentRoutingNotificationService).publish({
      userId: 'user-1',
      transactionId: 'tx-1',
      documentId: 'doc-1',
      fileName: 'title.pdf',
      reason: 'DUPLICATE',
      requirementId: 'req-1',
      requirementName: 'TCT',
      existingDocumentId: 'existing-1',
      message: 'Duplicate document moved to Other Files.',
    });

    expect(queue.add).toHaveBeenCalledWith(
      'mismatch_notification',
      expect.objectContaining({
        triggerUserId: 'user-1',
        payload: expect.objectContaining({
          type: 'DOCUMENT_ROUTING_WARNING',
          event: 'DOCUMENT_ROUTING_WARNING',
          reason: 'DUPLICATE',
          existingDocumentId: 'existing-1',
        }),
      }),
      { jobId: 'document-routing-warning-doc-1-DUPLICATE' },
    );
  });

  it('swallows queue failures so document processing is not interrupted', async () => {
    const queue = { add: jest.fn().mockRejectedValue(new Error('notification unavailable')) };
    const module = await Test.createTestingModule({
      providers: [
        DocumentRoutingNotificationService,
        { provide: getQueueToken('notify_single_queue'), useValue: queue },
      ],
    }).compile();

    await expect(
      module.get(DocumentRoutingNotificationService).publish({
        userId: 'user-1',
        transactionId: 'tx-1',
        documentId: 'doc-1',
        fileName: 'unknown.pdf',
        reason: 'UNCLASSIFIED',
        message: 'Moved to Other Files.',
      }),
    ).resolves.toBeUndefined();
  });
});
