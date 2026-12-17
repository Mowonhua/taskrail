import { Prec, Transaction, type Extension } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import { keymap, WidgetType, type EditorView, type ViewUpdate } from '@codemirror/view';
import type { CanvasDocument, CanvasSession } from '../canvas/types';
import { createCanvasDocument, parseCanvasDocument, scanCanvasBlocks, serializeCanvasDocument } from '../canvas/model';
import type { SourceReturn } from '../contracts';
import { actionsFacet, documentField, mapSoftBreaks, modeFacet, resourcesFacet, setSoftBreaks, softBreaksField, sourceViewFacet } from './state';
import { createCanvasThumbnail } from '../canvas/thumbnail';
import { paragraphAt, paragraphLayout, replaceParagraphs } from './paragraphs';
import { captureSourcePosition, restoreSourcePosition } from './source-position';
import { hiddenContentRanges } from './visibility';
import { archiveSections } from '../markdown';

interface CanvasAnchor {
  from: number;
  to: number;
  baseline: string;
  document: CanvasDocument;
  position: SourceReturn;
  valid: boolean;
  submitting: boolean;
}

export class CanvasEditor {
  private active?: CanvasAnchor;
  private generation = 0;
  constructor(private readonly view: EditorView, private readonly openCanvas?: (session: CanvasSession) => void) {}

  canInsert(): boolean {
    const { state } = this.view;
    if (!this.openCanvas || this.readOnly() || this.view.composing || state.selection.ranges.length !== 1) return false;
    const cursor = state.selection.main.head;
    if (hiddenContentRanges(state).some(range => cursor >= range.from && (cursor < range.to || cursor === state.doc.length && cursor === range.to))) return true;
    const layout = paragraphLayout(state), paragraph = layout.paragraphs[paragraphAt(layout, cursor)];
    return paragraph?.kind !== 'literal' || state.field(documentField).headings.some(heading => cursor >= heading.from && cursor <= heading.to);
  }

  update(update: ViewUpdate): void {
    const anchor = this.active;
    if (!anchor) return;
    for (const transaction of update.transactions) {
      if (!transaction.docChanged) continue;
      transaction.changes.iterChangedRanges((from, to) => {
        if (!anchor.submitting && (from === to ? from > anchor.from && from < anchor.to : from < anchor.to && to > anchor.from)) anchor.valid = false;
      });
      anchor.from = transaction.changes.mapPos(anchor.from, anchor.submitting ? -1 : 1);
      anchor.to = transaction.changes.mapPos(anchor.to, anchor.submitting ? 1 : -1);
      anchor.position = { ...anchor.position, anchor: transaction.changes.mapPos(anchor.position.anchor, 1), cursor: transaction.changes.mapPos(anchor.position.cursor, 1) };
    }
  }

  invalidate(): void { this.active = undefined; this.generation++; }

  open(from: number): boolean {
    if (!this.openCanvas) return false;
    const state = this.view.state;
    const block = scanCanvasBlocks(state.doc.toString(), state.field(documentField).tree).find(block => block.from === from);
    if (!block?.document) return false;
    this.invalidate();
    const generation = this.generation;
    const anchor: CanvasAnchor = { from: block.from, to: block.to, baseline: state.doc.sliceString(block.from, block.to),
      document: block.document, position: captureSourcePosition(this.view), valid: true, submitting: false };
    this.active = anchor;
    const readOnly = this.readOnly();
    this.openCanvas({
      document: parseCanvasDocument(serializeCanvasDocument(block.document))!, readOnly,
      commit: next => !readOnly && this.commit(anchor, next),
      close: () => {
        if (this.active !== anchor) return;
        this.active = undefined;
        this.view.dispatch({ selection: { anchor: Math.min(anchor.position.cursor, this.view.state.doc.length) }, annotations: Transaction.addToHistory.of(false) });
        this.view.focus();
        restoreSourcePosition(this.view, anchor.position, () => this.generation === generation);
      },
    });
    return true;
  }

  insert(): boolean {
    const { state } = this.view;
    if (!this.canInsert()) return false;
    const cursor = state.selection.main.head;
    // 浏览器的文末导航可把光标放到过滤分区末端；插入位置不能沿用不可见原文坐标。
    // 折叠内容中的落点统一退回待办末尾，避免新画布仍被原父项的折叠范围遮住。
    const hidden = hiddenContentRanges(state).find(range => cursor >= range.from && (cursor < range.to || cursor === state.doc.length && cursor === range.to));
    if (hidden) {
      const from = state.facet(modeFacet) === 'source' ? hidden.from : archiveSections(state.field(documentField))[0]?.from ?? state.doc.length;
      const breaks = /\n*$/.exec(state.doc.sliceString(Math.max(0, from - 2), from))![0].length;
      return this.writeInsert(from, from, from ? '\n'.repeat(Math.max(0, 2 - breaks)) : '', '');
    }
    const layout = paragraphLayout(state);
    const paragraph = layout.paragraphs[paragraphAt(layout, cursor)];
    const heading = state.field(documentField).headings.some(heading => cursor >= heading.from && cursor <= heading.to);
    if (paragraph?.kind === 'literal' && !heading) return false;
    const line = state.doc.lineAt(cursor);
    const empty = !line.text.trim();
    let indent = paragraph?.indent ?? '';
    if (paragraph?.item) {
      const first = state.doc.lineAt(paragraph.item.from);
      const markerEnd = paragraph.item.markerTo - first.from;
      indent = ' '.repeat(markerEnd + (first.text.slice(markerEnd).match(/^[ \t]+/)?.[0].length ?? 0));
    }
    const from = empty ? line.from : state.doc.lineAt(paragraph?.to ?? cursor).to;
    const to = empty ? line.to : from;
    const prefix = empty ? '' : '\n\n';
    return this.writeInsert(from, to, prefix, indent);
  }

  private writeInsert(from: number, to: number, prefix: string, indent: string): boolean {
    const document = createCanvasDocument();
    const source = `${indent}\`\`\`canvas\n${indent}${serializeCanvasDocument(document)}\n${indent}\`\`\``;
    const insert = `${prefix}${source}\n\n${indent}`;
    this.view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, annotations: isolateHistory.of('full'), userEvent: 'input.canvas' });
    return this.open(from + prefix.length);
  }

  private readOnly(): boolean {
    const { state } = this.view;
    return state.readOnly || state.facet(modeFacet) === 'archive' || state.facet(sourceViewFacet) === 'archive';
  }

  remove(from: number): boolean { return !this.readOnly() && deleteCanvasBlock(this.view, from); }

  private commit(anchor: CanvasAnchor, next: CanvasDocument): boolean {
    if (this.active !== anchor || !anchor.valid || this.readOnly() || next.id !== anchor.document.id) return false;
    const { state } = this.view;
    if (state.doc.sliceString(anchor.from, anchor.to) !== anchor.baseline) { anchor.valid = false; return false; }
    const block = scanCanvasBlocks(state.doc.toString(), state.field(documentField).tree).find(block => block.from === anchor.from && block.to === anchor.to);
    if (!block?.document) return false;
    try {
      const document = { ...next, files: { ...anchor.document.files, ...next.files } };
      const json = serializeCanvasDocument(document);
      const source = anchor.baseline.slice(0, block.bodyFrom - block.from) + block.indent + json + anchor.baseline.slice(block.bodyTo - block.from);
      if (source === anchor.baseline) return true;
      anchor.submitting = true;
      this.view.dispatch({ changes: { from: anchor.from, to: anchor.to, insert: source }, annotations: isolateHistory.of('full'), userEvent: 'input.canvas' });
      anchor.baseline = source; anchor.document = parseCanvasDocument(json)!;
      if (this.view.state.doc.sliceString(anchor.from, anchor.to) !== source) { anchor.valid = false; return false; }
      return true;
    } catch { return false; }
    finally { anchor.submitting = false; }
  }
}

const previews = new WeakMap<HTMLElement, () => void>();

export class CanvasWidget extends WidgetType {
  constructor(readonly canvas: CanvasDocument, readonly from: number) { super(); }
  eq(other: CanvasWidget): boolean { return this.canvas === other.canvas && this.from === other.from; }
  toDOM(view: EditorView): HTMLElement {
    const card = document.createElement('div'); card.className = 'fm-canvas-card'; card.dataset.canvasFrom = String(this.from);
    const title = document.createElement('span'); title.className = 'fm-canvas-title'; title.textContent = this.canvas.title || '画布';
    const expand = document.createElement('button'); expand.type = 'button'; expand.className = 'fm-canvas-expand';
    expand.setAttribute('aria-label', `展开画布：${this.canvas.title || '画布'}`); expand.title = '展开画布';
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); icon.setAttribute('viewBox', '0 0 20 20'); icon.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path'); path.setAttribute('d', 'M12 3h5v5 M17 3l-6 6 M8 17H3v-5 M3 17l6-6');
    path.setAttribute('fill', 'none'); path.setAttribute('stroke', 'currentColor'); path.setAttribute('stroke-width', '1.5'); icon.append(path); expand.append(icon);
    expand.addEventListener('click', () => view.state.facet(actionsFacet).openCanvas(Number(card.dataset.canvasFrom)));
    const preview = createCanvasThumbnail(this.canvas, view.state.facet(resourcesFacet).resolveCanvasImage);
    previews.set(card, preview.dispose);
    card.append(preview.element, title, expand); return card;
  }
  destroy(dom: HTMLElement): void { previews.get(dom)?.(); previews.delete(dom); }
  ignoreEvent(): boolean { return true; }
}

export function moveCanvasBlock(view: EditorView, from: number, boundary: number | null): boolean {
  const { state } = view;
  if (view.composing || state.readOnly || state.facet(modeFacet) !== 'todo') return false;
  const block = scanCanvasBlocks(state.doc.toString(), state.field(documentField).tree).find(block => block.from === from);
  if (!block?.document) return false;
  if (hiddenContentRanges(state).some(range => block.from < range.to && block.to > range.from)) return false;
  const layout = paragraphLayout(state), index = paragraphAt(layout, block.from), paragraph = layout.paragraphs[index];
  if (paragraph?.from !== block.from || paragraph.to !== block.to || paragraph.kind !== 'literal') return false;

  const removal = state.update({ ...replaceParagraphs(state, index, index, [], 'before', 'move'), userEvent: 'move' });
  const remaining = paragraphLayout(removal.state), hidden = hiddenContentRanges(removal.state);
  const visible = (position: number): boolean => !hidden.some(range => position >= range.from && position < range.to);
  let targetIndex: number;
  let indent = '';
  if (boundary === null) {
    let last = -1;
    for (let candidate = 0; candidate < remaining.paragraphs.length; candidate++) {
      const current = remaining.paragraphs[candidate];
      if (current.kind !== 'empty' && visible(current.from)) last = candidate;
    }
    if (last < 0) return false;
    targetIndex = last + 1;
  } else {
    const mapped = removal.changes.mapPos(boundary, 1);
    targetIndex = remaining.paragraphs.findIndex(candidate => candidate.from === mapped);
    const target = remaining.paragraphs[targetIndex];
    if (!target || !visible(target.from)) return false;
    const line = removal.state.doc.lineAt(target.from);
    indent = target.item
      ? target.from === target.item.moveFrom ? /^[ \t]*/.exec(line.text)![0] : target.indent
      : '';
  }
  const source = state.doc.sliceString(paragraph.from, paragraph.to);
  const text = source.split('\n').map(line => line ? indent + (line.startsWith(block.indent) ? line.slice(block.indent.length) : line) : '').join('\n');
  const insertion = removal.state.update({ ...replaceParagraphs(removal.state, targetIndex, targetIndex - 1, [text], 0, 'move'), userEvent: 'move' });
  if (insertion.state.doc.eq(state.doc)) return true;
  const changes = removal.changes.compose(insertion.changes);
  view.dispatch({ changes, annotations: isolateHistory.of('full'), userEvent: 'move' });
  return true;
}

export function deleteCanvasBlock(view: EditorView, from: number): boolean {
  const { state } = view;
  if (view.composing || state.readOnly || state.facet(modeFacet) === 'source') return false;
  const block = scanCanvasBlocks(state.doc.toString(), state.field(documentField).tree).find(block => block.from === from);
  if (!block) return false;
  if (hiddenContentRanges(state).some(range => block.from < range.to && block.to > range.from)) return false;
  const layout = paragraphLayout(state), index = paragraphAt(layout, block.from);
  const paragraph = layout.paragraphs[index];
  const spec = paragraph?.from === block.from && paragraph.to === block.to
    ? replaceParagraphs(state, index, index, [], 'before', 'delete')
    : { changes: { from: block.from, to: block.to, insert: '' }, selection: { anchor: block.from }, userEvent: 'delete' };
  const breaks = state.field(softBreaksField).filter(position => position !== block.from - 1);
  view.dispatch({ ...spec, effects: setSoftBreaks.of(mapSoftBreaks(breaks, state.changes(spec.changes))), annotations: isolateHistory.of('full') });
  return true;
}

function deleteAdjacentCanvas(view: EditorView, direction: -1 | 1): boolean {
  const { state } = view;
  if (view.composing || state.readOnly || state.selection.ranges.length !== 1) return false;
  const selection = state.selection.main;
  if (!selection.empty) return false;
  const adjacent = (from: number, to: number): boolean => /^\n{0,2}[ \t]*$/.test(state.doc.sliceString(from, to));
  const blocks = scanCanvasBlocks(state.doc.toString(), state.field(documentField).tree);
  const block = direction === -1
    ? blocks.filter(block => block.to <= selection.head && adjacent(block.to, selection.head)).at(-1)
    : blocks.find(block => block.from >= selection.head && adjacent(selection.head, block.from));
  return !!block && deleteCanvasBlock(view, block.from);
}

export const canvasEditing: Extension = Prec.highest(keymap.of([
  { key: 'Backspace', run: view => deleteAdjacentCanvas(view, -1), shift: view => deleteAdjacentCanvas(view, -1) },
  { key: 'Delete', run: view => deleteAdjacentCanvas(view, 1), shift: view => deleteAdjacentCanvas(view, 1) },
  { key: 'Mod-Backspace', run: view => deleteAdjacentCanvas(view, -1) },
  { key: 'Mod-Delete', run: view => deleteAdjacentCanvas(view, 1) },
  { key: 'Ctrl-h', run: view => deleteAdjacentCanvas(view, -1) },
]));
