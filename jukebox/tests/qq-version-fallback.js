'use strict';
/**
 * 回归测试：QQ 某个版本「要会员」时，自动换同歌手的另一个可播版本（绝不换翻唱）
 * ------------------------------------------------------------
 * 线上真实故障（2026-10-29 12:06）：点《K歌之王》（陈奕迅），
 * `qqResolve` 拿不到直链 → `result=104003`（要绿钻/付费音乐包），
 * 重试 5 次全挂，用户看到的就是「点了歌播不了」。
 *
 * 但同一首歌在 QQ 曲库里**常挂多个授权版本**，权益是按版本算的。
 * 实测：陈奕迅《K歌之王》原版 104003，而他的《K歌之王 AIR》正常出 320k 直链。
 *
 * 回退版（10/21 15:06 `4c337e3`）把这个能力弄丢了，本测试锁定：
 *   ① 原版本被拒 → 自动换到**同歌手**的另一个版本并成功起播
 *   ② 换版后日志/来源正确
 *   ③ **绝不换翻唱**：同名但不同歌手的版本，一个请求都不许发
 *   ④ 实在没有可播版本时，报错必须是"需要会员/付费"这种人话，而不是 `104003`
 *   ⑤ 负缓存生效：5 次重试不会重复搜索 + 重复试版本（否则白烧十几倍配额）
 *
 * 用法：node tests/qq-version-fallback.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const NODE = process.execPath;
const ROOT = path.join(__dirname, '..');
const APP_PORT = 58173;
const MOCK_PORT = 58168;
const MOCK_SRC_PORT = 58167;
const MOCK_QQ_PORT = 58169;
const RUN_DIR = path.join(__dirname, '.run-qq-version');

const PIN = '2468';
const QQ_KEY = 'Q_H_L_TESTKEY_version_fallback';
const QQ_UIN = '1000100000';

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

const APP = `http://127.0.0.1:${APP_PORT}`;
const SRC = `http://127.0.0.1:${MOCK_SRC_PORT}`;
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
    e.body = d;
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
const logs = { app: '' };

function start(name, file, env) {
  const p = spawn(NODE, [path.join(__dirname, file)], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onData = (d) => {
    if (name === 'app') logs.app += d.toString();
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

/**
 * 等这首**真的播起来**（status=playing）。
 * ⚠️ 不能用 downloading 当判据：那个状态在取链之前就置上了，
 *    这时 assert vkey 统计会拿到空数组（本测试第一版就踩了这个坑）。
 */
async function waitPlaying(name, timeout) {
  try {
    return await waitFor(
      async () => {
        const st = await state();
        const c = st.current;
        if (!c || c.name !== name) return null;
        return c.status === 'playing' ? st : null;
      },
      { label: `《${name}》起播`, timeout, interval: 250 }
    );
  } catch {
    return null;
  }
}

async function hardStop() {
  await post('/api/stop', { pin: PIN }).catch(() => {});
  await waitFor(async () => (await state()).current === null, { label: '停止后回到空闲', timeout: 20000 });
}

async function main() {
  console.log('\n===== 回归测试：QQ 版本级会员限制 → 换同歌手可播版本 =====\n');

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
      deviceId: '',
    },
    gdApi: `${SRC}/`,
    // 只留 qq，避免 GD 的 503/冷却把判断搅浑（本测试只关心 QQ 换版）
    searchSources: ['qq'],
    sources: ['qq'],
    searchEnough: 3,
    adminPin: PIN,
    retry: 2,
    volume: 15,
    pollIntervalMs: 400,
    minPlaySec: 0,
    overtimeGraceSec: 5,
    prefetchCount: 0,
    maxTries: 3,
    logLevel: 'info',
  };
  const cfgPath = path.join(RUN_DIR, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  // ---------------------------------------------------------------- 起服务
  console.log('[1/5] 启动 mock（播放引擎 / QQ 接口）…');
  start('engine', 'mock-xiaomi.js', {
    MOCK_PORT: String(MOCK_PORT),
    MOCK_DURATION: '200',
    MOCK_SPEED: '1',
    MINA_ACCOUNT_BASE: 'http://127.0.0.1:' + MOCK_PORT,
    MINA_API_BASE: 'http://127.0.0.1:' + MOCK_PORT,
  });
  start('qq', 'mock-qq.js', { MOCK_QQ_PORT: String(MOCK_QQ_PORT) });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${MOCK_PORT}/pass/serviceLogin?sid=micoapi&_json=true`)).ok, { label: '播放引擎 mock', timeout: 15000 });
  await waitFor(async () => (await fetch(`${QQAPI}/__stats`)).ok, { label: 'QQ mock', timeout: 15000 });
  check('两个 mock 都起来了', true, `engine:${MOCK_PORT} qq:${MOCK_QQ_PORT}`);

  start('app', '../server.js', { JB_CONFIG: cfgPath, JB_PORT: String(APP_PORT), JB_QQ_API: QQAPI, JB_QQ_C_API: QQAPI, MINA_ACCOUNT_BASE: `http://127.0.0.1:${MOCK_PORT}`, MINA_API_BASE: `http://127.0.0.1:${MOCK_PORT}` });
  await waitFor(async () => (await fetch(`${APP}/api/health`)).ok, { label: '点歌台就绪', timeout: 25000 });
  const st0 = await state();
  check('启动后引擎就绪', st0.engineOk === true, `device=${(st0.device || {}).name || '?'}`);

  const set = await post('/api/admin/qq', { pin: PIN, key: QQ_KEY, uin: QQ_UIN, quality: '320k' });
  check('QQ 凭据写入后自测通过', !!(set.test && (set.test.ok === true || set.test.authOk === true)),
    JSON.stringify(set.test || {}).slice(0, 120));

  // ---------------------------------------------------------------- 场景 A：原版本要会员，同歌手另一版免费
  console.log('\n[2/5] ★场景 A：原版本 104003，同歌手另一版本可播 → 必须自动换上');
  await post(`${QQAPI}/__mode`, {
    clear: true,
    songs: [
      { name: '晴天', artist: '周杰伦', mid: 'vipA0', duration: 200 },   // 会员版（会被拒）
      { name: '晴天 (Live)', artist: '周杰伦', mid: 'freeA1', duration: 201 }, // 同歌手另一版（可播）
      { name: '晴天', artist: '某翻唱歌手', mid: 'coverA9', duration: 200 },   // 翻唱（绝不许用）
    ],
    denyMid: ['vipA0'],
  });
  await post(`${QQAPI}/__stats`, { clear: true });

  const sA = await get(`/api/search?q=${encodeURIComponent('晴天')}`);
  const vipA = (sA.results || []).find((r) => r.id === 'vipA0');
  check('搜到目标（会员）版本', !!vipA, vipA ? `《${vipA.name}》- ${vipA.artist} mid=${vipA.id}` : '无');
  if (!vipA) return;

  // 清统计放在 enqueue 前：这样后面数到的全是"起播过程"花的请求
  await post(`${QQAPI}/__stats`, { clear: true });
  await post('/api/enqueue', { song: vipA, requester: '冬瓜' });
  const playedA = await waitPlaying('晴天', 25000);
  check('★ 起播成功（换到了同歌手的另一版本）', !!playedA,
    playedA ? `status=${playedA.current.status}` : '没播 —— 换版没生效');

  const stA = await qqStats();
  check('★ 确实试过同歌手另一版 freeA1', (stA.vkeyMids || []).includes('freeA1'),
    `vkey 请求过的 mid: ${JSON.stringify(stA.vkeyMids)}`);
  check('★★ 翻唱 coverA9 一个请求都没发（绝不换翻唱）', !(stA.vkeyMids || []).includes('coverA9'),
    `vkey 请求过的 mid: ${JSON.stringify(stA.vkeyMids)}`);
  const swapLog = /《晴天》原版本不可播（会员\/付费限制），改用同歌手另一版本《晴天 \(Live\)》/.test(logs.app);
  check('★ 日志明确写出换了哪一版', swapLog,
    (logs.app.match(/《晴天》原版本不可播[^\n]*/g) || ['未找到换版日志']).slice(-1)[0]);

  await hardStop();

  // ---------------------------------------------------------------- 场景 B：只有会员版 + 翻唱 → 必须报"要会员"，不许用翻唱
  console.log('\n[3/5] ★场景 B：只有会员版 + 翻唱 → 必须如实报"要会员"，不许拿翻唱顶');
  await post(`${QQAPI}/__mode`, {
    clear: true,
    songs: [
      { name: '稻香', artist: '周杰伦', mid: 'vipB0', duration: 210 },
      { name: '稻香', artist: '某翻唱歌手', mid: 'coverB9', duration: 210 },
    ],
    denyMid: ['vipB0'],
  });
  await post(`${QQAPI}/__stats`, { clear: true });

  const sB = await get(`/api/search?q=${encodeURIComponent('稻香')}`);
  const vipB = (sB.results || []).find((r) => r.id === 'vipB0');
  check('搜到会员版目标', !!vipB, vipB ? `mid=${vipB.id}` : '无');
  if (vipB) {
    await post(`${QQAPI}/__stats`, { clear: true });
    await post('/api/enqueue', { song: vipB, requester: '冬瓜' });
    // 等它把 maxTries 次试完
    const failed = await waitFor(
      async () => {
        const st = await state();
        const h = (st.history || []).find((x) => x.name === '稻香');
        return h || null;
      },
      { timeout: 45000, interval: 500, label: '稻香 判定失败' }
    ).catch(() => null);
    check('★ 最终判失败并进 history', !!failed, failed ? String(failed.reason || '').slice(0, 90) : '未进 history');

    const reason = String((failed && failed.reason) || '');
    check('★ 报错是人话（提到会员/付费），不是干巴巴的 104003',
      /会员|付费/.test(reason) && !/无可用直链/.test(reason), reason.slice(0, 110));

    const stB = await qqStats();
    check('★★ 翻唱 coverB9 一个请求都没发', !(stB.vkeyMids || []).includes('coverB9'),
      `vkey 请求过的 mid: ${JSON.stringify(stB.vkeyMids)}`);
    // 负缓存判据：换版搜索只发生 1 次（3 轮重试若没负缓存会搜 3 次）。
    // vkey 次数会随 maxTries×音质档位增长，属正常，不作为判据。
    check('★ 负缓存生效：3 轮重试只搜过 1 次换版候选',
      Number(stB.search) <= 1,
      `mock 收到 ${stB.search} 次搜索请求（≤1 = 负缓存起效）`);
  }

  await hardStop();

  // ---------------------------------------------------------------- 场景 C：正常可播的歌不受影响
  console.log('\n[4/5] 场景 C：普通可播的歌，换版逻辑不许插手');
  await post(`${QQAPI}/__mode`, {
    clear: true,
    songs: [{ name: '稻香', artist: '周杰伦', mid: 'okC0', duration: 210 }],
  });
  await post(`${QQAPI}/__stats`, { clear: true });
  const sC = await get(`/api/search?q=${encodeURIComponent('稻香 live')}`);
  const okC = (sC.results || []).find((r) => r.id === 'okC0');
  if (okC) {
    await post(`${QQAPI}/__stats`, { clear: true });
    await post('/api/enqueue', { song: okC, requester: '冬瓜' });
    const playedC = await waitPlaying('稻香', 20000);
    check('★ 正常歌曲照常起播', !!playedC, playedC ? 'ok' : '没播');
    const stC = await qqStats();
    check('★ 只请求了它自己的 mid（没有多余的换版试探）',
      (stC.vkeyMids || []).filter((m) => m !== 'okC0').length === 0,
      `vkey 请求过的 mid: ${JSON.stringify(stC.vkeyMids)}`);
  }
  await hardStop();

  // ---------------------------------------------------------------- 汇总
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n===== 结果：${pass}/${results.length} 通过 =====`);
  if (pass !== results.length) {
    console.log('\n--- 应用日志尾部 ---');
    console.log(logs.app.split('\n').slice(-50).join('\n'));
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
    if (logs.app) console.error('\n--- 应用日志尾部 ---\n' + logs.app.split('\n').slice(-50).join('\n'));
    ok = false;
  })
  .finally(async () => {
    await cleanup();
    process.exit(ok ? 0 : 1);
  });
