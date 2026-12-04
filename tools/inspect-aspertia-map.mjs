import fs from 'node:fs';
import { openRom, parseNarc } from './narc.mjs';
import { bootCore, KEY } from './play-to-overworld.mjs';
import { writeRgbaPng } from '../src/utils/png.mjs';

const rom = openRom('Boundless Black 2 v1.0.8.nds');
const allZones = JSON.parse(fs.readFileSync('artifacts/all-zones.json', 'utf8'));
const overworldNarc = parseNarc(rom.readFileByPath('a/1/2/6'));

for (const zid of [427, 435, 436]) {
  const z = allZones[zid];
  const eb = overworldNarc[z.entitiesId];
  const fCount = eb[4], nCount = eb[5], wCount = eb[6], tCount = eb[7];
  console.log(`Zone ${zid} (${z.placeName}) entities=${z.entitiesId}: F=${fCount} N=${nCount} W=${wCount} T=${tCount}`);
  const npcBase = 8 + fCount * 20;
  for (let i = 0; i < nCount; i++) {
    const o = npcBase + i * 36;
    console.log(`  NPC #${i}: id=${eb.readUInt16LE(o)} sprite=${eb.readUInt16LE(o+2)} scr=${eb.readUInt16LE(o+8)} x=${eb.readUInt16LE(o+28)} z=${eb.readUInt16LE(o+30)}`);
  }
  const warpBase = npcBase + nCount * 36;
  for (let i = 0; i < wCount; i++) {
    const o = warpBase + i * 20;
    console.log(`  Warp #${i}: destZone=${eb.readUInt16LE(o)} x=${eb.readUInt16LE(o+4)}.. z=${eb.readUInt16LE(o+8)} raw=${eb.subarray(o, o+20).toString('hex')}`);
  }
  const trigBase = warpBase + wCount * 20;
  for (let i = 0; i < tCount; i++) {
    const o = trigBase + i * 22;
    if (o + 22 <= eb.length) {
      console.log(`  Trig #${i}: scr=${eb.readUInt16LE(o)} x=${eb.readUInt16LE(o+6)} z=${eb.readUInt16LE(o+8)} w=${eb.readUInt16LE(o+10)} h=${eb.readUInt16LE(o+12)}`);
    }
  }
}
rom.close();
