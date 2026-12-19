import type { TaskAnchor } from '../editor/task-anchors';

export type { TaskAnchor };

export interface TopicSummary {
  id: string;
  name: string;
  icon?: string;
  archived: boolean;
  revision: number;
  updateOrder?: number;
}

export interface TopicDocument extends TopicSummary {
  text: string;
  anchors: TaskAnchor[];
}

export interface CreateTopicInput {
  id: string;
  name: string;
  icon?: string;
  text: string;
  anchors: readonly TaskAnchor[];
}

export interface SaveTopicInput {
  id: string;
  expectedRevision: number;
  operationId: string;
  text: string;
  anchors: readonly TaskAnchor[];
}

export interface UpdateTopicInput {
  id: string;
  expectedRevision: number;
  name: string;
  icon?: string | null;
  archived: boolean;
}

/** 内核约定的稳定错误码；TOPIC_IO 表示底层存储或桥接传输异常。 */
export type TopicErrorCode =
  | 'TOPIC_CONFLICT'
  | 'TOPIC_NOT_FOUND'
  | 'TOPIC_INVALID'
  | 'TOPIC_LOCKED'
  | 'TOPIC_FORBIDDEN'
  | 'TOPIC_EXISTS'
  | 'TOPIC_IO';

export interface TopicErrorShape {
  code: string;
  message: string;
}

export interface TopicPort {
  list(): Promise<TopicSummary[]>;
  read(id: string): Promise<TopicDocument>;
  create(input: CreateTopicInput): Promise<TopicDocument>;
  save(input: SaveTopicInput): Promise<TopicDocument>;
  update(input: UpdateTopicInput): Promise<TopicSummary>;
  remove(id: string, expectedRevision: number): Promise<void>;
}
