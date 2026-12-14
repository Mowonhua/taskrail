<script lang="ts">
  import type { Mention } from './mentions';

  let { body, spans = [] }: { body: string; spans?: Mention[] } = $props();
</script>

{body.slice(0, spans[0]?.start)}{#each spans as span, index}
  {@const next = spans[index + 1]}
  <mark title={span.id}>{span.text}</mark>{body.slice(span.start + span.text.length, next?.start)}
{/each}

<style>
  mark {
    color: var(--accent);
    background: var(--accent-soft);
    border-radius: var(--control-radius, 4px);
  }
</style>
