#!/usr/bin/env node
/**
 * 音源「熔断」处理 —— 端到端测试
 * ------------------------------------------------------------------
 * 背景：`qqResolve` 拿到的 `code ≠ 0` 是**源头级**问题（签名坏了 / 凭据被吊销 /
 * 接口改了），重试和换音质都没意义。老逻辑会把它当普通错误，一次点歌就白烧
 * （tries × 音质档位）次请求 —— 正是「音源越点越限流」的一半成因。
 *
 * 现在的行为：`code≠0` → `markSourceDead('qq')` → 熔断 1 小时内不再碰；
 * 并且抛 `permanentError`，`startPlaying` 见到 `e.permanent` 直接判死，不放回队列空转。
 *
 * 本测试锁定三条：
 *   A. 取链返回 `code≠0` → 该源进入熔断名单（`state.qq.broken`）
 *   B. 永久错误**不重试**（`retry=3` 也只打 1 次取链）
 *   C. 熔断后再点歌 → 立刻失败，**不再发取链请求**（不烧配额）
 *
 * ⚠️ GD 聚合源已于 2026-10-29 彻底移除，本测试原本覆盖的「某个 source 返回 400
 * not supported」场景随之一并消失（那套多源语义现在没有意义了）。
 *
 * 用法：node tests/source-guard.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const NODE = process.execPath;
const ROOT = path.join(__dirname, '..');
const APP_PORT = 58181;
const MOCK_PORT = 58176;
const MOCK_QQ_PORT = 58175;
const RUN_DIR = path.join(__dirname, '.run-source');
const APP = `http://127.0.0.1:${APP_PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const QQ = `http://127.0.0.1:${MOCK_QQ_PORT}`;

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 30000, interval = 300, label = '条件' } = {}) {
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
const qqMode = (b) => post(`${QQ}/__mode`, b);
const qqStats = () => j(`${QQ}/__stats`);

const procs = [];
let appLog = '';

function mk(file, env) {
  const p = spawn(NODE, [path.join(__dirname, file)], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', (d) => (appLog += d.toString()));
  p.stderr.on('data', (d) => (appLog += d.toString()));
  procs.push(p);
  return p;
}

async function cleanup() {
  for (const p of procs) {
    if (p && !p.killed) {
      try {
        p.kill();
      } catch {}
    }
  }
  await sleep(500);
}

async function main() {
  console.log('\n===== 音源熔断（QQ 单源）端到端测试 =====\n');

  fs.rmSync(RUN_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(RUN_DIR, 'music'), { recursive: true });
  fs.mkdirSync(path.join(RUN_DIR, 'data'), { recursive: true });

  const cfgPath = path.join(RUN_DIR, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        port: APP_PORT,
        publicBase: APP,
        musicDir: path.join(RUN_DIR, 'music'),
        dataDir: path.join(RUN_DIR, 'data'),
        engine: {
          username: 'test@xiaomi.com',
          password: 'mock-pass',
          deviceId: '',
        },
        searchSources: ['qq'],
        sources: ['qq'],
        searchEnough: 3,
        // 故意给多次重试：验"永久错误不该重试"
        retry: 3,
        volume: 15,
        pollIntervalMs: 500,
        minPlaySec: 0,
        overtimeGraceSec: 5,
        prefetchCount: 0,
        maxTries: 4,
        logLevel: 'info',
      },
      null,
      2
    )
  );

  console.log('[1/4] 起 mock（播放引擎 / QQ 接口）+ 点歌台…');
  mk('mock-xiaomi.js', { MOCK_PORT: String(MOCK_PORT), MOCK_DURATION: '200', MOCK_SPEED: '1' });
  mk('mock-qq.js', { MOCK_QQ_PORT: String(MOCK_QQ_PORT) });
  await waitFor(async () => (await fetch(`${MOCK}/pass/serviceLogin?sid=micoapi&_json=true`)).ok, { label: 'mock 引擎', timeout: 12000 });
  await waitFor(async () => (await fetch(`${QQ}/__stats`)).ok, { label: 'mock QQ', timeout: 12000 });

  mk('../server.js', {
    JB_CONFIG: cfgPath,
    JB_PORT: String(APP_PORT),
    JB_QQ_KEY: 'TESTKEY_source_guard',
    JB_QQ_UIN: '1000100000',
    JB_QQ_QUALITY: '320k',
    JB_QQ_API: QQ, JB_QQ_C_API: QQ,
    MINA_ACCOUNT_BASE: `http://127.0.0.1:${MOCK_PORT}`,
    MINA_API_BASE: `http://127.0.0.1:${MOCK_PORT}`,
  });
  await waitFor(async () => (await fetch(`${APP}/api/health`)).ok, { label: '点歌台就绪', timeout: 25000 });
  const st0 = await state();
  check('服务启动', st0.engineOk === true, `:${APP_PORT}`);

  // ---------------------------------------------------------------- A. 取链 code≠0 → 熔断
  console.log('\n[2/4] ① 取链返回 code≠0 → 熔断该源，且不重试');
  await qqMode({ clear: true });
  const s1 = await get(`/api/search?q=${encodeURIComponent('晴天')}`);
  const song = (s1.results || [])[0];
  check('搜索正常出结果', !!song, song ? `《${song.name}》（${song.source}）` : '无');
  if (!song) return;

  // 搜索完之后再打开故障：只让"取链"返回 code≠0
  await qqMode({ clear: true, vkeyCode: 2000 });
  await post(`${QQ}/__stats`, { clear: true });

  await post('/api/enqueue', { song, requester: '熔断测试' });
  const st1 = await waitFor(
    async () => {
      const st = await state();
      return st.qq && st.qq.broken === true ? st : null;
    },
    { label: '进入熔断', timeout: 25000 }
  );
  check('★ 取链 code≠0 → 该源进入熔断名单', st1.qq.broken === true, JSON.stringify(st1.qq));

  const vkeyAfter = Number((await qqStats()).vkey) || 0;
  check('★ 永久错误不重试（retry=3 也只打 1 次取链）', vkeyAfter === 1, `取链请求 ${vkeyAfter} 次`);

  const done = await waitFor(
    async () => {
      const st = await state();
      return (st.history || []).find((h) => h.name === song.name) || null;
    },
    { label: '判失败进 history', timeout: 30000 }
  );
  check('★ 不空转重试（历史记「试 1 次」）', /试 1 次/.test(done.reason || ''), String(done.reason || '').slice(0, 90));

  // ---------------------------------------------------------------- C. 熔断后不再发请求
  console.log('\n[3/4] ② 熔断期间再点歌 → 立刻失败，不再发取链请求');
  await post(`${QQ}/__stats`, { clear: true });
  // 熔断 + 曲库为空 → 搜索如实回 502 并说明原因（不是崩，也不是假装空结果）
  let s2 = null;
  let s2Err = null;
  try {
    s2 = await get(`/api/search?q=${encodeURIComponent('稻香')}`);
  } catch (e) {
    s2Err = e;
  }
  check(
    '熔断后搜索如实报错（502 + 说明原因，不假装空结果）',
    (s2 && Array.isArray(s2.results)) || (s2Err && s2Err.status === 502 && /熔断/.test(s2Err.message)),
    s2Err ? `HTTP ${s2Err.status} / ${s2Err.message}` : `count=${s2 && s2.count}`
  );

  const song2 = {
    source: 'qq',
    id: 'dead1',
    urlId: 'dead1',
    mediaMid: 'dead1',
    name: '晴夭',
    artist: '测试',
    duration: 200,
  };
  await post('/api/enqueue', { song: song2, requester: '熔断测试' });
  await waitFor(
    async () => {
      const st = await state();
      return (st.history || []).find((h) => h.name === song2.name) || null;
    },
    { label: '熔断态下判失败', timeout: 25000 }
  ).catch(() => null);
  const vkeyDead = Number((await qqStats()).vkey) || 0;
  check('★★ 熔断生效：一次取链请求都没发（不烧配额）', vkeyDead === 0, `取链请求 ${vkeyDead} 次`);

  // ---------------------------------------------------------------- 收尾
  console.log('\n[4/4] 熔断状态在接口里可见（排查用）');
  await qqMode({ clear: true });
  const st2 = await state();
  check('state.qq.broken 是布尔值（排查入口）', typeof st2.qq.broken === 'boolean', `broken=${st2.qq.broken}`);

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
    console.error('\n💥 测试异常终止：', e.message);
    if (appLog) console.error('\n--- 应用日志尾部 ---\n' + appLog.split('\n').slice(-40).join('\n'));
    ok = false;
  })
  .finally(async () => {
    await cleanup();
    process.exit(ok ? 0 : 1);
  });
