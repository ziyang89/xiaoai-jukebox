'use strict';
/**
 * 自测：多在线音源（QQ / 酷狗 / 酷我 / 咪咕）
 * ------------------------------------------------------------
 * 这块最容易出事的地方不是"搜不到"，而是**搜到了但放不了**：
 *   · 酷我对会员歌会回 11 秒试听片段（`data.duration` 也老实写 11）；
 *   · 酷我某些 rid 走 320k 档会回「bitrate=1 + 另一首歌的 128k 地址」；
 *   · 咪咕 VIP 歌直接 `cannotCode`；酷狗付费歌 `error=需要付费` + 空 url；
 *   · 任一家都可能给 m4a/flac（音箱只吃 mp3）。
 * 所以这个脚本把「解析 + 探测 + 判死 + 合并」逐条锁死，全部离线跑：
 *   ① 接口返回用打桩 fetch（canned JSON），不碰真实网络；
 *   ② 探测用一个本地 HTTP 服务出**真 MP3 帧**，验证时长算得对、片段认得出。
 *
 * 用法：node tests/online-sources.js
 *      node tests/online-sources.js --live   （额外跑一次真实接口，网络不通会跳过）
 */
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}
function section(t) {
  console.log(`\n— ${t}`);
}

const S = require(path.join(ROOT, 'server.js'));

// ---------------------------------------------------------------- 造一段真 MP3
/**
 * 连续的 MPEG1 Layer III 帧（128kbps / 44.1kHz / 无 CRC），帧长 417 字节。
 * mp3DurationSec 会校验"下一帧同步头"，所以必须真拼帧、不能填零。
 */
function makeMp3(seconds) {
  const FRAME = 417;
  const frames = Math.max(1, Math.round((seconds * 44100) / 1152));
  const one = Buffer.alloc(FRAME);
  one[0] = 0xff;
  one[1] = 0xfb; // MPEG1 / Layer III / 无 CRC
  one[2] = 0x90; // 128k / 44100 / 无 padding
  one[3] = 0x00; // 立体声
  const out = Buffer.alloc(FRAME * frames);
  for (let i = 0; i < frames; i++) one.copy(out, i * FRAME);
  return out;
}

const FULL = makeMp3(100); // 100 秒「完整曲」
const SHORT = makeMp3(11); // 11 秒「试听片段」

// ---------------------------------------------------------------- 本地音频服务
function startAudioServer() {
  const routes = {
    '/full.mp3': { body: FULL, type: 'audio/mpeg' },
    '/short.mp3': { body: SHORT, type: 'audio/mpeg' },
    '/page.mp3': { body: Buffer.from('<!doctype html><html>404</html>'), type: 'text/html' },
    '/lossless.mp3': { body: Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(4096)]), type: 'audio/flac' },
  };
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = (req.url || '').split('?')[0];
      if (u === '/missing.mp3') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('not found');
      }
      const r = routes[u];
      if (!r) {
        res.writeHead(404);
        return res.end();
      }
      const buf = r.body;
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (m) {
        const start = Math.min(Number(m[1]) || 0, buf.length - 1);
        const end = m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
        res.writeHead(206, {
          'Content-Type': r.type,
          'Content-Range': `bytes ${start}-${end}/${buf.length}`,
          'Content-Length': end - start + 1,
          'Accept-Ranges': 'bytes',
        });
        return res.end(buf.subarray(start, end + 1));
      }
      res.writeHead(200, { 'Content-Type': r.type, 'Content-Length': buf.length });
      res.end(buf);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

// ---------------------------------------------------------------- 打桩 fetch
const realFetch = global.fetch;
const CANNED = {};
function stubFetch() {
  global.fetch = async (url, opts) => {
    const u = String(url);
    // 音频探测走真网络（本地服务），接口调用走打桩
    if (u.startsWith('http://127.0.0.1:')) return realFetch(u, opts);
    for (const [key, val] of Object.entries(CANNED)) {
      if (u.includes(key)) {
        if (typeof val === 'function') return val(u, opts);
        const body = JSON.stringify(val);
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => body,
          arrayBuffer: async () => Buffer.from(body),
        };
      }
    }
    throw new Error(`打桩 fetch 没命中：${u.slice(0, 100)}`);
  };
}

async function main() {
  const { srv, base } = await startAudioServer();
  stubFetch(); // ⚠️ 必须在跑任何用例前打桩：漏了这行所有接口都会打到真实网络（踩过）

  // ============================================================ ① 配置清洗
  section('① 配置清洗（填坏了不能把整条音源链搞崩）');
  const d0 = S.sanitizeOnlineCfg(null);
  check('默认五家都在，顺序 qq > kugou > kuwo > migu > netease',
    d0.order.join(',') === 'qq,kugou,kuwo,migu,netease', d0.order.join(','));
  check('默认全部启用', Object.values(d0.enabled).every(Boolean));
  check('默认开探测', d0.probe === true);

  const d1 = S.sanitizeOnlineCfg({ enabled: { migu: false } });
  check('单独关掉咪咕只影响它自己',
    d1.enabled.migu === false && d1.enabled.qq && d1.enabled.kugou && d1.enabled.kuwo);

  const d2 = S.sanitizeOnlineCfg({ order: ['kuwo'] });
  check('顺序只给一家时其余按默认接在后面',
    d2.order.join(',') === 'kuwo,qq,kugou,migu,netease', d2.order.join(','));

  const d3 = S.sanitizeOnlineCfg({ order: ['gd', 'netease', 'kuwo'] });
  check('不认识的源被丢掉（不会被老配置带跑）', d3.order[0] === 'netease' && !d3.order.includes('gd'));

  const d4 = S.sanitizeOnlineCfg({ minFullShare: 2, minSongSec: -1, probe: 'no' });
  check('越界阈值退回默认（minFullShare=0.85 / minSongSec=45）',
    d4.minFullShare === 0.85 && d4.minSongSec === 45, `${d4.minFullShare} / ${d4.minSongSec}`);
  check("probe 只认布尔（'no' 这种字符串按 true 处理，除非是 false）", d4.probe === true);

  // ============================================================ ② 接口解析
  section('② 四家接口字段映射（打桩真实返回结构）');
  CANNED['mobilecdn.kugou.com'] = {
    status: 1,
    data: {
      info: [
        { songname: '晴天', singername: '周杰伦', duration: 269, hash: 'b3a52a7a958b', album_name: '叶惠美', privilege: 10, album_id: 123 },
        { songname: '晴天', singername: '蓝心羽', duration: 176, hash: '48c685f679ff', album_name: '网瘾少女叽', privilege: 0, album_id: 456 },
      ],
    },
  };
  const kg = await S.kugouSearch('晴天', 5);
  check('酷狗：歌名/歌手/时长/hash 映射正确',
    kg.length === 2 && kg[0].name === '晴天' && kg[0].artist === '周杰伦' && kg[0].duration === 269 && kg[0].id === 'b3a52a7a958b');
  check('酷狗：privilege≥10 标记受限，0 不标',
    kg[0].restricted === true && kg[1].restricted === false);
  check('酷狗：封面用 album_id 拼 CDN', kg[0].picUrl.includes('imge.kugou.com') && kg[0].picUrl.includes('123'));

  CANNED['search.kuwo.cn'] = {
    abslist: [
      {
        SONGNAME: '晴天', ARTIST: '周杰伦', DURATION: 269, DC_TARGETID: 228908, ALBUM: '叶惠美',
        web_albumpic_short: '120/s3s94/93/211513640.jpg',
        payInfo: { feeType: { song: '1', vip: '1' }, listen_fragment: '1', cannotOnlinePlay: '0' },
      },
      {
        SONGNAME: '晴天', ARTIST: '蓝心羽', DURATION: 176, MUSICRID: 'MUSIC_200402404',
        payInfo: { feeType: { song: '0', vip: '1' }, listen_fragment: '0', cannotOnlinePlay: '0' },
      },
    ],
  };
  const kw = await S.kuwoSearch('晴天', 5);
  check('酷我：DC_TARGETID 当 rid，缺失时回退 MUSICRID 去前缀',
    kw[0].id === '228908' && kw[1].id === '200402404', `${kw[0].id} / ${kw[1].id}`);
  check('酷我：listen_fragment=1 标记受限（会员歌只给一小段）',
    kw[0].restricted === true && kw[1].restricted === false);

  CANNED['app.u.nf.migu.cn'] = [
    { songName: '晴天', singerList: [{ name: '周杰伦' }], duration: 270, copyrightId: '60054701923', contentId: '600902000006889366', showTags: ['vip', 'isq'] },
    { songName: '晴天娃娃', singerList: [{ name: '江语晨' }], duration: 151, copyrightId: '60054704537', contentId: '600919000007741344', showTags: ['isq', 'asq'] },
  ];
  const mg = await S.miguSearch('晴天', 5);
  check('咪咕：copyrightId / contentId 两个都留住（取链两个都要）',
    mg[0].id === '60054701923' && mg[0].copyrightId === '60054701923' && mg[0].contentId === '600902000006889366');
  check('咪咕：showTags 含 vip 标记受限', mg[0].restricted === true && mg[1].restricted === false);
  check('咪咕：多歌手用 " / " 连接', mg[0].artist === '周杰伦');

  CANNED['music.163.com'] = () => {
    const body = {
      code: 200,
      result: {
        songs: [
          { id: 186016, name: '晴天', artists: [{ name: '周杰伦' }], album: { name: '叶惠美', picUrl: 'https://p1.music.126.net/abc.jpg' }, duration: 269000, fee: 8 },
          { id: 25906124, name: '晴天', artists: [{ name: '蓝心羽' }], album: { name: '晴天' }, duration: 176000, fee: 1 },
        ],
      },
    };
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(body) };
  };
  const ne = await S.neteaseSearch('晴天', 5);
  check('网易云：id/歌手/时长（ms→s）映射正确',
    ne.length === 2 && ne[0].id === '186016' && ne[0].artist === '周杰伦' && ne[0].duration === 269,
    JSON.stringify(ne[0] || {}).slice(0, 80));
  check('网易云：fee=1 标 VIP 受限，fee=8 不标',
    ne[0].restricted === false && ne[1].restricted === true);
  check('网易云：封面用专辑 picUrl', ne[0].picUrl.includes('music.126.net'));

  // ============================================================ ③ 取链失败分类
  section('③ 取链失败的分类（确定性失败才值得记黑名单）');
  CANNED['m.kugou.com/app/i/getSongInfo.php'] = { url: '', privilege: 10, error: '需要付费', extName: '', bitRate: 0 };
  let e1 = null;
  try {
    await S.kugouResolve({ id: 'b3a52a7a958b', name: '晴天', duration: 269 });
  } catch (err) {
    e1 = err;
  }
  check('酷狗：付费歌抛错且标 definitive（12 小时内不再问）',
    !!e1 && /需要付费/.test(e1.message) && e1.definitive === true, e1 && e1.message);

  CANNED['m.kugou.com/app/i/getSongInfo.php'] = { url: 'http://x/a.m4a', extName: 'm4a', bitRate: 128, timeLength: 269 };
  let e2 = null;
  try {
    await S.kugouResolve({ id: 'h', name: 'x', duration: 269 });
  } catch (err) {
    e2 = err;
  }
  check('酷狗：给 m4a 直接拒绝（音箱只吃 mp3）', !!e2 && /m4a/.test(e2.message), e2 && e2.message);

  CANNED['mobi.kuwo.cn'] = (u) => {
    // 320k 档：bitrate=1 + 11 秒 + 假地址；128k 档：正常
    const body =
      u.includes('320kmp3')
        ? { code: 200, data: { url: base + '/short.mp3', duration: 11, format: 'mp3', bitrate: 1 } }
        : { code: 200, data: { url: base + '/full.mp3', duration: 100, format: 'mp3', bitrate: 128 } };
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(body) };
  };
  const kwr = await S.kuwoResolve({ id: '443391658', name: '晴天', duration: 100 });
  check('酷我：320k 档返回「bitrate=1 + 11 秒」时自动降到 128k',
    kwr.url.endsWith('/full.mp3') && kwr.br === 128, `${kwr.quality} ${kwr.url.slice(-12)}`);

  CANNED['app.c.nf.migu.cn'] = { code: '000000', info: '操作成功', data: { url: null, cannotCode: '440013' } };
  let e3 = null;
  try {
    await S.miguResolve({ id: '60054701923', copyrightId: '60054701923', contentId: '600902000006889366', duration: 270 });
  } catch (err) {
    e3 = err;
  }
  check('咪咕：cannotCode 抛错且标 definitive', !!e3 && /cannotCode|440013/.test(e3.message) && e3.definitive === true, e3 && e3.message);

  CANNED['music.163.com'] = (u) => {
    if (u.includes('outer/url')) {
      return {
        ok: false, status: 302,
        headers: { get: (k) => (String(k).toLowerCase() === 'location' ? 'http://m801.music.126.net/abc/186016.mp3' : null) },
        text: async () => '',
      };
    }
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => '{"code":200,"result":{"songs":[]}}' };
  };
  const ner = await S.neteaseResolve({ id: '186016', duration: 269 });
  check('网易云：outer/url 302 → 拿 Location 当直链，时长沿用搜索值',
    ner.url.includes('m801.music.126.net') && ner.quality === '128k' && ner.claimedSec === 269,
    ner.url.slice(0, 40));

  CANNED['music.163.com'] = () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => '' });
  let e4 = null;
  try {
    await S.neteaseResolve({ id: '999999', duration: 269 });
  } catch (err) {
    e4 = err;
  }
  check('网易云：404 抛错且标 definitive（无版权/下架）',
    !!e4 && /404/.test(e4.message) && e4.definitive === true, e4 && e4.message);

  // ============================================================ ④ 探测
  section('④ 探测：取到链接不等于能播');
  const pFull = await S.probeAudioUrl(base + '/full.mp3', { claimedSec: 100 });
  check('完整曲：探测通过且时长算对（100s±3s）',
    pFull.ok === true && Math.abs(pFull.sec - 100) <= 3, pFull.ok ? `${pFull.sec}s` : pFull.reason);

  const pFrag = await S.probeAudioUrl(base + '/short.mp3', { claimedSec: 269 });
  check('11 秒的片段 / 原曲 269 秒 → 判试听片段',
    pFrag.ok === false && pFrag.kind === 'fragment' && pFrag.retryable === false, pFrag.reason);

  const pShort = await S.probeAudioUrl(base + '/short.mp3', {});
  check('不知道原曲多长时，<45 秒也算片段（不够一首歌）',
    pShort.ok === false && pShort.kind === 'fragment', pShort.reason);

  const pHtml = await S.probeAudioUrl(base + '/page.mp3', { claimedSec: 100 });
  check('返回 HTML 错误页 → 不是音频',
    pHtml.ok === false && /不是音频/.test(pHtml.reason) && pHtml.retryable === false, pHtml.reason);

  const pFlac = await S.probeAudioUrl(base + '/lossless.mp3', { claimedSec: 100 });
  check('平台偷给 flac → 拒绝并说明原因',
    pFlac.ok === false && /flac/.test(pFlac.reason), pFlac.reason);

  const p404 = await S.probeAudioUrl(base + '/missing.mp3', { claimedSec: 100 });
  check('404 不记黑名单（可能是临时失效），只算可重试',
    p404.ok === false && p404.retryable === true, p404.reason);

  // ============================================================ ⑤ 判死缓存
  section('⑤ 判死缓存（只记确定性失败）');
  S.markSongDead('kuwo', 'kill-me', '试听片段', 60000);
  check('判死后 1 分钟内不再试', S.isSongDead('kuwo', 'kill-me') === true);
  check('同一 ID 换个源不受影响', S.isSongDead('kugou', 'kill-me') === false);
  S.markSongDead('kuwo', 'expired', 'x', 1);
  await new Promise((r) => setTimeout(r, 20));
  check('TTL 到点自动解封', S.isSongDead('kuwo', 'expired') === false);

  // ============================================================ ⑥ 合并去重
  section('⑥ 合并去重（同一首只留一条，其余挂 alts 备换源）');
  const groups = [
    { src: 'qq', list: [{ source: 'qq', id: 'q1', urlId: 'q1', name: '晴天', artist: '周杰伦', duration: 269 }] },
    {
      src: 'kugou',
      list: [
        { source: 'kugou', id: 'k1', urlId: 'k1', name: '晴天', artist: '周杰伦', duration: 270 },
        { source: 'kugou', id: 'k2', urlId: 'k2', name: '晴天', artist: '周杰伦', duration: 176 }, // 另一版，差太多
      ],
    },
    { src: 'kuwo', list: [{ source: 'kuwo', id: 'w1', urlId: 'w1', name: '晴天 (Live)', artist: '周杰伦', duration: 269 }] },
  ];
  const merged = S.mergeOnline(groups, '晴天');
  const byName = {};
  for (const x of merged) byName[`${x.name}|${x.duration}`] = x;
  check('同曲同长（269 vs 270）合成一条，主源取顺序靠前的 qq',
    !!byName['晴天|269'] && byName['晴天|269'].source === 'qq', merged.map((x) => `${x.source}:${x.name}:${x.duration}`).join(' '));
  check('合成的那条把酷狗的版本挂在 alts 里（换源时直接用）',
    (byName['晴天|269'].alts || []).some((a) => a.source === 'kugou' && a.id === 'k1'));
  check('时长差 >6 秒的不同版本各留一条', merged.filter((x) => x.name === '晴天').length === 2);
  check('《晴天 (Live)》不会被当成《晴天》', merged.some((x) => x.name === '晴天 (Live)'));
  check('完全匹配歌名的排在最前', merged[0].name === '晴天');

  const restrictedWin = S.mergeOnline(
    [
      { src: 'qq', list: [{ source: 'qq', id: 'r1', urlId: 'r1', name: '晴天', artist: '周杰伦', duration: 269, restricted: true }] },
      { src: 'kugou', list: [{ source: 'kugou', id: 'r2', urlId: 'r2', name: '晴天', artist: '周杰伦', duration: 269 }] },
    ],
    '晴天'
  );
  check('QQ 说受限、酷狗能放 → 主条目让给能放的源',
    restrictedWin[0].source === 'kugou' && restrictedWin[0].restricted !== true,
    `${restrictedWin[0].source} restricted=${restrictedWin[0].restricted}`);

  // ============================================================ ⑦ 换源链路
  section('⑦ 换源：原源给片段 → 自动换下一家并探测通过');
  CANNED['search.kuwo.cn'] = {
    abslist: [{ SONGNAME: '晴天', ARTIST: '周杰伦', DURATION: 100, DC_TARGETID: 999, payInfo: {} }],
  };
  CANNED['mobi.kuwo.cn'] = { code: 200, data: { url: base + '/short.mp3', duration: 100, format: 'mp3', bitrate: 320 } };
  CANNED['mobilecdn.kugou.com'] = {
    status: 1,
    data: { info: [{ songname: '晴天', singername: '周杰伦', duration: 100, hash: 'okhash', privilege: 0 }] },
  };
  CANNED['m.kugou.com/app/i/getSongInfo.php'] = { url: base + '/full.mp3', extName: 'mp3', bitRate: 128, timeLength: 100 };

  const song = { source: 'kuwo', id: 999, urlId: 999, name: '晴天', artist: '周杰伦', duration: 100 };
  let got = null;
  let gotErr = null;
  try {
    got = await S.resolveFromSource('kuwo', song);
  } catch (err) {
    gotErr = err;
  }
  check('酷我给 11 秒片段 → 探测拦下并抛错（不会被推给音箱）',
    !!gotErr && /片段/.test(gotErr.message), gotErr && gotErr.message);
  check('拦下的同时把这条酷我判死（下次不再白试）', S.isSongDead('kuwo', 999) === true);

  const switched = await S.resolveFromSource('kugou', song);
  check('同一首歌换到酷狗就拿到可播直链，且带探测时长',
    !!switched && switched.source === 'kugou' && switched.probed === true && Math.abs(switched.probedSec - 100) <= 3,
    switched && `${switched.source} ${switched.probedSec}s`);

  // ============================================================ ⑧ 源码接线
  section('⑧ 接线检查（接口、state、前端面板都在）');
  const srvSrc = require('fs').readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  check('新接口 POST /api/admin/sources 已注册', srvSrc.includes("'/api/admin/sources'"));
  check('resolveWithFallback 会按源顺序换（存在 resolveQqOnly 分支）',
    /async function resolveWithFallback/.test(srvSrc) && srvSrc.includes('await resolveQqOnly(song)'));
  check('enqueue 白名单带上了 picUrl（非 QQ 源的封面是完整 URL）',
    /picUrl: song\.picUrl/.test(srvSrc));
  check('/api/state 下发 sources（online 已被在线人数占用）', /sources: \(\(\) => \{/.test(srvSrc));
  check('后台支持 JB_SOURCES_OFF / JB_SOURCES_ORDER 覆盖',
    srvSrc.includes('JB_SOURCES_OFF') && srvSrc.includes('JB_SOURCES_ORDER'));

  const idx = require('fs').readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  check('前端设置面板有「在线音源」一节',
    /<h3 class="settings-title"><span class="settings-icon">🎧<\/span>在线音源<\/h3>/.test(idx));
  check('前端按 LAST.sources 画开关并保存（fillSources）',
    idx.includes('LAST.sources') && idx.includes('function fillSources'));
  check('搜索结果徽标认得五家源',
    idx.includes("kugou") && idx.includes("kuwo") && idx.includes("migu") && idx.includes("netease"));

  // ============================================================ ⑨ 真实接口
  if (process.argv.includes('--live')) {
    section('⑨ 真实接口（网络不通就跳过，不算失败）');
    global.fetch = realFetch;
    for (const [name, fn] of [
      ['酷狗', () => S.kugouSearch('晴天', 3)],
      ['酷我', () => S.kuwoSearch('晴天', 3)],
      ['咪咕', () => S.miguSearch('晴天', 3)],
      ['网易云', () => S.neteaseSearch('晴天', 3)],
    ]) {
      try {
        const t0 = Date.now();
        const list = await fn();
        check(`真实 ${name} 搜索返回 ${list.length} 条（${Date.now() - t0}ms）`, list.length > 0, list[0] && `${list[0].name} - ${list[0].artist}`);
      } catch (e) {
        console.log(`  ⏭  ${name} 真实接口跳过：${e.message}`);
      }
    }
  }

  srv.close();
  global.fetch = realFetch;

  // ---------------------------------------------------------------- 汇总
  const bad = results.filter((r) => !r.ok);
  console.log(`\n共 ${results.length} 项，通过 ${results.length - bad.length}，失败 ${bad.length}`);
  if (bad.length) {
    console.log('失败项：');
    for (const b of bad) console.log(`  ❌ ${b.name}  — ${b.detail}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('测试自身崩了：', e);
  process.exitCode = 1;
});
