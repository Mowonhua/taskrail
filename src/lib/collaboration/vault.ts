import { invoke } from '@tauri-apps/api/core';
import { serviceScopeKey, type ServiceConnection } from './connections';
import { translate } from '../i18n';
import type { ServiceDirectory } from './directory';

export interface RegistrationSetting {
  serviceId: string;
  enabled: boolean;
  topicScopes?: Record<string, string>;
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

  async readDirectory(): Promise<{ directory: ServiceDirectory | null; topicScopes: Record<string, string> }> {
    this.writable = false;
    const snapshot = await invoke<{ directory: ServiceDirectory | null; topicScopes: Record<string, string> }>('read_service_directory');
    if (!snapshot?.topicScopes) throw new Error(translate('无法读取当前服务。'));
    this.writable = true;
    return snapshot;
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
