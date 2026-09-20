import { Injectable, Logger } from '@nestjs/common';
import { PDFDocument } from 'pdf-lib';
import { IPdfMergeService } from './pdf-merge.service.abstract.js';

@Injectable()
export class PdfMergeService extends IPdfMergeService {
  private readonly logger = new Logger(PdfMergeService.name);

  async stitchPages(
    sourceBuffers: Buffer[],
    pageReferences: { sourceIndex: number; localPageIndex: number }[],
  ): Promise<Buffer> {
    try {
      const sourcePdfs = await Promise.all(sourceBuffers.map((buf) => PDFDocument.load(buf)));

      const newPdf = await PDFDocument.create();

      // Group references by sourceIndex to optimize copyPages (which takes an array of pages)
      // Wait, we need to preserve the exact order of pageReferences.
      // Copying pages one by one or grouped? copyPages can take an array of indices.
      // If we copy them all at once per source document, we'd have to reorder them later.
      // PDFDocument.copyPages returns an array of copied pages.

      // We will copy all required pages from each source document once.
      const sourceToRequiredPages = new Map<number, Set<number>>();
      for (const ref of pageReferences) {
        if (!sourceToRequiredPages.has(ref.sourceIndex)) {
          sourceToRequiredPages.set(ref.sourceIndex, new Set());
        }
        sourceToRequiredPages.get(ref.sourceIndex)!.add(ref.localPageIndex);
      }

      // Map: sourceIndex -> Map<localPageIndex, PDFPage>
      const copiedPagesCache = new Map<number, Map<number, any>>();

      for (const [sourceIndex, requiredPages] of sourceToRequiredPages.entries()) {
        const sourcePdf = sourcePdfs[sourceIndex];
        if (!sourcePdf) continue;
        const requiredPagesArray = Array.from(requiredPages).sort((a, b) => a - b);

        const copied = await newPdf.copyPages(sourcePdf, requiredPagesArray);

        const pageMap = new Map<number, any>();
        for (let i = 0; i < requiredPagesArray.length; i++) {
          pageMap.set(requiredPagesArray[i], copied[i]);
        }
        copiedPagesCache.set(sourceIndex, pageMap);
      }

      // Now assemble the new document in the exact order requested
      for (const ref of pageReferences) {
        const pageMap = copiedPagesCache.get(ref.sourceIndex);
        if (pageMap?.has(ref.localPageIndex)) {
          newPdf.addPage(pageMap.get(ref.localPageIndex));
        }
      }

      const mergedPdfBytes = await newPdf.save();
      return Buffer.from(mergedPdfBytes);
    } catch (error: any) {
      this.logger.error(`Error stitching PDFs: ${error.message}`, error.stack);
      throw error;
    }
  }
}
