import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { openRom, parseNarc } from './narc.mjs';
import { applyDoubleTacticsOverhaul } from './double-tactics-overhaul.mjs';
import { createLinearBpsPatch, applyBpsPatch, sha256Hex } from '../src/rom/bps-patcher.mjs';

const KNOWN_STORY_PARTNER_IDS = new Set([
  495, 496, 494, 360, 361, 732, 733, 588, 342, 356,
  701, 705, 704, 369, 370, 376, 377, 794, 798, 799,
  795, 797, 347, 1251, 1247, 1248, 1113, 1114, 1115
]);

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

function serializeVpkz(narcEntryMap) {
  const chunks = [];
  const hdr = Buffer.alloc(8);
  hdr.write('VPK1', 0, 'ascii');
  hdr.writeUInt32LE(narcEntryMap.size, 4);
  chunks.push(hdr);

  for (const [narcPath, entries] of narcEntryMap.entries()) {
    const pBuf = Buffer.from(narcPath, 'utf8');
    const nh = Buffer.alloc(2 + pBuf.length + 4);
    nh.writeUInt16LE(pBuf.length, 0);
    pBuf.copy(nh, 2);
    nh.writeUInt32LE(entries.length, 2 + pBuf.length);
    chunks.push(nh);
    for (const [idx, data] of entries) {
      const eh = Buffer.alloc(8);
      eh.writeUInt32LE(idx, 0);
      eh.writeUInt32LE(data.length, 4);
      chunks.push(eh, data);
    }
  }
  const rawPayload = Buffer.concat(chunks);
  const compressed = zlib.deflateRawSync(rawPayload, { level: 9 });
  const out = Buffer.alloc(8 + compressed.length);
  out.write('VPKZ', 0, 'ascii');
  out.writeUInt32LE(rawPayload.length, 4);
  compressed.copy(out, 8);
  return out;
}

export function buildCoopPackForRom(srcRomPath, tag, outVpackPath, outBpsPath = null) {
  const rom = openRom(srcRomPath);
  const trdataFid = rom.pathToFileId.get('a/0/9/1');
  const trpokeFid = rom.pathToFileId.get('a/0/9/2');
  const scriptFid = rom.pathToFileId.get('a/0/5/6');

  const fatOff = rom.hdr.readUInt32LE(0x48);
  const fatSize = rom.hdr.readUInt32LE(0x4C);
  const fatCount = Math.floor(fatSize / 8);
  const fatBuf = Buffer.alloc(fatSize);
  fs.readSync(rom.fd, fatBuf, 0, fatSize, fatOff);
  const fileSize = fs.fstatSync(rom.fd).size;

  const maxInPlaceCap = (fid) => {
    const s = fatBuf.readUInt32LE(fid * 8);
    const e = fatBuf.readUInt32LE(fid * 8 + 4);
    let nextS = fileSize;
    for (let i = 0; i < fatCount; i++) {
      if (i === fid) continue;
      const os = fatBuf.readUInt32LE(i * 8);
      if (os >= e && os < nextS) nextS = os;
    }
    return { start: s, end: e, cap: Math.max(e - s, nextS - s) };
  };

  const tdCap = maxInPlaceCap(trdataFid);
  const tpCap = maxInPlaceCap(trpokeFid);

  const origTrdataNarc = rom.readFileById(trdataFid);
  const origTrpokeNarc = rom.readFileById(trpokeFid);
  const origTrdata = parseNarc(origTrdataNarc);
  const origTrpoke = parseNarc(origTrpokeNarc);
  const trdata = origTrdata.map(b => Buffer.from(b));
  const trpoke = origTrpoke.map(b => Buffer.from(b));

  const protectedIds = new Set(KNOWN_STORY_PARTNER_IDS);
  if (scriptFid !== undefined) {
    const scripts = parseNarc(rom.readFileById(scriptFid));
    for (const sb of scripts) {
      if (!sb || sb.length < 12) continue;
      for (let i = 0; i + 10 <= sb.length; i += 2) {
        if (sb.readUInt16LE(i) === 0x0086) {
          const ally = sb.readUInt16LE(i + 2), foe1 = sb.readUInt16LE(i + 4), foe2 = sb.readUInt16LE(i + 6), flags = sb.readUInt16LE(i + 8);
          if (ally > 0 && ally < trdata.length && foe1 > 0 && foe1 < trdata.length && foe2 < trdata.length && flags <= 3 && trdata[ally][3] >= 1 && trdata[ally][3] <= 6) {
            protectedIds.add(ally); protectedIds.add(foe1); if (foe2 > 0) protectedIds.add(foe2);
          }
        }
      }
    }
  }

  const stats = applyDoubleTacticsOverhaul(rom, trdata, trpoke, protectedIds, tpCap.cap);
  const hdrCrc16 = rom.hdr.readUInt16LE(0x15E);
  rom.close();

  const newTrdataNarc = buildNarc(trdata, origTrdataNarc);
  const newTrpokeNarc = buildNarc(trpoke, origTrpokeNarc);
  if (newTrdataNarc.length > tdCap.cap || newTrpokeNarc.length > tpCap.cap) {
    throw new Error(`[${tag}] Exceeded in-place FAT cap! td=${newTrdataNarc.length}/${tdCap.cap} tp=${newTrpokeNarc.length}/${tpCap.cap}`);
  }

  // Build delta-only VPKZ (ONLY modified trainer entries -> ultra-tiny ~35 KB!)
  const tdDiffs = [];
  for (let i = 0; i < trdata.length; i++) {
    if (!trdata[i].equals(origTrdata[i])) tdDiffs.push([i, trdata[i]]);
  }
  const tpDiffs = [];
  for (let i = 0; i < trpoke.length; i++) {
    if (!trpoke[i].equals(origTrpoke[i])) tpDiffs.push([i, trpoke[i]]);
  }
  const vpkMap = new Map([['a/0/9/1', tdDiffs], ['a/0/9/2', tpDiffs]]);
  const vpkz = serializeVpkz(vpkMap);
  fs.mkdirSync(path.dirname(outVpackPath), { recursive: true });
  fs.writeFileSync(outVpackPath, vpkz);

  let bpsBytes = 0;
  let srcSha = '';
  let dstSha = '';
  if (outBpsPath) {
    const srcBuf = fs.readFileSync(srcRomPath);
    srcSha = sha256Hex(srcBuf);
    const dstBuf = Buffer.from(srcBuf);
    newTrdataNarc.copy(dstBuf, tdCap.start);
    if (newTrdataNarc.length < tdCap.end - tdCap.start) dstBuf.fill(0xFF, tdCap.start + newTrdataNarc.length, tdCap.end);
    dstBuf.writeUInt32LE(tdCap.start + newTrdataNarc.length, fatOff + trdataFid * 8 + 4);

    newTrpokeNarc.copy(dstBuf, tpCap.start);
    if (newTrpokeNarc.length < tpCap.end - tpCap.start) dstBuf.fill(0xFF, tpCap.start + newTrpokeNarc.length, tpCap.end);
    dstBuf.writeUInt32LE(tpCap.start + newTrpokeNarc.length, fatOff + trpokeFid * 8 + 4);

    dstSha = sha256Hex(dstBuf);
    const meta = JSON.stringify({ name: `Boundless Black 2 ${tag} Co-op Double Tactics`, version: '2.6.0', sourceSha256: srcSha, targetSha256: dstSha, hdrCrc16, stats });
    const bps = createLinearBpsPatch(srcBuf, dstBuf, meta);
    fs.writeFileSync(outBpsPath, bps);
    const check = applyBpsPatch(srcBuf, bps, srcSha);
    if (sha256Hex(check.target) !== dstSha) throw new Error(`BPS round-trip mismatch for ${tag}`);
    bpsBytes = bps.length;
  }

  return {
    tag,
    hdrCrc16: '0x' + hdrCrc16.toString(16),
    srcSha,
    dstSha,
    vpackPath: outVpackPath,
    vpackBytes: vpkz.length,
    bpsPath: outBpsPath,
    bpsBytes,
    tdChanged: tdDiffs.length,
    tpChanged: tpDiffs.length,
    didRelocate: false,
    stats
  };
}

if (process.argv[1] && process.argv[1].endsWith('build-coop-vpacks.mjs')) {
  const v8Rom = 'c:/Users/thai1/Downloads/shishi/Boundless Black 2 v1.0.8.nds';
  const v9Rom = 'c:/Users/thai1/OneDrive/Máy tính/CBM/Boundless Black 2 v1.0.9.nds';
  const out = [];
  if (fs.existsSync(v8Rom)) {
    out.push(buildCoopPackForRom(v8Rom, 'v1.0.8', 'patches/boundless-black-2-v1.0.8-coop.vpack', 'patches/boundless-black-2-v1.0.8-coop.bps'));
  }
  if (fs.existsSync(v9Rom)) {
    out.push(buildCoopPackForRom(v9Rom, 'v1.0.9', 'patches/boundless-black-2-v1.0.9-coop.vpack', 'patches/boundless-black-2-v1.0.9-coop.bps'));
  }
  console.log(JSON.stringify(out, null, 2));
}
