/** 文件职责：验证待办稳定 UUID 锚点在真实编辑器事务、重排、归档、撤销及边界替换下的行为。 */
import { afterEach, describe, expect, it } from 'vitest';
import { Transaction } from '@codemirror/state';
import { parseDocument } from '../markdown';
import { EditorController, createTaskAnchors, getTaskAnchors, type EditorOptions, type TaskAnchor } from './index';
import { indentTask, taskEnter } from './commands';
import { actionsFacet, foldsField } from './state';

Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const instances: EditorController[] = [];

function createEditor(text: string, options: Partial<EditorOptions> = {}): EditorController {
  const parent = document.createElement('div');
  document.body.append(parent);
  const instance = new EditorController(parent, { text, mode: 'todo', onChange: () => {}, ...options });
  instances.push(instance);
  return instance;
}

function assertAnchorsMatchModel(instance: EditorController): readonly TaskAnchor[] {
  const anchors = getTaskAnchors(instance.state);
  const { tasks } = instance.model;
  expect(anchors).toHaveLength(tasks.length);
  const ids = new Set<string>();
  for (let index = 0; index < tasks.length; index++) {
    const anchor = anchors[index];
    const task = tasks[index];
    expect(anchor.id).toMatch(uuidV4);
    expect(ids.has(anchor.id)).toBe(false);
    ids.add(anchor.id);
    expect(anchor.from).toBe(task.from);
    expect(anchor.marker).toBe(task.task!.from);
    expect(anchor.to).toBe(task.to);
    expect(instance.text.slice(anchor.marker, anchor.marker + 3)).toMatch(/^\[[ xX]\]$/);
  }
  return anchors;
}

afterEach(() => {
  for (const instance of instances.splice(0)) instance.destroy();
  document.body.replaceChildren();
});

describe('待办锚点契约与初始化', () => {
  it('createTaskAnchors 与编辑器初始化按正文顺序生成 UUID v4 并穿透普通列表计算 parentId', () => {
    const text = '# 标题🎶\n\n- [ ] 外层\n  - 普通桥接\n    - [ ] 嵌套任务\n      - [ ] 孙任务\n- 普通根\n  - [ ] 普通列表下待办\n';
    const created = createTaskAnchors(parseDocument(text));
    expect(created).toHaveLength(4);
    expect(created.every(anchor => uuidV4.test(anchor.id))).toBe(true);
    expect(created.map(anchor => anchor.parentId)).toEqual([null, created[0].id, created[1].id, null]);

    const instance = createEditor(text);
    const anchors = assertAnchorsMatchModel(instance);
    expect(instance.text).toBe(text);
    expect(anchors.map(anchor => anchor.parentId)).toEqual([null, anchors[0].id, anchors[1].id, null]);
  });

  it('通过 EditorOptions.taskAnchors 与 createState 恢复持久身份，无效或重复项生成新 UUID', () => {
    const text = '- [ ] 甲\n  - [ ] 乙\n- [ ] 丙\n';
    const model = parseDocument(text);
    const seed = createTaskAnchors(model);
    const instance = createEditor(text, { taskAnchors: seed });
    expect(getTaskAnchors(instance.state)).toEqual(seed);
    expect(instance.taskAnchors).toEqual(seed);

    const dirtySeed: TaskAnchor[] = [
      seed[0],
      { ...seed[1], id: seed[0].id }, // 重复 ID 不得复用
      { ...seed[2], from: seed[2].from + 1 }, // from 不匹配不得复用
      { id: '00000000-0000-4000-8000-000000000099', from: 999, marker: 1001, to: 1010, parentId: null },
    ];
    const reloaded = instance.createState(text, 'todo', dirtySeed);
    const restored = getTaskAnchors(reloaded);
    expect(restored[0].id).toBe(seed[0].id);
    expect(restored[1].id).not.toBe(seed[0].id);
    expect(restored[1].id).toMatch(uuidV4);
    expect(restored[1].parentId).toBe(seed[0].id);
    expect(restored[2].id).not.toBe(seed[2].id);
    expect(restored[2].id).toMatch(uuidV4);

    // 切换状态时各自保留独立的锚点快照与撤销历史
    const originalState = instance.state;
    instance.restoreState(reloaded);
    expect(getTaskAnchors(instance.state)).toEqual(restored);
    instance.restoreState(originalState);
    expect(getTaskAnchors(instance.state)).toEqual(seed);
  });

  it('纯界面事务（折叠、选区、模式切换）不重新分配锚点对象', () => {
    const instance = createEditor('- [ ] 甲\n  正文\n- [ ] 乙\n');
    const initial = getTaskAnchors(instance.state);
    instance.focusAt(instance.text.indexOf('乙'));
    expect(getTaskAnchors(instance.state)).toBe(initial);
    instance.toggleFold(0);
    expect(getTaskAnchors(instance.state)).toBe(initial);
    instance.setMode('source');
    expect(getTaskAnchors(instance.state)).toBe(initial);
    instance.setMode('todo', false);
    expect(getTaskAnchors(instance.state)).toBe(initial);
  });
});

describe('同名移动与跨列表拖拽', () => {
  it.each(['', '\n'])('同名待办上移保持原文一致但精确交换身份，且支持撤销与重做（尾部 %j）', ending => {
    const text = '# 标题🎶\n\n- [ ] 核对账单\n- [ ] 核对账单' + ending;
    const instance = createEditor(text);
    const [first, second] = assertAnchorsMatchModel(instance);

    instance.moveItem(instance.model.tasks[1].from, 'up');
    expect(instance.text).toBe(text);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([second.id, first.id]);

    expect(instance.undo()).toBe(true);
    expect(instance.text).toBe(text);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([first.id, second.id]);

    expect(instance.redo()).toBe(true);
    expect(instance.text).toBe(text);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([second.id, first.id]);
  });

  it('整棵子树跨章节移动与同列表下移保持父子全部 UUID 与 parentId', () => {
    const text = '# A\n\n- [ ] 父\n  - [ ] 子\n- [ ] 兄弟\n\n## B\n\n- [ ] 目标\n';
    const instance = createEditor(text);
    const [parent, child, sibling, target] = assertAnchorsMatchModel(instance);

    instance.moveItem(instance.model.tasks[0].from, 'down');
    const afterDown = assertAnchorsMatchModel(instance);
    expect(afterDown.map(anchor => anchor.id)).toEqual([sibling.id, parent.id, child.id, target.id]);
    expect(afterDown[2].parentId).toBe(parent.id);

    expect(instance.undo()).toBe(true);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([parent.id, child.id, sibling.id, target.id]);

    // 跨不同列表标记相邻列表移动（回归 moveItemPosition 跨列表判定）
    const cross = createEditor('- [ ] 甲\n* [ ] 乙\n');
    const [a, b] = assertAnchorsMatchModel(cross);
    const fromA = cross.model.tasks[0].from;
    const toB = cross.model.tasks[1].moveTo;
    cross.state.facet(actionsFacet).moveTo(fromA, toB);
    expect(cross.text).toBe('* [ ] 乙\n- [ ] 甲\n');
    expect(assertAnchorsMatchModel(cross).map(anchor => anchor.id)).toEqual([b.id, a.id]);
    expect(cross.undo()).toBe(true);
    expect(assertAnchorsMatchModel(cross).map(anchor => anchor.id)).toEqual([a.id, b.id]);
  });
});

describe('归档整理、完成组重排与整组恢复', () => {
  it('单个任务完成触发顺序事务归档并保留原 UUID，单次撤销与重做还原身份', () => {
    const text = '# 工作\n\n## 开发\n\n- [ ] 核对账单\n- [ ] 核对账单\n';
    const instance = createEditor(text);
    const [first, second] = assertAnchorsMatchModel(instance);

    instance.toggleTask(instance.model.tasks[0].from);
    expect(instance.text).toContain('# 归档');
    const archived = assertAnchorsMatchModel(instance);
    expect(archived.map(anchor => anchor.id)).toEqual([second.id, first.id]);

    expect(instance.undo()).toBe(true);
    expect(instance.text).toBe(text);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([first.id, second.id]);

    expect(instance.redo()).toBe(true);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([second.id, first.id]);
  });

  it('跨章节存在多个同名已归档任务时，新归档与恢复不按正文猜测且绝不串号', () => {
    const text = [
      '## A',
      '',
      '- [ ] 留存',
      '',
      '## B',
      '',
      '- [ ] 核对账单',
      '',
      '# 归档',
      '<!-- taskrail:archive -->',
      '',
      '## A',
      '',
      '- [x] 核对账单',
      '',
      '## B',
      '',
      '- [x] 核对账单',
      '',
    ].join('\n');
    const instance = createEditor(text);
    const [keep, newB, archA, archB] = assertAnchorsMatchModel(instance);

    // 归档 ## B 下的核对账单：必须前插到归档 ## B 顶部，不影响归档 ## A 的身份
    instance.toggleTask(instance.model.tasks[1].from);
    const afterArchive = assertAnchorsMatchModel(instance);
    expect(afterArchive.map(anchor => anchor.id)).toEqual([keep.id, archA.id, newB.id, archB.id]);

    // 从归档恢复 ## A 的核对账单：回到正文 ## A，同时保留 ## B 内两项顺序与身份
    instance.setMode('archive');
    instance.toggleTask(instance.model.tasks[1].from);
    const afterRestore = assertAnchorsMatchModel(instance);
    expect(afterRestore.map(anchor => anchor.id)).toEqual([keep.id, archA.id, newB.id, archB.id]);
    expect(instance.text.indexOf('- [ ] 核对账单')).toBeLessThan(instance.text.indexOf('# 归档'));

    expect(instance.undo()).toBe(true);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([keep.id, archA.id, newB.id, archB.id]);
    expect(instance.undo()).toBe(true);
    expect(instance.text).toBe(text);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([keep.id, newB.id, archA.id, archB.id]);
  });

  it('同父项下同名子任务完成（无论中间有无未完成项）精确前插原身份并保留折叠', () => {
    const adjacent = createEditor('- [ ] 父\n  - [x] 同名\n    正文\n  - [ ] 同名\n    正文\n');
    const [parentA, oldDoneA, newlyDoneA] = assertAnchorsMatchModel(adjacent);
    adjacent.toggleFold(adjacent.model.tasks[1].from);
    adjacent.toggleTask(adjacent.model.tasks[2].from);
    const afterAdjacent = assertAnchorsMatchModel(adjacent);
    expect(afterAdjacent.map(anchor => anchor.id)).toEqual([parentA.id, newlyDoneA.id, oldDoneA.id]);
    expect(adjacent.state.field(foldsField).has(adjacent.model.tasks[1].from)).toBe(false);
    expect(adjacent.state.field(foldsField).has(adjacent.model.tasks[2].from)).toBe(true);
    expect(adjacent.undo()).toBe(true);
    expect(assertAnchorsMatchModel(adjacent).map(anchor => anchor.id)).toEqual([parentA.id, oldDoneA.id, newlyDoneA.id]);

    const separated = createEditor('- [ ] 父\n  - [x] 同名\n  - [ ] 开放\n  - [ ] 同名\n');
    const [parentS, oldDoneS, openS, newlyDoneS] = assertAnchorsMatchModel(separated);
    separated.toggleTask(separated.model.tasks[3].from);
    expect(assertAnchorsMatchModel(separated).map(anchor => anchor.id)).toEqual([parentS.id, openS.id, newlyDoneS.id, oldDoneS.id]);
    expect(separated.undo()).toBe(true);
    expect(assertAnchorsMatchModel(separated).map(anchor => anchor.id)).toEqual([parentS.id, oldDoneS.id, openS.id, newlyDoneS.id]);
  });

  it('整组归档与部分子项恢复保留全部 UUID 并同步更新 parentId', () => {
    const text = '- [ ] 父\n  - [ ] 子一\n  - [ ] 子二\n';
    const instance = createEditor(text);
    const [parent, child1, child2] = assertAnchorsMatchModel(instance);

    instance.toggleTask(0, true);
    const archived = assertAnchorsMatchModel(instance);
    expect(archived.map(anchor => anchor.id)).toEqual([parent.id, child1.id, child2.id]);
    expect(archived.map(anchor => anchor.parentId)).toEqual([null, parent.id, parent.id]);

    // 恢复子一：父与子一回到正文，仍完成的子二留在父项完成组下并保留原 UUID 与父锚点
    instance.setMode('archive');
    instance.toggleTask(instance.model.tasks[1].from);
    const restored = assertAnchorsMatchModel(instance);
    expect(new Set(restored.map(anchor => anchor.id))).toEqual(new Set([parent.id, child1.id, child2.id]));
    const restoredParent = restored.find(anchor => anchor.id === parent.id)!;
    const restoredChild1 = restored.find(anchor => anchor.id === child1.id)!;
    const completedChild2 = restored.find(anchor => anchor.id === child2.id)!;
    expect(restoredParent.parentId).toBe(null);
    expect(restoredChild1.parentId).toBe(parent.id);
    expect(completedChild2.parentId).toBe(parent.id);

    expect(instance.undo()).toBe(true);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([parent.id, child1.id, child2.id]);
    expect(instance.undo()).toBe(true);
    expect(instance.text).toBe(text);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([parent.id, child1.id, child2.id]);
  });

  it('源码模式勾选同名任务后切回待办执行 normalizeArchive 保持原身份且可撤销', () => {
    const text = '## A\n\n- [ ] 核对账单\n- [ ] 核对账单\n\n## B\n\n- [ ] 核对账单\n';
    const instance = createEditor(text);
    const [first, second, third] = assertAnchorsMatchModel(instance);

    instance.setMode('source');
    instance.view.dispatch({ changes: { from: second.marker + 1, to: second.marker + 2, insert: 'x' } });
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([first.id, second.id, third.id]);

    instance.setMode('todo');
    expect(instance.text).toContain('# 归档');
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([first.id, third.id, second.id]);

    expect(instance.undo()).toBe(true);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([first.id, second.id, third.id]);
  });
});

describe('常规编辑、缩进、复制、删粘与整页替换边界', () => {
  it('普通输入、修改标题、回车续项与缩进反缩进维护身份和 parentId', () => {
    const instance = createEditor('# 标题\n\n- [ ] 原标题\n- [ ] 第二项\n');
    const [first, second] = assertAnchorsMatchModel(instance);

    // 修改整段标题文字
    const titleFrom = instance.text.indexOf('原标题');
    instance.view.dispatch({ changes: { from: titleFrom, to: titleFrom + 3, insert: '新标题内容' } });
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([first.id, second.id]);

    // 缩进第二项成为第一项子待办
    instance.focusAt(instance.text.indexOf('第二项'));
    expect(indentTask(instance.view, 1)).toBe(true);
    const indented = assertAnchorsMatchModel(instance);
    expect(indented.map(anchor => anchor.id)).toEqual([first.id, second.id]);
    expect(indented[1].parentId).toBe(first.id);

    // 反缩进回到顶层
    expect(indentTask(instance.view, -1)).toBe(true);
    const outdented = assertAnchorsMatchModel(instance);
    expect(outdented.map(anchor => anchor.id)).toEqual([first.id, second.id]);
    expect(outdented[1].parentId).toBe(null);

    // 回车新建同级空任务（必须获得新 UUID，原任务不变）
    instance.focusAt(instance.text.indexOf('新标题内容') + '新标题内容'.length);
    expect(taskEnter(instance.view)).toBe(true);
    const afterEnter = assertAnchorsMatchModel(instance);
    expect(afterEnter).toHaveLength(3);
    expect(afterEnter[0].id).toBe(first.id);
    expect(afterEnter[2].id).toBe(second.id);
    expect(afterEnter[1].id).not.toBe(first.id);
    expect(afterEnter[1].id).not.toBe(second.id);
  });

  it('复制任务粘贴不得复用原身份', () => {
    const instance = createEditor('- [ ] 受托任务\n');
    const [original] = assertAnchorsMatchModel(instance);

    instance.view.dispatch({ changes: { from: instance.text.length, insert: '- [ ] 受托任务\n' } });
    const afterCopy = assertAnchorsMatchModel(instance);
    expect(afterCopy).toHaveLength(2);
    expect(afterCopy[0].id).toBe(original.id);
    expect(afterCopy[1].id).not.toBe(original.id);
  });

  it('源码删粘不得按正文猜测恢复旧身份，但撤销删除可恢复原身份', () => {
    const text = '- [ ] 甲\n- [ ] 乙\n';
    const instance = createEditor(text);
    const [first, second] = assertAnchorsMatchModel(instance);
    instance.setMode('source');

    // 删除第一行
    const cut = '- [ ] 甲\n';
    instance.view.dispatch({ changes: { from: 0, to: cut.length, insert: '' }, annotations: Transaction.addToHistory.of(true) });
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([second.id]);

    // 粘贴完全相同的文本到末尾：必须新建 UUID
    instance.view.dispatch({ changes: { from: instance.text.length, insert: cut } });
    const pasted = assertAnchorsMatchModel(instance);
    expect(pasted[0].id).toBe(second.id);
    expect(pasted[1].id).not.toBe(first.id);

    // 撤销粘贴 + 撤销删除：恢复原始 UUID
    expect(instance.undo()).toBe(true);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([second.id]);
    expect(instance.undo()).toBe(true);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([first.id, second.id]);
  });

  it('整行或覆盖方括号的替换及整页替换保守分配新身份，撤销恢复原身份', () => {
    const text = '- [ ] 甲\n- [ ] 乙\n';
    const instance = createEditor(text);
    const [first, second] = assertAnchorsMatchModel(instance);

    // 整页替换（即使正文完全相同）不能静默复用旧身份
    instance.setText(text, false);
    const replaced = assertAnchorsMatchModel(instance);
    expect(replaced[0].id).not.toBe(first.id);
    expect(replaced[1].id).not.toBe(second.id);

    // 撤销整页替换恢复原身份
    expect(instance.undo()).toBe(true);
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([first.id, second.id]);

    // 源码替换整个 [ ] 标记也不复用旧身份
    instance.setMode('source');
    instance.view.dispatch({ changes: { from: first.marker, to: first.marker + 3, insert: '[x]' } });
    const bracketReplaced = assertAnchorsMatchModel(instance);
    expect(bracketReplaced[0].id).not.toBe(first.id);
    expect(bracketReplaced[1].id).toBe(second.id);
  });

  it('源码仅替换可见待办区时，隐藏归档区中的待办仍保留原身份', () => {
    const text = '- [ ] 待办\n\n# 归档\n\n- [x] 已归档\n';
    const instance = createEditor(text);
    const [active, archived] = assertAnchorsMatchModel(instance);

    instance.setMode('source');
    const activeEnd = text.indexOf('\n\n# 归档');
    instance.view.dispatch({ changes: { from: 0, to: activeEnd, insert: '- [ ] 替换后的待办' } });
    const after = assertAnchorsMatchModel(instance);
    expect(after[0].id).not.toBe(active.id);
    expect(after[1].id).toBe(archived.id);
  });

  it('插入非历史事务后撤销本地编辑仍保留双方身份', () => {
    const instance = createEditor('- [ ] 本地\n');
    const [local] = assertAnchorsMatchModel(instance);

    // 本地历史编辑
    const editPos = instance.text.indexOf('本地') + 2;
    instance.view.dispatch({ changes: { from: editPos, insert: '修改' } });
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([local.id]);

    // 穿插一笔不进历史的新增任务
    instance.view.dispatch({ changes: { from: instance.text.length, insert: '- [ ] 远端\n' }, annotations: Transaction.addToHistory.of(false) });
    const [, remote] = assertAnchorsMatchModel(instance);

    // 撤销本地编辑：本地恢复原文字与原 ID，远端新增保留自身 ID
    expect(instance.undo()).toBe(true);
    expect(instance.text).toBe('- [ ] 本地\n- [ ] 远端\n');
    expect(assertAnchorsMatchModel(instance).map(anchor => anchor.id)).toEqual([local.id, remote.id]);
  });

  it('长文档含归档时普通文字编辑复用前缀锚点对象并保持低耗时', () => {
    const lines = ['# 长文档', ''];
    for (let index = 0; index < 300; index++) lines.push(`- [ ] 任务 ${index}`);
    lines.push('', '# 归档', '<!-- taskrail:archive -->', '', '## 旧章节', '');
    for (let index = 0; index < 100; index++) lines.push(`- [x] 已归档 ${index}`);
    const instance = createEditor(lines.join('\n') + '\n');
    const before = assertAnchorsMatchModel(instance);
    expect(before).toHaveLength(400);

    const target = before[250];
    const insertAt = target.to;
    const start = performance.now();
    instance.view.dispatch({ changes: { from: insertAt, insert: '新增' } });
    const elapsed = performance.now() - start;
    const after = assertAnchorsMatchModel(instance);

    expect(after.map(anchor => anchor.id)).toEqual(before.map(anchor => anchor.id));
    // 编辑点之前的锚点直接复用原对象引用，避免无谓重建
    for (let index = 0; index < 250; index++) expect(after[index]).toBe(before[index]);
    expect(after[250].to).toBe(before[250].to + 2);
    expect(after[251].from).toBe(before[251].from + 2);
    expect(elapsed).toBeLessThan(200);
  });
});
