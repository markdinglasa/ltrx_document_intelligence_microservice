import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager, In, IsNull, Not } from 'typeorm';
import DocumentEntity from '../../../shared/infrastructure/database/entities/document.entity.js';
import RequirementEntity from '../../../shared/infrastructure/database/entities/requirement.entity.js';
import { normalizeFileName } from './validation.service.js';

export type RequirementAssignmentSource =
  'DIRECT_UPLOAD' | 'COMPOSITE_UPLOAD' | 'OCR_RECLASSIFICATION';

export interface RequirementAssignmentRequest {
  transactionId: string;
  transactionServiceId?: string | null;
  requirementId: string;
  documentId?: string | null;
  parentDocumentId?: string | null;
  fileName: string;
  fileSize: number;
  contentHash?: string | null;
  source: RequirementAssignmentSource;
}

export interface RequirementAssignmentDecision {
  allowed: boolean;
  outcome: 'ACCEPT' | 'DUPLICATE' | 'MAX_FILES_REACHED';
  category: 'REQUIREMENT' | 'OTHER_FILES';
  requirementId: string | null;
  message?: string;
  existingDocumentId?: string;
  requirementName?: string;
}

@Injectable()
export class RequirementDocumentGuardService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  hashContent(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
  }

  async evaluateAssignment(
    request: RequirementAssignmentRequest,
  ): Promise<RequirementAssignmentDecision> {
    return this.dataSource.transaction((manager) => this.evaluateWithManager(manager, request));
  }

  async withAssignmentGuard<T>(
    request: RequirementAssignmentRequest,
    operation: (decision: RequirementAssignmentDecision, manager: EntityManager) => Promise<T>,
  ): Promise<{ decision: RequirementAssignmentDecision; result: T }> {
    return this.dataSource.transaction(async (manager) => {
      const decision = await this.evaluateWithManager(manager, request);
      const result = await operation(decision, manager);
      return { decision, result };
    });
  }

  private async evaluateWithManager(
    manager: EntityManager,
    request: RequirementAssignmentRequest,
  ): Promise<RequirementAssignmentDecision> {
    const requirementRepository = manager.getRepository(RequirementEntity);
    const documentRepository = manager.getRepository(DocumentEntity);

    const requirement = await requirementRepository.findOne({
      where: { id: request.requirementId, deletedDate: IsNull() },
      lock: { mode: 'pessimistic_write' },
    });

    if (!requirement) {
      return {
        allowed: false,
        outcome: 'MAX_FILES_REACHED',
        category: 'OTHER_FILES',
        requirementId: null,
        message: `Requirement '${request.requirementId}' was not found or is inactive.`,
      };
    }

    const scope = request.transactionServiceId
      ? { transactionServiceId: request.transactionServiceId }
      : { transactionId: request.transactionId };

    const excludedIds: string[] = [];
    if (request.documentId) excludedIds.push(request?.documentId);
    if (request.parentDocumentId) excludedIds.push(request?.parentDocumentId);

    const duplicateWhere: Record<string, unknown> = {
      ...scope,
      deletedDate: IsNull(),
      ...(excludedIds.length > 0 ? { id: Not(In(excludedIds)) } : {}),
    };

    if (request.contentHash) {
      const hashMatch = await documentRepository.findOne({
        where: { ...duplicateWhere, contentHash: request.contentHash },
      });
      if (hashMatch) {
        return this.duplicateDecision(requirement.name, hashMatch.id);
      }
    }

    const legacyCandidates = await documentRepository.find({
      where: {
        ...duplicateWhere,
        fileSize: request.fileSize,
        contentHash: IsNull(),
      },
    });
    const normalizedName = normalizeFileName(request.fileName);
    const legacyMatch = legacyCandidates.find(
      (document) =>
        document.originalFileName &&
        normalizeFileName(document.originalFileName) === normalizedName,
    );
    if (legacyMatch) {
      return this.duplicateDecision(requirement.name, legacyMatch.id);
    }

    const existingDocs = await documentRepository.find({
      where: {
        ...scope,
        requirementId: request.requirementId,
        deletedDate: IsNull(),
        ...(excludedIds.length > 0 ? { id: Not(In(excludedIds)) } : {}),
      },
      select: ['id'],
      order: { createdDate: 'DESC' },
    });
    const maxFiles = requirement.maxFiles ?? 1;
    if (existingDocs.length >= maxFiles) {
      return {
        allowed: false,
        outcome: 'MAX_FILES_REACHED',
        category: 'OTHER_FILES',
        requirementId: null,
        message: `Requirement '${requirement.name}' has reached its maximum allowed file(s) (${maxFiles}).`,
        existingDocumentId: maxFiles === 1 ? existingDocs[0].id : undefined,
        requirementName: requirement.name,
      };
    }

    return {
      allowed: true,
      outcome: 'ACCEPT',
      category: 'REQUIREMENT',
      requirementId: request.requirementId,
    };
  }

  private duplicateDecision(
    requirementName: string,
    existingDocumentId: string,
  ): RequirementAssignmentDecision {
    return {
      allowed: false,
      outcome: 'DUPLICATE',
      category: 'OTHER_FILES',
      requirementId: null,
      existingDocumentId,
      requirementName,
      message: `The document is a duplicate of an existing '${requirementName}' document.`,
    };
  }
}
