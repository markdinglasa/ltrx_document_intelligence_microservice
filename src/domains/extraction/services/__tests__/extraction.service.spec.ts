import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BedrockService } from '../../../../shared/infrastructure/aws/bedrock.service.js';
import ExtractedFieldEntity from '../../../../shared/infrastructure/database/entities/extracted-field.entity.js';
import RequirementEntity from '../../../../shared/infrastructure/database/entities/requirement.entity.js';
import RequirementMappingEntity from '../../../../shared/infrastructure/database/entities/requirement-mapping.entity.js';
import { ExtractionService } from '../extraction.service.js';

describe('ExtractionService', () => {
  let service: ExtractionService;
  let mockBedrockService: any;
  let mockExtractedFieldRepo: any;
  let mockReqMappingRepo: any;
  let mockReqRepo: any;

  beforeEach(async () => {
    mockBedrockService = {
      extractFields: jest.fn(),
    };

    mockExtractedFieldRepo = {
      create: jest.fn((dto) => dto),
      save: jest.fn((entities) => Promise.resolve(entities)),
      find: jest.fn(),
      count: jest.fn(),
    };

    mockReqMappingRepo = {
      find: jest.fn(),
    };

    mockReqRepo = {
      find: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ExtractionService,
        { provide: BedrockService, useValue: mockBedrockService },
        { provide: getRepositoryToken(ExtractedFieldEntity), useValue: mockExtractedFieldRepo },
        { provide: getRepositoryToken(RequirementMappingEntity), useValue: mockReqMappingRepo },
        { provide: getRepositoryToken(RequirementEntity), useValue: mockReqRepo },
      ],
    }).compile();

    service = module.get<ExtractionService>(ExtractionService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('extractFields', () => {
    it('should query target field names, resolve isOptional from target requirements and call Bedrock', async () => {
      mockReqMappingRepo.find.mockResolvedValueOnce([
        { targetFieldName: 'Title No.', targetRequirementId: 'req-target-1' },
        { targetFieldName: "Buyer's Name", targetRequirementId: 'req-target-2' },
        { targetFieldName: 'Unit No./PBL', targetRequirementId: 'req-target-3' },
      ]);

      mockReqRepo.find.mockResolvedValueOnce([
        { id: 'req-target-1', isOptional: false },
        { id: 'req-target-2', isOptional: false },
        { id: 'req-target-3', isOptional: true },
      ]);

      mockBedrockService.extractFields.mockResolvedValueOnce([
        { fieldName: 'Title No.', value: 'T-98765', confidence: 0.99 },
        { fieldName: "Buyer's Name", value: 'Maria Santos', confidence: 0.95 },
        { fieldName: 'Unit No./PBL', value: null, confidence: 0 },
      ]);

      const result = await service.extractFields(
        'DEED OF ABSOLUTE SALE text...',
        'req-deed-of-sale',
        'srv-title-transfer',
      );

      expect(result).toHaveLength(3);
      expect(result[0]).toEqual({ fieldName: 'Title No.', value: 'T-98765', confidence: 0.99, isOptional: false });
      expect(result[2]).toEqual({ fieldName: 'Unit No./PBL', value: null, confidence: 0, isOptional: true });

      expect(mockBedrockService.extractFields).toHaveBeenCalledWith(
        expect.any(String),
        ['Title No.', "Buyer's Name", 'Unit No./PBL'],
      );
    });
  });

  describe('saveExtractedFields', () => {
    it('should save mandatory fields even if null, but skip optional fields if null or empty', async () => {
      const fields = [
        { fieldName: 'Title No.', value: 'T-12345', confidence: 0.95, isOptional: false },
        { fieldName: 'Mandatory Missing', value: null, confidence: 0, isOptional: false },
        { fieldName: 'Optional Missing', value: null, confidence: 0, isOptional: true },
        { fieldName: 'Optional Empty', value: '   ', confidence: 0, isOptional: true },
        { fieldName: 'Optional Present', value: 'Block 5 Lot 2', confidence: 0.9, isOptional: true },
      ];

      const saved = await service.saveExtractedFields('doc-100', fields);

      // Only 3 should be saved: Title No., Mandatory Missing, and Optional Present
      expect(saved).toHaveLength(3);
      expect(saved.map((s) => s.fieldName)).toEqual([
        'Title No.',
        'Mandatory Missing',
        'Optional Present',
      ]);
    });

    it('should filter out entries with empty or invalid fieldName', async () => {
      const fields = [
        { fieldName: '', value: 'ignored', confidence: 0 },
        { fieldName: 'Valid Field', value: 'Valid Value', confidence: 0.9 },
        // @ts-ignore
        { fieldName: null, value: 'ignored', confidence: 0 },
      ];

      const saved = await service.saveExtractedFields('doc-100', fields as any);

      expect(saved).toHaveLength(1);
      expect(saved[0].fieldName).toBe('Valid Field');
      expect(saved[0].fieldValue).toBe('Valid Value');
    });
  });

  describe('checkUserModifiedFields', () => {
    it('should return true when user modified fields exist (AC 36-38)', async () => {
      mockExtractedFieldRepo.count.mockResolvedValueOnce(1);
      const hasModified = await service.checkUserModifiedFields('doc-100');
      expect(hasModified).toBe(true);
    });

    it('should return false when no user modified fields exist', async () => {
      mockExtractedFieldRepo.count.mockResolvedValueOnce(0);
      const hasModified = await service.checkUserModifiedFields('doc-100');
      expect(hasModified).toBe(false);
    });
  });

  describe('deleteFieldsByDocumentId', () => {
    it('should soft delete existing extracted fields (AC 8-9)', async () => {
      const mockFields = [
        { id: 'f-1', documentId: 'doc-100', deletedDate: null },
        { id: 'f-2', documentId: 'doc-100', deletedDate: null },
      ];
      mockExtractedFieldRepo.find.mockResolvedValueOnce(mockFields);

      await service.deleteFieldsByDocumentId('doc-100');

      expect(mockExtractedFieldRepo.save).toHaveBeenCalled();
      expect(mockFields[0].deletedDate).toBeInstanceOf(Date);
    });
  });
});
