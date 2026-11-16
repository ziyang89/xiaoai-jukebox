'use strict';
/**
 * 模拟 QQ 音乐 musics.fcg（给 QQ 自建音源的离线测试用）
 *
 * 它做三件事：
 *   ① 校验签名 —— 用 server.js 里同一份 qqSign 复算，对不上就记 badSign（证明我们签的是发出去的那份 body）
 *   ② 按 module 分发：搜索返回 3 首带 media_mid 的歌；取链按 filename 前缀返回对应的 purl
 *   ③ 提供 /audio/<file> 供下载（带 Range，和真实 CDN 一样）
 *
 * 故障注入（复现真实会遇到的情况）：
 *   POST /__mode {"searchCode":2000}          → 两个搜索通道**都**回错误码（= 音源整体不可用）
 *   POST /__mode {"signCode":2000}            → 只有**签名通道**坏，免签名兜底仍可用（验兜底）
 *   POST /__mode {"vkeyCode":2000}            → 取链接口回错误码（签名/凭据问题）
 *   POST /__mode {"emptyPurl":true}           → 取链成功但 purl 为空（= 没版权/会员不够）
 *   POST /__mode {"denyQuality":["320k"]}     → 指定音质档位拿不到链，用来验降级
 *   POST /__mode {"clear":true}               → 全部恢复
 *   POST /__mode {"toplistCode":2000}        → 榜单接口回错误码（模拟接口变更/风控）
 *   POST /__mode {"suggestCode":2000}        → 搜索建议失败（前端应静默，不影响搜索）
 *   POST /__mode {"singerCode":2000}         → 歌手热歌失败
 *
 * 同时模拟两种上游形态：
 *   /cgi-bin/musics.fcg              ← 需要 QMWSign 签名（主通道）
 *   /soso/fcgi-bin/client_search_cp  ← 免签名（兜底）/ /splcloud/fcgi-bin/smartbox_new.fcg（搜索建议）
 *
 * GET /__stats → { search, unsignedSearch, suggest, singer, vkey, toplistLists, toplistDetail, badSign, ... }
 *
 * 环境变量：MOCK_QQ_PORT（默认 58097）
 */
const http = require('http');

const PORT = Number(process.env.MOCK_QQ_PORT || 58097);

/** 结构合法的静音 MP3（ID3v2 头 + MPEG1 Layer3 帧） */
function makeMp3(targetBytes = 300000) {
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const frame = Buffer.alloc(417);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x64;
  const frames = [];
  let total = id3.length;
  while (total < targetBytes) {
    frames.push(frame);
    total += frame.length;
  }
  return Buffer.concat([id3, ...frames]);
}
const MP3 = makeMp3();

/** 专辑封面占位（SOI + APP0 + EOI）：服务端只按字节流处理，不校验可解码性 */
const COVER = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');

/** 1×1 透明 PNG，补零到 368 字节（只为过 server 的 "200 字节下限" 校验） */
const QR_PNG = (() => {
  const b = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+eFQAAAAASUVORK5CYII=',
    'base64'
  );
  return Buffer.concat([b, Buffer.alloc(Math.max(0, 368 - b.length))]);
})();

/** 独立实现的 hash33（**故意不复用 server 的**，否则算法写错也测不出来） */
function hash33Local(s) {
  let e = 0;
  for (let i = 0; i < String(s).length; i++) e += (e << 5) + String(s).charCodeAt(i);
  return 2147483647 & e;
}

const mode = {
  searchCode: 0,
  signCode: 0, // 只有签名通道坏（免签名兜底仍可用）
  vkeyCode: 0,
  emptyPurl: false,
  denyQuality: [],
  toplistCode: 0,
  suggestCode: 0,
  singerCode: 0,
  denyMid: [],
  songs: null,
  /** 扫码状态：ok / waiting / scanned / expired */
  qr: 'ok',
  /** 扫码成功但换不到 p_skey */
  noPskey: false,
  /** ptqrshow 回 HTML 错误页（模拟被风控） */
  qrNotPng: false,
  /** 账号信息接口强制回错误码（1000 = 未登录 / key 失效） */
  accountCode: 0,
};
const stats = {
  search: 0, vkey: 0, toplistLists: 0, toplistDetail: 0,
  badSign: 0, lastFiles: [], lastAuthst: '', lastUin: '', lastTopId: null, lastTopNum: null,
  /** 取链请求过的 songmid（按顺序累积）——用来断言"到底试了哪个版本" */
  vkeyMids: [],
  /** 音频下载次数与文件名 —— 用来断言"同一首没被下两遍" */
  audio: 0, audioFiles: [],
  /** 兜底通道 / 新接口的调用次数 —— 用来断言"什么时候走了兜底" */
  unsignedSearch: 0, suggest: 0, singer: 0,
  /** 扫码：二维码生成次数 / ptqrtoken 算错的次数 */
  qrShows: 0, badToken: 0,
  /** 账号信息查询次数（判 key 有效性的那个接口） */
  account: 0,
  /** 专辑封面 CDN 被回源的次数 —— 用来断言"第二次走磁盘缓存、没再打 CDN" */
  cover: 0,
};

/** 榜单 mock：曲目故意和搜索用同一套 mid/media，取链逻辑不用另写一份 */
// 真实 QQ 音乐有 30 个榜、分 6 个组 —— mock 也照这个规模造，否则截图看不出分组/滚动效果
const TOP_LISTS = [
  ...[26, 62, 4, 27, 3].map((topId, i) => ({ topId, group: '巅峰榜', title: ['热歌榜', '飙升榜', '新歌榜', '流行指数榜', '说唱榜'][i] })),
  ...[5, 6, 7, 8, 9].map((topId, i) => ({ topId, group: '地区榜', title: ['内地榜', '港台榜', '欧美榜', '韩国榜', '日本榜'][i] })),
  ...[10, 11, 12, 13, 14].map((topId, i) => ({ topId, group: '主题榜', title: ['网络歌曲榜', '影视金曲榜', '动漫榜', '游戏榜', '经典老歌榜'][i] })),
  ...[15, 16, 17, 18, 19].map((topId, i) => ({ topId, group: '场景榜', title: ['通勤路上', '深夜电台', '运动燃脂', '睡前轻音乐', '咖啡时间'][i] })),
  ...[20, 21, 22, 23, 24].map((topId, i) => ({ topId, group: '风格榜', title: ['摇滚榜', '民谣榜', '电音榜', '古风榜', '爵士榜'][i] })),
  ...[28, 29, 30, 31, 32].map((topId, i) => ({ topId, group: '电台榜', title: ['私人FM热播', '会员尊享榜', '每日推荐', '新歌速递', '编辑精选'][i] })),
];
const TOP_GROUPS = [...new Set(TOP_LISTS.map((x) => x.group))];
// 截图要给人看，用真实感的歌名（纯文案，不影响任何断言）；超过一圈加后缀保证不重名
const TOP_SEED = [
  ['起风了', '买辣椒也用券'], ['孤勇者', '陈奕迅'], ['夜空中最亮的星', '逃跑计划'],
  ['晴天', '周杰伦'], ['漠河舞厅', '柳爽'], ['向云端', '小霞'],
  ['我记得', '赵雷'], ['罗刹海市', '刀郎'], ['花海', '周杰伦'],
  ['一路生花', '温奕心'], ['稻香', '周杰伦'], ['海底', '一支榴莲'],
];
function topSongs(num) {
  return Array.from({ length: Math.max(1, num) }).map((_, i) => {
    const [title, artist] = TOP_SEED[i % TOP_SEED.length];
    const round = Math.floor(i / TOP_SEED.length);
    const name = round ? `${title}（${['Live', 'Remix', '现场版', '伴奏'][round - 1] || '版本' + round}）` : title;
    return {
      name,
      singer: [{ name: artist }],
      mid: `qqt${i}`,
      file: { media_mid: `qqtm${i}`, size_320mp3: 1, size_flac: 1 },
      interval: 180 + i,
      album: { name: `《${title}》` },
    };
  });
}

/** 复算签名：从 server.js 借同一份实现（模拟"服务端校验"，比自写一遍更有意义） */
let qqSign = null;
try {
  qqSign = require('../server.js').qqSign;
} catch {
  /* 拿不到就只检查 sign 是否存在 */
}

function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (d) => (s += d));
    req.on('end', () => resolve(s));
  });
}

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

/** 按 filename 前缀反推音质档位：M500=128k M800=320k F000=flac */
function qualityOf(filename) {
  if (filename.startsWith('F000')) return 'flac';
  if (filename.startsWith('M800')) return '320k';
  if (filename.startsWith('M500')) return '128k';
  return '?';
}

http
  .createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');

    // ---- 音频下载（模拟 CDN）
    if (u.pathname.startsWith('/audio/')) {
      stats.audio += 1;
      stats.audioFiles.push(u.pathname.slice('/audio/'.length));
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
      if (m) {
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(Number(m[2]), MP3.length - 1) : MP3.length - 1;
        res.writeHead(206, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': end - start + 1,
          'Content-Range': `bytes ${start}-${end}/${MP3.length}`,
          'Accept-Ranges': 'bytes',
        });
        return res.end(MP3.slice(start, end + 1));
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': MP3.length, 'Accept-Ranges': 'bytes' });
      return res.end(MP3);
    }

    // ---- 专辑封面 CDN（T002R300x300M000<album.mid>.jpg）
    //      真实 CDN 是 y.gtimg.cn，测试里用 JB_QQ_CDN 指过来，绝不碰公网
    if (u.pathname.startsWith('/music/photo_new/')) {
      stats.cover += 1;
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': COVER.length });
      return res.end(COVER);
    }

    // ---- 故障注入 / 统计
    if (u.pathname === '/__mode') {
      if (req.method === 'POST') {
        const b = JSON.parse((await readBody(req)) || '{}');
        if (b.clear) {
          mode.searchCode = 0;
          mode.signCode = 0;
          mode.vkeyCode = 0;
          mode.emptyPurl = false;
          mode.denyQuality = [];
          mode.toplistCode = 0;
          mode.suggestCode = 0;
          mode.singerCode = 0;
          mode.denyMid = [];
          mode.songs = null;
        }
        if (b.searchCode != null) mode.searchCode = Number(b.searchCode);
        if (b.signCode != null) mode.signCode = Number(b.signCode);
        if (b.suggestCode != null) mode.suggestCode = Number(b.suggestCode);
        if (b.singerCode != null) mode.singerCode = Number(b.singerCode);
        if (b.vkeyCode != null) mode.vkeyCode = Number(b.vkeyCode);
        if (b.emptyPurl != null) mode.emptyPurl = !!b.emptyPurl;
        if (Array.isArray(b.denyQuality)) mode.denyQuality = b.denyQuality.slice();
        if (b.toplistCode != null) mode.toplistCode = Number(b.toplistCode);
        // 按 songmid 单独拒绝取链（模拟"这个版本要会员，另一个版本免费"）
        if (Array.isArray(b.denyMid)) mode.denyMid = b.denyMid.map(String);
        // 自定义搜索结果（用来注入翻唱、验证"绝不换翻唱"的硬闸门）
        if (b.songs === null) mode.songs = null;
        if (Array.isArray(b.songs)) mode.songs = b.songs.slice();
      }
      return send(res, 200, JSON.stringify(mode));
    }
    if (u.pathname === '/__stats') {
      if (req.method === 'POST') {
        const b = JSON.parse((await readBody(req)) || '{}');
        if (b.clear) {
          stats.search = 0;
          stats.vkey = 0;
          stats.toplistLists = 0;
          stats.toplistDetail = 0;
          stats.badSign = 0;
          stats.lastFiles = [];
          stats.lastAuthst = '';
          stats.lastUin = '';
          stats.lastTopId = null;
          stats.lastTopNum = null;
          stats.vkeyMids = [];
          stats.audio = 0;
          stats.audioFiles = [];
          stats.unsignedSearch = 0;
          stats.suggest = 0;
          stats.singer = 0;
          stats.qrShows = 0;
          stats.badToken = 0;
          stats.account = 0;
        }
      }
      return send(res, 200, JSON.stringify({ ...stats, mode }));
    }

    // ---- 扫码登录链路（真实在 ssl.ptlogin2.qq.com / ptlogin2.graph.qq.com）
    //   测试用 JB_QQ_LOGIN_BASE 把登录域名指到这里
    if (u.pathname === '/ptqrshow') {
      stats.qrShows += 1;
      const qrsig = `MOCKQRSIG${stats.qrShows}${'x'.repeat(24)}`;
      // 被风控时真实接口会回 200 + HTML 错误页（cookie 照样会种上）—— 必须能被识别出来
      if (mode.qrNotPng) {
        res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': [`qrsig=${qrsig}; Path=/`] });
        return res.end('<html><body>系统繁忙，请稍后再试</body></html>');
      }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Set-Cookie': [`qrsig=${qrsig}; Path=/`] });
      return res.end(QR_PNG);
    }
    if (u.pathname === '/ptqrlogin') {
      const m = /qrsig=([^;]+)/.exec(req.headers.cookie || '');
      const token = String(u.searchParams.get('ptqrtoken') || '');
      if (!m) return send(res, 200, "ptuiCB('1','0','','0','没有 qrsig','')");
      // ⚠️ 这里用**独立实现**的 hash33 校验，而不是调 server 的那个 ——
      //    否则算法写错也会"自洽"，测不出问题
      if (String(hash33Local(m[1])) !== token) {
        stats.badToken += 1;
        return send(res, 200, "ptuiCB('1','0','','0','ptqrtoken 不对','')");
      }
      if (mode.qr === 'expired') return send(res, 200, "ptuiCB('65','0','','0','二维码已失效。','')");
      if (mode.qr === 'waiting') return send(res, 200, "ptuiCB('66','0','','0','','')");
      if (mode.qr === 'scanned') return send(res, 200, "ptuiCB('67','0','','0','','')");
      const base = `http://127.0.0.1:${PORT}`;
      return send(
        res,
        200,
        `ptuiCB('0','0','${base}/check_sig?mode=${mode.noPskey ? 'nopskey' : 'ok'}','0','登录成功！','')`
      );
    }
    if (u.pathname === '/check_sig') {
      // 扫了但换不到 p_skey（真实会遇到的诡异情况）
      if (u.searchParams.get('mode') === 'nopskey') return send(res, 200, 'no pskey here');
      res.writeHead(302, {
        Location: `http://127.0.0.1:${PORT}/login_jump`,
        'Set-Cookie': [
          'p_skey=Q_H_L_MOCK_P_SKEY_abcdef0123456789; Path=/; Domain=qq.com',
          'p_uin=o0732064274; Path=/; Domain=qq.com',
        ],
      });
      return res.end();
    }
    if (u.pathname === '/login_jump') return send(res, 200, 'login jump ok');

    // 扫码状态注入（waiting/scanned/expired/ok + noPskey）
    if (u.pathname === '/__qr') {
      if (req.method === 'POST') {
        const b = JSON.parse((await readBody(req)) || '{}');
        if (b.clear) {
          mode.qr = 'ok';
          mode.noPskey = false;
          mode.qrNotPng = false;
          mode.accountCode = 0;
        }
        if (b.state) mode.qr = String(b.state);
        if (b.noPskey != null) mode.noPskey = !!b.noPskey;
        if (b.notPng != null) mode.qrNotPng = !!b.notPng;
        if (b.accountCode != null) mode.accountCode = Number(b.accountCode);
      }
      return send(res, 200, JSON.stringify({ qr: mode.qr, noPskey: mode.noPskey, notPng: mode.qrNotPng, qrShows: stats.qrShows }));
    }

    // ---- 账号信息（musicu.fcg）：用来判断"这把 key 到底被不被承认"
    //   真机上这是**最关键的判据**：code 1000 = 未登录
    if (u.pathname === '/cgi-bin/musicu.fcg') {
      stats.account += 1;
      const raw = u.searchParams.get('data') || '';
      let data = {};
      try {
        data = JSON.parse(raw);
      } catch {}
      const keyInBody = String(data?.comm?.authst || '');
      const cookie = String(req.headers.cookie || '');
      const keyInCookie = /qm_keyst=([^;]+)/.exec(cookie);
      // mode.accountCode 可以强制回错误码（模拟 key 失效）
      if (mode.accountCode) return send(res, 200, JSON.stringify({ code: 0, req: { code: mode.accountCode } }));
      const hasKey = keyInBody || (keyInCookie && keyInCookie[1]);
      if (!hasKey) return send(res, 200, JSON.stringify({ code: 0, req: { code: 1000 } }));
      return send(
        res,
        200,
        JSON.stringify({
          code: 0,
          req: {
            code: 0,
            data: {
              nick: '测试号',
              vipInfo: { vip: 1, level: 8, expire: 1893456000 },
            },
          },
        })
      );
    }

    // ---- 免签名通道（真实是 c.y.qq.com，测试用 JB_QQ_C_API 指到同一个 mock）    //   ① 搜索兜底：只有 searchCode 能让它一起挂；signCode 只管签名通道
    if (u.pathname === '/soso/fcgi-bin/client_search_cp') {
      stats.unsignedSearch += 1;
      if (mode.searchCode) return send(res, 200, JSON.stringify({ code: mode.searchCode }));
      const kw = String(u.searchParams.get('w') || '').trim();
      const n = Math.max(1, Math.min(30, Number(u.searchParams.get('n')) || 3));
      // 字段名刻意按真实接口来：songmid / songname / albummid（**不是** mid / name / album.mid）
      const rows = Array.isArray(mode.songs) && mode.songs.length
        ? mode.songs.map((s, i) => ({
            songmid: String(s.mid || `qmid${i}`),
            media_mid: String(s.mediaMid || s.mid || `qmedia${i}`),
            songname: String(s.name || `未签名${i}`),
            singer: [{ name: String(s.artist || '未知'), mid: `usinger${i}` }],
            albumname: String(s.album || `《${s.name || '未签名'}》`),
            albummid: 'albm',
            interval: Number(s.duration) || 200 + i,
          }))
        : Array.from({ length: n }, (_, i) => {
            const base = kw.split(/\s+/)[0] || '测试';
            const ARTIST_OF = { 晴天: '周杰伦', 稻香: '周杰伦', 夜曲: '周杰伦', 七里香: '周杰伦', 青花瓷: '周杰伦' };
            const artist = ARTIST_OF[base] || ['毛不易', '陈奕迅', '五月天', '蔡健雅'][base.length % 4];
            return {
              songmid: `qqmid${i}`,
              media_mid: `qqmedia${i}`,
              songname: i === 0 ? base : `${base} (版本${i})`,
              singer: [{ name: artist, mid: 'usinger0' }],
              albumname: `《${base}》`,
              albummid: 'albm',
              interval: 200 + i,
            };
          });
      return send(res, 200, JSON.stringify({ code: 0, data: { song: { curnum: rows.length, totalnum: rows.length, list: rows } } }));
    }

    //   ② 搜索建议（smartbox）
    if (u.pathname === '/splcloud/fcgi-bin/smartbox_new.fcg') {
      stats.suggest += 1;
      if (mode.suggestCode) return send(res, 200, JSON.stringify({ code: mode.suggestCode }));
      const kw = String(u.searchParams.get('key') || '').trim();
      const base = kw.split(/\s+/)[0] || '测试';
      return send(res, 200, JSON.stringify({
        code: 0,
        data: {
          song: {
            count: 2,
            itemlist: [
              { mid: 'smid0', name: base, singer: '周杰伦' },
              { mid: 'smid1', name: `${base} (Live)`, singer: '周杰伦' },
            ],
          },
          singer: { count: 1, itemlist: [{ mid: 'singer01', name: '周杰伦' }] },
          album: { count: 0, itemlist: [] },
          mv: { count: 0, itemlist: [] },
        },
      }));
    }

    // ---- QQ 接口本体
    if (u.pathname !== '/cgi-bin/musics.fcg') return send(res, 404, '{"error":"not found"}');

    const raw = await readBody(req);
    const sign = u.searchParams.get('sign') || '';
    if (!sign || (qqSign && sign !== qqSign(raw))) {
      stats.badSign += 1;
      return send(res, 200, JSON.stringify({ code: 2000, message: 'sign mismatch' }));
    }

    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      return send(res, 200, JSON.stringify({ code: 2000, message: 'bad json' }));
    }

    // 搜索
    const r1 = body.req_1;
    if (r1 && /SearchCgiService/.test(r1.module || '')) {
      stats.search += 1;
      // searchCode = 整体不可用；signCode = 只有签名通道坏（免签名兜底仍能救）
      const badCode = mode.searchCode || mode.signCode;
      if (badCode) return send(res, 200, JSON.stringify({ code: badCode }));
      const kw = String(r1.param?.query || '').trim();
      const base = kw.split(/\s+/)[0] || '测试';
      // 真实 QQ 的行为：多歌手用 `_` / `&` 拼在一起当关键词时搜不出东西
      // （线上《千年》《飘向北方》《皇后大道东》就栽在这），用来验证关键词清洗
      if (!(Array.isArray(mode.songs) && mode.songs.length) && /[_&]/.test(kw)) {
        return send(res, 200, JSON.stringify({ code: 0, req_1: { data: { body: { song: { list: [] } } } } }));
      }
      // 自定义结果优先（测试"换可播版本"时注入特定 mid / 翻唱）
      if (Array.isArray(mode.songs) && mode.songs.length) {
        const custom = mode.songs.map((s, i) => ({
          name: String(s.name || base),
          singer: [{ name: String(s.artist || '未知'), mid: `qsinger${i}` }],
          mid: String(s.mid || `qmid${i}`),
          file: { media_mid: String(s.mediaMid || s.mid || `qmedia${i}`) },
          interval: Number(s.duration) || 200 + i,
          album: { name: String(s.album || `《${s.name || base}》`), mid: 'albm' },
        }));
        return send(res, 200, JSON.stringify({ code: 0, req_1: { data: { body: { song: { list: custom } } } } }));
      }
      // 截图要给人看，歌手/专辑也用真实感的（纯文案，不影响断言）
      const ARTIST_OF = { 晴天: '周杰伦', 稻香: '周杰伦', 夜曲: '周杰伦', 七里香: '周杰伦', 青花瓷: '周杰伦' };
      const artist = ARTIST_OF[base] || ['毛不易', '陈奕迅', '五月天', '蔡健雅'][base.length % 4];
      const songs = [0, 1, 2].map((i) => ({
        name: i === 0 ? base : `${base} (版本${i})`,
        // 真实接口的 singer 里带 mid —— 前端点歌手名就靠它，mock 不能漏
        singer: [{ name: artist, mid: 'qsinger0' }],
        mid: `qqmid${i}`,
        file: { media_mid: `qqmedia${i}` },
        interval: 200 + i,
        album: { name: `《${base}》`, mid: 'albm' },
      }));
      return send(res, 200, JSON.stringify({ code: 0, req_1: { data: { body: { song: { list: songs } } } } }));
    }

    // 歌手热歌：响应的 key 是 `singer`（不是 req_1），曲目在 singer.data.songlist
    const sg = body.singer;
    if (sg && /web_singer_info_svr/.test(sg.module || '')) {
      stats.singer += 1;
      if (mode.singerCode) return send(res, 200, JSON.stringify({ code: mode.singerCode }));
      const n = Math.max(1, Math.min(10, Number(sg.param?.num) || 5));
      const list = Array.from({ length: n }, (_, i) => ({
        name: `热歌${i + 1}`,
        singer: [{ name: '周杰伦', mid: String(sg.param?.singermid || 'singer01') }],
        mid: `hotmid${i}`,
        file: { media_mid: `hotmedia${i}` },
        interval: 180 + i,
        album: { name: '热歌专辑', mid: 'hotalbum' },
      }));
      return send(res, 200, JSON.stringify({ code: 0, singer: { data: { songlist: list } } }));
    }

    // 排行榜：列表 + 详情
    if (r1 && /ToplistInfoServer/.test(r1.module || '')) {
      if (mode.toplistCode) return send(res, 200, JSON.stringify({ code: mode.toplistCode }));
      const method = String(r1.method || '');
      if (/GetAll/.test(method)) {
        stats.toplistLists += 1;
        const group = TOP_GROUPS.map((g, gi) => ({
          groupId: gi,
          groupName: g,
          toplist: TOP_LISTS.filter((x) => x.group === g).map((x) => ({ topId: x.topId, title: x.title })),
        }));
        return send(res, 200, JSON.stringify({ code: 0, req_1: { data: { group } } }));
      }
      if (/GetDetail/.test(method)) {
        stats.toplistDetail += 1;
        stats.lastTopId = Number(r1.param?.topId) || 0;
        stats.lastTopNum = Number(r1.param?.num) || 0;
        const meta = TOP_LISTS.find((x) => x.topId === stats.lastTopId) || { title: '未知榜' };
        return send(res, 200, JSON.stringify({
          code: 0,
          req_1: {
            data: {
              // ⚠️ 真实接口就是这个形状：歌在 songInfoList，data.data 是榜单元信息
              songInfoList: topSongs(stats.lastTopNum),
              data: { topId: stats.lastTopId, title: meta.title, updateTime: '2026-10-21', totalNum: 300 },
            },
          },
        }));
      }
    }

    // 取链
    const r0 = body.req_0;
    if (r0 && /GetVkeyServer/.test(r0.module || '')) {
      stats.vkey += 1;
      const filename = String(r0.param?.filename?.[0] || '');
      stats.lastFiles.push(filename);
      stats.lastAuthst = String(body.comm?.authst || '').slice(0, 6) + '…';
      stats.lastUin = String(body.comm?.qq || '');
      if (mode.vkeyCode) return send(res, 200, JSON.stringify({ code: mode.vkeyCode }));
      const songmid = String(r0.param?.songmid?.[0] || '');
      if (songmid) stats.vkeyMids.push(songmid);
      const q = qualityOf(filename);
      const denied =
        mode.emptyPurl || mode.denyQuality.includes(q) || (songmid && mode.denyMid.includes(songmid));
      const info = denied
        ? { purl: '', result: 104003, subcode: 0, filename }
        : { purl: `audio/${filename}`, result: 0, subcode: 0, filename };
      return send(
        res,
        200,
        JSON.stringify({
          code: 0,
          req_0: { data: { sip: [`http://127.0.0.1:${PORT}/`], midurlinfo: [info] } },
        })
      );
    }

    send(res, 200, JSON.stringify({ code: 2000, message: 'unknown module' }));
  })
  .listen(PORT, '127.0.0.1', () => {
    console.error(`[mock-qq] QQ 接口 mock 已启动 http://127.0.0.1:${PORT}（mp3 ${(MP3.length / 1024).toFixed(0)}KB）`);
  });
