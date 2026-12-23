import { describe, expect, it, vi } from 'vitest';
import { createCanvasThumbnail } from './thumbnail';
import { createCanvasDocument } from './model';

const asset = { id: 'a'.repeat(64), path: `.assets/${'a'.repeat(64)}.png`, mimeType: 'image/png' as const, size: 100, created: 1 };
const shape = (id: string, type: string, x = 0) => ({ id, type, x, y: 0, width: 100, height: 80 });

describe('画布内容预览', () => {
  it('按元素保留线条、图形描边和文字颜色，填充色独立生效', () => {
    const preview = createCanvasThumbnail({ ...createCanvasDocument(), elements: [
      { ...shape('arrow', 'arrow'), points: [[0, 0], [100, 80]], endArrowhead: 'arrow', strokeColor: '#e03131' },
      { ...shape('box', 'rectangle'), strokeColor: '#1971c2', backgroundColor: '#ffec99' },
      { ...shape('label', 'text'), text: '标题', strokeColor: '#2f9e44' },
      { ...shape('outline', 'ellipse'), strokeColor: 'transparent' },
      { ...shape('invalid', 'line'), strokeColor: 'url(#paint)' },
    ] });
    const svg = preview.element;
    expect(svg.querySelector('[data-element="arrow"]')?.getAttribute('stroke')).toBe('#e03131');
    const box = svg.querySelector('[data-element="box"]');
    expect(box?.getAttribute('stroke')).toBe('#1971c2');
    expect(box?.getAttribute('fill')).toBe('#ffec99');
    expect(svg.querySelector('text')?.getAttribute('fill')).toBe('#2f9e44');
    expect(svg.querySelector('[data-element="outline"]')?.getAttribute('stroke')).toBe('transparent');
    expect(svg.querySelector('[data-element="invalid"]')?.getAttribute('stroke')).toBe('currentColor');
    preview.dispose();
  });

  it('呈现真实文字与线条路径，忽略已删除内容，转义不可信文字', () => {
    const scene = { ...createCanvasDocument(), elements: [
      { ...shape('text', 'text'), text: '<script>标题</script>\n下一步', fontSize: 20, lineHeight: 1.25 },
      { ...shape('line', 'arrow', 100), points: [[0, 0], [80, 10], [100, 80]], endArrowhead: 'arrow' },
      { ...shape('gone', 'rectangle', 5000), isDeleted: true },
    ] };
    const preview = createCanvasThumbnail(scene);
    expect(preview.element.querySelector('script')).toBeNull();
    expect(preview.element.querySelector('text')?.textContent).toBe('<script>标题</script>下一步');
    expect(preview.element.querySelectorAll('tspan')).toHaveLength(2);
    expect(preview.element.querySelector('[data-element="line"] polyline')?.getAttribute('points')).toBe('0,0 80,10 100,80');
    expect(preview.element.querySelector('[data-element="gone"]')).toBeNull();
    expect(Number(preview.element.getAttribute('viewBox')!.split(' ')[2])).toBeLessThan(500);
    preview.dispose();
  });
  it('重复图片只读取一次，卸载释放 URL，读取完成前卸载不创建 URL', async () => {
    const create = vi.fn(() => 'blob:preview'); const revoke = vi.fn();
    vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke });
    try {
      const scene = { ...createCanvasDocument(), files: { image: asset }, elements: [
        { ...shape('one', 'image'), fileId: 'image' }, { ...shape('two', 'image', 200), fileId: 'image' },
      ] };
      const read = vi.fn(async () => new Blob(['image']));
      const preview = createCanvasThumbnail(scene, read);
      await vi.waitFor(() => expect(preview.element.querySelectorAll('image[href="blob:preview"]')).toHaveLength(2));
      expect(read).toHaveBeenCalledOnce(); preview.dispose(); preview.dispose();
      expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:preview');
      let complete!: (blob: Blob) => void;
      const loading = createCanvasThumbnail(scene, () => new Promise(resolve => { complete = resolve; }));
      loading.dispose(); complete(new Blob(['late'])); await Promise.resolve();
      expect(create).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });
});
