<script lang="ts">
  import { getAbortSignal } from 'svelte';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
  import { normalizeProjectEmoji, serializeProjectIcon } from '../project-icons';
  import AccountAvatar from './AccountAvatar.svelte';
  import { readAvatarImageFile } from './connections';

  let { name, avatar = $bindable(), disabled, busy = $bindable(false) }: {
    name: string;
    avatar: string | null;
    disabled: boolean;
    busy: boolean;
  } = $props();

  let input: HTMLInputElement;
  let glyph = $state('');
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
      if (!scope.aborted) avatar = result;
    } catch (cause) {
      if (!scope.aborted) error = errorMessage(cause);
    } finally {
      if (!scope.aborted) busy = false;
    }
  }
</script>

<div class="tr-collab-avatar-controls">
  <AccountAvatar {name} {avatar} />
  <input type="text" class="tr-collab-avatar-input" aria-label={$t('头像')}
    placeholder={$t('输入单个表情或字符')} bind:value={glyph} disabled={disabled || busy} />
  <button type="button" class="tr-collab-btn" disabled={disabled || busy || !glyph.trim()} onclick={applyGlyph}>
    {$t('使用此图标')}
  </button>
  <input bind:this={input} class="tr-collab-file-input" type="file"
    accept="image/png,image/jpeg,image/webp,image/gif" onchange={chooseImage} />
  <button type="button" class="tr-collab-btn" disabled={disabled || busy} onclick={() => input.click()}>
    {$t('选择图片')}
  </button>
  {#if avatar}
    <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={disabled || busy}
      onclick={() => { avatar = null; error = ''; }}>
      {$t('清除头像')}
    </button>
  {/if}
</div>
{#if error}
  <p class="tr-collab-error" role="alert">{error}</p>
{/if}
