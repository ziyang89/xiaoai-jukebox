'use strict';
/** 临时工具：校验 index.html 里的内联 JS 语法 + DOM id 引用完整性 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const file = path.join(__dirname, '..', 'public', 'index.html');
const html = fs.readFileSync(file, 'utf8');

const m = html.match(/<script>([\s\S]*?)<\/script>/);
if (!m) {
  console.log('❌ 没找到 <script> 段');
  process.exit(1);
}

const tmp = path.join(__dirname, '_tmp-ui.js');
fs.writeFileSync(tmp, m[1], 'utf8');
try {
  execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
  console.log('✅ 前端内联 JS 语法 OK（' + m[1].length + ' 字符）');
} catch (e) {
  console.log('❌ 前端 JS 语法错误：\n' + (e.stderr ? e.stderr.toString() : e.message));
  process.exit(1);
} finally {
  fs.unlinkSync(tmp);
}

// DOM id 引用检查
const ids = new Set([...html.matchAll(/id="([A-Za-z0-9_]+)"/g)].map((x) => x[1]));
const used = new Set([...html.matchAll(/\$\('([A-Za-z0-9_]+)'\)/g)].map((x) => x[1]));
const missing = [...used].filter((x) => !ids.has(x));
console.log(`   HTML 定义 id ${ids.size} 个，JS 引用 ${used.size} 个`);
console.log(missing.length ? `❌ 引用了但不存在的 id：${missing.join(', ')}` : '✅ 所有 $() 引用的元素都存在');

// 反向：定义了但没用到的（仅提示）
const unused = [...ids].filter((x) => !used.has(x) && !html.includes(`"${x}"`));
if (unused.length) console.log(`   （提示：未被 JS 用到的 id：${unused.join(', ')}）`);

// ---- 新功能静态检查（2026-10-29：搜索建议 / 点歌手听热歌）
const feat = [];
const push = (name, ok, detail) => {
  feat.push({ name, ok: !!ok });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? '  — ' + detail : ''}`);
};
// 页面分两个 <script>（主逻辑 + 牛马鼓励器 IIFE）→ 断言必须扫全部，只取第一段会漏掉摸鱼等新功能
const js = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]).join('\n');

push(
  '#qPop 建议面板挂在点歌的 .searchbar 内（挂按钮上就只剩按钮那么宽）',
  /<div class="searchbar">[\s\S]{0,320}?id="qPop"/.test(html)
);
push('.sugpop 是自绘面板（深色，不用原生控件）', /\.sugpop\{/.test(html) && /\.sugpop\.on\{display:block\}/.test(html));
push('建议支持键盘（↑↓ 选择 / Enter 采用 / Esc 关闭）',
  /ArrowDown/.test(js) && /ArrowUp/.test(js) && /pickSug\(/.test(js) && /Escape/.test(js));
push('建议请求有防抖（250ms）', /sugTimer = setTimeout/.test(js));
push('建议请求有竞态保护（过期响应丢弃）', /seq !== sugSeq/.test(js));
push('建议失败静默（catch 里只有注释，不弹错误）', /catch \{\s*\n\s*\/\* 静默/.test(js));
push('歌手名可点（.arLink 带 data-mid）', /class="arLink" data-mid=/.test(js) && /\.arLink\{/.test(html));
push('点歌手走独立接口 /api/singer/songs', /\/api\/singer\/songs/.test(js));
push('热歌列表复用同一套行渲染（rowHtml/renderSongList）',
  /function rowHtml\(/.test(js) && /function renderSongList\(/.test(js));

// 扫码登录 + 凭据时效提示（2026-10-29：qm_keyst 约 24h 失效）
push('QQ 面板有「扫码登录」按钮与二维码容器',
  /id="amQQQrBtn"/.test(html) && /id="amQQQrImg"/.test(html) && /id="amQQQrBox"/.test(html));
push('二维码容器默认隐藏（点按钮才出现）',
  /id="amQQQrBox"[^>]*style="display:none"/.test(html));
push('二维码有白底（深色页里不留白扫不动）',
  /\.qrbox img\{[^}]*background:#fff/.test(html));
push('扫码走 /api/admin/qq/qr + 轮询接口',
  /\/api\/admin\/qq\/qr/.test(js) && /\/api\/admin\/qq\/qr\/poll/.test(js));
push('轮询带 x-admin-pin 头（GET 没有 body）', /'x-admin-pin': pin/.test(js));
push('轮询有次数上限（不会无限打）', /qrCount > 90/.test(js));
push('面板收起/关闭时停轮询', /function qrHide\(/.test(js) && /qrHide\(\)/.test(js));
push('凭据年龄会显示在状态里（超过 20h 提示重新扫码）',
  /keyAgeHours/.test(js) && /keyStale/.test(js));
push('曲库排序条存在且四种排序都在',
  /id="libSort"/.test(html)
  && ['recent', 'plays', 'added', 'name'].every((s) => new RegExp(`data-sort="${s}"`).test(html)));
push('曲库请求带上 sort 参数（否则切了排序不生效）',
  /\/api\/library\?limit=300&sort=/.test(js) && /encodeURIComponent\(libSort\)/.test(js));
push('排序选择持久化在 localStorage', /localStorage\.setItem\('libSort'/.test(js));
push('按播放次数排时左侧显示名次', /class="rank/.test(js) && /libSort === 'plays'/.test(js));
push('封面：本地文件走内嵌封面接口（不再只有占位图标）',
  /function coverSrcOf/.test(js) && /\/api\/cover\?local=/.test(js));
push('封面：正在播放卡片会真的画出来（含换歌重建）',
  /function paintNowCover/.test(js) && /paintNowCover\(c\)/.test(js));
push('封面图填满容器（否则小图居中留白）', /\.cov>img\{[^}]*object-fit:cover/.test(html));
push('曲库行优先用回填好的 album.mid 取图',
  /const covSrc = coverSrcOf\(s\)/.test(js) && /coverSrcOf/.test(js));
push('曲库面板有「补封面」按钮与进度提示',
  /id="btnLibCovers"/.test(html) && /id="libCoverNote"/.test(html));
push('补封面会轮询进度并支持中途停止',
  /\/api\/library\/covers\/status/.test(js)
  && /\/api\/library\/covers\/backfill/.test(js)
  && /\/api\/library\/covers\/stop/.test(js));
push('「清空待播」收回成管理员专用（按钮默认藏起来 + 提交带口令）',
  /id="btnClear"[^>]*display:none/.test(html)
  && /bc\.style\.display = on \? '' : 'none'/.test(js)
  && /post\('\/api\/clear', \{ pin: adminPin \}\)/.test(js));

// 下班倒计时：纯前端跑本地时钟，任何一次改成服务端接口都是倒退
push('下班倒计时在右栏第一位（聊天室上方）',
  /<div class="col col-r">\s*(<!--[^>]*-->\s*)*<div class="offcard" id="offCard">/.test(html));
push('下班倒计时：时间可配（默认 09:00–18:00 只作兜底，实际读 state.commute），周六日不上班',
  /let ST = 9 \* 60, EN = 18 \* 60/.test(js)                    // 服务端配置还没回来时的默认值
  && /const c = LAST && LAST\.commute;/.test(js)                 // 真正的时间来自 state
  && /STXT = p2\(Math\.floor\(ST \/ 60\)\)/.test(js)           // 上下班文案跟着配置走
  && /if \(day === 0 \|\| day === 6\)/.test(js));
push('下班倒计时：午休也计入工时（上班→下班一条直线，13:30 不跳）',
  /SPAN = Math\.max\(1, EN - ST\);/.test(js)
  && /const left = EN - m;/.test(js)
  && /pct = Math\.min\(100, \(m - ST\) \/ SPAN \* 100\)/.test(js)
  && !/worked\(m\)/.test(js) && !/const NET = /.test(js));
push('下班倒计时：最后 1 小时转金 + 已下班满格金条',
  /if \(left <= 60\) cls \+= ' gold';/.test(js)
  && /\.offcard\.gold \.offnum/.test(html) && /\.offcard\.done \.offfill/.test(html));
push('下班倒计时不走服务端（纯本地时钟）',
  !/\/api\/off|\/api\/work/.test(js) && /window\.__offAt/.test(js));

// 定时关闭多时段（一天关两次）
push('定时关闭：两个时间输入框，一次提交成 ats 数组',
  /id="slAt2"/.test(html)
  && /\.modal \.row\.timerow input\{flex:1/.test(html)
  && /sleepApi\(\{ ats: list, repeat \}\)/.test(js)
  && /\$\('slAt2'\)\.value/.test(js));
push('定时关闭：时段列表在弹层状态与顶栏提示里都显示',
  /ats\.map\(\(x\) => esc\(x\)\)\.join\('、'\)/.test(js)
  && /function sleepAtsOf/.test(js)
  && /定时关闭：\$\{ats\.join\('、'\)\}/.test(js));

// 待播放列表：内容没变就不要重建 DOM（否则每 2 秒刷新会把 hover 高亮/选中文字抹掉 = 整行闪）
push('待播放列表只在内容变化时才重建 DOM',
  /function paintQueueHtml\(html\)\{/.test(js)
  && /if \(html === queueHtmlCache\) return;/.test(js)
  && /paintQueueHtml\(d\.queue\.map/.test(js)
  && (js.match(/\$\('queue'\)\.innerHTML =/g) || []).length === 1);   // 只允许出现在 paintQueueHtml 里

// 底栏收进顶栏（2026-11-04）：音量 → 右上角下拉；管理员 → 右上角 ⚙ 设置卡里
push('底栏整条已移除（不再有 .dock / 底栏投票 / 底栏锁）',
  !/class="dock"/.test(html) && !/id="btnSkip"/.test(html)
  && !/class="skipbtn"/.test(html) && !/class="lockbtn"/.test(html) && !/--dockh/.test(html));
push('音量下拉挂在 header 里（#btnVol + #volPop 都在 <header> 内）',
  /<header>[\s\S]*?id="btnVol"[\s\S]*?id="volPop"[\s\S]*?<\/header>/.test(html));
push('音量是「点一下才下拉」，面板默认收起',
  /\.volpop\{[^}]*display:none/.test(html) && /\.volpop\.show\{display:block\}/.test(html)
  && /function volPopShow\(on\)/.test(js));
push('音量面板：点外部 / Esc 收起，拖滑块不会自己关',
  /document\.addEventListener\('click', \(\) => volPopShow\(false\)\)/.test(js)
  && /volPop\.onclick = \(e\) => e\.stopPropagation\(\)/.test(js)
  && /if \(e\.key === 'Escape'\) volPopShow\(false\)/.test(js));
push('音量跟随 /api/state 同步，但拖动中不被打断',
  /!volDirty\) paintVol\(d\.volume\)/.test(js)
  && /function paintVol\(v\)/.test(js) && /volDirty = true/.test(js));
push('header 带 position:relative（窄屏 body 变 block 后 flex item 的 z-index 会失效，下拉就被卡片盖住）',
  /header\{[^}]*position:relative[^}]*z-index:30/.test(html));
push('音量图标随档位变（0 静音 / <50 小 / ≥50 大）',
  /'🔇' : \(shown < 50 \? '🔈' : '🔊'\)/.test(js));
push('管理员入口挪进右上角设置卡（#setupCard 内 #btnAdmin）',
  /id="setupCard"[\s\S]*?id="btnAdmin"[\s\S]*?<\/div>\s*<\/div>/.test(html));
push('管理员解锁态在设置卡里可见（按钮文案 + #amStat）',
  /const on = !!adminPin;[\s\S]{0,320}?\$\('amStat'\)/.test(js));
push('投票切歌只剩「正在播放」卡片一个按钮（底栏那个删干净）',
  !/\$\('btnSkip'\)/.test(js) && /\$\('skipCnt'\)/.test(js) === false
  && (js.match(/\$\('btnVoteSkip'\)\.onclick/g) || []).length === 1);

// 「正在播放」卡片的标签/投票人行数一变就撑高卡片 → 下面整块待播放列表上下跳（看起来像在闪）
push('标签区固定单行（不换行 + 定高），标签数量变化不撑高卡片',
  /\.tags\{[^}]*flex-wrap:nowrap[^}]*height:19px/.test(html)
  && /\.tag\{[^}]*flex:none/.test(html));
push('投票人区预留一行高度（.vwho min-height）', /\.votebar \.vwho\{[^}]*min-height:15px/.test(html));
push('标签只在内容变化时才重写 DOM', /nowTagsCache/.test(js));
push('时长不再重复塞进标签（进度条右侧已有）', !/时长 \$\{fmtTime\(c\.duration\)\}/.test(js));

// 投票文案两套措辞宽度差 33px + 文字区不吸宽 → 在线人数一抖红色切歌按钮左右横跳 32px（11-05 修）
push('投票文案统一成「还差 N 票（x/y）」一套写法',
  !/切歌需要/.test(js) && /切歌还差 <b>\$\{left\}<\/b> 票（\$\{total\}\/\$\{need\}）/.test(js));
push('投票行文字区吸走剩余宽度，文案长短不推动右边按钮',
  /\.votebar > div:first-child\{[^}]*flex:1 1 auto[^}]*min-width:0/.test(html));
push('投票人名单单行省略（超长不换行、不撑高整行）',
  /\.votebar \.vwho\{[^}]*text-overflow:ellipsis[^}]*height:15px/.test(html));

// 歌手榜（11-05）：一行 4 个 + 真实歌手照（QQ T001 CDN，服务端代理落盘）
push('歌手榜是横向滑动轨道（固定高度，滑动不挤占上面的待播列表）',
  /\.shrow\{[^}]*display:flex[^}]*overflow-x:auto/.test(html) &&
  /\.schip\{[^}]*flex:0 0 66px/.test(html));
push('轨道可拖动/滚轮横滑，且滑动不会误触发点歌（无「展开更多」按钮）',
  /scrollLeft/.test(js) && /pointerdown/.test(js) && /wheel/.test(js) &&
  /railMovedAt/.test(js) && !/singerExpanded/.test(js) && !/singerAll/.test(js));
push('歌手头像走 /api/singer/avatar 服务端代理（带姓氏色块兜底）',
  /\/api\/singer\/avatar\?name=/.test(js) && /onerror="this\.remove\(\)"/.test(js));
push('歌手榜重建签名不含播放次数（否则每 2 秒重建 <img> = 头像闪）',
  !/sig = JSON\.stringify\(singerData\)/.test(js) && /shown\.map\(\(x\) => x\.name\)\.join/.test(js));
push('歌手榜数据来自后端聚合（state.singers），不再用 mock',
  /if \(d\.singers\) paintSingers\(d\.singers\)/.test(js) && /const SINGER_MOCK = \[\];/.test(js));
push('卡片标题只剩「点歌打榜 + 位数」：ⓘ 规则、副标题文字全部去掉',
  /<h2>🎤 点歌打榜 <span class="n" id="singerN">/.test(html) &&
  !/为偶像打\s?call/.test(html) && !/id="singerInfo"/.test(html));
push('打榜规则浮层（DOM/CSS/JS）已彻底移除，不留死代码',
  !/id="singerPop"/.test(html) && !/class="hintpop"/.test(html) &&
  !/singerPopShow/.test(js) && !/spTotal/.test(js) && !/\.hintpop/.test(html));
push('点歌手头像/名字 = 搜 TA 的歌（chip 带 data-name + 可聚焦，事件委托走 loadSinger）',
  /role="button" tabindex="0"[\s\S]{0,80}data-name="\$\{esc\(s\.name\)\}"/.test(js) &&
  /\$\('singerList'\)\.onclick = \(e\) => \{[\s\S]{0,140}closest\('\.schip'\)/.test(js) &&
  /loadSinger\(chip\.dataset\.mid \|\| '', name\)/.test(js) &&
  /e\.key !== 'Enter' && e\.key !== ' '/.test(js));
push('loadSinger 没 mid 也能用（只给名字，服务端反查 mid）',
  /if \(!mid && !name\) return;/.test(js) && /n=20&name=\$\{encodeURIComponent\(name \|\| ''\)\}/.test(js));

// 只要计数被跳过（旧版本已敲过 / 某次 chat 失败没落盘 / 多标签页）就永远不触发。
const featBad = feat.filter((x) => !x.ok);
if (featBad.length) console.log(`❌ 新功能静态检查有 ${featBad.length} 项未通过`);

process.exit(missing.length || featBad.length ? 1 : 0);
