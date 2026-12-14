<script lang="ts">
  import ThemeSelect from '../ThemeSelect.svelte';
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
    listMemberCandidates,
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
  let candidates = $state<Profile[] | null>(null);
  let members = $state<Member[]>([]);
  let inviteId = $state('');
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
    candidates = null;
    inviteId = '';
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
      role = nextRole;
      members = nextMembers;
      if (nextRole === 'owner') {
        loading = false;
        const accounts = await listMemberCandidates(topic, target);
        if (!signal.aborted) candidates = accounts;
      }
    } catch (cause) {
      if (!signal.aborted) {
        if (role === 'owner') candidates = [];
        error = formatShareError(cause);
      }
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
      const profile = member?.profile ?? candidates?.find(item => item.id === inviteId);
      if (!profile) return;
      const account = profile.id;
      await setTopicMember(topic, account, nextRole, target);
      if (signal.aborted) return;
      if (!member) inviteId = '';
      if (!nextRole) {
        if (candidates) candidates = [...candidates, profile].sort((a, b) => a.name.localeCompare(b.name));
        members = members.filter(item => item.profile.id !== account);
      } else if (member) {
        members = members.map(item => item.profile.id === account ? { ...item, role: nextRole } : item);
      } else {
        candidates = candidates?.filter(item => item.id !== account) ?? [];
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

  const roles: ShareableRole[] = ['viewer', 'commenter', 'editor'];
  const roleOptions = $derived(roles.map(value => ({ value, label: roleLabel(value) })));
  const avatars = $derived(new Map(candidates?.map(profile => [profile.id, profile.avatar])));
  const accounts = $derived((candidates ?? []).map(profile => ({ value: profile.id, label: profile.name })));

  function roleLabel(value: Role): string {
    if (value === 'owner') return $t('所有者');
    if (value === 'editor') return $t('编辑');
    if (value === 'commenter') return $t('评论');
    return $t('只读');
  }
</script>

<div class="tr-collab-panel tr-share-panel" role="region" aria-labelledby="tr-share-heading">
  <header class="tr-collab-heading">
    <div class="tr-share-title">
      <h2 id="tr-share-heading">{$t('共享成员')}</h2>
      <dl class="tr-share-context">
        <div><dt>{$t('共享主题')}</dt><dd title={topicName}>{topicName}</dd></div>
        {#if serviceLabel}
          <div><dt>{$t('当前服务')}</dt><dd title={serviceLabel}>{serviceLabel}</dd></div>
        {/if}
      </dl>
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
        <ThemeSelect
          id="share-account"
          label={$t('邀请账户')}
          placeholder={candidates === null ? $t('正在加载…') : accounts.length ? $t('选择账户') : $t('暂无可邀请账户')}
          searchLabel={$t('搜索账户')}
          emptyLabel={$t('没有匹配的账户')}
          options={accounts}
          bind:value={inviteId}
          disabled={working || !accounts.length}
        >
          {#snippet renderOption(option)}
            <span class="tr-share-account">
              <AccountAvatar name={option.label} avatar={avatars.get(option.value)} size="sm" />
              <span>{option.label}</span>
            </span>
          {/snippet}
        </ThemeSelect>
        <ThemeSelect id="share-role" label={$t('权限')} options={roleOptions} bind:value={inviteRole} disabled={working} />
        <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={working || !inviteId}>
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
                    <ThemeSelect
                      id={'share-role-' + member.profile.id}
                      label={member.profile.name + ' ' + $t('权限')}
                      value={member.role}
                      options={roleOptions}
                      disabled={working}
                      onselect={value => {
                        if (value !== member.role) void changeMember(member, value as ShareableRole);
                      }}
                    />
                    <button
                      type="button"
                      class="tr-collab-btn tr-collab-btn-text tr-collab-btn-danger"
                      disabled={working || candidates === null}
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
