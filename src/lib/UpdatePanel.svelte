<script lang="ts">
  import ProjectIcon from './ProjectIcon.svelte';
  import Toast from './Toast.svelte';
  /**
   * 文件职责：呈现更新进度与用户操作入口。
   * 定义范围：更新状态展示、事件契约与更新说明渲染；网络、安装与保存由应用协调。
   */
  import { t } from './i18n';
  import type { Action } from 'svelte/action';
  import type { UpdateStatus } from './updater/contracts';
  import { renderReleaseNotes } from './updater/release-notes';
  import { formatBytes } from './updater/format-bytes';
  /**
   * 结构职责：绑定应用持有的更新状态与持久化偏好。
   * 字段说明：操作回调由更新协调器提供，偏好修改由应用保存；onOpenLink 走应用统一外链通道。
   * 约束条件：浏览器预览不调用原生更新，安装期间禁止重复操作。
   */
  interface Props {
    supported: boolean; mobile?: boolean; currentVersion: string; status: UpdateStatus;
    autoCheck: boolean; autoDownload: boolean;
    onCheck: () => void; onDownload: () => void; onInstall: () => void; onRetry: () => void;
    onPreferences: (autoCheck: boolean, autoDownload: boolean) => void;
    onOpenLink: (url: string) => void;
  }
  let { supported, mobile = false, currentVersion, status, autoCheck, autoDownload, onCheck, onDownload, onInstall, onRetry, onPreferences, onOpenLink }: Props = $props();
  const progress = $derived(status.totalBytes ? Math.min(100, Math.floor((status.downloadedBytes ?? 0) / status.totalBytes * 100)) : undefined);
  const downloadSize = $derived(status.downloadedBytes === undefined ? '' : status.totalBytes ? `${formatBytes(status.downloadedBytes)} / ${formatBytes(status.totalBytes)}` : formatBytes(status.downloadedBytes));
  const downloadSpeed = $derived(status.bytesPerSecond === undefined ? '' : `${formatBytes(status.bytesPerSecond)}/s`);
  /**
   * 挂载时渲染一次，候选更新变化时整体替换内容；渲染产物是安全 DOM，不经过 innerHTML。
   * 点击代理到应用的外链通道：说明文本来自远端，href 已在渲染时做过协议白名单。
   */
  const renderMarkdown: Action<HTMLDivElement, string> = (node, body) => {
    const render = (source: string) => node.replaceChildren(renderReleaseNotes(source));
    const click = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest('a[href]');
      if (!link) return;
      event.preventDefault();
      onOpenLink(link.getAttribute('href')!);
    };
    node.addEventListener('click', click);
    render(body);
    return { update: render, destroy: () => node.removeEventListener('click', click) };
  };
</script>

<div class="update-overview">
  <div class="update-info">
    <p class="update-version">{$t('当前版本')} <span>{currentVersion}</span></p>
    {#if supported}
      <div class="update-status" role="status" aria-live="polite">
        {#if status.kind === 'checking'}<p>{$t('正在检查更新…')}</p>
        {:else if status.kind === 'available'}<p>{$t('发现新版本 {version}', { version: status.version ?? '' })}</p>
        {:else if status.kind === 'downloading'}
          <div class="download-stats">
            <span>{$t('正在下载 {version}…', { version: status.version ?? '' })}</span>
            {#if downloadSize || downloadSpeed}
              <span class="download-metrics">
                {#if downloadSize}<span class="download-size">{downloadSize}</span>{/if}
                {#if downloadSpeed}<span class="download-speed">{downloadSpeed}</span>{/if}
              </span>
            {/if}
          </div>
          <div class="download-bar" role="progressbar" aria-label={$t('更新下载进度')} aria-valuemin="0" aria-valuemax="100" aria-valuenow={progress}>
            <span class="download-bar-fill" class:download-bar-pending={progress === undefined} style:width={progress === undefined ? '40%' : `${progress}%`}></span>
          </div>
        {:else if status.kind === 'ready'}<p>{$t('新版本 {version} 已准备好安装。', { version: status.version ?? '' })}</p>
        {:else if status.kind === 'installing'}<p>{$t('正在保存文档并安装更新，请稍候…')}</p>
        {:else if status.kind === 'error'}<Toast message={$t('更新未完成：{message}', { message: status.message ?? '' })} />{/if}
      </div>
    {:else}
      <p class="update-status">{$t('检测与自动更新仅在应用中可用。')}</p>
    {/if}
  </div>
  {#if supported}
    {#if ['idle', 'current', 'checking'].includes(status.kind)}
      <button type="button" class="tr-collab-btn system-action" class:checking={status.kind === 'checking'}
        disabled={status.kind === 'checking'} onclick={onCheck}>
        <ProjectIcon icon="lucide:refresh-cw" />{$t('检查更新')}
      </button>
    {:else if status.kind === 'available'}
      <button type="button" class="tr-collab-btn system-action" onclick={onDownload}>
        <ProjectIcon icon="lucide:download" />{$t('下载更新')}
      </button>
    {:else if status.kind === 'ready'}
      <button type="button" class="tr-collab-btn system-action" onclick={onInstall}>
        <ProjectIcon icon="lucide:package-check" />{$t(mobile ? '安装更新' : '安装并重启')}
      </button>
    {:else if status.kind === 'error'}
      <button type="button" class="tr-collab-btn system-action" onclick={onRetry}>
        <ProjectIcon icon="lucide:rotate-cw" />{$t('重试')}
      </button>
    {/if}
  {/if}
</div>

{#if supported}
  <label class="settings-row check-label update-option">
    {$t('启动时检查更新')}
    <span class="update-control">
      <input type="checkbox" role="switch" aria-label={$t('启动时检查更新')} checked={autoCheck} disabled={status.kind === 'installing'} onchange={event => onPreferences(event.currentTarget.checked, autoDownload)}/>
      <span class="settings-switch-track" aria-hidden="true"><span class="settings-switch-thumb"></span></span>
    </span>
  </label>
  <label class="settings-row check-label update-option">
    {$t('自动下载更新')}
    <span class="update-control">
      <input type="checkbox" role="switch" aria-label={$t('自动下载更新')} checked={autoDownload} disabled={status.kind === 'installing'} onchange={event => onPreferences(autoCheck, event.currentTarget.checked)}/>
      <span class="settings-switch-track" aria-hidden="true"><span class="settings-switch-thumb"></span></span>
    </span>
  </label>
  {#if status.body}
    <details class="release-notes">
      <summary class="release-notes-summary">{$t('更新说明')}<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg></summary>
      <div class="release-notes-body" use:renderMarkdown={status.body}></div>
    </details>
  {/if}
{/if}

<style>
  .update-overview {
    display: grid;
    justify-items: center;
    gap: 16px;
    padding: 4px 0 24px;
    text-align: center;
  }
  .update-info { width: 100%; min-width: 0; overflow-wrap: anywhere; }
  .update-version { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.5; }
  .update-version span {
    display: block;
    margin-top: 4px;
    color: var(--ink);
    font-size: 26px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1.3;
  }
  .update-overview .system-action { min-width: 136px; padding-inline: 20px; }
  @media (prefers-reduced-motion: no-preference) {
    .checking :global(.project-icon) { animation: check-spin 1s linear infinite; }
    @keyframes check-spin { to { transform: rotate(360deg); } }
  }
  .update-option {
    grid-template-columns: minmax(0, 1fr) auto;
    color: var(--ink);
    font-size: 13px;
    cursor: pointer;
  }
  .update-overview + .update-option { border-top: 1px solid var(--divider-color, var(--line)); }
  .update-option:has(input:disabled) {cursor:default;color:var(--muted)}
  .update-control {position:relative;display:inline-flex}
  /* 原生复选框保留焦点与 Space/整行点击语义；轨道只负责视觉，不另建交互状态。 */
  .update-control input {position:absolute;width:1px;height:1px;margin:0;padding:0;clip-path:inset(50%);overflow:hidden;white-space:nowrap}
  .update-option:hover input:not(:disabled) + :global(.settings-switch-track) {border-color:var(--accent)}
  .update-status {margin:4px 0 0;color:var(--muted);font-size:12px;line-height:1.65}
  .update-status p {margin:0}
  .update-status:empty {display:none}
  .download-stats { text-align: start; }
  .download-stats, .download-metrics {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 4px 10px;
  }
  .download-stats { margin-bottom: 8px; }
  .download-metrics { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .download-size { color: var(--ink); }
  .download-speed { color: var(--accent); }
  .download-bar {height:6px;border-radius:var(--control-radius,6px);background:var(--field-background,var(--surface-alt));box-shadow:var(--field-shadow,none);overflow:hidden}
  .download-bar-fill {display:block;height:100%;border-radius:inherit;background:var(--accent);transition:width .2s ease}
  /* 服务器未给出总大小时进度不可定量，用往返滑动表达进行中状态。 */
  .download-bar-pending {animation:download-pending 1.2s ease-in-out infinite alternate}
  @keyframes download-pending {from {transform:translateX(-40%)}to {transform:translateX(190%)}}
  @media (prefers-reduced-motion:reduce) {.download-bar-pending {animation:none}}
  /* 折叠行沿用设置面板的摘要模式：箭头随展开旋转，悬停与展开态转强调色。 */
  .release-notes {margin-top:10px;border-top:1px solid var(--divider-color,var(--line))}
  .release-notes-summary {display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:52px;cursor:pointer;list-style:none;font-size:13px;user-select:none;transition:color .15s}
  .release-notes-summary::-webkit-details-marker {display:none}
  .release-notes-summary:hover,.release-notes[open] .release-notes-summary {color:var(--accent)}
  .release-notes-summary:focus-visible {outline:2px solid var(--accent);outline-offset:3px;border-radius:var(--control-radius,5px)}
  .release-notes-summary>svg {flex-shrink:0;color:var(--muted);transition:transform .15s}
  .release-notes[open] .release-notes-summary>svg {transform:rotate(90deg)}
  .release-notes-body {padding-bottom:6px;overflow-x:auto;overflow-wrap:anywhere;color:var(--muted);font-size:12px;line-height:1.7}
  .release-notes-body :global(:is(h1,h2,h3,h4,h5,h6)) {margin:14px 0 6px;font-size:12px;font-weight:600;color:var(--ink);line-height:1.5}
  .release-notes-body :global(h1) {font-size:13px}
  .release-notes-body :global(:is(h1,h2,h3,h4,h5,h6):first-child) {margin-top:0}
  .release-notes-body :global(p) {margin:0 0 8px}
  .release-notes-body :global(:is(ul,ol)) {margin:0 0 8px;padding-left:18px}
  .release-notes-body :global(li) {margin:2px 0}
  .release-notes-body :global(a) {color:var(--accent);text-decoration:none}
  .release-notes-body :global(a:hover) {text-decoration:underline;text-underline-offset:3px}
  .release-notes-body :global(:is(strong,em)) {color:var(--ink)}
  .release-notes-body :global(code) {font-family:ui-monospace,Consolas,monospace;font-size:11px;background:var(--surface-alt);border-radius:4px;padding:1px 4px}
  .release-notes-body :global(pre) {margin:0 0 8px;padding:10px 12px;overflow:auto;background:var(--surface-alt);border-radius:var(--control-radius,6px)}
  .release-notes-body :global(pre code) {padding:0;background:none}
  .release-notes-body :global(blockquote) {margin:0 0 8px;padding-left:10px;border-left:2px solid var(--line)}
  .release-notes-body :global(hr) {border:0;border-top:1px solid var(--line);margin:12px 0}
  .release-notes-body :global(img) {display:block;max-width:100%;margin:8px 0;border-radius:5px}
  .release-notes-body :global(input[type=checkbox]) {margin:0 6px 0 0;accent-color:var(--accent);vertical-align:-1px}
  .release-notes-body :global(table) {border-collapse:collapse;margin:0 0 8px}
  .release-notes-body :global(:is(th,td)) {border:1px solid var(--line);padding:4px 8px}
  .release-notes-body :global(th) {font-weight:600;color:var(--ink)}
  .release-notes-body :global(:is(p,ul,ol,blockquote,pre,table,hr,h1,h2,h3,h4,h5,h6):last-child) {margin-bottom:0}
</style>
