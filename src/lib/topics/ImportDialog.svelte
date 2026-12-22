<script lang="ts">
  import { untrack } from 'svelte';
  import { t } from '../i18n';
  import { MAX_CANVAS_BUNDLE_BYTES } from '../canvas/bundle';
  import type { CanvasAssetPort } from '../canvas/types';
  import type { AppConfig, FilePort } from '../contracts';
  import { errorMessage } from '../errors';
  import type { ServiceTopics } from '../session/service-topics';
  import { importMarkdownTopic, importZipTopic, readNativeImport, topicNameFromFilename, type LegacyImportSource } from '../session/topic-transfer';
  import type { TopicDocument, TopicPort } from './types';

  interface Props {
    config: AppConfig;
    getImportStorage: () => { files: FilePort; topics: TopicPort; topicsDir: string };
    canvasAssets: CanvasAssetPort;
    assetsFor: (topicId: string) => CanvasAssetPort;
    native: boolean;
    android: boolean;
    localLibrary?: ServiceTopics;
    availableLegacySources: LegacyImportSource[];
    unimportedLegacySources: LegacyImportSource[];
    busy?: boolean;
    onRemoveLegacySource: (source: LegacyImportSource) => void;
    onTopicImported: (topic: TopicDocument) => void;
    onBatchImported: (topics: TopicDocument[], importedIntoCurrentLibrary: boolean, failedMessages: string[]) => Promise<void>;
    onClose: () => void;
    notify: (message: string) => void;
  }

  let {
    config = $bindable(), getImportStorage, canvasAssets, assetsFor, native, android,
    localLibrary: currentLocalLibrary, availableLegacySources, unimportedLegacySources, busy = $bindable(false),
    onRemoveLegacySource, onTopicImported, onBatchImported, onClose, notify,
  }: Props = $props();

  type PendingImportFile = {
    id: string;
    name: string;
    kind: 'md' | 'zip';
    checked: boolean;
  } & ({ path: string; file?: never } | { file: File; path?: never });
  let selectedLegacyKeys = $state(untrack(() => availableLegacySources.map(source => source.key)));
  let pendingImportFiles = $state<PendingImportFile[]>([]);
  let importFileInput = $state<HTMLInputElement>();
  const selectedImportCount = $derived(
    selectedLegacyKeys.filter(key => unimportedLegacySources.some(source => source.key === key)).length
    + pendingImportFiles.filter(file => file.checked).length,
  );

  function toggleLegacySelection(key: string): void {
    if (selectedLegacyKeys.includes(key)) selectedLegacyKeys = selectedLegacyKeys.filter(item => item !== key);
    else selectedLegacyKeys = [...selectedLegacyKeys, key];
  }

  function removeLegacySource(source: LegacyImportSource): void {
    selectedLegacyKeys = selectedLegacyKeys.filter(key => key !== source.key);
    onRemoveLegacySource(source);
  }

  function toggleAllLegacy(): void {
    if (selectedLegacyKeys.length === unimportedLegacySources.length) selectedLegacyKeys = [];
    else selectedLegacyKeys = unimportedLegacySources.map(source => source.key);
  }

  async function pickImportFiles(): Promise<void> {
    if (!native) {
      importFileInput?.click();
      return;
    }
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: true,
        directory: false,
        filters: [{ name: 'Markdown, ZIP', extensions: ['md', 'markdown', 'txt', 'zip'] }],
      });
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      const added: PendingImportFile[] = [];
      for (const path of paths) {
        if (typeof path !== 'string') continue;
        const kind: 'md' | 'zip' = /\.zip$/i.test(path) ? 'zip' : 'md';
        added.push({
          id: crypto.randomUUID(),
          name: topicNameFromFilename(path, $t('未命名主题')),
          kind,
          path,
          checked: true,
        });
      }
      pendingImportFiles = [...pendingImportFiles, ...added];
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  function onImportFileInputChange(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const chosen = [...(input.files ?? [])];
    if (!chosen.length) return;
    const added: PendingImportFile[] = chosen.map(file => ({
      id: crypto.randomUUID(),
      name: topicNameFromFilename(file.name, $t('未命名主题')),
      kind: /\.zip$/i.test(file.name) ? 'zip' : 'md',
      file,
      checked: true,
    }));
    pendingImportFiles = [...pendingImportFiles, ...added];
    input.value = '';
  }

  async function runBatchImport(): Promise<void> {
    if (busy || selectedImportCount === 0) return;
    busy = true;
    const importedTopics: TopicDocument[] = [];
    const failedMessages: string[] = [];
    const newlyImportedLegacyKeys = new Set(config.importedLegacyKeys ?? []);
    const excludedNext = new Set(config.excludedProjectIds ?? []);
    const succeededFileIds = new Set<string>();
    const localLibrary = currentLocalLibrary;
    const { files, topics, topicsDir } = getImportStorage();
    const destination = {
      topics: localLibrary ?? topics, canvasAssets, topicsDir, assetsFor: native ? assetsFor : undefined,
      newTopicId: localLibrary ? () => localLibrary.virtualId(crypto.randomUUID()) : undefined,
    };

    try {
      for (const source of unimportedLegacySources) {
        if (!selectedLegacyKeys.includes(source.key)) continue;
        try {
          const doc = await importMarkdownTopic({
            ...destination,
            files,
            name: source.name,
            sourcePath: source.path,
            icon: source.icon,
            archived: source.archived,
          });
          onTopicImported(doc);
          importedTopics.push(doc);
          newlyImportedLegacyKeys.add(source.key);
          if (source.excluded) excludedNext.add(doc.id);
          const view = source.kind === 'inspiration' ? config.inspiration?.view : config.projectViews[source.legacyId];
          if (view) config.projectViews[doc.id] = $state.snapshot(view);
        } catch (error) {
          failedMessages.push(`${source.name}：${errorMessage(error)}`);
        }
      }

      for (const item of pendingImportFiles) {
        if (!item.checked) continue;
        try {
          if (item.file && item.kind === 'zip' && item.file.size > MAX_CANVAS_BUNDLE_BYTES) {
            throw new Error($t('完整文档包不能超过 128 MiB。'));
          }
          const source = item.file
            ? item.kind === 'zip'
              ? { bytes: new Uint8Array(await item.file.arrayBuffer()) }
              : { rawText: await item.file.text() }
            : await readNativeImport(item.path, android, item.kind === 'zip');
          const options = { ...destination, name: item.name };
          const doc = 'bytes' in source
            ? await importZipTopic({ ...options, bytes: source.bytes })
            : await importMarkdownTopic({ ...options, files, ...source });
          onTopicImported(doc);
          importedTopics.push(doc);
          succeededFileIds.add(item.id);
        } catch (error) {
          failedMessages.push(`${item.name}：${errorMessage(error)}`);
        }
      }

      if (newlyImportedLegacyKeys.size) config.importedLegacyKeys = [...newlyImportedLegacyKeys];
      config.excludedProjectIds = excludedNext.size ? [...excludedNext] : undefined;
      pendingImportFiles = pendingImportFiles.filter(item => !succeededFileIds.has(item.id));
      selectedLegacyKeys = selectedLegacyKeys.filter(key => !newlyImportedLegacyKeys.has(key));
      await onBatchImported(importedTopics, !!localLibrary, failedMessages);
      if (failedMessages.length === 0) onClose();
    } finally {
      busy = false;
    }
  }
</script>

<input class="canvas-bundle-input" type="file" multiple accept=".md,.markdown,.txt,.zip,application/zip" bind:this={importFileInput} onchange={onImportFileInputChange} tabindex="-1" aria-hidden="true"/>
<h2 id="dialog-title">{$t("导入文档")}</h2>
{#if unimportedLegacySources.length > 0}
  <section class="import-section">
    <div class="import-section-head">
      <h3>{$t("旧版来源")}</h3>
      <button type="button" disabled={busy} onclick={toggleAllLegacy}>{$t(selectedLegacyKeys.length === unimportedLegacySources.length ? "取消全选" : "全选")}</button>
    </div>
    <div class="import-list">
      {#each unimportedLegacySources as source, index (source.key)}
        <div class="import-item">
          <input id="legacy-source-{index}" type="checkbox" disabled={busy} checked={selectedLegacyKeys.includes(source.key)} onchange={() => toggleLegacySelection(source.key)}/>
          <label class="import-item-body" for="legacy-source-{index}">
            <span class="import-item-head">
              <strong>{source.name}</strong>
              {#if source.archived}<span class="import-item-tag">{$t("已归档")}</span>{/if}
            </span>
            <span class="import-item-path" title={source.path}>{source.path}</span>
          </label>
          <button type="button" class="import-item-remove" disabled={busy} aria-label={$t("删除旧版来源 {name}", { name: source.name })} title={$t("仅删除来源记录，保留原文件")} onclick={() => removeLegacySource(source)}>{$t("删除")}</button>
        </div>
      {/each}
    </div>
  </section>
{/if}
<section class="import-section">
  <div class="import-section-head">
    <h3>{$t("选择文件")}</h3>
  </div>
  <div class="file-buttons">
    <button type="button" disabled={busy} onclick={() => void pickImportFiles()}>{$t("选择 Markdown 或 ZIP 文件")}</button>
  </div>
  {#if pendingImportFiles.length > 0}
    <div class="import-list">
      {#each pendingImportFiles as item (item.id)}
        <div class="import-item">
          <input type="checkbox" disabled={busy} bind:checked={item.checked} aria-label={item.name}/>
          <span class="import-item-body">
            <span class="import-item-head">
              <strong>{item.name}</strong>
              {#if !android || /\.(md|markdown|txt|zip)$/i.test(item.path ?? '')}
                <span class="import-item-tag">{item.kind === 'zip' ? 'ZIP' : 'MD'}</span>
              {/if}
            </span>
            {#if item.path}<span class="import-item-path" title={item.path}>{item.path}</span>{/if}
          </span>
          <button type="button" class="import-item-remove" disabled={busy} onclick={() => pendingImportFiles = pendingImportFiles.filter(candidate => candidate.id !== item.id)}>{$t("移除")}</button>
        </div>
      {/each}
    </div>
  {/if}
</section>
<div class="modal-actions">
  <button type="button" disabled={busy} onclick={onClose}>{$t("取消")}</button>
  <button type="button" class="primary" disabled={busy || selectedImportCount === 0} onclick={() => void runBatchImport()}>{$t("导入所选（{count}）", { count: selectedImportCount })}</button>
</div>
