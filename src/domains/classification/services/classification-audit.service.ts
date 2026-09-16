import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import ClassificationAuditEntity from '../../../shared/infrastructure/database/entities/classification-audit.entity.js';
import { getConfidenceTier } from '../constants/document-aliases.js';

export interface LogClassificationParams {
  documentId?: string | null;
  transactionId?: string | null;
  serviceId?: string | null;
  requirementId?: string | null;
  requirementName?: string | null;
  confidence?: number | null;
  confidenceTier?: 'HIGH' | 'MEDIUM' | 'LOW' | null;
  resolutionMethod?: string | null;
  evidenceCategory?: string | null;
  preprocessingApplied?: boolean;
  aiRawResponse?: string | null;
  wasRerouted?: boolean;
  rerouteReason?: string | null;
  requiresManualReview?: boolean;
}

@Injectable()
export class ClassificationAuditService {
  private readonly logger = new Logger(ClassificationAuditService.name);

  constructor(
    @InjectRepository(ClassificationAuditEntity)
    private readonly auditRepo: Repository<ClassificationAuditEntity>,
  ) {}

  async logClassification(data: LogClassificationParams): Promise<ClassificationAuditEntity | null> {
    try {
      const confidence = typeof data.confidence === 'number' ? data.confidence : null;
      const confidenceTier =
        data.confidenceTier || (confidence !== null ? getConfidenceTier(confidence) : null);
      const requiresManualReview =
        data.requiresManualReview ?? (confidenceTier === 'LOW');

      const audit = this.auditRepo.create({
        documentId: data.documentId || null,
        transactionId: data.transactionId || null,
        serviceId: data.serviceId || null,
        requirementId: data.requirementId || null,
        requirementName: data.requirementName || null,
        confidence,
        confidenceTier,
        resolutionMethod: data.resolutionMethod || null,
        evidenceCategory: data.evidenceCategory || null,
        preprocessingApplied: Boolean(data.preprocessingApplied),
        aiRawResponse: data.aiRawResponse || null,
        wasRerouted: Boolean(data.wasRerouted),
        rerouteReason: data.rerouteReason || null,
        requiresManualReview,
        processedAt: new Date(),
      });

      const saved = await this.auditRepo.save(audit);
      this.logger.log(
        `Recorded classification audit for doc=${data.documentId || 'batch'}, req='${data.requirementName || 'none'}', conf=${confidence ?? 'N/A'} (${confidenceTier ?? 'N/A'}), method=${data.resolutionMethod || 'N/A'}`,
      );
      return saved;
    } catch (err: any) {
      this.logger.warn(`Failed to record classification audit: ${err.message}`);
      return null;
    }
  }
}
