<script lang="ts">
  import { tick } from 'svelte';
  import { language as t } from './messages';
  import { editDraft, selectMention, type Draft } from './mentions';
  import type { Profile } from './types';

  interface Props {
    draft: Draft;
    change: (draft: Draft) => void;
    people: Profile[];
    busy: boolean;
    placeholder: string;
    submit: () => void;
    cancel?: () => void;
    editing?: boolean;
  }

  let { draft, change, people, busy, placeholder, submit, cancel, editing = false }: Props = $props();
  let input: HTMLTextAreaElement;
  let composing = $state(false);
  let selection: [number, number] | undefined;
  const names = $derived(people.map(person => person.name));

  function update() {
    const body = input.value;
    const caret = input.selectionStart;
    const delta = body.length - draft.body.length;
    const start = Math.max(0, Math.min(selection?.[0] ?? caret, caret, caret - delta));
    const end = Math.max(selection?.[1] ?? 0, caret - delta);
    change(editDraft(draft, body, start, end));
    selection = undefined;
  }

  async function mention(select: HTMLSelectElement) {
    const profile = people.find(person => person.id === select.value);
    select.value = '';
    if (!profile) return;
    let start = input.selectionStart;
    if (draft.body[start - 1] === '@') start--;
    change(selectMention(draft, profile, start, input.selectionEnd));
    await tick();
    input.focus();
    const caret = start + profile.name.length + 2;
    input.setSelectionRange(caret, caret);
  }

  export function focus() {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
</script>

<form onsubmit={(event) => {
  event.preventDefault();
  if (!composing && !busy && draft.body.trim()) submit();
}}>
  <textarea
    bind:this={input}
    rows={cancel ? 2 : 1}
    value={draft.body}
    {placeholder}
    aria-label={placeholder}
    readonly={busy}
    oncompositionstart={() => composing = true}
    oncompositionend={() => composing = false}
    onbeforeinput={() => selection = [input.selectionStart, input.selectionEnd]}
    oninput={update}
    onkeydown={(event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing && !composing) {
        event.preventDefault();
        input.form?.requestSubmit();
      }
    }}
  ></textarea>
  <div class="actions">
    {#if !editing && people.length}
      <label title={$t('提及成员', 'Mention someone')}>@
        <select disabled={busy} aria-label={$t('提及成员', 'Mention someone')} onchange={event => mention(event.currentTarget)}>
          <option value="" disabled selected>{$t('提及成员', 'Mention someone')}</option>
          {#each people as person (person.id)}
            <option value={person.id}>{person.name}{names.indexOf(person.name) !== names.lastIndexOf(person.name) ? ' (' + person.id + ')' : ''}</option>
          {/each}
        </select>
      </label>
    {/if}
    {#if cancel}
      <button type="button" disabled={busy} onclick={cancel}>{$t('取消', 'Cancel')}</button>
    {/if}
    <button type="submit" disabled={busy || composing || !draft.body.trim()}>
      {editing ? $t('保存', 'Save') : $t('发送', 'Send')}
    </button>
  </div>
</form>

<style>
  form {
    background: var(--field-background, var(--surface));
    border: 1px solid var(--field-border, var(--line));
    border-radius: var(--field-radius, 5px);
    padding: 7px 10px;
    min-width: 0;
  }
  form:focus-within { border-color: var(--accent); }
  form textarea {
    display: block;
    width: 100%;
    padding: 0;
    border: 0;
    resize: vertical;
    field-sizing: content;
    min-height: 1.6em;
    max-height: 12em;
    background: transparent;
    font-size: 14px;
    line-height: 1.6;
    box-shadow: none;
  }
  .actions { display: flex; align-items: center; justify-content: flex-end; gap: 6px; }
  label, button {
    position: relative;
    display: inline-grid;
    place-items: center;
    min-height: 26px;
    padding: 2px 7px;
    border-radius: var(--control-radius, 4px);
    color: var(--muted);
    font-size: 13px;
  }
  button[type=submit] { color: var(--accent); font-weight: 600; }
  label { margin-right: auto; font-size: 16px; }
  label:hover, label:focus-within { background: var(--hover); color: var(--accent); }
  label select { position: absolute; inset: 0; width: 100%; opacity: 0; cursor: pointer; padding: 0; }
</style>
