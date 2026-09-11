import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BedrockService } from '../../../../shared/infrastructure/aws/bedrock.service.js';
import ExtractedFieldEntity from '../../../../shared/infrastructure/database/entities/extracted-field.entity.js';
import RequirementMappingEntity from '../../../../shared/infrastructure/database/entities/requirement-mapping.entity.js';
import RequirementEntity from '../../../../shared/infrastructure/database/entities/requirement.entity.js';
import { ExtractionService } from '../extraction.service.js';

describe('ExtractionService', () => {
  let service: ExtractionService;
  let mockBedrockService: any;
  let mockExtractedFieldRepo: any;
  let mockReqMappingRepo: any;
  let mockReqRepo: any;

  const MOCK_DOC_ID = 'E8C6423E-F36B-1410-8D44-00E1D81F6239';
  const MOCK_SERVICE_ID = '825585DE-714C-41DC-A8A7-7E3513F8F20E';
  const MOCK_REQ_DOAS = '4C5DDBCB-890F-4C4F-B225-D5FDBA8DFE61';
  const MOCK_TARGET_REQ_1 = 'AC5E56D5-53A3-4790-9F14-F31B95F2EC66';
  const MOCK_TARGET_REQ_2 = '6A528C54-7827-48AC-AD78-5E064BEA959D';
  const MOCK_TARGET_REQ_3 = '11111111-2222-3333-4444-555555555555';

  beforeEach(async () => {
    mockBedrockService = {
      extractFields: jest.fn(),
    };

    mockExtractedFieldRepo = {
      create: jest.fn((dto) => dto),
      save: jest.fn((entities) => Promise.resolve(entities)),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn(),
    };

    mockReqMappingRepo = {
      find: jest.fn(),
    };

    mockReqRepo = {
      find: jest.fn(),
      findOne: jest.fn().mockResolvedValue(null),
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
        {
          targetFieldName: 'Title No.',
          targetRequirementId: MOCK_TARGET_REQ_1,
          priority: 1,
          serviceId: MOCK_SERVICE_ID,
        },
        {
          targetFieldName: "Buyer's Name",
          targetRequirementId: MOCK_TARGET_REQ_2,
          priority: 1,
          serviceId: null,
        },
        { targetFieldName: 'Unit No./PBL', targetRequirementId: MOCK_TARGET_REQ_3 },
      ]);

      mockReqRepo.find.mockResolvedValueOnce([
        { id: MOCK_TARGET_REQ_1, isOptional: false, placeholder: 'Certificate title number' },
        { id: MOCK_TARGET_REQ_2, isOptional: false, placeholder: null },
        { id: MOCK_TARGET_REQ_3, isOptional: true },
      ]);

      mockBedrockService.extractFields.mockResolvedValueOnce([
        { field: 'Title No.', value: 'T-98765', confidence: 0.99 },
        { field: "Buyer's Name", value: 'Maria Santos', confidence: 0.95 },
        { field: 'Unit No./PBL', value: null, confidence: 0 },
      ]);

      const result = await service.extractFields(
        'DEED OF ABSOLUTE SALE text...',
        MOCK_REQ_DOAS,
        MOCK_SERVICE_ID,
      );

      expect(result).toHaveLength(3);
      expect(result[0]).toEqual({
        field: 'Title No.',
        value: 'T-98765',
        confidence: 0.99,
        isOptional: false,
        placeholder: 'Certificate title number',
      });
      expect(result[2]).toEqual({
        field: 'Unit No./PBL',
        value: null,
        confidence: 0,
        isOptional: true,
        placeholder: 'Unit No./PBL',
      });

      expect(mockBedrockService.extractFields).toHaveBeenCalledWith(expect.any(String), [
        'Title No.',
        "Buyer's Name",
        'Unit No./PBL',
      ]);
    });

    it('prefers service-specific highest-priority mapping and falls back to field name placeholder', async () => {
      mockReqMappingRepo.find.mockResolvedValueOnce([
        {
          sourceFieldName: 'Owner Name',
          targetFieldName: 'Owner Name',
          targetRequirementId: MOCK_TARGET_REQ_1,
          priority: 2,
          serviceId: null,
        },
        {
          sourceFieldName: 'Owner Name',
          targetFieldName: 'Owner Name',
          targetRequirementId: MOCK_TARGET_REQ_2,
          priority: 1,
          serviceId: MOCK_SERVICE_ID,
        },
        {
          sourceFieldName: 'Owner Name',
          targetFieldName: 'Owner Name',
          targetRequirementId: MOCK_TARGET_REQ_3,
          priority: 5,
          serviceId: MOCK_SERVICE_ID,
        },
      ]);
      mockReqRepo.find.mockResolvedValueOnce([
        { id: MOCK_TARGET_REQ_1, isOptional: false, placeholder: 'Global owner' },
        { id: MOCK_TARGET_REQ_2, isOptional: false, placeholder: 'Service owner' },
        { id: MOCK_TARGET_REQ_3, isOptional: true, placeholder: '   ' },
      ]);
      mockBedrockService.extractFields.mockResolvedValueOnce([
        { field: 'Owner Name', value: 'Juan Dela Cruz', confidence: 0.9 },
      ]);

      const result = await service.extractFields('OWNER NAME', MOCK_REQ_DOAS, MOCK_SERVICE_ID);

      expect(result).toEqual([
        {
          field: 'Owner Name',
          value: 'Juan Dela Cruz',
          confidence: 0.9,
          isOptional: true,
          placeholder: 'Owner Name',
        },
      ]);
    });

    it('should fall back to default requirement fields when no database mappings are configured', async () => {
      mockReqMappingRepo.find.mockResolvedValueOnce([]);
      mockReqRepo.findOne.mockResolvedValueOnce({
        id: MOCK_REQ_DOAS,
        requirementCode: 'TTR-REQ-001',
        name: 'CTC of Original Certificate of Title / Condominium Certificate of Title / Transfer Certificate of Title',
        placeholder: null,
      });
      mockBedrockService.extractFields.mockResolvedValueOnce([
        { field: 'Title No.', value: '123-45678', confidence: 0.98 },
        { field: 'RD Location', value: 'Quezon City', confidence: 0.92 },
      ]);

      const result = await service.extractFields('CERTIFICATE OF TITLE...', MOCK_REQ_DOAS, null);

      expect(mockBedrockService.extractFields).toHaveBeenCalledWith(
        'CERTIFICATE OF TITLE...',
        expect.arrayContaining(['Title No.', 'RD Location']),
      );
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        field: 'Title No.',
        value: '123-45678',
        confidence: 0.98,
        placeholder: 'Title No.',
        isOptional: false,
      });
    });

    it('should return empty array when requirementId or serviceId is invalid GUID', async () => {
      const res1 = await service.extractFields('some text', 'invalid-id', MOCK_SERVICE_ID);
      expect(res1).toEqual([]);

      const res2 = await service.extractFields('some text', MOCK_REQ_DOAS, 'invalid-service');
      expect(res2).toEqual([]);
    });
  });

  describe('saveExtractedFields', () => {
    it('should save mandatory fields even if null, but skip optional fields if null or empty', async () => {
      const fields = [
        { field: 'Title No.', value: 'T-12345', confidence: 0.95, isOptional: false },
        { field: 'Mandatory Missing', value: null, confidence: 0, isOptional: false },
        { field: 'Optional Missing', value: null, confidence: 0, isOptional: true },
        { field: 'Optional Empty', value: '   ', confidence: 0, isOptional: true },
        {
          field: 'Optional Present',
          value: 'Block 5 Lot 2',
          confidence: 0.9,
          isOptional: true,
        },
      ];

      const saved = await service.saveExtractedFields(MOCK_DOC_ID, fields);

      // Only 3 should be saved: Title No., Mandatory Missing, and Optional Present
      expect(saved).toHaveLength(3);
      expect(saved.map((s) => s.field)).toEqual([
        'Title No.',
        'Mandatory Missing',
        'Optional Present',
      ]);
    });

    it('should filter out entries with empty or invalid field', async () => {
      const fields = [
        { field: '', value: 'ignored', confidence: 0 },
        { field: 'Valid Field', value: 'Valid Value', confidence: 0.9 },
        // @ts-ignore
        { field: null, value: 'ignored', confidence: 0 },
      ];

      const saved = await service.saveExtractedFields(MOCK_DOC_ID, fields as any);

      expect(saved).toHaveLength(1);
      expect(saved[0].field).toBe('Valid Field');
      expect(saved[0].value).toBe('Valid Value');
      expect(saved[0].placeholder).toBe('Valid Field');
    });

    it('should return empty array when documentId is an invalid GUID', async () => {
      const saved = await service.saveExtractedFields('invalid-doc', [
        { field: 'Valid Field', value: 'Valid Value', confidence: 0.9 },
      ]);
      expect(saved).toEqual([]);
    });

    it('should soft-delete prior unmodified fields for documentId before saving new ones (clean-before-write idempotency)', async () => {
      const priorField = {
        id: 'f-old-1',
        documentId: MOCK_DOC_ID,
        field: 'Title No.',
        value: 'Old-Value',
        isUserModified: false,
        deletedDate: null,
      };
      mockExtractedFieldRepo.find.mockResolvedValueOnce([priorField]);

      const newFields = [
        { field: 'Title No.', value: 'New-Value', confidence: 0.95, isOptional: false },
      ];

      const saved = await service.saveExtractedFields(MOCK_DOC_ID, newFields);

      // Prior field should have deletedDate set
      expect(priorField.deletedDate).toBeInstanceOf(Date);
      expect(mockExtractedFieldRepo.save).toHaveBeenCalledWith([priorField]);

      // New field should be saved
      expect(saved).toHaveLength(1);
      expect(saved[0].value).toBe('New-Value');
    });
  });

  describe('checkUserModifiedFields', () => {
    it('should return true when user modified fields exist (AC 36-38)', async () => {
      mockExtractedFieldRepo.count.mockResolvedValueOnce(1);
      const hasModified = await service.checkUserModifiedFields(MOCK_DOC_ID);
      expect(hasModified).toBe(true);
    });

    it('should return false when no user modified fields exist', async () => {
      mockExtractedFieldRepo.count.mockResolvedValueOnce(0);
      const hasModified = await service.checkUserModifiedFields(MOCK_DOC_ID);
      expect(hasModified).toBe(false);
    });

    it('should return false early when documentId is invalid GUID', async () => {
      const res = await service.checkUserModifiedFields('invalid-id');
      expect(res).toBe(false);
      expect(mockExtractedFieldRepo.count).not.toHaveBeenCalled();
    });
  });

  describe('deleteFieldsByDocumentId', () => {
    it('should soft delete existing extracted fields (AC 8-9)', async () => {
      const mockFields = [
        { id: 'f-1', documentId: MOCK_DOC_ID, deletedDate: null },
        { id: 'f-2', documentId: MOCK_DOC_ID, deletedDate: null },
      ];
      mockExtractedFieldRepo.find.mockResolvedValueOnce(mockFields);

      await service.deleteFieldsByDocumentId(MOCK_DOC_ID);

      expect(mockExtractedFieldRepo.save).toHaveBeenCalled();
      expect(mockFields[0].deletedDate).toBeInstanceOf(Date);
    });

    it('should return early when documentId is invalid GUID', async () => {
      await service.deleteFieldsByDocumentId('invalid-id');
      expect(mockExtractedFieldRepo.find).not.toHaveBeenCalled();
    });
  });
});
