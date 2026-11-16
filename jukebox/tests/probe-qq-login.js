#!/usr/bin/env node
'use strict';
/**
 * 真机探测：QQ 扫码登录能不能用（只出二维码，**扫码这一步要人来做**）。
 *
 * 它验证的是"上游链路通不通"：
 *   ① `ptqrshow` 是否还接受 `u1=graph.qq.com/oauth2.0/login_jump`（这个参数有白名单，传 y.qq.com 会 403）
 *   ② 回来的东西是不是真的 PNG（被风控时会 200 + HTML 错误页）
 *   ③ `ptqrlogin` 的响应能不能解析成 ptuiCB
 *
 * 用法：
 *   node tests/probe-qq-login.js            # 只生成二维码，验链路
 *   node tests/probe-qq-login.js --wait 60  # 生成后轮询 60 秒（期间用手机扫，就能走完整流程）
 *
 * 注意：**不写任何凭据**。真要换 key 请用页面上的「📱 扫码登录」（那里有口令门禁）。
 */
const path = require('path');
const os = require('os');
const fs = require('fs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-qr-'));
process.env.JB_CONFIG = path.join(TMP, 'cfg.json');
process.env.JB_DATA = TMP;
process.env.JB_LOG_LEVEL = 'error';

const { qqLoginStart, qqLoginPoll } = require('../server.js');

const WAIT = (() => {
  const i = process.argv.indexOf('--wait');
  return i >= 0 ? Math.max(0, Number(process.argv[i + 1]) || 0) : 0;
})();

(async () => {
  console.log('=== ① 生成二维码（真实 ptqrshow）===');
  const t0 = Date.now();
  let r;
  try {
    r = await qqLoginStart();
  } catch (e) {
    console.log(`❌ 失败：${e.message}`);
    console.log('   · 403 / 没回 qrsig → u1 白名单变了，检查是不是又只放行 login_jump');
    console.log('   · 不是 PNG       → 被风控了，换网络/稍后再试');
    process.exit(1);
  }
  const b64 = String(r.image).split(',')[1] || '';
  const buf = Buffer.from(b64, 'base64');
  console.log(`✅ ${Date.now() - t0}ms  会话 ${r.id}`);
  console.log(`   二维码 ${buf.length} 字节，magic=${buf.slice(0, 4).toString('latin1') === '\x89PNG' ? 'PNG' : '非 PNG'}`);
  const png = path.join(__dirname, '..', '_qr-probe.png');
  fs.writeFileSync(png, buf);
  console.log(`   已保存：${png}（可以打开看一眼）`);

  if (!WAIT) {
    console.log('\n只想验链路，不轮询。要完整走一遍扫码：加 --wait 60 然后用手机扫。');
    fs.rmSync(TMP, { recursive: true, force: true });
    return;
  }

  console.log(`\n=== ② 轮询 ${WAIT} 秒（现在用手机 QQ 扫码并确认）===`);
  let last = '';
  const endAt = Date.now() + WAIT * 1000;
  while (Date.now() < endAt) {
    let s;
    try {
      s = await qqLoginPoll(r.id);
    } catch (e) {
      console.log(`   轮询出错：${e.message}`);
      await new Promise((res) => setTimeout(res, 2000));
      continue;
    }
    if (s.state !== last) {
      console.log(`   [${new Date().toISOString().slice(11, 19)}] ${s.state}${s.msg ? ' — ' + s.msg : ''}`);
      last = s.state;
    }
    if (s.state === 'ok') {
      console.log(`\n✅ 扫码成功！uin=${s.uin}`);
      console.log(`   自测：${JSON.stringify(s.test || {}).slice(0, 160)}`);
      console.log('   ⚠️ 本脚本不写凭据（写完就落盘了）；要换 key 请用页面上的「📱 扫码登录」');
      fs.rmSync(TMP, { recursive: true, force: true });
      return;
    }
    if (s.state === 'expired' || s.state === 'error') break;
    await new Promise((res) => setTimeout(res, 2000));
  }
  console.log('\n没走完（超时/过期/出错）。');
  fs.rmSync(TMP, { recursive: true, force: true });
})().catch((e) => {
  console.error('探测异常：', e);
  process.exit(1);
});
