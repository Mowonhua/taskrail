<script lang="ts">
  import ProjectIcon from '../ProjectIcon.svelte';
  import CommentImage from './CommentImage.svelte';
  import { language as t } from './messages';
  import type { DraftImage } from './mentions';
  import type { DiscussionOptions } from './types';

  let { images, options, change, busy = false }: {
    images: DraftImage[];
    options: DiscussionOptions;
    change?: (images: DraftImage[]) => void;
    busy?: boolean;
  } = $props();
  let dialog: HTMLDialogElement;
  let current = $state(-1);
  let expanded = $state(false);
  let dragging = -1;
  const preview = $derived(images[current]);

  function move(from: number, to: number) {
    if (!change || busy || from < 0 || to < 0 || to >= images.length || from === to) return;
    const next = [...images];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    change(next);
  }

  function step(delta: number) {
    expanded = false;
    current = (current + delta + images.length) % images.length;
  }

  $effect(() => {
    if (!preview || images.length < 2) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      event.stopPropagation();
      step(event.key === 'ArrowLeft' ? -1 : 1);
    };
    dialog.addEventListener('keydown', keydown);
    return () => dialog.removeEventListener('keydown', keydown);
  });

  $effect(() => {
    if (preview && !dialog.open) dialog.showModal();
    if (!preview && dialog.open) dialog.close();
  });
</script>

<div class="images" class:draft={!!change} class:single={images.length === 1 && !change}>
  {#each images as image, index}
    <div class="tile">
      <button type="button" class="thumb" aria-label={$t('查看图片', 'View image') + ' ' + (index + 1)}
        draggable={!!change && !busy} onclick={() => { current = index; expanded = false; }}
        ondragstart={event => {
          dragging = index;
          event.dataTransfer?.setData('application/x-taskrail-comment-image', String(index));
          event.stopPropagation();
        }}
        ondragend={() => dragging = -1}
        ondragover={event => { if (dragging >= 0) event.preventDefault(); }}
        ondrop={event => {
          if (dragging < 0) return;
          event.preventDefault();
          event.stopPropagation();
          move(dragging, index);
          dragging = -1;
        }}
        onkeydown={event => {
          if (change && event.altKey && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
            event.preventDefault();
            move(index, index + (event.key === 'ArrowRight' ? 1 : -1));
          }
        }}>
        <CommentImage {image} {options} />
      </button>
      {#if change}
        <button class="remove" type="button" disabled={busy} aria-label={$t('移除图片', 'Remove image') + ' ' + (index + 1)}
          onclick={() => change?.(images.filter((_, i) => i !== index))}><ProjectIcon icon="lucide:x" /></button>
      {/if}
    </div>
  {/each}
</div>
<dialog bind:this={dialog} aria-label={$t('查看图片', 'View image')} onclose={() => current = -1}>
  {#if preview}
    <div class="controls">
      {#if images.length > 1}
        <button type="button" aria-label={$t('上一张', 'Previous image')} onclick={() => step(-1)}><ProjectIcon icon="lucide:chevron-left" /></button>
        <span>{$t(`第 ${current + 1} 张，共 ${images.length} 张`, `${current + 1} of ${images.length}`)}</span>
        <button type="button" aria-label={$t('下一张', 'Next image')} onclick={() => step(1)}><ProjectIcon icon="lucide:chevron-right" /></button>
      {/if}
      <button type="button" aria-label={$t('关闭', 'Close')} onclick={() => dialog.close()}><ProjectIcon icon="lucide:x" /></button>
    </div>
    <div class="viewport">
      <button type="button" class="large" class:expanded aria-label={expanded ? $t('适应窗口', 'Fit to window') : $t('原始尺寸', 'Actual size')}
        onclick={() => expanded = !expanded}>
        <CommentImage image={preview} {options} full />
      </button>
    </div>
  {/if}
</dialog>

<style>
  .images { display:flex; gap:8px; flex-wrap:wrap; margin:6px 0; min-width:0; }
  .draft { flex-basis:100%; }
  .tile { position:relative; min-width:0; }
  .thumb, .large { display:flex; align-items:center; justify-content:center; padding:0; cursor:zoom-in; overflow:hidden; }
  .thumb { width:144px; height:100px; max-width:100%; object-fit:contain; background:var(--hover); border-radius:var(--control-radius,5px); }
  .single .tile { max-width:min(360px,100%); }
  .single .thumb { width:auto; min-width:72px; height:auto; min-height:48px; background:transparent; }
  .single .thumb :global(img) { width:auto; height:auto; max-width:min(360px,100%); max-height:220px; }
  .draft .thumb { width:96px; height:68px; }
  @container (max-width: 400px) {
    .images:not(.draft):not(.single) .tile { width: calc(50% - 4px); }
    .thumb { height:80px; }
  }
  .thumb:hover { outline:1px solid var(--accent); }
  .remove, .controls button { display:grid; place-items:center; padding:0; width:32px; height:32px; border-radius:50%; }
  .remove { position:absolute; top:2px; right:2px; background:var(--surface); border:1px solid var(--line); width:24px; height:24px; }
  @media (pointer: coarse) {
    .remove { width:32px; height:32px; }
    .controls button { width:40px; height:40px; }
  }
  .remove:hover, .controls button:hover { color:var(--accent); background:var(--field-background,var(--surface)); }
  dialog { margin:auto; padding:8px; border:none; border-radius:var(--field-radius,6px); background:var(--surface); color:var(--ink); }
  dialog::backdrop { background:color-mix(in srgb, var(--ink) 45%, transparent); }
  .controls { display:flex; align-items:center; justify-content:flex-end; gap:6px; font-size:13px; margin-bottom:6px; }
  .viewport { overflow:auto; max-width:90vw; max-height:78dvh; }
  .large { object-fit:contain; margin:auto; }
  .large :global(img) { width:auto; height:auto; max-width:90vw; max-height:78dvh; }
  .large.expanded { cursor:zoom-out; width:max-content; max-width:none; }
  .large.expanded :global(img) { max-width:none; max-height:none; }
</style>
