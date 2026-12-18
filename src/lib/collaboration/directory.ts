import { EMBEDDED_URL, LOCAL_CONNECTION_ID, type ServiceConnection } from './connections';
import type { RemoteService } from './client';
import { translate } from '../i18n';

export interface ServiceEntry {
  id: string;
  label: string;
  url: string;
  certificate?: string;
  account?: string;
}

export interface ServiceDirectory {
  current: string;
  entries: ServiceEntry[];
}

export function embeddedService(): ServiceEntry {
  return { id: LOCAL_CONNECTION_ID, url: EMBEDDED_URL, label: translate('本机内嵌'), account: LOCAL_CONNECTION_ID };
}

export function sameEndpoint(a: RemoteService, b: RemoteService): boolean {
  return a.url === b.url && (a.certificate ?? '') === (b.certificate ?? '');
}

export function belongsTo(connection: ServiceConnection, entry: ServiceEntry): boolean {
  return connection.remote ? sameEndpoint(entry, connection.remote) : entry.id === LOCAL_CONNECTION_ID;
}

export function restoreDirectory(
  saved: ServiceDirectory | null,
  accounts: ServiceConnection[],
  selected: string,
): ServiceDirectory {
  const entries: ServiceEntry[] = saved?.entries.map(entry => ({ ...entry })) ?? [embeddedService()];
  for (const account of accounts) {
    if (!account.remote || entries.some(entry => belongsTo(account, entry))) continue;
    const { url, certificate } = account.remote;
    entries.push({ id: 'legacy:' + crypto.randomUUID(), url, certificate, label: account.label });
  }
  let current = saved?.current ?? LOCAL_CONNECTION_ID;
  for (const entry of entries) {
    const local = entry.id === LOCAL_CONNECTION_ID;
    if (local) entry.label = translate('本机内嵌');
    const members = accounts.filter(item => belongsTo(item, entry));
    if (!saved && members.some(item => item.id === selected)) {
      current = entry.id;
      entry.account = selected;
    }
    if (local && entry.account === LOCAL_CONNECTION_ID) continue;
    if (!members.some(item => item.id === entry.account)) {
      entry.account = local ? LOCAL_CONNECTION_ID : members[0]?.id;
    }
  }
  return { current, entries };
}

export function selectService(directory: ServiceDirectory, entry: ServiceEntry): ServiceDirectory {
  const entries = directory.entries.filter(item => item.id === entry.id || !sameEndpoint(item, entry));
  const index = entries.findIndex(item => item.id === entry.id);
  if (index < 0) entries.push(entry);
  else entries[index] = entry;
  return { current: entry.id, entries };
}
