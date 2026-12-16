'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const filename = path.join(__dirname, '..', 'tick-race-test.cjs');
const mod = new Module(filename, module);
mod.filename = filename;
mod.paths = module.paths;
mod._compile(fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8') + `
module.exports.raceTest = {
  tick, state,
  init(status) {
    CONFIG = {};
    state.startupHold = false;
    state.sleepHold = false;
    state.current = { duration: 120, startedAt: Date.now() };
    ENGINE = { status };
  }
};
`, filename);

(async () => {
  const { tick, state, init } = mod.exports.raceTest;
  for (const action of ['stop', 'replace']) {
    let resolveStatus;
    init(() => new Promise(resolve => { resolveStatus = resolve; }));
    const pending = tick();
    assert.equal(typeof resolveStatus, 'function');
    const replacement = action === 'stop' ? null : { duration: 240, startedAt: Date.now() };
    state.current = replacement;
    const lastRaw = state.lastRaw;
    resolveStatus({ state: 'playing', position: 30, duration: 120 });
    await pending;
    assert.equal(state.current, replacement, '过期状态不能改动停止或新曲目');
    assert.equal(state.lastRaw, lastRaw, '过期状态不能写入观测数据');
    assert.equal(state.tickBusy, false, '调度锁必须释放');
    console.log('✅ 状态请求期间' + action + '：丢弃旧曲目状态并释放调度锁');
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
