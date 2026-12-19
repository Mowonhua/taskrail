<script lang="ts">
  import Toast from '../Toast.svelte';
  import { onDestroy, tick, untrack } from 'svelte';
  import { errorMessage } from '../errors';
  import { topicErrorCode } from '../topics/errors';
  import ProjectIcon from '../ProjectIcon.svelte';
  import MentionText from './MentionText.svelte';
  import Avatar from './Avatar.svelte';
  import CommentImages from './CommentImages.svelte';
  import { prepareCommentImages, replaceImageLinks } from './comment-images';
  import Composer from './Composer.svelte';
  import Timeline from './Timeline.svelte';
  import { canDelegate } from './assignment';
  import { taskDrafts } from './drafts.svelte';
  import type { Discussion } from './discussion.svelte';
  import { recipients, type Draft } from './mentions';
  import { language as t, timestamp } from './messages';
  import type { Assignment, Profile, TaskComment } from './types';

  let { discussion, task, close }: { discussion: Discussion; task: string; close: () => void } = $props();
  const options = untrack(() => discussion.options);
  const { topic, rpc, profile } = options;
  const drafts = untrack(() => taskDrafts(options, task));
  const writable = $derived(discussion.role !== 'viewer' && profile.kind === 'user');
  const canManageAgents = $derived(canDelegate(profile, discussion.role));
  let context = $state.raw<Awaited<ReturnType<Discussion['context']>> | null>(null);
  const people = $derived(context?.people ?? []);
  const invitees = $derived(context?.invitees ?? new Set<string>());
  let history = $state.raw<Assignment[]>([]);
  let comments = $state.raw<TaskComment[]>([]);
  let sortOrder = $state<'hot' | 'latest'>('hot');
  let loaded = $state(false);
  let refreshing = $state(false);
  let loadError = $state('');
  let actionError = $state('');
  let highlighted = $state('');
  let highlightTimer: ReturnType<typeof setTimeout>;
  let deleting = $state('');
  let composer = $state<Composer>();
  let rootComposer = $state<Composer>();
  let container: HTMLElement;
  let request = 0;
  let disposed = false;
  const byId = $derived(new Map(comments.map(comment => [comment.id, comment])));
  const threads = $derived.by(() => {
    const roots = new Map<string, { root: TaskComment; replies: TaskComment[]; heat: number }>();
    for (const comment of comments) {
      if (comment.id === comment.rootId) {
        roots.set(comment.id, { root: comment, replies: [], heat: comment.likes });
      } else {
        const thread = roots.get(comment.rootId);
        if (!thread) continue;
        thread.replies.push(comment);
        thread.heat += 1 + comment.likes;
      }
    }
    return [...roots.values()].sort((a, b) => {
      if (sortOrder === 'hot' && a.heat !== b.heat) return b.heat - a.heat;
      return b.root.createdAt - a.root.createdAt;
    });
  });

  onDestroy(() => {
    disposed = true;
    clearTimeout(highlightTimer);
  });

  $effect(() => {
    discussion.version;
    drafts.version;
    untrack(() => void refresh());
  });

  $effect(() => {
    const request = discussion.composerFocus;
    if (request?.task !== task || !rootComposer) return;
    discussion.composerFocus = null;
    untrack(() => rootComposer?.focus(request.mention));
  });

  $effect(() => {
    const focus = discussion.focus;
    if (focus?.task !== task || !loaded) return;
    if (!byId.has(focus.commentId)) {
      if (untrack(() => !drafts.busy)) untrack(() => void refresh());
      return;
    }
    discussion.focus = null;
    highlighted = focus.commentId;
    clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => highlighted = '', 3500);
    void tick().then(() => {
      if (disposed || highlighted !== focus.commentId) return;
      const target = [...container.querySelectorAll<HTMLElement>('[data-comment-id]')]
        .find(element => element.dataset.commentId === focus.commentId);
      target?.querySelector<HTMLElement>('.entry')?.scrollIntoView({ block: 'nearest' });
    });
  });

  async function refresh() {
    const current = ++request;
    refreshing = true;
    try {
      const [entries, nextContext] = await Promise.all([
        rpc<TaskComment[]>('comments', { topic, task }), discussion.context(task),
      ]);
      if (disposed || current !== request) return;
      context = nextContext;
      if (history.length !== nextContext.history.length || history.some((item, index) => {
        const next = nextContext.history[index];
        return item.id !== next.id || item.updatedAt !== next.updatedAt || item.timedOut !== next.timedOut;
      })) history = nextContext.history;
      const countChanged = !loaded || comments.length !== entries.length;
      comments = entries;
      loaded = true;
      loadError = '';
      const focus = discussion.focus;
      if (focus?.task === task && !entries.some(comment => comment.id === focus.commentId)) {
        discussion.focus = null;
        loadError = $t('未找到该评论。', 'Comment not found.');
      }
      if (countChanged) options.onCommentCount?.(task, entries.length);
    } catch (error) {
      if (disposed || current !== request) return;
      if (['UNAUTHORIZED', 'TOPIC_FORBIDDEN', 'TOPIC_NOT_FOUND', 'TASK_NOT_FOUND'].includes(topicErrorCode(error) ?? '')) {
        comments = [];
        context = null;
        history = [];
        loaded = false;
      }
      loadError = errorMessage(error);
    } finally {
      if (!disposed && current === request) refreshing = false;
    }
  }

  function sameContent(left: Draft, right: Draft) {
    const images = left.images ?? [];
    const otherImages = right.images ?? [];
    if (images.length !== otherImages.length || images.some((image, index) => {
      const other = otherImages[index];
      if (image instanceof File || other instanceof File) return image !== other;
      return image.preview.id !== other.preview.id || image.original?.id !== other.original?.id || image.key !== other.key;
    })) return false;
    return left.body === right.body && left.mentions.length === right.mentions.length &&
      left.mentions.every((span, index) => {
        const other = right.mentions[index];
        return span.id === other.id && span.start === other.start && span.text === other.text;
      });
  }

  function editableContent(comment: TaskComment): Draft {
    return { body: comment.body, mentions: comment.mentionSpans ?? [], images: comment.images };
  }

  async function begin(comment: TaskComment, action: 'reply' | 'edit') {
    const previous = drafts.target;
    if (previous?.id !== comment.id || previous.action !== action) {
      if (previous && !sameContent(previous.draft, previous.original)) {
        actionError = $t('请先发送、保存或取消当前草稿。', 'Send, save or cancel the current draft first.');
        composer?.focus();
        return;
      }
      const original = action === 'edit' ? editableContent(comment) : { body: '', mentions: [] };
      drafts.target = { action, id: comment.id, author: comment.author.name, original, draft: original };
    }
    deleting = '';
    actionError = '';
    await tick();
    composer?.focus();
  }

  async function mutate(operation: () => Promise<void>) {
    if (!writable || drafts.busy || disposed) return;
    drafts.busy = true;
    actionError = '';
    try {
      await operation();
      deleting = '';
      drafts.version++;
    } catch (error) {
      actionError = errorMessage(error);
    } finally {
      drafts.busy = false;
    }
  }

  function removeAgent(agent: Profile) {
    if (!canManageAgents || refreshing || context?.active.has(agent.id)) return;
    return mutate(async () => { await rpc<null>('remove_discussion_agent', { topic, task, agent: agent.id }); });
  }

  function send(draft: Draft, target: typeof drafts.target = null) {
    return mutate(async () => {
      const mentions = recipients(draft, people);
      const mentionSpans = draft.mentions.filter(span => mentions.includes(span.id));
      const { images, missing } = await prepareCommentImages(options, draft);
      if (disposed || !writable) return;
      const content = {
        body: draft.body, mentions, ...(mentionSpans.length && { mentionSpans }),
        ...((images.length || target?.original.images?.length) && { images }),
      };
      if (target?.action === 'edit') {
        const current = byId.get(target.id);
        if (!current || !sameContent(editableContent(current), target.original)) {
          throw new Error($t('评论已被修改，请先复制草稿再重新编辑。', 'Comment changed. Copy your draft before editing again.'));
        }
        await rpc('edit_comment', { id: target.id, ...content });
      } else {
        const mentionsAgent = people.some(person => person.kind === 'agent' && mentions.includes(person.id));
        const result = await rpc<TaskComment>('post_comment', {
          topic, task, ...content, ...(target && { replyTo: target.id }),
        });
        options.onCommentPosted?.(mentionsAgent);
        if (!disposed) discussion.focusComment(task, result.id);
      }
      if (missing) actionError = $t('部分外链图片未能加载，已保留链接。', 'Some images could not be loaded. Their links were kept.');
      if (target) drafts.target = null;
      else drafts.root = { body: '', mentions: [] };
    });
  }
</script>

{#snippet inlineForm()}
  {@const target = drafts.target}
  {#if target && writable}
    <Composer discussion={options} bind:this={composer} draft={target.draft} change={draft => { target.draft = draft; }}
      {people} {invitees} busy={drafts.busy} editing={target.action === 'edit'}
      placeholder={target.action === 'edit' ? $t('编辑评论', 'Edit comment') : $t('回复 @', 'Reply to @') + target.author}
      submit={() => send(target.draft, target)}
      cancel={() => { drafts.target = null; actionError = ''; }} />
  {/if}
{/snippet}

{#snippet entry(comment: TaskComment)}
  {@const parent = comment.replyTo && byId.get(comment.replyTo)}
  <div class="detail-comment-header">
    <strong title={comment.author.id}>{comment.author.name}</strong>
    {#if parent}
      <span>{$t('回复', 'replied to')}</span>
      <button type="button" class="mention" title={parent.author.id}
        onclick={() => discussion.focusComment(task, parent.id)}>@{parent.author.name}</button>
    {/if}
  </div>
  {#if writable && drafts.target?.id === comment.id && drafts.target.action === 'edit'}
    {@render inlineForm()}
  {:else}
    {@const visible = comment.images?.length ? replaceImageLinks(editableContent(comment), comment.images, true) : editableContent(comment)}
    {#if visible.body.trim()}<div class="detail-comment-body"><MentionText body={visible.body} spans={visible.mentions} /></div>{/if}
    {#if comment.images?.length}
      <CommentImages images={comment.images} {options} />
    {/if}
    <div class="detail-comment-footer">
      <time datetime={new Date(comment.createdAt).toISOString()}>{$timestamp.format(comment.createdAt)}</time>
      {#if comment.updatedAt !== comment.createdAt}<span>{$t('已编辑', 'Edited')}</span>{/if}
      {#if writable}
        <button type="button" class="reaction" aria-pressed={!!comment.liked} disabled={drafts.busy}
          aria-label={$t('赞', 'Like') + (comment.likes ? ' ' + comment.likes : '')}
          title={comment.liked ? $t('取消赞', 'Unlike') : $t('赞', 'Like')}
          onclick={() => mutate(async () => { await rpc('like_comment', { id: comment.id, liked: !comment.liked }); })}>
          <ProjectIcon icon="lucide:thumbs-up" />{#if comment.likes}{comment.likes}{/if}
        </button>
        <button type="button" disabled={drafts.busy} onclick={() => begin(comment, 'reply')}>{$t('回复', 'Reply')}</button>
        {#if comment.author.id === profile.id}
          {#if deleting === comment.id}
            <button type="button" disabled={drafts.busy} class="danger"
              onclick={() => mutate(async () => { await rpc('delete_comment', { id: comment.id }); })}>
              {comment.rootId === comment.id ? $t('确认删除整楼', 'Delete entire thread') : $t('确认删除', 'Confirm deletion')}
            </button>
            <button type="button" onclick={() => deleting = ''}>{$t('取消', 'Cancel')}</button>
          {:else}
            <div class="detail-comment-hover-actions">
              <button type="button" disabled={drafts.busy} onclick={() => begin(comment, 'edit')}>{$t('编辑', 'Edit')}</button>
              <button type="button" disabled={drafts.busy} onclick={() => deleting = comment.id}>{$t('删除', 'Delete')}</button>
            </div>
          {/if}
        {/if}
      {:else if comment.likes}
        <span class="reaction" role="img" aria-label={$t('赞', 'Likes') + ' ' + comment.likes}>
          <ProjectIcon icon="lucide:thumbs-up" />{comment.likes}
        </span>
      {/if}
    </div>
    {#if drafts.target?.id === comment.id && drafts.target.action === 'reply'}{@render inlineForm()}{/if}
  {/if}
{/snippet}

<div class="discussion" bind:this={container}>
  <div class="layout" class:split={history.length > 0}>
    <section>
      <div class="heading">
        <strong>{$t('评论', 'Comments')}{#if loaded && comments.length}<span>{comments.length}</span>{/if}</strong>
        {#if threads.length > 1}
          <div class="sort" role="group" aria-label={$t('评论排序', 'Comment order')}>
            <button type="button" aria-pressed={sortOrder === 'hot'} onclick={() => sortOrder = 'hot'}
              title={$t('按整楼点赞数与回复数之和排序', 'Sort by total likes and replies in each thread')}>
              {$t('最热', 'Top')}
            </button>
            <button type="button" aria-pressed={sortOrder === 'latest'} onclick={() => sortOrder = 'latest'}
              title={$t('按主评论发布时间倒序排列', 'Newest top-level comments first')}>
              {$t('最新', 'Newest')}
            </button>
          </div>
        {/if}
        <button type="button" onclick={close} aria-label={$t('收起评论', 'Close comments')}><ProjectIcon icon="lucide:x" /></button>
      </div>
      {#if loadError}
        <Toast message={loadError} />
        <button type="button" onclick={refresh}>{$t('重试', 'Retry')}</button>
      {/if}
      {#if context?.participants.length}
        <ul class="participants" aria-label={$t('参与讨论的 Agent', 'Discussion agents')}>
          {#each context.participants as agent (agent.id)}
            <li>
              <Avatar profile={agent} small />
              <span title={agent.id}>{agent.name}</span>
              {#if canManageAgents && !context.active.has(agent.id)}
                <button type="button" disabled={drafts.busy || refreshing}
                  aria-label={$t(`移除 ${agent.name}`, `Remove ${agent.name}`)} title={$t('移除', 'Remove')}
                  onclick={() => removeAgent(agent)}><ProjectIcon icon="lucide:x" /></button>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
      {#if loaded && writable}
        <div class="detail-comment-composer-row">
          <Avatar {profile} />
          <Composer discussion={options} bind:this={rootComposer} draft={drafts.root} change={value => { drafts.root = value; }} {people} {invitees} busy={drafts.busy}
            placeholder={$t('发表评论…', 'Add a comment…')} submit={() => send(drafts.root)} />
        </div>
        {#if drafts.target && !byId.has(drafts.target.id)}
          <div role="alert">{$t('原评论已删除，请复制草稿。', 'The comment was deleted. Copy your draft.')}</div>
          {@render inlineForm()}
        {/if}
        {#if actionError}<Toast message={actionError} close={() => actionError = ''} />{/if}
      {/if}
      <ol class="detail-comments-list">
        {#each threads as { root, replies } (root.id)}
          <li class="detail-comment-item" data-comment-id={root.id}>
            <Avatar profile={root.author} />
            <div class="detail-comment-content">
              <div class="entry" class:highlighted={highlighted === root.id}>{@render entry(root)}</div>
              {#if replies.length}
                <ol class="detail-comment-replies">
                  {#each replies as reply (reply.id)}
                    <li class="detail-subreply-item" data-comment-id={reply.id}>
                      <Avatar profile={reply.author} small />
                      <div class="entry" class:highlighted={highlighted === reply.id}>{@render entry(reply)}</div>
                    </li>
                  {/each}
                </ol>
              {/if}
            </div>
          </li>
        {/each}
      </ol>
    </section>
    {#if history.length}
      <Timeline {history} {discussion} {task} />
    {/if}
  </div>
</div>

<style>
  .discussion {
    container-type: inline-size;
    color: var(--ink);
    font: 14px/1.6 var(--document-font);
    text-align: left;
    white-space: normal;
    overflow-wrap: anywhere;
    user-select: text;
    margin: 8px 0 14px;
    padding: 10px clamp(12px, 2vw, 20px) 14px;
    background: color-mix(in srgb, var(--sidebar) 68%, var(--canvas));
    border: 1px solid var(--divider-color, var(--line));
    border-radius: var(--field-radius, 10px);
    box-shadow: var(--field-shadow, inset 0 2px 5px var(--shadow-color), inset 0 1px 2px var(--shadow-color));
  }
  .layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; }
  .heading, .detail-comment-header, .detail-comment-footer, .detail-comment-hover-actions {
    display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
  }
  .heading { margin-bottom: 10px; font-size: 13px; }
  button { padding: 0 4px; min-height: 24px; border-radius: var(--control-radius, 4px); color: var(--muted); }
  .heading strong span { margin-inline-start: 8px; color: var(--muted); font-weight: 400; }
  .heading > button { display: grid; place-items: center; margin-inline-start: auto; width: 30px; height: 30px; }
  .sort { display: flex; align-items: center; gap: 4px; margin-inline-start: 6px; }
  .sort button { padding-inline: 6px; }
  .sort::before { content: ''; height: 12px; border-inline-start: 1px solid var(--divider-color, var(--line)); }
  .sort button:first-child { order: -1; }
  .participants, .participants li { display: flex; align-items: center; gap: 6px; }
  .participants { flex-wrap: wrap; gap: 4px 12px; list-style: none; margin: 0 0 10px; padding: 0; font-size: 13px; }
  .participants li { max-width: 100%; }
  .participants button { display: grid; place-items: center; flex-shrink: 0; }
  .participants button :global(svg) { width: 14px; height: 14px; }
  .reaction { display: inline-flex; align-items: center; gap: 4px; font-variant-numeric: tabular-nums; }
  .reaction :global(.project-icon) { color: inherit; }
  .reaction :global(svg) { width: 15px; height: 15px; }
  .reaction[aria-pressed=true] { background: var(--accent-soft); }
  .reaction[aria-pressed=true] :global(svg) { fill: color-mix(in srgb, currentColor 24%, transparent); }
  button:hover:not(:disabled) { color: var(--accent); background: var(--control-hover-background, var(--hover)); }
  .reaction:active:not(:disabled) { scale: .96; }
  .detail-comment-composer-row { align-items: start; padding-block: 2px 6px; }
  .detail-comment-composer-row > :global(span) { margin-top: 5px; }
  ol { list-style: none; margin: 0; padding: 0; }
  .detail-comment-item, .detail-comment-composer-row {
    display: grid; grid-template-columns: 34px minmax(0, 1fr); gap: 12px;
  }
  .detail-comment-item { padding: 14px 0; border-bottom: 1px solid var(--divider-color, var(--line)); }
  .detail-comment-item:last-child { padding-bottom: 0; border-bottom: 0; }
  .detail-comment-header { color: var(--muted); font-size: 13px; margin-bottom: 3px; }
  strong { color: var(--ink); font-weight: 600; }
  .detail-comment-body { white-space: pre-wrap; }
  .detail-comment-footer { margin-top: 4px; color: var(--muted); font-size: 12px; }
  .detail-comment-hover-actions { margin-left: auto; transition: opacity 120ms; }
  .detail-comment-replies {
    display: grid;
    gap: 16px;
    margin: 14px 0 6px;
  }
  .detail-subreply-item { display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 12px; font-size: 13.5px; }
  .mention { color: var(--accent); }
  button[aria-pressed=true] { color: var(--accent); font-weight: 600; }
  .entry { position: relative; min-width: 0; isolation: isolate; scroll-margin-block: 20px; }
  .entry::before {
    content: '';
    position: absolute;
    z-index: -1;
    inset: -6px -8px;
    border-radius: var(--control-radius, 5px);
    background: var(--accent-soft);
    pointer-events: none;
    opacity: 0;
    transition: opacity 240ms;
  }
  .highlighted::before { opacity: 1; transition-duration: 140ms; }
  .entry :global(form) { margin-block: 8px; }
  .detail-comment-footer time { font-variant-numeric: tabular-nums; margin-right: 4px; }
  @media (pointer: coarse) {
    button { min-width: 36px; min-height: 36px; }
  }
  .danger, [role=alert] { color: var(--danger); font-size: 13px; }
  @media (hover: hover) {
    .entry:not(:hover):not(:focus-within) .detail-comment-hover-actions { opacity: 0; pointer-events: none; }
  }
  @container (min-width: 580px) {
    .split { grid-template-columns: minmax(0, 1fr) minmax(165px, 27%); }
  }
  @container (max-width: 380px) {
    .detail-comment-item, .detail-comment-composer-row { gap: 6px; }
    .detail-subreply-item { gap: 10px; }
    .entry::before { inset-inline: -4px; }
    .detail-comment-footer { gap: 2px; }
    .detail-comment-hover-actions { margin-left: 0; }
  }
</style>
