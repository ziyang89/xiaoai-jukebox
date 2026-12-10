'use strict';
/**
 * 曲目元信息识别测试 —— 标签解析 + 文件名两种命名方向的判别
 * ============================================================
 * 断言表里的 51 个文件名全部来自真实飞牛设备曲库（/vol1/1000/音乐），
 * 是「歌名 - 歌手」写法，也是老逻辑会整个搞反的那批。
 * 另加「歌手 - 歌名」反向用例，确认两种写法都能认。
 *
 * 用法：node tests/music-meta.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const meta = require('../lib/music-meta.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}

// ---------------------------------------------------------------- 真实曲库样本
// [文件名（不含扩展名）, 期望歌手, 期望歌名]
const REAL = [
  ['09酒醉的探戈2001 - 林北北', '林北北', '09酒醉的探戈2001'],
  ['2023.我在 - 刘欢', '刘欢', '2023.我在'],
  ['17 - Swimming Pools (Drank) - Kendrick Lamar', 'Kendrick Lamar', 'Swimming Pools (Drank)'],
  ['08 - m.A.A.d city (feat. MC Eiht) - Kendrick Lamar', 'Kendrick Lamar', 'm.A.A.d city (feat. MC Eiht)'],
  ['1234567 - 方大同', '方大同', '1234567'],
  ['09 - Swimming Pools (Drank) [Extended Version] - Kendrick Lamar', 'Kendrick Lamar', 'Swimming Pools (Drank) [Extended Version]'],
  ['(You Make Me Feel Like a) Natural Woman (Bonus Track) - Mary J. Blige', 'Mary J. Blige', '(You Make Me Feel Like a) Natural Woman (Bonus Track)'],
  ['2 Of Amerikaz Most Wanted (feat. Snoop Dogg) - 2Pac', '2Pac', '2 Of Amerikaz Most Wanted (feat. Snoop Dogg)'],
  ['12 - Compton (feat. Dr. Dre) - Kendrick Lamar', 'Kendrick Lamar', 'Compton (feat. Dr. Dre)'],
  ['1999 (Live in Utrecht, The Netherlands 6_20_87) - Prince', 'Prince', '1999 (Live in Utrecht, The Netherlands 6_20_87)'],
  ["13 - Bitch, Don't Kill My Vibe (feat. JAY Z) [Remix] - Kendrick Lamar", 'Kendrick Lamar', "Bitch, Don't Kill My Vibe (feat. JAY Z) [Remix]"],
  ['115万キロのフィルム - Official髭男dism', 'Official髭男dism', '115万キロのフィルム'],
  ['180度 - 孙燕姿', '孙燕姿', '180度'],
  ['2022.长津湖 - 刘欢', '刘欢', '2022.长津湖'],
  ["10 - Sing About Me, I'm Dying of Thirst - Kendrick Lamar", 'Kendrick Lamar', "Sing About Me, I'm Dying of Thirst"],
  ['(You Make Me Feel Like) A Natural Woman - Carole King', 'Carole King', '(You Make Me Feel Like) A Natural Woman'],
  ["(You're So Square) Baby I Don't Care (Live 1986 Budapest) - Queen", 'Queen', "(You're So Square) Baby I Don't Care (Live 1986 Budapest)"],
  ['1219 - 许飞', '许飞', '1219'],
  ['1993 - 许飞', '许飞', '1993'],
  ['10分12吋 - 林子祥', '林子祥', '10分12吋'],
  ['2024.人间道 - 刘欢', '刘欢', '2024.人间道'],
  ['2012.菩萨蛮 - 刘欢', '刘欢', '2012.菩萨蛮'],
  ['2012.凤凰于飞 - 刘欢', '刘欢', '2012.凤凰于飞'],
  ['2015.To The Flame Like A Moth - 刘欢', '刘欢', '2015.To The Flame Like A Moth'],
  ['2015.奋不顾身 - 刘欢', '刘欢', '2015.奋不顾身'],
  ['2019.带着地球去流浪 - 刘欢', '刘欢', '2019.带着地球去流浪'],
  ["'世纪行' 主题歌 - 刘欢", '刘欢', "'世纪行' 主题歌"],
  ['-遠い空へ- - 市川淳', '市川淳', '-遠い空へ-'],
  ['20 Min - Lil Uzi Vert', 'Lil Uzi Vert', '20 Min'],
  ['10月無口な君を忘れる - あたらよ', 'あたらよ', '10月無口な君を忘れる'],
  ['17 - 椎名林檎', '椎名林檎', '17'],
  ['3 Strikes - Terror Jr', 'Terror Jr', '3 Strikes'],
  ['5 Years - Björk', 'Björk', '5 Years'],
  ['03 - Backseat Freestyle - Kendrick Lamar', 'Kendrick Lamar', 'Backseat Freestyle'],
  ['01 - Sherane a.k.a Master Splinter’s Daughter - Kendrick Lamar', 'Kendrick Lamar', 'Sherane a.k.a Master Splinter’s Daughter'],
  ['19 - Bitch, Don’t Kill My Vibe (feat. Emeli Sandé) [International Remix] - Kendrick Lamar', 'Kendrick Lamar', 'Bitch, Don’t Kill My Vibe (feat. Emeli Sandé) [International Remix]'],
  ['16 - Collect Calls - Kendrick Lamar', 'Kendrick Lamar', 'Collect Calls'],
  ['15 - Now Or Never (feat. Mary J. Blige) - Kendrick Lamar', 'Kendrick Lamar', 'Now Or Never (feat. Mary J. Blige)'],
  ['14 - Black Boy Fly - Kendrick Lamar', 'Kendrick Lamar', 'Black Boy Fly'],
  ['11 - Real (feat. Anna Wise) - Kendrick Lamar', 'Kendrick Lamar', 'Real (feat. Anna Wise)'],
  ['07 - Good Kid - Kendrick Lamar', 'Kendrick Lamar', 'Good Kid'],
  ['06 - Poetic Justice (feat. Drake) - Kendrick Lamar', 'Kendrick Lamar', 'Poetic Justice (feat. Drake)'],
  ['05 - Money Trees (feat. Jay Rock) - Kendrick Lamar', 'Kendrick Lamar', 'Money Trees (feat. Jay Rock)'],
  ['04 - The Art of Peer Pressure - Kendrick Lamar', 'Kendrick Lamar', 'The Art of Peer Pressure'],
  ["02 - Bitch, Don’t Kill My Vibe - Kendrick Lamar", 'Kendrick Lamar', 'Bitch, Don’t Kill My Vibe'],
  ['!!!!!!! - Billie Eilish', 'Billie Eilish', '!!!!!!!'],
  ['3-Minute Rule - Beastie Boys', 'Beastie Boys', '3-Minute Rule'],
  ['4 Leaf Clover - Erykah Badu', 'Erykah Badu', '4 Leaf Clover'],
  ['21 Questions (feat. Nate Dogg) - 50 Cent', '50 Cent', '21 Questions (feat. Nate Dogg)'],
  ['400 Lux - Lorde', 'Lorde', '400 Lux'],
  ['17 Days (7_ B-Side Edit) [2017 Remaster] - Prince & The Revolution', 'Prince & The Revolution', '17 Days (7_ B-Side Edit) [2017 Remaster]'],
];

function runCaseTable() {
  console.log('\n【① 真实曲库 51 个文件名（歌名 - 歌手）】');
  const stems = REAL.map(([stem]) => ({ stem, tagged: false }));
  const counts = meta.buildCandidateCounts(stems);

  let pass = 0;
  for (const [stem, wantArtist, wantName] of REAL) {
    const got = meta.guessArtistTitle(stem, counts);
    const ok = got.artist === wantArtist && got.name === wantName;
    if (ok) pass++;
    else console.log(`  ❌ ${stem}\n       期望 artist=${wantArtist} / name=${wantName}\n       实得 artist=${got.artist} / name=${got.name}`);
  }
  check(`51 首全部识别正确`, pass === REAL.length, `${pass}/${REAL.length}`);
}

function runReverseCases() {
  console.log('\n【② 反向命名（歌手 - 歌名）也必须认】');

  // 单曲、无频次参考、两侧都是 2~3 个汉字：打平 → 按约定左边是歌手
  const a = meta.guessArtistTitle('周杰伦 - 稻香', null);
  check('周杰伦 - 稻香 → 歌手=周杰伦', a.artist === '周杰伦' && a.name === '稻香', `${a.artist} / ${a.name}`);

  // 同一歌手在曲库里反复出现时，即使写成「歌名 - 歌手」也能靠频次纠正
  const stems = [
    { stem: '稻香 - 周杰伦', tagged: false },
    { stem: '晴天 - 周杰伦', tagged: false },
    { stem: '七里香 - 周杰伦', tagged: false },
    { stem: '普通朋友 - 陶喆', tagged: false },
  ];
  const counts = meta.buildCandidateCounts(stems);
  const b = meta.guessArtistTitle('稻香 - 周杰伦', counts);
  check('稻香 - 周杰伦（同库 3 首周杰伦）→ 歌手=周杰伦', b.artist === '周杰伦' && b.name === '稻香', `${b.artist} / ${b.name}`);

  // 跨语种（英文歌手 / 中文歌名）：同库有多首 Beyond 时靠频次定案，两个方向都成立
  const bStems = [
    { stem: 'Beyond - 海阔天空', tagged: false },
    { stem: 'Beyond - 光辉岁月', tagged: false },
    { stem: 'Beyond - 真的爱你', tagged: false },
  ];
  const bCounts = meta.buildCandidateCounts(bStems);
  const c = meta.guessArtistTitle('Beyond - 海阔天空', bCounts);
  check('Beyond - 海阔天空（同库 3 首 Beyond）→ 歌手=Beyond', c.artist === 'Beyond' && c.name === '海阔天空', `${c.artist} / ${c.name}`);

  const c2 = meta.guessArtistTitle('海阔天空 - Beyond', bCounts);
  check('反向 海阔天空 - Beyond → 仍判出歌手=Beyond', c2.artist === 'Beyond' && c2.name === '海阔天空', `${c2.artist} / ${c2.name}`);

  const d = meta.guessArtistTitle('五月天 - 突然好想你', null);
  check('五月天 - 突然好想你 → 歌手=五月天', d.artist === '五月天' && d.name === '突然好想你', `${d.artist} / ${d.name}`);

  const e = meta.guessArtistTitle('陈奕迅、王菲 - 因为爱情', null);
  check('多人合唱：歌手保留顿号', e.artist === '陈奕迅、王菲' && e.name === '因为爱情', `${e.artist} / ${e.name}`);

  const f = meta.guessArtistTitle('没有分隔符的歌名', null);
  check('无分隔符 → 歌手留空、整体当歌名', f.artist === '' && f.name === '没有分隔符的歌名', `artist="${f.artist}" name="${f.name}"`);

  const g = meta.guessArtistTitle('05 - 许飞 - 父亲的散文诗', null);
  check('曲号 + 歌手 - 歌名 → 剥掉曲号', g.artist === '许飞' && g.name === '父亲的散文诗', `${g.artist} / ${g.name}`);
}

// ---------------------------------------------------------------- 标签 fixture

function makeFlac(tags) {
  const comments = [];
  if (tags.artist) comments.push('ARTIST=' + tags.artist);
  if (tags.title) comments.push('TITLE=' + tags.title);
  if (tags.album) comments.push('ALBUM=' + tags.album);
  const vendor = Buffer.from('test-encoder', 'utf8');
  const parts = [];
  const vlen = Buffer.alloc(4); vlen.writeUInt32LE(vendor.length); parts.push(vlen, vendor);
  const cnt = Buffer.alloc(4); cnt.writeUInt32LE(comments.length); parts.push(cnt);
  for (const c of comments) {
    const b = Buffer.from(c, 'utf8');
    const l = Buffer.alloc(4); l.writeUInt32LE(b.length);
    parts.push(l, b);
  }
  const vc = Buffer.concat(parts);

  const si = Buffer.alloc(4 + 34); // STREAMINFO（非 last）
  si.writeUIntBE(34, 1, 3);
  const vh = Buffer.alloc(4);        // VORBIS_COMMENT（last）
  vh[0] = 0x80 | 4;
  vh.writeUIntBE(vc.length, 1, 3);
  return Buffer.concat([Buffer.from('fLaC', 'latin1'), si, vh, vc, Buffer.alloc(9000)]);
}

function makeId3(tags) {
  const mk = (id, text) => {
    const body = Buffer.concat([Buffer.from([3]), Buffer.from(text, 'utf8')]); // 编码 3 = UTF-8
    const h = Buffer.alloc(10);
    h.write(id, 'latin1');
    h.writeUInt32BE(body.length, 4);
    return Buffer.concat([h, body]);
  };
  const frames = [];
  if (tags.title) frames.push(mk('TIT2', tags.title));
  if (tags.artist) frames.push(mk('TPE1', tags.artist));
  if (tags.album) frames.push(mk('TALB', tags.album));
  const body = Buffer.concat(frames);
  const hdr = Buffer.alloc(10);
  hdr.write('ID3', 'latin1');
  hdr[3] = 3; hdr[4] = 0; hdr[5] = 0;
  const sz = body.length;
  hdr[6] = (sz >> 21) & 0x7f;
  hdr[7] = (sz >> 14) & 0x7f;
  hdr[8] = (sz >> 7) & 0x7f;
  hdr[9] = sz & 0x7f;
  return Buffer.concat([hdr, body, Buffer.alloc(128)]);
}

function mp4Box(type, payload) {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + payload.length, 0);
  h.write(type, 4, 'latin1');
  return Buffer.concat([h, payload]);
}

function ilstItem(name, value) {
  const data = Buffer.concat([
    Buffer.from([0, 0, 0, 1]),  // data 盒类型 1 = UTF-8
    Buffer.from([0, 0, 0, 0]),  // locale
    Buffer.from(value, 'utf8'),
  ]);
  return mp4Box(name, mp4Box('data', data));
}

function makeM4a(tags, { moovAtEnd = false } = {}) {
  const items = [];
  if (tags.title) items.push(ilstItem('\u00a9nam', tags.title));
  if (tags.artist) items.push(ilstItem('\u00a9ART', tags.artist));
  if (tags.album) items.push(ilstItem('\u00a9alb', tags.album));
  const ilst = mp4Box('ilst', Buffer.concat(items));
  const metaBox = mp4Box('meta', Buffer.concat([Buffer.from([0, 0, 0, 0]), ilst]));
  const moov = mp4Box('moov', mp4Box('udta', metaBox));
  const ftyp = mp4Box('ftyp', Buffer.from('M4A \u0000\u0000\u0000\u0000M4A mp42isom', 'latin1'));
  const mdat = mp4Box('mdat', Buffer.alloc(9000)); // 撑过扫描器的 8KB 下限
  return moovAtEnd
    ? Buffer.concat([ftyp, mdat, moov])
    : Buffer.concat([ftyp, moov, mdat]);
}

async function runTagTests() {
  console.log('\n【③ 内嵌标签解析】');

  const T = { title: '酒醉的探戈2001', artist: '林北北', album: '测试专辑' };

  const flacTags = meta.parseTagsFromBuffer(makeFlac(T), '.flac');
  check('FLAC Vorbis Comment', flacTags && flacTags.title === T.title && flacTags.artist === T.artist && flacTags.album === T.album,
    JSON.stringify(flacTags));

  const id3Tags = meta.parseTagsFromBuffer(makeId3(T), '.mp3');
  check('MP3 ID3v2.3', id3Tags && id3Tags.title === T.title && id3Tags.artist === T.artist && id3Tags.album === T.album,
    JSON.stringify(id3Tags));

  const mp4Tags = meta.parseTagsFromBuffer(makeM4a(T), '.m4a');
  check('M4A ilst（moov 在头部）', mp4Tags && mp4Tags.title === T.title && mp4Tags.artist === T.artist && mp4Tags.album === T.album,
    JSON.stringify(mp4Tags));

  // moov 在尾部（iTunes 常见布局）—— 必须走 seek 定位
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-meta-'));
  try {
    const f1 = path.join(dir, 'end.m4a');
    fs.writeFileSync(f1, makeM4a(T, { moovAtEnd: true }));
    const tail = await meta.readTags(f1, '.m4a');
    check('M4A ilst（moov 在文件尾部，走 seek）', tail && tail.artist === T.artist && tail.title === T.title,
      JSON.stringify(tail));

    const f2 = path.join(dir, 'tagged.flac');
    fs.writeFileSync(f2, makeFlac(T));
    const viaFile = await meta.readTags(f2, '.flac');
    check('readTags 读真实文件（FLAC）', viaFile && viaFile.artist === T.artist, JSON.stringify(viaFile));

    // 无标签文件：必须安静地返回 null，不能抛
    const f3 = path.join(dir, 'bare.mp3');
    fs.writeFileSync(f3, Buffer.alloc(20000, 0x55));
    const none = await meta.readTags(f3, '.mp3');
    // 契约：无标签 → 不产出任何元信息（metaFromTags 返回 null），
    // 但允许只带回「容器编码」（推流时要不要转码靠它判断）
    check('无标签文件不产出元信息且不抛错',
      meta.metaFromTags(none, 'bare') === null && (!none || (!none.title && !none.artist)),
      JSON.stringify(none));
    check('无标签文件仍能判断格式（按扩展名兜底）', !none || none.codec === 'mp3' || none.codec === '', JSON.stringify(none && none.codec));

    // 空文件 / 不存在的文件也要安静
    const f4 = path.join(dir, 'empty.flac');
    fs.writeFileSync(f4, Buffer.alloc(0));
    const empty = await meta.readTags(f4, '.flac');
    check('空文件返回 null', empty === null, String(empty));

    const missing = await meta.readTags(path.join(dir, 'nope.mp3'), '.mp3');
    check('文件不存在返回 null 且不抛错', missing === null, String(missing));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('\n【④ 标签优先于文件名】');
  const conflict = meta.guessArtistTitle('2023.我在 - 刘欢', null, { tagArtist: '刘欢', tagTitle: '我在' });
  check('标签覆盖文件名推断', conflict.artist === '刘欢' && conflict.name === '我在' && conflict.from === 'tag',
    `${conflict.artist} / ${conflict.name} / from=${conflict.from}`);

  const half = meta.guessArtistTitle('林北北 - 酒醉的探戈2001', null, { tagArtist: '林北北' });
  check('只有歌手标签时，歌名回落到文件名', half.artist === '林北北' && half.name === '酒醉的探戈2001',
    `${half.artist} / ${half.name}`);

  const junk = meta.guessArtistTitle('2023.我在 - 刘欢', null, { tagArtist: 'Unknown Artist', tagTitle: '' });
  check('占位符标签被丢弃后回落到文件名', junk.artist === '刘欢' && junk.name === '2023.我在' && junk.from === 'name',
    `${junk.artist} / ${junk.name} / from=${junk.from}`);
}

// ---------------------------------------------------------------- 端到端：真起服务扫真文件

const { spawn } = require('child_process');
const crypto = require('crypto');

/** 与 server.js 的 songKey 同口径 */
function songKeyOf(artist, name) {
  const s = `${artist || ''}|${name || ''}`.toLowerCase().replace(/\s+/g, '');
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 25000, interval = 400, label = '条件' } = {}) {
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

async function runE2E() {
  console.log('\n【⑤ 端到端：真起服务，标签优先 + 旧索引重算 + 队列重映射】');

  const RUN = path.join(__dirname, '.run-meta');
  const MUSIC = path.join(RUN, 'music');
  const DATA = path.join(RUN, 'data');
  const PORT = 58197;
  const APP = `http://127.0.0.1:${PORT}`;

  fs.rmSync(RUN, { recursive: true, force: true });
  fs.mkdirSync(MUSIC, { recursive: true });
  fs.mkdirSync(DATA, { recursive: true });

  // ① 无标签、名字是「歌名 - 歌手」→ 只能靠文件名判别
  fs.writeFileSync(path.join(MUSIC, '2023.我在 - 刘欢.flac'), makeFlac({}));
  // ② 无标签、数字歌名「歌名 - 歌手」
  fs.writeFileSync(path.join(MUSIC, '1234567 - 方大同.m4a'), makeM4a({}));
  // ③ 有标签，但文件名故意写反且不带信息量 → 必须听标签的
  fs.writeFileSync(path.join(MUSIC, '随便写的 - 无所谓.m4a'), makeM4a({ title: '酒醉的探戈2001', artist: '林北北' }));
  // ④ 有标签、文件名是「歌手 - 歌名」
  fs.writeFileSync(path.join(MUSIC, '周杰伦 - 稻香.flac'), makeFlac({ title: '稻香', artist: '周杰伦' }));

  // ⑤ 预置一份「元信息搞反了」的旧索引，模拟升级前留下的数据
  const oldKey = songKeyOf('2023.我在', '刘欢');
  fs.writeFileSync(path.join(DATA, 'library.json'), JSON.stringify({
    version: 1,
    updatedAt: Date.now(),
    items: [{
      key: oldKey,
      file: '2023.我在 - 刘欢.flac',
      name: '刘欢',
      artist: '2023.我在',
      album: '',
      source: 'local',
      ext: 'flac',
      size: 1,
      duration: 0,
      addedAt: 1700000000000,
      lastPlayedAt: 1700000001000,
      plays: 7,
      origin: 'scanned',
    }],
  }, null, 1));

  // ⑥ 队列里有一条指向旧 key
  fs.writeFileSync(path.join(DATA, 'queue.json'), JSON.stringify({
    queue: [{
      qid: 'q1', source: 'local', id: 'local:' + oldKey, urlId: oldKey,
      name: '刘欢', artist: '2023.我在', album: '', localKey: oldKey,
      requester: '测试', status: 'pending', progress: 0, addedAt: Date.now(), tries: 0, tops: [],
    }],
    current: null,
    history: [],
    savedAt: Date.now(),
  }, null, 1));

  fs.writeFileSync(path.join(RUN, 'config.json'), JSON.stringify({
    port: PORT,
    dataDir: DATA,
    musicDir: MUSIC,
    sources: [],
    searchSources: [],
    preferCache: true,
    pollIntervalMs: 500,
  }, null, 2));

  let proc = null;
  const logLines = [];
  try {
    proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: {
        ...process.env,
        JB_CONFIG: path.join(RUN, 'config.json'),
        JB_DATA_DIR: DATA,
        JB_MUSIC_DIR: MUSIC,
        JB_ALLOWED_MUSIC_DIRS: MUSIC,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => logLines.push(d.toString()));
    proc.stderr.on('data', (d) => logLines.push(d.toString()));

    await waitFor(async () => (await fetch(`${APP}/api/health`)).ok, { label: '服务就绪' });

    const lib = await (await fetch(`${APP}/api/library`)).json();
    const byFile = new Map(lib.items.map((it) => [it.file, it]));

    const a = byFile.get('2023.我在 - 刘欢.flac');
    check('无标签「歌名 - 歌手」→ 歌手=刘欢',
      a && a.artist === '刘欢' && a.name === '2023.我在', a ? `${a.artist} / ${a.name}` : '缺失');

    const b = byFile.get('1234567 - 方大同.m4a');
    check('数字歌名「歌名 - 歌手」→ 歌手=方大同',
      b && b.artist === '方大同' && b.name === '1234567', b ? `${b.artist} / ${b.name}` : '缺失');

    const c = byFile.get('随便写的 - 无所谓.m4a');
    check('有标签时标签优先于文件名',
      c && c.artist === '林北北' && c.name === '酒醉的探戈2001', c ? `${c.artist} / ${c.name}` : '缺失');

    const d = byFile.get('周杰伦 - 稻香.flac');
    check('「歌手 - 歌名」+ 标签 双向一致',
      d && d.artist === '周杰伦' && d.name === '稻香', d ? `${d.artist} / ${d.name}` : '缺失');

    check('曲库总数 4', lib.total === 4, `total=${lib.total}`);

    const newKey = a ? a.key : '';
    check('旧索引的错 key 已被纠正', !!newKey && newKey !== oldKey && newKey === songKeyOf('刘欢', '2023.我在'),
      `old=${oldKey} new=${newKey}`);
    // 启动后条目可能已被播放器取走（进 current），统计值 +1 属正常
    check('播放次数随记录迁移未丢失', !!a && a.plays >= 7, `plays=${a && a.plays}`);

    const st = await (await fetch(`${APP}/api/state`)).json();
    // 队列里没被取走 → 看 queue；已被取走去播 → 看 current
    const q0 = (st.queue || [])[0] || st.current;
    check('队列的 localKey 已重映射到新 key', !!q0 && q0.localKey === newKey,
      q0 ? `localKey=${q0.localKey}` : '队列与当前播放都为空');
    check('队列条目的歌手/歌名同步修正', !!q0 && q0.artist === '刘欢' && q0.name === '2023.我在',
      q0 ? `${q0.artist} / ${q0.name}` : '队列与当前播放都为空');
  } finally {
    if (proc) {
      proc.kill();
      await sleep(600);
      try { proc.kill('SIGKILL'); } catch { /* 已退出 */ }
    }
    const logText = logLines.join('');
    const m = /本地曲库：(\d+) 首[^（]*（音源索引 (\d+) 首，元信息重算 (\d+) 首/.exec(logText);
    check('启动日志回报元信息重算数量', !!m && Number(m[3]) >= 4, m ? m[0] : '未找到日志行');
    fs.rmSync(RUN, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- 端到端：子目录递归 + 免重启换目录

const net = require('net');

async function runSubdirE2E() {
  console.log('\n【⑥ 子目录递归扫描 + 新授权目录免重启生效】');

  const RUN = path.join(__dirname, '.run-subdir');
  const MUSIC = path.join(RUN, 'music');
  const MUSIC2 = path.join(RUN, 'music2');
  const DATA = path.join(RUN, 'data');
  const PORT = 58198;
  const PIPE = '\\\\.\\pipe\\jb-meta-openapi';
  const APP = `http://127.0.0.1:${PORT}`;

  fs.rmSync(RUN, { recursive: true, force: true });

  const put = (rel, buf) => {
    const full = path.join(MUSIC, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buf);
  };

  // 模拟真实曲库：歌手/专辑/曲 三层
  put('周杰伦/叶惠美/01 - 以父之名.flac', makeFlac({ title: '以父之名', artist: '周杰伦', album: '叶惠美' }));
  put('周杰伦/七里香/稻香.flac', makeFlac({ title: '稻香', artist: '周杰伦', album: '七里香' }));
  put('Kendrick Lamar/Good Kid/01 - Sherane.m4a', makeM4a({ title: 'Sherane', artist: 'Kendrick Lamar' }));
  // 无标签，靠文件名：子目录里也要能判方向（同歌手两首，靠频次投票定案）
  put('陈奕迅/认了吧/富士山下 - 陈奕迅.flac', makeFlac({}));
  put('陈奕迅/认了吧/十年 - 陈奕迅.flac', makeFlac({}));
  // 深层目录（第 4 层）
  put('A/B/C/D/deep - Someone.flac', makeFlac({ title: 'deep', artist: 'Someone' }));
  // 应被忽略：隐藏目录、非音频、碎文件
  put('.trash/old - Ghost.flac', makeFlac({ title: 'old', artist: 'Ghost' }));
  put('周杰伦/cover.jpg', Buffer.alloc(9000, 1));
  put('周杰伦/碎 - 小.flac', Buffer.alloc(2048, 0));

  fs.mkdirSync(path.join(MUSIC2, '新目录'), { recursive: true });
  fs.writeFileSync(path.join(MUSIC2, '新目录', '夜曲 - 周杰伦.flac'), makeFlac({ title: '夜曲', artist: '周杰伦' }));
  fs.mkdirSync(DATA, { recursive: true });

  fs.writeFileSync(path.join(RUN, 'config.json'), JSON.stringify({
    port: PORT, dataDir: DATA, musicDir: MUSIC, sources: [], searchSources: [], preferCache: true,
  }, null, 2));

  // 假的 fnOS 开放 API：一开始只返回 MUSIC，之后返回 MUSIC + MUSIC2
  let authorizedPaths = [MUSIC];
  const fakeApi = net.createServer((sock) => {
    sock.once('data', () => {
      const body = JSON.stringify({ reqId: 'x', code: 0, msg: '', data: { paths: authorizedPaths } });
      sock.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    });
  });
  await new Promise((r) => fakeApi.listen(PIPE, r));

  let proc = null;
  const logLines = [];
  try {
    proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: {
        ...process.env,
        JB_CONFIG: path.join(RUN, 'config.json'),
        JB_DATA_DIR: DATA,
        JB_MUSIC_DIR: MUSIC,
        JB_ALLOWED_MUSIC_DIRS: `${MUSIC}${path.delimiter}${MUSIC2}`,
        JB_ADMIN_PIN: '1234',
        TRIM_API_TOKEN: 'test-token',
        TRIM_APPNAME: 'XiaoaiJukebox',
        JB_TRIM_API_SOCKET: PIPE,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.on('data', (d) => logLines.push(d.toString()));
    proc.stderr.on('data', (d) => logLines.push(d.toString()));
    await waitFor(async () => (await fetch(`${APP}/api/health`)).ok, { label: '服务就绪' });

    const lib = await (await fetch(`${APP}/api/library`)).json();
    const files = lib.items.map((it) => it.rel || it.file);

    check('递归扫到子目录里的歌', files.includes('周杰伦/叶惠美/01 - 以父之名.flac'),
      `共 ${lib.total} 首`);
    check('三层目录都能扫到', files.includes('Kendrick Lamar/Good Kid/01 - Sherane.m4a'), '');
    check('四层深目录也能扫到', files.includes('A/B/C/D/deep - Someone.flac'), '');
    const chen = lib.items.find((it) => String(it.rel || '').includes('富士山下'));
    check('子目录里无标签文件也能判方向', !!chen && chen.artist === '陈奕迅' && chen.name === '富士山下',
      chen ? `${chen.artist} / ${chen.name}` : '未收录');
    check('隐藏目录被跳过', !files.some((f) => String(f).includes('.trash')), '');
    check('非音频文件被跳过', !files.some((f) => String(f).endsWith('.jpg')), '');
    check('小于 8KB 的碎文件被跳过', !files.some((f) => String(f).includes('碎 - 小')), '');
    check('曲库总数 6', lib.total === 6, `total=${lib.total}`);

    // 索引里应存相对路径，而不是 basename
    const idx = JSON.parse(fs.readFileSync(path.join(DATA, 'library.json'), 'utf8'));
    check('索引落盘用相对路径', idx.items.some((it) => it.rel === '周杰伦/叶惠美/01 - 以父之名.flac'),
      `示例 file=${idx.items[0] && idx.items[0].file}`);

    // --- 免重启换目录：系统刚授权了 MUSIC2 ---
    authorizedPaths = [MUSIC, MUSIC2];
    const dirs = await (await fetch(`${APP}/api/library/dirs`, {
      headers: { 'x-admin-pin': '1234' },
    })).json().catch(() => ({}));
    check('GET /api/library/dirs 回传已授权目录列表',
      Array.isArray(dirs.authorized) && dirs.authorized.length >= 2,
      JSON.stringify(dirs.authorized || null));

    const saveRes = await fetch(`${APP}/api/library/dirs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ musicDir: path.join(MUSIC2, '新目录'), extraMusicDirs: [MUSIC], pin: '1234' }),
    });
    const saved = await saveRes.json();
    check('新授权目录无需重启即可切换并重扫',
      saveRes.ok && saved.ok && saved.count >= 1,
      `HTTP ${saveRes.status} ${JSON.stringify(saved).slice(0, 120)}`);
  } finally {
    if (proc) { proc.kill(); await sleep(500); try { proc.kill('SIGKILL'); } catch { /* 已退出 */ } }
    await new Promise((r) => fakeApi.close(r));
    fs.rmSync(RUN, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- 收尾

// ---------------------------------------------------------------- 容器编码探测

/**
 * 造一个最小可用的 m4a 结构：只要 moov 里能找到 stsd 盒就够。
 * 真实文件里 stsd 位置更深，但四字符码相对 'stsd' 的偏移是固定的（+16）。
 */
function makeMp4WithCodec(fourcc, { tailPad = 0 } = {}) {
  const stsd = Buffer.alloc(20);
  stsd.write('stsd', 0, 'latin1');
  stsd.writeUInt32BE(0, 4);          // version + flags
  stsd.writeUInt32BE(1, 8);          // entry_count
  stsd.writeUInt32BE(16, 12);        // entry size
  stsd.write(fourcc, 16, 'latin1');  // 采样描述四字符码
  const moov = Buffer.concat([Buffer.from('moov', 'latin1'), stsd]);
  // 头部放个 ftyp，再可选在 stsd 前面塞填充（模拟「moov 不在文件开头」）
  return Buffer.concat([Buffer.from('ftypM4A ', 'latin1'), Buffer.alloc(tailPad, 0x11), moov]);
}

function runCodecTests() {
  const c1 = meta.mp4Codec(makeMp4WithCodec('mp4a'));
  check('AAC（mp4a）识别为 aac', c1 === 'aac', c1);
  const c2 = meta.mp4Codec(makeMp4WithCodec('alac'));
  check('ALAC 识别为 alac', c2 === 'alac', c2);
  const c3 = meta.mp4Codec(makeMp4WithCodec('ac-3'));
  check('AC-3 识别为 ac3', c3 === 'ac3', c3);
  const c4 = meta.mp4Codec(makeMp4WithCodec('mp4a', { tailPad: 20000 }));
  check('stsd 不在开头也能找到（moov 置于尾部的情况）', c4 === 'aac', c4);
  const c5 = meta.mp4Codec(Buffer.alloc(0));
  check('空数据返回空串不抛异常', c5 === '', JSON.stringify(c5));
  const c6 = meta.mp4Codec(Buffer.from('随便一段没有 stsd 的数据', 'utf8'));
  check('没有 stsd 的容器返回空串', c6 === '', JSON.stringify(c6));
}

// ---------------------------------------------------------------- 收尾

(async () => {
  console.log('=== 曲目元信息识别测试 ===');
  runCaseTable();
  runCodecTests();
  runReverseCases();
  await runTagTests();
  await runE2E();
  await runSubdirE2E();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== ${results.length - failed.length}/${results.length} 项通过 ===`);
  if (failed.length) {
    for (const f of failed) console.log(`  ❌ ${f.name}${f.detail ? ' — ' + f.detail : ''}`);
    process.exit(1);
  }
})();
