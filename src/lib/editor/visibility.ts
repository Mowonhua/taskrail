import { translate } from '../i18n';
import { EditorSelection, EditorState, Prec, Transaction, type Extension } from '@codemirror/state';
import { Decoration, EditorView, keymap, type DecorationSet } from '@codemirror/view';
import { completedChildGroups, getHiddenRanges, type DocumentModel } from '../markdown';
import { documentField, expandedCompletedGroupsField, foldsField, modeFacet, sourceViewFacet } from './state';
import { paragraphAt, paragraphLayout } from './paragraphs';
import { fencedBlockEditing } from './fenced-block-editing';
import { sourceScopeField } from './source-scope';

export interface HiddenContentRange {
  from: number; to: number;
  kind: 'completed' | 'completed-group' | 'filtered' | 'fold';
  itemFrom: number | null;
  count: number;
}
interface VisibilityCache {
  mode: string; folds: ReadonlySet<number>; expandedGroups: ReadonlySet<number>;
  ranges: readonly HiddenContentRange[]; atoms?: DecorationSet;
}
const visibilityCache = new WeakMap<DocumentModel, VisibilityCache>();

export function hiddenContentRanges(state: EditorState): readonly HiddenContentRange[] {
  const mode = state.facet(modeFacet);
  if (mode === 'source') return (state.field(sourceScopeField, false) ?? []).map(range => ({ ...range, kind: 'filtered', itemFrom: null, count: 0 }));
  const model = state.field(documentField);
  const folds = state.field(foldsField);
  const expandedGroups = state.field(expandedCompletedGroupsField, false) ?? new Set<number>();
  const cached = visibilityCache.get(model);
  if (cached?.mode === mode && cached.folds === folds && cached.expandedGroups === expandedGroups) return cached.ranges;
  const separators = paragraphLayout(state).separators;
  const separatorEnds = new Map<number, number>();
  for (const separator of separators) separatorEnds.set(separator.from + 1, separator.to);
  const absorbSeparator = (to: number): number => separatorEnds.get(to) ?? to;
  const ranges: HiddenContentRange[] = getHiddenRanges(model,mode)
    .map(range => ({ from: range.from, to: mode === 'todo' ? absorbSeparator(range.to) : range.to, kind: mode === 'todo' ? 'completed' : 'filtered', itemFrom: range.parentFrom, count: range.count }));
  for (const item of model.items) {
    if (folds.has(item.from) && item.to > item.firstLineTo) {
      const to = Math.min(state.doc.lineAt(item.to).to + 1, state.doc.length);
      ranges.push({ from: item.firstLineTo, to: absorbSeparator(to), kind: 'fold', itemFrom: item.from, count: 0 });
    }
  }
  for (const group of completedChildGroups(model)) {
    if (!expandedGroups.has(group.parentFrom!)) ranges.push({ ...group, to: absorbSeparator(group.to), kind: 'completed-group', itemFrom: group.parentFrom });
  }
  ranges.sort((a,b)=>a.from-b.from || b.to-a.to);
  const merged: HiddenContentRange[] = [];
  for (const range of ranges) {
    if (range.from >= range.to) continue;
    const previous = merged.at(-1);
    if (previous && range.from < previous.to) { previous.to = Math.max(previous.to, range.to); continue; }
    if (previous && previous.to === range.from && previous.kind === 'completed' && range.kind === 'completed' && previous.itemFrom === range.itemFrom) {
      previous.to = range.to; previous.count += range.count; continue;
    }
    merged.push({ ...range });
  }
  visibilityCache.set(model,{ mode, folds, expandedGroups, ranges: merged });
  return merged;
}
export function hiddenContentAtoms(state: EditorState): DecorationSet {
  const ranges = hiddenContentRanges(state);
  if (!ranges.length) return Decoration.none;
  if (state.facet(modeFacet) === 'source') return Decoration.set(ranges.map(range => Decoration.mark({}).range(range.from, range.to)), true);
  const cached = visibilityCache.get(state.field(documentField))!;
  return cached.atoms ??= Decoration.set(ranges.map(range => Decoration.mark({}).range(range.from,range.to)),true);
}
function nearbyRange(ranges: readonly HiddenContentRange[], position: number): number {
  let low = 0; let high = ranges.length;
  while (low < high) { const middle = (low + high) >>> 1; if (ranges[middle].to < position) low = middle + 1; else high = middle; }
  return low;
}
function visibleBoundary(state: EditorState, range: HiddenContentRange, direction: -1 | 1): number {
  if (direction === 1) return range.to;
  if (range.kind === 'fold') return range.from;
  if (!range.from) return range.to;
  const previous = state.doc.sliceString(Math.max(0,range.from-2),range.from);
  return range.from - (previous.endsWith('\r\n') ? 2 : previous.endsWith('\n') ? 1 : 0);
}
export function protectHiddenDelete(view: EditorView, direction: -1 | 1, allowEmptyParagraph = false): boolean {
  if (view.composing || view.state.selection.ranges.some(range=>!range.empty)) return false;
  const hidden = hiddenContentRanges(view.state);
  let protectedSelection = false;
  const selections = view.state.selection.ranges.map(selection => {
    const position = selection.head;
    const index = nearbyRange(hidden,Math.max(0,position - (direction === -1 ? 2 : 0)));
    for (let next = index; next < Math.min(index+2,hidden.length); next++) {
      const range = hidden[next];
      let previous = visibleBoundary(view.state,range,-1);
      for (const atomicRanges of view.state.facet(EditorView.atomicRanges)) {
        atomicRanges(view).between(previous, previous, (from, to) => {
          if (from < previous && previous < to) previous = from;
        });
      }
      const separator = range.kind === 'fold' ? view.state.doc.sliceString(range.to,Math.min(view.state.doc.length,range.to+2)) : '';
      const backwardLimit = range.to + (separator.startsWith('\r\n') ? 2 : separator.startsWith('\n') ? 1 : 0);
      const touches = direction === -1 ? position > range.from && position <= backwardLimit : position >= Math.min(previous,range.from) && position < range.to;
      if (!touches) continue;
      if (allowEmptyParagraph && !view.state.readOnly && range.kind === 'completed-group' && position === range.to
        && view.state.selection.ranges.length === 1 && view.state.facet(modeFacet) === 'todo') {
        const layout = paragraphLayout(view.state);
        if (layout.paragraphs[paragraphAt(layout, position)]?.kind === 'empty') return selection;
      }
      protectedSelection = true;
      return EditorSelection.cursor(direction === -1 || range.to === view.state.doc.length ? previous : range.to);
    }
    return selection;
  });
  if (!protectedSelection) return false;
  view.dispatch({ selection: EditorSelection.create(selections,view.state.selection.mainIndex), effects: EditorView.announce.of(translate('已跳过隐藏内容；切换到对应视图或展开条目后可编辑。')), annotations: Transaction.addToHistory.of(false), scrollIntoView: true });
  return true;
}
export function visibleSelection(state: EditorState): EditorSelection | null {
  const hidden = hiddenContentRanges(state);
  if (!hidden.length) return null;
  const endpoint = (position: number, direction: -1 | 1): number => {
    const range = hidden[nearbyRange(hidden,position)];
    if (range && state.facet(modeFacet) === 'source') {
      if (range.from === 0 && range.to === state.doc.length) return state.facet(sourceViewFacet) === 'todo' ? 0 : state.doc.length;
      if (range.from === 0 && position < range.to) return range.to;
      if (range.to === state.doc.length && position > range.from) return visibleBoundary(state, range, -1);
    }
    if (range && state.facet(modeFacet) !== 'source' && range.kind !== 'fold'
      && (position === range.from || (position === range.to && range.to === state.doc.length))) {
      return visibleBoundary(state, range, -1);
    }
    return range && position > range.from && position < range.to ? visibleBoundary(state,range,direction) : position;
  };
  const selection = EditorSelection.create(state.selection.ranges.map(range => {
    if (range.empty) {
      const hiddenRange = hidden[nearbyRange(hidden,range.head)];
      const direction = hiddenRange && range.head - hiddenRange.from < hiddenRange.to - range.head ? -1 : 1;
      return EditorSelection.cursor(endpoint(range.head,direction));
    }
    return EditorSelection.range(endpoint(range.anchor,range.anchor < range.head ? -1 : 1),endpoint(range.head,range.anchor < range.head ? 1 : -1));
  }),state.selection.mainIndex);
  return selection.eq(state.selection) ? null : selection;
}
export const contentVisibility: Extension = [
  fencedBlockEditing,
  EditorView.atomicRanges.of(view=>hiddenContentAtoms(view.state)),
  Prec.highest(keymap.of([
    { key: 'Backspace', run: view => protectHiddenDelete(view, -1, true), shift: view=>protectHiddenDelete(view,-1) },
    { key: 'Delete', run: view=>protectHiddenDelete(view,1) },
    { key: 'Mod-Backspace', run: view=>protectHiddenDelete(view,-1) },
    { key: 'Mod-Delete', run: view=>protectHiddenDelete(view,1) },
    { key: 'Ctrl-h', run: view=>protectHiddenDelete(view,-1) },
  ])),
  EditorState.transactionFilter.of(transaction => {
    const selection = visibleSelection(transaction.state);
    return selection ? [transaction,{ selection, sequential: true }] : transaction;
  }),
];
