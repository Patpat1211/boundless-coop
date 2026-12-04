import fs from 'node:fs';
import { bootCore, KEY } from '../tools/play-to-overworld.mjs';
import { writeRgbaPng } from '../src/utils/png.mjs';
import { dsvToSav, savToDsv, saveRawSha256 } from '../src/save/save-converter.mjs';
import { Bw2RamBridge } from '../src/coop/bw2-ram-bridge.mjs';

const emu = await bootCore();
emu.loadState('fixtures/states/aspertia-city-ready.dst');
const bridge = new Bw2RamBridge();

function snap(name) {
  const fb = emu.core.HEAPU8.subarray(emu.fbPtr, emu.fbPtr + 256 * 384 * 4);
  writeRgbaPng(`artifacts/m1-screens/${name}.png`, 256, 384, fb, false);
}

function moveAxis(isX, target, maxSteps = 60) {
  for (let i = 0; i < maxSteps; i++) {
    const s = bridge.readOverworldState(emu.ram());
    const cur = isX ? s.x : s.z;
    if (cur === target) return s;
    const key = isX ? (cur > target ? KEY.LEFT : KEY.RIGHT) : (cur > target ? KEY.UP : KEY.DOWN);
    emu.step(9, key);
    emu.step(8, 0);
    const after = bridge.readOverworldState(emu.ram());
    if ((isX ? after.x : after.z) === cur) {
      // Trigger cutscene if NPC stopped us!
      for (let a = 0; a < 45; a++) emu.tapButton(KEY.A, 4, 15);
      const afterCut = bridge.readOverworldState(emu.ram());
      if ((isX ? afterCut.x : afterCut.z) === cur) break;
    }
  }
  return bridge.readOverworldState(emu.ram());
}

console.log('0. Start:', bridge.readOverworldState(emu.ram()));
// Walk along x=44 (clear lane beside Hugh at x=43,z=751!), up to z=740, left to x=37, up to Bianca at (36, 710)!
moveAxis(false, 763, 6);
console.log('1. x=44:', moveAxis(true, 44, 12));
console.log('2. z=740:', moveAxis(false, 740, 45));
console.log('3. x=37:', moveAxis(true, 37, 20));
console.log('4. z=710:', moveAxis(false, 710, 55));
console.log('5. x=36:', moveAxis(true, 36, 6));
snap('60-at-bianca');

// Face UP toward Bianca (36, 709) and talk!
emu.step(6, KEY.UP);
emu.step(10, 0);
for (let i = 0; i < 85; i++) {
  emu.tapButton(KEY.A, 5, 20);
  if (i === 55 || i === 84) snap(`61-bianca-gift-${i}`);
}

// Tap Oshawott Poké Ball (195, 96) + confirm YES!
emu.tapTouch(195, 96, 8, 45);
snap('62-pick-oshawott');
for (let i = 0; i < 16; i++) emu.tapButton(KEY.A, 6, 24);
snap('63-got-oshawott');

// Decline nickname (B) + advance through Pokedex + Hugh's Solo Battle challenge!
for (let i = 0; i < 20; i++) emu.tapButton(KEY.B, 5, 20);
for (let i = 0; i < 145; i++) {
  emu.tapButton(KEY.A, 5, 20);
  if (i === 80 || i === 130 || i === 144) snap(`64-hugh-battle-start-${i}`);
}

const partyInBattle = bridge.readLiveParty(emu.ram());
console.log('6. Party entering Solo Battle:', partyInBattle.map(p => ({ species: p.species, level: p.level, hp: p.hp, maxHp: p.maxHp, moves: p.moves })));

// Play & WIN Rival Hugh Solo Battle!
for (let turn = 0; turn < 14; turn++) {
  if (turn === 0 || turn === 2 || turn === 5) snap(`65-solo-battle-t${turn}`);
  emu.tapTouch(128, 90, 6, 28); // FIGHT
  emu.tapTouch(64, 65, 6, 28);  // Tackle
  for (let k = 0; k < 14; k++) emu.tapButton(KEY.A, 5, 20);
}
snap('66-solo-battle-victory');

// Finish post-battle healing + Pokemon Center tour until back in free overworld!
for (let i = 0; i < 250; i++) {
  emu.tapButton(i % 6 === 0 ? KEY.B : KEY.A, 5, 18);
}
snap('67-free-with-starter');

const overworldPost = bridge.readOverworldState(emu.ram());
const partyPost = bridge.readLiveParty(emu.ram());
console.log('7. Post-battle Overworld:', overworldPost);
console.log('8. Post-battle Live Party:', partyPost.map(p => ({ species: p.species, level: p.level, hp: p.hp, maxHp: p.maxHp, moves: p.moves })));
emu.saveState('fixtures/states/p1-post-first-battle.dst');

// Open X Menu -> wake bottom menu + tap SAVE -> Confirm YES -> Wait 300 frames for Flash save!
emu.tapButton(KEY.X, 12, 65);
emu.tapTouch(128, 30, 6, 35); // Wake bottom menu if dimmed
snap('68-x-menu-visible');
// With Pokedex + Pokemon unlocked, SAVE is Row 3 Left (64, 145); without Pokedex, SAVE is Row 2 Left (64, 105).
// Or press D-Pad to select SAVE! Even cleaner: check screenshot & tap (64, 145)!
emu.tapTouch(64, 145, 10, 55);
snap('69-save-confirm-screen');
for (let i = 0; i < 22; i++) emu.tapButton(KEY.A, 6, 32);
emu.step(300, 0);
snap('70-saved-to-flash');

const savChanged = emu.core._savUpdateChangeFlag();
const dsvBuf = emu.exportDsv();
const savBuf = dsvToSav(dsvBuf, true);
fs.writeFileSync('fixtures/saves/p1-solo-verified.dsv', dsvBuf);
fs.writeFileSync('fixtures/saves/p1-solo-verified.sav', savBuf);

// Also create Player 2's independent save fixture (separate save file!)
fs.copyFileSync('fixtures/saves/p1-solo-verified.dsv', 'fixtures/saves/p2-independent.dsv');
fs.copyFileSync('fixtures/saves/p1-solo-verified.sav', 'fixtures/saves/p2-independent.sav');

console.log('9. Exported .dsv & .sav:', {
  savChanged,
  dsvBytes: dsvBuf.length,
  savBytes: savBuf.length,
  rawSha256: saveRawSha256(dsvBuf)
});

// 10. CLEAN REBOOT FROM .SAV -> .DSV ROUND-TRIP AND VERIFY "CONTINUE" LOADS BACK INTO OVERWORLD WITH PARTY!
const reloadedDsv = savToDsv(fs.readFileSync('fixtures/saves/p1-solo-verified.sav'), 1048576);
const emuReload = await bootCore('Boundless Black 2 v1.0.8.nds', reloadedDsv);
emuReload.step(2250);
emuReload.tapButton(KEY.A, 10, 120); // Title -> Main Menu (CONTINUE!)
writeRgbaPng('artifacts/m1-screens/71-reload-continue-menu.png', 256, 384, emuReload.core.HEAPU8.subarray(emuReload.fbPtr, emuReload.fbPtr + 256 * 384 * 4), false);
emuReload.tapButton(KEY.A, 10, 120); // Select CONTINUE!
writeRgbaPng('artifacts/m1-screens/72-reload-cgear-prompt.png', 256, 384, emuReload.core.HEAPU8.subarray(emuReload.fbPtr, emuReload.fbPtr + 256 * 384 * 4), false);
// Decline C-Gear ("NO") + enter overworld!
emuReload.tapButton(KEY.DOWN, 8, 30);
emuReload.tapButton(KEY.A, 8, 60);
emuReload.tapButton(KEY.A, 8, 200);
writeRgbaPng('artifacts/m1-screens/73-reloaded-overworld-verified.png', 256, 384, emuReload.core.HEAPU8.subarray(emuReload.fbPtr, emuReload.fbPtr + 256 * 384 * 4), false);

const reloadBridge = new Bw2RamBridge();
console.log('10. Reloaded Overworld:', reloadBridge.readOverworldState(emuReload.ram()));
console.log('11. Reloaded Party:', reloadBridge.readLiveParty(emuReload.ram()).map(p => ({ species: p.species, level: p.level, hp: p.hp, maxHp: p.maxHp })));
