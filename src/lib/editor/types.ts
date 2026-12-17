import type { ProjectView, ViewMode } from '../contracts';
import type { ClipboardPort } from '../clipboard';
import type { CanvasAsset, CanvasSession } from '../canvas/types';
import type { TaskAnchor } from './task-anchors';

export interface EditorOptions {
  nativeSelection?: boolean;
  text: string;
  mode: ViewMode;
  taskAnchors?: readonly TaskAnchor[];
  onChange: (text: string) => void;
  onUIChange?: () => void;
  onStatus?: (message: string) => void;
  clipboard?: ClipboardPort;
  resolveResource?: (url: string) => string;
  /** 应用负责系统浏览器或本地文件打开；预览不直接访问磁盘。 */
  openLink?: (url: string) => void | Promise<void>;
  headingAddEnabled?: boolean;
  openCanvas?: (session: CanvasSession) => void;
  resolveCanvasImage?: (asset: CanvasAsset) => Promise<Blob>;
}

export type DragKind = 'item' | 'canvas';

export interface EditorActions {
  toggleTask: (from: number, group?: boolean) => void;
  toggleFold: (from: number) => void;
  toggleCompletedGroup: (parentFrom: number) => void;
  moveItem: (from: number, direction: 'up' | 'down') => void;
  moveTo: (from: number, boundary: number | null) => void;
  moveDrag: (kind: DragKind, from: number, boundary: number | null) => void;
  focusAt: (from: number) => void;
  placeCaret: (from: number) => void;
  insertTaskAt: (position: number) => void;
  openCanvas: (from: number) => void;
}

export type { ProjectView, ViewMode };
