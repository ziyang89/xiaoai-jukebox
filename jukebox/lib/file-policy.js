'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * 是否落在真实存储卷内的子路径（`/vol1/...`）。
 * 为什么用正则而不是 startsWith('/vol')：`/volume-fake/...` 也有 `/vol` 前缀，
 * 只看前缀等于放行任意伪造路径（飞牛开发者 FAQ 明确点名了这一条）。
 */
function isVolumePath(p) {
  return /^\/vol[1-9]\d*\//.test(String(p || ''));
}

function within(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

// Roots come only from the process environment/installation, never an HTTP request.
function createFilePolicy(roots, { fnos = false } = {}) {
  const allowed = roots.filter(Boolean).map(root => {
    const real = fs.realpathSync(root);
    if (fnos && process.platform === 'linux' && !isVolumePath(real)) throw new Error('授权目录必须位于实际存储卷内');
    if (!fs.statSync(real).isDirectory()) throw new Error('授权路径不是目录');
    return real;
  });
  function check(input, { directory = false } = {}) {
    if (typeof input !== 'string' || !path.isAbsolute(input) || /[\x00-\x1f%]/.test(input)) throw new Error('路径必须是未编码的绝对路径');
    if (input.split(/[\\/]/).includes('..')) throw new Error('不允许路径穿越');
    const normalized = path.resolve(input);
    const real = fs.realpathSync(normalized);
    if (!allowed.some(root => within(root, real))) throw new Error('路径不在应用授权目录内');
    // Reject links below an authorized root, including links pointing back into it.
    const root = allowed.find(root => within(root, normalized) && within(root, real));
    if (!root) throw new Error('路径不在应用授权目录内');
    let current = root;
    for (const part of path.relative(root, normalized).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error('不允许符号链接');
    }
    const st = fs.statSync(real);
    if (directory ? !st.isDirectory() : !st.isFile()) throw new Error('文件类型不匹配');
    return real;
  }
  return { check, allowed };
}

function createAudioSigner() {
  const secret = crypto.randomBytes(32);
  const sign = (name, expiry) => crypto.createHmac('sha256', secret).update(`${name}\n${expiry}`).digest('hex');
  return {
    query(name) {
      const expiry = String(Date.now() + 24 * 60 * 60 * 1000);
      return `expires=${expiry}&signature=${sign(name, expiry)}`;
    },
    verify(name, params) {
      const expiry = params.get('expires') || '', signature = params.get('signature') || '';
      if (!/^\d+$/.test(expiry) || Number(expiry) < Date.now() || !/^[a-f0-9]{64}$/.test(signature)) return false;
      return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(sign(name, expiry)));
    },
  };
}
module.exports = { within, isVolumePath, createFilePolicy, createAudioSigner };
