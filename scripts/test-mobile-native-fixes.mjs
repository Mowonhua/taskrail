/** 在 Android 验收实例中检查留白输入、主题删除和私有副本清理。 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { BaseDirectory } from '@tauri-apps/api/path';
import { connectWebview } from './native-cdp.mjs';

const [adb, serial] = process.argv.slice(2);
assert(adb && serial);
const run = (...args) => execFileSync(adb, ['-s', serial, ...args], { encoding: 'utf8' });
const phone = await connectWebview(9224);
const invoke = (command, args = {}) => phone.evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function wait(check) {
  const end = Date.now() + 60000;
  while (Date.now() < end) {
    if (await check()) return;
    await pause(200);
  }
  throw Error('等待真机验收状态超时');
}

async function click(selector, name) {
  await phone.evaluate(`(() => {
    const button = [...document.querySelectorAll(${JSON.stringify(selector)})].find(node =>
      (node.getAttribute('aria-label') ?? node.textContent).trim() === ${JSON.stringify(name)});
    if (!button) throw Error('按钮未找到：' + ${JSON.stringify(name)});
    button.click();
  })()`);
}

async function checkPrivateCopy(root, text) {
  const directory = `${root}/documents`;
  await invoke('plugin:fs|mkdir', { path: directory, options: { recursive: true } });
  const path = `${directory}/${crypto.randomUUID()}.md`;
  const file = await invoke('create_file', { path, text });
  try {
    const draft = { path, text, baseRevision: file.revision, savedAt: Date.now() };
    await invoke('save_recovery', { draft });
    assert.equal((await invoke('load_recovery', { path })).text, text);
    assert.equal((await invoke('read_file', { path })).text, text);
  } finally {
    await invoke('delete_managed_file', { path });
  }
  const missing = await phone.evaluate(`window.__TAURI_INTERNALS__.invoke('read_file',{path:${JSON.stringify(path)}}).then(()=>false,error=>error.code==='FILE_NOT_FOUND')`);
  assert(missing, '删除后私有 Markdown 副本必须不存在');
  assert.equal(await invoke('load_recovery', { path }), null);
}

try {
  assert.equal(await invoke('plugin:app|identifier'), 'app.taskrail.mobile');
  const root = (await invoke('plugin:path|resolve_directory', { directory: BaseDirectory.AppData })).replace(/\/$/, '');
  const before = new Set((await invoke('list_topics')).map(topic => topic.id));
  await click('button', '更多操作');
  await click('[data-more-menu] button', '新建主题');
  await wait(() => phone.evaluate(`document.querySelector('.cm-content')?.cmTile.view.state.doc.length === 0`));
  const source = `# 留白验收-${crypto.randomUUID()}\n\n- [ ] 待办\n\n# 归档\n\n- [x] 完成\n`;
  await phone.evaluate(`(() => {
    const view = document.querySelector('.cm-content').cmTile.view;
    if (view.state.doc.length) throw Error('需要空白主题');
    view.dispatch({ changes: { from: 0, insert: ${JSON.stringify(source)} }, selection: { anchor: 0 } });
    view.contentDOM.blur();
  })()`);
  let id;
  await wait(async () => {
    id = (await invoke('load_config'))?.activeTopicId;
    return id && !before.has(id) && (await invoke('list_topics')).some(topic => topic.id === id);
  });
  assert.equal((await invoke('read_topic', { id })).text, source);
  const dump = `/sdcard/taskrail-test-${id}.xml`;
  let xml;
  try {
    run('shell', 'uiautomator', 'dump', dump);
  } catch (error) {
    if (!String(error.stdout).includes(`UI hierchary dumped to: ${dump}`)) throw error;
  }
  try {
    xml = run('shell', 'cat', dump);
  } finally {
    run('shell', 'rm', '-f', dump);
  }
  const bounds = /class="android.webkit.WebView"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(xml);
  assert(bounds, '无法确认 WebView 的屏幕偏移');
  const point = await phone.evaluate(`(() => { const r=document.querySelector('.cm-scroller').getBoundingClientRect();return {x:(r.left+r.width/2)*devicePixelRatio,y:(r.bottom-70)*devicePixelRatio}; })()`);
  run('shell', 'input', 'tap', String(Math.round(point.x + Number(bounds[1]))), String(Math.round(point.y + Number(bounds[2]))));
  run('shell', 'input', 'text', 'BOTTOM_NATIVE');
  await wait(async () => (await invoke('read_topic', { id })).text.includes('BOTTOM_NATIVE'));
  const edited = (await invoke('read_topic', { id })).text;
  assert(edited.includes('待办\n\nBOTTOM_NATIVE'));
  assert(edited.endsWith('# 归档\n\n- [x] 完成\n'));
  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/android-blank-fixed.png', execFileSync(adb, ['-s', serial, 'exec-out', 'screencap', '-p'], { maxBuffer: 20_000_000 }));

  await click('button', '展开主题导航');
  const topicButton = `button[data-topic-id="${id}"].nav-active`;
  await wait(() => phone.evaluate(`!!document.querySelector('${topicButton}')`));
  await phone.evaluate(`document.querySelector('${topicButton}').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))`);
  await click('[data-project-menu] button', '删除主题');
  await wait(() => phone.evaluate(`!!document.querySelector('.modal .primary')`));
  assert((await phone.evaluate(`document.querySelector('.modal').textContent`)).includes('将从本机主题库永久删除该主题'));
  await click('.modal .primary', '删除主题');
  await wait(async () => !(await invoke('list_topics')).some(topic => topic.id === id));
  assert.equal(await invoke('load_recovery', { path: `${root}/topics/${id}.md` }), null);
  await checkPrivateCopy(root, edited);
  console.log('真机验收通过，底部留白输入可见，归档原文保留，本机主题、私有副本和恢复草稿已删除。');
} finally {
  phone.close();
}
