// 极简静态服务（零依赖）—— 本地预览 / 截图对比用
//   node static-server.js <port> <rootDir>
//   静态：/*  → <rootDir>（目录自动找 index.html，带 no-store 免缓存）
const http = require('http');
const fs = require('fs');
const path = require('path');

const port = parseInt(process.argv[2] || '58193', 10);
const root = path.resolve(process.argv[3] || '.');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.md': 'text/markdown; charset=utf-8'
};

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  let file = path.join(root, p);
  if (!file.startsWith(root)) { res.writeHead(403); return res.end('forbidden'); }
  fs.stat(file, (err, st) => {
    if (err) { res.writeHead(404); return res.end('not found: ' + p); }
    if (st.isDirectory()) file = path.join(file, 'index.html');
    fs.readFile(file, (e, buf) => {
      if (e) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store'
      });
      res.end(buf);
    });
  });
});

server.on('error', (e) => {
  console.error('server error:', e.message);
  process.exit(1);
});

server.listen(port, '127.0.0.1', () => {
  console.log('static  http://127.0.0.1:' + port + '  root=' + root);
});
