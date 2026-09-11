import { OCRFailureReason } from '../../common/ocr-enums.js';

export function getPermanentTextractFailureReason(error: unknown): string | undefined {
  const candidate = error as { name?: string; __type?: string; message?: string; StatusMessage?: string };
  const errorType = `${candidate?.name || ''} ${candidate?.__type || ''}`;
  const message = `${candidate?.message || ''} ${candidate?.StatusMessage || ''}`.toLowerCase();

  if (message.includes('password_protected_document') || message.includes('password protected')) {
    return OCRFailureReason.PASSWORD_PROTECTED;
  }

  if (
    errorType.includes('UnsupportedDocumentException') ||
    errorType.includes('BadDocumentException') ||
    errorType.includes('InvalidParameterException') ||
    message.includes('unsupported document format')
  ) {
    return OCRFailureReason.UNSUPPORTED_CONTENT;
  }

  return undefined;
}
