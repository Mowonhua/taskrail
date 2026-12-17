import { addPluginListener, invoke } from '@tauri-apps/api/core';
import { translate } from '../i18n';
import type { UpdateCandidate, UpdatePort, UpdateProgress } from './contracts';


/**
 * 连接被中断时 Android 网络栈抛出的原始英文信息；这些异常对用户没有可操作含义，统一替换为可重试提示。
 * 只覆盖传输失败（OkHttp、Socket、DNS），原生校验失败仍保留原始信息以便定位问题。
 */
const networkFailurePattern = /unexpected end of stream|Read timed out|Connection reset|Connection refused|Software caused connection abort|Unable to resolve host|Failed to connect|Network is unreachable|Broken pipe|Socket closed/i;

function updateFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return networkFailurePattern.test(message) ? translate('网络中断，请检查网络后重试。') : message;
}

async function invokeUpdate<T>(command: string): Promise<T> {
  try { return await invoke<T>(`plugin:taskrail-mobile|${command}`); }
  catch (error) { throw new Error(updateFailureMessage(error)); }
}


export class AndroidUpdatePort implements UpdatePort {
  async check(): Promise<UpdateCandidate | null> {
    const result = await invokeUpdate<{ available: boolean; version?: string; currentVersion: string; body?: string }>('checkUpdate');
    if (!result.available) return null;
    if (!result.version) throw new Error('更新版本信息缺失');
    return {
      version: result.version, currentVersion: result.currentVersion, body: result.body, keepsAppRunning: true,
      async download(onProgress) {
        const listener = await addPluginListener<UpdateProgress>('taskrail-mobile', 'updateProgress', onProgress);
        try { onProgress(await invokeUpdate<UpdateProgress>('downloadUpdate')); }
        finally { await listener.unregister(); }
      },
      async install() {
        const result = await invokeUpdate<{ status: string }>('installUpdate');
        if (result.status === 'permission-required') throw new Error(translate('请允许安装权限，返回后重试安装。'));
        if (result.status !== 'installer-opened') throw new Error('无法打开系统安装器');
      },
      close: () => invokeUpdate<void>('closeUpdate'),
    };
  }
}
