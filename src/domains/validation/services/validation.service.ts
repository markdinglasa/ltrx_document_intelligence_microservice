import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { OCRFailureReason } from '../../../shared/common/ocr-enums.js';
import DocumentEntity from '../../../shared/infrastructure/database/entities/document.entity.js';
import RequirementMappingEntity from '../../../shared/infrastructure/database/entities/requirement-mapping.entity.js';
import RequirementEntity from '../../../shared/infrastructure/database/entities/requirement.entity.js';
import { sanitizeGuid } from '../../../shared/utils/guid.util.js';
import { IValidationService } from './validation.service.abstract.js';

/**
 * Normalizes a filename by stripping random hex suffixes (e.g. _2ac74bb4),
 * copy suffixes (e.g. (1)), timestamps, and punctuation.
 */
export function normalizeFileName(fileName: string): string {
  if (!fileName) return '';
  const lastDot = fileName.lastIndexOf('.');
  const ext = lastDot === -1 ? '' : fileName.substring(lastDot).toLowerCase();
  let base = lastDot === -1 ? fileName : fileName.substring(0, lastDot);

  // Strip random hex suffixes like _2ac74bb4 or -d6a810a4 (8 to 32 hex chars)
  base = base.replace(/[_-][a-f0-9]{8,32}$/i, '');
  // Strip timestamps like _1725559404388 or _20260905_180311
  base = base.replace(/[_-]\d{10,14}$/i, '');
  // Strip copy indicators like " (1)", "_copy", " - Copy"
  base = base.replace(/\s*\(\d+\)$/i, ''); // SONARQUBE ISSUE: Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking.
  base = base.replace(/[_-]?copy$/i, '');

  return base.trim().toLowerCase() + ext;
}

@Injectable()
export class ValidationService extends IValidationService {
  private readonly logger = new Logger(ValidationService.name);

  constructor(
    @InjectRepository(DocumentEntity)
    private readonly documentRepository: Repository<DocumentEntity>,
    @InjectRepository(RequirementEntity)
    private readonly requirementRepository: Repository<RequirementEntity>,
    @InjectRepository(RequirementMappingEntity)
    private readonly requirementMappingRepo: Repository<RequirementMappingEntity>,
  ) {
    super();
  }

  /**
   * Validates file size (MB), accepted file types, and max files against requirement config.
   */
  async validateFile(
    fileName: string,
    fileSize: number,
    fileType: string,
    requirementId: string,
    transactionServiceId?: string | null,
    incomingFileCount = 1,
    transactionId?: string | null,
  ): Promise<{ valid: boolean; message?: string }> {
    try {
      const sanitizedReqId = sanitizeGuid(requirementId);
      if (!sanitizedReqId) {
        return { valid: false, message: 'Invalid requirement ID' };
      }

      const requirement = await this.requirementRepository.findOne({
        where: { id: sanitizedReqId, deletedDate: IsNull() },
      });

      if (!requirement) {
        return { valid: false, message: 'Requirement not found' };
      }

      // Assignment capacity is enforced by RequirementDocumentGuardService.

      // Validate max file size (MB converted to bytes)
      if (requirement.maxFileSize) {
        const maxSizeBytes = Number(requirement.maxFileSize) * 1024 * 1024;
        if (fileSize > maxSizeBytes) {
          return {
            valid: false,
            message: `File size exceeds the maximum allowed size of ${requirement.maxFileSize}MB`,
          };
        }
      }

      // 3. Validate accepted file types (check extension, MIME subtype, and full MIME)
      if (requirement.acceptedFileTypes) {
        const acceptedTypes = new Set(
          requirement.acceptedFileTypes.split(',').map((t: string) => t.trim().toLowerCase()),
        );
        const ext = fileName.split('.').pop()?.toLowerCase() || '';
        const mimeSubtype = (fileType || '').split('/').pop()?.toLowerCase() || '';
        const fullMime = (fileType || '').toLowerCase();

        const isAccepted =
          acceptedTypes.has(ext) ||
          acceptedTypes.has(`.${ext}`) ||
          acceptedTypes.has(fullMime) ||
          acceptedTypes.has(mimeSubtype);

        if (!isAccepted) {
          return {
            valid: false,
            message: `Invalid file type. Accepted types are: ${requirement.acceptedFileTypes}`,
          };
        }
      }

      return { valid: true };
    } catch (error: any) {
      this.logger.error(`Error validating file: ${error.message}`, error.stack);
      throw error;
    }
  }

  /**
   * Validates detected government ID type against requirement.acceptedGovernmentIds.
   */
  async validateGovernmentIdType(
    detectedIdType: string,
    requirementId: string,
  ): Promise<{ valid: boolean; message?: string }> {
    try {
      const sanitizedReqId = sanitizeGuid(requirementId);
      if (!detectedIdType || !sanitizedReqId) {
        return { valid: true };
      }

      const requirement = await this.requirementRepository.findOne({
        where: { id: sanitizedReqId, deletedDate: IsNull() },
      });

      if (!requirement?.acceptedGovernmentIds) {
        return { valid: true };
      }

      const allowedIds = new Set(
        requirement.acceptedGovernmentIds.split(',').map((id) =>
          id
            .trim()
            .toLowerCase()
            .replace(/[\s_-]+/g, ''),
        ),
      );

      const normalizedDetected = detectedIdType
        .trim()
        .toLowerCase()
        .replace(/[\s_-]+/g, '');

      if (!allowedIds.has(normalizedDetected)) {
        return {
          valid: false,
          message: `Government ID type '${detectedIdType}' is not accepted. Accepted IDs: ${requirement.acceptedGovernmentIds}`,
        };
      }

      return { valid: true };
    } catch (error: any) {
      this.logger.error(`Error validating government ID: ${error.message}`, error.stack);
      throw error;
    }
  }

  /**
   * Checks if a file or requirement is a duplicate for a transaction.
   */
  async checkDuplicate(
    fileName: string,
    fileSize: number,
    transactionId: string,
    requirementId?: string | null,
    serviceId?: string | null,
    fileBuffer?: Buffer | null,
  ): Promise<{
    isDuplicate: boolean;
    reason?: 'DUPLICATE';
    message?: string;
    existingDocumentId?: string;
    requirementId?: string | null;
    requirementName?: string | null;
  }> {
    try {
      const sanitizedTxId = sanitizeGuid(transactionId);
      // 1a. Exact file duplicate check (FileName + FileSize) within transaction
      const exactWhere: any = {
        originalFileName: fileName,
        fileSize: fileSize,
        deletedDate: IsNull(),
      };
      if (sanitizedTxId) {
        exactWhere.transactionId = sanitizedTxId;
      }

      const existingDoc = await this.documentRepository.findOne({
        where: exactWhere,
      });

      if (existingDoc) {
        return this.duplicateResult(existingDoc);
      }

      // 1b. Normalized file duplicate check:
      // If filename has random hash/timestamp suffix (e.g. _2ac74bb4 vs _d6a810a4),
      // compare normalized base name + exact fileSize within transaction
      const targetNormalized = normalizeFileName(fileName);
      const sameSizeWhere: any = {
        fileSize: fileSize,
        deletedDate: IsNull(),
      };
      if (sanitizedTxId) {
        sameSizeWhere.transactionId = sanitizedTxId;
      }

      const sameSizeDocs = await this.documentRepository.find({
        where: sameSizeWhere,
      });

      for (const doc of sameSizeDocs) {
        if (doc.originalFileName && normalizeFileName(doc.originalFileName) === targetNormalized) {
          return this.duplicateResult(doc);
        }
      }

      return { isDuplicate: false };
    } catch (error: any) {
      this.logger.error(`Error checking duplicate: ${error.message}`, error.stack);
      throw error;
    }
  }

  private async duplicateResult(document: DocumentEntity): Promise<{
    isDuplicate: true;
    reason: 'DUPLICATE';
    message: string;
    existingDocumentId: string;
    requirementId: string | null;
    requirementName: string | null;
  }> {
    let requirementName: string | null = null;
    if (document.requirementId) {
      const requirement = await this.requirementRepository.findOne({
        where: { id: document.requirementId, deletedDate: IsNull() },
      });
      requirementName = requirement?.name || null;
    }

    const message = requirementName
      ? `The selected file is a duplicate of an existing '${requirementName}' document and was not added to the requirement.`
      : 'The selected file has already been uploaded for this transaction.';
    return {
      isDuplicate: true,
      reason: 'DUPLICATE',
      message,
      existingDocumentId: document.id,
      requirementId: document.requirementId || null,
      requirementName,
    };
  }

  /** Supported extensions for OCR extraction */
  private static readonly SUPPORTED_EXTENSIONS = new Set([
    'pdf',
    'png',
    'jpg',
    'jpeg',
    'tiff',
    'tif',
  ]);

  /**
   * Pre-checks for unreadable conditions (blank buffer, unsupported format, encrypted PDF).
   */
  detectUnreadableConditions(
    fileBuffer: Buffer,
    fileName: string,
    fileType?: string,
  ): { isReadable: boolean; failureReason?: string } {
    try {
      if (!fileBuffer || fileBuffer.length === 0) {
        return { isReadable: false, failureReason: OCRFailureReason.BLANK_DOCUMENT };
      }

      const ext = fileName.split('.').pop()?.toLowerCase() || '';

      // Check if file format is supported by OCR engines (Textract / Image readers)
      if (ext && !ValidationService.SUPPORTED_EXTENSIONS.has(ext)) {
        return { isReadable: false, failureReason: OCRFailureReason.UNSUPPORTED_CONTENT };
      }

      if (
        fileType &&
        !fileType.includes('pdf') &&
        !fileType.includes('image') &&
        !fileType.includes('octet-stream')
      ) {
        return { isReadable: false, failureReason: OCRFailureReason.UNSUPPORTED_CONTENT };
      }

      if (ext === 'pdf') {
        const header = fileBuffer.toString('latin1', 0, Math.min(fileBuffer.length, 5));
        if (!header.startsWith('%PDF-')) {
          return { isReadable: false, failureReason: OCRFailureReason.CORRUPTED_FILE };
        }

        // The encryption dictionary is not guaranteed to occur near the PDF header.
        // latin1 preserves a one-byte-to-one-character mapping without decoding user data.
        if (fileBuffer.toString('latin1').includes('/Encrypt')) {
          return { isReadable: false, failureReason: OCRFailureReason.PASSWORD_PROTECTED };
        }
      }

      return { isReadable: true };
    } catch (error: any) {
      this.logger.error(`Error detecting unreadable conditions: ${error.message}`, error.stack);
      throw error;
    }
  }
}
