import {
  AnalyzeDocumentCommand,
  Block,
  DetectDocumentTextCommand,
  FeatureType,
  GetDocumentTextDetectionCommand,
  StartDocumentTextDetectionCommand,
  TextractClient,
  TextractClientConfig,
} from '@aws-sdk/client-textract';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { randomInt } from 'node:crypto';
import { timeStage, TIMING_LOG_PREFIX } from '../../utils/stage-timer.util.js';
import { normalizeS3Key } from './s3.service.js';
import { getPermanentTextractFailureReason } from './textract-error.util.js';
import { ExtractedBlock, ExtractionResult, ITextractService } from './textract.service.abstract.js';

export type { ExtractedBlock, ExtractionResult };

@Injectable()
export class TextractService extends ITextractService {
  private readonly logger = new Logger(TextractService.name);
  private readonly textractClient: TextractClient;
  private readonly s3BucketName: string;

  constructor(private readonly configService: ConfigService) {
    super();

    const region = this.configService.get<string>('aws.region') || 'ap-southeast-1';
    const accessKeyId = this.configService.get<string>('aws.accessKeyId');
    const secretAccessKey = this.configService.get<string>('aws.secretAccessKey');

    const clientConfig: TextractClientConfig = {
      region,
      maxAttempts: 10,
    };

    if (accessKeyId && secretAccessKey) {
      clientConfig.credentials = {
        accessKeyId: accessKeyId.trim(),
        secretAccessKey: secretAccessKey.trim(),
      };
    }

    this.textractClient = new TextractClient(clientConfig);
    this.s3BucketName =
      this.configService.get<string>('aws.s3.bucketName') ||
      process.env.AWS_S3_BUCKET ||
      'landtrax';
  }

  private async withRetry<T>(
    operation: () => Promise<T>,
    maxRetries = 5,
    baseDelayMs = 1000,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      try {
        return await operation();
      } catch (error: any) {
        attempt++;
        const isThrottling =
          error.name === 'ProvisionedThroughputExceededException' ||
          error.__type === 'ProvisionedThroughputExceededException';
        if (attempt > maxRetries || !isThrottling) {
          throw error;
        }
        const delay = baseDelayMs * Math.pow(2, attempt - 1) + randomInt(0, 100); // Add jitter
        this.logger.warn(
          `Provisioned rate exceeded. Retrying attempt ${attempt}/${maxRetries} in ${Math.round(delay)}ms`,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /**
   * Extract text from a single-page image buffer.
   * @param fileBuffer Buffer containing the image
   * @returns Extracted text, overall confidence, and blocks
   */
  async extractText(fileBuffer: Buffer): Promise<ExtractionResult> {
    this.logger.log('Extracting text from image buffer');
    try {
      const command = new DetectDocumentTextCommand({
        Document: { Bytes: fileBuffer },
      });
      const response = await this.withRetry(() => this.textractClient.send(command));

      return this._mapBlocksToExtractionResult(response.Blocks || []);
    } catch (error) {
      this.logger.error('Error extracting text from buffer', error);
      throw error;
    }
  }

  /**
   * Extract text from a multi-page PDF stored in S3.
   * @param s3Key The S3 object key or S3 URL
   * @returns Extracted text, overall confidence, and blocks grouped by page
   */
  async extractTextFromS3(s3Key: string): Promise<ExtractionResult> {
    const cleanKey = normalizeS3Key(s3Key, this.s3BucketName);
    this.logger.log(`Starting text extraction for S3 key: ${cleanKey}`);
    let jobId: string | undefined;
    try {
      const startCommand = new StartDocumentTextDetectionCommand({
        DocumentLocation: {
          S3Object: {
            Bucket: this.s3BucketName,
            Name: cleanKey,
          },
        },
      });

      const startResponse = await timeStage(this.logger, `textract key=${cleanKey} stage=start`, () =>
        this.textractClient.send(startCommand),
      );
      jobId = startResponse.JobId;

      if (!jobId) {
        throw new Error('No JobId returned from StartDocumentTextDetection');
      }

      const startedJobId = jobId;
      await timeStage(this.logger, `textract job=${startedJobId} stage=waitForCompletion`, () =>
        this._waitForTextDetection(startedJobId),
      );

      const allBlocks: Block[] = [];
      let nextToken: string | undefined;
      const fetchStartedAt = Date.now();

      do {
        const getCommand = new GetDocumentTextDetectionCommand({
          JobId: jobId,
          NextToken: nextToken,
        });

        const getResponse = await this.textractClient.send(getCommand);
        if (getResponse.Blocks) {
          allBlocks.push(...getResponse.Blocks);
        }
        nextToken = getResponse.NextToken;
      } while (nextToken);
      this.logger.log(
        `${TIMING_LOG_PREFIX} textract job=${jobId} stage=fetchResults blocks=${allBlocks.length} ok in ${Date.now() - fetchStartedAt}ms`,
      );

      return this._mapBlocksToExtractionResult(allBlocks);
    } catch (error) {
      const metadata = (error as { $metadata?: { requestId?: string } })?.$metadata;
      const logMessage = `Textract extraction failed: ${JSON.stringify({
        s3Key: cleanKey,
        jobId,
        requestId: metadata?.requestId,
        errorName: (error as { name?: string })?.name,
        message: (error as { message?: string })?.message,
      })}`;
      if (getPermanentTextractFailureReason(error)) {
        this.logger.warn(logMessage);
      } else {
        this.logger.error(logMessage, error);
      }
      throw error;
    }
  }

  /**
   * Extract structured forms and tables from a document using Textract AnalyzeDocument.
   * @param fileBuffer Buffer containing the document (PDF page or Image)
   * @returns Raw extracted blocks for key-value extraction
   */
  async extractFormsAndTables(fileBuffer: Buffer): Promise<Block[]> {
    this.logger.log('Extracting forms and tables via AnalyzeDocument');
    try {
      const command = new AnalyzeDocumentCommand({
        Document: { Bytes: fileBuffer },
        FeatureTypes: [FeatureType.FORMS, FeatureType.TABLES],
      });

      const response = await this.withRetry(() => this.textractClient.send(command));
      return response.Blocks || [];
    } catch (error) {
      this.logger.error('Error analyzing forms and tables', error);
      throw error;
    }
  }

  /**
   * Alias implementing ITextractService.analyzeDocument.
   */
  async analyzeDocument(fileBuffer: Buffer): Promise<Block[]> {
    return this.extractFormsAndTables(fileBuffer);
  }

  /**
   * Extract text from multiple image buffers, preserving page numbers.
   */
  async extractTextFromPages(pages: Buffer[]): Promise<ExtractionResult> {
    this.logger.log(`Extracting text from ${pages.length} pages in memory`);
    const pageResults = await Promise.all(
      pages.map(async (page, index) => {
        try {
          const result = await this.extractText(page);
          // Override the page number for all blocks in this result
          const updatedBlocks = result.blocks.map((block) => ({
            ...block,
            pageNumber: index + 1,
          }));
          return {
            text: result.text,
            confidence: result.confidence,
            blocks: updatedBlocks,
          };
        } catch (error: unknown) {
          this.logger.warn(
            `Failed to extract text from page ${index + 1}`,
            (error as Error)?.message,
          );
          return { text: '', confidence: 0, blocks: [] };
        }
      }),
    );

    let fullText = '';
    let totalConfidence = 0;
    let blockCount = 0;
    const allBlocks: ExtractedBlock[] = [];

    for (const result of pageResults) {
      if (result.text) {
        fullText += (fullText ? '\n' : '') + result.text;
      }
      for (const block of result.blocks) {
        allBlocks.push(block);
        totalConfidence += block.confidence;
        blockCount++;
      }
    }

    const overallConfidence = blockCount > 0 ? totalConfidence / blockCount : 0;

    return {
      text: fullText,
      confidence: overallConfidence,
      blocks: allBlocks,
    };
  }

  /**
   * Poll Textract until asynchronous text detection job finishes.
   */
  private async _waitForTextDetection(
    jobId: string,
    maxAttempts = 150,
    intervalMs = 4000,
  ): Promise<void> {
    const startedAt = Date.now();
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const command = new GetDocumentTextDetectionCommand({ JobId: jobId });
      const response = await this.textractClient.send(command);

      const status = response.JobStatus;
      this.logger.log(
        `${TIMING_LOG_PREFIX} textract job=${jobId} poll=${attempt + 1}/${maxAttempts} status=${status} elapsed=${Date.now() - startedAt}ms`,
      );
      if (status === 'SUCCEEDED') {
        return;
      }

      if (status === 'FAILED') {
        throw new Error(`Textract job ${jobId} failed: ${response.StatusMessage}`);
      }

      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }

    throw new Error(`Textract job ${jobId} timed out after ${maxAttempts * (intervalMs / 1000)}s`);
  }

  /**
   * Helper to process Textract blocks into a structured ExtractionResult.
   */
  private _mapBlocksToExtractionResult(blocks: Block[]): ExtractionResult {
    const extractedBlocks: ExtractedBlock[] = [];
    let fullText = '';
    let totalConfidence = 0;
    let lineCount = 0;

    for (const block of blocks) {
      if (block.BlockType === 'LINE' && block.Text) {
        fullText += (fullText ? '\n' : '') + block.Text;
        totalConfidence += block.Confidence || 0;
        lineCount++;

        extractedBlocks.push({
          text: block.Text,
          confidence: block.Confidence || 0,
          pageNumber: block.Page || 1,
          geometry: block.Geometry
            ? {
                boundingBox: block.Geometry.BoundingBox,
                polygon: block.Geometry.Polygon,
              }
            : undefined,
        });
      }
    }

    const overallConfidence = lineCount > 0 ? totalConfidence / lineCount : 0;

    return {
      text: fullText,
      confidence: overallConfidence,
      blocks: extractedBlocks,
    };
  }
}
