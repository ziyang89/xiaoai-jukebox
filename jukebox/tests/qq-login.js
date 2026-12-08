'use strict';
/**
 * 回归测试：QQ 扫码登录（`qm_keyst` 续期）
 * ------------------------------------------------------------
 * 为什么必须有这个东西：`qm_keyst` **约 24 小时失效**，而它失效后的表现极具欺骗性 ——
 *   · 免费歌照样能搜、能取链、能播（vkey 对免费歌不校验身份）
 *   · 会员歌一律 `result=104003`（purl 为空）
 * 用户看到的就是「我有会员，为什么会员歌还是下不了」。
 *
 * 2026-10-29 线上实测确认过这条链路：`/api/diag/qq` 里 `account.code=1000`（未登录）、
 * `bodyOnly` 与 `withCookie` 两种取链方式都是 104003 —— 即**不是权益问题，是 key 没了**。
 *
 * 核心事实（2026-10-23 真机验证）：**`qm_keyst` 就是 `p_skey`**，
 * 所以走标准 QQ 网页扫码就够了，不必逆向 QQ 音乐的登录协议。
 *
 * 本测试锁定：
 *   A. 口令门禁（没设口令 / 口令错都进不去）
 *   B. 二维码是合法 PNG dataURL，id 32 位，会话 5 分钟有效
 *   C. ptqrtoken = hash33(qrsig)（由 mock 用**独立实现**校验，算错会被记 badToken）
 *   D. 66 未扫 → 67 已扫 → 0 成功的状态机
 *   E. 成功后 p_skey 落盘、uin 去 `o` 前缀与前导 0、会话用完即弃
 *   F. **拿不到 p_skey 时绝不冲掉旧凭据**（否则一次网络抖动就把能用的 key 弄没了）
 *   G. 二维码不是 PNG（被风控回 HTML）→ 502，且提示说得清
 *
 * 用法：node tests/qq-login.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const NODE = process.execPath;
const APP_PORT = 58181;
const MOCK_PORT = 58182; // 播放引擎
const MOCK_QQ_PORT = 58183;
const RUN_DIR = path.join(__dirname, '.run-qq-login');

const PIN = '2468';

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
  throw new Error(`${label} 超时${last ? '：' + last.message : ''}`);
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
    const e = new Error(d.error || d.state || `HTTP ${r.status}`);
    e.status = r.status;
    e.body = d;
    throw e;
  }
  return d;
};
const post = (url, body, headers) =>
  j(url.startsWith('http') ? url : `${APP}${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: JSON.stringify(body || {}),
  });
const get = (p, headers) => j(`${APP}${p}`, { headers: headers || {} });
/** 容错版 POST：接口不存在（老版本 404）时返回 {err} 而不是直接中断 */
async function tryPost(p, body) {
  try {
    return { d: await post(p, body) };
  } catch (e) {
    return { err: e };
  }
}
const setQr = (b) => post(`${QQAPI}/__qr`, b);

const procs = {};
function start(name, file, env) {
  const p = spawn(NODE, [path.join(__dirname, file)], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', () => {});
  p.stderr.on('data', () => {});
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
  await sleep(400);
}

const cfgFile = () => path.join(RUN_DIR, 'data', 'runtime-config.json');
function readCfg() {
  try {
    return JSON.parse(fs.readFileSync(cfgFile(), 'utf8'));
  } catch {
    return {};
  }
}

async function main() {
  console.log('\n===== 回归测试：QQ 扫码登录 =====\n');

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
    searchSources: ['qq'],
    sources: ['qq'],
    searchEnough: 3,
    adminPin: PIN,
    retry: 2,
    volume: 15,
    pollIntervalMs: 400,
    minPlaySec: 0,
    maxTries: 3,
    logLevel: 'info',
  };
  const cfgPath = path.join(RUN_DIR, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  console.log('[1/7] 启动 mock（播放引擎 / QQ 接口 + 扫码链路）…');
  start('engine', 'mock-xiaomi.js', {
    MOCK_PORT: String(MOCK_PORT),
    MOCK_DURATION: '200',
    MOCK_SPEED: '1',
    MINA_ACCOUNT_BASE: 'http://127.0.0.1:' + MOCK_PORT,
    MINA_API_BASE: 'http://127.0.0.1:' + MOCK_PORT,
  });
  start('qq', 'mock-qq.js', { MOCK_QQ_PORT: String(MOCK_QQ_PORT) });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${MOCK_PORT}/pass/serviceLogin?sid=micoapi&_json=true`)).ok, { label: '引擎 mock' });
  await waitFor(async () => (await fetch(`${QQAPI}/__stats`)).ok, { label: 'QQ mock' });
  check('两个 mock 都起来了', true, `engine:${MOCK_PORT} qq:${MOCK_QQ_PORT}`);

  start('app', '../server.js', {
    JB_CONFIG: cfgPath,
    JB_PORT: String(APP_PORT),
    JB_QQ_API: QQAPI,
    JB_QQ_C_API: QQAPI,
    // 扫码链路整体指到 mock 上
    JB_QQ_LOGIN_BASE: QQAPI,
    MINA_ACCOUNT_BASE: `http://127.0.0.1:${MOCK_PORT}`,
    MINA_API_BASE: `http://127.0.0.1:${MOCK_PORT}`,
  });
  await waitFor(async () => (await fetch(`${APP}/api/health`)).ok, { label: '点歌台就绪', timeout: 25000 });
  check('启动后引擎就绪', (await get('/api/state')).engineOk === true);

  // ---------------------------------------------------------------- A. 门禁
  console.log('\n[2/7] A. 口令门禁');
  let noPin = null;
  try {
    await post('/api/admin/qq/qr', {});
  } catch (e) {
    noPin = e;
  }
  check('不给口令 → 403', !!noPin && noPin.status === 403, noPin ? `HTTP ${noPin.status}` : '没被拦住');

  let badPin = null;
  try {
    await post('/api/admin/qq/qr', { pin: '0000' });
  } catch (e) {
    badPin = e;
  }
  check('口令错 → 403', !!badPin && badPin.status === 403, badPin ? `HTTP ${badPin.status}` : '没被拦住');

  // ---------------------------------------------------------------- B. 出二维码
  console.log('\n[3/7] B. 生成二维码');
  await post(`${QQAPI}/__stats`, { clear: true });
  const qrR = await tryPost('/api/admin/qq/qr', { pin: PIN });
  check('★★ /api/admin/qq/qr 接口存在', !qrR.err, qrR.err ? `接口报错：HTTP ${qrR.err.status}` : '200');
  const qr = qrR.d || { image: '', id: '' };
  check('★ 返回 dataURL 二维码', /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(qr.image || ''),
    `长度 ${(qr.image || '').length}`);
  const pngBuf = Buffer.from(String(qr.image || '').split(',')[1] || '', 'base64');
  check('★ 真的是 PNG（magic + ≥200 字节）',
    pngBuf.length >= 200 && pngBuf[0] === 0x89 && pngBuf.slice(1, 4).toString('latin1') === 'PNG',
    `${pngBuf.length} 字节`);
  check('会话 id 是 32 位 hex', /^[0-9a-f]{32}$/.test(qr.id || ''), String(qr.id || ''));
  check('声明 5 分钟有效', qr.expiresInSec === 300, String(qr.expiresInSec));

  const st1 = await j(`${QQAPI}/__stats`);
  check('mock 收到了 ptqrshow', st1.qrShows === 1, `qrShows=${st1.qrShows}`);

  // ---------------------------------------------------------------- C. 状态机
  console.log('\n[4/7] C. 扫码状态机 66 → 67 → 0');
  let badId = null;
  try {
    await get('/api/admin/qq/qr/poll', { 'x-admin-pin': PIN });
  } catch (e) {
    badId = e;
  }
  check('poll 不带 id → 400', !!badId && badId.status === 400, badId ? `HTTP ${badId.status}` : '没报错');

  const ghost = await get('/api/admin/qq/qr/poll?id=deadbeefdeadbeefdeadbeefdeadbeef', {
    'x-admin-pin': PIN,
  });
  check('★ 不存在的会话 → state=error（不抛 500）', ghost.state === 'error', String(ghost.error || '').slice(0, 40));

  await setQr({ state: 'waiting' });
  const p1 = await get(`/api/admin/qq/qr/poll?id=${qr.id}`, { 'x-admin-pin': PIN });
  check('★ 未扫码 → waiting（ptuiCB 66）', p1.state === 'waiting', JSON.stringify(p1).slice(0, 60));

  await setQr({ state: 'scanned' });
  const p2 = await get(`/api/admin/qq/qr/poll?id=${qr.id}`, { 'x-admin-pin': PIN });
  check('★ 已扫码待确认 → scanned（ptuiCB 67）', p2.state === 'scanned', JSON.stringify(p2).slice(0, 60));

  const st2 = await j(`${QQAPI}/__stats`);
  check('★★ ptqrtoken 算对了（mock 用独立 hash33 校验，badToken=0）', st2.badToken === 0,
    `badToken=${st2.badToken}`);

  // ---------------------------------------------------------------- D. 成功
  console.log('\n[5/7] D. 确认登录 → 落盘');
  await setQr({ state: 'ok' });
  const p3 = await get(`/api/admin/qq/qr/poll?id=${qr.id}`, { 'x-admin-pin': PIN });
  check('★ 确认后 state=ok', p3.state === 'ok', JSON.stringify(p3).slice(0, 80));
  check('★ 顺手跑了自测（把"key 有效但没权益"也区分出来）', !!p3.test, JSON.stringify(p3.test || {}).slice(0, 80));
  // ⚠️ 自测用的是免费歌（vkey 不校验身份），它过 ≠ key 能用。
  //    真机上就踩过：扫码拿到 p_skey，但 QQ 音乐三种带法全判未登录。
  check('★★ 扫码成功后 QQ 认这把 key（accountLoggedIn）', p3.accountLoggedIn === true,
    p3.accountLoggedIn === true ? '已登录' : 'QQ 不认这把 key —— 前端会如实告警而不是假成功');

  const saved = readCfg();
  check('★★ p_skey 写进了运行期配置', String(saved?.qq?.key || '') === 'Q_H_L_MOCK_P_SKEY_abcdef0123456789',
    `key=${String(saved?.qq?.key || '').slice(0, 12)}…`);
  check('★★ uin 去掉了 o 前缀和前导 0', String(saved?.qq?.uin || '') === '732064274', `uin=${saved?.qq?.uin}`);

  const stAfter = await get('/api/state');
  check('新凭据立刻生效（不用重启）', stAfter.qq && stAfter.qq.configured === true, JSON.stringify(stAfter.qq || {}).slice(0, 60));
  check('响应里不带明文 key', !JSON.stringify(stAfter).includes('Q_H_L_MOCK_P_SKEY'), '已脱敏');

  const again = await get(`/api/admin/qq/qr/poll?id=${qr.id}`, { 'x-admin-pin': PIN });
  check('★ 会话用完即弃（同一个 id 不能再轮询）', again.state === 'error', String(again.error || '').slice(0, 40));

  // ---------------------------------------------------------------- E. 过期
  console.log('\n[6/7] E. 二维码过期 + 拿不到 p_skey 时不许冲掉旧凭据');
  const qr2 = (await tryPost('/api/admin/qq/qr', { pin: PIN })).d || { id: '' };
  await setQr({ state: 'expired' });
  const p4 = await get(`/api/admin/qq/qr/poll?id=${qr2.id}`, { 'x-admin-pin': PIN });
  check('★ 过期 → state=expired', p4.state === 'expired', JSON.stringify(p4).slice(0, 50));

  const keyBefore = String(readCfg()?.qq?.key || '');
  const qr3 = (await tryPost('/api/admin/qq/qr', { pin: PIN })).d || { id: '' };
  await setQr({ state: 'ok', noPskey: true });
  const p5 = await get(`/api/admin/qq/qr/poll?id=${qr3.id}`, { 'x-admin-pin': PIN });
  check('★★ 扫成功但没换到 p_skey → 报错而不是当成功', p5.state === 'error' && /p_skey/.test(String(p5.error || '')),
    String(p5.error || '').slice(0, 50));
  check('★★ 此时旧凭据保持不变（不能因为一次异常就把能用的 key 弄没）',
    String(readCfg()?.qq?.key || '') === keyBefore, '旧 key 仍在');

  // ---------------------------------------------------------------- F. 非 PNG
  console.log('\n[7/7] F. 上游回 HTML 错误页（被风控）→ 502 且提示清楚');
  await setQr({ notPng: true });
  let notPng = null;
  try {
    await post('/api/admin/qq/qr', { pin: PIN });
  } catch (e) {
    notPng = e;
  }
  check('★ 非 PNG → 502', !!notPng && notPng.status === 502, notPng ? `HTTP ${notPng.status}` : '没报错');
  check('★ 错误信息说清"不是有效 PNG"', /PNG/.test(String(notPng && notPng.message)), String(notPng && notPng.message).slice(0, 60));
  await setQr({ clear: true });

  // ---------------------------------------------------------------- G. 诊断字段
  const st = await get('/api/state');
  const q = st.qq || {};
  check('★ state.qq.qrLogin=true（部署正指纹）', q.qrLogin === true, String(q.qrLogin));
  check('★ state.qq.keyAgeHours 有值（前端据此提示重新扫码）',
    typeof q.keyAgeHours === 'number' && q.keyAgeHours >= 0, String(q.keyAgeHours));
  check('刚写入的 key 不算过期', q.keyStale === false, String(q.keyStale));

  // ---------------------------------------------------------------- 汇总
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n===== 结果：${pass}/${results.length} 通过 =====`);
  for (const b of results.filter((r) => !r.ok)) console.log(`  ❌ ${b.name} — ${b.detail}`);
  return pass === results.length;
}

main()
  .then(async (ok) => {
    await cleanup();
    process.exit(ok ? 0 : 1);
  })
  .catch(async (e) => {
    console.error('\n测试异常：', e);
    await cleanup();
    process.exit(1);
  });
