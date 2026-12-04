import crypto from 'node:crypto';

const BPS_MAGIC = 'BPS1';

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

export function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function encodeVarInt(out, n) {
  let data = BigInt(n);
  while (true) {
    const x = Number(data & 0x7Fn);
    data >>= 7n;
    if (data === 0n) {
      out.push(0x80 | x);
      break;
    }
    out.push(x);
    data -= 1n;
  }
}

function decodeVarInt(buf, state) {
  let data = 0n;
  let shift = 1n;
  while (true) {
    if (state.pos >= buf.length) throw new Error('BPS truncated varint');
    const x = BigInt(buf[state.pos++]);
    data += (x & 0x7Fn) * shift;
    if (x & 0x80n) break;
    shift <<= 7n;
    data += shift;
  }
  return Number(data);
}

/**
 * Create a standard BPS1 patch for same-size or modified NDS ROMs using linear SourceRead + TargetRead hunks.
 * Fasteven on 512 MiB buffers!
 */
export function createLinearBpsPatch(sourceBuf, targetBuf, metadataJson = '') {
  const chunks = [];
  for (let i = 0; i < 4; i++) chunks.push(BPS_MAGIC.charCodeAt(i));
  encodeVarInt(chunks, sourceBuf.length);
  encodeVarInt(chunks, targetBuf.length);

  const metaBytes = Buffer.from(metadataJson, 'utf8');
  encodeVarInt(chunks, metaBytes.length);
  for (let i = 0; i < metaBytes.length; i++) chunks.push(metaBytes[i]);

  const bodyParts = [Buffer.from(chunks)];
  let pos = 0;
  const minLen = Math.min(sourceBuf.length, targetBuf.length);

  while (pos < targetBuf.length) {
    // Check matching run (SourceRead = action 0)
    let sameEnd = pos;
    while (sameEnd < minLen && sourceBuf[sameEnd] === targetBuf[sameEnd]) {
      sameEnd++;
    }
    if (sameEnd - pos >= 4 || (sameEnd === targetBuf.length && sameEnd > pos)) {
      const len = sameEnd - pos;
      const hdr = [];
      encodeVarInt(hdr, ((len - 1) * 4) + 0); // SourceRead
      bodyParts.push(Buffer.from(hdr));
      pos = sameEnd;
      continue;
    }

    // Diff run (TargetRead = action 1) until at least 8 consecutive matching bytes
    let diffEnd = pos;
    while (diffEnd < targetBuf.length) {
      if (diffEnd + 8 <= minLen) {
        let match8 = true;
        for (let k = 0; k < 8; k++) {
          if (sourceBuf[diffEnd + k] !== targetBuf[diffEnd + k]) {
            match8 = false;
            break;
          }
        }
        if (match8) break;
      }
      diffEnd++;
    }
    const len = diffEnd - pos;
    const hdr = [];
    encodeVarInt(hdr, ((len - 1) * 4) + 1); // TargetRead
    bodyParts.push(Buffer.from(hdr));
    bodyParts.push(targetBuf.subarray(pos, diffEnd));
    pos = diffEnd;
  }

  const withoutFooter = Buffer.concat(bodyParts);
  const footer = Buffer.alloc(12);
  footer.writeUInt32LE(crc32(sourceBuf), 0);
  footer.writeUInt32LE(crc32(targetBuf), 4);
  const prePatchCrc = Buffer.concat([withoutFooter, footer.subarray(0, 8)]);
  footer.writeUInt32LE(crc32(prePatchCrc), 8);

  return Buffer.concat([withoutFooter, footer]);
}

/**
 * Apply a BPS1 patch with strict CRC32 + optional SHA-256 verification.
 */
export function applyBpsPatch(sourceBuf, patchBuf, expectedSourceSha256 = null) {
  if (patchBuf.length < 19 || patchBuf.subarray(0, 4).toString('ascii') !== BPS_MAGIC) {
    throw new Error('INVALID_BPS_HEADER');
  }

  if (expectedSourceSha256) {
    const actualSha = sha256Hex(sourceBuf);
    if (actualSha !== expectedSourceSha256.toLowerCase()) {
      throw new Error(`SOURCE_SHA256_MISMATCH: expected ${expectedSourceSha256}, got ${actualSha}`);
    }
  }

  const expectedPatchCrc = patchBuf.readUInt32LE(patchBuf.length - 4);
  const actualPatchCrc = crc32(patchBuf.subarray(0, patchBuf.length - 4));
  if (actualPatchCrc !== expectedPatchCrc) {
    throw new Error('BPS_PATCH_CRC_MISMATCH');
  }

  const expectedSourceCrc = patchBuf.readUInt32LE(patchBuf.length - 12);
  const expectedTargetCrc = patchBuf.readUInt32LE(patchBuf.length - 8);
  const actualSourceCrc = crc32(sourceBuf);
  if (actualSourceCrc !== expectedSourceCrc) {
    throw new Error(`BPS_SOURCE_CRC_MISMATCH: expected 0x${expectedSourceCrc.toString(16)}, got 0x${actualSourceCrc.toString(16)}`);
  }

  const state = { pos: 4 };
  const sourceSize = decodeVarInt(patchBuf, state);
  const targetSize = decodeVarInt(patchBuf, state);
  if (sourceSize !== sourceBuf.length) {
    throw new Error(`BPS_SOURCE_SIZE_MISMATCH: expected ${sourceSize}, got ${sourceBuf.length}`);
  }

  const metaLen = decodeVarInt(patchBuf, state);
  const metadata = patchBuf.subarray(state.pos, state.pos + metaLen).toString('utf8');
  state.pos += metaLen;

  const target = Buffer.alloc(targetSize);
  let outputOffset = 0;
  let sourceRelOffset = 0;
  let targetRelOffset = 0;
  const endActions = patchBuf.length - 12;

  while (state.pos < endActions) {
    const data = decodeVarInt(patchBuf, state);
    const command = data & 3;
    const length = (data >> 2) + 1;

    if (command === 0) {
      // SourceRead
      sourceBuf.copy(target, outputOffset, outputOffset, outputOffset + length);
      outputOffset += length;
    } else if (command === 1) {
      // TargetRead
      patchBuf.copy(target, outputOffset, state.pos, state.pos + length);
      state.pos += length;
      outputOffset += length;
    } else if (command === 2) {
      // SourceCopy
      const offData = decodeVarInt(patchBuf, state);
      sourceRelOffset += (offData & 1 ? -1 : 1) * (offData >> 1);
      sourceBuf.copy(target, outputOffset, sourceRelOffset, sourceRelOffset + length);
      sourceRelOffset += length;
      outputOffset += length;
    } else {
      // TargetCopy
      const offData = decodeVarInt(patchBuf, state);
      targetRelOffset += (offData & 1 ? -1 : 1) * (offData >> 1);
      for (let i = 0; i < length; i++) {
        target[outputOffset++] = target[targetRelOffset++];
      }
    }
  }

  const actualTargetCrc = crc32(target);
  if (actualTargetCrc !== expectedTargetCrc) {
    throw new Error('BPS_TARGET_CRC_MISMATCH');
  }

  return { target, metadata };
}
