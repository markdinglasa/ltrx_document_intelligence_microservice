export abstract class IPdfMergeService {
  abstract stitchPages(
    sourceBuffers: Buffer[],
    pageReferences: { sourceIndex: number; localPageIndex: number }[],
  ): Promise<Buffer>;
}
