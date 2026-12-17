import { GFM, parser } from '@lezer/markdown';
import type { SyntaxNode } from '@lezer/common';
import { cjkStrikethrough } from '../markdown/cjk';

const notesParser = parser.configure([GFM, cjkStrikethrough()]);

type LinkReferences = ReadonlyMap<string, { url: string; title: string }>;

const inlineTags: Record<string, string> = { Emphasis: 'em', StrongEmphasis: 'strong', Strikethrough: 'del', InlineCode: 'code' };

const entityCache = new Map<string, string>();

function decodeText(value: string): string {
  return value.replace(/\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/g, '$1').replace(/&(?:#[xX][\da-fA-F]+|#\d+|[a-zA-Z][a-zA-Z\d]*);/g, entity => {
    const cached = entityCache.get(entity);
    if (cached !== undefined) return cached;
    const decoder = document.createElement('textarea'); decoder.innerHTML = entity;
    if (entityCache.size >= 128) entityCache.delete(entityCache.keys().next().value!);
    entityCache.set(entity, decoder.value);
    return decoder.value;
  });
}

function normalizeLabel(label: string): string { return label.trim().replace(/[ \t\r\n]+/g, ' ').toUpperCase().toLowerCase(); }

function safeLinkUrl(value: string): string | null {
  const clean = value.trim();
  if (!clean || /[\u0000-\u001f\u007f]/.test(clean)) return null;
  return /^(https?:\/\/|mailto:\S)/i.test(clean) ? clean : null;
}

/** 图片目标额外放行常见位图类的 data URL，与 CSP 的 img-src 一致。 */
function safeImageUrl(value: string): string | null {
  const clean = value.trim();
  if (!clean || /[\u0000-\u001f\u007f]/.test(clean)) return null;
  return /^(https?:\/\/|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(clean) ? clean : null;
}

export function renderReleaseNotes(source: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const tree = notesParser.parse(source);
  const references = collectReferences(tree.topNode, source);
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    const rendered = renderBlock(node, source, references);
    if (rendered) fragment.append(rendered);
  }
  return fragment;
}

function collectReferences(root: SyntaxNode, source: string): LinkReferences {
  const references = new Map<string, { url: string; title: string }>();
  for (let node = root.firstChild; node; node = node.nextSibling) {
    if (node.name !== 'LinkReference') continue;
    const label = node.getChild('LinkLabel'); const url = node.getChild('URL');
    if (!label || !url) continue;
    const key = normalizeLabel(source.slice(label.from + 1, label.to - 1));
    if (!references.has(key)) {
      const title = node.getChild('LinkTitle');
      references.set(key, { url: decodeText(source.slice(url.from, url.to)), title: title ? decodeText(source.slice(title.from + 1, title.to - 1)) : '' });
    }
  }
  return references;
}

function linkDestination(node: SyntaxNode, source: string, references: LinkReferences, label: string): string {
  const url = node.getChild('URL');
  if (url) return decodeText(source.slice(url.from, url.to));
  const reference = node.getChild('LinkLabel');
  return references.get(normalizeLabel(reference ? source.slice(reference.from + 1, reference.to - 1) : label))?.url ?? '';
}

function element(name: string, content?: Node): HTMLElement {
  const element = document.createElement(name);
  if (content) element.append(content);
  return element;
}

function trimEdges(fragment: DocumentFragment): DocumentFragment {
  const trim = (child: ChildNode | null, side: 'start' | 'end'): void => {
    while (child instanceof Text) {
      const trimmed = side === 'start' ? child.data.replace(/^\s+/, '') : child.data.replace(/\s+$/, '');
      if (trimmed) { child.data = trimmed; return; }
      child.remove();
      child = side === 'start' ? fragment.firstChild : fragment.lastChild;
    }
  };
  trim(fragment.firstChild, 'start');
  trim(fragment.lastChild, 'end');
  return fragment;
}

function renderBlock(node: SyntaxNode, source: string, references: LinkReferences): Node | null {
  const heading = /^(?:ATX|Setext)Heading(\d)$/.exec(node.name);
  if (heading) return element(`h${heading[1]}`, trimEdges(renderInline(node, source, references)));
  if (node.name === 'Paragraph') return element('p', trimEdges(renderInline(node, source, references)));
  if (node.name === 'BulletList' || node.name === 'OrderedList') return renderList(node, source, references);
  if (node.name === 'Blockquote') {
    const quote = element('blockquote');
    for (let child = node.firstChild; child; child = child.nextSibling) {
      const rendered = renderBlock(child, source, references);
      if (rendered) quote.append(rendered);
    }
    return quote;
  }
  if (node.name === 'FencedCode' || node.name === 'CodeBlock') return renderCode(node, source);
  if (node.name === 'Table') return renderTable(node, source, references);
  if (node.name === 'HorizontalRule') return document.createElement('hr');
  return null;
}

function renderList(node: SyntaxNode, source: string, references: LinkReferences): HTMLElement {
  const list = element(node.name === 'OrderedList' ? 'ol' : 'ul');
  const tight = listIsTight(node, source);
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === 'ListItem') list.append(renderListItem(child, source, references, tight));
  }
  return list;
}

function hasBlankLine(source: string, from: number, to: number): boolean {
  return /\n[ \t]*\r?\n/.test(source.slice(from, to));
}

function listIsTight(list: SyntaxNode, source: string): boolean {
  for (let item = list.firstChild; item; item = item.nextSibling) {
    if (item.name !== 'ListItem') continue;
    for (let child = item.firstChild; child; child = child.nextSibling) {
      if (child.name === 'Paragraph' && child.prevSibling && hasBlankLine(source, child.prevSibling.to, child.from)) return false;
    }
    const next = item.nextSibling;
    if (next && hasBlankLine(source, item.to, next.from)) return false;
  }
  return true;
}

function renderListItem(item: SyntaxNode, source: string, references: LinkReferences, tight: boolean): HTMLElement {
  const itemElement = element('li');
  for (let child = item.firstChild; child; child = child.nextSibling) {
    if (child.name === 'ListMark') continue;
    if (child.name === 'Task') {
      const marker = child.getChild('TaskMarker');
      if (marker) {
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox'; checkbox.disabled = true;
        checkbox.checked = source.slice(marker.from + 1, marker.to - 1).toLowerCase() === 'x';
        itemElement.append(checkbox, trimEdges(renderInline(child, source, references, marker.to, child.to)));
      } else itemElement.append(renderInline(child, source, references));
      continue;
    }
    if (child.name === 'Paragraph' && tight) {
      itemElement.append(trimEdges(renderInline(child, source, references)));
      continue;
    }
    const rendered = renderBlock(child, source, references);
    if (rendered) itemElement.append(rendered);
  }
  return itemElement;
}

function renderCode(node: SyntaxNode, source: string): HTMLElement | null {
  const lines = source.slice(node.from, node.to).split('\n');
  if (node.name === 'FencedCode') {
    lines.shift();
    if (lines.length && /^(`{3,}|~{3,})[ \t]*$/.test(lines[lines.length - 1].trim())) lines.pop();
  } else {
    for (let index = 0; index < lines.length; index++) lines[index] = lines[index].replace(/^ {1,4}/, '');
  }
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return null;
  return element('pre', element('code', document.createTextNode(lines.join('\n'))));
}

function renderTable(node: SyntaxNode, source: string, references: LinkReferences): HTMLElement {
  const columnsOf = (row: SyntaxNode): (SyntaxNode | null)[] => {
    const cells: (SyntaxNode | null)[] = [];
    let pending: SyntaxNode | null = null;
    for (let child = row.firstChild; child; child = child.nextSibling) {
      if (child.name === 'TableCell') pending = child;
      if (child.name === 'TableDelimiter' && child.from !== row.from) { cells.push(pending); pending = null; }
    }
    if (pending || row.lastChild?.name !== 'TableDelimiter') cells.push(pending);
    return cells;
  };
  const header = node.getChild('TableHeader');
  const columns = header ? columnsOf(header).length : 0;
  const table = element('table');
  if (!columns || !header) return table;
  const delimiter = node.getChild('TableDelimiter');
  const alignment = delimiter ? source.slice(delimiter.from, delimiter.to).split('|').map(part => part.trim()).filter(Boolean)
    .map(part => part.startsWith(':') && part.endsWith(':') ? 'center' : part.endsWith(':') ? 'right' : part.startsWith(':') ? 'left' : '') : [];
  const fill = (row: SyntaxNode, name: 'th' | 'td', parent: HTMLElement): void => {
    const cells = columnsOf(row);
    const rowElement = element('tr');
    for (let column = 0; column < columns; column++) {
      const cellElement = element(name);
      const cell = cells[column];
      if (cell) cellElement.append(trimEdges(renderInline(cell, source, references)));
      if (alignment[column]) cellElement.style.textAlign = alignment[column];
      rowElement.append(cellElement);
    }
    parent.append(rowElement);
  };
  const head = element('thead');
  fill(header, 'th', head);
  table.append(head);
  const body = element('tbody');
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === 'TableRow') fill(child, 'td', body);
  }
  if (body.hasChildNodes()) table.append(body);
  return table;
}

function renderInline(parent: SyntaxNode, source: string, references: LinkReferences, from = parent.from, to = parent.to): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const end = Math.min(to, parent.to);
  let position = Math.max(from, parent.from);
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child.to <= position) continue;
    if (child.from >= end) break;
    if (child.from > position) fragment.append(document.createTextNode(source.slice(position, child.from)));
    const raw = source.slice(child.from, child.to);
    const tag = inlineTags[child.name];
    if (tag) fragment.append(element(tag, renderInline(child, source, references)));
    else if (child.name === 'Link' || child.name === 'Image' || child.name === 'Autolink' || child.name === 'URL') fragment.append(renderLinkish(child, source, references));
    else if (child.name === 'Escape') fragment.append(document.createTextNode(raw.slice(1)));
    else if (child.name === 'Entity') fragment.append(document.createTextNode(decodeText(raw)));
    else if (child.name === 'HardBreak') fragment.append(document.createElement('br'));
    position = child.to;
  }
  if (position < end) fragment.append(document.createTextNode(source.slice(position, end)));
  return fragment;
}

function renderLinkish(node: SyntaxNode, source: string, references: LinkReferences): Node {
  if (node.name === 'URL') return renderAutoLink(source.slice(node.from, node.to));
  if (node.name === 'Autolink') {
    const url = node.getChild('URL');
    return renderAutoLink(url ? source.slice(url.from, url.to) : source.slice(node.from, node.to));
  }
  const opening = node.firstChild;
  let closing = opening?.nextSibling ?? null;
  while (closing && !(closing.name === 'LinkMark' && source.slice(closing.from, closing.to) === ']')) closing = closing.nextSibling;
  if (!opening || !closing) return document.createTextNode(source.slice(node.from, node.to));
  const label = renderInline(node, source, references, opening.to, closing.from);
  const destination = linkDestination(node, source, references, source.slice(opening.to, closing.from));
  if (node.name === 'Image') {
    const clean = safeImageUrl(destination);
    if (!clean) return label;
    const image = document.createElement('img');
    image.src = clean; image.alt = source.slice(opening.to, closing.from); image.loading = 'lazy';
    return image;
  }
  const clean = safeLinkUrl(destination);
  if (!clean) return label;
  const link = element('a', label);
  link.setAttribute('href', clean);
  link.setAttribute('target', '_blank');
  link.setAttribute('rel', 'noopener noreferrer');
  return link;
}

/** 自动链接补全 www 与裸邮箱的协议；其余目标按原文走同一白名单。 */
function renderAutoLink(label: string): Node {
  const destination = /^www\./i.test(label) ? `http://${label}`
    : !/^[a-z][a-z\d+.-]*:/i.test(label) && /^[^\s@]+@[^\s@]+$/.test(label) ? `mailto:${label}` : label;
  const clean = safeLinkUrl(destination);
  if (!clean) return document.createTextNode(label);
  const link = element('a', document.createTextNode(label));
  link.setAttribute('href', clean);
  link.setAttribute('target', '_blank');
  link.setAttribute('rel', 'noopener noreferrer');
  return link;
}
