import type { TopicDocument } from '../topics/types';
import { TopicError, topicErrorCode } from '../topics/errors';
import { revoked, type LiveClient, type LiveRole } from './protocol';

interface Selection {
  anchor: number;
  head: number;
}

export interface LiveCursor extends Selection {
  revision: number;
  instanceId: string;
  deviceId: string;
  profile: { id: string; name: string; avatar?: string | null };
}

interface Pull {
  revision: number;
  document?: TopicDocument;
  role: LiveRole;
  presence: LiveCursor[];
  event: number;
  changed: boolean;
}

export interface SubscriptionOptions {
  client: LiveClient;
  topic: string;
  revision: () => number;
  selection: () => Selection | null;
  onDocument: (doc: TopicDocument) => void | Promise<void>;
  onPresence?: (cursors: LiveCursor[]) => void;
  onRole?: (role: LiveRole) => void;
  onEvent?: (event: number) => void;
  onRevoked: (error: unknown) => void;
  onError?: (error: unknown) => void;
}

export function subscribeTopic(options: SubscriptionOptions) {
  const { client, topic } = options;
  const device = { topic, deviceId: crypto.randomUUID() };
  let stopped = false;
  let event: number | undefined;
  let revision = 0;
  let delay = 0;
  let sending = false;
  let lastSent = 0;
  let poll: ReturnType<typeof setTimeout>;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout>;
  const heartbeat = setInterval(publish, 5000);

  function leave() {
    void client.rpc('collab_leave', device).catch(() => {});
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    clearTimeout(poll);
    clearTimeout(scheduled);
    clearTimeout(expiry);
    options.onPresence?.([]);
    leave();
  }

  function failed(error: unknown) {
    if (stopped) return;
    revision = 0;
    options.onPresence?.([]);
    if (revoked(error)) {
      stop();
      options.onRevoked(error);
    } else {
      options.onError?.(error);
    }
  }

  function publish() {
    if (stopped || !revision || scheduled) return;
    scheduled = setTimeout(async () => {
      scheduled = undefined;
      if (stopped || sending || !revision || revision !== options.revision()) return;
      const selection = options.selection();
      if (!selection) return;
      sending = true;
      lastSent = Date.now();
      try {
        await client.rpc('collab_presence', { ...device, revision, anchor: selection.anchor, head: selection.head });
      } catch (error) {
        if (topicErrorCode(error) !== 'TOPIC_CONFLICT') failed(error);
      } finally {
        sending = false;
        if (stopped) leave();
      }
    }, Math.max(0, lastSent + 180 - Date.now()));
  }

  async function pull() {
    const requested = options.revision();
    const afterRevision = Math.max(0, requested);
    try {
      const result = await client.rpc<Pull>('collab_pull', {
        ...device, afterRevision, waitMs: 10000, ...(event === undefined ? {} : { afterEvent: event }),
      });
      if (stopped) return;
      if (result.document && (result.document.id !== topic || result.document.revision !== result.revision)) {
        throw new TopicError('TOPIC_INVALID', '主题更新与请求不符。');
      }
      const wasDisconnected = !revision;
      revision = result.revision;
      options.onRole?.(result.role);
      if (stopped) return;
      if (event !== result.event || wasDisconnected) options.onEvent?.(result.event);
      event = result.event;
      if (stopped) return;
      if (result.document && options.revision() === requested) {
        await options.onDocument(result.document);
      }
      if (stopped) return;
      const ready = revision === options.revision() && options.selection() !== null;
      options.onPresence?.(ready ? result.presence.filter(cursor => cursor.revision === revision) : []);
      clearTimeout(expiry);
      expiry = setTimeout(() => options.onPresence?.([]), 15000);
      if (wasDisconnected || result.document) publish();
      // 输入法、画布或待裁决冲突可能让编辑器长时间停在旧版本。
      delay = options.revision() === revision ? 100 : Math.min(5000, Math.max(500, delay * 2));
    } catch (error) {
      failed(error);
      delay = Math.min(30000, Math.max(1000, delay * 2));
    }
    if (!stopped) poll = setTimeout(pull, delay);
  }

  void pull();
  return { stop, publish };
}
