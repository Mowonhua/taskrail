import { StateEffect, StateField, Transaction, type EditorState } from '@codemirror/state';
import { getTaskAnchors, setTaskAnchors, type TaskAnchor } from './task-anchors';
import { documentField } from './state';
import { taskIsComplete } from '../markdown';
import type { EditorView } from '@codemirror/view';

export interface TaskRowAgent {
  id: string;
  name: string;
  avatar?: string | null;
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
  shortcut?: string;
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
  const after = transaction.state;
  const previous = getTaskAnchors(before);
  const current = getTaskAnchors(after);
  const nextById = new Map(current.map((anchor, index) => [anchor.id, { anchor, index }]));
  const oldById = new Map(previous.map((anchor, index) => [anchor.id, { anchor, index }]));
  const oldModel = before.field(documentField);
  const newModel = after.field(documentField);
  // 只比较跨锁重排，允许兄弟任务因完成、归档或恢复而自动换位。
  const lockedIds = new Set(groups.map(group => group.id));
  let section = 0;
  const sections = current.map(item => {
    if (lockedIds.has(item.id)) section++;
    return section;
  });
  section = 0;
  for (const [index, item] of previous.entries()) {
    if (lockedIds.has(item.id)) section++;
    const mapped = nextById.get(item.id)?.index;
    if (mapped === undefined || sections[mapped] === section) continue;
    if (taskIsComplete(oldModel, oldModel.tasks[index]) === taskIsComplete(newModel, newModel.tasks[mapped])) return true;
  }
  for (const root of groups) {
    const target = nextById.get(root.id);
    if (!target) return true;
    const next = target.anchor;
    const start = before.doc.lineAt(root.from).from;
    const nextStart = after.doc.lineAt(next.from).from;
    if (before.sliceDoc(start, root.to) !== after.sliceDoc(nextStart, next.to)) return true;
    let parent: TaskAnchor | undefined = root;
    while (parent) {
      if (nextById.get(parent.id)?.anchor.parentId !== parent.parentId) return true;
      parent = parent.parentId ? oldById.get(parent.parentId)?.anchor : undefined;
    }
    let mapped = target.index + 1;
    for (let index = oldById.get(root.id)!.index + 1; index < previous.length && previous[index].from < root.to; index++, mapped++) {
      const item = previous[index];
      if (item.id !== current[mapped]?.id || item.from - root.from !== current[mapped].from - next.from) return true;
    }
    if (current[mapped]?.from < next.to) return true;
    if (transaction.isUserEvent('move') && transaction.changes.mapPos(root.marker, 1) !== next.marker) return true;
  }
  return false;
}
