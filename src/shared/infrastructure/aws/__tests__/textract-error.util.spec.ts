import { OCRFailureReason } from '../../../common/ocr-enums.js';
import { getPermanentTextractFailureReason } from '../textract-error.util.js';

describe('getPermanentTextractFailureReason', () => {
  it.each([
    'Textract job abc failed: INVALID_DOCUMENT_TYPE',
    'invalid document type',
    'UNSUPPORTED_DOCUMENT',
    'UNSUPPORTED DOCUMENT FORMAT',
  ])('maps %s to unsupported content', (message) => {
    expect(getPermanentTextractFailureReason(new Error(message))).toBe(
      OCRFailureReason.UNSUPPORTED_CONTENT,
    );
  });

  it('maps malformed PDF errors to corrupted file', () => {
    expect(getPermanentTextractFailureReason(new Error('Failed to parse PDF'))).toBe(
      OCRFailureReason.CORRUPTED_FILE,
    );
  });

  it('maps password-protected errors to password protected', () => {
    expect(
      getPermanentTextractFailureReason(new Error('PASSWORD_PROTECTED_DOCUMENT')),
    ).toBe(OCRFailureReason.PASSWORD_PROTECTED);
  });

  it('also reads AWS error names and status messages', () => {
    expect(
      getPermanentTextractFailureReason({
        name: 'UnsupportedDocumentException',
        StatusMessage: 'The document type is invalid',
      }),
    ).toBe(OCRFailureReason.UNSUPPORTED_CONTENT);
  });
});
