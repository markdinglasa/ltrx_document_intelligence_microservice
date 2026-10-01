import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { OCR_PROCESSING_QUEUE } from '../../../../shared/common/ocr-enums.js';
import SystemSettings from '../../../../shared/infrastructure/database/entities/system-setting.entity.js';
import { OcrHealthService } from '../ocr-health.service.js';

describe('OcrHealthService', () => {
  let service: OcrHealthService;
  let mockConfigService: any;
  let mockDataSource: any;
  let mockQueue: any;
  let mockRedisClient: any;
  let mockSystemSettings: any;

  beforeEach(async () => {
    mockConfigService = {
      get: jest.fn((key: string) => {
        const config: Record<string, string> = {
          'aws.region': 'ap-southeast-1',
          'aws.accessKeyId': 'test-key',
          'aws.secretAccessKey': 'test-secret',
          'aws.bedrock.modelId': 'anthropic.claude-3-sonnet-20240229-v1:0',
        };
        return config[key];
      }),
    };

    mockDataSource = {
      isInitialized: true,
      query: jest.fn().mockResolvedValue([{ ping: 1 }]),
    };

    mockRedisClient = {
      ping: jest.fn().mockResolvedValue('PONG'),
    };

    mockQueue = {
      client: Promise.resolve(mockRedisClient),
    };

    mockSystemSettings = {
      findOne: jest.fn().mockResolvedValue({ key: 'ocr_enabled', value: 'true' }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OcrHealthService,
        { provide: ConfigService, useValue: mockConfigService },
        { provide: getDataSourceToken(), useValue: mockDataSource },
        { provide: getQueueToken(OCR_PROCESSING_QUEUE), useValue: mockQueue },
        { provide: getRepositoryToken(SystemSettings), useValue: mockSystemSettings },
      ],
    }).compile();

    service = module.get<OcrHealthService>(OcrHealthService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('checkStatus', () => {
    it('should return isOnline: true when all services are healthy', async () => {
      const status = await service.checkStatus(true);

      expect(status.isOnline).toBe(true);
      expect(status.status).toBe('online');
      expect(status.services.textract.status).toBe('up');
      expect(status.services.bedrock.status).toBe('up');
      expect(status.services.database.status).toBe('up');
      expect(status.services.queue.status).toBe('up');
    });

    it('should allow Textract and Bedrock to be up with authMode: default_chain when credentials are missing', async () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'aws.accessKeyId') return undefined;
        if (key === 'aws.secretAccessKey') return undefined;
        if (key === 'aws.bedrock.modelId') return 'anthropic.claude-3-sonnet-20240229-v1:0';
        return 'test-val';
      });
      delete process.env.AWS_ACCESS_KEY_ID;
      delete process.env.AWS_SECRET_ACCESS_KEY;

      const status = await service.checkStatus(true);

      expect(status.isOnline).toBe(true);
      expect(status.status).toBe('online');
      expect(status.services.textract.status).toBe('up');
      expect(status.services.textract.authMode).toBe('default_chain');
      expect(status.services.bedrock.status).toBe('up');
      expect(status.services.bedrock.authMode).toBe('default_chain');
    });

    it('should return isOnline: false when Bedrock modelId is missing', async () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'aws.bedrock.modelId') return undefined;
        return 'test-val';
      });
      delete process.env.AWS_BEDROCK_MODEL_ID;
      delete process.env.BEDROCK_MODEL_ID;

      const status = await service.checkStatus(true);

      expect(status.isOnline).toBe(false);
      expect(status.status).toBe('offline');
      expect(status.services.bedrock.status).toBe('not_configured');
    });

    it('reports the configured Bedrock model family for Nova', async () => {
      mockConfigService.get.mockImplementation((key: string) => {
        const config: Record<string, string> = {
          'aws.region': 'ap-southeast-1',
          'aws.accessKeyId': 'test-key',
          'aws.secretAccessKey': 'test-secret',
          'aws.bedrock.modelId': 'global.amazon.nova-2-lite-v1:0',
        };
        return config[key];
      });

      const status = await service.checkBedrock();

      expect(status).toMatchObject({
        status: 'up',
        modelId: 'global.amazon.nova-2-lite-v1:0',
        modelFamily: 'nova',
        isInferenceProfile: true,
      });
    });

    it('reports unsupported Bedrock models as down', async () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === 'aws.bedrock.modelId') return 'cohere.command-text-v14';
        return 'test-val';
      });

      const status = await service.checkBedrock();

      expect(status.status).toBe('down');
      expect(status.message).toContain('Supported model families');
    });

    it('should return isOnline: false when database is down', async () => {
      mockDataSource.query.mockRejectedValueOnce(new Error('Connection lost'));

      const status = await service.checkStatus(true);

      expect(status.isOnline).toBe(false);
      expect(status.status).toBe('offline');
      expect(status.services.database.status).toBe('down');
    });

    it('should return isOnline: false when Redis queue is down', async () => {
      mockRedisClient.ping.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      const status = await service.checkStatus(true);

      expect(status.isOnline).toBe(false);
      expect(status.status).toBe('offline');
      expect(status.services.queue.status).toBe('down');
    });
  });
});
