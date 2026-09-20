import { getQueueToken } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Job } from 'bullmq';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { ClassificationModule } from '../../src/domains/classification/classification.module';
import { OcrModule } from '../../src/domains/ocr/ocr.module';
import { BatchUploadProcessor } from '../../src/domains/queue/processors/batch-upload.processor';
import { DocumentRoutingNotificationService } from '../../src/domains/queue/services/document-routing-notification.service';
import { ParentOcrCompletionService } from '../../src/domains/queue/services/parent-ocr-completion.service';
import { ValidationModule } from '../../src/domains/validation/validation.module';
import { AwsModule } from '../../src/shared/infrastructure/aws/aws.module';
import { DocumentConversionService } from '../../src/shared/utils/document-conversion.service';
import { PdfMergeService } from '../../src/shared/utils/pdf-merge.service';
import { IPdfMergeService } from '../../src/shared/utils/pdf-merge.service.abstract';
import { PdfSplitterService } from '../../src/shared/utils/pdf-splitter.service';
import { IPdfSplitterService } from '../../src/shared/utils/pdf-splitter.service.abstract';

import { OCR_BATCH_QUEUE, OCR_PROCESSING_QUEUE } from '../../src/shared/common/ocr-enums';
import { AuditTrailService } from '../../src/shared/contracts/audit-trail.service.abstract';
import { S3Service } from '../../src/shared/infrastructure/aws/s3.service';
import DocumentEntity from '../../src/shared/infrastructure/database/entities/document.entity';
import OCRRequestHistoryEntity from '../../src/shared/infrastructure/database/entities/ocr-request-history.entity';
import RequirementEntity from '../../src/shared/infrastructure/database/entities/requirement.entity';
import TransactionServiceEntity from '../../src/shared/infrastructure/database/entities/transaction-service.entity';
import TransactionEntity from '../../src/shared/infrastructure/database/entities/transaction.entity';

const SCRATCH_DIR = path.join(process.cwd(), 'src/scratch');

// Mock Repositories so we don't hit the real DB
const mockRepo = {
  findOne: async (options: any) => {
    // Return dummy requirement for CTC
    if (options?.where?.id) {
      return {
        id: options.where.id,
        name: 'CTC Requirement',
        fileNameFormat: '{applicant_name}_{requirement_name}.pdf',
      };
    }
    return null;
  },
  create: (entity: any) => ({ id: `mock-doc-${Date.now()}`, ...entity }),
  save: async (entity: any) => entity,
  update: async () => ({ affected: 1 }),
  count: async () => 0,
};

// Mock Queue so we don't enqueue to real Redis
const mockQueue = { add: async () => ({ id: 'mock-job' }) };

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env'] }),
    AwsModule,
    ValidationModule,
    ClassificationModule,
    OcrModule,
  ],
  providers: [
    BatchUploadProcessor,
    { provide: IPdfSplitterService, useClass: PdfSplitterService },
    { provide: IPdfMergeService, useClass: PdfMergeService },
    DocumentConversionService,
    { provide: DocumentRoutingNotificationService, useValue: { publish: async () => {} } },
    { provide: ParentOcrCompletionService, useValue: { completeParentIfReady: async () => {} } },
    { provide: AuditTrailService, useValue: { create: async () => {} } },

    // Inject Mock Repositories
    { provide: getRepositoryToken(DocumentEntity), useValue: mockRepo },
    { provide: getRepositoryToken(OCRRequestHistoryEntity), useValue: mockRepo },
    { provide: getRepositoryToken(RequirementEntity), useValue: mockRepo },
    {
      provide: getRepositoryToken(TransactionEntity),
      useValue: {
        findOne: async () => ({
          id: 'tx-123',
          transactionNumber: 'TXN-123',
          user: { firstName: 'Test', lastName: 'User' },
        }),
      },
    },
    { provide: getRepositoryToken(TransactionServiceEntity), useValue: mockRepo },

    // Inject Mock Queues
    { provide: getQueueToken(OCR_PROCESSING_QUEUE), useValue: mockQueue },
    { provide: getQueueToken(OCR_BATCH_QUEUE), useValue: mockQueue },
    { provide: getQueueToken('notify_single_queue'), useValue: mockQueue },
  ],
})
class SandboxModule {}

async function bootstrap() {
  console.log('🚀 Booting AI Sandbox...');
  const app = await NestFactory.createApplicationContext(SandboxModule);

  const processor = app.get(BatchUploadProcessor);
  const s3Service = app.get(S3Service);

  // Patch S3Service to read from local disk
  const originalDownload = s3Service.downloadFile.bind(s3Service);
  s3Service.downloadFile = async (s3Key: string) => {
    if (s3Key.startsWith('local:')) {
      return fs.promises.readFile(s3Key.replace('local:', ''));
    }
    return originalDownload(s3Key);
  };

  const originalUpload = s3Service.uploadFile.bind(s3Service);
  s3Service.uploadFile = async (s3Key: string, buffer: Buffer, mimetype: string) => {
    if (s3Key.includes('transactions/tx-123/')) {
      const fileName = path.basename(s3Key);
      const outPath = path.join(SCRATCH_DIR, fileName);
      console.log(`\n💾 [Mock S3] Saving merged AI result to: ${outPath}`);
      await fs.promises.writeFile(outPath, buffer);
      return `local:${outPath}`;
    }
    return originalUpload(s3Key, buffer, mimetype);
  };

  // Build the mock job payload for the 4 CTC PNGs
  const assetDir = path.join(process.cwd(), 'src/shared/assets/sample-requirements/ctc');
  const files = fs
    .readdirSync(assetDir)
    .filter((f) => f.endsWith('.png'))
    .sort((a, b) => a.localeCompare(b));
  console.log(
    `\n Found ${files.length} CTC pages. Uploading them together as a composite batch...`,
  );

  const mockJob = {
    data: {
      transactionId: 'tx-123',
      transactionServiceId: 'tx-srv-123',
      serviceId: 'srv-1',
      userId: 'user-1',
      documentId: 'parent-composite',
      files: files.map((fileName) => ({
        s3Key: `local:${path.join(assetDir, fileName)}`,
        fileName,
        fileSize: fs.statSync(path.join(assetDir, fileName)).size,
        fileType: 'image/png',
      })),
    },
    opts: { attempts: 1 },
    attemptsMade: 0,
  } as unknown as Job;

  console.log('\n Starting AI Classification & Stitching Process...');
  try {
    const result = await processor.process(mockJob);
    console.log('\n AI Process Complete!');
    console.log('Resulting AI Groups / Splits:', JSON.stringify(result, null, 2));
  } catch (err) {
    console.error('\n Process failed:', err);
  }

  await app.close();
}

bootstrap();
