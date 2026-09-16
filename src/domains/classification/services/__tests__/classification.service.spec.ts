import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BedrockService } from '../../../../shared/infrastructure/aws/bedrock.service.js';
import RequirementMappingEntity from '../../../../shared/infrastructure/database/entities/requirement-mapping.entity.js';
import RequirementEntity from '../../../../shared/infrastructure/database/entities/requirement.entity.js';
import ServiceChecklistEntity from '../../../../shared/infrastructure/database/entities/service-checklist.entity.js';
import { ClassificationService } from '../classification.service.js';

describe('ClassificationService', () => {
  let service: ClassificationService;
  let mockBedrockService: any;
  let mockReqMappingRepo: any;
  let mockReqRepo: any;
  let mockServiceChecklistRepo: any;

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

    mockServiceChecklistRepo = {
      find: jest.fn().mockResolvedValue([]),
    };

    mockReqMappingRepo = {
      find: jest.fn().mockResolvedValue([]),
    };

    mockReqRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClassificationService,
        { provide: BedrockService, useValue: mockBedrockService },
        { provide: getRepositoryToken(RequirementMappingEntity), useValue: mockReqMappingRepo },
        { provide: getRepositoryToken(RequirementEntity), useValue: mockReqRepo },
        { provide: getRepositoryToken(ServiceChecklistEntity), useValue: mockServiceChecklistRepo },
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
    it('does not assign a requirement to the unreadable scan fixture', async () => {
      mockServiceChecklistRepo.find.mockResolvedValueOnce([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_RECEIPT,
            requirementCode: 'RPT',
            name: 'Latest Real Property Tax Receipts',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);
      mockBedrockService.classifyDocument.mockResolvedValueOnce({
        requirementName: 'Latest Real Property Tax Receipts',
        confidence: 1,
      });

      const result = await service.classifyDocument(
        '[NEGATIVE TEST FILE - SIMULATED UNREADABLE SCAN]\n01101001\n01110010\n00100000\n01110100\n01101000\n01101001',
        MOCK_SERVICE_ID,
        { ocrConfidence: 89.78 },
      );

      expect(result?.requirementId).toBeNull();
      expect(result?.requiresManualReview).toBe(true);
      expect(result?.confidenceTier).toBe('LOW');
      expect(result?.reviewReason).toContain('LOW_OCR_QUALITY');
    });

    it('does not assign a requirement when OCR has insufficient evidence for the model suggestion', async () => {
      mockServiceChecklistRepo.find.mockResolvedValueOnce([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_RECEIPT,
            requirementCode: 'RPT',
            name: 'Latest Real Property Tax Receipts',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);
      mockBedrockService.classifyDocument.mockResolvedValueOnce({
        requirementName: 'Latest Real Property Tax Receipts',
        confidence: 0.99,
      });

      const result = await service.classifyDocument(
        'This text contains no document identifiers or requirement terms.',
        MOCK_SERVICE_ID,
        { ocrConfidence: 95 },
      );

      expect(result?.requirementId).toBeNull();
      expect(result?.requiresManualReview).toBe(true);
      expect(result?.reviewReason).toContain('WEAK_ID_EVIDENCE');
    });

    it('accepts a readable UMID as a government-ID requirement even when the requirement label is absent from OCR', async () => {
      const buyerIdRequirement = '6045E1E9-D39D-42BD-B2F8-E9BC482F6D17';
      mockServiceChecklistRepo.find.mockResolvedValueOnce([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: buyerIdRequirement,
            name: '2 Valid Government Issued-ID with 3 original specimen signatures of Buyer',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);
      mockBedrockService.classifyDocument.mockResolvedValueOnce({
        requirementName: '2 Valid Government Issued-ID with 3 original specimen signatures of Buyer',
        confidence: 0.94,
      });

      const result = await service.classifyDocument(
        'REPUBLIC OF THE PHILIPPINES\nUnified Multi-Purpose ID\nUMID\nCRN-0111-0348138-9\nLYDIA CALIPUSAN',
        MOCK_SERVICE_ID,
        { ocrConfidence: 93, applicantName: 'Lydia Calipusan' },
      );

      expect(result).toEqual(
        expect.objectContaining({
          requirementId: buyerIdRequirement,
          requiresManualReview: false,
          evidenceScore: expect.any(Number),
        }),
      );
      expect(result?.evidenceScore).toBeGreaterThanOrEqual(0.5);
    });

    it('keeps a government ID in manual review when Buyer and Seller ID requirements exist but the holder does not match the selected party', async () => {
      const buyerIdRequirement = '6045E1E9-D39D-42BD-B2F8-E9BC482F6D17';
      const sellerIdRequirement = 'B26AE45C-F39D-42BD-B2F8-E9BC482F6D18';
      mockServiceChecklistRepo.find.mockResolvedValueOnce([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: buyerIdRequirement,
            name: 'Valid Government Issued ID of Buyer',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: sellerIdRequirement,
            name: 'Valid Government Issued ID of Seller',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);
      mockBedrockService.classifyDocument.mockResolvedValueOnce({
        requirementName: 'Valid Government Issued ID of Buyer',
        confidence: 0.96,
      });

      const result = await service.classifyDocument(
        'SOCIAL SECURITY SYSTEM\nMARIA SANTOS\nSSS ID 33-9883994-8',
        MOCK_SERVICE_ID,
        { ocrConfidence: 95, applicantName: 'Juan Dela Cruz' },
      );

      expect(result).toEqual(
        expect.objectContaining({
          requirementId: null,
          requiresManualReview: true,
          reviewReason: expect.stringContaining('PARTY_IDENTITY_UNVERIFIED'),
        }),
      );
    });

    it('should fetch candidates from ServiceChecklistEntity with prompt guidelines and classify text', async () => {
      mockServiceChecklistRepo.find.mockResolvedValueOnce([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_ID_1,
            requirementCode: 'TTR-REQ-003',
            name: 'Deed of Absolute Sale (notarized)',
            type: 'DOCUMENT',
            isActive: true,
            classificationPrompt: 'Custom prompt for Deed of Sale',
          },
        },
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_ID_2,
            requirementCode: 'TTR-REQ-001',
            name: 'Transfer Certificate of Title',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);

      mockBedrockService.classifyDocument.mockResolvedValueOnce({
        requirementName: 'Deed of Absolute Sale (notarized)',
        confidence: 0.96,
      });

      const result = await service.classifyDocument(
        'KNOW ALL MEN BY THESE PRESENTS: Deed of Absolute Sale...',
        MOCK_SERVICE_ID,
      );

      expect(result).toEqual({
        requirementId: MOCK_REQ_ID_1,
        requirementName: 'Deed of Absolute Sale (notarized)',
        confidence: 0.96,
        confidenceTier: 'HIGH',
        resolutionMethod: 'EXACT_MATCH',
        requiresManualReview: false,
        reviewReason: '',
        qualityScore: 1,
        evidenceScore: 0.75,
        evidenceCategory: 'REQUIREMENT_TEXT',
      });

      expect(mockBedrockService.classifyDocument).toHaveBeenCalledWith(
        expect.any(String),
        expect.arrayContaining([
          expect.objectContaining({
            id: MOCK_REQ_ID_1,
            name: 'Deed of Absolute Sale (notarized)',
            prompt: 'Custom prompt for Deed of Sale',
          }),
          expect.objectContaining({
            id: MOCK_REQ_ID_2,
            name: 'Transfer Certificate of Title',
            prompt: expect.stringContaining('Land Registration Authority'),
          }),
        ]),
        undefined,
      );
    });

    it.each([
      ['UMID', 'Unified Multi-Purpose ID'],
      ['SSS', 'Social Security System'],
      ['GSIS', 'GSIS ID'],
      ['PhilHealth', 'PhilHealth ID'],
      ['PhilSys', 'Philippine Identification Card'],
      ['National ID', 'National ID'],
      ['driver license', "Driver's License"],
      ['passport', 'Passport'],
      ['PRC', 'Professional Regulation Commission'],
      ['postal', 'Postal ID'],
      ['voter', 'Voter ID'],
      ['TIN', 'TIN ID'],
    ])('accepts %s issuer evidence for a generic government-ID requirement', async (_family, cue) => {
      mockServiceChecklistRepo.find.mockResolvedValueOnce([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_ID_1,
            name: 'Valid Government Issued ID',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);
      mockBedrockService.classifyDocument.mockResolvedValueOnce({
        requirementName: 'Valid Government Issued ID',
        confidence: 0.94,
      });

      const result = await service.classifyDocument(
        `REPUBLIC OF THE PHILIPPINES\\n${cue}\\nCARD HOLDER NAME`,
        MOCK_SERVICE_ID,
        { ocrConfidence: 95 },
      );

      expect(result).toEqual(
        expect.objectContaining({
          requirementId: MOCK_REQ_ID_1,
          requiresManualReview: false,
          evidenceCategory: 'GOVERNMENT_ID',
        }),
      );
    });

    it('always routes a Seller government-ID requirement to manual review without a seller authority source', async () => {
      mockServiceChecklistRepo.find.mockResolvedValueOnce([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_ID_1,
            name: 'Valid Government Issued ID of Seller',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);
      mockBedrockService.classifyDocument.mockResolvedValueOnce({
        requirementName: 'Valid Government Issued ID of Seller',
        confidence: 0.98,
      });

      const result = await service.classifyDocument(
        'SOCIAL SECURITY SYSTEM\\nMARIA SANTOS\\nSSS ID 33-9883994-8',
        MOCK_SERVICE_ID,
        { ocrConfidence: 95, sellerName: 'Maria Santos' },
      );

      expect(result).toEqual(
        expect.objectContaining({
          requirementId: null,
          requiresManualReview: true,
          reviewReason: 'PARTY_IDENTITY_UNVERIFIED',
        }),
      );
    });

    it('should pass classification context (buyer and seller names) to Bedrock', async () => {
      const mockBuyerId = '6045E1E9-D39D-42BD-B2F8-E9BC482F6D17';
      mockServiceChecklistRepo.find.mockResolvedValueOnce([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: mockBuyerId,
            requirementCode: 'TTR-REQ-013',
            name: '2 Valid Government Issued-ID with 3 original specimen signatures of Buyer',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);

      mockBedrockService.classifyDocument.mockResolvedValueOnce({
        requirementName: '2 Valid Government Issued-ID with 3 original specimen signatures of Buyer',
        confidence: 0.98,
      });

      const context = { buyerName: 'Juan Dela Cruz', sellerName: 'Maria Santos' };
      const result = await service.classifyDocument(
        '2 Valid Government Issued-ID with 3 original specimen signatures of Buyer: Juan Dela Cruz',
        MOCK_SERVICE_ID,
        context,
      );

      expect(result?.requirementId).toBe(mockBuyerId);
      expect(mockBedrockService.classifyDocument).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        context,
      );
    });

    it('should fallback to RequirementMappingEntity if ServiceChecklist is empty', async () => {
      mockServiceChecklistRepo.find.mockResolvedValueOnce([]);
      mockReqMappingRepo.find.mockResolvedValueOnce([
        { sourceRequirementId: MOCK_REQ_ID_1, serviceId: MOCK_SERVICE_ID },
      ]);
      mockReqRepo.findOne.mockResolvedValueOnce({
        id: MOCK_REQ_ID_1,
        name: 'Deed of Absolute Sale',
        type: 'DOCUMENT',
        isActive: true,
      });

      mockBedrockService.classifyDocument.mockResolvedValueOnce({
        requirementName: 'Deed of Absolute Sale',
        confidence: 0.95,
      });

      const result = await service.classifyDocument(
        'This document is a Deed of Absolute Sale signed by the parties.',
        MOCK_SERVICE_ID,
      );
      expect(result?.requirementId).toBe(MOCK_REQ_ID_1);
    });

    it('should fallback to all active DOCUMENT requirements if checklist and mappings are empty', async () => {
      mockServiceChecklistRepo.find.mockResolvedValueOnce([]);
      mockReqMappingRepo.find.mockResolvedValueOnce([]);
      mockReqRepo.find.mockResolvedValueOnce([
        {
          id: MOCK_REQ_ID_1,
          name: 'Deed of Absolute Sale',
          type: 'DOCUMENT',
          isActive: true,
        },
      ]);

      mockBedrockService.classifyDocument.mockResolvedValueOnce({
        requirementName: 'Deed of Absolute Sale',
        confidence: 0.95,
      });

      const result = await service.classifyDocument(
        'This document is a Deed of Absolute Sale signed by the parties.',
        MOCK_SERVICE_ID,
      );
      expect(result?.requirementId).toBe(MOCK_REQ_ID_1);
    });

    it('should return null when no requirements exist at all', async () => {
      mockServiceChecklistRepo.find.mockResolvedValueOnce([]);
      mockReqMappingRepo.find.mockResolvedValueOnce([]);
      mockReqRepo.find.mockResolvedValueOnce([]);

      const result = await service.classifyDocument('Some text', 'A0000000-0000-0000-0000-000000000000');
      expect(result).toBeNull();
    });

    it('should return null early when serviceId is an invalid GUID', async () => {
      const result = await service.classifyDocument('Some text', 'invalid-guid');
      expect(result).toBeNull();
      expect(mockServiceChecklistRepo.find).not.toHaveBeenCalled();
      expect(mockReqMappingRepo.find).not.toHaveBeenCalled();
    });
  });

  describe('classifyMultiPageDocument', () => {
    it('should use Bedrock multi-page classification and group pages into unified document', async () => {
      mockServiceChecklistRepo.find.mockResolvedValueOnce([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_DOAS,
            requirementCode: 'TTR-REQ-003',
            name: 'Deed of Absolute Sale',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_RECEIPT,
            requirementCode: 'TTR-REQ-015',
            name: 'Official Receipt',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);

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
      expect(groups[0]).toEqual(expect.objectContaining({
        requirementId: MOCK_REQ_DOAS,
        requirementName: 'Deed of Absolute Sale',
        pages: [1, 2],
        confidence: 0.96,
        confidenceTier: 'HIGH',
        resolutionMethod: 'EXACT_MATCH',
        requiresManualReview: false,
      }));
      expect(groups[1]).toEqual(expect.objectContaining({
        requirementId: MOCK_REQ_RECEIPT,
        requirementName: 'Official Receipt',
        pages: [3],
        confidence: 0.91,
        confidenceTier: 'HIGH',
        resolutionMethod: 'EXACT_MATCH',
        requiresManualReview: false,
      }));
    });

    it('should consolidate multiple groups of the same requirement into one multi-page group', async () => {
      mockServiceChecklistRepo.find.mockResolvedValueOnce([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_DOAS,
            requirementCode: 'TTR-REQ-003',
            name: 'Deed of Absolute Sale',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);

      // Bedrock returned 2 separate groups for the same requirement
      mockBedrockService.classifyMultiPageDocument.mockResolvedValueOnce([
        { requirementName: 'Deed of Absolute Sale', pages: [1], confidence: 0.95 },
        { requirementName: 'Deed of Absolute Sale', pages: [2], confidence: 0.92 },
      ]);

      const pageTexts = [
        { pageNumber: 1, text: 'Deed of Absolute Sale page 1' },
        { pageNumber: 2, text: 'Deed of Absolute Sale continuation page 2' },
      ];

      const groups = await service.classifyMultiPageDocument(pageTexts, MOCK_SERVICE_ID);

      // Must be consolidated into 1 group with pages: [1, 2]
      expect(groups).toHaveLength(1);
      expect(groups[0].requirementId).toBe(MOCK_REQ_DOAS);
      expect(groups[0].requirementName).toBe('Deed of Absolute Sale');
      expect(groups[0].pages).toEqual([1, 2]);
    });

    it('should keep noncontiguous groups of the same requirement separate', async () => {
      mockServiceChecklistRepo.find.mockResolvedValueOnce([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_DOAS,
            requirementCode: 'TTR-REQ-003',
            name: 'Deed of Absolute Sale',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_RECEIPT,
            requirementCode: 'TTR-REQ-015',
            name: 'Official Receipt',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);
      mockBedrockService.classifyMultiPageDocument.mockResolvedValueOnce([
        { requirementName: 'Deed of Absolute Sale', pages: [1], confidence: 0.95 },
        { requirementName: 'Official Receipt', pages: [2], confidence: 0.92 },
        { requirementName: 'Deed of Absolute Sale', pages: [3], confidence: 0.94 },
      ]);

      const groups = await service.classifyMultiPageDocument(
        [
          { pageNumber: 1, text: 'Deed of Absolute Sale' },
          { pageNumber: 2, text: 'Official Receipt' },
          { pageNumber: 3, text: 'Deed of Absolute Sale continuation' },
        ],
        MOCK_SERVICE_ID,
      );

      expect(groups.map((group) => group.requirementId)).toEqual([
        MOCK_REQ_DOAS,
        MOCK_REQ_RECEIPT,
        MOCK_REQ_DOAS,
      ]);
      expect(groups.map((group) => group.pages)).toEqual([[1], [2], [3]]);
    });

    it('should fallback to continuation heuristics when page 2 acknowledgment is unclassified', async () => {
      mockServiceChecklistRepo.find.mockResolvedValue([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_DOAS,
            requirementCode: 'TTR-REQ-003',
            name: 'Deed of Absolute Sale',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);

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

    it('does not retry page-by-page after a deterministic Bedrock validation error', async () => {
      mockServiceChecklistRepo.find.mockResolvedValueOnce([
        {
          serviceId: MOCK_SERVICE_ID,
          requirement: {
            id: MOCK_REQ_DOAS,
            requirementCode: 'TTR-REQ-003',
            name: 'Deed of Absolute Sale',
            type: 'DOCUMENT',
            isActive: true,
          },
        },
      ]);
      const validationError = Object.assign(new Error('Malformed input request'), {
        name: 'ValidationException',
        $metadata: { httpStatusCode: 400 },
      });
      mockBedrockService.classifyMultiPageDocument.mockRejectedValueOnce(validationError);

      const pageTexts = [
        { pageNumber: 1, text: 'DEED OF ABSOLUTE SALE' },
        { pageNumber: 2, text: 'ACKNOWLEDGMENT' },
      ];

      await expect(
        service.classifyMultiPageDocument(pageTexts, MOCK_SERVICE_ID),
      ).rejects.toBe(validationError);
      expect(mockBedrockService.classifyDocument).not.toHaveBeenCalled();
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

  describe('resolveRequirement', () => {
    const titleReqId = '11111111-1111-1111-1111-111111111111';
    const doasReqId = '22222222-2222-2222-2222-222222222222';
    const spaReqId = '33333333-3333-3333-3333-333333333333';

    const candidates = [
      {
        id: titleReqId,
        name: 'CTC of Original Certificate of Title / Condominium Certificate of Title / Transfer Certificate of Title',
        code: 'TTR-REQ-001',
      },
      {
        id: doasReqId,
        name: 'Deed of Absolute Sale (notarized) (consularized/apostilled if executed abroad)',
        code: 'TTR-REQ-003',
      },
      {
        id: spaReqId,
        name: 'Special Power of Attorney issued to LandTrax Tech Solutions',
        code: 'TTR-REQ-002',
      },
    ];

    const nameToIdMap = new Map<string, string>([
      [candidates[0].name, titleReqId],
      [candidates[0].name.toLowerCase(), titleReqId],
      [candidates[1].name, doasReqId],
      [candidates[1].name.toLowerCase(), doasReqId],
      [candidates[2].name, spaReqId],
      [candidates[2].name.toLowerCase(), spaReqId],
    ]);

    it('should resolve a slash-separated variant like "Transfer Certificate of Title"', () => {
      const res = service.resolveRequirement('Transfer Certificate of Title', nameToIdMap, candidates);
      expect(res.id).toBe(titleReqId);
      expect(res.method).toBe('SLASH_COMPONENT');
    });

    it('should resolve acronyms like "DOAS" via alias matching', () => {
      const res = service.resolveRequirement('DOAS', nameToIdMap, candidates);
      expect(res.id).toBe(doasReqId);
      expect(res.method).toBe('ALIAS_MATCH');
    });

    it('should resolve abbreviations like "SPA" via alias matching', () => {
      const res = service.resolveRequirement('SPA', nameToIdMap, candidates);
      expect(res.id).toBe(spaReqId);
      expect(res.method).toBe('ALIAS_MATCH');
    });

    it('should resolve word-reordered names like "Notarized Deed of Absolute Sale" via token overlap', () => {
      const res = service.resolveRequirement('Notarized Deed of Absolute Sale', nameToIdMap, candidates);
      expect(res.id).toBe(doasReqId);
      expect(res.id).not.toBeNull();
    });

    it('should return UNRESOLVED when no match is found', () => {
      const res = service.resolveRequirement('Random Unrelated Document', nameToIdMap, candidates);
      expect(res.id).toBeNull();
      expect(res.method).toBe('UNRESOLVED');
    });

    it('should not resolve an internal-looking requirement code', () => {
      const res = service.resolveRequirement('TTR-REQ-003', nameToIdMap, candidates);
      expect(res.id).toBeNull();
      expect(res.method).toBe('UNRESOLVED');
    });

    it('should resolve punctuation and whitespace variants by normalized name', () => {
      const res = service.resolveRequirement(
        '  deed-of-absolute-sale   (NOTARIZED) (CONSULARIZED/APOSTILLED IF EXECUTED ABROAD)  ',
        nameToIdMap,
        candidates,
      );
      expect(res.id).toBe(doasReqId);
      expect(res.method).toBe('EXACT_MATCH');
    });

    it('should treat duplicate normalized names as ambiguous', () => {
      const duplicateName = 'Transfer Certificate of Title';
      const duplicateCandidates = [
        { id: titleReqId, name: duplicateName },
        { id: doasReqId, name: 'transfer certificate-of-title' },
      ];
      const ambiguous = new Set(['transfer certificate of title']);
      const res = service.resolveRequirement(
        duplicateName,
        new Map(),
        duplicateCandidates,
        ambiguous,
      );
      expect(res).toEqual({ id: null, method: 'UNRESOLVED' });
    });
  });
});
