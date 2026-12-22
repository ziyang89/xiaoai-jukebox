'use strict';
/**
 * 小爱点歌台 · 后端服务
 * ============================================================
 * 零 npm 依赖（Node 22 内置 http / fetch / fs）。
 *
 * 六个职责：
 *   ① 音源搜索取链   自建 QQ 源（直连官方接口，不占公共配额）
 *   ② 音频落地缓存   命中本地即秒播；未命中则下载入 NAS 曲库（养本地库）
 *   ③ 点歌队列       内存队列 + JSON 持久化（重启不丢）
 *   ④ 播放推流       直连小米 MIoT 协议（Mina UBus）推流
 *   ⑤ 自动续播       轮询播放状态 + 时长兜底，播完自动切下一首
 *   ⑥ 手机端 H5      /public/index.html
 *
 * 约束：
 *   · 在线直链寿命短 → 不复用直链，只复用已下载的音频文件
 *   · HTTP 200 ≠ 可用 → 下载后必须用 magic bytes 校验音频真伪
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const os = require('os');
// 纯 JS 二维码编码器（MIT，Kazuhiko Arase），TV 端「扫码点歌」用；项目保持零 npm 依赖
const qrcode = require('./lib/qrcode.js');
const musicMeta = require('./lib/music-meta.js');
const audioTranscode = require('./lib/audio-transcode.js');

const ROOT = __dirname;
const CFG_FILE = process.env.JB_CONFIG || path.join(ROOT, 'config.json');
const VERSION = '2.5.0';

/** 在线音源由 online 配置管理，包括 QQ、酷狗、酷我、咪咕和网易云。 */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.apk': 'application/vnd.android.package-archive',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

/**
 * 内置静音音频的虚拟文件名（不落盘，请求时现场生成）。
 * 用途：插件万一没有 stop/pause 时，推这段 1 秒静音给音箱 ——
 * 音乐被顶掉、播完即静音结束，效果等同于"停"。
 */
const SILENCE_NAME = '__silence.mp3';
const SILENCE_SEC = 1;
let _silenceBuf = null;

/** 生成一段合法的 MP3 静音流：MPEG1 Layer3 / 128kbps / 44.1kHz，每帧 417B */
function silenceMp3() {
  if (_silenceBuf) return _silenceBuf;
  const frame = Buffer.alloc(417); // 全 0 数据 = 静音
  frame[0] = 0xff;
  frame[1] = 0xfb; // MPEG1 · Layer3 · 无 CRC
  frame[2] = 0x90; // bitrate=128kbps · 44.1kHz · 无 padding
  frame[3] = 0x64; // joint stereo
  const n = Math.max(1, Math.round(SILENCE_SEC / 0.026122)); // 每帧 1152/44100 秒
  _silenceBuf = Buffer.concat(Array.from({ length: n }, () => frame));
  return _silenceBuf;
}

// ---------------------------------------------------------------- 配置

const DEFAULT_CONFIG = {
  port: 58092,
  /** 音箱能访问到的本服务地址。留空则自动探测本机内网 IP */
  publicBase: '',
  /**
   * 电视端「扫码点歌」二维码里的地址。留空则用 publicBase（局域网 IP）。
   * 只影响二维码，不改音频流地址 —— 音箱仍然走局域网直连，
   * 所以手机能访问的外网域名不会连带影响播放。
   */
  qrBase: '',
  /**
   * 外网访问地址（可选）：用户自己的 DDNS 域名或反向代理地址。
   * 只填 `scheme://host[:port]`，不要带路径；用于生成外网二维码与页面里的外网入口。
   * 音箱拉流仍然走 publicBase（局域网），不受这里影响。
   */
  wan: { enabled: null, base: '', key: '', riskAck: false },
  /** 访客访问口令：扫码/浏览器首次访问用；管理员口令仍用于改设置 */
  access: { key: '' },
  /** 音频落地目录（网络音频下载到这里，也扫描这里已有的本地音乐） */
  musicDir: path.join(ROOT, 'music'),
  /**
   * 额外扫描目录（只读入，不往里下载）。可以是 NAS 上已有的音乐文件夹。
   * config.json 里写数组；JB_EXTRA_MUSIC_DIRS 用冒号分隔多个路径。
   */
  extraMusicDirs: [],
  /**
   * 可以**原样直通**给音箱的格式。默认 mp3 + flac。
   * ----------------------------------------------------------------
   * - mp3：所有机型都吃，永远直通。
   * - flac：Sound Pro（L17A）等机型原生支持，直通能保留无损，也不额外耗 CPU / 缓存。
   * 不在列表里的（m4a / wav / ogg …）会先转 mp3 再推：m4a 里可能是 ALAC，
   * 部分固件解不了，表现为「字节推完了但进度一动不动」。
   * 可用 JB_DIRECT_FORMATS="mp3,flac,wav" 覆盖。
   */
  directFormats: ['mp3', 'flac'],
  /** 转码缓存上限（MB）：无损 FLAC 单曲约 25MB，2GB 只够 80 首，会频繁重转 */
  transcodeCacheMB: 4096,
  /** 转 mp3 时的码率（无损源转 FLAC 不受影响） */
  transcodeBitrate: '192k',
  /** 运行数据目录 */
  dataDir: path.join(ROOT, 'data'),

  engine: {
    /** 小米账号（手机号/邮箱），直连 account.xiaomi.com 登录，不需要任何第三方服务 */
    username: '',
    password: '',
    /** 指定音箱的 Mina deviceID；留空则自动挑：优先 L17A（Sound Pro）且在线 */
    deviceId: '',
  },

  /**
   * 多在线音源调度参数：多家并发搜，谁先给出「能播的完整音频」用谁。
   *   QQ     自有会员 cookie（最稳，320k）
   *   酷狗/酷我/咪咕 公开接口（免登录，128k 居多）
   *   网易云 公开接口（免登录，128k，outer/url 302 取链）
   *
   * ⚠️ 取到链接不算数，一律先探测再推给音箱：
   *    拉 128KB 头 → 算 MP3 时长 → 时长不足原曲 85% 判片段。
   */
  online: {
    /** 顺序 = 优先级：第一名在最前，换源时按这个顺序往后试 */
    order: ['qq', 'kugou', 'kuwo', 'migu', 'netease'],
    /** 单独关掉某一家（顺序保留，只是不参与） */
    enabled: { qq: true, kugou: true, kuwo: true, migu: true, netease: true },
    /** 取到链接后是否探测（关掉就退回「平台说能放就信」，不建议） */
    probe: true,
    /** 单源搜索超时 */
    searchTimeoutMs: 3200,
    /** 单源取链超时 */
    resolveTimeoutMs: 5000,
    /** 探测时长下限（秒），太短的不要 */
    minSongSec: 45,
    /** 探测时长 / 原曲时长 低于这个比例 → 判试听片段 */
    minFullShare: 0.85,
    /** 「确定性失败」记忆时长：付费/无版权/片段，这段时间内不再问它 */
    deadTtlMs: 12 * 60 * 60 * 1000,
  },

  /**
   * QQ 音乐自建音源（用你的会员 cookie 直连官方接口）。
   *
   * 怎么拿 key：浏览器登录 y.qq.com → F12 → Application/存储 → Cookies →
   *   复制 `qm_keyst` 的值；`uin` 就是 QQ 号。
   *
   * ⚠️ 这是账号凭据：只写 <dataDir>/runtime-config.json（跟着数据卷走、不随镜像上传），
   *    或者用管理员口令走 POST /api/admin/qq 写入。绝不落到 config.json 模板里。
   */
  qq: {
    key: '',
    uin: '',
    /** 设备指纹，随便一串数字；换一个等于"换台设备"，用于规避同设备限速 */
    guid: '',
    /** 音质：320k（默认，音箱兼容最好）| 128k | flac（体积约 5 倍，音箱不一定吃得下） */
    quality: '320k',
  },
  /**
   * 网易云音乐账号（扫码登录，凭据自动保存）。
   * 登录后可取 exhigh（320k），VIP 账号可取 lossless（FLAC）。
   * 凭据只写 <dataDir>/runtime-config.json，不落 config.json。
   */
  netease: {
    /** MUSIC_U cookie，扫码成功后自动写入 */
    musicU: '',
    /** __csrf cookie */
    csrf: '',
    /** 音质：standard(128k) | higher(192k) | exhigh(320k，默认) | lossless(FLAC) */
    quality: 'exhigh',
  },
  /** 单源取链重试次数 */
  retry: 3,
  /** 目标码率 */
  br: 320,
  /** 每次搜索返回条数 */
  searchCount: 20,

  /**
   * 专辑封面 CDN 基址（默认腾讯 y.gtimg.cn）。
   * 可配置只为让测试指到本地 mock，生产不要动它。
   */
  coverCdn: 'https://y.gtimg.cn',

  /**
   * 已缓存的歌一律用 NAS 本地文件，绝不回音源再拉一次。
   * 关掉它就等于"每次都重新下载"，正常不要关。
   */
  preferCache: true,
  /** 曲库索引落盘文件（默认 <dataDir>/library.json） */
  libraryIndexFile: '',
  /** 搜索结果里最多置顶多少首"已缓存"的命中曲目 */
  localTopN: 10,

  /**
   * 播放停滞自愈：连续多少次「全零读数」判定为卡住并主动重推。
   * 按默认轮询 2s 算，12 次 ≈ 24 秒。设 0 可关闭自愈。
   */
  stallIdlePolls: 12,

  /**
   * 随机电台：待播队列空了，自动从 NAS 曲库随机挑一首接着放。
   *
   * 这是"永远不冷场"的兜底 —— 家里来客人时没人点歌，也不至于突然安静。
   * 它只放**已经下载到 NAS 的歌**（不碰音源、不烧配额），所以不限量。
   * 管理员「停止播放」会临时把它按住（否则停不掉），下次有人点歌自动解除。
   */
  autoRadio: true,
  /** 随机电台记住最近播过的多少首（轮完一圈才可能重复），曲库小于这个数就全库随机 */
  radioRecentMax: 10,
  /** 随机电台连续起播失败几次后，暂停多久再试（防止坏文件把调度器刷爆） */
  radioErrorPauseSec: 60,

  /**
   * 定时关闭（睡眠定时器）单次最长可设多少分钟。
   *
   * 到点后：立刻停声 + 把调度器按住（`state.sleepHold`），**队列不清空** ——
   * 半夜被关掉的那几首明天还在，点歌 / 「继续播放」就能接着放。
   * 上限定 12 小时纯粹是防手抖（把 30 输成 3000 再按确定）。
   */
  sleepMaxMin: 720,

  /**
   * 右栏「下班倒计时」卡片（纯展示，不参与任何调度）。
   *
   * 上下班时间每个公司都不一样，所以做成配置项：设置面板里改 → 落 runtime-config.json；
   * `enabled=false` 时整张卡从前端隐藏（家里用不上这套作息）。
   * 只走工作日（周一~周五），周末固定显示"今天不上班"。
   */
  commute: { enabled: true, start: '09:00', end: '18:00' },

  /** 推流前统一设置的音量（0-100） */
  volume: 15,
  /** 是否在推流前强制设置音量 */
  forceVolume: true,

  /** 播放状态轮询间隔 */
  pollIntervalMs: 2000,
  /**
   * 进度条防跳：状态接口偶发的"全零读数"连续出现多少次才认账。
   *
   * 真机实测（小米 Sound Pro）：播放中大约每 7 秒会闪一次
   * `{state:"idle", position:0, duration:0}`（单次，不影响实际播放）。
   * 照单全收的话，网页上的进度条就会「归零 → 弹回 → 再归零」来回跳。
   * 默认 3 次（轮询 2s → 约 6 秒）：少于这个次数一律沿用上一次的进度。
   * 设为 1 = 不防抖（退回旧行为，仅排障用）。
   */
  statusBlipHold: 3,
  /**
   * 进度"超前"容差（秒）：进度最多可以比"这首歌已经播了多久"超前多少。
   *
   * 为什么要用挂钟卡一下：上一首的流在推流后还会往前走一两秒（实测 190 → 202），
   * 这个假值**比真值大、而且还在动**，只靠"看到进度在动"是拦不住的，
   * 结果就是界面上的时间**卡死在假值上**（用户 10-17 报的"时间不动了"）。
   * 80 秒前才开始播的曲子，不可能已经播到 3:32 —— 用挂钟一比就露馅。
   * 留几秒余量是给音箱缓冲/预读用的。设为 0 = 完全按挂钟卡（可能偏严）。
   */
  statusLeadSec: 8,
  /** 防误判：新推流后这段时间内绝不因为状态接口而切歌（音箱起播有延迟） */
  minPlaySec: 12,
  /**
   * 单曲超时兜底：超过"真实时长 + 该秒数"仍未报结束则强制切歌。
   * 正常情况下由 decideEnd 的「挂钟判尾」处理，这里只兜底位置数据全程不可信的极端情况。
   */
  overtimeGraceSec: 12,
  /** 队列中预下载的曲目数（预热，减少等待） */
  prefetchCount: 2,
  /** 并发下载数 */
  downloadConcurrency: 2,
  /**
   * 单曲最多尝试次数（限流/网络抖动属于"可恢复错误"，绝不能把歌丢掉）。
   * 每次失败会把曲目放回队首，等冷却结束再试。
   */
  maxTries: 5,

  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  logLevel: 'info',

  /**
   * 管理员口令（可空）。
   * 空 = 还没设置 → 前端引导现场设置，口令以 sha256(salt+pin) 存 <dataDir>/admin.json，
   * 绝不留明文、也绝不下发给前端。
   * 设置后，"停止播放"这类影响全场的操作必须凭它才能执行。
   */
  adminPin: '',

  // ---------------- 聊天室 / 在线人数 / 投票切歌 ----------------

  /** 聊天室里最多保留多少条消息（内存 + 落盘） */
  chatMaxMessages: 200,
  /** 昵称最大长度 */
  nickMaxLen: 12,
  /**
   * 昵称占用多久没人用就自动释放（秒）。默认 7 天。
   *
   * 为什么需要它：clientId 存在浏览器 localStorage 里 —— 一旦清了浏览器数据、
   * 换手机或换浏览器，那个人就换了新 clientId，**旧昵称会永久锁死**（家庭场景
   * 比如「妈妈」换台设备就再也用不了这个名字）。
   * 有了 TTL，只要昵称原主人在这个期限内出现过（心跳/发言/点歌都算），占用就续期；
   * 超过期限没人用 → 视为弃用，别人可以认领。
   * 设为 0 = 永不过期（退回旧行为）。
   */
  nickTtlSec: 7 * 86400,
  /** 多少毫秒没心跳就当这个人离开了聊天室 */
  onlineWindowMs: 20000,
  /** 单条聊天消息最大长度 */
  chatMaxLen: 300,
  /** 同一个人两次发消息的最小间隔（毫秒），防刷屏 */
  chatMinGapMs: 600,
  /**
   * 切歌需要「超过聊天室在线人数的一半」的票数：
   *   need = floor(在线人数 / 2) + 1
   * 比如 1 人 → 1 票；2 人 → 2 票；3 人 → 2 票；4 人 → 3 票。
   * 设为 0 则退回"点了就切"的老行为。
   */
  skipVoteEnabled: true,
  /**
   * 队列「👍 往前挪一位」需要几个**不同的人**点赞（人手一票，可撤）。
   * 默认 3 = 「点赞超过 2 名才往前进一步」：1 个人点不动自己的歌，得凑够 3 个人。
   * 设为 1 就退回"点一下就挪"的老行为（不推荐，容易被一个人把队排乱）。
   */
  queueTopNeed: 3,
};

function deepMerge(base, over) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined && v !== null && v !== '') {
      out[k] = v;
    }
  }
  return out;
}

function loadConfig() {
  let user = {};
  if (fs.existsSync(CFG_FILE)) {
    try {
      user = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    } catch (e) {
      log('warn', `config.json 解析失败，使用默认配置：${e.message}`);
    }
  } else {
    log('warn', `未找到 ${CFG_FILE}，使用默认配置（播放引擎凭据可能缺失）`);
  }
  let cfg = deepMerge(DEFAULT_CONFIG, user);
  // 环境变量覆盖（容器部署用）
  if (process.env.JB_PORT) cfg.port = Number(process.env.JB_PORT);
  // 播放引擎（小米账号直连）：JB_MI_USER / JB_MI_PASS / JB_MI_DEVICE
  if (process.env.JB_MI_USER) cfg.engine.username = process.env.JB_MI_USER;
  if (process.env.JB_MI_PASS) cfg.engine.password = process.env.JB_MI_PASS;
  if (process.env.JB_MI_DEVICE) cfg.engine.deviceId = process.env.JB_MI_DEVICE;
  // 老变量名兼容（曾经叫 JB_ENGINE_*）
  if (process.env.JB_ENGINE_USER) cfg.engine.username = process.env.JB_ENGINE_USER;
  if (process.env.JB_ENGINE_PASS) cfg.engine.password = process.env.JB_ENGINE_PASS;
  if (process.env.JB_ENGINE_DEVICE) cfg.engine.deviceId = process.env.JB_ENGINE_DEVICE;
  if (process.env.JB_VOLUME) cfg.volume = Number(process.env.JB_VOLUME);
  if (process.env.JB_MIN_PLAY_SEC) cfg.minPlaySec = Number(process.env.JB_MIN_PLAY_SEC);
  if (process.env.JB_MAX_TRIES) cfg.maxTries = Number(process.env.JB_MAX_TRIES);
  if (process.env.JB_POLL_MS) cfg.pollIntervalMs = Number(process.env.JB_POLL_MS);
  if (process.env.JB_STATUS_BLIP_HOLD) cfg.statusBlipHold = Number(process.env.JB_STATUS_BLIP_HOLD);
  if (process.env.JB_STATUS_LEAD_SEC) cfg.statusLeadSec = Number(process.env.JB_STATUS_LEAD_SEC);
  if (process.env.JB_PUBLIC_BASE) cfg.publicBase = process.env.JB_PUBLIC_BASE;
  if (process.env.JB_QR_BASE) cfg.qrBase = process.env.JB_QR_BASE;
  if (process.env.JB_WAN_BASE) cfg.wan.base = process.env.JB_WAN_BASE;
  if (process.env.JB_WAN_KEY) cfg.wan.key = process.env.JB_WAN_KEY;
  if (process.env.JB_ACCESS_KEY) cfg.access.key = process.env.JB_ACCESS_KEY;
  if (process.env.JB_WAN_ENABLED != null && process.env.JB_WAN_ENABLED !== '') {
    cfg.wan.enabled = !/^(0|false|no|off)$/i.test(process.env.JB_WAN_ENABLED);
  } else if (process.env.JB_WAN_BASE && process.env.JB_WAN_KEY) {
    cfg.wan.enabled = true;
  }
  if (process.env.JB_MUSIC_DIR) cfg.musicDir = process.env.JB_MUSIC_DIR;
  if (process.env.JB_EXTRA_MUSIC_DIRS) {
    // 冒号分隔多个路径，过滤空串
    cfg.extraMusicDirs = process.env.JB_EXTRA_MUSIC_DIRS
      .split(':').map((s) => s.trim()).filter(Boolean);
  }
  if (process.env.JB_DATA_DIR) cfg.dataDir = process.env.JB_DATA_DIR;
  // 想强制"每次都重新下载"时设 JB_PREFER_CACHE=0（默认开启缓存优先）
  if (process.env.JB_PREFER_CACHE) cfg.preferCache = !/^(0|false|no|off)$/i.test(process.env.JB_PREFER_CACHE);
  if (process.env.JB_LIBRARY_INDEX) cfg.libraryIndexFile = process.env.JB_LIBRARY_INDEX;
  if (process.env.JB_CHAT_MAX) cfg.chatMaxMessages = Number(process.env.JB_CHAT_MAX);
  if (process.env.JB_NICK_MAX) cfg.nickMaxLen = Number(process.env.JB_NICK_MAX);
  if (process.env.JB_NICK_TTL_SEC != null && process.env.JB_NICK_TTL_SEC !== '')
    cfg.nickTtlSec = Number(process.env.JB_NICK_TTL_SEC);
  if (process.env.JB_ONLINE_WINDOW_MS) cfg.onlineWindowMs = Number(process.env.JB_ONLINE_WINDOW_MS);
  if (process.env.JB_SKIP_VOTE) cfg.skipVoteEnabled = !/^(0|false|no|off)$/i.test(process.env.JB_SKIP_VOTE);
  // 下班倒计时（右栏展示用）：JB_COMMUTE_OFF=1 关掉这张卡，时间都是 HH:MM
  if (process.env.JB_COMMUTE_OFF)
    cfg.commute = { ...(cfg.commute || {}), enabled: !/^(1|true|yes|on)$/i.test(process.env.JB_COMMUTE_OFF) };
  if (process.env.JB_COMMUTE_START)
    cfg.commute = { ...(cfg.commute || {}), start: process.env.JB_COMMUTE_START };
  if (process.env.JB_COMMUTE_END)
    cfg.commute = { ...(cfg.commute || {}), end: process.env.JB_COMMUTE_END };
  if (process.env.JB_QUEUE_TOP_NEED) cfg.queueTopNeed = Number(process.env.JB_QUEUE_TOP_NEED);
  // QQ 自建源（凭据也可以走 env，容器里更省事）
  if (process.env.JB_QQ_KEY) cfg.qq.key = process.env.JB_QQ_KEY;
  if (process.env.JB_QQ_CDN) cfg.coverCdn = String(process.env.JB_QQ_CDN).replace(/\/+$/, '');
  if (process.env.JB_STALL_IDLE_POLLS) cfg.stallIdlePolls = Number(process.env.JB_STALL_IDLE_POLLS);
  if (process.env.JB_DIRECT_FORMATS)
    cfg.directFormats = String(process.env.JB_DIRECT_FORMATS).split(',').map((x) => x.trim()).filter(Boolean);
  if (process.env.JB_TRANSCODE_CACHE_MB) cfg.transcodeCacheMB = Number(process.env.JB_TRANSCODE_CACHE_MB);
  if (process.env.JB_TRANSCODE_BITRATE) cfg.transcodeBitrate = String(process.env.JB_TRANSCODE_BITRATE);
  if (process.env.JB_QQ_UIN) cfg.qq.uin = String(process.env.JB_QQ_UIN);
  if (process.env.JB_QQ_GUID) cfg.qq.guid = process.env.JB_QQ_GUID;
  if (process.env.JB_QQ_QUALITY) cfg.qq.quality = process.env.JB_QQ_QUALITY;

  // 运行期覆盖：Web 端「连接播放引擎」写入，落在数据卷里 → 容器重建不丢
  const overlay = runtimeCfgFile(cfg);
  if (overlay !== CFG_FILE && fs.existsSync(overlay)) {
    try {
      cfg = deepMerge(cfg, JSON.parse(fs.readFileSync(overlay, 'utf8')));
      // 记下凭据文件最后写入时间：`qm_keyst` 约 24h 失效，靠它提前提示"该重新扫码了"
      try {
        qqKeySavedAt = fs.statSync(overlay).mtimeMs || 0;
      } catch {
        /* 拿不到就算了，只影响提示 */
      }
      log('info', `已应用运行期配置：${overlay}`);
    } catch (e) {
      log('warn', `运行期配置解析失败，已忽略：${e.message}`);
    }
  }
  // 放在最后：环境变量优先级最高（想用 env 顶掉文件里的值就走这里）
  if (process.env.JB_ADMIN_PIN) cfg.adminPin = process.env.JB_ADMIN_PIN;

  // 只认这五个在线音源，配置里的其它值一律丢弃
  const KNOWN_SOURCES = ['qq', 'kugou', 'kuwo', 'migu', 'netease'];
  const pickSources = (v) =>
    (Array.isArray(v) ? v : [])
      .map((x) => String(x || '').toLowerCase().trim())
      .filter((x) => KNOWN_SOURCES.includes(x));
  // 老配置里的 sources/searchSources（单源时代）不再单独搬运 —— 一律以 online 段为准
  cfg.online = sanitizeOnlineCfg(cfg.online);

  // 环境变量（优先级最高）：JB_SOURCES_ORDER=qq,kuwo / JB_SOURCES_OFF=migu / JB_PROBE=0
  if (process.env.JB_SOURCES_ORDER) {
    const o = pickSources(process.env.JB_SOURCES_ORDER.split(','));
    if (o.length) cfg.online.order = o.concat(cfg.online.order.filter((s) => !o.includes(s)));
  }
  if (process.env.JB_SOURCES_OFF) {
    for (const s of pickSources(process.env.JB_SOURCES_OFF.split(','))) cfg.online.enabled[s] = false;
  }
  if (process.env.JB_PROBE) cfg.online.probe = !/^(0|false|no|off)$/i.test(process.env.JB_PROBE);
  if (process.env.JB_MIN_FULL_SHARE) {
    const v = Number(process.env.JB_MIN_FULL_SHARE);
    if (v > 0.3 && v <= 1) cfg.online.minFullShare = v;
  }

  return cfg;
}

/** 运行期配置文件位置（默认在 dataDir 下，便于跟着数据卷持久化） */
function runtimeCfgFile(cfg) {
  const dir = resolveDir((cfg && cfg.dataDir) || DEFAULT_CONFIG.dataDir);
  return process.env.JB_RUNTIME_CONFIG || path.join(dir, 'runtime-config.json');
}

/** 把一段配置合并写入运行期配置文件 */
async function saveRuntimeConfig(patch) {
  const file = runtimeCfgFile(CONFIG);
  let cur = {};
  try {
    if (fs.existsSync(file)) cur = JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    /* 读不出来就当空的，直接覆盖 */
  }
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify(deepMerge(cur, patch), null, 2), 'utf8');
  // 记住写入时刻：`qm_keyst` 约 24h 失效，前端据此提示"该重新扫码了"
  if (patch && patch.qq && patch.qq.key) qqKeySavedAt = Date.now();
  if (patch && patch.netease && patch.netease.musicU) neteaseLoginAt = Date.now();
  log('info', `运行期配置已保存：${file}`);
  return file;
}

/**
 * 精确写 wan 段：deepMerge 会忽略空字符串，导致「停用/清口令」写不进文件。
 * 这里只替换 cur.wan，其它运行期配置原样保留。
 */
async function saveWanCfg(wan) {
  const file = runtimeCfgFile(CONFIG);
  let cur = {};
  try {
    if (fs.existsSync(file)) cur = JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch { /* 读不出来就当空的 */ }
  cur.wan = wan;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify(cur, null, 2), 'utf8');
  log('info', `运行期配置已保存：${file}`);
  return file;
}

function resolveDir(p) {
  return path.isAbsolute(p) ? p : path.join(ROOT, p);
}

// ---------------------------------------------------------------- 日志

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };

/** 最近日志环形缓冲（排障用：容器里看不到 stdout 时可从 /api/diag/log 取） */
const LOG_RING = [];

function log(level, ...args) {
  // 注意：loadConfig 内部就会打日志，此时 CONFIG 尚未赋值
  const cfgMin = LEVELS[CONFIG?.logLevel] ?? 2;
  if ((LEVELS[level] ?? 2) > cfgMin) return;
  const ts = new Date().toLocaleString('zh-CN', { hour12: false });
  const tag = { error: 'ERR ', warn: 'WARN', info: 'INFO', debug: 'DBG ' }[level] || 'INFO';
  const line = `[${ts}] ${tag} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  try {
    LOG_RING.push(line);
    if (LOG_RING.length > 500) LOG_RING.splice(0, LOG_RING.length - 500);
  } catch {
    /* 日志缓冲不该影响主流程 */
  }
  console.log(line);
}

// ---------------------------------------------------------------- 音源层
// 在线音源按配置顺序搜索和降级；QQ 使用独立请求节流与熔断状态。

/** 现在还能不能指望自建 QQ 源（已配置 / 未熔断 / 未撞风控）—— 纯诊断用 */
function qqUsable() {
  if (!qqConfigured()) return false;
  if (isSourceDead('qq')) return false;
  return !(QQG.blockedUntil > Date.now());
}

/**
 * 这个下载错误是"可重试"的吗？
 * ------------------------------------------------------------
 * 网络抖动 / 取链偶发失败 / 会员权益临时不可用都属于"过一会儿再来就好"，
 * 绝不能把用户点的歌直接从队列里抹掉（那正是"加了歌队列却空了"的原因）。
 * 只有明显是数据本身有问题（歌曲下架、无版权、参数错误）才判为永久失败。
 */
const PERMANENT_ERR = /无版权|下架|不存在|找不到|404|无法播放|歌曲已删除|not found/i;
function isRetryableErr(msg) {
  const m = String(msg || '');
  if (PERMANENT_ERR.test(m)) return false;
  return true;
}

const searchCache = new Map(); // "count|keyword" -> { at, list }
const SEARCH_TTL_MS = 90 * 1000;

/**
 * 熔断：接口明确回「这个源不支持 / 凭据彻底无效」时，把该源记下来，一段时间内直接跳过。
 * 现在只剩 `qq` 一个源，这条主要防的是"key 被彻底吊销还反复重试"。
 */
const DEAD_SOURCE_TTL_MS = Math.max(1000, Number(process.env.JB_DEAD_SOURCE_TTL_MS) || 60 * 60 * 1000);
const deadSources = new Map(); // source -> 解封时间戳

/**
 * 预热失败后的退避窗口。
 * 预热失败刻意**不计入** tries（不占正式起播的重试预算），所以必须靠这个时间戳
 * 拦住"每轮轮询都重打一次音源"。
 */
const PREFETCH_BACKOFF_MS = Math.max(1000, Number(process.env.JB_PREFETCH_BACKOFF_MS) || 30 * 1000);

function isSourceDead(src) {
  const until = deadSources.get(src);
  if (!until) return false;
  if (Date.now() >= until) {
    deadSources.delete(src);
    log('info', `音源「${src}」熔断到期，重新尝试`);
    return false;
  }
  return true;
}

function markSourceDead(src, reason) {
  if (!src || deadSources.has(src)) return;
  deadSources.set(src, Date.now() + DEAD_SOURCE_TTL_MS);
  log('warn', `音源「${src}」判定不可用，${Math.round(DEAD_SOURCE_TTL_MS / 60000)} 分钟内跳过：${reason}`);
}

/** 永久错误：重试没有任何意义，直接冒泡 */
function permanentError(msg) {
  const e = new Error(msg);
  e.permanent = true;
  return e;
}

/**
 * 搜索（多在线音源并发：QQ + 酷狗 + 酷我 + 咪咕）
 * ------------------------------------------------------------
 * 各家并发、各自超时，合成一份去重后的列表
 * （同一首歌只显示一条，其它源挂在 `alts` 里备换源）。
 *
 * ⚠️ QQ 凭据没配时**跳过 QQ**，而不是让整次搜索抛错 —— 另外三家不需要任何登录。
 */
async function search(keyword, count = CONFIG.searchCount) {
  const ck = `${count}|${keyword}`;
  const hit = searchCache.get(ck);
  if (hit && Date.now() - hit.at < SEARCH_TTL_MS) {
    log('info', `搜索「${keyword}」→ 命中缓存 ${hit.list.length} 条`);
    return hit.list;
  }

  const list = await searchOnline(keyword, count);
  if (list.length) {
    searchCache.set(ck, { at: Date.now(), list });
    if (searchCache.size > 200) searchCache.delete(searchCache.keys().next().value);
  }
  return list;
}

/**
 * 取直链（**多源**：先问这首歌原本所属的源，不行再按配置顺序换源）
 * ------------------------------------------------------------
 * 这里只负责"派活"：
 *   ① 队列条目自带源内 ID（`source`+`id`）→ 先问这个源，命中就不用再搜一次；
 *   ② 这个源取不到（会员/片段/风控）→ 按 `online.order` 依次换源；
 *   ③ QQ 走它自己那套 `resolveQqOnly()`（含"换同歌手另一版本"），其余源走
 *      `resolveFromSource()`（取链 + **探测**，拒绝试听片段/非 mp3）。
 *
 * 换源是有代价的（可能换到翻唱），所以 `locateOn()` 的闸门比 QQ 换版更严：
 * 歌名必须一致或互为前缀、歌手必须包含、时长最接近的那条。
 */
async function resolveWithFallback(song) {
  const cfg = onlineCfg();
  const first = ONLINE_SRC[song.source] ? song.source : 'qq';
  const order = [first].concat(cfg.order.filter((s) => s !== first && cfg.enabled[s] !== false));
  const errs = [];

  for (const src of order) {
    if (src === 'qq' && !qqConfigured()) {
      errs.push('qq:未配置账号');
      continue;
    }
    if (isSourceDead(src)) {
      errs.push(`${src}:已熔断`);
      continue;
    }
    try {
      if (src === 'qq') return { ...(await resolveQqOnly(song)), probed: false };
      const r = await resolveFromSource(src, song);
      if (r.source !== song.source) log('info', `《${song.name}》改由 ${ONLINE_SRC[r.source].label} 提供`);
      return r;
    } catch (e) {
      errs.push(`${src}:${e.message}`);
      log('debug', `《${song.name}》${src} 取链失败：${e.message}`);
    }
  }
  throw new Error(`《${song.name}》在线音源都拿不到可播的完整音频（${errs.join('；')}）`);
}

/**
 * QQ 一家内部怎么取链
 * ------------------------------------------------------------
 * 老版本这里是一条 "qq → netease(GD) → …" 的降级链，还会在 GD 冷却时提前收手，
 * 结果是 GD 一挂就把整条链掐断（「点一首没一首」）。GD 移除后只剩一个源，
 * 链条本身没有意义了，这里只做三件事：
 *
 *   ① 歌来自别的源（曲库扫到的老条目）或只有歌名歌手 → 先在 QQ 里定位 mid + mediaMid
 *   ② 取链拿到 purl 就用
 *   ③ purl 为空（会员/付费/该版本无版权）→ 换**同歌手的另一个可播版本**，绝不换翻唱
 *
 * 返回 { url, br, quality, source:'qq', matched[, swapped] }
 */
async function resolveQqOnly(song) {
  if (!qqConfigured()) throw permanentError('未配置 QQ 音乐账号（qm_keyst / QQ 号）');
  if (isSourceDead('qq')) throw permanentError('QQ 音源已被熔断，稍后再试');

  let target = song;
  if (song.source !== 'qq' || !song.mediaMid) {
    const hits = await qqSearch(`${song.name} ${(song.artist || '').split('、')[0]}`.trim(), 5);
    const best = pickBest(hits, song);
    if (!best) throw new Error(`QQ 里找不到《${song.name}》`);
    target = best;
  }

  try {
    const r = await qqResolve(target);
    log('debug', `取链成功：qq《${song.name}》${r.quality}`);
    return { ...r, source: 'qq', matched: target };
  } catch (e) {
    // `QQ 无可用直链` = vkey 通了但 purl 为空（会员/付费/该版本无版权）。
    // 同一首歌常挂多个授权版本，换同歌手同名的另一版通常就能播。
    // 源级错误（code≠0 签名/凭据）是 permanent，换版也没用，直接冒泡。
    if (e.permanent || !/无可用直链/.test(e.message)) throw e;
    const alt = await findPlayableVersion(target);
    if (!alt) {
      throw new Error(
        /104003/.test(e.message)
          ? `《${target.name}》需要 QQ 会员/付费权益，且没找到可替代的可播版本`
          : e.message
      );
    }
    log('debug', `取链成功：qq《${song.name}》（换版《${alt.song.name}》）`);
    return {
      url: alt.url,
      br: alt.br,
      quality: alt.quality,
      source: 'qq',
      matched: alt.song,
      swapped: alt.song,
    };
  }
}

function pickBest(candidates, want) {
  if (!candidates.length) return null;
  const wantName = (want.name || '').toLowerCase().replace(/\s+/g, '');
  const wantArtist = (want.artist || '').split('、')[0].toLowerCase().replace(/\s+/g, '');
  let best = null;
  let bestScore = -1;
  for (const c of candidates) {
    const cn = c.name.toLowerCase().replace(/\s+/g, '');
    const ca = (c.artist || '').toLowerCase().replace(/\s+/g, '');
    let score = 0;
    if (cn === wantName) score += 3;
    else if (cn.includes(wantName) || wantName.includes(cn)) score += 1;
    if (wantArtist && ca.includes(wantArtist)) score += 2;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return bestScore > 0 ? best : candidates[0];
}

// ---------------------------------------------------------------- 多在线音源（酷狗 / 酷我 / 咪咕）
/**
 * 多家公开接口并发兜底：QQ 会员曲依赖 cookie、被风控就断，其余几家免登录。
 * 免费接口给的链接不可信，必须探测才能用：
 *   · 酷我 会员歌会给 11 秒试听片段，data.duration 也写 11；
 *   · 酷我 某些 rid 用 br=320kmp3 会回另一首歌的 128k 地址；
 *   · 咪咕 VIP 歌直接 cannotCode；酷狗付费歌 error=需要付费 + 空 url；
 *   · 任一家都可能给 m4a/flac（音箱只吃 mp3）。
 * 所以取到链接后一律 probeAudioUrl()：拉 128KB 头 → 解 MP3 帧算时长 →
 * 不足原曲 85%（minFullShare）判片段 → 通过才推给音箱。
 * 判死记 12 小时（songDead），只记确定性失败（付费/无版权/片段/非 mp3）。
 */

const ONLINE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const ONLINE_SRC = {
  qq: { label: 'QQ音乐' },
  kugou: { label: '酷狗' },
  kuwo: { label: '酷我' },
  migu: { label: '咪咕' },
  netease: { label: '网易云' },
};
const ONLINE_ORDER_DEFAULT = ['qq', 'kugou', 'kuwo', 'migu', 'netease'];

/** 把配置里的 online 段洗成可用形态（缺项补默认，越界值丢掉） */
function sanitizeOnlineCfg(raw) {
  const d = DEFAULT_CONFIG.online;
  const v = raw && typeof raw === 'object' ? raw : {};
  const order = (Array.isArray(v.order) ? v.order : [])
    .map((x) => String(x || '').toLowerCase().trim())
    .filter((x) => ONLINE_SRC[x]);
  for (const s of ONLINE_ORDER_DEFAULT) if (!order.includes(s)) order.push(s);
  const enabled = {};
  for (const s of ONLINE_ORDER_DEFAULT) {
    const b = v.enabled && v.enabled[s];
    enabled[s] = b === undefined ? true : !!b;
  }
  const num = (k, lo, hi) => {
    const n = Number(v[k]);
    return Number.isFinite(n) && n >= lo && n <= hi ? n : d[k];
  };
  return {
    order,
    enabled,
    probe: v.probe === undefined ? d.probe : !!v.probe,
    searchTimeoutMs: num('searchTimeoutMs', 800, 15000),
    resolveTimeoutMs: num('resolveTimeoutMs', 1000, 20000),
    minSongSec: num('minSongSec', 10, 300),
    minFullShare: num('minFullShare', 0.3, 1),
    deadTtlMs: num('deadTtlMs', 60000, 7 * 24 * 60 * 60 * 1000),
  };
}

/** 当前生效的音源配置（单测里 state 可能还没建好，退回 CONFIG） */
function onlineCfg() {
  const src = (typeof state !== 'undefined' && state && state.cfg) || (typeof CONFIG !== 'undefined' ? CONFIG : null);
  return sanitizeOnlineCfg(src && src.online);
}

/** 确定性失败（付费/无版权/片段）与"过会儿再来"要分开：只有前者值得记黑名单 */
function onlineFail(msg, definitive) {
  const e = new Error(msg);
  e.definitive = !!definitive;
  return e;
}

/** 带超时的 Promise.race，finally 里清定时器（不清会把事件循环多挂 3 秒） */
function withTimeout(p, ms, label) {
  let timer = null;
  const guard = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(`${label || '请求'}超时（>${ms}ms）`)), ms);
  });
  return Promise.race([p, guard]).finally(() => clearTimeout(timer));
}

/** 通用 GET（fetch + 超时 + UA），返回文本 */
async function onlineGet(url, opts = {}) {
  const ac = new AbortController();
  const ms = Math.max(800, Number(opts.timeoutMs) || onlineCfg().searchTimeoutMs);
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, {
      method: opts.method || 'GET',
      headers: { 'User-Agent': ONLINE_UA, Accept: '*/*', ...(opts.headers || {}) },
      signal: ac.signal,
      redirect: 'follow',
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status}${text ? ' ' + text.slice(0, 60) : ''}`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/** 通用 GET → JSON（个别接口偶尔裹一层杂字，兜底抠出第一段 JSON） */
async function onlineJson(url, opts = {}) {
  const text = await onlineGet(url, opts);
  try {
    return JSON.parse(text);
  } catch (_) {
    const m = text.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch (_2) {
        /* 落到下面报错 */
      }
    }
    throw new Error('音源返回的不是 JSON（接口可能改版了）');
  }
}

// ---- 酷狗
async function kugouSearch(kw, n) {
  const url =
    'http://mobilecdn.kugou.com/api/v3/search/song?format=json&page=1&pagesize=' +
    encodeURIComponent(String(n)) +
    '&showtype=1&keyword=' +
    encodeURIComponent(kw);
  const d = await onlineJson(url, { timeoutMs: onlineCfg().searchTimeoutMs });
  const info = d && d.data && Array.isArray(d.data.info) ? d.data.info : [];
  return info
    .map((s) => ({
      source: 'kugou',
      id: String(s.hash || ''),
      urlId: String(s.hash || ''),
      name: String(s.songname || '').trim(),
      // 酷狗的歌手字段是 `singername`（不是 singers），多歌手用「、」连接
      artist: String(s.singername || '').trim(),
      album: String(s.album_name || ''),
      duration: Number(s.duration) || 0,
      picUrl: s.album_id ? `https://imge.kugou.com/stdmusic/240/${s.album_id}.jpg` : '',
      // privilege: 0=网友上传 8=正版 ≥10=付费/会员
      restricted: Number(s.privilege) >= 10,
    }))
    .filter((x) => x.id && x.name);
}

async function kugouResolve(item) {
  const hash = String(item.urlId || item.id || '');
  if (!hash) throw new Error('酷狗缺少 hash');
  const d = await onlineJson(
    'http://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=' + encodeURIComponent(hash),
    { headers: { Referer: 'http://m.kugou.com/' }, timeoutMs: onlineCfg().resolveTimeoutMs }
  );
  const u = String(d.url || '');
  const ext = String(d.extName || 'mp3').toLowerCase();
  if (!u) {
    const why = String(d.error || (Number(d.privilege) >= 10 ? '需要付费/会员' : '没给直链'));
    throw onlineFail(`酷狗没给直链（${why}）`, /付费|会员|版权|下架|不存在/.test(why));
  }
  if (ext && ext !== 'mp3') throw onlineFail(`酷狗给的是 ${ext}（音箱只吃 mp3）`, true);
  const br = Number(d.bitRate) || 128;
  return {
    url: u,
    br,
    quality: `${br}k`,
    claimedSec: Number(d.timeLength) || Number(item.duration) || 0,
  };
}

// ---- 酷我
async function kuwoSearch(kw, n) {
  const qs =
    'client=kt&all=' +
    encodeURIComponent(kw) +
    '&pn=0&rn=' +
    encodeURIComponent(String(n)) +
    '&ver=kwplayer_ar_9.2.2.1&vipver=1&show_copyright_off=1&newver=1&ft=music&cluster=0' +
    '&strategy=2012&encoding=utf8&rformat=json&vermerge=1&mobi=1&issubtitle=1';
  const d = await onlineJson('http://search.kuwo.cn/r.s?' + qs, { timeoutMs: onlineCfg().searchTimeoutMs });
  const list = Array.isArray(d && d.abslist) ? d.abslist : [];
  return list
    .map((s) => {
      const rid = String(s.DC_TARGETID || String(s.MUSICRID || '').replace(/^MUSIC_/, '') || '');
      const pay = s.payInfo || s;
      // listen_fragment=1：平台只肯给一小段（会员歌常态），提前标出来省一次白取链
      const fragment = String(pay.listen_fragment || '') === '1';
      const blocked = String(pay.cannotOnlinePlay || '') === '1';
      return {
        source: 'kuwo',
        id: rid,
        urlId: rid,
        name: String(s.SONGNAME || '').trim(),
        artist: String(s.ARTIST || '').trim(),
        album: String(s.ALBUM || ''),
        duration: Number(s.DURATION) || 0,
        picUrl: s.web_albumpic_short
          ? 'https://img1.kuwo.cn/star/albumcover/' + String(s.web_albumpic_short).replace(/^\/+/, '')
          : '',
        restricted: fragment || blocked,
      };
    })
    .filter((x) => x.id && x.name);
}

async function kuwoResolve(item) {
  const rid = String(item.urlId || item.id || '');
  if (!rid) throw new Error('酷我缺少 rid');
  let last = '未知';
  for (const br of ['320kmp3', '128kmp3']) {
    const u =
      'https://mobi.kuwo.cn/mobi.s?f=web&source=kwplayer_ar_9.2.2.1' +
      '&type=convert_url_with_sign&rid=' +
      encodeURIComponent(rid) +
      '&br=' +
      br;
    let d = null;
    try {
      d = await onlineJson(u, { timeoutMs: onlineCfg().resolveTimeoutMs });
    } catch (e) {
      last = e.message;
      continue;
    }
    const dd = (d && d.data) || {};
    const link = String(dd.url || '');
    if (!link) {
      last = `code=${d && d.code}`;
      continue;
    }
    const fmt = String(dd.format || 'mp3').toLowerCase();
    if (fmt && fmt !== 'mp3') {
      last = `给的是 ${fmt}`;
      continue;
    }
    const bit = Number(dd.bitrate) || 0;
    const dur = Number(dd.duration) || 0;
    // ⚠️ 某些 rid 走 320k 档会回「bitrate=1 + 11 秒」，url 是另一首歌的 128k 地址。
    //    这种档位直接跳过换 128k 再试。
    if (bit === 1 && dur && dur < 30 && br === '320kmp3') {
      last = `320k 档返回异常（${Math.round(dur)}s）`;
      continue;
    }
    return {
      url: link,
      br: bit >= 300 ? 320 : bit || 128,
      quality: bit && bit > 1 ? `${bit}k` : '128k',
      claimedSec: dur || Number(item.duration) || 0,
    };
  }
  throw onlineFail(`酷我没给直链（${last}）`, !/超时|HTTP|网络/.test(last));
}

// ---- 咪咕
async function miguSearch(kw, n) {
  const url =
    'https://app.u.nf.migu.cn/pc/resource/song/item/search/v1.0?text=' +
    encodeURIComponent(kw) +
    '&pageNo=1&pageSize=' +
    encodeURIComponent(String(n));
  const d = await onlineJson(url, { headers: { channel: '014000D' }, timeoutMs: onlineCfg().searchTimeoutMs });
  // 这个接口正常返回**数组**（老版本裹在 data 里）
  const list = Array.isArray(d) ? d : Array.isArray(d && d.data) ? d.data : [];
  return list
    .map((s) => {
      const tags = Array.isArray(s.showTags) ? s.showTags : [];
      return {
        source: 'migu',
        // 取链要 copyrightId + contentId 两个，id 用 copyrightId 当主键
        id: String(s.copyrightId || s.contentId || ''),
        urlId: String(s.contentId || ''),
        copyrightId: String(s.copyrightId || ''),
        contentId: String(s.contentId || ''),
        name: String(s.songName || '').trim(),
        artist: (s.singerList || [])
          .map((x) => x.name)
          .filter(Boolean)
          .join('、'),
        album: String((s.album || {}).name || s.albumName || ''),
        duration: Number(s.duration) || 0,
        picUrl: String(s.img3 || s.img1 || s.albumImg || ''),
        restricted: tags.includes('vip'),
      };
    })
    .filter((x) => x.id && x.name);
}

async function miguResolve(item) {
  const cid = String(item.contentId || item.urlId || '');
  const copy = String(item.copyrightId || item.id || '');
  if (!cid && !copy) throw new Error('咪咕缺少 contentId');
  let last = '未知';
  for (const tone of ['HQ', 'PQ']) {
    const url =
      'https://app.c.nf.migu.cn/MIGUM3.0/strategy/pc/listen/v1.0' +
      '?scene=&netType=01&resourceType=2&copyrightId=' +
      encodeURIComponent(copy) +
      '&contentId=' +
      encodeURIComponent(cid) +
      '&toneFlag=' +
      tone;
    let d = null;
    try {
      d = await onlineJson(url, { headers: { channel: '014000D' }, timeoutMs: onlineCfg().resolveTimeoutMs });
    } catch (e) {
      last = e.message;
      continue;
    }
    // 成功是 code:'000000'（字符串，不是数字 0）
    if (d && d.code !== '000000') {
      last = `code=${d.code}`;
      continue;
    }
    const dd = (d && d.data) || {};
    const link = String(dd.url || '');
    if (!link) {
      last = dd.cannotCode ? `cannotCode=${dd.cannotCode}` : String(d && d.info) || '没给直链';
      continue;
    }
    return {
      url: link,
      br: tone === 'HQ' ? 320 : 128,
      quality: tone === 'HQ' ? '320k' : '128k',
      claimedSec: Number(dd.duration) || Number(item.duration) || 0,
    };
  }
  throw onlineFail(`咪咕没给直链（${last}）`, /cannotCode|版权|会员|收费/.test(last));
}

// ---- 网易云（免登录公开接口：搜索 music.163.com/api/search/get/web + 取链 outer/url 302）

// ---- 网易云 weapi 加密（纯 Node 内置 crypto，参照 Binaryify/NeteaseCloudMusicApi 逆向）
const NE_AES_KEY = '0CoJUm6Qyw8W8jud';
const NE_AES_IV  = '0102030405060708';
const NE_RSA_MOD =
  '00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7';
const NE_RSA_EXP = '010001';

function neAes(text, key, iv) {
  const c = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([c.update(text, 'utf8'), c.final()]).toString('base64');
}
function neWeapi(body) {
  const sk = crypto.randomBytes(16).toString('hex').slice(0, 16);
  const params = neAes(neAes(JSON.stringify(body), NE_AES_KEY, NE_AES_IV), sk, NE_AES_IV);
  // RSA：sk 反转后用公钥加密（指数 10001）
  const skRev  = Buffer.from(sk.split('').reverse().join(''), 'utf8');
  const modBN  = BigInt('0x' + NE_RSA_MOD);
  const expBN  = BigInt('0x' + NE_RSA_EXP);
  const msgBN  = BigInt('0x' + skRev.toString('hex'));
  let r = 1n, b = msgBN % modBN, e = expBN;
  while (e > 0n) { if (e & 1n) r = r * b % modBN; b = b * b % modBN; e >>= 1n; }
  const encSecKey = r.toString(16).padStart(256, '0');
  return { params, encSecKey };
}

function neCfg() { return (CONFIG && CONFIG.netease) || DEFAULT_CONFIG.netease; }
function neteaseConfigured() { const c = neCfg(); return !!(c && c.musicU); }
function neteaseCookie() {
  const c = neCfg();
  return `MUSIC_U=${c.musicU}${c.csrf ? `; __csrf=${c.csrf}` : ''}`;
}
function neteaseQuality() {
  const q = neCfg().quality || 'exhigh';
  return ['standard', 'higher', 'exhigh', 'lossless'].includes(q) ? q : 'exhigh';
}
const NE_BR = { standard: 128, higher: 192, exhigh: 320, lossless: 999 };

/** 请求网易云 weapi 接口（带 Cookie 时走登录态） */
async function nePost(path, body, withCookie = true) {
  const { params, encSecKey } = neWeapi(body);
  const form = `params=${encodeURIComponent(params)}&encSecKey=${encodeURIComponent(encSecKey)}`;
  const headers = {
    'User-Agent': ONLINE_UA,
    'Content-Type': 'application/x-www-form-urlencoded',
    Referer: 'https://music.163.com',
    Origin: 'https://music.163.com',
  };
  if (withCookie && neteaseConfigured()) headers.Cookie = neteaseCookie();
  const r = await fetch('https://music.163.com' + path, {
    method: 'POST', headers, body: form,
    signal: AbortSignal.timeout(onlineCfg().resolveTimeoutMs),
  });
  if (!r.ok) throw new Error(`网易云接口 HTTP ${r.status}`);
  return r.json();
}

// ---- 网易云二维码登录
let neQrSessions = new Map(); // id -> { unikey, createdAt }

/** 扫码登录使用桌面客户端 eapi；旧网页 weapi 授权可能返回 8821。 */
const neQrDeviceId = crypto.randomBytes(16).toString('hex');
async function neQrRequest(path, body, withCookie = false) {
  const header = {
    os: 'pc', appver: '3.1.17.204416',
    osver: 'Microsoft-Windows-10-Professional-build-19045-64bit',
    deviceId: neQrDeviceId, channel: 'netease', requestId: `${Date.now()}_${crypto.randomInt(1000)}`,
  };
  const text = JSON.stringify({ ...body, e_r: false, header });
  const digest = crypto.createHash('md5').update(`nobody${path}use${text}md5forencrypt`).digest('hex');
  const cipher = crypto.createCipheriv('aes-128-ecb', 'e82ckenh8dichen8', null);
  const params = Buffer.concat([
    cipher.update(`${path}-36cd479b6b5-${text}-36cd479b6b5-${digest}`), cipher.final(),
  ]).toString('hex').toUpperCase();
  const r = await fetch('https://interfacepc.music.163.com' + path.replace('/api/', '/eapi/'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Mozilla/5.0 NeteaseMusicDesktop/3.1.29.205117',
      Cookie: (withCookie && neteaseConfigured() ? neteaseCookie() + '; ' : '') +
        Object.entries(header).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; '),
    },
    body: new URLSearchParams({ params }).toString(),
    signal: AbortSignal.timeout(onlineCfg().resolveTimeoutMs),
  });
  if (!r.ok) throw new Error(`网易云扫码接口 HTTP ${r.status}`);
  return { data: await r.json(), headers: r.headers };
}

async function neteaseQrStart() {
  const { data: d } = await neQrRequest('/api/login/qrcode/unikey', { type: 3 });
  if (!d || !d.unikey) throw new Error('获取网易云二维码 key 失败');
  const id = crypto.randomBytes(8).toString('hex');
  neQrSessions.set(id, { unikey: d.unikey, createdAt: Date.now() });
  // 二维码内容：手机网易云 App 扫这个 URL
  const qrUrl = `https://music.163.com/login?codekey=${d.unikey}`;
  // 用项目内置的 qrcode 生成 SVG
  const qr = require('./lib/qrcode.js')(0, 'M');
  qr.addData(qrUrl, 'Byte'); qr.make();
  const n = qr.getModuleCount(); const quiet = 4; const total = n + quiet * 2;
  const parts = [];
  for (let row = 0; row < n; row++) {
    let col = 0;
    while (col < n) {
      if (!qr.isDark(row, col)) { col++; continue; }
      let run = 1;
      while (col + run < n && qr.isDark(row, col + run)) run++;
      parts.push(`M${col + quiet},${row + quiet}h${run}v1h-${run}z`);
      col += run;
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="200" height="200">`
    + `<rect width="${total}" height="${total}" fill="#fff"/>`
    + `<path fill="#000" d="${parts.join('')}"/></svg>`;
  return { id, qrSvg: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`, expiresInSec: 180 };
}

async function neteaseQrPoll(id) {
  const sess = neQrSessions.get(id);
  if (!sess) return { state: 'expired' };
  if (Date.now() - sess.createdAt > 180000) { neQrSessions.delete(id); return { state: 'expired' }; }

  const { data: d, headers } = await neQrRequest(
    '/api/login/qrcode/client/login', { key: sess.unikey, type: 3 }
  );

  if (d.code === 803) {
    // 从本次授权成功的响应直接提取 Cookie，避免二次请求丢失凭据。
    const setCookies = headers.getSetCookie ? headers.getSetCookie() : [];
    let musicU = '', csrf = '';
    for (const c of setCookies) {
      const mu = c.match(/MUSIC_U=([^;]+)/); if (mu) musicU = mu[1];
      const cs = c.match(/__csrf=([^;]+)/);  if (cs) csrf  = cs[1];
    }
    if (!musicU) {
      // Node 18 以下 getSetCookie 可能不存在，尝试 get
      const raw = headers.get('set-cookie') || '';
      const mu2 = raw.match(/MUSIC_U=([^;,]+)/); if (mu2) musicU = mu2[1];
      const cs2 = raw.match(/__csrf=([^;,]+)/);  if (cs2) csrf  = cs2[1];
    }
    neQrSessions.delete(id);
    if (!musicU) return { state: 'error', error: '已确认但未能提取登录凭据，请重新扫码' };

    await saveRuntimeConfig({ netease: { musicU, csrf } });
    CONFIG.netease = { ...CONFIG.netease, musicU, csrf };
    log('info', '网易云登录成功，凭据已保存');
    return { state: 'ok', configured: true };
  }
  if (d.code === 802) return { state: 'scanned' };
  if (d.code === 800) { neQrSessions.delete(id); return { state: 'expired' }; }
  if (d.code === 801) return { state: 'waiting' };
  return { state: 'error', error: `网易云扫码接口异常（code ${d.code}）：${d.message || '未知错误'}` };
}
async function neteaseSearch(kw, n) {
  const url =
    'https://music.163.com/api/search/get/web?s=' +
    encodeURIComponent(kw) +
    '&type=1&offset=0&total=true&limit=' +
    encodeURIComponent(String(n));
  const d = await onlineJson(url, {
    headers: { Referer: 'https://music.163.com' },
    timeoutMs: onlineCfg().searchTimeoutMs,
  });
  const songs = d && d.result && Array.isArray(d.result.songs) ? d.result.songs : [];
  return songs
    .map((s) => ({
      source: 'netease',
      id: String(s.id || ''),
      urlId: String(s.id || ''),
      name: String(s.name || '').trim(),
      artist: (s.artists || [])
        .map((x) => x.name)
        .filter(Boolean)
        .join('、'),
      album: String((s.album || {}).name || ''),
      duration: Math.round(Number(s.duration) / 1000) || 0, // 这个接口时长是毫秒
      picUrl: String((s.album || {}).picUrl || ''),
      restricted: Number(s.fee) === 1, // fee=1 是 VIP 歌（免登录拿不到完整版）
    }))
    .filter((x) => x.id && x.name);
}

async function neteaseResolve(item) {
  const id = String(item.urlId || item.id || '');
  if (!id) throw new Error('网易云缺少歌曲 id');

  // 有登录态 → 走 weapi 高音质接口
  if (neteaseConfigured()) {
    const level = neteaseQuality();
    try {
      const { data: d } = await neQrRequest('/api/song/enhance/player/url/v1', {
        ids: `[${id}]`, level, encodeType: 'mp3',
        csrf_token: neCfg().csrf || '',
      }, true);
      const info = d && Array.isArray(d.data) ? d.data[0] : null;
      const url = info && info.url;
      if (url) {
        const br = info.br ? Math.round(info.br / 1000) : NE_BR[level] || 128;
        return { url, br, quality: level, claimedSec: Number(item.duration) || 0 };
      }
      // url 为 null：VIP 歌但账号无权益，或已下架
      if (info && info.code === 404) throw onlineFail('网易云无版权/下架', true);
      log('debug', `网易云登录态取链失败（id=${id} code=${info && info.code}），回退免费通道`);
    } catch (e) {
      if (e.permanent) throw e;
      log('debug', `网易云 weapi 取链出错：${e.message}，回退免费通道`);
    }
  }

  // 无登录态 / weapi 失败 → outer/url 302 免费通道（128k）
  const url = 'https://music.163.com/song/media/outer/url?id=' + encodeURIComponent(id) + '.mp3';
  const ac = new AbortController();
  const ms = Math.max(800, onlineCfg().resolveTimeoutMs);
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': ONLINE_UA, Referer: 'https://music.163.com' },
      redirect: 'manual',
      signal: ac.signal,
    });
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get('location') || '';
      if (!/^https?:\/\//i.test(loc)) throw onlineFail('网易云没给直链（302 没带地址）', false);
      return { url: loc, br: 128, quality: '128k', claimedSec: Number(item.duration) || 0 };
    }
    if (r.status === 404 || r.status === 460) {
      throw onlineFail(`网易云无版权/下架（HTTP ${r.status}）`, true);
    }
    throw onlineFail(`网易云取链失败（HTTP ${r.status}）`, false);
  } finally {
    clearTimeout(timer);
  }
}

/** 按源分派搜索 */
async function srcSearch(src, kw, n) {
  if (src === 'qq') return qqSearch(kw, n);
  if (src === 'kugou') return kugouSearch(kw, n);
  if (src === 'kuwo') return kuwoSearch(kw, n);
  if (src === 'migu') return miguSearch(kw, n);
  if (src === 'netease') return neteaseSearch(kw, n);
  return [];
}

/** 按源分派取链（QQ 不在这里：它有自己那套换版逻辑） */
async function srcResolve(src, item) {
  if (src === 'kugou') return kugouResolve(item);
  if (src === 'kuwo') return kuwoResolve(item);
  if (src === 'migu') return miguResolve(item);
  if (src === 'netease') return neteaseResolve(item);
  throw new Error(`不认识的音源 ${src}`);
}

// ---- 探测：取到链接不等于能播
/** 只读前 n 字节然后掐断连接（服务端忽略 Range 时也不会把整首 10MB 拖下来） */
async function readHead(resp, n) {
  if (!resp.body || !resp.body.getReader) {
    const buf = Buffer.from(await resp.arrayBuffer());
    return buf.subarray(0, n);
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let got = 0;
  try {
    while (got < n) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      got += value.length;
    }
  } finally {
    try {
      await reader.cancel();
    } catch (_) {
      /* 已经关了 */
    }
  }
  return Buffer.concat(chunks).subarray(0, n);
}

/**
 * 探测一条音频直链是否「完整、是 mp3、时长对得上」。
 * 返回 { ok, sec?, reason?, retryable?, kind? }
 *   retryable=false 且 kind='fragment' → 试听片段，可以记 12 小时黑名单
 */
async function probeAudioUrl(url, opts = {}) {
  const cfg = onlineCfg();
  const claimed = Number(opts.claimedSec) || 0;
  const headBytes = 128 * 1024;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(1500, Number(opts.timeoutMs) || 6000));
  let resp = null;
  let buf = null;
  try {
    resp = await fetch(url, {
      headers: { 'User-Agent': ONLINE_UA, Range: `bytes=0-${headBytes - 1}` },
      signal: ac.signal,
      redirect: 'follow',
    });
    if (resp.status >= 400) {
      // HTTP 错误一律「可重试」：CDN 404 常是临时性的，记黑名单会冤枉一首能放的歌
      return { ok: false, reason: `取音频头 HTTP ${resp.status}`, retryable: true };
    }
    buf = await readHead(resp, headBytes);
  } catch (e) {
    return {
      ok: false,
      reason: e.name === 'AbortError' ? '取音频头超时' : `取音频头失败（${e.message}）`,
      retryable: true,
    };
  } finally {
    clearTimeout(timer);
  }

  const fmt = sniffAudio(buf);
  if (!fmt) {
    return { ok: false, reason: '拿到的不是音频（多半是错误页/HTML）', retryable: false };
  }
  if (fmt !== 'mp3') {
    return { ok: false, reason: `平台给的是 ${fmt}，音箱只吃 mp3`, retryable: false };
  }

  const cr = String(resp.headers.get('content-range') || '');
  const total = Number((cr.match(/\/(\d+)\s*$/) || [])[1]) || Number(resp.headers.get('content-length')) || 0;
  let sec = mp3DurationSec(buf, total || buf.length, 0);

  // 封面图大到超过 128KB（无损专辑图常见 2MB）时头里全是 ID3，按 tagSize 跳过去补一段
  if (!sec && buf.length > 10 && buf.slice(0, 3).toString('latin1') === 'ID3') {
    const tagSize = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
    const off = 10 + tagSize + (buf[5] & 0x10 ? 10 : 0);
    if (off > 0 && (!total || off < total)) {
      try {
        const r2 = await fetch(url, {
          headers: { 'User-Agent': ONLINE_UA, Range: `bytes=${off}-${off + 65535}` },
          redirect: 'follow',
        });
        if (r2.ok) {
          const b2 = await readHead(r2, 65536);
          sec = mp3DurationSec(b2, total || off + b2.length, off);
        }
      } catch (_) {
        /* 补读失败就按"算不出时长"处理 */
      }
    }
  }

  if (!sec) return { ok: false, reason: '算不出时长（码流异常）', retryable: true };
  if (sec < cfg.minSongSec) {
    return { ok: false, reason: `只有 ${Math.round(sec)}s，太短（试听片段）`, retryable: false, kind: 'fragment' };
  }
  if (claimed && sec < claimed * cfg.minFullShare) {
    return {
      ok: false,
      reason: `${Math.round(sec)}s / 原曲 ${Math.round(claimed)}s（${Math.round((sec / claimed) * 100)}%），是试听片段`,
      retryable: false,
      kind: 'fragment',
    };
  }
  return { ok: true, sec, total, bytes: buf.length, fmt };
}

// ---- 判死缓存（只记确定性失败）
const songDead = new Map(); // "source:id" -> { until, reason }
function isSongDead(src, id) {
  const k = `${src}:${String(id || '')}`;
  const r = songDead.get(k);
  if (!r) return false;
  if (Date.now() >= r.until) {
    songDead.delete(k);
    return false;
  }
  return true;
}
function markSongDead(src, id, reason, ttlMs) {
  if (!id) return;
  const ttl = Number(ttlMs) || onlineCfg().deadTtlMs;
  songDead.set(`${src}:${String(id)}`, { until: Date.now() + ttl, reason: String(reason || '') });
  if (songDead.size > 800) songDead.delete(songDead.keys().next().value);
  log('debug', `《${id}》在 ${src} 判不可播（${reason}），${Math.round(ttl / 60000)} 分钟内跳过`);
}

// ---- 合并：同一首只留一条，其它源进 alts 备着换源
function mergeOnline(groups, kw) {
  const orderIdx = {};
  onlineCfg().order.forEach((s, i) => {
    orderIdx[s] = i;
  });
  const merged = [];
  const byKey = new Map(); // "歌名|主歌手" -> [条目]
  for (const g of groups) {
    for (const it of g.list) {
      const k = normStr(it.name) + '|' + normStr(primarySinger(it.artist));
      const bucket = byKey.get(k) || [];
      let hit = null;
      for (const c of bucket) {
        // 时长差 ≤6 秒才认为是同一首（防「晴天」和「晴天 Live」被合并）
        if (!c.duration || !it.duration || Math.abs(c.duration - it.duration) <= 6) {
          hit = c;
          break;
        }
      }
      if (!hit) {
        const item = { ...it, alts: [] };
        merged.push(item);
        bucket.push(item);
        byKey.set(k, bucket);
        continue;
      }
      hit.alts.push({
        source: it.source,
        id: it.id,
        urlId: it.urlId,
        copyrightId: it.copyrightId,
        contentId: it.contentId,
        name: it.name,
        artist: it.artist,
        duration: it.duration,
        restricted: !!it.restricted,
      });
      // 优先级更高的源（或当前这条是受限、新来的不限）就换成主条目，alts 保留
      const better = (orderIdx[it.source] ?? 9) < (orderIdx[hit.source] ?? 9);
      if ((better && !it.restricted) || (hit.restricted && !it.restricted)) {
        const keep = hit.alts;
        // ⚠️ Object.assign 不会覆盖 it 里**缺失**的键 —— qq 的 restricted=true 会残留到换上来的酷狗条目上
        Object.assign(hit, it, { alts: keep, restricted: !!it.restricted });
      }
    }
  }

  const q = normStr(kw);
  const scored = merged.map((x) => {
    const n = normStr(x.name);
    const a = normStr(x.artist);
    let score = 0;
    if (n === q) score += 60;
    else if (n.startsWith(q) || n.includes(q)) score += 30;
    else if (q.includes(n) && n) score += 12;
    if (a && (a.includes(q) || q.includes(a))) score += 25;
    score += Math.max(0, 12 - (orderIdx[x.source] ?? 9) * 2);
    if (x.restricted) score -= 18;
    if (Number(x.duration) >= 60) score += 2;
    return { x, score };
  });
  scored.sort((p, q2) => q2.score - p.score);
  return scored.map((s) => s.x);
}

/**
 * 四家并发搜（各自超时，互不连坐），合并去重后按「对不对得上」排序。
 * 一家挂了只影响自己。
 */
async function searchOnline(kw, count) {
  const cfg = onlineCfg();
  const srcs = cfg.order.filter(
    (s) => cfg.enabled[s] !== false && !isSourceDead(s) && (s !== 'qq' || qqConfigured())
  );
  if (!srcs.length) {
    throw new Error(
      qqConfigured() ? '在线音源都被关掉了（顶栏 ⚙ → 🎧 在线音源 里可以打开）' : '还没配 QQ 音乐账号，其余音源也都被关掉了'
    );
  }

  const jobs = srcs.map((s) =>
    withTimeout(srcSearch(s, kw, count), cfg.searchTimeoutMs, `${s} 搜索`)
      .then((list) => ({ src: s, list: Array.isArray(list) ? list : [] }))
      .catch((e) => {
        if (e && (e.permanent || /凭据|熔断|未配置/.test(e.message))) markSourceDead(s, e.message);
        log('debug', `音源 ${s} 搜索「${kw}」失败：${e.message}`);
        return { src: s, list: [], err: e };
      })
  );

  const settled = await Promise.all(jobs);
  const groups = settled.filter((x) => x.list.length);
  const list = mergeOnline(groups, kw).slice(0, Math.max(1, count));
  const stats = settled.map((x) => `${x.src}:${x.list.length}`).join(',');

  if (!list.length) {
    // 全都没结果：如果每一家都报错，那是真挂了，抛出去让路由降级到本地曲库
    const bad = settled.filter((x) => x.err);
    if (bad.length === settled.length) {
      const first = bad.find((x) => x.src === 'qq') || bad[0];
      throw new Error(first.err.message || '所有在线音源都没响应');
    }
    log('warn', `搜索「${kw}」四家在线的源都返回空（${stats}）`);
    return [];
  }
  log('info', `搜索「${kw}」→ ${list.length} 条（${stats}）`);
  return list;
}

/** 在这个源里定位「同一首歌」（歌名对得上 + 歌手包含 + 时长最接近） */
async function locateOn(src, song) {
  if (song.source === src && (song.urlId || song.id)) return song;
  const kw = `${song.name} ${primarySinger(song.artist)}`.trim();
  let hits = [];
  try {
    hits = await withTimeout(srcSearch(src, kw, 8), onlineCfg().searchTimeoutMs, `${src} 搜索`);
  } catch (e) {
    log('debug', `${src} 定位《${song.name}》失败：${e.message}`);
    return null;
  }
  const wantName = normStr(song.name);
  const wantArtist = normStr(primarySinger(song.artist));
  const pool = hits.filter((c) => {
    const cn = normStr(c.name);
    if (!cn) return false;
    // 歌名必须一致或互为前缀（允许「K歌之王」→「K歌之王 AIR」，不允许沾一点就算）
    if (!(cn === wantName || cn.startsWith(wantName) || wantName.startsWith(cn))) return false;
    const ca = normStr(c.artist);
    // 歌手必须包含原歌手 —— 这条是「绝不换翻唱」的硬闸门
    if (wantArtist && !ca.includes(wantArtist)) return false;
    return true;
  });
  const base = Number(song.duration) || 0;
  pool.sort((a, b) => {
    const da = base && a.duration ? Math.abs(a.duration - base) : 999;
    const db = base && b.duration ? Math.abs(b.duration - base) : 999;
    return da - db;
  });
  return pool[0] || null;
}

/** 从某个源取链 + 探测，成功返回 { url, br, quality, source, matched, probedSec } */
async function resolveFromSource(src, song) {
  const cfg = onlineCfg();
  const item = await locateOn(src, song);
  if (!item) throw onlineFail(`${src} 里找不到《${song.name}》`, false);
  if (isSongDead(src, item.id)) throw onlineFail(`${src} 的这个版本已判不可播（12 小时内不再试）`, false);

  const r = await srcResolve(src, item);
  if (cfg.probe === false) return { ...r, source: src, matched: item, probed: false };

  const p = await probeAudioUrl(r.url, { claimedSec: r.claimedSec || item.duration });
  if (!p.ok) {
    if (!p.retryable) markSongDead(src, item.id, p.reason);
    throw onlineFail(`${src} 的链接不可用：${p.reason}`, !p.retryable);
  }
  log(
    'debug',
    `${src}《${item.name}》探测通过 ${Math.round(p.sec)}s / 声称 ${
      r.claimedSec ? Math.round(r.claimedSec) + 's' : '未知'
    }`
  );
  return { ...r, source: src, matched: item, probed: true, probedSec: p.sec };
}

// ---------------------------------------------------------------- QQ 音乐（自建源）
/**
 * QQ 使用官方 musics.fcg 搜索/取链接口；搜索免登录，取链使用用户配置的会员 cookie。
 * 接口形态：
 *   POST https://u.y.qq.com/cgi-bin/musics.fcg?format=json&sign=<QMWSign>
 *   搜索  module=music.search.SearchCgiService  → mid / media_mid / 时长 / 歌手
 *   取链  module=vkey.GetVkeyServer             → purl 拼接 sip 即完整直链
 *
 * 签名（QMWSign）是纯算法、没有密钥：md5(body) 大写后按固定位置取值，
 * 叠一层异或掩码再做变体 base64，前缀 `zzb`。移植自 Jusic 的 QMWSign.java。
 *
 * 支持 128k、320k 和 FLAC 档位；会员权益不足时接口会返回错误。
 * 取链结果仍需经过音频探测，不能仅凭 HTTP 200 判断可播放。
 */

const QQ_Q = {
  '128k': { prefix: 'M500', ext: '.mp3', br: 128 },
  '320k': { prefix: 'M800', ext: '.mp3', br: 320 },
  flac: { prefix: 'F000', ext: '.flac', br: 900 },
};

/** QQ 请求节流（唯一的音源门） */
const QQG = {
  chain: Promise.resolve(),
  lastAt: 0,
  minGapMs: 250,
  /** 被风控时暂停到这个时间点 */
  blockedUntil: 0,
  lastOkAt: 0,
  lastErr: '',
  reqCount: 0,
  /**
   * 免签名通道（c.y.qq.com）的使用统计。
   * `unsignedUsed` 涨 = 签名通道出过问题、兜底被激活过；`unsignedOk` 涨 = 兜底确实救回来了。
   * 这两个数在生产上长期是 0 才正常 —— 一旦开始涨，说明 `qqSign()` 或 musics.fcg 那边变了。
   */
  unsignedUsed: 0,
  unsignedOk: 0,
};

function qqCfg() {
  return (CONFIG && CONFIG.qq) || DEFAULT_CONFIG.qq;
}

function qqConfigured() {
  const c = qqCfg();
  return !!(c.key && c.uin);
}


/** QQ 号脱敏，日志和接口里都只出现这个形态 */
function qqMaskUin(uin) {
  const s = String(uin || '');
  if (!s) return '';
  if (s.length <= 4) return '*'.repeat(s.length);
  return `${s.slice(0, 3)}${'*'.repeat(Math.max(2, s.length - 5))}${s.slice(-2)}`;
}

function qqQuality() {
  const q = String(qqCfg().quality || '320k');
  return QQ_Q[q] ? q : '320k';
}

function qqGuid() {
  return String(qqCfg().guid || '') || '114514';
}

/** QMWSign：纯计算，无密钥 */
function qqSign(params) {
  const md5 = crypto.createHash('md5').update(params, 'utf8').digest('hex').toUpperCase();
  const hex = {};
  '0123456789ABCDEF'.split('').forEach((ch, i) => {
    hex[ch] = i;
  });
  const mask = [212, 45, 80, 68, 195, 163, 163, 203, 157, 220, 254, 91, 204, 79, 104, 6];
  const codes = [];
  for (let i = 0, j = 0; i < md5.length; i += 2, j++) {
    codes.push((((hex[md5[i]] * 16) ^ hex[md5[i + 1]]) ^ mask[j]) & 0xff);
  }
  const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
  let enc = '';
  for (let i = 0; i < codes.length; i += 3) {
    const a = codes[i];
    const b = codes[i + 1];
    const c = codes[i + 2];
    if (i < codes.length - 2) {
      enc += table[a >> 2];
      enc += table[((a & 3) << 4) | (b >> 4)];
      enc += table[((b & 15) << 2) | (c >> 6)];
      enc += table[c & 63];
    } else {
      // 末块不足 3 字节：原实现仍补齐 4 个字符，最后统一砍掉尾部 2 个
      enc += table[a >> 2];
      enc += table[(a & 3) << 4];
      enc += table[0];
      enc += table[0];
    }
  }
  enc = enc.slice(0, enc.length - 2);
  const pick = (idx) => idx.map((i) => md5[i]).join('');
  const raw = 'zzb' + pick([21, 4, 9, 26, 16, 20, 27, 30]) + enc + pick([18, 11, 3, 2, 1, 7, 6, 25]);
  return raw.toLowerCase().replace(/[/+]/g, '');
}

/** 串行 + 最小间隔，避免同一账号短时间打太密 */
function qqGate(fn) {
  const run = async () => {
    const now = Date.now();
    if (QQG.blockedUntil > now) {
      throw new Error(`QQ 接口风控中，请 ${Math.ceil((QQG.blockedUntil - now) / 1000)} 秒后重试`);
    }
    const gap = QQG.minGapMs - (Date.now() - QQG.lastAt);
    if (gap > 0) await sleep(gap);
    try {
      return await fn();
    } finally {
      QQG.lastAt = Date.now();
    }
  };
  const p = QQG.chain.then(run, run);
  QQG.chain = p.then(
    () => {},
    () => {}
  );
  return p;
}

/**
 * 打 musics.fcg（签名）。`allowAnonymous` 决定要不要强制账号。
 * ------------------------------------------------------------
 * 搜索 / 歌手热歌这类**只读公开数据**的接口，请求里本来就不带 Cookie：
 * 不带 cookie、不登录也能正常返回，所以封面回填、搜歌不需要「有效 cookie」。
 * 只有取链（vkey 要 authst / uin）才真的需要账号，那条路走默认（false）。
 */
async function qqFcg(payload, timeoutMs = 12000, { allowAnonymous = false } = {}) {
  if (!allowAnonymous && !qqConfigured()) throw permanentError('未配置 QQ 音乐账号（qm_keyst / QQ 号）');
  const body = JSON.stringify(payload);
  // JB_QQ_API 只给离线测试用（指向 mock），生产不设这个变量
  const base = String(process.env.JB_QQ_API || 'https://u.y.qq.com').replace(/\/+$/, '');
  const url = `${base}/cgi-bin/musics.fcg?format=json&sign=${qqSign(body)}`;
  return qqGate(async () => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    QQG.reqCount += 1;
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'User-Agent': CONFIG.userAgent, 'Content-Type': 'application/json' },
        body,
        signal: ctl.signal,
      });
      if (r.status === 403 || r.status === 418 || r.status === 429 || r.status === 503) {
        QQG.blockedUntil = Date.now() + 5 * 60 * 1000;
        QQG.lastErr = `HTTP ${r.status}`;
        throw new Error(`QQ 接口被风控（HTTP ${r.status}），已暂停 5 分钟`);
      }
      if (!r.ok) throw new Error(`QQ 接口 HTTP ${r.status}`);
      const text = await r.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        QQG.lastErr = '非 JSON 响应';
        throw new Error('QQ 接口返回非 JSON（可能被风控拦截）');
      }
      QQG.lastOkAt = Date.now();
      return json;
    } finally {
      clearTimeout(timer);
    }
  });
}

/**
 * QQ 的 c.y.qq.com 老接口（**免签名**）
 * ------------------------------------------------------------
 * 免签名接口：
 *   ① `/soso/fcgi-bin/client_search_cp`     搜索 —— 免签名、免 cookie，
 *      返回 songmid / media_mid / interval / albummid / pay.payplay，够我们拼歌单
 *   ② `/splcloud/fcgi-bin/smartbox_new.fcg` 搜索建议 —— 免签名、免 cookie
 *
 * 为什么留着它们：`musics.fcg` 那条路要带 QMWSign，签名逻辑一改（历史上就翻过
 * `code:2000`）整台点歌台立刻搜不到歌。这两条老接口不带签名，正好当**搜索侧的兜底**。
 * ⚠️ 它们只能救搜索 —— 取链（vkey）必须走 musics.fcg，那条路真断了就是真播不了。
 */
function qqCBase() {
  // 只给离线测试用（指向 mock），生产不设这个变量
  return String(process.env.JB_QQ_C_API || 'https://c.y.qq.com').replace(/\/+$/, '');
}

/** c.y.qq.com 自己的小节流（别和 musics.fcg 的 250ms 串行链抢时间） */
const QQC = { chain: Promise.resolve(), lastAt: 0, minGapMs: 150 };
function qqCGate(fn) {
  const run = async () => {
    const gap = QQC.minGapMs - (Date.now() - QQC.lastAt);
    if (gap > 0) await sleep(gap);
    try {
      return await fn();
    } finally {
      QQC.lastAt = Date.now();
    }
  };
  const p = QQC.chain.then(run, run);
  QQC.chain = p.then(
    () => {},
    () => {}
  );
  return p;
}

async function qqCGet(pathAndQuery, timeoutMs = 12000) {
  const url = `${qqCBase()}${pathAndQuery}`;
  return qqCGate(async () => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': CONFIG.userAgent, Referer: 'https://y.qq.com/' },
        signal: ctl.signal,
      });
      if (!r.ok) throw new Error(`c.y.qq.com HTTP ${r.status}`);
      const text = await r.text();
      try {
        return JSON.parse(text);
      } catch {
        throw new Error('c.y.qq.com 返回非 JSON（可能被风控拦截）');
      }
    } finally {
      clearTimeout(timer);
    }
  });
}

/** musics.fcg 的歌曲对象 → 我们的统一格式（搜索结果、歌手热歌共用） */
function mapQqSong(x) {
  return {
    source: 'qq',
    id: String(x.mid || ''),
    urlId: String(x.mid || ''),
    mediaMid: String(x.file?.media_mid || x.mid || ''),
    // 封面：QQ 的封面 CDN 吃 album.mid（`T002R300x300M000<mid>.jpg`）。
    picId: String(x.album?.mid || ''),
    name: String(x.name || '').trim(),
    artist: (x.singer || []).map((s) => s.name).join('、'),
    // 歌手 mid：前端点歌手名要拿它去查热歌（`music.web_singer_info_svr`）
    singerMid: String((x.singer || [])[0]?.mid || ''),
    album: String(x.album?.name || ''),
    duration: Number(x.interval) || 0,
  };
}

/**
 * 免签名的搜索兜底（c.y.qq.com 老接口）
 * ------------------------------------------------------------
 * ⚠️ 字段名和 musics.fcg **完全不同**：`songmid`（不是 mid）、`songname`、`albummid`、
 *    `pay.payplay`。别把两边的映射硬合成一个函数 —— 改一边必踩另一边。
 */
async function qqSearchUnsigned(keyword, count = CONFIG.searchCount) {
  const qs =
    `/soso/fcgi-bin/client_search_cp?format=json&ct=24&qqmusic_ver=1298` +
    `&remoteplace=txt.yqq.song&t=0&aggr=1&cr=1&lossless=0&flag_qc=0&platform=yqq.json` +
    `&p=1&n=${encodeURIComponent(count)}&w=${encodeURIComponent(keyword)}`;
  const json = await qqCGet(qs);
  if (json.code !== 0) throw new Error(`免签名搜索失败（code ${json.code}）`);
  const list = json?.data?.song?.list || [];
  return list
    .map((x) => ({
      source: 'qq',
      id: String(x.songmid || ''),
      urlId: String(x.songmid || ''),
      mediaMid: String(x.media_mid || x.songmid || ''),
      picId: String(x.albummid || ''),
        name: String(x.songname || '').trim(),
      artist: (x.singer || []).map((s) => s.name).join('、'),
      singerMid: String((x.singer || [])[0]?.mid || ''),
      album: String(x.albumname || ''),
      duration: Number(x.interval) || 0,
    }))
    .filter((x) => x.id && x.name);
}

/** 搜索：免费、不限次数，返回带 mediaMid（取链必需） */
async function qqSearch(keyword, count = CONFIG.searchCount) {
  let signedErr = null;
  const payload = {
    req_1: {
      module: 'music.search.SearchCgiService',
      method: 'DoSearchForQQMusicDesktop',
      param: { num_per_page: count, page_num: 1, query: keyword, search_type: 0 },
    },
    comm: { ct: '19', cv: '1859', v: '1859' },
  };
  try {
    // 搜索是公开数据，不需要账号（见 qqFcg 的 allowAnonymous 说明）
    let json = await qqFcg(payload, 12000, { allowAnonymous: true });
    if (json.code !== 0) {
      QQG.lastErr = `搜索 code=${json.code}`;
      signedErr = new Error(`QQ 搜索失败（code ${json.code}）`);
    } else {
      let list = json?.req_1?.data?.body?.song?.list || [];
      // ⚠️ code:0 + 空列表是 QQ 的「温柔限流」，不是这首歌不存在。
      // 650ms 后重问一次；仍空再落到下面的免签名通道（不同域名）。
      if (!list.length) {
        await sleep(650);
        json = await qqFcg(payload, 12000, { allowAnonymous: true });
        if (json.code === 0) list = json?.req_1?.data?.body?.song?.list || [];
        else signedErr = new Error(`QQ 搜索重问失败（code ${json.code}）`);
      }
      if (list.length) return list.map(mapQqSong).filter((x) => x.id && x.name);
      if (!signedErr) {
        signedErr = new Error('QQ 搜索两次都返回空列表（疑似频率限流）');
        log('warn', `搜索「${keyword}」签名通道两次空列表，改走免签名接口`);
      }
    }
  } catch (e) {
    signedErr = e;
  }

  // 签名通道挂了（code≠0 / 空列表 / 非 JSON）→ 换免签名接口再试一次。
  // ⚠️ 正在风控时不要换入口继续撞：同一个出口 IP，换个域名一样被打，只会把风控窗口续上。
  if (QQG.blockedUntil > Date.now()) throw signedErr;
  QQG.unsignedUsed += 1;
  try {
    const list = await qqSearchUnsigned(keyword, count);
    QQG.unsignedOk += 1;
    log('warn', `搜索「${keyword}」签名通道失败（${signedErr.message}），已改用免签名接口，取到 ${list.length} 条`);
    return list;
  } catch (e) {
    log('warn', `搜索「${keyword}」两条通道都失败：签名=${signedErr.message} / 免签=${e.message}`);
    throw signedErr;
  }
}

/** 搜索建议缓存：同一串字几乎不会变，60 秒够用，也顺手挡住连打时的重复请求 */
const suggestCache = new Map();
const SUGGEST_TTL_MS = 60 * 1000;

/**
 * 搜索建议（smartbox）：点歌框边打字边给候选。
 * 只取「歌曲」和「歌手」两类 —— 专辑/MV 对点歌台没用，还挤占下拉层。
 * 免签名免 cookie；失败时抛错由路由吞成空列表（建议失败绝不能变成搜索报错）。
 */
async function qqSuggest(keyword) {
  const kw = String(keyword || '').trim().slice(0, 40);
  if (!kw) return [];
  const hit = suggestCache.get(kw);
  if (hit && Date.now() - hit.at < SUGGEST_TTL_MS) return hit.list;

  const json = await qqCGet(
    `/splcloud/fcgi-bin/smartbox_new.fcg?format=json&outCharset=utf-8&is_xml=0&key=${encodeURIComponent(kw)}`
  );
  if (json.code !== 0) throw new Error(`搜索建议失败（code ${json.code}）`);
  const d = json.data || {};
  const items = [];
  for (const it of d.song?.itemlist || []) {
    items.push({
      type: 'song',
      mid: String(it.mid || ''),
      name: String(it.name || ''),
      artist: String(it.singer || ''),
    });
  }
  for (const it of d.singer?.itemlist || []) {
    items.push({ type: 'singer', mid: String(it.mid || ''), name: String(it.name || '') });
  }
  const list = items.filter((x) => x.mid && x.name).slice(0, 10);
  if (list.length) {
    suggestCache.set(kw, { at: Date.now(), list });
    if (suggestCache.size > 300) suggestCache.delete(suggestCache.keys().next().value);
  }
  return list;
}

/**
 * 歌手热歌（`music.web_singer_info_svr` / `get_singer_detail_info`，sort:5 = 按热度）。
 * ⚠️ 响应挂在 **`singer`** 这个 key 上（不是 `req_1`），曲目在 `singer.data.songlist`。
 * 走 musics.fcg + 签名，所以同样依赖 `qqSign()`（没有免签替代，签名坏了这里也会失败）。
 */
async function qqSingerSongs(smid, num = 10) {
  const mid = String(smid || '').trim();
  if (!mid) throw new Error('缺少歌手 mid');
  const json = await qqFcg({
    comm: { ct: 24, cv: 0 },
    singer: {
      module: 'music.web_singer_info_svr',
      method: 'get_singer_detail_info',
      param: { sort: 5, singermid: mid, sin: 0, num: Math.max(1, Math.min(50, Number(num) || 10)) },
    },
  });
  if (json.code !== 0) throw new Error(`歌手热歌失败（code ${json.code}）`);
  const list = json?.singer?.data?.songlist || [];
  return list.map(mapQqSong).filter((x) => x.id && x.name);
}

/**
 * 取直链。先按配置音质要，拿不到再退一档（会员歌单里偶尔有只给 128k 的）。
 * 返回 { url, br, quality }；purl 为空 = 这首没版权/要更高等级，交给上层降级。
 */
async function qqResolve(song) {
  const c = qqCfg();
  const mid = String(song.urlId || song.id || '');
  const mediaMid = String(song.mediaMid || song.media_mid || mid);
  if (!mid) throw permanentError('QQ 曲目缺少 mid');
  const want = qqQuality();
  const order = want === '320k' ? ['320k', '128k'] : want === 'flac' ? ['flac', '320k', '128k'] : ['128k'];
  let lastReason = '';

  for (const q of order) {
    const spec = QQ_Q[q];
    const json = await qqFcg({
      req_0: {
        module: 'vkey.GetVkeyServer',
        method: 'CgiGetVkey',
        param: {
          filename: [spec.prefix + mediaMid + spec.ext],
          guid: qqGuid(),
          songmid: [mid],
          songtype: [0],
          uin: String(c.uin),
          loginflag: 1,
          platform: '20',
        },
      },
      comm: { qq: String(c.uin), authst: String(c.key), ct: '26', cv: '2010101', v: '2010101' },
    });
    if (json.code !== 0) {
      // code≠0 多半是签名/凭据问题 —— 这是源头级的，重试和换音质都没意义
      QQG.lastErr = `取链 code=${json.code}`;
      markSourceDead('qq', `取链返回 code=${json.code}`);
      throw permanentError(`QQ 取链失败（code ${json.code}）`);
    }
    const info = json?.req_0?.data?.midurlinfo?.[0] || {};
    const purl = String(info.purl || '');
    if (purl) {
      const sip = String(json?.req_0?.data?.sip?.[0] || 'http://aqqmusic.tc.qq.com/');
      const url = /^https?:\/\//i.test(purl) ? purl : sip.replace(/\/+$/, '') + '/' + purl.replace(/^\/+/, '');
      return { url, br: spec.br, quality: q };
    }
    // result 104003 = 需要登录/付费；110001 之类多为无版权
    lastReason = `result=${info.result ?? '?'} subcode=${info.subcode ?? '?'}`;
    log('debug', `QQ ${q} 无直链《${song.name}》${lastReason}`);
  }
  throw new Error(`QQ 无可用直链（${lastReason || '未知原因'}）`);
}

/**
 * 同一首歌换个「可播版本」
 * ------------------------------------------------------------
 * QQ 曲库里**同一首歌常挂多个授权版本**，会员/付费状态是按版本算的：
 * 原版可能 `result=104003`（要绿钻或付费音乐包），但同歌手的另一版（Live / AIR / 重制）
 * 可能是免费直链。例如陈奕迅《K歌之王》原版 104003，
 * 而他的《K歌之王 AIR》正常出 320k 直链。
 *
 * 严格的换版规则（**绝不换翻唱**）：
 *   ① 歌名必须相同，或原歌名是候选名的前缀（`K歌之王` → `K歌之王 AIR`）→ 排除"别人的 K歌之王"
 *   ② 歌手必须**包含**原歌手 → 排除同名的翻唱/群星版
 *   ③ 时长与原曲差 ≤ 10 秒（有数据时才比）→ 排除同名不同曲
 *   ④ 每次只试前 5 个，且换到就记进 `altCache` 10 分钟，避免每首歌都重新搜
 *
 * 返回 { url, br, quality, song }（song 是真正取到链的那个版本），找不到返回 null。
 */
const altCache = new Map(); // 原曲 mid -> { mid, at }
const ALT_TTL_MS = 10 * 60 * 1000;
const ALT_MAX_TRY = 5;
const ALT_DUR_TOLERANCE_SEC = 10;

/** 归一化歌名/歌手用于比较（去空格、小写） */
function normStr(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, '');
}

async function findPlayableVersion(song) {
  const key = String(song.urlId || song.id || '');
  if (!key) return null;
  const wantName = normStr(song.name);
  const wantArtist = normStr((song.artist || '').split('、')[0]);
  if (!wantName || !wantArtist) return null;

  // 负缓存：上一轮刚确认"没有可播版本"就别再搜了。
  // （起播失败会重试 maxTries 次，每轮重新搜 + 试 5 个版本 = 白烧十几倍配额）
  const hint = altCache.get(key);
  if (hint && !hint.mid && Date.now() - hint.at < ALT_TTL_MS) {
    log('debug', `《${song.name}》10 分钟内已确认无可播版本，跳过换版`);
    return null;
  }

  const hits = await qqSearch(`${song.name} ${(song.artist || '').split('、')[0]}`.trim(), 10);

  const cands = hits.filter((c) => {
    const cn = normStr(c.name);
    const ca = normStr(c.artist);
    const cmid = String(c.urlId || c.id || '');
    if (!cmid || cmid === key) return false;
    if (hint && cmid === hint.mid) return true; // 上次验证过的那版优先留着
    // ① 同名 或 原名的前缀扩展（允许 "K歌之王 AIR"，不允许 "你的K歌之王"）
    if (!(cn === wantName || cn.startsWith(wantName))) return false;
    // ② 歌手必须包含原歌手 —— 这条是"绝不换翻唱"的硬闸门
    if (!ca.includes(wantArtist)) return false;
    // ③ 时长接近（两边都有数据时才卡）
    const d1 = Number(c.duration) || 0;
    const d2 = Number(song.duration) || 0;
    if (d1 && d2 && Math.abs(d1 - d2) > ALT_DUR_TOLERANCE_SEC) return false;
    return true;
  });

  // 优先试上次验证过的那个，其余按时长接近度排序
  const base = Number(song.duration) || 0;
  cands.sort((a, b) => {
    const aHit = hint && String(a.urlId || a.id) === hint.mid ? 0 : 1;
    const bHit = hint && String(b.urlId || b.id) === hint.mid ? 0 : 1;
    if (aHit !== bHit) return aHit - bHit;
    const da = base && a.duration ? Math.abs(Number(a.duration) - base) : 999;
    const db = base && b.duration ? Math.abs(Number(b.duration) - base) : 999;
    return da - db;
  });

  for (const c of cands.slice(0, ALT_MAX_TRY)) {
    try {
      const r = await qqResolve(c);
      altCache.set(key, { mid: String(c.urlId || c.id), at: Date.now() });
      if (altCache.size > 200) altCache.delete(altCache.keys().next().value);
      if (normStr(c.name) !== wantName) {
        log('info', `《${song.name}》原版本不可播（会员/付费限制），改用同歌手另一版本《${c.name}》`);
      } else {
        log('info', `《${song.name}》原版本不可播，改用同歌手的另一个授权版本（${c.album || c.id}）`);
      }
      return { url: r.url, br: r.br, quality: r.quality, song: c };
    } catch (e) {
      // 源级错误（签名/凭据）换版也没用，直接收手
      if (e.permanent) break;
      log('debug', `换版候选《${c.name}》也不行（${e.message}）`);
    }
  }
  // 记下"这轮没有可播版本"，10 分钟内不再重复搜（见上面的负缓存）
  altCache.set(key, { mid: '', at: Date.now() });
  if (altCache.size > 200) altCache.delete(altCache.keys().next().value);
  return null;
}

/** 给接口/排障看的 QQ 状态（不含凭据本身） */
function qqStatus() {
  const c = qqCfg();
  return {
    configured: qqConfigured(),
    uin: qqMaskUin(c.uin),
    quality: qqQuality(),
    broken: isSourceDead('qq'),
    lastOkAt: QQG.lastOkAt,
    lastErr: QQG.lastErr,
    reqCount: QQG.reqCount,
    /**
     * 免签名兜底（c.y.qq.com 老接口）的激活次数 / 成功次数。
     * 长期都该是 0；一旦开始涨 = 签名通道出了问题（`qqSign()` 或 musics.fcg 改了）。
     */
    unsignedUsed: QQG.unsignedUsed,
    unsignedOk: QQG.unsignedOk,
    blockedLeftSec: QQG.blockedUntil > Date.now() ? Math.ceil((QQG.blockedUntil - Date.now()) / 1000) : 0,
    /**
     * 现在还能不能靠 QQ 兜底。
     * 诊断用：配了凭据 && 没被熔断 && 没撞风控 = 现在能搜能取链。
     */
    usable: qqUsable(),
    /**
     * `qm_keyst` 的"年龄"。它约 24 小时失效，失效后**免费歌照样能播、会员歌全不行**，
     * 极易被误判成"会员过期"。所以把年龄暴露出来，前端超过 20 小时就提示重新扫码。
     */
    keyAgeHours: qqKeySavedAt ? Math.round(((Date.now() - qqKeySavedAt) / 3600000) * 10) / 10 : null,
    keyStale: qqKeySavedAt ? Date.now() - qqKeySavedAt > 20 * 3600000 : false,
    /** 支持扫码登录（部署正指纹：老版本没有这个字段） */
    qrLogin: true,
  };
}

/**
 * 自测一条龙：搜一首 → 换直链 → Range 拉 1KB 验 CDN。
 * 用来回答"key 是不是过期了 / 会员是不是掉了"，比看日志快得多。
 */
async function qqSelfTest(keyword = '晴天 周杰伦') {
  const t0 = Date.now();
  const out = { ok: false, step: 'search', detail: '', ms: 0 };
  try {
    const hits = await qqSearch(keyword, 3);
    if (!hits.length) {
      out.detail = '搜索没有结果';
      out.ms = Date.now() - t0;
      return out;
    }
    const song = hits[0];
    out.song = `${song.name} — ${song.artist}`;
    out.step = 'resolve';
    const r = await qqResolve(song);
    out.quality = r.quality;
    out.urlHost = (() => {
      try {
        return new URL(r.url).host;
      } catch {
        return '';
      }
    })();
    out.step = 'download';
    const a = await fetch(r.url, { headers: { 'User-Agent': CONFIG.userAgent, Range: 'bytes=0-1023' } });
    const buf = Buffer.from(await a.arrayBuffer());
    const fmt = sniffAudio(buf);
    out.http = a.status;
    out.bytes = buf.length;
    out.format = fmt || 'unknown';
    out.ok = (a.status === 200 || a.status === 206) && !!fmt;
    if (!out.ok) out.detail = `CDN 返回 HTTP ${a.status}，内容识别为 ${fmt || '非音频'}`;
  } catch (e) {
    out.detail = e.message;
  }
  out.ms = Date.now() - t0;
  return out;
}

// ---------------------------------------------------------------- QQ 扫码登录
/**
 * 为什么需要它：`qm_keyst` **约 24 小时就失效**，而它失效后的表现极具欺骗性 ——
 *   · 免费歌照样能搜、能取链、能播（vkey 对免费歌不校验身份）
 *   · 会员歌一律 `result=104003`（purl 为空）
 * 也就是"昨天还好好的，今天会员歌全都下不了"。手工从浏览器抠 cookie 每次都要折腾，
 * 所以做成扫码：手机 QQ 扫一下，直接换出新的 `qm_keyst`。
 *
 * 🔑 核心发现：**`qm_keyst` 就是 `p_skey`**。
 *    走标准 QQ 网页扫码即可，不必逆向 QQ 音乐自己的登录协议。
 *
 * ⚠️ 最大的坑：`u1` 有**白名单**，只放行 `https://graph.qq.com/oauth2.0/login_jump`。
 *    传 `https://y.qq.com/portal/profile.html` → **直接 403**。
 *    而且直连/走代理结果完全一样（都是 403），极易误判成"网络不通"。
 */
/** User-Agent：登录/探测时可能还没走完 main()，所以不能直接读 CONFIG */
function qqUA() {
  return (
    (CONFIG && CONFIG.userAgent) ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  );
}

const QQ_LOGIN_DEFAULT = 'https://ssl.ptlogin2.qq.com';
/** 测试用 JB_QQ_LOGIN_BASE 把登录域名指到 mock 上 */
function qqLoginBase() {
  return String(process.env.JB_QQ_LOGIN_BASE || QQ_LOGIN_DEFAULT).replace(/\/+$/, '');
}
/** 测试辅助：把真实域名改写到 mock；生产环境原样返回 */
function qqLoginRewrite(url) {
  const b = process.env.JB_QQ_LOGIN_BASE;
  if (!b) return url;
  try {
    const u = new URL(url);
    const base = new URL(b);
    if (/ptlogin2\.(qq|graph\.qq)\.com|graph\.qq\.com|xui\.ptlogin2\.qq\.com/.test(u.host)) {
      u.protocol = base.protocol;
      u.host = base.host;
    }
    return u.toString();
  } catch {
    return url;
  }
}

/** QQ 登录用的 hash33：ptqrtoken = hash33(qrsig) */
function qqHash33(str) {
  let e = 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) e += (e << 5) + s.charCodeAt(i);
  return 2147483647 & e;
}

/** 取响应里的所有 Set-Cookie（Node 20+ 有 getSetCookie） */
function pickSetCookies(res) {
  try {
    if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie() || [];
  } catch {
    /* 老 Node 走下面 */
  }
  const raw = res.headers.get('set-cookie');
  return raw ? [raw] : [];
}

/** 从若干 Set-Cookie 文本里取某个 cookie 的值 */
function cookieValue(list, name) {
  for (const c of list || []) {
    const m = new RegExp(`(?:^|[;,\\s])${name}=([^;,]*)`).exec(String(c));
    if (m && m[1]) return m[1];
  }
  return '';
}

/**
 * 账号探测：`music.UserInfo.userInfoServer` 到底认不认这把 key。
 * ------------------------------------------------------------
 * 三种送法都试，因为它们**语义不同**，出问题时能定位到具体哪一环：
 *   cookie —— 只把 `Cookie: uin=o…; qm_keyst=…` 放头上（浏览器就是这么带的）
 *   body   —— 只把 `comm.authst=<key>` 放 body 里（我们取链用的写法）
 *   both   —— 两样都给
 * `code` 1000 = 未登录；0 = 认了（再去看 vipInfo 判断权益）。
 */
async function qqProbeAccount() {
  const c = qqCfg();
  const cookie = `uin=o${c.uin}; qm_keyst=${c.key}`;
  const base = String(process.env.JB_QQ_API || 'https://u.y.qq.com').replace(/\/+$/, '');
  const mk = (mode) => {
    const comm = { ct: 24, cv: 0, uin: String(c.uin) };
    if (mode !== 'cookie') comm.authst = String(c.key);
    const data = JSON.stringify({
      comm,
      req: { module: 'music.UserInfo.userInfoServer', method: 'GetLoginUserInfo', param: {} },
    });
    const headers = { 'User-Agent': qqUA(), Referer: 'https://y.qq.com/' };
    if (mode !== 'body') headers.Cookie = cookie;
    return { url: `${base}/cgi-bin/musicu.fcg?format=json&data=${encodeURIComponent(data)}`, headers };
  };
  const once = async (mode) => {
    try {
      const { url, headers } = mk(mode);
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
      const j = JSON.parse(await r.text());
      const info = j?.req?.data || {};
      return {
        code: j?.req?.code,
        loggedIn: j?.req?.code === 0,
        nick: String(info.nick || info.nickname || ''),
        vip: info.vipInfo || null,
      };
    } catch (e) {
      return { error: e.message };
    }
  };
  return { cookie: await once('cookie'), body: await once('body'), both: await once('both') };
}

/**
 * 扫码登录会话：id → { qrsig, token, at }
 * 5 分钟过期（和二维码本身的寿命一致），用完即弃。
 */
const qrSessions = new Map();
const QR_TTL_MS = 5 * 60 * 1000;

/** 起一个扫码会话，返回 { id, image(dataURL), expiresInSec } */
async function qqLoginStart() {
  const u1 = 'https://graph.qq.com/oauth2.0/login_jump';
  const url =
    `${qqLoginBase()}/ptqrshow?u1=${encodeURIComponent(u1)}` +
    `&appid=716027609&e=2&l=M&s=3&d=72&v=4&t=${Math.random()}&daid=383&pt_3rd_aid=100497308`;
  const r = await fetch(url, {
    headers: { 'User-Agent': qqUA(), Referer: 'https://xui.ptlogin2.qq.com/' },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`ptqrshow HTTP ${r.status}（u1 白名单只放行 login_jump）`);
  const buf = Buffer.from(await r.arrayBuffer());
  const qrsig = cookieValue(pickSetCookies(r), 'qrsig');
  if (!qrsig) throw new Error('ptqrshow 没回 qrsig（多半是 u1 参数被拒）');
  // 只接受真的 PNG：被风控时可能回 200 + HTML 错误页
  if (buf.length < 200 || buf[0] !== 0x89 || buf.slice(1, 4).toString('latin1') !== 'PNG') {
    throw new Error(`二维码不是有效 PNG（${buf.length} 字节）`);
  }
  const id = crypto.randomBytes(16).toString('hex');
  qrSessions.set(id, { qrsig, token: qqHash33(qrsig), at: Date.now() });
  // 顺手清掉过期会话
  for (const [k, v] of qrSessions) if (Date.now() - v.at > QR_TTL_MS) qrSessions.delete(k);
  return { id, image: `data:image/png;base64,${buf.toString('base64')}`, expiresInSec: QR_TTL_MS / 1000 };
}

/**
 * 轮询扫码状态。返回 `{state, ...}`：
 *   waiting（未扫）/ scanned（已扫待确认）/ expired（二维码过期）/
 *   ok（拿到 p_skey，已落盘）/ error（拿到了但换不出 key）
 */
async function qqLoginPoll(id) {
  const s = qrSessions.get(String(id || ''));
  if (!s) return { state: 'error', error: '会话不存在或已用完（请重新生成二维码）' };
  if (Date.now() - s.at > QR_TTL_MS) {
    qrSessions.delete(id);
    return { state: 'expired' };
  }

  const u1 = 'https://graph.qq.com/oauth2.0/login_jump';
  const url =
    `${qqLoginBase()}/ptqrlogin?u1=${encodeURIComponent(u1)}&ptqrtoken=${s.token}` +
    `&ptredirect=0&h=1&t=1&g=1&from_ui=1&ptlang=2052&action=0-0-${Date.now()}` +
    `&js_ver=20102616&js_type=1&login_sig=&pt_uistyle=40` +
    `&aid=716027609&daid=383&pt_3rd_aid=100497308&has_onekey=1`;
  const r = await fetch(url, {
    headers: {
      'User-Agent': qqUA(),
      Referer: 'https://xui.ptlogin2.qq.com/',
      Cookie: `qrsig=${s.qrsig}`,
    },
    signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  // ptuiCB('65','0','','0','二维码已失效。','')
  const m = /ptuiCB\('(\d+)','(\d+)','([^']*)','(\d+)','([^']*)'/.exec(text);
  if (!m) return { state: 'error', error: `无法解析 ptqrlogin 响应：${text.slice(0, 80)}` };
  const code = m[1];
  const jump = m[3];
  const msg = m[5];

  if (code === '66') return { state: 'waiting', msg: msg || '等待扫码' };
  if (code === '67') return { state: 'scanned', msg: msg || '已扫码，请在手机上确认' };
  if (code === '65') {
    qrSessions.delete(id);
    return { state: 'expired', msg: msg || '二维码已过期' };
  }
  if (code !== '0') return { state: 'error', error: `登录返回 code=${code} ${msg}` };

  // 成功：跟着跳转链把 p_skey / p_uin 捞出来
  let got;
  try {
    got = await qqLoginExchange(jump);
  } catch (e) {
    return { state: 'error', error: `换取凭据失败：${e.message}` };
  }
  if (!got.pSkey || !got.uin) {
    // ⚠️ 拿不到就**不要**冲掉现有凭据（可能只是这次跳转被拦）
    return { state: 'error', error: '扫码成功但没换到 p_skey，旧凭据保持不动' };
  }

  const patch = { key: got.pSkey, uin: got.uin };
  await saveRuntimeConfig({ qq: patch });
  CONFIG.qq = { ...CONFIG.qq, ...patch };
  deadSources.delete('qq');
  QQG.lastErr = '';
  qrSessions.delete(id);
  log('info', `QQ 扫码登录成功：uin=${qqMaskUin(got.uin)}，已写入运行期配置`);

  // ⚠️ 自测用的是**免费歌**（vkey 不校验身份），所以它通过 ≠ key 可用。
  //    必须额外确认"QQ 认不认这把 key"，否则会给用户假信心。
  const [test, account] = await Promise.all([
    qqSelfTest().catch((e) => ({ ok: false, detail: e.message })),
    qqProbeAccount().catch(() => null),
  ]);
  const accountLoggedIn = !!(account && ['cookie', 'body', 'both'].some((k) => account[k] && account[k].loggedIn));
  if (!accountLoggedIn) {
    log(
      'warn',
      `扫码拿到了 p_skey，但 QQ 音乐接口仍判定未登录（uin=${qqMaskUin(got.uin)}）—— 这把 key 很可能不能直接当 qm_keyst 用`
    );
  }
  return { state: 'ok', uin: qqMaskUin(got.uin), test, accountLoggedIn, account };
}

/**
 * 手动跟跳转链（最多 8 跳），边走边收 Set-Cookie，捞到 p_skey + p_uin 就停。
 * ⚠️ 必须 `redirect:'manual'` —— 自动跟随会丢掉中间那一步的 Set-Cookie。
 */
async function qqLoginExchange(jumpUrl) {
  let url = qqLoginRewrite(String(jumpUrl || ''));
  if (!url) throw new Error('登录成功但没给跳转地址');
  let pSkey = '';
  let pUin = '';
  for (let hop = 0; hop < 8 && url; hop++) {
    const r = await fetch(url, {
      headers: { 'User-Agent': qqUA(), Referer: 'https://xui.ptlogin2.qq.com/' },
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
    });
    const list = pickSetCookies(r);
    if (!pSkey) pSkey = cookieValue(list, 'p_skey');
    if (!pUin) pUin = cookieValue(list, 'p_uin') || cookieValue(list, 'uin');
    if (pSkey && pUin) break;
    const loc = r.headers.get('location');
    if (!loc) break;
    url = qqLoginRewrite(new URL(loc, url).toString());
  }
  // p_uin 形如 o0732064274 → 去 o 前缀和前导 0
  const uin = String(pUin || '').replace(/^o/i, '').replace(/^0+/, '');
  return { pSkey, uin };
}



// ---------------------------------------------------------------- 下载与缓存

/** 按 歌手+歌名 生成稳定 key，用于本地曲库命中 */
function songKey(song) {
  const s = `${song.artist || ''}|${song.name || ''}`.toLowerCase().replace(/\s+/g, '');
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

function safeFileName(song, ext) {
  const base = `${song.artist ? song.artist + ' - ' : ''}${song.name}`;
  const clean = base
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
  return `${clean}.${ext}`;
}

/** 音频格式嗅探（magic bytes） */
function sniffAudio(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.slice(0, 3).toString('latin1') === 'ID3') return 'mp3';
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3';
  if (buf.slice(0, 4).toString('latin1') === 'fLaC') return 'flac';
  if (buf.slice(4, 8).toString('latin1') === 'ftyp') return 'm4a';
  if (buf.slice(0, 4).toString('latin1') === 'OggS') return 'ogg';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF') return 'wav';
  return null;
}

/** 估算 mp3 时长（秒），用于兜底切歌。返回 0 表示无法估算 */
function estimateDurationSec(bytes, brKbps) {
  if (!bytes || !brKbps) return 0;
  return Math.round(bytes / (brKbps * 1000 / 8));
}

// ---------------------------------------------------------------- 真实时长探测
/**
 * 为什么需要它：音源接口给的 br 是"请求码率"，不等于文件真实码率。
 * 按错误码率算时长会让兜底切歌提前或延后（实测踩过：5 分钟的歌被当成 20 秒）。
 * 这里直接解析音频文件头拿真实时长 —— mp3(CBR) / flac / wav 都能精确算。
 */

const MP3_BR_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BR_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_SR = {
  3: [44100, 48000, 32000], // MPEG1
  2: [22050, 24000, 16000], // MPEG2
  0: [11025, 12000, 8000],  // MPEG2.5
};

/**
 * mp3：跳过 ID3v2 → 找到第一个合法帧头 → 按帧长推算总时长
 * @param base 这段缓冲在文件里的起始偏移（标签大到跳读时 > 0），用于算"还剩多少音频字节"
 */
function mp3DurationSec(b, totalBytes, base) {
  base = base || 0;
  let off = 0;
  if (b.length > 10 && b.slice(0, 3).toString('latin1') === 'ID3') {
    const tagSize = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
    off = 10 + tagSize + (b[5] & 0x10 ? 10 : 0);
  }
  for (let i = off; i < b.length - 4; i++) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
    const verBits = (b[i + 1] >> 3) & 0x03;
    const layerBits = (b[i + 1] >> 1) & 0x03;
    const brIdx = (b[i + 2] >> 4) & 0x0f;
    const srIdx = (b[i + 2] >> 2) & 0x03;
    const pad = (b[i + 2] >> 1) & 0x01;
    if (verBits === 1 || layerBits !== 1) continue; // 只认 Layer III
    if (brIdx === 0 || brIdx === 15 || srIdx === 3) continue;
    const mpeg1 = verBits === 3;
    const br = (mpeg1 ? MP3_BR_V1_L3 : MP3_BR_V2_L3)[brIdx] * 1000;
    const sr = MP3_SR[verBits] && MP3_SR[verBits][srIdx];
    if (!br || !sr) continue;
    const samplesPerFrame = mpeg1 ? 1152 : 576;
    const frameLen = Math.floor((samplesPerFrame / 8) * br / sr) + pad;
    if (frameLen <= 4 || i + frameLen > b.length) continue;
    // 用下一帧同步头校验，排除把随机数据当成帧头
    if (i + frameLen + 1 < b.length) {
      if (b[i + frameLen] !== 0xff || (b[i + frameLen + 1] & 0xe0) !== 0xe0) continue;
    }
    const audioBytes = (totalBytes || b.length) - base - i;
    const sec = (audioBytes / frameLen) * (samplesPerFrame / sr);
    return Math.round(sec * 10) / 10;
  }
  return 0;
}

/** flac：STREAMINFO 里有总采样数 */
/**
 * flac：读 STREAMINFO 里的总采样数 ÷ 采样率
 * ------------------------------------------------------------
 * ⚠️ total_samples 是 **36 位**，起始位置在 `b[21]` 的低 4 位，高 32 位在 `b[22..25]`。
 * `b[20]` 的低 4 位装的是「声道数 + 位深高位」，不是采样数高位，别写错位。
 * 曲库一直没有 flac 文件，所以这个 bug 一直没暴露；一旦有 flac 入册，
 * 时长离谱会让 decideEnd() 永远判不到尾部，歌就一直不切。
 *
 * 字段布局（从第 8 字节的 STREAMINFO 数据开始）：
 *   8-9 最小块长 · 10-11 最大块长 · 12-14 最小帧长 · 15-17 最大帧长
 *   18-20(高4位) 采样率(20b) · 20(低3位) 声道数-1 · 20(bit0)+21(高4位) 位深-1(5b)
 *   21(低4位)+22-25 总采样数(36b) · 26-41 MD5
 */
function flacDurationSec(b) {
  if (b.length < 26 || b.slice(0, 4).toString('latin1') !== 'fLaC') return 0;
  if ((b[4] & 0x7f) !== 0) return 0; // 第一个元数据块必须是 STREAMINFO
  const sr = (b[18] << 12) | (b[19] << 4) | (b[20] >> 4);
  const total = (b[21] & 0x0f) * 4294967296 + b.readUInt32BE(22);
  if (!sr || !total) return 0;
  return Math.round((total / sr) * 10) / 10;
}

/** wav：data 块大小 / 字节率 */
function wavDurationSec(b) {
  if (b.length < 44) return 0;
  if (b.slice(0, 4).toString('latin1') !== 'RIFF' || b.slice(8, 12).toString('latin1') !== 'WAVE') return 0;
  let off = 12;
  let byteRate = 0;
  while (off + 8 <= b.length) {
    const id = b.slice(off, off + 4).toString('latin1');
    const size = b.readUInt32LE(off + 4);
    // fmt 块内布局：0-1 格式 2-3 声道 4-7 采样率 8-11 字节率 → 绝对偏移 off+8+8
    if (id === 'fmt ' && off + 20 <= b.length) byteRate = b.readUInt32LE(off + 16);
    if (id === 'data' && byteRate > 0) return Math.round((size / byteRate) * 10) / 10;
    if (size <= 0) break;
    off += 8 + size + (size % 2);
  }
  return 0;
}

/** 从缓冲区探测时长；返回 0 表示探不出来 */
function probeDurationSec(buf, totalBytes, ext, base) {
  const fmt = sniffAudio(buf) || (ext || '').replace('.', '');
  try {
    if (fmt === 'mp3') return mp3DurationSec(buf, totalBytes, base);
    if (fmt === 'flac') return flacDurationSec(buf);
    if (fmt === 'wav') return wavDurationSec(buf);
  } catch {
    return 0;
  }
  return 0;
}

/**
 * 读文件头探测真实时长（秒），失败返回 0
 * ------------------------------------------------------------
 * ⚠️ 不能固定死读 256KB 找首帧：转码后的 FLAC 可能带超大封面（ID3v2 标签最大 2.7MB），
 * 首帧会落在读取窗口之外，时长恒为 0、界面显示 `--:--`。
 * 现在改成两级读取：先读 16KB 拿到标签长度，标签比窗口大就**直接 seek 到标签末尾**
 * 再读 64KB。不管标签多大都能探到，且单曲最坏只读 80KB。
 */
async function measureDurationSec(file, totalBytes) {
  try {
    const fd = await fsp.open(file, 'r');
    try {
      const size = totalBytes || (await fd.stat()).size || 0;
      // 第一级：16KB。足以判断 ID3 头，也足以在无标签/小标签时找到首帧
      const win = Math.min(16384, Math.max(1024, size));
      const buf1 = Buffer.alloc(win);
      const r1 = await fd.read(buf1, 0, buf1.length, 0);
      let head = buf1.slice(0, r1.bytesRead);
      let base = 0; // head 在文件里的绝对起始偏移
      if (head.length > 10 && head.slice(0, 3).toString('latin1') === 'ID3') {
        const tagSize = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
        const off = 10 + tagSize + (head[5] & 0x10 ? 10 : 0);
        // 第二级：标签装不下窗口 → 跳到标签末尾重读
        if (off > head.length && off < size) {
          const buf2 = Buffer.alloc(65536);
          const r2 = await fd.read(buf2, 0, buf2.length, off);
          if (r2.bytesRead > 0) {
            head = buf2.slice(0, r2.bytesRead);
            base = off;
          }
        }
      }
      return probeDurationSec(head, size, path.extname(file), base);
    } finally {
      await fd.close();
    }
  } catch {
    return 0;
  }
}

/**
 * 曲库索引：songKey -> 曲目元信息
 *   { key, file, name, artist, album, source, ext, size, duration, addedAt, lastPlayedAt, plays, origin }
 *
 * 为什么不靠文件名反推：文件名约定是 "歌手 - 歌名.ext"，歌手名里只要带 ' - ' 就还原错；
 * 而且反推拿不到专辑 / 来源 / 真实时长。所以下载完当场把元信息写进 <dataDir>/library.json，
 * 重启直接读回来；只有人工丢进目录、索引里没有的文件才走文件名兜底。
 */
const LIB = new Map();
const fileIndex = new Map(); // songKey -> 绝对路径（推流 / 诊断沿用）
const AUDIO_EXTS = ['.mp3', '.flac', '.m4a', '.aac', '.ogg', '.wav'];

function libraryIndexPath() {
  const cfg = CONFIG || DEFAULT_CONFIG;
  if (cfg.libraryIndexFile) return resolveDir(cfg.libraryIndexFile);
  return path.join(resolveDir(cfg.dataDir || DEFAULT_CONFIG.dataDir), 'library.json');
}

let libSaveTimer = null;

/**
 * 落盘曲库索引。
 * 直接同步写：写盘频率 = 每首歌（下载完 / 命中一次），量级极小；
 * 换来的是"哪怕容器被 kill 也不会把刚下载的歌从索引里丢掉"。
 */
function saveLibraryIndex() {
  flushLibraryIndex();
}

function flushLibraryIndex() {
  clearTimeout(libSaveTimer);
  const file = libraryIndexPath();
  // 落盘用相对路径（rel + rootIdx）：同一首在不同的子目录里也能分清，
  // 换卷 / 换目录时索引还能沿用。`file` 保留一份，方便人肉看。
  const items = [...LIB.values()].map((v) => ({
    ...v,
    file: v.rel || path.basename(v.file),
    rootIdx: Number(v.rootIdx) || 0,
  }));
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, updatedAt: Date.now(), items }, null, 1), 'utf8');
  } catch (e) {
    log('warn', `曲库索引写入失败：${e.message}`);
  }
}

/** 收录/更新一条曲库记录 */
function upsertLocal(song, file, extra = {}) {
  const key = extra.key || songKey(song);
  const prev = LIB.get(key) || {};
  const rec = {
    key,
    file,
    name: song.name || prev.name || path.basename(file),
    artist: song.artist || prev.artist || '',
    album: song.album || prev.album || '',
    source: extra.source || song.source || prev.source || 'local',
    ext: (path.extname(file).slice(1) || 'mp3').toLowerCase(),
    size: extra.size || prev.size || 0,
    duration: extra.duration || prev.duration || 0,
    addedAt: prev.addedAt || extra.addedAt || Date.now(),
    lastPlayedAt: prev.lastPlayedAt || 0,
    plays: prev.plays || 0,
    origin: extra.origin || prev.origin || 'download',
    /**
     * QQ 的 album.mid：下载时就存下来，之后离线/缓存播放也能显示专辑封面。
     * 没有它就只能靠文件内嵌封面或回查搜索（见 serveLocalCover）。
     */
    picId: song.picId || prev.picId || '',
  };
  LIB.set(key, rec);
  fileIndex.set(key, file);
  saveLibraryIndex();
  return rec;
}

/**
 * 时长可不可信？用「文件大小 ÷ 时长 = 平均字节率」反推
 * ------------------------------------------------------------
 * 合理区间取 16kbps（2000 B/s）~ 5.6Mbps（700000 B/s），
 * 上能盖住 24bit/96kHz 的 flac，下能盖住 64k 的低码率 mp3。
 * 超出范围只有两种可能：时长算错了，或者文件被换成了别的（同名替换）。
 * 两种都该重测 —— 见 scanLocalLibrary() 里对索引命中项的处理。
 */
const MIN_BYTES_PER_SEC = 2000;
const MAX_BYTES_PER_SEC = 700000;
function plausibleDuration(seconds, bytes) {
  const s = Number(seconds) || 0;
  const b = Number(bytes) || 0;
  if (!s || !b) return false;
  const bps = b / s;
  return bps >= MIN_BYTES_PER_SEC && bps <= MAX_BYTES_PER_SEC;
}

/**
 * 待补偿的 key 变更表。
 * 启动顺序是「先扫曲库、后恢复队列」，扫描那一刻内存里的队列还是空的，
 * 所以要把变更留着，等 restore() 读完 queue.json 再补一次（幂等，重复调用无副作用）。
 */
let pendingKeyRemap = new Map();

/**
 * 曲库 key 变更后，把队列 / 正在播 / 历史里指向旧 key 的引用改到新 key。
 * 不这么做的话，升级后重启一次，队列里那首本地歌会因为 key 对不上而被当成"未缓存"。
 */
function remapLibraryRefs(remap) {
  if (!remap || !remap.size) return 0;
  let touched = 0;
  const fix = (item) => {
    if (!item || !item.localKey) return;
    const oldKey = item.localKey;
    const next = remap.get(oldKey);
    if (!next) return;
    const rec = LIB.get(next);
    item.localKey = next;
    // 本地曲目的 id / urlId 也是从 key 派生的（local:<key>），一并改掉
    if (item.id === `local:${oldKey}`) item.id = `local:${next}`;
    if (item.urlId === oldKey) item.urlId = next;
    if (rec) {
      item.name = rec.name;
      item.artist = rec.artist;
      item.album = rec.album || '';
    }
    touched++;
  };
  for (const q of state.queue || []) fix(q);
  fix(state.current);
  for (const h of state.history || []) fix(h);
  if (touched) {
    persist();
    log('info', `曲库元信息修正：队列 / 历史 ${touched} 条引用已同步到新 key`);
  }
  return touched;
}

/** 曲库扫描深度上限：歌手 / 专辑 / 碟 三层足够，再深基本是错放的临时目录 */
const SCAN_MAX_DEPTH = 6;
/** 单次扫描文件数上限，防止误指向巨型目录把服务拖死 */
const SCAN_MAX_FILES = 20000;

const relOf = (root, full) => path.relative(root, full).split(path.sep).join('/');

/**
 * 递归收集音乐文件。
 * 授权校验只按「目录」做一次，不逐文件重复——FILE_POLICY.check 会把每级路径 lstat 一遍，
 * 几千首逐文件校验能把扫描拖到十几秒。
 */
async function collectAudioFiles(root, dir, rootIdx, depth, out) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    if (out.length >= SCAN_MAX_FILES) return;
    if (!e.name || e.name.startsWith('.')) continue;
    if (e.isSymbolicLink()) continue; // 符号链接一律跳过（策略层同样禁止）
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth >= SCAN_MAX_DEPTH) continue;
      try {
        FILE_POLICY.check(full, { directory: true });
        await collectAudioFiles(root, full, rootIdx, depth + 1, out);
      } catch (err) {
        log('warn', `跳过子目录（${full}）：${err.message}`);
      }
      continue;
    }
    if (!e.isFile()) continue;
    const ext = path.extname(e.name).toLowerCase();
    if (!AUDIO_EXTS.includes(ext)) continue;
    const st = await fsp.stat(full).catch(() => null);
    if (!st || st.size <= 8192) continue; // 碎文件 / .part 残渣不进库
    out.push({ full, name: e.name, ext, st, rootIdx, rel: relOf(root, full) });
  }
}

/** fnOS 开放 API 的 Unix Socket（仅飞牛环境存在）。测试可用 JB_TRIM_API_SOCKET 指向假服务 */
const TRIM_OPEN_SOCKET = process.env.JB_TRIM_API_SOCKET || '/var/run/trim_open_gateway_apiscope.socket';

/** ffmpeg 探测结果（启动时填）：ok=false 表示本机没有，非 mp3 文件无法转码 */
let FFMPEG = { ok: false, path: '', version: '' };
/** 已转码的曲目：key -> mp3 绝对路径（推流时按 <key>.mp3 定位到这里） */
const transcodeIndex = new Map();
/** 同一首并发触发转码时只跑一次 */
const transcodeInflight = new Map();

function transcodeCacheDir() {
  // 物理目录仍叫 mp3cache：v2.3.2 已转好的 mp3 缓存可以继续复用，升级不必重转
  return path.join(CONFIG ? CONFIG.dataDir : DEFAULT_CONFIG.dataDir, 'mp3cache');
}

/**
 * 确保某首非 mp3 曲目有对应的 mp3 版本（有缓存直接复用）。
 * 返回 mp3 绝对路径；转不了返回 null。
 */
/**
 * 确保某首非直通曲目有可推送的版本（有缓存直接复用）。
 * @param {string} key 曲目 key
 * @param {string} srcFile 源文件绝对路径
 * @param {string} ext 源扩展名
 * @param {'mp3'|'flac'} target 目标格式
 * @returns {Promise<{format: string, path: string}|null>}
 */
async function ensureTranscoded(key, srcFile, ext, target) {
  if (!FFMPEG.ok || !key || !srcFile) return null;
  const e = String(ext || path.extname(srcFile).slice(1)).toLowerCase();
  const want = String(target || 'mp3').toLowerCase() === 'flac' ? 'flac' : 'mp3';
  // 源文件就是要的格式 → 直接用原件，不必转
  if (e === want) return { format: e, path: srcFile };

  const out = path.join(transcodeCacheDir(), `${key}.${want}`);
  try {
    const st = await fsp.stat(out);
    if (st.size > 4096) {
      transcodeIndex.set(key, { format: want, path: out });
      return { format: want, path: out };
    }
  } catch {
    /* 还没转过 */
  }

  const jobKey = `${key}.${want}`;
  if (!transcodeInflight.has(jobKey)) {
    transcodeInflight.set(jobKey, (async () => {
      try {
        // 先按上限清一次，避免几千首全转下来把盘吃满（无损 FLAC 单曲约 25MB，默认 4GB）
        await audioTranscode.pruneCache(transcodeCacheDir(), (CONFIG && CONFIG.transcodeCacheMB ? CONFIG.transcodeCacheMB : 4096) * 1048576);
        const r = await audioTranscode.transcodeTo(FFMPEG.path, srcFile, out, {
          format: want,
          bitrate: (CONFIG && CONFIG.transcodeBitrate) || '192k',
        });
        if (r.ok) {
          transcodeIndex.set(key, { format: want, path: out });
          log('info', `已转 ${want}：《${path.basename(srcFile)}》${Math.round(r.bytes / 1024)}KB / ${r.ms}ms`);
          return { format: want, path: out };
        }
        log('warn', `转 ${want} 失败：《${path.basename(srcFile)}》— ${r.error}`);
        return null;
      } finally {
        transcodeInflight.delete(jobKey);
      }
    })());
  }
  return transcodeInflight.get(jobKey);
}

/** 最近一次查询授权目录的结果，供设置页展示原因（不再静默失败） */
let lastAuthRefresh = { at: 0, ok: false, error: '', count: 0 };
/** 最近一次建策略时被跳过的授权目录（飞牛给了、但本机不可用：盘没挂上 / 不在 /volN 下 / 已删除） */
let lastAuthSkips = [];

/**
 * 查询 fnOS 当前授权给本应用的目录（应用共享授权）。
 * 走系统开放 API：Unix Socket + TRIM_API_TOKEN。
 * 需要 config/resource 里声明 "api-scope": ["trim.file.sharedAccess"]，否则 token 没有权限。
 * 返回 { paths, error }：paths 为 null 表示没查到，error 给原因。
 */
function querySharedAuthorizedDirs() {
  const token = process.env.TRIM_API_TOKEN;
  if (!token) {
    return Promise.resolve({ paths: null, error: '没有 TRIM_API_TOKEN（当前不是由飞牛系统启动的应用进程）' });
  }
  return new Promise((resolve) => {
    const payload = JSON.stringify({
      reqId: `dirs-${Date.now()}`,
      req: 'trim.file.getSharedAccessibleFolders',
      appName: process.env.TRIM_APPNAME || 'XiaoaiJukebox',
      data: {},
    });
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let req;
    try {
      req = http.request({
        socketPath: TRIM_OPEN_SOCKET,
        path: '/api/v1/trimapp',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Authorization: `Bearer ${token}`,
        },
        timeout: 5000,
      }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { buf += c; });
        res.on('end', () => {
          try {
            const d = JSON.parse(buf);
            if (d && d.code === 0 && d.data && Array.isArray(d.data.paths) && d.data.paths.length) {
              done({ paths: d.data.paths, error: '' });
            } else {
              done({ paths: null, error: `接口返回 code=${d && d.code} msg=${(d && d.msg) || '(空)'}` });
            }
          } catch {
            done({ paths: null, error: `响应不是合法 JSON：${buf.slice(0, 120)}` });
          }
        });
      });
    } catch (e) {
      return done({ paths: null, error: '构造请求失败：' + e.message });
    }
    req.on('error', (e) => done({ paths: null, error: '连接开放 API 失败：' + e.message }));
    req.on('timeout', () => { req.destroy(); done({ paths: null, error: '开放 API 超时' }); });
    req.end(payload);
  });
}

/**
 * 刷新授权目录，把管理员刚授权的目录并入文件策略。
 * 有了它，在应用设置里加完目录不用再「停止 → 启用」重启一次，回到页面就能直接选。
 * 返回是否真的发生了变化。
 */
async function refreshAuthorizedDirs({ quiet = true } = {}) {
  const { paths: fresh, error } = await querySharedAuthorizedDirs();
  lastAuthRefresh = { at: Date.now(), ok: !!fresh, error: error || '' , count: (fresh || []).length };

  if (!fresh) {
    if (!quiet && error) log('warn', `查询授权目录失败：${error}`);
    else if (error && !/TRIM_API_TOKEN/.test(error)) log('warn', `查询授权目录失败：${error}`);
    return false;
  }

  const current = (FILE_POLICY && FILE_POLICY.allowed) || [];
  const merged = [...new Set([...current, ...fresh.map((p) => path.resolve(String(p)))])];
  const added = merged.filter((p) => !current.includes(p));
  if (!added.length) return false;

  // 逐个试建，某个目录已不存在/不在卷内就跳过，不影响其余授权
  const built = createFilePolicySafe(merged, { fnos: process.env.JB_SECURE_FILES === '1' });
  lastAuthSkips = built.skipped;
  for (const sk of built.skipped) log('warn', `忽略不可用的授权目录：${sk.root}（${sk.error}）`);
  if (!built.roots.length) return false;
  FILE_POLICY = built.policy;
  if (!quiet) log('info', `授权目录已刷新：新增 ${added.length} 个（${added.join(' | ')}）`);
  return true;
}

async function scanLocalLibrary() {
  // ① 读回索引。相对路径（rootIdx|rel）匹配，兼容旧版只存 basename 的索引
  const byRel = new Map();
  const byName = new Map();
  try {
    const raw = JSON.parse(await fsp.readFile(libraryIndexPath(), 'utf8'));
    for (const it of raw.items || []) {
      if (!it || !it.key) continue;
      const rel = String(it.rel || it.file || '').replace(/\\/g, '/');
      if (!rel) continue;
      const rootIdx = Number(it.rootIdx) || 0;
      byRel.set(`${rootIdx}|${rel}`, it);
      const base = rel.split('/').pop();
      if (base && !byName.has(base)) byName.set(base, it);
    }
  } catch {
    /* 首次运行还没有索引文件 */
  }

  LIB.clear();
  fileIndex.clear();

  // 所有要扫的目录：主目录 + 额外目录（rootIdx 与索引里的值对应）
  const allDirs = [CONFIG.musicDir, ...(CONFIG.extraMusicDirs || [])];

  // ② 递归收集文件清单：下面判断「元信息该怎么取」需要全库视角（歌手频次投票）
  const files = [];
  for (let rootIdx = 0; rootIdx < allDirs.length; rootIdx++) {
    const scanDir = allDirs[rootIdx];
    try {
      FILE_POLICY.check(scanDir, { directory: true });
      await collectAudioFiles(scanDir, scanDir, rootIdx, 0, files);
    } catch (e) {
      log('warn', `扫描本地曲库失败（${scanDir}）：${e.message}`);
    }
  }
  if (files.length >= SCAN_MAX_FILES) {
    log('warn', `曲库文件数达到上限 ${SCAN_MAX_FILES}，其余文件本次未纳入（可缩小扫描目录范围）`);
  }
  const findPrev = (f) => byRel.get(`${f.rootIdx}|${f.rel}`) || byName.get(f.name) || null;

  // ③ 歌手频次投票：只有「得靠文件名猜」的文件参与投票，有标签/音源元信息的投不了票
  const voteStems = files.map((f) => {
    const prev = findPrev(f);
    const tagged = !!prev && (prev.origin !== 'scanned' ||
      (prev.metaFrom === 'tag' && prev.metaSig === `${f.st.size}:${f.st.mtimeMs}`));
    return { stem: f.name.slice(0, -f.ext.length), tagged };
  });
  const candidateCounts = musicMeta.buildCandidateCounts(voteStems);

  let n = 0;
  let fromIndex = 0;
  let reDerived = 0;
  // 元信息修正后 key 会变，队列 / 历史里的引用得跟着改，否则点播时找不到文件
  const keyRemap = new Map();

  for (const { full, name, ext, st, rootIdx, rel } of files) {
    const prev = findPrev({ name, rootIdx, rel });
    const sig = `${st.size}:${st.mtimeMs}`;

    if (prev && prev.origin !== 'scanned') {
      // ④ 音源下载来的记录：歌手 / 歌名来自音源，是权威值，不重算
      const rec = { ...prev, file: full, rel, rootIdx, size: st.size, ext: ext.slice(1) };
      if (rec.duration && !plausibleDuration(rec.duration, st.size)) rec.duration = 0;
      LIB.set(rec.key, rec);
      fileIndex.set(rec.key, full);
      fromIndex++;
      n++;
      continue;
    }

    // ⑤ 人工丢进来的文件：标签优先，没标签才按文件名判「哪一边是歌手」
    const stem = name.slice(0, -ext.length);
    let artist; let title; let album = ''; let metaFrom; let codec = '';

    // metaVer 变了（元信息算法/字段升级）就强制重算一次，否则新字段永远补不上
    if (prev && prev.metaFrom && prev.metaSig === sig && prev.metaVer === musicMeta.META_VERSION) {
      // 文件没动过，直接用上次算好的结果，省掉一次标签读取
      artist = prev.artist || '';
      title = prev.name || stem;
      album = prev.album || '';
      metaFrom = prev.metaFrom;
      codec = prev.codec || '';
    } else {
      const tags = await musicMeta.readTags(full, ext);
      const tagMeta = musicMeta.metaFromTags(tags, stem);
      const guess = musicMeta.guessArtistTitle(stem, candidateCounts, {
        tagArtist: tagMeta ? tagMeta.artist : '',
        tagTitle: tagMeta ? tagMeta.name : '',
      });
      artist = guess.artist;
      title = guess.name;
      album = (tagMeta && tagMeta.album) || '';
      metaFrom = guess.from;
      // 只有 m4a 之类需要知道编码（AAC 可直通、ALAC 必须转码）；mp3/flac 直接用扩展名
      codec = ((tags && tags.codec) || '').toLowerCase() || ext.slice(1).toLowerCase();
      reDerived++;
    }

    const key = songKey({ artist, name: title });
    if (prev && prev.key && prev.key !== key) keyRemap.set(prev.key, key);

    const rec = {
      key,
      file: full,
      rel,
      rootIdx,
      name: title || stem,
      artist: artist || '',
      album,
      source: 'local',
      ext: ext.slice(1),
      size: st.size,
      duration: (prev && prev.duration) || 0,
      addedAt: (prev && prev.addedAt) || st.mtimeMs || Date.now(),
      lastPlayedAt: (prev && prev.lastPlayedAt) || 0,
      plays: (prev && prev.plays) || 0,
      origin: 'scanned',
      picId: (prev && prev.picId) || '',
      // 元信息来源 + 文件指纹：下次扫描只在文件变了（size/mtime）才重算
      metaFrom,
      metaSig: sig,
      metaVer: musicMeta.META_VERSION,
      /** 容器内编码（aac / alac / flac / mp3 …）：决定推流时直通还是转码 */
      codec,
    };
    if (rec.duration && !plausibleDuration(rec.duration, st.size)) rec.duration = 0;

    LIB.set(rec.key, rec);
    fileIndex.set(rec.key, full);
    n++;
  }

  // ⑤ 队列 / 正在播 / 历史里的 localKey 跟着改；同时记下来，等 restore() 后再补一次
  if (keyRemap.size) {
    for (const [oldKey, newKey] of keyRemap) pendingKeyRemap.set(oldKey, newKey);
    remapLibraryRefs(keyRemap);
  }

  // ② 给"还没量过时长"的补测（启动时最多补 40 首，别把启动拖太久）
  let probed = 0;
  for (const rec of LIB.values()) {
    if (rec.duration || probed >= 40) continue;
    rec.duration = await measureDurationSec(rec.file, rec.size);
    if (rec.duration) probed++;
  }
  if (n) saveLibraryIndex();
  const stat = libraryStats();
  log(
    'info',
    `本地曲库：${n} 首 / ${(stat.bytes / 1048576).toFixed(1)}MB` +
      `（音源索引 ${fromIndex} 首，元信息重算 ${reDerived} 首，补测时长 ${probed} 首）`,
  );
  return n;
}

function libraryStats() {
  let bytes = 0;
  let secs = 0;
  for (const r of LIB.values()) {
    bytes += r.size || 0;
    secs += r.duration || 0;
  }
  return {
    count: LIB.size, bytes, durationSec: Math.round(secs),
    dir: CONFIG ? CONFIG.musicDir : '',
    dirs: CONFIG ? [CONFIG.musicDir, ...(CONFIG.extraMusicDirs || [])] : [],
  };
}

/**
 * 命中本地曲库。
 * 查找顺序：显式 key（前端从曲库列表点进来的）→ 歌手+歌名哈希 → 只有歌名时的宽松匹配
 */
function findLocal(song) {
  if (!song) return null;
  if (song.localKey && LIB.has(song.localKey)) return LIB.get(song.localKey);
  const k = songKey(song);
  if (LIB.has(k)) return LIB.get(k);
  if (song.name && !song.artist) {
    const want = String(song.name).toLowerCase().replace(/\s+/g, '');
    for (const r of LIB.values()) {
      if (String(r.name).toLowerCase().replace(/\s+/g, '') === want) return r;
    }
  }
  return null;
}

/** 歌名 / 歌手打分，0 = 不匹配（搜索结果置顶与曲库搜索共用） */
function localMatchScore(rec, kw) {
  const k = String(kw || '').toLowerCase().replace(/\s+/g, '');
  if (!k) return 0;
  const n = String(rec.name || '').toLowerCase().replace(/\s+/g, '');
  const a = String(rec.artist || '').toLowerCase().replace(/\s+/g, '');
  let s = 0;
  if (n && n === k) s += 6;
  else if (n && n.includes(k)) s += 4;
  else if (n && k.includes(n)) s += 2;
  if (a && a === k) s += 3;
  else if (a && a.includes(k)) s += 2;
  if (!s && String(rec.album || '').toLowerCase().includes(k)) s += 1;
  return s;
}

/** 把曲库条目变成可直接点播的 song 对象（source:'local'，不需要再碰音源） */
function localSongOf(rec) {
  return {
    source: 'local',
    localKey: rec.key,
    id: `local:${rec.key}`,
    urlId: rec.key,
    // 回填过的条目带上 album.mid —— 前端就能直接命中 /api/cover?id=（走磁盘缓存）
    picId: rec.picId || '',
    name: rec.name || path.basename(rec.file, path.extname(rec.file)),
    artist: rec.artist || '',
    album: rec.album || '',
    duration: rec.duration || 0,
    bytes: rec.size || 0,
    cached: true,
    local: true,
  };
}

/**
 * 从音频文件里抠出内嵌封面
 * ============================================================
 * 为什么需要：本地缓存的歌只有 `file + artist + name`，没有 QQ 的 album.mid，
 * 所以 `/api/cover?id=` 无从取图 —— 现在播放卡片、曲库列表就都只剩一个占位图标
 * （用户 10-30 反馈"这边专辑的图片没出来"）。
 * 而 QQ 下的 FLAC/MP3 基本都把封面写在标签里，直接读文件即可，**离线也能显示**。
 *
 * 支持：FLAC 的 PICTURE 元数据块（type 6）、MP3 的 ID3v2 APIC / ID3v2.2 PIC。
 * 一律返回 null 表示没有（调用方回落占位图标），绝不抛出。
 */
function parseApicFrame(b, isV22) {
  if (!b || b.length < 8) return null;
  let p;
  let mime;
  if (isV22) {
    // ID3v2.2 PIC：格式是 3 个字符（JPG/PNG）
    const fmt = b.slice(1, 4).toString('latin1').toLowerCase();
    mime = fmt ? `image/${fmt === 'jpg' ? 'jpeg' : fmt}` : 'image/jpeg';
    p = 4;
  } else {
    const z = b.indexOf(0, 1);
    if (z < 1) return null;
    mime = b.slice(1, z).toString('latin1') || 'image/jpeg';
    if (!mime.includes('/')) mime = 'image/jpeg';
    p = z + 1;
  }
  p += 1; // picture type
  // 描述串：UTF-16（编码 1/2）按双字节找结尾，其余按单字节
  if (b[0] === 1 || b[0] === 2) {
    while (p + 1 < b.length && !(b[p] === 0 && b[p + 1] === 0)) p += 2;
    p += 2;
  } else {
    while (p < b.length && b[p] !== 0) p += 1;
    p += 1;
  }
  if (p >= b.length) return null;
  return { data: b.slice(p), mime };
}

async function readEmbeddedCover(file, ext) {
  const MAX = 12 * 1024 * 1024;
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    const head = Buffer.alloc(10);
    await fh.read(head, 0, 10, 0);

    // ---- FLAC：'fLaC' 后面是一串元数据块，type 6 = PICTURE ----
    if (head.slice(0, 4).toString('latin1') === 'fLaC') {
      let pos = 4;
      for (let i = 0; i < 64; i++) {
        const h = Buffer.alloc(4);
        const r = await fh.read(h, 0, 4, pos);
        if (!r || r.bytesRead < 4) break;
        const last = (h[0] & 0x80) !== 0;
        const type = h[0] & 0x7f;
        const len = (h[1] << 16) | (h[2] << 8) | h[3];
        pos += 4;
        if (type === 6) {
          if (len > MAX || len < 32) return null;
          const b = Buffer.alloc(len);
          const rr = await fh.read(b, 0, len, pos);
          if (!rr || rr.bytesRead < len) return null;
          const mimeLen = b.readUInt32BE(4);
          const mime = b.slice(8, 8 + mimeLen).toString('latin1') || 'image/jpeg';
          let p = 8 + mimeLen;
          const descLen = b.readUInt32BE(p);
          p += 4 + descLen + 16; // 宽/高/深/色数 各 4 字节
          if (p + 4 > b.length) return null;
          const dataLen = b.readUInt32BE(p);
          p += 4;
          if (!dataLen || p + dataLen > b.length) return null;
          return { data: b.slice(p, p + dataLen), mime };
        }
        pos += len;
        if (last) break;
      }
      return null;
    }

    // ---- MP3：ID3v2 头 + 帧扫描找 APIC ----
    if (head.slice(0, 3).toString('latin1') !== 'ID3') return null;
    const ver = head[3];
    const flags = head[5];
    const tagSize = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
    if (!tagSize || tagSize > MAX) return null;
    const tag = Buffer.alloc(tagSize);
    const tr = await fh.read(tag, 0, tagSize, 10);
    if (!tr || tr.bytesRead < 32) return null;

    let off = 0;
    if (flags & 0x40) {
      // 扩展头：v2.4 是 syncsafe，v2.3 是普通 32 位
      off = ver === 4
        ? 4 + (((tag[0] & 0x7f) << 21) | ((tag[1] & 0x7f) << 14) | ((tag[2] & 0x7f) << 7) | (tag[3] & 0x7f))
        : 4 + tag.readUInt32BE(0);
    }
    const idLen = ver === 2 ? 3 : 4;
    const hdrLen = ver === 2 ? 6 : 10;
    while (off + hdrLen <= tag.length) {
      const id = tag.slice(off, off + idLen).toString('latin1');
      if (!/^[A-Z0-9]+$/.test(id)) break;
      let flen;
      if (ver === 2) flen = (tag[off + 3] << 16) | (tag[off + 4] << 8) | tag[off + 5];
      else if (ver === 4) {
        flen = ((tag[off + 4] & 0x7f) << 21) | ((tag[off + 5] & 0x7f) << 14)
          | ((tag[off + 6] & 0x7f) << 7) | (tag[off + 7] & 0x7f);
      } else flen = tag.readUInt32BE(off + 4);
      if (flen <= 0 || off + hdrLen + flen > tag.length) break;
      if (id === 'APIC' || id === 'PIC') {
        const got = parseApicFrame(tag.slice(off + hdrLen, off + hdrLen + flen), id === 'PIC');
        if (got && got.data.length > 64) return got;
      }
      off += hdrLen + flen;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/**
 * 专辑封面：磁盘缓存 → 回源 CDN → 落盘
 * ============================================================
 * 为什么必须落盘（而不是每次都代理回源）：
 *   ① 曲库列表一次要显示上百张图，首屏会被 CDN 拖慢
 *   ② 断网 / 代理抽风 / CDN 限流时，整个列表退化成占位图标
 *   ③ 同一张专辑图会被几十首歌重复请求
 * 缓存按 album.mid 命名（同专辑共用一份），一张 300×300 约 20~40KB。
 */
const coverDir = () => path.join(CONFIG.dataDir, 'covers');
const coverFileOf = (id) => path.join(coverDir(), `qq-${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}.jpg`);

async function readCoverCache(id) {
  if (!id) return null;
  try {
    const buf = await fsp.readFile(coverFileOf(id));
    return buf.length ? buf : null;
  } catch {
    return null;
  }
}

/** 回源失败的负缓存（10 分钟），免得反复打 CDN 把首屏拖死 */
const coverMissAt = new Map();

/** 取一张专辑图（缓存命中直接返回，否则回源并落盘）。拿不到返回 null。 */
async function fetchQqCover(id, { timeoutMs = 12000 } = {}) {
  const hit = await readCoverCache(id);
  if (hit) return hit;
  const miss = coverMissAt.get(id);
  if (miss && Date.now() - miss < 10 * 60 * 1000) return null;
  try {
    const url = `${CONFIG.coverCdn}/music/photo_new/T002R300x300M000${encodeURIComponent(id)}.jpg`;
    const r = await fetch(url, {
      headers: { 'User-Agent': CONFIG.userAgent },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    const type = r.headers.get('content-type') || '';
    if (!buf.length || (type && !type.toLowerCase().startsWith('image/'))) throw new Error('not an image');
    await fsp.mkdir(coverDir(), { recursive: true }).catch(() => {});
    await fsp.writeFile(coverFileOf(id), buf).catch(() => {});
    coverMissAt.delete(id);
    return buf;
  } catch {
    coverMissAt.set(id, Date.now());
    return null;
  }
}

/* ============================================================
 * 歌手榜 + 歌手头像
 * ============================================================
 * 榜单：曲库里每首歌本来就带 `plays`（本地命中一次 +1），按歌手求和即可，
 *       不额外存表、不额外记日志 —— 也就天然是「累计播放次数」这个维度。
 * 头像：QQ 音乐歌手头像有稳定的 CDN 规则
 *       `T001R300x300M000<singerMid>.jpg`（T001 = 歌手，T002 = 专辑）。
 *       但曲库条目只存了 album.mid，没有 singerMid，所以要用名字反查：
 *       smartbox_new.fcg 的 `data.singer.itemlist[].mid`（免 cookie）。
 *       查到的 mid 落 `singer-avatar.json`（空结果也记，6 小时后才重试），
 *       图片落 `covers/singer-<mid>.jpg` —— 之后全程走本地，断网也能显示。
 */
const singerMidFile = () => path.join(CONFIG.dataDir, 'singer-avatar.json');
let singerMidMap = null;

function ensureSingerMidMap() {
  if (singerMidMap) return singerMidMap;
  singerMidMap = {};
  try {
    const j = JSON.parse(fs.readFileSync(singerMidFile(), 'utf8'));
    if (j && typeof j === 'object') singerMidMap = j;
  } catch {
    /* 首次运行没有这个文件，正常 */
  }
  return singerMidMap;
}

function saveSingerMidMap() {
  try {
    fsp.mkdir(CONFIG.dataDir, { recursive: true })
      .then(() => fsp.writeFile(singerMidFile(), JSON.stringify(singerMidMap || {}, null, 1)))
      .catch(() => {});
  } catch {
    /* 落盘失败不影响显示 */
  }
}

/** 只读缓存里已有的 mid（用于 /api/state，绝不在状态接口里发网络请求） */
function singerMidCached(name) {
  const rec = ensureSingerMidMap()[name];
  return (rec && rec.mid) || '';
}

/** 名字里的多歌手写法（`金志文_吉克隽逸`）取第一个当头像主角 */
function primarySinger(name) {
  return String(name || '').split(/[_&/、,，;；+]/)[0].trim() || String(name || '').trim();
}

/** 反查用的候选名：原名 → 去掉括号别名（`庄东茹（豆芽鱼）` → `庄东茹`） */
function singerNameVariants(name) {
  const base = primarySinger(name);
  const noBracket = base.replace(/[（(][^）)]*[）)]/g, '').trim();
  return [base, noBracket].filter((v, i, a) => v && a.indexOf(v) === i);
}

/** 用名字反查 singerMid（带持久缓存，查不到也记下来，免得每次刷新都去打接口） */
async function resolveSingerMid(name) {
  const m = ensureSingerMidMap();
  const rec = m[name];
  // 查到过就直接用；查过但为空，30 分钟后才重试（smartbox 偶尔抽风，不给它钉死）
  if (rec && (rec.mid || Date.now() - (rec.at || 0) < 30 * 60 * 1000)) return rec.mid || '';

  let mid = '';
  for (const key of singerNameVariants(name)) {
    try {
      const api = `https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=${encodeURIComponent(key)}&format=json`;
      const r = await fetch(api, {
        headers: { 'User-Agent': CONFIG.userAgent, Referer: 'https://y.qq.com/' },
        signal: AbortSignal.timeout(9000),
      });
      const j = await r.json();
      const list = (j && j.data && j.data.singer && j.data.singer.itemlist) || [];
      const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
      const hit = list.find((x) => norm(x.name) === norm(key))
        || list.find((x) => norm(x.name).includes(norm(key)) || norm(key).includes(norm(x.name)))
        || null;
      mid = hit && hit.mid ? String(hit.mid) : '';
    } catch {
      mid = '';
    }
    if (mid) break;
  }
  m[name] = { mid, at: Date.now() };
  saveSingerMidMap();
  return mid;
}

const singerAvatarFileOf = (mid) => path.join(coverDir(), `singer-${String(mid).replace(/[^a-zA-Z0-9_-]/g, '')}.jpg`);
const singerAvatarMiss = new Map();

/** 取一张歌手头像：磁盘缓存 → 回源 gtimg → 落盘。拿不到返回 null。 */
async function fetchSingerAvatar(mid, { timeoutMs = 12000 } = {}) {
  if (!mid) return null;
  try {
    const buf = await fsp.readFile(singerAvatarFileOf(mid));
    if (buf.length) return buf;
  } catch {
    /* 没缓存 */
  }
  const miss = singerAvatarMiss.get(mid);
  if (miss && Date.now() - miss < 10 * 60 * 1000) return null;
  try {
    const url = `${CONFIG.coverCdn}/music/photo_new/T001R300x300M000${encodeURIComponent(mid)}.jpg`;
    const r = await fetch(url, {
      headers: { 'User-Agent': CONFIG.userAgent, Referer: 'https://y.qq.com/' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length) throw new Error('empty');
    await fsp.mkdir(coverDir(), { recursive: true }).catch(() => {});
    await fsp.writeFile(singerAvatarFileOf(mid), buf).catch(() => {});
    singerAvatarMiss.delete(mid);
    return buf;
  } catch {
    singerAvatarMiss.set(mid, Date.now());
    return null;
  }
}

/**
 * 歌手榜：按曲库播放次数聚合。只算播过的（plays > 0），降序取前 30。
 * 结果缓存 3 秒 —— /api/state 每 2 秒被多个客户端拉一次，没必要每次都重排。
 */
const SINGER_RANK_LIMIT = 30;
let singerRankCache = { at: 0, data: null };

function singerRanking() {
  const now = Date.now();
  if (singerRankCache.data && now - singerRankCache.at < 3000) return singerRankCache.data;
  const m = new Map();
  for (const r of LIB.values()) {
    const name = String(r.artist || '').trim();
    if (!name) continue;
    const cur = m.get(name) || { name, plays: 0, songs: 0 };
    cur.plays += Number(r.plays) || 0;
    cur.songs += 1;
    m.set(name, cur);
  }
  const all = [...m.values()]
    .filter((x) => x.plays > 0)
    .sort((a, b) => b.plays - a.plays || b.songs - a.songs || a.name.localeCompare(b.name, 'zh'));
  const data = {
    total: all.length,
    items: all.slice(0, SINGER_RANK_LIMIT).map((x) => ({
      name: x.name,
      plays: x.plays,
      songs: x.songs,
      mid: singerMidCached(x.name),
    })),
  };
  singerRankCache = { at: now, data };
  return data;
}

/** 用「歌手 + 歌名」搜一次 QQ 拿 album.mid（不做缓存/落库，调用方决定） */
async function fetchCoverPicId(rec) {
  const clean = (s) =>
    String(s || '')
      .replace(/[_&/、,，;；+]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  // 多歌手在库里是 `金志文_吉克隽逸` / `罗大佑&蒋志光` 这种写法，直接拼进关键词
  // QQ 是搜不到的（实测这 3 首都因此拿不到封面）。所以失败后依次退化成：
  //   ① 原样拼接 ② 分隔符换空格 ③ 只取第一个歌手
  const primary = [rec.artist, rec.name].filter(Boolean).join(' ').trim();
  const spaced = [clean(rec.artist), clean(rec.name)].filter(Boolean).join(' ').trim();
  const firstSinger = [clean(String(rec.artist || '').split(/[_&/、,，;；+]/)[0]), rec.name]
    .filter(Boolean)
    .join(' ')
    .trim();
  const tries = [primary, spaced, firstSinger].filter((v, i, a) => v && a.indexOf(v) === i);

  for (const kw of tries) {
    try {
      const list = await qqSearch(kw, 5);
      const hit = (list || []).find((x) => x && x.picId);
      if (hit) return hit.picId;
    } catch {
      /* 换下一个关键词试 */
    }
  }
  return '';
}

/** 网易云免登录搜索提供专辑图片 URL；回退时写入本地封面缓存，失败返回 null。 */
async function fetchNeteaseCover(rec, { timeoutMs = 9000 } = {}) {
  const keyword = [rec.artist, rec.name].filter(Boolean).join(' ').trim();
  if (!keyword) return null;
  try {
    const matches = await neteaseSearch(keyword, 8);
    const norm = (v) => String(v || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    const wantName = norm(rec.name);
    const wantArtist = norm(rec.artist);
    const hit = matches
      .filter((x) => x.picUrl && wantName && (norm(x.name) === wantName || norm(x.name).includes(wantName) || wantName.includes(norm(x.name))))
      .sort((a, b) => Number(norm(b.artist) === wantArtist) - Number(norm(a.artist) === wantArtist))[0];
    if (!hit) return null;
    const r = await fetch(hit.picUrl, {
      headers: { 'User-Agent': CONFIG.userAgent, Referer: 'https://music.163.com/' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    const data = Buffer.from(await r.arrayBuffer());
    const type = r.headers.get('content-type') || '';
    if (!data.length || (type && !type.toLowerCase().startsWith('image/'))) return null;
    const ext = /png/i.test(type) ? 'png' : /webp/i.test(type) ? 'webp' : 'jpg';
    const dir = path.join(CONFIG.dataDir, 'covers');
    await fsp.mkdir(dir, { recursive: true }).catch(() => {});
    await fsp.writeFile(path.join(dir, `${rec.key}.${ext}`), data).catch(() => {});
    rec.picUrl = hit.picUrl;
    rec.picSource = 'netease';
    return { data, mime: type || 'image/jpeg' };
  } catch {
    return null;
  }
}

async function fetchAutoTrackCover(name, artist) {
  const rec = { name: String(name || '').trim(), artist: String(artist || '').trim(), key: songKey({ name, artist }) };
  if (!rec.name) return null;
  try {
    const pid = await fetchCoverPicId(rec);
    if (pid) {
      const image = await fetchQqCover(pid);
      if (image) return { data: image, mime: 'image/jpeg' };
    }
  } catch { /* QQ miss/failure -> try NetEase */ }
  return fetchNeteaseCover(rec);
}

/**
 * 本地文件没有内嵌封面时（典型：QQ 下的 MP3 是纯音频），用「歌手 + 歌名」回查一次
 * QQ 搜索拿 album.mid，存进索引后长期复用。
 * 结果缓存 10 分钟（含失败），避免反复打搜索接口触发限流。
 */
const coverPicRetry = new Map();
async function ensureLocalCoverPicId(rec) {
  if (rec.picId) return rec.picId;
  const next = coverPicRetry.get(rec.key);
  if (next && Date.now() < next) return '';
  try {
    const kw = [rec.artist, rec.name].filter(Boolean).join(' ').trim();
    if (kw) {
      const hit = await fetchCoverPicId(rec);
      if (hit) {
        rec.picId = hit;
        saveLibraryIndex();
        return rec.picId;
      }
    }
  } catch { /* 搜索挂了就走 404，下次再试 */ }
  coverPicRetry.set(rec.key, Date.now() + 10 * 60 * 1000);
  return '';
}

async function serveLocalCover(res, key, allowBackfill = false) {
  const rec = LIB.get(key);
  if (!rec || !rec.file) return send(res, 404, { error: 'no cover' });
  try { FILE_POLICY.check(rec.file); } catch { return send(res, 403, { error: '文件不在授权目录内' }); }
  const dir = path.join(CONFIG.dataDir, 'covers');
  // ① 已抽出的封面文件（最快）
  for (const e of ['jpg', 'png', 'webp', 'gif']) {
    try {
      const buf = await fsp.readFile(path.join(dir, `${key}.${e}`));
      if (buf.length) {
        return send(res, 200, buf, {
          'Content-Type': MIME['.' + e] || 'image/jpeg',
          'Cache-Control': 'public,max-age=2592000',
        });
      }
    } catch { /* 继续找下一种 */ }
  }
  // ② 从音频文件里读内嵌封面（FLAC 的 PICTURE / MP3 的 ID3 APIC）
  const got = await readEmbeddedCover(rec.file, rec.ext);
  if (got) {
    let ext = (got.mime.split('/')[1] || 'jpg').toLowerCase();
    ext = ext === 'jpeg' ? 'jpg' : ext.replace(/[^a-z0-9]/g, '') || 'jpg';
    await fsp.mkdir(dir, { recursive: true }).catch(() => {});
    await fsp.writeFile(path.join(dir, `${key}.${ext}`), got.data).catch(() => {});
    return send(res, 200, got.data, {
      'Content-Type': got.mime,
      'Cache-Control': 'public,max-age=2592000',
    });
  }
  // ③ 没有内嵌图 → 用 album.mid 取 QQ 专辑图（QQ 下的 mp3 属于这种）
  //    已有 picId（回填过的）直接命中磁盘缓存；没有才按需回查一次。
  //    ⚠️ 按需回查必须门控：曲库列表一次加载上百行，逐行回查会把搜索接口打到限流。
  let picId = rec.picId || '';
  if (allowBackfill && !picId) picId = await ensureLocalCoverPicId(rec);
  if (picId) {
    const qq = await fetchQqCover(picId);
    if (qq) return send(res, 200, qq, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public,max-age=2592000' });
  }
  if (allowBackfill) {
    const fallback = await fetchNeteaseCover(rec);
    if (fallback) {
      saveLibraryIndex();
      return send(res, 200, fallback.data, { 'Content-Type': fallback.mime, 'Cache-Control': 'public,max-age=2592000' });
    }
  }
  return send(res, 404, { error: 'no cover' });
}

/**
 * 专辑封面批量回填（后台任务）
 * ============================================================
 * 要解决的事：QQ 下载下来的 MP3 是**纯音频**（ffprobe 只有 audio 流，没有 APIC），
 * 本地文件抠不出封面，只能「歌手 + 歌名」回查 QQ 搜索拿 album.mid，再拉专辑图。
 * 曲库列表一次渲染几百行，逐行回查必然撞限流（实测 250ms 连发 10/10 全空），
 * 所以做成一次性任务：串行 + 固定间隔 + 连续失败自动停 + 进度可查。
 *
 * 每一步做两件事：① 拿 picId 写进 library.json ② 顺手把图片落盘到
 * <dataDir>/covers/qq-<album.mid>.jpg —— 之后列表加载完全不碰外网。
 */
const coverFill = {
  running: false,
  total: 0,
  done: 0,
  ok: 0, // 拿到 picId 的条数
  fail: 0, // 没搜到的条数
  images: 0, // 本次新落盘的图片数
  imgFail: 0, // 有 picId 但图片没拉下来的条数
  netease: 0, // 网易云免登录兜底补上的条数（QQ 搜不到的那些）
  gapMs: 2500,
  startedAt: 0,
  finishedAt: 0,
  stopFlag: false,
  abortReason: '',
  lastErr: '',
};

function coverFillStatus() {
  const all = [...LIB.values()].filter((r) => r.file);
  const withPic = all.filter((r) => r.picId).length;
  let cachedImages = 0;
  try {
    const files = fs.existsSync(coverDir()) ? fs.readdirSync(coverDir()) : [];
    // 不算歌手头像（singer-*），其余都算专辑图：qq-<albummid> 和网易云兜底的 <key>
    cachedImages = files.filter((f) => !f.startsWith('singer-')).length;
  } catch { /* 目录还没建 */ }
  const pending = Math.max(0, coverFill.total - coverFill.done);
  // 库里"还差多少首"（没 picId 或有 picId 但图没落盘）—— 前端按钮上显示的就是它
  let needFill = 0;
  for (const r of all) if (coverFillNeed(r, false)) needFill += 1;
  return {
    running: coverFill.running,
    total: coverFill.total,
    done: coverFill.done,
    ok: coverFill.ok,
    fail: coverFill.fail,
    images: coverFill.images,
    imgFail: coverFill.imgFail,
    netease: coverFill.netease,
    pending,
    needFill,
    percent: coverFill.total ? Math.round((Math.min(coverFill.done, coverFill.total) / coverFill.total) * 100) : 0,
    etaSec: coverFill.running ? Math.round((pending * (coverFill.gapMs + 350)) / 1000) : 0,
    gapMs: coverFill.gapMs,
    startedAt: coverFill.startedAt,
    finishedAt: coverFill.finishedAt,
    abortReason: coverFill.abortReason,
    lastErr: coverFill.lastErr,
    picIdCount: withPic,
    cachedImages,
    libCount: all.length,
    missing: all.length - withPic, // 还没拿到 picId 的条数（跑完还剩就是真搜不到）
  };
}

/** 一首歌是否还需要处理：没 picId，或 picId 有但图片没落盘（网易云补过的算完成） */
function coverFillNeed(rec, force) {
  if (!rec.file) return false;
  if (force) return true;
  // 网易云兜底补过的：图存在 covers/<key>.<ext>，没有 picId 也算"已补"
  if (rec.picSource === 'netease') return false;
  if (!rec.picId) return true;
  try {
    return !fs.existsSync(coverFileOf(rec.picId));
  } catch {
    return true;
  }
}

function runCoverFill({ limit = 0, gapMs = 2500, force = false } = {}) {
  if (coverFill.running) return coverFillStatus();
  const gap = Math.max(0, Math.min(30000, Number(gapMs) || 2500));
  const targets = [...LIB.values()].filter((r) => coverFillNeed(r, force)).slice(0, limit > 0 ? limit : undefined);

  Object.assign(coverFill, {
    running: targets.length > 0,
    total: targets.length,
    done: 0,
    ok: 0,
    fail: 0,
    images: 0,
    imgFail: 0,
    netease: 0,
    gapMs: gap,
    startedAt: Date.now(),
    finishedAt: targets.length ? 0 : Date.now(),
    stopFlag: false,
    abortReason: '',
    lastErr: '',
  });
  if (!targets.length) return coverFillStatus();

  // 后台跑，立刻返回进度（800 首要跑半小时，不能占着请求）
  (async () => {
    let streakMiss = 0;
    try {
      for (const rec of targets) {
        if (coverFill.stopFlag) {
          coverFill.abortReason = '手动停止';
          break;
        }
        // 风控冷却中还硬打只会把冷却续上，先等（最多等一轮 90s，超了就停）
        const blockedLeft = QQG.blockedUntil - Date.now();
        if (blockedLeft > 0) {
          if (blockedLeft > 90000) {
            coverFill.abortReason = `QQ 风控中（还要 ${Math.ceil(blockedLeft / 1000)}s），已暂停`;
            break;
          }
          await new Promise((r) => setTimeout(r, blockedLeft + 500));
        }

        try {
          if (!rec.picId || force) {
            const pid = await fetchCoverPicId(rec);
            if (pid) {
              rec.picId = pid;
              coverFill.ok += 1;
              streakMiss = 0;
            } else {
              // QQ 搜不到（下架 / 名字对不上）→ 网易云免登录兜底：
              // 图同样落盘到 covers/<key>.jpg，列表照样能显示，不必非等 QQ。
              const fb = await fetchNeteaseCover(rec);
              if (fb) {
                coverFill.ok += 1;
                coverFill.netease = (coverFill.netease || 0) + 1;
                coverFill.images += 1;
                streakMiss = 0;
              } else {
                coverFill.fail += 1;
                streakMiss += 1;
              }
            }
          } else {
            coverFill.ok += 1;
            streakMiss = 0;
          }
          if (rec.picId) {
            const existed = !!(await readCoverCache(rec.picId));
            const got = existed ? true : !!(await fetchQqCover(rec.picId, { timeoutMs: 15000 }));
            if (got) {
              if (!existed) coverFill.images += 1;
            } else {
              coverFill.imgFail += 1;
            }
          }
        } catch (e) {
          coverFill.fail += 1;
          coverFill.lastErr = String((e && e.message) || e).slice(0, 120);
          streakMiss += 1;
        }

        coverFill.done += 1;
        if (coverFill.done % 20 === 0) saveLibraryIndex();

        // 连续 6 首搜不到 → 先停下，别把整个曲库都跑成"没封面"。
        // ⚠️ 把真实原因（lastErr）带上：没配置账号 / 通道 500 不能被扣成"疑似被限流"。
        if (streakMiss >= 6) {
          const why = coverFill.lastErr ? `最后错误：${coverFill.lastErr}` : 'QQ/网易云都返回空结果（疑似限流）';
          coverFill.abortReason = `连续 ${streakMiss} 首没拿到封面（${why}），已暂停，剩下的下次再补`;
          break;
        }
        if (coverFill.done < coverFill.total) await new Promise((r) => setTimeout(r, gap));
      }
    } catch (e) {
      coverFill.lastErr = String((e && e.message) || e).slice(0, 120);
    } finally {
      saveLibraryIndex();
      coverFill.running = false;
      coverFill.finishedAt = Date.now();
      log('info', `封面回填结束：处理 ${coverFill.done}/${coverFill.total}，拿到 ${coverFill.ok}，落盘 ${coverFill.images} 张图${coverFill.abortReason ? '，' + coverFill.abortReason : ''}`);
    }
  })();

  return coverFillStatus();
}

/**
 * 搜索结果「本地优先」装饰：
 *   ① 每首在线结果标注 cached（NAS 里已经有文件）
 *   ② 曲库里独有、在线源搜不到的（下架 / 限流）也一并列出来 —— 有 NAS 就还能点
 *   ③ 排序：本地独有 → 已缓存 → 在线，同组内保持音源原有顺序
 */
function decorateWithLocal(kw, list) {
  const seen = new Set();
  const online = [];
  for (const s of list || []) {
    const hit = findLocal(s);
    if (hit) {
      seen.add(hit.key);
      online.push({ ...s, cached: true, localKey: hit.key, duration: hit.duration || 0, bytes: hit.size || 0, ext: hit.ext });
    } else {
      online.push({ ...s, cached: false });
    }
  }

  const locals = [];
  for (const rec of LIB.values()) {
    if (seen.has(rec.key)) continue;
    const sc = localMatchScore(rec, kw);
    if (sc > 0) locals.push({ song: localSongOf(rec), sc, last: rec.lastPlayedAt || rec.addedAt || 0 });
  }
  locals.sort((x, y) => y.sc - x.sc || y.last - x.last);
  const topN = Math.max(0, Number(CONFIG.localTopN) || 10);

  return [
    ...locals.slice(0, topN).map((x) => x.song),
    ...online.filter((x) => x.cached),
    ...online.filter((x) => !x.cached),
  ];
}

/** 曲库列表（给前端「NAS 曲库」面板用） */
/**
 * 曲库列表的排序方式。
 * ------------------------------------------------------------
 * recent = 最近播放 / 最新加入优先（默认，也是历史行为）
 * plays  = 按播放次数从多到少（同分再看谁最近播过）—— 用于「常听的歌」榜单
 * added  = 按加入时间从新到旧
 * name   = 按歌名（带拼音无关的简单字典序，方便找歌）
 * 非法值一律回落到 recent，不报错（前端缓存了旧值也不会把面板打挂）。
 */
const LIB_SORTS = ['recent', 'plays', 'added', 'name'];

function libraryList({ q = '', limit = 200, offset = 0, sort = 'recent' } = {}) {
  let items = [...LIB.values()];
  if (q) items = items.filter((r) => localMatchScore(r, q) > 0);
  const s = LIB_SORTS.includes(sort) ? sort : 'recent';
  if (s === 'plays') {
    items.sort((a, b) => (b.plays || 0) - (a.plays || 0)
      || (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0)
      || String(a.name).localeCompare(String(b.name), 'zh'));
  } else if (s === 'added') {
    items.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  } else if (s === 'name') {
    items.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));
  } else {
    items.sort((a, b) => (b.lastPlayedAt || b.addedAt || 0) - (a.lastPlayedAt || a.addedAt || 0));
  }
  const total = items.length;
  const page = items.slice(offset, offset + limit);
  return {
    total,
    count: page.length,
    offset,
    sort: s,
    stats: libraryStats(),
    items: page.map((r) => ({
      ...localSongOf(r),
      key: r.key,
      file: path.basename(r.file),
      rel: r.rel || path.basename(r.file),
      // 音箱能不能直接播：mp3 一定行；其它格式要有 ffmpeg 转码
      playable: String(r.ext).toLowerCase() === 'mp3' || FFMPEG.ok,
      /** 容器内编码，便于判断能不能直通（m4a 里 aac 可直通、alac 要转码） */
      codec: r.codec || '',
      size: r.size || 0,
      ext: r.ext,
      addedAt: r.addedAt || 0,
      lastPlayedAt: r.lastPlayedAt || 0,
      plays: r.plays || 0,
      origin: r.origin,
      streamUrl: process.env.JB_SECURE_FILES === '1' ? '' : audioUrl(`${r.key}.${r.ext}`),
    })),
  };
}

/**
 * 随机电台：从 NAS 曲库挑一首。
 *
 * 挑选规则（故意做得比 `Math.random()` 笨一点）：
 *   ① 只挑**文件确实在、且没被判定坏掉**的（LIB 里的记录可能是外部删掉的残留）
 *   ② 排掉最近播过的 `radioRecentMax` 首 —— 曲库只有 8 首时听感不会变成"两首来回换"
 *      （池子被排空就清空历史重新来，绝不返回 null 卡住）
 *   ③ 排掉刚播完那一首，避免连续两遍
 *   ④ 曲库多于 1 首时等概率随机；同分不做加权 —— 用户要的就是"随机"
 */
function pickRadioSong() {
  const bad = state.radioBad;
  const pool0 = [];
  for (const rec of LIB.values()) {
    if (!rec || !rec.file || !rec.key) continue;
    if (bad.has(rec.key)) continue;
    if (!(rec.size > 8192)) continue;
    pool0.push(rec);
  }
  if (!pool0.length) return null;

  const recent = new Set(state.radioRecent);
  let pool = pool0.filter((r) => !recent.has(r.key));
  if (!pool.length) {
    // 一圈轮完了：清空历史（保留"刚播这首"的排除），重新洗牌
    state.radioRecent = state.lastRadioKey ? [state.lastRadioKey] : [];
    pool = pool0;
  }
  if (pool.length > 1 && state.lastRadioKey) {
    const noLast = pool.filter((r) => r.key !== state.lastRadioKey);
    if (noLast.length) pool = noLast;
  }

  const rec = pool[Math.floor(Math.random() * pool.length)];
  state.radioRecent.push(rec.key);
  const max = Math.max(1, Number(state.cfg.radioRecentMax) || 10);
  while (state.radioRecent.length > max) state.radioRecent.shift();
  state.lastRadioKey = rec.key;
  return localSongOf(rec);
}

/** 把随机曲目包成和"点歌"一样的队列条目，让 startPlaying 走完全相同的链路 */
function makeRadioItem(song) {
  return {
    qid: newQid(),
    source: 'local', // 纯本地：downloadToCache 命中就直接用文件，绝不回音源
    id: song.id,
    urlId: song.urlId || song.id,
    name: song.name,
    artist: song.artist || '',
    album: song.album || '',
    picId: song.picId || '',
    localKey: song.localKey || '',
    requester: '随机电台',
    status: 'pending',
    progress: 0,
    addedAt: Date.now(),
    tries: 0,
    radio: true, // 前端据此标「随机电台」，失败处理也能认出来
  };
}

/** 现在能不能自动放下一首（对前端/诊断可见，省得猜"为什么没声音"） */
function radioAvailable() {
  if (state.cfg.autoRadio === false) return false;
  if (state.radioPaused) return false;
  if (Date.now() < state.radioHoldUntil) return false;
  return LIB.size > 0;
}

/** 随机电台状态（给 /api/state 与 /api/diag） */
function radioStatus() {
  return {
    on: state.cfg.autoRadio !== false,
    waitingForUser: !!state.startupHold,
    paused: state.radioPaused,
    available: radioAvailable(),
    libCount: LIB.size,
    badCount: state.radioBad.size,
    recent: state.radioRecent.slice(-Math.max(1, Number(state.cfg.radioRecentMax) || 10)),
    holdSec: state.radioHoldUntil > Date.now() ? Math.ceil((state.radioHoldUntil - Date.now()) / 1000) : 0,
    lastKey: state.lastRadioKey,
  };
}

// ---------------------------------------------------------------- 下班倒计时（右栏展示）
//
// 右栏那张卡只对"这面大屏"有意义，上下班时间各公司不同 → 做成配置项，可在设置面板里
// 改时间或整张关掉。这里只负责把配置**规整成前端能直接用的形状**：
//   · 认不出 / 反了（下班早于上班）一律退回默认，绝不让页面算出负数倒计时；
//   · 倒计时本身仍由前端本地时钟算（服务端零参与），所以断网也不影响显示。

/** 'HH:MM' / 'H:MM' / '9:00' → 'HH:MM'；认不出来返回 '' */
function normHHMM(v) {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(v == null ? '' : v).trim());
  if (!m) return '';
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return '';
  return String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0');
}

/** 'HH:MM' → 当天第几分钟（调用前已 normHHMM 校验过） */
function hhmmMin(s) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(s || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

/** 倒计时卡片当前生效的配置（含兜底），state.commute 与 /api/admin/commute 共用 */
function commuteCfg() {
  // 正常运行走 state.cfg；被 require 进单测（没走 start）时退回 CONFIG / 现读配置，
  // 否则 JB_COMMUTE_* 这类环境变量覆盖在离线测试里读不到。
  const src = state.cfg || CONFIG || loadConfig();
  const c = (src && src.commute) || {};
  const dflt = DEFAULT_CONFIG.commute;
  let start = normHHMM(c.start) || dflt.start;
  let end = normHHMM(c.end) || dflt.end;
  if (hhmmMin(end) <= hhmmMin(start)) {
    start = dflt.start;
    end = dflt.end;
  }
  return { enabled: c.enabled !== false, start, end, spanMin: hhmmMin(end) - hhmmMin(start) };
}

// ---------------------------------------------------------------- 定时关闭（睡眠定时器）
//
// 需求原话：「做个定时功能，定时关闭」。
//
// 语义定成这样（比"直接关机"更贴家用场景，也不会把别人点的歌弄丢）：
//   · 到点 → 立刻停声，**队列保留**（明早还在），随机电台一起按住；
//   · 按住是"持久的"，不是管理员停止那种 5 秒静默 —— 否则 2 秒后调度器又续上了；
//   · 谁想接着听：点一首歌（自动解除）或按「继续播放」。
//
// 两种设法定时的方式都支持：
//   minutes=30      → 30 分钟后
//   at='23:30'      → 到点关（今天已过就明天）；repeat=true 就是每天都关

/** 'HH:MM' → 下一个该时刻的时间戳（今天已经过了就顺延到明天）；格式不对返回 0 */
function nextClockAt(hhmm, from = Date.now()) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm == null ? '' : hhmm).trim());
  if (!m) return 0;
  const hh = Number(m[1]);
  const mi = Number(m[2]);
  if (!(hh >= 0 && hh <= 23) || !(mi >= 0 && mi <= 59)) return 0;
  const now = new Date(from);
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mi, 0, 0);
  // 已经过点（含"就是这一分钟"）→ 顺延到明天。当场设"现在这个点"应该是明天，
  // 不然按下确定的一瞬间就关，谁都反应不过来。
  if (t.getTime() <= from + 1000) t.setDate(t.getDate() + 1);
  return t.getTime();
}

function sleepTimedOut() {
  const s = state.sleep;
  return !!(s.until && Date.now() >= s.until && !state.sleepFiring);
}

/**
 * 多时段定时：ats = ['12:00','18:00']；老数据只有 at 时自动当作单元素数组。
 */
function normalizeAts(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw == null ? '' : raw).trim());
    if (!m) continue;
    const hh = Number(m[1]);
    const mi = Number(m[2]);
    if (!(hh >= 0 && hh <= 23) || !(mi >= 0 && mi <= 59)) continue;
    const v = `${String(hh).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
    if (!out.includes(v)) out.push(v);
  }
  return out.sort().slice(0, 4);
}

/** 这一串时段里当前该用的那个（最近的一次） */
function sleepAts(s = state.sleep) {
  if (Array.isArray(s.ats) && s.ats.length) return s.ats;
  return s.at ? [s.at] : [];
}

/** 在多个时段里挑最近的一次；返回 { at, until }，都不合法就返回 null */
function nextSlot(ats, from = Date.now()) {
  let best = null;
  for (const at of ats) {
    const until = nextClockAt(at, from);
    if (!until) continue;
    if (!best || until < best.until) best = { at, until };
  }
  return best;
}

/** 定时关闭的对外快照（/api/state、/api/diag 共用；不含任何凭据） */
function sleepSnapshot() {
  const s = state.sleep;
  return {
    active: !!s.until,
    until: s.until || 0,
    leftSec: s.until > Date.now() ? Math.ceil((s.until - Date.now()) / 1000) : 0,
    mode: s.mode || '',
    minutes: s.minutes || 0,
    at: s.at || '',
    /** 全部时段（1~4 个，升序）；只有一个时就是 [at] */
    ats: sleepAts(s),
    repeat: !!s.repeat,
    setBy: s.setBy || '',
    setAt: s.setAt || 0,
    /** 已经按定时关过了、正被按住（前端显示「继续播放」） */
    hold: !!state.sleepHold,
    firedAt: s.firedAt || 0,
    firedFrom: s.firedAtUntil || 0,
    /** 被按住时队列里还剩几首（"继续播放"能接上多少） */
    queueLeft: state.queue.filter((q) => q.status !== 'failed').length,
    maxMin: Math.max(1, Number(CONFIG.sleepMaxMin) || 720),
  };
}

/** 解除"定时关闭"的按住（有人点歌 / 手动继续） */
function clearSleepHold(reason = '') {
  if (!state.sleepHold) return false;
  state.sleepHold = false;
  state.radioPaused = false; // 电台跟着恢复，否则队列空了还是哑的
  state.stopping = false;
  state.startupHold = false;
  state.notice = null;
  log('info', `⏵ 解除定时关闭的按住${reason ? `（${reason}）` : ''}`);
  setTimeout(() => tick(), 200);
  return true;
}

/** 设定 / 取消定时关闭。返回快照；参数不合法就抛错（路由层转成 400） */
async function setSleepTimer({ minutes, at, ats, repeat, by, cancel } = {}) {
  const s = state.sleep;
  const now = Date.now();
  const who = String(by || '').trim().slice(0, 24);

  if (cancel) {
    const had = !!s.until;
    Object.assign(s, { until: 0, mode: '', minutes: 0, at: '', ats: [], repeat: false, setBy: '', setAt: 0 });
    try {
      await saveRuntimeConfig({ sleepTimer: { mode: 'off', repeat: false } });
    } catch (e) {
      log('warn', `定时设置落盘失败：${e.message}`);
    }
    log('info', `⏱ 已取消定时关闭${had ? '' : '（本来就没设定时）'}`);
    return { cancelled: had, sleep: sleepSnapshot() };
  }

  const maxMin = Math.max(1, Number(CONFIG.sleepMaxMin) || 720);
  // 多时段：ats 数组优先；也兼容老的 at='18:00'，以及 '12:00,18:00' 这种写法
  const rawList = Array.isArray(ats) && ats.length
    ? ats
    : String(at == null ? '' : at).split(/[,，、\s]+/).filter(Boolean);
  const list = normalizeAts(rawList);
  if (rawList.length && !list.length) throw new Error('时间格式不对，要 24 小时制 HH:MM');

  if (list.length) {
    const pick = nextSlot(list, now);
    Object.assign(s, {
      until: pick.until, mode: 'clock', at: pick.at, ats: list, repeat: !!repeat, minutes: 0,
      setBy: who, setAt: now, firedAt: 0, firedAtUntil: 0,
    });
  } else {
    const n = Math.round(Number(minutes));
    if (!Number.isFinite(n) || n < 1) throw new Error('分钟数要填 1 以上的整数');
    if (n > maxMin) throw new Error(`最多只能设 ${maxMin} 分钟（${Math.round(maxMin / 6) / 10} 小时）`);
    Object.assign(s, {
      until: now + n * 60000, mode: 'duration', minutes: n, at: '', ats: [], repeat: false,
      setBy: who, setAt: now, firedAt: 0, firedAtUntil: 0,
    });
  }

  // 重新设定 = 明确想让它响着 → 顺手解除上一次的按住
  clearSleepHold('重新设定定时');

  // 「每天 / 到点」这类设定要能扛住容器重启，落到数据卷里的运行时配置
  try {
    await saveRuntimeConfig({ sleepTimer: { mode: s.mode, at: s.at, ats: s.ats || [], repeat: s.repeat } });
  } catch (e) {
    log('warn', `定时设置落盘失败（本次照常生效）：${e.message}`);
  }

  const when = s.mode === 'clock'
    ? `${s.ats.join('、')}（${s.repeat ? '每天' : '仅一次'}）`
    : `${s.minutes} 分钟后`;
  log('info', `⏱ 已设定定时关闭：${when}${s.mode === 'clock' && s.ats.length > 1 ? `｜下次 ${s.at}` : ''}${who ? `｜${who}` : ''}｜到 ${new Date(s.until).toLocaleString('zh-CN', { hour12: false })}`);
  return { sleep: sleepSnapshot() };
}

/**
 * 到点执行：停声 + 按住调度器。
 * 和「管理员停止」的区别：**不清队列**（那是别人点的歌，明早还要听）。
 */
async function fireSleepTimer() {
  const s = state.sleep;
  if (!s.until || Date.now() < s.until || state.sleepFiring) return false;
  state.sleepFiring = true;
  const due = s.until;
  const repeat = !!s.repeat && s.mode === 'clock' && !!s.at;

  // 先按住，再停声：反过来的话 tick 可能在这中间又把下一首推上去
  state.sleepHold = true;
  state.radioPaused = true;
  state.stopping = true;
  setTimeout(() => { state.stopping = false; }, 5000);
  clearTimeout(playTimer);

  const cur = state.current;
  if (cur) {
    state.history.unshift({
      name: cur.name,
      artist: cur.artist,
      requester: cur.requester,
      at: Date.now(),
      reason: '定时关闭',
    });
    state.history = state.history.slice(0, 100);
  }
  state.current = null;
  state.playing = false;
  resetPlaybackObservation();
  resetVote();

  s.firedAt = Date.now();
  s.firedAtUntil = due;
  // 每天模式：把目标挪到下一次（多时段就是在 ats 里挑最近的一个；否则下一个 tick 又会"到点"）
  const nextPick = repeat ? nextSlot(sleepAts(s), Date.now() + 1000) : null;
  s.until = nextPick ? nextPick.until : 0;
  if (nextPick) s.at = nextPick.at;

  let how = '音箱本来就没在播';
  if (ENGINE) {
    try {
      how = await ENGINE.stop();
    } catch (e) {
      how = `停声失败：${e.message}`;
    }
  }
  persist();
  state.sleepFiring = false;
  const when = s.mode === 'clock' ? `到点 ${sleepAts(s).join('、') || s.at}` : `${s.minutes} 分钟到`;
  log(
    'info',
    `⏱ 定时关闭已执行（${when}）${cur ? `，掐断《${cur.name}》` : ''}｜停声=${how}` +
      `｜队列保留 ${state.queue.length} 首${repeat ? `｜下次 ${new Date(s.until).toLocaleString('zh-CN', { hour12: false })}` : ''}`
  );
  return true;
}

/** 启动时把「每天定时」接回来（运行期配置里存的；一次性定时没有意义，不恢复） */
function restoreSleepSchedule() {
  const st = CONFIG && CONFIG.sleepTimer;
  if (!st || st.mode !== 'clock') return false;
  const list = normalizeAts(Array.isArray(st.ats) && st.ats.length ? st.ats : [st.at]);
  if (!list.length) return false;
  const pick = nextSlot(list, Date.now());
  if (!pick) return false;
  Object.assign(state.sleep, {
    until: pick.until, mode: 'clock', at: pick.at, ats: list, repeat: !!st.repeat, minutes: 0,
    setBy: '', setAt: Date.now(), firedAt: 0, firedAtUntil: 0,
  });
  log(
    'info',
    `⏱ 已恢复${st.repeat ? '每天' : ''}定时关闭：${list.join('、')}｜下次 ${new Date(pick.until).toLocaleString('zh-CN', { hour12: false })}`
  );
  return true;
}

/** 从曲库删一首（只允许删曲库目录内、且在索引里的文件） */
async function deleteLocal(key) {
  const rec = LIB.get(key);
  if (!rec) return { ok: false, error: '曲库里没有这首歌' };
  const full = path.normalize(rec.file);
  try { FILE_POLICY.check(full); } catch { return { ok: false, error: '文件不在授权目录内或为符号链接' }; }
  // 允许删除主目录或任意额外目录里的文件
  const allRoots = [CONFIG.musicDir, ...(CONFIG.extraMusicDirs || [])]
    .map((d) => path.normalize(d) + path.sep);
  if (!allRoots.some((root) => full.startsWith(root))) {
    return { ok: false, error: '该文件不在曲库目录内，拒绝删除' };
  }
  try {
    await fsp.unlink(full);
  } catch (e) {
    if (e.code !== 'ENOENT') return { ok: false, error: `删除失败：${e.message}` };
  }
  LIB.delete(key);
  fileIndex.delete(key);
  saveLibraryIndex();
  log('info', `已从曲库删除《${rec.name}》（${path.basename(full)}）`);
  return { ok: true, name: rec.name, freed: rec.size || 0 };
}

/**
 * 同一首（同一 qid）正在下载时的合并表
 * ------------------------------------------------------------
 * 点歌会同时触发两条路径：`/api/enqueue` 里的 `prefetch()`、
 * 以及 50ms 后的 `tick() → startPlaying()`。两者都调 `downloadToCache`，
 * 于是同一首歌**被完整下载两遍**（CDN 流量翻倍），
 * 而且会在 `rename(tmp → dest)` 上撞车报 `ENOENT: rename .part`。
 *
 * 修法：按 qid 把并发下载合并成**同一个 Promise**，后来者直接复用。
 */
const dlInflight = new Map(); // qid -> Promise

async function downloadToCache(song, onProgress, opts = {}) {
  const qid = song && song.qid ? String(song.qid) : '';
  if (!qid) return downloadToCacheInner(song, onProgress, opts);
  const running = dlInflight.get(qid);
  if (running) {
    log('debug', `《${song.name}》已在下载中，复用同一个任务（不再重复拉一遍）`);
    return running;
  }
  const p = downloadToCacheInner(song, onProgress, opts);
  dlInflight.set(qid, p);
  p.then(
    () => dlInflight.delete(qid),
    () => dlInflight.delete(qid)
  );
  return p;
}

async function downloadToCacheInner(song, onProgress, opts = {}) {
  const countPlay = opts.countPlay !== false; // 预热命中不算"播过一次"
  // ① 本地命中（NAS 里已经有）—— 这应该是常规路径，命中就不再打扰音源
  if (CONFIG.preferCache !== false) {
    const hit = findLocal(song);
    if (hit) {
      FILE_POLICY.check(hit.file);
      const st = await fsp.stat(hit.file).catch(() => null);
      if (st && st.size > 8192) {
        const dur = hit.duration || (await measureDurationSec(hit.file, st.size));
        hit.size = st.size;
        hit.duration = dur;
        if (countPlay) {
          hit.lastPlayedAt = Date.now();
          hit.plays = (hit.plays || 0) + 1;
        }
        saveLibraryIndex();
        state.runtime.cacheHits += 1;
        log('info', `本地曲库命中《${hit.name}》${dur ? `（${Math.round(dur)}s）` : ''} —— 直接用 NAS 文件，不访问音源`);
        return { file: hit.file, fromCache: true, bytes: st.size, br: CONFIG.br, duration: dur, key: hit.key };
      }
      // 文件被外部删掉了 → 索引里清掉，往下走去下载
      log('warn', `索引里有《${hit.name}》但文件已不存在，重新下载`);
      LIB.delete(hit.key);
      fileIndex.delete(hit.key);
    }
  }
  // ② 纯本地条目（从「NAS 曲库」面板点进来的）不允许回音源，找不到就如实报错
  if (song.source === 'local' || song.localKey) {
    throw new Error(`本地曲库里找不到《${song.name}》，可能已被删除或改名`);
  }

  const resolved = await resolveWithFallback(song);
  log('info', `开始下载《${song.name}》← ${resolved.source}`);

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 120000);
  let buf;
  let contentType = '';
  try {
    const r = await fetch(resolved.url, {
      headers: { 'User-Agent': CONFIG.userAgent },
      signal: ctl.signal,
    });
    if (!r.ok) throw new Error(`下载 HTTP ${r.status}`);
    contentType = r.headers.get('content-type') || '';
    buf = Buffer.from(await r.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }

  const fmt = sniffAudio(buf);
  if (!fmt) {
    throw new Error(`下载内容不是音频（${contentType || '未知类型'}，${buf.length} 字节）`);
  }
  if (buf.length < 16384) {
    throw new Error(`音频文件过小（${buf.length} 字节），可能是试听片段`);
  }

  await fsp.mkdir(CONFIG.musicDir, { recursive: true });
  FILE_POLICY.check(CONFIG.musicDir, { directory: true });
  const dest = path.join(CONFIG.musicDir, safeFileName(song, fmt));
  const tmp = `${dest}.part`;
  if (onProgress) onProgress(0.6, buf.length);
  // Exclusive creation prevents following a pre-existing .part symlink.
  await fsp.writeFile(tmp, buf, { flag: 'wx' });
  FILE_POLICY.check(CONFIG.musicDir, { directory: true });
  await fsp.rename(tmp, dest);
  if (onProgress) onProgress(1, buf.length);

  const measured = await measureDurationSec(dest, buf.length);
  // 落库：元信息（专辑/来源/时长/大小）一并进索引，下次命中就不用碰音源了
  const rec = upsertLocal(song, dest, {
    size: buf.length,
    duration: measured,
    source: resolved.source,
    origin: 'download',
  });
  state.runtime.downloadCount += 1;
  log(
    'info',
    `下载完成《${song.name}》${(buf.length / 1048576).toFixed(2)}MB` +
      `${measured ? ` 真实时长 ${Math.round(measured)}s` : '（时长未知）'} → ${path.basename(dest)}（已入曲库，共 ${LIB.size} 首）`
  );

  return {
    file: dest,
    fromCache: false,
    bytes: buf.length,
    br: resolved.br || CONFIG.br,
    duration: measured,
    source: resolved.source,
    key: rec.key,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------- 播放引擎（直连小米 MIoT，参照 TrackFerry）
//
// 直接用小米账号登录（account.xiaomi.com）拿 serviceToken，
// 走 Mina UBus 通道（api2.mina.mi.com/remote/ubus）控制音箱，和
// madrays/trackferry 同一套协议。零第三方服务、零音箱侧安装。

const MINA = {
  accountBase: process.env.MINA_ACCOUNT_BASE || 'https://account.xiaomi.com',
  apiBase: process.env.MINA_API_BASE || 'https://api2.mina.mi.com',
  /** Mina（小爱音箱）服务的 SID */
  sid: 'micoapi',
  sdkVersion: '3.8.6',
  /** 模拟米家 App 的 UA；deviceId 每实例随机生成，登录后固定复用 */
  uaTemplate: (deviceId) =>
    `Android-7.1.1-1.0.0-ONEPLUS A3010-136-${deviceId} APP/xiaomi.smarthome APPV/62830`,
  /** 我们推流时占用的 audio_id（TrackFerry 同款哨兵值，用于识别"音箱在播我们的流"） */
  ourAudioId: '1732418460076477549',
  /** 需要走 player_play_music（Music API）的触屏型号；其余用 player_play_url */
  musicApiModels: [
    'X08C', 'X08E', 'X8S', 'X8F', 'X4B', 'LX05', 'OH11', 'OH2', 'OH2P', 'OH1P', 'OH1M',
    'OH8', 'OH27', 'X6A', 'LX04', 'L05B', 'L05C', 'LX06', 'L06A', 'X08A', 'X10A',
    'L15A', 'L16A', 'L17A',
  ],
  /** serviceToken 有效期（12h），到期前 2h 主动续 */
  tokenLifetimeMs: 12 * 3600 * 1000,
  tokenRefreshMarginMs: 2 * 3600 * 1000,
};

/** 生成登录用的模拟设备 ID（32 位 hex） */
function minaDeviceId() {
  return crypto.randomBytes(16).toString('hex');
}

/** 生成 ubus requestId：app_ios_<30 位随机小写字母数字> */
function minaRequestId() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 30; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return 'app_ios_' + s;
}

/** 去掉小米接口响应的 &&&START&&& 前缀 */
function stripXiaomiPrefix(text) {
  return String(text || '').replace(/^&&&START&&&/, '').trim();
}

/** nonce 是超过 2^53 的大整数，不能 JSON.parse，用正则从原文提取 */
function extractBigNonce(text) {
  const m = String(text).match(/"nonce"\s*:\s*(\d+)/);
  return m ? m[1] : null;
}

/**
 * MinaEngine：小爱音箱直连引擎。
 * ------------------------------------------------------------
 * 认证（密码模式，三步，全部直连 account.xiaomi.com）：
 *   ① GET /pass/serviceLogin?sid=micoapi&_json=true      → { _sign, qs, callback }
 *   ② POST /pass/serviceLoginAuth2 (user + hash=MD5(pwd))  → { code, location, ssecurity, nonce, ... }
 *      · 需要图形验证码时返回 captchaUrl —— 本引擎不支持轮转验证码（自助 NAS 场景
 *        极少触发；真触发了让用户换网络/稍后再试，比引入复杂状态机划算）
 *      · 需要二次验证时返回 notificationUrl —— 同上
 *   ③ clientSign = base64(SHA1(`nonce=${nonce}&${ssecurity}`))，
 *      GET location?...&clientSign=... 跟随重定向，从 Set-Cookie 收 serviceToken
 *
 * 控制（全部走 POST api2.mina.mi.com/remote/ubus，form-urlencoded）：
 *   · 推流   player_play_url / player_play_music（按型号二选一）
 *   · 状态   player_get_play_status → data.info 是再包一层 JSON 的字符串
 *   · 音量   player_set_volume
 *   · 停止   player_play_operation { action: pause } + { action: stop } 连发两次
 *
 * 设备发现：GET api2.mina.mi.com/admin/v2/device_list?master=1
 */
class MinaEngine {
  constructor(cfg) {
    this.cfg = cfg;
    this.device = null;
    /** 登录会话（持久化到 <dataDir>/mina-session.json） */
    this.session = null;
    /** loginDeviceId：模拟 Android 设备的 ID，跟随会话持久化（换一个等于换台设备，可能触发风控） */
    this.deviceSeed = null;
    this.sessionFile = '';
    this._tokenRefreshing = null;
    this._pendingCaptcha = null;
    this._pendingVerify = null;
  }

  get configured() {
    return !!(this.cfg.engine.username && this.cfg.engine.password);
  }

  // ---- 会话持久化（serviceToken 12h 一换，passToken 长期有效；重启不必重登） ----

  _resolveSessionFile() {
    if (this.sessionFile) return this.sessionFile;
    const dir = resolveDir((this.cfg && this.cfg.dataDir) || DEFAULT_CONFIG.dataDir);
    this.sessionFile = path.join(dir, 'mina-session.json');
    return this.sessionFile;
  }

  _loadSession() {
    if (this.session) return this.session;
    try {
      const f = this._resolveSessionFile();
      if (fs.existsSync(f)) {
        this.session = JSON.parse(fs.readFileSync(f, 'utf8'));
        this.deviceSeed = this.session.deviceSeed || null;
      }
    } catch {
      /* 损坏就当没有，走密码重登 */
    }
    return this.session;
  }

  _saveSession(sess) {
    this.session = sess;
    this.deviceSeed = sess.deviceSeed || this.deviceSeed;
    try {
      const f = this._resolveSessionFile();
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify(sess, null, 2), { mode: 0o600 });
    } catch (e) {
      log('warn', `Mina 会话保存失败（不影响运行）：${e.message}`);
    }
  }

  _sessionId() {
    if (!this.deviceSeed) this.deviceSeed = minaDeviceId();
    return this.deviceSeed;
  }

  _ua() {
    return MINA.uaTemplate(this._sessionId());
  }

  _baseCookie() {
    return `sdkVersion=${MINA.sdkVersion}; deviceId=${this._sessionId()}`;
  }

  // ---- HTTP 小工具（小米接口都是短超时 + 手动跟随重定向收 Cookie） ----

  async _rawFetch(url, opt) {
    return fetch(url, { redirect: 'manual', ...opt });
  }

  /** 从 Response 的 set-cookie 头里收 cookie 进 map（多值头） */
  _collectCookies(res, jar) {
    const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const line of raw) {
      const idx = line.indexOf('=');
      if (idx < 1) continue;
      const name = line.slice(0, idx).trim();
      const rest = line.slice(idx + 1);
      const val = rest.split(';')[0];
      if (val !== '') jar.set(name, val);
    }
  }

  _cookieHeader(jar) {
    return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  /** 跟随小米的重定向链（最多 10 跳），全程带 cookie jar，返回最后一跳的 Response */
  async _followRedirects(url, jar, { maxHops = 10 } = {}) {
    let cur = url;
    let res = null;
    for (let hop = 0; hop < maxHops; hop++) {
      res = await this._rawFetch(cur, {
        headers: {
          'User-Agent': this._ua(),
          Cookie: this._cookieHeader(jar),
        },
        signal: AbortSignal.timeout(15000),
      });
      this._collectCookies(res, jar);
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        cur = new URL(loc, cur).toString();
        continue;
      }
      return res;
    }
    return res;
  }

  // ---- 认证 ----

  /** 三步登录；成功后 _saveSession */
  /**
   * 三步登录；成功后 _saveSession。
   * 验证码流程：小米在「新设备 + 密码对」的第二次提交起会要图形验证码 ——
   *   第一次提交 → 响应 captchaUrl + Set-Cookie 里有 ick
   *   我们拉下验证码图 → 通过 /api/setup/captcha 转给前端
   *   用户看图输入 → 带上 captCode + ick 重新提交
   * 中间态（jar 里的 cookie）暂存在 this._pendingCaptcha，5 分钟有效。
   */
  async _loginWithPassword() {
    const jar = this._pendingCaptcha && Date.now() < this._pendingCaptcha.expiresAt ? this._pendingCaptcha.jar : new Map();
    // ① 拿登录表单参数（pending 状态下 _sign/qs 已在 jar 会话里，重新拿也兼容）
    const r1 = await this._rawFetch(`${MINA.accountBase}/pass/serviceLogin?sid=${MINA.sid}&_json=true`, {
      headers: { 'User-Agent': this._ua(), Cookie: this._baseCookie() },
      signal: AbortSignal.timeout(15000),
    });
    this._collectCookies(r1, jar);
    const j1 = JSON.parse(stripXiaomiPrefix(await r1.text()) || '{}');

    // ② 提交账号 + MD5(密码)（+ 验证码，如果有）
    const body = new URLSearchParams({
      user: this.cfg.engine.username,
      hash: crypto.createHash('md5').update(this.cfg.engine.password).digest('hex').toUpperCase(),
      callback: j1.callback || '',
      sid: MINA.sid,
      qs: j1.qs || '',
      _sign: j1._sign || '',
    });
    if (this._pendingCaptcha && Date.now() < this._pendingCaptcha.expiresAt && this._pendingCaptcha.captCode) {
      body.set('captCode', this._pendingCaptcha.captCode);
      // ick cookie（标识这次验证码会话）
      if (this._pendingCaptcha.ick) jar.set('ick', this._pendingCaptcha.ick);
    }
    const r2 = await this._rawFetch(`${MINA.accountBase}/pass/serviceLoginAuth2?_json=true`, {
      method: 'POST',
      headers: {
        'User-Agent': this._ua(),
        Cookie: this._cookieHeader(jar),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(20000),
    });
    this._collectCookies(r2, jar);
    const raw2 = await r2.text();
    const j2 = JSON.parse(stripXiaomiPrefix(raw2) || '{}');

    // 需要图形验证码：拉图 → 存中间态 → 上抛特定错误（带 captcha 标记）
    if (j2.captchaUrl) {
      let img = null;
      let ick = null;
      try {
        const imgRes = await this._rawFetch(j2.captchaUrl, {
          headers: { 'User-Agent': this._ua(), Cookie: this._cookieHeader(jar) },
          signal: AbortSignal.timeout(15000),
        });
        this._collectCookies(imgRes, jar);
        ick = jar.get('ick') || null;
        img = Buffer.from(await imgRes.arrayBuffer()).toString('base64');
      } catch (e) {
        log('warn', `验证码图片拉取失败：${e.message}`);
      }
      this._pendingCaptcha = {
        jar,
        ick,
        captCode: '',
        expiresAt: Date.now() + 5 * 60 * 1000,
      };
      const err = new Error('小米要求图形验证码');
      err.needCaptcha = true;
      err.captchaImage = img; // base64（data:image/png;base64, 前缀由前端补）
      if (img) err.captchaImageB64 = img;
      throw err;
    }

    if (j2.code !== 0) {
      const why = { 70016: '账号或密码错误', 70002: '账号不存在', 87001: '验证码错误' }[j2.code] || `code=${j2.code}`;
      const e = new Error(`小米账号登录失败：${why}${j2.desc ? `（${j2.desc}）` : ''}`);
      // 验证码错了：中间态仍在，用户可以只重输验证码
      if (j2.code === 87001 && this._pendingCaptcha) {
        // 重新拉一张验证码图，等用户再输
        try {
          const r1b = await this._rawFetch(`${MINA.accountBase}/pass/serviceLogin?sid=${MINA.sid}&_json=true`, {
            headers: { 'User-Agent': this._ua(), Cookie: this._baseCookie() },
            signal: AbortSignal.timeout(15000),
          });
          this._collectCookies(r1b, jar);
          const j1b = JSON.parse(stripXiaomiPrefix(await r1b.text()) || '{}');
          const url = `${MINA.accountBase}/captcha.jpg?ts=${Date.now()}&sid=${MINA.sid}`;
          const imgRes = await this._rawFetch(url, {
            headers: { 'User-Agent': this._ua(), Cookie: this._cookieHeader(jar) },
            signal: AbortSignal.timeout(15000),
          });
          this._collectCookies(imgRes, jar);
          const img = Buffer.from(await imgRes.arrayBuffer()).toString('base64');
          this._pendingCaptcha = { jar, ick: jar.get('ick') || null, captCode: '', expiresAt: Date.now() + 5 * 60 * 1000 };
          const err = new Error('验证码不对，已换一张，请重新输入');
          err.needCaptcha = true;
          err.captchaImageB64 = img;
          throw err;
        } catch (e2) {
          if (e2.needCaptcha) throw e2;
          // 换图失败就退回普通错误
        }
      }
      throw e;
    }
    this._pendingCaptcha = null;
    if (j2.notificationUrl) {
      this._pendingVerify = {
        notificationUrl: j2.notificationUrl,
        jar,
        expiresAt: Date.now() + 10 * 60 * 1000,
        account: this.cfg.engine.username,
      };
      const err = new Error('小米要求短信/邮箱二次验证');
      err.needVerify = true;
      err.notificationUrl = j2.notificationUrl;
      err.account = this.cfg.engine.username;
      throw err;
    }
    if (!j2.location) throw new Error('小米登录响应缺少 location');

    // ③ clientSign + 重定向链收 serviceToken
    const nonce = extractBigNonce(raw2) || String(j2.nonce || '');
    if (!nonce || !j2.ssecurity) throw new Error('小米登录响应缺少 nonce/ssecurity');
    const clientSign = crypto
      .createHash('sha1')
      .update(`nonce=${nonce}&${j2.ssecurity}`)
      .digest('base64');
    const sep = j2.location.includes('?') ? '&' : '?';
    const finalUrl = `${j2.location}${sep}_userIdNeedEncrypt=true&clientSign=${encodeURIComponent(clientSign)}`;

    const res = await this._followRedirects(finalUrl, jar);
    if (!jar.get('serviceToken')) throw new Error('登录重定向链未返回 serviceToken');

    this._saveSession({
      userId: String(j2.userId || jar.get('userId') || ''),
      passToken: jar.get('passToken') || '',
      serviceToken: jar.get('serviceToken'),
      ssecurity: j2.ssecurity,
      obtainedAt: Date.now(),
      deviceSeed: this._sessionId(),
    });
    log('info', '小米账号登录成功（Mina serviceToken 已获取）');
  }

  /**
   * 主动拉一张新的图形验证码图（供 /api/mi/captcha/refresh 用）。
   * 依赖 _pendingCaptcha 里的 jar 会话（ick 绑定在里面）。
   */
  async fetchCaptchaImage() {
    if (!this._pendingCaptcha) throw new Error('没有进行中的验证码会话');
    const jar = this._pendingCaptcha.jar;
    const url = `${MINA.accountBase}/captcha.jpg?ts=${Date.now()}&sid=${MINA.sid}`;
    const r = await this._rawFetch(url, {
      headers: { 'User-Agent': this._ua(), Cookie: this._cookieHeader(jar) },
      signal: AbortSignal.timeout(15000),
    });
    this._collectCookies(r, jar);
    this._pendingCaptcha.ick = jar.get('ick') || this._pendingCaptcha.ick;
    this._pendingCaptcha.captCode = '';
    this._pendingCaptcha.expiresAt = Date.now() + 5 * 60 * 1000;
    return Buffer.from(await r.arrayBuffer()).toString('base64');
  }

  /** 提交手机/邮箱验证码（小米 notificationUrl 二次验证） */
  async submitVerifyCode(code) {
    if (!this._pendingVerify || Date.now() >= this._pendingVerify.expiresAt) {
      throw new Error('验证会话已过期（10 分钟），请重新填写账号密码');
    }
    const jar = this._pendingVerify.jar;
    let notificationUrl = this._pendingVerify.notificationUrl;

    // notificationUrl 可能是相对路径
    if (!notificationUrl.startsWith('http')) {
      notificationUrl = `${MINA.accountBase}${notificationUrl}`;
    }

    // 某些账号类型的 verifyUrl 是 /fe/service/identity/authStart，
    // 需要先打一次 /identity/list 获取 identity_session
    if (notificationUrl.includes('/fe/service/identity/authStart')) {
      const listUrl = notificationUrl.replace('/fe/service/identity/authStart', '/identity/list');
      try {
        await this._followRedirects(listUrl, jar);
      } catch { /* 非致命 */ }
    }

    // 判断是手机还是邮箱验证
    const isEmail = /email/i.test(notificationUrl);
    const verifyPath = isEmail ? '/identity/auth/verifyEmail' : '/identity/auth/verifyPhone';
    const verifyUrl = `${MINA.accountBase}${verifyPath}?_dc=${Date.now()}`;

    const body = new URLSearchParams({
      ticket: code.trim(),
      trust: 'true',
      _json: 'true',
      _flag: isEmail ? '8' : '4',
    });

    const r = await this._rawFetch(verifyUrl, {
      method: 'POST',
      headers: {
        'User-Agent': this._ua(),
        Cookie: this._cookieHeader(jar),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(20000),
    });
    this._collectCookies(r, jar);
    const raw = stripXiaomiPrefix(await r.text());
    let j = {};
    try { j = JSON.parse(raw); } catch {}

    if (j.code !== 0) {
      throw new Error(`二次验证失败：code=${j.code}${j.message || j.desc ? '，' + (j.message || j.desc) : ''}`);
    }
    if (!j.location) throw new Error('二次验证响应缺少 location');

    // ★ 关键：跟随重定向链收集 passToken / userId
    await this._followRedirects(j.location, jar);

    // 拿到 passToken 后，再用它调 serviceLogin 换取 serviceToken
    const passToken = jar.get('passToken');
    const userId = jar.get('userId') || '';
    if (!passToken) {
      throw new Error('二次验证重定向链未返回 passToken，请重试');
    }

    // 和 passToken 续期走同一条路
    const jar2 = new Map();
    jar2.set('passToken', passToken);
    jar2.set('userId', userId);
    jar2.set('deviceId', this._sessionId());
    jar2.set('sdkVersion', MINA.sdkVersion);
    if (jar.get('cUserId')) jar2.set('cUserId', jar.get('cUserId'));

    const r1 = await this._rawFetch(`${MINA.accountBase}/pass/serviceLogin?sid=${MINA.sid}&_json=true`, {
      headers: { 'User-Agent': this._ua(), Cookie: this._cookieHeader(jar2) },
      signal: AbortSignal.timeout(15000),
    });
    this._collectCookies(r1, jar2);
    const raw1 = stripXiaomiPrefix(await r1.text());
    const j1 = JSON.parse(raw1 || '{}');
    if (j1.code !== 0 || !j1.location) {
      throw new Error(`二次验证后换取 serviceToken 失败：code=${j1.code}`);
    }

    const nonce = extractBigNonce(raw1) || String(j1.nonce || '');
    if (!nonce || !j1.ssecurity) throw new Error('二次验证后 serviceLogin 缺少 nonce/ssecurity');
    const clientSign = crypto.createHash('sha1').update(`nonce=${nonce}&${j1.ssecurity}`).digest('base64');
    const sep = j1.location.includes('?') ? '&' : '?';
    const finalUrl = `${j1.location}${sep}_userIdNeedEncrypt=true&clientSign=${encodeURIComponent(clientSign)}`;
    await this._followRedirects(finalUrl, jar2);

    if (!jar2.get('serviceToken')) throw new Error('二次验证最终重定向链未返回 serviceToken');

    this._saveSession({
      userId: String(j1.userId || jar2.get('userId') || ''),
      passToken: jar2.get('passToken') || passToken,
      serviceToken: jar2.get('serviceToken'),
      ssecurity: j1.ssecurity,
      obtainedAt: Date.now(),
      deviceSeed: this._sessionId(),
    });
    this._pendingVerify = null;
    log('info', '小米账号二次验证成功');
  }

  /** 用 passToken 换新 serviceToken（比密码重登温和，token 到期优先走这条） */
  async _refreshWithPassToken() {
    const sess = this._loadSession();
    if (!sess || !sess.passToken) return false;
    const jar = new Map();
    if (sess.passToken) jar.set('passToken', sess.passToken);
    if (sess.userId) jar.set('userId', sess.userId);
    jar.set('deviceId', this._sessionId());
    jar.set('sdkVersion', MINA.sdkVersion);

    const r1 = await this._rawFetch(`${MINA.accountBase}/pass/serviceLogin?sid=${MINA.sid}&_json=true`, {
      headers: { 'User-Agent': this._ua(), Cookie: this._cookieHeader(jar) },
      signal: AbortSignal.timeout(15000),
    });
    this._collectCookies(r1, jar);
    const raw1 = await r1.text();
    const j1 = JSON.parse(stripXiaomiPrefix(raw1) || '{}');
    if (j1.code !== 0 || !j1.location) return false;

    const nonce = extractBigNonce(raw1) || String(j1.nonce || '');
    if (!nonce || !j1.ssecurity) return false;
    const clientSign = crypto
      .createHash('sha1')
      .update(`nonce=${nonce}&${j1.ssecurity}`)
      .digest('base64');
    const sep = j1.location.includes('?') ? '&' : '?';
    const finalUrl = `${j1.location}${sep}_userIdNeedEncrypt=true&clientSign=${encodeURIComponent(clientSign)}`;
    await this._followRedirects(finalUrl, jar);
    if (!jar.get('serviceToken')) return false;

    this._saveSession({
      ...sess,
      passToken: jar.get('passToken') || sess.passToken,
      serviceToken: jar.get('serviceToken'),
      ssecurity: j1.ssecurity,
      obtainedAt: Date.now(),
    });
    log('info', 'Mina serviceToken 已通过 passToken 续期');
    return true;
  }

  /** 确保会话有效（并发去重：多个调用同时到期只打一次） */
  async ensureToken() {
    const sess = this._loadSession();
    const fresh =
      sess &&
      sess.serviceToken &&
      Date.now() - (sess.obtainedAt || 0) < MINA.tokenLifetimeMs - MINA.tokenRefreshMarginMs;
    if (fresh) return sess.serviceToken;

    if (this._tokenRefreshing) return this._tokenRefreshing;
    this._tokenRefreshing = (async () => {
      try {
        if (await this._refreshWithPassToken()) return this.session.serviceToken;
        await this._loginWithPassword();
        return this.session.serviceToken;
      } finally {
        this._tokenRefreshing = null;
      }
    })();
    return this._tokenRefreshing;
  }

  _apiCookie() {
    const sess = this.session;
    return `userId=${sess.userId}; serviceToken=${sess.serviceToken}; channel=MI_APP_STORE`;
  }

  // ---- 设备发现 ----

  async devices() {
    const token = await this.ensureToken();
    const r = await fetch(`${MINA.apiBase}/admin/v2/device_list?master=1&requestId=${minaRequestId()}`, {
      headers: { 'User-Agent': this._ua(), Cookie: this._apiCookie() },
      signal: AbortSignal.timeout(15000),
    });
    if (r.status === 401) {
      // token 失效：强制重登一次再试
      this.session = null;
      await this.ensureToken();
      return this.devices();
    }
    const body = await r.json().catch(() => ({}));
    if (body.code !== 0) throw new Error(`设备列表获取失败：${body.message || 'HTTP ' + r.status}`);
    return (body.data || []).map((d) => ({
      deviceID: String(d.deviceID || d.device_id || ''),
      name: d.name || d.alias || '未知设备',
      alias: d.alias || d.name || '',
      model: d.model || '',
      hardware: d.hardware || d.model || '',
      miotDID: String(d.miotDID || d.miot_did || ''),
      presence: d.presence || 'unknown',
      ip: d.ip || '',
      mac: d.mac || '',
    }));
  }

  async pickDevice() {
    const want = String(this.cfg.engine.deviceId || '').trim();
    const list = await this.devices();
    let dev = null;
    if (want) dev = list.find((d) => d.deviceID === want);
    if (want && !dev) {
      log('warn', `配置的 deviceId=${want} 不在设备列表，自动降级挑选`);
      log('warn', '当前可用设备：' + list.map((d) => `${d.name}[${d.deviceID}]`).join('  /  '));
    }
    if (!dev) dev = list.find((d) => d.presence === 'online' && /L17A/i.test(d.hardware || ''));
    if (!dev) dev = list.find((d) => d.presence === 'online');
    if (!dev) dev = list[0];
    if (!dev) throw new Error('米家账号下没有找到小爱音箱（设备列表为空）');
    this.device = {
      deviceId: dev.deviceID,
      name: dev.name,
      hardware: dev.hardware,
      miotDID: dev.miotDID,
    };
    log('info', `✅ 目标音箱：${this.device.name}（${this.device.deviceId}）机型 ${this.device.hardware || '-'}`);
    return this.device;
  }

  async ensureDevice() {
    if (this.device && (!this.cfg.engine.deviceId || this.device.deviceId === this.cfg.engine.deviceId)) {
      return this.device;
    }
    return this.pickDevice();
  }

  // ---- UBus 通道 ----

  async _ubus(method, ubusPath, message) {
    const dev = await this.ensureDevice();
    await this.ensureToken();
    const body = new URLSearchParams({
      deviceId: dev.deviceId,
      method,
      path: ubusPath,
      message: JSON.stringify(message || {}),
      requestId: minaRequestId(),
    });
    const r = await fetch(`${MINA.apiBase}/remote/ubus`, {
      method: 'POST',
      headers: {
        'User-Agent': this._ua(),
        Cookie: this._apiCookie(),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(20000),
    });
    const out = await r.json().catch(() => ({}));
    if (out.code !== 0) throw new Error(`ubus ${method} 云端未受理：${out.message || 'HTTP ' + r.status}`);
    if (out.data && typeof out.data === 'object' && out.data.code !== undefined && out.data.code !== 0) {
      throw new Error(`ubus ${method} 音箱执行失败：code=${out.data.code}`);
    }
    return out.data || {};
  }

  // ---- 播放控制 ----

  _usesMusicApi() {
    return MINA.musicApiModels.some((m) => new RegExp(`^${m}$`, 'i').test(this.device?.hardware || ''));
  }

  async playUrl(url) {
    if (this._usesMusicApi()) {
      const music = JSON.stringify({
        payload: {
          audio_type: '',
          audio_items: [
            {
              item_id: {
                audio_id: MINA.ourAudioId,
                cp: { album_id: '-1', episode_index: 0, id: '355454500', name: 'xiaowei' },
              },
              stream: { url },
            },
          ],
          list_params: { listId: '-1', loadmore_offset: 0, origin: 'xiaowei', type: 'MUSIC' },
        },
        play_behavior: 'REPLACE_ALL',
      });
      try {
        return await this._ubus('player_play_music', 'mediaplayer', {
          startaudioid: MINA.ourAudioId,
          music,
        });
      } catch (e) {
        log('warn', `player_play_music 失败（${e.message}），回退 player_play_url`);
      }
    }
    return this._ubus('player_play_url', 'mediaplayer', { url, type: 2, media: 'app_ios' });
  }

  /**
   * 播放状态。data.info 是再包一层 JSON 的字符串：
   *   { status:1, volume:45, play_song_detail:{ audio_id, position, duration } }
   * status: 0=停止 1=播放中 2=暂停 3=空闲
   */
  async status() {
    const data = await this._ubus('player_get_play_status', 'mediaplayer', {});
    let info = {};
    try {
      info = typeof data.info === 'string' ? JSON.parse(data.info) : data.info || {};
    } catch {
      info = {};
    }
    const detail = info.play_song_detail || {};
    return {
      status: info.status,
      playing: info.status === 1,
      volume: typeof info.volume === 'number' && info.volume >= 0 ? info.volume : -1,
      audioId: String(detail.audio_id || ''),
      isOurs: String(detail.audio_id || '') === MINA.ourAudioId,
      positionMs: Number(detail.position) || 0,
      durationMs: Number(detail.duration) || 0,
      raw: info,        // ← 整个 info 透传，含 play_song_detail
      _ubusRaw: data,   // ← ubus 原始响应，diag 时用
    };
  }

  async setVolume(volume) {
    const v = Math.max(0, Math.min(100, Math.round(volume)));
    return this._ubus('player_set_volume', 'mediaplayer', { volume: v, media: 'app_ios' });
  }

  async _playerOp(action) {
    return this._ubus('player_play_operation', 'mediaplayer', { action, media: 'app_ios' });
  }

  /**
   * 停止：部分型号对单独 stop 无响应，按 TrackFerry 的做法
   * 连发两轮 pause+stop（中间 600ms），确保原生队列也被掐掉。
   */
  async stop() {
    for (let round = 0; round < 2; round++) {
      try { await this._playerOp('pause'); } catch { /* 尽力而为 */ }
      try { await this._playerOp('stop'); } catch { /* 尽力而为 */ }
      if (round === 0) await sleep(600);
    }
    return 'pause+stop ×2';
  }
}



/**
 * 播放状态容错解析：统一转为 { playing, position(秒), duration(秒), volume, playMode, raw }。
 * 兼容两种来源：
 *   · MinaEngine.status() 直接返回 → positionMs/durationMs（毫秒），playing 是布尔，status 是整数
 *   · 诊断/测试用的原始对象 → 多种字段名兜底
 */
function parseStatus(raw) {
  if (!raw) return { playing: null, position: 0, duration: 0, volume: 0, playMode: '', raw: {} };

  // MinaEngine 直接返回的结构（有 positionMs 字段是判断依据）
  if ('positionMs' in raw || 'durationMs' in raw) {
    return {
      playing: !!raw.playing,
      position: (Number(raw.positionMs) || 0) / 1000,
      duration: (Number(raw.durationMs) || 0) / 1000,
      volume: Number(raw.volume) >= 0 ? Number(raw.volume) : 0,
      playMode: '',
      raw: raw.raw || raw,
    };
  }

  // 兜底：原始 JSON 的多种字段名（测试 mock / 单元测试用）
  const p = (raw.data || raw) || {};
  const bool = (...vals) => {
    let neg = null;
    for (const v of vals) {
      if (v === true) return true;
      if (typeof v === 'string') {
        const s = v.toLowerCase();
        if (s === 'playing' || s === 'play' || s === 'running' || s === 'buffering') return true;
        if (s === 'paused' || s === 'stopped' || s === 'stop' || s === 'idle' || s === 'none' || s === 'closed') neg = false;
      } else if (v === false) {
        neg = false;
      }
    }
    return neg;
  };
  const num = (...vals) => {
    for (const v of vals) {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
    return 0;
  };
  return {
    playing: bool(p.state, p.is_playing, p.playing, p.status, p.player_state),
    position: num(p.position, p.progress, p.current_time, p.cur_pos, p.currentTime),
    duration: num(p.duration, p.total, p.total_time, p.durationMs && p.durationMs / 1000),
    volume: num(p.volume, p.vol),
    playMode: p.play_mode || p.playMode || '',
    raw: p,
  };
}

/** 平滑器的初始状态（每换一首曲子重置一次） */
function makeDisplayStatus() {
  return {
    key: '',          // 曲子标识（qid）；换了就必须重来
    playing: false,
    position: 0,      // 发布给前端的进度（秒）
    duration: 0,
    volume: 0,
    at: 0,
    blip: 0,          // 连续"全零读数"的计数
    total: 0,         // 见过的最大 duration
    live: false,      // 是否已经采信过真实进度（前端据此决定显不显示 --:--）
    back: 0,          // 连续"疑似换了新基准"（大幅回退）的计数
    backPos: 0,       // 上一次那个更低的读数（用来判断新基准是不是在往上走）
  };
}

/**
 * 清空"当前曲目"的播放观测与进度平滑状态。
 * 起播 / 停止 / 队列播空 三处都必须调：上一首的进度、残留值、判定观测绝不能带到下一首。
 */
function resetPlaybackObservation() {
  state.obs = null;
  state.disp = makeDisplayStatus();
  state.lastStatus = null;
  state.lastRaw = null;
  // 以下全局量跨曲必须清空：minaGuard 的进度/宽限期、expectedEnd 等不能带到下一首。
  // 注意：cur.stuckRetries / lastStallPushAt / stallPushPendingAt 属于重推状态，故意不清。
  state.expectedEnd = 0;
  state.lastVerdict = null;
  state.statusLog = [];
  minaGuard.lastGoodPos = 0;
  minaGuard.lastGoodDur = 0;
  minaGuard.lastGoodAt = 0;
  minaGuard.graceUntil = 0;
  // lastProbeAt（节流时钟）与 lastResult（诊断）不清：清掉会让起播后连续全零时
  // 反复打米家云，也会抹掉「最后一次备用通道结果」这条排障线索。
}

/**
 * 唯一的超时兜底算法：起播时刻 + 实测时长 + 宽限。
 * 重推会重置 cur.startedAt；两个特例直接赋值：重推确认窗口、重推失败提前兜底。
 */
function expectedEndFor(cur) {
  const dur = Number(cur && cur.duration) || 240;
  const grace = Number(CONFIG.overtimeGraceSec) || 12;
  const start = Number(cur && cur.startedAt) || Date.now();
  return start + (dur + grace) * 1000;
}

/**
 * 把接口的**原始状态**平滑成**可以给用户看的进度**。
 * ------------------------------------------------------------------
 * 为什么需要它（这台设备的假数据）：
 *   ① idle 闪烁：播放中大约每 7 秒闪一次 `{state:"idle", position:0, duration:0}`；
 *   ② 残留值：刚推流时 `position` 是上一首的，而且还会继续往前爬一两秒。
 *
 * 四条规则（只影响展示，不参与「是否播完」判定 —— 那个用 decideEnd 的原始数据）：
 *   ① 挂钟校准：进度不可能超过"这首歌已经播了多久"；
 *   ② 没见过进度向前推进（`obs.sawProgress` 为假）之前，任何绝对值都不可信 → 发布 0；
 *   ③ 整份读数全零（pos≈0 且 dur≈0）时，连续次数没到 `blipHold` 就沿用上一次的进度；
 *   ④ 同一首曲子内进度只增不减，大幅回退若看到新基准往上走，连续两次就认它。
 *
 * @param {object} st    parseStatus() 的结果
 * @param {object} ctx   { key, disp, obs, blipHold, leadSec, elapsedMs }
 *   elapsedMs = 本曲推流至今的毫秒数；**传 null 表示未知**（会跳过规则 ①）
 * @returns {{next:object, held:boolean}}  next = 新的平滑状态，held = 本次是否沿用了旧值
 */
function smoothDisplayStatus(st, ctx) {
  const key = String((ctx && ctx.key) || '');
  const prev = (ctx && ctx.disp) || makeDisplayStatus();
  const obs = (ctx && ctx.obs) || {};
  const blipHold = Math.max(1, Number((ctx && ctx.blipHold) || 3));
  const leadRaw = ctx ? ctx.leadSec : undefined;
  const leadSec = leadRaw === undefined || leadRaw === null || !Number.isFinite(Number(leadRaw))
    ? 8
    : Math.max(0, Number(leadRaw));
  const pos = Math.max(0, Number(st && st.position) || 0);
  const dur = Math.max(0, Number(st && st.duration) || 0);
  const vol = Math.max(0, Number(st && st.volume) || 0);
  const playing = !!(st && st.playing);
  const now = Date.now();

  // 七处 return 只分两类，公共字段在这里收口，改动规则时不必逐处同步。
  // hold   = 沿用上一次的值（这次读数不可信）
  // accept = 采纳这次的读数（pos = 要发布的进度）
  const hold = (extra) => ({
    held: true,
    next: { ...prev, playing, volume: vol || prev.volume, at: now, ...extra },
  });
  const accept = (position, extra) => ({
    held: false,
    next: {
      key,
      playing,
      position,
      duration: dur || prev.duration,
      volume: vol || prev.volume,
      at: now,
      blip: 0,
      total: Math.max(prev.total, dur),
      live: position > 0,
      back: 0,
      backPos: 0,
      ...extra,
    },
  });

  // 换了曲子 → 上一首的进度一律不继承
  if (prev.key !== key) return accept(0, { duration: dur, volume: vol, total: 0 });

  // 规则 ①：挂钟校准 —— 进度不可能超过"这首歌已经播了多久"
  // （elapsedMs 为 null = 不知道推流时刻，跳过这条，宁可不拦也不要误拦）
  const elRaw = ctx ? ctx.elapsedMs : null;
  const elapsedSec =
    elRaw === null || elRaw === undefined || !Number.isFinite(Number(elRaw)) ? null : Math.max(0, Number(elRaw) / 1000);
  if (elapsedSec !== null && pos > elapsedSec + leadSec) return hold({ blip: 0 });

  // 规则 ②：还没见过进度推进 → 值不可信（预热期），统一从 0 起步
  if (!obs.sawProgress) return hold({ position: 0, duration: dur || prev.duration, blip: 0 });

  // 规则 ③：全零读数 = 疑似 idle 闪烁
  if (pos <= 0.5 && dur <= 0.5) {
    const blip = prev.blip + 1;
    if (blip < blipHold) return hold({ blip, live: true });
    // 连着好几次都是零 → 这次是真停了，放行
    return accept(0, { duration: 0, blip, live: false });
  }

  // 规则 ④：进度只增不减 —— 但必须能自愈，不能永久粘在一个错的值上
  const BACK_TOL = 3; // 小幅回退（≤3 秒）当抖动处理
  if (pos < prev.position - BACK_TOL) {
    // 这一次比上一次那个"更低的值"还高 → 新基准自己在往上走 → 认它
    const advancing = prev.back > 0 && pos > prev.backPos + 0.05;
    const back = advancing ? prev.back + 1 : 1;
    if (back >= 2) return accept(pos);
    return hold({ blip: 0, back, backPos: pos });
  }

  // 正常前进（小幅回退按"没动"处理）
  return accept(Math.max(pos, prev.position));
}

// ---------------------------------------------------------------- 队列与调度

/**
 * 判定"当前曲目是否该切下一首"。
 * ------------------------------------------------------------
 * 状态接口会返回残留的上一首进度、偶发 idle 闪烁，所以判定只认**正向证据**：
 *   ① 必须亲眼看到 position **向前推进**过（sawProgress），否则说明数据是残留/冻结的，一律不采信；
 *   ② 任何自动切歌都要等过 minPlayMs（新推的曲子不可能几秒就播完）；
 *   ③ 只有「进度走到尾部（接口时长或实测时长）」或「确实卡住」才算结束。
 * 拿不到证据就不切，交给 expectedEnd（按真实时长算的超时兜底）。
 *
 * @returns {{ended:boolean, reason:string, obs:object}}
 */
function decideEnd(st, ctx) {
  const prev = ctx.obs || {};
  const obs = {
    lastPos: prev.lastPos === undefined ? null : prev.lastPos,
    sawProgress: !!prev.sawProgress,
    frozenCount: prev.frozenCount || 0,
    idleCount: prev.idleCount || 0,
    // 连续「音箱回报没在播」的轮数（不管接口有没有带回残留的 position/duration）。
    notPlayingCount: st.playing === true ? 0 : (prev.notPlayingCount || 0) + 1,
    progPos: prev.progPos || 0, // 亲眼看到的最高进度
    polls: prev.polls || 0,
    lastAdvanceMs: prev.lastAdvanceMs || 0, // 最后一次"进度真的往前走了"的挂钟时刻
  };
  const pos = Number(st.position) || 0;
  const dur = Number(st.duration) || 0;
  const elapsed = ctx.elapsedMs;
  const measured = Number(ctx.measuredSec) || 0;

  // ---- 读数归属校验 ----
  // 本曲才播了 elapsed 秒，进度不可能超过 elapsed + 起播缓冲。推流瞬间引擎会返回
  // 上一首的残留进度（还会往前爬 1~2s），过去它被写进 progPos，把「已播到 85%」的
  // 门槛从起播第 1 秒就顶满 —— 11-12《奔跑》194s 只播 54s 被切就是这么来的。
  // 展示层早有同样的挂钟校准（smoothDisplayStatus），这里把它搬到判定层：搬家，不是新增层。
  // 不可信的读数一律不写 sawProgress / progPos / lastAdvanceMs，也不允许任何判尾。
  const lead = Number(ctx.leadSec) > 0 ? Number(ctx.leadSec) : 8;
  if (pos > elapsed / 1000 + lead) {
    obs.idleCount = 0;
    // 别把残留高值留给下一帧做 delta 基准，否则切回真实进度时会被算成「没推进」
    obs.lastPos = 0;
    return { ended: false, reason: '', obs, pos, dur, measured, elapsedMs: elapsed, untrusted: true };
  }

  // ---- 用"进度增量"判断这份状态是不是活的 ----
  const delta = obs.lastPos === null ? 0 : pos - obs.lastPos;
  if (delta > 0.05) {
    // 向前推进 → 真在播
    obs.sawProgress = true;
    obs.frozenCount = 0;
    obs.idleCount = 0;
    /**
     * 只有**刷新最高进度**才算"真的在往前走"。
     * ⚠️ 结尾闪断是「0 → 250 → 0 → 250」的来回跳，从 0 回到 250 的 delta 是正的，
     * 但那是回到旧位置、不是新进展 —— 按 delta 记会让"位置不再推进"永远判不出来。
     */
    if (pos > obs.progPos + 0.05) obs.lastAdvanceMs = elapsed;
    obs.progPos = Math.max(obs.progPos, pos);
  } else if (delta < -0.05) {
    // 大幅回退（换曲/流重置/残留值被清零）→ 重置基准，不算"停住"
    obs.frozenCount = 0;
    obs.idleCount = pos <= 0.5 && dur === 0 ? obs.idleCount + 1 : 0;
  } else {
    // 原地不动
    if (pos > 0.5) obs.frozenCount += 1;
    obs.idleCount = pos <= 0.5 && dur === 0 ? obs.idleCount + 1 : 0;
  }
  obs.lastPos = pos;
  obs.polls += 1;

  // 接口报的时长可信吗？（不小于 20s，且不少于实测时长的一半）
  const durTrust = dur >= 20 && (!measured || dur >= measured * 0.5);
  const posTrust = measured > 0 ? pos <= measured + 60 : true; // 进度远超实测时长 → 数据不可信
  const total = measured || (durTrust ? dur : 0);

  const reasons = [];
  const ready = elapsed >= ctx.minPlayMs && obs.sawProgress && posTrust;
  if (ready) {
    if (durTrust && pos >= dur - 2) reasons.push('进度到接口时长的尾部');
    if (measured > 0 && pos >= measured - 2) reasons.push('进度到实测时长的尾部');
    /**
     * 挂钟判尾：推流到现在已经过了「真实时长 + 6s」，并且**位置已经停止推进 6 秒以上**。
     * ------------------------------------------------------------
     * 为什么需要这条：L17A 在曲子**最后几秒**常常读不到有效位置，状态在 playing/idle
     * 之间交替（idleCount 每次被重置，攒不满 3 次），也就永远拿不到「位置到尾部」的证据
     * → 只能干等 expectedEnd（实测时长 + 25s）兜底，用户感觉"放完了半天不切"。
     * 三个反向约束保证它只在"确实该结束了"时才生效：
     *   ① elapsed 过真实时长 +6s（起播缓冲留余量，真机推流到开播约 3s）
     *   ② progPos 已经爬到尾部 8 秒以内（中段断流不算）
     *   ③ 位置停止推进 ≥6s（还在正常走就绝不插手，否则会掐掉曲尾）
     */
    if (total > 0 && elapsed >= (total + 6) * 1000 && obs.progPos >= total - 8
        && elapsed - obs.lastAdvanceMs >= 6000) {
      reasons.push('挂钟已过真实时长，且位置不再推进');
    }
    // 卡住不动：接口说"在播"却不动 → 8 秒就切；接口说"暂停" → 宽容到 40 秒再切（避免误伤手动暂停）
    // 经 /mina/status 补回或按挂钟续算的读数不是设备实测值，不能套用 4 次的激进阈值
    const frozenLimit = st.playing === true && !st.minaRecovered ? 4 : 20;
    if (obs.frozenCount >= frozenLimit && pos > 5) reasons.push(`连续 ${obs.frozenCount} 次进度不动`);
    // 结束判定只认正向证据（进度到尾部 / 卡住不动 / 挂钟判尾）；
    // 「连续 idle」不参与切歌，idleCount 只用于「是否重推 / 外部停播」。
  }
  return { ended: reasons.length > 0, reason: reasons.join(' + '), obs, pos, dur, measured, elapsedMs: elapsed };
}

const state = {
  cfg: null,
  queue: [],        // 待播
  current: null,    // 正在播的条目
  playing: false,
  history: [],      // 已播（最多保留 100）
  devices: [],
  deviceInfo: null,
  engineOk: false,
  engineErr: '',
  lastStatus: null,   // 发布给前端的进度（已平滑，不跳）
  lastRaw: null,      // 接口原始读数（诊断用，不发布）
  disp: makeDisplayStatus(), // 平滑器状态
  startedAt: 0,     // 当前曲目推流时刻
  expectedEnd: 0,   // 预估结束时刻（兜底）
  tickBusy: false,
  probeBusy: false, // 诊断推流进行中（此时调度让路）
  startupHold: true,
  stopping: false,  // 「停止」后的短暂静默期：不许调度器立刻又推流
  lastStop: null,   // 最近一次停止 { by, at, cleared }（全场都能停，页面据此显示"谁停的"）
  obs: null,        // 当前曲目的"播放状态观测"（每次推流重置）
  lastVerdict: null, // 最近一次"是否播完"的判定结果（诊断用）
  statusLog: [],    // 原始状态采样环形缓冲（诊断用，最多 60 条）
  notice: null,     // 给用户看的一条提示（限流/重试/失败），成功推流后清空
  nextRetryAt: 0,   // 队首歌的下次重试时刻（0 = 立即可试）
  // ---- 随机电台（队列空时自动放 NAS 曲库） ----
  radioRecent: [],      // 最近随机播过的 key（轮转，避免刚播完又播同一首）
  radioBad: new Set(),  // 起播失败过的 key（坏文件/已删除），本次运行不再挑它
  radioPaused: false,   // 管理员「停止」后的临时按住；有人点歌自动解除
  lastRadioKey: '',     // 上一首随机曲（连播两首不重样）
  radioFailStreak: 0,   // 连续失败次数（用于退避，别把调度器刷爆）
  radioHoldUntil: 0,    // 退避截止时刻
  // ---- 定时关闭（到点停声 + 按住调度器） ----
  /**
   * until = 目标时刻（ms）。0 表示没设定时。
   * mode: 'duration'（N 分钟后）| 'clock'（到 HH:MM）
   */
  sleep: { until: 0, mode: '', minutes: 0, at: '', ats: [], repeat: false, setBy: '', setAt: 0, firedAt: 0, firedAtUntil: 0 },
  /** 定时关闭已经执行过 → 调度器不许再自动续播（有人点歌 / 点「继续播放」才解除） */
  sleepHold: false,
  /** 正在执行停声（防重入：tick 每 2 秒都会看到"到点了"） */
  sleepFiring: false,
  runtime: {
    searchCount: 0,
    downloadCount: 0,
    cacheHits: 0,
    playCount: 0,
    failCount: 0,
    lastError: '',
  },

  // ---------------- 聊天室 ----------------
  /** 聊天记录：{seq, msgs:[{id,at,kind,clientId,nick,text}]}，kind = msg | sys */
  chat: { seq: 0, msgs: [] },
  /** clientId → { nick, lastSeen, joinedAt }（在线判定靠 lastSeen 心跳，不靠连接） */
  clients: new Map(),
  /**
   * nick → { clientId, lastSeen }（昵称唯一性：一个昵称只能被一个人占着）
   * lastSeen = 原主人最后一次出现的时刻，用来判断占用是否已过期。
   * 读取一律走 nickHolder()，别直接 .get() —— 那里会处理 TTL。
   */
  nickOwner: new Map(),
  /** 最近一次发言时间：clientId → ms（用于限流防刷屏） */
  lastChatAt: new Map(),
  /** 切歌投票：只针对"当前这一首"，歌一换就作废 */
  vote: { qid: '', voters: new Set(), startedAt: 0 },
};

let ENGINE = null;
/** 配置设置流程中暂存的 MinaEngine 实例（持有 cookie 会话，支持验证码续轮） */
let SETUP_ENG = null;

function queueSnapshot() {
  return {
    version: VERSION,
    engine: 'mina',
    engineOk: state.engineOk,
    engineErr: state.engineErr,
    device: state.deviceInfo,
    devices: state.devices,
    current: state.current
      ? {
          qid: state.current.qid,
          name: state.current.name,
          artist: state.current.artist,
          status: state.current.status,
          progress: state.current.progress || 0,
          requester: state.current.requester,
          source: state.current.source,
          fromCache: !!state.current.fromCache,
          startedAt: state.current.startedAt || 0,
          duration: state.current.duration || 0, // 从文件里量出来的真实时长（秒）
          /**
           * 封面用的两个线索：
           *   picId    = QQ 的 album.mid（在线结果才有）→ /api/cover?id=
           *   localKey = 曲库里那条记录（本地缓存/曲库点播才有）→ /api/cover?local=
           * 都没有时前端回落到占位图标。
           */
          picId: state.current.picId || '',
          localKey: state.current.localKey || '',
          album: state.current.album || '',
          /** 是随机电台自动挑的（没人点歌时兜底） */
          radio: !!state.current.radio,
        }
      : null,
    playing: state.playing,
    status: state.lastStatus,
    queue: state.queue.map((q) => ({
      qid: q.qid,
      name: q.name,
      artist: q.artist,
      status: q.status,
      progress: q.progress || 0,
      requester: q.requester,
      tries: q.tries || 0,
      /** 这首歌 NAS 曲库里已经有了 → 冷却期也能秒播（前端标「已缓存」） */
      cached: !!findLocal(q),
      lastError: q.status === 'pending' && q.tries ? q.lastError || '' : '',
      /** 👍 往前挪：已赞人数 + 谁赞的（前端判断"我赞过没有"，和投票切歌一样只给小范围 clientId） */
      tops: { votes: Array.isArray(q.tops) ? q.tops.length : 0, voters: Array.isArray(q.tops) ? q.tops.slice() : [] },
    })),
    /** 「👍 往前挪」需要几个赞（前端显示 x/N） */
    queueTopNeed: Math.max(1, Number(state.cfg.queueTopNeed) || 3),
    history: state.history.slice(0, 20),
    stats: state.runtime,
    /** NAS 曲库概况（前端顶部展示 / 面板统计） */
    library: libraryStats(),
    /**
     * 随机电台：队列空了自动放 NAS 曲库里的歌。
     * `available` 才是"现在真的会接上吗"——关掉、被停止按住、曲库空、退避中都会是 false。
     */
    radio: radioStatus(),
    /**
     * 定时关闭：active = 还真在倒计时；hold = 已经关过、正被按住（等人点歌或点「继续播放」）。
     * leftSec 由服务端算，前端只做本地递减，避免时钟不一致。
     */
    sleep: sleepSnapshot(),
    /** 最近一次「停止」是谁按的（所有人都能按；by 为空表示没认出昵称） */
    stop: state.lastStop ? { by: state.lastStop.by, at: state.lastStop.at, cleared: state.lastStop.cleared } : null,
    /** 缓存优先开关（默认开） */
    preferCache: state.cfg.preferCache !== false,
    /** 右栏「下班倒计时」：enabled=false 时前端整张卡不渲染；start/end 是本地 'HH:MM' */
    commute: commuteCfg(),
    /**
     * 在线音源：前端设置面板要显示"开了哪几家、顺序是什么"，搜索结果也要标来源。
     * 只下发顺序 / 开关 / 是否探测，不下发任何凭据。
     */
    /** 在线音源配置（online 这个名字已被「在线人数」占用） */
    sources: (() => {
      const o = onlineCfg();
      return {
        order: o.order,
        enabled: o.enabled,
        probe: o.probe,
        labels: Object.fromEntries(Object.entries(ONLINE_SRC).map(([k, v]) => [k, v.label])),
        dead: [...deadSources.keys()],
        qqReady: qqConfigured(),
      };
    })(),
    /** 管理员口令是否已设置（前端据此决定"引导设置"还是"输入口令"）。
     *  只给布尔值与来源，绝不下发口令本身。 */
    adminConfigured: adminConfigured(),
    adminSource: adminSource(),
    publicBase: publicBase(),
    /** 二维码专用地址（电视端点歌码），为空表示跟随 publicBase */
    qrBase: String(state.cfg.qrBase || '').replace(/\/+$/, ''),
    /** 外网访问地址（未启用为空）；口令不下发，管理端单独取 */
    wanBase: wanBase(),
    wanEnabled: wanEnabled(),
    volume: state.cfg.volume,
    // 给用户看的提示（正在重试 / 最终失败）
    notice: state.notice,
    /**
     * @deprecated 兼容旧前端的字段，恒为 0。
     */
    cooldownLeftSec: 0,
    /** 队列里那首歌还要等几秒才会自动重试 */
    retryInSec: state.nextRetryAt > Date.now() ? Math.ceil((state.nextRetryAt - Date.now()) / 1000) : 0,
    /** 单曲最多尝试次数（前端用来显示"第 N/M 次"） */
    maxTries: Number(state.cfg.maxTries) || 5,

    // ---------------- 聊天室 / 投票（消息内容走 /api/live，这里只给"场况"） ----------------
    /** 聊天室里现在有多少人（在线 + 已设昵称） */
    online: onlineCount(),
    /** 切歌需要几票（超过在线人数一半） */
    voteNeed: voteNeed(),
    /** 切歌投票当前状态 */
    vote: voteSnapshot(),
    /** 聊天消息序号（前端据此判断要不要拉增量） */
    chatSeq: state.chat.seq,
    /** 投票切歌开关（关掉就等于"点了就切"） */
    voteEnabled: state.cfg.skipVoteEnabled !== false,
    /** 昵称占用有效期（秒，0 = 永不过期）；超过这个期限没出现就自动释放给别人用 */
    nickTtlSec: nickTtlSecCfg(),
    /** 当前被占的昵称数（不含已过期的） */
    nickCount: activeNickCount(),
    /**
     * 进度条防抖阈值：状态接口的全零读数连续出现几次才认账。
     * 真机那台会每 7 秒闪一次 idle（position/duration 全 0），照单全收进度条就来回跳。
     */
    statusBlipHold: Math.max(1, Number(state.cfg.statusBlipHold) || 3),
    /**
     * 进度"超前"容差（秒）：进度超出"本曲已播时长 + 这个值"就判定为上一首的残留，不予发布。
     */
    statusLeadSec: Math.max(0, Number(state.cfg.statusLeadSec) || 8),
    /**
     * 超时兜底宽限（秒）：决定"放完了最晚多久一定切"。
     * 10-30 从 25s 收到 12s（配合 decideEnd 的「挂钟判尾」），暴露出来便于线上核对版本。
     */
    overtimeGraceSec: Math.max(0, Number(state.cfg.overtimeGraceSec) || 12),
    /** QQ 自建音源状态（是否已配、音质、最近一次失败原因；绝不含凭据） */
    qq: qqStatus(),
    /** 网易云账号状态 */
    netease: { configured: neteaseConfigured(), quality: neteaseQuality() },

    // 首次配置引导（只暴露"是否已配"，绝不回传密码）
    needSetup: !(state.cfg.engine.username && state.cfg.engine.password),
    engineUser: state.cfg.engine.username || '',
    engineDeviceId: state.cfg.engine.deviceId || '',
    hasPassword: !!state.cfg.engine.password,

    /** 歌手榜：按曲库播放次数聚合（top 30，前端默认只显示前 8） */
    singers: singerRanking(),
  };
}

function publicBase() {
  if (state.cfg.publicBase) return String(state.cfg.publicBase).replace(/\/+$/, '');
  const ip = pickLanIp();
  return `http://${ip}:${state.cfg.port}`;
}

// ---------------------------------------------------------------- 外网访问

/** 规范化外网地址：只接受 scheme://host[:port]，不允许路径/参数，避免把反代子路径带进来 */
function normalizeWanBase(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const u = new URL(raw);
  if (!/^https?:$/.test(u.protocol)) throw new Error('外网地址必须以 http:// 或 https:// 开头');
  if (u.username || u.password) throw new Error('外网地址里不要带账号密码');
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) throw new Error('只填到域名/端口，不要带路径或参数');
  return u.origin;
}

function wanBase() {
  const b = state.cfg && state.cfg.wan && state.cfg.wan.base;
  return b ? String(b).replace(/\/+$/, '') : '';
}

/** 是否真的开启：地址、口令都要有，且 enabled 不是 false（老配置没有 enabled 字段时按开启兼容） */
function wanEnabled() {
  const w = (state.cfg && state.cfg.wan) || {};
  return !!(w.base && w.key && w.enabled !== false);
}

function wanKey() {
  return String((state.cfg && state.cfg.wan && state.cfg.wan.key) || '');
}

function newWanKey() {
  return crypto.randomBytes(6).toString('hex');
}

/** 私有/局域网主机名：localhost、*.local、私有 IPv4、IPv6 ULA/链路本地 */
function hostIsPrivate(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || h === 'nas' || h === '::1' || h.endsWith('.local') || h.endsWith('.lan')) return true;
  if (/^(10|127)\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (h.includes(':')) return /^(fe80:|fc|fd)/i.test(h);
  return false;
}

/** 客户端地址：默认只信 socket 对端，反代场景需显式 JB_TRUST_PROXY=1 才读 XFF */
function clientIp(req) {
  if (process.env.JB_TRUST_PROXY === '1') {
    const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xf) return xf.replace(/^::ffff:/i, '');
    const xr = req.headers['x-real-ip'];
    if (xr) return String(xr).trim().replace(/^::ffff:/i, '');
  }
  const a = req.socket && req.socket.remoteAddress;
  return String(a || '').replace(/^::ffff:/i, '');
}

/** 是否内网/本机地址（含 IPv6 ULA、链路本地、Tailscale CGNAT） */
function isPrivateAddr(raw) {
  const ip = String(raw || '').replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '').toLowerCase();
  if (!ip) return false;
  if (ip === '::1' || ip === 'localhost') return true;
  if (/^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true; // Tailscale / CGNAT
  if (/^fe80:/i.test(ip) || /^f[cd][0-9a-f]{2}:/i.test(ip)) return true;
  return false;
}

function wanClosedPage() {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>外网访问未开启</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d14;color:#e6e9f5;font:15px/1.7 system-ui}
div{width:min(380px,88vw);padding:26px 24px;border-radius:18px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12)}
h1{margin:0 0 10px;font-size:19px}p{margin:0;color:#9aa3bd;font-size:13px}</style>
<div><h1>外网访问未开启</h1><p>服务目前只对局域网开放。请在同一个局域网内访问，或让管理员在「设置 → 外网访问」里打开开关。</p></div>`;
}

let _publicDenyLogAt = 0;

/**
 * 公网来源门禁：外网访问关闭时，公网 IP 一律拒绝。
 * 端口仍监听局域网地址（手机/电视/音箱要用），但公网侧没有任何可用入口 ——
 * 即使有 DMZ / 端口映射，进来也会被这里挡住。
 */
function wanSourceGate(req, res, u) {
  if (wanEnabled()) return true;
  const ip = clientIp(req);
  if (!ip || isPrivateAddr(ip)) return true;
  const now = Date.now();
  if (now - _publicDenyLogAt > 60000) {
    _publicDenyLogAt = now;
    log('warn', `拒绝公网访问（外网访问未开启）：${ip} → ${u.pathname}`);
  }
  if (u.pathname.startsWith('/api/')) {
    send(res, 403, { error: '外网访问未开启，请在局域网内访问', wanClosed: true });
    return false;
  }
  res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(wanClosedPage());
  return false;
}

/** 请求是否来自外网：以 Host 为准（反代后面也能判断），Host 不可信时用来源地址兜底 */
function isWanRequest(req) {
  if (!wanEnabled()) return false;
  const raw = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  let host = raw;
  try { host = new URL('http://' + raw).hostname; } catch { /* raw 里可能没有端口 */ }
  const wanHost = (() => { try { return new URL(wanBase()).hostname; } catch { return ''; } })();
  if (wanHost && host.toLowerCase() === wanHost.toLowerCase()) return true;
  const lanHost = (() => { try { return new URL(publicBase()).hostname; } catch { return ''; } })();
  if (lanHost && host.toLowerCase() === lanHost.toLowerCase()) return false;
  const ip = clientIp(req);
  if (ip && !isPrivateAddr(ip)) return true; // 公网来源：Host 随便写也算外网，必须验口令
  return !hostIsPrivate(host);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** 外网门禁：带 ?k= 的首次访问种 Cookie 并跳到干净地址；没有有效口令就拒绝 */
function wanGate(req, res, u) {
  if (!isWanRequest(req)) return true;
  if (!wanEnabled()) return true;
  const key = wanKey();
  if (!key) return true; // 没设口令 = 不启用门禁
  if (u.pathname === '/api/health') return true; // 给反代/监控留一个探活口
  const q = u.searchParams.get('k') || '';
  const cookie = parseCookies(req.headers.cookie).jb_wan || '';
  const ok = (q && safeEqual(q, key)) || (cookie && safeEqual(cookie, key));
  if (ok) {
    if (q && !(cookie && safeEqual(cookie, key))) {
      const rest = new URLSearchParams(u.searchParams);
      rest.delete('k');
      const qs = rest.toString();
      res.writeHead(302, {
        'Set-Cookie': `jb_wan=${encodeURIComponent(key)}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly`,
        Location: u.pathname + (qs ? `?${qs}` : ''),
        'Cache-Control': 'no-store',
      });
      res.end();
      return false;
    }
    return true;
  }
  if (u.pathname.startsWith('/api/')) {
    send(res, 401, { error: '外网访问口令不对' });
    return false;
  }
  res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>需要外网访问口令</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d14;color:#e6e9f5;font:15px/1.6 system-ui}
form{width:min(360px,88vw);padding:24px;border-radius:16px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12)}
h1{margin:0 0 6px;font-size:19px}p{margin:0 0 16px;color:#9aa3bd;font-size:13px}
input{width:100%;box-sizing:border-box;height:44px;padding:0 12px;border-radius:10px;border:1px solid rgba(255,255,255,.16);background:#11141f;color:#fff;font-size:16px}
button{margin-top:12px;width:100%;height:44px;border:0;border-radius:10px;background:#5eead4;color:#06231f;font-weight:700;font-size:15px}</style>
<form method="get"><h1>小爱点歌台</h1><p>这是外网访问，需要输入访问口令。输入后进入点歌台首页；口令在「设置 → 外网访问」里查看。</p>
<input name="k" autocomplete="current-password" autofocus placeholder="外网访问口令"><button type="submit">进入</button></form>`);
  return false;
}


// ---------------------------------------------------------------- 账号与会话

function usersFile() {
  return path.join(CONFIG.dataDir, 'users.json');
}

let USERS = null;
function usersDb() {
  if (USERS) return USERS;
  try {
    const d = JSON.parse(fs.readFileSync(usersFile(), 'utf8'));
    USERS = d && typeof d === 'object' ? d : { version: 1, users: {} };
  } catch {
    USERS = { version: 1, users: {} };
  }
  if (!USERS.users || typeof USERS.users !== 'object') USERS.users = {};
  return USERS;
}

function saveUsers() {
  try {
    fs.mkdirSync(CONFIG.dataDir, { recursive: true });
    fs.writeFileSync(usersFile(), JSON.stringify(usersDb(), null, 1), 'utf8');
    return true;
  } catch (e) {
    log('warn', `账号表写入失败：${e.message}`);
    return false;
  }
}

function userOf(nickRaw) {
  const n = normNick(nickRaw);
  if (!n) return null;
  return usersDb().users[n] || null;
}

/** 注册：昵称唯一、密码 ≥6 位；密码只存 sha256(salt::pass) */
function registerUser(nickRaw, passRaw) {
  const nick = normNick(nickRaw);
  const pass = String(passRaw == null ? '' : passRaw);
  const maxLen = Math.max(4, Number(CONFIG.nickMaxLen) || 12);
  if (!nick || nick.length < 2) throw new Error('昵称至少 2 个字');
  if (nick.length > maxLen) throw new Error(`昵称最多 ${maxLen} 个字`);
  if (pass.length < 6) throw new Error('密码至少 6 位');
  if (pass.length > 64) throw new Error('密码最多 64 位');
  if (userOf(nick)) {
    const e = new Error('这个昵称已经被注册了，换一个或直接登录');
    e.taken = true;
    throw e;
  }
  const salt = crypto.randomBytes(12).toString('hex');
  const db = usersDb();
  const list = Object.values(db.users);
  // 第一个注册的账号 = 管理员；之后注册的都是普通用户（没有管理员时兜底补一个）
  const role = (!list.length || !list.some((u) => u.role === 'admin')) ? 'admin' : 'user';
  db.users[nick] = {
    salt,
    hash: hashPin(pass, salt),
    algo: 'sha256(salt::pass)',
    role,
    createdAt: Date.now(),
    lastLoginAt: 0,
    disabled: false,
  };
  saveUsers();
  return nick;
}

function userRole(nickRaw) {
  const u = userOf(nickRaw);
  return (u && u.role) || 'user';
}

function isAdminNick(nickRaw) {
  return userRole(nickRaw) === 'admin';
}

/** 老数据/异常：有账号但没有管理员时，把最早注册的那个提为管理员 */
function migrateUsers() {
  const db = usersDb();
  const list = Object.entries(db.users);
  if (!list.length) return 0;
  if (list.some(([, u]) => u.role === 'admin')) return 0;
  list.sort((a, b) => (Number(a[1].createdAt) || 0) - (Number(b[1].createdAt) || 0));
  list[0][1].role = 'admin';
  saveUsers();
  log('info', `已把最早的账号「${list[0][0]}」设为管理员`);
  return 1;
}

function verifyUser(nickRaw, passRaw) {
  const rec = userOf(nickRaw);
  if (!rec) return { ok: false, error: '账号不存在，先注册一个' };
  if (rec.disabled) return { ok: false, error: '这个账号已被管理员停用' };
  const pass = String(passRaw == null ? '' : passRaw);
  if (!pass || !safeEqual(hashPin(pass, rec.salt), rec.hash)) return { ok: false, error: '密码不对' };
  rec.lastLoginAt = Date.now();
  saveUsers();
  return { ok: true, nick: normNick(nickRaw) };
}

let _sessSecret = null;
function sessionSecret() {
  if (_sessSecret) return _sessSecret;
  const f = path.join(CONFIG.dataDir, 'session.key');
  try {
    _sessSecret = fs.readFileSync(f, 'utf8').trim();
  } catch {
    _sessSecret = '';
  }
  if (!_sessSecret || _sessSecret.length < 32) {
    _sessSecret = crypto.randomBytes(32).toString('hex');
    try {
      fs.mkdirSync(CONFIG.dataDir, { recursive: true });
      fs.writeFileSync(f, _sessSecret, { mode: 0o600 });
    } catch { /* 写不进去就只活这一次进程 */ }
  }
  return _sessSecret;
}

const SESSION_TTL = 365 * 24 * 3600 * 1000;

/** 无状态会话：nick.exp.hmac（密钥落盘，重启不掉登录） */
function signSession(nick) {
  const exp = Date.now() + SESSION_TTL;
  const payload = `${Buffer.from(nick, 'utf8').toString('base64url')}.${exp}`;
  const sig = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function readSession(req) {
  const raw = parseCookies(req.headers.cookie).jb_sess || '';
  if (!raw) return '';
  const parts = raw.split('.');
  if (parts.length !== 3) return '';
  const [b64, exp, sig] = parts;
  const payload = `${b64}.${exp}`;
  const want = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  if (!safeEqual(sig, want)) return '';
  if (!(Number(exp) > Date.now())) return '';
  let nick = '';
  try {
    nick = Buffer.from(b64, 'base64url').toString('utf8');
  } catch {
    return '';
  }
  const rec = userOf(nick);
  if (!rec || rec.disabled) return '';
  return nick;
}

function sessionCookie(req, nick) {
  const secure = /^https$/i.test(String(req.headers['x-forwarded-proto'] || ''));
  return `jb_sess=${encodeURIComponent(signSession(nick))}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${secure ? '; Secure' : ''}`;
}

function deviceCookie(req, key) {
  const secure = /^https$/i.test(String(req.headers['x-forwarded-proto'] || ''));
  return `jb_dev=${encodeURIComponent(key)}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${secure ? '; Secure' : ''}`;
}

function htmlPage(res, body, status) {
  res.writeHead(status || 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function safeNext(v) {
  const s = String(v || '/');
  return /^\/(?!\/)/.test(s) ? s : '/';
}

// ---------------------------------------------------------------- 访问鉴权

function accessKey() {
  return String((state.cfg && state.cfg.access && state.cfg.access.key) || '');
}

function authCookieHeader(req, key) {
  const secure = /^https$/i.test(String(req.headers['x-forwarded-proto'] || ''));
  return `jb_auth=${encodeURIComponent(key)}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${secure ? '; Secure' : ''}`;
}

/** Cookie 有效：本站访问口令，或外网口令（外网二维码登录后也算） */
function authCookieOk(req) {
  const c = parseCookies(req.headers.cookie);
  const key = accessKey();
  if (key && c.jb_auth && safeEqual(c.jb_auth, key)) return true;
  if (wanEnabled() && c.jb_wan && safeEqual(c.jb_wan, wanKey())) return true;
  const hp = req.headers['x-admin-pin'];
  if (hp && verifyAdminPin(hp)) return true;
  return false;
}

function escHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function loginPage(next, error, tab) {
  const n = escHtml(safeNext(next));
  const isReg = tab === 'reg';
  const action = isReg ? '/api/auth/register' : '/api/auth/login';
  const head = isReg ? '注册账号' : '登录';
  const tip = isReg
    ? '给自己起个昵称，设个密码。之后用同一昵称登录，点歌和发言都记在你名下。'
    : '用昵称和密码登录。第一次来请先注册。';
  const sw = isReg
    ? `<a href="/?tab=login&next=${encodeURIComponent(safeNext(next))}">已有账号？去登录</a>`
    : `<a href="/?tab=reg&next=${encodeURIComponent(safeNext(next))}">第一次来？注册一个</a>`;
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>小爱点歌台 · ${head}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d14;color:#e6e9f5;font:15px/1.6 system-ui}
form{width:min(360px,88vw);padding:26px 24px;border-radius:18px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12)}
h1{margin:0 0 6px;font-size:20px}p{margin:0 0 16px;color:#9aa3bd;font-size:13px}
label{display:block;margin:12px 0 6px;font-size:12px;color:#9aa3bd}
input{width:100%;box-sizing:border-box;height:44px;padding:0 12px;border-radius:10px;border:1px solid rgba(255,255,255,.16);background:#11141f;color:#fff;font-size:16px}
button{margin-top:18px;width:100%;height:44px;border:0;border-radius:10px;background:#5eead4;color:#06231f;font-weight:700;font-size:15px;cursor:pointer}
.err{margin:10px 0 0;padding:8px 10px;border-radius:8px;background:rgba(248,113,113,.12);color:#fca5a5;font-size:12px}
.alt{margin-top:14px;text-align:center;font-size:12.5px}.alt a{color:#5eead4;text-decoration:none}</style>
<form method="post" action="${action}"><input type="hidden" name="next" value="${n}">
<h1>小爱点歌台</h1><p>${escHtml(tip)}</p>
<label>昵称</label><input name="nick" autofocus maxlength="12" autocomplete="username" placeholder="昵称">
<label>密码</label><input name="pass" type="password" maxlength="64" autocomplete="${isReg ? 'new-password' : 'current-password'}" placeholder="${isReg ? '至少 6 位' : '密码'}">
${isReg ? '<label>确认密码</label><input name="pass2" type="password" maxlength="64" autocomplete="new-password" placeholder="再输一次">' : ''}
${error ? `<div class="err">${escHtml(error)}</div>` : ''}
<button type="submit">${head}</button>
<div class="alt">${sw}</div></form>`;
}

/**
 * 业务接口鉴权：独立端口必须自带鉴权（飞牛上架要求）。
 * 首次安装（还没设管理员口令）放行，否则设置向导会被锁死。
 */
function authGate(req, res, u) {
  const p = u.pathname;
  // 先读会话：后面的管理员接口也要知道是谁
  const nickNow = readSession(req);
  if (nickNow) req.jbUser = nickNow;

  if (p === '/api/health') return true;
  if (p.startsWith('/api/auth/')) return true;
  if (p.startsWith('/audio/')) return true;       // 音箱按 URL 拉流，没有 Cookie
  if (/\.(?:css|js|png|jpe?g|svg|ico|webp|apk|woff2?)$/i.test(p)) return true;

  // 设备口令（电视端）：?k=设备口令 → 种 Cookie 后跳干净地址
  const key = accessKey();
  const q = u.searchParams.get('k') || '';
  if (key && q && safeEqual(q, key)) {
    const rest = new URLSearchParams(u.searchParams);
    rest.delete('k');
    const qs = rest.toString();
    res.writeHead(302, {
      'Set-Cookie': deviceCookie(req, key),
      Location: p + (qs ? `?${qs}` : ''),
      'Cache-Control': 'no-store',
    });
    res.end();
    return false;
  }
  const cookies = parseCookies(req.headers.cookie);
  if (key && cookies.jb_dev && safeEqual(cookies.jb_dev, key)) return true;

  if (nickNow) return true;

  if (p.startsWith('/api/')) {
    send(res, 401, { error: '请先登录', needLogin: true });
    return false;
  }
  const next = p + (u.searchParams.toString() ? `?${u.searchParams.toString()}` : '');
  return htmlPage(res, loginPage(next, '', u.searchParams.get('tab') === 'reg' ? 'reg' : ''));
}

function pickLanIp() {
  const ifaces = os.networkInterfaces();
  const cands = [];
  for (const list of Object.values(ifaces)) {
    for (const i of list || []) {
      if (i.family !== 'IPv4' || i.internal) continue;
      cands.push(i.address);
    }
  }
  // 优先 192.168.x / 10.x，其次 172.16-31
  const rank = (a) => (a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1 : 2);
  cands.sort((a, b) => rank(a) - rank(b));
  return cands[0] || '127.0.0.1';
}

function persist() {
  const file = path.join(state.cfg.dataDir, 'queue.json');
  const data = {
    queue: state.queue,
    current: state.current,
    history: state.history.slice(0, 100),
    savedAt: Date.now(),
  };
  fsp.mkdir(state.cfg.dataDir, { recursive: true })
    .then(() => fsp.writeFile(file, JSON.stringify(data, null, 1)))
    .catch((e) => log('warn', `队列持久化失败：${e.message}`));
}

async function restore() {
  const file = path.join(state.cfg.dataDir, 'queue.json');
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const d = JSON.parse(raw);
    state.queue = Array.isArray(d.queue) ? d.queue : [];
    state.history = Array.isArray(d.history) ? d.history : [];
    // 重进队列的条目一律重置为待播
    for (const q of state.queue) {
      q.status = 'pending';
      q.progress = 0;
    }
    log('info', `恢复队列：${state.queue.length} 首待播`);
  } catch {
    /* 首次运行无文件 */
  }
}

let qidSeq = 0;
function newQid() {
  qidSeq += 1;
  return `q${Date.now().toString(36)}${qidSeq}`;
}

function enqueue(song, requester) {
  const item = {
    qid: newQid(),
    source: song.source,
    id: song.id,
    urlId: song.urlId || song.id,
    name: song.name,
    artist: song.artist,
    album: song.album || '',
    picId: song.picId || '',
    // ⚠️ 这个函数是**字段白名单**：漏一个字段就得多花一次搜索去重新定位。
    //    `mediaMid` 是 QQ 取链的文件名用的那串（常常 ≠ songmid），漏了就
    //    退回用 songmid 拼 `F000<mid>.mp3`，vkey 可能拿不到直链（result=104003）。
    //    `duration` 漏了则"换可播版本"没法按时长筛，也影响前端显示。
    mediaMid: song.mediaMid || song.media_mid || '',
    // 酷狗/酷我/咪咕给的是**完整封面 URL**（不是 QQ 那种 CDN mid），单独存一份
    picUrl: song.picUrl || '',
    duration: Number(song.duration) || 0,
    // 从「NAS 曲库」面板点进来的会带 key；带着它就不怕歌手/歌名对不上
    localKey: song.localKey || '',
    requester: requester || '匿名',
    status: 'pending',
    progress: 0,
    addedAt: Date.now(),
    tries: 0,
    /** 「👍 往前挪」的点赞人 clientId（凑够 queueTopNeed 个才挪一位，挪完清零） */
    tops: [],
  };
  state.queue.push(item);
  persist();
  log(
    'info',
    `点歌《${item.name}》by ${item.requester}（队列 ${state.queue.length}）${findLocal(item) ? '｜NAS 曲库已有，秒播' : ''}`
  );
  return item;
}

function removeFromQueue(qid) {
  const i = state.queue.findIndex((q) => q.qid === qid);
  if (i < 0) return false;
  state.queue.splice(i, 1);
  persist();
  return true;
}

/**
 * 队列「👍 往前挪一位」——不再是"点一下就飞到最前"，而是**凑够 queueTopNeed 个人点赞**才往前挪**一步**。
 *
 * 为什么改：一键置顶等于任何一个人都能把自己的歌顶到最前，队头会被反复插队；
 * 点赞制下一个人点不动，得真的有 3 个人想听它。
 *
 * 规则：
 *   · 一人一票，同一个人再点 = 撤票（返回 voted:false）；
 *   · 凑够票 → 和**前一位**换位置（只前进一步），然后把这首歌的票清零重新攒；
 *   · 已经在第 1 位的，票照记但不挪（`first:true`），也不清零。
 * 只影响"待播放"队列，不碰正在播的那首。
 */
function toggleQueueTop(qid, clientId) {
  const i = state.queue.findIndex((q) => q.qid === qid);
  if (i < 0) return { ok: false, status: 404, error: '队列里没有这首歌（可能已经播了/被清空了）' };
  const need = Math.max(1, Number(CONFIG.queueTopNeed) || 3);
  const item = state.queue[i];
  const tops = Array.isArray(item.tops) ? item.tops : (item.tops = []);

  const at = tops.indexOf(clientId);
  if (at >= 0) {
    tops.splice(at, 1);
    persist();
    return { ok: true, voted: false, votes: tops.length, need, moved: false, index: i, qid };
  }

  tops.push(clientId);
  let moved = false;
  let first = i === 0;
  if (tops.length >= need && !first) {
    state.queue.splice(i, 1);
    state.queue.splice(i - 1, 0, item); // 只前进一位
    item.tops = []; // 这次表决完成，重新攒
    moved = true;
    log('info', `👍《${item.name}》凑够 ${need} 个赞，往前挪到第 ${i} 位`);
  }
  persist();
  return {
    ok: true,
    voted: true,
    votes: moved ? 0 : tops.length,
    need,
    moved,
    first: first && tops.length >= need,
    index: moved ? i - 1 : i,
    qid,
  };
}

function clearQueue() {
  state.queue = [];
  state.notice = null;
  state.nextRetryAt = 0;
  persist();
}

async function skip(reason = '手动跳过') {
  if (state.current) {
    log('info', `切歌（${reason}）：${state.current.name}`);
    state.history.unshift({
      name: state.current.name,
      artist: state.current.artist,
      requester: state.current.requester,
      at: Date.now(),
      reason,
    });
    state.history = state.history.slice(0, 100);
    state.current = null;
  }
  state.playing = false;
  clearTimeout(playTimer);
  resetPlaybackObservation(); // 2026-11-12：切歌当场清全局状态，不再等 300ms 后的 startPlaying
  resetVote(); // 歌都换了，针对上一首的切歌票自然作废
  persist();
  // 立即触发下一次调度
  setTimeout(() => tick(), 300);
}

/**
 * 「停止」——和「切歌」是两回事：
 *   切歌 = 跳过这首，接着播下一首；
 *   停止 = 真的别放了：立刻停声 + 清空队列（否则调度器 2 秒后就又续上了）。
 *
 * 任何人都能按（`POST /api/stop`，不需要口令）；`/api/admin/stop` 是给脚本用的带口令入口。
 */
async function stopPlayback(reason = '有人按了停止', opts = {}) {
  const cur = state.current;
  const by = String(opts.by || '').slice(0, 24);
  if (cur) {
    state.history.unshift({
      name: cur.name,
      artist: cur.artist,
      requester: cur.requester,
      at: Date.now(),
      reason,
    });
    state.history = state.history.slice(0, 100);
  }
  const cleared = state.queue.length;
  clearTimeout(playTimer);
  state.current = null;
  state.playing = false;
  resetPlaybackObservation();
  clearQueue(); // 队列清空 → tick() 不会再把下一首推上去
  state.stopping = true;
  state.lastStop = { by, at: Date.now(), cleared };
  // 随机电台必须一起按住，否则 5 秒静默期一过它又自己接上了 ——「停止」就变成了「换一首」
  state.radioPaused = true;
  setTimeout(() => { state.stopping = false; }, 5000);

  let how = '音箱本来就没在播';
  if (ENGINE) {
    try {
      how = await ENGINE.stop();
    } catch (e) {
      how = `停声失败：${e.message}`;
    }
  }
  persist();
  log('info', `⏹ 停止播放（${reason}）：清掉队列 ${cleared} 首${cur ? `，掐断《${cur.name}》` : ''}，停声方式=${how}`);
  return { how, cleared, stopped: cur ? cur.name : '' };
}

// ---------------------------------------------------------------- 聊天室 / 在线人数
//
// 设计要点：
//   · 在线判定不看 TCP 连接，只看"心跳"（前端每 2 秒 POST /api/live 带 clientId）——
//     手机息屏、切后台、断网都会自然掉线，不需要额外处理。
//   · 昵称**全局唯一**：nick → clientId 一一对应，被别人占了就换一个。
//     同一个人改昵称会释放旧昵称。
//   · "聊天室里的人" = 在线 **且** 已设昵称的人。投票切歌的分母就是它。

const chatFile = () => path.join(CONFIG.dataDir, 'chat.json');
const nicksFile = () => path.join(CONFIG.dataDir, 'nicks.json');

function chatLimit() {
  return Math.max(20, Number(CONFIG.chatMaxMessages) || 200);
}
function onlineWindow() {
  return Math.max(5000, Number(CONFIG.onlineWindowMs) || 20000);
}

let chatSaveTimer = null;
function saveChatSoon() {
  clearTimeout(chatSaveTimer);
  chatSaveTimer = setTimeout(flushChat, 400);
}
function flushChat() {
  clearTimeout(chatSaveTimer);
  try {
    fs.mkdirSync(CONFIG.dataDir, { recursive: true });
    fs.writeFileSync(
      chatFile(),
      JSON.stringify({ version: 1, seq: state.chat.seq, msgs: state.chat.msgs.slice(-chatLimit()) }, null, 0),
      'utf8'
    );
  } catch (e) {
    log('warn', `聊天记录写入失败：${e.message}`);
  }
}

let nickSaveTimer = null;
function saveNicksSoon() {
  clearTimeout(nickSaveTimer);
  nickSaveTimer = setTimeout(flushNicks, 400);
}
function flushNicks() {
  clearTimeout(nickSaveTimer);
  try {
    fs.mkdirSync(CONFIG.dataDir, { recursive: true });
    // 落盘时顺手剔掉已过期的，别让文件无限长大
    const ttl = nickTtlMs();
    const now = Date.now();
    const nicks = {};
    for (const [nick, it] of state.nickOwner) {
      if (ttl && now - Number(it.lastSeen || 0) > ttl) continue;
      nicks[nick] = { clientId: it.clientId, lastSeen: Number(it.lastSeen) || now };
    }
    fs.writeFileSync(nicksFile(), JSON.stringify({ version: 2, nicks }, null, 0), 'utf8');
  } catch (e) {
    log('warn', `昵称表写入失败：${e.message}`);
  }
}

/** 启动时读回聊天记录与昵称占用表（重启不丢） */
async function restoreChat() {
  try {
    const d = JSON.parse(await fsp.readFile(chatFile(), 'utf8'));
    state.chat.msgs = Array.isArray(d.msgs) ? d.msgs.slice(-chatLimit()) : [];
    state.chat.seq = Number(d.seq) || (state.chat.msgs.length ? state.chat.msgs[state.chat.msgs.length - 1].id : 0);
    if (state.chat.msgs.length) log('info', `恢复聊天记录：${state.chat.msgs.length} 条`);
  } catch {
    /* 首次运行无文件 */
  }
  try {
    const d = JSON.parse(await fsp.readFile(nicksFile(), 'utf8'));
    const now = Date.now();
    let dropped = 0;
    for (const [nick, v] of Object.entries(d.nicks || {})) {
      // v1 存的是裸 clientId 字符串；v2 存 {clientId,lastSeen}
      const item =
        typeof v === 'string'
          ? { clientId: v, lastSeen: now } // 旧格式：当作"刚刚还在用"，给满一个 TTL（宁可保守，别误抢）
          : { clientId: String((v && v.clientId) || ''), lastSeen: Number(v && v.lastSeen) || now };
      if (!item.clientId) continue;
      if (nickExpired(item)) {
        dropped++;
        continue;
      }
      state.nickOwner.set(nick, item);
    }
    if (dropped) log('info', `启动时丢弃 ${dropped} 个已过期的昵称占用`);
    if (state.nickOwner.size) log('info', `恢复昵称占用：${[...state.nickOwner.keys()].join('、')}`);
  } catch {
    /* 首次运行无文件 */
  }
}

/** 追加一条消息（kind: 'msg' 用户发言 | 'sys' 系统提示） */
function pushChat(kind, opt = {}) {
  const msg = {
    id: ++state.chat.seq,
    at: Date.now(),
    kind,
    clientId: String(opt.clientId || ''),
    nick: String(opt.nick || ''),
    text: String(opt.text || '').slice(0, Math.max(20, Number(CONFIG.chatMaxLen) || 300)),
  };
  state.chat.msgs.push(msg);
  if (state.chat.msgs.length > chatLimit()) state.chat.msgs = state.chat.msgs.slice(-chatLimit());
  saveChatSoon();
  return msg;
}
/** 系统消息（点歌/切歌这类"场上发生的事"，让聊天室有上下文） */
function sysChat(text) {
  return pushChat('sys', { text });
}

/**
 * 记一次心跳。
 * 注意：**只认"服务端认过的昵称"** —— 你不能靠 heartbeat 里自己填个名字
 * 就冒充聊天室里的人（否则"投票过半"的分母就被灌水了）。
 */
function touchClient(clientId, nick, trust) {
  if (!clientId) return null;
  let c = state.clients.get(clientId);
  if (!c) {
    c = { nick: '', lastSeen: 0, joinedAt: Date.now(), account: '' };
    state.clients.set(clientId, c);
  }
  c.lastSeen = Date.now();
  if (nick && trust) {
    // 已登录账号：昵称由会话决定，不受昵称占用表影响（同一账号多设备也不打架）
    c.account = nick;
    c.nick = nick;
    return c;
  }
  if (nick && nickHolder(nick) === clientId) {
    c.nick = nick;
    touchNick(nick, clientId); // 露面即给昵称续期
  }
  return c;
}

/** 该 clientId 当前"合法持有"的昵称（没占名 / 被抢走都返回 ''） */
function validNickOf(clientId) {
  const c = state.clients.get(clientId);
  if (!c) return '';
  if (c.account) return c.account; // 登录账号：昵称固定
  if (!c.nick) return '';
  return nickHolder(c.nick) === clientId ? c.nick : '';
}

/** 在线且已设昵称的人 = "聊天室里的人"（昵称还得仍然归他） */
function onlineClients() {
  const now = Date.now();
  const win = onlineWindow();
  const out = [];
  for (const [id, c] of state.clients) {
    if (now - c.lastSeen > win) continue;
    if (!c.nick && !c.account) continue;
    if (!c.account && nickHolder(c.nick) !== id) continue;
    out.push({ clientId: id, nick: c.account || c.nick, joinedAt: c.joinedAt, lastSeen: c.lastSeen });
  }
  out.sort((a, b) => a.joinedAt - b.joinedAt);
  return out;
}
function onlineCount() {
  return onlineClients().length;
}

/** 切歌门槛：超过在线人数的一半（1 人 1 票 / 2 人 2 票 / 3 人 2 票 / 4 人 3 票） */
function voteNeed() {
  return Math.max(1, Math.floor(onlineCount() / 2) + 1);
}

/** 清掉长时间没心跳的僵尸客户端（防止 Map 无限增长） */
function gcClients() {
  const now = Date.now();
  const ttl = onlineWindow() * 12;
  for (const [id, c] of state.clients) {
    if (now - c.lastSeen > ttl) {
      state.clients.delete(id);
      state.lastChatAt.delete(id);
    }
  }
  // 昵称不在这里释放：人可能只是关了页过会儿再回来。
  // 只清内存中的在线记录；昵称归属由 nickTtlSec 单独判过期（见 dropExpiredNicks）。
  dropExpiredNicks();
}

// ---------------------------------------------------------------- 昵称占用（带 TTL）

/** 配置里的原始 TTL 秒数（规范化：非法/负数 → 0 = 永不过期） */
function nickTtlSecCfg() {
  const s = Number(CONFIG.nickTtlSec);
  return Number.isFinite(s) && s > 0 ? Math.round(s) : 0;
}

/** 昵称占用的有效期（毫秒）；0 = 永不过期 */
function nickTtlMs() {
  return nickTtlSecCfg() * 1000;
}

/** TTL 的人类可读写法（日志用） */
function nickTtlText() {
  const s = nickTtlSecCfg();
  if (!s) return '永不过期';
  return s >= 86400 ? `${Math.round(s / 86400)} 天` : `${s} 秒`;
}

/** 这条占用记录是否已过期（超过 TTL 没人用过） */
function nickExpired(item) {
  const ttl = nickTtlMs();
  if (!ttl) return false;
  return Date.now() - Number((item && item.lastSeen) || 0) > ttl;
}

/** 距离被释放还有多久（秒）；0 = 永不过期，负数 = 已过期 */
function nickExpiresInSec(nick, clientId) {
  const ttl = nickTtlMs();
  if (!ttl) return 0;
  const it = state.nickOwner.get(nick);
  if (!it) return 0;
  if (clientId && it.clientId !== clientId) return 0;
  return Math.round((Number(it.lastSeen || 0) + ttl - Date.now()) / 1000);
}

/** 当前有效（未过期）的昵称占用数 */
function activeNickCount() {
  let n = 0;
  for (const nick of state.nickOwner.keys()) if (nickHolder(nick)) n++;
  return n;
}

/**
 * 昵称当前归谁 —— `''` 表示没人占，或原主人已超过 TTL 没出现（可被认领）。
 * 所有判断归属的地方都必须走这里：直接读 Map 会拿到已经过期的占用。
 */
function nickHolder(nick) {
  const it = state.nickOwner.get(nick);
  if (!it) return '';
  if (nickExpired(it)) return '';
  return it.clientId;
}

/** 原主人露面了 → 续期（心跳/发言/点歌都会经过这里） */
function touchNick(nick, clientId) {
  const it = state.nickOwner.get(nick);
  if (!it || it.clientId !== clientId) return;
  const now = Date.now();
  it.lastSeen = now;
  // 内存里每次心跳都刷新；但没必要每 2 秒就写一次盘 —— 距上次落盘不足 10 分钟就先攒着
  if (now - Number(it.savedAt || 0) >= 600000) {
    it.savedAt = now;
    saveNicksSoon();
  }
}

/** 清掉所有已过期的占用（由 gcClients 顺手调用，避免表越涨越大） */
function dropExpiredNicks() {
  const ttl = nickTtlMs();
  if (!ttl) return 0;
  const now = Date.now();
  let n = 0;
  for (const [nick, it] of state.nickOwner) {
    if (now - Number(it.lastSeen || 0) > ttl) {
      state.nickOwner.delete(nick);
      n++;
    }
  }
  if (n) {
    log('info', `昵称占用过期回收：${n} 个（超过 ${nickTtlText()}没出现）`);
    saveNicksSoon();
  }
  return n;
}

function normNick(raw) {
  return String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
}

/**
 * 占昵称。严格唯一：别人用过（哪怕离线）就不能重复用，
 * 除非是他自己（同一 clientId 回来接着用）。
 */
function claimNick(clientId, rawNick) {
  clientId = String(clientId || '').trim();
  if (!clientId) return { ok: false, error: '缺少客户端标识（刷新页面重试）' };
  const nick = normNick(rawNick);
  if (!nick) return { ok: false, error: '昵称不能为空' };
  const max = Math.max(4, Number(CONFIG.nickMaxLen) || 12);
  if (nick.length > max) return { ok: false, error: `昵称最多 ${max} 个字` };

  // nickHolder 已处理 TTL：原主人超过期限没出现 → 视为没人占，可以被别人认领
  const owner = nickHolder(nick);
  if (owner && owner !== clientId) {
    // screenshot- 前缀的自动化客户端强制顶掉占用，避免弹窗干扰截图
    if (clientId.startsWith('screenshot-')) {
      state.nickOwner.delete(nick);
    } else {
      return { ok: false, taken: true, error: `昵称「${nick}」已经有人用了，换一个吧` };
    }
  }

  // 同一个人换昵称 → 把旧昵称释放掉，否则他会一直占着两个名字
  const c = state.clients.get(clientId);
  const old = c && c.nick;
  if (old && old !== nick && nickHolder(old) === clientId) state.nickOwner.delete(old);

  const now = Date.now();
  state.nickOwner.set(nick, { clientId, lastSeen: now, savedAt: now });
  touchClient(clientId, nick);
  saveNicksSoon();
  return { ok: true, nick };
}

/** 该昵称是否已被"别人"占用（前端输入时实时提示用） */
function nickTaken(rawNick, clientId) {
  const nick = normNick(rawNick);
  if (!nick) return false;
  const owner = nickHolder(nick);
  return !!owner && owner !== String(clientId || '');
}

// ---------------------------------------------------------------- 切歌投票

function resetVote() {
  state.vote = { qid: '', voters: new Set(), startedAt: 0 };
}

/**
 * 当前投票快照。票**只对"正在播的这一首"有效** —— 歌一换，
 * qid 对不上，旧票自动作废（不需要额外的清理定时器）。
 */
function voteSnapshot() {
  const cur = state.current;
  const qid = cur ? cur.qid : '';
  const need = voteNeed();
  const online = onlineCount();
  const active = !!qid && state.vote.qid === qid;
  const voters = active ? [...state.vote.voters] : [];
  return {
    /** 被投票的那首歌 */
    qid,
    name: cur ? cur.name : '',
    enabled: CONFIG.skipVoteEnabled !== false,
    votes: voters.length,
    need,
    online,
    passed: votePassed(voters.length, need),
    voters: voters.map((cid) => ({ clientId: cid, nick: validNickOf(cid) || '（已离开）' })),
    startedAt: active ? state.vote.startedAt : 0,
  };
}
function votePassed(votes, need) {
  return need > 0 && votes >= need;
}

/**
 * 投/撤一票。
 * 返回 { ok, mode, switched, ...voteSnapshot }：
 *   mode='direct' 直接切了（管理员 / 关闭了投票）| 'vote' 记为投票
 */
async function requestSkip(clientId, opt = {}) {
  const cur = state.current;

  // 管理员 / 关掉投票开关 → 直接切
  if (opt.force) {
    if (cur) sysChat(`⏭ ${opt.by || '管理员'} 直接切掉了《${cur.name}》`);
    await skip(opt.by ? `${opt.by} 切歌` : '手动跳过');
    resetVote();
    return { ok: true, mode: 'direct', switched: true, ...voteSnapshot() };
  }
  if (CONFIG.skipVoteEnabled === false) {
    await skip('手动跳过');
    resetVote();
    return { ok: true, mode: 'direct', switched: true, ...voteSnapshot() };
  }

  if (!cur) {
    return { ok: false, error: '现在没有在播的歌，不用切', ...voteSnapshot() };
  }
  // 聊天室里一个人都没有 → 没有"过半"可言，直接切（也兼容脚本调用）
  if (onlineCount() === 0) {
    await skip('手动跳过');
    resetVote();
    return { ok: true, mode: 'direct', switched: true, note: '聊天室里没人，直接切', ...voteSnapshot() };
  }
  if (!clientId) return { ok: false, error: '缺少客户端标识（刷新页面重试）', ...voteSnapshot() };
  // 只有"聊天室里的人"能投票（否则分母和票数都能被灌水）
  const voterNick = validNickOf(clientId);
  if (!voterNick) {
    return { ok: false, needNick: true, error: '先给自己起个昵称，才能参与切歌投票', ...voteSnapshot() };
  }

  // 歌变了 → 重新开一局
  if (state.vote.qid !== cur.qid) {
    state.vote = { qid: cur.qid, voters: new Set(), startedAt: Date.now() };
  }

  const had = state.vote.voters.has(clientId);
  if (had) state.vote.voters.delete(clientId);
  else state.vote.voters.add(clientId);

  let snap = voteSnapshot();
  log('info', `🗳 切歌投票《${cur.name}》：${had ? '撤票' : '投票'} → ${snap.votes}/${snap.need}（在线 ${snap.online}）`);
  if (!had && snap.votes === 1) {
    // 只在第一票时提醒一次，免得聊天室被投票消息刷屏
    if (snap.need > 1) sysChat(`🗳 有人想切歌了（1/${snap.need} 票），想切的点「投票切歌」`);
  }

  if (snap.passed) {
    sysChat(`⏭ 《${cur.name}》票数过半（${snap.votes}/${snap.need}），已切歌`);
    await skip('投票过半');
    resetVote();
    return { ok: true, mode: 'vote', switched: true, ...voteSnapshot() };
  }
  return { ok: true, mode: 'vote', switched: false, ...snap };
}

// ---------------------------------------------------------------- 管理员口令
// 只存 sha256(salt::pin)，不存明文；口令也绝不下发给前端。
// 优先用环境变量 JB_ADMIN_PIN（容器里配了就以它为准，页面上不给改）。

function adminFile() {
  return path.join(CONFIG.dataDir, 'admin.json');
}

function readAdminRecord() {
  try {
    const j = JSON.parse(fs.readFileSync(adminFile(), 'utf8'));
    if (j && j.salt && j.hash) return j;
  } catch {
    /* 没设置过 / 文件坏了都当"没设置" */
  }
  return null;
}

function hashPin(pin, salt) {
  return crypto.createHash('sha256').update(`${salt}::${pin}`).digest('hex');
}

/** 定长比较，避免用 === 泄漏长度/前缀信息 */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function adminSource() {
  if (CONFIG.adminPin) return 'env';
  return readAdminRecord() ? 'file' : 'none';
}

function adminConfigured() {
  return adminSource() !== 'none';
}

function verifyAdminPin(pin) {
  const p = String(pin == null ? '' : pin);
  if (!p) return false;
  if (CONFIG.adminPin) return safeEqual(p, CONFIG.adminPin);
  const rec = readAdminRecord();
  if (!rec) return false;
  return safeEqual(hashPin(p, rec.salt), rec.hash);
}

function setAdminPin(pin) {
  const salt = crypto.randomBytes(12).toString('hex');
  const rec = { salt, hash: hashPin(pin, salt), algo: 'sha256(salt::pin)', updatedAt: Date.now() };
  fs.mkdirSync(path.dirname(adminFile()), { recursive: true });
  fs.writeFileSync(adminFile(), JSON.stringify(rec, null, 1), 'utf8');
  return rec;
}

/** 管理员动作的准入检查：看登录账号的角色（首个注册的账号是管理员） */
function requireAdmin(req, res, body) {
  const nick = req.jbUser || readSession(req);
  if (!nick) {
    send(res, 401, { error: '请先登录', needLogin: true });
    return false;
  }
  req.jbUser = nick;
  if (!isAdminNick(nick)) {
    send(res, 403, { error: '需要管理员账号（第一个注册的账号）才能操作', needAdmin: true });
    return false;
  }
  return true;
}

let playTimer = null;

/** 主调度：确保"有歌在播"，否则从队列取下一首 */
async function tick() {
  // 定时关闭到点：先掐声（哪怕 tickBusy 也要抢在调度前面处理）
  if (sleepTimedOut()) {
    await fireSleepTimer();
    return;
  }
  if (state.sleepHold) return; // 已经按定时关过了：不许自动续播，等人点歌 / 点「继续播放」
  if (state.startupHold) return; // 更新/重启后等待用户操作，不自动起播
  if (state.tickBusy) return;
  if (state.probeBusy) return; // 诊断推流期间不要调度，避免互相干扰
  if (state.stopping) return;  // 管理员刚按了「停止」，这轮别急着续播
  state.tickBusy = true;
  try {
    // 1) 若当前无曲目 → 启动下一首
    if (!state.current) {
      const next = state.queue.find((q) => q.status !== 'failed');
      // 关键：这首歌 NAS 曲库里已经有 → 压根不用碰音源，
      // 重试窗口对它没有意义，直接播（这就是"缓存优先"的意义）
      const nextCached = !!next && !!findLocal(next);
      // 只在**队列里真有歌**时才可能等：队列空的时候不该陪着队列干等（随机电台要用这条）。
      const retryWait = !!next && !nextCached && state.nextRetryAt && Date.now() < state.nextRetryAt;

      if (retryWait) {
        // 队首在等音源，但队列后面可能有"NAS 里已经有"的歌 —— 别让整条队列陪着一起等
        const playable = state.queue.find((q) => q.status !== 'failed' && findLocal(q));
        if (playable && playable !== next) {
          log('info', `音源重试等待中，先播 NAS 曲库里已有的《${playable.name}》（顺序不变，只借道）`);
          await startPlaying(playable);
          return;
        }
        // 重试窗口内不要空转：否则每 2 秒就白打一次音源，还会把 tries 计数刷爆
        return;
      }

      if (next) await startPlaying(next);
      else {
        // 队列空了 → 随机电台接上（只放 NAS 里已经下载过的歌，不碰音源、不烧配额）
        const song = radioAvailable() ? pickRadioSong() : null;
        if (song) {
          log(
            'info',
            `队列空了 → 随机电台接上《${song.name}》${song.artist ? `（${song.artist}）` : ''}｜曲库 ${LIB.size} 首`
          );
          await startPlaying(makeRadioItem(song));
          return;
        }
        state.playing = false;
        resetPlaybackObservation();
      }
      return;
    }

    // 2) 有曲目在播 → 查状态判断是否结束
    // 半开 TCP 不触发 close，每次 tick 清一次僵尸长连接（否则会被当成「有活流」拦住重推）
    pruneLiveAudioStreams();
    // 重推确认按音频长连接判定，与状态接口无关，所以必须在查状态之前、每次 tick 都跑
    confirmStallRepush();
    const observedCurrent = state.current;
    let st = null;
    try {
      st = parseStatus(await ENGINE.status());
      if (state.current !== observedCurrent) return;
      // 插件每 ~5.7s 会清空一次播放器缓存回 idle/0/0；读一次备用通道把假 idle 补回来
      st = await guardIdleBlip(st, state.current);
      if (state.current !== observedCurrent) return;
      // 原始读数只作诊断留档：它含 idle 闪烁与上一首的残留值，**不发布给前端**
      state.lastRaw = {
        state: (st.raw && st.raw.state) || '',
        playing: st.playing,
        position: Math.round(st.position * 10) / 10,
        duration: Math.round(st.duration * 10) / 10,
        volume: st.volume,
        minaRecovered: !!st.minaRecovered, // 本次全零读数是否被 /mina/status 补回
        at: Date.now(),
      };
      state.engineOk = true;
      state.engineErr = '';
    } catch (e) {
      state.engineOk = false;
      state.engineErr = e.message;
      log('debug', `状态查询失败：${e.message}`);
    }

    // 状态请求期间可能已切歌或停止，旧曲目的结果不能再用于当前播放。
    if (state.current !== observedCurrent) return;
    if (st) {
      const cur = state.current;
      const measuredSec = cur.duration || 0;

      // ---- Mina 直连补丁：L17A/LX06 等型号用 player_play_music 推流时，
      // player_get_play_status 不返回 play_song_detail，position/duration 恒为 0。
      // 此时用挂钟直接注入进度，让进度条和判尾能正常工作。
      // 判据：playing=true 且 position=0 且 duration=0（不是闪一下 idle，而是一直如此）
      if (st.playing && st.position === 0 && st.duration === 0 && cur.startedAt && measuredSec > 0) {
        const elapsedSec = Math.max(0, (Date.now() - cur.startedAt) / 1000);
        st = {
          ...st,
          position: Math.min(elapsedSec, measuredSec),
          duration: measuredSec,
          _clockInferred: true, // 标记本次是推算值（排障用）
        };
      }

      const verdict = decideEnd(st, {
        obs: state.obs,
        elapsedMs: Date.now() - (cur.startedAt || Date.now()),
        measuredSec,
        minPlayMs: (CONFIG.minPlaySec || 12) * 1000,
        leadSec: CONFIG.statusLeadSec, // 判定层与展示层共用同一个挂钟余量
      });
      state.obs = verdict.obs;
      // 挂钟注入模式：设备不上报进度，直接标记 sawProgress 让平滑器展示推算值
      if (st._clockInferred && state.obs && !state.obs.sawProgress && st.position > 0) {
        state.obs.sawProgress = true;
        state.obs.progPos = st.position;
        state.obs.lastAdvanceMs = Date.now();
      }
      state.lastVerdict = {
        reason: verdict.reason,
        pos: verdict.pos,
        dur: verdict.dur,
        elapsed: Math.round(verdict.elapsedMs / 1000),
        sawProgress: verdict.obs.sawProgress,
        frozen: verdict.obs.frozenCount,
        idle: verdict.obs.idleCount,
        untrusted: !!verdict.untrusted, // 本轮读数被判定为上一首残留
        at: Date.now(),
      };

      // ---- 小爱语音「停止播放」：音箱端自己停了，不要和它抢控制权 ----
      // 外部停播和「卡顿」在状态接口上都表现为持续非 playing：若不处理，24s 后会被按卡顿
      // 重推，或等到超时兜底自动切下一首 / 随机电台接上。
      // 判据：① 本曲真播过（sawProgress，避免起播失败误判）② 连续 EXTERNAL_STOP_POLLS 轮
      //       playing=false ③ 离曲尾还远（自然播完交给 decideEnd / 超时兜底）。
      // 处理方式与页面上的「停止」一致：清队列 + 按住电台，点一首新歌即可恢复。
      const stopTotalSec = measuredSec || Number(verdict.dur) || 0;
      const stopElapsedSec = Math.max(0, (Date.now() - (cur.startedAt || Date.now())) / 1000);
      if (
        !st.playing &&
        verdict.obs.sawProgress &&
        (verdict.obs.notPlayingCount || 0) >= EXTERNAL_STOP_POLLS &&
        stopTotalSec > EXTERNAL_STOP_TAIL_SEC * 2 &&
        stopElapsedSec < stopTotalSec - EXTERNAL_STOP_TAIL_SEC
      ) {
        const rawStatus = st.raw && st.raw.status;
        log(
          'info',
          `⏹ 检测到小爱音箱被外部停止（语音「停止播放」）：《${cur.name}》连续 ${verdict.obs.notPlayingCount} 轮非播放状态（status=${rawStatus}，播到 ${Math.round(stopElapsedSec)}s / ${Math.round(stopTotalSec)}s）→ 按「停止」处理，不再重推或自动续播`
        );
        await stopPlayback('小爱音箱被语音停止', { by: '小爱语音' });
        sysChat('⏹ 小爱音箱被语音停掉了，全场静音（再点一首歌即可继续）');
        return;
      }

      // ---- 发布给前端的进度：走平滑器，避免"残留值 + idle 闪烁"把进度条拽得来回跳
      const sm = smoothDisplayStatus(st, {
        key: cur.qid || cur.name,
        disp: state.disp,
        obs: verdict.obs,
        blipHold: CONFIG.statusBlipHold,
        leadSec: CONFIG.statusLeadSec,
        // 本曲推流至今多久（挂钟校准用）；startedAt 缺失时传 null，让平滑器跳过这条规则
        elapsedMs: cur.startedAt ? Date.now() - cur.startedAt : null,
      });
      state.disp = sm.next;
      state.lastStatus = {
        playing: sm.next.playing,
        position: Math.round(sm.next.position * 10) / 10,
        duration: Math.round(sm.next.duration * 10) / 10,
        volume: sm.next.volume,
        at: sm.next.at,
        /** 本次是"沿用上一次的值"（idle 闪烁 / 预热期），前端据此不重置进度条 */
        held: sm.held,
        /** 已经采信过真实进度（前端据此把 --:-- 换成 0:00） */
        live: sm.next.live,
        rawPos: Math.round((Number(st.position) || 0) * 10) / 10, // 诊断：接口原始值
      };

      const total = measuredSec || verdict.dur;
      // 注意：插件偶尔会闪一下 idle（position=0），别让进度条跟着归零
      if (total > 0 && verdict.pos > 0) cur.progress = Math.min(100, (verdict.pos / total) * 100);

      state.statusLog.unshift({
        at: Date.now(),
        playing: st.playing,
        rawState: (st.raw && st.raw.state) || '',
        pos: verdict.pos,
        dur: verdict.dur,
        sawProgress: verdict.obs.sawProgress,
        frozen: verdict.obs.frozenCount,
        idle: verdict.obs.idleCount,
      });
      state.statusLog = state.statusLog.slice(0, 60);

      if (verdict.obs.frozenCount === 2) {
        log('warn', `进度连续 ${verdict.obs.frozenCount} 次未推进（pos=${verdict.pos} dur=${verdict.dur} raw.state=${(st.raw && st.raw.state) || '-'}）`);
      }
      /**
       * 直通推的曲目「卡在开头就不动」→ 大概率是音箱解不了这个编码，
       * 先降级转 mp3 重推一次，不要干等到超时兜底（用户会听到几十秒静音）。
       * 用 === 3 而不是 >= 3：只在第一次够格时试一次，失败就交还原有逻辑。
       */
      if (verdict.obs.frozenCount === 3 && (await tryFallbackToTranscoded(cur, verdict, total))) return;

      if (verdict.ended) {
        log('info', `判定播完 → 切歌（依据：${verdict.reason}）`);
        await skip('播放结束');
        return;
      }

      // ---- 播放停滞自愈
      if (await maybeRecoverStalled(cur, verdict, total)) return;
    }

    // 3) 时长兜底：即使状态接口不可用，也不至于卡死
    if (state.expectedEnd && Date.now() > state.expectedEnd) {
      log('warn', `曲目超时兜底切歌：${state.current.name}`);
      await skip('超时兜底');
      return;
    }

    // 4) 预热下载后续曲目
    prefetch();
  } finally {
    state.tickBusy = false;
  }
}

/**
 * 播放停滞自愈：连续读不到状态 → 主动重推一次
 * ============================================================
 * 长连接一旦断掉声音就停，而引擎对「真停了」和「读不到」都只回 idle/0/0；
 * 若不重推，只能干等超时切歌。
 *
 * 判定条件（三个同时满足才动手，避免误伤）：
 *   ① 连续 12 次（约 24 秒）全零读数  ② 已经真的播过 5 秒以上（不是起播失败）
 *   ③ 离曲尾还有 20 秒以上（结尾读不到是 L17A 的老毛病，交给正常判定）
 * 同一首歌最多重推 2 次，防止设备真离线时无限重试。
 */
const STALL_MAX_RETRIES = 2;
/**
 * 音箱「自己停了」判定：连续这么多轮读到 playing=false 且本曲真播过，就当成外部停播
 * （小爱语音「停止播放」/ 在音箱上按键暂停），而不是卡顿。按 2s 轮询约 10 秒。
 * 必须明显小于 stallIdlePolls（12 轮 = 24s，卡顿重推的阈值），否则会先被重推抢走。
 * L17A 的假 idle 只闪一跳，5 轮不会误伤。
 */
const EXTERNAL_STOP_POLLS = 5;
/** 离曲尾不到这么多秒时不算外部停播 —— 那多半是正常播完，交给 decideEnd / 超时兜底。 */
const EXTERNAL_STOP_TAIL_SEC = 10;
/** 重推后 60s 内不再重推，防止「推一次 → 状态没恢复 → 马上又推」把一首歌切成好几段。 */
const STALL_REPUSH_COOLDOWN_MS = 60000;
/** 重推发出后，给它 20s 等音箱重新来拉流；等不到就判失败，别空转一整首。 */
const STALL_CONFIRM_MS = 20000;
let lastStallSkipLogAt = 0;   // 活流拦截的日志节流
let lastBlindSkipLogAt = 0;   // 状态盲区拦截的日志节流（两条路径互不遮蔽）

// ---------------------------------------------------------------- 假 idle 复核
/**
 * /player/status 是插件的「播放器缓存」，实测每 ~5.7 秒被清空一次，回 idle/0/0。
 * 这里用宽限期兜住假 idle：拿到真实读数后 8s 内再次全零时，按挂钟把进度续上。
 */
/** 三个阈值可用 env 覆盖，便于端到端测试快跑；生产走默认值 */
function minaCfg(name, fallback) {
  const v = Number(process.env['JB_MINA_' + name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}
const minaGuard = {
  lastProbeAt: 0, lastLogAt: 0, lastGoodPos: 0, lastGoodDur: 0, lastGoodAt: 0,
  graceUntil: 0, held: 0,
};

/** 全零读数（缓存清空与真停都长这样） */
function isZeroRead(st) {
  return !!st && (Number(st.position) || 0) <= 0.5 && (Number(st.duration) || 0) <= 0.5;
}

/** 备用通道读数可信吗？三个反向约束挡住「上一首残留 / 播完后的缓存」 */
function minaSaysPlaying(m, cur, lastGoodPos) {
  if (!m || !m.playing) return false;
  const pos = Number(m.position) || 0;
  if (pos <= 0.5) return false;
  const total = Number(cur && cur.duration) || 0;
  if (total > 0 && pos > total + 3) return false;
  if (lastGoodPos > 0 && pos < lastGoodPos - 5) return false;
  return true;
}

/** 用 /mina/status 补回被清空的播放状态；该通道不返回 duration，用本地实测时长补 */
function mergeMinaRead(st, m, cur, lastGood) {
  if (!minaSaysPlaying(m, cur, lastGood && lastGood.pos)) return st;
  const g = lastGood || {};
  return {
    playing: true,
    position: Number(m.position) || 0,
    duration: Number(cur && cur.duration) || Number(g.dur) || 0,
    volume: Number(m.volume) || (st && st.volume) || 0,
    playMode: (st && st.playMode) || '',
    raw: { ...((st && st.raw) || {}), state: 'playing', minaRecovered: true },
    minaRecovered: true,
  };
}

/** 调一次备用通道（结构保留供单测依赖；直连 Mina 后本函数永远返回 null） */
async function probeMina() {
  const now = Date.now();
  if (now - minaGuard.lastProbeAt < minaCfg('PROBE_MIN_MS', 6000)) return null;
  minaGuard.lastProbeAt = now;
  return null;
}

/** 每次 tick 读到全零时检查宽限期；宽限期内按挂钟续进，避免假 idle 触发误判 */
async function guardIdleBlip(st, cur) {
  if (!isZeroRead(st)) {
    minaGuard.lastGoodPos = st.position;
    minaGuard.lastGoodAt = Date.now();
    minaGuard.graceUntil = 0; // 拿到真实读数了，宽限期结束
    if (st.duration > 0) minaGuard.lastGoodDur = st.duration;
    return st;
  }
  if (!cur || !state.playing) return st;
  const playedMs = Date.now() - (cur.startedAt || Date.now());
  // 不能拿 lastGoodPos 当「是否见过真实读数」的判据（跨曲清理后它会归零），
  // 否则起播后连续全零时永远不 probe。起播 8s 的时长约束已经够。
  if (playedMs < minaCfg('MIN_PLAY_MS', 8000)) return st;

  // 刚确认过「假 idle」→ 宽限期内不再打米家云，按挂钟把进度续上。
  // 真停最多延后一个宽限期（默认 8s），之后会重新复核，不会永远卡住。
  if (Date.now() < minaGuard.graceUntil) {
    const dt = Math.max(0, (Date.now() - minaGuard.lastGoodAt) / 1000);
    const total = Number(cur.duration) || minaGuard.lastGoodDur || 0;
    const pos = Math.min(minaGuard.lastGoodPos + dt, total || Infinity);
    if (pos > 0.5) {
      minaGuard.held += 1;
      return {
        playing: true, position: pos, duration: total || minaGuard.lastGoodDur,
        volume: st.volume, playMode: st.playMode,
        raw: { ...((st && st.raw) || {}), state: 'playing', minaHeld: true },
        minaRecovered: true,
      };
    }
  }

  // probeMina 现在永远返回 null；这里保留调用结构供单测兼容，实际不改变 st
  const m = await probeMina();
  const fixed = mergeMinaRead(st, m, cur, { pos: minaGuard.lastGoodPos, dur: minaGuard.lastGoodDur });
  return fixed;
}

/**
 * 重推结果确认：以「音箱有没有重新拉流」为准，不以引擎返回值或状态读数为准。
 * 必须每次 tick 都跑（状态接口报错时也要跑），所以独立于 maybeRecoverStalled。
 */
function confirmStallRepush() {
  const cur = state.current;
  if (!cur || !state.playing || !cur.stallPushPendingAt) return;
  const age = Date.now() - cur.stallPushPendingAt;
  const fresh = hasLiveAudioStream(cur.streamKey, cur.stallPushPendingAt, true);
  if (fresh) {
    cur.stallPushPendingAt = 0;
    state.expectedEnd = expectedEndFor(cur);
    log('info', `《${cur.name}》重推已生效（音箱重新拉流 ${Math.round(fresh.bytesSent / 1024)} KB），按整首时长重设超时兜底`);
  } else if (age > STALL_CONFIRM_MS) {
    cur.stallPushPendingAt = 0;
    cur.lastStallPushAt = 0; // 失败不占冷却，允许立刻再试（仍受 stuckRetries 上限约束）
    log('warn', `《${cur.name}》重推后 ${Math.round(age / 1000)}s 没等到音箱拉流 → 判失败，不延长超时兜底`);
  }
}

/**
 * 已推给音箱的比例（bytesSent / contentLength）。
 * 小爱音箱经常一次性把整首歌拉完就关连接（线上实录 9.5MB / 70ms，
 * res 标记 aborted=true 只是「客户端先关」，字节其实发完了），
 * 所以「没有活流」不能证明音频停了，只能用推流比例来判断。
 */
function pullDeliveredRatio(rec) {
  if (!rec) return 0;
  const total = Number(rec.contentLength) || 0;
  const sent = Number(rec.bytesSent) || 0;
  if (total <= 100000 || sent <= 0) return 0; // 128B 尾部探测不算
  return Math.min(1, sent / total);
}

/** 最近一次给这个文件推流的记录（audioLog 只留 20 条，同一首歌的连接都在里面） */
function lastAudioPullFor(file) {
  if (!file) return null;
  for (let i = audioLog.length - 1; i >= 0; i--) {
    const r = audioLog[i];
    if (r && r.file === file && pullDeliveredRatio(r) > 0) return r;
  }
  return null;
}

/**
 * 这台设备实测「直通解不了」的编码（记录形如 `m4a:aac`）。
 * ----------------------------------------------------------------
 * 用途：如果某类直通实测失败过，以后同类曲目直接转码，
 * 免得每一首都先卡 6 秒、再从头重放一次 —— 那比转码难听得多。
 * 落盘在数据目录，重启不清零。
 */
let directFailures = new Set();
function directFailureKey(ext, codec) {
  return `${String(ext || '').toLowerCase()}:${String(codec || '').toLowerCase()}`;
}
function learnedDirectFailure(ext, codec) {
  return directFailures.has(directFailureKey(ext, codec));
}
function directFailuresPath() {
  return path.join(CONFIG.dataDir, 'direct-failures.json');
}
function loadDirectFailures() {
  try {
    const raw = JSON.parse(fs.readFileSync(directFailuresPath(), 'utf8'));
    directFailures = new Set(Array.isArray(raw.items) ? raw.items : []);
  } catch {
    directFailures = new Set();   // 首次运行没有这个文件
  }
}
function rememberDirectFailure(ext, codec) {
  const k = directFailureKey(ext, codec);
  if (directFailures.has(k)) return;
  directFailures.add(k);
  try {
    fs.writeFileSync(directFailuresPath(), JSON.stringify({ items: [...directFailures] }, null, 2));
  } catch (e) {
    log('warn', `记录直通失败列表失败：${e.message}`);
  }
}

/**
 * 直通播放失败 → 自动降级转 mp3 重推一次
 * ============================================================
 * 音箱把整个文件拉完（字节 100% 送达）但播放位置一动不动 → 不是断流，是**解码不了**
 * （容器能读、编码不支持，如 m4a 里的 ALAC）。停滞自愈看到「已送达 50% 以上」不会重推，
 * 只能干等到超时兜底，所以这里主动转码重推一次。
 * 判定条件（避免误伤正常播放 / 网络卡顿）：
 *   ① 这首是**直通**推的（转码推的就没必要再转了）
 *   ② 还没降级过（单曲只降级一次）
 *   ③ 字节送达 ≥ 80%（网络卡顿是送不完，解码失败是送完了不出声）
 *   ④ 位置冻结 ≥ 2 次轮询（约 4 秒）
 * 降级后从 0 重推，`transcodeFallbackTried` 挡住二次降级，剩下的交给原有超时兜底。
 */
async function tryFallbackToTranscoded(cur, verdict, total) {
  if (!cur || !FFMPEG.ok) return false;
  const key = cur.localKey;
  if (!key) return false;                                     // 在线音源不走这条
  const src = fileIndex.get(key);
  const rec = LIB.get(key);
  if (!src) return false;
  const srcExt = String((rec && rec.ext) || cur.playedSrcExt || path.extname(src).slice(1)).toLowerCase();
  const playExt = String(cur.playedFormat || (cur.streamKey || '').split('.').pop() || '').toLowerCase();

  const pull = lastAudioPullFor(cur.streamKey);
  const delivered = pullDeliveredRatio(pull);
  // 判据统一收在模块里（可用单测覆盖各种边界，避免误伤正常播放）
  const decide = audioTranscode.shouldFallbackToTranscoded({
    stage: cur.transcodeStage || 0,
    ffmpegOk: FFMPEG.ok,
    playExt,
    frozenCount: ((verdict && verdict.obs) || {}).frozenCount,
    pos: verdict && verdict.pos,
    total: Number(total) || Number(cur.duration) || 0,
    live: hasLiveAudioStream(cur.streamKey),
    delivered,
  });
  if (!decide) return false;

  /**
   * 退到 mp3 —— 无论当前是「直通原格式」还是「已经转成 FLAC」：
   * 两者卡在开头都指向同一结论：音箱解不了这个编码，mp3 是最后的兜底。
   */
  const tr = await ensureTranscoded(key, src, srcExt, 'mp3').catch(() => null);
  if (!tr) return false;
  if (state.current !== cur || !state.playing) return false;   // 转码期间可能已切歌/停止

  cur.transcodeFallbackTried = true;
  cur.transcodeStage = 2;
  cur.playedDirect = false;
  cur.playedFormat = 'mp3';
  cur.streamKey = `${key}.mp3`;
  cur.progress = 5;
  log(
    'warn',
    `《${cur.name}》${srcExt}${playExt && playExt !== srcExt ? `→${playExt}` : ''} 卡在开头不出声（字节 ${Math.round(delivered * 100)}% 已送达，疑似音箱解不了这个编码）→ 已转 mp3 自动重推`
  );
  // 记住「这台设备解不了这个编码」，后续同类曲目直接转码，不再先卡一次
  rememberDirectFailure(srcExt, cur.playedCodec);
  if (playExt === 'flac') rememberDirectFailure('flac', 'flac');   // FLAC 也放不出来 → 以后别再用 FLAC
  try {
    if (CONFIG.forceVolume) await ENGINE.setVolume(CONFIG.volume).catch(() => {});
    await ENGINE.playUrl(audioUrl(cur.streamKey));
  } catch (e) {
    // 别再空等一整首：兜底提前到 30s，让队列继续走
    state.expectedEnd = Math.min(state.expectedEnd || Infinity, Date.now() + 30000);
    log('warn', `降级重推失败（${e.message}），超时兜底提前到 30s`);
    return false;
  }
  if (state.current !== cur) return true;
  resetPlaybackObservation();
  cur.startedAt = Date.now();
  cur._fetchAnchoredAt = 0;
  state.startedAt = cur.startedAt;
  state.playing = true;
  state.expectedEnd = expectedEndFor(cur);                     // 这次是整首 mp3，按整首时长算
  log('info', `已用 mp3 版本重推《${cur.name}》，等待音箱重新拉流`);
  return true;
}

async function maybeRecoverStalled(cur, verdict, total) {
  const obs0 = verdict.obs || {};
  if (process.env.JB_STALL_DEBUG) {
    log(
      'warn',
      `[stall debug] playing=${state.playing} hasKey=${!!(cur && cur.streamKey)} idle=${obs0.idleCount} limit=${CONFIG.stallIdlePolls} prog=${obs0.progPos} played=${cur && cur.startedAt ? Math.round((Date.now() - cur.startedAt) / 1000) : 'noStartedAt'} total=${total} curDur=${cur && cur.duration} retries=${cur && cur.stuckRetries}`
    );
  }
  if (!state.playing || !cur || !cur.streamKey) return false;
  const limit = Number(CONFIG.stallIdlePolls);
  if (!limit || limit <= 0) return false; // 0 = 关闭自愈
  const obs = verdict.obs || {};
  if ((obs.idleCount || 0) < limit) return false;

  // ① 治本：音频长连接还活着 = 只是引擎读不到状态，不是真断流。
  const live = hasLiveAudioStream(cur.streamKey);
  if (live) {
    if (Date.now() - lastStallSkipLogAt > 30000) {
      lastStallSkipLogAt = Date.now();
      log('info', `《${cur.name}》状态读取中断 ${Math.round((obs.idleCount * (CONFIG.pollIntervalMs || 2000)) / 1000)}s，但音频长连接仍在（已推 ${Math.round(live.bytesSent / 1024)} KB / ${Math.round((Date.now() - live.at) / 1000)}s）→ 不重推，等状态自恢复`);
    }
    return false;
  }

  /**
   * ② 状态盲区 ≠ 掉线：音箱把整首歌拉完就关连接，此时 /player/status 又恰好全零。
   * 只要已经给音箱推过一半以上字节，音频早已到手，关连接只是收尾 —— 绝不重推。
   */
  const pull = lastAudioPullFor(cur.streamKey);
  const delivered = pullDeliveredRatio(pull);
  if (delivered >= 0.5) {
    if (Date.now() - lastBlindSkipLogAt > 30000) {
      lastBlindSkipLogAt = Date.now();
      log('info', `《${cur.name}》状态读取中断 ${Math.round((obs.idleCount * (CONFIG.pollIntervalMs || 2000)) / 1000)}s，但本曲已推给音箱 ${Math.round(delivered * 100)}%（${Math.round(pull.bytesSent / 1024)} KB / ${Math.round(pull.contentLength / 1024)} KB）→ 判为状态盲区，不重推，等挂钟判尾`);
    }
    return false;
  }

  // ③ 重推会 resetPlaybackObservation()，之后 progPos 恒为 0；
  //    「已经推过一次」本身就是播过的证据，放行；首次起播失败仍按原门槛拦住。
  if ((obs.progPos || 0) < 5 && !cur.lastStallPushAt) return false;
  /**
   * 曲尾保护：离结束只剩 20 秒时，读不到状态是 L17A 的**常态**（A 面最后几秒常全零），
   * 交给正常结束判定，别在这时候重推。
   * ⚠️ 必须写成"剩余秒数"，不能用 `elapsed >= total - 20` —— 时长很短（或没量出来）时
   * 那个表达式会变成负数恒成立，导致永远不重推。
   */
  const dur = Number(cur.duration) || Number(total) || 0;
  const playedSec = Math.round((Date.now() - (cur.startedAt || Date.now())) / 1000);
  if (dur > 20 && dur - playedSec <= 20) return false;
  if ((cur.stuckRetries || 0) >= STALL_MAX_RETRIES) return false;
  // ④ 冷却：一次重推后至少给 60s，别让连续几次 idle 把一首歌切成好几段
  if (cur.lastStallPushAt && Date.now() - cur.lastStallPushAt < STALL_REPUSH_COOLDOWN_MS) return false;

  cur.stuckRetries = (cur.stuckRetries || 0) + 1;
  const idleSec = Math.round((obs.idleCount * (CONFIG.pollIntervalMs || 2000)) / 1000);
  log(
    'warn',
    `《${cur.name}》播放停滞 ${idleSec}s（已播到 ${Math.round(obs.progPos)}s），自动重推第 ${cur.stuckRetries} 次`
  );
  // 重推前再确认一次：这中间用户可能已经点了别的歌 / 按了停止
  if (state.current !== cur || !state.playing) return false;
  try {
    if (CONFIG.forceVolume) await ENGINE.setVolume(CONFIG.volume).catch(() => {});
    await ENGINE.playUrl(audioUrl(cur.streamKey));
  } catch (e) {
    // ⑤ 失败要回滚重试额度，否则两次失败就把额度耗光
    cur.stuckRetries = Math.max(0, cur.stuckRetries - 1);
    cur.lastStallPushAt = 0;
    // 别再空等一整首：把兜底提前到 30s，让队列能继续往下走（特例：失败后提前兜底）
    state.expectedEnd = Math.min(state.expectedEnd || Infinity, Date.now() + 30000);
    log('warn', `自动重推失败（${e.message}），回滚重试额度并把超时兜底提前到 30s`);
    return false;
  }
  if (state.current !== cur) return true; // 重推期间被切歌/停止
  resetPlaybackObservation(); // 重推是从 0 开始，旧进度与判定观测都必须清掉
  cur.startedAt = Date.now();
  cur._fetchAnchoredAt = 0;  // 重推时重新等待音箱拉取锚定
  state.startedAt = cur.startedAt;
  state.playing = true;
  cur.lastStallPushAt = cur.startedAt;
  cur.stallPushPendingAt = cur.startedAt;
  // ⑥ 不再无条件顺延整首：先只给「确认窗口」，等 confirmStallRepush() 看到音箱
  //    真的重新拉流，才按整首时长重设；重推失败就 25s 内切歌，不再空转 4~5 分钟。
  //    特例：确认窗口是临时兜底，不是「算整首时长」，所以不走 expectedEndFor()。
  state.expectedEnd = Date.now() + STALL_CONFIRM_MS + 5000;
  log('info', `已重推《${cur.name}》（从 0 重新开始），等待音箱重新拉流确认`);
  return true;
}

async function startPlaying(item) {
  item.status = 'downloading';
  item.progress = 5;
  state.current = item;
  state.queue = state.queue.filter((q) => q.qid !== item.qid);
  persist();

  try {
    const r = await downloadToCache(item, (p, bytes) => {
      item.progress = Math.round(5 + p * 60);
    });
    item.fromCache = r.fromCache;
    item.bytes = r.bytes;
    item.br = r.br;
    item.progress = 80;

    // 让音箱去拉：http://<本服务>/audio/<hash>.<ext>
    // 注意：这里刻意使用纯 ASCII 的哈希流名而不是中文文件名 ——
    // 部分音箱的 HTTP 栈对 URL 里的百分号编码处理不可靠，用哈希可彻底规避。
    /**
     * 按机型能力决定直通还是转码（CONFIG.directFormats）：
     *   flac → 直通（Sound Pro 原生支持，保无损、不耗 CPU）
     *   m4a  → 转 mp3（可能是 ALAC，部分固件解不了）
     * 直通若失败，tryFallbackToTranscoded() 会在「字节推完但进度不动」时自动降级重推。
     */
    const srcExt = (path.extname(r.file).slice(1) || 'mp3').toLowerCase();
    const libRec = LIB.get(r.key) || {};
    const srcCodec = String(libRec.codec || '').toLowerCase() || srcExt;
    const plan = audioTranscode.planPlayback(srcExt, CONFIG.directFormats, {
      codec: srcCodec,
      rejected: learnedDirectFailure(srcExt, srcCodec),
      flacRejected: learnedDirectFailure('flac', 'flac'),
    });
    let playExt = plan.playExt;
    if (plan.transcode) {
      // 无损源（ALAC/WAV）转 FLAC 保住音质，有损源才转 192k mp3
      const tr = await ensureTranscoded(r.key, r.file, srcExt, plan.target).catch(() => null);
      if (tr) {
        playExt = tr.format;
      } else if (!FFMPEG.ok) {
        log('warn', `《${item.name}》是 ${srcExt}，本机没有 ffmpeg 转不了，直接推给音箱可能无声`);
        playExt = srcExt;
      } else {
        log('warn', `《${item.name}》是 ${srcExt}，转 ${plan.target} 失败，仍直接推流（可能无声）`);
        playExt = srcExt;
      }
    }
    // 记录「这次是直通还是转码」，停滞降级要用（见 tryFallbackToTranscoded）
    item.playedDirect = !plan.transcode;
    item.playedSrcExt = srcExt;
    item.playedCodec = srcCodec;
    item.playedFormat = playExt;
    item.transcodeStage = plan.transcode ? 1 : 0;   // 0=直通 1=已转码 2=已退到 mp3
    item.transcodeFallbackTried = false;
    const ext = playExt;
    const streamName = `${r.key}.${ext}`;
    // 记住推流名：播放停滞时要靠它原样重推（不能重新算 key，否则可能换文件）
    item.streamKey = streamName;
    const url = audioUrl(streamName);
    log('info', `推流 → ${url}${r.fromCache ? '（本地缓存命中）' : ''}`);

    if (state.cfg.forceVolume) {
      try {
        await ENGINE.setVolume(state.cfg.volume);
      } catch (e) {
        log('debug', `设音量失败：${e.message}`);
      }
    }

    await ENGINE.playUrl(url);

    /**
     * ⚠️ 推流是异步的，这期间用户可能已经切歌 / 管理员按了停止（`state.current` 换了或清了）。
     * 一旦被切走 / 停止，state.current 可能是 null 或新曲，直接写会抛异常或污染新曲的观测。
     * 所以状态写入前必须确认"我还是当前这首"。
     */
    // 推流期间撞上「定时关闭」：声音已经推上去了，得补一刀停掉（调度器被按住，不会有人来管它）
    if (state.sleepHold) {
      log('warn', `《${item.name}》推流途中撞上定时关闭，补一次停声`);
      try {
        await ENGINE.stop();
      } catch (e) {
        log('debug', `补停声失败：${e.message}`);
      }
      return;
    }

    if (state.current !== item) {
      log('debug', `《${item.name}》推流完成时已被切走，忽略本次状态写入`);
      return;
    }

    item.status = 'playing';
    item.progress = 95;
    item.startedAt = Date.now();
    item._fetchAnchoredAt = 0;   // 清除锚定标记，等音箱实际拉取时重新锚定
    resetPlaybackObservation(); // 新曲目重新开始观测，上一首的进度/残留值绝不能带过来
    state.playing = true;
    state.startedAt = Date.now();
    state.runtime.playCount += 1;
    state.notice = null;      // 这一首成功了，清掉之前的限流/重试提示
    state.nextRetryAt = 0;
    // 随机电台连续失败计数归零（下一首放不出来时不至于立刻跳 2 倍退避）
    state.radioFailStreak = 0;
    state.radioHoldUntil = 0;

    // 预估时长 → 兜底结束时刻（优先用文件里量出来的真实时长）
    item.duration =
      r.duration || estimateDurationSec(r.bytes, r.br || CONFIG.br) || 0;
    const fallbackSec = item.duration || 240;
    if (!item.duration) log('warn', `《${item.name}》测不出真实时长，兜底按 ${fallbackSec}s 处理`);
    state.expectedEnd = expectedEndFor(item);
    log('info', `已推流，时长 ${item.duration ? Math.round(item.duration) + 's（实测）' : fallbackSec + 's（兜底）'}，超时宽限 ${CONFIG.overtimeGraceSec}s`);

    item.progress = 100;
    persist();
  } catch (e) {
    handleStartFailure(item, e);
  }
}

/**
 * 起播失败的处理。
 * ------------------------------------------------------------
 * 取链失败是常态（网络抖动、会员临时不可用、密集请求 503）；失败不能直接把曲目
 * 永久移除，否则就是「点一首没一首」。
 *
 * 现在：限流/网络这类"可恢复"错误 → 曲目**放回队首**，等冷却结束自动重试；
 *       只有重试到上限或明显的永久性错误（下架/无版权）才判定失败。
 */
function handleStartFailure(item, e) {
  const msg = e?.message || String(e);
  const tries = (item.tries || 0) + 1;
  const maxTries = Number(CONFIG.maxTries) || 5;

  /**
   * 下载/推流期间用户已经切走（或管理员停止）→ 这条失败**已经过期**。
   * 尤其不能往下走 `state.current = null`：那会把别人刚起播的新曲直接打掉。
   */
  if (state.current !== item) {
    log('debug', `《${item.name}》失败时已不是当前曲目，忽略：${msg}`);
    return;
  }

  state.runtime.failCount += 1;
  state.runtime.lastError = msg;
  state.current = null;
  state.playing = false;

  /**
   * 随机电台的失败是另一套逻辑：
   * 曲目来自 NAS 本地文件，"取不到"基本等于坏文件 / 被手工删了，
   * 重试一万次也一样 —— 所以**不重试、不进队列**（队列是用户点的歌，不能混进无人认领的条目），
   * 直接把这首拉黑，退避一会儿再挑下一首。否则坏文件会让调度器每 3 秒空转一轮。
   */
  if (item.radio) {
    if (item.localKey) state.radioBad.add(item.localKey);
    state.radioFailStreak += 1;
    const baseSec = Math.max(10, Number(CONFIG.radioErrorPauseSec) || 60);
    const pauseSec = baseSec * Math.min(3, state.radioFailStreak); // 连续失败翻倍，最多 3 倍
    state.radioHoldUntil = Date.now() + pauseSec * 1000;
    state.history.unshift({
      name: item.name,
      artist: item.artist,
      requester: item.requester,
      at: Date.now(),
      reason: `随机电台播放失败：${msg}`,
    });
    state.history = state.history.slice(0, 100);
    state.notice = {
      level: 'warn',
      text: `随机电台这首《${item.name}》放不出来（${msg}），${pauseSec} 秒后换一首。`,
      at: Date.now(),
    };
    log('warn', `随机电台《${item.name}》失败（已拉黑，${pauseSec}s 后再挑）：${msg}`);
    persist();
    setTimeout(() => tick().catch(() => {}), Math.min(pauseSec, 20) * 1000);
    return;
  }

  // e.permanent = 音源不支持 / 已熔断这类"再试一万次也一样"的错误，直接判死，
  // 别让它在队列里空转 5 轮还反复弹"正在自动重试"。
  const canRetry = !e?.permanent && isRetryableErr(msg) && tries < maxTries;

  if (canRetry) {
    item.tries = tries;
    item.status = 'pending';
    item.progress = 0;
    item.lastError = msg;
    item.lastErrorAt = Date.now();
    // 放回队首（原样保留点歌人，队列顺序不乱）
    if (!state.queue.some((q) => q.qid === item.qid)) state.queue.unshift(item);

    // 可恢复错误 → 稍等一下重试（GD 移除后没有"冷却周期"了，只有固定退避）
    // 退避随重试次数递增，避免网络抖动时 3 秒一次地连打 QQ。
    const waitMs = Math.max(3000, 2000 * Math.max(1, tries));
    state.nextRetryAt = Date.now() + waitMs;
    const waitSec = Math.round(waitMs / 1000);
    state.notice = {
      level: 'warn',
      text: `《${item.name}》暂时取不到音源（${msg}），${waitSec} 秒后自动重试（第 ${tries + 1}/${maxTries} 次），不用重新点。`,
      at: Date.now(),
    };
    log('warn', `《${item.name}》起播失败（第 ${tries}/${maxTries} 次）：${msg} → 放回队列，${waitSec}s 后重试`);
    persist();
    setTimeout(() => tick().catch(() => {}), waitMs + 200);
    return;
  }

  // 真的不行了：记进历史，让用户看得见
  item.status = 'failed';
  item.error = msg;
  log('error', `播放《${item.name}》最终失败（已试 ${tries} 次）：${msg}`);
  state.history.unshift({
    name: item.name,
    artist: item.artist,
    requester: item.requester,
    at: Date.now(),
    reason: `失败（试 ${tries} 次）：${msg}`,
  });
  state.history = state.history.slice(0, 100);
  state.notice = {
    level: 'err',
    text: `《${item.name}》尝试 ${tries} 次仍失败：${msg}`,
    at: Date.now(),
  };
  state.nextRetryAt = 0;
  persist();
  setTimeout(() => tick(), 1200);
}

const inflight = new Set();

/** 预下载队列中的后续曲目，减少点歌后的等待 */
function prefetch() {
  if (!state.queue.length) return;
  let n = 0;
  for (const q of state.queue) {
    if (n >= CONFIG.prefetchCount) break;
    if (q.status !== 'pending') continue;
    // 已经反复失败的先别预热（等正式起播时再走重试逻辑，别浪费重试预算）
    if ((q.tries || 0) >= (Number(CONFIG.maxTries) || 5)) continue;
    // 预热刚失败过的先歇一会儿。
    // ⚠️ 预热失败**不占用** tries（见下面 catch），所以没有这条就会每轮轮询重试一次，
    //    变成打 QQ 接口的死循环。
    if (q.prefetchFailedAt && Date.now() - q.prefetchFailedAt < PREFETCH_BACKOFF_MS) continue;
    if (inflight.has(q.qid)) {
      n++;
      continue;
    }
    inflight.add(q.qid);
    n++;
    (async () => {
      try {
        q.status = 'prefetching';
        const r = await downloadToCache(q, (p) => {
          q.progress = Math.round(p * 100);
        }, { countPlay: false });
        q.status = 'ready';
        q.ready = true;
        q.progress = 100;
        log('debug', `预热完成《${q.name}》${r.fromCache ? '(缓存)' : ''}`);
      } catch (e) {
        // 预热只是为了"快一点"，失败了不能占用正式起播的重试次数
        q.status = 'pending';
        q.lastError = e.message;
        // 记一个退避时间戳：否则每轮轮询都会重打一次音源（见上面 prefetch 里的判定）
        q.prefetchFailedAt = Date.now();
        log('debug', `预热失败《${q.name}》：${e.message}`);
      } finally {
        inflight.delete(q.qid);
      }
    })();
  }
}

let schedulerTimer = null;

function startScheduler() {
  clearInterval(schedulerTimer);
  schedulerTimer = setInterval(() => {
    tick().catch((e) => log('error', '调度异常：', e.message));
  }, CONFIG.pollIntervalMs);
  tick().catch(() => {});
}

// ---------------------------------------------------------------- 播放引擎初始化

async function initEngine() {
  ENGINE = new MinaEngine(CONFIG);

  if (!ENGINE.configured) {
    state.engineOk = false;
    state.engineErr = '未配置小米账号（config.json → engine.username / engine.password）';
    log('warn', state.engineErr);
    return false;
  }

  try {
    await ENGINE.ensureToken();
    const list = await ENGINE.devices();
    state.devices = list.map((d) => ({
      id: d.deviceID,
      name: d.name || d.alias || '',
      hardware: d.hardware || '',
      presence: d.presence || '',
    }));
    const dev = await ENGINE.ensureDevice();
    state.deviceInfo = { id: dev.deviceId, name: dev.name, hardware: dev.hardware };
    state.engineOk = true;
    state.engineErr = '';
    log('info', `播放引擎就绪（小米直连）→ 音箱：${dev.name} [${dev.hardware || '?'}]`);
    return true;
  } catch (e) {
    state.engineOk = false;
    state.engineErr = e.message;
    log('warn', `播放引擎初始化失败：${e.message}`);
    return false;
  }
}

// ---------------------------------------------------------------- HTTP

function send(res, code, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    ...headers,
  });
  res.end(data);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        // 登录/注册页是原生表单提交（application/x-www-form-urlencoded）
        if (/^[^=&\s]+=[^&]*(?:&[^=&\s]+=[^&]*)*$/.test(raw.trim())) {
          const o = {};
          for (const [k, v] of new URLSearchParams(raw)) o[k] = v;
          return resolve(o);
        }
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function serveStatic(res, filePath) {
  try {
    const publicRoot = await fsp.realpath(path.join(ROOT, 'public'));
    const actual = await fsp.realpath(filePath);
    const relative = path.relative(publicRoot, actual);
    if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) return false;
    filePath = actual;
    const st = await fsp.stat(filePath);
    if (!st.isFile()) throw new Error('not file');
    const ext = path.extname(filePath).toLowerCase();
    const stream = fs.createReadStream(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
    });
    stream.pipe(res);
    return true;
  } catch {
    return false;
  }
}

/**
 * 音频拉流日志（专门用来查"播放卡顿"）
 * ============================================================
 * 为什么需要：音箱是黑盒，卡顿时既不能登 NAS 看 docker logs，也看不到音箱在干什么。
 * 唯一能观测的就是「它向我们拉了多少、拉完没有、什么时候断开」。
 * 只留最近 40 条，随 `/api/diag` 返回（不落盘、不占内存）。
 */
const audioLog = [];
function pushAudioLog(rec) {
  audioLog.push(rec);
  if (audioLog.length > 40) audioLog.shift();
}

/**
 * 正在向音箱推流的长连接（rec → ReadStream）。
 * ------------------------------------------------------------------
 * 音箱用 HTTP 长连接按播放速率拉流；连接没关就说明音频还在流。
 * 引擎的 MIoT 状态通道会间歇性读不到设备（回 idle/0/0），这不是断流。
 * playUrl 没有断点续播，重推 = 从 0 开始，所以重推之前先看这里：
 * 只要还有活着的长连接，就绝不重推。
 */
const liveAudioStreams = new Map();

/**
 * 半开 TCP 不触发 res.on('close')，探测请求会留下「只推了 64KB 就再无写入」的僵尸连接
 * （11-09 线上实录挂了 6 条，最长 995 秒）。僵尸会被当成「有活流」，该重推时反而被拦住。
 * 所以每次查询前先按「最后一次写入时间」清一遍。
 */
function liveStreamTtlMs() {
  const envSec = Number(process.env.JB_LIVE_STREAM_TTL_SEC);
  const sec = Number.isFinite(envSec) && envSec > 0
    ? envSec
    : (Number(CONFIG.liveStreamTtlSec) || 60);
  return Math.max(5000, sec * 1000);
}

function pruneLiveAudioStreams() {
  const ttl = liveStreamTtlMs();
  const now = Date.now();
  let removed = 0;
  for (const rec of liveAudioStreams.keys()) {
    if (now - (rec.lastWriteAt || rec.at) > ttl) {
      rec.ended = true;
      liveAudioStreams.delete(rec);
      removed += 1;
    }
  }
  return removed;
}

function trackAudioStream(rec, src) {
  liveAudioStreams.set(rec, src);
  src.on('data', (chunk) => {
    // 客户端关连接后读流还会继续吐数据（pipe 被 unpiped 但没 destroy），
    // 不设这道闸，bytesSent 会一路涨到文件总长，把「服务器读完了」误报成「已经发货」。
    if (rec.ended || rec.aborted) return;
    rec.bytesSent += chunk.length;
    rec.lastWriteAt = Date.now();
  });
  src.on('error', () => liveAudioStreams.delete(rec));
  return src;
}

/** 有没有还在流的音频长连接？since>0 只认「这之后新开的」；largeOnly 过滤 128B 尾部探测。 */
function hasLiveAudioStream(file, since = 0, largeOnly = false) {
  pruneLiveAudioStreams();
  for (const rec of liveAudioStreams.keys()) {
    if (file && rec.file !== file) continue;
    if (rec.ended || rec.aborted || !(rec.bytesSent > 0)) continue;
    if (rec.at < since) continue;
    if (largeOnly && !(rec.contentLength > 100000)) continue;
    return rec;
  }
  return null;
}

/** 音频服务（支持 Range，音箱 seek 需要） */
async function serveAudio(req, res, fileName, signedParams = null) {
  let decoded;
  try { decoded = decodeURIComponent(fileName); } catch { return send(res, 400, { error: '无效路径编码' }); }
  const base = path.basename(decoded);
  if (decoded !== base || /[\\/%\x00]/.test(decoded)) return send(res, 400, { error: '无效文件名' });
  if (process.env.JB_SECURE_FILES === '1' && !AUDIO_SIGNER.verify(base, signedParams || new URL(req.url, 'http://localhost').searchParams)) {
    if (!requireAdmin(req, res, null)) return;
  }
  const t0 = Date.now();
  const rec = {
    at: t0,
    file: base,
    method: req.method,
    ua: String(req.headers['user-agent'] || '').slice(0, 48),
    range: String(req.headers.range || '').slice(0, 40),
    status: 0,
    contentLength: 0,
    ms: 0,
    closedMs: 0,
    aborted: false,
    bytesSent: 0,
    lastWriteAt: t0,
    ended: false,
  };
  pushAudioLog(rec);

  // ---- 精确计时：用音箱真正开始拉流的时刻作为进度起点 ----
  // 推流指令下发（cur.startedAt）到音箱第一次发 GET /audio/xxx 之间有 1-3 秒缓冲延迟，
  // 用拉取时刻更新 startedAt 可以把挂钟进度的误差从 2-3 秒压到 <0.5 秒。
  // 条件：非 Range 续传（非首次）、是当前曲目的文件、在推流指令后 10 秒内到达（防旧请求污染）
  (function tryAnchorStartedAt() {
    const cur = state.current;
    if (!cur || !cur.streamKey) return;
    if (base !== cur.streamKey) return;                           // 不是当前曲目
    const pushAt = cur.startedAt || 0;
    if (t0 - pushAt > 15000) return;                             // 超过 15s 视为重试/seek，不更新
    const range = req.headers.range || '';
    if (range && !/^bytes=0-/i.test(range)) return;              // 非从头开始的 Range 请求跳过
    if (cur._fetchAnchoredAt) return;                            // 已经锚定过，不重复更新
    cur._fetchAnchoredAt = t0;
    cur.startedAt = t0;
    state.startedAt = t0;
    log('debug', `进度锚定：音箱已取流《${cur.name}》，startedAt 更新为拉取时刻（延迟 ${t0 - pushAt}ms）`);
  })();
  res.on('finish', () => {
    rec.status = res.statusCode;
    rec.ms = Date.now() - t0;
  });
  res.on('close', () => {
    rec.closedMs = Date.now() - t0;
    rec.ended = true; // 先标记，后面的 data 事件不再计入 bytesSent
    const src = liveAudioStreams.get(rec);
    liveAudioStreams.delete(rec);
    if (src && typeof src.destroy === 'function') {
      try { src.destroy(); } catch {} // 客户端走了就别再把整首歌读完
    }
    if (!res.writableFinished) rec.aborted = true;
  });

  // 内置静音（「停止」的兜底音源）：现场生成，不落盘
  if (base === SILENCE_NAME) {
    const buf = silenceMp3();
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Content-Length': buf.length,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=86400',
    });
    return res.end(buf);
  }

  // 优先按哈希流名（纯 ASCII，推流用）解析；否则按真实文件名
  let full;
  const hashMatch = /^([0-9a-f]{16})\.([a-z0-9]+)$/i.exec(base);
  if (hashMatch) {
    const k = hashMatch[1];
    const wantExt = hashMatch[2].toLowerCase();
    if (fileIndex.has(k)) {
      const src = fileIndex.get(k);
      const rec = LIB.get(k);
      const srcExt = String((rec && rec.ext) || path.extname(src).slice(1)).toLowerCase();
      const hit = transcodeIndex.get(k);
      if (hit && hit.format === wantExt) {
        full = hit.path;                                   // 转码缓存命中
      } else if (wantExt === srcExt) {
        full = src;                                        // 要的就是原件（直通）
      } else {
        // 要的格式与原件不同：按需转（正常已由 startPlaying 提前转好，这里是兜底）
        const tr = await ensureTranscoded(k, src, srcExt, wantExt).catch(() => null);
        full = (tr && tr.path) || src;
      }
    } else {
      full = path.join(CONFIG.musicDir, base);
    }
  } else {
    full = path.join(CONFIG.musicDir, base);
  }

  let st;
  try {
    full = FILE_POLICY.check(full);
    if (!AUDIO_EXTS.includes(path.extname(full).toLowerCase())) return send(res, 403, { error: '仅允许音频文件' });
    st = await fsp.stat(full);
  } catch {
    return send(res, 404, { error: '音频不存在' });
  }
  const ext = path.extname(full).toLowerCase();
  const type = MIME[ext] || 'audio/mpeg';
  const range = req.headers.range;

  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end = m && m[2] ? parseInt(m[2], 10) : st.size - 1;
    if (Number.isNaN(start) || start < 0) start = 0;
    if (Number.isNaN(end) || end >= st.size) end = st.size - 1;
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Type': type,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${st.size}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=86400',
    });
    rec.contentLength = end - start + 1;
    trackAudioStream(rec, fs.createReadStream(full, { start, end })).pipe(res);
    return;
  }

  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': st.size,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=86400',
  });
  rec.contentLength = st.size;
  trackAudioStream(rec, fs.createReadStream(full)).pipe(res);
}

/**
 * 生成二维码 SVG（白底黑码 + 静默区），给 TV 端「扫码点歌」用。
 * ------------------------------------------------------------------
 * 为什么放服务端：电视端只要一张 <img src="/api/qr.svg?text=...">，
 * 不用在电视盒子的弱 GPU 上跑二维码渲染；同时文字可用 publicBase()
 * 拼出手机真正能访问的地址（不能依赖电视页面自己的 location）。
 * 结果按 text+ec 内存缓存，重复请求零成本。
 */
const qrSvgCache = new Map(); // key -> svg 字符串
function qrSvg(text, ec = 'M', quiet = 4) {
  const key = `${ec}|${quiet}|${text}`;
  const hit = qrSvgCache.get(key);
  if (hit) return hit;

  const qr = qrcode(0, ec); // typeNumber 0 = 按内容自动选版本
  qr.addData(String(text), 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  const total = n + quiet * 2;

  // 每一行把连续的暗块合并成一条 h 指令，路径比逐块 <rect> 小得多
  const parts = [];
  for (let row = 0; row < n; row++) {
    let col = 0;
    while (col < n) {
      if (!qr.isDark(row, col)) { col++; continue; }
      let run = 1;
      while (col + run < n && qr.isDark(row, col + run)) run++;
      parts.push(`M${col + quiet} ${row + quiet}h${run}v1h-${run}z`);
      col += run;
    }
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${total}" ` +
    `viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">` +
    `<rect width="${total}" height="${total}" fill="#fff"/>` +
    `<path d="${parts.join('')}" fill="#000"/></svg>`;

  // 只保留最近 32 个，防止有人刷不同 text 把内存撑大
  if (qrSvgCache.size >= 32) qrSvgCache.delete(qrSvgCache.keys().next().value);
  qrSvgCache.set(key, svg);
  return svg;
}

async function handle(req, res) {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (!wanSourceGate(req, res, u)) return;
  if (!wanGate(req, res, u)) return;
  if (!authGate(req, res, u)) return;
  if (process.env.JB_SECURE_FILES === '1' && u.pathname.startsWith('/api/diag')) {
    if (!requireAdmin(req, res, null)) return;
  }
  const p = u.pathname;

  if (req.method === 'OPTIONS') return send(res, 204, '');

  // ---- 音频
  if (p.startsWith('/audio/')) {
    const signed = /^\/audio\/(\d+)-([a-f0-9]{64})\/([^/]+)$/.exec(p);
    if (signed) return serveAudio(req, res, signed[3], new URLSearchParams({ expires: signed[1], signature: signed[2] }));
    return serveAudio(req, res, p.slice('/audio/'.length));
  }

  // ---- 封面代理（同源，避免前端跨域）
  // GD 移除后只走 QQ 自己的封面 CDN：`T002R300x300M000<album.mid>.jpg`。
  // 拿不到就 404，前端会自动退化成 🎵 占位，不影响任何功能。
  // ---- 封面：QQ CDN 或 NAS 文件内嵌的专辑图 ----
  if (p === '/api/cover') {
    const localKey = u.searchParams.get('local') || '';
    if (localKey) return serveLocalCover(res, localKey, u.searchParams.get('backfill') === '1');
    const id = u.searchParams.get('id') || '';
    if (id) {
      const qq = await fetchQqCover(id);
      if (qq) return send(res, 200, qq, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public,max-age=2592000' });
      const name = u.searchParams.get('name') || '';
      const artist = u.searchParams.get('artist') || '';
      if (name) {
        const fallback = await fetchNeteaseCover({ name, artist, key: songKey({ name, artist }) });
        if (fallback) return send(res, 200, fallback.data, { 'Content-Type': fallback.mime, 'Cache-Control': 'public,max-age=2592000' });
      }
      return send(res, 404, { error: 'no cover' });
    }
    const name = u.searchParams.get('name') || '';
    const artist = u.searchParams.get('artist') || '';
    if (name) {
      const key = songKey({ name, artist });
      const dir = coverDir();
      for (const ext of ['jpg', 'png', 'webp', 'gif']) {
        try {
          const cached = await fsp.readFile(path.join(dir, `${key}.${ext}`));
          if (cached.length) return send(res, 200, cached, { 'Content-Type': MIME['.' + ext] || 'image/jpeg', 'Cache-Control': 'public,max-age=2592000' });
        } catch { /* try next extension */ }
      }
      const cover = await fetchAutoTrackCover(name, artist);
      if (cover) return send(res, 200, cover.data, { 'Content-Type': cover.mime, 'Cache-Control': 'public,max-age=2592000' });
      return send(res, 404, { error: 'no cover' });
    }
    return send(res, 400, { error: 'missing id or name' });
  }

  // ---- 歌手头像（歌手榜用，同源代理 + 磁盘缓存）
  if (p === '/api/singer/avatar') {
    let mid = (u.searchParams.get('mid') || '').trim();
    const name = (u.searchParams.get('name') || '').trim();
    if (!mid && name) mid = await resolveSingerMid(name);
    if (!mid) return send(res, 404, { error: 'no singer' });
    const buf = await fetchSingerAvatar(mid);
    if (!buf) return send(res, 404, { error: 'no avatar' });
    return send(res, 200, buf, {
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'public,max-age=2592000',
    });
  }

  // ---- API
  // ---- 二维码（TV 端扫码点歌）
  if (p === '/api/qr.svg' && req.method === 'GET') {
    let text = (u.searchParams.get('text') || '').trim();
    const wantWan = u.searchParams.get('wan') === '1';
    const wantAccess = u.searchParams.get('access') === '1';
    if (wantWan) {
      if (!wanEnabled()) return send(res, 404, { error: '外网访问未开启' });
      text = `${wanBase()}/m?k=${wanKey()}`;
    } else if (wantAccess) {
      if (!accessKey()) return send(res, 404, { error: '访问口令未设置' });
      text = `${publicBase()}/m?k=${accessKey()}`;
    }
    if (!text) return send(res, 400, { error: 'missing text' });
    if (text.length > 512) text = text.slice(0, 512);
    const ecRaw = (u.searchParams.get('ec') || 'M').toUpperCase();
    const ec = ['L', 'M', 'Q', 'H'].includes(ecRaw) ? ecRaw : 'M';
    let svg;
    try {
      svg = qrSvg(text, ec);
    } catch (e) {
      return send(res, 400, { error: `二维码生成失败：${e.message}` });
    }
    return send(res, 200, svg, {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      // 外网二维码里带口令，换口令后不能继续吃旧缓存
      'Cache-Control': (wantWan || wantAccess) ? 'no-store' : 'public, max-age=86400',
    });
  }

  // ---- 账号：注册 / 登录 / 登出 / 我是谁
  if (p === '/api/auth/register' && req.method === 'POST') {
    const b = await readBody(req);
    const wantsHtml = /text\/html/i.test(String(req.headers.accept || ''));
    const next = safeNext(b.next);
    if (String(b.pass2 == null ? b.pass : b.pass2) !== String(b.pass || '')) {
      if (wantsHtml) return htmlPage(res, loginPage(next, '两次输入的密码不一致', 'reg'));
      return send(res, 400, { error: '两次输入的密码不一致' });
    }
    try {
      const nick = registerUser(b.nick, b.pass);
      log('info', `新账号注册：${nick}`);
      if (wantsHtml) {
        res.writeHead(302, { 'Set-Cookie': sessionCookie(req, nick), Location: next, 'Cache-Control': 'no-store' });
        return res.end();
      }
      return send(res, 200, { ok: true, nick }, { 'Set-Cookie': sessionCookie(req, nick) });
    } catch (e) {
      if (wantsHtml) return htmlPage(res, loginPage(next, e.message, 'reg'));
      return send(res, e.taken ? 409 : 400, { error: e.message, taken: !!e.taken });
    }
  }

  if (p === '/api/auth/login' && req.method === 'POST') {
    const b = await readBody(req);
    const wantsHtml = /text\/html/i.test(String(req.headers.accept || ''));
    const next = safeNext(b.next);
    const r = verifyUser(b.nick, b.pass);
    if (!r.ok) {
      if (wantsHtml) return htmlPage(res, loginPage(next, r.error, 'login'));
      return send(res, 401, { error: r.error });
    }
    log('info', `账号登录：${r.nick}`);
    if (wantsHtml) {
      res.writeHead(302, { 'Set-Cookie': sessionCookie(req, r.nick), Location: next, 'Cache-Control': 'no-store' });
      return res.end();
    }
    return send(res, 200, { ok: true, nick: r.nick }, { 'Set-Cookie': sessionCookie(req, r.nick) });
  }

  if (p === '/api/auth/logout' && req.method === 'POST') {
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'jb_sess=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly' });
  }

  if (p === '/api/me' && req.method === 'GET') {
    const nick = req.jbUser || readSession(req);
    return send(res, 200, { ok: true, loggedIn: !!nick, nick, isAdmin: !!nick && isAdminNick(nick) });
  }

  if (p === '/api/state' && req.method === 'GET') {
    return send(res, 200, queueSnapshot());
  }

  if (p === '/api/search' && (req.method === 'GET' || req.method === 'POST')) {
    const kw = (u.searchParams.get('q') || '').trim();
    if (!kw) return send(res, 400, { error: '请输入歌名或歌手' });
    const localOnly = u.searchParams.get('local') === '1';
    try {
      // 只找本地（曲库面板的搜索框用它，不打扰音源）
      if (localOnly) {
        const lib = libraryList({ q: kw, limit: Math.max(1, Math.min(200, Number(u.searchParams.get('limit')) || 100)) });
        state.runtime.searchCount += 1;
        return send(res, 200, { q: kw, count: lib.count, localOnly: true, localCount: lib.total, results: lib.items, stats: lib.stats });
      }

      const online = await search(kw, CONFIG.searchCount);
      // 本地优先：已缓存的置顶并打标，曲库里独有的（在线源搜不到/已下架）也一并列出来
      const list = decorateWithLocal(kw, online);
      state.runtime.searchCount += 1;
      // 这次实际问过哪几家（前端把"关掉的源"显示在搜索框下面，避免用户以为坏了）
      const ocfg = onlineCfg();
      const liveSrcs = ocfg.order.filter(
        (s) => ocfg.enabled[s] !== false && !isSourceDead(s) && (s !== 'qq' || qqConfigured())
      );
      const bySource = {};
      for (const x of online) bySource[x.source] = (bySource[x.source] || 0) + 1;
      return send(res, 200, {
        q: kw,
        count: list.length,
        localCount: list.filter((x) => x.cached).length,
        onlineCount: online.length,
        sources: liveSrcs,
        bySource,
        warning: !online.length
          ? `在线音源（${liveSrcs.map((s) => ONLINE_SRC[s].label).join('/')}）这次都没返回结果，已重试过；稍后再搜一次。下面只显示 NAS 曲库里的结果`
          : undefined,
        retryable: !online.length && liveSrcs.length > 0,
        results: list,
        stats: libraryStats(),
      });
    } catch (e) {
      // 音源全挂时也别让用户彻底搜不到 —— 曲库里有的先给他
      const local = libraryList({ q: kw, limit: Math.max(1, Number(CONFIG.localTopN) || 10) });
      if (local.total) {
        log('warn', `搜索「${kw}」在线失败（${e.message}），已降级为仅返回本地曲库 ${local.total} 首`);
        return send(res, 200, {
          q: kw,
          count: local.count,
          localCount: local.total,
          onlineCount: 0,
          warning: `音源暂时不可用（${e.message}），下面只显示 NAS 曲库里的结果`,
          results: local.items,
          stats: local.stats,
        });
      }
      return send(res, 502, { error: e.message });
    }
  }

  // ---- 搜索建议（点歌框边打字边给候选）
  //   GET /api/suggest?q=周杰
  //   免签名免登录，所以我们不校验 QQ 凭据；失败一律回空列表 ——
  //   建议是"锦上添花"，它挂了绝不能把用户的搜索框搞成报错。
  if (p === '/api/suggest' && req.method === 'GET') {
    const q = (u.searchParams.get('q') || '').trim();
    if (!q) return send(res, 200, { q: '', items: [] });
    try {
      const items = await qqSuggest(q);
      return send(res, 200, { q, count: items.length, items });
    } catch (e) {
      log('debug', `搜索建议失败（${e.message}）`);
      return send(res, 200, { q, count: 0, items: [], warning: e.message });
    }
  }

  // ---- 歌手热歌（按歌手听）
  //   GET /api/singer/songs?mid=<歌手mid>&n=10
  //   mid 来自搜索结果里的 `singerMid`，或搜索建议里的 singer 项
  if (p === '/api/singer/songs' && (req.method === 'GET' || req.method === 'POST')) {
    const b = req.method === 'POST' ? await readBody(req) : {};
    const pick = (k) => (b[k] != null && b[k] !== '' ? b[k] : u.searchParams.get(k));
    let mid = String(pick('mid') || '').trim();
    // 只给名字也能查（打榜卡片点头像那条路可能还没有 mid）：服务端反查一次
    if (!mid) {
      const nm = String(pick('name') || '').trim();
      if (nm) mid = (await resolveSingerMid(primarySinger(nm))) || '';
    }
    if (!mid) return send(res, 400, { error: '没查到这位歌手的 mid，换个写法搜一下' });
    if (!qqConfigured()) {
      return send(res, 503, { error: '还没配 QQ 音乐账号（点 🔒 → 🎵 QQ 会员音源，填 qm_keyst 和 QQ 号）' });
    }
    try {
      const songs = await qqSingerSongs(mid, pick('n'));
      // 标出"NAS 里已经有"的：点下去秒播、不占音源额度
      return send(res, 200, {
        ok: true,
        mid,
        name: String(pick('name') || ''),
        count: songs.length,
        songs: songs.map((x) => ({ ...x, cached: !!findLocal(x) })),
      });
    } catch (e) {
      return send(res, 502, { error: `歌手热歌拉取失败：${e.message}` });
    }
  }


  // ---- NAS 曲库：列表 / 重扫 / 删除 / 单曲直链
  if (p === '/api/library' && req.method === 'GET') {
    const q = (u.searchParams.get('q') || '').trim();
    const limit = Math.max(1, Math.min(500, Number(u.searchParams.get('limit')) || 200));
    const offset = Math.max(0, Number(u.searchParams.get('offset')) || 0);
    const sort = (u.searchParams.get('sort') || 'recent').trim().toLowerCase();
    return send(res, 200, libraryList({ q, limit, offset, sort }));
  }

  if (p === '/api/library/rescan' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    // 先在应用设置里新授权的目录，这里就能生效，不必重启应用
    await refreshAuthorizedDirs({ quiet: false });
    const n = await scanLocalLibrary();
    return send(res, 200, { ok: true, count: n, stats: libraryStats() });
  }

  // 读取当前曲库目录配置（同时刷新一次授权目录，把最新授权带回去）
  if (p === '/api/library/dirs' && req.method === 'GET') {
    if (!requireAdmin(req, res, null)) return;
    await refreshAuthorizedDirs();
    // 配置里存在、但当前用不了的目录（外接盘没插 / 被取消授权）：把原因直接带给管理员
    const dirWarnings = [];
    const probe = (d, label) => {
      try { FILE_POLICY.check(d, { directory: true }); }
      catch (e) { dirWarnings.push(`${label}不可用：${d}（${e.message}）`); }
    };
    if (CONFIG.musicDir) probe(CONFIG.musicDir, '下载目录');
    for (const d of CONFIG.extraMusicDirs || []) probe(d, '曲库目录');
    return send(res, 200, {
      musicDir: CONFIG.musicDir,
      extraMusicDirs: CONFIG.extraMusicDirs || [],
      dirWarnings,
      // 当前应用已获授权的全部目录，前端直接列出来给管理员点选。
      // 过滤掉应用自己的数据目录（如 mp3cache）：它也在策略里，但不是音乐目录，列出来纯属干扰
      authorized: ((FILE_POLICY && FILE_POLICY.allowed) || []).filter((d) => {
        const own = CONFIG.dataDir ? path.resolve(String(CONFIG.dataDir)) : '';
        const cur = path.resolve(String(d));
        return !(own && (cur === own || cur.startsWith(own + path.sep)));
      }),
      // 查询授权目录失败时把原因带回去，别再静默失败
      authorizedError: lastAuthRefresh.error || '',
      // 飞牛给了授权、但本机建策略时被跳过的目录（盘没挂上 / 不在 /volN 下）
      skipped: lastAuthSkips || [],
      authorizedAt: lastAuthRefresh.at || 0,
      // 系统启动应用时注入的授权路径（空 = 应用启动后还没重新加载过）
      envAuthorized: process.env.TRIM_DATA_ACCESSIBLE_PATHS || '',
    });
  }

  // 更新曲库目录配置（musicDir = 下载目录，extraMusicDirs = 额外扫描目录）
  if (p === '/api/library/dirs' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;

    // musicDir：可选，不传则保持不变
    let newMusicDir = CONFIG.musicDir;
    if (b.musicDir !== undefined) {
      const d = String(b.musicDir).trim();
      if (!d) return send(res, 400, { error: '下载目录不能为空' });
      if (!path.isAbsolute(d)) return send(res, 400, { error: `下载目录必须是绝对路径：${d}` });
      newMusicDir = resolveDir(d);
    }

    const dirs = (Array.isArray(b.extraMusicDirs) ? b.extraMusicDirs : [])
      .map((d) => String(d).trim()).filter(Boolean);
    // 路径安全：必须是绝对路径，不允许路径穿越
    for (const d of dirs) {
      if (!path.isAbsolute(d)) return send(res, 400, { error: `路径必须是绝对路径：${d}` });
    }

    // 保存前先刷新授权：刚在应用设置里授权的目录，这一次保存就能过
    await refreshAuthorizedDirs();
    const checkAll = () => {
      const dir = FILE_POLICY.check(newMusicDir, { directory: true });
      const extra = dirs.map((d) => FILE_POLICY.check(d, { directory: true }));
      return { dir, extra };
    };
    let checked;
    try {
      checked = checkAll();
    } catch (firstErr) {
      // 飞牛的「可访问目录」授权有时是异步生效的（尤其外接存储刚插上）：
      // 隔一会儿再问一次系统，别让用户以为是自己点错了
      await sleep(800);
      await refreshAuthorizedDirs();
      try {
        checked = checkAll();
      } catch (e) {
        // 目录本身存在、也能访问 → 不是"没授权"，而是系统还没把授权同步给本应用。
        // 注意：不要断言"必须重启"——普通目录在每次保存时都会重新查一次授权，通常直接生效；
        // 只有刚插上的外接盘 / 刚点的授权，网关那边可能还没落库，等一会儿或重启一次应用才会同步。
        let existsAndReadable = false;
        const probe = (p) => {
          try {
            const st = fs.statSync(p);
            fs.accessSync(p, fs.constants.R_OK);
            return st.isDirectory();
          } catch { return false; }
        };
        existsAndReadable = probe(newMusicDir) || dirs.some((d) => probe(d));
        // 飞牛给了这个授权，但我们建策略时把它跳过了？把跳过原因直接摊给用户（盘没挂上 / 路径不在 /volN 下）
        const skippedReason = (target) => {
          const t = path.resolve(String(target));
          const hit = (lastAuthSkips || []).find((sk) => {
            const r = path.resolve(String(sk.root));
            return t === r || t.startsWith(r + path.sep);
          });
          return hit ? hit.error : '';
        };
        const skipWhy = skippedReason(newMusicDir) || dirs.map(skippedReason).find(Boolean) || '';
        // 面向用户只说一句人话；真正的原因（ENOENT / 不在卷内）留给 skippedReason 字段和日志
        const hint = existsAndReadable || skipWhy
          ? '请确认磁盘已插好、目录已在「应用中心 → 设置 → 可访问文件」中授权，然后重启一次本应用再试。'
          : '请先到「应用中心 → 设置 → 可访问文件」把该目录授权给本应用，再回来保存。';
        return send(res, 403, {
          error: '目录未获授权或暂不可用：' + hint,
          needRestart: !!skipWhy || existsAndReadable,
          skippedReason: skipWhy,
        });
      }
    }
    newMusicDir = checked.dir;
    for (let i = 0; i < dirs.length; i++) dirs[i] = checked.extra[i];
    CONFIG.musicDir = newMusicDir;
    CONFIG.extraMusicDirs = dirs.map(resolveDir)
      .filter((d, i, a) => d && a.indexOf(d) === i && d !== CONFIG.musicDir);

    // 确保下载目录存在
    await fsp.mkdir(CONFIG.musicDir, { recursive: true }).catch(() => {});

    // 持久化写入 config.json
    try {
      let raw = {};
      if (fs.existsSync(CFG_FILE)) raw = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
      raw.musicDir = CONFIG.musicDir;
      raw.extraMusicDirs = CONFIG.extraMusicDirs;
      fs.writeFileSync(CFG_FILE, JSON.stringify(raw, null, 2), 'utf8');
    } catch (e) {
      log('warn', `写入 config.json 失败：${e.message}`);
      return send(res, 500, { error: '配置保存失败：' + e.message });
    }
    state.cfg = CONFIG;
    // 触发重扫
    const n = await scanLocalLibrary();
    return send(res, 200, { ok: true, count: n, stats: libraryStats() });
  }

  if (p === '/api/library/covers/status' && req.method === 'GET') {
    return send(res, 200, coverFillStatus());
  }

  // 批量补封面：一次把整库的 album.mid 和图片都缓存下来（体量大，必须后台跑）
  if (p === '/api/library/covers/backfill' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    return send(
      res,
      200,
      runCoverFill({ limit: Number(b.limit) || 0, gapMs: Number(b.gapMs) || 2500, force: !!b.force })
    );
  }

  if (p === '/api/library/covers/stop' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    coverFill.stopFlag = true;
    return send(res, 200, { ...coverFillStatus(), stopping: coverFill.running });
  }

  if (p === '/api/library/delete' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    const key = String(b.key || '').trim();
    if (!key) return send(res, 400, { error: '缺少 key' });
    const r = await deleteLocal(key);
    return send(res, r.ok ? 200 : 400, { ...r, stats: libraryStats() });
  }

  if (p === '/api/enqueue' && req.method === 'POST') {
    const b = await readBody(req);
    const song = b.song || b;
    if (!song || !song.name) return send(res, 400, { error: '缺少歌曲信息' });
    if (!state.engineOk) {
      const ok = await initEngine();
      if (!ok) return send(res, 503, { error: `播放未就绪：${state.engineErr}` });
    }
    const item = enqueue(song, req.jbUser || b.requester);
    state.startupHold = false;
    // 有人主动点歌 → 撤掉管理员「停止」之后的静默期（新点歌优先，别让它干等）
    state.stopping = false;
    // 有真人点歌 = 「停止」的意图已经过去了；播完这一轮随机电台可以继续兜底
    state.radioPaused = false;
    // 上一次「定时关闭」按住的调度器也一起松开 —— 人都来点歌了，当然是要听
    if (state.sleepHold) clearSleepHold(`有人点歌：${item.requester || '匿名'}`);
    const cached = !!findLocal(item);
    // GD 移除后不再有"音源冷却"这回事：点了就立刻调度。
    // 取不到链会走 startPlaying 的可恢复重试（退避 + 放回队首），不用在这里预判。
    prefetch();
    setTimeout(() => tick(), 50);
    // 聊天室里播报一句，让大家知道谁点了什么（也让聊天室有"场上的上下文"）
    sysChat(`${item.requester} 点了一首《${item.name}》`);
    return send(res, 200, {
      ok: true,
      item: { qid: item.qid, name: item.name, artist: item.artist, cached },
      queueLength: state.queue.length,
      cached,
      cooldownLeftSec: 0, // @deprecated 恒为 0（GD 冷却机制已删除），保留字段兼容旧前端
    });
  }

  // ---- 切歌：默认要「超过聊天室在线人数一半」的票；管理员（带对的口令）可直接切
  if ((p === '/api/skip' || p === '/api/vote/skip') && req.method === 'POST') {
    const b = await readBody(req);
    const clientId = String(b.clientId || '').trim();
    const nick = req.jbUser || validNickOf(clientId);
    if (clientId) touchClient(clientId, nick, !!req.jbUser);
    // 管理员解锁后点切歌 = 立即切（和「停止」一样属于管理权限）
    const isAdmin = adminConfigured() && verifyAdminPin(b.pin);
    const r = await requestSkip(clientId, {
      force: isAdmin,
      by: isAdmin ? (nick ? `管理员 ${nick}` : '管理员') : '',
    });
    return send(res, r.ok ? 200 : 400, r);
  }

  // ---- 聊天室：心跳 + 拉增量（一次请求同时完成"我在线"和"给我新消息"）
  if (p === '/api/live' && (req.method === 'POST' || req.method === 'GET')) {
    const b = req.method === 'POST' ? await readBody(req) : {};
    const clientId = String(b.clientId || u.searchParams.get('clientId') || '').trim();
    const sessNick = req.jbUser || '';
    const nick = sessNick || normNick(b.nick || u.searchParams.get('nick'));
    const rawSince = b.since != null ? b.since : u.searchParams.get('since');
    const since = Number(rawSince) || 0;
    if (clientId) touchClient(clientId, nick, !!sessNick);
    // screenshot- 前缀的 clientId 用于自动化截图/演示，自动 claim 昵称，跳过弹窗
    if (clientId && nick && clientId.startsWith('screenshot-')) {
      const holder = nickHolder(nick);
      if (!holder || holder === clientId) claimNick(clientId, nick);
    }
    gcClients();

    const limit = Math.max(1, Math.min(200, Number(b.limit) || 120));
    const msgs = since > 0
      ? state.chat.msgs.filter((m) => m.id > since).slice(-limit)
      : state.chat.msgs.slice(-Math.min(limit, 50));

    const me = clientId ? state.clients.get(clientId) : null;
    const mineNick = !!(me && (me.account || (me.nick && nickHolder(me.nick) === clientId)));
    return send(res, 200, {
      ok: true,
      serverTime: Date.now(),
      seq: state.chat.seq,
      msgs,
      online: onlineCount(),
      need: voteNeed(),
      vote: voteSnapshot(),
      users: onlineClients().map((x) => ({ clientId: x.clientId, nick: x.nick, isMe: x.clientId === clientId })),
      me: me ? { clientId, nick: me.nick || '', nickOk: mineNick } : null,
      /** 前端据此决定要不要弹"先设昵称"的门（含"昵称被别人抢了"的情况） */
      needNick: !mineNick,
      windowMs: onlineWindow(),
    });
  }

  // 只读拉消息（不带副作用，调试/兜底用）
  if (p === '/api/chat' && req.method === 'GET') {
    const since = Number(u.searchParams.get('since')) || 0;
    const limit = Math.max(1, Math.min(200, Number(u.searchParams.get('limit')) || 100));
    const msgs = since > 0 ? state.chat.msgs.filter((m) => m.id > since).slice(-limit) : state.chat.msgs.slice(-limit);
    return send(res, 200, { ok: true, seq: state.chat.seq, msgs, online: onlineCount(), need: voteNeed() });
  }

  // 发言
  if (p === '/api/chat/send' && req.method === 'POST') {
    const b = await readBody(req);
    const clientId = String(b.clientId || '').trim();
    const text = String(b.text || '').trim();
    if (!clientId) return send(res, 400, { error: '缺少客户端标识（刷新页面重试）' });
    const myNick = req.jbUser || validNickOf(clientId);
    if (!myNick) return send(res, 403, { error: '请先登录再发言', needNick: true, needLogin: true });
    if (!text) return send(res, 400, { error: '说点什么吧' });
    const maxLen = Math.max(20, Number(CONFIG.chatMaxLen) || 300);
    if (text.length > maxLen) return send(res, 400, { error: `一条最多 ${maxLen} 个字` });
    const gap = Math.max(0, Number(CONFIG.chatMinGapMs) || 600);
    const last = state.lastChatAt.get(clientId) || 0;
    if (gap && Date.now() - last < gap) return send(res, 429, { error: '说得太快了，喘口气再发' });
    state.lastChatAt.set(clientId, Date.now());
    touchClient(clientId, myNick, !!req.jbUser);
    const msg = pushChat('msg', { clientId, nick: myNick, text });
    return send(res, 200, { ok: true, msg, seq: state.chat.seq });
  }

  // ---- 昵称：占用 / 查重（唯一性由服务端裁定，前端只是提示）
  if (p === '/api/nick/claim' && req.method === 'POST') {
    const b = await readBody(req);
    const clientId = String(b.clientId || '').trim();
    // 昵称现在由账号决定，不再接受"自助登记"
    if (!req.jbUser) return send(res, 401, { error: '请先登录', needLogin: true });
    const me = touchClient(clientId, req.jbUser, true);
    return send(res, 200, {
      ok: true,
      nick: req.jbUser,
      online: onlineCount(),
      need: voteNeed(),
      users: onlineClients().map((x) => ({ clientId: x.clientId, nick: x.nick, isMe: x.clientId === clientId })),
      me: me ? { clientId, nick: req.jbUser, nickOk: true } : null,
    });
  }

  if (p === '/api/nick/check' && req.method === 'GET') {
    const nick = normNick(u.searchParams.get('nick'));
    const clientId = u.searchParams.get('clientId') || '';
    const taken = !!userOf(nick) || nickTaken(nick, clientId);
    return send(res, 200, {
      nick,
      valid: !!nick && nick.length <= Math.max(4, Number(CONFIG.nickMaxLen) || 12),
      maxLen: Math.max(4, Number(CONFIG.nickMaxLen) || 12),
      taken,
      /** 被别人占着的话：还有多少秒自动释放（0 = 永不过期） */
      releasesInSec: taken ? Math.max(0, nickExpiresInSec(nick, '')) : 0,
      /** 占用有效期（秒，0 = 永不过期）—— 前端文案用 */
      ttlSec: nickTtlSecCfg(),
    });
  }

  // ---- 管理员：口令状态 / 设置 / 停止播放（停止必须管理员）
  /**
   * 定时关闭（睡眠定时器）。**故意不要求管理员口令** —— 睡前谁都能顺手设一下。
   * body：
   *   { minutes: 30 }                 → 30 分钟后关
   *   { at: '23:30', repeat: false }  → 到点关（今天已过就顺延到明天）
   *   { at: '23:30', repeat: true }   → 每天都关
   *   { ats: ['12:00','18:00'], repeat: true } → 每天关两次（多时段，最多 4 个；自动挑最近的一个）
   *   { cancel: true }                → 取消定时
   *   { resume: true }                → 已经关过了，接着放（队列里还有歌就续上）
   *   {}                              → 只查询
   */
  if (p === '/api/sleep' && (req.method === 'POST' || req.method === 'GET')) {
    if (req.method === 'GET') return send(res, 200, { ok: true, sleep: sleepSnapshot() });
    const b = await readBody(req);
    if (b.resume) {
      const resumed = clearSleepHold('手动继续播放');
      return send(res, 200, { ok: true, resumed, sleep: sleepSnapshot() });
    }
    try {
      const r = await setSleepTimer({
        minutes: b.minutes,
        at: b.at,
        ats: b.ats,
        repeat: b.repeat,
        by: b.by || b.requester,
        cancel: !!b.cancel,
      });
      return send(res, 200, { ok: true, ...r });
    } catch (e) {
      return send(res, 400, { error: e.message, sleep: sleepSnapshot() });
    }
  }

  if (p === '/api/admin/status' && req.method === 'GET') {
    const nick = req.jbUser || '';
    return send(res, 200, { authMode: 'account', configured: true, isAdmin: !!nick && isAdminNick(nick), nick });
  }

  // 旧版「设置管理员口令」已废弃：管理权限随账号（首个注册的账号为管理员）
  if (p === '/api/admin/setup' && req.method === 'POST') {
    return send(res, 410, { error: '管理权限由账号决定：第一个注册的账号是管理员，无需再设管理员口令' });
  }

  if (p === '/api/admin/stop' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    const r = await stopPlayback(b.reason ? `管理员停止（${b.reason}）` : '管理员停止', { by: '管理员' });
    return send(res, 200, { ok: true, ...r });
  }

  // 旧前端「解锁管理员」用的校验接口：现在直接看账号角色
  if (p === '/api/admin/verify' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    return send(res, 200, { ok: true, isAdmin: true, nick: req.jbUser });
  }

  /**
   * 管理员：用户管理。
   * body { pin, action } —— 缺省 = 列出全部账号
   *   action: delete | disable | enable | reset
   *   reset 会返回一个临时密码（只显示这一次）
   */
  if (p === '/api/admin/users' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    const db = usersDb();
    const nick = normNick(b.nick);
    const u = nick ? db.users[nick] : null;
    if (b.action && b.action !== 'list') {
      if (!u) return send(res, 404, { error: '账号不存在' });
      if (b.action === 'delete') {
        delete db.users[nick];
        saveUsers();
        log('info', `管理员删除了账号：${nick}`);
        return send(res, 200, { ok: true, nick });
      }
      if (b.action === 'disable' || b.action === 'enable') {
        u.disabled = b.action === 'disable';
        saveUsers();
        log('info', `管理员${u.disabled ? '停用' : '启用'}了账号：${nick}`);
        return send(res, 200, { ok: true, nick, disabled: u.disabled });
      }
      if (b.action === 'reset') {
        const pass = crypto.randomBytes(4).toString('hex');
        const salt = crypto.randomBytes(12).toString('hex');
        u.salt = salt;
        u.hash = hashPin(pass, salt);
        saveUsers();
        log('info', `管理员重置了账号密码：${nick}`);
        return send(res, 200, { ok: true, nick, password: pass });
      }
      return send(res, 400, { error: '不认识的操作' });
    }
    const list = Object.entries(db.users).map(([n, it]) => ({
      nick: n,
      createdAt: Number(it.createdAt) || 0,
      lastLoginAt: Number(it.lastLoginAt) || 0,
      disabled: !!it.disabled,
    }));
    list.sort((a2, b2) => b2.lastLoginAt - a2.lastLoginAt);
    return send(res, 200, { ok: true, users: list, count: list.length });
  }

  /**
   * 管理员：访客访问口令。
   * body { pin, rotate? } —— rotate 换一个（旧二维码/登录态失效）
   */
  if (p === '/api/admin/access' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    if (b.rotate) {
      const key = newWanKey();
      await saveRuntimeConfig({ access: { key } });
      state.cfg.access = { key };
      log('info', '访客访问口令已更换');
    }
    return send(res, 200, { ok: true, key: accessKey() }, { 'Set-Cookie': authCookieHeader(req, accessKey()) });
  }

  /**
   * 管理员：外网访问地址与口令。
   * body { pin, base?, rotate?, disable? }
   *   base    —— 外网地址（只填 scheme://host[:port]，空字符串=停用但记住地址）
   *   rotate  —— 换一个访问口令（二维码会失效，需重新扫码）
   *   disable —— 停用外网访问（保留地址，方便下次打开）
   * 不带动作参数 = 查询当前地址与口令。
   */
  if (p === '/api/admin/wan' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    try {
      let w = { ...((state.cfg && state.cfg.wan) || {}) };
      if (b.disable) {
        w = { enabled: false, base: w.base || '', key: '', riskAck: !!w.riskAck };
        await saveWanCfg(w);
        log('info', '外网访问已停用（地址保留）');
      } else if (b.rotate) {
        if (!wanEnabled()) return send(res, 400, { error: '先填写并开启外网访问' });
        w = { enabled: true, base: w.base, key: newWanKey(), riskAck: true };
        await saveWanCfg(w);
        log('info', '外网访问口令已更换');
      } else if (typeof b.base === 'string') {
        const base = normalizeWanBase(b.base);
        if (base && !w.riskAck && !b.ackRisk) {
          return send(res, 400, { error: '请先确认安全风险', needRiskAck: true });
        }
        w = base
          ? { enabled: true, base, key: w.key || newWanKey(), riskAck: true }
          : { enabled: false, base: w.base || '', key: '', riskAck: !!w.riskAck };
        await saveWanCfg(w);
        log('info', base ? `外网访问已开启：${base}` : '外网访问已停用（地址保留）');
      }
      state.cfg.wan = w;
      syncIpv6Listener();
      const enabled = wanEnabled();
      return send(res, 200, {
        ok: true,
        enabled,
        base: w.base || '',
        key: enabled ? w.key : '',
        riskAck: !!w.riskAck,
        url: enabled ? `${w.base}/` : '',
        mobileUrl: enabled ? `${w.base}/m` : '',
      });
    } catch (e) {
      return send(res, 400, { error: e.message || '外网地址不合法' });
    }
  }

  /**
   * 管理员：随机电台开关。
   * body { pin, on?: boolean, clearBad?: boolean, skip?: boolean }
   *   on       —— 开/关（写 runtime-config，重启不丢）
   *   clearBad —— 把"起播失败的坏文件"黑名单清空，给它们一次重试机会
   *   skip     —— 正在放随机曲目时，立刻换一首（不占切歌票，只有管理员能用）
   * 不带任何动作参数 = 纯查询。
   */
  if (p === '/api/admin/radio' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;

    if (b.clearBad) {
      const n = state.radioBad.size;
      state.radioBad.clear();
      log('info', `随机电台：坏文件黑名单已清空（${n} 首）`);
    }
    if (typeof b.on === 'boolean') {
      await saveRuntimeConfig({ autoRadio: b.on });
      state.cfg.autoRadio = b.on; // 立即生效，不必重启
      if (b.on) {
        state.radioPaused = false;
        state.startupHold = false;
        setTimeout(() => tick().catch(() => {}), 0);
      }
      log('info', `随机电台已${b.on ? '开启' : '关闭'}`);
    }
    if (b.skip) {
      if (state.current && state.current.radio) {
        log('info', '随机电台：管理员要求换一首');
        await skip('管理员换一首（随机电台）');
      } else {
        return send(res, 400, { error: '当前播放的不是随机电台的曲目' });
      }
    }
    return send(res, 200, { ok: true, radio: radioStatus() });
  }

  // 队列空时，任何人可明确点击一次随机电台；不修改管理员持久开关。
  if (p === '/api/radio/play' && req.method === 'POST') {
    await readBody(req);
    if (state.current || state.queue.some((q) => q.status !== 'failed')) {
      return send(res, 409, { error: '播放列表已有歌曲，请先播放完或清空队列' });
    }
    if (!LIB.size) return send(res, 409, { error: 'NAS 曲库还是空的，先添加几首歌曲' });
    if (state.tickBusy || state.probeBusy || state.stopping || state.sleepHold) {
      return send(res, 409, { error: '当前播放控制不可用，请稍后再试' });
    }
    state.startupHold = false;
    state.radioPaused = false;
    state.cfg.autoRadio = true; // 仅本次启动的随机播放，不写入 runtime-config
    setTimeout(() => tick().catch(() => {}), 0);
    log('info', '用户手动启动随机电台');
    return send(res, 200, { ok: true });
  }

  /**
   * 管理员：改右栏「下班倒计时」的上下班时间，或整张关掉。
   * body { pin, enabled?, start?, end? } —— 只改传上来的字段。
   * 存 runtime-config.json（容器重建不丢），当场生效不用重启。
   */
  if (p === '/api/admin/commute' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;

    const cur = commuteCfg();
    const next = { enabled: cur.enabled, start: cur.start, end: cur.end };
    if (typeof b.enabled === 'boolean') next.enabled = b.enabled;
    if (b.start != null && b.start !== '') {
      const v = normHHMM(b.start);
      if (!v) return send(res, 400, { error: '上班时间格式不对，要 HH:MM' });
      next.start = v;
    }
    if (b.end != null && b.end !== '') {
      const v = normHHMM(b.end);
      if (!v) return send(res, 400, { error: '下班时间格式不对，要 HH:MM' });
      next.end = v;
    }
    // 下班必须晚于上班：本卡是「离下班还有多久」，反了就是负数，不猜用户想干嘛
    if (hhmmMin(next.end) <= hhmmMin(next.start)) {
      return send(res, 400, { error: '下班时间要晚于上班时间' });
    }

    await saveRuntimeConfig({ commute: next });
    state.cfg.commute = next;      // 立即生效，不必重启
    log('info', `下班倒计时：${next.enabled ? next.start + ' → ' + next.end : '已关闭'}`);
    return send(res, 200, { ok: true, commute: commuteCfg() });
  }

  /**
   * 管理员：在线音源开关 / 顺序 / 探测开关
   * body { pin, enabled?: {qq,kugou,kuwo,migu,netease}, order?: string[], probe?: boolean }
   *   order 是**优先级**（第一名为先），传全量顺序；只传部分也行，其余按默认顺序接在后面。
   * 存 runtime-config.json，立即生效不用重启（跟 commute 一样）。
   */
  if (p === '/api/admin/sources' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;

    const cur = onlineCfg();
    const next = { ...cur, enabled: { ...cur.enabled } };
    if (b.enabled && typeof b.enabled === 'object') {
      for (const [k, v] of Object.entries(b.enabled)) {
        if (ONLINE_SRC[k]) next.enabled[k] = !!v;
      }
    }
    if (Array.isArray(b.order)) {
      const want = b.order.map((x) => String(x || '').toLowerCase()).filter((x) => ONLINE_SRC[x]);
      if (!want.length) return send(res, 400, { error: '顺序里至少要有一个认识的音源（qq/kugou/kuwo/migu/netease）' });
      next.order = want.concat(cur.order.filter((s) => !want.includes(s)));
    }
    if (typeof b.probe === 'boolean') next.probe = b.probe;
    if (!Object.values(next.enabled).some(Boolean)) {
      return send(res, 400, { error: '至少要留一个音源，不然就只能放 NAS 曲库里的歌了' });
    }

    const clean = sanitizeOnlineCfg(next);
    await saveRuntimeConfig({ online: clean });
    state.cfg.online = clean;      // 立即生效
    log(
      'info',
      `在线音源：${clean.order.filter((s) => clean.enabled[s]).join(' > ')}${clean.probe ? '' : '（探测已关）'}`
    );
    return send(res, 200, { ok: true, sources: onlineCfg() });
  }

  /**
   * 管理员：写入 / 更新 / 清除 QQ 音乐凭据，并当场自测。
   * body { pin, key?, uin?, quality?, clear?, test? }
   *   key / uin 留空 = 不改；clear=true = 清掉凭据（之后只剩 NAS 曲库可播）；test 默认 true
   * 凭据只落 <dataDir>/runtime-config.json，不回显、不进日志。
   */
  if (p === '/api/admin/qq' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;

    // 清除：deepMerge 会跳过空字符串，所以这里直接把 qq 块从运行期配置里摘掉
    if (b.clear) {
      const file = runtimeCfgFile(CONFIG);
      let cur = {};
      try {
        if (fs.existsSync(file)) cur = JSON.parse(await fsp.readFile(file, 'utf8'));
      } catch {
        /* 读不出来就当空的 */
      }
      delete cur.qq;
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, JSON.stringify(cur, null, 2), 'utf8');
      CONFIG.qq = { ...DEFAULT_CONFIG.qq };
      deadSources.delete('qq');
      QQG.lastErr = '';
      log('warn', 'QQ 音乐凭据已清除 —— 之后只能播 NAS 曲库里已有的歌');
      return send(res, 200, { ok: true, cleared: true, qq: qqStatus() });
    }

    const patch = {};
    const key = String(b.key || '').trim();
    const uin = String(b.uin || '').trim();
    const quality = String(b.quality || '').trim();
    if (uin) {
      if (!/^\d{4,12}$/.test(uin)) return send(res, 400, { error: 'QQ 号格式不对（应为 4~12 位数字）' });
      patch.uin = uin;
    }
    if (key) {
      if (key.length < 20) return send(res, 400, { error: 'qm_keyst 看起来不完整（正常是 90 个字符左右）' });
      patch.key = key;
    }
    if (quality) {
      if (!QQ_Q[quality]) return send(res, 400, { error: `quality 只能是 ${Object.keys(QQ_Q).join(' / ')}` });
      patch.quality = quality;
    }
    if (!Object.keys(patch).length) return send(res, 400, { error: '没有要改的内容' });

    await saveRuntimeConfig({ qq: patch });
    // 立刻生效，不用重启容器
    CONFIG.qq = { ...CONFIG.qq, ...patch };
    deadSources.delete('qq');
    QQG.lastErr = '';
    log('info', `QQ 音乐凭据已更新（${qqMaskUin(CONFIG.qq.uin)}，音质 ${qqQuality()}）`);
    const test = b.test === false ? null : await qqSelfTest(String(b.q || '').trim() || undefined);
    return send(res, 200, { ok: true, qq: qqStatus(), test });
  }

  /** 管理员：只测不写。用来判断"key 过期 / 会员掉了 / 接口改版" */
  if (p === '/api/admin/qq/test' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    const test = await qqSelfTest(String(b.q || '').trim() || undefined);
    return send(res, 200, { ok: test.ok, qq: qqStatus(), test });
  }

  // ---- 扫码登录：`qm_keyst` 约 24h 失效，扫码是唯一的无痛续期方式
  //   POST /api/admin/qq/qr        → { ok, id, image(dataURL), expiresInSec }
  //   GET  /api/admin/qq/qr/poll?id=&（x-admin-pin 头）→ { state, ... }
  //   state: waiting / scanned / expired / ok / error
  if (p === '/api/admin/qq/qr' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    try {
      const r = await qqLoginStart();
      log('info', '已生成 QQ 登录二维码（等手机扫码）');
      return send(res, 200, { ok: true, ...r });
    } catch (e) {
      log('warn', `生成登录二维码失败：${e.message}`);
      return send(res, 502, { error: `二维码生成失败：${e.message}` });
    }
  }
  if (p === '/api/admin/qq/qr/poll' && req.method === 'GET') {
    // GET 没有 body，口令从 x-admin-pin 头取
    if (!requireAdmin(req, res, null)) return;
    const id = String(u.searchParams.get('id') || '');
    if (!id) return send(res, 400, { error: '缺少 id' });
    try {
      const r = await qqLoginPoll(id);
      // 成功时把最新状态一起带上，前端不用再拉一次
      if (r.state === 'ok') return send(res, 200, { ...r, qq: qqStatus() });
      return send(res, 200, r);
    } catch (e) {
      log('warn', `扫码轮询失败：${e.message}`);
      return send(res, 502, { state: 'error', error: e.message });
    }
  }

  // ---- 网易云账号管理（扫码登录 / 清除 / 状态）
  if (p === '/api/admin/netease' && req.method === 'GET') {
    const c = neCfg();
    return send(res, 200, {
      configured: neteaseConfigured(),
      quality: neteaseQuality(),
      loginAgeHours: neteaseLoginAt ? Math.round((Date.now() - neteaseLoginAt) / 360000) / 10 : null,
    });
  }

  if (p === '/api/admin/netease' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    if (b.clear) {
      const file = runtimeCfgFile(CONFIG);
      let cur = {};
      try { if (fs.existsSync(file)) cur = JSON.parse(await fsp.readFile(file, 'utf8')); } catch {}
      delete cur.netease;
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, JSON.stringify(cur, null, 2), 'utf8');
      CONFIG.netease = { ...DEFAULT_CONFIG.netease };
      neteaseLoginAt = 0;
      log('warn', '网易云凭据已清除');
      return send(res, 200, { ok: true, cleared: true });
    }
    if (b.quality) {
      const q = String(b.quality);
      if (!['standard', 'higher', 'exhigh', 'lossless'].includes(q))
        return send(res, 400, { error: 'quality 只能是 standard/higher/exhigh/lossless' });
      await saveRuntimeConfig({ netease: { quality: q } });
      CONFIG.netease = { ...CONFIG.netease, quality: q };
      return send(res, 200, { ok: true, quality: q });
    }
    return send(res, 400, { error: '没有要改的内容' });
  }

  if (p === '/api/admin/netease/qr' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    try {
      const r = await neteaseQrStart();
      log('info', '已生成网易云登录二维码');
      return send(res, 200, { ok: true, ...r });
    } catch (e) {
      log('warn', `网易云二维码生成失败：${e.message}`);
      return send(res, 502, { error: `二维码生成失败：${e.message}` });
    }
  }

  if (p === '/api/admin/netease/qr/poll' && req.method === 'GET') {
    if (!requireAdmin(req, res, null)) return;
    const id = String(u.searchParams.get('id') || '');
    if (!id) return send(res, 400, { error: '缺少 id' });
    try {
      const r = await neteaseQrPoll(id);
      return send(res, 200, r);
    } catch (e) {
      log('warn', `网易云扫码轮询失败：${e.message}`);
      return send(res, 502, { state: 'error', error: e.message });
    }
  }

  // 管理员：看当前昵称被谁占着
  if (p === '/api/admin/nicks' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    const now = Date.now();
    const nicks = [];
    for (const [nick, it] of state.nickOwner) {
      if (!nickHolder(nick)) continue; // 已过期的就不用列了
      const c = state.clients.get(it.clientId);
      nicks.push({
        nick,
        online: !!c && now - c.lastSeen <= onlineWindow(),
        idleDays: Math.floor((now - Number(it.lastSeen || 0)) / 86400000),
        releasesInSec: Math.max(0, nickExpiresInSec(nick, '')),
      });
    }
    nicks.sort((x, y) => y.idleDays - x.idleDays);
    return send(res, 200, {
      ok: true,
      ttlSec: nickTtlSecCfg(),
      nicks,
    });
  }

  /**
   * 管理员：立刻释放某个昵称。
   * TTL 到期本来就会自动释放，但那要等满一个周期；
   * 家里人换了手机/清了浏览器数据想马上拿回旧名字，就用这个口子。
   */
  if (p === '/api/admin/nick/release' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    const nick = normNick(b.nick);
    if (!nick) return send(res, 400, { error: '要释放哪个昵称？' });
    if (!state.nickOwner.has(nick)) return send(res, 404, { error: `「${nick}」现在没人占用` });
    state.nickOwner.delete(nick);
    // 还挂在这个名字上的人一并摘掉 → 他下次心跳就会被告知要重新起名
    for (const c of state.clients.values()) if (c.nick === nick) c.nick = '';
    saveNicksSoon();
    log('info', `管理员释放了昵称「${nick}」`);
    sysChat(`🔓 管理员释放了昵称「${nick}」，现在谁都可以用`);
    return send(res, 200, { ok: true, nick, nickCount: activeNickCount() });
  }

  /**
   * 从队列里删掉一首 —— 仅保留接口给排障/脚本用，必须带管理员口令。
   */
  if (p === '/api/remove' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    return send(res, 200, { ok: removeFromQueue(String(b.qid || '')) });
  }

  // 「👍 往前挪一位」：凑够 queueTopNeed 个不同的人点赞才前进一步（一人一票，可撤）
  if (p === '/api/top' && req.method === 'POST') {
    const b = await readBody(req);
    const clientId = String(b.clientId || '').trim();
    const qid = String(b.qid || '').trim();
    if (!qid) return send(res, 400, { error: '缺少 qid' });
    if (!clientId) return send(res, 400, { error: '缺少 clientId（浏览器里刷新一下页面）' });
    // 只认服务端认过的身份：不能让一个人开几个标签页刷票
    const nick = req.jbUser || validNickOf(clientId);
    if (!nick) return send(res, 403, { error: '先登录，才能给歌点赞', needLogin: true });
    const r = toggleQueueTop(qid, clientId);
    if (!r.ok) return send(res, r.status || 400, { error: r.error });
    if (r.moved) sysChat(`👍《${state.queue[r.index] ? state.queue[r.index].name : ''}》凑够 ${r.need} 个赞，往前挪了一位`);
    return send(res, 200, { ...r, by: nick });
  }

  /**
   * 清空待播队列 —— **仅限管理员**（必须带口令）。
   * 普通人想「别放了」走 /api/stop（全员可用）。
   */
  if (p === '/api/clear' && req.method === 'POST') {
    const b = await readBody(req);
    if (!requireAdmin(req, res, b)) return;
    const n = state.queue.length;
    clearQueue();
    if (n) log('info', `管理员清空了待播队列（${n} 首）`);
    return send(res, 200, { ok: true, cleared: n });
  }

  /**
   * 全场停止 —— **任何人都能用，不需要口令**。
   * 语义和管理员那条完全一致：立刻掐声 + 清空队列 + 按住随机电台。
   * （不动队列的「停止」等于两秒后自动换一首，那就不是停止了。）
   * 谁按的会播报到聊天室，方便追责；body { clientId } 用来认人。
   */
  if (p === '/api/stop' && req.method === 'POST') {
    const b = await readBody(req);
    const clientId = String(b.clientId || '').trim();
    const by = req.jbUser || (clientId && validNickOf(clientId)) || '';
    const r = await stopPlayback(by ? `${by} 按了停止` : '有人按了停止', { by });
    // 本来就没在放、队列也空 → 不刷屏（那种情况多半是误点）
    if (r.stopped || r.cleared) sysChat(by ? `⏹ ${by} 按了停止，全场静音` : '⏹ 有人按了停止，全场静音');
    return send(res, 200, { ok: true, by, ...r });
  }

  // ---------------------------------------------------------------- 小米账号初始化（五接口）
  //
  // 流程（参照 trackferry 的 onboarding）：
  //   ① POST /api/mi/login        { username, password }    → 成功 | needCaptcha | needVerify
  //   ② POST /api/mi/captcha      { captCode }               → 成功 | needCaptcha（图换了重输）
  //   ③ POST /api/mi/captcha/refresh {}                     → { captchaImage }（看不清换一张）
  //   ④ POST /api/mi/verify      { code }                   → 成功
  //   ⑤ GET  /api/mi/devices                                → { devices[] }（须已登录）
  //   ⑥ POST /api/mi/device      { deviceId, username, password }  → 选中并完成初始化
  //
  // 中间态（cookie jar）存在全局 SETUP_ENG，5~10 分钟有效。密码在 ⑥ 里随选中设备
  // 一起落盘 —— 前面几步成功后密码只留在 SETUP_ENG 配置里，不提前写盘。

  const _miFail = (res, e) => {
    if (e.needCaptcha) {
      return send(res, 200, { ok: false, needCaptcha: true, captchaImage: e.captchaImageB64 || null, error: e.message });
    }
    if (e.needVerify) {
      return send(res, 200, { ok: false, needVerify: true, notificationUrl: e.notificationUrl, account: e.account, error: e.message });
    }
    return send(res, 400, { error: e.message });
  };

  if (p === '/api/mi/login' && req.method === 'POST') {
    const b = await readBody(req);
    const username = String(b.username || '').trim();
    const password = String(b.password || '');
    if (!username || !password) return send(res, 400, { error: '小米账号和密码都要填' });
    SETUP_ENG = new MinaEngine({ ...CONFIG, engine: { ...CONFIG.engine, username, password } });
    try {
      await SETUP_ENG.ensureToken();
      return send(res, 200, { ok: true, step: 'devices' });
    } catch (e) {
      return _miFail(res, e);
    }
  }

  if (p === '/api/mi/captcha' && req.method === 'POST') {
    const b = await readBody(req);
    if (!b.captCode) return send(res, 400, { error: '验证码不能为空' });
    if (!SETUP_ENG || !SETUP_ENG._pendingCaptcha || Date.now() >= SETUP_ENG._pendingCaptcha.expiresAt) {
      return send(res, 400, { error: '验证码会话已过期（5 分钟），请重新填写账号密码' });
    }
    SETUP_ENG._pendingCaptcha.captCode = String(b.captCode).trim();
    try {
      await SETUP_ENG.ensureToken();
      return send(res, 200, { ok: true, step: 'devices' });
    } catch (e) {
      return _miFail(res, e);
    }
  }

  if (p === '/api/mi/captcha/refresh' && req.method === 'POST') {
    if (!SETUP_ENG || !SETUP_ENG._pendingCaptcha) return send(res, 400, { error: '没有待输入的验证码' });
    try {
      const img = await SETUP_ENG.fetchCaptchaImage();
      return send(res, 200, { ok: true, captchaImage: img });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }

  if (p === '/api/mi/verify' && req.method === 'POST') {
    const b = await readBody(req);
    if (!b.code) return send(res, 400, { error: '验证码不能为空' });
    if (!SETUP_ENG || !SETUP_ENG._pendingVerify || Date.now() >= SETUP_ENG._pendingVerify.expiresAt) {
      return send(res, 400, { error: '二次验证会话已过期（10 分钟），请重新填写账号密码' });
    }
    try {
      await SETUP_ENG.submitVerifyCode(String(b.code));
      return send(res, 200, { ok: true, step: 'devices' });
    } catch (e) {
      return _miFail(res, e);
    }
  }

  if (p === '/api/mi/devices' && req.method === 'GET') {
    // 登录未完成时给出引导；完成时直接列设备
    const eng = SETUP_ENG && SETUP_ENG.session ? SETUP_ENG : ENGINE;
    if (!eng || !eng.session) {
      return send(res, 400, { error: '请先完成小米账号登录（POST /api/mi/login）' });
    }
    try {
      const list = await eng.devices();
      return send(res, 200, { ok: true, devices: list });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }

  if (p === '/api/mi/device' && req.method === 'POST') {
    const b = await readBody(req);
    const deviceId = String(b.deviceId || '').trim();
    if (!deviceId) return send(res, 400, { error: '请选择一台音箱' });
    const setupEngine = SETUP_ENG && SETUP_ENG.session ? SETUP_ENG : null;
    const activeEngine = !setupEngine && state.engineOk && ENGINE && ENGINE.session ? ENGINE : null;
    if (!setupEngine && !activeEngine) {
      return send(res, 400, { error: '请先完成小米账号登录（POST /api/mi/login）' });
    }
    try {
      // 校验设备在当前登录会话可见的列表里；已配置时允许直接切换当前小爱音箱。
      const sourceEngine = setupEngine || activeEngine;
      const list = await sourceEngine.devices();
      const dev = list.find((d) => d.deviceID === deviceId);
      if (!dev) return send(res, 400, { error: '所选音箱不在设备列表里，请刷新重选' });

      const { username, password } = sourceEngine.cfg.engine;
      await saveRuntimeConfig({ engine: { username, password, deviceId } });
      Object.assign(CONFIG.engine, { username, password, deviceId });
      ENGINE = null;
      SETUP_ENG = null;
      const ok = await initEngine();
      return send(res, ok ? 200 : 502, {
        ok,
        error: ok ? undefined : state.engineErr,
        device: state.deviceInfo,
      });
    } catch (e) {
      return _miFail(res, e);
    }
  }

  if (p === '/api/volume' && req.method === 'POST') {
    const b = await readBody(req);
    const v = Math.max(0, Math.min(100, Number(b.volume)));
    if (!Number.isFinite(v)) return send(res, 400, { error: 'volume 无效' });
    CONFIG.volume = v;
    try {
      if (state.engineOk) await ENGINE.setVolume(v);
      return send(res, 200, { ok: true, volume: v });
    } catch (e) {
      return send(res, 502, { error: e.message });
    }
  }

  if (p === '/api/engine/retry' && req.method === 'POST') {
    const ok = await initEngine();
    return send(res, ok ? 200 : 503, { ok, error: state.engineErr });
  }

  if (p === '/api/health' && req.method === 'GET') {
    return send(res, 200, {
      ok: true,
      version: VERSION,
      engine: 'mina',
      engineOk: state.engineOk,
      engineErr: state.engineErr,
      musicDir: CONFIG.musicDir,
      library: libraryStats(),
      preferCache: CONFIG.preferCache !== false,
      queued: state.queue.length,
      playing: !!state.current,
      uptime: Math.round(process.uptime()),
      // 非 mp3 曲目要靠 ffmpeg 转码才能在音箱上正常播；这里能看出设备上有没有
      ffmpeg: FFMPEG.ok,
      ffmpegVersion: FFMPEG.version || '',
      // 当前按直通推给音箱的格式（其余格式会先转 mp3）
      directFormats: CONFIG.directFormats || [],
    });
  }

  // ---- 诊断：曲库内容（含每首是否在磁盘上真的存在）
  if (p === '/api/diag/library' && req.method === 'GET') {
    const items = [];
    for (const r of LIB.values()) {
      const st = await fsp.stat(r.file).catch(() => null);
      items.push({
        key: r.key,
        name: r.name,
        artist: r.artist,
        file: path.basename(r.file),
        origin: r.origin,
        ext: r.ext,
        size: st ? st.size : 0,
        onDisk: !!st,
        measuredSec: r.duration || 0,
        plays: r.plays || 0,
        lastPlayedAt: r.lastPlayedAt || 0,
      });
    }
    return send(res, 200, { stats: libraryStats(), count: items.length, items });
  }

  // ---- 诊断：把引擎的原始状态透传出来（默认只回看缓存，不打扰正在播放的流）
  // ---- 排障：QQ 账号权益体检（只读，不下发凭据）
  //   GET /api/diag/qq[?mid=&mediaMid=&quality=320k]
  //
  //   「会员歌放不了」有两种完全不同的原因，长得一模一样，必须分开判：
  //     ① `qm_keyst` 过期（约 24h）→ 免费歌照样出链，会员歌一律 104003
  //     ② key 有效但账号没有对应权益（绿钻 / 付费音乐包是两个会员）
  //   这里一次问三件事：
  //     A. `music.UserInfo.userInfoServer` → 已登录吗、什么等级、到期时间（未登录回 code 1000）
  //     B. 目标曲目取链，**只带 body 里的 authst**（= 现在线上就是这样）
  //     C. 同一首歌，**额外带上 Cookie 头** —— 如果 B 失败而 C 成功，说明缺的是 Cookie
  if (p === '/api/diag/qq' && req.method === 'GET') {
    const c = qqCfg();
    if (!qqConfigured()) return send(res, 503, { error: '还没配 QQ 音乐账号' });
    const mid = String(u.searchParams.get('mid') || '002qU5aY3Qu24y'); // 默认《青花瓷》：pay_play=1
    const mediaMid = String(u.searchParams.get('mediaMid') || '0015zR8B3gjJLl');
    const spec = QQ_Q[String(u.searchParams.get('quality') || qqQuality())] || QQ_Q['320k'];
    const cookie = `uin=o${c.uin}; qm_keyst=${c.key}`;
    const base = String(process.env.JB_QQ_API || 'https://u.y.qq.com').replace(/\/+$/, '');

    // A) 账号信息：三种送法都试（cookie / body / both）
    let account = null;
    try {
      const probe = await qqProbeAccount();
      const anyOk = ['cookie', 'body', 'both'].some((k) => probe[k] && probe[k].loggedIn);
      account = {
        // 兼容旧字段：取最能代表结论的那一个
        code: probe.both && probe.both.code != null ? probe.both.code : probe.cookie && probe.cookie.code,
        loggedIn: anyOk,
        nick: (probe.both && probe.both.nick) || '',
        vip: (probe.both && probe.both.vip) || null,
        variants: probe,
        verdict: anyOk
          ? 'key 有效（QQ 认这把 key）'
          : 'key 不被 QQ 承认（三种带法都是未登录）→ key 已过期，或这根本不是 QQ 音乐的 key',
      };
    } catch (e) {
      account = { error: e.message };
    }

    // B / C) 取链对照（带不带 Cookie）
    const vkeyOnce = async (withCookie) => {
      const body = JSON.stringify({
        req_0: {
          module: 'vkey.GetVkeyServer',
          method: 'CgiGetVkey',
          param: {
            filename: [spec.prefix + mediaMid + spec.ext],
            guid: qqGuid(),
            songmid: [mid],
            songtype: [0],
            uin: String(c.uin),
            loginflag: 1,
            platform: '20',
          },
        },
        comm: { qq: String(c.uin), authst: String(c.key), ct: '26', cv: '2010101', v: '2010101' },
      });
      const headers = { 'User-Agent': CONFIG.userAgent, 'Content-Type': 'application/json' };
      if (withCookie) headers.Cookie = cookie;
      const r = await fetch(`${base}/cgi-bin/musics.fcg?format=json&sign=${qqSign(body)}`, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(12000),
      });
      const j = JSON.parse(await r.text());
      if (j.code !== 0) return { code: j.code, purl: '', result: '', err: '接口 code 非 0' };
      const info = j?.req_0?.data?.midurlinfo?.[0] || {};
      const purl = String(info.purl || '');
      return {
        code: j.code,
        purl: purl ? '有' : '空',
        result: String(info.result ?? ''),
        errMsg: String(info.errtype || info.msg || ''),
        filename: spec.prefix + mediaMid + spec.ext,
      };
    };

    let plain = null;
    let withCookie = null;
    try {
      plain = await vkeyOnce(false);
    } catch (e) {
      plain = { error: e.message };
    }
    try {
      withCookie = await vkeyOnce(true);
    } catch (e) {
      withCookie = { error: e.message };
    }

    return send(res, 200, {
      ok: true,
      uin: qqMaskUin(c.uin),
      quality: String(u.searchParams.get('quality') || qqQuality()),
      song: { mid, mediaMid, filename: spec.prefix + mediaMid + spec.ext },
      account,
      vkey: {
        /** 现在的线上行为：只把 authst 放在 body 里 */
        bodyOnly: plain,
        /** 额外带 Cookie: uin=o<uin>; qm_keyst=<key> */
        withCookie,
      },
      hint:
        plain && plain.purl === '空' && withCookie && withCookie.purl === '有'
          ? '★ 缺的是 Cookie 头：body 里的 authst 不够，取链要带 Cookie'
          : plain && plain.purl === '有'
            ? '这条曲目现在就能取到链'
            : account && account.loggedIn === false
              ? '★ 这把 key 不被 QQ 音乐承认（三种带法都是未登录）：要么已过期，要么不是音乐侧的 key。' +
                '手填从 y.qq.com cookie 复制的 qm_keyst 是目前唯一确认可行的方式；扫码拿到的 graph 域 p_skey 实测不可用'
              : 'key 有效但这条曲目取不到链 —— 多半是账号缺对应权益（绿钻 / 付费音乐包是两个会员）',
    });
  }

  if (p === '/api/diag' && req.method === 'GET') {
    const live = u.searchParams.get('live') === '1';
    let raw = null;
    let rawEngineStatus = null;
    let err = '';
    if (live) {
      try {
        if (state.engineOk) {
          raw = await ENGINE.status();
          rawEngineStatus = raw;
        }
      } catch (e) {
        err = e.message;
      }
    }
    return send(res, 200, {
      device: state.deviceInfo,
      current: state.current
        ? { name: state.current.name, status: state.current.status, measuredSec: state.current.duration || 0, startedAt: state.current.startedAt || 0, streamKey: state.current.streamKey || '' }
        : null,
      expectedEndInSec: state.expectedEnd ? Math.round((state.expectedEnd - Date.now()) / 1000) : null,
      obs: state.obs,
      lastVerdict: state.lastVerdict,
      lastStatus: state.lastStatus,
      lastRaw: state.lastRaw,
      statusLog: state.statusLog.slice(0, 30),
      /** 音箱/浏览器最近的拉流记录 —— 卡顿时看它判断是"没拉到"还是"拉完了但播放停住" */
      audioLog: audioLog.slice(-20),
      /** 当前仍在流的音频长连接（重推拦截的依据）；idleSec 大的是半开僵尸，会被 TTL 清掉 */
      liveAudio: [...liveAudioStreams.keys()].map((r) => ({
        file: r.file, at: r.at, bytes: r.bytesSent,
        length: r.contentLength, sec: Math.round((Date.now() - r.at) / 1000),
        idleSec: Math.round((Date.now() - (r.lastWriteAt || r.at)) / 1000),
      })),
/** /player/status 假 idle 的补回统计（held=宽限期续进次数） */
      minaGuard: {
        lastGoodPos: Math.round(minaGuard.lastGoodPos),
        lastProbeAt: minaGuard.lastProbeAt,
      },
      parsed: raw ? parseStatus(raw) : null,
      raw,
      rawEngineStatus,
      err,
      /** 随机电台：为什么接上/没接上（队列空时的兜底） */
      radio: radioStatus(),
      /** 定时关闭：倒计时 / 是否正被按住 */
      sleep: sleepSnapshot(),
      /** 最近一次「停止」是谁按的（排障：明明没人点歌为什么安静） */
      stop: state.lastStop ? { by: state.lastStop.by, at: state.lastStop.at, cleared: state.lastStop.cleared } : null,
      /** 在线音源侧现状 */
      sources: {
        qq: qqStatus(),
        /** 被熔断的源（凭据被彻底吊销 / 接口整段回不了时熔断 1 小时） */
        dead: [...deadSources.keys()],
        /** 被判「放不了」的单曲数（只记付费/无版权/试听片段，12 小时自动过期） */
        songDead: songDead.size,
        config: {
          online: onlineCfg(),
          /** 切歌相关阈值：排查"放完了不切/切早了"时先看这三个数 */
          overtimeGraceSec: CONFIG.overtimeGraceSec,
          minPlaySec: CONFIG.minPlaySec,
          statusBlipHold: CONFIG.statusBlipHold,
        },
      },
      hint: live ? undefined : '原始状态请加 ?live=1（默认不打扰播放中的流）',
    });
  }

  // ---- 诊断：最近日志（容器里看不到 stdout 时的排障入口）
  if (p === '/api/diag/log' && req.method === 'GET') {
    const n = Math.max(1, Math.min(500, Number(u.searchParams.get('n')) || 120));
    return send(res, 200, { count: LOG_RING.length, lines: LOG_RING.slice(-n) });
  }

  // ---- 诊断：音量置 0（静音）真推一段流，采样状态接口，看它到底怎么报
  if (p === '/api/diag/probe' && req.method === 'POST') {
    const b = await readBody(req);
    const secs = Math.max(5, Math.min(90, Number(b.seconds) || 25));
    const wantName = String(b.file || '').trim();
    let full = null;
    if (wantName) full = path.join(CONFIG.musicDir, path.basename(wantName));
    else {
      // 没指定就挑曲库里最大的那个文件
      let max = 0;
      for (const [, v] of fileIndex) {
        const s = await fsp.stat(v).catch(() => null);
        if (s && s.size > max) {
          max = s.size;
          full = v;
        }
      }
    }
    if (!full) return send(res, 400, { error: '曲库里没有可用音频文件，请先点一首歌让它下载下来' });

    let key = null;
    for (const [k, v] of fileIndex) if (v === full) key = k;
    const base = key ? `${key}${path.extname(full)}` : path.basename(full);
    const url = audioUrl(base);

    const prevVolume = CONFIG.volume;
    const samples = [];
    state.probeBusy = true;
    try {
      if (!state.engineOk) await initEngine();
      await ENGINE.setVolume(0); // 静音，别吵到人
      const t0 = Date.now();
      await ENGINE.playUrl(url);
      while (Date.now() - t0 < secs * 1000) {
        let raw = null;
        let err = '';
        try {
          raw = await ENGINE.status();
        } catch (e) {
          err = e.message;
        }
        const parsed = raw ? parseStatus(raw) : null;
        samples.push({
          t: Math.round((Date.now() - t0) / 100) / 10,
          err: err || undefined,
          playing: parsed && parsed.playing,
          pos: parsed && parsed.position,
          dur: parsed && parsed.duration,
          volume: parsed && parsed.volume,
          raw, // 原始读数留着，方便对照字段有没有变
        });
        await sleep(1500);
      }
      await ENGINE.setVolume(prevVolume);
    } catch (e) {
      return send(res, 502, { error: e.message, samples });
    } finally {
      state.probeBusy = false;
    }
    return send(res, 200, { url, file: path.basename(full), seconds: secs, samples });
  }

  // ---- 静态资源
  if (req.method === 'GET') {
    // 看得懂的短地址：/tv 给电视端、/m 给手机端、/setup 给初始化向导
    const shortPaths = { '/': 'index.html', '/tv': 'tv.html', '/m': 'm.html', '/setup': 'setup.html', '/apk': 'xiaoai-tv.apk' };
    const cleanPath = p.length > 1 ? p.replace(/\/+$/, '') : p;
    let rel;
    try {
      rel = shortPaths[cleanPath] || decodeURIComponent(p).replace(/^\/+/, '');
    } catch {
      return send(res, 400, { error: 'bad path' });
    }
    const pubDir = path.join(ROOT, 'public');
    const full = path.normalize(path.join(pubDir, rel));
    const relative = path.relative(pubDir, full);
    if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) && (await serveStatic(res, full))) return;
  }

  send(res, 404, { error: 'not found' });
}

// ---------------------------------------------------------------- 启动

let CONFIG;
const { createFilePolicy, createFilePolicySafe, createAudioSigner } = require('./lib/file-policy');
let FILE_POLICY;
const AUDIO_SIGNER = createAudioSigner();
function audioUrl(name) {
  if (process.env.JB_SECURE_FILES !== '1') return `${publicBase()}/audio/${encodeURIComponent(name)}`;
  const params = new URLSearchParams(AUDIO_SIGNER.query(name));
  return `${publicBase()}/audio/${params.get('expires')}-${params.get('signature')}/${encodeURIComponent(name)}`;
}

/**
 * 凭据文件最后写入时间（ms）。`qm_keyst` 约 24h 失效，靠它提前提示"该重新扫码了"。
 * 必须在 loadConfig()（main 里调用）之前就有定义，否则 TDZ 会炸。
 */
let qqKeySavedAt = 0;
let neteaseLoginAt = 0;

let requestHandler = null;
let IPV6_SERVER = null;
let PRIMARY_SERVER = null;
const LAN_SERVERS = new Map(); // host -> server（IPv4，只绑局域网地址）

/** 本机所有可用的 IPv4 局域网地址（排除回环、169.254 自动地址） */
function lanV4Addrs() {
  const out = [];
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const ni of list || []) {
        if (ni.family !== 'IPv4' || ni.internal) continue;
        if (/^169\.254\./.test(ni.address)) continue;
        if (!out.includes(ni.address)) out.push(ni.address);
      }
    }
  } catch { /* 读不到网卡就回落 */ }
  return out;
}

function listenOn(host) {
  const srv = http.createServer(requestHandler);
  srv.on('error', (e) => log('warn', `监听 ${host}:${CONFIG.port} 失败：${e.message}`));
  srv.listen({ port: CONFIG.port, host }, () => log('info', `已监听 ${host}:${CONFIG.port}`));
  return srv;
}

/**
 * IPv4 只监听「本机回环 + 局域网网卡地址」，不绑 0.0.0.0。
 * 外网访问关闭时，公网侧连监听都没有；局域网手机/电视/音箱照常。
 * 一块局域网地址都没有（极端环境）才回落到 0.0.0.0。
 */
function syncLanListeners() {
  if (!requestHandler || !CONFIG) return;
  const addrs = lanV4Addrs();
  const targets = ['127.0.0.1', ...(addrs.length ? addrs : ['0.0.0.0'])];
  for (const h of targets) {
    if (LAN_SERVERS.has(h)) continue;
    const srv = listenOn(h);
    LAN_SERVERS.set(h, srv);
    if (!PRIMARY_SERVER) PRIMARY_SERVER = srv;
  }
  // 网卡地址没了（拔网线/换 IP/回落切换）就停掉对应监听
  for (const [h, srv] of [...LAN_SERVERS]) {
    if (targets.includes(h)) continue;
    try { srv.close(); } catch { /* ignore */ }
    LAN_SERVERS.delete(h);
  }
  if (PRIMARY_SERVER && ![...LAN_SERVERS.values()].includes(PRIMARY_SERVER)) {
    PRIMARY_SERVER = LAN_SERVERS.values().next().value || null;
  }
}

/** 外网访问开启时才监听 IPv6；关闭时立即关掉，避免公网 IPv6 直连 58092 */
function syncIpv6Listener() {
  if (!requestHandler || !CONFIG) return;
  const want = wanEnabled();
  if (want && !IPV6_SERVER) {
    const s6 = http.createServer(requestHandler);
    s6.on('error', (e) => log('warn', `IPv6 监听失败（外网访问可能不可用）：${e.message}`));
    try {
      s6.listen({ port: CONFIG.port, host: '::', ipv6Only: true }, () => {
        log('info', `IPv6 已监听 [::]:${CONFIG.port}（外网访问开启）`);
      });
    } catch (e) {
      log('warn', `IPv6 监听失败（外网访问可能不可用）：${e.message}`);
    }
    IPV6_SERVER = s6;
  } else if (!want && IPV6_SERVER) {
    try { IPV6_SERVER.close(); } catch { /* 尽力而为 */ }
    IPV6_SERVER = null;
    log('info', 'IPv6 监听已关闭（外网访问未开启）');
  }
}

async function ensureAccessKey() {
  if (CONFIG.access && CONFIG.access.key) return;
  CONFIG.access = { key: crypto.randomBytes(6).toString('hex') };
  await saveRuntimeConfig({ access: { key: CONFIG.access.key } });
  log('info', '已生成访客访问口令（设置 → 🔑 访问口令 查看）');
}

async function main() {
  CONFIG = loadConfig();
  CONFIG.musicDir = resolveDir(CONFIG.musicDir);
  CONFIG.dataDir = resolveDir(CONFIG.dataDir);
  // extraMusicDirs：解析路径，去重，去掉和 musicDir 相同的
  CONFIG.extraMusicDirs = (Array.isArray(CONFIG.extraMusicDirs) ? CONFIG.extraMusicDirs : [])
    .map(resolveDir).filter((d, i, a) => d && a.indexOf(d) === i && d !== CONFIG.musicDir);
  state.cfg = CONFIG;
  migrateUsers();
  await ensureAccessKey();

  // 目录可能还不存在，先尽量建出来；但建不出来（外接盘没挂上 / 只读 / 无权限）绝不能挡住启动。
  // 这两步失败绝不能挡住启动（外接盘没挂上 / 只读 / 无权限时 mkdir 会抛错）。
  for (const d of [CONFIG.musicDir, CONFIG.dataDir]) {
    try {
      await fsp.mkdir(d, { recursive: true });
    } catch (e) {
      log('warn', `目录无法创建，先跳过：${d}（${e.message}）`);
    }
  }
  const policyRoots = process.env.JB_ALLOWED_MUSIC_DIRS
    ? process.env.JB_ALLOWED_MUSIC_DIRS.split(path.delimiter).filter(Boolean)
    : [CONFIG.musicDir, ...(CONFIG.extraMusicDirs || [])];
  // ⚠️ 这里必须容错：外接硬盘拔掉 / 卷没挂上时 realpathSync 会抛 ENOENT。
  const built = createFilePolicySafe(policyRoots, { fnos: process.env.JB_SECURE_FILES === '1' });
  FILE_POLICY = built.policy;
  lastAuthSkips = built.skipped;
  for (const s of built.skipped) log('warn', `曲库目录不可用，已跳过：${s.root}（${s.error}）`);
  // 环境变量里的授权目录可能不是最新的（管理员后来又在设置里加过），先问一次系统
  await refreshAuthorizedDirs({ quiet: false });

  try {
    CONFIG.musicDir = FILE_POLICY.check(CONFIG.musicDir, { directory: true });
  } catch (e) {
    // 原目录被取消授权 / 盘没插：回落到第一个可用授权目录，别让应用直接起不来
    const fallback = (FILE_POLICY.allowed || [])[0];
    if (fallback) {
      log('warn', `曲库目录不可用（${e.message}），回落到 ${fallback}`);
      CONFIG.musicDir = fallback;
    } else {
      // 一个可用目录都没有：退到应用自己的数据目录里，保证服务能起来（曲库先空着）
      const rescue = path.join(CONFIG.dataDir, 'music');
      try {
        await fsp.mkdir(rescue, { recursive: true });
        const rb = createFilePolicySafe([rescue], { fnos: process.env.JB_SECURE_FILES === '1' });
        if (rb.policy.allowed.length) {
          FILE_POLICY = rb.policy;
          CONFIG.musicDir = rescue;
          log('warn', `没有可用的曲库目录（${e.message}），暂用 ${rescue}`);
        } else {
          CONFIG.musicDir = rescue;
          log('error', `没有可用的曲库目录（${e.message}），曲库将为空`);
        }
      } catch (e2) {
        log('error', `准备临时曲库目录失败：${e2.message}（曲库将为空）`);
      }
    }
  }
  // 额外目录不再从内存里删掉：路径失效只是"这次扫不到"，删掉会让索引里的 rootIdx 错位
  // （曲库里几百首会串到别的目录上）。失效原因在扫描和 /api/library/dirs 里体现。
  for (const dir of CONFIG.extraMusicDirs) {
    try { FILE_POLICY.check(dir, { directory: true }); }
    catch (e) { log('warn', `曲库目录暂不可用：${dir}（${e.message}）`); }
  }

  // 最终选定的曲库目录（可能是兜底目录）再确保存在一次，失败也不影响启动
  try {
    await fsp.mkdir(CONFIG.musicDir, { recursive: true });
  } catch (e) {
    log('warn', `曲库目录不可写：${CONFIG.musicDir}（${e.message}）`);
  }

  // 转码缓存目录是应用自己的目录，也得在文件策略里，否则推流会被策略拦下
  try {
    const cacheDir = path.join(CONFIG.dataDir, 'mp3cache');
    await fsp.mkdir(cacheDir, { recursive: true });
    if (!(FILE_POLICY.allowed || []).some((r) => cacheDir.startsWith(r))) {
      FILE_POLICY = createFilePolicy([...(FILE_POLICY.allowed || []), cacheDir], {
        fnos: process.env.JB_SECURE_FILES === '1',
      });
    }
  } catch (e) {
    log('warn', `转码缓存目录准备失败：${e.message}`);
  }

  // 载入「这台设备拒过哪些直通编码」，决定 m4a 是直通还是直接转码
  loadDirectFailures();

  // 探测 ffmpeg：曲库里的 flac / m4a / wav 要靠它转成音箱能播的 mp3
  FFMPEG = await audioTranscode.detectFfmpeg();
  if (FFMPEG.ok) log('info', `ffmpeg 可用（${FFMPEG.version}）`);
  else log('warn', '本机没有 ffmpeg：非 mp3 的曲目可能无法在音箱上播放');

  // 扫描只是填充曲库，失败了也要把服务起起来（否则用户只能看到"应用未启动"）
  try {
    await scanLocalLibrary();
  } catch (e) {
    log('error', `扫描曲库失败，继续启动：${e.message}`);
  }
  await restore();
  // 扫描时内存队列还是空的，这里把上一步记下的 key 变更补到刚恢复的队列上
  if (pendingKeyRemap.size) {
    remapLibraryRefs(pendingKeyRemap);
    pendingKeyRemap.clear();
  }
  await restoreChat();
  restoreSleepSchedule(); // 「每天 23:30 关」这类设定：容器重建后自动接回来

  requestHandler = (req, res) => {
    handle(req, res).catch((e) => {
      log('error', '请求处理失败：', e.message);
      if (!res.headersSent) send(res, 500, { error: e.message });
    });
  };
  // 监听策略：IPv4 只绑本机回环 + 局域网网卡地址（不绑 0.0.0.0），
  // IPv6 只在「外网访问开启」时才监听 —— 公网侧默认零入口，局域网照常可用。
  syncLanListeners();
  const firstSrv = PRIMARY_SERVER;
  if (firstSrv) {
    const announce = () => {
      log('info', `小爱点歌台 v${VERSION} 已启动`);
      log('info', `  本机访问：http://127.0.0.1:${CONFIG.port}`);
      log('info', `  局域网访问：${publicBase()}`);
      log('info', `  音箱拉流：${publicBase()}/audio/<文件名>`);
      log('info', `  曲库目录：${CONFIG.musicDir}`);
      log('info', `  播放引擎：小米直连（Mina）账号 ${CONFIG.engine.username || '(未配置)'}`);
      syncIpv6Listener();
    };
    if (firstSrv.listening) announce(); else firstSrv.once('listening', announce);
  }
  // 网卡热插拔 / 换 IP：定期补监听（IPv6 只在外网开启时才补）
  const netTimer = setInterval(syncLanListeners, 30000);
  netTimer.unref && netTimer.unref();

  initEngine().then(() => {
    startScheduler();
    log('info', `调度器已启动（每 ${CONFIG.pollIntervalMs}ms）`);
  });

  // 每分钟清一次"心跳停了很久"的客户端，避免内存表越滚越大
  const gcTimer = setInterval(gcClients, 60000);
  gcTimer.unref && gcTimer.unref();

  const shutdown = () => {
    log('info', '正在退出…');
    persist();
    flushLibraryIndex();
    flushChat();
    flushNicks();
    clearInterval(schedulerTimer);
    clearInterval(gcTimer);
    clearInterval(netTimer);
    for (const srv of LAN_SERVERS.values()) { try { srv.close(); } catch { /* ignore */ } }
    if (IPV6_SERVER) { try { IPV6_SERVER.close(); } catch { /* ignore */ } }
    setTimeout(() => process.exit(0), 300);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((e) => {
    console.error('启动失败：', e);
    process.exit(1);
  });
}

// 供单元测试引用（避免测试时必须起一个真服务）
module.exports = {
  decideEnd,
  // 外网访问：地址规范化与内外网判定（纯函数，单测用）
  normalizeWanBase,
  hostIsPrivate,
  isPrivateAddr,
  // 直连小米引擎（协议实现 + 型号判定，单测用）
  // 推流比例：区分「状态读不到」与「确实没推出去」
  pullDeliveredRatio,
  parseStatus,
  // 假 idle 复核（纯函数，单测用）
  isZeroRead,
  minaSaysPlaying,
  mergeMinaRead,
  // 进度条防跳（展示层平滑）
  makeDisplayStatus,
  smoothDisplayStatus,
  probeDurationSec,
  mp3DurationSec,
  flacDurationSec,
  wavDurationSec,
  estimateDurationSec,
  // 时长自愈：索引里的时长和文件大小对不上就重测
  plausibleDuration,
  // 曲库相关纯函数
  songKey,
  safeFileName,
  localMatchScore,
  sniffAudio,
  // 内嵌封面（FLAC PICTURE / MP3 ID3 APIC）
  readEmbeddedCover,
  parseApicFrame,
  // 聊天室 / 昵称 / 投票切歌相关纯函数
  normNick,
  votePassed,
  voteNeed,
  // 昵称占用 TTL
  nickTtlMs,
  nickExpired,
  nickExpiresInSec,
  // 音源熔断（接口下线的源不要反复重试烧配额）
  isSourceDead,
  markSourceDead,
  deadSources,
  DEAD_SOURCE_TTL_MS,
  // 定时关闭（纯函数，可离线校验"到点"换算）
  nextClockAt,
  // 下班倒计时：时间规整 + 配置兜底（纯函数，可离线校验乱填会不会炸）
  normHHMM,
  hhmmMin,
  commuteCfg,
  // QQ 自建音源（签名是纯函数，可离线校验；取链/搜索走网络）
  qqSign,
  qqConfigured,
  qqQuality,
  qqStatus,
  qqSearch,
  qqSearchUnsigned,
  qqSuggest,
  qqSingerSongs,
  // 扫码登录（hash33 是纯函数，可离线校验 token 算法）
  qqHash33,
  qqLoginStart,
  qqLoginPoll,
  qqLoginExchange,
  qrSessions,
  qqResolve,
  qqSelfTest,
  // 多在线音源（酷狗/酷我/咪咕）：配置清洗、合并去重、探测、判死都是纯函数，可离线校验
  ONLINE_SRC,
  sanitizeOnlineCfg,
  onlineCfg,
  mergeOnline,
  probeAudioUrl,
  readHead,
  isSongDead,
  markSongDead,
  songDead,
  kugouSearch,
  kuwoSearch,
  miguSearch,
  neteaseSearch,
  neteaseResolve,
  kugouResolve,
  kuwoResolve,
  miguResolve,
  searchOnline,
  locateOn,
  resolveFromSource,
  resolveWithFallback,
};
