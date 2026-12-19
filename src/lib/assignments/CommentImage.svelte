<script lang="ts">
  import { untrack } from 'svelte';
  import { topicAssets } from '../live/assets';
  import type { DraftImage } from './mentions';
  import { language as t } from './messages';
  import type { DiscussionOptions } from './types';

  let { image, options, full = false }: { image: DraftImage; options: DiscussionOptions; full?: boolean } = $props();
  let src = $state('');
  let failed = $state(false);
  let visible = $state(false);

  function observe(node: HTMLElement) {
    if (typeof IntersectionObserver === 'undefined') {
      visible = true;
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        visible = true;
        observer.disconnect();
      }
    }, { rootMargin: '240px' });
    observer.observe(node);
    return { destroy: () => observer.disconnect() };
  }

  const asset = $derived(image instanceof File ? image : (full && image.original) || image.preview);
  const key = $derived(asset instanceof File ? asset : asset.id);

  $effect(() => {
    if (!full && !(key instanceof File) && !visible) return;
    key;
    let cancelled = false;
    let url = '';
    failed = false;
    src = '';
    async function load() {
      const { topic } = options;
      const current = asset;
      const blob = current instanceof File ? current : new Blob([
        await topicAssets(options, topic, topic).read(topic, current) as BlobPart,
      ], { type: current.mimeType });
      if (cancelled) return;
      url = URL.createObjectURL(blob);
      src = url;
    }
    void untrack(load).catch(() => { if (!cancelled) failed = true; });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  });
</script>

{#if failed}
  <span>{$t('无法加载图片', 'Image unavailable')}</span>
{:else if src}
  <img {src} alt={image instanceof File ? image.name : $t('评论图片', 'Comment image')} draggable="false" onerror={() => failed = true} />
{:else}
  <span use:observe aria-label={$t('加载中', 'Loading')}>…</span>
{/if}

<style>
  img { display: block; width: 100%; height: 100%; object-fit: inherit; }
  span { font-size: 12px; color: var(--muted); }
</style>
