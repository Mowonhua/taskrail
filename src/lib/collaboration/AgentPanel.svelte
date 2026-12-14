<script lang="ts">
  import { getAbortSignal, type Snippet } from 'svelte';
  import ProjectIcon from '../ProjectIcon.svelte';
  import { isTauri } from '@tauri-apps/api/core';
  import { clipboard } from '../clipboard';
  import { topicErrorCode } from '../topics/errors';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
  import SettingsFlow from './SettingsFlow.svelte';
  import ActionDialog from './ActionDialog.svelte';
  import AvatarEditor from './AvatarEditor.svelte';
  import AccountAvatar from './AccountAvatar.svelte';
  import './collaboration.css';
  import {
    createAgent,
    findUser,
    listAgentGrants,
    listAgents,
    revokeAgentSession,
    rotateAgentSession,
    setAgentRights,
    updateAgent,
    type AgentGrant,
    type AgentRights,
    type RemoteService,
    type SignedIn,
  } from './client';

  export interface Props {
    /** 当前管理目标服务（null 表示本机内嵌服务）。 */
    remote: RemoteService | null;
    servicePicker?: Snippet;
    /** 服务作用域标识；变化时立即清空旧服务的列表、授权与内存凭证。 */
    serviceKey?: string;
    native?: boolean;
    onClose?: () => void;
    onAgentsChange?: (agents: AgentGrant[]) => void;
  }

  let {
    remote,
    servicePicker,
    serviceKey = '',
    native: enabled = true,
    onClose,
    onAgentsChange,
  }: Props = $props();

  const native = $derived(enabled && isTauri());
  let loading = $state(true);
  let saving = $state(false);
  let error = $state('');
  let status = $state('');

  let agents = $state<AgentGrant[]>([]);
  let selectedAgentId = $state<string | null>(null);
  let grantList = $state<{ agentId: string; members: AgentGrant[] } | null>(null);
  const grants = $derived(grantList?.agentId === selectedAgentId ? grantList.members : []);
  let grantsLoading = $state(false);
  const managerCount = $derived(grants.filter(grant => grant.rights.canManage).length);
  let pendingRemoval = $state<string | null>(null);
  let addingMember = $state(false);
  let revoking = $state(false);
  let agentForm = $state<'create' | 'edit' | null>(null);
  let draftName = $state('');
  let draftAvatar = $state<string | null>(null);
  let readingAvatar = $state(false);
  const working = $derived(saving || readingAvatar);

  let grantUserName = $state('');
  let grantCanUse = $state(true);
  let grantCanManage = $state(false);

  let issuedSecret = $state<{ agentId: string; agentName: string; token: string } | null>(null);
  let copiedSecret = $state(false);

  let scope = $state.raw<AbortSignal>(AbortSignal.abort());
  const selectedAgent = $derived(agents.find(item => item.profile.id === selectedAgentId) ?? null);

  function showError(cause: unknown): void {
    const code = topicErrorCode(cause);
    if (code === 'UNAUTHORIZED' || code === 'TOPIC_FORBIDDEN') {
      issuedSecret = null;
      agents = [];
      selectedAgentId = null;
      agentForm = null;
      onAgentsChange?.([]);
    }
    error = errorMessage(cause);
  }

  function clearFeedback(): void {
    error = '';
    status = '';
  }

  async function loadAgentList(signal: AbortSignal, preferId?: string): Promise<void> {
    loading = true;
    try {
      const list = await listAgents(remote);
      if (signal.aborted) return;
      agents = list;
      selectedAgentId = list.find(item => item.profile.id === preferId)?.profile.id ?? list[0]?.profile.id ?? null;
      if (issuedSecret && !list.some(item => item.profile.id === issuedSecret?.agentId && item.rights.canManage)) {
        issuedSecret = null;
      }
      onAgentsChange?.(list);
    } catch (cause) {
      if (signal.aborted) return;
      agents = [];
      selectedAgentId = null;
      showError(cause);
    } finally {
      if (!signal.aborted) loading = false;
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
    copiedSecret = false;
    agentForm = null;
    readingAvatar = false;
    saving = false;
    clearFeedback();
    if (native) void loadAgentList(signal);
  });

  $effect(() => {
    const current = selectedAgent;
    const signal = getAbortSignal();
    revoking = false;
    addingMember = false;
    pendingRemoval = null;
    grantsLoading = !!current?.rights.canManage;
    if (!current?.rights.canManage) {
      grantList = null;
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
    clearFeedback();
    try {
      await action(signal);
    } catch (cause) {
      if (!signal.aborted) showError(cause);
    } finally {
      if (!signal.aborted) saving = false;
    }
  }

  function showSignedInSecret(signedIn: SignedIn): void {
    issuedSecret = {
      agentId: signedIn.profile.id,
      agentName: signedIn.profile.name,
      token: signedIn.session.token,
    };
    copiedSecret = false;
  }

  function openAgentForm(mode: 'create' | 'edit'): void {
    const profile = mode === 'edit' ? selectedAgent?.profile : null;
    draftName = profile?.name ?? '';
    draftAvatar = profile?.avatar ?? null;
    clearFeedback();
    agentForm = mode;
  }

  function saveAgent(event: SubmitEvent): void {
    event.preventDefault();
    const name = draftName.trim();
    const current = selectedAgent;
    if (!name) return;
    void runTask(async signal => {
      if (agentForm === 'create') {
        const signedIn = await createAgent({ name, avatar: draftAvatar }, remote);
        if (signal.aborted) return;
        showSignedInSecret(signedIn);
        await loadAgentList(signal, signedIn.profile.id);
      } else if (current?.rights.canManage) {
        const updated = await updateAgent({ agent: current.profile.id, name, avatar: draftAvatar }, remote);
        if (signal.aborted) return;
        agents = agents.map(item => item.profile.id === updated.id ? { ...item, profile: updated } : item);
        if (issuedSecret?.agentId === updated.id) issuedSecret.agentName = updated.name;
        onAgentsChange?.(agents);
        status = $t('资料已更新');
      }
      if (!signal.aborted) agentForm = null;
    });
  }

  function handleCredential(rotate: boolean): void {
    const current = selectedAgent;
    if (!current?.rights.canManage) return;
    void runTask(async signal => {
      if (rotate) {
        const signedIn = await rotateAgentSession(current.profile.id, remote);
        if (!signal.aborted) showSignedInSecret(signedIn);
      } else {
        await revokeAgentSession(current.profile.id, remote);
        if (signal.aborted) return;
        issuedSecret = null;
        revoking = false;
        status = $t('已吊销该 Agent 的所有登录凭证。');
      }
    });
  }

  function copySecret(): void {
    const token = issuedSecret?.token;
    if (!token) return;
    void runTask(async signal => {
      await clipboard.writeText(token);
      if (!signal.aborted) copiedSecret = true;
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
          error = $t('未找到对应用户。');
          return;
        }
        if (grants.some(item => item.profile.id === user.id)) {
          error = $t('该成员已在授权列表中。');
          return;
        }
        userId = user.id;
      }
      await setAgentRights(current.profile.id, userId, rights, target);
      if (!signal.aborted) await loadAgentList(signal, current.profile.id);
    });
  }

  function openAddMember(): void {
    clearFeedback();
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
      error = $t('请至少勾选使用权或管理权中的一项。');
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

  function rightsSummary(rights: AgentRights): string {
    if (rights.canUse && rights.canManage) return $t('可使用和管理');
    return rights.canUse ? $t('可使用') : $t('可管理');
  }
</script>

<SettingsFlow title={agentForm === 'create' ? $t('新建 Agent') : agentForm === 'edit' ? $t('编辑 Agent') : ''}
  busy={working} {error} back={() => { agentForm = null; clearFeedback(); }} {home} {detail} />

{#snippet detail()}
  <form class="tr-collab-details-body" onsubmit={saveAgent}>
    <AvatarEditor kind="agent" name={draftName || 'A'} bind:avatar={draftAvatar} bind:busy={readingAvatar} disabled={working} />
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
{/snippet}

{#if addingMember && selectedAgent?.rights.canManage}
  <ActionDialog title={$t('添加成员')} busy={working} {error} close={() => { addingMember = false; clearFeedback(); }}>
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
        <button type="button" class="tr-collab-btn" disabled={working} onclick={() => { addingMember = false; clearFeedback(); }}>{$t('取消')}</button>
        <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={working || grantsLoading || !grantUserName.trim()}>
          {$t('授予权限')}
        </button>
      </div>
    </form>
  </ActionDialog>
{:else if revoking && selectedAgent?.rights.canManage}
  <ActionDialog title={$t('吊销登录凭证')} busy={working} {error} close={() => { revoking = false; clearFeedback(); }}
    confirm={$t('确认吊销')} onConfirm={() => handleCredential(false)}>
    <p>{$t('吊销后，「{name}」的所有登录凭证将立即失效。', { name: selectedAgent.profile.name })}</p>
  </ActionDialog>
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
      {#if issuedSecret}
        <div class="tr-collab-secret-box" role="status">
          <strong>{issuedSecret.agentName} {$t('登录凭证')}</strong>
          <p class="tr-collab-note">{$t('此凭证仅展示一次，请立即复制到对应 Agent 客户端。')}</p>
          <code class="tr-collab-secret-code">{issuedSecret.token}</code>
          <div class="tr-collab-actions">
            <button type="button" class="tr-collab-btn" onclick={() => copySecret()}>
              {copiedSecret ? $t('已复制') : $t('复制登录凭证')}
            </button>
            <button type="button" class="tr-collab-btn tr-collab-btn-text" onclick={() => (issuedSecret = null)}>
              {$t('收起')}
            </button>
          </div>
        </div>
      {/if}

      {#if status}
        <p class="tr-collab-status" role="status">{status}</p>
      {/if}
      {#if error && !agentForm && !addingMember && !revoking}
        <p class="tr-collab-error" role="alert">{error}</p>
        <button type="button" class="tr-collab-btn" disabled={working || loading}
          onclick={() => runTask(signal => loadAgentList(signal, selectedAgentId ?? undefined))}>
          {$t('刷新列表')}
        </button>
      {/if}

      {#if loading && agents.length === 0}
        <p class="tr-collab-note" role="status">{$t('正在加载…')}</p>
      {:else if agents.length === 0 && !error}
        <div class="tr-agent-empty">
          <ProjectIcon icon="lucide:bot" large />
          <p class="tr-collab-note">{$t('当前服务下暂无 Agent')}</p>
        </div>
      {:else}
        <div class="tr-collab-agent-layout">
          <div class="tr-agent-list" role="group" aria-labelledby="tr-agent-heading">
            {#each agents as item (item.profile.id)}
              {@const active = selectedAgentId === item.profile.id}
              <button type="button" class="tr-agent-choice" aria-pressed={active} disabled={working}
                title={item.profile.name}
                onclick={() => {
                  if (active) return;
                  clearFeedback();
                  issuedSecret = null;
                  selectedAgentId = item.profile.id;
                }}>
                <AccountAvatar name={item.profile.name} avatar={item.profile.avatar} size="md" />
                <span class="tr-collab-row-text">
                  <strong>{item.profile.name}</strong>
                  <span>{rightsSummary(item.rights)}</span>
                </span>
              </button>
            {/each}
          </div>

          {#if selectedAgent}
            {#key selectedAgent.profile.id}
              <div class="tr-collab-agent-detail" role="group" aria-label={selectedAgent.profile.name}>
                {#if !selectedAgent.rights.canManage}
                  <p class="tr-collab-note" role="status">{$t('仅可使用此 Agent，无管理权限。')}</p>
                {:else}
                  <button type="button" class="tr-agent-profile-link" disabled={working} onclick={() => openAgentForm('edit')}>
                    <ProjectIcon icon="lucide:user-round" />{$t('更改名称或头像')}
                    <ProjectIcon icon="lucide:chevron-right" />
                  </button>

                  <details class="tr-collab-details">
                    <summary><ProjectIcon icon="lucide:key-round" />{$t('登录凭证')}</summary>
                    <div class="tr-collab-details-body">
                      <div class="tr-collab-actions">
                        <button type="button" class="tr-collab-btn" disabled={working} onclick={() => handleCredential(true)}>
                          {$t('轮换登录凭证')}
                        </button>
                        <button
                          type="button"
                          class="tr-collab-btn tr-collab-btn-danger"
                          disabled={working}
                          onclick={() => { clearFeedback(); revoking = true; }}
                        >
                          {$t('吊销登录凭证')}
                        </button>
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
                      {:else if grants.length === 0}
                        <p class="tr-collab-note">{$t('暂无成员授权记录')}</p>
                      {:else}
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

                      <button type="button" class="tr-collab-btn tr-collab-btn-text tr-add-button" disabled={working || grantsLoading}
                        aria-haspopup="dialog" onclick={openAddMember}>
                        <ProjectIcon icon="lucide:plus" />{$t('添加成员')}
                      </button>
                    </div>
                  </details>
                {/if}
              </div>
            {/key}
          {/if}
        </div>
      {/if}
    {/if}
  </div>
{/snippet}
