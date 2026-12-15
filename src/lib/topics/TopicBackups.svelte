<script lang="ts">
  import ProjectIcon from '../ProjectIcon.svelte';
  import Toast from '../Toast.svelte';
  /**
   * 文件职责：在次级设置中展示本机主题快照列表，提供立即备份、按条恢复与二次确认交互。
   * 定义范围：仅原生环境挂载；不直接访问 Tauri 或持久化细节，通过控制器执行写入屏障与重载。
   */
  import { onMount, tick } from 'svelte';
  import { dismissOnOutsidePress } from '../dialog';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
  import { formatBytes } from '../updater/format-bytes';
  import { formatBackupTime, type TopicBackup, type TopicBackupController } from './backups';

  interface Props {
    controller: TopicBackupController;
    configReady: boolean;
    busy: boolean;
  }

  let { controller, configReady, busy }: Props = $props();
  let cancelButton = $state<HTMLButtonElement>();
  let backups = $state<TopicBackup[]>([]);
  let loading = $state(false);
  let loaded = $state(false);
  let loadFailed = $state(false);
  let operating = $state(false);
  let creating = $state(false);
  let restoring = $state(false);
  let pendingRestore = $state<TopicBackup | null>(null);
  let restoreTrigger: HTMLButtonElement | null = null;
  let error = $state('');
  let destroyed = false;

  const locked = $derived(busy || operating);

  onMount(() => {
    void refreshList();
    return () => { destroyed = true; };
  });

  async function refreshList(): Promise<void> {
    loading = true;
    loadFailed = false;
    error = '';
    try {
      const items = await controller.list();
      if (destroyed) return;
      backups = [...items].sort((left, right) => right.createdAt - left.createdAt);
      loaded = true;
    } catch (cause) {
      if (destroyed) return;
      loadFailed = true;
      error = errorMessage(cause);
    } finally {
      if (!destroyed) loading = false;
    }
  }

  async function createBackup(): Promise<void> {
    if (locked || loading || !configReady || pendingRestore) return;
    operating = true;
    creating = true;
    error = '';
    try {
      const created = await controller.create();
      if (destroyed) return;
      backups = [created, ...backups.filter(item => item.id !== created.id)].sort((left, right) => right.createdAt - left.createdAt);
      loaded = true;
      loadFailed = false;
    } catch (cause) {
      if (!destroyed) error = errorMessage(cause);
    } finally {
      if (!destroyed) {
        operating = false;
        creating = false;
      }
    }
  }

  async function requestRestore(item: TopicBackup, trigger: HTMLButtonElement): Promise<void> {
    if (locked || !configReady) return;
    restoreTrigger = trigger;
    pendingRestore = item;
    error = '';
    await tick();
    cancelButton?.focus();
  }

  function cancelRestore(): void {
    if (locked) return;
    const trigger = restoreTrigger;
    pendingRestore = null;
    restoreTrigger = null;
    error = '';
    void tick().then(() => trigger?.focus());
  }

  function handleConfirmKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || locked) return;
    event.preventDefault();
    event.stopPropagation();
    cancelRestore();
  }

  async function confirmRestore(): Promise<void> {
    if (!pendingRestore || locked || !configReady) return;
    const target = pendingRestore;
    operating = true;
    restoring = true;
    error = '';
    try {
      await controller.restore(target.id);
    } catch (cause) {
      if (!destroyed) error = errorMessage(cause);
    } finally {
      if (!destroyed && !controller.writebackBlocked) {
        operating = false;
        restoring = false;
      }
    }
  }
</script>

<div class="settings-backups-body" tabindex="-1" data-first-field>
  <div class="settings-backups-actions">
    <h4>{$t('本地快照')}</h4>
    <button type="button" class="tr-collab-btn system-action" disabled={locked || loading || !configReady || !!pendingRestore} onclick={createBackup}>
      <ProjectIcon icon="lucide:plus" />{$t(creating ? '正在备份…' : '立即备份')}
    </button>
  </div>

  {#if error}<Toast message={error} />{/if}

  {#if loading && !loaded}
    <p class="settings-backup-empty" role="status">{$t('正在加载…')}</p>
  {:else if loadFailed}
    <button type="button" class="tr-collab-btn" disabled={locked} onclick={() => void refreshList()}>{$t('重试')}</button>
  {:else if backups.length > 0}
    <ul class="settings-backup-list" aria-label={$t('本地快照')}>
      {#each backups as item (item.id)}
        {@const formattedTime = formatBackupTime(item.createdAt)}
        <li class="settings-backup-row">
          <div class="settings-backup-meta">
            <time class="settings-backup-time" datetime={Number.isFinite(item.createdAt) && item.createdAt > 0 ? new Date(item.createdAt).toISOString() : undefined}>{formattedTime}</time>
            <div class="settings-backup-details">
              <span>{item.automatic ? $t('自动') : $t('手动')}</span>
              <span>{formatBytes(item.size)}</span>
            </div>
          </div>
          <button
            type="button"
            class="settings-backup-restore tr-collab-btn tr-collab-btn-text"
            data-backup-id={item.id}
            disabled={locked || !configReady}
            aria-label={$t('恢复 {time} 的备份', { time: formattedTime })}
            onclick={event => void requestRestore(item, event.currentTarget)}
          >
            {$t('恢复')}
          </button>
          {#if pendingRestore?.id === item.id}
            <div class="settings-backup-confirm" role="alertdialog" aria-labelledby="backup-restore-title" aria-describedby="backup-restore-desc" tabindex="-1"
              use:dismissOnOutsidePress={cancelRestore} onkeydowncapture={handleConfirmKeydown}>
              <p id="backup-restore-title" class="settings-backup-confirm-title">
                {$t('恢复到 {time} 的快照？', { time: formatBackupTime(pendingRestore.createdAt) })}
              </p>
              <p id="backup-restore-desc" class="settings-backup-confirm-desc">
                {$t('恢复前会先自动保留当前副本，完成后将重新加载应用。')}
              </p>
              <div class="modal-actions settings-backup-confirm-actions">
                <button type="button" bind:this={cancelButton} disabled={locked} onclick={cancelRestore}>{$t('取消')}</button>
                <button type="button" class="primary" disabled={locked || !configReady} onclick={confirmRestore}>
                  {$t(restoring ? '正在恢复…' : '确认恢复')}
                </button>
              </div>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  {:else if loaded}
    <p class="settings-backup-empty">{$t('暂无本地备份')}</p>
  {/if}
</div>
