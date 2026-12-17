import { EditorController } from '../src/lib/editor';

const task = (index: number): string => `- [ ] 任务 ${String(index).padStart(3, '0')}\n\n  第 ${index} 项说明段落，包含一些普通正文用于验证行高。`;
const base = '# 工作清单\n\n' + Array.from({ length: 120 }, (_, index) => task(index)).join('\n\n') + '\n';

const mobile = new URLSearchParams(location.search).has('mobile');
const editor = new EditorController(document.querySelector<HTMLElement>('#editor')!, { text: base, mode: 'todo', onChange: () => {}, nativeSelection: mobile });
const button = document.querySelector<HTMLButtonElement>('#verify')!;
const output = document.querySelector<HTMLElement>('#result')!;
const status = document.querySelector<HTMLElement>('#status')!;

async function settled(): Promise<void> {
  for (let count = 0; count < 16; count++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
}

function topVisibleLine(): { text: string; offset: number } {
  const scroll = editor.view.scrollDOM;
  const top = scroll.getBoundingClientRect().top + scroll.clientTop;
  const element = [...editor.view.contentDOM.querySelectorAll<HTMLElement>('.cm-line')].find(line => line.textContent?.trim() && line.getBoundingClientRect().bottom > top + 0.5);
  if (!element) throw new Error('视口内没有可测量的真实原文行');
  return { text: element.textContent ?? '', offset: element.getBoundingClientRect().top - top };
}

function offsetOf(text: string): number | null {
  const scroll = editor.view.scrollDOM;
  const top = scroll.getBoundingClientRect().top + scroll.clientTop;
  const element = [...editor.view.contentDOM.querySelectorAll<HTMLElement>('.cm-line')].find(line => line.textContent === text);
  return element ? element.getBoundingClientRect().top - top : null;
}

function insertWithinParagraph(marker: string, text: string): string {
  if (!editor.text.includes(marker)) throw new Error(`缺少段落标记：${marker}`);
  return editor.text.replace(marker, marker + text);
}

const SETTLE_LIMIT = 1;
const STAGING_WINDOW = 260;

async function verify(name: string, next: string, staged = false): Promise<Record<string, unknown>> {
  const scroll = editor.view.scrollDOM;
  scroll.scrollTop = (scroll.scrollHeight - scroll.clientHeight) * 0.5;
  await settled();
  const before = topVisibleLine();
  editor.setSynchronizedText(next);
  const drift: (number | null)[] = [];
  let stagedFrames = 0;
  const samplingUntil = performance.now() + STAGING_WINDOW;
  let frames = 0;
  while (frames < 16 || performance.now() < samplingUntil) {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    frames++;
    const offset = offsetOf(before.text);
    drift.push(offset === null ? null : offset - before.offset);
    if (editor.text !== next) stagedFrames++;
  }
  const after = offsetOf(before.text);
  const top = topVisibleLine();
  const offsetDifference = after === null ? Number.POSITIVE_INFINITY : after - before.offset;
  const lostFrames = drift.filter(value => value === null).length;
  const peakDrift = drift.reduce<number>((peak, value) => Math.max(peak, value === null ? Number.POSITIVE_INFINITY : Math.abs(value)), 0);
  return {
    name, before, after, offsetDifference, peakDrift, lostFrames, stagedFrames, drift, sameTopLine: top.text === before.text,
    pass: after !== null && Math.abs(offsetDifference) <= SETTLE_LIMIT && top.text === before.text && lostFrames === 0
      && peakDrift <= SETTLE_LIMIT && editor.text === next && (!staged || stagedFrames > 0),
  };
}

button.addEventListener('click', async () => {
  button.disabled = true; status.textContent = '正在测量真实布局…'; output.textContent = '';
  try {
    const scenarios = [];
    scenarios.push(await verify('末尾追加', editor.text + '\n\n# 追加章节\n\n- [ ] 新任务\n\n  说明。\n'));
    scenarios.push(await verify('上方插入', '新增段落\n\n' + editor.text));
    scenarios.push(await verify('上方删除', editor.text.slice(editor.text.indexOf('第 5 项说明'))));
    scenarios.push(await verify('上方多处修改', editor.text.replace('任务 010', '修改后的任务 010').replace('任务 020', '修改后的任务 020')));
    scenarios.push(await verify('长段插入分段写入', editor.text + '\n\n' + '长段插入的一行正文\n\n'.repeat(12), true));
    scenarios.push(await verify('段内插入逐字写入', insertWithinParagraph('第 100 项说明段落，', '同一段里逐个出现的补充文字，'), true));
    for (let index = 0; index < 3; index++) scenarios.push(await verify(`连续接收 ${index + 1}`, `第 ${index} 轮新增\n\n` + editor.text));
    editor.toggleSource(); await settled();
    scenarios.push(await verify('源码上方插入', '源码新增\n\n' + editor.text));
    const result = { pass: scenarios.every(scenario => scenario.pass), scenarios };
    output.textContent = JSON.stringify(result, null, 2);
    status.textContent = result.pass ? '通过' : '存在偏差';
  } catch (error) {
    output.textContent = String(error); status.textContent = '执行失败';
  } finally { button.disabled = false; }
});
