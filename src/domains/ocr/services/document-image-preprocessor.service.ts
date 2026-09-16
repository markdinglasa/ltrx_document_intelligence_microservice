import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.tif', '.tiff']);
const MAX_INPUT_PIXELS = 40_000_000;

/**
 * Produces an OCR-only image variant. The original upload is never mutated or
 * persisted over, so document evidence and content hashing remain intact.
 */
@Injectable()
export class DocumentImagePreprocessorService {
  private readonly logger = new Logger(DocumentImagePreprocessorService.name);

  async preprocess(fileBuffer: Buffer, fileName: string): Promise<Buffer> {
    if (!IMAGE_EXTENSIONS.has(extname(fileName).toLowerCase())) {
      return fileBuffer;
    }

    try {
      return await sharp(fileBuffer, {
        failOn: 'none',
        limitInputPixels: MAX_INPUT_PIXELS,
      })
        .rotate()
        .trim({ background: { r: 255, g: 255, b: 255, alpha: 1 }, threshold: 12 })
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .png()
        .toBuffer();
    } catch (error: any) {
      // OCR can still process the original image; preprocessing must not turn a
      // usable upload into a processing failure.
      this.logger.warn(
        `OCR image normalization skipped; original image will be used (${error.name || 'unknown error'}).`,
      );
      return fileBuffer;
    }
  }

  async rasterizePdf(pdfBuffer: Buffer): Promise<Buffer[]> {
    const tempDir = await mkdtemp(join(tmpdir(), 'pdf-rasterize-'));
    try {
      const pdfPath = join(tempDir, 'input.pdf');
      await writeFile(pdfPath, pdfBuffer);

      await execFileAsync('pdftoppm', ['-png', '-r', '300', pdfPath, join(tempDir, 'page')]);

      const files = await readdir(tempDir);
      const pageFiles = files
        .filter((f) => f.startsWith('page-') && f.endsWith('.png'))
        .sort((a, b) => {
          // Sort numerically: page-1.png, page-10.png
          const numA = Number.parseInt(a.replace(/[^0-9]/g, ''), 10);
          const numB = Number.parseInt(b.replace(/[^0-9]/g, ''), 10);
          return numA - numB;
        });

      const buffers: Buffer[] = [];
      for (const pageFile of pageFiles) {
        buffers.push(await readFile(join(tempDir, pageFile)));
      }

      return buffers;
    } catch (error: any) {
      this.logger.warn(`PDF rasterization failed: ${error.message}`);
      throw error;
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}
