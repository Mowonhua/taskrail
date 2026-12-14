<script lang="ts">
  import ProjectIcon from '../ProjectIcon.svelte';
  import { normalizeProjectEmoji, parseProjectIcon } from '../project-icons';
  import { parseAvatarPreset, presetUrl } from '../avatar-presets';
  import { isSafeAvatarDataUrl } from './connections';

  interface Props {
    name: string;
    avatar?: string | null;
    size?: 'sm' | 'md';
  }

  let { name, avatar = null, size = 'md' }: Props = $props();

  const imageUrl = $derived.by(() => {
    if (isSafeAvatarDataUrl(avatar)) return avatar;
    const preset = parseAvatarPreset(avatar);
    return preset ? presetUrl(preset) : null;
  });
  const icon = $derived(avatar && avatar.length <= 128 ? avatar : null);
  const projectIcon = $derived(parseProjectIcon(icon));
  const glyph = $derived(normalizeProjectEmoji(icon));
  const initial = $derived.by(() => {
    const trimmed = name.trim();
    if (!trimmed) return '?';
    return Array.from(trimmed)[0]?.toLocaleUpperCase() ?? '?';
  });
</script>

<span
  class="tr-collab-avatar"
  class:tr-collab-avatar-sm={size === 'sm'}
  class:tr-collab-avatar-md={size === 'md'}
  aria-hidden="true"
>
  {#if imageUrl}
    <img src={imageUrl} alt="" />
  {:else if projectIcon && avatar}
    <ProjectIcon icon={avatar} />
  {:else if glyph}
    <span>{glyph}</span>
  {:else}
    <span>{initial}</span>
  {/if}
</span>
