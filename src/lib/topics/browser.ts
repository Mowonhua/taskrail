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
const TASK_MARKER_PATTERN = /^\[[ xX]\]$/;
const TEXT_ENCODER = new TextEncoder();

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
  revision: number;
  payloadDigest: string;
  name: string;
  icon?: string;
  archived: boolean;
}

function invalid(message: string): TopicError {
  return new TopicError('TOPIC_INVALID', message);
}

function notFound(id: string): TopicError {
  return new TopicError('TOPIC_NOT_FOUND', `主题不存在：${id}`);
}

function conflict(expected: number, current: number): TopicError {
  return new TopicError('TOPIC_CONFLICT', `主题版本冲突：期望 ${expected}，当前 ${current}。`);
}

function toIoError(cause: unknown, fallbackMessage: string): TopicError {
  if (cause instanceof TopicError) return cause;
  const rawMessage = typeof cause === 'string'
    ? cause
    : typeof cause === 'object' && cause !== null && 'message' in cause && typeof cause.message === 'string'
      ? cause.message
      : '';
  return new TopicError('TOPIC_IO', rawMessage || fallbackMessage, cause != null ? { cause } : undefined);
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

function isInsideSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

function validateAndCloneAnchors(anchors: readonly TaskAnchor[], text: string): TaskAnchor[] {
  if (!Array.isArray(anchors)) throw invalid('anchors 必须是数组。');
  const seen = new Set<string>();
  const openParents: TaskAnchor[] = [];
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
      || from < 0 || from > marker || marker + 3 > to || to > text.length
    ) {
      throw invalid(`任务锚点范围无效：${id}`);
    }
    if (isInsideSurrogatePair(text, from) || isInsideSurrogatePair(text, to)) {
      throw invalid(`任务锚点不能落在代理对中间：${id}`);
    }
    if (!TASK_MARKER_PATTERN.test(text.slice(marker, marker + 3))) {
      throw invalid(`任务锚点标记无效：${id}`);
    }
    if (from <= previousFrom) {
      throw invalid('任务锚点必须按正文顺序严格递增。');
    }

    while (openParents.length > 0 && openParents[openParents.length - 1].to <= from) {
      openParents.pop();
    }
    const parent = openParents.length > 0 ? openParents[openParents.length - 1] : null;
    if (parentId !== null) assertUuid(parentId, 'anchor.parentId');
    if (parentId !== (parent?.id ?? null)) {
      throw invalid(`任务锚点父级不存在或包含关系无效：${id}`);
    }
    if (parent && (from < parent.marker + 3 || to > parent.to)) {
      throw invalid(`任务锚点超出父级范围：${id}`);
    }

    const copy: TaskAnchor = { id, from, marker, to, parentId };
    seen.add(id);
    previousFrom = from;
    openParents.push(copy);
    cloned.push(copy);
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

async function computePayloadDigest(text: string, anchors: readonly TaskAnchor[]): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new TopicError('TOPIC_IO', '当前环境不支持 Web Crypto SHA-256。');
  }
  try {
    const bytes = TEXT_ENCODER.encode(JSON.stringify([text, anchors]));
    const digest = await subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch (error: unknown) {
    throw toIoError(error, '无法计算主题保存摘要。');
  }
}

function toTopicSummary(record: TopicSummary): TopicSummary {
  const summary: TopicSummary = {
    id: record.id,
    name: record.name,
    archived: record.archived,
    revision: record.revision,
  };
  if (record.icon !== undefined) summary.icon = record.icon;
  return summary;
}

function toTopicDocument(summary: TopicSummary, text: string, anchors: readonly TaskAnchor[]): TopicDocument {
  return {
    ...toTopicSummary(summary),
    text,
    anchors: cloneAnchors(anchors),
  };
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

    let request: IDBOpenDBRequest;
    try {
      request = idb.open(this.dbName, DB_VERSION);
    } catch (error: unknown) {
      return Promise.reject(toIoError(error, '无法打开 IndexedDB 主题库。'));
    }

    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      const reset = (): void => {
        if (this.dbPromise === promise) this.dbPromise = undefined;
      };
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
          reset();
        };
        db.onclose = reset;
        resolve(db);
      };
      request.onerror = () => {
        reset();
        reject(toIoError(request.error, '无法打开 IndexedDB 主题库。'));
      };
      request.onblocked = () => {
        reset();
        reject(new TopicError('TOPIC_IO', 'IndexedDB 主题库被其他窗口阻塞。'));
      };
    });

    this.dbPromise = promise;
    return promise;
  }

  private async runTransaction<T>(
    stores: readonly string[],
    mode: IDBTransactionMode,
    executor: (
      transaction: IDBTransaction,
      onSuccess: <R>(request: IDBRequest<R>, handler: (value: R) => void) => void,
      fail: (error: TopicError) => void,
      finish: (value: T) => void,
    ) => void,
  ): Promise<T> {
    const db = await this.openDatabase();
    return new Promise<T>((resolve, reject) => {
      let transaction: IDBTransaction;
      try {
        transaction = db.transaction(stores, mode);
      } catch (error: unknown) {
        reject(toIoError(error, '无法开启 IndexedDB 事务。'));
        return;
      }

      let domainError: TopicError | undefined;
      let hasResult = false;
      let result!: T;
      let settled = false;

      const rejectOnce = (error: TopicError): void => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      const fail = (error: TopicError): void => {
        if (domainError) return;
        domainError = error;
        try {
          transaction.abort();
        } catch {
          rejectOnce(error);
        }
      };

      const finish = (value: T): void => {
        hasResult = true;
        result = value;
      };

      const onSuccess = <R>(request: IDBRequest<R>, handler: (value: R) => void): void => {
        request.onsuccess = () => {
          try {
            handler(request.result);
          } catch (error: unknown) {
            fail(toIoError(error, 'IndexedDB 事务执行失败。'));
          }
        };
        request.onerror = () => {
          fail(toIoError(request.error, 'IndexedDB 请求失败。'));
        };
      };

      transaction.oncomplete = () => {
        if (domainError) {
          rejectOnce(domainError);
          return;
        }
        if (!hasResult) {
          rejectOnce(new TopicError('TOPIC_IO', 'IndexedDB 事务未产出结果。'));
          return;
        }
        if (settled) return;
        settled = true;
        resolve(result);
      };
      transaction.onabort = () => {
        rejectOnce(domainError ?? toIoError(transaction.error, 'IndexedDB 事务已中止。'));
      };
      transaction.onerror = (event) => {
        const requestError = (event.target as IDBRequest | null)?.error;
        if (!domainError) {
          domainError = toIoError(requestError ?? transaction.error, 'IndexedDB 事务失败。');
        }
      };

      try {
        executor(transaction, onSuccess, fail, finish);
      } catch (error: unknown) {
        fail(toIoError(error, 'IndexedDB 事务执行失败。'));
      }
    });
  }

  async list(): Promise<TopicSummary[]> {
    return this.runTransaction<TopicSummary[]>([STORE_SUMMARIES], 'readonly', (transaction, onSuccess, _fail, finish) => {
      onSuccess(transaction.objectStore(STORE_SUMMARIES).getAll(), (raw) => {
        const records = (raw as StoredSummary[]).slice();
        records.sort((a, b) => (a.createdOrder - b.createdOrder) || a.id.localeCompare(b.id));
        finish(records.map(toTopicSummary));
      });
    });
  }

  async read(id: string): Promise<TopicDocument> {
    const topicId = assertUuid(id, 'id');
    return this.runTransaction<TopicDocument>([STORE_SUMMARIES, STORE_BODIES], 'readonly', (transaction, onSuccess, fail, finish) => {
      onSuccess(transaction.objectStore(STORE_SUMMARIES).get(topicId), (rawSummary) => {
        const summary = rawSummary as StoredSummary | undefined;
        if (!summary) {
          fail(notFound(topicId));
          return;
        }
        onSuccess(transaction.objectStore(STORE_BODIES).get(topicId), (rawBody) => {
          const body = rawBody as StoredBody | undefined;
          if (!body) {
            fail(new TopicError('TOPIC_IO', `主题正文数据缺失：${topicId}`));
            return;
          }
          finish(toTopicDocument(summary, body.text, body.anchors));
        });
      });
    });
  }

  async create(input: CreateTopicInput): Promise<TopicDocument> {
    const id = assertUuid(input.id, 'id');
    const name = assertTopicName(input.name);
    const icon = assertOptionalIcon(input.icon);
    if (typeof input.text !== 'string') throw invalid('text 必须是字符串。');
    const text = input.text;
    const anchors = validateAndCloneAnchors(input.anchors, text);

    return this.runTransaction<TopicDocument>([STORE_SUMMARIES, STORE_BODIES], 'readwrite', (transaction, onSuccess, fail, finish) => {
      const summaries = transaction.objectStore(STORE_SUMMARIES);
      const bodies = transaction.objectStore(STORE_BODIES);
      onSuccess(summaries.get(id), (existing) => {
        if (existing !== undefined) {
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
        finish(toTopicDocument(summary, text, anchors));
      });
    });
  }

  async save(input: SaveTopicInput): Promise<TopicDocument> {
    const id = assertUuid(input.id, 'id');
    const expectedRevision = assertExpectedRevision(input.expectedRevision);
    const operationId = assertUuid(input.operationId, 'operationId');
    if (typeof input.text !== 'string') throw invalid('text 必须是字符串。');
    const text = input.text;
    const anchors = validateAndCloneAnchors(input.anchors, text);
    const payloadDigest = await computePayloadDigest(text, anchors);

    return this.runTransaction<TopicDocument>(
      [STORE_SUMMARIES, STORE_BODIES, STORE_OPERATIONS],
      'readwrite',
      (transaction, onSuccess, fail, finish) => {
        const summaries = transaction.objectStore(STORE_SUMMARIES);
        const bodies = transaction.objectStore(STORE_BODIES);
        const operations = transaction.objectStore(STORE_OPERATIONS);

        onSuccess(summaries.get(id), (rawSummary) => {
          const summary = rawSummary as StoredSummary | undefined;
          if (!summary) {
            fail(notFound(id));
            return;
          }

          onSuccess(operations.get([id, operationId]), (rawOperation) => {
            const existingOperation = rawOperation as StoredOperation | undefined;
            if (existingOperation) {
              if (
                existingOperation.expectedRevision !== expectedRevision
                || existingOperation.payloadDigest !== payloadDigest
              ) {
                fail(invalid(`operationId 重复但负载不一致：${operationId}`));
                return;
              }
              finish(toTopicDocument(
                {
                  id: existingOperation.topicId,
                  name: existingOperation.name,
                  icon: existingOperation.icon,
                  archived: existingOperation.archived,
                  revision: existingOperation.revision,
                },
                text,
                anchors,
              ));
              return;
            }

            if (summary.revision !== expectedRevision) {
              fail(conflict(expectedRevision, summary.revision));
              return;
            }

            const nextSummary: StoredSummary = {
              ...summary,
              revision: summary.revision + 1,
            };
            const nextBody: StoredBody = { id, text, anchors };
            const operation: StoredOperation = {
              topicId: id,
              operationId,
              expectedRevision,
              revision: nextSummary.revision,
              payloadDigest,
              name: nextSummary.name,
              archived: nextSummary.archived,
            };
            if (nextSummary.icon !== undefined) operation.icon = nextSummary.icon;

            summaries.put(nextSummary);
            bodies.put(nextBody);
            operations.add(operation);
            finish(toTopicDocument(nextSummary, text, anchors));
          });
        });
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

    return this.runTransaction<TopicSummary>([STORE_SUMMARIES], 'readwrite', (transaction, onSuccess, fail, finish) => {
      const summaries = transaction.objectStore(STORE_SUMMARIES);
      onSuccess(summaries.get(id), (rawSummary) => {
        const summary = rawSummary as StoredSummary | undefined;
        if (!summary) {
          fail(notFound(id));
          return;
        }
        if (summary.revision !== expectedRevision) {
          fail(conflict(expectedRevision, summary.revision));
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
      });
    });
  }

  async remove(id: string, expectedRevision: number): Promise<void> {
    const topicId = assertUuid(id, 'id');
    const revision = assertExpectedRevision(expectedRevision);

    return this.runTransaction<void>(
      [STORE_SUMMARIES, STORE_BODIES, STORE_OPERATIONS],
      'readwrite',
      (transaction, onSuccess, fail, finish) => {
        const summaries = transaction.objectStore(STORE_SUMMARIES);
        const bodies = transaction.objectStore(STORE_BODIES);
        const operations = transaction.objectStore(STORE_OPERATIONS);

        onSuccess(summaries.get(topicId), (rawSummary) => {
          const summary = rawSummary as StoredSummary | undefined;
          if (!summary) {
            fail(notFound(topicId));
            return;
          }
          if (summary.revision !== revision) {
            fail(conflict(revision, summary.revision));
            return;
          }

          summaries.delete(topicId);
          bodies.delete(topicId);
          onSuccess(operations.index(INDEX_OPERATIONS_BY_TOPIC).getAllKeys(IDBKeyRange.only(topicId)), (keys) => {
            for (const key of keys) {
              operations.delete(key);
            }
            finish(undefined);
          });
        });
      },
    );
  }
}
