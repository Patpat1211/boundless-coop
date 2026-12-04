import createDesmume from '/core/nds.js';
import { DualScreenRenderer } from './shader-display.js';
import { renderRemotePlayersOverlay } from './trainer-sprites.js';

const KEY_BITS = {
  RIGHT: 1 << 0,
  LEFT: 1 << 1,
  DOWN: 1 << 2,
  UP: 1 << 3,
  SELECT: 1 << 4,
  START: 1 << 5,
  B: 1 << 6,
  A: 1 << 7,
  Y: 1 << 8,
  X: 1 << 9,
  L: 1 << 10,
  R: 1 << 11
};

const KEYBOARD_MAP = {
  ArrowRight: KEY_BITS.RIGHT,
  KeyD: KEY_BITS.RIGHT,
  ArrowLeft: KEY_BITS.LEFT,
  KeyA: KEY_BITS.LEFT,
  ArrowDown: KEY_BITS.DOWN,
  KeyS: KEY_BITS.DOWN,
  ArrowUp: KEY_BITS.UP,
  KeyW: KEY_BITS.UP,
  Enter: KEY_BITS.START,
  ShiftRight: KEY_BITS.SELECT,
  Backspace: KEY_BITS.SELECT,
  KeyZ: KEY_BITS.B,
  KeyK: KEY_BITS.B,
  KeyX: KEY_BITS.A,
  KeyJ: KEY_BITS.A,
  KeyC: KEY_BITS.Y,
  KeyU: KEY_BITS.Y,
  KeyV: KEY_BITS.X,
  KeyI: KEY_BITS.X,
  KeyQ: KEY_BITS.L,
  KeyE: KEY_BITS.R
};

const topCanvas = document.getElementById('topCanvas');
const bottomCanvas = document.getElementById('bottomCanvas');
const spriteOverlayCanvas = document.getElementById('spriteOverlayCanvas');
const display = new DualScreenRenderer(topCanvas, bottomCanvas);

const state = {
  core: null,
  romLoaded: false,
  fbPtr: 0,
  mainMemPtr: 0,
  keysMask: 0,
  touchActive: false,
  touchX: 0,
  touchY: 0,
  speedMultiplier: 1,
  inCoopLockstep: false,

  zoneNames: {},
  localOverworld: null,
  localParty: [],
  prevWorldX: null,
  prevWorldZ: null,
  lastDir: 1,
  walkTick: 0,
  walkFrame: 0,

  myPlayerId: null,
  mySlot: null,
  myRole: null,
  roomState: null,
  peersMap: new Map(), // playerId -> { playerId, slot, name, overworld }
  activeBattle: null,
  pendingInvite: null
};

// --- Audio WebAudio Output ---
let audioCtx = null;
let audioEnabled = false;
document.getElementById('btnAudio').addEventListener('click', () => {
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
  }
  if (audioCtx.state === 'suspended') audioCtx.resume();
  audioEnabled = !audioEnabled;
  document.getElementById('btnAudio').textContent = audioEnabled ? '🔊 Âm thanh' : '🔇 Âm thanh';
});

document.getElementById('shaderSelect').addEventListener('change', (e) => {
  display.setMode(e.target.value);
});

document.getElementById('speedSelect').addEventListener('change', (e) => {
  state.speedMultiplier = Number(e.target.value) || 1;
});

document.getElementById('btnTogglePanel').addEventListener('click', () => {
  document.getElementById('sideDrawer').classList.toggle('hidden');
});

// --- Input: Keyboard + On-Screen Touch Buttons + Bottom DS Touchscreen ---
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  const bit = KEYBOARD_MAP[e.code];
  if (bit) {
    state.keysMask |= bit;
    e.preventDefault();
  }
});
window.addEventListener('keyup', (e) => {
  const bit = KEYBOARD_MAP[e.code];
  if (bit) {
    state.keysMask &= ~bit;
    e.preventDefault();
  }
});

for (const btn of document.querySelectorAll('[data-key]')) {
  const bit = KEY_BITS[btn.dataset.key];
  const press = (e) => { e.preventDefault(); state.keysMask |= bit; };
  const release = (e) => { e.preventDefault(); state.keysMask &= ~bit; };
  btn.addEventListener('pointerdown', press);
  btn.addEventListener('pointerup', release);
  btn.addEventListener('pointercancel', release);
  btn.addEventListener('pointerleave', release);
}

function updateTouchCoords(e) {
  const rect = bottomCanvas.getBoundingClientRect();
  const x = Math.max(0, Math.min(255, Math.floor(((e.clientX - rect.left) / rect.width) * 256)));
  const y = Math.max(0, Math.min(191, Math.floor(((e.clientY - rect.top) / rect.height) * 192)));
  state.touchX = x;
  state.touchY = y;
}
bottomCanvas.addEventListener('pointerdown', (e) => {
  state.touchActive = true;
  updateTouchCoords(e);
  bottomCanvas.setPointerCapture(e.pointerId);
});
bottomCanvas.addEventListener('pointermove', (e) => {
  if (state.touchActive) updateTouchCoords(e);
});
bottomCanvas.addEventListener('pointerup', () => { state.touchActive = false; });
bottomCanvas.addEventListener('pointercancel', () => { state.touchActive = false; });

// --- WASM DeSmuME Core Initialization & Memory-Safe Streaming ROM Load ---
async function ensureCore() {
  if (state.core) return state.core;
  globalThis.wasmReady = () => {};
  const core = await createDesmume({
    locateFile: (p) => `/core/${p}`
  });
  state.core = core;
  return core;
}

async function loadRomFromStreamOrFile(sourceDesc, totalSize, writeChunksFn) {
  const statusEl = document.getElementById('romStatusText');
  statusEl.textContent = `Đang khởi tạo core & nạp ${sourceDesc} (${(totalSize / 1048576).toFixed(0)} MB)...`;
  const core = await ensureCore();

  // Preload profile's independent save BEFORE _loadROM so CONTINUE appears immediately!
  try {
    const savRes = await fetch('/api/save?format=sav');
    if (savRes.status === 200) {
      const savBytes = new Uint8Array(await savRes.arrayBuffer());
      try { core.FS.writeFile('/rom.sav', savBytes); } catch {}
      document.getElementById('saveStatusText').textContent = `Đã nạp save độc lập (${(savBytes.byteLength / 1024).toFixed(0)} KB).`;
    }
  } catch {}

  const romPtr = core._prepareRomBuffer(totalSize) >>> 0;
  await writeChunksFn(core, romPtr);

  const rc = core._loadROM(totalSize);
  if (rc !== 0) {
    statusEl.textContent = `Lỗi nạp ROM (_loadROM=${rc}). Hãy kiểm tra đúng bản Boundless Black 2 v1.0.8.nds.`;
    return;
  }

  state.fbPtr = core._getSymbol(4) >>> 0;
  state.mainMemPtr = core._getSymbol(7) >>> 0;
  state.romLoaded = true;
  statusEl.textContent = `Đang chạy: ${sourceDesc} · Engine gốc Unova + Johto sẵn sàng.`;
}

document.getElementById('btnAutoLoadRom').addEventListener('click', async () => {
  const res = await fetch('/api/local-rom?patched=1');
  if (!res.ok) {
    document.getElementById('romStatusText').textContent = 'Không tìm thấy ROM cục bộ; hãy bấm "Chọn file .nds".';
    return;
  }
  const len = Number(res.headers.get('Content-Length'));
  const mode = res.headers.get('X-Rom-Mode') === 'coop-patched-copy' ? 'Boundless Black 2 v1.0.8 (Bản sao Co-op BPS)' : 'Boundless Black 2 v1.0.8';
  const reader = res.body.getReader();
  await loadRomFromStreamOrFile(mode, len, async (core, romPtr) => {
    let offset = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      core.HEAPU8.set(value, romPtr + offset);
      offset += value.byteLength;
    }
  });
});

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Subarray(u8, start, len) {
  let c = 0xffffffff;
  const end = start + len;
  for (let i = start; i < end; i++) {
    c = CRC32_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

async function applyBundledBpsInPlaceIfCleanRom(core, romPtr, totalSize) {
  try {
    const res = await fetch('/patches/boundless-black-2-v1.0.8-coop.bps');
    if (!res.ok) return false;
    const patch = new Uint8Array(await res.arrayBuffer());
    if (patch.byteLength < 19 || patch[0] !== 0x42 || patch[1] !== 0x50 || patch[2] !== 0x53 || patch[3] !== 0x31) {
      return false;
    }
    const dv = new DataView(patch.buffer, patch.byteOffset, patch.byteLength);
    const expectedSrcCrc = dv.getUint32(patch.byteLength - 12, true);
    let pos = 4;
    const dec = () => {
      let data = 0, shift = 1;
      while (true) {
        const x = patch[pos++];
        data += (x & 0x7f) * shift;
        if (x & 0x80) break;
        shift *= 128;
        data += shift;
      }
      return data;
    };
    const srcSize = dec();
    const dstSize = dec();
    if (srcSize !== totalSize || dstSize !== totalSize) return false;
    const metaLen = dec();
    pos += metaLen;

    const actualCrc = crc32Subarray(core.HEAPU8, romPtr, totalSize);
    if (actualCrc !== expectedSrcCrc) return false; // Already patched or custom ROM

    let outOff = 0;
    const endActions = patch.byteLength - 12;
    while (pos < endActions) {
      const act = dec();
      const cmd = act & 3;
      const len = (act >>> 2) + 1;
      if (cmd === 0) {
        outOff += len;
      } else if (cmd === 1) {
        core.HEAPU8.set(patch.subarray(pos, pos + len), romPtr + outOff);
        pos += len;
        outOff += len;
      } else {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

document.getElementById('romFileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  let patchedInPlace = false;
  await loadRomFromStreamOrFile(file.name, file.size, async (core, romPtr) => {
    const CHUNK = 16 * 1024 * 1024;
    for (let pos = 0; pos < file.size; pos += CHUNK) {
      const ab = await file.slice(pos, Math.min(pos + CHUNK, file.size)).arrayBuffer();
      core.HEAPU8.set(new Uint8Array(ab), romPtr + pos);
    }
    patchedInPlace = await applyBundledBpsInPlaceIfCleanRom(core, romPtr, file.size);
  });
  if (patchedInPlace) {
    document.getElementById('romStatusText').textContent = `Đang chạy: ${file.name} (Đã tự vá bản Co-op BPS · 0 MB RAM phụ).`;
  }
});

// --- Independent .sav / .dsv Import & Export (Delta iPhone Compatible) ---
document.getElementById('saveFileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const ab = await file.arrayBuffer();
  const res = await fetch('/api/save', { method: 'POST', body: ab });
  const data = await res.json();
  if (data.ok) {
    document.getElementById('saveStatusText').textContent = `Đã nhập save ${file.name} (SHA-256: ${data.sha256.slice(0, 12)}...). Hãy nạp lại ROM để vào CONTINUE.`;
  }
});

document.getElementById('btnExportDsv').addEventListener('click', () => {
  window.location.href = '/api/save?format=dsv';
});
document.getElementById('btnExportSav').addEventListener('click', () => {
  window.location.href = '/api/save?format=sav';
});

// --- Live RAM Reader (Overworld Coordinates + Live Party Decryption) ---
const ORDER_STRINGS = [
  'ABCD', 'ABDC', 'ACBD', 'ACDB', 'ADBC', 'ADCB',
  'BACD', 'BADC', 'BCAD', 'BCDA', 'BDAC', 'BDCA',
  'CABD', 'CADB', 'CBAD', 'CBDA', 'CDAB', 'CDBA',
  'DABC', 'DACB', 'DBAC', 'DBCA', 'DCAB', 'DCBA'
];
function lcrng(s) { return (Math.imul(s >>> 0, 0x41C64E6D) + 0x6073) >>> 0; }

function decodeLiveMon(dv, baseOff) {
  const pid = dv.getUint32(baseOff, true);
  const chk = dv.getUint16(baseOff + 6, true);
  if (pid === 0 && chk === 0) return null;
  const dec = new Uint16Array(64);
  let seed = chk;
  for (let i = 0; i < 64; i++) {
    seed = lcrng(seed);
    dec[i] = (dv.getUint16(baseOff + 8 + i * 2, true) ^ (seed >>> 16)) & 0xFFFF;
  }
  const shift = ((pid >>> 13) & 0x1F) % 24;
  const order = ORDER_STRINGS[shift];
  const unshuf = new Uint16Array(64);
  let sum = 0;
  for (let sIdx = 0; sIdx < 4; sIdx++) {
    const lIdx = order.charCodeAt(sIdx) - 65;
    for (let w = 0; w < 16; w++) {
      const val = dec[sIdx * 16 + w];
      unshuf[lIdx * 16 + w] = val;
      sum = (sum + val) & 0xFFFF;
    }
  }
  if (sum !== chk) return null;
  const species = unshuf[0];
  if (species < 1 || species > 2048) return null;
  const ivFlags = unshuf[24] | (unshuf[25] << 16);
  const isEgg = ((ivFlags >>> 30) & 1) !== 0;

  let pSeed = pid;
  const st = new Uint16Array(42);
  for (let i = 0; i < 42; i++) {
    pSeed = lcrng(pSeed);
    st[i] = (dv.getUint16(baseOff + 136 + i * 2, true) ^ (pSeed >>> 16)) & 0xFFFF;
  }
  const level = st[2] & 0xFF;
  const hp = st[3];
  const maxHp = st[4];
  return { pid, species, speciesName: `Pokémon #${species}`, level, hp, maxHp, isEgg };
}

let cachedPartyRamOff = null;
function pollBw2Ram() {
  if (!state.romLoaded || !state.core) return;
  const heap = state.core.HEAPU8;
  const dv = new DataView(heap.buffer, heap.byteOffset + state.mainMemPtr, 4 * 1024 * 1024);

  const fieldPtr = dv.getUint32(0x092290, true);
  let zoneId = dv.getUint16(0x20F310, true);
  const tileX = dv.getUint16(0x20F35C, true);
  const tileZ = dv.getUint16(0x20F35E, true);
  const tileY = dv.getInt16(0x20F360, true);
  let worldX = dv.getInt32(0x20F364, true) / 65536.0;
  let worldZ = dv.getInt32(0x20F368, true) / 65536.0;
  let fieldLoaded = false;

  if (fieldPtr >= 0x021F0000 && fieldPtr < 0x023E0000) {
    const fOff = fieldPtr - 0x02000000;
    const fzId = dv.getUint16(fOff + 0x244, true);
    if (fzId > 0 && fzId < 1300) {
      zoneId = fzId;
      const fx = dv.getInt32(fOff + 0x248, true) / 65536.0;
      const fz = dv.getInt32(fOff + 0x250, true) / 65536.0;
      if (Math.abs(fx - tileX) < 4 && Math.abs(fz - tileZ) < 4) {
        worldX = fx;
        worldZ = fz;
        fieldLoaded = true;
      }
    }
  }

  const valid = zoneId > 0 && zoneId < 1300 && (tileX !== 0 || tileZ !== 0);
  let moving = false;
  if (valid && state.prevWorldX !== null) {
    const dx = worldX - state.prevWorldX;
    const dz = worldZ - state.prevWorldZ;
    if ((Math.abs(dx) > 0.005 || Math.abs(dz) > 0.005) && Math.abs(dx) < 3 && Math.abs(dz) < 3) {
      moving = true;
      state.lastDir = Math.abs(dx) >= Math.abs(dz) ? (dx > 0 ? 3 : 2) : (dz > 0 ? 1 : 0);
      state.walkTick = (state.walkTick + 1) % 16;
      state.walkFrame = [0, 1, 0, 2][Math.floor(state.walkTick / 4)];
    }
  }
  if (!moving) state.walkFrame = 0;
  state.prevWorldX = worldX;
  state.prevWorldZ = worldZ;

  const inBattle = valid && !fieldLoaded && fieldPtr === 0;
  const placeName = state.zoneNames[zoneId] || `Zone ${zoneId}`;

  state.localOverworld = {
    valid,
    zoneId,
    placeName,
    x: tileX,
    z: tileZ,
    y: tileY,
    worldX: Number(worldX.toFixed(3)),
    worldZ: Number(worldZ.toFixed(3)),
    dir: state.lastDir,
    moving,
    walkFrame: state.walkFrame,
    inBattle: inBattle || !!state.activeBattle
  };

  // Update location HUD tag
  const hudTag = document.getElementById('hudLocationTag');
  if (valid) {
    hudTag.classList.remove('hidden');
    hudTag.textContent = `${placeName} (${tileX}, ${tileZ})`;
  }

  // Locate & decode live party periodically
  if (cachedPartyRamOff === null) {
    for (let off = 0x20C000; off < 0x228000; off += 4) {
      if (dv.getUint32(off, true) === 6) {
        const cnt = dv.getUint32(off + 4, true);
        if (cnt >= 1 && cnt <= 6 && decodeLiveMon(dv, off + 8)) {
          cachedPartyRamOff = off;
          break;
        }
      }
    }
  }
  if (cachedPartyRamOff !== null) {
    const cnt = dv.getUint32(cachedPartyRamOff + 4, true);
    if (cnt >= 1 && cnt <= 6) {
      const party = [];
      for (let s = 0; s < cnt; s++) {
        const m = decodeLiveMon(dv, cachedPartyRamOff + 8 + s * 220);
        if (m) party.push({ slot: s, ...m });
      }
      state.localParty = party;
    }
  }
}

// --- Main 60Hz Emulation + Save Auto-Persist + 20Hz Overworld Sync Loop ---
let frameCounter = 0;
function tickFrame() {
  requestAnimationFrame(tickFrame);
  if (!state.romLoaded || !state.core) return;

  const steps = state.inCoopLockstep ? 1 : state.speedMultiplier;
  for (let s = 0; s < steps; s++) {
    const isLast = s === steps - 1;
    state.core._runFrame(
      isLast ? 1 : 0,
      state.keysMask,
      state.touchActive ? 1 : 0,
      state.touchX,
      state.touchY
    );
  }

  const heap = state.core.HEAPU8;
  const topRgba = heap.subarray(state.fbPtr, state.fbPtr + 256 * 192 * 4);
  const botRgba = heap.subarray(state.fbPtr + 256 * 192 * 4, state.fbPtr + 256 * 384 * 4);
  display.renderDualFrame(topRgba, botRgba);

  pollBw2Ram();
  renderRemotePlayersOverlay(spriteOverlayCanvas, state.localOverworld, [...state.peersMap.values()]);

  frameCounter++;
  // Stream Overworld coordinates at ~20Hz when in a room
  if (frameCounter % 3 === 0 && state.myPlayerId && state.localOverworld?.valid) {
    fetch('/api/room/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'OVERWORLD_STATE',
        overworld: state.localOverworld,
        progression: { difficulty: document.getElementById('encDiffSelect').value, badges: 0 },
        partySummary: state.localParty.length ? state.localParty : [{ species: 501, speciesName: 'Oshawott', level: 6, hp: 22, maxHp: 22, isEgg: false }]
      })
    }).catch(() => {});
  }

  // Persist SRAM automatically whenever the in-game SAVE writes to flash!
  if (frameCounter % 60 === 0 && state.core._savUpdateChangeFlag() === 1) {
    const sz = state.core._savGetSize();
    const ptr = state.core._savGetPointer(0) >>> 0;
    const copy = heap.slice(ptr, ptr + sz);
    fetch('/api/save', { method: 'POST', body: copy }).then(r => r.json()).then(d => {
      if (d.ok) {
        document.getElementById('saveStatusText').textContent = `Đã tự động lưu Save riêng lúc ${new Date().toLocaleTimeString()} (SHA: ${d.sha256.slice(0, 10)}).`;
      }
    }).catch(() => {});
  }
}
requestAnimationFrame(tickFrame);

// --- P2P Room & Battle Coordinator Events ---
async function initNetworkFeed() {
  try {
    const infoRes = await fetch('/api/network-info');
    const info = await infoRes.json();
    state.zoneNames = info.zoneNames || {};
    document.getElementById('playerNameInput').value = info.profileId === 'player2' ? 'Nova' : (info.profileId === 'player3' ? 'Hugh' : 'Kai');
    renderLanRooms(info.lanRooms || []);
  } catch {}

  const es = new EventSource('/api/events');
  es.addEventListener('lan_rooms', (ev) => {
    const data = JSON.parse(ev.data);
    renderLanRooms(data.rooms || []);
  });
  es.addEventListener('p2p_event', (ev) => {
    const { p2pType, msg } = JSON.parse(ev.data);
    handleP2pMessage(p2pType, msg);
  });
}
initNetworkFeed();

function renderLanRooms(rooms) {
  const el = document.getElementById('lanRoomsList');
  if (!rooms.length) {
    el.textContent = 'Chưa thấy phòng nào đang mở trên LAN / VPN. Bạn có thể bấm Tạo Phòng hoặc nhập trực tiếp IP:Port.';
    return;
  }
  el.innerHTML = rooms.map(r => `
    <div class="ep-row">
      <span><strong>${r.roomName}</strong> (${r.activePlayers}/${r.maxPlayers}) · ${r.kind} · <code>${r.connectEndpoint}</code></span>
      <button class="btn-sm btn-accent" data-join="${r.connectEndpoint}">Vào ngay</button>
    </div>
  `).join('');
  for (const b of el.querySelectorAll('[data-join]')) {
    b.addEventListener('click', () => joinRoomByTarget(b.dataset.join));
  }
}

document.getElementById('btnHostRoom').addEventListener('click', async () => {
  const playerName = document.getElementById('playerNameInput').value.trim() || 'Host';
  const port = Number(document.getElementById('hostPortInput').value) || 7777;
  const res = await fetch('/api/room/host', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerName, port, roomName: `Phòng ${playerName}` })
  });
  const data = await res.json();
  if (!data.ok) {
    alert(`Không thể mở cổng ${port}: ${data.error}`);
    return;
  }
  renderHostEndpoints(data.host.endpoints || [], data.host.port);
  applyWelcome(data.welcome);
});

async function joinRoomByTarget(codeOrEndpoint) {
  const playerName = document.getElementById('playerNameInput').value.trim() || 'Guest';
  const res = await fetch('/api/room/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerName, codeOrEndpoint })
  });
  const data = await res.json();
  if (!data.ok) {
    alert(`Không thể vào phòng (${data.code}): ${data.error}`);
    return;
  }
  document.getElementById('hostEndpointsBox').innerHTML = `<div>Đã kết nối tới Host: <code>${data.target}</code></div>`;
  applyWelcome(data.welcome);
}

document.getElementById('btnJoinRoom').addEventListener('click', () => {
  const val = document.getElementById('joinCodeInput').value.trim();
  if (!val) return alert('Hãy nhập Mã phòng (vd XXXXXX-XXXXXX) hoặc IP:Port (vd 192.168.1.10:7777)!');
  joinRoomByTarget(val);
});

document.getElementById('btnLeaveRoom').addEventListener('click', async () => {
  await fetch('/api/room/leave', { method: 'POST' });
  resetRoomUi();
});

function renderHostEndpoints(endpoints, port) {
  const box = document.getElementById('hostEndpointsBox');
  if (!endpoints.length) {
    box.innerHTML = `<div>Đang mở cổng TCP <code>0.0.0.0:${port}</code> (Localhost <code>127.0.0.1:${port}</code>)</div>`;
    return;
  }
  box.innerHTML = `<div class="sub-hdr" style="margin-top:0;">Chia sẻ cho bạn bè (Cùng Wi-Fi / VPN / Port-Forward):</div>` +
    endpoints.map(ep => `
      <div class="ep-row">
        <span><strong>${ep.kind}</strong>: <code>${ep.endpoint}</code> · Mã: <code>${ep.roomCode}</code></span>
        <button class="btn-sm" onclick="navigator.clipboard?.writeText('${ep.endpoint}')">Copy IP</button>
      </div>
    `).join('');
}

function applyWelcome(welcome) {
  state.myPlayerId = welcome.playerId;
  state.mySlot = welcome.slot;
  state.myRole = welcome.role;
  document.getElementById('notConnectedBox').classList.add('hidden');
  document.getElementById('connectedRoomBox').classList.remove('hidden');
  document.getElementById('netDot').classList.add('online');
  updateRoomRoster(welcome.room);
}

function resetRoomUi() {
  state.myPlayerId = null;
  state.roomState = null;
  state.peersMap.clear();
  state.activeBattle = null;
  state.inCoopLockstep = false;
  document.getElementById('notConnectedBox').classList.remove('hidden');
  document.getElementById('connectedRoomBox').classList.add('hidden');
  document.getElementById('netDot').classList.remove('online');
  document.getElementById('roomPill').textContent = 'Solo · Offline';
}

function updateRoomRoster(room) {
  if (!room) return;
  state.roomState = room;
  document.getElementById('memberCount').textContent = String(room.members.length);
  document.getElementById('roomPill').textContent = `${room.roomName} · ${room.members.length}/3 Online`;

  const ul = document.getElementById('roomMembersList');
  ul.innerHTML = room.members.map(m => {
    const isMe = m.playerId === state.myPlayerId;
    const roleTag = m.role === 'host' ? '👑 Chủ phòng' : (m.role === 'waiting' ? '⏳ Nhóm chờ (giữa trận)' : '🎮 Khách');
    const loc = m.overworld?.placeName || 'Chưa vào map';
    const conn = !m.connected ? '⚠️ Mất mạng' : (m.inBackground ? '🌙 Ở nền' : '🟢 Sẵn sàng');
    return `<li class="member-item">
      <span><strong>${m.name}</strong> ${isMe ? '(Bạn)' : ''} · ${roleTag}<br/><small style="color:#94a3b8">${loc} (${m.overworld?.x ?? 0}, ${m.overworld?.z ?? 0})</small></span>
      <span>${conn}</span>
    </li>`;
  }).join('');

  // Sync peers map
  const activeIds = new Set();
  for (const m of room.members) {
    if (m.playerId === state.myPlayerId || m.role === 'waiting' || !m.connected) continue;
    activeIds.add(m.playerId);
    state.peersMap.set(m.playerId, { playerId: m.playerId, slot: m.slot, name: m.name, overworld: m.overworld });
  }
  for (const id of [...state.peersMap.keys()]) {
    if (!activeIds.has(id)) state.peersMap.delete(id);
  }
}

function handleP2pMessage(type, msg) {
  if (type === 'ROOM_SNAPSHOT') {
    updateRoomRoster(msg.room);
  } else if (type === 'PEER_OVERWORLD') {
    state.peersMap.set(msg.playerId, {
      playerId: msg.playerId,
      slot: msg.slot,
      name: msg.name,
      overworld: msg.overworld
    });
  } else if (type === 'BATTLE_INVITE_INCOMING') {
    const box = document.getElementById('incomingInviteBox');
    box.classList.remove('hidden');
    box.innerHTML = `
      <div><strong>${msg.fromName}</strong> mời đánh Co-op (${msg.encounter?.kind === 'wild' ? 'Wild Pokémon' : 'Trainer NPC'} · Độ khó: <strong>${msg.difficulty}</strong>)!</div>
      <div class="row-gap" style="margin-top:6px;">
        <button class="btn-primary btn-sm" id="btnAcceptInv">Đồng ý</button>
        <button class="btn-danger btn-sm" id="btnDeclineInv">Từ chối</button>
      </div>
    `;
    document.getElementById('btnAcceptInv').onclick = () => {
      box.classList.add('hidden');
      sendP2p({ type: 'BATTLE_INVITE_RESPONSE', inviteId: msg.inviteId, decision: 'accept' });
    };
    document.getElementById('btnDeclineInv').onclick = () => {
      box.classList.add('hidden');
      sendP2p({ type: 'BATTLE_INVITE_RESPONSE', inviteId: msg.inviteId, decision: 'decline' });
    };
  } else if (type === 'BATTLE_PREPARE_TEAM') {
    state.activeBattle = msg;
    state.inCoopLockstep = true;
    document.getElementById('initiateBattleBox').classList.add('hidden');
    document.getElementById('teamSelectBox').classList.remove('hidden');
    document.getElementById('teamSelectHeader').textContent =
      `Chế độ ${msg.mode === 'TRIPLE_3P' ? 'Triple 3 Người (tối đa 2 Pokémon/người)' : 'Double 2 Người (tối đa 3 Pokémon/người)'} · Độ khó: ${msg.difficulty}`;
    renderPartyCheckboxes(msg.maxSlotsPerPlayer);
  } else if (type === 'BATTLE_TEAM_STATUS') {
    document.getElementById('peerTeamStatus').textContent =
      msg.teamStatus.map(s => `${s.playerId}: ${s.ready ? `✅ Sẵn sàng (${s.count} con, mở sân ${s.leadSpecies})` : '⏳ Đang chọn...'}`).join(' | ');
  } else if (type === 'BATTLE_LOAD_STAGE') {
    document.getElementById('teamSelectBox').classList.add('hidden');
    sendP2p({ type: 'BATTLE_STAGE_LOADED', battleId: msg.battleId, failed: false });
  } else if (type === 'BATTLE_START_TURN') {
    document.getElementById('activeTurnBox').classList.remove('hidden');
    document.getElementById('turnHeaderText').textContent = `Trận ${msg.battleId} · Lượt ${msg.turn} — Hãy chọn hành động`;
    document.getElementById('turnResolutionLog').innerHTML = '';
  } else if (type === 'BATTLE_TURN_RESOLVED') {
    state.activeBattle.turn = msg.nextTurn;
    document.getElementById('turnHeaderText').textContent = `Trận ${msg.battleId} · Lượt ${msg.nextTurn}`;
    const log = document.getElementById('turnResolutionLog');
    const capText = msg.captureOutcome
      ? (msg.captureOutcome.caught ? `🎉 ${msg.captureOutcome.catcherPlayerId} đã bắt thành công!` : `${msg.captureOutcome.catcherPlayerId} ném bóng trượt!`)
      : '';
    log.innerHTML += `<div>[Lượt ${msg.turn}] Seed=${msg.turnSeed.toString(16)} · ${msg.actions.map(a => `${a.playerId}:${a.command.action}${a.cancelledReason ? '(hủy không trừ bóng)' : ''}`).join(', ')} ${capText}</div>`;
  } else if (type === 'BATTLE_FINAL_RESULT') {
    state.inCoopLockstep = false;
    document.getElementById('activeTurnBox').classList.add('hidden');
    const myReceipt = msg.perPlayerReceipts?.[state.myPlayerId];
    commitBattleResultToIndependentSave(msg.battleId, myReceipt);
  } else if (type === 'BATTLE_SAFE_ABORT') {
    state.inCoopLockstep = false;
    state.activeBattle = null;
    document.getElementById('teamSelectBox').classList.add('hidden');
    document.getElementById('activeTurnBox').classList.add('hidden');
    alert(`Trận Co-op đã hủy an toàn (${msg.code}): ${msg.message}`);
  }
}

function sendP2p(payload) {
  return fetch('/api/room/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

// --- Battle Initiation, Team Picker & Atomic Save Commit ---
document.getElementById('btnTriggerCoopBattle').addEventListener('click', () => {
  document.getElementById('initiateBattleBox').classList.toggle('hidden');
});
document.getElementById('btnCancelInitiate').addEventListener('click', () => {
  document.getElementById('initiateBattleBox').classList.add('hidden');
});
document.getElementById('btnPlaySoloNow').addEventListener('click', () => {
  document.getElementById('initiateBattleBox').classList.add('hidden');
});
document.getElementById('btnSendCoopInvite').addEventListener('click', () => {
  const kind = document.getElementById('encKindSelect').value;
  const difficulty = document.getElementById('encDiffSelect').value;
  sendP2p({
    type: 'BATTLE_INVITE_REQUEST',
    encounter: { kind, difficulty, wildCount: 1, requiresEqualProgression: false }
  });
});

function renderPartyCheckboxes(maxSlots) {
  const party = state.localParty.length
    ? state.localParty
    : [{ slot: 0, species: 501, speciesName: 'Oshawott', level: 6, hp: 22, maxHp: 22, isEgg: false }];
  const wrap = document.getElementById('myPartyCheckboxes');
  wrap.innerHTML = party.map((m, idx) => `
    <label style="display:flex;align-items:center;gap:6px;">
      <input type="checkbox" class="mon-chk" data-idx="${idx}" ${idx < maxSlots && m.hp > 0 && !m.isEgg ? 'checked' : ''} ${m.hp <= 0 || m.isEgg ? 'disabled' : ''} />
      <span>#${idx + 1} <strong>${m.speciesName}</strong> Lv.${m.level} (HP ${m.hp}/${m.maxHp})</span>
    </label>
  `).join('');
  wrap.onchange = () => {
    // Re-send unready if modified!
    const chosen = collectChosenParty(party, maxSlots);
    if (chosen.length >= 1) {
      sendP2p({ type: 'BATTLE_TEAM_SELECT', battleId: state.activeBattle.battleId, selectedParty: chosen, ready: false, modifiedAfterReady: true });
    }
  };
}

function collectChosenParty(party, maxSlots) {
  const chks = [...document.querySelectorAll('.mon-chk:checked')].slice(0, maxSlots);
  return chks.map(c => party[Number(c.dataset.idx)]).filter(Boolean);
}

document.getElementById('btnConfirmTeamReady').addEventListener('click', () => {
  const party = state.localParty.length
    ? state.localParty
    : [{ slot: 0, species: 501, speciesName: 'Oshawott', level: 6, hp: 22, maxHp: 22, isEgg: false }];
  const chosen = collectChosenParty(party, state.activeBattle?.maxSlotsPerPlayer || 3);
  sendP2p({
    type: 'BATTLE_TEAM_SELECT',
    battleId: state.activeBattle.battleId,
    selectedParty: chosen,
    ready: true
  });
});

for (const btn of document.querySelectorAll('.cmd-btn')) {
  btn.addEventListener('click', () => {
    if (!state.activeBattle) return;
    sendP2p({
      type: 'BATTLE_TURN_COMMAND',
      battleId: state.activeBattle.battleId,
      turn: state.activeBattle.turn || 1,
      command: { action: btn.dataset.act, targetSlot: 0 }
    });
  });
}

document.getElementById('btnThrowWildBall').addEventListener('click', () => {
  if (!state.activeBattle) return;
  sendP2p({
    type: 'BATTLE_TURN_COMMAND',
    battleId: state.activeBattle.battleId,
    turn: state.activeBattle.turn || 1,
    command: {
      action: 'BALL',
      ballItemId: 4, // Poké Ball
      ballCountAvailable: 5,
      targetWildSlot: 0,
      catchThreshold: 0xFFFF,
      targetPokemonSnapshot: { species: 506, speciesName: 'Lillipup', level: 4 }
    }
  });
});

document.getElementById('btnFinishWin').addEventListener('click', () => {
  if (!state.activeBattle) return;
  sendP2p({
    type: 'BATTLE_TURN_COMMAND',
    battleId: state.activeBattle.battleId,
    turn: state.activeBattle.turn || 1,
    command: { action: 'MOVE_1', finishBattleOutcome: 'WIN' }
  });
});

async function commitBattleResultToIndependentSave(battleId, receipt) {
  if (!state.core || !state.romLoaded) {
    sendP2p({ type: 'BATTLE_SAVE_COMMITTED', battleId });
    return;
  }
  const sz = state.core._savGetSize();
  const ptr = state.core._savGetPointer(0) >>> 0;
  const slice = state.core.HEAPU8.subarray(ptr, ptr + sz);
  // Encode base64 in chunks
  let binary = '';
  const STEP = 32768;
  for (let i = 0; i < slice.length; i += STEP) {
    binary += String.fromCharCode(...slice.subarray(i, i + STEP));
  }
  const dsvBase64 = btoa(binary);
  const res = await fetch('/api/battle/commit-save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ battleId, receipt, dsvBase64 })
  });
  const data = await res.json();
  if (data.ok) {
    document.getElementById('saveStatusText').textContent =
      `Đã chốt & xác minh Save trận ${battleId} (SHA: ${data.postApplySha256.slice(0, 10)}).`;
  }
}

// App lifecycle hook (iOS Home button / visibilitychange)
document.addEventListener('visibilitychange', () => {
  sendP2p({ type: 'APP_STATE', inBackground: document.hidden }).catch(() => {});
});
window.__onAppLifecycle = (st) => {
  sendP2p({ type: 'APP_STATE', inBackground: st === 'background' }).catch(() => {});
};
