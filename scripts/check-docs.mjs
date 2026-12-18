import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix as path } from 'node:path';
import { crc32 } from 'node:zlib';

const tracked = new Set(execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean));
const documents = new Map();
const images = new Set();

function validPng(data) {
  if (data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return false;
  let hasPixels = false;
  for (let offset = 8; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset);
    const type = data.toString('ascii', offset + 4, offset + 8);
    const end = offset + 8 + size;
    if (end + 4 > data.length || crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) return false;
    if (offset === 8 && (type !== 'IHDR' || size !== 13)) return false;
    if (type === 'IDAT' && size > 0) hasPixels = true;
    if (type === 'IEND') return hasPixels && size === 0 && end + 4 === data.length;
    offset = end + 4;
  }
  return false;
}

function report(file, message) {
  console.error(`${file}: ${message}`);
  process.exitCode = 1;
}

for (const file of tracked) {
  if (!file.endsWith('.md')) continue;
  const text = readFileSync(file, 'utf8')
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm, '')
    .replace(/`[^`\n]+`/g, '');
  const headings = new Set();
  for (const [, title] of text.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const slug = title.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-');
    headings.add(slug);
  }
  documents.set(file, { text, headings });
}

for (const [file, { text }] of documents) {
  const links = /!?\[[^\]\n]*\]\(([^\s)]+)|\b(?:href|src|srcset)=["']([^"']+)["']/gi;
  for (const match of text.matchAll(links)) {
    const link = match[1] ?? match[2];
    if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(link)) continue;
    const [relative, anchor] = link.split('#');
    const name = decodeURIComponent(relative.split('?')[0]);
    const target = name ? path.join(path.dirname(file), name).replace(/\/$/, '') : file;
    if (!tracked.has(target) && ![...tracked].some(entry => entry.startsWith(target + '/'))) {
      report(file, `找不到仓库文件 ${link}`);
    } else if (anchor && documents.has(target) && !documents.get(target).headings.has(decodeURIComponent(anchor))) {
      report(file, `找不到章节 ${link}`);
    } else if (target.endsWith('.png')) {
      images.add(target);
    }
  }
}

for (const file of images) {
  const data = readFileSync(file);
  if (!validPng(data)) {
    report(file, 'PNG 文件格式不正确或内容不完整');
  }
}
console.log(`已检查 ${documents.size} 份 Markdown 文档、${images.size} 张 PNG 图片。`);
