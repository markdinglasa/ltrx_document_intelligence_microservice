import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { BedrockService } from '../../../shared/infrastructure/aws/bedrock.service.js';
import ExtractedFieldEntity from '../../../shared/infrastructure/database/entities/extracted-field.entity.js';
import RequirementMappingEntity from '../../../shared/infrastructure/database/entities/requirement-mapping.entity.js';
import RequirementEntity from '../../../shared/infrastructure/database/entities/requirement.entity.js';
import ServiceChecklistEntity from '../../../shared/infrastructure/database/entities/service-checklist.entity.js';
import { isValidGuid } from '../../../shared/utils/guid.util.js';
import { ExtractedFieldItem, IExtractionService } from './extraction.service.abstract.js';

@Injectable()
export class ExtractionService extends IExtractionService {
  private readonly logger = new Logger(ExtractionService.name);

  constructor(
    private readonly bedrockService: BedrockService,
    @InjectRepository(ExtractedFieldEntity)
    private readonly extractedFieldRepo: Repository<ExtractedFieldEntity>,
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
   * Extracts fields from OCR text based on requirement mappings, attaching isOptional metadata.
   */

  async extractFields(
    ocrText: string,
    requirementId: string,
    serviceId?: string | null,
  ): Promise<ExtractedFieldItem[]> {
    try {
      const sourceRequirement = await this.validateExtractionPreconditions(
        requirementId,
        serviceId,
      );
      if (!sourceRequirement) {
        return [];
      }

      const { selectedMappings, targetReqMap } = await this.resolveRequirementMappings(
        requirementId,
        serviceId as string,
      );
      if (selectedMappings.size === 0) {
        return [];
      }

      const fields = this.buildFieldPrompts(selectedMappings, targetReqMap);
      const documentContext = this.buildDocumentContext(sourceRequirement);

      // Extract raw values from LLM / Bedrock
      const extracted = await this.bedrockService.extractFields(ocrText, fields, documentContext);

      return this.mapExtractedResults(selectedMappings, targetReqMap, extracted);
    } catch (error: any) {
      this.logger.error(`Error extracting fields: ${error.message}`, error.stack);
      throw error;
    }
  }

  private async validateExtractionPreconditions(
    requirementId: string,
    serviceId?: string | null,
  ): Promise<RequirementEntity | null> {
    if (!isValidGuid(requirementId)) {
      this.logger.warn(`Skipping field extraction: invalid GUID requirementId='${requirementId}'`);
      return null;
    }

    if (!serviceId || !isValidGuid(serviceId)) {
      this.logger.warn(`Skipping field extraction: invalid GUID serviceId='${String(serviceId)}'`);
      return null;
    }

    const sourceRequirement = await this.requirementRepo.findOne({
      where: { id: requirementId, deletedDate: IsNull() },
    });
    if (sourceRequirement?.type !== 'DOCUMENT' || sourceRequirement.isActive === false) {
      this.logger.warn(
        `Skipping extraction: source requirement is not an active DOCUMENT (${requirementId})`,
      );
      return null;
    }

    const checklistItem = await this.serviceChecklistRepo.findOne({
      where: {
        serviceId,
        requirementId,
        isActive: true,
        deletedDate: IsNull(),
      },
    });
    if (!checklistItem) {
      this.logger.warn(
        `Skipping extraction: requirement ${requirementId} is not on active checklist for service ${String(serviceId)}`,
      );
      return null;
    }

    return sourceRequirement;
  }

  private async resolveRequirementMappings(
    requirementId: string,
    serviceId: string,
  ): Promise<{
    selectedMappings: Map<string, RequirementMappingEntity>;
    targetReqMap: Map<string, RequirementEntity>;
  }> {
    const mappings = await this.requirementMappingRepo.find({
      where: [
        { sourceRequirementId: requirementId, serviceId, deletedDate: IsNull() },
        { sourceRequirementId: requirementId, serviceId: IsNull(), deletedDate: IsNull() },
      ],
    });

    const targetReqIds = [
      ...new Set((mappings || []).map((m) => m.targetRequirementId).filter(isValidGuid)),
    ];
    const targetReqs = targetReqIds.length
      ? await this.requirementRepo.find({
          where: { id: In(targetReqIds), deletedDate: IsNull() },
        })
      : [];
    const targetReqMap = new Map(
      targetReqs
        .filter((target) => target.type === 'INFORMATION' && target.isActive !== false)
        .map((target) => [target.id, target]),
    );

    const selectedMappings = new Map<string, RequirementMappingEntity>();
    for (const mapping of mappings || []) {
      if (!mapping.sourceFieldName?.trim() || !targetReqMap.has(mapping.targetRequirementId)) {
        continue;
      }
      const key = this.normalizeFieldName(mapping.sourceFieldName);
      const current = selectedMappings.get(key);
      if (!current || this.isPreferredMapping(mapping, current, serviceId)) {
        selectedMappings.set(key, mapping);
      }
    }

    return { selectedMappings, targetReqMap };
  }

  private buildFieldPrompts(
    selectedMappings: Map<string, RequirementMappingEntity>,
    targetReqMap: Map<string, RequirementEntity>,
  ): Array<{ name: string; description?: string }> {
    return [...selectedMappings.values()].map((mapping) => {
      const targetReq = targetReqMap.get(mapping.targetRequirementId);
      const description =
        targetReq?.description?.trim() || targetReq?.placeholder?.trim() || undefined;
      return {
        name: mapping.sourceFieldName.trim(),
        description,
      };
    });
  }

  private buildDocumentContext(sourceRequirement: RequirementEntity): string {
    let documentContext = sourceRequirement?.name?.trim() || '';
    if (sourceRequirement?.description?.trim()) {
      documentContext += `\n${sourceRequirement.description.trim()}`;
    }
    return documentContext;
  }

  private mapExtractedResults(
    selectedMappings: Map<string, RequirementMappingEntity>,
    targetReqMap: Map<string, RequirementEntity>,
    extracted: any[],
  ): ExtractedFieldItem[] {
    const extractedByFieldName = new Map<string, any>();
    for (const item of extracted || []) {
      const fieldName = String(item.field || item.fieldName || '').trim();
      const normalizedFieldName = this.normalizeFieldName(fieldName);

      if (!selectedMappings.has(normalizedFieldName)) {
        this.logger.warn(`Discarding unmapped extracted field '${fieldName}'`);
      } else if (!extractedByFieldName.has(normalizedFieldName)) {
        extractedByFieldName.set(normalizedFieldName, item);
      }
    }

    return [...selectedMappings.values()].map((mapping) => {
      const normalizedFieldName = this.normalizeFieldName(mapping.sourceFieldName);
      const item = extractedByFieldName.get(normalizedFieldName);

      const targetReq = targetReqMap.get(mapping.targetRequirementId);
      const isOptional = Boolean(targetReq?.isOptional);
      const placeholder = targetReq?.placeholder?.trim()
        ? targetReq.placeholder.trim()
        : mapping.sourceFieldName.trim();

      return {
        field: mapping.sourceFieldName.trim(),
        value: item?.value ?? null,
        confidence: item?.confidence ?? 0,
        isOptional,
        placeholder,
      };
    });
  }

  private isPreferredMapping(
    candidate: RequirementMappingEntity,
    current: RequirementMappingEntity,
    serviceId?: string | null,
  ): boolean {
    const candidateIsServiceSpecific = Boolean(serviceId && candidate.serviceId === serviceId);
    const currentIsServiceSpecific = Boolean(serviceId && current.serviceId === serviceId);

    if (candidateIsServiceSpecific !== currentIsServiceSpecific) {
      return candidateIsServiceSpecific;
    }

    const candidatePriority = Number(candidate.priority || 0);
    const currentPriority = Number(current.priority || 0);
    if (candidatePriority !== currentPriority) {
      return candidatePriority > currentPriority;
    }

    return String(candidate.id || '').localeCompare(String(current.id || '')) < 0;
  }

  private normalizeFieldName(fieldName: string): string {
    return fieldName
      .replace(/['`’]/g, '')
      .replace(/[^\w\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLocaleLowerCase();
  }

  /**
   * Saves extracted fields to the database.
   * If a field is configured as isOptional === true and no value was found, it skips creating the record.
   */
  private deduplicateExtractedFields(
    fieldsToPersist: ExtractedFieldItem[],
    existingFields: ExtractedFieldEntity[],
  ) {
    const fieldsByKey = new Map<string, ExtractedFieldItem>();
    for (const field of fieldsToPersist) {
      const key = this.normalizeFieldName(field.field);
      if (!fieldsByKey.has(key)) fieldsByKey.set(key, field);
    }

    const canonicalByKey = new Map<string, ExtractedFieldEntity>();
    const duplicatesToDelete: ExtractedFieldEntity[] = [];
    for (const existing of existingFields) {
      const key = this.normalizeFieldName(existing.field);
      const current = canonicalByKey.get(key);
      if (!current || (existing.isUserModified && !current.isUserModified)) {
        if (current) duplicatesToDelete.push(current);
        canonicalByKey.set(key, existing);
      } else {
        duplicatesToDelete.push(existing);
      }
    }

    for (const existing of canonicalByKey.values()) {
      if (!existing.isUserModified) duplicatesToDelete.push(existing);
    }

    return { fieldsByKey, canonicalByKey, duplicatesToDelete };
  }

  async saveExtractedFields(
    documentId: string,
    fields: ExtractedFieldItem[],
  ): Promise<ExtractedFieldEntity[]> {
    try {
      if (!isValidGuid(documentId)) {
        this.logger.warn(`Skipping saveExtractedFields: invalid GUID documentId='${documentId}'`);
        return [];
      }

      const validFields = (fields || []).filter(
        (field) => field && typeof field.field === 'string' && field.field.trim().length > 0,
      );

      if (validFields.length === 0) {
        return [];
      }

      // Filter out optional fields that have no extracted value
      const fieldsToPersist = validFields.filter((field) => {
        const hasValue =
          field.value !== null &&
          field.value !== undefined &&
          typeof field.value === 'string' &&
          field.value.trim().length > 0;

        if (field.isOptional && !hasValue) {
          this.logger.debug(
            `Skipping optional field '${field.field}' for documentId=${documentId} because no value was extracted.`,
          );
          return false;
        }

        return true;
      });

      if (fieldsToPersist.length === 0) {
        return [];
      }

      return await this.withExtractedFieldTransaction(async (repository) => {
        const existingFields = await repository.find({
          where: { documentId, deletedDate: IsNull() },
        });
        const { fieldsByKey, canonicalByKey, duplicatesToDelete } = this.deduplicateExtractedFields(
          fieldsToPersist,
          existingFields,
        );

        const now = new Date();
        const fieldsToDelete = [...duplicatesToDelete];
        const entitiesToSave = [...fieldsByKey.entries()].flatMap(([key, field]) => {
          const existing = canonicalByKey.get(key);
          if (existing?.isUserModified) return [];
          if (existing) fieldsToDelete.push(existing);

          return [
            repository.create({
              documentId,
              field: field.field.trim().replace(/\s+/g, ' '),
              value: field.value === undefined ? null : field.value,
              confidence: typeof field.confidence === 'number' ? field.confidence : null,
              isUserModified: false,
              extractedDate: now,
              placeholder: field.placeholder?.trim() || field.field.trim(),
            }),
          ];
        });

        const uniqueFieldsToDelete = [
          ...new Map(fieldsToDelete.map((field) => [field.id, field])).values(),
        ];
        uniqueFieldsToDelete.forEach((field) => {
          field.deletedDate = now;
        });
        if (uniqueFieldsToDelete.length > 0) {
          await repository.save(uniqueFieldsToDelete);
        }

        const saved = entitiesToSave.length > 0 ? await repository.save(entitiesToSave) : [];
        const preserved = [...fieldsByKey.keys()]
          .map((key) => canonicalByKey.get(key))
          .filter((field): field is ExtractedFieldEntity => Boolean(field?.isUserModified));
        return [...preserved, ...saved];
      });
    } catch (error: any) {
      this.logger.error(`Error saving extracted fields: ${error.message}`, error.stack);
      throw error;
    }
  }

  private async withExtractedFieldTransaction<T>(
    callback: (repository: Repository<ExtractedFieldEntity>) => Promise<T>,
  ): Promise<T> {
    const manager = this.extractedFieldRepo.manager;
    if (!manager?.transaction) return callback(this.extractedFieldRepo);

    return manager.transaction(async (transactionManager) => {
      const repository = transactionManager.getRepository
        ? transactionManager.getRepository(ExtractedFieldEntity)
        : this.extractedFieldRepo;
      return callback(repository);
    });
  }

  /**
   * Retrieves extracted fields by document ID.
   */
  async getFieldsByDocumentId(documentId: string): Promise<ExtractedFieldEntity[]> {
    try {
      if (!isValidGuid(documentId)) {
        return [];
      }
      return await this.extractedFieldRepo.find({
        where: { documentId, deletedDate: IsNull() },
      });
    } catch (error: any) {
      this.logger.error(`Error getting fields: ${error.message}`, error.stack);
      throw error;
    }
  }

  /**
   * Soft-deletes extracted fields by document ID.
   */
  async deleteFieldsByDocumentId(documentId: string): Promise<void> {
    try {
      if (!isValidGuid(documentId)) {
        return;
      }
      const fields = await this.getFieldsByDocumentId(documentId);
      if (fields.length > 0) {
        const now = new Date();
        fields.forEach((f) => {
          f.deletedDate = now;
        });
        await this.extractedFieldRepo.save(fields);
      }
    } catch (error: any) {
      this.logger.error(`Error deleting fields: ${error.message}`, error.stack);
      throw error;
    }
  }

  /**
   * Checks if any fields have been modified by the user.
   */
  async checkUserModifiedFields(documentId: string): Promise<boolean> {
    try {
      if (!isValidGuid(documentId)) {
        return false;
      }
      const count = await this.extractedFieldRepo.count({
        where: { documentId, isUserModified: true, deletedDate: IsNull() },
      });
      return count > 0;
    } catch (error: any) {
      this.logger.error(`Error checking user modified fields: ${error.message}`, error.stack);
      throw error;
    }
  }
}
