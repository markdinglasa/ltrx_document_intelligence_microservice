export enum ClassificationResolutionMethod {
  EXACT_MATCH = 'EXACT_MATCH',
  CODE_MATCH = 'CODE_MATCH',
  SLASH_COMPONENT = 'SLASH_COMPONENT',
  SUBSTRING_MATCH = 'SUBSTRING_MATCH',
  ALIAS_MATCH = 'ALIAS_MATCH',
  TOKEN_OVERLAP = 'TOKEN_OVERLAP',
  UNRESOLVED = 'UNRESOLVED',
}

export interface ClassificationResult {
  requirementId: string | null;
  requirementName: string;
  confidence: number;
  confidenceTier?: 'HIGH' | 'MEDIUM' | 'LOW';
  resolutionMethod?: ClassificationResolutionMethod | string;
  requiresManualReview?: boolean;
}

export interface MultiPageClassificationGroup {
  requirementId: string | null;
  requirementName: string;
  pages: number[];
  confidence: number;
  confidenceTier?: 'HIGH' | 'MEDIUM' | 'LOW';
  resolutionMethod?: ClassificationResolutionMethod | string;
  requiresManualReview?: boolean;
}

export interface ClassificationContext {
  buyerName?: string;
  sellerName?: string;
  applicantName?: string;
  transactionNumber?: string;
}

export interface RequirementCandidate {
  id: string;
  name: string;
  code?: string;
  prompt?: string;
  description?: string;
}

export abstract class IClassificationService {
  /** Classifies a single document based on OCR text. */
  abstract classifyDocument(
    ocrText: string,
    serviceId: string,
    context?: ClassificationContext,
  ): Promise<ClassificationResult | null>;

  /** Classifies a multi-page document into grouped consecutive page segments. */
  abstract classifyMultiPageDocument(
    pageTexts: { pageNumber: number; text: string }[],
    serviceId: string,
    context?: ClassificationContext,
  ): Promise<MultiPageClassificationGroup[]>;
}

