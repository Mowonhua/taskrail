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

export function topicAssets(client: LiveClient, topic: string, documentPath: string): CanvasAssetPort {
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
          topic, id, uploadId, mimeType, size: image.length, offset, base64: encode(chunk),
        });
        offset += chunk.length;
        if (receipt.nextOffset !== offset) break;
        if (offset === image.length) {
          const asset = receipt.asset;
          validateCanvasAsset(asset);
          if (asset.id === id && asset.mimeType === mimeType && asset.size === image.length) return asset;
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
      const result = await client.rpc<{ asset: CanvasAsset; base64: string }>('read_topic_asset', { topic, id: expected.id });
      validateCanvasAsset(result.asset);
      if (result.asset.id !== expected.id || result.asset.size !== expected.size || result.asset.mimeType !== expected.mimeType
        || typeof result.base64 !== 'string' || result.base64.length > Math.ceil(MAX_CANVAS_IMAGE_BYTES / 3) * 4) {
        throw new TopicError('TOPIC_INVALID', '画布图片与引用不符。');
      }
      const binary = atob(result.base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return verifyCanvasAssetBytes(bytes, expected);
    },
  };
}
