export interface ClassificationResult {
  requirementName: string;
  confidence: number;
}

export interface MultiPageGroupResult {
  requirementName: string;
  pages: number[];
  confidence: number;
}

export interface FieldExtractionResult {
  field: string;
  value: string | null;
  confidence: number;
}

export interface RequirementCandidate {
  name: string;
  prompt?: string;
  description?: string;
}

export interface FieldExtractionRequest {
  name: string;
  description?: string;
}

export interface ClassificationContext {
  buyerName?: string;
  sellerName?: string;
  applicantName?: string;
  transactionNumber?: string;
  fileName?: string;
}

export abstract class IBedrockService {
  /** Classify document text into one of the provided requirement names or candidate objects. */
  abstract classifyDocument(
    ocrText: string,
    candidates: (RequirementCandidate | string)[],
    context?: ClassificationContext,
  ): Promise<ClassificationResult | null>;

  /** Classify and segment multi-page document into grouped requirement pages. */
  abstract classifyMultiPageDocument(
    pages: { pageNumber: number; text: string }[],
    candidates: (RequirementCandidate | string)[],
    context?: ClassificationContext,
  ): Promise<MultiPageGroupResult[]>;

  /** Extract specific fields from the document text. */
  abstract extractFields(
    ocrText: string,
    fields: (string | FieldExtractionRequest)[],
    documentContext?: string,
  ): Promise<FieldExtractionResult[]>;
}
