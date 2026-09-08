import { Injectable, Logger } from '@nestjs/common';
import * as libre from 'libreoffice-convert';
import { extname } from 'node:path';
import { promisify } from 'node:util';
import { PDFDocument } from 'pdf-lib';

const convertAsync = promisify(libre.convert);

@Injectable()
export class DocumentConversionService {
  private readonly logger = new Logger(DocumentConversionService.name);

  /**
   * Attempts to convert a file buffer into a PDF buffer.
   * If the file is already a PDF, it returns the original buffer.
   *
   * @param buffer The file buffer
   * @param fileName The original file name (used to determine extension)
   * @returns A Promise resolving to the PDF Buffer
   */
  async convertToPdf(buffer: Buffer, fileName: string): Promise<Buffer> {
    const ext = extname(fileName).toLowerCase();

    this.logger.debug(`Converting file with extension ${ext} to PDF`);

    if (ext === '.pdf') {
      return buffer;
    }

    // Convert Images to PDF using pdf-lib
    if (['.jpg', '.jpeg', '.png'].includes(ext)) {
      try {
        const pdfDoc = await PDFDocument.create();
        let image;
        if (ext === '.png') {
          image = await pdfDoc.embedPng(buffer);
        } else {
          image = await pdfDoc.embedJpg(buffer);
        }

        const page = pdfDoc.addPage([image.width, image.height]);
        page.drawImage(image, {
          x: 0,
          y: 0,
          width: image.width,
          height: image.height,
        });

        const pdfBytes = await pdfDoc.save();
        return Buffer.from(pdfBytes);
      } catch (error: any) {
        this.logger.error(`Failed to convert image to PDF: ${error.message}`, error.stack);
        throw new Error(`Image to PDF conversion failed: ${error.message}`);
      }
    }

    // Convert Office documents using libreoffice-convert
    const officeExtensions = [
      '.doc',
      '.docx',
      '.xls',
      '.xlsx',
      '.ppt',
      '.pptx',
      '.txt',
      '.csv',
      '.rtf',
    ];
    if (officeExtensions.includes(ext)) {
      try {
        this.logger.debug(`Using libreoffice-convert for ${ext}`);
        // Ensure libreoffice-convert doesn't crash if libreoffice isn't perfectly configured
        const pdfBuffer = await convertAsync(buffer, '.pdf', undefined);
        return pdfBuffer as Buffer;
      } catch (error: any) {
        this.logger.error(
          `Failed to convert office document to PDF: ${error.message}`,
          error.stack,
        );
        throw new Error(`Document to PDF conversion failed: ${error.message}`);
      }
    }

    throw new Error(`Unsupported file format for conversion: ${ext}`);
  }
}
