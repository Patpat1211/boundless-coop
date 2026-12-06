/**
 * Authentic Boundless Black 2 Overworld Sprite Renderer (Real ROM BTX0 Decoder)
 * Decodes genuine Nate (a/0/4/8[7]), Rosa (a/0/4/8[10]), and ALL 1,000+ Following Pokémon
 * (including Regional Forms & Shinies via live RAM 0x20F356 btxIdx!) directly from the user's loaded ROM.
 * Zero copyrighted assets bundled; crisp pixel-perfect 1:1 DS Top-Screen (256x192) projection & Z-depth sorting.
 */

const NATE_BTX = 7;
const ROSA_BTX = 10;

// btxIdx -> { state: 'loading' | 'ready' | 'error', w, h, frames: HTMLCanvasElement[] }
const btxBank = new Map();
const peerInterp = new Map(); // playerId -> { x, z, zoneId, animTick, fx, fz, fdir, trail: [{x,z,dir}] }

/**
 * Decode Nintendo DS NITRO BTX0 texture container (4bpp fmt 3 / 8bpp fmt 4 / 2bpp fmt 2)
 * into an array of crisp transparent HTMLCanvasElement frames.
 */
export function decodeBtx0ToCanvases(bytes) {
  if (!bytes || bytes.byteLength < 64) return null;
  if (bytes[0] !== 0x42 || bytes[1] !== 0x54 || bytes[2] !== 0x58 || bytes[3] !== 0x30) return null; // "BTX0"
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const t0 = dv.getUint32(16, true);
  if (t0 + 60 > bytes.byteLength) return null;

  const texInfo = t0 + dv.getUint16(t0 + 14, true);
  const texData = t0 + dv.getUint32(t0 + 20, true);
  const palInfo = t0 + dv.getUint16(t0 + 52, true);
  const palData = t0 + dv.getUint32(t0 + 56, true);

  if (texInfo + 8 > bytes.byteLength || palInfo + 8 > bytes.byteLength) return null;

  // Read palette dictionary entry 0 (mask & 0x1FFF before << 3 per NNS_G3dResDict)
  const palDataHdr = palInfo + dv.getUint16(palInfo + 6, true);
  const palRel = (dv.getUint16(palDataHdr + 4, true) & 0x1FFF) << 3;
  const palOff = palData + palRel;
  if (palOff + 32 > bytes.byteLength) return null;

  const palR = new Uint8Array(256);
  const palG = new Uint8Array(256);
  const palB = new Uint8Array(256);
  const palA = new Uint8Array(256);
  const maxCols = Math.min(256, Math.floor((bytes.byteLength - palOff) / 2));
  for (let i = 0; i < maxCols; i++) {
    const c = dv.getUint16(palOff + i * 2, true);
    palR[i] = ((c & 31) * 255 / 31) | 0;
    palG[i] = (((c >> 5) & 31) * 255 / 31) | 0;
    palB[i] = (((c >> 10) & 31) * 255 / 31) | 0;
    palA[i] = i === 0 ? 0 : 255;
  }

  const frameCount = bytes[texInfo + 1];
  const texDataHdr = texInfo + dv.getUint16(texInfo + 6, true);
  const entrySize = dv.getUint16(texDataHdr, true);
  const entriesOff = texDataHdr + 4;
  if (frameCount === 0 || entrySize < 4) return null;

  const frames = [];
  let frameW = 32;
  let frameH = 32;

  for (let fi = 0; fi < frameCount; fi++) {
    const eOff = entriesOff + fi * entrySize;
    if (eOff + 4 > bytes.byteLength) break;
    const p = dv.getUint32(eOff, true);
    const imgOff = texData + ((p & 0xFFFF) << 3);
    const w = 8 << ((p >>> 20) & 7);
    const h = 8 << ((p >>> 23) & 7);
    const fmt = (p >>> 26) & 7;
    if (fi === 0) { frameW = w; frameH = h; }

    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    const imgData = ctx.createImageData(w, h);
    const px = imgData.data;
    const total = w * h;

    if (fmt === 3) {
      // 4bpp (16 colors) — standard BW2 overworld trainer & follower format
      for (let i = 0; i < total; i++) {
        const bOff = imgOff + (i >> 1);
        if (bOff >= bytes.byteLength) break;
        const byte = bytes[bOff];
        const idx = (i & 1) ? (byte >> 4) : (byte & 0x0F);
        const o = i << 2;
        px[o] = palR[idx];
        px[o + 1] = palG[idx];
        px[o + 2] = palB[idx];
        px[o + 3] = palA[idx];
      }
    } else if (fmt === 4) {
      // 8bpp (256 colors)
      for (let i = 0; i < total; i++) {
        const bOff = imgOff + i;
        if (bOff >= bytes.byteLength) break;
        const idx = bytes[bOff];
        const o = i << 2;
        px[o] = palR[idx];
        px[o + 1] = palG[idx];
        px[o + 2] = palB[idx];
        px[o + 3] = palA[idx];
      }
    } else if (fmt === 2) {
      // 2bpp (4 colors)
      for (let i = 0; i < total; i++) {
        const bOff = imgOff + (i >> 2);
        if (bOff >= bytes.byteLength) break;
        const idx = (bytes[bOff] >> ((i & 3) * 2)) & 0x03;
        const o = i << 2;
        px[o] = palR[idx];
        px[o + 1] = palG[idx];
        px[o + 2] = palB[idx];
        px[o + 3] = palA[idx];
      }
    }

    ctx.putImageData(imgData, 0, 0);
    frames.push(c);
  }

  return frames.length > 0 ? { w: frameW, h: frameH, frames } : null;
}

function requestBtxSprite(btxIdx) {
  if (!Number.isInteger(btxIdx) || btxIdx <= 0 || btxIdx > 4999) return null;
  const hit = btxBank.get(btxIdx);
  if (hit) return hit.state === 'ready' ? hit : null;

  const rec = { state: 'loading', w: 32, h: 32, frames: [] };
  btxBank.set(btxIdx, rec);

  fetch(`/api/rom-sprite?btx=${btxIdx}`)
    .then(r => (r.ok ? r.arrayBuffer() : null))
    .then(ab => {
      if (!ab) { rec.state = 'error'; return; }
      const decoded = decodeBtx0ToCanvases(new Uint8Array(ab));
      if (!decoded) { rec.state = 'error'; return; }
      rec.w = decoded.w;
      rec.h = decoded.h;
      rec.frames = decoded.frames;
      rec.state = 'ready';
    })
    .catch(() => { rec.state = 'error'; });

  return null;
}

export function warmTrainerBtxCache() {
  requestBtxSprite(NATE_BTX);
  requestBtxSprite(ROSA_BTX);
  warmBattleBackCache();
}

// ================= AUTHENTIC 2-TRAINER BATTLE BACK-SPRITE INTRO (a/0/7/2) =================
// gender (0=Nate, 1=Rosa) -> { state: 'loading'|'ready'|'error', stand, windup, throwPose }
const battleBackBank = new Map();

function lz11Decompress(src) {
  if (!src || src.length < 4 || src[0] !== 0x11) return src;
  let outLen = src[1] | (src[2] << 8) | (src[3] << 16);
  let pos = 4;
  if (outLen === 0 && src.length >= 8) {
    outLen = (src[4] | (src[5] << 8) | (src[6] << 16) | (src[7] << 24)) >>> 0;
    pos = 8;
  }
  if (outLen <= 0 || outLen > 2 * 1024 * 1024) return src;
  const out = new Uint8Array(outLen);
  let op = 0;
  while (op < outLen && pos < src.length) {
    const flags = src[pos++];
    for (let bit = 7; bit >= 0 && op < outLen && pos < src.length; bit--) {
      if ((flags & (1 << bit)) === 0) {
        out[op++] = src[pos++];
      } else {
        const b1 = src[pos++];
        const top = b1 >> 4;
        let len = 0;
        let disp = 0;
        if (top === 0) {
          const b2 = src[pos++];
          const b3 = src[pos++];
          len = (((b1 & 0x0F) << 4) | (b2 >> 4)) + 0x11;
          disp = (((b2 & 0x0F) << 8) | b3) + 1;
        } else if (top === 1) {
          const b2 = src[pos++];
          const b3 = src[pos++];
          const b4 = src[pos++];
          len = (((b1 & 0x0F) << 12) | (b2 << 4) | (b3 >> 4)) + 0x111;
          disp = (((b3 & 0x0F) << 8) | b4) + 1;
        } else {
          const b2 = src[pos++];
          len = top + 1;
          disp = (((b1 & 0x0F) << 8) | b2) + 1;
        }
        for (let k = 0; k < len && op < outLen; k++) {
          out[op] = op >= disp ? out[op - disp] : 0;
          op++;
        }
      }
    }
  }
  return out;
}

function findFourCC(bytes, str) {
  const c0 = str.charCodeAt(0), c1 = str.charCodeAt(1), c2 = str.charCodeAt(2), c3 = str.charCodeAt(3);
  for (let i = 0; i <= bytes.length - 4; i++) {
    if (bytes[i] === c0 && bytes[i + 1] === c1 && bytes[i + 2] === c2 && bytes[i + 3] === c3) return i;
  }
  return -1;
}

function cropCanvasRegion(srcCanvas, sx, sy, sw, sh) {
  const c = document.createElement('canvas');
  c.width = sw;
  c.height = sh;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
  return c;
}

export function decodeBattleBackSprite(packedBytes) {
  if (!packedBytes || packedBytes.byteLength < 64) return null;
  const dv = new DataView(packedBytes.buffer, packedBytes.byteOffset, packedBytes.byteLength);
  const ncgrLen = dv.getUint32(0, true);
  if (ncgrLen < 32 || 4 + ncgrLen + 32 > packedBytes.byteLength) return null;

  const ncgr = lz11Decompress(packedBytes.subarray(4, 4 + ncgrLen));
  const nclr = lz11Decompress(packedBytes.subarray(4 + ncgrLen));

  const rahcOff = findFourCC(ncgr, 'RAHC');
  const ttlpOff = findFourCC(nclr, 'TTLP');
  if (rahcOff < 0 || ttlpOff < 0) return null;

  const palOff = ttlpOff + 24;
  if (palOff + 32 > nclr.length) return null;
  const nclrDv = new DataView(nclr.buffer, nclr.byteOffset, nclr.byteLength);
  const palR = new Uint8Array(16), palG = new Uint8Array(16), palB = new Uint8Array(16), palA = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    const col = nclrDv.getUint16(palOff + i * 2, true);
    palR[i] = ((col & 31) * 255 / 31) | 0;
    palG[i] = (((col >> 5) & 31) * 255 / 31) | 0;
    palB[i] = (((col >> 10) & 31) * 255 / 31) | 0;
    palA[i] = i === 0 ? 0 : 255;
  }

  const W = 256, H = 128;
  const pixOff = rahcOff + 32;
  if (pixOff + (W * H) / 2 > ncgr.length) return null;

  const sheet = document.createElement('canvas');
  sheet.width = W;
  sheet.height = H;
  const sCtx = sheet.getContext('2d');
  const img = sCtx.createImageData(W, H);
  const px = img.data;
  const total = W * H;
  for (let i = 0; i < total; i++) {
    const byte = ncgr[pixOff + (i >> 1)];
    const idx = (i & 1) ? (byte >> 4) : (byte & 0x0F);
    const o = i << 2;
    px[o] = palR[idx];
    px[o + 1] = palG[idx];
    px[o + 2] = palB[idx];
    px[o + 3] = palA[idx];
  }
  sCtx.putImageData(img, 0, 0);

  // Verified Boundless Black 2 a/0/7/2 back-sprite layout (256x128):
  // Stand: x=0..48 | Windup: x=49..113 | Throw: x=114..201
  return {
    stand: cropCanvasRegion(sheet, 0, 0, 49, 128),
    windup: cropCanvasRegion(sheet, 49, 0, 65, 128),
    throwPose: cropCanvasRegion(sheet, 114, 0, 88, 128)
  };
}

function requestBattleBackSprite(gender) {
  const g = gender === 1 ? 1 : 0;
  const hit = battleBackBank.get(g);
  if (hit) return hit.state === 'ready' ? hit : null;

  const rec = { state: 'loading', stand: null, windup: null, throwPose: null };
  battleBackBank.set(g, rec);
  fetch(`/api/rom-battle-back?gender=${g}`)
    .then(r => (r.ok ? r.arrayBuffer() : null))
    .then(ab => {
      if (!ab) { rec.state = 'error'; return; }
      const dec = decodeBattleBackSprite(new Uint8Array(ab));
      if (!dec) { rec.state = 'error'; return; }
      rec.stand = dec.stand;
      rec.windup = dec.windup;
      rec.throwPose = dec.throwPose;
      rec.state = 'ready';
    })
    .catch(() => { rec.state = 'error'; });
  return null;
}

export function warmBattleBackCache() {
  requestBattleBackSprite(0);
  requestBattleBackSprite(1);
}

function drawPixelPokeball(ctx, cx, cy, r, angle) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  // Top red half
  ctx.fillStyle = '#ef4444';
  ctx.beginPath();
  ctx.arc(0, 0, r, Math.PI, 0);
  ctx.fill();
  // Bottom white half
  ctx.fillStyle = '#f8fafc';
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI);
  ctx.fill();
  // Outer outline & center band
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(-r, 0);
  ctx.lineTo(r, 0);
  ctx.stroke();
  // Center button
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.34, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * Renders Player 2 (and Player 3 in Triple) authentic Nate/Rosa battle back-sprites
 * standing alongside Player 1 and throwing their Pokéballs in sync during Co-op battle intro!
 */
export function renderCoopBattleIntroOverlay(overlayCanvas, topRgba, ls) {
  const ctx = overlayCanvas.getContext('2d');
  ctx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);

  if (!ls || !ls.running || ls.sawFirstMenu || ls.btlClientBase < 0) return;
  if (!ls.participants || ls.participants.length < 2) return;

  ls.introTick = (ls.introTick || 0) + 1;

  // Detect exact frame when Player 1's back-sprite slides into bottom-left (works for Wild, NPC & Gym battles!)
  if (ls.p1BackSeenFrame < 0 && topRgba && topRgba.length >= 256 * 192 * 4) {
    let nonBlackTop = 0;
    for (let y = 16; y < 56; y += 4) {
      for (let x = 20; x < 100; x += 6) {
        const o = (y * 256 + x) * 4;
        if (topRgba[o] + topRgba[o + 1] + topRgba[o + 2] > 90) nonBlackTop++;
      }
    }
    if (nonBlackTop >= 20) {
      let darkOutline = 0;
      let brightCloth = 0;
      for (let y = 112; y < 188; y += 2) {
        for (let x = 2; x < 46; x += 2) {
          const o = (y * 256 + x) * 4;
          const r = topRgba[o], g = topRgba[o + 1], b = topRgba[o + 2];
          if (r < 42 && g < 42 && b < 42) darkOutline++;
          else if ((b > r + 28 && b > 90) || (r > b + 35 && r > 120)) brightCloth++;
        }
      }
      if (darkOutline >= 28 && brightCloth >= 18) {
        ls.p1BackSeenFrame = ls.introTick;
      }
    }
  }

  if (ls.p1BackSeenFrame < 0) return;
  const dt = ls.introTick - ls.p1BackSeenFrame;
  if (dt < 0 || dt > 122) return;

  // Render each Co-op partner (fieldPosition 1, and 2 for 3P Triple) beside Player 1
  const partners = ls.participants.slice(1);
  ctx.imageSmoothingEnabled = false;

  for (let pIdx = 0; pIdx < partners.length; pIdx++) {
    const pid = partners[pIdx];
    const gender = ls.playerGenders?.get(pid) === 1 ? 1 : 0;
    const sheet = requestBattleBackSprite(gender);
    if (!sheet) continue;

    const scale = pIdx === 0 ? 0.88 : 0.78;
    const baseFootY = 192;
    let sprite = sheet.stand;
    let baseX = 50 + pIdx * 40;
    let alpha = 1.0;

    if (dt < 12) {
      // Smooth slide-in from right-to-left alongside P1
      const t = dt / 12;
      const ease = 1 - Math.pow(1 - t, 3);
      baseX = baseX + (1 - ease) * 46;
      alpha = Math.min(1, t * 1.4);
    } else if (dt < 36) {
      sprite = sheet.stand;
    } else if (dt < 62) {
      // Arm raised holding Pokéball (in sync with P1's "Go!" windup!)
      sprite = sheet.windup;
      baseX -= 8;
    } else if (dt < 104) {
      // Throw pose + glide off-left as Pokéball launches!
      sprite = sheet.throwPose;
      const throwT = (dt - 62) / 42;
      baseX = baseX - 10 - throwT * 96;
      if (throwT > 0.65) {
        alpha = Math.max(0, 1 - (throwT - 0.65) / 0.35);
      }
    } else {
      alpha = 0;
    }

    if (alpha > 0.02) {
      const drawW = Math.round(sprite.width * scale);
      const drawH = Math.round(sprite.height * scale);
      const drawX = Math.round(baseX);
      const drawY = Math.round(baseFootY - drawH + 10);

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.drawImage(sprite, drawX, drawY, drawW, drawH);

      // Compact partner trainer name pill above head during Stand/Windup
      if (dt < 68) {
        const label = String(ls.playerNames?.get(pid) || `P${pIdx + 2}`).slice(0, 10);
        ctx.font = 'bold 7px monospace';
        const tw = Math.ceil(ctx.measureText(label).width);
        const cx = drawX + Math.round(drawW * 0.44);
        const bx = Math.max(2, Math.min(254 - tw - 6, Math.round(cx - tw / 2 - 3)));
        const by = Math.max(66, drawY + 6);
        ctx.fillStyle = 'rgba(10, 15, 28, 0.82)';
        ctx.fillRect(bx, by, tw + 6, 9);
        ctx.strokeStyle = gender === 1 ? '#f472b6' : '#38bdf8';
        ctx.lineWidth = 0.75;
        ctx.strokeRect(bx + 0.5, by + 0.5, tw + 5, 8);
        ctx.fillStyle = '#f8fafc';
        ctx.fillText(label, bx + 3, by + 7);
      }
      ctx.restore();
    }

    // Animated Pokéball parabolic arc from Partner's throwing hand onto Slot 1 (or Slot 2) battle platform!
    if (dt >= 64 && dt <= 98) {
      const bt = (dt - 64) / 34; // 0..1
      const startX = 86 + pIdx * 34;
      const startY = 122;
      const endX = 114 + pIdx * 36;
      const endY = 132 - pIdx * 6;
      const bx = startX + (endX - startX) * bt;
      const by = startY + (endY - startY) * bt - Math.sin(bt * Math.PI) * 52;
      drawPixelPokeball(ctx, bx, by, 5.2 - bt * 0.8, bt * Math.PI * 5);
    }

    // Crisp Pokéball release light-burst flash on Partner's Pokémon platform!
    if (dt >= 96 && dt <= 116) {
      const ft = (dt - 96) / 20;
      const fx = 114 + pIdx * 36;
      const fy = 128 - pIdx * 6;
      const rad = 6 + ft * 28;
      ctx.save();
      ctx.globalAlpha = Math.max(0, 1 - ft);
      const grad = ctx.createRadialGradient(fx, fy, 1, fx, fy, rad);
      grad.addColorStop(0, 'rgba(255, 255, 255, 0.96)');
      grad.addColorStop(0.45, 'rgba(253, 224, 71, 0.75)');
      grad.addColorStop(1, 'rgba(253, 224, 71, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(fx, fy, rad, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }
}

// Compute exact frame index for a 24-frame BW2 trainer sheet (0..11 walk, 12..23 run)
// Layout verified from a/0/4/8[7] & [10]: UP=0..2, DOWN=3..5, LEFT=6..8, RIGHT=9..11
function pickTrainerFrame(sheet, dir, walkFrame, isRunning) {
  const frames = sheet.frames;
  const d = (dir >= 0 && dir <= 3) ? dir : 1;
  const runBase = (isRunning && frames.length >= 24) ? 12 : 0;
  // walkFrame: 0=Idle, 1=StepL, 2=StepR
  const stepOff = walkFrame === 1 ? 1 : (walkFrame === 2 ? 2 : 0);
  const idx = runBase + d * 3 + stepOff;
  return frames[idx] || frames[d * 3] || frames[0];
}

// Compute exact frame & horizontal mirror flag for a Following Pokémon BTX0 sheet
// Verified from a/0/4/8[2147] (Tepig) & [2153] (Oshawott):
// 8-frame: UP=[0,1], DOWN=[2,3], LEFT=[4,5], RIGHT=[6,7]
// 6-frame: UP=[0,1], DOWN=[2,3], LEFT=[4,5], RIGHT=mirror(LEFT)
// 12-frame: UP=[0..2], DOWN=[3..5], LEFT=[6..8], RIGHT=[9..11]
function pickFollowerFrame(sheet, dir, bobStep) {
  const frames = sheet.frames;
  const n = frames.length;
  const d = (dir >= 0 && dir <= 3) ? dir : 1;
  if (n >= 12) {
    const idx = d * 3 + (bobStep & 1);
    return { canvas: frames[idx] || frames[0], flipX: false };
  }
  if (n >= 8) {
    const idx = d * 2 + (bobStep & 1);
    return { canvas: frames[idx] || frames[0], flipX: false };
  }
  if (n >= 6) {
    if (d === 3) {
      return { canvas: frames[4 + (bobStep & 1)] || frames[4], flipX: true };
    }
    return { canvas: frames[d * 2 + (bobStep & 1)] || frames[0], flipX: false };
  }
  return { canvas: frames[bobStep % n] || frames[0], flipX: false };
}

function getFallbackBehindOffset(dir) {
  // Behind offset in tile coordinates: dir 0=Up(+z), 1=Down(-z), 2=Left(+x), 3=Right(-x)
  if (dir === 0) return [0, 1.0];
  if (dir === 1) return [0, -1.0];
  if (dir === 2) return [1.0, 0];
  return [-1.0, 0];
}

let globalBobTick = 0;

/**
 * Draw all visible remote players + their real Following Pokémon on the 256x192 Top Screen overlay canvas.
 * Hides automatically if different map, different floor, or either player is in battle!
 */
export function renderRemotePlayersOverlay(overlayCanvas, localOverworld, remotePeers) {
  const ctx = overlayCanvas.getContext('2d');
  ctx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);

  if (!localOverworld || !localOverworld.valid || localOverworld.inBattle || !remotePeers.length) return 0;

  globalBobTick = (globalBobTick + 1) % 3600;
  const drawList = [];
  const offscreenSameMap = [];

  const localWX = localOverworld.worldX ?? localOverworld.x;
  const localWZ = localOverworld.worldZ ?? localOverworld.z;

  for (const peer of remotePeers) {
    const ow = peer.overworld;
    if (!ow || !ow.valid || ow.inBattle) continue;
    if (ow.zoneId !== localOverworld.zoneId) continue;
    if ((ow.y ?? 0) !== (localOverworld.y ?? 0)) continue;

    const targetX = ow.worldX ?? ow.x;
    const targetZ = ow.worldZ ?? ow.z;
    const dir = (ow.dir >= 0 && ow.dir <= 3) ? ow.dir : 1;

    let st = peerInterp.get(peer.playerId);
    if (!st || st.zoneId !== ow.zoneId || Math.hypot(targetX - st.x, targetZ - st.z) > 6) {
      const [bx, bz] = getFallbackBehindOffset(dir);
      st = {
        x: targetX,
        z: targetZ,
        zoneId: ow.zoneId,
        animTick: 0,
        fx: targetX + bx,
        fz: targetZ + bz,
        fdir: dir,
        lastAnchorX: targetX,
        lastAnchorZ: targetZ
      };
      peerInterp.set(peer.playerId, st);
    } else {
      // Smooth 60Hz exponential interpolation so peers glide seamlessly over Wi-Fi / VPN!
      const prevX = st.x;
      const prevZ = st.z;
      st.x += (targetX - st.x) * 0.36;
      st.z += (targetZ - st.z) * 0.36;

      // Update follower trailing position smoothly to maintain ~1.0 tile distance behind trainer!
      const hasExplicitFollowerPos = typeof ow.followerX === 'number' && typeof ow.followerZ === 'number' &&
        Math.hypot(ow.followerX - targetX, ow.followerZ - targetZ) < 2.8;
      if (hasExplicitFollowerPos) {
        st.fx += (ow.followerX - st.fx) * 0.34;
        st.fz += (ow.followerZ - st.fz) * 0.34;
        st.fdir = (ow.followerDir >= 0 && ow.followerDir <= 3) ? ow.followerDir : dir;
      } else {
        const moveDist = Math.hypot(st.x - prevX, st.z - prevZ);
        if (moveDist > 0.002) {
          const distToTrainer = Math.hypot(st.x - st.fx, st.z - st.fz);
          if (distToTrainer > 0.96) {
            const pull = (distToTrainer - 0.92) / distToTrainer;
            const dxf = (st.x - st.fx) * pull;
            const dzf = (st.z - st.fz) * pull;
            st.fx += dxf;
            st.fz += dzf;
            if (Math.abs(dxf) > 0.002 || Math.abs(dzf) > 0.002) {
              st.fdir = Math.abs(dxf) >= Math.abs(dzf) ? (dxf > 0 ? 3 : 2) : (dzf > 0 ? 1 : 0);
            }
          }
        }
      }
    }

    const stillSliding = Math.hypot(targetX - st.x, targetZ - st.z) > 0.035;
    const isMoving = !!(ow.moving || stillSliding);
    if (isMoving) {
      st.animTick = (st.animTick + (ow.running ? 1.45 : 1)) % 18;
    } else {
      st.animTick = 0;
    }

    const dx = st.x - localWX;
    const dz = st.z - localWZ;
    if (Math.abs(dx) > 8.5 || Math.abs(dz) > 7.5) {
      offscreenSameMap.push({ peer, dx, dz });
      continue;
    }

    const walkFrame = st.animTick === 0 ? 0 : ([0, 1, 0, 2][Math.floor(st.animTick / 4.5)] || 1);

    // 1. Queue real Trainer sprite (Nate btx=7 or Rosa btx=10)
    const trainerBtx = (ow.gender === 1) ? ROSA_BTX : NATE_BTX;
    const trainerSheet = requestBtxSprite(trainerBtx);
    drawList.push({
      kind: 'trainer',
      peer,
      ow,
      dx,
      dz,
      dir,
      walkFrame,
      running: !!ow.running,
      sheet: trainerSheet
    });

    // 2. Queue real Following Pokémon sprite if peer has an active follower (from RAM 0x20F356!)
    const fBtx = ow.followerBtx | 0;
    if (fBtx >= 355 && fBtx < 4999) {
      const fdx = st.fx - localWX;
      const fdz = st.fz - localWZ;
      if (Math.abs(fdx) <= 9.0 && Math.abs(fdz) <= 8.0) {
        const monSheet = requestBtxSprite(fBtx);
        drawList.push({
          kind: 'follower',
          peer,
          dx: fdx,
          dz: fdz,
          dir: st.fdir,
          moving: isMoving,
          sheet: monSheet
        });
      }
    }
  }

  // Unified Painter's sort by Z depth so trainers & Following Pokémon naturally occlude each other!
  drawList.sort((a, b) => a.dz - b.dz);

  ctx.imageSmoothingEnabled = false;
  for (const item of drawList) {
    const persp = 1.0 + item.dz * 0.016;
    const screenX = Math.round(128 + item.dx * 16 * persp);
    const screenY = Math.round(96 + item.dz * 13.5);

    if (item.kind === 'follower') {
      if (!item.sheet) continue;
      // Subtle authentic Gen 5 follower step bounce (faster when moving, gentle idle bob)
      const bobStep = item.moving ? ((globalBobTick >> 3) & 1) : ((globalBobTick >> 4) & 1);
      const { canvas: frame, flipX } = pickFollowerFrame(item.sheet, item.dir, bobStep);
      const drawW = item.sheet.w >= 64 ? 48 : 32;
      const drawH = item.sheet.h >= 64 ? 48 : 32;
      const footY = screenY + 7;

      // Ground shadow under Pokémon
      ctx.fillStyle = 'rgba(10, 14, 24, 0.34)';
      ctx.beginPath();
      ctx.ellipse(screenX, footY, drawW > 32 ? 12 : 7, drawW > 32 ? 4 : 2.6, 0, 0, Math.PI * 2);
      ctx.fill();

      const dxPos = Math.round(screenX - drawW / 2);
      const dyPos = Math.round(footY - drawH + 4);
      if (flipX) {
        ctx.save();
        ctx.translate(dxPos + drawW, dyPos);
        ctx.scale(-1, 1);
        ctx.drawImage(frame, 0, 0, drawW, drawH);
        ctx.restore();
      } else {
        ctx.drawImage(frame, dxPos, dyPos, drawW, drawH);
      }
      continue;
    }

    // Trainer rendering
    const footY = screenY + 8;
    ctx.fillStyle = 'rgba(10, 14, 24, 0.38)';
    ctx.beginPath();
    ctx.ellipse(screenX, footY, 6.5, 2.6, 0, 0, Math.PI * 2);
    ctx.fill();

    let headTopY = footY - 24;
    if (item.sheet) {
      const frame = pickTrainerFrame(item.sheet, item.dir, item.walkFrame, item.running);
      // Authentic 32x32 DS sprite anchored at feet (matches in-game Nate/Rosa 1:1!)
      ctx.drawImage(frame, Math.round(screenX - 16), Math.round(footY - 29), 32, 32);
      headTopY = footY - 27;
    } else {
      // Minimal 2ms loading silhouette until /api/rom-sprite resolves
      ctx.fillStyle = item.ow.gender === 1 ? '#f472b6' : '#38bdf8';
      ctx.fillRect(screenX - 6, footY - 18, 12, 16);
      headTopY = footY - 20;
    }

    // Compact trainer name badge right above head
    const label = String(item.peer.name || `P${(item.peer.slot ?? 0) + 1}`).slice(0, 10);
    ctx.font = 'bold 7px monospace';
    const tw = Math.ceil(ctx.measureText(label).width);
    const bx = Math.round(screenX - tw / 2 - 3);
    const by = Math.round(headTopY - 9);
    ctx.fillStyle = 'rgba(10, 15, 28, 0.78)';
    ctx.fillRect(bx, by, tw + 6, 9);
    ctx.strokeStyle = item.ow.gender === 1 ? '#f472b6' : '#38bdf8';
    ctx.lineWidth = 0.75;
    ctx.strokeRect(bx + 0.5, by + 0.5, tw + 5, 8);
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(label, bx + 3, by + 7);
  }

  // Edge radar indicator if a teammate is on the SAME map/route just outside camera view
  for (const { peer, dx, dz } of offscreenSameMap) {
    const dist = Math.round(Math.hypot(dx, dz));
    const ex = Math.max(24, Math.min(232, Math.round(128 + dx * 12)));
    const ey = Math.max(14, Math.min(180, Math.round(96 + dz * 10)));
    const tag = `${String(peer.name || 'P').slice(0, 6)} ${dist}m`;
    ctx.font = 'bold 7px monospace';
    const tw = Math.ceil(ctx.measureText(tag).width);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    ctx.fillRect(ex - tw / 2 - 3, ey - 5, tw + 6, 10);
    ctx.strokeStyle = '#10b981';
    ctx.strokeRect(ex - tw / 2 - 2.5, ey - 4.5, tw + 5, 9);
    ctx.fillStyle = '#a7f3d0';
    ctx.fillText(tag, ex - tw / 2, ey + 2);
  }

  return drawList.length;
}
