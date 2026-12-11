'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');
const mod = new Module(path.join(root, 'qr-test.cjs'), module);
mod.filename = path.join(root, 'qr-test.cjs');
mod.paths = module.paths;
mod._compile(fs.readFileSync(path.join(root, 'server.js'), 'utf8') + `
module.exports.qrTest = { neteaseQrPoll, neQrSessions,
  init() { CONFIG = { netease: {} }; },
  saved() { return CONFIG.netease; }
};
saveRuntimeConfig = async () => {};
`, mod.filename);
const qr = mod.exports.qrTest;
const realFetch = global.fetch;

async function poll(code, cookies = []) {
  qr.init();
  qr.neQrSessions.set('test', { unikey: 'test-key', createdAt: Date.now() });
  let calls = 0;
  global.fetch = async (url, options) => {
    calls++;
    assert.equal(url, 'https://interfacepc.music.163.com/eapi/login/qrcode/client/login');
    const params = new URLSearchParams(options.body).get('params');
    const decipher = crypto.createDecipheriv('aes-128-ecb', 'e82ckenh8dichen8', null);
    const text = Buffer.concat([decipher.update(params, 'hex'), decipher.final()]).toString();
    const [apiPath, json, digest] = text.split('-36cd479b6b5-');
    assert.equal(apiPath, '/api/login/qrcode/client/login');
    assert.equal(digest, crypto.createHash('md5').update(`nobody${apiPath}use${json}md5forencrypt`).digest('hex'));
    const body = JSON.parse(json);
    assert.equal(body.key, 'test-key');
    assert.equal(body.type, 3);
    assert.equal(body.header.os, 'pc');
    return { ok: true, headers: { getSetCookie: () => cookies, get: () => null }, json: async () => ({ code, message: 'test' }) };
  };
  const result = await qr.neteaseQrPoll('test');
  assert.equal(calls, 1, '授权成功后不应重复轮询获取 Cookie');
  return result;
}
(async () => {
  assert.equal((await poll(801)).state, 'waiting');
  assert.equal((await poll(802)).state, 'scanned');
  assert.equal((await poll(800)).state, 'expired');
  assert.equal((await poll(400)).state, 'error');
  assert.equal((await poll(803)).state, 'error');
  assert.equal((await poll(803, ['MUSIC_U=test-token; Path=/', '__csrf=test-csrf; Path=/'])).configured, true);
  assert.deepEqual(qr.saved(), { musicU: 'test-token', csrf: 'test-csrf' });
  console.log('PASS: 网易云二维码参数、状态、首次响应凭据提取与热生效');
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => {
  global.fetch = realFetch;
});
