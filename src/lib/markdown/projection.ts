import type { DocumentModel, HiddenRange, ListItem, TaskSearchResult } from './types';
import { afterLine } from './parse';
import { archiveSections } from './archive';

const archiveStates = new WeakMap<DocumentModel, Map<number, boolean>>();
const completionStates = new WeakMap<DocumentModel, Map<number, boolean>>();
const completedGroupCache = new WeakMap<DocumentModel, HiddenRange[]>();
export function completedChildGroups(model: DocumentModel): HiddenRange[] {
  const cached = completedGroupCache.get(model);
  if (cached) return cached;
  const withinTask = new Map<number, boolean>();
  const counts = new Map<number, number>();
  for (const item of [...model.items].reverse()) counts.set(item.from, Number(!!item.task) + item.children.reduce((count, from) => count + (counts.get(from) ?? 0), 0));
  const groups: (HiddenRange & { listFrom: number })[] = [];
  const lastGroups = new Map<string, typeof groups[number]>();
  for (const item of model.items) {
    const nested = item.parentFrom !== null && !!withinTask.get(item.parentFrom);
    withinTask.set(item.from, nested || !!item.task);
    if (!nested || !taskIsComplete(model, item) || !/^[ \t>]*$/.test(model.text.slice(item.moveFrom, item.from))) continue;
    const identity = `${item.parentFrom}:${item.listFrom}`;
    const previous = lastGroups.get(identity);
    if (previous && previous.parentFrom === item.parentFrom && previous.listFrom === item.listFrom && previous.to === item.moveFrom) {
      previous.to = item.moveTo; previous.count += counts.get(item.from)!;
    } else {
      const group = { from: item.moveFrom, to: item.moveTo, parentFrom: item.parentFrom, count: counts.get(item.from)!, listFrom: item.listFrom };
      groups.push(group); lastGroups.set(identity, group);
    }
  }
  const result: HiddenRange[] = [];
  for (const group of groups.sort((a, b) => a.from - b.from || b.to - a.to)) {
    if (result.at(-1) && result.at(-1)!.from <= group.from && result.at(-1)!.to >= group.to) continue;
    result.push({ from: group.from, to: group.to, parentFrom: group.parentFrom, count: group.count });
  }
  completedGroupCache.set(model, result);
  return result;
}
function completedItems(model: DocumentModel): Map<number, boolean> {
  const cached = completionStates.get(model);
  if (cached) return cached;
  const incomplete = new Set<number>();
  const completed = new Map<number, boolean>();
  for (let index = model.items.length - 1; index >= 0; index--) {
    const item = model.items[index];
    if (item.task && !item.task.checked) incomplete.add(item.from);
    completed.set(item.from, !!item.task?.checked && !incomplete.has(item.from));
    if (incomplete.has(item.from) && item.parentFrom !== null) incomplete.add(item.parentFrom);
  }
  completionStates.set(model, completed);
  return completed;
}
function archivedItems(model: DocumentModel): Map<number, boolean> {
  const cached = archiveStates.get(model);
  if (cached) return cached;
  const completed = completedItems(model);
  const archived = new Map<number, boolean>();
  const taskAncestors = new Map<number, boolean>();
  for (const item of model.items) {
    const hasTaskAncestor = item.parentFrom !== null && !!taskAncestors.get(item.parentFrom);
    archived.set(item.from, (!hasTaskAncestor && !!completed.get(item.from)) || (item.parentFrom !== null && !!archived.get(item.parentFrom)));
    taskAncestors.set(item.from, hasTaskAncestor || !!item.task);
  }
  archiveStates.set(model, archived);
  return archived;
}
function mergeRanges(ranges: HiddenRange[]): HiddenRange[] {
  const merged: HiddenRange[] = [];
  for (const range of ranges.sort((a,b)=>a.from-b.from || b.to-a.to)) {
    if (range.from >= range.to) continue;
    const previous = merged.at(-1);
    if (previous && range.from < previous.to) { previous.to = Math.max(previous.to, range.to); previous.count += range.count; }
    else merged.push({ ...range });
  }
  return merged;
}
export function getHiddenRanges(model: DocumentModel, mode: 'todo' | 'archive' | 'source'): HiddenRange[] {
  if (mode === 'source') return [];
  const archived = archivedItems(model);
  const completedRoots = model.tasks.filter(item => archived.get(item.from) && (item.parentFrom === null || !archived.get(item.parentFrom)));
  if (mode === 'todo') return mergeRanges([
    ...completedRoots.map(item => ({ from: item.moveFrom, to: item.moveTo, parentFrom: item.parentFrom, count: 1 })),
    ...archiveSections(model).map(section => ({
      from: section.from,
      to: model.tasks.some(item => item.from >= section.headingTo && item.to <= section.to && !archived.get(item.from)) ? section.headingTo : section.to,
      parentFrom: null, count: 0,
    })),
  ]);
  const byFrom = new Map(model.items.map(item => [item.from,item]));
  const visible: HiddenRange[] = [];
  const keep = (from: number, to: number): void => { visible.push({ from, to, parentFrom: null, count: 0 }); };
  for (const item of completedRoots) {
    keep(item.moveFrom, item.moveTo);
    let parentFrom = item.parentFrom;
    while (parentFrom !== null) {
      const parent = byFrom.get(parentFrom)!; keep(parent.moveFrom, afterLine(model.text,parent.firstLineTo)); parentFrom = parent.parentFrom;
    }
    let level = 7;
    for (let index = model.headings.length - 1; index >= 0; index--) {
      const heading = model.headings[index];
      if (heading.from < item.from && heading.level < level) { keep(heading.from, afterLine(model.text,heading.to)); level = heading.level; }
    }
  }
  const hidden: HiddenRange[] = [];
  let position = 0;
  for (const range of mergeRanges(visible)) {
    if (position < range.from) hidden.push({ from: position, to: range.from, parentFrom: null, count: 0 });
    position = range.to;
  }
  if (position < model.text.length) hidden.push({ from: position, to: model.text.length, parentFrom: null, count: 0 });
  return hidden;
}
export function searchTasks(model: DocumentModel, query: string, includeArchived = false): TaskSearchResult[] {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  const archived = archivedItems(model);
  const results: TaskSearchResult[] = [];
  const nested = new Map<number, ListItem[]>();
  const ancestors: ListItem[] = [];
  const ancestorTos = new Map<number, number[]>();
  for (const task of model.tasks) {
    while (ancestors.length && task.from >= ancestors.at(-1)!.to) ancestors.pop();
    const parent = ancestors.at(-1);
    if (parent) { const children = nested.get(parent.from) ?? []; children.push(task); nested.set(parent.from, children); }
    ancestorTos.set(task.from, ancestors.map(ancestor => ancestor.to));
    ancestors.push(task);
  }
  let headingIndex = -1;
  for (const item of model.tasks) {
    while (headingIndex + 1 < model.headings.length && model.headings[headingIndex + 1].from < item.from) headingIndex++;
    const isArchived = !!archived.get(item.from);
    if (!includeArchived && isArchived) continue;
    let body = '';
    let position = item.contentFrom;
    for (const child of nested.get(item.from) ?? []) {
      body += model.text.slice(position, Math.max(position, child.moveFrom));
      position = child.moveTo;
    }
    body += model.text.slice(Math.min(position, item.to), item.to);
    const normalized = body.toLocaleLowerCase();
    if (!terms.every(term => normalized.includes(term))) continue;
    const chain = ancestorTos.get(item.from)!;
    results.push({ item, from: item.from, to: item.to, title: model.text.slice(item.contentFrom,item.firstLineTo), excerpt: body.replace(/\s+/g,' ').slice(0,200), heading: model.headings[headingIndex]?.text ?? '', archived: isArchived, depth: chain.length, ancestorTos: chain });
  }
  return results;
}
const foldIdentities = new WeakMap<DocumentModel, Map<string, number>>();
export function foldKey(model: DocumentModel, item: ListItem): string {
  let counts = foldIdentities.get(model);
  if (!counts) {
    counts = new Map();
    for (const entry of model.items) { const content=model.text.slice(entry.from,entry.to); counts.set(content,(counts.get(content)??0)+1); }
    foldIdentities.set(model, counts);
  }
  const content = model.text.slice(item.from,item.to);
  return counts.get(content) === 1 ? `item:${content}` : '';
}
export function taskIsArchived(model: DocumentModel, item: ListItem): boolean { return archivedItems(model).get(item.from) ?? false; }

export function taskIsComplete(model: DocumentModel, item: ListItem): boolean { return completedItems(model).get(item.from) ?? false; }
