import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import {
  ClassificationResult,
  FieldExtractionResult,
  IBedrockService,
  MultiPageGroupResult,
} from './bedrock.service.abstract.js';

export type { ClassificationResult, FieldExtractionResult, MultiPageGroupResult };

function isNullOrUndefined(field: { value: string | null }): string | null {
  return field.value === null ? null : String(field.value).trim();
}

@Injectable()
export class BedrockService extends IBedrockService {
  private readonly logger = new Logger(BedrockService.name);
  private readonly bedrockClient: BedrockRuntimeClient;
  private readonly modelId: string;

  constructor(private readonly configService: ConfigService) {
    super();

    const region = this.configService.get<string>('aws.region') || 'ap-southeast-1';
    const accessKeyId = this.configService.get<string>('aws.accessKeyId');
    const secretAccessKey = this.configService.get<string>('aws.secretAccessKey');

    const clientConfig: any = {
      region,
    };

    if (accessKeyId && secretAccessKey) {
      clientConfig.credentials = {
        accessKeyId: accessKeyId.trim(),
        secretAccessKey: secretAccessKey.trim(),
      };
    }

    this.bedrockClient = new BedrockRuntimeClient(clientConfig);
    this.modelId =
      this.configService.get<string>('aws.bedrock.modelId') ||
      'anthropic.claude-3-sonnet-20240229-v1:0';
  }

  /**
   * Classify document text into one of the provided requirement names.
   * @param ocrText The text extracted from the document
   * @param requirementNames Allowed categories
   */
  async classifyDocument(
    ocrText: string,
    requirementNames: string[],
  ): Promise<ClassificationResult | null> {
    this.logger.log('Classifying document using Bedrock');

    const prompt = `You are an AI document classifier. Based on the following document text, classify it into exactly one of these categories: ${requirementNames.join(', ')}.
    If it does not match any, choose the closest one or return null if completely unrelated.
    
    Document text:
    ${ocrText}
    
    Respond STRICTLY in the following JSON format without any markdown or extra text:
    {
      "requirementName": "Name of the requirement from the list",
      "confidence": (number between 0 and 1 indicating confidence)
    }`;

    try {
      const responseJson = await this._invokeModel(prompt);
      if (responseJson?.requirementName) {
        return {
          requirementName: responseJson.requirementName,
          confidence: responseJson.confidence || 0,
        };
      }
      return null;
    } catch (error) {
      this.logger.error('Error classifying document', error);
      throw error;
    }
  }

  /**
   * Classify and segment a multi-page document into grouped requirement pages.
   * Gives the LLM global context of all pages so continuation pages (e.g. Deed of Sale page 2 acknowledgment)
   * are grouped into the same requirement file rather than fragmented.
   * @param pages The pages with their page number and OCR text
   * @param requirementNames Allowed categories
   */
  async classifyMultiPageDocument(
    pages: { pageNumber: number; text: string }[],
    requirementNames: string[],
  ): Promise<MultiPageGroupResult[]> {
    this.logger.log(`Classifying multi-page document (${pages.length} pages) using Bedrock`);

    if (!pages || pages.length === 0 || !requirementNames || requirementNames.length === 0) {
      return [];
    }

    const pagesFormatted = pages.map((p) => `--- PAGE ${p.pageNumber} ---\n${p.text}`).join('\n\n');

    const prompt = `You are an expert AI document classifier and boundary segmenter for multi-page legal documents (such as Deed of Absolute Sale, Transfer Certificate of Title, Tax Declarations, Receipts, Identification Cards, etc.).
A single composite PDF may contain one or more distinct requirement documents.
Multi-page documents often span multiple consecutive pages (e.g. Page 1 has terms and property details, Page 2 has witness signatures and notarial acknowledgment; or a receipt or tax clearance spanning pages). Continuation pages (such as signature pages, acknowledgments, notarizations, technical descriptions, or subsequent terms) belong to the SAME logical document as their preceding page and MUST be grouped together.

Allowed Categories:
${requirementNames.join(', ')}

Document Pages:
${pagesFormatted}

Analyze all pages and group them by document. Each page MUST belong to a group.
Respond STRICTLY in the following JSON format without any markdown or extra text:
{
  "groups": [
    {
      "requirementName": "Name of the requirement from Allowed Categories",
      "pages": [1, 2],
      "confidence": 0.95
    }
  ]
}`;

    try {
      const responseJson = await this._invokeModel(prompt);
      if (responseJson?.groups && Array.isArray(responseJson.groups)) {
        return responseJson.groups
          .map((g: any) => ({
            requirementName: String(g.requirementName || 'Unclassified').trim(),
            pages: Array.isArray(g.pages)
              ? g.pages.map(Number).filter((n: number) => !Number.isNaN(n))
              : [],
            confidence: typeof g.confidence === 'number' ? Number(g.confidence) : 0.85,
          }))
          .filter((g: { pages: any[] }) => g.pages.length > 0);
      }
      return [];
    } catch (error) {
      this.logger.error('Error classifying multi-page document with Bedrock', error);
      throw error;
    }
  }

  /**
   * Extract specific fields from the document text.
   * @param ocrText The text extracted from the document
   * @param field The fields to extract
   */
  async extractFields(ocrText: string, field: string[]): Promise<FieldExtractionResult[]> {
    this.logger.log('Extracting fields using Bedrock');

    const prompt = `You are an AI data extractor. Extract the following fields from the document text: ${field.join(', ')}.
    If a field is not found in the text, its value should be null.
    
    Document text:
    ${ocrText}
    
    Respond STRICTLY in the following JSON format without any markdown or extra text:
    {
      "fields": [
        {
          "field": "Field Name",
          "value": "Extracted value or null",
          "confidence": (number between 0 and 1 indicating confidence)
        }
      ]
    }`;

    try {
      const responseJson = await this._invokeModel(prompt);
      if (responseJson?.fields && Array.isArray(responseJson.fields)) {
        return responseJson.fields
          .map((f: any) => ({
            fieldName: String(f.fieldName || f.field || f.name || '').trim(),
            value: f.value === undefined ? null : isNullOrUndefined(f),
            confidence: typeof f.confidence === 'number' ? Number(f.confidence) : 0.85,
          }))
          .filter((f: { fieldName: string }) => f.fieldName.length > 0);
      }
      return [];
    } catch (error) {
      this.logger.error('Error extracting fields', error);
      throw error;
    }
  }

  /**
   * Internal method to invoke Bedrock model and parse JSON.
   */
  private async _invokeModel(prompt: string): Promise<any> {
    const payload = {
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 1000,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: prompt }],
        },
      ],
      temperature: 0,
    };

    const command = new InvokeModelCommand({
      modelId: this.modelId,
      contentType: 'application/json',
      accept: 'application/json',
      body: JSON.stringify(payload),
    });

    const response = await this.bedrockClient.send(command);
    const responseBody = new TextDecoder().decode(response.body);
    const parsedBody = JSON.parse(responseBody);

    const textContent = parsedBody.content?.[0]?.text || '';
    // SONARQUBE ISSUE: Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking.sonarqube(typescript:S8786)
    const jsonMatch = textContent.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]);
    }

    return JSON.parse(textContent);
  }
}
