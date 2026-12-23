const COUNTED_TOKEN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\p{Script=Latin}\p{Nd}]+(?:['’\-][\p{Script=Latin}\p{Nd}]+)*|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*|\p{Regional_Indicator}{1,2}/gu;

export function countWords(text: string): number {
  let count = 0;
  while (COUNTED_TOKEN.test(text)) count++;
  return count;
}

export function createWordCounter(): (text: string) => number {
  let previous = '';
  let count = 0;
  return text => {
    if (text === previous) return count;
    // 词和组合 emoji 都不会跨行，换行的插入与删除需要连同两侧文本重新计数。
    const limit = Math.min(previous.length, text.length);
    let prefix = 0;
    while (prefix < limit && previous.charCodeAt(prefix) === text.charCodeAt(prefix)) prefix++;
    const from = prefix ? text.lastIndexOf('\n', prefix - 1) + 1 : 0;
    let oldEnd = previous.length;
    let newEnd = text.length;
    while (oldEnd > prefix && newEnd > prefix && previous.charCodeAt(oldEnd - 1) === text.charCodeAt(newEnd - 1)) {
      oldEnd--;
      newEnd--;
    }
    const nextLine = text.indexOf('\n', newEnd);
    if (!from && nextLine < 0) {
      count = countWords(text);
    } else {
      const to = nextLine < 0 ? text.length : nextLine;
      count += countWords(text.slice(from, to)) - countWords(previous.slice(from, oldEnd + (to - newEnd)));
    }
    previous = text;
    return count;
  };
}
