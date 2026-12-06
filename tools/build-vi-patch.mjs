import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { openRom, parseNarc } from './narc.mjs';
import { patchNftrVietnameseCrisp } from './vi-nftr-font.mjs';
import { SKIP_A002_BANKS } from './translate-full-vi.mjs';

const ROM_PATH = process.argv[2] || 'c:/Users/thai1/Downloads/shishi/Boundless Black 2 v1.0.8.nds';
const OUT_VPACK = process.argv[3] || 'c:/Users/thai1/Downloads/shishi/patches/boundless-black-2-vi.vpack';
const CACHE_PATH = 'c:/Users/thai1/Downloads/shishi/tools/vi-translation-cache.json';

// ===================== 1. GEN 5 EXACT TEXT CODEC =====================
export function decodeBankExact(buf) {
  const numSections = buf.readUInt16LE(0);
  const numEntries = buf.readUInt16LE(2);
  const sections = [];
  for (let s = 0; s < numSections; s++) {
    const secOff = buf.readUInt32LE(12 + s * 4);
    const entries = [];
    for (let i = 0; i < numEntries; i++) {
      const recOff = secOff + 4 + i * 8;
      const strRelOff = buf.readUInt32LE(recOff);
      const charCount = buf.readUInt16LE(recOff + 4);
      const flags = buf.readUInt16LE(recOff + 6);
      const strOff = secOff + strRelOff;
      let key = (0x7C89 + i * 0x2983) & 0xFFFF;
      const raw = [];
      for (let j = 0; j < charCount; j++) {
        raw.push((buf.readUInt16LE(strOff + j * 2) ^ key) & 0xFFFF);
        key = ((key << 3) | (key >>> 13)) & 0xFFFF;
      }
      let codePoints = raw;
      if (raw[0] === 0xF100) {
        codePoints = [];
        let container = 0, bitCount = 0;
        for (let j = 1; j < raw.length; j++) {
          container |= (raw[j] & 0xFFFF) << bitCount;
          bitCount += 16;
          while (bitCount >= 9) {
            const c9 = container & 0x1FF;
            container >>>= 9;
            bitCount -= 9;
            if (c9 === 0x1FF) { j = raw.length; break; }
            codePoints.push(c9);
          }
        }
        codePoints.push(0xFFFF);
      }
      let text = '';
      for (let j = 0; j < codePoints.length; j++) {
        const c = codePoints[j];
        if (c === 0xFFFF) break;
        if (c === 0xFFFE) { text += '\n'; continue; }
        if (c === 0xF000) {
          const vType = codePoints[j + 1] ?? 0;
          const argCnt = codePoints[j + 2] ?? 0;
          const args = [];
          for (let a = 0; a < argCnt; a++) args.push((codePoints[j + 3 + a] ?? 0).toString(16));
          text += `{V:${vType.toString(16)}${args.length ? ':' + args.join(',') : ''}}`;
          j += 2 + argCnt;
          continue;
        }
        if (c >= 0xE000) { text += `{U:${c.toString(16)}}`; continue; }
        text += String.fromCharCode(c);
      }
      entries.push({ text, flags, origRaw: raw });
    }
    sections.push(entries);
  }
  return { numSections, numEntries, sections };
}

function stringToCodePoints(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '\n') { out.push(0xFFFE); continue; }
    if (str[i] === '{' && (str.startsWith('{V:', i) || str.startsWith('{U:', i))) {
      const end = str.indexOf('}', i);
      if (end !== -1) {
        const body = str.slice(i + 1, end);
        if (body.startsWith('U:')) {
          out.push(parseInt(body.slice(2), 16) & 0xFFFF);
        } else {
          const parts = body.slice(2).split(':');
          const vType = parseInt(parts[0], 16) & 0xFFFF;
          const args = parts[1] ? parts[1].split(',').map(x => parseInt(x, 16) & 0xFFFF) : [];
          out.push(0xF000, vType, args.length, ...args);
        }
        i = end;
        continue;
      }
    }
    out.push(str.charCodeAt(i) & 0xFFFF);
  }
  out.push(0xFFFF);
  return out;
}

export function encodeBankExact(decoded, modifiedSet) {
  const { numSections, numEntries, sections } = decoded;
  const headerSize = 12 + numSections * 4;
  const secBufs = [];
  for (let s = 0; s < numSections; s++) {
    const entries = sections[s];
    const tableSize = 4 + numEntries * 8;
    const rawEntries = [];
    let dataSize = 0;
    for (let i = 0; i < numEntries; i++) {
      const ent = entries[i];
      const useRaw = (modifiedSet && !modifiedSet.has(`${s}:${i}`)) ? ent.origRaw : stringToCodePoints(ent.text);
      const buf = Buffer.alloc(useRaw.length * 2);
      let key = (0x7C89 + i * 0x2983) & 0xFFFF;
      for (let j = 0; j < useRaw.length; j++) {
        buf.writeUInt16LE((useRaw[j] ^ key) & 0xFFFF, j * 2);
        key = ((key << 3) | (key >>> 13)) & 0xFFFF;
      }
      rawEntries.push({ buf, charCount: useRaw.length, flags: ent.flags });
      dataSize += buf.length;
    }
    const secSize = tableSize + dataSize;
    const secBuf = Buffer.alloc(secSize);
    secBuf.writeUInt32LE(secSize, 0);
    let curOff = tableSize;
    for (let i = 0; i < numEntries; i++) {
      const r = rawEntries[i];
      secBuf.writeUInt32LE(curOff, 4 + i * 8);
      secBuf.writeUInt16LE(r.charCount, 4 + i * 8 + 4);
      secBuf.writeUInt16LE(r.flags, 4 + i * 8 + 6);
      r.buf.copy(secBuf, curOff);
      curOff += r.buf.length;
    }
    secBufs.push(secBuf);
  }
  const maxSecSize = Math.max(...secBufs.map(b => b.length));
  const totalSize = headerSize + secBufs.reduce((a, b) => a + b.length, 0);
  const out = Buffer.alloc(totalSize);
  out.writeUInt16LE(numSections, 0);
  out.writeUInt16LE(numEntries, 2);
  out.writeUInt32LE(maxSecSize, 4);
  out.writeUInt32LE(0, 8);
  let pos = headerSize;
  for (let s = 0; s < numSections; s++) {
    out.writeUInt32LE(pos, 12 + s * 4);
    secBufs[s].copy(out, pos);
    pos += secBufs[s].length;
  }
  return out;
}

// ===================== 2. PIXEL-PERFECT VIETNAMESE NFTR FONT PATCHER =====================
// Complete table of all Vietnamese characters not already in BW2 Latin-1 (0x00..0xFF)
// Each spec: [char, baseChar, shapeMod, toneMod]
// shapeMod: '' | 'breve' | 'circ' | 'horn' | 'bar'
// toneMod:  '' | 'acute' | 'grave' | 'hook' | 'tilde' | 'dot'
const VI_SPECS = [
  // Lowercase
  ['ă', 'a', 'breve', ''], ['ắ', 'a', 'breve', 'acute'], ['ằ', 'a', 'breve', 'grave'],
  ['ẳ', 'a', 'breve', 'hook'], ['ẵ', 'a', 'breve', 'tilde'], ['ặ', 'a', 'breve', 'dot'],
  ['ả', 'a', '', 'hook'], ['ã', 'a', '', 'tilde'], ['ạ', 'a', '', 'dot'],
  ['ấ', 'a', 'circ', 'acute'], ['ầ', 'a', 'circ', 'grave'], ['ẩ', 'a', 'circ', 'hook'],
  ['ẫ', 'a', 'circ', 'tilde'], ['ậ', 'a', 'circ', 'dot'],
  ['đ', 'd', 'bar', ''],
  ['ẻ', 'e', '', 'hook'], ['ẽ', 'e', '', 'tilde'], ['ẹ', 'e', '', 'dot'],
  ['ế', 'e', 'circ', 'acute'], ['ề', 'e', 'circ', 'grave'], ['ể', 'e', 'circ', 'hook'],
  ['ễ', 'e', 'circ', 'tilde'], ['ệ', 'e', 'circ', 'dot'],
  ['ỉ', 'i', '', 'hook'], ['ĩ', 'i', '', 'tilde'], ['ị', 'i', '', 'dot'],
  ['ỏ', 'o', '', 'hook'], ['õ', 'o', '', 'tilde'], ['ọ', 'o', '', 'dot'],
  ['ố', 'o', 'circ', 'acute'], ['ồ', 'o', 'circ', 'grave'], ['ổ', 'o', 'circ', 'hook'],
  ['ỗ', 'o', 'circ', 'tilde'], ['ộ', 'o', 'circ', 'dot'],
  ['ơ', 'o', 'horn', ''], ['ớ', 'o', 'horn', 'acute'], ['ờ', 'o', 'horn', 'grave'],
  ['ở', 'o', 'horn', 'hook'], ['ỡ', 'o', 'horn', 'tilde'], ['ợ', 'o', 'horn', 'dot'],
  ['ủ', 'u', '', 'hook'], ['ũ', 'u', '', 'tilde'], ['ụ', 'u', '', 'dot'],
  ['ư', 'u', 'horn', ''], ['ứ', 'u', 'horn', 'acute'], ['ừ', 'u', 'horn', 'grave'],
  ['ử', 'u', 'horn', 'hook'], ['ữ', 'u', 'horn', 'tilde'], ['ự', 'u', 'horn', 'dot'],
  ['ỳ', 'y', '', 'grave'], ['ỷ', 'y', '', 'hook'], ['ỹ', 'y', '', 'tilde'], ['ỵ', 'y', '', 'dot'],
  // Uppercase
  ['Ă', 'A', 'breve', ''], ['Ắ', 'A', 'breve', 'acute'], ['Ằ', 'A', 'breve', 'grave'],
  ['Ẳ', 'A', 'breve', 'hook'], ['Ẵ', 'A', 'breve', 'tilde'], ['Ặ', 'A', 'breve', 'dot'],
  ['Ả', 'A', '', 'hook'], ['Ã', 'A', '', 'tilde'], ['Ạ', 'A', '', 'dot'],
  ['Ấ', 'A', 'circ', 'acute'], ['Ầ', 'A', 'circ', 'grave'], ['Ẩ', 'A', 'circ', 'hook'],
  ['Ẫ', 'A', 'circ', 'tilde'], ['Ậ', 'A', 'circ', 'dot'],
  ['Đ', 'D', 'bar', ''],
  ['Ẻ', 'E', '', 'hook'], ['Ẽ', 'E', '', 'tilde'], ['Ẹ', 'E', '', 'dot'],
  ['Ế', 'E', 'circ', 'acute'], ['Ề', 'E', 'circ', 'grave'], ['Ể', 'E', 'circ', 'hook'],
  ['Ễ', 'E', 'circ', 'tilde'], ['Ệ', 'E', 'circ', 'dot'],
  ['Ỉ', 'I', '', 'hook'], ['Ĩ', 'I', '', 'tilde'], ['Ị', 'I', '', 'dot'],
  ['Ỏ', 'O', '', 'hook'], ['Õ', 'O', '', 'tilde'], ['Ọ', 'O', '', 'dot'],
  ['Ố', 'O', 'circ', 'acute'], ['Ồ', 'O', 'circ', 'grave'], ['Ổ', 'O', 'circ', 'hook'],
  ['Ỗ', 'O', 'circ', 'tilde'], ['Ộ', 'O', 'circ', 'dot'],
  ['Ơ', 'O', 'horn', ''], ['Ớ', 'O', 'horn', 'acute'], ['Ờ', 'O', 'horn', 'grave'],
  ['Ở', 'O', 'horn', 'hook'], ['Ỡ', 'O', 'horn', 'tilde'], ['Ợ', 'O', 'horn', 'dot'],
  ['Ủ', 'U', '', 'hook'], ['Ũ', 'U', '', 'tilde'], ['Ụ', 'U', '', 'dot'],
  ['Ư', 'U', 'horn', ''], ['Ứ', 'U', 'horn', 'acute'], ['Ừ', 'U', 'horn', 'grave'],
  ['Ử', 'U', 'horn', 'hook'], ['Ữ', 'U', 'horn', 'tilde'], ['Ự', 'U', 'horn', 'dot'],
  ['Ỳ', 'Y', '', 'grave'], ['Ỷ', 'Y', '', 'hook'], ['Ỹ', 'Y', '', 'tilde'], ['Ỵ', 'Y', '', 'dot']
];

function patchNftrVietnamese(origBuf) {
  const buf = Buffer.from(origBuf);
  const fnifOff = buf.readUInt16LE(12);
  const plgcPayload = buf.readUInt32LE(fnifOff + 16);
  const pamcPayload = buf.readUInt32LE(fnifOff + 24);

  const cellW = buf[plgcPayload + 0];
  const cellH = buf[plgcPayload + 1];
  const cellSize = buf.readUInt16LE(plgcPayload + 2);
  const bpp = buf[plgcPayload + 6];
  const glyphsBase = plgcPayload + 8;

  const charToGlyph = new Map();
  let pamcType2Off = 0;
  let cur = pamcPayload;
  while (cur && cur < buf.length) {
    const cFirst = buf.readUInt16LE(cur + 0);
    const cLast = buf.readUInt16LE(cur + 2);
    const cType = buf.readUInt16LE(cur + 4);
    const next = buf.readUInt32LE(cur + 8);
    if (cType === 0) {
      const gStart = buf.readUInt16LE(cur + 12);
      for (let c = cFirst; c <= cLast; c++) charToGlyph.set(c, gStart + (c - cFirst));
    } else if (cType === 1) {
      for (let c = cFirst; c <= cLast; c++) {
        const g = buf.readUInt16LE(cur + 12 + (c - cFirst) * 2);
        if (g !== 0xFFFF) charToGlyph.set(c, g);
      }
    } else if (cType === 2) {
      pamcType2Off = cur;
      const cnt = buf.readUInt16LE(cur + 12);
      for (let k = 0; k < cnt; k++) {
        charToGlyph.set(buf.readUInt16LE(cur + 14 + k * 4), buf.readUInt16LE(cur + 14 + k * 4 + 2));
      }
    }
    cur = next;
  }

  if (!pamcType2Off) throw new Error('NFTR missing type=2 PAMC');

  function readGlyph(gIdx) {
    const off = glyphsBase + gIdx * cellSize;
    const widths = [buf[off], buf[off + 1], buf[off + 2]];
    const pxOff = off + 3;
    const grid = Array.from({ length: cellH }, () => new Uint8Array(cellW));
    let bitPos = 0;
    for (let y = 0; y < cellH; y++) {
      for (let x = 0; x < cellW; x++) {
        const byteIdx = pxOff + (bitPos >> 3);
        const shift = 6 - (bitPos & 7);
        grid[y][x] = (buf[byteIdx] >> shift) & 3;
        bitPos += bpp;
      }
    }
    return { widths, grid };
  }

  function writeGlyph(gIdx, widths, grid) {
    const off = glyphsBase + gIdx * cellSize;
    buf[off] = widths[0];
    buf[off + 1] = widths[1];
    buf[off + 2] = widths[2];
    const pxOff = off + 3;
    buf.fill(0, pxOff, off + cellSize);
    let bitPos = 0;
    for (let y = 0; y < cellH; y++) {
      for (let x = 0; x < cellW; x++) {
        const val = grid[y][x] & 3;
        if (val) {
          const byteIdx = pxOff + (bitPos >> 3);
          const shift = 6 - (bitPos & 7);
          buf[byteIdx] |= (val << shift);
        }
        bitPos += bpp;
      }
    }
  }

  function inkBounds(grid) {
    let minX = cellW, maxX = -1, minY = cellH, maxY = -1;
    for (let y = 0; y < cellH; y++) {
      for (let x = 0; x < cellW; x++) {
        if (grid[y][x] === 1) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    return { minX, maxX, minY, maxY };
  }

  function stampPixels(grid, pts) {
    for (const [x, y] of pts) {
      if (x >= 0 && x < cellW && y >= 0 && y < cellH) {
        grid[y][x] = 1;
      }
    }
    // Add matching Nintendo DS drop shadow (right + bottom) wherever transparent
    for (const [x, y] of pts) {
      if (x + 1 < cellW && y >= 0 && y < cellH && grid[y][x + 1] === 0) grid[y][x + 1] = 2;
      if (x >= 0 && x < cellW && y + 1 < cellH && grid[y + 1][x] === 0) grid[y + 1][x] = 2;
    }
  }

  function shiftGridDown(grid, dy) {
    if (dy <= 0) return grid;
    const out = Array.from({ length: cellH }, () => new Uint8Array(cellW));
    for (let y = 0; y < cellH - dy; y++) {
      for (let x = 0; x < cellW; x++) out[y + dy][x] = grid[y][x];
    }
    return out;
  }

  function synthesizeGlyph(baseChar, shapeMod, toneMod) {
    const baseIdx = charToGlyph.get(baseChar.charCodeAt(0));
    const { widths, grid: origGrid } = readGlyph(baseIdx);
    let grid = origGrid.map(r => new Uint8Array(r));
    const newW = [...widths];
    const isUpper = baseChar === baseChar.toUpperCase();

    // For lowercase 'i' with diacritic above, remove its native top dot so diacritic sits cleanly!
    if (baseChar === 'i' && (toneMod === 'hook' || toneMod === 'tilde' || toneMod === 'acute' || toneMod === 'grave')) {
      const b0 = inkBounds(grid);
      for (let y = b0.minY; y <= Math.min(cellH - 1, b0.minY + 2); y++) {
        for (let x = 0; x < cellW; x++) {
          if (y <= b0.minY + 1) grid[y][x] = 0;
        }
      }
    }

    let b = inkBounds(grid);
    // Ensure top headroom for stacked diacritics (e.g. ắ, ấ, ế, ố on uppercase or compact 10x10 font)
    const needsHeadroom = (shapeMod === 'breve' || shapeMod === 'circ')
      ? (toneMod && toneMod !== 'dot' ? 4 : 3)
      : (toneMod && toneMod !== 'dot' ? 3 : 0);
    if (needsHeadroom > 0 && b.minY < needsHeadroom && b.maxY < cellH - 1) {
      const maxShift = Math.min(needsHeadroom - b.minY, (cellH - 1) - b.maxY);
      if (maxShift > 0) {
        grid = shiftGridDown(grid, maxShift);
        b = inkBounds(grid);
      }
    }

    const cx = Math.floor((b.minX + b.maxX) / 2);
    const topY = Math.max(0, b.minY - 2);

    // 1. Apply letter-shape modifier (bar, horn, breve, circumflex)
    if (shapeMod === 'bar') {
      if (isUpper) {
        // Đ: shift D 1px right so horizontal bar protrudes crisply to the LEFT of the stem (authentic Vietnamese Đ!)
        const shifted = Array.from({ length: cellH }, () => new Uint8Array(cellW));
        for (let y = 0; y < cellH; y++) {
          for (let x = 0; x < cellW - 1; x++) shifted[y][x + 1] = grid[y][x];
        }
        grid = shifted;
        b = inkBounds(grid);
        newW[1] = Math.min(cellW, newW[1] + 1);
        newW[2] = Math.min(cellW, newW[2] + 1);
        const midY = Math.floor((b.minY + b.maxY) / 2);
        const sx = Math.max(1, b.minX);
        stampPixels(grid, [[sx - 1, midY], [sx, midY], [sx + 1, midY]]);
      } else {
        // đ: horizontal bar across upper ascender of d
        const barY = Math.min(cellH - 1, b.minY + 1);
        const rx = b.maxX;
        stampPixels(grid, [[rx - 2, barY], [rx - 1, barY], [rx, barY], [Math.min(cellW - 1, rx + 1), barY]]);
        if (rx + 1 >= newW[1]) {
          newW[1] = Math.min(cellW, rx + 2);
          newW[2] = Math.max(newW[2], newW[1]);
        }
      }
    } else if (shapeMod === 'horn') {
      // ơ / ư / Ơ / Ư: crisp whisker on top-right edge
      const hx = Math.min(cellW - 2, b.maxX + 1);
      const hy = Math.max(0, b.minY);
      stampPixels(grid, [[hx, hy], [hx + 1, Math.max(0, hy - 1)], [hx, hy + 1]]);
      if (hx + 1 >= newW[1]) {
        newW[1] = Math.min(cellW, hx + 2);
        newW[2] = Math.max(newW[2], newW[1] + 1);
      }
    } else if (shapeMod === 'breve') {
      // ă / Ă: u-shaped cup centered above letter
      const by = Math.max(1, b.minY - 2);
      stampPixels(grid, [[cx - 1, by - 1], [cx, by], [cx + 1, by - 1]]);
    } else if (shapeMod === 'circ') {
      // â / ê / ô / Â / Ê / Ô: sharp ^ hat
      const by = Math.max(1, b.minY - 2);
      stampPixels(grid, [[cx - 1, by], [cx, by - 1], [cx + 1, by]]);
    }

    // 2. Apply tone mark (acute, grave, hook, tilde, dot)
    const stacked = (shapeMod === 'breve' || shapeMod === 'circ');
    if (toneMod === 'dot') {
      // Nặng: crisp dot centered right below baseline
      const dy = Math.min(cellH - 1, b.maxY + 1);
      // Clear any shadow right on dot spot so dot shines clearly
      if (dy < cellH) {
        if (dy === b.maxY) {
          // Font 1 (10x10) tight bottom: place dot at very bottom row
          stampPixels(grid, [[cx, cellH - 1]]);
        } else {
          stampPixels(grid, [[cx, dy]]);
        }
      }
    } else if (toneMod) {
      // Position tone mark cleanly above (or to right of ^/˘ when stacked!)
      const ty = stacked ? Math.max(0, b.minY - 4) : Math.max(0, b.minY - 3);
      const tx = stacked ? Math.min(cellW - 3, cx + 1) : cx;
      if (toneMod === 'acute') {
        if (stacked) {
          stampPixels(grid, [[tx + 1, ty], [tx, ty + 1]]);
        } else {
          stampPixels(grid, [[cx + 1, ty], [cx, ty + 1]]);
        }
      } else if (toneMod === 'grave') {
        const gx = stacked ? Math.max(1, cx - 1) : cx;
        stampPixels(grid, [[gx - 1, ty], [gx, ty + 1]]);
      } else if (toneMod === 'hook') {
        // Hỏi: tiny curved '?' above
        const hx = stacked ? Math.min(cellW - 3, cx + 1) : cx;
        stampPixels(grid, [[hx - 1, ty], [hx, ty], [hx, ty + 1]]);
      } else if (toneMod === 'tilde') {
        // Ngã: crisp '~' wave
        const wx = Math.max(1, Math.min(cellW - 3, cx));
        stampPixels(grid, [[wx - 1, ty + 1], [wx, ty], [wx + 1, ty + 1], [wx + 2, ty]]);
      }
    }

    return { widths: newW, grid };
  }

  // Read all entries from PAMC #8 (type=2)
  const cnt = buf.readUInt16LE(pamcType2Off + 12);
  const entries = [];
  for (let k = 0; k < cnt; k++) {
    entries.push({
      code: buf.readUInt16LE(pamcType2Off + 14 + k * 4),
      glyph: buf.readUInt16LE(pamcType2Off + 14 + k * 4 + 2)
    });
  }

  // Filter missing specs (not already mapped in any PAMC)
  const toInject = VI_SPECS.filter(([ch]) => !charToGlyph.has(ch.charCodeAt(0)));
  // Repurpose high CJK Kanji entries (>= 0x8E00, never used in English/Vietnamese Boundless Black 2)
  const donorIndices = [];
  for (let k = entries.length - 1; k >= 0 && donorIndices.length < toInject.length; k--) {
    if (entries[k].code >= 0x8E00 && entries[k].code <= 0x9FA0) {
      donorIndices.push(k);
    }
  }
  if (donorIndices.length < toInject.length) {
    throw new Error(`Not enough donor Kanji slots: ${donorIndices.length} < ${toInject.length}`);
  }

  for (let i = 0; i < toInject.length; i++) {
    const [ch, baseChar, shapeMod, toneMod] = toInject[i];
    const donorPos = donorIndices[i];
    const targetGlyphIdx = entries[donorPos].glyph;
    const { widths, grid } = synthesizeGlyph(baseChar, shapeMod, toneMod);
    writeGlyph(targetGlyphIdx, widths, grid);
    entries[donorPos].code = ch.charCodeAt(0);
  }

  // CRITICAL: Sort type=2 PAMC entries strictly ascending by charCode for DS binary search!
  entries.sort((a, b) => a.code - b.code);
  for (let k = 0; k < cnt; k++) {
    buf.writeUInt16LE(entries[k].code, pamcType2Off + 14 + k * 4);
    buf.writeUInt16LE(entries[k].glyph, pamcType2Off + 14 + k * 4 + 2);
  }
  return { buf, injected: toInject.length };
}

// ===================== 3. VIETNAMESE TRANSLATION DICTIONARIES =====================
const A002_TRANSLATIONS = {
  // Bank 371: Title Screen / Continue / Unova Link / C-Gear
  371: {
    0: 'TIẾP TỤC',
    1: 'TRÒ CHƠI MỚI',
    2: 'QUÀ BÍ ẨN',
    3: 'CÀI ĐẶT WI-FI',
    4: 'GIẢI ĐẤU CHIẾN ĐẤU',
    5: 'CÀI ĐẶT GAME SYNC',
    7: 'KIỂM TRA MIC',
    8: 'UNOVA LINK',
    10: 'Thời gian: {V:202:0}:{V:201:1}',
    11: 'Pokédex: {V:202:0}',
    12: 'Huy hiệu: {V:201:0}',
    18: 'Dữ liệu đã lưu',
    19: 'Cài đặt Hệ thống Khóa',
    20: 'Chế độ Dễ',
    21: 'Chế độ Thử Thách',
    22: 'Rừng Trắng',
    23: 'Thành phố Đen',
    30: 'Cảnh báo!',
    32: 'Cảnh báo!',
    33: 'Đã có tệp lưu trò chơi.\nNếu bạn bắt đầu cuộc phiêu lưu mới,\nbạn sẽ không thể lưu được.\nBạn vẫn muốn bắt đầu chứ?',
    34: 'Nút A: Bắt đầu phiêu lưu',
    35: 'Nút B: Quay lại menu',
    36: 'Bật kết nối C-Gear không?',
    37: 'Một số tính năng C-Gear sẽ bị\nhạn chế. Bạn đồng ý chứ?'
  },
  // Bank 67: Key System / Difficulty Settings (verified exact 1-based indices!)
  67: {
    1: 'Hệ thống Khóa',
    2: 'GỬI VÀ NHẬN KHÓA',
    3: 'CÀI ĐẶT HỆ THỐNG KHÓA',
    5: 'CHỌN ĐỘ KHÓ',
    6: 'ĐỔI THÀNH PHỐ',
    7: 'QUAY LẠI',
    8: 'CHẾ ĐỘ DỄ',
    9: 'CHẾ ĐỘ THƯỜNG',
    10: 'CHẾ ĐỘ THỬ THÁCH',
    11: 'THÀNH PHỐ ĐEN',
    12: 'RỪNG TRẮNG',
    13: 'Khóa đang có',
    14: 'Khóa Chế độ Dễ',
    15: 'Khóa Thử Thách',
    22: 'Đổi độ khó trò chơi.\nChế độ hiện tại là Dễ.',
    23: 'Đổi độ khó trò chơi.\nChế độ hiện tại là Thường.',
    24: 'Đổi độ khó trò chơi.\nChế độ hiện tại là Thử Thách.\nTrận đấu Trainer khó hơn bình thường.',
    29: 'Đang lưu dữ liệu...\nĐừng tắt nguồn máy.'
  },
  // Bank 38: Overworld X-Menu
  38: {
    1: 'POKÉDEX',
    2: 'POKÉMON',
    3: 'TÚI ĐỒ',
    5: 'LƯU GAME',
    6: 'CÀI ĐẶT',
    10: 'RỜI KHỎI'
  },
  // Bank 32: Options Menu
  32: {
    0: 'CÀI ĐẶT',
    1: 'TỐC ĐỘ CHỮ',
    2: 'HIỆU ỨNG ĐẤU',
    3: 'KIỂU ĐẤU',
    4: 'ÂM THANH',
    5: 'KÝ TỰ',
    7: 'LƯU TRƯỚC IR',
    8: 'XÁC NHẬN',
    9: 'THOÁT',
    10: 'CHẬM',
    11: 'VỪA',
    12: 'NHANH',
    13: 'BẬT',
    14: 'TẮT',
    15: 'ĐỔI',
    16: 'CỐ ĐỊNH',
    17: 'STEREO',
    18: 'MONO',
    23: 'LƯU',
    24: 'KHÔNG LƯU',
    25: 'Chọn một trong ba tốc độ\nhiển thị chữ.',
    26: 'Chọn bật hoặc tắt hiệu ứng\nchiêu thức khi chiến đấu.',
    27: 'Chọn có cho phép đổi Pokémon\nkhi Pokémon đối thủ gục ngã.',
    28: 'Chọn chế độ phát âm thanh.',
    33: 'Bạn có muốn lưu các thay đổi này?',
    34: 'CÓ',
    35: 'KHÔNG'
  },
  // Bank 41: Saving Game
  41: {
    3: 'Đang lưu dữ liệu...\nĐừng tắt nguồn máy.',
    4: '{V:100:0} đã lưu trò chơi.',
    5: 'Đã có sẵn dữ liệu lưu.\nKhông thể lưu đè tại đây.'
  },
  // Bank 44: Save prompts
  44: {
    3: 'Bạn có muốn lưu trò chơi không?',
    4: 'CÓ',
    5: 'KHÔNG',
    6: 'Đang lưu dữ liệu...\nĐừng tắt nguồn máy.',
    13: 'Vui lòng chờ trong giây lát...'
  },
  // Bank 65: Bag Pockets
  65: {
    0: 'VẬT PHẨM',
    1: 'THUỐC MEN',
    2: 'TM & HM',
    3: 'QUẢ MỌNG',
    4: 'ĐỒ CHÌA KHÓA'
  },
  // Bank 1: Battle Bag
  1: {
    0: 'HP/PP',
    1: 'HỒI PHỤC',
    2: 'TRẠNG THÁI',
    3: 'HỒI PHỤC',
    6: 'ĐỒ CHIẾN ĐẤU',
    7: 'BÓNG POKÉ',
    8: 'VỪA DÙNG',
    22: 'HP/PP',
    23: 'HỒI PHỤC',
    24: 'TRẠNG THÁI',
    25: 'HỒI PHỤC',
    26: 'BÓNG POKÉ',
    27: 'ĐỒ CHIẾN ĐẤU',
    31: 'DÙNG',
    44: 'Không được! Không thể nhắm khi\ncó hai Pokémon cùng lúc!',
    45: 'Hộp PC đã hết chỗ trống!',
    47: 'Không thể nhắm vào Pokémon\nđang khuất tầm nhìn!'
  },
  // Bank 2: Party & Battle Switch Menu
  2: {
    6: 'Chọn một Pokémon.',
    7: 'Dùng lên Pokémon nào?',
    9: 'Chọn Pokémon ra trận?',
    10: 'Đổi Pokémon nào ra sân?',
    21: 'ĐỔI',
    24: 'THÔNG TIN',
    25: 'XEM CHIÊU',
    26: 'KHÔNG THỂ ĐẤU',
    27: 'ĐANG RA TRẬN',
    28: 'DỰ BỊ',
    29: 'CỦA ĐỒNG ĐỘI',
    30: 'Không cầm vật phẩm',
    35: 'CẤP TIẾP',
    42: 'CÔNG',
    44: 'THỦ',
    46: 'CÔNG ĐB',
    48: 'THỦ ĐB',
    50: 'TỐC ĐỘ',
    58: 'SỨC MẠNH',
    61: 'CHÍNH XÁC',
    63: 'PHÂN LOẠI',
    65: 'TRẠNG THÁI',
    69: 'HỦY'
  },
  // Bank 20: Battle Action Prompts & Level Up Box
  20: {
    1: 'CHẠY',
    5: 'GỌI POKÉMON TIẾP',
    6: 'ĐỔI POKÉMON',
    7: 'ĐẤU TIẾP',
    8: 'CÓ',
    9: 'KHÔNG',
    15: 'Đang kết nối. Vui lòng chờ...',
    16: 'HP Tối đa{V:bd05:0}+{V:201:1}\nCông{V:bd05:2}+{V:201:3}\nThủ{V:bd05:4}+{V:201:5}\nCông ĐB{V:bd05:6}+{V:201:7}\nThủ ĐB{V:bd05:8}+{V:201:9}\nTốc độ{V:bd05:a}+{V:201:b}',
    17: 'HP Tối đa{V:bd03:0}{V:202:1}\nCông{V:bd03:2}{V:202:3}\nThủ{V:bd03:4}{V:202:5}\nCông ĐB{V:bd03:6}{V:202:7}\nThủ ĐB{V:bd03:8}{V:202:9}\nTốc độ{V:bd03:a}{V:202:b}'
  },
  // Bank 27: 25 Pokémon Natures
  27: {
    0: 'Kiên Cường', 1: 'Cô Độc', 2: 'Dũng Cảm', 3: 'Cứng Rắn', 4: 'Tinh Nghịch',
    5: 'Táo Bạo', 6: 'Ngoan Ngoãn', 7: 'Thư Thái', 8: 'Lém Lỉnh', 9: 'Thong Dong',
    10: 'Nhút Nhát', 11: 'Hấp Tấp', 12: 'Nghiêm Túc', 13: 'Vui Vẻ', 14: 'Ngây Thơ',
    15: 'Khiêm Tốn', 16: 'Ôn Hòa', 17: 'Trầm Lặng', 18: 'Ngại Ngùng', 19: 'Nóng Nảy',
    20: 'Điềm Tĩnh', 21: 'Dịu Dàng', 22: 'Xấc Xược', 23: 'Cẩn Thận', 24: 'Kỳ Quặc'
  },
  // Bank 489: Pokémon Types
  489: {
    0: 'THƯỜNG', 1: 'GIÁC ĐẤU', 2: 'BAY', 3: 'ĐỘC', 4: 'ĐẤT', 5: 'ĐÁ',
    6: 'BỌ', 7: 'MA', 8: 'THÉP', 9: 'LỬA', 10: 'NƯỚC', 11: 'CỎ',
    12: 'ĐIỆN', 13: 'TÂM LINH', 14: 'BĂNG', 15: 'RỒNG', 16: 'BÓNG TỐI'
  },
  // Bank 54: New Game Prof. Juniper Intro
  54: {
    5: 'Đang tạo dữ liệu lưu.\nVui lòng chờ...',
    6: 'Xin chào!{V:be01}\nChào mừng đến với thế giới\nBoundless Black 2!{V:be01}',
    7: 'Ta là Giáo sư Juniper.\nMọi người gọi ta là Giáo sư Pokémon!{V:be01}',
    8: 'Đúng vậy! Thế giới này có rất nhiều\nsinh vật kỳ diệu gọi là Pokémon!{V:be01}',
    9: 'Pokémon sở hữu sức mạnh huyền bí.\nChúng có đủ hình dáng và kích cỡ!{V:be01}'
  },
  // Bank 17 & 19: Core Battle Log Messages
  17: {
    1: '{V:101:0} hoang dã xuất hiện!',
    2: 'Ôi! {V:101:0} và {V:101:1}\nhoang dã cùng xuất hiện!',
    3: '{V:101:0} hoang dã xuất hiện!',
    4: '{V:101:0} hoang dã xuất hiện!',
    6: '{V:101:0} xuất hiện!',
    8: '{V:100:0} thách đấu bạn!{V:be01}',
    9: '{V:10e:0} {V:100:1} và{V:be00}\n{V:10e:2} {V:100:3} thách đấu!{V:be01}',
    10: '{V:100:0} và {V:100:1}\nthách đấu bạn!{V:be01}',
    11: 'Lên nào, {V:102:0}!',
    12: 'Ra trận! {V:102:0} và\n{V:102:1}!',
    13: 'Ra trận! {V:102:0},\n{V:102:1} và {V:102:2}!',
    14: '{V:10e:0} {V:100:1} tung\n{V:102:2} ra sân!',
    15: '{V:10e:0} {V:100:1} tung\n{V:102:2} và {V:102:3}!',
    16: '{V:10e:0} {V:100:1} tung\n{V:102:2}, {V:102:3},{V:be00}\nvà {V:102:4}!',
    17: '{V:100:0} tung {V:102:1}\nra sân!',
    18: '{V:100:0} tung {V:102:1}\nvà {V:102:2}!',
    19: '{V:100:0} tung {V:102:1},\n{V:102:2} và {V:102:3}!',
    20: '{V:10e:0} {V:100:1} sắp\ntung {V:102:2}.{V:be00}\nBạn muốn đổi Pokémon không?',
    21: 'Tới lượt cậu, {V:102:0}!',
    22: 'Cố lên nhé, {V:102:0}!',
    23: 'Cố thêm chút nữa!\nĐừng bỏ cuộc, {V:102:0}!',
    24: 'Đối thủ yếu rồi!\nXông lên, {V:102:0}!',
    25: '{V:102:0}, đổi người!\nQuay về đi!',
    26: '{V:102:0}, quay về đi!',
    27: '{V:102:0}, đủ rồi!\nQuay về nghỉ nhé!',
    28: '{V:102:0}, tốt lắm!\nQuay về đi!',
    29: '{V:102:0}, làm tốt lắm!\nQuay về nhé!',
    30: '{V:10e:0} {V:100:1}\nthu hồi {V:102:2}!',
    31: '{V:100:0} thu hồi\n{V:102:1}!',
    32: 'Đánh trúng {V:200:0} lần!',
    33: '{V:100:0} đã dùng\n{V:109:1}.',
    34: '{V:100:0} đã dùng\n{V:109:1}.',
    35: '{V:10e:0} {V:100:1}\nđã dùng {V:109:2}!',
    42: '{V:10c:0} nhận được\n{V:206:1} điểm kinh nghiệm!',
    43: '{V:10c:0} nhận thêm\n{V:206:1} điểm kinh nghiệm!',
    44: 'Bạn đã đánh bại\n{V:10e:0} {V:100:1}!',
    45: 'Bạn đã đánh bại\n{V:10e:0} {V:100:1}{V:be00}\nvà {V:10e:2} {V:100:3}!',
    46: 'Bạn đã thua trước\n{V:10e:0} {V:100:1}!',
    48: 'Bạn đã đánh bại\n{V:100:0}!',
    49: 'Bạn đã đánh bại {V:100:0}\nvà {V:100:1}!',
    50: 'Bạn đã thua trước\n{V:100:0}!',
    54: '{V:100:0} đã hết Pokémon\ncó thể chiến đấu!{V:be01}',
    57: '{V:100:0} đã ngất xỉu!',
    58: '{V:100:0} nhận ${V:204:1}\ntiền thưởng chiến thắng!',
    60: '{V:10c:0} đã lên\ncấp Lv. {V:202:1}!',
    61: 'Ôi không!\nPokémon đã thoát ra!',
    62: 'Tiếc quá!\nTưởng bắt được rồi!',
    63: 'Ái chà!\nSuýt chút nữa thôi!',
    64: 'Trời ơi!\nSát nút lắm rồi!',
    65: 'Bắt được rồi!\nĐã thu phục {V:101:0}!',
    66: 'Dữ liệu {V:101:0} đã được\nthêm vào Pokédex.',
    67: 'Huấn luyện viên đã gạt bóng!{V:be01}\nĐừng ăn trộm Pokémon!',
    68: 'Nhưng không có tác dụng!',
    69: '{V:10c:0} sẽ làm gì tiếp theo?',
    70: '{V:100:0} sẽ làm gì?',
    71: '{V:be09:3c}Nhưng chiêu đã thất bại!',
    72: 'Chạy thoát an toàn!',
    73: 'Không thể chạy thoát!',
    74: 'Không thể trốn thoát!',
    75: '{V:102:0} hoang dã đã bỏ chạy!',
    78: 'Rất hiệu quả!',
    79: 'Không hiệu quả lắm...',
    80: 'Nó tự đánh mình vì bối rối!',
    81: 'Đòn chí mạng!',
    82: 'Chiêu này đã hết PP!',
    84: 'Ánh nắng trở nên gay gắt!',
    85: 'Trời bắt đầu đổ mưa!',
    86: 'Bão cát nổi lên!',
    87: 'Mưa đá bắt đầu rơi!',
    89: 'Nắng gắt đã dịu đi.',
    90: 'Trời đã tạnh mưa.',
    91: 'Bão cát đã tan.',
    92: 'Mưa đá đã ngừng.',
    94: 'Hiệu ứng thời tiết đã hết.'
  }
};
// Mirror bank 17 into bank 19 (Double/Link battle copy) preserving entry 7/69 differences
A002_TRANSLATIONS[19] = {
  ...A002_TRANSLATIONS[17],
  7: '{V:10e:0} {V:100:1}\nthách đấu bạn!{V:be01}',
  69: '{V:10c:0} sẽ làm gì?'
};

const A003_TRANSLATIONS = {
  // Bank 512: Pokémon Center Nurse
  512: {
    0: 'Chào mừng bạn đến\nTrung tâm Pokémon.{V:be01}\nChúng tôi sẽ hồi phục sức khỏe\ncho Pokémon của bạn.{V:be01}\nBạn muốn chữa trị Pokémon chứ?',
    1: 'Chào buổi sáng! Chào mừng đến\nTrung tâm Pokémon.{V:be01}\nChúng tôi sẽ hồi phục sức khỏe\ncho Pokémon của bạn.{V:be01}\nBạn muốn chữa trị Pokémon chứ?',
    2: 'Xin chào! Chào mừng đến\nTrung tâm Pokémon.{V:be01}\nChúng tôi sẽ hồi phục sức khỏe\ncho Pokémon của bạn.{V:be01}\nBạn muốn chữa trị Pokémon chứ?',
    6: 'Vâng, tôi xin nhận Pokémon\ntrong vài giây nhé.',
    7: 'Cảm ơn bạn đã chờ.{V:be01}\nPokémon của bạn đã hồi phục\nhoàn toàn sức khỏe!{V:be01}',
    8: 'Hẹn gặp lại bạn lần sau!',
    11: 'Rất vui được gặp lại, {V:100:0}!\nBạn muốn hồi phục như mọi khi chứ?',
    32: 'Đang lưu dữ liệu...\nĐừng tắt nguồn máy.'
  },
  // Bank 171: Aspertia City Gym — Cheren (Gym 1)!
  171: {
    0: '???: Bạn chắc chắn là người\nđến thách đấu Gym rồi!{V:be01}',
    1: 'Chào mừng đến Gym Pokémon\nThành phố Aspertia.{V:be01}\nTôi là Cheren, Thủ lĩnh Gym!{V:be01}\nÀ... nói đúng hơn thì tôi cũng\nvừa mới nhận chức Thủ lĩnh thôi!{V:be01}\nQuan trọng hơn, chúng tôi cần chuẩn bị\ntrước khi tiếp đón bạn!{V:be01}',
    2: 'Có người thách đấu tới!\nHai em vào vị trí ngay nào!{V:be01}',
    3: 'Nếu bạn thắng được hai học trò này,\ntôi sẽ là đối thủ của bạn!',
    4: 'Nếu muốn đấu với tôi,\nhãy thắng hai người kia trước nhé!',
    5: 'Đây là trận Gym đầu tiên của bạn,\nvà cũng là trận đầu tiên của tôi{V:be00}\nvới tư cách Thủ lĩnh Gym!{V:be01}\nHãy chiến hết mình để có một trận\nđấu thật đáng tự hào nào!{V:be01}',
    6: 'Trận đấu vừa rồi khiến tôi rất vui\nvì bạn là người thách đấu đầu tiên{V:be00}\ncủa tôi trên cương vị Thủ lĩnh...{V:be01}\nTôi trao phần thưởng này để vinh danh\nsức mạnh của bạn và Pokémon!{V:be01}',
    7: '{V:100:0} đã nhận được\nHuy hiệu Cơ Bản từ Cheren!{V:be01}',
    8: 'Đây là Huy hiệu Gym đầu tiên,\nHuy hiệu Cơ Bản!{V:be00}\nMột cột mốc cực kỳ quan trọng!{V:be01}\nVới Huy hiệu này, Pokémon tới Lv. 20\nsẽ nghe lời bạn, kể cả Pokémon đổi.{V:be01}\nVà hãy nhận thêm món quà này!{V:be01}',
    9: 'TM83 dạy cho Pokémon chiêu\nWork Up (Khởi Động)!{V:be01}\nKhi dùng trong trận, chiêu này tăng\ncả Công và Công Đặc Biệt!{V:be01}\nNgoài ra, đĩa TM có thể dùng\nbao nhiêu lần tùy thích nhé!{V:be01}',
    10: 'Ở vùng Unova có tổng cộng 8 Gym\nvà 8 Huy hiệu Gym!{V:be01}\nLà Huấn luyện viên, hãy thử\nchinh phục tất cả chúng xem sao!{V:be01}',
    11: 'Cheren: Từ giờ hãy tự quyết định\ncon đường của riêng mình nhé!{V:be01}\nĐừng lo lạc lối — bạn luôn có\ncác Pokémon sát cánh bên cạnh!',
    12: 'Cheren thấy tôi có tiềm năng nên\nchọn tôi làm đấu sĩ của Gym này!{V:be01}',
    13: 'Nếu bạn đánh bại cả cô gái kia nữa,\nbạn có thể thách đấu Thủ lĩnh Gym!',
    14: 'Đỉnh thật! Bạn đủ điều kiện\nthách đấu Thủ lĩnh Gym rồi!',
    16: 'Giờ tôi sẽ cho bạn thấy tất cả những\ngì tôi học được từ anh Cheren!{V:be01}',
    17: 'Bạn đánh cũng khá đấy!\nNhưng liệu có thắng được người kia không?',
    18: 'Công nhận bạn giỏi thật!\nNhưng bạn có thắng nổi Cheren không?',
    20: 'Xin chào! Tôi là Clyde, người hướng dẫn\ncho các đấu sĩ thách đấu Gym.{V:be01}\nCảm ơn bạn đã tới Gym!\nHãy nhận món quà kỷ niệm này nhé!{V:be01}',
    21: 'Gym Pokémon là nơi kiểm tra\nnăng lực của Huấn luyện viên!{V:be01}\nNếu thắng được Thủ lĩnh Gym,\nchứng tỏ bạn rất tài giỏi!{V:be01}',
    22: 'Nếu hết sạch Pokémon có thể chiến đấu,\nbạn sẽ thua!{V:be01}\nVì vậy hãy mang theo nhiều Pokémon\nđể chiếm lợi thế nhé!',
    23: 'Chúc bạn luôn nhớ mãi khoảnh khắc\ntuyệt vời khi nhận Huy hiệu đó!'
  }
};

// Pattern translator for Bank 16 (all 2,760 "X used Move!" lines) & Bank 18 (1,189 battle status/effect lines)
function patternTranslateBank16(text) {
  let m;
  if ((m = text.match(/^(\{V:102:0\}) used\n(.+)!$/))) {
    return `${m[1]} dùng\n${m[2]}!`;
  }
  if ((m = text.match(/^The wild (\{V:102:0\}) used\n(.+)!$/))) {
    return `${m[1]} hoang dã dùng\n${m[2]}!`;
  }
  if ((m = text.match(/^The foe's (\{V:102:0\}) used\n(.+)!$/))) {
    return `${m[1]} địch dùng\n${m[2]}!`;
  }
  return null;
}

const STAT_VI = {
  'Attack': 'Công',
  'Defense': 'Thủ',
  'Sp. Atk': 'Công ĐB',
  'Sp. Def': 'Thủ ĐB',
  'Speed': 'Tốc độ',
  'accuracy': 'Độ chính xác',
  'evasiveness': 'Độ né tránh'
};

function patternTranslateBank18(text) {
  const who = (prefix, tag) => {
    if (prefix === 'The wild ') return `${tag} hoang dã`;
    if (prefix === "The foe's ") return `${tag} địch`;
    return tag;
  };
  let m;
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) fainted!$/))) {
    return `${who(m[1], m[2])} đã gục ngã!`;
  }
  if ((m = text.match(/^It's super effective on\n(the wild |the foe's )?(\{V:102:\d+\})!$/))) {
    const p = m[1] === 'the wild ' ? ' hoang dã' : (m[1] === "the foe's " ? ' địch' : '');
    return `Rất hiệu quả lên\n${m[2]}${p}!`;
  }
  if ((m = text.match(/^It's not very effective on\n(the wild |the foe's )?(\{V:102:\d+\})\.\.\.$/))) {
    const p = m[1] === 'the wild ' ? ' hoang dã' : (m[1] === "the foe's " ? ' địch' : '');
    return `Ít hiệu quả lên\n${m[2]}${p}...`;
  }
  if ((m = text.match(/^A critical hit on (the wild |the foe's )?(\{V:102:\d+\})!$/))) {
    const p = m[1] === 'the wild ' ? ' hoang dã' : (m[1] === "the foe's " ? ' địch' : '');
    return `Đòn chí mạng lên\n${m[2]}${p}!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) avoided\nthe attack!$/))) {
    return `${who(m[1], m[2])} đã né\nđược đòn tấn công!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\})'s (Attack|Defense|Sp\. Atk|Sp\. Def|Speed|accuracy|evasiveness)\n(rose|sharply rose|rose drastically|fell|harshly fell|severely fell)!$/))) {
    const st = STAT_VI[m[3]] || m[3];
    const dirMap = {
      'rose': 'đã tăng!',
      'sharply rose': 'tăng mạnh!',
      'rose drastically': 'tăng cực mạnh!',
      'fell': 'đã giảm!',
      'harshly fell': 'giảm mạnh!',
      'severely fell': 'giảm cực mạnh!'
    };
    return `${st} của ${who(m[1], m[2])}\n${dirMap[m[4]]}`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) was burned!$/))) {
    return `${who(m[1], m[2])} bị bỏng!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) is paralyzed!\nIt may be unable to move!$/))) {
    return `${who(m[1], m[2])} bị tê liệt!\nCó thể không thể hành động!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) is paralyzed!\nIt can't move!$/))) {
    return `${who(m[1], m[2])} bị tê liệt!\nKhông thể hành động!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) was poisoned!$/))) {
    return `${who(m[1], m[2])} bị trúng độc!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) was badly poisoned!$/))) {
    return `${who(m[1], m[2])} bị trúng độc nặng!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) fell asleep!$/))) {
    return `${who(m[1], m[2])} đã ngủ thiếp đi!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) is fast\nasleep\.$/))) {
    return `${who(m[1], m[2])} đang ngủ say.`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) woke up!$/))) {
    return `${who(m[1], m[2])} đã tỉnh dậy!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) became\nconfused!$/))) {
    return `${who(m[1], m[2])} bị bối rối!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) is\nconfused!$/))) {
    return `${who(m[1], m[2])} đang bối rối!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) snapped\nout of its confusion!$/))) {
    return `${who(m[1], m[2])} đã hết bối rối!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) flinched\nand couldn't move!$/))) {
    return `${who(m[1], m[2])} bị choáng\nkhông thể tấn công!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) restored\nits health!$/))) {
    return `${who(m[1], m[2])} đã hồi phục HP!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) is hurt\nby its burn!$/))) {
    return `${who(m[1], m[2])} bị mất HP\ndo vết bỏng!`;
  }
  if ((m = text.match(/^(The wild |The foe's )?(\{V:102:\d+\}) is hurt\nby poison!$/))) {
    return `${who(m[1], m[2])} bị mất HP\ndo trúng độc!`;
  }
  if ((m = text.match(/^It doesn't affect\n(the wild |the foe's )?(\{V:102:\d+\})\.\.\.$/))) {
    const p = m[1] === 'the wild ' ? ' hoang dã' : (m[1] === "the foe's " ? ' địch' : '');
    return `Không tác dụng lên\n${m[2]}${p}...`;
  }
  return null;
}

// ===================== 4. PIXEL-EXACT VIETNAMESE AUTO-WRAPPER & FULL VPK1 BUILDER =====================
const PAGE_SPLIT_RE = /(\{V:be0[012](?::[^}]*)?\}\n?)/g;
const DIALOGUE_A002_BANKS = new Set([50, 51, 54, 100, 376, 381, 384, 394, 395, 396, 397, 406, 407, 408, 412, 413]);

function measureLinePx(line, advMap) {
  let px = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '{' && (line.startsWith('{V:', i) || line.startsWith('{U:', i))) {
      const end = line.indexOf('}', i);
      if (end !== -1) {
        const body = line.slice(i + 1, end);
        // Dynamic name/word tags expand at runtime -> reserve safe width so text never clips!
        if (body.startsWith('V:1')) px += 46;        // Player / Pokémon / Move / Item name
        else if (body.startsWith('V:2')) px += 18;   // Numbers
        else if (body.startsWith('V:ff') || body.startsWith('V:bd') || body.startsWith('V:be')) px += 0; // Color/align/pause
        else if (body.startsWith('U:')) px += 8;
        else px += 20;
        i = end;
        continue;
      }
    }
    const code = line.charCodeAt(i);
    px += advMap.get(code) ?? 6;
  }
  return px;
}

function wrapSegmentByPx(text, maxPx, advMap, allowScrollBreak) {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length <= 1) return text;

  const lines = [];
  let cur = '';
  let curPx = 0;
  const spPx = advMap.get(32) ?? 4;

  for (const w of words) {
    const wPx = measureLinePx(w, advMap);
    if (!cur) {
      cur = w;
      curPx = wPx;
    } else if (curPx + spPx + wPx <= maxPx) {
      cur += ' ' + w;
      curPx += spPx + wPx;
    } else {
      lines.push(cur);
      cur = w;
      curPx = wPx;
    }
  }
  if (cur) lines.push(cur);

  if (lines.length <= 2 || !allowScrollBreak) {
    return lines.join('\n');
  }
  // Native BW2 2-line speech bubble: lines 0..1 on screen, then {V:be00}\n scrolls cleanly 1 line at a time!
  let out = lines[0] + '\n' + lines[1];
  for (let i = 2; i < lines.length; i++) {
    out += '{V:be00}\n' + lines[i];
  }
  return out;
}

function translateFullStringWithCache(origText, cache, advMap, { isDialogue, maxLinePx }) {
  if (!origText || !/[A-Za-z]{2,}/.test(origText)) return null;
  const parts = origText.split(PAGE_SPLIT_RE);
  let anyChanged = false;
  const outParts = [];
  const origHadNewline = origText.includes('\n');

  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      // Exact original page-break / scroll control token!
      outParts.push(parts[i]);
      continue;
    }
    const rawSeg = parts[i];
    const collapsed = rawSeg.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
    const vi = cache[collapsed];
    if (!vi || vi === collapsed) {
      outParts.push(rawSeg);
      continue;
    }
    anyChanged = true;

    // Single-line UI buttons/labels stay single-line unless they exceed wide box limit
    if (!isDialogue && !origHadNewline) {
      outParts.push(vi);
    } else {
      // Preserve tight box pixel width so nothing overflows speech bubbles or description panels
      let limit = maxLinePx;
      if (!isDialogue && origHadNewline) {
        const origLines = rawSeg.split('\n');
        const origMax = Math.max(...origLines.map(l => measureLinePx(l, advMap)));
        limit = Math.max(168, Math.min(204, Math.max(origMax + 10, maxLinePx)));
      }
      outParts.push(wrapSegmentByPx(vi, limit, advMap, isDialogue));
    }
  }
  return anyChanged ? outParts.join('') : null;
}

function main() {
  const rom = openRom(ROM_PATH);
  const vpackMap = new Map(); // narcPath -> Map<idx, Buffer>

  let fullCache = {};
  if (fs.existsSync(CACHE_PATH)) {
    fullCache = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
    console.log(`Loaded full Vietnamese translation cache: ${Object.keys(fullCache).length} segments`);
  }

  // A. Patch NFTR fonts 0, 1, 2 inside a/0/2/3 with CRISP baseline-locked Vietnamese glyphs (0 bytes added!)
  const a023Orig = rom.readFileByPath('a/0/2/3');
  const a023Files = parseNarc(a023Orig);
  const fontMap = new Map();
  let font0AdvanceMap = new Map();
  for (const idx of [0, 1, 2]) {
    const { buf, injected, advanceMap } = patchNftrVietnameseCrisp(a023Files[idx]);
    if (buf.length !== a023Files[idx].length) {
      throw new Error(`Font ${idx} size changed: ${a023Files[idx].length} -> ${buf.length}`);
    }
    if (idx === 0) font0AdvanceMap = advanceMap;
    fontMap.set(idx, buf);
    console.log(`Font a/0/2/3[${idx}]: injected ${injected} crisp Vietnamese glyphs (exact size ${buf.length}B)`);
  }
  vpackMap.set('a/0/2/3', fontMap);

  // B. Patch ALL translatable banks in a/0/0/2 (Hand-crafted Tier 1 + Battle Patterns + Full Cache Tier 2!)
  const a002Orig = rom.readFileByPath('a/0/0/2');
  const a002Files = parseNarc(a002Orig);
  const a002Map = new Map();
  let a002DeltaBytes = 0;
  let a002Translated = 0;
  let a002BanksTouched = 0;

  for (let bIdx = 0; bIdx < a002Files.length; bIdx++) {
    if (SKIP_A002_BANKS.has(bIdx)) continue;
    const dec = decodeBankExact(a002Files[bIdx]);
    if (!dec.sections.length) continue;
    const modSet = new Set();
    const handDict = A002_TRANSLATIONS[bIdx] || null;
    const isDlgBank = DIALOGUE_A002_BANKS.has(bIdx);

    for (let s = 0; s < dec.numSections; s++) {
      for (let i = 0; i < dec.numEntries; i++) {
        const origText = dec.sections[s][i].text;
        let vi = null;
        if (s === 0 && handDict && handDict[i] !== undefined) {
          vi = handDict[i];
        } else if (s === 0 && bIdx === 16) {
          vi = patternTranslateBank16(origText) || translateFullStringWithCache(origText, fullCache, font0AdvanceMap, { isDialogue: false, maxLinePx: 204 });
        } else if (s === 0 && bIdx === 18) {
          vi = patternTranslateBank18(origText) || translateFullStringWithCache(origText, fullCache, font0AdvanceMap, { isDialogue: false, maxLinePx: 204 });
        } else {
          vi = translateFullStringWithCache(origText, fullCache, font0AdvanceMap, {
            isDialogue: isDlgBank,
            maxLinePx: isDlgBank ? 202 : 186
          });
        }
        if (vi && vi !== origText) {
          dec.sections[s][i].text = vi;
          modSet.add(`${s}:${i}`);
          a002Translated++;
        }
      }
    }
    if (modSet.size > 0) {
      const rebuilt = encodeBankExact(dec, modSet);
      a002DeltaBytes += (rebuilt.length - a002Files[bIdx].length);
      a002Map.set(bIdx, rebuilt);
      a002BanksTouched++;
    }
  }
  // Reclaim unused foreign-language Pokédex banks (FR/DE/IT/ES/JP — never shown in EN/VI game)
  // so 100% of all 350 translated Vietnamese banks in a/0/0/2 fit strictly IN-PLACE (zero FAT relocation!)
  const FOREIGN_DEX_BANKS = [445, 446, 447, 448, 449, 466, 467, 468, 469, 470, 471, 472, 473, 474, 475, 476, 477, 490, 491, 492, 493, 494];
  if (a002DeltaBytes > -4096) {
    for (const fIdx of FOREIGN_DEX_BANKS) {
      if (a002DeltaBytes <= -4096) break;
      if (fIdx >= a002Files.length || a002Map.has(fIdx)) continue;
      const dec = decodeBankExact(a002Files[fIdx]);
      if (!dec.sections.length) continue;
      const modSet = new Set();
      for (let s = 0; s < dec.numSections; s++) {
        for (let i = 0; i < dec.numEntries; i++) {
          if (dec.sections[s][i].text.length > 0) {
            dec.sections[s][i].text = '';
            modSet.add(`${s}:${i}`);
          }
        }
      }
      if (modSet.size > 0) {
        const rebuilt = encodeBankExact(dec, modSet);
        a002DeltaBytes += (rebuilt.length - a002Files[fIdx].length);
        a002Map.set(fIdx, rebuilt);
      }
    }
  }
  if (a002DeltaBytes > 0) {
    throw new Error(`a/0/0/2 exceeded in-place budget by +${a002DeltaBytes}B!`);
  }
  console.log(`a/0/0/2: patched ${a002BanksTouched} banks, ${a002Translated} strings (in-place delta ${a002DeltaBytes >= 0 ? '+' : ''}${a002DeltaBytes}B)`);
  vpackMap.set('a/0/0/2', a002Map);

  // C. Patch ALL real story/overworld/NPC/Gym/Johto dialogue banks in a/0/0/3!
  // Bank 609 is Nintendo WFC Random Matchup / GTS online visitors (permanently defunct since 2014).
  const WFC_DEAD_A003_BANKS = new Set([609]);
  const a003Orig = rom.readFileByPath('a/0/0/3');
  const a003Files = parseNarc(a003Orig);
  const a003Map = new Map();
  let a003DeltaBytes = 0;
  let a003Translated = 0;
  let a003BanksTouched = 0;

  for (let bIdx = 0; bIdx < a003Files.length; bIdx++) {
    if (WFC_DEAD_A003_BANKS.has(bIdx)) continue;
    const dec = decodeBankExact(a003Files[bIdx]);
    if (!dec.sections.length) continue;
    const modSet = new Set();
    const handDict = A003_TRANSLATIONS[bIdx] || null;

    for (let s = 0; s < dec.numSections; s++) {
      for (let i = 0; i < dec.numEntries; i++) {
        const origText = dec.sections[s][i].text;
        // Trim pure whitespace-only dummy padding entries (>= 4 spaces) -> reclaims ~105 KB with zero gameplay impact!
        if (origText.length >= 4 && /^[ \t\u3000]+$/.test(origText)) {
          dec.sections[s][i].text = ' ';
          modSet.add(`${s}:${i}`);
          continue;
        }
        let vi = null;
        if (s === 0 && handDict && handDict[i] !== undefined) {
          vi = handDict[i];
        } else {
          vi = translateFullStringWithCache(origText, fullCache, font0AdvanceMap, {
            isDialogue: true,
            maxLinePx: 204
          });
        }
        if (vi && vi !== origText) {
          dec.sections[s][i].text = vi;
          modSet.add(`${s}:${i}`);
          a003Translated++;
        }
      }
    }
    if (modSet.size > 0) {
      const rebuilt = encodeBankExact(dec, modSet);
      a003DeltaBytes += (rebuilt.length - a003Files[bIdx].length);
      a003Map.set(bIdx, rebuilt);
      a003BanksTouched++;
    }
  }

  // Reclaim defunct Nintendo WFC Random Matchup visitor bank 609 so ALL real dialogue banks fit 100% IN-PLACE!
  if (a003DeltaBytes > -4096) {
    for (const deadIdx of [609]) {
      if (a003DeltaBytes <= -4096) break;
      const dec = decodeBankExact(a003Files[deadIdx]);
      if (!dec.sections.length) continue;
      const modSet = new Set();
      for (let s = 0; s < dec.numSections; s++) {
        for (let i = 0; i < dec.numEntries; i++) {
          if (dec.sections[s][i].text.length > 0) {
            dec.sections[s][i].text = '';
            modSet.add(`${s}:${i}`);
          }
        }
      }
      if (modSet.size > 0) {
        const rebuilt = encodeBankExact(dec, modSet);
        a003DeltaBytes += (rebuilt.length - a003Files[deadIdx].length);
        a003Map.set(deadIdx, rebuilt);
      }
    }
  }
  if (a003DeltaBytes > 0) {
    throw new Error(`a/0/0/3 exceeded in-place budget by +${a003DeltaBytes}B!`);
  }
  console.log(`a/0/0/3: patched ${a003BanksTouched} dialogue banks, ${a003Translated} strings (in-place delta ${a003DeltaBytes >= 0 ? '+' : ''}${a003DeltaBytes}B)`);
  vpackMap.set('a/0/0/3', a003Map);

  // D. Serialize VPK1 binary + Raw Deflate (native to iOS Compression + Node zlib!)
  const chunks = [];
  const hdr = Buffer.alloc(8);
  hdr.write('VPK1', 0, 'ascii');
  hdr.writeUInt32LE(vpackMap.size, 4);
  chunks.push(hdr);

  for (const [narcPath, entriesMap] of vpackMap.entries()) {
    const pathBuf = Buffer.from(narcPath, 'utf8');
    const nh = Buffer.alloc(6 + pathBuf.length);
    nh.writeUInt16LE(pathBuf.length, 0);
    pathBuf.copy(nh, 2);
    nh.writeUInt32LE(entriesMap.size, 2 + pathBuf.length);
    chunks.push(nh);
    for (const [idx, data] of entriesMap.entries()) {
      const eh = Buffer.alloc(8);
      eh.writeUInt32LE(idx, 0);
      eh.writeUInt32LE(data.length, 4);
      chunks.push(eh, data);
    }
  }
  const rawPayload = Buffer.concat(chunks);
  const compressed = zlib.deflateRawSync(rawPayload, { level: 9 });
  fs.mkdirSync(path.dirname(OUT_VPACK), { recursive: true });
  const outBuf = Buffer.alloc(8 + compressed.length);
  outBuf.write('VPKZ', 0, 'ascii');
  outBuf.writeUInt32LE(rawPayload.length, 4);
  compressed.copy(outBuf, 8);
  fs.writeFileSync(OUT_VPACK, outBuf);

  const totalStringsTranslated = a002Translated + a003Translated;
  console.log(`\nSUCCESS! Wrote ${OUT_VPACK}`);
  console.log(`  Total Vietnamese strings: ${totalStringsTranslated} (a/0/0/2: ${a002Translated} + a/0/0/3: ${a003Translated})`);
  console.log(`  Raw VPK1 size: ${(rawPayload.length / 1024 / 1024).toFixed(2)} MB -> Compressed VPKZ: ${(outBuf.length / 1024 / 1024).toFixed(2)} MB`);
  rom.close();
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  main();
}
