import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserTopicPort,
  createTopicPort,
  isTopicError,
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

const LEZER_FIXTURES: readonly {
  id: string;
  name: string;
  text: string;
  anchors: readonly TaskAnchor[];
}[] = [
  {
    id: 'e880a381-77e8-46dc-92a5-2cd7f879b70d',
    name: 'twins',
    text: '# 标题🎶\n\n- [ ] 核对账单\n- [ ] 核对账单',
    anchors: [
      { id: '1a56d114-71f4-46c7-a9dc-6addee824b0a', from: 8, marker: 10, to: 18, parentId: null },
      { id: '64b0317f-49e7-4de4-997d-06c9d6bc1628', from: 19, marker: 21, to: 29, parentId: null },
    ],
  },
  {
    id: '86829535-ca85-4ade-9070-be46ff77de17',
    name: 'bridge',
    text: '- [ ] 父\n  - 普通条目\n    - [x] 子任务\n\n      说明\n\n- [ ] 下一条',
    anchors: [
      { id: '9e85c0d7-19dd-48fc-9ee1-06af0a0cab0e', from: 0, marker: 2, to: 40, parentId: null },
      { id: '37a25c81-d683-4d70-9fd6-f23117a56701', from: 21, marker: 23, to: 40, parentId: '9e85c0d7-19dd-48fc-9ee1-06af0a0cab0e' },
      { id: 'dd9bf802-dadb-49fd-ae5b-b2f4ae6de427', from: 42, marker: 44, to: 51, parentId: null },
    ],
  },
  {
    id: 'e9c8d30c-381f-4286-b780-b9017c8070dd',
    name: 'quote',
    text: '> - [ ] 引用\n>   - [x] 测试\n',
    anchors: [
      { id: 'a9c37233-d376-4595-af9a-6f10930a39f4', from: 2, marker: 4, to: 23, parentId: null },
      { id: '80365b72-616f-42b3-b500-ec890535ae26', from: 15, marker: 17, to: 23, parentId: 'a9c37233-d376-4595-af9a-6f10930a39f4' },
    ],
  },
  {
    id: '56349cdb-bb41-4ebe-bd74-e63ff16a8c88',
    name: 'list',
    text: '1. [ ] 甲\n   1. [ ] 乙\n2. [x] 丙\n',
    anchors: [
      { id: '3aeef7a6-52c4-4e3a-b45f-d0202ba3c4d2', from: 0, marker: 3, to: 20, parentId: null },
      { id: '7d95fc51-a669-4c97-8899-27c55abcafc2', from: 12, marker: 15, to: 20, parentId: '3aeef7a6-52c4-4e3a-b45f-d0202ba3c4d2' },
      { id: '1aa74dcf-1aa6-4b86-b72a-c551d343f00b', from: 21, marker: 24, to: 29, parentId: null },
    ],
  },
  {
    id: '8d19323c-0353-49a0-9ac5-fcbfd019ef8f',
    name: 'math',
    text: '$$\n- [ ] 屏蔽\n$$\n\n- [ ] 公式 $a+b$\n',
    anchors: [
      { id: '42576389-8e9a-4a2e-8a57-77a542ed7e05', from: 16, marker: 18, to: 30, parentId: null },
    ],
  },
  {
    id: '9db02c97-7fda-48ed-b540-8edb8aad04c5',
    name: 'code',
    text: '~~~md\n- [ ] 伪条目\n~~~\n\n- [ ] 示例\n\n  ```md\n  - [ ] 伪条目\n  ```\n',
    anchors: [
      { id: 'b3ea0577-000c-4c98-b52e-ba931fadb6eb', from: 21, marker: 23, to: 56, parentId: null },
    ],
  },
  {
    id: 'a92ea7fe-b650-4174-8ab6-bfab85cc8bde',
    name: 'archive',
    text: '## 标题\n\n- [ ] 甲\n\n# 归档\n<!-- taskrail:archive -->\n\n## 标题\n\n- [x] 归档\n',
    anchors: [
      { id: '429e2ff2-b87f-4210-a026-489396461a6a', from: 7, marker: 9, to: 14, parentId: null },
      { id: 'c1213ec2-e389-45ae-87f1-cade52fc243d', from: 55, marker: 57, to: 63, parentId: null },
    ],
  },
  {
    id: 'cc26fef5-71bd-416a-9e03-0f011763ce32',
    name: 'ime',
    text: '🎵\n\n* [ ] 🌏\n\n  有空行\n  + [X] 子项🌏\n',
    anchors: [
      { id: '578b0989-aaa2-49fd-8f7d-fc19163a315c', from: 4, marker: 6, to: 32, parentId: null },
      { id: '517108c8-337b-4ee0-a1c0-82e2b534621e', from: 22, marker: 24, to: 32, parentId: '578b0989-aaa2-49fd-8f7d-fc19163a315c' },
    ],
  },
  {
    id: 'd7e58c63-b497-41f5-ae3b-1a9186e2bf86',
    name: 'typing',
    text: '- [ ]\n- [ ] \n- [X] 无正文\n',
    anchors: [
      { id: '1cf369e6-6194-48e4-9104-b4339dc2a11d', from: 6, marker: 8, to: 12, parentId: null },
      { id: 'a1aee8a3-23cf-415a-b90a-952f3c202e21', from: 13, marker: 15, to: 22, parentId: null },
    ],
  },
];

function opId(index: number): string {
  return `30000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

async function readAllOperations(dbName = activeDbName): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(dbName, 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(['operations'], 'readonly');
      const req = tx.objectStore('operations').getAll();
      req.onerror = () => {
        db.close();
        reject(req.error);
      };
      req.onsuccess = () => {
        const rows = req.result as Record<string, unknown>[];
        db.close();
        resolve(rows);
      };
    };
  });
}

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
      Object.freeze({ id: ANCHOR_A, from: 0, marker: 2, to: 22, parentId: null }),
      Object.freeze({ id: ANCHOR_B, from: 13, marker: 15, to: 22, parentId: ANCHOR_A }),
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
        { id: ANCHOR_A, from: 0, marker: 2, to: 22, parentId: null },
        { id: ANCHOR_B, from: 13, marker: 15, to: 22, parentId: ANCHOR_A },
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

  it('操作日志仅存固定大小凭证且跨改名与高频保存仍保持幂等重建', async () => {
    const port = createIsolatedPort();
    const paragraph = '长文档正文段落内容。'.repeat(200);
    const makeDoc = (step: number): { text: string; anchors: TaskAnchor[] } => {
      const prefix = `# 第 ${step} 轮\n\n${paragraph}\n\n`;
      const anchors: TaskAnchor[] = [];
      let text = prefix;
      for (let i = 0; i < 40; i += 1) {
        const line = `- [ ] 待办 ${step}-${i}\n`;
        const from = text.length;
        anchors.push({
          id: `20000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
          from,
          marker: from + 2,
          to: from + line.length - 1,
          parentId: null,
        });
        text += line;
      }
      return { text, anchors };
    };

    const initial = makeDoc(0);
    await port.create({
      id: TOPIC_1,
      name: '长文档',
      icon: 'lucide:file-text',
      text: initial.text,
      anchors: initial.anchors,
    });

    const firstPayload = makeDoc(1);
    const firstSaved = await port.save({
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: opId(1),
      text: firstPayload.text,
      anchors: firstPayload.anchors,
    });
    expect(firstSaved.revision).toBe(2);

    await port.update({
      id: TOPIC_1,
      expectedRevision: 2,
      name: '长文档（已重命名）',
      icon: null,
      archived: true,
    });

    let currentRevision = 3;
    for (let step = 2; step <= 20; step += 1) {
      const next = makeDoc(step);
      const saved = await port.save({
        id: TOPIC_1,
        expectedRevision: currentRevision,
        operationId: opId(step),
        text: next.text,
        anchors: next.anchors,
      });
      currentRevision = saved.revision;
    }

    const operations = await readAllOperations();
    expect(operations).toHaveLength(20);
    const totalOperationsBytes = new TextEncoder().encode(JSON.stringify(operations)).byteLength;
    const singleDocBytes = new TextEncoder().encode(JSON.stringify(firstPayload)).byteLength;
    for (const row of operations) {
      expect('result' in row).toBe(false);
      expect('text' in row).toBe(false);
      expect('anchors' in row).toBe(false);
      expect(row.payloadDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(new TextEncoder().encode(JSON.stringify(row)).byteLength).toBeLessThan(512);
    }
    expect(totalOperationsBytes).toBeLessThan(singleDocBytes);

    await port.close();
    const reopened = createIsolatedPort();
    const replayed = await reopened.save({
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: opId(1),
      text: firstPayload.text,
      anchors: firstPayload.anchors,
    });
    expect(replayed).toEqual(firstSaved);

    await expect(reopened.save({
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: opId(1),
      text: `${firstPayload.text} `,
      anchors: firstPayload.anchors,
    })).rejects.toMatchObject({ code: 'TOPIC_INVALID' });

    await expect(reopened.save({
      id: TOPIC_1,
      expectedRevision: 2,
      operationId: opId(1),
      text: firstPayload.text,
      anchors: firstPayload.anchors,
    })).rejects.toMatchObject({ code: 'TOPIC_INVALID' });

    const latest = await reopened.read(TOPIC_1);
    expect(latest.revision).toBe(currentRevision);
    expect(latest.name).toBe('长文档（已重命名）');
    expect(latest.archived).toBe(true);
    expect('icon' in latest).toBe(false);
  });

  it('在开启 IndexedDB 事务前完成异步摘要计算', async () => {
    const port = createIsolatedPort();
    await port.create({
      id: TOPIC_1,
      name: '事务顺序',
      text: '- [ ] 初始',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 8, parentId: null }],
    });

    const events: string[] = [];
    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
      events.push('digest:start');
      await new Promise(resolve => setTimeout(resolve, 15));
      const digest = await originalDigest(algorithm, data);
      events.push('digest:end');
      return digest;
    });
    const originalTx = IDBDatabase.prototype.transaction;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (this: IDBDatabase, storeNames, mode, options) {
      events.push(`tx:${String(mode)}`);
      return originalTx.call(this, storeNames, mode, options);
    });

    const saved = await port.save({
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: OP_1,
      text: '- [x] 完成',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 8, parentId: null }],
    });
    expect(saved.revision).toBe(2);
    expect(events).toEqual(['digest:start', 'digest:end', 'tx:readwrite']);
  });

  it('接受全部 9 组真实 Lezer 夹具并拒绝非法标记、代理对截断与错误父子包含', async () => {
    const port = createIsolatedPort();

    for (const fixture of LEZER_FIXTURES) {
      const created = await port.create({
        id: fixture.id,
        name: fixture.name,
        text: fixture.text,
        anchors: fixture.anchors,
      });
      expect(created.anchors).toEqual(fixture.anchors);

      const saved = await port.save({
        id: fixture.id,
        expectedRevision: 1,
        operationId: OP_1,
        text: fixture.text,
        anchors: fixture.anchors,
      });
      expect(saved).toEqual({ ...created, revision: 2 });
      expect(await port.read(fixture.id)).toEqual(saved);
    }

    const invalidCases: readonly { name: string; text: string; anchors: TaskAnchor[] }[] = [
      {
        name: '非标准复选标记',
        text: '- [-] 项',
        anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 7, parentId: null }],
      },
      {
        name: 'marker 长度不足 3',
        text: '- [ ] 项',
        anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 4, parentId: null }],
      },
      {
        name: '非 BMP 字符按码点偏移导致 marker 错位',
        text: '# 标题🎶\n\n- [ ] 核对账单',
        anchors: [{ id: ANCHOR_A, from: 7, marker: 9, to: 17, parentId: null }],
      },
      {
        name: 'from 落在代理对中间',
        text: '🎵- [ ] 项',
        anchors: [{ id: ANCHOR_A, from: 1, marker: 4, to: 9, parentId: null }],
      },
      {
        name: 'to 落在代理对中间',
        text: '🎵\n\n* [ ] 🌏\n\n  有空行\n  + [X] 子项🌏\n',
        anchors: [
          { id: ANCHOR_A, from: 4, marker: 6, to: 32, parentId: null },
          { id: ANCHOR_B, from: 22, marker: 24, to: 31, parentId: ANCHOR_A },
        ],
      },
      {
        name: '子锚点落在父区间之外',
        text: '- [ ] 顶层任务\n  - [ ] 子任务',
        anchors: [
          { id: ANCHOR_A, from: 0, marker: 2, to: 10, parentId: null },
          { id: ANCHOR_B, from: 13, marker: 15, to: 22, parentId: ANCHOR_A },
        ],
      },
      {
        name: '子锚点右边界超出父区间',
        text: '- [ ] 父\n  - [ ] 子\n- [ ] 尾',
        anchors: [
          { id: ANCHOR_A, from: 0, marker: 2, to: 15, parentId: null },
          { id: ANCHOR_B, from: 10, marker: 12, to: 17, parentId: ANCHOR_A },
        ],
      },
      {
        name: '子锚点侵入父级 marker',
        text: '- [ ] [ ] 子',
        anchors: [
          { id: ANCHOR_A, from: 0, marker: 2, to: 11, parentId: null },
          { id: ANCHOR_B, from: 4, marker: 6, to: 11, parentId: ANCHOR_A },
        ],
      },
      {
        name: '父区间内嵌套锚点漏填 parentId',
        text: '- [ ] 顶层任务\n  - [ ] 子任务',
        anchors: [
          { id: ANCHOR_A, from: 0, marker: 2, to: 22, parentId: null },
          { id: ANCHOR_B, from: 13, marker: 15, to: 22, parentId: null },
        ],
      },
      {
        name: '孙锚点跳过最近待办祖先',
        text: '- [ ] 祖\n  - [ ] 父\n    - [ ] 孙',
        anchors: [
          { id: ANCHOR_A, from: 0, marker: 2, to: 30, parentId: null },
          { id: ANCHOR_B, from: 10, marker: 12, to: 30, parentId: ANCHOR_A },
          { id: ANCHOR_C, from: 22, marker: 24, to: 30, parentId: ANCHOR_A },
        ],
      },
    ];

    for (const item of invalidCases) {
      await expect(port.create({
        id: TOPIC_2,
        name: item.name,
        text: item.text,
        anchors: item.anchors,
      })).rejects.toMatchObject({ code: 'TOPIC_INVALID' });
    }
  });

  it('写入、事务开启、建库与摘要失败均归一为 TOPIC_IO 且保持回滚原子性', async () => {
    const port = createIsolatedPort();
    await port.create({
      id: TOPIC_1,
      name: '异常测试',
      text: '- [ ] 初始',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 8, parentId: null }],
    });

    const originalPut = IDBObjectStore.prototype.put;
    const syncQuota = new DOMException('Quota exceeded', 'QuotaExceededError');
    const syncPutSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === 'bodies') throw syncQuota;
      return originalPut.call(this, value, key);
    });

    const syncError = await port.save({
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: OP_1,
      text: '- [ ] 同步写入失败',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 12, parentId: null }],
    }).catch((error: unknown) => error);
    syncPutSpy.mockRestore();

    expect(isTopicError(syncError)).toBe(true);
    expect(syncError).toMatchObject({ code: 'TOPIC_IO', message: 'Quota exceeded', cause: syncQuota });
    expect((await port.read(TOPIC_1)).revision).toBe(1);
    expect((await port.read(TOPIC_1)).text).toBe('- [ ] 初始');

    const originalAdd = IDBObjectStore.prototype.add;
    const asyncAddSpy = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === 'operations') {
        originalAdd.call(this, value, key);
        return originalAdd.call(this, value, key);
      }
      return originalAdd.call(this, value, key);
    });

    const asyncError = await port.save({
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: OP_2,
      text: '- [ ] 异步写入失败',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 12, parentId: null }],
    }).catch((error: unknown) => error);
    asyncAddSpy.mockRestore();

    expect(isTopicError(asyncError)).toBe(true);
    expect(asyncError).toMatchObject({ code: 'TOPIC_IO' });
    expect((asyncError as Error).cause).toMatchObject({ name: 'ConstraintError' });
    expect((asyncError as Error).message).toBe(((asyncError as Error).cause as { message: string }).message);
    expect((await port.read(TOPIC_1)).revision).toBe(1);
    expect(await readAllOperations()).toEqual([]);

    const digestSpy = vi.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('digest unavailable'));
    await expect(port.save({
      id: TOPIC_1,
      expectedRevision: 1,
      operationId: OP_3,
      text: '- [ ] 摘要失败',
      anchors: [{ id: ANCHOR_A, from: 0, marker: 2, to: 10, parentId: null }],
    })).rejects.toMatchObject({ code: 'TOPIC_IO', message: 'digest unavailable' });
    digestSpy.mockRestore();

    const txSpy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(() => {
      throw new DOMException('Connection closing', 'InvalidStateError');
    });
    await expect(port.list()).rejects.toMatchObject({ code: 'TOPIC_IO', message: 'Connection closing' });
    txSpy.mockRestore();

    let openAttempts = 0;
    const flakyFactory = {
      open(name: string, version?: number) {
        openAttempts += 1;
        if (openAttempts === 1) throw new DOMException('Storage denied', 'SecurityError');
        return indexedDB.open(name, version);
      },
    } as unknown as IDBFactory;
    const flakyPort = new BrowserTopicPort({ dbName: activeDbName, indexedDB: flakyFactory });
    openPorts.push(flakyPort);

    await expect(flakyPort.list()).rejects.toMatchObject({ code: 'TOPIC_IO', message: 'Storage denied' });
    expect(await flakyPort.list()).toHaveLength(1);
  });
});
