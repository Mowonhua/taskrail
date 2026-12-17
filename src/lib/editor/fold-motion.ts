import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view';
import { foldsField, modeFacet } from './state';

type FoldMotionView = Pick<EditorView, 'dom' | 'contentDOM' | 'scrollDOM' | 'state' | 'posAtDOM' | 'requestMeasure'>;

interface VisibleLine { from: number; top: number; line: HTMLElement }

interface CollapsingContent { from: number; to: number }

export class FoldMotion {
  private generation = 0;
  private readonly animations = new Set<Animation>();
  private readonly outgoingLayers = new Set<HTMLElement>();
  private destroyed = false;

  constructor(private readonly view: FoldMotionView) {
    for (const event of ['pointerdown', 'keydown', 'beforeinput']) view.dom.addEventListener(event, this.cancel, true);
    for (const event of ['scroll', 'wheel']) view.scrollDOM.addEventListener(event, this.cancel, { passive: true });
  }

  run(change: () => void, collapsing?: CollapsingContent): void {
    this.cancel();
    const reduced = this.view.dom.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (this.destroyed || reduced || this.view.state.facet(modeFacet) === 'source' || typeof this.view.contentDOM.animate !== 'function') {
      change(); return;
    }
    const visible = this.visibleLines();
    const before = new Map(visible.map(line => [line.from, line.top]));
    const viewport = this.view.scrollDOM.getBoundingClientRect();
    const typography = this.view.dom.ownerDocument.defaultView!.getComputedStyle(this.view.contentDOM);
    const outgoing = collapsing ? visible.filter(line => line.from >= collapsing.from && line.from <= collapsing.to).map(({ from, line }) => ({
      from, element: line.cloneNode(true) as HTMLElement, rect: line.getBoundingClientRect(),
    })) : [];
    change();
    const generation = this.generation;
    this.view.requestMeasure({
      key: this,
      read: () => generation === this.generation && !this.destroyed ? this.visibleLines() : [],
      write: lines => {
        if (generation !== this.generation || this.destroyed) return;
        const remaining = new Set(lines.map(line => line.from));
        const removed = outgoing.filter(line => !remaining.has(line.from));
        if (removed.length) {
          const layer = document.createElement('div');
          layer.className = 'fm-fold-outgoing'; layer.setAttribute('aria-hidden', 'true'); layer.contentEditable = 'false'; layer.inert = true;
          Object.assign(layer.style, { position: 'fixed', left: `${viewport.left}px`, top: `${viewport.top}px`, width: `${viewport.width}px`, height: `${viewport.height}px`, overflow: 'hidden', pointerEvents: 'none', font: typography.font, lineHeight: typography.lineHeight });
          for (const { element, rect } of removed) {
            Object.assign(element.style, { position: 'absolute', left: `${rect.left - viewport.left}px`, top: `${rect.top - viewport.top}px`, width: `${rect.width}px`, margin: '0', boxSizing: 'border-box' });
            layer.append(element);
          }
          this.view.dom.append(layer); this.outgoingLayers.add(layer);
          const animation = layer.animate([{ opacity: 1, transform: 'translateY(0)' }, { opacity: 0, transform: 'translateY(-6px)' }], { duration: 120, easing: 'ease-out' });
          this.animations.add(animation);
          const release = () => { this.animations.delete(animation); this.outgoingLayers.delete(layer); layer.remove(); };
          void animation.finished.then(release, release);
        }
        for (const { from, top, line } of lines) {
          const previous = before.get(from);
          if (previous === undefined || Math.abs(previous - top) < 0.5 || !line.isConnected) continue;
          const animation = line.animate([
            { transform: `translateY(${previous - top}px)` }, { transform: 'translateY(0)' },
          ], { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
          this.animations.add(animation);
          void animation.finished.then(() => this.animations.delete(animation), () => this.animations.delete(animation));
        }
      },
    });
  }

  update(update: Pick<ViewUpdate, 'docChanged' | 'selectionSet' | 'state' | 'startState'>): void {
    if (update.docChanged || update.selectionSet || update.state.facet(modeFacet) !== update.startState.facet(modeFacet)
      || update.state.field(foldsField, false) !== update.startState.field(foldsField, false)) this.cancel();
  }

  destroy(): void {
    this.destroyed = true; this.cancel();
    for (const event of ['pointerdown', 'keydown', 'beforeinput']) this.view.dom.removeEventListener(event, this.cancel, true);
    for (const event of ['scroll', 'wheel']) this.view.scrollDOM.removeEventListener(event, this.cancel);
  }

  /** 只扫描 CodeMirror 已挂载行；视口缓冲行和新出现的行不进入折叠前后对应关系。 */
  private visibleLines(): VisibleLine[] {
    const viewport = this.view.scrollDOM.getBoundingClientRect();
    const lines: VisibleLine[] = [];
    for (const line of this.view.contentDOM.querySelectorAll<HTMLElement>(':scope > .cm-line')) {
      const rect = line.getBoundingClientRect();
      if (rect.height <= 0 || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
      lines.push({ from: this.view.posAtDOM(line), top: rect.top, line });
    }
    return lines;
  }

  private cancel = (): void => {
    this.generation++;
    for (const animation of this.animations) animation.cancel();
    this.animations.clear();
    for (const layer of this.outgoingLayers) layer.remove();
    this.outgoingLayers.clear();
  };
}

export const foldMotion = ViewPlugin.fromClass(FoldMotion);
