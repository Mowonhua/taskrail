/** 真实触屏事件与 DOM 文本输入覆盖底部留白及隐藏归档，不使用直接替换编辑器正文的方式模拟输入。 */
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
const launchOptions = process.env.TASKRAIL_CHROMIUM
  ? { executablePath: process.env.TASKRAIL_CHROMIUM, headless: true }
  : { channel: process.env.TASKRAIL_BROWSER ?? 'msedge', headless: true };
const browser = await chromium.launch(launchOptions);
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', isMobile: true, hasTouch: true });
const source = '# 留白验收\n\n- [ ] 任务\n\n# 归档\n\n- [x] 完成\n';
try {
  await page.goto(`${process.env.TASKRAIL_URL ?? 'http://127.0.0.1:1420'}/?mobile-preview`);
  const content = page.locator('.app-shell.booted .cm-content');
  await content.waitFor();
  await page.keyboard.insertText(source);
  await page.locator('.unsaved-mark').waitFor({ state: 'detached' });
  await page.reload();
  await content.waitFor();
  assert(!(await content.innerText()).includes('完成'), '归档任务应在正文中隐藏');
  const bounds = await page.locator('.cm-scroller').boundingBox();
  await page.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y + bounds.height - 80);
  await page.keyboard.insertText('留白输入保留');
  await page.locator('.unsaved-mark').waitFor({ state: 'detached' });
  assert((await content.innerText()).includes('留白输入保留'), '留白输入应在正文中可见');
  const bodies = await page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('taskrail-topics');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const request = db.transaction('bodies').objectStore('bodies').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      db.close();
    };
  }));
  assert.equal(bodies.length, 1);
  const actual = bodies[0].text;
  assert(actual.includes('任务\n\n留白输入保留'), `底部输入没有成为可见正文：${JSON.stringify(actual)}`);
  assert(actual.endsWith('# 归档\n\n- [x] 完成\n'));
  await page.screenshot({ path: 'test-results/mobile-blank-input.png' });
  console.log('手机底部留白输入通过，归档原文保持不变。');
} finally { await browser.close(); }
