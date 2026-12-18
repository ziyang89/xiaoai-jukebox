'use strict';
/**
 * 回归测试：小爱语音「停止播放」后不得被点歌台又续上
 * ------------------------------------------------------------
 * 现场（2026-12-18 用户报）：点歌台控制音箱时，对小爱说「停止播放」，
 * 音箱停了；过一会儿音乐又自己响了 —— 点歌台把「外部停播」当成卡顿/播完：
 *   · 连续 idle 触发 maybeRecoverStalled → 从 0 重推同一首
 *   · 或等到 expectedEnd 超时兜底 → 切下一首 / 随机电台接上
 *
 * 修法：tick() 在 decideEnd/maybeRecoverStalled 之前先认账 ——
 *   真播过（sawProgress）+ 连续 EXTERNAL_STOP_POLLS 轮 not playing + 离曲尾还远
 *   → 按「有人按了停止」处理（stopPlayback），不再和音箱抢控制权。
 *
 * 用法：node tests/voice-stop.js
 */
const fs = require('fs');
const path = require('path');
const { decideEnd } = require('../server.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}

console.log('\n[1] decideEnd：notPlayingCount 连续计数');
{
  let obs = null;
  const feed = (playing, pos, dur, t) => {
    const v = decideEnd(
      { playing, position: pos, duration: dur, volume: 0 },
      { obs, elapsedMs: t * 1000, measuredSec: 200, minPlayMs: 0 }
    );
    obs = v.obs;
    return v;
  };
  // 先正常播放几轮（模拟 L17A：pos/dur 恒 0，由外层挂钟注入；这里只喂原始 0/0）
  for (let i = 1; i <= 4; i++) feed(true, 0, 0, i * 2);
  check('播放中 → notPlayingCount = 0', obs.notPlayingCount === 0, `got ${obs.notPlayingCount}`);

  // 中途闪一下 idle（假 idle 一跳），下一轮恢复 → 计数归零
  feed(false, 0, 0, 10);
  check('闪一次 idle → notPlayingCount = 1', obs.notPlayingCount === 1, `got ${obs.notPlayingCount}`);
  feed(true, 0, 0, 12);
  check('恢复 playing → notPlayingCount 归零', obs.notPlayingCount === 0, `got ${obs.notPlayingCount}`);

  // 语音停止：连续 6 轮非 playing
  for (let i = 1; i <= 6; i++) feed(false, 0, 0, 14 + i * 2);
  check('连续 6 轮非 playing → notPlayingCount = 6（达到阈值 5）', obs.notPlayingCount === 6, `got ${obs.notPlayingCount}`);

  // 带残留 position/duration（不是全零）也要照样计数 —— 否则旧的 idleCount 判据抓不到
  let obs2 = null;
  for (let i = 1; i <= 4; i++) {
    const v = decideEnd(
      { playing: false, position: 60, duration: 200, volume: 0 },
      { obs: obs2, elapsedMs: (70 + i * 2) * 1000, measuredSec: 200, minPlayMs: 0 }
    );
    obs2 = v.obs;
  }
  check('残留 position 非零时 notPlayingCount 仍累加', obs2.notPlayingCount === 4, `got ${obs2.notPlayingCount}`);
}

console.log('\n[2] 源码结构与顺序断言');
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const iTick = src.indexOf('async function tick()');
const iTickEnd = src.indexOf('async function maybeRecoverStalled') > iTick ? src.indexOf('async function maybeRecoverStalled') : iTick + 40000;
const tickBody = src.slice(iTick, iTickEnd);
const iStop = tickBody.indexOf('检测到小爱音箱被外部停止');
const iEnded = tickBody.indexOf('if (verdict.ended)');
const iFrozenFallback = tickBody.indexOf('verdict.obs.frozenCount === 3 && (await tryFallbackToTranscoded');

check('tick() 里已加入外部停播检测', iStop > 0, `pos=${iStop}`);
check('检测在 verdict.ended 之前执行', iStop > 0 && iEnded > iStop, `stop=${iStop} ended=${iEnded}`);
check('检测在降级转码重推之前执行', iStop > 0 && iFrozenFallback > iStop, `stop=${iStop} fallback=${iFrozenFallback}`);
check('检测使用 stopPlayback（按停止处理，清队列 + 按住电台）', /检测到小爱音箱被外部停止[\s\S]{0,900}?await stopPlayback\(/.test(src));
check('条件是 not st.playing + sawProgress + notPlayingCount >= EXTERNAL_STOP_POLLS',
  /!st\.playing\s*&&\s*verdict\.obs\.sawProgress\s*&&\s*\(verdict\.obs\.notPlayingCount \|\| 0\) >= EXTERNAL_STOP_POLLS/.test(src));
check('阈值 EXTERNAL_STOP_POLLS 存在且在 5 轮左右',
  /const EXTERNAL_STOP_POLLS = 5;/.test(src));
check('EXTERNAL_STOP_POLLS 小于 stallIdlePolls（不会被 24s 重推抢先）',
  Number((src.match(/const EXTERNAL_STOP_POLLS = (\d+);/) || [])[1]) < Number((src.match(/stallIdlePolls: (\d+)/) || [])[1]));
check('曲尾保护：离时长不足 EXTERNAL_STOP_TAIL_SEC 时不算外部停播',
  /stopElapsedSec < stopTotalSec - EXTERNAL_STOP_TAIL_SEC/.test(src));
check('外部停播不重推：命中后直接 return', /await stopPlayback\('小爱音箱被语音停止'[\s\S]{0,200}?return;/.test(src));
check('decideEnd 维护 notPlayingCount', /notPlayingCount: st\.playing === true \? 0 : \(prev\.notPlayingCount \|\| 0\) \+ 1/.test(src));

const fails = results.filter((r) => !r.ok);
console.log(`\n结果：${results.length - fails.length}/${results.length} 通过`);
if (fails.length) {
  fails.forEach((f) => console.log(`  ❌ ${f.name} ${f.detail}`));
  process.exit(1);
}
