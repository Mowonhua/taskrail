/**
 * 文件职责：协调单文档/单主题的自动保存、延迟创建、元数据更新、恢复快照与版本冲突。
 * 定义范围：唯一编辑状态快照读取、按序落盘、同文换位锚点比对、幂等重试与冲突双保留。
 */
import { translate } from '../i18n';
import { errorMessage } from '../errors';
import type { FilePort, FileSnapshot, RecoveryDraft } from '../contracts';
import type { TaskAnchor } from '../editor/task-anchors';
import { topicErrorCode, type TopicDocument, type TopicPort, type TopicSummary } from '../topics';

/** 结构职责：从同一 EditorState 原子读取的正文与待办锚点快照。 */
export interface DocumentSnapshot {
  text: string;
  anchors: readonly TaskAnchor[];
}

/** 结构职责：持久化基线快照；主题模式下 revision 为 String(doc.revision) 并携带完整 anchors。 */
export interface PersistedSnapshot extends FileSnapshot {
  summary?: TopicSummary;
  anchors?: readonly TaskAnchor[];
}

/** 结构职责：序列化到保存协调器中的主题元数据修改请求。 */
export interface TopicMetadataPatch {
  name: string;
  icon?: string | null;
  archived: boolean;
}

/** 结构职责：主题持久化适配参数，将正文/锚点保存与元数据 revision 推进串行在同一队列中。 */
export interface TopicSaveAdapter {
  topics: TopicPort;
  id: string;
  name: () => string;
  icon?: () => string | undefined;
  recoveryPath: string;
  recovery: Pick<FilePort, 'saveRecovery' | 'clearRecovery'>;
  /** false 表示尚未在主题库建档的内存空白草稿，首个非空编辑立即触发 create。 */
  persisted?: boolean;
  onCreated?: (doc: TopicDocument) => void;
  onSaved?: (doc: TopicDocument) => void;
  onUpdated?: (summary: TopicSummary) => void;
}

/** 结构职责：表示界面可解释的保存状态；冲突时保留最新持久化快照供用户比较。 */
export interface SaveStatus {
  kind: 'saved' | 'dirty' | 'saving' | 'conflict' | 'error';
  message: string;
  external?: PersistedSnapshot;
}

type ReloadReason = 'external' | 'accepted' | 'sync';

/** 结构职责：绑定唯一编辑器文档与保存策略；reload 只在无本地修改或明确选用外部版本时调用。 */
export interface SaveOptions {
  /** 文件模式端口；与 topic 二选一。 */
  files?: FilePort;
  /** 主题库模式适配；与 files 二选一。 */
  topic?: TopicSaveAdapter;
  snapshot: PersistedSnapshot;
  /** 优先使用：从同一 EditorState 原子读取 text 与 anchors，避免保存期间撕裂。 */
  getSnapshot?: () => DocumentSnapshot;
  /** 兼容旧文件模式调用方：仅返回正文。 */
  getText?: () => string;
  /**
   * external 表示无本地修改时自动加载，允许调用方整理正文并通过 changed 安排保存。
   * accepted 表示用户明确选用外部/磁盘版本，调用方必须保留该快照，避免整理覆盖被替换的恢复草稿。
   * 回调同步更新唯一编辑器状态，返回 false 表示未应用，保留原基线供下次重试。
   */
  reload: (text: string, reason: ReloadReason, anchors?: readonly TaskAnchor[]) => boolean | void;
  /** 组合输入或画布全页编辑期间推迟外部替换；下次检查再重新读取。 */
  canReload?: () => boolean;
  onStatus: (status: SaveStatus) => void;
  delay?: number;
  /** 已有草稿尚未恢复或用户选用了外部版本时，无编辑的保存/关闭不能删除草稿。 */
  preserveRecovery?: boolean;
}

/** 复制锚点快照，防止保存与恢复期间被外部引用修改。 */
export function cloneTaskAnchors(anchors: readonly TaskAnchor[]): TaskAnchor[] {
  return anchors.map(anchor => ({
    id: anchor.id,
    from: anchor.from,
    marker: anchor.marker,
    to: anchor.to,
    parentId: anchor.parentId,
  }));
}

/** 精确比对待办锚点序列；同文换位时正文相同但锚点 ID/坐标顺序不同，必须判为已变化。 */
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

/** 判断恢复草稿是否相对当前持久化快照有实质差异（正文变化或仅待办身份变化）。 */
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
    summary: { id: doc.id, name: doc.name, icon: doc.icon, archived: doc.archived, revision: doc.revision },
    text: doc.text,
    anchors: cloneTaskAnchors(doc.anchors),
    revision: String(doc.revision),
  };
}

/**
 * 接口职责：按顺序保存最新正文与任务锚点，并串行化元数据版本推进。
 * 调用方：每主题/项目一个会话；非当前会话仍可完成保存。
 * 实现要求：不持有第二份可编辑文档；失败和冲突不得删除恢复数据；仅改元数据不引发假冲突或丢失编辑。
 */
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

  /** 是否已在持久化主题库中建档；未建档的空白草稿在切走时直接丢弃。 */
  get isPersisted(): boolean {
    return this.persisted;
  }

  /** 是否存在未落盘变化；同时比较正文和待办锚点，确保同文换位被识别并保存。 */
  get hasLocalChanges(): boolean {
    const current = this.readLocalSnapshot();
    return !this.matchesBaseline(current);
  }

  /** 无本地修改时正文与锚点即该基线；revision 指纹供外部检查与同步跳过重复读取。 */
  get diskSnapshot(): PersistedSnapshot {
    return this.baseline;
  }

  /** 既有恢复草稿仍需保留时禁止自动整理正文；用户主动编辑和明确恢复仍由正常保存流程处理。 */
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

  /** 将所有会推进 revision 的持久化操作串行化，防止保存与元数据修改并发互撞。 */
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

  /** 编辑器只通知变化；延迟执行时读取最新快照，合并连续输入。 */
  changed(): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    if (!this.conflict) this.options.onStatus({ kind: 'dirty', message: translate('未保存') });
    // 未建档的空白草稿收到首个有效输入后立即建档，避免切走或关闭前遗失主题记录。
    if (!this.persisted && this.options.topic) {
      if (this.hasLocalChanges) void this.flush();
      return;
    }
    // 恢复快照采用节流：连续输入也要定期落下最新草稿，不能无限重置等待时间。
    if (!this.recoveryTimer) this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      void this.persistRecovery().catch(error => this.reportError(error));
    }, 120);
    this.timer = setTimeout(() => { void this.flush(); }, this.options.delay ?? 600);
  }

  /** 同一个文档只有一条保存链；保存期间的新输入由循环继续提交。 */
  flush(): Promise<boolean> {
    clearTimeout(this.timer);
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    if (this.pending) return this.pending;
    if (!this.persisted && !this.hasLocalChanges) return Promise.resolve(true);
    // 开始保存即使旧读取失效，避免其稍后将新基线回退到旧快照。
    this.externalGeneration += 1;
    let operation!: Promise<boolean>;
    operation = this.enqueueMutation(
      () => this.saveLatest(),
      () => { if (this.pending === operation) this.pending = null; },
    );
    this.pending = operation;
    return operation;
  }

  /**
   * 串行提交主题元数据更新（改名、改图标、归档/恢复）。
   * 仅推进 baseline.revision，不改写 baseline.text/anchors，因此不会与并发编辑冲突或丢失未保存内容。
   */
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
        // 仅推进基线版本号；未保存的正文与锚点仍相对旧基线保持 dirty，后续自动保存正常续写。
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
          // 其他窗口仅改了元数据时，沿用最新版本重试一次，避免误报正文冲突。
          const external = await this.readExternal();
          if (!this.adoptMetadata(external)) {
            await this.enterConflict(external);
            return false;
          }
          this.baseline = await this.writeSnapshot(snapshot);
        }
        this.preserveRecovery = false;
      }
      // 清除草稿也必须排在所有已提交的恢复写入之后，避免旧草稿复活。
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

  /** 监听或窗口聚焦触发外部检查；真实写入仍必须独立校验持久化基线。 */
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
        // 加载回调可能同步整理正文并安排保存，此时不能用外部快照覆盖真实的未保存状态。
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

  /** 同步提交必须穿过本地保存屏障；写入期间的新输入保留为草稿，不能被远端替换。 */
  async applySynchronized(expected: string, text: string): Promise<void> {
    if (!this.options.files) throw new Error('SYNC_UNSUPPORTED: 主题库不接受旧版文件同步写入');
    if (this.preserveRecovery) throw new Error('SYNC_BUSY: 请先完成输入或处理本机草稿');
    // 组合输入或画布编辑只是暂时推迟；保存失败仍需用户处理。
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
    // 普通自动保存调用只消费布尔结果，错误仍由当前同步调用向上传递。
    this.pending = operation.catch(() => false);
    try { await operation; } finally { this.pending = null; }
  }

  /** 用户选用外部/磁盘版本时先保留本地恢复快照（含待办身份），再替换编辑器内容。 */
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

  /** 明确保留本地时采用用户看到的外部基线，再次变更仍会触发冲突。 */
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
