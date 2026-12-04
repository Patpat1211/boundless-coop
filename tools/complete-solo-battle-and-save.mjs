import fs from 'node:fs';
import { bootCore, KEY } from './play-to-overworld.mjs';
import { writeRgbaPng } from '../src/utils/png.mjs';
import { dsvToSav, savToDsv, detectSaveFormat, saveRawSha256 } from '../src/save/save-converter.mjs';
import { decryptPartyPokemon } from '../src/coop/bw2-pokemon-codec.mjs';

const emu = await bootCore();
emu.loadState('fixtures/states/outside-aspertia.dst');

function snap(name) {
  const fb = emu.core.HEAPU8.subarray(emu.fbPtr, emu.fbPtr + 256 * 384 * 4);
  writeRgbaPng(`artifacts/m1-screens/${name}.png`, 256, 384, fb, false);
}

function pos() {
  const ram = emu.ram();
  return {
    zonePrev: ram.readUInt16LE(0x20f356),
    zoneId: ram.readUInt16LE(0x20f35a),
    x: ram.readUInt16LE(0x20f35c),
    z: ram.readUInt16LE(0x20f35e),
    y: ram.readUInt16LE(0x20f360),
    dir: ram.readUInt16LE(0x20f362)
  };
}

// Finish Mom's key unlock messages
for (let i = 0; i < 35; i++) emu.tapButton(KEY.A, 5, 20);
snap('20-mom-finished');
const ramInside = Buffer.from(emu.ram());
console.log('Pos after Mom finished:', pos());

// Walk DOWN 1 tile (z=8 -> 9), LEFT 4 tiles (x=10 -> 6), DOWN 2 tiles out the red mat!
emu.step(16, KEY.DOWN); emu.step(12, 0);
for (let i = 0; i < 4; i++) { emu.step(16, KEY.LEFT); emu.step(12, 0); }
console.log('On red mat:', pos());
snap('21-on-red-mat');

for (let i = 0; i < 3; i++) { emu.step(18, KEY.DOWN); emu.step(30, 0); }
snap('22-stepped-outside');

// Hugh + Sister cutscene right outside the door! Mash A (~110 presses)
for (let i = 0; i < 110; i++) emu.tapButton(KEY.A, 5, 20);
snap('23-aspertia-free');
const ramOutside = Buffer.from(emu.ram());
console.log('Pos outside in Aspertia City:', pos());

// Find exact zoneId address near 0x20f300..0x20f400!
// Aspertia City outdoor zoneId in ZoneData: let's print all u16 changes in 0x20f200..0x20f500!
const zoneDiffs = [];
for (let off = 0x20f200; off < 0x20f500; off += 2) {
  const vIn = ramInside.readUInt16LE(off);
  const vOut = ramOutside.readUInt16LE(off);
  if (vIn !== vOut) {
    zoneDiffs.push({ addr: '0x' + (0x02000000 + off).toString(16), relFromX: off - 0x20f35c, inside: vIn, outside: vOut });
  }
}
console.log('Zone/PlayerBlock diffs near 0x0220f35c:', zoneDiffs);

emu.saveState('fixtures/states/aspertia-outdoor.dst');

// Now test In-Game SAVE right in Aspertia City first!
// Press X to open menu, tap touch on "SAVE" button on bottom screen!
emu.tapButton(KEY.X, 6, 45);
snap('24-x-menu-real');
