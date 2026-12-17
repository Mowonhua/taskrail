import { GFM, type MarkdownConfig, type MarkdownExtension } from '@lezer/markdown';
import { cjkStrikethrough } from './cjk';

export const mathExtension: MarkdownConfig = {
  defineNodes: [{ name: 'MathBlock', block: true }, 'InlineMath', 'InlineMathUnclosed'],
  parseBlock: [{
    name: 'MathBlock', before: 'FencedCode',
    parse(cx, line) {
      const opening = line.text.slice(line.pos).trimEnd();
      if (!opening.startsWith('$$')) return false;
      const from = cx.lineStart + line.pos;
      let to = cx.lineStart + line.text.length;
      const indent = line.baseIndent;
      if (opening.length > 3 && opening.endsWith('$$')) {
        cx.nextLine(); cx.addElement(cx.elt('MathBlock', from, to)); return true;
      }
      while (cx.nextLine()) {
        if (line.text.trim() && line.baseIndent < indent) break;
        to = cx.lineStart + line.text.length;
        if (line.text.slice(line.pos).trim() === '$$') { cx.nextLine(); break; }
      }
      cx.addElement(cx.elt('MathBlock', from, to));
      return true;
    },
    endLeaf(_cx, line) { return line.text.slice(line.pos).startsWith('$$'); },
  }],
  parseInline: [{
    name: 'InlineMath', before: 'Emphasis',
    parse(cx, next, pos) {
      if (next !== 36 || cx.char(pos + 1) === 36 || cx.char(pos - 1) === 36) return -1;
      for (let end = pos + 1; end < cx.end; end++) {
        if (cx.char(end) === 10) return cx.addElement(cx.elt('InlineMathUnclosed', pos, end));
        if (cx.char(end) === 92) { end++; continue; }
        if (cx.char(end) === 36) return cx.addElement(cx.elt('InlineMath', pos, end + 1));
      }
      return cx.addElement(cx.elt('InlineMathUnclosed', pos, cx.end));
    },
  }],
};
export const markdownExtensions: MarkdownExtension = [GFM, mathExtension, cjkStrikethrough()];
