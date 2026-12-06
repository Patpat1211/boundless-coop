/**
 * Boundless Black 2 Co-op v2.5.0 — Radical Red In-Game Difficulty EV/Nature Engine & Badge Level Cap
 *
 * Reads live in-game Key System Difficulty (Easy / Normal / Challenge) & Badge Count from BW2 RAM:
 *  - Easy Mode:      Level Cap OFF, 0 enemy EVs (relaxed Co-op).
 *  - Normal Mode:    Level Cap ON (next Gym Ace), progressive 5-stage competitive EVs + Natures.
 *  - Challenge Mode: Level Cap ON (Challenge Ace), Radical Red Hardcore EVs (up to 510 Max),
 *                    31 IVs (or 0 Spe IV for Trick Room), and optimal competitive Natures!
 *
 * Runs deterministically on `BtlSetup` `party1Off` BEFORE Host snapshots battle state to Guest,
 * guaranteeing 100% bit-for-bit identical battle math across 2–3 devices!
 */

export const LEVEL_CAP_NORMAL    = [14, 20, 27, 33, 37, 44, 53, 57, 74];
export const LEVEL_CAP_CHALLENGE = [15, 21, 29, 35, 39, 46, 55, 60, 76];

// Move IDs that indicate Trick Room archetype (433 = Trick Room)
const MOVE_TRICK_ROOM = 433;

// Gen 5 Natures (0..24): row = +10% stat, col = -10% stat (0=Atk, 1=Def, 2=Spe, 3=SpA, 4=SpD)
// 3 = Adamant (+Atk -SpA), 13 = Jolly (+Spe -SpA), 15 = Modest (+SpA -Atk), 10 = Timid (+Spe -Atk)
// 5 = Bold (+Def -Atk), 8 = Impish (+Def -SpA), 20 = Calm (+SpD -Atk), 23 = Careful (+SpD -SpA)
// 2 = Brave (+Atk -Spe), 17 = Quiet (+SpA -Spe), 7 = Relaxed (+Def -Spe), 22 = Sassy (+SpD -Spe)
const NATURE = {
  BRAVE: 2, ADAMANT: 3, BOLD: 5, RELAXED: 7, IMPISH: 8,
  TIMID: 10, JOLLY: 13, MODEST: 15, QUIET: 17, CALM: 20, SASSY: 22, CAREFUL: 23
};

let speciesStatsTable = null;
let loadPromise = null;

export async function loadSpeciesStatsTable(url = '/species-stats.json') {
  if (speciesStatsTable) return speciesStatsTable;
  if (!loadPromise) {
    loadPromise = fetch(url)
      .then(r => (r.ok ? r.json() : null))
      .then(data => { if (Array.isArray(data)) speciesStatsTable = data; return speciesStatsTable; })
      .catch(() => null);
  }
  return loadPromise;
}

export function setSpeciesStatsTable(data) {
  if (Array.isArray(data)) speciesStatsTable = data;
}

/**
 * Exact Gen 5 Experience-for-Level formula for all 6 Growth Rates (0..5).
 */
export function calcExpForLevel(growthRate, n) {
  if (n <= 1) return 0;
  if (n > 100) n = 100;
  const n3 = n * n * n;
  switch (growthRate) {
    case 0: // Medium Fast
      return n3;
    case 1: // Erratic
      if (n < 50) return Math.floor((n3 * (100 - n)) / 50);
      if (n < 68) return Math.floor((n3 * (150 - n)) / 100);
      if (n < 98) return Math.floor((n3 * Math.floor((1911 - 10 * n) / 3)) / 500);
      return Math.floor((n3 * (160 - n)) / 100);
    case 2: // Fluctuating
      if (n < 15) return Math.floor(n3 * ((Math.floor((n + 1) / 3) + 24) / 50));
      if (n < 36) return Math.floor(n3 * ((n + 14) / 50));
      return Math.floor(n3 * ((Math.floor(n / 2) + 32) / 50));
    case 3: // Medium Slow
      return Math.max(0, Math.floor((6 / 5) * n3 - 15 * n * n + 100 * n - 140));
    case 4: // Fast
      return Math.floor((4 * n3) / 5);
    case 5: // Slow
      return Math.floor((5 * n3) / 4);
    default:
      return n3;
  }
}

/**
 * Exact Gen 5 Stat formula: returns [maxHp, atk, def, spe, spa, spd].
 */
export function calcGen5Stats(base, level, ivs, evs, nature) {
  const lv = Math.max(1, Math.min(100, level));
  // Shedinja (baseHP === 1) always has 1 Max HP
  const maxHp = base[0] === 1
    ? 1
    : Math.floor(((2 * base[0] + ivs[0] + Math.floor(evs[0] / 4)) * lv) / 100) + lv + 10;

  // Nature stat indices: 0=Atk, 1=Def, 2=Spe, 3=SpA, 4=SpD (matches base[1..5]!)
  const incStat = Math.floor(nature / 5);
  const decStat = nature % 5;

  const out = [maxHp];
  for (let i = 0; i < 5; i++) {
    let val = Math.floor(((2 * base[i + 1] + ivs[i + 1] + Math.floor(evs[i + 1] / 4)) * lv) / 100) + 5;
    if (incStat !== decStat) {
      if (i === incStat) val = Math.floor((val * 110) / 100);
      else if (i === decStat) val = Math.floor((val * 90) / 100);
    }
    out.push(Math.max(1, val));
  }
  return out;
}

/**
 * Computes active Radical Red Level Cap from in-game Badges, Key System Difficulty, and Zone.
 */
export function getActiveLevelCap(badges, difficulty, zoneId = 0, enabled = true) {
  if (!enabled || difficulty === 'Easy') return null;
  const b = Math.max(0, Math.min(8, badges | 0));
  // Post-game Johto zones (zoneId >= 600) after 8 Unova Badges unlock cap to Lv 100
  if (b >= 8 && zoneId >= 600) return 100;
  return difficulty === 'Challenge' ? LEVEL_CAP_CHALLENGE[b] : LEVEL_CAP_NORMAL[b];
}

/**
 * Soft/Hard Radical Red Level Cap enforcement on the player's live SaveParty in RAM.
 * - Keeps EXP cleanly at cap threshold once a Pokémon reaches `cap`.
 * - If a Pokémon leveled 1–2 levels past `cap` during a battle, smoothly returns it to `cap` with exact stats.
 * - Never touches intentionally higher-level event/gift Pokémon (`lv > cap + 2`).
 */
export function enforceLevelCapOnParty(dv, savePartyOff, cap, readFullPartyMon, writeFullPartyMon) {
  if (!speciesStatsTable || savePartyOff === null || !cap || cap >= 100) return false;
  const cnt = Math.min(6, Math.max(0, dv.getUint32(savePartyOff + 4, true)));
  let modified = false;

  for (let s = 0; s < cnt; s++) {
    const off = savePartyOff + 8 + s * 220;
    const mon = readFullPartyMon(dv, off);
    if (!mon) continue;
    const iv32 = mon.uView.getUint32(48, true);
    if (((iv32 >>> 30) & 1) !== 0) continue; // Skip Eggs

    const base = speciesStatsTable[mon.species];
    if (!base) continue;
    const curLv = mon.stats[4];
    const capExp = calcExpForLevel(base[6], cap);
    const curExp = mon.uView.getUint32(8, true);

    if (curLv === cap && curExp > capExp) {
      mon.uView.setUint32(8, capExp >>> 0, true);
      writeFullPartyMon(dv, off, mon);
      modified = true;
    } else if (curLv > cap && curLv <= cap + 2) {
      const ivs = [
        iv32 & 31, (iv32 >>> 5) & 31, (iv32 >>> 10) & 31,
        (iv32 >>> 15) & 31, (iv32 >>> 20) & 31, (iv32 >>> 25) & 31
      ];
      const evs = [
        mon.unshuf[16], mon.unshuf[17], mon.unshuf[18],
        mon.unshuf[19], mon.unshuf[20], mon.unshuf[21]
      ];
      const nat = mon.unshuf[57] % 25;
      const newStats = calcGen5Stats(base, cap, ivs, evs, nat);
      const oldCurHp = mon.sView.getUint16(6, true);
      const newCurHp = oldCurHp > 0 ? Math.min(oldCurHp, newStats[0]) : 0;

      mon.uView.setUint32(8, capExp >>> 0, true);
      mon.stats[4] = cap;
      mon.sView.setUint16(6, newCurHp, true);
      mon.sView.setUint16(8, newStats[0], true);
      mon.sView.setUint16(10, newStats[1], true);
      mon.sView.setUint16(12, newStats[2], true);
      mon.sView.setUint16(14, newStats[3], true);
      mon.sView.setUint16(16, newStats[4], true);
      mon.sView.setUint16(18, newStats[5], true);
      writeFullPartyMon(dv, off, mon);
      modified = true;
    }
  }
  return modified;
}

/**
 * Picks optimal Radical Red competitive EV spread + Nature based on Pokémon Base Stats & team archetype.
 * Returns { evs: [hp,atk,def,spe,spa,spd], nature, zeroSpeIv }.
 */
function pickCompetitiveSpread(base, totalEvBudget, teamHasTrickRoom) {
  const [hp, atk, def, spe, spa, spd] = base;
  const isSpecial = spa > atk + 5;
  const isPhysical = atk >= spa + 5;
  const isMixed = !isSpecial && !isPhysical;
  const isTrickRoomMon = teamHasTrickRoom && spe <= 62;
  const isBulkySupport = (hp + def + spd) >= 245 && Math.max(atk, spa) < 95;

  // Compute raw 510-scale weights then scale cleanly to totalEvBudget (each stat capped at 252, sum <= 510)
  let raw = [4, 0, 0, 0, 0, 0];
  let nature = NATURE.ADAMANT;
  let zeroSpeIv = false;

  if (isTrickRoomMon) {
    zeroSpeIv = true;
    if (isBulkySupport) {
      raw = [252, 0, 128, 0, 0, 128];
      nature = def >= spd ? NATURE.RELAXED : NATURE.SASSY;
    } else if (isSpecial) {
      raw = [252, 0, 4, 0, 252, 0];
      nature = NATURE.QUIET;
    } else {
      raw = [252, 252, 4, 0, 0, 0];
      nature = NATURE.BRAVE;
    }
  } else if (isBulkySupport) {
    raw = [252, 0, 128, 0, 0, 128];
    nature = def >= spd
      ? (isSpecial ? NATURE.BOLD : NATURE.IMPISH)
      : (isSpecial ? NATURE.CALM : NATURE.CAREFUL);
  } else if (spe >= 72) {
    // Fast sweeper / disruptor
    if (isSpecial) {
      raw = [4, 0, 0, 252, 252, 0];
      nature = spe >= 88 ? NATURE.TIMID : NATURE.MODEST;
    } else if (isPhysical) {
      raw = [4, 252, 0, 252, 0, 0];
      nature = spe >= 88 ? NATURE.JOLLY : NATURE.ADAMANT;
    } else {
      raw = [4, 128, 0, 252, 124, 0];
      nature = NATURE.TIMID;
    }
  } else {
    // Bulky attacker (slower offensive mon)
    if (isSpecial) {
      raw = [252, 0, 4, 0, 252, 0];
      nature = NATURE.MODEST;
    } else if (isPhysical) {
      raw = [252, 252, 4, 0, 0, 0];
      nature = NATURE.ADAMANT;
    } else {
      raw = [252, 128, 0, 0, 128, 0];
      nature = NATURE.ADAMANT;
    }
  }

  const ratio = Math.min(1, Math.max(0, totalEvBudget / 508));
  const evs = raw.map(v => Math.min(252, Math.floor((v * ratio) / 4) * 4));
  return { evs, nature, zeroSpeIv };
}

/**
 * Applies Radical Red competitive EVs, Natures, and IVs directly to Enemy Trainer Party (`party1Off`)
 * in live `BtlSetup` RAM before battle execution (and before Co-op snapshot broadcast!).
 *
 * - Wild battles: NEVER modified!
 * - Easy Mode: NEVER boosted (0 EVs, relaxed casual battle).
 * - Normal Mode: Progressive 5-stage EVs (Route 0..260, Boss 120..510) + optimal Natures.
 * - Challenge Mode (Radical Red Hardcore): Bosses get 31 IVs (0 Spe for TR), 252->510 EVs, optimal Natures;
 *   Route NPCs get 80..340 EVs + smart Natures!
 */
export function applyRadicalRedEnemyScaling(dv, btlInfo, difficulty, readFullPartyMon, writeFullPartyMon) {
  if (!speciesStatsTable || !btlInfo || btlInfo.kind !== 'trainer' || btlInfo._radicalScaled) return false;
  btlInfo._radicalScaled = true;

  if (difficulty === 'Easy') return false;

  const party1Off = btlInfo.party1Off;
  if (party1Off === undefined || party1Off < 0 || party1Off + 8 + 220 >= 4 * 1024 * 1024) return false;
  const cnt = Math.min(6, Math.max(0, dv.getUint32(party1Off + 4, true)));
  if (cnt === 0) return false;

  const mons = [];
  let maxLv = 0;
  let heldItemCount = 0;
  let teamHasTrickRoom = false;

  for (let s = 0; s < cnt; s++) {
    const off = party1Off + 8 + s * 220;
    const mon = readFullPartyMon(dv, off);
    if (!mon) continue;
    const lv = mon.stats[4];
    if (lv > maxLv) maxLv = lv;
    if (mon.uView.getUint16(2, true) > 0) heldItemCount++;
    for (let m = 0; m < 4; m++) {
      if (mon.uView.getUint16(32 + m * 2, true) === MOVE_TRICK_ROOM) teamHasTrickRoom = true;
    }
    mons.push({ off, mon });
  }
  if (!mons.length || maxLv < 7) return false;

  const isChallenge = difficulty === 'Challenge';
  const isBoss = cnt >= 5 || heldItemCount >= 2 || (cnt >= 4 && heldItemCount >= 1);

  // Determine exact EV budget from in-game difficulty + level tier!
  let evBudget = 0;
  if (isChallenge) {
    if (isBoss) {
      if (maxLv <= 15) evBudget = 252;      // Gym 1 Cheren Challenge
      else if (maxLv <= 22) evBudget = 380; // Gym 2 Roxie Challenge
      else evBudget = 510;                  // Gym 3 Burgh onward = Full Radical Red 510 EVs!
    } else {
      if (maxLv <= 15) evBudget = 80;
      else if (maxLv <= 28) evBudget = 160;
      else if (maxLv <= 46) evBudget = 240;
      else evBudget = 340;
    }
  } else {
    // Normal Mode: Balanced 5-stage Radical Red Co-op curve
    if (isBoss) {
      if (maxLv <= 15) evBudget = 120;
      else if (maxLv <= 28) evBudget = 240;
      else if (maxLv <= 46) evBudget = 380;
      else evBudget = 510;
    } else {
      if (maxLv <= 15) evBudget = 0;
      else if (maxLv <= 28) evBudget = 40;
      else if (maxLv <= 46) evBudget = 100;
      else if (maxLv <= 65) evBudget = 180;
      else evBudget = 260;
    }
  }

  if (evBudget === 0 && !isChallenge) return false;

  let applied = 0;
  for (const { off, mon } of mons) {
    const base = speciesStatsTable[mon.species];
    if (!base) continue;

    const { evs, nature, zeroSpeIv } = pickCompetitiveSpread(base, evBudget, teamHasTrickRoom);

    // Preserve existing IV flags (bits 30-31: isEgg, isNicknamed)
    let iv32 = mon.uView.getUint32(48, true);
    const highFlags = iv32 & 0xC0000000;
    let ivs = [
      iv32 & 31, (iv32 >>> 5) & 31, (iv32 >>> 10) & 31,
      (iv32 >>> 15) & 31, (iv32 >>> 20) & 31, (iv32 >>> 25) & 31
    ];

    if (isChallenge && isBoss) {
      ivs = [31, 31, 31, zeroSpeIv ? 0 : 31, 31, 31];
    } else if (zeroSpeIv && isBoss) {
      ivs[3] = 0;
    }

    const newIv32 = (highFlags
      | (ivs[0] & 31)
      | ((ivs[1] & 31) << 5)
      | ((ivs[2] & 31) << 10)
      | ((ivs[3] & 31) << 15)
      | ((ivs[4] & 31) << 20)
      | ((ivs[5] & 31) << 25)) >>> 0;

    mon.uView.setUint32(48, newIv32, true);
    for (let i = 0; i < 6; i++) mon.unshuf[16 + i] = evs[i];
    mon.unshuf[57] = nature;

    const lv = mon.stats[4];
    const newStats = calcGen5Stats(base, lv, ivs, evs, nature);
    mon.sView.setUint16(6, newStats[0], true);  // curHp = full new maxHp
    mon.sView.setUint16(8, newStats[0], true);  // maxHp
    mon.sView.setUint16(10, newStats[1], true); // Atk
    mon.sView.setUint16(12, newStats[2], true); // Def
    mon.sView.setUint16(14, newStats[3], true); // Spe
    mon.sView.setUint16(16, newStats[4], true); // SpA
    mon.sView.setUint16(18, newStats[5], true); // SpD

    writeFullPartyMon(dv, off, mon);
    applied++;
  }

  return applied > 0;
}

/**
 * Awards post-battle EXP cleanly to a Receiver's participating non-fainted Pokémon in Native 2-Trainer Multi-Battle,
 * recalculating exact Gen 5 level + stats while honoring the active Level Cap.
 */
export function awardBattleExpToPartyMon(mon, expDelta, levelCap = null) {
  if (!speciesStatsTable || !mon || !(expDelta > 0)) return false;
  const curHp = mon.sView.getUint16(6, true);
  if (curHp === 0) return false;
  const iv32 = mon.uView.getUint32(48, true);
  if (((iv32 >>> 30) & 1) !== 0) return false; // Skip Eggs
  const base = speciesStatsTable[mon.species];
  if (!base) return false;

  const growthRate = base[6];
  const oldLv = mon.stats[4];
  const oldExp = mon.uView.getUint32(8, true);
  const maxLv = (levelCap && levelCap < 100 && oldLv <= levelCap) ? levelCap : 100;
  const maxExp = calcExpForLevel(growthRate, maxLv);
  const newExp = Math.min(maxExp, oldExp + Math.floor(expDelta));
  if (newExp <= oldExp) return false;

  let newLv = oldLv;
  while (newLv < maxLv && newExp >= calcExpForLevel(growthRate, newLv + 1)) {
    newLv++;
  }
  mon.uView.setUint32(8, newExp >>> 0, true);
  if (newLv > oldLv) {
    const ivs = [
      iv32 & 31, (iv32 >>> 5) & 31, (iv32 >>> 10) & 31,
      (iv32 >>> 15) & 31, (iv32 >>> 20) & 31, (iv32 >>> 25) & 31
    ];
    const evs = [
      mon.unshuf[16], mon.unshuf[17], mon.unshuf[18],
      mon.unshuf[19], mon.unshuf[20], mon.unshuf[21]
    ];
    const nature = mon.unshuf[57] % 25;
    const oldMaxHp = mon.sView.getUint16(8, true);
    const ns = calcGen5Stats(base, newLv, ivs, evs, nature);
    const hpGain = Math.max(0, ns[0] - oldMaxHp);
    mon.stats[4] = newLv;
    mon.sView.setUint16(6, Math.min(ns[0], curHp + hpGain), true);
    mon.sView.setUint16(8, ns[0], true);
    mon.sView.setUint16(10, ns[1], true);
    mon.sView.setUint16(12, ns[2], true);
    mon.sView.setUint16(14, ns[3], true);
    mon.sView.setUint16(16, ns[4], true);
    mon.sView.setUint16(18, ns[5], true);
  }
  return true;
}
