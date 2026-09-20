import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { BatchUploadProcessor } from './domains/queue/processors/batch-upload.processor';
import { Job } from 'bullmq';
import * as fs from 'fs';
import * as path from 'path';

async function bootstrap() {
  console.log('Initializing Nest Application Context...');
  const app = await NestFactory.createApplicationContext(AppModule);
  const processor = app.get(BatchUploadProcessor);
  
  // We will patch the S3Service instance to read/write locally for this test
  // so we don't pollute the actual S3 bucket
  const s3Service = (processor as any).s3Service;
  
  const originalDownload = s3Service.downloadFile;
  s3Service.downloadFile = async (s3Key: string) => {
    if (s3Key.startsWith('local:')) {
      const filePath = s3Key.replace('local:', '');
      console.log(`[Mock S3] Reading from local file: ${filePath}`);
      return fs.promises.readFile(filePath);
    }
    return originalDownload.call(s3Service, s3Key);
  };
  
  const originalUpload = s3Service.uploadFile;
  s3Service.uploadFile = async (s3Key: string, buffer: Buffer, mimetype: string) => {
    if (s3Key.includes('transactions/test-tx-123/')) {
      const fileName = path.basename(s3Key);
      const outPath = path.join(__dirname, '..', 'scratch', fileName);
      console.log(`[Mock S3] Writing merged PDF to local file: ${outPath}`);
      // Ensure scratch directory exists
      if (!fs.existsSync(path.dirname(outPath))) {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
      }
      await fs.promises.writeFile(outPath, buffer);
      return `local:${outPath}`;
    }
    return originalUpload.call(s3Service, s3Key, buffer, mimetype);
  };

  const assetDir = path.join(__dirname, 'shared/assets/sample-requirements/ctc');
  const files = fs.readdirSync(assetDir).filter(f => f.endsWith('.png')).sort();
  
  console.log(`Found ${files.length} CTC sample files:`);
  files.forEach(f => console.log(` - ${f}`));

  const mockJob = {
    data: {
      transactionId: 'test-tx-123',
      transactionServiceId: 'test-tx-srv-123',
      serviceId: 'srv-1',
      userId: 'test-user-1',
      documentId: 'parent-composite-1',
      files: files.map(fileName => ({
        s3Key: `local:${path.join(assetDir, fileName)}`,
        fileName,
        fileSize: fs.statSync(path.join(assetDir, fileName)).size,
        fileType: 'image/png'
      }))
    },
    opts: { attempts: 1 },
    attemptsMade: 0,
  } as unknown as Job;

  console.log('\nStarting BatchUploadProcessor.process()...');
  try {
    const result = await processor.process(mockJob);
    console.log('\n✅ Processing Complete!');
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error('\n❌ Processing Failed:', error);
  }

  await app.close();
}

bootstrap().catch(console.error);
