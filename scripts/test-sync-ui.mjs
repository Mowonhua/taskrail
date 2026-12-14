/** 在开发服务器中验证服务面板，只模拟原生 IPC。 */
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const browser = await chromium.launch(process.env.TASKRAIL_CHROMIUM
  ? { executablePath: process.env.TASKRAIL_CHROMIUM, headless: true }
  : { channel: process.env.TASKRAIL_BROWSER ?? 'msedge', headless: true });
const failures = [];
try {
  for (const mobile of [false, true]) {
    const viewport = mobile ? { width: 390, height: 640 } : { width: 1200, height: 850 };
    const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile, locale: 'zh-CN' });
    page.on('pageerror', error => failures.push(error.message));
    const dialog = page.getByRole('dialog', { name: '服务' });
    for (const theme of ['paper', 'mono', 'neumorphic', 'liquid-glass', 'frosted-glass']) {
      for (const mode of ['light', 'dark']) {
        const url = new URL('/tests/sync-preview.html', process.env.TASKRAIL_URL ?? 'http://127.0.0.1:1420');
        url.search = new URLSearchParams({ theme, mode });
        if (mobile) url.searchParams.set('mobile', '');
        await page.goto(url.href);
        await dialog.getByRole('button', { name: '配对设备', exact: true }).click();
        const pairing = dialog.getByRole('textbox', { name: '配对信息' });
        assert(await pairing.evaluate(input => {
          const pane = input.closest('.tr-subpage');
          return input.offsetWidth === pane.clientWidth && pane.scrollWidth === pane.clientWidth;
        }), `${theme}/${mode} 配对输入框应占满二级页面内容宽度且不横向溢出`);
        if (mobile) {
          assert.equal(await dialog.getByText('编辑资料', { exact: true }).count(), 0);
          await dialog.getByRole('button', { name: '扫描二维码' }).click();
          assert.equal(await dialog.getByRole('alert').innerText(), '局域网权限已拒绝，请在系统设置中允许后重试');
          await dialog.getByRole('button', { name: '返回' }).click();
          await dialog.locator('.tr-connections .icon-button').first().click();
          assert(await dialog.evaluate(node => {
            const style = getComputedStyle(node);
            const borders = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
            return node.scrollHeight > node.clientHeight && node.offsetWidth - node.clientWidth === borders;
          }), `${theme}/${mode} 手机滚动条不得占据布局宽度`);
        } else {
          await page.keyboard.press('Escape');
          await dialog.getByRole('button', { name: '生成配对二维码' }).click();
          const code = dialog.getByRole('button', { name: '放大配对二维码', exact: true });
          const image = code.locator('img');
          await image.waitFor();
          assert.equal((await image.boundingBox()).width, 320);
          const zoom = dialog.getByRole('button', { name: '关闭放大的配对二维码' });
          for (const close of ['Escape', 'click']) {
            await code.click();
            assert.equal(await zoom.locator('img').getAttribute('src'), await image.getAttribute('src'));
            if (close === 'Escape') await page.keyboard.press('Escape');
            else await zoom.click();
            assert.equal(await zoom.count(), 0);
            assert(await image.isVisible(), '关闭放大层后配对面板保持打开');
          }
          if (mode === 'light') await page.mouse.click(10, 10);
          else await page.keyboard.press('Escape');
          await dialog.locator('dialog').waitFor({ state: 'detached' });
        }
        assert(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth && document.documentElement.scrollWidth <= innerWidth),
          `${theme}/${mode} 服务面板不得横向溢出`);
      }
    }
    if (mobile) {
      await page.goto(new URL('/tests/sync-preview.html?theme=paper&mobile&account', page.url()).href);
      await page.getByRole('button', { name: '编辑资料' }).tap();
      const trigger = page.getByRole('button', { name: '更换头像' });
      await trigger.tap();
      const picker = page.getByRole('dialog', { name: '预设头像' });
      await picker.getByRole('textbox').fill('茶');
      await page.evaluate(() => {
        document.addEventListener('click', event => {
          if (!event.target.closest('dialog')) document.body.dataset.clickThrough = 'true';
        }, { once: true });
      });
      await page.touchscreen.tap(8, 80);
      await picker.waitFor({ state: 'detached' });
      assert.equal(await page.locator('body').getAttribute('data-click-through'), null);
      assert(await trigger.isVisible());
      assert.equal(await trigger.textContent(), '本');
    }
    await page.close();
  }
  assert.deepEqual(failures, []);
  console.log('服务面板通过二维码放大、手机权限提示、滚动及各主题明暗布局验收。');
} finally {
  await browser.close();
}
