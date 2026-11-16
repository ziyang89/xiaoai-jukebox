'use strict';
/**
 * 「/player/status 假 idle」复核 + 僵尸长连接 TTL · 端到端回归
 * ------------------------------------------------------------
 * 2026-11-09 真机实测：songloft 插件的 /player/status 每 ~5.7s 被清空一次，
 * 回 idle/0/0；同一毫秒 /mina/status 直读米家云仍是 playing。老代码把假 idle
 * 攒成「流已停止（连续 idle）」→ 提前切歌（《晴天》270s 在 197s 被切掉），
 * 界面进度也来回跳。另外半开 TCP 不触发 res.on('close')，会在 liveAudioStreams
 * 里留下僵尸，导致「该重推时反而被拦住」。
 *
 * 本测试覆盖：
 *   ① 主通道恒定全零 + 备用通道在播 → 读数被补回、idleCount 不累积、不提前切歌
 *   ② 备用通道也报停 → 不再补回、idleCount 恢复累积（没被修成永不切歌）
 *   ③ 半开长连接超过 TTL 被清理
 *   ④ 纯函数 minaSaysPlaying / mergeMinaRead 的三道反向约束
 *
 * 用法：node tests/mina-idle-guard.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const NODE = process.execPath;
const APP_PORT = 58190;
const MOCK_PORT = 58089;
const RUN_DIR = path.join(__dirname, '.run-mina-guard');
const MUSIC_DIR = path.join(RUN_DIR, 'music');
const DATA_DIR = path.join(RUN_DIR, 'data');
const APP = `http://127.0.0.1:${APP_PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 15000, interval = 250, label = '条件' } = {}) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { last = e; }
    await sleep(interval);
  }
  throw new Error(`${label} 超时（${timeout}ms）${last ? '：' + last.message : ''}`);
}
const j = async (url, opt) => {
  const r = await fetch(url, opt);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
};
const post = (url, body) =>
  j(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const logs = async () => (await j(`${APP}/api/diag/log?n=200`)).lines || [];
const diag = () => j(`${APP}/api/diag`);
const state = () => j(`${APP}/api/state`);

let mockProc = null;
let appProc = null;
let stream = null;

async function cleanup() {
  if (stream) {
    try { stream.res.destroy(); stream.req.destroy(); } catch {}
  }
  for (const p of [appProc, mockProc]) {
    if (p && !p.killed) { try { p.kill(); } catch {} }
  }
  await sleep(300);
}

/** 开一条不消费响应体的长连接：制造「半开、无写入」的僵尸流 */
function openHalfOpenStream(fileName) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${APP}/audio/${encodeURIComponent(fileName)}`);
    const req = http.get(
      { hostname: url.hostname, port: url.port, path: url.pathname,
        headers: { Range: 'bytes=0-', 'User-Agent': 'xiaoai' } },
      (res) => { res.pause(); resolve({ req, res }); }
    );
    req.on('error', reject);
  });
}

async function main() {
  process.env.JB_QQ_KEY = 'TESTKEY_minaguard';
  process.env.JB_QQ_UIN = '1000100004';
  process.env.JB_QQ_API = MOCK;
  process.env.JB_QQ_C_API = MOCK;
  process.env.JB_QQ_CDN = MOCK;
  console.log('\n===== 假 idle 复核 / 僵尸流清理 · 端到端测试 =====\n');

  fs.rmSync(RUN_DIR, { recursive: true, force: true });
  fs.mkdirSync(MUSIC_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  // 32MB 稀疏 mp3：时长足够长，测试期间不会走到正常判尾/超时兜底
  const mp3 = path.join(MUSIC_DIR, '周杰伦 - 假idle测试.mp3');
  const fd = fs.openSync(mp3, 'w');
  fs.writeSync(fd, Buffer.from([0xff, 0xfb, 0x90, 0x00]), 0, 4, 0);
  fs.writeSync(fd, Buffer.alloc(4092), 0, 4092, 4);
  fs.ftruncateSync(fd, 32 * 1024 * 1024);
  fs.closeSync(fd);

  const cfg = {
    port: APP_PORT,
    publicBase: APP,
    musicDir: MUSIC_DIR,
    dataDir: DATA_DIR,
    engine: {
      type: 'songloft', base: MOCK, prefix: '/api/v1/jsplugin/miot',
      username: 'admin', password: 'mock-pass',
    },
    sources: ['qq'],
    searchSources: ['qq'],
    volume: 0,
    forceVolume: false,
    pollIntervalMs: 250,
    minPlaySec: 0,
    prefetchCount: 0,
    stallIdlePolls: 3,
    overtimeGraceSec: 600,
    logLevel: 'info',
  };
  fs.writeFileSync(path.join(RUN_DIR, 'config.json'), JSON.stringify(cfg, null, 2));

  mockProc = spawn(NODE, [path.join(__dirname, 'mock-songloft.js')], {
    env: { ...process.env, MOCK_PORT: String(MOCK_PORT), MOCK_DURATION: '200', MOCK_SPEED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  mockProc.stderr.on('data', () => {});
  await waitFor(async () => (await fetch(`${MOCK}/__log`)).ok, { label: 'mock 引擎就绪', timeout: 10000 });

  appProc = spawn(NODE, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      JB_CONFIG: path.join(RUN_DIR, 'config.json'),
      // 把节流/预热/宽限/TTL 压到秒级，让测试快跑；生产走默认 6000/8000/8000/60000
      JB_MINA_PROBE_MIN_MS: '400',
      JB_MINA_MIN_PLAY_MS: '0',
      JB_MINA_GRACE_MS: '1200',
      JB_LIVE_STREAM_TTL_SEC: '2',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  appProc.stderr.on('data', () => {});
  await waitFor(async () => (await fetch(`${APP}/api/state`)).ok, { label: '服务就绪', timeout: 30000 });
  check('服务启动', true, `:${APP_PORT}`);

  const mockLog = async () => { const r = await j(`${MOCK}/__log`); return Array.isArray(r) ? r : (r.log || []); };

  await post(`${APP}/api/library/rescan`);
  const lib = await j(`${APP}/api/library?limit=5`);
  const song = (lib.items || [])[0];
  check('曲库有歌可播', !!song, song && `${song.artist} - ${song.name}`);

  await post(`${APP}/api/enqueue`, {
    song: { source: 'local', localKey: song.key, id: song.id, urlId: song.key, name: song.name, artist: song.artist },
    requester: '假idle测试',
  });
  await waitFor(async () => {
    const d = await state();
    return d.current && d.current.name === song.name ? d : null;
  }, { label: '起播', timeout: 20000 });
  await waitFor(async () => (await diag()).obs && (await diag()).obs.progPos > 2,
    { label: '拿到真实进度', timeout: 20000, interval: 200 });
  const key = (await diag()).current && (await diag()).current.streamKey;
  check('诊断接口能读到 streamKey', !!key, String(key));

  // ---------- ① 主通道全零 + 备用通道仍在播 ----------
  await post(`${MOCK}/__fakeIdle`, { on: true, minaPlaying: true });
  await sleep(4200);
  const d1 = await diag();
  const s1 = await state();
  const lines1 = await logs();
  const mlog = await mockLog();
  check('确实调用了 /mina/status 复核',
    mlog.filter((x) => x.kind === 'mina-status').length > 0,
    `${mlog.filter((x) => x.kind === 'mina-status').length} 次`);
  check('备用通道读数被采信（diag.minaGuard.lastResult）',
    /playing=true/.test(d1.minaGuard && d1.minaGuard.lastResult),
    d1.minaGuard && d1.minaGuard.lastResult);
  check('假 idle 读数被补回（hits > 0）',
    (d1.minaGuard && d1.minaGuard.hits || 0) > 0,
    `hits=${d1.minaGuard && d1.minaGuard.hits}`);
  check('idleCount 没有被假 idle 攒起来',
    (d1.obs && d1.obs.idleCount || 0) < 3,
    `idleCount=${d1.obs && d1.obs.idleCount}`);
  check('没有提前切歌（仍是同一首）',
    s1.current && s1.current.name === song.name && !lines1.some((l) => l.includes('判定播完 → 切歌')),
    `current=${s1.current && s1.current.name}`);
  check('诊断里能看出读数是补回的',
    !!(d1.lastRaw && d1.lastRaw.minaRecovered),
    `lastRaw.minaRecovered=${d1.lastRaw && d1.lastRaw.minaRecovered}`);

  // ---------- ② 备用通道也报停：不再补回，idleCount 恢复累积 ----------
  await post(`${MOCK}/__fakeIdle`, { on: true, minaPlaying: false });
  await waitFor(async () => ((await diag()).obs || {}).idleCount >= 3,
    { label: '真停后 idleCount 恢复累积', timeout: 12000, interval: 250 });
  const d2 = await diag();
  check('音箱真停后不再伪造在播',
    /playing=false/.test(d2.minaGuard && d2.minaGuard.lastResult),
    d2.minaGuard && d2.minaGuard.lastResult);
  check('真停能被识别（idleCount 恢复累积）',
    (d2.obs && d2.obs.idleCount || 0) >= 3,
    `idleCount=${d2.obs && d2.obs.idleCount}`);

  // ---------- ③ 僵尸长连接 TTL ----------
  stream = await openHalfOpenStream(key);
  await waitFor(async () => ((await diag()).liveAudio || []).length > 0,
    { label: '半开连接被登记', timeout: 8000, interval: 200 });
  check('半开长连接进入活跃表', true, `liveAudio=${(await diag()).liveAudio.length}`);
  await waitFor(async () => ((await diag()).liveAudio || []).length === 0,
    { label: '僵尸流被 TTL 清理', timeout: 12000, interval: 250 });
  check('超过 TTL 无写入的僵尸流被清理', true);

  // ---------- ④ 纯函数三道反向约束 ----------
  const { minaSaysPlaying, mergeMinaRead, isZeroRead } = require('../server.js');
  const cur = { duration: 200 };
  check('isZeroRead 只认全零读数',
    isZeroRead({ position: 0, duration: 0 }) && !isZeroRead({ position: 10, duration: 200 }));
  check('备用通道报停时不可信',
    !minaSaysPlaying({ playing: false, position: 50 }, cur, 40) &&
    !minaSaysPlaying({ playing: true, position: 0 }, cur, 40));
  check('超出整首时长的残留值不可信',
    !minaSaysPlaying({ playing: true, position: 260 }, cur, 40));
  check('比上次可信进度大幅倒退不可信',
    !minaSaysPlaying({ playing: true, position: 10 }, cur, 40));
  const fixed = mergeMinaRead(
    { playing: false, position: 0, duration: 0, volume: 15, raw: { state: 'idle' } },
    { playing: true, position: 42, volume: 22 }, cur, { pos: 40, dur: 200 }
  );
  check('补回读数会带上本地时长并标记来源',
    fixed.minaRecovered === true && fixed.position === 42 && fixed.duration === 200 && fixed.volume === 22);
  check('不可信的备用读数原样返回',
    mergeMinaRead({ position: 0, duration: 0 }, { playing: false, position: 42 }, cur, { pos: 40 }).position === 0);

  // ---------- ⑤ 关键源码分支（防回退） ----------
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  check('tick 查状态前先做假 idle 复核', /st = await guardIdleBlip\(st, state\.current\)/.test(src));
  check('11-12 收敛：连续 idle 不再参与判尾',
    !/reasons\.push\('流已停止（连续 idle）'\)/.test(src) && !/confirmIdleEnd\(/.test(src));
  check('11-12 收敛：判定层有挂钟归属校验',
    /pos > elapsed \/ 1000 \+ lead/.test(src) && /leadSec: CONFIG\.statusLeadSec/.test(src));
  check('11-12 收敛：切歌当场清全局状态',
    /resetPlaybackObservation\(\); \/\/ 2026-11-12：切歌当场清/.test(src) && /minaGuard\.lastGoodPos = 0;/.test(src));
  check('备用通道短超时且不重试', /retry: 0, timeoutMs: 4000/.test(src));
  check('每次 tick 清理僵尸长连接', /pruneLiveAudioStreams\(\);/.test(src));

  const okAll = results.filter((r) => r.ok).length;
  console.log(`\n结果：${okAll}/${results.length} 通过，${results.length - okAll} 失败`);
  if (okAll !== results.length) {
    console.log('失败项：');
    for (const r of results.filter((x) => !x.ok)) console.log('  - ' + r.name + (r.detail ? ' — ' + r.detail : ''));
  }
  await cleanup();
  process.exit(okAll === results.length ? 0 : 1);
}

main().catch(async (e) => {
  console.error('测试异常：' + (e && e.stack ? e.stack : e));
  await cleanup();
  process.exit(1);
});
