import { Injectable, Logger } from '@nestjs/common';
import pLimit from 'p-limit';
import { TextractService } from '../../../shared/infrastructure/aws/textract.service.js';
import { timeStage } from '../../../shared/utils/stage-timer.util.js';
import { DocumentImagePreprocessorService } from './document-image-preprocessor.service.js';
import { IdLayoutAnalysisService } from './id-layout-analysis.service.js';

@Injectable()
export class OcrPipelineService {
  private readonly logger = new Logger(OcrPipelineService.name);

  constructor(
    private readonly documentImagePreprocessorService: DocumentImagePreprocessorService,
    private readonly idLayoutAnalysisService: IdLayoutAnalysisService,
    private readonly textractService: TextractService,
  ) {}

  async processOcrWithLayoutFallback(
    fileBuffer: Buffer,
    fileName: string,
    s3Key?: string,
  ): Promise<any> {
    const isPdf =
      (fileBuffer.length >= 4 && fileBuffer.subarray(0, 1024).includes('%PDF')) ||
      fileName.toLowerCase().endsWith('.pdf');
    let pages: Buffer[] = [];

    if (isPdf) {
      const pdfHandling = await timeStage(
        this.logger,
        `pipeline file=${fileName} stage=handlePdfPages bytes=${fileBuffer.length}`,
        () => this.handlePdfPages(fileBuffer, s3Key),
      );
      if (pdfHandling.isFallback) {
        return pdfHandling.fallbackResult;
      }
      pages = pdfHandling.pages;
    } else {
      pages = [fileBuffer];
    }

    const limitPages = pLimit(5);
    const pageResults = await Promise.all(
      pages.map((page, index) =>
        limitPages(() =>
          timeStage(
            this.logger,
            `pipeline file=${fileName} stage=processPage page=${index + 1}/${pages.length}`,
            () => this.processPage(page, index, fileName, isPdf),
          ),
        ),
      ),
    );

    // Merge all pages
    const validResults = pageResults.filter(Boolean);
    if (validResults.length === 0) {
      if (s3Key) {
        this.logger.warn(
          'Text extraction failed for all rasterized pages, falling back to S3 async extraction',
        );
        const fallbackResult = await this.textractService.extractTextFromS3(s3Key);
        return {
          ...fallbackResult,
          preprocessingApplied: false,
        };
      }
      throw new Error('Text extraction failed for all pages');
    }

    // Adjust page numbers and combine
    const finalBlocks: any[] = [];
    let fullText = '';
    let totalConfidence = 0;

    validResults.forEach((res, idx) => {
      if (res.text) {
        fullText += (fullText ? '\n' : '') + res.text;
      }
      res.blocks.forEach((block: any) => {
        finalBlocks.push({ ...block, pageNumber: idx + 1 });
        totalConfidence += block.confidence;
      });
    });

    return {
      text: fullText,
      confidence: finalBlocks.length > 0 ? totalConfidence / finalBlocks.length : 0,
      blocks: finalBlocks,
      preprocessingApplied: true,
    };
  }

  private mergeOcrResults(base: any, others: any[]): any {
    if (!base && others.length === 0) return null;
    if (!base) base = { text: '', confidence: 0, blocks: [] };

    const lines = new Set<string>(base.blocks.map((b: any) => b.text.trim()));
    const allBlocks = [...base.blocks];
    let totalConfidence = base.confidence * base.blocks.length;

    for (const other of others) {
      if (!other) continue;
      for (const block of other.blocks) {
        if (!lines.has(block.text.trim())) {
          lines.add(block.text.trim());
          allBlocks.push(block);
          totalConfidence += block.confidence;
        }
      }
    }

    const fullText = Array.from(lines).join('\n');
    const avgConfidence = allBlocks.length > 0 ? totalConfidence / allBlocks.length : 0;

    return {
      text: fullText,
      confidence: avgConfidence,
      blocks: allBlocks,
    };
  }

  private scoreOcrResult(result: any): number {
    if (!result?.text) return 0;
    return result.confidence * result.text.length;
  }

  private async processPage(
    page: Buffer,
    index: number,
    fileName: string,
    isPdf: boolean,
  ): Promise<any> {
    const pageFileName = isPdf ? `page_${index + 1}.jpg` : fileName;
    // 1. Layout Analysis
    const layout = await this.idLayoutAnalysisService.analyzeLayout(page, pageFileName);
    const preprocessingApplied = !layout.normalizedPage.equals(page);

    // 2. OCR Original
    const compressedPage = await this.documentImagePreprocessorService.compressForTextract(page);
    const originalOcrResult = await this.textractService
      .extractText(compressedPage)
      .catch((error) => {
        this.logger.warn(`OCR failed for original page ${index + 1}: ${error.message}`);
        return null;
      });

    // 3. OCR Enhanced + Crops
    let enhancedOcrResult: any = null;
    if (preprocessingApplied) {
      const compressedEnhanced = await this.documentImagePreprocessorService.compressForTextract(
        layout.normalizedPage,
      );
      enhancedOcrResult = await this.textractService
        .extractText(compressedEnhanced)
        .catch((error) => {
          this.logger.warn(`OCR failed for enhanced page ${index + 1}: ${error.message}`);
          return null;
        });
    } else {
      // If no preprocessing was applied, the enhanced image is identical to the original image.
      // Reuse the original result to save an unnecessary AWS API call.
      enhancedOcrResult = originalOcrResult;
    }

    const cropOcrs = await this.processRegionCrops(layout.regions, index);

    // Merge enhanced and crops
    const mergedEnhanced = this.mergeOcrResults(enhancedOcrResult, cropOcrs.filter(Boolean));

    // 4. Select best
    if (preprocessingApplied && originalOcrResult) {
      const originalScore = this.scoreOcrResult(originalOcrResult);
      const enhancedScore = this.scoreOcrResult(mergedEnhanced);
      return enhancedScore > originalScore ? mergedEnhanced : originalOcrResult;
    }

    return mergedEnhanced || originalOcrResult;
  }

  private async processRegionCrops(regions: any[], pageIndex: number): Promise<any[]> {
    const limitCrops = pLimit(3);
    return Promise.all(
      regions.map((r, i) => limitCrops(() => this.processRegionCrop(r, pageIndex, i))),
    );
  }

  private async processRegionCrop(region: any, pageIndex: number, cropIndex: number): Promise<any> {
    return this.textractService.extractText(region.buffer).catch((error) => {
      this.logger.warn(
        `OCR failed for crop ${cropIndex} of page ${pageIndex + 1}: ${error.message}`,
      );
      return null;
    });
  }

  private async handlePdfPages(
    fileBuffer: Buffer,
    s3Key?: string,
  ): Promise<{ pages: Buffer[]; isFallback: boolean; fallbackResult?: any }> {
    try {
      const pageCount = await this.documentImagePreprocessorService.getPdfPageCount(fileBuffer);

      if (pageCount > 3000) {
        throw new Error(
          'DOCUMENT_PAGE_LIMIT_EXCEEDED: Document exceeds the maximum limit of 3000 pages for processing.',
        );
      }

      if ((pageCount > 5 || fileBuffer.length > 5 * 1024 * 1024) && s3Key) {
        this.logger.log(
          `Document has ${pageCount} pages or is greater than 5MB. Routing directly to asynchronous Textract API to avoid rate limits.`,
        );
        const asyncResult = await this.textractService.extractTextFromS3(s3Key);
        return {
          pages: [],
          isFallback: true,
          fallbackResult: { ...asyncResult, preprocessingApplied: false },
        };
      }

      const pages = await this.documentImagePreprocessorService.rasterizePdf(fileBuffer);
      if (pages.length === 0) {
        if (s3Key) {
          const fallbackResult = await this.textractService.extractTextFromS3(s3Key);
          return {
            pages: [],
            isFallback: true,
            fallbackResult: { ...fallbackResult, preprocessingApplied: false },
          };
        }
        this.logger.error(
          'PDF rasterization failed and no S3 key provided. Cannot use sync Textract API with PDFs.',
        );
        throw new Error('PDF rasterization failed and no s3Key provided for async fallback.');
      }
      return { pages, isFallback: false };
    } catch (error: unknown) {
      if ((error as Error).message.includes('DOCUMENT_PAGE_LIMIT_EXCEEDED')) {
        throw error;
      }
      this.logger.warn(
        `PDF rasterization failed, falling back to basic OCR: ${(error as Error).message}`,
      );
      if (s3Key) {
        const fallbackResult = await this.textractService.extractTextFromS3(s3Key);
        return {
          pages: [],
          isFallback: true,
          fallbackResult: {
            ...fallbackResult,
            preprocessingApplied: false,
          },
        };
      }
      this.logger.error(
        'PDF rasterization failed and no S3 key provided. Cannot use sync Textract API with PDFs.',
      );
      throw new Error('PDF rasterization failed and no s3Key provided for async fallback.');
    }
  }
}
