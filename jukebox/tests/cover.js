'use strict';
/**
 * 单元测试：从音频文件里读内嵌封面
 * ------------------------------------------------------------
 * 背景（2026-10-30 用户反馈）：本地缓存的歌没有 QQ 的 album.mid，
 * 「正在播放」卡片的封面就只剩一个占位图标。修法是直接读文件里内嵌的封面
 * （FLAC 的 PICTURE 块 / MP3 的 ID3v2 APIC），逐字节构造样本锁死解析逻辑。
 *
 * 用法：node tests/cover.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readEmbeddedCover } = require('../server.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-cover-'));
const tmpFile = (name, buf) => {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, buf);
  return p;
};

// ---- 样本数据 ----
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 0x11)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 0x22)]);

/** FLAC：'fLaC' + STREAMINFO(34B) + PICTURE(type 6, 最后一块) */
function makeFlac(cover, mime) {
  const streaminfo = Buffer.alloc(4 + 34);
  streaminfo[0] = 0x00; // type 0，非最后
  streaminfo.writeUIntBE(34, 1, 3);

  const mimeBuf = Buffer.from(mime, 'latin1');
  const desc = Buffer.from('cover', 'utf8');
  const head = Buffer.alloc(4 + 4 + mimeBuf.length + 4 + desc.length + 16 + 4);
  let p = 0;
  head.writeUInt32BE(3, p); p += 4;                 // picture type = front cover
  head.writeUInt32BE(mimeBuf.length, p); p += 4;
  mimeBuf.copy(head, p); p += mimeBuf.length;
  head.writeUInt32BE(desc.length, p); p += 4;
  desc.copy(head, p); p += desc.length;
  head.writeUInt32BE(600, p); p += 4;               // width
  head.writeUInt32BE(600, p); p += 4;               // height
  head.writeUInt32BE(24, p); p += 4;                // depth
  head.writeUInt32BE(0, p); p += 4;                 // colors
  head.writeUInt32BE(cover.length, p); p += 4;

  const body = Buffer.concat([head, cover]);
  const picHdr = Buffer.alloc(4);
  picHdr[0] = 0x80 | 6;                              // 最后一块 + type 6
  picHdr.writeUIntBE(body.length, 1, 3);

  return Buffer.concat([Buffer.from('fLaC', 'latin1'), streaminfo, picHdr, body, Buffer.alloc(2048, 0)]);
}

/** 把若干 ID3 帧拼成 ID3v2 标签 */
function makeId3(ver, frames) {
  const body = Buffer.concat(frames);
  const n = body.length;
  const size = Buffer.from([
    (n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f,
  ]);
  return Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([ver, 0, 0]), size, body]);
}

function apicFrame(ver, cover, { mime = 'image/jpeg', encoding = 0 } = {}) {
  let body;
  if (encoding === 1) {
    // UTF-16 描述：必须正确处理双字节结尾，否则会把封面数据切歪
    body = Buffer.concat([
      Buffer.from([1]), Buffer.from(mime + '\0', 'latin1'), Buffer.from([3]),
      Buffer.from([0xff, 0xfe]), Buffer.from('图', 'utf16le'), Buffer.from([0, 0]),
      cover,
    ]);
  } else {
    body = Buffer.concat([
      Buffer.from([0]), Buffer.from(mime + '\0', 'latin1'), Buffer.from([3]),
      Buffer.from('cover\0', 'latin1'), cover,
    ]);
  }
  if (ver === 2) {
    // v2.2 的头部是 3 字节 ID + 3 字节长度，格式字段是 3 个字符（JPG/PNG）
    const b22 = Buffer.concat([
      Buffer.from([0]),
      Buffer.from(mime.endsWith('png') ? 'PNG' : 'JPG', 'latin1'),
      body.slice(body.indexOf(0x03)),
    ]);
    const h = Buffer.alloc(6);
    h.write('PIC', 0, 'latin1');
    h[3] = (b22.length >> 16) & 0xff;
    h[4] = (b22.length >> 8) & 0xff;
    h[5] = b22.length & 0xff;
    return Buffer.concat([h, b22]);
  }
  const h = Buffer.alloc(10);
  h.write('APIC', 0, 'latin1');
  if (ver === 4) {
    const n = body.length;
    h[4] = (n >> 21) & 0x7f; h[5] = (n >> 14) & 0x7f; h[6] = (n >> 7) & 0x7f; h[7] = n & 0x7f;
  } else {
    h.writeUInt32BE(body.length, 4);
  }
  return Buffer.concat([h, body]);
}

function txxxFrame(ver) {
  const body = Buffer.from([0]).toString('latin1');
  const b = Buffer.concat([Buffer.from([0]), Buffer.from('TXXX\0', 'latin1')]);
  const h = Buffer.alloc(10);
  h.write('TXXX', 0, 'latin1');
  h.writeUInt32BE(b.length, 4);
  return Buffer.concat([h, b]);
}

(async () => {
  console.log('\n===== 内嵌封面解析 =====\n');

  // 1. FLAC + PICTURE
  {
    const f = tmpFile('a.flac', makeFlac(PNG, 'image/png'));
    const c = await readEmbeddedCover(f, '.flac');
    check('FLAC PICTURE → 取出封面', !!c && c.data.length === PNG.length && c.data.equals(PNG),
      c ? `${c.mime} / ${c.data.length}B` : '没读到');
    check('FLAC PICTURE → mime 正确', !!c && c.mime === 'image/png', c && c.mime);
  }

  // 2. FLAC 没有封面
  {
    const f = tmpFile('b.flac', Buffer.concat([
      Buffer.from('fLaC', 'latin1'),
      (() => { const h = Buffer.alloc(4); h[0] = 0x80; h.writeUIntBE(34, 1, 3); return h; })(),
      Buffer.alloc(34, 0), Buffer.alloc(1024, 0),
    ]));
    const c = await readEmbeddedCover(f, '.flac');
    check('FLAC 无 PICTURE → null（前端回落占位图标）', c === null, String(c));
  }

  // 3. MP3 ID3v2.3 APIC
  {
    const f = tmpFile('c.mp3', Buffer.concat([makeId3(3, [txxxFrame(3), apicFrame(3, JPG)]), Buffer.alloc(1024, 0)]));
    const c = await readEmbeddedCover(f, '.mp3');
    check('MP3 ID3v2.3 APIC → 取出封面', !!c && c.data.equals(JPG), c ? `${c.mime} / ${c.data.length}B` : '没读到');
    check('MP3 APIC → mime 正确', !!c && c.mime === 'image/jpeg', c && c.mime);
  }

  // 4. MP3 ID3v2.4（帧长度是 syncsafe）
  {
    const f = tmpFile('d.mp3', Buffer.concat([makeId3(4, [apicFrame(4, PNG, { mime: 'image/png' })]), Buffer.alloc(512, 0)]));
    const c = await readEmbeddedCover(f, '.mp3');
    check('MP3 ID3v2.4（syncsafe 帧长）→ 取出封面',
      !!c && c.data.equals(PNG) && c.mime === 'image/png', c ? `${c.mime} / ${c.data.length}B` : '没读到');
  }

  // 5. MP3 ID3v2.2（PIC + 3 字节帧头）
  {
    const f = tmpFile('e.mp3', Buffer.concat([makeId3(2, [apicFrame(2, JPG)]), Buffer.alloc(512, 0)]));
    const c = await readEmbeddedCover(f, '.mp3');
    check('MP3 ID3v2.2 PIC → 取出封面', !!c && c.data.equals(JPG), c ? `${c.mime} / ${c.data.length}B` : '没读到');
  }

  // 6. UTF-16 描述（最容易把数据切歪的情况）
  {
    const f = tmpFile('f.mp3', Buffer.concat([makeId3(3, [apicFrame(3, JPG, { encoding: 1 })]), Buffer.alloc(512, 0)]));
    const c = await readEmbeddedCover(f, '.mp3');
    check('APIC 描述是 UTF-16 → 不会把封面切歪', !!c && c.data.equals(JPG),
      c ? `取出 ${c.data.length}B / 期望 ${JPG.length}B` : '没读到');
  }

  // 7. 没有 ID3 的 MP3 / 垃圾文件
  {
    const f = tmpFile('g.mp3', Buffer.alloc(2048, 0x55));
    check('无标签文件 → null（不抛异常）', (await readEmbeddedCover(f, '.mp3')) === null);
  }
  {
    const f = path.join(TMP, 'nope.mp3');
    check('文件不存在 → null（不抛异常）', (await readEmbeddedCover(f, '.mp3')) === null);
  }

  const pass = results.filter((r) => r.ok).length;
  console.log('\n══════════ 汇总 ══════════');
  console.log(` 结果：${pass}/${results.length} 通过\n`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  process.exit(pass === results.length ? 0 : 1);
})();
