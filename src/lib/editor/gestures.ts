import { locale, translate } from '../i18n';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { EditorSelection, Transaction, type TransactionSpec } from '@codemirror/state';
import { getHiddenRanges } from '../markdown';
import { actionsFacet, documentField, modeFacet, resourcesFacet } from './state';
import type { DragKind } from './types';
import { paragraphAt, paragraphLayout, replaceParagraphs } from './paragraphs';
import { hiddenContentRanges } from './visibility';
import { fencedBlocks } from './fenced-blocks';
import { allowsTaskMove, setTaskComments } from './task-rows';
import { itemMenuEntries } from './task-menu';

interface DropBoundary { before: number | null; y: number }

const DROP_RADIUS = 30;
const PARAGRAPH_DRAG_DISTANCE = 4;

const TOUCH_SLIDE_DISTANCE = 10;
const TOUCH_SLIDE_WINDOW = 250;

function onEmptyParagraph(view: EditorView, target: EventTarget | null, anchor: number): boolean {
  const line = target instanceof Element ? target.closest<HTMLElement>('[data-empty-paragraph-from]') : null;
  return !!line && view.contentDOM.contains(line) && Number(line.dataset.emptyParagraphFrom) === view.state.doc.lineAt(anchor).from;
}

function dropBoundary(boundaries: readonly DropBoundary[], y: number, tail?: DropBoundary): DropBoundary | undefined {
  if (tail && y > tail.y) return tail;
  let nearest: DropBoundary | undefined;
  for (const boundary of boundaries) {
    if (!nearest || Math.abs(boundary.y - y) < Math.abs(nearest.y - y)) nearest = boundary;
  }
  return nearest && Math.abs(nearest.y - y) <= DROP_RADIUS ? nearest : undefined;
}

interface DragSession {
  kind: DragKind;
  from: number; pointerId: number; startX: number; startY: number; x: number; y: number;
  handle: HTMLElement; started: boolean; boundary: number | null | undefined;
  preview: HTMLElement | null; line: HTMLElement | null;
}

class MarkerGestures {
  private session: DragSession | null = null;
  private paragraphAnchor: { position: number; x: number; y: number; pressed: boolean } | null = null;
  private frame = 0;
  private lastClick: { time: number; x: number; y: number; marker: HTMLElement } | null = null;
  private closeMenu: (() => void) | null = null;
  private touchStart: { x: number; y: number; time: number } | null = null;
  private lockedSelection: EditorSelection | null = null;
  private touchPan: { x: number; y: number; time: number; focused: boolean; sliding: boolean; selection: EditorSelection } | null = null;
  private touchFocusFrame = 0;
  constructor(private readonly view: EditorView) {
    view.dom.addEventListener('pointerdown', this.down, true);
    view.dom.addEventListener('mousemove', this.guardParagraphDrag);
    view.dom.addEventListener('click', this.rowClick, true);
    view.scrollDOM.addEventListener('mousedown', this.forwardBottomMouseDown);
    view.dom.addEventListener('contextmenu', this.context, true);
    if (view.state.facet(resourcesFacet).nativeSelection) {
      view.dom.addEventListener('touchstart', this.panStart, { passive: true, capture: true });
      view.dom.addEventListener('touchmove', this.panMove, { passive: true, capture: true });
      view.dom.addEventListener('touchend', this.panEnd, { passive: true, capture: true });
      view.dom.addEventListener('touchcancel', this.panEnd, { passive: true, capture: true });
    }
    window.addEventListener('pointermove', this.move);
    window.addEventListener('pointerup', this.up);
    window.addEventListener('pointercancel', this.cancel);
    window.addEventListener('keydown', this.key);
    window.addEventListener('blur', this.cancel);
  }
  update(update: ViewUpdate): void {
    if (update.docChanged) {
      const pending = this.paragraphAnchor;
      this.cancel(); this.closeMenu?.();
      if (pending) this.paragraphAnchor = { ...pending, position: update.changes.mapPos(pending.position) };
    }
    if (update.transactions.some(transaction => transaction.reconfigured)) this.paragraphAnchor = null;
  }
  private paragraphAnchorAt(event: MouseEvent): number | null {
    const pending = this.paragraphAnchor;
    // 缩放时 pointerdown 可带小数，紧随的 mousedown 可能只保留整数坐标。
    if (!pending || pending.pressed || Math.abs(pending.x - event.clientX) >= 1 || Math.abs(pending.y - event.clientY) >= 1) return null;
    return pending.position;
  }
  takeParagraphAnchor(event: MouseEvent): number | null {
    const position = this.paragraphAnchorAt(event);
    this.paragraphAnchor = position !== null && event.detail === 1
      ? { position, x: event.clientX, y: event.clientY, pressed: true } : null;
    return position;
  }
  // CodeMirror 在 document 收到 mousemove 后即使选区未变也会启动边缘滚动。
  private guardParagraphDrag = (event: MouseEvent): void => {
    if (this.waitForParagraphDrag(event)) event.stopPropagation();
  };
  waitForParagraphDrag(event: MouseEvent): boolean {
    const start = this.paragraphAnchor;
    if (!start?.pressed) return false;
    const distance = Math.hypot(event.clientX - start.x, event.clientY - start.y);
    if (event.buttons === 1 && (distance < PARAGRAPH_DRAG_DISTANCE || onEmptyParagraph(this.view, event.target, start.position))) return true;
    this.paragraphAnchor = null;
    return false;
  }
  contextPosition(event: MouseEvent, geometricPosition: number | null): number | null {
    const { state } = this.view;
    if (state.readOnly || this.view.composing || state.facet(modeFacet) !== 'todo' || !(event.target instanceof Element)) return geometricPosition;
    const line = event.target.closest('.cm-line');
    const from = line?.getAttribute('data-empty-paragraph-from');
    let position = geometricPosition;
    if (from !== null && from !== undefined && line && this.view.contentDOM.contains(line)) {
      const layout = paragraphLayout(state), paragraph = layout.paragraphs[paragraphAt(layout, Number(from))];
      if (paragraph?.kind === 'empty') position = paragraph.contentFrom;
    }
    const selectionPosition = position;
    if (selectionPosition !== null && state.selection.ranges.some(range => !range.empty && selectionPosition >= range.from && selectionPosition <= range.to)) return selectionPosition;
    if (from !== null && from !== undefined && position !== geometricPosition) return position;
    if (this.focusBelowContent(event, line, false)) return this.view.state.selection.main.head;
    return position;
  }
  private rememberParagraphAnchor(event: MouseEvent): void {
    this.paragraphAnchor = { position: this.view.state.selection.main.head, x: event.clientX, y: event.clientY, pressed: false };
  }
  /** CodeMirror 只监听 contentDOM；滚动容器留白必须转交同一鼠标起点，才能接续原生拖选。 */
  private forwardBottomMouseDown = (event: MouseEvent): void => {
    if (event.target !== this.view.scrollDOM || this.paragraphAnchorAt(event) === null) return;
    // 阻止原容器的默认选区覆盖转交结果；此时已进入 mousedown，不会截断后续鼠标移动。
    event.preventDefault();
    this.view.contentDOM.dispatchEvent(new MouseEvent('mousedown', event));
  };
  destroy(): void {
    this.cancel();
    this.closeMenu?.();
    cancelAnimationFrame(this.touchFocusFrame);
    this.view.dom.removeEventListener('pointerdown', this.down, true);
    this.view.dom.removeEventListener('mousemove', this.guardParagraphDrag);
    this.view.dom.removeEventListener('click', this.rowClick, true);
    this.view.scrollDOM.removeEventListener('mousedown', this.forwardBottomMouseDown);
    this.view.dom.removeEventListener('contextmenu', this.context, true);
    this.view.dom.removeEventListener('touchstart', this.panStart, true);
    this.view.dom.removeEventListener('touchmove', this.panMove, true);
    this.view.dom.removeEventListener('touchend', this.panEnd, true);
    this.view.dom.removeEventListener('touchcancel', this.panEnd, true);
    window.removeEventListener('pointermove', this.move);
    window.removeEventListener('pointerup', this.up);
    window.removeEventListener('pointercancel', this.cancel);
    window.removeEventListener('keydown', this.key);
    window.removeEventListener('blur', this.cancel);
  }
  /**
   * 记录触摸起点和触摸前的编辑状态。手机 WebView 会在手指按住正文时立即聚焦并显示光标，
   * 这里只记录，等移动超过阈值后再撤销那次聚焦。
   */
  private panStart = (event: TouchEvent): void => {
    if (event.target instanceof Element && event.target.closest('.fm-task-comments')) return;
    cancelAnimationFrame(this.touchFocusFrame);
    const touch = event.touches[0];
    this.touchPan = event.touches.length === 1 && touch
      ? { x: touch.clientX, y: touch.clientY, time: performance.now(), focused: this.view.hasFocus, sliding: false, selection: this.view.state.selection }
      : null;
  };
  private panMove = (event: TouchEvent): void => {
    const pan = this.touchPan, touch = event.touches[0];
    if (event.touches.length !== 1) { this.touchPan = null; return; }
    if (!pan || !touch || pan.sliding || pan.focused || performance.now() - pan.time > TOUCH_SLIDE_WINDOW) return;
    if (Math.hypot(touch.clientX - pan.x, touch.clientY - pan.y) <= TOUCH_SLIDE_DISTANCE) return;
    pan.sliding = true;
    this.dropTouchFocus(pan.selection);
  };
  private panEnd = (): void => {
    const pan = this.touchPan;
    this.touchPan = null;
    if (!pan?.sliding || pan.focused) return;
    // WebView 也可能在抬手后才补上聚焦；下一帧再撤销一次，轻点不经过这里。
    this.touchFocusFrame = requestAnimationFrame(() => {
      this.touchFocusFrame = 0;
      if (this.view.hasFocus) this.dropTouchFocus(pan.selection);
    });
  };
  private dropTouchFocus(selection: EditorSelection): void {
    const focused = this.view.hasFocus;
    this.view.contentDOM.blur();
    if (focused) window.getSelection()?.removeAllRanges();
    if (!this.view.state.selection.eq(selection)) this.view.dispatch({ selection, scrollIntoView: false, annotations: Transaction.addToHistory.of(false) });
  }
  private down = (event: PointerEvent): void => {
    this.paragraphAnchor = null;
    this.lockedSelection = null;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('.fm-task-comments')) return;
    if (target?.closest('.fm-task-checkbox:disabled')) {
      event.preventDefault();
      return;
    }
    if (target?.closest('[data-task-locked]') && !target.closest('button, a, input')) {
      this.lockedSelection = this.view.state.selection;
      if (event.pointerType === 'touch' && event.button === 0) event.preventDefault();
      return;
    }
    if (target?.closest('.fm-task-activity')) return;
    if (this.view.state.facet(resourcesFacet).nativeSelection) {
      this.touchStart = event.button === 0 ? { x: event.clientX, y: event.clientY, time: performance.now() } : null;
      return;
    }
    if (event.button !== 0) return;
    const card = target?.closest<HTMLElement>('.fm-canvas-card');
    if (card) {
      if (target?.closest('button') || !this.view.dom.contains(card) || this.view.state.readOnly
        || this.view.state.facet(modeFacet) !== 'todo') return;
      event.preventDefault();
      this.cancel();
      this.begin('canvas', Number(card.dataset.canvasFrom), card, event);
      return;
    }
    const marker = target?.closest<HTMLElement>('[data-list-marker]');
    if (!marker) { this.focusEmptyContent(event); return; }
    if (!this.view.dom.contains(marker)) return;
    event.preventDefault();
    const from = Number(marker.dataset.listMarker);
    const recent = this.lastClick;
    if (recent && recent.marker !== marker && performance.now() - recent.time < 360 && Math.hypot(event.clientX - recent.x, event.clientY - recent.y) < 5) return;
    this.cancel();
    this.begin('item', from, marker, event);
  };
  private begin(kind: DragSession['kind'], from: number, handle: HTMLElement, event: PointerEvent): void {
    this.session = { kind, from, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, handle, started: false, boundary: undefined, preview: null, line: null };
    handle.addEventListener('lostpointercapture', this.cancel);
    try { handle.setPointerCapture?.(event.pointerId); } catch { /* 浏览器拒绝非活动指针时，现有全局取消路径仍有效。 */ }
  }
  /**
   * 空任务和空段落没有可命中的正文字符，浏览器可能把右侧空白命中到后面的隐藏分隔。
   * 空段落在指针阶段准备编辑位置，再由 mousedown 接续拖选；任务控件列保留原有手势。
   * 每次从当前模型读取坐标，避免控件复用或任务移动后使用旧位置。
   */
  private focusEmptyContent(event: PointerEvent): void {
    if (this.view.state.readOnly || this.view.composing || this.view.state.facet(modeFacet) !== 'todo'
      || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as Element;
    if (target.closest('button, a')) return;
    const line = target.closest('.cm-line');
    if (this.focusBelowContent(event, line)) return;
    if (!line || !this.view.contentDOM.contains(line)) return;
    const emptyFrom = line.getAttribute('data-empty-paragraph-from');
    if (emptyFrom !== null) {
      const layout = paragraphLayout(this.view.state);
      const index = paragraphAt(layout, Number(emptyFrom));
      const paragraph = layout.paragraphs[index];
      if (paragraph?.kind === 'empty') {
        this.cancel();
        const previous = layout.paragraphs[index - 1];
        if (previous && paragraph.from === previous.to + 1) {
          const raw = this.view.state.doc.sliceString(paragraph.from, paragraph.to);
          this.view.dispatch({ ...replaceParagraphs(this.view.state, index, index, [raw], paragraph.contentFrom - paragraph.from, 'input'), scrollIntoView: false });
          this.view.focus();
        } else {
          this.view.state.facet(actionsFacet).placeCaret(paragraph.contentFrom);
        }
        this.rememberParagraphAnchor(event);
        return;
      }
    }
    const checkbox = line.querySelector<HTMLElement>('[role=checkbox][data-list-marker]');
    if (!checkbox || event.clientX < checkbox.getBoundingClientRect().right) return;
    const from = Number(checkbox.dataset.listMarker);
    const item = this.view.state.field(documentField).tasks.find(item => item.from === from);
    if (!item || item.contentFrom !== item.firstLineTo) return;
    event.preventDefault();
    this.cancel();
    this.view.state.facet(actionsFacet).placeCaret(item.contentFrom);
  }

  private focusBelowContent(event: MouseEvent, line: Element | null, prepareDrag = true): boolean {
    const { state } = this.view, target = event.target as Element;
    if (line) {
      if (line.textContent?.trim() || line.querySelector('[data-list-marker]')) return false;
      if (line.getAttribute('data-empty-paragraph-from') !== null) return false;
    } else if (target !== this.view.contentDOM && target !== this.view.scrollDOM) return false;
    const layout = paragraphLayout(state), hidden = hiddenContentRanges(state);
    let index = layout.paragraphs.length - 1;
    while (index >= 0 && hidden.some(range => layout.paragraphs[index].from >= range.from
      && (layout.paragraphs[index].from < range.to || range.to === state.doc.length && layout.paragraphs[index].from === range.to))) index--;
    const paragraph = layout.paragraphs[index];
    const closedBlock = paragraph?.kind === 'literal' ? fencedBlocks(state).find(block => block.from === paragraph.from && block.to === paragraph.to && block.closed) : undefined;
    if (!paragraph || paragraph.kind === 'literal' && !closedBlock || paragraph.item && paragraph.item.to > paragraph.to
      || layout.lineBreaks.some(br => br.to === paragraph.to)) return false;
    if (line) {
      if (this.view.posAtDOM(line, 0) < paragraph.to) return false;
    } else {
      const bounds = this.view.coordsAtPos(paragraph.to) ?? (closedBlock ? this.view.coordsAtPos(closedBlock.bodyTo) : null);
      const content = this.view.contentDOM.getBoundingClientRect();
      if (!bounds || event.clientY < bounds.bottom || event.clientX < content.left || event.clientX > content.right) return false;
    }
    const reuse = paragraph.kind === 'empty';
    const raw = state.doc.sliceString(paragraph.from, paragraph.to);
    const previous = layout.paragraphs[index - 1];
    const separatorFix = reuse && previous && paragraph.from === previous.to + 1;
    let spec: TransactionSpec;
    if (reuse) {
      spec = separatorFix ? replaceParagraphs(state, index, index, [raw], paragraph.contentFrom - paragraph.from, 'input')
        : { selection: { anchor: paragraph.contentFrom } };
    } else {
      const boundary = hidden.find(range => range.from >= paragraph.to && range.to === state.doc.length);
      if (boundary) {
        const blank = state.doc.sliceString(paragraph.to, boundary.from).replace(/[^\n]/g, '').length;
        const insert = Math.max(1, 3 - blank);
        spec = { changes: { from: boundary.from, insert: '\n'.repeat(insert) }, selection: { anchor: boundary.from + insert - 1 }, userEvent: 'input' };
      } else {
        spec = replaceParagraphs(state, index + 1, index, [''], 0, 'input');
      }
    }
    spec = { ...spec, scrollIntoView: false };
    const planned = state.update({ ...spec, filter: false });
    let touchesHidden = false;
    planned.changes.iterChangedRanges((from, to) => {
      if (hidden.some(range => from < range.to && to > range.from)) touchesHidden = true;
    });
    if (touchesHidden || hiddenContentRanges(planned.state).some(range => planned.newSelection.main.head >= range.from && planned.newSelection.main.head < range.to)) return false;
    this.cancel();
    // 同一事务中的滚动目标会被 CodeMirror 裁到旧文档末尾，先补段落再定位。
    if (planned.docChanged) this.view.dispatch(spec);
    const position = planned.docChanged ? this.view.state.selection.main.head : planned.newSelection.main.head;
    this.view.state.facet(actionsFacet).placeCaret(position, 'nearest');
    if (line) {
      // 原生 mousedown 会用鼠标坐标重算光标并覆盖上面的落点，只拦截紧随本次按下的一次。
      this.view.contentDOM.addEventListener('mousedown', this.suppressNextMouseDown, { capture: true, once: true });
    } else if (prepareDrag) this.rememberParagraphAnchor(event);
    return true;
  }
  private suppressNextMouseDown = (event: MouseEvent): void => { event.preventDefault(); };
  private move = (event: PointerEvent): void => {
    if (this.touchStart && Math.hypot(event.clientX - this.touchStart.x, event.clientY - this.touchStart.y) > 8) this.touchStart = null;
    const session = this.session;
    if (!session || event.pointerId !== session.pointerId) return;
    if (event.isTrusted && event.buttons === 0) { this.cancel(); return; }
    session.x = event.clientX; session.y = event.clientY;
    if (!session.started && Math.hypot(session.x - session.startX, session.y - session.startY) > 6) {
      session.started = true;
      if (this.view.state.facet(modeFacet) !== 'todo') return;
      session.preview = document.createElement('div'); session.preview.className = 'fm-drag-preview';
      if (session.kind === 'canvas') session.preview.textContent = session.handle.querySelector('.fm-canvas-title')?.textContent || translate('画布');
      else {
        const item = this.view.state.field(documentField).items.find(item => item.from === session.from);
        session.preview.textContent = item ? this.view.state.doc.sliceString(item.contentFrom, item.firstLineTo) || translate('空列表项') : '';
      }
      session.line = document.createElement('div'); session.line.className = 'fm-drop-line';
      document.body.append(session.preview, session.line);
      document.body.classList.add('fm-dragging');
      this.frame = requestAnimationFrame(this.scroll);
    }
    if (session.started) { event.preventDefault(); this.locate(); }
  };
  private locate(): void {
    const session = this.session;
    if (!session?.preview || !session.line) return;
    session.preview.style.left = `${session.x + 14}px`; session.preview.style.top = `${session.y + 10}px`;
    session.boundary = undefined; session.line.hidden = true;
    const rect = this.view.scrollDOM.getBoundingClientRect();
    if (session.x < rect.left || session.x > rect.right || session.y < rect.top || session.y > rect.bottom) return;
    const nearest = session.kind === 'canvas' ? this.canvasBoundary(session) : this.itemBoundary(session);
    if (!nearest) return;
    session.boundary = nearest.before;
    session.line.hidden = false; session.line.style.top = `${nearest.y}px`;
    session.line.style.left = `${Math.max(rect.left + 24, this.view.contentDOM.getBoundingClientRect().left)}px`;
    session.line.style.width = `${Math.min(rect.width - 48, this.view.contentDOM.getBoundingClientRect().width)}px`;
  }
  private itemBoundary(session: DragSession): DropBoundary | undefined {
    const model = this.view.state.field(documentField);
    const source = model.items.find(item => item.from === session.from);
    if (!source) return undefined;
    const hidden = getHiddenRanges(model, 'todo');
    const visible = (item: (typeof model.items)[number]): boolean =>
      !hidden.some(range => item.from >= range.from && item.from < range.to);
    const candidates = model.items.filter(item => item.parentFrom === source.parentFrom);
    const boundaries: DropBoundary[] = [];
    for (const item of candidates) {
      if (!visible(item)) continue;
      const coords = this.view.coordsAtPos(item.from);
      if (coords) boundaries.push({ before: item.from, y: coords.top - 2 });
    }
    // 每个同父级列表的可见末项下方提供追加落点：源列表传 null，其他列表传末项 moveTo 供内核跨列表追加。
    const lists = new Map<number, (typeof candidates)[number][]>();
    for (const item of candidates) {
      const group = lists.get(item.listFrom);
      if (group) group.push(item); else lists.set(item.listFrom, [item]);
    }
    for (const [listFrom, group] of lists) {
      const lastVisible = group.filter(visible).at(-1);
      const coords = lastVisible && this.view.coordsAtPos(lastVisible.to);
      if (!lastVisible || !coords) continue;
      const next = group[group.indexOf(lastVisible) + 1];
      boundaries.push({ before: next ? next.from : listFrom === source.listFrom ? null : lastVisible.moveTo, y: coords.bottom + 2 });
    }
    const tail = boundaries.reduce<DropBoundary | undefined>((lowest, boundary) => !lowest || boundary.y > lowest.y ? boundary : lowest, undefined);
    const nearest = dropBoundary(boundaries, session.y, tail);
    if (!nearest || nearest.before === source.from) return undefined;
    const target = nearest.before === null ? lists.get(source.listFrom)!.at(-1)!.moveTo
      : candidates.find(item => item.from === nearest.before)?.moveFrom ?? nearest.before;
    if (!allowsTaskMove(this.view.state, Math.min(source.moveFrom, target), Math.max(source.to, target))) return undefined;
    return nearest;
  }
  private canvasBoundary(session: DragSession): DropBoundary | undefined {
    const { state } = this.view;
    const hidden = hiddenContentRanges(state);
    const visible = (position: number): boolean => !hidden.some(range => position >= range.from && position < range.to);
    const boundaries: DropBoundary[] = [];
    let last: { from: number; to: number } | undefined;
    for (const paragraph of paragraphLayout(state).paragraphs) {
      if (paragraph.kind === 'empty' || !visible(paragraph.from)) continue;
      if (paragraph.from !== session.from) {
        const coords = this.view.coordsAtPos(paragraph.from);
        if (coords) boundaries.push({ before: paragraph.from, y: coords.top - 2 });
      }
      last = paragraph;
    }
    const end = last && last.from !== session.from ? this.view.coordsAtPos(last.to) : null;
    const tail = end ? { before: null, y: end.bottom + 2 } : undefined;
    if (tail) boundaries.push(tail);
    return dropBoundary(boundaries, session.y, tail);
  }
  private scroll = (): void => {
    const session = this.session;
    if (!session?.preview) return;
    const rect = this.view.scrollDOM.getBoundingClientRect();
    const delta = session.y < rect.top + 48 ? -Math.min(18, (rect.top + 48 - session.y) / 3) : session.y > rect.bottom - 48 ? Math.min(18, (session.y - rect.bottom + 48) / 3) : 0;
    if (delta) { this.view.scrollDOM.scrollTop += delta; this.locate(); }
    this.frame = requestAnimationFrame(this.scroll);
  };
  private up = (event: PointerEvent): void => {
    this.paragraphAnchor = null;
    const session = this.session;
    if (!session || event.pointerId !== session.pointerId) return;
    const actions = this.view.state.facet(actionsFacet);
    const handleRect = session.handle.getBoundingClientRect();
    const click = session.kind === 'item' && !session.started && event.clientX >= handleRect.left && event.clientX <= handleRect.right && event.clientY >= handleRect.top && event.clientY <= handleRect.bottom;
    const boundary = session.boundary;
    this.cancel();
    if (session.started && boundary !== undefined) actions.moveDrag(session.kind, session.from, boundary);
    if (click && session.handle.getAttribute('role') === 'checkbox' && !session.handle.hasAttribute('aria-readonly')) {
      this.lastClick = { time: performance.now(), x: event.clientX, y: event.clientY, marker: session.handle };
      actions.toggleTask(session.from);
    }
  };
  private key = (event: KeyboardEvent): void => { this.paragraphAnchor = null; if (event.key === 'Escape' && this.session) { event.preventDefault(); this.cancel(); } };
  private cancel = (): void => {
    this.touchStart = null;
    this.lockedSelection = null;
    this.paragraphAnchor = null;
    cancelAnimationFrame(this.frame);
    const session = this.session;
    this.session = null;
    session?.preview?.remove(); session?.line?.remove();
    if (session) {
      session.handle.removeEventListener('lostpointercapture', this.cancel);
      try { if (session.handle.hasPointerCapture?.(session.pointerId)) session.handle.releasePointerCapture(session.pointerId); } catch { /* 控件被事务移除时捕获可能已由浏览器释放。 */ }
    }
    document.body.classList.remove('fm-dragging');
  };
  private rowClick = (event: MouseEvent): void => {
    const start = this.touchStart; this.touchStart = null;
    const previous = this.lockedSelection; this.lockedSelection = null;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('.fm-task-comments, button, a, input, .fm-item-controls')) return;
    const row = target?.closest<HTMLElement>('[data-row-comments]');
    if (!row && target?.closest('.fm-task-activity')) return;
    const { selection } = this.view.state;
    if (row?.dataset.taskId && event.button === 0 && (selection.main.empty || previous?.eq(selection)) &&
        !this.view.composing && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      this.view.contentDOM.blur();
      if (!selection.main.empty) this.view.dispatch({ selection: { anchor: selection.main.head } });
      setTaskComments(this.view, row.dataset.taskId);
      return;
    }
    if (!this.view.state.facet(resourcesFacet).nativeSelection || !start || performance.now() - start.time > 450
      || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) return;
    this.paragraphAnchor = null;
    this.focusEmptyContent(event as PointerEvent);
    if (this.paragraphAnchor) { event.preventDefault(); event.stopPropagation(); this.paragraphAnchor = null; }
  };
  private context = (event: MouseEvent): void => {
    if (this.view.state.facet(resourcesFacet).nativeSelection) return;
    const marker = (event.target as Element).closest<HTMLElement>('[data-list-marker]');
    if (!marker || marker.closest('[data-task-id]')) return;
    event.preventDefault();
    this.closeMenu?.();
    const from = Number(marker.dataset.listMarker);
    const menu = document.createElement('div'); menu.className = 'dropdown fm-item-menu'; menu.setAttribute('role', 'menu');
    menu.style.left = `${event.clientX}px`; menu.style.top = `${event.clientY}px`;
    const entries = itemMenuEntries(this.view.state, from);
    const close = (): void => { unsubscribe(); menu.remove(); window.removeEventListener('pointerdown', outside, true); this.closeMenu = null; };
    const outside = (event: Event): void => { if (!menu.contains(event.target as Node)) close(); };
    this.closeMenu = close;
    for (const [label, action] of entries) { const button = document.createElement('button'); button.textContent = translate(label); button.setAttribute('role', 'menuitem'); button.onclick = () => { close(); action(); }; menu.append(button); }
    const unsubscribe = locale.subscribe(() => entries.forEach(([label], index) => { menu.children[index].textContent = translate(label); }));
    menu.addEventListener('keydown', event => { if (event.key === 'Escape') { close(); marker.focus(); } });
    document.body.append(menu); (menu.firstElementChild as HTMLElement).focus();
    window.addEventListener('pointerdown', outside, true);
  };
}

function textLineEnd(view: EditorView, target: EventTarget | null, event: MouseEvent): number | null {
  if (!(target instanceof Element) || !target.matches('.cm-line') || !view.contentDOM.contains(target)) return null;
  if (!target.textContent?.trim()) return null;
  const sourceLine = view.state.doc.lineAt(view.posAtDOM(target, 0));
  const end = view.coordsAtPos(sourceLine.to, -1);
  return end && event.clientX > end.right && event.clientY >= end.top && event.clientY < end.bottom ? sourceLine.to : null;
}

/**
 * 右侧空白可能命中隐藏分隔；在鼠标选区流程内纠正起点，不能阻止 pointerdown，
 * 否则浏览器不会继续发送建立拖选所需的 mousedown。移动、滚动和释放仍由 CodeMirror 管理。
 */
const paragraphMouseSelection = EditorView.mouseSelectionStyle.of((view, event) => {
  const gestures = view.plugin(markerGestures);
  const prepared = gestures?.takeParagraphAnchor(event) ?? null;
  if (event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return null;
  const locked = event.target instanceof Element && !!event.target.closest('[data-task-locked]');
  if (!locked && (event.detail !== 1 || view.state.readOnly || view.state.facet(modeFacet) !== 'todo')) return null;
  const end = prepared ?? textLineEnd(view, event.target, event) ??
    (locked ? view.posAtCoords({ x: event.clientX, y: event.clientY }, false) : null);
  if (end === null) return null;
  let anchor = end, startSelection = view.state.selection;
  return {
    get(current, extend, multiple) {
      if (locked && current === event) return startSelection;
      // 首次移动可能直接越出编辑器，绕过编辑器上的 mousemove。
      if (prepared !== null && current !== event && gestures?.waitForParagraphDrag(current)) return startSelection;
      const target = current === event ? null : view.root.elementFromPoint?.(current.clientX, current.clientY);
      if (prepared !== null && onEmptyParagraph(view, target ?? null, anchor)) return startSelection;
      const corrected = current === event ? anchor : textLineEnd(view, target ?? null, current);
      const hit = corrected === null ? view.posAndSideAtCoords({ x: current.clientX, y: current.clientY }, false)
        : { pos: corrected, assoc: -1 };
      const range = EditorSelection.range(anchor, hit.pos, hit.assoc);
      if (extend) return startSelection.replaceRange(startSelection.main.extend(hit.pos, hit.pos, hit.assoc));
      return multiple ? startSelection.addRange(range) : EditorSelection.create([range]);
    },
    update(update) {
      if (!update.docChanged) return;
      anchor = update.changes.mapPos(anchor);
      startSelection = startSelection.map(update.changes);
    },
  };
});

export const markerGestures = ViewPlugin.fromClass(MarkerGestures, { provide: () => paragraphMouseSelection });
