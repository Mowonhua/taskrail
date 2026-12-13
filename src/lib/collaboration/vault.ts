import { invoke } from '@tauri-apps/api/core';
import { serviceScopeKey, type ServiceConnection } from './connections';
import { translate } from '../i18n';

export class ConnectionVault {
  private writable = false;
  private queue = Promise.resolve();

  async read(): Promise<ServiceConnection[]> {
    this.writable = false;
    const list = await invoke<ServiceConnection[]>('read_topic_connections');
    if (!Array.isArray(list) || list.some(item =>
      item.kind !== 'remote' || item.profile.kind !== 'user' || !item.remote.token ||
      item.id !== serviceScopeKey(item.remote, item.profile.id))) {
      throw new Error(translate('无法读取已保存的连接，本次更改仅在当前窗口有效。'));
    }
    this.writable = true;
    return list;
  }

  write(list: readonly ServiceConnection[]): Promise<void> {
    if (!this.writable) return Promise.resolve();
    const connections = list.filter(item => item.kind === 'remote' && item.profile.kind === 'user')
      .map(item => ({ ...item, remote: { ...item.remote }, profile: { ...item.profile } }));
    this.queue = this.queue.catch(() => {}).then(() => invoke<void>('write_topic_connections', { connections }));
    return this.queue;
  }

  async settled(): Promise<void> {
    await this.queue.catch(() => {});
  }
}
