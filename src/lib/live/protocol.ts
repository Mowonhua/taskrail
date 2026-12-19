import { topicErrorCode } from '../topics/errors';
import type { SaveTopicInput, TopicDocument } from '../topics/types';

export interface LiveClient {
  onMissingImages?: (topic: string, missing: string[]) => void;
  rpc<T>(action: string, params: Record<string, unknown>): Promise<T>;
}

export type LiveRole = 'owner' | 'editor' | 'commenter' | 'viewer';

export interface LiveDocument extends TopicDocument {
  role?: LiveRole;
  grantId?: string;
}

export interface GrantedSave extends SaveTopicInput {
  expectedGrantId: string;
}

export function revoked(error: unknown): boolean {
  const code = topicErrorCode(error);
  return code === 'UNAUTHORIZED' || code === 'TOPIC_FORBIDDEN' || code === 'TOPIC_NOT_FOUND';
}
