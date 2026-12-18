<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import { t } from './i18n';
  import ProjectIcon from './ProjectIcon.svelte';
  import type { guideSteps, GuideProgress, GuideStep } from './onboarding';

  let { steps, progress, onChange, onOpen }: {
    steps: readonly typeof guideSteps[number][];
    progress: GuideProgress;
    onChange: (change: Partial<GuideProgress>) => void;
    onOpen: (id: GuideStep) => void;
  } = $props();
  const count = $derived(steps.filter(step => progress.completed.includes(step.id)).length);
  let timer: ReturnType<typeof setTimeout>;
  let tip: HTMLDivElement;
  let hovered = $state.raw<typeof guideSteps[number]>();

  function hide() {
    clearTimeout(timer);
    tip?.hidePopover?.();
    hovered = undefined;
  }

  function explain(button: HTMLButtonElement, step: typeof guideSteps[number]) {
    hide();
    timer = setTimeout(async () => {
      if (!button.isConnected) return;
      hovered = step;
      await tick();
      if (!button.isConnected || hovered !== step) return;
      tip.showPopover?.();
      const rect = button.getBoundingClientRect();
      tip.style.left = Math.min(rect.right + 24, window.innerWidth - tip.offsetWidth - 8) + 'px';
      const top = rect.top + (rect.height - tip.offsetHeight) / 2;
      tip.style.top = Math.max(8, Math.min(top, window.innerHeight - tip.offsetHeight - 12)) + 'px';
    }, 300);
  }

  onDestroy(hide);
</script>

<svelte:window onresize={hide} onblur={hide} onkeydown={event => { if (event.key === 'Escape') hide(); }} />

<section class="guide" aria-label={$t('新手引导')}>
  <div class="card" class:expanded={!progress.collapsed}>
    <div class="content" inert={progress.collapsed}>
      <div class="steps" onscroll={hide}>
        {#each steps as step, index (step.id)}
          {@const startsGroup = step.group !== steps[index - 1]?.group}
          {#if startsGroup}
            <div class="group">
              {$t(step.group)}
              {#if index === 0}
                <button class="dismiss" aria-label={$t('跳过新手引导')} title={$t('跳过新手引导')}
                  onclick={() => onChange({ dismissed: true })}>
                  <ProjectIcon icon="lucide:x" />
                </button>
              {/if}
            </div>
          {/if}
          {@const done = progress.completed.includes(step.id)}
          <button class="step" class:done class:continued={!startsGroup} aria-describedby={'guide-' + step.id}
            onpointerenter={event => { if (event.pointerType !== 'touch') explain(event.currentTarget, step); }}
            onpointerleave={hide} onblur={hide}
            onfocus={event => { if (event.currentTarget.matches(':focus-visible')) explain(event.currentTarget, step); }}
            onclick={() => { hide(); onOpen(step.id); }}>
            <span class="status" aria-hidden="true"></span>
            <span class="label">{$t(step.title)}</span>
          </button>
          <span id={'guide-' + step.id} hidden>{done ? $t('已完成') : ''} {$t(step.hint)} {$t(step.path)}</span>
        {/each}
      </div>
    </div>
    <button class="heading" aria-expanded={!progress.collapsed} onclick={() => onChange({ collapsed: !progress.collapsed })}>
      <span class="progress-ring" aria-hidden="true" style:--segments={steps.length} style:--completed={count}></span>
      <span>{$t('新手引导')}</span>
      <span class="count">{count}/{steps.length}</span>
      <ProjectIcon icon="lucide:chevron-up" />
    </button>
  </div>
</section>
<div bind:this={tip} class="dropdown guide-tip" role="tooltip" popover="manual">
  {#if hovered}
    <strong>{$t(hovered.title)}</strong>
    <p>{$t(hovered.hint)}</p>
    <div class="path">{$t(hovered.path)}</div>
  {/if}
</div>

<style>
  .guide {
    --secondary: color-mix(in srgb, var(--muted) 80%, var(--surface));
    position: relative;
    flex: none;
    height: 40px;
    margin: auto -5px 0;
  }
  .card {
    position: absolute;
    inset: auto 0 0;
    display: grid;
    grid-template-rows: 0fr auto;
    align-content: end;
    max-height: min(60vh, 100vh - 100px);
    padding-inline: 6px;
    background: color-mix(in srgb, var(--surface) 85%, transparent);
    border: 1px solid color-mix(in srgb, var(--ink, currentColor) 7%, transparent);
    border-radius: var(--floating-radius-top-left, var(--floating-radius, 10px))
      var(--floating-radius-top-right, var(--floating-radius, 10px))
      var(--floating-radius-bottom-right, var(--floating-radius, 10px))
      var(--floating-radius-bottom-left, var(--floating-radius, 10px));
    box-shadow: 0 1px 2px color-mix(in srgb, var(--shadow-color) 20%, transparent);
  }
  .card:not(.expanded):hover {
    border-color: color-mix(in srgb, var(--accent) 48%, transparent);
  }
  .card.expanded {
    grid-template-rows: 1fr auto;
    background: var(--surface);
    box-shadow: 0 4px 12px color-mix(in srgb, var(--shadow-color) 50%, transparent);
  }
  .content {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    margin-inline: -6px;
    padding-inline: 6px;
    opacity: 0;
  }
  .expanded .content { opacity: 1; }
  .expanded .heading :global(.project-icon) { rotate: 180deg; }
  @media (prefers-reduced-motion: no-preference) {
    .card {
      --duration: 220ms;
      transition: grid-template-rows var(--duration) cubic-bezier(.22, .61, .36, 1),
        background-color 180ms, box-shadow 180ms;
    }
    .steps { overflow-y: hidden; }
    .expanded .steps {
      transition: overflow-y 0s var(--duration) allow-discrete;
    }
    .content { transition: opacity 160ms ease; }
    .heading :global(.project-icon) { transition: rotate var(--duration) ease; }
  }
  button {
    display: flex;
    align-items: center;
    width: 100%;
    text-align: left;
    padding: 5px 6px;
    font-size: 13px;
    line-height: 18px;
    border-radius: var(--nav-radius, 6px);
    color: var(--ink);
  }
  .step:is(:hover, :focus-visible) { background: var(--control-hover-background, var(--hover)); }
  .heading {
    gap: 4px;
    width: auto;
    margin-inline: -6px;
    padding: 10px 12px;
    border-radius: inherit;
    font-weight: 500;
  }
  .expanded .heading { border-top-left-radius: 0; border-top-right-radius: 0; }
  .heading :global(.project-icon) { flex-basis: 14px; width: 14px; height: 14px; color: var(--secondary); }
  .heading:is(:hover, :focus-visible) {
    background: color-mix(in srgb, var(--accent) 9%, transparent);
    color: var(--accent);
  }
  .heading:is(:hover, :focus-visible) :is(.count, :global(.project-icon)) { color: inherit; }
  .content:has(+ .heading:is(:hover, :focus-visible)) .steps { border-bottom-color: color-mix(in srgb, var(--accent) 35%, transparent); }
  button:focus-visible { outline-offset: -2px; }
  strong { color: var(--ink); font-weight: 600; }
  .count { margin-left: auto; color: var(--secondary); font-variant-numeric: tabular-nums; font-size: 12px; font-weight: 400; }
  .progress-ring {
    --segment: calc(1turn / var(--segments));
    --filled: calc(var(--segment) * var(--completed));
    flex: none;
    width: 16px;
    height: 16px;
    margin-right: 4px;
    background: conic-gradient(var(--accent) var(--filled), color-mix(in srgb, var(--muted) 25%, transparent) 0);
    mask:
      radial-gradient(circle closest-side, transparent 63%, black 72% 94%, transparent 100%),
      repeating-conic-gradient(from -7deg, transparent 0deg 12deg, black 14deg calc(var(--segment) - 2deg), transparent var(--segment));
    mask-composite: intersect;
  }
  .steps {
    min-height: 0;
    overscroll-behavior: contain;
    margin-inline: -6px;
    padding: 0 6px 6px;
    border-bottom: 1px solid color-mix(in srgb, var(--ink) 6%, transparent);
  }
  .expanded .steps { overflow-y: auto; }
  .group {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin: 12px 6px 4px;
    font-size: 11px;
    line-height: 15px;
    font-weight: 500;
    color: var(--secondary);
  }
  .step { gap: 8px; }
  .continued { margin-top: 4px; }
  .status {
    display: grid;
    place-items: center;
    flex: none;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    border: 1.5px solid color-mix(in srgb, var(--muted) 40%, transparent);
  }
  .done .status {
    background: var(--accent);
    border: 0;
    opacity: 0.85;
  }
  .done .status::after {
    content: '';
    width: 3px;
    height: 6px;
    border: solid var(--surface);
    border-width: 0 1.5px 1.5px 0;
    transform: translateY(-1px) rotate(45deg);
  }
  .done .label { color: var(--secondary); text-decoration: line-through; }
  .step::after {
    content: '';
    flex: none;
    margin: 0 3px 0 auto;
    width: 5px;
    height: 5px;
    border: solid var(--muted);
    border-width: 1.5px 1.5px 0 0;
    transform: rotate(45deg);
    opacity: 0;
  }
  .step:is(:hover, :focus-visible)::after { opacity: 0.7; }
  .step:is(:hover, :focus-visible) .status { border-color: var(--accent); }
  .dismiss {
    justify-content: center;
    width: 22px;
    height: 22px;
    margin: -4px -4px -3px 0;
    padding: 0;
    color: var(--secondary);
  }
  .dismiss :global(.project-icon) { flex-basis: 14px; width: 14px; height: 14px; color: inherit; }
  .dismiss:is(:hover, :focus-visible) { color: var(--ink); }
  @media (hover: hover) and (pointer: fine) {
    .card:not(:hover) .dismiss:not(:focus-visible) { opacity: 0; pointer-events: none; }
  }
  .guide-tip {
    position: fixed;
    inset: auto;
    width: min(288px, 100vw - 16px);
    margin: 0;
    padding: 13px 15px;
    font-size: 13px;
    line-height: 1.6;
    pointer-events: none;
  }
  p { margin: 5px 0 10px; color: var(--ink); }
  .path {
    padding-top: 8px;
    border-top: 1px solid var(--divider-color, var(--line));
    font-size: 12px;
    color: var(--muted);
  }
  @media (max-height: 700px) and (pointer: fine) {
    .group { margin-block: 9px 2px; }
    .step { padding-block: 3px; }
    .group:first-child { margin-bottom: 4px; }
  }
  @media (pointer: coarse) {
    .guide { height: 42px; }
    button { min-height: 40px; }
    .group:first-child { margin-block: 0; }
    .dismiss { width: 40px; margin: 0 -10px 0 0; }
  }
</style>
