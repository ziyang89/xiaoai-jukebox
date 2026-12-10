# 小爱点歌台 · 飞牛 fnOS 应用包

把点歌台装成飞牛 fnOS 的原生应用，不需要 Docker，直接在应用中心管理。

---

## 快速安装

### 方式一：直接用预构建的 .fpk

1. 从 [GitHub Releases](https://github.com/ziyang89/xiaoai-jukebox/releases/latest) 下载已签名的 `XiaoaiJukebox-2.3.7.fpk`（或从源码构建，见下方）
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

2.2.8 恢复独立端口、访客点歌和随机电台，仅保留文件接口安全整改。修改曲库目录、扫描、删除等管理操作要求应用管理员口令。

曲库目录只能选系统已授权的目录或其子目录，以及应用自带音乐目录。请在应用中心授权目录后重启应用，网页输入目录不能扩大系统授权范围。

飞牛包启用 `JB_SECURE_FILES=1`，音频下载要求管理员认证或限时路径签名，保留小爱音箱兼容性。不使用统一网关、前端 SDK 或用户 ACL API。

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
│   └── resource               # 资源声明（暂无共享目录）
├── app/
│   ├── server.js              # 后端主服务（零 npm 依赖）
│   ├── lib/
│   │   └── qrcode.js          # 二维码生成器（内嵌，MIT）
│   ├── public/                # 前端页面（index / tv / m / setup）
│   └── ui/
│       ├── config             # 飞牛桌面入口配置
│       └── images/            # 桌面图标
├── cmd/
│   ├── main                   # 启停脚本（start/stop/status）
│   ├── install_callback       # 初始化数据目录 & 默认配置
│   └── uninstall_init         # 卸载前停止进程
└── wizard/                    # 空目录（fnpack 要求存在）
```

---

## 环境变量映射

飞牛系统注入的 `TRIM_*` 变量会被 `cmd/main` 映射成 `server.js` 认识的 `JB_*`：

| TRIM_* | JB_* | 说明 |
|---|---|---|
| `TRIM_SERVICE_PORT` | `JB_PORT` | 服务端口（固定 58092） |
| `TRIM_PKGVAR` | `JB_DATA_DIR` | 队列、曲库索引等运行时数据 |
| `TRIM_PKGETC` | `JB_CONFIG` | `config.json` 配置文件 |
| `TRIM_DATA_ACCESSIBLE_PATHS`（第一段）| `JB_MUSIC_DIR` | 音乐目录 |

**原 Docker 部署不受影响**：`JB_*` 变量的优先级没有变，Docker 版本继续用 `JB_*` 直接配置。

---

## 升级

**只改前端/后端逻辑**（不改 `manifest` 里的 `appname`）：

1. 修改源码
2. 重新 `fnpack build --nosign`
3. 应用中心 → 小爱点歌台 → 更新 → 上传新 `.fpk`

数据（队列、曲库索引、mina session、config.json）全在 `TRIM_PKGVAR` 和 `TRIM_PKGETC`，升级不丢失。

---

## 与 Docker 版本的关系

两者共用同一套 `server.js` + `public/`，功能完全一致。区别只在运行方式：

| | Docker 版 | 飞牛原生应用 |
|---|---|---|
| 安装方式 | `docker pull` / `docker-compose up` | 应用中心一键安装 |
| 管理界面 | Docker 管理页 / SSH | 飞牛应用中心 |
| 进程隔离 | 容器 | 专用 Linux 用户（package） |
| 数据目录 | 挂载卷 `/data` | `@appdata/XiaoaiJukebox` |
| 更新方式 | 重建容器 | 应用中心上传新包 |
