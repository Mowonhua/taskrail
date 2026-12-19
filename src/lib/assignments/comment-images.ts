import { topicAssets } from '../live/assets';
import { parseDocument } from '../markdown/parse';
import { editDraft, type Draft, type DraftImage } from './mentions';
import { message } from './messages';
import type { DiscussionOptions } from './types';
import { downloadImage, snapshot, type Snapshot } from './visuals';

function links(body: string) {
  const images: { from: number; to: number; key: string; alt: string }[] = [];
  if (body.includes('![')) {
    parseDocument(body).tree.iterate({ enter(node) {
      if (node.name !== 'Image') return;
      const url = node.node.getChild('URL');
      if (!url) return;
      const key = body.slice(url.from, url.to).replace(/^<|>$/g, '');
      const [opening, closing] = node.node.getChildren('LinkMark');
      if (opening && closing && /^https?:\/\//i.test(key)) {
        images.push({ from: node.from, to: node.to, key, alt: body.slice(opening.to, closing.from) });
      }
      return false;
    } });
  }
  return images;
}

export function replaceImageLinks(draft: Draft, images: DraftImage[], display = false) {
  const numbers = new Map<string, number>();
  images.forEach((image, index) => {
    if (!(image instanceof File)) numbers.set(image.key, index + 1);
  });
  for (const { from, to, key, alt } of links(draft.body).reverse()) {
    const number = numbers.get(key);
    if (!number) continue;
    const label = display ? alt || message(`[图片 ${number}]`, `[Image ${number}]`) : '';
    draft = editDraft(draft, draft.body.slice(0, from) + label + draft.body.slice(to), from, to);
  }
  return draft;
}

export async function prepareCommentImages(options: DiscussionOptions, draft: Draft) {
  const { topic } = options;
  const assets = topicAssets(options, topic, topic, 'comment');
  const images: Snapshot[] = [];
  const pending = new Set(links(draft.body).map(link => link.key));
  for (const image of draft.images ?? []) {
    if (image instanceof File) {
      try {
        const saved = await snapshot(assets, topic, crypto.randomUUID(), image);
        images.push(saved);
      } catch {
        throw new Error(message('图片上传失败，请重试或移除图片', 'Upload failed. Retry or remove this image') + ' ' + image.name);
      }
    } else if (!/^https?:/i.test(image.key) || pending.delete(image.key)) {
      images.push(image);
    }
  }
  let missing = 0;
  for (const url of pending) {
    try {
      images.push(await snapshot(assets, topic, url, await downloadImage(url)));
    } catch {
      missing++;
    }
  }
  return { images, missing };
}
