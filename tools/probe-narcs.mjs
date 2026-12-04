import { openRom, parseNarc, decodeGen5TextBank } from './narc.mjs';

const rom = openRom('Boundless Black 2 v1.0.8.nds');

const sysTexts = parseNarc(rom.readFileByPath('a/0/0/2'));
const storyTexts = parseNarc(rom.readFileByPath('a/0/0/3'));

console.log('a/0/0/2 count:', sysTexts.length, 'a/0/0/3 count:', storyTexts.length);

for (let idx = 0; idx < sysTexts.length; idx++) {
  const arr = decodeGen5TextBank(sysTexts[idx]);
  const sample = arr.slice(0, 6).map(s => s.replace(/\n/g, ' ')).join(' | ');
  if (
    sample.includes('Bulbasaur') ||
    sample.includes('Aspertia') ||
    sample.includes('New Bark') ||
    sample.includes('Pound') ||
    sample.includes('Youngster') ||
    sample.includes('Cheren') ||
    sample.includes('Challenge') ||
    sample.includes('Battle Style') ||
    sample.includes('Options') ||
    arr.some(s => s.includes('Johto') || s.includes('Violet City') || s.includes('Goldenrod'))
  ) {
    console.log(`[a/0/0/2 #${idx}] (${arr.length} entries):`, sample.slice(0, 140));
  }
}

const zoneNarc = parseNarc(rom.readFileByPath('a/0/0/8'));
const personalNarc = parseNarc(rom.readFileByPath('a/0/1/6'));
const trdataNarc = parseNarc(rom.readFileByPath('a/0/9/1'));
const trpokeNarc = parseNarc(rom.readFileByPath('a/0/9/2'));
const overworldNarc = parseNarc(rom.readFileByPath('a/1/2/6'));
const encNarc = parseNarc(rom.readFileByPath('a/1/2/7'));
const scriptNarc = parseNarc(rom.readFileByPath('a/0/5/6'));

console.log({
  zoneFiles: zoneNarc.length,
  zone0Size: zoneNarc[0]?.length,
  personalCount: personalNarc.length,
  personal0Size: personalNarc[0]?.length,
  trdataCount: trdataNarc.length,
  trdata1Size: trdataNarc[1]?.length,
  trpokeCount: trpokeNarc.length,
  overworldZones: overworldNarc.length,
  encCount: encNarc.length,
  enc0Size: encNarc[0]?.length,
  scriptCount: scriptNarc.length
});

rom.close();
