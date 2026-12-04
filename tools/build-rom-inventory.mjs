import fs from 'node:fs';
import { openRom, parseNarc, decodeGen5TextBank } from './narc.mjs';

const rom = openRom('Boundless Black 2 v1.0.8.nds');

const sysTexts = parseNarc(rom.readFileByPath('a/0/0/2'));
const pokeNames = decodeGen5TextBank(sysTexts[90]);
const moveNames = decodeGen5TextBank(sysTexts[403]);
const itemNames = decodeGen5TextBank(sysTexts[64]);
const placeNames = decodeGen5TextBank(sysTexts[109]);
const trNames = decodeGen5TextBank(sysTexts[382]);
const trClasses = decodeGen5TextBank(sysTexts[383]);

const optionsBank32 = decodeGen5TextBank(sysTexts[32]);
const keySystemBank67 = decodeGen5TextBank(sysTexts[67]);

// Personal table (a/0/1/6) -> species types
const personalFiles = parseNarc(rom.readFileByPath('a/0/1/6'));
const TYPE_NAMES = [
  'Normal', 'Fighting', 'Flying', 'Poison', 'Ground', 'Rock', 'Bug', 'Ghost', 'Steel',
  'Fire', 'Water', 'Grass', 'Electric', 'Psychic', 'Ice', 'Dragon', 'Dark', 'Fairy'
];
function getSpeciesInfo(speciesId) {
  const p = personalFiles[speciesId];
  if (!p || p.length < 8) return { id: speciesId, name: pokeNames[speciesId] || `#${speciesId}`, types: [] };
  const t1 = TYPE_NAMES[p[6]] || `Type#${p[6]}`;
  const t2 = TYPE_NAMES[p[7]] || `Type#${p[7]}`;
  return {
    id: speciesId,
    name: pokeNames[speciesId] || `Species#${speciesId}`,
    types: t1 === t2 ? [t1] : [t1, t2]
  };
}

// Parse ZoneData (a/0/1/2 file 0, 48 bytes per zone)
const zoneBuf = parseNarc(rom.readFileByPath('a/0/1/2'))[0];
const overworldNarc = parseNarc(rom.readFileByPath('a/1/2/6'));
const encNarc = parseNarc(rom.readFileByPath('a/1/2/7'));
const scriptNarc = parseNarc(rom.readFileByPath('a/0/5/6'));

const JOHTO_KEYWORDS = [
  'New Bark', 'Cherrygrove', 'Violet', 'Azalea', 'Goldenrod', 'Ecruteak', 'Olivine',
  'Cianwood', 'Mahogany', 'Blackthorn', 'Sprout Tower', 'Ruins of Alph', 'Union Cave',
  'Slowpoke Well', 'Ilex Forest', 'National Park', 'Burned Tower', 'Bell Tower', 'Tin Tower',
  'Whirl Islands', 'Mt. Mortar', 'Ice Path', 'Dragon\'s Den', 'Dark Cave', 'Tohjo Falls',
  'Mt. Silver', 'Lake of Rage', 'Safari Zone', 'Cliff Cave', 'Embedded Tower', 'Sinjoh',
  'Route 29', 'Route 30', 'Route 31', 'Route 32', 'Route 33', 'Route 34', 'Route 35',
  'Route 36', 'Route 37', 'Route 38', 'Route 39', 'Route 40', 'Route 41', 'Route 42',
  'Route 43', 'Route 44', 'Route 45', 'Route 46', 'Route 47', 'Route 48', 'Route 26',
  'Route 27', 'Route 28', 'Indigo Plateau'
];

const zones = [];
const zoneCount = Math.floor(zoneBuf.length / 48);
for (let z = 0; z < zoneCount; z++) {
  const off = z * 48;
  const mapType = zoneBuf[off];
  const matrixId = zoneBuf.readUInt16LE(off + 4);
  const scriptId = zoneBuf.readUInt16LE(off + 6);
  const levelScriptId = zoneBuf.readUInt16LE(off + 8);
  const textBankId = zoneBuf.readUInt16LE(off + 10);
  const encounterId = zoneBuf[off + 20];
  const entitiesId = zoneBuf.readUInt16LE(off + 22);
  const placeNameIdx = zoneBuf.readUInt16LE(off + 26) & 0x3FF;
  const placeName = placeNames[placeNameIdx] || `Place#${placeNameIdx}`;

  let npcCount = 0;
  let overworldTrainerIds = [];
  if (entitiesId < overworldNarc.length) {
    const eb = overworldNarc[entitiesId];
    if (eb && eb.length >= 8) {
      const fCount = eb[4];
      npcCount = eb[5];
      // Furniture = 20B each starting at offset 8; NPCs = 36B each after furniture
      const npcBase = 8 + fCount * 20;
      for (let n = 0; n < npcCount && npcBase + (n + 1) * 36 <= eb.length; n++) {
        const noff = npcBase + n * 36;
        const scr = eb.readUInt16LE(noff + 8);
        // In BW2 overworld NPC struct, trainer sight scripts are 3000 + trainerId (or 5000 + trainerId for second slot)
        if (scr >= 3000 && scr < 4300) overworldTrainerIds.push(scr - 3000);
        else if (scr >= 5000 && scr < 6300) overworldTrainerIds.push(scr - 5000);
      }
    }
  }

  const isJohto = JOHTO_KEYWORDS.some(k => placeName.includes(k));
  const hasWild = encounterId !== 0xFF && encounterId < encNarc.length;

  zones.push({
    zoneId: z,
    placeName,
    region: isJohto ? 'Johto' : 'Unova/Other',
    mapType,
    matrixId,
    scriptId,
    levelScriptId,
    textBankId,
    encounterId: hasWild ? encounterId : null,
    hasWild,
    entitiesId,
    npcCount,
    overworldTrainerIds
  });
}

// Parse Trainers (a/0/9/1 + a/0/9/2)
const trdataNarc = parseNarc(rom.readFileByPath('a/0/9/1'));
const trpokeNarc = parseNarc(rom.readFileByPath('a/0/9/2'));
const BATTLE_TYPES = ['Single', 'Double', 'Triple', 'Rotation'];
const trainers = [];
const battleTypeCounts = { Single: 0, Double: 0, Triple: 0, Rotation: 0, Other: 0 };

// Map trainerId -> zone placeName where encountered
const trainerToZones = new Map();
for (const z of zones) {
  for (const tid of z.overworldTrainerIds) {
    if (!trainerToZones.has(tid)) trainerToZones.set(tid, []);
    trainerToZones.get(tid).push({ zoneId: z.zoneId, placeName: z.placeName, region: z.region });
  }
}

for (let tid = 0; tid < trdataNarc.length; tid++) {
  const td = trdataNarc[tid];
  const tp = trpokeNarc[tid] || Buffer.alloc(0);
  if (!td || td.length < 20) continue;

  const format = td[0];
  const classId = td[1];
  const battleTypeCode = td[2];
  const battleType = BATTLE_TYPES[battleTypeCode] || `Other(${battleTypeCode})`;
  battleTypeCounts[BATTLE_TYPES[battleTypeCode] ? battleType : 'Other']++;

  const numPokemon = td[3];
  const items = [
    td.readUInt16LE(4),
    td.readUInt16LE(6),
    td.readUInt16LE(8),
    td.readUInt16LE(10)
  ].filter(x => x !== 0).map(x => itemNames[x] || `Item#${x}`);
  const aiFlags = td.readUInt32LE(12);
  const healer = td[16] !== 0;

  const stride = format === 0 ? 8 : format === 1 ? 16 : format === 2 ? 10 : 18;
  const party = [];
  for (let p = 0; p < numPokemon && (p + 1) * stride <= tp.length; p++) {
    const base = p * stride;
    const iv = tp[base];
    const abilGender = tp[base + 1];
    const level = tp.readUInt16LE(base + 2);
    const species = tp.readUInt16LE(base + 4);
    const form = tp.readUInt16LE(base + 6);
    let heldItem = 0;
    let moveOff = base + 8;
    if (format === 2 || format === 3) {
      heldItem = tp.readUInt16LE(base + 8);
      moveOff = base + 10;
    }
    const moves = [];
    if (format === 1 || format === 3) {
      for (let m = 0; m < 4; m++) {
        const mv = tp.readUInt16LE(moveOff + m * 2);
        if (mv !== 0) moves.push(moveNames[mv] || `Move#${mv}`);
      }
    }
    const spInfo = getSpeciesInfo(species);
    party.push({
      species,
      speciesName: spInfo.name,
      types: spInfo.types,
      form,
      level,
      iv,
      heldItem: heldItem ? (itemNames[heldItem] || `Item#${heldItem}`) : null,
      moves
    });
  }

  trainers.push({
    trainerId: tid,
    classId,
    className: trClasses[classId] || `Class#${classId}`,
    name: trNames[tid] || `Trainer#${tid}`,
    battleType,
    numPokemon,
    aiFlags,
    healer,
    items,
    locations: trainerToZones.get(tid) || [],
    party
  });
}

// Scan scripts (a/0/5/6) for AI-partner MultiTrainerBattle opcode (0x0086 in BW2: u16 partnerId, u16 foe1Id, u16 foe2Id, u16 flags)
// Let's map scriptId -> zone first
const scriptToZone = new Map();
for (const z of zones) {
  if (!scriptToZone.has(z.scriptId)) scriptToZone.set(z.scriptId, []);
  scriptToZone.get(z.scriptId).push(`${z.placeName} (zone ${z.zoneId})`);
}

const multiBattleScriptExceptions = [];
for (let sid = 0; sid < scriptNarc.length; sid++) {
  const sb = scriptNarc[sid];
  if (!sb || sb.length < 12) continue;
  for (let i = 0; i + 10 <= sb.length; i += 2) {
    const op = sb.readUInt16LE(i);
    if (op === 0x0086) {
      const allyId = sb.readUInt16LE(i + 2);
      const foe1Id = sb.readUInt16LE(i + 4);
      const foe2Id = sb.readUInt16LE(i + 6);
      const bFlags = sb.readUInt16LE(i + 8);
      if (
        allyId > 0 && allyId < trainers.length &&
        foe1Id > 0 && foe1Id < trainers.length &&
        foe2Id < trainers.length &&
        bFlags <= 3
      ) {
        const ally = trainers[allyId];
        const foe1 = trainers[foe1Id];
        const foe2 = foe2Id ? trainers[foe2Id] : null;
        // Filter out false positives from data tables by checking partner names (Hugh, Bianca, Cheren, Cynthia, Steven, etc.)
        if (['Hugh', 'Bianca', 'Cheren', 'Silver', 'Cynthia', 'Colress', 'Red', 'Lance', 'Steven', 'Alder', 'Benga', 'Iris', 'Marlon'].includes(ally.name) || ally.className.includes('Trainer')) {
          multiBattleScriptExceptions.push({
            scriptId: sid,
            offset: '0x' + i.toString(16),
            zones: scriptToZone.get(sid) || [],
            allyTrainer: `#${allyId} ${ally.className} ${ally.name} (${ally.numPokemon} mon)`,
            foe1Trainer: `#${foe1Id} ${foe1.className} ${foe1.name}`,
            foe2Trainer: foe2 ? `#${foe2Id} ${foe2.className} ${foe2.name}` : null,
            flags: bFlags
          });
        }
      }
    }
  }
}

// Identify all Gym Leaders (Unova 8 + Johto 8), Elite Four (Unova + Johto), Champions
const gymAndLeague = trainers.filter(t =>
  t.className.includes('Leader') ||
  t.className.includes('Elite Four') ||
  t.className.includes('Champion') ||
  ['Falkner', 'Bugsy', 'Whitney', 'Morty', 'Chuck', 'Jasmine', 'Pryce', 'Clair',
   'Will', 'Koga', 'Bruno', 'Karen', 'Lance', 'Red'].includes(t.name)
);

const inventory = {
  romVersion: 'Boundless Black 2 v1.0.8',
  sha256: 'dccaf33cf2cc2585b2a0d097adc0a919725f3e3d8682f2622fe48d2c2b7ab711',
  counts: {
    speciesNames: pokeNames.length,
    personalEntries: personalFiles.length,
    moves: moveNames.length,
    items: itemNames.length,
    totalZones: zones.length,
    unovaOrOtherZones: zones.filter(z => z.region !== 'Johto').length,
    johtoZones: zones.filter(z => z.region === 'Johto').length,
    zonesWithWildEncounters: zones.filter(z => z.hasWild).length,
    johtoWildZones: zones.filter(z => z.region === 'Johto' && z.hasWild).length,
    wildEncounterTables: encNarc.length,
    totalTrainers: trainers.length,
    overworldLinkedTrainers: trainerToZones.size,
    battleTypeCounts,
    aiPartnerMultiBattleScripts: multiBattleScriptExceptions.length
  },
  optionsSummary: {
    inGameOptionsBank32: optionsBank32.slice(0, 19),
    difficultyKeySystemBank67: keySystemBank67.slice(0, 16)
  },
  gymAndLeagueSummary: gymAndLeague.map(t => ({
    trainerId: t.trainerId,
    role: `${t.className} ${t.name}`,
    battleType: t.battleType,
    numPokemon: t.numPokemon,
    team: t.party.map(p => `${p.speciesName} [${p.types.join('/')}] Lv${p.level}${p.heldItem ? `@${p.heldItem}` : ''}`)
  })),
  multiBattleScriptExceptions
};

fs.writeFileSync('artifacts/rom-inventory.json', JSON.stringify(inventory, null, 2));
fs.writeFileSync('artifacts/all-trainers.json', JSON.stringify(trainers, null, 2));
fs.writeFileSync('artifacts/all-zones.json', JSON.stringify(zones, null, 2));

console.log('Updated Counts:', JSON.stringify(inventory.counts, null, 2));
console.log('AI-Partner Multi-Battle Script Exceptions:', JSON.stringify(multiBattleScriptExceptions, null, 2));
console.log('Gym & League count:', inventory.gymAndLeagueSummary.length);
for (const g of inventory.gymAndLeagueSummary.slice(0, 30)) {
  console.log(`  #${g.trainerId} ${g.role} (${g.battleType}, ${g.numPokemon}p): ${g.team.join(', ')}`);
}

rom.close();
