import fs from 'node:fs';
import { bootCore, KEY } from './play-to-overworld.mjs';
import { writeRgbaPng } from '../src/utils/png.mjs';

const emu = await bootCore();
emu.loadState('fixtures/states/after-intro.dst');

// Mash A through the remaining opening cutscene into Aspertia Bedroom control
for (let i = 0; i < 130; i++) {
  emu.tapButton(KEY.A, 5, 25);
  if (i === 40 || i === 80 || i === 129) {
    const fb = emu.core.HEAPU8.subarray(emu.fbPtr, emu.fbPtr + 256 * 384 * 4);
    writeRgbaPng(`artifacts/m1-screens/06-bedroom-${i}.png`, 256, 384, fb, true);
  }
}

emu.saveState('fixtures/states/bedroom-start.dst');

// Differential RAM scan for player coordinates & direction:
// Let's take S0, step LEFT 1 tile, take S1, step DOWN 1 tile, take S2, step RIGHT 1 tile, take S3
const s0 = Buffer.from(emu.ram());

emu.step(14, KEY.LEFT);
emu.step(20, 0);
const s1 = Buffer.from(emu.ram());
writeRgbaPng('artifacts/m1-screens/07-step-left.png', 256, 384, emu.core.HEAPU8.subarray(emu.fbPtr, emu.fbPtr + 256 * 384 * 4), true);

emu.step(14, KEY.DOWN);
emu.step(20, 0);
const s2 = Buffer.from(emu.ram());
writeRgbaPng('artifacts/m1-screens/08-step-down.png', 256, 384, emu.core.HEAPU8.subarray(emu.fbPtr, emu.fbPtr + 256 * 384 * 4), true);

emu.step(14, KEY.RIGHT);
emu.step(20, 0);
const s3 = Buffer.from(emu.ram());
writeRgbaPng('artifacts/m1-screens/09-step-right.png', 256, 384, emu.core.HEAPU8.subarray(emu.fbPtr, emu.fbPtr + 256 * 384 * 4), true);

// Find u16 addresses where:
// X: s1 = s0 - 1, s2 = s1, s3 = s2 + 1 (and reasonable bedroom tile X in 1..30)
const xCandidates = [];
const yCandidates = [];
for (let off = 0; off < s0.length - 4; off += 2) {
  const v0 = s0.readUInt16LE(off);
  const v1 = s1.readUInt16LE(off);
  const v2 = s2.readUInt16LE(off);
  const v3 = s3.readUInt16LE(off);
  if (v0 >= 1 && v0 <= 40 && v1 === v0 - 1 && v2 === v1 && v3 === v2 + 1) {
    xCandidates.push({ addr: '0x' + (0x02000000 + off).toString(16), off, x0: v0, x1: v1, x2: v2, x3: v3 });
  }
  if (v0 >= 1 && v0 <= 40 && v1 === v0 && v2 === v1 + 1 && v3 === v2) {
    yCandidates.push({ addr: '0x' + (0x02000000 + off).toString(16), off, y0: v0, y1: v1, y2: v2, y3: v3 });
  }
}

console.log('Tile X candidates:', xCandidates);
console.log('Tile Y/Z candidates:', yCandidates);

// Check adjacent X & Z pairs (within 16 bytes of each other!)
for (const xc of xCandidates) {
  for (const yc of yCandidates) {
    if (Math.abs(yc.off - xc.off) <= 16) {
      const base = Math.min(xc.off, yc.off) - 16;
      console.log('PAIRED COORD STRUCT near 0x' + (0x02000000 + xc.off).toString(16), 'dOff=', yc.off - xc.off,
        's3 dump:', s3.subarray(Math.max(0, base), base + 64).toString('hex'));
    }
  }
}

// Also scan ARM9 static pointer region (0x02000000..0x02160000) for pointers pointing near those structs!
if (xCandidates.length > 0) {
  const targetMin = 0x02000000 + xCandidates[0].off - 0x200;
  const targetMax = 0x02000000 + xCandidates[xCandidates.length - 1].off + 0x200;
  const ptrs = [];
  for (let p = 0; p < 0x180000; p += 4) {
    const val = s3.readUInt32LE(p);
    if (val >= 0x02200000 && val < 0x023E0000) {
      // Check if any candidate is within 0x1000 of val
      for (const xc of xCandidates) {
        const cAddr = 0x02000000 + xc.off;
        if (cAddr >= val && cAddr < val + 0x400) {
          ptrs.push({ globalPtrAddr: '0x' + (0x02000000 + p).toString(16), pointsTo: '0x' + val.toString(16), deltaToX: '0x' + (cAddr - val).toString(16) });
        }
      }
    }
  }
  console.log('Global pointers to Player/Save/Field structs:', ptrs.slice(0, 40));
}
