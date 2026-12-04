import fs from 'node:fs';
import { bootCore, KEY } from './play-to-overworld.mjs';
import { writeRgbaPng } from '../src/utils/png.mjs';

const emu = await bootCore();
emu.loadState('fixtures/states/bedroom-start.dst');

function snap(name) {
  const fb = emu.core.HEAPU8.subarray(emu.fbPtr, emu.fbPtr + 256 * 384 * 4);
  writeRgbaPng(`artifacts/m1-screens/${name}.png`, 256, 384, fb, false);
}

// Mash A through Mom's living room dialogue until free control in player's house 1F
for (let i = 0; i < 160; i++) {
  emu.tapButton(KEY.A, 5, 22);
}
snap('10-after-mom-chat');

// Now test free movement! Step UP 1 tile, LEFT 1 tile, RIGHT 1 tile, DOWN 1 tile
const r0 = Buffer.from(emu.ram());
emu.step(16, KEY.LEFT);
emu.step(24, 0);
const r1 = Buffer.from(emu.ram());
snap('11-house-step-left');

emu.step(16, KEY.UP);
emu.step(24, 0);
const r2 = Buffer.from(emu.ram());
snap('12-house-step-up');

emu.step(16, KEY.RIGHT);
emu.step(24, 0);
const r3 = Buffer.from(emu.ram());
snap('13-house-step-right');

emu.step(16, KEY.DOWN);
emu.step(24, 0);
const r4 = Buffer.from(emu.ram());
snap('14-house-step-down');

const xHits = [];
const zHits = [];
for (let off = 0; off < r0.length - 4; off += 2) {
  const a0 = r0.readUInt16LE(off), a1 = r1.readUInt16LE(off), a2 = r2.readUInt16LE(off), a3 = r3.readUInt16LE(off), a4 = r4.readUInt16LE(off);
  if (a0 >= 1 && a0 <= 60 && a1 === a0 - 1 && a2 === a1 && a3 === a2 + 1 && a4 === a3) {
    xHits.push({ addr: '0x' + (0x02000000 + off).toString(16), off, vals: [a0, a1, a2, a3, a4] });
  }
  if (a0 >= 1 && a0 <= 60 && a1 === a0 && a2 === a1 - 1 && a3 === a2 && a4 === a3 + 1) {
    zHits.push({ addr: '0x' + (0x02000000 + off).toString(16), off, vals: [a0, a1, a2, a3, a4] });
  }
}

console.log('Exact Tile X addresses:', xHits);
console.log('Exact Tile Z addresses:', zHits);

// Pair X and Z within 16 bytes
const pairs = [];
for (const xh of xHits) {
  for (const zh of zHits) {
    if (Math.abs(zh.off - xh.off) <= 16) {
      pairs.push({
        xAddr: xh.addr,
        zAddr: zh.addr,
        delta: zh.off - xh.off,
        xOff: xh.off,
        zOff: zh.off,
        x: xh.vals[4],
        z: zh.vals[4],
        contextHex: r4.subarray(xh.off - 16, xh.off + 32).toString('hex')
      });
    }
  }
}
console.log('Paired (X, Z) structs:', pairs);

// Find static ARM9 global pointers (0x02000000..0x02170000) pointing within 0x400 bytes before any paired struct!
const globalPtrs = [];
for (let p = 0; p < 0x170000; p += 4) {
  const ptr = r4.readUInt32LE(p);
  if (ptr >= 0x021F0000 && ptr < 0x023F0000) {
    for (const pr of pairs) {
      const xAbs = 0x02000000 + pr.xOff;
      if (xAbs >= ptr && xAbs - ptr <= 0x600) {
        globalPtrs.push({
          globalAddr: '0x' + (0x02000000 + p).toString(16),
          pointsTo: '0x' + ptr.toString(16),
          xOffsetFromPtr: '0x' + (xAbs - ptr).toString(16),
          zOffsetFromPtr: '0x' + ((0x02000000 + pr.zOff) - ptr).toString(16)
        });
      }
    }
  }
}
console.log('Global ARM9 Pointers to Player/Save/Actor structs:', globalPtrs);

emu.saveState('fixtures/states/house-free-move.dst');
fs.writeFileSync('artifacts/ram-coord-discovery.json', JSON.stringify({ xHits, zHits, pairs, globalPtrs }, null, 2));
