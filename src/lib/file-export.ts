import { nativeSaveCanvasFile } from './canvas/assets';
import type { FilePort } from './contracts';

export type FileExportResult = 'saved' | 'downloaded' | 'canceled';

interface TextExportOptions {
  text: string;
  name: string;
  files: FilePort & { exportText?: (text: string, name: string) => Promise<boolean> };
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

/** 桌面 WebView 不依赖浏览器下载行为，必须经系统对话框与文件端口保存；取消不写入，失败保留错误反馈。 */
export async function exportThemeTemplateFile({
  text, name, files, android, desktop, title, filterName,
}: TextExportOptions & { title: () => string; filterName: () => string }): Promise<FileExportResult> {
  if (android) {
    if (typeof files.exportText !== 'function') throw new TypeError('files.exportText is not a function');
    return (await files.exportText(text, name)) ? 'saved' : 'canceled';
  }
  if (desktop) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const path = await save({ title: title(), defaultPath: name, filters: [{ name: filterName(), extensions: ['json'] }] });
    if (!path) return 'canceled';
    await files.create(path, text);
    return 'saved';
  }
  downloadBlob(new Blob([text], { type: 'application/json;charset=utf-8' }), name, 'attached');
  return 'downloaded';
}

export async function exportMarkdownFile({ text, name, files, android, desktop }: TextExportOptions): Promise<FileExportResult> {
  if (android) {
    if (typeof files.exportText !== 'function') throw new TypeError('files.exportText is not a function');
    return (await files.exportText(text, name)) ? 'saved' : 'canceled';
  }
  if (desktop) {
    const path = await files.chooseFile(true);
    if (!path) return 'canceled';
    await files.create(path, text);
    return 'saved';
  }
  downloadBlob(new Blob([text], { type: 'text/markdown;charset=utf-8' }), name, 'immediate');
  return 'downloaded';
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
