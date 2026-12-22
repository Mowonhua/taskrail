<script lang="ts">
  interface Comparison {
    label: string;
    text: string | undefined;
  }

  interface DialogAction {
    label: string;
    onclick: () => void | Promise<void>;
  }

  interface Props {
    eyebrow: string;
    title: string;
    description: string;
    muted?: boolean;
    left: Comparison;
    right: Comparison;
    exportAction: DialogAction;
    secondaryAction: DialogAction;
    primaryAction: DialogAction & { disabled: boolean };
  }

  let { eyebrow, title, description, muted, left, right, exportAction, secondaryAction, primaryAction }: Props = $props();
</script>

<p class="eyebrow">{eyebrow}</p><h2 id="dialog-title">{title}</h2><p class={muted ? 'muted' : undefined}>{description}</p>
<div class="compare"><label>{left.label}<textarea readonly value={left.text}></textarea></label><label>{right.label}<textarea readonly value={right.text}></textarea></label></div>
<div class="modal-actions"><button onclick={exportAction.onclick}>{exportAction.label}</button><button onclick={secondaryAction.onclick}>{secondaryAction.label}</button><button class="primary" disabled={primaryAction.disabled} onclick={primaryAction.onclick}>{primaryAction.label}</button></div>
