<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { onMount, type Snippet } from 'svelte';
  import { clipboard } from './clipboard';
  import SettingsFlow from './collaboration/SettingsFlow.svelte';
  import { errorMessage } from './errors';
  import { t } from './i18n';
  import ProjectIcon from './ProjectIcon.svelte';
  import Toast from './Toast.svelte';

  interface CliStatus {
    development: boolean;
    build: string;
    agentPath: string;
    agentBuild: string | null;
    serverBuild: string | null;
    installation: 'ok' | 'missing' | 'outdated' | 'invalid';
    pathStatus: 'ok' | 'missing' | 'conflict' | 'development';
    resolvedPath: string | null;
    repairable: boolean;
    restartRequired: boolean;
  }

  const installationLabels = {
    ok: '已安装',
    missing: '缺少可执行文件',
    outdated: '版本不匹配',
    invalid: '可执行文件无效',
  } satisfies Record<CliStatus['installation'], string>;
  const pathLabels = {
    ok: '已命中',
    missing: '未命中',
    conflict: '路径冲突',
    development: '开发版不修改用户 PATH',
  } satisfies Record<CliStatus['pathStatus'], string>;

  let { home: systemHome, disabled }: { home: Snippet; disabled: boolean } = $props();
  let detailOpen = $state(false);
  let status = $state.raw<CliStatus>();
  let pending = $state<'cli_status' | 'cli_repair' | null>(null);
  let error = $state('');
  let copyMessage = $state('');

  const canRepair = $derived(status?.repairable && !status.development && (
    status.installation !== 'ok' || status.pathStatus === 'missing' || status.pathStatus === 'conflict'
  ));
  const summary = $derived.by(() => {
    if (!status) return error ? '检测失败' : '正在检测…';
    if (status.installation !== 'ok') return installationLabels[status.installation];
    if (status.development) return '开发版';
    if (status.pathStatus !== 'ok') return pathLabels[status.pathStatus];
    return status.restartRequired ? '需重启宿主' : '可用';
  });

  onMount(() => { void run('cli_status'); });

  async function run(command: 'cli_status' | 'cli_repair'): Promise<void> {
    if (pending || (command === 'cli_repair' && (disabled || !canRepair))) return;
    pending = command;
    error = '';
    try {
      status = await invoke<CliStatus>(command);
    } catch (cause) {
      if (command === 'cli_status') status = undefined;
      error = errorMessage(cause);
    } finally {
      pending = null;
    }
  }

  function openDetail(): void {
    detailOpen = true;
    void run('cli_status');
  }

  function closeDetail(): void {
    detailOpen = false;
    copyMessage = '';
  }

  async function copyPath(): Promise<void> {
    if (!status) return;
    try {
      await clipboard.writeText(status.agentPath);
      if (detailOpen) copyMessage = $t('已复制到剪贴板。');
    } catch (cause) {
      if (detailOpen) copyMessage = errorMessage(cause);
    }
  }
</script>

<SettingsFlow title={detailOpen ? $t('命令行工具') : ''} busy={disabled || pending === 'cli_repair'} back={closeDetail}>
  {#snippet home()}
    {@render systemHome()}
    <button type="button" class="tr-agent-profile-link" {disabled} onclick={openDetail}>
      <ProjectIcon icon="lucide:terminal" />
      {$t('命令行工具')}
      <span class="settings-manager-caption" aria-live="polite">{$t(summary)}</span>
      <ProjectIcon icon="lucide:chevron-right" />
    </button>
  {/snippet}
  {#snippet detail()}
    <div class="cli-detail" tabindex="-1" data-first-field>
      {#if pending === 'cli_status'}
        <p class="muted" role="status">{$t('正在检测…')}</p>
      {:else if status}
        <dl class="cli-status">
          <dt>{$t('安装状态')}</dt><dd>{$t(installationLabels[status.installation])}</dd>
          <dt>{$t('应用版本')}</dt><dd>{status.build}</dd>
          <dt>taskrail-agent</dt><dd>{status.agentBuild ?? $t('不可用')}</dd>
          <dt>taskrail-server</dt><dd>{status.serverBuild ?? $t('不可用')}</dd>
          <dt>{$t('用户 PATH')}</dt><dd>{$t(pathLabels[status.pathStatus])}</dd>
          {#if status.resolvedPath}
            <dt>{$t('PATH 解析路径')}</dt><dd><code>{status.resolvedPath}</code></dd>
          {/if}
          <dt>{$t('Agent 可执行文件')}</dt>
          <dd class="cli-path">
            <code>{status.agentPath}</code>
            <button type="button" class="icon-button" aria-label={$t('复制绝对路径')} title={$t('复制绝对路径')}
              disabled={disabled || pending === 'cli_repair'} onclick={copyPath}>
              <ProjectIcon icon="lucide:copy" />
            </button>
          </dd>
        </dl>
        {#if !status.development && !canRepair && status.installation !== 'ok'}
          <p class="muted" role="status">{$t('本机修复文件不可用，请重新安装 Taskrail。')}</p>
        {:else if !canRepair && status.pathStatus === 'conflict'}
          <p class="muted" role="status">{$t('系统 PATH 中有优先级更高的同名程序。可在 Bot 配置中使用上方绝对路径。')}</p>
        {:else if status.restartRequired}
          <p class="muted" role="status">{$t('请重启已打开的终端和 Agent 宿主，让它们读取更新后的 PATH。')}</p>
        {/if}
        {#if canRepair}
          <div class="tr-collab-actions">
            <button type="button" class="tr-collab-btn tr-collab-btn-primary" disabled={disabled || pending !== null} onclick={() => run('cli_repair')}>
              {$t(pending === 'cli_repair' ? '正在修复…' : '修复')}
            </button>
          </div>
        {/if}
      {/if}
      {#if error}<p class="cli-error" role="alert">{error}</p>{/if}
    </div>
    <Toast message={copyMessage} close={() => copyMessage = ''} />
  {/snippet}
</SettingsFlow>

<style>
  .tr-agent-profile-link {
    border-top: 1px solid var(--divider-color, var(--line));
  }
  .cli-detail {
    display: grid;
    gap: 14px;
    font-size: 13px;
  }
  .cli-status {
    display: grid;
    grid-template-columns: minmax(105px, auto) minmax(0, 1fr);
    gap: 12px 20px;
    align-items: baseline;
    margin: 0;
  }
  dd, p { margin: 0; overflow-wrap: anywhere; }
  .cli-path { display: flex; align-items: center; gap: 6px; }
  .cli-path button { flex-shrink: 0; }
  .cli-error { color: var(--danger); }
</style>
