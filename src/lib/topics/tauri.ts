import { invoke } from '@tauri-apps/api/core';
import { pendingVisuals } from '../assignments/visuals';
import { localClient } from '../collaboration/client';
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

  async save(input: SaveTopicInput): Promise<TopicDocument> {
    const prepared = await pendingVisuals(localClient, input);
    if (prepared.visuals) {
      return localClient.rpc<TopicDocument>('save_topic', { input, ...prepared });
    }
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
