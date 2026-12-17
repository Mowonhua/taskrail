import { EditorSelection, EditorState, Prec, StateEffect, StateField, type Extension } from '@codemirror/state';
import { invertedEffects } from '@codemirror/commands';
import { EditorView, keymap } from '@codemirror/view';
import { archiveSections, getHiddenRanges } from '../markdown';
import { documentField, modeFacet, sourceViewFacet } from './state';

export interface SourceScopeRange { from: number; to: number }
export const refreshSourceScope = StateEffect.define<null>();

function scopeFor(state: EditorState): SourceScopeRange[] {
  if (state.facet(modeFacet) !== 'source') return [];
  const model = state.field(documentField);
  const sourceView = state.facet(sourceViewFacet);
  const sections = sourceView === 'archive' ? archiveSections(model) : [];
  if (!sections.length) return getHiddenRanges(model, sourceView);
  const hidden: SourceScopeRange[] = [];
  let position = 0;
  for (const section of sections) {
    if (position < section.from) hidden.push({ from: position, to: section.from });
    position = section.to;
  }
  if (position < state.doc.length) hidden.push({ from: position, to: state.doc.length });
  return hidden;
}

export const sourceScopeField = StateField.define<readonly SourceScopeRange[]>({
  create: scopeFor,
  update(value, transaction) {
    if (transaction.state.facet(modeFacet) !== 'source') return value.length ? [] : value;
    if (transaction.effects.some(effect => effect.is(refreshSourceScope)) || transaction.startState.facet(modeFacet) !== 'source' || transaction.startState.facet(sourceViewFacet) !== transaction.state.facet(sourceViewFacet)) {
      return scopeFor(transaction.state);
    }
    return transaction.docChanged ? value.map(range => ({ from: transaction.changes.mapPos(range.from, 1), to: transaction.changes.mapPos(range.to, -1) })).filter(range => range.from < range.to) : value;
  },
});

export function sourceVisibleRanges(state: EditorState, from = 0, to = state.doc.length): SourceScopeRange[] {
  const result: SourceScopeRange[] = [];
  let position = from;
  for (const hidden of state.field(sourceScopeField)) {
    if (hidden.to <= position || hidden.from >= to) continue;
    if (hidden.from > position) result.push({ from: position, to: Math.min(hidden.from, to) });
    position = Math.max(position, hidden.to);
  }
  if (position < to) result.push({ from: position, to });
  return result;
}

function visibleClipboardText(state: EditorState): string {
  return state.selection.ranges.map(selection => {
    const line = selection.empty ? state.doc.lineAt(selection.head) : null;
    return sourceVisibleRanges(state, line?.from ?? selection.from, line?.to ?? selection.to)
      .map(range => state.doc.sliceString(range.from, range.to)).join('');
  }).join('\n');
}

export const sourceScopeExtension: Extension = [
  sourceScopeField,
  invertedEffects.of(transaction => transaction.effects.some(effect => effect.is(refreshSourceScope)) ? [refreshSourceScope.of(null)] : []),
  EditorState.allowMultipleSelections.of(true),
  EditorState.transactionFilter.of(transaction => {
    if (!transaction.docChanged || transaction.startState.facet(modeFacet) !== 'source' || transaction.isUserEvent('undo') || transaction.isUserEvent('redo') || transaction.effects.some(effect => effect.is(refreshSourceScope))) return transaction;
    const state = transaction.startState;
    const hidden = state.field(sourceScopeField);
    let forbidden = false;
    transaction.changes.iterChangedRanges((from, to) => {
      if (hidden.some(range => from < range.to && to > range.from
        || from === to && ((from > range.from && from < range.to)
          || (from === 0 && range.from === 0 && state.facet(sourceViewFacet) === 'archive')
          || (from === state.doc.length && range.to === state.doc.length && state.facet(sourceViewFacet) === 'todo')))) forbidden = true;
    });
    if (forbidden) return [];
    const next = transaction.newDoc;
    const separators: { from: number; insert: string }[] = [];
    for (const range of hidden) {
      const from = transaction.changes.mapPos(range.from, 1);
      if (from > 0 && next.sliceString(from - 1, from) !== '\n') separators.push({ from, insert: '\n' });
    }
    return separators.length ? [transaction, { changes: separators, sequential: true }] : transaction;
  }),
  Prec.highest(keymap.of([{ key: 'Mod-a', run(view) {
    if (view.state.facet(modeFacet) !== 'source') return false;
    const ranges = sourceVisibleRanges(view.state);
    if (ranges.length) view.dispatch({ selection: EditorSelection.create(ranges.map(range => EditorSelection.range(range.from, range.to))), userEvent: 'select' });
    return true;
  } }])),
  EditorView.clipboardOutputFilter.of((text, state) => state.facet(modeFacet) === 'source' ? visibleClipboardText(state) : text),
];
