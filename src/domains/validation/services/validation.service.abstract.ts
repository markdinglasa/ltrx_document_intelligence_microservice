export abstract class IValidationService {
  /** Validates file size (MB), accepted file types, and max files against requirement config. */
  abstract validateFile(
    fileName: string,
    fileSize: number,
    fileType: string,
    requirementId: string,
    transactionServiceId?: string | null,
    incomingFileCount?: number,
    transactionId?: string | null,
  ): Promise<{ valid: boolean; message?: string }>;

  /** Validates detected government ID type against requirement.acceptedGovernmentIds. */
  abstract validateGovernmentIdType(
    detectedIdType: string,
    requirementId: string,
  ): Promise<{ valid: boolean; message?: string }>;

  /** Checks if a file or requirement is a duplicate for a transaction. */
  abstract checkDuplicate(
    fileName: string,
    fileSize: number,
    transactionId: string,
    requirementId?: string | null,
    serviceId?: string | null,
    fileBuffer?: Buffer | null,
  ): Promise<{ isDuplicate: boolean; message?: string }>;

  /** Pre-checks for unreadable conditions (blank buffer, encrypted PDF, unsupported format). */
  abstract detectUnreadableConditions(
    fileBuffer: Buffer,
    fileName: string,
    fileType?: string,
  ): { isReadable: boolean; failureReason?: string };
}
