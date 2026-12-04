import fs from 'node:fs';
import { openRom, parseNarc } from './narc.mjs';
import { writeRgbaPng } from '../src/utils/png.mjs';

export function decodeBtx0(buf) {
  if (!buf || buf.length < 0x58 || buf.subarray(0, 4).toString('ascii') !== 'BTX0') return null;
  const tex0Off = buf.readUInt32LE(0x10);
  if (tex0Off + 0x3C > buf.length || buf.subarray(tex0Off, tex0Off + 4).toString('ascii') !== 'TEX0') return null;

  const texInfoOff = tex0Off + buf.readUInt16LE(tex0Off + 0x0E);
  const texDataOff = tex0Off + buf.readUInt32LE(tex0Off + 0x14);
  const palDataOff = tex0Off + buf.readUInt32LE(tex0Off + 0x38);
  if (texInfoOff + 16 > buf.length || palDataOff + 32 > buf.length) return null;

  const texCount = buf[texInfoOff + 1];
  const infoHeaderSize = buf.readUInt16LE(texInfoOff + 6);
  const entrySize = buf.readUInt16LE(texInfoOff + infoHeaderSize - 4) || 8;
  const entryTableOff = texInfoOff + infoHeaderSize;
  if (entryTableOff + texCount * entrySize > buf.length) return null;

  const palette = new Array(16);
  for (let c = 0; c < 16; c++) {
    const rgb555 = buf.readUInt16LE(palDataOff + c * 2);
    palette[c] = [
      ((rgb555 & 0x1F) * 255 / 31) | 0,
      (((rgb555 >> 5) & 0x1F) * 255 / 31) | 0,
      (((rgb555 >> 10) & 0x1F) * 255 / 31) | 0,
      c === 0 ? 0 : 255
    ];
  }

  const frames = [];
  for (let i = 0; i < texCount; i++) {
    const eOff = entryTableOff + i * entrySize;
    if (eOff + 4 > buf.length) break;
    const texParam = buf.readUInt32LE(eOff);
    const vramOff = (texParam & 0xFFFF) << 3;
    const width = 8 << ((texParam >> 20) & 7);
    const height = 8 << ((texParam >> 23) & 7);
    const format = (texParam >> 26) & 7; // 3 = 16-color 4bpp
    const color0Trans = ((texParam >> 29) & 1) !== 0;
    const srcStart = texDataOff + vramOff;

    if (format === 3 && srcStart + (width * height) / 2 <= buf.length) {
      const rgba = new Uint8Array(width * height * 4);
      // Note: DS NSBTX textures are linear scanlines (not 8x8 tiled!)
      for (let p = 0; p < width * height; p++) {
        const byte = buf[srcStart + (p >> 1)];
        const cIdx = (p & 1) === 0 ? (byte & 0x0F) : (byte >> 4);
        const [r, g, b, a] = palette[cIdx];
        rgba[p * 4] = r;
        rgba[p * 4 + 1] = g;
        rgba[p * 4 + 2] = b;
        rgba[p * 4 + 3] = (cIdx === 0 && color0Trans) ? 0 : a;
      }
      frames.push({ index: i, width, height, rgba });
    }
  }
  return { texCount, frames };
}

if (process.argv[1] && process.argv[1].endsWith('extract-trainer-sprites.mjs')) {
  const rom = openRom('Boundless Black 2 v1.0.8.nds');
  const mmodel = parseNarc(rom.readFileByPath('a/0/4/8'));
  fs.mkdirSync('artifacts/sprites', { recursive: true });

  // Scan for protagonist & trainer 32x32 walk sheets (9, 12, 16, or 24 frames)
  const hits = [];
  for (let i = 0; i < 450; i++) {
    const dec = decodeBtx0(mmodel[i]);
    if (dec && dec.frames.length >= 9 && dec.frames[0].width === 32 && dec.frames[0].height === 32) {
      hits.push({ id: i, frames: dec.frames.length });
      if (hits.length <= 16 || [161, 162, 249, 250, 251, 291].includes(i)) {
        writeRgbaPng(`artifacts/sprites/mmodel-${String(i).padStart(3, '0')}-f0.png`, 32, 32, dec.frames[0].rgba, false);
      }
    }
  }
  console.log('Found 32x32 BTX0 character sheets in first 450 entries:', hits.slice(0, 30));
  rom.close();
}
