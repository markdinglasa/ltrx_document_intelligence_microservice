import { DocumentImagePreprocessorService } from '../document-image-preprocessor.service.js';
import { IdLayoutAnalysisService } from '../id-layout-analysis.service.js';

// ─── Mock OpenCV ─────────────────────────────────────────────────────────────
// Each test controls whether cv resolves with a valid Mat or not.
let cvModuleMock: any = null;
jest.mock('@techstark/opencv-js', () => {
  // Return a thenable so the module acts like a Promise (matching the real package)
  return {
    then: (resolve: any) => resolve(cvModuleMock),
  };
});

describe('IdLayoutAnalysisService', () => {
  let service: IdLayoutAnalysisService;
  let mockPreprocessor: jest.Mocked<Pick<DocumentImagePreprocessorService, 'preprocess'>>;

  const NORMALIZED = Buffer.from('normalized-image-data');

  beforeEach(() => {
    jest.clearAllMocks();
    mockPreprocessor = {
      preprocess: jest.fn().mockResolvedValue(NORMALIZED),
    };
    // Reset module-level mock so each test starts fresh
    cvModuleMock = null;
    service = new IdLayoutAnalysisService(mockPreprocessor as any);
  });

  // ─── OpenCV unavailable path ──────────────────────────────────────────────

  describe('when OpenCV WASM does not initialize (Mat is not a constructor)', () => {
    beforeEach(() => {
      // cv resolves but Mat is missing — simulates the macOS WASM failure
      cvModuleMock = { Mat: undefined };
    });

    it('returns normalizedPage and empty regions without throwing', async () => {
      const result = await service.analyzeLayout(Buffer.from('raw-image'), 'id.png');

      expect(result.normalizedPage).toEqual(NORMALIZED);
      expect(result.regions).toEqual([]);
    });

    it('emits the OpenCV unavailable WARN exactly once even across multiple analyzeLayout calls', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn');

      await service.analyzeLayout(Buffer.from('raw-image'), 'id.png');
      await service.analyzeLayout(Buffer.from('raw-image-2'), 'id2.png');
      await service.analyzeLayout(Buffer.from('raw-image-3'), 'id3.png');

      const opencvWarns = warnSpy.mock.calls.filter((args) =>
        args?.some((arg: any) => arg?.includes('OpenCV unavailable')),
      );
      // Must be exactly 1 regardless of call count (cached init)
      expect(opencvWarns).toHaveLength(1);
    });

    it('does NOT log on subsequent calls after the first init failure', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn');

      // First call triggers init
      await service.analyzeLayout(Buffer.from('first'), 'first.png');
      warnSpy.mockClear(); // reset after first call

      // Second and third calls must be completely silent
      await service.analyzeLayout(Buffer.from('second'), 'second.png');
      await service.analyzeLayout(Buffer.from('third'), 'third.png');

      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  // ─── OpenCV available path ────────────────────────────────────────────────

  describe('when OpenCV WASM initializes successfully', () => {
    beforeEach(() => {
      // Provide a minimal cv mock with necessary methods
      const mockMat = {
        data: { set: jest.fn() },
        delete: jest.fn(),
      };
      const mockEdges = { delete: jest.fn() };
      const mockContours = { size: jest.fn().mockReturnValue(0), delete: jest.fn() };
      const mockHierarchy = { delete: jest.fn() };

      cvModuleMock = {
        Mat: jest.fn().mockImplementation(() => mockMat),
        Canny: jest.fn(),
        MatVector: jest.fn().mockImplementation(() => mockContours),
        findContours: jest.fn(),
        RETR_EXTERNAL: 0,
        CHAIN_APPROX_SIMPLE: 1,
        CV_8UC1: 0,
      };
      // Second Mat() call returns edges
      cvModuleMock.Mat.mockReturnValueOnce(mockMat).mockReturnValueOnce(mockEdges);
    });

    it('returns normalizedPage and processes without logging any WARN', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn');

      // small 1×1 PNG image bytes so sharp can parse metadata
      const pngPixel = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      );
      mockPreprocessor.preprocess.mockResolvedValue(pngPixel);

      const result = await service.analyzeLayout(Buffer.from('raw'), 'id.png');

      expect(result.normalizedPage).toEqual(pngPixel);
      // No OpenCV unavailable warning should appear
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('OpenCV unavailable'));
    });

    it('falls back gracefully and returns empty regions when analyzeLayout throws internally', async () => {
      // Corrupt image that will make sharp fail even though cv is available
      mockPreprocessor.preprocess.mockResolvedValue(Buffer.from('not-valid-image'));
      cvModuleMock.Mat.mockReset();
      // Make Mat throw to simulate an internal OpenCV error
      cvModuleMock.Mat.mockImplementation(() => {
        throw new Error('WASM heap out of memory');
      });

      const result = await service.analyzeLayout(Buffer.from('raw'), 'id.png');

      // Should still return a valid result with empty regions (graceful fallback)
      expect(result.regions).toEqual([]);
    });
  });

  // ─── preprocessor interaction ─────────────────────────────────────────────
  it('always calls preprocessor.preprocess before attempting layout analysis', async () => {
    cvModuleMock = { Mat: undefined };

    await service.analyzeLayout(Buffer.from('raw-buffer'), 'test-id.jpg');

    expect(mockPreprocessor.preprocess).toHaveBeenCalledWith(
      Buffer.from('raw-buffer'),
      'test-id.jpg',
    );
  });
});
