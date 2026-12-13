import type { CanvasAssetPort } from '../canvas/types';
import { canvasAssetsFromText } from '../canvas/model';
import { createTaskAnchors } from '../editor/task-anchors';
import { translate } from '../i18n';
import { parseDocument } from '../markdown';
import type { TopicDocument, TopicPort } from '../topics';
import { archiveImportedTopic, topicResourcePath } from './topic-transfer';

export async function migrateTopicCopy(
  doc: TopicDocument, source: CanvasAssetPort, port: TopicPort, target: CanvasAssetPort,
  topicsDir: string, id: string,
): Promise<TopicDocument> {
  const input = { id, name: doc.name, icon: doc.icon, text: doc.text, anchors: createTaskAnchors(parseDocument(doc.text)) };
  const assets = canvasAssetsFromText(doc.text);
  if (!assets.length) {
    const copy = await port.create(input);
    return doc.archived ? archiveImportedTopic(port, copy) : copy;
  }

  const sourcePath = topicResourcePath(topicsDir, doc.id);
  const destPath = topicResourcePath(topicsDir, id);
  const empty = await port.create({ ...input, text: '', anchors: [] });
  try {
    for (const asset of assets) {
      const bytes = await source.read(sourcePath, asset);
      const uploaded = await target.put(destPath, bytes, asset.mimeType);
      if (uploaded.id !== asset.id || uploaded.size !== asset.size || uploaded.path !== asset.path) {
        throw new Error(translate('画布图片校验失败。'));
      }
    }
    const saved = await port.save({
      id, expectedRevision: empty.revision, operationId: crypto.randomUUID(), text: doc.text, anchors: input.anchors,
    });
    if (saved.revision < 0) throw new Error(translate('部分草稿尚未同步。'));
    for (const asset of assets) await target.read(destPath, asset);
    return doc.archived ? archiveImportedTopic(port, saved) : saved;
  } catch (error) {
    // 仅清理由本次创建且仍为空白的目标，服务端按版本拒绝删除任何已提交内容。
    await port.remove(id, empty.revision).catch(() => {});
    throw error;
  }
}
