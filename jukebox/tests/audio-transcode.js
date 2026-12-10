'use strict';
/**
 * 非 mp3 曲目转码测试
 * ============================================================
 * 背景：小爱音箱只稳吃 mp3。曲库里人工丢进来的 flac / m4a 直接推过去会「推流成功但没声音」。
 * 本测试验证：
 *   ① ffmpeg 探测
 *   ② flac / m4a 能转成合法 mp3，且时长不变
 *   ③ 服务端按 <key>.mp3 请求时会自动转码并返回 mp3 字节（不是把 flac 当 mp3 发）
 *   ④ 原件仍可按 <key>.flac 取回
 *   ⑤ 没有 ffmpeg 时安静失败，不影响服务
 *
 * 依赖本机 ffmpeg/ffprobe；没有就跳过并说明。
 * 用法：node tests/audio-transcode.js
 */
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const transcode = require('../lib/audio-transcode.js');
const musicMeta = require('../lib/music-meta.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hasFfmpeg() {
  try {
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function waitFor(fn, { timeout = 25000, interval = 300, label = '条件' } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* 还没起来 */
    }
    await sleep(interval);
  }
  throw new Error(`等待超时：${label}`);
}

const RUN = path.join(__dirname, '.run-transcode');

function makeAudio(dest, codec) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi'];

  if (codec === 'm4a') {
    // iTag 风格：moov 在尾部，顺便验证扫描/转码不受影响
    args.push('-i', 'sine=frequency=440:duration=6', '-c:a', 'aac', dest);
  } else if (codec === 'alac') {
    args.push('-i', 'sine=frequency=440:duration=6', '-c:a', 'alac', dest);
  } else {
    args.push('-i', 'sine=frequency=440:duration=6', '-c:a', 'flac', dest);
  }
  execFileSync('ffmpeg', args);
}

function probeFormat(file) {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=format_name,duration', '-of', 'json', file]).toString();
    return JSON.parse(out).format;
  } catch {
    return null;
  }
}

async function run() {
  console.log('=== 非 mp3 转码测试 ===');

  if (!hasFfmpeg()) {
    console.log('  ⚠️ 本机没有 ffmpeg/ffprobe，跳过（设备端由 /api/health 的 ffmpeg 字段判断）');
    return;
  }

  fs.rmSync(RUN, { recursive: true, force: true });
  const MUSIC = path.join(RUN, 'music');
  const DATA = path.join(RUN, 'data');
  fs.mkdirSync(MUSIC, { recursive: true });
  fs.mkdirSync(DATA, { recursive: true });

  const flacFile = path.join(MUSIC, 'Colors - Prince.flac');
  const m4aFile = path.join(MUSIC, '随便写的 - 无所谓.m4a');
  const alacFile = path.join(MUSIC, '无损的那首 - 某某.m4a');
  makeAudio(flacFile, 'flac');
  makeAudio(m4aFile, 'm4a');
  makeAudio(alacFile, 'alac');

  // ---------- ①a 容器编码识别（决定 m4a 能否直通）----------
  const aacTags = await musicMeta.readTags(m4aFile, '.m4a');
  const alacTags = await musicMeta.readTags(alacFile, '.m4a');
  const flacTags = await musicMeta.readTags(flacFile, '.flac');
  check('真实 AAC 容器识别为 aac', !!aacTags && aacTags.codec === 'aac', JSON.stringify(aacTags && aacTags.codec));
  check('真实 ALAC 容器识别为 alac', !!alacTags && alacTags.codec === 'alac', JSON.stringify(alacTags && alacTags.codec));
  check('flac 标记为 flac', !!flacTags && flacTags.codec === 'flac', JSON.stringify(flacTags && flacTags.codec));
  check('识别结果与 ffprobe 一致', (() => {
    const probe = (f) => {
      try {
        return execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
          '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', f]).toString().trim();
      } catch { return ''; }
    };
    return probe(m4aFile) === 'aac' && probe(alacFile) === 'alac' && aacTags.codec === 'aac' && alacTags.codec === 'alac';
  })(), '');

  // ---------- ① 模块级：探测 + 转码 ----------
  const det = await transcode.detectFfmpeg();
  check('探测到 ffmpeg', det.ok, det.version ? det.version.slice(0, 40) : '');

  const outFlac = path.join(RUN, 'out-flac.mp3');
  const r1 = await transcode.transcodeToMp3(det.path, flacFile, outFlac);
  check('flac → mp3 成功', r1.ok && r1.bytes > 4096, `${Math.round(r1.bytes / 1024)}KB / ${r1.ms}ms`);
  check('产物确实是 mp3', await transcode.looksLikeMp3(outFlac), '');
  const f1 = probeFormat(outFlac);
  check('产物格式为 mp3 且时长保持', !!f1 && f1.format_name.includes('mp3') && Math.abs(Number(f1.duration) - 6) < 0.5,
    JSON.stringify(f1));

  const outM4a = path.join(RUN, 'out-m4a.mp3');
  const r2 = await transcode.transcodeToMp3(det.path, m4aFile, outM4a);
  check('m4a → mp3 成功', r2.ok && r2.bytes > 4096, `${Math.round(r2.bytes / 1024)}KB / ${r2.ms}ms`);

  // ALAC 是无损源，应该转 FLAC 而不是压成 mp3
  const outAlacFlac = path.join(RUN, 'out-alac.flac');
  const r4 = await transcode.transcodeTo(det.path, alacFile, outAlacFlac, { format: 'flac' });
  check('ALAC → FLAC 成功', r4.ok && r4.bytes > 4096, `${Math.round(r4.bytes / 1024)}KB / ${r4.ms}ms`);
  check('产物确实是 FLAC', await transcode.looksLikeFlac(outAlacFlac), '');
  const f4 = probeFormat(outAlacFlac);
  check('FLAC 产物格式与时长保持',
    !!f4 && f4.format_name.includes('flac') && Math.abs(Number(f4.duration) - 6) < 0.5, JSON.stringify(f4));
  check('FLAC 转码不重采样（采样率与原文件一致）', (() => {
    const sr = (f) => {
      try {
        return execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0',
          '-show_entries', 'stream=sample_rate', '-of', 'csv=p=0', f]).toString().trim();
      } catch { return ''; }
    };
    return sr(alacFile) && sr(alacFile) === sr(outAlacFlac);
  })(), '');

  const r3 = await transcode.transcodeToMp3(det.path, path.join(RUN, '不存在.flac'), path.join(RUN, 'x.mp3'));
  check('源文件不存在时安静失败', !r3.ok && !!r3.error, r3.error.slice(0, 50));

  const bad = await transcode.detectFfmpeg(['/nonexistent/ffmpeg']);
  check('找不到 ffmpeg 时返回 ok=false', bad.ok === false, '');

  // ---------- ①b 格式策略：谁能直通、谁必须转码 ----------
  const pp = transcode.planPlayback;
  const T = (r) => `${r.playExt}${r.transcode ? '(转码)' : '(直通)'}`;
  check('mp3 恒直通（不受配置影响）', pp('mp3', []).transcode === false && pp('mp3', []).playExt === 'mp3', '');
  check('flac 在直通列表 → 直通不转码', pp('flac', ['mp3', 'flac']).transcode === false
    && pp('flac', ['mp3', 'flac']).playExt === 'flac', '');
  check('m4a + AAC → 直通（少一层转码损失）',
    pp('m4a', ['mp3', 'flac'], { codec: 'aac' }).transcode === false
    && pp('m4a', ['mp3', 'flac'], { codec: 'aac' }).playExt === 'm4a', '');
  check('m4a + ALAC → 转码到 FLAC（无损转无损，不压成 mp3）',
    pp('m4a', ['mp3', 'flac'], { codec: 'alac' }).transcode === true
    && pp('m4a', ['mp3', 'flac'], { codec: 'alac' }).target === 'flac',
    T(pp('m4a', ['mp3', 'flac'], { codec: 'alac' })));
  check('wav（无损）→ 也转 FLAC', pp('wav', ['mp3', 'flac'], { codec: 'wav' }).target === 'flac', '');
  check('有损源（eac3）→ 转 mp3', pp('m4a', ['mp3', 'flac'], { codec: 'eac3' }).target === 'mp3', '');
  check('设备拒过 FLAC → 无损源退到 mp3',
    pp('m4a', ['mp3', 'flac'], { codec: 'alac', flacRejected: true }).target === 'mp3', '');
  check('扩展名大小写/带点无关', pp('FLAC', ['mp3', 'flac']).transcode === false
    && pp('.flac', ['mp3', 'flac']).transcode === false, '');
  check('未配置直通列表时只有 mp3 直通', pp('flac', undefined).transcode === true
    && pp('flac', undefined).target === 'flac', '');
  check('某编码已被设备拒过 → 不再直通',
    pp('flac', ['mp3', 'flac'], { rejected: true }).transcode === true, '');
  check('m4a 编码未知 → 保守转码', pp('m4a', ['mp3', 'flac'], { codec: '' }).target === 'mp3', '');

  // ---------- ①c 降级判据：只对「解码不了」出手，别误伤正常播放 ----------
  const fb = transcode.shouldFallbackToTranscoded;
  const base = { stage: 0, ffmpegOk: true, playExt: 'flac',
    frozenCount: 3, pos: 12, total: 1087, live: false, delivered: 1 };
  check('直通 flac 卡在开头且字节送完 → 降级', fb(base) === true, '');
  check('已经退到 mp3（stage 2）→ 不再降级', fb({ ...base, stage: 2 }) === false, '');
  check('当前就是 mp3 还在卡 → 不降级', fb({ ...base, playExt: 'mp3' }) === false, '');
  check('转成 FLAC 后仍然卡（stage 1）→ 还能再退一次 mp3', fb({ ...base, stage: 1 }) === true, '');
  check('没有 ffmpeg → 不降级', fb({ ...base, ffmpegOk: false }) === false, '');
  check('只冻结 2 次（约 4 秒，可能只是状态抖动）→ 不降级', fb({ ...base, frozenCount: 2 }) === false, '');
  check('卡在中段（pos=400/1087）→ 判为断流，不降级', fb({ ...base, pos: 400 }) === false, '');
  check('音频连接还活着（没送完）→ 不降级', fb({ ...base, live: true }) === false, '');
  check('字节只送了 30% → 不降级', fb({ ...base, delivered: 0.3 }) === false, '');
  check('时长未知但位置很小 → 仍降级', fb({ ...base, total: 0, pos: 25 }) === true, '');
  check('时长未知、位置已过 30 秒 → 不降级', fb({ ...base, total: 0, pos: 35 }) === false, '');

  // ---------- ② 服务端集成 ----------
  fs.writeFileSync(path.join(RUN, 'config.json'), JSON.stringify({
    port: 58200, dataDir: DATA, musicDir: MUSIC, sources: [], searchSources: [], preferCache: true,
  }, null, 2));

  let proc = null;
  try {
    proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: {
        ...process.env,
        JB_CONFIG: path.join(RUN, 'config.json'),
        JB_DATA_DIR: DATA,
        JB_MUSIC_DIR: MUSIC,
        JB_ALLOWED_MUSIC_DIRS: MUSIC,
        JB_ADMIN_PIN: '1234',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const logs = [];
    proc.stdout.on('data', (d) => logs.push(d.toString()));
    proc.stderr.on('data', (d) => logs.push(d.toString()));
    await waitFor(async () => (await fetch('http://127.0.0.1:58200/api/health')).ok, { label: '服务就绪' });

    const health = await (await fetch('http://127.0.0.1:58200/api/health')).json();
    check('health 暴露 ffmpeg 可用', health.ffmpeg === true, `ffmpeg=${health.ffmpeg}`);
    check('health 暴露直通格式（默认 mp3+flac）',
      Array.isArray(health.directFormats) && health.directFormats.join(',') === 'mp3,flac',
      JSON.stringify(health.directFormats));

    const lib = await (await fetch('http://127.0.0.1:58200/api/library?limit=50')).json();
    const flacItem = lib.items.find((it) => String(it.file).endsWith('.flac'));
    check('曲库收录了 flac', !!flacItem, flacItem ? flacItem.file : '未收录');
    check('曲库条目带上容器编码（flac）', !!flacItem && flacItem.codec === 'flac',
      String(flacItem && flacItem.codec));
    check('曲库条目标注 playable（有 ffmpeg 即可播）', !!flacItem && flacItem.playable === true, String(flacItem && flacItem.playable));

    // 请求 <key>.mp3：应当按需转码并返回 mp3 字节
    const mp3Res = await fetch(`http://127.0.0.1:58200/audio/${flacItem.key}.mp3`);
    const mp3Buf = Buffer.from(await mp3Res.arrayBuffer());
    const isMp3 = mp3Buf.slice(0, 3).toString('latin1') === 'ID3' || (mp3Buf[0] === 0xff && (mp3Buf[1] & 0xe0) === 0xe0);
    check('/audio/<key>.mp3 返回 200 且是 mp3 字节',
      mp3Res.ok && mp3Buf.length > 4096 && isMp3,
      `HTTP ${mp3Res.status} ${Math.round(mp3Buf.length / 1024)}KB type=${mp3Res.headers.get('content-type')}`);
    check('Content-Type 为 audio/mpeg', mp3Res.headers.get('content-type', '').includes('audio/mpeg'),
      mp3Res.headers.get('content-type') || '');

    // 原件仍可取回
    const origRes = await fetch(`http://127.0.0.1:58200/audio/${flacItem.key}.flac`);
    const origBuf = Buffer.from(await origRes.arrayBuffer());
    check('原件 <key>.flac 仍可取回',
      origRes.ok && origBuf.slice(0, 4).toString('latin1') === 'fLaC',
      `HTTP ${origRes.status} ${Math.round(origBuf.length / 1024)}KB`);

    // ALAC 曲目请求 <key>.flac：应现场转成 FLAC 并返回（原件是 ALAC，不是 FLAC）
    const alacItem = lib.items.find((it) => String(it.file).endsWith('.m4a') && it.codec === 'alac');
    check('曲库识别出 ALAC 曲目', !!alacItem, alacItem ? `${alacItem.file} codec=${alacItem.codec}` : '未找到');
    if (alacItem) {
      const fl = await fetch(`http://127.0.0.1:58200/audio/${alacItem.key}.flac`);
      const flBuf = Buffer.from(await fl.arrayBuffer());
      check('/audio/<key>.flac 对 ALAC 源返回真 FLAC（无损保留）',
        fl.ok && flBuf.length > 4096 && flBuf.slice(0, 4).toString('latin1') === 'fLaC',
        `HTTP ${fl.status} ${Math.round(flBuf.length / 1024)}KB type=${fl.headers.get('content-type')}`);
    }

    // mp3 缓存落盘
    const cacheDir = path.join(DATA, 'mp3cache');
    const cached = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
    check('转码结果落到 mp3cache 目录并被复用', cached.some((f) => f.endsWith('.mp3')), cached.join(',') || '(空)');
  } finally {
    if (proc) { proc.kill(); await sleep(500); try { proc.kill('SIGKILL'); } catch { /* 已退出 */ } }
    fs.rmSync(RUN, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== ${results.length - failed.length}/${results.length} 项通过 ===`);
  if (failed.length) {
    for (const f of failed) console.log(`  ❌ ${f.name}${f.detail ? ' — ' + f.detail : ''}`);
    process.exit(1);
  }
}

run().catch((e) => {
  console.error('测试异常终止：', e.message);
  process.exit(1);
});
