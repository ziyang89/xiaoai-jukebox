'use strict';
/**
 * 飞牛启动脚本的目录决策：config.json 里保存过 musicDir 时，不能被「第一段授权目录」顶掉
 * ------------------------------------------------------------
 * 线上反馈：授权了 USB 外接盘后重启，网页里设的下载目录变成了「授权的第一个文件夹」。
 * 根因在 cmd/main：它无条件把 TRIM_DATA_ACCESSIBLE_PATHS 的第一段导出成 JB_MUSIC_DIR，
 * 而 JB_MUSIC_DIR 在 loadConfig 里会覆盖 config.json —— 等于每次重启都把用户设置抹掉。
 *
 * 做法：拿一个假的应用目录（server.js 只打印收到的 JB_MUSIC_DIR）跑真实脚本，比较两种情况。
 *
 * 用法：node tests/launcher-dirs.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LAUNCHER = path.join(__dirname, '..', '..', 'fnapp', 'cmd', 'main');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
};

function runLauncher({ withConfigMusic }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jukebox-launcher-'));
  const pkgvar = path.join(root, 'var');
  const pkgetc = path.join(root, 'etc');
  const dest = path.join(root, 'app');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(pkgetc, { recursive: true });
  fs.mkdirSync(dest, { recursive: true });

  // 假 server.js：只把拿到的音乐目录打出来
  fs.writeFileSync(path.join(dest, 'server.js'),
    "console.log('MUSIC_DIR=[' + (process.env.JB_MUSIC_DIR || '') + ']');\n" +
    "console.log('EXTRA=[' + (process.env.JB_EXTRA_MUSIC_DIRS || '') + ']');\n");

  if (withConfigMusic) {
    fs.writeFileSync(path.join(pkgetc, 'config.json'), JSON.stringify({ musicDir: '/vol1/1000/我的音乐' }, null, 2));
  }

  const r = spawnSync('bash', [LAUNCHER, 'start'], {
    env: {
      ...process.env,
      TRIM_PKGVAR: pkgvar,
      TRIM_PKGETC: pkgetc,
      TRIM_APPDEST: dest,
      TRIM_SERVICE_PORT: '58999',
      TRIM_DATA_ACCESSIBLE_PATHS: '/vol9/usb-music:/vol9/other',
    },
    encoding: 'utf8',
    timeout: 15000,
  });

  // 等假进程把结果写进日志
  const logFile = path.join(pkgvar, 'jukebox.log');
  for (let i = 0; i < 50 && !(fs.existsSync(logFile) && /MUSIC_DIR=/.test(fs.readFileSync(logFile, 'utf8'))); i++) {
    spawnSync('node', ['-e', 'setTimeout(()=>{},100)']);
  }
  spawnSync('bash', [LAUNCHER, 'stop'], {
    env: { ...process.env, TRIM_PKGVAR: pkgvar, TRIM_PKGETC: pkgetc, TRIM_APPDEST: dest },
    encoding: 'utf8',
    timeout: 15000,
  });

  const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  const music = (log.match(/MUSIC_DIR=\[([^\]]*)\]/) || [])[1] || '';
  const extra = (log.match(/EXTRA=\[([^\]]*)\]/) || [])[1] || '';
  fs.rmSync(root, { recursive: true, force: true });
  return { music, extra, log, stderr: r.stderr || '' };
}

(() => {
  // ① 保存过配置 → 不能用授权列表覆盖
  const saved = runLauncher({ withConfigMusic: true });
  check('保存过 musicDir 时，授权列表不再覆盖它', saved.music === '', `JB_MUSIC_DIR=[${saved.music}]`);
  check('保存过 musicDir 时，也不注入额外扫描目录', saved.extra === '', `JB_EXTRA_MUSIC_DIRS=[${saved.extra}]`);

  // ② 首次安装（没有 config.json）→ 第一段授权目录当默认下载目录
  const fresh = runLauncher({ withConfigMusic: false });
  // 注意：开发机是 Windows，Node 会把 /vol9/... 当成相对路径拼上项目根目录；只要末尾一致就算对
  const tail = (v) => String(v).replace(/\\/g, '/').replace(/\/+$/, '');
  check('首次安装时用第一段授权目录', tail(fresh.music).endsWith('/vol9/usb-music'), `JB_MUSIC_DIR=[${fresh.music}]`);
  check('其余授权目录当额外扫描目录', tail(fresh.extra).endsWith('/vol9/other'), `JB_EXTRA_MUSIC_DIRS=[${fresh.extra}]`);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    console.error('失败项：\n  - ' + failed.map((f) => f.name).join('\n  - '));
    process.exitCode = 1;
  }
})();
