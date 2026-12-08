# ============================================================================
#  小爱点歌台 · 电视端 APK 构建
#  ---------------------------------------------------------------------------
#  不依赖 Gradle / Android Studio，只用 JDK + Android SDK 的三件工具：
#    aapt2（编译资源）→ javac（编译 Java）→ d8（转 dex）→ zipalign → apksigner
#
#  准备（只需一次）：
#    1. 装 JDK 21（Microsoft.OpenJDK.21 或任意 17+）
#    2. 下载 Android command-line tools，装好：
#         sdkmanager "platform-tools" "platforms;android-34" "build-tools;34.0.0"
#
#  用法：
#    pwsh -File build.ps1
#    pwsh -File build.ps1 -Sdk "D:\Android\Sdk" -JavaHome "C:\Program Files\Java\jdk-21"
# ============================================================================

param(
    [string]$Sdk = $env:ANDROID_HOME,
    [string]$JavaHome = $env:JAVA_HOME,
    [string]$OutDir = "$PSScriptRoot\build",
    [string]$AppName = "xiaoai-jukebox-tv"
)

$ErrorActionPreference = "Stop"
$proj = $PSScriptRoot

function Fail($msg) { Write-Host "✗ $msg" -ForegroundColor Red; exit 1 }
function Step($msg) { Write-Host "→ $msg" -ForegroundColor Cyan }

# ---------- 找 JDK / SDK ----------
if (-not $JavaHome -or -not (Test-Path "$JavaHome\bin\javac.exe")) {
    $cand = @(
        "C:\Program Files\Microsoft\jdk-21.0.13.103-hotspot",
        "C:\Program Files\Microsoft\jdk-17.0.13.11-hotspot"
    ) | Where-Object { Test-Path "$_\bin\javac.exe" } | Select-Object -First 1
    if (-not $cand) {
        $cand = Get-ChildItem "C:\Program Files\Microsoft" -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -like "jdk-*" -and (Test-Path "$($_.FullName)\bin\javac.exe") } |
            Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName
    }
    if (-not $cand) { Fail "找不到 JDK，请用 -JavaHome 指定（需要 bin\javac.exe）" }
    $JavaHome = $cand
}
$Javac = "$JavaHome\bin\javac.exe"
$Keytool = "$JavaHome\bin\keytool.exe"

if (-not $Sdk -or -not (Test-Path "$Sdk\platforms\android-34\android.jar")) {
    $cand = @(
        "$env:LOCALAPPDATA\Android\Sdk",
        "C:\Users\$env:USERNAME\AppData\Local\Temp\opencode\android\sdk",
        "$env:TEMP\opencode\android\sdk",
        "C:\Android\Sdk",
        "D:\Android\Sdk"
    ) | Where-Object { Test-Path "$_\platforms\android-34\android.jar" } | Select-Object -First 1
    if (-not $cand) { Fail "找不到 Android SDK（需要 platforms\android-34\android.jar），请用 -Sdk 指定" }
    $Sdk = $cand
}

$BuildTools = Get-ChildItem "$Sdk\build-tools" -Directory -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName
if (-not $BuildTools) { Fail "SDK 里没有 build-tools，先跑 sdkmanager `"build-tools;34.0.0`"" }

$Aapt2 = "$BuildTools\aapt2.exe"
$Zipalign = "$BuildTools\zipalign.exe"
$ApkSigner = "$BuildTools\apksigner.bat"
$D8 = "$BuildTools\d8.bat"
$AndroidJar = "$Sdk\platforms\android-34\android.jar"

Write-Host "  JDK        : $JavaHome"
Write-Host "  SDK        : $Sdk"
Write-Host "  build-tools: $(Split-Path $BuildTools -Leaf)"

# ---------- 清场 ----------
if (Test-Path $OutDir) { Remove-Item $OutDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path "$OutDir\gen", "$OutDir\classes", "$OutDir\dex" | Out-Null

# ---------- 1. 生成图标（纯代码画，仓库里不放二进制） ----------
Step "生成启动图标 / 电视横幅"
Add-Type -AssemblyName System.Drawing
function New-IconPng($size, $path, [bool]$round) {
    $bmp = New-Object System.Drawing.Bitmap $size, $size
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = "AntiAlias"
    $g.TextRenderingHint = "AntiAliasGridFit"
    $rect = New-Object System.Drawing.Rectangle 0, 0, $size, $size
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect,
        ([System.Drawing.Color]::FromArgb(255, 94, 234, 212)),
        ([System.Drawing.Color]::FromArgb(255, 124, 92, 255)),
        ([System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal)
    if ($round) {
        $p = New-Object System.Drawing.Drawing2D.GraphicsPath
        $r = [int]($size * 0.22)
        $p.AddArc(0, 0, $r * 2, $r * 2, 180, 90)
        $p.AddArc($size - $r * 2, 0, $r * 2, $r * 2, 270, 90)
        $p.AddArc($size - $r * 2, $size - $r * 2, $r * 2, $r * 2, 0, 90)
        $p.AddArc(0, $size - $r * 2, $r * 2, $r * 2, 90, 90)
        $p.CloseFigure()
        $g.FillPath($brush, $p)
        $p.Dispose()
    } else {
        $g.FillRectangle($brush, $rect)
    }
    # 白色音符 ♪
    $f = New-Object System.Drawing.Font "Segoe UI Symbol", ([float]($size * 0.52)), ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
    $sf = New-Object System.Drawing.StringFormat
    $sf.Alignment = [System.Drawing.StringAlignment]::Center
    $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
    $g.DrawString("♪", $f, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF 0, 0, $size, $size), $sf)
    $f.Dispose(); $sf.Dispose(); $brush.Dispose(); $g.Dispose()
    New-Item -ItemType Directory -Force -Path (Split-Path $path) | Out-Null
    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
}

$mipmaps = @{ "mdpi" = 48; "hdpi" = 72; "xhdpi" = 96; "xxhdpi" = 144; "xxxhdpi" = 192 }
foreach ($k in $mipmaps.Keys) {
    New-IconPng $mipmaps[$k] "$proj\res\mipmap-$k\ic_launcher.png" $true
}

# 电视横幅 320x180（Android TV 桌面图标用，国产盒子用不到也无害）
$bw = 320; $bh = 180
$bb = New-Object System.Drawing.Bitmap $bw, $bh
$bg = [System.Drawing.Graphics]::FromImage($bb)
$bg.SmoothingMode = "AntiAlias"
$bg.TextRenderingHint = "AntiAliasGridFit"
$brect = New-Object System.Drawing.Rectangle 0, 0, $bw, $bh
$bbr = New-Object System.Drawing.Drawing2D.LinearGradientBrush $brect,
    ([System.Drawing.Color]::FromArgb(255, 10, 12, 22)),
    ([System.Drawing.Color]::FromArgb(255, 24, 18, 56)),
    ([System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal)
$bg.FillRectangle($bbr, $brect)
$bglow = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(70, 94, 234, 212))
$bg.FillEllipse($bglow, -60, -70, 220, 220)
$bglow2 = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(60, 124, 92, 255))
$bg.FillEllipse($bglow2, 200, 40, 220, 220)
$bf = New-Object System.Drawing.Font "Microsoft YaHei", 26, ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
$bg.DrawString("小爱点歌台", $bf, [System.Drawing.Brushes]::White, 28, 62)
$bf2 = New-Object System.Drawing.Font "Microsoft YaHei", 13, ([System.Drawing.FontStyle]::Regular), ([System.Drawing.GraphicsUnit]::Pixel)
$bg.DrawString("电视显示端", $bf2, (New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(200, 163, 173, 200))), 30, 104)
$bf.Dispose(); $bf2.Dispose(); $bbr.Dispose(); $bglow.Dispose(); $bglow2.Dispose(); $bg.Dispose()
New-Item -ItemType Directory -Force -Path "$proj\res\drawable-xhdpi" | Out-Null
$bb.Save("$proj\res\drawable-xhdpi\tv_banner.png", [System.Drawing.Imaging.ImageFormat]::Png)
$bb.Dispose()

# ---------- 2. 编译资源 ----------
Step "aapt2 compile"
& $Aapt2 compile --dir "$proj\res" -o "$OutDir\res.zip"
if ($LASTEXITCODE -ne 0) { Fail "资源编译失败" }

# ---------- 3. 链接资源 + 清单 ----------
Step "aapt2 link"
& $Aapt2 link -o "$OutDir\base.apk" -I $AndroidJar --manifest "$proj\AndroidManifest.xml" `
    -R "$OutDir\res.zip" --java "$OutDir\gen" --auto-add-overlay
if ($LASTEXITCODE -ne 0) { Fail "资源链接失败" }

# ---------- 4. 编译 Java ----------
Step "javac"
$sources = @()
$sources += Get-ChildItem "$proj\src" -Recurse -Filter *.java | ForEach-Object { $_.FullName }
$sources += Get-ChildItem "$OutDir\gen" -Recurse -Filter *.java | ForEach-Object { $_.FullName }
& $Javac -nowarn -encoding UTF-8 --release 8 -classpath $AndroidJar -d "$OutDir\classes" $sources
if ($LASTEXITCODE -ne 0) { Fail "Java 编译失败" }

# ---------- 5. 转 dex ----------
Step "d8"
$classes = Get-ChildItem "$OutDir\classes" -Recurse -Filter *.class | ForEach-Object { $_.FullName }
& $D8 --release --min-api 21 --lib $AndroidJar --output "$OutDir\dex" $classes
if ($LASTEXITCODE -ne 0) { Fail "d8 失败" }

# ---------- 6. 把 classes.dex 塞进 APK ----------
Step "打包 classes.dex"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open("$OutDir\base.apk", "Update")
$old = $zip.GetEntry("classes.dex")
if ($old) { $old.Delete() }
[System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
    $zip, "$OutDir\dex\classes.dex", "classes.dex",
    [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
$zip.Dispose()

# ---------- 7. 对齐 ----------
Step "zipalign"
& $Zipalign -f 4 "$OutDir\base.apk" "$OutDir\aligned.apk"
if ($LASTEXITCODE -ne 0) { Fail "zipalign 失败" }

# ---------- 8. 签名 ----------
$ks = "$proj\keystore.jks"
if (-not (Test-Path $ks)) {
    Step "生成签名证书（只做一次，之后复用；换证书无法覆盖安装）"
    & $Keytool -genkeypair -v -keystore $ks -alias jukebox `
        -keyalg RSA -keysize 2048 -validity 10000 `
        -storepass jukebox123 -keypass jukebox123 `
        -dname "CN=Xiaoai Jukebox TV, OU=Home, O=Home, L=Home, ST=Home, C=CN"
    if ($LASTEXITCODE -ne 0) { Fail "生成签名证书失败" }
}

$apk = "$OutDir\$AppName.apk"
Step "apksigner sign"
& $ApkSigner sign --ks $ks --ks-key-alias jukebox `
    --ks-pass pass:jukebox123 --key-pass pass:jukebox123 `
    --v1-signing-enabled true --v2-signing-enabled true `
    --out $apk "$OutDir\aligned.apk"
if ($LASTEXITCODE -ne 0) { Fail "签名失败" }

# ---------- 9. 校验 ----------
Step "校验"
& $ApkSigner verify --print-certs $apk | Select-Object -First 3
& $Aapt2 dump badging $apk | Select-String -Pattern "package:|launchable-activity|sdkVersion|targetSdkVersion|application-label:" | ForEach-Object { "  " + $_.Line }

$size = [math]::Round((Get-Item $apk).Length / 1KB, 0)
Write-Host ""
Write-Host "✓ 出包完成：$apk（${size} KB）" -ForegroundColor Green
