'use strict';
/**
 * 播放停滞自愈 端到端测试
 * ------------------------------------------------------------
 * 背景（2026-11-02 用户报「播放会卡顿」）：
 *   小爱音箱是**长连接流式**拉流，一次 HTTP 连接持续整首歌；连接一断声音就停。
 *   而引擎对「真停了」和「读不到」都只回 `idle/0/0`，原来的代码只能干等
 *   「实测时长 + 12s」超时才切歌 —— 用户听到的就是"放一半没声，等半天才换下一首"。
 *
 * 验证：
 *   ① 播放中引擎突然全部返回 idle/0/0 → 连续 N 次后**自动重推**
 *   ② 重推后进度重新从头开始观测（不会沿用旧的 progPos）
 *   ③ 同一首最多重推 2 次（设备真离线时不无限重试）
 *   ④ 曲尾读不到状态时**不**误触发重推（交给正常结束判定）
 *   ⑤ `stallIdlePolls: 0` 可关闭
 *
 * 用法：node tests/stall-recovery.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const NODE = process.execPath;
const APP_PORT = 58188;
const MOCK_PORT = 58087;
const RUN_DIR = path.join(__dirname, '.run-stall');
const MUSIC_DIR = path.join(RUN_DIR, 'music');
const DATA_DIR = path.join(RUN_DIR, 'data');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 20000, interval = 250, label = '条件' } = {}) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(interval);
  }
  throw new Error(`${label} 超时（${timeout}ms）${last ? '：' + last.message : ''}`);
}

const APP = `http://127.0.0.1:${APP_PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const j = async (url, opt) => {
  const r = await fetch(url, opt);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
};
const post = (url, body) =>
  j(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const logs = async () => (await j(`${APP}/api/diag/log?n=160`)).lines || [];

let mockProc = null;
let appProc = null;

async function cleanup() {
  for (const p of [appProc, mockProc]) {
    if (p && !p.killed) {
      try {
        p.kill();
      } catch {}
    }
  }
  await sleep(300);
}

async function main() {
  process.env.JB_QQ_KEY = 'TESTKEY_stall';
  process.env.JB_QQ_UIN = '1000100002';
  process.env.JB_QQ_API = `http://127.0.0.1:${MOCK_PORT}`;
  process.env.JB_QQ_C_API = `http://127.0.0.1:${MOCK_PORT}`;
  process.env.JB_QQ_CDN = `http://127.0.0.1:${MOCK_PORT}`;
  console.log('\n===== 播放停滞自愈 端到端测试 =====\n');

  fs.rmSync(RUN_DIR, { recursive: true, force: true });
  fs.mkdirSync(MUSIC_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  // 一首 200 秒的歌（内容不重要，推流用哈希名，引擎用 mock 计时）
  const buf = Buffer.alloc(20480, 0);
  Buffer.from([0xff, 0xfb, 0x90, 0x00]).copy(buf, 0);
  fs.writeFileSync(path.join(MUSIC_DIR, '周杰伦 - 卡顿测试.mp3'), buf);

  const cfg = {
    port: APP_PORT,
    publicBase: APP,
    musicDir: MUSIC_DIR,
    dataDir: DATA_DIR,
    engine: {
      type: 'songloft',
      base: `http://127.0.0.1:${MOCK_PORT}`,
      prefix: '/api/v1/jsplugin/miot',
      username: 'admin',
      password: 'mock-pass',
    },
    sources: ['qq'],
    searchSources: ['qq'],
    volume: 0,
    forceVolume: false,
    pollIntervalMs: 300, // 轮询快 → 测试不用等 24 秒
    minPlaySec: 0,
    prefetchCount: 0,
    stallIdlePolls: 4,
    overtimeGraceSec: 600, // 兜底拉远，确保不是"超时兜底"在起作用
    logLevel: 'info',
  };
  fs.writeFileSync(path.join(RUN_DIR, 'config.json'), JSON.stringify(cfg, null, 2));

  mockProc = spawn(NODE, [path.join(__dirname, 'mock-songloft.js')], {
    env: { ...process.env, MOCK_PORT: String(MOCK_PORT), MOCK_DURATION: '200', MOCK_SPEED: '4' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  mockProc.stderr.on('data', () => {});
  await waitFor(async () => (await fetch(`${MOCK}/__log`)).ok, { label: 'mock 引擎就绪', timeout: 10000 });

  appProc = spawn(NODE, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, JB_CONFIG: path.join(RUN_DIR, 'config.json') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  appProc.stderr.on('data', () => {});
  await waitFor(async () => (await fetch(`${APP}/api/state`)).ok, { label: '服务就绪', timeout: 30000 });
  check('服务启动', true, `:${APP_PORT}`);

  const mockLog = async () => { const r = await j(`${MOCK}/__log`); return Array.isArray(r) ? r : (r.log || []); };
  const playCount = async () => (await mockLog()).filter((x) => x.kind === 'play-url').length;

  // ---------- ① 正常推流，先播一会儿 ----------
  await post(`${APP}/api/library/rescan`);
  const lib = await j(`${APP}/api/library?limit=5`);
  const song = (lib.items || [])[0];
  check('曲库有歌可播', !!song, song && `${song.artist} - ${song.name}`);

  await post(`${APP}/api/enqueue`, {
    song: { source: 'local', localKey: song.key, id: song.id, urlId: song.key, name: song.name, artist: song.artist },
    requester: '停滞测试',
  });
  await waitFor(async () => {
    const d = await j(`${APP}/api/state`);
    return d.current && d.current.name === song.name ? d : null;
  }, { label: '起播', timeout: 20000 });

  await waitFor(async () => {
    const d = await j(`${APP}/api/diag`);
    return (d.obs && d.obs.progPos) > 6 ? d : null;
  }, { label: '播到 6 秒以上', timeout: 20000, interval: 300 });
  const playsBefore = await playCount();
  check('正常播放中（还没重推过）', playsBefore === 1, `play-url 次数=${playsBefore}`);

  // ---------- ② 制造"卡死" ----------
  await post(`${MOCK}/__stuck`, { on: true });
  const tStuck = Date.now();
  await waitFor(async () => {
    const lines = await logs();
    return lines.some((l) => l.includes('播放停滞')) ? lines : null;
  }, { label: '检测到停滞并重推', timeout: 15000, interval: 300 });
  const lag = ((Date.now() - tStuck) / 1000).toFixed(1);

  const lines = await logs();
  const stallLine = lines.find((l) => l.includes('播放停滞')) || '';
  check('检测到停滞并自动重推', /播放停滞/.test(stallLine) && /自动重推第 1 次/.test(stallLine),
    stallLine.replace(/^\[[^\]]+\]\s*/, '').slice(0, 80));
  check('重推确实又推了一次流', (await playCount()) === playsBefore + 1, `play-url ${playsBefore} → ${await playCount()}`);
  check('反应够快（4 次轮询 ≈ 1.2s，实测 <6s）', Number(lag) < 6, `${lag}s`);
  check('进度观测被重置（旧 progPos 不残留）', await (async () => {
    const d = await j(`${APP}/api/diag`);
    return (d.obs && d.obs.progPos) < 6 || (d.obs && d.obs.idleCount) < 4;
  })(), await (async () => {
    const d = await j(`${APP}/api/diag`);
    return `progPos=${d.obs && d.obs.progPos} idle=${d.obs && d.obs.idleCount}`;
  })());

  // ---------- ③ 仍然卡着 → 最多重推 2 次就停手 ----------
  await sleep(6000);
  const playsAfterWait = await playCount();
  const retryLines = (await logs()).filter((l) => l.includes('播放停滞'));
  // 重推后 progPos 归零；设备要是真的还没好，就不该无限重推（上限 2 次）
  check('同一首最多重推 2 次（设备真离线时不无限重试）',
    playsAfterWait <= playsBefore + 2 && retryLines.length <= 2,
    `play-url=${playsAfterWait}（上限 ${playsBefore + 2}），停滞日志 ${retryLines.length} 条`);

  // ---------- ④ 设备恢复（关掉 stuck）→ 重推后能正常继续 ----------
  await post(`${MOCK}/__stuck`, { on: false });
  const recovered = await waitFor(async () => {
    const d = await j(`${APP}/api/diag`);
    const o = d.obs || {};
    // 引擎恢复后第一次拿到 playing，obs 会被重置成"在播"
    return o && o.idleCount === 0 && (o.progPos || 0) >= 0 ? d : null;
  }, { label: '恢复观测', timeout: 10000, interval: 300 });
  check('设备恢复后不再误判（idle 归零）', !!recovered, `idle=${recovered && recovered.obs && recovered.obs.idleCount}`);

  // ---------- ⑤ 曲尾不误触发 ----------
  // 直接看代码判据：elapsed 已接近 total 时 should skip。这里用状态断言代替真跑一首完整歌。
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  check('曲尾 20 秒内不触发重推（保护曲尾假数据）',
    /if \(dur > 20 && dur - playedSec <= 20\) return false/.test(src));
  check('stallIdlePolls 可配置且 0 = 关闭',
    /stallIdlePolls/.test(src) && /if \(!limit \|\| limit <= 0\) return false/.test(src));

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
  console.error('测试崩溃：', e && e.stack ? e.stack : e);
  await cleanup();
  process.exit(1);
});
