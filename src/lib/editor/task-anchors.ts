/**
 * 文件职责：以 CodeMirror 事务字段维护不污染 Markdown 原文的稳定待办 UUID 锚点。
 * 定义范围：锚点契约、UUID 生成、坐标跟踪、显式移动身份注入及撤销历史反演。
 */
import { Facet, MapMode, StateEffect, StateField, type ChangeDesc, type EditorState, type Extension } from '@codemirror/state';
import { invertedEffects } from '@codemirror/commands';
import type { DocumentModel } from '../markdown';
import { documentField } from './state';

/**
 * 结构职责：标识文档中一条待办的持久化身份与当前 UTF-16 坐标范围。
 * 字段说明：from/to 对应 Lezer ListItem [from, to)，marker 为左方括号 `[` 偏移，
 * parentId 为最近待办祖先 ID（允许跨越中间普通列表项），无待办祖先时为 null。
 */
export interface TaskAnchor {
  id: string;
  from: number;
  marker: number;
  to: number;
  parentId: string | null;
}

/** 事务 effect 承载的轻量待办身份映射，仅依赖左方括号坐标定位，不依赖正文或标题。 */
export interface TaskAnchorIdentity {
  id: string;
  marker: number;
}

const emptyAnchors: readonly TaskAnchor[] = [];

function randomUuid(): string {
  const cryptoObj = globalThis.crypto;
  if (typeof cryptoObj?.randomUUID === 'function') return cryptoObj.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof cryptoObj?.getRandomValues === 'function') cryptoObj.getRandomValues(bytes);
  else for (let index = 0; index < 16; index++) bytes[index] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 函数职责：按文档变更映射任务左方括号坐标。
 * 约束条件：仅当 `[` 与 `]` 均未被删除或替换且标记宽度保持为 3 时保留身份；
 * 允许方括号内状态字符替换（如勾选/取消），拒绝删粘、整行覆盖和整页替换复用旧身份。
 */
export function mapTaskMarker(changes: ChangeDesc, marker: number): number | null {
  if (!Number.isInteger(marker) || marker < 0) return null;
  if (changes.empty) return marker;
  if (marker + 3 > changes.length) return null;
  const left = changes.mapPos(marker, 1, MapMode.TrackAfter);
  if (left === null) return null;
  const right = changes.mapPos(marker + 3, -1, MapMode.TrackBefore);
  return right === left + 3 ? left : null;
}

/** 将结构移动前的锚点列表按显式坐标映射转换为新文档上的身份列表。 */
export function mapTaskAnchors(anchors: readonly TaskAnchorIdentity[], mapMarker: (marker: number) => number | null): TaskAnchorIdentity[] {
  const mapped: TaskAnchorIdentity[] = [];
  for (const anchor of anchors) {
    const marker = mapMarker(anchor.marker);
    if (marker !== null) mapped.push({ id: anchor.id, marker });
  }
  return mapped;
}

function mapIdentities(identities: readonly TaskAnchorIdentity[], changes: ChangeDesc): readonly TaskAnchorIdentity[] {
  // CodeMirror 合并 sequential 事务时会对后段 effect 传入空 ChangeSet(b.changes.length)，
  // 其长度可能小于后段新文档；空变更直接原样返回，避免误裁已映射到新文档的坐标。
  return changes.empty ? identities : mapTaskAnchors(identities, marker => mapTaskMarker(changes, marker));
}

/** 显式设置事务完成后的待办身份映射；拖拽移动、归档整理、撤销历史和带锚点重载共享此通道。 */
export const setTaskAnchors = StateEffect.define<readonly TaskAnchorIdentity[]>({ map: mapIdentities });

const initialTaskAnchorsFacet = Facet.define<readonly TaskAnchor[] | undefined, readonly TaskAnchor[] | undefined>({
  combine: values => values[0],
});

/**
 * 函数职责：为给定文档模型按正文顺序生成全新的 UUID v4 待办锚点集合。
 * 实现思路：利用 Lezer ListItem 先序遍历与严格区间嵌套性质，单栈计算最近待办祖先。
 */
export function createTaskAnchors(model: DocumentModel): TaskAnchor[] {
  if (!model.tasks.length) return [];
  const anchors: TaskAnchor[] = [];
  const stack: TaskAnchor[] = [];
  for (const item of model.tasks) {
    while (stack.length && stack[stack.length - 1].to <= item.from) stack.pop();
    const anchor: TaskAnchor = {
      id: randomUuid(),
      from: item.from,
      marker: item.task!.from,
      to: item.to,
      parentId: stack.length ? stack[stack.length - 1].id : null,
    };
    anchors.push(anchor);
    stack.push(anchor);
  }
  return anchors;
}

/** 按初始持久化锚点严格匹配坐标（from 与 marker），无效、重复或缺失项生成新 UUID。 */
function reconcileInitialAnchors(model: DocumentModel, seed?: readonly TaskAnchor[]): readonly TaskAnchor[] {
  if (!model.tasks.length) return emptyAnchors;
  if (!seed?.length) return createTaskAnchors(model);
  const byMarker = new Map<number, TaskAnchor>();
  for (const entry of seed) {
    if (typeof entry.id !== 'string' || !entry.id || !Number.isInteger(entry.from) || !Number.isInteger(entry.marker) || entry.marker < 0) continue;
    if (!byMarker.has(entry.marker)) byMarker.set(entry.marker, entry);
  }
  const usedIds = new Set<string>();
  const anchors: TaskAnchor[] = [];
  const stack: TaskAnchor[] = [];
  for (const item of model.tasks) {
    while (stack.length && stack[stack.length - 1].to <= item.from) stack.pop();
    const marker = item.task!.from;
    const candidate = byMarker.get(marker);
    const id = candidate && candidate.from === item.from && !usedIds.has(candidate.id) ? candidate.id : randomUuid();
    usedIds.add(id);
    const anchor: TaskAnchor = {
      id,
      from: item.from,
      marker,
      to: item.to,
      parentId: stack.length ? stack[stack.length - 1].id : null,
    };
    anchors.push(anchor);
    stack.push(anchor);
  }
  return anchors;
}

/**
 * 普通文本编辑快路径：利用新旧列表按 marker 严格升序及 mapPos 单调性做双指针归并，
 * 无哈希表分配且复原未变动锚点对象引用，不在长文无关编辑上二次解析全文。
 */
function updateFromChanges(previous: readonly TaskAnchor[], changes: ChangeDesc, model: DocumentModel): readonly TaskAnchor[] {
  const next: TaskAnchor[] = [];
  const stack: TaskAnchor[] = [];
  let prevIndex = 0;
  let mappedIndex = -1;
  let mappedMarker: number | null = null;
  let changed = previous.length !== model.tasks.length;
  for (let taskIndex = 0; taskIndex < model.tasks.length; taskIndex++) {
    const item = model.tasks[taskIndex];
    const marker = item.task!.from;
    while (stack.length && stack[stack.length - 1].to <= item.from) stack.pop();
    while (prevIndex < previous.length) {
      if (mappedIndex !== prevIndex) {
        mappedIndex = prevIndex;
        mappedMarker = mapTaskMarker(changes, previous[prevIndex].marker);
      }
      if (mappedMarker === null || mappedMarker < marker) {
        prevIndex++;
        continue;
      }
      break;
    }
    let id: string;
    if (prevIndex < previous.length && mappedMarker === marker) {
      id = previous[prevIndex].id;
      prevIndex++;
    } else {
      id = randomUuid();
    }
    const parentId = stack.length ? stack[stack.length - 1].id : null;
    const existing = previous[taskIndex];
    const anchor = existing && existing.id === id && existing.from === item.from && existing.marker === marker && existing.to === item.to && existing.parentId === parentId
      ? existing
      : (changed = true, { id, from: item.from, marker, to: item.to, parentId });
    next.push(anchor);
    stack.push(anchor);
  }
  return changed ? next : previous;
}

/** 显式身份更新路径：优先采用 effect 传入的坐标身份，未覆盖条目仅在方括号未被替换时回退到既有映射。 */
function updateWithExplicit(
  previous: readonly TaskAnchor[],
  changes: ChangeDesc | null,
  explicit: readonly TaskAnchorIdentity[],
  model: DocumentModel,
): readonly TaskAnchor[] {
  const validMarkers = new Set(model.tasks.map(item => item.task!.from));
  const byMarker = new Map<number, string>();
  const usedIds = new Set<string>();
  for (const entry of explicit) {
    if (typeof entry.id !== 'string' || !entry.id || !Number.isInteger(entry.marker) || !validMarkers.has(entry.marker)) continue;
    if (byMarker.has(entry.marker) || usedIds.has(entry.id)) continue;
    byMarker.set(entry.marker, entry.id);
    usedIds.add(entry.id);
  }
  if (byMarker.size < model.tasks.length && previous.length) {
    for (const anchor of previous) {
      if (usedIds.has(anchor.id)) continue;
      const mapped = changes ? mapTaskMarker(changes, anchor.marker) : anchor.marker;
      if (mapped === null || !validMarkers.has(mapped) || byMarker.has(mapped)) continue;
      byMarker.set(mapped, anchor.id);
      usedIds.add(anchor.id);
    }
  }
  const next: TaskAnchor[] = [];
  const stack: TaskAnchor[] = [];
  let changed = previous.length !== model.tasks.length;
  for (let taskIndex = 0; taskIndex < model.tasks.length; taskIndex++) {
    const item = model.tasks[taskIndex];
    const marker = item.task!.from;
    while (stack.length && stack[stack.length - 1].to <= item.from) stack.pop();
    const id = byMarker.get(marker) ?? randomUuid();
    const parentId = stack.length ? stack[stack.length - 1].id : null;
    const existing = previous[taskIndex];
    const anchor = existing && existing.id === id && existing.from === item.from && existing.marker === marker && existing.to === item.to && existing.parentId === parentId
      ? existing
      : (changed = true, { id, from: item.from, marker, to: item.to, parentId });
    next.push(anchor);
    stack.push(anchor);
  }
  return changed ? next : previous;
}

export const taskAnchorsField = StateField.define<readonly TaskAnchor[]>({
  create(state) {
    return reconcileInitialAnchors(state.field(documentField), state.facet(initialTaskAnchorsFacet));
  },
  update(previous, transaction) {
    let explicit: readonly TaskAnchorIdentity[] | null = null;
    for (const effect of transaction.effects) {
      if (effect.is(setTaskAnchors)) explicit = effect.value;
    }
    if (!transaction.docChanged && !explicit) return previous;
    const model = transaction.state.field(documentField);
    if (!model.tasks.length) return previous.length ? emptyAnchors : previous;
    if (!explicit) return updateFromChanges(previous, transaction.changes, model);
    return updateWithExplicit(previous, transaction.docChanged ? transaction.changes : null, explicit, model);
  },
});

export const taskAnchorHistory: Extension = invertedEffects.of(transaction => {
  const explicit = transaction.effects.some(effect => effect.is(setTaskAnchors));
  if (!transaction.docChanged && !explicit) return [];
  const before = transaction.startState.field(taskAnchorsField);
  if (!explicit) {
    // 身份顺序不变时，撤销文本即可还原坐标，避免 CodeMirror 合并连续输入时为每个字符保留整张锚点表。
    const after = transaction.state.field(taskAnchorsField);
    if (before.length === after.length && before.every((anchor, index) => anchor.id === after[index].id)) return [];
  }
  return [setTaskAnchors.of(before)];
});

/** 挂载待办锚点字段、历史反演及可选持久化初始身份。 */
export function taskAnchorsExtension(taskAnchors?: readonly TaskAnchor[]): Extension {
  return taskAnchors ? [initialTaskAnchorsFacet.of(taskAnchors), taskAnchorsField, taskAnchorHistory] : [taskAnchorsField, taskAnchorHistory];
}

/** 读取与当前 EditorState 同步的只读待办锚点快照，按正文顺序排列。 */
export function getTaskAnchors(state: EditorState): readonly TaskAnchor[] {
  return state.field(taskAnchorsField);
}
