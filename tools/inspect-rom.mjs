import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';

const romPath = process.argv[2] || 'Boundless Black 2 v1.0.8.nds';

function computeSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(4 * 1024 * 1024);
  let bytesRead = 0;
  while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
    hash.update(buf.subarray(0, bytesRead));
  }
  fs.closeSync(fd);
  return hash.digest('hex');
}

function readSlice(fd, offset, length) {
  const buf = Buffer.alloc(length);
  fs.readSync(fd, buf, 0, length, offset);
  return buf;
}

function parseFnt(fntBuf) {
  // Root entry at 0: subtable offset (u32), first file_id (u16), total_dirs (u16)
  const totalDirs = fntBuf.readUInt16LE(6);
  const dirs = new Map();
  for (let dirIndex = 0; dirIndex < totalDirs; dirIndex++) {
    const dirId = 0xF000 + dirIndex;
    const entryOff = dirIndex * 8;
    const subOff = fntBuf.readUInt32LE(entryOff);
    const firstFileId = fntBuf.readUInt16LE(entryOff + 4);
    const parentOrCount = fntBuf.readUInt16LE(entryOff + 6);
    dirs.set(dirId, { dirId, subOff, firstFileId, parentId: dirIndex === 0 ? null : parentOrCount, name: dirIndex === 0 ? '' : null, children: [], files: [] });
  }

  for (const [dirId, dir] of dirs.entries()) {
    let pos = dir.subOff;
    let nextFileId = dir.firstFileId;
    while (pos < fntBuf.length) {
      const typeLen = fntBuf[pos++];
      if (typeLen === 0) break;
      const isSubdir = (typeLen & 0x80) !== 0;
      const len = typeLen & 0x7F;
      const name = fntBuf.subarray(pos, pos + len).toString('ascii');
      pos += len;
      if (isSubdir) {
        const subDirId = fntBuf.readUInt16LE(pos);
        pos += 2;
        const child = dirs.get(subDirId);
        if (child) {
          child.name = name;
          dir.children.push(child);
        }
      } else {
        dir.files.push({ name, fileId: nextFileId++ });
      }
    }
  }

  const filePaths = new Map();
  function walk(dir, prefix) {
    const curPath = dir.name ? (prefix ? `${prefix}/${dir.name}` : dir.name) : prefix;
    for (const f of dir.files) {
      filePaths.set(f.fileId, curPath ? `${curPath}/${f.name}` : f.name);
    }
    for (const c of dir.children) {
      walk(c, curPath);
    }
  }
  walk(dirs.get(0xF000), '');
  return { totalDirs, filePaths };
}

const stat = fs.statSync(romPath);
const sha256 = computeSha256(romPath);
const fd = fs.openSync(romPath, 'r');
const hdr = readSlice(fd, 0, 0x1000);

const fntOff = hdr.readUInt32LE(0x40);
const fntSize = hdr.readUInt32LE(0x44);
const fatOff = hdr.readUInt32LE(0x48);
const fatSize = hdr.readUInt32LE(0x4C);
const ov9Off = hdr.readUInt32LE(0x50);
const ov9Size = hdr.readUInt32LE(0x54);
const ov7Off = hdr.readUInt32LE(0x58);
const ov7Size = hdr.readUInt32LE(0x5C);

const fntBuf = readSlice(fd, fntOff, fntSize);
const fatBuf = readSlice(fd, fatOff, fatSize);
const ov9Buf = readSlice(fd, ov9Off, ov9Size);

const { totalDirs, filePaths } = parseFnt(fntBuf);
const fatCount = fatSize / 8;

const overlays = [];
for (let i = 0; i < ov9Size / 32; i++) {
  const off = i * 32;
  const id = ov9Buf.readUInt32LE(off);
  const ramAddr = ov9Buf.readUInt32LE(off + 4);
  const ramSize = ov9Buf.readUInt32LE(off + 8);
  const bssSize = ov9Buf.readUInt32LE(off + 12);
  const sinitStart = ov9Buf.readUInt32LE(off + 16);
  const sinitEnd = ov9Buf.readUInt32LE(off + 20);
  const fileId = ov9Buf.readUInt32LE(off + 24);
  const flagsField = ov9Buf.readUInt32LE(off + 28);
  const compressedSize = flagsField & 0x00FFFFFF;
  const flags = (flagsField >>> 24) & 0xFF;
  const fStart = fatBuf.readUInt32LE(fileId * 8);
  const fEnd = fatBuf.readUInt32LE(fileId * 8 + 4);
  overlays.push({
    id,
    ramAddr: '0x' + ramAddr.toString(16).padStart(8, '0'),
    ramSize,
    bssSize,
    fileId,
    fileBytes: fEnd - fStart,
    compressed: (flags & 1) !== 0,
    compressedSize,
    flags
  });
}

const namedFiles = [];
for (const [fid, p] of filePaths.entries()) {
  const fStart = fatBuf.readUInt32LE(fid * 8);
  const fEnd = fatBuf.readUInt32LE(fid * 8 + 4);
  const magic = fEnd - fStart >= 4 ? readSlice(fd, fStart, 4).toString('ascii').replace(/[^\x20-\x7E]/g, '?') : '';
  namedFiles.push({ fileId: fid, path: p, offset: '0x' + fStart.toString(16), size: fEnd - fStart, magic });
}
namedFiles.sort((a, b) => a.path.localeCompare(b.path));

const summary = {
  romFile: path.basename(romPath),
  sizeBytes: stat.size,
  sha256,
  expectedSha256: 'dccaf33cf2cc2585b2a0d097adc0a919725f3e3d8682f2622fe48d2c2b7ab711',
  sha256Match: sha256 === 'dccaf33cf2cc2585b2a0d097adc0a919725f3e3d8682f2622fe48d2c2b7ab711',
  header: {
    gameTitle: hdr.subarray(0, 12).toString('ascii').replace(/\0/g, ''),
    gameCode: hdr.subarray(12, 16).toString('ascii'),
    makerCode: hdr.subarray(16, 18).toString('ascii'),
    unitCode: hdr[0x12],
    deviceCapacityByte: hdr[0x14],
    capacityMB: (128 << hdr[0x14]) / 1024,
    romVersion: hdr[0x1E],
    arm9: {
      romOffset: '0x' + hdr.readUInt32LE(0x20).toString(16),
      entryAddr: '0x' + hdr.readUInt32LE(0x24).toString(16),
      ramAddr: '0x' + hdr.readUInt32LE(0x28).toString(16),
      size: hdr.readUInt32LE(0x2C)
    },
    arm7: {
      romOffset: '0x' + hdr.readUInt32LE(0x30).toString(16),
      entryAddr: '0x' + hdr.readUInt32LE(0x34).toString(16),
      ramAddr: '0x' + hdr.readUInt32LE(0x38).toString(16),
      size: hdr.readUInt32LE(0x3C)
    },
    fnt: { offset: '0x' + fntOff.toString(16), size: fntSize, totalDirs },
    fat: { offset: '0x' + fatOff.toString(16), size: fatSize, fileCount: fatCount },
    arm9OverlayCount: overlays.length,
    arm7OverlayCount: ov7Size / 32,
    totalUsedRomSize: '0x' + hdr.readUInt32LE(0x80).toString(16)
  },
  namedFileCount: namedFiles.length,
  highIdOverlays: overlays.filter(o => o.id >= 300 || o.id === 0 || o.id === 16 || o.id === 21 || o.id === 36 || o.id === 93 || o.id === 167 || o.id >= overlays.length - 15),
  sampleNamedFiles: namedFiles.slice(0, 60),
  allOverlaysSummary: {
    minId: Math.min(...overlays.map(o => o.id)),
    maxId: Math.max(...overlays.map(o => o.id)),
    count: overlays.length
  }
};

fs.mkdirSync('artifacts', { recursive: true });
fs.writeFileSync('artifacts/rom-header-summary.json', JSON.stringify({ ...summary, overlays, namedFiles }, null, 2));
console.log(JSON.stringify(summary, null, 2));
fs.closeSync(fd);
