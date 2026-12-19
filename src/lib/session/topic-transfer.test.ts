import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultPreferences } from '../config-defaults';
import type { AppConfig, FilePort } from '../contracts';
import { createCanvasAssetPort } from '../canvas/assets';
import { serializeCanvasDocument } from '../canvas/model';
import { getTaskAnchors } from '../editor/task-anchors';
import { BrowserTopicPort } from '../topics';
import { topicAssets } from '../live';
import { migrateTopicCopy } from './migrate-topic';
import {
  collectLegacySources,
  createStandaloneTopicState,
  exportTopicZip,
  importMarkdownTopic,
  importZipTopic,
  reorderTopics,
  sortTopics,
  togglePinnedTopic,
  toggleTaskInState,
  topicResourcePath,
} from './topic-transfer';

function samplePng(): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  return bytes;
}

describe('主题排序、置顶与旧配置来源采集', () => {
  const a = { id: '10000000-0000-4000-8000-000000000001', name: '甲', archived: false, revision: 1 };
  const b = { id: '10000000-0000-4000-8000-000000000002', name: '乙', archived: false, revision: 1 };
  const c = { id: '10000000-0000-4000-8000-000000000003', name: '丙', archived: false, revision: 1 };

  it('置顶项始终排在未置顶项之前，组内拖动重排不跨组改变置顶状态', () => {
    const pinned = togglePinnedTopic(undefined, c.id);
    expect(pinned).toEqual([c.id]);
    expect(sortTopics([a, b, c], pinned, undefined).map(item => item.id)).toEqual([c.id, a.id, b.id]);

    const visible = sortTopics([a, b, c], pinned, undefined);
    expect(reorderTopics(visible, pinned, undefined, a.id, c.id, false)).toBeNull();

    const reordered = reorderTopics(visible, pinned, undefined, b.id, a.id, false);
    expect(reordered).not.toBeNull();
    expect(sortTopics([a, b, c], reordered!.pinnedTopicIds, reordered!.topicOrder).map(item => item.id)).toEqual([c.id, b.id, a.id]);

    const unpinned = togglePinnedTopic(reordered!.pinnedTopicIds, c.id);
    expect(unpinned).toBeUndefined();
    expect(sortTopics([a, b, c], unpinned, reordered!.topicOrder).map(item => item.id)).toEqual([b.id, a.id, c.id]);
  });

  it('按更新顺序分别排列置顶和普通主题，更新普通主题不越过置顶组', () => {
    const topics = [
      { ...a, updateOrder: 1 }, { ...b, updateOrder: 2 },
      { ...c, updateOrder: 3 }, { ...c, id: 'd', updateOrder: 4 },
    ];
    const sorted = sortTopics(topics, [a.id, b.id], [c.id, 'd'], true);
    expect(sorted.map(topic => topic.id)).toEqual([b.id, a.id, 'd', c.id]);
  });

  it('旧配置来源采集保留原项目属性、灵感路径及已导入标记，不修改原配置', () => {
    const config: AppConfig = {
      projects: [
        { id: 'old-1', name: '研发', path: 'D:\\Notes\\dev.md', icon: 'emoji:🚀', archived: false },
        { id: 'old-2', name: '旧档', path: 'D:/Notes/old.md', archived: true },
      ],
      activeProjectId: 'old-1',
      preferences: { ...defaultPreferences },
      projectViews: {},
      excludedProjectIds: ['old-1'],
      inspiration: { path: 'D:/Notes/灵感.md', active: true },
      importedLegacyKeys: ['d:/notes/old.md'],
    };
    const sources = collectLegacySources(config, '灵感');
    expect(sources).toHaveLength(3);
    expect(sources[0]).toMatchObject({ kind: 'project', name: '研发', icon: 'emoji:🚀', excluded: true, imported: false });
    expect(sources[1]).toMatchObject({ kind: 'project', name: '旧档', archived: true, imported: true });
    expect(sources[2]).toMatchObject({ kind: 'inspiration', name: '灵感', path: 'D:/Notes/灵感.md', imported: false });
  });

  it('虚拟主题路径遵循 topics/<uuid>.md 规则并保持平台分隔符一致', () => {
    expect(topicResourcePath('topics', 'abc')).toBe('topics/abc.md');
    expect(topicResourcePath('C:\\Users\\demo\\AppData\\Roaming\\app.taskrail\\topics', 'abc')).toBe(
      'C:\\Users\\demo\\AppData\\Roaming\\app.taskrail\\topics\\abc.md',
    );
  });
});

describe('旧文件含画布迁入、ZIP 往返与聚合勾选（真实 IndexedDB）', () => {
  const openPorts: BrowserTopicPort[] = [];
  const dbNames: string[] = [];

  afterEach(async () => {
    for (const port of openPorts.splice(0)) await port.close();
    for (const name of dbNames.splice(0)) {
      await new Promise<void>(resolve => {
        const req = indexedDB.deleteDatabase(name);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
    }
  });

  it('重复复制与回迁均重建待办身份，保留父子层级、归档和原件', async () => {
    const dbName = crypto.randomUUID();
    const topics = new BrowserTopicPort({ dbName });
    dbNames.push(dbName);
    openPorts.push(topics);
    const assets = createCanvasAssetPort(false);
    const text = '- [ ] 父任务\n  - [ ] 子任务\n\n# 归档\n\n- [x] 已完成';
    const anchors = [...getTaskAnchors(createStandaloneTopicState(text))];
    const original = await topics.create({ id: crypto.randomUUID(), text, name: '原件', icon: 'emoji:📝', anchors });
    const copy = (doc: typeof original) => migrateTopicCopy(doc, assets, topics, assets, 'topics', crypto.randomUUID());
    const first = await copy(original);
    const second = await copy(original);
    const returned = await copy(first);
    const all = [original, first, second, returned];
    const ids = all.flatMap(doc => doc.anchors.map(anchor => anchor.id));
    expect(new Set(ids).size).toBe(12);
    for (const doc of all) {
      expect(doc).toMatchObject({ text, name: original.name, icon: original.icon });
      expect(doc.anchors.map(anchor => anchor.parentId)).toEqual([null, doc.anchors[0].id, null]);
    }
    expect(await topics.read(original.id)).toEqual(original);
  });

  it('跨服务迁移先上传图片再发布正文，按目标主题读回校验，上传失败保留原件', async () => {
    const dbName = crypto.randomUUID();
    const target = new BrowserTopicPort({ dbName });
    openPorts.push(target);
    dbNames.push(dbName);
    const assets = createCanvasAssetPort(false);
    const sourceId = crypto.randomUUID();
    const bytes = samplePng();
    bytes[23] = 1;
    const asset = await assets.put(topicResourcePath('topics', sourceId), bytes, 'image/png');
    const json = serializeCanvasDocument({
      version: 1, id: 'board', title: '画布', elements: [], files: { image: asset },
    });
    const text = ['- [ ] 待办', '', '```canvas', json, '```'].join('\n');
    const anchors = [...getTaskAnchors(createStandaloneTopicState(text))];
    const doc = { id: sourceId, text, name: '原件', anchors, revision: 1, archived: true };
    const id = crypto.randomUUID();
    const chunks: string[] = [];
    const remote = topicAssets({ async rpc<T>(action: string, params: Record<string, unknown>) {
      expect(params.topic).toBe(id);
      expect(params.id).toBe(asset.id);
      if (action === 'put_topic_asset') {
        expect((await target.read(id)).text).toBe('');
        chunks.push(String(params.base64));
        return { nextOffset: bytes.length, asset } as T;
      }
      expect(action).toBe('read_topic_asset');
      expect((await target.read(id)).text).toBe(text);
      return { asset, base64: chunks.join('') } as T;
    } }, id, topicResourcePath('topics', id));
    const copy = await migrateTopicCopy(doc, assets, target, remote, 'topics', id);
    expect(copy.text).toBe(text);
    expect(copy.archived).toBe(true);
    expect(copy.anchors[0].id).not.toBe(anchors[0].id);
    expect(chunks).toHaveLength(1);
    await expect(migrateTopicCopy(doc, assets, target, remote, 'topics', crypto.randomUUID())).rejects.toMatchObject({ code: 'TOPIC_FORBIDDEN' });
    expect(await target.list()).toHaveLength(1);
    expect(await assets.read(topicResourcePath('topics', sourceId), asset)).toEqual(bytes);
  });

  it('旧 Markdown 迁入只读不写原文件，安全转移画布附件到共享 topics/.assets 并完整 ZIP 往返', async () => {
    const dbName = `topic-transfer-${crypto.randomUUID()}`;
    dbNames.push(dbName);
    const topics = new BrowserTopicPort({ dbName });
    openPorts.push(topics);
    const canvasAssets = createCanvasAssetPort(false);
    const sourcePath = 'legacy-dir/old-note.md';
    const png = samplePng();
    const asset = await canvasAssets.put(sourcePath, png, 'image/png');
    const canvasJson = serializeCanvasDocument({
      version: 1,
      id: 'board-1',
      title: '草图',
      elements: [{ id: 'img-1', type: 'image', fileId: asset.id, x: 0, y: 0, width: 100, height: 80 }],
      files: { [asset.id]: asset },
    });
    const sourceText = `# 旧笔记\n\n- [ ] 带画布任务\n\n\`\`\`canvas\n${canvasJson}\n\`\`\`\n`;

    const writeSpy = vi.fn();
    const files = {
      read: vi.fn(async (path: string) => {
        expect(path).toBe(sourcePath);
        return { path, text: sourceText, revision: 'r1' };
      }),
      write: writeSpy,
    } as unknown as FilePort;

    await expect(importMarkdownTopic({
      topics, files, canvasAssets, topicsDir: 'topics', name: '孤立副本', rawText: sourceText,
    })).rejects.toThrow('ZIP');
    expect(await topics.list()).toHaveLength(0);

    const imported = await importMarkdownTopic({
      topics,
      files,
      canvasAssets,
      topicsDir: 'topics',
      name: '旧笔记',
      sourcePath,
      icon: 'emoji:📝',
    });

    expect(writeSpy).not.toHaveBeenCalled();
    expect(imported.anchors).toHaveLength(1);
    const destPath = topicResourcePath('topics', imported.id);
    expect(await canvasAssets.read(destPath, asset)).toEqual(png);

    const zipBytes = await exportTopicZip({ text: imported.text, topicId: imported.id, topicsDir: 'topics', canvasAssets });
    const roundtripped = await importZipTopic({ topics, canvasAssets, topicsDir: 'topics', bytes: zipBytes, name: '导入副本' });
    expect(roundtripped.id).not.toBe(imported.id);
    expect(roundtripped.text).toBe(sourceText);
    expect(roundtripped.anchors).toHaveLength(1);
    expect(roundtripped.anchors[0].id).not.toBe(imported.anchors[0].id);
    expect(await canvasAssets.read(topicResourcePath('topics', roundtripped.id), asset)).toEqual(png);
  });

  it('原生旧文件和 ZIP 必须向各自空白目标上传，裸正文不能借共享目录获取图片', async () => {
    const dbName = crypto.randomUUID();
    const topics = new BrowserTopicPort({ dbName });
    openPorts.push(topics);
    dbNames.push(dbName);
    const canvasAssets = createCanvasAssetPort(false);
    const bytes = samplePng();
    const sourcePath = 'old/legacy.md';
    const asset = await canvasAssets.put(sourcePath, bytes, 'image/png');
    const canvas = serializeCanvasDocument({ version: 1, id: 'old', title: '', elements: [], files: { image: asset } });
    const text = ['```canvas', canvas, '```'].join('\n');
    const files = { read: async (path: string) => ({ path, text, revision: '1' }) };
    const uploads: string[] = [];
    const options = {
      topics, canvasAssets, topicsDir: 'native', files, name: '导入',
      assetsFor: (id: string) => topicAssets({ async rpc<T>(action: string, params: Record<string, unknown>) {
        expect(action).toBe('put_topic_asset');
        expect(params.topic).toBe(id);
        expect((await topics.read(id)).text).toBe('');
        const uploaded = Uint8Array.from(atob(String(params.base64)), c => c.charCodeAt(0));
        expect(uploaded).toEqual(bytes);
        uploads.push(id);
        const saved = await canvasAssets.put(topicResourcePath('native', id), uploaded, 'image/png');
        return { nextOffset: bytes.length, asset: saved } as T;
      } }, id, topicResourcePath('native', id)),
    };
    const legacy = await importMarkdownTopic({ ...options, sourcePath, archived: true });
    expect(legacy.archived).toBe(true);
    const zip = await exportTopicZip({ ...options, text, topicId: legacy.id });
    const copy = await importZipTopic({ ...options, bytes: zip });
    expect(copy.text).toBe(text);
    expect(uploads).toEqual([legacy.id, copy.id]);
    await expect(importMarkdownTopic({ ...options, rawText: text })).rejects.toThrow('ZIP');
    await expect(importMarkdownTopic({ ...options, sourcePath: 'native/forged.md' })).rejects.toThrow('ZIP');
    const failed = { ...options, assetsFor: () => ({ ...canvasAssets, put: async () => { throw new Error('上传失败'); } }) };
    await expect(importZipTopic({ ...failed, bytes: zip })).rejects.toThrow('上传失败');
    expect(await topics.list()).toHaveLength(2);
  });

  it('独立状态勾选聚合待办遵守父子整组确认规则并保持待办 UUID 稳定', () => {
    const text = '- [ ] 父任务\n  - [ ] 子任务\n- [ ] 独立任务\n';
    const baseState = createStandaloneTopicState(text);
    const [parentAnchor, childAnchor, siblingAnchor] = getTaskAnchors(baseState);
    expect(childAnchor.parentId).toBe(parentAnchor.id);

    expect(() => toggleTaskInState(baseState, parentAnchor.from, false)).toThrow('TASK_GROUP_REQUIRED');

    const afterSibling = toggleTaskInState(baseState, siblingAnchor.from, false);
    expect(afterSibling.text).toContain('# 归档');
    expect(afterSibling.text).toContain('- [x] 独立任务');
    expect(afterSibling.anchors.map(anchor => anchor.id)).toEqual([parentAnchor.id, childAnchor.id, siblingAnchor.id]);

    const afterGroup = toggleTaskInState(afterSibling.state, parentAnchor.from, true);
    expect(afterGroup.anchors.map(anchor => anchor.id)).toEqual([parentAnchor.id, childAnchor.id, siblingAnchor.id]);
    expect(afterGroup.anchors[1].parentId).toBe(parentAnchor.id);
  });
});
