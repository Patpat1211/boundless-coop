import createDesmume from '/core/nds.js';
import { DualScreenRenderer } from './shader-display.js';
import { renderRemotePlayersOverlay, renderCoopBattleIntroOverlay, warmTrainerBtxCache } from './trainer-sprites.js';
import { SPECIES_NAMES, TRAINER_NAMES, ZONE_NAMES_STATIC } from './game-data.js';
import {
  loadSpeciesStatsTable,
  getActiveLevelCap,
  enforceLevelCapOnParty,
  applyRadicalRedEnemyScaling,
  awardBattleExpToPartyMon
} from './radical-tactics.js';

loadSpeciesStatsTable('/species-stats.json');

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

const isNativeIOS = Boolean(window.webkit?.messageHandlers?.nativePicker);
const topCanvas = document.getElementById('topCanvas');
const bottomCanvas = document.getElementById('bottomCanvas');
const spriteOverlayCanvas = document.getElementById('spriteOverlayCanvas');
const display = new DualScreenRenderer(topCanvas, bottomCanvas);

// ================= PERSISTENT USER PREFERENCES & SKIN LAYOUT =================
const PREFS_KEY = 'bb2_emu_prefs_v4';
const LANDSCAPE_MODES = ['hybrid', 'dual', 'swap', 'grips'];
const defaultPrefs = {
  skin: 'obsidian',
  landscapeMode: 'hybrid',
  shader: 'crisp',
  globalBtnScale: 100,
  btnOpacity: 94,
  screenScale: 100,
  audioGain: 100,
  haptics: true,
  autoRun: false,
  edgeSmooth: false,
  cpuEngine: 'jit',
  romMode: 'coop',
  gameLang: 'vi',
  levelCap: true,
  portraitWidgets: {},   // widgetName -> { x, y, scale }
  landscapeWidgets: {}   // widgetName -> { x, y, scale }
};

function loadPrefs() {
  try {
    const saved = { ...defaultPrefs, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') };
    saved.audioGain = Number.isFinite(saved.audioGain) ? Math.min(100, Math.max(0, saved.audioGain)) : 100;
    return saved;
  } catch {
    return { ...defaultPrefs };
  }
}
const prefs = loadPrefs();
function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch {}
}

function triggerHaptic(style = 'light') {
  if (!prefs.haptics) return;
  if (window.webkit?.messageHandlers?.haptic) {
    window.webkit.messageHandlers.haptic.postMessage(style);
  } else if (navigator.vibrate) {
    navigator.vibrate(style === 'medium' ? 14 : 7);
  }
}

const state = {
  core: null,
  romLoaded: false,
  romVersion: 'unknown',
  loadingBusy: false,
  fbPtr: 0,
  audioPtr: 0,
  mainMemPtr: 0,
  kbKeysMask: 0,
  padKeysMask: 0,
  touchActive: false,
  touchX: 0,
  touchY: 0,
  speedMultiplier: 1,
  holdTurbo: false,
  inCoopLockstep: false,
  editingLayout: false,
  selectedWidget: 'DPad',

  zoneNames: { ...ZONE_NAMES_STATIC },
  localOverworld: null,
  localParty: [],
  partyRamOff: null,
  gameDifficulty: 'Normal',
  gameBadges: 0,
  wasInBattleOverlay: false,
  encounterPaused: false,
  pendingEncounter: null,
  coopBattleBackup: null,
  lockstep: null,
  lastGuestBattleRestore: null,
  autoCoopPrompt: true,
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

// ================= APPLY SKIN, LAYOUT & CUSTOMIZER =================
const widgetEls = [...document.querySelectorAll('.ctrl-widget')];

function isLandscapeViewport() {
  return window.innerWidth > window.innerHeight && window.innerHeight <= 580;
}

function getActiveWidgetStore() {
  return isLandscapeViewport() ? prefs.landscapeWidgets : prefs.portraitWidgets;
}

function applyAppearanceAndLayout() {
  document.body.dataset.skin = prefs.skin;
  document.body.dataset.landscape = prefs.landscapeMode;
  document.documentElement.style.setProperty('--global-btn-scale', (prefs.globalBtnScale / 100).toFixed(3));
  document.documentElement.style.setProperty('--btn-opacity', (prefs.btnOpacity / 100).toFixed(2));
  document.documentElement.style.setProperty('--screen-scale', (prefs.screenScale / 100).toFixed(3));

  display.setMode(prefs.shader);
  document.getElementById('shaderSelect').value = prefs.shader;
  document.getElementById('landscapeModeSelect').value = prefs.landscapeMode;
  document.getElementById('rngGlobalScale').value = String(prefs.globalBtnScale);
  document.getElementById('lblGlobalScale').textContent = `${prefs.globalBtnScale}%`;
  document.getElementById('rngOpacityTab').value = String(prefs.btnOpacity);
  document.getElementById('lblOpacityTab').textContent = `${prefs.btnOpacity}%`;
  document.getElementById('rngEditorOpacity').value = String(prefs.btnOpacity);
  document.getElementById('lblGlobalOpacity').textContent = `${prefs.btnOpacity}%`;
  document.getElementById('rngScreenScale').value = String(prefs.screenScale);
  document.getElementById('lblScreenScale').textContent = `${prefs.screenScale}%`;
  document.getElementById('rngAudioGain').value = String(prefs.audioGain);
  document.getElementById('lblAudioGain').textContent = `${prefs.audioGain}%`;
  document.getElementById('chkHaptics').checked = prefs.haptics;
  document.getElementById('chkAutoRun').checked = prefs.autoRun;
  document.getElementById('chkEdgeSmooth').checked = prefs.edgeSmooth;

  for (const sw of document.querySelectorAll('[data-skin-pick]')) {
    sw.classList.toggle('active', sw.dataset.skinPick === prefs.skin);
  }

  const store = getActiveWidgetStore();
  for (const el of widgetEls) {
    const name = el.dataset.widget;
    const cfg = store[name] || { x: 0, y: 0, scale: 100 };
    el.style.setProperty('--wx', `${cfg.x || 0}px`);
    el.style.setProperty('--wy', `${cfg.y || 0}px`);
    el.style.setProperty('--wscale', ((cfg.scale || 100) / 100).toFixed(3));
    el.classList.toggle('selected-widget', state.editingLayout && state.selectedWidget === name);
  }

  const selCfg = store[state.selectedWidget] || { scale: 100 };
  document.getElementById('lblSelectedWidget').textContent = state.selectedWidget;
  document.getElementById('lblWidgetScale').textContent = `${selCfg.scale || 100}%`;
  document.getElementById('rngWidgetScale').value = String(selCfg.scale || 100);

  if (state.core?._setEdgeSmoothing) {
    state.core._setEdgeSmoothing(prefs.edgeSmooth ? 1 : 0);
  }
}
applyAppearanceAndLayout();
window.addEventListener('resize', applyAppearanceAndLayout);

// Skin & Display controls
for (const sw of document.querySelectorAll('[data-skin-pick]')) {
  sw.addEventListener('click', () => {
    triggerHaptic('light');
    prefs.skin = sw.dataset.skinPick;
    savePrefs();
    applyAppearanceAndLayout();
  });
}
document.getElementById('shaderSelect').addEventListener('change', (e) => {
  prefs.shader = e.target.value;
  savePrefs();
  applyAppearanceAndLayout();
});
document.getElementById('landscapeModeSelect').addEventListener('change', (e) => {
  prefs.landscapeMode = e.target.value;
  savePrefs();
  applyAppearanceAndLayout();
});
document.getElementById('btnCycleLandscape').addEventListener('click', () => {
  if (state.editingLayout) return;
  triggerHaptic('light');
  const idx = LANDSCAPE_MODES.indexOf(prefs.landscapeMode);
  prefs.landscapeMode = LANDSCAPE_MODES[(idx + 1) % LANDSCAPE_MODES.length];
  savePrefs();
  applyAppearanceAndLayout();
});
document.getElementById('rngAudioGain').addEventListener('input', (e) => {
  prefs.audioGain = Number(e.target.value);
  savePrefs();
  applyAppearanceAndLayout();
});
document.getElementById('rngGlobalScale').addEventListener('input', (e) => {
  prefs.globalBtnScale = Number(e.target.value);
  savePrefs();
  applyAppearanceAndLayout();
});
document.getElementById('rngOpacityTab').addEventListener('input', (e) => {
  prefs.btnOpacity = Number(e.target.value);
  savePrefs();
  applyAppearanceAndLayout();
});
document.getElementById('rngEditorOpacity').addEventListener('input', (e) => {
  prefs.btnOpacity = Number(e.target.value);
  savePrefs();
  applyAppearanceAndLayout();
});
document.getElementById('rngScreenScale').addEventListener('input', (e) => {
  prefs.screenScale = Number(e.target.value);
  savePrefs();
  applyAppearanceAndLayout();
});
document.getElementById('chkHaptics').addEventListener('change', (e) => {
  prefs.haptics = e.target.checked;
  savePrefs();
  if (prefs.haptics) triggerHaptic('medium');
});
document.getElementById('chkAutoRun').addEventListener('change', (e) => {
  prefs.autoRun = e.target.checked;
  savePrefs();
});
document.getElementById('chkEdgeSmooth').addEventListener('change', (e) => {
  prefs.edgeSmooth = e.target.checked;
  savePrefs();
  applyAppearanceAndLayout();
});

const cpuEngineSelect = document.getElementById('cpuEngineSelect');
const romModeSelect = document.getElementById('romModeSelect');
const gameLangSelect = document.getElementById('gameLangSelect');
if (cpuEngineSelect) {
  cpuEngineSelect.value = prefs.cpuEngine || 'jit';
  cpuEngineSelect.addEventListener('change', (e) => {
    prefs.cpuEngine = e.target.value;
    savePrefs();
    state.core?._emuSetOpt?.(1, prefs.cpuEngine === 'interp' ? 0 : 1);
  });
}
if (romModeSelect) {
  romModeSelect.value = prefs.romMode || 'coop';
  romModeSelect.addEventListener('change', (e) => {
    prefs.romMode = e.target.value;
    savePrefs();
    if (state.romLoaded) bootPreparedServerRom();
  });
}
if (gameLangSelect) {
  gameLangSelect.value = prefs.gameLang || 'vi';
  gameLangSelect.addEventListener('change', (e) => {
    prefs.gameLang = e.target.value;
    savePrefs();
    if (state.romLoaded) bootPreparedServerRom();
  });
}
const chkLevelCap = document.getElementById('chkLevelCap');
if (chkLevelCap) {
  chkLevelCap.checked = prefs.levelCap !== false;
  chkLevelCap.addEventListener('change', (e) => {
    prefs.levelCap = e.target.checked;
    savePrefs();
    if (state.romLoaded && cachedRamDv) readGameProgressionFromRam(cachedRamDv);
  });
}

// ================= INTERACTIVE DRAG-AND-DROP BUTTON LAYOUT EDITOR =================
const layoutEditorBar = document.getElementById('layoutEditorBar');

function setLayoutEditMode(enabled) {
  state.editingLayout = enabled;
  document.body.classList.toggle('editing-layout', enabled);
  layoutEditorBar.classList.toggle('hidden', !enabled);
  if (enabled) {
    closeSheet();
    document.getElementById('homeHubOverlay').classList.add('fade-out');
  } else if (!state.romLoaded) {
    document.getElementById('homeHubOverlay').classList.remove('fade-out');
  }
  applyAppearanceAndLayout();
}

document.getElementById('btnEnterLayoutEditor').addEventListener('click', () => setLayoutEditMode(true));
document.getElementById('btnDoneLayout').addEventListener('click', () => {
  triggerHaptic('medium');
  savePrefs();
  setLayoutEditMode(false);
});
document.getElementById('btnResetLayout').addEventListener('click', () => {
  triggerHaptic('medium');
  if (isLandscapeViewport()) prefs.landscapeWidgets = {};
  else prefs.portraitWidgets = {};
  prefs.globalBtnScale = 100;
  prefs.btnOpacity = 92;
  prefs.screenScale = 100;
  savePrefs();
  applyAppearanceAndLayout();
});
document.getElementById('rngWidgetScale').addEventListener('input', (e) => {
  const store = getActiveWidgetStore();
  const cur = store[state.selectedWidget] || { x: 0, y: 0, scale: 100 };
  cur.scale = Number(e.target.value);
  store[state.selectedWidget] = cur;
  savePrefs();
  applyAppearanceAndLayout();
});

let dragInfo = null;
for (const el of widgetEls) {
  el.addEventListener('pointerdown', (e) => {
    if (!state.editingLayout) return;
    e.preventDefault();
    e.stopPropagation();
    const name = el.dataset.widget;
    state.selectedWidget = name;
    const store = getActiveWidgetStore();
    const cur = store[name] || { x: 0, y: 0, scale: 100 };
    dragInfo = {
      name,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: cur.x || 0,
      origY: cur.y || 0
    };
    el.setPointerCapture?.(e.pointerId);
    triggerHaptic('light');
    applyAppearanceAndLayout();
  });

  el.addEventListener('pointermove', (e) => {
    if (!state.editingLayout || !dragInfo || dragInfo.pointerId !== e.pointerId) return;
    e.preventDefault();
    const store = getActiveWidgetStore();
    const cur = store[dragInfo.name] || { x: 0, y: 0, scale: 100 };
    cur.x = Math.round(dragInfo.origX + (e.clientX - dragInfo.startX));
    cur.y = Math.round(dragInfo.origY + (e.clientY - dragInfo.startY));
    store[dragInfo.name] = cur;
    el.style.setProperty('--wx', `${cur.x}px`);
    el.style.setProperty('--wy', `${cur.y}px`);
  });

  const finishDrag = (e) => {
    if (!dragInfo || dragInfo.pointerId !== e.pointerId) return;
    dragInfo = null;
    savePrefs();
  };
  el.addEventListener('pointerup', finishDrag);
  el.addEventListener('pointercancel', finishDrag);
}

// ================= TABBED CONTROL SHEET NAVIGATION =================
const sideDrawer = document.getElementById('sideDrawer');
const drawerBackdrop = document.getElementById('drawerBackdrop');

function switchTab(tabId) {
  for (const b of document.querySelectorAll('.tab-btn')) {
    b.classList.toggle('active', b.dataset.tab === tabId);
  }
  for (const p of document.querySelectorAll('.tab-pane')) {
    p.classList.toggle('active', p.id === tabId);
  }
}

function openSheet(tabId = null) {
  triggerHaptic('light');
  if (tabId) switchTab(tabId);
  sideDrawer.classList.remove('hidden');
  drawerBackdrop.classList.remove('hidden');
}

function closeSheet() {
  sideDrawer.classList.add('hidden');
  drawerBackdrop.classList.add('hidden');
}

for (const b of document.querySelectorAll('.tab-btn')) {
  b.addEventListener('click', () => {
    triggerHaptic('light');
    switchTab(b.dataset.tab);
  });
}

document.getElementById('btnTogglePanel').addEventListener('click', () => {
  if (sideDrawer.classList.contains('hidden')) openSheet();
  else closeSheet();
});
document.getElementById('btnHubOpenMenu').addEventListener('click', () => openSheet('tabQuick'));
document.getElementById('btnHubCoopRoom').addEventListener('click', () => openSheet('tabCoop'));
document.getElementById('btnQuickBattleSheet').addEventListener('click', () => openSheet('tabCoop'));
document.getElementById('btnCloseDrawer').addEventListener('click', closeSheet);
drawerBackdrop.addEventListener('click', closeSheet);

// ================= TURBO (TAP + HOLD) & RTC CLOCK =================
const speedSelect = document.getElementById('speedSelect');
const btnFastForward = document.getElementById('btnFastForward');
const ffLabel = document.getElementById('ffLabel');

function updateSpeedUi() {
  const eff = state.holdTurbo ? Math.max(3, state.speedMultiplier) : state.speedMultiplier;
  ffLabel.textContent = `${eff}x`;
  btnFastForward.classList.toggle('active-ff', eff > 1);
  speedSelect.value = String(state.speedMultiplier);
}

let ffHoldTimer = null;
let ffWasHeld = false;
btnFastForward.addEventListener('pointerdown', (e) => {
  if (state.editingLayout) return;
  e.stopPropagation();
  ffWasHeld = false;
  ffHoldTimer = setTimeout(() => {
    ffWasHeld = true;
    state.holdTurbo = true;
    triggerHaptic('medium');
    updateSpeedUi();
  }, 220);
});
const endFfPress = () => {
  if (ffHoldTimer) { clearTimeout(ffHoldTimer); ffHoldTimer = null; }
  if (ffWasHeld) {
    state.holdTurbo = false;
    updateSpeedUi();
  }
};
btnFastForward.addEventListener('pointerup', () => {
  if (state.editingLayout) return;
  if (!ffWasHeld) {
    triggerHaptic('light');
    state.speedMultiplier = state.speedMultiplier === 1 ? 2 : (state.speedMultiplier === 2 ? 3 : 1);
  }
  endFfPress();
  updateSpeedUi();
});
btnFastForward.addEventListener('pointercancel', endFfPress);
btnFastForward.addEventListener('pointerleave', endFfPress);

speedSelect.addEventListener('change', (e) => {
  state.speedMultiplier = Number(e.target.value) || 1;
  updateSpeedUi();
});

document.getElementById('rtcClockSelect').addEventListener('change', (e) => {
  const hrs = Number(e.target.value) || 0;
  if (state.core?._setClockHours) state.core._setClockHours(hrs);
});

// ================= STEREO AUDIO =================
let audioCtx = null;
let audioEnabled = true;
let audioResumePending = false;
let appInBackground = false;

const RING_SIZE = 32768; // Power-of-2 (~682ms at 48kHz)
const RING_MASK = RING_SIZE - 1;
const ringL = new Float32Array(RING_SIZE);
const ringR = new Float32Array(RING_SIZE);
let ringWrite = 0;
let ringReadPos = 0.0; // Fractional index for linear interpolation Dynamic Rate Control!
let ringWarmup = true;
let lastOutL = 0.0;
let lastOutR = 0.0;

function resetAudioBuffer() {
  ringWrite = 0;
  ringReadPos = 0;
  ringWarmup = true;
  lastOutL = 0;
  lastOutR = 0;
}

function configureCoreAudio(core) {
  core._setSampleRate?.(audioCtx?.sampleRate ?? 44100);
  core._setSpuPitch?.(1.0); // The core expects a multiplier; 1 is the original DS pitch.
}

function ringAvailable() {
  return (ringWrite - Math.floor(ringReadPos) + RING_SIZE) & RING_MASK;
}

// ================= ZERO-GC CACHED WASM HEAP VIEWS (ZERO PER-FRAME ALLOCATION ON iOS) =================
let cachedHeapBuf = null;
let cachedRamDv = null;
let cachedTopRgba = null;
let cachedBotRgba = null;
let cachedAudioI16 = null;
let cachedFbPtr = 0;
let cachedAudioPtr = 0;
let cachedMainMemPtr = 0;
let iosThermalLevel = 0; // 0=nominal, 1=fair, 2=serious, 3=critical

window.__onThermalState = (level) => {
  iosThermalLevel = Number(level) || 0;
};

function syncCachedHeapViews() {
  const core = state.core;
  if (!core) return null;
  const heap = core.HEAPU8;
  if (
    cachedHeapBuf === heap.buffer &&
    cachedFbPtr === state.fbPtr &&
    cachedAudioPtr === state.audioPtr &&
    cachedMainMemPtr === state.mainMemPtr
  ) {
    return heap;
  }
  cachedHeapBuf = heap.buffer;
  cachedFbPtr = state.fbPtr;
  cachedAudioPtr = state.audioPtr;
  cachedMainMemPtr = state.mainMemPtr;
  cachedRamDv = state.mainMemPtr ? new DataView(heap.buffer, heap.byteOffset + state.mainMemPtr, 4 * 1024 * 1024) : null;
  cachedTopRgba = state.fbPtr ? heap.subarray(state.fbPtr, state.fbPtr + 256 * 192 * 4) : null;
  cachedBotRgba = state.fbPtr ? heap.subarray(state.fbPtr + 256 * 192 * 4, state.fbPtr + 256 * 384 * 4) : null;
  cachedAudioI16 = state.audioPtr ? new Int16Array(heap.buffer, heap.byteOffset + state.audioPtr, 4096) : null;
  return heap;
}

function drainSpuIntoRingBuffer(effSpeed, skipCopy = false) {
  if (!state.core || !state.audioPtr) return;
  const got = state.core._fillAudioBuffer(2048);
  if (skipCopy || got <= 0 || !audioEnabled || audioCtx?.state !== 'running' || document.hidden || appInBackground) return;

  syncCachedHeapViews();
  const i16 = cachedAudioI16;
  if (!i16) return;
  const inv = 1.0 / 32768.0;
  // Keep playback close to the emulated frame after a long scheduling stall.
  if (ringAvailable() > 8192) {
    ringReadPos = (ringWrite - 4096) & RING_MASK;
  }
  // During fast-forward we already skipped copying earlier subframes, so copy this final subframe at 1:1!
  for (let i = 0; i < got; i++) {
    ringL[ringWrite] = i16[i * 2] * inv;
    ringR[ringWrite] = i16[i * 2 + 1] * inv;
    ringWrite = (ringWrite + 1) & RING_MASK;
  }
}

function syncAudioUi() {
  const btn = document.getElementById('btnAudio');
  btn.classList.toggle('audio-on', audioEnabled);
  document.getElementById('svgSpeakerOn').classList.toggle('hidden', !audioEnabled);
  document.getElementById('svgSpeakerOff').classList.toggle('hidden', audioEnabled);
}
syncAudioUi();

function ensureAudioRunning() {
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor || !audioEnabled || document.hidden || appInBackground) return;
  if (!audioCtx) {
    audioCtx = new AudioCtor({ latencyHint: 'playback' });
    resetAudioBuffer();
    if (state.core) configureCoreAudio(state.core);
    audioCtx.addEventListener('statechange', () => {
      if (audioCtx.state !== 'running') resetAudioBuffer();
    });
    const audioNode = audioCtx.createScriptProcessor(2048, 0, 2);
    audioNode.onaudioprocess = (ev) => {
      const outL = ev.outputBuffer.getChannelData(0);
      const outR = ev.outputBuffer.getChannelData(1);
      const frames = outL.length;

      if (!audioEnabled || !state.romLoaded || document.hidden || appInBackground) {
        outL.fill(0);
        outR.fill(0);
        return;
      }

      const available = ringAvailable();
      if (ringWarmup && available < 3600) {
        outL.fill(0);
        outR.fill(0);
        return;
      }
      ringWarmup = false;

      // Allow small timing corrections between the emulation and device audio clocks.
      const drift = available - 3600;
      const rate = Math.max(0.993, Math.min(1.007, 1.0 + drift * 0.0000018));
      const gain = (prefs.audioGain) / 100.0;

      for (let i = 0; i < frames; i++) {
        const curAvail = (ringWrite - Math.floor(ringReadPos) + RING_SIZE) & RING_MASK;
        if (curAvail <= 2) {
          ringWarmup = true;
          lastOutL *= 0.985;
          lastOutR *= 0.985;
          outL[i] = lastOutL;
          outR[i] = lastOutR;
          continue;
        }
        const idx0 = Math.floor(ringReadPos) & RING_MASK;
        const idx1 = (idx0 + 1) & RING_MASK;
        const frac = ringReadPos - Math.floor(ringReadPos);

        lastOutL = (ringL[idx0] + (ringL[idx1] - ringL[idx0]) * frac) * gain;
        lastOutR = (ringR[idx0] + (ringR[idx1] - ringR[idx0]) * frac) * gain;
        outL[i] = lastOutL;
        outR[i] = lastOutR;

        ringReadPos += rate;
        if (ringReadPos >= RING_SIZE) ringReadPos -= RING_SIZE;
      }
    };
    audioNode.connect(audioCtx.destination);
  }
  const needsResume = audioCtx.state === 'suspended' || audioCtx.state === 'interrupted';
  if (needsResume && (!audioResumePending || navigator.userActivation?.isActive)) {
    resetAudioBuffer();
    audioResumePending = true;
    audioCtx.resume().catch(() => {}).finally(() => { audioResumePending = false; });
  }
}

function toggleAudio() {
  if (state.editingLayout) return;
  triggerHaptic('light');
  audioEnabled = !audioEnabled;
  resetAudioBuffer();
  if (audioEnabled) {
    ensureAudioRunning();
  } else if (audioCtx && audioCtx.state === 'running') {
    audioCtx.suspend().catch(() => {});
  }
  syncAudioUi();
}
document.getElementById('btnAudio').addEventListener('click', toggleAudio);

window.addEventListener('pointerdown', () => {
  if (audioEnabled) ensureAudioRunning();
}, { passive: true });
window.addEventListener('touchstart', () => {
  if (audioEnabled) ensureAudioRunning();
}, { passive: true });
window.addEventListener('touchend', () => {
  if (audioEnabled) ensureAudioRunning();
}, { passive: true });

// ================= MULTI-TOUCH 8-WAY D-PAD + DIAMOND ABXY + HAPTICS =================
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
  if (dist < rect.width * 0.08 || dist > rect.width * 0.85) return 0;
  const angle = Math.atan2(dy, dx) * (180 / Math.PI);
  let bits = 0;
  if (angle >= -67.5 && angle <= 67.5) bits |= KEY_BITS.RIGHT;
  if (angle >= 22.5 && angle <= 157.5) bits |= KEY_BITS.DOWN;
  if (angle >= 112.5 || angle <= -112.5) bits |= KEY_BITS.LEFT;
  if (angle >= -157.5 && angle <= -22.5) bits |= KEY_BITS.UP;
  return bits;
}

function evalAbxyPoint(clientX, clientY, rect) {
  const relX = (clientX - rect.left) / rect.width;
  const relY = (clientY - rect.top) / rect.height;
  if (relX < -0.18 || relX > 1.18 || relY < -0.18 || relY > 1.18) return 0;
  const centers = [
    [0.50, 0.18, KEY_BITS.X],
    [0.17, 0.50, KEY_BITS.Y],
    [0.83, 0.50, KEY_BITS.A],
    [0.50, 0.82, KEY_BITS.B]
  ];
  let bits = 0;
  for (const [bx, by, bit] of centers) {
    if (Math.hypot(relX - bx, relY - by) <= 0.30) bits |= bit;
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

const activeTouches = new Map();
let mouseDownPoint = null;

function recomputeGamepadMask() {
  if (state.editingLayout) {
    state.padKeysMask = 0;
    syncPadVisuals(0);
    return;
  }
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

  // Trigger crisp Taptic vibration whenever a new button bit transitions 0 -> 1!
  const newlyPressed = mask & (~state.padKeysMask);
  if (newlyPressed !== 0) {
    triggerHaptic((newlyPressed & (KEY_BITS.A | KEY_BITS.B | KEY_BITS.X | KEY_BITS.Y)) ? 'medium' : 'light');
  }
  state.padKeysMask = mask;
  syncPadVisuals(mask);
}

function isInteractiveNonPadButton(target) {
  return Boolean(target.closest('#btnTogglePanel, #btnQuickBattleSheet, .quick-strip'));
}

const controllerDeck = document.getElementById('controllerDeck');
controllerDeck.addEventListener('touchstart', (e) => {
  if (state.editingLayout || isInteractiveNonPadButton(e.target)) return;
  e.preventDefault();
  for (const t of e.changedTouches) activeTouches.set(t.identifier, { x: t.clientX, y: t.clientY });
  recomputeGamepadMask();
}, { passive: false });

controllerDeck.addEventListener('touchmove', (e) => {
  if (state.editingLayout) return;
  if (activeTouches.size > 0) e.preventDefault();
  for (const t of e.changedTouches) {
    if (activeTouches.has(t.identifier)) activeTouches.set(t.identifier, { x: t.clientX, y: t.clientY });
  }
  recomputeGamepadMask();
}, { passive: false });

function handleTouchEnd(e) {
  for (const t of e.changedTouches) activeTouches.delete(t.identifier);
  if (e.touches.length === 0) activeTouches.clear();
  recomputeGamepadMask();
}
controllerDeck.addEventListener('touchend', handleTouchEnd, { passive: false });
controllerDeck.addEventListener('touchcancel', handleTouchEnd, { passive: false });

controllerDeck.addEventListener('mousedown', (e) => {
  if (state.editingLayout || isInteractiveNonPadButton(e.target)) return;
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

window.addEventListener('keydown', (e) => {
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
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

// ================= PREVENT iOS LONG-PRESS BLUE SELECTION / COPY-PASTE CALLOUT =================
function isEditableTarget(el) {
  return Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable));
}
document.addEventListener('contextmenu', (e) => {
  if (!isEditableTarget(e.target)) e.preventDefault();
}, { passive: false });
document.addEventListener('selectstart', (e) => {
  if (!isEditableTarget(e.target)) e.preventDefault();
}, { passive: false });
document.addEventListener('dragstart', (e) => {
  if (!isEditableTarget(e.target)) e.preventDefault();
}, { passive: false });
document.addEventListener('gesturestart', (e) => {
  e.preventDefault();
}, { passive: false });
document.addEventListener('selectionchange', () => {
  if (!isEditableTarget(document.activeElement)) {
    const sel = window.getSelection?.();
    if (sel && sel.rangeCount > 0) sel.removeAllRanges();
  }
});

// ================= BOTTOM DS TOUCHSCREEN STYLUS =================
function updateStylusCoords(clientX, clientY) {
  const rect = bottomCanvas.getBoundingClientRect();
  state.touchX = Math.max(0, Math.min(255, Math.floor(((clientX - rect.left) / rect.width) * 256)));
  state.touchY = Math.max(0, Math.min(191, Math.floor(((clientY - rect.top) / rect.height) * 192)));
}
topCanvas.addEventListener('touchstart', (e) => { e.preventDefault(); }, { passive: false });
topCanvas.addEventListener('touchmove', (e) => { e.preventDefault(); }, { passive: false });
bottomCanvas.addEventListener('touchstart', (e) => {
  e.preventDefault();
  if (e.touches[0]) {
    state.touchActive = true;
    updateStylusCoords(e.touches[0].clientX, e.touches[0].clientY);
  }
}, { passive: false });
bottomCanvas.addEventListener('touchmove', (e) => {
  e.preventDefault();
  if (state.touchActive && e.touches[0]) {
    updateStylusCoords(e.touches[0].clientX, e.touches[0].clientY);
  }
}, { passive: false });
bottomCanvas.addEventListener('touchend', (e) => {
  e.preventDefault();
  if (e.touches.length === 0) state.touchActive = false;
}, { passive: false });
bottomCanvas.addEventListener('touchcancel', (e) => {
  e.preventDefault();
  state.touchActive = false;
}, { passive: false });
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

// ================= CHUNKED ROM LOADER + NATIVE iOS DOCUMENT PICKER =================
async function ensureCore() {
  if (state.core) return state.core;
  globalThis.wasmReady = () => {};
  const core = await createDesmume({ locateFile: (p) => `/core/${p}` });
  configureCoreAudio(core);
  core._setEdgeSmoothing?.(prefs.edgeSmooth ? 1 : 0);
  core._emuSetOpt?.(1, prefs.cpuEngine === 'interp' ? 0 : 1);
  state.core = core;
  return core;
}

function setBootProgressText(msg) {
  document.getElementById('hubRomStatus').textContent = msg;
  document.getElementById('romStatusText').textContent = msg;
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
  for (let i = start; i < end; i++) c = CRC32_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function applyBundledBpsInPlaceIfCleanRom(core, romPtr, totalSize) {
  try {
    const res = await fetch('/patches/boundless-black-2-v1.0.8-coop.bps');
    if (!res.ok) return false;
    const patch = new Uint8Array(await res.arrayBuffer());
    if (patch.byteLength < 19 || patch[0] !== 0x42 || patch[1] !== 0x50) return false;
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
    if (crc32Subarray(core.HEAPU8, romPtr, totalSize) !== expectedSrcCrc) return false;

    let outOff = 0;
    const endActions = patch.byteLength - 12;
    while (pos < endActions) {
      const act = dec();
      const cmd = act & 3;
      const len = (act >>> 2) + 1;
      if (cmd === 0) outOff += len;
      else if (cmd === 1) {
        core.HEAPU8.set(patch.subarray(pos, pos + len), romPtr + outOff);
        pos += len;
        outOff += len;
      } else return false;
    }
    return true;
  } catch {
    return false;
  }
}

// DeSmuME's WASM BackupDevice reads its own in-memory DSV, not MEMFS.
const RAW_GAME_SAVE_SIZE = 1024 * 1024;
const DSV_FOOTER_SIZE = 122;
const DSV_COOKIE = new TextEncoder().encode('|-DESMUME SAVE-|');
const DSV_DESCRIPTION = new TextEncoder().encode('|<--Snip above here to create a raw sav by excluding this DeSmuME savedata footer:');
const GAME_SAVE_SETTLE_MS = 120;
const GAME_SAVE_RETRY_MS = 1500;
let gameSaveDirty = false;
let gameSaveWriteAt = 0;
let gameSaveWrite = null;

function gameSaveRaw(bytes) {
  const cookieAt = bytes.length - DSV_COOKIE.length;
  const hasFooter = cookieAt >= 0 && DSV_COOKIE.every((byte, index) => bytes[cookieAt + index] === byte);
  const raw = hasFooter ? bytes.subarray(0, -DSV_FOOTER_SIZE) : bytes;
  if (raw.length !== RAW_GAME_SAVE_SIZE && raw.length !== RAW_GAME_SAVE_SIZE / 2) {
    throw new Error('Tệp save phải là bản .sav hoặc .dsv của Boundless Black 2 (512 KB hoặc 1 MB).');
  }
  if (raw.length === RAW_GAME_SAVE_SIZE) return raw;
  const padded = new Uint8Array(RAW_GAME_SAVE_SIZE).fill(0xff);
  padded.set(raw);
  return padded;
}

function seedCoreGameSave(core, raw) {
  const dsv = new Uint8Array(RAW_GAME_SAVE_SIZE + DSV_FOOTER_SIZE);
  dsv.set(raw ?? new Uint8Array(RAW_GAME_SAVE_SIZE).fill(0xff));
  dsv.set(DSV_DESCRIPTION, RAW_GAME_SAVE_SIZE);
  const footer = new DataView(dsv.buffer, RAW_GAME_SAVE_SIZE + 82);
  [RAW_GAME_SAVE_SIZE, RAW_GAME_SAVE_SIZE, 7, 3, RAW_GAME_SAVE_SIZE, 0]
    .forEach((value, index) => footer.setUint32(index * 4, value, true));
  dsv.set(DSV_COOKIE, dsv.length - DSV_COOKIE.length);
  const ptr = core._savGetPointer(dsv.length) >>> 0;
  if (!ptr) throw new Error('Không thể cấp bộ nhớ để nạp save.');
  core.HEAPU8.set(dsv, ptr);
}

function setGameSaveStatus(message) {
  document.getElementById('saveStatusText').textContent = message;
}

async function readStoredGameSave() {
  const response = await fetch('/api/save?format=sav', { cache: 'no-store' });
  if (response.status === 204 || response.status === 404) return null;
  if (!response.ok) throw new Error(`Không đọc được save (HTTP ${response.status}).`);
  return gameSaveRaw(new Uint8Array(await response.arrayBuffer()));
}

async function bootCoreWithGameSave(core, size) {
  const raw = await readStoredGameSave();
  seedCoreGameSave(core, raw);
  const rc = core._loadROM(size);
  if (rc !== 0) throw new Error(`Không mở được ROM (mã ${rc}).`);
  core._savUpdateChangeFlag();
  setGameSaveStatus(raw?.some(byte => byte !== 0xff)
    ? 'Đã nạp save trong game. Chọn Continue ở màn hình tiêu đề.'
    : 'Chưa có save trong game. Tiến độ được lưu khi chọn Save trong game.');
}

function noteGameSaveChanges(nowMs) {
  if (state.romLoaded && state.core._savUpdateChangeFlag()) {
    gameSaveDirty = true;
    gameSaveWriteAt = nowMs + GAME_SAVE_SETTLE_MS;
  }
}

async function persistGameSave(raw) {
  const response = await fetch('/api/save', { method: 'POST', body: raw });
  if (!response.ok || !(await response.json()).ok) {
    throw new Error('Bộ nhớ thiết bị từ chối lưu.');
  }
  const saved = await readStoredGameSave();
  if (!saved || !saved.every((byte, index) => byte === raw[index])) {
    throw new Error('Dữ liệu đọc lại không khớp với bản vừa lưu.');
  }
}

function flushGameSave() {
  if (state.inCoopLockstep || state.lockstep || state.coopBattleBackup) return Promise.resolve(true);
  if (gameSaveWrite) return gameSaveWrite;
  if (!gameSaveDirty) return Promise.resolve(true);
  gameSaveDirty = false;
  gameSaveWrite = (async () => {
    const core = state.core;
    const size = core._savGetSize();
    const ptr = core._savGetPointer(0) >>> 0;
    if (!ptr || !size) throw new Error('Giả lập chưa có dữ liệu save.');
    const bytes = core.HEAPU8.slice(ptr, ptr + size);
    await persistGameSave(gameSaveRaw(bytes));
    setGameSaveStatus(`Đã lưu trong game lúc ${new Date().toLocaleTimeString()}.`);
    return true;
  })().catch(error => {
    gameSaveDirty = true;
    gameSaveWriteAt = performance.now() + GAME_SAVE_RETRY_MS;
    setGameSaveStatus(`Chưa lưu được. App sẽ thử lại. ${error.message}`);
    return false;
  }).finally(() => {
    gameSaveWrite = null;
  });
  return gameSaveWrite;
}

async function finishGameSave() {
  noteGameSaveChanges(performance.now());
  if (!await flushGameSave()) return false;
  // A newer change may have arrived while the previous write was in progress.
  return flushGameSave();
}

async function bootPreparedServerRom({ importedSave = false } = {}) {
  if (state.loadingBusy) return;
  state.loadingBusy = true;
  try {
    ensureAudioRunning();
    if (!importedSave && !await finishGameSave()) throw new Error('Chưa ghi xong save hiện tại.');
    setBootProgressText('Đang kiểm tra tệp ROM & bản vá Co-op / Tiếng Việt...');
    const romQs = `lang=${prefs.gameLang === 'en' ? 'en' : 'vi'}${prefs.romMode === 'raw' ? '&raw=1' : ''}`;
    const metaRes = await fetch(`/api/rom-meta?${romQs}`);
    if (!metaRes.ok) {
      state.loadingBusy = false;
      if (isNativeIOS) {
        setBootProgressText('Hãy chọn file Boundless Black 2 v1.0.8.nds hoặc v1.0.9.nds từ máy bạn (chỉ cần chọn 1 lần đầu)!');
        window.webkit.messageHandlers.nativePicker.postMessage('rom');
      } else {
        setBootProgressText('Chưa thấy ROM cục bộ — hãy bấm "Chọn file .nds"!');
      }
      return;
    }
    const meta = await metaRes.json();
    state.romVersion = meta.romVersion || 'unknown';
    const bootSize = meta.bootSize;

    setBootProgressText('Đang khởi động máy Nintendo DS...');
    const core = await ensureCore();

    const romPtr = core._prepareRomBuffer(bootSize) >>> 0;
    const CHUNK = 64 * 1024 * 1024; // 64MB fast loopback chunks (~0.45s total!)
    for (let offset = 0; offset < bootSize; offset += CHUNK) {
      const len = Math.min(CHUNK, bootSize - offset);
      const pct = Math.min(99, Math.round((offset / bootSize) * 100));
      setBootProgressText(`Đang mở ${meta.name}: ${pct}%...`);
      const chRes = await fetch(`/api/rom-chunk?offset=${offset}&length=${len}&${romQs}`);
      if (!chRes.ok) throw new Error(`Lỗi đọc khối ROM tại ${offset}`);
      const ab = await chRes.arrayBuffer();
      core.HEAPU8.set(new Uint8Array(ab), romPtr + offset);
    }

    await bootCoreWithGameSave(core, bootSize);

    state.fbPtr = core._getSymbol(4) >>> 0;
    state.audioPtr = core._getSymbol(6) >>> 0;
    resetAudioBuffer();
    state.mainMemPtr = core._getSymbol(7) >>> 0;
    state.partyRamOff = null;
    state.romLoaded = true;
    warmTrainerBtxCache();

    applyActiveActionReplayCheats();
    document.getElementById('homeHubOverlay').classList.add('fade-out');
    closeSheet();
    setBootProgressText(`Đang chạy: ${meta.name}`);
    refreshSaveStateMetaLabels();
  } catch (err) {
    setBootProgressText(`Lỗi khởi động: ${err.message || err}`);
    alert(`Không thể nạp ROM: ${err.message || err}`);
  } finally {
    state.loadingBusy = false;
  }
}

async function handleBrowserPickedRom(file) {
  if (!file || state.loadingBusy) return;
  state.loadingBusy = true;
  try {
    if (!await finishGameSave()) throw new Error('Chưa ghi xong save hiện tại.');
    setBootProgressText(`Đang khởi tạo core cho ${file.name}...`);
    const core = await ensureCore();

    const romPtr = core._prepareRomBuffer(file.size) >>> 0;
    const CHUNK = 16 * 1024 * 1024;
    for (let pos = 0; pos < file.size; pos += CHUNK) {
      const pct = Math.round((pos / file.size) * 100);
      setBootProgressText(`Đang đọc ${file.name}: ${pct}%...`);
      const ab = await file.slice(pos, Math.min(pos + CHUNK, file.size)).arrayBuffer();
      core.HEAPU8.set(new Uint8Array(ab), romPtr + pos);
    }
    const hdrCrc = core.HEAPU8[romPtr + 0x15E] | (core.HEAPU8[romPtr + 0x15F] << 8);
    state.romVersion = hdrCrc === 0x6A5B ? 'v108' : (hdrCrc === 0x5AB2 ? 'v109' : `crc${hdrCrc.toString(16)}`);
    const patched = await applyBundledBpsInPlaceIfCleanRom(core, romPtr, file.size);
    await bootCoreWithGameSave(core, file.size);

    state.fbPtr = core._getSymbol(4) >>> 0;
    state.audioPtr = core._getSymbol(6) >>> 0;
    resetAudioBuffer();
    state.mainMemPtr = core._getSymbol(7) >>> 0;
    state.partyRamOff = null;
    state.romLoaded = true;
    warmTrainerBtxCache();

    applyActiveActionReplayCheats();
    document.getElementById('homeHubOverlay').classList.add('fade-out');
    closeSheet();
    setBootProgressText(`Đang chạy: ${file.name}${patched ? ' (Đã ghép Co-op BPS)' : ''}`);
    refreshSaveStateMetaLabels();
  } catch (err) {
    setBootProgressText(`Lỗi đọc file: ${err.message || err}`);
    alert(`Lỗi nạp file .nds: ${err.message || err}`);
  } finally {
    state.loadingBusy = false;
  }
}

// Intercept file pickers on iOS to use native UIDocumentPickerViewController (copies permanently & zero WebKit OOM!)
for (const inputId of ['romFileInputQuick', 'romFileInput']) {
  const el = document.getElementById(inputId);
  el.parentElement.addEventListener('click', (e) => {
    if (isNativeIOS) {
      e.preventDefault();
      triggerHaptic('light');
      setBootProgressText('Đang mở trình chọn tệp gốc của iOS...');
      window.webkit.messageHandlers.nativePicker.postMessage('rom');
    }
  });
  el.addEventListener('change', (e) => handleBrowserPickedRom(e.target.files?.[0]));
}

for (const saveId of ['saveFileInputQuick', 'saveFileInput']) {
  const el = document.getElementById(saveId);
  el.parentElement.addEventListener('click', async (e) => {
    if (!isNativeIOS) return;
    e.preventDefault();
    if (state.loadingBusy) return;
    if (!await finishGameSave()) return alert('Chưa ghi xong save hiện tại.');
    triggerHaptic('light');
    window.webkit.messageHandlers.nativePicker.postMessage('save');
  });
  el.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file || state.loadingBusy) return;
    state.loadingBusy = true;
    try {
      if (!await finishGameSave()) throw new Error('Chưa ghi xong save hiện tại.');
      await persistGameSave(gameSaveRaw(new Uint8Array(await file.arrayBuffer())));
      setGameSaveStatus(`Đã nhập ${file.name}. Nạp lại ROM để chọn Continue.`);
      setBootProgressText(`Đã nhập ${file.name}. Nạp lại ROM để chọn Continue.`);
    } catch (error) {
      alert(`Không thể nhập save. ${error.message}`);
    } finally {
      e.target.value = '';
      state.loadingBusy = false;
    }
  });
}

window.__onNativeFileImported = (kind, fileName) => {
  if (kind === 'rom') {
    setBootProgressText(`Đã lưu vĩnh viễn ${fileName} vào App! Đang khởi động...`);
    bootPreparedServerRom();
  } else if (kind === 'save') {
    gameSaveDirty = false;
    if (state.romLoaded) state.core._savUpdateChangeFlag();
    setGameSaveStatus(`Đã nhập ${fileName}. Chọn Continue sau khi khởi động game.`);
    setBootProgressText(`Đã nhập ${fileName}. Bấm Vào Game Ngay để chọn Continue.`);
    if (state.romLoaded) bootPreparedServerRom({ importedSave: true });
  }
};

window.__onNativeFileError = (msg) => {
  setBootProgressText(`Lỗi nhập tệp: ${msg}`);
  alert(`Không thể chép tệp: ${msg}`);
};

document.getElementById('btnQuickStartRom').addEventListener('click', bootPreparedServerRom);
document.getElementById('btnAutoLoadRom').addEventListener('click', bootPreparedServerRom);
for (const [buttonId, format] of [['btnExportDsv', 'dsv'], ['btnExportSav', 'sav']]) {
  document.getElementById(buttonId).addEventListener('click', async () => {
    if (await finishGameSave()) window.location.href = `/api/save?format=${format}`;
    else alert('Chưa ghi xong save hiện tại.');
  });
}

// Check on launch if ROM is already stored inside the App!
fetch('/api/rom-meta').then(r => r.ok ? r.json() : null).then(meta => {
  if (meta?.ok) {
    setBootProgressText(`Đã có sẵn ${meta.name} trong App — Bấm Vào Game Ngay!`);
  } else if (isNativeIOS) {
    setBootProgressText('Lần đầu: Bấm "Chọn file .nds" để lưu game vào App mãi mãi');
  }
}).catch(() => {});

// ================= 4-SLOT INSTANT SAVE STATES (INDEXEDDB) =================
const STATE_DB_NAME = 'BoundlessEmuSaveStates';
function openStateDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(STATE_DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('states');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveStateToSlot(slot) {
  if (!state.romLoaded || !state.core) return alert('Hãy vào game trước khi Lưu Trạng Thái!');
  triggerHaptic('medium');
  const sz = state.core._stateSave();
  if (sz <= 0) return alert('Không thể chụp trạng thái hiện tại.');
  const ptr = state.core._stateGetPointer(0) >>> 0;
  const bytes = state.core.HEAPU8.slice(ptr, ptr + sz);
  const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const db = await openStateDb();
  await new Promise((res, rej) => {
    const tx = db.transaction('states', 'readwrite');
    tx.objectStore('states').put({ bytes, timeStr, updatedAt: Date.now() }, `slot_${slot}`);
    tx.oncomplete = res;
    tx.onerror = () => rej(tx.error);
  });
  document.getElementById(`slotMeta${slot}`).textContent = timeStr;
  document.getElementById('stateStatusBadge').textContent = `Đã lưu Ô ${slot} (${timeStr})`;
}

async function loadStateFromSlot(slot) {
  if (!state.romLoaded || !state.core) return alert('Hãy vào game trước khi Nạp Trạng Thái!');
  triggerHaptic('medium');
  const db = await openStateDb();
  const entry = await new Promise((res) => {
    const tx = db.transaction('states', 'readonly');
    const r = tx.objectStore('states').get(`slot_${slot}`);
    r.onsuccess = () => res(r.result);
    r.onerror = () => res(null);
  });
  if (!entry?.bytes) return alert(`Ô nhớ ${slot} hiện đang trống!`);
  const ptr = state.core._stateGetPointer(entry.bytes.byteLength) >>> 0;
  state.core.HEAPU8.set(entry.bytes, ptr);
  const ok = state.core._stateLoad();
  if (ok) {
    configureCoreAudio(state.core);
    resetAudioBuffer();
    state.partyRamOff = null;
    document.getElementById('stateStatusBadge').textContent = `Đã nạp Ô ${slot}`;
    closeSheet();
  }
}

async function refreshSaveStateMetaLabels() {
  try {
    const db = await openStateDb();
    for (let s = 1; s <= 4; s++) {
      const tx = db.transaction('states', 'readonly');
      const r = tx.objectStore('states').get(`slot_${s}`);
      r.onsuccess = () => {
        if (r.result?.timeStr) document.getElementById(`slotMeta${s}`).textContent = r.result.timeStr;
      };
    }
  } catch {}
}

for (const b of document.querySelectorAll('[data-save-slot]')) {
  b.addEventListener('click', () => saveStateToSlot(Number(b.dataset.saveSlot)));
}
for (const b of document.querySelectorAll('[data-load-slot]')) {
  b.addEventListener('click', () => loadStateFromSlot(Number(b.dataset.loadSlot)));
}
document.getElementById('btnQuickSave').addEventListener('click', () => saveStateToSlot(1));
document.getElementById('btnQuickLoad').addEventListener('click', () => loadStateFromSlot(1));

// ================= CHEAT ENGINE (INSTANT PARTY RAM CHEATS + ACTION REPLAY) =================
const ORDER_STRINGS = [
  'ABCD', 'ABDC', 'ACBD', 'ACDB', 'ADBC', 'ADCB',
  'BACD', 'BADC', 'BCAD', 'BCDA', 'BDAC', 'BDCA',
  'CABD', 'CADB', 'CBAD', 'CBDA', 'CDAB', 'CDBA',
  'DABC', 'DACB', 'DBAC', 'DBCA', 'DCAB', 'DCBA'
];
function lcrng(s) { return (Math.imul(s >>> 0, 0x41C64E6D) + 0x6073) >>> 0; }

function readFullPartyMon(dv, baseOff) {
  const pid = dv.getUint32(baseOff, true);
  const sanity = dv.getUint16(baseOff + 4, true);
  const chk = dv.getUint16(baseOff + 6, true);
  if (pid === 0 && chk === 0) return null;
  const decShuf = new Uint8Array(128);
  const decView = new DataView(decShuf.buffer);
  let seed = chk;
  for (let i = 0; i < 128; i += 2) {
    seed = lcrng(seed);
    decView.setUint16(i, (dv.getUint16(baseOff + 8 + i, true) ^ (seed >>> 16)) & 0xFFFF, true);
  }
  const shift = ((pid >>> 13) & 0x1F) % 24;
  const order = ORDER_STRINGS[shift];
  const unshuf = new Uint8Array(128);
  for (let sIdx = 0; sIdx < 4; sIdx++) {
    const lIdx = order.charCodeAt(sIdx) - 65;
    unshuf.set(decShuf.subarray(sIdx * 32, (sIdx + 1) * 32), lIdx * 32);
  }
  const uView = new DataView(unshuf.buffer);
  let sum = 0;
  for (let i = 0; i < 128; i += 2) sum = (sum + uView.getUint16(i, true)) & 0xFFFF;
  if (sum !== chk) return null;
  const species = uView.getUint16(0, true);
  if (species < 1 || species > 2048) return null;

  const stats = new Uint8Array(84);
  const sView = new DataView(stats.buffer);
  let pSeed = pid;
  for (let i = 0; i < 84; i += 2) {
    pSeed = lcrng(pSeed);
    sView.setUint16(i, (dv.getUint16(baseOff + 136 + i, true) ^ (pSeed >>> 16)) & 0xFFFF, true);
  }

  return { pid, sanity, species, unshuf, uView, stats, sView };
}

function writeFullPartyMon(dv, baseOff, mon) {
  let newSum = 0;
  for (let i = 0; i < 128; i += 2) newSum = (newSum + mon.uView.getUint16(i, true)) & 0xFFFF;
  const shift = ((mon.pid >>> 13) & 0x1F) % 24;
  const order = ORDER_STRINGS[shift];
  const shuf = new Uint8Array(128);
  for (let sIdx = 0; sIdx < 4; sIdx++) {
    const lIdx = order.charCodeAt(sIdx) - 65;
    shuf.set(mon.unshuf.subarray(lIdx * 32, (lIdx + 1) * 32), sIdx * 32);
  }
  const shufView = new DataView(shuf.buffer);

  dv.setUint32(baseOff, mon.pid >>> 0, true);
  dv.setUint16(baseOff + 4, mon.sanity & 0xFFFF, true);
  dv.setUint16(baseOff + 6, newSum, true);

  let seed = newSum;
  for (let i = 0; i < 128; i += 2) {
    seed = lcrng(seed);
    dv.setUint16(baseOff + 8 + i, (shufView.getUint16(i, true) ^ (seed >>> 16)) & 0xFFFF, true);
  }
  let pSeed = mon.pid >>> 0;
  for (let i = 0; i < 84; i += 2) {
    pSeed = lcrng(pSeed);
    dv.setUint16(baseOff + 136 + i, (mon.sView.getUint16(i, true) ^ (pSeed >>> 16)) & 0xFFFF, true);
  }
}

function mutateLiveParty(mutatorFn, successLabel) {
  const statusEl = document.getElementById('instantCheatStatus');
  if (!state.romLoaded || !state.core) {
    statusEl.textContent = 'Hãy vào game và nhận ít nhất 1 Pokémon trước!';
    return;
  }
  triggerHaptic('medium');
  pollBw2Ram();
  if (state.partyRamOff === null) {
    statusEl.textContent = 'Chưa tìm thấy đội hình Pokémon đang hoạt động (hãy vào bản đồ game trước).';
    return;
  }
  const heap = state.core.HEAPU8;
  const dv = new DataView(heap.buffer, heap.byteOffset + state.mainMemPtr, 4 * 1024 * 1024);
  const cnt = dv.getUint32(state.partyRamOff + 4, true);
  let touched = 0;
  for (let s = 0; s < cnt && s < 6; s++) {
    const off = state.partyRamOff + 8 + s * 220;
    const mon = readFullPartyMon(dv, off);
    if (mon) {
      const changed = mutatorFn(mon, s);
      if (changed !== false) {
        writeFullPartyMon(dv, off, mon);
        touched++;
      }
    }
  }
  statusEl.textContent = touched > 0 ? `✓ ${successLabel} (${touched} Pokémon)!` : 'Không có Pokémon nào thay đổi.';
}

document.getElementById('btnCheatHealParty').addEventListener('click', () => {
  mutateLiveParty((mon) => {
    mon.sView.setUint32(0, 0, true); // Clear sleep/poison/burn/paralysis
    const maxHp = mon.sView.getUint16(8, true);
    mon.sView.setUint16(6, maxHp, true); // Current HP = Max HP
    for (let m = 0; m < 4; m++) {
      if (mon.uView.getUint16(32 + m * 2, true) > 0) mon.unshuf[40 + m] = 40; // Restore PP
    }
  }, 'Đã hồi đầy Máu, PP & giải hiệu ứng cả đội');
});

document.getElementById('btnCheatMaxIv').addEventListener('click', () => {
  mutateLiveParty((mon) => {
    const curIvFlags = mon.uView.getUint32(48, true);
    // Bits 0..29 = 6 x 5-bit IVs (all 31 = 0x3FFFFFFF); preserve bits 30..31 (isEgg & isNicknamed)
    const nextIvFlags = ((curIvFlags & 0xC0000000) | 0x3FFFFFFF) >>> 0;
    mon.uView.setUint32(48, nextIvFlags, true);
  }, 'Đã nâng tối đa 6×31 IV cho cả đội (lên cấp hoặc bỏ vào PC để cập nhật chỉ số)');
});

document.getElementById('btnCheatMaxFriend').addEventListener('click', () => {
  mutateLiveParty((mon) => {
    mon.unshuf[12] = 255;
  }, 'Đã đặt Độ Thân Thiện = 255 tối đa');
});

document.getElementById('btnCheatPokerus').addEventListener('click', () => {
  mutateLiveParty((mon) => {
    mon.stats[1] = 0x14; // Active Pokerus strain 1, 4 days
  }, 'Đã kích hoạt Pokérus (nhân đôi EV)');
});

document.getElementById('btnGiveHeldItem').addEventListener('click', () => {
  const itemId = Number(document.getElementById('cheatItemSelect').value) || 1;
  const itemLabel = document.getElementById('cheatItemSelect').selectedOptions[0]?.textContent || 'Item';
  mutateLiveParty((mon, slot) => {
    if (slot !== 0) return false;
    mon.uView.setUint16(2, itemId, true);
    return true;
  }, `Đã gắn ${itemLabel} vào Pokémon vị trí #1`);
});

// Action Replay VBlank Cheat Manager
const AR_STORAGE_KEY = 'bb2_ar_cheats_v2';
const DEFAULT_AR_CHEATS = [
  {
    id: 'wtw',
    name: 'Đi Xuyên Tường (Giữ nút SELECT khi đi)',
    note: 'Giữ SELECT để đi qua vật cản',
    code: '5219C8D0 FDD8F7C1\n1219C8D4 00001C04\n94000130 FDFF0000\n1219C8D4 00002400\nD2000000 00000000',
    enabled: false,
    builtin: true
  },
  {
    id: 'exp2x',
    name: 'Nhân x2 Kinh Nghiệm (2x EXP)',
    note: 'Tự động nhân đôi EXP sau trận',
    code: '521BD73C 0C040400\n021BD740 43442402\nD2000000 00000000',
    enabled: false,
    builtin: true
  },
  {
    id: 'exp4x',
    name: 'Nhân x4 Kinh Nghiệm (4x EXP)',
    note: 'Tự động nhân 4 lần EXP sau trận',
    code: '521BD73C 0C040400\n021BD740 43442404\nD2000000 00000000',
    enabled: false,
    builtin: true
  },
  {
    id: 'maxmoney',
    name: 'Max Tiền 9,999,999 ₽ (Bấm SELECT)',
    note: 'Bấm SELECT để nhận tối đa tiền',
    code: '94000130 FFFB0000\nB2000024 00000000\n00021560 0098967F\nD2000000 00000000',
    enabled: false,
    builtin: true
  }
];

function loadArCheats() {
  try {
    const saved = JSON.parse(localStorage.getItem(AR_STORAGE_KEY) || 'null');
    if (Array.isArray(saved) && saved.length) return saved;
  } catch {}
  return DEFAULT_AR_CHEATS.map(c => ({ ...c }));
}
let arCheats = loadArCheats();
function saveArCheats() {
  try { localStorage.setItem(AR_STORAGE_KEY, JSON.stringify(arCheats)); } catch {}
}

function applyActiveActionReplayCheats() {
  const active = arCheats.filter(c => c.enabled);
  document.getElementById('arActiveCountBadge').textContent = `${active.length} đang bật`;
  if (!state.core?._setCheats) return;
  const combined = active.map(c => c.code.trim()).filter(Boolean).join('\n');
  const bytes = new TextEncoder().encode(combined + '\0');
  const ptr = state.core._malloc(bytes.length);
  state.core.HEAPU8.set(bytes, ptr);
  state.core._setCheats(ptr);
  state.core._free(ptr);
}

function renderArCheatsList() {
  const wrap = document.getElementById('arCheatList');
  wrap.innerHTML = arCheats.map((c, idx) => `
    <div class="ar-item">
      <div class="ar-info">
        <strong>${c.name}</strong>
        <small>${c.note || c.code.split('\n')[0]}</small>
      </div>
      <div class="row-gap" style="flex-wrap:nowrap;">
        ${c.builtin ? '' : `<button class="ar-del-btn" data-ar-del="${idx}" type="button">Xóa</button>`}
        <input type="checkbox" data-ar-toggle="${idx}" ${c.enabled ? 'checked' : ''} style="width:20px;height:20px;accent-color:#3b82f6;" />
      </div>
    </div>
  `).join('');

  for (const chk of wrap.querySelectorAll('[data-ar-toggle]')) {
    chk.addEventListener('change', (e) => {
      triggerHaptic('light');
      arCheats[Number(chk.dataset.arToggle)].enabled = e.target.checked;
      saveArCheats();
      applyActiveActionReplayCheats();
    });
  }
  for (const del of wrap.querySelectorAll('[data-ar-del]')) {
    del.addEventListener('click', () => {
      arCheats.splice(Number(del.dataset.arDel), 1);
      saveArCheats();
      renderArCheatsList();
      applyActiveActionReplayCheats();
    });
  }
  applyActiveActionReplayCheats();
}
renderArCheatsList();

document.getElementById('btnAddCustomAr').addEventListener('click', () => {
  const name = document.getElementById('customArName').value.trim() || `Cheat #${arCheats.length + 1}`;
  const raw = document.getElementById('customArCode').value.trim().toUpperCase();
  const cleanHex = raw.replace(/[^0-9A-F]/g, '');
  if (cleanHex.length < 16 || cleanHex.length % 16 !== 0) {
    return alert('Mã Action Replay phải gồm các cặp 8 ký tự Hex (XXXXXXXX YYYYYYYY)!');
  }
  const formattedLines = [];
  for (let i = 0; i < cleanHex.length; i += 16) {
    formattedLines.push(`${cleanHex.slice(i, i + 8)} ${cleanHex.slice(i + 8, i + 16)}`);
  }
  arCheats.push({
    id: 'custom_' + Date.now(),
    name,
    note: `${formattedLines.length} dòng mã AR`,
    code: formattedLines.join('\n'),
    enabled: true,
    builtin: false
  });
  document.getElementById('customArName').value = '';
  document.getElementById('customArCode').value = '';
  saveArCheats();
  renderArCheatsList();
  triggerHaptic('medium');
});

// ================= LIVE RAM BRIDGE (COORDINATES, PARTY, DIFFICULTY, BATTLE SETUP) =================
const OV36_BATTLE_MAGIC = 0xB083B5F0;
const BTL_SETUP_TAG = [0x62, 0x74, 0x6C, 0x5F, 0x73, 0x65, 0x74, 0x75, 0x70, 0x2E, 0x63, 0x00]; // "btl_setup.c\0"

function bytesToBase64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return btoa(s);
}
function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeMonNickname(uView) {
  let nick = '';
  for (let c = 0; c < 11; c++) {
    const ch = uView.getUint16(64 + c * 2, true);
    if (ch === 0xFFFF || ch === 0) break;
    nick += String.fromCharCode(ch);
  }
  return nick;
}

function locateSavePartyOff(dv) {
  if (state.partyRamOff !== null) {
    if (dv.getUint32(state.partyRamOff, true) === 6) {
      const c = dv.getUint32(state.partyRamOff + 4, true);
      if (c >= 1 && c <= 6 && readFullPartyMon(dv, state.partyRamOff + 8)) return state.partyRamOff;
    }
  }
  // Verified Boundless Black 2 (IMWE) SaveBlock PokeParty offset is 0x2534B4!
  for (const fastOff of [0x2534B4, 0x2234B4]) {
    if (dv.getUint32(fastOff, true) === 6) {
      const cnt = dv.getUint32(fastOff + 4, true);
      if (cnt >= 1 && cnt <= 6 && readFullPartyMon(dv, fastOff + 8)) {
        state.partyRamOff = fastOff;
        return fastOff;
      }
    }
  }
  for (let off = 0x20C000; off < 0x280000; off += 4) {
    if (dv.getUint32(off, true) === 6) {
      const cnt = dv.getUint32(off + 4, true);
      if (cnt >= 1 && cnt <= 6 && readFullPartyMon(dv, off + 8)) {
        state.partyRamOff = off;
        return off;
      }
    }
  }
  return null;
}

function readPartyAtOffset(heap, dv, baseOff) {
  const cnt = dv.getUint32(baseOff + 4, true);
  if (cnt < 1 || cnt > 6) return [];
  const list = [];
  for (let s = 0; s < cnt; s++) {
    const mOff = baseOff + 8 + s * 220;
    const m = readFullPartyMon(dv, mOff);
    if (!m) continue;
    const ivFlags = m.uView.getUint32(48, true);
    const spName = SPECIES_NAMES[m.species] || `Pokémon #${m.species}`;
    const nick = decodeMonNickname(m.uView);
    const rawSlice = heap.subarray(state.mainMemPtr + mOff, state.mainMemPtr + mOff + 220);
    list.push({
      slot: s,
      pid: m.pid >>> 0,
      species: m.species,
      speciesName: spName,
      nickname: nick && nick !== spName ? nick : spName,
      level: m.stats[4],
      hp: m.sView.getUint16(6, true),
      maxHp: m.sView.getUint16(8, true),
      isEgg: ((ivFlags >>> 30) & 1) !== 0,
      rawEncryptedBase64: bytesToBase64(rawSlice)
    });
  }
  return list;
}

function scanLiveBtlSetup(heap, dv) {
  const ramStart = state.mainMemPtr;
  const searchEnd = 0x3E0000;
  for (let off = 0x200000; off < searchEnd; off++) {
    if (heap[ramStart + off] !== 0x62) continue;
    let match = true;
    for (let k = 1; k < BTL_SETUP_TAG.length; k++) {
      if (heap[ramStart + off + k] !== BTL_SETUP_TAG[k]) { match = false; break; }
    }
    if (!match) continue;
    const cand = off + 0x18;
    if (cand + 0x60 >= 4 * 1024 * 1024) continue;
    const p0 = dv.getUint32(cand + 0x24, true);
    const p1 = dv.getUint32(cand + 0x28, true);
    if (p0 >= 0x02200000 && p0 < 0x023F0000 && p1 >= 0x02200000 && p1 < 0x023F0000) {
      const btlCompetitor = dv.getUint32(cand + 0x00, true);
      const btlStyle = dv.getUint32(cand + 0x04, true);
      const p2 = dv.getUint32(cand + 0x2C, true);
      const p3 = dv.getUint32(cand + 0x30, true);
      const trData1Ptr = dv.getUint32(cand + 0x4C, true);
      const trainerId = (trData1Ptr >= 0x02200000 && trData1Ptr < 0x023F0000)
        ? dv.getUint32(trData1Ptr - 0x02000000 + 4, true)
        : 0;
      const party0Off = p0 - 0x02000000;
      const party1Off = p1 - 0x02000000;
      const enemyParty = readPartyAtOffset(heap, dv, party1Off);
      // BW2 btlCompetitor: 0=Wild, 1=Trainer, 2=BattleSubway, 3=Comm/Link, 4=DemoCapture (Bianca Route 19 tutorial!)
      const isDemoOrFacility = btlCompetitor > 1;
      const hasAiPartner = p2 >= 0x02200000 && p2 < 0x023F0000;
      const hasSecondFoeParty = p3 >= 0x02200000 && p3 < 0x023F0000;
      const isWild = btlCompetitor === 0;
      const canCoop = !isDemoOrFacility && !hasAiPartner && !hasSecondFoeParty && btlStyle !== 3;
      const trainerName = (!isWild && !isDemoOrFacility && trainerId > 0) ? (TRAINER_NAMES[trainerId] || `Trainer #${trainerId}`) : '';
      return {
        btlSetupOff: cand,
        btlCompetitor,
        isDemoOrFacility,
        canCoop,
        kind: isWild ? 'wild' : 'trainer',
        btlStyle,
        trainerId,
        trainerName,
        party0Off,
        party1Off,
        enemyParty,
        enemySummary: enemyParty.map(m => `${m.speciesName} Lv.${m.level}`).join(', ') || (isWild ? 'Pokémon Hoang Dã' : 'Đội NPC')
      };
    }
  }
  return null;
}

let lastDiffBadgeText = '';
let lastHudTagText = '';
let lastHudTagHidden = true;
let lastPartyPreviewText = '';
let lastPartyRawSig = '';
let lastSentPartySig = '';
let lastSentProgSig = '';
let lastLanRoomsKey = '';

function computeFastPartyRawSig(dv, baseOff) {
  const cnt = Math.min(6, Math.max(0, dv.getUint32(baseOff + 4, true)));
  let sig = String(cnt);
  for (let s = 0; s < cnt; s++) {
    const off = baseOff + 8 + s * 220;
    // PID + Checksum + encrypted battle-stats word (changes whenever HP/Lv/PP/Status/EXP changes!)
    sig += `:${dv.getUint32(off, true)}_${dv.getUint16(off + 6, true)}_${dv.getUint32(off + 140, true)}`;
  }
  return sig;
}

function readGameProgressionFromRam(dv) {
  if (state.partyRamOff === null) return;
  // Verified Gen 5 BW2 offsets relative to SaveParty (0x18E00 -> 0x2534B4):
  // Misc (+0x8300): Money u32 @ +0, Unova Badges bitmask u8 @ +4
  // KeySystem (+0xCA00): u32 xorKey @ +0x28, Active Difficulty (XORed with xorKey) @ +0x5C:
  //   0x00015657 = Easy Mode, 0x00035691 = Challenge Mode, 0x00031239 / 0 = Normal Mode
  const badgesOff = state.partyRamOff + 0x8304;
  if (badgesOff < 4 * 1024 * 1024) {
    let bMask = dv.getUint8(badgesOff);
    let count = 0;
    while (bMask) { count += bMask & 1; bMask >>>= 1; }
    state.gameBadges = count;
  }
  const keySysBase = state.partyRamOff + 0xCA00;
  if (keySysBase + 0x60 < 4 * 1024 * 1024) {
    const xorKey = dv.getUint32(keySysBase + 0x28, true);
    const diffVal = (dv.getUint32(keySysBase + 0x5C, true) ^ xorKey) >>> 0;
    state.gameDifficulty = diffVal === 0x00015657 ? 'Easy' : (diffVal === 0x00035691 ? 'Challenge' : 'Normal');
  }
  const zoneId = state.localOverworld?.zoneId || 0;
  state.activeLevelCap = getActiveLevelCap(state.gameBadges, state.gameDifficulty, zoneId, prefs.levelCap !== false);

  const badgeEl = document.getElementById('gameDiffBadge');
  if (badgeEl) {
    const diffVi = state.gameDifficulty === 'Challenge'
      ? 'Thử Thách (Radical)'
      : (state.gameDifficulty === 'Easy' ? 'Dễ' : 'Thường');
    const capTxt = state.activeLevelCap ? ` · Cap Lv.${state.activeLevelCap}` : '';
    const nextTxt = `Độ khó: ${diffVi} · ${state.gameBadges} Huy hiệu${capTxt}`;
    if (nextTxt !== lastDiffBadgeText) {
      lastDiffBadgeText = nextTxt;
      badgeEl.textContent = nextTxt;
    }
  }
}

function pollBw2Ram(forceParty = false) {
  if (!state.romLoaded || !state.core) return;
  const heap = syncCachedHeapViews();
  const dv = cachedRamDv;
  if (!heap || !dv) return;

  const fieldPtr = dv.getUint32(0x092290, true);
  const ov36Word = dv.getUint32(0x17F600, true);
  let zoneId = dv.getUint16(0x20F310, true);
  const tileX = dv.getUint16(0x20F35C, true);
  const tileZ = dv.getUint16(0x20F35E, true);
  const tileY = dv.getInt16(0x20F360, true);
  let worldX = dv.getInt32(0x20F364, true) / 65536.0;
  let worldZ = dv.getInt32(0x20F368, true) / 65536.0;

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

  const inBattleOverlay = valid && ov36Word === OV36_BATTLE_MAGIC;
  const placeName = state.zoneNames[zoneId] || ZONE_NAMES_STATIC[zoneId] || `Zone ${zoneId}`;
  const gender = valid && dv.getUint8(0x253AB4 + 0x21) === 1 ? 1 : 0;
  const rawFollowerBtx = valid ? dv.getUint16(0x20F356, true) : 0;
  const followerBtx = (rawFollowerBtx >= 355 && rawFollowerBtx < 4999) ? rawFollowerBtx : 0;
  const running = moving && ((((state.kbKeysMask | state.padKeysMask) & KEY_BITS.B) !== 0) || !!prefs.autoRun);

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
    running,
    gender,
    followerBtx,
    walkFrame: state.walkFrame,
    inBattle: inBattleOverlay || !!state.activeBattle
  };

  const hudTag = document.getElementById('hudLocationTag');
  const shouldShowHud = Boolean(valid && !inBattleOverlay && !state.lockstep && (state.myPlayerId || state.activeLevelCap));
  if (shouldShowHud) {
    if (lastHudTagHidden) {
      hudTag.classList.remove('hidden');
      lastHudTagHidden = false;
    }
    const capChip = state.activeLevelCap ? ` · Cap ${state.activeLevelCap}` : '';
    let nextHudText = '';
    if (state.myPlayerId) {
      let otherTxt = '';
      for (const p of state.peersMap.values()) {
        if (p.overworld?.valid && p.overworld.zoneId !== zoneId) {
          otherTxt += (otherTxt ? ', ' : '') + `${p.name}: ${p.overworld.placeName}`;
        }
      }
      nextHudText = otherTxt
        ? `${placeName}${capChip} · 👥 ${otherTxt}`
        : `${placeName} (${tileX}, ${tileZ})${capChip}`;
    } else {
      const diffLbl = state.gameDifficulty === 'Challenge' ? 'Thử Thách' : 'Thường';
      nextHudText = `${diffLbl} · Cap Lv.${state.activeLevelCap}`;
    }
    if (nextHudText !== lastHudTagText) {
      lastHudTagText = nextHudText;
      hudTag.textContent = nextHudText;
    }
  } else if (!lastHudTagHidden) {
    hudTag.classList.add('hidden');
    lastHudTagHidden = true;
  }

  // Fast-path SaveParty read (0.001ms at 0x2534B4, zero lag during Title Screen!)
  if (valid && (forceParty || (state.partyRamOff === null && frameCounter % 60 === 0))) {
    locateSavePartyOff(dv);
  }
  if (state.partyRamOff !== null && (forceParty || frameCounter % 60 === 0) && !state.coopBattleBackup) {
    readGameProgressionFromRam(dv);
    const curSig = computeFastPartyRawSig(dv, state.partyRamOff);
    if (forceParty || curSig !== lastPartyRawSig || !state.localParty.length) {
      lastPartyRawSig = curSig;
      if (!inBattleOverlay && !state.lockstep && state.activeLevelCap) {
        enforceLevelCapOnParty(dv, state.partyRamOff, state.activeLevelCap, readFullPartyMon, writeFullPartyMon);
      }
      const party = readPartyAtOffset(heap, dv, state.partyRamOff);
      if (party.length) {
        state.localParty = party;
        const previewEl = document.getElementById('livePartyPreview');
        if (previewEl) {
          const nextPrev = 'Đội hình thực trong game: ' + party.map(m => `${m.speciesName} Lv.${m.level} (${m.hp}/${m.maxHp})`).join(' · ');
          if (nextPrev !== lastPartyPreviewText) {
            lastPartyPreviewText = nextPrev;
            previewEl.textContent = nextPrev;
          }
        }
      }
    }
  }
}

function checkBattleOverlayEdge() {
  if (!state.romLoaded || !state.core) return false;
  const heap = syncCachedHeapViews();
  const dv = cachedRamDv;
  if (!heap || !dv) return false;
  const ov36Word = dv.getUint32(0x17F600, true);
  const zoneId = dv.getUint16(0x20F310, true);
  const inBattleNow = zoneId > 0 && zoneId < 1300 && ov36Word === OV36_BATTLE_MAGIC;

  // Rising edge: DS game JUST loaded Battle Overlay 36 with live BtlSetup in RAM!
  if (!state.wasInBattleOverlay && inBattleNow) {
    state.wasInBattleOverlay = true;
    const isCoopReady = Boolean(state.myPlayerId && state.autoCoopPrompt && !state.activeBattle && !state.coopBattleBackup && !state.lockstep && state.peersMap.size > 0);
    const shouldScaleRadical = prefs.romMode !== 'raw' && !state.lockstep;
    if (isCoopReady || shouldScaleRadical) {
      pollBw2Ram(true);
      const btlInfo = scanLiveBtlSetup(heap, dv);
      if (btlInfo) {
        if (shouldScaleRadical && !btlInfo.isDemoOrFacility && btlInfo.kind === 'trainer') {
          applyRadicalRedEnemyScaling(dv, btlInfo, state.gameDifficulty || 'Normal', readFullPartyMon, writeFullPartyMon);
        }
        if (isCoopReady && btlInfo.canCoop) {
          state.pendingEncounter = btlInfo;
          state.encounterPaused = true;
          resetAudioBuffer();
          openEncounterChoiceModal(btlInfo);
          return true; // Stop running further subframes immediately!
        }
      }
    }
  } else if (state.wasInBattleOverlay && !inBattleNow) {
    // Falling edge: Real 3D DS battle just finished and returned to Overworld!
    state.wasInBattleOverlay = false;
    state.pendingEncounter = null;
    if (state.lockstep) {
      finishCoopLockstepBattle();
    } else if (state.coopBattleBackup) {
      restorePartyAfterCoopBattle();
    }
    if (state.partyRamOff !== null) {
      readGameProgressionFromRam(dv);
      if (state.activeLevelCap) {
        enforceLevelCapOnParty(dv, state.partyRamOff, state.activeLevelCap, readFullPartyMon, writeFullPartyMon);
      }
    }
  }
  return false;
}

// ================= ADAPTIVE THERMAL-SAFE 59.8261 HZ DS FRAME PACER (iPHONE 12 / PRO MAX OPTIMIZED!) =================
const DS_FRAME_MS = 1000.0 / 59.8261; // Authentic Nintendo DS VBlank interval (16.7151ms)
let lastRafTime = 0;
let frameAccumMs = 0;
let frameCounter = 0;
let syncInFlight = false;
let lastSentKey = '';
let peerArrayCache = [];
let peerCacheDirty = true;
let hadRenderedPeers = false;
let lastOverlayDrawKey = '';
let overlayVisible = false;
let emaFrameMs = 8.0; // Rolling average of 1x _runFrame(1) cost for zero-stutter dynamic slow-frame recovery!

function clearSpriteOverlay() {
  try {
    const ctx = spriteOverlayCanvas.getContext('2d');
    ctx.clearRect(0, 0, spriteOverlayCanvas.width, spriteOverlayCanvas.height);
  } catch {}
  if (overlayVisible) {
    spriteOverlayCanvas.style.visibility = 'hidden';
    overlayVisible = false;
  }
  hadRenderedPeers = false;
  lastOverlayDrawKey = '';
  lastOverlayDataKey = '';
  overlayAnimUntilFrame = 0;
  peerArrayCache = [];
}
spriteOverlayCanvas.style.visibility = 'hidden';

let lastOverlayDataKey = '';
let overlayAnimUntilFrame = 0;

function drawRemoteOverlayIfChanged() {
  if (state.peersMap.size > 0) {
    if (peerCacheDirty) { peerArrayCache = [...state.peersMap.values()]; peerCacheDirty = false; }
    const loc = state.localOverworld;
    let dataKey = loc ? `${loc.valid ? 1 : 0}:${loc.zoneId}:${loc.worldX}:${loc.worldZ}:${loc.inBattle ? 1 : 0}` : 'none';
    let anyMoving = false;
    for (let i = 0; i < peerArrayCache.length; i++) {
      const p = peerArrayCache[i];
      const o = p.overworld;
      if (o?.moving) anyMoving = true;
      dataKey += o ? `|${p.playerId}:${o.zoneId}:${o.worldX}:${o.worldZ}:${o.dir}:${o.walkFrame}:${o.followerBtx}:${o.inBattle ? 1 : 0}` : `|${p.playerId}:-`;
    }
    if (dataKey !== lastOverlayDataKey || anyMoving) {
      lastOverlayDataKey = dataKey;
      overlayAnimUntilFrame = frameCounter + 18; // Allow smooth 18-frame exponential glide to settle!
    }
    if (frameCounter <= overlayAnimUntilFrame) {
      const drawn = renderRemotePlayersOverlay(spriteOverlayCanvas, state.localOverworld, peerArrayCache);
      const shouldShow = drawn > 0;
      if (shouldShow !== overlayVisible) {
        spriteOverlayCanvas.style.visibility = shouldShow ? 'visible' : 'hidden';
        overlayVisible = shouldShow;
      }
      hadRenderedPeers = shouldShow;
    }
  } else if (hadRenderedPeers || overlayVisible) {
    clearSpriteOverlay();
  }
}

function tickFrame(nowMs) {
  requestAnimationFrame(tickFrame);
  if (document.hidden || appInBackground || !state.romLoaded || !state.core || state.loadingBusy || state.encounterPaused) {
    lastRafTime = nowMs;
    return;
  }

  if (!lastRafTime) lastRafTime = nowMs;
  const elapsed = Math.max(0, Math.min(50, nowMs - lastRafTime));
  lastRafTime = nowMs;
  frameAccumMs = Math.min(2 * DS_FRAME_MS, frameAccumMs + elapsed);

  if (frameAccumMs < DS_FRAME_MS - 0.5) {
    return;
  }

  // Consume strictly 1 vsync tick (NEVER multiply catchupTicks * effSpeed -> prevents thermal death spiral!)
  frameAccumMs = Math.min(frameAccumMs - DS_FRAME_MS, DS_FRAME_MS * 0.5);
  if (frameAccumMs < 0) frameAccumMs = 0;

  let combinedKeys = state.kbKeysMask | state.padKeysMask;
  const dpadPressed = (combinedKeys & (KEY_BITS.UP | KEY_BITS.DOWN | KEY_BITS.LEFT | KEY_BITS.RIGHT)) !== 0;
  if (prefs.autoRun && dpadPressed && state.localOverworld?.valid && !state.localOverworld?.inBattle) {
    combinedKeys |= KEY_BITS.B;
  }

  const effSpeed = state.inCoopLockstep ? 1 : (state.holdTurbo ? Math.max(3, state.speedMultiplier) : state.speedMultiplier);
  const touchBit = state.touchActive ? 1 : 0;
  const tx = state.touchX;
  const ty = state.touchY;

  // True 2P Native Multi-Battle (2 real 3D Trainers + private menus) OR 3P Triple Lockstep!
  if (state.lockstep && state.lockstep.running) {
    if (state.lockstep.nativeMulti) {
      tickNativeMultiBattleFrame(combinedKeys, touchBit, tx, ty, nowMs);
    } else {
      tickLockstepBattleFrame(combinedKeys, touchBit, tx, ty, nowMs);
    }
    return;
  }

  // Full 60Hz rendering in normal 1x play; automatically pace 3D software rasterization to 30Hz ONLY if
  // fast-forwarding, or iOS reports serious heat, or rolling frame time nears 16.7ms (keeps gameplay & audio 100% smooth!)
  const needsThermalPace = iosThermalLevel >= 2 || emaFrameMs > 15.2;
  const shouldRenderThisTick = (effSpeed <= 1 && !needsThermalPace) || ((frameCounter & 1) === 0);
  // Dynamic wall-clock frame budget: leave thermal & GPU breathing room on iPhone!
  const frameBudgetMs = iosThermalLevel >= 2 ? 9.0 : (effSpeed > 1 ? 12.2 : 14.5);
  const frameStart = performance.now();

  let rendered = false;
  for (let s = 0; s < effSpeed; s++) {
    const isLastPlanned = (s === effSpeed - 1);
    const overBudget = (s > 0) && ((performance.now() - frameStart) >= frameBudgetMs);
    const willStop = isLastPlanned || overBudget;
    const doRender = (willStop && shouldRenderThisTick) ? 1 : 0;

    state.core._runFrame(doRender, combinedKeys, touchBit, tx, ty);
    if (doRender) rendered = true;

    // Always drain SPU FIFO; during fast-forward only copy audio on the final step for clean pitch + low CPU
    drainSpuIntoRingBuffer(effSpeed, effSpeed > 1 && !willStop);

    if (checkBattleOverlayEdge()) {
      break;
    }
    if (willStop) break;
  }

  if (rendered) {
    syncCachedHeapViews();
    if (cachedTopRgba && cachedBotRgba) {
      display.renderDualFrame(cachedTopRgba, cachedBotRgba);
    }
    if (effSpeed === 1) {
      const dt = performance.now() - frameStart;
      emaFrameMs = emaFrameMs * 0.90 + dt * 0.10;
    }
  } else if (effSpeed === 1) {
    emaFrameMs *= 0.94;
  }

  frameCounter++;
  // Poll RAM at 12Hz in Co-op; 2Hz during offline Solo play (cuts CPU & heat!)
  const pollStride = state.myPlayerId ? 5 : 30;
  if (frameCounter % pollStride === 0) {
    pollBw2Ram();
  }
  drawRemoteOverlayIfChanged();

  // Ultra-lightweight Co-op Overworld broadcast via direct zero-socket native bridge on iOS!
  // (~8.5Hz while moving, 0.2Hz heartbeat when standing still; omits partySummary unless party actually changed!)
  if (frameCounter % 7 === 0 && !syncInFlight && state.myPlayerId && state.localOverworld?.valid && !state.lockstep) {
    const ow = state.localOverworld;
    const curKey = `${ow.zoneId}:${ow.worldX}:${ow.worldZ}:${ow.dir}:${ow.moving ? 1 : 0}:${ow.running ? 1 : 0}:${ow.gender}:${ow.followerBtx}:${ow.inBattle ? 1 : 0}`;
    const progSig = `${state.gameDifficulty}:${state.gameBadges}`;
    const partyChanged = lastPartyRawSig !== lastSentPartySig;
    const progChanged = progSig !== lastSentProgSig;
    if (curKey !== lastSentKey || partyChanged || progChanged || (frameCounter % 301 === 0)) {
      lastSentKey = curKey;
      const payload = { type: 'OVERWORLD_STATE', overworld: ow };
      if (progChanged) {
        lastSentProgSig = progSig;
        payload.progression = { difficulty: state.gameDifficulty, badges: state.gameBadges };
      }
      if (partyChanged && state.localParty.length) {
        lastSentPartySig = lastPartyRawSig;
        payload.partySummary = state.localParty.map(m => ({
          slot: m.slot, pid: m.pid, species: m.species, speciesName: m.speciesName,
          level: m.level, hp: m.hp, maxHp: m.maxHp, isEgg: m.isEgg
        }));
      }
      syncInFlight = true;
      sendP2p(payload).catch(() => {}).finally(() => { syncInFlight = false; });
    }
  }

  noteGameSaveChanges(nowMs);
  if (gameSaveDirty && nowMs >= gameSaveWriteAt) flushGameSave();
}
requestAnimationFrame(tickFrame);

// ================= P2P CO-OP ROOM & BATTLE COORDINATOR =================
async function initNetworkFeed() {
  try {
    const infoRes = await fetch('/api/network-info');
    const info = await infoRes.json();
    state.zoneNames = { ...ZONE_NAMES_STATIC, ...(info.zoneNames || {}) };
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
  const key = (rooms || []).map(r => `${r.roomId || ''}:${r.connectEndpoint || ''}:${r.activePlayers || 0}:${r.maxPlayers || 3}`).join('|');
  if (key === lastLanRoomsKey) return;
  lastLanRoomsKey = key;
  const el = document.getElementById('lanRoomsList');
  if (!rooms.length) {
    el.textContent = 'Chưa thấy phòng nào trên Wi-Fi / VPN. Hãy bấm Tạo Phòng Mới hoặc nhập IP:Port.';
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
  if (!data.ok) return alert(`Không thể mở cổng ${port}: ${data.error}`);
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
  if (!data.ok) return alert(`Không thể vào phòng (${data.code}): ${data.error}`);
  document.getElementById('hostEndpointsBox').innerHTML = `<div>Đã nối tới Host: <code>${data.target}</code></div>`;
  applyWelcome(data.welcome);
}

document.getElementById('btnJoinRoom').addEventListener('click', () => {
  const val = document.getElementById('joinCodeInput').value.trim();
  if (!val) return alert('Hãy nhập Mã phòng hoặc IP:Port!');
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
  box.innerHTML = `<div class="sub-hdr" style="margin-top:0;">Chia sẻ Mã phòng / IP cho bạn bè:</div>` +
    endpoints.map(ep => `
      <div class="ep-row">
        <span><strong>${ep.kind}</strong>: <code>${ep.endpoint}</code><br/><small>Mã: <code>${ep.roomCode}</code></small></span>
        <button class="btn-outline" onclick="navigator.clipboard?.writeText('${ep.endpoint}')" type="button">Copy</button>
      </div>
    `).join('');
}

function setOnlineIndicators(isOnline, labelText) {
  document.getElementById('netDot').classList.toggle('online', isOnline);
  document.getElementById('miniCoopDot').classList.toggle('online', isOnline);
  document.getElementById('hubNetDot').classList.toggle('online', isOnline);
  document.getElementById('roomPill').textContent = labelText;
  document.getElementById('hubRoomLabel').textContent = isOnline ? `Đang trong ${labelText}` : 'Phòng Co-op Wi-Fi / VPN (Đang Offline)';
}

function applyWelcome(welcome) {
  state.myPlayerId = welcome.playerId;
  state.mySlot = welcome.slot;
  state.myRole = welcome.role;
  document.getElementById('notConnectedBox').classList.add('hidden');
  document.getElementById('connectedRoomBox').classList.remove('hidden');
  updateRoomRoster(welcome.room);
}

function resetRoomUi() {
  document.getElementById('incomingInviteBox')?.classList.add('hidden');
  document.getElementById('floatingInviteToast')?.classList.add('hidden');
  encModalBackdrop.classList.add('hidden');
  coopTeamBackdrop.classList.add('hidden');
  if (state.lockstep || state.activeBattle || state.encounterPaused || state.coopBattleBackup) {
    abortCoopLockstepAndRestore(null);
  }
  earlySnapshotQueue.clear();
  state.myPlayerId = null;
  state.roomState = null;
  state.peersMap.clear();
  peerCacheDirty = true;
  clearSpriteOverlay();
  state.activeBattle = null;
  state.inCoopLockstep = false;
  document.getElementById('notConnectedBox').classList.remove('hidden');
  document.getElementById('connectedRoomBox').classList.add('hidden');
  setOnlineIndicators(false, 'Co-op');
}

function updateRoomRoster(room) {
  if (!room) return;
  state.roomState = room;
  document.getElementById('memberCount').textContent = String(room.members.length);
  setOnlineIndicators(true, `${room.members.length}/3 Online`);

  const ul = document.getElementById('roomMembersList');
  ul.innerHTML = room.members.map(m => {
    const isMe = m.playerId === state.myPlayerId;
    const roleTag = m.role === 'host' ? 'Chủ phòng' : (m.role === 'waiting' ? 'Đang chờ' : 'Khách');
    const loc = m.overworld?.placeName || 'Chưa vào map';
    const conn = !m.connected ? 'Mất mạng' : (m.inBackground ? 'Ở nền' : 'Online');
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
  peerCacheDirty = true;
  if (state.peersMap.size === 0) clearSpriteOverlay();
}

// ================= REAL IN-GAME ENCOUNTER INTERCEPTION & LIVE 3D DS BATTLE RAM CO-OP =================
const encModalBackdrop = document.getElementById('encounterModalBackdrop');
const coopTeamBackdrop = document.getElementById('coopTeamBackdrop');
const coopBattleLiveBar = document.getElementById('coopBattleLiveBar');
const chkAutoCoopPrompt = document.getElementById('chkAutoCoopPrompt');
if (chkAutoCoopPrompt) {
  chkAutoCoopPrompt.addEventListener('change', (e) => {
    state.autoCoopPrompt = e.target.checked;
  });
}

function openEncounterChoiceModal(btlInfo) {
  triggerHaptic('medium');
  const isWild = btlInfo.kind === 'wild';
  const mapName = state.localOverworld?.placeName || 'Unova';
  document.getElementById('encModalBadge').textContent = isWild
    ? '🌿 GẶP POKÉMON HOANG DÃ'
    : '⚔️ CHUẨN BỊ ĐẤU NPC TRAINER';
  document.getElementById('encModalTitle').textContent = isWild
    ? (btlInfo.enemySummary || 'Pokémon Hoang Dã')
    : `${btlInfo.trainerName || 'NPC Trainer'} (${btlInfo.enemySummary})`;
  document.getElementById('encModalMeta').textContent =
    `Bản đồ: ${mapName} · Độ khó game: ${state.gameDifficulty}`;

  const sameZonePeers = [...state.peersMap.values()].filter(
    p => p.overworld?.valid && p.overworld.zoneId === state.localOverworld?.zoneId
  );
  const otherZonePeers = [...state.peersMap.values()].filter(
    p => !p.overworld?.valid || p.overworld.zoneId !== state.localOverworld?.zoneId
  );
  const peersBox = document.getElementById('encModalPeers');
  const coopBtn = document.getElementById('btnEncCoop');

  if (sameZonePeers.length > 0) {
    peersBox.innerHTML = `Đồng đội cùng bản đồ: <strong>${sameZonePeers.map(p => p.name).join(', ')}</strong>` +
      (otherZonePeers.length ? `<br/><small style="color:#94a3b8;">Khác bản đồ: ${otherZonePeers.map(p => `${p.name} (${p.overworld?.placeName || '?'})`).join(', ')}</small>` : '');
    coopBtn.disabled = false;
    coopBtn.style.opacity = '1';
  } else {
    peersBox.innerHTML = `<span style="color:#fbbf24;">Chưa có đồng đội nào đứng cùng bản đồ (${mapName}).</span>` +
      (otherZonePeers.length ? `<br/><small style="color:#94a3b8;">Bạn bè đang ở: ${otherZonePeers.map(p => `${p.name} (${p.overworld?.placeName || '?'})`).join(', ')}</small>` : '');
    coopBtn.disabled = true;
    coopBtn.style.opacity = '0.45';
  }

  document.getElementById('encModalActions').classList.remove('hidden');
  document.getElementById('encModalWaitBox').classList.add('hidden');
  encModalBackdrop.classList.remove('hidden');
}

function resumeIntoSoloBattle() {
  encModalBackdrop.classList.add('hidden');
  coopTeamBackdrop.classList.add('hidden');
  state.pendingEncounter = null;
  state.encounterPaused = false;
  lastRafTime = 0;
  frameAccumMs = 0;
  applyActiveActionReplayCheats();
}

document.getElementById('btnEncSolo').addEventListener('click', () => {
  triggerHaptic('light');
  resumeIntoSoloBattle();
});

function currentRomFingerprint() {
  return `${prefs.romMode || 'coop'}|${prefs.gameLang || 'vi'}|${state.romVersion || 'v'}|v260`;
}

function fnv1a32(u8) {
  let h = 0x811c9dc5;
  for (let i = 0; i < u8.length; i++) {
    h ^= u8[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

document.getElementById('btnEncCoop').addEventListener('click', () => {
  if (!state.pendingEncounter) return resumeIntoSoloBattle();
  triggerHaptic('medium');
  document.getElementById('encModalActions').classList.add('hidden');
  document.getElementById('encModalWaitBox').classList.remove('hidden');
  document.getElementById('encModalWaitText').textContent = 'Đang gửi lời mời tới đồng đội cùng bản đồ...';
  const btl = state.pendingEncounter;
  sendP2p({
    type: 'BATTLE_INVITE_REQUEST',
    encounter: {
      kind: btl.kind,
      trainerId: btl.trainerId || 0,
      trainerName: btl.trainerName || '',
      enemySummary: btl.enemySummary || '',
      difficulty: state.gameDifficulty,
      romFingerprint: currentRomFingerprint(),
      zoneId: state.localOverworld?.zoneId || 0,
      placeName: state.localOverworld?.placeName || '',
      wildCount: btl.enemyParty?.length || 1,
      requiresEqualProgression: false
    }
  });
});

document.getElementById('btnEncCancelToSolo').addEventListener('click', () => {
  triggerHaptic('light');
  sendP2p({ type: 'BATTLE_INVITE_CANCEL' }).catch(() => {});
  resumeIntoSoloBattle();
});

function buildPatchedDuplicateEnemy(origRaw220, saltXor) {
  const copy = new Uint8Array(origRaw220);
  const tmpDv = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const mon = readFullPartyMon(tmpDv, 0);
  if (!mon) return copy;
  mon.pid = ((mon.pid ^ saltXor) >>> 0) || 0x13572468;
  writeFullPartyMon(tmpDv, 0, mon);
  return copy;
}

/**
 * Deterministically builds the interleaved Co-op battle roster (identical on BOTH devices!).
 * Automatically salts any colliding PID (e.g. if two friends cloned the same .sav file)
 * so every single Pokémon has a 100% unique owner in battle AND restores cleanly afterward!
 */
function buildDeterministicMergedRoster(msg) {
  const rosterEntries = Object.entries(msg.roster || {})
    .map(([pid, info]) => ({
      playerId: pid,
      fieldPosition: info.fieldPosition ?? 0,
      name: info.name || pid,
      gender: info.gender === 1 ? 1 : (state.peersMap.get(pid)?.overworld?.gender === 1 ? 1 : 0),
      party: info.party || []
    }))
    .sort((a, b) => a.fieldPosition - b.fieldPosition);

  const merged = []; // { slotIdx, playerId, playerName, origPid, effectivePid, displayName, raw220 }
  const usedPids = new Set();
  const pidToOwner = new Map();
  const pidToName = new Map();
  const saltedToOrigPid = new Map();
  const playerMonPids = new Map(rosterEntries.map(r => [r.playerId, new Set()]));
  const playerMergedSlots = new Map(rosterEntries.map(r => [r.playerId, []]));
  const maxLen = Math.max(0, ...rosterEntries.map(r => r.party.length));

  for (let round = 0; round < maxLen && merged.length < 6; round++) {
    for (const r of rosterEntries) {
      if (merged.length >= 6) break;
      const mon = r.party[round];
      if (!mon?.rawEncryptedBase64) continue;
      const bytes = base64ToBytes(mon.rawEncryptedBase64);
      if (bytes.length < 220) continue;

      let raw220 = bytes.slice(0, 220);
      const mDv = new DataView(raw220.buffer, raw220.byteOffset, 220);
      const origPid = mDv.getUint32(0, true) >>> 0;
      let effectivePid = origPid;
      if (usedPids.has(effectivePid)) {
        // Collision guard (e.g. identical cloned save): deterministically re-key PID on BOTH devices
        let salt = (0x5A3C0001 + merged.length * 0x01010101) >>> 0;
        while (usedPids.has(((origPid ^ salt) >>> 0) || 1)) salt = (salt + 0x9E3779B9) >>> 0;
        effectivePid = ((origPid ^ salt) >>> 0) || 1;
        const parsed = readFullPartyMon(mDv, 0);
        if (parsed) {
          parsed.pid = effectivePid;
          writeFullPartyMon(mDv, 0, parsed);
        }
        saltedToOrigPid.set(effectivePid, origPid);
      }
      usedPids.add(effectivePid);

      const slotIdx = merged.length;
      const displayName = mon.nickname || mon.speciesName || `Pokémon #${slotIdx + 1}`;
      pidToOwner.set(effectivePid, r.playerId);
      pidToName.set(effectivePid, displayName);
      playerMonPids.get(r.playerId).add(effectivePid);
      playerMergedSlots.get(r.playerId).push(slotIdx + 1);

      merged.push({
        slotIdx,
        playerId: r.playerId,
        playerName: r.name,
        origPid,
        effectivePid,
        displayName,
        raw220
      });
    }
  }

  return { rosterEntries, merged, pidToOwner, pidToName, saltedToOrigPid, playerMonPids, playerMergedSlots };
}

function buildPlayerInfoBytes(baseInfo40, playerName, gender, trainerIdU32 = null) {
  const out = new Uint8Array(40);
  if (baseInfo40 && baseInfo40.length >= 40) out.set(baseInfo40.subarray(0, 40));
  const dv = new DataView(out.buffer);
  const cleanName = String(playerName || 'Trainer').replace(/[^\x20-\x7E]/g, '').slice(0, 7) || 'Ally';
  for (let i = 0; i < 8; i++) {
    dv.setUint16(i * 2, i < cleanName.length ? cleanName.charCodeAt(i) : 0xFFFF, true);
  }
  if (trainerIdU32 !== null && trainerIdU32 !== undefined) {
    dv.setUint32(0x10, trainerIdU32 >>> 0, true); // Preserve partner's real OT TID|SID!
  }
  out[0x1D] = gender === 1 ? 1 : 0; // Verified BW2 PlayerInfo gender offset (0=Nate, 1=Rosa)
  return out;
}

function readMonOtTidSid(raw220) {
  if (!raw220 || raw220.length < 220) return null;
  const dv = new DataView(raw220.buffer, raw220.byteOffset, 220);
  const parsed = readFullPartyMon(dv, 0);
  return parsed ? (parsed.uView.getUint32(4, true) >>> 0) : null;
}

function stampInBattleHostOtForObedience(raw220, hostInfo40) {
  if (!raw220 || raw220.length < 220 || !hostInfo40 || hostInfo40.length < 40) return raw220;
  const copy = new Uint8Array(raw220);
  const dv = new DataView(copy.buffer, copy.byteOffset, 220);
  const parsed = readFullPartyMon(dv, 0);
  if (!parsed) return raw220;
  const infoDv = new DataView(hostInfo40.buffer, hostInfo40.byteOffset, 40);
  parsed.uView.setUint32(4, infoDv.getUint32(0x10, true), true); // Host TID|SID
  for (let i = 0; i < 8; i++) parsed.uView.setUint16(96 + i * 2, infoDv.getUint16(i * 2, true), true); // Host OT Name
  writeFullPartyMon(dv, 0, parsed);
  return copy;
}

function injectCoopTeamIntoLiveBattle(msg) {
  if (!state.core || !state.romLoaded) return false;
  const heap = state.core.HEAPU8;
  const dv = new DataView(heap.buffer, heap.byteOffset + state.mainMemPtr, 4 * 1024 * 1024);
  const savePartyOff = locateSavePartyOff(dv);
  const btl = state.pendingEncounter || scanLiveBtlSetup(heap, dv);
  if (savePartyOff === null || !btl || btl.isDemoOrFacility || btl.canCoop === false) return false;

  // 1. Snapshot original SaveBlock party (so teammate Pokémon are 100% stripped after battle & EXP delta is tracked!)
  const origCount = Math.min(6, Math.max(0, dv.getUint32(savePartyOff + 4, true)));
  const origRawSlots = [];
  const ownPids = new Set();
  const preBattleExpByPid = new Map();
  for (let i = 0; i < origCount; i++) {
    const off = savePartyOff + 8 + i * 220;
    const raw = heap.slice(state.mainMemPtr + off, state.mainMemPtr + off + 220);
    const pid = dv.getUint32(off, true) >>> 0;
    origRawSlots.push({ pid, raw });
    ownPids.add(pid);
    const parsed = readFullPartyMon(dv, off);
    if (parsed) preBattleExpByPid.set(pid, parsed.uView.getUint32(8, true));
  }

  // 2. Build deterministic Co-op roster (with PID-collision protection!)
  const built = buildDeterministicMergedRoster(msg);
  if (built.merged.length < 2) return false;

  const isNativeMulti2P = (msg.mode !== 'TRIPLE_3P' && built.rosterEntries.length === 2);
  const teammatePids = new Set();
  const leadNames = [];
  for (const m of built.merged) {
    if (m.playerId !== state.myPlayerId) teammatePids.add(m.effectivePid);
    if (m.slotIdx < built.rosterEntries.length) {
      leadNames.push(`${m.displayName} (${m.playerName})`);
    }
  }

  const pInfo0Ptr = dv.getUint32(btl.btlSetupOff + 0x34, true);
  const pInfo0Off = (pInfo0Ptr >= 0x02200000 && pInfo0Ptr < 0x023F0000) ? (pInfo0Ptr - 0x02000000) : 0x253AB8;
  const origInfo0 = heap.slice(state.mainMemPtr + pInfo0Off, state.mainMemPtr + pInfo0Off + 40);

  if (isNativeMulti2P) {
    // 3A. TRUE NATIVE BW2 2-TRAINER MULTI-BATTLE (multiMode = 5: Client 0 + Client 2 vs Client 1!)
    // Strictly bind p1Entry to Initiator (Client 0) and p2Entry to Receiver (Client 2) even if roster order differs!
    const p1Entry = built.rosterEntries.find(r => r.playerId === msg.initiatorId) || built.rosterEntries[0];
    const p2Entry = built.rosterEntries.find(r => r.playerId !== p1Entry.playerId) || built.rosterEntries[1];
    const p1Mons = built.merged.filter(m => m.playerId === p1Entry.playerId).slice(0, 3);
    const p2Mons = built.merged.filter(m => m.playerId === p2Entry.playerId).slice(0, 3);
    if (!p1Mons.length || !p2Mons.length) return false;

    for (let i = 0; i < p1Mons.length; i++) {
      heap.set(p1Mons[i].raw220, state.mainMemPtr + btl.party0Off + 8 + i * 220);
      heap.set(p1Mons[i].raw220, state.mainMemPtr + savePartyOff + 8 + i * 220);
    }
    dv.setUint32(btl.party0Off + 4, p1Mons.length, true);
    dv.setUint32(savePartyOff + 4, p1Mons.length, true);

    // Scratch area @ 0x02300000: party[2] (0x000..0x53F), playerInfo[0] (0x540), playerInfo[2] (0x580), dummyTrainer (0x600)
    const freeOff = 0x300000;
    dv.setUint32(freeOff + 0, 6, true);
    dv.setUint32(freeOff + 4, p2Mons.length, true);
    for (let i = 0; i < p2Mons.length; i++) {
      heap.set(p2Mons[i].raw220, state.mainMemPtr + freeOff + 8 + i * 220);
    }

    const p1Gender = p1Entry.playerId === state.myPlayerId ? (state.localOverworld?.gender === 1 ? 1 : 0) : p1Entry.gender;
    const p2Gender = p2Entry.playerId === state.myPlayerId ? (state.localOverworld?.gender === 1 ? 1 : 0) : p2Entry.gender;
    const p2TidSid = readMonOtTidSid(p2Mons[0]?.raw220);
    const info0Bytes = new Uint8Array(origInfo0);
    info0Bytes[0x1D] = p1Gender;
    const info2Bytes = buildPlayerInfoBytes(origInfo0, p2Entry.name, p2Gender, p2TidSid);

    heap.set(info0Bytes, state.mainMemPtr + freeOff + 0x540);
    heap.set(info2Bytes, state.mainMemPtr + freeOff + 0x580);
    heap.fill(0, state.mainMemPtr + freeOff + 0x600, state.mainMemPtr + freeOff + 0x640);

    // Ensure enemy side (Client 1) has at least 2 Pokémon for Double Multi-Battle
    const curFoeCount = dv.getUint32(btl.party1Off + 4, true);
    if (curFoeCount === 1) {
      const baseFoe = heap.slice(state.mainMemPtr + btl.party1Off + 8, state.mainMemPtr + btl.party1Off + 228);
      heap.set(buildPatchedDuplicateEnemy(baseFoe, 0x13572468), state.mainMemPtr + btl.party1Off + 228);
      dv.setUint32(btl.party1Off + 4, 2, true);
    }

    dv.setUint32(btl.btlSetupOff + 0x04, 1, true);                      // BTL_STYLE_DOUBLE
    dv.setUint8(btl.btlSetupOff + 0x21, 0);                             // playerClientId = 0 (symmetric OV167 view!)
    dv.setUint8(btl.btlSetupOff + 0x22, 5);                             // BATTLE_MULTI_MODE_WILD_MULTI (Client 0 + 2 vs 1)
    dv.setUint32(btl.btlSetupOff + 0x2C, 0x02000000 + freeOff, true);   // party[2]
    dv.setUint32(btl.btlSetupOff + 0x34, 0x02000000 + freeOff + 0x540, true); // playerInfo[0]
    dv.setUint32(btl.btlSetupOff + 0x3C, 0x02000000 + freeOff + 0x580, true); // playerInfo[2]
    dv.setUint32(btl.btlSetupOff + 0x48, 0x02000000 + freeOff + 0x600, true); // trainers[0] (trainerId=0 -> playerInfo[0])
    dv.setUint32(btl.btlSetupOff + 0x50, 0x02000000 + freeOff + 0x600, true); // trainers[2] (trainerId=0 -> playerInfo[2])
    if (dv.getUint32(btl.btlSetupOff + 0x4C, true) === 0) {
      // Wild battle safety: provide non-null dummy trainer[1] + playerInfo[1]
      dv.setUint32(btl.btlSetupOff + 0x4C, 0x02000000 + freeOff + 0x600, true);
      dv.setUint32(btl.btlSetupOff + 0x38, 0x02000000 + freeOff + 0x540, true);
    }
  } else {
    // 3B. 3-Player Triple Battle Lockstep path — temporarily match Host OT in-battle so teammates' mons ALWAYS obey!
    for (let i = 0; i < built.merged.length; i++) {
      const m = built.merged[i];
      const battleRaw = (m.playerId !== state.myPlayerId)
        ? stampInBattleHostOtForObedience(m.raw220, origInfo0)
        : m.raw220;
      heap.set(battleRaw, state.mainMemPtr + btl.party0Off + 8 + i * 220);
      heap.set(battleRaw, state.mainMemPtr + savePartyOff + 8 + i * 220);
    }
    dv.setUint32(btl.party0Off + 4, built.merged.length, true);
    dv.setUint32(savePartyOff + 4, built.merged.length, true);

    const targetStyle = msg.mode === 'TRIPLE_3P' ? 2 : 1;
    const neededFoes = targetStyle === 2 ? 3 : 2;
    const curFoeCount = dv.getUint32(btl.party1Off + 4, true);
    if (curFoeCount >= 1 && curFoeCount < neededFoes) {
      const baseFoe = heap.slice(state.mainMemPtr + btl.party1Off + 8, state.mainMemPtr + btl.party1Off + 8 + 220);
      for (let f = curFoeCount; f < neededFoes; f++) {
        const extraFoe = buildPatchedDuplicateEnemy(baseFoe, (0x13572468 * (f + 1)) >>> 0);
        heap.set(extraFoe, state.mainMemPtr + btl.party1Off + 8 + f * 220);
      }
      dv.setUint32(btl.party1Off + 4, neededFoes, true);
    }
    dv.setUint32(btl.btlSetupOff + 0x04, targetStyle, true);
  }

  state.coopBattleBackup = {
    battleId: msg.battleId,
    nativeMulti: isNativeMulti2P,
    savePartyOff,
    origRawSlots,
    ownPids,
    preBattleExpByPid,
    teammatePids,
    saltedToOrigPid: built.saltedToOrigPid
  };

  document.getElementById('coopBattleLiveText').textContent =
    `🤝 Co-op ${isNativeMulti2P ? '2P Multi' : '3P Triple'} · ${leadNames.join(' + ')}`;
  coopBattleLiveBar.classList.remove('hidden');
  return true;
}

function unsaltRawMonIfNeeded(raw220, effectivePid, saltedToOrigPid) {
  const origPid = saltedToOrigPid?.get(effectivePid);
  if (origPid === undefined || origPid === effectivePid) return { pid: effectivePid, raw: raw220 };
  const copy = new Uint8Array(raw220);
  const dv = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const parsed = readFullPartyMon(dv, 0);
  if (parsed) {
    parsed.pid = origPid;
    writeFullPartyMon(dv, 0, parsed);
  }
  return { pid: origPid, raw: copy };
}

function restorePartyAfterCoopBattle() {
  const bk = state.coopBattleBackup;
  if (!bk || !state.core) return;
  state.coopBattleBackup = null;
  coopBattleLiveBar.classList.add('hidden');

  const heap = state.core.HEAPU8;
  const dv = new DataView(heap.buffer, heap.byteOffset + state.mainMemPtr, 4 * 1024 * 1024);
  const postCount = Math.min(6, Math.max(0, dv.getUint32(bk.savePartyOff + 4, true)));
  const updatedByPid = new Map();
  const newlyCaught = [];
  let maxExpGained = 0;

  for (let i = 0; i < postCount; i++) {
    const off = bk.savePartyOff + 8 + i * 220;
    const effPid = dv.getUint32(off, true) >>> 0;
    const raw = heap.slice(state.mainMemPtr + off, state.mainMemPtr + off + 220);
    if (bk.teammatePids.has(effPid)) continue; // Strip teammate's Pokémon!
    const restoredMon = unsaltRawMonIfNeeded(raw, effPid, bk.saltedToOrigPid);
    if (bk.ownPids.has(restoredMon.pid)) {
      updatedByPid.set(restoredMon.pid, restoredMon.raw); // Preserve real post-battle HP/PP/EXP/Level/Status!
      if (bk.preBattleExpByPid && bk.preBattleExpByPid.has(restoredMon.pid)) {
        const parsedPost = readFullPartyMon(dv, off);
        if (parsedPost) {
          const delta = parsedPost.uView.getUint32(8, true) - bk.preBattleExpByPid.get(restoredMon.pid);
          if (delta > maxExpGained) maxExpGained = delta;
        }
      }
    } else if (restoredMon.pid !== 0) {
      newlyCaught.push(restoredMon.raw); // Keep any Wild Pokémon you caught!
    }
  }

  // Rebuild pure independent party: your original Pokémon (updated from battle or bench) + newly caught Wild Pokémon!
  const restored = [];
  let participatedAlive = 0;
  let participatedTotal = 0;
  for (const orig of bk.origRawSlots) {
    const upd = updatedByPid.get(orig.pid);
    if (upd) {
      participatedTotal++;
      const uDv = new DataView(upd.buffer, upd.byteOffset, 220);
      const pm = readFullPartyMon(uDv, 0);
      if (pm && pm.sView.getUint16(6, true) > 0) participatedAlive++;
    }
    restored.push(upd || orig.raw);
  }
  const battleOutcome = (participatedTotal > 0 && participatedAlive === 0 && maxExpGained === 0) ? 'LOSS' : 'WIN';
  for (const caught of newlyCaught) {
    if (restored.length < 6) restored.push(caught);
  }

  const zeroMon = new Uint8Array(220);
  for (let i = 0; i < 6; i++) {
    const dst = state.mainMemPtr + bk.savePartyOff + 8 + i * 220;
    heap.set(i < restored.length ? restored[i] : zeroMon, dst);
  }
  dv.setUint32(bk.savePartyOff + 4, restored.length, true);

  state.inCoopLockstep = false;
  const finishedBattleId = bk.battleId;
  state.activeBattle = null;
  pollBw2Ram(true);
  noteGameSaveChanges(performance.now());
  if (finishedBattleId) {
    sendP2p({ type: 'BATTLE_CLIENT_FINISH', battleId: finishedBattleId, outcome: battleOutcome, expGained: battleOutcome === 'LOSS' ? 0 : maxExpGained }).catch(() => {});
  }
}

// ================= TRUE 2-TRAINER NATIVE MULTI-BATTLE (v2.6.0) + 3P TRIPLE LOCKSTEP =================
const LOCKSTEP_SLICE_FRAMES = 4;   // 4 DS frames per slice (3P Triple fallback)
const LOCKSTEP_LEAD_SLICES = 2;
const SNAPSHOT_CHUNK_BYTES = 65536; // 64 KB binary chunks (~87 KB base64 JSON line)
const BTL_CLIENT_TAG = [0x62, 0x74, 0x6C, 0x5F, 0x63, 0x6C, 0x69, 0x65, 0x6E, 0x74, 0x2E, 0x63, 0x00]; // "btl_client.c\0"
const BTL_POKEPARAM_TAG = [0x62, 0x74, 0x6C, 0x5F, 0x70, 0x6F, 0x6B, 0x65, 0x70, 0x61, 0x72, 0x61, 0x6D, 0x2E, 0x63, 0x00]; // "btl_pokeparam.c\0"

// Verified identical Overlay 167 addresses across Boundless Black 2 v1.0.8 & v1.0.9!
const OV167_BASE           = 0x1998C0;
const PLAYER_SELECT_ACTION = 0x021B23B9;
const PLAYER_SELECT_FAINT  = 0x021B5FA5;
const PLAYER_SELECT_CHANGE = 0x021B5FB1;
const AI_SELECT_ACTION     = 0x021B59AD;
const AI_SELECT_CHANGE     = 0x021B5FBD;
const WAIT_STUB_PTR        = 0x0219A01F; // Native executable MOVS r0,#0; BX lr inside OV167
const BTL_CALC_RAND        = 0x1DD84C;   // g_BattleCalculationWork.rand (MATHRandContext32)

async function compressStateBytes(rawU8) {
  if (typeof CompressionStream === 'undefined') {
    return { bytes: rawU8, compressed: false };
  }
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    writer.write(rawU8);
    writer.close();
    const ab = await new Response(cs.readable).arrayBuffer();
    return { bytes: new Uint8Array(ab), compressed: true };
  } catch {
    return { bytes: rawU8, compressed: false };
  }
}

async function decompressStateBytes(dataU8, compressed) {
  if (!compressed) return dataU8;
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(dataU8);
  writer.close();
  const ab = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(ab);
}

function createLockstepContext(msg, isInitiator) {
  const built = buildDeterministicMergedRoster(msg);
  const rosterEntries = built.rosterEntries;

  const participants = rosterEntries.map(r => r.playerId);
  const playerNames = new Map(rosterEntries.map(r => [r.playerId, r.name]));
  const playerGenders = new Map(rosterEntries.map(r => [
    r.playerId,
    r.playerId === state.myPlayerId ? (state.localOverworld?.gender === 1 ? 1 : 0) : r.gender
  ]));
  const slotLeadNames = new Map();
  for (const r of rosterEntries) {
    slotLeadNames.set(r.fieldPosition, r.party[0]?.nickname || r.party[0]?.speciesName || 'Pokémon');
  }

  const isNativeMulti = (msg.mode !== 'TRIPLE_3P' && rosterEntries.length === 2);
  const myClientId = isInitiator ? 0 : 2;
  const remClientId = isInitiator ? 2 : 0;
  const partnerEntry = rosterEntries.find(r => r.playerId !== state.myPlayerId);

  return {
    battleId: msg.battleId,
    initiatorId: msg.initiatorId || participants[0],
    isInitiator,
    nativeMulti: isNativeMulti,
    myClientId,
    remClientId,
    partnerName: partnerEntry?.name || 'Đồng đội',
    rngSeed: (Number(msg.rngSeed) || 0x20260606) >>> 0,
    mode: msg.mode || 'DOUBLE_2P',
    participants,
    playerNames,
    playerGenders,
    playerMonPids: built.playerMonPids,
    playerMergedSlots: built.playerMergedSlots,
    pidToOwner: built.pidToOwner,
    pidToName: built.pidToName,
    saltedToOrigPid: built.saltedToOrigPid,
    slotLeadNames,
    running: false,
    // Native 2-Trainer Multi-Battle state (0-lag 60 FPS private menus + 4-byte action sync!)
    ov167Patched: false,
    jitRestored: false,
    pendingFinalExpGained: 0,
    pendingFinalOutcome: null,
    clients: new Map(), // clientId (0|1|2) -> RAM base offset
    outSeq: { 0: 0, 1: 0, 2: 0 },
    inSeq: { 0: 0, 1: 0, 2: 0 },
    inbox: { 0: new Map(), 1: new Map(), 2: new Map() },
    prevSeq: { 0: 0, 1: 0, 2: 0 },
    prevFn: { 0: 0, 1: 0, 2: 0 },
    remWaitingKind: null,
    aiWaitingKind: null,
    turnRngCount: 0,
    waitPartnerSinceMs: 0,
    latestOwnBattleMons: new Map(), // origPid -> Uint8Array(220) live snapshot during battle
    // 3P Triple Lockstep fallback state
    execSlice: 0,
    execSub: 0,
    nextSendSlice: 0,
    slices: new Map(), // sliceId -> Map<playerId, Array<[k,t,x,y]>>
    latchedKeys: 0,
    latchedTouch: 0,
    latchedTx: 0,
    latchedTy: 0,
    btlClientBase: -1,
    pokeParamBases: [],
    sawFirstMenu: false,
    introTick: 0,
    p1BackSeenFrame: -1,
    introCleared: false,
    // Deterministic handoff release guard (identical on all machines -> zero cross-turn input bleed!)
    handoffGuardFrames: 0,
    prevTurnSelecting: false,
    prevExecOwner: null,
    prevExecSlot: -1,
    lastProgressMs: 0,
    lastBannerKey: '',
    lastOwnerPid: null,
    lastTurnSelecting: false,
    // Guest-only snapshot to restore Guest back to their own world with updated EXP/HP/PP/Level!
    guestPreBattleState: null,
    guestSavePartyOff: null,
    guestOrigSlots: null,
    guestOwnPids: null,
    recvMeta: null,
    recvChunks: null,
    recvCount: 0
  };
}

function storeLockstepSlice(ls, playerId, sliceId, frames) {
  if (!ls || sliceId < ls.execSlice - 1) return;
  let map = ls.slices.get(sliceId);
  if (!map) {
    map = new Map();
    ls.slices.set(sliceId, map);
  }
  map.set(playerId, frames);
}

function scanBtlClientBase(heap) {
  const ramStart = state.mainMemPtr;
  for (let off = 0x240000; off < 0x3C0000; off++) {
    if (heap[ramStart + off] !== 0x62) continue;
    let match = true;
    for (let k = 1; k < BTL_CLIENT_TAG.length; k++) {
      if (heap[ramStart + off + k] !== BTL_CLIENT_TAG[k]) { match = false; break; }
    }
    if (match) return off + 0x18;
  }
  return -1;
}

function scanBtlPokeParamBases(heap, dv) {
  const ramStart = state.mainMemPtr;
  const found = [];
  for (let off = 0x240000; off < 0x3D0000; off++) {
    if (heap[ramStart + off] !== 0x62) continue;
    let match = true;
    for (let k = 1; k < BTL_POKEPARAM_TAG.length; k++) {
      if (heap[ramStart + off + k] !== BTL_POKEPARAM_TAG[k]) { match = false; break; }
    }
    if (!match) continue;
    const base = off + 0x18;
    if (base + 0x18 >= 4 * 1024 * 1024) continue;
    const monPtr = dv.getUint32(base, true);
    if (monPtr >= 0x02200000 && monPtr < 0x023F0000) {
      found.push(base);
    }
  }
  return found;
}

function readLiveSlotInfo(dv, ppBase) {
  if (ppBase === undefined || ppBase < 0 || ppBase + 0x14 >= 4 * 1024 * 1024) return null;
  const monPtr = dv.getUint32(ppBase, true);
  if (monPtr < 0x02200000 || monPtr >= 0x023F0000) return null;
  const pid = dv.getUint32(monPtr - 0x02000000, true) >>> 0;
  const species = dv.getUint16(ppBase + 0x0C, true);
  const maxHp = dv.getUint16(ppBase + 0x0E, true); // BW2 btl_pokeparam.c: +0x0E = maxHp
  const hp = dv.getUint16(ppBase + 0x10, true);    // BW2 btl_pokeparam.c: +0x10 = currentHp
  return { pid, species, hp, maxHp };
}

/**
 * Reads the LIVE Pokémon standing in active battlefield slot `slotIdx` (0, 1, or 2)
 * via BW2's own `btl_client + 0x120` active-slot `btl_pokeparam*` table.
 * Always reflects mid-battle switch-ins, Volt Switch / U-turn, Roar, and fainted replacements!
 */
function readActiveSlotInfo(dv, btlClientBase, slotIdx, fallbackBases = null) {
  if (btlClientBase >= 0 && btlClientBase + 0x124 < 4 * 1024 * 1024) {
    const tablePtr = dv.getUint32(btlClientBase + 0x120, true);
    if (tablePtr >= 0x02200000 && tablePtr < 0x023F0000) {
      const ppPtr = dv.getUint32((tablePtr - 0x02000000) + slotIdx * 4, true);
      if (ppPtr >= 0x02200000 && ppPtr < 0x023F0000) {
        const info = readLiveSlotInfo(dv, ppPtr - 0x02000000);
        if (info) return info;
      }
    }
  }
  return fallbackBases ? readLiveSlotInfo(dv, fallbackBases[slotIdx]) : null;
}

function hasAliveMonForPlayer(dv, savePartyOff, pidSet, excludeActivePids = null) {
  if (savePartyOff === null || !pidSet || pidSet.size === 0) return true;
  const cnt = Math.min(6, dv.getUint32(savePartyOff + 4, true));
  for (let s = 0; s < cnt; s++) {
    const off = savePartyOff + 8 + s * 220;
    const pid = dv.getUint32(off, true) >>> 0;
    if (!pidSet.has(pid)) continue;
    if (excludeActivePids && excludeActivePids.has(pid)) continue;
    const mon = readFullPartyMon(dv, off);
    if (mon && mon.sView.getUint16(6, true) > 0) return true;
  }
  return false;
}

/**
 * Deterministically determines WHICH participant controls DS input on the current frame,
 * evaluated identically on ALL devices from bit-identical BW2 Battle RAM
 * (`btl_client.c[0]` + live `btl_pokeparam.c[0..numActive-1]`).
 *
 * Verified BW2 Invariants across Turn 1, Turn 2, Turn 3...N, Cancel(B), & Fainted Switch-in:
 * - `ui188 === 0` => btl_client is actively waiting for human input (NEVER gate on ui144===1, which becomes 36 on Turn 2+!).
 * - `ui188 === 0 && ui140 === 1 && curSlot < numActive` => Command/Move/Target/Bag/Party selection for live active slot `curSlot`.
 * - `ui188 === 0 && ls.sawFirstMenu && curSlot >= numActive` => Fainted forced replacement switch-in screen.
 */
function getDeterministicBattleInputOwner(heap, dv, ls) {
  if (ls.btlClientBase < 0) {
    ls.btlClientBase = scanBtlClientBase(heap);
  }
  const base = ls.btlClientBase;
  if (base < 0 || base + 0x190 >= 4 * 1024 * 1024) {
    return { selecting: false, slot: -1, ownerPid: ls.initiatorId, monName: '', isSwitchIn: false };
  }

  const numActive = dv.getUint8(base + 0x124);
  const curSlot = dv.getUint8(base + 0x125);
  const uiSlot = dv.getUint8(base + 0x126); // 0..numActive-1 when Fight menu is open for curSlot; 0xFF during mid-battle story speech!
  const ui140 = dv.getUint8(base + 0x140);
  const ui144 = dv.getUint8(base + 0x144);
  const ui188 = dv.getUint8(base + 0x188);

  if (ls.pokeParamBases.length < numActive && numActive >= 1 && numActive <= 3) {
    ls.pokeParamBases = scanBtlPokeParamBases(heap, dv);
  }

  // CASE 1: Normal command / move / target / bag / switch selection (Turn 1, Turn 2, Turn 3... AND post-switch-in turns!)
  // Verified live BW2 btl_client.c invariants:
  // - Do NOT gate on ui140===1 or ui144===1 (those hold last server-packet actor/move byte: 12/13/36/150 on Turn 2+!).
  // - ui188 === 0 on normal turns AND ui188 === 2 right after a fainted switch-in (ui188 === 1 during animations!).
  // - Requiring `uiSlot === curSlot` guarantees mid-battle Rival/Gym story speech (`uiSlot === 0xFF`) never false-triggers!
  const pastIntro = ls.sawFirstMenu || ui140 !== 0 || ui144 !== 0;
  if (pastIntro && ui188 !== 1 && numActive >= 1 && numActive <= 3 && curSlot < numActive && uiSlot === curSlot) {
    ls.sawFirstMenu = true;
    const liveSlot = readActiveSlotInfo(dv, base, curSlot, ls.pokeParamBases);
    let ownerPid = (liveSlot && ls.pidToOwner.get(liveSlot.pid))
      || ls.participants[curSlot % ls.participants.length]
      || ls.initiatorId;
    const monName = (liveSlot && ls.pidToName.get(liveSlot.pid))
      || ls.slotLeadNames.get(curSlot)
      || `Ô #${curSlot + 1}`;

    // Fallback if owner has 0 living Pokémon remaining so battle never softlocks
    const saveOff = locateSavePartyOff(dv);
    if (!hasAliveMonForPlayer(dv, saveOff, ls.playerMonPids.get(ownerPid))) {
      for (const pid of ls.participants) {
        if (hasAliveMonForPlayer(dv, saveOff, ls.playerMonPids.get(pid))) {
          ownerPid = pid;
          break;
        }
      }
    }
    return { selecting: true, slot: curSlot, ownerPid, monName, isSwitchIn: false };
  }

  // CASE 2: Fainted forced replacement switch-in ("Battle using which Pokémon?").
  // Verified on live BW2 RAM: the Party Switch-In sub-app runs with ui188 === 1 (NOT 0!) and curSlot >= numActive,
  // while the fainted active slot (read via btl_client+0x120 active pointer table) has currentHp (+0x10) === 0
  // AND at least one alive bench mon exists. Automatically clears the instant the replacement enters the active slot!
  if (ls.sawFirstMenu && numActive >= 1 && numActive <= 3 && curSlot >= numActive) {
    const saveOff = locateSavePartyOff(dv);
    const activeAlivePids = new Set();
    let faintedSlot = -1;
    let faintOwner = null;
    let faintMonName = '';

    for (let s = 0; s < numActive; s++) {
      const info = readActiveSlotInfo(dv, base, s, ls.pokeParamBases);
      if (!info) continue;
      if (info.hp > 0) {
        activeAlivePids.add(info.pid);
      } else if (faintedSlot < 0) {
        faintedSlot = s;
        faintOwner = ls.pidToOwner.get(info.pid) || ls.participants[s % ls.participants.length];
        faintMonName = ls.pidToName.get(info.pid) || `Ô #${s + 1}`;
      }
    }

    // Fallback check against SaveParty front slots if pokeparam wasn't ready
    if (faintedSlot < 0 && saveOff !== null) {
      for (let s = 0; s < Math.min(numActive, ls.participants.length); s++) {
        const m = readFullPartyMon(dv, saveOff + 8 + s * 220);
        if (m && m.sView.getUint16(6, true) === 0) {
          faintedSlot = s;
          faintOwner = ls.pidToOwner.get(m.pid >>> 0) || ls.participants[s];
          faintMonName = ls.pidToName.get(m.pid >>> 0) || `Ô #${s + 1}`;
          break;
        }
      }
    }

    if (faintOwner) {
      let chosenOwner = null;
      if (hasAliveMonForPlayer(dv, saveOff, ls.playerMonPids.get(faintOwner), activeAlivePids)) {
        chosenOwner = faintOwner;
      } else {
        for (const pid of ls.participants) {
          if (hasAliveMonForPlayer(dv, saveOff, ls.playerMonPids.get(pid), activeAlivePids)) {
            chosenOwner = pid;
            break;
          }
        }
      }
      // Only enter forced switch-in mode if a living bench Pokémon actually exists to replace the fainted slot!
      if (chosenOwner) {
        return { selecting: true, slot: faintedSlot, ownerPid: chosenOwner, monName: faintMonName, isSwitchIn: true };
      }
    }
  }

  // CASE 3: Battle intro / turn execution / HP drain / faint text boxes (ONLY Initiator A advances dialogue!)
  return { selecting: false, slot: -1, ownerPid: ls.initiatorId, monName: '', isSwitchIn: false };
}

function updateCoopTurnBanner(turnInfo, ls) {
  const isMyTurn = turnInfo.selecting && turnInfo.ownerPid === state.myPlayerId;
  const isPeerTurn = turnInfo.selecting && turnInfo.ownerPid !== state.myPlayerId;
  const key = `${turnInfo.selecting ? 1 : 0}:${turnInfo.slot}:${turnInfo.ownerPid}:${turnInfo.isSwitchIn ? 1 : 0}:${turnInfo.monName || ''}`;
  if (key === ls.lastBannerKey) return;
  ls.lastBannerKey = key;

  coopBattleLiveBar.classList.remove('my-turn', 'peer-turn');
  const txtEl = document.getElementById('coopBattleLiveText');
  const monLabel = turnInfo.monName || ls.slotLeadNames.get(turnInfo.slot) || `Ô #${turnInfo.slot + 1}`;
  const mySlots = ls.playerMergedSlots?.get(state.myPlayerId) || [];
  const mySlotsTag = mySlots.length ? ` (#${mySlots.join(',#')})` : '';

  if (isMyTurn) {
    coopBattleLiveBar.classList.add('my-turn');
    txtEl.textContent = turnInfo.isSwitchIn
      ? `🔄 Đổi thay ${monLabel}${mySlotsTag}`
      : `⚔️ Lượt bạn · ${monLabel}${mySlotsTag}`;
    if (ls.lastOwnerPid !== state.myPlayerId || !ls.lastTurnSelecting) triggerHaptic('medium');
  } else if (isPeerTurn) {
    coopBattleLiveBar.classList.add('peer-turn');
    const peerName = ls.playerNames.get(turnInfo.ownerPid) || 'Đồng đội';
    txtEl.textContent = turnInfo.isSwitchIn
      ? `⏳ ${peerName} đổi ${monLabel}`
      : `⏳ Chờ ${peerName} · ${monLabel}`;
  } else {
    txtEl.textContent = ls.sawFirstMenu
      ? '⚔️ Đang giao đấu...'
      : '🔴⚪ Tung Poké Ball...';
  }
  ls.lastOwnerPid = turnInfo.ownerPid;
  ls.lastTurnSelecting = turnInfo.selecting;
}

function scanAllNativeMultiClients(heap, dv) {
  const ramStart = state.mainMemPtr;
  const map = new Map();
  for (let off = 0x240000; off < 0x360000; off++) {
    if (heap[ramStart + off] !== 0x62) continue;
    let match = true;
    for (let k = 1; k < BTL_CLIENT_TAG.length; k++) {
      if (heap[ramStart + off + k] !== BTL_CLIENT_TAG[k]) { match = false; break; }
    }
    if (!match) continue;
    const base = off + 0x18;
    if (base + 0x1B8 < 4 * 1024 * 1024 && dv.getUint8(base + 0x124) > 0) {
      map.set(dv.getUint8(base + 0x1AE), base);
    }
    off += 16;
  }
  return map;
}

function stampNativeMultiBattleRng(dv, rngSeed, stepNum) {
  const lo = (Math.imul((rngSeed ^ stepNum) >>> 0, 0x9E3779B9) ^ 0xCAFEBABE) >>> 0;
  const hi = (Math.imul((rngSeed + stepNum * 17) >>> 0, 0x85EBCA6B) ^ 0x12345678) >>> 0;
  dv.setUint32(BTL_CALC_RAND + 0, lo, true);
  dv.setUint32(BTL_CALC_RAND + 4, hi, true);
  dv.setUint32(BTL_CALC_RAND + 8, 0x6C078965, true);
  dv.setUint32(BTL_CALC_RAND + 12, 0x5D588B65, true);
  dv.setUint32(BTL_CALC_RAND + 16, 0x00269EC3, true);
  dv.setUint32(BTL_CALC_RAND + 20, 0x00000000, true);
}

function injectNativeMultiClient(dv, clientBase, pkt) {
  const words = Array.isArray(pkt.words) ? pkt.words : [];
  for (let i = 0; i < words.length && i < 3; i++) {
    dv.setUint32(clientBase + 0x12C + i * 4, words[i] >>> 0, true);
  }
  dv.setUint32(clientBase + 0xE0, 0x02000000 + clientBase + 0x12C, true);
  dv.setUint32(clientBase + 0xE4, Math.max(4, Math.min(12, pkt.sz || 4)), true);
  dv.setUint8(clientBase + 0x1B0, 2); // CLIENT_MAIN_SEQUENCE_RETURN
}

function snapshotOwnNativeMultiParty(heap, dv, ls) {
  const myB = ls.clients.get(ls.myClientId);
  if (myB === undefined) return;
  const partyPtr = dv.getUint32(myB + 0x120, true);
  if (partyPtr < 0x02200000 || partyPtr >= 0x023F0000) return;
  const pOff = partyPtr - 0x02000000;
  const cnt = Math.min(6, dv.getUint8(pOff + 24));
  if (!ls.lastSnapKeyBySlot) ls.lastSnapKeyBySlot = new Array(6).fill('');
  for (let i = 0; i < cnt; i++) {
    const btlMonPtr = dv.getUint32(pOff + i * 4, true);
    if (btlMonPtr < 0x02200000 || btlMonPtr >= 0x023F0000) continue;
    const btlMonOff = btlMonPtr - 0x02000000;
    const srcMonPtr = dv.getUint32(btlMonOff + 0x00, true);
    if (srcMonPtr < 0x02200000 || srcMonPtr >= 0x023F0000) continue;
    const srcOff = srcMonPtr - 0x02000000;
    const effPid = dv.getUint32(srcOff, true) >>> 0;
    if (effPid === 0) continue;
    const liveHp = dv.getUint16(btlMonOff + 0x10, true);
    const liveMaxHp = dv.getUint16(btlMonOff + 0x0E, true);
    const srcChk = dv.getUint16(srcOff + 6, true);
    const slotKey = `${effPid}:${liveHp}:${liveMaxHp}:${srcChk}`;
    if (ls.lastSnapKeyBySlot[i] === slotKey) continue; // Zero GC when mon HP/EXP/PP didn't change!
    ls.lastSnapKeyBySlot[i] = slotKey;
    const raw = heap.slice(state.mainMemPtr + srcOff, state.mainMemPtr + srcOff + 220);
    // Sync current battle HP into raw 220-byte PokemonParam so mid-battle & end-of-battle HP always match!
    const tmpDv = new DataView(raw.buffer, raw.byteOffset, 220);
    const parsed = readFullPartyMon(tmpDv, 0);
    if (parsed && liveMaxHp > 0 && liveHp <= liveMaxHp) {
      if (parsed.sView.getUint16(6, true) !== liveHp) {
        parsed.sView.setUint16(6, liveHp, true);
        writeFullPartyMon(tmpDv, 0, parsed);
      }
      const restored = unsaltRawMonIfNeeded(raw, effPid, ls.saltedToOrigPid);
      ls.latestOwnBattleMons.set(restored.pid, restored.raw);
    }
  }
}

function updateNativeMultiBanner(ls, modeKey, nowMs) {
  let text = '⚔️ Đang giao đấu!';
  let cls = '';
  if (modeKey === 'INTRO') {
    text = '🔴⚪ Cả 2 Trainer cùng tung Poké Ball!';
  } else if (modeKey === 'MY_MOVE') {
    text = '⚔️ Lượt bạn — chọn chiêu!';
    cls = 'my-turn';
  } else if (modeKey === 'MY_SWITCH') {
    text = '🔄 Chọn Pokémon thay thế!';
    cls = 'my-turn';
  } else if (modeKey === 'SPECTATE_PARTNER') {
    text = `👀 Xem ${ls.partnerName} tiếp tục chiến đấu...`;
    cls = 'peer-turn';
  } else if (modeKey === 'WAIT_PARTNER') {
    const waited = ls.waitPartnerSinceMs ? (nowMs - ls.waitPartnerSinceMs) : 0;
    text = waited > 15000
      ? `📶 Chờ ${ls.partnerName}... (bấm × để thoát)`
      : `⏳ Chờ ${ls.partnerName} chọn chiêu...`;
    cls = 'peer-turn';
  }
  const fullKey = `${modeKey}:${cls}:${text}`;
  if (fullKey === ls.lastBannerKey) return;
  ls.lastBannerKey = fullKey;
  coopBattleLiveBar.classList.remove('my-turn', 'peer-turn');
  if (cls) coopBattleLiveBar.classList.add(cls);
  document.getElementById('coopBattleLiveText').textContent = text;
  if (cls === 'my-turn') triggerHaptic('medium');
}

function hasAliveInNativeClient(dv, clientBase) {
  if (clientBase === undefined) return true;
  const partyPtr = dv.getUint32(clientBase + 0x120, true);
  if (partyPtr < 0x02200000 || partyPtr >= 0x023F0000) return true;
  const pOff = partyPtr - 0x02000000;
  const cnt = Math.min(6, dv.getUint8(pOff + 24));
  for (let i = 0; i < cnt; i++) {
    const ppPtr = dv.getUint32(pOff + i * 4, true);
    if (ppPtr < 0x02200000 || ppPtr >= 0x023F0000) continue;
    if (dv.getUint16(ppPtr - 0x02000000 + 0x10, true) > 0) return true;
  }
  return cnt === 0;
}

function tickNativeMultiBattleFrame(combinedKeys, touchBit, tx, ty, nowMs) {
  const ls = state.lockstep;
  if (!ls || !ls.running || !state.core) return;

  // Run native 60 FPS DS frame directly with THIS player's own controls (100% private bottom screen!)
  // Pace 3D software rasterization to 30Hz ONLY if iOS reports serious heat or frame time exceeds 15.2ms (full 60Hz logic & audio preserved!)
  const needsThermalPace = iosThermalLevel >= 2 || emaFrameMs > 15.2;
  const doRender = (!needsThermalPace || (frameCounter & 1) === 0) ? 1 : 0;
  const fStart = performance.now();
  state.core._runFrame(doRender, combinedKeys, touchBit, tx, ty);
  drainSpuIntoRingBuffer(1, false);

  const heap = syncCachedHeapViews();
  const dv = cachedRamDv;
  if (doRender && cachedTopRgba && cachedBotRgba) {
    display.renderDualFrame(cachedTopRgba, cachedBotRgba);
    emaFrameMs = emaFrameMs * 0.90 + (performance.now() - fStart) * 0.10;
  } else {
    emaFrameMs *= 0.94;
  }
  if (!heap || !dv) return;

  // 1. Patch Overlay 167 the instant BW2 loads it into RAM (identical offsets on v1.0.8 & v1.0.9!)
  if (!ls.ov167Patched &&
      dv.getUint16(OV167_BASE + 0x9AA, true) === 0xD005 &&
      dv.getUint16(OV167_BASE + 0xE9E, true) === 0x2D00) {
    dv.setUint16(OV167_BASE + 0xDE0, 0xE024, true); // SetupClientTrainer/Player loop for both ally Trainers!
    if (ls.myClientId === 2) {
      dv.setUint16(OV167_BASE + 0x9AA, 0x46C0, true); // CreateViewCore: NOP BEQ
      dv.setUint16(OV167_BASE + 0x9AE, 0x2002, true); // CreateViewCore: MOVS r0, #2 -> ViewCore binds to Client 2!
      dv.setUint16(OV167_BASE + 0xE9E, 0x2D02, true); // SetupAloneMulti: CMP r5, #2 -> Client 2 = PLAYER, Client 0 = AI!
    }
    ls.ov167Patched = true;
  }

  // Check if real 3D DS battle exited cleanly back to Overworld!
  if (ls.clients.size === 3 && dv.getUint16(OV167_BASE + 0xDE0, true) !== 0xE024) {
    state.wasInBattleOverlay = false;
    finishCoopLockstepBattle(ls.pendingFinalExpGained || 0, ls.pendingFinalOutcome || null);
    return;
  }
  if (checkBattleOverlayEdge()) return;

  // 2. Discover the 3 native BattleClients (Client 0 = Initiator, Client 1 = Enemy AI, Client 2 = Receiver)
  if (ls.clients.size < 3) {
    if (ls.ov167Patched) {
      const found = scanAllNativeMultiClients(heap, dv);
      if (found.size >= 3) {
        ls.clients = found;
        // Now that OV167 setup patches have executed once, restore WASM JIT so battle runs much cooler on iPhone!
        if (!ls.jitRestored) {
          ls.jitRestored = true;
          setDeterministicBattleCpu(false);
        }
      }
    }
    updateNativeMultiBanner(ls, 'INTRO', nowMs);
    frameCounter++;
    return;
  }

  // Periodically snapshot Receiver's live BattleMons at 2Hz (zero-GC when unchanged!)
  if (!ls.isInitiator && (frameCounter % 30) === 0) {
    snapshotOwnNativeMultiParty(heap, dv, ls);
  }

  // 3. Intercept remote human client (and on Receiver, intercept Enemy AI Client 1)
  const remB = ls.clients.get(ls.remClientId);
  const remSeq = dv.getUint8(remB + 0x1B0);
  const remFn = dv.getUint32(remB + 0xD0, true);
  if (remSeq === 1 && (remFn === AI_SELECT_ACTION || remFn === AI_SELECT_CHANGE)) {
    ls.remWaitingKind = (remFn === AI_SELECT_ACTION) ? 'ACTION' : 'CHANGE';
    dv.setUint32(remB + 0xD0, WAIT_STUB_PTR, true);
  }

  const aiB = ls.clients.get(1);
  const aiSeq = dv.getUint8(aiB + 0x1B0);
  const aiFn = dv.getUint32(aiB + 0xD0, true);
  if (!ls.isInitiator) {
    if (aiSeq === 1 && (aiFn === AI_SELECT_ACTION || aiFn === AI_SELECT_CHANGE)) {
      ls.aiWaitingKind = (aiFn === AI_SELECT_ACTION) ? 'ACTION' : 'CHANGE';
      dv.setUint32(aiB + 0xD0, WAIT_STUB_PTR, true);
    }
  } else {
    // Initiator captures authoritative Enemy AI Client 1 decision on STRICT 1 -> 2 transition!
    if (aiSeq === 2 && ls.prevSeq[1] === 1 && (ls.prevFn[1] === AI_SELECT_ACTION || ls.prevFn[1] === AI_SELECT_CHANGE)) {
      const sz = Math.max(4, Math.min(12, dv.getUint32(aiB + 0xE4, true)));
      const ptr = dv.getUint32(aiB + 0xE0, true) - 0x02000000;
      const words = [];
      for (let i = 0; i < sz; i += 4) words.push(dv.getUint32(ptr + i, true) >>> 0);
      const cmdSeq = ++ls.outSeq[1];
      const kind = (ls.prevFn[1] === AI_SELECT_ACTION) ? 'ACTION' : 'CHANGE';
      sendP2p({ type: 'BATTLE_CLIENT_ACTION', battleId: ls.battleId, clientId: 1, cmdSeq, kind, sz, words }).catch(() => {});
    }
  }

  // 4. Detect when MY local human client finishes PLAYER_SELECT_ACTION / FAINT / CHANGE (STRICT 1 -> 2!)
  const myB = ls.clients.get(ls.myClientId);
  const mySeq = dv.getUint8(myB + 0x1B0);
  const myFn = dv.getUint32(myB + 0xD0, true);
  const myPrevWasInteractive =
    ls.prevFn[ls.myClientId] === PLAYER_SELECT_ACTION ||
    ls.prevFn[ls.myClientId] === PLAYER_SELECT_FAINT ||
    ls.prevFn[ls.myClientId] === PLAYER_SELECT_CHANGE;
  if (mySeq === 2 && ls.prevSeq[ls.myClientId] === 1 && myPrevWasInteractive) {
    const sz = Math.max(4, Math.min(12, dv.getUint32(myB + 0xE4, true)));
    const ptr = dv.getUint32(myB + 0xE0, true) - 0x02000000;
    const words = [];
    for (let i = 0; i < sz; i += 4) words.push(dv.getUint32(ptr + i, true) >>> 0);
    const cmdSeq = ++ls.outSeq[ls.myClientId];
    const kind = (ls.prevFn[ls.myClientId] === PLAYER_SELECT_ACTION) ? 'ACTION' : 'CHANGE';
    sendP2p({ type: 'BATTLE_CLIENT_ACTION', battleId: ls.battleId, clientId: ls.myClientId, cmdSeq, kind, sz, words }).catch(() => {});
  }

  // 5. Release Receiver's Enemy AI if Enemy-only fainted switch-in arrived
  if (!ls.isInitiator && ls.aiWaitingKind) {
    const nextAiSeq = ls.inSeq[1] + 1;
    const aiPkt = ls.inbox[1].get(nextAiSeq);
    if (aiPkt && (ls.aiWaitingKind === 'CHANGE' || !ls.remWaitingKind)) {
      ls.inSeq[1] = nextAiSeq;
      ls.inbox[1].delete(nextAiSeq);
      ls.aiWaitingKind = null;
      injectNativeMultiClient(dv, aiB, aiPkt);
    }
  }

  // 6. Release waiting remote human client (and Receiver's Enemy AI together on normal turn ACTION!)
  const myStillPickingAction = (mySeq === 1 && myFn === PLAYER_SELECT_ACTION);
  if (ls.remWaitingKind) {
    const nextRemSeq = ls.inSeq[ls.remClientId] + 1;
    const remPkt = ls.inbox[ls.remClientId].get(nextRemSeq);
    const needAiToo = (!ls.isInitiator && ls.remWaitingKind === 'ACTION' && ls.aiWaitingKind === 'ACTION');
    const aiPkt = needAiToo ? ls.inbox[1].get(ls.inSeq[1] + 1) : true;
    const canRelease = Boolean(remPkt && aiPkt && !(ls.remWaitingKind === 'ACTION' && myStillPickingAction));
    if (canRelease) {
      if (ls.remWaitingKind === 'ACTION') {
        stampNativeMultiBattleRng(dv, ls.rngSeed, ++ls.turnRngCount);
      }
      ls.inSeq[ls.remClientId] = nextRemSeq;
      ls.inbox[ls.remClientId].delete(nextRemSeq);
      ls.remWaitingKind = null;
      ls.waitPartnerSinceMs = 0;
      injectNativeMultiClient(dv, remB, remPkt);
      if (needAiToo) {
        ls.inSeq[1]++;
        ls.inbox[1].delete(ls.inSeq[1]);
        ls.aiWaitingKind = null;
        injectNativeMultiClient(dv, aiB, aiPkt);
      }
    }
  }

  // Save previous frame states for strict 1 -> 2 transition detection
  ls.prevSeq[0] = dv.getUint8(ls.clients.get(0) + 0x1B0);
  ls.prevSeq[1] = dv.getUint8(ls.clients.get(1) + 0x1B0);
  ls.prevSeq[2] = dv.getUint8(ls.clients.get(2) + 0x1B0);
  ls.prevFn[0] = dv.getUint32(ls.clients.get(0) + 0xD0, true);
  ls.prevFn[1] = dv.getUint32(ls.clients.get(1) + 0xD0, true);
  ls.prevFn[2] = dv.getUint32(ls.clients.get(2) + 0xD0, true);

  // 7. Update clean non-blocking status pill
  const curMySeq = ls.prevSeq[ls.myClientId];
  const curMyFn = ls.prevFn[ls.myClientId];
  const myHasAlive = hasAliveInNativeClient(dv, myB);
  if (curMySeq === 1 && curMyFn === PLAYER_SELECT_ACTION && myHasAlive) {
    ls.sawFirstMenu = true;
    ls.waitPartnerSinceMs = 0;
    updateNativeMultiBanner(ls, 'MY_MOVE', nowMs);
  } else if (curMySeq === 1 && (curMyFn === PLAYER_SELECT_FAINT || curMyFn === PLAYER_SELECT_CHANGE) && myHasAlive) {
    ls.sawFirstMenu = true;
    ls.waitPartnerSinceMs = 0;
    updateNativeMultiBanner(ls, 'MY_SWITCH', nowMs);
  } else if (ls.sawFirstMenu && !myHasAlive) {
    ls.waitPartnerSinceMs = 0;
    updateNativeMultiBanner(ls, 'SPECTATE_PARTNER', nowMs);
  } else if (ls.remWaitingKind) {
    if (!ls.waitPartnerSinceMs) ls.waitPartnerSinceMs = nowMs;
    updateNativeMultiBanner(ls, 'WAIT_PARTNER', nowMs);
  } else {
    ls.waitPartnerSinceMs = 0;
    updateNativeMultiBanner(ls, ls.sawFirstMenu ? 'ANIMATING' : 'INTRO', nowMs);
  }

  frameCounter++;
  noteGameSaveChanges(nowMs);
  if (gameSaveDirty && nowMs >= gameSaveWriteAt) flushGameSave();
}

function tickLockstepBattleFrame(combinedKeys, touchBit, tx, ty, nowMs) {
  const ls = state.lockstep;
  if (!ls || !ls.running || !state.core) return;

  // Zero Input Bleed: if it is currently another teammate's turn to pick, NEVER latch local screen taps or keys!
  if (ls.lastTurnSelecting && ls.lastOwnerPid && ls.lastOwnerPid !== state.myPlayerId) {
    combinedKeys = 0;
    touchBit = 0;
    ls.latchedKeys = 0;
    ls.latchedTouch = 0;
  } else {
    // Latch brief taps/presses so rapid taps between 4-frame slices are NEVER lost!
    ls.latchedKeys |= combinedKeys;
    if (touchBit) {
      ls.latchedTouch = 1;
      ls.latchedTx = tx;
      ls.latchedTy = ty;
    }
  }

  // Always produce & transmit local input slices up to (execSlice + LOCKSTEP_LEAD_SLICES) -> zero deadlock!
  while (ls.nextSendSlice <= ls.execSlice + LOCKSTEP_LEAD_SLICES) {
    const k = combinedKeys | ls.latchedKeys;
    const t = touchBit ? 1 : ls.latchedTouch;
    const x = touchBit ? tx : ls.latchedTx;
    const y = touchBit ? ty : ls.latchedTy;
    const wasQuickLatch = (!touchBit && ls.latchedTouch) || (!combinedKeys && ls.latchedKeys);
    ls.latchedKeys = 0;
    ls.latchedTouch = 0;

    const frames = [];
    for (let i = 0; i < LOCKSTEP_SLICE_FRAMES; i++) {
      // If user already lifted finger/key, release on frame 3 so DS detects a crisp tap!
      if (wasQuickLatch && i === LOCKSTEP_SLICE_FRAMES - 1) {
        frames.push([0, 0, 0, 0]);
      } else {
        frames.push([k, t, x, y]);
      }
    }
    storeLockstepSlice(ls, state.myPlayerId, ls.nextSendSlice, frames);
    sendP2p({
      type: 'BATTLE_INPUT_SLICE',
      battleId: ls.battleId,
      sliceId: ls.nextSendSlice,
      frames
    }).catch(() => {});
    ls.nextSendSlice++;
  }

  // Wait until ALL participants' input slices for execSlice have arrived
  const curMap = ls.slices.get(ls.execSlice);
  let missingPeerId = null;
  if (!curMap) {
    missingPeerId = ls.participants.find(p => p !== state.myPlayerId) || null;
  } else {
    for (const pid of ls.participants) {
      if (!curMap.has(pid)) { missingPeerId = pid; break; }
    }
  }
  if (missingPeerId) {
    if (ls.lastProgressMs > 0 && nowMs - ls.lastProgressMs > 1800) {
      const peerName = ls.playerNames.get(missingPeerId) || 'Đồng đội';
      document.getElementById('coopBattleLiveText').textContent = `📶 Chờ ${peerName}... (bấm × để thoát)`;
      ls.lastBannerKey = 'WAITING_PEER';
    }
    return;
  }
  ls.lastProgressMs = nowMs;

  const heap = syncCachedHeapViews();
  const dv = cachedRamDv;
  if (!heap || !dv) return;

  const turnInfo = getDeterministicBattleInputOwner(heap, dv, ls);
  updateCoopTurnBanner(turnInfo, ls);

  // Deterministic 3-frame neutral release guard whenever ownership or slot changes -> 0 accidental double-taps across turns!
  if (turnInfo.selecting !== ls.prevTurnSelecting ||
      turnInfo.ownerPid !== ls.prevExecOwner ||
      turnInfo.slot !== ls.prevExecSlot) {
    if (turnInfo.selecting || ls.prevTurnSelecting) {
      ls.handoffGuardFrames = 3;
    }
    ls.prevTurnSelecting = turnInfo.selecting;
    ls.prevExecOwner = turnInfo.ownerPid;
    ls.prevExecSlot = turnInfo.slot;
  }

  const ownerFrames = curMap.get(turnInfo.ownerPid) || curMap.get(ls.initiatorId);
  const rawInp = (ownerFrames && ownerFrames[ls.execSub]) || [0, 0, 0, 0];

  let finalK = rawInp[0], finalT = rawInp[1], finalX = rawInp[2], finalY = rawInp[3];
  if (ls.handoffGuardFrames > 0) {
    ls.handoffGuardFrames--;
    finalK = 0; finalT = 0; finalX = 0; finalY = 0;
  } else if (!turnInfo.selecting) {
    // During intro / attack animations / battle text: ONLY Initiator A advances dialogue (strip stray touch/B/D-Pad!)
    finalK = finalK & KEY_BITS.A;
    finalT = 0; finalX = 0; finalY = 0;
  }

  state.core._runFrame(1, finalK, finalT, finalX, finalY);
  drainSpuIntoRingBuffer(1, false);

  syncCachedHeapViews();
  if (cachedTopRgba && cachedBotRgba) {
    display.renderDualFrame(cachedTopRgba, cachedBotRgba);
    if (!ls.sawFirstMenu) {
      renderCoopBattleIntroOverlay(spriteOverlayCanvas, cachedTopRgba, ls);
    } else if (!ls.introCleared) {
      ls.introCleared = true;
      spriteOverlayCanvas.getContext('2d').clearRect(0, 0, spriteOverlayCanvas.width, spriteOverlayCanvas.height);
    }
  }

  ls.execSub++;
  if (ls.execSub >= LOCKSTEP_SLICE_FRAMES) {
    ls.slices.delete(ls.execSlice - 2);
    ls.execSlice++;
    ls.execSub = 0;
  }

  frameCounter++;
  if (checkBattleOverlayEdge()) return;
  noteGameSaveChanges(nowMs);
  if (gameSaveDirty && nowMs >= gameSaveWriteAt) flushGameSave();
}

const earlySnapshotQueue = new Map(); // battleId -> Array<{ type, msg }>

function setDeterministicBattleCpu(enableDeterministic) {
  if (!state.core?._emuSetOpt) return;
  if (enableDeterministic) {
    // Switch to deterministic Interpreter & flush any stale Overworld JIT blocks before _stateSave/_stateLoad!
    state.core._emuSetOpt(1, 0);
  } else {
    state.core._emuSetOpt(1, prefs.cpuEngine === 'interp' ? 0 : 1);
  }
}

async function startCoopLockstepAsInitiator(msg) {
  // Flush/disable JIT BEFORE injecting & saving battle savestate so both devices run bit-identical ARM9 code!
  setDeterministicBattleCpu(true);
  const ok = injectCoopTeamIntoLiveBattle(msg);
  state.pendingEncounter = null;
  if (!ok) {
    setDeterministicBattleCpu(false);
    sendP2p({ type: 'BATTLE_LOCKSTEP_ABORT', battleId: msg.battleId }).catch(() => {});
    resumeIntoSoloBattle();
    return;
  }

  const ls = createLockstepContext(msg, true);
  state.lockstep = ls;
  state.encounterPaused = true;
  state.inCoopLockstep = true;
  if (state.core?._setCheats) { const p = state.core._malloc(1); state.core.HEAPU8[p] = 0; state.core._setCheats(p); state.core._free(p); }
  resetAudioBuffer();
  document.getElementById('hudLocationTag')?.classList.add('hidden');
  coopBattleLiveBar.classList.remove('hidden', 'my-turn', 'peer-turn');
  document.getElementById('coopBattleLiveText').textContent = '🔄 Đang nén sân đấu 3D...';

  // Capture exact battle-entry savestate (with merged Co-op team + Radical Red scaling already injected!)
  const stLen = state.core._stateSave();
  const stPtr = state.core._stateGetPointer(0) >>> 0;
  const rawState = state.core.HEAPU8.slice(stPtr, stPtr + stLen);
  const rawChecksum = fnv1a32(rawState);

  const { bytes: payload, compressed } = await compressStateBytes(rawState);
  const totalChunks = Math.ceil(payload.length / SNAPSHOT_CHUNK_BYTES);

  // Store prepared snapshot and notify Coordinator that Initiator is ready;
  // Wait for Coordinator's BATTLE_SNAPSHOT_START (confirming Receiver finished saving Overworld state!) before streaming!
  ls.preparedSnapshot = { payload, rawBytes: rawState.length, rawChecksum, compressed, totalChunks, transmitted: false };
  document.getElementById('coopBattleLiveText').textContent = '⏳ Chờ đồng đội chuẩn bị nhận sân...';
  await sendP2p({ type: 'BATTLE_STAGE_LOADED', battleId: msg.battleId, failed: false }).catch(() => {});

  // Safety fallback (1.5s) in case an older Host doesn't emit BATTLE_SNAPSHOT_START
  setTimeout(() => {
    if (state.lockstep && state.lockstep.battleId === msg.battleId && state.lockstep.preparedSnapshot && !state.lockstep.preparedSnapshot.transmitted) {
      transmitInitiatorBattleSnapshot(state.lockstep);
    }
  }, 1500);
}

async function transmitInitiatorBattleSnapshot(ls) {
  const prep = ls?.preparedSnapshot;
  if (!prep || prep.transmitted) return;
  prep.transmitted = true;

  const { payload, rawBytes, rawChecksum, compressed, totalChunks } = prep;
  await sendP2p({
    type: 'BATTLE_SNAPSHOT_BEGIN',
    battleId: ls.battleId,
    totalBytes: payload.length,
    rawBytes,
    rawChecksum,
    compressed,
    totalChunks
  });

  for (let seq = 0; seq < totalChunks; seq++) {
    if (!state.lockstep || state.lockstep.battleId !== ls.battleId) return;
    const start = seq * SNAPSHOT_CHUNK_BYTES;
    const end = Math.min(payload.length, start + SNAPSHOT_CHUNK_BYTES);
    const b64 = bytesToBase64(payload.subarray(start, end));
    const chunkPayload = {
      type: 'BATTLE_SNAPSHOT_CHUNK',
      battleId: ls.battleId,
      seq,
      b64
    };
    const r = await sendP2p(chunkPayload).catch(() => null);
    if (!r || !r.ok) {
      await new Promise(res => setTimeout(res, 25));
      await sendP2p(chunkPayload).catch(() => {});
    }
    const pct = Math.round(((seq + 1) / totalChunks) * 100);
    document.getElementById('coopBattleLiveText').textContent = `🔄 Đồng bộ trận 3D: ${pct}%...`;
    if ((seq & 3) === 3) await new Promise(res => setTimeout(res, 0));
  }

  ls.preparedSnapshot = null;
  await sendP2p({
    type: 'BATTLE_SNAPSHOT_END',
    battleId: ls.battleId,
    totalChunks,
    rawBytes,
    rawChecksum
  });
  document.getElementById('coopBattleLiveText').textContent = '⏳ Chờ đồng đội nạp xong sân đấu 3D...';
  await sendP2p({ type: 'BATTLE_LOCKSTEP_READY', battleId: ls.battleId });
}

function startCoopLockstepAsGuest(msg) {
  // Always clear any stale pendingEncounter on the non-initiator device!
  state.pendingEncounter = null;

  // Verify ROM compatibility BEFORE loading another device's savestate (prevents mismatched-ROM white/lavender screen!)
  const remoteFp = msg.encounter?.romFingerprint;
  const localFp = currentRomFingerprint();
  if (remoteFp && remoteFp !== localFp) {
    sendP2p({ type: 'BATTLE_LOCKSTEP_ABORT', battleId: msg.battleId }).catch(() => {});
    alert(`2 máy đang dùng cấu hình ROM khác nhau (${localFp} vs ${remoteFp})! Hãy chỉnh cùng Ngôn ngữ (Tiếng Việt/Anh) và cùng Chế độ ROM (Co-op) rồi thử lại.`);
    return;
  }

  // Flush/disable JIT BEFORE saving Overworld state & receiving battle savestate!
  setDeterministicBattleCpu(true);
  const ls = createLockstepContext(msg, false);
  state.lockstep = ls;
  state.encounterPaused = true;
  state.inCoopLockstep = true;
  if (state.core?._setCheats) { const p = state.core._malloc(1); state.core.HEAPU8[p] = 0; state.core._setCheats(p); state.core._free(p); }
  resetAudioBuffer();

  // 1. Snapshot Receiver's OWN Overworld state + original SaveParty so Receiver returns to their own world after battle!
  const heap = syncCachedHeapViews();
  const dv = cachedRamDv;
  const savePartyOff = dv ? locateSavePartyOff(dv) : null;
  if (heap && dv && savePartyOff !== null) {
    const cnt = Math.min(6, Math.max(0, dv.getUint32(savePartyOff + 4, true)));
    const origSlots = [];
    const ownPids = new Set();
    for (let i = 0; i < cnt; i++) {
      const off = savePartyOff + 8 + i * 220;
      const pid = dv.getUint32(off, true) >>> 0;
      origSlots.push({ pid, raw: heap.slice(state.mainMemPtr + off, state.mainMemPtr + off + 220) });
      ownPids.add(pid);
    }
    ls.guestSavePartyOff = savePartyOff;
    ls.guestOrigSlots = origSlots;
    ls.guestOwnPids = ownPids;
  }

  const preLen = state.core._stateSave();
  const prePtr = state.core._stateGetPointer(0) >>> 0;
  ls.guestPreBattleState = state.core.HEAPU8.slice(prePtr, prePtr + preLen);

  document.getElementById('hudLocationTag')?.classList.add('hidden');
  coopBattleLiveBar.classList.remove('hidden', 'my-turn', 'peer-turn');
  const initName = ls.playerNames.get(ls.initiatorId) || 'Chủ trận';
  document.getElementById('coopBattleLiveText').textContent = `🔄 Đang nhận sân từ ${initName}...`;

  // Drain any early snapshot packets that arrived before BATTLE_LOAD_STAGE finished
  const buffered = earlySnapshotQueue.get(msg.battleId);
  if (buffered && buffered.length) {
    earlySnapshotQueue.delete(msg.battleId);
    for (const item of buffered) handleP2pMessage(item.type, item.msg);
  }

  // Signal Coordinator that Receiver is 100% ready for Initiator's battle snapshot!
  sendP2p({ type: 'BATTLE_STAGE_LOADED', battleId: msg.battleId, failed: false }).catch(() => {});
}

async function finalizeGuestBattleSnapshot(ls, endMsg = null) {
  try {
    document.getElementById('coopBattleLiveText').textContent = '🔄 Đang mở sân đấu 3D đồng bộ...';
    const meta = ls.recvMeta;
    if (!meta || !ls.recvChunks) throw new Error('Thiếu header đồng bộ trận đấu');
    if (ls.recvCount !== meta.totalChunks) {
      throw new Error(`Thiếu gói dữ liệu trận đấu (${ls.recvCount}/${meta.totalChunks})`);
    }
    const totalLen = ls.recvChunks.reduce((sum, ch) => sum + (ch ? ch.length : 0), 0);
    const merged = new Uint8Array(totalLen);
    let pos = 0;
    for (const ch of ls.recvChunks) {
      if (!ch) throw new Error('Thiếu gói dữ liệu trận đấu');
      merged.set(ch, pos);
      pos += ch.length;
    }
    const rawState = await decompressStateBytes(merged, !!meta.compressed);
    const expectBytes = endMsg?.rawBytes || meta.rawBytes;
    const expectChk = endMsg?.rawChecksum ?? meta.rawChecksum;
    if (expectBytes && rawState.length !== expectBytes) {
      throw new Error(`Sai kích thước savestate (${rawState.length} vs ${expectBytes})`);
    }
    if (expectChk !== undefined && fnv1a32(rawState) !== (expectChk >>> 0)) {
      throw new Error('Gói sân đấu bị lỗi mạng (sai checksum)');
    }

    // Ensure deterministic Interpreter mode BEFORE loading Initiator's Battle savestate (zero stale JIT blocks!)
    setDeterministicBattleCpu(true);
    const ptr = state.core._stateGetPointer(rawState.length) >>> 0;
    state.core.HEAPU8.set(rawState, ptr);
    state.core._stateLoad();
    syncCachedHeapViews();
    resetAudioBuffer();
    state.wasInBattleOverlay = true;
    ls.recvChunks = null;

    document.getElementById('coopBattleLiveText').textContent = '✓ Đã vào sân 3D — chờ bắt đầu...';
    await sendP2p({ type: 'BATTLE_LOCKSTEP_READY', battleId: ls.battleId });
  } catch (err) {
    sendP2p({ type: 'BATTLE_LOCKSTEP_ABORT', battleId: ls.battleId }).catch(() => {});
    abortCoopLockstepAndRestore(`Lỗi đồng bộ sân 3D: ${err.message || err}`);
  }
}

function restoreOriginalOtFields(updatedRaw220, origRaw220) {
  if (!updatedRaw220 || !origRaw220 || updatedRaw220.length < 220 || origRaw220.length < 220) return updatedRaw220;
  const copy = new Uint8Array(updatedRaw220);
  const dstDv = new DataView(copy.buffer, copy.byteOffset, 220);
  const srcDv = new DataView(origRaw220.buffer, origRaw220.byteOffset, 220);
  const pDst = readFullPartyMon(dstDv, 0);
  const pSrc = readFullPartyMon(srcDv, 0);
  if (!pDst || !pSrc) return updatedRaw220;
  pDst.uView.setUint32(4, pSrc.uView.getUint32(4, true), true); // Original OT TID|SID
  for (let i = 0; i < 8; i++) pDst.uView.setUint16(96 + i * 2, pSrc.uView.getUint16(96 + i * 2, true), true); // Original OT Name
  writeFullPartyMon(dstDv, 0, pDst);
  return copy;
}

function restoreGuestOverworldWithBattleExp(ls, applyBattlePartyUpdates, expGained = 0, outcome = null) {
  if (!ls || ls.isInitiator || !state.core) return;

  // 1. Collect Guest's updated 220-byte Pokémon structs (real HP, PP, Status, Item, & EXP!)
  const updatedByPid = new Map();
  if (applyBattlePartyUpdates && ls.guestOwnPids && ls.guestOwnPids.size > 0) {
    if (ls.nativeMulti && ls.latestOwnBattleMons && ls.latestOwnBattleMons.size > 0) {
      for (const [pid, raw] of ls.latestOwnBattleMons.entries()) {
        if (ls.guestOwnPids.has(pid)) updatedByPid.set(pid, raw);
      }
    } else {
      const heap = syncCachedHeapViews();
      const dv = cachedRamDv;
      const postPartyOff = dv ? locateSavePartyOff(dv) : null;
      if (heap && dv && postPartyOff !== null) {
        const postCount = Math.min(6, Math.max(0, dv.getUint32(postPartyOff + 4, true)));
        for (let i = 0; i < postCount; i++) {
          const off = postPartyOff + 8 + i * 220;
          const effPid = dv.getUint32(off, true) >>> 0;
          const raw = heap.slice(state.mainMemPtr + off, state.mainMemPtr + off + 220);
          const restoredMon = unsaltRawMonIfNeeded(raw, effPid, ls.saltedToOrigPid);
          if (ls.guestOwnPids.has(restoredMon.pid)) {
            updatedByPid.set(restoredMon.pid, restoredMon.raw);
          }
        }
      }
    }
  }

  // 2. Reload Guest's OWN Overworld savestate (back in Guest's world, own Trainer Name, story flags & Bag!)
  if (ls.guestPreBattleState) {
    const ptr = state.core._stateGetPointer(ls.guestPreBattleState.length) >>> 0;
    state.core.HEAPU8.set(ls.guestPreBattleState, ptr);
    state.core._stateLoad();
    syncCachedHeapViews();
    resetAudioBuffer();
    state.wasInBattleOverlay = false;
  }

  // 3. Apply Guest's real post-battle Pokémon updates (HP, PP, Status + shared EXP with Level Cap!) into Guest's SaveParty!
  let appliedExp = false;
  const allowExp = outcome !== 'LOSS' && expGained > 0;
  if (applyBattlePartyUpdates && ls.guestSavePartyOff !== null && ls.guestOrigSlots) {
    const heap = syncCachedHeapViews();
    const dv = cachedRamDv;
    if (heap && dv) {
      let aliveAfterRestore = 0;
      let firstNonEggSlot = -1;
      for (let i = 0; i < ls.guestOrigSlots.length && i < 6; i++) {
        const orig = ls.guestOrigSlots[i];
        const rawUpdated = updatedByPid.get(orig.pid);
        const nextBytes = rawUpdated
          ? (ls.nativeMulti ? rawUpdated : restoreOriginalOtFields(rawUpdated, orig.raw))
          : orig.raw;
        const dstOff = ls.guestSavePartyOff + 8 + i * 220;
        heap.set(nextBytes, state.mainMemPtr + dstOff);
        const parsed = readFullPartyMon(dv, dstOff);
        if (parsed) {
          const isEgg = ((parsed.uView.getUint32(48, true) >>> 30) & 1) !== 0;
          if (!isEgg && firstNonEggSlot < 0) firstNonEggSlot = i;
          if (ls.nativeMulti && allowExp && updatedByPid.has(orig.pid)) {
            if (awardBattleExpToPartyMon(parsed, expGained, state.activeLevelCap)) {
              writeFullPartyMon(dv, dstOff, parsed);
              appliedExp = true;
            }
          }
          if (!isEgg && parsed.sView.getUint16(6, true) > 0) aliveAfterRestore++;
        }
      }
      // Full wipeout safety guard: NEVER leave Guest walking in Overworld with 0 living Pokémon (would blackout-crash)!
      if (aliveAfterRestore === 0 && firstNonEggSlot >= 0) {
        const dstOff = ls.guestSavePartyOff + 8 + firstNonEggSlot * 220;
        const parsed = readFullPartyMon(dv, dstOff);
        if (parsed) {
          parsed.sView.setUint16(6, 1, true); // Survive with 1 HP so Guest can safely heal at Pokémon Center
          writeFullPartyMon(dv, dstOff, parsed);
        }
      }
      dv.setUint32(ls.guestSavePartyOff + 4, ls.guestOrigSlots.length, true);
    }
  }

  if (applyBattlePartyUpdates && ls.nativeMulti && !appliedExp && outcome !== 'LOSS' && ls.guestSavePartyOff !== null) {
    state.lastGuestBattleRestore = {
      battleId: ls.battleId,
      savePartyOff: ls.guestSavePartyOff,
      participatingPids: new Set(updatedByPid.keys()),
      expApplied: false
    };
  } else {
    state.lastGuestBattleRestore = null;
  }
}

function finishCoopLockstepBattle(expGained = 0, outcome = null) {
  const ls = state.lockstep;
  if (!ls) return;
  state.lockstep = null;
  state.inCoopLockstep = false;
  state.encounterPaused = false;
  clearSpriteOverlay();
  coopBattleLiveBar.classList.add('hidden');
  coopBattleLiveBar.classList.remove('my-turn', 'peer-turn');

  if (ls.isInitiator) {
    if (state.coopBattleBackup) {
      restorePartyAfterCoopBattle();
    } else {
      state.activeBattle = null;
      sendP2p({ type: 'BATTLE_CLIENT_FINISH', battleId: ls.battleId, outcome: outcome || 'WIN', expGained: 0 }).catch(() => {});
    }
  } else {
    restoreGuestOverworldWithBattleExp(ls, true, expGained, outcome);
    state.activeBattle = null;
    pollBw2Ram(true);
    noteGameSaveChanges(performance.now());
    flushGameSave();
    if (ls.pendingFinalReceipt) {
      commitBattleResultToIndependentSave(ls.battleId, ls.pendingFinalReceipt);
    }
    setGameSaveStatus(outcome === 'LOSS'
      ? '🏥 Trận Co-op thất bại! Đội của bạn đã quay về an toàn (1 HP).'
      : '🏆 Trận Co-op kết thúc! Đã cập nhật EXP, HP & PP cho đội của bạn.');
  }
  lastRafTime = 0;
  frameAccumMs = 0;
  setDeterministicBattleCpu(false);
  applyActiveActionReplayCheats();
}

function abortCoopLockstepAndRestore(reasonMsg) {
  const ls = state.lockstep;
  // If Initiator is mid-battle in Native 2P Multi-Battle when partner leaves, hand Client 2 back to native Ally AI so battle NEVER hangs!
  if (ls && ls.nativeMulti && ls.isInitiator && ls.clients?.has(2) && state.core) {
    const dv = cachedRamDv;
    const c2 = ls.clients.get(2);
    if (dv && c2 >= 0x200000 && dv.getUint32(c2 + 0xD0, true) === WAIT_STUB_PTR) {
      dv.setUint32(c2 + 0xD0, ls.remWaitingKind === 'CHANGE' ? AI_SELECT_CHANGE : AI_SELECT_ACTION, true);
    }
  }
  state.lockstep = null;
  state.lastGuestBattleRestore = null;
  state.inCoopLockstep = false;
  state.activeBattle = null;
  state.encounterPaused = false;
  clearSpriteOverlay();
  coopTeamBackdrop.classList.add('hidden');
  coopBattleLiveBar.classList.add('hidden');
  coopBattleLiveBar.classList.remove('my-turn', 'peer-turn');

  if (ls && !ls.isInitiator) {
    restoreGuestOverworldWithBattleExp(ls, false);
    pollBw2Ram(true);
  } else if (state.coopBattleBackup && !state.wasInBattleOverlay) {
    restorePartyAfterCoopBattle();
  }
  setDeterministicBattleCpu(false);
  resumeIntoSoloBattle();
  if (reasonMsg) alert(reasonMsg);
}

document.getElementById('btnEndCoopSyncEarly').addEventListener('click', () => {
  if (!confirm('Thoát chế độ đấu Co-op đồng bộ và quay lại chơi đơn?')) return;
  const bId = state.lockstep?.battleId || state.activeBattle?.battleId;
  if (bId) {
    sendP2p({ type: 'BATTLE_LOCKSTEP_ABORT', battleId: bId }).catch(() => {});
  }
  if (state.lockstep) {
    abortCoopLockstepAndRestore(null);
  } else if (state.coopBattleBackup) {
    restorePartyAfterCoopBattle();
  } else {
    coopBattleLiveBar.classList.add('hidden');
    state.inCoopLockstep = false;
    state.activeBattle = null;
  }
});

function showInviteBannerEverywhere(msg) {
  triggerHaptic('medium');
  const enc = msg.encounter || {};
  const label = enc.kind === 'wild'
    ? `🌿 Pokémon hoang dã (${enc.enemySummary || 'Wild'})`
    : `⚔️ ${enc.trainerName || 'NPC Trainer'} (${enc.enemySummary || 'Trainer'})`;
  const mapTxt = enc.placeName ? ` tại <strong>${enc.placeName}</strong>` : '';
  const html = `
    <div style="margin-bottom:8px;"><strong>${msg.fromName}</strong> mời đánh Co-op ${label}${mapTxt} · Độ khó game: <strong>${msg.difficulty || 'Normal'}</strong></div>
    <div class="row-gap">
      <button class="btn-accent js-acc-inv" type="button">Đồng ý tham gia</button>
      <button class="btn-danger js-dec-inv" type="button">Từ chối</button>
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
  };
  for (const b of document.querySelectorAll('.js-acc-inv')) b.onclick = () => respond('accept');
  for (const b of document.querySelectorAll('.js-dec-inv')) b.onclick = () => respond('decline');
}

function handleP2pMessage(type, msg) {
  if (type === 'ROOM_SNAPSHOT') {
    updateRoomRoster(msg.room);
  } else if (type === 'PEER_OVERWORLD') {
    state.peersMap.set(msg.playerId, { playerId: msg.playerId, slot: msg.slot, name: msg.name, overworld: msg.overworld });
    peerCacheDirty = true;
  } else if (type === 'BATTLE_INVITE_INCOMING') {
    showInviteBannerEverywhere(msg);
  } else if (type === 'BATTLE_INVITE_EXPIRED') {
    document.getElementById('incomingInviteBox').classList.add('hidden');
    document.getElementById('floatingInviteToast').classList.add('hidden');
  } else if (type === 'BATTLE_INVITE_NONE_ELIGIBLE' || type === 'BATTLE_INVITE_ALL_DECLINED' || type === 'BATTLE_INVITE_REJECTED') {
    document.getElementById('encModalWaitText').textContent =
      type === 'BATTLE_INVITE_ALL_DECLINED'
        ? 'Đồng đội đã từ chối lời mời — chuyển sang Đánh 1 Mình!'
        : (type === 'BATTLE_INVITE_REJECTED'
            ? 'Phòng đang xử lý lời mời khác — chuyển sang Đánh 1 Mình!'
            : 'Chưa có đồng đội nào đứng cùng bản đồ để tham gia — chuyển sang Đánh 1 Mình!');
    setTimeout(() => {
      if (state.encounterPaused && !state.activeBattle) resumeIntoSoloBattle();
    }, 1300);
  } else if (type === 'BATTLE_PREPARE_TEAM') {
    state.activeBattle = msg;
    state.inCoopLockstep = true;
    state.encounterPaused = true;
    resetAudioBuffer();
    closeSheet();
    encModalBackdrop.classList.add('hidden');
    document.getElementById('floatingInviteToast').classList.add('hidden');
    document.getElementById('incomingInviteBox').classList.add('hidden');
    document.getElementById('teamSelectHeader').textContent =
      `${msg.mode === 'TRIPLE_3P' ? 'Triple 3 Người (Chọn tối đa 2 con)' : 'Double 2 Người (Chọn tối đa 3 con)'} · ${msg.difficulty || state.gameDifficulty}`;
    document.getElementById('peerTeamStatus').textContent = 'Hãy chọn Pokémon rồi bấm Sẵn Sàng Vào Trận.';
    pollBw2Ram(true);
    renderPartyCheckboxes(msg.maxSlotsPerPlayer || 3);
    coopTeamBackdrop.classList.remove('hidden');
  } else if (type === 'BATTLE_TEAM_STATUS') {
    document.getElementById('peerTeamStatus').textContent =
      msg.teamStatus.map(s => `${s.playerId}: ${s.ready ? `✓ Sẵn sàng (${s.count} con)` : 'Đang chọn...'}`).join(' · ');
  } else if (type === 'BATTLE_LOAD_STAGE') {
    coopTeamBackdrop.classList.add('hidden');
    // Strictly bind initiator to msg.initiatorId === state.myPlayerId (NEVER stale state.pendingEncounter!)
    const isInitiator = msg.initiatorId === state.myPlayerId;
    if (isInitiator) {
      startCoopLockstepAsInitiator(msg);
    } else {
      startCoopLockstepAsGuest(msg);
    }
  } else if (type === 'BATTLE_SNAPSHOT_START') {
    const ls = state.lockstep;
    if (ls && ls.isInitiator && ls.battleId === msg.battleId) {
      transmitInitiatorBattleSnapshot(ls);
    }
  } else if (type === 'BATTLE_SNAPSHOT_BEGIN') {
    const ls = state.lockstep;
    if (!ls || ls.battleId !== msg.battleId) {
      if (msg.battleId) {
        if (!earlySnapshotQueue.has(msg.battleId)) earlySnapshotQueue.set(msg.battleId, []);
        earlySnapshotQueue.get(msg.battleId).push({ type, msg });
      }
      return;
    }
    if (ls.isInitiator) return;
    ls.recvMeta = msg;
    ls.recvChunks = new Array(msg.totalChunks || 0);
    ls.recvCount = 0;
    document.getElementById('coopBattleLiveText').textContent = '🔄 Đang nhận trận đấu 3D: 0%...';
  } else if (type === 'BATTLE_SNAPSHOT_CHUNK') {
    const ls = state.lockstep;
    if (!ls || ls.battleId !== msg.battleId) {
      if (msg.battleId) {
        if (!earlySnapshotQueue.has(msg.battleId)) earlySnapshotQueue.set(msg.battleId, []);
        earlySnapshotQueue.get(msg.battleId).push({ type, msg });
      }
      return;
    }
    if (ls.isInitiator || !ls.recvChunks) return;
    const seq = msg.seq | 0;
    if (seq >= 0 && seq < ls.recvChunks.length && !ls.recvChunks[seq]) {
      ls.recvChunks[seq] = base64ToBytes(msg.b64 || '');
      ls.recvCount++;
      const pct = Math.round((ls.recvCount / ls.recvChunks.length) * 100);
      document.getElementById('coopBattleLiveText').textContent = `🔄 Đang nhận trận đấu 3D: ${pct}%...`;
    }
  } else if (type === 'BATTLE_SNAPSHOT_END') {
    const ls = state.lockstep;
    if (!ls || ls.battleId !== msg.battleId) {
      if (msg.battleId) {
        if (!earlySnapshotQueue.has(msg.battleId)) earlySnapshotQueue.set(msg.battleId, []);
        earlySnapshotQueue.get(msg.battleId).push({ type, msg });
      }
      return;
    }
    if (ls.isInitiator || !ls.recvChunks) return;
    finalizeGuestBattleSnapshot(ls, msg);
  } else if (type === 'BATTLE_LOCKSTEP_GO') {
    const ls = state.lockstep;
    if (!ls || ls.battleId !== msg.battleId) return;
    ls.running = true;
    state.encounterPaused = false;
    lastRafTime = 0;
    frameAccumMs = 0;
    clearSpriteOverlay();
    document.getElementById('coopBattleLiveText').textContent = ls.nativeMulti
      ? '🔴⚪ Cả 2 Trainer cùng tung Poké Ball!'
      : '⚔️ Đang vào trận Co-op 3D đồng bộ!';
    triggerHaptic('medium');
  } else if (type === 'BATTLE_CLIENT_ACTION') {
    const ls = state.lockstep;
    if (!ls || ls.battleId !== msg.battleId || !ls.nativeMulti) {
      if (msg.battleId) {
        if (!earlySnapshotQueue.has(msg.battleId)) earlySnapshotQueue.set(msg.battleId, []);
        earlySnapshotQueue.get(msg.battleId).push({ type, msg });
      }
      return;
    }
    const cid = msg.clientId | 0;
    if (ls.inbox && ls.inbox[cid]) {
      ls.inbox[cid].set(msg.cmdSeq | 0, msg);
    }
  } else if (type === 'BATTLE_INPUT_SLICE') {
    const ls = state.lockstep;
    if (!ls || ls.battleId !== msg.battleId) return;
    if (msg.fromPlayerId && Array.isArray(msg.frames)) {
      storeLockstepSlice(ls, msg.fromPlayerId, msg.sliceId | 0, msg.frames);
    }
  } else if (type === 'BATTLE_FINAL_RESULT') {
    const expGained = Number(msg.expGained || msg.perPlayerReceipts?.[state.myPlayerId]?.expGained || 0);
    const outcome = msg.outcome || msg.perPlayerReceipts?.[state.myPlayerId]?.outcome || 'WIN';
    if (state.lockstep) {
      if (state.lockstep.nativeMulti && !state.lockstep.isInitiator) {
        // Let Receiver finish reading Victory/Level-up animation smoothly; apply EXP & commit save on natural OV167 exit!
        state.lockstep.pendingFinalExpGained = outcome === 'LOSS' ? 0 : expGained;
        state.lockstep.pendingFinalOutcome = outcome;
        state.lockstep.pendingFinalReceipt = msg.perPlayerReceipts?.[state.myPlayerId] || null;
        return;
      } else {
        finishCoopLockstepBattle(expGained, outcome);
      }
    } else {
      // If Receiver already exited battle 100ms before BATTLE_FINAL_RESULT brought expGained, apply EXP once now!
      const gr = state.lastGuestBattleRestore;
      if (gr && !gr.expApplied && gr.battleId === msg.battleId && outcome !== 'LOSS' && expGained > 0 && state.core) {
        gr.expApplied = true;
        const heap = syncCachedHeapViews();
        const dv = cachedRamDv;
        if (heap && dv && gr.savePartyOff !== null) {
          const cnt = Math.min(6, Math.max(0, dv.getUint32(gr.savePartyOff + 4, true)));
          let changed = false;
          for (let i = 0; i < cnt; i++) {
            const off = gr.savePartyOff + 8 + i * 220;
            const pid = dv.getUint32(off, true) >>> 0;
            if (!gr.participatingPids.has(pid)) continue;
            const parsed = readFullPartyMon(dv, off);
            if (parsed && awardBattleExpToPartyMon(parsed, expGained, state.activeLevelCap)) {
              writeFullPartyMon(dv, off, parsed);
              changed = true;
            }
          }
          if (changed) {
            pollBw2Ram(true);
            noteGameSaveChanges(performance.now());
            flushGameSave();
          }
        }
        state.lastGuestBattleRestore = null;
      }
      state.inCoopLockstep = false;
      state.activeBattle = null;
      coopBattleLiveBar.classList.add('hidden');
      coopBattleLiveBar.classList.remove('my-turn', 'peer-turn');
    }
    commitBattleResultToIndependentSave(msg.battleId, msg.perPlayerReceipts?.[state.myPlayerId]);
  } else if (type === 'BATTLE_SAFE_ABORT') {
    abortCoopLockstepAndRestore(`Trận Co-op đã hủy an toàn (${msg.code}): ${msg.message}`);
  } else if (type === 'DISCONNECTED') {
    const hadBattle = Boolean(state.lockstep || state.activeBattle || state.encounterPaused);
    resetRoomUi();
    if (hadBattle) {
      alert('Mất kết nối tới phòng Co-op — đã khôi phục lại thế giới của bạn an toàn!');
    }
  }
}

window.addEventListener('pagehide', () => {
  const bId = state.lockstep?.battleId || state.activeBattle?.battleId;
  if (bId && navigator.sendBeacon) {
    try {
      const blob = new Blob([JSON.stringify({ type: 'BATTLE_LOCKSTEP_ABORT', battleId: bId })], { type: 'application/json' });
      navigator.sendBeacon('/api/room/send', blob);
    } catch {}
  }
});

const FAST_NATIVE_SEND_TYPES = new Set(['OVERWORLD_STATE', 'BATTLE_CLIENT_ACTION', 'BATTLE_INPUT_SLICE', 'APP_STATE']);

function sendP2p(payload) {
  // Use zero-socket direct native bridge on iOS ONLY for small real-time packets (<4KB);
  // Keep awaited HTTP POST backpressure for large BATTLE_SNAPSHOT_* chunks so XPC & TCP buffers NEVER overflow!
  if (window.webkit?.messageHandlers?.roomSend && payload && FAST_NATIVE_SEND_TYPES.has(payload.type)) {
    try {
      window.webkit.messageHandlers.roomSend.postMessage(payload);
      return Promise.resolve({ ok: true });
    } catch {}
  }
  return fetch('/api/room/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

function renderPartyCheckboxes(maxSlots) {
  const party = state.localParty;
  const wrap = document.getElementById('myPartyCheckboxes');
  if (!party.length) {
    wrap.innerHTML = '<div class="muted">Chưa đọc được Pokémon từ RAM (hãy vào bản đồ game và có ít nhất 1 Pokémon trước).</div>';
    return;
  }
  let autoChecked = 0;
  wrap.innerHTML = party.map((m, idx) => {
    const alive = m.hp > 0 && !m.isEgg;
    const isChecked = alive && autoChecked < maxSlots;
    if (isChecked) autoChecked++;
    return `
    <label class="party-pick-row">
      <div style="display:flex;align-items:center;gap:8px;">
        <input type="checkbox" class="mon-chk" data-idx="${idx}" ${isChecked ? 'checked' : ''} ${!alive ? 'disabled' : ''} />
        <span><strong>${m.nickname || m.speciesName}</strong> <small style="color:#94a3b8;">Lv.${m.level}</small></span>
      </div>
      <span style="font-size:11.5px;color:${m.hp > 0 ? '#6ee7b7' : '#f87171'};">HP ${m.hp}/${m.maxHp}</span>
    </label>
  `;
  }).join('');
  wrap.onchange = () => {
    const chks = [...wrap.querySelectorAll('.mon-chk:checked')];
    if (chks.length > maxSlots) {
      chks[chks.length - 1].checked = false;
    }
    const chosen = collectChosenParty(party, maxSlots);
    if (chosen.length >= 1 && state.activeBattle) {
      sendP2p({ type: 'BATTLE_TEAM_SELECT', battleId: state.activeBattle.battleId, selectedParty: chosen, ready: false, modifiedAfterReady: true });
    }
  };
}

function collectChosenParty(party, maxSlots) {
  const chks = [...document.querySelectorAll('#myPartyCheckboxes .mon-chk:checked')].slice(0, maxSlots);
  return chks.map(c => party[Number(c.dataset.idx)]).filter(Boolean);
}

document.getElementById('btnAbortTeamSelect').addEventListener('click', () => {
  if (state.activeBattle?.battleId) {
    sendP2p({ type: 'BATTLE_LOCKSTEP_ABORT', battleId: state.activeBattle.battleId }).catch(() => {});
  }
  coopTeamBackdrop.classList.add('hidden');
  state.inCoopLockstep = false;
  state.activeBattle = null;
  resumeIntoSoloBattle();
});

document.getElementById('btnConfirmTeamReady').addEventListener('click', () => {
  if (!state.activeBattle) return;
  const chosen = collectChosenParty(state.localParty, state.activeBattle?.maxSlotsPerPlayer || 3);
  if (!chosen.length) return alert('Hãy chọn ít nhất 1 Pokémon còn máu để tham chiến!');
  triggerHaptic('medium');
  document.getElementById('peerTeamStatus').textContent = '✓ Bạn đã sẵn sàng — đang chờ đồng đội...';
  sendP2p({
    type: 'BATTLE_TEAM_SELECT',
    battleId: state.activeBattle.battleId,
    selectedParty: chosen,
    ready: true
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
    document.getElementById('saveStatusText').textContent = `Đã chốt Save trận ${battleId} (SHA: ${data.sha256?.slice(0, 8) || data.postApplySha256?.slice(0, 8)}).`;
  }
}

function refreshAudioAfterVisibilityChange() {
  resetAudioBuffer();
  lastRafTime = 0;
  frameAccumMs = 0;
  if (document.hidden || appInBackground) {
    if (audioCtx && audioCtx.state === 'running') audioCtx.suspend().catch(() => {});
  } else if (audioCtx && audioEnabled) {
    ensureAudioRunning();
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && !state.loadingBusy) finishGameSave();
  refreshAudioAfterVisibilityChange();
  sendP2p({ type: 'APP_STATE', inBackground: document.hidden }).catch(() => {});
});
window.__onAppLifecycle = (st) => {
  appInBackground = st === 'background';
  if (appInBackground && !state.loadingBusy) finishGameSave();
  refreshAudioAfterVisibilityChange();
  sendP2p({ type: 'APP_STATE', inBackground: appInBackground }).catch(() => {});
};
