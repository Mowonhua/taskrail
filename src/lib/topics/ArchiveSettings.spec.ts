import { expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ArchiveSettings from './ArchiveSettings.svelte';

it('设置期限和清理共用勾选，清理跳过空主题，确认前重新读取任务版本', async () => {
  let revision = 3;
  const rpc = vi.fn(async (action: string, _params: Record<string, unknown>) => {
    if (action === 'clear_archives') return 2;
    if (action === 'archive_topics') return [
      { id: 'a', name: '甲', days: 0, revision: 1, count: 4, archived: false },
      { id: 'b', name: '乙', days: 30, revision, count: 2, archived: true },
      { id: 'c', name: '丙', days: 0, revision: 1, count: 0, archived: false },
    ];
  });
  const onCleared = vi.fn(async () => {});
  const target = document.createElement('div');
  document.body.append(target);
  const instance = mount(ArchiveSettings, { target, props: {
    disabled: false,
    client: { rpc: async <T>(action: string, params: Record<string, unknown>) => await rpc(action, params) as T },
    beforeClear: async () => {}, onCleared,
  } });
  const click = async (selector: string) => {
    target.querySelector<HTMLElement>(selector)!.click();
    await tick();
  };
  const open = async (index: number) => {
    await vi.waitFor(() => expect(target.querySelector('dialog[open]')).toBeNull());
    await click('.archive-actions button:nth-of-type(' + index + ')');
    await vi.waitFor(() => expect(target.querySelector('dialog[open]')).toBeTruthy());
    expect(target.querySelector('dialog[open]')?.textContent).not.toMatch(/甲|乙|丙/);
  };
  try {
    await vi.waitFor(() => expect(target.querySelectorAll('.topic-row:not(.heading) input')).toHaveLength(3));
    expect(target.querySelector('input:checked')).toBeNull();
    expect(target.querySelectorAll('.archive-actions button:disabled')).toHaveLength(2);
    await click('input[value=c]');
    expect(target.querySelector('.archive-actions button:last-child:disabled')).toBeTruthy();
    await click('input[value=a]');
    await open(1);
    expect(target.querySelector('#archive-retention')?.textContent).toContain('永久保留');
    expect(target.querySelector('.tr-dialog-actions button:last-child:disabled')).toBeTruthy();
    await click('#archive-retention');
    expect([...target.querySelectorAll('[role=option] > span:first-child')].map(item => item.textContent?.trim()))
      .toEqual(['永久保留', '30 天', '90 天', '180 天', '365 天']);
    await click('#archive-retention-option-2');
    await click('.tr-dialog-actions button:last-child');
    expect(rpc).toHaveBeenCalledWith('set_archive_retentions', {
      topics: [{ topic: 'a', expectedRevision: 1 }, { topic: 'c', expectedRevision: 1 }], days: 90,
    });
    await vi.waitFor(() => expect(target.querySelector('dialog[open]')).toBeNull());
    expect(target.querySelectorAll('.topic-row input:checked')).toHaveLength(2);
    await click('input[value=b]');
    await open(2);
    expect(target.querySelector('dialog p')?.textContent).toContain('6 个归档任务');
    await click('.tr-dialog-actions button');
    expect(rpc).not.toHaveBeenCalledWith('clear_archives', expect.anything());
    revision = 5;
    await click('input[value=a]');
    await open(2);
    await click('.tr-dialog-actions button:last-child');
    await vi.waitFor(() => expect(onCleared).toHaveBeenCalledWith(['b']));
    expect(rpc).toHaveBeenCalledWith('clear_archives', { topics: [{ topic: 'b', expectedRevision: 5 }] });
  } finally {
    await unmount(instance);
    target.remove();
  }
});
