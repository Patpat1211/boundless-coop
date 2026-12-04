import fs from 'node:fs';
import { openRom, parseNarc } from './narc.mjs';
import { writeRgbaPng } from '../src/utils/png.mjs';

/**
 * Parse Nintendo DS BTX0 (NSBTX) texture archive used in BW2 a/0/4/8 overworld trainer sprites.
 */
export function decodeBtx0Frames(buf) {
  if (!buf || buf.length < 0x3C || buf.subarray(0, 4).toString('ascii') !== 'BTX0') {
    return null;
  }
  const tex0Off = buf.readUInt32LE(0x10);
  if (buf.subarray(tex0Off, tex0Off + 4).toString('ascii') !== 'TEX0') return null;

  // Nitro TEX0 header layout:
  // +0x00: 'TEX0' (4B), +0x04: chunkSize (4B), +0x08: padding (4B), +0x0C: texDataSizeShr3 (u16), +0x0E: texInfoOff (u16)
  // +0x14: texDataOff (u32)
  // +0x30: palDataSizeShr3 (u32/u16), +0x34: palInfoOff (u16/u32), +0x38: palDataOff (u32)
  const texInfoOff = tex0Off + buf.readUInt16LE(tex0Off + 0x0E);
  const texDataOff = tex0Off + buf.readUInt32LE(tex0Off + 0x14);
  const palInfoOff = tex0Off + buf.readUInt32LE(tex0Off + 0x30);
  const palDataOff = tex0Off + buf.readUInt32LE(tex0Off + 0x34);

  // Nitro Dict at texInfoOff: [u8 revision, u8 count, u16 size, ...]
  const texCount = buf[texInfoOff + 1];
  const entryTableOff = texInfoOff + 8 + 4 + texCount * 4;
  const entrySize = buf.readUInt16LE(entryTableOff - 4);

  // Read first palette (16 RGB555 colors = 32 bytes) at palDataOff
  const palette = new Array(16);
  for (let c = 0; c < 16; c++) {
    if (palDataOff + c * 2 + 2 > buf.length) {
      palette[c] = [0, 0, 0, 0];
      continue;
    }
    const rgb555 = buf.readUInt16LE(palDataOff + c * 2);
    const r = ((rgb555 & 0x1F) * 255 / 31) | 0;
    const g = (((rgb555 >> 5) & 0x1F) * 255 / 31) | 0;
    const b = (((rgb555 >> 10) & 0x1F) * 255 / 31) | 0;
    palette[c] = [r, g, b, c === 0 ? 0 : 255];
  }

  const frames = [];
  for (let i = 0; i < texCount; i++) {
    const eOff = entryTableOff + i * entrySize;
    const texParam = buf.readUInt32LE(eOff);
    const vramOff = (texParam & 0xFFFF) << 3;
    const width = 8 << ((texParam >> 20) & 7);
    const height = 8 << ((texParam >> 23) & 7);
    const format = (texParam >> 26) & 7; // 3 = 16-color (4bpp), 4 = 256-color (8bpp)
    const color0Trans = ((texParam >> 29) & 1) !== 0;

    const rgba = new Uint8Array(width * height * 4);
    const srcStart = texDataOff + vramOff;

    if (format === 3 && srcStart + (width * height) / 2 <= buf.length) {
      // Linear 4bpp in NSBTX TEX0!
      for (let p = 0; p < width * height; p++) {
        const byte = buf[srcStart + (p >> 1)];
        const cIdx = (p & 1) === 0 ? (byte & 0x0F) : (byte >> 4);
        const [r, g, b, a] = palette[cIdx];
        rgba[p * 4] = r;
        rgba[p * 4 + 1] = g;
        rgba[p * 4 + 2] = b;
        rgba[p * 4 + 3] = (cIdx === 0 && color0Trans) ? 0 : a;
      }
      frames.push({ index: i, width, height, format, rgba });
    }
  }
  return { texCount, frames };
}

if (process.argv[1] && process.argv[1].endsWith('probe-btx0-sprites.mjs')) {
  const rom = openRom('Boundless Black 2 v1.0.8.nds');
  const mmodel = parseNarc(rom.readFileByPath('a/0/4/8'));
  console.log('a/0/4/8 files:', mmodel.length);
  fs.mkdirSync('artifacts/sprites', { recursive: true });
  let found = 0;
  for (let i = 0; i < Math.min(mmodel.length, 300); i++) {
    const b = mmodel[i];
    if (b.length >= 64 && b.subarray(0, 4).toString('ascii') === 'BTX0') {
      const dec = decodeBtx0Frames(b);
      if (dec && dec.frames.length >= 9 && dec.frames[0].width === 32 && dec.frames[0].height === 32) {
        if (found < 8 || i === 0 || i === 1 || i === 161 || i === 249) {
          console.log(`Sprite #${i}: texCount=${dec.texCount}, decoded32x32=${dec.frames.length}`);
          writeRgbaPng(`artifacts/sprites/sprite-${i}-f0.png`, 32, 32, dec.frames[0].rgba, false);
          found++;
        }
      }
    }
  }
  rom.close();
}
