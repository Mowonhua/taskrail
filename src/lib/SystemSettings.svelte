<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { onMount, untrack, type Snippet } from 'svelte';
  import TopicBackups from './topics/TopicBackups.svelte';
  import AgentSkill from './AgentSkill.svelte';
  import { cliReady } from './onboarding';
  import type { TopicBackupController } from './topics/backups';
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

  let { directUpdate, initialTool, onInstalled, restoreGuide, updatePanel, updateSummary, desktop, showCliTools, backups, archivePanel, backupBusy, configReady }: {
    restoreGuide?: () => void;
    initialTool?: '命令行工具' | 'Agent Skill';
    onInstalled?: (id: 'cli' | 'skill') => void;
    desktop: boolean;
    directUpdate: boolean;
    updatePanel?: Snippet;
    updateSummary?: string;
    showCliTools: boolean;
    backups?: TopicBackupController;
    archivePanel?: Snippet;
    backupBusy: boolean;
    configReady: boolean;
  } = $props();

  type Section = '更新' | '命令行工具' | 'Agent Skill' | '数据备份' | '归档任务';
  let skillBusy = $state(false);
  let section = $state<Section | null>(untrack(() => directUpdate ? '更新' : initialTool ?? null));
  let status = $state.raw<CliStatus>();
  let pending = $state<'cli_status' | 'cli_repair' | null>(null);
  let error = $state('');
  let copyMessage = $state('');

  const canRepair = $derived(status?.repairable && !status.development && (
    status.installation !== 'ok' || status.pathStatus === 'missing' || status.pathStatus === 'conflict'
  ));
  const cliSummary = $derived.by(() => {
    if (!status) return error ? '检测失败' : '正在检测…';
    if (status.installation !== 'ok') return installationLabels[status.installation];
    if (status.development) return '开发版';
    if (status.pathStatus !== 'ok') return pathLabels[status.pathStatus];
    return status.restartRequired ? '需重启宿主' : '可用';
  });

  onMount(() => { if (showCliTools) void run('cli_status'); });

  async function run(command: 'cli_status' | 'cli_repair'): Promise<void> {
    if (pending || (command === 'cli_repair' && (backupBusy || !canRepair))) return;
    pending = command;
    error = '';
    try {
      status = await invoke<CliStatus>(command);
      if (cliReady(status)) onInstalled?.('cli');
    } catch (cause) {
      if (command === 'cli_status') status = undefined;
      error = errorMessage(cause);
    } finally {
      pending = null;
    }
  }

  function openDetail(next: Section): void {
    section = next;
    if (next === '命令行工具') void run('cli_status');
  }

  function closeDetail(): void {
    section = null;
    copyMessage = '';
  }

  async function copyPath(): Promise<void> {
    if (!status) return;
    try {
      await clipboard.writeText(status.agentPath);
      if (section === '命令行工具') copyMessage = $t('已复制到剪贴板。');
    } catch (cause) {
      if (section === '命令行工具') copyMessage = errorMessage(cause);
    }
  }
</script>

{#snippet entry(label: Section, icon: string, caption?: string)}
  <button type="button" class="tr-agent-profile-link" disabled={backupBusy} onclick={() => openDetail(label)}>
    <ProjectIcon {icon} />
    <span>{$t(label)}</span>
    <span class="settings-manager-caption">{caption ?? ''}</span>
    <ProjectIcon icon="lucide:chevron-right" />
  </button>
{/snippet}

<SettingsFlow title={section ? $t(section) : ''} busy={backupBusy || skillBusy || pending === 'cli_repair'} back={closeDetail}>
  {#snippet home()}
    <section class="settings-section" aria-labelledby="settings-system-heading">
      <h3 id="settings-system-heading">{$t('系统')}</h3>
      {@render entry('更新', 'lucide:refresh-cw', updateSummary)}
      {#if showCliTools}
        {@render entry('命令行工具', 'lucide:terminal', $t(cliSummary))}
      {/if}
      {#if desktop}
        {@render entry('Agent Skill', 'lucide:book-open')}
      {/if}
      {#if backups}
        {@render entry('数据备份', 'lucide:database-backup')}
      {/if}
      {#if archivePanel}
        {@render entry('归档任务', 'lucide:archive')}
      {/if}
      {#if restoreGuide}
        <button type="button" class="tr-agent-profile-link" disabled={backupBusy} onclick={restoreGuide}>
          <ProjectIcon icon="lucide:list-checks" />
          <span>{$t('重新显示新手引导')}</span>
        </button>
      {/if}
    </section>
  {/snippet}
  {#snippet detail()}
    {#if section === '更新'}
      <div class="system-detail" tabindex="-1" data-first-field>
        {@render updatePanel?.()}
      </div>
    {:else if section === 'Agent Skill' && desktop}
      <AgentSkill bind:busy={skillBusy} onInstalled={() => onInstalled?.('skill')} />
    {:else if section === '数据备份' && backups}
      <TopicBackups controller={backups} {configReady} busy={backupBusy} />
    {:else if section === '归档任务'}
      {@render archivePanel?.()}
    {:else if section === '命令行工具' && showCliTools}
      {@render cliDetail()}
    {/if}
  {/snippet}
</SettingsFlow>

{#snippet cliDetail()}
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
            disabled={backupBusy || pending === 'cli_repair'} onclick={copyPath}>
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
          <button type="button" class="tr-collab-btn tr-collab-btn-primary" disabled={backupBusy || pending !== null} onclick={() => run('cli_repair')}>
            {$t(pending === 'cli_repair' ? '正在修复…' : '修复')}
          </button>
        </div>
      {/if}
    {/if}
    {#if error}<p class="cli-error" role="alert">{error}</p>{/if}
  </div>
  <Toast message={copyMessage} close={() => copyMessage = ''} />
{/snippet}

<style>
  .settings-manager-caption { text-align: end; overflow-wrap: anywhere; }
  .tr-agent-profile-link :global(.project-icon:last-child svg) { width: 14px; height: 14px; }
  .system-detail:focus, .cli-detail:focus { outline: none; }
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
