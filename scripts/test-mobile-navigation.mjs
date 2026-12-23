/** 在真实触屏浏览器中验证浮层外部关闭与导航手势。 */
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
const launchOptions = process.env.TASKRAIL_CHROMIUM
  ? { executablePath: process.env.TASKRAIL_CHROMIUM, headless: true }
  : { channel: process.env.TASKRAIL_BROWSER ?? 'msedge', headless: true };
const browser = await chromium.launch(launchOptions);
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', isMobile: true, hasTouch: true });
try {
  await page.goto(`${process.env.TASKRAIL_URL ?? 'http://127.0.0.1:1420'}/?mobile-preview`);
  await page.waitForSelector('.app-shell.booted .cm-content');
  await page.keyboard.insertText('# 手机导航\n\n- [ ] 任务\n');
  await page.locator('.unsaved-mark').waitFor({ state: 'detached' });
  const blank = { x: 20, y: 730 };
  for (const [trigger, popup] of [['更多操作', '[data-more-menu][role="menu"]'], ['搜索', '.search-panel'], ['切换主题', '.crumb-menu']]) {
    await page.getByRole('button', { name: trigger, exact: true }).tap();
    await page.locator(popup).waitFor();
    assert(await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.cm-content'), blank), `${trigger}外部的点击位置应在正文中`);
    await page.touchscreen.tap(blank.x, blank.y);
    await page.waitForTimeout(80);
    assert.equal(await page.locator(popup).count(), 0, `${trigger}在正文空白处触屏按下后关闭`);
    assert.notEqual(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Markdown 任务文档', `${trigger}关闭后焦点不落回正文`);
  }
  await page.getByRole('button', { name: '更多操作', exact: true }).tap();
  assert.equal(await page.getByRole('menuitem', { name: '快捷键', exact: true }).count(), 0);
  assert.equal(await page.getByRole('menuitem', { name: '检查更新', exact: true }).count(), 1);
  await page.touchscreen.tap(blank.x, blank.y);
  // 弹窗外触屏只关闭弹窗，不把焦点交回正文（否则会立即唤起输入法）。
  await page.locator('[aria-label="Markdown 任务文档"]').tap();
  await page.getByRole('button', { name: '更多操作', exact: true }).tap();
  await page.getByRole('menuitem', { name: '重命名主题', exact: true }).tap();
  await page.getByRole('dialog', { name: '重命名主题' }).waitFor();
  await page.touchscreen.tap(blank.x, blank.y);
  await page.waitForTimeout(80);
  assert.equal(await page.locator('.modal[role="dialog"]').count(), 0, '弹窗外触屏关闭弹窗');
  assert.notEqual(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Markdown 任务文档', '弹窗外关闭后焦点不落回正文');
  const cdp = await page.context().newCDPSession(page);
  // Chromium 可能把最后一个触点合入 touchend，跟手位置应以页面实际收到的移动事件为准。
  await page.evaluate(() => {
    let origin = 0;
    let startedAt = 0;
    window.addEventListener('touchstart', event => {
      origin = event.touches[0].clientX;
      startedAt = event.timeStamp;
      window.dragDistance = 0;
    }, { passive: true });
    window.addEventListener('touchmove', event => {
      if (event.timeStamp < startedAt) return;
      window.dragDistance = event.touches[0].clientX - origin;
    }, { passive: true });
  });
  // 用显式触点时间区分快划和停住再松手，避免机器负载改变速度判定。
  let timestamp = 0;
  async function move(x, y, dx, dy = 0) {
    for (let step = 1; step <= 8; step++) {
      timestamp += .016;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', timestamp, touchPoints: [{ x: x + dx * step / 8, y: y + dy * step / 8 }] });
      // 每步跨过一个绘制帧，避免 CDP 合并的上一轮移动事件迟到下一次手势。
      await page.waitForTimeout(20);
    }
  }
  async function drag(x, y, dx, dy = 0) {
    timestamp = Date.now() / 1000 - .4;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', timestamp, touchPoints: [{ x, y }] });
    await move(x, y, dx, dy);
  }
  async function release({ hold = false, cancel = false } = {}) {
    timestamp += hold ? .12 : .012;
    await cdp.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', timestamp, touchPoints: [] });
    await page.waitForFunction(() => {
      const panel = document.querySelector('.sidebar');
      if (document.querySelector('.app-shell').classList.contains('sidebar-hidden')) return !panel;
      return panel && !panel.classList.contains('dragging') && !panel.getAnimations().length;
    });
  }
  async function swipe(x, y, dx, dy = 0) {
    await drag(x, y, dx, dy);
    await release();
  }
  async function checkProgress(distance) {
    await page.waitForFunction(distance => {
      const panel = document.querySelector('.sidebar');
      const scrim = document.querySelector('.drawer-scrim');
      if (!panel || !scrim || window.dragDistance / distance < .75) return false;
      const bounds = panel.getBoundingClientRect();
      const expected = (distance > 0 ? 0 : bounds.width) + window.dragDistance;
      const drift = document.querySelector('.main-pane').getBoundingClientRect().left;
      return Math.abs(bounds.right - expected) < 2
        && drift > 0 && drift < expected
        && Math.abs(parseFloat(getComputedStyle(scrim).opacity) - expected / bounds.width) < .01;
    }, distance, { timeout: 1500 });
  }
  const drawer = () => page.locator('.sidebar').count();
  const { width: viewWidth, height: viewHeight } = page.viewportSize();
  await drag(viewWidth / 2, viewHeight * 0.45, 42);
  await checkProgress(42);
  await release({ hold: true });
  assert.equal(await drawer(), 0, '展开不足一半停住松手后侧栏回到关闭位置');
  await drag(viewWidth / 2, viewHeight * 0.45, 130);
  await checkProgress(130);
  await release({ cancel: true });
  assert.equal(await drawer(), 0, '触摸取消不提交开合');
  await drag(viewWidth / 2, viewHeight * 0.45, 130);
  await checkProgress(130);
  await release();
  assert.equal(await drawer(), 1, '视口中心向右滑动展开导航');
  await drag(viewWidth / 2, viewHeight * 0.45, -130);
  await checkProgress(-130);
  await release();
  assert.equal(await drawer(), 0, '视口中心向左滑动收起导航');
  await swipe(10, viewHeight * 0.45, 42);
  assert.equal(await drawer(), 1, '左侧边缘短促右划展开导航');
  await swipe(viewWidth - 8, 450, -46);
  assert.equal(await drawer(), 0, '在右侧遮罩短促左划关闭导航');
  await drag(30, 450, 125);
  await release({ hold: true });
  assert.equal(await drawer(), 0, '超过旧的开合距离但未到一半，停住松手后收起');
  await drag(30, 450, 150);
  await release({ hold: true });
  assert.equal(await drawer(), 1, '展开恰好一半停住松手后展开');
  await drag(240, 450, -120);
  await release({ hold: true });
  assert.equal(await drawer(), 1, '收起不到一半停住松手后展开');
  await drag(240, 450, -180);
  await release({ hold: true });
  assert.equal(await drawer(), 0, '收起过半停住松手后关闭');
  await drag(35, 450, 230);
  await move(265, 450, -52);
  await release();
  assert.equal(await drawer(), 0, '展开过半后不松手反向快划，按末段方向收回');
  await swipe(45, 450, 148, 58);
  assert.equal(await drawer(), 1, '横滑锁定后允许手指上下偏移');
  await drag(265, 450, -215);
  await move(50, 450, 48);
  await release();
  assert.equal(await drawer(), 1, '收起过半后不松手反向快划，按末段方向展开');
  await drag(265, 450, -210);
  await release({ cancel: true });
  assert.equal(await drawer(), 1, '收起中触摸取消恢复展开状态');
  await swipe(255, 450, -150);
  await swipe(viewWidth / 2, viewHeight * 0.45, 10, -160);
  assert.equal(await drawer(), 0, '纵向滚动不展开导航');
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    await swipe(width / 2, 450, 80);
    assert.equal(await drawer(), 1, `${width}px 视口中心右滑展开导航`);
    await swipe(width / 2, 450, -130);
    assert.equal(await drawer(), 0);
    await swipe(width * 0.2, 450, 80);
    assert.equal(await drawer(), 1, `${width}px 视口左侧 20% 处右滑展开导航`);
    await swipe(width * 0.8, 450, -80);
    assert.equal(await drawer(), 0, `${width}px 视口横坐标 80% 处左滑收起导航`);
    await swipe(width * 0.8, 450, 48);
    assert.equal(await drawer(), 1, `${width}px 视口横坐标 80% 处短划展开导航`);
    await swipe(width / 2, 60, -80);
    assert.equal(await drawer(), 0, `${width}px 侧栏顶部横滑收起导航`);
    await swipe(width / 2, 60, 80);
    assert.equal(await drawer(), 1, `${width}px 视口顶部横滑展开导航`);
    await swipe(width / 2, 795, -80);
    assert.equal(await drawer(), 0, `${width}px 侧栏底部横滑收起导航`);
  }
  const content = await page.locator('.cm-content').boundingBox();
  const centerX = page.viewportSize().width / 2;
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await swipe(centerX, content.y + 120, 120);
  assert.equal(await drawer(), 1, '正文上的中心横滑仍可展开导航');
  assert.notEqual(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Markdown 任务文档', '手指滑动不唤起正文光标');
  await swipe(centerX, 450, -130);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: '展开主题导航', exact: true }).tap();
  assert.equal(await page.locator('.sidebar').evaluate(node => node.getAnimations().length), 0, '减少动态效果时直接展开');
  assert.equal(await page.locator('.main-pane').evaluate(node => node.getBoundingClientRect().left), 0, '减少动态效果时正文保持静止');
  await page.getByRole('button', { name: '收起主题导航', exact: true }).tap();
  await page.locator('.sidebar').waitFor({ state: 'detached' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.locator('[aria-label="Markdown 任务文档"]').tap();
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Markdown 任务文档', '轻点正文仍聚焦编辑器');
  await page.keyboard.press('Control+End');
  const columns = Array.from({ length: 14 }, (_, index) => `列${index}`);
  await page.keyboard.insertText(`\n\n|${columns.join('|')}|\n|${columns.map(() => '---').join('|')}|\n|${columns.join('|')}|\n\n表格后`);
  const table = page.locator('.fm-table-wrap');
  const tableY = await table.evaluate(node => {
    node.scrollLeft = 100;
    const bounds = node.getBoundingClientRect();
    return bounds.y + bounds.height / 2;
  });
  assert.equal(await table.evaluate(node => node.scrollLeft), 100);
  await swipe(centerX, tableY, 90);
  assert.equal(await drawer(), 0, '宽表格横滑不触发导航');
  assert(await table.evaluate(node => node.scrollLeft < 100), '表格保留原生横向滚动');
  console.log('手机导航验收通过：主界面全域起滑、速度和半程判定、反向拖动、取消回弹、浮层、横向滚动、正文焦点与减少动态效果。');
} finally { await browser.close(); }
