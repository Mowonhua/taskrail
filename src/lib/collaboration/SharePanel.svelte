<script lang="ts">
  import Toast from '../Toast.svelte';
  import { getAbortSignal } from 'svelte';
  import { serviceScopeKey } from './connections';
  import { isTauri } from '@tauri-apps/api/core';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
  import { isTopicError } from '../topics/errors';
  import AccountAvatar from './AccountAvatar.svelte';
  import './collaboration.css';
  import {
    fetchProfile,
    fetchTopicRole,
    findUser,
    listTopicMembers,
    setTopicMember,
    type Member,
    type Profile,
    type RemoteService,
    type Role,
    type ShareableRole,
  } from './client';

  export interface Props {
    topicId: string;
    topicName: string;
    /** 主题所属服务的连接配置（null 表示本机内嵌服务）。 */
    remote: RemoteService | null;
    serviceLabel?: string;
    /** 当前会话激活的服务作用域键；若与 topicServiceKey 不一致则阻断操作。 */
    expectedServiceKey?: string;
    /** 主题加载时的连接 id，由 serviceScopeKey 生成。 */
    topicServiceKey: string;
    /** 提供后同时核对当前账户与服务返回的身份。 */
    currentProfile?: Profile | null;
    native?: boolean;
    onClose?: () => void;
    onMembersChange?: (members: Member[]) => void;
  }

  let {
    topicId,
    topicName,
    remote,
    serviceLabel = '',
    expectedServiceKey = undefined,
    topicServiceKey,
    currentProfile = null,
    native: enabled = true,
    onClose,
    onMembersChange,
  }: Props = $props();

  const native = $derived(enabled && isTauri());
  let loading = $state(true);
  let working = $state(false);
  let error = $state('');
  let role = $state<Role | null>(null);
  let actor = $state<Profile | null>(null);
  let members = $state<Member[]>([]);
  let inviteName = $state('');
  let inviteRole = $state<ShareableRole>('viewer');
  let scope: AbortSignal;

  const serviceMismatch = $derived(
    !topicServiceKey || (expectedServiceKey !== undefined && expectedServiceKey !== topicServiceKey),
  );
  const canManage = $derived(native && !serviceMismatch && !loading && role === 'owner');

  function formatShareError(cause: unknown): string {
    if (isTopicError(cause)) {
      if (cause.code === 'UNAUTHORIZED') return $t('当前登录已失效，请重新登录目标服务。');
      if (cause.code === 'TOPIC_FORBIDDEN') return $t('当前身份无权修改此主题的共享成员。');
    }
    return cause instanceof Error ? cause.message : errorMessage(cause);
  }

  $effect(() => {
    scope = getAbortSignal();
    const target = remote && { url: remote.url, certificate: remote.certificate, token: remote.token };
    const expectedActor = currentProfile?.id;
    const key = topicServiceKey;
    const topic = topicId;
    members = [];
    role = null;
    actor = null;
    inviteName = '';
    inviteRole = 'viewer';
    error = '';
    loading = false;
    working = false;
    if (native && !serviceMismatch) void loadMembers(scope, target, topic, key, expectedActor);
  });

  async function loadMembers(
    signal: AbortSignal, target: RemoteService | null, topic: string, key: string, expectedActor?: string,
  ): Promise<void> {
    loading = true;
    try {
      const profile = await fetchProfile(target);
      if (signal.aborted) return;
      if (profile.kind !== 'user' || (expectedActor && expectedActor !== profile.id)
        || serviceScopeKey(target, profile.id) !== key) {
        error = $t('当前账户与主题所属连接不匹配。');
        return;
      }
      const [nextRole, nextMembers] = await Promise.all([
        fetchTopicRole(topic, target),
        listTopicMembers(topic, target),
      ]);
      if (signal.aborted) return;
      actor = profile;
      role = nextRole;
      members = nextMembers;
    } catch (cause) {
      if (!signal.aborted) error = formatShareError(cause);
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  async function changeMember(member: Member | null, nextRole: ShareableRole | null): Promise<void> {
    if (!canManage || working || member?.role === 'owner') return;
    const signal = scope;
    const topic = topicId;
    const target = remote && { ...remote };
    working = true;
    error = '';
    try {
      let profile = member?.profile;
      if (!profile) {
        const found = await findUser(inviteName, target);
        if (signal.aborted) return;
        if (found?.kind !== 'user') {
          error = $t('未在当前服务中找到该账户。');
          return;
        }
        if (found.id === actor?.id) {
          error = $t('不能将自己添加为共享成员。');
          return;
        }
        if (members.some(item => item.profile.id === found.id)) {
          error = $t('该账户已是当前主题成员。');
          return;
        }
        profile = found;
      }
      const account = profile.id;
      await setTopicMember(topic, account, nextRole, target);
      if (signal.aborted) return;
      if (!member) inviteName = '';
      if (!nextRole) {
        members = members.filter(item => item.profile.id !== account);
      } else if (member) {
        members = members.map(item => item.profile.id === account ? { ...item, role: nextRole } : item);
      } else {
        members = [...members, { profile, role: nextRole }];
      }
      onMembersChange?.(members);
    } catch (cause) {
      if (signal.aborted) return;
      error = formatShareError(cause);
      if (isTopicError(cause) && ['TOPIC_FORBIDDEN', 'UNAUTHORIZED', 'TOPIC_NOT_FOUND'].includes(cause.code)) {
        role = null;
        members = [];
      }
    } finally {
      if (!signal.aborted) working = false;
    }
  }

  function changeRole(member: Member, select: HTMLSelectElement): void {
    const nextRole = select.value as ShareableRole;
    select.value = member.role;
    void changeMember(member, nextRole);
  }

  function roleLabel(value: Role): string {
    if (value === 'owner') return $t('所有者');
    if (value === 'editor') return $t('编辑');
    if (value === 'commenter') return $t('评论');
    return $t('只读');
  }
</script>

<div class="tr-collab-panel" role="region" aria-labelledby="tr-share-heading">
  <header class="tr-collab-heading">
    <div class="tr-collab-row-text">
      <h2 id="tr-share-heading">{$t('共享成员')}</h2>
      <span>{topicName}{serviceLabel ? ` ${$t('当前服务：{service}', { service: serviceLabel })}` : ''}</span>
    </div>
    {#if onClose}
      <button type="button" class="tr-collab-btn tr-collab-btn-text" onclick={onClose}>
        {$t('关闭面板')}
      </button>
    {/if}
  </header>

  {#if !native}
    <p class="tr-collab-note" role="status">{$t('共享管理仅在原生应用中可用。')}</p>
  {:else if serviceMismatch}
    <Toast message={$t('当前主题与目标服务不匹配，请先切换到对应服务再管理共享成员。')} />
  {:else if loading}
    <p class="tr-collab-note" role="status">{$t('正在加载…')}</p>
  {:else}
    {#if canManage}
      <form class="tr-collab-inline-form" onsubmit={event => { event.preventDefault(); void changeMember(null, inviteRole); }}>
        <label class="tr-collab-field">
          <span>{$t('邀请同服务账户')}</span>
          <input
            type="text"
            bind:value={inviteName}
            placeholder={$t('输入同服务账户姓名')}
            disabled={working}
          />
        </label>
        <label class="tr-collab-field">
          <span>{$t('权限')}</span>
          <select bind:value={inviteRole} disabled={working}>
            <option value="viewer">{$t('只读')}</option>
            <option value="commenter">{$t('评论')}</option>
            <option value="editor">{$t('编辑')}</option>
          </select>
        </label>
        <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={working || !inviteName.trim()}>
          {$t('添加成员')}
        </button>
      </form>
    {:else if role !== null}
      <p class="tr-collab-note" role="status">{$t('只有主题所有者可以添加、调整或移除成员。')}</p>
    {/if}

    {#if error}
      <Toast message={error} close={() => error = ''} />
    {/if}

    {#if role}
      <div class="tr-collab-section">
        <h3 class="tr-collab-section-title">{$t('成员列表')}</h3>
        {#if members.length === 0}
          <p class="tr-collab-note">{$t('暂无其他成员')}</p>
        {:else}
          <div class="tr-collab-list" role="list" aria-label={$t('成员列表')}>
            {#each members as member (member.profile.id)}
              <div class="tr-collab-row" role="listitem">
                <div class="tr-collab-row-main">
                  <AccountAvatar name={member.profile.name} avatar={member.profile.avatar} size="sm" />
                  <div class="tr-collab-row-text">
                    <strong>{member.profile.name}</strong>
                    {#if !canManage || member.role === 'owner'}
                      <span>{roleLabel(member.role)}</span>
                    {/if}
                  </div>
                </div>
                {#if canManage && member.role !== 'owner'}
                  <div class="tr-collab-actions">
                    <select
                      class="tr-collab-role-select"
                      aria-label={`${member.profile.name} ${$t('权限')}`}
                      value={member.role}
                      disabled={working}
                      onchange={event => changeRole(member, event.currentTarget)}
                    >
                      <option value="viewer">{$t('只读')}</option>
                      <option value="commenter">{$t('评论')}</option>
                      <option value="editor">{$t('编辑')}</option>
                    </select>
                    <button
                      type="button"
                      class="tr-collab-btn tr-collab-btn-text tr-collab-btn-danger"
                      disabled={working}
                      onclick={() => void changeMember(member, null)}
                    >
                      {$t('移除')}
                    </button>
                  </div>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  {/if}
</div>
