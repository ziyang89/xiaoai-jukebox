/**
 * tests/charts.js — 榜单接口自测（QQ/网易云映射、缓存 TTL、前端接线）
 * 跑法：node tests/charts.js   （打桩 fetch，不打真网；--live 才走真网）
 */
'use strict';
process.env.JB_DATA_DIR = require('os').tmpdir() + '/jb-charts-test-' + Date.now();
require('fs').mkdirSync(process.env.JB_DATA_DIR, { recursive: true });

const path = require('path');
const ROOT = path.join(__dirname, '..');
const S = require(path.join(ROOT, 'server.js'));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? '✅' : '❌'} ${name}${ok && detail !== undefined ? '  — ' + detail : ''}${!ok && detail !== undefined ? '  — ' + detail : ''}`);
}
function section(t) { console.log(`\n— ${t}`); }

const realFetch = global.fetch;
const CANNED = {};
function stubFetch() {
  global.fetch = async (url) => {
    const u = String(url);
    for (const [key, val] of Object.entries(CANNED)) {
      if (u.includes(key)) {
        if (typeof val === 'function') return val(u);
        const body = JSON.stringify(val);
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => body };
      }
    }
    throw new Error(`打桩 fetch 没命中：${u.slice(0, 80)}`);
  };
}

async function main() {
  stubFetch();

  section('① 榜单定义');
  check('8 张榜单（QQ 四张 + 网易云四张）', S.CHART_DEFS.length === 8, String(S.CHART_DEFS.length));
  check('key 不重复', new Set(S.CHART_DEFS.map((c) => c.key)).size === 8);
  check('只有 qq / netease 两家（酷狗酷我有防护没接）',
    S.CHART_DEFS.every((c) => c.src === 'qq' || c.src === 'netease'));

  section('② QQ 榜映射');
  const richQQ = () => ({
    ok: true, status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({
      topList: {
        data: {
          data: {
            title: '热歌榜',
            songInfoList: [
              { name: '一眼万年', singer: [{ name: '林俊杰', mid: '001BLpXF2DyJe2' }], album: { name: '她说', mid: '000TuW8h0AH2n4' }, interval: 269 },
              { name: '晴天', singer: [{ name: '周杰伦' }], album: { name: '叶惠美', mid: 'abc' }, interval: 270 },
              { name: '', singer: [], album: {}, interval: 0 },
            ],
          },
        },
      },
    }),
  });
  let qqCalls = 0;
  CANNED['u.y.qq.com'] = () => { qqCalls++; return richQQ(); };
  S.chartCache.clear();
  const qq = await S.getChart('qq-hot');
  check('QQ：榜单名取自接口返回（title）', qq.label === '热歌榜', qq.label);
  check('QQ：歌名/歌手/时长/album.mid 映射正确',
    qq.items.length === 2 && qq.items[0].name === '一眼万年' && qq.items[0].artist === '林俊杰' &&
    qq.items[0].duration === 269 && qq.items[0].picId === '000TuW8h0AH2n4');
  check('QQ：空名条目被丢掉', qq.items.every((x) => x.name));
  check('QQ：条目带 local 标记（测试环境曲库为空 → false）', qq.items.every((x) => x.local === false));

  // 风控兜底：songInfoList 变空但 data.song 还在（2026-12-07 线上实录）
  CANNED['u.y.qq.com'] = () => ({
    ok: true, status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({
      topList: {
        data: {
          data: {
            title: '热歌榜',
            songInfoList: [],
            song: [
              { rank: 1, title: '一眼万年', singerName: '林俊杰', singerMid: '001BLpXF2DyJe2', albumMid: '000TuW8h0AH2n4' },
              { rank: 2, title: '晴天', singerName: '周杰伦', singerMid: 'x', albumMid: 'y' },
            ],
          },
        },
      },
    }),
  });
  S.chartCache.clear();
  const qqb = await S.getChart('qq-new');
  check('QQ 兜底：songInfoList 空时改吃 data.song（时长缺就 0）',
    qqb.items.length === 2 && qqb.items[0].name === '一眼万年' && qqb.items[0].artist === '林俊杰' &&
    qqb.items[0].duration === 0 && qqb.items[0].picId === '000TuW8h0AH2n4');

  section('③ 网易云榜映射');
  CANNED['music.163.com'] = () => ({
    ok: true, status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({
      code: 200,
      result: {
        name: '热歌榜',
        tracks: [
          { id: 1973665667, name: '海屿你', artists: [{ name: '张三' }], album: { name: '专辑X', picUrl: 'https://p1.music.126.net/a.jpg' }, duration: 251000 },
          { id: 2, name: '歌二', artists: [{ name: '李四' }, { name: '王五' }], album: { name: '' }, duration: 180000 },
        ],
      },
    }),
  });
  const ne = await S.getChart('ne-hot');
  check('网易云：榜单名/歌名/歌手/时长（ms→s）正确',
    ne.label === '热歌榜' && ne.items[0].name === '海屿你' && ne.items[0].artist === '张三' && ne.items[0].duration === 251);
  check('网易云：多歌手用 " / " 连接 + picUrl 直出',
    ne.items[1].artist === '李四 / 王五' && ne.items[0].picUrl.includes('music.126.net'));

  section('④ 缓存');
  CANNED['u.y.qq.com'] = () => { qqCalls++; return richQQ(); };
  S.chartCache.clear();
  await S.getChart('qq-hot'); // 预热（兜底用例清过缓存）
  const before = qqCalls;
  const qq2 = await S.getChart('qq-hot');
  check('TTL 内第二次不重新拉（cached=true，请求次数不变）',
    qq2.cached === true && qqCalls === before, `calls=${qqCalls}`);
  let threw = null;
  try {
    CANNED['u.y.qq.com'] = () => { throw new Error('boom'); };
    await S.getChart('qq-rush');
  } catch (e) { threw = e; }
  check('没缓存的榜拉不到会抛错', !!threw && /boom/.test(threw.message), threw && threw.message);
  let unknown = null;
  try { await S.getChart('nope'); } catch (e) { unknown = e; }
  check('不认识的 key 抛错', !!unknown && /不认识的榜单/.test(unknown.message));

  section('⑤ 前端接线（源码断言）');
  const srvSrc = require('fs').readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const idx = require('fs').readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  check('/api/charts 路由已注册', srvSrc.includes("'/api/charts'"));
  check('榜单页签 tabChart + 榜单容器 chartBody 都在', idx.includes("id=\"tabChart\"") && idx.includes('id="chartBody"'));
  check('chips 渲染 + 点榜走五源搜索（chartPick）', idx.includes('function renderChartChips') && idx.includes('function chartPick'));
  check('榜单列表不覆盖搜索结果区（独立 #chartList）', idx.includes('id="chartList"'));

  section('⑥ 真实接口（网络不通就跳过，不算失败）');
  if (process.argv.includes('--live')) {
    global.fetch = realFetch;
    for (const key of ['qq-hot', 'ne-hot']) {
      try {
        const t0 = Date.now();
        const c = await S.getChart(key);
        check(`真实 ${key}：${c.items.length} 首（${Date.now() - t0}ms）首条「${c.items[0] && c.items[0].name} - ${c.items[0] && c.items[0].artist}」`, c.items.length > 10);
      } catch (e) {
        console.log(`  ⏭  ${key} 真实接口跳过：${e.message}`);
      }
    }
  }

  global.fetch = realFetch;
  const bad = results.filter((r) => !r.ok);
  console.log(`\n共 ${results.length} 项，通过 ${results.length - bad.length}，失败 ${bad.length}`);
  if (bad.length) {
    console.log('失败项：');
    for (const x of bad) console.log(`  ❌ ${x.name}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('测试自身崩了：', e);
  process.exitCode = 1;
});
