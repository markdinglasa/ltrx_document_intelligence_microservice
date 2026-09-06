import { Test, TestingModule } from '@nestjs/testing';
import { OcrController } from '../ocr.controller.js';
import { OcrService } from '../../services/ocr.service.js';
import { OcrHealthService } from '../../services/ocr-health.service.js';

describe('OcrController', () => {
  let controller: OcrController;
  let mockOcrService: any;
  let mockOcrHealthService: any;

  beforeEach(async () => {
    mockOcrService = {
      processBatch: jest.fn().mockResolvedValue({ success: true, results: [] }),
      processReplacement: jest.fn().mockResolvedValue({ success: true, message: 'queued' }),
      processCompositeBatch: jest.fn().mockResolvedValue({ success: true, message: 'queued' }),
      getStatus: jest.fn().mockResolvedValue([]),
      updateField: jest.fn().mockResolvedValue({ success: true }),
      getFields: jest.fn().mockResolvedValue([]),
      removeDocumentOcr: jest.fn().mockResolvedValue(undefined),
    };

    mockOcrHealthService = {
      checkStatus: jest.fn().mockResolvedValue({
        isOnline: true,
        status: 'online',
        timestamp: '2026-09-06T02:00:00.000Z',
        services: {},
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OcrController],
      providers: [
        { provide: OcrService, useValue: mockOcrService },
        { provide: OcrHealthService, useValue: mockOcrHealthService },
      ],
    }).compile();

    controller = module.get<OcrController>(OcrController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('isOnline', () => {
    it('should delegate to ocrHealthService.checkStatus on HTTP GET', async () => {
      const result = await controller.isOnlineHttp();
      expect(mockOcrHealthService.checkStatus).toHaveBeenCalled();
      expect(result.isOnline).toBe(true);
    });

    it('should delegate to ocrHealthService.checkStatus on microservice message', async () => {
      const result = await controller.isOnline();
      expect(mockOcrHealthService.checkStatus).toHaveBeenCalled();
      expect(result.isOnline).toBe(true);
    });
  });

  describe('processBatch', () => {
    it('should delegate to ocrService.processBatch', async () => {
      const dto: any = { transactionId: 'tx-1', userId: 'u-1', documents: [] };
      await controller.processBatch(dto);
      expect(mockOcrService.processBatch).toHaveBeenCalledWith(dto);
    });
  });

  describe('processReplacement', () => {
    it('should delegate to ocrService.processReplacement', async () => {
      const dto: any = { documentId: 'doc-1', requirementId: 'req-1' };
      await controller.processReplacement(dto);
      expect(mockOcrService.processReplacement).toHaveBeenCalledWith(dto);
    });
  });

  describe('processCompositeBatch', () => {
    it('should delegate to ocrService.processCompositeBatch', async () => {
      const dto: any = { transactionId: 'tx-1', s3Key: 'key.pdf' };
      await controller.processCompositeBatch(dto);
      expect(mockOcrService.processCompositeBatch).toHaveBeenCalledWith(dto);
    });
  });

  describe('getStatus', () => {
    it('should delegate to ocrService.getStatus', async () => {
      await controller.getStatus({ documentIds: ['doc-1'] });
      expect(mockOcrService.getStatus).toHaveBeenCalledWith(['doc-1']);
    });
  });

  describe('getFields', () => {
    it('should delegate to ocrService.getFields', async () => {
      await controller.getFields({ documentId: 'doc-1' });
      expect(mockOcrService.getFields).toHaveBeenCalledWith('doc-1');
    });
  });

  describe('updateField', () => {
    it('should delegate to ocrService.updateField', async () => {
      const dto: any = { documentId: 'doc-1', fieldName: 'Title', fieldValue: '123' };
      await controller.updateField(dto);
      expect(mockOcrService.updateField).toHaveBeenCalledWith(dto);
    });
  });

  describe('removeDocumentOcr', () => {
    it('should delegate to ocrService.removeDocumentOcr', async () => {
      await controller.removeDocumentOcr({ documentId: 'doc-1' });
      expect(mockOcrService.removeDocumentOcr).toHaveBeenCalledWith('doc-1');
    });
  });
});
