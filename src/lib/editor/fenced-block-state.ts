import { MapMode, StateEffect, StateField, type ChangeDesc, type EditorState, type Extension } from '@codemirror/state';
import { invertedEffects } from '@codemirror/commands';
import type { SyntaxNode } from '@lezer/common';
import { documentField, modeFacet } from './state';

function mapDrafts(positions: readonly number[], changes: ChangeDesc): readonly number[] {
  const removed: { from: number; to: number }[] = [];
  changes.iterChangedRanges((from, to) => { if (from < to) removed.push({ from, to }); }, true);
  return positions.flatMap(position => {
    if (removed.some(range => position >= range.from && position < range.to)) return [];
    const mapped = changes.mapPos(position, 1, MapMode.TrackDel);
    return mapped === null ? [] : [mapped];
  });
}

function blockNode(state: EditorState, position: number, exact: boolean): SyntaxNode | null {
  if (position < 0 || position > state.doc.length) return null;
  let node: SyntaxNode | null = state.field(documentField).tree.resolveInner(position, exact ? 1 : -1);
  while (node && node.name !== 'FencedCode' && node.name !== 'MathBlock') node = node.parent;
  return node && (!exact || node.from === position) ? node : null;
}

export const confirmFencedBlock = StateEffect.define<number>({ map: (position, changes) => mapDrafts([position], changes)[0] });
const restoreDrafts = StateEffect.define<readonly number[]>({ map: mapDrafts });

export const draftFencedBlocksField = StateField.define<readonly number[]>({
  create: () => [],
  update(value, transaction) {
    if (!transaction.docChanged && !transaction.effects.some(effect => effect.is(confirmFencedBlock) || effect.is(restoreDrafts))) return value;
    let next = transaction.docChanged ? mapDrafts(value, transaction.changes) : value;
    const state = transaction.state;
    if (transaction.docChanged && state.facet(modeFacet) === 'todo' && transaction.isUserEvent('input.type')) {
      const additions: number[] = [];
      for (const selection of transaction.newSelection.ranges) {
        if (!selection.empty) continue;
        const node = blockNode(state, selection.head, false);
        if (!node || state.doc.lineAt(node.from).number !== state.doc.lineAt(selection.head).number) continue;
        const oldPosition = transaction.changes.invertedDesc.mapPos(node.from, -1, MapMode.TrackDel);
        const oldNode = oldPosition === null ? null : blockNode(transaction.startState, oldPosition, true);
        if (!oldNode || oldNode.name !== node.name || mapDrafts([oldNode.from], transaction.changes)[0] !== node.from) additions.push(node.from);
      }
      next = [...next, ...additions];
    }
    for (const effect of transaction.effects) {
      if (effect.is(confirmFencedBlock)) next = next.filter(position => position !== effect.value);
      if (effect.is(restoreDrafts)) next = effect.value;
    }
    const valid = [...new Set(next.filter(position => blockNode(state, position, true) !== null))].sort((a, b) => a - b);
    return valid.length === value.length && valid.every((position, index) => position === value[index]) ? value : valid;
  },
});

export const draftFencedBlockHistory: Extension = invertedEffects.of(transaction => transaction.docChanged
  || transaction.effects.some(effect => effect.is(confirmFencedBlock) || effect.is(restoreDrafts))
  ? [restoreDrafts.of(transaction.startState.field(draftFencedBlocksField))] : []);
