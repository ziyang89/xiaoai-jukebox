'use strict';
/**
 * 单元测试：FLAC / WAV 时长探测（纯离线，不启服务）
 * ------------------------------------------------------------
 * 为什么单独一套：2026-10-29 手工往曲库放了 7 首 flac，才发现
 * `flacDurationSec()` 的 STREAMINFO 偏移写错 1 字节，算出的时长
 * 放大 1000 倍（5:41 的歌报成 334784 秒）。
 *
 * 后果不是"显示难看"这么轻 —— `duration` 会被写进曲库索引、喂给
 * `decideEnd()` 当「实测时长」，一个 33 万秒的时长会让它永远判不到尾部，
 * 那首歌就一直不切。曲库原来 357 首全是 mp3，所以这个 bug 潜伏了很久。
 *
 * 用法：node tests/flac-duration.js
 */
const { flacDurationSec, probeDurationSec, wavDurationSec, plausibleDuration } = require('../server.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}

/**
 * 造一个只含 STREAMINFO 的 FLAC 头
 * @param {number} sampleRate 采样率（20 位）
 * @param {number} totalSamples 总采样数（36 位）
 * @param {object} opt { channels: 声道数, bps: 位深, firstBlockType: 首个元数据块类型 }
 */
function makeFlacHeader(sampleRate, totalSamples, opt = {}) {
  const channels = opt.channels == null ? 2 : opt.channels;
  const bps = opt.bps == null ? 16 : opt.bps;
  const blockType = opt.firstBlockType == null ? 0 : opt.firstBlockType;

  const b = Buffer.alloc(42);
  b.write('fLaC', 0, 'latin1');
  // 元数据块头：1 位 last + 7 位类型 + 24 位长度（STREAMINFO 固定 34 字节）
  b[4] = (1 << 7) | blockType;
  b[5] = 0;
  b[6] = 0;
  b[7] = 34;

  // 最小/最大块长（16 位各一）
  b.writeUInt16BE(4096, 8);
  b.writeUInt16BE(4096, 10);
  // 最小/最大帧长（24 位各一）留 0
  // 采样率 20 位：[18] 全 8 位 + [19] 全 8 位 + [20] 高 4 位
  b[18] = (sampleRate >> 12) & 0xff;
  b[19] = (sampleRate >> 4) & 0xff;
  b[20] = (sampleRate & 0x0f) << 4;
  // 声道数-1（3 位，[20] 的 bit3..1）+ 位深-1 的高 1 位（[20] 的 bit0）
  b[20] |= ((channels - 1) & 0x07) << 1;
  b[20] |= ((bps - 1) >> 4) & 0x01;
  // 位深-1 的低 4 位（[21] 高 4 位）+ 总采样数高 4 位（[21] 低 4 位）
  b[21] = (((bps - 1) & 0x0f) << 4) | Math.floor(totalSamples / 4294967296);
  // 总采样数低 32 位
  b.writeUInt32BE(totalSamples >>> 0, 22);
  return b;
}

console.log('\n===== FLAC 时长探测 单元测试 =====\n');

// ---------- ① 标准 44.1kHz / 16bit / 立体声 ----------
{
  const sec = 340.7;
  const sr = 44100;
  const total = Math.round(sec * sr);
  const got = flacDurationSec(makeFlacHeader(sr, total));
  check('44.1kHz 立体声：340.7 秒算对', Math.abs(got - sec) < 0.15, `得到 ${got}s（期望 ${sec}s）`);
}

// ---------- ② 48kHz（不少日系/欧美源是 48k） ----------
{
  const sec = 219.9;
  const sr = 48000;
  const got = flacDurationSec(makeFlacHeader(sr, Math.round(sec * sr), { channels: 2, bps: 24 }));
  check('48kHz / 24bit：219.9 秒算对', Math.abs(got - sec) < 0.15, `得到 ${got}s（期望 ${sec}s）`);
}

// ---------- ③ 单声道 + 16bit（低 4 位组合最容易被算错的那档） ----------
{
  const sec = 200.6;
  const sr = 44100;
  const got = flacDurationSec(makeFlacHeader(sr, Math.round(sec * sr), { channels: 1, bps: 16 }));
  check('44.1kHz 单声道 16bit：200.6 秒算对', Math.abs(got - sec) < 0.15, `得到 ${got}s（期望 ${sec}s）`);
}

// ---------- ④ 时长必须在"人类合理区间"，绝不能是 1000 倍 ----------
{
  const sec = 232.9;
  const sr = 44100;
  const got = flacDurationSec(makeFlacHeader(sr, Math.round(sec * sr)));
  check(
    '★★ 时长不放大 1000 倍（老 bug 的兜底断言）',
    got > 0 && got < 3600,
    `${got}s ${got > 3600 ? '← 又算错了，检查 b[21]/b[22] 偏移' : ''}`
  );
}

// ---------- ⑤ 边界：不是 STREAMINFO → 返回 0（交给别的分支） ----------
{
  const got = flacDurationSec(makeFlacHeader(44100, 44100 * 100, { firstBlockType: 4 }));
  check('首个元数据块不是 STREAMINFO → 返回 0', got === 0, `得到 ${got}`);
}

// ---------- ⑥ 边界：不是 fLaC / 缓冲区太短 ----------
{
  const notFlac = Buffer.alloc(42);
  notFlac.write('OggS', 0, 'latin1');
  check('不是 fLaC 魔数 → 返回 0', flacDurationSec(notFlac) === 0);
  check('缓冲区不足 26 字节 → 返回 0', flacDurationSec(makeFlacHeader(44100, 44100 * 60).slice(0, 20)) === 0);
}

// ---------- ⑦ probeDurationSec 能否正确路由到 flac ----------
{
  const sec = 341;
  const buf = makeFlacHeader(44100, 44100 * sec);
  const got = probeDurationSec(buf, 60 * 1048576, '.flac');
  check('probeDurationSec 正确路由到 flac 解析', Math.abs(got - sec) < 0.2, `得到 ${got}s`);
}

// ---------- ⑧ WAV 对照（同一类"容器自带时长"的格式别一起错） ----------
{
  const sr = 44100;
  const ch = 2;
  const bps = 16;
  const byteRate = sr * ch * (bps / 8);
  const dataBytes = byteRate * 180; // 180 秒
  const b = Buffer.alloc(44 + 8);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(36 + dataBytes, 4);
  b.write('WAVE', 8, 'latin1');
  b.write('fmt ', 12, 'latin1');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(ch, 22);
  b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(byteRate, 28);
  b.writeUInt16LE(ch * (bps / 8), 32);
  b.writeUInt16LE(bps, 34);
  b.write('data', 36, 'latin1');
  b.writeUInt32LE(dataBytes, 40);
  const got = wavDurationSec(b);
  check('WAV 180 秒算对（对照组）', Math.abs(got - 180) < 0.5, `得到 ${got}s`);
}

// ---------- ⑨ 时长自愈：索引里的错值必须能被识别出来 ----------
{
  // 真实案例：Sign of the Times 65.8MB，正确 340.7s / 错误 334784.8s
  const size = 69030138;
  check('正确时长通过校验（65.8MB / 340.7s ≈ 202KB/s）', plausibleDuration(340.7, size) === true);
  check(
    '★★ 1000 倍的错值被判为不可信（会触发重测）',
    plausibleDuration(334784.8, size) === false,
    `字节率 ${Math.round(size / 334784.8)} B/s 落在 2000~700000 之外`
  );
  check('320k mp3 通过校验（10MB / 250s ≈ 40KB/s）', plausibleDuration(250, 10 * 1048576) === true);
  check('128k mp3 通过校验（4MB / 250s ≈ 16KB/s）', plausibleDuration(250, 4 * 1048576) === true);
  check('时长 0 或大小为 0 → 判不可信（走重测）', plausibleDuration(0, size) === false && plausibleDuration(300, 0) === false);
  check('时长被算得过短也能识别（10MB 报成 2 秒）', plausibleDuration(2, 10 * 1048576) === false);
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n===== 结果：${pass}/${results.length} 通过 =====\n`);
if (pass !== results.length) {
  console.log('失败项：');
  for (const r of results.filter((x) => !x.ok)) console.log(`  - ${r.name}  ${r.detail}`);
}
process.exit(pass === results.length ? 0 : 1);
