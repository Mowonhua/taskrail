import { StateEffect, StateField, Transaction } from '@codemirror/state';
import { ViewPlugin, type EditorView, type ViewUpdate } from '@codemirror/view';

export const setPreviewWindow = StateEffect.define<{ from: number; to: number }>();
const previewMargin = 3000;

export function previewAround(from: number, to: number, length: number) {
  return { from: Math.max(0, from - previewMargin), to: Math.min(length, to + previewMargin) };
}

export const previewWindowField = StateField.define<{ from: number; to: number }>({
  create: state => ({ from: 0, to: Math.min(state.doc.length, 2 * previewMargin) }),
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setPreviewWindow)) return effect.value;
    if (!transaction.docChanged) return value;
    const from = transaction.changes.mapPos(value.from);
    const to = transaction.changes.mapPos(value.to, 1);
    // 大段粘贴和归档重排会把原来的预览窗口映射到几乎整篇文档。
    if (to - from > value.to - value.from + previewMargin) {
      const head = transaction.newSelection.main.head;
      return previewAround(head, head, transaction.newDoc.length);
    }
    return { from, to };
  },
});

class PreviewWindow {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private destroyed = false;
  constructor(private readonly view: EditorView) { this.schedule(); }
  update(update: ViewUpdate): void {
    if (update.viewportChanged || update.docChanged) this.schedule();
  }
  private schedule(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.destroyed) return;
      const viewport = this.view.viewport;
      const current = this.view.state.field(previewWindowField);
      const length = this.view.state.doc.length;
      if (viewport.from >= (current.from === 0 ? 0 : current.from + 1000)
        && viewport.to <= (current.to === length ? length : current.to - 1000)
        && current.to - current.from <= viewport.to - viewport.from + 3 * previewMargin) return;
      const next = previewAround(viewport.from, viewport.to, length);
      if (next.from !== current.from || next.to !== current.to) this.view.dispatch({ effects: setPreviewWindow.of(next), annotations: Transaction.addToHistory.of(false) });
    }, 0);
  }
  destroy(): void { this.destroyed = true; if (this.timer !== undefined) clearTimeout(this.timer); }
}

export const previewWindowPlugin = ViewPlugin.fromClass(PreviewWindow);
