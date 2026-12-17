import { diffArrays, diffLines } from 'diff';
import { scanCanvasBlocks } from '../canvas/model';
import type { TopicDocument } from '../topics/types';

type DocumentContent = Pick<TopicDocument, 'text' | 'name' | 'archived'>;

const field = <T>(base: T, local: T, remote: T): T | undefined => local === remote || remote === base ? local : local === base ? remote : undefined;
interface Edit { from: number; to: number; insert: string }
function mergeTokens(text: string): string[] {
  const tokens: string[] = []; let cursor = 0;
  const lines = (part: string) => tokens.push(...(part.match(/[^\n]*\n|[^\n]+$/g) ?? []));
  for (const block of scanCanvasBlocks(text)) {
    lines(text.slice(cursor, block.from));
    const end = text[block.to] === '\n' ? block.to + 1 : block.to;
    tokens.push(text.slice(block.from, end)); cursor = end;
  }
  lines(text.slice(cursor)); return tokens;
}
function edits(base: string, next: string): Edit[] {
  const options = { timeout: 200, maxEditLength: 10000 };
  const parts = !base.includes('canvas') && !next.includes('canvas') ? diffLines(base, next, options)
    : diffArrays(mergeTokens(base), mergeTokens(next), options)?.map(part => ({ ...part, value: part.value.join('') }));
  if (!parts) throw new Error('SYNC_COMPLEX: 文档差异过大，请手动合并');
  const result: Edit[] = []; let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part.added && !part.removed) { offset += part.value.length; continue; }
    const edit: Edit = { from: offset, to: offset, insert: '' };
    while (i < parts.length && (parts[i].added || parts[i].removed)) {
      if (parts[i].removed) { offset += parts[i].value.length; edit.to = offset; }
      else edit.insert += parts[i].value;
      i++;
    }
    i--; result.push(edit);
  }
  return result;
}
export type MergeHunkKind = 'local' | 'remote' | 'same' | 'union' | 'overlap';
export type MergeChoice = 'local' | 'remote' | 'union';
export interface MergeHunk { from: number; to: number; local: string; remote: string; union?: string; kind: MergeHunkKind }

function applyRegion(base: string, from: number, to: number, region: Edit[]): string {
  let text = ''; let cursor = from;
  for (const edit of region) { text += base.slice(cursor, edit.from) + edit.insert; cursor = edit.to; }
  return text + base.slice(cursor, to);
}
const insertOrder = (insert: string): string => (/(^|\n)\s*#{1,6}\s/.test(insert) ? '1' : '0') + insert;
function unionEdits(left: Edit[], right: Edit[]): Edit[] {
  const order = (edit: Edit): string => insertOrder(edit.insert);
  return [...left, ...right].sort((a, b) => a.from - b.from || a.to - b.to
    || (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
}
export function diffHunks(base: string, local: string, remote: string): MergeHunk[] {
  const entries = [
    ...edits(base, local).map(edit => ({ edit, local: true })),
    ...edits(base, remote).map(edit => ({ edit, local: false })),
  ].sort((a, b) => a.edit.from - b.edit.from || a.edit.to - b.edit.to);
  const hunks: MergeHunk[] = [];
  for (let index = 0; index < entries.length;) {
    const from = entries[index].edit.from;
    let to = entries[index].edit.to; let end = index + 1;
    while (end < entries.length && entries[end].edit.from <= to) { to = Math.max(to, entries[end].edit.to); end++; }
    const group = entries.slice(index, end); index = end;
    const left = group.filter(entry => entry.local).map(entry => entry.edit);
    const right = group.filter(entry => !entry.local).map(entry => entry.edit);
    const ancestor = base.slice(from, to);
    const localText = applyRegion(base, from, to, left);
    const remoteText = applyRegion(base, from, to, right);
    const collides = left.some(a => right.some(b => a.from < b.to && b.from < a.to));
    const kind: MergeHunkKind = localText === remoteText ? 'same' : remoteText === ancestor ? 'local'
      : localText === ancestor ? 'remote' : collides ? 'overlap' : 'union';
    hunks.push({ from, to, local: localText, remote: remoteText, ...(kind === 'union' ? { union: applyRegion(base, from, to, unionEdits(left, right)) } : {}), kind });
  }
  return hunks;
}
export function defaultChoices(hunks: MergeHunk[]): (MergeChoice | null)[] {
  return hunks.map(hunk => hunk.kind === 'local' || hunk.kind === 'same' ? 'local'
    : hunk.kind === 'remote' ? 'remote' : hunk.kind === 'union' ? 'union' : null);
}
export function assembleMerge(base: string, hunks: MergeHunk[], choices: (MergeChoice | null)[], pending = ''): string {
  if (choices.length !== hunks.length) throw new Error('SYNC_INVALID: 差异块选择数量不匹配');
  let text = ''; let cursor = 0;
  hunks.forEach((hunk, index) => {
    const choice = choices[index];
    const piece = choice === 'local' ? hunk.local : choice === 'remote' ? hunk.remote : choice === 'union' ? hunk.union : choice === null ? pending : undefined;
    if (piece === undefined) throw new Error('SYNC_INVALID: 差异块不支持该选择');
    text += base.slice(cursor, hunk.from) + piece; cursor = hunk.to;
  });
  return text + base.slice(cursor);
}
export function mergeContent(base: DocumentContent, local: DocumentContent, remote: DocumentContent): DocumentContent | null {
  const name = field(base.name, local.name, remote.name);
  const archived = field(base.archived, local.archived, remote.archived);
  if (name === undefined || archived === undefined) return null;
  let text = field(base.text, local.text, remote.text);
  if (text === undefined) {
    let hunks: MergeHunk[];
    try { hunks = diffHunks(base.text, local.text, remote.text); } catch { return null; }
    const choices = defaultChoices(hunks);
    if (choices.some(choice => choice === null)) return null;
    text = assembleMerge(base.text, hunks, choices);
  }
  return { text, name, archived };
}
