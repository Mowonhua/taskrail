import { TopicError, topicErrorCode } from '../topics/errors';
import type { CreateTopicInput, SaveTopicInput, TaskAnchor, TopicDocument, TopicPort, TopicSummary, UpdateTopicInput } from '../topics/types';
import { TopicCache, type Entry } from './cache';
import { mergeTopic, sameBody } from './merge';
import { revoked, type GrantedSave, type LiveClient, type LiveDocument, type LiveRole } from './protocol';

export interface OfflineOptions {
  scope: string;
  port: TopicPort;
  client: LiveClient;
  onOffline?: (offline: boolean) => void;
  onRevoked?: (id: string | null) => void;
  onRole?: (id: string, role: LiveRole) => void;
  onDraft?: (id: string, draft: TopicDocument | null) => void;
  onConflict?: (local: TopicDocument, external: TopicDocument) => void;
  onSaved?: (doc: TopicDocument) => void;
}

function summary(doc: TopicSummary): TopicSummary {
  const { id, name, icon, archived, revision } = doc;
  return { id, name, icon, archived, revision };
}

function snapshotAnchors(anchors: readonly TaskAnchor[]) {
  return anchors.map(({ id, from, marker, to, parentId }) => ({ id, from, marker, to, parentId }));
}

function snapshot(id: string, doc: TopicDocument): TopicDocument {
  if (doc.id !== id || !Number.isSafeInteger(doc.revision) || doc.revision < 1 || typeof doc.text !== 'string'
    || !Array.isArray(doc.anchors)) throw new TopicError('TOPIC_INVALID', '主题版本或标识无效。');
  return { ...summary(doc), text: doc.text, anchors: snapshotAnchors(doc.anchors) };
}

function canEdit(role?: LiveRole) {
  return role === 'editor' || role === 'owner';
}

function conflict() {
  return new TopicError('TOPIC_CONFLICT', '主题已变化，请比较两份内容。');
}

function forbidden() {
  return new TopicError('TOPIC_FORBIDDEN', '当前账户无权编辑该主题。');
}

async function digest(input: SaveTopicInput) {
  const data = JSON.stringify([input.expectedRevision, input.text,
    input.anchors.map(a => [a.id, a.from, a.marker, a.to, a.parentId])]);
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export class OfflineTopicPort implements TopicPort {
  private readonly cache: TopicCache;
  private closed = false;
  private generation = 0;
  private readonly versions = new Map<string, number>();
  private readonly baselines = new Map<string, { revision: number; grantId?: string }[]>();
  private offline?: boolean;

  constructor(private readonly options: OfflineOptions) {
    if (!options.scope.trim()) throw new TopicError('TOPIC_INVALID', '缺少服务与账户标识。');
    this.cache = new TopicCache(options.scope);
  }

  private connection(offline: boolean) {
    if (offline !== this.offline) this.options.onOffline?.(offline);
    this.offline = offline;
  }

  private async run<T>(id: string | null, work: (check: () => void) => Promise<T>): Promise<T> {
    const generation = this.generation;
    const version = id ? this.versions.get(id) : undefined;
    const check = () => {
      if (this.closed || generation !== this.generation || (id && version !== this.versions.get(id))) {
        throw new TopicError('SESSION_CHANGED', '主题会话已切换。');
      }
    };
    try {
      return await this.cache.run(id, async () => {
        check();
        const result = await work(check);
        check();
        return result;
      });
    } catch (error) {
      check();
      if (revoked(error)) await this.revoke(id, error);
      else if (topicErrorCode(error) === 'TOPIC_NETWORK') this.connection(true);
      throw error;
    }
  }

  private async hide(id: string | null) {
    if (id === null) this.generation++;
    else this.versions.set(id, (this.versions.get(id) ?? 0) + 1);
    this.options.onRevoked?.(id);
    await this.cache.run(id, async () => {
      const ids = id === null ? (await this.cache.summaries()).map(item => item.id) : [id];
      await this.cache.hide(ids);
    });
  }

  pause() {
    this.generation++;
    this.baselines.clear();
  }

  async dispose() {
    if (this.closed) return;
    this.closed = true;
    await this.hide(null);
  }

  async revoke(id: string | null, error: unknown) {
    if (topicErrorCode(error) === 'UNAUTHORIZED' || id === null) await this.dispose();
    else if (!this.closed) await this.hide(id);
  }

  list(): Promise<TopicSummary[]> {
    return this.run(null, async check => {
      const rows = await this.cache.summaries();
      check();
      let topics: TopicSummary[];
      try {
        topics = await this.options.port.list();
      } catch (error) {
        check();
        if (topicErrorCode(error) !== 'TOPIC_NETWORK') throw error;
        this.connection(true);
        return rows.map(summary);
      }
      check();
      this.connection(false);
      const visible = new Set(topics.map(topic => topic.id));
      const missing = rows.map(item => item.id).filter(id => !visible.has(id));
      for (const id of missing) this.options.onRevoked?.(id);
      await this.cache.hide(missing);
      return topics;
    });
  }

  async draft(id: string) {
    return this.run(id, async () => (await this.cache.get(id))?.draft?.local ?? null);
  }

  draftIds() {
    return this.run(null, () => this.cache.draftIds());
  }

  noteRole(id: string, role: LiveRole) {
    return this.run(id, async () => {
      const entry = await this.cache.get(id);
      if (!entry?.remote || entry.role === role) return;
      entry.role = role;
      if (entry.draft && !canEdit(role)) entry.draft.blocked = true;
      await this.cache.put(entry);
    });
  }

  async syncPending() {
    const generation = this.generation;
    const rows = await this.run(null, () => this.cache.summaries());
    if (generation !== this.generation) return [];
    return Promise.allSettled(rows.filter(item => item.pending).map(item => this.read(item.id)));
  }

  create(input: CreateTopicInput): Promise<TopicDocument> {
    const data = structuredClone(input);
    return this.run(data.id, async check => {
      const entry = await this.cache.get(data.id);
      if (entry?.draft) throw conflict();
      check();
      const remote = snapshot(data.id, await this.options.port.create(data));
      check();
      await this.cache.put({ id: remote.id, remote, role: 'owner', grantId: 'owner' });
      this.connection(false);
      return remote;
    });
  }

  update(input: UpdateTopicInput): Promise<TopicSummary> {
    const data = { ...input };
    return this.run(data.id, async check => {
      const entry = await this.cache.get(data.id);
      if (entry?.draft || data.expectedRevision <= 0) throw conflict();
      check();
      const updated = await this.options.port.update(data);
      check();
      if (entry?.remote?.revision === data.expectedRevision) {
        entry.remote = { ...entry.remote, ...summary(updated) };
        await this.cache.put(entry);
      }
      this.connection(false);
      return updated;
    });
  }

  remove(id: string, expectedRevision: number): Promise<void> {
    return this.run(id, async check => {
      const entry = await this.cache.get(id);
      if (entry?.draft || expectedRevision <= 0) throw conflict();
      check();
      await this.options.port.remove(id, expectedRevision);
      check();
      if (entry) await this.cache.hide([id]);
      this.connection(false);
    });
  }

  read(id: string): Promise<TopicDocument> {
    return this.run(id, async check => {
      const entry = await this.cache.get(id) ?? { id };
      const doc = await this.refresh(entry, check);
      if (doc.revision > 0) {
        const known = this.baselines.get(id) ?? [];
        const current = known.find(item => item.revision === doc.revision);
        const previous = known.filter(item => item !== current && item.revision === entry.previous?.revision);
        this.baselines.set(id, [current ?? { revision: doc.revision, grantId: entry.grantId }, ...previous]);
      }
      return doc;
    });
  }

  save(input: SaveTopicInput): Promise<TopicDocument> {
    const { id, expectedRevision, operationId, text } = input;
    const anchors = snapshotAnchors(input.anchors);
    return this.run(id, async check => {
      const entry = await this.cache.get(id);
      if (!entry?.remote) throw conflict();
      const hash = await digest({ id, expectedRevision, operationId, text, anchors });
      const receipt = await this.cache.receipt(id, operationId);
      if (receipt) {
        if (receipt.digest !== hash) throw new TopicError('TOPIC_INVALID', '保存操作标识已被其他内容使用。');
        try {
          check();
          entry.role = await this.options.client.rpc<LiveRole>('role', { topic: id });
          if (!canEdit(entry.role)) throw forbidden();
        } catch (error) {
          if (topicErrorCode(error) !== 'TOPIC_NETWORK') throw error;
          this.connection(true);
        }
        if (!canEdit(entry.role)) throw forbidden();
        return { ...receipt.summary, text, anchors };
      }
      if (entry.draft?.blocked) throw conflict();
      if (entry.draft?.request?.operationId === operationId) {
        if (entry.draft.request.digest !== hash) throw new TopicError('TOPIC_INVALID', '保存操作标识已被其他内容使用。');
      } else {
        const current = entry.draft?.local ?? entry.remote;
        const base = current.revision === expectedRevision ? current : entry.previous;
        if (!base || base.revision !== expectedRevision || (entry.draft && base !== current)) throw conflict();
        const baseline = this.baselines.get(id)?.find(item => item.revision === expectedRevision);
        let grantId = base === entry.previous ? entry.previousGrantId : entry.grantId;
        if (baseline) grantId = baseline.grantId;
        if (entry.draft) grantId = entry.draft.grantId;
        // 负版本只在本机生效，不能当作服务端 CAS 或选区版本。
        entry.draft = {
          grantId,
          local: { ...base, revision: -Math.max(Date.now(), 1 - base.revision), text, anchors },
          operationId, request: { operationId, digest: hash }, sent: entry.draft?.sent,
          origin: entry.draft?.origin ?? (base === entry.previous ? base : undefined),
          blocked: !canEdit(entry.role),
        };
        check();
        await this.cache.put(entry);
      }
      check();
      const local = entry.draft.local;
      this.options.onDraft?.(id, structuredClone(local));
      const result = await this.refresh(entry, check);
      if (entry.draft?.blocked) throw conflict();
      const accepted = sameBody(result, local) ? result : local;
      if (entry.draft) {
        entry.draft.request = undefined;
        await this.cache.put(entry, operationId, { digest: hash, summary: summary(accepted) });
      }
      return accepted;
    });
  }

  resolve(id: string, revision: number, choice: 'local' | 'remote'): Promise<TopicDocument> {
    return this.run(id, async check => {
      const entry = await this.cache.get(id);
      if (!entry?.draft || entry.remote?.revision !== revision) throw conflict();
      return this.refresh(entry, check, choice);
    });
  }

  private async refresh(entry: Entry, check: () => void, choice?: 'local' | 'remote', retry = true): Promise<TopicDocument> {
    const { id, draft } = entry;
    const { client, port } = this.options;
    check();
    try {
      const document: LiveDocument = await port.read(id);
      check();
      const remote = snapshot(id, document);
      const role = document.role ?? await client.rpc<LiveRole>('role', { topic: id });
      const grantId = typeof document.grantId === 'string' && document.grantId ? document.grantId : undefined;
      check();
      if (!canEdit(role) && role !== 'viewer' && role !== 'commenter') throw new TopicError('TOPIC_INVALID', '无效的主题角色。');
      entry.role = role;
      this.options.onRole?.(id, role);
      check();
      this.connection(false);
      const previousGrantId = entry.grantId;
      entry.grantId = grantId;
      if (!draft) {
        if (entry.remote && entry.remote.revision !== remote.revision) {
          entry.previous = entry.remote;
          entry.previousGrantId = previousGrantId;
        }
        entry.remote = remote;
        await this.cache.put(entry);
        return remote;
      }
      if (choice && (previousGrantId !== grantId || entry.remote?.revision !== remote.revision || !sameBody(entry.remote, remote))) {
        await this.block(entry, remote, check);
        throw conflict();
      }
      if (choice === 'remote') return this.accept(entry, remote, check);
      if (choice === 'local' && !canEdit(role)) throw forbidden();
      if (choice === 'local' && !grantId) throw conflict();
      if (!canEdit(role) || !grantId || (!choice && (draft.blocked || draft.grantId !== grantId))) {
        return this.block(entry, remote, check);
      }
      let base = draft.origin ?? entry.remote;
      if (!base || !entry.remote || remote.revision < entry.remote.revision
        || (remote.revision === entry.remote.revision && !sameBody(entry.remote, remote))) return this.block(entry, remote, check);
      if (choice === 'local') {
        draft.grantId = grantId;
        draft.origin = undefined;
        draft.operationId = crypto.randomUUID();
        draft.request = undefined;
        draft.blocked = false;
        draft.sent = undefined;
      }
      const sent = draft.sent;
      if (sent && sent.input.expectedGrantId !== grantId) return this.block(entry, remote, check);
      if (sent && remote.revision > sent.input.expectedRevision) {
        try {
          const receipt = snapshot(id, await port.save(sent.input));
          check();
          if (!sameBody(receipt, sent.input) || receipt.revision !== sent.input.expectedRevision + 1) {
            throw new TopicError('TOPIC_INVALID', '历史保存回执无效。');
          }
          if (sameBody(draft.local, sent.local)) return this.accept(entry, remote, check);
          base = sent.local;
        } catch (error) {
          if (topicErrorCode(error) !== 'TOPIC_CONFLICT') throw error;
        }
        draft.sent = undefined;
        draft.operationId = crypto.randomUUID();
      }
      const merged = choice === 'local' ? draft.local : mergeTopic(base, draft.local, remote);
      if (!merged) return this.block(entry, remote, check);
      if (sameBody(merged, remote)) return this.accept(entry, remote, check);
      const request: GrantedSave = {
        expectedGrantId: grantId,
        id, expectedRevision: remote.revision, operationId: draft.operationId, text: merged.text, anchors: merged.anchors,
      };
      if (sent && (!sameBody(sent.input, request) || sent.input.expectedRevision !== request.expectedRevision)) {
        request.operationId = draft.operationId = crypto.randomUUID();
      }
      draft.sent = { input: request, local: draft.local };
      await this.cache.put(entry);
      check();
      let saved: TopicDocument;
      try {
        saved = snapshot(id, await port.save(request));
      } catch (error) {
        if (topicErrorCode(error) !== 'TOPIC_CONFLICT' || !retry || choice) throw error;
        draft.sent = undefined;
        draft.operationId = crypto.randomUUID();
        return this.refresh(entry, check, undefined, false);
      }
      check();
      if (!sameBody(saved, request) || saved.revision !== request.expectedRevision + 1) {
        throw new TopicError('TOPIC_INVALID', '主题保存回执无效。');
      }
      return this.accept(entry, saved, check);
    } catch (error) {
      check();
      const code = topicErrorCode(error);
      if (code === 'TOPIC_NETWORK' && entry.remote && !choice) {
        this.connection(true);
        if (entry.role) this.options.onRole?.(id, entry.role);
        if (draft?.blocked) this.options.onConflict?.(structuredClone(draft.local), structuredClone(entry.remote));
        return draft && !draft.blocked ? draft.local : entry.remote;
      }
      if (draft && !revoked(error) && code !== 'TOPIC_NETWORK' && code !== 'TOPIC_LOCKED') {
        draft.blocked = true;
        await this.cache.put(entry);
      }
      throw error;
    }
  }

  private async block(entry: Entry, remote: TopicDocument, check: () => void) {
    const draft = entry.draft!;
    draft.blocked = true;
    draft.request = undefined;
    entry.remote = remote;
    await this.cache.put(entry);
    check();
    this.options.onConflict?.(structuredClone(draft.local), structuredClone(remote));
    return remote;
  }

  private async accept(entry: Entry, remote: TopicDocument, check: () => void) {
    const { local, request, grantId } = entry.draft!;
    entry.previous = local;
    entry.previousGrantId = grantId;
    entry.remote = remote;
    entry.draft = undefined;
    const result = sameBody(local, remote) ? remote : local;
    const receipt = request && { digest: request.digest, summary: summary(result) };
    await this.cache.put(entry, request?.operationId, receipt);
    check();
    this.baselines.set(entry.id, [{ revision: remote.revision, grantId: entry.grantId }]);
    this.options.onDraft?.(entry.id, null);
    this.options.onSaved?.(structuredClone(remote));
    return remote;
  }
}
