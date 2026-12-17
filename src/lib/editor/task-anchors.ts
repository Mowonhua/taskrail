import { Facet, MapMode, StateEffect, StateField, type ChangeDesc, type EditorState, type Extension } from '@codemirror/state';
import { invertedEffects } from '@codemirror/commands';
import type { DocumentModel } from '../markdown';
import { documentField } from './state';

export interface TaskAnchor {
  id: string;
  from: number;
  marker: number;
  to: number;
  parentId: string | null;
}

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

export function mapTaskMarker(changes: ChangeDesc, marker: number): number | null {
  if (!Number.isInteger(marker) || marker < 0) return null;
  if (changes.empty) return marker;
  if (marker + 3 > changes.length) return null;
  const left = changes.mapPos(marker, 1, MapMode.TrackAfter);
  if (left === null) return null;
  const right = changes.mapPos(marker + 3, -1, MapMode.TrackBefore);
  return right === left + 3 ? left : null;
}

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

export const setTaskAnchors = StateEffect.define<readonly TaskAnchorIdentity[]>({ map: mapIdentities });

const initialTaskAnchorsFacet = Facet.define<readonly TaskAnchor[] | undefined, readonly TaskAnchor[] | undefined>({
  combine: values => values[0],
});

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

export function taskAnchorsExtension(taskAnchors?: readonly TaskAnchor[]): Extension {
  return taskAnchors ? [initialTaskAnchorsFacet.of(taskAnchors), taskAnchorsField, taskAnchorHistory] : [taskAnchorsField, taskAnchorHistory];
}

export function getTaskAnchors(state: EditorState): readonly TaskAnchor[] {
  return state.field(taskAnchorsField);
}
