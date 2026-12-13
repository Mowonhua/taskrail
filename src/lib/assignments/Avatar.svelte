<script lang="ts">
  import ProjectIcon from '../ProjectIcon.svelte';
  import { normalizeProjectEmoji, parseProjectIcon } from '../project-icons';
  import { avatarUrl } from './assignment';
  import type { Profile } from './types';

  let { profile, small = false }: { profile: Profile; small?: boolean } = $props();
  const image = $derived(avatarUrl(profile.avatar));
  const icon = $derived(profile.avatar && profile.avatar.length <= 128 ? profile.avatar : null);
</script>

<span class:small aria-hidden="true">
  {#if image}
    <img src={image} alt="" />
  {:else if icon && parseProjectIcon(icon)}
    <ProjectIcon {icon} />
  {:else}
    {normalizeProjectEmoji(icon) ?? Array.from(profile.name.trim())[0] ?? '?'}
  {/if}
</span>

<style>
  span {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    background: var(--accent-soft);
    color: var(--accent);
    font-size: 13px;
    flex-shrink: 0;
    overflow: hidden;
  }
  .small { width: 24px; height: 24px; font-size: 11px; }
  img { width: 100%; height: 100%; object-fit: cover; }
</style>
