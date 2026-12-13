/** 文件职责：以文本事务维护待办正文和文件末尾的归档章节。 */
import type { DocumentModel, ListItem, TextChange } from './types';
import { afterLine, lineStart, parseDocument } from './parse';
import { taskIsArchived, taskIsComplete } from './projection';

/** 所有坐标相对同一源文；headingTo 是标题及可选分区标记之后的正文起点。 */
export interface ArchiveSection { from: number; headingTo: number; to: number }

/**
 * 结构职责：描述归档布局整理产生的文本事务与精确坐标映射。
 * 字段说明：model 为整理后的已解析文档，itemMap 映射列表项 from，taskMarkerMap 映射任务左方括号坐标。
 * 约束条件：任务映射与源文档任务一一对应，不依赖正文或标题匹配；同名兄弟重排时即使 changes 为空仍返回计划。
 */
export interface ArchiveLayoutPlan {
  changes: TextChange[];
  model: DocumentModel;
  itemMap: ReadonlyMap<number, number>;
  taskMarkerMap: ReadonlyMap<number, number>;
  reordered: boolean;
}

/** 有此标记的归档延伸至文件末尾或下一系统归档，兼容旧镜像中的一级标题，整理后只保留二级至六级路径。 */
const archiveMarker = '<!-- taskrail:archive -->';
type Heading = DocumentModel['headings'][number];

interface PositionMark {
  /** 0 标识列表项 from，1 标识任务左方括号 task.from。 */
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

/**
 * 结构职责：保存根级标题划分的原文块，供任务在章节之间移动。
 * 字段说明：heading 为原标题，title 包含原始标题行及换行，body 为下一个标题前的正文；changed 标识插入造成的边界变化。
 * 约束条件：虚拟根的 heading 为空；children 按源文顺序排列，不含引用或列表内部标题。
 */
interface HeadingGroup { heading: Heading | null; title: string; body: TrackedText; children: HeadingGroup[]; changed?: boolean }

/**
 * 函数职责：取得文档直接子节点中的标题，排除任务正文和引用内标题。
 * 输入说明：模型及语法树来自同一快照。
 * 输出说明：返回按源文顺序排列的原标题对象。
 * 实现思路：以根节点的直接子节点坐标筛选共享标题模型。
 */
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

/**
 * 函数职责：提取位置所属的完整标题路径。
 * 输入说明：from 为分区正文起点；position 为任务或标题的源文坐标。
 * 输出说明：路径只保留二级至六级标题的原级别与身份，不包含分区起点之前的标题。
 * 实现思路：按标题级别维护祖先栈；一级标题仍截断上一章节作用域，但不进入返回路径。
 */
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

/**
 * 函数职责：把一段源文按根级标题组织为保留原文的章节树。
 * 输入说明：text 为已扣除移动任务和系统归档标题的正文。
 * 输出说明：渲染未修改的树必须还原原文，标题内联格式及换行不变。
 * 实现思路：标题路径决定父节点，物理行区间决定正文归属。
 */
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

/**
 * 函数职责：在目标树中找到或镜像原标题路径并插入完整任务正文。
 * 输入说明：first 控制任务及新章节前插；created 在同批移动中按原标题坐标复用新节点。
 * 输出说明：只复用目标唯一且源路径无歧义的章节；重复路径生成独立章节。
 * 实现思路：逐层匹配标题文字与级别，缺失节点复制原标题原文；前插批次由调用方逆序遍历。
 */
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
      // 一级标题不参与路径身份，但仍重置栈；不同一级章节下的同名二级路径也属于歧义。
      if (heading.level === 1) continue;
      const key = identity(stack.filter(heading => heading.level > 1)); counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    countsByPartition.set(floor, counts);
  }
  // 后代的插入可能改变祖先末端，必须把边界变化传播到整条路径，尤其是 EOF 无换行的恢复项。
  root.changed = true;
  let group = root;
  for (let index = 0; index < path.length; index++) {
    const heading = path[index];
    // 待办保留原有一级标题，恢复时穿透该层寻找二级章节，同时保留实际父节点以传播边界变化。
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
  // 只在插入点整理空白块分隔；原有章节未被插入时，标题与正文逐字保留。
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

/** 只补足新旧独立块之间的换行；不删除代码、标题或正文已有字符。 */
function blockSeparator(left: string, right: string, newline: string): string {
  if (!left || !right || /\r?\n[ \t]*\r?\n$/.test(left)) return '';
  if (left.endsWith('\n')) return right.startsWith('\n') ? '' : newline;
  return right.startsWith('\n') ? newline : newline + newline;
}

/**
 * 函数职责：按章节顺序渲染原文，只在改动节点边界补足块分隔。
 * 输入说明：changed 标识插入任务或子章节的节点；newline 由整份文档确定，虚拟根为空时也不能回退换行风格。
 * 输出说明：未修改的树精确还原原文，改动边界不让标题与任务拼接。
 * 实现思路：递归拼接标题、直属正文和子章节。
 */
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

/** 只识别根级一级“归档”；旧格式在下一 H1 结束，带紧邻根级标记的格式保留正文原始标题层级。 */
export function archiveSections(model: DocumentModel): ArchiveSection[] {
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

/** 从一个原文区间扣除任意重叠删除范围，保留剩余字符的顺序、字节内容与追踪坐标。 */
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

/** 只移除实际存在的空白缩进，懒续行和代码内容不能因提升层级而丢字符，同时平移追踪坐标。 */
function promoteTracked(tracked: TrackedText, item: ListItem, source: string): TrackedText {
  // 根列表节点可包含自身行首空白，实际标记列才能准确表示需移除的缩进。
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

/** 核验所有追踪任务标记落在新语法模型的唯一任务左方括号上，保证身份一一对应。 */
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

/**
 * 将完整完成的最外层任务树按原二级至六级标题路径前插到末尾归档；恢复时复用或重建路径，
 * 无标题路径的任务回到顶层一级标题直下，没有一级标题时放在待办区最前面。
 * 任务内部的同级列表稳定分为未完成、已完成；completedFrom 是本次新完成项的源文坐标，
 * 仅将这些项放到已完成同级前面，不记录时间，也不重排已有归档章节。
 * 普通列表桥接不截断任务祖先约束；正文、子树、缩进和换行风格随完整条目保留。
 * 返回相对输入快照的互不重叠事务及精确坐标映射；无布局或顺序变化时返回 null。
 * 未闭合代码或 HTML 等语法会吞掉归档标题或任务时返回 null，保留原文等待修正。
 */
export function planArchiveLayout(model: DocumentModel, completedFrom: readonly number[] = []): ArchiveLayoutPlan | null {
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
  const byFrom = new Map(model.items.map(item => [item.from, item]));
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
    // 一行可同时含父级和子级列表标记；删除子项时保留父标记并结束它所在的行。
    const sharesParentLine = !/^[ \t>]*$/.test(model.text.slice(item.moveFrom, item.from));
    return { from: sharesParentLine ? item.from : item.moveFrom, to: item.moveTo, insert: sharesParentLine ? newline : '' };
  };
  const append = (left: TrackedText, right: TrackedText): TrackedText =>
    !left.text ? right : !right.text ? left : concatTracked(left, left.text.endsWith('\n') ? '' : newline, right);
  let active = withoutTracked(source, 0, model.text.length, [...sections, ...completed.filter(item => !inArchive(item)).map(range)]);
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
  // 无标题路径的恢复任务没有原位记录，回到顶层一级标题的正文开头；没有一级标题时放在待办区最前面。
  const project = unheadedRestored.text ? activeGroups.children.find(child => child.heading!.level === 1) : undefined;
  if (project) {
    const leading = project.body.text.match(/^(?:[ \t]*\r?\n)*/)?.[0] ?? '';
    const existing = sliceTracked(project.body, leading.length);
    // 后接列表时并入为首项；后接其他块时用空行分隔，防止正文被吞进任务。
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
  const archivedGroups = headingGroups(plain(''));
  // 既有归档及备注保留源文顺序，新完成的完整根树随后前插到各自标题路径。
  for (const section of sections) {
    const rootIndent = model.items.filter(item => inArchive(item) && item.parentFrom === null && !restored.includes(item)).map(item => ({
      ...range(item), insert: promoteTracked(withoutTracked(source, range(item).from, item.moveTo, restored.map(range)), item, model.text),
    }));
    // 既有归档根也统一到标记的根缩进，防止前插时异缩进根被解析为新项的子任务。
    const existing = headingGroups(withoutTracked(source, section.headingTo, section.to, [...restored.map(range), ...rootIndent]));
    // 历史镜像只去掉根级一级标题，直属正文回到归档根；任务内部标题仍作为完整正文保留。
    const children: HeadingGroup[] = [];
    for (const child of existing.children) {
      if (child.heading!.level !== 1) { children.push(child); continue; }
      existing.body = append(existing.body, child.body);
      children.push(...child.children); existing.changed = true;
    }
    existing.children = children;
    // 分区的直属正文必须先合并到虚拟根，不能被前一分区末尾的子标题吸收。
    archivedGroups.body = append(archivedGroups.body, existing.body);
    archivedGroups.children.push(...existing.children);
    if (existing.changed || (sections.length > 1 && existing.children.length)) archivedGroups.changed = true;
  }
  const createdGroups = new Map<number, HeadingGroup>();
  // 前插按逆源序执行，保证同一次整理中的任务与新章节最终仍按源序排列。
  for (const item of [...completed].reverse()) {
    if (inArchive(item) && !restored.some(parent => item.from > parent.from && item.to <= parent.to)) continue;
    const section = sections.find(section => item.from >= section.headingTo && item.to <= section.to);
    const path = headingPath(model, range(item).from, section?.headingTo);
    placeInHeadingGroup(archivedGroups, path, promoteTracked(sliceTracked(source, range(item).from, item.moveTo), item, model.text), model, true, createdGroups);
  }
  // 去掉一级边界后，较深根标题不能跟在较浅根标题之后，否则重解析会把两条独立路径合并。
  // 只稳定排序归档顶层，二级开始的通常路径顺序及路径内部层级保持原样。
  const previousRoots = [...archivedGroups.children];
  archivedGroups.children.sort((left, right) => right.heading!.level - left.heading!.level);
  if (archivedGroups.children.some((group, index) => group !== previousRoots[index])) archivedGroups.changed = true;
  let archived = renderHeadingGroups(archivedGroups, newline);
  // 标记保留旧布局的分区兼容性；新镜像仅包含二级至六级标题，不改变原级别。
  const marked = archivedGroups.children.length > 0 || sections.some(section => model.text.slice(afterLine(model.text, section.from), section.headingTo).trim() === archiveMarker);
  // 章节必须与存活正文分成独立块，避免无末尾换行、列表或 Setext 语法吞掉新标题。
  if (active.text && !active.text.endsWith('\n')) active = concatTracked(active, newline);
  if (active.text && !/\r?\n[ \t]*\r?\n$/.test(active.text)) active = concatTracked(active, newline);
  if (archived.text && !/^\r?\n/.test(archived.text)) archived = concatTracked(newline, archived);
  const prefix = '# 归档' + newline + (marked ? archiveMarker + newline : '');
  const result = concatTracked(active, prefix, archived);
  if (result.text === model.text) return null;
  // 原文可能仍在输入未闭合围栏或 HTML；不能把真实任务搬进其内部变成普通文本。
  const candidate = parseDocument(result.text);
  const candidateSections = archiveSections(candidate);
  if (candidateSections.length !== 1 || candidateSections[0].from !== active.text.length
    || candidateSections[0].headingTo !== active.text.length + prefix.length || candidateSections[0].to !== result.text.length
    || candidate.tasks.length !== model.tasks.length) return null;
  const maps = buildLayoutMaps(result, candidate);
  if (!maps) return null;
  // 缩小替换范围，使未受布局移动影响的前后文仍可由编辑器正常映射光标。
  return {
    changes: textDifference(model.text, result.text),
    model: candidate,
    itemMap: maps.itemMap,
    taskMarkerMap: maps.taskMarkerMap,
    reordered: true,
  };
}

/** 兼容纯文本事务调用方；内部复用共享布局规划，不重复实现整理逻辑。 */
export function normalizeArchiveChanges(model: DocumentModel, completedFrom: readonly number[] = []): TextChange[] {
  return planArchiveLayout(model, completedFrom)?.changes ?? [];
}

/** 缩小替换范围，让布局之外的光标和状态仍可由标准文本事务映射。 */
function textDifference(source: string, result: string): TextChange[] {
  if (source === result) return [];
  let from = 0;
  while (from < source.length && from < result.length && source[from] === result[from]) from++;
  let oldTo = source.length;
  let newTo = result.length;
  while (oldTo > from && newTo > from && source[oldTo - 1] === result[newTo - 1]) { oldTo--; newTo--; }
  return [{ from, to: oldTo, insert: result.slice(from, newTo) }];
}

/**
 * 按同父级同列表重排任务内部条目，递归先处理后代；不跨列表、引用或普通正文移动。
 * 已勾但仍有未完成后代的条目留在未完成组，保证后代仍可操作。
 * 无可靠独立物理行的列表保持原样；没有动作坐标时保留已完成项既有顺序。
 */
function sortCompletedChildren(model: DocumentModel, recent: ReadonlySet<number>): { tracked: TrackedText; reordered: boolean } {
  const groups = new Map<number | null, Map<number, ListItem[]>>();
  const withinTask = new Map<number, boolean>();
  for (const item of model.items) {
    withinTask.set(item.from, !!item.task || (item.parentFrom !== null && !!withinTask.get(item.parentFrom)));
    const lists = groups.get(item.parentFrom) ?? new Map<number, ListItem[]>();
    const siblings = lists.get(item.listFrom) ?? [];
    siblings.push(item); lists.set(item.listFrom, siblings); groups.set(item.parentFrom, lists);
  }
  const byFrom = new Map(model.items.map(item => [item.from, item]));
  const completed = (item: ListItem): boolean => taskIsComplete(model, item);
  const orders = new Map<ListItem[], ListItem[]>();
  let reordered = false;
  for (const [parent, lists] of groups) {
    if (parent === null || !withinTask.get(parent)) continue;
    const parentMoveFrom = byFrom.get(parent)!.moveFrom;
    for (const siblings of lists.values()) {
      if (siblings.length < 2) continue;
      if (siblings.some(item => item.moveFrom < parentMoveFrom || !/^[ \t>]*$/.test(model.text.slice(item.moveFrom, item.from)))) continue;
      const order = [...siblings].sort((a, b) =>
        Number(completed(a)) - Number(completed(b)) || (completed(a) ? Number(recent.has(b.from)) - Number(recent.has(a.from)) : 0));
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
      // 同行列表标记不能移走父级标记；保留其结构，避免移动范围越过父正文。
      if (siblings.some(item => item.moveFrom < from || !/^[ \t>]*$/.test(model.text.slice(item.moveFrom, item.from)))) continue;
      const rendered = new Map(siblings.map(item => [item.from, render(item.moveFrom, item.moveTo, item.from)]));
      const order = orders.get(siblings) ?? siblings;
      if (siblings[0].moveFrom > position) parts.push(sliceTracked(source, position, siblings[0].moveFrom));
      for (let index = 0; index < order.length; index++) {
        // 行分隔属于列表中的位置，不能随条目搬到末尾并与列表外分隔叠加。
        // 子树递归同样保留原末尾分隔，因此只替换当前条目语法终点之后的部分。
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
