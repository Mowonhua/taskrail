import type { Snapshot } from './visuals';
import type { Profile } from './types';

export interface Mention {
  id: string;
  start: number;
  text: string;
}

export type DraftImage = File | Snapshot;

export interface Draft {
  images?: DraftImage[];
  body: string;
  mentions: Mention[];
}

export function editDraft(draft: Draft, body: string, start: number, end: number): Draft {
  const delta = body.length - draft.body.length;
  const mentions: Mention[] = [];
  for (const mention of draft.mentions) {
    if (mention.start + mention.text.length <= start &&
      body.startsWith(mention.text, mention.start)) {
      mentions.push(mention);
    } else if (mention.start >= end &&
      body.startsWith(mention.text, mention.start + delta)) {
      mentions.push({ ...mention, start: mention.start + delta });
    }
  }
  return { ...draft, body, mentions };
}

export function selectMention(draft: Draft, profile: Profile, start: number, end: number) {
  const text = '@' + profile.name;
  const body = draft.body.slice(0, start) + text + ' ' + draft.body.slice(end);
  const next = editDraft(draft, body, start, end);
  next.mentions.push({ id: profile.id, start, text });
  next.mentions.sort((left, right) => left.start - right.start);
  return next;
}

export function recipients(draft: Draft, profiles: readonly Profile[]) {
  const available = new Set(profiles.map(profile => profile.id));
  return [...new Set(draft.mentions.filter(mention =>
    available.has(mention.id) && draft.body.startsWith(mention.text, mention.start)
  ).map(mention => mention.id))];
}
