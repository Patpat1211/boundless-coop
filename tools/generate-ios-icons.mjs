import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, dataBuf])), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

/**
 * Encode strict 24-bit opaque RGB PNG (colorType = 2, bitDepth = 8 — NO alpha channel, Apple actool compliant!).
 */
function encodeOpaqueRgbPng(width, height, rgbBuffer) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB truecolor (no alpha!)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0; // filter None
    rgbBuffer.copy(raw, rowOff + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function clamp(v, lo = 0, hi = 255) {
  return v < lo ? lo : (v > hi ? hi : Math.round(v));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/**
 * Sample procedural Boundless Black 2 Co-op artwork at normalized (u, v) in [0..1].
 * Features:
 *  - Obsidian + Black Kyurem Electric Cyan radial energy backdrop
 *  - Dual overlapping Pokéballs (Left: Crimson/Electric Blue, Right: Violet/Gold Master)
 *  - Glowing Cyan/Gold Co-op Link lightning bridge connecting the two Pokéball cores
 */
function sampleIconColor(u, v) {
  // 1. Deep Black-2 / Freeze-Shock Cosmic Background
  const cx = u - 0.5;
  const cy = v - 0.5;
  const rad = Math.hypot(cx, cy);
  let r = lerp(18, 6, Math.min(1, rad * 1.45));
  let g = lerp(38, 10, Math.min(1, rad * 1.45));
  let b = lerp(88, 24, Math.min(1, rad * 1.45));

  // Subtle diagonal electric aura
  const diag = Math.abs((u - 0.5) * 0.85 + (v - 0.5) * 0.55);
  if (diag < 0.22) {
    const glow = Math.pow(1 - diag / 0.22, 2.2) * 0.55;
    r += 20 * glow;
    g += 150 * glow;
    b += 240 * glow;
  }

  // Subtle retro DS grid lines
  const gx = Math.abs((u * 16) - Math.round(u * 16));
  const gy = Math.abs((v * 16) - Math.round(v * 16));
  if (gx < 0.035 || gy < 0.035) {
    r += 8; g += 16; b += 30;
  }

  // Helper to composite a tilted glossy Pokéball
  function drawPokeball(px, py, radius, topR, topG, topB, accentR, accentG, accentB, tiltRad) {
    const dx = u - px;
    const dy = v - py;
    const d = Math.hypot(dx, dy);
    if (d > radius + 0.018) {
      // Outer neon rim glow
      if (d < radius + 0.055) {
        const halo = Math.pow(1 - (d - radius) / 0.055, 2) * 0.45;
        r += accentR * halo;
        g += accentG * halo;
        b += accentB * halo;
      }
      return;
    }
    // Dark outline
    if (d > radius - 0.016) {
      r = 10; g = 14; b = 26;
      return;
    }

    // Rotate local coords
    const rx = dx * Math.cos(tiltRad) - dy * Math.sin(tiltRad);
    const ry = dx * Math.sin(tiltRad) + dy * Math.cos(tiltRad);

    // Center black band
    if (Math.abs(ry) < 0.022) {
      r = 15; g = 20; b = 34;
    } else if (ry < 0) {
      // Top shell
      const shade = 1.0 - (d / radius) * 0.32;
      r = topR * shade;
      g = topG * shade;
      b = topB * shade;
      // Specular highlight
      const spec = Math.hypot(rx + radius * 0.32, ry + radius * 0.34);
      if (spec < radius * 0.28) {
        const s = Math.pow(1 - spec / (radius * 0.28), 1.8) * 0.65;
        r = lerp(r, 255, s);
        g = lerp(g, 255, s);
        b = lerp(b, 255, s);
      }
    } else {
      // Bottom pearl-white shell
      const shade = 0.96 - (d / radius) * 0.22;
      r = 236 * shade;
      g = 244 * shade;
      b = 255 * shade;
    }

    // Center button
    if (d < radius * 0.34) {
      if (d > radius * 0.25) {
        r = 14; g = 19; b = 32;
      } else if (d > radius * 0.14) {
        r = 245; g = 250; b = 255;
      } else {
        r = accentR; g = accentG; b = accentB;
      }
    }
  }

  // Left Partner Pokéball (Player 1 — Crimson & Cyan)
  drawPokeball(0.34, 0.54, 0.225, 239, 52, 68, 56, 220, 255, -0.22);
  // Right Partner Pokéball (Player 2 — Electric Blue/Indigo & Emerald/Gold)
  drawPokeball(0.66, 0.44, 0.225, 37, 99, 235, 52, 211, 153, 0.22);

  // Glowing Co-op Link Lightning Arc between centers (0.34, 0.54) <-> (0.66, 0.44)
  if (u >= 0.33 && u <= 0.67) {
    const t = (u - 0.34) / 0.32;
    const zig = Math.sin(t * Math.PI * 3) * 0.018;
    const targetV = lerp(0.54, 0.44, t) + zig;
    const distBolt = Math.abs(v - targetV);
    if (distBolt < 0.014) {
      r = 235; g = 254; b = 255;
    } else if (distBolt < 0.042) {
      const k = Math.pow(1 - (distBolt - 0.014) / 0.028, 1.8) * 0.85;
      r = lerp(r, 34, k) + 80 * k;
      g = lerp(g, 211, k) + 40 * k;
      b = lerp(b, 238, k) + 17 * k;
    }
  }

  // Bottom "2P-3P" Co-op Pill Accent Bar
  if (v >= 0.81 && v <= 0.885 && u >= 0.24 && u <= 0.76) {
    const ry = (v - 0.8475) / 0.0375;
    const rx = Math.max(0, Math.abs(u - 0.5) - 0.22) / 0.04;
    if (Math.hypot(rx, ry) <= 1.0) {
      r = 16; g = 185; b = 129;
      // Three bright player indicator dots inside the pill!
      for (const dotX of [0.40, 0.50, 0.60]) {
        if (Math.hypot(u - dotX, v - 0.8475) < 0.016) {
          r = 255; g = 255; b = 255;
        }
      }
    }
  }

  return [clamp(r), clamp(g), clamp(b)];
}

// Render master 512x512 RGB image, then resample cleanly to all required iOS icon sizes
const MASTER = 512;
const masterRgb = Buffer.alloc(MASTER * MASTER * 3);
for (let y = 0; y < MASTER; y++) {
  for (let x = 0; x < MASTER; x++) {
    const [r, g, b] = sampleIconColor((x + 0.5) / MASTER, (y + 0.5) / MASTER);
    const idx = (y * MASTER + x) * 3;
    masterRgb[idx] = r;
    masterRgb[idx + 1] = g;
    masterRgb[idx + 2] = b;
  }
}

function renderResizedPng(sizePx) {
  const out = Buffer.alloc(sizePx * sizePx * 3);
  const scale = MASTER / sizePx;
  for (let y = 0; y < sizePx; y++) {
    for (let x = 0; x < sizePx; x++) {
      // Bilinear / box sample from masterRgb
      const sx0 = Math.floor(x * scale);
      const sy0 = Math.floor(y * scale);
      const sx1 = Math.min(MASTER - 1, Math.ceil((x + 1) * scale) - 1);
      const sy1 = Math.min(MASTER - 1, Math.ceil((y + 1) * scale) - 1);
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      const step = Math.max(1, Math.floor((sx1 - sx0 + 1) / 2));
      for (let yy = sy0; yy <= sy1; yy += step) {
        for (let xx = sx0; xx <= sx1; xx += step) {
          const m = (yy * MASTER + xx) * 3;
          sr += masterRgb[m];
          sg += masterRgb[m + 1];
          sb += masterRgb[m + 2];
          cnt++;
        }
      }
      if (cnt === 0) {
        const mx = Math.min(MASTER - 1, Math.floor((x + 0.5) * scale));
        const my = Math.min(MASTER - 1, Math.floor((y + 0.5) * scale));
        const m = (my * MASTER + mx) * 3;
        sr = masterRgb[m]; sg = masterRgb[m + 1]; sb = masterRgb[m + 2]; cnt = 1;
      }
      const o = (y * sizePx + x) * 3;
      out[o] = Math.round(sr / cnt);
      out[o + 1] = Math.round(sg / cnt);
      out[o + 2] = Math.round(sb / cnt);
    }
  }
  return encodeOpaqueRgbPng(sizePx, sizePx, out);
}

const iconsetDir = path.resolve('ios-app/Assets.xcassets/AppIcon.appiconset');
fs.mkdirSync(iconsetDir, { recursive: true });
fs.writeFileSync(
  path.resolve('ios-app/Assets.xcassets/Contents.json'),
  JSON.stringify({ info: { author: 'xcode', version: 1 } }, null, 2)
);

const specs = [
  { idiom: 'iphone', size: '20x20', scale: '2x', px: 40, file: 'Icon-40.png' },
  { idiom: 'iphone', size: '20x20', scale: '3x', px: 60, file: 'Icon-60.png' },
  { idiom: 'iphone', size: '29x29', scale: '2x', px: 58, file: 'Icon-58.png' },
  { idiom: 'iphone', size: '29x29', scale: '3x', px: 87, file: 'Icon-87.png' },
  { idiom: 'iphone', size: '40x40', scale: '2x', px: 80, file: 'Icon-80.png' },
  { idiom: 'iphone', size: '40x40', scale: '3x', px: 120, file: 'Icon-120-spot.png' },
  { idiom: 'iphone', size: '60x60', scale: '2x', px: 120, file: 'Icon-120.png' },
  { idiom: 'iphone', size: '60x60', scale: '3x', px: 180, file: 'Icon-180.png' },
  { idiom: 'ipad', size: '20x20', scale: '1x', px: 20, file: 'Icon-20.png' },
  { idiom: 'ipad', size: '20x20', scale: '2x', px: 40, file: 'Icon-40-ipad.png' },
  { idiom: 'ipad', size: '29x29', scale: '1x', px: 29, file: 'Icon-29.png' },
  { idiom: 'ipad', size: '29x29', scale: '2x', px: 58, file: 'Icon-58-ipad.png' },
  { idiom: 'ipad', size: '40x40', scale: '1x', px: 40, file: 'Icon-40-spot-ipad.png' },
  { idiom: 'ipad', size: '40x40', scale: '2x', px: 80, file: 'Icon-80-ipad.png' },
  { idiom: 'ipad', size: '76x76', scale: '1x', px: 76, file: 'Icon-76.png' },
  { idiom: 'ipad', size: '76x76', scale: '2x', px: 152, file: 'Icon-152.png' },
  { idiom: 'ipad', size: '83.5x83.5', scale: '2x', px: 167, file: 'Icon-167.png' },
  { idiom: 'ios-marketing', size: '1024x1024', scale: '1x', px: 1024, file: 'Icon-1024.png' }
];

const cache = new Map();
for (const s of specs) {
  if (!cache.has(s.px)) cache.set(s.px, renderResizedPng(s.px));
  fs.writeFileSync(path.join(iconsetDir, s.file), cache.get(s.px));
}

// Also update fallback root Resources PNGs for AltServer desktop parser
fs.mkdirSync('ios-app/Resources', { recursive: true });
fs.writeFileSync('ios-app/Resources/AppIcon60x60@2x.png', cache.get(120));
fs.writeFileSync('ios-app/Resources/AppIcon60x60@3x.png', cache.get(180));

const contentsJson = {
  images: specs.map(s => ({
    filename: s.file,
    idiom: s.idiom,
    scale: s.scale,
    size: s.size
  })),
  info: { author: 'xcode', version: 1 }
};
fs.writeFileSync(path.join(iconsetDir, 'Contents.json'), JSON.stringify(contentsJson, null, 2));
console.log(`Generated ${specs.length} opaque RGB AppIcon PNGs in ${iconsetDir}`);
