import type { CanvasAssetPort, CanvasSession } from './types';
import type { CanvasSaveStatus } from './save-queue';

export interface CanvasEngineOptions {
  host: HTMLElement;
  session: CanvasSession;
  documentPath: string;
  assets: CanvasAssetPort;
  theme: 'light' | 'dark';
  language: 'zh-CN' | 'en';
  onStatus(status: CanvasSaveStatus, error?: Error): void;
}
export interface CanvasEngine {
  setTitle(title: string): void;
  addImage(file: File): Promise<void>;
  setLocked(locked: boolean): void;
  setAppearance(theme: 'light' | 'dark', language: 'zh-CN' | 'en'): void;
  canCloseWithEscape(): boolean;
  flush(): Promise<boolean>;
  exportPNG(): Promise<Blob>;
  dispose(): void;
}
