import { ProcessBatchDto } from '../dtos/process-batch.dto.js';
import { ProcessCompositeBatchDto } from '../dtos/process-composite.dto.js';
import { ProcessReplacementDto } from '../dtos/process-replacement.dto.js';
import { OCRReasonCode, OCRStatus } from '../../../shared/common/ocr-enums.js';

export abstract class IOcrService {
  /**
   * Process a batch of single-requirement documents
   */
  abstract processBatch(dto: ProcessBatchDto): Promise<{
    success: boolean;
    results: { documentId: string; fileName: string; status: 'QUEUED' | 'REJECTED'; message?: string }[];
  }>;

  /**
   * Process a single replacement document for a failed multi-doc requirement
   */
  abstract processReplacement(dto: ProcessReplacementDto): Promise<{ success: boolean; message: string }>;

  /**
   * Submit a large composite multi-requirement PDF for segregation and batch processing.
   */
  abstract processCompositeBatch(dto: ProcessCompositeBatchDto): Promise<{ success: boolean; message: string }>;

  /**
   * Get OCR statuses for a list of document IDs
   */
  abstract getStatus(documentIds: string[]): Promise<
    {
      documentId: string;
      status: OCRStatus;
      reasonCode: OCRReasonCode | null;
      confidence: number;
      failedReason: string | null;
      canReplace: boolean;
      canRetry: boolean;
      processedDate: Date | null;
    }[]
  >;
}
