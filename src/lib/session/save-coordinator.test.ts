/** 文件职责：验证自动保存的顺序、主题锚点持久化、元数据串行更新、外部冲突及恢复保留契约。 */
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FilePort, FileSnapshot, RecoveryDraft } from '../contracts';
import type { TaskAnchor } from '../editor/task-anchors';
import { BrowserTopicPort, TopicError } from '../topics';
import { recoveryDraftDiffers, SaveCoordinator, type SaveOptions } from './save-coordinator';

function fixture(preserveRecovery = false, canReload?: () => boolean) {
  let disk: FileSnapshot = { path: 'a.md', text: 'base', revision: '1' };
  let text = 'base';
  const status = vi.fn();
  const files = {
    read: vi.fn(async () => disk),
    write: vi.fn(async (_path: string, next: string, revision: string) => {
      if (revision !== disk.revision) throw new Error('FILE_CONFLICT');
      disk = { ...disk, text: next, revision: String(Number(disk.revision) + 1) };
      return disk;
    }),
    saveRecovery: vi.fn(async () => {}), clearRecovery: vi.fn(async () => {}),
  } as unknown as FilePort;
  const reload = vi.fn<SaveOptions['reload']>(value => { text = value; });
  const saver = new SaveCoordinator({ files, snapshot: disk, getText: () => text, reload, onStatus: status, delay: 60000, preserveRecovery, canReload });
  return { saver, files, status, reload, setText: (value: string) => { text = value; saver.changed(); }, getText: () => text, external: (value: string) => { disk = { ...disk, text: value, revision: '9' }; }, disk: () => disk };
}

describe('单文档保存协调', () => {
  it('同步通过保存协调器更新正文且拒绝陈旧基线', async () => {
    const f = fixture();
    await f.saver.applySynchronized('base', 'remote');
    expect(f.getText()).toBe('remote'); expect(f.disk().text).toBe('remote');
    expect(f.reload).toHaveBeenCalledWith('remote', 'sync');
    await expect(f.saver.applySynchronized('base', 'stale')).rejects.toThrow('SYNC_CHANGED');
    expect(f.disk().text).toBe('remote'); f.saver.dispose();
  });
  it('同步写入期间的新输入保留为草稿而不替换编辑器', async () => {
    const f = fixture();
    vi.mocked(f.files.write).mockImplementation(async (_path, text) => {
      f.setText('new typing'); return { path: 'a.md', text, revision: '2' };
    });
    await expect(f.saver.applySynchronized('base', 'remote')).rejects.toThrow('SYNC_CHANGED');
    expect(f.getText()).toBe('new typing'); expect(f.reload).not.toHaveBeenCalled();
    expect(f.files.saveRecovery).toHaveBeenCalledWith(expect.objectContaining({ text: 'new typing' }));
    f.saver.dispose();
  });
  it('受保护草稿阻止同步覆盖', async () => {
    const f = fixture(true); await expect(f.saver.applySynchronized('base', 'remote')).rejects.toThrow('SYNC_BUSY');
    expect(f.files.write).not.toHaveBeenCalled(); f.saver.dispose();
  });
  it('正在输入或编辑画布时暂缓同步，不写入远端内容', async () => {
    const f = fixture(false, () => false);
    await expect(f.saver.applySynchronized('base', 'remote')).rejects.toThrow('SYNC_DEFER');
    expect(f.getText()).toBe('base'); expect(f.files.write).not.toHaveBeenCalled(); f.saver.dispose();
  });
  it('暂不恢复已有草稿时，无编辑保存不会删除该草稿', async () => {
    const f = fixture(true);
    expect(await f.saver.flush()).toBe(true);
    expect(f.files.clearRecovery).not.toHaveBeenCalled(); f.saver.dispose();
  });
  it('选用磁盘版本后，正常关闭仍保留被替换的本地恢复稿', async () => {
    const f = fixture(); f.setText('local draft'); f.external('disk version');
    await f.saver.acceptExternal(f.disk());
    expect(f.reload).toHaveBeenCalledWith('disk version', 'accepted');
    expect(await f.saver.flush()).toBe(true);
    expect(f.files.saveRecovery).toHaveBeenCalledWith(expect.objectContaining({ text: 'local draft' }));
    expect(f.files.clearRecovery).not.toHaveBeenCalled(); f.saver.dispose();
  });
  it('已有草稿被明确恢复并成功写回后可清理恢复文件', async () => {
    const f = fixture(true); f.setText('restored content');
    expect(await f.saver.flush()).toBe(true);
    expect(f.files.clearRecovery).toHaveBeenCalled(); f.saver.dispose();
  });
  it('合并连续输入并只保存最新快照', async () => {
    const f = fixture(); f.setText('one'); f.setText('two');
    expect(await f.saver.flush()).toBe(true);
    expect(f.disk().text).toBe('two');
    expect(f.files.write).toHaveBeenCalledTimes(1);
    expect(f.files.clearRecovery).toHaveBeenCalled(); f.saver.dispose();
  });
  it('存在本地修改时保留双方并拒绝覆盖外部版本', async () => {
    const f = fixture(); f.setText('mine'); f.external('theirs');
    expect(await f.saver.flush()).toBe(false);
    expect(f.disk().text).toBe('theirs'); expect(f.getText()).toBe('mine');
    expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'conflict' }));
    expect(f.files.clearRecovery).not.toHaveBeenCalled(); f.saver.dispose();
  });
  it('无本地修改时自动载入外部文本', async () => {
    const f = fixture(); f.external('outside'); await f.saver.checkExternal();
    expect(f.getText()).toBe('outside');
    expect(f.reload).toHaveBeenCalledWith('outside', 'external');
    expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'saved' }));
    f.saver.dispose();
  });
  it('自动载入回调整理了正文时保持未保存状态，并以外部版本为基线写回', async () => {
    const f = fixture();
    f.reload.mockImplementation((value, reason) => {
      expect(reason).toBe('external');
      f.setText(`${value}\n\n# 归档\n`);
    });
    try {
      f.external('outside'); await f.saver.checkExternal();
      expect(f.getText()).toBe('outside\n\n# 归档\n');
      expect(f.saver.hasLocalChanges).toBe(true);
      expect(f.status).toHaveBeenLastCalledWith({ kind: 'dirty', message: '未保存' });
      expect(f.files.write).not.toHaveBeenCalled();
      expect(await f.saver.flush()).toBe(true);
      expect(f.files.write).toHaveBeenCalledWith('a.md', 'outside\n\n# 归档\n', '9');
      expect(f.saver.hasLocalChanges).toBe(false);
    } finally { f.saver.dispose(); }
  });
  it('保存过程中输入的更新在同一次 flush 中顺序落盘', async () => {
    const f = fixture(); const original = f.files.write;
    let first = true;
    f.files.write = vi.fn(async (path: string, text: string, revision: string) => {
      if (first) { first = false; f.setText('newest'); }
      return original(path, text, revision);
    });
    f.setText('first'); expect(await f.saver.flush()).toBe(true);
    expect(f.disk().text).toBe('newest'); expect(f.files.write).toHaveBeenCalledTimes(2); f.saver.dispose();
  });
  it('磁盘写入失败时恢复快照仍保留', async () => {
    const f = fixture(); f.files.write = vi.fn(async () => { throw new Error('FILE_WRITE: locked'); });
    f.setText('draft'); expect(await f.saver.flush()).toBe(false);
    expect(f.files.saveRecovery).toHaveBeenCalledWith(expect.objectContaining({ text: 'draft' }));
    expect(f.files.clearRecovery).not.toHaveBeenCalled(); f.saver.dispose();
  });
});

describe('异步外部读取与保存基线', () => {
  it('选用外部版本时恢复写入期间的新输入使替换失效', async () => {
    const f = fixture();
    f.setText('最初草稿');
    f.external('外部修改');
    const accepting = f.saver.acceptExternal(f.disk());
    f.setText('继续输入');
    await expect(accepting).rejects.toThrow();
    expect(f.reload).not.toHaveBeenCalled();
    expect(f.saver.diskSnapshot.revision).toBe('1');
    expect(await f.saver.flush()).toBe(false);
    expect(f.getText()).toBe('继续输入');
    expect(f.disk().text).toBe('外部修改');
    f.saver.dispose();
  });

  it('保存期间挂起的旧读取不得回退刚保存的正文', async () => {
    const f = fixture();
    let releaseRead!: (snapshot: FileSnapshot) => void;
    const oldSnapshot = f.disk();
    f.files.read = vi.fn(() => new Promise<FileSnapshot>(resolve => { releaseRead = resolve; }));
    const checking = f.saver.checkExternal();
    f.setText('just saved'); expect(await f.saver.flush()).toBe(true);
    releaseRead(oldSnapshot); await checking;
    expect(f.getText()).toBe('just saved'); expect(f.disk().text).toBe('just saved');
    f.saver.dispose();
  });
  it('较早发起的外部读取不得覆盖较晚读取确认的版本', async () => {
    const f = fixture();
    const releases: ((snapshot: FileSnapshot) => void)[] = [];
    f.files.read = vi.fn(() => new Promise<FileSnapshot>(resolve => { releases.push(resolve); }));
    const first = f.saver.checkExternal();
    const second = f.saver.checkExternal();
    releases[1]({ path: 'a.md', text: 'newer outside', revision: '3' }); await second;
    releases[0]({ path: 'a.md', text: 'older outside', revision: '2' }); await first;
    expect(f.getText()).toBe('newer outside'); f.saver.dispose();
  });
  it('用户选择本地版本后磁盘再变更仍保留双方并拒绝覆盖', async () => {
    const f = fixture(); f.setText('local'); f.external('outside');
    expect(await f.saver.flush()).toBe(false);
    const shown = f.disk();
    const newer = { ...shown, text: 'outside again', revision: '10' };
    f.files.read = vi.fn(async () => newer);
    f.files.write = vi.fn(async (_path: string, _text: string, revision: string) => {
      expect(revision).toBe(shown.revision); throw new Error('FILE_CONFLICT');
    });
    expect(await f.saver.keepLocal(shown)).toBe(false);
    expect(f.getText()).toBe('local'); expect(f.files.clearRecovery).not.toHaveBeenCalled();
    expect(f.status).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'conflict', external: newer }));
    f.saver.dispose();
  });
});


describe('恢复持久化时限与监听补查', () => {
  it('连续输入不会无限推迟恢复快照，每个时间窗保存最新正文', async () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      for (let index = 0; index < 10; index++) {
        f.setText(`continuous draft ${index}`);
        await vi.advanceTimersByTimeAsync(60);
      }
      expect(vi.mocked(f.files.saveRecovery).mock.calls.length).toBeGreaterThanOrEqual(4);
      expect(f.files.saveRecovery).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'continuous draft 9' }));
      expect(f.files.write).not.toHaveBeenCalled();
    } finally { f.saver.dispose(); vi.useRealTimers(); }
  });

  it('保存期间收到的外部变化在当前保存结束后自动补查', async () => {
    const f = fixture();
    const write = f.files.write;
    let releaseWrite!: () => void;
    const release = new Promise<void>(resolve => { releaseWrite = resolve; });
    let committed = false;
    f.files.write = vi.fn(async (path: string, text: string, revision: string) => {
      const saved = await write(path, text, revision);
      committed = true;
      await release;
      return saved;
    });
    f.setText('saved local');
    const saving = f.saver.flush();
    await vi.waitFor(() => expect(committed).toBe(true));
    f.external('external after successful write');
    await f.saver.checkExternal();
    expect(f.files.read).not.toHaveBeenCalled();
    releaseWrite();
    expect(await saving).toBe(true);
    await vi.waitFor(() => expect(f.getText()).toBe('external after successful write'));
    expect(f.disk().text).toBe('external after successful write');
    f.saver.dispose();
  });
});

describe('主题持久化与待办锚点保存协调（真实 IndexedDB）', () => {
  const openPorts: BrowserTopicPort[] = [];
  const dbNames: string[] = [];

  async function createTopicFixture(initial?: { persisted?: boolean; text?: string; anchors?: TaskAnchor[]; name?: string; icon?: string }) {
    const dbName = `save-coordinator-topics-${crypto.randomUUID()}`;
    dbNames.push(dbName);
    const topics = new BrowserTopicPort({ dbName });
    openPorts.push(topics);
    const id = crypto.randomUUID();
    let name = initial?.name ?? '未命名主题';
    let icon = initial?.icon;
    const recoveryPath = `topics/${id}.md`;
    const drafts = new Map<string, RecoveryDraft>();
    const recovery = {
      saveRecovery: vi.fn(async (draft: RecoveryDraft) => { drafts.set(draft.path, structuredClone(draft)); }),
      clearRecovery: vi.fn(async (path: string) => { drafts.delete(path); }),
    };

    const persisted = initial?.persisted ?? true;
    let text = initial?.text ?? '';
    let anchors: TaskAnchor[] = initial?.anchors ? structuredClone(initial.anchors) : [];
    let baseline = { path: recoveryPath, text, anchors: structuredClone(anchors), revision: '0' };
    if (persisted) {
      const created = await topics.create({ id, name, icon, text, anchors });
      baseline = { path: recoveryPath, text: created.text, anchors: created.anchors, revision: String(created.revision) };
    }

    const status = vi.fn();
    const onCreated = vi.fn();
    const onSaved = vi.fn();
    const onUpdated = vi.fn();
    const reload = vi.fn<SaveOptions['reload']>((nextText, _reason, nextAnchors) => {
      text = nextText;
      if (nextAnchors) anchors = structuredClone([...nextAnchors]);
    });

    const saver = new SaveCoordinator({
      topic: {
        topics,
        id,
        name: () => name,
        icon: () => icon,
        recoveryPath,
        recovery,
        persisted,
        onCreated,
        onSaved,
        onUpdated,
      },
      snapshot: baseline,
      getSnapshot: () => ({ text, anchors }),
      reload,
      onStatus: status,
      delay: 60000,
    });

    return {
      dbName,
      id,
      recoveryPath,
      topics,
      saver,
      recovery,
      drafts,
      status,
      reload,
      onCreated,
      onSaved,
      onUpdated,
      setSnapshot(nextText: string, nextAnchors: TaskAnchor[]) {
        text = nextText;
        anchors = nextAnchors;
        saver.changed();
      },
      getSnapshot: () => ({ text, anchors }),
      setLocalMeta(nextName: string, nextIcon?: string) { name = nextName; icon = nextIcon; },
    };
  }

  afterEach(async () => {
    for (const port of openPorts.splice(0)) await port.close();
    for (const dbName of dbNames.splice(0)) {
      await new Promise<void>(resolve => {
        const req = indexedDB.deleteDatabase(dbName);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
    }
  });

  it('空白草稿未输入不建档，首个输入立即建档并合并建档期间的新输入', async () => {
    const f = await createTopicFixture({ persisted: false });
    expect(f.saver.isPersisted).toBe(false);
    expect(f.saver.hasLocalChanges).toBe(false);
    expect(await f.saver.flush()).toBe(true);
    expect(await f.topics.list()).toEqual([]);
    expect(f.recovery.saveRecovery).not.toHaveBeenCalled();

    const originalCreate = f.topics.create.bind(f.topics);
    let releaseCreate!: () => void;
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
    vi.spyOn(f.topics, 'create').mockImplementationOnce(async input => {
      const created = await originalCreate(input);
      await createGate;
      return created;
    });

    const anchorA: TaskAnchor = { id: crypto.randomUUID(), from: 0, marker: 2, to: 8, parentId: null };
    f.setSnapshot('- [ ] 第一', [anchorA]);
    await vi.waitFor(() => expect(f.topics.create).toHaveBeenCalledOnce());

    // 建档等待期间继续输入，完成后必须在同一条保存链上续存到 revision 2。
    const anchorA2: TaskAnchor = { ...anchorA, to: 10 };
    f.setSnapshot('- [ ] 第一条笔', [anchorA2]);
    releaseCreate();

    await vi.waitFor(() => expect(f.saver.isPersisted).toBe(true));
    expect(await f.saver.flush()).toBe(true);

    const stored = await f.topics.read(f.id);
    expect(stored.revision).toBe(2);
    expect(stored.text).toBe('- [ ] 第一条笔');
    expect(stored.anchors).toEqual([anchorA2]);
    expect(f.onCreated).toHaveBeenCalledOnce();
    expect(f.onSaved).toHaveBeenCalledOnce();
    expect(f.drafts.size).toBe(0);
    f.saver.dispose();
  });

  it('同文换位（正文完全一致但锚点顺序互换）被识别为未保存并持久化到新版本', async () => {
    const text = '- [ ] 买牛奶\n- [ ] 买牛奶';
    const anchorA: TaskAnchor = { id: crypto.randomUUID(), from: 0, marker: 2, to: 9, parentId: null };
    const anchorB: TaskAnchor = { id: crypto.randomUUID(), from: 10, marker: 12, to: 19, parentId: null };
    const f = await createTopicFixture({ persisted: true, text, anchors: [anchorA, anchorB] });

    expect(f.saver.hasLocalChanges).toBe(false);
    const swapped: TaskAnchor[] = [
      { id: anchorB.id, from: 0, marker: 2, to: 9, parentId: null },
      { id: anchorA.id, from: 10, marker: 12, to: 19, parentId: null },
    ];
    f.setSnapshot(text, swapped);
    expect(f.saver.hasLocalChanges).toBe(true);
    expect(await f.saver.flush()).toBe(true);
    expect(f.saver.hasLocalChanges).toBe(false);

    // 重新打开全新 IndexedDB 连接，确认换位后的稳定 ID 已真实持久化。
    const reopened = new BrowserTopicPort({ dbName: f.dbName });
    openPorts.push(reopened);
    const doc = await reopened.read(f.id);
    expect(doc.revision).toBe(2);
    expect(doc.text).toBe(text);
    expect(doc.anchors.map(item => item.id)).toEqual([anchorB.id, anchorA.id]);
    f.saver.dispose();
  });

  it('仅修改元数据（改名/改图标）推进 revision 而不与未保存或并发编辑冲突、不丢失正文', async () => {
    const anchorA: TaskAnchor = { id: crypto.randomUUID(), from: 0, marker: 2, to: 8, parentId: null };
    const f = await createTopicFixture({ persisted: true, text: '- [ ] 初始', anchors: [anchorA], name: '旧名' });

    // 本地存在未落盘编辑，期间改名和换图标。
    const anchorA2: TaskAnchor = { ...anchorA, to: 10 };
    f.setSnapshot('- [ ] 初始编辑', [anchorA2]);
    expect(f.saver.hasLocalChanges).toBe(true);

    const updated = await f.saver.updateMetadata({ name: '新主题名', icon: 'emoji:📌', archived: false });
    expect(updated.revision).toBe(2);
    expect(updated.name).toBe('新主题名');
    expect(updated.icon).toBe('emoji:📌');
    // 未保存的正文编辑仍然标记 dirty，不会因为元数据推进 revision 而被误清或报冲突。
    expect(f.saver.hasLocalChanges).toBe(true);

    expect(await f.saver.flush()).toBe(true);
    const stored = await f.topics.read(f.id);
    expect(stored.revision).toBe(3);
    expect(stored.name).toBe('新主题名');
    expect(stored.icon).toBe('emoji:📌');
    expect(stored.text).toBe('- [ ] 初始编辑');
    expect(stored.anchors).toEqual([anchorA2]);
    f.saver.dispose();
  });

  it('外部重载被拒时不确认摘要和基线，后续输入保留为冲突草稿', async () => {
    const f = await createTopicFixture({ text: '旧正文' });
    const external = await f.topics.save({
      id: f.id, expectedRevision: 1, operationId: crypto.randomUUID(), text: '对方正文', anchors: [],
    });
    f.reload.mockReturnValueOnce(false);
    await f.saver.checkExternal();
    expect(f.saver.diskSnapshot.revision).toBe('1');
    expect(f.onUpdated).not.toHaveBeenCalled();
    expect(f.status).not.toHaveBeenCalled();
    f.setSnapshot('我的编辑', []);
    expect(await f.saver.flush()).toBe(false);
    expect(await f.topics.read(f.id)).toEqual(external);
    expect(f.drafts.get(f.recoveryPath)).toMatchObject({ text: '我的编辑', baseRevision: '1' });
    f.saver.dispose();
  });

  it('其他窗口仅改名时，聚焦检查和保存重试都保留本地编辑与对方名称', async () => {
    const f = await createTopicFixture({ persisted: true, text: '原文' });
    f.setSnapshot('未保存的编辑', []);
    await f.topics.update({ id: f.id, expectedRevision: 1, name: '外部名称', archived: false });
    await f.saver.checkExternal();
    expect(f.reload).not.toHaveBeenCalled();
    expect(f.onUpdated).toHaveBeenCalledWith(expect.objectContaining({ name: '外部名称' }));
    expect(f.saver.hasLocalChanges).toBe(true);
    await f.topics.update({ id: f.id, expectedRevision: 2, name: '最新名称', archived: false });
    expect(await f.saver.flush()).toBe(true);
    expect(await f.topics.read(f.id)).toMatchObject({ name: '最新名称', text: '未保存的编辑', revision: 4 });
    f.saver.dispose();
  });

  it('真实并发冲突保留双方内容与待办身份，并支持选用外部版本或保留本地版本', async () => {
    const anchorA: TaskAnchor = { id: crypto.randomUUID(), from: 0, marker: 2, to: 8, parentId: null };
    const f = await createTopicFixture({ persisted: true, text: '- [ ] 基线', anchors: [anchorA] });

    // 另一端先写入 revision 2。
    const anchorRemote: TaskAnchor = { id: anchorA.id, from: 0, marker: 2, to: 10, parentId: null };
    await f.topics.save({
      id: f.id,
      expectedRevision: 1,
      operationId: crypto.randomUUID(),
      text: '- [ ] 外部修改',
      anchors: [anchorRemote],
    });

    const anchorLocal: TaskAnchor = { id: anchorA.id, from: 0, marker: 2, to: 10, parentId: null };
    f.setSnapshot('- [ ] 本地草稿', [anchorLocal]);
    expect(await f.saver.flush()).toBe(false);

    const lastStatus = f.status.mock.calls.at(-1)?.[0];
    expect(lastStatus.kind).toBe('conflict');
    expect(lastStatus.external.text).toBe('- [ ] 外部修改');
    expect(lastStatus.external.anchors).toEqual([anchorRemote]);
    expect(f.drafts.get(f.recoveryPath)).toMatchObject({
      text: '- [ ] 本地草稿',
      anchors: [anchorLocal],
    });

    // 选用外部版本：恢复草稿仍被保护，编辑器同步切换到外部正文与锚点。
    await f.saver.acceptExternal(lastStatus.external);
    expect(f.getSnapshot().text).toBe('- [ ] 外部修改');
    expect(f.getSnapshot().anchors).toEqual([anchorRemote]);
    expect(f.saver.hasProtectedRecovery).toBe(true);
    expect(f.drafts.get(f.recoveryPath)?.text).toBe('- [ ] 本地草稿');

    // 再触发一次冲突并选择保留本地版本。
    await f.topics.save({
      id: f.id,
      expectedRevision: 2,
      operationId: crypto.randomUUID(),
      text: '- [ ] 第三版外部',
      anchors: [{ id: anchorA.id, from: 0, marker: 2, to: 11, parentId: null }],
    });
    const localOverride: TaskAnchor = { id: anchorA.id, from: 0, marker: 2, to: 11, parentId: null };
    f.setSnapshot('- [ ] 本地胜出版', [localOverride]);
    expect(await f.saver.flush()).toBe(false);
    const conflict2 = f.status.mock.calls.at(-1)?.[0];
    expect(conflict2.kind).toBe('conflict');
    expect(await f.saver.keepLocal(conflict2.external)).toBe(true);

    const finalDoc = await f.topics.read(f.id);
    expect(finalDoc.revision).toBe(4);
    expect(finalDoc.text).toBe('- [ ] 本地胜出版');
    expect(finalDoc.anchors).toEqual([localOverride]);
    f.saver.dispose();
  });

  it('保存失败重试复用同一 operationId 实现幂等，恢复草稿检测覆盖仅锚点差异', async () => {
    const text = '- [ ] 同文\n- [ ] 同文';
    const anchorA: TaskAnchor = { id: crypto.randomUUID(), from: 0, marker: 2, to: 8, parentId: null };
    const anchorB: TaskAnchor = { id: crypto.randomUUID(), from: 9, marker: 11, to: 17, parentId: null };
    const swapped: TaskAnchor[] = [
      { id: anchorB.id, from: 0, marker: 2, to: 8, parentId: null },
      { id: anchorA.id, from: 9, marker: 11, to: 17, parentId: null },
    ];
    expect(recoveryDraftDiffers(
      { path: 'topics/x.md', text, anchors: swapped, baseRevision: '1', savedAt: 1 },
      { text, anchors: [anchorA, anchorB] },
    )).toBe(true);
    expect(recoveryDraftDiffers(
      { path: 'topics/x.md', text, anchors: [anchorA, anchorB], baseRevision: '1', savedAt: 1 },
      { text, anchors: [anchorA, anchorB] },
    )).toBe(false);

    const f = await createTopicFixture({ persisted: true, text, anchors: [anchorA, anchorB] });
    const realSave = f.topics.save.bind(f.topics);
    const seenOps: string[] = [];
    vi.spyOn(f.topics, 'save')
      .mockImplementationOnce(async input => {
        seenOps.push(input.operationId);
        // 模拟写入已落库但返回前发生传输中断。
        await realSave(input);
        throw new TopicError('TOPIC_IO', '连接中断');
      })
      .mockImplementationOnce(async input => {
        seenOps.push(input.operationId);
        return realSave(input);
      });

    f.setSnapshot(text, swapped);
    expect(await f.saver.flush()).toBe(false);
    expect(await f.saver.flush()).toBe(true);
    expect(seenOps).toHaveLength(2);
    expect(seenOps[0]).toBe(seenOps[1]);
    expect((await f.topics.read(f.id)).revision).toBe(2);
    f.saver.dispose();
  });
});
