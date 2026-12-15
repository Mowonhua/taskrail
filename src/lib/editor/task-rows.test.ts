import { afterEach, expect, it, vi } from 'vitest';
import { Transaction } from '@codemirror/state';
import { EditorController, type TaskRowOptions } from './index';
import { actionsFacet } from './state';
import { setTaskAnchors } from './task-anchors';

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

let editor: EditorController;
const text = '- [ ] 父项\n  - [ ] 子项\n    - [ ] 孙项\n  - [ ] 兄弟\n- [ ] 其他';

function create(source = text): EditorController {
  const parent = document.body.appendChild(document.createElement('div'));
  editor = new EditorController(parent, { text: source, mode: 'todo', onChange: vi.fn() });
  return editor;
}

function bind(options: Partial<TaskRowOptions> = {}): void {
  editor.setTaskRows({ topicId: 'a', rows: new Map(), ...options });
}

afterEach(() => {
  editor.destroy();
  document.body.replaceChildren();
});

it('接取只锁定整棵受托子树，保留草稿和历史，可信同步可更新', () => {
  const { view, taskAnchors: [parent, child, leaf, sibling] } = create();
  view.dispatch({ changes: { from: child.marker + 4, insert: '草稿' } });
  const draft = editor.text;
  bind({ rows: new Map([[child.id, { state: 'running' }]]) });
  editor.undo();
  editor.toggleTask(parent.from, true);
  editor.toggleTask(editor.taskAnchors[2].from);
  view.dispatch({ changes: { from: 0, to: leaf.to, insert: '替换' }, userEvent: 'input.paste' });
  editor.moveItem(parent.from, 'down');
  view.dispatch({ changes: { from: child.marker + 4, insert: '非法' }, filter: false });
  expect(editor.text).toBe(draft);
  editor.setMode('source');
  view.dispatch({ changes: { from: child.from - 2, to: child.from }, userEvent: 'input.indent' });
  view.dispatch({ changes: { from: child.marker + 4, insert: '非法' } });
  expect(editor.text).toBe(draft);
  view.dispatch({ changes: { from: editor.taskAnchors[3].to, insert: '可编辑' } });
  expect(editor.text).toContain('兄弟可编辑');
  expect(editor.taskAnchors[3].id).toBe(sibling.id);
  editor.undo();
  expect(editor.text).toBe(draft);
  view.dispatch({ changes: { from: child.marker + 4, insert: '远程' }, annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)] });
  expect(editor.text).toContain('远程草稿');
  bind();
  view.dispatch({ changes: { from: child.marker + 4, insert: '已解锁' } });
  expect(editor.text).toContain('已解锁远程草稿');
});

it('待接取仍可编辑，交付后仅授权勾选发出一次验收意图', () => {
  const { view, taskAnchors: [root] } = create();
  const onAccept = vi.fn();
  const checkbox = () => view.dom.querySelector<HTMLButtonElement>('.fm-task-checkbox')!;
  bind({ rows: new Map([[root.id, { state: 'pending' }]]) });
  view.dispatch({ changes: { from: root.marker + 4, insert: '新' } });
  bind({ rows: new Map([[root.id, { state: 'delivered' }]]), onAccept });
  expect(checkbox().getAttribute('aria-readonly')).toBe('true');
  editor.toggleTask(root.from);
  expect(onAccept).not.toHaveBeenCalled();
  bind({ rows: new Map([[root.id, { state: 'delivered', canAccept: true }]]), onAccept });
  expect(checkbox().title).toBe('确认完成');
  expect(checkbox().hasAttribute('aria-readonly')).toBe(false);
  checkbox().click();
  editor.toggleTask(editor.taskAnchors[1].from);
  expect(onAccept.mock.calls).toEqual([[root.id]]);
  expect(editor.text).toBe(text.replace('父项', '新父项'));
  expect(document.querySelector('.fm-group-prompt')).toBeNull();
  bind();
  expect(checkbox().title).toBe('');
  expect(checkbox().disabled).toBe(false);
});

it('锁定单行、展开父项和子项独立切换本行评论，解锁后恢复编辑', () => {
  const { view, taskAnchors: [parent, child, leaf, sibling, other] } = create();
  const onCommentsChange = vi.fn();
  const mountComments = () => () => {};
  const row = (id: string) => view.dom.querySelector<HTMLElement>(`.cm-line[data-task-id="${id}"]`)!;
  bind({ rows: new Map([
    [child.id, { state: 'running' }], [other.id, { state: 'cancelling' }], [sibling.id, { state: 'pending' }],
  ]), mountComments, onCommentsChange });
  row(parent.id).click();
  row(sibling.id).click();
  expect(onCommentsChange).not.toHaveBeenCalled();
  for (const task of [child, leaf, other]) {
    const marker = row(task.id).querySelector<HTMLButtonElement>('.fm-task-checkbox')!;
    expect(marker.disabled).toBe(task === leaf);
    expect(marker.hasAttribute('aria-readonly')).toBe(task !== leaf);
    row(task.id).click();
    expect(view.dom.querySelector<HTMLElement>('.fm-task-comments')?.dataset.taskId).toBe(task.id);
    row(task.id).click();
    expect(view.dom.querySelector('.fm-task-comments')).toBeNull();
  }
  expect(onCommentsChange).toHaveBeenCalledTimes(6);
  view.dispatch({ selection: { anchor: leaf.marker + 4, head: leaf.to } });
  row(leaf.id).click();
  view.dispatch({ selection: { anchor: 0 } });
  row(child.id).dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
  bind({ mountComments, onCommentsChange });
  row(child.id).click();
  expect(onCommentsChange).toHaveBeenCalledTimes(6);
  expect(view.dom.querySelector('[data-task-locked]')).toBeNull();
  view.dispatch({ changes: { from: leaf.to, insert: '可编辑' } });
  expect(editor.text).toContain('孙项可编辑');
});

it('拖动锁定标记整组排序并保留评论和子项身份', () => {
  const { view, taskAnchors: [parent, child, leaf, sibling, other] } = create();
  bind({ rows: new Map([[child.id, { state: 'running' }]]), mountComments: () => () => {} });
  const row = view.dom.querySelector<HTMLElement>(`[data-task-id="${child.id}"]`)!;
  row.click();
  const marker = row.querySelector<HTMLButtonElement>('.fm-task-checkbox')!;
  marker.click();
  expect(editor.text).toBe(text);
  vi.spyOn(view.scrollDOM, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 500));
  vi.spyOn(view, 'coordsAtPos').mockImplementation(pos => new DOMRect(50, pos * 5, 100, 15));
  marker.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 60, clientY: 50 }));
  window.dispatchEvent(new MouseEvent('pointermove', { clientX: 60, clientY: 300 }));
  expect(document.querySelector<HTMLElement>('.fm-drop-line')?.hidden).toBe(false);
  window.dispatchEvent(new MouseEvent('pointerup', { clientX: 60, clientY: 300 }));
  const moved = text.replace('  - [ ] 子项\n    - [ ] 孙项\n  - [ ] 兄弟', '  - [ ] 兄弟\n  - [ ] 子项\n    - [ ] 孙项');
  expect(editor.text).toBe(moved);
  expect(editor.taskAnchors.map(task => task.id)).toEqual([parent.id, sibling.id, child.id, leaf.id, other.id]);
  expect(view.dom.querySelector<HTMLElement>('.fm-task-comments')?.dataset.taskId).toBe(child.id);
  editor.undo();
  expect(editor.text).toBe(text);
  editor.redo();
  expect(editor.text).toBe(moved);
  view.state.facet(actionsFacet).moveDrag('item', editor.taskAnchors[1].from, null);
  expect(editor.text).toBe(text);
});

it('锁定组不能跨章节或重排内部子项', () => {
  const source = text + '\n\n## 下周\n\n- [ ] 末项';
  const { view, taskAnchors: [root, child, , , other, last] } = create(source);
  bind({ rows: new Map([[root.id, { state: 'delivered', canAccept: true }]]), onAccept: vi.fn() });
  const actions = view.state.facet(actionsFacet);
  actions.moveDrag('item', root.from, last.from);
  actions.moveDrag('item', last.from, root.from);
  editor.moveItem(child.from, 'down');
  expect(editor.text).toBe(source);
  editor.moveItem(other.from, 'up');
  expect(editor.taskAnchors[1].id).toBe(root.id);
  editor.undo();
  expect(editor.text).toBe(source);
});

it('同名锁组可排序和撤销但禁止直接替换身份，兄弟仍可归档', () => {
  const { view, taskAnchors: [a, b] } = create('- [ ] 同名\n- [ ] 同名\n- [ ] 末项');
  editor.moveItem(a.from, 'down');
  bind({ rows: new Map([[a.id, { state: 'cancelling' }]]) });
  editor.undo();
  expect(editor.taskAnchors.slice(0, 2).map(task => task.id)).toEqual([a.id, b.id]);
  editor.redo();
  view.dispatch({ effects: setTaskAnchors.of([a, b]) });
  expect(editor.taskAnchors.slice(0, 2).map(task => task.id)).toEqual([b.id, a.id]);
  editor.toggleTask(a.from);
  expect(editor.text).toContain('[x] 同名');
  expect(editor.taskAnchors[0].id).toBe(a.id);
  editor.undo();
  expect(editor.taskAnchors[0].id).toBe(b.id);
});

it('折叠箭头与评论独立，刷新活动不丢评论输入，切换主题释放挂载', () => {
  const { view, taskAnchors: [root] } = create();
  const unmount = vi.fn();
  const mountComments = vi.fn((host: HTMLElement) => {
    host.append(document.createElement('textarea'));
    return unmount;
  });
  const onCommentsChange = vi.fn();
  const agent = { id: 'bot', name: '小墨', avatar: 'blob:avatar' };
  bind({ rows: new Map([[root.id, { commentCount: 8, state: 'running', agent }]]), mountComments, onCommentsChange });
  const row = () => view.dom.querySelector<HTMLElement>('.cm-line[data-task-id="' + root.id + '"]')!;
  expect(row().querySelector('.fm-task-activity')?.textContent).toBe('小墨执行中8');
  expect(row().querySelector<HTMLImageElement>('.fm-task-activity img')?.src).toBe(agent.avatar);
  row().querySelector<HTMLButtonElement>('.fm-fold-button')!.click();
  expect(mountComments).not.toHaveBeenCalled();
  row().click();
  expect(onCommentsChange.mock.calls).toEqual([[root.id, true]]);
  const input = view.dom.querySelector('textarea')!;
  input.focus();
  input.value = '草稿';
  input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  expect(view.composing).toBe(false);
  const undo = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
  input.dispatchEvent(undo);
  expect(undo.defaultPrevented).toBe(false);
  bind({ mountComments, onCommentsChange });
  expect(view.dom.querySelector('textarea')).toBe(input);
  expect(input.value).toBe('草稿');
  expect(view.dom.querySelector('.fm-task-comments')?.previousElementSibling).toBe(row());
  expect(row().hasAttribute('data-fold-line')).toBe(true);
  row().click();
  expect(view.dom.querySelector('textarea')).toBe(input);
  row().querySelector<HTMLButtonElement>('.fm-task-comment-count')!.click();
  expect(onCommentsChange.mock.calls.at(-1)).toEqual([root.id, false]);
  expect(unmount).toHaveBeenCalledTimes(1);
  row().click();
  expect(mountComments).toHaveBeenCalledTimes(1);
  contextMenu(row());
  menuButton('评论')!.click();
  const snapshot = editor.state;
  editor.restoreState(editor.createState(text, 'todo'));
  expect(unmount).toHaveBeenCalledTimes(2);
  editor.restoreState(snapshot);
  expect(view.dom.querySelector('.fm-task-comments')).toBeNull();
  expect(editor.text).toBe(text);
});

it('单行同名待办评论随真实身份移动、归档和回到正文，源码不展示挂载内容', () => {
  const { view, taskAnchors: [first] } = create('- [ ] 同名\n- [ ] 同名');
  const mountComments = (host: HTMLElement, id: string) => {
    host.textContent = id;
    return () => {};
  };
  bind({ mountComments });
  expect(view.dom.querySelector('.fm-task-activity')).toBeNull();
  editor.setTaskComments(first.id, true);
  const host = () => view.dom.querySelector<HTMLElement>('.fm-task-comments');
  expect(host()?.textContent).toBe(first.id);
  editor.moveItem(first.from, 'down');
  expect(host()?.previousElementSibling?.getAttribute('data-task-id')).toBe(first.id);
  expect(editor.taskAnchors[1].id).toBe(first.id);
  editor.toggleTask(editor.taskAnchors[1].from);
  expect(host()).toBeNull();
  editor.setMode('archive');
  expect(host()?.textContent).toBe(first.id);
  editor.setMode('source');
  expect(host()).toBeNull();
  editor.setMode('archive');
  editor.toggleTask(editor.taskAnchors.find(anchor => anchor.id === first.id)!.from);
  editor.setMode('todo');
  expect(host()?.textContent).toBe(first.id);
  expect(editor.text).not.toContain(first.id);
  bind({ topicId: 'b', mountComments });
  expect(host()).toBeNull();
});

it('长正文折叠至文末仍能打开评论，展开原文时评论与子项同时保留', () => {
  const { view, taskAnchors: [task] } = create('- [ ] 任务\n  - [ ] ' + '长内容'.repeat(3000));
  bind({ mountComments: host => { host.textContent = '讨论'; return () => {}; } });
  editor.toggleFold(task.from);
  const row = view.dom.querySelector<HTMLElement>('[data-fold-line]')!;
  row.click();
  expect(view.dom.querySelector('.fm-task-comments')).toBeNull();
  contextMenu(row);
  menuButton('评论')!.click();
  expect(view.dom.querySelector('.fm-task-comments')?.textContent).toBe('讨论');
  editor.toggleFold(task.from);
  expect(view.dom.querySelector('.fm-task-comments')?.textContent).toBe('讨论');
  expect(view.dom.querySelectorAll('.fm-task-checkbox')).toHaveLength(2);
});

function menuButton(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>('.fm-context-menu button')].find(button => button.textContent === label);
}

function contextMenu(target: Element): void {
  target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
}

it('普通单行待办右键评论，标记菜单保留排序，权限刷新撤销旧意图', () => {
  const { view, taskAnchors: [first, second] } = create('- [ ] 一个\n- [ ] 另一个');
  const onCommentsChange = vi.fn();
  const onCancel = vi.fn();
  const onRestore = vi.fn();
  const mountComments = () => () => {};
  bind({ mountComments, onCommentsChange });
  contextMenu(view.dom.querySelectorAll('.cm-line[data-task-id]')[1]);
  expect(menuButton('委托给')).toBeUndefined();
  menuButton('评论')!.click();
  expect(onCommentsChange).toHaveBeenCalledWith(second.id, true);
  contextMenu(view.dom.querySelectorAll('.fm-task-checkbox')[1]);
  expect(menuButton('上移')).toBeDefined();
  menuButton('收起评论')!.click();
  expect(onCommentsChange).toHaveBeenCalledWith(second.id, false);
  bind({ rows: new Map([[first.id, { state: 'pending', canCancel: true }]]), onCancel });
  contextMenu(view.dom.querySelector('.fm-task-checkbox')!);
  const cancel = menuButton('撤回委托')!;
  bind({ rows: new Map([[first.id, { state: 'running', canCancel: true, canRestore: true }]]), onCancel, onRestore });
  cancel.click();
  expect(onCancel).not.toHaveBeenCalled();
  contextMenu(view.dom.querySelector('.fm-task-checkbox')!);
  expect(menuButton('下移')).toBeDefined();
  expect(menuButton('完成整组')).toBeUndefined();
  menuButton('停止执行')!.click();
  expect(onCancel).toHaveBeenCalledWith(first.id);
  contextMenu(view.dom.querySelector('.fm-task-checkbox')!);
  menuButton('恢复为普通待办')!.click();
  expect(onRestore).toHaveBeenCalledWith(first.id);
});

it('键盘进入委托子菜单选择授权 Agent，主动附加上下文并取消历史', () => {
  const { view, taskAnchors: [task] } = create('# 第一节\n\n参考段落\n\n- [ ] 办理\n\n# 第二节\n\n其他');
  const agents = [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }];
  const onDelegate = vi.fn();
  bind({ agents, onDelegate, defaultAgentId: 'b' });
  view.dispatch({ selection: { anchor: task.to } });
  view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'F10', shiftKey: true }));
  expect(document.activeElement).toBe(menuButton('委托给'));
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }));
  expect(document.activeElement).toBe(menuButton('甲'));
  expect(menuButton('接取时附带历史评论')?.getAttribute('aria-checked')).toBe('true');
  menuButton('接取时附带历史评论')!.click();
  menuButton('附加上一段')!.click();
  menuButton('附加当前章节')!.click();
  expect(menuButton('附加上一段')?.getAttribute('aria-checked')).toBe('false');
  menuButton('甲')!.click();
  expect(onDelegate.mock.calls).toEqual([[{ taskId: task.id, agentId: 'a', includeHistory: false, context: [{ from: 0, to: editor.text.indexOf('# 第二节') }] }]]);
  expect(document.querySelector('.fm-context-menu')).toBeNull();
});

it('默认快捷键只在授权且不与已有委托重叠时提交最小上下文', () => {
  const { view, taskAnchors: [root, child, leaf, sibling] } = create();
  const agents = [{ id: 'a', name: '甲' }];
  const onDelegate = vi.fn();
  const key = (position: number) => {
    view.dispatch({ selection: { anchor: position } });
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'd', ctrlKey: true, altKey: true }));
  };
  bind({ agents, onDelegate, defaultAgentId: 'b' });
  key(root.to);
  bind({ agents, onDelegate, defaultAgentId: 'a', rows: new Map([[child.id, { state: 'pending' }]]) });
  key(root.marker + 4);
  key(leaf.to);
  key(sibling.to);
  expect(onDelegate.mock.calls).toEqual([[{ taskId: sibling.id, agentId: 'a', includeHistory: true, context: [] }]]);
});

it('接取后不能通过撤销将受托任务移过普通列表项，解锁后仍能撤销', () => {
  const source = '- [ ] 任务\n- 记录';
  const { taskAnchors: [task] } = create(source);
  editor.moveItem(task.from, 'down');
  const moved = editor.text;
  expect(moved).not.toBe(source);
  bind({ rows: new Map([[task.id, { locked: true }]]) });
  editor.undo();
  expect(editor.text).toBe(moved);
  bind();
  editor.undo();
  expect(editor.text).toBe(source);
});

it('受托组前的兄弟及后代一同归档时不影响锁定，撤销仍可恢复', () => {
  const source = '- [ ] 兄弟\n  - [x] 子项\n- [ ] 受托';
  const { taskAnchors: [first, , task] } = create(source);
  bind({ rows: new Map([[task.id, { locked: true }]]) });
  editor.toggleTask(first.from);
  expect(editor.text).toContain('[x] 兄弟');
  editor.undo();
  expect(editor.text).toBe(source);
});
