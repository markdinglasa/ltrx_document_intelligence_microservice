import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { OCRFailureReason } from '../../../../shared/common/ocr-enums.js';
import DocumentEntity from '../../../../shared/infrastructure/database/entities/document.entity.js';
import RequirementEntity from '../../../../shared/infrastructure/database/entities/requirement.entity.js';
import RequirementMappingEntity from '../../../../shared/infrastructure/database/entities/requirement-mapping.entity.js';
import { ValidationService } from '../validation.service.js';

describe('ValidationService', () => {
  let service: ValidationService;
  let mockDocRepo: any;
  let mockReqRepo: any;
  let mockReqMapRepo: any;

  beforeEach(async () => {
    mockDocRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    };

    mockReqRepo = {
      findOne: jest.fn(),
    };

    mockReqMapRepo = {
      findOne: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ValidationService,
        { provide: getRepositoryToken(DocumentEntity), useValue: mockDocRepo },
        { provide: getRepositoryToken(RequirementEntity), useValue: mockReqRepo },
        { provide: getRepositoryToken(RequirementMappingEntity), useValue: mockReqMapRepo },
      ],
    }).compile();

    service = module.get<ValidationService>(ValidationService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  const MOCK_TX_ID = '6A528C54-7827-48AC-AD78-5E064BEA959D';
  const MOCK_SERVICE_ID = '825585DE-714C-41DC-A8A7-7E3513F8F20E';
  const MOCK_REQ_ID = 'AC5E56D5-53A3-4790-9F14-F31B95F2EC66';
  const MOCK_REQ_SOURCE = '4C5DDBCB-890F-4C4F-B225-D5FDBA8DFE61';
  const MOCK_REQ_TARGET = 'E8C6423E-F36B-1410-8D44-00E1D81F6239';
  const MOCK_TX_SRV_ID = '11111111-2222-3333-4444-555555555555';

  describe('checkDuplicate', () => {
    it('should return isDuplicate=true with exact message when duplicate file exists (AC 30-32)', async () => {
      mockDocRepo.findOne.mockResolvedValueOnce({
        id: 'doc-1',
        originalFileName: 'title.pdf',
        fileSize: 1024,
        transactionId: MOCK_TX_ID,
      });

      const result = await service.checkDuplicate('title.pdf', 1024, MOCK_TX_ID);

      expect(result.isDuplicate).toBe(true);
      expect(result.message).toBe('The selected file has already been uploaded for this transaction.');
    });

    it('should detect duplicate when filename has randomized hex hash suffix (e.g. _2ac74bb4 vs _d6a810a4)', async () => {
      mockDocRepo.findOne.mockResolvedValueOnce(null); // exact string match fails
      mockDocRepo.find.mockResolvedValueOnce([
        {
          id: 'doc-existing',
          originalFileName: 'ctc_of_original_certificate_of_title_transfer_certificate_of_title_2ac74bb4.pdf',
          fileSize: 1395000,
          transactionId: MOCK_TX_ID,
        },
      ]);

      const result = await service.checkDuplicate(
        'ctc_of_original_certificate_of_title_transfer_certificate_of_title_d6a810a4.pdf',
        1395000,
        MOCK_TX_ID,
      );

      expect(result.isDuplicate).toBe(true);
      expect(result.message).toBe('The selected file has already been uploaded for this transaction.');
    });

    it('should return isDuplicate=true when requirement is already processed in transaction', async () => {
      mockDocRepo.findOne
        .mockResolvedValueOnce(null) // no file duplicate
        .mockResolvedValueOnce({ id: 'doc-existing', requirementId: MOCK_REQ_ID, transactionId: MOCK_TX_ID }); // requirement duplicate

      mockReqRepo.findOne.mockResolvedValueOnce({ id: MOCK_REQ_ID, name: 'Transfer Certificate of Title' });

      const result = await service.checkDuplicate('new-title.pdf', 2048, MOCK_TX_ID, MOCK_REQ_ID);

      expect(result.isDuplicate).toBe(true);
      expect(result.message).toBe("The requirement 'Transfer Certificate of Title' has already been processed for this transaction.");
    });

    it('should return isDuplicate=true when mapped requirement is already processed in transaction', async () => {
      mockDocRepo.findOne
        .mockResolvedValueOnce(null) // no file duplicate
        .mockResolvedValueOnce(null) // no direct requirement duplicate
        .mockResolvedValueOnce({ id: 'doc-mapped', requirementId: MOCK_REQ_TARGET, transactionId: MOCK_TX_ID }); // mapped requirement duplicate

      mockReqMapRepo.findOne.mockResolvedValueOnce({
        sourceRequirementId: MOCK_REQ_SOURCE,
        targetRequirementId: MOCK_REQ_TARGET,
        serviceId: MOCK_SERVICE_ID,
      });

      mockReqRepo.findOne.mockResolvedValueOnce({ id: MOCK_REQ_SOURCE, name: 'Deed of Absolute Sale' });

      const result = await service.checkDuplicate('deed.pdf', 2048, MOCK_TX_ID, MOCK_REQ_SOURCE, MOCK_SERVICE_ID);

      expect(result.isDuplicate).toBe(true);
      expect(result.message).toBe("The requirement 'Deed of Absolute Sale' has already been processed for this transaction.");
    });

    it('should return isDuplicate=false when file and requirement are not duplicates', async () => {
      mockDocRepo.findOne.mockResolvedValue(null);
      mockReqMapRepo.findOne.mockResolvedValue(null);

      const result = await service.checkDuplicate('new-doc.pdf', 2048, MOCK_TX_ID, MOCK_REQ_ID, MOCK_SERVICE_ID);

      expect(result.isDuplicate).toBe(false);
      expect(result.message).toBeUndefined();
    });

    it('should handle invalid GUID gracefully in checkDuplicate without querying requirementRepo', async () => {
      mockDocRepo.findOne.mockResolvedValue(null);
      const result = await service.checkDuplicate('new-doc.pdf', 2048, 'invalid-tx', 'invalid-req', 'invalid-srv');

      expect(result.isDuplicate).toBe(false);
      expect(mockReqRepo.findOne).not.toHaveBeenCalled();
    });
  });

  describe('validateFile', () => {
    it('should return valid=true when file complies with requirement settings in MB', async () => {
      mockReqRepo.findOne.mockResolvedValueOnce({
        id: MOCK_REQ_ID,
        maxFileSize: 10, // 10 MB
        acceptedFileTypes: 'pdf,jpg,png',
      });

      const result = await service.validateFile('deed.pdf', 5 * 1024 * 1024, 'application/pdf', MOCK_REQ_ID);
      expect(result.valid).toBe(true);
    });

    it('should reject file when size exceeds maxFileSize in MB', async () => {
      mockReqRepo.findOne.mockResolvedValueOnce({
        id: MOCK_REQ_ID,
        maxFileSize: 10, // 10 MB
        acceptedFileTypes: 'pdf,jpg,png',
      });

      const result = await service.validateFile('large.pdf', 15 * 1024 * 1024, 'application/pdf', MOCK_REQ_ID);
      expect(result.valid).toBe(false);
      expect(result.message).toContain('10MB');
    });

    it('should reject file when extension is not accepted', async () => {
      mockReqRepo.findOne.mockResolvedValueOnce({
        id: MOCK_REQ_ID,
        maxFileSize: 10,
        acceptedFileTypes: 'pdf,jpg',
      });

      const result = await service.validateFile('file.exe', 1024, 'application/octet-stream', MOCK_REQ_ID);
      expect(result.valid).toBe(false);
      expect(result.message).toContain('Invalid file type');
    });

    it('should reject file when requirementId is not a valid GUID', async () => {
      const result = await service.validateFile('deed.pdf', 1024, 'application/pdf', 'not-a-guid');
      expect(result.valid).toBe(false);
      expect(result.message).toBe('Invalid requirement ID');
      expect(mockReqRepo.findOne).not.toHaveBeenCalled();
    });

    it('should enforce maxFiles constraint when existing count reaches limit', async () => {
      mockReqRepo.findOne.mockResolvedValueOnce({
        id: MOCK_REQ_ID,
        maxFiles: 2,
      });
      mockDocRepo.count.mockResolvedValueOnce(2); // already 2 files exist

      const result = await service.validateFile('another.pdf', 1024, 'application/pdf', MOCK_REQ_ID, MOCK_TX_SRV_ID, 1);
      expect(result.valid).toBe(false);
      expect(result.message).toContain('maximum of 2 file(s)');
    });

    it('should enforce maxFiles constraint using transactionId fallback when transactionServiceId is null', async () => {
      mockReqRepo.findOne.mockResolvedValueOnce({
        id: MOCK_REQ_ID,
        maxFiles: 1,
      });
      mockDocRepo.count.mockResolvedValueOnce(1); // already 1 file exists

      const result = await service.validateFile('second.pdf', 1024, 'application/pdf', MOCK_REQ_ID, null, 1, MOCK_TX_ID);
      expect(result.valid).toBe(false);
      expect(result.message).toContain('maximum of 1 file(s)');
    });
  });

  describe('validateGovernmentIdType', () => {
    it('should pass when detected ID matches accepted government IDs', async () => {
      mockReqRepo.findOne.mockResolvedValueOnce({
        id: MOCK_REQ_ID,
        acceptedGovernmentIds: 'PASSPORT,DRIVERS_LICENSE,UMID,SSS',
      });

      const result = await service.validateGovernmentIdType('PASSPORT', MOCK_REQ_ID);
      expect(result.valid).toBe(true);
    });

    it('should reject when detected ID does not match accepted government IDs', async () => {
      mockReqRepo.findOne.mockResolvedValueOnce({
        id: MOCK_REQ_ID,
        acceptedGovernmentIds: 'PASSPORT,DRIVERS_LICENSE,UMID',
      });

      const result = await service.validateGovernmentIdType('BARANGAY_ID', MOCK_REQ_ID);
      expect(result.valid).toBe(false);
      expect(result.message).toContain('BARANGAY_ID');
      expect(result.message).toContain('PASSPORT,DRIVERS_LICENSE,UMID');
    });

    it('should return valid=true when requirementId is not a valid GUID without querying requirementRepo', async () => {
      const result = await service.validateGovernmentIdType('PASSPORT', 'invalid-id');
      expect(result.valid).toBe(true);
      expect(mockReqRepo.findOne).not.toHaveBeenCalled();
    });
  });

  describe('detectUnreadableConditions', () => {
    it('should detect blank buffer as BLANK_DOCUMENT (AC 3)', () => {
      const emptyBuffer = Buffer.alloc(0);
      const result = service.detectUnreadableConditions(emptyBuffer, 'test.pdf');

      expect(result.isReadable).toBe(false);
      expect(result.failureReason).toBe(OCRFailureReason.BLANK_DOCUMENT);
    });

    it('should detect encrypted/password-protected PDF (AC 3)', () => {
      const encryptedPdfBuffer = Buffer.from('%PDF-1.4 ... /Encrypt 5 0 R ...');
      const result = service.detectUnreadableConditions(encryptedPdfBuffer, 'secure.pdf');

      expect(result.isReadable).toBe(false);
      expect(result.failureReason).toBe(OCRFailureReason.PASSWORD_PROTECTED);
    });

    it('should detect encryption markers beyond the first 4 KB', () => {
      const encryptedPdfBuffer = Buffer.concat([
        Buffer.from('%PDF-1.7'),
        Buffer.alloc(5000, 'x'),
        Buffer.from('/Encrypt 5 0 R'),
      ]);

      const result = service.detectUnreadableConditions(encryptedPdfBuffer, 'late-encrypted.pdf');

      expect(result.isReadable).toBe(false);
      expect(result.failureReason).toBe(OCRFailureReason.PASSWORD_PROTECTED);
    });

    it('should detect a PDF with an invalid header as corrupted', () => {
      const result = service.detectUnreadableConditions(Buffer.from('not a pdf'), 'corrupt.pdf');

      expect(result.isReadable).toBe(false);
      expect(result.failureReason).toBe(OCRFailureReason.CORRUPTED_FILE);
    });

    it('should detect unsupported file formats like .zip, .rar, .docx as UNSUPPORTED_CONTENT (AC 3)', () => {
      const zipBuffer = Buffer.from('PK\x03\x04 fake zip content');
      const zipResult = service.detectUnreadableConditions(zipBuffer, 'archive.zip');

      expect(zipResult.isReadable).toBe(false);
      expect(zipResult.failureReason).toBe(OCRFailureReason.UNSUPPORTED_CONTENT);

      const docxResult = service.detectUnreadableConditions(zipBuffer, 'document.docx');
      expect(docxResult.isReadable).toBe(false);
      expect(docxResult.failureReason).toBe(OCRFailureReason.UNSUPPORTED_CONTENT);
    });

    it('should pass normal image buffer as readable', () => {
      const imgBuffer = Buffer.from('fake png image data');
      const result = service.detectUnreadableConditions(imgBuffer, 'receipt.png');

      expect(result.isReadable).toBe(true);
      expect(result.failureReason).toBeUndefined();
    });

    it('should pass normal PDF buffer as readable', () => {
      const normalPdfBuffer = Buffer.from('%PDF-1.4 ... normal text content ...');
      const result = service.detectUnreadableConditions(normalPdfBuffer, 'normal.pdf');

      expect(result.isReadable).toBe(true);
      expect(result.failureReason).toBeUndefined();
    });
  });
});
