import { TextractService } from '../../../../shared/infrastructure/aws/textract.service.js';
import { DocumentImagePreprocessorService } from '../document-image-preprocessor.service.js';
import { IdLayoutAnalysisService } from '../id-layout-analysis.service.js';
import { OcrPipelineService } from '../ocr-pipeline.service.js';

describe('OcrPipelineService', () => {
  let service: OcrPipelineService;
  let mockPreprocessor: jest.Mocked<
    Pick<DocumentImagePreprocessorService, 'rasterizePdf' | 'getPdfPageCount'>
  >;
  let mockLayoutAnalysis: jest.Mocked<Pick<IdLayoutAnalysisService, 'analyzeLayout'>>;
  let mockTextract: jest.Mocked<Pick<TextractService, 'extractText' | 'extractTextFromS3'>>;

  const PDF_BUFFER = Buffer.from('%PDF-1.7 fake');
  const IMG_BUFFER = Buffer.from('PNG fake');
  const MOCK_S3_KEY = 'transactions/abc/doc.pdf';

  const mockOcrResult = {
    text: 'Transfer Certificate of Title No. 12345',
    confidence: 95,
    blocks: [{ text: 'Transfer Certificate of Title No. 12345', confidence: 95, pageNumber: 1 }],
  };

  beforeEach(() => {
    mockPreprocessor = {
      rasterizePdf: jest.fn(),
      compressForTextract: jest.fn().mockImplementation(async (buf) => buf),
      getPdfPageCount: jest.fn().mockResolvedValue(1),
    } as any;
    mockLayoutAnalysis = {
      analyzeLayout: jest.fn().mockResolvedValue({ normalizedPage: IMG_BUFFER, regions: [] }),
    };
    mockTextract = {
      extractText: jest.fn().mockResolvedValue(mockOcrResult),
      extractTextFromS3: jest.fn().mockResolvedValue(mockOcrResult),
    };
    service = new OcrPipelineService(
      mockPreprocessor as any,
      mockLayoutAnalysis as any,
      mockTextract as any,
    );
  });

  afterEach(() => jest.clearAllMocks());

  // ─── PDF path: rasterization succeeds ──────────────────────────────────────
  describe('PDF input with successful rasterization', () => {
    it('returns merged OCR result across rasterized pages', async () => {
      const page1 = Buffer.from('page1');
      const page2 = Buffer.from('page2');
      mockPreprocessor.rasterizePdf.mockResolvedValue([page1, page2]);

      const result = await service.processOcrWithLayoutFallback(PDF_BUFFER, 'doc.pdf', MOCK_S3_KEY);

      expect(result.preprocessingApplied).toBe(true);
      expect(mockLayoutAnalysis.analyzeLayout).toHaveBeenCalledTimes(2);
      expect(mockTextract.extractText).toHaveBeenCalled();
      expect(mockTextract.extractTextFromS3).not.toHaveBeenCalled();
    });
  });

  // ─── PDF path: rasterization returns [] (pdftoppm absent) ──────────────────
  describe('PDF input when rasterizePdf returns [] (pdftoppm unavailable)', () => {
    it('falls back to extractTextFromS3 when s3Key is provided', async () => {
      mockPreprocessor.rasterizePdf.mockResolvedValue([]);

      const result = await service.processOcrWithLayoutFallback(PDF_BUFFER, 'doc.pdf', MOCK_S3_KEY);

      expect(result.preprocessingApplied).toBe(false);
      expect(mockTextract.extractTextFromS3).toHaveBeenCalledWith(MOCK_S3_KEY);
      expect(mockTextract.extractText).not.toHaveBeenCalled();
      expect(mockLayoutAnalysis.analyzeLayout).not.toHaveBeenCalled();
    });

    it('throws when no s3Key is provided instead of calling sync extractText', async () => {
      mockPreprocessor.rasterizePdf.mockResolvedValue([]);

      await expect(service.processOcrWithLayoutFallback(PDF_BUFFER, 'doc.pdf')).rejects.toThrow(
        'PDF rasterization failed and no s3Key provided for async fallback.',
      );

      expect(mockTextract.extractText).not.toHaveBeenCalled();
      expect(mockTextract.extractTextFromS3).not.toHaveBeenCalled();
    });
  });

  // ─── PDF path: rasterization throws ───────────────────────────────────────
  describe('PDF input when rasterizePdf throws', () => {
    it('falls back to extractTextFromS3 when s3Key is provided', async () => {
      mockPreprocessor.rasterizePdf.mockRejectedValue(new Error('pdftoppm: corrupt PDF'));

      const result = await service.processOcrWithLayoutFallback(PDF_BUFFER, 'doc.pdf', MOCK_S3_KEY);

      expect(result.preprocessingApplied).toBe(false);
      expect(mockTextract.extractTextFromS3).toHaveBeenCalledWith(MOCK_S3_KEY);
    });

    it('throws when rasterizePdf throws and no s3Key supplied', async () => {
      mockPreprocessor.rasterizePdf.mockRejectedValue(new Error('pdftoppm: corrupt PDF'));

      await expect(service.processOcrWithLayoutFallback(PDF_BUFFER, 'doc.pdf')).rejects.toThrow(
        'PDF rasterization failed and no s3Key provided for async fallback.',
      );

      expect(mockTextract.extractText).not.toHaveBeenCalled();
    });
  });

  // ─── PDF path: large documents ─────────────────────────────────────────────
  describe('PDF input with large page counts', () => {
    it('routes directly to asynchronous Textract API if page count > 5 and s3Key is provided', async () => {
      mockPreprocessor.getPdfPageCount.mockResolvedValue(10);

      const result = await service.processOcrWithLayoutFallback(PDF_BUFFER, 'doc.pdf', MOCK_S3_KEY);

      expect(result.preprocessingApplied).toBe(false);
      expect(mockTextract.extractTextFromS3).toHaveBeenCalledWith(MOCK_S3_KEY);
      expect(mockPreprocessor.rasterizePdf).not.toHaveBeenCalled();
    });

    it('throws DOCUMENT_PAGE_LIMIT_EXCEEDED error if page count > 3000', async () => {
      mockPreprocessor.getPdfPageCount.mockResolvedValue(3001);

      await expect(
        service.processOcrWithLayoutFallback(PDF_BUFFER, 'doc.pdf', MOCK_S3_KEY),
      ).rejects.toThrow('DOCUMENT_PAGE_LIMIT_EXCEEDED');

      expect(mockTextract.extractTextFromS3).not.toHaveBeenCalled();
      expect(mockPreprocessor.rasterizePdf).not.toHaveBeenCalled();
    });
  });

  // ─── Image path: bypasses rasterization ───────────────────────────────────
  describe('Image input (non-PDF)', () => {
    it('skips rasterization and processes the single image buffer directly', async () => {
      await service.processOcrWithLayoutFallback(IMG_BUFFER, 'captured-id.jpg');

      expect(mockPreprocessor.rasterizePdf).not.toHaveBeenCalled();
      expect(mockLayoutAnalysis.analyzeLayout).toHaveBeenCalledWith(IMG_BUFFER, 'captured-id.jpg');
    });
  });

  // ─── PDF detection ────────────────────────────────────────────────────────
  describe('PDF detection', () => {
    it('detects PDF by %PDF magic bytes regardless of file extension', async () => {
      mockPreprocessor.rasterizePdf.mockResolvedValue([]);

      await service.processOcrWithLayoutFallback(PDF_BUFFER, 'document-no-ext', MOCK_S3_KEY);

      expect(mockPreprocessor.rasterizePdf).toHaveBeenCalledWith(PDF_BUFFER);
    });

    it('detects PDF by .pdf extension when buffer does not start with %PDF', async () => {
      mockPreprocessor.rasterizePdf.mockResolvedValue([]);
      const nonMagicBuffer = Buffer.from('random content');

      await service.processOcrWithLayoutFallback(nonMagicBuffer, 'secret.pdf', MOCK_S3_KEY);

      expect(mockPreprocessor.rasterizePdf).toHaveBeenCalledWith(nonMagicBuffer);
    });
  });

  // ─── All-pages-fail guard ─────────────────────────────────────────────────
  describe('failure guard', () => {
    it('throws when all page OCR results are null', async () => {
      const page = Buffer.from('page');
      mockPreprocessor.rasterizePdf.mockResolvedValue([page]);
      mockLayoutAnalysis.analyzeLayout.mockResolvedValue({ normalizedPage: page, regions: [] });
      mockTextract.extractText.mockResolvedValue(null as any);

      await expect(service.processOcrWithLayoutFallback(PDF_BUFFER, 'doc.pdf')).rejects.toThrow(
        'Text extraction failed for all pages',
      );
    });
  });
});
