import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { BedrockService } from '../../../shared/infrastructure/aws/bedrock.service.js';
import ExtractedFieldEntity from '../../../shared/infrastructure/database/entities/extracted-field.entity.js';
import RequirementMappingEntity from '../../../shared/infrastructure/database/entities/requirement-mapping.entity.js';
import RequirementEntity from '../../../shared/infrastructure/database/entities/requirement.entity.js';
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
      if (!isValidGuid(requirementId)) {
        this.logger.warn(
          `Skipping field extraction: invalid GUID requirementId='${requirementId}'`,
        );
        return [];
      }

      if (serviceId !== undefined && serviceId !== null && !isValidGuid(serviceId)) {
        this.logger.warn(
          `Skipping field extraction: invalid GUID serviceId='${serviceId}'`,
        );
        return [];
      }

      const hasValidServiceId = Boolean(serviceId && isValidGuid(serviceId));

      const mappings = await this.requirementMappingRepo.find({
        where: hasValidServiceId
          ? [
              { sourceRequirementId: requirementId, serviceId: serviceId!, deletedDate: IsNull() },
              { sourceRequirementId: requirementId, serviceId: IsNull(), deletedDate: IsNull() },
            ]
          : { sourceRequirementId: requirementId, deletedDate: IsNull() },
      });

      const requirement = await this.requirementRepo.findOne({
        where: { id: requirementId, deletedDate: IsNull() },
      });

      let fieldNames: string[] = [];
      let targetReqMap = new Map<string, RequirementEntity>();
      const mappingByFieldName = new Map<string, RequirementMappingEntity>();

      if (mappings && mappings.length > 0) {
        // Collect target requirement IDs to determine isOptional status
        const targetReqIds = mappings.map((m) => m.targetRequirementId).filter(isValidGuid);

        if (targetReqIds.length > 0) {
          const targetReqs = await this.requirementRepo.find({
            where: { id: In(targetReqIds), deletedDate: IsNull() },
          });
          targetReqMap = new Map(targetReqs.map((r) => [r.id, r]));
        }

        const selectedMappings = new Map<string, RequirementMappingEntity>();
        for (const mapping of mappings) {
          const fieldName = mapping.sourceFieldName || mapping.targetFieldName;
          if (!fieldName) continue;

          const key = fieldName.toLowerCase().trim();
          const current = selectedMappings.get(key);
          if (!current || this.isPreferredMapping(mapping, current, serviceId)) {
            selectedMappings.set(key, mapping);
          }
        }

        for (const mapping of selectedMappings.values()) {
          const fieldName = mapping.sourceFieldName || mapping.targetFieldName;
          if (fieldName) {
            fieldNames.push(fieldName);
            mappingByFieldName.set(fieldName.toLowerCase().trim(), mapping);
          }
        }
      }

      // Fallback: If no database mappings found, use default standard fields for requirement
      if (fieldNames.length === 0 && requirement) {
        fieldNames = this.getDefaultFieldsForRequirement(
          requirement.requirementCode,
          requirement.name,
        );
      }

      if (fieldNames.length === 0) {
        return [];
      }

      // Extract raw values from LLM / Bedrock
      const extracted = await this.bedrockService.extractFields(ocrText, fieldNames);

      // Attach isOptional metadata to each extracted field
      return (extracted || []).map((item) => {
        const fieldName = String(item.field || (item as any).fieldName || '').trim();
        const mapping = mappingByFieldName.get(fieldName.toLowerCase());
        const targetReq = mapping ? targetReqMap.get(mapping.targetRequirementId) : undefined;
        const isOptional = targetReq ? targetReq.isOptional : false;
        const placeholder = targetReq && targetReq.isActive !== false && targetReq.placeholder?.trim()
          ? targetReq.placeholder.trim()
          : fieldName;

        return {
          field: fieldName,
          value: item.value,
          confidence: item.confidence,
          isOptional,
          placeholder,
        };
      });
    } catch (error: any) {
      this.logger.error(`Error extracting fields: ${error.message}`, error.stack);
      throw error;
    }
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

  private getDefaultFieldsForRequirement(
    requirementCode?: string,
    requirementName?: string,
  ): string[] {
    const code = (requirementCode || '').toUpperCase();
    const name = (requirementName || '').toLowerCase();

    if (
      code.includes('TTR-REQ-001') ||
      code.includes('CEM-REQ-003') ||
      code.includes('CEM-REQ-006') ||
      code.includes('EJS-REQ-004') ||
      code.includes('REM-REQ-001') ||
      code.includes('CTCTD-REQ-003') ||
      name.includes('certificate of title') ||
      name.includes('title')
    ) {
      return [
        'Title No.',
        'Client Name',
        'RD Location',
        'Address of the property',
        'Title Type',
        'Lot Number',
        'Block Number',
        'Survey Number',
      ];
    }

    if (
      code.includes('TTR-REQ-003') ||
      code.includes('DOC-002') ||
      name.includes('deed of absolute sale') ||
      name.includes('deed of sale')
    ) {
      return [
        'Vendor/Seller',
        'Vendee/Buyer',
        'Title No.',
        'Consideration/Amount',
        'Notarization Date',
        'Notary Public',
      ];
    }

    if (
      code.includes('TTR-REQ-002') ||
      code.includes('DOC-003') ||
      name.includes('special power of attorney') ||
      name.includes('spa')
    ) {
      return ['Principal', 'Attorney-in-fact', 'Notarization Date', 'Notary Public'];
    }

    if (
      code.includes('TTR-REQ-006') ||
      code.includes('DOC-004') ||
      name.includes('tax declaration') ||
      name.includes('tax clearance')
    ) {
      return [
        'Tax Declaration Number',
        'PIN',
        'Owner Name',
        'Assessed Value',
        'Market Value',
        'Property Location',
      ];
    }

    if (
      code.includes('TTR-REQ-004') ||
      code.includes('TTR-REQ-005') ||
      code.includes('DOC-005') ||
      name.includes('receipt') ||
      name.includes('payment')
    ) {
      return ['OR Number', 'Payor', 'Amount Paid', 'Payment Date'];
    }

    if (
      code.includes('TTR-REQ-007') ||
      code.includes('TTR-REQ-008') ||
      name.includes('government issued-id') ||
      name.includes('valid id') ||
      name.includes('id with')
    ) {
      return ['ID Type', 'ID Number', 'Full Name', 'Date of Birth', 'Address'];
    }

    return [];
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

      // Clean-before-write: soft-delete existing un-modified fields for this documentId to guarantee idempotency
      const existingFields = await this.extractedFieldRepo.find({
        where: { documentId, isUserModified: false, deletedDate: IsNull() },
      });
      if (existingFields.length > 0) {
        const now = new Date();
        existingFields.forEach((f) => {
          f.deletedDate = now;
        });
        await this.extractedFieldRepo.save(existingFields);
      }

      const entitiesToSave = fieldsToPersist.map((field) => {
        const entity = this.extractedFieldRepo.create({
          documentId,
          field: field.field.trim(),
          value: field.value === undefined ? null : field.value,
          confidence: typeof field.confidence === 'number' ? field.confidence : null,
          isUserModified: false,
          extractedDate: new Date(),
          placeholder: field.placeholder?.trim() || field.field.trim(),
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
