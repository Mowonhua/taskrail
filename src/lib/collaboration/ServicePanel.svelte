<script lang="ts">
  import { getAbortSignal } from 'svelte';
  import ProjectIcon from '../ProjectIcon.svelte';
  import QRCode from 'qrcode';
  import { invoke, isTauri } from '@tauri-apps/api/core';
  import { clipboard } from '../clipboard';
  import { errorMessage } from '../errors';
  import { locale, t } from '../i18n';
  import SettingsFlow from './SettingsFlow.svelte';
  import ActionDialog from './ActionDialog.svelte';
  import AvatarEditor from './AvatarEditor.svelte';
  import { isTopicError } from '../topics/errors';
  import AccountAvatar from './AccountAvatar.svelte';
  import './collaboration.css';
  import {
    createInvite,
    createPairingCode,
    fetchProfile,
    getTopicServiceInfo,
    listCredentials,
    loginAccount,
    logoutSession,
    pairDevice,
    registerAccount,
    revokeCredential,
    startTopicService,
    stopTopicService,
    updateProfile,
    type Credential,
    type CredentialInfo,
    type Profile,
    type RemoteService,
    type ServiceInfo,
    type SignedIn,
  } from './client';
  import {
    createLocalConnection,
    createRemoteConnection,
    decodePairingPayload,
    encodePairingPayload,
    filterLanUrls,
    formatCredentialExpiry,
    LOCAL_CONNECTION_ID,
    normalizeServiceUrl,
    removeConnection,
    upsertConnection,
    validateCertificate,
    type ServiceConnection,
  } from './connections';

  export interface Props {
    native?: boolean;
    desktop?: boolean;
    canScan?: boolean;
    /** 上层托管的多条远端连接（仅驻内存）。 */
    connections?: ServiceConnection[];
    /** 当前选中的连接标识，'local' 表示本机内嵌服务。 */
    activeConnectionId?: string;
    /** 上层可选传入的本机资料；省略时在原生环境自动查询。 */
    localProfile?: Profile | null;
    onRefresh?: (connection: ServiceConnection) => Promise<void>;
    page?: 'account' | 'services';
    beforeLeave?: (connection: ServiceConnection) => Promise<void>;
    onSelectConnection?: (connection: ServiceConnection) => void;
    onSignedIn?: (event: { connection: ServiceConnection; signedIn: SignedIn }) => void;
    onProfileUpdated?: (event: { connectionId: string; remote: RemoteService | null; profile: Profile }) => void;
    onDisconnect?: (event: { connectionId: string; remote: RemoteService; profile: Profile }) => void;
    onLogout?: (event: { connectionId: string; remote: RemoteService; profile: Profile }) => void;
    onConnectionsChange?: (connections: ServiceConnection[]) => void;
  }

  function defaultDesktop(isNative: boolean): boolean {
    if (!isNative) return false;
    return typeof navigator === 'undefined' || !/Android/i.test(navigator.userAgent);
  }

  let {
    native: enabled = true,
    desktop = defaultDesktop(enabled),
    canScan = enabled && !desktop,
    connections = $bindable<ServiceConnection[]>([]),
    activeConnectionId = $bindable<string>(LOCAL_CONNECTION_ID),
    localProfile = undefined,
    onRefresh,
    page = 'services',
    beforeLeave,
    onSelectConnection,
    onSignedIn,
    onProfileUpdated,
    onDisconnect,
    onLogout,
    onConnectionsChange,
  }: Props = $props();

  const native = $derived(enabled && isTauri());
  const QR_OPTIONS = { width: 1200, margin: 4, errorCorrectionLevel: 'L' as const };

  let loadedLocalProfile = $state<Profile | null>(null);
  let serviceInfo = $state<ServiceInfo | null>(null);
  let saving = $state(false);
  let readingAvatar = $state(false);
  const working = $derived(saving || readingAvatar);
  let error = $state('');
  let status = $state('');

  let pairing = $state<{ credential: Credential; url: string; text: string; qr: string } | null>(null);
  let pairingZoom = $state(false);
  let copiedPairing = $state(false);

  let subpage = $state<'connect' | 'profile' | null>(null);
  let signingOut = $state(false);
  let revoking = $state<CredentialInfo | null>(null);
  const connectTitle = $derived(page === 'account' ? $t('添加账户') : $t('配对设备'));
  let expandedService = $state<string | null>(null);
  let connectMode = $state<'login' | 'register'>('login');
  let pairInput = $state('');
  let serviceUrl = $state('');
  let serviceCertificate = $state('');
  let authName = $state('');
  let authPassword = $state('');
  let inviteCodeInput = $state('');

  let profileName = $state('');
  let profileAvatar = $state<string | null>(null);

  let issuedInvite = $state<Credential | null>(null);
  let copiedInvite = $state(false);
  let credentials = $state<CredentialInfo[]>([]);
  let scope = $state.raw<AbortSignal>(AbortSignal.abort());
  let initializing = $state(false);
  const localConnection = $derived(native && loadedLocalProfile
    ? createLocalConnection(loadedLocalProfile, $t('本机内嵌')) : null);
  const remotes = $derived(connections.filter(item => item.kind === 'remote'));
  const allConnections = $derived(localConnection ? [localConnection, ...remotes] : remotes);
  const otherAccounts = $derived(allConnections.filter(item => item.id !== activeConnectionId));
  const activeConnection = $derived(native ? allConnections.find(item => item.id === activeConnectionId) : null);
  const activeToken = $derived(activeConnection?.remote?.token);
  const lanUrls = $derived(serviceInfo?.running && serviceInfo.lan ? filterLanUrls(serviceInfo.urls) : []);
  const pairingTarget = $derived.by(() => {
    if (activeConnection?.kind === 'remote') return activeConnection.remote;
    if (!lanUrls.length || !serviceInfo?.certificate) return null;
    return { url: lanUrls[0], certificate: serviceInfo.certificate };
  });

  $effect(() => {
    const signal = getAbortSignal();
    loadedLocalProfile = null;
    if (!native) return;
    if (localProfile) {
      loadedLocalProfile = localProfile;
      return;
    }
    void fetchProfile(null).then(profile => {
      if (!signal.aborted) loadedLocalProfile = profile;
    }).catch(cause => {
      if (!signal.aborted) error = errorMessage(cause);
    });
  });

  $effect(() => {
    const signal = getAbortSignal();
    serviceInfo = null;
    if (!native || !desktop || page !== 'services') return;
    initializing = true;
    void getTopicServiceInfo().then(info => {
      if (!signal.aborted) serviceInfo = info;
    }).catch(cause => {
      if (!signal.aborted) error = errorMessage(cause);
    }).finally(() => {
      if (!signal.aborted) initializing = false;
    });
  });

  $effect(() => {
    profileName = activeConnection?.profile.name ?? '';
    profileAvatar = activeConnection?.profile.avatar ?? null;
  });

  $effect(() => {
    void native;
    void activeConnectionId;
    void activeToken;
    void page;
    scope = getAbortSignal();
    readingAvatar = false;
    saving = false;
    pairing = null;
    pairingZoom = false;
    issuedInvite = null;
    credentials = [];
    subpage = null;
    signingOut = false;
    revoking = null;
    expandedService = null;
    clearInputs();
    clearFeedback();
  });

  function clearInputs(): void {
    pairInput = '';
    authPassword = '';
    inviteCodeInput = '';
    authName = '';
    serviceUrl = '';
    serviceCertificate = '';
  }

  function clearFeedback(): void {
    error = '';
    status = '';
  }

  async function runTask(action: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (working || !native) return;
    const signal = scope;
    saving = true;
    clearFeedback();
    try {
      await action(signal);
    } catch (cause) {
      if (!signal.aborted) error = errorMessage(cause);
    } finally {
      if (!signal.aborted) saving = false;
    }
  }

  function selectConnection(connection: ServiceConnection): void {
    clearFeedback();
    activeConnectionId = connection.id;
    onSelectConnection?.(connection);
  }

  async function applySignedIn(remote: RemoteService, signedIn: SignedIn, signal: AbortSignal): Promise<void> {
    const next = createRemoteConnection(remote, signedIn);
    const previous = connections.find(item => item.id === next.id);
    if (previous && beforeLeave) await beforeLeave(previous);
    if (signal.aborted) return;
    clearInputs();
    subpage = null;
    const updated = upsertConnection(connections, next);
    connections = updated;
    activeConnectionId = next.id;
    onConnectionsChange?.(updated);
    onSignedIn?.({ connection: next, signedIn });
    onSelectConnection?.(next);
  }

  function removeRemoteConnection(
    connection: ServiceConnection,
    kind: 'disconnect' | 'logout',
  ): void {
    if (!connection.remote) return;
    if (expandedService === connection.id) expandedService = null;
    const updated = removeConnection(connections, connection.id);
    connections = updated;
    onConnectionsChange?.(updated);
    if (kind === 'logout') {
      onLogout?.({ connectionId: connection.id, remote: connection.remote, profile: connection.profile });
    } else {
      onDisconnect?.({ connectionId: connection.id, remote: connection.remote, profile: connection.profile });
    }
    if (activeConnectionId === connection.id) {
      activeConnectionId = LOCAL_CONNECTION_ID;
      if (localConnection) onSelectConnection?.(localConnection);
    }
  }

  function controlService(mode: 'local' | 'lan' | 'stop' | 'refresh'): void {
    void runTask(async signal => {
      if (mode === 'refresh') serviceInfo = await getTopicServiceInfo();
      else if (mode === 'stop') serviceInfo = await stopTopicService();
      else serviceInfo = await startTopicService(mode === 'lan');
      if (!serviceInfo.running && expandedService === LOCAL_CONNECTION_ID) expandedService = null;
      if (!signal.aborted && activeConnection?.kind === 'local') {
        pairing = null;
        pairingZoom = false;
      }
    });
  }

  function copyConnectionInfo(value: string): void {
    void runTask(async signal => {
      await clipboard.writeText(value);
      if (!signal.aborted) status = $t('已复制');
    });
  }

  function generatePairingQr(nextUrl?: string): void {
    const target = pairingTarget;
    const current = activeConnection;
    if (!target || !current) return;
    void runTask(async signal => {
      const url = nextUrl ?? target.url;
      const credential = nextUrl && pairing ? pairing.credential : await createPairingCode(current.remote);
      if (signal.aborted) return;
      const text = encodePairingPayload({ url, certificate: target.certificate, code: credential.token });
      const qr = await QRCode.toDataURL(text, QR_OPTIONS);
      if (signal.aborted) return;
      pairing = { credential, url, text, qr };
      copiedPairing = false;
    });
  }

  function copyPairingText(): void {
    if (!pairing) return;
    const { text } = pairing;
    void runTask(async signal => {
      await clipboard.writeText(text);
      if (!signal.aborted) copiedPairing = true;
    });
  }

  function handlePair(scan: boolean): void {
    void runTask(async signal => {
      if (canScan) await invoke('plugin:taskrail-mobile|prepare');
      if (signal.aborted) return;
      const raw = scan ? (await invoke<{ content: string | null }>('plugin:taskrail-mobile|scan')).content : pairInput;
      if (!raw || signal.aborted) return;
      const { code, ...target } = decodePairingPayload(raw);
      const signedIn = await pairDevice(code, target);
      if (!signal.aborted) await applySignedIn(target, signedIn, signal);
    });
  }

  function focusConnectionTab(event: KeyboardEvent) {
    const group = event.currentTarget as HTMLElement;
    const tabs = [...group.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const index = tabs.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    let next: number;
    switch (event.key) {
      case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
      case 'ArrowRight': next = (index + 1) % tabs.length; break;
      case 'Home': next = 0; break;
      case 'End': next = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    tabs[next].focus();
  }

  function switchMode(mode: typeof connectMode): void {
    if (mode === connectMode) return;
    connectMode = mode;
    clearInputs();
    clearFeedback();
  }

  function handleAuth(event: SubmitEvent): void {
    event.preventDefault();
    void runTask(async signal => {
      const target = { url: normalizeServiceUrl(serviceUrl), certificate: validateCertificate(serviceCertificate) };
      const name = authName.trim();
      const password = authPassword;
      const invite = inviteCodeInput.trim();
      const register = connectMode === 'register';
      if (register && !invite) throw new Error($t('请填写服务地址、邀请码、姓名与密码。'));
      if (!name) throw new Error($t('请输入有效的账户姓名。'));
      if (!password) throw new Error($t('服务地址与密码均不能为空。'));
      const length = Array.from(password).length;
      if (register && (length < 12 || length > 128)) throw new Error($t('密码须为 12 至 128 字符。'));
      authPassword = '';
      const signedIn = register
        ? await registerAccount({ invite, name, password }, target)
        : await loginAccount({ name, password }, target);
      if (!signal.aborted) await applySignedIn(target, signedIn, signal);
    });
  }

  function handleDisconnect(connection: ServiceConnection): void {
    const prepare = beforeLeave;
    if (!prepare) {
      removeRemoteConnection(connection, 'disconnect');
      return;
    }
    void runTask(async signal => {
      await prepare(connection);
      if (!signal.aborted) removeRemoteConnection(connection, 'disconnect');
    });
  }

  function handleLogoutConnection(connection: ServiceConnection): void {
    const target = connection.remote;
    if (!target) return;
    void runTask(async signal => {
      try {
        await beforeLeave?.(connection);
        if (signal.aborted) return;
        await logoutSession(target);
      } catch (cause) {
        if (!isTopicError(cause) || cause.code !== 'UNAUTHORIZED') throw cause;
      }
      if (!signal.aborted) removeRemoteConnection(connection, 'logout');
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
      if (current.kind === 'local') {
        loadedLocalProfile = updated;
      } else {
        const nextList = connections.map(item => (item.id === current.id ? { ...item, profile: updated } : item));
        connections = nextList;
        onConnectionsChange?.(nextList);
      }
      onProfileUpdated?.({ connectionId: current.id, remote: current.remote, profile: updated });
      subpage = null;
      status = $t('资料已更新');
    });
  }

  async function loadCredentialsForActive(signal: AbortSignal): Promise<void> {
    const current = activeConnection;
    if (!current) return;
    const list = await listCredentials(current.remote);
    if (signal.aborted) return;
    credentials = list;
    if (issuedInvite && !list.some(item => item.id === issuedInvite?.id)) issuedInvite = null;
  }

  function navigate(next: typeof subpage): void {
    clearFeedback();
    clearInputs();
    connectMode = 'login';
    profileName = activeConnection?.profile.name ?? '';
    profileAvatar = activeConnection?.profile.avatar ?? null;
    subpage = next;
  }

  function closeDialog(): void {
    if (pairingZoom) {
      pairingZoom = false;
      return;
    }
    signingOut = false;
    revoking = null;
    pairing = null;
    clearFeedback();
  }

  function handleToggleCredentials(event: Event, invites: boolean): void {
    if ((event.currentTarget as HTMLDetailsElement).open) void runTask(loadCredentialsForActive);
    else if (invites) issuedInvite = null;
  }

  function handleIssueInvite(): void {
    const current = activeConnection;
    if (!current) return;
    void runTask(async signal => {
      const result = await createInvite(current.remote);
      if (signal.aborted) return;
      issuedInvite = result;
      copiedInvite = false;
      await loadCredentialsForActive(signal);
    });
  }

  function copyInviteToken(): void {
    const token = issuedInvite?.token;
    if (!token) return;
    void runTask(async signal => {
      await clipboard.writeText(token);
      if (!signal.aborted) copiedInvite = true;
    });
  }

  function handleRevokeCredential(item: CredentialInfo): void {
    const current = activeConnection;
    if (!current) return;
    void runTask(async signal => {
      if (current.kind === 'remote' && item.id === current.sessionId) {
        await beforeLeave?.(current);
        if (signal.aborted) return;
      }
      await revokeCredential(item.id, current.remote);
      if (signal.aborted) return;
      if (current.kind === 'remote' && item.id === current.sessionId) {
        removeRemoteConnection(current, 'logout');
        return;
      }
      revoking = null;
      if (issuedInvite?.id === item.id) issuedInvite = null;
      await loadCredentialsForActive(signal);
    });
  }

  function credentialPurposeLabel(purpose: string): string {
    if (purpose === 'session') return $t('设备会话');
    if (purpose === 'pair') return $t('配对码');
    if (purpose === 'invite') return $t('邀请凭证');
    return purpose;
  }
</script>

<SettingsFlow title={subpage === 'profile' ? $t('编辑资料') : subpage === 'connect' ? connectTitle : ''}
  busy={working} {error} back={() => navigate(null)} {home} {detail} />

{#snippet home()}
  <section class="settings-section tr-collab-section tr-service-panel" aria-labelledby="tr-collab-service-heading">
    <header class="tr-collab-heading tr-settings-heading">
      <h3 id="tr-collab-service-heading" class="tr-collab-section-title">{page === 'account' ? $t('账户') : $t('服务')}</h3>
      {#if native}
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
      {#if status}
        <p class="tr-collab-status" role="status">{status}</p>
      {/if}
      {#if error && !subpage && !signingOut && !revoking && !pairing}
        <p class="tr-collab-error" role="alert">{error}</p>
      {/if}
    {/if}
  </section>
{/snippet}

{#snippet detail()}
  {#if subpage === 'profile'}
    <form class="tr-collab-details-body" onsubmit={handleSaveProfile}>
      <AvatarEditor name={profileName || activeConnection?.profile.name || '?'} bind:avatar={profileAvatar}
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
  {:else}
    <p class="tr-collab-note">{$t('连接远端不会自动上传本机主题。')}</p>
    {#if page === 'account'}
      <div class="tr-collab-tabs" role="tablist" tabindex="-1" onkeydown={focusConnectionTab} aria-label={$t('添加账户')}>
        <button
          type="button"
          role="tab"
          class="tr-collab-tab"
          aria-selected={connectMode === 'login'}
          tabindex={connectMode === 'login' ? 0 : -1}
          disabled={working}
          onclick={() => switchMode('login')}
        >
          {$t('登录账号')}
        </button>
        <button
          type="button"
          role="tab"
          class="tr-collab-tab"
          aria-selected={connectMode === 'register'}
          tabindex={connectMode === 'register' ? 0 : -1}
          disabled={working}
          onclick={() => switchMode('register')}
        >
          {$t('受邀注册')}
        </button>
      </div>
      <form class="tr-collab-details-body" onsubmit={handleAuth} autocomplete="off">
        <label class="tr-collab-field">
          <span>{$t('服务地址')}</span>
          <input
            type="url" data-first-field
            disabled={working}
            bind:value={serviceUrl}
            oninput={() => { authPassword = ''; inviteCodeInput = ''; serviceCertificate = ''; }}
            placeholder={$t('例如 https://192.168.1.10:8443')}
            autocomplete="url"
            autocapitalize="off"
            spellcheck={false}
          />
        </label>
        <details class="tr-auth-certificate">
          <summary>{$t('自签名证书（可选）')}</summary>
          <input
            type="text"
            aria-label={$t('自签名证书（可选）')}
            disabled={working}
            bind:value={serviceCertificate}
            oninput={() => { authPassword = ''; inviteCodeInput = ''; }}
            placeholder={$t('粘贴 Base64 DER 证书')}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
          />
        </details>
        {#if connectMode === 'register'}
          <label class="tr-collab-field">
            <span>{$t('邀请码')}</span>
            <input
              type="text"
              disabled={working}
              bind:value={inviteCodeInput}
              placeholder={$t('输入服务所有者签发的邀请码')}
              autocomplete="off"
              autocapitalize="off"
              spellcheck={false}
            />
          </label>
        {/if}
        <label class="tr-collab-field">
          <span>{$t('账户姓名')}</span>
          <input type="text" bind:value={authName} disabled={working} placeholder={$t('输入姓名')} autocomplete="off" />
        </label>
        <label class="tr-collab-field">
          <span>{$t('密码')}</span>
          <input
            type="password"
            bind:value={authPassword}
            disabled={working}
            placeholder={connectMode === 'register' ? $t('至少 12 个字符') : ''}
            autocomplete="off"
          />
        </label>
        <div class="tr-collab-actions">
          <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={working}>
            {connectMode === 'register' ? $t('注册并登录') : $t('登录')}
          </button>
        </div>
      </form>
    {:else}
      {#if canScan}
        <button type="button" class="tr-collab-btn tr-collab-btn-primary tr-scan" data-first-field disabled={working}
          onclick={() => handlePair(true)}>
          <ProjectIcon icon="lucide:scan-line" />{$t('扫描二维码')}
        </button>
      {/if}
      <label class="tr-collab-field">
        <span>{$t('配对信息')}</span>
        <textarea
          disabled={working}
          bind:value={pairInput}
          placeholder={$t('粘贴配对信息 JSON')}
          autocapitalize="off"
          spellcheck={false}
        ></textarea>
      </label>
      <div class="tr-collab-actions">
        <button type="button" class="tr-collab-btn" class:tr-collab-btn-primary={!canScan}
          disabled={working || !pairInput.trim()} onclick={() => handlePair(false)}>
          {$t('连接')}
        </button>
      </div>
    {/if}
  {/if}
{/snippet}

{#snippet serviceAddress(url: string)}
  <div class="tr-service-address">
    <code class="tr-collab-secret-code">{url}</code>
    <button type="button" class="icon-button" disabled={working} onclick={() => copyConnectionInfo(url)}
      aria-label={$t('复制地址') + ' ' + url} title={$t('复制地址')}>
      <ProjectIcon icon="lucide:copy" />
    </button>
  </div>
{/snippet}

{#snippet services()}
  <div class="tr-collab-list tr-connections" role="list" aria-label={$t('服务')}>
    {#each allConnections as item (item.id)}
      {@const active = activeConnection?.id === item.id}
      <div class="tr-collab-row" class:tr-collab-row-active={active} role="listitem">
        <div class="tr-collab-row-main">
          <ProjectIcon icon={item.kind === 'local' ? 'lucide:monitor' : 'lucide:cloud'} />
          <div class="tr-collab-row-text">
            <strong title={item.label}>{item.label}</strong>
            <span>{item.profile.name}{item.kind === 'local' ? ` ${$t('免登录')}` : ''}</span>
          </div>
        </div>
        <div class="tr-collab-actions">
          {#if active}
            <span class="tr-current-service"><ProjectIcon icon="lucide:check" />{$t('当前使用')}</span>
          {:else}
            <button type="button" class="tr-collab-btn" disabled={working} onclick={() => selectConnection(item)}>
              {$t('切换')}
            </button>
          {/if}
          {#if item.kind === 'remote' || (desktop && serviceInfo?.running)}
            <button type="button" class="icon-button" disabled={working} aria-expanded={expandedService === item.id}
              aria-label={item.label + ' ' + $t('更多操作')} title={$t('更多操作')}
              onclick={() => expandedService = expandedService === item.id ? null : item.id}>
              <ProjectIcon icon="lucide:ellipsis" />
            </button>
          {/if}
        </div>
        {#if item.kind === 'local' && expandedService === item.id && desktop && serviceInfo?.running}
          <div class="tr-service-actions">
            {#each serviceInfo.urls as url}
              {@render serviceAddress(url)}
            {/each}
            {#if serviceInfo.certificate}
              {@const certificate = serviceInfo.certificate}
              <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={working}
                onclick={() => copyConnectionInfo(certificate)}>{$t('复制证书')}</button>
            {/if}
          </div>
        {:else if item.kind === 'remote' && expandedService === item.id}
          <div class="tr-service-actions">
            {@render serviceAddress(item.remote.url)}
            {#if item.remote.certificate}
              {@const certificate = item.remote.certificate}
              <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={working}
                onclick={() => copyConnectionInfo(certificate)}>{$t('复制证书')}</button>
            {/if}
            {#if onRefresh}
              <button type="button" class="tr-collab-btn" disabled={working}
                onclick={() => void runTask(() => onRefresh!(item))}>{$t('刷新主题')}</button>
            {/if}
            <button
              type="button"
              class="tr-collab-btn tr-collab-btn-text"
              disabled={working}
              onclick={() => handleDisconnect(item)}
            >
              {$t('断开')}
            </button>
          </div>
        {/if}
      </div>
    {/each}
  </div>

  {#if desktop}
    <div class="tr-collab-row tr-service-setting">
      <ProjectIcon icon="lucide:network" />
      <div class="tr-collab-row-text">
        <strong>{$t('局域网服务')}</strong>
        <span>
          {#if initializing}
            {$t('正在加载…')}
          {:else if !serviceInfo}
            {$t('状态未知')}
          {:else if serviceInfo.lan}
            {$t('已开启')}
          {:else if serviceInfo.running}
            {$t('仅本机')}
          {:else}
            {$t('已停用')}
          {/if}
        </span>
      </div>
      <div class="tr-collab-actions">
        {#if serviceInfo}
          <button type="button" class="tr-collab-btn" disabled={working} onclick={() => controlService(serviceInfo?.lan ? 'local' : 'lan')}>
            {serviceInfo.lan ? $t('关闭局域网') : $t('开启局域网')}
          </button>
        {/if}
        {#if serviceInfo?.running}
          <button type="button" class="tr-collab-btn" disabled={working} onclick={() => controlService('stop')}>
            {$t('停用')}
          </button>
        {:else if serviceInfo}
          <button type="button" class="tr-collab-btn" disabled={working} onclick={() => controlService('local')}>
            {$t('仅本机')}
          </button>
        {/if}
        <button type="button" class="icon-button" disabled={working || initializing} onclick={() => controlService('refresh')}
          aria-label={$t('刷新状态')} title={$t('刷新状态')}>
          <ProjectIcon icon="lucide:refresh-cw" />
        </button>
      </div>
    </div>
  {/if}

  {#if activeConnection && pairingTarget}
    <div class="tr-collab-row tr-service-setting">
      <ProjectIcon icon="lucide:qr-code" />
      <div class="tr-collab-row-text">
        <strong>{$t('其他设备接入')}</strong>
        <span>{$t('当前服务：{service}', { service: activeConnection?.label ?? '' })}</span>
      </div>
      <div class="tr-collab-actions">
        <button type="button" class="tr-collab-btn" disabled={working} onclick={() => generatePairingQr()}>
          {$t('生成配对二维码')}
        </button>
      </div>
    </div>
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
            <span>{activeConnection.label}{activeConnection.kind === 'local' ? ' ' + $t('免登录') : ''}</span>
          </div>
        </div>
        <button type="button" class="tr-collab-btn" disabled={working}
          onclick={() => navigate('profile')}>{$t('编辑资料')}</button>
      </div>
    {/if}

    {#if otherAccounts.length}
      <div class="tr-account-list" role="list" aria-label={$t('切换账户')}>
        {#each otherAccounts as item (item.id)}
          <div class="tr-collab-row" role="listitem">
            <div class="tr-collab-row-main">
              <AccountAvatar name={item.profile.name} avatar={item.profile.avatar} size="sm" />
              <div class="tr-collab-row-text">
                <strong>{item.profile.name}</strong>
                <span>{item.label}</span>
              </div>
            </div>
            <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={working}
              onclick={() => selectConnection(item)}>{$t('切换')}</button>
          </div>
        {/each}
      </div>
    {/if}

    {#if activeConnection}
      {@render credentialSection(activeConnection, false)}
      {@render credentialSection(activeConnection, true)}
      {#if activeConnection.kind === 'remote'}
        <button type="button" class="tr-collab-btn tr-collab-btn-text tr-collab-btn-danger tr-sign-out"
          disabled={working} onclick={() => { clearFeedback(); signingOut = true; }}>{$t('退出登录')}</button>
      {/if}
    {/if}
  {/key}
{/snippet}

{#snippet credentialSection(current: ServiceConnection, invites: boolean)}
  {@const items = credentials.filter(item => (item.purpose === 'invite') === invites)}
  <details class="tr-collab-details" ontoggle={event => handleToggleCredentials(event, invites)}>
    <summary>
      <ProjectIcon icon={invites ? 'lucide:ticket' : 'lucide:monitor-smartphone'} />
      {invites ? $t('邀请码') : $t('设备会话')}
    </summary>
    <div class="tr-collab-details-body">
      <div class="tr-collab-actions">
        {#if invites}
          <button type="button" class="tr-collab-btn" disabled={working} onclick={() => handleIssueInvite()}>
            {$t('签发邀请码')}
          </button>
        {/if}
        <button
          type="button"
          class="tr-collab-btn tr-collab-btn-text"
          disabled={working}
          onclick={() => void runTask(loadCredentialsForActive)}
        >
          {$t('刷新列表')}
        </button>
      </div>
      {#if invites && issuedInvite}
        <div class="tr-collab-secret-box" role="status">
          <p class="tr-collab-note">{$t('一次性邀请码（24 小时内有效）')}</p>
          <code class="tr-collab-secret-code">{issuedInvite.token}</code>
          <div class="tr-collab-actions">
            <button type="button" class="tr-collab-btn" disabled={working} onclick={() => copyInviteToken()}>
              {copiedInvite ? $t('已复制') : $t('复制邀请码')}
            </button>
            <button type="button" class="tr-collab-btn tr-collab-btn-text" onclick={() => (issuedInvite = null)}>
              {$t('收起')}
            </button>
          </div>
        </div>
      {/if}
      {#if items.length === 0}
        <p class="tr-collab-note">{invites ? $t('暂无有效邀请码') : $t('暂无有效会话')}</p>
      {:else}
        <div class="tr-collab-list">
          {#each items as item (item.id)}
            {@const isCurrent = current.kind === 'remote' && current.sessionId === item.id}
            <div class="tr-collab-row">
              <div class="tr-collab-row-text">
                <strong>
                  {isCurrent ? $t('当前设备') : credentialPurposeLabel(item.purpose)}
                </strong>
                <span>
                  {item.id.slice(0, 8)}
                  {#if item.expires}
                    {' '}{$t('有效期至 {time}', { time: formatCredentialExpiry(item.expires, $locale) })}
                  {/if}
                </span>
              </div>
              <div class="tr-collab-actions">
                <button
                  type="button"
                  class="tr-collab-btn tr-collab-btn-text tr-collab-btn-danger"
                  disabled={working}
                  onclick={() => { clearFeedback(); revoking = item; }}
                >
                  {$t('撤销凭证')}
                </button>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </details>
{/snippet}

{#if pairing}
  <ActionDialog title={$t('配对二维码')} busy={working} {error} close={closeDialog}>
    <div class="tr-collab-qr-block">
      <button
        type="button"
        class="tr-collab-qr-button"
        aria-label={$t('放大配对二维码')}
        title={$t('点击放大')}
        onclick={() => (pairingZoom = true)}
      >
        <img class="tr-collab-qr-img" src={pairing.qr} alt={$t('配对二维码')} />
      </button>
      <div class="tr-collab-qr-meta">
        <p class="tr-collab-note">{$t('有效期至 {time}', { time: formatCredentialExpiry(pairing.credential.expires, $locale) })}</p>
        {#if activeConnection?.kind === 'local' && lanUrls.length > 1}
          <label class="tr-collab-field">
            <span>{$t('配对地址')}</span>
            <select
              value={pairing.url}
              disabled={working}
              onchange={event => generatePairingQr(event.currentTarget.value)}
            >
              {#each lanUrls as endpoint (endpoint)}
                <option value={endpoint}>{endpoint}</option>
              {/each}
            </select>
          </label>
        {:else if pairing.url}
          <p class="tr-collab-note">{pairing.url}</p>
        {/if}
        <div class="tr-collab-actions">
          <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={working} onclick={() => generatePairingQr()}>{$t('刷新二维码')}</button>
          <button type="button" class="tr-collab-btn tr-collab-btn-primary" disabled={working} onclick={copyPairingText}>
            {copiedPairing ? $t('已复制') : $t('复制配对信息')}
          </button>
        </div>
      </div>
    </div>
    {#if pairingZoom}
      <button type="button" class="tr-collab-qr-zoom" aria-label={$t('关闭放大的配对二维码')} onclick={closeDialog}>
        <img src={pairing.qr} alt={$t('配对二维码')} />
      </button>
    {/if}
  </ActionDialog>
{:else if signingOut && activeConnection?.remote}
  {@const current = activeConnection}
  <ActionDialog title={$t('退出登录')} busy={working} {error} close={closeDialog}
    confirm={$t('确认退出')} onConfirm={() => handleLogoutConnection(current)}>
    <p>{$t('退出后，需要重新登录才能在此设备使用「{service}」的账户「{name}」。', { service: current.label, name: current.profile.name })}</p>
  </ActionDialog>
{:else if revoking}
  {@const credential = revoking}
  <ActionDialog title={$t('撤销凭证')} busy={working} {error} close={closeDialog}
    confirm={$t('确认撤销')} onConfirm={() => handleRevokeCredential(credential)}>
    <p>{activeConnection?.kind === 'remote' && activeConnection.sessionId === credential.id
      ? $t('撤销后，此设备将退出登录。')
      : $t('撤销后，{type}（{id}）将立即失效。', { type: credentialPurposeLabel(credential.purpose), id: credential.id.slice(0, 8) })}</p>
  </ActionDialog>
{/if}
