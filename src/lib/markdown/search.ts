/**
 * 文件职责：为单篇 Markdown 文档提供按原始正文分区与 UTF-16 坐标的纯函数全文检索。
 * 定义范围：主题名、各级标题、普通段落、列表、待办正文检索；排除父子重复命中与内部标记。
 */
import type { SyntaxNode } from '@lezer/common';
import type { DocumentModel, DocumentPartition, DocumentSearchOptions, DocumentSearchResult, ListItem } from './types';
import { archiveSections, type ArchiveSection } from './archive';
import { taskIsArchived } from './projection';

interface TextRange { from: number; to: number }
interface CleanSegment { cleanFrom: number; cleanTo: number; sourceFrom: number; sourceTo: number }
interface CleanText { text: string; segments: CleanSegment[] }

const HEADING_RE = /^(ATX|Setext)Heading[1-6]$/;
const STRIPPED_MARKS = new Set(['CommentBlock', 'Comment', 'HeaderMark', 'ListMark', 'TaskMarker', 'QuoteMark', 'CodeMark', 'TableDelimiter']);
const TEXT_BLOCKS = new Set(['Paragraph', 'FencedCode', 'CodeBlock', 'MathBlock', 'Table']);

/** 合并并按起点排序重叠区间，供文本提取跳过排除区域。 */
function mergeExclusions(ranges: TextRange[], floor: number, ceil: number): TextRange[] {
  const merged: TextRange[] = [];
  for (const raw of ranges) {
    const from = Math.max(floor, raw.from);
    const to = Math.min(ceil, raw.to);
    if (from >= to) continue;
    merged.push({ from, to });
  }
  merged.sort((a, b) => a.from - b.from || a.to - b.to);
  const compact: TextRange[] = [];
  for (const range of merged) {
    const previous = compact.at(-1);
    if (previous && range.from <= previous.to) previous.to = Math.max(previous.to, range.to);
    else compact.push(range);
  }
  return compact;
}

function isCanvasFence(node: SyntaxNode, text: string): boolean {
  if (node.name !== 'FencedCode') return false;
  const info = node.getChild('CodeInfo');
  return !!info && text.slice(info.from, info.to).trim() === 'canvas';
}

/** 收集范围内所有语法标记、HTML 注释及画布围栏，避免内部标记参与搜索或进入摘要。 */
function collectExcludedRanges(model: DocumentModel, from: number, to: number, extra: readonly TextRange[] = []): TextRange[] {
  const excluded: TextRange[] = [...extra];
  model.tree.iterate({
    from,
    to,
    enter(ref) {
      if (ref.to <= from || ref.from >= to) return false;
      if (STRIPPED_MARKS.has(ref.name)) {
        excluded.push({ from: ref.from, to: ref.to });
        return false;
      }
      if (isCanvasFence(ref.node, model.text)) {
        excluded.push({ from: ref.from, to: ref.to });
        return false;
      }
      if (ref.name === 'MathBlock') {
        const raw = model.text.slice(ref.from, ref.to);
        if (raw.startsWith('$$')) excluded.push({ from: ref.from, to: ref.from + 2 });
        if (raw.length > 3 && raw.trimEnd().endsWith('$$')) {
          const end = ref.from + raw.trimEnd().length;
          excluded.push({ from: end - 2, to: ref.to });
        }
      }
      return undefined;
    },
  });
  return mergeExclusions(excluded, from, to);
}

/** 提取去除内部标记后的纯文本，并保留每段对应的原始 UTF-16 坐标映射。 */
function extractCleanText(model: DocumentModel, from: number, to: number, extra: readonly TextRange[] = []): CleanText {
  if (from >= to) return { text: '', segments: [] };
  const excluded = collectExcludedRanges(model, from, to, extra);
  const segments: CleanSegment[] = [];
  let text = '';
  let position = from;
  const appendSegment = (segFrom: number, segTo: number): void => {
    if (segFrom >= segTo) return;
    const chunk = model.text.slice(segFrom, segTo);
    if (text.length > 0 && !/\s$/.test(text) && !/^\s/.test(chunk)) text += ' ';
    const cleanFrom = text.length;
    text += chunk;
    segments.push({ cleanFrom, cleanTo: text.length, sourceFrom: segFrom, sourceTo: segTo });
  };
  for (const range of excluded) {
    appendSegment(position, range.from);
    position = Math.max(position, range.to);
  }
  appendSegment(position, to);
  return { text, segments };
}

function mapCleanOffset(clean: CleanText, cleanIndex: number, fallback: number): number {
  for (const segment of clean.segments) {
    if (cleanIndex < segment.cleanFrom) return segment.sourceFrom;
    if (cleanIndex < segment.cleanTo) {
      return Math.min(segment.sourceTo, segment.sourceFrom + (cleanIndex - segment.cleanFrom));
    }
  }
  return clean.segments.at(-1)?.sourceFrom ?? fallback;
}

function collapseSpaces(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** 截取字符串时不拆断 UTF-16 代理对，避免表情符号在摘要首尾产生乱码。 */
function safeSlice(value: string, start: number, end: number): string {
  let from = Math.max(0, start);
  let to = Math.min(value.length, end);
  if (from > 0 && from < value.length) {
    const code = value.charCodeAt(from);
    if (code >= 0xdc00 && code <= 0xdfff) from += 1;
  }
  if (to > from && to < value.length) {
    const code = value.charCodeAt(to - 1);
    if (code >= 0xd800 && code <= 0xdbff) to -= 1;
  }
  return value.slice(from, to);
}

function makeExcerpt(rawText: string, terms: readonly string[], maxLength = 200): string {
  const collapsed = collapseSpaces(rawText);
  if (collapsed.length <= maxLength) return collapsed;
  const lower = collapsed.toLocaleLowerCase();
  let earliest = collapsed.length;
  for (const term of terms) {
    const index = lower.indexOf(term);
    if (index >= 0 && index < earliest) earliest = index;
  }
  if (earliest >= collapsed.length || earliest < maxLength - 40) return safeSlice(collapsed, 0, maxLength);
  const start = Math.max(0, earliest - 32);
  const slice = safeSlice(collapsed, start, start + maxLength);
  return start > 0 ? `…${slice}` : slice;
}

function matchesAll(value: string, terms: readonly string[]): boolean {
  const lower = value.toLocaleLowerCase();
  return terms.every(term => lower.includes(term));
}

function firstMatchOffset(clean: CleanText, terms: readonly string[], fallback: number, afterSourceOffset?: number): number {
  const lower = clean.text.toLocaleLowerCase();
  let best = Number.POSITIVE_INFINITY;
  for (const term of terms) {
    let searchFrom = 0;
    while (searchFrom <= lower.length) {
      const index = lower.indexOf(term, searchFrom);
      if (index < 0) break;
      const mapped = mapCleanOffset(clean, index, fallback);
      if (afterSourceOffset === undefined || mapped > afterSourceOffset) {
        if (mapped < best) best = mapped;
        break;
      }
      searchFrom = index + 1;
    }
  }
  return Number.isFinite(best) ? best : fallback;
}

function childListRange(parent: ListItem, child: ListItem): TextRange {
  // 同行嵌套列表标记（如 `- - nested`）时只排除子项自身范围，避免吞掉父项首行。
  return { from: child.moveFrom > parent.firstLineTo ? child.moveFrom : child.from, to: child.moveTo };
}

/**
 * 函数职责：对单篇文档执行全文搜索，按原始正文分区与 UTF-16 坐标返回统一命中。
 * 输入说明：query 按空白拆词并要求全部命中；空查询返回空数组；topicArchived 且未开启 includeArchived 时直接返回空数组。
 * 输出说明：按文档顺序返回主题名、标题、待办、普通列表与正文段落命中，不包含父子重复命中及注释/画布/系统归档头等内部标记。
 */
export function searchDocument(model: DocumentModel, query: string, options: DocumentSearchOptions = {}): DocumentSearchResult[] {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const includeArchived = Boolean(options.includeArchived);
  const topicArchived = Boolean(options.topicArchived);
  if (topicArchived && !includeArchived) return [];
  const tasksOnly = Boolean(options.tasksOnly);
  const topicName = options.topicName?.trim() ?? '';

  const sections = archiveSections(model);
  const inArchiveHeader = (pos: number): boolean => sections.some(section => pos >= section.from && pos < section.headingTo);
  const archiveSectionAt = (pos: number): ArchiveSection | undefined => sections.find(section => pos >= section.headingTo && pos < section.to);
  const inArchiveSection = (pos: number): boolean => sections.some(section => pos >= section.from && pos < section.to);

  // 预先清理所有非系统归档头标题，供章节归属上下文与标题命中复用。
  const userHeadings = model.headings
    .filter(heading => !inArchiveHeader(heading.from))
    .map(heading => ({
      ...heading,
      cleanText: collapseSpaces(extractCleanText(model, heading.from, heading.to).text),
      section: archiveSectionAt(heading.from),
    }));
  const headingByFrom = new Map(userHeadings.map(heading => [heading.from, heading]));
  const itemByFrom = new Map(model.items.map(item => [item.from, item]));

  const sectionHeading = (pos: number, partition: DocumentPartition, maxLevel?: number): string => {
    const section = partition === 'archive' ? archiveSectionAt(pos) : undefined;
    const floor = section?.headingTo ?? 0;
    for (let index = userHeadings.length - 1; index >= 0; index--) {
      const candidate = userHeadings[index];
      if (candidate.from >= pos) continue;
      if (candidate.from < floor) break;
      if (section ? candidate.section !== section : Boolean(candidate.section)) continue;
      if (maxLevel !== undefined && candidate.level >= maxLevel) continue;
      if (candidate.cleanText) return candidate.cleanText;
    }
    return '';
  };

  const results: DocumentSearchResult[] = [];

  if (!tasksOnly && topicName && matchesAll(topicName, terms)) {
    const onlyArchive = sections.length > 0 && sections[0].from === 0 && sections[0].to === model.text.length;
    const partition: DocumentPartition = onlyArchive ? 'archive' : 'todo';
    results.push({
      kind: 'topic',
      from: 0,
      to: 0,
      title: topicName,
      excerpt: topicName,
      heading: '',
      partition,
      archived: partition === 'archive' || topicArchived,
    });
  }

  if (tasksOnly) {
    // 只搜待办时沿用任务语义：每个待办排除其嵌套待办子树，保留自身附属段落与普通子列表。
    const nestedTasks = new Map<number, ListItem[]>();
    const ancestors: ListItem[] = [];
    for (const task of model.tasks) {
      while (ancestors.length && task.from >= ancestors.at(-1)!.to) ancestors.pop();
      const parent = ancestors.at(-1);
      if (parent) {
        const list = nestedTasks.get(parent.from) ?? [];
        list.push(task);
        nestedTasks.set(parent.from, list);
      }
      ancestors.push(task);
    }
    for (const item of model.tasks) {
      const partition: DocumentPartition = taskIsArchived(model, item) ? 'archive' : 'todo';
      const archived = partition === 'archive' || topicArchived;
      if (!includeArchived && archived) continue;
      const excluded = (nestedTasks.get(item.from) ?? []).map(child => childListRange(item, child));
      const body = extractCleanText(model, item.contentFrom, item.to, excluded);
      if (!matchesAll(body.text, terms)) continue;
      const firstLine = extractCleanText(model, item.contentFrom, item.firstLineTo, excluded);
      const from = matchesAll(firstLine.text, terms) ? item.from : firstMatchOffset(body, terms, item.from, item.firstLineTo);
      const title = collapseSpaces(firstLine.text) || makeExcerpt(body.text, terms, 120);
      results.push({
        kind: 'task',
        from,
        to: item.to,
        title,
        excerpt: makeExcerpt(body.text, terms),
        heading: sectionHeading(item.from, partition),
        partition,
        archived,
        checked: item.task!.checked,
      });
    }
    return results;
  }

  const visitListItem = (node: SyntaxNode): void => {
    const item = itemByFrom.get(node.from);
    if (!item) return;
    const isTask = item.task !== null;
    const partition: DocumentPartition = isTask
      ? (taskIsArchived(model, item) ? 'archive' : 'todo')
      : (taskIsArchived(model, item) || !!archiveSectionAt(item.from) ? 'archive' : 'todo');
    const archived = partition === 'archive' || topicArchived;
    if (includeArchived || !archived) {
      const excluded = item.children.flatMap(childFrom => {
        const child = itemByFrom.get(childFrom);
        return child ? [childListRange(item, child)] : [];
      });
      const body = extractCleanText(model, item.contentFrom, item.to, excluded);
      if (matchesAll(body.text, terms)) {
        const firstLine = extractCleanText(model, item.contentFrom, item.firstLineTo, excluded);
        const from = matchesAll(firstLine.text, terms) ? item.from : firstMatchOffset(body, terms, item.from, item.firstLineTo);
        const title = collapseSpaces(firstLine.text) || makeExcerpt(body.text, terms, 120);
        results.push({
          kind: isTask ? 'task' : 'list',
          from,
          to: item.to,
          title,
          excerpt: makeExcerpt(body.text, terms),
          heading: sectionHeading(item.from, partition),
          partition,
          archived,
          ...(isTask ? { checked: item.task!.checked } : {}),
        });
      }
    }
    visitNestedLists(node);
  };

  /** 列表项自身已覆盖其直接正文；递归只深入子列表容器，避免对子段落产生父子重复命中。 */
  const visitNestedLists = (node: SyntaxNode): void => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === 'ListItem') visitListItem(child);
      else if (child.name === 'BulletList' || child.name === 'OrderedList' || child.name === 'Blockquote') visitNestedLists(child);
    }
  };

  const visit = (node: SyntaxNode): void => {
    if (node.name !== 'Document' && inArchiveHeader(node.from)) return;
    if (node.name === 'Document' || node.name === 'Blockquote' || node.name === 'BulletList' || node.name === 'OrderedList') {
      for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
      return;
    }
    if (node.name === 'ListItem') {
      visitListItem(node);
      return;
    }
    if (HEADING_RE.test(node.name)) {
      const heading = headingByFrom.get(node.from);
      if (!heading || !heading.cleanText) return;
      const partition: DocumentPartition = heading.section ? 'archive' : 'todo';
      const archived = partition === 'archive' || topicArchived;
      if (!includeArchived && archived) return;
      // 活跃区与主题名完全一致的一级标题已由主题名命中覆盖，避免同一位置返回两条重复结果。
      if (partition === 'todo' && heading.level === 1 && topicName && heading.cleanText === topicName) return;
      if (!matchesAll(heading.cleanText, terms)) return;
      results.push({
        kind: 'heading',
        from: heading.from,
        to: heading.to,
        title: heading.cleanText,
        excerpt: makeExcerpt(heading.cleanText, terms),
        heading: sectionHeading(heading.from, partition, heading.level),
        partition,
        archived,
      });
      return;
    }
    if (TEXT_BLOCKS.has(node.name)) {
      if (isCanvasFence(node, model.text)) return;
      const partition: DocumentPartition = inArchiveSection(node.from) ? 'archive' : 'todo';
      const archived = partition === 'archive' || topicArchived;
      if (!includeArchived && archived) return;
      const body = extractCleanText(model, node.from, node.to);
      if (!matchesAll(body.text, terms)) return;
      const from = firstMatchOffset(body, terms, node.from);
      const excerpt = makeExcerpt(body.text, terms);
      results.push({
        kind: 'text',
        from,
        to: node.to,
        title: makeExcerpt(body.text, terms, 120),
        excerpt,
        heading: sectionHeading(node.from, partition),
        partition,
        archived,
      });
    }
  };

  visit(model.tree.topNode);
  return results;
}
