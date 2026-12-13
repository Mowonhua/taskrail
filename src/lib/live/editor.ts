import { EditorState, StateEffect, StateField, Transaction, type Range, type Text } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import { refreshSourceScope } from '../editor/source-scope';
import { diffEdits, syncStreamTransaction } from '../editor/sync-stream';
import { mapTaskAnchors, mapTaskMarker, setTaskAnchors, taskAnchorsField, type TaskAnchor } from '../editor/task-anchors';
import type { LiveCursor } from './subscription';

// 历史里的 setTaskAnchors 含整份旧身份表。撤销本人输入时，已被协作者换位的待办仍按当前左括号映射。
const remoteIdentities = StateField.define<ReadonlySet<string>>({
  create: () => new Set(),
  update(ids, tr) {
    const explicit = tr.effects.find(effect => effect.is(setTaskAnchors));
    if (!explicit || tr.isUserEvent('undo') || tr.isUserEvent('redo')) return ids;
    const current = tr.startState.field(taskAnchorsField, false) ?? [];
    const mapped = mapTaskAnchors(current, pos => mapTaskMarker(tr.changes, pos));
    const byMarker = new Map(mapped.map(a => [a.marker, a.id]));
    const next = new Set<string>();
    for (const anchor of explicit.value) {
      const changed = byMarker.get(anchor.marker) !== anchor.id;
      if (changed ? tr.annotation(Transaction.remote) : ids.has(anchor.id)) next.add(anchor.id);
    }
    return next;
  },
  provide: field => EditorState.transactionExtender.of(tr => {
    if (!tr.isUserEvent('undo') && !tr.isUserEvent('redo')) return null;
    const ids = tr.startState.field(field);
    const explicit = tr.effects.find(effect => effect.is(setTaskAnchors));
    if (!ids.size || !explicit) return null;
    const current = tr.startState.field(taskAnchorsField, false) ?? [];
    const retained = mapTaskAnchors(current.filter(a => ids.has(a.id)), pos => mapTaskMarker(tr.changes, pos));
    return { effects: setTaskAnchors.of([...retained, ...explicit.value]) };
  }),
});

export function applyRemoteDocument(
  view: EditorView,
  doc: { text: string; anchors: readonly TaskAnchor[] },
  canReload: () => boolean = () => true,
): boolean {
  if (view.composing || !canReload()) return false;
  if (doc.anchors.length && !view.state.field(remoteIdentities, false)) {
    view.dispatch({ effects: StateEffect.appendConfig.of(remoteIdentities) });
  }
  const changes = diffEdits(view.state.doc.toString(), doc.text);
  const effects: StateEffect<unknown>[] = [setTaskAnchors.of(doc.anchors)];
  if (changes.length) effects.push(refreshSourceScope.of(null));
  view.dispatch({
    changes,
    effects,
    annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false), syncStreamTransaction.of(true)],
  });
  const applied = view.state.field(taskAnchorsField, false) ?? [];
  return view.state.doc.toString() === doc.text && applied.length === doc.anchors.length
    && applied.every((anchor, index) => anchor.id === doc.anchors[index].id && anchor.marker === doc.anchors[index].marker);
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
