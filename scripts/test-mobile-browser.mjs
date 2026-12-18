/** 在真实浏览器中验证触屏布局、IndexedDB 主题持久化与编辑入口；Android 生命周期另由真机验收。 */
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

const launchOptions = process.env.TASKRAIL_CHROMIUM
  ? { executablePath: process.env.TASKRAIL_CHROMIUM, headless: true }
  : { channel: process.env.TASKRAIL_BROWSER ?? 'msedge', headless: true };
let server;
let browser;
let page;
const failures = [];

const source = '# 手机验收\n\n- [ ] 任务一\n\n  任务说明\n\n- [ ] 任务二\n\n' + Array.from({ length: 40 }, (_, i) => `- [ ] 后续任务 ${i + 1}\n\n`).join('');

async function readTopicFromIdb(id) {
  return page.evaluate(async topicId => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('taskrail-topics', 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['summaries', 'bodies'], 'readonly');
    const summary = await new Promise(resolve => {
      const req = tx.objectStore('summaries').get(topicId);
      req.onsuccess = () => resolve(req.result ?? null);
    });
    const body = await new Promise(resolve => {
      const req = tx.objectStore('bodies').get(topicId);
      req.onsuccess = () => resolve(req.result ?? null);
    });
    db.close();
    return summary && body ? { ...summary, ...body } : null;
  }, id);
}

async function listTopicsFromIdb() {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('taskrail-topics', 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['summaries'], 'readonly');
    const list = await new Promise(resolve => {
      const req = tx.objectStore('summaries').getAll();
      req.onsuccess = () => resolve(req.result ?? []);
    });
    db.close();
    return list;
  });
}

async function waitForSave() {
  await page.locator('.unsaved-mark').waitFor({ state: 'detached' });
}

try {
  let url = process.env.TASKRAIL_URL ?? 'http://127.0.0.1:1420';
  if (process.argv.includes('--serve')) {
    const { createServer } = await import('vite');
    server = await createServer({ server: { host: '127.0.0.1', port: 0, strictPort: false } });
    await server.listen();
    url = server.resolvedUrls.local[0];
  }
  browser = await chromium.launch(launchOptions);
  page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', isMobile: true, hasTouch: true });
  page.on('pageerror', error => failures.push(error.message));
  await page.goto(`${url.replace(/\/$/, '')}/?mobile-preview`);
  await page.waitForFunction(() => document.querySelector('.app-shell.booted') && !document.querySelector('.sidebar'));
  assert.equal(await page.getByRole('button', { name: '进入卡片模式' }).count(), 0);
  assert(await page.locator('.cm-content').evaluate(node => node.contains(document.activeElement)));
  assert.deepEqual(await listTopicsFromIdb(), []);
  await page.keyboard.insertText(source);
  await waitForSave();
  const [{ id: topicId }] = await listTopicsFromIdb();
  const first = await readTopicFromIdb(topicId);
  assert.equal(first.text.trim(), source.trim());
  assert.equal(first.anchors.length, 42);
  await page.reload();
  await page.locator('.app-shell.booted .cm-content').waitFor();
  const toolbar = page.getByRole('toolbar', { name: '编辑操作' });
  const before = await toolbar.boundingBox();
  await page.locator('.cm-scroller').evaluate(node => { node.scrollTop = node.scrollHeight; });
  await page.waitForFunction(() => document.querySelector('.cm-scroller').scrollTop > 100);
  const after = await toolbar.boundingBox();
  assert.equal(before.y, after.y, '正文滚动不移动编辑辅助栏');
  await page.mouse.move(190, 420);
  await page.mouse.wheel(0, -3000);
  await page.locator('.cm-scroller').evaluate(node => { node.scrollTop = 0; });
  await page.waitForFunction(() => document.querySelector('.cm-scroller').scrollTop === 0);
  await page.locator('.cm-line').filter({ hasText: '任务一' }).getByRole('checkbox', { name: '完成任务', exact: true }).tap();
  await waitForSave();
  assert((await readTopicFromIdb(topicId)).text.includes('- [x] 任务一'));
  await page.setViewportSize({ width: 320, height: 640 });
  const notification = await page.locator('.toast').evaluate(node => {
    const text = node.querySelector('span'), box = text.getBoundingClientRect();
    return { textHeight: box.height, lineHeight: parseFloat(getComputedStyle(text).lineHeight), right: node.getBoundingClientRect().right };
  });
  assert(notification.textHeight <= notification.lineHeight + 1, '短通知在窄屏保持单行，不能被操作按钮挤成一团');
  assert(notification.right <= 320, '通知不能超出视口');
  await mkdir('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/mobile-toast-icons.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await toolbar.getByRole('button', { name: '撤销', exact: true }).tap();
  await waitForSave();
  assert.equal((await readTopicFromIdb(topicId)).text, first.text);
  await page.getByRole('button', { name: '展开主题导航' }).tap();
  await page.waitForSelector('.drawer-scrim');
  await page.getByRole('button', { name: '关闭主题导航' }).tap({ position: { x: 375, y: 400 } });
  await page.waitForFunction(() => !document.querySelector('.sidebar'));
  const nativeContext = await page.locator('.cm-content').evaluate(node => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true }); node.dispatchEvent(event); return !event.defaultPrevented;
  });
  assert(nativeContext, '手机正文不能截获系统选字菜单');
  await page.getByRole('button', { name: '查看源码', exact: true }).tap();
  await page.getByRole('button', { name: '返回预览', exact: true }).waitFor();
  await page.getByRole('button', { name: '返回预览', exact: true }).tap();
  await page.setViewportSize({ width: 320, height: 640 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '窄屏不能横向溢出');
  await page.screenshot({ path: 'test-results/mobile-browser.png' });
  await page.getByRole('button', { name: '展开主题导航' }).tap();
  await page.getByRole('button', { name: '新建主题', exact: true }).tap();
  assert.equal(await page.getByRole('dialog').count(), 0, '手机新建主题无弹窗直接进入空白编辑器');
  assert(await page.locator('.cm-content').evaluate(node => node.contains(document.activeElement)), '新建主题直接聚焦');
  assert.equal((await listTopicsFromIdb()).length, 1);
  await page.keyboard.insertText('手机直写主题');
  await waitForSave();
  const created = (await listTopicsFromIdb()).find(item => item.id !== topicId);
  assert(created && created.name === '未命名主题');
  assert((await readTopicFromIdb(created.id)).text.includes('手机直写主题'));
  await page.getByRole('button', { name: '更多操作' }).tap();
  await page.waitForSelector('.dropdown[data-more-menu]');
  await page.setViewportSize({ width: 320, height: 420 });
  await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--mobile-height').trim() === '420px');
  const moreMenu = await page.locator('.dropdown[data-more-menu]').evaluate(node => {
    const box = node.getBoundingClientRect();
    return { bottom: box.bottom, scrolls: node.scrollHeight > node.clientHeight };
  });
  assert(moreMenu.bottom <= 420, '更多菜单不能超出窗口底部');
  assert(moreMenu.scrolls, '菜单条目超出屏幕时在菜单内部滚动');
  const lastItem = page.locator('.dropdown[data-more-menu] [role="menuitem"]').last();
  await page.locator('.dropdown[data-more-menu]').evaluate(node => { node.scrollTop = node.scrollHeight; });
  assert.equal(await lastItem.isVisible(), true, '滚动后底部菜单项可见');
  const lastBox = await lastItem.boundingBox();
  assert(lastBox && lastBox.y + lastBox.height <= 420, '底部菜单项滚动后落在窗口内');
  await page.setViewportSize({ width: 320, height: 640 });
  await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--mobile-height').trim() === '640px');
  const blank = await page.evaluate(() => {
    for (const x of [20, Math.round(innerWidth / 2), innerWidth - 20]) {
      for (let y = 140; y < innerHeight - 20; y += 20) {
        const element = document.elementFromPoint(x, y);
        if (element?.closest('.cm-content')) return { x, y };
      }
    }
    return null;
  });
  assert(blank, '正文应当留有可点击的空白区域');
  await page.touchscreen.tap(blank.x, blank.y);
  await page.waitForFunction(() => !document.querySelector('.dropdown[data-more-menu]'));
  assert(await page.evaluate(() => !document.querySelector('.cm-content')?.contains(document.activeElement)), '点击空白处只关闭浮层，不把焦点交给编辑器');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 28, bottom: 24, left: 0, right: 0 } });
  await page.getByRole('button', { name: '展开主题导航' }).tap();
  const sidebarLayout = await page.locator('.sidebar').evaluate(node => ({
    top: node.getBoundingClientRect().top,
    controlsBottom: node.querySelector('.sidebar-bottom').getBoundingClientRect().bottom,
    height: innerHeight,
  }));
  assert(sidebarLayout.top >= 28, '侧栏顶部不能进入手机状态栏');
  assert(sidebarLayout.controlsBottom <= sidebarLayout.height - 24, '侧栏底部按钮不能进入手机导航栏');
  await page.getByRole('button', { name: '收起主题导航' }).tap();
  await page.locator('.sidebar').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '更多操作' }).tap();
  await page.getByRole('menuitem', { name: '插入画布' }).tap();
  await page.waitForSelector('.canvas-page .canvas-header');
  const canvasLayout = await page.locator('.canvas-page').evaluate(node => {
    const header = node.querySelector('.canvas-header').getBoundingClientRect();
    const host = node.querySelector('.canvas-engine-host').getBoundingClientRect();
    return { headerTop: header.top, hostBottom: host.bottom, height: innerHeight };
  });
  assert(canvasLayout.headerTop >= 28, '全页画布标题栏不能进入手机状态栏');
  assert(canvasLayout.hostBottom <= canvasLayout.height - 24 + 0.5, '全页画布底部编辑区不能进入手机导航栏');
  await page.getByRole('button', { name: '收起画布' }).tap();
  await page.waitForFunction(() => !document.querySelector('.canvas-page'));
  assert.deepEqual(failures, []);
  console.log('移动浏览器验收通过：触屏勾选、撤销、导航抽屉、原生菜单、源码切换、固定辅助栏、窄屏布局、直写新建、更多菜单限高滚动、浮层焦点与画布系统栏避让。');
} finally {
  await Promise.all([browser?.close(), server?.close()]);
}
