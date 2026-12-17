import type { DocumentModel, ListItem, TextChange } from './types';
import { lineStart } from './parse';

function requireItem(model: DocumentModel, from: number): ListItem {
  const item = model.items.find(item => item.from === from);
  if (!item) throw new Error('ITEM_NOT_FOUND'); return item;
}
export function taskToggleChanges(model: DocumentModel, itemFrom: number, completeGroup = false): TextChange[] {
  const item = requireItem(model, itemFrom);
  if (!item.task) throw new Error('NOT_A_TASK');
  const checked = completeGroup || !item.task.checked;
  const descendants = model.tasks.filter(task => task.from > item.from && task.to <= item.to);
  if (checked && !completeGroup && descendants.some(task => !task.task!.checked)) throw new Error('TASK_GROUP_REQUIRED');
  const targets = item.task.checked === checked ? [] : [item];
  if (checked && completeGroup) targets.push(...descendants.filter(task => !task.task!.checked));
  if (!checked) {
    const byFrom = new Map(model.items.map(entry => [entry.from, entry]));
    let parent = item.parentFrom;
    while (parent !== null) {
      const ancestor = byFrom.get(parent)!;
      if (ancestor.task?.checked) targets.push(ancestor);
      parent = ancestor.parentFrom;
    }
  }
  return targets.map(target => ({ from: target.task!.from + 1, to: target.task!.from + 2, insert: checked ? 'x' : ' ' })).sort((a,b)=>a.from-b.from);
}
function containerPrefix(prefix: string): string { return prefix.replace(/[ \t]+$/, ''); }
function moveTarget(model: DocumentModel, source: ListItem, beforeFrom: number | null): { position: number; listFrom: number } {
  const sourcePrefix = model.text.slice(source.moveFrom, source.from);
  if (!/^[ \t>]*$/.test(sourcePrefix)) throw new Error('INVALID_MOVE');
  if (beforeFrom === null) {
    const own = model.items.filter(item => item.listFrom === source.listFrom && item.parentFrom === source.parentFrom);
    return { position: own.at(-1)!.moveTo, listFrom: source.listFrom };
  }
  const candidates = model.items.filter(item => item.parentFrom === source.parentFrom);
  const before = candidates.find(item => item.from === beforeFrom);
  if (before) {
    const prefix = model.text.slice(before.moveFrom, before.from);
    if (!/^[ \t>]*$/.test(prefix)) throw new Error('INVALID_MOVE');
    if (before.listFrom !== source.listFrom && containerPrefix(prefix) !== containerPrefix(sourcePrefix)) throw new Error('INVALID_MOVE');
    return { position: before.moveFrom, listFrom: before.listFrom };
  }
  const after = candidates.find(item => item.moveTo === beforeFrom);
  if (!after || candidates.filter(item => item.listFrom === after.listFrom).at(-1) !== after) throw new Error('INVALID_MOVE');
  if (after.listFrom !== source.listFrom) {
    const prefix = /^[ \t>]*/.exec(model.text.slice(lineStart(model.text, after.moveTo)))![0];
    if (containerPrefix(prefix) !== containerPrefix(sourcePrefix)) throw new Error('INVALID_MOVE');
  }
  return { position: after.moveTo, listFrom: after.listFrom };
}
export function moveItemChanges(model: DocumentModel, sourceFrom: number, beforeFrom: number | null): TextChange[] {
  const source = requireItem(model, sourceFrom);
  const target = moveTarget(model, source, beforeFrom);
  if (target.position === source.moveFrom || target.position === source.moveTo) return [];
  const last = model.items.filter(item => item.parentFrom === source.parentFrom && item.listFrom === target.listFrom).at(-1)!;
  if (target.listFrom === source.listFrom && target.position === last.moveTo) {
    return [
      { from: source.moveFrom, to: source.moveTo, insert: '' },
      { from: last.to, to: last.moveTo, insert: model.text.slice(source.to, source.moveTo) + model.text.slice(source.moveFrom, source.to) + model.text.slice(last.to, last.moveTo) },
    ];
  }
  if (target.listFrom === source.listFrom && source === last && target.position < source.moveFrom) {
    const siblings = model.items.filter(item => item.parentFrom === source.parentFrom && item.listFrom === source.listFrom);
    const previous = siblings.at(-2)!;
    // Lezer 的条目终点可能包含 CR；交换分隔时必须把 CRLF 作为完整字符对保留。
    const previousTo = previous.to - Number(model.text[previous.to - 1] === '\r' && model.text[previous.to] === '\n');
    const sourceTo = source.to - Number(model.text[source.to - 1] === '\r' && model.text[source.to] === '\n');
    return [
      { from: target.position, to: target.position, insert: model.text.slice(source.moveFrom, sourceTo) + model.text.slice(previousTo, source.moveFrom) },
      { from: previousTo, to: source.moveTo, insert: model.text.slice(sourceTo, source.moveTo) },
    ];
  }
  const newline = model.text.includes('\r\n') ? '\r\n' : '\n';
  let insert = model.text.slice(source.moveFrom, source.moveTo);
  if (!insert.endsWith('\n')) insert += newline;
  const loose = target.listFrom === source.listFrom
    && model.items.some(item => item.listFrom === source.listFrom && /\r?\n[ \t]*\r?\n/.test(model.text.slice(item.to, item.moveTo)));
  if (loose && !/\r?\n[ \t]*\r?\n$/.test(insert)) insert += newline;
  if (target.position === model.text.length && !model.text.endsWith('\n')) insert = insert.replace(/(?:\r?\n[ \t]*)+$/, '');
  if (target.position > 0 && model.text[target.position - 1] !== '\n') insert = newline + insert;
  const removeFrom = source.moveTo === model.text.length && !model.text.endsWith('\n') && target.position < source.moveFrom
    ? source.moveFrom - newline.length : source.moveFrom;
  return [{ from: removeFrom, to: source.moveTo, insert: '' }, { from: target.position, to: target.position, insert }].sort((a,b)=>a.from-b.from);
}
export function moveItemPosition(model: DocumentModel, sourceFrom: number, beforeFrom: number | null, position: number): number {
  const source = requireItem(model, sourceFrom);
  if (position < source.moveFrom || position > source.moveTo) return position;
  const target = moveTarget(model, source, beforeFrom);
  if (target.position === source.moveFrom || target.position === source.moveTo) return position;
  const last = model.items.filter(item => item.parentFrom === source.parentFrom && item.listFrom === source.listFrom).at(-1)!;
  if (target.listFrom === source.listFrom && target.position === last.moveTo) {
    return last.to - (source.moveTo - source.moveFrom) + (source.moveTo - source.to) + position - source.moveFrom;
  }
  const prefix = target.position > 0 && model.text[target.position - 1] !== '\n' ? (model.text.includes('\r\n') ? 2 : 1) : 0;
  return target.position - (target.position > source.moveFrom ? source.moveTo - source.moveFrom : 0) + prefix + position - source.moveFrom;
}
export function indentItemChanges(model: DocumentModel, itemFrom: number, direction: 1 | -1): TextChange[] {
  const item = requireItem(model, itemFrom);
  const siblings = model.items.filter(entry => entry.listFrom === item.listFrom && entry.parentFrom === item.parentFrom);
  const previous = siblings[siblings.indexOf(item) - 1];
  if (direction === 1 && !previous) return [];
  if (direction === -1 && item.parentFrom === null) return [];
  if (model.text.slice(item.moveFrom, item.from).trim()) return [];
  const parent = direction === -1 ? requireItem(model, item.parentFrom!) : previous;
  const parentColumn = parent.from - lineStart(model.text, parent.from);
  const currentColumn = item.from - item.moveFrom;
  const amount = direction === 1 ? parent.markerTo - parent.markerFrom + 1 : currentColumn - parentColumn;
  if (amount <= 0) return [];
  const changes: TextChange[] = [];
  for (let start = item.moveFrom; start < item.moveTo;) {
    const end = model.text.indexOf('\n', start);
    const lineTo = end < 0 ? model.text.length : end;
    if (model.text.slice(start, lineTo).trim()) {
      if (direction === 1) changes.push({ from: start, to: start, insert: ' '.repeat(amount) });
      else {
        const spaces = model.text.slice(start, lineTo).match(/^ */)![0].length;
        changes.push({ from: start, to: start + Math.min(amount, spaces), insert: '' });
      }
    }
    if (end < 0) break; start = end + 1;
  }
  return changes;
}
