import { appDataDir, join } from '@tauri-apps/api/path';
import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile, writeTextFile, mkdir } from '@tauri-apps/plugin-fs';
import { TauriFilePort } from './tauri';
export class AndroidFilePort extends TauriFilePort {
  async removeOwned(path: string): Promise<void> { await invoke('delete_managed_file', { path }); }
  async managedPath(name = '清单'): Promise<string> {
    const directory = await join(await appDataDir(), 'documents');
    await mkdir(directory, { recursive: true });
    return join(directory, `${name.replace(/[^\p{L}\p{N}_-]/gu, '_').slice(0, 40)}-${crypto.randomUUID()}.md`);
  }
  override async chooseFile(create: boolean): Promise<string | null> {
    if (create) return this.managedPath();
    const uri = await open({ multiple: false, filters: [{ name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }] });
    if (typeof uri !== 'string') return null;
    const text = await readTextFile(uri);
    const path = await this.managedPath('导入');
    await this.create(path, text); return path;
  }
  async exportText(text: string, name: string): Promise<boolean> {
    const extension = name.endsWith('.json') ? 'json' : 'md';
    const uri = await save({ defaultPath: name, filters: [{ name: extension === 'json' ? 'JSON' : 'Markdown', extensions: [extension] }] });
    if (!uri) return false;
    await writeTextFile(uri, text); return true;
  }
  override async watch(): Promise<() => void> { return () => {}; }
}
