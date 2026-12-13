import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserTopicPort,
  createTopicPort,
  topicErrorCode,
  type TaskAnchor,
} from './index';

const TOPIC_1 = '10000000-0000-4000-8000-000000000001';
const TOPIC_2 = '10000000-0000-4000-8000-000000000002';
const ANCHOR_A = '20000000-0000-4000-8000-000000000001';
const ANCHOR_B = '20000000-0000-4000-8000-000000000002';
const ANCHOR_C = '20000000-0000-4000-8000-000000000003';
const OP_1 = '30000000-0000-4000-8000-000000000001';
const OP_2 = '30000000-0000-4000-8000-000000000002';
const OP_3 = '30000000-0000-4000-8000-000000000003';

const local = { setItem: vi.fn(), getItem: vi.fn(), removeItem: vi.fn() };
let testSeq = 0;
let activeDbName = '';
let openPorts: BrowserTopicPort[] = [];

function createIsolatedPort(dbName = activeDbName): BrowserTopicPort {
  const port = new BrowserTopicPort({ dbName });
  openPorts.push(port);
  return port;
}

async function deleteDatabase(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => resolve();
  });
}

beforeEach(() => {
  testSeq += 1;
  activeDbName = `taskrail-topics-test-${testSeq}`;
  openPorts = [];
  local.setItem.mockClear();
  local.getItem.mockClear();
  local.removeItem.mockClear();
  vi.stubGlobal('localStorage', local);
});

afterEach(async () => {
  for (const port of openPorts) {
    await port.close();
  }
  openPorts = [];
  vi.restoreAllMocks();
  await deleteDatabase(activeDbName);
});

describe('BrowserTopicPort', () => {
  it('重开后完整恢复主题，列表仅读取 summaries 且不写入 localStorage', async () => {
    expect(createTopicPort(false)).toBeInstanceOf(BrowserTopicPort);

    const text = '- [ ] 顶层任务\n  - [ ] 子任务';
    const anchors: readonly TaskAnchor[] = Object.freeze([
      Object.freeze({ id: ANCHOR_A, from: 0, marker: 2, to: 10, parentId: null }),
      Object.freeze({ id: ANCHOR_B, from: 11, marker: 15, to: 22, parentId: ANCHOR_A }),
    ]);

    const firstPort = createIsolatedPort();
    const created = await firstPort.create({
      id: TOPIC_1,
      name: '研发主题',
      icon: 'emoji:🚀',
      text,
      anchors,
    });
    expect(created).toEqual({
      id: TOPIC_1,
      name: '研发主题',
      icon: 'emoji:🚀',
      archived: false,
      revision: 1,
      text,
      anchors: [
        { id: ANCHOR_A, from: 0, marker: 2, to: 10, parentId: null },
        { id: ANCHOR_B, from: 11, marker: 15, to: 22, parentId: ANCHOR_A },
      ],
    });
    await firstPort.close();

    // 重新实例化端口模拟页面刷新重开，并核验 list() 事务只访问 summaries 存储。
    const reopened = createIsolatedPort();
    const transactionSpy = vi.spyOn(IDBDatabase.prototype, 'transaction');
    const summaries = await reopened.list();

    expect(summaries).toEqual([
      { id: TOPIC_1, name: '研发主题', icon: 'emoji:🚀', archived: false, revision: 1 },
    ]);
    expect('text' in summaries[0]).toBe(false);
    expect('anchors' in summaries[0]).toBe(false);
    expect(transactionSpy).toHaveBeenCalledWith(['summaries'], 'readonly');

    const loaded = await reopened.read(TOPIC_1);
    expect(loaded).toEqual(created);
    expect(local.setItem).not.toHaveBeenCalled();
  });

  it('版本冲突拒绝覆盖且并发保存保持原子性', async () => {
    const port = createIsolatedPort();
    await port.create({
      id: TOPIC_1,
      name: '版本测试',
      text: '- [ ] 初始内容',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 10, parentId: null }],
    });

    const saved = await port.save({
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: OP_1,
      text: '- [ ] 最新内容',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 10, parentId: null }],
    });
    expect(saved.revision).toBe(2);

    await expect(port.save({
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: OP_2,
      text: '- [ ] 过期写入',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 10, parentId: null }],
    })).rejects.toMatchObject({ code: 'TOPIC_CONFLICT' });

    await expect(port.update({
      id: TOPIC_1,
      expectedRevision: 1,
      name: '过期改名',
      archived: true,
    })).rejects.toMatchObject({ code: 'TOPIC_CONFLICT' });

    await expect(port.remove(TOPIC_1, 1)).rejects.toMatchObject({ code: 'TOPIC_CONFLICT' });

    // 同一基线并发发起两个不同操作：只能成功一个，另一个报 TOPIC_CONFLICT。
    const [first, second] = await Promise.allSettled([
      port.save({
        id: TOPIC_1,
        expectedRevision: 2,
        operationId: OP_2,
        text: '- [ ] 并发写入 A',
        anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 12, parentId: null }],
      }),
      port.save({
        id: TOPIC_1,
        expectedRevision: 2,
        operationId: OP_3,
        text: '- [ ] 并发写入 B',
        anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 12, parentId: null }],
      }),
    ]);

    const fulfilled = [first, second].filter(item => item.status === 'fulfilled');
    const rejected = [first, second].filter(item => item.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(topicErrorCode(rejected[0].reason)).toBe('TOPIC_CONFLICT');

    const latest = await port.read(TOPIC_1);
    expect(latest.revision).toBe(3);
    expect(latest.text).toBe(fulfilled[0].value.text);
  });

  it('重复 save 幂等返回且不覆盖新版本，非法复用 operationId 或重复 create 报错', async () => {
    const port = createIsolatedPort();
    await port.create({
      id: TOPIC_1,
      name: '幂等主题',
      text: '- [ ] v1',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 8, parentId: null }],
    });

    await expect(port.create({
      id: TOPIC_1,
      name: '重复创建',
      text: '覆盖尝试',
      anchors: [],
    })).rejects.toMatchObject({ code: 'TOPIC_EXISTS' });

    const firstInput = {
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: OP_1,
      text: '- [ ] v2',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 8, parentId: null }],
    };

    const [a, b] = await Promise.all([port.save(firstInput), port.save(firstInput)]);
    expect(a).toEqual(b);
    expect(a.revision).toBe(2);

    const third = await port.save({
      id: TOPIC_1,
      expectedRevision: 2,
      operationId: OP_2,
      text: '- [ ] v3',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 8, parentId: null }],
    });
    expect(third.revision).toBe(3);

    // 即使主题已推进到 revision 3，重放 OP_1 仍幂等返回 revision 2 结果，绝不回滚最新正文。
    const replayed = await port.save(firstInput);
    expect(replayed).toEqual(a);
    expect((await port.read(TOPIC_1)).revision).toBe(3);
    expect((await port.read(TOPIC_1)).text).toBe('- [ ] v3');

    // 同一 operationId 夹带不同正文必须拒绝。
    await expect(port.save({
      ...firstInput,
      text: '- [ ] 被篡改',
    })).rejects.toMatchObject({ code: 'TOPIC_INVALID' });
  });

  it('同文换位使版本号递增并持久化新的任务身份顺序', async () => {
    const port = createIsolatedPort();
    const identicalText = '- [ ] 买牛奶\n- [ ] 买牛奶';
    const initialAnchors: TaskAnchor[] = [
      { id: ANCHOR_A, from: 0, marker: 2, to: 9, parentId: null },
      { id: ANCHOR_B, from: 10, marker: 12, to: 19, parentId: null },
    ];
    const swappedAnchors: TaskAnchor[] = [
      { id: ANCHOR_B, from: 0, marker: 2, to: 9, parentId: null },
      { id: ANCHOR_A, from: 10, marker: 12, to: 19, parentId: null },
    ];

    const created = await port.create({
      id: TOPIC_1,
      name: '购物清单',
      text: identicalText,
      anchors: initialAnchors,
    });
    expect(created.revision).toBe(1);

    const swapped = await port.save({
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: OP_1,
      text: identicalText,
      anchors: swappedAnchors,
    });
    expect(swapped.revision).toBe(2);
    expect(swapped.text).toBe(identicalText);
    expect(swapped.anchors.map(anchor => anchor.id)).toEqual([ANCHOR_B, ANCHOR_A]);

    // 复用同一 operationId 但锚点顺序不同应被识别为负载不一致。
    await expect(port.save({
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: OP_1,
      text: identicalText,
      anchors: initialAnchors,
    })).rejects.toMatchObject({ code: 'TOPIC_INVALID' });

    await port.close();
    const reopened = createIsolatedPort();
    const restored = await reopened.read(TOPIC_1);
    expect(restored.revision).toBe(2);
    expect(restored.anchors).toEqual(swappedAnchors);
  });

  it('支持元数据更新、删除清理操作日志与边界输入校验', async () => {
    const port = createIsolatedPort();
    await port.create({
      id: TOPIC_1,
      name: '原名',
      icon: 'lucide:book',
      text: '- [ ] 项',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 7, parentId: null }],
    });

    // 省略 icon 保留既有图标；传 null 清除图标。
    const renamed = await port.update({
      id: TOPIC_1,
      expectedRevision: 1,
      name: '新名',
      archived: false,
    });
    expect(renamed).toEqual({
      id: TOPIC_1,
      name: '新名',
      icon: 'lucide:book',
      archived: false,
      revision: 2,
    });

    const cleared = await port.update({
      id: TOPIC_1,
      expectedRevision: 2,
      name: '已归档',
      icon: null,
      archived: true,
    });
    expect(cleared).toEqual({
      id: TOPIC_1,
      name: '已归档',
      archived: true,
      revision: 3,
    });
    expect('icon' in cleared).toBe(false);

    // 写一条操作日志后删除，验证删除同步清理摘要、正文与操作日志。
    const saved = await port.save({
      id: TOPIC_1,
      expectedRevision: 3,
      operationId: OP_1,
      text: '- [ ] 更新',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 8, parentId: null }],
    });
    expect(saved.revision).toBe(4);

    await port.remove(TOPIC_1, 4);
    expect(await port.list()).toEqual([]);
    await expect(port.read(TOPIC_1)).rejects.toMatchObject({ code: 'TOPIC_NOT_FOUND' });
    await expect(port.remove(TOPIC_1, 4)).rejects.toMatchObject({ code: 'TOPIC_NOT_FOUND' });

    // 删除后同 ID 与同 operationId 可重新创建并保存，无旧操作日志残留。
    await port.create({ id: TOPIC_1, name: '重建', text: '新正文', anchors: [] });
    const resaved = await port.save({
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: OP_1,
      text: '二次正文',
      anchors: [],
    });
    expect(resaved.revision).toBe(2);
    expect(resaved.text).toBe('二次正文');

    // 边界非法输入返回 TOPIC_INVALID。
    await expect(port.read('not-a-uuid')).rejects.toMatchObject({ code: 'TOPIC_INVALID' });
    await expect(port.create({
      id: TOPIC_2,
      name: '   ',
      text: '',
      anchors: [],
    })).rejects.toMatchObject({ code: 'TOPIC_INVALID' });
    await expect(port.create({
      id: TOPIC_2,
      name: '锚点越界',
      text: '- [ ] 短',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 99, parentId: null }],
    })).rejects.toMatchObject({ code: 'TOPIC_INVALID' });
    await expect(port.create({
      id: TOPIC_2,
      name: '父级缺失',
      text: '- [ ] 项',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 7, parentId: ANCHOR_C }],
    })).rejects.toMatchObject({ code: 'TOPIC_INVALID' });
  });
});
