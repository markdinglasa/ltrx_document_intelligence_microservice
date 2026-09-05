import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { BedrockService } from '../../../shared/infrastructure/aws/bedrock.service.js';
import ExtractedFieldEntity from '../../../shared/infrastructure/database/entities/extracted-field.entity.js';
import RequirementMappingEntity from '../../../shared/infrastructure/database/entities/requirement-mapping.entity.js';
import RequirementEntity from '../../../shared/infrastructure/database/entities/requirement.entity.js';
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
  ) {
    super();
  }

  /**
   * Extracts fields from OCR text based on requirement mappings, attaching isOptional metadata.
   */
  async extractFields(
    ocrText: string,
    requirementId: string,
    serviceId: string,
  ): Promise<ExtractedFieldItem[]> {
    try {
      const mappings = await this.requirementMappingRepo.find({
        where: { sourceRequirementId: requirementId, serviceId: serviceId, deletedDate: IsNull() },
      });

      if (!mappings || mappings.length === 0) {
        return [];
      }

      // Collect target requirement IDs to determine isOptional status
      const targetReqIds = mappings.map((m) => m.targetRequirementId).filter(Boolean);
      let targetReqMap = new Map<string, RequirementEntity>();

      if (targetReqIds.length > 0) {
        const targetReqs = await this.requirementRepo.find({
          where: { id: In(targetReqIds), deletedDate: IsNull() },
        });
        targetReqMap = new Map(targetReqs.map((r) => [r.id, r]));
      }

      const fieldNames = mappings.map((m) => m.sourceFieldName).filter(Boolean);

      if (fieldNames.length === 0) {
        return [];
      }

      // Extract raw values from LLM / Bedrock
      const extracted = await this.bedrockService.extractFields(ocrText, fieldNames);

      // Create a lookup from targetFieldName -> mapping -> targetRequirement
      const mappingByFieldName = new Map<string, RequirementMappingEntity>();
      for (const m of mappings) {
        if (m.sourceFieldName) {
          mappingByFieldName.set(m.sourceFieldName.toLowerCase(), m);
        }
      }

      // Attach isOptional metadata to each extracted field
      return (extracted || []).map((item) => {
        const mapping = mappingByFieldName.get(item.fieldName.toLowerCase());
        const targetReq = mapping ? targetReqMap.get(mapping.targetRequirementId) : undefined;
        const isOptional = targetReq ? targetReq.isOptional : false;

        return {
          fieldName: item.fieldName,
          value: item.value,
          confidence: item.confidence,
          isOptional,
        };
      });
    } catch (error: any) {
      this.logger.error(`Error extracting fields: ${error.message}`, error.stack);
      throw error;
    }
  }

  /**
   * Saves extracted fields to the database.
   * If a field is configured as isOptional === true and no value was found, it skips creating the record.
   */
  async saveExtractedFields(
    documentId: string,
    fields: ExtractedFieldItem[],
  ): Promise<ExtractedFieldEntity[]> {
    try {
      const validFields = (fields || []).filter(
        (field) =>
          field && typeof field.fieldName === 'string' && field.fieldName.trim().length > 0,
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
            `Skipping optional field '${field.fieldName}' for documentId=${documentId} because no value was extracted.`,
          );
          return false;
        }

        return true;
      });

      if (fieldsToPersist.length === 0) {
        return [];
      }

      const entitiesToSave = fieldsToPersist.map((field) => {
        const entity = this.extractedFieldRepo.create({
          documentId,
          fieldName: field.fieldName.trim(),
          fieldValue: field.value === undefined ? null : field.value,
          confidence: typeof field.confidence === 'number' ? field.confidence : null,
          isUserModified: false,
          extractedDate: new Date(),
        });
        return entity;
      });

      return await this.extractedFieldRepo.save(entitiesToSave);
    } catch (error: any) {
      this.logger.error(`Error saving extracted fields: ${error.message}`, error.stack);
      throw error;
    }
  }

  /**
   * Retrieves extracted fields by document ID.
   */
  async getFieldsByDocumentId(documentId: string): Promise<ExtractedFieldEntity[]> {
    try {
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
