export enum ClassificationResolutionMethod {
  EXACT_MATCH = 'EXACT_MATCH',
  SLASH_COMPONENT = 'SLASH_COMPONENT',
  ALIAS_MATCH = 'ALIAS_MATCH',
  TOKEN_OVERLAP = 'TOKEN_OVERLAP',
  UNRESOLVED = 'UNRESOLVED',
}

export enum ClassificationReviewReason {
  LOW_OCR_QUALITY = 'LOW_OCR_QUALITY',
  WEAK_ID_EVIDENCE = 'WEAK_ID_EVIDENCE',
  PARTY_IDENTITY_UNVERIFIED = 'PARTY_IDENTITY_UNVERIFIED',
  UNRESOLVED_REQUIREMENT = 'UNRESOLVED_REQUIREMENT',
  LOW_MODEL_CONFIDENCE = 'LOW_MODEL_CONFIDENCE',
}

export type ClassificationEvidenceCategory =
  | 'GOVERNMENT_ID'
  | 'REQUIREMENT_TEXT'
  | 'NONE';

export interface ClassificationResult {
  requirementId: string | null;
  requirementName: string;
  confidence: number;
  confidenceTier?: 'HIGH' | 'MEDIUM' | 'LOW';
  resolutionMethod?: ClassificationResolutionMethod | string;
  requiresManualReview?: boolean;
  reviewReason?: string;
  evidenceCategory?: ClassificationEvidenceCategory;
  qualityScore?: number;
  evidenceScore?: number;
}

export interface MultiPageClassificationGroup {
  requirementId: string | null;
  requirementName: string;
  pages: number[];
  confidence: number;
  confidenceTier?: 'HIGH' | 'MEDIUM' | 'LOW';
  resolutionMethod?: ClassificationResolutionMethod | string;
  requiresManualReview?: boolean;
  reviewReason?: string;
  evidenceCategory?: ClassificationEvidenceCategory;
  qualityScore?: number;
  evidenceScore?: number;
}

export interface ClassificationContext {
  buyerName?: string;
  sellerName?: string;
  applicantName?: string;
  transactionNumber?: string;
  ocrConfidence?: number;
  fileName?: string;
}

export interface RequirementCandidate {
  id: string;
  name: string;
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
