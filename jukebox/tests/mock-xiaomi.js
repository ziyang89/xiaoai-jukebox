'use strict';
/**
 * mock-xiaomi.js
 * 模拟小米账号服务（account.xiaomi.com）和 Mina 音箱服务（api2.mina.mi.com）。
 * 供测试用，完整覆盖 MinaEngine 的登录和控制链路。
 *
 * 使用方法：
 *   MOCK_PORT=58099 node tests/mock-xiaomi.js
 *
 * 然后启动点歌台时设：
 *   MINA_ACCOUNT_BASE=http://127.0.0.1:58099
 *   MINA_API_BASE=http://127.0.0.1:58099
 */
const http = require('http');

const PORT = Number(process.env.MOCK_PORT) || 58099;
const DURATION = Number(process.env.MOCK_DURATION) || 20;
const SPEED = Number(process.env.MOCK_SPEED) || 1;
const DEVICE_ID = process.env.MOCK_DEVICE_ID || 'mock-l17a-1';
const DEVICE_NAME = process.env.MOCK_DEVICE_NAME || '测试小爱音箱';
const HARDWARE = process.env.MOCK_HARDWARE || 'L17A';

// 播放记录（供测试用 /__log 接口查询）
const playLog = [];

// 播放状态
let player = { playing: false, positionMs: 0, durationMs: DURATION * 1000, volume: 15, url: '' };
setInterval(() => {
  if (!player.playing) return;
  player.positionMs += 1000 * SPEED;
  if (player.positionMs >= player.durationMs) {
    player.playing = false;
    player.positionMs = 0;
    console.log('[mock] 歌曲播放完毕');
  }
}, 1000);

// 读取请求体
function readBody(req) {
  return new Promise((res) => {
    const c = [];
    req.on('data', (d) => c.push(d));
    req.on('end', () => res(Buffer.concat(c).toString('utf8')));
  });
}

function json(res, obj, code = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;
  console.log(`[mock] ${req.method} ${p}`);

  // ---- 账号服务 ----

  // Step1: GET /pass/serviceLogin
  if (p === '/pass/serviceLogin' && req.method === 'GET') {
    const body = `&&&START&&&{"code":0,"_sign":"mock_sign","qs":"mock_qs","callback":"http://127.0.0.1:${PORT}/callback","sid":"micoapi"}`;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': `deviceId=mock; Path=/` });
    res.end(body);
    return;
  }

  // Step2: POST /pass/serviceLoginAuth2
  if (p === '/pass/serviceLoginAuth2' && req.method === 'POST') {
    const rawBody = await readBody(req);
    const params = new URLSearchParams(rawBody);
    const user = params.get('user') || '';
    const hash = params.get('hash') || '';
    // mock：只要账号非空且密码 MD5 格式正确就通过
    if (!user || hash.length !== 32) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(`&&&START&&&{"code":70016,"desc":"账号或密码错误"}`);
      return;
    }
    // 成功：给一个 location，客户端要去跟
    const location = `http://127.0.0.1:${PORT}/sts?token=mock_token&sid=micoapi`;
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': `passToken=mock_pass_token; Path=/`,
    });
    // nonce 用一个大整数
    const nonce = '99999999999999999';
    res.end(`&&&START&&&{"code":0,"location":"${location}","ssecurity":"mock_ssecurity","nonce":${nonce},"userId":"123456789"}`);
    return;
  }

  // Step3: 重定向链 /sts → 最终给 serviceToken
  if (p === '/sts' && req.method === 'GET') {
    res.writeHead(302, {
      'Location': `http://127.0.0.1:${PORT}/sts_final`,
      'Set-Cookie': `passToken=mock_pass_token_renewed; Path=/`,
    });
    res.end();
    return;
  }
  if (p === '/sts_final' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/html',
      'Set-Cookie': [
        `serviceToken=mock_service_token_${Date.now()}; Path=/`,
        `userId=123456789; Path=/`,
      ],
    });
    res.end('<html>ok</html>');
    return;
  }

  // ---- Mina 音箱服务 ----

  // 设备列表
  if (p === '/admin/v2/device_list' && req.method === 'GET') {
    json(res, {
      code: 0,
      message: 'ok',
      data: [
        {
          deviceID: DEVICE_ID,
          name: DEVICE_NAME,
          alias: DEVICE_NAME,
          model: HARDWARE.toLowerCase(),
          hardware: HARDWARE,
          miotDID: 'mock-miot-did-1',
          presence: 'online',
          ip: '127.0.0.1',
          mac: '00:00:00:00:00:01',
        },
      ],
    });
    return;
  }

  // UBus 通道
  if (p === '/remote/ubus' && req.method === 'POST') {
    const rawBody = await readBody(req);
    const params = new URLSearchParams(rawBody);
    const method = params.get('method') || '';
    let message = {};
    try { message = JSON.parse(params.get('message') || '{}'); } catch {}

    console.log(`[mock] ubus method=${method}`);

    if (method === 'player_get_play_status') {
      const info = {
        status: player.playing ? 1 : 0,
        volume: player.volume,
        play_song_detail: {
          audio_id: player.playing ? '1732418460076477549' : '0',
          position: player.positionMs,
          duration: player.durationMs,
        },
      };
      json(res, { code: 0, message: 'ok', data: { info: JSON.stringify(info) } });
      return;
    }

    if (method === 'player_play_url' || method === 'player_play_music') {
      const url = message.url || (message.music ? (() => { try { return JSON.parse(message.music).payload?.audio_items?.[0]?.stream?.url; } catch { return ''; } })() : '');
      player.url = url || '';
      player.playing = true;
      player.positionMs = 0;
      player.durationMs = DURATION * 1000;
      playLog.push({ kind: 'play-url', url: player.url, at: Date.now() });
      console.log(`[mock] 播放: ${player.url}`);
      json(res, { code: 0, message: 'ok', data: { code: 0 } });
      return;
    }

    if (method === 'player_play_operation') {
      const action = message.action || '';
      if (action === 'stop' || action === 'pause') {
        player.playing = false;
        player.positionMs = 0;
        console.log(`[mock] 停止/暂停`);
      } else if (action === 'play') {
        player.playing = true;
        console.log(`[mock] 继续播放`);
      }
      json(res, { code: 0, message: 'ok', data: { code: 0 } });
      return;
    }

    if (method === 'player_set_volume') {
      player.volume = Math.max(0, Math.min(100, Number(message.volume) || 15));
      console.log(`[mock] 音量: ${player.volume}`);
      json(res, { code: 0, message: 'ok', data: { code: 0 } });
      return;
    }

    // 其他方法返回成功
    json(res, { code: 0, message: 'ok', data: { code: 0 } });
    return;
  }

  // /__log：测试用，返回所有播放调用记录
  if (p === '/__log' && req.method === 'GET') {
    json(res, playLog);
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, () => {
  console.error(`[mock] 小米服务 mock 已启动 http://127.0.0.1:${PORT}（${DEVICE_NAME} [${HARDWARE}] 时长 ${DURATION}s ×${SPEED} 倍速）`);
});
