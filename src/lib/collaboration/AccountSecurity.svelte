<script lang="ts">
  import { t } from '../i18n';
  import ActionDialog from './ActionDialog.svelte';
  import SecretDialog from './SecretDialog.svelte';
  import { changePassword, renewRecoveryCode, resetPassword, setLocalPassword, validatePassword } from './client';
  import { LOCAL_CONNECTION_ID, type ServiceConnection } from './connections';

  let { connection, working, runTask, error = $bindable(), onSaved }: {
    connection: ServiceConnection;
    working: boolean;
    runTask: (action: (signal: AbortSignal) => Promise<void>) => Promise<void>;
    error: string;
    onSaved: () => void;
  } = $props();

  const canRecover = $derived(connection.kind === 'remote' && connection.profile.id !== LOCAL_CONNECTION_ID);
  let resetting = $state(false);
  const needsOldPassword = $derived(connection.kind === 'remote' && !resetting);
  let oldPassword = $state('');
  let password = $state('');
  let confirm = $state<'reset' | 'renew' | null>(null);
  let recoveryCode = $state('');

  function setConfirmation(action: typeof confirm): void {
    error = '';
    confirm = action;
  }

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    if (resetting) setConfirmation('reset');
    else save();
  }

  function save(): void {
    void runTask(async signal => {
      const original = oldPassword;
      const next = password;
      oldPassword = '';
      password = '';
      confirm = null;
      validatePassword(next, 'new');
      if (connection.kind === 'local') {
        await setLocalPassword(next);
      } else if (resetting && canRecover) {
        await resetPassword(next, connection.remote);
      } else {
        validatePassword(original, 'current');
        await changePassword({ name: connection.profile.name, oldPassword: original, password: next }, connection.remote);
      }
      if (!signal.aborted) onSaved();
    });
  }

  function renew(): void {
    if (!canRecover || !connection.remote) return;
    const remote = connection.remote;
    void runTask(async signal => {
      const result = await renewRecoveryCode(remote);
      if (signal.aborted) return;
      confirm = null;
      recoveryCode = result.recoveryCode;
    });
  }
</script>

<form class="tr-auth-form" onsubmit={submit}>
  {#if needsOldPassword}
    <label class="tr-collab-field">
      <span>{$t('原密码')}</span>
      <input type="password" data-first-field bind:value={oldPassword} disabled={working} autocomplete="current-password" />
    </label>
  {/if}
  <label class="tr-collab-field">
    <span>{$t('新密码')}</span>
    <input type="password" data-first-field bind:value={password} disabled={working}
      placeholder={$t('至少 12 个字符')} autocomplete="new-password" />
  </label>
  <div class="tr-collab-actions">
    <p class="tr-collab-note">{$t('保存后，其他设备上的此账户将退出登录。')}</p>
    <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={working}>
      {resetting ? $t('重设密码') : $t('保存')}
    </button>
  </div>
</form>

{#if canRecover}
  <div class="tr-collab-actions">
    <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={working} onclick={() => {
      oldPassword = '';
      password = '';
      error = '';
      resetting = !resetting;
    }}>{resetting ? $t('使用原密码修改') : $t('在此设备重设密码')}</button>
    <button type="button" class="tr-collab-btn" disabled={working}
      onclick={() => setConfirmation('renew')}>{$t('重新生成恢复码')}</button>
  </div>
{/if}

{#if confirm === 'reset'}
  <ActionDialog title={$t('重设密码')} busy={working} {error} close={() => setConfirmation(null)}
    confirm={$t('确认重设')} onConfirm={save}>
    <p>{$t('使用此设备的登录状态重设「{name}」的密码，其他设备将退出登录。', { name: connection.profile.name })}</p>
  </ActionDialog>
{:else if confirm === 'renew'}
  <ActionDialog title={$t('重新生成恢复码')} busy={working} {error} close={() => setConfirmation(null)}
    confirm={$t('确认生成')} onConfirm={renew}>
    <p>{$t('生成新恢复码后，原恢复码将立即失效。')}</p>
  </ActionDialog>
{:else if recoveryCode}
  <SecretDialog title={$t('恢复码')} description={$t('恢复码仅显示一次，请妥善保存。')}
    token={recoveryCode} close={() => recoveryCode = ''} />
{/if}
