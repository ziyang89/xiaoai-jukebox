'use strict';
/**
 * 回归测试：外网访问地址与内外网判定
 * ------------------------------------------------------------
 * 外网访问不是应用自己开穿透，而是用户把 DDNS/反代指到 58092 后，
 * 在「设置 → 外网访问」里填自己的地址；应用负责：
 *   ① 只接受 http(s)://host[:port]（拒绝路径/参数，避免反代子路径）
 *   ② 用 Host 判断请求是否来自外网（反代后面也能判断）
 *   ③ 外网进站走账号登录（不再有独立访问口令门禁），且外网禁止注册账号
 *
 * 用法：node tests/wan-access.js
 */
const fs = require('fs');
const path = require('path');
const { normalizeWanBase, hostIsPrivate } = require('../server.js');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}

console.log('\n[1] 外网地址规范化');
check('普通域名', normalizeWanBase('http://hicar.zhutihome.cn:58092') === 'http://hicar.zhutihome.cn:58092');
check('https + 无端口', normalizeWanBase('https://nas.example.com') === 'https://nas.example.com');
check('末尾斜杠会去掉', normalizeWanBase('http://nas.example.com:58092/') === 'http://nas.example.com:58092');
check('空值 = 停用', normalizeWanBase('') === '');
check('拒绝非 http(s)', (() => { try { normalizeWanBase('ftp://x'); return false; } catch { return true; } })());
check('拒绝带路径', (() => { try { normalizeWanBase('http://x.com/jukebox'); return false; } catch { return true; } })());
check('拒绝带查询参数', (() => { try { normalizeWanBase('http://x.com/?a=1'); return false; } catch { return true; } })());

console.log('\n[2] 内外网主机判定');
check('192.168 内网', hostIsPrivate('192.168.5.11'));
check('10.x 内网', hostIsPrivate('10.0.0.8'));
check('172.16-31 内网', hostIsPrivate('172.20.1.2'));
check('localhost', hostIsPrivate('localhost'));
check('*.local', hostIsPrivate('nas.local'));
check('IPv6 链路本地', hostIsPrivate('fe80::1'));
check('公网域名', !hostIsPrivate('hicar.zhutihome.cn'));
check('公网 IP', !hostIsPrivate('1.2.3.4'));

console.log('\n[3] 源码结构断言');
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
check('请求入口先过来源门禁', /async function handle\(req, res\) \{[\s\S]{0,200}?if \(!wanSourceGate\(req, res, u\)\) return;/.test(src));
check('外网判断用 Host（不看 remoteAddress）', /req\.headers\['x-forwarded-host'\] \|\| req\.headers\.host/.test(src));
check('不再有外网访问口令门禁', !/function wanGate\(/.test(src) && !/外网访问口令不对/.test(src) && !/jb_wan/.test(src));
check('外网请求直接进账号登录鉴权', /if \(!wanSourceGate\(req, res, u\)\) return;\s*\n\s*if \(!authGate\(req, res, u\)\) return;/.test(src));
check('外网禁止注册账号', /外网不能注册账号，请先在局域网内注册/.test(src) && /isWanRequest\(req\)/.test(src));
check('外网登录页隐藏注册入口', /function loginPage\(next, error, tab, noReg\)/.test(src));
check('外网开启不再要求口令（base + enabled）', /return !!\(w\.base && w\.enabled !== false\);/.test(src));
check('管理员接口 /api/admin/wan 存在', /p === '\/api\/admin\/wan'/.test(src));
check('保存时校验地址', /normalizeWanBase\(b\.base\)/.test(src));
check('/api/state 下发 wanBase 但不下发口令', /wanBase: wanBase\(\)/.test(src) && !/wanKey: wanKey\(\)/.test(src));

const fails = results.filter((r) => !r.ok);
console.log(`\n结果：${results.length - fails.length}/${results.length} 通过`);
if (fails.length) {
  fails.forEach((f) => console.log(`  ❌ ${f.name} ${f.detail}`));
  process.exit(1);
}
