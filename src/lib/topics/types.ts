/**
 * 文件职责：定义主题持久化端口的数据模型、输入参数与错误码类型。
 * 定义范围：与 kernel.md 对齐的主题摘要、正文快照、任务锚点与异步端口接口；不包含持久化实现。
 */

/**
 * 结构职责：记录单个待办在正文中的 UTF-16 范围与最近待办祖先身份。
 * 说明：与 src/lib/editor/task-anchors.ts 保持同形，后续集成时统一类型引用。
 */
export interface TaskAnchor {
  id: string;
  from: number;
  marker: number;
  to: number;
  parentId: string | null;
}

/** 结构职责：承载主题列表所需的轻量元数据，不含正文与任务锚点。 */
export interface TopicSummary {
  id: string;
  name: string;
  icon?: string;
  archived: boolean;
  revision: number;
}

/** 结构职责：承载主题完整读写快照；单一 Markdown 文本含归档内容，锚点按正文顺序排列。 */
export interface TopicDocument extends TopicSummary {
  text: string;
  anchors: TaskAnchor[];
}

/** 结构职责：创建主题的边界输入；id 由调用方预先生成 UUID。 */
export interface CreateTopicInput {
  id: string;
  name: string;
  icon?: string;
  text: string;
  anchors: readonly TaskAnchor[];
}

/** 结构职责：保存主题正文与任务锚点的边界输入；operationId 用于幂等重试。 */
export interface SaveTopicInput {
  id: string;
  expectedRevision: number;
  operationId: string;
  text: string;
  anchors: readonly TaskAnchor[];
}

/**
 * 结构职责：更新主题元数据的边界输入。
 * 约定：icon 为 string 时设置图标，为 null 时清除图标，省略时保持既有图标。
 */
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

/** 结构职责：与 Rust 端一致的结构化错误形状。 */
export interface TopicErrorShape {
  code: string;
  message: string;
}

/**
 * 接口职责：隔离平台主题持久化实现与应用会话逻辑。
 * 实现要求：写入与版本冲突校验必须原子完成，保留稳定错误码，不把原生端口回退到浏览器存储。
 */
export interface TopicPort {
  list(): Promise<TopicSummary[]>;
  read(id: string): Promise<TopicDocument>;
  create(input: CreateTopicInput): Promise<TopicDocument>;
  save(input: SaveTopicInput): Promise<TopicDocument>;
  update(input: UpdateTopicInput): Promise<TopicSummary>;
  remove(id: string, expectedRevision: number): Promise<void>;
}
