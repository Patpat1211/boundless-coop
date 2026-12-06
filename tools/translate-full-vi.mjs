import fs from 'node:fs';
import { openRom, parseNarc } from './narc.mjs';

const ROM_PATH = 'c:/Users/thai1/Downloads/shishi/Boundless Black 2 v1.0.8.nds';
const CACHE_PATH = 'c:/Users/thai1/Downloads/shishi/tools/vi-translation-cache.json';

// Banks in a/0/0/2 to SKIP (keep official English Pokémon/Move/Ability/Item names, proper names, foreign languages, dummy)
export const SKIP_A002_BANKS = new Set([
  // Pokémon species names / foreign species / Pokédex heights-weights / forms
  90, 458, 459, 460, 461, 462, 463, 483, 486,
  471, 472, 473, 474, 475, 476, 477, 491, 492, 493, 494,
  // Move names & Ability names & Item names (keep authentic names; descriptions ARE translated!)
  403, 488, 374, 487, 64, 481, 482,
  // Foreign language Pokédex descriptions & categories (French, German, Italian, Spanish, Japanese)
  445, 446, 447, 448, 449, 466, 467, 468, 469, 470, 490,
  // Proper human NPC / trainer first names, credits, dummy/internal IDs
  15, 37, 53, 97, 98, 180, 366, 368, 369, 382, 409,
  // EasyChat raw word lists (113..161)
  ...Array.from({ length: 49 }, (_, i) => 113 + i),
  // Real-world country / province / state Geo-net lists (419..438)
  ...Array.from({ length: 20 }, (_, i) => 419 + i),
]);

// Standalone Gen 5 text decoder (no side-effects on import!)
export function decodeBankExact(buf) {
  if (!buf || buf.length < 16) return { numSections: 0, numEntries: 0, sections: [] };
  const numSections = buf.readUInt16LE(0);
  const numEntries = buf.readUInt16LE(2);
  const sections = [];
  for (let s = 0; s < numSections; s++) {
    const secOff = buf.readUInt32LE(12 + s * 4);
    const entries = [];
    for (let i = 0; i < numEntries; i++) {
      const recOff = secOff + 4 + i * 8;
      if (recOff + 8 > buf.length) break;
      const strRelOff = buf.readUInt32LE(recOff);
      const charCount = buf.readUInt16LE(recOff + 4);
      const flags = buf.readUInt16LE(recOff + 6);
      const strOff = secOff + strRelOff;
      let key = (0x7C89 + i * 0x2983) & 0xFFFF;
      const raw = [];
      for (let j = 0; j < charCount; j++) {
        raw.push((buf.readUInt16LE(strOff + j * 2) ^ key) & 0xFFFF);
        key = ((key << 3) | (key >>> 13)) & 0xFFFF;
      }
      let codePoints = raw;
      if (raw[0] === 0xF100) {
        codePoints = [];
        let container = 0, bitCount = 0;
        for (let j = 1; j < raw.length; j++) {
          container |= (raw[j] & 0xFFFF) << bitCount;
          bitCount += 16;
          while (bitCount >= 9) {
            const c9 = container & 0x1FF;
            container >>>= 9;
            bitCount -= 9;
            if (c9 === 0x1FF) { j = raw.length; break; }
            codePoints.push(c9);
          }
        }
        codePoints.push(0xFFFF);
      }
      let text = '';
      for (let j = 0; j < codePoints.length; j++) {
        const c = codePoints[j];
        if (c === 0xFFFF) break;
        if (c === 0xFFFE) { text += '\n'; continue; }
        if (c === 0xF000) {
          const vType = codePoints[j + 1] ?? 0;
          const argCnt = codePoints[j + 2] ?? 0;
          const args = [];
          for (let a = 0; a < argCnt; a++) args.push((codePoints[j + 3 + a] ?? 0).toString(16));
          text += `{V:${vType.toString(16)}${args.length ? ':' + args.join(',') : ''}}`;
          j += 2 + argCnt;
          continue;
        }
        if (c >= 0xE000) { text += `{U:${c.toString(16)}}`; continue; }
        text += String.fromCharCode(c);
      }
      entries.push({ text, flags, origRaw: raw });
    }
    sections.push(entries);
  }
  return { numSections, numEntries, sections };
}

// Protect all {V:...} / {U:...} tags and collapse soft intra-sentence newlines for natural MT
const PAGE_SPLIT_RE = /(\{V:be0[012](?::[^}]*)?\}\n?)/g;
const TAG_RE = /(\{(?:V|U):[^}]+\})/g;

export function extractTranslatableSegments(fullText) {
  const parts = fullText.split(PAGE_SPLIT_RE);
  const segs = [];
  for (let i = 0; i < parts.length; i += 2) {
    const rawSeg = parts[i];
    if (!rawSeg) continue;
    const collapsed = rawSeg.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!/[A-Za-z]{2,}/.test(collapsed)) continue;
    // Skip pure internal tokens / garbage
    if (/^(?:dmy|dummy|NONE|PV\d+|---+|\[.*\])$/i.test(collapsed)) continue;
    segs.push(collapsed);
  }
  return segs;
}

function maskTags(text) {
  const tags = [];
  const masked = text.replace(TAG_RE, (m) => {
    const id = tags.length;
    tags.push(m);
    return `ZXQ${id}QXZ`;
  });
  return { masked, tags };
}

function unmaskAndPolish(translated, tags, origText) {
  let s = translated;
  // Restore invariant tag tokens (case-insensitive, tolerant of spaces around token)
  const seen = new Set();
  s = s.replace(/\s*zxq\s*(\d+)\s*qxz\s*/gi, (m, numStr) => {
    const idx = Number(numStr);
    if (idx >= 0 && idx < tags.length) {
      seen.add(idx);
      const lead = /^\s/.test(m) ? ' ' : '';
      const trail = /\s$/.test(m) ? ' ' : '';
      return lead + tags[idx] + trail;
    }
    return '';
  });
  // Strict integrity check: EVERY original control tag must be preserved!
  if (seen.size !== tags.length) return null;

  // Normalize punctuation to NFTR-supported ASCII / Vietnamese characters
  s = s
    .replace(/[“”„‟]/g, '"')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+([,.!?;:])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // Pokémon Vietnamese glossary cleanup for natural game feel
  s = s
    .replace(/\bTrung tâm Pokemon\b/gi, 'Trung tâm Pokémon')
    .replace(/\bPokemon\b/g, 'Pokémon')
    .replace(/\bPoké Ball\b/gi, 'Poké Ball')
    .replace(/\bQuả cầu Poké\b/gi, 'Poké Ball')
    .replace(/\bBóng Poké\b/gi, 'Poké Ball')
    .replace(/\bThủ lĩnh Phòng tập\b/gi, 'Thủ lĩnh Gym')
    .replace(/\bLãnh đạo phòng tập thể dục\b/gi, 'Thủ lĩnh Gym')
    .replace(/\bLãnh đạo phòng tập\b/gi, 'Thủ lĩnh Gym')
    .replace(/\bPhòng tập thể dục\b/gi, 'Gym')
    .replace(/\bphòng tập thể dục\b/gi, 'Gym')
    .replace(/\bPhòng tập Pokémon\b/gi, 'Pokémon Gym')
    .replace(/\bĐội Huyết tương\b/gi, 'Đội Plasma')
    .replace(/\bNhóm Plasma\b/gi, 'Đội Plasma')
    .replace(/\bĐội Plasma\b/gi, 'Đội Plasma')
    .replace(/\bngất xỉu\b/gi, 'gục ngã')
    .replace(/\bNgất xỉu\b/gi, 'Gục ngã')
    .replace(/\bSiêu hiệu quả\b/g, 'Rất hiệu quả')
    .replace(/\bsiêu hiệu quả\b/g, 'rất hiệu quả')
    .replace(/\bHuấn luyện viên\b/g, 'Trainer')
    .replace(/\bhuấn luyện viên\b/g, 'Trainer')
    .replace(/\bGiáo sư Cây Bách Xù\b/gi, 'Giáo sư Juniper')
    .replace(/\bGS\.?\s*Juniper\b/gi, 'GS. Juniper')
    .replace(/\bThành phố Castelia\b/gi, 'Thành phố Castelia')
    .replace(/\bHuy hiệu Cơ bản\b/gi, 'Huy hiệu Basic')
    .replace(/\bĐộng thái\b/g, 'Chiêu thức')
    .replace(/\bđộng thái\b/g, 'chiêu thức')
    .replace(/\bCỏ cao\b/g, 'Bãi cỏ cao')
    .replace(/\bcỏ cao\b/g, 'bãi cỏ cao')
    .replace(/\bMáy tính cá nhân\b/gi, 'PC')
    .replace(/\bChế độ thử thách\b/g, 'Chế độ Thử Thách')
    .replace(/\bKhu vực Unova\b/gi, 'vùng Unova')
    .replace(/\bVùng Unova\b/gi, 'Vùng Unova');

  // Preserve ALL-CAPS style for short uppercase menu headers (<= 24 chars, no tags)
  if (tags.length === 0 && origText.length <= 24 && origText === origText.toUpperCase() && /[A-Z]/.test(origText)) {
    s = s.toUpperCase();
  }
  return s;
}

async function translateBatch(items, attempt = 0) {
  // Use clients5.google.com/translate_a/t with repeated &q= params -> exact 1:1 JSON string array!
  const maskedList = items.map(t => maskTags(t));
  const params = new URLSearchParams();
  params.set('client', 'dict-chrome-ex');
  params.set('sl', 'en');
  params.set('tl', 'vi');
  for (const m of maskedList) params.append('q', m.masked);
  const url = `https://clients5.google.com/translate_a/t?${params.toString()}`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      if (res.status === 429 && attempt < 4) {
        await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
        return translateBatch(items, attempt + 1);
      }
      throw new Error(`HTTP ${res.status}`);
    }
    const json = await res.json();
    const arr = Array.isArray(json) ? json : [];
    const results = new Map();
    for (let idx = 0; idx < items.length && idx < arr.length; idx++) {
      const rawTx = typeof arr[idx] === 'string' ? arr[idx] : (Array.isArray(arr[idx]) ? arr[idx][0] : '');
      if (rawTx) {
        const polished = unmaskAndPolish(String(rawTx).trim(), maskedList[idx].tags, items[idx]);
        if (polished) results.set(items[idx], polished);
      }
    }
    return results;
  } catch (err) {
    if (attempt < 3) {
      await new Promise(r => setTimeout(r, 900 * (attempt + 1)));
      return translateBatch(items, attempt + 1);
    }
    return new Map();
  }
}

async function main() {
  let cache = {};
  if (fs.existsSync(CACHE_PATH)) {
    try { cache = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')); } catch {}
  }
  console.log(`Loaded existing translation cache: ${Object.keys(cache).length} entries`);

  const rom = openRom(ROM_PATH);
  const segSet = new Set();

  // 1. Collect ALL segments from a/0/0/3 (ALL 941 story/overworld/NPC/Gym/Johto dialogue banks!)
  const a3 = parseNarc(rom.readFileByPath('a/0/0/3'));
  let a3Total = 0;
  for (let bi = 0; bi < a3.length; bi++) {
    const dec = decodeBankExact(a3[bi]);
    for (const sec of dec.sections) {
      for (const ent of sec) {
        for (const seg of extractTranslatableSegments(ent.text)) {
          segSet.add(seg);
          a3Total++;
        }
      }
    }
  }
  console.log(`a/0/0/3 (Dialogues): ${a3Total} occurrences -> ${segSet.size} unique segments`);

  // 2. Collect ALL translatable segments from a/0/0/2 (UI, Battles, Descriptions, Quotes, Pokédex, Xtransceiver!)
  const a2 = parseNarc(rom.readFileByPath('a/0/0/2'));
  const beforeA2 = segSet.size;
  for (let bi = 0; bi < a2.length; bi++) {
    if (SKIP_A002_BANKS.has(bi)) continue;
    // Skip Pokéstar Studios huge movie scripts (181..260) ONLY if needed? No — check count first!
    const dec = decodeBankExact(a2[bi]);
    for (const sec of dec.sections) {
      for (const ent of sec) {
        for (const seg of extractTranslatableSegments(ent.text)) {
          segSet.add(seg);
        }
      }
    }
  }
  rom.close();
  console.log(`a/0/0/2 added ${segSet.size - beforeA2} unique segments -> Total unique: ${segSet.size}`);

  const missing = [...segSet].filter(s => !cache[s]);
  console.log(`Need to translate: ${missing.length} segments`);
  if (missing.length === 0) {
    console.log('All segments already cached!');
    return;
  }

  // Group into safe batches <= 2400 chars per request (Google Translate GET limit ~5KB encoded)
  const batches = [];
  let curBatch = [], curLen = 0;
  for (const s of missing) {
    if (curBatch.length >= 24 || (curLen + s.length > 1500 && curBatch.length > 0)) {
      batches.push(curBatch);
      curBatch = [];
      curLen = 0;
    }
    curBatch.push(s);
    curLen += s.length + 12;
  }
  if (curBatch.length) batches.push(curBatch);
  const CONC = Number(process.env.VI_CONC || 3);
  const DELAY_MS = Number(process.env.VI_DELAY_MS || 220);
  console.log(`Prepared ${batches.length} HTTP translation batches (concurrency=${CONC}, delay=${DELAY_MS}ms)...`);

  let nextIdx = 0, doneBatches = 0, translatedCount = 0;
  const startMs = Date.now();

  async function worker() {
    while (true) {
      const bi = nextIdx++;
      if (bi >= batches.length) break;
      const resMap = await translateBatch(batches[bi]);
      for (const [k, v] of resMap) {
        cache[k] = v;
        translatedCount++;
      }
      doneBatches++;
      if (doneBatches % 40 === 0 || doneBatches === batches.length) {
        const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
        console.log(`  Progress: ${doneBatches}/${batches.length} batches (${translatedCount}/${missing.length} strings, ${elapsed}s)`);
        fs.writeFileSync(CACHE_PATH, JSON.stringify(cache));
      }
      if (DELAY_MS > 0) await new Promise(r => setTimeout(r, DELAY_MS));
    }
  }

  await Promise.all(Array.from({ length: CONC }, () => worker()));
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache));

  // Retry any stragglers that failed batch parsing with smaller 5-item batches
  const retryList = [...segSet].filter(s => !cache[s]);
  if (retryList.length > 0 && retryList.length < 3000) {
    console.log(`Retrying ${retryList.length} stragglers individually/small-batch...`);
    const retryBatches = [];
    for (let i = 0; i < retryList.length; i += 4) retryBatches.push(retryList.slice(i, i + 4));
    let rIdx = 0;
    async function rWorker() {
      while (true) {
        const bi = rIdx++;
        if (bi >= retryBatches.length) break;
        const resMap = await translateBatch(retryBatches[bi]);
        for (const [k, v] of resMap) cache[k] = v;
      }
    }
    await Promise.all(Array.from({ length: 6 }, () => rWorker()));
    fs.writeFileSync(CACHE_PATH, JSON.stringify(cache));
  }

  const finalCovered = [...segSet].filter(s => !!cache[s]).length;
  console.log(`\nDONE! Translated ${finalCovered}/${segSet.size} (${((finalCovered / segSet.size) * 100).toFixed(1)}%) unique segments -> ${CACHE_PATH}`);
}

if (process.argv[1] && import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  main().catch(err => { console.error(err); process.exit(1); });
}
