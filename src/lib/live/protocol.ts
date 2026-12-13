import { topicErrorCode } from '../topics/errors';

export interface LiveClient {
  rpc<T>(action: string, params: Record<string, unknown>): Promise<T>;
}

export type LiveRole = 'owner' | 'editor' | 'commenter' | 'viewer';

export function revoked(error: unknown): boolean {
  const code = topicErrorCode(error);
  return code === 'UNAUTHORIZED' || code === 'TOPIC_FORBIDDEN' || code === 'TOPIC_NOT_FOUND';
}
