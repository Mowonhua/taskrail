import { invoke } from '@tauri-apps/api/core';
import { translate } from '../i18n';
import { parseCanvasDocument } from '../canvas/model';
import { validateCanvasImage } from '../canvas/assets';
import type { CanvasAsset, CanvasAssetPort, CanvasImageMime } from '../canvas/types';
import { readTopicImage, topicAssets } from '../live/assets';
import type { LiveClient } from '../live/protocol';
import type { SaveTopicInput } from '../topics/types';

interface Source {
  key: string;
  kind: 'canvas' | 'image';
  title: string;
  source: string;
}

export interface Snapshot {
  key: string;
  preview: CanvasAsset;
  original?: CanvasAsset;
}

export function hasVisuals(text: string) {
  return text.includes('![') || text.includes('canvas');
}

async function loadImage(client: LiveClient, topic: string, assets: CanvasAssetPort, item: Source) {
  if (item.kind === 'canvas') {
    const scene = parseCanvasDocument(item.source);
    if (!scene) throw new Error('画布数据无效');
    const { renderAssignmentCanvas } = await import('../canvas/engine');
    return renderAssignmentCanvas(scene, assets, topic);
  }
  const managed = /^(?:\.\/)?\.assets\/([a-f0-9]{64})\.(?:png|jpg|webp)$/.exec(item.source);
  if (managed) {
    const { asset, bytes } = await readTopicImage(client, topic, managed[1]);
    return new Blob([bytes as BlobPart], { type: asset.mimeType });
  }
  return downloadImage(item.source);
}

export async function downloadImage(source: string) {
  const url = new URL(source);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('不支持的图片地址');
  const data = await invoke<ArrayBuffer>('download_assignment_image', { url: url.href });
  const bytes = new Uint8Array(data);
  const type = bytes[0] === 137 ? 'image/png' : bytes[0] === 255 ? 'image/jpeg' : 'image/webp';
  validateCanvasImage(bytes, type);
  return new Blob([bytes], { type });
}

export async function snapshot(assets: CanvasAssetPort, topic: string, key: string, blob: Blob): Promise<Snapshot> {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
    const original = await assets.put(topic, new Uint8Array(await blob.arrayBuffer()), blob.type as CanvasImageMime);
    if (scale === 1) return { key, preview: original };
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法缩放图片');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const preview = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(value => value ? resolve(value) : reject(), blob.type, 0.92);
    });
    return { key, original, preview: await assets.put(topic, new Uint8Array(await preview.arrayBuffer()), preview.type as CanvasImageMime) };
  } finally {
    bitmap.close();
  }
}

export async function prepareVisuals(client: LiveClient, topic: string, scope: Record<string, unknown>) {
  const visuals: Snapshot[] = [];
  const missing: string[] = [];
  let sources: Source[];
  try {
    sources = await client.rpc<Source[]>('visual_plan', { topic, ...scope });
    if (!Array.isArray(sources)) throw new Error('图片清单无效');
  } catch {
    return { visuals, missing: 'draft' in scope ? [] : [translate('图片清单')] };
  }
  const assets = topicAssets(client, topic, topic, 'assignment');
  for (let start = 0; start < sources.length; start += 2) {
    const batch = sources.slice(start, start + 2);
    const results = await Promise.allSettled(batch.map(async item => {
      const image = await loadImage(client, topic, assets, item);
      return snapshot(assets, topic, item.key, image);
    }));
    results.forEach((result, offset) => {
      if (result.status === 'fulfilled') {
        visuals.push(result.value);
      } else {
        const item = batch[offset];
        const kind = item?.kind === 'canvas' ? translate('画布') : translate('图片');
        missing.push(item?.title || kind + ' ' + (start + offset + 1));
      }
    });
  }
  return { visuals, missing };
}

export async function pendingVisuals(client: LiveClient, draft: SaveTopicInput) {
  if (!hasVisuals(draft.text)) return {};
  const { visuals, missing } = await prepareVisuals(client, draft.id, { draft });
  if (missing.length) client.onMissingImages?.(draft.id, missing);
  return visuals.length ? { visuals } : {};
}
