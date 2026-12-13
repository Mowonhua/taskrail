import { StateEffect, StateField, Transaction, type Range, type Text } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import { diffEdits, syncStreamTransaction } from '../editor/sync-stream';
import { setTaskAnchors, type TaskAnchor } from '../editor/task-anchors';
import type { LiveCursor } from './subscription';

export function applyRemoteDocument(
  view: EditorView,
  doc: { text: string; anchors: readonly TaskAnchor[] },
  canReload: () => boolean = () => true,
): boolean {
  if (view.composing || !canReload()) return false;
  view.dispatch({
    changes: diffEdits(view.state.doc.toString(), doc.text),
    effects: setTaskAnchors.of(doc.anchors),
    annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false), syncStreamTransaction.of(true)],
  });
  return true;
}

class Caret extends WidgetType {
  constructor(readonly cursor: LiveCursor) { super(); }

  eq(other: Caret) {
    return other.cursor.instanceId === this.cursor.instanceId && other.cursor.profile.name === this.cursor.profile.name;
  }

  toDOM(view: EditorView) {
    const span = view.dom.ownerDocument.createElement('span');
    span.title = this.cursor.profile.name;
    span.className = 'cm-live-caret';
    span.style.cssText = 'border-inline-start:2px solid var(--accent);margin-inline-end:-2px';
    return span;
  }
}

const cursors = StateEffect.define<readonly Range<Decoration>[]>();
export const presenceExtension = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    if (tr.docChanged || tr.effects.some(effect => effect.is(setTaskAnchors))) return Decoration.none;
    for (const effect of tr.effects) {
      if (effect.is(cursors)) return Decoration.set(effect.value, true);
    }
    return value;
  },
  provide: field => EditorView.decorations.from(field),
});

function validPosition(doc: Text, pos: number) {
  if (!Number.isInteger(pos) || pos < 0 || pos > doc.length) return false;
  return !pos || pos === doc.length || !/[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(doc.sliceString(pos - 1, pos + 1));
}

export function showPresence(view: EditorView, presence: readonly LiveCursor[], revision: number) {
  const { doc } = view.state;
  const ranges: Range<Decoration>[] = [];
  for (const cursor of presence) {
    const { anchor, head } = cursor;
    if (revision <= 0 || cursor.revision !== revision || !validPosition(doc, anchor) || !validPosition(doc, head)) continue;
    if (anchor !== head) {
      const mark = Decoration.mark({ attributes: { style: 'background-color:var(--selection)', title: cursor.profile.name } });
      ranges.push(mark.range(Math.min(anchor, head), Math.max(anchor, head)));
    }
    ranges.push(Decoration.widget({ widget: new Caret(cursor), side: 1 }).range(head));
  }
  const current = view.state.field(presenceExtension, false);
  if (!ranges.length && !current?.size) return;
  if (!current) view.dispatch({ effects: StateEffect.appendConfig.of(presenceExtension) });
  view.dispatch({ effects: cursors.of(ranges), annotations: Transaction.addToHistory.of(false) });
}
