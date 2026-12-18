import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { DocumentImagePreprocessorService } from '../document-image-preprocessor.service.js';

// Mock only child_process and fs/promises; do NOT mock node:util (breaks sharp's util.debuglog).
jest.mock('node:child_process', () => ({
  execFile: jest.fn(),
}));
jest.mock('node:fs/promises', () => ({
  mkdtemp: jest.fn(),
  writeFile: jest.fn(),
  readdir: jest.fn(),
  readFile: jest.fn(),
  rm: jest.fn(),
}));

// execFileAsync = promisify(execFile).
// Because promisify wraps the function, we can't intercept execFileAsync directly.
// Instead we patch the underlying execFile mock to call node-style callbacks so
// promisify's wrapper resolves/rejects as expected.
const mockExecFileFn = execFile as jest.MockedFunction<any>;

/** Convenience: make execFile resolve (callback with null error). */
function mockExecFileResolve(stdout = '') {
  mockExecFileFn.mockImplementationOnce((...args: any[]) => {
    const cb = args.pop();
    cb(null, stdout, '');
  });
}

/** Convenience: make execFile reject (callback with the given error). */
function mockExecFileReject(err: Error) {
  mockExecFileFn.mockImplementationOnce((...args: any[]) => {
    const cb = args.pop();
    cb(err, '', '');
  });
}

const mockMkdtemp = mkdtemp as jest.MockedFunction<any>;
const mockWriteFile = writeFile as jest.MockedFunction<any>;
const mockReaddir = readdir as jest.MockedFunction<any>;
const mockReadFile = readFile as jest.MockedFunction<any>;
const mockRm = rm as jest.MockedFunction<any>;

describe('DocumentImagePreprocessorService', () => {
  let service: DocumentImagePreprocessorService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new DocumentImagePreprocessorService();
    mockMkdtemp.mockResolvedValue('/tmp/pdf-rasterize-xyz');
    mockWriteFile.mockResolvedValue(undefined);
    mockRm.mockResolvedValue(undefined);
  });

  // ─── preprocess() ────────────────────────────────────────────────────────────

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

  // ─── rasterizePdf() ──────────────────────────────────────────────────────────

  describe('rasterizePdf', () => {
    it('returns [] immediately when pdftoppm binary is not found (ENOENT)', async () => {
      const enoentError: any = new Error('spawn pdftoppm ENOENT');
      enoentError.code = 'ENOENT';
      mockExecFileReject(enoentError);

      const result = await service.rasterizePdf(Buffer.from('%PDF'));

      expect(result).toEqual([]);
      // Temporary directory should NOT be created when binary check fails early.
      expect(mockMkdtemp).not.toHaveBeenCalled();
    });

    it('emits the pdftoppm unavailable WARN exactly once even when called multiple times', async () => {
      const loggerWarnSpy = jest.spyOn((service as any).logger, 'warn');
      const enoentError: any = new Error('spawn pdftoppm ENOENT');
      enoentError.code = 'ENOENT';
      // First -v probe fails → binary absent; subsequent calls use cached false, no more syscalls
      mockExecFileReject(enoentError);

      await service.rasterizePdf(Buffer.from('%PDF'));
      await service.rasterizePdf(Buffer.from('%PDF'));
      await service.rasterizePdf(Buffer.from('%PDF'));

      // Warning must appear only once regardless of call count
      const pdftoppmWarns = loggerWarnSpy.mock.calls.filter((args) =>
        args?.some((arg: any) => arg?.includes('pdftoppm binary not found')),
      );

      expect(pdftoppmWarns).toHaveLength(1);
    });

    it('returns page buffers when pdftoppm is available', async () => {
      const page1 = Buffer.from('page1-jpg-data');
      const page2 = Buffer.from('page2-jpg-data');

      // First call is -v probe (success), second is the actual conversion
      mockExecFileResolve(); // -v check
      mockExecFileResolve(); // actual pdftoppm run
      mockMkdtemp.mockResolvedValue('/tmp/pdf-rasterize-xyz');
      mockReaddir.mockResolvedValue(['page-1.jpg', 'page-2.jpg']);
      mockReadFile.mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);

      const result = await service.rasterizePdf(Buffer.from('%PDF'));

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual(page1);
      expect(result[1]).toEqual(page2);
      expect(mockRm).toHaveBeenCalledWith('/tmp/pdf-rasterize-xyz', {
        recursive: true,
        force: true,
      });
    });

    it('sorts pages numerically (page-2.jpg before page-10.jpg)', async () => {
      const pageBuffers: Record<string, Buffer> = {
        'page-1.jpg': Buffer.from('p1'),
        'page-2.jpg': Buffer.from('p2'),
        'page-10.jpg': Buffer.from('p10'),
      };

      mockExecFileResolve(); // -v check
      mockExecFileResolve(); // actual pdftoppm run
      mockMkdtemp.mockResolvedValue('/tmp/pdf-rasterize-xyz');
      mockReaddir.mockResolvedValue(['page-10.jpg', 'page-1.jpg', 'page-2.jpg']);
      mockReadFile.mockImplementation((_path: string) => {
        const fileName = _path.split('/').pop()!;
        return Promise.resolve(pageBuffers[fileName]);
      });

      const result = await service.rasterizePdf(Buffer.from('%PDF'));

      expect(result).toHaveLength(3);
      expect(result[0]).toEqual(Buffer.from('p1'));
      expect(result[1]).toEqual(Buffer.from('p2'));
      expect(result[2]).toEqual(Buffer.from('p10'));
    });

    it('throws and logs WARN when pdftoppm conversion fails for reasons other than ENOENT', async () => {
      const loggerWarnSpy = jest.spyOn((service as any).logger, 'warn');
      // -v probe succeeds → binary is available
      mockExecFileResolve();
      // Actual conversion fails with a non-ENOENT error
      mockExecFileReject(new Error('pdftoppm: corrupt PDF'));
      mockMkdtemp.mockResolvedValue('/tmp/pdf-rasterize-xyz');

      await expect(service.rasterizePdf(Buffer.from('%PDF'))).rejects.toThrow(
        'pdftoppm: corrupt PDF',
      );
      expect(loggerWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining('PDF rasterization failed'),
      );
      // tempDir must always be cleaned up
      expect(mockRm).toHaveBeenCalledWith('/tmp/pdf-rasterize-xyz', {
        recursive: true,
        force: true,
      });
    });
  });
});
