import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { publishRelease } from './release-github.mjs';
import { releaseFixture } from './release-fixture.mjs';

async function githubFixture(context, {
  published = false, failChannel = false, existingChannel = false, version = '0.1.0-alpha.1',
  changeAsset, onPublish, download, target = 'both', history = target === 'both' ? [] : ['v0.9.0'],
  current = { 'preview.json': '0.1.0-alpha.0' },
} = {}) {
  const fixture = releaseFixture(version, target);
  const tag = target === 'both' ? `v${version}` : `${target}-v${version}`;
  const directory = await mkdtemp(join(tmpdir(), 'taskrail-github-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  await Promise.all([...fixture.files].map(([name, bytes]) => writeFile(join(directory, name), bytes)));
  const events = [];
  const remote = new Map();
  const prerelease = version.includes('-');
  const promoted = {};
  const publishedAt = '2026-09-12T11:00:00Z';
  function assetFor(name, bytes) {
    const id = remote.size + 1;
    const asset = {
      id, name, state: 'uploaded', size: bytes.length,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      browser_download_url: `https://github.com/${fixture.repository}/releases/download/${tag}/${name}`,
    };
    remote.set(id, Buffer.from(bytes));
    changeAsset?.(asset, remote.get(id));
    return asset;
  }
  let release = published ? { id: 1, tag_name: tag, draft: false, prerelease, body: '线上原说明', published_at: publishedAt, upload_url: 'https://uploads.github.com/release{?name}', assets: [] } : null;
  if (published) {
    for (const [name, bytes] of fixture.files) release.assets.push(assetFor(name, bytes));
  }
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const request = async (url, options = {}) => {
    const method = options.method ?? 'GET';
    const parsed = new URL(url);
    const path = parsed.pathname;
    events.push(`${method} ${path}`);
    if (parsed.hostname === 'github.com') {
      assert.equal(release.draft, false);
      assert.equal(options.credentials, 'omit');
      const headers = new Headers(options.headers);
      assert.equal(headers.has('authorization'), false);
      assert.equal(headers.get('range'), 'bytes=0-0');
      const asset = release.assets.find(item => item.browser_download_url === url);
      assert.ok(asset);
      if (download) return download(asset);
      return new Response(remote.get(asset.id).subarray(0, 1), {
        status: 206, headers: { 'Content-Range': `bytes 0-0/${asset.size}` },
      });
    }
    assert.equal(options.headers.Authorization, 'Bearer test');
    const body = options.body && typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
    if (path.includes('/releases/tags/')) {
      assert.ok(path.endsWith('/' + tag));
      return release ? json(release) : json({}, 404);
    }
    if (path.endsWith('/releases') && method === 'GET') {
      const offset = (Number(parsed.searchParams.get('page')) - 1) * 100;
      return json(history.slice(offset, offset + 100).map(tag_name => ({ tag_name })));
    }
    if (path.endsWith('/releases') && method === 'POST') {
      release = { ...body, id: 1, upload_url: 'https://uploads.github.com/release{?name}', assets: [] };
      return json(release, 201);
    }
    if (parsed.hostname === 'uploads.github.com') {
      const asset = assetFor(parsed.searchParams.get('name'), options.body);
      release.assets.push(asset);
      return json(asset, 201);
    }
    if (path.includes('/releases/assets/')) return new Response(remote.get(Number(path.split('/').at(-1))));
    if (path.endsWith('/releases/1') && method === 'GET') return json(release);
    if (path.endsWith('/releases/1') && method === 'PATCH') {
      Object.assign(release, body, { published_at: publishedAt });
      onPublish?.(release);
      return json(release);
    }
    if (path.endsWith('/git/ref/heads/updates')) return existingChannel ? json({ object: { sha: 'base' } }) : json({}, 404);
    if (path.endsWith('/git/commits/base')) return json({ tree: { sha: 'base-tree' } });
    if (path.includes('/contents/')) {
      assert.equal(parsed.searchParams.get('ref'), 'base');
      const file = path.split('/contents/')[1];
      const version = current[file];
      if (!version) return json({}, 404);
      return json({ content: Buffer.from(JSON.stringify({ version })).toString('base64') });
    }
    if (path.endsWith('/git/trees')) {
      if (failChannel) return json({}, 500);
      for (const item of body.tree) {
        assert.equal(promoted[item.path], undefined);
        promoted[item.path] = JSON.parse(item.content);
        assert.equal(promoted[item.path].version, fixture.version);
      }
      if (existingChannel) assert.equal(body.base_tree, 'base-tree');
      return json({ sha: 'tree' }, 201);
    }
    if (path.endsWith('/git/commits')) { assert.deepEqual(body.parents, existingChannel ? ['base'] : []); return json({ sha: 'commit' }, 201); }
    if (path.endsWith('/git/refs/heads/updates')) { assert.deepEqual(body, { sha: 'commit', force: false }); return json({}); }
    if (path.endsWith('/git/refs') && method === 'POST') return json({ ref: body.ref }, 201);
    throw new Error(`未预期的请求 ${method} ${path}`);
  };
  return { ...fixture, directory, request, events, release: () => release, promoted: () => promoted['stable.json'] ?? promoted['preview.json'], channelsWritten: promoted };
}

test('Android 独立发布和重跑只验证 APK，不访问桌面频道', async context => {
  for (const published of [false, true]) {
    const fake = await githubFixture(context, { target: 'android', version: '0.9.1', published, existingChannel: true });
    const result = await publishRelease({ ...fake, tag: 'android-v0.9.1', token: 'test' });
    assert.deepEqual(new Set(fake.release().assets.map(asset => asset.name)), new Set(['Taskrail-0.9.1-arm64.apk', 'SHA256SUMS']));
    if (!published) assert.equal(fake.release().body, fake.notes);
    assert.deepEqual(result.channels, ['android/stable', 'android/preview']);
    assert.ok(!fake.events.some(event => /\/contents\/(stable|preview)\.json/.test(event)));
    assert.deepEqual(fake.channelsWritten['android/stable.json'], fake.channelsWritten['android/preview.json']);
    const manifest = fake.channelsWritten['android/stable.json'];
    assert.equal(manifest.notes, published ? '线上原说明' : fake.notes);
    assert.equal(manifest.pub_date, fake.release().published_at);
    const apk = fake.files.get('Taskrail-0.9.1-arm64.apk');
    assert.deepEqual(manifest.platforms['android-aarch64'], {
      url: 'https://github.com/Mowonhua/taskrail/releases/download/android-v0.9.1/Taskrail-0.9.1-arm64.apk',
      size: apk.length, sha256: createHash('sha256').update(apk).digest('hex'),
    });
    assert.deepEqual(fake.events.filter(event => event.includes('/releases/download/')), [
      'GET /Mowonhua/taskrail/releases/download/android-v0.9.1/Taskrail-0.9.1-arm64.apk',
    ]);
  }
});

test('Windows 独立发布和重跑保留桌面频道且不需要 APK', async context => {
  for (const published of [false, true]) {
    const history = ['android-v0.9.1', 'android-v0.9.2', 'v0.9.0'];
    const fake = await githubFixture(context, { target: 'windows', version: '0.9.1', published, history, existingChannel: true });
    const result = await publishRelease({ ...fake, tag: 'windows-v0.9.1', token: 'test' });
    assert.equal(fake.promoted().platforms['windows-x86_64'].url,
      'https://github.com/Mowonhua/taskrail/releases/download/windows-v0.9.1/Taskrail_0.9.1_x64-setup.exe');
    assert.deepEqual(new Set(fake.release().assets.map(asset => asset.name)), new Set([fake.installerName, fake.installerName + '.sig', 'latest.json', 'SHA256SUMS']));
    assert.deepEqual(result.channels, ['stable', 'preview']);
    assert.deepEqual(fake.promoted(), fake.manifest);
    assert.ok(!fake.events.some(event => event.includes('.apk') || event.includes('/contents/android/')));
  }
});

test('新补丁必须有双端基线，不能回退或复用同平台版本，已公开版本可重跑', async context => {
  const options = { version: '0.9.2', target: 'android' };
  for (const history of [[], ['v0.9.0', 'v0.9.2'], ['v0.9.0', 'android-v0.9.3']]) {
    const fake = await githubFixture(context, { ...options, history });
    await assert.rejects(publishRelease({ ...fake, tag: 'android-v0.9.2', token: 'test' }), /双端正式版|未高于/);
    assert.equal(fake.release(), null);
  }
  const joint = await githubFixture(context, { version: '0.9.2', history: ['windows-v0.9.2'] });
  await assert.rejects(publishRelease({ ...joint, tag: 'v0.9.2', token: 'test' }), /未高于/);
  const retry = await githubFixture(context, {
    ...options, published: true, history: ['android-v0.9.3'], existingChannel: true,
    current: { 'android/stable.json': '0.9.3', 'android/preview.json': '0.9.3' },
  });
  const result = await publishRelease({ ...retry, tag: 'android-v0.9.2', token: 'test' });
  assert.deepEqual(result.channels, []);
  assert.ok(!retry.events.some(event => event.startsWith('POST ')));
});

test('双端按各自频道比较版本，全部安装包可下载后只推进一次分支', async context => {
  const fake = await githubFixture(context, {
    version: '0.9.2', existingChannel: true,
    current: {
      'stable.json': '0.9.1', 'preview.json': '0.10.0-rc.1',
      'android/stable.json': '0.9.1', 'android/preview.json': '0.9.2-beta.2',
    },
  });
  const result = await publishRelease({ ...fake, tag: 'v0.9.2', token: 'test' });
  assert.deepEqual(result.channels, ['stable', 'android/stable', 'android/preview']);
  assert.equal(fake.channelsWritten['preview.json'], undefined);
  assert.deepEqual(fake.channelsWritten['stable.json'], fake.manifest);
  assert.equal(fake.channelsWritten['android/stable.json'].platforms['android-aarch64'].url,
    'https://github.com/Mowonhua/taskrail/releases/download/v0.9.2/Taskrail-0.9.2-arm64.apk');
  for (const path of ['/git/trees', '/git/commits', '/git/refs/heads/updates']) {
    assert.equal(fake.events.filter(event => event.endsWith(path)).length, 1);
  }
  const probe = fake.events.findIndex(event => event.endsWith('.apk'));
  assert.ok(probe > 0 && probe < fake.events.findIndex(event => event.includes('/git/')));
});

test('双端预发布只推进两份 preview，Android 补发复用已公开 APK 的校验和', async context => {
  const beta = await githubFixture(context, { version: '0.9.2-beta.1' });
  const result = await publishRelease({ ...beta, tag: 'v0.9.2-beta.1', token: 'test' });
  assert.deepEqual(result.channels, ['preview', 'android/preview']);
  const fake = await githubFixture(context, {
    target: 'android', version: '0.9.2', published: true,
    changeAsset(asset) { if (asset.name.endsWith('.apk')) delete asset.digest; },
  });
  const name = 'Taskrail-0.9.2-arm64.apk';
  const original = fake.files.get(name);
  const rebuilt = Buffer.from('different rebuilt APK');
  const sum = createHash('sha256').update(rebuilt).digest('hex');
  await writeFile(join(fake.directory, name), rebuilt);
  await writeFile(join(fake.directory, 'SHA256SUMS'), `${sum}  ${name}\n`);
  await publishRelease({ ...fake, tag: 'android-v0.9.2', token: 'test' });
  const entry = fake.channelsWritten['android/stable.json'].platforms['android-aarch64'];
  assert.equal(entry.sha256, createHash('sha256').update(original).digest('hex'));
  assert.equal(entry.size, original.length);
  assert.ok(!fake.events.some(event => /^(POST|PATCH|DELETE).*releases/.test(event)));
});

test('首次发布先验证草稿资源，再公开 Release，最后创建频道', async (context) => {
  const fake = await githubFixture(context);
  await publishRelease({ ...fake, tag: `v${fake.version}`, token: 'test' });
  const publish = fake.events.findIndex((item) => item === 'PATCH /repos/Mowonhua/taskrail/releases/1');
  const probe = fake.events.findIndex(event => event.endsWith('/' + fake.installerName));
  assert.ok(publish > 0 && probe > publish);
  assert.ok(fake.events.findIndex((item) => item.endsWith('/git/trees')) > probe);
  assert.ok(!fake.events.some(event => event.includes('/releases/assets/')));
  assert.equal(fake.release().draft, false);
  assert.equal(fake.release().prerelease, true);
});

test('损坏的远端资源使流程停在草稿，禁止更新频道', async (context) => {
  const fake = await githubFixture(context, { changeAsset: asset => { asset.digest = 'sha256:' + '0'.repeat(64); } });
  await assert.rejects(publishRelease({ ...fake, tag: `v${fake.version}`, token: 'test' }), /摘要/);
  assert.equal(fake.release().draft, true);
  assert.ok(!fake.events.some(event => event.includes('/releases/assets/')));
  assert.ok(!fake.events.some((item) => item.includes('/git/')));
});

test('重跑已公开版本只验证已有产物并补做频道，不改写 Release 资产', async (context) => {
  const fake = await githubFixture(context, { published: true });
  await publishRelease({ ...fake, tag: `v${fake.version}`, token: 'test' });
  assert.ok(fake.events.some((item) => item.endsWith('/git/refs')));
  assert.ok(!fake.events.some((item) => /^(POST|PATCH|DELETE).*releases/.test(item)));
  assert.ok(!fake.events.some((item) => item === 'POST /release'));
});

test('频道提交失败保留已公开 Release，下一次重跑可以恢复', async (context) => {
  const fake = await githubFixture(context, { failChannel: true });
  await assert.rejects(publishRelease({ ...fake, tag: `v${fake.version}`, token: 'test' }), /500/);
  assert.equal(fake.release().draft, false);
  assert.ok(!fake.events.some((item) => item.endsWith('/git/refs')));
});

test('已有频道以同一 commit 为基准读取与提交，只允许非强制晋升', async (context) => {
  const fake = await githubFixture(context, { published: true, existingChannel: true });
  await publishRelease({ ...fake, tag: `v${fake.version}`, token: 'test' });
  assert.ok(fake.events.includes('PATCH /repos/Mowonhua/taskrail/git/refs/heads/updates'));
  assert.ok(!fake.events.includes('POST /repos/Mowonhua/taskrail/git/refs'));
});

test('包含 Android 的版本匿名检查两个安装包，重跑只读取三份小文件', async (context) => {
  for (const published of [false, true]) {
    const fake = await githubFixture(context, { version: '0.9.0', published });
    const result = await publishRelease({ ...fake, tag: `v${fake.version}`, token: 'test' });
    assert.deepEqual(result.channels, ['stable', 'preview', 'android/stable', 'android/preview']);
    assert.equal(fake.release().assets.length, 5);
    const reads = fake.events.filter(event => event.includes('/releases/assets/'));
    assert.deepEqual(reads.map(event => event.split('/').at(-1)), published ? ['2', '3', '5'] : []);
    const probes = fake.events.filter(event => event.includes('/releases/download/'));
    assert.deepEqual(probes, [
      'GET /Mowonhua/taskrail/releases/download/v0.9.0/Taskrail_0.9.0_x64-setup.exe',
      'GET /Mowonhua/taskrail/releases/download/v0.9.0/Taskrail-0.9.0-arm64.apk',
    ]);
    const promotion = fake.events.findIndex((event) => event.endsWith('/git/trees'));
    assert.ok(promotion > fake.events.indexOf(probes[1]));
    if (published) assert.ok(!fake.events.some((event) => /^(POST|PATCH|DELETE).*releases/.test(event)));
    else assert.ok(fake.events.indexOf('PATCH /repos/Mowonhua/taskrail/releases/1') < fake.events.indexOf(probes[0]));
  }
});

test('仅下载缺少摘要的草稿文件，内容不一致时禁止公开', async context => {
  for (const corrupt of [false, true]) {
    const fake = await githubFixture(context, {
      version: '0.9.0',
      changeAsset(asset, bytes) {
        if (!asset.name.endsWith('.apk')) return;
        asset.digest = null;
        if (corrupt) bytes[0] ^= 1;
      },
    });
    const publish = publishRelease({ ...fake, tag: 'v0.9.0', token: 'test' });
    if (corrupt) await assert.rejects(publish, /摘要不匹配/);
    else await publish;
    assert.equal(fake.release().draft, corrupt);
    const apk = fake.release().assets.find(asset => asset.name.endsWith('.apk'));
    assert.deepEqual(fake.events.filter(x => x.includes('/releases/assets/')), [
      `GET /repos/Mowonhua/taskrail/releases/assets/${apk.id}`,
    ]);
  }
});

test('大小、状态、名称或摘要格式异常时拒绝草稿，不能降级为回下载', async context => {
  for (const invalid of [{ size: 1 }, { state: 'starter' }, { name: 'extra' }, { digest: 'sha256:bad' }]) {
    const fake = await githubFixture(context, { changeAsset: asset => Object.assign(asset, invalid) });
    await assert.rejects(publishRelease({ ...fake, tag: 'v' + fake.version, token: 'test' }), /资源/);
    assert.equal(fake.release().draft, true);
    assert.ok(!fake.events.some(x => x.includes('/releases/assets/')));
  }
});

test('公开响应仍是草稿、缺少文件或更换了资源时不更新频道', async context => {
  for (const onPublish of [
    release => { release.draft = true; },
    release => { release.assets.pop(); },
    release => { release.assets[0].id += 20; },
    release => { release.assets[0].digest = 'sha256:' + '1'.repeat(64); },
  ]) {
    const fake = await githubFixture(context, { onPublish });
    await assert.rejects(publishRelease({ ...fake, tag: 'v' + fake.version, token: 'test' }), /状态|资源/);
    assert.ok(!fake.events.some(x => x.includes('/git/')));
  }
});

test('公开地址不可读、返回空内容或范围错误时不更新任何频道', async context => {
  for (const failure of [
    () => new Response('Not found', { status: 404 }),
    () => new Response('Login', { status: 200 }),
    asset => new Response('x'.repeat(asset.size), { headers: { 'Content-Type': 'text/html', 'Content-Length': String(asset.size) } }),
    () => new Response('x', { status: 206, headers: { 'Content-Range': 'bytes 0-0/99' } }),
    asset => new Response(null, { status: 206, headers: { 'Content-Range': `bytes 0-0/${asset.size}` } }),
  ]) {
    const fake = await githubFixture(context, {
      version: '0.9.0',
      download: asset => asset.name.endsWith('.apk') ? failure(asset) :
        new Response('x', { status: 206, headers: { 'Content-Range': `bytes 0-0/${asset.size}` } }),
    });
    await assert.rejects(publishRelease({ ...fake, tag: 'v0.9.0', token: 'test' }), /匿名下载.*apk/);
    assert.equal(fake.release().draft, false);
    assert.ok(!fake.events.some(x => x.includes('/git/')));
  }
});

test('服务器忽略 Range 时，读取首块后取消其余响应', async context => {
  let cancelled = false;
  const fake = await githubFixture(context, {
    download(asset) {
      const stream = new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from('t')); },
        cancel() { cancelled = true; },
      });
      return new Response(stream, { headers: { 'Content-Length': String(asset.size) } });
    },
  });
  await publishRelease({ ...fake, tag: 'v' + fake.version, token: 'test' });
  assert.equal(cancelled, true);
});

test('重建产生不同签名时仍使用已公开的原签名和清单，缺少摘要的安装包单独校验', async context => {
  const fake = await githubFixture(context, {
    published: true,
    changeAsset(asset) { if (asset.name.endsWith('.exe')) delete asset.digest; },
  });
  const rebuilt = structuredClone(fake.manifest);
  rebuilt.platforms['windows-x86_64'].signature = 'rebuilt';
  fake.files.set(fake.installerName + '.sig', Buffer.from('rebuilt'));
  fake.files.set('latest.json', Buffer.from(JSON.stringify(rebuilt)));
  fake.files.delete('SHA256SUMS');
  const rows = [...fake.files].map(([name, bytes]) => createHash('sha256').update(bytes).digest('hex') + '  ' + name);
  fake.files.set('SHA256SUMS', Buffer.from(rows.join('\n')));
  for (const [name, bytes] of fake.files) await writeFile(join(fake.directory, name), bytes);
  await publishRelease({ ...fake, tag: 'v' + fake.version, token: 'test' });
  assert.ok(fake.events.includes('GET /repos/Mowonhua/taskrail/releases/assets/1'));
  assert.deepEqual(fake.promoted(), fake.manifest);
});

test('已公开包的 GitHub 摘要与原始校验和不符时禁止补发频道', async context => {
  const fake = await githubFixture(context, {
    published: true, version: '0.9.0',
    changeAsset(asset) { if (asset.name.endsWith('.apk')) asset.digest = 'sha256:' + '0'.repeat(64); },
  });
  await assert.rejects(publishRelease({ ...fake, tag: 'v0.9.0', token: 'test' }), /资源摘要不匹配/);
  assert.ok(!fake.events.some(x => x.includes('/git/')));
});
