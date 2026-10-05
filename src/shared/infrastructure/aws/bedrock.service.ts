import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import {
  computeTokenOverlapRatio,
  matchesDocumentAlias,
  tokenizeText,
} from '../../../domains/classification/constants/document-aliases.js';
import {
  ClassificationContext,
  ClassificationResult,
  FieldExtractionRequest,
  FieldExtractionResult,
  IBedrockService,
  MultiPageGroupResult,
  RequirementCandidate,
} from './bedrock.service.abstract.js';

export type {
  ClassificationContext,
  ClassificationResult,
  FieldExtractionRequest,
  FieldExtractionResult,
  MultiPageGroupResult,
  RequirementCandidate,
};

export type BedrockModelFamily = 'nova' | 'claude';

export function isBedrockInferenceProfile(modelId: string): boolean {
  const normalizedModelId = modelId.trim().toLowerCase();

  return (
    normalizedModelId.startsWith('global.') ||
    normalizedModelId.startsWith('us.') ||
    normalizedModelId.startsWith('eu.') ||
    normalizedModelId.startsWith('jp.') ||
    normalizedModelId.startsWith('apac.') ||
    normalizedModelId.includes(':inference-profile/')
  );
}

export function getBedrockModelFamily(modelId: string): BedrockModelFamily {
  const normalizedModelId = modelId.trim().toLowerCase();

  if (normalizedModelId.includes('nova')) {
    return 'nova';
  }

  if (normalizedModelId.includes('anthropic.claude')) {
    return 'claude';
  }

  throw new Error(
    `Unsupported Bedrock model '${modelId}'. Supported model families are Amazon Nova and Anthropic Claude.`,
  );
}

export function validateBedrockModelId(modelId: string): void {
  const normalizedModelId = modelId.trim().toLowerCase();

  if (normalizedModelId === 'amazon.nova-2-lite-v1:0') {
    throw new Error(
      'Bare Nova 2 Lite model ID is not supported for this runtime. Use global.amazon.nova-2-lite-v1:0 or an approved inference-profile ARN.',
    );
  }
}

export function isNonRetryableBedrockError(error: unknown): boolean {
  const candidate = error as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
  };

  return candidate?.$metadata?.httpStatusCode === 400 || candidate?.name === 'ValidationException';
}

function isNullOrUndefined(field: { value: string | null }): string | null {
  return field.value === null ? null : String(field.value).trim();
}

@Injectable()
export class BedrockService extends IBedrockService {
  private readonly logger = new Logger(BedrockService.name);
  private readonly bedrockClient: BedrockRuntimeClient;
  private readonly modelId: string;
  private readonly modelFamily: BedrockModelFamily;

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
      this.configService.get<string>('aws.bedrock.modelId') || 'global.amazon.nova-2-lite-v1:0';
    validateBedrockModelId(this.modelId);
    this.modelFamily = getBedrockModelFamily(this.modelId);
    this.logger.log(`Configured Bedrock model family: ${this.modelFamily}`);
  }

  /**
   * Classify document text into one of the provided requirement names or candidates.
   * @param ocrText The text extracted from the document
   * @param candidates Allowed categories or candidate definitions
   * @param context Optional transaction parties context for disambiguation
   */
  async classifyDocument(
    ocrText: string,
    candidates: (RequirementCandidate | string)[],
    context?: ClassificationContext,
  ): Promise<ClassificationResult | null> {
    this.logger.log('Classifying document using Bedrock');

    if (!candidates || candidates.length === 0) {
      return null;
    }

    const normalized = this.normalizeCandidates(candidates);
    const candidateList = this.formatCandidateList(normalized);
    const contextSection = this.formatContextSection(context);

    const prompt = `You are an expert AI document classifier for Philippine real estate and legal documents.
Based on the following document text, classify it into exactly one of the allowed categories.

Allowed Document Categories:
${candidateList}
${contextSection}
Document text:
${ocrText}

Respond STRICTLY in the following JSON format without any markdown or extra text:
{
  "requirementName": "Exact name of the requirement from Allowed Document Categories",
  "confidence": (number between 0 and 1 indicating confidence)
}`;

    try {
      const responseJson = await this._invokeModel(prompt);
      if (responseJson?.requirementName) {
        const resolvedName = this.matchCandidateName(responseJson.requirementName, normalized);
        return {
          requirementName: resolvedName,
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
   * @param candidates Allowed categories or candidate definitions with guidelines
   * @param context Optional transaction parties context for Buyer vs Seller disambiguation
   */
  async classifyMultiPageDocument(
    pages: { pageNumber: number; text: string }[],
    candidates: (RequirementCandidate | string)[],
    context?: ClassificationContext,
  ): Promise<MultiPageGroupResult[]> {
    this.logger.log(`Classifying multi-page document (${pages.length} pages) using Bedrock`);

    if (!pages || pages.length === 0 || !candidates || candidates.length === 0) {
      return [];
    }

    const normalized = this.normalizeCandidates(candidates);
    const candidateList = this.formatCandidateList(normalized);
    const contextSection = this.formatContextSection(context);

    const pagesFormatted = pages.map((p) => `--- PAGE ${p.pageNumber} ---\n${p.text}`).join('\n\n');

    const prompt = `You are an expert AI document classifier and boundary segmenter for multi-page Philippine legal and real estate documents.
A single composite PDF contains multiple distinct requirement documents (such as Condominium Certificate of Title / Transfer Certificate of Title, Deed of Absolute Sale, Tax Declaration, Buyer Government IDs, Seller Government IDs, Tax Clearance, Receipts, etc.).

Allowed Document Categories:
${candidateList}
${contextSection}
Multi-Page & Legal Continuation Rules:
1. Multi-page documents (such as Deed of Absolute Sale, Title documents, Tax Declarations) often span multiple consecutive pages.
2. Continuation pages (containing witness signatures, Notary Public acknowledgments/jurat ["BEFORE ME, a Notary Public...", "Doc No., Page No."], technical boundaries, terms and conditions) MUST be grouped together with their preceding parent document into the SAME group.
3. Keep the same document together. For example: Page 1 and Page 2 of a Deed of Absolute Sale MUST be in 1 group with pages: [1, 2].
4. Distinct documents must be separated into separate groups (e.g. Title is 1 group, Deed of Sale is 1 group, Tax Declaration is 1 group, Buyer ID is 1 group, Seller ID is 1 group).
5. Assign every page to one of the Allowed Document Categories. Only use "Unclassified" if a page is completely blank or wholly unrelated to real estate transactions.

Document Pages:
${pagesFormatted}

Analyze all pages and group them by document. Each page MUST belong to a group.
Respond STRICTLY in the following JSON format without any markdown or extra text:
{
  "groups": [
    {
      "requirementName": "Exact name of the requirement from Allowed Document Categories",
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
            requirementName: this.matchCandidateName(
              String(g.requirementName || 'Unclassified'),
              normalized,
            ),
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

  private normalizeCandidates(
    candidates: (RequirementCandidate | string)[],
  ): { name: string; guideline?: string; description?: string }[] {
    return candidates.map((c) => {
      if (typeof c === 'string') {
        return { name: c.trim() };
      }
      return {
        name: c.name.trim(),
        guideline: c.prompt?.trim(),
        description: c.description?.trim(),
      };
    });
  }

  private formatCandidateList(
    candidates: { name: string; guideline?: string; description?: string }[],
  ): string {
    return candidates
      .map((c, index) => {
        let desc = `${index + 1}. Category: "${c.name}"`;
        if (c.description) {
          desc += `\n   Description: ${c.description}`;
        }
        if (c.guideline) {
          desc += `\n   Identification Guidelines & Cues: ${c.guideline}`;
        }
        return desc;
      })
      .join('\n');
  }

  private formatContextSection(context?: ClassificationContext): string {
    if (
      !context?.buyerName &&
      !context?.sellerName &&
      !context?.applicantName &&
      !context?.fileName
    ) {
      return '';
    }

    const lines: string[] = ['\n--- TRANSACTION PARTIES CONTEXT & DISAMBIGUATION ---'];
    if (context.fileName) {
      lines.push(`- Source Document File Name: ${context.fileName}`);
    }
    if (context.buyerName || context.applicantName) {
      lines.push(`- Buyer / Applicant: ${context.buyerName || context.applicantName}`);
    }
    if (context.sellerName) {
      lines.push(`- Seller / Vendor: ${context.sellerName}`);
    }
    if (context.transactionNumber) {
      lines.push(`- Transaction Reference: ${context.transactionNumber}`);
    }

    lines.push(`
CRITICAL ID & SPECIMEN SIGNATURE DISAMBIGUATION RULES:
- When encountering Philippine Government Identification cards (e.g. Passport, Driver License, UMID, PhilSys, SSS, PRC, Postal ID) or pages containing specimen signatures:
  1. Inspect the source file name and person's name on the ID/signatures.
  2. If the source file name or text indicates "Buyer" (e.g. "Valid ID (Buyer)", "Buyer ID"), classify it under the Buyer ID requirement (e.g. "2 Valid Government Issued-ID with 3 original specimen signatures of Buyer").
  3. If the source file name or text indicates "Seller" (e.g. "Valid ID (Seller)", "Seller ID"), classify it under the Seller ID requirement (e.g. "2 Valid Government Issued-ID with 3 original specimen signatures of Seller").
  4. If the person's name matches Buyer / Applicant, classify under Buyer ID requirement. If it matches Seller / Vendor, classify under Seller ID requirement.
  5. DO NOT mark a Buyer or Seller government ID as "Unclassified", "OTHER_FILES", or "UNCATEGORIZED" if corresponding Buyer/Seller ID requirements exist in the Allowed Document Categories.`);

    return lines.join('\n') + '\n';
  }
  private findExactMatch(
    lower: string,
    candidates: { name: string; guideline?: string }[],
  ): string | null {
    const exact = candidates.find((c) => c.name.toLowerCase() === lower);
    if (exact) return exact.name;

    for (const c of candidates) {
      if (c.name.includes('/')) {
        const parts = c.name.split('/').map((p) => p.trim().toLowerCase());
        if (parts.some((p) => p === lower || lower.includes(p) || p.includes(lower))) {
          return c.name;
        }
      }
    }
    return null;
  }

  private findTokenOverlapMatch(
    clean: string,
    candidates: { name: string; guideline?: string }[],
  ): string | null {
    const returnedTokens = tokenizeText(clean);
    if (returnedTokens.size === 0) return null;

    let bestCandidate: { name: string; score: number } | null = null;
    for (const c of candidates) {
      const candidateTokens = tokenizeText(c.name);
      const score = computeTokenOverlapRatio(returnedTokens, candidateTokens);
      if (score >= 0.5 && (!bestCandidate || score > bestCandidate.score)) {
        bestCandidate = { name: c.name, score };
      }
    }
    return bestCandidate ? bestCandidate.name : null;
  }

  private matchCandidateName(
    returnedName: string,
    candidates: { name: string; guideline?: string }[],
  ): string {
    const clean = returnedName.trim();
    const lower = clean.toLowerCase();

    // 1 & 2. Exact match & Slash-separated component match
    const exactOrPartial = this.findExactMatch(lower, candidates);
    if (exactOrPartial) return exactOrPartial;

    // 3. Philippine Document Alias / Acronym match
    for (const c of candidates) {
      if (matchesDocumentAlias(clean, c.name)) {
        return c.name;
      }
    }

    // 4. Word Token Overlap Scoring (handles safe word reordering)
    const tokenMatch = this.findTokenOverlapMatch(clean, candidates);
    if (tokenMatch) return tokenMatch;

    return clean;
  }

  /**
   * Extract specific fields from the document text.
   * @param ocrText The text extracted from the document
   * @param field The fields to extract
   */
  async extractFields(
    ocrText: string,
    fields: (string | FieldExtractionRequest)[],
    documentContext?: string,
  ): Promise<FieldExtractionResult[]> {
    this.logger.log('Extracting fields using Bedrock');

    const fieldNames = fields.map((f) => (typeof f === 'string' ? f : f.name));
    const fieldDescriptions = fields
      .filter((f): f is FieldExtractionRequest => typeof f !== 'string' && !!f.description)
      .map((f) => `- ${f.name}: ${f.description}`)
      .join('\n    ');

    const contextSection = documentContext
      ? `\n    Context about this document:\n    ${documentContext}\n`
      : '';
    const fieldDescriptionsSection = fieldDescriptions
      ? `\n    Field Guidelines:\n    ${fieldDescriptions}\n`
      : '';

    const prompt = `You are an AI data extractor. Extract the following fields from the document text: ${fieldNames.join(', ')}.
    If a field is not found in the text, its value should be null.
    ${contextSection}${fieldDescriptionsSection}
    Document text:
    ${ocrText}
    
    IMPORTANT: Use the EXACT "Field Name" strings provided above in your JSON keys. Do not alter, abbreviate, or omit punctuation from the field names.
    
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
          .map((f: any) => {
            const name = String(f.fieldName || f.field || f.name || '').trim();
            return {
              field: name,
              fieldName: name,
              value: f.value === undefined ? null : isNullOrUndefined(f),
              confidence: typeof f.confidence === 'number' ? Number(f.confidence) : 0.85,
            };
          })
          .filter((f: { field: string; fieldName: string }) => f.field.length > 0);
      }
      return [];
    } catch (error: any) {
      this.logger.warn(
        `Failed to extract fields from document via Bedrock: ${error?.message || error}. Proceeding with empty fields.`,
      );
      return [];
    }
  }

  /**
   * Internal method to invoke Bedrock model and parse JSON.
   */
  private async _invokeModel(prompt: string): Promise<any> {
    const payload =
      this.modelFamily === 'nova'
        ? {
            messages: [{ role: 'user', content: [{ text: prompt }] }],
            inferenceConfig: { maxTokens: 1000, temperature: 0 },
          }
        : {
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

    const textContent =
      this.modelFamily === 'nova'
        ? parsedBody.output?.message?.content?.find((content: { text?: string }) => content.text)
            ?.text || ''
        : parsedBody.content?.[0]?.text || '';

    if (!textContent) {
      throw new Error(`Bedrock ${this.modelFamily} response did not contain text content`);
    }

    return extractJsonFromText(textContent);
  }
}

/**
 * Safely extracts and parses JSON from raw LLM output text.
 * Handles markdown code fences, balanced brace/bracket tracking (avoiding
 * greedy regex trapping of trailing commentary/braces), and trailing comma cleanup.
 */

function updateJsonBoundsState(
  char: string,
  state: { depth: number; inString: boolean; isEscaped: boolean },
  openChar: string,
  closeChar: string,
) {
  if (state.inString) {
    if (state.isEscaped) {
      state.isEscaped = false;
    } else if (char === '\\') {
      state.isEscaped = true;
    } else if (char === '"') {
      state.inString = false;
    }
  } else if (char === '"') {
    state.inString = true;
  } else if (char === openChar) {
    state.depth++;
  } else if (char === closeChar) {
    state.depth--;
  }
}

function findJsonBounds(cleaned: string, startIndex: number, isObject: boolean): number {
  const openChar = isObject ? '{' : '[';
  const closeChar = isObject ? '}' : ']';
  const state = { depth: 0, inString: false, isEscaped: false };

  for (let i = startIndex; i < cleaned.length; i++) {
    const char = cleaned[i];
    updateJsonBoundsState(char, state, openChar, closeChar);

    if (!state.inString && char === closeChar && state.depth === 0) {
      return i;
    }
  }
  return -1;
}

export function extractJsonFromText(text: string): any {
  if (!text?.trim()) {
    throw new Error('Empty text received from LLM');
  }

  let cleaned = text.trim();

  // 1. Strip markdown code fences if present (```json ... ``` or ``` ...)
  const codeBlockMatch = new RegExp(/```(?:json)?\s*([\s\S]*?)\s*```/i).exec(cleaned);
  if (codeBlockMatch?.[1]) {
    cleaned = codeBlockMatch[1].trim();
  }

  // 2. Locate the first '{' or '['
  const firstBrace = cleaned.indexOf('{');
  const firstBracket = cleaned.indexOf('[');
  let startIndex = -1;
  let isObject = true;

  if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
    startIndex = firstBrace;
  } else if (firstBracket !== -1) {
    startIndex = firstBracket;
    isObject = false;
  }

  if (startIndex === -1) {
    return JSON.parse(cleaned);
  }

  // 3. Scan forward with brace/bracket counting, skipping string literals and escape sequences
  const endIndex = findJsonBounds(cleaned, startIndex, isObject);

  const jsonCandidate =
    endIndex === -1 ? cleaned.substring(startIndex) : cleaned.substring(startIndex, endIndex + 1);

  // 4. Try parsing extracted balanced slice
  try {
    return JSON.parse(jsonCandidate);
  } catch {
    // 5. Cleanup trailing commas before closing braces/brackets and retry
    const sanitized = jsonCandidate.replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(sanitized);
  }
}
