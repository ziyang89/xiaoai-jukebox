'use strict';
/**
 * 音频转码 —— 把非 mp3 的本地文件转成音箱能播的 mp3
 * ============================================================
 * 为什么需要：
 *   小爱音箱（Mina）实际只稳定吃 mp3。曲库里人工丢进来的 flac / m4a / wav / ogg
 *   直接推给音箱会出现「推流成功但没声音」，随后被超时兜底切歌——用户看到的就是
 *   「这首歌播放失败」。
 *   在线音源那侧原本就只收 mp3（probeAudioUrl 解 MP3 帧算时长），所以一路没事；
 *   本地扫描进来的文件完全绕过了这个限制。
 *
 * 做法：优先用系统里的 ffmpeg 在本地转一份 mp3 落到缓存目录，按 key 复用。
 * 找不到 ffmpeg 就返回失败，由上层决定降级策略（提示 / 换在线 mp3 版本）。
 */

const fs = require('fs');
const fsp = fs.promises;
const { spawn } = require('child_process');

/** 探测 ffmpeg。candidates 依次尝试，第一个跑通的就用它 */
async function detectFfmpeg(candidates = ['ffmpeg', '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/vol1/@appstore/ffmpeg/bin/ffmpeg']) {
  for (const bin of candidates) {
    if (!bin) continue;
    const r = await runFfmpeg(bin, ['-hide_banner', '-version'], 4000);
    if (r.ok) {
      const first = String(r.stdout || '').split('\n')[0].trim();
      return { ok: true, path: bin, version: first };
    }
  }
  return { ok: false, path: '', version: '' };
}

/** 跑一次 ffmpeg，收集输出；超时直接 kill */
function runFfmpeg(bin, args, timeoutMs = 120000) {
  return new Promise((resolve) => {
    let done = false;
    let proc;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return finish({ ok: false, error: e.message, stdout: '', stderr: '' });
    }
    let out = '';
    let err = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.stderr.on('data', (d) => { err += d.toString(); });
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish({ ok: false, error: `ffmpeg 超时（${Math.round(timeoutMs / 1000)}s）`, stdout: out, stderr: err.slice(-500) });
    }, timeoutMs);
    proc.on('error', (e) => {
      clearTimeout(timer);
      finish({ ok: false, error: e.message, stdout: out, stderr: err.slice(-500) });
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      finish({ ok: code === 0, error: code === 0 ? '' : `ffmpeg 退出码 ${code}：${err.slice(-300)}`, stdout: out, stderr: err.slice(-500) });
    });
  });
}

/**
 * 转成 mp3。
 * @param {string} ffmpeg   ffmpeg 可执行路径
 * @param {string} input    源文件
 * @param {string} output   目标 mp3
 * @param {object} opts     { bitrate='192k', timeoutMs=180000 }
 * @returns {Promise<{ok:boolean, bytes:number, ms:number, error:string}>}
 */
/**
 * 转成指定格式（mp3 / flac）。
 * ----------------------------------------------------------------
 * 为什么需要 flac 目标：ALAC、WAV 这些源本身就是**无损**的，转 192k mp3 等于
 * 把无损永久压成有损（1577 首 ALAC 就是这种处境）。而 Sound Pro 原生支持 FLAC，
 * 所以无损源应该转 **FLAC**（无损转无损，音质一分不丢）；只有有损源才转 mp3。
 */
async function transcodeTo(ffmpeg, input, output, opts = {}) {
  const format = String(opts.format || 'mp3').toLowerCase() === 'flac' ? 'flac' : 'mp3';
  const t0 = Date.now();
  const path_ = require('path');
  await fsp.mkdir(path_.dirname(output), { recursive: true }).catch(() => {});
  const tmp = `${output}.part`;
  await fsp.rm(tmp, { force: true }).catch(() => {});

  const codecArgs = format === 'flac'
    // 不强制 44.1k/双声道：无损源保持原采样率与声道，避免重采样
    ? ['-c:a', 'flac', '-compression_level', String(opts.compressionLevel || 5)]
    : ['-c:a', 'libmp3lame', '-b:a', opts.bitrate || '192k', '-ar', '44100', '-ac', '2'];

  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', input,
    '-vn',                       // 丢掉内嵌封面，避免生成 mjpeg 流
    '-map', 'a:0',               // 只取第一条音轨
    ...codecArgs,
    '-f', format,
    tmp,
  ];
  const r = await runFfmpeg(ffmpeg, args, opts.timeoutMs || 300000);
  if (!r.ok) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    return { ok: false, bytes: 0, ms: Date.now() - t0, format, error: r.error || '转码失败' };
  }
  const st = await fsp.stat(tmp).catch(() => null);
  if (!st || st.size < 4096) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    return { ok: false, bytes: 0, ms: Date.now() - t0, format, error: '转码产物为空' };
  }
  await fsp.rename(tmp, output);
  return { ok: true, bytes: st.size, ms: Date.now() - t0, format, error: '' };
}

/** 兼容旧调用：固定转 mp3 */
async function transcodeToMp3(ffmpeg, input, output, opts = {}) {
  return transcodeTo(ffmpeg, input, output, { ...opts, format: 'mp3' });
}

/** 读文件头判断是不是 flac（魔数 fLaC） */
async function looksLikeFlac(file) {
  try {
    const fh = await fsp.open(file, 'r');
    const b = Buffer.alloc(4);
    await fh.read(b, 0, 4, 0);
    await fh.close();
    return b.toString('latin1') === 'fLaC';
  } catch {
    return false;
  }
}

/** 按目标格式校验产物是否真的是那个格式 */
async function looksLikeFormat(file, format) {
  return String(format).toLowerCase() === 'flac' ? looksLikeFlac(file) : looksLikeMp3(file);
}

/** 读文件头判断是不是 mp3（ID3v2 或 MPEG 帧同步） */
async function looksLikeMp3(file) {
  try {
    const fh = await fsp.open(file, 'r');
    const b = Buffer.alloc(4);
    await fh.read(b, 0, 4, 0);
    await fh.close();
    if (b.slice(0, 3).toString('latin1') === 'ID3') return true;
    return b[0] === 0xff && (b[1] & 0xe0) === 0xe0;
  } catch {
    return false;
  }
}


/**
 * 转码缓存按总大小做 LRU 清理：超上限就删最久没用的。
 * 一首 4 分钟的 192k mp3 约 5.6MB、无损 FLAC 约 25MB，几千首全转下去会吃掉几十 GB，必须设限。
 * @returns 删除的文件数
 */
async function pruneCache(dir, maxBytes) {
  const path = require('path');
  try {
    const names = await fsp.readdir(dir);
    const files = [];
    for (const n of names) {
      if (!n.endsWith('.mp3') && !n.endsWith('.flac')) continue;
      const p = path.join(dir, n);
      const st = await fsp.stat(p).catch(() => null);
      if (st) files.push({ p, size: st.size, mtime: st.mtimeMs });
    }
    let total = files.reduce((s, f) => s + f.size, 0);
    if (total <= maxBytes) return 0;
    files.sort((a, b) => a.mtime - b.mtime);
    let removed = 0;
    for (const f of files) {
      if (total <= maxBytes) break;
      await fsp.rm(f.p, { force: true }).catch(() => {});
      total -= f.size;
      removed++;
    }
    return removed;
  } catch {
    return 0;
  }
}

/**
 * 决定某个格式该怎么推给音箱。
 * ----------------------------------------------------------------
 * 为什么不能「非 mp3 一律转码」：
 *   小爱各型号对无损的支持不一样。实测本机是 **L17A / Sound Pro**，原生吃 FLAC，
 *   转 mp3 等于自己把无损削成 192k，白白损失音质还多耗 CPU 和磁盘缓存。
 *   反过来 m4a 里可能是 ALAC（Apple 无损），部分固件解不了，会出现
 *   「字节全部推完、进度却一动不动」的假播放。
 * 所以策略是：**能直通的直通，不确定的转码**，并且直通失败还有一层自动降级兜住。
 *
 * @param {string} ext 原始扩展名（flac / m4a / mp3 …）
 * @param {string[]} directFormats 允许直通的格式列表
 * @returns {{playExt: string, transcode: boolean}}
 */
/** 无损编码/容器：这类源转码时应该转 FLAC 而不是 mp3，避免把无损压成有损 */
const LOSSLESS = new Set(['alac', 'flac', 'wav', 'aiff', 'aif', 'ape', 'wv', 'dsf', 'dff', 'pcm']);

function planPlayback(ext, directFormats, opts) {
  const o = opts || {};
  const norm1 = (v) => String(v || '').toLowerCase().replace(/^\./, '').trim();
  const e = norm1(ext);
  const codec = norm1(o.codec) || e;
  const list = (Array.isArray(directFormats) ? directFormats : []).map(norm1).filter(Boolean);

  // mp3 恒直通
  if (e === 'mp3') return { playExt: 'mp3', transcode: false, target: 'mp3' };

  // 直通：在列表里，且这台设备没拒过这个「扩展名:编码」组合
  if (list.includes(e) && !o.rejected) return { playExt: e, transcode: false, target: e };

  /**
   * m4a 单独判：容器里装的是 AAC 还是 ALAC，结论完全相反 ——
   *   AAC（有损）几乎所有机型都能解，直通音质最好（少一层转码损失）；
   *   ALAC（Apple 无损）部分固件解不了，直推就是「卡住没声音」。
   */
  if (e === 'm4a' && codec === 'aac' && !o.rejected) {
    return { playExt: 'm4a', transcode: false, target: 'm4a' };
  }

  /**
   * 转码目标：无损源 → FLAC（无损转无损，音箱支持 FLAC 就一点都不亏）；
   * 有损源 → 192k mp3。若这台设备实测拒过 FLAC，无损源也只能退到 mp3。
   */
  const lossless = LOSSLESS.has(codec) || LOSSLESS.has(e);
  const target = lossless && !o.flacRejected && !o.rejected ? 'flac' : 'mp3';
  return { playExt: target, transcode: true, target };
}

/**
 * 直通播放卡住时，该不该降级转成 mp3 重推？
 * ----------------------------------------------------------------
 * 只认「音箱解不了这个编码」的独有特征，避免把正常播放/网络卡顿判成解码失败：
 *   ① 这首必须是直通推的（已经转码过就没必要再转，也只降级一次）
 *   ② ffmpeg 可用、源文件不是 mp3
 *   ③ 位置连续 3 次（约 6 秒）未推进
 *   ④ 卡在**开头附近**（≤30 秒或 ≤5%）—— 中段卡住是断流，交给重推逻辑
 *   ⑤ 音频连接已经关闭、字节基本送完（还在推流说明没送完）
 *
 * @param {object} o
 * @returns {boolean}
 */
function shouldFallbackToTranscoded(o) {
  const x = o || {};
  // 最多两段降级：直通 → 转码目标（如 FLAC）→ mp3
  if ((Number(x.stage) || 0) >= 2) return false;
  if (!x.ffmpegOk) return false;
  const playExt = String(x.playExt || '').toLowerCase();
  if (playExt === 'mp3') return false;              // 已经是 mp3 还卡，就是别的问题
  if ((Number(x.frozenCount) || 0) < 3) return false;

  const pos = Number(x.pos) || 0;
  const total = Number(x.total) || 0;
  // 30 秒是绝对上限；时长已知时再叠加 5%（长曲子前 30 秒也可能是正常起播缓冲）
  const headCap = Math.max(30, total > 0 ? total * 0.05 : 0);
  if (pos > headCap) return false;
  if (x.live) return false;                          // 还在推流 = 不是解码问题
  if (x.delivered < 0.8) return false;               // 没送完 = 断流，交给重推逻辑
  return true;
}

module.exports = {
  detectFfmpeg, runFfmpeg, transcodeTo, transcodeToMp3,
  looksLikeMp3, looksLikeFlac, looksLikeFormat, pruneCache,
  planPlayback, shouldFallbackToTranscoded, LOSSLESS,
};
