<script lang="ts">
  import { getAbortSignal } from 'svelte';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
  import type { AccountKind } from './client';
  import AvatarDialog from './AvatarDialog.svelte';
  import AccountAvatar from './AccountAvatar.svelte';
  import ProjectIcon from '../ProjectIcon.svelte';
  import { readAvatarImageFile } from './connections';

  let { kind, name, onError, avatar = $bindable(), disabled, busy = $bindable(false) }: {
    kind: AccountKind;
    onError?: (message: string) => void;
    name: string;
    avatar: string | null;
    disabled: boolean;
    busy: boolean;
  } = $props();

  let input: HTMLInputElement;
  let choosing = $state(false);
  let error = $state('');
  let scope: AbortSignal;

  $effect(() => {
    scope = getAbortSignal();
  });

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
      if (scope.aborted) return;
      if (onError) onError(errorMessage(cause));
      else error = errorMessage(cause);
    } finally {
      if (!scope.aborted) busy = false;
    }
  }
</script>

<div class="tr-avatar-editor">
  <div class="tr-avatar-buttons">
    <button type="button" class="tr-avatar-trigger" aria-haspopup="dialog" disabled={disabled || busy}
      aria-label={$t('更换头像')} title={$t('预设头像')} onclick={() => { choosing = true; error = ''; }}>
      <AccountAvatar {name} {avatar} />
    </button>
    <button type="button" class="tr-avatar-camera" disabled={disabled || busy}
      aria-label={$t('选择图片')} title={$t('选择图片')} onclick={() => input.click()}>
      <ProjectIcon icon="lucide:camera" />
    </button>
  </div>
  <input bind:this={input} class="tr-collab-file-input" type="file"
    accept="image/png,image/jpeg,image/webp,image/gif" onchange={chooseImage} />
  {#if choosing}
    <AvatarDialog {kind} bind:avatar {disabled} close={() => choosing = false} />
  {/if}
</div>
{#if error}
  <p class="tr-collab-error" role="alert">{error}</p>
{/if}
