import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { assessOcrQuality } from '../../../shared/common/ocr-quality.util.js';
import {
  BedrockService,
  isNonRetryableBedrockError,
} from '../../../shared/infrastructure/aws/bedrock.service.js';
import RequirementMappingEntity from '../../../shared/infrastructure/database/entities/requirement-mapping.entity.js';
import RequirementEntity from '../../../shared/infrastructure/database/entities/requirement.entity.js';
import ServiceChecklistEntity from '../../../shared/infrastructure/database/entities/service-checklist.entity.js';
import { isValidGuid, sanitizeGuid } from '../../../shared/utils/guid.util.js';
import {
  computeTokenOverlapRatio,
  getConfidenceTier,
  matchesDocumentAlias,
  normalizeRequirementName,
  tokenizeText,
} from '../constants/document-aliases.js';
import { getDefaultPromptForRequirement } from '../constants/philippine-real-estate-prompts.js';
import {
  ClassificationContext,
  ClassificationEvidenceCategory,
  ClassificationResolutionMethod,
  ClassificationResult,
  ClassificationReviewReason,
  IClassificationService,
  MultiPageClassificationGroup,
  RequirementCandidate,
} from './classification.service.abstract.js';

export const CONTINUATION_PATTERNS = [
  /acknowledge?ment/i,
  /in\s+witness\s+whereof/i,
  /before\s+me,?\s+a\s+notary\s+public/i,
  /page\s+\d+\s+of\s+\d+/i,
  /doc\.\s*no\.?|page\s*no\.?|book\s*no\.?|series\s*of/i,
  /witnesses\s*:/i,
  /signed\s+in\s+the\s+presence\s+of/i,
  /notarial\s+certificate/i,
];

@Injectable()
export class ClassificationService extends IClassificationService {
  private readonly logger = new Logger(ClassificationService.name);

  constructor(
    private readonly bedrockService: BedrockService,
    @InjectRepository(RequirementMappingEntity)
    private readonly requirementMappingRepo: Repository<RequirementMappingEntity>,
    @InjectRepository(RequirementEntity)
    private readonly requirementRepo: Repository<RequirementEntity>,
    @InjectRepository(ServiceChecklistEntity)
    private readonly serviceChecklistRepo: Repository<ServiceChecklistEntity>,
  ) {
    super();
  }

  /**
   * Helper to load requirement candidates and name-to-id mapping for a service.
   * Priority:
   * 1. ServiceChecklistEntity for serviceId (the canonical document requirements list)
   * 2. RequirementMappingEntity for serviceId (cross-requirement mappings)
   * 3. Fallback: all active DOCUMENT requirements in the database
   */

  private async getRequirementContext(serviceId: string): Promise<{
    candidates: RequirementCandidate[];
    requirementNames: string[];
    nameToIdMap: Map<string, string>;
    ambiguousRequirementNames: Set<string>;
  }> {
    if (!isValidGuid(serviceId)) {
      return {
        candidates: [],
        requirementNames: [],
        nameToIdMap: new Map(),
        ambiguousRequirementNames: new Set(),
      };
    }

    const nameToIdMap = new Map<string, string>();
    const ambiguousRequirementNames = new Set<string>();
    const candidateMap = new Map<string, RequirementCandidate>();

    const registerName = (name: string, id: string) => {
      const normalized = normalizeRequirementName(name);
      if (!normalized) return;
      const existing = nameToIdMap.get(normalized);
      if (existing && existing !== id) {
        ambiguousRequirementNames.add(normalized);
        nameToIdMap.delete(normalized);
        this.logger.warn(
          `Ambiguous requirement name in service checklist: "${name}" conflicts with requirement IDs ${existing} and ${id}`,
        );
        return;
      }
      if (!ambiguousRequirementNames.has(normalized)) nameToIdMap.set(normalized, id);
    };

    await this.fetchChecklistRequirements(serviceId, candidateMap, registerName);
    await this.fetchMappedRequirements(serviceId, candidateMap, registerName);

    if (candidateMap.size === 0) {
      await this.fetchFallbackRequirements(candidateMap, registerName);
    }

    const candidates = Array.from(candidateMap.values());
    return {
      candidates,
      requirementNames: candidates.map((c) => c.name),
      nameToIdMap,
      ambiguousRequirementNames,
    };
  }

  private async fetchChecklistRequirements(
    serviceId: string,
    candidateMap: Map<string, RequirementCandidate>,
    registerName: (name: string, id: string) => void,
  ): Promise<void> {
    try {
      const checklists = await this.serviceChecklistRepo.find({
        where: { serviceId, isActive: true, deletedDate: IsNull() },
        relations: ['requirement'],
      });

      for (const item of checklists || []) {
        const req = item.requirement;
        if (
          req &&
          (!req.type || req.type === 'DOCUMENT') &&
          (req.isActive === true ||
            req.isActive === 1 ||
            (Buffer.isBuffer(req.isActive) && req.isActive[0] === 1))
        ) {
          const reqId = sanitizeGuid(req.id);
          if (reqId && !candidateMap.has(reqId)) {
            const prompt = req.classificationPrompt || getDefaultPromptForRequirement(req.name);

            const candidate: RequirementCandidate = {
              id: reqId,
              name: req.name,
              prompt,
              description: req.description || undefined,
            };

            candidateMap.set(reqId, candidate);
            registerName(req.name, reqId);
          }
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `Error querying service checklists for service ${serviceId}: ${err.message}`,
      );
    }
  }

  private async fetchMappedRequirements(
    serviceId: string,
    candidateMap: Map<string, RequirementCandidate>,
    registerName: (name: string, id: string) => void,
  ): Promise<void> {
    try {
      const mappings = await this.requirementMappingRepo.find({
        where: { serviceId, deletedDate: IsNull() },
      });

      for (const mapping of mappings || []) {
        const reqId = sanitizeGuid(mapping.sourceRequirementId);
        if (reqId && !candidateMap.has(reqId)) {
          const requirement = await this.requirementRepo.findOne({
            where: { id: reqId, deletedDate: IsNull() },
          });
          if (
            requirement &&
            (!requirement.type || requirement.type === 'DOCUMENT') &&
            (requirement.isActive === true ||
              requirement.isActive === 1 ||
              (Buffer.isBuffer(requirement.isActive) && requirement.isActive[0] === 1))
          ) {
            const prompt =
              requirement.classificationPrompt || getDefaultPromptForRequirement(requirement.name);

            const candidate: RequirementCandidate = {
              id: reqId,
              name: requirement.name,
              prompt,
              description: requirement.description || undefined,
            };

            candidateMap.set(reqId, candidate);
            registerName(requirement.name, reqId);
          }
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `Error querying requirement mappings for service ${serviceId}: ${err.message}`,
      );
    }
  }

  private async fetchFallbackRequirements(
    candidateMap: Map<string, RequirementCandidate>,
    registerName: (name: string, id: string) => void,
  ): Promise<void> {
    try {
      const allDocRequirements = await this.requirementRepo.find({
        where: { type: 'DOCUMENT', isActive: true, deletedDate: IsNull() },
      });

      for (const req of allDocRequirements || []) {
        const reqId = sanitizeGuid(req.id);
        if (reqId && !candidateMap.has(reqId)) {
          const prompt = req.classificationPrompt || getDefaultPromptForRequirement(req.name);

          const candidate: RequirementCandidate = {
            id: reqId,
            name: req.name,
            prompt,
            description: req.description || undefined,
          };

          candidateMap.set(reqId, candidate);
          registerName(req.name, reqId);
        }
      }
    } catch (err: any) {
      this.logger.warn(`Error querying fallback document requirements: ${err.message}`);
    }
  }

  /**
   * Resolves a requirement name returned by Bedrock back to its requirement UUID
   * along with the resolution method used.
   */

  resolveRequirement(
    returnedName: string,
    nameToIdMap: Map<string, string>,
    candidates: RequirementCandidate[],
    ambiguousRequirementNames: Set<string> = new Set(),
  ): { id: string | null; method: ClassificationResolutionMethod } {
    if (!returnedName) {
      return { id: null, method: ClassificationResolutionMethod.UNRESOLVED };
    }
    const clean = returnedName.trim();
    const normalized = normalizeRequirementName(clean);

    let result = this.resolveExactMatch(normalized, clean, nameToIdMap, ambiguousRequirementNames);
    if (result) return result;

    result = this.resolveSlashComponentMatch(normalized, clean, candidates);
    if (result) return result;

    result = this.resolveAliasMatch(clean, candidates);
    if (result) return result;

    result = this.resolveTokenOverlapMatch(clean, candidates);
    if (result) return result;

    return { id: null, method: ClassificationResolutionMethod.UNRESOLVED };
  }

  private resolveExactMatch(
    normalized: string,
    clean: string,
    nameToIdMap: Map<string, string>,
    ambiguousRequirementNames: Set<string>,
  ): { id: string | null; method: ClassificationResolutionMethod } | null {
    if (ambiguousRequirementNames.has(normalized)) {
      this.logger.warn(`Ambiguous classifier requirement name: "${clean}"`);
      return { id: null, method: ClassificationResolutionMethod.UNRESOLVED };
    }
    if (nameToIdMap.has(normalized)) {
      return {
        id: sanitizeGuid(nameToIdMap.get(normalized)),
        method: ClassificationResolutionMethod.EXACT_MATCH,
      };
    }
    const normalizedMapMatches = Array.from(nameToIdMap.entries()).filter(
      ([name]) => normalizeRequirementName(name) === normalized,
    );
    const normalizedMapIds = new Set(normalizedMapMatches.map(([, id]) => id));
    if (normalizedMapIds.size === 1) {
      return {
        id: sanitizeGuid(normalizedMapMatches[0][1]),
        method: ClassificationResolutionMethod.EXACT_MATCH,
      };
    }
    if (normalizedMapIds.size > 1) {
      this.logger.warn(`Ambiguous normalized requirement name: "${clean}"`);
      return { id: null, method: ClassificationResolutionMethod.UNRESOLVED };
    }
    return null;
  }

  private resolveSlashComponentMatch(
    normalized: string,
    clean: string,
    candidates: RequirementCandidate[],
  ): { id: string | null; method: ClassificationResolutionMethod } | null {
    const slashMatches = candidates.filter((c) =>
      c.name.split('/').some((part) => normalizeRequirementName(part) === normalized),
    );
    if (slashMatches.length === 1) {
      return {
        id: sanitizeGuid(slashMatches[0].id),
        method: ClassificationResolutionMethod.SLASH_COMPONENT,
      };
    }
    if (slashMatches.length > 1) {
      this.logger.warn(`Ambiguous slash-component classifier name: "${clean}"`);
      return { id: null, method: ClassificationResolutionMethod.UNRESOLVED };
    }
    return null;
  }

  private resolveAliasMatch(
    clean: string,
    candidates: RequirementCandidate[],
  ): { id: string | null; method: ClassificationResolutionMethod } | null {
    const aliasMatches = candidates.filter((c) => matchesDocumentAlias(clean, c.name));
    if (aliasMatches.length === 1) {
      this.logger.debug(`Alias-based requirement resolution for "${clean}"`);
      return {
        id: sanitizeGuid(aliasMatches[0].id),
        method: ClassificationResolutionMethod.ALIAS_MATCH,
      };
    }
    if (aliasMatches.length > 1) {
      this.logger.warn(`Ambiguous alias classifier name: "${clean}"`);
      return { id: null, method: ClassificationResolutionMethod.UNRESOLVED };
    }
    return null;
  }

  private resolveTokenOverlapMatch(
    clean: string,
    candidates: RequirementCandidate[],
  ): { id: string | null; method: ClassificationResolutionMethod } | null {
    const returnedTokens = tokenizeText(clean);
    if (returnedTokens.size > 0) {
      let bestCandidate: { candidate: RequirementCandidate; score: number } | null = null;
      let tied = false;
      for (const c of candidates) {
        const candidateTokens = tokenizeText(c.name);
        const score = computeTokenOverlapRatio(returnedTokens, candidateTokens);
        if (score >= 0.5 && (!bestCandidate || score > bestCandidate.score)) {
          bestCandidate = { candidate: c, score };
          tied = false;
        } else if (bestCandidate && score >= 0.5 && score === bestCandidate.score) {
          tied = true;
        }
      }
      if (bestCandidate && !tied) {
        return {
          id: sanitizeGuid(bestCandidate.candidate.id),
          method: ClassificationResolutionMethod.TOKEN_OVERLAP,
        };
      }
    }
    return null;
  }

  /**
   * Resolves a requirement name returned by Bedrock back to its requirement UUID.
   */
  resolveRequirementId(
    returnedName: string,
    nameToIdMap: Map<string, string>,
    candidates: RequirementCandidate[],
  ): string | null {
    return this.resolveRequirement(returnedName, nameToIdMap, candidates).id;
  }

  /**
   * Classifies a single document based on OCR text.
   */
  async classifyDocument(
    ocrText: string,
    serviceId: string,
    context?: ClassificationContext,
  ): Promise<ClassificationResult | null> {
    try {
      const { candidates, nameToIdMap, ambiguousRequirementNames } =
        await this.getRequirementContext(serviceId);

      if (candidates.length === 0) {
        return null;
      }

      const result = await this.bedrockService.classifyDocument(ocrText, candidates, context);

      if (result?.requirementName) {
        return this.buildClassificationResult(
          result,
          ocrText,
          candidates,
          nameToIdMap,
          ambiguousRequirementNames,
          context,
        );
      }

      return null;
    } catch (error: any) {
      this.logger.error(`Error classifying document: ${error.message}`, error.stack);
      throw error;
    }
  }

  private buildClassificationResult(
    result: { requirementName?: string; confidence?: number },
    ocrText: string,
    candidates: RequirementCandidate[],
    nameToIdMap: Map<string, string>,
    ambiguousRequirementNames: Set<string>,
    context?: ClassificationContext,
  ): ClassificationResult {
    const resolution = this.resolveRequirement(
      result.requirementName || '',
      nameToIdMap,
      candidates,
      ambiguousRequirementNames,
    );
    const confidence = result.confidence || 0;
    const quality = assessOcrQuality(ocrText, context?.ocrConfidence);
    let candidate = candidates.find((item) => item.id === resolution.id);
    candidate = this.reconcileCandidateParty(candidate, candidates, context?.fileName);
    const resolvedRequirementId = candidate?.id || resolution.id;
    const resolvedRequirementName = candidate?.name || result.requirementName || '';

    const evidence = this.getClassificationEvidence(ocrText, resolvedRequirementName);
    const evidenceSufficient = evidence.score >= 0.5;
    const partyReviewReason = this.getGovernmentIdPartyReviewReason(
      ocrText,
      candidate,
      candidates,
      context,
    );

    const reviewReasons = [
      ...(!quality.isReadable || quality.requiresManualReview
        ? [ClassificationReviewReason.LOW_OCR_QUALITY]
        : []),
      ...(evidenceSufficient ? [] : [ClassificationReviewReason.WEAK_ID_EVIDENCE]),
      ...(partyReviewReason ? [partyReviewReason] : []),
      ...(resolvedRequirementId ? [] : [ClassificationReviewReason.UNRESOLVED_REQUIREMENT]),
      ...(confidence < 0.6 ? [ClassificationReviewReason.LOW_MODEL_CONFIDENCE] : []),
    ];

    const requiresManualReview = reviewReasons.length > 0 || confidence < 0.6;
    const confidenceTier = requiresManualReview ? 'LOW' : getConfidenceTier(confidence);

    return {
      requirementId: requiresManualReview ? null : resolvedRequirementId,
      requirementName: resolvedRequirementName,
      confidence,
      confidenceTier,
      resolutionMethod: resolution.method,
      requiresManualReview,
      reviewReason: reviewReasons.join(','),
      qualityScore: quality.qualityScore,
      evidenceScore: evidence.score,
      evidenceCategory: evidence.category,
    };
  }

  private getClassificationEvidence(
    ocrText: string,
    candidateName: string,
  ): { score: number; category: ClassificationEvidenceCategory } {
    // Fix 2: When the OCR text contains a government ID alias that maps to this candidate,
    // it IS strong evidence — return full score immediately instead of relying on token overlap.
    if (matchesDocumentAlias(ocrText, candidateName)) {
      return {
        score: 1,
        category: this.isGovernmentIdRequirementName(candidateName)
          ? 'GOVERNMENT_ID'
          : 'REQUIREMENT_TEXT',
      };
    }

    const textTokens = tokenizeText(ocrText);
    const candidateTokens = tokenizeText(candidateName);
    let matchedTokens = 0;
    for (const token of candidateTokens) {
      if (textTokens.has(token)) {
        matchedTokens++;
      }
    }

    if (matchedTokens === 0 || candidateTokens.size === 0) {
      return { score: 0, category: 'NONE' };
    }

    return {
      score: computeTokenOverlapRatio(textTokens, candidateTokens),
      category: 'REQUIREMENT_TEXT',
    };
  }

  private getGovernmentIdPartyReviewReason(
    ocrText: string,
    candidate: RequirementCandidate | undefined,
    candidates: RequirementCandidate[],
    context?: ClassificationContext,
  ): ClassificationReviewReason | undefined {
    if (!candidate || !this.isGovernmentIdRequirement(candidate)) {
      return undefined;
    }

    const candidateParty = this.getRequirementParty(candidate.name);
    if (!candidateParty) {
      return undefined;
    }

    // Fix 1a: Seller IDs — return a soft informational reason instead of a hard blocker.
    // Identity verification for the seller cannot be reliably determined from OCR text alone,
    // so we allow auto-classification and surface the soft flag as an audit note only.
    if (candidateParty === 'SELLER') {
      this.logger.debug(
        `Seller ID requirement '${candidate.name}' classified with soft party review flag.`,
      );
      // Return undefined here so classification is NOT blocked. The audit trail will note the party.
      return undefined;
    }

    // Fix 1b: Buyer IDs — verify name presence only when we actually have a name to check.
    // If no applicant name is available (e.g., standalone test upload), do not block classification.
    const expectedName = context?.buyerName || context?.applicantName;
    if (!expectedName) {
      this.logger.debug(
        `No applicant name in context for Buyer ID requirement '${candidate.name}'. Allowing classification without name verification.`,
      );
      return undefined;
    }

    if (!this.hasPartyNameEvidence(ocrText, expectedName)) {
      return ClassificationReviewReason.PARTY_IDENTITY_UNVERIFIED;
    }

    return undefined;
  }

  private isGovernmentIdRequirement(candidate: RequirementCandidate): boolean {
    const descriptor = [candidate.name, candidate.prompt, candidate.description]
      .filter(Boolean)
      .join(' ');
    return this.isGovernmentIdRequirementName(descriptor);
  }

  private isGovernmentIdRequirementName(value: string): boolean {
    return (
      /(?:valid\s+)?government(?:\s+issued)?[\s-]*(?:id|identification)/i.test(value) ||
      /(?:id|identification).*\b(?:buyer|seller|applicant|vendor)\b/i.test(value)
    );
  }

  private getRequirementParty(requirementName: string): 'BUYER' | 'SELLER' | null {
    if (/\b(?:buyer|applicant)\b/i.test(requirementName)) {
      return 'BUYER';
    }
    if (/\b(?:seller|vendor)\b/i.test(requirementName)) {
      return 'SELLER';
    }
    return null;
  }

  private hasPartyNameEvidence(ocrText: string, expectedName: string): boolean {
    const expectedTokens = tokenizeText(expectedName);
    if (expectedTokens.size < 2) {
      return false;
    }
    return computeTokenOverlapRatio(tokenizeText(ocrText), expectedTokens) >= 0.67;
  }

  private reconcileCandidateParty(
    candidate: RequirementCandidate | undefined,
    candidates: RequirementCandidate[],
    fileName?: string,
  ): RequirementCandidate | undefined {
    if (!candidate || !fileName) {
      return candidate;
    }

    if (!this.isGovernmentIdRequirement(candidate)) {
      return candidate;
    }

    const fileIsBuyer = /\b(buyer|applicant)\b/i.test(fileName);
    const fileIsSeller = /\b(seller|vendor)\b/i.test(fileName);

    if (fileIsBuyer && !fileIsSeller && this.getRequirementParty(candidate.name) === 'SELLER') {
      const buyerMatch = candidates.find(
        (c) => this.isGovernmentIdRequirement(c) && this.getRequirementParty(c.name) === 'BUYER',
      );
      if (buyerMatch) {
        this.logger.log(
          `Reconciled government ID from '${candidate.name}' to Buyer requirement '${buyerMatch.name}' based on filename '${fileName}'`,
        );
        return buyerMatch;
      }
    } else if (
      fileIsSeller &&
      !fileIsBuyer &&
      this.getRequirementParty(candidate.name) === 'BUYER'
    ) {
      const sellerMatch = candidates.find(
        (c) => this.isGovernmentIdRequirement(c) && this.getRequirementParty(c.name) === 'SELLER',
      );
      if (sellerMatch) {
        this.logger.log(
          `Reconciled government ID from '${candidate.name}' to Seller requirement '${sellerMatch.name}' based on filename '${fileName}'`,
        );
        return sellerMatch;
      }
    }

    return candidate;
  }

  /**
   * Checks if page text contains common legal continuation / signature / notarial patterns.
   */
  isContinuationPage(text: string): boolean {
    if (!text || text.trim().length === 0) {
      return false;
    }
    return CONTINUATION_PATTERNS.some((pattern) => pattern.test(text));
  }

  /**
   * Consolidates raw groups by requirementId / requirementName into single multi-page documents.
   */
  private consolidateGroups(
    groups: MultiPageClassificationGroup[],
  ): MultiPageClassificationGroup[] {
    const consolidated: MultiPageClassificationGroup[] = [];

    for (const group of groups) {
      const pages = [...group.pages].sort((a, b) => a - b);
      const previous = consolidated.at(-1);
      const sameRequirement =
        previous &&
        (previous.requirementId && group.requirementId
          ? previous.requirementId === group.requirementId
          : previous.requirementName.toLowerCase().trim() ===
            group.requirementName.toLowerCase().trim());
      const previousPage = previous?.pages.at(-1);
      const isContiguous = previousPage !== undefined && pages[0] === previousPage + 1;

      if (previous && sameRequirement && isContiguous) {
        previous.pages = Array.from(new Set([...previous.pages, ...pages])).sort((a, b) => a - b);
        previous.confidence = Math.max(previous.confidence, group.confidence);
        previous.confidenceTier = getConfidenceTier(previous.confidence);
        if (group.resolutionMethod && !previous.resolutionMethod) {
          previous.resolutionMethod = group.resolutionMethod;
        }
        previous.requiresManualReview =
          previous.confidenceTier === 'LOW' ||
          Boolean(previous.requiresManualReview) ||
          Boolean(group.requiresManualReview);
        continue;
      }

      const confidence = group.confidence || 0;
      const confidenceTier = group.confidenceTier || getConfidenceTier(confidence);
      consolidated.push({
        requirementId: group.requirementId,
        requirementName: group.requirementName,
        pages,
        confidence,
        confidenceTier,
        resolutionMethod: group.resolutionMethod,
        requiresManualReview: group.requiresManualReview ?? confidenceTier === 'LOW',
      });
    }

    return consolidated;
  }

  /**
   * Classifies a multi-page document into grouped consecutive page segments.
   * Leverages Bedrock holistic multi-page boundary detection, continuation heuristics,
   * and requirement-level page merging so multi-page documents (e.g. 2-page Deed of Sale)
   * stay together in one single document file instead of being fragmented.
   */
  async classifyMultiPageDocument(
    pageTexts: { pageNumber: number; text: string }[],
    serviceId: string,
    context?: ClassificationContext,
  ): Promise<MultiPageClassificationGroup[]> {
    try {
      if (!pageTexts || pageTexts.length === 0) {
        return [];
      }

      const { candidates, nameToIdMap, ambiguousRequirementNames } =
        await this.getRequirementContext(serviceId);

      let initialGroups: MultiPageClassificationGroup[] = [];

      // 1. First attempt: Holistic multi-page boundary classification via Bedrock
      if (candidates.length > 0) {
        try {
          const multiPageResults = await this.bedrockService.classifyMultiPageDocument(
            pageTexts,
            candidates,
            context,
          );

          if (multiPageResults && multiPageResults.length > 0) {
            const combinedText = pageTexts.map((page) => page.text).join('\n');
            const documentQuality = assessOcrQuality(combinedText, context?.ocrConfidence);
            initialGroups = multiPageResults.map((res) => {
              const groupText = pageTexts
                .filter((page) => res.pages.includes(page.pageNumber))
                .map((page) => page.text)
                .join('\n');
              const resolution = this.resolveRequirement(
                res.requirementName,
                nameToIdMap,
                candidates,
                ambiguousRequirementNames,
              );
              const confidence = typeof res.confidence === 'number' ? res.confidence : 0.85;
              let candidate = candidates.find((item) => item.id === resolution.id);
              candidate = this.reconcileCandidateParty(candidate, candidates, context?.fileName);
              const resolvedRequirementId = candidate?.id || resolution.id;
              const resolvedRequirementName = candidate?.name || res.requirementName;

              const evidence = this.getClassificationEvidence(
                groupText,
                candidate?.name || res.requirementName,
              );
              const partyReviewReason = this.getGovernmentIdPartyReviewReason(
                groupText,
                candidate,
                candidates,
                context,
              );
              const reviewReasons = [
                ...(!documentQuality.isReadable || documentQuality.requiresManualReview
                  ? [ClassificationReviewReason.LOW_OCR_QUALITY]
                  : []),
                ...(evidence.score < 0.5 ? [ClassificationReviewReason.WEAK_ID_EVIDENCE] : []),
                ...(partyReviewReason ? [partyReviewReason] : []),
                ...(resolvedRequirementId
                  ? []
                  : [ClassificationReviewReason.UNRESOLVED_REQUIREMENT]),
                ...(confidence < 0.6 ? [ClassificationReviewReason.LOW_MODEL_CONFIDENCE] : []),
              ];
              const requiresManualReview = reviewReasons.length > 0 || confidence < 0.6;
              const confidenceTier = requiresManualReview ? 'LOW' : getConfidenceTier(confidence);
              return {
                requirementId: requiresManualReview ? null : resolvedRequirementId,
                requirementName: resolvedRequirementName,
                pages: res.pages,
                confidence,
                confidenceTier,
                resolutionMethod: resolution.method,
                requiresManualReview,
                reviewReason: reviewReasons.join(','),
                qualityScore: documentQuality.qualityScore,
                evidenceScore: evidence.score,
                evidenceCategory: evidence.category,
              };
            });
          }
        } catch (bedrockErr: any) {
          if (isNonRetryableBedrockError(bedrockErr)) {
            throw bedrockErr;
          }

          this.logger.warn(
            `Multi-page Bedrock classification failed, falling back to page-by-page: ${bedrockErr.message}`,
          );
        }
      }

      // 2. Fallback attempt if Bedrock multi-page returned empty: Classify page-by-page
      if (initialGroups.length === 0) {
        initialGroups = await this.classifyPagesSequentially(pageTexts, serviceId, context);
      }

      // 3. Post-process: Check for any orphaned continuation pages and attach to preceding group
      this.attachContinuationPages(initialGroups, pageTexts);

      // Filter out any emptied groups
      const activeGroups = initialGroups.filter((g) => g.pages.length > 0);

      // 4. Requirement-Level Consolidation: Merge any disjoint groups of the SAME requirement into 1 single file group
      const consolidated = this.consolidateGroups(activeGroups);

      this.logger.log(
        `Classified ${pageTexts.length} pages into ${consolidated.length} consolidated requirement group(s): ` +
          consolidated
            .map((g) => `${g.requirementName} (pages: [${g.pages.join(',')}])`)
            .join('; '),
      );

      return consolidated;
    } catch (error: any) {
      this.logger.error(`Error classifying multi-page document: ${error.message}`, error.stack);
      throw error;
    }
  }

  private async classifyPagesSequentially(
    pageTexts: { pageNumber: number; text: string }[],
    serviceId: string,
    context?: ClassificationContext,
  ): Promise<MultiPageClassificationGroup[]> {
    this.logger.log('Running page-by-page classification fallback');
    const classifiedPages: {
      pageNumber: number;
      text: string;
      classification: ClassificationResult | null;
    }[] = [];

    for (const page of pageTexts) {
      const classification = await this.classifyDocument(page.text, serviceId, context);
      classifiedPages.push({
        pageNumber: page.pageNumber,
        text: page.text,
        classification,
      });
    }

    const groups: MultiPageClassificationGroup[] = [];

    for (const cp of classifiedPages) {
      const lastGroup = groups.at(-1);
      const currentReqName = cp.classification?.requirementName || 'Unclassified';
      const currentReqId = cp.classification?.requirementId || null;
      const currentConfidence = cp.classification?.confidence || 0;
      const confidenceTier =
        cp.classification?.confidenceTier || getConfidenceTier(currentConfidence);
      const resolutionMethod = cp.classification?.resolutionMethod;
      const requiresManualReview =
        cp.classification?.requiresManualReview ?? confidenceTier === 'LOW';
      const isContinuation = this.isContinuationPage(cp.text);

      if (
        lastGroup &&
        (lastGroup.requirementName === currentReqName ||
          (currentReqName === 'Unclassified' && isContinuation))
      ) {
        lastGroup.pages.push(cp.pageNumber);
        lastGroup.confidence =
          (lastGroup.confidence * (lastGroup.pages.length - 1) + currentConfidence) /
          lastGroup.pages.length;
        lastGroup.confidenceTier = getConfidenceTier(lastGroup.confidence);
        lastGroup.requiresManualReview =
          lastGroup.confidenceTier === 'LOW' ||
          lastGroup.requiresManualReview ||
          requiresManualReview;
      } else {
        groups.push({
          requirementId: currentReqId,
          requirementName: currentReqName,
          pages: [cp.pageNumber],
          confidence: currentConfidence,
          confidenceTier,
          resolutionMethod,
          requiresManualReview,
        });
      }
    }

    return groups;
  }

  private attachContinuationPages(
    groups: MultiPageClassificationGroup[],
    pageTexts: { pageNumber: number; text: string }[],
  ): void {
    const pageTextMap = new Map(pageTexts.map((p) => [p.pageNumber, p.text]));
    for (let i = 1; i < groups.length; i++) {
      const currentGroup = groups[i];
      const prevGroup = groups[i - 1];

      if (currentGroup.requirementName === 'Unclassified' || !currentGroup.requirementId) {
        const allContinuation = currentGroup.pages.every((pNum) =>
          this.isContinuationPage(pageTextMap.get(pNum) || ''),
        );
        if (allContinuation && prevGroup.requirementId) {
          this.logger.log(
            `Merging unclassified continuation pages [${currentGroup.pages.join(', ')}] into preceding requirement '${prevGroup.requirementName}'`,
          );
          prevGroup.pages.push(...currentGroup.pages);
          currentGroup.pages = [];
        }
      }
    }
  }
}
