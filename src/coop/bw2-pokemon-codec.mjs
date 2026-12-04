// Gen 5 / Boundless Black 2 (White2Upgrade) 136-byte BoxPokemon & 220-byte PartyPokemon codec.
// Preserves raw binary structs bit-for-bit when transferring into BattleParty or PC/Party storage,
// while decoding Species, Level, HP, Moves, PP, Item, Egg flag, and Form for Co-op validation & UI.

const BLOCK_PERMUTATIONS = [
  // [posOfA, posOfB, posOfC, posOfD] in shuffled array, indexed by ((pid >>> 13) & 0x1F) % 24
  [0, 1, 2, 3], [0, 1, 3, 2], [0, 2, 1, 3], [0, 3, 1, 2], [0, 2, 3, 1], [0, 3, 2, 1],
  [1, 0, 2, 3], [1, 0, 3, 2], [2, 0, 1, 3], [3, 0, 1, 2], [2, 0, 3, 1], [3, 0, 2, 1],
  [1, 2, 0, 3], [1, 3, 0, 2], [2, 1, 0, 3], [3, 1, 0, 2], [2, 3, 0, 1], [3, 2, 0, 1],
  [1, 2, 3, 0], [1, 3, 2, 0], [2, 1, 3, 0], [3, 1, 2, 0], [2, 3, 1, 0], [3, 2, 1, 0]
];

function lcrngNext(seed) {
  return (Math.imul(seed >>> 0, 0x41C64E6D) + 0x6073) >>> 0;
}

export function computeBoxChecksum(unshuffled128) {
  let sum = 0;
  for (let i = 0; i < 128; i += 2) {
    sum = (sum + unshuffled128.readUInt16LE(i)) & 0xFFFF;
  }
  return sum;
}

export function decryptPartyPokemon(encBuf) {
  if (!encBuf || encBuf.length < 136) return null;
  const buf = Buffer.from(encBuf.subarray(0, Math.min(encBuf.length, 220)));
  const pid = buf.readUInt32LE(0);
  const checksum = buf.readUInt16LE(6);

  // Decrypt 128-byte box data using checksum seed
  let seed = checksum;
  const decShuffled = Buffer.alloc(128);
  for (let i = 0; i < 128; i += 2) {
    seed = lcrngNext(seed);
    const word = buf.readUInt16LE(8 + i) ^ (seed >>> 16);
    decShuffled.writeUInt16LE(word & 0xFFFF, i);
  }

  // Unshuffle blocks into A, B, C, D order
  const shift = ((pid >>> 13) & 0x1F) % 24;
  const perm = BLOCK_PERMUTATIONS[shift];
  const unshuffled = Buffer.alloc(128);
  // perm[logicalBlock] = index in shuffled? In Gen 5:
  // Order table maps shift -> order of blocks in shuffled data (e.g., shift=1 -> ABDC: shuffled[0]=A, [1]=B, [2]=D, [3]=C)
  const ORDER_STRINGS = [
    'ABCD', 'ABDC', 'ACBD', 'ACDB', 'ADBC', 'ADCB',
    'BACD', 'BADC', 'BCAD', 'BCDA', 'BDAC', 'BDCA',
    'CABD', 'CADB', 'CBAD', 'CBDA', 'CDAB', 'CDBA',
    'DABC', 'DACB', 'DBAC', 'DBCA', 'DCAB', 'DCBA'
  ];
  const order = ORDER_STRINGS[shift];
  for (let sIdx = 0; sIdx < 4; sIdx++) {
    const logicalIdx = order.charCodeAt(sIdx) - 65; // 0=A, 1=B, 2=C, 3=D
    decShuffled.copy(unshuffled, logicalIdx * 32, sIdx * 32, (sIdx + 1) * 32);
  }

  const calcSum = computeBoxChecksum(unshuffled);
  const checksumValid = calcSum === checksum;

  // Decrypt 84-byte battle stats if present (220-byte PartyPokemon)
  let battleStats = null;
  if (buf.length >= 220) {
    battleStats = Buffer.alloc(84);
    let pSeed = pid;
    for (let i = 0; i < 84; i += 2) {
      pSeed = lcrngNext(pSeed);
      const w = buf.readUInt16LE(136 + i) ^ (pSeed >>> 16);
      battleStats.writeUInt16LE(w & 0xFFFF, i);
    }
  }

  // Extract fields from Block A (0..31) & Block B (32..63) & Block C (64..95)
  const species = unshuffled.readUInt16LE(0);
  const heldItem = unshuffled.readUInt16LE(2);
  const otId = unshuffled.readUInt32LE(4);
  const exp = unshuffled.readUInt32LE(8);
  const friendship = unshuffled[12];
  const ability = unshuffled[13];

  const moves = [
    unshuffled.readUInt16LE(32),
    unshuffled.readUInt16LE(34),
    unshuffled.readUInt16LE(36),
    unshuffled.readUInt16LE(38)
  ];
  const pp = [unshuffled[40], unshuffled[41], unshuffled[42], unshuffled[43]];
  const ivFlags = unshuffled.readUInt32LE(48);
  const isEgg = ((ivFlags >>> 30) & 1) !== 0;
  const form = unshuffled[56] >>> 3;

  // Decode nickname in Block C (offset 64, up to 11 u16 chars)
  let nickname = '';
  for (let c = 0; c < 11; c++) {
    const ch = unshuffled.readUInt16LE(64 + c * 2);
    if (ch === 0xFFFF || ch === 0) break;
    nickname += String.fromCharCode(ch);
  }

  const level = battleStats ? battleStats[4] : 1;
  const status = battleStats ? battleStats.readUInt32LE(0) : 0;
  const hp = battleStats ? battleStats.readUInt16LE(6) : 1;
  const maxHp = battleStats ? battleStats.readUInt16LE(8) : 1;

  return {
    valid: checksumValid && species > 0 && species <= 2048,
    checksumValid,
    pid,
    species,
    form,
    heldItem,
    otId,
    exp,
    friendship,
    ability,
    moves,
    pp,
    isEgg,
    nickname,
    level,
    status,
    hp,
    maxHp,
    unshuffled128: unshuffled,
    battleStats84: battleStats,
    rawEncrypted: Buffer.from(encBuf)
  };
}

export function encryptPartyPokemon(pid, unshuffled128, battleStats84 = null, sanityFlags = 0) {
  const checksum = computeBoxChecksum(unshuffled128);
  const shift = ((pid >>> 13) & 0x1F) % 24;
  const ORDER_STRINGS = [
    'ABCD', 'ABDC', 'ACBD', 'ACDB', 'ADBC', 'ADCB',
    'BACD', 'BADC', 'BCAD', 'BCDA', 'BDAC', 'BDCA',
    'CABD', 'CADB', 'CBAD', 'CBDA', 'CDAB', 'CDBA',
    'DABC', 'DACB', 'DBAC', 'DBCA', 'DCAB', 'DCBA'
  ];
  const order = ORDER_STRINGS[shift];
  const shuffled = Buffer.alloc(128);
  for (let sIdx = 0; sIdx < 4; sIdx++) {
    const logicalIdx = order.charCodeAt(sIdx) - 65;
    unshuffled128.copy(shuffled, sIdx * 32, logicalIdx * 32, (logicalIdx + 1) * 32);
  }

  const out = Buffer.alloc(battleStats84 ? 220 : 136);
  out.writeUInt32LE(pid >>> 0, 0);
  out.writeUInt16LE(sanityFlags & 0xFFFF, 4);
  out.writeUInt16LE(checksum, 6);

  let seed = checksum;
  for (let i = 0; i < 128; i += 2) {
    seed = lcrngNext(seed);
    const enc = (shuffled.readUInt16LE(i) ^ (seed >>> 16)) & 0xFFFF;
    out.writeUInt16LE(enc, 8 + i);
  }

  if (battleStats84) {
    let pSeed = pid >>> 0;
    for (let i = 0; i < 84; i += 2) {
      pSeed = lcrngNext(pSeed);
      const enc = (battleStats84.readUInt16LE(i) ^ (pSeed >>> 16)) & 0xFFFF;
      out.writeUInt16LE(enc, 136 + i);
    }
  }
  return out;
}
