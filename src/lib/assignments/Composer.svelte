<script lang="ts">
  import { tick } from 'svelte';
  import ProjectIcon from '../ProjectIcon.svelte';
  import { observeAnchoredPopover, positionAnchoredPopover } from '../anchored-popover';
  import Avatar from './Avatar.svelte';
  import MentionText from './MentionText.svelte';
  import { language as t } from './messages';
  import { editDraft, selectMention, type Draft } from './mentions';
  import CommentImages from './CommentImages.svelte';
  import { MAX_CANVAS_IMAGE_BYTES } from '../canvas/assets';
  import { replaceImageLinks } from './comment-images';
  import type { DraftImage } from './mentions';
  import type { DiscussionOptions, Profile } from './types';

  interface Props {
    discussion: DiscussionOptions;
    draft: Draft;
    change: (draft: Draft) => void;
    people: Profile[];
    invitees: ReadonlySet<string>;
    busy: boolean;
    placeholder: string;
    submit: () => void;
    cancel?: () => void;
    editing?: boolean;
  }

  const id = $props.id();
  let { discussion, draft, change, people, invitees, busy, placeholder, submit, cancel, editing = false }: Props = $props();
  let files: HTMLInputElement;
  let imageError = $state('');
  let dropping = $state(false);
  const canSend = $derived(!!draft.body.trim() || !!draft.images?.length);

  function updateImages(images: DraftImage[]) {
    const removed = draft.images?.filter(image => !images.includes(image)) ?? [];
    change({ ...replaceImageLinks(draft, removed), images });
    imageError = '';
  }

  function addImages(selected: File[]) {
    if (busy || !selected.length) return;
    const accepted = selected.filter(file => ['image/png', 'image/jpeg', 'image/webp'].includes(file.type)
      && file.size > 0 && file.size <= MAX_CANVAS_IMAGE_BYTES);
    if (accepted.length) updateImages([...(draft.images ?? []), ...accepted]);
    if (accepted.length !== selected.length) {
      imageError = $t('请选择不超过 20 MiB 的 PNG、JPEG 或 WebP 图片。', 'Choose PNG, JPEG or WebP images up to 20 MiB each.');
    }
    close();
    input.focus();
  }

  let form: HTMLFormElement;
  let input: HTMLTextAreaElement;
  let popup: HTMLDivElement;
  let mirror: HTMLDivElement;
  let composing = $state(false);
  let selection: [number, number] | undefined;
  let query = $state<{ start: number; end: number; keyword: string } | null>(null);
  let active = $state(0);
  const options = $derived.by(() => {
    if (!query) return [];
    const { keyword } = query;
    return people.filter(person => person.name.toLocaleLowerCase().includes(keyword));
  });
  const open = $derived(!busy && !composing && options.length > 0);
  const label = $derived($t('提及', 'Mention someone'));

  function close() {
    query = null;
  }

  function suggest(fromButton = false) {
    const end = input.selectionEnd;
    const before = input.value.slice(0, input.selectionStart);
    const match = /@([^@\s]*)$/.exec(before);
    const bound = match && draft.mentions.some(span => span.start === match.index);
    active = 0;
    if (fromButton) {
      const start = before.endsWith('@') ? input.selectionStart - 1 : input.selectionStart;
      query = { start, end, keyword: '' };
    } else if (match && !bound && input.selectionStart === end) {
      query = { start: match.index, end, keyword: match[1].toLocaleLowerCase() };
    } else {
      close();
    }
  }

  function update() {
    const body = input.value;
    const caret = input.selectionStart;
    const delta = body.length - draft.body.length;
    const start = Math.max(0, Math.min(selection?.[0] ?? caret, caret, caret - delta));
    const end = Math.max(selection?.[1] ?? 0, caret - delta);
    change(editDraft(draft, body, start, end));
    selection = undefined;
    if (!composing) suggest();
  }

  async function mention(profile: Profile) {
    if (!query || busy) return;
    const { start, end } = query;
    close();
    change(selectMention(draft, profile, start, end));
    await tick();
    input.focus();
    const caret = start + profile.name.length + 2;
    input.setSelectionRange(caret, caret);
  }

  function keydown(event: KeyboardEvent) {
    if (event.isComposing || composing || busy) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      form.requestSubmit();
      return;
    }
    if (!open) return;
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab'].includes(event.key)) {
      close();
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') close();
    else if (event.key === 'Enter') void mention(options[active] ?? options[0]);
    else {
      const step = event.key === 'ArrowDown' ? 1 : -1;
      active = (active + step + options.length) % options.length;
    }
  }

  $effect(() => {
    if (!open) return;
    popup.showPopover?.();
    return observeAnchoredPopover(form, popup, close);
  });

  $effect(() => {
    if (!open) return;
    if (active >= options.length) active = 0;
    positionAnchoredPopover(form, popup, close);
    const option = popup.children[active] as HTMLElement | undefined;
    if (!option) return;
    if (option.offsetTop < popup.scrollTop) popup.scrollTop = option.offsetTop;
    const bottom = option.offsetTop + option.offsetHeight;
    if (bottom > popup.scrollTop + popup.clientHeight) popup.scrollTop = bottom - popup.clientHeight;
  });

  export function focus(mention = false) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    if (mention) suggest(true);
  }
</script>

<form bind:this={form} class:dropping aria-busy={busy}
  ondragover={event => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
    dropping = !busy;
  }}
  ondragleave={event => { if (!form.contains(event.relatedTarget as Node | null)) dropping = false; }}
  ondrop={event => {
    dropping = false;
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    event.stopPropagation();
    addImages([...event.dataTransfer.files]);
  }}
  onsubmit={(event) => {
  event.preventDefault();
  close();
  if (!composing && !busy && canSend) submit();
}}>
  {#if draft.images?.length}
    <CommentImages images={draft.images} options={discussion} change={updateImages} {busy} />
  {/if}
  {#if imageError}<span class="image-error" role="alert">{imageError}</span>{/if}
  <div class="editor" class:colored={draft.mentions.length > 0 && !composing}>
    <div bind:this={mirror} class="mirror" aria-hidden="true"><MentionText body={draft.body} spans={draft.mentions} />{'\n'}</div>
    <textarea
      bind:this={input}
      rows={cancel ? 2 : 1}
      value={draft.body}
      {placeholder}
      aria-label={placeholder}
      aria-autocomplete="list"
      aria-controls={open ? id : undefined}
      aria-activedescendant={open ? id + '-' + active : undefined}
      readonly={busy}
      oncompositionstart={() => { composing = true; close(); }}
      oncompositionend={() => { composing = false; suggest(); }}
      onbeforeinput={() => selection = [input.selectionStart, input.selectionEnd]}
      onpaste={event => {
        if (!event.clipboardData?.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        addImages([...event.clipboardData.files]);
      }}
      oninput={update}
      onscroll={() => mirror.scrollTop = input.scrollTop}
      onclick={close}
      onkeydown={keydown}
    ></textarea>
  </div>
  <div class="actions">
    {#if busy && draft.images?.some(image => image instanceof File)}
      <span class="uploading" role="status">{$t('正在发送图片…', 'Sending images…')}</span>
    {/if}
    <input hidden type="file" accept="image/png,image/jpeg,image/webp" multiple bind:this={files}
      onchange={() => { addImages([...files.files ?? []]); files.value = ''; }} />
    <button type="button" class="attach" disabled={busy} title={$t('添加图片', 'Add images')}
      aria-label={$t('添加图片', 'Add images')} onclick={() => files.click()}><ProjectIcon icon="lucide:image" /></button>
    {#if people.length}
      <button type="button" class="mention" disabled={busy} title={label} aria-label={label}
        aria-haspopup="listbox" aria-expanded={open} aria-controls={id}
        onclick={() => {
          input.focus();
          if (open) close();
          else suggest(true);
        }}>@</button>
    {/if}
    {#if cancel}
      <button type="button" disabled={busy} onclick={cancel}>{$t('取消', 'Cancel')}</button>
    {/if}
    <button type="submit" disabled={busy || composing || !canSend}
      aria-label={editing ? $t('保存', 'Save') : $t('发送', 'Send')}
      title={editing ? $t('保存', 'Save') : $t('发送', 'Send')}>
      <ProjectIcon icon={editing ? 'lucide:check' : 'lucide:arrow-up'} />
    </button>
  </div>
  <div bind:this={popup} {id} role="listbox" aria-label={label} class="theme-select-popup dropdown"
    popover="manual" hidden={!open}>
    {#each options as person, index (person.id)}
      <button type="button" role="option" id={id + '-' + index} tabindex="-1"
        class="theme-select-option" aria-selected={index === active} data-active={index === active}
        onpointermove={() => active = index} onmousedown={event => event.preventDefault()}
        onclick={() => mention(person)}>
        <Avatar profile={person} small />
        <span>{person.name}</span>
        {#if people.some(other => other.id !== person.id && other.name === person.name)}
          <small>{person.id}</small>
        {/if}
        {#if invitees.has(person.id)}<small class="invite">{$t('邀请', 'Invite')}</small>{/if}
      </button>
    {/each}
  </div>
</form>

<style>
  form {
    background: var(--field-background, var(--surface));
    border: 1px solid var(--field-border, var(--line));
    border-radius: var(--field-radius, 5px);
    display: flex;
    align-items: flex-end;
    flex-wrap: wrap;
    gap: 4px 8px;
    padding: 6px 7px 6px 12px;
    box-shadow: var(--field-shadow, none);
    transition: border-color 140ms, outline-color 140ms;
    outline: 2px solid transparent;
    min-width: 0;
  }
  .uploading { color: var(--muted); font-size: 12px; }
  .image-error { color: var(--danger, var(--ink)); font-size: 12px; flex-basis: 100%; }
  form.dropping { background: var(--accent-soft); }
  .actions .attach:hover { color: var(--accent); }
  form.dropping, form:focus-within { border-color: var(--accent); outline-color: var(--accent-soft); }
  .editor { position: relative; flex: 1 1 128px; min-width: 0; }
  .mirror, form textarea {
    display: block;
    width: 100%;
    white-space: pre-wrap;
    overflow-wrap: break-word;
    word-break: normal;
    scrollbar-gutter: stable;
    font-family: inherit;
    letter-spacing: inherit;
    min-width: 0;
    padding: 4px 0;
    border: 0;
    min-height: calc(1.6em + 8px);
    max-height: 12em;
    background: transparent;
    font-size: 14px;
    line-height: 1.6;
    box-shadow: none;
  }
  .mirror {
    position: absolute;
    inset: 0;
    height: 100%;
    overflow: hidden;
    pointer-events: none;
    visibility: hidden;
    user-select: none;
  }
  .colored .mirror { visibility: visible; }
  .colored textarea { color: transparent; caret-color: var(--ink); }
  .colored textarea::selection { color: var(--selection-ink); background: var(--selection); }
  form textarea { position: relative; resize: none; field-sizing: content; }
  form textarea::placeholder { color: var(--muted); }
  .actions { margin-left: auto; display: flex; align-items: center; justify-content: flex-end; gap: 6px; }
  .actions button {
    position: relative;
    display: inline-grid;
    place-items: center;
    min-height: 30px;
    padding: 2px 7px;
    border-radius: var(--control-radius, 4px);
    color: var(--muted);
    font-size: 13px;
  }
  button[type=submit] { width: 30px; padding: 0; background: var(--accent); color: var(--canvas); border-radius: 50%; }
  button[type=submit] :global(.project-icon) { color: inherit; }
  button[type=submit]:disabled { background: var(--hover); color: var(--muted); opacity: .7; }
  button[type=submit]:active:not(:disabled) { scale: .94; }
  @media (pointer: coarse) {
    .actions button, button[type=submit] { min-height: 36px; min-width: 36px; }
  }
  .actions .mention { font-size: 16px; }
  .mention:hover, .mention[aria-expanded=true] { color: var(--accent); }
  .theme-select-popup.dropdown { max-width: min(260px, 100vw - 16px); }
  .theme-select-popup .theme-select-option { justify-content: flex-start; gap: 8px; }
  .theme-select-option small { overflow-wrap: anywhere; font-weight: 400; }
  .theme-select-option .invite { margin-inline-start: auto; }
</style>
