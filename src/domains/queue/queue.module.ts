// @ts-ignore
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OCR_BATCH_QUEUE, OCR_PROCESSING_QUEUE } from '../../shared/common/ocr-enums.js';
import { AwsModule } from '../../shared/infrastructure/aws/aws.module.js';
import { InternalHttpModule } from '../../shared/infrastructure/http/internal-http.module.js';
import { DocumentConversionService } from '../../shared/utils/document-conversion.service.js';
import { IPdfMergeService } from '../../shared/utils/pdf-merge.service.abstract.js';
import { PdfMergeService } from '../../shared/utils/pdf-merge.service.js';
import { IPdfSplitterService } from '../../shared/utils/pdf-splitter.service.abstract.js';
import { PdfSplitterService } from '../../shared/utils/pdf-splitter.service.js';
import { ClassificationModule } from '../classification/classification.module.js';
import { ExtractionModule } from '../extraction/extraction.module.js';
import { DocumentImagePreprocessorService } from '../ocr/services/document-image-preprocessor.service.js';
import { IdLayoutAnalysisService } from '../ocr/services/id-layout-analysis.service.js';
import { OcrPipelineService } from '../ocr/services/ocr-pipeline.service.js';
import { ValidationModule } from '../validation/validation.module.js';
import { BatchUploadProcessor } from './processors/batch-upload.processor.js';
import { OcrProcessor } from './processors/ocr.processor.js';
import { DocumentRoutingNotificationService } from './services/document-routing-notification.service.js';
import { ParentOcrCompletionService } from './services/parent-ocr-completion.service.js';

import DocumentEntity from '../../shared/infrastructure/database/entities/document.entity.js';
import OCRRequestHistoryEntity from '../../shared/infrastructure/database/entities/ocr-request-history.entity.js';
import RequirementEntity from '../../shared/infrastructure/database/entities/requirement.entity.js';
import TransactionServiceEntity from '../../shared/infrastructure/database/entities/transaction-service.entity.js';
import TransactionEntity from '../../shared/infrastructure/database/entities/transaction.entity.js';

@Module({
  imports: [
    BullModule.registerQueue(
      {
        name: OCR_PROCESSING_QUEUE,
        defaultJobOptions: {
          attempts: 3,
          backoff: { type: 'exponential', delay: 10000 },
        },
      },
      {
        name: OCR_BATCH_QUEUE,
        defaultJobOptions: {
          attempts: 3,
          backoff: { type: 'exponential', delay: 10000 },
        },
      },
      { name: 'notify_single_queue' },
    ),
    TypeOrmModule.forFeature([
      DocumentEntity,
      RequirementEntity,
      OCRRequestHistoryEntity,
      TransactionEntity,
      TransactionServiceEntity,
    ]),
    AwsModule,
    ValidationModule,
    ClassificationModule,
    ExtractionModule,
    InternalHttpModule,
  ],
  providers: [
    { provide: IPdfSplitterService, useClass: PdfSplitterService },
    { provide: IPdfMergeService, useClass: PdfMergeService },
    PdfSplitterService,
    PdfMergeService,
    DocumentConversionService,
    DocumentImagePreprocessorService,
    IdLayoutAnalysisService,
    OcrPipelineService,
    OcrProcessor,
    BatchUploadProcessor,
    DocumentRoutingNotificationService,
    ParentOcrCompletionService,
  ],
  exports: [
    BullModule,
    IPdfSplitterService,
    PdfSplitterService,
    DocumentConversionService,
    DocumentRoutingNotificationService,
    ParentOcrCompletionService,
  ],
})
export class QueueModule {}
