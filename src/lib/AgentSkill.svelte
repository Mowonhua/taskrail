<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { onMount, tick } from 'svelte';
  import ActionDialog from './collaboration/ActionDialog.svelte';
  import { errorMessage } from './errors';
  import { t } from './i18n';
  import ProjectIcon from './ProjectIcon.svelte';
  import { skillInstalled } from './onboarding';

  const labels = {
    absent: '未安装',
    current: '已是最新',
    outdated: '有可用更新',
    modified: '文件已被修改',
    missing: '文件已不存在',
    unmanaged: '已有非受管文件',
    unavailable: '位置不可用',
  } as const;
  interface Location {
    root: string;
    path: string;
    global: boolean;
    managed: boolean;
    status: keyof typeof labels;
    revision: string | null;
  }
  interface Overview {
    locations: Location[];
    selected: string | null;
  }
  type Operation = 'list' | 'browse' | 'install' | 'update' | 'uninstall' | 'forget' | 'open';

  let { busy = $bindable(), onInstalled }: { busy: boolean; onInstalled?: () => void } = $props();
  let locations = $state.raw<Location[]>([]);
  let confirmation = $state.raw<{ action: 'uninstall' | 'update'; location: Location }>();
  let error = $state('');
  let list: HTMLDivElement;

  onMount(() => { void run('list'); });

  async function run(action: Operation, location?: Location) {
    if (busy) return;
    busy = true;
    error = '';
    confirmation = undefined;
    try {
      const request = action === 'browse'
        ? { action, title: $t('选择 Skills 根目录') }
        : { action, root: location?.root, revision: location?.revision };
      const result = await invoke<Overview>('agent_skill', { request });
      locations = result.locations;
      if (skillInstalled(result)) onInstalled?.();
      if (result.selected) {
        await tick();
        const row = Array.from(list?.querySelectorAll<HTMLElement>('[data-root]') ?? [])
          .find(item => item.dataset.root === result.selected);
        row?.focus();
      }
    } catch (cause) {
      error = errorMessage(cause);
    } finally {
      busy = false;
    }
  }
</script>

<div class="skill-list" bind:this={list} tabindex="-1" data-first-field aria-busy={busy}>
  {#if !locations.length && busy}
    <p class="muted" role="status">{$t('正在检测…')}</p>
  {/if}
  {#each locations as location (location.root)}
    <div class="skill-row" data-root={location.root} tabindex="-1" role="group" aria-label={location.path}>
      <div class="details">
        {#if location.global}<strong>{$t('全局安装')}</strong>{/if}
        <code>{location.path}</code>
        {#if location.status !== 'absent'}
          <span class="muted">{$t(labels[location.status])}</span>
        {/if}
      </div>
      <div class="actions">
        {#if location.revision}
          <button type="button" class="icon-button" title={$t('打开文件夹')} aria-label={$t('打开文件夹')}
            disabled={busy} onclick={() => run('open', location)}>
            <ProjectIcon icon="lucide:folder-open" />
          </button>
        {/if}
        {#if location.status === 'absent' || location.status === 'missing'}
          <button type="button" class="tr-collab-btn tr-collab-btn-primary" disabled={busy}
            onclick={() => run('install', location)}>{$t(location.status === 'absent' ? '安装' : '重新安装')}</button>
        {:else if location.status === 'outdated'}
          <button type="button" class="tr-collab-btn tr-collab-btn-primary" disabled={busy}
            onclick={() => run('update', location)}>{$t('更新')}</button>
        {:else if location.status === 'modified'}
          <button type="button" class="tr-collab-btn" disabled={busy}
            onclick={() => confirmation = { action: 'update', location }}>{$t('覆盖更新')}</button>
        {/if}
        {#if location.managed}
          {#if location.revision}
            <button type="button" class="tr-collab-btn" disabled={busy}
              onclick={() => confirmation = { action: 'uninstall', location }}>{$t('卸载')}</button>
          {:else}
            <button type="button" class="tr-collab-btn" disabled={busy}
              onclick={() => run('forget', location)}>{$t('移除记录')}</button>
          {/if}
        {/if}
      </div>
    </div>
  {/each}
  {#if locations.length}
    <button type="button" class="tr-collab-btn tr-collab-btn-text browse" disabled={busy} onclick={() => run('browse')}>
      <ProjectIcon icon="lucide:plus" />{$t('选择其他安装位置')}
    </button>
  {/if}
  {#if error}
    <div class="actions">
      <p role="alert">{error}</p>
      <button type="button" class="tr-collab-btn" disabled={busy} onclick={() => run('list')}>{$t('刷新')}</button>
    </div>
  {/if}
</div>

{#if confirmation}
  {@const pending = confirmation}
  {@const remove = pending.action === 'uninstall'}
  <ActionDialog title={$t(remove ? '卸载 Agent Skill' : '覆盖更新')} {busy}
    close={() => confirmation = undefined} confirm={$t(remove ? '卸载' : '覆盖更新')}
    onConfirm={() => run(pending.action, pending.location)}>
    <p>{$t(remove ? '将删除此目录中的 SKILL.md。' : '将用内置版本替换 SKILL.md，本地修改将丢失。')}</p>
    <code>{pending.location.path}</code>
  </ActionDialog>
{/if}

<style>
  .skill-list { display: grid; min-width: 0; gap: 14px; font-size: 13px; outline: none; }
  .skill-row, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
  .skill-row { gap: 12px; padding-bottom: 14px; border-bottom: 1px solid var(--line); }
  .skill-row:focus { outline: 2px solid var(--accent); outline-offset: 3px; }
  .details { display: grid; gap: 5px; flex: 1 1 200px; min-width: 0; }
  .browse { justify-self: start; }
  code, p { overflow-wrap: anywhere; margin: 0; }
  code { font-size: 12px; user-select: text; }
  [role="alert"] { color: var(--danger); }
</style>
