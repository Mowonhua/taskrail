import type { TopicDocument, TopicSummary } from '../topics/types';
import type { GrantedSave, LiveRole } from './protocol';

export interface Draft {
  local: TopicDocument;
  grantId?: string;
  origin?: TopicDocument;
  request?: { operationId: string; digest: string };
  operationId: string;
  sent?: { input: GrantedSave; local: TopicDocument };
  blocked?: boolean;
}

export interface Entry {
  id: string;
  remote?: TopicDocument;
  grantId?: string;
  role?: LiveRole;
  draft?: Draft;
  previous?: TopicDocument;
  previousGrantId?: string;
}

export interface Receipt {
  digest: string;
  summary: TopicSummary;
}

interface CachedSummary extends TopicSummary {
  pending: boolean;
}

export function topicSummary(doc: TopicSummary): TopicSummary {
  const { id, name, icon, archived, revision, updateOrder } = doc;
  return { id, name, icon, archived, revision, updateOrder };
}

const queues = new Map<string, Promise<unknown>>();

export class TopicCache {
  private readonly name: string;

  constructor(scope: string) {
    this.name = 'taskrail-offline:' + scope;
  }

  async run<T>(id: string | null, work: () => Promise<T>): Promise<T> {
    if (globalThis.navigator?.locks) {
      if (id === null) return await navigator.locks.request(this.name, work);
      return await navigator.locks.request(this.name, { mode: 'shared' }, () =>
        navigator.locks.request(JSON.stringify([this.name, id]), work));
    }
    const tail = queues.get(this.name) ?? Promise.resolve();
    const next = tail.then(work, work);
    queues.set(this.name, next);
    return next.finally(() => {
      if (queues.get(this.name) === next) queues.delete(this.name);
    });
  }

  private async transaction<T>(
    mode: IDBTransactionMode,
    execute: (rows: IDBObjectStore, operations: IDBObjectStore, summaries: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(this.name, 1);
      open.onupgradeneeded = () => {
        const topics = open.result.createObjectStore('topics', { keyPath: 'id' });
        topics.createIndex('drafts', 'draft.local.id');
        open.result.createObjectStore('operations');
        open.result.createObjectStore('summaries', { keyPath: 'id' });
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(['topics', 'operations', 'summaries'], mode);
        const request = execute(tx.objectStore('topics'), tx.objectStore('operations'), tx.objectStore('summaries'));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  get(id: string): Promise<Entry | undefined> {
    return this.transaction('readonly', rows => rows.get(id));
  }

  summaries(): Promise<CachedSummary[]> {
    return this.transaction('readonly', (_rows, _operations, summaries) => summaries.getAll());
  }

  async draftIds() {
    const keys = await this.transaction('readonly', rows => rows.index('drafts').getAllKeys());
    return keys.map(String);
  }

  receipt(id: string, operationId: string): Promise<Receipt | undefined> {
    return this.transaction('readonly', (_, operations) => operations.get([id, operationId]));
  }

  async put(entry: Entry, operationId?: string, receipt?: Receipt) {
    await this.transaction('readwrite', (rows, operations, summaries) => {
      if (operationId && receipt) operations.put(receipt, [entry.id, operationId]);
      if (entry.remote) {
        summaries.put({ ...topicSummary(entry.remote), pending: !!entry.draft && !entry.draft.blocked });
      }
      return rows.put(entry);
    });
  }

  async hide(ids: string[]) {
    if (!ids.length) return;
    await this.transaction('readwrite', (rows, operations, summaries) => {
      for (const id of ids) {
        summaries.delete(id);
        operations.delete(IDBKeyRange.bound([id], [id, []]));
        const request = rows.get(id);
        request.onsuccess = () => {
          const entry: Entry | undefined = request.result;
          if (!entry?.draft) rows.delete(id);
          else {
            const { local, operationId } = entry.draft;
            rows.put({ id, draft: { local, operationId, blocked: true } });
          }
        };
      }
      return summaries.count();
    });
  }
}
