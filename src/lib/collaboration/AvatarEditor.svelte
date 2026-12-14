<script lang="ts">
  import { getAbortSignal } from 'svelte';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
  import { normalizeProjectEmoji, serializeProjectIcon } from '../project-icons';
  import AccountAvatar from './AccountAvatar.svelte';
  import ProjectIcon from '../ProjectIcon.svelte';
  import { readAvatarImageFile } from './connections';

  let { name, avatar = $bindable(), disabled, busy = $bindable(false) }: {
    name: string;
    avatar: string | null;
    disabled: boolean;
    busy: boolean;
  } = $props();

  let input: HTMLInputElement;
  let glyph = $state('');
  let choosing = $state(false);
  let error = $state('');
  let scope: AbortSignal;

  $effect(() => {
    scope = getAbortSignal();
  });

  function applyGlyph(): void {
    const value = normalizeProjectEmoji(glyph);
    if (!value) {
      error = $t('请输入一个字符或表情。');
      return;
    }
    avatar = serializeProjectIcon({ kind: 'emoji', value });
    glyph = '';
    choosing = false;
    error = '';
  }

  async function chooseImage(): Promise<void> {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    busy = true;
    error = '';
    try {
      const result = await readAvatarImageFile(file);
      if (!scope.aborted) {
        avatar = result;
        choosing = false;
        glyph = '';
      }
    } catch (cause) {
      if (!scope.aborted) error = errorMessage(cause);
    } finally {
      if (!scope.aborted) busy = false;
    }
  }
</script>

<div class="tr-avatar-editor">
  <button type="button" class="tr-avatar-trigger" aria-expanded={choosing} disabled={disabled || busy}
    aria-label={$t('更换头像')} title={$t('更换头像')} onclick={() => { choosing = !choosing; error = ''; }}>
    <AccountAvatar {name} {avatar} />
    <span class="tr-avatar-camera"><ProjectIcon icon="lucide:camera" /></span>
  </button>
  <input bind:this={input} class="tr-collab-file-input" type="file"
    accept="image/png,image/jpeg,image/webp,image/gif" onchange={chooseImage} />
  {#if choosing}
    <div class="tr-collab-avatar-controls">
      <button type="button" class="tr-collab-btn" disabled={disabled || busy} onclick={() => input.click()}>
        <ProjectIcon icon="lucide:image" />{$t('选择图片')}
      </button>
      {#if avatar}
        <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={disabled || busy}
          onclick={() => { avatar = null; error = ''; choosing = false; glyph = ''; }}>
          {$t('清除头像')}
        </button>
      {/if}
      <div class="tr-avatar-glyph">
        <input type="text" class="tr-collab-avatar-input" aria-label={$t('头像')}
          placeholder={$t('输入单个表情或字符')} bind:value={glyph} disabled={disabled || busy}
          onkeydown={event => {
            if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); applyGlyph(); }
          }} />
        <button type="button" class="tr-collab-btn" disabled={disabled || busy || !glyph.trim()} onclick={applyGlyph}>
          {$t('使用此图标')}
        </button>
      </div>
    </div>
  {/if}
</div>
{#if error}
  <p class="tr-collab-error" role="alert">{error}</p>
{/if}
