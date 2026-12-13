/**
 * 文件职责：在浏览器预览环境中通过 IndexedDB 实现同形 TopicPort。
 * 定义范围：摘要/正文/操作日志分表存储、原子版本冲突校验与幂等保存；不写入 localStorage。
 */
import { TopicError } from './errors';
import type {
  CreateTopicInput,
  SaveTopicInput,
  TaskAnchor,
  TopicDocument,
  TopicPort,
  TopicSummary,
  UpdateTopicInput,
} from './types';

const DEFAULT_DB_NAME = 'taskrail-topics';
const DB_VERSION = 1;
const STORE_SUMMARIES = 'summaries';
const STORE_BODIES = 'bodies';
const STORE_OPERATIONS = 'operations';
const INDEX_OPERATIONS_BY_TOPIC = 'by_topic';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BrowserTopicPortOptions {
  /** 自定义 IndexedDB 库名；缺省为 taskrail-topics。 */
  dbName?: string;
  /** 注入自定义 IDBFactory；缺省使用全局 indexedDB。 */
  indexedDB?: IDBFactory;
}

interface StoredSummary {
  id: string;
  name: string;
  icon?: string;
  archived: boolean;
  revision: number;
  createdOrder: number;
}

interface StoredBody {
  id: string;
  text: string;
  anchors: TaskAnchor[];
}

interface StoredOperation {
  topicId: string;
  operationId: string;
  expectedRevision: number;
  result: TopicDocument;
}

function invalid(message: string): TopicError {
  return new TopicError('TOPIC_INVALID', message);
}

function assertUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw invalid(`${field} 必须是合法 UUID。`);
  }
  return value;
}

function assertTopicName(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalid('主题名称不能为空。');
  }
  return value;
}

function assertExpectedRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalid('expectedRevision 必须是非负安全整数。');
  }
  return value;
}

function assertOptionalIcon(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalid('图标不能为空白字符串。');
  }
  return value;
}

function assertUpdateIcon(value: unknown): string | null | undefined {
  if (value === null) return null;
  return assertOptionalIcon(value);
}

function validateAndCloneAnchors(anchors: readonly TaskAnchor[], textLength: number): TaskAnchor[] {
  if (!Array.isArray(anchors)) throw invalid('anchors 必须是数组。');
  const seen = new Set<string>();
  const cloned: TaskAnchor[] = [];
  let previousFrom = -1;

  for (const anchor of anchors) {
    if (typeof anchor !== 'object' || anchor === null) throw invalid('任务锚点格式无效。');
    const id = assertUuid(anchor.id, 'anchor.id');
    if (seen.has(id)) throw invalid(`任务锚点 ID 重复：${id}`);

    const { from, marker, to, parentId } = anchor;
    if (
      typeof from !== 'number' || !Number.isSafeInteger(from)
      || typeof marker !== 'number' || !Number.isSafeInteger(marker)
      || typeof to !== 'number' || !Number.isSafeInteger(to)
      || from < 0 || from > marker || marker >= to || to > textLength
    ) {
      throw invalid(`任务锚点范围无效：${id}`);
    }
    if (from <= previousFrom) {
      throw invalid('任务锚点必须按正文顺序严格递增。');
    }
    if (parentId !== null) {
      assertUuid(parentId, 'anchor.parentId');
      if (!seen.has(parentId)) {
        throw invalid(`任务锚点父级不存在或顺序非法：${parentId}`);
      }
    }

    seen.add(id);
    previousFrom = from;
    cloned.push({ id, from, marker, to, parentId });
  }
  return cloned;
}

function cloneAnchors(anchors: readonly TaskAnchor[]): TaskAnchor[] {
  return anchors.map(anchor => ({
    id: anchor.id,
    from: anchor.from,
    marker: anchor.marker,
    to: anchor.to,
    parentId: anchor.parentId,
  }));
}

function anchorsEqual(left: readonly TaskAnchor[], right: readonly TaskAnchor[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (
      a.id !== b.id
      || a.from !== b.from
      || a.marker !== b.marker
      || a.to !== b.to
      || a.parentId !== b.parentId
    ) {
      return false;
    }
  }
  return true;
}

function toTopicSummary(record: StoredSummary): TopicSummary {
  const summary: TopicSummary = {
    id: record.id,
    name: record.name,
    archived: record.archived,
    revision: record.revision,
  };
  if (record.icon !== undefined) summary.icon = record.icon;
  return summary;
}

function toTopicDocument(summary: StoredSummary, body: StoredBody): TopicDocument {
  return {
    ...toTopicSummary(summary),
    text: body.text,
    anchors: cloneAnchors(body.anchors),
  };
}

function cloneDocument(doc: TopicDocument): TopicDocument {
  const copy: TopicDocument = {
    id: doc.id,
    name: doc.name,
    archived: doc.archived,
    revision: doc.revision,
    text: doc.text,
    anchors: cloneAnchors(doc.anchors),
  };
  if (doc.icon !== undefined) copy.icon = doc.icon;
  return copy;
}

/**
 * 接口职责：提供与原生数据库同形的浏览器预览持久化端口。
 * 实现要点：
 * - summaries / bodies / operations 分表存储，list() 仅在只读事务中访问 summaries。
 * - 所有写入、版本检查、操作日志记录与删除都在单个 IndexedDB 事务内原子执行。
 */
export class BrowserTopicPort implements TopicPort {
  private readonly dbName: string;
  private readonly factory?: IDBFactory;
  private dbPromise?: Promise<IDBDatabase>;
  private lastOrder = 0;

  constructor(options: BrowserTopicPortOptions = {}) {
    this.dbName = options.dbName ?? DEFAULT_DB_NAME;
    this.factory = options.indexedDB;
  }

  /** 关闭当前实例持有的数据库连接，便于测试模拟重启或释放句柄。 */
  async close(): Promise<void> {
    const pending = this.dbPromise;
    this.dbPromise = undefined;
    if (!pending) return;
    try {
      const db = await pending;
      db.close();
    } catch {
      // 打开失败的句柄无需关闭。
    }
  }

  private nextOrder(): number {
    this.lastOrder = Math.max(Date.now() * 1000, this.lastOrder + 1);
    return this.lastOrder;
  }

  private openDatabase(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    const idb = this.factory ?? (typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : undefined);
    if (!idb) {
      return Promise.reject(new TopicError('TOPIC_IO', '当前环境不支持 IndexedDB。'));
    }

    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open(this.dbName, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_SUMMARIES)) {
          db.createObjectStore(STORE_SUMMARIES, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_BODIES)) {
          db.createObjectStore(STORE_BODIES, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_OPERATIONS)) {
          const operations = db.createObjectStore(STORE_OPERATIONS, { keyPath: ['topicId', 'operationId'] });
          operations.createIndex(INDEX_OPERATIONS_BY_TOPIC, 'topicId', { unique: false });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          if (this.dbPromise === promise) this.dbPromise = undefined;
        };
        db.onclose = () => {
          if (this.dbPromise === promise) this.dbPromise = undefined;
        };
        resolve(db);
      };
      request.onerror = () => {
        if (this.dbPromise === promise) this.dbPromise = undefined;
        reject(new TopicError('TOPIC_IO', request.error?.message ?? '无法打开 IndexedDB 主题库。', { cause: request.error }));
      };
      request.onblocked = () => {
        if (this.dbPromise === promise) this.dbPromise = undefined;
        reject(new TopicError('TOPIC_IO', 'IndexedDB 主题库被其他窗口阻塞。'));
      };
    });

    this.dbPromise = promise;
    return promise;
  }

  private async runTransaction<T>(
    stores: readonly string[],
    mode: IDBTransactionMode,
    executor: (transaction: IDBTransaction, fail: (error: TopicError) => void, finish: (value: T) => void) => void,
  ): Promise<T> {
    const db = await this.openDatabase();
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(stores, mode);
      let domainError: TopicError | undefined;
      let hasResult = false;
      let result!: T;

      const fail = (error: TopicError): void => {
        if (domainError) return;
        domainError = error;
        try {
          transaction.abort();
        } catch {
          // 事务已结束时直接由 onabort/onerror 统一收口。
        }
      };

      const finish = (value: T): void => {
        hasResult = true;
        result = value;
      };

      transaction.oncomplete = () => {
        if (domainError) {
          reject(domainError);
          return;
        }
        if (!hasResult) {
          reject(new TopicError('TOPIC_IO', 'IndexedDB 事务未产出结果。'));
          return;
        }
        resolve(result);
      };
      transaction.onabort = () => {
        reject(domainError ?? new TopicError('TOPIC_IO', transaction.error?.message ?? 'IndexedDB 事务已中止。', { cause: transaction.error }));
      };
      transaction.onerror = () => {
        reject(domainError ?? new TopicError('TOPIC_IO', transaction.error?.message ?? 'IndexedDB 事务失败。', { cause: transaction.error }));
      };

      try {
        executor(transaction, fail, finish);
      } catch (error: unknown) {
        fail(error instanceof TopicError ? error : new TopicError('TOPIC_IO', String(error), { cause: error }));
      }
    });
  }

  async list(): Promise<TopicSummary[]> {
    // 仅打开 summaries 只读事务，不读取 Markdown 正文、锚点或操作日志。
    return this.runTransaction<TopicSummary[]>([STORE_SUMMARIES], 'readonly', (transaction, _fail, finish) => {
      const request = transaction.objectStore(STORE_SUMMARIES).getAll();
      request.onsuccess = () => {
        const records = (request.result as StoredSummary[]).slice();
        records.sort((a, b) => (a.createdOrder - b.createdOrder) || a.id.localeCompare(b.id));
        finish(records.map(toTopicSummary));
      };
    });
  }

  async read(id: string): Promise<TopicDocument> {
    const topicId = assertUuid(id, 'id');
    return this.runTransaction<TopicDocument>([STORE_SUMMARIES, STORE_BODIES], 'readonly', (transaction, fail, finish) => {
      const summaryRequest = transaction.objectStore(STORE_SUMMARIES).get(topicId);
      summaryRequest.onsuccess = () => {
        const summary = summaryRequest.result as StoredSummary | undefined;
        if (!summary) {
          fail(new TopicError('TOPIC_NOT_FOUND', `主题不存在：${topicId}`));
          return;
        }
        const bodyRequest = transaction.objectStore(STORE_BODIES).get(topicId);
        bodyRequest.onsuccess = () => {
          const body = bodyRequest.result as StoredBody | undefined;
          if (!body) {
            fail(new TopicError('TOPIC_IO', `主题正文数据缺失：${topicId}`));
            return;
          }
          finish(toTopicDocument(summary, body));
        };
      };
    });
  }

  async create(input: CreateTopicInput): Promise<TopicDocument> {
    // 在首个 await 前校验并冻结快照，避免调用方复用数组影响写入结果。
    const id = assertUuid(input.id, 'id');
    const name = assertTopicName(input.name);
    const icon = assertOptionalIcon(input.icon);
    if (typeof input.text !== 'string') throw invalid('text 必须是字符串。');
    const text = input.text;
    const anchors = validateAndCloneAnchors(input.anchors, text.length);

    return this.runTransaction<TopicDocument>([STORE_SUMMARIES, STORE_BODIES], 'readwrite', (transaction, fail, finish) => {
      const summaries = transaction.objectStore(STORE_SUMMARIES);
      const bodies = transaction.objectStore(STORE_BODIES);
      const existingRequest = summaries.get(id);

      existingRequest.onsuccess = () => {
        if (existingRequest.result !== undefined) {
          fail(new TopicError('TOPIC_EXISTS', `主题已存在：${id}`));
          return;
        }
        const summary: StoredSummary = {
          id,
          name,
          archived: false,
          revision: 1,
          createdOrder: this.nextOrder(),
        };
        if (icon !== undefined) summary.icon = icon;
        const body: StoredBody = { id, text, anchors };

        summaries.add(summary);
        bodies.add(body);
        finish(toTopicDocument(summary, body));
      };
    });
  }

  async save(input: SaveTopicInput): Promise<TopicDocument> {
    const id = assertUuid(input.id, 'id');
    const expectedRevision = assertExpectedRevision(input.expectedRevision);
    const operationId = assertUuid(input.operationId, 'operationId');
    if (typeof input.text !== 'string') throw invalid('text 必须是字符串。');
    const text = input.text;
    const anchors = validateAndCloneAnchors(input.anchors, text.length);

    return this.runTransaction<TopicDocument>(
      [STORE_SUMMARIES, STORE_BODIES, STORE_OPERATIONS],
      'readwrite',
      (transaction, fail, finish) => {
        const summaries = transaction.objectStore(STORE_SUMMARIES);
        const bodies = transaction.objectStore(STORE_BODIES);
        const operations = transaction.objectStore(STORE_OPERATIONS);

        const summaryRequest = summaries.get(id);
        summaryRequest.onsuccess = () => {
          const summary = summaryRequest.result as StoredSummary | undefined;
          if (!summary) {
            fail(new TopicError('TOPIC_NOT_FOUND', `主题不存在：${id}`));
            return;
          }

          // 先查幂等操作日志再校验版本，确保同一 operationId 重试不会误报 TOPIC_CONFLICT。
          const operationRequest = operations.get([id, operationId]);
          operationRequest.onsuccess = () => {
            const existingOperation = operationRequest.result as StoredOperation | undefined;
            if (existingOperation) {
              const samePayload = existingOperation.expectedRevision === expectedRevision
                && existingOperation.result.text === text
                && anchorsEqual(existingOperation.result.anchors, anchors);
              if (!samePayload) {
                fail(invalid(`operationId 重复但负载不一致：${operationId}`));
                return;
              }
              finish(cloneDocument(existingOperation.result));
              return;
            }

            if (summary.revision !== expectedRevision) {
              fail(new TopicError(
                'TOPIC_CONFLICT',
                `主题版本冲突：期望 ${expectedRevision}，当前 ${summary.revision}。`,
              ));
              return;
            }

            // 每次新操作均递增整型 revision；即使正文完全相同、仅锚点换位也会产生新版本。
            const nextSummary: StoredSummary = {
              ...summary,
              revision: summary.revision + 1,
            };
            const nextBody: StoredBody = { id, text, anchors };
            const document = toTopicDocument(nextSummary, nextBody);
            const operation: StoredOperation = {
              topicId: id,
              operationId,
              expectedRevision,
              result: cloneDocument(document),
            };

            summaries.put(nextSummary);
            bodies.put(nextBody);
            operations.add(operation);
            finish(document);
          };
        };
      },
    );
  }

  async update(input: UpdateTopicInput): Promise<TopicSummary> {
    const id = assertUuid(input.id, 'id');
    const expectedRevision = assertExpectedRevision(input.expectedRevision);
    const name = assertTopicName(input.name);
    const icon = assertUpdateIcon(input.icon);
    if (typeof input.archived !== 'boolean') throw invalid('archived 必须是布尔值。');
    const archived = input.archived;

    return this.runTransaction<TopicSummary>([STORE_SUMMARIES], 'readwrite', (transaction, fail, finish) => {
      const summaries = transaction.objectStore(STORE_SUMMARIES);
      const summaryRequest = summaries.get(id);

      summaryRequest.onsuccess = () => {
        const summary = summaryRequest.result as StoredSummary | undefined;
        if (!summary) {
          fail(new TopicError('TOPIC_NOT_FOUND', `主题不存在：${id}`));
          return;
        }
        if (summary.revision !== expectedRevision) {
          fail(new TopicError(
            'TOPIC_CONFLICT',
            `主题版本冲突：期望 ${expectedRevision}，当前 ${summary.revision}。`,
          ));
          return;
        }

        const nextSummary: StoredSummary = {
          id: summary.id,
          name,
          archived,
          revision: summary.revision + 1,
          createdOrder: summary.createdOrder,
        };
        if (icon === undefined) {
          if (summary.icon !== undefined) nextSummary.icon = summary.icon;
        } else if (icon !== null) {
          nextSummary.icon = icon;
        }

        summaries.put(nextSummary);
        finish(toTopicSummary(nextSummary));
      };
    });
  }

  async remove(id: string, expectedRevision: number): Promise<void> {
    const topicId = assertUuid(id, 'id');
    const revision = assertExpectedRevision(expectedRevision);

    return this.runTransaction<void>(
      [STORE_SUMMARIES, STORE_BODIES, STORE_OPERATIONS],
      'readwrite',
      (transaction, fail, finish) => {
        const summaries = transaction.objectStore(STORE_SUMMARIES);
        const bodies = transaction.objectStore(STORE_BODIES);
        const operations = transaction.objectStore(STORE_OPERATIONS);

        const summaryRequest = summaries.get(topicId);
        summaryRequest.onsuccess = () => {
          const summary = summaryRequest.result as StoredSummary | undefined;
          if (!summary) {
            fail(new TopicError('TOPIC_NOT_FOUND', `主题不存在：${topicId}`));
            return;
          }
          if (summary.revision !== revision) {
            fail(new TopicError(
              'TOPIC_CONFLICT',
              `主题版本冲突：期望 ${revision}，当前 ${summary.revision}。`,
            ));
            return;
          }

          summaries.delete(topicId);
          bodies.delete(topicId);
          const keysRequest = operations.index(INDEX_OPERATIONS_BY_TOPIC).getAllKeys(IDBKeyRange.only(topicId));
          keysRequest.onsuccess = () => {
            for (const key of keysRequest.result) {
              operations.delete(key);
            }
            finish(undefined);
          };
        };
      },
    );
  }
}
