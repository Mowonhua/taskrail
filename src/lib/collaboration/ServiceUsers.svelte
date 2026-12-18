<script lang="ts">
  import { t } from '../i18n';
  import ProjectIcon from '../ProjectIcon.svelte';
  import AccountAvatar from './AccountAvatar.svelte';
  import ActionDialog from './ActionDialog.svelte';
  import { listUsers, revokeUserSessions, setUserDisabled, type ServiceUser } from './client';
  import type { ServiceConnection } from './connections';

  let { connection, working, runTask, error = $bindable(), onSessionsRevoked }: {
    connection: ServiceConnection;
    working: boolean;
    runTask: (action: (signal: AbortSignal) => Promise<void>) => Promise<void>;
    error: string;
    onSessionsRevoked?: (profileId: string) => Promise<void>;
  } = $props();

  let users = $state<ServiceUser[]>();
  const actions = $derived({
    enable: { title: $t('启用账户'), confirm: $t('确认启用') },
    disable: { title: $t('禁用账户'), confirm: $t('确认禁用') },
    revoke: { title: $t('撤销全部会话'), confirm: $t('确认撤销') },
  });
  let pending = $state<{ user: ServiceUser; action: keyof typeof actions } | null>(null);

  function setConfirmation(next: typeof pending): void {
    error = '';
    pending = next;
  }

  function load(event: Event): void {
    if (!(event.currentTarget as HTMLDetailsElement).open) return;
    void runTask(async signal => {
      users = undefined;
      const result = await listUsers(connection.remote);
      if (signal.aborted) return;
      users = result.filter(({ profile }) => profile.kind === 'user' && profile.id !== connection.profile.id);
    });
  }

  function apply(): void {
    if (!pending) return;
    const { user, action } = pending;
    const account = user.profile.id;
    void runTask(async signal => {
      if (action === 'revoke') {
        await revokeUserSessions(account, connection.remote);
      } else {
        await setUserDisabled(account, action === 'disable', connection.remote);
      }
      if (signal.aborted) return;
      if (action !== 'revoke') user.disabled = action === 'disable';
      pending = null;
      if (action !== 'enable') await onSessionsRevoked?.(account);
    });
  }
</script>

<details class="tr-collab-details" ontoggle={load}>
  <summary><ProjectIcon icon="lucide:users" />{$t('用户管理')}</summary>
  <div class="tr-collab-details-body">
    {#if users?.length === 0}
      <p class="tr-collab-note">{$t('暂无其他用户')}</p>
    {:else if users}
      <div class="tr-collab-list">
        {#each users as user (user.profile.id)}
          {@const action = user.disabled ? 'enable' : 'disable'}
          <div class="tr-collab-row">
            <div class="tr-collab-row-main">
              <AccountAvatar name={user.profile.name} avatar={user.profile.avatar} size="sm" />
              <div class="tr-collab-row-text">
                <strong>{user.profile.name}</strong>
                {#if user.disabled}<span>{$t('已禁用')}</span>{/if}
              </div>
            </div>
            <div class="tr-collab-actions">
              <button type="button" class="tr-collab-btn" disabled={working}
                onclick={() => setConfirmation({ user, action })}>
                {actions[action].title}
              </button>
              <button type="button" class="tr-collab-btn tr-collab-btn-text tr-collab-btn-danger" disabled={working}
                onclick={() => setConfirmation({ user, action: 'revoke' })}>{actions.revoke.title}</button>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>
</details>

{#if pending}
  {@const name = pending.user.profile.name}
  {@const action = pending.action}
  <ActionDialog busy={working} {error} close={() => setConfirmation(null)} onConfirm={apply}
    title={actions[action].title} confirm={actions[action].confirm}>
    {#if action === 'revoke'}
      <p>{$t('「{name}」将在所有设备上退出登录。', { name })}</p>
    {:else if action === 'enable'}
      <p>{$t('允许「{name}」重新登录此服务。', { name })}</p>
    {:else}
      <p>{$t('「{name}」将在所有设备上退出登录，启用前无法再次登录。', { name })}</p>
    {/if}
  </ActionDialog>
{/if}
