import type { EditorState, TransactionSpec } from '@codemirror/state';
import type { DocumentModel, ListItem } from '../markdown';
import { documentField, revalidateSoftBreaks, softBreaksField } from './state';

export interface Paragraph {
  from: number;
  to: number;
  contentFrom: number;
  kind: 'text' | 'list' | 'empty' | 'literal';
  item: ListItem | null;
  indent: string;
}

export interface ParagraphSeparator { from: number; to: number; blankTo: number }

export interface ParagraphLineBreak { from: number; to: number }

export interface ParagraphLayout {
  paragraphs: readonly Paragraph[];
  separators: readonly ParagraphSeparator[];
  lineBreaks: readonly ParagraphLineBreak[];
}

const emptyBreaks: readonly number[] = [];
const layouts = new WeakMap<DocumentModel, { breaks: readonly number[]; layout: ParagraphLayout }>();
export function paragraphLayout(state: EditorState): ParagraphLayout {
  const model = state.field(documentField);
  const softBreaks = state.field(softBreaksField, false) ?? emptyBreaks;
  const cached = layouts.get(model);
  if (cached?.breaks === softBreaks) return cached.layout;
  const { doc } = state;
  const blocks = new Map<number, { last: number; literal: boolean }>();
  model.tree.iterate({ enter(node) {
    const literal = /^(FencedCode|CodeBlock|MathBlock|Table|Blockquote|HTMLBlock|HorizontalRule|LinkReference|ATXHeading[1-6]|SetextHeading[12])$/.test(node.name);
    if (!literal && node.name !== 'Paragraph' && node.name !== 'Task') return;
    const first = doc.lineAt(node.from).number;
    const last = doc.lineAt(node.to).number;
    blocks.set(first, { last, literal });
    return false;
  } });
  const headers = new Map<number, ListItem>();
  for (const item of model.items) headers.set(item.moveFrom, item);
  const paragraphs: Paragraph[] = [];
  const separators: ParagraphSeparator[] = [];
  const lineBreaks: ParagraphLineBreak[] = [];
  const positions = new Set(softBreaks);
  const explicitBreak = (number: number): boolean => {
    if (number >= doc.lines) return false;
    return positions.has(doc.line(number).to) && !blocks.get(number + 1)?.literal && !headers.has(doc.line(number + 1).from);
  };
  const owners: ListItem[] = [];
  let itemIndex = 0;
  let needsParagraph = true;
  for (let number = 1; number <= doc.lines;) {
    const line = doc.line(number);
    while (owners.length && owners.at(-1)!.moveTo <= line.from && line.text.trim()) owners.pop();
    while (itemIndex < model.items.length && model.items[itemIndex].from <= line.to) {
      const item = model.items[itemIndex++];
      while (owners.length && owners.at(-1)!.to < item.from) owners.pop();
      owners.push(item);
    }
    const block = blocks.get(number);
    const whitespace = line.text.match(/^[ \t]*/)?.[0] ?? '';
    const blank = !line.text.trim();
    if (blank && !block?.literal && !needsParagraph && number < doc.lines) {
      separators.push({ from: paragraphs.at(-1)!.to, to: line.to + 1, blankTo: line.to });
      needsParagraph = true;
      number++;
      continue;
    }
    const header = headers.get(line.from);
    let item: ListItem | null = header ?? null;
    if (!item) {
      for (let index = owners.length - 1; index >= 0; index--) {
        const candidate = owners[index];
        const column = candidate.markerTo - candidate.moveFrom + 1;
        if ((!blank && candidate.to >= line.to) || (blank && whitespace.length >= column)) { item = candidate; break; }
      }
    }
    const kind: Paragraph['kind'] = block?.literal ? 'literal' : header ? 'list' : blank ? 'empty' : 'text';
    let last = block?.last ?? number;
    if (header && !block?.literal && last > number && !explicitBreak(number)) {
      blocks.set(number + 1, { last, literal: false });
      last = number;
    }
    const indent = item ? ' '.repeat(item.markerTo - item.moveFrom + 1) : whitespace;
    if (!block?.literal) {
      for (let current = number; current <= last; current++) {
        if (!explicitBreak(current)) continue;
        const continuation = doc.line(current + 1);
        last = Math.max(last, current + 1, blocks.get(current + 1)?.last ?? current + 1);
        const structuralColumn = item ? indent.length : 0;
        let prefix = 0; let column = 0;
        while (prefix < continuation.text.length && column < structuralColumn) {
          const character = continuation.text[prefix];
          if (character !== ' ' && character !== '\t') break;
          const nextColumn = character === '\t' ? column + 4 - column % 4 : column + 1;
          if (nextColumn > structuralColumn) break;
          column = nextColumn;
          prefix++;
        }
        lineBreaks.push({ from: doc.line(current).to, to: continuation.from + prefix });
      }
    }
    // GFM 对缺少尾空格的空任务可能只生成普通列表；编辑正文起点仍须越过完整复选框。
    const emptyMarker = kind === 'list' && !item!.task
      ? /^[ \t]+\[ \][ \t]*$/.exec(doc.sliceString(item!.markerTo, line.to)) : null;
    paragraphs.push({
      from: line.from, to: doc.line(last).to,
      contentFrom: kind === 'list' ? emptyMarker ? line.to : item!.contentFrom : line.from + whitespace.length,
      kind, item, indent,
    });
    needsParagraph = false;
    number = last + 1;
  }
  const result = { paragraphs, separators, lineBreaks };
  layouts.set(model, { breaks: softBreaks, layout: result });
  return result;
}

export function paragraphAt(layout: ParagraphLayout, position: number): number {
  let low = 0; let high = layout.paragraphs.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (layout.paragraphs[middle].from <= position) low = middle + 1;
    else high = middle;
  }
  const index = low - 1;
  return index >= 0 && position <= layout.paragraphs[index].to ? index : -1;
}

export function replaceParagraphs(state: EditorState, first: number, last: number, replacement: readonly string[], caret: number | 'before' | 'after', userEvent: string): TransactionSpec {
  const { paragraphs } = paragraphLayout(state);
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || first > paragraphs.length || last < first - 1 || last >= paragraphs.length) throw new RangeError('无效的段落替换范围');
  const before = paragraphs[first - 1];
  const after = paragraphs[last + 1];
  const from = before?.to ?? 0;
  const to = after?.from ?? state.doc.length;
  const body = replacement.join('\n\n');
  if (typeof caret === 'number' && (!Number.isInteger(caret) || caret < 0 || caret > body.length)) throw new RangeError('光标超出替换段落范围');
  const prefix = before && replacement.length ? '\n\n' : '';
  const suffix = after && replacement.length ? '\n\n' : '';
  const insert = replacement.length ? prefix + body + suffix : before && after ? '\n\n' : '';
  const delta = insert.length - (to - from);
  const anchor = caret === 'after' ? after ? after.contentFrom + delta : state.doc.length + delta
    : caret === 'before' || !replacement.length ? before?.to ?? 0 : from + prefix.length + caret;
  const original = state.doc.sliceString(from, to);
  let commonStart = 0;
  while (commonStart < original.length && commonStart < insert.length && original[commonStart] === insert[commonStart]) commonStart++;
  let commonEnd = 0;
  while (commonEnd < original.length - commonStart && commonEnd < insert.length - commonStart
    && original[original.length - commonEnd - 1] === insert[insert.length - commonEnd - 1]) commonEnd++;
  const changes = { from: from + commonStart, to: to - commonEnd, insert: insert.slice(commonStart, insert.length - commonEnd) };
  const breaks = revalidateSoftBreaks(state, changes, position => position === from || position === to - 1);
  return {
    changes,
    selection: { anchor }, userEvent, scrollIntoView: true,
    ...(breaks ? { effects: [breaks] } : {}),
  };
}
