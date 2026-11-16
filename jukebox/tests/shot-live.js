'use strict';
/**
 * 截图自检（走 CDP，能注入 localStorage 绕过昵称门禁）
 * ------------------------------------------------------------
 * 用法：node tests/shot-live.js <url> <输出png> [昵称]
 * 目的：线上页面的"真渲染"只有截图能看出来（错位、图标没换、图没加载）。
 * Edge headless 单靠 --screenshot 没法在页面里执行脚本，所以这里用 CDP：
 *   Runtime.evaluate 写入 jb_client_id / jb_nick → reload → Page.captureScreenshot
 * Node 22 自带 WebSocket，不需要任何依赖。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const URL_ = process.argv[2] || 'http://192.168.1.100:58092/';
const OUT = process.argv[3] || path.join(__dirname, '.preview', 'live.png');
const NICK = process.argv[4] || '截图号';
/** 可选：第 5 个参数是选择器 —— 截图前滚到它，并回读它的文字（验证按钮/进度真的渲染了） */
const FOCUS = process.argv[5] || '';
/** 可选：第 6 个参数是要注入的附加 JS（比如写 jb_nb_cfg 打开牛马鼓励器），在 reload 前执行 */
const EXTRA = process.argv[6] || '';
/** 可选：第 7 个参数是页面加载完成后再跑的 JS（比如 jbNb.open() 打开弹窗） */
const AFTER = process.argv[7] || '';
/** 可选：第 8 个参数是诊断表达式，返回值会打印出来（用来看 rect / computed style） */
const EVAL = process.argv[8] || '';
const PORT = 9333;

const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => fs.existsSync(p));
if (!EDGE) { console.error('没找到 Edge'); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = path.join(__dirname, '.preview', 'cdp-profile');
fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(path.dirname(OUT), { recursive: true });

const child = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
  '--no-default-browser-check', `--user-data-dir=${profile}`,
  `--remote-debugging-port=${PORT}`, '--window-size=1440,1200',
  URL_,
], { stdio: 'ignore', detached: false });

(async () => {
  let target = null;
  for (let i = 0; i < 40 && !target; i++) {
    await sleep(300);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    } catch {}
  }
  if (!target) { console.error('连不上 CDP'); child.kill(); process.exit(1); }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res) => {
    id += 1;
    pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
  });

  await send('Runtime.enable');
  await send('Page.enable');
  // 可选：SHOT_W=430 SHOT_H=900 模拟手机宽度（默认用窗口大小）
  const VW = Number(process.env.SHOT_W) || 0;
  const VH = Number(process.env.SHOT_H) || 0;
  // SHOT_DPR=1.25/1.5 模拟浏览器缩放：亚像素抖动在非整数 DPR 下会舍入成整像素，肉眼才看得出来
  const DPR = Number(process.env.SHOT_DPR) || 0;
  if (VW || DPR) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: VW || 1080, height: VH || 720, deviceScaleFactor: DPR || 1, mobile: VW > 0 && VW < 700,
    });
  }
  // 先在服务端把这个昵称占下来（否则页面会判 "昵称不属于你" 又弹门禁），再写本地存储刷新
  const cid = 'shot-' + Math.random().toString(36).slice(2, 10);
  const nick = (NICK + Math.floor(Math.random() * 9000 + 1000)).slice(0, 12);
  try {
    await fetch(new URL('/api/nick/claim', URL_), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: cid, nick }),
    });
  } catch (e) {
    console.error('占名失败（继续尝试截图）：', e.message);
  }
  await send('Runtime.evaluate', {
    expression: `localStorage.setItem('jb_client_id', ${JSON.stringify(cid)});
                 localStorage.setItem('jb_nick', ${JSON.stringify(nick)});
                 ${EXTRA}
                 'ok'`,
  });
  await send('Page.reload', { ignoreCache: false });
  await sleep(4500);

  if (AFTER) {
    try { await send('Runtime.evaluate', { expression: AFTER }); } catch (e) { console.error('AFTER 执行失败：', e.message); }
    await sleep(800);
  }

  if (EVAL) {
    try {
      const r = await send('Runtime.evaluate', { expression: EVAL, returnByValue: true, awaitPromise: true });
      console.log('诊断:', r.result && r.result.result && r.result.result.value);
    } catch (e) { console.error('诊断执行失败：', e.message); }
  }

  if (FOCUS) {
    const r = await send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(FOCUS)});
        if (!el) return 'NOT FOUND';
        el.scrollIntoView({ block: 'center' });
        const note = document.querySelector('#libCoverNote');
        return JSON.stringify({
          text: el.textContent.trim(),
          visible: !!(el.offsetWidth || el.offsetHeight),
          note: note ? note.textContent.trim() : '',
          // 浏览器若拒绝这张光标图，整条声明会失效并回落到 auto —— 用它验真
          cursor: getComputedStyle(el).cursor.slice(0, 44),
        });
      })()`,
      returnByValue: true,
    });
    console.log('元素:', r.result && r.result.result && r.result.result.value);
    await sleep(800);
  }

  // 连拍：SHOT_N=3 SHOT_GAP=2200 每隔 2.2 秒拍一张（第 2 张存 xxx.2.png）
  // 只拍某块：SHOT_CLIP='#queueCard'（配合连拍可做「这块到底有没有在动」的像素比对）
  const CLIP = process.env.SHOT_CLIP || '';
  const N = Math.max(1, Number(process.env.SHOT_N) || 1);
  const GAP = Number(process.env.SHOT_GAP) || 2200;
  let clipRect = null;
  if (CLIP) {
    const r = await send('Runtime.evaluate', {
      expression: `(() => { const e = document.querySelector(${JSON.stringify(CLIP)}); if (!e) return '';
        const b = e.getBoundingClientRect();
        return JSON.stringify({ x: Math.max(0, b.x), y: Math.max(0, b.y), width: b.width, height: Math.min(b.height, innerHeight - b.y) }); })()`,
      returnByValue: true,
    });
    const v = r.result && r.result.result && r.result.result.value;
    if (v) clipRect = JSON.parse(v);
  }
  for (let i = 0; i < N; i++) {
    if (i) await sleep(GAP);
    const params = { format: 'png', captureBeyondViewport: false };
    if (clipRect) params.clip = { ...clipRect, scale: 1 };
    const shot = await send('Page.captureScreenshot', params);
    if (shot.result && shot.result.data) {
      const out = i === 0 ? OUT : OUT.replace(/\.png$/, '') + '.' + (i + 1) + '.png';
      fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
      console.log('已保存', out, (fs.statSync(out).size / 1024).toFixed(0) + 'KB');
    } else {
      console.error('截图失败', JSON.stringify(shot).slice(0, 200));
    }
  }
  ws.close();
  child.kill();
  process.exit(0);
})();
