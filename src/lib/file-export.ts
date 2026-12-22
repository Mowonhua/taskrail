import { nativeSaveCanvasFile } from './canvas/assets';
import type { FilePort } from './contracts';
import type { AndroidFilePort } from './files/android';

interface TextExportOptions {
  text: string;
  name: string;
  files: FilePort;
  android: boolean;
  desktop: boolean;
}

function downloadBlob(blob: Blob, name: string, mode: 'attached' | 'deferred' | 'immediate'): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  if (mode === 'attached') {
    document.body.append(anchor);
    try { anchor.click(); }
    finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
    return;
  }
  anchor.click();
  if (mode === 'deferred') setTimeout(() => URL.revokeObjectURL(url), 1000);
  else URL.revokeObjectURL(url);
}

export async function exportThemeTemplateFile({
  text, name, files, android, desktop, title, filterName,
}: TextExportOptions & { title: () => string; filterName: () => string }): Promise<boolean> {
  if (android) return (files as AndroidFilePort).exportText(text, name);
  if (desktop) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const path = await save({ title: title(), defaultPath: name, filters: [{ name: filterName(), extensions: ['json'] }] });
    if (!path) return false;
    await files.create(path, text);
    return true;
  }
  downloadBlob(new Blob([text], { type: 'application/json;charset=utf-8' }), name, 'attached');
  return true;
}

/** 返回值表示原生文件是否已写入。 */
export async function exportMarkdownFile({ text, name, files, android, desktop }: TextExportOptions): Promise<boolean> {
  if (android) return (files as AndroidFilePort).exportText(text, name);
  if (desktop) {
    const path = await files.chooseFile(true);
    if (!path) return false;
    await files.create(path, text);
    return true;
  }
  downloadBlob(new Blob([text], { type: 'text/markdown;charset=utf-8' }), name, 'immediate');
  return false;
}

/** 系统对话框确定输出路径后才写入；浏览器预览使用下载，不把附件挤入 localStorage。 */
export async function downloadCanvasFile(blob: Blob, name: string, { native, android }: { native: boolean; android: boolean }): Promise<void> {
  const extension = blob.type === 'image/png' ? 'png' : 'zip';
  const basename = name.replace(/\.(?:png|zip)$/i, '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 110) || 'canvas';
  const safeName = `${basename}.${extension}`;
  if (native) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const path = await save({ defaultPath: safeName, filters: [{ name: extension.toUpperCase(), extensions: [extension] }] });
    if (!path) return;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (android) { const { writeFile } = await import('@tauri-apps/plugin-fs'); await writeFile(path, bytes); }
    else await nativeSaveCanvasFile(path, bytes);
    return;
  }
  downloadBlob(blob, safeName, 'deferred');
}
