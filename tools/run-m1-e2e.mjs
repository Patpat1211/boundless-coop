import fs from 'node:fs';
import { bootCore, KEY } from './play-to-overworld.mjs';
import { writeRgbaPng } from '../src/utils/png.mjs';

const emu = await bootCore();
emu.loadState('fixtures/states/aspertia-outdoor.dst');

function snap(name) {
  const fb = emu.core.HEAPU8.subarray(emu.fbPtr, emu.fbPtr + 256 * 384 * 4);
  writeRgbaPng(`artifacts/m1-screens/${name}.png`, 256, 384, fb, false);
}

function pos() {
  const ram = emu.ram();
  return {
    x: ram.readUInt16LE(0x20f35c),
    z: ram.readUInt16LE(0x20f35e),
    y: ram.readUInt16LE(0x20f360)
  };
}

const ramHouse = Buffer.from(emu.ram());
console.log('Start in house:', pos());

// Step DOWN 1 (z=9), LEFT 4 (x=6), DOWN 3 (warp outside!)
emu.step(16, KEY.DOWN); emu.step(12, 0);
for (let i = 0; i < 4; i++) { emu.step(16, KEY.LEFT); emu.step(12, 0); }
console.log('At red mat:', pos());
for (let i = 0; i < 3; i++) { emu.step(18, KEY.DOWN); emu.step(30, 0); }
snap('25-outside-cutscene');

// Mash A through Hugh + Sister outside house cutscene (~120 presses)
for (let i = 0; i < 125; i++) emu.tapButton(KEY.A, 5, 22);
snap('26-aspertia-city-free');
const ramCity = Buffer.from(emu.ram());
console.log('In Aspertia City:', pos());

// Scan ALL u16 in 0x0220f340..0x0220f370 to find exact zoneId!
// Let's look up Aspertia City zoneIds from artifacts/all-zones.json!
const allZones = JSON.parse(fs.readFileSync('artifacts/all-zones.json', 'utf8'));
const aspertiaZones = allZones.filter(z => z.placeName.includes('Aspertia'));
console.log('Aspertia Zone IDs in ROM:', aspertiaZones.map(z => ({ zoneId: z.zoneId, npcCount: z.npcCount })));

const aspertiaSet = new Set(aspertiaZones.map(z => z.zoneId));
const zoneHits = [];
for (let off = 0x200000; off < 0x290000; off += 2) {
  const vh = ramHouse.readUInt16LE(off);
  const vc = ramCity.readUInt16LE(off);
  if (vh !== vc && aspertiaSet.has(vh) && aspertiaSet.has(vc)) {
    zoneHits.push({ addr: '0x' + (0x02000000 + off).toString(16), houseZone: vh, cityZone: vc });
  }
}
console.log('Exact zoneId RAM addresses:', zoneHits);

emu.saveState('fixtures/states/aspertia-city-ready.dst');

// Open X menu in Aspertia City and save screenshot so we see exact SAVE icon position!
emu.tapButton(KEY.X, 6, 45);
snap('27-city-x-menu');
