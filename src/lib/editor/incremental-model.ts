import type { ChangeSet } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';
import type { DocumentModel, ListItem, TextChange } from '../markdown';

const ordinaryText = /^[\p{L}\p{N} ]*$/u;
const excludedContexts = new Set(['InlineCode','FencedCode','CodeBlock','MathBlock','InlineMath','InlineMathUnclosed']);

function taskAtContent(model: DocumentModel, from: number, to: number): ListItem | null {
  let low = 0; let high = model.tasks.length;
  while (low < high) { const middle = (low+high) >>> 1; if (model.tasks[middle].from <= from) low = middle+1; else high = middle; }
  const item = model.tasks[low-1];
  return item && from >= item.contentFrom && to <= item.firstLineTo ? item : null;
}
function excludedContext(tree: Tree, position: number, side: -1 | 1): boolean {
  for (let node: SyntaxNode | null = tree.resolveInner(position,side); node; node = node.parent) if (excludedContexts.has(node.name)) return true;
  return false;
}
function listItemAt(tree: Tree, markerFrom: number): SyntaxNode | null {
  let node: SyntaxNode | null = tree.resolveInner(markerFrom,1);
  while (node && node.name !== 'ListItem') node = node.parent;
  return node;
}
function unchangedContainers(model: DocumentModel, item: ListItem, changes: ChangeSet, nextTree: Tree): boolean {
  const oldItem = listItemAt(model.tree,item.markerFrom);
  const nextItem = listItemAt(nextTree,changes.mapPos(item.markerFrom,1));
  if (!oldItem || !nextItem || !nextItem.getChild('Task')?.getChild('TaskMarker')) return false;
  let previous: SyntaxNode | null = oldItem;
  let next: SyntaxNode | null = nextItem;
  while (previous && next) {
    if (previous.name !== next.name || changes.mapPos(previous.from,1) !== next.from || changes.mapPos(previous.to,1) !== next.to) return false;
    previous = previous.parent; next = next.parent;
  }
  return previous === null && next === null;
}

export function tryMapTaskCheck(previous: DocumentModel, changes: ChangeSet, text: string, tree: Tree): DocumentModel | null {
  if (text.length !== previous.text.length || tree.length !== text.length) return null;
  const edits: TextChange[] = [];
  changes.iterChanges((from, to, _start, _end, insert) => edits.push({ from, to, insert: insert.toString() }), true);
  if (edits.length !== 1) return null;
  const { from, to, insert } = edits[0];
  if (to !== from + 1 || !/^[ xX]$/.test(insert)) return null;
  const taskIndex = previous.tasks.findIndex(item => item.task!.from === from - 1);
  if (taskIndex < 0) return null;
  const item = previous.tasks[taskIndex];
  const marker = tree.resolveInner(from, 1);
  if (marker.name !== 'TaskMarker' || marker.from !== item.task!.from || marker.to !== item.task!.to
    || !unchangedContainers(previous, item, changes, tree)) return null;
  const updated = { ...item, task: { ...item.task!, checked: insert !== ' ' } };
  const items = previous.items.slice();
  const tasks = previous.tasks.slice();
  items[items.indexOf(item)] = updated;
  tasks[taskIndex] = updated;
  return { text, tree, items, tasks, headings: previous.headings };
}

export function tryMapTaskTextEdit(previous: DocumentModel, changes: ChangeSet, nextText: string, nextTree: Tree): DocumentModel | null {
  if (changes.empty || changes.length !== previous.text.length || changes.newLength !== nextText.length || nextTree.length !== nextText.length) return null;
  const edits: TextChange[] = [];
  changes.iterChanges((from,to,_nextFrom,_nextTo,insert)=>edits.push({ from,to,insert:insert.toString() }),true);
  if (edits.length !== 1) return null;
  const edit = edits[0];
  if (!ordinaryText.test(edit.insert) || !ordinaryText.test(previous.text.slice(edit.from,edit.to))) return null;
  const target = taskAtContent(previous,edit.from,edit.to);
  if (!target) return null;
  if (excludedContext(previous.tree,edit.from,1) || excludedContext(previous.tree,edit.to,-1)) return null;
  if (!unchangedContainers(previous,target,changes,nextTree)) return null;

  const delta = nextText.length-previous.text.length;
  const map = (position: number): number => {
    if (position < edit.from) return position;
    if (position >= edit.to) return position + delta;
    return changes.mapPos(position, 1);
  };
  const items: ListItem[] = [];
  const tasks: ListItem[] = [];
  for (const item of previous.items) {
    let mapped = item;
    if (item === target || (delta !== 0 && Math.max(item.to,item.moveTo,item.listTo,item.firstLineTo) >= edit.from)) {
      mapped = {
        ...item,
        from: map(item.from), to: map(item.to), firstLineTo: map(item.firstLineTo),
        markerFrom: map(item.markerFrom), markerTo: map(item.markerTo), contentFrom: map(item.contentFrom),
        moveFrom: map(item.moveFrom), moveTo: map(item.moveTo),
        parentFrom: item.parentFrom === null ? null : map(item.parentFrom),
        listFrom: map(item.listFrom), listTo: map(item.listTo),
        children: item.children.length ? item.children.map(map) : item.children,
        task: item.task ? { checked:item.task.checked, from:map(item.task.from), to:map(item.task.to) } : null,
      };
      if (item === target) {
        const leading = nextText.slice(mapped.task!.to,mapped.firstLineTo).search(/[^ \t]/);
        mapped.contentFrom = leading < 0 ? mapped.firstLineTo : mapped.task!.to+leading;
      }
    }
    items.push(mapped); if (mapped.task) tasks.push(mapped);
  }
  const headings = delta ? previous.headings.map(heading=>({ ...heading,from:map(heading.from),to:map(heading.to) })) : previous.headings;
  return { text:nextText,tree:nextTree,items,tasks,headings };
}
