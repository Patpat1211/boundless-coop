import fs from 'node:fs';
import { bootCore, KEY } from './play-to-overworld.mjs';
import { writeRgbaPng } from '../src/utils/png.mjs';
import { dsvToSav, savToDsv, saveRawSha256 } from '../src/save/save-converter.mjs';
import { decryptPartyPokemon } from '../src/coop/bw2-pokemon-codec.mjs';

const emu = await bootCore();
emu.loadState('fixtures/states/aspertia-city-ready.dst');

function snap(name) {
  const fb = emu.core.HEAPU8.subarray(emu.fbPtr, emu.fbPtr + 256 * 384 * 4);
  writeRgbaPng(`artifacts/m1-screens/${name}.png`, 256, 384, fb, false);
}

function pos() {
  const ram = emu.ram();
  return {
    zoneId: ram.readUInt16LE(0x20f310),
    x: ram.readUInt16LE(0x20f35c),
    z: ram.readUInt16LE(0x20f35e),
    y: ram.readUInt16LE(0x20f360)
  };
}

// Helper to walk toward target (tx, tz) while dismissing any brief NPC trigger dialogues
function walkTo(tx, tz, maxSteps = 90) {
  for (let s = 0; s < maxSteps; s++) {
    const p = pos();
    if (p.x === tx && p.z === tz) return true;
    const dx = tx - p.x;
    const dz = tz - p.z;
    // Try primary axis, if stuck try secondary axis or press A
    const prevX = p.x, prevZ = p.z;
    if (Math.abs(dx) >= Math.abs(dz) && dx !== 0) {
      emu.step(16, dx > 0 ? KEY.RIGHT : KEY.LEFT);
      emu.step(8, 0);
    } else if (dz !== 0) {
      emu.step(16, dz > 0 ? KEY.DOWN : KEY.UP);
      emu.step(8, 0);
    }
    const after = pos();
    if (after.x === prevX && after.z === prevZ) {
      // Either hit obstacle or trigger cutscene! Try pressing A a few times, else try alternate axis
      for (let k = 0; k < 15; k++) emu.tapButton(KEY.A, 4, 14);
      const afterA = pos();
      if (afterA.x === prevX && afterA.z === prevZ) {
        if (dz !== 0 && Math.abs(dx) >= Math.abs(dz)) {
          emu.step(16, dz > 0 ? KEY.DOWN : KEY.UP);
          emu.step(8, 0);
        } else if (dx !== 0) {
          emu.step(16, dx > 0 ? KEY.RIGHT : KEY.LEFT);
          emu.step(8, 0);
        }
      }
    }
  }
  return false;
}

console.log('Starting outside house:', pos());
// Path up Aspertia City street: (47,762) -> (41,762) -> (41,742) -> (36,742) -> (36,710)
walkTo(41, 762, 20);
console.log('After leg 1:', pos());
walkTo(41, 742, 45);
console.log('After leg 2:', pos());
snap('28-mid-street');
walkTo(36, 742, 25);
console.log('After leg 3:', pos());
walkTo(36, 710, 65);
console.log('At Lookout:', pos());
snap('29-at-lookout');

// Face UP and talk to Bianca at (36, 709)!
emu.step(12, KEY.UP);
emu.step(12, 0);
const ramBeforeStarter = Buffer.from(emu.ram());

// Talk to Bianca -> Starter gift box opens on touch screen!
for (let i = 0; i < 65; i++) {
  emu.tapButton(KEY.A, 5, 22);
  if (i === 35 || i === 50 || i === 64) snap(`30-bianca-${i}`);
}

// Tap center/right starter ball or press A/RIGHT to pick Starter + confirm YES + decline nickname (B/NO)
emu.tapTouch(128, 96, 8, 45); // Center Poké Ball (Tepig) or press A
snap('31-starter-select-1');
for (let i = 0; i < 25; i++) emu.tapButton(KEY.A, 5, 25);
snap('32-starter-confirm');
// Decline nickname if prompted (press B then A, or mash B through "give a nickname?" NO)
for (let i = 0; i < 25; i++) emu.tapButton(KEY.B, 5, 22);
for (let i = 0; i < 60; i++) emu.tapButton(KEY.A, 5, 22);
snap('33-after-starter');

emu.saveState('fixtures/states/after-bianca-starter.dst');

// Scan RAM for newly added Lv 5 Starter PartyPokemon (220 bytes, valid checksum, species in [495, 498, 501], level === 5)!
const ramAfterStarter = Buffer.from(emu.ram());
const partyHits = [];
for (let off = 0x200000; off < 0x260000; off += 4) {
  const pid = ramAfterStarter.readUInt32LE(off);
  const zero = ramAfterStarter.readUInt16LE(off + 4);
  const chk = ramAfterStarter.readUInt16LE(off + 6);
  if (pid !== 0 && zero === 0 && chk !== 0 && ramBeforeStarter.readUInt32LE(off) === 0) {
    const mon = decryptPartyPokemon(ramAfterStarter.subarray(off, off + 220));
    if (mon && mon.valid && mon.level === 5) {
      partyHits.push({
        addr: '0x' + (0x02000000 + off).toString(16),
        countHeaderBefore: ramAfterStarter.readUInt32LE(off - 4),
        maxCapBefore: ramAfterStarter.readUInt32LE(off - 8),
        species: mon.species,
        nickname: mon.nickname,
        level: mon.level,
        hp: mon.hp,
        maxHp: mon.maxHp,
        moves: mon.moves
      });
    }
  }
}
console.log('Exact Live PokeParty RAM addresses:', partyHits);
