// 极简 PNG 解码 + 双图差异定位（零依赖）
// 用法: node tests/.pngdiff.js a.png b.png [网格=24]
const fs = require('fs');
const zlib = require('zlib');

function decode(file) {
  const buf = fs.readFileSync(file);
  let p = 8, w = 0, h = 0, bd = 0, ct = 0, idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p); p += 4;
    const type = buf.toString('ascii', p, p + 4); p += 4;
    const data = buf.subarray(p, p + len); p += len + 4;
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bd = data[8]; ct = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (bd !== 8) throw new Error('只支持 8bit, got ' + bd);
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  if (!ch) throw new Error('不支持的 colorType ' + ct);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const out = Buffer.alloc(w * h * ch);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const ft = raw[pos++];
    const line = raw.subarray(pos, pos + stride); pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prevLine = y ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prevLine ? prevLine[x] : 0;
      const c = (x >= ch && prevLine) ? prevLine[x - ch] : 0;
      let v = line[x];
      switch (ft) {
        case 0: break;
        case 1: v += a; break;
        case 2: v += b; break;
        case 3: v += (a + b) >> 1; break;
        case 4: {
          const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
          v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); break;
        }
        default: throw new Error('坏 filter ' + ft + ' 在第 ' + y + ' 行');
      }
      cur[x] = v & 255;
    }
  }
  return { w, h, ch, px: out };
}

const A = decode(process.argv[2]);
const B = decode(process.argv[3]);
const GRID = Number(process.argv[4]) || 24;
if (A.w !== B.w || A.h !== B.h) {
  console.log('尺寸不同', A.w + 'x' + A.h, 'vs', B.w + 'x' + B.h);
  process.exit(1);
}
const { w, h, ch } = A;
const cell = Math.max(8, Math.round(w / GRID));
const rows = Math.ceil(h / cell);
const cols = Math.ceil(w / cell);
const heat = Array.from({ length: rows }, () => new Array(cols).fill(0));
let diff = 0, minX = w, minY = h, maxX = -1, maxY = -1;
for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    const i = (y * w + x) * ch;
    let d = 0;
    for (let k = 0; k < Math.min(ch, 3); k++) d = Math.max(d, Math.abs(A.px[i + k] - B.px[i + k]));
    if (d > 6) {
      diff++;
      heat[Math.floor(y / cell)][Math.floor(x / cell)]++;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
}
const total = w * h;
console.log(`尺寸 ${w}x${h}  差异像素 ${diff} (${(diff / total * 100).toFixed(3)}%)`);
if (diff) console.log(`差异外框 x${minX}-${maxX} y${minY}-${maxY}`);
const top = [];
heat.forEach((row, ry) => row.forEach((n, rx) => { if (n) top.push({ n, rx, ry, x: rx * cell, y: ry * cell }); }));
top.sort((a, b) => b.n - a.n);
console.log('热区（网格 ' + cell + 'px）：');
top.slice(0, 12).forEach((t, i) => {
  console.log(`  #${i + 1}  ${t.n} px  x=${t.x}..${t.x + cell}  y=${t.y}..${t.y + cell}`);
});
