import { Injectable, Logger } from '@nestjs/common';
import { PDFDocument } from 'pdf-lib';
import { IPdfSplitterService } from './pdf-splitter.service.abstract.js';

@Injectable()
export class PdfSplitterService extends IPdfSplitterService {
  private readonly logger = new Logger(PdfSplitterService.name);

  /**
   * Splits a PDF into multiple PDFs based on page groups.
   * @param pdfBuffer The original PDF buffer.
   * @param pageGroups Groups of pages to split into.
   * @returns Array of objects containing the label and the new PDF buffer.
   */
  async splitByPages(
    pdfBuffer: Buffer,
    pageGroups: { label: string; pages: number[] }[],
  ): Promise<{ label: string; buffer: Buffer }[]> {
    try {
      let sourcePdf;
      try {
        sourcePdf = await PDFDocument.load(pdfBuffer);
      } catch (loadError: any) {
        // Provide a clear, actionable error message for developers
        if (loadError.message?.includes('No PDF header found')) {
          throw new Error(
            `Invalid PDF: The file does not contain a valid PDF header. ` +
            `This usually means the file is not actually a PDF (it may be an image, ` +
            `a Word document, or a corrupted file with a .pdf extension). ` +
            `Original error: ${loadError.message}`,
          );
        }
        throw new Error(
          `Failed to load PDF for splitting: ${loadError.message}`,
        );
      }
      const totalPages = sourcePdf.getPageCount();
      const results: { label: string; buffer: Buffer; pages?: number[] }[] = [];

      for (const group of pageGroups) {
        const rawPages = Array.isArray(group.pages) ? group.pages : [];
        const validPages = Array.from(
          new Set(
            rawPages.filter(
              (p) => typeof p === 'number' && Number.isInteger(p) && p >= 0 && p < totalPages,
            ),
          ),
        ).sort((a, b) => a - b);

        if (validPages.length === 0) {
          this.logger.warn(
            `Skipping split group '${group.label}': No valid pages found within document bounds [0..${totalPages - 1}]. Requested pages: [${rawPages.join(', ')}]`,
          );
          continue;
        }

        const dropped = rawPages.filter(
          (p) => typeof p !== 'number' || !Number.isInteger(p) || p < 0 || p >= totalPages,
        );
        if (dropped.length > 0) {
          this.logger.warn(
            `Group '${group.label}': Dropped out-of-bounds page indices [${dropped.join(', ')}] for document with ${totalPages} total pages. Keeping: [${validPages.join(', ')}]`,
          );
        }

        const newPdf = await PDFDocument.create();
        let copiedPages;
        try {
          copiedPages = await newPdf.copyPages(sourcePdf, validPages);
        } catch (copyErr: any) {
          this.logger.error(
            `Failed to copy pages [${validPages.join(', ')}] for group '${group.label}': ${copyErr.message}`,
            copyErr.stack,
          );
          throw new Error(
            `Failed to extract pages [${validPages.join(', ')}] for '${group.label}': ${copyErr.message}`,
          );
        }

        for (const page of copiedPages) {
          newPdf.addPage(page);
        }

        const newPdfBytes = await newPdf.save();
        results.push({
          label: group.label,
          buffer: Buffer.from(newPdfBytes),
          pages: validPages,
        });
      }

      return results;
    } catch (error: any) {
      this.logger.error(`Error splitting PDF: ${error.message}`, error.stack);
      throw error;
    }
  }

  /**
   * Gets the number of pages in a PDF.
   * @param pdfBuffer The PDF buffer.
   * @returns The number of pages.
   */
  async getPageCount(pdfBuffer: Buffer): Promise<number> {
    try {
      const pdfDoc = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true });
      return pdfDoc.getPageCount();
    } catch (error: any) {
      this.logger.error(`Error getting PDF page count: ${error.message}`, error.stack);
      throw error;
    }
  }
}
