export type CanvasImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

export interface CanvasAsset {
  id: string;
  path: string;
  mimeType: CanvasImageMime;
  size: number;
  created: number;
}

export interface CanvasDocument {
  version: 1;
  id: string;
  title: string;
  elements: readonly Record<string, unknown>[];
  files: Record<string, CanvasAsset>;
}

export interface CanvasAssetPort {
  put(documentPath: string, bytes: Uint8Array, mimeType: CanvasImageMime): Promise<CanvasAsset>;
  read(documentPath: string, asset: CanvasAsset): Promise<Uint8Array>;
}

export interface CanvasSession {
  document: CanvasDocument;
  readOnly: boolean;
  commit(next: CanvasDocument): boolean;
  close(): void;
}
