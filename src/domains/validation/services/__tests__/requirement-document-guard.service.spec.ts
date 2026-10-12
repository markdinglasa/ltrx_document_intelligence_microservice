import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { Test, TestingModule } from '@nestjs/testing';
import DocumentEntity from '../../../../shared/infrastructure/database/entities/document.entity.js';
import RequirementEntity from '../../../../shared/infrastructure/database/entities/requirement.entity.js';
import { RequirementDocumentGuardService } from '../requirement-document-guard.service.js';

describe('RequirementDocumentGuardService', () => {
  let service: RequirementDocumentGuardService;
  let mockDocumentRepo: any;
  let mockRequirementRepo: any;
  let mockManager: any;

  const request = {
    transactionId: 'tx-1',
    transactionServiceId: 'tx-service-1',
    requirementId: 'req-1',
    fileName: 'document.pdf',
    fileSize: 100,
    contentHash: 'hash-1',
    source: 'DIRECT_UPLOAD' as const,
  };

  beforeEach(async () => {
    mockDocumentRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    };
    mockRequirementRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'req-1', name: 'Title', maxFiles: 1 }),
    };
    mockManager = {
      getRepository: jest.fn((entity) =>
        entity === DocumentEntity ? mockDocumentRepo : mockRequirementRepo,
      ),
    };

    const mockDataSource = {
      transaction: jest.fn(async (callback) => callback(mockManager)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RequirementDocumentGuardService,
        { provide: getDataSourceToken(), useValue: mockDataSource },
        { provide: getRepositoryToken(DocumentEntity), useValue: mockDocumentRepo },
        { provide: getRepositoryToken(RequirementEntity), useValue: mockRequirementRepo },
      ],
    }).compile();

    service = module.get(RequirementDocumentGuardService);
  });

  it('hashes content consistently regardless of filename', () => {
    expect(service.hashContent(Buffer.from('same content'))).toBe(
      service.hashContent(Buffer.from('same content')),
    );
    expect(service.hashContent(Buffer.from('same content'))).not.toBe(
      service.hashContent(Buffer.from('different content')),
    );
  });

  it('accepts a distinct document while capacity remains', async () => {
    await expect(service.evaluateAssignment(request)).resolves.toMatchObject({
      allowed: true,
      outcome: 'ACCEPT',
      category: 'REQUIREMENT',
      requirementId: 'req-1',
    });
    expect(mockRequirementRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({
      lock: { mode: 'pessimistic_write' },
    }));
  });

  it('detects a hash duplicate before checking capacity', async () => {
    mockDocumentRepo.findOne.mockResolvedValueOnce({ id: 'existing-1' });

    await expect(service.evaluateAssignment(request)).resolves.toMatchObject({
      allowed: false,
      outcome: 'DUPLICATE',
      category: 'OTHER_FILES',
      existingDocumentId: 'existing-1',
    });
    expect(mockDocumentRepo.find).not.toHaveBeenCalled();
  });

  it('falls back to normalized filename and size for legacy documents', async () => {
    const legacyRequest = { ...request, contentHash: 'new-hash', fileName: 'title_abc12345.pdf' };
    mockDocumentRepo.find.mockResolvedValueOnce([
      { id: 'legacy-1', originalFileName: 'title.pdf' },
    ]);

    await expect(service.evaluateAssignment(legacyRequest)).resolves.toMatchObject({
      outcome: 'DUPLICATE',
      existingDocumentId: 'legacy-1',
    });
  });

  it('routes a document to Other Files when maxFiles is reached', async () => {
    mockRequirementRepo.findOne.mockResolvedValueOnce({ id: "req-1", name: "Test", maxFiles: 1 });
    mockDocumentRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "existing-doc-id" }]);

    await expect(service.evaluateAssignment(request)).resolves.toMatchObject({
      allowed: false,
      outcome: 'MAX_FILES_REACHED',
      category: 'OTHER_FILES',
      requirementId: null,
    });
  });

  it('allows distinct documents until maxFiles capacity is reached', async () => {
    mockRequirementRepo.findOne.mockResolvedValueOnce({ id: 'req-1', name: 'Title', maxFiles: 2 });
    mockRequirementRepo.findOne.mockResolvedValueOnce({ id: "req-1", name: "Test", maxFiles: 1 });
    mockDocumentRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "existing-doc-id" }]);

    await expect(service.evaluateAssignment(request)).resolves.toMatchObject({
      allowed: true,
      outcome: 'ACCEPT',
    });
  });

  it('uses transactionServiceId as the quota scope when available', async () => {
    await service.evaluateAssignment(request);

    expect(mockDocumentRepo.find).toHaveBeenCalledWith({
      where: expect.objectContaining({
        transactionServiceId: 'tx-service-1',
      }),
    });
  });

  it('excludes the current document from duplicate and capacity checks', async () => {
    await service.evaluateAssignment({ ...request, documentId: 'current-doc' });

    expect(mockDocumentRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: expect.any(Object) }),
    }));
  });

  it('excludes the parent document from capacity checks during composite upload', async () => {
    // We mock count to return 0, representing the fact that the query successfully excluded the parent doc
    mockDocumentRepo.find.mockResolvedValueOnce([]);

    await expect(service.evaluateAssignment({ ...request, parentDocumentId: 'parent-doc' })).resolves.toMatchObject({
      allowed: true,
      outcome: 'ACCEPT',
      category: 'REQUIREMENT',
    });

    // Verify Not(In(...)) was used
    expect(mockDocumentRepo.find).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: expect.any(Object) }),
    }));
  });
});
