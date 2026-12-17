import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const androidResources = join(root, 'src-tauri/gen/android/app/src/main/res');
const densities = [['mdpi', 48], ['hdpi', 72], ['xhdpi', 96], ['xxhdpi', 144], ['xxxhdpi', 192]];

function runIconCommand(input, output, sizes = []) {
  const args = [join(root, 'node_modules/@tauri-apps/cli/tauri.js'), 'icon', input, '--output', output];
  for (const size of sizes) args.push('--png', String(size));
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Tauri 图标导出失败：${result.status ?? result.signal}`);
}

async function generateIcons() {
  const source = await readFile(join(root, 'assets/brand/taskrail.svg'), 'utf8');
  const background = source.match(/<rect id="background"[^>]*\/>/)?.[0];
  const paths = [...source.matchAll(/<path d="([^"]+)"\s*\/>/g)].map(match => match[1]);
  const backgroundColor = background?.match(/fill="([^"]+)"/)?.[1];
  const foregroundColor = source.match(/<g fill="([^"]+)">/)?.[1];
  if (!background || !backgroundColor || !foregroundColor || paths.length === 0) throw new Error('图标源图必须包含 background 矩形及同组纯色路径');
  const temporaryRoot = resolve(tmpdir());
  const temporary = await mkdtemp(join(temporaryRoot, 'taskrail-icons-'));
  try {
    await writeFile(join(temporary, 'default.svg'), source);
    const foreground = source.replace(background, '').replace(`<g fill="${foregroundColor}">`, `<g fill="${foregroundColor}" transform="translate(512 512) scale(0.76) translate(-512 -512)">`);
    await writeFile(join(temporary, 'foreground.svg'), foreground);
    await writeFile(join(temporary, 'background.svg'), `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><rect width="1024" height="1024" fill="${backgroundColor}"/></svg>`);
    await writeFile(join(temporary, 'round.svg'), source.replace(background, `<circle cx="512" cy="512" r="448" fill="${backgroundColor}"/>`));
    const manifest = join(temporary, 'manifest.json');
    await writeFile(manifest, JSON.stringify({
      default: 'default.svg', bg_color: backgroundColor,
      android_bg: 'background.svg', android_fg: 'foreground.svg', android_fg_scale: 100,
      android_monochrome: 'foreground.svg',
    }));
    const platformOutput = join(temporary, 'platform');
    const squareOutput = join(temporary, 'square');
    const roundOutput = join(temporary, 'round');
    runIconCommand(manifest, platformOutput);
    const sizes = densities.map(([, size]) => size);
    runIconCommand(join(temporary, 'default.svg'), squareOutput, sizes);
    runIconCommand(join(temporary, 'round.svg'), roundOutput, sizes);
    for (const filename of ['icon.png', 'icon.ico']) {
      await copyFile(join(platformOutput, filename), join(root, 'src-tauri/icons', filename));
    }
    for (const [density, size] of densities) {
      const directory = join(androidResources, `mipmap-${density}`);
      await mkdir(directory, { recursive: true });
      for (const layer of ['foreground', 'background', 'monochrome']) {
        const filename = `ic_launcher_${layer}.png`;
        await copyFile(join(platformOutput, 'android', `mipmap-${density}`, filename), join(directory, filename));
      }
      await copyFile(join(squareOutput, `${size}x${size}.png`), join(directory, 'ic_launcher.png'));
      await copyFile(join(roundOutput, `${size}x${size}.png`), join(directory, 'ic_launcher_round.png'));
    }
    await copyFile(join(platformOutput, 'android/mipmap-anydpi-v26/ic_launcher.xml'), join(androidResources, 'mipmap-anydpi-v26/ic_launcher.xml'));
    const vector = `<vector xmlns:android="http://schemas.android.com/apk/res/android" android:width="108dp" android:height="108dp" android:viewportWidth="1024" android:viewportHeight="1024">\n`;
    await writeFile(join(androidResources, 'drawable-v24/ic_launcher_foreground.xml'), vector + '  <group android:pivotX="512" android:pivotY="512" android:scaleX="0.76" android:scaleY="0.76">\n' + paths.map(path => `    <path android:fillColor="${foregroundColor}" android:pathData="${path}"/>`).join('\n') + '\n  </group>\n</vector>\n');
    await writeFile(join(androidResources, 'drawable/ic_launcher_background.xml'), vector + `  <path android:fillColor="${backgroundColor}" android:pathData="M0 0H1024V1024H0Z"/>\n</vector>\n`);
    await writeFile(join(androidResources, 'values/ic_launcher_background.xml'), `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n  <color name="ic_launcher_background">${backgroundColor}</color>\n</resources>\n`);
    console.log('Windows、浏览器与 Android 图标已从 assets/brand/taskrail.svg 更新。');
  } finally {
    if (dirname(temporary) !== temporaryRoot || !basename(temporary).startsWith('taskrail-icons-')) throw new Error('临时图标目录超出清理范围');
    await rm(temporary, { recursive: true, force: true });
  }
}

await generateIcons();
