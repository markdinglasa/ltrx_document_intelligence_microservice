import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { OCRFailureReason } from '../../../../shared/common/ocr-enums.js';
import DocumentEntity from '../../../../shared/infrastructure/database/entities/document.entity.js';
import { ParentOcrCompletionService } from '../parent-ocr-completion.service.js';
import { DocumentRoutingNotificationService } from '../document-routing-notification.service.js';

describe('ParentOcrCompletionService', () => {
  let service: ParentOcrCompletionService;
  let documentRepo: { findOne: jest.Mock; find: jest.Mock; update: jest.Mock };
  let notificationQueue: { add: jest.Mock };
  let routingNotifications: { publish: jest.Mock };

  beforeEach(async () => {
    documentRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 'parent-1',
        originalFileName: 'composite.pdf',
        isOCR: true,
        ocrProcessed: false,
      }),
      find: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    notificationQueue = { add: jest.fn().mockResolvedValue({ id: 'event-1' }) };
    routingNotifications = { publish: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ParentOcrCompletionService,
        { provide: getRepositoryToken(DocumentEntity), useValue: documentRepo },
        { provide: getQueueToken('notify_single_queue'), useValue: notificationQueue },
        { provide: DocumentRoutingNotificationService, useValue: routingNotifications },
      ],
    }).compile();

    service = module.get(ParentOcrCompletionService);
  });

  it('keeps the parent active while a child is still processing', async () => {
    documentRepo.find.mockResolvedValueOnce([{ id: 'child-1', ocrProcessed: false }]);

    await expect(
      service.completeParentIfReady({
        parentDocumentId: 'parent-1',
        userId: 'user-1',
        transactionId: 'transaction-1',
      }),
    ).resolves.toMatchObject({ state: 'PENDING' });

    expect(documentRepo.update).not.toHaveBeenCalled();
    expect(notificationQueue.add).not.toHaveBeenCalled();
  });

  it('marks the parent as an error when a terminal child OCR failure exists', async () => {
    documentRepo.find.mockResolvedValueOnce([
      {
        id: 'child-1',
        category: 'REQUIREMENT',
        ocrProcessed: true,
        ocrProcessFailedReason: OCRFailureReason.UNREADABLE_SCAN,
      },
    ]);

    await service.completeParentIfReady({
      parentDocumentId: 'parent-1',
      userId: 'user-1',
      transactionId: 'transaction-1',
    });

    expect(documentRepo.update).toHaveBeenCalledWith(
      'parent-1',
      expect.objectContaining({
        ocrProcessed: true,
        ocrProcessFailedReason: OCRFailureReason.UNREADABLE_SCAN,
        notes: 'OCR - Needs Replacement',
      }),
    );
    expect(notificationQueue.add).toHaveBeenCalledWith(
      'ocr_status_update',
      expect.objectContaining({
        payload: expect.objectContaining({
          documentId: 'parent-1',
          status: 'OCR Not Readable',
          reasonCode: 'UNREADABLE_SCAN',
        }),
      }),
    );
  });

  it('marks the parent as a warning and emits one routing warning for Other Files children', async () => {
    documentRepo.find.mockResolvedValueOnce([
      { id: 'child-1', category: 'OTHER_FILES', ocrProcessed: true },
    ]);

    await service.completeParentIfReady({
      parentDocumentId: 'parent-1',
      userId: 'user-1',
      transactionId: 'transaction-1',
    });

    expect(documentRepo.update).toHaveBeenCalledWith(
      'parent-1',
      expect.objectContaining({
        ocrProcessed: true,
        ocrProcessFailedReason: null,
        notes: 'OCR - Completed with Warnings',
      }),
    );
    expect(routingNotifications.publish).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: 'parent-1', reason: 'UNCLASSIFIED' }),
    );
    expect(notificationQueue.add).not.toHaveBeenCalled();
  });

  it('marks the parent completed when all children complete successfully', async () => {
    documentRepo.find.mockResolvedValueOnce([
      { id: 'child-1', category: 'REQUIREMENT', ocrProcessed: true },
    ]);

    await service.completeParentIfReady({
      parentDocumentId: 'parent-1',
      userId: 'user-1',
      transactionId: 'transaction-1',
    });

    expect(documentRepo.update).toHaveBeenCalledWith(
      'parent-1',
      expect.objectContaining({
        ocrProcessed: true,
        ocrProcessFailedReason: null,
        notes: 'OCR - Completed',
      }),
    );
    expect(notificationQueue.add).toHaveBeenCalledWith(
      'ocr_status_update',
      expect.objectContaining({
        payload: expect.objectContaining({ documentId: 'parent-1', status: 'Completed' }),
      }),
    );
  });
});
