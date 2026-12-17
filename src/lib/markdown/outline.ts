import type { DocumentModel, HiddenRange } from './types';
import { archiveSections } from './archive';

export interface OutlineEntry {
  from: number;
  level: number;
  text: string;
  visible: boolean;
}

export function outlineEntries(model: DocumentModel, tab: 'todo' | 'archive', hidden: HiddenRange[] = []): OutlineEntry[] {
  const sections = archiveSections(model);
  const inArchive = (from: number): boolean => sections.some(section => from >= section.from && from < section.to);
  const isHidden = (from: number): boolean => hidden.some(range => from >= range.from && from < range.to);
  return model.headings
    .filter(heading => tab === 'archive' ? inArchive(heading.from) : !inArchive(heading.from))
    .map(heading => ({ from: heading.from, level: heading.level, text: heading.text, visible: !isHidden(heading.from) }));
}

export interface OutlinePosition { from: number; top: number }

export function activeOutlineFrom(positions: readonly OutlinePosition[], scrollTop: number, listed: ReadonlySet<number>, maxScroll = Number.POSITIVE_INFINITY): number | null {
  if (positions.length && maxScroll - scrollTop <= 1) {
    for (let index = positions.length - 1; index >= 0; index--) {
      if (listed.has(positions[index].from)) return positions[index].from;
    }
    return null;
  }
  let candidate: number | null = null;
  for (const item of positions) {
    if (item.top > scrollTop + 1) break;
    candidate = item.from;
  }
  if (candidate === null) candidate = positions[0]?.from ?? null;
  return candidate !== null && listed.has(candidate) ? candidate : null;
}
