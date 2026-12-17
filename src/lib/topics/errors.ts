import type { TopicErrorCode } from './types';

export class TopicError extends Error {
  readonly code: string;

  constructor(code: TopicErrorCode | (string & {}), message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TopicError';
    this.code = code;
  }
}

export function isTopicError(error: unknown): error is TopicError {
  return error instanceof TopicError;
}

export function topicErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

export function normalizeTopicError(cause: unknown, fallbackCode: TopicErrorCode = 'TOPIC_IO'): TopicError {
  if (cause instanceof TopicError) return cause;
  if (typeof cause === 'object' && cause !== null) {
    const code = 'code' in cause && typeof cause.code === 'string' && cause.code.length > 0
      ? cause.code
      : fallbackCode;
    const message = 'message' in cause && typeof cause.message === 'string'
      ? cause.message
      : cause instanceof Error
        ? cause.message
        : code;
    return new TopicError(code, message, { cause });
  }
  return new TopicError(fallbackCode, typeof cause === 'string' ? cause : String(cause), { cause });
}
