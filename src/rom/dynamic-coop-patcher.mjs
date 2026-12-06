import fs from 'node:fs';
import zlib from 'node:zlib';
import { openRom, parseNarc } from '../../tools/narc.mjs';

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

function buildNarc(files, originalNarcBuf) {
  const btafSizeOrig = originalNarcBuf.readUInt32LE(0x14);
  const btnfOff = 0x10 + btafSizeOrig;
  const btnfSize = originalNarcBuf.readUInt32LE(btnfOff + 4);
  const btnfChunk = Buffer.from(originalNarcBuf.subarray(btnfOff, btnfOff + btnfSize));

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
    if (pad > 0) alignedChunks.push(Buffer.alloc(pad, 0xFF));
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

const KNOWN_STORY_PARTNER_IDS = new Set([
  495, 496, 494, 360, 361, 732, 733, 588, 342, 356,
  701, 705, 704, 369, 370, 376, 377, 794, 798, 799,
  795, 797, 347, 1251, 1247, 1248, 1113, 1114, 1115
]);

/**
 * Dynamically applies the Boundless Black 2 Co-op & Full Double patch onto ANY Boundless Black 2 version
 * (v1.0.8, v1.0.9, v1.0.10+, etc.) directly via NITRO-FS NARC surgical update without modifying srcRomPath.
 */
export function applyDynamicBoundlessCoopPatchToFile(srcRomPath, destRomPath) {
  const rom = openRom(srcRomPath);
  const gameCode = rom.hdr.subarray(0x0C, 0x10).toString('ascii');
  if (gameCode !== 'IMWE' && gameCode !== 'IREO' && gameCode !== 'IRDO') {
    rom.close();
    fs.copyFileSync(srcRomPath, destRomPath);
    return { patched: false, reason: `UNSUPPORTED_GAMECODE_${gameCode}` };
  }

  const trdataFid = rom.pathToFileId.get('a/0/9/1');
  const trpokeFid = rom.pathToFileId.get('a/0/9/2');
  const scriptFid = rom.pathToFileId.get('a/0/5/6');
  if (trdataFid === undefined || trpokeFid === undefined) {
    rom.close();
    fs.copyFileSync(srcRomPath, destRomPath);
    return { patched: false, reason: 'MISSING_TRAINER_NARCS' };
  }

  const origTrdataNarc = rom.readFileById(trdataFid);
  const origTrpokeNarc = rom.readFileById(trpokeFid);
  const trdata = parseNarc(origTrdataNarc).map(b => Buffer.from(b));
  const trpoke = parseNarc(origTrpokeNarc).map(b => Buffer.from(b));

  // If already Co-op patched (Cheren #156 is already 6-mon Double), use directly!
  if (trdata.length > 157 && trdata[156][2] === 1 && trdata[156][3] === 6 && trdata[157][2] === 1 && trdata[157][3] === 6) {
    rom.close();
    if (srcRomPath !== destRomPath) fs.copyFileSync(srcRomPath, destRomPath);
    return { patched: false, alreadyCoop: true };
  }

  const protectedIds = new Set(KNOWN_STORY_PARTNER_IDS);
  if (scriptFid !== undefined) {
    try {
      const scripts = parseNarc(rom.readFileById(scriptFid));
      for (const sb of scripts) {
        if (!sb || sb.length < 12) continue;
        for (let i = 0; i + 10 <= sb.length; i += 2) {
          if (sb.readUInt16LE(i) === 0x0086) {
            const ally = sb.readUInt16LE(i + 2);
            const foe1 = sb.readUInt16LE(i + 4);
            const foe2 = sb.readUInt16LE(i + 6);
            const flags = sb.readUInt16LE(i + 8);
            if (ally > 0 && ally < trdata.length && foe1 > 0 && foe1 < trdata.length && foe2 < trdata.length && flags <= 3) {
              if (trdata[ally][3] >= 1 && trdata[ally][3] <= 6) {
                protectedIds.add(ally);
                protectedIds.add(foe1);
                if (foe2 > 0) protectedIds.add(foe2);
              }
            }
          }
        }
      }
    } catch {}
  }

  const fatOff = rom.hdr.readUInt32LE(0x48);
  const usedRomSize = rom.hdr.readUInt32LE(0x80);
  rom.close();

  // 1. Upgrade Cheren (#156 Normal/Easy, #764 Challenge) -> 6 Normal Pokemon (TRUE Boundless internal species IDs)
  for (const [cid, heldAce] of [[156, 0], [764, 155]]) {
    if (cid >= trdata.length) continue;
    trdata[cid][0] = 3;
    trdata[cid][2] = 1;
    trdata[cid][3] = 6;
    trdata[cid].writeUInt32LE((trdata[cid].readUInt32LE(12) | 0x87) >>> 0, 12);
    trpoke[cid] = Buffer.concat([
      packFormat3Mon({ iv: 60, level: 12, species: 504, moves: [270, 44, 33, 43] }),  // Patrat
      packFormat3Mon({ iv: 60, level: 12, species: 427, moves: [98, 270, 1, 111] }),  // Buneary
      packFormat3Mon({ iv: 60, level: 12, species: 771, moves: [33, 45, 102, 526] }), // Wooloo (Boundless #771)
      packFormat3Mon({ iv: 65, level: 13, species: 190, moves: [252, 526, 10, 28] }), // Aipom
      packFormat3Mon({ iv: 65, level: 13, species: 807, moves: [33, 43, 526, 183] }), // Stufful (Boundless #807)
      packFormat3Mon({ iv: 75, level: 14, species: 506, item: heldAce, moves: [526, 44, 33, 270] }) // Lillipup
    ]);
  }

  // 2. Upgrade Roxie (#157 Normal/Easy, #765 Challenge) -> 6 Poison Pokemon (TRUE Boundless internal species IDs)
  for (const [rid, aceBerry] of [[157, 155], [765, 158]]) {
    if (rid >= trdata.length) continue;
    trdata[rid][0] = 3;
    trdata[rid][2] = 1;
    trdata[rid][3] = 6;
    trdata[rid].writeUInt32LE((trdata[rid].readUInt32LE(12) | 0x87) >>> 0, 12);
    trpoke[rid] = Buffer.concat([
      packFormat3Mon({ iv: 100, level: 18, species: 851, moves: [474, 88, 390, 446] }), // Glimmet (Boundless #851)
      packFormat3Mon({ iv: 100, level: 18, species: 109, moves: [499, 139, 261, 114] }), // Koffing
      packFormat3Mon({ iv: 100, level: 18, species: 829, moves: [609, 51, 313, 270] }), // Toxel (Boundless #829)
      packFormat3Mon({ iv: 100, level: 19, species: 215, form: 1, moves: [252, 398, 249, 98] }), // Hisuian Sneasel
      packFormat3Mon({ iv: 100, level: 19, species: 819, moves: [52, 474, 92, 269] }), // Salandit (Boundless #819)
      packFormat3Mon({ iv: 110, level: 20, species: 544, item: aceBerry, moves: [474, 228, 334, 537] }) // Whirlipede
    ]);
  }

  // 3. Upgrade all progression Trainers (numMon >= 2, maxLevel >= 11, Single -> Double + AI 0x87)
  let upgradedCount = 0;
  for (let tid = 1; tid < trdata.length; tid++) {
    if (protectedIds.has(tid)) continue;
    const td = trdata[tid];
    const tp = trpoke[tid];
    if (!td || !tp || td.length < 16) continue;
    const fmt = td[0];
    const curBattleType = td[2];
    const numMon = td[3];
    if (numMon < 2 || curBattleType !== 0) continue;

    const stride = fmt === 0 ? 8 : (fmt === 1 ? 16 : (fmt === 2 ? 10 : 18));
    let maxLv = 0;
    for (let p = 0; p < numMon && (p + 1) * stride <= tp.length; p++) {
      const lv = tp.readUInt16LE(p * stride + 2);
      if (lv > maxLv) maxLv = lv;
    }
    if (maxLv >= 11) {
      td[2] = 1;
      td.writeUInt32LE((td.readUInt32LE(12) | 0x87) >>> 0, 12);
      upgradedCount++;
    }
  }

  const newTrdataNarc = buildNarc(trdata, origTrdataNarc);
  const newTrpokeNarc = buildNarc(trpoke, origTrpokeNarc);

  const tmpDest = `${destRomPath}.tmp`;
  fs.copyFileSync(srcRomPath, tmpDest);
  const outFd = fs.openSync(tmpDest, 'r+');
  const fileSize = fs.fstatSync(outFd).size;

  // Scan backwards from EOF to find the true last non-0xFF byte across the entire ROM image!
  // Boundless Black 2 (White2Upgrade/PMC) stores custom Battle Engine tables at 0x1DB03000..0x1DB6C0F7
  // BEYOND hdr[0x80] (0x1DACC400), so we must NEVER overwrite or truncate that region!
  let lastNonFFEnd = usedRomSize;
  const scanChunk = Buffer.allocUnsafe(65536);
  for (let pos = fileSize; pos > usedRomSize; ) {
    const readStart = Math.max(usedRomSize, pos - scanChunk.length);
    const len = pos - readStart;
    fs.readSync(outFd, scanChunk, 0, len, readStart);
    let foundIdx = -1;
    for (let i = len - 1; i >= 0; i--) {
      if (scanChunk[i] !== 0xFF) {
        foundIdx = i;
        break;
      }
    }
    if (foundIdx >= 0) {
      lastNonFFEnd = readStart + foundIdx + 1;
      break;
    }
    pos = readStart;
  }

  const fatSize = rom.hdr.readUInt32LE(0x4C);
  const fatBuf = Buffer.alloc(fatSize);
  fs.readSync(outFd, fatBuf, 0, fatSize, fatOff);
  const fatCount = Math.floor(fatSize / 8);

  // Place relocated NARCs 1 MiB past true last non-0xFF ONLY if they don't fit in-place!
  let appendCursor = Math.ceil((Math.max(usedRomSize, lastNonFFEnd) + 0x100000) / 65536) * 65536;
  let didRelocate = false;

  function maxInPlaceCap(fid, oldStart, oldEnd) {
    let nextStart = fileSize;
    for (let i = 0; i < fatCount; i++) {
      if (i === fid) continue;
      const s = fatBuf.readUInt32LE(i * 8);
      if (s >= oldEnd && s < nextStart) nextStart = s;
    }
    return Math.max(oldEnd - oldStart, nextStart - oldStart);
  }

  function writeOrRelocate(fid, dataBuf) {
    const fatEntry = Buffer.alloc(8);
    fs.readSync(outFd, fatEntry, 0, 8, fatOff + fid * 8);
    const oldStart = fatEntry.readUInt32LE(0);
    const oldEnd = fatEntry.readUInt32LE(4);
    const inPlaceCap = maxInPlaceCap(fid, oldStart, oldEnd);

    if (dataBuf.length <= inPlaceCap) {
      fs.writeSync(outFd, dataBuf, 0, dataBuf.length, oldStart);
      if (dataBuf.length < oldEnd - oldStart) {
        const padBuf = Buffer.alloc((oldEnd - oldStart) - dataBuf.length, 0xFF);
        fs.writeSync(outFd, padBuf, 0, padBuf.length, oldStart + dataBuf.length);
      }
      fatEntry.writeUInt32LE(oldStart + dataBuf.length, 4);
      fs.writeSync(outFd, fatEntry, 0, 8, fatOff + fid * 8);
    } else {
      const newStart = appendCursor;
      const newEnd = newStart + dataBuf.length;
      if (newEnd > fileSize) {
        const extraPad = Math.ceil(newEnd / 65536) * 65536 - newEnd;
        fs.writeSync(outFd, dataBuf, 0, dataBuf.length, newStart);
        if (extraPad > 0) fs.writeSync(outFd, Buffer.alloc(extraPad, 0xFF), 0, extraPad, newEnd);
      } else {
        fs.writeSync(outFd, dataBuf, 0, dataBuf.length, newStart);
      }
      fatEntry.writeUInt32LE(newStart, 0);
      fatEntry.writeUInt32LE(newEnd, 4);
      fs.writeSync(outFd, fatEntry, 0, 8, fatOff + fid * 8);
      appendCursor = Math.ceil(newEnd / 512) * 512;
      didRelocate = true;
    }
  }

  writeOrRelocate(trdataFid, newTrdataNarc);
  writeOrRelocate(trpokeFid, newTrpokeNarc);

  if (didRelocate) {
    const hdrBuf = Buffer.alloc(512);
    fs.readSync(outFd, hdrBuf, 0, 512, 0);
    if (appendCursor > hdrBuf.readUInt32LE(0x80)) {
      hdrBuf.writeUInt32LE(appendCursor, 0x80);
    }
    hdrBuf.writeUInt16LE(ndsHeaderCrc16(hdrBuf), 0x15E);
    fs.writeSync(outFd, hdrBuf, 0, 512, 0);
  }
  fs.closeSync(outFd);

  if (fs.existsSync(destRomPath)) fs.unlinkSync(destRomPath);
  fs.renameSync(tmpDest, destRomPath);

  return { patched: true, upgradedCount, newUsedSize: appendCursor };
}

/**
 * Applies a VPKZ Vietnamese localization pack (NFTR fonts + Gen 5 text banks)
 * 100% IN-PLACE onto a copied ROM file without modifying header or relocating FAT entries.
 */
export function applyVietnameseVpackInPlace(romPath, vpackPath) {
  if (!fs.existsSync(vpackPath) || !fs.existsSync(romPath)) return { applied: false };
  const rawVpk = fs.readFileSync(vpackPath);
  if (rawVpk.length < 16 || rawVpk.subarray(0, 4).toString('ascii') !== 'VPKZ') return { applied: false };
  const payload = zlib.inflateRawSync(rawVpk.subarray(8));
  if (payload.subarray(0, 4).toString('ascii') !== 'VPK1') return { applied: false };

  const rom = openRom(romPath);
  const fatOff = rom.hdr.readUInt32LE(0x48);
  const fatSize = rom.hdr.readUInt32LE(0x4C);
  const fatBuf = Buffer.from(rom.fatBuf);
  const pathToFileId = new Map(rom.pathToFileId);
  rom.close();

  const fatCount = Math.floor(fatSize / 8);
  const fd = fs.openSync(romPath, 'r+');
  const fileSize = fs.fstatSync(fd).size;
  const hdrBuf = Buffer.alloc(0x200);
  fs.readSync(fd, hdrBuf, 0, 0x200, 0);
  const usedRomSize = hdrBuf.readUInt32LE(0x80);

  // Scan backwards from EOF to find true last non-0xFF byte (protects Boundless custom tables past hdr[0x80]!)
  let lastNonFFEnd = usedRomSize;
  const scanChunk = Buffer.allocUnsafe(65536);
  for (let sPos = fileSize; sPos > usedRomSize; ) {
    const readStart = Math.max(usedRomSize, sPos - scanChunk.length);
    const len = sPos - readStart;
    fs.readSync(fd, scanChunk, 0, len, readStart);
    let foundIdx = -1;
    for (let i = len - 1; i >= 0; i--) {
      if (scanChunk[i] !== 0xFF) { foundIdx = i; break; }
    }
    if (foundIdx >= 0) { lastNonFFEnd = readStart + foundIdx + 1; break; }
    sPos = readStart;
  }
  let appendCursor = Math.ceil((Math.max(usedRomSize, lastNonFFEnd) + 0x100000) / 65536) * 65536;
  let didRelocate = false;

  function maxInPlaceCap(fid, oldStart, oldEnd) {
    let nextStart = fileSize;
    for (let i = 0; i < fatCount; i++) {
      if (i === fid) continue;
      const s = fatBuf.readUInt32LE(i * 8);
      if (s >= oldEnd && s < nextStart) nextStart = s;
    }
    return Math.max(oldEnd - oldStart, nextStart - oldStart);
  }

  let pos = 4;
  const narcCount = payload.readUInt32LE(pos); pos += 4;
  let patchedNarcs = 0;

  for (let n = 0; n < narcCount; n++) {
    const pLen = payload.readUInt16LE(pos); pos += 2;
    const narcPath = payload.subarray(pos, pos + pLen).toString('utf8'); pos += pLen;
    const entryCount = payload.readUInt32LE(pos); pos += 4;

    const replacements = [];
    for (let e = 0; e < entryCount; e++) {
      const idx = payload.readUInt32LE(pos); pos += 4;
      const len = payload.readUInt32LE(pos); pos += 4;
      replacements.push({ idx, data: payload.subarray(pos, pos + len) });
      pos += len;
    }

    const fid = pathToFileId.get(narcPath);
    if (fid === undefined) continue;
    const oldStart = fatBuf.readUInt32LE(fid * 8);
    const oldEnd = fatBuf.readUInt32LE(fid * 8 + 4);
    const origNarc = Buffer.alloc(oldEnd - oldStart);
    fs.readSync(fd, origNarc, 0, origNarc.length, oldStart);
    const files = parseNarc(origNarc).map(b => Buffer.from(b));

    for (const r of replacements) {
      if (r.idx < files.length) files[r.idx] = Buffer.from(r.data);
    }
    const newNarc = buildNarc(files, origNarc);
    const cap = maxInPlaceCap(fid, oldStart, oldEnd);
    const fatEntry = Buffer.alloc(8);

    if (newNarc.length <= cap) {
      fs.writeSync(fd, newNarc, 0, newNarc.length, oldStart);
      if (newNarc.length < oldEnd - oldStart) {
        fs.writeSync(fd, Buffer.alloc((oldEnd - oldStart) - newNarc.length, 0xFF), 0, (oldEnd - oldStart) - newNarc.length, oldStart + newNarc.length);
      }
      fatEntry.writeUInt32LE(oldStart, 0);
      fatEntry.writeUInt32LE(oldStart + newNarc.length, 4);
    } else if (appendCursor + newNarc.length <= fileSize) {
      const newStart = appendCursor;
      const newEnd = newStart + newNarc.length;
      fs.writeSync(fd, newNarc, 0, newNarc.length, newStart);
      fatEntry.writeUInt32LE(newStart, 0);
      fatEntry.writeUInt32LE(newEnd, 4);
      appendCursor = Math.ceil(newEnd / 512) * 512;
      didRelocate = true;
    } else {
      continue;
    }

    fs.writeSync(fd, fatEntry, 0, 8, fatOff + fid * 8);
    fatEntry.copy(fatBuf, fid * 8);
    patchedNarcs++;
  }

  if (didRelocate) {
    if (appendCursor > hdrBuf.readUInt32LE(0x80)) {
      hdrBuf.writeUInt32LE(appendCursor, 0x80);
    }
    hdrBuf.writeUInt16LE(ndsHeaderCrc16(hdrBuf), 0x15E);
    fs.writeSync(fd, hdrBuf, 0, 0x200, 0);
  }

  fs.closeSync(fd);
  return { applied: patchedNarcs > 0, patchedNarcs, didRelocate };
}
