#!/usr/bin/env node
/**
 * 真实探测：QQ 的「搜索建议 / 歌手热歌 / 免签名搜索」三个接口能不能用。
 *
 * 只用免鉴权能力（sign 不需要密钥；smartbox 与 client_search_cp 连 cookie 都不用），
 * 所以这里给假凭据即可，不会碰真实账号。
 *
 *   node tests/probe-qq-extra.js
 */
'use strict';

const path = require('path');
const os = require('os');
const fs = require('fs');

// 别碰真实数据目录
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-probe-'));
process.env.JB_CONFIG = path.join(TMP, 'runtime-config.json');
process.env.JB_DATA = TMP;
process.env.JB_QQ_KEY = 'probe-dummy-key';
process.env.JB_QQ_UIN = '1000100000';
process.env.JB_LOG_LEVEL = 'error';

const { qqSign } = require('../server.js');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function head(s) {
  return String(s || '').replace(/\s+/g, ' ').slice(0, 240);
}

async function getJson(url, label) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' },
      signal: AbortSignal.timeout(15000),
    });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON，下面如实报 */
    }
    console.log(`  HTTP ${r.status}  ${Date.now() - t0}ms  ${label}`);
    if (!json) {
      console.log(`  ⚠️ 不是 JSON：${head(text)}`);
      return null;
    }
    return json;
  } catch (e) {
    console.log(`  ❌ ${label} 失败：${e.message}`);
    return null;
  }
}

async function fcg(payload) {
  const body = JSON.stringify(payload);
  const url = `https://u.y.qq.com/cgi-bin/musics.fcg?format=json&sign=${qqSign(body)}`;
  const t0 = Date.now();
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  console.log(`  HTTP ${r.status}  ${Date.now() - t0}ms`);
  try {
    return JSON.parse(text);
  } catch {
    console.log(`  ⚠️ 不是 JSON：${head(text)}`);
    return null;
  }
}

(async () => {
  console.log('=== ① 搜索建议 smartbox（c.y.qq.com，免 cookie）===');
  const sm = await getJson(
    'https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=' +
      encodeURIComponent('周杰伦') +
      '&format=json&outCharset=utf-8&is_xml=0',
    'smartbox'
  );
  if (sm) {
    console.log('  code =', sm.code);
    const d = sm.data || {};
    for (const k of Object.keys(d)) {
      const node = d[k];
      if (!node || !node.itemlist) continue;
      console.log(`  ${k.padEnd(7)} count=${node.count}  例：`, node.itemlist.slice(0, 2).map((x) => x.name).join(' / '));
      console.log('           字段：', Object.keys(node.itemlist[0] || {}).join(','));
    }
  }

  console.log('\n=== ② 免签名搜索 client_search_cp（c.y.qq.com）===');
  const cs = await getJson(
    'https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&w=' +
      encodeURIComponent('晴天') +
      '&p=1&n=3&ct=24&qqmusic_ver=1298&remoteplace=txt.yqq.song&t=0&aggr=1&cr=1&lossless=0&flag_qc=0&platform=yqq.json',
    'client_search_cp'
  );
  if (cs) {
    console.log('  code =', cs.code, '| song.curnum =', cs?.data?.song?.curnum, '| totalnum =', cs?.data?.song?.totalnum);
    for (const s of (cs?.data?.song?.list || []).slice(0, 3)) {
      console.log(
        `  - ${s.songname} / ${(s.singer || []).map((x) => x.name).join('/')}  mid=${s.songmid} media=${s.media_mid} interval=${s.interval} albm=${s.albummid} payplay=${s.pay?.payplay}`
      );
    }
  }

  console.log('\n=== ③a 歌手热歌 music.web_singer_info_svr（走 musics.fcg + 签名）===');
  const sg = await fcg({
    comm: { ct: 24, cv: 0 },
    singer: {
      module: 'music.web_singer_info_svr',
      method: 'get_singer_detail_info',
      param: { sort: 5, singermid: '0025NhlN2yWrP4', sin: 0, num: 5 },
    },
  });
  if (sg) {
    console.log('  code =', sg.code, Object.keys(sg).join(','));
    const list = sg?.singer?.data?.songlist || sg?.singer?.data?.list || [];
    console.log('  曲目数 =', list.length);
    for (const s of list.slice(0, 5)) {
      console.log(
        `  - ${s.name || s.songname} | mid=${s.mid} media=${s.file?.media_mid} interval=${s.interval}`
      );
    }
    if (!list.length) console.log('  ⚠️ 无 songlist，原始：', head(JSON.stringify(sg)));
  }

  console.log('\n=== ③b 同一模块走 musicu.fcg（u.y.qq.com，data= 形式）===');
  const data = JSON.stringify({
    comm: { ct: 24, cv: 0 },
    singer: {
      module: 'music.web_singer_info_svr',
      method: 'get_singer_detail_info',
      param: { sort: 5, singermid: '0025NhlN2yWrP4', sin: 0, num: 5 },
    },
  });
  const mu = await getJson(
    'https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&singermid=0025NhlN2yWrP4&data=' +
      encodeURIComponent(data),
    'musicu.fcg'
  );
  if (mu) {
    const list = mu?.singer?.data?.songlist || mu?.singer?.data?.list || [];
    console.log('  code =', mu.code, '| 曲目数 =', list.length);
    for (const s of list.slice(0, 5)) {
      console.log(`  - ${s.name || s.songname} | mid=${s.mid} media=${s.file?.media_mid}`);
    }
    if (!list.length) console.log('  ⚠️ 原始：', head(JSON.stringify(mu)));
  }

  fs.rmSync(TMP, { recursive: true, force: true });
})().catch((e) => {
  console.error('探测异常：', e);
  process.exit(1);
});
