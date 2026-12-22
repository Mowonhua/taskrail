import { invoke } from '@tauri-apps/api/core';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { describeService, fetchTopicRole, type Profile, type Role } from '../collaboration/client';
import {
  applyConnectionChange, createLocalConnection, LOCAL_CONNECTION_ID, type ConnectionChange, type ServiceConnection,
} from '../collaboration/connections';
import {
  belongsTo, embeddedService, restoreDirectory, sameEndpoint, selectService, type ServiceDirectory, type ServiceEntry,
} from '../collaboration/directory';
import { ConnectionVault, type RegistrationSetting } from '../collaboration/vault';
import { errorMessage } from '../errors';
import { translate } from '../i18n';
import type { OfflineOptions } from '../live';
import type { TopicDocument, TopicPort, TopicSummary } from '../topics';
import { topicErrorCode } from '../topics/errors';
import { canWrite, disconnected, ServiceTopics } from './service-topics';

interface WorkspaceServicesOptions {
  native: boolean;
  desktop: boolean;
  isDisposed: () => boolean;
  localLabel: () => string;
  localTopics: () => TopicPort;
  hasConflict: (id: string) => boolean;
  getActiveTopicId: () => string | undefined;
  getTopicSummaries: () => readonly TopicSummary[];
  onFlushBeforeSwitch: () => Promise<void>;
  onPersistConfig: () => Promise<boolean>;
  onConnectionDropped: (id: string) => void;
  onResetNavigation: () => void;
  onServiceSwitched: () => Promise<void>;
  onTopicsRevoked: (ids: Set<string>) => void;
  onTopicConflict: (id: string, local: TopicDocument, external: TopicDocument) => void;
  onTopicSaved: (id: string, library: ServiceTopics, doc: TopicDocument) => void;
  onRefreshSummary: (summary: TopicSummary) => void;
  onRoleWillLoseWrite: (id: string) => void;
  onRoleApplied: (id: string, role: Role) => void;
  onMissingImages: (id: string, missing: string[]) => void;
  onScheduleIndex: () => void;
  onOpenAccountPanel: () => void;
  onOpenProfileDialog: () => void;
  isSettingsDialogOpen: () => boolean;
  hasOpenDialog: () => boolean;
  onRetryRecovered: (target: TopicSummary | null, prefix: string) => Promise<void>;
  notify: (message: string) => void;
}

export type WorkspaceServices = ReturnType<typeof createWorkspaceServices>;

export function topicScope(id: string): string {
  return id.startsWith('r_') ? id.slice(0, id.lastIndexOf('_') + 1) : LOCAL_CONNECTION_ID;
}

export function createWorkspaceServices(options: WorkspaceServicesOptions) {
  const { native, desktop, isDisposed, notify } = options;
  const vault = native ? new ConnectionVault() : null;
  let vaultLoaded = $state(false);
  let localProfile = $state.raw<Profile | null>(null);
  let connections = $state.raw<ServiceConnection[]>([]);
  let directory = $state.raw<ServiceDirectory>({ current: LOCAL_CONNECTION_ID, entries: [embeddedService()] });
  let agentRegistration = $state.raw<RegistrationSetting | null>(null);
  let initialInvite = $state<string>();
  const registeredAgents = new SvelteMap<string, string>();
  const libraries = new SvelteMap<string, ServiceTopics>();
  const offlineServices = new SvelteSet<string>();
  let signedOutUnreachable = $state(false);
  let remoteTopicUnavailable = $state.raw<TopicSummary | null>(null);
  let retryingRemote = $state(false);
  const roles = new SvelteMap<string, Role>();
  let serviceOperations = Promise.resolve();
  let pendingLogoutSave = false;
  let remoteProbeTicket: symbol | undefined;
  const refreshes = new Map<string, symbol>();

  const localConnection = $derived(localProfile ? createLocalConnection(localProfile, options.localLabel()) : null);
  const services = $derived(localConnection ? [localConnection, ...connections] : connections);
  const currentService = $derived(directory.entries.find(item => item.id === directory.current)!);
  const isRemoteService = $derived(currentService.id !== LOCAL_CONNECTION_ID);
  const activeAccountId = $derived(currentService.account ?? '');
  const currentLibrary = $derived(libraryForConnection(activeAccountId));
  const signedOut = $derived(native && activeAccountId !== LOCAL_CONNECTION_ID && !currentLibrary);
  const selectedConnection = $derived(signedOut ? undefined : services.find(item => item.id === activeAccountId));
  const remoteOffline = $derived(
    native && isRemoteService && (signedOut ? signedOutUnreachable : !!currentLibrary && offlineServices.has(currentLibrary.prefix)),
  );

  function libraryFor(id: string): ServiceTopics | undefined {
    return libraries.get(topicScope(id));
  }

  function libraryForConnection(id: string): ServiceTopics | undefined {
    return [...libraries.values()].find(item => item.connectionId === id);
  }

  function inCurrentService(id: string): boolean {
    return !signedOut && topicScope(id) === (currentLibrary?.prefix ?? LOCAL_CONNECTION_ID);
  }

  function portFor(id: string): TopicPort {
    if (!id.startsWith('r_')) return options.localTopics();
    const port = libraryFor(id);
    if (!port) throw disconnected();
    return port;
  }

  function connectionFor(id: string): ServiceConnection | null | undefined {
    if (!id.startsWith('r_')) return localConnection;
    const key = libraryFor(id)?.connectionId;
    return connections.find(item => item.id === key);
  }

  function owner(id: string): boolean {
    return !native || roles.get(id) === 'owner';
  }

  function editable(id: string): boolean {
    return !native || canWrite(roles.get(id)) && !options.hasConflict(id);
  }

  function serviceLabel(item: ServiceConnection): string {
    const label = directory.entries.find(entry => belongsTo(item, entry))?.label ?? item.label;
    return `${label} (${item.profile.name})`;
  }

  function topicTitle(topic: TopicSummary): string {
    const connection = connectionFor(topic.id);
    return connection?.remote ? topic.name + '\n' + serviceLabel(connection) : topic.name;
  }

  function canMigrate(id: string): boolean {
    if (!owner(id) || !connectionFor(id)) return false;
    return id.startsWith('r_') ? !!localConnection || libraries.size > 1 : libraries.size > 0;
  }

  function destinationsFor(target: TopicSummary | null): ServiceConnection[] {
    return services.filter(item => item.id !== (target && connectionFor(target.id)?.id)
      && (item.kind === 'local' || !!libraryForConnection(item.id)));
  }

  function offlineEvents(library: ServiceTopics): Omit<OfflineOptions, 'scope' | 'client' | 'port'> {
    const current = () => !isDisposed() && currentLibrary === library;
    library.client.onMissingImages = (topic, missing) => {
      if (current()) options.onMissingImages(library.virtualId(topic), missing);
    };
    return {
      onOffline: offline => {
        if (!current()) return;
        if (offline) offlineServices.add(library.prefix);
        else offlineServices.delete(library.prefix);
      },
      onRevoked: id => {
        if (!current()) return;
        if (id) options.onTopicsRevoked(new Set([library.virtualId(id)]));
        else {
          const connection = connections.find(item => item.id === library.connectionId);
          if (connection) void changeConnections({ type: 'logout', connection });
        }
      },
      onRole: (id, role) => {
        if (current()) applyRole(library.virtualId(id), role);
      },
      onConflict: (local, external) => {
        if (!current()) return;
        options.onTopicConflict(library.virtualId(local.id), local, external);
      },
      onSaved: doc => {
        if (!current()) return;
        options.onTopicSaved(library.virtualId(doc.id), library, doc);
      },
    };
  }

  function replay(library: ServiceTopics): void {
    if (library !== currentLibrary) return;
    void library.offline.syncPending().then(results => {
      if (isDisposed() || currentLibrary !== library) return;
      if (results.some(result => result.status === 'rejected')) notify(translate('部分草稿尚未同步。'));
      if (results.length) options.onScheduleIndex();
    }).catch(error => {
      if (!isDisposed() && currentLibrary === library) notify(errorMessage(error));
    });
  }

  function applyRole(id: string, role: Role): void {
    if (!canWrite(role)) options.onRoleWillLoseWrite(id);
    roles.set(id, role);
    options.onRoleApplied(id, role);
  }

  async function checkRole(id: string): Promise<void> {
    if (!native) return;
    const port = portFor(id);
    const remote = connectionFor(id)?.remote;
    if (port instanceof ServiceTopics && !remote) throw disconnected();
    const raw = port instanceof ServiceTopics ? port.rawId(id) : id;
    try {
      const role = await fetchTopicRole(raw, remote);
      if (isDisposed() || portFor(id) !== port) return;
      applyRole(id, role);
    } catch (error) {
      if (!isDisposed() && (!remote || libraryFor(id) === port)) {
        const code = topicErrorCode(error);
        if (code === 'TOPIC_NETWORK' && port instanceof ServiceTopics && roles.has(id)) return;
        if (code === 'TOPIC_FORBIDDEN' || code === 'TOPIC_NOT_FOUND' || code === 'UNAUTHORIZED') {
          if (port instanceof ServiceTopics) await port.offline.revoke(raw, error);
          else options.onTopicsRevoked(new Set([id]));
        }
      }
      throw error;
    }
  }

  async function beforeLeave(connection: ServiceConnection): Promise<void> {
    if (activeAccountId === connection.id) await options.onFlushBeforeSwitch();
  }

  function adoptConnections(next: ServiceConnection[]): void {
    for (const old of connections) {
      if (next.some(item => item.id === old.id && item.remote?.token === old.remote?.token)) continue;
      refreshes.delete(old.id);
      options.onConnectionDropped(old.id);
      for (const [prefix, library] of libraries) {
        if (library.connectionId !== old.id) continue;
        libraries.delete(prefix);
        offlineServices.delete(prefix);
        void library.close().catch(error => notify(errorMessage(error)));
      }
    }
    connections = next;
  }

  async function publishDirectory(next: ServiceDirectory, accounts: ServiceConnection[], added?: ServiceConnection, logout = false): Promise<void> {
    const previous = currentLibrary;
    const previousAccount = activeAccountId;
    if (!logout) {
      await persistPendingLogout();
      if (next.entries.find(item => item.id === next.current)?.account !== previousAccount || added) {
        await options.onFlushBeforeSwitch();
        await options.onPersistConfig();
      }
    }
    try {
      await saveConnections(accounts, next);
    } catch (error) {
      if (!logout) throw error;
      pendingLogoutSave = true;
      agentRegistration = null;
      notify(errorMessage(error));
    }
    const library = added && await ServiceTopics.connect(added, offlineEvents, agentRegistration?.topicScopes?.[added.id]);
    if (isDisposed()) return;
    adoptConnections(accounts);
    if (library) libraries.set(library.prefix, library);
    directory = next;
    if (previous === currentLibrary && previousAccount === activeAccountId) return;
    if (previous) {
      refreshes.delete(previous.connectionId);
      previous.offline.pause();
    }
    options.onResetNavigation();
    remoteProbeTicket = undefined;
    signedOutUnreachable = false;
    remoteTopicUnavailable = null;
    retryingRemote = false;
    await options.onServiceSwitched();
  }

  function queueServiceOperation(action: () => Promise<void>): Promise<void> {
    const result = serviceOperations.then(async () => {
      if (!isDisposed()) await action();
    });
    serviceOperations = result.catch(() => {});
    return result;
  }

  async function saveConnections(next: ServiceConnection[], selection: ServiceDirectory): Promise<void> {
    try {
      const state = await vault?.write(next, selection);
      if (!state || typeof state.serviceId !== 'string' || typeof state.enabled !== 'boolean') throw new Error();
      if (!isDisposed()) agentRegistration = state;
    } catch {
      throw new Error(translate('连接未能保存到此设备。'));
    }
    pendingLogoutSave = false;
  }

  async function persistPendingLogout(): Promise<void> {
    if (pendingLogoutSave) await saveConnections(connections, directory);
  }

  function useConnection(connection: ServiceConnection): Promise<void> {
    return queueServiceOperation(async () => {
      if (activeAccountId === connection.id || !belongsTo(connection, currentService)) return;
      if (!services.some(item => item.id === connection.id && item.remote?.token === connection.remote?.token)) return;
      initialInvite = undefined;
      await publishDirectory(selectService(directory, { ...currentService, account: connection.id }), connections);
    });
  }

  function useService(entry: ServiceEntry, invite?: string): Promise<void> {
    return queueServiceOperation(async () => {
      const old = directory.entries.find(item => item.id === entry.id);
      const existing = directory.entries.find(item => sameEndpoint(item, entry));
      if (existing && existing.id !== entry.id && !existing.id.startsWith('legacy:')) {
        throw new Error(translate('无法切换服务。'));
      }
      let accounts = connections;
      if (old && !sameEndpoint(old, entry)) {
        accounts = connections.filter(item => !belongsTo(item, old));
      }
      const selected = { ...entry, account: existing?.account };
      await publishDirectory(selectService(directory, selected), accounts);
      initialInvite = invite;
      if (signedOut || invite) options.onOpenAccountPanel();
    });
  }

  function renameService(entry: ServiceEntry, label: string): Promise<void> {
    return queueServiceOperation(async () => {
      const target = directory.entries.find(item => item.id === entry.id && sameEndpoint(item, entry));
      if (!target || target.label === label) return;
      const entries = directory.entries.map(item => item === target ? { ...item, label } : item);
      await publishDirectory({ ...directory, entries }, connections);
    });
  }

  function removeService(entry: ServiceEntry): Promise<void> {
    return queueServiceOperation(async () => {
      if (entry.id === LOCAL_CONNECTION_ID || !directory.entries.some(item => item.id === entry.id && sameEndpoint(item, entry))) return;
      const next = {
        current: directory.current === entry.id ? LOCAL_CONNECTION_ID : directory.current,
        entries: directory.entries.filter(item => item.id !== entry.id),
      };
      await publishDirectory(next, connections.filter(item => !belongsTo(item, entry)));
      initialInvite = undefined;
    });
  }

  function setAgentRegistration(serviceId: string, enabled: boolean): Promise<void> {
    return queueServiceOperation(async () => {
      await persistPendingLogout();
      if (activeAccountId !== serviceId || !selectedConnection) return;
      try {
        const state = await invoke<RegistrationSetting>('set_agent_registration', { serviceId, enabled });
        if (state?.serviceId !== serviceId || state.enabled !== enabled) throw new Error();
        if (!isDisposed()) agentRegistration = state;
      } catch {
        throw new Error(translate('无法保存 Agent 自动注册设置。'));
      }
    });
  }

  function changeConnections(change: ConnectionChange): Promise<void> {
    return queueServiceOperation(async () => {
      const next = applyConnectionChange(connections, change);
      if (next === connections) return;
      if (change.type === 'sign-in') {
        if (!belongsTo(change.connection, currentService)) throw disconnected();
        const selected = selectService(directory, { ...currentService, account: change.connection.id });
        await publishDirectory(selected, next, change.connection);
        initialInvite = undefined;
        return;
      }
      const updated = restoreDirectory(directory, next, activeAccountId);
      await publishDirectory(updated, next, undefined, change.type === 'logout');
      if (signedOut && !options.isSettingsDialogOpen()) options.onOpenProfileDialog();
    });
  }

  async function removeRevokedSessions(profileId: string): Promise<void> {
    const session = connections.find(item => item.profile.id === profileId && belongsTo(item, currentService));
    if (session) await changeConnections({ type: 'logout', connection: session });
  }

  async function identifyLegacyService(entry: ServiceEntry): Promise<void> {
    const info = await describeService(entry);
    await queueServiceOperation(async () => {
      if (currentService !== entry || directory.entries.some(item => item.id === info.serviceId)) return;
      if (entry.certificate !== info.verifiedCertificate) return;
      const next = selectService(directory, { ...entry, id: info.serviceId });
      await publishDirectory(next, connections);
    });
  }

  async function refreshService(connection: ServiceConnection): Promise<void> {
    const library = currentLibrary;
    if (connection.kind !== 'remote' || isDisposed() || library?.connectionId !== connection.id) return;
    const key = connection.id;
    const ticket = Symbol();
    refreshes.set(key, ticket);
    const current = () => !isDisposed() && library === currentLibrary && refreshes.get(key) === ticket &&
      connections.some(item => item.id === key && item.remote?.token === connection.remote.token);
    try {
      if (connection.sessionExpires * 1000 <= Date.now()) throw disconnected();
      const known = new Set(options.getTopicSummaries().filter(item => item.revision !== 0).map(item => item.id));
      const summaries = await library.list();
      if (!current()) return;
      const visible = new Set(summaries.map(item => item.id));
      for (const id of visible) known.delete(id);
      options.onTopicsRevoked(known);
      for (const summary of summaries) {
        options.onRefreshSummary(summary);
      }
      const activeId = options.getActiveTopicId();
      if (activeId !== undefined && visible.has(activeId)) await checkRole(activeId);
      if (!offlineServices.has(library.prefix)) replay(library);
      options.onScheduleIndex();
      if (current() && currentService.id.startsWith('legacy:') && !offlineServices.has(library.prefix)) {
        void identifyLegacyService(currentService).catch(error => {
          if (current() && topicErrorCode(error) !== 'TOPIC_NETWORK') notify(errorMessage(error));
        });
      }
    } catch (error) {
      if (!current()) return;
      if (topicErrorCode(error) === 'UNAUTHORIZED') {
        await changeConnections({ type: 'logout', connection });
      }
      throw error;
    } finally {
      if (refreshes.get(key) === ticket) refreshes.delete(key);
    }
  }

  async function restoreConnections(): Promise<void> {
    if (!vault) return;
    let list: ServiceConnection[] = [];
    let saved: ServiceDirectory | null = null;
    let topicScopes: Record<string, string> = {};
    try {
      list = await vault.read();
      ({ directory: saved, topicScopes } = await vault.readDirectory());
    } catch {
      if (list.length) throw new Error(translate('无法读取当前服务。'));
      if (!isDisposed()) notify(translate('无法读取已保存的连接，本次更改仅在当前窗口有效。'));
    }
    if (isDisposed()) return;
    try {
      agentRegistration = await invoke<RegistrationSetting>('read_agent_registration');
    } catch {
      notify(desktop ? translate('无法读取 Agent 自动注册设置。') : translate('无法读取当前服务。'));
    }
    const restored = restoreDirectory(saved, list, agentRegistration?.serviceId ?? LOCAL_CONNECTION_ID);
    connections = list.filter(item => item.kind === 'remote' && item.sessionExpires * 1000 > Date.now());
    directory = restoreDirectory(restored, connections, LOCAL_CONNECTION_ID);
    for (const connection of connections) {
      const library = await ServiceTopics.connect(connection, offlineEvents, topicScopes[connection.id]);
      if (isDisposed()) return;
      if (libraries.has(library.prefix)) throw new Error(translate('无法读取当前服务。'));
      libraries.set(library.prefix, library);
    }
    if (connections.length !== list.length) notify(translate('请重新登录。'));
    if (agentRegistration && (connections.length !== list.length || (!saved && list.length))) {
      try { await saveConnections(connections, directory); }
      catch (error) { if (!isDisposed()) notify(errorMessage(error)); }
    }
    vaultLoaded = true;
  }

  async function probeSignedOutService(entry: ServiceEntry, openProfileOnReachable: boolean): Promise<boolean> {
    if (!native || entry.id === LOCAL_CONNECTION_ID) return true;
    const ticket = Symbol();
    remoteProbeTicket = ticket;
    const current = () => !isDisposed() && remoteProbeTicket === ticket && currentService.id === entry.id
      && sameEndpoint(currentService, entry) && signedOut;
    try {
      await describeService(entry);
      if (!current()) return false;
      signedOutUnreachable = false;
      if (openProfileOnReachable && !options.hasOpenDialog()) options.onOpenProfileDialog();
      return true;
    } catch (error) {
      if (!current()) return false;
      if (topicErrorCode(error) === 'TOPIC_NETWORK') signedOutUnreachable = true;
      return false;
    }
  }

  async function retryRemoteService(): Promise<void> {
    if (retryingRemote || !native || !isRemoteService) return;
    const entry = currentService;
    const connection = selectedConnection;
    const library = currentLibrary;
    const targetTopic = remoteTopicUnavailable;
    retryingRemote = true;
    try {
      if (signedOut) {
        await probeSignedOutService(entry, true);
        return;
      }
      if (!connection || !library) return;
      await refreshService(connection);
      if (isDisposed() || currentLibrary !== library || offlineServices.has(library.prefix)) return;
      await options.onRetryRecovered(targetTopic, library.prefix);
    } catch (error) {
      if (!isDisposed() && topicErrorCode(error) !== 'TOPIC_NETWORK') notify(errorMessage(error));
    } finally {
      retryingRemote = false;
    }
  }

  return {
    get vaultLoaded() { return vaultLoaded; },
    get localProfile() { return localProfile; },
    get connections() { return connections; },
    get directory() { return directory; },
    get agentRegistration() { return agentRegistration; },
    get initialInvite() { return initialInvite; },
    get localConnection() { return localConnection; },
    get services() { return services; },
    get currentService() { return currentService; },
    get isRemoteService() { return isRemoteService; },
    get activeAccountId() { return activeAccountId; },
    get currentLibrary() { return currentLibrary; },
    get signedOut() { return signedOut; },
    get selectedConnection() { return selectedConnection; },
    get signedOutUnreachable() { return signedOutUnreachable; },
    get remoteTopicUnavailable() { return remoteTopicUnavailable; },
    get retryingRemote() { return retryingRemote; },
    get remoteOffline() { return remoteOffline; },
    libraryFor, libraryForConnection, inCurrentService, portFor, connectionFor,
    owner, editable, serviceLabel, topicTitle, canMigrate, destinationsFor,
    libraryByPrefix(prefix: string) { return libraries.get(prefix); },
    setRole(id: string, role: Role) { roles.set(id, role); },
    deleteRole(id: string) { roles.delete(id); },
    hasRole(id: string) { return roles.has(id); },
    roleOf(id: string) { return roles.get(id); },
    setLocalProfile(profile: Profile | null) { localProfile = profile; },
    setInitialInvite(invite?: string) { initialInvite = invite; },
    setRemoteTopicUnavailable(topic: TopicSummary | null) { remoteTopicUnavailable = topic; },
    markOffline(prefix: string) { offlineServices.add(prefix); },
    clearOffline(prefix: string) { return offlineServices.delete(prefix); },
    isOffline(prefix: string) { return offlineServices.has(prefix); },
    noteRegisteredAgent(serviceId: string, agentId: string) { registeredAgents.set(serviceId, agentId); },
    registeredAgentId(serviceId: string) { return registeredAgents.get(serviceId); },
    replay, applyRole, checkRole, beforeLeave, useConnection, useService, renameService, removeService,
    setAgentRegistration, changeConnections, removeRevokedSessions, identifyLegacyService, refreshService,
    restoreConnections, probeSignedOutService, retryRemoteService,
    pauseCurrent() { currentLibrary?.offline.pause(); },
    waitOperations() { return serviceOperations; },
    waitVaultSettled() { return vault?.settled(); },
  };
}
