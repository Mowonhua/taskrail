import type { CanvasAsset, CanvasDocument } from './types';
import { lineEnd, lineStart, parseDocument } from '../markdown/parse';
import type { Tree } from '@lezer/common';

export interface CanvasMarkdownBlock {
  from: number;
  to: number;
  bodyFrom: number;
  bodyTo: number;
  indent: string;
  document: CanvasDocument | null;
}

export function createCanvasDocument(title = '画布'): CanvasDocument {
  return { version: 1, id: crypto.randomUUID(), title, elements: [], files: {} };
}

export function parseCanvasDocument(source: string): CanvasDocument | null {
  try {
    const value: unknown = JSON.parse(source);
    return validDocument(value) ? value : null;
  } catch { return null; }
}

export function serializeCanvasDocument(document: CanvasDocument): string {
  const source = JSON.stringify(document);
  if (!parseCanvasDocument(source)) throw new Error('画布数据格式不受支持');
  return source;
}

export function canvasAssetsFromText(text: string): CanvasAsset[] {
  const assets = new Map<string, CanvasAsset>();
  for (const block of scanCanvasBlocks(text)) {
    for (const asset of Object.values(block.document?.files ?? {})) assets.set(asset.path, asset);
  }
  return [...assets.values()];
}

const blockCache = new WeakMap<Tree, { text: string; blocks: CanvasMarkdownBlock[] }>();
const recentBlocks: { text: string; blocks: CanvasMarkdownBlock[] }[] = [];
export function scanCanvasBlocks(text: string, tree?: Tree): CanvasMarkdownBlock[] {
  if (!text.includes('canvas')) return [];
  if (!tree) {
    const recent = recentBlocks.find(entry => entry.text === text);
    if (recent) return recent.blocks;
  }
  const syntax = tree ?? parseDocument(text).tree;
  const cached = blockCache.get(syntax);
  if (cached?.text === text) return cached.blocks;
  const blocks: CanvasMarkdownBlock[] = [];
  syntax.iterate({ enter(ref) {
    if (ref.name !== 'FencedCode') return;
    const info = ref.node.getChild('CodeInfo');
    const marks = ref.node.getChildren('CodeMark');
    if (!info || text.slice(info.from, info.to).trim() !== 'canvas' || marks.length !== 2) return false;
    const openingEnd = lineEnd(text, ref.from);
    const closingStart = lineStart(text, marks[1].from);
    const prefix = text.slice(lineStart(text, ref.from), ref.from);
    const indent = prefix.replace(/\S/g, ' ');
    const bodyFrom = Math.min(text.indexOf('\n', openingEnd) + 1 || openingEnd, closingStart);
    const bodyTo = closingStart > bodyFrom ? closingStart - (text[closingStart - 2] === '\r' ? 2 : 1) : bodyFrom;
    const source = text.slice(bodyFrom, bodyTo).split(/\r?\n/).map(line => line.trim()).join('\n');
    blocks.push({ from: prefix.trim() ? ref.from : lineStart(text, ref.from), to: lineEnd(text, ref.to),
      bodyFrom, bodyTo, indent, document: parseCanvasDocument(source) });
    return false;
  } });
  blockCache.set(syntax, { text, blocks });
  recentBlocks.unshift({ text, blocks });
  if (recentBlocks.length > 2) recentBlocks.pop();
  return blocks;
}

const elementTypes = new Set(['rectangle', 'diamond', 'ellipse', 'line', 'arrow', 'freedraw', 'text', 'image', 'frame']);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function validAsset(value: unknown): value is CanvasAsset {
  if (!record(value) || typeof value.id !== 'string' || !/^[a-f0-9]{64}$/.test(value.id)
    || !finite(value.size) || !Number.isSafeInteger(value.size) || value.size <= 0
    || !finite(value.created) || value.created < 0 || 'dataURL' in value) return false;
  const extensions: Record<string, readonly string[]> = { 'image/png': ['png'], 'image/jpeg': ['jpg'], 'image/webp': ['webp'] };
  return typeof value.mimeType === 'string' && !!extensions[value.mimeType]?.some(extension => value.path === `.assets/${value.id}.${extension}`);
}

function validDocument(value: unknown): value is CanvasDocument {
  if (!record(value) || value.version !== 1 || typeof value.id !== 'string' || !value.id
    || typeof value.title !== 'string' || !Array.isArray(value.elements) || !record(value.files)) return false;
  if (!Object.values(value.files).every(validAsset)) return false;
  const ids = new Set<string>();
  for (const element of value.elements) {
    if (!record(element) || typeof element.id !== 'string' || !element.id || ids.has(element.id)
      || typeof element.type !== 'string' || !elementTypes.has(element.type)
      || !['x', 'y', 'width', 'height'].every(key => finite(element[key])) || 'dataURL' in element) return false;
    ids.add(element.id);
    if (element.type === 'image' && (typeof element.fileId !== 'string' || !Object.hasOwn(value.files, element.fileId))) return false;
  }
  return true;
}
