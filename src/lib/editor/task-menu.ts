import { keymap, type EditorView } from '@codemirror/view';
import type { EditorState } from '@codemirror/state';
import { translate } from '../i18n';
import { taskIsComplete } from '../markdown';
import { paragraphAt, paragraphLayout } from './paragraphs';
import { actionsFacet, documentField, foldsField, modeFacet } from './state';
import { getTaskAnchors, type TaskAnchor } from './task-anchors';
import { lockedGroups, openCommentsField, setTaskComments, taskRowsField, type TaskRowOptions } from './task-rows';

export type ItemMenuEntry = [label: string, run: () => void];

export function itemMenuEntries(state: EditorState, from: number): ItemMenuEntry[] {
  const actions = state.facet(actionsFacet);
  const entries: ItemMenuEntry[] = [];
  const model = state.field(documentField);
  const item = model.items.find(item => item.from === from);
  if (!item) return entries;
  if (!state.field(taskRowsField) || !item.task) entries.push(['折叠 / 展开', () => actions.toggleFold(from)]);
  else if (item.to > item.firstLineTo) entries.push([state.field(foldsField).has(from) ? '展开条目' : '折叠条目', () => actions.toggleFold(from)]);
  if (state.readOnly && state.facet(modeFacet) === 'todo') return entries;
  const lock = lockedGroups(state).find(group => item.from < group.to && item.to > group.from);
  if (lock && lock.from !== item.from) return entries;
  if (state.facet(modeFacet) === 'todo') entries.push(['上移', () => actions.moveItem(from, 'up')], ['下移', () => actions.moveItem(from, 'down')]);
  if (lock) return entries;
  if (item.task) entries.push([item.task.checked ? '恢复任务' : '完成整组', () => actions.toggleTask(from, !item.task?.checked)]);
  if (item.task?.checked && model.tasks.some(child => child.from > item.from && child.to <= item.to && !child.task?.checked))
    entries.push(['完成整组', () => actions.toggleTask(from, true)]);
  return entries;
}

export function taskAt(state: EditorState, position: number, taskId?: string): TaskAnchor | undefined {
  if (!state.field(taskRowsField) || state.facet(modeFacet) === 'source') return;
  const anchors = getTaskAnchors(state);
  if (taskId) return anchors.find(anchor => anchor.id === taskId);
  for (let index = anchors.length - 1; index >= 0; index--) {
    const task = anchors[index];
    if (position >= task.from && position <= task.to) return task;
  }
}

export function taskMenuEntries(view: EditorView, task: TaskAnchor): ItemMenuEntry[] {
  const options = view.state.field(taskRowsField);
  const entries: ItemMenuEntry[] = [];
  if (!options) return entries;
  const id = task.id;
  const meta = options.rows.get(id);
  if (options.mountComments) entries.push([view.state.field(openCommentsField).has(id) ? '收起评论' : '评论', () => setTaskComments(view, id)]);
  if (!meta?.state || view.state.facet(modeFacet) !== 'todo') return entries;
  if (options.onCancel && meta.canCancel && meta.state !== 'cancelling')
    entries.push([meta.state === 'pending' ? '撤回委托' : '停止执行', () => options.onCancel?.(id)]);
  if (options.onRestore && meta.canRestore) entries.push(['恢复为普通待办', () => options.onRestore?.(id)]);
  if (options.onForceEnd && meta.canForceEnd) entries.push(['强制结束', () => options.onForceEnd?.(id)]);
  return entries;
}

export function canDelegate(state: EditorState, task: TaskAnchor): boolean {
  const options = state.field(taskRowsField);
  if (!options?.onDelegate || !options.agents?.length || state.readOnly || state.facet(modeFacet) !== 'todo') return false;
  if (options.rows.get(task.id)?.canDelegate === false) return false;
  const model = state.field(documentField);
  const item = model.tasks.find(entry => entry.from === task.from);
  if (!item || taskIsComplete(model, item)) return false;
  return !getTaskAnchors(state).some(anchor => {
    if (task.from >= anchor.to || task.to <= anchor.from) return false;
    const meta = options.rows.get(anchor.id);
    return meta?.state || meta?.locked;
  });
}

export function delegationShortcutLabel() {
  return /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ ⌥ D' : 'Ctrl Alt D';
}

function defaultShortcut(options: TaskRowOptions): string | undefined {
  if (!options.onDelegate || !options.agents?.some(agent => agent.id === options.defaultAgentId)) return;
  return 'Mod-Alt-d';
}

export const taskDelegationKeymap = keymap.compute([taskRowsField], state => {
  const options = state.field(taskRowsField);
  if (!options?.defaultAgentId) return [];
  const agentId = options.defaultAgentId;
  const key = defaultShortcut(options);
  if (!key) return [];
  return [{ key, run(view) {
    const selection = view.state.selection.main;
    if (view.composing || !selection.empty) return false;
    const task = taskAt(view.state, selection.head);
    if (!task || !canDelegate(view.state, task)) return false;
    options.onDelegate?.({ taskId: task.id, agentId, includeHistory: true, context: [] });
    return true;
  } }];
});

interface ContextChoice { label: string; from: number; to: number }

function contextChoices(state: EditorState, task: TaskAnchor): ContextChoice[] {
  const choices: ContextChoice[] = [];
  const selection = state.selection.main;
  if (!selection.empty && (selection.to <= task.from || selection.from >= task.to))
    choices.push({ label: '附加所选内容', from: selection.from, to: selection.to });
  const layout = paragraphLayout(state);
  const previous = layout.paragraphs[paragraphAt(layout, task.from) - 1];
  if (previous?.kind === 'text' && previous.from < previous.to)
    choices.push({ label: '附加上一段', from: previous.from, to: previous.to });
  const { headings } = state.field(documentField);
  const heading = headings.filter(candidate => candidate.from < task.from).at(-1);
  if (heading) {
    const end = headings.find(candidate => candidate.from > task.from && candidate.level <= heading.level);
    choices.push({ label: '附加当前章节', from: heading.from, to: end?.from ?? state.doc.length });
  }
  choices.push({ label: '附加整个主题', from: 0, to: state.doc.length });
  return choices;
}

export function taskMenuButton(label: string, run: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.tabIndex = -1;
  button.setAttribute('role', 'menuitem');
  button.setAttribute('aria-disabled', 'false');
  button.textContent = label;
  button.onpointermove = () => button.focus({ preventScroll: true });
  button.onclick = run;
  return button;
}

export function fillDelegationMenu(panel: HTMLElement, view: EditorView, task: TaskAnchor, close: () => void): (() => void) | undefined {
  const options = view.state.field(taskRowsField);
  if (!options?.agents) return;
  const unmountAvatars: (() => void)[] = [];
  let selected: ContextChoice | undefined;
  let includeHistory = true;
  const shortcut = defaultShortcut(options);
  for (const agent of options.agents) {
    const button = taskMenuButton(agent.name, () => {
      if (!panel.isConnected || !canDelegate(view.state, task) || view.state.field(taskRowsField) !== options) return;
      close();
      options.onDelegate?.({ taskId: task.id, agentId: agent.id, includeHistory,
        context: selected ? [{ from: selected.from, to: selected.to }] : [] });
    });
    button.dataset.agent = agent.id;
    if (agent.mountAvatar) {
      const host = document.createElement('span');
      button.prepend(host);
      unmountAvatars.push(agent.mountAvatar(host));
    }
    if (shortcut && agent.id === options.defaultAgentId) {
      const key = document.createElement('kbd');
      key.textContent = delegationShortcutLabel();
      button.append(key);
    }
    panel.append(button);
  }
  panel.append(document.createElement('hr'));
  const history = taskMenuButton(translate('接取时附带历史评论'), () => {
    includeHistory = !includeHistory;
    history.setAttribute('aria-checked', String(includeHistory));
  });
  history.setAttribute('role', 'menuitemcheckbox');
  history.setAttribute('aria-checked', 'true');
  panel.append(history);
  for (const choice of contextChoices(view.state, task)) {
    const button = taskMenuButton(translate(choice.label), () => {
      selected = selected === choice ? undefined : choice;
      for (const sibling of panel.querySelectorAll('[data-context]')) sibling.setAttribute('aria-checked', String(sibling === button && !!selected));
    });
    button.dataset.context = choice.label;
    button.setAttribute('role', 'menuitemcheckbox');
    button.setAttribute('aria-checked', 'false');
    panel.append(button);
  }
  return () => unmountAvatars.forEach(unmount => unmount());
}
