import { PDFDocument } from 'pdf-lib';
import { PdfSplitterService } from '../pdf-splitter.service.js';

describe('PdfSplitterService', () => {
  let service: PdfSplitterService;
  let testPdfBuffer: Buffer;

  beforeAll(async () => {
    // Create a 3-page test PDF in memory
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    doc.addPage([200, 200]);
    doc.addPage([200, 200]);
    const bytes = await doc.save();
    testPdfBuffer = Buffer.from(bytes);
  });

  beforeEach(() => {
    service = new PdfSplitterService();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getPageCount', () => {
    it('should return correct page count', async () => {
      const count = await service.getPageCount(testPdfBuffer);
      expect(count).toBe(3);
    });
  });

  describe('splitByPages', () => {
    it('should split a PDF into labeled page groups', async () => {
      const pageGroups = [
        { label: 'Requirement 1', pages: [0, 1] }, // Pages 1 and 2
        { label: 'Requirement 2', pages: [2] },    // Page 3
      ];

      const results = await service.splitByPages(testPdfBuffer, pageGroups);

      expect(results).toHaveLength(2);
      expect(results[0].label).toBe('Requirement 1');
      expect(results[1].label).toBe('Requirement 2');

      const doc1 = await PDFDocument.load(results[0].buffer);
      expect(doc1.getPageCount()).toBe(2);

      const doc2 = await PDFDocument.load(results[1].buffer);
      expect(doc2.getPageCount()).toBe(1);
    });

    it('should ignore out-of-bounds and negative page indices without throwing TypeError', async () => {
      const pageGroups = [
        { label: 'Requirement With Invalid Pages', pages: [-1, 0, 99, 1] },
      ];

      const results = await service.splitByPages(testPdfBuffer, pageGroups);

      expect(results).toHaveLength(1);
      expect(results[0].label).toBe('Requirement With Invalid Pages');

      const doc = await PDFDocument.load(results[0].buffer);
      // Only pages 0 and 1 are valid out of 3 total pages
      expect(doc.getPageCount()).toBe(2);
    });

    it('should skip groups that have no valid pages within document bounds', async () => {
      const pageGroups = [
        { label: 'All Invalid', pages: [99, 100] },
        { label: 'Valid Group', pages: [2] },
      ];

      const results = await service.splitByPages(testPdfBuffer, pageGroups);

      expect(results).toHaveLength(1);
      expect(results[0].label).toBe('Valid Group');
      const doc = await PDFDocument.load(results[0].buffer);
      expect(doc.getPageCount()).toBe(1);
    });

    it('should deduplicate repeated page numbers', async () => {
      const pageGroups = [
        { label: 'Deduplicated', pages: [1, 1, 1] },
      ];

      const results = await service.splitByPages(testPdfBuffer, pageGroups);

      expect(results).toHaveLength(1);
      const doc = await PDFDocument.load(results[0].buffer);
      expect(doc.getPageCount()).toBe(1);
    });

    it('should throw descriptive error when buffer is not a valid PDF', async () => {
      const fakeBuffer = Buffer.from('Not a real PDF document');
      await expect(
        service.splitByPages(fakeBuffer, [{ label: 'Test', pages: [0] }]),
      ).rejects.toThrow('Invalid PDF: The file does not contain a valid PDF header');
    });
  });
});
