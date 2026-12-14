<script lang="ts">
  /** 页内单选菜单；导航只改变活动项，确认后才写回绑定值，选项 value 必须唯一。 */
  import { tick, type Snippet } from "svelte";
  import { observeAnchoredPopover, positionAnchoredPopover } from './anchored-popover';

  interface Option {
    value: string;
    label: string;
    disabled?: boolean;
  }

  interface Props {
    id: string;
    label: string;
    value: string;
    options: Option[];
    placeholder?: string;
    searchLabel?: string;
    emptyLabel?: string;
    onselect?: (value: string) => void;
    renderOption?: Snippet<[Option]>;
    disabled?: boolean;
    /** 为紧凑设置列表使用左右排列；只改变布局，不改变选项、焦点及确认契约。 */
    inline?: boolean;
  }

  let {
    id, label, value = $bindable(), options: allOptions, placeholder, searchLabel, emptyLabel,
    onselect, renderOption, disabled = false, inline = false,
  }: Props = $props();
  let trigger: HTMLButtonElement;
  let popup: HTMLDivElement;
  let open = $state(false);
  let activeIndex = $state(-1);
  let query = $state('');
  let searchInput = $state<HTMLInputElement>();
  let list = $state<HTMLDivElement>();
  const options = $derived.by(() => {
    const keyword = query.trim().toLocaleLowerCase();
    return keyword ? allOptions.filter(option => option.label.toLocaleLowerCase().includes(keyword)) : allOptions;
  });
  let search = "";
  let searchAt = 0;
  const selected = $derived(allOptions.find((option) => option.value === value));
  const popupId = $derived(`${id}-listbox`);

  function close() {
    open = false;
    query = "";
    search = "";
    // manual popover 的顶层状态不随 Svelte 状态自动关闭；卸载前也必须清理。
    if (typeof popup?.hidePopover === "function" && popup.matches(":popover-open")) popup.hidePopover();
  }

  async function reveal(index = options.findIndex((option) => option.value === value)) {
    if (disabled || allOptions.length === 0) return;
    activeIndex = index >= 0 && !options[index]?.disabled ? index : options.findIndex(option => !option.disabled);
    if (activeIndex < 0 && !searchLabel) return;
    open = true;
    await tick();
    // 等待 hidden 更新后再进入顶层；异步间隙关闭或卸载时不能重新打开。
    if (!open || !popup?.isConnected) return;
    if (typeof popup.showPopover === "function" && !popup.matches(":popover-open")) popup.showPopover();
    searchInput?.focus();
    positionAnchoredPopover(trigger, popup, close);
    scrollActiveIntoView();
  }

  function scrollActiveIntoView() {
    const container = list ?? popup;
    const option = container?.children[activeIndex] as HTMLElement | undefined;
    if (!option) return;
    // 只滚动选项面板，避免 scrollIntoView 连带移动设置页或外层弹窗。
    if (option.offsetTop < container.scrollTop) container.scrollTop = option.offsetTop;
    const bottom = option.offsetTop + option.offsetHeight;
    if (bottom > container.scrollTop + container.clientHeight) container.scrollTop = bottom - container.clientHeight;
  }

  function activate(index: number) {
    const step = index < activeIndex ? -1 : 1;
    while (options[index]?.disabled) index += step;
    if (!options[index]) return;
    activeIndex = index;
    void tick().then(scrollActiveIntoView);
  }

  function commit(index: number) {
    const option = options[index];
    if (!option || option.disabled || disabled) return;
    if (onselect) onselect(option.value);
    else value = option.value;
    close();
    trigger.focus();
  }

  function searchOptions(character: string) {
    const now = Date.now();
    search = now - searchAt > 700 ? character : search + character;
    searchAt = now;
    const query = [...search].every((letter) => letter === character) ? character : search;
    const start = query.length === 1 ? activeIndex + 1 : activeIndex;
    for (let offset = 0; offset < options.length; offset += 1) {
      const index = (Math.max(0, start) + offset) % options.length;
      if (!options[index].disabled && options[index].label.toLocaleLowerCase().startsWith(query)) {
        activate(index);
        return;
      }
    }
  }

  function onKeydown(event: KeyboardEvent) {
    if (disabled || event.isComposing) return;
    if (event.key === "Tab") {
      if (searchLabel && open) trigger.focus();
      close();
      return;
    }
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      trigger.focus();
      close();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target === searchInput && !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
    const navigation = ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key);
    if (navigation) {
      event.preventDefault();
      const boundary = event.key === "Home" ? options.findIndex(option => !option.disabled)
        : event.key === "End" ? options.map(option => !option.disabled).lastIndexOf(true) : undefined;
      if (!open) {
        void reveal(boundary);
        return;
      }
      activate(boundary ?? activeIndex + (event.key === "ArrowDown" ? 1 : -1));
      return;
    }
    if (event.key === "Enter" || (event.key === " " && (!search || Date.now() - searchAt > 700))) {
      event.preventDefault();
      if (open) commit(activeIndex);
      else void reveal();
      return;
    }
    if (event.key.length === 1 && searchLabel) {
      event.preventDefault();
      query = event.key;
      void reveal();
      return;
    }
    if (event.key.length === 1) {
      event.preventDefault();
      if (!open) void reveal();
      searchOptions(event.key.toLocaleLowerCase());
    }
  }

  $effect(() => {
    if (disabled || allOptions.length === 0) close();
  });

  $effect(() => {
    if (!open) return;
    return observeAnchoredPopover(trigger, popup, close);
  });
</script>

<div class="theme-select-field" class:theme-select-inline={inline}>
  <label for={id} id={`${id}-label`}>{label}</label>
  <button
    bind:this={trigger}
    {id}
    {value}
    type="button"
    class="theme-select-trigger"
    role="combobox"
    aria-labelledby={`${id}-label`}
    aria-haspopup={searchLabel ? "dialog" : "listbox"}
    aria-expanded={open}
    aria-controls={popupId}
    aria-activedescendant={open && activeIndex >= 0 ? `${id}-option-${activeIndex}` : undefined}
    {disabled}
    onclick={() => open ? close() : void reveal()}
    onkeydown={onKeydown}
  >
    {#if renderOption && selected}
      {@render renderOption(selected)}
    {:else}
      <span>{selected?.label ?? placeholder ?? value}</span>
    {/if}
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></svg>
  </button>
  <div
    bind:this={popup}
    id={popupId}
    class="theme-select-popup dropdown"
    class:font-select-popup={!!searchLabel}
    role={searchLabel ? "dialog" : "listbox"}
    aria-labelledby={`${id}-label`}
    popover="manual"
    hidden={!open}
    style="position: fixed; margin: 0; bottom: auto; right: auto; box-sizing: border-box;"
  >
    {#if searchLabel}
      <input
        bind:this={searchInput}
        type="text"
        class="font-select-search"
        role="combobox"
        aria-expanded={open}
        aria-controls={id + '-results'}
        aria-activedescendant={activeIndex >= 0 ? id + '-option-' + activeIndex : undefined}
        aria-label={searchLabel}
        placeholder={searchLabel}
        value={query}
        oninput={event => {
          query = event.currentTarget.value;
          activeIndex = options.findIndex(option => !option.disabled);
          if (list) list.scrollTop = 0;
          void tick().then(() => { if (open) positionAnchoredPopover(trigger, popup, close); });
        }}
        onkeydown={onKeydown}
      />
      <div bind:this={list} class="font-select-options" id={id + '-results'} role="listbox" aria-labelledby={id + '-label'}>
        {@render items()}
      </div>
      {#if !options.length}<p class="font-select-status" role="status">{emptyLabel}</p>{/if}
    {:else}
      {@render items()}
    {/if}
  </div>
</div>

{#snippet items()}
  {#each options as option, index (option.value)}
    <button
      id={`${id}-option-${index}`}
      type="button"
      class="theme-select-option"
      role="option"
      tabindex="-1"
      disabled={option.disabled}
      aria-selected={option.value === value}
      data-active={index === activeIndex}
      data-value={option.value}
      onpointermove={() => { if (!option.disabled) activeIndex = index; }}
      onpointerdown={(event) => event.preventDefault()}
      onclick={() => commit(index)}
    >
      {#if renderOption}
        {@render renderOption(option)}
      {:else}
        <span>{option.label}</span>
      {/if}
      <span class="theme-select-check" aria-hidden="true">{option.value === value ? "✓" : ""}</span>
    </button>
  {/each}
{/snippet}
