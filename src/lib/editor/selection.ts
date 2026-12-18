import { Decoration, Direction, EditorView, RectangleMarker, layer } from '@codemirror/view';

export const codeSelection = [
  EditorView.decorations.compute(['selection'], state => Decoration.set(
    // 整段替换覆盖选区时，CodeMirror 可能将两端映射到插入内容的末尾和开头。
    state.selection.ranges
      .filter(range => range.from < range.to)
      .map(range => Decoration.mark({ class: 'fm-selected' }).range(range.from, range.to)),
  )),
  layer({
    above: false,
    class: 'fm-selectionLayer',
    markers(view) {
      const ranges = view.state.selection.ranges.filter(range => range.from < range.to);
      if (!ranges.length) return [];
      const scroll = view.scrollDOM.getBoundingClientRect();
      const originLeft = (view.textDirection === Direction.LTR ? scroll.left : scroll.right - view.scrollDOM.clientWidth * view.scaleX) - view.scrollDOM.scrollLeft * view.scaleX;
      const originTop = scroll.top - view.scrollDOM.scrollTop * view.scaleY;
      const markers: RectangleMarker[] = [];

      for (const row of view.contentDOM.querySelectorAll(':scope > .cm-line:not(.fm-code-line)')) {
        // 行内标记随正文换行，浏览器返回的每段矩形已排除列表控件和排版留白。
        const selected = row.querySelectorAll('.fm-selected');
        for (const span of selected) {
          for (const rect of span.getClientRects()) {
            if (!rect.width || !rect.height) continue;
            markers.push(new RectangleMarker('cm-selectionBackground',
              rect.left - originLeft, rect.top - originTop, rect.width, rect.height));
          }
        }

        // 仅选中换行符时没有行内标记，在行末保留一个字符宽的提示。
        if (selected.length || !row.clientHeight) continue;
        const end = view.state.doc.lineAt(view.posAtDOM(row)).to;
        if (!ranges.some(range => range.from <= end && range.to > end)) continue;
        const caret = view.coordsAtPos(end, -1);
        if (caret) {
          markers.push(new RectangleMarker('cm-selectionBackground',
            caret.left - originLeft, caret.top - originTop, view.defaultCharacterWidth, caret.bottom - caret.top));
        }
      }

      // 代码块保留 CodeMirror 的连续选区，按每行的代码框内沿裁剪。
      const codeRows = view.contentDOM.querySelectorAll(':scope > .fm-code-line');
      if (!codeRows.length) return markers;
      const rectangles = ranges.flatMap(range => RectangleMarker.forRange(view, 'cm-selectionBackground', range));
      for (const row of codeRows) {
        const bounds = row.getBoundingClientRect();
        const rowLeft = bounds.left - originLeft + row.clientLeft * view.scaleX;
        const rowRight = rowLeft + row.clientWidth * view.scaleX;
        for (const rect of rectangles) {
          const top = Math.max(rect.top, bounds.top - originTop);
          const bottom = Math.min(rect.top + rect.height, bounds.bottom - originTop);
          const left = Math.max(rect.left, rowLeft);
          const right = Math.min(rect.left + (rect.width ?? 0), rowRight);
          if (bottom > top && right > left) {
            markers.push(new RectangleMarker('cm-selectionBackground', left, top, right - left, bottom - top));
          }
        }
      }
      return markers;
    },
    update: update => update.docChanged || update.selectionSet || update.viewportChanged || update.transactions.some(transaction => transaction.effects.length > 0),
  }),
  EditorView.baseTheme({
    '.cm-selectionLayer .cm-selectionBackground': { display: 'none' },
    '.fm-selectionLayer': { zIndex: '-2 !important' },
  }),
];
