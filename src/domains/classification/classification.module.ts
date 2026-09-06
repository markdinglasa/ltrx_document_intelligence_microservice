import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import ClassificationAuditEntity from '../../shared/infrastructure/database/entities/classification-audit.entity.js';
import RequirementMappingEntity from '../../shared/infrastructure/database/entities/requirement-mapping.entity.js';
import RequirementEntity from '../../shared/infrastructure/database/entities/requirement.entity.js';
import ServiceChecklistEntity from '../../shared/infrastructure/database/entities/service-checklist.entity.js';
import { IClassificationService } from './services/classification.service.abstract.js';
import { ClassificationService } from './services/classification.service.js';
import { ClassificationAuditService } from './services/classification-audit.service.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      RequirementMappingEntity,
      RequirementEntity,
      ServiceChecklistEntity,
      ClassificationAuditEntity,
    ]),
  ],
  providers: [
    { provide: IClassificationService, useClass: ClassificationService },
    ClassificationService,
    ClassificationAuditService,
  ],
  exports: [IClassificationService, ClassificationService, ClassificationAuditService],
})
export class ClassificationModule {}
