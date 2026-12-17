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

export function createTopicPort(native: boolean): TopicPort {
  return native ? new TauriTopicPort() : new BrowserTopicPort();
}
