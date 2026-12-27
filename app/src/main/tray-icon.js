const zlib = require('zlib');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createPngCanvas(w, h) {
  // 每行第一个字节是 PNG 过滤类型，零初始化即表示不使用过滤。
  const raw = Buffer.alloc((w * 4 + 1) * h);

  const setPx = (x, y, r, g, b, a = 255) => {
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    const idx = y * (w * 4 + 1) + 1 + x * 4;
    raw[idx] = r;
    raw[idx + 1] = g;
    raw[idx + 2] = b;
    raw[idx + 3] = a;
  };

  function toBuffer() {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;  // bit depth
    ihdr[9] = 6;  // RGBA

    const idat = zlib.deflateSync(raw);
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    return Buffer.concat([
      sig,
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', idat),
      pngChunk('IEND', Buffer.alloc(0))
    ]);
  }

  return { setPx, toBuffer };
}

/**
 * 纯内存生成 32x32 RGBA 高清托盘图标 PNG（27号暖炭圆角底 + 沙漠暖钛小拉链图案）
 * @param {boolean} hasOverdue 是否带有跨天遗留暖琥珀右上角提醒点
 */
function createTrayPngBuffer(hasOverdue = false) {
  const w = 32;
  const h = 32;
  const { setPx, toBuffer } = createPngCanvas(w, h);

  // 圆角矩形判定 (x in [2..29], y in [2..29], radius 7)
  const inRoundRect = (x, y, x0, y0, x1, y1, rad) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    const cx = x < x0 + rad ? x0 + rad : (x > x1 - rad ? x1 - rad : x);
    const cy = y < y0 + rad ? y0 + rad : (y > y1 - rad ? y1 - rad : y);
    return (x - cx) * (x - cx) + (y - cy) * (y - cy) <= rad * rad;
  };

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (inRoundRect(x, y, 2, 2, 29, 29, 7)) {
        // 暖炭底 #362c24
        setPx(x, y, 54, 44, 36, 255);
      }
      // 中间拉链齿虚线
      if (x >= 15 && x <= 16 && y >= 5 && y <= 10 && y % 2 === 0) {
        setPx(x, y, 210, 184, 158, 255);
      }
      // 拉链头主体（星光白暖钛 #f5ece2）
      if (inRoundRect(x, y, 11, 11, 20, 25, 3)) {
        setPx(x, y, 245, 236, 226, 255);
      }
      // 拉链头中间镂空竖槽
      if (x >= 14 && x <= 17 && y >= 16 && y <= 22) {
        setPx(x, y, 140, 114, 90, 255);
      }
      // 若有隔日遗留待办，右上角绘制暖琥珀圆点提醒
      if (hasOverdue) {
        const dx = x - 26;
        const dy = y - 6;
        if (dx * dx + dy * dy <= 18) {
          setPx(x, y, 224, 122, 36, 255);
        }
      }
    }
  }

  return toBuffer();
}

/**
 * 纯内存生成 80x60 RGBA 隔离开发版内置模拟样本图片（暖钛底色 + 沙金边框与徽章图样，零外部文件依赖）
 */
function createIsolatedMockSamplePngBuffer(w = 80, h = 60) {
  const { setPx, toBuffer } = createPngCanvas(w, h);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // 暖羊皮纸渐变底色
      const r = 248 - Math.floor((y / h) * 14);
      const g = 241 - Math.floor((y / h) * 16);
      const b = 232 - Math.floor((y / h) * 18);
      setPx(x, y, r, g, b, 255);

      // 外围暖钛双线边框
      if (x < 3 || x >= w - 3 || y < 3 || y >= h - 3) {
        setPx(x, y, 166, 128, 94, 255);
      } else if (x === 6 || x === w - 7 || y === 6 || y === h - 7) {
        setPx(x, y, 212, 184, 156, 255);
      }

      // 中央示意卡片色块与几何图形
      if (x >= 16 && x <= w - 17 && y >= 14 && y <= h - 15) {
        setPx(x, y, 62, 50, 40, 255);
      }
      const dx = x - 30;
      const dy = y - 26;
      if (dx * dx + dy * dy <= 36) {
        setPx(x, y, 232, 168, 92, 255);
      }
      if (x >= 40 && x <= 58 && (y === 23 || y === 24 || y === 29 || y === 30 || y === 35 || y === 36)) {
        setPx(x, y, 245, 236, 226, 255);
      }
    }
  }

  return toBuffer();
}

module.exports = { createTrayPngBuffer, createIsolatedMockSamplePngBuffer };
