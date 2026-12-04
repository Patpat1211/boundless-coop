import crypto from 'node:crypto';

const DSV_COOKIE = '|-DESMUME SAVE-|';
const DSV_SNIP_PREFIX = '|<--Snip above here to create a raw sav by excluding this DeSmuME savedata footer:';
const DSV_FOOTER_LEN = 122;
const BW2_RAW_SAVE_LEN = 524288; // 512 KiB standard Gen 5 save size

/**
 * Inspect whether a buffer is a DeSmuME/Delta .dsv or a raw .sav,
 * and return normalized raw .sav (512 KiB or 1 MiB) and .dsv buffers.
 */
export function detectSaveFormat(buf) {
  if (buf.length >= DSV_FOOTER_LEN) {
    const tail = buf.subarray(buf.length - 16).toString('ascii');
    if (tail === DSV_COOKIE) {
      const rawLen = buf.length - DSV_FOOTER_LEN;
      return {
        format: 'dsv',
        rawBytes: rawLen,
        totalBytes: buf.length,
        raw: buf.subarray(0, rawLen)
      };
    }
  }
  return {
    format: 'sav',
    rawBytes: buf.length,
    totalBytes: buf.length,
    raw: buf
  };
}

export function dsvToSav(buf, trimTo512KiB = true) {
  const info = detectSaveFormat(buf);
  let raw = Buffer.from(info.raw);
  if (trimTo512KiB && raw.length > BW2_RAW_SAVE_LEN) {
    // Check if second 512 KiB is all 0xFF (unwritten flash padding)
    const upper = raw.subarray(BW2_RAW_SAVE_LEN);
    let allFF = true;
    for (let i = 0; i < upper.length; i++) {
      if (upper[i] !== 0xFF && upper[i] !== 0x00) {
        allFF = false;
        break;
      }
    }
    if (allFF) raw = raw.subarray(0, BW2_RAW_SAVE_LEN);
  }
  return raw;
}

export function savToDsv(buf, targetRawSize = null) {
  const info = detectSaveFormat(buf);
  if (info.format === 'dsv' && (!targetRawSize || info.rawBytes === targetRawSize)) {
    return Buffer.from(buf);
  }
  const rawSize = targetRawSize || (info.raw.length <= BW2_RAW_SAVE_LEN ? BW2_RAW_SAVE_LEN : 1048576);
  const raw = Buffer.alloc(rawSize, 0xFF);
  info.raw.copy(raw, 0, 0, Math.min(info.raw.length, rawSize));

  const footer = Buffer.alloc(DSV_FOOTER_LEN, 0);
  footer.write(DSV_SNIP_PREFIX, 0, 'ascii');
  // Exact DeSmuME / Delta 24-byte metadata block at offset 82..105:
  // [size, padSize, memType (6=512KB, 7=1MB), addrSize=3, memSize, version=0]
  const memType = rawSize <= BW2_RAW_SAVE_LEN ? 6 : 7;
  footer.writeUInt32LE(rawSize, 82);
  footer.writeUInt32LE(rawSize, 86);
  footer.writeUInt32LE(memType, 90);
  footer.writeUInt32LE(3, 94);
  footer.writeUInt32LE(rawSize, 98);
  footer.writeUInt32LE(0, 102);
  footer.write(DSV_COOKIE, 106, 'ascii');

  return Buffer.concat([raw, footer]);
}

/**
 * CRC-16-CCITT (0xFFFF init, poly 0x1021) used by Gen 5 BW2 save blocks.
 */
export function crc16Ccitt(buf) {
  let crc = 0xFFFF;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] << 8;
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xFFFF) : ((crc << 1) & 0xFFFF);
    }
  }
  return crc;
}

/**
 * Compute SHA-256 fingerprint of raw save content (ignoring .dsv footer differences).
 */
export function saveRawSha256(buf) {
  const raw = dsvToSav(buf, true);
  return crypto.createHash('sha256').update(raw).digest('hex');
}
