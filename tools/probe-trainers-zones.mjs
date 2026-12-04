import { openRom, parseNarc, decodeGen5TextBank } from './narc.mjs';

const rom = openRom('Boundless Black 2 v1.0.8.nds');
const sysTexts = parseNarc(rom.readFileByPath('a/0/0/2'));

for (let i = 0; i < sysTexts.length; i++) {
  const t = decodeGen5TextBank(sysTexts[i]);
  if (t.some(s => s.includes('Challenge Mode') || s.includes('Easy Mode') || s.includes('Battle Style') || s.includes('Text Speed'))) {
    console.log(`Options/Mode candidate bank #${i} (${t.length}):`, t.slice(0, 40));
  }
  if (i === 382 || i === 64 || i === 109) {
    console.log(`Bank #${i} (${t.length}):`, t.slice(0, 15), '... tail:', t.slice(-15));
  }
}

const zoneDataNarc = parseNarc(rom.readFileByPath('a/0/1/2'));
console.log('a/0/1/2 files:', zoneDataNarc.length, 'file0 len:', zoneDataNarc[0]?.length, 'zones if 48B:', zoneDataNarc[0]?.length / 48);

const trdata = parseNarc(rom.readFileByPath('a/0/9/1'));
const trpoke = parseNarc(rom.readFileByPath('a/0/9/2'));
const trNames = decodeGen5TextBank(sysTexts[382]);
const trClasses = decodeGen5TextBank(sysTexts[383]);
const pokeNames = decodeGen5TextBank(sysTexts[90]);

for (const tid of [1, 2, 6, 20, 154, 155, 156, 157]) {
  const td = trdata[tid];
  const tp = trpoke[tid];
  console.log(`Trainer #${tid} (${trClasses[td[1]]} ${trNames[tid]}):`, {
    format: td[0],
    classId: td[1],
    battleType: td[2],
    numPokemon: td[3],
    item1: td.readUInt16LE(4),
    aiFlags: td.readUInt32LE(12),
    healer: td[16],
    money: td[17],
    prize: td.readUInt16LE(18),
    trpokeLen: tp?.length,
    trpokeHex: tp?.toString('hex')
  });
}

rom.close();
