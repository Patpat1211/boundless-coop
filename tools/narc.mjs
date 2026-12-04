import fs from 'node:fs';

export function openRom(romPath) {
  const fd = fs.openSync(romPath, 'r');
  const hdr = Buffer.alloc(0x200);
  fs.readSync(fd, hdr, 0, 0x200, 0);

  const fntOff = hdr.readUInt32LE(0x40);
  const fntSize = hdr.readUInt32LE(0x44);
  const fatOff = hdr.readUInt32LE(0x48);
  const fatSize = hdr.readUInt32LE(0x4C);

  const fntBuf = Buffer.alloc(fntSize);
  fs.readSync(fd, fntBuf, 0, fntSize, fntOff);
  const fatBuf = Buffer.alloc(fatSize);
  fs.readSync(fd, fatBuf, 0, fatSize, fatOff);

  const totalDirs = fntBuf.readUInt16LE(6);
  const dirs = new Map();
  for (let i = 0; i < totalDirs; i++) {
    const dirId = 0xF000 + i;
    const off = i * 8;
    dirs.set(dirId, {
      dirId,
      subOff: fntBuf.readUInt32LE(off),
      firstFileId: fntBuf.readUInt16LE(off + 4),
      parentId: i === 0 ? null : fntBuf.readUInt16LE(off + 6),
      name: i === 0 ? '' : null,
      children: [],
      files: []
    });
  }

  for (const dir of dirs.values()) {
    let pos = dir.subOff;
    let fid = dir.firstFileId;
    while (pos < fntBuf.length) {
      const tl = fntBuf[pos++];
      if (tl === 0) break;
      const isDir = (tl & 0x80) !== 0;
      const len = tl & 0x7F;
      const name = fntBuf.subarray(pos, pos + len).toString('ascii');
      pos += len;
      if (isDir) {
        const subId = fntBuf.readUInt16LE(pos);
        pos += 2;
        const child = dirs.get(subId);
        if (child) {
          child.name = name;
          dir.children.push(child);
        }
      } else {
        dir.files.push({ name, fileId: fid++ });
      }
    }
  }

  const pathToFileId = new Map();
  function walk(dir, prefix) {
    const cur = dir.name ? (prefix ? `${prefix}/${dir.name}` : dir.name) : prefix;
    for (const f of dir.files) {
      pathToFileId.set(cur ? `${cur}/${f.name}` : f.name, f.fileId);
    }
    for (const c of dir.children) walk(c, cur);
  }
  walk(dirs.get(0xF000), '');

  function readFileById(fileId) {
    const start = fatBuf.readUInt32LE(fileId * 8);
    const end = fatBuf.readUInt32LE(fileId * 8 + 4);
    const buf = Buffer.alloc(end - start);
    fs.readSync(fd, buf, 0, end - start, start);
    return buf;
  }

  function readFileByPath(relPath) {
    const fid = pathToFileId.get(relPath);
    if (fid === undefined) throw new Error(`ROM file not found: ${relPath}`);
    return readFileById(fid);
  }

  function close() {
    fs.closeSync(fd);
  }

  return { fd, hdr, fatBuf, fntBuf, pathToFileId, readFileById, readFileByPath, close };
}

export function parseNarc(buf) {
  const magic = buf.subarray(0, 4).toString('ascii');
  if (magic !== 'NARC') throw new Error(`Invalid NARC magic: ${magic}`);
  const btafOff = 0x10;
  if (buf.subarray(btafOff, btafOff + 4).toString('ascii') !== 'BTAF') {
    throw new Error('Missing BTAF chunk');
  }
  const btafSize = buf.readUInt32LE(btafOff + 4);
  const fileCount = buf.readUInt32LE(btafOff + 8);
  const btnfOff = btafOff + btafSize;
  const btnfSize = buf.readUInt32LE(btnfOff + 4);
  const gmifOff = btnfOff + btnfSize;
  if (buf.subarray(gmifOff, gmifOff + 4).toString('ascii') !== 'GMIF') {
    throw new Error('Missing GMIF chunk');
  }
  const dataBase = gmifOff + 8;
  const files = new Array(fileCount);
  for (let i = 0; i < fileCount; i++) {
    const start = buf.readUInt32LE(btafOff + 12 + i * 8);
    const end = buf.readUInt32LE(btafOff + 12 + i * 8 + 4);
    files[i] = buf.subarray(dataBase + start, dataBase + end);
  }
  return files;
}

function formatCodePoints(codePoints) {
  let out = '';
  for (let j = 0; j < codePoints.length; j++) {
    const c = codePoints[j];
    if (c === 0xFFFF) break;
    if (c === 0xFFFE) {
      out += '\n';
    } else if (c === 0xF000) {
      const varType = codePoints[j + 1] ?? 0;
      const argCount = codePoints[j + 2] ?? 0;
      out += `{VAR:${varType.toString(16)}}`;
      j += 2 + argCount;
    } else {
      out += String.fromCharCode(c);
    }
  }
  return out;
}

export function decodeGen5TextBank(buf, sectionIndex = 0) {
  if (buf.length < 16) return [];
  const numSections = buf.readUInt16LE(0);
  const numEntries = buf.readUInt16LE(2);
  if (numSections === 0 || numEntries === 0) return [];
  const secIdx = Math.min(sectionIndex, numSections - 1);
  const secOff = buf.readUInt32LE(12 + secIdx * 4);
  const strings = new Array(numEntries);

  for (let i = 0; i < numEntries; i++) {
    const recOff = secOff + 4 + i * 8;
    if (recOff + 8 > buf.length) {
      strings[i] = '';
      continue;
    }
    const strRelOff = buf.readUInt32LE(recOff);
    const charCount = buf.readUInt16LE(recOff + 4);
    const strOff = secOff + strRelOff;
    if (charCount === 0 || strOff + charCount * 2 > buf.length) {
      strings[i] = '';
      continue;
    }

    let key = (0x7C89 + i * 0x2983) & 0xFFFF;
    const raw = new Array(charCount);
    for (let j = 0; j < charCount; j++) {
      raw[j] = (buf.readUInt16LE(strOff + j * 2) ^ key) & 0xFFFF;
      key = ((key << 3) | (key >>> 13)) & 0xFFFF;
    }

    if (raw[0] === 0xF100) {
      // 9-bit packed character stream
      const unpacked = [];
      let container = 0;
      let bitCount = 0;
      for (let j = 1; j < raw.length; j++) {
        container |= (raw[j] & 0xFFFF) << bitCount;
        bitCount += 16;
        while (bitCount >= 9) {
          const c9 = container & 0x1FF;
          container >>>= 9;
          bitCount -= 9;
          if (c9 === 0x1FF) {
            j = raw.length;
            break;
          }
          unpacked.push(c9);
        }
      }
      strings[i] = formatCodePoints(unpacked);
    } else {
      strings[i] = formatCodePoints(raw);
    }
  }
  return strings;
}
