// @ts-ignore
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { OCR_MICROSERVICE_VERSION } from '../../../config/app-version.config.js';
import { OCR_PROCESSING_QUEUE } from '../../../shared/common/ocr-enums.js';
import {
  getBedrockModelFamily,
  isBedrockInferenceProfile,
  validateBedrockModelId,
} from '../../../shared/infrastructure/aws/bedrock.service.js';
import SystemSettings from '../../../shared/infrastructure/database/entities/system-setting.entity';

export interface ServiceHealthDetail {
  status: 'up' | 'down' | 'not_configured';
  configured?: boolean;
  message?: string;
  [key: string]: any;
}

export interface OcrHealthStatusResponse {
  isOnline: boolean;
  status: 'online' | 'offline';
  timestamp: string;
  services: {
    textract: ServiceHealthDetail;
    bedrock: ServiceHealthDetail;
    database: ServiceHealthDetail;
    queue: ServiceHealthDetail;
    version: string;
  };
}

@Injectable()
export class OcrHealthService {
  private readonly logger = new Logger(OcrHealthService.name);
  private cachedStatus: { data: OcrHealthStatusResponse; expiresAt: number } | null = null;
  private readonly CACHE_TTL_MS = 5000; // 5 seconds cache to avoid overloading probes

  constructor(
    private readonly _configService: ConfigService,
    @InjectRepository(SystemSettings)
    private readonly _systemSettings: Repository<SystemSettings>,
    @InjectDataSource()
    private readonly _dataSource: DataSource,
    @InjectQueue(OCR_PROCESSING_QUEUE)
    private readonly _ocrProcessingQueue: Queue,
  ) {}

  /**
   * Evaluates if OCR services are fully online or offline.
   * Returns isOnline = false if any of Textract, Bedrock, DB, or Queue is unavailable or unconfigured.
   */
  async checkStatus(forceRefresh = false): Promise<OcrHealthStatusResponse> {
    const now = Date.now();
    if (!forceRefresh && this.cachedStatus && this.cachedStatus.expiresAt > now) {
      return this.cachedStatus.data;
    }

    const [textract, bedrock, database, queue] = await Promise.all([
      this.checkTextract(),
      this.checkBedrock(),
      this.checkDatabase(),
      this.checkQueue(),
    ]);

    const settings = await this._systemSettings.findOne({
      where: { key: 'ocr_enabled' },
    });

    const isEnabled = settings?.value === 'true';

    console.log('isEnabled', isEnabled);

    const isOnline =
      isEnabled &&
      textract.status === 'up' &&
      bedrock.status === 'up' &&
      database.status === 'up' &&
      queue.status === 'up';

    const result: OcrHealthStatusResponse = {
      isOnline,
      status: isOnline ? 'online' : 'offline',
      timestamp: new Date().toISOString(),
      services: {
        textract,
        bedrock,
        database,
        queue,
        version: OCR_MICROSERVICE_VERSION,
      },
    };

    this.cachedStatus = {
      data: result,
      expiresAt: now + this.CACHE_TTL_MS,
    };

    return result;
  }

  /**
   * Check if AWS Textract is configured.
   * Note: Credentials fallback to AWS Default Provider Chain (IRSA/IMDS) if not explicitly set.
   */
  async checkTextract(): Promise<ServiceHealthDetail> {
    try {
      const region = this._configService.get<string>('aws.region') || process.env.AWS_REGION;
      const accessKeyId =
        this._configService.get<string>('aws.accessKeyId') || process.env.AWS_ACCESS_KEY_ID;
      const secretAccessKey =
        this._configService.get<string>('aws.secretAccessKey') || process.env.AWS_SECRET_ACCESS_KEY;

      if (!region) {
        return {
          status: 'not_configured',
          configured: false,
          message: 'AWS region is missing',
        };
      }

      const hasExplicitKeys = !!(accessKeyId && secretAccessKey);

      return {
        status: 'up',
        configured: true,
        region,
        authMode: hasExplicitKeys ? 'explicit' : 'default_chain',
        message: 'AWS Textract client configured',
      };
    } catch (err: any) {
      this.logger.error(`Textract health check error: ${err.message}`);
      return {
        status: 'down',
        configured: false,
        message: err.message,
      };
    }
  }

  /**
   * Check if AWS Bedrock is configured with region and model ID.
   * Note: Credentials fallback to AWS Default Provider Chain (IRSA/IMDS) if not explicitly set.
   */
  async checkBedrock(): Promise<ServiceHealthDetail> {
    try {
      const region = this._configService.get<string>('aws.region') || process.env.AWS_REGION;
      const accessKeyId =
        this._configService.get<string>('aws.accessKeyId') || process.env.AWS_ACCESS_KEY_ID;
      const secretAccessKey =
        this._configService.get<string>('aws.secretAccessKey') || process.env.AWS_SECRET_ACCESS_KEY;
      const modelId =
        this._configService.get<string>('aws.bedrock.modelId') ||
        process.env.BEDROCK_MODEL_ID ||
        process.env.AWS_BEDROCK_MODEL_ID;

      if (!modelId) {
        return {
          status: 'not_configured',
          configured: false,
          message: 'AWS Bedrock model ID is not configured',
        };
      }

      const hasExplicitKeys = !!(accessKeyId && secretAccessKey);

      validateBedrockModelId(modelId);
      const modelFamily = getBedrockModelFamily(modelId);

      return {
        status: 'up',
        configured: true,
        region: region || 'ap-southeast-1',
        authMode: hasExplicitKeys ? 'explicit' : 'default_chain',
        modelId,
        modelFamily,
        isInferenceProfile: isBedrockInferenceProfile(modelId),
        message: 'AWS Bedrock client configured',
      };
    } catch (err: any) {
      this.logger.error(`Bedrock health check error: ${err.message}`);
      return {
        status: 'down',
        configured: false,
        message: err.message,
      };
    }
  }

  /**
   * Check database connectivity via TypeORM query ping.
   */
  async checkDatabase(): Promise<ServiceHealthDetail> {
    try {
      if (!this._dataSource.isInitialized) {
        return {
          status: 'down',
          message: 'TypeORM DataSource is not initialized',
        };
      }

      let timer: NodeJS.Timeout | undefined;
      const pingPromise = this._dataSource.query('SELECT 1 AS ping');
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Database ping timeout after 2000ms')), 2000);
      });

      try {
        await Promise.race([pingPromise, timeoutPromise]);
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }

      return {
        status: 'up',
        message: 'Database connection is active',
      };
    } catch (err: any) {
      this.logger.error(`Database health check error: ${err.message}`);
      return {
        status: 'down',
        message: err.message || 'Database ping failed',
      };
    }
  }

  /**
   * Check BullMQ / Redis queue connectivity.
   */
  async checkQueue(): Promise<ServiceHealthDetail> {
    try {
      const client = await this._ocrProcessingQueue.client;
      if (!client) {
        return {
          status: 'down',
          message: 'Redis queue client unavailable',
        };
      }

      const pingResult = await (client as any).ping();
      if (pingResult !== 'PONG' && pingResult !== 'pong') {
        return {
          status: 'down',
          message: `Unexpected Redis response: ${pingResult}`,
        };
      }

      return {
        status: 'up',
        message: 'Redis queue connection is active',
      };
    } catch (err: any) {
      this.logger.error(`Queue health check error: ${err.message}`);
      return {
        status: 'down',
        message: err.message || 'Redis queue ping failed',
      };
    }
  }
}
