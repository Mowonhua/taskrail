import type { EditorState, TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { itemsByFrom, type DocumentModel } from '../markdown';
import { documentField, modeFacet } from './state';
import { draftFencedBlocksField } from './fenced-block-state';
import { paragraphLayout } from './paragraphs';

export interface FencedBlock {
  kind: 'code' | 'math';
  nodeFrom: number;
  from: number;
  to: number;
  bodyFrom: number;
  bodyTo: number;
  indent: string;
  delimiter: string;
  closed: boolean;
  hasBody: boolean;
  marks: readonly { from: number; to: number; wholeLine: boolean }[];
}

export function pendingFencedBlock(state: EditorState, block: FencedBlock): boolean {
  return !!state.field(draftFencedBlocksField, false)?.includes(block.nodeFrom)
    || !block.closed && !state.doc.sliceString(block.bodyFrom, block.bodyTo).trim();
}

export function withFencedBlockSeparator(state: EditorState, spec: TransactionSpec, closingEnd: number, continuationIndent?: string, emptyOutlet = false): TransactionSpec[] {
  if (state.facet(modeFacet) !== 'todo') return [spec];
  const doc = state.changes(spec.changes).apply(state.doc);
  if (continuationIndent !== undefined) {
    const next = paragraphLayout(state.update({ ...spec, filter: false }).state).paragraphs.find(paragraph => paragraph.from > closingEnd);
    if (next && (next.kind === 'empty' || !emptyOutlet && next.kind === 'text') && next.indent === continuationIndent) {
      return next.from === closingEnd + 1 ? [spec, { changes: { from: closingEnd, insert: '\n' }, sequential: true }] : [spec];
    }
    const line = doc.lineAt(closingEnd);
    const suffix = closingEnd < doc.length && doc.line(line.number + 1).text.trim() ? '\n' : '';
    return [spec, { changes: { from: closingEnd, insert: '\n\n' + continuationIndent + suffix }, sequential: true }];
  }
  if (closingEnd >= doc.length) return [spec];
  const line = doc.lineAt(closingEnd);
  if (closingEnd !== line.to || !doc.line(line.number + 1).text.trim()) return [spec];
  return [spec, { changes: { from: closingEnd, insert: '\n' }, sequential: true }];
}

const blockCache = new WeakMap<DocumentModel, readonly FencedBlock[]>();
export function fencedBlocks(state: EditorState): readonly FencedBlock[] {
  const model = state.field(documentField);
  const cached = blockCache.get(model);
  if (cached) return cached;
  const result: FencedBlock[] = [];
  if (!model.text.includes('```') && !model.text.includes('~~~') && !model.text.includes('$$')) {
    blockCache.set(model, result);
    return result;
  }
  const items = itemsByFrom(model);
  model.tree.iterate({ enter(ref) {
    if (ref.name === 'Paragraph' || ref.name === 'Task') return false;
    if (ref.name !== 'FencedCode' && ref.name !== 'MathBlock') return;
    const { doc } = state;
    const first = doc.lineAt(ref.from), last = doc.lineAt(ref.to);
    const info = ref.name === 'FencedCode' ? ref.node.getChild('CodeInfo') : null;
    if (info && doc.sliceString(info.from, info.to).trim() === 'canvas' && ref.node.getChildren('CodeMark').length === 2) return false;
    const prefix = doc.sliceString(first.from, ref.from);
    const from = prefix.trim() ? ref.from : first.from;
    let indent = prefix;
    for (let parent = ref.node.parent; parent; parent = parent.parent) {
      const item = parent.name === 'ListItem' ? items.get(parent.from) : undefined;
      if (item && item.moveFrom === first.from) {
        const start = item.markerFrom - first.from, end = item.markerTo - first.from;
        indent = indent.slice(0, start) + ' '.repeat(end - start) + indent.slice(end);
      }
    }
    const marks: { from: number; to: number; wholeLine: boolean }[] = [];
    const addMark = (start: number, end: number, standalone: boolean) => {
      const line = doc.lineAt(start);
      const wholeLine = standalone && !doc.sliceString(line.from, start).trim();
      marks.push({ from: wholeLine ? line.from : start, to: standalone ? line.to : end, wholeLine });
    };
    let closed: boolean, hasBody: boolean, bodyFrom: number, bodyTo: number, delimiter: string;
    if (ref.name === 'FencedCode') {
      const codeMarks = ref.node.getChildren('CodeMark');
      if (!codeMarks.length) return false;
      delimiter = doc.sliceString(codeMarks[0].from, codeMarks[0].to);
      closed = codeMarks.length > 1;
      for (const mark of codeMarks) addMark(mark.from, mark.to, true);
      const bodyLast = last.number - Number(closed);
      hasBody = bodyLast > first.number;
      bodyFrom = hasBody ? doc.line(first.number + 1).from : first.to;
      bodyTo = hasBody ? doc.line(bodyLast).to : bodyFrom;
    } else {
      delimiter = '$$';
      const firstEnd = first.text.trimEnd().length + first.from;
      const inline = first.number === last.number && firstEnd >= ref.from + 4 && doc.sliceString(firstEnd - 2, firstEnd) === '$$';
      const closingEnd = last.from + last.text.trimEnd().length;
      const closingFrom = closingEnd - 2;
      closed = inline || (last.number > first.number && doc.sliceString(closingFrom, closingEnd) === '$$'
        && /^[ \t>]*$/.test(doc.sliceString(last.from, closingFrom)));
      const openingHasContent = inline || !!doc.sliceString(ref.from + 2, first.to).trim();
      addMark(ref.from, ref.from + 2, !openingHasContent);
      if (closed) addMark(closingFrom, closingEnd, !inline);
      const bodyLast = last.number - Number(closed && !inline);
      hasBody = openingHasContent || bodyLast > first.number;
      bodyFrom = openingHasContent ? ref.from + 2 : hasBody ? doc.line(first.number + 1).from : first.to;
      bodyTo = inline ? closingFrom : hasBody ? doc.line(bodyLast).to : bodyFrom;
    }
    if (hasBody && doc.lineAt(bodyFrom).number > first.number && doc.sliceString(bodyFrom, bodyFrom + indent.length) === indent) bodyFrom += indent.length;
    result.push({ kind: ref.name === 'FencedCode' ? 'code' : 'math', nodeFrom: ref.from, from, to: last.to,
      bodyFrom, bodyTo, indent, delimiter, closed, hasBody, marks });
    return false;
  } });
  blockCache.set(model, result);
  return result;
}

export function activateFencedBlock(view: EditorView, from: number): boolean {
  if (view.state.readOnly) return false;
  const block = fencedBlocks(view.state).find(candidate => candidate.nodeFrom === from);
  if (!block || (!block.hasBody && !block.closed)) return false;
  if (block.hasBody) view.dispatch({ selection: { anchor: block.bodyFrom }, scrollIntoView: true });
  else {
    const opening = view.state.doc.lineAt(block.nodeFrom);
    const insert = '\n' + block.indent;
    const spec = { changes: { from: opening.to, insert }, selection: { anchor: opening.to + insert.length }, userEvent: 'input', scrollIntoView: true };
    view.dispatch(...withFencedBlockSeparator(view.state, spec, block.to + insert.length, block.indent, true));
  }
  view.focus();
  return true;
}
