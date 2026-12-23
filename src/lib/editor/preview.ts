import { get } from 'svelte/store';
import { translate, locale } from '../i18n';
import { StateEffect, StateField, Transaction, type EditorState, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import katex from 'katex';
import { completedChildGroups, getHiddenRanges, itemsByFrom, type DocumentModel, type ListItem } from '../markdown';
import { hiddenContentRanges } from './visibility';
import { actionsFacet, documentField, expandedCompletedGroupsField, foldsField, headingAddFacet, modeFacet, resourcesFacet } from './state';
import { previewWindowField } from './viewport';
import type { EditorOptions } from './types';
import { CodeLanguageWidget } from './code-language';
import { paragraphLayout } from './paragraphs';
import { activateFencedBlock, fencedBlocks, pendingFencedBlock } from './fenced-blocks';
import { removeEmptyFencedBlock } from './fenced-block-editing';
import { scanCanvasBlocks } from '../canvas/model';
import { CanvasWidget } from './canvas';
import { getTaskAnchors, type TaskAnchor } from './task-anchors';
import { lockedTask, openCommentsField, taskRowsField, type TaskRowOptions } from './task-rows';
import { TaskActivityWidget, TaskCommentsWidget } from './task-widgets';

interface InlineContext {
  model: DocumentModel;
  resources: Pick<EditorOptions, 'resolveResource' | 'openLink'>;
  placeCaret?: (from: number) => void;
}

function inlineContext(view: EditorView): InlineContext {
  return { model: view.state.field(documentField), resources: view.state.facet(resourcesFacet), placeCaret: from => view.state.facet(actionsFacet).placeCaret(from) };
}

function disclosureChevron(): SVGSVGElement {
  const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  arrow.setAttribute('class', 'fm-disclosure-chevron');
  arrow.setAttribute('width', '16'); arrow.setAttribute('height', '16'); arrow.setAttribute('viewBox', '0 0 20 20');
  arrow.setAttribute('fill', 'none'); arrow.setAttribute('stroke', 'currentColor'); arrow.setAttribute('stroke-width', '1.5');
  arrow.setAttribute('stroke-linecap', 'round'); arrow.setAttribute('stroke-linejoin', 'round'); arrow.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'm7 4 6 6-6 6'); arrow.append(path);
  return arrow;
}

function plusGlyph(): SVGSVGElement {
  const plus = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  plus.setAttribute('class', 'fm-heading-add-icon');
  plus.setAttribute('width', '12'); plus.setAttribute('height', '12'); plus.setAttribute('viewBox', '0 0 20 20');
  plus.setAttribute('fill', 'none'); plus.setAttribute('stroke', 'currentColor'); plus.setAttribute('stroke-width', '1.8');
  plus.setAttribute('stroke-linecap', 'round'); plus.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M10 4.5v11M4.5 10h11'); plus.append(path);
  return plus;
}

function disclosureRow(view: EditorView, className: string, action: 'toggleFold' | 'toggleCompletedGroup'): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button'; element.className = `fm-disclosure-row ${className}`;
  const marker = document.createElement('span'); marker.className = 'fm-disclosure-marker'; marker.append(disclosureChevron());
  const label = document.createElement('span'); label.className = 'fm-disclosure-label';
  element.append(marker, label);
  element.addEventListener('click', () => {
    const from = Number(element.dataset.disclosureFrom);
    view.state.facet(actionsFacet)[action](from);
    if (action === 'toggleFold' && !element.isConnected) view.dom.querySelector<HTMLButtonElement>(`.fm-fold-button[data-fold="${from}"]`)?.focus();
  });
  return element;
}

function updateDisclosureRow(element: HTMLElement, from: number, depth: number, label: string, expanded: boolean, ariaLabel = label): void {
  element.dataset.disclosureFrom = String(from);
  element.style.setProperty('--fm-disclosure-indent', `calc(var(--editor-font-size, 16px) * ${depth * 2})`);
  element.querySelector('.fm-disclosure-label')!.textContent = label;
  element.setAttribute('aria-label', ariaLabel); element.setAttribute('aria-expanded', String(expanded));
}

class ItemWidget extends WidgetType {
  private readonly uiLocale = get(locale);
  constructor(readonly item: ListItem, readonly folded: boolean, readonly label: string,
    readonly action: 'toggle' | 'locked' | 'sort' | 'accept') { super(); }
  eq(other: ItemWidget): boolean {
    return this.uiLocale === other.uiLocale && this.item.from === other.item.from && this.item.to === other.item.to &&
      this.item.firstLineTo === other.item.firstLineTo && this.item.task?.checked === other.item.task?.checked &&
      this.folded === other.folded && this.label === other.label && this.action === other.action;
  }
  private updateCheckbox(marker: HTMLButtonElement): void {
    const checked = !!this.item.task?.checked;
    marker.disabled = this.action === 'locked';
    if (this.action === 'sort') marker.setAttribute('aria-readonly', 'true');
    else marker.removeAttribute('aria-readonly');
    marker.title = this.action === 'accept' ? translate('确认完成') : '';
    marker.setAttribute('aria-checked', String(checked));
    marker.setAttribute('aria-label', marker.title || translate(checked ? '恢复任务' : '完成任务'));
  }
  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement('span');
    wrapper.dataset.itemFrom = String(this.item.from); wrapper.dataset.itemTo = String(this.item.to);
    wrapper.className = `fm-item-controls${this.folded ? ' is-folded' : ''}`;
    const actions = view.state.facet(actionsFacet);
    const fold = document.createElement('button');
    fold.type = 'button';
    fold.className = 'fm-fold-button';
    fold.append(disclosureChevron());
    fold.setAttribute('aria-label', this.folded ? translate('展开条目') : translate('折叠条目'));
    fold.setAttribute('aria-expanded', String(!this.folded));
    fold.dataset.fold = String(this.item.from);
    if (this.item.to <= this.item.firstLineTo) { fold.disabled = true; fold.classList.add('is-empty'); fold.tabIndex = -1; }
    fold.addEventListener('click', event => { event.preventDefault(); actions.toggleFold(this.item.from); });
    const marker = document.createElement('button');
    marker.type = 'button';
    marker.className = this.item.task ? 'fm-task-checkbox' : 'fm-list-marker';
    marker.dataset.listMarker = String(this.item.from);
    if (this.item.task) {
      marker.setAttribute('role', 'checkbox');
      this.updateCheckbox(marker);
      marker.addEventListener('click', event => {
        event.preventDefault();
        if (!marker.hasAttribute('aria-readonly') && (event.detail === 0 || view.state.facet(resourcesFacet).nativeSelection))
          actions.toggleTask(this.item.from);
      });
    } else {
      marker.textContent = this.label;
      marker.setAttribute('aria-label', translate('列表项标记，按 Alt 和方向键排序'));
    }
    marker.addEventListener('keydown', event => {
      if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault(); actions.moveItem(this.item.from, event.key === 'ArrowUp' ? 'up' : 'down');
      }
    });
    wrapper.append(fold, marker);
    return wrapper;
  }
  updateDOM(wrapper: HTMLElement): boolean {
    if (wrapper.dataset.itemFrom !== String(this.item.from) || wrapper.dataset.itemTo !== String(this.item.to)) return false;
    const marker = wrapper.querySelector<HTMLButtonElement>('[data-list-marker]')!;
    if ((marker.getAttribute('role') === 'checkbox') !== !!this.item.task) return false;
    wrapper.classList.toggle('is-folded', this.folded);
    const fold = wrapper.querySelector<HTMLButtonElement>('.fm-fold-button')!;
    fold.setAttribute('aria-label', this.folded ? translate('展开条目') : translate('折叠条目'));
    fold.setAttribute('aria-expanded', String(!this.folded));
    const empty = this.item.to <= this.item.firstLineTo;
    fold.disabled = empty; fold.classList.toggle('is-empty', empty);
    if (empty) fold.tabIndex = -1; else fold.removeAttribute('tabindex');
    if (this.item.task) {
      this.updateCheckbox(marker);
    } else {
      marker.textContent = this.label;
      marker.setAttribute('aria-label', translate('列表项标记，按 Alt 和方向键排序'));
    }
    return true;
  }
  ignoreEvent(): boolean { return true; }
}

class NoteWidget extends WidgetType {
  private readonly uiLocale = get(locale);
  constructor(readonly label: string) { super(); }
  eq(other: NoteWidget): boolean { return this.uiLocale === other.uiLocale && this.label === other.label; }
  toDOM(): HTMLElement {
    const element = document.createElement('span');
    element.className = 'fm-hidden-note';
    element.textContent = this.label;
    return element;
  }
  ignoreEvent(): boolean { return true; }
}

class FoldedContentWidget extends WidgetType {
  private readonly uiLocale = get(locale);
  constructor(readonly item: ListItem) { super(); }
  eq(other: FoldedContentWidget): boolean { return this.uiLocale === other.uiLocale && this.item.from === other.item.from && this.item.depth === other.item.depth; }
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'fm-fold-expand fm-line-action';
    const button = disclosureRow(view, 'fm-fold-summary fm-line-action-button', 'toggleFold');
    button.classList.remove('fm-disclosure-row');
    wrap.append(button);
    this.updateDOM(wrap); return wrap;
  }
  updateDOM(wrap: HTMLElement): boolean {
    wrap.dataset.foldExpand = String(this.item.from);
    const element = wrap.querySelector<HTMLElement>('button')!;
    updateDisclosureRow(element, this.item.from, 0, translate('展开内容'), false, translate('展开折叠内容'));
    return true;
  }
  ignoreEvent(): boolean { return true; }
}

class CompletedGroupWidget extends WidgetType {
  private readonly uiLocale = get(locale);
  constructor(readonly parent: ListItem, readonly count: number, readonly expanded: boolean) { super(); }
  eq(other: CompletedGroupWidget): boolean { return this.uiLocale === other.uiLocale && this.parent.from === other.parent.from && this.parent.depth === other.parent.depth && this.count === other.count && this.expanded === other.expanded; }
  toDOM(view: EditorView): HTMLElement {
    const element = disclosureRow(view, 'fm-completed-summary', 'toggleCompletedGroup'); this.updateDOM(element); return element;
  }
  updateDOM(element: HTMLElement): boolean {
    updateDisclosureRow(element, this.parent.from, this.parent.depth + 1, translate('已完成 {count} 项', { count: this.count }), this.expanded);
    return true;
  }
  ignoreEvent(): boolean { return true; }
}

class EmptyCodeWidget extends WidgetType {
  private readonly uiLocale = get(locale);
  constructor(readonly from: number, readonly kind: 'code' | 'math' = 'code') { super(); }
  eq(other: EmptyCodeWidget): boolean { return this.uiLocale === other.uiLocale && this.from === other.from && this.kind === other.kind; }
  toDOM(view: EditorView): HTMLElement {
    const element = document.createElement('div');
    element.className = `fm-code-line fm-code-start fm-code-end fm-empty-code${this.kind === 'math' ? ' fm-math-edit-line' : ''}`;
    element.setAttribute('aria-label', this.kind === 'math' ? translate('空公式块') : translate('空代码块'));
    if (view.state.readOnly) return element;
    element.tabIndex = 0; element.setAttribute('role', 'button');
    const activate = (event: Event): void => {
      event.preventDefault();
      activateFencedBlock(view, this.from);
    };
    element.addEventListener('mousedown', event => { if (event.button === 0) activate(event); });
    element.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') activate(event);
      if (event.key === 'Backspace' && removeEmptyFencedBlock(view, this.from)) event.preventDefault();
    });
    return element;
  }
  ignoreEvent(): boolean { return true; }
}

/** 独立块间距计入 CodeMirror 的高度测量，不能用文本行外边距，否则鼠标定位会偏移。 */
class BlockGapWidget extends WidgetType {
  eq(): boolean { return true; }
  toDOM(): HTMLElement {
    const element = document.createElement('div');
    element.className = 'fm-block-gap';
    element.setAttribute('aria-hidden', 'true');
    return element;
  }
}

class HeadingAddWidget extends WidgetType {
  private readonly uiLocale = get(locale);
  constructor(readonly headingFrom: number, readonly anchor: number) { super(); }
  eq(other: HeadingAddWidget): boolean { return this.uiLocale === other.uiLocale && this.headingFrom === other.headingFrom && this.anchor === other.anchor; }
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'fm-heading-add fm-line-action';
    wrap.dataset.headingAdd = String(this.headingFrom);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'fm-heading-add-button fm-line-action-button';
    const label = document.createElement('span');
    label.textContent = translate('新增任务');
    button.append(plusGlyph(), label);
    button.addEventListener('click', event => { event.preventDefault(); view.state.facet(actionsFacet).insertTaskAt(this.anchor); });
    wrap.append(button);
    return wrap;
  }
  ignoreEvent(): boolean { return true; }
}

const headingAddHovered = new WeakMap<EditorView, HTMLElement | null>();
export const headingAddHover = EditorView.domEventHandlers({
  pointerover(event, view) {
    if (!(event.target instanceof Element)) return;
    setOpenHeadingAdd(view, event.target.closest<HTMLElement>('[data-heading-line], [data-fold-line], .fm-line-action'));
  },
  pointerout(event, view) {
    // 视图内部的移动交给随后的 pointerover 处理；真正离开编辑器 DOM 时才收起。
    if (event.relatedTarget instanceof Node && view.dom.contains(event.relatedTarget)) return;
    setOpenHeadingAdd(view, null);
  },
});

function setOpenHeadingAdd(view: EditorView, zone: HTMLElement | null): void {
  const previous = headingAddHovered.get(view) ?? null;
  if (!zone && !previous) return;
  const heading = zone?.dataset.headingLine ?? zone?.dataset.headingAdd;
  const fold = zone?.dataset.foldLine ?? zone?.dataset.foldExpand;
  const next = heading !== undefined ? view.dom.querySelector<HTMLElement>(`.fm-heading-add[data-heading-add="${heading}"]`)
    : fold !== undefined ? view.dom.querySelector<HTMLElement>(`.fm-fold-expand[data-fold-expand="${fold}"]`) : null;
  if (previous === next) return;
  previous?.classList.remove('is-open');
  next?.classList.add('is-open');
  headingAddHovered.set(view, next);
}

class IndentedWidget extends WidgetType {
  private readonly uiLocale = get(locale);
  constructor(readonly widget: WidgetType, readonly margin: string) { super(); }
  eq(other: IndentedWidget): boolean { return this.uiLocale === other.uiLocale && this.margin === other.margin && this.widget.constructor === other.widget.constructor && this.widget.eq(other.widget); }
  toDOM(view: EditorView): HTMLElement {
    const element = this.widget.toDOM(view);
    element.style.marginLeft = this.margin;
    return element;
  }
  ignoreEvent(event: Event): boolean { return this.widget.ignoreEvent(event); }
  destroy(dom: HTMLElement): void { this.widget.destroy(dom); }
}

const mathCache = new Map<string, string>();
class MathWidget extends WidgetType {
  private readonly uiLocale = get(locale);
  constructor(readonly expression: string, readonly block: boolean, readonly from: number, readonly valid: boolean, readonly source = '') { super(); }
  eq(other: MathWidget): boolean { return this.uiLocale === other.uiLocale && this.expression === other.expression && this.block === other.block && this.from === other.from && this.valid === other.valid && this.source === other.source; }
  toDOM(view: EditorView): HTMLElement {
    const context = inlineContext(view);
    if (this.block) context.placeCaret = () => { activateFencedBlock(view, this.from); };
    const rendered = this.render(context);
    if (!this.block) return rendered;
    const block = fencedBlocks(view.state).find(block => block.nodeFrom === this.from);
    if (!block) return rendered;
    const frame = document.createElement('div');
    frame.className = 'fm-math-frame';
    const source = view.state.sliceDoc(block.bodyFrom, block.bodyTo).split('\n');
    source.forEach((text, index) => {
      const line = document.createElement('div');
      line.className = `fm-math-size-line${index === 0 ? ' fm-code-start' : ''}${index === source.length - 1 ? ' fm-code-end' : ''}`;
      line.setAttribute('aria-hidden', 'true');
      line.textContent = text.startsWith(block.indent) ? text.slice(block.indent.length) : text;
      if (!line.textContent) line.append(document.createElement('br'));
      frame.append(line);
    });
    frame.append(rendered);
    return frame;
  }
  render(context: InlineContext): HTMLElement {
    const element = document.createElement(this.block ? 'div' : 'span');
    element.className = this.block ? 'fm-math-block' : 'fm-math-inline';
    element.setAttribute('aria-label', this.expression);
    try {
      if (!this.valid) throw new Error(translate('公式尚未闭合'));
      const key = `${this.block}:${this.expression}`;
      let markup = mathCache.get(key);
      if (!markup) {
        markup = katex.renderToString(this.expression, { displayMode: this.block, throwOnError: true, trust: false, strict: 'warn', maxExpand: 500 });
        if (mathCache.size >= 128) mathCache.delete(mathCache.keys().next().value!);
        mathCache.set(key, markup);
      }
      // HTML 只来自关闭 trust 的 KaTeX；用户原文从不直接进入 innerHTML。
      element.innerHTML = markup;
    } catch (error) {
      element.classList.add('fm-math-error');
      element.textContent = `${this.block ? '$$' : '$'}${this.expression}${this.valid ? (this.block ? '$$' : '$') : ''}`;
      element.title = error instanceof Error ? error.message : translate('公式无法排版');
    }
    if (context.placeCaret) element.addEventListener('mousedown', event => {
      event.preventDefault();
      if (!element.closest('[data-task-locked]')) context.placeCaret!(this.from + (this.block ? 2 : 1));
    });
    return element;
  }
  ignoreEvent(): boolean { return true; }
}

/** 只允许可安全显示的链接协议，原文本始终可通过进入编辑或源码视图修改。 */
function safeUrl(value: string, image: boolean): string | null {
  const clean = value.trim();
  if (/[\u0000-\u001f\u007f]/.test(clean)) return null;
  if (/^(https?:|mailto:|#|\.\.?\/|\/)/i.test(clean) || !/^[a-z][a-z\d+.-]*:/i.test(clean)) return clean;
  if (image && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(clean)) return clean;
  return null;
}

interface LinkTarget { url: string; title: string }
interface InlineLabel { node: SyntaxNode; source: string; sourceFrom: number; from: number; to: number }
const referenceCache = new WeakMap<DocumentModel, ReadonlyMap<string, LinkTarget>>();
const entityCache = new Map<string, string>();

function normalizeLabel(label: string): string { return label.trim().replace(/[ \t\r\n]+/g, ' ').toUpperCase().toLowerCase(); }

function decodeLinkText(value: string): string {
  return value.replace(/\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/g, '$1').replace(/&(?:#[xX][\da-fA-F]+|#\d+|[a-zA-Z][a-zA-Z\d]*);/g, entity => {
    const cached = entityCache.get(entity);
    if (cached !== undefined) return cached;
    const decoder = document.createElement('textarea'); decoder.innerHTML = entity;
    if (entityCache.size >= 128) entityCache.delete(entityCache.keys().next().value!);
    entityCache.set(entity, decoder.value);
    return decoder.value;
  });
}

function linkDestination(raw: string): string { return decodeLinkText(raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1) : raw); }

function linkReferences(model: DocumentModel): ReadonlyMap<string, LinkTarget> {
  const cached = referenceCache.get(model);
  if (cached) return cached;
  const references = new Map<string, LinkTarget>();
  model.tree.iterate({ enter: cursor => {
    if (cursor.name !== 'LinkReference') return;
    const node = cursor.node;
    const label = node.getChild('LinkLabel'); const url = node.getChild('URL'); const title = node.getChild('LinkTitle');
    if (label && url) {
      const key = normalizeLabel(model.text.slice(label.from + 1, label.to - 1));
      if (!references.has(key)) references.set(key, { url: linkDestination(model.text.slice(url.from, url.to)), title: title ? decodeLinkText(model.text.slice(title.from + 1, title.to - 1)) : '' });
    }
    return false;
  } });
  referenceCache.set(model, references);
  return references;
}

function linkWidget(node: SyntaxNode, model: DocumentModel, locked = false): LinkWidget | null {
  const text = (from: number, to: number): string => model.text.slice(from, to);
  if (node.name === 'Autolink' || node.name === 'URL') {
    const urlNode = node.name === 'URL' ? node : node.getChild('URL');
    if (!urlNode) return null;
    const label = text(urlNode.from, urlNode.to);
    const destination = /^www\./i.test(label) ? `http://${label}` : !/^[a-z][a-z\d+.-]*:/i.test(label) && /^[^\s@]+@[^\s@]+$/.test(label) ? `mailto:${label}` : label;
    return new LinkWidget(label, destination, node.from, false, locked);
  }
  if (node.name !== 'Link' && node.name !== 'Image') return null;
  const opening = node.firstChild;
  let closing = opening?.nextSibling ?? null;
  while (closing && !(closing.name === 'LinkMark' && text(closing.from, closing.to) === ']')) closing = closing.nextSibling;
  if (!opening || !closing) return null;
  const label = text(opening.to, closing.from);
  const url = node.getChild('URL'); const title = node.getChild('LinkTitle');
  let target: LinkTarget | undefined;
  if (url) target = { url: linkDestination(text(url.from, url.to)), title: title ? decodeLinkText(text(title.from + 1, title.to - 1)) : '' };
  else {
    const reference = node.getChild('LinkLabel');
    const referenceLabel = reference ? text(reference.from + 1, reference.to - 1) : '';
    target = linkReferences(model).get(normalizeLabel(referenceLabel || label));
  }
  if (!target) return null;
  return new LinkWidget(label, target.url, node.from, node.name === 'Image', locked, target.title, { node, source: model.text, sourceFrom: 0, from: opening.to, to: closing.from });
}

class LinkWidget extends WidgetType {
  private readonly uiLocale = get(locale);
  constructor(readonly label: string, readonly url: string, readonly from: number, readonly image: boolean,
    readonly locked: boolean, readonly title = '', readonly inline?: InlineLabel) { super(); }
  eq(other: LinkWidget): boolean {
    return this.uiLocale === other.uiLocale && this.label === other.label && this.url === other.url &&
      this.from === other.from && this.image === other.image && this.locked === other.locked && this.title === other.title;
  }
  toDOM(view: EditorView): HTMLElement { return this.render(inlineContext(view)); }
  render(context: InlineContext, from = this.inline?.from, to = this.inline?.to): HTMLElement {
    const resources = context.resources;
    const original = safeUrl(this.url, this.image) ?? (resources.resolveResource && !/[\u0000-\u001f\u007f]/.test(this.url) && /^(?:[a-z]:[\\/]|file:)/i.test(this.url) ? this.url : null);
    const url = original === null ? null : resources.resolveResource?.(original) ?? original;
    if (this.image && url) {
      const image = document.createElement('img');
      image.src = url; image.alt = this.inline ? inlineContent(this.inline.node, this.inline.source, this.inline.sourceFrom, context, Math.max(from!, this.inline.from), Math.min(to!, this.inline.to)).textContent ?? this.label : this.label; image.loading = 'lazy'; image.className = 'fm-image';
      if (this.title) image.title = this.title;
      if (!this.locked && context.placeCaret) image.addEventListener('click', () => context.placeCaret!(this.from + 2));
      return image;
    }
    const link: HTMLElement = document.createElement(context.placeCaret ? 'a' : 'span');
    link.className = 'fm-link';
    if (this.inline) link.append(inlineContent(this.inline.node, this.inline.source, this.inline.sourceFrom, context, Math.max(from!, this.inline.from), Math.min(to!, this.inline.to)));
    else link.textContent = this.label || this.url;
    if (!context.placeCaret) { if (this.title) link.title = this.title; return link; }
    if (url) link.setAttribute('href', url);
    link.title = this.locked ? this.title || this.url
      : this.title ? `${this.title} · ${translate('点击编辑；Ctrl + 点击打开链接')}` : translate('点击编辑；Ctrl + 点击打开链接');
    link.setAttribute('rel', 'noopener noreferrer'); link.setAttribute('target', '_blank');
    link.addEventListener('click', event => {
      if (!this.locked && !event.ctrlKey && !event.metaKey) { event.preventDefault(); context.placeCaret!(this.from + 1); return; }
      if (original && resources.openLink) { event.preventDefault(); void resources.openLink(original); }
    });
    return link;
  }
  ignoreEvent(): boolean { return true; }
}

function inlineContent(node: SyntaxNode, source: string, sourceFrom: number, context: InlineContext, from = node.from, to = node.to): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const text = (start: number, end: number): string => source.slice(start - sourceFrom, end - sourceFrom);
  let position = from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.to <= from || child.from >= to) continue;
    if (child.from > position) fragment.append(document.createTextNode(text(position, child.from)));
    if (/Mark$/.test(child.name)) { position = child.to; continue; }
    const raw = text(Math.max(from, child.from), Math.min(to, child.to));
    const tag = ({ Emphasis: 'em', StrongEmphasis: 'strong', Strikethrough: 'del', InlineCode: 'code' } as Record<string, string>)[child.name];
    if (tag) {
      const element = document.createElement(tag);
      if (tag === 'code') element.className = 'fm-code';
      element.append(inlineContent(child, source, sourceFrom, context, Math.max(from, child.from), Math.min(to, child.to)));
      fragment.append(element);
    } else if (child.name === 'InlineMath' || child.name === 'InlineMathUnclosed') {
      if (child.to > to) { fragment.append(document.createTextNode(raw)); position = to; continue; }
      const valid = child.name === 'InlineMath';
      fragment.append(new MathWidget(raw.slice(1, valid ? -1 : undefined), false, child.from, valid).render(context));
    } else if (child.name === 'Link' || child.name === 'Image' || child.name === 'Autolink' || child.name === 'URL') {
      const widget = linkWidget(child, context.model);
      fragment.append(widget ? widget.render(context, from, to) : document.createTextNode(raw));
    } else if (child.name === 'Escape') fragment.append(document.createTextNode(raw.slice(1)));
    else if (child.name === 'Entity') fragment.append(document.createTextNode(decodeLinkText(raw)));
    else fragment.append(document.createTextNode(raw));
    position = child.to;
  }
  if (position < to) fragment.append(document.createTextNode(text(position, to)));
  return fragment;
}

export function renderTaskTitle(model: DocumentModel, item: ListItem, resources: InlineContext['resources'] = {}): DocumentFragment {
  let node: SyntaxNode | null = model.tree.resolveInner(item.contentFrom, 1);
  while (node && node.name !== 'Task' && node.name !== 'Paragraph') node = node.parent;
  if (!node) {
    const fragment = document.createDocumentFragment();
    fragment.append(document.createTextNode(model.text.slice(item.contentFrom, item.firstLineTo)));
    return fragment;
  }
  return inlineContent(node, model.text, 0, { model, resources }, item.contentFrom, item.firstLineTo);
}

class TableWidget extends WidgetType {
  private readonly uiLocale = get(locale);
  constructor(readonly source: string, readonly from: number, readonly node: SyntaxNode) { super(); }
  eq(other: TableWidget): boolean { return this.uiLocale === other.uiLocale && this.source === other.source && this.from === other.from; }
  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement('div'); wrapper.className = 'fm-table-wrap';
    const table = document.createElement('table');
    const delimiterNode = this.node.getChild('TableDelimiter');
    const delimiter = delimiterNode ? this.source.slice(delimiterNode.from - this.from, delimiterNode.to - this.from).trim().replace(/^\||\|$/g, '').split('|') : [];
    let columnCount = 0;
    for (let rowNode = this.node.firstChild; rowNode; rowNode = rowNode.nextSibling) {
      if (rowNode.name !== 'TableHeader' && rowNode.name !== 'TableRow') continue;
      const row = document.createElement('tr');
      const cells: (SyntaxNode | null)[] = [];
      let pending: SyntaxNode | null = null;
      for (let child = rowNode.firstChild; child; child = child.nextSibling) {
        if (child.name === 'TableCell') pending = child;
        if (child.name === 'TableDelimiter' && child.from !== rowNode.from) { cells.push(pending); pending = null; }
      }
      if (pending || rowNode.lastChild?.name !== 'TableDelimiter') cells.push(pending);
      if (rowNode.name === 'TableHeader') columnCount = cells.length;
      for (let column = 0; column < columnCount; column++) {
        const cellNode = cells[column];
        const cell = document.createElement(rowNode.name === 'TableHeader' ? 'th' : 'td');
        cell.dataset.sourceFrom = String(cellNode?.from ?? rowNode.from);
        const alignment = delimiter[column]?.trim() ?? '';
        if (alignment.endsWith(':')) cell.style.textAlign = alignment.startsWith(':') ? 'center' : 'right';
        if (cellNode) cell.append(inlineContent(cellNode, this.source, this.from, inlineContext(view)));
        row.append(cell);
      }
      table.append(row);
    }
    table.addEventListener('mousedown', event => {
      if (event.defaultPrevented || ((event.ctrlKey || event.metaKey) && (event.target as Element).closest('a'))) return;
      event.preventDefault();
      const cell = (event.target as Element).closest<HTMLElement>('[data-source-from]');
      view.state.facet(actionsFacet).placeCaret(cell ? Number(cell.dataset.sourceFrom) : this.from + 1);
    });
    wrapper.append(table);
    return wrapper;
  }
  ignoreEvent(): boolean { return true; }
}

interface PreviewStructure {
  lockedLines: ReadonlySet<number>;
  rows?: TaskRowOptions | null;
  anchors?: readonly TaskAnchor[];
  comments?: ReadonlySet<string>;
  mode: string;
  language: string;
  folds: ReadonlySet<number>;
  expandedGroups: ReadonlySet<number>;
  window: { from: number; to: number };
  hidden: { from: number; to: number; widget: WidgetType | undefined; block: boolean }[];
  decorations: DecorationSet;
}
const structureCache = new WeakMap<DocumentModel, PreviewStructure>();

function buildPreview(state: EditorState, composing = false): DecorationSet {
  const mode = state.facet(modeFacet);
  if (mode === 'source') return Decoration.set(hiddenContentRanges(state).map(range => Decoration.replace({ block: true, inclusiveEnd: false }).range(range.from, range.to)), true);
  const model = state.field(documentField);
  const folds = state.field(foldsField);
  const expandedGroups = state.field(expandedCompletedGroupsField);
  const ranges: Range<Decoration>[] = [];
  const window = state.field(previewWindowField);
  const rows = state.field(taskRowsField, false);
  const anchors = rows ? getTaskAnchors(state) : undefined;
  const comments = state.field(openCommentsField, false);
  let cached = structureCache.get(model);
  if (cached && (cached.rows !== rows || cached.anchors !== anchors || cached.comments !== comments)) cached = undefined;
  if (cached?.language !== get(locale) || cached.mode !== mode || cached.folds !== folds || cached.expandedGroups !== expandedGroups || cached.window !== window) cached = undefined;
  const merged: PreviewStructure['hidden'] = cached?.hidden ?? [];
  if (!cached) {
    for (const range of hiddenContentRanges(state)) {
      const parent = range.itemFrom === null ? undefined : itemsByFrom(model).get(range.itemFrom);
      const widget = range.kind === 'completed-group' && parent ? new CompletedGroupWidget(parent, range.count, false)
        : range.kind === 'fold' && parent && !(rows?.mountComments && parent.task) ? new FoldedContentWidget(parent)
        : range.itemFrom !== null && range.count ? new NoteWidget(translate('已完成 {count} 项', { count: range.count })) : undefined;
      merged.push({ from: range.from, to: range.to, widget, block: range.kind !== 'fold' });
    }
    for (const [index, range] of merged.entries()) {
      const to = !range.block && range.to < state.doc.length ? range.to - 1 : range.to;
      const previous = merged[index - 1];
      const completedTail = range.widget instanceof CompletedGroupWidget
        || previous?.widget instanceof CompletedGroupWidget && previous.to === range.from;
      ranges.push(Decoration.replace({ widget: range.widget, block: range.block, inclusiveEnd: completedTail && to === state.doc.length }).range(range.from, to));
    }
  }
  const overlappingRange = (from: number, to: number): typeof merged[number] | undefined => {
    let low = 0; let high = merged.length;
    while (low < high) { const middle = (low + high) >>> 1; if (merged[middle].to <= from) low = middle + 1; else high = middle; }
    const range = merged[low];
    return range && range.from < to ? range : undefined;
  };
  const overlapsHidden = (from: number, to: number): boolean => !!overlappingRange(from, to);
  const addMark = (from: number, to: number, className: string): void => { if (from < to && !overlapsHidden(from, to)) ranges.push(Decoration.mark({ class: className }).range(from, to)); };
  const hide = (from: number, to: number): void => { if (from < to && !overlapsHidden(from, to)) ranges.push(Decoration.replace({}).range(from, to)); };
  const lines = new Set<string>();
  const lineStyle = (from: number, className: string): void => {
    const start = state.doc.lineAt(from).from;
    if (overlapsHidden(start, start + 1) || lines.has(`${start}:${className}`)) return;
    lines.add(`${start}:${className}`); ranges.push(Decoration.line({ class: className }).range(start));
  };
  if (!cached) {
    for (const group of completedChildGroups(model)) {
      if (!expandedGroups.has(group.parentFrom!) || overlapsHidden(group.from, group.from + 1)) continue;
      const parent = itemsByFrom(model).get(group.parentFrom!)!;
      ranges.push(Decoration.widget({ widget: new CompletedGroupWidget(parent, group.count, true), block: true, side: -1 }).range(group.from));
    }
    const orderedCounters = new Map<number, number>();
    const lockedLines = new Set<number>();
    let taskIndex = 0;
    let lockedUntil = 0;
    for (const item of model.items) {
      if (item.from > window.to) break;
      const anchor = item.task ? anchors?.[taskIndex++] : undefined;
      const meta = anchor && rows?.rows.get(anchor.id);
      const lockedRoot = anchor && lockedTask(meta);
      if (lockedRoot) lockedUntil = Math.max(lockedUntil, anchor.to);
      const marker = model.text.slice(item.markerFrom, item.markerTo);
      let label = '•';
      if (/^\d/.test(marker)) { const number = orderedCounters.get(item.listFrom) ?? Number.parseInt(marker); orderedCounters.set(item.listFrom, number + 1); label = `${number}.`; }
      if (item.firstLineTo < window.from || overlapsHidden(item.from, item.firstLineTo)) continue;
      const locked = !!anchor && item.from < lockedUntil;
      const canAccept = meta?.state === 'delivered' && meta.canAccept && !!rows?.onAccept;
      const sortable = lockedRoot && mode === 'todo' && !state.readOnly && !state.facet(resourcesFacet).nativeSelection;
      const action = canAccept ? 'accept' : sortable ? 'sort' : locked ? 'locked' : 'toggle';
      const controls = new ItemWidget(item, folds.has(item.from), label, action);
      ranges.push(Decoration.replace({ widget: controls }).range(item.markerFrom, item.contentFrom));
      lineStyle(item.from, `fm-list-line${item.task?.checked ? ' fm-completed-line' : ''}`);
      if (folds.has(item.from)) ranges.push(Decoration.line({ attributes: { 'data-fold-line': String(item.from) } }).range(state.doc.lineAt(item.from).from));
      if (!rows || !anchor) continue;
      const open = comments?.has(anchor.id) ?? false;
      const attributes: Record<string, string> = { 'data-task-id': anchor.id };
      const lineFrom = state.doc.lineAt(item.from).from;
      if (locked) {
        lockedLines.add(lineFrom);
        attributes['data-task-locked'] = '';
        if (rows.mountComments) attributes['data-row-comments'] = String(open);
      }
      ranges.push(Decoration.line({ attributes }).range(lineFrom));
      if (open || locked && rows.mountComments || meta?.commentCount || meta?.state && meta.agent) {
        const widget = new TaskActivityWidget(anchor.id, meta, open, !!rows.mountComments);
        ranges.push(Decoration.widget({ widget, side: 1 }).range(item.contentFrom));
      }
      if (open && rows.mountComments) {
        const widget = new TaskCommentsWidget(rows.topicId, anchor.id, rows.mountComments);
        const folded = folds.has(item.from) && overlappingRange(item.firstLineTo, item.firstLineTo + 1);
        let position = item.firstLineTo;
        if (folded) position = folded.to < state.doc.length ? folded.to - 1 : folded.to;
        ranges.push(Decoration.widget({ widget, block: true, side: 1 }).range(position));
      }
    }
    cached = { mode, language: get(locale), folds, expandedGroups, window, hidden: merged, decorations: Decoration.set(ranges, true), rows, anchors, comments, lockedLines };
    structureCache.set(model, cached);
    ranges.length = 0;
  }
  const { lockedLines } = cached;
  const lockedAt = (position: number) => lockedLines.size > 0 && lockedLines.has(state.doc.lineAt(position).from);
  const active = (from: number, to: number): boolean => mode !== 'archive' &&
    state.selection.ranges.some(selection => selection.from <= to && selection.to >= from) && !lockedAt(from);
  // CodeMirror 的行和块控件是平级 DOM，不能依赖列表祖先的 CSS 继承缩进。
  // 深层条目覆盖父项的行归属；仅隐藏容器要求的前导空白，代码自身缩进必须保留。
  const layout = new Map<number, { margin: string; prefixTo: number }>();
  for (const item of model.items) {
    if (item.from > window.to) break;
    if (item.to < window.from) continue;
    const opening = state.doc.lineAt(item.from);
    const markerEnd = item.markerTo - opening.from;
    const continuation = markerEnd + (opening.text.slice(markerEnd).match(/^[ \t]+/)?.[0].length ?? 0);
    const first = state.doc.lineAt(Math.max(item.from, window.from)).number;
    const last = state.doc.lineAt(Math.min(item.to, window.to)).number;
    for (let number = first; number <= last; number++) {
      const line = state.doc.line(number);
      const heading = number === opening.number;
      const whitespace = line.text.match(/^[ \t]*/)?.[0].length ?? 0;
      const depth = item.depth + (heading ? 0 : 1);
      layout.set(line.from, { margin: `calc(var(--editor-font-size, 16px) * ${depth * 2})`, prefixTo: line.from + Math.min(whitespace, heading ? item.markerFrom - line.from : continuation) });
    }
  }
  const paragraphs = paragraphLayout(state);
  const editableBlocks = new Map(fencedBlocks(state).map(block => [block.nodeFrom, block]));
  const canvases = new Map(scanCanvasBlocks(model.text, model.tree).map(block => [state.doc.lineAt(block.from).from, block]));
  for (const paragraph of paragraphs.paragraphs) {
    if (paragraph.from > window.to) break;
    if (paragraph.kind === 'empty' && paragraph.to >= window.from && !overlapsHidden(paragraph.from, paragraph.to + 1)) {
      ranges.push(Decoration.line({ attributes: { 'data-empty-paragraph-from': String(paragraph.from) } }).range(paragraph.from));
    }
    if (paragraph.kind === 'text' && !paragraph.item && paragraph.to >= window.from) lineStyle(paragraph.from, 'fm-paragraph');
    if (!paragraph.item || paragraph.kind === 'literal' || paragraph.to < window.from) continue;
    const first = state.doc.lineAt(Math.max(paragraph.from, window.from)).number;
    const last = state.doc.lineAt(Math.min(paragraph.to, window.to)).number;
    for (let number = first; number <= last; number++) {
      const line = state.doc.line(number);
      if (line.from === paragraph.item.moveFrom) continue;
      const whitespace = line.text.match(/^[ \t]*/)?.[0].length ?? 0;
      layout.set(line.from, {
        margin: `calc(var(--editor-font-size, 16px) * ${(paragraph.item.depth + 1) * 2})`,
        prefixTo: line.from + Math.min(whitespace, paragraph.indent.length),
      });
    }
  }
  const replacedBlocks: { from: number; to: number }[] = [];
  const blockReplacement = (node: SyntaxNode, widget: WidgetType, includeLineBreak = false): void => {
    const line = state.doc.lineAt(node.from);
    const from = /^[ \t]*$/.test(model.text.slice(line.from, node.from)) ? line.from : node.from;
    if (overlapsHidden(from, node.to)) return;
    const margin = layout.get(line.from)?.margin ?? '';
    const separator = includeLineBreak ? paragraphs.separators.find(separator => separator.from === node.to) : undefined;
    const to = includeLineBreak && state.doc.lineAt(node.to).to === node.to ? Math.min((separator?.blankTo ?? node.to) + 1, state.doc.length) : node.to;
    ranges.push(Decoration.replace({ widget: new IndentedWidget(widget, margin), block: true, inclusiveEnd: false, canvas: widget instanceof CanvasWidget }).range(from, to));
    replacedBlocks.push({ from, to });
  };
  const spacedLines = new Set<number>();
  const separateBlock = (node: SyntaxNode): void => {
    if (!/^(FencedCode|CodeBlock|Blockquote|MathBlock|Table|Paragraph|Task)$/.test(node.name)) return;
    const line = state.doc.lineAt(node.from);
    if (line.number === 1 || spacedLines.has(line.from)) return;
    const previous = state.doc.line(line.number - 1);
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (/^(ListItem|Blockquote)$/.test(parent.name) && state.doc.lineAt(parent.from).from === line.from) return;
      if (parent.name === 'Blockquote' && parent.from <= previous.to && /^[ \t]*(?:>[ \t]*)+$/.test(previous.text)) return;
    }
    if (!previous.text.trim() || overlapsHidden(previous.from, line.from) || overlapsHidden(line.from, line.from + 1)) return;
    spacedLines.add(line.from);
    ranges.push(Decoration.widget({ widget: new BlockGapWidget(), block: true, side: -1 }).range(line.from));
  };
  const addHeadingWidget = (node: SyntaxNode, contained: boolean): void => {
    if (mode !== 'todo' || contained || !state.facet(headingAddFacet)) return;
    const headingLine = state.doc.lineAt(node.from);
    const anchor = Math.min(state.doc.length, state.doc.lineAt(node.to).to + 1);
    if (overlapsHidden(anchor, anchor + 1)) return;
    ranges.push(Decoration.line({ attributes: { 'data-heading-line': String(headingLine.from) } }).range(headingLine.from));
    ranges.push(Decoration.widget({ widget: new HeadingAddWidget(headingLine.from, anchor), side: 1 }).range(Math.min(headingLine.to, node.to)));
  };
  const visit = (node: SyntaxNode, contained: boolean): void => {
    if (node.to < window.from || node.from > window.to) return;
    const hiddenRange = overlappingRange(node.from, node.to);
    if (hiddenRange && node.from >= hiddenRange.from && node.to <= hiddenRange.to) return;
    const pending = editableBlocks.get(node.from);
    if ((node.name === 'FencedCode' || node.name === 'MathBlock') && pending && pendingFencedBlock(state, pending)) return;
    separateBlock(node);
    const name = node.name;
    const source = model.text.slice(node.from, node.to);
    const editing = active(node.from, node.to);
    if (name === 'HorizontalRule') {
      if (!editing && !overlapsHidden(node.from, node.to)) {
        lineStyle(node.from, 'fm-horizontal-rule');
        ranges.push(Decoration.line({ attributes: { role: 'separator' } }).range(state.doc.lineAt(node.from).from));
        hide(node.from, node.to);
      }
      return;
    }
    if (/^ATXHeading[1-6]$/.test(name)) {
      lineStyle(node.from, `fm-heading fm-h${name.at(-1)}`);
      if (!editing && node.firstChild?.name === 'HeaderMark') hide(node.firstChild.from, Math.min(node.firstChild.to + 1, node.to));
    }
    if (/^SetextHeading[12]$/.test(name)) {
      lineStyle(node.from, `fm-heading fm-h${name.at(-1)}`);
      const mark = node.getChild('HeaderMark');
      if (mark && !editing) {
        const line = state.doc.lineAt(mark.from);
        const to = Math.min(state.doc.length, line.to + 1);
        if (!overlapsHidden(line.from, to)) ranges.push(Decoration.replace({ block: true }).range(line.from, to));
      }
    }
    if (/^(?:ATXHeading|SetextHeading)[1-6]$/.test(name)) addHeadingWidget(node, contained);
    if (name === 'Emphasis' || name === 'StrongEmphasis' || name === 'Strikethrough' || name === 'InlineCode') {
      addMark(node.from, node.to, ({ Emphasis: 'fm-em', StrongEmphasis: 'fm-strong', Strikethrough: 'fm-strike', InlineCode: 'fm-code' } as Record<string, string>)[name]);
      // 只展开光标命中的那一组行内标记，同一行其余标记继续隐藏。
      // 组合输入期间仍按整行保留：输入法可能把闭标记和未提交文本并入同一个文本节点，
      // 此时隐藏标记会拆坏输入节点，导致组合提交误删正文并滞留组合输入状态。
      if (!(composing ? active(state.doc.lineAt(node.from).from, state.doc.lineAt(node.to).to) : editing)) for (let child = node.firstChild; child; child = child.nextSibling) if (/Mark$/.test(child.name)) hide(child.from, child.to);
    }
    if (name === 'LinkReference') {
      if (!editing && !overlapsHidden(node.from, node.to)) {
        const from = state.doc.lineAt(node.from).from;
        const to = Math.min(state.doc.length, state.doc.lineAt(node.to).to + 1);
        if (!overlapsHidden(from, to)) ranges.push(Decoration.replace({ block: true }).range(from, to));
      }
      return;
    }
    if (name === 'Link' || name === 'Image' || name === 'Autolink' || name === 'URL') {
      if (!editing && !overlapsHidden(node.from, node.to)) {
        const widget = linkWidget(node, model, lockedAt(node.from));
        if (widget) { ranges.push(Decoration.replace({ widget }).range(node.from, node.to)); return; }
      }
      if (name !== 'URL') return;
    }
    if (name === 'MathBlock') {
      const block = editableBlocks.get(node.from);
      if (!block || overlapsHidden(node.from, node.to)) return;
      if (pendingFencedBlock(state, block)) return;
      if (!editing && block.hasBody) {
        const expression = model.text.slice(block.bodyFrom, block.bodyTo).trim();
        blockReplacement(node, expression ? new MathWidget(expression, true, node.from, block.closed, source) : new EmptyCodeWidget(node.from, 'math'), true);
        return;
      }
      if (!block.hasBody) {
        if (block.closed) blockReplacement(node, new EmptyCodeWidget(node.from, 'math'));
        return;
      }
      for (const mark of block.marks) {
        if (mark.wholeLine) lineStyle(mark.from, 'fm-code-fence');
        hide(mark.from, mark.to);
      }
      const first = state.doc.lineAt(block.bodyFrom).number, last = state.doc.lineAt(block.bodyTo).number;
      for (let number = first; number <= last; number++) {
        lineStyle(state.doc.line(number).from, `fm-code-line fm-math-edit-line${number === first ? ' fm-code-start' : ''}${number === last ? ' fm-code-end' : ''}`);
      }
      return;
    }
    if (name === 'InlineMath' || name === 'InlineMathUnclosed') {
      if (name === 'InlineMathUnclosed' && editing && !overlapsHidden(node.from, node.to)) ranges.push(Decoration.mark({ class: 'fm-math-error', attributes: { title: translate('公式尚未闭合，请补充 $') } }).range(node.from, node.to));
      if (!editing && !overlapsHidden(node.from, node.to)) {
        const delimiter = '$';
        const trimmed = source.trim(); const valid = name !== 'InlineMathUnclosed' && trimmed.length > delimiter.length && trimmed.endsWith(delimiter);
        const expression = trimmed.slice(delimiter.length, valid ? -delimiter.length : undefined).trim();
        ranges.push(Decoration.replace({ widget: new MathWidget(expression, false, node.from, valid) }).range(node.from, node.to));
      }
      return;
    }
    if (name === 'Table' && !editing && !overlapsHidden(node.from, node.to)) { blockReplacement(node, new TableWidget(source, node.from, node)); return; }
    if (name === 'Blockquote') for (let line = state.doc.lineAt(node.from); line.from <= node.to; ) { lineStyle(line.from, 'fm-quote'); if (line.number >= state.doc.lines) break; line = state.doc.line(line.number + 1); }
    if (name === 'QuoteMark' && !active(state.doc.lineAt(node.from).from, state.doc.lineAt(node.from).to)) hide(node.from, Math.min(node.to + 1, state.doc.length));
    if (name === 'FencedCode' || name === 'CodeBlock') {
      const canvas = name === 'FencedCode' ? canvases.get(state.doc.lineAt(node.from).from) : undefined;
      if (canvas?.document) { blockReplacement(node, new CanvasWidget(canvas.document, canvas.from), true); return; }
      let firstLine = state.doc.lineAt(node.from).number;
      let lastLine = state.doc.lineAt(node.to).number;
      const sharedBlock = editableBlocks.get(node.from);
      if (name === 'FencedCode' && sharedBlock && pendingFencedBlock(state, sharedBlock)) return;
      const emptyClosed = !!sharedBlock?.closed && !sharedBlock.hasBody;
      if (sharedBlock?.hasBody) {
        // 围栏单独作为零高行隐藏，不能替换到下一行起点；否则 CodeMirror 会吞掉代码首行的行装饰。
        for (const mark of sharedBlock.marks) {
          if (mark.wholeLine) lineStyle(mark.from, 'fm-code-fence');
          hide(mark.from, mark.to);
        }
        firstLine = state.doc.lineAt(sharedBlock.bodyFrom).number;
        lastLine = state.doc.lineAt(sharedBlock.bodyTo).number;
      }
      if (emptyClosed) {
        blockReplacement(node, new EmptyCodeWidget(node.from));
      } else {
        for (let number = firstLine; number <= lastLine; number++) {
          lineStyle(state.doc.line(number).from, `fm-code-line${number === firstLine ? ' fm-code-start' : ''}${number === lastLine ? ' fm-code-end' : ''}`);
        }
      }
      if (name === 'FencedCode' && editing && (sharedBlock?.hasBody || emptyClosed)) {
        const info = node.getChild('CodeInfo');
        const language = info ? model.text.slice(info.from, info.to).match(/^\S*/)?.[0] ?? '' : '';
        if (!overlapsHidden(node.from, node.to)) {
          // 零高控件锚定闭围栏行前，浮在后续文字上方；不能放在行末分隔替换之后，
          // 否则 CodeMirror 会为两种块边界之间的空片段生成一条额外文本行。
          const anchor = sharedBlock?.closed ? state.doc.lineAt(node.to).from : Math.min(node.to + 1, state.doc.length);
          ranges.push(Decoration.widget({ widget: new CodeLanguageWidget(node.from, language), block: true, side: -1 }).range(anchor));
        }
      }
      return;
    }
    const first = node.from < window.from ? node.childAfter(window.from - 1) : node.firstChild;
    for (let child = first; child && child.from <= window.to; child = child.nextSibling) {
      visit(child, contained || node.name === 'ListItem' || node.name === 'Blockquote');
    }
  };
  visit(model.tree.topNode, false);
  for (const separator of paragraphs.separators) {
    if (separator.from > window.to) break;
    if (separator.to < window.from || overlapsHidden(separator.from, separator.to)
      || replacedBlocks.some(block => separator.from >= block.from && separator.from < block.to)) continue;
    ranges.push(Decoration.replace({ paragraphSeparator: true }).range(separator.from, separator.blankTo));
  }
  for (const [from, entry] of layout) {
    if (overlapsHidden(from, from + 1) || replacedBlocks.some(block => from >= block.from && from < block.to)) continue;
    ranges.push(Decoration.line({ attributes: { style: `margin-left: ${entry.margin}` } }).range(from));
    if (!lines.has(`${from}:fm-code-fence`)) hide(from, entry.prefixTo);
  }
  return cached.decorations.update({ add: ranges, sort: true });
}

const refreshPreview = StateEffect.define<null>();

/**
 * 组合输入结束不会必然产生状态事务，预览会停留在“整行展开”的组合期结果。
 * 在输入法最后一次变更落定后补一次空事务，让不再命中的行内标记立即收起。
 */
export const previewComposition = EditorView.domEventHandlers({
  compositionend: (_event, view) => {
    setTimeout(() => {
      if (view.dom.isConnected) view.dispatch({ effects: refreshPreview.of(null), annotations: Transaction.addToHistory.of(false) });
    }, 0);
  },
});

const previewAtoms = new WeakMap<EditorState, DecorationSet>();

export const previewField = StateField.define<DecorationSet>({
  create: buildPreview,
  update: (value, transaction) => transaction.docChanged || transaction.selection || transaction.effects.length || transaction.reconfigured
    ? buildPreview(transaction.state, transaction.isUserEvent('input.type.compose')) : value,
  provide: field => [EditorView.decorations.from(field), EditorView.atomicRanges.of(view => {
    const cached = previewAtoms.get(view.state);
    if (cached) return cached;
    const atoms: Range<Decoration>[] = [];
    const cursor = view.state.field(field).iter();
    while (cursor.value) {
      if (cursor.value.spec.paragraphSeparator) atoms.push(Decoration.replace({}).range(cursor.from, cursor.to + 1));
      if (cursor.value.spec.canvas) atoms.push(Decoration.replace({}).range(cursor.from, cursor.to));
      cursor.next();
    }
    if (view.state.facet(modeFacet) !== 'source') {
      for (const lineBreak of paragraphLayout(view.state).lineBreaks) atoms.push(Decoration.replace({}).range(lineBreak.from, lineBreak.to));
    }
    const result = Decoration.set(atoms, true);
    previewAtoms.set(view.state, result);
    return result;
  })],
});
