'use strict';
/**
 * 回归测试：状态盲区不得触发「从 0 重推」
 * ------------------------------------------------------------
 * 现场（2026-11-16）：L17A 把整首歌一次性拉完就关连接，
 * /player/status 又恰好全零 → 老规则「idle 攒够 + 没有活流」判停滞 → playUrl 从 0 重放。
 * 《我们的爱》287s 播到 232s 被拉回 0，4 分钟后又来一次，最后超时切歌。
 *
 * 锁死两件事：
 *   ① 已推比例 >= 50% 时绝不重推（音频早已完整到音箱，关连接只是收尾）
 *   ② 这条守卫必须排在 stuckRetries 自增之前，否则额度被白白吃掉
 *
 * 用法：node tests/stall-blind-guard.js
 */
const fs = require('fs');
const path = require('path');
const { pullDeliveredRatio } = require('../server.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}

console.log('\n[1] 推流比例计算');
check('空记录 → 0', pullDeliveredRatio(null) === 0);
check('128B 尾部探测 → 0', pullDeliveredRatio({ contentLength: 128, bytesSent: 128 }) === 0);
check('小文件(<100KB)不算 → 0', pullDeliveredRatio({ contentLength: 90000, bytesSent: 90000 }) === 0);
check('一个字节都没发 → 0', pullDeliveredRatio({ contentLength: 1000000, bytesSent: 0 }) === 0);
check('发了一半 → 0.5', pullDeliveredRatio({ contentLength: 1000000, bytesSent: 500000 }) === 0.5);
check('发满 → 1', pullDeliveredRatio({ contentLength: 9545595, bytesSent: 9545595 }) === 1);
check('超出不越界 → 1', pullDeliveredRatio({ contentLength: 1000000, bytesSent: 1200000 }) === 1);
check('现场实录 5701632/9128227 ≈ 62%', Math.abs(pullDeliveredRatio({ contentLength: 9128227, bytesSent: 5701632 }) - 0.6247) < 0.001);

console.log('\n[2] 源码结构断言');
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const iRecover = src.indexOf('async function maybeRecoverStalled');
const iStart = src.indexOf('async function startPlaying');
const body = iRecover >= 0 && iStart > iRecover ? src.slice(iRecover, iStart) : '';

check('maybeRecoverStalled 已定位', body.length > 500);
check('函数内有 lastAudioPullFor(cur.streamKey)', body.includes('lastAudioPullFor(cur.streamKey)'));
check('门槛是 50%', body.includes('if (delivered >= 0.5)'));
check('比例用纯函数计算', body.includes('pullDeliveredRatio(pull)'));

const iLive = body.indexOf('hasLiveAudioStream(cur.streamKey)');
const iBlind = body.indexOf('lastAudioPullFor(cur.streamKey)');
const iRetry = body.indexOf('cur.stuckRetries = (cur.stuckRetries || 0) + 1;');
check('守卫排在「活流检查」之后', iLive >= 0 && iBlind > iLive, `live=${iLive} blind=${iBlind}`);
check('守卫排在「消耗重试额度」之前', iRetry > 0 && iBlind < iRetry, `blind=${iBlind} retry=${iRetry}`);
check('盲区分支直接 return false（不重推）', /if \(delivered >= 0\.5\)[\s\S]{0,600}?return false;/.test(body));
check('日志写明「判为状态盲区」', body.includes('判为状态盲区，不重推，等挂钟判尾'));

const fails = results.filter((r) => !r.ok);
console.log(`\n结果：${results.length - fails.length}/${results.length} 通过`);
if (fails.length) {
  fails.forEach((f) => console.log(`  ❌ ${f.name} ${f.detail}`));
  process.exit(1);
}
