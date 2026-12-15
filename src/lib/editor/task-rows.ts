import { StateEffect, StateField, Transaction, type EditorState } from '@codemirror/state';
import { invertedEffects } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { documentField } from './state';
import { getTaskAnchors, setTaskAnchors, type TaskAnchor } from './task-anchors';

export interface TaskRowAgent {
  id: string;
  name: string;
  avatar?: string | null;
  mountAvatar?: (target: HTMLElement) => () => void;
}

export interface TaskRowMeta {
  commentCount?: number;
  agent?: TaskRowAgent;
  state?: 'pending' | 'running' | 'delivered' | 'cancelling';
  locked?: boolean;
  canAccept?: boolean;
  canCancel?: boolean;
  canRestore?: boolean;
  canForceEnd?: boolean;
  canDelegate?: boolean;
}

export interface TaskDelegation {
  taskId: string;
  agentId: string;
  includeHistory: boolean;
  context: { from: number; to: number }[];
}

export interface TaskRowOptions {
  topicId: string;
  rows: ReadonlyMap<string, TaskRowMeta>;
  agents?: readonly TaskRowAgent[];
  defaultAgentId?: string;
  mountComments?: (host: HTMLElement, taskId: string, close: () => void) => () => void;
  onCommentsChange?: (taskId: string, open: boolean) => void;
  onDelegate?: (request: TaskDelegation) => void;
  onAccept?: (taskId: string) => void;
  onCancel?: (taskId: string) => void;
  onRestore?: (taskId: string) => void;
  onForceEnd?: (taskId: string) => void;
}

export const setTaskRows = StateEffect.define<TaskRowOptions | null>();
export const taskRowsField = StateField.define<TaskRowOptions | null>({
  create: () => null,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setTaskRows)) value = effect.value;
    return value;
  },
});

const changeComments = StateEffect.define<{ taskId: string; open: boolean }>();
export const openCommentsField = StateField.define<ReadonlySet<string>>({
  create: () => new Set(),
  update(value, transaction) {
    const options = transaction.state.field(taskRowsField);
    if (!options?.mountComments || options.topicId !== transaction.startState.field(taskRowsField)?.topicId)
      return value.size ? new Set() : value;
    for (const effect of transaction.effects) {
      if (!effect.is(changeComments)) continue;
      const next = new Set(value);
      if (effect.value.open) next.add(effect.value.taskId);
      else next.delete(effect.value.taskId);
      value = next;
    }
    if (value.size && getTaskAnchors(transaction.state) !== getTaskAnchors(transaction.startState)) {
      const remaining = new Set(getTaskAnchors(transaction.state).map(anchor => anchor.id));
      return new Set([...value].filter(id => remaining.has(id)));
    }
    return value;
  },
});

export function setTaskComments(view: EditorView, taskId: string, open = !view.state.field(openCommentsField).has(taskId)): void {
  const options = view.state.field(taskRowsField);
  if (!options?.mountComments || view.state.field(openCommentsField).has(taskId) === open ||
      !getTaskAnchors(view.state).some(anchor => anchor.id === taskId)) return;
  view.dispatch({ effects: changeComments.of({ taskId, open }), annotations: Transaction.addToHistory.of(false) });
  options.onCommentsChange?.(taskId, open);
}

export function lockedTask(meta?: TaskRowMeta): boolean {
  return !!meta?.locked || meta?.state === 'running' || meta?.state === 'delivered' || meta?.state === 'cancelling';
}

export function lockedGroups(state: EditorState): readonly TaskAnchor[] {
  const options = state.field(taskRowsField);
  if (!options?.rows.size) return [];
  return getTaskAnchors(state).filter(anchor => lockedTask(options.rows.get(anchor.id)));
}

// 撤销和重做只保留自己的 userEvent，需额外保留手动移动语义，区别于归档整理。
const manualMove = StateEffect.define<null>();
function isManualMove(transaction: Transaction): boolean {
  return transaction.isUserEvent('move') || transaction.effects.some(effect => effect.is(manualMove));
}
export const taskMoveHistory = invertedEffects.of(transaction => isManualMove(transaction) ? [manualMove.of(null)] : []);

// 只允许完整的同级待办互换。普通列表项、标题和段落都会截断可排序范围。
export function allowsTaskMove(state: EditorState, start: number, end: number, groups = lockedGroups(state)): boolean {
  const model = state.field(documentField);
  for (const group of groups) {
    if (start >= group.to || end <= group.from) continue;
    const root = model.tasks.find(item => item.from === group.from);
    if (!root || start > root.moveFrom || end < root.to) return false;
    const siblings = model.items.filter(item => item.parentFrom === root.parentFrom);
    let cursor = start;
    for (const item of siblings) {
      if (item.to <= start || item.moveFrom >= end) continue;
      if (!item.task || item.moveFrom < start || item.to > end ||
          model.text.slice(cursor, item.moveFrom).trim()) return false;
      cursor = item.to;
    }
    if (model.text.slice(cursor, end).trim()) return false;
  }
  return true;
}

export function interceptTaskToggle(state: EditorState, from: number): boolean {
  const options = state.field(taskRowsField);
  if (!options?.rows.size) return false;
  const task = getTaskAnchors(state).find(anchor => anchor.from === from);
  if (!task) return false;
  const meta = options.rows.get(task.id);
  if (meta?.state === 'delivered' && meta.canAccept) options.onAccept?.(task.id);
  return lockedGroups(state).some(group => task.from < group.to && task.to > group.from);
}

// 归档整理可能整片替换相邻任务，按最终身份、缩进和组内原文校验，不能只比较事务触及的区间。
export function changesLockedTasks(transaction: Transaction): boolean {
  if (transaction.annotation(Transaction.remote) ||
      !transaction.docChanged && !transaction.effects.some(effect => effect.is(setTaskAnchors))) return false;
  const before = transaction.startState;
  const groups = lockedGroups(before);
  if (!groups.length) return false;
  if (isManualMove(transaction) || transaction.isUserEvent('input.drop')) {
    let start = before.doc.length;
    let end = 0;
    transaction.changes.iterChangedRanges((from, to) => {
      start = Math.min(start, from);
      end = Math.max(end, to);
    });
    if (transaction.isUserEvent('input.drop')) {
      if (groups.some(group => start < group.to && end > group.from)) return true;
    } else if (!allowsTaskMove(before, start, end, groups)) return true;
  }
  const after = transaction.state;
  const previous = getTaskAnchors(before);
  const current = getTaskAnchors(after);
  const nextById = new Map(current.map((anchor, index) => [anchor.id, { anchor, index }]));
  const oldById = new Map(previous.map((anchor, index) => [anchor.id, { anchor, index }]));
  for (const root of groups) {
    const target = nextById.get(root.id);
    if (!target || !transaction.docChanged && root.marker !== target.anchor.marker) return true;
    const next = target.anchor;
    const start = before.doc.lineAt(root.from).from;
    const nextStart = after.doc.lineAt(next.from).from;
    if (before.sliceDoc(start, root.to) !== after.sliceDoc(nextStart, next.to)) return true;
    let parent: TaskAnchor | undefined = root;
    while (parent) {
      if (nextById.get(parent.id)?.anchor.parentId !== parent.parentId) return true;
      parent = parent.parentId ? oldById.get(parent.parentId)?.anchor : undefined;
    }
    let index = oldById.get(root.id)!.index + 1;
    let mapped = target.index + 1;
    while (index < previous.length && previous[index].from < root.to) {
      const item = previous[index++];
      if (item.id !== current[mapped]?.id || item.from - root.from !== current[mapped].from - next.from) return true;
      mapped++;
    }
    if (current[mapped]?.from < next.to) return true;
  }
  return false;
}
