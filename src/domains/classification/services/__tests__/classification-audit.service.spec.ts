import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import ClassificationAuditEntity from '../../../../shared/infrastructure/database/entities/classification-audit.entity.js';
import { ClassificationAuditService } from '../classification-audit.service.js';

describe('ClassificationAuditService', () => {
  let service: ClassificationAuditService;
  let mockAuditRepo: any;

  beforeEach(async () => {
    mockAuditRepo = {
      create: jest.fn((dto) => ({ id: 'mock-audit-id', ...dto })),
      save: jest.fn((entity) => Promise.resolve(entity)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClassificationAuditService,
        {
          provide: getRepositoryToken(ClassificationAuditEntity),
          useValue: mockAuditRepo,
        },
      ],
    }).compile();

    service = module.get<ClassificationAuditService>(ClassificationAuditService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should log high-confidence classification with HIGH tier and requiresManualReview false', async () => {
    const result = await service.logClassification({
      documentId: 'doc-1',
      transactionId: 'tx-1',
      serviceId: 'svc-1',
      requirementId: 'req-1',
      requirementName: 'Transfer Certificate of Title',
      confidence: 0.95,
      resolutionMethod: 'SLASH_COMPONENT',
      evidenceCategory: 'GOVERNMENT_ID',
      preprocessingApplied: true,
      wasRerouted: false,
    });

    expect(result).toBeDefined();
    expect(mockAuditRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: 'doc-1',
        transactionId: 'tx-1',
        serviceId: 'svc-1',
        requirementId: 'req-1',
        requirementName: 'Transfer Certificate of Title',
        confidence: 0.95,
        confidenceTier: 'HIGH',
        resolutionMethod: 'SLASH_COMPONENT',
        evidenceCategory: 'GOVERNMENT_ID',
        preprocessingApplied: true,
        wasRerouted: false,
        requiresManualReview: false,
      }),
    );
    expect(mockAuditRepo.save).toHaveBeenCalled();
  });

  it('should log medium-confidence classification with MEDIUM tier', async () => {
    await service.logClassification({
      documentId: 'doc-2',
      transactionId: 'tx-1',
      requirementName: 'Tax Declaration',
      confidence: 0.75,
      resolutionMethod: 'SUBSTRING_MATCH',
    });

    expect(mockAuditRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        confidence: 0.75,
        confidenceTier: 'MEDIUM',
        requiresManualReview: false,
      }),
    );
  });

  it('should flag low-confidence classification (< 0.60) for manual review', async () => {
    await service.logClassification({
      documentId: 'doc-3',
      transactionId: 'tx-1',
      requirementName: 'Unknown Doc',
      confidence: 0.45,
      resolutionMethod: 'TOKEN_OVERLAP',
    });

    expect(mockAuditRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        confidence: 0.45,
        confidenceTier: 'LOW',
        requiresManualReview: true,
      }),
    );
  });

  it('should log re-routing telemetry when maxFiles limit is reached', async () => {
    await service.logClassification({
      documentId: 'doc-4',
      transactionId: 'tx-1',
      requirementId: 'req-1',
      requirementName: 'Transfer Certificate of Title',
      confidence: 0.95,
      wasRerouted: true,
      rerouteReason: 'Max files limit (1) reached for requirement',
      requiresManualReview: true,
    });

    expect(mockAuditRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        wasRerouted: true,
        rerouteReason: 'Max files limit (1) reached for requirement',
        requiresManualReview: true,
      }),
    );
  });

  it('should handle repository errors gracefully without throwing', async () => {
    mockAuditRepo.save.mockRejectedValueOnce(new Error('DB connection failure'));

    const result = await service.logClassification({
      documentId: 'doc-5',
      transactionId: 'tx-1',
      requirementName: 'Test',
      confidence: 0.8,
    });

    expect(result).toBeNull();
  });
});
