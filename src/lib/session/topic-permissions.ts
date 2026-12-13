import { Compartment, EditorState, Prec, StateEffect, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

const permission = new Compartment();
const readOnly = Prec.highest([
  EditorState.readOnly.of(true),
  EditorView.editable.of(false),
  EditorState.transactionFilter.of(transaction =>
    transaction.docChanged && !transaction.annotation(Transaction.remote) ? [] : transaction),
]);

/** 角色限制与正文、归档、源码的模式配置互相独立。 */
export function setTopicWritable(view: EditorView, writable: boolean): void {
  const previous = permission.get(view.state);
  if (writable && !previous || !writable && previous === readOnly) return;
  const extension = writable ? [] : readOnly;
  view.dispatch({
    effects: previous ? permission.reconfigure(extension) : StateEffect.appendConfig.of(permission.of(extension)),
    annotations: Transaction.addToHistory.of(false),
  });
}
