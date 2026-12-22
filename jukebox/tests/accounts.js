'use strict';
/**
 * 回归测试：账号体系（昵称 + 密码登录）
 * ------------------------------------------------------------
 * 上架要求「业务接口必须有身份验证」。这套实现：
 *   ① users.json 存昵称与 sha256(salt::pass)，密码不落明文
 *   ② 登录后种 HMAC 会话 Cookie（jb_sess），重启不掉登录
 *   ③ authGate 未登录一律 401 / 登录页，昵称不再靠自助登记
 *   ④ 电视端用「设备口令」（?k= → jb_dev），管理操作仍要管理员口令
 *
 * 用法：node tests/accounts.js
 */
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? '  — ' + detail : ''}`);
}

console.log('\n[1] 账号存储');
check('users.json 路径', /function usersFile\(\)/.test(src) && /users\.json/.test(src));
check('密码只存哈希', /hash: hashPin\(pass, salt\)/.test(src));
check('昵称唯一', /这个昵称已经被注册了/.test(src));
check('密码至少 6 位', /密码至少 6 位/.test(src));
check('自助改密校验原密码', /p === '\/api\/auth\/pass'/.test(src) && /原密码不对/.test(src));
check('停用账号拒绝登录', /这个账号已被管理员停用/.test(src));

console.log('\n[2] 会话');
check('HMAC 签名会话', /createHmac\('sha256', sessionSecret\(\)\)/.test(src));
check('密钥落盘', /session\.key/.test(src));
check('校验过期时间', /Number\(exp\) > Date\.now\(\)/.test(src));
check('停用后旧会话失效', /const rec = userOf\(nick\);\s*\n\s*if \(!rec \|\| rec\.disabled\) return '';/.test(src));
check('Cookie HttpOnly', /HttpOnly/.test(src));

console.log('\n[3] 门禁');
check('未登录 API 返回 needLogin', /请先登录', needLogin: true/.test(src));
check('未登录页面给登录/注册页', /loginPage\(next, '', u\.searchParams\.get\('tab'\) === 'reg' \? 'reg' : '', isWanRequest\(req\)\)/.test(src));
check('注册/登录接口放行', /p\.startsWith\('\/api\/auth\/'\)\) return true;/.test(src));
check('注册/登出接口放行（管理接口不再放行）', /if \(p\.startsWith\('\/api\/auth\/'\)\) return true;/.test(src));
check('音箱拉流放行', /p\.startsWith\('\/audio\/'\)\) return true;/.test(src));
check('电视设备口令 → jb_dev', /jb_dev=\$\{encodeURIComponent\(key\)\}/.test(src));

console.log('\n[4] 身份不再靠昵称登记');
check('旧昵称自助接口已删除', !/\/api\/nick\/(claim|check)/.test(src));
check('聊天用会话昵称', /const myNick = req\.jbUser \|\| validNickOf\(clientId\);/.test(src));
check('点歌人用会话昵称', /enqueue\(song, req\.jbUser \|\| b\.requester\)/.test(src));
check('点赞用会话昵称', /const nick = req\.jbUser \|\| validNickOf\(clientId\);/.test(src));
check('validNickOf 只认账号', /return \(c && c\.account\) \|\| '';/.test(src));

console.log('\n[5] 管理员用户管理');
check('用户列表接口', /p === '\/api\/admin\/users'/.test(src));
check('重置密码返回临时口令', /password: pass/.test(src));
check('删除账号', /delete db\.users\[nick\]/.test(src));
check('管理员账号不可删除', /管理员账号不可删除/.test(src) && /u\.role === 'admin' && b\.action === 'delete'/.test(src));
check('账号列表不含管理员', /Object\.entries\(db\.users\)\.filter\(\(\[, it\]\) => it\.role !== 'admin'\)/.test(src));
check('停用/启用', /u\.disabled = b\.action === 'disable'/.test(src));

console.log('\n[6] 管理员角色');
check('第一个注册的是管理员', /const role = \(!list\.length \|\| !list\.some\(\(u\) => u\.role === 'admin'\)\) \? 'admin' : 'user'/.test(src));
check('管理员按账号角色校验', /function requireAdmin\(req, res, body\) \{\s*\n\s*const nick = req\.jbUser \|\| readSession\(req\);/.test(src));
check('非管理员 403 needAdmin', /需要管理员账号（第一个注册的账号）才能操作/.test(src));
check('管理接口不再免登录', !/p\.startsWith\('\/api\/admin\/'\)\) return true;/.test(src));
check('老数据自动补管理员', /function migrateUsers\(\)/.test(src));
check('旧 setup 接口已废弃', /send\(res, 410, \{ error: '管理权限由账号决定/.test(src));

console.log('\n[7] 设备口令只读');
check('设备口令只读白名单', /设备口令 = 电视看板只读令牌/.test(src) && /p === '\/tv' \|\| p === '\/tv\.html'/.test(src));
check('只读含 state/cover/qr', /p === '\/api\/state'|\/api\/cover/.test(src) && /\/api\/qr\.svg/.test(src));
check('写接口被拒 needLogin', /设备口令只能查看电视看板（只读）/.test(src));

const bad = results.filter((r) => !r.ok);
console.log(`\n${bad.length ? '❌' : '✅'} ${results.length - bad.length}/${results.length} 通过`);
if (bad.length) process.exitCode = 1;
