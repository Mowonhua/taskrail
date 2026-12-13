import type { AssignmentSession, DiscussionOptions } from './types';
import type { Draft } from './mentions';

export class CommentDrafts {
  root = $state<Draft>({ body: '', mentions: [] });
  target = $state<{
    action: 'reply' | 'edit';
    id: string;
    author: string;
    draft: Draft;
    original: string;
  } | null>(null);
  busy = $state(false);
  version = $state(0);
}

const drafts = new Map<string, Map<string, CommentDrafts>>();

function accountKey(session: AssignmentSession) {
  return JSON.stringify([session.serviceId, session.profile.id]);
}

export function taskDrafts(options: DiscussionOptions, task: string) {
  const account = accountKey(options);
  const key = JSON.stringify([options.topic, task]);
  const saved = drafts.get(account) ?? new Map<string, CommentDrafts>();
  const entry = saved.get(key) ?? new CommentDrafts();
  saved.set(key, entry);
  drafts.set(account, saved);
  return entry;
}

export function clearDiscussionDrafts(session: AssignmentSession) {
  drafts.delete(accountKey(session));
}
