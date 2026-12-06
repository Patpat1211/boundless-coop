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
