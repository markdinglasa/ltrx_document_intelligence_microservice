import { DocumentImagePreprocessorService } from '../document-image-preprocessor.service.js';

describe('DocumentImagePreprocessorService', () => {
  const service = new DocumentImagePreprocessorService();

  it('trims blank borders and normalizes orientation for image uploads', async () => {
    const image = Buffer.from(`
      <svg width="400" height="300" xmlns="http://www.w3.org/2000/svg">
        <rect width="400" height="300" fill="white" />
        <rect x="120" y="100" width="160" height="80" fill="black" />
      </svg>
    `);

    const result = await service.preprocess(image, 'captured-id.png');

    expect(result).not.toEqual(image);
    expect(result.length).toBeGreaterThan(0);
  });

  it('does not transform PDFs because their pages are handled by the asynchronous OCR path', async () => {
    const pdf = Buffer.from('%PDF-1.7 sample');

    await expect(service.preprocess(pdf, 'valid-id.pdf')).resolves.toBe(pdf);
  });

  it('returns the original image when normalization fails', async () => {
    const invalidImage = Buffer.from('not an image');

    await expect(service.preprocess(invalidImage, 'captured-id.png')).resolves.toBe(invalidImage);
  });

  it('returns the original image when the input exceeds the pixel safety limit', async () => {
    const oversizedSvg = Buffer.from(
      '<svg width="100000" height="100000" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%"/></svg>',
    );

    await expect(service.preprocess(oversizedSvg, 'captured-id.png')).resolves.toBe(oversizedSvg);
  });
});
