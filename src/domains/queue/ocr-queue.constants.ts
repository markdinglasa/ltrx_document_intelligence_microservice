export { OCR_PROCESSING_QUEUE, OCR_BATCH_QUEUE } from '../../shared/common/ocr-enums.js';

export interface OcrJobData {
  documentId: string;
  transactionId: string;
  transactionServiceId?: string | null;
  serviceId?: string | null;
  userId: string;
  s3Key: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  requirementId?: string | null;
  requirementName?: string | null;
  parentDocumentId?: string | null;
  isReplacement?: boolean;
}

export interface BatchUploadJobData {
  transactionId: string;
  transactionServiceId?: string | null;
  serviceId?: string | null;
  documentId?: string | null;
  requirementId?: string | null;
  userId: string;
  s3Key?: string;
  fileName?: string;
  fileSize?: number;
  fileType?: string;
  files?: { s3Key: string; fileName: string; fileSize: number; fileType: string }[];
}
