import { translate } from '../i18n';
import type { AppConfig, FilePort, FileSnapshot, RecoveryDraft } from '../contracts';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';

function translateNativeMessage(message: string): string {
  const backup = /^(.*) 原始数据已完整保留在备份：(.*)。$/s.exec(message);
  if (backup) return translate('{reason} 原始数据已完整保留在备份：{path}。', { reason: translateNativeMessage(backup[1]), path: backup[2] });
  const invalid = /^(恢复草稿字段格式无效|恢复草稿不是有效 JSON)：(.*)$/s.exec(message);
  if (invalid) return translate(`${invalid[1]}：{reason}`, { reason: invalid[2] });
  const failed = /^恢复草稿损坏，但无法完成备份；原草稿保留在 (.*)。原因：(.*)$/s.exec(message);
  if (failed) return translate('恢复草稿损坏，但无法完成备份；原草稿保留在 {path}。原因：{reason}', { path: failed[1], reason: failed[2] });
  const changed = /^恢复草稿备份位于 (.*)，但活动文件已变化或不可读取，未执行删除。$/s.exec(message);
  if (changed) return translate('恢复草稿备份位于 {path}，但活动文件已变化或不可读取，未执行删除。', { path: changed[1] });
  const removal = /^恢复草稿备份位于 (.*)，但无法移出原活动文件 (.*?)：(.*)$/s.exec(message);
  if (removal) return translate('恢复草稿备份位于 {backup}，但无法移出原活动文件 {path}：{reason}', { backup: removal[1], path: removal[2], reason: removal[3] });
  return translate(message);
}

async function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  try { return await invoke<T>(name, args); }
  catch (cause: unknown) {
    const detail = typeof cause === 'object' && cause !== null ? cause as { code?: string; message?: string } : {};
    throw Object.assign(new Error(translateNativeMessage(detail.message ?? String(cause))), { code: detail.code ?? 'FILE_IO' });
  }
}

/** 使用系统默认程序打开网页或邮件链接；Rust 再次校验协议，文档内容不能请求任意本地程序。 */
export function openExternalLink(url: string): Promise<void> { return command('open_external_link', { url }); }

export function openLocalDocument(path: string): Promise<void> { return command('open_local_document', { path }); }

export class TauriFilePort implements FilePort {
  async isMissing(path: string): Promise<boolean> {
    try {
      await command('canonical_file_path', { path, create: false });
      return false;
    } catch (error) {
      return error instanceof Error && 'code' in error && error.code === 'FILE_NOT_FOUND';
    }
  }
  read(path: string): Promise<FileSnapshot> { return command('read_file', { path }); }
  write(path: string, text: string, expectedRevision: string): Promise<FileSnapshot> { return command('write_file', { path, text, expectedRevision }); }
  create(path: string, text: string): Promise<FileSnapshot> { return command('create_file', { path, text }); }
  loadConfig(): Promise<AppConfig | null> { return command('load_config'); }
  saveConfig(config: AppConfig): Promise<void> { return command('save_config', { config }); }
  loadRecovery(path: string): Promise<RecoveryDraft | null> { return command('load_recovery', { path }); }
  saveRecovery(draft: RecoveryDraft): Promise<void> { return command('save_recovery', { draft }); }
  clearRecovery(path: string): Promise<void> { return command('clear_recovery', { path }); }
  async chooseFile(create: boolean): Promise<string | null> {
    const filters = [{ name: 'Markdown', extensions: ['md', 'markdown', 'txt'] }];
    const path = create
      ? await save({ title: translate('创建 Markdown 清单'), defaultPath: translate('清单.md'), filters })
      : await open({ title: translate('关联 Markdown 清单'), multiple: false, directory: false, filters });
    return typeof path === 'string' ? command('canonical_file_path', { path, create }) : null;
  }
  async watch(path: string, onChange: () => void): Promise<() => void> {
    let watchId: number | undefined;
    const unlisten = await listen<number>('taskrail:file-change', event => {
      if (event.payload === watchId) onChange();
    });
    try { watchId = await command<number>('watch_file', { path }); }
    catch (error) { unlisten(); throw error; }
    return () => { unlisten(); void command('unwatch_file', { watchId }).catch(() => undefined); };
  }
}
