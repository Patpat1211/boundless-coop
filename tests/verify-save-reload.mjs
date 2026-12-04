import assert from 'node:assert/strict';
import fs from 'node:fs';
import { bootCore, KEY } from '../tools/play-to-overworld.mjs';
import { writeRgbaPng } from '../src/utils/png.mjs';
import { dsvToSav, savToDsv, saveRawSha256 } from '../src/save/save-converter.mjs';
import { Bw2RamBridge } from '../src/coop/bw2-ram-bridge.mjs';

function snap(emu, name) {
  const fb = emu.core.HEAPU8.subarray(emu.fbPtr, emu.fbPtr + 256 * 384 * 4);
  writeRgbaPng(`artifacts/m1-screens/${name}.png`, 256, 384, fb, false);
}

const emuSaveTest = await bootCore();
emuSaveTest.loadState('fixtures/states/aspertia-city-ready.dst');
const bSave = new Bw2RamBridge();
const beforeSavePos = bSave.readOverworldState(emuSaveTest.ram());

// Open X menu -> wake bottom screen -> tap SAVE at (64, 102)!
emuSaveTest.tapButton(KEY.X, 12, 60);
emuSaveTest.tapTouch(128, 30, 6, 35);
emuSaveTest.tapTouch(64, 102, 10, 65);
emuSaveTest.step(60, 0);
emuSaveTest.tapButton(KEY.A, 8, 90); // YES to "Would you like to save?"
emuSaveTest.tapButton(KEY.A, 8, 90); // Advance / YES if overwrite

// Poll every 120 frames until Flash sector writes stop completely!
let quietChunks = 0;
for (let chunk = 1; chunk <= 30; chunk++) {
  emuSaveTest.step(120, 0);
  if (emuSaveTest.core._savUpdateChangeFlag() === 1) {
    quietChunks = 0;
  } else if (chunk > 5) {
    quietChunks++;
    if (quietChunks >= 3) break;
  }
}
snap(emuSaveTest, '90-saved-the-game');
emuSaveTest.tapButton(KEY.A, 8, 60);

const rawDsv = emuSaveTest.exportDsv();
const rawSav = dsvToSav(rawDsv, false);
fs.writeFileSync('fixtures/saves/aspertia-clean.dsv', rawDsv);
fs.writeFileSync('fixtures/saves/aspertia-clean.sav', rawSav);
console.log('Saved sizes:', { dsv: rawDsv.length, sav: rawSav.length, sha256: saveRawSha256(rawDsv) });

// Reboot clean instance from .sav -> .dsv round-trip and enter CONTINUE!
const emuReload = await bootCore('Boundless Black 2 v1.0.8.nds', savToDsv(rawSav, 1048576));
emuReload.step(1150);
emuReload.tapButton(KEY.A, 8, 95);  // Skip Kyurem intro -> Title Screen!
emuReload.tapButton(KEY.A, 8, 120); // Title Screen -> Main Menu!
// Dismiss "Mode selection keys can now be transmitted..." notice + click CONTINUE!
for (let k = 0; k < 5; k++) emuReload.tapButton(KEY.A, 8, 70);
snap(emuReload, '92-cgear-prompt');
// Click CONTINUE (A) and wait 240 frames to enter Aspertia City!
emuReload.tapButton(KEY.A, 8, 120);
emuReload.tapButton(KEY.A, 8, 240);
snap(emuReload, '93-reloaded-overworld');

const afterReload = bSave.readOverworldState(emuReload.ram());
console.log('Reloaded Overworld:', afterReload);
assert.equal(afterReload.valid, true, 'CONTINUE must load back into valid overworld');
assert.equal(afterReload.zoneId, beforeSavePos.zoneId);
assert.equal(afterReload.x, beforeSavePos.x);
assert.equal(afterReload.z, beforeSavePos.z);
console.log('✅ SAVE & CLEAN REBOOT CONTINUE VERIFIED 100%!');
