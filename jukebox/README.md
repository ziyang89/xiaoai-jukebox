# 小爱点歌台 · 运行与维护

安装、功能和使用说明见[项目首页](../README.md)，版本变化见[更新日志](../CHANGELOG.md)。

## 运行

需要 Node.js 22。Docker 镜像内置 ffmpeg；裸跑时请自行安装 ffmpeg，以支持格式转换。

```bash
cp config.example.json config.json
JB_CONFIG=./config.json node server.js
```

浏览器打开 `http://NAS_IP:58092`，先注册一个账号（第一个注册的账号自动是管理员），再按向导连接小爱音箱。

## 数据与备份

- `musicDir`：音乐文件目录，可配置多个扫描目录；子目录递归扫描。
- `dataDir`：运行配置、播放队列、曲库索引、聊天记录和登录状态。
- 升级前备份配置文件和数据目录；保留音乐目录。
- Docker 通过挂载卷持久化数据；飞牛应用的数据位置见[飞牛说明](../fnapp/README.md)。

请勿将真实运行配置、账号信息或数据目录提交到版本库。

## 曲库与播放

扫描优先读取音频标签，没有标签时按文件名推断歌名和歌手。本地文件通过索引点播；删除和重新扫描等管理操作只有管理员账号能调用。

应用按音箱兼容性选择原样播放或转码。默认允许 MP3、FLAC 直通；其他格式依赖 ffmpeg。可使用 `JB_DIRECT_FORMATS` 和 `JB_TRANSCODE_CACHE_MB` 调整兼容格式及缓存上限。

文件访问由 `lib/file-policy.js` 校验授权目录、真实路径、符号链接和路径穿越。飞牛中须先通过应用中心授权目录，再刷新网页。

## 诊断

`GET /api/health` 查看服务与播放引擎状态；`GET /api/state` 查看当前播放和队列。详细诊断需要管理员认证，请勿将含个人信息的诊断数据公开。

无声时先确认音箱设备、服务内网地址和文件格式；页面打不开时检查端口映射与防火墙。播放失败原因会显示在页面通知中。

## 回归测试

在本目录运行：

```bash
node tests/smoke.js
node tests/library.js
node tests/file-security.js
node tests/music-meta.js
node tests/audio-transcode.js
node tests/ui-check.js
node tests/chat-vote.js
node tests/unit-decide.js
node tests/status-smooth.js
```

布局截图工具为 `node tests/preview-layout.js`，产物位于 `tests/.preview/`。测试产物不应打入发布镜像。
