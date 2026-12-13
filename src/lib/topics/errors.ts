/**
 * 文件职责：提供主题持久化层的结构化错误类型与边界归一化工具。
 * 定义范围：保留内核错误码并兼容应用统一错误消息格式化。
 */
import type { TopicErrorCode } from './types';

/** 结构职责：携带稳定错误码的主题端口异常，可直接交由 errorMessage 展示或按 code 分支处理。 */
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

/**
 * 函数职责：把 Tauri 原生拒绝对象或底层异常归一为 TopicError。
 * 输出说明：已含非空字符串 code 时原样保留，否则归类为 TOPIC_IO。
 */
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
