import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import {
  BedrockService,
  extractJsonFromText,
  getBedrockModelFamily,
  isBedrockInferenceProfile,
  validateBedrockModelId,
} from '../bedrock.service.js';

jest.mock('@aws-sdk/client-bedrock-runtime');

describe('BedrockService', () => {
  let service: BedrockService;
  let mockBedrockClientSend: jest.Mock;
  let configuredModelId = 'anthropic.claude-3-sonnet-20240229-v1:0';

  const mockConfigService = {
    get: jest.fn((key: string) => {
      const config: Record<string, string> = {
        'aws.region': 'ap-southeast-1',
        'aws.accessKeyId': 'test-key',
        'aws.secretAccessKey': 'test-secret',
        'aws.bedrock.modelId': configuredModelId,
      };
      return config[key];
    }),
  };

  beforeEach(async () => {
    configuredModelId = 'anthropic.claude-3-sonnet-20240229-v1:0';
    mockBedrockClientSend = jest.fn();
    (BedrockRuntimeClient as jest.Mock).mockImplementation(() => ({
      send: mockBedrockClientSend,
    }));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BedrockService,
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();

    service = module.get<BedrockService>(BedrockService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('classifyDocument', () => {
    it('should classify document text into a category', async () => {
      const claudeResponse = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              requirementName: 'Deed of Absolute Sale',
              confidence: 0.95,
            }),
          },
        ],
      };

      const responseUint8 = new TextEncoder().encode(JSON.stringify(claudeResponse));
      mockBedrockClientSend.mockResolvedValueOnce({
        body: responseUint8,
      });

      const result = await service.classifyDocument('KNOW ALL MEN BY THESE PRESENTS: This DEED OF ABSOLUTE SALE...', [
        'Deed of Absolute Sale',
        'Transfer Certificate of Title',
        'Tax Declaration',
      ]);

      expect(result).toEqual({
        requirementName: 'Deed of Absolute Sale',
        confidence: 0.95,
      });
      expect(mockBedrockClientSend).toHaveBeenCalledWith(expect.any(InvokeModelCommand));
    });

    it('uses the Nova request schema and parses the Nova response schema', async () => {
      configuredModelId = 'global.amazon.nova-2-lite-v1:0';
      service = new BedrockService(mockConfigService as unknown as ConfigService);
      const novaResponse = {
        output: {
          message: {
            content: [
              {
                text: JSON.stringify({
                  requirementName: 'Tax Declaration',
                  confidence: 0.91,
                }),
              },
            ],
          },
        },
      };

      mockBedrockClientSend.mockResolvedValueOnce({
        body: new TextEncoder().encode(JSON.stringify(novaResponse)),
      });

      const result = await service.classifyDocument('TAX DECLARATION', ['Tax Declaration']);
      const commandArgs = (InvokeModelCommand as unknown as jest.Mock).mock.calls.at(-1)?.[0];
      const payload = JSON.parse(commandArgs.body);

      expect(result).toEqual({ requirementName: 'Tax Declaration', confidence: 0.91 });
      expect(payload.messages[0].content[0]).toEqual({ text: expect.any(String) });
      expect(payload.messages[0].content[0]).not.toHaveProperty('type');
      expect(payload.inferenceConfig).toEqual({ maxTokens: 1000, temperature: 0 });
      expect(payload).not.toHaveProperty('anthropic_version');
    });

    it('should handle markdown wrapped JSON responses', async () => {
      const claudeResponse = {
        content: [
          {
            type: 'text',
            text: '```json\n{"requirementName": "Tax Declaration", "confidence": 0.88}\n```',
          },
        ],
      };

      const responseUint8 = new TextEncoder().encode(JSON.stringify(claudeResponse));
      mockBedrockClientSend.mockResolvedValueOnce({
        body: responseUint8,
      });

      const result = await service.classifyDocument('TAX DECLARATION OF REAL PROPERTY', [
        'Deed of Absolute Sale',
        'Tax Declaration',
      ]);

      expect(result).toEqual({
        requirementName: 'Tax Declaration',
        confidence: 0.88,
      });
    });

    it('should match slash-separated candidate when Bedrock returns single variant', async () => {
      const claudeResponse = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              requirementName: 'Transfer Certificate of Title',
              confidence: 0.94,
            }),
          },
        ],
      };

      mockBedrockClientSend.mockResolvedValueOnce({
        body: new TextEncoder().encode(JSON.stringify(claudeResponse)),
      });

      const fullCandidate =
        'CTC of Original Certificate of Title / Condominium Certificate of Title / Transfer Certificate of Title';

      const result = await service.classifyDocument('TRANSFER CERTIFICATE OF TITLE No. 12345', [
        fullCandidate,
        'Deed of Absolute Sale',
      ]);

      expect(result).toEqual({
        requirementName: fullCandidate,
        confidence: 0.94,
      });
    });

    it('should match acronym via alias when Bedrock returns abbreviation like DOAS', async () => {
      const claudeResponse = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              requirementName: 'DOAS',
              confidence: 0.92,
            }),
          },
        ],
      };

      mockBedrockClientSend.mockResolvedValueOnce({
        body: new TextEncoder().encode(JSON.stringify(claudeResponse)),
      });

      const result = await service.classifyDocument('DEED OF ABSOLUTE SALE text', [
        'Deed of Absolute Sale (notarized)',
        'Tax Declaration',
      ]);

      expect(result?.requirementName).toBe('Deed of Absolute Sale (notarized)');
    });

    it('should match word-reordered name via token overlap', async () => {
      const claudeResponse = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              requirementName: 'Notarized Deed of Absolute Sale',
              confidence: 0.95,
            }),
          },
        ],
      };

      mockBedrockClientSend.mockResolvedValueOnce({
        body: new TextEncoder().encode(JSON.stringify(claudeResponse)),
      });

      const result = await service.classifyDocument('DEED OF ABSOLUTE SALE text', [
        'Deed of Absolute Sale (notarized) (consularized/apostilled if executed abroad)',
        'Tax Declaration',
      ]);

      expect(result?.requirementName).toBe(
        'Deed of Absolute Sale (notarized) (consularized/apostilled if executed abroad)',
      );
    });
  });

  describe('model configuration', () => {
    it('identifies supported model families', () => {
      expect(getBedrockModelFamily('global.amazon.nova-2-lite-v1:0')).toBe('nova');
      expect(getBedrockModelFamily('anthropic.claude-3-sonnet-20240229-v1:0')).toBe('claude');
    });

    it('recognizes inference-profile IDs and ARNs', () => {
      expect(isBedrockInferenceProfile('global.amazon.nova-2-lite-v1:0')).toBe(true);
      expect(
        isBedrockInferenceProfile(
          'arn:aws:bedrock:ap-southeast-1:123456789012:inference-profile/app-profile',
        ),
      ).toBe(true);
      expect(isBedrockInferenceProfile('amazon.nova-2-lite-v1:0')).toBe(false);
    });

    it('rejects bare Nova 2 Lite model IDs', () => {
      expect(() => validateBedrockModelId('amazon.nova-2-lite-v1:0')).toThrow(
        'global.amazon.nova-2-lite-v1:0',
      );
      expect(() =>
        validateBedrockModelId(
          'arn:aws:bedrock:ap-southeast-1:123456789012:inference-profile/app-profile',
        ),
      ).not.toThrow();
    });

    it('rejects unsupported model families', () => {
      expect(() => getBedrockModelFamily('cohere.command-text-v14')).toThrow(
        'Supported model families',
      );
    });
  });

  describe('classifyMultiPageDocument', () => {
    it('should classify and group multi-page document into requirement groups', async () => {
      const claudeResponse = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              groups: [
                {
                  requirementName: 'Deed of Absolute Sale',
                  pages: [1, 2],
                  confidence: 0.96,
                },
                {
                  requirementName: 'Official Receipt',
                  pages: [3],
                  confidence: 0.92,
                },
              ],
            }),
          },
        ],
      };

      const responseUint8 = new TextEncoder().encode(JSON.stringify(claudeResponse));
      mockBedrockClientSend.mockResolvedValueOnce({
        body: responseUint8,
      });

      const pages = [
        { pageNumber: 1, text: 'DEED OF ABSOLUTE SALE Page 1' },
        { pageNumber: 2, text: 'ACKNOWLEDGMENT Page 2' },
        { pageNumber: 3, text: 'OFFICIAL RECEIPT Page 3' },
      ];

      const result = await service.classifyMultiPageDocument(pages, [
        'Deed of Absolute Sale',
        'Official Receipt',
      ]);

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        requirementName: 'Deed of Absolute Sale',
        pages: [1, 2],
        confidence: 0.96,
      });
      expect(result[1]).toEqual({
        requirementName: 'Official Receipt',
        pages: [3],
        confidence: 0.92,
      });
    });

    it('should return empty array when pages are empty', async () => {
      const result = await service.classifyMultiPageDocument([], ['Deed of Absolute Sale']);
      expect(result).toEqual([]);
    });

    it('should accept RequirementCandidate objects with guidelines and ClassificationContext', async () => {
      const claudeResponse = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              groups: [
                {
                  requirementName: '2 Valid Government Issued-ID with 3 original specimen signatures of Buyer',
                  pages: [1],
                  confidence: 0.98,
                },
                {
                  requirementName: '2 Valid Government Issued-ID with 3 original specimen signatures of Seller',
                  pages: [2],
                  confidence: 0.97,
                },
              ],
            }),
          },
        ],
      };

      const responseUint8 = new TextEncoder().encode(JSON.stringify(claudeResponse));
      mockBedrockClientSend.mockResolvedValueOnce({
        body: responseUint8,
      });

      const pages = [
        { pageNumber: 1, text: 'PASSPORT: Juan Dela Cruz specimen signatures' },
        { pageNumber: 2, text: 'DRIVERS LICENSE: Maria Santos specimen signatures' },
      ];

      const candidates = [
        {
          name: '2 Valid Government Issued-ID with 3 original specimen signatures of Buyer',
          prompt: 'Government ID of Buyer Juan Dela Cruz',
        },
        {
          name: '2 Valid Government Issued-ID with 3 original specimen signatures of Seller',
          prompt: 'Government ID of Seller Maria Santos',
        },
      ];

      const context = {
        buyerName: 'Juan Dela Cruz',
        sellerName: 'Maria Santos',
        transactionNumber: 'TXN-2026-001',
      };

      const result = await service.classifyMultiPageDocument(pages, candidates, context);

      expect(result).toHaveLength(2);
      expect(result[0].requirementName).toBe(
        '2 Valid Government Issued-ID with 3 original specimen signatures of Buyer',
      );
      expect(result[1].requirementName).toBe(
        '2 Valid Government Issued-ID with 3 original specimen signatures of Seller',
      );

      // Verify prompt sent to Bedrock contained guidelines and context
      expect(mockBedrockClientSend).toHaveBeenCalled();
      const commandArgs = (InvokeModelCommand as unknown as jest.Mock).mock.calls.at(-1)?.[0];
      expect(commandArgs).toBeDefined();
      const parsedBody = JSON.parse(commandArgs.body);
      expect(parsedBody.messages[0].content[0].text).toContain('Buyer / Applicant: Juan Dela Cruz');
      expect(parsedBody.messages[0].content[0].text).toContain('Seller / Vendor: Maria Santos');
      expect(parsedBody.messages[0].content[0].text).not.toContain('TTR-REQ-013');
      expect(parsedBody.messages[0].content[0].text).not.toContain('TTR-REQ-014');
    });
  });

  describe('extractFields', () => {
    it('should extract specific fields from document text', async () => {
      const claudeResponse = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              fields: [
                { fieldName: 'Title No.', value: 'T-123456', confidence: 0.98 },
                { fieldName: "Buyer's Name", value: 'Juan Dela Cruz', confidence: 0.95 },
                { fieldName: 'Notarized Date', value: '2026-01-15', confidence: 0.9 },
                { fieldName: 'Unit No.', value: null, confidence: 0 },
              ],
            }),
          },
        ],
      };

      const responseUint8 = new TextEncoder().encode(JSON.stringify(claudeResponse));
      mockBedrockClientSend.mockResolvedValueOnce({
        body: responseUint8,
      });

      const result = await service.extractFields('DEED OF SALE... Title No. T-123456... Buyer: Juan Dela Cruz...', [
        'Title No.',
        "Buyer's Name",
        'Notarized Date',
        'Unit No.',
      ]);

      expect(result).toHaveLength(4);
      expect(result[0]).toEqual({
        field: 'Title No.',
        fieldName: 'Title No.',
        value: 'T-123456',
        confidence: 0.98,
      });
      expect(result[3]).toEqual({
        field: 'Unit No.',
        fieldName: 'Unit No.',
        value: null,
        confidence: 0,
      });
    });

    it('should cleanly parse JSON when Bedrock includes trailing commentary with extra braces', async () => {
      // Simulates the exact bug: LLM outputs valid JSON followed by explanatory text with curly braces
      const rawClaudeOutput = `\`\`\`json
{
  "fields": [
    { "fieldName": "Title No.", "value": "T-9999", "confidence": 0.99 }
  ]
}
\`\`\`

Note: Found the title number on line 1. If you need {additional_help}, please specify.`;

      const claudeResponse = {
        content: [{ type: 'text', text: rawClaudeOutput }],
      };

      mockBedrockClientSend.mockResolvedValueOnce({
        body: new TextEncoder().encode(JSON.stringify(claudeResponse)),
      });

      const result = await service.extractFields('sample text', ['Title No.']);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        field: 'Title No.',
        fieldName: 'Title No.',
        value: 'T-9999',
        confidence: 0.99,
      });
    });

    it('should cleanly parse JSON with trailing commas', async () => {
      const rawClaudeOutput = `{
  "fields": [
    { "fieldName": "Owner", "value": "Mark", "confidence": 0.9, },
  ],
}`;

      const claudeResponse = {
        content: [{ type: 'text', text: rawClaudeOutput }],
      };

      mockBedrockClientSend.mockResolvedValueOnce({
        body: new TextEncoder().encode(JSON.stringify(claudeResponse)),
      });

      const result = await service.extractFields('sample text', ['Owner']);

      expect(result).toHaveLength(1);
      expect(result[0].value).toBe('Mark');
    });

    it('should gracefully return empty array when extraction throws an unparseable error', async () => {
      const claudeResponse = {
        content: [{ type: 'text', text: 'Totally unparseable non-json gibberish' }],
      };

      mockBedrockClientSend.mockResolvedValueOnce({
        body: new TextEncoder().encode(JSON.stringify(claudeResponse)),
      });

      const result = await service.extractFields('sample text', ['Title No.']);

      expect(result).toEqual([]);
    });
  });

  describe('extractJsonFromText', () => {
    it('should extract balanced object even when surrounded by text and extra braces', () => {
      const input = `Here is the data: {"name": "test", "nested": {"a": 1}} Extra note with {another_brace}`;
      const result = extractJsonFromText(input);
      expect(result).toEqual({ name: 'test', nested: { a: 1 } });
    });

    it('should extract balanced array from text', () => {
      const input = `Result: [{"id": 1}, {"id": 2}] and some text`;
      const result = extractJsonFromText(input);
      expect(result).toEqual([{ id: 1 }, { id: 2 }]);
    });

    it('should handle strings with escaped quotes and braces inside strings', () => {
      const input = `{"message": "Hello \\"world\\" with {braces} inside", "count": 5} and trailing {text}`;
      const result = extractJsonFromText(input);
      expect(result).toEqual({
        message: 'Hello "world" with {braces} inside',
        count: 5,
      });
    });
  });
});
