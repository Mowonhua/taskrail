<script lang="ts">
  import Toast from '../Toast.svelte';
  import { untrack } from 'svelte';
  import {
    categories, initialPreset, presetChoices, presetUrl, serializeAvatarPreset, type AvatarPreset,
  } from '../avatar-presets';
  import { t } from '../i18n';
  import { normalizeProjectEmoji, parseProjectIcon, serializeProjectIcon } from '../project-icons';
  import ProjectIcon from '../ProjectIcon.svelte';
  import ActionDialog from './ActionDialog.svelte';
  import type { AccountKind } from './client';
  import { focusTab } from './tabs';

  let { kind, avatar = $bindable(), disabled, close }: {
    kind: AccountKind;
    avatar: string | null;
    disabled: boolean;
    close: () => void;
  } = $props();

  const id = $props.id();
  const icon = untrack(() => parseProjectIcon(avatar));
  let draft = $state.raw(untrack(() => initialPreset(kind, avatar)));
  let active = $state(0);
  const category = $derived(categories[kind][active]);
  const choices = $derived(presetChoices(draft, category));
  const selection = $derived(serializeAvatarPreset(draft));
  let glyph = $state(icon?.kind === 'emoji' ? icon.value : '');
  const emoji = $derived(normalizeProjectEmoji(glyph));
  let error = $state('');

  function choose(value: AvatarPreset) {
    draft = value;
    glyph = '';
    error = '';
  }

  function confirm() {
    if (glyph.trim() && !emoji) {
      error = $t('请输入一个字符或表情。');
      return;
    }
    avatar = emoji ? serializeProjectIcon({ kind: 'emoji', value: emoji }) : selection;
    close();
  }
</script>

<ActionDialog title={$t('预设头像')} busy={false} {close}>
  <div class="avatar-designer" class:pixel={kind === 'user'}>
    <div class="preview-column">
      <div class="preview">
        {#if emoji}
          {emoji}
        {:else}
          <img src={presetUrl(draft)} alt={$t('头像')} />
        {/if}
      </div>
      <input type="text" class="tr-collab-avatar-input" aria-label={$t('头像')}
        placeholder={$t('输入单个表情或字符')} bind:value={glyph} {disabled}
        oninput={() => error = ''}
        onkeydown={event => {
          if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); confirm(); }
        }} />
    </div>
    <div class="editor">
      <div class="tr-collab-tabs" role="tablist" tabindex="-1" aria-label={$t('预设头像')} onkeydown={focusTab}>
        {#each categories[kind] as label, index}
          <button type="button" role="tab" class="tr-collab-tab" id="{id}-tab-{index}"
            data-first-field={active === index ? '' : undefined}
            aria-controls="{id}-options" aria-selected={active === index} tabindex={active === index ? 0 : -1}
            onclick={() => active = index} onfocus={() => active = index}>
            {$t(label)}
          </button>
        {/each}
      </div>
      <div class="options" role="tabpanel" id="{id}-options" aria-labelledby="{id}-tab-{active}">
        {#each choices as choice}
          {@const selected = !emoji && serializeAvatarPreset(choice.value) === selection}
          <button type="button" class:color={choice.swatch} title={$t(choice.label)}
            aria-label={$t(choice.label)} aria-pressed={selected} onclick={() => choose(choice.value)}>
            {#if choice.swatch}
              <span style:background={choice.swatch}></span>
            {:else}
              <img src={presetUrl(choice.value)} alt="" />
            {/if}
            {#if selected}
              <i><ProjectIcon icon="lucide:check" /></i>
            {/if}
          </button>
        {/each}
      </div>
    </div>
  </div>
  {#if error}<Toast message={error} close={() => error = ''} />{/if}
  <div class="tr-dialog-actions">
    {#if avatar}
      <button type="button" class="tr-collab-btn tr-collab-btn-text" {disabled}
        onclick={() => { avatar = null; close(); }}>
        {$t('清除头像')}
      </button>
    {/if}
    <button type="button" class="tr-collab-btn" onclick={close}>{$t('取消')}</button>
    <button type="button" class="tr-collab-btn tr-collab-btn-primary" {disabled} onclick={confirm}>
      {$t('使用头像')}
    </button>
  </div>
</ActionDialog>

<style>
  .avatar-designer {
    display: grid;
    grid-template-columns: 168px minmax(0, 1fr);
    gap: 32px;
    min-height: 142px;
    margin-block: 6px;
  }
  .preview-column {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 20px;
    min-width: 0;
  }
  .preview {
    display: grid;
    place-items: center;
    width: 144px;
    aspect-ratio: 1;
    border-radius: 50%;
    overflow: hidden;
    background: var(--accent-soft);
    font-size: 64px;
  }
  img, .options span {
    display: block;
    width: 100%;
    aspect-ratio: 1;
  }
  .pixel img { image-rendering: pixelated; }
  .preview-column input { width: 100%; min-height: 36px; text-align: center; }
  .editor { display: flex; flex-direction: column; min-height: 0; gap: 12px; }
  .editor .tr-collab-tabs {
    flex: none;
    flex-wrap: nowrap;
    align-self: stretch;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .editor .tr-collab-tab { flex: 1; min-height: 34px; white-space: nowrap; padding-inline: 6px; }
  .tr-collab-tab:focus-visible { outline-offset: -2px; }
  .options {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 12px;
    padding: 4px;
    overflow-y: auto;
  }
  .options button {
    position: relative;
    padding: 0;
    aspect-ratio: 1;
    border-radius: var(--control-radius, 6px);
  }
  .options img { border-radius: inherit; }
  .options .color { padding: 10%; border-radius: 50%; }
  .options span { border-radius: 50%; border: 1px solid var(--line); }
  .options button:hover { outline: 2px solid var(--line); outline-offset: 2px; }
  .options button[aria-pressed=true], .options button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .options button:active { transform: scale(.96); }
  .options i {
    position: absolute;
    right: -3px;
    bottom: -3px;
    display: grid;
    place-items: center;
    width: 19px;
    height: 19px;
    background: var(--accent);
    color: var(--canvas);
    border-radius: 50%;
  }
  .options :global(.project-icon) { color: inherit; }
  .tr-dialog-actions {
    border-top: 1px solid var(--line);
    padding-top: 16px;
    margin-top: 16px;
  }
  .tr-collab-btn-text { margin-right: auto; }

  @media (max-width: 575px) and (min-height: 421px), (max-width: 479px) {
    .avatar-designer {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: auto minmax(128px, 1fr);
      min-height: min-content;
      width: min(100%, 330px);
      align-self: center;
      gap: 16px;
    }
    .preview-column { gap: 12px; }
    .preview { width: 108px; font-size: 48px; }
    .preview-column input { width: 180px; }
    .editor .tr-collab-tab { min-height: 40px; padding-inline: 4px; }
    .options { gap: 10px; }
    .tr-dialog-actions .tr-collab-btn { padding-inline: 10px; min-height: 44px; }
    @media (max-height: 510px) {
      .preview-column { flex-direction: row; }
    }
  }
  @media (max-height: 600px) {
    .preview-column { gap: 8px; }
    .preview { width: 72px; font-size: 32px; }
    .avatar-designer { gap: 8px; margin-block: 0; }
    .editor { gap: 6px; }
    .tr-dialog-actions { margin-top: 8px; padding-top: 8px; }
  }
  @media (max-height: 420px) and (min-width: 480px) {
    .avatar-designer { grid-template-columns: 144px minmax(0, 1fr); gap: 16px; }
    .options { grid-template-columns: repeat(4, minmax(44px, 52px)); gap: 8px; justify-content: space-around; }
    .editor .tr-collab-tab { padding-inline: 4px; }
  }
</style>
