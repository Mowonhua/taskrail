<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import ProjectIcon from './ProjectIcon.svelte';
  import type { CanvasPreviewDensity, Preferences } from './contracts';
  import type { ThemeDefinition, ThemePalette } from './themes';
  import type { WindowMaterial } from './window-material';
  import { locale, t, type LocalePreference } from './i18n';
  import { builtInThemes } from './themes';
  import { composeFontStack, DEFAULT_FONT_STACK, GENERIC_FAMILIES, parseFontStack, probeFontInstalled, quoteFontFamily } from './font-stack';
  import FontSelect from './FontSelect.svelte';
  import ThemeSelect from './ThemeSelect.svelte';
  import SystemSettings from './SystemSettings.svelte';
  import type { TopicBackupController } from './topics/backups';

  interface Props {
    preferences: Preferences;
    themes: ThemeDefinition[];
    selectedTheme: ThemeDefinition;
    material: WindowMaterial;
    desktop: boolean;
    configReady: boolean;
    importBusy: boolean;
    exportBusy: boolean;
    canRemoveTheme: boolean;
    onImport: (event: Event) => Promise<void>;
    onExport: () => Promise<void>;
    onRemove: () => void;
    startPage: 'appearance' | 'account' | 'services' | 'system' | 'updates' | 'agents' | 'cli' | 'skill';
    onInstalled?: (id: 'cli' | 'skill') => void;
    restoreGuide?: () => void;
    showServices: boolean;
    showAgents: boolean;
    servicePanel?: Snippet<['account' | 'services']>;
    agentPanel?: Snippet;
    archivePanel?: Snippet;
    updatePanel?: Snippet;
    updateSummary?: string;
    showCliTools?: boolean;
    backups?: TopicBackupController;
    backupBusy?: boolean;
  }

  let {
    preferences = $bindable(), themes, selectedTheme, material, desktop, configReady,
    importBusy, exportBusy, canRemoveTheme, onImport, onExport, onRemove,
    startPage, onInstalled, restoreGuide, showServices, showAgents, servicePanel, agentPanel, archivePanel, updatePanel, updateSummary, showCliTools = false, backups, backupBusy = false,
  }: Props = $props();

  const modes = $derived([
    { value: 'system', label: $t('跟随系统') },
    { value: 'light', label: $t('浅色') },
    { value: 'dark', label: $t('深色') },
  ] as const);
  const pages = $derived([
    { id: 'appearance', label: $t('外观'), compact: $locale === 'en' ? 'Look' : $t('外观'), icon: 'lucide:palette' },
    { id: 'reading', label: $t('编辑器'), icon: 'lucide:book-open' },
    ...(showServices ? [
      { id: 'account', label: $t('账户'), icon: 'lucide:user-round' },
      { id: 'services', label: $t('服务'), icon: 'lucide:cloud' },
    ] : []),
    ...(showAgents ? [{ id: 'agents', label: 'Agent', icon: 'lucide:bot' }] : []),
    { id: 'system', label: $t('系统'), icon: 'lucide:settings-2' },
  ]);
  let selected = $state<string>(untrack(() => startPage));
  export function openAccount() {
    selected = 'account';
  }
  const page = $derived(pages.find(item => item.id === (['updates', 'cli', 'skill'].includes(selected) ? 'system' : selected)) ?? pages[0]);

  function navigate(event: KeyboardEvent, index: number) {
    const keys: Record<string, number> = {
      ArrowUp: index - 1, ArrowLeft: index - 1, ArrowDown: index + 1, ArrowRight: index + 1,
      Home: 0, End: pages.length - 1,
    };
    if (!(event.key in keys) || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const next = (keys[event.key] + pages.length) % pages.length;
    const current = event.currentTarget as HTMLButtonElement;
    current.parentElement?.querySelectorAll('button')[next]?.focus();
    selected = pages[next].id;
  }

  let helpDetails = $state<HTMLDetailsElement>();
  let themeInput = $state<HTMLInputElement>();
  const transparencyAvailable = $derived(desktop && material === 'acrylic');
  /** 当前字体栈的槽位视图；手动输入与选择器共用同一字符串真源。 */
  const fontSlots = $derived(parseFontStack(preferences.fontFamily));
  /** 字体栈偏离默认值时提供一键恢复；空栈同样视为默认以外的状态。 */
  const fontStackModified = $derived(preferences.fontFamily !== DEFAULT_FONT_STACK);
  const paragraphIndentLabel = $derived(preferences.paragraphIndent > 0 ? `${preferences.paragraphIndent} ${$t('字符')}` : $t('关闭'));

  function replaceNamedSlot(index: number, family: string | null): void {
    const { named, generic } = parseFontStack(preferences.fontFamily);
    const next = [...named];
    if (family === null) {
      if (index < next.length) next.splice(index, 1);
    } else if (index < next.length) {
      next[index] = family;
    } else {
      next.push(family);
    }
    preferences.fontFamily = composeFontStack(next, generic);
  }

  function setGenericFamily(generic: string | null): void {
    preferences.fontFamily = composeFontStack(fontSlots.named, generic);
  }

  function onChipsWheel(event: WheelEvent): void {
    const chips = event.currentTarget as HTMLDivElement;
    const maxScroll = chips.scrollWidth - chips.clientWidth;
    if (maxScroll <= 0 || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    const target = chips.scrollLeft + event.deltaY;
    if ((target <= 0 && chips.scrollLeft <= 0) || (target >= maxScroll && chips.scrollLeft >= maxScroll)) return;
    event.preventDefault();
    chips.scrollLeft = Math.max(0, Math.min(maxScroll, target));
  }

  function handleHelpKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !helpDetails?.open) return;
    event.preventDefault(); event.stopPropagation();
    helpDetails.open = false;
    helpDetails.querySelector<HTMLElement>('summary')?.focus();
  }

  function dismissHelp(event: PointerEvent): void {
    if (helpDetails?.open && event.target instanceof Node && !helpDetails.contains(event.target)) helpDetails.open = false;
  }
</script>

<svelte:window onpointerdown={dismissHelp}/>

{#snippet sample(palette: ThemePalette)}
  <span class="mode-sample" style:background={palette.canvas} style:color={palette.ink}>
    <span style:background={palette.sidebar} style:border-color={palette.line}>
      <i style:background={palette.accent}></i>
    </span>
    <span><i></i><i></i><i></i></span>
  </span>
{/snippet}

<div class="settings-panel">
  <div class="settings-sidebar">
    <h2 id="dialog-title">{$t('设置')}</h2>
    <nav class="settings-nav" aria-labelledby="dialog-title" inert={backupBusy}>
      {#each pages as item, index (item.id)}
        <button type="button" class="nav-item" class:nav-active={page.id === item.id} data-page={item.id}
          aria-label={item.label} aria-current={page.id === item.id ? 'page' : undefined}
          onclick={() => selected = item.id} onkeydown={event => navigate(event, index)}>
          <ProjectIcon icon={item.icon} />
          <span class="settings-full-label">{item.label}</span>
          <span class="settings-short-label">{item.compact ?? item.label}</span>
        </button>
      {/each}
    </nav>
  </div>
  {#key selected}
    <div class="settings-content">
      {#if page.id === 'appearance'}
        <section class="settings-section" aria-labelledby="settings-interface-heading">
          <h3 id="settings-interface-heading">{$t('界面')}</h3>
          <ThemeSelect inline id="settings-locale" label={$t('语言')} bind:value={() => preferences.locale ?? 'zh-CN', value => preferences.locale = value as LocalePreference}
            options={[{ value: 'zh-CN', label: '简体中文' }, { value: 'en', label: 'English' }, { value: 'system', label: $t('跟随系统') }]} />
          <ThemeSelect inline id="settings-theme" label={$t('主题')} bind:value={() => preferences.themeId ?? 'paper', value => preferences.themeId = value}
            options={themes.map(theme => ({ value: theme.id, label: builtInThemes.some(builtIn => builtIn.id === theme.id) ? $t(theme.name) : theme.name }))} />
          <fieldset id="settings-mode">
            <legend>{$t('明暗模式')}</legend>
            <div class="mode-options">
              {#each modes as mode (mode.value)}
                <label class="mode-choice">
                  <input type="radio" name="theme-mode" value={mode.value} bind:group={preferences.theme} />
                  <span class="mode-preview" aria-hidden="true">
                    {#if mode.value === 'system'}
                      {@render sample(selectedTheme.light)}
                      {@render sample(selectedTheme.dark)}
                    {:else}
                      {@render sample(selectedTheme[mode.value])}
                    {/if}
                  </span>
                  {mode.label}
                </label>
              {/each}
            </div>
          </fieldset>

          <div class="settings-row settings-transparency-row">
            <div class="settings-label-with-help">
              <label for="settings-keep-transparent-on-blur">{$t('窗口失焦时保持透明')}</label>
              <details class="settings-help" bind:this={helpDetails}>
                <summary aria-label={$t('关于窗口透明')} title={$t('关于窗口透明')} onkeydown={handleHelpKeydown}><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="10" cy="10" r="7.3"/><path d="M10 9v5"/><circle cx="10" cy="6.1" r=".6" fill="currentColor" stroke="none"/></svg></summary>
                <div id="settings-transparency-help" class="settings-help-popup" role="note">
                  <p>{$t('开启后，窗口失去焦点仍保持透明模糊；关闭时使用系统默认效果。')}</p>
                  {#if !desktop}<p>{$t('浏览器预览不支持原生窗口透明，请在 Windows 桌面版使用。')}</p>
                  {:else if material !== 'acrylic'}<p>{$t('请选择支持玻璃窗口效果的主题，例如液态玻璃或磨砂玻璃。')}</p>{/if}
                </div>
              </details>
            </div>
            <div class="settings-switch-control">
              <span class="settings-switch-status" aria-hidden="true">{!desktop ? $t('仅桌面版') : material !== 'acrylic' ? $t('仅玻璃主题') : preferences.keepTransparentOnBlur ? $t('开启') : $t('关闭')}</span>
              <label class="settings-switch" class:settings-switch-disabled={!transparencyAvailable}>
                <input id="settings-keep-transparent-on-blur" type="checkbox" role="switch" aria-describedby="settings-transparency-help" disabled={!transparencyAvailable} bind:checked={preferences.keepTransparentOnBlur}/>
                <span class="settings-switch-track" aria-hidden="true"><span class="settings-switch-thumb"></span></span>
              </label>
            </div>
          </div>
          <div class="settings-row"><label for="settings-topic-sort">{$t('按最后更新时间排列侧栏主题')}</label><div class="settings-switch-control"><label class="settings-switch"><input id="settings-topic-sort" type="checkbox" role="switch" bind:checked={preferences.sortTopicsByUpdate}/><span class="settings-switch-track" aria-hidden="true"><span class="settings-switch-thumb"></span></span></label></div></div>
        </section>
        <details class="settings-theme-manager">
          <summary><span>{$t('主题管理')}</span><span class="settings-manager-caption">{$t('导入与导出')}</span><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg></summary>
          <div class="settings-theme-actions file-buttons">
            <input class="offscreen" type="file" accept=".json,application/json" aria-label={$t('导入主题文件')} bind:this={themeInput} onchange={onImport}/>
            <button disabled={importBusy || !configReady} onclick={() => themeInput?.click()}>{$t(importBusy ? '正在导入…' : '导入主题')}</button>
            <button disabled={exportBusy || !configReady} onclick={onExport}>{$t('下载主题模板')}</button>
            {#if canRemoveTheme}<button onclick={onRemove}>{$t('移除主题')}</button>{/if}
          </div>
        </details>
      {:else if page.id === 'reading'}
        <section class="settings-section" aria-labelledby="settings-reading-heading">
          <h3 id="settings-reading-heading">{$t('正文')}</h3>
          <div class="settings-row"><label for="settings-font-size">{$t('字号')}</label><div class="settings-range-control"><input id="settings-font-size" type="range" min="13" max="24" step="1" bind:value={preferences.fontSize}/><output for="settings-font-size">{preferences.fontSize} px</output></div></div>
          <div class="settings-row"><label for="settings-content-width">{$t('正文宽度')}</label><div class="settings-range-control"><input id="settings-content-width" type="range" min="640" max="960" step="20" bind:value={preferences.contentWidth}/><output for="settings-content-width">{preferences.contentWidth} px</output></div></div>
          <div class="settings-row"><label for="settings-paragraph-indent">{$t('段首缩进')}</label><div class="settings-range-control"><input id="settings-paragraph-indent" type="range" min="0" max="4" step="1" bind:value={preferences.paragraphIndent}/><output for="settings-paragraph-indent">{paragraphIndentLabel}</output></div></div>
        </section>
        <section class="settings-section" aria-labelledby="settings-font-heading">
          <h3 id="settings-font-heading">{$t('字体')}</h3>
          <FontSelect inline id="settings-font-primary" label={$t('正文字体')} bind:value={() => fontSlots.named[0] ?? null, family => replaceNamedSlot(0, family)} />
          <FontSelect inline id="settings-font-fallback" label={$t('备用字体')} allowEmpty bind:value={() => fontSlots.named[1] ?? null, family => replaceNamedSlot(1, family)} />
          <ThemeSelect inline id="settings-font-generic" label={$t('兜底字体')} bind:value={() => fontSlots.generic ?? 'none', family => setGenericFamily(family === 'none' ? null : family)}
            options={[{ value: 'none', label: $t('无') }, ...GENERIC_FAMILIES.map(family => ({ value: family, label: family }))]} />
          <details class="settings-font-manual">
            <summary>
              <span>{$t('手动输入字体')}</span>
              <span class="settings-font-current">{preferences.fontFamily || $t('未选择')}</span>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>
            </summary>
            <div class="settings-font-editor">
              <input id="settings-font" class="settings-font-input" bind:value={preferences.fontFamily} placeholder={DEFAULT_FONT_STACK} aria-label={$t('手动输入字体')}/>
              <div class="settings-font-status" role="status">
                <div class="settings-font-chips" onwheel={onChipsWheel}>
                  {#each fontSlots.named as family (family)}
                    <span class="settings-font-chip" class:settings-font-chip-missing={!probeFontInstalled(family)} style:font-family={quoteFontFamily(family)}>
                      <span aria-hidden="true">{probeFontInstalled(family) ? '✓' : '✗'}</span>{family}
                    </span>
                  {/each}
                  {#if fontSlots.generic}<span class="settings-font-chip settings-font-chip-generic">{fontSlots.generic}</span>{/if}
                  {#if fontSlots.named.length === 0 && !fontSlots.generic}
                    <span class="settings-font-status-empty">{$t('尚未选择字体，正文使用应用默认字体。')}</span>
                  {/if}
                </div>
                {#if fontStackModified}
                  <button type="button" class="settings-font-reset" onclick={() => preferences.fontFamily = DEFAULT_FONT_STACK}>{$t('恢复默认')}</button>
                {/if}
              </div>
            </div>
          </details>
        </section>
        <section class="settings-section" aria-labelledby="settings-edit-heading">
          <h3 id="settings-edit-heading">{$t('正文编辑')}</h3>
          <ThemeSelect inline id="settings-canvas-preview" label={$t('画布预览')} bind:value={() => preferences.canvasPreview ?? 'compact', value => preferences.canvasPreview = value as CanvasPreviewDensity}
            options={[{ value: 'compact', label: $t('紧凑') }, { value: 'medium', label: $t('适中') }, { value: 'spacious', label: $t('宽松') }]} />
          <div class="settings-row"><label for="settings-heading-add">{$t('标题后新增任务按钮')}</label><div class="settings-switch-control"><label class="settings-switch"><input id="settings-heading-add" type="checkbox" role="switch" bind:checked={preferences.headingAdd}/><span class="settings-switch-track" aria-hidden="true"><span class="settings-switch-thumb"></span></span></label></div></div>
        </section>
      {:else if page.id === 'account' || page.id === 'services'}
        {@render servicePanel?.(page.id)}
      {:else if page.id === 'agents'}
        {@render agentPanel?.()}
      {:else if page.id === 'system'}
        <SystemSettings directUpdate={selected === 'updates'} {updatePanel} {updateSummary} {restoreGuide}
          initialTool={selected === 'cli' ? '命令行工具' : selected === 'skill' ? 'Agent Skill' : undefined} {onInstalled}
          {desktop} {showCliTools} {backups} {archivePanel} {backupBusy} {configReady} />
      {/if}
    </div>
  {/key}
</div>
