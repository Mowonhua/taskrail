<script lang="ts">
  import { getAbortSignal, tick, type Snippet } from 'svelte';
  import ProjectIcon from '../ProjectIcon.svelte';
  import { isTauri } from '@tauri-apps/api/core';
  import { clipboard } from '../clipboard';
  import { topicErrorCode } from '../topics/errors';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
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
    serviceLabel?: string;
    servicePicker?: Snippet;
    /** 服务作用域标识；变化时立即清空旧服务的列表、授权与内存凭证。 */
    serviceKey?: string;
    native?: boolean;
    onClose?: () => void;
    onAgentsChange?: (agents: AgentGrant[]) => void;
  }

  let {
    remote,
    serviceLabel = '',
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
  let grantInput = $state<HTMLInputElement>();

  let creating = $state(false);
  let createInput = $state<HTMLInputElement>();
  let createName = $state('');
  let createAvatar = $state<string | null>(null);
  let creatingAvatar = $state(false);

  let editName = $state('');
  let editAvatar = $state<string | null>(null);
  let editingAvatar = $state(false);
  const working = $derived(saving || creatingAvatar || editingAvatar);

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
    creating = false;
    createName = '';
    createAvatar = null;
    creatingAvatar = false;
    saving = false;
    clearFeedback();
    if (native) void loadAgentList(signal);
  });

  $effect(() => {
    const current = selectedAgent;
    const signal = getAbortSignal();
    editName = current?.profile.name ?? '';
    editAvatar = current?.profile.avatar ?? null;
    editingAvatar = false;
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

  async function toggleCreate() {
    creating = !creating;
    if (creating) {
      await tick();
      createInput?.focus();
    }
  }

  function handleCreateAgent(event: SubmitEvent): void {
    event.preventDefault();
    const name = createName.trim();
    if (!name) return;
    void runTask(async signal => {
      const signedIn = await createAgent({ name, avatar: createAvatar }, remote);
      if (signal.aborted) return;
      creating = false;
      createName = '';
      createAvatar = null;
      showSignedInSecret(signedIn);
      await loadAgentList(signal, signedIn.profile.id);
    });
  }

  function handleUpdateAgent(event: SubmitEvent): void {
    event.preventDefault();
    const current = selectedAgent;
    const name = editName.trim();
    if (!current?.rights.canManage || !name) return;
    void runTask(async signal => {
      const updated = await updateAgent({ agent: current.profile.id, name, avatar: editAvatar }, remote);
      if (signal.aborted) return;
      agents = agents.map(item => item.profile.id === updated.id ? { ...item, profile: updated } : item);
      if (issuedSecret?.agentId === updated.id) issuedSecret.agentName = updated.name;
      onAgentsChange?.(agents);
      status = $t('资料已更新');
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
          error = $t('请在下方列表调整该用户的权限。');
          return;
        }
        userId = user.id;
      }
      await setAgentRights(current.profile.id, userId, rights, target);
      if (!signal.aborted) await loadAgentList(signal, current.profile.id);
    });
  }

  async function toggleAddMember(): Promise<void> {
    addingMember = !addingMember;
    if (!addingMember) return;
    pendingRemoval = null;
    grantUserName = '';
    grantCanUse = true;
    grantCanManage = false;
    await tick();
    grantInput?.focus();
    grantInput?.form?.scrollIntoView?.({ block: 'nearest' });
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

<div class="tr-collab-panel tr-agent-panel" role="region" aria-labelledby="tr-agent-heading">
  <header class="tr-collab-heading tr-settings-heading">
    <h2 id="tr-agent-heading">{$t('Agent 管理')}</h2>
    {#if native}
      <button type="button" class="tr-collab-btn tr-collab-btn-text tr-add-button" disabled={working}
        aria-expanded={creating} onclick={toggleCreate}>
        <ProjectIcon icon={creating ? 'lucide:minus' : 'lucide:plus'} />{$t('新建 Agent')}
      </button>
    {/if}
    {#if onClose}
      <button type="button" class="tr-collab-btn tr-collab-btn-text" onclick={onClose}>
        {$t('关闭面板')}
      </button>
    {/if}
    {#if serviceLabel && !servicePicker}
      <span class="tr-agent-context">{$t('当前服务：{service}', { service: serviceLabel })}</span>
    {/if}
  </header>

  {#if !native}
    <p class="tr-collab-note" role="status">{$t('Agent 管理仅在原生应用中可用。')}</p>
  {:else}
    {@render servicePicker?.()}
    <div class="tr-settings-form" hidden={!creating}>
      <form class="tr-collab-details-body" onsubmit={handleCreateAgent}>
        <label class="tr-collab-field">
          <span>{$t('Agent 名称')}</span>
          <input
            type="text"
            bind:this={createInput}
            bind:value={createName}
            placeholder={$t('例如：小墨、整理助手')}
            maxlength={64}
            disabled={working}
          />
        </label>
        {#key scope}
          <AvatarEditor name={createName || 'A'} bind:avatar={createAvatar} bind:busy={creatingAvatar} disabled={working} />
        {/key}
        <div class="tr-collab-actions">
          <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={loading || working || !createName.trim()}>
            {$t('创建 Agent')}
          </button>
        </div>
      </form>
    </div>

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
    {#if error}
      <p class="tr-collab-error" role="alert">{error}</p>
      <button type="button" class="tr-collab-btn" disabled={working || loading}
        onclick={() => runTask(signal => loadAgentList(signal, selectedAgentId ?? undefined))}>
        {$t('刷新列表')}
      </button>
    {/if}

    {#if loading && agents.length === 0}
      <p class="tr-collab-note" role="status">{$t('正在加载…')}</p>
    {:else if agents.length === 0 && !error}
      {#if !creating}
        <div class="tr-agent-empty">
          <ProjectIcon icon="lucide:bot" large />
          <p class="tr-collab-note">{$t('当前服务下暂无 Agent')}</p>
        </div>
      {/if}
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
                <details class="tr-collab-details">
                  <summary><ProjectIcon icon="lucide:user-round" />{$t('更改名称或头像')}</summary>
                  <form class="tr-collab-details-body" onsubmit={handleUpdateAgent}>
                    {#key selectedAgent.profile.id}
                      <AvatarEditor name={editName || selectedAgent.profile.name} bind:avatar={editAvatar}
                        bind:busy={editingAvatar} disabled={working} />
                    {/key}
                    <div class="tr-collab-inline-form">
                      <label class="tr-collab-field">
                        <span>{$t('Agent 名称')}</span>
                        <input type="text" bind:value={editName} maxlength={64} disabled={working} />
                      </label>
                      <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={working || !editName.trim()}>
                        {$t('保存资料')}
                      </button>
                    </div>
                  </form>
                </details>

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
                        onclick={() => handleCredential(false)}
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
                      aria-expanded={addingMember} onclick={toggleAddMember}>
                      <ProjectIcon icon={addingMember ? 'lucide:minus' : 'lucide:plus'} />
                      {addingMember ? $t('取消') : $t('添加成员')}
                    </button>
                    {#if addingMember}
                      <form class="tr-collab-inline-form" onsubmit={handleAddGrant}>
                        <label class="tr-collab-field">
                          <input
                            type="text"
                            aria-label={$t('分配给同服务用户')}
                            bind:this={grantInput}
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
                        <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={working || grantsLoading || !grantUserName.trim()}>
                          {$t('授予权限')}
                        </button>
                      </form>
                    {/if}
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
