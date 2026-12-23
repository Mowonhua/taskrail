import { translate } from '../i18n';
import { errorMessage } from '../errors';
import type { FilePort, FileSnapshot, RecoveryDraft } from '../contracts';
import type { TaskAnchor } from '../editor/task-anchors';
import { topicErrorCode, type TopicDocument, type TopicPort, type TopicSummary } from '../topics';

export interface DocumentSnapshot {
  text: string;
  anchors: readonly TaskAnchor[];
}

export interface PersistedSnapshot extends FileSnapshot {
  summary?: TopicSummary;
  anchors?: readonly TaskAnchor[];
}

export interface TopicMetadataPatch {
  name: string;
  icon?: string | null;
  archived: boolean;
}

export interface TopicSaveAdapter {
  topics: TopicPort;
  id: string;
  name: () => string;
  icon?: () => string | undefined;
  recoveryPath: string;
  recovery: Pick<FilePort, 'saveRecovery' | 'clearRecovery'>;
  persisted?: boolean;
  onCreated?: (doc: TopicDocument) => void;
  onSaved?: (doc: TopicDocument) => void;
  onUpdated?: (summary: TopicSummary) => void;
}

export interface SaveStatus {
  kind: 'saved' | 'dirty' | 'saving' | 'conflict' | 'error';
  message: string;
  external?: PersistedSnapshot;
}

type ReloadReason = 'external' | 'accepted' | 'sync';

export interface SaveOptions {
  files?: FilePort;
  topic?: TopicSaveAdapter;
  snapshot: PersistedSnapshot;
  getSnapshot?: () => DocumentSnapshot;
  getText?: () => string;
  reload: (text: string, reason: ReloadReason, anchors?: readonly TaskAnchor[]) => boolean | void;
  canReload?: () => boolean;
  onStatus: (status: SaveStatus) => void;
  delay?: number;
  preserveRecovery?: boolean;
}

export function cloneTaskAnchors(anchors: readonly TaskAnchor[]): TaskAnchor[] {
  return anchors.map(anchor => ({
    id: anchor.id,
    from: anchor.from,
    marker: anchor.marker,
    to: anchor.to,
    parentId: anchor.parentId,
  }));
}

export function taskAnchorsEqual(left: readonly TaskAnchor[], right: readonly TaskAnchor[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index];
    const b = right[index];
    if (a.id !== b.id || a.from !== b.from || a.marker !== b.marker || a.to !== b.to || a.parentId !== b.parentId) {
      return false;
    }
  }
  return true;
}

export function recoveryDraftDiffers(
  draft: RecoveryDraft | null | undefined,
  baseline: Pick<PersistedSnapshot, 'text' | 'anchors'>,
): boolean {
  if (!draft) return false;
  if (draft.text !== baseline.text) return true;
  if (draft.anchors !== undefined && baseline.anchors !== undefined) {
    return !taskAnchorsEqual(draft.anchors, baseline.anchors);
  }
  return false;
}

function isConflictError(error: unknown): boolean {
  const code = topicErrorCode(error);
  if (code === 'TOPIC_CONFLICT' || code === 'FILE_CONFLICT') return true;
  const message = errorMessage(error);
  return message.includes('TOPIC_CONFLICT') || message.includes('FILE_CONFLICT');
}

function toPersistedTopicSnapshot(doc: TopicDocument, recoveryPath: string): PersistedSnapshot {
  return {
    path: recoveryPath,
    summary: { id: doc.id, name: doc.name, icon: doc.icon, archived: doc.archived, revision: doc.revision, updateOrder: doc.updateOrder },
    text: doc.text,
    anchors: cloneTaskAnchors(doc.anchors),
    revision: String(doc.revision),
  };
}

export class SaveCoordinator {
  private baseline: PersistedSnapshot;
  private persisted: boolean;
  private timer?: ReturnType<typeof setTimeout>;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private pending: Promise<boolean> | null = null;
  private serialTail: Promise<unknown> = Promise.resolve();
  private activeMutations = 0;
  private recoveryQueue: Promise<void> = Promise.resolve();
  private conflict = false;
  private disposed = false;
  private externalGeneration = 0;
  private externalCheckPending = false;
  private preserveRecovery: boolean;
  private lastOperation?: {
    expectedRevision: string;
    text: string;
    anchors: readonly TaskAnchor[];
    operationId: string;
  };

  constructor(private readonly options: SaveOptions) {
    if (!options.files && !options.topic) {
      throw new Error('SaveCoordinator 必须提供 files 或 topic 持久化端口。');
    }
    this.baseline = options.snapshot.anchors
      ? { ...options.snapshot, anchors: cloneTaskAnchors(options.snapshot.anchors) }
      : options.snapshot;
    this.persisted = options.topic ? (options.topic.persisted ?? true) : true;
    this.preserveRecovery = options.preserveRecovery ?? false;
  }

  get isPersisted(): boolean {
    return this.persisted;
  }

  get hasLocalChanges(): boolean {
    const current = this.options.getSnapshot?.() ?? this.readLocalSnapshot();
    return !this.matchesBaseline(current);
  }

  get diskSnapshot(): PersistedSnapshot {
    return this.baseline;
  }

  get hasProtectedRecovery(): boolean {
    return this.preserveRecovery;
  }

  private readLocalSnapshot(): DocumentSnapshot {
    if (this.options.getSnapshot) {
      const snapshot = this.options.getSnapshot();
      return { text: snapshot.text, anchors: cloneTaskAnchors(snapshot.anchors) };
    }
    return { text: this.options.getText?.() ?? '', anchors: [] };
  }

  private matchesBaseline(current: DocumentSnapshot): boolean {
    if (current.text !== this.baseline.text) return false;
    if (this.baseline.anchors !== undefined) {
      return taskAnchorsEqual(current.anchors, this.baseline.anchors);
    }
    return true;
  }

  private conflictMessage(): string {
    return this.options.topic
      ? translate('该主题存在更新版本，你的编辑已保留。')
      : translate('文件在其他应用中已更改');
  }

  private async readExternal(): Promise<PersistedSnapshot> {
    if (this.options.topic) {
      const doc = await this.options.topic.topics.read(this.options.topic.id);
      return toPersistedTopicSnapshot(doc, this.options.topic.recoveryPath);
    }
    return this.options.files!.read(this.baseline.path);
  }

  private operationIdFor(expectedRevision: string, snapshot: DocumentSnapshot): string {
    if (
      this.lastOperation
      && this.lastOperation.expectedRevision === expectedRevision
      && this.lastOperation.text === snapshot.text
      && taskAnchorsEqual(this.lastOperation.anchors, snapshot.anchors)
    ) {
      return this.lastOperation.operationId;
    }
    const operationId = crypto.randomUUID();
    this.lastOperation = {
      expectedRevision,
      text: snapshot.text,
      anchors: snapshot.anchors,
      operationId,
    };
    return operationId;
  }

  private async writeSnapshot(snapshot: DocumentSnapshot): Promise<PersistedSnapshot> {
    if (this.options.topic) {
      const adapter = this.options.topic;
      if (!this.persisted) {
        const created = await adapter.topics.create({
          id: adapter.id,
          name: adapter.name(),
          icon: adapter.icon?.(),
          text: snapshot.text,
          anchors: snapshot.anchors,
        });
        this.persisted = true;
        this.lastOperation = undefined;
        adapter.onCreated?.(created);
        return toPersistedTopicSnapshot(created, adapter.recoveryPath);
      }
      const operationId = this.operationIdFor(this.baseline.revision, snapshot);
      const saved = await adapter.topics.save({
        id: adapter.id,
        expectedRevision: Number(this.baseline.revision),
        operationId,
        text: snapshot.text,
        anchors: snapshot.anchors,
      });
      this.lastOperation = undefined;
      adapter.onSaved?.(saved);
      return toPersistedTopicSnapshot(saved, adapter.recoveryPath);
    }
    return this.options.files!.write(this.baseline.path, snapshot.text, this.baseline.revision);
  }

  private saveRecoveryDraft(draft: RecoveryDraft): Promise<void> {
    return this.options.topic
      ? this.options.topic.recovery.saveRecovery(draft)
      : this.options.files!.saveRecovery(draft);
  }

  private clearRecoveryDraft(): Promise<void> {
    return this.options.topic
      ? this.options.topic.recovery.clearRecovery(this.options.topic.recoveryPath)
      : this.options.files!.clearRecovery(this.baseline.path);
  }

  private enqueueMutation<T>(operation: () => Promise<T>, onSettled?: () => void): Promise<T> {
    this.activeMutations += 1;
    const run = this.serialTail.catch(() => {}).then(operation);
    this.serialTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      onSettled?.();
      this.activeMutations -= 1;
      if (this.activeMutations === 0 && this.externalCheckPending && !this.disposed) {
        this.externalCheckPending = false;
        void this.checkExternal();
      }
    });
  }

  changed(): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    if (!this.conflict) this.options.onStatus({ kind: 'dirty', message: translate('未保存') });
    if (!this.persisted && this.options.topic) {
      if (this.hasLocalChanges) void this.flush();
      return;
    }
    if (!this.recoveryTimer) this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      void this.persistRecovery().catch(error => this.reportError(error));
    }, 120);
    this.timer = setTimeout(() => { void this.flush(); }, this.options.delay ?? 600);
  }

  flush(): Promise<boolean> {
    clearTimeout(this.timer);
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    if (this.pending) return this.pending;
    if (!this.persisted && !this.hasLocalChanges) return Promise.resolve(true);
    this.externalGeneration += 1;
    let operation!: Promise<boolean>;
    operation = this.enqueueMutation(
      () => this.saveLatest(),
      () => { if (this.pending === operation) this.pending = null; },
    );
    this.pending = operation;
    return operation;
  }

  async updateMetadata(patch: TopicMetadataPatch): Promise<TopicSummary> {
    const adapter = this.options.topic;
    if (!adapter) throw new Error('当前保存协调器未绑定主题持久化端口。');
    return this.enqueueMutation(async () => {
      if (!this.persisted) {
        throw new Error('TOPIC_NOT_FOUND: 空白草稿尚未创建主题。');
      }
      if (this.conflict) {
        throw new Error(`TOPIC_CONFLICT: ${this.conflictMessage()}`);
      }
      try {
        const updated = await adapter.topics.update({
          id: adapter.id,
          expectedRevision: Number(this.baseline.revision),
          name: patch.name,
          icon: patch.icon ?? null,
          archived: patch.archived,
        });
        this.externalGeneration += 1;
        this.lastOperation = undefined;
        this.baseline = { ...this.baseline, revision: String(updated.revision) };
        adapter.onUpdated?.(updated);
        return updated;
      } catch (error) {
        if (isConflictError(error)) {
          await this.enterConflict();
        }
        throw error;
      }
    });
  }

  private async enterConflict(latest?: PersistedSnapshot): Promise<void> {
    this.conflict = true;
    this.lastOperation = undefined;
    if (this.hasLocalChanges) {
      await this.persistRecovery().catch(() => {});
    }
    try {
      const external = latest ?? await this.readExternal();
      if (external.summary) this.options.topic?.onUpdated?.(external.summary);
      this.options.onStatus({ kind: 'conflict', message: this.conflictMessage(), external });
    } catch (readError) {
      this.reportError(readError);
    }
  }

  private adoptMetadata(snapshot: PersistedSnapshot): boolean {
    if (!snapshot.summary || !snapshot.anchors) return false;
    if (!this.matchesBaseline({ text: snapshot.text, anchors: snapshot.anchors })) return false;
    this.baseline = snapshot;
    this.lastOperation = undefined;
    this.options.topic?.onUpdated?.(snapshot.summary);
    return true;
  }

  private async saveLatest(): Promise<boolean> {
    try {
      if (this.conflict) return false;
      if (!this.persisted && !this.hasLocalChanges) return true;
      while (this.hasLocalChanges) {
        const snapshot = this.readLocalSnapshot();
        await this.persistRecovery(snapshot);
        if (this.conflict || this.disposed) return false;
        this.options.onStatus({ kind: 'saving', message: translate('正在保存…') });
        try {
          this.baseline = await this.writeSnapshot(snapshot);
        } catch (error) {
          if (!this.options.topic || !this.persisted || !isConflictError(error)) throw error;
          const external = await this.readExternal();
          if (!this.adoptMetadata(external)) {
            await this.enterConflict(external);
            return false;
          }
          this.baseline = await this.writeSnapshot(snapshot);
        }
        this.preserveRecovery = false;
      }
      await this.recoveryQueue;
      if (this.conflict) return false;
      if (this.disposed) return false;
      if (!this.preserveRecovery) await this.clearRecoveryDraft();
      if (this.hasLocalChanges) return this.saveLatest();
      this.options.onStatus({ kind: 'saved', message: translate('所有更改已保存') });
      return true;
    } catch (error) {
      if (this.options.topic && !this.persisted && topicErrorCode(error) === 'TOPIC_EXISTS') {
        this.persisted = true;
        try {
          const external = await this.readExternal();
          const current = this.readLocalSnapshot();
          if (external.text === current.text && (external.anchors === undefined || taskAnchorsEqual(external.anchors, current.anchors))) {
            this.baseline = external;
            this.preserveRecovery = false;
            await this.recoveryQueue;
            await this.clearRecoveryDraft();
            this.options.onStatus({ kind: 'saved', message: translate('所有更改已保存') });
            return true;
          }
          this.conflict = true;
          await this.persistRecovery().catch(() => {});
          this.options.onStatus({ kind: 'conflict', message: this.conflictMessage(), external });
          return false;
        } catch (readError) {
          this.reportError(readError);
          return false;
        }
      }
      if (isConflictError(error)) {
        await this.enterConflict();
        return false;
      }
      this.reportError(error);
      return false;
    }
  }

  private persistRecovery(snapshot = this.readLocalSnapshot()): Promise<void> {
    const draft: RecoveryDraft = {
      path: this.options.topic ? this.options.topic.recoveryPath : this.baseline.path,
      text: snapshot.text,
      baseRevision: this.baseline.revision,
      savedAt: Date.now(),
      ...(this.baseline.anchors !== undefined || this.options.topic ? { anchors: cloneTaskAnchors(snapshot.anchors) } : {}),
    };
    this.recoveryQueue = this.recoveryQueue.catch(() => {}).then(() => this.saveRecoveryDraft(draft));
    return this.recoveryQueue;
  }

  private reload(snapshot: PersistedSnapshot, reason: ReloadReason): boolean {
    const { text, anchors } = snapshot;
    const applied = anchors === undefined
      ? this.options.reload(text, reason)
      : this.options.reload(text, reason, anchors);
    return !this.disposed && applied !== false;
  }

  async checkExternal(): Promise<void> {
    if (this.disposed || !this.persisted) return;
    if (this.options.canReload?.() === false) return;
    if (this.pending || this.activeMutations > 0) { this.externalCheckPending = true; return; }
    const generation = ++this.externalGeneration;
    const baseline = this.baseline;
    try {
      const external = await this.readExternal();
      if (this.options.canReload?.() === false) return;
      if (generation !== this.externalGeneration || this.pending || this.activeMutations > 0 || baseline !== this.baseline || this.disposed || external.revision === this.baseline.revision) return;
      if (!this.conflict && this.adoptMetadata(external)) return;
      if (!this.hasLocalChanges && !this.conflict) {
        if (!this.reload(external, 'external')) return;
        this.baseline = external;
        this.lastOperation = undefined;
        if (external.summary) this.options.topic?.onUpdated?.(external.summary);
        this.options.onStatus(this.hasLocalChanges
          ? { kind: 'dirty', message: translate('未保存') }
          : { kind: 'saved', message: translate('已加载外部修改') });
        return;
      }
      if (external.summary) this.options.topic?.onUpdated?.(external.summary);
      this.conflict = true;
      await this.persistRecovery();
      if (generation !== this.externalGeneration || this.disposed) return;
      this.options.onStatus({ kind: 'conflict', message: this.conflictMessage(), external });
    } catch (error) {
      if (generation === this.externalGeneration && !this.disposed) this.reportError(error);
    }
  }

  async applySynchronized(expected: string, text: string): Promise<void> {
    if (!this.options.files) throw new Error('SYNC_UNSUPPORTED: 主题库不接受旧版文件同步写入');
    if (this.preserveRecovery) throw new Error('SYNC_BUSY: 请先完成输入或处理本机草稿');
    if (this.options.canReload?.() === false) throw new Error('SYNC_DEFER: 正在输入或编辑画布');
    if (!await this.flush()) throw new Error('SYNC_BUSY: 请先完成输入或处理本机草稿');
    if (this.options.canReload?.() === false) throw new Error('SYNC_DEFER: 正在输入或编辑画布');
    if (this.readLocalSnapshot().text !== expected) throw new Error('SYNC_CHANGED: 本机内容已变化');
    const disk = await this.options.files.read(this.baseline.path);
    if (disk.text !== expected || this.readLocalSnapshot().text !== expected || this.options.canReload?.() === false) throw new Error('SYNC_CHANGED: 文件内容已变化');
    this.externalGeneration += 1;
    const operation = (async () => {
      const saved = await this.options.files!.write(disk.path, text, disk.revision);
      if (this.readLocalSnapshot().text !== expected || this.options.canReload?.() === false) {
        this.conflict = true;
        await this.persistRecovery();
        this.options.onStatus({ kind: 'conflict', message: this.conflictMessage(), external: saved });
        throw new Error('SYNC_CHANGED: 同步期间产生了新输入，双方内容已保留');
      }
      if (this.disposed || !this.reload(saved, 'sync')) throw new Error('SYNC_DEFER: 正在输入或编辑画布');
      this.baseline = saved;
      this.options.onStatus({ kind: 'saved', message: translate('所有更改已保存') });
      return true;
    })();
    this.pending = operation.catch(() => false);
    try { await operation; } finally { this.pending = null; }
  }

  async acceptExternal(snapshot: PersistedSnapshot): Promise<void> {
    clearTimeout(this.timer);
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    const generation = ++this.externalGeneration;
    const local = this.readLocalSnapshot();
    await this.persistRecovery(local);
    if (this.disposed || generation !== this.externalGeneration || this.options.canReload?.() === false) {
      throw new Error(this.conflictMessage());
    }
    const current = this.readLocalSnapshot();
    if (local.text !== current.text || !taskAnchorsEqual(local.anchors, current.anchors) || !this.reload(snapshot, 'accepted')) {
      throw new Error(this.conflictMessage());
    }
    this.preserveRecovery = true;
    this.lastOperation = undefined;
    this.baseline = snapshot.anchors
      ? { ...snapshot, anchors: cloneTaskAnchors(snapshot.anchors) }
      : snapshot;
    this.conflict = false;
    this.options.onStatus({ kind: 'saved', message: translate('已选用磁盘版本；原草稿保留在恢复数据中') });
  }

  async keepLocal(snapshot: PersistedSnapshot): Promise<boolean> {
    this.externalGeneration += 1;
    this.lastOperation = undefined;
    this.baseline = snapshot.anchors
      ? { ...snapshot, anchors: cloneTaskAnchors(snapshot.anchors) }
      : snapshot;
    this.conflict = false;
    return this.flush();
  }

  private reportError(error: unknown): void {
    this.options.onStatus({ kind: 'error', message: errorMessage(error) });
  }

  async protectChanges(): Promise<void> {
    if (this.hasLocalChanges) await this.persistRecovery();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    clearTimeout(this.recoveryTimer);
  }
}
