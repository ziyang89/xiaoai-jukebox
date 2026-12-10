'use strict';
/**
 * 曲目元信息识别 —— 标签优先，文件名兜底
 * ============================================================
 * 为什么需要这一层：
 *   人工丢进曲库的文件，命名五花八门。原来的兜底逻辑只按「歌手 - 歌名」拆，
 *   遇到「歌名 - 歌手」就整个反过来（"林北北" 当成歌名、"酒醉的探戈2001" 当成歌手）。
 *   两种写法在真实曲库里都很常见，光看位置判断不了，所以：
 *     ① 先读文件内嵌标签（FLAC Vorbis Comment / MP3 ID3v2 / M4A ilst），有标签就是准的；
 *     ② 没标签再按文件名打分猜——长度、括号、版本词、数字前缀、同库重复频次，
 *        判断哪一边更像歌手名。
 *   实在打平就按本项目的下载命名约定（"歌手 - 歌名"）默认左边是歌手。
 *
 * 只读元信息块，不解析音频数据；单文件读取上限 1MB（封面 PICTURE 直接跳过）。
 */

const fs = require('fs');
const fsp = fs.promises;

/** 标签区读取上限：1MB。够放一张大封面之后的文本帧，又不会把内存搞爆 */
const TAG_READ_MAX = 1024 * 1024;
/** M4A 的 moov 常在文件尾部（iTunes 转出来的都这样），单独给一个上限 */
const MOOV_READ_MAX = 8 * 1024 * 1024;

// ---------------------------------------------------------------- 文本解码

/**
 * ID3v2 文本帧解码。首字节是编码：0=latin1、1=utf16(带BOM)、2=utf16be、3=utf8
 */
function decodeId3Text(buf) {
  if (!buf.length) return '';
  const enc = buf[0];
  const body = buf.slice(1);
  let s = '';
  try {
    if (enc === 1) {
      // UTF-16 带 BOM；BOM 可能是 LE 也可能是 BE
      if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe) s = body.slice(2).toString('utf16le');
      else if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) s = swap16(body.slice(2)).toString('utf16le');
      else s = body.toString('utf16le');
    } else if (enc === 2) {
      s = swap16(body).toString('utf16le');
    } else if (enc === 3) {
      s = body.toString('utf8');
    } else {
      s = body.toString('latin1');
    }
  } catch {
    s = '';
  }
  return s.replace(/\u0000+$/g, '').replace(/\u0000/g, ' ').trim();
}

function swap16(buf) {
  const out = Buffer.alloc(buf.length - (buf.length % 2));
  for (let i = 0; i < out.length; i += 2) {
    out[i] = buf[i + 1];
    out[i + 1] = buf[i];
  }
  return out;
}

// ---------------------------------------------------------------- ID3v2（mp3 / 部分 wav）

function id3Size(b, o) {
  return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}

function parseId3v2(buf) {
  if (buf.length < 10 || buf.slice(0, 3).toString('latin1') !== 'ID3') return null;
  const major = buf[3];
  const flags = buf[5];
  const tagEnd = Math.min(buf.length, 10 + id3Size(buf, 6));
  let off = 10;

  // 扩展头：v2.3 的长度不含自身 4 字节，v2.4 含自身
  if (flags & 0x40 && off + 4 <= tagEnd) {
    const ext = major >= 4 ? id3Size(buf, off) : buf.readUInt32BE(off) + 4;
    off += Math.max(ext, 0);
  }

  const out = {};
  let guard = 0;
  while (off + 6 <= tagEnd && guard++ < 256) {
    let id; let size; let hdr;
    if (major === 2) {
      id = buf.slice(off, off + 3).toString('latin1');
      size = (buf[off + 3] << 16) | (buf[off + 4] << 8) | buf[off + 5];
      hdr = 6;
    } else {
      id = buf.slice(off, off + 4).toString('latin1');
      size = major >= 4 ? id3Size(buf, off + 4) : buf.readUInt32BE(off + 4);
      hdr = 10;
    }
    if (!/^[A-Z0-9]{3,4}$/.test(id) || size <= 0) break; // 填充区 / 越界
    const start = off + hdr;
    const stop = Math.min(start + size, tagEnd);
    const body = buf.slice(start, stop);

    if (id === 'TIT2' || id === 'TT2') out.title = decodeId3Text(body);
    else if (id === 'TPE1' || id === 'TP1') out.artist = decodeId3Text(body);
    else if (id === 'TALB' || id === 'TAL') out.album = decodeId3Text(body);

    off = stop;
    // 三个字段齐了才提前收工；ID3 里 TALB 常排在 TIT2/TPE1 后面
    if (out.title && out.artist && out.album) break;
  }
  return (out.title || out.artist) ? out : null;
}

// ---------------------------------------------------------------- FLAC（Vorbis Comment）

function parseVorbisComment(buf) {
  const out = {};
  try {
    let off = 0;
    if (buf.length < 8) return out;
    const vendorLen = buf.readUInt32LE(off); off += 4 + vendorLen;
    if (off + 4 > buf.length) return out;
    const count = buf.readUInt32LE(off); off += 4;
    for (let i = 0; i < count && off + 4 <= buf.length; i++) {
      const len = buf.readUInt32LE(off); off += 4;
      if (len <= 0 || off + len > buf.length) break;
      const line = buf.slice(off, off + len).toString('utf8');
      off += len;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const k = line.slice(0, eq).toUpperCase();
      const v = line.slice(eq + 1).trim();
      if (k === 'TITLE') out.title = out.title || v;
      else if (k === 'ARTIST') out.artist = out.artist || v;
      else if (k === 'ALBUM') out.album = out.album || v;
    }
  } catch {
    /* 坏标签就当没有 */
  }
  return out;
}

function parseFlac(buf) {
  if (buf.length < 8 || buf.slice(0, 4).toString('latin1') !== 'fLaC') return null;
  let off = 4;
  const out = {};
  for (let guard = 0; guard < 64 && off + 4 <= buf.length; guard++) {
    const head = buf[off];
    const last = (head & 0x80) !== 0;
    const type = head & 0x7f;
    const len = (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
    const start = off + 4;
    const stop = Math.min(start + len, buf.length);
    if (type === 4) Object.assign(out, parseVorbisComment(buf.slice(start, stop)));
    off = start + len;
    if (last || off >= buf.length) break;
  }
  return (out.title || out.artist) ? out : null;
}

// ---------------------------------------------------------------- M4A / MP4（ilst）

function readMp4Boxes(buf, from, to, visit) {
  let off = from;
  let guard = 0;
  while (off + 8 <= to && guard++ < 128) {
    let size = buf.readUInt32BE(off);
    const type = buf.slice(off + 4, off + 8).toString('latin1');
    let hdr = 8;
    if (size === 1) {
      if (off + 16 > to) break;
      size = Number(buf.readBigUInt64BE(off + 8));
      hdr = 16;
    } else if (size === 0) {
      size = to - off;
    }
    if (size < hdr || off + size > to) break;
    if (visit(type, off + hdr, off + size) === false) break;
    off += size;
  }
}

/** ilst 里的 'data' 盒：4 字节类型 + 4 字节 locale + 载荷 */
function readIlstItem(buf, from, to) {
  let text = '';
  readMp4Boxes(buf, from, to, (type, s, e) => {
    if (type === 'data' && s + 8 <= e) {
      const payload = buf.slice(s + 8, e);
      // 1=UTF-8，2=UTF-16，0=二进制（封面），其余忽略
      const kind = buf.readUInt32BE(s) & 0xffff;
      if (kind === 1) text = payload.toString('utf8');
      else if (kind === 2) text = swap16(payload).toString('utf16le');
      return false;
    }
    return true;
  });
  return text.replace(/\u0000+$/g, '').trim();
}

function parseMp4(buf, from, to) {
  const out = {};
  const start = from == null ? 0 : from;
  const end = to == null ? buf.length : to;

  const readIlst = (s, e) => {
    readMp4Boxes(buf, s, e, (type, cs, ce) => {
      const name = type.replace(/\u0000/g, '');
      if (name === '\u00a9nam') out.title = out.title || readIlstItem(buf, cs, ce);
      else if (name === '\u00a9ART') out.artist = out.artist || readIlstItem(buf, cs, ce);
      else if (name === '\u00a9alb') out.album = out.album || readIlstItem(buf, cs, ce);
      return !(out.title && out.artist && out.album);
    });
  };

  const readMeta = (s, e) => {
    // 'meta' 是 FullBox：先有 4 字节 version+flags，子盒从 +4 开始
    const inner = s + 4;
    readMp4Boxes(buf, inner <= e ? inner : s, e, (type, cs, ce) => {
      if (type === 'ilst') readIlst(cs, ce);
      return !(out.title && out.artist);
    });
  };

  const readUdta = (s, e) => {
    readMp4Boxes(buf, s, e, (type, cs, ce) => {
      if (type === 'meta') readMeta(cs, ce);
      return !(out.title && out.artist);
    });
  };

  readMp4Boxes(buf, start, end, (type, s, e) => {
    if (type === 'moov') {
      readMp4Boxes(buf, s, e, (t2, s2, e2) => {
        if (t2 === 'udta') readUdta(s2, e2);
        return !(out.title && out.artist);
      });
      return false;
    }
    return true;
  });

  return (out.title || out.artist) ? out : null;
}

// ---------------------------------------------------------------- 统一入口

const MP4_EXTS = ['.m4a', '.m4b', '.mp4', '.aac'];

/**
 * 从一段文件头缓冲里取标签。不认识的格式返回 null。
 * ext 用于避开「刚好长得像别的容器」的误判。
 */
/** 元信息算法的版本。改了推导规则/新增字段就 +1，扫描时据此对旧记录做一次重算。 */
const META_VERSION = 2;

/**
 * 从 MP4/M4A 的 moov 里读音频编码类型。
 * ----------------------------------------------------------------
 * 为什么要知道这个：m4a 只是个容器，里面可能是 **AAC**（有损，绝大多数机型都吃）
 * 也可能是 **ALAC**（Apple 无损，部分固件解不了 —— 表现为「字节推完了但进度一动不动」）。
 * 决定「能不能直通给音箱」必须先分清这两者。
 *
 * stsd 盒结构：'stsd' | version+flags(4) | entry_count(4) | entry_size(4) | format(4CC)
 * 因此 format 四字符码就在 'stsd' 之后第 16 字节。
 *
 * @returns {'aac'|'alac'|'ac3'|'eac3'|'opus'|''} 认不出来返回空串
 */
function mp4Codec(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return '';
  const MAP = { mp4a: 'aac', alac: 'alac', 'ac-3': 'ac3', 'ec-3': 'eac3', Opus: 'opus', opus: 'opus', samr: 'amr' };
  let off = 0;
  while (off >= 0) {
    const idx = buf.indexOf('stsd', off, 'latin1');
    if (idx < 0 || idx + 20 > buf.length) break;
    const code = buf.toString('latin1', idx + 16, idx + 20);
    if (MAP[code]) return MAP[code];
    // 不认识的编码也回传四字符码，便于日志排查
    if (/^[\x20-\x7e]{4}$/.test(code) && code !== 'stsd') return code.trim().toLowerCase();
    off = idx + 4;
  }
  return '';
}

function parseTagsFromBuffer(buf, ext) {
  const e = String(ext || '').toLowerCase();
  if (e === '.flac') return parseFlac(buf) || parseId3v2(buf); // 少数 flac 前面挂了 ID3
  if (e === '.mp3' || e === '.wav') return parseId3v2(buf);
  if (MP4_EXTS.includes(e)) return parseMp4(buf);
  return parseFlac(buf) || parseId3v2(buf);   // 未知后缀：按内容嗅探
}

/** 头部窗口：先读这么多，绝大多数标签都在里面 */
const HEAD_READ = 64 * 1024;

/** ID3v2 标签长度（不含 10 字节头）；不是 ID3 返回 0 */
function id3TagSize(buf) {
  if (buf.length < 10 || buf.slice(0, 3).toString('latin1') !== 'ID3') return 0;
  return ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
}

/**
 * FLAC 按元数据块逐个走，只把 VORBIS_COMMENT 读进来。
 * 封面（PICTURE 块，常几 MB）直接用块长度 seek 跳过——几千首的库不能每首都读 1MB。
 */
async function readFlacVorbis(fd, size) {
  const magic = Buffer.alloc(4);
  const r0 = await fd.read(magic, 0, 4, 0);
  if (r0.bytesRead < 4 || magic.slice(0, 4).toString('latin1') !== 'fLaC') return null;
  let off = 4;
  const out = {};
  for (let guard = 0; guard < 64 && off + 4 <= size; guard++) {
    const hb = Buffer.alloc(4);
    const rr = await fd.read(hb, 0, 4, off);
    if (rr.bytesRead < 4) break;
    const last = (hb[0] & 0x80) !== 0;
    const type = hb[0] & 0x7f;
    const len = (hb[1] << 16) | (hb[2] << 8) | hb[3];
    off += 4;
    if (type === 4 && len > 0 && len <= TAG_READ_MAX) {
      const b = Buffer.alloc(len);
      const r3 = await fd.read(b, 0, len, off);
      Object.assign(out, parseVorbisComment(b.slice(0, r3.bytesRead)));
    }
    off += len;
    if (last || off >= size) break;
  }
  return (out.title || out.artist) ? out : null;
}

/**
 * 读文件标签。失败/没有标签一律返回 null，绝不抛。
 * 返回 { title, artist, album }（缺的字段为 undefined）
 */
async function readTags(file, ext) {
  let fd = null;
  const e = String(ext || '').toLowerCase();
  try {
    fd = await fsp.open(file, 'r');
    const st = await fd.stat();
    if (!st.size || st.size < 128) return null;

    // FLAC：只读 Vorbis Comment 块，封面用块长度跳过
    if (e === '.flac') {
      const flac = await readFlacVorbis(fd, st.size);
      if (flac) return { ...flac, codec: 'flac' };
    }

    const want = Math.min(st.size, HEAD_READ);
    const head = Buffer.alloc(want);
    const r = await fd.read(head, 0, want, 0);
    const buf = head.slice(0, r.bytesRead);

    // M4A：moov 常被放到文件尾部，头部窗口里找不到就按顶层盒逐段 seek 定位
    if (MP4_EXTS.includes(e)) {
      const codecHead = mp4Codec(buf);
      const tags = parseMp4(buf);
      if (tags) return { ...tags, codec: codecHead };
      const moov = await findTopBox(fd, st.size, 'moov');
      if (moov && moov.size <= MOOV_READ_MAX) {
        const body = Buffer.alloc(moov.size);
        const rr = await fd.read(body, 0, moov.size, moov.body);
        const seg = body.slice(0, rr.bytesRead);
        const tags2 = parseMp4(seg, 0, rr.bytesRead);
        const codec = mp4Codec(seg) || codecHead;
        if (tags2) return { ...tags2, codec };
        // 没有标签也要把编码带出去（决定了能不能直通给音箱）
        return codec ? { codec } : null;
      }
      return codecHead ? { codec: codecHead } : null;
    }

    // 能从扩展名直接确定的编码（flac/mp3/wav），即使没有标签也要带出去
    const byExt = e === '.flac' ? 'flac' : e === '.mp3' ? 'mp3' : e === '.wav' ? 'wav' : '';
    const tags = parseTagsFromBuffer(buf, e);
    if (tags) return byExt ? { ...tags, codec: byExt } : tags;

    // ID3 标签比头部窗口还大：按标签长度补读一次（上限 1MB）
    const tagSize = id3TagSize(buf);
    if (tagSize && tagSize + 10 > buf.length) {
      const more = Math.min(st.size, Math.min(tagSize + 10, TAG_READ_MAX));
      const b2 = Buffer.alloc(more);
      const r2 = await fd.read(b2, 0, more, 0);
      const t2 = parseId3v2(b2.slice(0, r2.bytesRead));
      if (t2) return byExt ? { ...t2, codec: byExt } : t2;
      return byExt ? { codec: byExt } : null;
    }
    return byExt ? { codec: byExt } : null;
  } catch {
    return null;
  } finally {
    if (fd) await fd.close().catch(() => {});
  }
}

/** 在顶层盒里找某个 type，返回 { body: 盒体起始偏移, size: 盒体长度 } */
async function findTopBox(fd, fileSize, wantType) {
  let off = 0;
  for (let guard = 0; guard < 64 && off + 8 <= fileSize; guard++) {
    const hb = Buffer.alloc(16);
    const r = await fd.read(hb, 0, 16, off).catch(() => null);
    if (!r || r.bytesRead < 8) return null;
    let size = hb.readUInt32BE(0);
    const type = hb.slice(4, 8).toString('latin1');
    let hdr = 8;
    if (size === 1) {
      if (r.bytesRead < 16) return null;
      size = Number(hb.readBigUInt64BE(8));
      hdr = 16;
    } else if (size === 0) {
      size = fileSize - off;
    }
    if (size < hdr) return null;
    if (type === wantType) return { body: off + hdr, size: size - hdr };
    off += size;
  }
  return null;
}

// ---------------------------------------------------------------- 文件名兜底判别

/** 曲号前缀："01 - "、"1. "、"17 - "（要求鼓号后面还有分隔，见 splitStem） */
const TRACK_PREFIX = /^\s*(\d{1,2})\s*[-–—.、]\s+/;

/** 版本/后缀词——出现在某一边，说明这一边是歌名而不是歌手 */
const VERSION_WORDS = /(?:^|[\s(\[【（])(live|remix|remaster|remastered|edit|version|bonus|acoustic|instrumental|demo|extended|mono|stereo|reprise|karaoke|deluxe|伴奏|纯音乐|现场|混音|重制|demo)(?=$|[\s)\]】）])/i;

/** 括号里带内容（(feat. X)、[Live]、【版】）——典型的歌名结构 */
const HAS_BRACKET = /[(\[【（][^)\]】）]*[)\]】）]/;

const DYNAMIC_WORDS = /(乐队|乐团|合唱团|组合|乐队)$/;

const CJK_ONLY = /^[\u3001\u3040-\u30ff\u3400-\u9fff\ua960-\ua97f\uac00-\ud7af·・]+$/;

/** 纯 ASCII（英文名 / 英文歌名）——跨语种配对时的默认倾向见 guessArtistTitle */
const ASCII_ONLY = /^[\x20-\x7e]+$/;

/** 多人合唱：「陈奕迅、王菲」——顿号连起来的多个名字，基本只会是歌手栏 */
const MULTI_ARTIST = /^[\u3400-\u9fff]{2,6}(、[\u3400-\u9fff]{2,6})+$/;

/**
 * 把文件名拆成两段候选：按最后一个 " - " 切。
 * 先剥曲号前缀——但只有「剥完还剩分隔符」才剥，
 * 否则 "17 - 椎名林檎" 这种「歌名就是 17」会被误吃。
 */
function splitStem(stem) {
  let s = String(stem || '').trim();
  const m = TRACK_PREFIX.exec(s);
  if (m) {
    const rest = s.slice(m[0].length);
    if (/ - /.test(rest)) s = rest;
  }
  const i = s.lastIndexOf(' - ');
  if (i <= 0) return { left: '', right: s, hadSep: false };
  return { left: s.slice(0, i).trim(), right: s.slice(i + 3).trim(), hadSep: true };
}

/**
 * 给「像歌手」的程度打分。分高的一边当歌手。
 * counts 是同一曲库里各候选串出现的次数——重复出现的几乎一定是歌手名，
 * 这是整个判别里最可靠的一条特征（专辑里同一歌手的歌会反复出现）。
 */
function artistScore(side, counts) {
  const s = String(side || '').trim();
  if (!s) return -999;
  let score = 0;

  if (CJK_ONLY.test(s)) {
    if (s.length >= 2 && s.length <= 5) score += 3;
    else if (s.length <= 8) score += 1;
    else score -= 1;
    if (DYNAMIC_WORDS.test(s)) score += 2;
  } else if (ASCII_ONLY.test(s)) {
    if (s.length <= 24) score += 2;
  } else if (s.length <= 20) {
    score += 1;
  }

  if (MULTI_ARTIST.test(s)) score += 3;

  if (HAS_BRACKET.test(s)) score -= 4;                 // (feat. X) / [Remix] 只会出现在歌名
  if (VERSION_WORDS.test(s)) score -= 3;
  if (/^["'“”‘’「『]/.test(s)) score -= 2;             // 引号开头的多半是歌名
  if (/^[-–—]|[-–—]$/.test(s)) score -= 2;             // -遠い空へ- 这种两头带横线
  if (/^[!?！？…。·\-–—_]+$/.test(s)) score -= 5;      // 纯标点
  if (/^\d+$/.test(s)) score -= 5;                     // 纯数字：曲号或年份
  if (/^\d{1,4}\s*[.\-、]\s*\S/.test(s)) score -= 3;   // "2023.我在" —— 年份.歌名
  if (/^\d+[\s\-–—.、]/.test(s)) score -= 3;           // "17 Days" / "50 Cent" / "3-Minute"
  if (/^\d+[\u3040-\u30ff\u3400-\u9fff]/.test(s)) score -= 2; // "180度" / "115万キロ"
  if (/\d/.test(s) && !/^\d/.test(s)) score -= 2;      // 夹在中间的数字："酒醉的探戈2001"
  if (/\s[-–—]\s|:/.test(s)) score -= 1;
  if (/[,，]/.test(s)) score -= 1;
  if (s.length >= 30) score -= 2;

  score += 1.5 * Math.min(Number(counts && counts.get && counts.get(s)) || 1, 4);
  return score;
}

/**
 * 判定哪一边是歌手。
 * @param stem    去掉扩展名的文件名
 * @param counts  Map<候选串, 出现次数>，可为 null
 * @param opts.tagArtist / opts.tagTitle  标签给出的结论（有就直接用）
 * @returns { artist, name, from: 'tag'|'name' }
 */
function guessArtistTitle(stem, counts, opts = {}) {
  const stemText = String(stem || '').trim();
  const { left, right, hadSep } = splitStem(stemText);
  const tagArtist = cleanTag(opts.tagArtist);
  const tagTitle = cleanTag(opts.tagTitle);

  // ① 标签优先。注意先清洗再判断——"Unknown Artist" 这类占位符等于没有
  if (tagArtist || tagTitle) {
    let artist = tagArtist;
    let name = tagTitle;

    if (!name) {
      // 只有歌手标签：歌名取文件名里「不是歌手」的那一边
      if (hadSep && tagArtist && left === tagArtist) name = right;
      else if (hadSep && tagArtist && right === tagArtist) name = left;
      else name = hadSep ? right : stemText;
      if (!name) name = stemText;
    }
    if (!artist && hadSep) {
      // 只有歌名标签：歌手取另一边
      if (left === name) artist = right;
      else if (right === name) artist = left;
      else artist = left;
    }
    return { artist, name, from: 'tag' };
  }

  // ② 没有可用标签 → 文件名兜底
  if (!/\S/.test(stemText)) return { artist: '', name: '', from: 'name' };
  if (!hadSep) return { artist: '', name: stemText, from: 'name' };

  const sl = artistScore(left, counts);
  const sr = artistScore(right, counts);

  // 打平就按本项目的下载命名约定（"歌手 - 歌名"）——左边当歌手
  const leftIsArtist = sl >= sr;
  return leftIsArtist
    ? { artist: left, name: right || left, from: 'name' }
    : { artist: right, name: left || right, from: 'name' };
}

/** 标签值清洗：全角空格、多余控制符、明显是占位符的直接丢弃 */
function cleanTag(v) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (/^(unknown|unknown artist|未知|未知歌手|未知名|no artist|<unknown>)$/i.test(s)) return '';
  if (/^track\s*\d+$/i.test(s)) return '';
  return s.slice(0, 120);
}

/**
 * 收集整个曲库里各候选串的出现次数，供 artistScore 的频次项使用。
 * 只统计「没有可信标签」的文件——有标签的文件不参与投票，避免污染统计。
 * @param stems  Array<{ stem, tagged: boolean }>
 */
function buildCandidateCounts(stems) {
  const counts = new Map();
  for (const it of stems || []) {
    if (!it || it.tagged) continue;
    const { left, right, hadSep } = splitStem(it.stem);
    if (!hadSep) continue;
    for (const side of [left, right]) {
      if (!side) continue;
      counts.set(side, (counts.get(side) || 0) + 1);
    }
  }
  return counts;
}

/** 把一首曲目的 artist/name 组合成去重用的串（与 server.js 的 songKey 同一口径） */
function metaFromTags(tags, stem) {
  if (!tags) return null;
  const artist = cleanTag(tags.artist);
  const title = cleanTag(tags.title);
  if (!artist && !title) return null;
  return { artist, name: title, album: cleanTag(tags.album) || '' };
}

module.exports = {
  META_VERSION,
  mp4Codec,
  readTags,
  parseTagsFromBuffer,
  parseId3v2,
  parseFlac,
  parseVorbisComment,
  parseMp4,
  guessArtistTitle,
  splitStem,
  artistScore,
  buildCandidateCounts,
  metaFromTags,
  cleanTag,
};
