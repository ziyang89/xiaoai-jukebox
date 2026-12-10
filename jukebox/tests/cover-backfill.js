'use strict';
/**
 * 专辑封面批量回填 + 曲库列表带封面 端到端测试
 * ------------------------------------------------------------
 * 背景：QQ 下的 MP3 是**纯音频**（ffprobe 只有 audio 流），没有内嵌封面，
 * 只能靠「歌手 + 歌名」回查 QQ 搜索拿 album.mid。曲库列表一次渲染上百行，
 * 逐行回查会直接撞限流 → 必须做成一次性后台任务。
 *
 * 验证：
 *   ① `/api/library` 的条目带 `picId`（本地记录里存过的要透出来）
 *   ② 回填接口能跑起来、有进度、跑完落库
 *   ③ 回填过的条目下次不再重复回填，`force=1` 才重跑
 *   ④ `/api/cover?id=` 走磁盘缓存（第二次请求不再打 CDN）
 *
 * 用法：node tests/cover-backfill.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const NODE = process.execPath;
const APP_PORT = 58187;
const MOCK_PORT = 58085; // 播放引擎 mock
const MOCK_QQ_PORT = 58086; // 音源 mock
const RUN_DIR = path.join(__dirname, '.run-coverfill');
const MUSIC_DIR = path.join(RUN_DIR, 'music');
const DATA_DIR = path.join(RUN_DIR, 'data');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 30000, interval = 300, label = '条件' } = {}) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(interval);
  }
  throw new Error(`${label} 超时（${timeout}ms）${last ? '：' + last.message : ''}`);
}

const APP = `http://127.0.0.1:${APP_PORT}`;
const j = async (url, opt) => {
  const r = await fetch(url, opt);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
};
const post = (url, body) =>
  j(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: 'test-admin-pin', ...(body || {}) }) });
const lib = () => j(`${APP}/api/library?limit=500`);
const fillStatus = () => j(`${APP}/api/library/covers/status`);

let mockProc = null;
let srcProc = null;
let appProc = null;

async function cleanup() {
  for (const p of [appProc, mockProc, srcProc]) {
    if (p && !p.killed) {
      try {
        p.kill();
      } catch {}
    }
  }
  await sleep(400);
}

async function main() {
  process.env.JB_QQ_KEY = 'TESTKEY_cover';
  process.env.JB_ADMIN_PIN = 'test-admin-pin';
  process.env.JB_QQ_UIN = '1000100001';
  process.env.JB_QQ_QUALITY = '320k';
  process.env.JB_QQ_API = `http://127.0.0.1:${MOCK_QQ_PORT}`;
  process.env.JB_QQ_C_API = `http://127.0.0.1:${MOCK_QQ_PORT}`;
  // 封面 CDN 也指到 mock，测试绝不碰公网
  process.env.JB_QQ_CDN = `http://127.0.0.1:${MOCK_QQ_PORT}`;
  console.log('\n===== 曲库封面回填 端到端测试 =====\n');

  fs.rmSync(RUN_DIR, { recursive: true, force: true });
  fs.mkdirSync(MUSIC_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  // 放 6 个"纯音频"文件（带合法文件头、体积过 8KB 的入库门槛）
  const names = [
    '周杰伦 - 夜曲.mp3',
    '周杰伦 - 稻香.mp3',
    '周深 - 独白.mp3',
    '薛之谦 - 我好像在哪见过你.mp3',
    '张国荣 - 沉默是金.mp3',
    '梁静茹 - 崇拜.flac',
    '金志文_吉克隽逸 - 千年.mp3', // 多歌手用 _ 拼接：关键词直接拼会搜不到，得靠清洗
  ];
  for (const n of names) {
    const buf = Buffer.alloc(20480, 0);
    if (n.endsWith('.flac')) buf.write('fLaC', 0, 'latin1');
    // mp3 帧同步头 0xFFFB（sniffAudio 认它）
    else Buffer.from([0xff, 0xfb, 0x90, 0x00]).copy(buf, 0);
    fs.writeFileSync(path.join(MUSIC_DIR, n), buf);
  }

  const cfg = {
    port: APP_PORT,
    publicBase: APP,
    musicDir: MUSIC_DIR,
    dataDir: DATA_DIR,
    engine: {
      username: 'test@xiaomi.com',
      password: 'mock-pass',
      deviceId: '',
    },
    searchSources: ['qq'],
    sources: ['qq'],
    retry: 1,
    volume: 0,
    pollIntervalMs: 800,
    minPlaySec: 0,
    prefetchCount: 0,
    maxTries: 2,
    logLevel: 'warn',
  };
  fs.writeFileSync(path.join(RUN_DIR, 'config.json'), JSON.stringify(cfg, null, 2));

  srcProc = spawn(NODE, [path.join(__dirname, 'mock-qq.js')], {
    env: { ...process.env, MOCK_QQ_PORT: String(MOCK_QQ_PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  mockProc = spawn(NODE, [path.join(__dirname, 'mock-xiaomi.js')], {
    env: { ...process.env, MOCK_PORT: String(MOCK_PORT), MOCK_DURATION: '20', MOCK_SPEED: '8' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${MOCK_QQ_PORT}/__stats`)).ok, {
    label: 'mock 音源就绪',
    timeout: 10000,
  });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${MOCK_PORT}/pass/serviceLogin?sid=micoapi&_json=true`)).ok, {
    label: 'mock 引擎就绪',
    timeout: 10000,
  });

  appProc = spawn(NODE, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      JB_CONFIG: path.join(RUN_DIR, 'config.json'),
      MINA_ACCOUNT_BASE: `http://127.0.0.1:${MOCK_PORT}`,
      MINA_API_BASE: `http://127.0.0.1:${MOCK_PORT}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  appProc.stderr.on('data', (b) => {
    const s = String(b).trim();
    if (s) console.log('    [app] ' + s.split('\n').slice(0, 3).join(' | '));
  });
  await waitFor(async () => (await fetch(`${APP}/api/state`)).ok, { label: '服务就绪', timeout: 30000 });
  check('服务启动', true, `:${APP_PORT}`);

  const stats = () => j(`http://127.0.0.1:${MOCK_QQ_PORT}/__stats`).catch(() => ({}));

  // ---------- ① 扫描出 6 首，初始都没有 picId ----------
  await post(`${APP}/api/library/rescan`);
  let d = await lib();
  check('曲库扫出 7 首', d.total === 7, `total=${d.total}`);
  check('初始条目 picId 为空（本地文件没有 album.mid）', (d.items || []).every((x) => !x.picId),
    (d.items || []).map((x) => x.picId).join(',') || '全空');

  const st0 = await fillStatus();
  check('回填状态接口可用', typeof st0.running === 'boolean' && st0.needFill === 7,
    `running=${st0.running} needFill=${st0.needFill} lib=${st0.libCount}`);

  // ---------- ② 跑一次限量回填 ----------
  const r1 = await post(`${APP}/api/library/covers/backfill`, { limit: 3, gapMs: 40 });
  check('回填任务启动', r1.running === true && r1.total === 3, `total=${r1.total}`);

  await waitFor(async () => {
    const s = await fillStatus();
    return s.running === false && s.done >= 3 ? s : null;
  }, { label: '回填 3 首完成', timeout: 30000 });

  const st1 = await fillStatus();
  check('回填跑了 3 首且全部成功', st1.done === 3 && st1.ok === 3, `done=${st1.done} ok=${st1.ok} fail=${st1.fail}`);
  check('还剩 4 首待补', st1.needFill === 4, `needFill=${st1.needFill}`);

  d = await lib();
  const filled = (d.items || []).filter((x) => x.picId);
  check('已回填的条目把 picId 透出到列表接口', filled.length === 3,
    filled.map((x) => `${x.name}:${x.picId}`).join(' | '));

  // 落盘：library.json 里真的写进去了
  const idxFile = path.join(DATA_DIR, 'library.json');
  const saved = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
  check('picId 已落盘到 library.json', saved.items.filter((x) => x.picId).length === 3,
    `落盘 ${saved.items.filter((x) => x.picId).length} 条`);

  // ---------- ③ 补完剩下的，再跑一次应该没活可干 ----------
  await post(`${APP}/api/library/covers/backfill`, { limit: 0, gapMs: 40 });
  await waitFor(async () => {
    const s = await fillStatus();
    return s.running === false && s.pending === 0 && s.needFill === 0 ? s : null;
  }, { label: '回填全部完成', timeout: 40000 });
  const st2 = await fillStatus();
  check('全部 7 首都有封面了（含多歌手命名）', st2.picIdCount === 7, `picIdCount=${st2.picIdCount}/${st2.libCount}`);

  // 多歌手用 `_` 拼接的那首：mock 对含 `_` 的关键词返回空，只有清洗关键词才拿得到
  const multi = (await lib()).items.find((x) => x.name === '千年');
  check('多歌手（_ 拼接）的歌也能拿到封面', !!multi && !!multi.picId, `picId=${multi && multi.picId}`);

  const r3 = await post(`${APP}/api/library/covers/backfill`, {});
  check('没有待补时不会空跑', r3.total === 0 && r3.running === false, `total=${r3.total} running=${r3.running}`);

  const r4 = await post(`${APP}/api/library/covers/backfill`, { force: true, limit: 2, gapMs: 40 });
  check('force=1 才重跑已有封面的条目', r4.total === 2, `total=${r4.total}`);
  await waitFor(async () => {
    const s = await fillStatus();
    return s.running === false && s.done >= 2 ? s : null;
  }, { label: 'force 重跑完成', timeout: 20000 });
  const st3 = await fillStatus();
  check('force 重跑后仍不重复计数', st3.picIdCount === 7, `picIdCount=${st3.picIdCount}`);

  // ---------- ④ 封面接口 + 磁盘缓存（用户要的是"都存下来"，不能每次回源） ----------
  const coversDir = path.join(DATA_DIR, 'covers');
  const qqFiles = () => (fs.existsSync(coversDir)
    ? fs.readdirSync(coversDir).filter((f) => f.startsWith('qq-')) : []);
  check('回填时顺手把封面图落盘了', qqFiles().length >= 1, qqFiles().join(','));

  const coverUrl = `${APP}/api/cover?id=albm`;
  const s0 = await stats();
  const c0 = await fetch(coverUrl);
  const buf0 = Buffer.from(await c0.arrayBuffer());
  const s0b = await stats();
  check('封面接口返回图片', c0.ok && /image\//.test(c0.headers.get('content-type') || ''),
    `${c0.status} ${c0.headers.get('content-type')} ${buf0.length}B`);
  check('有缓存时完全不回源 CDN', Number(s0b.cover || 0) === Number(s0.cover || 0),
    `CDN ${s0.cover} → ${s0b.cover}`);

  // 把缓存删掉 → 必须重新回源并重新落盘（模拟"新装机器"
  fs.rmSync(coversDir, { recursive: true, force: true });
  const c1 = await fetch(coverUrl);
  const buf1 = Buffer.from(await c1.arrayBuffer());
  const s1 = await stats();
  check('缓存缺失时回源 CDN', Number(s1.cover || 0) === Number(s0.cover || 0) + 1,
    `CDN ${s0.cover} → ${s1.cover}`);
  check('回源后重新落盘', qqFiles().length >= 1, qqFiles().join(','));
  check('回源内容正确', c1.ok && buf1.length === buf0.length, `${buf1.length}B`);

  const c2 = await fetch(coverUrl);
  const buf2 = Buffer.from(await c2.arrayBuffer());
  const s2 = await stats();
  check('第二次请求走磁盘缓存，不再打 CDN', Number(s2.cover || 0) === Number(s1.cover || 0),
    `CDN ${s1.cover} → ${s2.cover}`);
  check('缓存内容与首次一致', buf2.equals(buf0), `${buf2.length}B`);

  // 本地条目按 key 取封面：没有内嵌图 + 已有 picId → 直接走磁盘缓存
  const oneLocal = (d.items || []).find((x) => x.picId);
  const c3 = await fetch(`${APP}/api/cover?local=${encodeURIComponent(oneLocal.key)}`);
  check('曲库条目按 key 也能取到封面', c3.ok, `${c3.status}`);

  // ---------- ⑤ stop ----------
  const r5 = await post(`${APP}/api/library/covers/backfill`, { force: true, gapMs: 5000 });
  const r6 = await post(`${APP}/api/library/covers/stop`, {});
  check('能中途停止回填', r5.running === true && (r6.stopping === true || r6.running === false),
    `started=${r5.running} stopping=${r6.stopping}`);
  await waitFor(async () => !(await fillStatus()).running, { label: '停止生效', timeout: 20000 });
  check('停止后任务不再运行', (await fillStatus()).running === false);

  const okAll = results.filter((r) => r.ok).length;
  console.log(`\n结果：${okAll}/${results.length} 通过，${results.length - okAll} 失败`);
  if (okAll !== results.length) {
    console.log('失败项：');
    for (const r of results.filter((x) => !x.ok)) console.log('  - ' + r.name + (r.detail ? ' — ' + r.detail : ''));
  }
  await cleanup();
  process.exit(okAll === results.length ? 0 : 1);
}

main().catch(async (e) => {
  console.error('测试崩溃：', e && e.stack ? e.stack : e);
  await cleanup();
  process.exit(1);
});
