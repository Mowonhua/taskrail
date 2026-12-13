import { parseDocument } from '../markdown';
import { mergeContent } from '../sync/merge';
import type { TaskAnchor, TopicDocument } from '../topics/types';

type Body = { text: string; anchors: readonly TaskAnchor[] };

export function sameBody(a: Body, b: Body): boolean {
  return a.text === b.text && a.anchors.length === b.anchors.length && a.anchors.every((left, index) => {
    const right = b.anchors[index];
    return left.id === right.id && left.from === right.from && left.marker === right.marker
      && left.to === right.to && left.parentId === right.parentId;
  });
}

// 仅在合并的临时文本中标注身份，让同文换位也成为行级差异。合并后按 Lezer 的实际范围重建父子关系。
export function mergeTopic(base: TopicDocument, local: TopicDocument, remote: TopicDocument): TopicDocument | null {
  if (remote.revision < base.revision || remote.archived !== base.archived) return null;
  if (remote.revision === base.revision && !sameBody(base, remote)) return null;
  if (sameBody(base, remote)) return { ...remote, text: local.text, anchors: local.anchors };
  if (sameBody(base, local) || sameBody(local, remote)) return remote;
  const marker = crypto.randomUUID();
  const identities: TaskAnchor[] = [];
  const tags = new Map<string, number>();
  function annotate(doc: TopicDocument) {
    let text = '';
    let start = 0;
    for (const anchor of doc.anchors) {
      if (!tags.has(anchor.id)) {
        tags.set(anchor.id, identities.length);
        identities.push(anchor);
      }
      text += doc.text.slice(start, anchor.marker) + marker + tags.get(anchor.id) + ':';
      start = anchor.marker;
    }
    return { ...remote, text: text + doc.text.slice(start) };
  }
  const merged = mergeContent(annotate(base), annotate(local), annotate(remote));
  if (!merged) return null;
  const markers = new Map<number, string>();
  let removed = 0;
  const text = merged.text.replace(new RegExp(marker + '(\\d+):', 'g'), (tag, index, at) => {
    markers.set(at - removed, identities[Number(index)].id);
    removed += tag.length;
    return '';
  });
  const tasks = parseDocument(text).tasks;
  if (tasks.length !== markers.size || new Set(markers.values()).size !== tasks.length) return null;
  const anchors: TaskAnchor[] = [];
  const stack: TaskAnchor[] = [];
  for (const task of tasks) {
    const marker = task.task!.from;
    const id = markers.get(marker);
    if (!id) return null;
    while (stack.length && stack[stack.length - 1].to <= task.from) stack.pop();
    const anchor = { id, from: task.from, to: task.to, marker, parentId: stack.at(-1)?.id ?? null };
    anchors.push(anchor);
    stack.push(anchor);
  }
  return { ...remote, text, anchors };
}
