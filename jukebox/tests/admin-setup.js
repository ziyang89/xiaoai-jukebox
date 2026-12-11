'use strict';
/**
 * 初始管理员口令设置测试
 * ============================================================
 * 背景（2026-12-10 用户报「新装无法进行设置」）：
 *   v2.2.9 重构设置面板时，把「设置管理员口令」的界面连同 `/api/admin/setup`
 *   的调用一起删掉了，只留下「登录 / 验证」。全新安装时没有口令文件，
 *   `/api/admin/verify` 永远 403，用户永远进不了管理员 —— 整台点歌台改不了设置。
 *
 * 本测试锁住三件事：
 *   ① 服务端：未配置时 /api/admin/setup 能创建口令，建完后 status 变 configured
 *   ② 服务端：已配置后不能裸改（必须带 oldPin），verify 只认对口令
 *   ③ 前端：index.html 里确实存在「首次设置」这条路（调用 setup 接口 + 确认输入框），
 *      防止以后重构又把入口删掉而单测全绿
 *
 * 用法：node tests/admin-setup.js
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 25000, interval = 300, label = '条件' } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* 还没起来，继续等 */
    }
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}`);
}

const ROOT = path.resolve(__dirname, '..');
const RUN = path.join(__dirname, '.run-admin');
const DATA = path.join(RUN, 'data');
const MUSIC = path.join(RUN, 'music');
const PORT = 58203;
const APP = `http://127.0.0.1:${PORT}`;

function json(pathname, body, headers) {
  return fetch(APP + pathname, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
}

(async () => {
  console.log('=== 初始管理员口令测试 ===');
  fs.rmSync(RUN, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  fs.mkdirSync(MUSIC, { recursive: true });

  // ---------- ③ 静态检查：前端入口还在 ----------
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  check('前端调用 /api/admin/setup（首次设置入口）', html.includes("'/api/admin/setup'"),
    '若这里失败：重构又把设置入口删了，新装会再次无法设置');
  check('前端有「确认口令」输入框', html.includes('id="adminCardPin2"'));
  check('前端会查 /api/admin/status 判断是否首次使用', html.includes('/api/admin/status'));
  check('未配置时按钮文案是「设置并登录」', html.includes('设置并登录'));

  let proc = null;
  const logs = [];
  try {
    // ---------- ① 服务端：干净实例 ----------
    proc = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      env: { ...process.env, JB_PORT: String(PORT), JB_DATA_DIR: DATA, JB_MUSIC_DIR: MUSIC },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => logs.push(d.toString()));
    proc.stderr.on('data', (d) => logs.push(d.toString()));
    await waitFor(async () => (await fetch(`${APP}/api/health`)).ok, { label: '服务就绪' });

    let r = await json('/api/admin/status');
    check('新装状态：未配置口令', r.body.configured === false && r.body.source === 'none', JSON.stringify(r.body));

    // 未配置时，管理员接口应给出 needSetup 而非常规 403
    r = await json('/api/admin/stop', {});
    check('未配置时管理员接口返回 needSetup', r.status === 403 && r.body.needSetup === true, JSON.stringify(r.body));

    // 太短的口令要拒
    r = await json('/api/admin/setup', { pin: '12' });
    check('口令少于 4 位被拒绝', r.status === 400, JSON.stringify(r.body));

    // 正常设置
    r = await json('/api/admin/setup', { pin: '1234' });
    check('首次设置口令成功', r.status === 200 && r.body.ok === true, JSON.stringify(r.body));

    r = await json('/api/admin/status');
    check('设置后状态：已配置（来源 file）', r.body.configured === true && r.body.source === 'file', JSON.stringify(r.body));
    check('口令写入 admin.json', fs.existsSync(path.join(DATA, 'admin.json')));

    r = await json('/api/admin/verify', { pin: '1234' });
    check('用刚设的口令可以验证通过', r.status === 200 && r.body.ok === true, JSON.stringify(r.body));

    r = await json('/api/admin/verify', { pin: '9999' });
    check('错口令验证失败', r.status === 403, JSON.stringify(r.body));

    // ---------- ② 已配置后不能裸改 ----------
    r = await json('/api/admin/setup', { pin: '5678' });
    check('已配置后不带原口令改密码被拒', r.status === 403, JSON.stringify(r.body));

    r = await json('/api/admin/verify', { pin: '5678' });
    check('被拒的改密没有生效', r.status === 403, JSON.stringify(r.body));

    r = await json('/api/admin/setup', { pin: '5678', oldPin: '1234' });
    check('带正确原口令可以改密', r.status === 200, JSON.stringify(r.body));

    r = await json('/api/admin/verify', { pin: '5678' });
    check('改密后新口令生效', r.status === 200, JSON.stringify(r.body));

    // 带口令的管理动作应真的放行（证明 adminPin 不只是摆设）
    r = await json('/api/admin/stop', { pin: '5678' });
    check('带口令的管理动作可执行', r.status === 200, JSON.stringify(r.body));
  } catch (e) {
    check('测试执行异常', false, e.message);
    if (logs.length) console.log('--- 服务日志 ---\n' + logs.join('').slice(-1200));
  } finally {
    if (proc && !proc.exitCode) proc.kill();
    await sleep(300);
  }

  const failed = results.filter((x) => !x.ok);
  console.log(`\n=== ${results.length - failed.length}/${results.length} 项通过 ===`);
  if (failed.length) {
    for (const f of failed) console.log(`  ❌ ${f.name}${f.detail ? ' — ' + f.detail : ''}`);
    process.exit(1);
  }
})();
