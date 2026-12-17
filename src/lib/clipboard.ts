import { isTauri } from '@tauri-apps/api/core';
import { readText, writeText } from '@tauri-apps/plugin-clipboard-manager';


export interface ClipboardPort {
  readText(): Promise<string>;

  writeText(text: string): Promise<void>;
}


export const clipboard: ClipboardPort = {
  async readText() {
    // 桌面始终走原生端口；失败不能回退到 WebView，以免掩盖插件权限或系统剪贴板错误。
    if (isTauri()) return readText();
    if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
      throw new Error('Clipboard text reading is unavailable.');
    }
    return navigator.clipboard.readText();
  },
  async writeText(text) {
    if (isTauri()) return writeText(text);
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      throw new Error('Clipboard text writing is unavailable.');
    }
    return navigator.clipboard.writeText(text);
  },
};
