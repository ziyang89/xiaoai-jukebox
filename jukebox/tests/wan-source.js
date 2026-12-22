'use strict';
/**
 * 回归测试：默认只对局域网开放，公网侧零入口
 * ------------------------------------------------------------
 * 上架要求「外网访问关闭时不应有任何对外监听」。实现分两层：
 *   ① 监听层：IPv4 只绑本机回环 + 局域网网卡地址（不绑 0.0.0.0）；
 *              IPv6 只在外网访问开启时才监听。
 *   ② 来源层：外网访问关闭时，来自公网 IP 的请求直接 403（DMZ/端口映射也挡得住）。
 *
 * 用法：node tests/wan-source.js
 */
const fs = require('fs');
const path = require('path');
const { isPrivateAddr } = require('../server.js');

const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}

console.log('\n[1] 局域网地址判定（内网必须放行）');
['127.0.0.1', '10.0.0.5', '192.168.5.11', '172.16.0.1', '172.31.255.254',
 '169.254.1.1', '100.101.102.103', '::1', 'fe80::1', 'fd00::1', '::ffff:192.168.1.2']
  .forEach((ip) => check(ip, isPrivateAddr(ip) === true));

console.log('\n[2] 公网地址判定（必须拦截）');
['1.2.3.4', '8.8.8.8', '203.0.113.9', '240e:379:1f10:bd00::1', '2001:db8::1', '']
  .forEach((ip) => check(ip || '(空)', isPrivateAddr(ip) === false));

console.log('\n[3] 监听策略');
check('不再硬绑 0.0.0.0', !/server\.listen\(CONFIG\.port,\s*'0\.0\.0\.0'/.test(src));
check('只监听回环 + 局域网地址', /const targets = \['127\.0\.0\.1', \.\.\.\(addrs\.length \? addrs : \['0\.0\.0\.0'\]\)\]/.test(src));
check('无网卡才回落 0.0.0.0', /addrs\.length \? addrs : \['0\.0\.0\.0'\]/.test(src));
check('网卡变化会重扫', /setInterval\(syncLanListeners, 30000\)/.test(src));
check('IPv6 仍受外网开关控制', /if \(want && !IPV6_SERVER\)/.test(src));

console.log('\n[4] 公网来源门禁');
check('有 wanSourceGate', /function wanSourceGate\(req, res, u\)/.test(src));
check('外网关闭时公网来源 403', /外网访问未开启，请在局域网内访问/.test(src));
check('来源门禁在账号鉴权之前', src.indexOf('if (!wanSourceGate(req, res, u)) return;') < src.indexOf('if (!authGate(req, res, u)) return;'));
check('Host 不可信时按来源兜底', /if \(ip && !isPrivateAddr\(ip\)\) return true;/.test(src));
check('反代场景需显式开启 XFF', /JB_TRUST_PROXY === '1'/.test(src));
check('拒绝日志有节流', /_publicDenyLogAt/.test(src));

const bad = results.filter((r) => !r.ok);
console.log(`\n${bad.length ? '❌' : '✅'} ${results.length - bad.length}/${results.length} 通过`);
if (bad.length) process.exitCode = 1;
