import { generateFileNameFromFormat } from '../file-name-generator.js';

describe('generateFileNameFromFormat', () => {
  it('should use original filename with UUID suffix when format is empty', () => {
    const result = generateFileNameFromFormat(
      null,
      {},
      'my_document.pdf',
    );
    expect(result).toMatch(/^my_document_[a-f0-9]{8}\.pdf$/);
  });

  it('should replace tokens with context values', () => {
    const format = '{applicant_name}_{requirement_name}_{date}';
    const result = generateFileNameFromFormat(
      format,
      {
        applicantName: 'john_doe',
        requirementName: 'Transfer Certificate of Title',
        date: '2026-09-04',
      },
      'raw_upload.pdf',
    );

    expect(result).toContain('john_doe');
    expect(result).toContain('transfer_certificate_of_title');
    expect(result).toContain('2026-09-04');
    expect(result.endsWith('.pdf')).toBe(true);
  });

  it('should sanitize special characters and consecutive underscores', () => {
    const format = '{service_name} / {document_name}!';
    const result = generateFileNameFromFormat(
      format,
      {
        serviceName: 'Land Title & Registration',
        documentName: 'Deed of Sale #123',
      },
      'scan.jpeg',
    );

    expect(result).not.toContain('!');
    expect(result).not.toContain('/');
    expect(result).not.toContain('&');
    expect(result.endsWith('.jpeg')).toBe(true);
  });
});
