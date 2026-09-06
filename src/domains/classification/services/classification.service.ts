import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { BedrockService } from '../../../shared/infrastructure/aws/bedrock.service.js';
import RequirementMappingEntity from '../../../shared/infrastructure/database/entities/requirement-mapping.entity.js';
import RequirementEntity from '../../../shared/infrastructure/database/entities/requirement.entity.js';
import { isValidGuid, sanitizeGuid } from '../../../shared/utils/guid.util.js';
import {
  ClassificationResult,
  IClassificationService,
  MultiPageClassificationGroup,
} from './classification.service.abstract.js';

export const CONTINUATION_PATTERNS = [
  /acknowledg[e]?ment/i,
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
  ) {
    super();
  }

  /**
   * Helper to load requirement candidates and name-to-id mapping for a service.
   */
  private async getRequirementContext(serviceId: string): Promise<{
    requirementNames: string[];
    nameToIdMap: Map<string, string>;
  }> {
    if (!isValidGuid(serviceId)) {
      return {
        requirementNames: [],
        nameToIdMap: new Map(),
      };
    }

    const mappings = await this.requirementMappingRepo.find({
      where: { serviceId, deletedDate: IsNull() },
    });

    const requirementNameSet = new Set<string>();
    const nameToIdMap = new Map<string, string>();

    for (const mapping of mappings || []) {
      const reqId = sanitizeGuid(mapping.sourceRequirementId);
      if (reqId) {
        const requirement = await this.requirementRepo.findOne({ where: { id: reqId } });
        const reqName = requirement?.name;
        if (reqName) {
          requirementNameSet.add(reqName);
          nameToIdMap.set(reqName, reqId);
          nameToIdMap.set(reqName.toLowerCase().trim(), reqId);
        }
      }
    }

    return {
      requirementNames: Array.from(requirementNameSet),
      nameToIdMap,
    };
  }

  /**
   * Classifies a single document based on OCR text.
   */
  async classifyDocument(ocrText: string, serviceId: string): Promise<ClassificationResult | null> {
    try {
      const { requirementNames, nameToIdMap } = await this.getRequirementContext(serviceId);

      if (requirementNames.length === 0) {
        return null;
      }

      const result = await this.bedrockService.classifyDocument(ocrText, requirementNames);

      if (result?.requirementName) {
        const rawReqId =
          nameToIdMap.get(result.requirementName) ||
          nameToIdMap.get(result.requirementName.toLowerCase().trim()) ||
          null;
        const reqId = sanitizeGuid(rawReqId);
        return {
          requirementId: reqId,
          requirementName: result.requirementName,
          confidence: result.confidence || 0,
        };
      }

      return null;
    } catch (error: any) {
      this.logger.error(`Error classifying document: ${error.message}`, error.stack);
      throw error;
    }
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
    const consolidatedMap = new Map<string, MultiPageClassificationGroup>();

    for (const group of groups) {
      const key = group.requirementId
        ? `id:${group.requirementId}`
        : `name:${group.requirementName.toLowerCase().trim()}`;

      if (consolidatedMap.has(key)) {
        const existing = consolidatedMap.get(key)!;
        // Merge and deduplicate pages
        const mergedPages = Array.from(new Set([...existing.pages, ...group.pages])).sort(
          (a, b) => a - b,
        );
        existing.pages = mergedPages;
        existing.confidence = Math.max(existing.confidence, group.confidence);
      } else {
        consolidatedMap.set(key, {
          requirementId: group.requirementId,
          requirementName: group.requirementName,
          pages: [...group.pages].sort((a, b) => a - b),
          confidence: group.confidence,
        });
      }
    }

    return Array.from(consolidatedMap.values());
  }

  /**
   * Classifies a multi-page document into grouped consecutive page segments.
   * Leverages Bedrock holistic multi-page boundary detection, continuation heuristics,
   * and requirement-level page merging so multi-page documents (e.g. 2-page Deed of Sale)
   * stay together in one single document file instead of being fragmented.
   */
  // SONARQUBE ISSUE: Refactor this function to reduce its Cognitive Complexity from 26 to the 15 allowed. [+17 locations]sonarqube(typescript:S3776)
  async classifyMultiPageDocument(
    pageTexts: { pageNumber: number; text: string }[],
    serviceId: string,
  ): Promise<MultiPageClassificationGroup[]> {
    try {
      if (!pageTexts || pageTexts.length === 0) {
        return [];
      }

      const { requirementNames, nameToIdMap } = await this.getRequirementContext(serviceId);

      let initialGroups: MultiPageClassificationGroup[] = [];

      // 1. First attempt: Holistic multi-page boundary classification via Bedrock
      if (requirementNames.length > 0) {
        try {
          const multiPageResults = await this.bedrockService.classifyMultiPageDocument(
            pageTexts,
            requirementNames,
          );

          if (multiPageResults && multiPageResults.length > 0) {
            initialGroups = multiPageResults.map((res) => {
              const rawReqId =
                nameToIdMap.get(res.requirementName) ||
                nameToIdMap.get(res.requirementName.toLowerCase().trim()) ||
                null;
              const reqId = sanitizeGuid(rawReqId);
              return {
                requirementId: reqId,
                requirementName: res.requirementName,
                pages: res.pages,
                confidence: res.confidence,
              };
            });
          }
        } catch (bedrockErr: any) {
          this.logger.warn(
            `Multi-page Bedrock classification failed, falling back to page-by-page: ${bedrockErr.message}`,
          );
        }
      }

      // 2. Fallback attempt if Bedrock multi-page returned empty: Classify page-by-page
      if (initialGroups.length === 0) {
        this.logger.log('Running page-by-page classification fallback');
        const classifiedPages: {
          pageNumber: number;
          text: string;
          classification: ClassificationResult | null;
        }[] = [];

        for (const page of pageTexts) {
          const classification = await this.classifyDocument(page.text, serviceId);
          classifiedPages.push({
            pageNumber: page.pageNumber,
            text: page.text,
            classification,
          });
        }

        // Build groups from sequential pages
        for (const element of classifiedPages) {
          const cp = element;
          const lastGroup = initialGroups.at(-1);
          const currentReqName = cp.classification?.requirementName || 'Unclassified';
          const currentReqId = cp.classification?.requirementId || null;
          const currentConfidence = cp.classification?.confidence || 0;

          // Check if current page is a continuation of the previous page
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
          } else {
            initialGroups.push({
              requirementId: currentReqId,
              requirementName: currentReqName,
              pages: [cp.pageNumber],
              confidence: currentConfidence,
            });
          }
        }
      }

      // 3. Post-process: Check for any orphaned continuation pages and attach to preceding group
      const pageTextMap = new Map(pageTexts.map((p) => [p.pageNumber, p.text]));
      for (let i = 1; i < initialGroups.length; i++) {
        const currentGroup = initialGroups[i];
        const prevGroup = initialGroups[i - 1];

        // If current group is Unclassified and its pages exhibit continuation patterns, merge into prevGroup
        if (currentGroup.requirementName === 'Unclassified' || !currentGroup.requirementId) {
          const allContinuation = currentGroup.pages.every((pNum) =>
            this.isContinuationPage(pageTextMap.get(pNum) || ''),
          );
          if (allContinuation && prevGroup.requirementId) {
            this.logger.log(
              `Merging unclassified continuation pages [${currentGroup.pages.join(', ')}] into preceding requirement '${prevGroup.requirementName}'`,
            );
            prevGroup.pages.push(...currentGroup.pages);
            currentGroup.pages = []; // marked for removal
          }
        }
      }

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
}
