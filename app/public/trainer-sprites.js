/**
 * Authentic Gen 5 Style 2D Pixel-Art Trainer Overworld Sprites (Nate, Rosa, Hugh)
 * Supports 4 directions (0=Up, 1=Down, 2=Left, 3=Right) x 3 animation frames (0=Idle, 1=StepL, 2=StepR),
 * ground shadow, and exact DS Top-Screen (256x192) camera projection without blocking tiles or replacing NPCs.
 */

const PALETTES = {
  // Slot 0 / Male Protagonist (Nate: brown spiky hair, red visor, blue jacket, white strap, black shorts, red shoes)
  nate: {
    '.': null,
    'K': '#181820', // outline
    'H': '#4a3222', // hair brown
    'h': '#6b4932', // hair highlight
    'R': '#d9383a', // red visor / shoes
    'W': '#f4f6fa', // white visor emblem / bag / collar
    'S': '#fbd5b8', // skin
    'E': '#202438', // eyes
    'B': '#2359a8', // blue jacket
    'b': '#3b79d4', // jacket highlight
    'G': '#303642', // shorts dark
    'T': '#1c8a9e'  // teal undershirt
  },
  // Slot 1 / Female Protagonist (Rosa: brown twin-buns, pink/white visor, yellow/pink/black outfit)
  rosa: {
    '.': null,
    'K': '#181820',
    'H': '#543524',
    'h': '#784e37',
    'R': '#e85d88', // pink visor / accents
    'W': '#f7f8fc',
    'S': '#fcdbc0',
    'E': '#202840',
    'B': '#f0c84b', // yellow top
    'b': '#fae078',
    'G': '#2d2d38', // skirt/shorts
    'T': '#e85d88'
  },
  // Slot 2 / Rival Partner (Hugh: spiky navy hair, red jacket, white collar)
  hugh: {
    '.': null,
    'K': '#161620',
    'H': '#243054',
    'h': '#384b80',
    'R': '#b82834',
    'W': '#eef2f7',
    'S': '#f7d2b4',
    'E': '#1c2030',
    'B': '#a82430',
    'b': '#cf3846',
    'G': '#2b2f3a',
    'T': '#202430'
  }
};

// 16x20 crisp pixel grids: Down Idle, Down Walk1, Up Idle, Left Idle, Left Walk1 (Right is mirrored Left; Walk2 mirrors Walk1)
const GRIDS = {
  down0: [
    '....KKKKKKKK....',
    '..KKHHHHHHHHKK..',
    '.KHHhHHHHHHhHHK.',
    'KHHKKKKKKKKKKHHK',
    'KHKRRRRWWRRRRKHK',
    '.KKWWWWWWWWWWKK.',
    '..KSSEESSEESSK..',
    '..KSSSSSSSSSSK..',
    '...KKSSSSSSKK...',
    '..KBBWWTTWWBBK..',
    '.KBBBBWBBWBBBBK.',
    '.KSBBBWBBWBBBSK.',
    '.KKBBBBWWBBBBKK.',
    '..KGGGGGGGGGGK..',
    '..KGGGGKKGGGGK..',
    '..KSSK....KSSK..',
    '..KRRK....KRRK..',
    '..KKKK....KKKK..'
  ],
  down1: [
    '....KKKKKKKK....',
    '..KKHHHHHHHHKK..',
    '.KHHhHHHHHHhHHK.',
    'KHHKKKKKKKKKKHHK',
    'KHKRRRRWWRRRRKHK',
    '.KKWWWWWWWWWWKK.',
    '..KSSEESSEESSK..',
    '..KSSSSSSSSSSK..',
    '...KKSSSSSSKK...',
    '.KSBBWWTTWWBBK..',
    '.KKBBBWBBWBBBSK.',
    '..KBBBBWWBBBBKK.',
    '..KGGGGGGGGGGK..',
    '..KGGGGKKGGGGK..',
    '..KRRK....KSSK..',
    '..KKKK....KRRK..',
    '..........KKKK..',
    '................'
  ],
  up0: [
    '....KKKKKKKK....',
    '..KKHHHHHHHHKK..',
    '.KHHhHHHHHHhHHK.',
    'KHHHHHHHHHHHHHHK',
    'KHHhHHHHHHHHhHHK',
    '.KKHHHHHHHHHHKK.',
    '..KHHHHHHHHHHK..',
    '...KKKKKKKKKK...',
    '..KBBBBWWBBBBK..',
    '.KBBBBWWWWBBBBK.',
    '.KSBBBBWWBBBBSK.',
    '.KKBBBBBBBBBBKK.',
    '..KGGGGGGGGGGK..',
    '..KGGGGKKGGGGK..',
    '..KSSK....KSSK..',
    '..KRRK....KRRK..',
    '..KKKK....KKKK..',
    '................'
  ],
  up1: [
    '....KKKKKKKK....',
    '..KKHHHHHHHHKK..',
    '.KHHhHHHHHHhHHK.',
    'KHHHHHHHHHHHHHHK',
    'KHHhHHHHHHHHhHHK',
    '.KKHHHHHHHHHHKK.',
    '..KHHHHHHHHHHK..',
    '...KKKKKKKKKK...',
    '.KSBBBBWWBBBBK..',
    '.KKBBBWWWWBBBSK.',
    '..KBBBBWWBBBBKK.',
    '..KGGGGGGGGGGK..',
    '..KGGGGKKGGGGK..',
    '..KRRK....KSSK..',
    '..KKKK....KRRK..',
    '..........KKKK..',
    '................',
    '................'
  ],
  left0: [
    '....KKKKKKKK....',
    '..KKHHHHHHHHKK..',
    '.KHHHHHHHHHHhHK.',
    '.KRRRRRHHHHHHHK.',
    'KKWWWWWRHHHHHHK.',
    '..KEESSKHHHHHKK.',
    '..KSSSSSKKKKK...',
    '...KSSSSSSK.....',
    '...KBBBBWWBK....',
    '..KBBBBWWBBBK...',
    '..KBBBSSBBBBK...',
    '...KBBBBBBBBK...',
    '...KGGGGGGGGK...',
    '...KGGGKKGGK....',
    '...KSSK..KSSK...',
    '...KRRK..KRRK...',
    '...KKKK..KKKK...',
    '................'
  ],
  left1: [
    '....KKKKKKKK....',
    '..KKHHHHHHHHKK..',
    '.KHHHHHHHHHHhHK.',
    '.KRRRRRHHHHHHHK.',
    'KKWWWWWRHHHHHHK.',
    '..KEESSKHHHHHKK.',
    '..KSSSSSKKKKK...',
    '...KSSSSSSK.....',
    '..KSBBBBWWBK....',
    '..KKBBBBWWBBK...',
    '...KBBBBBBBBSK..',
    '...KGGGGGGGGKK..',
    '..KGGGG..KGGGGK.',
    '..KRRK....KSSK..',
    '..KKKK....KRRK..',
    '..........KKKK..',
    '................',
    '................'
  ]
};

function mirrorGrid(rows) {
  return rows.map(r => r.split('').reverse().join(''));
}

const FRAME_BANK = {
  // dir 0 = Up, 1 = Down, 2 = Left, 3 = Right
  0: [GRIDS.up0, GRIDS.up1, mirrorGrid(GRIDS.up1)],
  1: [GRIDS.down0, GRIDS.down1, mirrorGrid(GRIDS.down1)],
  2: [GRIDS.left0, GRIDS.left1, GRIDS.left0],
  3: [mirrorGrid(GRIDS.left0), mirrorGrid(GRIDS.left1), mirrorGrid(GRIDS.left0)]
};

const spriteCache = new Map();
const peerInterp = new Map(); // playerId -> { x, z, zoneId, animTick }

function getCachedCanvas(styleName, dir, walkFrame) {
  const key = `${styleName}:${dir}:${walkFrame}`;
  if (spriteCache.has(key)) return spriteCache.get(key);
  const pal = PALETTES[styleName] || PALETTES.nate;
  const rows = (FRAME_BANK[dir] || FRAME_BANK[1])[walkFrame % 3];

  const c = document.createElement('canvas');
  c.width = 16;
  c.height = 18;
  const ctx = c.getContext('2d');
  for (let y = 0; y < rows.length; y++) {
    const row = rows[y];
    for (let x = 0; x < row.length; x++) {
      const col = pal[row[x]];
      if (col) {
        ctx.fillStyle = col;
        ctx.fillRect(x, y, 1, 1);
      }
    }
  }
  spriteCache.set(key, c);
  return c;
}

/**
 * Draw all visible remote players on the 256x192 Top Screen overlay canvas.
 * Hides automatically if different map, different floor, or either player is in battle!
 */
export function renderRemotePlayersOverlay(overlayCanvas, localOverworld, remotePeers) {
  const ctx = overlayCanvas.getContext('2d');
  ctx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);

  if (!localOverworld || !localOverworld.valid || localOverworld.inBattle || !remotePeers.length) return 0;

  const visible = [];
  const offscreenSameMap = [];

  for (const peer of remotePeers) {
    const ow = peer.overworld;
    if (!ow || !ow.valid || ow.inBattle) continue;
    if (ow.zoneId !== localOverworld.zoneId) continue;
    if ((ow.y ?? 0) !== (localOverworld.y ?? 0)) continue;

    const targetX = ow.worldX ?? ow.x;
    const targetZ = ow.worldZ ?? ow.z;
    let st = peerInterp.get(peer.playerId);
    if (!st || st.zoneId !== ow.zoneId || Math.hypot(targetX - st.x, targetZ - st.z) > 6) {
      st = { x: targetX, z: targetZ, zoneId: ow.zoneId, animTick: 0 };
      peerInterp.set(peer.playerId, st);
    } else {
      // Smooth 60Hz exponential interpolation so peers glide seamlessly even over Wi-Fi / VPN!
      st.x += (targetX - st.x) * 0.34;
      st.z += (targetZ - st.z) * 0.34;
    }

    const stillSliding = Math.hypot(targetX - st.x, targetZ - st.z) > 0.04;
    if (ow.moving || stillSliding) {
      st.animTick = (st.animTick + 1) % 18;
    } else {
      st.animTick = 0;
    }

    const dx = st.x - (localOverworld.worldX ?? localOverworld.x);
    const dz = st.z - (localOverworld.worldZ ?? localOverworld.z);
    if (Math.abs(dx) > 8.5 || Math.abs(dz) > 7.5) {
      offscreenSameMap.push({ peer, dx, dz });
      continue;
    }

    const walkFrame = st.animTick === 0 ? 0 : ([0, 1, 0, 2][Math.floor(st.animTick / 4.5)] || 1);
    visible.push({ peer, ow, dx, dz, walkFrame });
  }

  // Painter's sort by Z depth so north sprites sort behind south sprites naturally
  visible.sort((a, b) => a.dz - b.dz);

  ctx.imageSmoothingEnabled = false;
  for (const { peer, ow, dx, dz, walkFrame } of visible) {
    const persp = 1.0 + dz * 0.016;
    const screenX = Math.round(128 + dx * 16 * persp);
    const screenY = Math.round(96 + dz * 13.5);

    const styleName = peer.slot === 1 ? 'rosa' : (peer.slot === 2 ? 'hugh' : 'nate');
    const sprite = getCachedCanvas(styleName, ow.dir ?? 1, walkFrame);

    // Draw DS ground shadow ellipse
    ctx.fillStyle = 'rgba(10, 14, 24, 0.42)';
    ctx.beginPath();
    ctx.ellipse(screenX, screenY + 7, 7, 3, 0, 0, Math.PI * 2);
    ctx.fill();

    // Draw crisp 20x22 scaled trainer sprite anchored at feet
    const drawW = 20;
    const drawH = 22;
    ctx.drawImage(sprite, Math.round(screenX - drawW / 2), Math.round(screenY - drawH + 8), drawW, drawH);

    // Compact trainer name badge above head
    const label = String(peer.name || `P${(peer.slot ?? 0) + 1}`).slice(0, 10);
    ctx.font = 'bold 7px monospace';
    const tw = Math.ceil(ctx.measureText(label).width);
    const bx = Math.round(screenX - tw / 2 - 3);
    const by = Math.round(screenY - drawH - 2);
    ctx.fillStyle = 'rgba(12, 18, 30, 0.78)';
    ctx.fillRect(bx, by, tw + 6, 9);
    ctx.strokeStyle = peer.slot === 1 ? '#f472b6' : '#38bdf8';
    ctx.lineWidth = 0.75;
    ctx.strokeRect(bx + 0.5, by + 0.5, tw + 5, 8);
    ctx.fillStyle = '#f8fafc';
    ctx.fillText(label, bx + 3, by + 7);
  }

  // Draw subtle edge radar indicator if a teammate is on the SAME map/route just outside camera view!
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

  return visible.length;
}
