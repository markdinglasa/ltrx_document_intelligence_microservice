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

export abstract class IBedrockService {
  /** Classify document text into one of the provided requirement names. */
  abstract classifyDocument(
    ocrText: string,
    requirementNames: string[],
  ): Promise<ClassificationResult | null>;

  /** Classify and segment multi-page document into grouped requirement pages. */
  abstract classifyMultiPageDocument(
    pages: { pageNumber: number; text: string }[],
    requirementNames: string[],
  ): Promise<MultiPageGroupResult[]>;

  /** Extract specific fields from the document text. */
  abstract extractFields(ocrText: string, fieldNames: string[]): Promise<FieldExtractionResult[]>;
}
