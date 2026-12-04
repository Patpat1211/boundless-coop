import fs from 'node:fs';
import { bootCore, KEY } from './play-to-overworld.mjs';
import { writeRgbaPng } from '../src/utils/png.mjs';
import { dsvToSav, savToDsv } from '../src/save/save-converter.mjs';

const emu = await bootCore();
emu.loadState('fixtures/states/house-free-move.dst');

function snap(name) {
  const fb = emu.core.HEAPU8.subarray(emu.fbPtr, emu.fbPtr + 256 * 384 * 4);
  writeRgbaPng(`artifacts/m1-screens/${name}.png`, 256, 384, fb, false);
}

function readPos() {
  const ram = emu.ram();
  // Check 0x0220f350..0x0220f370
  const zoneA = ram.readUInt16LE(0x20f358);
  const zoneB = ram.readUInt16LE(0x20f35a);
  const x = ram.readUInt16LE(0x20f35c);
  const z = ram.readUInt16LE(0x20f35e);
  const y = ram.readUInt16LE(0x20f360);
  const dir = ram.readUInt16LE(0x20f362);
  return { zoneA, zoneB, x, z, y, dir, rawHex: Buffer.from(ram.subarray(0x20f348, 0x20f378)).toString('hex') };
}

console.log('In bedroom:', readPos());

// Walk DOWN 4 tiles (z=3 -> 7), LEFT 8 tiles (x=14 -> 6) into living room, then DOWN out the door!
for (let i = 0; i < 5; i++) { emu.step(16, KEY.DOWN); emu.step(10, 0); }
console.log('Bottom of bedroom:', readPos());
snap('15-bedroom-bottom');

for (let i = 0; i < 8; i++) { emu.step(16, KEY.LEFT); emu.step(10, 0); }
console.log('In living room:', readPos());
snap('16-living-room');

// Walk DOWN to exit house (Hugh & Sister cutscene triggers at the door in BW2!)
for (let i = 0; i < 6; i++) { emu.step(16, KEY.DOWN); emu.step(20, 0); }
snap('17-exit-door');
console.log('At exit door:', readPos());

// Mash A through Hugh + Sister outside house cutscene (~110 presses)
for (let i = 0; i < 110; i++) {
  emu.tapButton(KEY.A, 5, 20);
}
snap('18-outside-aspertia');
console.log('Outside in Aspertia City:', readPos());
emu.saveState('fixtures/states/outside-aspertia.dst');

// Also test In-Game SAVE right here first via X Menu -> SAVE so we verify X Menu & SRAM .dsv/.sav persistence immediately!
emu.tapButton(KEY.X, 6, 40);
snap('19-x-menu');
// In BW2 before getting Pokedex/Pokemon, X menu has: BAG, [NAME], SAVE, OPTIONS!
// Let's check which slot SAVE is on via screenshot!
