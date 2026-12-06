/**
 * Crisp, Baseline-Locked Vietnamese NFTR Font Patcher for Pokémon Boundless Black 2 (a/0/2/3[0, 1, 2])
 *
 * Design guarantees:
 * 1. SACRED BASELINE: Never shifts any letter below its native baseline (Font[0]=row 11, Font[2]=row 9, Font[1]=row 6/7).
 *    For tall uppercase letters with stacked marks (Ấ, Ầ, Ẩ, Ẫ, Ắ, Ằ, Ẳ, Ẵ, Ế, Ề, Ể, Ễ, Ố, Ồ, Ổ, Ỗ),
 *    compresses the uppercase stem vertically by 1-2px from the top (matching Nintendo's own Â/Ê/Ô design!).
 * 2. RAZOR-SHARP DIACRITICS: Selective 1px right-only shadow on diacritics in Font[0]/Font[2] and zero shadow
 *    on Font[1] (10x10) / under-dots, eliminating all muddy blobs and vertical line-bleeding.
 * 3. EXACT ADVANCE WIDTHS: Recomputes [left, glyphWidth, charAdvance] from true ink+shadow bounds so
 *    ơ/ư/đ/Đ/ỉ/ĩ/ị never collide with neighboring characters or leave awkward gaps.
 * 4. ZERO EXTRA BYTES: Repurposes 102 unused high-CJK Kanji slots in type=2 PAMC (sorted ascending for DS binary search).
 */

export const VI_SPECS = [
  // Lowercase (51)
  ['ă', 'a', 'breve', ''], ['ắ', 'a', 'breve', 'acute'], ['ằ', 'a', 'breve', 'grave'],
  ['ẳ', 'a', 'breve', 'hook'], ['ẵ', 'a', 'breve', 'tilde'], ['ặ', 'a', 'breve', 'dot'],
  ['ả', 'a', '', 'hook'], ['ã', 'a', '', 'tilde'], ['ạ', 'a', '', 'dot'],
  ['ấ', 'a', 'circ', 'acute'], ['ầ', 'a', 'circ', 'grave'], ['ẩ', 'a', 'circ', 'hook'],
  ['ẫ', 'a', 'circ', 'tilde'], ['ậ', 'a', 'circ', 'dot'],
  ['đ', 'd', 'bar', ''],
  ['ẻ', 'e', '', 'hook'], ['ẽ', 'e', '', 'tilde'], ['ẹ', 'e', '', 'dot'],
  ['ế', 'e', 'circ', 'acute'], ['ề', 'e', 'circ', 'grave'], ['ể', 'e', 'circ', 'hook'],
  ['ễ', 'e', 'circ', 'tilde'], ['ệ', 'e', 'circ', 'dot'],
  ['ỉ', 'i', '', 'hook'], ['ĩ', 'i', '', 'tilde'], ['ị', 'i', '', 'dot'],
  ['ỏ', 'o', '', 'hook'], ['õ', 'o', '', 'tilde'], ['ọ', 'o', '', 'dot'],
  ['ố', 'o', 'circ', 'acute'], ['ồ', 'o', 'circ', 'grave'], ['ổ', 'o', 'circ', 'hook'],
  ['ỗ', 'o', 'circ', 'tilde'], ['ộ', 'o', 'circ', 'dot'],
  ['ơ', 'o', 'horn', ''], ['ớ', 'o', 'horn', 'acute'], ['ờ', 'o', 'horn', 'grave'],
  ['ở', 'o', 'horn', 'hook'], ['ỡ', 'o', 'horn', 'tilde'], ['ợ', 'o', 'horn', 'dot'],
  ['ủ', 'u', '', 'hook'], ['ũ', 'u', '', 'tilde'], ['ụ', 'u', '', 'dot'],
  ['ư', 'u', 'horn', ''], ['ứ', 'u', 'horn', 'acute'], ['ừ', 'u', 'horn', 'grave'],
  ['ử', 'u', 'horn', 'hook'], ['ữ', 'u', 'horn', 'tilde'], ['ự', 'u', 'horn', 'dot'],
  ['ỳ', 'y', '', 'grave'], ['ỷ', 'y', '', 'hook'], ['ỹ', 'y', '', 'tilde'], ['ỵ', 'y', '', 'dot'],
  // Uppercase (51)
  ['Ă', 'A', 'breve', ''], ['Ắ', 'A', 'breve', 'acute'], ['Ằ', 'A', 'breve', 'grave'],
  ['Ẳ', 'A', 'breve', 'hook'], ['Ẵ', 'A', 'breve', 'tilde'], ['Ặ', 'A', 'breve', 'dot'],
  ['Ả', 'A', '', 'hook'], ['Ã', 'A', '', 'tilde'], ['Ạ', 'A', '', 'dot'],
  ['Ấ', 'A', 'circ', 'acute'], ['Ầ', 'A', 'circ', 'grave'], ['Ẩ', 'A', 'circ', 'hook'],
  ['Ẫ', 'A', 'circ', 'tilde'], ['Ậ', 'A', 'circ', 'dot'],
  ['Đ', 'D', 'bar', ''],
  ['Ẻ', 'E', '', 'hook'], ['Ẽ', 'E', '', 'tilde'], ['Ẹ', 'E', '', 'dot'],
  ['Ế', 'E', 'circ', 'acute'], ['Ề', 'E', 'circ', 'grave'], ['Ể', 'E', 'circ', 'hook'],
  ['Ễ', 'E', 'circ', 'tilde'], ['Ệ', 'E', 'circ', 'dot'],
  ['Ỉ', 'I', '', 'hook'], ['Ĩ', 'I', '', 'tilde'], ['Ị', 'I', '', 'dot'],
  ['Ỏ', 'O', '', 'hook'], ['Õ', 'O', '', 'tilde'], ['Ọ', 'O', '', 'dot'],
  ['Ố', 'O', 'circ', 'acute'], ['Ồ', 'O', 'circ', 'grave'], ['Ổ', 'O', 'circ', 'hook'],
  ['Ỗ', 'O', 'circ', 'tilde'], ['Ộ', 'O', 'circ', 'dot'],
  ['Ơ', 'O', 'horn', ''], ['Ớ', 'O', 'horn', 'acute'], ['Ờ', 'O', 'horn', 'grave'],
  ['Ở', 'O', 'horn', 'hook'], ['Ỡ', 'O', 'horn', 'tilde'], ['Ợ', 'O', 'horn', 'dot'],
  ['Ủ', 'U', '', 'hook'], ['Ũ', 'U', '', 'tilde'], ['Ụ', 'U', '', 'dot'],
  ['Ư', 'U', 'horn', ''], ['Ứ', 'U', 'horn', 'acute'], ['Ừ', 'U', 'horn', 'grave'],
  ['Ử', 'U', 'horn', 'hook'], ['Ữ', 'U', 'horn', 'tilde'], ['Ự', 'U', 'horn', 'dot'],
  ['Ỳ', 'Y', '', 'grave'], ['Ỷ', 'Y', '', 'hook'], ['Ỹ', 'Y', '', 'tilde'], ['Ỵ', 'Y', '', 'dot']
];

export function parseNftrMap(buf) {
  const fnifOff = buf.readUInt16LE(12);
  const plgcPayload = buf.readUInt32LE(fnifOff + 16);
  const pamcPayload = buf.readUInt32LE(fnifOff + 24);
  const cellW = buf[plgcPayload + 0];
  const cellH = buf[plgcPayload + 1];
  const cellSize = buf.readUInt16LE(plgcPayload + 2);
  const bpp = buf[plgcPayload + 6];
  const glyphsBase = plgcPayload + 8;

  const charToGlyph = new Map();
  let pamcType2Off = 0;
  let cur = pamcPayload;
  while (cur && cur < buf.length) {
    const cFirst = buf.readUInt16LE(cur + 0);
    const cLast = buf.readUInt16LE(cur + 2);
    const cType = buf.readUInt16LE(cur + 4);
    const next = buf.readUInt32LE(cur + 8);
    if (cType === 0) {
      const gStart = buf.readUInt16LE(cur + 12);
      for (let c = cFirst; c <= cLast; c++) charToGlyph.set(c, gStart + (c - cFirst));
    } else if (cType === 1) {
      for (let c = cFirst; c <= cLast; c++) {
        const g = buf.readUInt16LE(cur + 12 + (c - cFirst) * 2);
        if (g !== 0xFFFF) charToGlyph.set(c, g);
      }
    } else if (cType === 2) {
      pamcType2Off = cur;
      const cnt = buf.readUInt16LE(cur + 12);
      for (let k = 0; k < cnt; k++) {
        charToGlyph.set(buf.readUInt16LE(cur + 14 + k * 4), buf.readUInt16LE(cur + 14 + k * 4 + 2));
      }
    }
    cur = next;
  }
  return { cellW, cellH, cellSize, bpp, glyphsBase, pamcType2Off, charToGlyph };
}

export function readNftrGlyph(buf, meta, gIdx) {
  const { cellW, cellH, cellSize, bpp, glyphsBase } = meta;
  const off = glyphsBase + gIdx * cellSize;
  const widths = [buf.readInt8(off), buf[off + 1], buf[off + 2]];
  const pxOff = off + 3;
  const grid = Array.from({ length: cellH }, () => new Uint8Array(cellW));
  let bitPos = 0;
  for (let y = 0; y < cellH; y++) {
    for (let x = 0; x < cellW; x++) {
      const byteIdx = pxOff + (bitPos >> 3);
      const shift = 6 - (bitPos & 7);
      grid[y][x] = (buf[byteIdx] >> shift) & 3;
      bitPos += bpp;
    }
  }
  return { widths, grid };
}

function writeNftrGlyph(buf, meta, gIdx, widths, grid) {
  const { cellW, cellH, cellSize, bpp, glyphsBase } = meta;
  const off = glyphsBase + gIdx * cellSize;
  buf.writeInt8(Math.max(-128, Math.min(127, widths[0])), off);
  buf[off + 1] = Math.max(0, Math.min(cellW, widths[1]));
  buf[off + 2] = Math.max(1, Math.min(cellW + 1, widths[2]));
  const pxOff = off + 3;
  buf.fill(0, pxOff, off + cellSize);
  let bitPos = 0;
  for (let y = 0; y < cellH; y++) {
    for (let x = 0; x < cellW; x++) {
      const val = grid[y][x] & 3;
      if (val) {
        const byteIdx = pxOff + (bitPos >> 3);
        const shift = 6 - (bitPos & 7);
        buf[byteIdx] |= (val << shift);
      }
      bitPos += bpp;
    }
  }
}

/**
 * Measure ink bounds (val === 1) and full visible bounds (val === 1 || val === 2)
 */
function measureBounds(grid, cellW, cellH) {
  let minX = cellW, maxX = -1, minY = cellH, maxY = -1;
  let fullMinX = cellW, fullMaxX = -1;
  for (let y = 0; y < cellH; y++) {
    for (let x = 0; x < cellW; x++) {
      const v = grid[y][x];
      if (v === 1) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      if (v === 1 || v === 2) {
        if (x < fullMinX) fullMinX = x;
        if (x > fullMaxX) fullMaxX = x;
      }
    }
  }
  return { minX, maxX, minY, maxY, fullMinX, fullMaxX };
}

/**
 * Compress an uppercase glyph from the top by `shrinkPx` rows WHILE KEEPING ITS BASELINE 100% LOCKED!
 * Removes interior uniform stem rows so top/crossbar/bottom remain razor-sharp.
 */
function compressUppercaseKeepBaseline(grid, cellW, cellH, shrinkPx) {
  if (shrinkPx <= 0) return grid;
  const b = measureBounds(grid, cellW, cellH);
  const inkH = b.maxY - b.minY + 1;
  if (inkH <= 5) return grid;

  // Pick interior rows to drop (just below top cap & just above bottom foot, never top/bottom/crossbar)
  const dropSet = new Set();
  const candRows = [
    b.minY + 2,
    b.maxY - 2,
    b.minY + 1,
    b.maxY - 1
  ];
  // Prefer rows that look most similar to their neighbor (vertical stems!)
  const scored = [];
  for (let y = b.minY + 1; y <= b.maxY - 1; y++) {
    let diff = 0;
    for (let x = 0; x < cellW; x++) {
      if ((grid[y][x] === 1) !== (grid[y + 1][x] === 1)) diff++;
    }
    scored.push({ y, diff });
  }
  scored.sort((a, b2) => a.diff - b2.diff || candRows.indexOf(a.y) - candRows.indexOf(b2.y));
  for (const s of scored) {
    if (dropSet.size >= shrinkPx) break;
    // Avoid dropping two adjacent rows if possible
    if (dropSet.size === 0 || !dropSet.has(s.y - 1)) dropSet.add(s.y);
  }
  for (const s of scored) {
    if (dropSet.size >= shrinkPx) break;
    dropSet.add(s.y);
  }

  // Rebuild ink-only rows bottom-aligned to b.maxY, then regenerate clean DS shadow!
  const keptInkRows = [];
  for (let y = b.minY; y <= b.maxY; y++) {
    if (!dropSet.has(y)) keptInkRows.push(y);
  }
  const out = Array.from({ length: cellH }, () => new Uint8Array(cellW));
  const newMinY = b.maxY - keptInkRows.length + 1;
  for (let i = 0; i < keptInkRows.length; i++) {
    const srcY = keptInkRows[i];
    const dstY = newMinY + i;
    for (let x = 0; x < cellW; x++) {
      if (grid[srcY][x] === 1) out[dstY][x] = 1;
    }
  }
  // Re-apply clean Nintendo DS drop-shadow (right + bottom) for the compressed base letter
  for (let y = 0; y < cellH; y++) {
    for (let x = 0; x < cellW; x++) {
      if (out[y][x] === 1) {
        if (x + 1 < cellW && out[y][x + 1] === 0) out[y][x + 1] = 2;
        if (y + 1 < cellH && out[y + 1][x] === 0) out[y + 1][x] = 2;
      }
    }
  }
  return out;
}

/**
 * Shift glyph horizontally by dx pixels (clamped cleanly inside [0, cellW-1])
 */
function shiftGridX(grid, cellW, cellH, dx) {
  if (dx === 0) return grid;
  const out = Array.from({ length: cellH }, () => new Uint8Array(cellW));
  for (let y = 0; y < cellH; y++) {
    for (let x = 0; x < cellW; x++) {
      const nx = x + dx;
      if (nx >= 0 && nx < cellW) out[y][nx] = grid[y][x];
    }
  }
  return out;
}

/**
 * Stamp razor-sharp diacritic pixels.
 * shadowMode: 'none' (tiny 10x10 / under-dots), 'right' (crisp 1px right shadow, zero vertical bleed!), 'full' (bar/horn)
 */
function stampMark(grid, cellW, cellH, pts, shadowMode = 'right') {
  for (const [x, y] of pts) {
    if (x >= 0 && x < cellW && y >= 0 && y < cellH) {
      grid[y][x] = 1;
    }
  }
  if (shadowMode === 'none') return;
  for (const [x, y] of pts) {
    if (x + 1 < cellW && y >= 0 && y < cellH && grid[y][x + 1] === 0) {
      grid[y][x + 1] = 2;
    }
    if (shadowMode === 'full' && x >= 0 && x < cellW && y + 1 < cellH && grid[y + 1][x] === 0) {
      grid[y + 1][x] = 2;
    }
  }
}

export function patchNftrVietnameseCrisp(origBuf) {
  const buf = Buffer.from(origBuf);
  const meta = parseNftrMap(buf);
  const { cellW, cellH, pamcType2Off, charToGlyph } = meta;
  if (!pamcType2Off) throw new Error('NFTR missing type=2 PAMC');

  const isTiny10 = cellH <= 10;   // Font[1]: 10x10
  const isMid13 = cellH === 13;   // Font[2]: 11x13
  const isMain15 = cellH >= 15;   // Font[0]: 12x15

  function synthesize(baseChar, shapeMod, toneMod) {
    const baseIdx = charToGlyph.get(baseChar.charCodeAt(0));
    const { widths, grid: origGrid } = readNftrGlyph(buf, meta, baseIdx);
    let grid = origGrid.map(r => new Uint8Array(r));
    const isUpper = baseChar === baseChar.toUpperCase();
    const isNarrowI = baseChar === 'i' || baseChar === 'I';
    const hasTopShape = shapeMod === 'breve' || shapeMod === 'circ';
    const hasTopTone = toneMod && toneMod !== 'dot';
    const stacked = hasTopShape && hasTopTone;

    // 1. Remove native dot on lowercase 'i' when adding a top tone mark
    if (baseChar === 'i' && hasTopTone) {
      const b0 = measureBounds(grid, cellW, cellH);
      for (let y = b0.minY; y <= Math.min(cellH - 1, b0.minY + 1); y++) {
        for (let x = 0; x < cellW; x++) grid[y][x] = 0;
      }
      // Clear lingering shadow right under the removed dot
      const clearRow = b0.minY + 2;
      if (clearRow < cellH) {
        for (let x = 0; x < cellW; x++) if (grid[clearRow][x] === 2) grid[clearRow][x] = 0;
      }
    }

    // 2. For narrow 'i'/'I' with wide marks (hook/tilde), shift 1px right so left pixel doesn't clip at x=0
    if (isNarrowI && (toneMod === 'hook' || toneMod === 'tilde')) {
      const b0 = measureBounds(grid, cellW, cellH);
      if (b0.minX === 0 && b0.maxX + 2 < cellW) {
        grid = shiftGridX(grid, cellW, cellH, 1);
      }
    }

    // 3. Compress tall uppercase bodies slightly from the top ONLY when needed — NEVER shift baseline down!
    let b = measureBounds(grid, cellW, cellH);
    const reqHead = isTiny10
      ? (hasTopShape || hasTopTone ? 2 : 0)
      : isMid13
        ? (stacked ? 4 : (hasTopShape || hasTopTone ? 3 : 0))
        : (stacked ? 5 : (hasTopShape || hasTopTone ? 3 : 0));

    if (reqHead > 0 && b.minY < reqHead) {
      const shrink = Math.min(reqHead - b.minY, isTiny10 ? 1 : 2);
      if (shrink > 0) {
        grid = compressUppercaseKeepBaseline(grid, cellW, cellH, shrink);
        b = measureBounds(grid, cellW, cellH);
      }
    }

    const baseMinY = b.minY;
    const baseMaxY = b.maxY;
    const cx = Math.floor((b.minX + b.maxX) / 2);
    const markShadow = isTiny10 ? 'none' : 'right';

    // 4. Letter shape modifiers: bar (đ/Đ), horn (ơ/ư/Ơ/Ư), breve (ă/Ă), circumflex (â/ê/ô)
    let shapeTopY = baseMinY;
    if (shapeMod === 'bar') {
      if (isUpper) {
        // Đ: shift D 1px right so bar extends cleanly 1px left of vertical stem
        if (b.minX === 0 && b.fullMaxX + 1 < cellW) {
          grid = shiftGridX(grid, cellW, cellH, 1);
          b = measureBounds(grid, cellW, cellH);
        }
        const midY = Math.floor((b.minY + b.maxY) / 2);
        const sx = Math.max(1, b.minX);
        stampMark(grid, cellW, cellH, [[sx - 1, midY], [sx, midY], [sx + 1, midY]], isTiny10 ? 'none' : 'full');
      } else {
        // đ: crisp 3px crossbar right across upper ascender of d
        const barY = Math.min(b.maxY - 3, b.minY + 1);
        const rx = b.maxX;
        const pts = [[rx - 1, barY], [rx, barY]];
        if (rx + 1 < cellW) pts.push([rx + 1, barY]);
        stampMark(grid, cellW, cellH, pts, isTiny10 ? 'none' : 'right');
      }
    } else if (shapeMod === 'horn') {
      // ơ / ư / Ơ / Ư: clean 2px whisker outside top-right corner (never collides with top tone marks!)
      const hx = Math.min(cellW - 2, b.maxX + 1);
      const hy = Math.max(1, b.minY);
      stampMark(grid, cellW, cellH, [[hx, hy], [Math.min(cellW - 1, hx + 1), hy - 1]], isTiny10 ? 'none' : 'right');
    } else if (shapeMod === 'breve') {
      // ă / Ă: crisp 3px wide u-cup 1px above letter
      const by = Math.max(1, baseMinY - 2);
      shapeTopY = by - 1;
      stampMark(grid, cellW, cellH, [
        [Math.max(0, cx - 1), by - 1],
        [cx, by],
        [Math.min(cellW - 1, cx + 1), by - 1]
      ], markShadow);
    } else if (shapeMod === 'circ') {
      // â / ê / ô / Â / Ê / Ô: crisp 3px wide ^ hat 1px above letter
      const by = Math.max(1, baseMinY - 2);
      shapeTopY = by - 1;
      stampMark(grid, cellW, cellH, [
        [Math.max(0, cx - 1), by],
        [cx, by - 1],
        [Math.min(cellW - 1, cx + 1), by]
      ], markShadow);
    }

    // 5. Tone marks (acute, grave, hook, tilde, dot)
    if (toneMod === 'dot') {
      // Nặng: crisp 1px dot cleanly below baseline (no bottom shadow so it NEVER touches next line!)
      let dotY = Math.min(cellH - 1, baseMaxY + (isTiny10 ? 1 : 2));
      let dotX = cx;
      if (baseChar === 'y') {
        dotY = Math.min(cellH - 1, baseMaxY);
        dotX = Math.max(0, b.minX + 1);
        if (grid[dotY][dotX] === 1 && dotX + 1 < cellW) dotX++;
      }
      if (dotY < cellH) {
        grid[dotY][dotX] = 1;
        if (!isTiny10 && dotX + 1 < cellW && grid[dotY][dotX + 1] === 0) grid[dotY][dotX + 1] = 2;
      }
    } else if (hasTopTone) {
      if (stacked) {
        // STACKED TONE + (^ or ˘): tucked cleanly beside/above peak so BOTH marks stay sharp!
        const peakY = shapeTopY;
        if (toneMod === 'acute') {
          const ax = Math.min(cellW - 2, cx + 2);
          const ay = Math.max(0, peakY - 1);
          stampMark(grid, cellW, cellH, [[ax, ay], [ax - 1, ay + 1]], 'none');
        } else if (toneMod === 'grave') {
          if (cx < 2 && b.fullMaxX + 1 < cellW) {
            grid = shiftGridX(grid, cellW, cellH, 1);
            const gx = Math.max(1, cx);
            const gy = Math.max(0, peakY - 1);
            stampMark(grid, cellW, cellH, [[gx - 1, gy], [gx, gy + 1]], 'none');
          } else {
            const gx = Math.max(1, cx - 1);
            const gy = Math.max(0, peakY - 1);
            stampMark(grid, cellW, cellH, [[gx - 1, gy], [gx, gy + 1]], 'none');
          }
        } else if (toneMod === 'hook') {
          const hx = Math.min(cellW - 2, cx + 1);
          const hy = Math.max(0, peakY - 2);
          stampMark(grid, cellW, cellH, [[hx, hy], [hx + 1, hy], [hx, hy + 1]], 'none');
        } else if (toneMod === 'tilde') {
          const ty = Math.max(0, peakY - 2);
          const tx = Math.max(1, Math.min(cellW - 3, cx));
          stampMark(grid, cellW, cellH, [[tx - 1, ty + 1], [tx, ty], [tx + 1, ty + 1], [tx + 2, ty]], 'none');
        }
      } else {
        // SINGLE TOP TONE (no ^/˘): clean 1px gap above letter ink (offset 1px left on horn vowels so zero horn touch!)
        const ty = Math.max(0, baseMinY - (isTiny10 ? 2 : 3));
        const tcx = shapeMod === 'horn' ? Math.max(1, cx - 1) : cx;
        if (toneMod === 'acute') {
          const ax = Math.min(cellW - 2, tcx + 1);
          stampMark(grid, cellW, cellH, [[ax, ty], [ax - 1, ty + 1]], markShadow);
        } else if (toneMod === 'grave') {
          const gx = Math.max(1, tcx);
          stampMark(grid, cellW, cellH, [[gx - 1, ty], [gx, ty + 1]], markShadow);
        } else if (toneMod === 'hook') {
          // Airy, unmistakable 3-pixel Vietnamese dấu hỏi
          const hx = Math.max(1, Math.min(cellW - 2, tcx));
          stampMark(grid, cellW, cellH, [[hx - 1, ty], [hx, ty], [hx, ty + 1]], 'none');
        } else if (toneMod === 'tilde') {
          const tx = Math.max(1, Math.min(cellW - 3, tcx));
          stampMark(grid, cellW, cellH, [[tx - 1, ty + 1], [tx, ty], [tx + 1, ty + 1], [tx + 2, ty]], markShadow);
        }
      }
    }

    // 6. Recompute EXACT advance & glyph width so NO character ever overlaps or leaves awkward gaps!
    const finalB = measureBounds(grid, cellW, cellH);
    const trueGlyphW = Math.min(cellW, Math.max(widths[1], finalB.fullMaxX + 1));
    // Add 1px breathing room when horn/bar/wide diacritic extends past original width
    let trueAdv = Math.max(widths[2], trueGlyphW);
    if (shapeMod === 'horn' || (shapeMod === 'bar' && isUpper) || finalB.maxX >= trueAdv) {
      trueAdv = Math.min(cellW, Math.max(trueAdv, finalB.maxX + 2));
    }
    const newW = [widths[0], trueGlyphW, trueAdv];
    return { widths: newW, grid };
  }

  // Read all entries from PAMC type=2
  const cnt = buf.readUInt16LE(pamcType2Off + 12);
  const entries = [];
  for (let k = 0; k < cnt; k++) {
    entries.push({
      code: buf.readUInt16LE(pamcType2Off + 14 + k * 4),
      glyph: buf.readUInt16LE(pamcType2Off + 14 + k * 4 + 2)
    });
  }

  const toInject = VI_SPECS.filter(([ch]) => !charToGlyph.has(ch.charCodeAt(0)));
  const donorIndices = [];
  for (let k = entries.length - 1; k >= 0 && donorIndices.length < toInject.length; k--) {
    if (entries[k].code >= 0x8E00 && entries[k].code <= 0x9FA0) {
      donorIndices.push(k);
    }
  }
  if (donorIndices.length < toInject.length) {
    throw new Error(`Not enough donor Kanji slots: ${donorIndices.length} < ${toInject.length}`);
  }

  for (let i = 0; i < toInject.length; i++) {
    const [ch, baseChar, shapeMod, toneMod] = toInject[i];
    const donorPos = donorIndices[i];
    const targetGlyphIdx = entries[donorPos].glyph;
    const { widths, grid } = synthesize(baseChar, shapeMod, toneMod);
    writeNftrGlyph(buf, meta, targetGlyphIdx, widths, grid);
    entries[donorPos].code = ch.charCodeAt(0);
  }

  // Sort type=2 PAMC ascending by charCode for DS binary search!
  entries.sort((a, b) => a.code - b.code);
  for (let k = 0; k < cnt; k++) {
    buf.writeUInt16LE(entries[k].code, pamcType2Off + 14 + k * 4);
    buf.writeUInt16LE(entries[k].glyph, pamcType2Off + 14 + k * 4 + 2);
  }

  // Also return exact char->advanceWidth map for pixel-perfect Vietnamese text wrapping!
  const updatedMeta = parseNftrMap(buf);
  const advanceMap = new Map();
  for (const [code, gIdx] of updatedMeta.charToGlyph) {
    const off = updatedMeta.glyphsBase + gIdx * updatedMeta.cellSize;
    advanceMap.set(code, buf[off + 2]);
  }
  return { buf, injected: toInject.length, advanceMap };
}
