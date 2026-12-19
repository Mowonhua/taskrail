<script lang="ts">
  import { getAbortSignal, untrack } from 'svelte';
  import { isTauri } from '@tauri-apps/api/core';
  import ProjectIcon from '../ProjectIcon.svelte';
  import { clipboard } from '../clipboard';
  import Toast from '../Toast.svelte';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
  import AccountCredentials from './AccountCredentials.svelte';
  import AccountSecurity from './AccountSecurity.svelte';
  import AccountMenu from './AccountMenu.svelte';
  import ServiceUsers from './ServiceUsers.svelte';
  import SettingsFlow from './SettingsFlow.svelte';
  import SecretDialog from './SecretDialog.svelte';
  import ActionDialog from './ActionDialog.svelte';
  import AddServiceForm from './AddServiceForm.svelte';
  import ServiceQrDialog from './ServiceQrDialog.svelte';
  import { focusTab } from './tabs';
  import AvatarEditor from './AvatarEditor.svelte';
  import { isTopicError } from '../topics/errors';
  import AccountAvatar from './AccountAvatar.svelte';
  import './collaboration.css';
  import {
    closeAccount, previewAccountClosure, describeService, fetchAccountInfo, getTopicServiceInfo, loginAccount, logoutSession,
    recoverPassword, registerAccount, setRegistrationPolicy, startTopicService, stopTopicService,
    updateProfile, validatePassword,
    type AccountClosure, type AccountInfo, type CredentialInfo, type Profile, type RegistrationPolicy,
    type RemoteService, type ServiceInfo, type SignedIn,
  } from './client';
  import {
    createLocalConnection, createRemoteConnection, filterLanUrls,
    LOCAL_CONNECTION_ID, serviceDisplayLabel, type ConnectionChange, type ServiceConnection,
  } from './connections';
  import { belongsTo, sameEndpoint, type ServiceDirectory, type ServiceEntry } from './directory';

  export interface Props {
    native?: boolean;
    desktop?: boolean;
    canScan?: boolean;
    directory: ServiceDirectory;
    connections: ServiceConnection[];
    activeConnectionId: string;
    localProfile: Profile | null;
    initialInvite?: string;
    page?: 'account' | 'services';
    onUseService: (entry: ServiceEntry, invite?: string) => Promise<void>;
    onRenameService: (entry: ServiceEntry, label: string) => Promise<void>;
    onRemoveService: (entry: ServiceEntry) => Promise<void>;
    onRefresh?: (connection: ServiceConnection) => Promise<void>;
    beforeLeave?: (connection: ServiceConnection) => Promise<void>;
    onUseConnection: (connection: ServiceConnection) => Promise<void>;
    onSignedIn?: (event: { connection: ServiceConnection; signedIn: SignedIn }) => void;
    onProfileUpdated?: (event: { connectionId: string; remote: RemoteService | null; profile: Profile }) => void;
    onSessionsRevoked?: (profileId: string) => Promise<void>;
    onLogout?: (event: { connectionId: string; remote: RemoteService; profile: Profile }) => void;
    onConnectionsChange: (change: ConnectionChange) => Promise<void>;
    agentRegistrationEnabled?: boolean;
    onSetAgentRegistration?: (serviceId: string, enabled: boolean) => Promise<void>;
  }

  let {
    native: enabled = true,
    desktop = enabled && (typeof navigator === 'undefined' || !/Android/i.test(navigator.userAgent)),
    canScan = enabled && !desktop,
    directory, connections, activeConnectionId, localProfile, initialInvite, page = 'services',
    onUseService, onRenameService, onRemoveService, onRefresh, beforeLeave, onUseConnection,
    onSignedIn, onProfileUpdated, onSessionsRevoked, onLogout, onConnectionsChange,
    agentRegistrationEnabled, onSetAgentRegistration,
  }: Props = $props();

  const native = $derived(enabled && isTauri());
  const current = $derived(directory.entries.find(item => item.id === directory.current)!);
  const embedded = $derived(current.id === LOCAL_CONNECTION_ID);
  const accounts = $derived.by(() => {
    const list = connections.filter(item => belongsTo(item, current));
    if (embedded && localProfile) list.unshift(createLocalConnection(localProfile, current.label));
    return list;
  });
  const activeConnection = $derived(accounts.find(item => item.id === activeConnectionId));
  const otherAccounts = $derived(accounts.filter(item => item.id !== activeConnectionId));
  const activeToken = $derived(activeConnection?.remote?.token);
  const serviceModes = [
    { value: 'stop', label: '停用' },
    { value: 'local', label: '仅本机' },
    { value: 'lan', label: '局域网' },
  ] as const;
  const policies = [
    { value: 'closed', label: '关闭注册' },
    { value: 'invite', label: '邀请注册' },
    { value: 'open', label: '开放注册' },
  ] as const;

  let serviceInfo = $state<ServiceInfo | null>(null);
  let initializing = $state(true);
  let serviceQueryRetry = $state(0);
  const serviceMode = $derived(serviceInfo?.lan ? 'lan' : serviceInfo?.running ? 'local' : 'stop');
  const shareUrls = $derived.by(() => {
    if (!embedded) return [current.url];
    if (!serviceInfo?.running || !serviceInfo.lan || !serviceInfo.certificate) return [];
    return filterLanUrls(serviceInfo.urls);
  });
  let registration = $state<RegistrationPolicy>();
  let accountInfo = $state<AccountInfo>();
  let metadataFailed = $state(false);
  let metadataRetry = $state(0);
  const canRegister = $derived(registration === 'open' || registration === 'invite');
  const canInvite = $derived(!!accountInfo?.owner && canRegister);

  let saving = $state(false);
  let readingAvatar = $state(false);
  const working = $derived(saving || readingAvatar);
  let error = $state('');
  let scope = $state.raw<AbortSignal>(AbortSignal.abort());
  let subpage = $state<'connect' | 'profile' | 'password' | 'users' | null>(null);
  const connectTitle = $derived(page === 'account' ? $t('添加账户') : $t('添加服务'));
  const passwordTitle = $derived(activeConnection?.kind === 'remote'
    ? $t('修改密码')
    : accountInfo?.hasPassword ? $t('重设密码') : $t('设置密码'));
  const detailTitle = $derived.by(() => {
    if (subpage === 'users') return $t('用户管理');
    if (subpage === 'profile') return $t('编辑资料');
    if (subpage === 'password') return passwordTitle;
    return subpage === 'connect' ? connectTitle : '';
  });
  let expandedService = $state<string | null>(null);
  let editing = $state<ServiceEntry | null>(null);
  let remark = $state('');
  let removing = $state<ServiceEntry | null>(null);
  let sharing = $state(false);
  let closure = $state<AccountClosure | null>(null);
  let closureName = $state('');
  let selections = $state<Record<string, string>>({});
  const sharedTopics = $derived(closure?.topics.filter(topic => topic.members.length > 0) ?? []);
  let signingOut = $state(false);
  let connectMode = $state<'login' | 'register' | 'recover'>('login');
  let recoveryInput = $state('');
  type Recovery = { code: string; name: string; recovered: boolean };
  let recovery = $state<Recovery | null>(null);
  let pendingRecovery: { serviceId: string; connection?: ServiceConnection; result: Recovery } | null = null;
  let recovering: { service: ServiceEntry; connection: ServiceConnection; signal: AbortSignal } | null = null;
  let authName = $state('');
  let authPassword = $state('');
  let inviteCodeInput = $state('');
  let profileName = $state('');
  let profileAvatar = $state<string | null>(null);
  let credentials = $state<CredentialInfo[]>([]);

  $effect(() => {
    void native;
    void current.id;
    void current.url;
    void current.certificate;
    void activeConnectionId;
    void activeToken;
    void page;
    const nextScope = getAbortSignal();
    // 同步可能先收到旧会话的 401。只有原会话在当前服务消失时，允许找回回执跨过这一次退出。
    const attempt = recovering;
    recovering = null;
    if (attempt && native && page === 'account' && current.id === attempt.service.id &&
        sameEndpoint(current, attempt.service) && !untrack(() => connections.some(item => item.id === attempt.connection.id))) {
      attempt.signal = nextScope;
    }
    scope = nextScope;
    const pending = pendingRecovery;
    pendingRecovery = null;
    recovery = native && page === 'account' && pending?.serviceId === current.id &&
      (pending.connection?.id ?? '') === activeConnectionId && pending.connection?.remote?.token === activeToken
      ? pending.result
      : null;
    recoveryInput = '';
    readingAvatar = false;
    saving = false;
    closeDialog();
    credentials = [];
    expandedService = null;
    authPassword = '';
    authName = '';
    inviteCodeInput = '';
    connectMode = 'login';
    subpage = null;
  });

  $effect(() => {
    const signal = getAbortSignal();
    serviceInfo = null;
    if (!native || !desktop || page !== 'services') return;
    void serviceQueryRetry;
    initializing = true;
    void getTopicServiceInfo().then(info => {
      if (!signal.aborted) serviceInfo = info;
    }).catch(cause => {
      if (!signal.aborted && page === 'services') error = errorMessage(cause);
    }).finally(() => {
      if (!signal.aborted) initializing = false;
    });
  });

  $effect(() => {
    const signal = getAbortSignal();
    void metadataRetry;
    void scope;
    registration = undefined;
    accountInfo = undefined;
    metadataFailed = false;
    if (!native) return;
    function failed(cause: unknown) {
      if (signal.aborted) return;
      metadataFailed = true;
      error = cause instanceof Error ? cause.message : errorMessage(cause);
    }
    void describeService(current).then(info => {
      if (signal.aborted) return;
      registration = info.registration;
      if (info.registration === 'closed' && connectMode === 'register') switchMode('login');
    }).catch(failed);
    if (activeConnection) {
      void fetchAccountInfo(activeConnection.remote).then(info => {
        if (!signal.aborted) accountInfo = info;
      }).catch(failed);
    }
  });

  $effect(() => {
    if (page !== 'account' || !initialInvite || untrack(() => registration === 'closed')) return;
    authPassword = '';
    recoveryInput = '';
    inviteCodeInput = initialInvite;
    connectMode = 'register';
    if (untrack(() => activeConnectionId)) subpage = 'connect';
  });

  async function runTask(action: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (working || !native) return;
    const signal = scope;
    saving = true;
    error = '';
    try {
      await action(signal);
    } catch (cause) {
      if (!signal.aborted) error = cause instanceof Error ? cause.message : errorMessage(cause);
    } finally {
      if (!signal.aborted) saving = false;
    }
  }

  function controlService(mode: 'local' | 'lan' | 'stop'): void {
    void runTask(async signal => {
      const info = mode === 'stop' ? await stopTopicService() : await startTopicService(mode === 'lan');
      if (signal.aborted) return;
      serviceInfo = info;
      if (!info.running && expandedService === LOCAL_CONNECTION_ID) expandedService = null;
    });
  }

  function changePolicy(value: RegistrationPolicy): void {
    const connection = activeConnection;
    if (!connection || !accountInfo?.owner || registration === value) return;
    void runTask(async signal => {
      await setRegistrationPolicy(value, connection.remote);
      if (!signal.aborted) registration = value;
    });
  }

  function copyText(value: string): void {
    void runTask(() => clipboard.writeText(value));
  }

  function switchMode(mode: typeof connectMode): void {
    if (mode === connectMode) return;
    connectMode = mode;
    recoveryInput = '';
    authPassword = '';
    inviteCodeInput = '';
    error = '';
  }

  function handleAuth(event: SubmitEvent): void {
    event.preventDefault();
    void runTask(async signal => {
      const register = connectMode === 'register';
      const password = authPassword;
      const recoveryCode = recoveryInput.trim();
      authPassword = '';
      recoveryInput = '';
      validatePassword(password, connectMode === 'login' ? 'current' : 'new');
      const name = authName.trim();
      if (!name) throw new Error($t('请输入有效的账户姓名。'));
      if (register && !canRegister) throw new Error($t('当前服务未开放注册。'));
      const invite = registration === 'invite' ? inviteCodeInput.trim() : '';
      if (register && registration === 'invite' && !invite) throw new Error($t('请输入邀请码。'));
      const endpoint = { url: current.url, certificate: current.certificate };
      if (connectMode === 'recover') {
        if (!recoveryCode) throw new Error($t('请输入恢复码。'));
        const attempt = activeConnection ? { service: current, connection: activeConnection, signal } : null;
        recovering = attempt;
        const result = await recoverPassword({ name, password, recoveryCode }, endpoint).finally(() => {
          if (recovering === attempt) recovering = null;
        });
        const receiptScope = attempt?.signal ?? signal;
        if (receiptScope.aborted || (signal.aborted && attempt?.connection.profile.id !== result.accountId)) return;
        switchMode('login');
        const receipt = { code: result.recoveryCode, name, recovered: true };
        const next = activeConnection?.profile.id === result.accountId ? otherAccounts[0] : activeConnection;
        pendingRecovery = { serviceId: current.id, connection: next, result: receipt };
        try {
          await onSessionsRevoked?.(result.accountId);
        } finally {
          if (!receiptScope.aborted) {
            recovery = receipt;
            pendingRecovery = null;
          }
        }
        return;
      }
      const { recoveryCode: issuedCode, ...signedIn } = register
        ? await registerAccount({ invite, name, password }, endpoint)
        : await loginAccount({ name, password }, endpoint);
      if (signal.aborted) return;
      const next = createRemoteConnection(endpoint, signedIn, current.label);
      if (register && issuedCode) {
        pendingRecovery = { serviceId: current.id, connection: next,
          result: { code: issuedCode, name: signedIn.profile.name, recovered: false } };
      }
      try {
        const previous = connections.find(item => item.id === next.id);
        if (previous && beforeLeave) await beforeLeave(previous);
        if (signal.aborted) return;
        await onConnectionsChange({ type: 'sign-in', connection: next });
        if (signal.aborted) return;
        navigate(null);
        onSignedIn?.({ connection: next, signedIn });
      } finally {
        if (!signal.aborted && pendingRecovery) {
          recovery = pendingRecovery.result;
          pendingRecovery = null;
        }
      }
    });
  }

  function passwordSaved(): void {
    if (accountInfo) accountInfo = { ...accountInfo, hasPassword: true };
    const sessionId = activeConnection?.kind === 'remote' ? activeConnection.sessionId : null;
    credentials = credentials.filter(item => item.id === sessionId);
    navigate(null);
  }

  async function removeSession(connection: ServiceConnection, signal: AbortSignal): Promise<void> {
    if (!connection.remote) return;
    await onConnectionsChange({ type: 'logout', connection });
    if (signal.aborted) return;
    closeDialog();
    onLogout?.({ connectionId: connection.id, remote: connection.remote, profile: connection.profile });
  }

  function prepareClosure(): void {
    const connection = activeConnection;
    const remote = connection?.remote;
    if (!connection || !remote || accountInfo?.owner !== false) return;
    void runTask(async signal => {
      await beforeLeave?.(connection);
      if (signal.aborted) return;
      const preview = await previewAccountClosure(remote);
      if (signal.aborted) return;
      selections = Object.fromEntries(preview.topics.filter(topic => topic.members.length).map(topic => [topic.id, '']));
      closureName = '';
      closure = preview;
    });
  }

  function handleLogoutConnection(connection: ServiceConnection): void {
    const target = connection.remote;
    if (!target) return;
    void runTask(async signal => {
      await beforeLeave?.(connection);
      if (signal.aborted) return;
      try {
        await logoutSession(target);
      } catch (cause) {
        if (!isTopicError(cause) || cause.code !== 'UNAUTHORIZED') throw cause;
      }
      if (!signal.aborted) await removeSession(connection, signal);
    });
  }

  async function handleSaveProfile(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const current = activeConnection;
    if (!current) return;
    await runTask(async signal => {
      const nextName = profileName.trim();
      if (!nextName) throw new Error($t('请输入有效的账户姓名。'));
      const updated = await updateProfile({ name: nextName, avatar: profileAvatar }, current.remote);
      if (signal.aborted) return;
      if (updated.kind !== 'user' || updated.id !== current.profile.id) throw new Error($t('请重新登录。'));
      if (current.kind === 'remote') {
        await onConnectionsChange({ type: 'profile', connection: current, profile: updated });
        if (signal.aborted) return;
      }
      onProfileUpdated?.({ connectionId: current.id, remote: current.remote, profile: updated });
      subpage = null;
    });
  }

  function navigate(next: typeof subpage): void {
    error = '';
    authPassword = '';
    authName = '';
    recoveryInput = '';
    inviteCodeInput = '';
    connectMode = 'login';
    profileName = activeConnection?.profile.name ?? '';
    profileAvatar = activeConnection?.profile.avatar ?? null;
    subpage = next;
  }

  function closeDialog(): void {
    closure = null;
    signingOut = false;
    removing = null;
    editing = null;
    sharing = false;
    error = '';
  }
</script>

<SettingsFlow title={detailTitle}
  busy={working} back={() => navigate(null)} {home} {detail} />

{#snippet home()}
  <section class="settings-section tr-collab-section tr-service-panel" aria-labelledby="tr-collab-service-heading">
    <header class="tr-collab-heading tr-settings-heading">
      <h3 id="tr-collab-service-heading" class="tr-collab-section-title">{page === 'account' ? $t('账户') : $t('服务')}</h3>
      {#if native && (page === 'services' || activeConnection)}
        <button type="button" class="tr-collab-btn tr-collab-btn-text tr-add-button" disabled={working}
          onclick={() => navigate('connect')}>
          <ProjectIcon icon="lucide:plus" />{connectTitle}
        </button>
      {/if}
    </header>
    {#if !native}
      <p class="tr-collab-note" role="status">{$t('连接与同步服务仅在桌面或移动应用中可用。')}</p>
    {:else}
      {#if page === 'account'}
        {@render account()}
      {:else}
        {@render services()}
      {/if}
      {#if !subpage && metadataFailed}{@render retryMetadata()}{/if}
    {/if}
  </section>
{/snippet}

{#snippet detail()}
  {#if subpage === 'profile'}
    <form class="tr-profile-form" onsubmit={handleSaveProfile}>
      <AvatarEditor kind="user" onError={message => error = message} name={profileName || activeConnection?.profile.name || '?'} bind:avatar={profileAvatar}
        disabled={working} bind:busy={readingAvatar} />
      <label class="tr-collab-field">
        <span>{$t('账户姓名')}</span>
        <input data-first-field type="text" bind:value={profileName} disabled={working} maxlength={64} />
      </label>
      <div class="tr-collab-actions">
        <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={working || !profileName.trim()}>
          {$t('保存资料')}
        </button>
      </div>
    </form>
  {:else if subpage === 'users'}
    {#if accountInfo?.owner && activeConnection}
      <ServiceUsers connection={activeConnection} {working} {runTask} bind:error {onSessionsRevoked} />
    {/if}
  {:else if subpage === 'password' && activeConnection}
    <AccountSecurity connection={activeConnection} {working} {runTask} bind:error onSaved={passwordSaved} />
  {:else if page === 'account'}
    {@render auth()}
    {#if metadataFailed}{@render retryMetadata()}{/if}
  {:else}
    <AddServiceForm {directory} {canScan} {working} {runTask} {error}
      onConnect={async (entry, invite) => {
        const signal = scope;
        await onUseService(entry, invite);
        if (!signal.aborted) navigate(null);
      }} />
  {/if}
{/snippet}

{#snippet retryMetadata()}
  <button type="button" class="tr-collab-btn" disabled={working}
    onclick={() => { error = ''; metadataRetry += 1; }}>{$t('重新读取服务信息')}</button>
{/snippet}

{#snippet auth()}
  <p class="tr-collab-note" style:overflow-wrap="anywhere">{$t('当前服务：{service}', { service: current.label })}</p>
  {#if canRegister && connectMode !== 'recover'}
    <div class="tr-collab-tabs" role="tablist" tabindex="-1" onkeydown={focusTab} aria-label={$t('添加账户')}>
      <button type="button" role="tab" class="tr-collab-tab" aria-selected={connectMode === 'login'}
        tabindex={connectMode === 'login' ? 0 : -1} disabled={working} onclick={() => switchMode('login')}>
        {$t('登录账号')}
      </button>
      <button type="button" role="tab" class="tr-collab-tab" aria-selected={connectMode === 'register'}
        tabindex={connectMode === 'register' ? 0 : -1} disabled={working} onclick={() => switchMode('register')}>
        {registration === 'invite' ? $t('受邀注册') : $t('注册账户')}
      </button>
    </div>
  {/if}
  <form class="tr-auth-form" onsubmit={handleAuth} autocomplete="off">
    {#if connectMode === 'register' && registration === 'invite'}
      <label class="tr-collab-field">
        <span>{$t('邀请码')}</span>
        <input type="text" disabled={working} bind:value={inviteCodeInput}
          placeholder={$t('输入服务所有者签发的邀请码')} autocomplete="off" autocapitalize="off" spellcheck={false} />
      </label>
    {/if}
    <div class="tr-auth-credentials">
      <label class="tr-collab-field">
        <span>{$t('账户姓名')}</span>
        <input type="text" data-first-field bind:value={authName} disabled={working} placeholder={$t('输入姓名')} autocomplete="off" />
      </label>
      <label class="tr-collab-field">
        {#if connectMode === 'recover'}
          <span>{$t('恢复码')}</span>
          <input type="password" bind:value={recoveryInput} disabled={working} autocomplete="off" />
        {:else}
          <span>{$t('密码')}</span>
          <input type="password" bind:value={authPassword} disabled={working}
            placeholder={connectMode === 'register' ? $t('至少 12 个字符') : ''} autocomplete="off" />
        {/if}
      </label>
    </div>
    {#if connectMode === 'recover'}
      <label class="tr-collab-field">
        <span>{$t('新密码')}</span>
        <input type="password" bind:value={authPassword} disabled={working}
          placeholder={$t('至少 12 个字符')} autocomplete="new-password" />
      </label>
    {/if}
    <div class="tr-collab-actions">
      {#if connectMode !== 'register'}
        <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={working}
          onclick={() => switchMode(connectMode === 'login' ? 'recover' : 'login')}>
          {connectMode === 'login' ? $t('忘记密码') : $t('返回登录')}
        </button>
      {/if}
      <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={working || (connectMode === 'register' && !canRegister)}>
        {connectMode === 'register' ? $t('注册并登录') : connectMode === 'recover' ? $t('重设密码') : $t('登录')}
      </button>
    </div>
  </form>
{/snippet}

{#snippet serviceAddress(url: string)}
  <div class="tr-service-address">
    <code class="tr-collab-secret-code">{url}</code>
    <button type="button" class="icon-button" disabled={working} onclick={() => copyText(url)}
      aria-label={$t('复制地址') + ' ' + url} title={$t('复制地址')}>
      <ProjectIcon icon="lucide:copy" />
    </button>
  </div>
{/snippet}

{#snippet services()}
  <div class="tr-collab-list tr-connections" role="list" aria-label={$t('服务')}>
    {#each directory.entries as item (item.id)}
      {@const active = directory.current === item.id}
      {@const local = item.id === LOCAL_CONNECTION_ID}
      <div class="tr-collab-row" class:tr-collab-row-active={active} role="listitem">
        <div class="tr-collab-row-main">
          <ProjectIcon icon={local ? 'lucide:monitor' : 'lucide:cloud'} />
          <div class="tr-collab-row-text">
            <strong title={item.label}>{item.label}</strong>
            {#if !local}<span title={item.url}>{item.url}</span>{/if}
          </div>
        </div>
        <div class="tr-collab-actions">
          {#if active}
            <span class="tr-current-service"><ProjectIcon icon="lucide:check" />{$t('当前使用')}</span>
          {:else}
            <button type="button" class="tr-collab-btn" disabled={working} onclick={() => void runTask(() => onUseService(item))}>
              {$t('切换')}
            </button>
          {/if}
          {#if !local || (desktop && serviceInfo?.running)}
            <button type="button" class="icon-button" disabled={working} aria-expanded={expandedService === item.id}
              aria-label={item.label + ' ' + $t('更多操作')} title={$t('更多操作')}
              onclick={() => expandedService = expandedService === item.id ? null : item.id}>
              <ProjectIcon icon="lucide:ellipsis" />
            </button>
          {/if}
        </div>
        {#if local && expandedService === item.id && desktop && serviceInfo?.running}
          <div class="tr-service-actions">
            {#each serviceInfo.urls as url}
              {@render serviceAddress(url)}
            {/each}
            {#if serviceInfo.certificate}
              {@const certificate = serviceInfo.certificate}
              <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={working}
                onclick={() => copyText(certificate)}>{$t('复制证书')}</button>
            {/if}
          </div>
        {:else if !local && expandedService === item.id}
          <div class="tr-service-actions">
            {@render serviceAddress(item.url)}
            {#if item.certificate}
              {@const certificate = item.certificate}
              <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={working}
                onclick={() => copyText(certificate)}>{$t('复制证书')}</button>
            {/if}
            {#if active && activeConnection && onRefresh}
              {@const connection = activeConnection}
              <button type="button" class="tr-collab-btn" disabled={working}
                onclick={() => void runTask(() => onRefresh!(connection))}>{$t('刷新主题')}</button>
            {/if}
            <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={working}
              onclick={() => { error = ''; editing = item; remark = item.label; }}>{$t('编辑备注')}</button>
            <button type="button" class="tr-collab-btn tr-collab-btn-text tr-collab-btn-danger" disabled={working}
              onclick={() => { error = ''; removing = item; }}>{$t('移除服务')}</button>
          </div>
        {/if}
      </div>
    {/each}
  </div>

  {#if desktop}
    <div class="tr-collab-row tr-service-setting">
      <ProjectIcon icon="lucide:network" />
      <div class="tr-collab-row-text">
        {$t('本机服务')}
        {#if initializing}
          <span>{$t('正在加载…')}</span>
        {:else if !serviceInfo}
          <span>{$t('状态未知')}</span>
        {/if}
      </div>
      <div class="tr-collab-actions">
        {#if serviceInfo}
          <div class="tr-service-modes" role="group" aria-label={$t('本机服务')}>
            {#each serviceModes as mode (mode.value)}
              <button type="button" class="tr-collab-btn" aria-pressed={serviceMode === mode.value}
                disabled={working} onclick={() => serviceMode !== mode.value && controlService(mode.value)}>
                {$t(mode.label)}
              </button>
            {/each}
          </div>
        {:else if !initializing}
          <button type="button" class="tr-collab-btn" disabled={working} onclick={() => {
            error = '';
            serviceQueryRetry += 1;
          }}>{$t('重试')}</button>
        {/if}
      </div>
    </div>
  {/if}

  {#if desktop || (accountInfo?.owner && registration)}
    <details class="tr-collab-details">
      <summary><ProjectIcon icon="lucide:user-plus" />{$t('注册')}</summary>
      {#if accountInfo?.owner && registration}
        <div class="tr-collab-row tr-service-setting">
          <div class="tr-collab-row-text">{$t('注册策略')}</div>
          <div class="tr-collab-actions">
            <div class="tr-service-modes" role="group" aria-label={$t('注册策略')}>
              {#each policies as policy (policy.value)}
                <button type="button" class="tr-collab-btn" aria-pressed={registration === policy.value}
                  disabled={working} onclick={() => changePolicy(policy.value)}>{$t(policy.label)}</button>
              {/each}
            </div>
          </div>
        </div>
      {/if}
      {#if desktop}
        {@const registrationDisabled = !activeConnection || working || agentRegistrationEnabled === undefined || !onSetAgentRegistration}
        <div class="tr-collab-row tr-service-setting">
          <label class="tr-collab-row-text" for="agent-auto-registration">{$t('允许 Agent 自动注册')}</label>
          <div class="settings-switch-control tr-collab-actions">
            <label class="settings-switch" class:settings-switch-disabled={registrationDisabled}>
              <input id="agent-auto-registration" type="checkbox" role="switch" checked={!!activeConnection && !!agentRegistrationEnabled}
                disabled={registrationDisabled} onchange={event => {
                  const enabled = event.currentTarget.checked;
                  event.currentTarget.checked = agentRegistrationEnabled ?? false;
                  if (onSetAgentRegistration) void runTask(() => onSetAgentRegistration(activeConnectionId, enabled));
                }} />
              <span class="settings-switch-track" aria-hidden="true"><span class="settings-switch-thumb"></span></span>
            </label>
          </div>
        </div>
      {/if}
    </details>
  {/if}

  {#if canInvite && activeConnection}
    {#key scope}
      <AccountCredentials connection={activeConnection} invites {shareUrls}
        certificate={embedded ? serviceInfo?.certificate : current.certificate} {working} {runTask}
        bind:error bind:credentials {beforeLeave} {removeSession} />
    {/key}
  {/if}

  {#if shareUrls.length}
    <div class="tr-collab-row tr-service-setting">
      <ProjectIcon icon="lucide:qr-code" />
      <div class="tr-collab-row-text">
        {$t('其他设备接入')}
        <span>{current.label}</span>
      </div>
      <button type="button" class="tr-collab-btn" disabled={working}
        onclick={() => { error = ''; sharing = true; }}>{$t('服务二维码')}</button>
    </div>
  {/if}

  {#if accountInfo?.owner && activeConnection}
    <button type="button" class="tr-agent-profile-link" disabled={working} onclick={() => navigate('users')}>
      <ProjectIcon icon="lucide:users" />{$t('用户管理')}
      <ProjectIcon icon="lucide:chevron-right" />
    </button>
  {/if}
{/snippet}

{#snippet account()}
  {#key scope}
    {#if activeConnection}
      <div class="tr-collab-row tr-current-account">
        <div class="tr-collab-row-main">
          <AccountAvatar name={activeConnection.profile.name} avatar={activeConnection.profile.avatar} />
          <div class="tr-collab-row-text">
            <strong>{activeConnection.profile.name}</strong>
            <span>{current.label}{activeConnection.kind === 'local' ? ' ' + $t('免登录') : ''}</span>
          </div>
        </div>
        <AccountMenu name={activeConnection.profile.name} {working}>
          {#snippet children(close)}
            {@const remoteAccount = activeConnection?.kind === 'remote'}
            {#if remoteAccount || accountInfo?.owner}
              <button type="button" role="menuitem"
                onclick={() => { close(); navigate('password'); }}>{passwordTitle}</button>
            {/if}
            <button type="button" role="menuitem"
              onclick={() => { close(); navigate('profile'); }}>{$t('编辑资料')}</button>
            {#if remoteAccount}
              <hr />
              <button type="button" role="menuitem" aria-haspopup="dialog"
                onclick={() => { close(); error = ''; signingOut = true; }}>{$t('退出登录')}</button>
              {#if accountInfo?.owner === false}
                <button type="button" role="menuitem" class="danger" aria-haspopup="dialog"
                  onclick={() => { close(); prepareClosure(); }}>{$t('注销账户')}</button>
              {/if}
            {/if}
          {/snippet}
        </AccountMenu>
      </div>
    {:else}
      {@render auth()}
    {/if}

    {#if otherAccounts.length}
      <div class="tr-account-list" role="list" aria-label={$t('切换账户')}>
        {#each otherAccounts as item (item.id)}
          <div class="tr-collab-row" role="listitem">
            <div class="tr-collab-row-main">
              <AccountAvatar name={item.profile.name} avatar={item.profile.avatar} size="sm" />
              <div class="tr-collab-row-text">
                <strong>{item.profile.name}</strong>
                {#if item.kind === 'local'}<span>{$t('免登录')}</span>{/if}
              </div>
            </div>
            <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={working}
              onclick={() => void runTask(() => onUseConnection(item))}>{$t('切换')}</button>
          </div>
        {/each}
      </div>
    {/if}

    {#if activeConnection}
      <AccountCredentials connection={activeConnection} {working} {runTask}
        bind:error bind:credentials {beforeLeave} {removeSession} />
    {/if}
  {/key}
{/snippet}

{#if recovery}
  <SecretDialog title={$t('恢复码')} token={recovery.code} close={() => recovery = null}
    description={recovery.recovered
      ? $t('密码已重设，请保存「{name}」的新恢复码，然后使用新密码登录。恢复码仅显示一次。', { name: recovery.name })
      : $t('「{name}」的恢复码仅显示一次，请妥善保存。', { name: recovery.name })} />
{:else if sharing && shareUrls.length}
  <ServiceQrDialog urls={shareUrls} certificate={embedded ? serviceInfo?.certificate : current.certificate} close={closeDialog} />
{:else if removing}
  {@const entry = removing}
  <ActionDialog title={$t('移除服务')} busy={working} {error} close={closeDialog}
    confirm={$t('确认移除')} onConfirm={() => void runTask(async signal => {
      await onRemoveService(entry);
      if (!signal.aborted) closeDialog();
    })}>
    <p>{$t('移除「{service}」将清除此设备上该服务的所有登录会话。', { service: entry.label })}</p>
  </ActionDialog>
{:else if editing}
  {@const entry = editing}
  <ActionDialog title={$t('编辑备注')} busy={working} {error} close={closeDialog}>
    <form class="tr-auth-form" onsubmit={event => {
      event.preventDefault();
      void runTask(async signal => {
        await onRenameService(entry, remark.trim() || serviceDisplayLabel(entry.url));
        if (!signal.aborted) closeDialog();
      });
    }}>
      <label class="tr-collab-field">
        <span>{entry.url}</span>
        <input type="text" data-first-field bind:value={remark} disabled={working} aria-label={$t('备注（可选）')} />
      </label>
      <div class="tr-dialog-actions">
        <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={working}>{$t('保存')}</button>
      </div>
    </form>
  </ActionDialog>
{:else if closure && activeConnection?.remote && accountInfo?.owner === false}
  {@const connection = activeConnection}
  {@const remote = activeConnection.remote}
  {@const name = connection.profile.name}
  {@const version = closure.version}
  {@const privateCount = closure.topics.length - sharedTopics.length}
  <ActionDialog title={$t('注销账户')} busy={working} {error} close={closeDialog}
    confirm={$t('确认注销')} confirmDisabled={closureName !== name || sharedTopics.some(topic => !selections[topic.id])}
    onConfirm={() => void runTask(async signal => {
      await closeAccount(remote, version, selections);
      if (!signal.aborted) await removeSession(connection, signal);
    })}>
    <p>{$t('将永久注销「{service}」的账户「{name}」，所有设备都会退出。此操作无法撤销。', { service: current.label, name })}</p>
    <div class="tr-closure-fields">
      {#if privateCount}
        <details>
          <summary>{$t('将删除 {count} 个私有主题', { count: privateCount })}</summary>
          {#each closure.topics as topic (topic.id)}
            {#if !topic.members.length}<div>{topic.name}</div>{/if}
          {/each}
        </details>
      {/if}
      {#if sharedTopics.length}
        <strong>{$t('处理 {count} 个共享主题', { count: sharedTopics.length })}</strong>
        {#each sharedTopics as topic, index (topic.id)}
          <label class="tr-collab-field">
            <span>{topic.name}</span>
            <select disabled={working} data-first-field={index === 0 || undefined} bind:value={selections[topic.id]}>
              <option value="" disabled>{$t('选择移交对象或删除')}</option>
              {#each topic.members as member (member.id)}
                {#if !member.disabled}
                  <option value={member.id}>{$t('移交给「{name}」', { name: member.name })}</option>
                {/if}
              {/each}
              <option value="delete">{$t('删除主题')}</option>
            </select>
          </label>
        {/each}
      {/if}
      <label class="tr-collab-field">
        <span>{$t('输入账户姓名以确认注销')}</span>
        <input data-first-field autocomplete="off" disabled={working} bind:value={closureName} />
      </label>
    </div>
  </ActionDialog>
{:else if signingOut && activeConnection?.remote}
  {@const connection = activeConnection}
  <ActionDialog title={$t('退出登录')} busy={working} {error} close={closeDialog}
    confirm={$t('确认退出')} onConfirm={() => handleLogoutConnection(connection)}>
    <p>{$t('退出后，需要重新登录才能在此设备使用「{service}」的账户「{name}」。', { service: current.label, name: connection.profile.name })}</p>
  </ActionDialog>
{:else if error}
  <Toast message={error} close={() => error = ''} />
{/if}
