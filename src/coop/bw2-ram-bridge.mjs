import { decryptPartyPokemon, encryptPartyPokemon } from './bw2-pokemon-codec.mjs';

/**
 * Verified runtime memory offsets in Boundless Black 2 v1.0.8 (GameCode: IMWE, SHA-256: dccaf33c...).
 * Dynamically anchored via ARM9 Field/Player global pointer [0x02092290] + verified SaveData block at 0x0220f310.
 */
export const BW2_OFFSETS = {
  // Static ARM9 pointer to active Field/World state (0x02280a00 in overworld, 0 when torn down)
  GLOBAL_FIELD_PTR: 0x092290,
  FIELD_ZONE_ID_REL: 0x244,
  FIELD_WORLD_X_FX32_REL: 0x248,
  FIELD_WORLD_Y_FX32_REL: 0x24C,
  FIELD_WORLD_Z_FX32_REL: 0x250,

  // SaveBlock Player Position & Map State in MAIN_MEM (0x0220f310..)
  SAVE_ZONE_ID: 0x20F310,
  SAVE_TILE_X: 0x20F35C,
  SAVE_TILE_Z: 0x20F35E,
  SAVE_TILE_Y: 0x20F360,
  SAVE_DIR: 0x20F362,
  SAVE_WORLD_X_FX32: 0x20F364,
  SAVE_WORLD_Z_FX32: 0x20F368
};

export class Bw2RamBridge {
  constructor(placeNameLookup = null, speciesNameLookup = null) {
    this.placeNameLookup = placeNameLookup;
    this.speciesNameLookup = speciesNameLookup;
    this.cachedPartyOffset = null;
    this.prevWorldX = null;
    this.prevWorldZ = null;
    this.lastDir = 1; // 0=Up, 1=Down, 2=Left, 3=Right
    this.walkFrame = 0;
    this.walkTick = 0;
  }

  /**
   * Read local player's live overworld coordinates, sub-tile fx32 position, floor, direction, and battle state.
   */
  readOverworldState(ramBuf) {
    const fieldPtr = ramBuf.readUInt32LE(BW2_OFFSETS.GLOBAL_FIELD_PTR);
    const saveZoneId = ramBuf.readUInt16LE(BW2_OFFSETS.SAVE_ZONE_ID);
    const tileX = ramBuf.readUInt16LE(BW2_OFFSETS.SAVE_TILE_X);
    const tileZ = ramBuf.readUInt16LE(BW2_OFFSETS.SAVE_TILE_Z);
    const tileY = ramBuf.readInt16LE(BW2_OFFSETS.SAVE_TILE_Y);

    let worldX = ramBuf.readInt32LE(BW2_OFFSETS.SAVE_WORLD_X_FX32) / 65536.0;
    let worldZ = ramBuf.readInt32LE(BW2_OFFSETS.SAVE_WORLD_Z_FX32) / 65536.0;
    let zoneId = saveZoneId;
    let fieldLoaded = false;

    if (fieldPtr >= 0x021F0000 && fieldPtr < 0x023E0000) {
      const fOff = fieldPtr - 0x02000000;
      const fZone = ramBuf.readUInt16LE(fOff + BW2_OFFSETS.FIELD_ZONE_ID_REL);
      if (fZone > 0 && fZone < 1300) {
        zoneId = fZone;
        const fx = ramBuf.readInt32LE(fOff + BW2_OFFSETS.FIELD_WORLD_X_FX32_REL) / 65536.0;
        const fz = ramBuf.readInt32LE(fOff + BW2_OFFSETS.FIELD_WORLD_Z_FX32_REL) / 65536.0;
        if (Math.abs(fx - tileX) < 4 && Math.abs(fz - tileZ) < 4) {
          worldX = fx;
          worldZ = fz;
          fieldLoaded = true;
        }
      }
    }

    // Derive live movement & facing direction smoothly from worldX/worldZ deltas
    let moving = false;
    if (this.prevWorldX !== null && this.prevWorldZ !== null) {
      const dx = worldX - this.prevWorldX;
      const dz = worldZ - this.prevWorldZ;
      if (Math.abs(dx) > 0.005 || Math.abs(dz) > 0.005) {
        moving = Math.abs(dx) < 3 && Math.abs(dz) < 3; // ignore map-warp jumps
        if (moving) {
          if (Math.abs(dx) >= Math.abs(dz)) {
            this.lastDir = dx > 0 ? 3 : 2;
          } else {
            this.lastDir = dz > 0 ? 1 : 0;
          }
          this.walkTick = (this.walkTick + 1) % 16;
          this.walkFrame = [0, 1, 0, 2][Math.floor(this.walkTick / 4)];
        }
      }
    }
    if (!moving) {
      this.walkFrame = 0;
    }
    this.prevWorldX = worldX;
    this.prevWorldZ = worldZ;

    // Detect if battle overlay (Overlay 36 @ 0x0217f600 or field torn down while game active) is running
    const inOverworld = zoneId > 0 && zoneId < 1300 && (tileX !== 0 || tileZ !== 0);
    const inBattle = inOverworld && !fieldLoaded && fieldPtr === 0;

    return {
      valid: inOverworld,
      zoneId,
      placeName: this.placeNameLookup ? (this.placeNameLookup(zoneId) || `Zone ${zoneId}`) : `Zone ${zoneId}`,
      x: tileX,
      z: tileZ,
      y: tileY,
      worldX: Number(worldX.toFixed(3)),
      worldZ: Number(worldZ.toFixed(3)),
      dir: this.lastDir,
      moving,
      walkFrame: this.walkFrame,
      inBattle
    };
  }

  /**
   * Locate & read the player's live SaveBlock PokeParty (count u32 + 6 * 220B PartyPokemon).
   */
  locatePartyOffset(ramBuf) {
    if (this.cachedPartyOffset !== null) {
      const cnt = ramBuf.readUInt32LE(this.cachedPartyOffset + 4);
      if (cnt >= 1 && cnt <= 6) {
        const first = decryptPartyPokemon(ramBuf.subarray(this.cachedPartyOffset + 8, this.cachedPartyOffset + 228));
        if (first?.valid) return this.cachedPartyOffset;
      }
    }
    // Fast-path check at verified Boundless Black 2 (IMWE) SaveBlock PokeParty offset 0x2534B4!
    for (const fastOff of [0x2534B4, 0x2234B4]) {
      if (ramBuf.readUInt32LE(fastOff) === 6) {
        const cnt = ramBuf.readUInt32LE(fastOff + 4);
        if (cnt >= 1 && cnt <= 6) {
          const mon = decryptPartyPokemon(ramBuf.subarray(fastOff + 8, fastOff + 228));
          if (mon?.valid && mon.level >= 1 && mon.level <= 100) {
            this.cachedPartyOffset = fastOff;
            return fastOff;
          }
        }
      }
    }
    // Fallback scan across SaveData region 0x20C000..0x280000 for PokeParty header: [u32 maxCap=6, u32 curCount=1..6, 220B PartyPokemon]
    for (let off = 0x20C000; off < 0x280000; off += 4) {
      if (ramBuf.readUInt32LE(off) === 6) {
        const cnt = ramBuf.readUInt32LE(off + 4);
        if (cnt >= 1 && cnt <= 6) {
          const mon = decryptPartyPokemon(ramBuf.subarray(off + 8, off + 228));
          if (mon?.valid && mon.level >= 1 && mon.level <= 100) {
            this.cachedPartyOffset = off;
            return off;
          }
        }
      }
    }
    return null;
  }

  readLiveParty(ramBuf) {
    const base = this.locatePartyOffset(ramBuf);
    if (base === null) return [];
    const count = ramBuf.readUInt32LE(base + 4);
    const party = [];
    for (let slot = 0; slot < count; slot++) {
      const mOff = base + 8 + slot * 220;
      const mon = decryptPartyPokemon(ramBuf.subarray(mOff, mOff + 220));
      if (mon && mon.valid) {
        party.push({
          slot,
          pid: mon.pid,
          species: mon.species,
          speciesName: this.speciesNameLookup ? (this.speciesNameLookup(mon.species) || `#${mon.species}`) : `#${mon.species}`,
          nickname: mon.nickname,
          form: mon.form,
          level: mon.level,
          hp: mon.hp,
          maxHp: mon.maxHp,
          heldItem: mon.heldItem,
          moves: mon.moves,
          pp: mon.pp,
          isEgg: mon.isEgg,
          rawEncryptedBase64: mon.rawEncrypted.toString('base64')
        });
      }
    }
    return party;
  }

  /**
   * Append a newly captured wild PartyPokemon (220B) into local player's live RAM party if < 6 slots.
   */
  appendCapturedPokemonToLiveParty(ramBuf, rawEncryptedBase64) {
    const base = this.locatePartyOffset(ramBuf);
    if (base === null) return { addedTo: null, reason: 'PARTY_NOT_FOUND' };
    const count = ramBuf.readUInt32LE(base + 4);
    const monBuf = Buffer.from(rawEncryptedBase64, 'base64');
    if (monBuf.length < 220) return { addedTo: null, reason: 'INVALID_MON_STRUCT' };
    if (count < 6) {
      const dstOff = base + 8 + count * 220;
      monBuf.subarray(0, 220).copy(ramBuf, dstOff);
      ramBuf.writeUInt32LE(count + 1, base + 4);
      return { addedTo: 'PARTY', slot: count };
    }
    return { addedTo: 'PC_BOX_QUEUED', slot: null };
  }
}
