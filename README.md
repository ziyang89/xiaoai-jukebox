# 小爱点歌台 · XiaoAI Jukebox

> **办公室和家里的共享点歌台**：谁想听歌，手机打开网页点一首，小爱音箱接着放。
> 零 npm 依赖——后端一个 Node 文件，前端一个 HTML 页面，一台常开的小机器就能跑。

[![Node](https://img.shields.io/badge/node-%E2%89%A518-339933)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)]()
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Version](https://img.shields.io/badge/version-2.3.7-orange)](CHANGELOG.md)

<p align="center">
  <img src="docs/screenshots/overview.png" alt="小爱点歌台主界面：左侧舞台正在播放（转动的黑胶与专辑封面），中间待播队列与点歌打榜，右侧下班倒计时与聊天室">
</p>

---

## 为什么会有这个东西

一台音箱，一群人——**办公室**和**家**。痛点一样：谁拿着手机谁说了算，想听歌得走过去连蓝牙，切歌不好意思开口，忘了关能响一整夜。

点歌台只做一件事：**把控制权搬到网页上**——扫码就点，投票切歌，到点自动安静。

## 两种场景，同一套东西

| | 🏢 办公室 | 🏠 家庭 |
|---|---|---|
| 谁在用 | 同部门 5~20 个同事，各坐各的工位 | 夫妻 / 父母 / 孩子，手机各拿各的 |
| 音箱在哪 | 公共区、茶水间、开放工位角落 | 客厅、厨房台面、儿童房 |
| 最痛的点 | 一个人连蓝牙霸占一下午；午休想安静却有人在放摇滚 | 老人不会用音乐 App；做饭两手油没法操作手机；孩子睡前要听故事 |
| 靠什么解决 | 投票切歌 + 3 人点赞插队 + 全员可用的停止 | 浏览器免安装 + 大字按钮 + 定时关闭 + 随机电台 |
| 一起用的人 | 十几个人同时开着页面，谁点的歌排到哪一目了然 | 三四个人，但经常是"一个人点、全家听" |

## 功能

| 模块 | 说明 | 谁最需要 |
|---|---|---|
| 搜歌点歌 | 搜歌名/歌手 → 点 `＋` 入队，自动排队；多家在线音源并发搜，曲库有的直接秒播 | 两边都要 |
| 本地曲库 | 播过的歌自动下载到 NAS，下次**秒播**，断网也能放；管理员可配置多个音乐扫描目录 | 🏠 家里 |
| 正在播放 | 封面、歌名、来源、点歌人、进度条、时长，多端实时同步 | 两边都要 |
| 投票切歌 | **票数 > 在线人数一半**才切，个别意见切不动整场 | 🏢 办公室 |
| ⏹ 停止 | **所有人都能按**，不要口令；掐断当前 + 清空全场队列 + 按住电台，并在聊天室喊一声是谁按的 | 🏢 办公室 |
| 队列点赞前挪 | 每首歌一个 `👍 x/N`：**N 个不同的人**点赞才往前挪一位（默认 3 人），挪完清零；一人一票可撤 | 两边都要 |
| 🎤 点歌打榜 | 按**自己曲库的播放次数**聚合歌手，播得最多的排前面（Top 30）；点一位就把他/她的热歌拉出来直接点 | 两边都要 |
| 随机电台 | 队列播空后自动从本地曲库接着放，不重复、不联网 | 🏠 家里 |
| 定时关闭 | 5 分钟后 / 今晚 23:30 / 每天 23:30，到点静音但**不清队列** | 两边都要 |
| 聊天室 | 系统播报（谁点了什么、谁切了歌）+ 自由聊天 + 在线人数 | 🏢 办公室 |
| 昵称门禁 | 进门必须起一个唯一昵称（全场认人，不认浏览器），闲置 7 天自动释放 | 两边都要 |
| 曲库管理 | 删除单曲、重新扫描；支持添加多个音乐文件夹；所有下载都落在自己的机器上 | 🏠 家里 |
| 📱 扫码点歌 | 手机扫二维码进**专做的手机页**：只有「点歌 + 待播」两屏，昵称自动领取 | 两边都要 |
| 📺 电视大屏 | `/tv` 只读看板给客厅电视/投影长期挂着；也可以装 41 KB 的 Android TV APK，开机自启、断网自愈 | 🏠 家里 |
| 格式自适应 | 音箱原生支持的格式**原样直通**（保住无损），放不了的自动转码：无损源转 FLAC（不压音质），有损源转 192k mp3；直通失败还会自己降一级重推 | 🏠 家里 |
| 局域网 / 外网自动切换 | 手机会自己探测当前能不能连到内网，能就连内网、不能就走外网地址，不用换二维码 | 两边都要 |

**为什么非要"昵称"和"投票"？**
办公室里最容易出现的两种破坏者是"一个人开三个标签页刷票"和"一个人连着切十首"。
所以：票只认**服务端认过的昵称**（不是浏览器 cookie，换标签页不涨票），切歌要**过半**，插队要**3 个不同的人**。

## 界面

主界面三列：左列舞台（正在播放的黑胶+封面+歌名+投票行）、中列流水（待播队列+点歌打榜）、右列环境（下班倒计时+聊天室）。顶栏搜索框就是点歌入口（按 `/` 聚焦）。

![点歌打榜：按曲库播放次数排的歌手，点头像直接听这个歌手](docs/screenshots/singer.png)

### 📱 手机扫码点歌

扫码进的是专门做的 `m.html`：只有**点歌**和**待播**两屏，大按钮拇指够得着。进来自动领昵称，内外网自动切换，不用改代码填 IP。

![手机点歌页](docs/screenshots/mobile.png)

> 微信内置浏览器有时拦 `http://192.168.x.x`，扫不开就换系统浏览器。

### 📺 电视大屏（`/tv`）

只读看板：左边黑胶+正在播放，右边待播列表+扫码二维码。0 个可交互元素，遥控器按不坏。也可以装 Android TV APK（Releases 页下载），全屏常亮、开机自启、断网自愈。

![电视大屏](docs/screenshots/tv.png)

### 🗂️ 飞牛 fnOS 应用

不想用 Docker？飞牛应用中心直接装 `XiaoaiJukebox.fpk`（Releases 页下载），启停升级交给飞牛管。和 Docker 版同一套代码，但**不能同跑**（都占 58092）。

## 它是怎么跑的

```
   手机 / 电脑浏览器 ──HTTP──► jukebox（Node，单文件，:58092）
                              │  MIoT/UBus 下发指令
                              ▼
                        小爱音箱 L17A ◄── 自己来拉 /audio/<file>
                              │
                              ▼
                        account.xiaomi.com（登录拿 token）
```

引擎在进程内直连小米官方接口，不依赖任何第三方播放服务。2026-12-08 起去掉了 songloft/xiaomusic 依赖。

## 安装

只有一次：**拿到代码 → 起一个容器（或装一个飞牛应用）→ 网页上登录一次小米账号**。全程约 10 分钟，不需要任何第三方服务。

### 准备清单

| 需要什么 | 说明 |
|---|---|
| 一台 7×24 开着的机器 | NAS、软路由、旧笔记本、迷你主机都行。三选一：装 Docker、用 Node ≥ 18 裸跑、或者飞牛 fnOS 直接装 `.fpk`（见「方式 C」） |
| 一台小爱音箱 | 米家里能正常播放。Sound Pro / L17A 实测最稳，其它型号见「已知限制」 |
| 一个**小米账号** | 就是米家 App 登录的那个。音箱必须在这个账号下 |
| 一个固定内网 IP | 建议路由器里做 DHCP 保留，否则重启换 IP 后音箱就拉不到音频了 |
| 手机 / 电脑 | 浏览器打开网页就能点歌，不用装任何 App |

> 只需要一个端口：**58092**。音箱要能访问到它（同一局域网，或已做端口映射）。

### 第 1 步：下载点歌台

```bash
git clone https://github.com/ziyang89/xiaoai-jukebox.git
cd xiaoai-jukebox
```

不想用 git：仓库页面点 **Code → Download ZIP**，解压一样能用。

### 第 2 步：启动

三种方式任选一种：**A** Docker Compose、**B** 直接裸跑 Node、**C** 飞牛应用中心装 `.fpk`（不碰命令行，步骤见下方「方式 C」）。

**方式 A：docker compose（推荐）**

```bash
cp .env.example .env
```

打开 `.env`，只改这一行（其余保持默认）：

```ini
# 你机器的内网 IP —— 音箱必须能访问到这个地址
JB_PUBLIC_BASE=http://192.168.1.100:58092
```

```bash
docker compose up -d          # 首次会构建镜像，一两分钟
docker compose logs -f        # 看到 listening on 58092 就起来了
```

> 小米账号**不写在 `.env` 里**：那等于明文进版本库、进 `docker inspect`。第 3 步在网页上填一次就够，凭据落在数据卷里。
> 一定要预置也可以，用 `JB_MI_USER` / `JB_MI_PASS` / `JB_MI_DEVICE`。

**方式 B：直接裸跑 Node（零依赖，不用装任何包）**

```bash
cd jukebox
cp config.example.json config.json    # 改 publicBase；账号留给网页向导填
JB_CONFIG=./config.json node server.js
```

> 开机自启：Docker 已写 `restart: always`；裸跑就用 systemd、群晖「任务计划」、fnOS「开机启动」挂一条 `node server.js`。

**数据放哪**：`data/music` 存音频文件（给几十 GB 够用很久），`data/jukebox` 存昵称/聊天/曲库索引/凭据/小米登录态——**要备份的就是这个目录**。

### 第 3 步：网页上登录小米账号（只有第一次）

浏览器打开 `http://<内网IP>:58092`。引擎还没配时，页面会自动跳 **初始化向导**（顶栏 ⚙ 里随时能重进）：

| 步 | 做什么 |
|---|---|
| ① 登录 | 填小米账号（手机号 / 邮箱）+ 密码。碰到图形验证码或短信 / 邮箱二次验证，向导里都能过 |
| ② 选音箱 | 列出这个账号下的设备，挑一台。留空也行 —— 会自动选在线的 Sound Pro（L17A） |
| ③ 完成 | 立刻试连一次，通了才写盘；密码写错不会把已有配置弄坏 |

> 账号密码只发给服务端，**不回传页面**、不进日志；落在 `<数据目录>/runtime-config.json`，容器重建不丢。
> 换账号 / 换音箱：⚙ → 「重新配置」重走一遍。

### 第 4 步：设管理员口令

顶栏 **⚙** → **🔒 解锁管理员** → 设置口令。这个口令**只管四件事**：直接切歌、昵称占用管理、音源凭据、随机电台开关。普通点歌、投票、点赞、按停止，**都不需要口令**。

口令只存 `sha256(salt::pin)` 哈希、不下发；忘了就删掉 `<数据目录>/admin.json` 重新设。

> **音源凭据是可选项。** 不填也能搜能放——默认只走各平台无需账号的公开接口，代价是曲库完整度与音质有限。要用自己账号的权益，就在 🔒 → 音源设置里填一次；凭据只落在你自己的 `runtime-config.json`，不进代码、不进镜像、不进仓库。

### 方式 C：飞牛 fnOS 原生应用（不用 Docker）

飞牛应用中心里点几下就装完，不碰命令行。**前提是应用中心里已经有 `Node.js v22`**（应用商店搜「Node.js」装上），否则安装时会提示缺依赖。

1. 从 [Releases](https://github.com/ziyang89/xiaoai-jukebox/releases/latest) 下载 `XiaoaiJukebox.fpk`
2. 飞牛 Web 界面 → **应用中心** → 右上角「本地安装」→ 选这个 `.fpk`
3. 向导里确认依赖（`Node.js v22`）→ 选存储卷（一般 `vol1`）→ 装完
4. 桌面会出现「小爱点歌台」图标，**先别急着点开**：应用中心 → 小爱点歌台 → 设置 → **授权目录**，选你放歌的文件夹（例如 `/vol1/docker/xiaoai-dj/Music`）
5. 再打开应用，和第 3、4 步一样走向导：登录小米账号 → 选音箱 → 设管理员口令

**三个最容易踩的**

| 坑 | 表现 | 怎么处理 |
|---|---|---|
| 和 Docker 版同时跑 | 应用起不来 / 端口被占用 | 二选一。先 `docker stop xiaoai-jukebox`（compose 部署就 `docker compose down`）再启动应用 |
| 没授权音乐目录 | 能开、能登录，但**搜不到本地歌** | 回第 4 步授权；未授权时它只用自己的空 `music/` 目录占位 |
| 从 Docker 版迁过来 | 队列、昵称、登录态不会自动搬 | 曲库改指向原来那个卷；运行时数据手工拷：把旧 `data/jukebox/*` 复制到飞牛数据目录 `@appdata/XiaoaiJukebox` |

数据在哪：运行时数据（队列、曲库索引、小米登录态、音源凭据）在 `@appdata/XiaoaiJukebox`，配置在 `@appconf/XiaoaiJukebox/config.json`，**应用中心升级不会覆盖**。要备份就备份这两个目录。包内部的构建、签名、环境变量映射见 [`fnapp/README.md`](fnapp/README.md)。

### 📺 电视大屏 APK

从 [Releases](https://github.com/ziyang89/xiaoai-jukebox/releases/latest) 下载 `xiaoai-jukebox-tv.apk`，U 盘拷入电视安装，或用 `adb install` 安装。

首次启动会弹框让你填一次点歌台地址（示例 `http://192.168.1.100:58092/tv`），填完记住；之后长按遥控器「确定」可改。详见 [`tv-app/README.md`](tv-app/README.md)。

### 从旧版本升级（重要）

2026-12-08 起**不再依赖 songloft / xiaomusic**，引擎改为直连小米官方接口。升级时注意三件事：

1. 旧的 `engine.type` / `engine.base` / `engine.prefix` 字段会被直接忽略，不用手动删；
2. ⚠️ 但 `engine.username` / `engine.password` 这两个键名**沿用**，旧值（播放引擎的 admin 账号）会被当成**小米账号** —— 升级后第一次打开必然登录失败，**必须走一遍向导重填**；
3. songloft 容器可以停掉甚至卸载，点歌台不再找它。

### 装完自己验一遍

```bash
curl http://192.168.1.100:58092/api/health     # {"ok":true,"engine":"mina",...}
curl http://192.168.1.100:58092/api/state      # engineOk 应为 true
```

页面上再确认三件事：点一首歌几十秒内出声、进度条在走（不是卡 0:00）、手机和电脑看到的队列同步。
更细的排障信息（判定依据、音源状态、最近日志）都在 `http://<内网IP>:58092/api/diag`，不用登机器看日志。

### 常见问题

| 现象 | 原因 | 怎么修 |
|---|---|---|
| 页面打不开 | 端口没映射 / 防火墙拦了 | `docker compose ps` 看端口；NAS 防火墙放行 58092 |
| 向导登录失败 | 账号密码错 / 需要验证码 | 先在米家 App 里确认能登录；向导支持图形验证码与短信验证 |
| 连上了但音箱没声 | 音箱不在这个账号下 / device_id 选错 | ⚙ → 重新配置重选设备；确认 `publicBase` 是 NAS 内网 IP |
| 点了歌一直「排队中」 | 音源取链失败 | 看 `/api/diag`，音源处于熔断/凭据过期状态就重填一次凭据 |
| 重启路由器后不能用了 | 机器 IP 变了 | 做 DHCP 保留，并同步改 `.env` 里的 `JB_PUBLIC_BASE` |
| 音量太大/太小 | 默认 15 | 顶栏 🔈 临时调；长期改 `JB_VOLUME`（办公室 20~30，家里 10~15） |
| 想放公网给朋友用 | — | **别这么做**，没有 HTTPS 也没有账号体系，等于把点歌台交给所有人 |

## 配置

完整示例见 [`jukebox/config.example.json`](jukebox/config.example.json)，常用项：

| 键 | 默认 | 说明 |
|---|---|---|
| `port` | 58092 | 网页端口 |
| `publicBase` | 自动探测 | **音箱能访问到的**本服务地址，写内网 IP |
| `engine.username` / `engine.password` | — | **小米账号**（手机号 / 邮箱），直连 `account.xiaomi.com` |
| `engine.deviceId` | 自动 | 指定音箱的 Mina deviceID；留空自动挑在线的 Sound Pro（L17A） |
| `online.order` / `online.enabled` | 全开 | **在线音源**：点歌时先问谁、后问谁，以及单独开关某一家。⚙ 设置里点一下就行，不用改文件；取到的链接一律先本地校验（时长 / 格式），试听片段与付费内容直接跳过 |
| `volume` | 15 | 音量（0–100），`forceVolume` 开启时每首歌都拉回这个值 |
| `autoRadio` | true | 队列空了自动续播本地曲库 |
| `sleepMaxMin` | 720 | 定时关闭最长可设多少分钟 |
| `queueTopNeed` | 3 | 几个人点赞才能往前挪一位 |
| `commute` | `{enabled:true, start:"09:00", end:"18:00"}` | 右栏「离下班」倒计时卡：上下班时间，`enabled:false` 整张隐藏。网页 ⚙ 设置里就能改 |

所有键都能用环境变量覆盖（`JB_PORT` / `JB_VOLUME` / `JB_MI_USER` / `JB_MI_PASS` / `JB_MI_DEVICE` …）。

## 适合 / 不适合

**适合**：一个固定空间 + 一台小爱音箱 + 一群人长期共用（办公室、家）；有 NAS 或常开小机器，愿意花半小时折腾一次；想要"点歌无门槛、切歌有秩序"的氛围。

**不适合**：酒吧 / 门店 / 活动场地这类**陌生人环境**——没有账号体系，谁进内网谁都能点；想直接暴露到公网给朋友用；完全不想碰命令行的人（至少要能跑一条 `docker run`）。

## 安全与隐私

- **凭据不写进代码、不进镜像**：音源凭据、管理员口令只存在 `<dataDir>/runtime-config.json` 和 `admin.json` 里，都在你自己的磁盘上；
- **管理员口令只存哈希**：`sha256(salt::pin)`，服务端不下发、日志不打印；
- **不往外发数据**：没有账号体系、没有埋点、没有云服务，所有请求只在你家/公司局域网里；
- **默认只在内网**：没有任何账号体系，谁连上谁就能点。想在外网也能点，就自己加一层端口映射或反代（手机页已经支持自动内外网切换），**但请务必配合 VPN 或反代鉴权**，不要裸奔在公网；
- 办公室里请把它放在**可信内网**（员工网）而不是访客 WiFi；
- **所有接受路径的接口都在后端校验**（`lib/file-policy.js`），不把请求参数直接交给文件操作：
  只接受未编码的绝对路径（含 `%`、控制字符一律拒绝）、拦截 `..` 穿越、`realpath` 后再判断是否落在授权目录内（按完整目录边界，`/share` 不会放行 `/share-other`）、并逐段拒绝符号链接；授权目录本身必须是 `/vol*` 存储卷下的真实目录。删除单曲只允许删「索引里且有授权」的文件，并需管理员口令。
  （说明：本项目是**应用级授权 + 管理员口令**的单管理员模型，不区分飞牛多用户 ACL —— 能进管理员的人就能操作该应用已授权的目录。）

## 已知限制

- **音箱型号差异**：Sound Pro（L17A）实测最稳，其它型号走不同 MIoT 接口，行为未必一样；
- **在线音源是公开接口**：会限流、会突然不可用，有本地缓存兜底，取到的链接一律先本地校验；
- **进度条靠挂钟推算**：音箱回报的播放状态经常给假数据，代码只信挂钟和已推字节数；
- **「连接断了」≠「歌停了」**：音箱会先把整首歌拉到本地再播，重推判据看已推字节比例；
- **哪种格式能直通，取决于你的音箱**：Sound Pro / L17A 实测支持 FLAC 但**解不了 ALAC**（`.m4a` 里装 ALAC 会「推过去没声音」）。应用按容器内编码分流：`aac` 直通、`alac` 转码；机型不同可用 `JB_DIRECT_FORMATS` 调整；
- **转码依赖 ffmpeg**：Docker 镜像已内置；裸跑 Node 需自行安装（`/api/health` 的 `ffmpeg` 字段可查）。没有它时非直通格式会退化为直接推流，可能无声。

## 目录结构

```
jukebox/
  server.js              后端全部逻辑（零依赖，单文件，约 9200 行）
  public/index.html      大屏界面（单文件，无构建）
  public/m.html          手机点歌页（单文件，扫码进的就是它）
  public/tv.html         电视大屏（单文件，只读看板，含扫码点歌二维码）
  public/manifest.json   加到主屏幕用的图标与名称
  lib/qrcode.js          服务端二维码生成（MIT，内嵌，不引 npm 包）
  lib/music-meta.js      曲目元信息：FLAC/ID3v2/M4A 标签 + 容器编码识别 + 文件名双向判别
  lib/audio-transcode.js 音频转码：按机型能力选直通/转码，mp3 与无损 FLAC 两种目标
  lib/file-policy.js     文件访问策略：路径规范化、授权目录、符号链接与穿越拦截
  config.example.json    配置模板
  Dockerfile
  tests/                 47 个自测脚本（含 mock 音箱 / mock 音源）
  README.md              实现细节、踩坑记录、调试手册
fnapp/                   飞牛 fnOS 应用包源码（manifest / cmd 启停脚本 / app 代码）
tv-app/                  Android TV APK 源码（build.ps1 一步出包，不依赖 Gradle）
tools/static-server.js   本地预览用的静态服务（无任何后端依赖）
docs/screenshots/        README 里的界面截图
CHANGELOG.md             版本更新记录
```

## 测试

不需要真音箱、也不需要真音源，全程 mock：

```bash
cd jukebox
node tests/smoke.js             # 基础链路（含 mock 音箱与 mock 音源）
node tests/chat-vote.js         # 聊天室 + 投票切歌
node tests/unit-decide.js       # 判尾决策（纯函数）
node tests/status-smooth.js     # 进度平滑与挂钟校准
node tests/converge-track.js    # 跨曲状态不污染、残留进度不吃钩
node tests/ui-check.js          # 前端结构断言
```

全量 47 个脚本与真机验收脚本见 [`jukebox/README.md`](jukebox/README.md) 第六节。

## 更新日志

完整记录见 [CHANGELOG.md](CHANGELOG.md)。最近一版 **2.3.7（2026-12-10）**：曲库改为递归扫描子目录并支持多音乐目录；曲目识别改成「标签优先 + 文件名双向判别」，`歌手 - 歌名` 与 `歌名 - 歌手` 两种写法都能认对，旧曲库自动修正；授权音乐目录后刷新页面即生效，不用重启；播放按音箱能力分流 —— `flac` 原样直通保住无损，ALAC/WAV 转 FLAC，音箱放不出时自动降级重推。Docker 构建文件与飞牛应用源码同步更新，签名 FPK 见 [GitHub Releases](https://github.com/ziyang89/xiaoai-jukebox/releases)。

## 致谢

这个项目站在前人的肩膀上。没有下面这些项目，它不会存在：

- **[xiaomusic](https://github.com/hanxi/xiaomusic)** —— 最早把「用程序控制小爱音箱放歌」这件事跑通的开源项目，本项目的源头。我们的音箱控制、状态回读，以及「拿音箱上报的数据当事实会踩坑」这些经验，最初都是从它这里学到的。项目现已停止维护，停更公告里把我们列为推荐的社区接力项目之一——受宠若惊，也谢谢这份信任 🙏
- **[Songloft](https://github.com/songloft-org/songloft)** —— **本项目的第一个播放引擎**。从 1.0 到 1.3，「出声」这件事整个交给它；它还提供曲库、歌单、插件体系等一大堆能力，我们只用了音箱控制这一小块。**2026-12-08 起点歌台改为直连小米官方接口，不再依赖任何第三方播放服务** —— 但这一年摸清这台音箱脾气的经验，几乎都来自它。
- **[TrackFerry](https://github.com/madrays/trackferry)** —— 同类项目里的集大成者。本项目 1.3.0 的**多音源**与**榜单**两块功能，思路直接来自它；它那份把每个来源、每一步耗时都摊开给你看的「流转」设计，也是我们排障思路的参照。

## 相关项目

如果这个小工具不合用，下面两个值得看看——它们比我们做得大得多：

<table>
<tr>
<td width="50%" align="center" valign="top">
<a href="https://github.com/madrays/trackferry"><img src="https://raw.githubusercontent.com/madrays/trackferry/main/docs/images/hero.webp" alt="TrackFerry" width="100%"></a>
<h3>⛴️ TrackFerry</h3>
<sub>掌控喇叭的神 · 家里的喇叭谁来放</sub>
<br><br>
<a href="https://github.com/madrays/trackferry"><img src="https://img.shields.io/github/stars/madrays/trackferry?style=flat-square&logo=github&label=Stars&labelColor=142c38&color=f8c27e" alt="TrackFerry 星标"></a>
<img src="https://img.shields.io/badge/Go-142c38?style=flat-square&logo=go" alt="Go">
</td>
<td width="50%" align="center" valign="top">
<a href="https://github.com/songloft-org/songloft"><img src="https://raw.githubusercontent.com/songloft-org/songloft/main/docs/public/social-preview.png" alt="Songloft" width="100%"></a>
<h3>🎵 Songloft</h3>
<sub>插件化、无广告的免费音乐服务器</sub>
<br><br>
<a href="https://github.com/songloft-org/songloft"><img src="https://img.shields.io/github/stars/songloft-org/songloft?style=flat-square&logo=github&label=Stars&labelColor=142c38&color=8fd3d6" alt="Songloft 星标"></a>
<a href="https://songloft.hanxi.cc/"><img src="https://img.shields.io/badge/%E6%96%87%E6%A1%A3-songloft.hanxi.cc-b7e4c7?style=flat-square&labelColor=142c38" alt="Songloft 文档"></a>
</td>
</tr>
<tr>
<td valign="top">

- 🗣️ 对小爱说一声就能点，听得懂歌名、歌手、歌单、收藏
- 📚 自己接飞牛、Navidrome、Jellyfin、Emby，也能扫音乐文件夹
- 📺 有 Android TV 端，大屏点歌、看歌词
- 🔊 多台音箱各放各的，还能在设备之间接力
- 🏠 接 Home Assistant，每只音箱都是一个播放器

</td>
<td valign="top">

- 📚 自己就是曲库，管本地音乐，也能放视频
- 🧩 插件随便装，功能比我们多得多
- 📱 安卓、iOS、Windows、macOS、鸿蒙都有原生客户端
- 📺 还有 Kodi 插件，Xbox、Apple TV 上也能听
- 🎒 手机上不用服务器也能直接放

</td>
</tr>
</table>

怎么选？

| | 🎤 小爱点歌台 | ⛴️ TrackFerry | 🎵 Songloft |
| --- | --- | --- | --- |
| 主要管 | 一只音箱大家一起点 | 家里的喇叭谁来放 | 一整套音乐服务器 |
| 歌从哪来 | 在线搜索，播过的存到本地 | 接现成的飞牛、Navidrome、Jellyfin、Emby、文件夹，没有再去网上找 | 自己管本地曲库，插件扩展 |
| 在哪用 | 网页，扫码就进 | 网页 + Android TV | 全平台原生客户端 + Kodi |
| 依赖 | 独立运行，直连小米云（要一个小米账号） | 独立运行，自带音箱控制 | 独立运行 |
| 适合 | 办公室，或一家人抢一只音箱 | 想让小爱、电视、功放乖乖听话 | 想要功能多、客户端全 |

## 许可

[MIT](LICENSE)。各在线音乐平台、小爱音箱的相关权利归各自厂商所有；
本项目只做局域网内的个人使用，**不要用于商业用途，也不要拿来批量抓取**。
