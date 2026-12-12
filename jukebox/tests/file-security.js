'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createFilePolicy, createFilePolicySafe, createAudioSigner } = require('../lib/file-policy');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jukebox-security-'));
  const music = path.join(dir, 'music'), outside = path.join(dir, 'music-other');
  fs.mkdirSync(music); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(music, 'track.mp3'), Buffer.alloc(9000));
  fs.writeFileSync(path.join(music, 'secret.txt'), 'DO NOT EXPOSE');
  fs.writeFileSync(path.join(outside, 'outside.mp3'), Buffer.alloc(9000));
  const policy = createFilePolicy([music]);
  assert.equal(policy.check(music, { directory: true }), fs.realpathSync(music));
  for (const p of [outside, path.join(music, '..', 'music-other'), music + '/../../etc', '/etc', '/volume-fake/music', music + '/%2e%2e', 'relative']) {
    assert.throws(() => policy.check(p, { directory: true }), p);
  }
  // 飞牛模式：授权目录必须落在真实 /vol* 存储卷里（不能只靠 startsWith('/vol') 判断）
  // 卷路径判定是纯函数，跨平台可测；"拒绝非卷目录"那步只在 Linux 生效（开发机在 Windows 上跑不了）
  const { isVolumePath } = require('../lib/file-policy');
  assert.equal(isVolumePath('/vol1/1000/音乐'), true);
  assert.equal(isVolumePath('/vol2/@appdata/XiaoaiJukebox/music'), true);
  assert.equal(isVolumePath('/vol10/a'), true);
  // 外接存储实测挂载形态：/vol00/ADATA SP600/11（2026-12-12 真机截图确认）
  assert.equal(isVolumePath('/vol00/ADATA SP600/11'), true);
  assert.equal(isVolumePath('/vol00/'), true);
  for (const bad of ['/volume-fake/music', '/vol/', '/vol0/a', '/vol01/a', '/vol000/a', '/etc/passwd', 'vol1/a', '']) {
    assert.equal(isVolumePath(bad), false, bad);
  }
  if (process.platform === 'linux') {
    assert.throws(() => createFilePolicy([music], { fnos: true }), /存储卷/, '非 /vol 目录在飞牛模式下应被拒绝');
  }

  // 容错建策略：坏目录（外接盘没插 / 卷没挂上）只跳过，不连累其它目录 —— 启动流程靠它不崩
  {
    const missing = path.join(dir, 'usb-not-mounted');
    const safe = createFilePolicySafe([missing, music]);
    assert.equal(safe.roots.length, 1, '只保留可用目录');
    assert.equal(safe.skipped.length, 1, '记录不可用目录');
    assert.match(safe.skipped[0].error, /ENOENT|no such file/i);
    assert.equal(safe.policy.check(path.join(music, 'track.mp3')), fs.realpathSync(path.join(music, 'track.mp3')));
    const none = createFilePolicySafe([missing]);
    assert.equal(none.policy.allowed.length, 0);
    assert.throws(() => none.policy.check(music, { directory: true }), /授权目录/);
  }

  // Windows junctions do not require symlink developer mode.
  fs.symlinkSync(outside, path.join(music, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => policy.check(path.join(music, 'link', 'outside.mp3')));
  const signer = createAudioSigner();
  const params = new URLSearchParams(signer.query('track.mp3'));
  assert(signer.verify('track.mp3', params));
  assert(!signer.verify('other.mp3', params));
  assert(!createAudioSigner().verify('track.mp3', params));
  params.set('expires', '1'); assert(!signer.verify('track.mp3', params));
  const config = path.join(dir, 'config.json');
  const port = 58957;
  // 复现线上反馈：配置里留着一个「外接硬盘」目录，但盘已经拔了 —— 应用必须照样起来
  const unplugged = path.join(dir, 'usb-unplugged', 'Music');
  fs.writeFileSync(config, JSON.stringify({
    port, musicDir: music, dataDir: path.join(dir, 'data'), logLevel: 'warn',
    extraMusicDirs: [unplugged],
  }));
  const child = spawn(process.execPath, [process.env.SECURITY_TEST_SERVER || path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, JB_CONFIG: config, JB_PORT: String(port), JB_ADMIN_PIN: 'security-test-pin', JB_ALLOWED_MUSIC_DIRS: music, JB_SECURE_FILES: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = ''; child.stdout.on('data', b => logs += b); child.stderr.on('data', b => logs += b);
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(base + '/api/health')).ok) { ready = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert(ready, logs);
    assert.match(logs, /曲库目录不可用，已跳过|曲库目录暂不可用/, '启动日志应说明哪个目录失效');
    const dirsResp = await (await fetch(base + '/api/library/dirs', { headers: { 'x-admin-pin': 'security-test-pin' } })).json();
    assert(dirsResp.dirWarnings && dirsResp.dirWarnings.some((w) => w.includes('usb-unplugged')), '目录接口应回报失效目录');
    const post = (url, body, auth = false) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { 'x-admin-pin': 'security-test-pin' } : {}) }, body: JSON.stringify(body) });
    for (const url of ['/api/library/dirs', '/api/library/rescan', '/api/library/delete']) {
      assert.equal((await post(url, { musicDir: outside, key: 'anything' })).status, 403, url);
    }
    assert.equal((await fetch(base + '/api/library/dirs')).status, 403);
    for (const target of [outside, '/etc', '/volume-fake/music', music + '/%2e%2e', music + '/link']) {
      assert.equal((await post('/api/library/dirs', { musicDir: target }, true)).status, 403, target);
    }
    assert.equal((await post('/api/library/dirs', { musicDir: music }, true)).status, 200);
    assert.equal((await fetch(base + '/audio/track.mp3')).status, 403);
    assert.equal((await fetch(base + '/api/diag/log')).status, 403);
    assert.equal((await fetch(base + '/api/diag/log', { headers: { 'x-admin-pin': 'security-test-pin' } })).status, 200);
    assert.equal((await fetch(base + '/api/charts')).status, 404);
    assert.equal((await fetch(base + '/audio/9999999999999-' + '0'.repeat(64) + '/track.mp3')).status, 403);
    assert.equal((await fetch(base + '/audio/secret.txt', { headers: { 'x-admin-pin': 'security-test-pin' } })).status, 403);
    assert.equal((await fetch(base + '/audio/track.mp3', { headers: { 'x-admin-pin': 'security-test-pin' } })).status, 200);
    const library = await (await fetch(base + '/api/library')).json();
    assert(library.items.every(item => !item.streamUrl));
    assert.equal((await fetch(base + '/audio/link%2Foutside.mp3', { headers: { 'x-admin-pin': 'security-test-pin' } })).status, 400);
    console.log('PASS: auth, authorized directory boundaries, encoded paths, traversal, symlinks, audio type and signed URL validation');
  } finally {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
