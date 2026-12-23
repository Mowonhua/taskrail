import type { DocumentModel, ListItem, TextChange } from './types';
import { afterLine, itemsByFrom, lineStart, parseDocument } from './parse';
import { completedItems, taskIsArchived } from './projection';

export interface ArchiveSection { from: number; headingTo: number; to: number }

export interface ArchiveLayoutPlan {
  changes: TextChange[];
  model: DocumentModel;
  itemMap: ReadonlyMap<number, number>;
  taskMarkerMap: ReadonlyMap<number, number>;
  reordered: boolean;
}

const archiveMarker = '<!-- taskrail:archive -->';
type Heading = DocumentModel['headings'][number];

interface PositionMark {
  kind: 0 | 1;
  source: number;
  offset: number;
}

interface TrackedText {
  text: string;
  marks: readonly PositionMark[];
}

const emptyMarks: readonly PositionMark[] = [];
function plain(text: string): TrackedText { return { text, marks: emptyMarks }; }

function initialTracked(model: DocumentModel): TrackedText {
  const marks: PositionMark[] = [];
  for (const item of model.items) {
    marks.push({ kind: 0, source: item.from, offset: item.from });
    if (item.task) marks.push({ kind: 1, source: item.task.from, offset: item.task.from });
  }
  return { text: model.text, marks };
}

function lowerBound(marks: readonly PositionMark[], offset: number): number {
  let low = 0; let high = marks.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (marks[middle].offset < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function sliceTracked(source: TrackedText, from: number, to = source.text.length): TrackedText {
  const text = source.text.slice(from, to);
  if (!source.marks.length || from >= to) return { text, marks: emptyMarks };
  const marks: PositionMark[] = [];
  for (let index = lowerBound(source.marks, from); index < source.marks.length && source.marks[index].offset < to; index++) {
    const mark = source.marks[index];
    marks.push({ kind: mark.kind, source: mark.source, offset: mark.offset - from });
  }
  return { text, marks };
}

function concatTracked(...parts: readonly (TrackedText | string)[]): TrackedText {
  let text = '';
  const marks: PositionMark[] = [];
  for (const part of parts) {
    if (typeof part === 'string') { text += part; continue; }
    if (part.marks.length) {
      const base = text.length;
      for (const mark of part.marks) marks.push({ kind: mark.kind, source: mark.source, offset: base + mark.offset });
    }
    text += part.text;
  }
  return { text, marks };
}

interface HeadingGroup { heading: Heading | null; title: string; body: TrackedText; children: HeadingGroup[]; changed?: boolean }

const rootHeadingCache = new WeakMap<DocumentModel, Heading[]>();
function rootHeadings(model: DocumentModel): Heading[] {
  const cached = rootHeadingCache.get(model);
  if (cached) return cached;
  const roots = new Set<number>();
  for (let node = model.tree.topNode.firstChild; node; node = node.nextSibling) {
    if (/^(ATX|Setext)Heading[1-6]$/.test(node.name)) roots.add(node.from);
  }
  const headings = model.headings.filter(heading => roots.has(heading.from));
  rootHeadingCache.set(model, headings);
  return headings;
}

function headingPath(model: DocumentModel, position: number, from = 0): Heading[] {
  const path: Heading[] = [];
  for (const heading of rootHeadings(model)) {
    if (heading.from < from) continue;
    if (heading.from >= position) break;
    while (path.length && path.at(-1)!.level >= heading.level) path.pop();
    path.push(heading);
  }
  return path.filter(heading => heading.level > 1);
}

function headingGroups(source: TrackedText): HeadingGroup {
  const text = source.text;
  const model = parseDocument(text);
  const root: HeadingGroup = { heading: null, title: '', body: plain(''), children: [] };
  const stack = [root];
  let position = 0;
  for (const heading of rootHeadings(model)) {
    const headingFrom = lineStart(text, heading.from);
    if (headingFrom > position) stack.at(-1)!.body = concatTracked(stack.at(-1)!.body, sliceTracked(source, position, headingFrom));
    while (stack.at(-1)!.heading && stack.at(-1)!.heading!.level >= heading.level) stack.pop();
    position = afterLine(text, heading.to);
    const group: HeadingGroup = { heading, title: text.slice(headingFrom, position), body: plain(''), children: [] };
    stack.at(-1)!.children.push(group); stack.push(group);
  }
  if (position < text.length) stack.at(-1)!.body = concatTracked(stack.at(-1)!.body, sliceTracked(source, position));
  return root;
}

const pathCountCache = new WeakMap<DocumentModel, Map<number, Map<string, number>>>();
function placeInHeadingGroup(root: HeadingGroup, path: Heading[], body: TrackedText, model: DocumentModel, first: boolean, created: Map<number, HeadingGroup>): void {
  const newline = model.text.includes('\r\n') ? '\r\n' : '\n';
  const sections = archiveSections(model);
  const section = path.length ? sections.find(section => path[0].from >= section.headingTo && path[0].from < section.to) : undefined;
  const floor = section?.headingTo ?? 0;
  const countsByPartition = pathCountCache.get(model) ?? new Map<number, Map<string, number>>();
  pathCountCache.set(model, countsByPartition);
  let counts = countsByPartition.get(floor);
  const identity = (headings: Heading[]): string => JSON.stringify(headings.map(heading => [heading.level, heading.text]));
  if (!counts) {
    counts = new Map();
    const stack: Heading[] = [];
    for (const heading of rootHeadings(model)) {
      if (section ? heading.from < floor || heading.from >= section.to : sections.some(section => heading.from >= section.from && heading.from < section.to)) continue;
      while (stack.length && stack.at(-1)!.level >= heading.level) stack.pop();
      stack.push(heading);
      if (heading.level === 1) continue;
      const key = identity(stack.filter(heading => heading.level > 1)); counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    countsByPartition.set(floor, counts);
  }
  root.changed = true;
  let group = root;
  for (let index = 0; index < path.length; index++) {
    const heading = path[index];
    const candidates = group.children.flatMap(child => child.heading!.level === 1
      ? child.children.map(entry => ({ entry, parent: child })) : [{ entry: child, parent: group }])
      .filter(({ entry }) => entry.heading!.level === heading.level && entry.heading!.text === heading.text);
    let target = created.get(heading.from);
    if (!target && counts.get(identity(path.slice(0, index + 1))) === 1 && candidates.length === 1) {
      target = candidates[0].entry; candidates[0].parent.changed = true;
    }
    if (!target) {
      const title = model.text.slice(lineStart(model.text, heading.from), afterLine(model.text, heading.to));
      target = { heading, title: title.endsWith('\n') ? title : title + newline, body: plain(newline), children: [] };
      if (first) group.children.unshift(target); else group.children.push(target);
      group.changed = true;
    }
    created.set(heading.from, target); group = target; group.changed = true;
  }
  if (first) {
    const leading = group.body.text.match(/^(?:[ \t]*\r?\n)*/)?.[0] ?? '';
    const existing = sliceTracked(group.body, leading.length);
    group.body = concatTracked(
      path.length ? newline : leading,
      body,
      existing.text ? concatTracked(body.text.endsWith('\n') ? '' : newline, existing) : '',
    );
  } else {
    group.body = /^[\s]*$/.test(group.body.text)
      ? concatTracked(path.length ? newline : '', body)
      : concatTracked(group.body, blockSeparator(group.body.text, body.text, newline), body);
  }
  group.changed = true;
}

function blockSeparator(left: string, right: string, newline: string): string {
  if (!left || !right || /\r?\n[ \t]*\r?\n$/.test(left)) return '';
  if (left.endsWith('\n')) return right.startsWith('\n') ? '' : newline;
  return right.startsWith('\n') ? newline : newline + newline;
}

function renderHeadingGroups(group: HeadingGroup, newline: string): TrackedText {
  const parts: (TrackedText | string)[] = [];
  let text = '';
  const appendPart = (part: TrackedText | string): void => {
    const value = typeof part === 'string' ? part : part.text;
    if (!value) return;
    parts.push(part);
    text += value;
  };
  appendPart(group.title);
  appendPart(group.body);
  let previousChanged = !!group.changed;
  for (const child of group.children) {
    const rendered = renderHeadingGroups(child, newline);
    if (previousChanged || child.changed) appendPart(blockSeparator(text, rendered.text, newline));
    appendPart(rendered);
    previousChanged = !!child.changed;
  }
  return concatTracked(...parts);
}

export function archiveSections(model: DocumentModel): ArchiveSection[] {
  if (!model.headings.some(heading => heading.level === 1 && heading.text === '归档')) return [];
  const comments = new Set<number>();
  for (let node = model.tree.topNode.firstChild; node; node = node.nextSibling) {
    if (node.name === 'CommentBlock') comments.add(node.from);
  }
  const headings = rootHeadings(model).filter(heading => heading.level === 1);
  return headings.flatMap((heading, index) => {
    if (heading.text !== '归档') return [];
    let headingTo = afterLine(model.text, heading.to);
    const markerTo = afterLine(model.text, headingTo);
    const marked = comments.has(headingTo) && model.text.slice(headingTo, markerTo).replace(/\r?\n$/, '') === archiveMarker;
    if (marked) headingTo = markerTo;
    const next = marked ? headings.slice(index + 1).find(heading => heading.text === '归档') : headings[index + 1];
    return [{ from: lineStart(model.text, heading.from), headingTo, to: next ? lineStart(model.text, next.from) : model.text.length }];
  });
}

function withoutTracked(source: TrackedText, from: number, to: number, removed: readonly { from: number; to: number; insert?: TrackedText | string }[]): TrackedText {
  let position = from;
  const parts: (TrackedText | string)[] = [];
  for (const range of [...removed].sort((a, b) => a.from - b.from || b.to - a.to)) {
    if (range.to <= position || range.from >= to) continue;
    const sliceTo = Math.max(position, range.from);
    if (sliceTo > position) parts.push(sliceTracked(source, position, sliceTo));
    if (range.from >= position && range.insert) parts.push(range.insert);
    position = Math.min(to, Math.max(position, range.to));
  }
  if (position < to) parts.push(sliceTracked(source, position, to));
  return concatTracked(...parts);
}

function promoteTracked(tracked: TrackedText, item: ListItem, source: string): TrackedText {
  const prefix = source.slice(item.moveFrom, item.markerFrom);
  if (prefix.includes('>') || !prefix.length) return tracked;
  const text = tracked.text;
  let result = '';
  let lineStartPos = 0;
  let totalRemoved = 0;
  let markIndex = 0;
  const marks: PositionMark[] = [];
  while (lineStartPos < text.length) {
    const nl = text.indexOf('\n', lineStartPos);
    const lineEndPos = nl < 0 ? text.length : nl + 1;
    let spaces = 0;
    while (lineStartPos + spaces < lineEndPos && (text[lineStartPos + spaces] === ' ' || text[lineStartPos + spaces] === '\t')) spaces++;
    const removed = Math.min(spaces, prefix.length);
    result += text.slice(lineStartPos + removed, lineEndPos);
    while (markIndex < tracked.marks.length && tracked.marks[markIndex].offset < lineEndPos) {
      const mark = tracked.marks[markIndex++];
      const shift = totalRemoved + Math.min(mark.offset - lineStartPos, removed);
      marks.push({ kind: mark.kind, source: mark.source, offset: mark.offset - shift });
    }
    totalRemoved += removed;
    if (nl < 0) break;
    lineStartPos = nl + 1;
  }
  return { text: result, marks };
}

function buildLayoutMaps(tracked: TrackedText, candidate: DocumentModel): { itemMap: Map<number, number>; taskMarkerMap: Map<number, number> } | null {
  const validItems = new Set(candidate.items.map(item => item.from));
  const validMarkers = new Set(candidate.tasks.map(item => item.task!.from));
  const itemMap = new Map<number, number>();
  const taskMarkerMap = new Map<number, number>();
  const usedMarkers = new Set<number>();
  for (const mark of tracked.marks) {
    if (mark.kind === 0) {
      if (validItems.has(mark.offset)) itemMap.set(mark.source, mark.offset);
    } else if (validMarkers.has(mark.offset) && !usedMarkers.has(mark.offset)) {
      usedMarkers.add(mark.offset);
      taskMarkerMap.set(mark.source, mark.offset);
    }
  }
  return taskMarkerMap.size === candidate.tasks.length ? { itemMap, taskMarkerMap } : null;
}

export function planArchiveLayout(model: DocumentModel, completedFrom: readonly number[] = []): ArchiveLayoutPlan | null {
  if (!completedItems(model).size && !archiveSections(model).length) return null;
  const sorted = sortCompletedChildren(model, new Set(completedFrom));
  if (sorted.tracked.text !== model.text || sorted.reordered) {
    const next = sorted.tracked.text === model.text ? model : parseDocument(sorted.tracked.text);
    if (next.tasks.length !== model.tasks.length) return null;
    const stage1 = buildLayoutMaps(sorted.tracked, next);
    if (!stage1) return null;
    const stage2 = planArchiveLayout(next);
    if (!stage2) {
      return {
        changes: textDifference(model.text, sorted.tracked.text),
        model: next,
        itemMap: stage1.itemMap,
        taskMarkerMap: stage1.taskMarkerMap,
        reordered: sorted.reordered,
      };
    }
    const itemMap = new Map<number, number>();
    for (const [from, middle] of stage1.itemMap) {
      const target = stage2.itemMap.get(middle);
      if (target !== undefined) itemMap.set(from, target);
    }
    const taskMarkerMap = new Map<number, number>();
    for (const [from, middle] of stage1.taskMarkerMap) {
      const target = stage2.taskMarkerMap.get(middle);
      if (target !== undefined) taskMarkerMap.set(from, target);
    }
    if (taskMarkerMap.size !== stage2.model.tasks.length) return null;
    return {
      changes: textDifference(model.text, stage2.model.text),
      model: stage2.model,
      itemMap,
      taskMarkerMap,
      reordered: sorted.reordered || stage2.reordered,
    };
  }
  const sections = archiveSections(model);
  const byFrom = itemsByFrom(model);
  const completed = model.tasks.filter(item => taskIsArchived(model, item)
    && (item.parentFrom === null || !taskIsArchived(model, byFrom.get(item.parentFrom)!)));
  if (!sections.length && !completed.length) return null;
  const inArchive = (item: ListItem): boolean => sections.some(section => item.from >= section.headingTo && item.to <= section.to);
  const restored = model.tasks.filter(item => {
    if (!inArchive(item) || taskIsArchived(model, item)) return false;
    let parent = item.parentFrom;
    while (parent !== null) {
      const ancestor = byFrom.get(parent)!;
      if (ancestor.task && !taskIsArchived(model, ancestor)) return false;
      parent = ancestor.parentFrom;
    }
    return true;
  });
  const newline = model.text.includes('\r\n') ? '\r\n' : '\n';
  if (sections.length === 1 && sections[0].to === model.text.length && !restored.length && completed.every(inArchive)) {
    // 归档结构与分隔已规范且无待搬运任务时直接退出，避免普通长文编辑重复解析正文与归档章节。
    const section = sections[0];
    const archivedHeadings = rootHeadings(model).filter(heading => heading.from >= section.headingTo && heading.from < section.to);
    const hasH1 = archivedHeadings.some(heading => heading.level === 1);
    const needsRootPromote = model.items.some(item => inArchive(item) && item.parentFrom === null
      && item.markerFrom > item.moveFrom && !model.text.slice(item.moveFrom, item.markerFrom).includes('>'));
    const alreadyMarked = model.text.slice(afterLine(model.text, section.from), section.headingTo).trim() === archiveMarker;
    const expectedPrefix = '# 归档' + newline + (archivedHeadings.length > 0 || alreadyMarked ? archiveMarker + newline : '');
    const activeText = model.text.slice(0, section.from);
    const archivedText = model.text.slice(section.headingTo, section.to);
    if (!hasH1 && !needsRootPromote && model.text.slice(section.from, section.headingTo) === expectedPrefix
      && (!activeText || /\r?\n[ \t]*\r?\n$/.test(activeText))
      && (!archivedText || /^\r?\n/.test(archivedText))) {
      return null;
    }
  }
  const source = initialTracked(model);
  const range = (item: ListItem): { from: number; to: number; insert?: string } => {
    const sharesParentLine = !/^[ \t>]*$/.test(model.text.slice(item.moveFrom, item.from));
    return { from: sharesParentLine ? item.from : item.moveFrom, to: item.moveTo, insert: sharesParentLine ? newline : '' };
  };
  const append = (left: TrackedText, right: TrackedText): TrackedText =>
    !left.text ? right : !right.text ? left : concatTracked(left, left.text.endsWith('\n') ? '' : newline, right);
  let active = withoutTracked(source, 0, model.text.length, [...sections, ...completed.filter(item => !inArchive(item)).map(range)]);
  if (restored.length) {
    const activeGroups = headingGroups(active);
    const restoredGroups = new Map<number, HeadingGroup>();
    let unheadedRestored = plain('');
    for (const item of restored) {
      const body = withoutTracked(source, range(item).from, item.moveTo, completed.filter(child => child.from > item.from && child.to <= item.to).map(range));
      const section = sections.find(section => item.from >= section.headingTo && item.to <= section.to)!;
      const path = headingPath(model, item.moveFrom, section.headingTo);
      const promoted = promoteTracked(body, item, model.text);
      if (path.length) placeInHeadingGroup(activeGroups, path, promoted, model, false, restoredGroups);
      else unheadedRestored = append(unheadedRestored, promoted);
    }
    const project = unheadedRestored.text ? activeGroups.children.find(child => child.heading!.level === 1) : undefined;
    if (project) {
      const leading = project.body.text.match(/^(?:[ \t]*\r?\n)*/)?.[0] ?? '';
      const existing = sliceTracked(project.body, leading.length);
      const separator = !existing.text ? '' : /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/.test(existing.text)
        ? (unheadedRestored.text.endsWith('\n') ? '' : newline)
        : blockSeparator(unheadedRestored.text, existing.text, newline);
      project.body = concatTracked(leading, unheadedRestored, separator, existing);
      project.changed = true;
      active = renderHeadingGroups(activeGroups, newline);
    } else {
      const renderedActive = renderHeadingGroups(activeGroups, newline);
      active = concatTracked(unheadedRestored, blockSeparator(unheadedRestored.text, renderedActive.text, newline), renderedActive);
    }
  }
  const archivedGroups = headingGroups(plain(''));
  for (const section of sections) {
    const rootIndent = model.items.filter(item => inArchive(item) && item.parentFrom === null && !restored.includes(item)).map(item => ({
      ...range(item), insert: promoteTracked(withoutTracked(source, range(item).from, item.moveTo, restored.map(range)), item, model.text),
    }));
    const existing = headingGroups(withoutTracked(source, section.headingTo, section.to, [...restored.map(range), ...rootIndent]));
    const children: HeadingGroup[] = [];
    for (const child of existing.children) {
      if (child.heading!.level !== 1) { children.push(child); continue; }
      existing.body = append(existing.body, child.body);
      children.push(...child.children); existing.changed = true;
    }
    existing.children = children;
    archivedGroups.body = append(archivedGroups.body, existing.body);
    archivedGroups.children.push(...existing.children);
    if (existing.changed || (sections.length > 1 && existing.children.length)) archivedGroups.changed = true;
  }
  const createdGroups = new Map<number, HeadingGroup>();
  for (const item of [...completed].reverse()) {
    if (inArchive(item) && !restored.some(parent => item.from > parent.from && item.to <= parent.to)) continue;
    const section = sections.find(section => item.from >= section.headingTo && item.to <= section.to);
    const path = headingPath(model, range(item).from, section?.headingTo);
    placeInHeadingGroup(archivedGroups, path, promoteTracked(sliceTracked(source, range(item).from, item.moveTo), item, model.text), model, true, createdGroups);
  }
  const previousRoots = [...archivedGroups.children];
  archivedGroups.children.sort((left, right) => right.heading!.level - left.heading!.level);
  if (archivedGroups.children.some((group, index) => group !== previousRoots[index])) archivedGroups.changed = true;
  let archived = renderHeadingGroups(archivedGroups, newline);
  const marked = archivedGroups.children.length > 0 || sections.some(section => model.text.slice(afterLine(model.text, section.from), section.headingTo).trim() === archiveMarker);
  if (active.text && !active.text.endsWith('\n')) active = concatTracked(active, newline);
  if (active.text && !/\r?\n[ \t]*\r?\n$/.test(active.text)) active = concatTracked(active, newline);
  if (archived.text && !/^\r?\n/.test(archived.text)) archived = concatTracked(newline, archived);
  const prefix = '# 归档' + newline + (marked ? archiveMarker + newline : '');
  const result = concatTracked(active, prefix, archived);
  if (result.text === model.text) return null;
  const candidate = parseDocument(result.text);
  const candidateSections = archiveSections(candidate);
  if (candidateSections.length !== 1 || candidateSections[0].from !== active.text.length
    || candidateSections[0].headingTo !== active.text.length + prefix.length || candidateSections[0].to !== result.text.length
    || candidate.tasks.length !== model.tasks.length) return null;
  const maps = buildLayoutMaps(result, candidate);
  if (!maps) return null;
  return {
    changes: textDifference(model.text, result.text),
    model: candidate,
    itemMap: maps.itemMap,
    taskMarkerMap: maps.taskMarkerMap,
    reordered: true,
  };
}

export function normalizeArchiveChanges(model: DocumentModel, completedFrom: readonly number[] = []): TextChange[] {
  return planArchiveLayout(model, completedFrom)?.changes ?? [];
}

function textDifference(source: string, result: string): TextChange[] {
  if (source === result) return [];
  let from = 0;
  while (from < source.length && from < result.length && source[from] === result[from]) from++;
  let oldTo = source.length;
  let newTo = result.length;
  while (oldTo > from && newTo > from && source[oldTo - 1] === result[newTo - 1]) { oldTo--; newTo--; }
  return [{ from, to: oldTo, insert: result.slice(from, newTo) }];
}

function sortCompletedChildren(model: DocumentModel, recent: ReadonlySet<number>): { tracked: TrackedText; reordered: boolean } {
  const completed = completedItems(model);
  const rank = (item: ListItem) => {
    if (!completed.has(item.from)) return 0;
    return recent.has(item.from) ? 1 : 2;
  };
  // 已有顺序符合要求时，无需收集各级兄弟列表或为它们创建排序副本。
  const lastRank = new Map<number, number>();
  const needsSort = model.items.some(item => {
    if (item.parentFrom === null) return false;
    const current = rank(item);
    if (current < (lastRank.get(item.listFrom) ?? 0)) return true;
    if (current) lastRank.set(item.listFrom, current);
    return false;
  });
  if (!needsSort) return { tracked: plain(model.text), reordered: false };
  const groups = new Map<number | null, Map<number, ListItem[]>>();
  const withinTask = new Map<number, boolean>();
  for (const item of model.items) {
    withinTask.set(item.from, !!item.task || (item.parentFrom !== null && !!withinTask.get(item.parentFrom)));
    const lists = groups.get(item.parentFrom) ?? new Map<number, ListItem[]>();
    const siblings = lists.get(item.listFrom) ?? [];
    siblings.push(item); lists.set(item.listFrom, siblings); groups.set(item.parentFrom, lists);
  }
  const byFrom = itemsByFrom(model);
  const orders = new Map<ListItem[], ListItem[]>();
  let reordered = false;
  for (const [parent, lists] of groups) {
    if (parent === null || !withinTask.get(parent)) continue;
    const parentMoveFrom = byFrom.get(parent)!.moveFrom;
    for (const siblings of lists.values()) {
      if (siblings.length < 2) continue;
      if (siblings.some(item => item.moveFrom < parentMoveFrom || !/^[ \t>]*$/.test(model.text.slice(item.moveFrom, item.from)))) continue;
      const order = [...siblings].sort((a, b) => rank(a) - rank(b));
      if (order.some((item, index) => item !== siblings[index])) {
        reordered = true;
        orders.set(siblings, order);
      }
    }
  }
  if (!reordered) return { tracked: plain(model.text), reordered: false };
  const source = initialTracked(model);
  const render = (from: number, to: number, parent: number | null): TrackedText => {
    const parts: (TrackedText | string)[] = [];
    let position = from;
    for (const siblings of groups.get(parent)?.values() ?? []) {
      if (siblings.some(item => item.moveFrom < from || !/^[ \t>]*$/.test(model.text.slice(item.moveFrom, item.from)))) continue;
      const rendered = new Map(siblings.map(item => [item.from, render(item.moveFrom, item.moveTo, item.from)]));
      const order = orders.get(siblings) ?? siblings;
      if (siblings[0].moveFrom > position) parts.push(sliceTracked(source, position, siblings[0].moveFrom));
      for (let index = 0; index < order.length; index++) {
        const item = order[index];
        const part = rendered.get(item.from)!;
        const slot = siblings[index];
        parts.push(sliceTracked(part, 0, part.text.length - (item.moveTo - item.to)));
        if (slot.moveTo > slot.to) parts.push(model.text.slice(slot.to, slot.moveTo));
      }
      position = siblings.at(-1)!.moveTo;
    }
    if (position < to) parts.push(sliceTracked(source, position, to));
    return concatTracked(...parts);
  };
  return { tracked: render(0, model.text.length, null), reordered: true };
}
