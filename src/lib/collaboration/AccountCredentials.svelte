<script lang="ts">
  import { locale, t } from '../i18n';
  import ProjectIcon from '../ProjectIcon.svelte';
  import ActionDialog from './ActionDialog.svelte';
  import SecretDialog from './SecretDialog.svelte';
  import ServiceQrDialog from './ServiceQrDialog.svelte';
  import {
    createInvite, listCredentials, revokeCredential, revokeOtherSessions, type Credential, type CredentialInfo,
  } from './client';
  import { formatCredentialExpiry, type ServiceConnection } from './connections';

  let {
    connection, invites = false, shareUrls = [], certificate, working, runTask, error = $bindable(),
    credentials = $bindable(), beforeLeave, removeSession,
  }: {
    connection: ServiceConnection;
    invites?: boolean;
    shareUrls?: string[];
    certificate?: string;
    working: boolean;
    runTask: (action: (signal: AbortSignal) => Promise<void>) => Promise<void>;
    error: string;
    credentials: CredentialInfo[];
    beforeLeave?: (connection: ServiceConnection) => Promise<void>;
    removeSession: (connection: ServiceConnection, signal: AbortSignal) => Promise<void>;
  } = $props();

  const items = $derived(credentials.filter(item => item.purpose === (invites ? 'invite' : 'session')));
  let issuedInvite = $state<Credential | null>(null);
  let revoking = $state<CredentialInfo | 'others' | null>(null);
  const currentSession = $derived(connection.kind === 'remote' ? connection.sessionId : null);

  async function load(signal: AbortSignal): Promise<void> {
    const list = await listCredentials(connection.remote);
    if (signal.aborted) return;
    credentials = list;
    if (issuedInvite && !list.some(item => item.id === issuedInvite?.id)) issuedInvite = null;
  }

  function toggle(event: Event): void {
    if ((event.currentTarget as HTMLDetailsElement).open) void runTask(load);
    else if (invites) issuedInvite = null;
  }

  function issueInvite(): void {
    if (!invites) return;
    void runTask(async signal => {
      const result = await createInvite(connection.remote);
      if (signal.aborted) return;
      issuedInvite = result;
      await load(signal);
    });
  }

  function revoke(item: CredentialInfo | 'others'): void {
    void runTask(async signal => {
      if (item === 'others') {
        await revokeOtherSessions(connection.remote);
      } else {
        const signOut = item.id === currentSession;
        if (signOut) await beforeLeave?.(connection);
        if (signal.aborted) return;
        await revokeCredential(item.id, connection.remote);
        if (signal.aborted) return;
        if (signOut) {
          await removeSession(connection, signal);
          if (!signal.aborted) revoking = null;
          return;
        }
      }
      if (signal.aborted) return;
      revoking = null;
      await load(signal);
    });
  }

  function close(): void {
    revoking = null;
    issuedInvite = null;
    error = '';
  }
</script>

<details class="tr-collab-details" ontoggle={toggle}>
  <summary>
    <ProjectIcon icon={invites ? 'lucide:ticket' : 'lucide:monitor-smartphone'} />
    {invites ? $t('邀请码') : $t('设备会话')}
  </summary>
  {#if invites}
    <div class="invite-toolbar">
      <span class="tr-collab-note">
        {items.length ? $t('{count} 个有效邀请码', { count: items.length }) : $t('暂无有效邀请码')}
      </span>
      <button type="button" class="tr-collab-btn" disabled={working} onclick={issueInvite}>
        {$t('签发邀请码')}
      </button>
    </div>
    {#if items.length}
      <ul class="invite-list">
        {#each items as item (item.id)}
          <li>
            <div class="invite-info">
              <code>{item.id.slice(0, 8)}</code>
              {#if item.expires}
                <span class="tr-collab-note">{$t('有效期至 {time}', { time: formatCredentialExpiry(item.expires, $locale) })}</span>
              {/if}
            </div>
            <button type="button" class="tr-collab-btn tr-collab-btn-text tr-collab-btn-danger" disabled={working}
              onclick={() => { error = ''; revoking = item; }}>{$t('撤销凭证')}</button>
          </li>
        {/each}
      </ul>
    {/if}
  {:else}
    <div class="tr-collab-details-body">
      {#if items.some(item => item.id !== currentSession)}
        <div class="tr-collab-actions">
          <button type="button" class="tr-collab-btn" disabled={working}
            onclick={() => { error = ''; revoking = 'others'; }}>{$t('撤销其他设备会话')}</button>
        </div>
      {/if}
      {#if items.length === 0}
        <p class="tr-collab-note">{$t('暂无有效会话')}</p>
      {:else}
        <div class="tr-collab-list">
          {#each items as item (item.id)}
            {@const isCurrent = currentSession === item.id}
            <div class="tr-collab-row">
              <div class="tr-collab-row-text">
                <strong>{item.deviceName || $t('设备会话')}</strong>
                {#if isCurrent}<span>{$t('当前设备')}</span>{/if}
                {#if item.platform}<span>{item.platform}</span>{/if}
                {#if item.createdAt}
                  <span>{$t('登录时间 {time}', { time: formatCredentialExpiry(item.createdAt, $locale) })}</span>
                {/if}
                {#if item.lastActiveAt}
                  <span>{$t('最近活跃 {time}', { time: formatCredentialExpiry(item.lastActiveAt, $locale) })}</span>
                {/if}
                <span>
                  {item.id.slice(0, 8)}
                  {#if item.expires}
                    {' '}{$t('有效期至 {time}', { time: formatCredentialExpiry(item.expires, $locale) })}
                  {/if}
                </span>
              </div>
              <div class="tr-collab-actions">
                <button type="button" class="tr-collab-btn tr-collab-btn-text tr-collab-btn-danger" disabled={working}
                  onclick={() => { error = ''; revoking = item; }}>{$t('撤销凭证')}</button>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</details>

{#if issuedInvite && shareUrls.length}
  <ServiceQrDialog urls={shareUrls} {certificate} invite={issuedInvite.token} {close} />
{:else if issuedInvite}
  <SecretDialog title={$t('邀请码')} description={$t('一次性邀请码（24 小时内有效）')}
    token={issuedInvite.token} {close} />
{:else if revoking}
  {@const item = revoking}
  <ActionDialog title={item === 'others' ? $t('撤销其他设备会话') : $t('撤销凭证')} busy={working} {error} {close}
    confirm={$t('确认撤销')} onConfirm={() => revoke(item)}>
    {#if item === 'others'}
      <p>{$t('「{name}」将在其他设备上退出登录，此设备保持登录。', { name: connection.profile.name })}</p>
    {:else if currentSession === item.id}
      <p>{$t('撤销后，此设备将退出登录。')}</p>
    {:else}
      <p>{$t('撤销后，{type}（{id}）将立即失效。', {
        type: item.purpose === 'invite' ? $t('邀请凭证') : $t('设备会话'), id: item.id.slice(0, 8),
      })}</p>
    {/if}
  </ActionDialog>
{/if}

<style>
  .invite-toolbar, .invite-list li, .invite-info {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .invite-toolbar, .invite-list li {
    justify-content: space-between;
    padding: 5px 6px;
  }
  .invite-toolbar { padding-bottom: 10px; }
  .invite-list {
    max-height: min(128px, 28dvh);
    overflow-y: auto;
    margin: 0 0 10px;
    padding: 0;
    list-style: none;
    border-radius: var(--control-radius, 5px);
    background: var(--surface);
  }
  .invite-list li + li { border-top: 1px solid var(--divider-color, var(--line)); }
  .invite-info { flex-wrap: wrap; gap: 2px 14px; padding-left: 6px; font-size: 12px; }
  @container (max-width: 320px) {
    .invite-info { flex-direction: column; align-items: flex-start; }
    .invite-list { max-height: min(97px, 28dvh); }
  }
</style>
