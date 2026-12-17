const COUNTED_TOKEN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{Script=Latin}\p{Nd}]+(?:['’\-][\p{Script=Latin}\p{Nd}]+)*|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*|\p{Regional_Indicator}{1,2}/gu;

export function countWords(text: string): number {
  let count = 0;
  for (const _match of text.matchAll(COUNTED_TOKEN)) count += 1;
  return count;
}
