import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { invertedEffects } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import type { SourceReturn } from '../contracts';
import { modeFacet } from './state';

export const setSourceReturn = StateEffect.define<SourceReturn | null>();
const restoreSourceHistory = StateEffect.define<{ position: SourceReturn | null; session: symbol }>();
const sourcePositionSession = StateField.define<symbol>({
  create: () => Symbol('source-position'),
  update: (value, transaction) => transaction.startState.facet(modeFacet) !== 'source' && transaction.state.facet(modeFacet) === 'source' ? Symbol('source-position') : value,
});
export const sourceReturnField = StateField.define<SourceReturn | null>({
  create: () => null,
  update(value, transaction) {
    let next = value && transaction.docChanged ? { ...value, cursor: transaction.changes.mapPos(value.cursor, 1), anchor: transaction.changes.mapPos(value.anchor, 1) } : value;
    for (const effect of transaction.effects) {
      if (effect.is(setSourceReturn)) next = effect.value;
      if (effect.is(restoreSourceHistory) && transaction.state.facet(modeFacet) === 'source' && effect.value.session === transaction.state.field(sourcePositionSession)) next = effect.value.position;
    }
    return next;
  },
});
export const sourcePositionHistory: Extension = [sourcePositionSession, invertedEffects.of(transaction => transaction.docChanged && transaction.startState.facet(modeFacet) === 'source'
  ? [restoreSourceHistory.of({ position: transaction.startState.field(sourceReturnField), session: transaction.startState.field(sourcePositionSession) })] : [])];

export function captureSourcePosition(view: EditorView): SourceReturn {
  const { scrollTop, clientHeight } = view.scrollDOM;
  const cursor = view.state.selection.main.head;
  if (!clientHeight) return { cursor, scrollTop, anchor: cursor, offset: 0 };
  const top = view.scrollDOM.getBoundingClientRect().top + view.scrollDOM.clientTop;
  const block = view.lineBlockAtHeight(Math.max(0, top - view.documentTop));
  return { cursor, scrollTop, anchor: block.from, offset: view.documentTop + block.top - top };
}

export function restoreSourcePosition(view: EditorView, position: SourceReturn, isCurrent: () => boolean): void {
  let attempts = 0;
  let stable = 0;
  const measure = (): void => view.requestMeasure({
    key: restoreSourcePosition,
    read: () => {
      if (!isCurrent()) return null;
      if (!view.scrollDOM.clientHeight) return position.scrollTop;
      const block = view.lineBlockAt(Math.min(position.anchor, view.state.doc.length));
      const top = view.scrollDOM.getBoundingClientRect().top + view.scrollDOM.clientTop;
      return Math.max(0, view.scrollDOM.scrollTop + view.documentTop + block.top - top - position.offset);
    },
    write: scrollTop => {
      if (scrollTop === null || !isCurrent()) return;
      // CodeMirror 在测量写阶段之后还会补偿行高变化；必须等它结束，避免两次叠加同一滚动差。
      view.dom.ownerDocument.defaultView!.requestAnimationFrame(() => {
        if (!isCurrent()) return;
        const settled = Math.abs(view.scrollDOM.scrollTop - scrollTop) <= 0.5;
        view.scrollDOM.scrollTop = scrollTop;
        // 远处行块首次可能使用估计高度，滚动后 CodeMirror 仍会校正排版并回写滚动位置。
        // 连续两帧无需修正才算布局稳定；在它最后一次补偿前停下会留下整屏偏移。
        stable = settled ? stable + 1 : 0;
        if (stable < 2 && ++attempts < 30) measure();
      });
    },
  });
  measure();
}
