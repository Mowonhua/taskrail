<script lang="ts">
  import { convertFileSrc } from '@tauri-apps/api/core';
  import { renderTaskTitle } from '../editor/preview';
  import { t } from '../i18n';
  import { resolveDocumentResource } from '../resource-paths';
  import type { TopicIndex } from '../session/topic-index.svelte';
  import type { AggregateResult } from '../session/types';
  import type { TopicSummary } from './types';

  interface Props {
    index: TopicIndex;
    topics: readonly TopicSummary[];
    native: boolean;
    editable: (topicId: string) => boolean;
    resolveRemoteResource: (topicId: string, path: string, url: string) => string;
    onToggleTask: (result: AggregateResult, group?: boolean) => void | Promise<void>;
    onLocate: (result: AggregateResult) => void | Promise<void>;
  }

  let { index, topics, native, editable, resolveRemoteResource, onToggleTask, onLocate }: Props = $props();

  const resultsByTopic = $derived.by(() => {
    const grouped = new Map<string, AggregateResult[]>();
    for (const result of index.aggregateResults) {
      const group = grouped.get(result.projectId);
      if (group) group.push(result);
      else grouped.set(result.projectId, [result]);
    }
    return grouped;
  });

  /** Svelte 只管理挂载点；内容由正文共享渲染器生成，更新时整体替换只读 DOM。 */
  function taskTitle(node: HTMLElement, result: AggregateResult): { update: (next: AggregateResult) => void } {
    const update = (next: AggregateResult): void => {
      node.replaceChildren(renderTaskTitle(next.model, next.item, {
        resolveResource: url => next.projectId.startsWith('r_') ? resolveRemoteResource(next.projectId, next.path, url) : resolveDocumentResource(next.path, url, path => native ? convertFileSrc(path) : path),
      }));
    };
    update(result);
    return { update };
  }

  interface AggregateGuide { level: number; continues: boolean; drop: boolean }
  function aggregateGuides(rows: AggregateResult[], index: number): AggregateGuide[] {
    const result = rows[index];
    const chain = result.sectionChain;
    // 主题内按原文顺序展示，同一章节和子树的行连续。
    const next = rows[index + 1];
    const continuesBelow = (within: number): boolean => !!next && next.from < within;
    const guides: AggregateGuide[] = chain.map((heading, level) => ({
      level, continues: next?.sectionChain[level]?.from === heading.from, drop: false,
    }));
    const base = Math.max(chain.length, 1);
    for (let level = 1; level <= result.depth; level++) guides.push({ level: base + level - 1, continues: continuesBelow(result.ancestorTos[level - 1]), drop: false });
    if (continuesBelow(result.item.to)) guides.push({ level: base + result.depth, continues: true, drop: true });
    return guides;
  }
  function aggregateHeadings(rows: AggregateResult[], index: number): (AggregateResult['sectionChain'][number] & { depth: number })[] {
    const chain = rows[index].sectionChain;
    const previous = index > 0 ? rows[index - 1].sectionChain : [];
    let shared = 0;
    while (shared < chain.length && shared < previous.length && chain[shared].from === previous[shared].from) shared++;
    return chain.slice(shared).map((heading, offset) => ({ ...heading, depth: shared + offset }));
  }
  function aggregateDepth(result: AggregateResult): number {
    return Math.max(result.sectionChain.length - 1, 0) + result.depth;
  }
</script>

<section class="workspace-list aggregate"><h1>{$t("全部待办")}<span>{index.aggregateResults.length}</span></h1>
  {#each topics as topic}
    {@const topicResults = resultsByTopic.get(topic.id) ?? []}
    {@const limit = index.aggregateLimits[topic.id] ?? 100}
    {@const visibleResults = topicResults.slice(0, limit)}
    {#if topicResults.length}
      <section class="aggregate-group">
        <h2>{topic.name}<span>{topicResults.length}</span></h2>
        {#each visibleResults as result, rowIndex}
          {@const headings = aggregateHeadings(visibleResults, rowIndex)}
          {#each headings as heading}
            <h3 class="aggregate-section-heading" style:--depth={heading.depth}><span>{heading.text}</span></h3>
          {/each}
          <div class="aggregate-task" class:aggregate-section-task={result.sectionChain.length > 0} class:aggregate-nested={result.depth > 0} style:--depth={aggregateDepth(result)}>
            {#each aggregateGuides(visibleResults, rowIndex) as guide}<i class="task-guide" class:task-guide-end={!guide.continues} class:task-guide-drop={guide.drop} style:--level={guide.level} aria-hidden="true"></i>{/each}
            <button type="button" class="aggregate-checkbox" disabled={result.locked || !editable(result.projectId)} role="checkbox" aria-checked="false" aria-label={$t("完成任务：{title}", { title: result.title })} onclick={() => void onToggleTask(result)}></button>
            <button type="button" class="aggregate-jump" aria-label={result.title} onclick={() => void onLocate(result)}><span class="aggregate-content"><span class="aggregate-title" use:taskTitle={result}></span></span><svg class="result-arrow" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 15 15 5M5 5h10v10"/></svg></button>
          </div>
          {#if index.aggregateGroupPrompt && index.aggregateGroupPrompt.projectId === result.projectId && index.aggregateGroupPrompt.taskId === result.taskId}
            <div class="aggregate-group-prompt" role="status" style:--depth={aggregateDepth(result)}>
              <span>{$t('还有未完成子任务')}</span>
              <button type="button" class="aggregate-group-confirm" onclick={() => void onToggleTask(result, true)}>{$t('完成整组')}</button>
              <button type="button" onclick={() => index.clearPrompt()}>{$t('取消')}</button>
            </div>
          {/if}
        {/each}
        {#if topicResults.length > limit}<button class="load-more" onclick={() => index.showMoreTopic(topic.id)}>{$t('显示更多（还有 {count} 条）', { count: topicResults.length - limit })}</button>{/if}
      </section>
    {/if}
  {/each}
  {#if !index.aggregateResults.length}<p class="all-clear">{index.indexing ? $t("正在读取主题…") : $t("暂时没有待办。给自己留一点空闲。")}</p>{/if}
</section>
