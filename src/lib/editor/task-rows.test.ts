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
  editor.moveItem(editor.taskAnchors[3].from, 'up');
  view.state.facet(actionsFacet).moveTo(child.from, null);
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
  bind({ rows: new Map([[root.id, { state: 'pending' }]]) });
  view.dispatch({ changes: { from: root.marker + 4, insert: '新' } });
  bind({ rows: new Map([[root.id, { state: 'delivered' }]]), onAccept });
  editor.toggleTask(root.from);
  expect(onAccept).not.toHaveBeenCalled();
  bind({ rows: new Map([[root.id, { state: 'delivered', canAccept: true }]]), onAccept });
  editor.toggleTask(root.from);
  editor.toggleTask(editor.taskAnchors[1].from);
  expect(onAccept.mock.calls).toEqual([[root.id]]);
  expect(editor.text).toBe(text.replace('父项', '新父项'));
  expect(document.querySelector('.fm-group-prompt')).toBeNull();
});

it('同名交换、撤销和无正文身份替换不能移动锁组，兄弟仍可归档', () => {
  const { view, taskAnchors: [a, b] } = create('- [ ] 同名\n- [ ] 同名\n- [ ] 末项');
  editor.moveItem(a.from, 'down');
  bind({ rows: new Map([[a.id, { state: 'cancelling' }]]) });
  editor.undo();
  view.dispatch({ effects: setTaskAnchors.of([a, b]) });
  expect(editor.taskAnchors.slice(0, 2).map(task => task.id)).toEqual([b.id, a.id]);
  editor.toggleTask(a.from);
  expect(editor.text).toContain('[x] 同名');
  expect(editor.taskAnchors[0].id).toBe(a.id);
  editor.undo();
  expect(editor.taskAnchors[0].id).toBe(b.id);
});
