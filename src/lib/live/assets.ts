import { validateCanvasAsset, validateCanvasImage, verifyCanvasAssetBytes, MAX_CANVAS_IMAGE_BYTES } from '../canvas/assets';
import type { CanvasAsset, CanvasAssetPort } from '../canvas/types';
import { TopicError } from '../topics/errors';
import type { LiveClient } from './protocol';

interface UploadReceipt {
  nextOffset: number;
  asset?: CanvasAsset;
}

function encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

// 保存待接取画布时，刚上传的图片尚未进入服务端正文，不能通过普通读取接口获取。
const recentUploads = new WeakMap<LiveClient, Map<string, Uint8Array>>();

export async function readTopicImage(client: LiveClient, topic: string, id: string) {
  const result = await client.rpc<{ asset: CanvasAsset; base64: string }>('read_topic_asset', { topic, id });
  validateCanvasAsset(result.asset);
  if (result.asset.id !== id || typeof result.base64 !== 'string' || result.base64.length > Math.ceil(MAX_CANVAS_IMAGE_BYTES / 3) * 4) {
    throw new TopicError('TOPIC_INVALID', '画布图片与引用不符。');
  }
  const binary = atob(result.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { asset: result.asset, bytes: await verifyCanvasAssetBytes(bytes, result.asset) };
}

export function topicAssets(client: LiveClient, topic: string, documentPath: string, purpose: 'canvas' | 'assignment' | 'comment' = 'canvas'): CanvasAssetPort {
  function checkPath(path: string) {
    if (!topic || !path || path !== documentPath) throw new TopicError('TOPIC_FORBIDDEN', '画布不属于当前主题。');
  }

  return {
    async put(path, bytes, mimeType) {
      checkPath(path);
      validateCanvasImage(bytes, mimeType);
      const image = new Uint8Array(bytes);
      const digest = await crypto.subtle.digest('SHA-256', image);
      const id = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      const uploadId = crypto.randomUUID();
      for (let offset = 0; offset < image.length;) {
        const chunk = image.subarray(offset, offset + 256 * 1024);
        const receipt = await client.rpc<UploadReceipt>('put_topic_asset', {
          ...(purpose === 'comment' && { comment: true }),
          topic, id, uploadId, mimeType, size: image.length, offset, base64: encode(chunk),
        });
        offset += chunk.length;
        if (receipt.nextOffset !== offset) break;
        if (offset === image.length) {
          const asset = receipt.asset;
          validateCanvasAsset(asset);
          if (asset.id === id && asset.mimeType === mimeType && asset.size === image.length) {
            if (purpose === 'canvas') {
              const cache = recentUploads.get(client) ?? new Map<string, Uint8Array>();
              cache.set(topic + id, image);
              recentUploads.set(client, cache);
              let total = 0;
              for (const [key, value] of [...cache].reverse()) {
                total += value.length;
                if (total > 2 * MAX_CANVAS_IMAGE_BYTES) cache.delete(key);
              }
            }
            return asset;
          }
          break;
        }
        if (receipt.asset) break;
      }
      throw new TopicError('TOPIC_INVALID', '画布图片上传回执无效。');
    },

    async read(path, asset) {
      checkPath(path);
      validateCanvasAsset(asset);
      const expected = { ...asset };
      const cached = purpose === 'assignment' && recentUploads.get(client)?.get(topic + asset.id);
      if (cached) return verifyCanvasAssetBytes(cached, expected);
      const result = await readTopicImage(client, topic, expected.id);
      if (result.asset.size !== expected.size || result.asset.mimeType !== expected.mimeType) {
        throw new TopicError('TOPIC_INVALID', '画布图片与引用不符。');
      }
      return result.bytes;
    },
  };
}
