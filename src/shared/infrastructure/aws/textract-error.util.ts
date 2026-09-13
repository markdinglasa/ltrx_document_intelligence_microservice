import { OCRFailureReason } from '../../common/ocr-enums.js';

export function getPermanentTextractFailureReason(error: unknown): string | undefined {
  const candidate = error as { name?: string; __type?: string; message?: string; StatusMessage?: string };
  const errorType = `${candidate?.name || ''} ${candidate?.__type || ''}`.toLowerCase();
  const message = `${candidate?.message || ''} ${candidate?.StatusMessage || ''}`.toLowerCase();

  if (message.includes('password_protected_document') || message.includes('password protected')) {
    return OCRFailureReason.PASSWORD_PROTECTED;
  }

  if (
    message.includes('encrypted document') ||
    message.includes('encrypted file') ||
    message.includes('encryption')
  ) {
    return OCRFailureReason.ENCRYPTED_FILE;
  }

  if (
    errorType.includes('unsupporteddocumentexception') ||
    errorType.includes('invalidparameterexception') ||
    message.includes('invalid_document_type') ||
    message.includes('invalid document type') ||
    message.includes('unsupported_document') ||
    message.includes('unsupported document') ||
    message.includes('unsupported document format') ||
    message.includes('unsupported file format')
  ) {
    return OCRFailureReason.UNSUPPORTED_CONTENT;
  }

  if (
    errorType.includes('baddocumentexception') ||
    message.includes('invalid pdf') ||
    message.includes('failed to parse pdf') ||
    message.includes('no pdf header') ||
    message.includes('malformed pdf') ||
    message.includes('corrupt')
  ) {
    return OCRFailureReason.CORRUPTED_FILE;
  }

  return undefined;
}
