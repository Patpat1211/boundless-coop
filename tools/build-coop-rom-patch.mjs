import fs from 'node:fs';
import path from 'node:path';
import { openRom, parseNarc, decodeGen5TextBank } from './narc.mjs';
import { applyDoubleTacticsOverhaul } from './double-tactics-overhaul.mjs';
import { createLinearBpsPatch, applyBpsPatch, sha256Hex, crc32 } from '../src/rom/bps-patcher.mjs';

const EXPECTED_SHA256 = 'dccaf33cf2cc2585b2a0d097adc0a919725f3e3d8682f2622fe48d2c2b7ab711';

/**
 * Standard NDS Header CRC-16 (Modbus poly 0xA001, init 0xFFFF) over bytes 0x000..0x15D.
 */
function ndsHeaderCrc16(hdrBuf) {
  let crc = 0xFFFF;
  for (let i = 0; i < 0x15E; i++) {
    crc ^= hdrBuf[i];
    for (let b = 0; b < 8; b++) {
      crc = (crc & 1) ? ((crc >>> 1) ^ 0xA001) : (crc >>> 1);
    }
  }
  return crc & 0xFFFF;
}

/**
 * Rebuild a headless NARC (empty BTNF root, standard for BW2 data NARCs like a/0/9/1 & a/0/9/2).
 */
function buildNarc(files, originalNarcBuf = null) {
  // Preserve exact BTNF chunk from original NARC so directory flags stay 100% identical!
  let btnfChunk;
  if (originalNarcBuf) {
    const btafSize = originalNarcBuf.readUInt32LE(0x14);
    const btnfOff = 0x10 + btafSize;
    const btnfSize = originalNarcBuf.readUInt32LE(btnfOff + 4);
    btnfChunk = Buffer.from(originalNarcBuf.subarray(btnfOff, btnfOff + btnfSize));
  } else {
    btnfChunk = Buffer.alloc(16);
    btnfChunk.write('BTNF', 0, 'ascii');
    btnfChunk.writeUInt32LE(16, 4);
    btnfChunk.writeUInt32LE(4, 8);
    btnfChunk.writeUInt16LE(0, 12);
    btnfChunk.writeUInt16LE(1, 14);
  }

  const count = files.length;
  const btafSize = 12 + count * 8;
  const btafChunk = Buffer.alloc(btafSize);
  btafChunk.write('BTAF', 0, 'ascii');
  btafChunk.writeUInt32LE(btafSize, 4);
  btafChunk.writeUInt32LE(count, 8);

  const alignedChunks = [];
  let offset = 0;
  for (let i = 0; i < count; i++) {
    const f = files[i];
    const start = offset;
    const end = start + f.length;
    btafChunk.writeUInt32LE(start, 12 + i * 8);
    btafChunk.writeUInt32LE(end, 12 + i * 8 + 4);
    alignedChunks.push(f);
    const pad = (4 - (f.length % 4)) % 4;
    if (pad > 0) {
      alignedChunks.push(Buffer.alloc(pad, 0xFF));
    }
    offset = end + pad;
  }

  const gmifSize = 8 + offset;
  const gmifHeader = Buffer.alloc(8);
  gmifHeader.write('GMIF', 0, 'ascii');
  gmifHeader.writeUInt32LE(gmifSize, 4);

  const totalSize = 16 + btafSize + btnfChunk.length + gmifSize;
  const narcHeader = Buffer.alloc(16);
  narcHeader.write('NARC', 0, 'ascii');
  narcHeader.writeUInt16LE(0xFFFE, 4);
  narcHeader.writeUInt16LE(0x0100, 6);
  narcHeader.writeUInt32LE(totalSize, 8);
  narcHeader.writeUInt16LE(16, 12);
  narcHeader.writeUInt16LE(3, 14);

  return Buffer.concat([narcHeader, btafChunk, btnfChunk, gmifHeader, ...alignedChunks]);
}

function packFormat1Mon({ iv = 50, abilSlot = 1, level, species, form = 0, moves = [33, 0, 0, 0] }) {
  const b = Buffer.alloc(16, 0);
  b[0] = iv;
  b[1] = (abilSlot & 0xF) << 4;
  b.writeUInt16LE(level, 2);
  b.writeUInt16LE(species, 4);
  b.writeUInt16LE(form, 6);
  for (let m = 0; m < 4; m++) b.writeUInt16LE(moves[m] || 0, 8 + m * 2);
  return b;
}

function packFormat3Mon({ iv = 100, abilSlot = 1, level, species, form = 0, item = 0, moves = [33, 0, 0, 0] }) {
  const b = Buffer.alloc(18, 0);
  b[0] = iv;
  b[1] = (abilSlot & 0xF) << 4;
  b.writeUInt16LE(level, 2);
  b.writeUInt16LE(species, 4);
  b.writeUInt16LE(form, 6);
  b.writeUInt16LE(item, 8);
  for (let m = 0; m < 4; m++) b.writeUInt16LE(moves[m] || 0, 10 + m * 2);
  return b;
}

export function buildCoopRomAndPatch(
  srcRomPath = 'Boundless Black 2 v1.0.8.nds',
  outPatchPath = 'patches/boundless-black-2-v1.0.8-coop.bps',
  outPatchedRomCopyPath = 'artifacts/Boundless Black 2 v1.0.8-coop.nds'
) {
  const srcBuf = fs.readFileSync(srcRomPath);
  const srcSha = sha256Hex(srcBuf);
  if (srcSha !== EXPECTED_SHA256) {
    throw new Error(`Input ROM SHA-256 mismatch! Expected ${EXPECTED_SHA256}, got ${srcSha}`);
  }

  const rom = openRom(srcRomPath);
  const trdataFid = rom.pathToFileId.get('a/0/9/1');
  const trpokeFid = rom.pathToFileId.get('a/0/9/2');
  const origTrdataNarc = rom.readFileById(trdataFid);
  const origTrpokeNarc = rom.readFileById(trpokeFid);
  const trdata = parseNarc(origTrdataNarc).map(b => Buffer.from(b));
  const trpoke = parseNarc(origTrpokeNarc).map(b => Buffer.from(b));

  const inventory = JSON.parse(fs.readFileSync('artifacts/rom-inventory.json', 'utf8'));
  const allTrainers = JSON.parse(fs.readFileSync('artifacts/all-trainers.json', 'utf8'));
  const protectedPartnerIds = new Set();
  for (const ex of inventory.multiBattleScriptExceptions) {
    for (const field of [ex.allyTrainer, ex.foe1Trainer, ex.foe2Trainer]) {
      const m = field && field.match(/^#(\d+)/);
      if (m) protectedPartnerIds.add(Number(m[1]));
    }
  }

  // Apply complete v2.5.0 Radical Red / Quetzal Double Tactics Overhaul strictly IN-PLACE!
  const overhaulStats = applyDoubleTacticsOverhaul(rom, trdata, trpoke, protectedPartnerIds, 76800);
  const upgradedGymLeaders = overhaulStats.handcraftedCount;
  const upgradedDoubleTrainers = overhaulStats.upgradedBossDouble + overhaulStats.upgradedRouteDouble;

  rom.close();

  const newTrdataNarc = buildNarc(trdata, origTrdataNarc);
  const newTrpokeNarc = buildNarc(trpoke, origTrpokeNarc);

  const dstBuf = Buffer.from(srcBuf);
  const fatOff = dstBuf.readUInt32LE(0x48);
  const usedRomSize = dstBuf.readUInt32LE(0x80);
  // Scan backwards from EOF so we NEVER overwrite Boundless Black 2's custom Battle Engine tables (0x1DB03000..0x1DB6C0F7)!
  let lastNonFFEnd = usedRomSize;
  for (let i = dstBuf.length - 1; i >= usedRomSize; i--) {
    if (dstBuf[i] !== 0xFF) {
      lastNonFFEnd = i + 1;
      break;
    }
  }
  let appendCursor = Math.ceil((Math.max(usedRomSize, lastNonFFEnd) + 0x100000) / 65536) * 65536;

  const fatSize = dstBuf.readUInt32LE(0x4C);
  const fatCount = Math.floor(fatSize / 8);
  let didRelocate = false;

  function maxInPlaceCap(fid, oldStart, oldEnd) {
    let nextStart = dstBuf.length;
    for (let i = 0; i < fatCount; i++) {
      if (i === fid) continue;
      const s = dstBuf.readUInt32LE(fatOff + i * 8);
      if (s >= oldEnd && s < nextStart) nextStart = s;
    }
    return Math.max(oldEnd - oldStart, nextStart - oldStart);
  }

  function writeOrRelocateRomFile(fid, newFileBuf) {
    const oldStart = dstBuf.readUInt32LE(fatOff + fid * 8);
    const oldEnd = dstBuf.readUInt32LE(fatOff + fid * 8 + 4);
    const inPlaceCap = maxInPlaceCap(fid, oldStart, oldEnd);
    if (newFileBuf.length <= inPlaceCap) {
      newFileBuf.copy(dstBuf, oldStart);
      if (newFileBuf.length < oldEnd - oldStart) {
        dstBuf.fill(0xFF, oldStart + newFileBuf.length, oldEnd);
      }
      dstBuf.writeUInt32LE(oldStart + newFileBuf.length, fatOff + fid * 8 + 4);
    } else {
      const newStart = appendCursor;
      const newEnd = newStart + newFileBuf.length;
      if (newEnd > dstBuf.length) throw new Error('Exceeded 512 MiB ROM image capacity!');
      newFileBuf.copy(dstBuf, newStart);
      dstBuf.writeUInt32LE(newStart, fatOff + fid * 8);
      dstBuf.writeUInt32LE(newEnd, fatOff + fid * 8 + 4);
      appendCursor = Math.ceil(newEnd / 512) * 512;
      didRelocate = true;
    }
  }

  writeOrRelocateRomFile(trdataFid, newTrdataNarc);
  writeOrRelocateRomFile(trpokeFid, newTrpokeNarc);

  // Only update NDS header if relocation was actually needed!
  if (didRelocate) {
    if (appendCursor > dstBuf.readUInt32LE(0x80)) {
      dstBuf.writeUInt32LE(appendCursor, 0x80);
    }
    dstBuf.writeUInt16LE(ndsHeaderCrc16(dstBuf), 0x15E);
  }

  fs.mkdirSync(path.dirname(outPatchPath), { recursive: true });
  fs.mkdirSync(path.dirname(outPatchedRomCopyPath), { recursive: true });
  fs.writeFileSync(outPatchedRomCopyPath, dstBuf);

  const metadata = JSON.stringify({
    name: 'Boundless Black 2 v1.0.8 Co-op Double Tactics Overhaul',
    version: '2.5.0',
    sourceSha256: srcSha,
    targetSha256: sha256Hex(dstBuf),
    didRelocate,
    newTrdataBytes: newTrdataNarc.length,
    newTrpokeBytes: newTrpokeNarc.length,
    overhaulStats
  });
  const patchBuf = createLinearBpsPatch(srcBuf, dstBuf, metadata);
  fs.writeFileSync(outPatchPath, patchBuf);

  // Verify round-trip application on original buffer!
  const verified = applyBpsPatch(srcBuf, patchBuf, EXPECTED_SHA256);
  const verifiedSha = sha256Hex(verified.target);
  if (verifiedSha !== sha256Hex(dstBuf)) {
    throw new Error('BPS round-trip SHA-256 verification failed!');
  }

  return {
    patchPath: outPatchPath,
    patchBytes: patchBuf.length,
    patchedRomCopyPath: outPatchedRomCopyPath,
    sourceSha256: srcSha,
    targetSha256: verifiedSha,
    didRelocate,
    newTrdataBytes: newTrdataNarc.length,
    newTrpokeBytes: newTrpokeNarc.length,
    overhaulStats
  };
}

if (process.argv[1] && process.argv[1].endsWith('build-coop-rom-patch.mjs')) {
  const res = buildCoopRomAndPatch();
  console.log('Built & verified Co-op BPS patch:', JSON.stringify(res, null, 2));
}
