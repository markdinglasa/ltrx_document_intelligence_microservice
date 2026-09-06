import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BedrockService } from '../../../../shared/infrastructure/aws/bedrock.service.js';
import RequirementMappingEntity from '../../../../shared/infrastructure/database/entities/requirement-mapping.entity.js';
import RequirementEntity from '../../../../shared/infrastructure/database/entities/requirement.entity.js';
import { ClassificationService } from '../classification.service.js';

describe('ClassificationService', () => {
  let service: ClassificationService;
  let mockBedrockService: any;
  let mockReqMappingRepo: any;
  let mockReqRepo: any;

  const MOCK_SERVICE_ID = '825585DE-714C-41DC-A8A7-7E3513F8F20E';
  const MOCK_REQ_ID_1 = 'AC5E56D5-53A3-4790-9F14-F31B95F2EC66';
  const MOCK_REQ_ID_2 = '6A528C54-7827-48AC-AD78-5E064BEA959D';
  const MOCK_REQ_DOAS = '4C5DDBCB-890F-4C4F-B225-D5FDBA8DFE61';
  const MOCK_REQ_RECEIPT = 'E8C6423E-F36B-1410-8D44-00E1D81F6239';

  beforeEach(async () => {
    mockBedrockService = {
      classifyDocument: jest.fn(),
      classifyMultiPageDocument: jest.fn(),
    };

    mockReqMappingRepo = {
      find: jest.fn(),
    };

    mockReqRepo = {
      findOne: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClassificationService,
        { provide: BedrockService, useValue: mockBedrockService },
        { provide: getRepositoryToken(RequirementMappingEntity), useValue: mockReqMappingRepo },
        { provide: getRepositoryToken(RequirementEntity), useValue: mockReqRepo },
      ],
    }).compile();

    service = module.get<ClassificationService>(ClassificationService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('classifyDocument', () => {
    it('should dynamically fetch mappings and classify text using Bedrock', async () => {
      mockReqMappingRepo.find.mockResolvedValueOnce([
        { sourceRequirementId: MOCK_REQ_ID_1, serviceId: MOCK_SERVICE_ID },
        { sourceRequirementId: MOCK_REQ_ID_2, serviceId: MOCK_SERVICE_ID },
      ]);

      mockReqRepo.findOne
        .mockResolvedValueOnce({ id: MOCK_REQ_ID_1, name: 'Deed of Absolute Sale' })
        .mockResolvedValueOnce({ id: MOCK_REQ_ID_2, name: 'Transfer Certificate of Title' });

      mockBedrockService.classifyDocument.mockResolvedValueOnce({
        requirementName: 'Deed of Absolute Sale',
        confidence: 0.96,
      });

      const result = await service.classifyDocument(
        'KNOW ALL MEN BY THESE PRESENTS: Deed of Absolute Sale...',
        MOCK_SERVICE_ID,
      );

      expect(result).toEqual({
        requirementId: MOCK_REQ_ID_1,
        requirementName: 'Deed of Absolute Sale',
        confidence: 0.96,
      });

      expect(mockBedrockService.classifyDocument).toHaveBeenCalledWith(
        expect.any(String),
        ['Deed of Absolute Sale', 'Transfer Certificate of Title'],
      );
    });

    it('should return null when no mappings found for the service', async () => {
      mockReqMappingRepo.find.mockResolvedValueOnce([]);

      const result = await service.classifyDocument('Some text', 'A0000000-0000-0000-0000-000000000000');
      expect(result).toBeNull();
    });

    it('should return null early when serviceId is an invalid GUID', async () => {
      const result = await service.classifyDocument('Some text', 'invalid-guid');
      expect(result).toBeNull();
      expect(mockReqMappingRepo.find).not.toHaveBeenCalled();
    });
  });

  describe('classifyMultiPageDocument', () => {
    it('should use Bedrock multi-page classification and group pages into unified document', async () => {
      mockReqMappingRepo.find.mockResolvedValue([
        { sourceRequirementId: MOCK_REQ_DOAS, serviceId: MOCK_SERVICE_ID },
        { sourceRequirementId: MOCK_REQ_RECEIPT, serviceId: MOCK_SERVICE_ID },
      ]);

      mockReqRepo.findOne
        .mockResolvedValueOnce({ id: MOCK_REQ_DOAS, name: 'Deed of Absolute Sale' })
        .mockResolvedValueOnce({ id: MOCK_REQ_RECEIPT, name: 'Official Receipt' });

      mockBedrockService.classifyMultiPageDocument.mockResolvedValueOnce([
        { requirementName: 'Deed of Absolute Sale', pages: [1, 2], confidence: 0.96 },
        { requirementName: 'Official Receipt', pages: [3], confidence: 0.91 },
      ]);

      const pageTexts = [
        { pageNumber: 1, text: 'DEED OF ABSOLUTE SALE page 1' },
        { pageNumber: 2, text: 'ACKNOWLEDGMENT Page 2' },
        { pageNumber: 3, text: 'OFFICIAL RECEIPT page 3' },
      ];

      const groups = await service.classifyMultiPageDocument(pageTexts, MOCK_SERVICE_ID);

      expect(groups).toHaveLength(2);
      expect(groups[0]).toEqual({
        requirementId: MOCK_REQ_DOAS,
        requirementName: 'Deed of Absolute Sale',
        pages: [1, 2],
        confidence: 0.96,
      });
      expect(groups[1]).toEqual({
        requirementId: MOCK_REQ_RECEIPT,
        requirementName: 'Official Receipt',
        pages: [3],
        confidence: 0.91,
      });
    });

    it('should consolidate multiple groups of the same requirement into one multi-page group', async () => {
      mockReqMappingRepo.find.mockResolvedValue([
        { sourceRequirementId: MOCK_REQ_DOAS, serviceId: MOCK_SERVICE_ID },
      ]);

      mockReqRepo.findOne.mockResolvedValue({ id: MOCK_REQ_DOAS, name: 'Deed of Absolute Sale' });

      // Bedrock returned 2 separate groups for the same requirement
      mockBedrockService.classifyMultiPageDocument.mockResolvedValueOnce([
        { requirementName: 'Deed of Absolute Sale', pages: [1], confidence: 0.95 },
        { requirementName: 'Deed of Absolute Sale', pages: [2], confidence: 0.92 },
      ]);

      const pageTexts = [
        { pageNumber: 1, text: 'Page 1' },
        { pageNumber: 2, text: 'Page 2' },
      ];

      const groups = await service.classifyMultiPageDocument(pageTexts, MOCK_SERVICE_ID);

      // Must be consolidated into 1 group with pages: [1, 2]
      expect(groups).toHaveLength(1);
      expect(groups[0].requirementId).toBe(MOCK_REQ_DOAS);
      expect(groups[0].requirementName).toBe('Deed of Absolute Sale');
      expect(groups[0].pages).toEqual([1, 2]);
    });

    it('should fallback to continuation heuristics when page 2 acknowledgment is unclassified', async () => {
      mockReqMappingRepo.find.mockResolvedValue([
        { sourceRequirementId: MOCK_REQ_DOAS, serviceId: MOCK_SERVICE_ID },
      ]);

      mockReqRepo.findOne.mockResolvedValue({ id: MOCK_REQ_DOAS, name: 'Deed of Absolute Sale' });

      // Bedrock multi-page returns empty, triggering fallback
      mockBedrockService.classifyMultiPageDocument.mockResolvedValueOnce([]);

      // Page-by-page classification: page 1 = Deed of Sale, page 2 = null (unclassified)
      mockBedrockService.classifyDocument
        .mockResolvedValueOnce({ requirementName: 'Deed of Absolute Sale', confidence: 0.95 })
        .mockResolvedValueOnce(null);

      const pageTexts = [
        { pageNumber: 1, text: 'DEED OF ABSOLUTE SALE: Vendor and Vendee agree...' },
        {
          pageNumber: 2,
          text: 'IN WITNESS WHEREOF... BEFORE ME, A NOTARY PUBLIC... ACKNOWLEDGMENT Doc. No. 123',
        },
      ];

      const groups = await service.classifyMultiPageDocument(pageTexts, MOCK_SERVICE_ID);

      // Page 2 should be absorbed into Deed of Absolute Sale
      expect(groups).toHaveLength(1);
      expect(groups[0].requirementId).toBe(MOCK_REQ_DOAS);
      expect(groups[0].requirementName).toBe('Deed of Absolute Sale');
      expect(groups[0].pages).toEqual([1, 2]);
    });
  });

  describe('isContinuationPage', () => {
    it('should identify notarial and signature continuation text', () => {
      expect(service.isContinuationPage('ACKNOWLEDGMENT\nBEFORE ME, a Notary Public')).toBe(true);
      expect(service.isContinuationPage('IN WITNESS WHEREOF, the parties have signed')).toBe(true);
      expect(service.isContinuationPage('Doc. No. 45; Page No. 10; Book No. 2; Series of 2026')).toBe(true);
      expect(service.isContinuationPage('random document text')).toBe(false);
    });
  });
});
