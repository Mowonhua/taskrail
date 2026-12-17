import type { UpdateCandidate, UpdatePort } from './contracts';
import { Channel, invoke } from '@tauri-apps/api/core';
import { relaunch } from '@tauri-apps/plugin-process';


interface NativeUpdateInfo {
  version: string;
  currentVersion: string;
  body?: string;
}

interface NativeUpdateProgress { downloadedBytes: number; totalBytes?: number }


export class TauriUpdatePort implements UpdatePort {
  async check(): Promise<UpdateCandidate | null> {
    const update = await invoke<NativeUpdateInfo | null>('desktop_update_check');
    if (!update) return null;
    let installed = false;
    return {
      version: update.version, currentVersion: update.currentVersion, body: update.body,
      async download(onProgress) {
        const progress = new Channel<NativeUpdateProgress>();
        progress.onmessage = onProgress;
        await invoke('desktop_update_download', { onEvent: progress });
      },
      async install() {
        if (!installed) { await invoke('desktop_update_install'); installed = true; }
        // Windows 安装器自行退出并重新启动应用，避免额外唤起尚未替换的旧进程。
        if (!navigator.userAgent.includes('Windows')) await relaunch();
      },
      close: () => invoke('desktop_update_close'),
    };
  }
}
