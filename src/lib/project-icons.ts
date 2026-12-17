export type ProjectIcon =
  | { kind: 'emoji'; value: string }
  | { kind: 'lucide'; name: string };

export const recommendedEmojis = [
  '💼', '🎯', '📊', '📈', '🗂️', '📁', '📝', '✅',
  '💻', '🐛', '⚙️', '🧪', '🚀', '🗺️', '🔧', '📦',
  '📚', '📖', '✏️', '🎓', '🧠', '🔬', '💡', '🧩',
  '🏠', '🌱', '☕', '🛒', '🧺', '🎨', '✨', '🎬',
  '🎵', '📷', '🏃', '🧘', '🥗', '💤', '💪', '🩺',
  '🗓️', '📌', '✈️', '🧳', '⛰️', '🏆', '💰', '💬',
] as const;

const EMOJI_PREFIX = 'emoji:';
const LUCIDE_PREFIX = 'lucide:';
const LUCIDE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_LUCIDE_NAME_LENGTH = 64;

const graphemeSegmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

export function normalizeProjectEmoji(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const parts = graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(text), part => part.segment)
    : Array.from(text);
  if (parts.length !== 1) return null;
  const emoji = parts[0];
  if (emoji.length > 64 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(emoji)) return null;
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(emoji)) return null;
  return emoji;
}

export function parseProjectIcon(value: unknown): ProjectIcon | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.startsWith(EMOJI_PREFIX)) {
    const emoji = normalizeProjectEmoji(text.slice(EMOJI_PREFIX.length));
    return emoji ? { kind: 'emoji', value: emoji } : null;
  }
  if (text.startsWith(LUCIDE_PREFIX)) {
    const name = text.slice(LUCIDE_PREFIX.length);
    return name.length <= MAX_LUCIDE_NAME_LENGTH && LUCIDE_NAME.test(name) ? { kind: 'lucide', name } : null;
  }
  return null;
}

export function serializeProjectIcon(icon: ProjectIcon): string {
  return icon.kind === 'emoji' ? `${EMOJI_PREFIX}${icon.value}` : `${LUCIDE_PREFIX}${icon.name}`;
}
