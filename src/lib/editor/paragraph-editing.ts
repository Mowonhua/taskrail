import { translate } from '../i18n';
import { EditorView } from '@codemirror/view';
import { findClusterBreak, type TransactionSpec } from '@codemirror/state';
import { taskIsComplete } from '../markdown';
import { documentField, mapSoftBreaks, modeFacet, setSoftBreaks, softBreaksField } from './state';
import { hiddenContentRanges } from './visibility';
import { paragraphAt, paragraphLayout, replaceParagraphs, type Paragraph, type ParagraphLayout } from './paragraphs';

export type ParagraphEdit = 'enter' | 'soft-enter' | 'backspace' | 'delete';

export function editParagraph(view: EditorView, intent: ParagraphEdit): boolean {
  const { state } = view;
  if (view.composing || state.readOnly || state.facet(modeFacet) !== 'todo' || state.selection.ranges.length !== 1) return false;
  const selection = state.selection.main;
  const layout = paragraphLayout(state);
  const first = paragraphAt(layout, selection.from), last = paragraphAt(layout, selection.to);
  if (first < 0 || last < 0 || layout.paragraphs.slice(first, last + 1).some(p => p.kind === 'literal')) return false;
  if (intent === 'enter' || intent === 'soft-enter') return enter(view, layout, first, last, intent === 'soft-enter');
  if (!selection.empty) {
    const left = state.doc.sliceString(layout.paragraphs[first].from, selection.from);
    const right = state.doc.sliceString(selection.to, layout.paragraphs[last].to);
    return submit(view, replaceParagraphs(state, first, last, [left + right], left.length, 'delete'));
  }
  return remove(view, layout, first, intent === 'backspace' ? -1 : 1);
}

function container(paragraph: Paragraph): number | null {
  return paragraph.kind === 'list' ? paragraph.item?.parentFrom ?? null : paragraph.item?.from ?? null;
}

function submit(view: EditorView, spec: TransactionSpec): boolean {
  if (!view.state.selection.main.empty) { view.dispatch(spec); return true; }
  const changes = view.state.changes(spec.changes);
  const hidden = hiddenContentRanges(view.state);
  let blocked = false;
  changes.iterChangedRanges((from, to) => {
    if (hidden.some(range => from < range.to && to > range.from)) blocked = true;
  });
  if (blocked) return protect(view);
  const planned = view.state.update({ ...spec, filter: false });
  const target = planned.newSelection.main.head;
  if (hiddenContentRanges(planned.state).some(range => target > range.from && target < range.to)) return protect(view);
  view.dispatch(spec);
  return true;
}

function protect(view: EditorView): true {
  view.dispatch({ effects: EditorView.announce.of(translate('请先展开或切换到对应内容视图，再编辑此段落边界。')) });
  return true;
}

function enter(view: EditorView, layout: ParagraphLayout, first: number, last: number, soft: boolean): boolean {
  const { state } = view, selection = state.selection.main;
  const paragraph = layout.paragraphs[first], ending = layout.paragraphs[last];
  if (container(paragraph) !== container(ending)) return false;
  if (selection.from < paragraph.contentFrom) {
    const raw = state.doc.sliceString(paragraph.from, paragraph.to);
    if (!/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+\[ \][ \t]*$/.test(raw)) return false;
  }
  const left = state.doc.sliceString(paragraph.from, selection.from);
  const right = state.doc.sliceString(selection.to, ending.to);
  if (soft) {
    const insert = '\n' + paragraph.indent;
    const changes = state.changes({ from: selection.from, to: selection.to, insert });
    const breaks = mapSoftBreaks(state.field(softBreaksField), changes);
    const spec = { changes, selection: { anchor: selection.from + insert.length }, effects: setSoftBreaks.of([...breaks, selection.from]), userEvent: 'input' };
    return submit(view, spec);
  }
  let prefix = paragraph.indent;
  if (paragraph.kind === 'list' && paragraph.item && selection.from <= paragraph.item.firstLineTo) {
    const item = paragraph.item;
    const line = state.doc.lineAt(item.from);
    const raw = state.doc.sliceString(paragraph.from, paragraph.to);
    const empty = !state.doc.sliceString(paragraph.contentFrom, paragraph.to).trim()
      || /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+\[ \][ \t]*$/.test(raw);
    const atFoldEnd = item.task && selection.empty && selection.head === item.firstLineTo
      && hiddenContentRanges(state).some(range => range.kind === 'fold' && range.itemFrom === item.from);
    if (empty && !atFoldEnd) {
      const indent = state.doc.sliceString(line.from, item.markerFrom);
      return submit(view, replaceParagraphs(state, first, last, [indent], indent.length, 'input'));
    }
    const marker = state.doc.sliceString(item.markerFrom, item.markerTo).replace(/\d+/, digits => String(Number(digits) + 1));
    prefix = state.doc.sliceString(line.from, item.markerFrom) + marker + (item.task ? ' [ ] ' : ' ');
    if (atFoldEnd) {
      const subtreeEnd = paragraphAt(layout, item.to);
      if (subtreeEnd < first) return protect(view);
      return submit(view, replaceParagraphs(state, subtreeEnd + 1, subtreeEnd, [prefix], prefix.length, 'input'));
    }
  }
  return submit(view, replaceParagraphs(state, first, last, [left, prefix + right], left.length + 2 + prefix.length, 'input'));
}

function unlist(view: EditorView, layout: ParagraphLayout, index: number): boolean {
  const paragraph = layout.paragraphs[index], item = paragraph.item!;
  let previous = index - 1;
  while (previous >= 0 && layout.paragraphs[previous].kind === 'empty') previous--;
  let target = previous >= 0 ? layout.paragraphs[previous].item : null;
  const items = view.state.field(documentField).items;
  while (target && target.depth > item.depth) target = items.find(candidate => candidate.from === target!.parentFrom) ?? null;
  const indent = target ? ' '.repeat(target.markerTo - view.state.doc.lineAt(target.from).from + 1) : '';
  const content = view.state.doc.sliceString(paragraph.contentFrom, paragraph.to);
  return submit(view, replaceParagraphs(view.state, index, index, [indent + content], indent.length, 'delete'));
}

function remove(view: EditorView, layout: ParagraphLayout, index: number, direction: -1 | 1): boolean {
  const { state } = view, pos = state.selection.main.head;
  const paragraph = layout.paragraphs[index];
  const raw = state.doc.sliceString(paragraph.from, paragraph.to);
  if (direction === -1 && paragraph.kind === 'list' && paragraph.item &&
    (pos === paragraph.contentFrom || /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+\[ \][ \t]*$/.test(raw))) return unlist(view, layout, index);
  if (paragraph.kind === 'empty') {
    const spec = replaceParagraphs(state, index, index, [], direction === -1 ? 'before' : 'after', 'delete');
    const group = direction === -1 && hiddenContentRanges(state).find(range =>
      range.kind === 'completed-group' && range.to === paragraph.from);
    if (group) {
      const model = state.field(documentField);
      for (let i = index - 1; i >= 0; i--) {
        const { kind, item } = layout.paragraphs[i];
        if (kind !== 'list' || !item || item.from >= group.from) continue;
        if (item.from === group.itemFrom || (item.parentFrom === group.itemFrom && item.task && !taskIsComplete(model, item))) {
          spec.selection = { anchor: item.firstLineTo };
          break;
        }
      }
    }
    return submit(view, spec);
  }
  const atBoundary = direction === -1 ? pos === paragraph.contentFrom : pos === paragraph.to;
  if (!atBoundary) {
    if (paragraph.kind !== 'text') return false;
    const offset = pos - paragraph.from, next = findClusterBreak(raw, offset, direction === 1);
    const remaining = raw.slice(0, Math.min(offset, next)) + raw.slice(Math.max(offset, next));
    return !remaining.trim() ? submit(view, replaceParagraphs(state, index, index, [paragraph.indent], paragraph.indent.length, 'delete')) : false;
  }
  const adjacentIndex = index + direction, adjacent = layout.paragraphs[adjacentIndex];
  if (!adjacent) return false;
  if (adjacent.kind === 'empty') return submit(view, replaceParagraphs(state, adjacentIndex, adjacentIndex, [], direction === -1 ? 'after' : 'before', 'delete'));
  if (adjacent.kind === 'literal' || container(adjacent) !== container(paragraph)) {
    if (!(direction === -1 && adjacent.kind === 'list' && paragraph.item?.from === adjacent.item?.from)) return protect(view);
  }
  const before = direction === -1 ? adjacent : paragraph, after = direction === -1 ? paragraph : adjacent;
  const left = state.doc.sliceString(before.from, before.to), right = state.doc.sliceString(after.contentFrom, after.to);
  return submit(view, replaceParagraphs(state, Math.min(index, adjacentIndex), Math.max(index, adjacentIndex), [left + right], left.length, 'delete'));
}
