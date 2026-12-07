'use strict';
/**
 * 回归：QQ 返回 code:0 + 空列表（温柔限流）时，不能当成「没这首歌」直接返回空。
 *
 * 这里只做源码断言：server.js 不导出 CONFIG，离线 require 起不来配置，而真起一个实例
 * 又会连真实音箱 / QQ，不适合当单测。真实行为看线上 /api/diag/log 里的
 * 「签名通道两次空列表，改走免签名接口」。
 *
 * 跑法：node tests/search-empty-retry.js
 */
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const big = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const mob = fs.readFileSync(path.join(__dirname, '../public/m.html'), 'utf8');

let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass += 1; console.log('  ok:', name); }
  else { fail += 1; console.log('  FAIL:', name); }
}

// ---- 后端：先重问，再换域名兜底 ----
ok('空列表读取改成了可覆盖的 let', src.includes('let list = json?.req_1?.data?.body?.song?.list || [];'));
ok('空列表会 650ms 重问一次', src.includes('if (!list.length) {') && src.includes('await sleep(650)'));
ok('重问仍空才落到免签名通道', src.includes('签名通道两次空列表，改走免签名接口'));
ok('风控窗口内不换域名猛撞', src.includes('if (QQG.blockedUntil > Date.now()) throw signedErr;'));
ok('/api/search 带 retryable 标记', src.includes('retryable: !online.length && liveSrcs.length > 0'));
ok('warning 不再误导成 qm_keyst 失效', !src.includes('qm_keyst 需要重填'));

// ---- 前端：别把限流说成「没搜到」，给一次自动补搜 ----
ok('大屏空结果显示后端 warning', big.includes('w ? esc(w) :') && big.includes('btnRetry'));
ok('大屏限流时 8 秒后自动补搜一次', big.includes('meta.retryable') && big.includes('8000'));
ok('手机端空结果显示后端 warning', mob.includes('var w = d.warning'));
ok('手机端限流时 8 秒后自动补搜一次', mob.includes('d.retryable') && mob.includes('8000'));

console.log('RESULT', pass, 'passed /', fail, 'failed');
process.exit(fail ? 1 : 0);
