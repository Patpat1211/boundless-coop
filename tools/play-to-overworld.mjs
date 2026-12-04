import fs from 'node:fs';
import createDesmume from '../src/core/desmume/nds.js';
import { writeRgbaPng } from '../src/utils/png.mjs';

export const KEY = {
  RIGHT: 1 << 0,
  LEFT: 1 << 1,
  DOWN: 1 << 2,
  UP: 1 << 3,
  SELECT: 1 << 4,
  START: 1 << 5,
  B: 1 << 6,
  A: 1 << 7,
  Y: 1 << 8,
  X: 1 << 9,
  L: 1 << 10,
  R: 1 << 11
};

export async function bootCore(romPath = 'Boundless Black 2 v1.0.8.nds', initialDsvOrSav = null) {
  globalThis.wasmReady = () => {};
  const core = await createDesmume({
    print: () => {},
    printErr: (e) => console.error('[CORE ERR]', e)
  });

  const stat = fs.statSync(romPath);
  const romPtr = core._prepareRomBuffer(stat.size) >>> 0;
  const fd = fs.openSync(romPath, 'r');
  const chunk = Buffer.alloc(16 * 1024 * 1024);
  let pos = 0;
  while (pos < stat.size) {
    const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, stat.size - pos), pos);
    if (n <= 0) break;
    core.HEAPU8.set(chunk.subarray(0, n), romPtr + pos);
    pos += n;
  }
  fs.closeSync(fd);

  // If a save buffer is provided, write it into savFile BEFORE or right around _loadROM
  // Let's check how DeSmuMEwasm loads savFile: savGetPointer(len) writes into EMUFILE_MEMORY *savFile!
  if (initialDsvOrSav) {
    // Strip 122-byte .dsv footer if present when writing /rom.sav for DeSmuME BackupDevice::importData!
    const hasFooter = initialDsvOrSav.length >= 122 &&
      Buffer.from(initialDsvOrSav.subarray(initialDsvOrSav.length - 16)).toString('ascii') === '|-DESMUME SAVE-|';
    const rawSavBytes = hasFooter ? initialDsvOrSav.subarray(0, initialDsvOrSav.length - 122) : initialDsvOrSav;
    try { core.FS.writeFile('/rom.sav', rawSavBytes); } catch {}
    const ptr = core._savGetPointer(initialDsvOrSav.length) >>> 0;
    core.HEAPU8.set(initialDsvOrSav, ptr);
  }

  const rc = core._loadROM(stat.size);
  if (rc !== 0) throw new Error(`_loadROM failed with ${rc}`);

  return {
    core,
    fbPtr: core._getSymbol(4) >>> 0,
    mainMemPtr: core._getSymbol(7) >>> 0,
    step(frames, keys = 0, touch = null) {
      for (let i = 0; i < frames; i++) {
        const isLast = i === frames - 1;
        if (touch) {
          core._runFrame(isLast ? 1 : 0, keys, 1, touch.x, touch.y);
        } else {
          core._runFrame(isLast ? 1 : 0, keys, 0, 0, 0);
        }
      }
    },
    tapButton(keyMask, holdFrames = 6, waitAfter = 24) {
      this.step(holdFrames, keyMask);
      this.step(waitAfter, 0);
    },
    tapTouch(x, y, holdFrames = 6, waitAfter = 24) {
      this.step(holdFrames, 0, { x, y });
      this.step(waitAfter, 0);
    },
    saveScreenshot(outPath) {
      const fb = core.HEAPU8.subarray(this.fbPtr, this.fbPtr + 256 * 384 * 4);
      writeRgbaPng(outPath, 256, 384, fb, false);
    },
    saveState(outPath) {
      const sz = core._stateSave();
      if (sz <= 0) throw new Error('stateSave failed');
      const ptr = core._stateGetPointer(0) >>> 0;
      fs.writeFileSync(outPath, Buffer.from(core.HEAPU8.subarray(ptr, ptr + sz)));
    },
    loadState(inPath) {
      const buf = fs.readFileSync(inPath);
      const ptr = core._stateGetPointer(buf.length) >>> 0;
      core.HEAPU8.set(buf, ptr);
      if (!core._stateLoad()) throw new Error('stateLoad failed');
    },
    exportDsv() {
      const sz = core._savGetSize();
      const ptr = core._savGetPointer(0) >>> 0;
      return Buffer.from(core.HEAPU8.subarray(ptr, ptr + sz));
    },
    ram() {
      const u8 = core.HEAPU8;
      return Buffer.from(u8.buffer, u8.byteOffset + this.mainMemPtr, 4 * 1024 * 1024);
    }
  };
}

if (process.argv[1] && process.argv[1].endsWith('play-to-overworld.mjs')) {
  const emu = await bootCore();
  fs.mkdirSync('artifacts/m1-screens', { recursive: true });

  // Advance to title screen (~1150 frames), tap A to enter Main Menu, tap A on NEW GAME
  emu.step(1150);
  emu.saveScreenshot('artifacts/m1-screens/01-title.png');
  emu.tapButton(KEY.A, 8, 90);
  emu.saveScreenshot('artifacts/m1-screens/02-main-menu.png');
  emu.tapButton(KEY.A, 8, 120); // Select NEW GAME (or dismiss wireless warning first!)
  emu.saveScreenshot('artifacts/m1-screens/03-after-newgame-1.png');
  emu.tapButton(KEY.A, 8, 120);
  emu.saveScreenshot('artifacts/m1-screens/04-after-newgame-2.png');

  // Mash A through Juniper intro (~160 presses * 30 frames = 4800 frames)
  for (let i = 0; i < 140; i++) {
    emu.tapButton(KEY.A, 5, 25);
    if (i === 35 || i === 70 || i === 105 || i === 139) {
      emu.saveScreenshot(`artifacts/m1-screens/05-intro-${i}.png`);
    }
  }
  emu.saveState('fixtures/states/after-intro.dst');
  console.log('Saved state after intro loop.');
}
