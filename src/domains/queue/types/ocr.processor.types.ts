import { OCRStatus } from 'src/shared/common';

export interface UnreadableDocumentParams {
  documentId: string;
  userId: string;
  transactionId: string;
  requirementName: string;
  fileName: string;
  failureReason: string;
  serviceId?: string | null;
  requirementId?: string | null;
  parentDocumentId?: string | null;
}

export interface OcrProcessResponse {
  success: boolean;
  status: OCRStatus;
  failureReason?: string;
  extractedCount?: number;
}
