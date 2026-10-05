import { Injectable, Logger } from '@nestjs/common';
import * as cv from '@techstark/opencv-js';
import sharp from 'sharp';
import { DocumentImagePreprocessorService } from './document-image-preprocessor.service.js';

export interface CardRegion {
  buffer: Buffer;
  metadata: {
    x: number;
    y: number;
    width: number;
    height: number;
    area: number;
    aspectRatio: number;
    rectangularity: number;
  };
}

export interface LayoutAnalysisResult {
  normalizedPage: Buffer;
  regions: CardRegion[];
}

@Injectable()
export class IdLayoutAnalysisService {
  private readonly logger = new Logger(IdLayoutAnalysisService.name);
  private cvInstance: any = null;

  /**
   * true  → init was attempted (success or failure)
   * null  → not yet attempted
   */
  private cvInitialized: boolean | null = null;

  /** Captured error message from the one-time init attempt, if any. */
  private cvInitError: string | null = null;

  constructor(private readonly preprocessor: DocumentImagePreprocessorService) {}

  /**
   * Lazily resolves the OpenCV module and validates that `Mat` is a callable
   * constructor.  The resolution is attempted only once; subsequent calls
   * return the cached result immediately without re-logging.
   *
   * Returns `null` when OpenCV is unavailable so callers can skip gracefully.
   */
  private async getCv(): Promise<cv.CV | null> {
    // Already attempted — return cached outcome immediately (no extra logging).
    if (this.cvInitialized !== null) {
      return this.cvInitError ? null : this.cvInstance;
    }

    this.cvInitialized = true;

    try {
      const rawCv: any = cv;
      let resolved: any;

      if (typeof rawCv.then === 'function') {
        resolved = await rawCv;
      } else if (rawCv.default && typeof rawCv.default.then === 'function') {
        resolved = await rawCv.default;
      } else {
        resolved = rawCv.default || rawCv;
      }

      if (typeof resolved?.Mat !== 'function') {
        throw new TypeError('cv.Mat is not a constructor — OpenCV WASM did not fully initialize');
      }

      this.cvInstance = resolved;
    } catch (err: any) {
      this.cvInitError = err.message;
      // Log only once at first call so the warning does not repeat per request.
      this.logger.warn(
        `OpenCV unavailable; layout analysis will be skipped on all requests: ${err.message}`,
      );
    }

    return this.cvInitError ? null : this.cvInstance;
  }

  private filterValidRegions(cvModule: any, contours: any, imageArea: number): any[] {
    const regions: any[] = [];
    for (let i = 0; i < contours.size(); ++i) {
      const contour = contours.get(i);
      const area = cvModule.contourArea(contour);

      // Filter out small noise (must be at least 5% of the page)
      const minArea = imageArea * 0.05;
      if (area < minArea) continue;

      const rect = cvModule.boundingRect(contour);
      // ID card aspect ratio is typically ~1.58
      const aspectRatio = Math.max(rect.width / rect.height, rect.height / rect.width);
      if (aspectRatio < 1.2 || aspectRatio > 2.2) continue;

      // Calculate rectangularity (area of contour / area of bounding box)
      const rectangularity = area / (rect.width * rect.height);
      if (rectangularity < 0.7) continue;

      // AWS Textract minimum dimensions are 50x50 pixels
      if (rect.width < 50 || rect.height < 50) continue;

      regions.push({
        rect,
        area,
        aspectRatio,
        rectangularity,
      });
    }
    return regions;
  }

  private removeOverlappingRegions(regions: any[]): any[] {
    const filteredRegions: any[] = [];
    for (const region of regions) {
      let isOverlap = false;
      for (const existing of filteredRegions) {
        const overlapX = Math.max(
          0,
          Math.min(region.rect.x + region.rect.width, existing.rect.x + existing.rect.width) -
            Math.max(region.rect.x, existing.rect.x),
        );
        const overlapY = Math.max(
          0,
          Math.min(region.rect.y + region.rect.height, existing.rect.y + existing.rect.height) -
            Math.max(region.rect.y, existing.rect.y),
        );
        const overlapArea = overlapX * overlapY;
        const minAreaCompare = Math.min(region.area, existing.area);

        if (overlapArea / minAreaCompare > 0.3) {
          // 30% overlap threshold
          isOverlap = true;
          break;
        }
      }

      if (!isOverlap) {
        filteredRegions.push(region);
      }
    }
    return filteredRegions;
  }

  async analyzeLayout(imageBuffer: Buffer, fileName: string): Promise<LayoutAnalysisResult> {
    // 1. Normalize the page using the existing preprocessor first
    const normalizedPage = await this.preprocessor.preprocess(imageBuffer, fileName);

    // Resolve OpenCV — returns null when unavailable (init failure already logged once).
    const cvModule = await this.getCv();
    if (!cvModule) {
      // OpenCV unavailable — return graceful fallback without additional logging.
      return { normalizedPage, regions: [] };
    }

    try {
      const image = sharp(normalizedPage);
      const metadata = await image.metadata();

      if (!metadata.width || !metadata.height) {
        throw new Error('Invalid image dimensions');
      }

      // Convert to grayscale raw pixels for OpenCV
      const { data, info } = await image.grayscale().raw().toBuffer({ resolveWithObject: true });

      // Create OpenCV Mat
      const mat = new cvModule.Mat(info.height, info.width, cvModule.CV_8UC1);
      mat.data.set(data);

      // Apply Canny Edge Detection
      const edges = new cvModule.Mat();
      cvModule.Canny(mat, edges, 50, 150, 3, false);

      // Find Contours
      const contours = new cvModule.MatVector();
      const hierarchy = new cvModule.Mat();
      cvModule.findContours(
        edges,
        contours,
        hierarchy,
        cvModule.RETR_EXTERNAL,
        cvModule.CHAIN_APPROX_SIMPLE,
      );

      const imageArea = info.width * info.height;
      const regions = this.filterValidRegions(cvModule, contours, imageArea);

      // Sort by area descending
      regions.sort((a, b) => b.area - a.area);

      // Reject overlapping/near-duplicate regions
      const filteredRegions = this.removeOverlappingRegions(regions);

      // Clean up OpenCV mats
      mat.delete();
      edges.delete();
      contours.delete();
      hierarchy.delete();

      // Extract crops using sharp
      const crops: CardRegion[] = [];
      for (const region of filteredRegions) {
        const cropBuffer = await sharp(normalizedPage)
          .extract({
            left: region.rect.x,
            top: region.rect.y,
            width: region.rect.width,
            height: region.rect.height,
          })
          .toBuffer();

        crops.push({
          buffer: cropBuffer,
          metadata: {
            x: region.rect.x,
            y: region.rect.y,
            width: region.rect.width,
            height: region.rect.height,
            area: region.area,
            aspectRatio: region.aspectRatio,
            rectangularity: region.rectangularity,
          },
        });
      }

      return {
        normalizedPage,
        regions: crops,
      };
    } catch (error: any) {
      this.logger.warn(
        `Layout analysis failed, falling back to basic preprocessor: ${error.message}`,
      );
      return {
        normalizedPage,
        regions: [], // No crops available
      };
    }
  }
}
