import { Facet, MapMode, StateEffect, StateField, type ChangeDesc, type ChangeSet, type ChangeSpec, type EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { invertedEffects } from '@codemirror/commands';
import { Tree, type SyntaxNode } from '@lezer/common';
import { archiveSections, parseDocument, type DocumentModel } from '../markdown';
import type { EditorActions, EditorOptions, ViewMode } from './types';
import { tryMapTaskCheck, tryMapTaskTextEdit } from './incremental-model';

export const modeFacet = Facet.define<ViewMode, ViewMode>({ combine: values => values[0] ?? 'todo' });
export const sourceViewFacet = Facet.define<'todo' | 'archive', 'todo' | 'archive'>({ combine: values => values[0] ?? 'todo' });
export const actionsFacet = Facet.define<EditorActions, EditorActions>({ combine: values => values[0] });
export const resourcesFacet = Facet.define<Pick<EditorOptions, 'resolveResource' | 'openLink' | 'nativeSelection' | 'resolveCanvasImage'>, Pick<EditorOptions, 'resolveResource' | 'openLink' | 'nativeSelection' | 'resolveCanvasImage'>>({ combine: values => values[0] ?? {} });
export const headingAddFacet = Facet.define<boolean, boolean>({ combine: values => values[0] ?? false });
export const setFolds = StateEffect.define<readonly number[]>();
export const setExpandedCompletedGroups = StateEffect.define<readonly number[]>();
export const expandedCompletedGroupsField = StateField.define<ReadonlySet<number>>({
  create: () => new Set(),
  update(value, transaction) {
    let next = transaction.docChanged ? new Set([...value].flatMap(from => {
      const mapped = transaction.changes.mapPos(from, 1, MapMode.TrackAfter);
      return mapped === null ? [] : [mapped];
    })) : value;
    for (const effect of transaction.effects) if (effect.is(setExpandedCompletedGroups)) next = new Set(effect.value);
    return next;
  },
});

export function mapSoftBreaks(positions: readonly number[], changes: ChangeDesc): readonly number[] {
  const mapped: number[] = [];
  const removed: { from: number; to: number }[] = [];
  changes.iterChangedRanges((from, to) => { if (from < to) removed.push({ from, to }); }, true);
  for (const position of positions) {
    let low = 0; let high = removed.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (removed[middle].to <= position) low = middle + 1;
      else high = middle;
    }
    if (removed[low] && removed[low].from <= position) continue;
    const from = changes.mapPos(position, 1, MapMode.TrackDel);
    const to = changes.mapPos(position + 1, -1, MapMode.TrackDel);
    if (from !== null && to !== null && to === from + 1) mapped.push(from);
  }
  return mapped;
}

export const setSoftBreaks = StateEffect.define<readonly number[]>({ map: mapSoftBreaks });

export const softBreaksField = StateField.define<readonly number[]>({
  create: () => [],
  update(value, transaction) {
    let next = value;
    if (transaction.docChanged) {
      let wholeDocument = false;
      transaction.changes.iterChangedRanges((from, to) => {
        if (from === 0 && to === transaction.startState.doc.length) wholeDocument = true;
      });
      next = wholeDocument ? [] : mapSoftBreaks(value, transaction.changes);
    }
    for (const effect of transaction.effects) if (effect.is(setSoftBreaks)) next = effect.value;
    if (next === value) return value;
    const valid = [...new Set(next.filter(position => Number.isInteger(position) && position >= 0
      && position < transaction.newDoc.length && transaction.newDoc.sliceString(position, position + 1) === '\n'))].sort((a, b) => a - b);
    return valid.length === value.length && valid.every((position, index) => position === value[index]) ? value : valid;
  },
});

export function revalidateSoftBreaks(state: EditorState, changes: ChangeSpec, stale: (position: number) => boolean): StateEffect<readonly number[]> | null {
  const breaks = state.field(softBreaksField, false);
  if (!breaks?.length || !breaks.some(stale)) return null;
  return setSoftBreaks.of(mapSoftBreaks(breaks.filter(position => !stale(position)), state.changes(changes)));
}

export const softBreakHistory = invertedEffects.of(transaction => transaction.docChanged || transaction.effects.some(effect => effect.is(setSoftBreaks))
  ? [setSoftBreaks.of(transaction.startState.field(softBreaksField))] : []);
function modelFor(state: EditorState, previous?: DocumentModel, changes?: ChangeSet): DocumentModel {
  const text = state.doc.toString();
  const tree = ensureSyntaxTree(state, state.doc.length, 40);
  if (previous && changes) {
    const boundaries = archiveSections(previous).flatMap(section => {
      const from = changes.mapPos(section.from, 1, MapMode.TrackAfter);
      const to = changes.mapPos(section.headingTo, -1);
      return from !== null && (from === 0 || text[from - 1] === '\n')
        && text.slice(from, to) === previous.text.slice(section.from, section.headingTo) ? [from] : [];
    });
    if (boundaries.length) {
      const fallback = tree ? null : parseDocument(text);
      const parsed = tree ?? fallback!.tree;
      const swallowed = boundaries.some(from => {
        for (let node: SyntaxNode | null = parsed.resolveInner(from, 1); node; node = node.parent) {
          if (node.from < from && (node.name === 'FencedCode' || node.name === 'MathBlock')) return true;
        }
        return false;
      });
      if (swallowed) {
        const children: Tree[] = [], positions: number[] = [];
        const offsets = [0, ...boundaries.filter(from => from > 0), text.length];
        for (let index = 0; index < offsets.length - 1; index++) {
          const start = offsets[index];
          const part = parseDocument(text.slice(start, offsets[index + 1])).tree;
          for (let node = part.topNode.firstChild; node; node = node.nextSibling) {
            children.push(node.toTree()); positions.push(start + node.from);
          }
        }
        return parseDocument(text, new Tree(parsed.type, children, positions, text.length));
      }
      if (fallback) return fallback;
    }
  }
  if (tree && previous && changes) {
    const mapped = tryMapTaskTextEdit(previous, changes, text, tree) ?? tryMapTaskCheck(previous, changes, text, tree);
    if (mapped) return mapped;
  }
  return parseDocument(text, tree ?? undefined);
}

export const documentField = StateField.define<DocumentModel>({
  create: modelFor,
  update: (value, transaction) => transaction.docChanged ? modelFor(transaction.state,value,transaction.changes) : value,
});

export const foldsField = StateField.define<ReadonlySet<number>>({
  create: () => new Set(),
  update(value, transaction) {
    let mapped = transaction.docChanged ? new Set([...value].map(pos => transaction.changes.mapPos(pos, 1))) : value;
    for (const effect of transaction.effects) if (effect.is(setFolds)) mapped = new Set(effect.value);
    return mapped;
  },
});

export const foldHistory = invertedEffects.of(transaction => transaction.docChanged
  ? [setFolds.of([...transaction.startState.field(foldsField)]), setExpandedCompletedGroups.of([...transaction.startState.field(expandedCompletedGroupsField)])] : []);
