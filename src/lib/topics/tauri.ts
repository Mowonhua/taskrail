/**
 * 文件职责：将 TopicPort 适配到 Tauri 原生内核命令。
 * 定义范围：严格按 kernel.md 约定发送命名参数并保留内核错误码；不提供浏览器存储回退。
 */
import { invoke } from '@tauri-apps/api/core';
import { normalizeTopicError } from './errors';
import type {
  CreateTopicInput,
  SaveTopicInput,
  TaskAnchor,
  TopicDocument,
  TopicPort,
  TopicSummary,
  UpdateTopicInput,
} from './types';

function cloneAnchors(anchors: readonly TaskAnchor[]): TaskAnchor[] {
  return anchors.map(anchor => ({
    id: anchor.id,
    from: anchor.from,
    marker: anchor.marker,
    to: anchor.to,
    parentId: anchor.parentId,
  }));
}

async function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return args === undefined ? await invoke<T>(name) : await invoke<T>(name, args);
  } catch (cause: unknown) {
    throw normalizeTopicError(cause);
  }
}

/**
 * 接口职责：通过 Tauri IPC 调用内嵌 Rust 主题仓储。
 * 约束条件：原生命令失败时直接抛出保留错误码的 TopicError，绝不回退到浏览器预览数据。
 */
export class TauriTopicPort implements TopicPort {
  list(): Promise<TopicSummary[]> {
    return command<TopicSummary[]>('list_topics');
  }

  read(id: string): Promise<TopicDocument> {
    return command<TopicDocument>('read_topic', { id });
  }

  create(input: CreateTopicInput): Promise<TopicDocument> {
    const payload: Record<string, unknown> = {
      id: input.id,
      name: input.name,
      text: input.text,
      anchors: cloneAnchors(input.anchors),
    };
    if (input.icon !== undefined) payload.icon = input.icon;
    return command<TopicDocument>('create_topic', { input: payload });
  }

  save(input: SaveTopicInput): Promise<TopicDocument> {
    return command<TopicDocument>('save_topic', {
      input: {
        id: input.id,
        expectedRevision: input.expectedRevision,
        operationId: input.operationId,
        text: input.text,
        anchors: cloneAnchors(input.anchors),
      },
    });
  }

  update(input: UpdateTopicInput): Promise<TopicSummary> {
    const payload: Record<string, unknown> = {
      id: input.id,
      expectedRevision: input.expectedRevision,
      name: input.name,
      archived: input.archived,
    };
    if (input.icon !== undefined) payload.icon = input.icon;
    return command<TopicSummary>('update_topic', { input: payload });
  }

  remove(id: string, expectedRevision: number): Promise<void> {
    return command<void>('delete_topic', { id, expectedRevision });
  }
}
