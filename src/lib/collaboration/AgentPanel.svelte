<script lang="ts">
  import { getAbortSignal, untrack, type Snippet } from 'svelte';
  import Toast from '../Toast.svelte';
  import AgentPermission from './AgentPermission.svelte';
  import ProjectIcon from '../ProjectIcon.svelte';
  import { isTauri } from '@tauri-apps/api/core';
  import { topicErrorCode } from '../topics/errors';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
  import SettingsFlow from './SettingsFlow.svelte';
  import SecretDialog from './SecretDialog.svelte';
  import ActionDialog from './ActionDialog.svelte';
  import AvatarEditor from './AvatarEditor.svelte';
  import AgentMcpPanel from './AgentMcpPanel.svelte';
  import { randomAgentAvatar } from '../avatar-presets';
  import AccountAvatar from './AccountAvatar.svelte';
  import './collaboration.css';
  import {
    deleteAgent,
    findUser,
    listAgentGrants,
    listAgents,
    provisionAgent,
    revokeAgentSession,
    setAgentRights,
    updateAgent,
    type AgentGrant,
    type AgentPairing,
    type AgentRights,
    type Profile,
    type RemoteService,
    type SignedIn,
  } from './client';

  export interface Props {
    /** 当前管理目标服务（null 表示本机内嵌服务）。 */
    remote: RemoteService | null;
    servicePicker?: Snippet;
    /** 服务作用域标识；变化时立即清空旧服务的列表、授权与内存凭证。 */
    serviceKey?: string;
    registeredAgentId?: string;
    native?: boolean;
    onClose?: () => void;
    onAgentsChange?: (agents: AgentGrant[]) => void;
  }

  let {
    remote,
    servicePicker,
    serviceKey = '',
    registeredAgentId,
    native: enabled = true,
    onClose,
    onAgentsChange,
  }: Props = $props();

  const native = $derived(enabled && isTauri());
  const notificationLabels: Record<NonNullable<AgentGrant['notificationStatus']>, string> = {
    pending: '主动通知待配置',
    authorization: '主动通知需要授权',
    unsupported: '宿主不支持主动通知',
    verifying: '主动通知等待验证',
    verified: '主动通知正常',
    error: '主动通知连接异常',
  };
  let loading = $state(true);
  let saving = $state(false);
  let notice = $state<{ message: string } | null>(null);
  let listFailed = $state(false);

  let agents = $state<AgentGrant[]>([]);
  let selectedAgentId = $state<string | null>(null);
  let grantList = $state<{ agentId: string; members: AgentGrant[] } | null>(null);
  const grants = $derived(grantList?.agentId === selectedAgentId ? grantList.members : []);
  let grantsLoading = $state(false);
  const managerCount = $derived(grants.filter(grant => grant.rights.canManage).length);
  let pendingRemoval = $state<string | null>(null);
  let addingMember = $state(false);
  let menu = $state<{ agent: AgentGrant; anchor: HTMLElement; x: number; y: number } | null>(null);
  let deleting = $state<AgentGrant | null>(null);
  let revoking = $state(false);
  let createdAgent = $state<Profile | null>(null);
  let mcpView = $state<{ transport: 'stdio' | 'http'; copyOnOpen: boolean } | null>(null);
  let mcpBusy = $state(false);
  let pairing = $state.raw<AgentPairing | null>(null);
  let agentForm = $state<'create' | 'edit' | null>(null);
  let draftName = $state('');
  let draftAvatar = $state<string | null>(null);
  let readingAvatar = $state(false);
  const working = $derived(saving || readingAvatar || mcpBusy);

  let grantUserName = $state('');
  let grantCanUse = $state(true);
  let grantCanManage = $state(false);

  let issuedSecret = $state<{ agentId: string; agentName: string; token: string } | null>(null);

  let scope = $state.raw<AbortSignal>(AbortSignal.abort());
  let loadedRegistration: string | undefined;
  const selectedAgent = $derived(agents.find(item => item.profile.id === selectedAgentId) ?? null);

  function notify(message: string): void {
    notice = { message };
  }

  function showError(cause: unknown): void {
    const code = topicErrorCode(cause);
    if (code === 'UNAUTHORIZED' || code === 'TOPIC_FORBIDDEN') {
      listFailed = true;
      issuedSecret = null;
      createdAgent = null;
      pairing = null;
      mcpView = null;
      mcpBusy = false;
      agents = [];
      selectedAgentId = null;
      agentForm = null;
      onAgentsChange?.([]);
    }
    notify(cause instanceof Error ? cause.message : errorMessage(cause));
  }

  async function loadAgentList(signal: AbortSignal, preferId?: string): Promise<void> {
    loading = true;
    listFailed = false;
    try {
      const list = await listAgents(remote);
      if (!signal.aborted) applyAgentList(list, preferId);
    } catch (cause) {
      if (signal.aborted) return;
      listFailed = true;
      agents = [];
      selectedAgentId = null;
      showError(cause);
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  function applyAgentList(list: AgentGrant[], preferId?: string): void {
    listFailed = false;
    agents = list;
    selectedAgentId = list.find(item => item.profile.id === preferId)?.profile.id ?? list[0]?.profile.id ?? null;
    if (issuedSecret && !list.some(item => item.profile.id === issuedSecret?.agentId && item.rights.canManage)) {
      issuedSecret = null;
    }
    onAgentsChange?.(list);
  }

  async function refreshRegisteredAgent(signal: AbortSignal, agentId: string, preferId?: string): Promise<void> {
    try {
      const target = remote;
      let list = await listAgents(target);
      if (signal.aborted) return;
      // 桌面通知可能早于 CLI 兑换配对凭证。
      if (!list.find(item => item.profile.id === agentId)?.hasValidCredential) {
        await new Promise(resolve => setTimeout(resolve, 500));
        if (signal.aborted) return;
        list = await listAgents(target);
      }
      if (signal.aborted) return;
      loadedRegistration = agentId;
      applyAgentList(list, preferId);
    } catch (cause) {
      if (signal.aborted) return;
      loadedRegistration = agentId;
      showError(cause);
    }
  }

  $effect(() => {
    const signal = getAbortSignal();
    scope = signal;
    void serviceKey;
    agents = [];
    grantList = null;
    selectedAgentId = null;
    issuedSecret = null;
    createdAgent = null;
    pairing = null;
    mcpView = null;
    mcpBusy = false;
    agentForm = null;
    readingAvatar = false;
    saving = false;
    notice = null;
    loadedRegistration = untrack(() => registeredAgentId);
    if (native) void loadAgentList(signal);
  });

  $effect(() => {
    const agentId = registeredAgentId;
    if (!native || !agentId || agentId === loadedRegistration || loading || working || agentForm || mcpView ||
      addingMember || pendingRemoval || menu || deleting || revoking || createdAgent || issuedSecret) return;
    const signal = getAbortSignal();
    const preferId = selectedAgentId ?? undefined;
    untrack(() => void refreshRegisteredAgent(signal, agentId, preferId));
  });

  $effect(() => {
    const current = pairing;
    if (!current?.code) return;
    const timeout = setTimeout(() => {
      if (pairing === current) pairing = { ...current, code: '' };
    }, Math.max(0, current.expires * 1000 - Date.now()));
    return () => clearTimeout(timeout);
  });

  $effect(() => {
    const current = selectedAgent;
    const signal = getAbortSignal();
    menu = null;
    deleting = null;
    revoking = false;
    addingMember = false;
    pendingRemoval = null;
    grantsLoading = !!current?.rights.canManage;
    if (!current?.rights.canManage) {
      grantList = null;
      if (current) {
        pairing = null;
        mcpView = null;
        mcpBusy = false;
      }
      return;
    }
    void listAgentGrants(current.profile.id, remote).then(list => {
      if (!signal.aborted) grantList = { agentId: current.profile.id, members: list };
    }).catch(cause => {
      if (!signal.aborted) {
        grantList = null;
        showError(cause);
      }
    }).finally(() => {
      if (!signal.aborted) grantsLoading = false;
    });
  });

  async function runTask(action: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (!native || working || loading) return;
    const signal = scope;
    saving = true;
    notice = null;
    try {
      await action(signal);
    } catch (cause) {
      if (!signal.aborted) showError(cause);
    } finally {
      if (!signal.aborted) saving = false;
    }
  }

  function refreshAgentList(): void {
    void runTask(async signal => {
      const list = await listAgents(remote);
      if (!signal.aborted) applyAgentList(list, selectedAgentId ?? undefined);
    });
  }

  function showSignedInSecret(signedIn: SignedIn): void {
    issuedSecret = {
      agentId: signedIn.profile.id,
      agentName: signedIn.profile.name,
      token: signedIn.session.token,
    };
  }

  function setCredentialValidity(agentId: string, valid: boolean): void {
    const agent = agents.find(item => item.profile.id === agentId);
    if (agent && !!agent.hasValidCredential !== valid) {
      agent.hasValidCredential = valid;
      onAgentsChange?.(agents);
    }
  }

  function openMcp(transport: 'stdio' | 'http', copyOnOpen = false): void {
    if (!selectedAgent?.rights.canManage || working) return;
    createdAgent = null;
    notice = null;
    mcpView = { transport, copyOnOpen };
  }

  function back(): void {
    agentForm = null;
    mcpView = null;
    notice = null;
  }

  function openAgentForm(mode: 'create' | 'edit'): void {
    const profile = mode === 'edit' ? selectedAgent?.profile : null;
    draftName = profile?.name ?? '';
    draftAvatar = mode === 'create' ? randomAgentAvatar() : profile?.avatar ?? null;
    notice = null;
    agentForm = mode;
  }

  function setDraftAvatar(avatar: string | null): void {
    draftAvatar = avatar === null && agentForm === 'create' ? randomAgentAvatar() : avatar;
  }

  function saveAgent(event: SubmitEvent): void {
    event.preventDefault();
    const name = draftName.trim();
    const current = selectedAgent;
    if (!name) return;
    void runTask(async signal => {
      if (agentForm === 'create') {
        const profile = await provisionAgent({ name, avatar: draftAvatar }, remote);
        if (signal.aborted) return;
        pairing = null;
        await loadAgentList(signal, profile.id);
        if (!signal.aborted && selectedAgent?.profile.id === profile.id && selectedAgent.rights.canManage) {
          createdAgent = profile;
        }
      } else if (current?.rights.canManage) {
        const updated = await updateAgent({ agent: current.profile.id, name, avatar: draftAvatar }, remote);
        if (signal.aborted) return;
        agents = agents.map(item => item.profile.id === updated.id ? { ...item, profile: updated } : item);
        if (issuedSecret?.agentId === updated.id) issuedSecret.agentName = updated.name;
        onAgentsChange?.(agents);
      }
      if (!signal.aborted) agentForm = null;
    });
  }

  function revokeCredential(): void {
    const current = selectedAgent;
    if (!current?.rights.canManage) return;
    void runTask(async signal => {
      await revokeAgentSession(current.profile.id, remote);
      if (signal.aborted) return;
      setCredentialValidity(current.profile.id, false);
      pairing = null;
      issuedSecret = null;
      revoking = false;
      notify($t('已吊销登录凭证'));
    });
  }

  function applyUserRights(userId: string | null, rights: AgentRights): void {
    const current = selectedAgent;
    if (!current?.rights.canManage || grantsLoading) return;
    const target = remote && { ...remote };
    void runTask(async signal => {
      if (!userId) {
        const user = await findUser(grantUserName, target);
        if (signal.aborted) return;
        if (user?.kind !== 'user') {
          notify($t('未找到对应用户。'));
          return;
        }
        if (grants.some(item => item.profile.id === user.id)) {
          notify($t('该成员已在授权列表中。'));
          return;
        }
        userId = user.id;
      }
      await setAgentRights(current.profile.id, userId, rights, target);
      if (!signal.aborted) await loadAgentList(signal, current.profile.id);
    });
  }

  function openAddMember(): void {
    notice = null;
    pendingRemoval = null;
    grantUserName = '';
    grantCanUse = true;
    grantCanManage = false;
    addingMember = true;
  }

  function handleAddGrant(event: SubmitEvent): void {
    event.preventDefault();
    if (!grantUserName.trim()) return;
    if (!grantCanUse && !grantCanManage) {
      notify($t('请至少勾选使用权或管理权中的一项。'));
      return;
    }
    applyUserRights(null, { canUse: grantCanUse, canManage: grantCanManage });
  }

  function toggleRight(grant: AgentGrant, key: keyof AgentRights, input: HTMLInputElement): void {
    const checked = input.checked;
    input.checked = grant.rights[key];
    const rights = { ...grant.rights, [key]: checked };
    if (!rights.canManage && !rights.canUse) {
      pendingRemoval = grant.profile.id;
      return;
    }
    pendingRemoval = null;
    applyUserRights(grant.profile.id, rights);
  }

  function openMenu(event: MouseEvent | KeyboardEvent, agent: AgentGrant): void {
    event.preventDefault();
    menu = null;
    if (!agent.rights.canManage || working) return;
    const anchor = event.currentTarget as HTMLElement;
    const bounds = anchor.getBoundingClientRect();
    const pointer = event instanceof MouseEvent && (event.clientX || event.clientY);
    menu = {
      agent, anchor,
      x: pointer ? event.clientX : bounds.left,
      y: pointer ? event.clientY : bounds.bottom,
    };
  }

  function positionMenu(node: HTMLElement): void {
    if (!menu) return;
    node.showPopover?.();
    node.style.left = Math.max(8, Math.min(menu.x, innerWidth - node.offsetWidth - 8)) + 'px';
    node.style.top = Math.max(8, Math.min(menu.y, innerHeight - node.offsetHeight - 8)) + 'px';
    node.querySelector('button')?.focus({ preventScroll: true });
  }

  function closeMenu(): void {
    const anchor = menu?.anchor;
    menu = null;
    anchor?.focus({ preventScroll: true });
  }

  function confirmDeletion(): void {
    const current = deleting;
    if (!current?.rights.canManage) return;
    void runTask(async signal => {
      await deleteAgent(current.profile.id, remote);
      if (signal.aborted) return;
      if (issuedSecret?.agentId === current.profile.id) issuedSecret = null;
      deleting = null;
      const index = agents.findIndex(item => item.profile.id === current.profile.id);
      agents = agents.filter(item => item.profile.id !== current.profile.id);
      if (selectedAgentId === current.profile.id) {
        pairing = null;
        selectedAgentId = (agents[index] ?? agents.at(-1))?.profile.id ?? null;
      }
      onAgentsChange?.(agents);
    });
  }

  function rightsSummary(rights: AgentRights): string {
    if (rights.canUse && rights.canManage) return $t('可使用和管理');
    return rights.canUse ? $t('可使用') : $t('可管理');
  }
</script>

<SettingsFlow title={agentForm === 'create' ? $t('新建 Agent') : agentForm === 'edit' ? $t('编辑 Agent') : mcpView ? $t('接入 MCP') : ''}
  busy={working} {back} {home} {detail} {headingEnd} />

{#snippet headingEnd()}
  {#if mcpView && selectedAgent}
    {@const profile = selectedAgent.profile}
    <div class="tr-mcp-identity">
      <AccountAvatar name={profile.name} avatar={profile.avatar} size="sm" />
      <span title={profile.name}>{profile.name}</span>
    </div>
  {/if}
{/snippet}

{#snippet detail()}
  {#if mcpView && selectedAgent?.rights.canManage}
    {@const profile = selectedAgent.profile}
    {#key profile.id}
      <AgentMcpPanel {profile} {remote} initialTransport={mcpView.transport} copyOnOpen={mcpView.copyOnOpen}
        bind:pairing bind:busy={mcpBusy} onAccessError={showError} onHttpIssued={showSignedInSecret}
        onCredentialChange={valid => setCredentialValidity(profile.id, valid)} />
    {/key}
  {:else if agentForm}
    <form class="tr-profile-form" onsubmit={saveAgent}>
      <AvatarEditor kind="agent" onError={notify} name={draftName || 'A'}
        bind:avatar={() => draftAvatar, setDraftAvatar} bind:busy={readingAvatar} disabled={working} />
      <label class="tr-collab-field">
        <span>{$t('Agent 名称')}</span>
        <input type="text" data-first-field bind:value={draftName} placeholder={$t('例如：小墨、整理助手')}
          maxlength={64} disabled={working} />
      </label>
      <div class="tr-collab-actions">
        <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={loading || working || !draftName.trim()}>
          {agentForm === 'create' ? $t('创建 Agent') : $t('保存资料')}
        </button>
      </div>
    </form>
  {/if}
{/snippet}

{#snippet notification()}
  {#if notice}
    {#key notice}
      <Toast message={notice.message} close={() => notice = null} />
    {/key}
  {/if}
{/snippet}

{#if issuedSecret && selectedAgent?.rights.canManage}
  <SecretDialog title={issuedSecret.agentName + ' ' + $t('HTTP 登录凭证')}
    description={$t('此凭证仅展示一次，请将它保存到对应 Bot 的私有密钥中。')}
    token={issuedSecret.token} close={() => issuedSecret = null} />
{/if}

{#if createdAgent && selectedAgent?.rights.canManage}
  <ActionDialog title={$t('已创建「{name}」', { name: createdAgent.name })} busy={working}
    close={() => createdAgent = null} showCloseButton={false}>
    <p>{$t('请将指引发给目标 Bot。一次性凭证在复制后 10 分钟内有效。')}</p>
    <div class="tr-dialog-actions">
      <button type="button" class="tr-collab-btn" onclick={() => createdAgent = null}>{$t('稍后接入')}</button>
      <button type="button" class="tr-collab-btn tr-collab-btn-primary" onclick={() => openMcp('stdio', true)}>
        <ProjectIcon icon="lucide:copy" />{$t('复制接入指引')}
      </button>
    </div>
  </ActionDialog>
{:else if addingMember && selectedAgent?.rights.canManage}
  <ActionDialog title={$t('添加成员')} busy={working} close={() => { addingMember = false; notice = null; }}>
    <form class="tr-collab-details-body" onsubmit={handleAddGrant}>
      <label class="tr-collab-field">
        <input
          type="text"
          aria-label={$t('分配给同服务用户')}
          data-first-field
          bind:value={grantUserName}
          placeholder={$t('输入用户姓名')}
          disabled={working}
        />
      </label>
      <div class="tr-collab-checks">
        <label class="tr-collab-check">
          <input type="checkbox" bind:checked={grantCanUse} disabled={working} />
          {$t('使用权')}
        </label>
        <label class="tr-collab-check">
          <input type="checkbox" bind:checked={grantCanManage} disabled={working} />
          {$t('管理权')}
        </label>
      </div>
      <div class="tr-dialog-actions">
        <button type="button" class="tr-collab-btn" disabled={working} onclick={() => { addingMember = false; notice = null; }}>{$t('取消')}</button>
        <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={working || grantsLoading || !grantUserName.trim()}>
          {$t('授予权限')}
        </button>
      </div>
    </form>
    {@render notification()}
  </ActionDialog>
{:else if deleting}
  <ActionDialog title={$t('注销 Agent')} busy={working} close={() => { deleting = null; notice = null; }}
    confirm={$t('确认注销')} onConfirm={confirmDeletion}>
    <p>{$t('将永久删除「{name}」及其所有登录凭证和成员授权。历史评论和委托将保留。此操作无法撤销。', { name: deleting.profile.name })}</p>
    {@render notification()}
  </ActionDialog>
{:else if revoking && selectedAgent?.rights.canManage}
  <ActionDialog title={$t('吊销登录凭证')} busy={working} close={() => { revoking = false; notice = null; }}
    confirm={$t('确认吊销')} onConfirm={revokeCredential}>
    <p>{$t('吊销后，「{name}」的所有登录凭证将立即失效。', { name: selectedAgent.profile.name })}</p>
    {@render notification()}
  </ActionDialog>
{:else}
  {@render notification()}
{/if}

{#if menu}
  {#key menu}
    <div class="dropdown tr-agent-menu" role="menu" aria-label={menu.agent.profile.name}
      tabindex="-1" popover="manual" use:positionMenu
      onfocusout={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) menu = null;
      }}
      onkeydown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          event.preventDefault();
          closeMenu();
        }
      }}>
      <button type="button" role="menuitem" aria-haspopup="dialog" onclick={() => {
        if (!menu) return;
        deleting = menu.agent;
        closeMenu();
        notice = null;
      }}>
        <ProjectIcon icon="lucide:trash-2" />{$t('注销 Agent')}
      </button>
    </div>
  {/key}
{/if}

{#snippet home()}
  <div class="tr-collab-panel tr-agent-panel" role="region" aria-labelledby="tr-agent-heading">
    <header class="tr-collab-heading tr-settings-heading">
      <h2 id="tr-agent-heading">Agent</h2>
      {#if native}
        <button type="button" class="tr-collab-btn tr-collab-btn-text tr-add-button" disabled={working}
          onclick={() => openAgentForm('create')}>
          <ProjectIcon icon="lucide:plus" />{$t('新建 Agent')}
        </button>
      {/if}
      {#if onClose}
        <button type="button" class="tr-collab-btn tr-collab-btn-text" onclick={onClose}>
          {$t('关闭面板')}
        </button>
      {/if}
    </header>

    {#if !native}
      <p class="tr-collab-note" role="status">{$t('Agent 管理仅在原生应用中可用。')}</p>
    {:else}
      {@render servicePicker?.()}
      {#if listFailed || (selectedAgent?.rights.canManage && !grantsLoading && !grantList)}
        <button type="button" class="tr-collab-btn" disabled={working || loading}
          onclick={() => runTask(signal => loadAgentList(signal, selectedAgentId ?? undefined))}>
          {$t('刷新列表')}
        </button>
      {/if}

      {#if loading && agents.length === 0}
        <p class="tr-collab-note" role="status">{$t('正在加载…')}</p>
      {:else if agents.length === 0 && !listFailed}
        <div class="tr-agent-empty">
          <ProjectIcon icon="lucide:bot" large />
          <p class="tr-collab-note">{$t('当前服务下暂无 Agent')}</p>
        </div>
      {:else}
        <div class="tr-collab-agent-layout">
          <div class="tr-agent-list" onscroll={() => menu = null} role="group" aria-labelledby="tr-agent-heading">
            {#each agents as item (item.profile.id)}
              {@const active = selectedAgentId === item.profile.id}
              {@const label = item.profile.name + '（' + rightsSummary(item.rights) + '）'}
              <button type="button" class="tr-agent-choice" aria-pressed={active} disabled={working}
                title={label} aria-label={label}
                oncontextmenu={event => openMenu(event, item)}
                onkeydown={event => {
                  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openMenu(event, item);
                }}
                onclick={() => {
                  if (active) return;
                  notice = null;
                  issuedSecret = null;
                  pairing = null;
                  selectedAgentId = item.profile.id;
                }}>
                <span class="tr-agent-portrait">
                  <span class="tr-agent-photo">
                    <AccountAvatar name={item.profile.name} avatar={item.profile.avatar} size="md" />
                  </span>
                  <AgentPermission rights={item.rights} />
                </span>
                <strong>{item.profile.name}</strong>
              </button>
            {/each}
          </div>

          {#if selectedAgent?.rights.canManage}
            {#key selectedAgent.profile.id}
              <div class="tr-collab-agent-detail" role="group" aria-label={selectedAgent.profile.name}>
                <button type="button" class="tr-agent-profile-link" disabled={working} onclick={() => openAgentForm('edit')}>
                  <ProjectIcon icon="lucide:user-round" />{$t('更改名称或头像')}
                  <ProjectIcon icon="lucide:chevron-right" />
                </button>

                <button type="button" class="tr-agent-profile-link" disabled={working} onclick={() => openMcp('stdio')}>
                  <ProjectIcon icon="lucide:plug" />{$t('接入 MCP')}
                  <ProjectIcon icon="lucide:chevron-right" />
                </button>

                <div class="tr-agent-credential">
                  <span class="tr-credential-state" class:valid={selectedAgent.notificationStatus === 'verified'} role="status">
                    <ProjectIcon icon="lucide:bell" />{$t(notificationLabels[selectedAgent.notificationStatus ?? 'pending'])}
                  </span>
                  <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={working || loading}
                    onclick={refreshAgentList}>{$t('刷新状态')}</button>
                </div>

                <details class="tr-collab-details">
                  <summary><ProjectIcon icon="lucide:key-round" />{$t('登录凭证')}</summary>
                  <div class="tr-agent-credential">
                    <span class="tr-credential-state" class:valid={selectedAgent.hasValidCredential} role="status">
                      {#if selectedAgent.hasValidCredential}
                        <ProjectIcon icon="lucide:shield-check" />{$t('凭证有效')}
                      {:else}
                        <ProjectIcon icon="lucide:shield-alert" />{$t('无有效凭证')}
                      {/if}
                    </span>
                    <div class="tr-credential-actions">
                      {#if selectedAgent.hasValidCredential}
                        <button
                          type="button"
                          class="tr-collab-btn tr-collab-btn-text tr-collab-btn-danger"
                          disabled={working}
                          onclick={() => { notice = null; revoking = true; }}
                        >
                          {$t('吊销')}
                        </button>
                      {:else}
                        <button type="button" class="tr-collab-btn" disabled={working} onclick={() => openMcp('http')}>
                          {$t('手动配置 HTTP')}
                        </button>
                      {/if}
                    </div>
                  </div>
                </details>

                <details class="tr-collab-details" ontoggle={event => {
                  if (!event.currentTarget.open) pendingRemoval = null;
                }}>
                  <summary><ProjectIcon icon="lucide:users" />{$t('成员授权')}</summary>
                  <div class="tr-collab-details-body tr-agent-grants">
                    {#if grantsLoading && grants.length === 0}
                      <p class="tr-collab-note" role="status">{$t('正在加载…')}</p>
                    {:else if grantList && grants.length === 0}
                      <p class="tr-collab-note">{$t('暂无成员授权记录')}</p>
                    {:else if grants.length > 0}
                      <table class="tr-grant-table" aria-label={$t('成员授权')} aria-busy={grantsLoading}>
                        <thead>
                          <tr>
                            <th scope="col">{$t('成员')}</th>
                            <th scope="col">{$t('使用权')}</th>
                            <th scope="col">{$t('管理权')}</th>
                            <th scope="col" aria-label={$t('移除')}></th>
                          </tr>
                        </thead>
                        <tbody>
                          {#each grants as grant (grant.profile.id)}
                            {@const member = grant.profile}
                            {@const onlyManager = grant.rights.canManage && managerCount === 1}
                            {@const managerHint = onlyManager ? $t('请至少保留一名 Agent 管理者。') : undefined}
                            <tr>
                              <th scope="row">
                                <div class="tr-collab-row-main">
                                  <AccountAvatar name={member.name} avatar={member.avatar} size="sm" />
                                  <span title={member.name}>{member.name}</span>
                                </div>
                              </th>
                              <td>
                                <label class="tr-collab-check">
                                  <input type="checkbox" checked={grant.rights.canUse} disabled={working || grantsLoading}
                                    aria-label={member.name + ' ' + $t('使用权')}
                                    onchange={event => toggleRight(grant, 'canUse', event.currentTarget)} />
                                </label>
                              </td>
                              <td>
                                <label class="tr-collab-check" title={managerHint}>
                                  <input type="checkbox" checked={grant.rights.canManage} disabled={working || grantsLoading || onlyManager}
                                    aria-label={member.name + ' ' + $t('管理权')}
                                    onchange={event => toggleRight(grant, 'canManage', event.currentTarget)} />
                                </label>
                              </td>
                              <td>
                                <button type="button" class="tr-collab-btn tr-collab-btn-text tr-remove-grant"
                                  disabled={working || grantsLoading || onlyManager} title={managerHint}
                                  aria-expanded={pendingRemoval === member.id}
                                  onclick={() => pendingRemoval = pendingRemoval === member.id ? null : member.id}>
                                  {$t('移除')}
                                </button>
                              </td>
                            </tr>
                            {#if pendingRemoval === member.id}
                              <tr>
                                <td colspan="4">
                                  <div class="tr-grant-confirm">
                                    <span>{$t('移除「{name}」的全部授权？', { name: member.name })}</span>
                                    <button type="button" class="tr-collab-btn tr-collab-btn-text"
                                      disabled={working} onclick={() => pendingRemoval = null}>{$t('取消')}</button>
                                    <button type="button" class="tr-collab-btn tr-collab-btn-danger" disabled={working}
                                      onclick={() => applyUserRights(member.id, { canUse: false, canManage: false })}>
                                      {$t('确认移除')}
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            {/if}
                          {/each}
                        </tbody>
                      </table>
                    {/if}

                    <button type="button" class="tr-collab-btn tr-collab-btn-text tr-add-button" disabled={working || grantsLoading || !grantList}
                      aria-haspopup="dialog" onclick={openAddMember}>
                      <ProjectIcon icon="lucide:plus" />{$t('添加成员')}
                    </button>
                  </div>
                </details>
              </div>
            {/key}
          {/if}
        </div>
      {/if}
    {/if}
  </div>
{/snippet}
