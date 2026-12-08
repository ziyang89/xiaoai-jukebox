'use strict';
/**
 * 回归测试：同一首歌不许被下载两遍
 * ------------------------------------------------------------
 * 线上现象（2026-10-29 12:22 日志）：点一首新歌，`开始下载` / `下载完成`
 * 每行都成对出现：
 *
 *   开始下载《K歌之王》← qq
 *   下载完成《K歌之王》3.38MB ...
 *   开始下载《K歌之王》← qq     ← 又来一遍
 *   下载完成《K歌之王》3.38MB ...
 *
 * 原因：`/api/enqueue` 里先调 `prefetch()` 开始下载，50ms 后 `tick()`
 * 又走 `startPlaying() → downloadToCache()`，同一首被并发下两遍。
 * 代价是 CDN 流量翻倍，且两条路径都会 `rename(tmp → dest)`，
 * 后到的那条会撞 `ENOENT: rename .part`。
 *
 * 修法：`downloadToCache` 按 qid 把并发请求合并成同一个 Promise。
 *
 * 断言（旧代码必失败）：
 *   ① 只发生 1 次音频下载（mock 侧计到的 /audio 请求数 = 1）
 *   ② 日志里 `开始下载` 只出现 1 次
 *   ③ 歌正常播起来（合并不能把播放搞坏）
 *
 * 用法：node tests/download-dedupe.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const NODE = process.execPath;
const ROOT = path.join(__dirname, '..');
const APP_PORT = 58163;
const MOCK_PORT = 58158;
const MOCK_SRC_PORT = 58157;
const MOCK_QQ_PORT = 58159;
const RUN_DIR = path.join(__dirname, '.run-dl-dedupe');

const PIN = '2468';
const QQ_KEY = 'Q_H_L_TESTKEY_dedupe_only';
const QQ_UIN = '1000100000';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 30000, interval = 250, label = '条件' } = {}) {
  const t0 = Date.now();
  let lastErr = null;
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await sleep(interval);
  }
  throw new Error(`${label} 超时（${timeout}ms）${lastErr ? '：' + lastErr.message : ''}`);
}

const APP = `http://127.0.0.1:${APP_PORT}`;
const QQAPI = `http://127.0.0.1:${MOCK_QQ_PORT}`;

const j = async (url, opt) => {
  const r = await fetch(url, opt);
  const raw = await r.text();
  let d = {};
  try {
    d = JSON.parse(raw);
  } catch {
    d = { raw };
  }
  if (!r.ok) {
    const e = new Error(d.error || `HTTP ${r.status}`);
    e.status = r.status;
    throw e;
  }
  return d;
};
const post = (url, body) =>
  j(url.startsWith('http') ? url : `${APP}${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
const get = (p) => j(`${APP}${p}`);
const state = () => get('/api/state');
const qqStats = () => j(`${QQAPI}/__stats`);

const procs = {};
let appLog = '';

function start(name, file, env) {
  const p = spawn(NODE, [path.join(__dirname, file)], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onData = (d) => {
    if (name === 'app') appLog += d.toString();
  };
  p.stdout.on('data', onData);
  p.stderr.on('data', onData);
  procs[name] = p;
  return p;
}

async function cleanup() {
  for (const p of Object.values(procs)) {
    if (p && !p.killed) {
      try {
        p.kill();
      } catch {}
    }
  }
  await sleep(500);
}

const countIn = (re) => (appLog.match(re) || []).length;

async function main() {
  console.log('\n===== 回归测试：同一首歌不许下载两遍 =====\n');

  fs.rmSync(RUN_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(RUN_DIR, 'music'), { recursive: true });
  fs.mkdirSync(path.join(RUN_DIR, 'data'), { recursive: true });

  const cfg = {
    port: APP_PORT,
    publicBase: APP,
    musicDir: path.join(RUN_DIR, 'music'),
    dataDir: path.join(RUN_DIR, 'data'),
    engine: {
      username: 'test@xiaomi.com',
      password: 'mock-pass',
      deviceId: '', // 空字符串让引擎自动选第一台
    },
    gdApi: `http://127.0.0.1:${MOCK_SRC_PORT}/`,
    searchSources: ['qq'],
    sources: ['qq'],
    searchEnough: 3,
    adminPin: PIN,
    retry: 2,
    volume: 15,
    pollIntervalMs: 300,
    minPlaySec: 0,
    overtimeGraceSec: 5,
    // ⚠️ 必须开预热，否则复现不了"prefetch 与 tick 抢同一首"
    prefetchCount: 1,
    maxTries: 3,
    logLevel: 'info',
  };
  const cfgPath = path.join(RUN_DIR, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  console.log('[1/4] 启动 mock 与点歌台…');
  start('engine', 'mock-xiaomi.js', { MOCK_PORT: String(MOCK_PORT), MOCK_DURATION: '200', MOCK_SPEED: '1' });
  start('qq', 'mock-qq.js', { MOCK_QQ_PORT: String(MOCK_QQ_PORT) });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${MOCK_PORT}/pass/serviceLogin?sid=micoapi&_json=true`)).ok, { label: '播放引擎 mock', timeout: 15000 });
  await waitFor(async () => (await fetch(`${QQAPI}/__stats`)).ok, { label: 'QQ mock', timeout: 15000 });

  start('app', '../server.js', {
    JB_CONFIG: cfgPath,
    JB_PORT: String(APP_PORT),
    JB_QQ_API: QQAPI,
    JB_QQ_C_API: QQAPI,
    MINA_ACCOUNT_BASE: `http://127.0.0.1:${MOCK_PORT}`,
    MINA_API_BASE: `http://127.0.0.1:${MOCK_PORT}`,
  });
  await waitFor(async () => (await fetch(`${APP}/api/health`)).ok, { label: '点歌台就绪', timeout: 25000 });
  const st0 = await state();
  check('引擎就绪', st0.engineOk === true, `device=${(st0.device || {}).name || '?'}`);

  const set = await post('/api/admin/qq', { pin: PIN, key: QQ_KEY, uin: QQ_UIN, quality: '320k' });
  check('QQ 凭据可用', !!(set.test && (set.test.ok === true || set.test.authOk === true)));

  console.log('\n[2/4] 搜一首没缓存过的歌…');
  await post(`${QQAPI}/__mode`, {
    clear: true,
    songs: [{ name: '晴天', artist: '周杰伦', mid: 'dl0', mediaMid: 'dlmedia0', duration: 200 }],
  });
  const s = await get(`/api/search?q=${encodeURIComponent('晴天')}`);
  const song = (s.results || [])[0];
  check('搜到曲目', !!song, song ? `《${song.name}》mid=${song.id}` : '无');
  if (!song) return;

  console.log('\n[3/4] 点歌，观察下载次数…');
  await post(`${QQAPI}/__stats`, { clear: true });
  const t0 = Date.now();
  await post('/api/enqueue', { song, requester: '冬瓜' });

  const played = await waitFor(
    async () => {
      const st = await state();
      const c = st.current;
      return c && c.name === song.name && c.status === 'playing' ? st : null;
    },
    { timeout: 25000, interval: 250, label: '起播' }
  ).catch(() => null);
  check('★ 歌正常播起来了（合并不能把播放搞坏）', !!played, played ? `${Date.now() - t0}ms` : '没播');

  // 再等一会儿，确保"迟到的第二次下载"有机会暴露
  await sleep(4000);
  const st = await qqStats();
  const dlCount = Number(st.audio) || 0;
  const startLogs = countIn(new RegExp(`开始下载《${song.name}》`, 'g'));
  const doneLogs = countIn(new RegExp(`下载完成《${song.name}》`, 'g'));

  console.log('\n[4/4] 断言…');
  check('★★ 只发生 1 次音频下载（mock 侧 /audio 请求数）', dlCount === 1,
    `实际 ${dlCount} 次，文件：${JSON.stringify(st.audioFiles)}`);
  check('★★ 日志里「开始下载」只出现 1 次', startLogs === 1, `实际 ${startLogs} 次`);
  check('★ 日志里「下载完成」只出现 1 次', doneLogs === 1, `实际 ${doneLogs} 次`);

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n===== 结果：${pass}/${results.length} 通过 =====`);
  if (pass !== results.length) {
    console.log('\n--- 应用日志尾部 ---');
    console.log(appLog.split('\n').slice(-40).join('\n'));
  }
  return pass === results.length;
}

let ok = false;
main()
  .then((r) => {
    ok = r === true;
  })
  .catch((e) => {
    console.error('\n测试异常：', e.message);
    if (appLog) console.error('\n--- 应用日志尾部 ---\n' + appLog.split('\n').slice(-40).join('\n'));
    ok = false;
  })
  .finally(async () => {
    await cleanup();
    process.exit(ok ? 0 : 1);
  });
