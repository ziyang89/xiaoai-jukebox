/**
 * 2026-11-12 播放状态机「收敛」回归测试。
 * 把历次提前切歌的现场钉死在测试里，跑法：node tests/converge-track.js
 *
 * 背景：11-12 当天 4 次「流已停止（连续 idle）」判尾有 3 次误切
 * （处处吻 200/112、奔跑 194/53、谪仙 179/142）。根因是推流瞬间引擎返回
 * 上一首残留进度，把 progPos 顶到 85% 以上；本轮删掉该判尾分支，并把
 * 展示层已有的挂钟校准搬到判定层。
 */
const fs = require('fs');
const path = require('path');
const { decideEnd } = require('../server.js');

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('  ✅ ' + name); }
  else { fail += 1; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ❌ ' + name + (detail ? '  · ' + detail : '')); }
}
const base = { measuredSec: 194, minPlayMs: 12000, leadSec: 8 };
function rd(st, obs, elapsedMs) {
  return decideEnd(st, Object.assign({ obs, elapsedMs }, base));
}
const freshObs = () => ({
  lastPos: null, sawProgress: false, frozenCount: 0, idleCount: 0,
  progPos: 0, polls: 0, lastAdvanceMs: 0,
});

console.log('\n--- ① 推流瞬间吃到上一首 220s 残留（奔跑 194s 的现场） ---');
{
  let obs = freshObs();
  for (const pos of [220, 221, 222]) {
    // elapsed=54s 已过 minPlaySec，若没有归属校验，B1/B2/B5 都有机会被顶满
    const v = rd({ playing: false, position: pos, duration: 225 }, obs, 54000);
    obs = v.obs;
    check('残留 ' + pos + 's 被判为不可信', v.untrusted === true && !v.ended, JSON.stringify(v.reason));
  }
  check('progPos 没被残留值顶起来', (obs.progPos || 0) < 5, 'progPos=' + obs.progPos);
  check('sawProgress 没被骗成 true', obs.sawProgress === false, 'sawProgress=' + obs.sawProgress);
  // 随后 3 次全零 idle：过去就是在这里被判「流已停止」切歌
  for (let i = 0; i < 3; i += 1) {
    const v = rd({ playing: false, position: 0, duration: 0 }, obs, 54000 + (i + 1) * 2000);
    obs = v.obs;
    check('第 ' + (i + 1) + ' 次 idle 不切歌', !v.ended, v.reason);
  }
  check('idleCount 仍留给重推自愈', obs.idleCount >= 3, 'idleCount=' + obs.idleCount);
  const v = rd({ playing: true, position: 15, duration: 194 }, obs, 62000);
  check('切回真实读数后立刻采信', v.obs.sawProgress === true && !v.ended, 'pos=' + v.pos);
}

console.log('\n--- ② 没有残留、纯中段连续 idle 也不该判播完 ---');
{
  let obs = Object.assign(freshObs(), {
    lastPos: 50, sawProgress: true, progPos: 50, polls: 25, lastAdvanceMs: 50000,
  });
  for (let i = 0; i < 4; i += 1) {
    const v = rd({ playing: false, position: 0, duration: 0 }, obs, 54000 + i * 2000);
    obs = v.obs;
    check('中段 idle #' + (i + 1) + ' 不切歌', !v.ended, v.reason);
  }
  check('只有 expectedEnd / 重推能接手', obs.idleCount >= 3, 'idleCount=' + obs.idleCount);
}

console.log('\n--- ③ 正常播完仍要按进度到尾部切歌（31 次零失误的路径不能动） ---');
{
  const obs = Object.assign(freshObs(), {
    lastPos: 190, sawProgress: true, progPos: 190, polls: 96, lastAdvanceMs: 190000,
  });
  const v = rd({ playing: false, position: 193, duration: 194 }, obs, 194000);
  check('进度到尾部 → 切歌', v.ended && /进度到/.test(v.reason), v.reason);
  check('挂钟门禁没误拦尾部真值', v.untrusted !== true, 'untrusted=' + v.untrusted);
  const v2 = rd({ playing: false, position: 194, duration: 194 }, obs, 195000);
  check('超出实测时长的真值也不误拦', !v2.untrusted && v2.ended, v2.reason);
}

console.log('\n--- ④ 结构断言：坏规则物理删除、状态清理到位 ---');
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  check('B5「连续 idle 判尾」已删除', !/reasons\.push\('流已停止（连续 idle）'\)/.test(src));
  check('confirmIdleEnd 判尾复核已删除', !/confirmIdleEnd\(/.test(src));
  check('判定层有挂钟归属校验', /pos > elapsed \/ 1000 \+ lead/.test(src) && /leadSec: CONFIG\.statusLeadSec/.test(src));
  check('skip() 当场清全局状态', /resetPlaybackObservation\(\); \/\/ 2026-11-12：切歌当场清/.test(src));
  check('minaGuard 跨曲污染已清', /minaGuard\.lastGoodPos = 0;/.test(src) && /minaGuard\.graceUntil = 0;/.test(src));
  check('expectedEnd 由单点函数计算', (src.match(/state\.expectedEnd = expectedEndFor\(/g) || []).length === 2);
  check('补回读数不触发激进 frozen 阈值', /st\.playing === true && !st\.minaRecovered \? 4 : 20/.test(src));
  check('probeMina 不再有 force 分支', !/probeMina\(force/.test(src));
}

console.log('\n结果：' + pass + '/' + (pass + fail) + ' 通过，' + fail + ' 失败');
if (fail) {
  console.log('失败项：');
  failures.forEach((x) => console.log('  - ' + x));
  process.exit(1);
}
