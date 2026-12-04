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
  audioPtr: 0,
  mainMemPtr: 0,
  kbKeysMask: 0,
  padKeysMask: 0,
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
  peersMap: new Map(),
  activeBattle: null
};

// ================= DRAWER & HUD CONTROLS =================
const sideDrawer = document.getElementById('sideDrawer');
const drawerBackdrop = document.getElementById('drawerBackdrop');

function openDrawer(scrollToBattle = false) {
  sideDrawer.classList.remove('hidden');
  drawerBackdrop.classList.remove('hidden');
  if (scrollToBattle) {
    document.getElementById('battleCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function closeDrawer() {
  sideDrawer.classList.add('hidden');
  drawerBackdrop.classList.add('hidden');
}

document.getElementById('btnTogglePanel').addEventListener('click', () => {
  if (sideDrawer.classList.contains('hidden')) openDrawer(false);
  else closeDrawer();
});
document.getElementById('btnRoomQuick').addEventListener('click', () => openDrawer(false));
document.getElementById('btnQuickBattleSheet').addEventListener('click', () => openDrawer(true));
document.getElementById('btnCloseDrawer').addEventListener('click', closeDrawer);
drawerBackdrop.addEventListener('click', closeDrawer);

// Landscape screen focus toggle (50/50 vs Big Top Screen)
document.getElementById('btnLayoutSwap').addEventListener('click', () => {
  document.body.classList.toggle('landscape-focus');
});

// Fast-Forward 1-tap cycle (1x -> 2x -> 3x -> 1x) + synced select
const speedSelect = document.getElementById('speedSelect');
const btnFastForward = document.getElementById('btnFastForward');
function setSpeed(mult) {
  state.speedMultiplier = mult;
  speedSelect.value = String(mult);
  btnFastForward.textContent = `⏩ ${mult}x`;
  btnFastForward.classList.toggle('active-ff', mult > 1);
}
btnFastForward.addEventListener('click', () => {
  const next = state.speedMultiplier === 1 ? 2 : (state.speedMultiplier === 2 ? 3 : 1);
  setSpeed(next);
});
speedSelect.addEventListener('change', (e) => setSpeed(Number(e.target.value) || 1));

document.getElementById('shaderSelect').addEventListener('change', (e) => {
  display.setMode(e.target.value);
});

// ================= STEREO AUDIO ENGINE =================
let audioCtx = null;
let audioNode = null;
let audioEnabled = false;

function initOrToggleAudio() {
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor) return;
  if (!audioCtx) {
    audioCtx = new AudioCtor({ sampleRate: 44100 });
    if (state.core?._setSampleRate) {
      state.core._setSampleRate(audioCtx.sampleRate);
    }
    audioNode = audioCtx.createScriptProcessor(2048, 0, 2);
    audioNode.onaudioprocess = (ev) => {
      const outL = ev.outputBuffer.getChannelData(0);
      const outR = ev.outputBuffer.getChannelData(1);
      if (!audioEnabled || !state.romLoaded || !state.core || !state.audioPtr) {
        outL.fill(0);
        outR.fill(0);
        return;
      }
      const frames = outL.length;
      const got = state.core._fillAudioBuffer(frames);
      const i16 = state.core.HEAP16;
      const base = state.audioPtr >> 1;
      for (let i = 0; i < frames; i++) {
        if (i < got) {
          outL[i] = i16[base + i * 2] / 32768.0;
          outR[i] = i16[base + i * 2 + 1] / 32768.0;
        } else {
          outL[i] = 0;
          outR[i] = 0;
        }
      }
    };
    audioNode.connect(audioCtx.destination);
  }
  if (audioCtx.state === 'suspended') audioCtx.resume();
  audioEnabled = !audioEnabled;
  document.getElementById('btnAudio').textContent = audioEnabled ? '🔊' : '🔇';
}
document.getElementById('btnAudio').addEventListener('click', initOrToggleAudio);

// ================= MULTI-TOUCH 8-WAY D-PAD + DIAMOND ABXY + TRIGGERS =================
const dpadZone = document.getElementById('dpadZone');
const abxyZone = document.getElementById('abxyZone');
const visUp = document.getElementById('visUp');
const visDown = document.getElementById('visDown');
const visLeft = document.getElementById('visLeft');
const visRight = document.getElementById('visRight');
const visA = document.getElementById('visA');
const visB = document.getElementById('visB');
const visX = document.getElementById('visX');
const visY = document.getElementById('visY');
const directPadBtns = [...document.querySelectorAll('[data-pad-btn]')];

function evalDpadPoint(clientX, clientY, rect) {
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const dx = clientX - cx;
  const dy = clientY - cy;
  const dist = Math.hypot(dx, dy);
  if (dist < 10 || dist > rect.width * 0.85) return 0;
  // 8-way angle sectors (45 deg each; diagonals overlap 2 cardinal bits!)
  const angle = Math.atan2(dy, dx) * (180 / Math.PI); // -180..180 (0=Right, 90=Down, -90=Up)
  let bits = 0;
  if (angle >= -67.5 && angle <= 67.5) bits |= KEY_BITS.RIGHT;
  if (angle >= 22.5 && angle <= 157.5) bits |= KEY_BITS.DOWN;
  if (angle >= 112.5 || angle <= -112.5) bits |= KEY_BITS.LEFT;
  if (angle >= -157.5 && angle <= -22.5) bits |= KEY_BITS.UP;
  return bits;
}

function evalAbxyPoint(clientX, clientY, rect) {
  const relX = (clientX - rect.left) / rect.width;   // 0..1
  const relY = (clientY - rect.top) / rect.height;   // 0..1
  if (relX < -0.18 || relX > 1.18 || relY < -0.18 || relY > 1.18) return 0;

  // Normalized button centers in abxyZone (138x134):
  // X=(0.50, 0.18), Y=(0.17, 0.50), A=(0.83, 0.50), B=(0.50, 0.82)
  //Generous radius (0.31) allows rocking right thumb across B+A (Run + Talk) simultaneously!
  const centers = [
    [0.50, 0.18, KEY_BITS.X],
    [0.17, 0.50, KEY_BITS.Y],
    [0.83, 0.50, KEY_BITS.A],
    [0.50, 0.82, KEY_BITS.B]
  ];
  let bits = 0;
  for (const [bx, by, bit] of centers) {
    if (Math.hypot(relX - bx, relY - by) <= 0.30) {
      bits |= bit;
    }
  }
  return bits;
}

function syncPadVisuals(mask) {
  visUp.classList.toggle('pressed', (mask & KEY_BITS.UP) !== 0);
  visDown.classList.toggle('pressed', (mask & KEY_BITS.DOWN) !== 0);
  visLeft.classList.toggle('pressed', (mask & KEY_BITS.LEFT) !== 0);
  visRight.classList.toggle('pressed', (mask & KEY_BITS.RIGHT) !== 0);
  visA.classList.toggle('pressed', (mask & KEY_BITS.A) !== 0);
  visB.classList.toggle('pressed', (mask & KEY_BITS.B) !== 0);
  visX.classList.toggle('pressed', (mask & KEY_BITS.X) !== 0);
  visY.classList.toggle('pressed', (mask & KEY_BITS.Y) !== 0);
  for (const btn of directPadBtns) {
    const bit = KEY_BITS[btn.dataset.padBtn];
    btn.classList.toggle('pressed', (mask & bit) !== 0);
  }
}

const activeTouches = new Map(); // identifier -> { x, y }
let mouseDownPoint = null;

function recomputeGamepadMask() {
  let mask = 0;
  const dRect = dpadZone.getBoundingClientRect();
  const aRect = abxyZone.getBoundingClientRect();
  const btnRects = directPadBtns.map(b => ({ bit: KEY_BITS[b.dataset.padBtn], r: b.getBoundingClientRect() }));

  const points = [...activeTouches.values()];
  if (mouseDownPoint) points.push(mouseDownPoint);

  for (const pt of points) {
    mask |= evalDpadPoint(pt.x, pt.y, dRect);
    mask |= evalAbxyPoint(pt.x, pt.y, aRect);
    for (const { bit, r } of btnRects) {
      if (pt.x >= r.left - 8 && pt.x <= r.right + 8 && pt.y >= r.top - 8 && pt.y <= r.bottom + 8) {
        mask |= bit;
      }
    }
  }
  state.padKeysMask = mask;
  syncPadVisuals(mask);
}

const controllerDeck = document.getElementById('controllerDeck');
controllerDeck.addEventListener('touchstart', (e) => {
  if (e.target.id === 'btnQuickBattleSheet') return;
  e.preventDefault();
  for (const t of e.changedTouches) activeTouches.set(t.identifier, { x: t.clientX, y: t.clientY });
  recomputeGamepadMask();
}, { passive: false });

controllerDeck.addEventListener('touchmove', (e) => {
  e.preventDefault();
  for (const t of e.changedTouches) {
    if (activeTouches.has(t.identifier)) activeTouches.set(t.identifier, { x: t.clientX, y: t.clientY });
  }
  recomputeGamepadMask();
}, { passive: false });

function handleTouchRelease(e) {
  for (const t of e.changedTouches) activeTouches.delete(t.identifier);
  if (e.touches.length === 0) activeTouches.clear();
  recomputeGamepadMask();
}
controllerDeck.addEventListener('touchend', handleTouchRelease, { passive: false });
controllerDeck.addEventListener('touchcancel', handleTouchRelease, { passive: false });

// Desktop mouse support on onscreen controller
controllerDeck.addEventListener('mousedown', (e) => {
  if (e.target.id === 'btnQuickBattleSheet') return;
  mouseDownPoint = { x: e.clientX, y: e.clientY };
  recomputeGamepadMask();
});
window.addEventListener('mousemove', (e) => {
  if (!mouseDownPoint) return;
  mouseDownPoint = { x: e.clientX, y: e.clientY };
  recomputeGamepadMask();
});
window.addEventListener('mouseup', () => {
  if (!mouseDownPoint) return;
  mouseDownPoint = null;
  recomputeGamepadMask();
});

// Keyboard support (PC / iPad Magic Keyboard)
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  const bit = KEYBOARD_MAP[e.code];
  if (bit) {
    state.kbKeysMask |= bit;
    e.preventDefault();
  }
});
window.addEventListener('keyup', (e) => {
  const bit = KEYBOARD_MAP[e.code];
  if (bit) {
    state.kbKeysMask &= ~bit;
    e.preventDefault();
  }
});

// ================= BOTTOM DS TOUCHSCREEN STYLUS =================
function updateStylusCoords(clientX, clientY) {
  const rect = bottomCanvas.getBoundingClientRect();
  state.touchX = Math.max(0, Math.min(255, Math.floor(((clientX - rect.left) / rect.width) * 256)));
  state.touchY = Math.max(0, Math.min(191, Math.floor(((clientY - rect.top) / rect.height) * 192)));
}
bottomCanvas.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  state.touchActive = true;
  updateStylusCoords(e.clientX, e.clientY);
  bottomCanvas.setPointerCapture?.(e.pointerId);
});
bottomCanvas.addEventListener('pointermove', (e) => {
  if (state.touchActive) updateStylusCoords(e.clientX, e.clientY);
});
bottomCanvas.addEventListener('pointerup', () => { state.touchActive = false; });
bottomCanvas.addEventListener('pointercancel', () => { state.touchActive = false; });

// ================= ROM STREAMING + ZERO-RAM BPS AUTO-PATCHER =================
async function ensureCore() {
  if (state.core) return state.core;
  globalThis.wasmReady = () => {};
  const core = await createDesmume({ locateFile: (p) => `/core/${p}` });
  if (audioCtx && core._setSampleRate) core._setSampleRate(audioCtx.sampleRate);
  state.core = core;
  return core;
}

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
    if (actualCrc !== expectedSrcCrc) return false;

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

async function loadRomFromStreamOrFile(sourceDesc, totalSize, writeChunksFn) {
  const statusEl = document.getElementById('romStatusText');
  const quickBtn = document.getElementById('btnQuickStartRom');
  statusEl.textContent = `Đang nạp ${sourceDesc} (${(totalSize / 1048576).toFixed(0)} MB)...`;
  if (quickBtn) quickBtn.textContent = '⏳ Đang khởi động máy DS...';

  const core = await ensureCore();

  try {
    const savRes = await fetch('/api/save?format=sav');
    if (savRes.status === 200) {
      const savBytes = new Uint8Array(await savRes.arrayBuffer());
      try { core.FS.writeFile('/rom.sav', savBytes); } catch {}
      document.getElementById('saveStatusText').textContent = `Đã nạp Save riêng (${(savBytes.byteLength / 1024).toFixed(0)} KB).`;
    }
  } catch {}

  const romPtr = core._prepareRomBuffer(totalSize) >>> 0;
  await writeChunksFn(core, romPtr);

  const rc = core._loadROM(totalSize);
  if (rc !== 0) {
    statusEl.textContent = `Lỗi nạp ROM (_loadROM=${rc}). Hãy chọn đúng file Boundless Black 2 v1.0.8.nds.`;
    if (quickBtn) quickBtn.textContent = '▶ Chơi Ngay (Nạp từ thư mục App)';
    return;
  }

  state.fbPtr = core._getSymbol(4) >>> 0;
  state.audioPtr = core._getSymbol(6) >>> 0;
  state.mainMemPtr = core._getSymbol(7) >>> 0;
  state.romLoaded = true;

  document.getElementById('bootWelcomeOverlay')?.classList.add('hidden');
  closeDrawer();
  statusEl.textContent = `Đang chạy: ${sourceDesc}`;
}

async function triggerAutoLoadLocalRom() {
  const res = await fetch('/api/local-rom?patched=1');
  if (!res.ok) {
    document.getElementById('romStatusText').textContent = 'Chưa thấy file .nds trong thư mục App; hãy bấm "Chọn file .nds".';
    openDrawer(false);
    return;
  }
  const len = Number(res.headers.get('Content-Length'));
  const mode = res.headers.get('X-Rom-Mode') === 'coop-patched-copy'
    ? 'Boundless Black 2 v1.0.8 (Co-op)'
    : 'Boundless Black 2 v1.0.8';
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
}

async function handlePickedRomFile(file) {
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
    document.getElementById('romStatusText').textContent = `Đang chạy: ${file.name} (Đã tự ghép bản Co-op BPS)`;
  }
}

document.getElementById('btnAutoLoadRom').addEventListener('click', triggerAutoLoadLocalRom);
document.getElementById('btnQuickStartRom').addEventListener('click', triggerAutoLoadLocalRom);
document.getElementById('romFileInput').addEventListener('change', (e) => handlePickedRomFile(e.target.files?.[0]));
document.getElementById('romFileInputQuick').addEventListener('change', (e) => handlePickedRomFile(e.target.files?.[0]));

// ================= SAVE IMPORT / EXPORT =================
document.getElementById('saveFileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const ab = await file.arrayBuffer();
  const res = await fetch('/api/save', { method: 'POST', body: ab });
  const data = await res.json();
  if (data.ok) {
    document.getElementById('saveStatusText').textContent = `Đã nhập Save ${file.name}. Hãy nạp lại ROM để vào CONTINUE.`;
  }
});
document.getElementById('btnExportDsv').addEventListener('click', () => { window.location.href = '/api/save?format=dsv'; });
document.getElementById('btnExportSav').addEventListener('click', () => { window.location.href = '/api/save?format=sav'; });

// ================= LIVE RAM BRIDGE (COORDINATES + PARTY) =================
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
  return {
    pid,
    species,
    speciesName: `Pokémon #${species}`,
    level: st[2] & 0xFF,
    hp: st[3],
    maxHp: st[4],
    isEgg
  };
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

  const hudTag = document.getElementById('hudLocationTag');
  if (valid) {
    hudTag.classList.remove('hidden');
    hudTag.textContent = `${placeName} (${tileX}, ${tileZ})`;
  }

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

// ================= MAIN 60HZ LOOP =================
let frameCounter = 0;
function tickFrame() {
  requestAnimationFrame(tickFrame);
  if (!state.romLoaded || !state.core) return;

  const combinedKeys = state.kbKeysMask | state.padKeysMask;
  const steps = state.inCoopLockstep ? 1 : state.speedMultiplier;
  for (let s = 0; s < steps; s++) {
    state.core._runFrame(
      s === steps - 1 ? 1 : 0,
      combinedKeys,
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

  if (frameCounter % 60 === 0 && state.core._savUpdateChangeFlag() === 1) {
    const sz = state.core._savGetSize();
    const ptr = state.core._savGetPointer(0) >>> 0;
    const copy = heap.slice(ptr, ptr + sz);
    fetch('/api/save', { method: 'POST', body: copy }).then(r => r.json()).then(d => {
      if (d.ok) {
        document.getElementById('saveStatusText').textContent = `Đã lưu Save lúc ${new Date().toLocaleTimeString()} (SHA: ${d.sha256.slice(0, 8)}).`;
      }
    }).catch(() => {});
  }
}
requestAnimationFrame(tickFrame);

// ================= P2P ROOM & FLOATING INVITE TOAST =================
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
    el.textContent = 'Chưa thấy phòng nào đang mở trên Wi-Fi / VPN. Hãy bấm Tạo Phòng hoặc nhập IP:Port.';
    return;
  }
  el.innerHTML = rooms.map(r => `
    <div class="ep-row">
      <span><strong>${r.roomName}</strong> (${r.activePlayers}/${r.maxPlayers}) · <code>${r.connectEndpoint}</code></span>
      <button class="btn-accent" data-join="${r.connectEndpoint}" type="button">Vào</button>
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
  document.getElementById('hostEndpointsBox').innerHTML = `<div>Đã nối tới Host: <code>${data.target}</code></div>`;
  applyWelcome(data.welcome);
}

document.getElementById('btnJoinRoom').addEventListener('click', () => {
  const val = document.getElementById('joinCodeInput').value.trim();
  if (!val) return alert('Hãy nhập Mã phòng hoặc IP:Port (vd 192.168.1.10:7777)!');
  joinRoomByTarget(val);
});

document.getElementById('btnLeaveRoom').addEventListener('click', async () => {
  await fetch('/api/room/leave', { method: 'POST' });
  resetRoomUi();
});

function renderHostEndpoints(endpoints, port) {
  const box = document.getElementById('hostEndpointsBox');
  if (!endpoints.length) {
    box.innerHTML = `<div>Đang mở cổng TCP <code>0.0.0.0:${port}</code></div>`;
    return;
  }
  box.innerHTML = `<div class="sub-hdr" style="margin-top:0;">Gửi Mã hoặc IP này cho bạn bè:</div>` +
    endpoints.map(ep => `
      <div class="ep-row">
        <span><strong>${ep.kind}</strong>: <code>${ep.endpoint}</code><br/><small>Mã: <code>${ep.roomCode}</code></small></span>
        <button class="btn-outline" onclick="navigator.clipboard?.writeText('${ep.endpoint}')" type="button">Copy</button>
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
  document.getElementById('roomPill').textContent = `${room.roomName} (${room.members.length}/3)`;

  const ul = document.getElementById('roomMembersList');
  ul.innerHTML = room.members.map(m => {
    const isMe = m.playerId === state.myPlayerId;
    const roleTag = m.role === 'host' ? '👑 Chủ phòng' : (m.role === 'waiting' ? '⏳ Đang chờ' : '🎮 Khách');
    const loc = m.overworld?.placeName || 'Chưa vào map';
    const conn = !m.connected ? '⚠️ Mất mạng' : (m.inBackground ? '🌙 Ở nền' : '🟢 Online');
    return `<li class="member-item">
      <span><strong>${m.name}</strong> ${isMe ? '(Bạn)' : ''} · ${roleTag}<br/><small style="color:#94a3b8">${loc} (${m.overworld?.x ?? 0}, ${m.overworld?.z ?? 0})</small></span>
      <span>${conn}</span>
    </li>`;
  }).join('');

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

function showInviteBannerEverywhere(msg) {
  const html = `
    <div style="margin-bottom:8px;">⚔️ <strong>${msg.fromName}</strong> mời đánh Co-op (${msg.encounter?.kind === 'wild' ? 'Wild Pokémon' : 'Trainer'} · <strong>${msg.difficulty}</strong>)!</div>
    <div class="row-gap">
      <button class="btn-primary js-acc-inv" type="button" style="padding:6px 12px;border-radius:7px;border:none;color:#fff;font-weight:700;">Đồng ý</button>
      <button class="btn-danger js-dec-inv" type="button" style="padding:6px 12px;border-radius:7px;border:none;color:#fff;font-weight:700;">Từ chối</button>
    </div>
  `;
  const box = document.getElementById('incomingInviteBox');
  const toast = document.getElementById('floatingInviteToast');
  box.innerHTML = html;
  toast.innerHTML = html;
  box.classList.remove('hidden');
  toast.classList.remove('hidden');

  const respond = (decision) => {
    box.classList.add('hidden');
    toast.classList.add('hidden');
    sendP2p({ type: 'BATTLE_INVITE_RESPONSE', inviteId: msg.inviteId, decision });
    if (decision === 'accept') openDrawer(true);
  };
  for (const b of document.querySelectorAll('.js-acc-inv')) b.onclick = () => respond('accept');
  for (const b of document.querySelectorAll('.js-dec-inv')) b.onclick = () => respond('decline');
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
    showInviteBannerEverywhere(msg);
  } else if (type === 'BATTLE_PREPARE_TEAM') {
    state.activeBattle = msg;
    state.inCoopLockstep = true;
    document.getElementById('floatingInviteToast').classList.add('hidden');
    document.getElementById('initiateBattleBox').classList.add('hidden');
    document.getElementById('teamSelectBox').classList.remove('hidden');
    document.getElementById('teamSelectHeader').textContent =
      `${msg.mode === 'TRIPLE_3P' ? 'Triple 3 Người (tối đa 2 con/người)' : 'Double 2 Người (tối đa 3 con/người)'} · ${msg.difficulty}`;
    renderPartyCheckboxes(msg.maxSlotsPerPlayer);
    openDrawer(true);
  } else if (type === 'BATTLE_TEAM_STATUS') {
    document.getElementById('peerTeamStatus').textContent =
      msg.teamStatus.map(s => `${s.playerId}: ${s.ready ? `✅ Sẵn sàng (${s.count} con)` : '⏳ Đang chọn...'}`).join(' | ');
  } else if (type === 'BATTLE_LOAD_STAGE') {
    document.getElementById('teamSelectBox').classList.add('hidden');
    sendP2p({ type: 'BATTLE_STAGE_LOADED', battleId: msg.battleId, failed: false });
  } else if (type === 'BATTLE_START_TURN') {
    document.getElementById('activeTurnBox').classList.remove('hidden');
    document.getElementById('turnHeaderText').textContent = `Trận ${msg.battleId} · Lượt ${msg.turn} — Chọn hành động`;
    document.getElementById('turnResolutionLog').innerHTML = '';
  } else if (type === 'BATTLE_TURN_RESOLVED') {
    state.activeBattle.turn = msg.nextTurn;
    document.getElementById('turnHeaderText').textContent = `Trận ${msg.battleId} · Lượt ${msg.nextTurn}`;
    const log = document.getElementById('turnResolutionLog');
    const capText = msg.captureOutcome
      ? (msg.captureOutcome.caught ? `🎉 ${msg.captureOutcome.catcherPlayerId} bắt trúng!` : `${msg.captureOutcome.catcherPlayerId} ném trượt!`)
      : '';
    log.innerHTML += `<div>[L${msg.turn}] ${msg.actions.map(a => `${a.playerId}:${a.command.action}${a.cancelledReason ? '(hoàn bóng)' : ''}`).join(', ')} ${capText}</div>`;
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

// ================= BATTLE COORDINATOR CONTROLS =================
document.getElementById('btnTriggerCoopBattle').addEventListener('click', () => {
  document.getElementById('initiateBattleBox').classList.toggle('hidden');
});
document.getElementById('btnCancelInitiate').addEventListener('click', () => {
  document.getElementById('initiateBattleBox').classList.add('hidden');
});
document.getElementById('btnPlaySoloNow').addEventListener('click', () => {
  document.getElementById('initiateBattleBox').classList.add('hidden');
  closeDrawer();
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
    <label style="display:flex;align-items:center;gap:8px;">
      <input type="checkbox" class="mon-chk" data-idx="${idx}" ${idx < maxSlots && m.hp > 0 && !m.isEgg ? 'checked' : ''} ${m.hp <= 0 || m.isEgg ? 'disabled' : ''} />
      <span>#${idx + 1} <strong>${m.speciesName}</strong> Lv.${m.level} (HP ${m.hp}/${m.maxHp})</span>
    </label>
  `).join('');
  wrap.onchange = () => {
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
      ballItemId: 4,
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
      `Đã chốt Save trận ${battleId} (SHA: ${data.postApplySha256.slice(0, 8)}).`;
  }
}

document.addEventListener('visibilitychange', () => {
  sendP2p({ type: 'APP_STATE', inBackground: document.hidden }).catch(() => {});
});
window.__onAppLifecycle = (st) => {
  sendP2p({ type: 'APP_STATE', inBackground: st === 'background' }).catch(() => {});
};
