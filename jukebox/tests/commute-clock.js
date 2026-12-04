'use strict';
/**
 * 自测：右栏「下班倒计时」的时间配置
 * ------------------------------------------------------------
 * 这张卡原来把 09:00 / 18:00 写死在前端，现在改成可配（设置面板里改，落 runtime-config.json）。
 * 一旦校验漏了，用户填个 25:00 或者「下班早于上班」就会算出负数倒计时 —— 所以逐条锁死：
 *   ① 字符串规整：'9:00' / '09:5' 都要认，'24:00' / 'abc' / 空 一律不认；
 *   ② 配置兜底：填坏了就退回默认，绝不让前端拿到反了的区间；
 *   ③ 环境变量覆盖（容器部署用）；
 *   ④ 前后端接口还在（源码断言：路由、state 字段、设置面板 DOM）。
 *
 * 用法：node tests/commute-clock.js
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}

const S = require(path.join(ROOT, 'server.js'));

// ---------------------------------------------------------------- ① 字符串规整
const norm = (v) => S.normHHMM(v);
check("'9:00' → '09:00'（小时不补零也认）", norm('9:00') === '09:00', norm('9:00'));
check("'09:5' → '09:05'（分钟不补零也认）", norm('09:5') === '09:05', norm('09:5'));
check("' 18:30 ' 前后空格被忽略", norm(' 18:30 ') === '18:30', norm(' 18:30 '));
check("'18:30' 原样返回", norm('18:30') === '18:30');
check("'00:00' 是合法时间", norm('00:00') === '00:00');
check("'23:59' 是合法时间", norm('23:59') === '23:59');
check("'24:00' 不认（没有 24 点）", norm('24:00') === '', JSON.stringify(norm('24:00')));
check("'12:60' 不认（分钟越界）", norm('12:60') === '', JSON.stringify(norm('12:60')));
check("'abc' / '' / null / 数字 一律不认",
  norm('abc') === '' && norm('') === '' && norm(null) === '' && norm(930) === '');

check("hhmmMin('09:00') = 540", S.hhmmMin('09:00') === 540);
check("hhmmMin('18:30') = 1110", S.hhmmMin('18:30') === 1110);
check('hhmmMin 认不出来按 0 处理（不抛错）', S.hhmmMin('xx') === 0 && S.hhmmMin(null) === 0);

// ---------------------------------------------------------------- ② 默认配置
const base = S.commuteCfg();
check('默认开启', base.enabled === true);
check('默认 09:00 → 18:00', base.start === '09:00' && base.end === '18:00', `${base.start} → ${base.end}`);
check('默认 spanMin = 540（9 小时，午休计入）', base.spanMin === 540, String(base.spanMin));

// ---------------------------------------------------------------- ③ 环境变量（子进程里读，避免污染本进程的 CONFIG）
function cfgWith(env) {
  const code = "process.stdout.write(JSON.stringify(require(" +
    JSON.stringify(path.join(ROOT, 'server.js')) + ").commuteCfg()))";
  const out = execFileSync(process.execPath, ['-e', code], {
    env: { ...process.env, ...env },
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();
  // server.js 的日志也写 stdout（"未找到 config.json" 之类），只挑那一行 JSON
  const line = out.split('\n').map((s) => s.trim()).filter((s) => s.startsWith('{')).pop() || '{}';
  return JSON.parse(line);
}

const custom = cfgWith({ JB_COMMUTE_START: '10:00', JB_COMMUTE_END: '19:30' });
check('JB_COMMUTE_START/END 生效', custom.start === '10:00' && custom.end === '19:30', `${custom.start} → ${custom.end}`);
check('改了时间 spanMin 跟着变（570）', custom.spanMin === 570, String(custom.spanMin));

const off = cfgWith({ JB_COMMUTE_OFF: '1' });
check('JB_COMMUTE_OFF=1 → 整张卡关闭', off.enabled === false);
check('关掉时时间字段仍然返回（前端回填用）', off.start === '09:00' && off.end === '18:00');

const offZero = cfgWith({ JB_COMMUTE_OFF: '0' });
check('JB_COMMUTE_OFF=0 → 仍然开启', offZero.enabled === true);

const badHour = cfgWith({ JB_COMMUTE_START: '25:00' });
check('填 25:00 → 退回默认 09:00', badHour.start === '09:00', badHour.start);

const reverse = cfgWith({ JB_COMMUTE_START: '19:00', JB_COMMUTE_END: '09:00' });
check('下班早于上班 → 整对退回默认（不会算出负数）',
  reverse.start === '09:00' && reverse.end === '18:00' && reverse.spanMin === 540,
  `${reverse.start} → ${reverse.end}`);

const equal = cfgWith({ JB_COMMUTE_START: '09:00', JB_COMMUTE_END: '09:00' });
check('上下班同一时刻 → 退回默认（span 不能是 0）',
  equal.start === '09:00' && equal.end === '18:00' && equal.spanMin === 540);

// ---------------------------------------------------------------- ④ 源码断言：接口与前端都还在
const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
check('/api/admin/commute 路由存在（POST）',
  /p === '\/api\/admin\/commute' && req\.method === 'POST'/.test(srv));
check('管理接口先验口令（requireAdmin）',
  /\/api\/admin\/commute'[\s\S]{0,220}requireAdmin\(req, res, b\)/.test(srv));
check('写入 runtime-config.json 并立即生效（state.cfg.commute）',
  /saveRuntimeConfig\(\{ commute: next \}\)[\s\S]{0,120}state\.cfg\.commute = next/.test(srv));
check('接口拒绝「下班早于上班」', /下班时间要晚于上班时间/.test(srv));
check('/api/state 下发 commute', /commute: commuteCfg\(\),/.test(srv));

const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
check('设置面板有「下班倒计时」小节', /secttl">⏰ 下班倒计时/.test(html));
check('有开关 + 两个时间输入 + 保存按钮',
  /id="offOn"/.test(html) && /id="offStart"/.test(html) && /id="offEnd"/.test(html) && /id="offSave"/.test(html));
check('时间输入用 type="time"', /id="offStart"[^>]*type="time"|type="time"[^>]*id="offStart"/.test(html));
check('倒计时读 state.commute（不再写死 09:00 / 18:00）',
  /const c = LAST && LAST\.commute;/.test(html) && /STXT = p2\(Math\.floor\(ST \/ 60\)\)/.test(html));
check('关掉时整张卡隐藏', /card\.style\.display = off \? 'none' : ''/.test(html));
check('前端不再出现写死的「09:00 上班」文案',
  !/a = '09:00 上班'/.test(html) && !/b = '18:00 下班'/.test(html));

const okN = results.filter((r) => r.ok).length;
const bad = results.filter((r) => !r.ok);
console.log(`\n${okN}/${results.length} 通过`);
if (bad.length) {
  console.log('失败项：');
  for (const b of bad) console.log('  ✗ ' + b.name + (b.detail ? ' — ' + b.detail : ''));
  process.exit(1);
}
