import { parseNarc, decodeGen5TextBank } from './narc.mjs';

/**
 * Boundless Black 2 Co-op v2.5.0 — Radical Red / Quetzal Double Tactics Overhaul
 *
 * Upgrades ALL eligible trainers in a/0/9/1 (trdata) + a/0/9/2 (trpoke) 100% IN-PLACE:
 *  1. Hand-crafted 100% on-type VGC Double Battle 6v6 teams for all 8 Unova Gyms
 *     (separate Normal + Challenge Mode Radical Red Hardcore sets!), Elite Four, and Champion Iris.
 *  2. Smart Double Tactics & Synergy overhaul for Story Bosses (Hugh, Colress, Ghetsis, Zinzolin,
 *     Shadow Triad, N, Cynthia, Red, Benga) and ALL 8 Johto Gyms + Johto E4 + Lance + Bonus Leaders.
 *  3. Expands single-Pokémon route trainers (Lv >= 7) to 2 on-concept Pokémon and upgrades all
 *     route/story NPCs to Double Battles with progressive IVs, Double Synergy AI (0x87 / 0x8F / 0x9F),
 *     and type/class-authentic VGC Double support & spread moves.
 */

const TYPE = {
  NORMAL: 0, FIGHTING: 1, FLYING: 2, POISON: 3, GROUND: 4, ROCK: 5,
  BUG: 6, GHOST: 7, STEEL: 8, FIRE: 9, WATER: 10, GRASS: 11,
  ELECTRIC: 12, PSYCHIC: 13, ICE: 14, DRAGON: 15, DARK: 16, FAIRY: 17
};

// AI Flag bitmasks in Gen 5 BW2:
// 0x01 Basic, 0x02 Eval Attack, 0x04 Expert, 0x08 Setup First Turn, 0x10 Risky, 0x80 Double Battle Synergy
const AI_DOUBLE_EARLY = 0x87;   // Lv < 25 route NPCs
const AI_DOUBLE_MID   = 0x8F;   // Lv 25-49 route/story NPCs & early Gyms
const AI_DOUBLE_BOSS  = 0x9F;   // Mid/Late Gyms, Challenge Mode, E4, Champion, Story Bosses, Johto

function packFormat0Mon({ iv = 60, abilSlot = 1, level, species, form = 0 }) {
  const b = Buffer.alloc(8, 0);
  b[0] = iv & 0xFF;
  b[1] = (abilSlot & 0xF) << 4;
  b.writeUInt16LE(level, 2);
  b.writeUInt16LE(species, 4);
  b.writeUInt16LE(form, 6);
  return b;
}

function packFormat1Mon({ iv = 80, abilSlot = 1, level, species, form = 0, moves = [33, 0, 0, 0] }) {
  const b = Buffer.alloc(16, 0);
  b[0] = iv & 0xFF;
  b[1] = (abilSlot & 0xF) << 4;
  b.writeUInt16LE(level, 2);
  b.writeUInt16LE(species, 4);
  b.writeUInt16LE(form, 6);
  for (let m = 0; m < 4; m++) b.writeUInt16LE(moves[m] || 0, 8 + m * 2);
  return b;
}

function packFormat3Mon({ iv = 180, abilSlot = 1, level, species, form = 0, item = 0, moves = [33, 0, 0, 0] }) {
  const b = Buffer.alloc(18, 0);
  b[0] = iv & 0xFF;
  b[1] = (abilSlot & 0xF) << 4;
  b.writeUInt16LE(level, 2);
  b.writeUInt16LE(species, 4);
  b.writeUInt16LE(form, 6);
  b.writeUInt16LE(item, 8);
  for (let m = 0; m < 4; m++) b.writeUInt16LE(moves[m] || 0, 10 + m * 2);
  return b;
}

function buildLookup(arr) {
  const map = new Map();
  for (let i = 1; i < arr.length; i++) {
    const s = (arr[i] || '').trim();
    if (s && !map.has(s.toLowerCase())) map.set(s.toLowerCase(), i);
  }
  return map;
}

export function applyDoubleTacticsOverhaul(rom, trdata, trpoke, protectedIds, maxTrpokeBytes = 76800) {
  const msg = parseNarc(rom.readFileById(rom.pathToFileId.get('a/0/0/2')));
  const pers = parseNarc(rom.readFileById(rom.pathToFileId.get('a/0/1/6')));
  const speciesArr = decodeGen5TextBank(msg[90]);
  const movesArr = decodeGen5TextBank(msg[403]);
  const itemsArr = decodeGen5TextBank(msg[64]);
  const abilsArr = decodeGen5TextBank(msg[374]);
  const tNamesArr = decodeGen5TextBank(msg[382]);
  const tClassArr = decodeGen5TextBank(msg[383]);

  const spMap = buildLookup(speciesArr);
  const mvMap = buildLookup(movesArr);
  const itMap = buildLookup(itemsArr);
  const abMap = buildLookup(abilsArr);

  const SP = (name) => {
    const id = spMap.get(name.toLowerCase());
    if (!id) throw new Error(`[DoubleTactics] Unknown species: ${name}`);
    return id;
  };
  const MV = (name) => {
    if (!name) return 0;
    const id = mvMap.get(name.toLowerCase());
    if (!id) throw new Error(`[DoubleTactics] Unknown move: ${name}`);
    return id;
  };
  const IT = (name) => {
    if (!name) return 0;
    const id = itMap.get(name.toLowerCase());
    if (!id) throw new Error(`[DoubleTactics] Unknown item: ${name}`);
    return id;
  };
  const ABIL_SLOT = (speciesId, abilName) => {
    if (!abilName) return 1;
    const wantId = abMap.get(abilName.toLowerCase());
    const p = pers[speciesId];
    if (!wantId || !p || p.length < 27) return 1;
    if (p[24] === wantId) return 1;
    if (p[25] === wantId) return 2;
    if (p[26] === wantId) return 3;
    return 1;
  };

  function buildTeam(specs) {
    return Buffer.concat(specs.map(s => {
      const spId = typeof s.sp === 'number' ? s.sp : SP(s.sp);
      const abSlot = s.abil ? ABIL_SLOT(spId, s.abil) : (s.abilSlot || 1);
      return packFormat3Mon({
        iv: s.iv ?? 200,
        abilSlot: abSlot,
        level: s.lv,
        species: spId,
        form: s.form || 0,
        item: s.item ? IT(s.item) : 0,
        moves: s.moves.map(MV)
      });
    }));
  }

  function setBossTrainer(tid, specs, aiFlags = AI_DOUBLE_BOSS) {
    if (tid >= trdata.length) return;
    trdata[tid][0] = 3; // Format 3 (items + moves)
    trdata[tid][2] = 1; // Double Battle!
    trdata[tid][3] = specs.length;
    trdata[tid].writeUInt32LE((trdata[tid].readUInt32LE(12) | aiFlags) >>> 0, 12);
    trpoke[tid] = buildTeam(specs);
  }

  const handcraftedIds = new Set();

  // =========================================================================
  // 1. ALL 8 UNOVA GYM LEADERS (NORMAL + RADICAL-RED CHALLENGE MODE!)
  //    100% strict monotype/on-concept, verified Boundless species & Megas!
  // =========================================================================

  // --- GYM 1: CHEREN (Normal) — #156 Normal, #764 Challenge ---
  for (const [tid, isCh] of [[156, false], [764, true]]) {
    const iv = isCh ? 255 : 150;
    setBossTrainer(tid, [
      { sp: 'Aipom',    lv: 12, iv, item: isCh ? 'Oran Berry' : '', moves: ['Fake Out', 'Quick Attack', 'Covet', 'Helping Hand'] },
      { sp: 'Patrat',   lv: 12, iv, item: isCh ? 'Oran Berry' : '', moves: ['Helping Hand', 'Crunch', 'Hypnosis', 'Super Fang'] },
      { sp: 'Wooloo',   lv: 12, iv, item: isCh ? 'Oran Berry' : '', moves: ['Cotton Guard', 'Body Slam', 'Copycat', 'Protect'] },
      { sp: 'Buneary',  lv: 13, iv, item: isCh ? 'Oran Berry' : '', moves: ['Fake Out', 'Return', 'Low Kick', 'Encore'] },
      { sp: 'Stufful',  lv: 13, iv, item: isCh ? 'Oran Berry' : '', moves: ['Work Up', 'Brutal Swing', 'Force Palm', 'Protect'] },
      { sp: 'Lillipup', lv: 14, iv, abil: 'Intimidate', item: isCh ? 'Sitrus Berry' : 'Oran Berry', moves: ['Work Up', 'Take Down', 'Bite', 'Helping Hand'] }
    ], isCh ? AI_DOUBLE_BOSS : AI_DOUBLE_MID);
    handcraftedIds.add(tid);
  }

  // --- GYM 2: ROXIE (Poison) — #157 Normal, #765 Challenge ---
  for (const [tid, isCh] of [[157, false], [765, true]]) {
    const iv = isCh ? 255 : 185;
    setBossTrainer(tid, [
      { sp: 'Glimmet',    lv: 18, iv, abil: 'Corrosion', item: isCh ? 'Focus Sash' : '', moves: ['Toxic Spikes', 'Venoshock', 'AncientPower', 'Protect'] },
      { sp: 'Koffing',    lv: 18, iv, abil: 'Levitate',  item: isCh ? 'Eviolite' : 'Oran Berry', moves: ['Poison Gas', 'Clear Smog', 'Sludge', 'Will-O-Wisp'] },
      { sp: 'Toxel',      lv: 18, iv, item: isCh ? 'Eviolite' : '', moves: ['Nuzzle', 'Acid', 'Helping Hand', 'Protect'] },
      { sp: 'Sneasel',    lv: 19, form: 1 /* Hisuian Fighting/Poison */, iv, item: isCh ? 'Sitrus Berry' : '', moves: ['Fake Out', 'Poison Jab', 'Brick Break', 'Quick Attack'] },
      { sp: 'Salandit',   lv: 19, iv, item: isCh ? 'Focus Sash' : '', moves: ['Fake Out', 'Venoshock', 'Incinerate', 'Taunt'] },
      { sp: 'Whirlipede', lv: 20, iv, abil: 'Speed Boost', item: isCh ? 'Eviolite' : 'Sitrus Berry', moves: ['Protect', 'Venoshock', 'Steamroller', 'Iron Defense'] }
    ], isCh ? AI_DOUBLE_BOSS : AI_DOUBLE_MID);
    handcraftedIds.add(tid);
  }

  // --- GYM 3: BURGH (Bug + Mega Scizor) — #154 Normal, #766 Challenge ---
  for (const [tid, isCh] of [[154, false], [766, true]]) {
    const iv = isCh ? 255 : 205;
    setBossTrainer(tid, [
      { sp: 'Ribombee',   lv: 25, iv, item: isCh ? 'Focus Sash' : 'Sitrus Berry', moves: ['Sticky Web', 'Dazzling Gleam', 'Bug Buzz', 'Protect'] },
      { sp: 'Vivillon',   lv: 25, iv, abil: 'Compoundeyes', item: isCh ? 'Focus Sash' : 'Charti Berry', moves: ['Rage Powder', 'Sleep Powder', 'Hurricane', 'Protect'] },
      { sp: 'Dwebble',    lv: 25, iv, abil: 'Sturdy', item: isCh ? 'Eviolite' : '', moves: ['Rock Slide', 'Bug Bite', 'Wide Guard', 'Stealth Rock'] },
      { sp: 'Sizzlipede', lv: 26, iv, item: isCh ? 'Eviolite' : '', moves: ['Struggle Bug', 'Flame Wheel', 'Knock Off', 'Protect'] },
      { sp: 'Leavanny',   lv: 27, iv, item: 'Sitrus Berry', moves: ['Leaf Blade', 'X-Scissor', 'Helping Hand', 'Electroweb'] },
      { sp: 'Scizor',     lv: 27, iv, abil: 'Technician', item: 'Scizorite', moves: ['Bullet Punch', 'Bug Bite', 'Swords Dance', 'Protect'] }
    ], AI_DOUBLE_BOSS);
    handcraftedIds.add(tid);
  }

  // --- GYM 4: ELESA (Electric + Electric Terrain + Mega Eelektross) — #153 Normal, #767 Challenge ---
  for (const [tid, isCh] of [[153, false], [767, true]]) {
    const iv = isCh ? 255 : 225;
    setBossTrainer(tid, [
      { sp: 'Pincurchin', lv: 31, iv, abil: 'Electric Surge', item: 'Terrain Extender', moves: ['Zing Zap', 'Scald', 'Sucker Punch', 'Protect'] },
      { sp: 'Emolga',     lv: 31, iv, abil: 'Motor Drive', item: isCh ? 'Focus Sash' : 'Sitrus Berry', moves: ['Tailwind', 'Air Slash', 'Volt Switch', 'Helping Hand'] },
      { sp: 'Zebstrika',  lv: 31, iv, abil: 'Motor Drive', item: isCh ? 'Life Orb' : 'Sitrus Berry', moves: ['Discharge', 'Flame Charge', 'Overheat', 'Protect'] },
      { sp: 'Raichu',     lv: 32, iv, abil: 'Lightningrod', item: isCh ? 'Focus Sash' : 'Magnet', moves: ['Fake Out', 'Electroweb', 'Encore', 'Surf'] },
      { sp: 'Toxtricity', lv: 32, iv, item: isCh ? 'Life Orb' : 'Sitrus Berry', moves: ['Overdrive', 'Sludge Bomb', 'Snarl', 'Protect'] },
      { sp: 'Eelektross', lv: 33, iv, abil: 'Levitate', item: 'Eelektrossite', moves: ['Discharge', 'Flamethrower', 'Giga Drain', 'Protect'] }
    ], AI_DOUBLE_BOSS);
    handcraftedIds.add(tid);
  }

  // --- GYM 5: CLAY (Ground + Sandstorm + Mega Excadrill) — #158 Normal, #768 Challenge ---
  for (const [tid, isCh] of [[158, false], [768, true]]) {
    const iv = isCh ? 255 : 235;
    setBossTrainer(tid, [
      { sp: 'Hippowdon',  lv: 35, iv, abil: 'Sand Stream', item: 'Smooth Rock', moves: ['Earthquake', 'Rock Slide', 'Yawn', 'Protect'] },
      { sp: 'Gliscor',    lv: 36, iv, abil: 'Poison Heal', item: 'Toxic Orb', moves: ['Tailwind', 'Earthquake', 'Acrobatics', 'Protect'] },
      { sp: 'Krokorok',   lv: 35, iv, abil: 'Intimidate', item: 'Eviolite', moves: ['Snarl', 'Crunch', 'Earthquake', 'Protect'] },
      { sp: 'Mudsdale',   lv: 35, iv, abil: 'Stamina', item: 'Leftovers', moves: ['High Horsepower', 'Body Press', 'Heavy Slam', 'Protect'] },
      { sp: 'Seismitoad', lv: 36, iv, item: isCh ? 'Rindo Berry' : 'Leftovers', moves: ['Muddy Water', 'Earth Power', 'Icy Wind', 'Protect'] },
      { sp: 'Excadrill',  lv: 37, iv, abil: 'Sand Rush', item: 'Excadrite', moves: ['Earthquake', 'Iron Head', 'Rock Slide', 'Protect'] }
    ], AI_DOUBLE_BOSS);
    handcraftedIds.add(tid);
  }

  // --- GYM 6: SKYLA (100% Flying + Tailwind + Rain Hurricane + Mega Altaria) — #155 Normal, #769 Challenge ---
  for (const [tid, isCh] of [[155, false], [769, true]]) {
    const iv = isCh ? 255 : 245;
    setBossTrainer(tid, [
      { sp: 'Talonflame', lv: 42, iv, abil: 'Gale Wings', item: isCh ? 'Focus Sash' : 'Sharp Beak', moves: ['Tailwind', 'Brave Bird', 'Flare Blitz', 'Protect'] },
      { sp: 'Kilwattrel', lv: 43, iv, abil: 'Competitive', item: isCh ? 'Life Orb' : 'Magnet', moves: ['Discharge', 'Hurricane', 'Weather Ball', 'Protect'] },
      { sp: 'Swanna',     lv: 43, iv, item: 'Damp Rock', moves: ['Rain Dance', 'Hurricane', 'Scald', 'Icy Wind'] },
      { sp: 'Skarmory',   lv: 42, iv, abil: 'Sturdy', item: 'Rocky Helmet', moves: ['Body Press', 'Iron Head', 'Wide Guard', 'Roost'] },
      { sp: 'Braviary',   lv: 42, iv, abil: 'Defiant', item: isCh ? 'Choice Scarf' : 'Sitrus Berry', moves: ['Brave Bird', 'Close Combat', 'Rock Slide', 'Protect'] },
      { sp: 'Altaria',    lv: 44, iv, item: 'Altarianite', moves: ['Hyper Voice', 'Heat Wave', 'Roost', 'Protect'] }
    ], AI_DOUBLE_BOSS);
    handcraftedIds.add(tid);
  }

  // --- GYM 7: DRAYDEN (100% Dragon + Mega Drampa) — #159 Normal, #770 Challenge ---
  for (const [tid, isCh] of [[159, false], [770, true]]) {
    const iv = 255;
    setBossTrainer(tid, [
      { sp: 'Druddigon', lv: 51, iv, abil: 'Rough Skin', item: 'Rocky Helmet', moves: ['Glare', 'Rock Slide', 'Dragon Claw', 'Sucker Punch'] },
      { sp: 'Flygon',    lv: 51, iv, abil: 'Levitate', item: 'Choice Scarf', moves: ['Earthquake', 'Rock Slide', 'U-turn', 'Dragon Claw'] },
      { sp: 'Goodra',    lv: 51, iv, item: isCh ? 'Assault Vest' : 'Leftovers', moves: ['Muddy Water', 'Draco Meteor', 'Flamethrower', 'Ice Beam'] },
      { sp: 'Kommo-o',   lv: 52, iv, item: isCh ? 'Life Orb' : 'Lum Berry', moves: ['Dragon Claw', 'Aura Sphere', 'Flamethrower', 'Protect'] },
      { sp: 'Haxorus',   lv: 53, iv, abil: 'Mold Breaker', item: isCh ? 'Focus Sash' : 'Yache Berry', moves: ['Dragon Dance', 'Dragon Claw', 'Earthquake', 'Protect'] },
      { sp: 'Drampa',    lv: 52, iv, item: 'Drampanite', moves: ['Hyper Voice', 'Draco Meteor', 'Heat Wave', 'Protect'] }
    ], AI_DOUBLE_BOSS);
    handcraftedIds.add(tid);
  }

  // --- GYM 8: MARLON (100% Water + Drizzle Rain + Trick Room Pivot + Mega Starmie) — #160 Normal, #771 Challenge ---
  for (const [tid, isCh] of [[160, false], [771, true]]) {
    const iv = 255;
    setBossTrainer(tid, [
      { sp: 'Pelipper',   lv: 55, iv, abil: 'Drizzle', item: 'Damp Rock', moves: ['Hurricane', 'Weather Ball', 'Tailwind', 'Wide Guard'] },
      { sp: 'Barrskewda', lv: 55, iv, abil: 'Swift Swim', item: 'Life Orb', moves: ['Liquidation', 'Close Combat', 'Psychic Fangs', 'Protect'] },
      { sp: 'Wailord',    lv: 56, iv, item: 'Choice Specs', moves: ['Water Spout', 'Muddy Water', 'Blizzard', 'Hyper Voice'] },
      { sp: 'Carracosta', lv: 55, iv, abil: 'Sturdy', item: 'White Herb', moves: ['Shell Smash', 'Rock Slide', 'Aqua Jet', 'Protect'] },
      { sp: 'Jellicent',  lv: 57, iv, abil: 'Water Absorb', item: 'Leftovers', moves: ['Trick Room', 'Water Spout', 'Shadow Ball', 'Strength Sap'] },
      { sp: 'Starmie',    lv: 56, iv, item: 'Starminite', moves: ['Hydro Pump', 'Thunder', 'Ice Beam', 'Protect'] }
    ], AI_DOUBLE_BOSS);
    handcraftedIds.add(tid);
  }

  // =========================================================================
  // 2. ELITE FOUR & CHAMPION IRIS (NORMAL + CHALLENGE!)
  // =========================================================================

  // --- E4 SHAUNTAL (Ghost + Trick Room + Will-O-Wisp/Hex + Mega Chandelure) — #38, #772 ---
  for (const tid of [38, 772]) {
    const isCh = tid === 772;
    setBossTrainer(tid, [
      { sp: 'Cofagrigus', lv: 70, iv: 255, item: 'Leftovers', moves: ['Trick Room', 'Will-O-Wisp', 'Hex', 'Body Press'] },
      { sp: 'Golurk',     lv: 70, iv: 255, item: 'Expert Belt', moves: ['High Horsepower', 'Rock Slide', 'Shadow Sneak', 'Protect'] },
      { sp: 'Drifblim',   lv: 70, iv: 255, item: 'Sitrus Berry', moves: ['Tailwind', 'Will-O-Wisp', 'Shadow Ball', 'Icy Wind'] },
      { sp: 'Dragapult',  lv: 71, iv: 255, item: isCh ? 'Life Orb' : 'Choice Specs', moves: ['Dragon Darts', 'Shadow Ball', 'Flamethrower', 'Protect'] },
      { sp: 'Gengar',     lv: 71, iv: 255, item: isCh ? 'Focus Sash' : 'Life Orb', moves: ['Shadow Ball', 'Sludge Bomb', 'Icy Wind', 'Protect'] },
      { sp: 'Chandelure', lv: 72, iv: 255, item: 'Chandelurite', moves: ['Heat Wave', 'Shadow Ball', 'Trick Room', 'Protect'] }
    ], AI_DOUBLE_BOSS);
    handcraftedIds.add(tid);
  }

  // --- E4 MARSHAL (Fighting + Fake Out + Wide Guard + Mega Lucario) — #39, #774 ---
  for (const tid of [39, 774]) {
    setBossTrainer(tid, [
      { sp: 'Mienshao',   lv: 70, iv: 255, item: 'Focus Sash', moves: ['Fake Out', 'Close Combat', 'Wide Guard', 'U-turn'] },
      { sp: 'Throh',      lv: 70, iv: 255, item: 'Flame Orb', moves: ['Wide Guard', 'Rock Slide', 'Knock Off', 'Protect'] },
      { sp: 'Sawk',       lv: 70, iv: 255, abil: 'Sturdy', item: 'Choice Scarf', moves: ['Close Combat', 'Rock Slide', 'Poison Jab', 'Earthquake'] },
      { sp: 'Hawlucha',   lv: 71, iv: 255, item: 'White Herb', moves: ['Tailwind', 'Close Combat', 'Acrobatics', 'Protect'] },
      { sp: 'Conkeldurr', lv: 71, iv: 255, abil: 'Guts', item: 'Flame Orb', moves: ['Mach Punch', 'Drain Punch', 'Rock Slide', 'Protect'] },
      { sp: 'Lucario',    lv: 72, iv: 255, item: 'Lucarionite', moves: ['Close Combat', 'Bullet Punch', 'ExtremeSpeed', 'Protect'] }
    ], AI_DOUBLE_BOSS);
    handcraftedIds.add(tid);
  }

  // --- E4 GRIMSLEY (Dark + Prankster + Intimidate/Fake Out + Mega Absol) — #40, #773 ---
  for (const tid of [40, 773]) {
    setBossTrainer(tid, [
      { sp: 'Liepard',    lv: 70, iv: 255, abil: 'Prankster', item: 'Focus Sash', moves: ['Fake Out', 'Thunder Wave', 'Taunt', 'Snarl'] },
      { sp: 'Scrafty',    lv: 70, iv: 255, abil: 'Intimidate', item: 'Leftovers', moves: ['Fake Out', 'Drain Punch', 'Crunch', 'Protect'] },
      { sp: 'Krookodile', lv: 70, iv: 255, abil: 'Intimidate', item: 'Choice Scarf', moves: ['Earthquake', 'Rock Slide', 'Crunch', 'Snarl'] },
      { sp: 'Weavile',    lv: 71, iv: 255, item: 'Focus Sash', moves: ['Fake Out', 'Ice Spinner', 'Knock Off', 'Protect'] },
      { sp: 'Kingambit',  lv: 71, iv: 255, abil: 'Defiant', item: 'Life Orb', moves: ['Kowtow Cleave', 'Sucker Punch', 'Iron Head', 'Protect'] },
      { sp: 'Absol',      lv: 72, iv: 255, item: 'Absolite', moves: ['Sucker Punch', 'Play Rough', 'Close Combat', 'Protect'] }
    ], AI_DOUBLE_BOSS);
    handcraftedIds.add(tid);
  }

  // --- E4 CAITLIN (Psychic + Trick Room + Screens + Mega Gardevoir) — #41, #775 ---
  for (const tid of [41, 775]) {
    setBossTrainer(tid, [
      { sp: 'Gothitelle', lv: 70, iv: 255, item: 'Leftovers', moves: ['Fake Out', 'Trick Room', 'Psyshock', 'Helping Hand'] },
      { sp: 'Sigilyph',   lv: 70, iv: 255, item: 'Life Orb', moves: ['Tailwind', 'Air Slash', 'Heat Wave', 'Protect'] },
      { sp: 'Reuniclus',  lv: 70, iv: 255, item: 'Life Orb', moves: ['Trick Room', 'Psyshock', 'Focus Blast', 'Protect'] },
      { sp: 'Musharna',   lv: 71, iv: 255, item: 'Sitrus Berry', moves: ['Trick Room', 'Helping Hand', 'Dazzling Gleam', 'Yawn'] },
      { sp: 'Metagross',  lv: 71, iv: 255, item: 'Expert Belt', moves: ['Iron Head', 'Rock Slide', 'Earthquake', 'Protect'] },
      { sp: 'Gardevoir',  lv: 72, iv: 255, item: 'Gardevoirite', moves: ['Hyper Voice', 'Psyshock', 'Trick Room', 'Protect'] }
    ], AI_DOUBLE_BOSS);
    handcraftedIds.add(tid);
  }

  // --- CHAMPION IRIS (Dragon VGC 6v6 + Mega Dragonite) — #341, #776 ---
  for (const tid of [341, 776]) {
    setBossTrainer(tid, [
      { sp: 'Druddigon', lv: 71, iv: 255, abil: 'Rough Skin', item: 'Rocky Helmet', moves: ['Glare', 'Rock Slide', 'Dragon Claw', 'Sucker Punch'] },
      { sp: 'Hydreigon', lv: 71, iv: 255, abil: 'Levitate', item: 'Choice Specs', moves: ['Dark Pulse', 'Draco Meteor', 'Heat Wave', 'Snarl'] },
      { sp: 'Goodra',    lv: 72, iv: 255, item: 'Assault Vest', moves: ['Muddy Water', 'Draco Meteor', 'Flamethrower', 'Ice Beam'] },
      { sp: 'Kommo-o',   lv: 72, iv: 255, item: 'Lum Berry', moves: ['Dragon Claw', 'Close Combat', 'Flamethrower', 'Protect'] },
      { sp: 'Haxorus',   lv: 74, iv: 255, abil: 'Mold Breaker', item: 'Focus Sash', moves: ['Dragon Dance', 'Dragon Claw', 'Earthquake', 'Protect'] },
      { sp: 'Dragonite', lv: 73, iv: 255, item: 'Dragoninite', moves: ['ExtremeSpeed', 'Tailwind', 'Earthquake', 'Protect'] }
    ], AI_DOUBLE_BOSS);
    handcraftedIds.add(tid);
  }

  // =========================================================================
  // 3. SMART DOUBLE-TACTICS OVERHAUL FOR ALL REMAINING 1,250+ TRAINERS
  //    (Story Bosses, Johto Gyms & E4, Plasma, Rival, and ALL Route NPCs!)
  //    - Keeps 100% authentic species/types/Mega Stones
  //    - Expands single-mon route NPCs (Lv >= 7) to 2 on-concept Pokémon
  //    - Injects VGC Double moves & progressive IV/AI strictly IN-PLACE!
  // =========================================================================

  const MV_PROTECT     = MV('Protect');
  const MV_FAKE_OUT    = MV('Fake Out');
  const MV_HELPING     = MV('Helping Hand');
  const MV_ICY_WIND    = MV('Icy Wind');
  const MV_ELECTROWEB  = MV('Electroweb');
  const MV_SNARL       = MV('Snarl');
  const MV_ROCK_SLIDE  = MV('Rock Slide');
  const MV_HEAT_WAVE   = MV('Heat Wave');
  const MV_MUDDY_WATER = MV('Muddy Water');
  const MV_GLEAM       = MV('Dazzling Gleam');
  const MV_TAILWIND    = MV('Tailwind');
  const MV_TRICK_ROOM  = MV('Trick Room');
  const MV_WIDE_GUARD  = MV('Wide Guard');
  const MV_DISCHARGE   = MV('Discharge');
  const MV_STRUGGLE    = MV('Struggle Bug');
  const MV_AIR_CUTTER  = MV('Air Cutter');
  const MV_BLIZZARD    = MV('Blizzard');

  const SPREAD_OR_SUPPORT_SET = new Set([
    MV_PROTECT, MV_FAKE_OUT, MV_HELPING, MV_ICY_WIND, MV_ELECTROWEB, MV_SNARL,
    MV_ROCK_SLIDE, MV_HEAT_WAVE, MV_MUDDY_WATER, MV_GLEAM, MV_TAILWIND,
    MV_TRICK_ROOM, MV_WIDE_GUARD, MV_DISCHARGE, MV_STRUGGLE, MV_AIR_CUTTER,
    MV_BLIZZARD, MV('Earthquake'), MV('Surf'), MV('Hyper Voice'), MV('Hurricane'),
    MV('Water Spout'), MV('Rage Powder'), MV('Follow Me'), MV('Overdrive')
  ]);

  // On-concept partner Pokémon for ~38 single-mon route NPCs (by Trainer Class or Type)
  const CLASS_PARTNER = [
    [/Youngster|School Kid|Preschooler/i, [SP('Lillipup'), SP('Patrat'), SP('Pidove')]],
    [/Lass|Beauty|Lady|Socialite/i,       [SP('Purrloin'), SP('Buneary'), SP('Minccino')]],
    [/Hiker|Worker|Backpacker/i,          [SP('Roggenrola'), SP('Drilbur'), SP('Timburr')]],
    [/Swimmer|Fisherman|Sailor/i,         [SP('Oshawott'), SP('Buizel'), SP('Frillish')]],
    [/Scientist|Clerk|Doctor|Nurse/i,     [SP('Magnemite'), SP('Klink'), SP('Audino')]],
    [/Psychic|Hex|Medium|Harlequin/i,     [SP('Munna'), SP('Solosis'), SP('Yamask')]],
    [/Black Belt|Battle Girl|Linebacker/i,[SP('Timburr'), SP('Scraggy'), SP('Riolu')]],
    [/Plasma|Biker|Roughneck/i,           [SP('Purrloin'), SP('Trubbish'), SP('Scraggy')]],
    [/Pilot|Bird/i,                       [SP('Pidove'), SP('Woobat'), SP('Ducklett')]],
    [/Ace|Veteran|Ranger|Boss/i,          [SP('Herdier'), SP('Growlithe'), SP('Electabuzz')]]
  ];

  function pickPartnerSpecies(className, baseSp, level) {
    for (const [re, pool] of CLASS_PARTNER) {
      if (re.test(className)) {
        const pick = pool.find(id => id !== baseSp) || pool[0];
        return pick;
      }
    }
    // Fallback by type of baseSp
    const p = pers[baseSp];
    const t1 = p ? p[6] : TYPE.NORMAL;
    if (t1 === TYPE.WATER) return SP('Buizel');
    if (t1 === TYPE.FIRE) return SP('Growlithe');
    if (t1 === TYPE.GRASS) return SP('Petilil');
    if (t1 === TYPE.ELECTRIC) return SP('Magnemite');
    if (t1 === TYPE.GROUND || t1 === TYPE.ROCK) return SP('Drilbur');
    if (t1 === TYPE.FIGHTING) return SP('Timburr');
    if (t1 === TYPE.BUG) return SP('Sewaddle');
    if (t1 === TYPE.POISON) return SP('Koffing');
    if (t1 === TYPE.FLYING) return SP('Pidove');
    if (t1 === TYPE.PSYCHIC || t1 === TYPE.GHOST) return SP('Munna');
    if (t1 === TYPE.DARK) return SP('Purrloin');
    return level >= 20 ? SP('Herdier') : SP('Lillipup');
  }

  function pickDoubleMoveForMon(spId, level, isLead, isBoss) {
    const p = pers[spId];
    if (!p || p.length < 10) return MV_PROTECT;
    const t1 = p[6], t2 = p[7];
    const has = (t) => t1 === t || t2 === t;
    const spe = p[3];

    if (isLead && level >= 24) {
      if (has(TYPE.FLYING)) return MV_TAILWIND;
      if (has(TYPE.ELECTRIC)) return level >= 35 ? MV_DISCHARGE : MV_ELECTROWEB;
      if (has(TYPE.DARK)) return level >= 28 ? MV_SNARL : MV_FAKE_OUT;
      if (has(TYPE.ICE)) return level >= 48 ? MV_BLIZZARD : MV_ICY_WIND;
      if (has(TYPE.PSYCHIC) && spe <= 65) return MV_TRICK_ROOM;
      if (has(TYPE.BUG)) return MV_STRUGGLE;
      if (has(TYPE.ROCK) || has(TYPE.GROUND)) return MV_ROCK_SLIDE;
      if (has(TYPE.FIRE)) return level >= 38 ? MV_HEAT_WAVE : MV_PROTECT;
      if (has(TYPE.WATER)) return level >= 36 ? MV_MUDDY_WATER : MV_ICY_WIND;
      if (has(TYPE.FAIRY)) return MV_GLEAM;
      if (has(TYPE.FIGHTING)) return isBoss ? MV_WIDE_GUARD : MV_FAKE_OUT;
      if (has(TYPE.NORMAL)) return MV_FAKE_OUT;
    }
    if (isBoss && level >= 25) return MV_PROTECT;
    if (level < 24) {
      if (has(TYPE.NORMAL) || has(TYPE.DARK) || has(TYPE.FIGHTING)) return isLead ? MV_FAKE_OUT : MV_HELPING;
      if (has(TYPE.ELECTRIC)) return MV_ELECTROWEB;
      if (has(TYPE.WATER) || has(TYPE.ICE)) return MV_ICY_WIND;
      if (has(TYPE.BUG)) return MV_STRUGGLE;
      if (has(TYPE.FLYING)) return MV_AIR_CUTTER;
      return MV_HELPING;
    }
    return MV_PROTECT;
  }

  let upgradedRouteDouble = 0;
  let expandedSingleToDouble = 0;
  let upgradedBossDouble = 0;
  let curTotalTrpokeBytes = 0;
  for (let i = 0; i < trpoke.length; i++) curTotalTrpokeBytes += Math.ceil(trpoke[i].length / 4) * 4;
  // NARC header overhead: 16 + (12 + count*8) + 16 + 8
  const narcOverhead = 16 + 12 + trpoke.length * 8 + 16 + 8;

  for (let tid = 1; tid < trdata.length; tid++) {
    if (handcraftedIds.has(tid) || protectedIds.has(tid)) continue;
    const td = trdata[tid];
    const tp = trpoke[tid];
    if (!td || !tp || td.length < 16) continue;

    const fmt = td[0];
    const curBt = td[2];
    const numMon = td[3];
    if (numMon === 0 || numMon > 6) continue;
    // Preserve Triple (2) and Rotation (3) specialist trainers!
    if (curBt === 2 || curBt === 3) continue;

    const stride = fmt === 0 ? 8 : (fmt === 1 ? 16 : (fmt === 2 ? 10 : 18));
    if (numMon * stride > tp.length) continue;

    let maxLv = 0;
    for (let m = 0; m < numMon; m++) {
      const lv = tp.readUInt16LE(m * stride + 2);
      if (lv > maxLv) maxLv = lv;
    }
    // Keep very first Lv 5 tutorial fights untouched so intro script cannot break!
    if (maxLv < 7) continue;

    const className = tClassArr[td[1]] || '';
    const tName = tNamesArr[tid] || '';
    const fullName = `${className} ${tName}`;
    const isMajorBoss = /Leader|Elite Four|Champion|Colress|Ghetsis|Shadow|Zinzolin|Rival|Cynthia|Alder|Benga|Red$|Wattson|Brycen|Kahuna|N$/i.test(fullName) || numMon >= 5;

    // 3a. Expand single-mon route trainers (numMon === 1) to 2 on-concept Pokémon if in-place budget allows!
    if (numMon === 1 && curBt === 0) {
      const addedAligned = Math.ceil((stride * 2) / 4) * 4 - Math.ceil(tp.length / 4) * 4;
      if (narcOverhead + curTotalTrpokeBytes + addedAligned <= maxTrpokeBytes - 64) {
        const sp0 = tp.readUInt16LE(4);
        const lv0 = tp.readUInt16LE(2);
        const iv0 = Math.max(tp[0], Math.min(240, 48 + Math.round(lv0 * 2.4)));
        const partnerSp = pickPartnerSpecies(className, sp0, lv0);
        const partnerLv = Math.max(6, lv0 - 1);
        let mon2;
        if (fmt === 0) {
          mon2 = packFormat0Mon({ iv: iv0, abilSlot: 1, level: partnerLv, species: partnerSp });
        } else if (fmt === 1) {
          const mvA = pickDoubleMoveForMon(partnerSp, partnerLv, true, false);
          mon2 = packFormat1Mon({ iv: iv0, abilSlot: 1, level: partnerLv, species: partnerSp, moves: [mvA, MV('Tackle'), MV('Quick Attack'), MV_HELPING] });
        } else {
          const mvA = pickDoubleMoveForMon(partnerSp, partnerLv, true, false);
          mon2 = packFormat3Mon({ iv: iv0, abilSlot: 1, level: partnerLv, species: partnerSp, item: partnerLv >= 25 ? IT('Sitrus Berry') : IT('Oran Berry'), moves: [mvA, MV('Tackle'), MV('Quick Attack'), MV_PROTECT] });
        }
        trpoke[tid] = Buffer.concat([tp.subarray(0, stride), mon2]);
        td[3] = 2;
        td[2] = 1; // Double Battle!
        curTotalTrpokeBytes += addedAligned;
        expandedSingleToDouble++;
      } else {
        continue;
      }
    } else if (curBt === 0) {
      td[2] = 1; // Double Battle!
    }

    // 3b. Upgrade AI flags & progressive IVs & VGC Double Moveset IN-PLACE (0 extra bytes!)
    const targetAi = isMajorBoss || maxLv >= 50
      ? AI_DOUBLE_BOSS
      : (maxLv >= 25 ? AI_DOUBLE_MID : AI_DOUBLE_EARLY);
    td.writeUInt32LE((td.readUInt32LE(12) | targetAi) >>> 0, 12);

    const newNumMon = td[3];
    const tpBuf = trpoke[tid];
    const targetIv = isMajorBoss
      ? Math.min(255, Math.max(170, 110 + maxLv * 2))
      : Math.min(240, Math.max(60, 48 + Math.round(maxLv * 2.4)));

    for (let m = 0; m < newNumMon && (m + 1) * stride <= tpBuf.length; m++) {
      const off = m * stride;
      if (tpBuf[off] < targetIv) tpBuf[off] = targetIv;

      // Inject 1 synergistic Double Battle move into Format 1 (moves@+8) & Format 3 (moves@+10) if mon lacks one!
      if (fmt === 1 || fmt === 3) {
        const mvOff = off + (fmt === 3 ? 10 : 8);
        const curMoves = [
          tpBuf.readUInt16LE(mvOff),
          tpBuf.readUInt16LE(mvOff + 2),
          tpBuf.readUInt16LE(mvOff + 4),
          tpBuf.readUInt16LE(mvOff + 6)
        ];
        const hasDoubleTool = curMoves.some(id => SPREAD_OR_SUPPORT_SET.has(id));
        const spId = tpBuf.readUInt16LE(off + 4);
        const lv = tpBuf.readUInt16LE(off + 2);
        // Apply to Leads (m === 0 or m === 1) for all trainers, and also Protect/Spread on Bosses (m < 5)!
        if (!hasDoubleTool && (m < 2 || (isMajorBoss && m < newNumMon - 1))) {
          const addMv = pickDoubleMoveForMon(spId, lv, m === 0, isMajorBoss);
          if (addMv && !curMoves.includes(addMv)) {
            // Prefer filling an empty move slot first; otherwise replace slot 3 (last move, preserving primary STABs in slots 0-2!)
            const emptyIdx = curMoves.indexOf(0);
            const replaceIdx = emptyIdx >= 0 ? emptyIdx : 3;
            tpBuf.writeUInt16LE(addMv, mvOff + replaceIdx * 2);
          }
        }
      }
    }

    if (isMajorBoss) upgradedBossDouble++;
    else upgradedRouteDouble++;
  }

  return {
    handcraftedCount: handcraftedIds.size,
    upgradedBossDouble,
    upgradedRouteDouble,
    expandedSingleToDouble,
    estimatedTrpokeBytes: narcOverhead + curTotalTrpokeBytes
  };
}
