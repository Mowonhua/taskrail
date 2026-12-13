/**
 * 文件职责：统一导出主题持久化契约、错误类型与平台端口工厂。
 */
import { BrowserTopicPort } from './browser';
import { TauriTopicPort } from './tauri';
import type { TopicPort } from './types';

export type {
  CreateTopicInput,
  SaveTopicInput,
  TaskAnchor,
  TopicDocument,
  TopicErrorCode,
  TopicErrorShape,
  TopicPort,
  TopicSummary,
  UpdateTopicInput,
} from './types';

export { isTopicError, normalizeTopicError, TopicError, topicErrorCode } from './errors';
export { TauriTopicPort } from './tauri';
export { BrowserTopicPort, type BrowserTopicPortOptions } from './browser';

/**
 * 函数职责：根据当前运行环境创建主题持久化端口。
 * 约束条件：native 为 true 时只返回 Tauri 原生适配器，不回退到浏览器存储。
 */
export function createTopicPort(native: boolean): TopicPort {
  return native ? new TauriTopicPort() : new BrowserTopicPort();
}
