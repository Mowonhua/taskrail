import type { Locale } from './i18n';
import { recommendedEmojis } from './project-icons';

export interface EmojiEntry {
  group?: number;
  hexcode: string;
  label: string;
  order?: number;
  tags?: string[];
  unicode: string;
}

export interface EmojiCategory {
  id: string;
  label: string;
  order: number;
  emojis: EmojiEntry[];
}

export interface EmojiDataset {
  entries: EmojiEntry[];
  categories: EmojiCategory[];
  recommended: EmojiEntry[];
}

export interface EmojiSearchResult {
  items: EmojiEntry[];
  total: number;
}

interface Messages {
  groups: { key: string; message: string; order: number }[];
}

const cache = new Map<Locale, Promise<EmojiDataset>>();

export function loadEmojiDataset(locale: Locale): Promise<EmojiDataset> {
  let pending = cache.get(locale);
  if (!pending) {
    pending = load(locale); cache.set(locale, pending);
    pending.catch(() => cache.delete(locale));
  }
  return pending;
}

async function load(locale: Locale): Promise<EmojiDataset> {
  const [compactModule, messagesModule] = locale === 'en'
    ? await Promise.all([import('emojibase-data/en/compact.json?raw'), import('emojibase-data/en/messages.json?raw')])
    : await Promise.all([import('emojibase-data/zh/compact.json?raw'), import('emojibase-data/zh/messages.json?raw')]);
  const entries = (JSON.parse(compactModule.default) as EmojiEntry[])
    .filter(entry => entry.group !== undefined && entry.group !== 2 && !!entry.unicode)
    .sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
  const messages = JSON.parse(messagesModule.default) as Messages;
  const categories = messages.groups
    .filter(group => entries.some(entry => entry.group === group.order))
    .sort((left, right) => left.order - right.order)
    .map(group => ({
      id: group.key, label: group.message, order: group.order,
      emojis: entries.filter(entry => entry.group === group.order),
    }));
  const byUnicode = new Map(entries.map(entry => [entry.unicode, entry]));
  const recommended = recommendedEmojis
    .map(emoji => byUnicode.get(emoji))
    .filter((entry): entry is EmojiEntry => !!entry);
  return { entries, categories, recommended };
}

export function emojiCategoryFor(dataset: EmojiDataset, unicode: string): EmojiCategory | undefined {
  return dataset.categories.find(category => category.emojis.some(entry => entry.unicode === unicode));
}

export function searchEmojis(dataset: EmojiDataset, query: string, limit = 240): EmojiSearchResult {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return { items: [], total: 0 };
  const ranked: { entry: EmojiEntry; score: number; order: number }[] = [];
  for (const entry of dataset.entries) {
    const label = entry.label.toLowerCase();
    const tags = entry.tags?.map(tag => tag.toLowerCase()) ?? [];
    let score = 0;
    if (label === normalized) score = 4;
    else if (label.startsWith(normalized)) score = 3;
    else if (label.includes(normalized)) score = 2;
    else if (tags.some(tag => tag === normalized)) score = 2;
    else if (tags.some(tag => tag.startsWith(normalized))) score = 1;
    else if (tags.some(tag => tag.includes(normalized))) score = 0.5;
    if (score) ranked.push({ entry, score, order: entry.order ?? 0 });
  }
  ranked.sort((left, right) => right.score - left.score || left.order - right.order);
  return { items: ranked.slice(0, limit).map(item => item.entry), total: ranked.length };
}
