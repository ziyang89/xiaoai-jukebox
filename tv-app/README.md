# 小爱点歌台 · 电视端 APK

电视端用于**全屏显示 `/tv` 页面**、保持常亮并在断线后自动重连；支持开机自启，具体受电视系统权限限制。
界面逻辑全在 `jukebox/public/tv.html` 里，这个 APK 只是个薄壳，
所以以后改样式、改排版只要更新服务端，**不用重新装 APK**。

---

## 一、构建

不需要 Android Studio，也不用 Gradle，只用 JDK + Android SDK 的三个工具。

### 1. 一次性准备

```powershell
# JDK 21（任选其一）
winget install --id Microsoft.OpenJDK.21 -e

# Android command-line tools：解压到 <SDK>\cmdline-tools\latest
# 然后装平台与构建工具
sdkmanager "platform-tools" "platforms;android-34" "build-tools;35.0.0"
```

> ⚠️ `build-tools;34.0.0` 的 d8 在本机会把「匿名内部类」编崩
> （`NullPointerException: String.length() ... parameter1 is null`），
> 用 **35.0.0 或更新**。脚本会自动挑版本号最大的那个 build-tools。

### 2. 出包

```powershell
$env:ANDROID_HOME = "C:\path\to\Sdk"
$env:JAVA_HOME    = "C:\Program Files\Microsoft\jdk-21.0.13.103-hotspot"
pwsh -File tv-app\build.ps1
```

产物：`tv-app/build/xiaoai-jukebox-tv.apk`

脚本会自动做：生成图标/横幅 → aapt2 编译资源 → 链接 → javac → d8 →
塞 classes.dex → zipalign → apksigner 签名 → 校验。

首次构建会自动生成 `tv-app/keystore.jks`（口令 `jukebox123`）。
**这个文件要留着**：以后发新版必须用同一张证书，否则电视上装不上去（会提示签名冲突），
只能先卸载再装。

---

## 二、装到电视

任选一条：

| 方式 | 做法 |
|---|---|
| U 盘 | 把 `xiaoai-jukebox-tv.apk` 拷到 U 盘 → 插电视 → 用自带的「文件管理 / 应用安装」打开 |
| 局域网 | 电视浏览器打开 `http://<NAS-IP>:58092/apk` 直接下载安装 |
| adb | `adb connect <电视IP>:5555` → `adb install -r xiaoai-jukebox-tv.apk` |

装完桌面上会出现「小爱点歌台」，图标是青紫渐变 + 音符。

### 首次启动填哪个地址

不再写死任何地址：第一次打开会弹输入框，填一次就记住（示例 `http://192.168.1.100:58092/tv`），填完直接进入全屏看板，之后不会再问。

要换地址，二选一：

- **遥控器长按「确定」键**（或按「菜单」键）→ 弹出输入框改地址，存下来下次还用它
- 命令行：`adb shell am start -n com.xiaoai.jukebox.tv/.MainActivity -e url http://1.2.3.4:58092/tv`

---

## 三、遥控器约定

| 按键 | 行为 |
|---|---|
| 方向键 / 确定 | 页面是只读的，按了不会有任何副作用 |
| 长按确定 / 菜单键 | 修改点歌台地址 |
| 返回（2 秒内连按两次） | 退出应用 |

这样设计是为了防止客人拿遥控器乱按把画面退出或跳走。

---

## 四、开机自启

`BootReceiver` 监听 `BOOT_COMPLETED` / `QUICKBOOT_POWERON`，开机后直接拉起画面。

- 国产电视盒子（Android 7~11）一般直接生效
- 如果没生效：在电视的「自启动管理 / 后台管理」里把「小爱点歌台」加到白名单
- Android 10+ 原生 Android TV 会限制后台启动 Activity，这种情况需要手动点开一次

---

## 五、断网之后

连不上服务端时，Shell 会盖一层原生提示（不走网页，所以哪怕 WebView 白屏也能看到）：

> 正在连接点歌台… / 连不上，5 秒后自动重试

每 5 秒自动重连，服务端一恢复画面就回来，不需要人管。

---

## 六、排查

| 现象 | 原因 / 处理 |
|---|---|
| 装了打不开，闪退 | 极少见；`adb logcat -s AndroidRuntime` 看堆栈 |
| 白屏但没提示 | 电视浏览器内核过旧；进电视「应用管理」更新 `Android System WebView` |
| 画面被切边 | `tv.html` 里 `.stage{padding:4vh 3.6vw}` 是过扫描安全区，可再加大 |
| 二维码扫不动 | 二维码地址优先使用 `/api/state` 的 `qrBase`，未设置时使用 `publicBase`；请配置为手机能访问的地址 |
| 覆盖安装失败 | 换了签名证书。先 `adb uninstall com.xiaoai.jukebox.tv` |

---

## 七、目录

```
tv-app/
  AndroidManifest.xml              清单（权限、单 Activity、开机广播）
  build.ps1                        一键出包脚本（顺带用代码画图标）
  src/com/xiaoai/jukebox/tv/
    MainActivity.java              全屏 WebView + 断线重连 + 改地址
    BootReceiver.java              开机自启
  res/values/                      名称、配色、主题
  res/mipmap-*/ic_launcher.png     构建时生成
  res/drawable-xhdpi/tv_banner.png 构建时生成（Android TV 桌面横幅）
  build/                           产物
  keystore.jks                     签名证书（保留，勿删）
```
