<script lang="ts">
  import { t } from '../i18n';
  import type { TopicIndex } from '../session/topic-index.svelte';
  import type { SearchResult } from '../session/types';

  interface Props {
    index: TopicIndex;
    onLocate: (result: SearchResult) => void | Promise<void>;
  }

  let { index, onLocate }: Props = $props();

  function searchKindLabel(result: SearchResult): string {
    if (result.kind === 'task') return result.checked ? $t("已完成") : $t("待办");
    if (result.kind === 'topic') return $t("主题名");
    if (result.kind === 'heading') return $t("标题");
    if (result.kind === 'list') return $t("列表");
    return $t("段落");
  }
</script>

<section class="search-panel" data-global-search aria-label={$t("跨主题搜索")}>
  <div class="search-row"><input id="global-search" aria-label={$t("搜索所有主题")} placeholder={$t("搜索任务和正文…")} bind:value={index.query} /><button class="icon-button" aria-label={$t("关闭搜索")} onclick={() => index.closeSearch()}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg></button></div>
  <div class="search-filters"><label class="check-label"><input type="checkbox" bind:checked={index.tasksOnly}/> {$t("只搜待办")}</label><label class="check-label"><input type="checkbox" bind:checked={index.includeArchived}/> {$t("包含归档")}</label></div>
  {#if index.query.trim()}
    <div class="search-results">{#each index.results.slice(0, index.resultLimit) as result}<button class="search-result" onclick={() => onLocate(result)}><span class="search-result-head"><span class="search-kind">{searchKindLabel(result)}</span><span class="search-title">{result.title}</span></span>{#if result.snippet}<span class="search-excerpt">{result.snippet}</span>{/if}<small class="search-meta"><span>{result.projectName}</span>{#if result.section}<span>{result.section}</span>{/if}{#if result.topicArchived || result.partition === 'archive'}<span>{$t("已归档")}</span>{/if}</small></button>{:else}<p class="muted">{index.indexing ? $t("正在搜索…") : $t(index.tasksOnly ? "没有匹配的任务" : "没有匹配的内容")}</p>{/each}{#if index.resultLimit < index.results.length}<button class="load-more" onclick={() => index.showMoreSearch()}>{$t('显示更多（还有 {count} 条）', { count: index.results.length - index.resultLimit })}</button>{/if}</div>
  {/if}
</section>
