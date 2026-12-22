# 小爱点歌台 · 飞牛 fnOS 应用包

把点歌台装成飞牛 fnOS 的原生应用，不需要 Docker，直接在应用中心管理。

---

## 快速安装

### 方式一：直接用预构建的 .fpk

1. 从 [GitHub Releases](https://github.com/ziyang89/xiaoai-jukebox/releases/latest) 下载已签名的 `XiaoaiJukebox-2.6.12.fpk`（或从源码构建，见下方）
2. 打开飞牛 Web 界面 → **应用中心** → 右上角「本地安装」→ 选择 `.fpk` 文件
3. 安装向导中确认依赖（`Node.js v22` 已安装则直接下一步）
4. 选存储卷（vol1）→ 完成安装

装完桌面出现「小爱点歌台」图标，点击后在独立浏览器页面打开 `http://NAS_IP:58092`。

### 方式二：从源码构建

```bash
# 1. 下载 fnpack（Windows 示例）
curl -L -o fnpack.exe https://static2.fnnas.com/fnpack/fnpack-1.3.4-windows-amd64

# 2. 在 fnapp/ 目录打包（需先导入开发者证书，本地测试可加 --nosign）
cd fnapp
fnpack build

# 3. 生成 XiaoaiJukebox.fpk，在应用中心安装
```

> 正式上架飞牛应用市场需要开发者证书，参考 https://developer.fnnas.com/docs/quick-started/app-signing/

---

## 首次配置

当前版本为 **2.6.12**：账号密码登录（首个注册为管理员，设置仅管理员可改，管理员账号不可删除），外网访问需账号登录且外网不可注册、每次开启确认风险；默认只监听局域网地址，IPv6 默认关闭；新增电视端只读看板与设备口令。

飞牛应用通过 `trim.file.getSharedAccessibleFolders` 获取应用已授权目录。请先在应用中心的应用设置中授权音乐文件夹；授权后回到点歌台刷新页面，应用会刷新目录列表，无需重启。网页中输入路径不能扩大系统授权范围。

目录管理、重扫和删除等管理操作要求管理员账号；文件操作限于系统授权目录及应用私有音乐目录，并校验真实路径。音箱拉流使用限时路径签名。

安装完成后，还需要两步：

### 1. 授权音乐目录

应用中心 → 小爱点歌台 → **设置** → 授权目录 → 选择存放音乐的文件夹（如 `/vol1/music`）

> 未授权时应用会自动在数据目录下创建空的 `music/` 文件夹，可以稍后再授权。

### 2. 连接小爱音箱

打开应用 → 右上角 ⚙ 设置 → 连接小爱音箱 → 填写小米账号和密码，选择设备。

---

## 目录结构

```
fnapp/
├── manifest                   # 应用元数据（名称、版本、依赖）
├── ICON.PNG                   # 128×128 应用图标
├── ICON_256.PNG               # 256×256 应用图标
├── config/
│   ├── privilege              # 进程权限（run-as: package，不用 root）
│   └── resource               # 共享目录授权 API Scope 声明
├── app/
│   ├── server.js              # 后端主服务（零 npm 依赖）
│   ├── lib/
│   │   ├── qrcode.js          # 二维码生成器（内嵌，MIT）
│   │   ├── music-meta.js      # 音频标签读取与歌名/歌手识别
│   │   ├── audio-transcode.js # ffmpeg 探测、格式策略与转码
│   │   └── file-policy.js     # 授权目录、真实路径与签名校验
│   ├── public/                # 前端页面（index / tv / m / setup）
│   └── ui/
│       ├── config             # 飞牛桌面入口配置
│       └── images/            # 桌面图标
├── cmd/
│   ├── main                   # 启停脚本（start/stop/status）
│   ├── install_callback       # 初始化数据目录 & 默认配置
│   ├── uninstall_init         # 卸载前停止进程
│   └── uninstall_callback     # 卸载清理（按用户选择决定是否删数据）
└── wizard/
    └── uninstall              # 卸载向导：保留数据 / 删除全部数据
```

---

## 卸载

在应用中心卸载时会弹出一张选择表：

| 选择 | 效果 |
|---|---|
| **保留数据**（默认） | 只移除应用本体；账号与登录态、曲库索引与播放统计、播放队列、已下载歌曲与转码缓存全部保留，重装后直接接着用 |
| **删除全部数据** | 上述内容一并清除（`@appdata` / `@appconf` 下本应用目录清空），重装后需要重新注册账号（首个账号自动为管理员）并重扫曲库 |

无论选哪一项，**你在应用设置里授权的音乐目录（原始歌曲文件）都不会被删除** —— 卸载脚本只操作应用自己的 `TRIM_PKGVAR` 与 `TRIM_PKGETC`，且删除前会校验目录名等于本应用名，避免变量异常时误删上层目录。

---

## 环境变量映射

飞牛系统注入的 `TRIM_*` 变量会被 `cmd/main` 映射成 `server.js` 认识的 `JB_*`：

| TRIM_* | JB_* | 说明 |
|---|---|---|
| `TRIM_SERVICE_PORT` | `JB_PORT` | 服务端口（固定 58092） |
| `TRIM_PKGVAR` | `JB_DATA_DIR` | 队列、曲库索引等运行时数据 |
| `TRIM_PKGETC` | `JB_CONFIG` | `config.json` 配置文件 |
| `TRIM_DATA_ACCESSIBLE_PATHS`（第一段）| `JB_MUSIC_DIR` | 音乐目录 |
| `TRIM_DATA_ACCESSIBLE_PATHS`（其余段）| `JB_EXTRA_MUSIC_DIRS` | 额外扫描目录，不作为主下载目录 |

**原 Docker 部署不受影响**：`JB_*` 变量的优先级没有变，Docker 版本继续用 `JB_*` 直接配置。

---

## 升级

**只改前端/后端逻辑**（不改 `manifest` 里的 `appname`）：

1. 修改源码
2. 使用开发者证书执行 `fnpack build`，或显式传入 `--key` 和 `--cert`；`--nosign` 仅用于本地调试
3. 应用中心 → 小爱点歌台 → 更新 → 上传新 `.fpk`

数据（队列、曲库索引、mina session、config.json）全在 `TRIM_PKGVAR` 和 `TRIM_PKGETC`，升级不丢失。

---

## 与 Docker 版本的关系

两者共用核心代码；目录授权、可访问路径和 ffmpeg 转码依赖随部署环境不同：

| | Docker 版 | 飞牛原生应用 |
|---|---|---|
| 安装方式 | 下载构建包，`docker compose up -d --build` | 应用中心手动安装签名 FPK |
| 管理界面 | Docker 管理页 / SSH | 飞牛应用中心 |
| 进程隔离 | 容器 | 专用 Linux 用户（package） |
| 数据目录 | 挂载卷 `/data` | `@appdata/XiaoaiJukebox` |
| 更新方式 | 重建容器 | 应用中心上传新包 |
