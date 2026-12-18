import { invoke } from '@tauri-apps/api/core';
import { serviceScopeKey, type ServiceConnection } from './connections';
import { translate } from '../i18n';
import type { ServiceDirectory } from './directory';

export interface RegistrationSetting {
  serviceId: string;
  enabled: boolean;
}

export class ConnectionVault {
  private writable = false;
  private queue: Promise<unknown> = Promise.resolve();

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

  async readDirectory(): Promise<ServiceDirectory | null> {
    this.writable = false;
    const directory = await invoke<ServiceDirectory | null>('read_service_directory');
    this.writable = true;
    return directory;
  }

  async write(list: readonly ServiceConnection[], directory?: ServiceDirectory): Promise<RegistrationSetting | false> {
    if (!this.writable) return false;
    const connections = list.filter(item => item.kind === 'remote' && item.profile.kind === 'user')
      .map(item => ({ ...item, remote: { ...item.remote }, profile: { ...item.profile } }));
    const args = directory ? { connections, directory: structuredClone(directory) } : { connections };
    const result = this.queue.catch(() => {}).then(() => invoke<RegistrationSetting>('write_topic_connections', args));
    this.queue = result;
    return result;
  }

  async settled(): Promise<void> {
    await this.queue.catch(() => {});
  }
}
