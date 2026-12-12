'use strict';
/**
 * 启动容错：配置里的目录失效（外接硬盘拔了 / 卷没挂上 / 被取消授权）时，应用必须还能起来
 * ------------------------------------------------------------
 * 线上反馈：「添加外置硬盘目录后应用无法启动」。
 * 根因：启动流程用 createFilePolicy(policyRoots) 建策略，一个目录 realpath 失败就整体抛错，
 * main() reject → 进程退出 → 飞牛里显示"未启动"，重启也一样（配置还在）。
 *
 * 这里验证两种最坏情况：
 *   ① 主下载目录指向已拔掉的外接盘，且没有别的授权目录 → 回落到 <dataDir>/music，服务照常起
 *   ② 授权目录列表里混着坏目录 + 好目录 → 好的照用，坏的只 warn
 *
 * 用法：node tests/startup-dirs.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const NODE = process.execPath;
const SERVER = path.join(__dirname, '..', 'server.js');

async function boot({ port, config, env = {}, label }) {
  const child = spawn(NODE, [SERVER], {
    env: { ...process.env, JB_CONFIG: config, JB_PORT: String(port), JB_ADMIN_PIN: 'startup-test-pin', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (b) => (logs += b));
  child.stderr.on('data', (b) => (logs += b));
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(base + '/api/health')).ok) { ready = true; break; }
    } catch { /* 还没起来 */ }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return { child, base, ready, logs, label };
}

async function stop(ctx) {
  if (ctx.child.exitCode === null) ctx.child.kill();
  await new Promise((r) => (ctx.child.exitCode !== null ? r() : ctx.child.once('exit', r)));
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jukebox-startup-'));
  const dataDir = path.join(dir, 'data');
  // 模拟"外接盘没挂上"：把一个普通文件当父目录，mkdir 必然失败（ENOTDIR），
  // 等价于线上 /volN 不存在或只读挂载时 mkdir 抛 EROFS 的情形
  const blocker = path.join(dir, 'usb-mountpoint');
  fs.writeFileSync(blocker, 'not a directory');
  const unplugged = path.join(blocker, 'Music');
  const goneDir = path.join(dir, 'usb2-unplugged', 'Music'); // 另一块已拔掉的盘（谁也不会去建它）
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok });
    console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
  };

  try {
    // ① 主目录就是那块拔掉的盘，没有任何可用目录 → 必须回落而非崩溃
    {
      const config = path.join(dir, 'config-1.json');
      fs.writeFileSync(config, JSON.stringify({
        port: 58961, musicDir: unplugged, dataDir, logLevel: 'warn',
      }));
      const ctx = await boot({ port: 58961, config, label: '主目录失效' });
      try {
        check('主目录指向拔掉的外接盘，应用仍能启动', ctx.ready, ctx.logs.slice(0, 200));
        if (ctx.ready) {
          const health = await (await fetch(ctx.base + '/api/health')).json();
          check('/api/health 正常返回', !!health && health.ok !== false, JSON.stringify(health).slice(0, 120));
          const dirs = await (await fetch(ctx.base + '/api/library/dirs', { headers: { 'x-admin-pin': 'startup-test-pin' } })).json();
          check('回落到应用数据目录', String(dirs.musicDir || '').startsWith(fs.realpathSync(dataDir)), dirs.musicDir);
          // 目录已换成兜底目录，失效原因只留在日志里（/api/library/dirs 只看当前配置）
          check('日志里说清了哪个目录建不出来',
            /目录无法创建|曲库目录不可用/.test(ctx.logs),
            (ctx.logs.match(/目录无法创建[^\n]*/) || [''])[0].slice(0, 120));
          check('进程没有退出', ctx.child.exitCode === null, `exitCode=${ctx.child.exitCode}`);
        }
      } finally { await stop(ctx); }
    }

    // ② 授权目录里混着坏目录 + 好目录（模拟外接盘目录还在配置里，另一块盘正常）
    {
      const music = path.join(dir, 'music');
      fs.mkdirSync(music, { recursive: true });
      fs.writeFileSync(path.join(music, 'a.mp3'), Buffer.alloc(9000));
      const config = path.join(dir, 'config-2.json');
      fs.writeFileSync(config, JSON.stringify({
        port: 58962, musicDir: music, dataDir, logLevel: 'warn',
        extraMusicDirs: [goneDir],
      }));
      const ctx = await boot({ port: 58962, config, label: '混合目录' });
      try {
        check('坏目录混在配置里也不影响启动', ctx.ready, ctx.logs.slice(0, 200));
        if (ctx.ready) {
          const dirs = await (await fetch(ctx.base + '/api/library/dirs', { headers: { 'x-admin-pin': 'startup-test-pin' } })).json();
          check('失效目录被如实回报（没有静默吞掉）',
            (dirs.dirWarnings || []).some((w) => String(w).includes('usb2-unplugged')),
            (dirs.dirWarnings || []).join(' / '));
          check('失效目录没有被从配置里删掉（插回去重启即恢复）',
            (dirs.extraMusicDirs || []).some((d) => String(d).includes('usb2-unplugged')),
            (dirs.extraMusicDirs || []).join(' / '));
          const lib = await (await fetch(ctx.base + '/api/library?limit=10')).json();
          check('好目录照常扫出曲目', Number(lib.total) >= 1, `total=${lib.total}`);
        }
      } finally { await stop(ctx); }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    console.error('失败项：\n  - ' + failed.map((f) => f.name).join('\n  - '));
    process.exitCode = 1;
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
