/**
 * 文件职责：提供主题资源路径、个人列表排序与置顶、旧版迁入、批量导入导出及聚合勾选等业务辅助。
 * 定义范围：不直接持有 Svelte 界面状态；旧文件只读不写，附件经内容寻址校验后托管到共享 .assets。
 */
import { EditorState } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { translate } from '../i18n';
import type { AppConfig, FilePort } from '../contracts';
import type { CanvasAssetPort } from '../canvas/types';
import { canvasAssetsFromText } from '../canvas/model';
import { exportBundle, importBundle, MAX_CANVAS_BUNDLE_BYTES } from '../canvas/bundle';
import { documentPathKey } from '../resource-paths';
import { markdownExtensions, parseDocument, taskIsComplete, taskToggleChanges } from '../markdown';
import { archiveLayoutSpec } from '../editor/archive-layout';
import { documentField, expandedCompletedGroupsField, foldsField, modeFacet, sourceViewFacet } from '../editor/state';
import { createTaskAnchors, getTaskAnchors, taskAnchorsExtension, type TaskAnchor } from '../editor/task-anchors';
import type { TopicDocument, TopicPort, TopicSummary } from '../topics';

/** 结构职责：表示可从旧版配置迁入主题库的单条来源记录。 */
export interface LegacyImportSource {
  key: string;
  kind: 'project' | 'inspiration';
  legacyId: string;
  name: string;
  path: string;
  icon?: string;
  archived: boolean;
  excluded: boolean;
  imported: boolean;
}

/**
 * 函数职责：解析主题虚拟文档与共享附件目录。
 * 约定：原生端固定为 appDataDir/topics（共享附件位于 appDataDir/topics/.assets/），浏览器预览固定为 topics。
 */
export async function resolveTopicsDirectory(native: boolean): Promise<string> {
  if (!native) return 'topics';
  const { appDataDir, join } = await import('@tauri-apps/api/path');
  return join(await appDataDir(), 'topics');
}

/**
 * 函数职责：为指定主题生成画布附件和恢复草稿共用的虚拟路径（不写磁盘真实 .md 文件）。
 */
export function topicResourcePath(topicsDir: string, topicId: string): string {
  const trimmed = topicsDir.replace(/[\\/]+$/, '');
  const separator = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/';
  return `${trimmed}${separator}${topicId}.md`;
}

/**
 * 函数职责：提取旧配置中可批量迁入的项目与灵感来源，保持原始配置只读不动。
 */
export function collectLegacySources(config: AppConfig, inspirationName: string): LegacyImportSource[] {
  const importedKeys = new Set(config.importedLegacyKeys ?? []);
  const excludedIds = new Set(config.excludedProjectIds ?? []);
  const sources: LegacyImportSource[] = [];
  for (const project of config.projects) {
    const key = documentPathKey(project.path);
    sources.push({
      key,
      kind: 'project',
      legacyId: project.id,
      name: project.name,
      path: project.path,
      icon: project.icon,
      archived: Boolean(project.archived),
      excluded: excludedIds.has(project.id),
      imported: importedKeys.has(key),
    });
  }
  if (config.inspiration) {
    const key = documentPathKey(config.inspiration.path);
    sources.push({
      key,
      kind: 'inspiration',
      legacyId: 'inspiration',
      name: inspirationName,
      path: config.inspiration.path,
      archived: false,
      excluded: false,
      imported: importedKeys.has(key),
    });
  }
  return sources;
}

/**
 * 函数职责：按个人置顶与自定义排序整理扁平主题列表，置顶项始终位于顶部且保留组内相对顺序。
 */
export function sortTopics(
  summaries: readonly TopicSummary[],
  pinnedIds?: readonly string[],
  orderIds?: readonly string[],
): TopicSummary[] {
  const pinnedRank = new Map<string, number>();
  pinnedIds?.forEach((id, index) => { if (!pinnedRank.has(id)) pinnedRank.set(id, index); });
  const orderRank = new Map<string, number>();
  orderIds?.forEach((id, index) => { if (!orderRank.has(id)) orderRank.set(id, index); });
  const baseRank = new Map<string, number>();
  summaries.forEach((topic, index) => baseRank.set(topic.id, index));

  return [...summaries].sort((left, right) => {
    const leftPinned = pinnedRank.has(left.id);
    const rightPinned = pinnedRank.has(right.id);
    if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
    if (leftPinned && rightPinned) {
      return (pinnedRank.get(left.id)! - pinnedRank.get(right.id)!) || (baseRank.get(left.id)! - baseRank.get(right.id)!);
    }
    const leftOrder = orderRank.get(left.id);
    const rightOrder = orderRank.get(right.id);
    if (leftOrder !== undefined && rightOrder !== undefined) return leftOrder - rightOrder;
    if (leftOrder !== undefined) return -1;
    if (rightOrder !== undefined) return 1;
    return baseRank.get(left.id)! - baseRank.get(right.id)!;
  });
}

/** 切换主题的本机置顶偏好；置顶顺序保留，新置顶项排在置顶区末尾。 */
export function togglePinnedTopic(pinnedIds: readonly string[] | undefined, topicId: string): string[] | undefined {
  const list = [...(pinnedIds ?? [])];
  const index = list.indexOf(topicId);
  if (index >= 0) list.splice(index, 1);
  else list.push(topicId);
  return list.length ? list : undefined;
}

/**
 * 函数职责：在同置顶分组内拖动重排主题，返回新的个人排序偏好；跨置顶分组或无变化返回 null。
 */
export function reorderTopics(
  visible: readonly TopicSummary[],
  pinnedIds: readonly string[] | undefined,
  orderIds: readonly string[] | undefined,
  sourceId: string,
  targetId: string,
  after: boolean,
): { pinnedTopicIds?: string[]; topicOrder?: string[] } | null {
  if (sourceId === targetId) return null;
  const pinnedSet = new Set(pinnedIds ?? []);
  const sourcePinned = pinnedSet.has(sourceId);
  const targetPinned = pinnedSet.has(targetId);
  if (sourcePinned !== targetPinned) return null;

  const groupIds = visible.filter(topic => pinnedSet.has(topic.id) === sourcePinned).map(topic => topic.id);
  if (!groupIds.includes(sourceId) || !groupIds.includes(targetId)) return null;

  const baseList = sourcePinned
    ? [...new Set([...(pinnedIds ?? []).filter(id => pinnedSet.has(id)), ...groupIds])]
    : [...new Set([...(orderIds ?? []).filter(id => !pinnedSet.has(id)), ...groupIds])];

  const withoutSource = baseList.filter(id => id !== sourceId);
  const targetIndex = withoutSource.indexOf(targetId);
  if (targetIndex < 0) return null;
  withoutSource.splice(targetIndex + Number(after), 0, sourceId);

  if (withoutSource.length === baseList.length && withoutSource.every((id, index) => id === baseList[index])) {
    return null;
  }
  return sourcePinned
    ? { pinnedTopicIds: withoutSource.length ? withoutSource : undefined, topicOrder: orderIds ? [...orderIds] : undefined }
    : { pinnedTopicIds: pinnedIds ? [...pinnedIds] : undefined, topicOrder: withoutSource.length ? withoutSource : undefined };
}

/** 从文件名或路径提取合法的非空主题名。 */
export function topicNameFromFilename(filename: string, fallback: string): string {
  const base = filename.split(/[\\/]/).pop() ?? '';
  const stripped = base.replace(/\.(?:md|markdown|txt|zip)$/i, '').trim();
  return stripped || fallback;
}

/**
 * 函数职责：按原文引用的画布图片清单，从来源路径安全转移并复验写入到主题共享 .assets 目录。
 * 约束条件：任一附件缺失或校验失败直接抛错，不创建残留主题。
 */
export async function migrateCanvasAssets(
  sourcePath: string,
  destPath: string,
  text: string,
  canvasAssets: CanvasAssetPort,
  target = canvasAssets,
): Promise<void> {
  const assets = canvasAssetsFromText(text);
  for (const asset of assets) {
    const bytes = await canvasAssets.read(sourcePath, asset);
    const saved = await target.put(destPath, bytes, asset.mimeType);
    if (saved.id !== asset.id || saved.size !== asset.size || saved.path !== asset.path) {
      throw new Error(translate('画布图片校验失败。'));
    }
    await target.read(destPath, asset);
  }
}

interface ImportTopicOptions {
  topics: TopicPort;
  canvasAssets: CanvasAssetPort;
  assetsFor?: (id: string) => CanvasAssetPort;
  topicsDir: string;
  name: string;
  icon?: string;
}

export interface ImportMarkdownTopicOptions extends ImportTopicOptions {
  files: Pick<FilePort, 'read'>;
  /** 本地或旧版来源文件路径；只读不写，同时用于转移同目录 .assets/ 附件。 */
  sourcePath?: string;
  /** 浏览器文件选择器直接读取的 Markdown 正文。 */
  rawText?: string;
  archived?: boolean;
}

async function importTopic(
  options: ImportTopicOptions,
  transfer: (path: string, target: CanvasAssetPort) => Promise<string>,
): Promise<TopicDocument> {
  const { topics, canvasAssets, assetsFor } = options;
  const id = crypto.randomUUID();
  const input = { id, name: options.name.trim(), icon: options.icon };
  const path = topicResourcePath(options.topicsDir, id);
  let empty: TopicDocument | undefined;
  // 原生端首次上传前建档。正文发布前只能从磁盘复验本次成功上传的图片。
  let uploaded: string | undefined;
  const target: CanvasAssetPort = assetsFor ? {
    async put(dest, bytes, mime) {
      empty ??= await topics.create({ ...input, text: '', anchors: [] });
      const saved = await assetsFor(id).put(dest, bytes, mime);
      uploaded = saved.id;
      return saved;
    },
    read(dest, asset) {
      if (dest !== path || uploaded !== asset.id) throw new Error(translate('画布图片校验失败。'));
      return canvasAssets.read(dest, asset);
    },
  } : canvasAssets;
  try {
    const text = await transfer(path, target);
    const anchors = createTaskAnchors(parseDocument(text));
    if (!empty) return topics.create({ ...input, text, anchors });
    return await topics.save({ id, expectedRevision: empty.revision, operationId: crypto.randomUUID(), text, anchors });
  } catch (error) {
    if (empty) await topics.remove(id, empty.revision).catch(() => {});
    throw error;
  }
}

async function directoryKey(path: string): Promise<string> {
  const directory = isTauri() ? await invoke<string>('canonical_file_path', { path, create: false }) : path;
  return documentPathKey(directory).replace(/\/+$/, '');
}

export async function importMarkdownTopic(options: ImportMarkdownTopicOptions): Promise<TopicDocument> {
  const created = await importTopic(options, async (dest, target) => {
    const { sourcePath, files, canvasAssets } = options;
    const text = sourcePath !== undefined
      ? (await files.read(sourcePath)).text
      : (options.rawText ?? '').replace(/\r\n/g, '\n');
    const assets = canvasAssetsFromText(text);
    if (!assets.length) return text;
    const missing = translate('缺少画布图片，请导入含附件的完整 ZIP 包。');
    if (sourcePath !== undefined) {
      const directory = sourcePath.slice(0, Math.max(sourcePath.lastIndexOf('/'), sourcePath.lastIndexOf('\\')) + 1);
      if (options.assetsFor && await directoryKey(directory) === await directoryKey(options.topicsDir)) throw new Error(missing);
      await migrateCanvasAssets(sourcePath, dest, text, canvasAssets, target);
    } else {
      if (options.assetsFor) throw new Error(missing);
      for (const asset of assets) {
        try { await canvasAssets.read(dest, asset); }
        catch { throw new Error(missing); }
      }
    }
    return text;
  });
  return options.archived ? archiveImportedTopic(options.topics, created) : created;
}

export async function archiveImportedTopic(topics: TopicPort, created: TopicDocument): Promise<TopicDocument> {
  const summary = await topics.update({
    id: created.id,
    expectedRevision: created.revision,
    name: created.name,
    icon: created.icon ?? null,
    archived: true,
  });
  return { ...created, ...summary };
}

export interface ImportZipTopicOptions extends ImportTopicOptions {
  bytes: Uint8Array;
}

/**
 * 函数职责：验证并导入包含画布附件的完整主题 ZIP 包，附件托管到 appDataDir/topics/.assets/。
 */
export async function importZipTopic(options: ImportZipTopicOptions): Promise<TopicDocument> {
  if (options.bytes.byteLength > MAX_CANVAS_BUNDLE_BYTES) {
    throw new Error(translate('完整文档包不能超过 128 MiB。'));
  }
  return importTopic(options, async (documentPath, port) => {
    const imported = await importBundle({ bytes: options.bytes, documentPath, port });
    return imported.text;
  });
}

/** 函数职责：按正文实际引用的画布附件打包导出完整主题 ZIP。 */
export async function exportTopicZip(options: {
  text: string;
  topicId: string;
  topicsDir: string;
  canvasAssets: CanvasAssetPort;
}): Promise<Uint8Array> {
  const documentPath = topicResourcePath(options.topicsDir, options.topicId);
  return exportBundle({
    text: options.text,
    documentPath,
    assets: canvasAssetsFromText(options.text),
    port: options.canvasAssets,
  });
}

export async function readNativeImport(path: string, android: boolean, zip: boolean): Promise<
  { bytes: Uint8Array } | { rawText: string } | { sourcePath: string }
> {
  if (!android) {
    if (!zip) return { sourcePath: path };
    return { bytes: new Uint8Array(await invoke<ArrayBuffer>('read_canvas_bundle', { path })) };
  }
  // Android 内容提供方可返回没有文件名和扩展名的 URI。
  const { readFile } = await import('@tauri-apps/plugin-fs');
  const bytes = await readFile(path);
  const zipHeader = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4;
  if (zip || zipHeader) return { bytes };
  return { rawText: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
}

/** 为尚未挂载编辑会话的主题构造最小独立 EditorState，复用同一语法树、归档布局与待办锚点规则。 */
export function createStandaloneTopicState(text: string, anchors?: readonly TaskAnchor[]): EditorState {
  return EditorState.create({
    doc: text,
    extensions: [
      markdown({ extensions: markdownExtensions, addKeymap: false }),
      modeFacet.of('todo'),
      sourceViewFacet.of('todo'),
      documentField,
      taskAnchorsExtension(anchors),
      foldsField,
      expandedCompletedGroupsField,
    ],
  });
}

/**
 * 函数职责：在不挂载完整编辑视图的情况下完成待办勾选并执行归档布局整理，保留所有待办稳定 UUID。
 * 异常说明：父待办存在未完成子项且 group=false 时抛出 TASK_GROUP_REQUIRED，由界面提供“完成整组”。
 */
export function toggleTaskInState(
  state: EditorState,
  itemFrom: number,
  group = false,
): { state: EditorState; text: string; anchors: readonly TaskAnchor[] } {
  const before = state.field(documentField);
  const changes = taskToggleChanges(before, itemFrom, group);
  const toggled = state.update({
    changes,
    annotations: isolateHistory.of('full'),
    userEvent: 'input.complete',
    filter: false,
  });
  const after = toggled.state.field(documentField);
  const checked = new Set(after.tasks.filter(item => taskIsComplete(after, item)).map(item => item.from));
  const completedFrom = before.tasks
    .filter(item => !taskIsComplete(before, item))
    .map(item => toggled.changes.mapPos(item.from, 1))
    .filter(from => checked.has(from));
  const layout = archiveLayoutSpec(toggled.state, completedFrom);
  const finalState = layout
    ? toggled.state.update({ ...layout, annotations: isolateHistory.of('full'), filter: false }).state
    : toggled.state;
  return {
    state: finalState,
    text: finalState.doc.toString(),
    anchors: getTaskAnchors(finalState),
  };
}
