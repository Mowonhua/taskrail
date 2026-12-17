import type { EditorView, KeyBinding } from '@codemirror/view';
import { indentItemChanges } from '../markdown';
import { documentField, modeFacet } from './state';
import { editParagraph } from './paragraph-editing';
import { completeFencedBlock, fencedBlockEnter } from './fenced-block-editing';

export function paragraphEnter(view: EditorView, soft = false): boolean {
  return editParagraph(view, soft ? 'soft-enter' : 'enter');
}

export function codeFenceEnter(view: EditorView): boolean { return completeFencedBlock(view); }

export function taskEnter(view: EditorView, continuation = false): boolean {
  if (view.composing) return false;
  const mode = view.state.facet(modeFacet);
  if (view.state.readOnly || mode === 'archive' || !view.state.selection.main.empty || view.state.selection.ranges.length !== 1) return false;
  const pos = view.state.selection.main.head;
  const model = view.state.field(documentField);
  // 空任务的可编辑位置从闭括号后开始，不能用跳过尾随空白的 contentFrom 限制。
  // GFM 不把缺少尾随空格的 [ ] 解析成 Task；只在语法树确认的列表首行补认空标记，避免误删代码或正文。
  const emptyItem = continuation ? undefined : model.items.find(candidate => {
    if (pos < candidate.markerTo || pos > candidate.firstLineTo) return false;
    const marker = /^[ \t]+\[ \]([ \t]*)$/.exec(model.text.slice(candidate.markerTo, candidate.firstLineTo));
    return marker !== null && pos >= candidate.firstLineTo - marker[1].length;
  });
  if (mode === 'source' && !emptyItem) return false;
  const item = emptyItem ?? model.tasks.find(candidate => pos >= candidate.contentFrom && pos <= candidate.firstLineTo);
  if (!item) return false;
  if (mode === 'todo') return editParagraph(view, continuation ? 'soft-enter' : 'enter');
  const line = view.state.doc.lineAt(item.from);
  const indent = line.text.slice(0, item.from - line.from);
  view.dispatch({ changes: { from: line.from, to: item.firstLineTo, insert: indent }, selection: { anchor: line.from + indent.length }, userEvent: 'input' });
  return true;
}

export function indentTask(view: EditorView, direction: 1 | -1): boolean {
  if (view.composing || view.state.facet(modeFacet) !== 'todo') return false;
  const pos = view.state.selection.main.head;
  const model = view.state.field(documentField);
  const item = model.items.find(candidate => pos >= candidate.from && pos <= candidate.firstLineTo);
  if (!item) return false;
  const changes = indentItemChanges(model, item.from, direction);
  if (changes.length) view.dispatch({ changes, userEvent: 'input.indent' });
  return true;
}

export const taskKeymap: KeyBinding[] = [
  { key: 'Backspace', run: view => editParagraph(view, 'backspace') },
  { key: 'Delete', run: view => editParagraph(view, 'delete') },
  { key: 'Enter', run: view => fencedBlockEnter(view) || taskEnter(view) || paragraphEnter(view) },
  { key: 'Mod-Enter', run: view => view.state.facet(modeFacet) === 'todo' && (fencedBlockEnter(view) || taskEnter(view) || paragraphEnter(view)) },
  { key: 'Shift-Enter', run: view => view.state.facet(modeFacet) === 'todo' && fencedBlockEnter(view) || taskEnter(view, true) || paragraphEnter(view, true) },
  { key: 'Tab', run: view => indentTask(view, 1) },
  { key: 'Shift-Tab', run: view => indentTask(view, -1) },
];
