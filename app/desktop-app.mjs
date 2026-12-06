import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  CoopRoomHost,
  CoopRoomClient,
  listNetworkEndpoints,
  startLanDiscoveryListener,
  DEFAULT_TCP_PORT,
  EXPECTED_BASE_ROM_SHA256
} from '../src/net/p2p-room-engine.mjs';
import { dsvToSav, savToDsv, detectSaveFormat, saveRawSha256 } from '../src/save/save-converter.mjs';
import { AtomicBattleLedger } from '../src/save/atomic-battle-ledger.mjs';
import { applyBpsPatch, sha256Hex } from '../src/rom/bps-patcher.mjs';
import { applyDynamicBoundlessCoopPatchToFile, applyVietnameseVpackInPlace } from '../src/rom/dynamic-coop-patcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const CORE_DIR = path.join(ROOT_DIR, 'src', 'core', 'desmume');
const RUNTIME_DIR = path.join(ROOT_DIR, 'runtime');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.bps': 'application/octet-stream'
};

/**
 * Starts a local native-bridged Boundless Co-op App instance.
 * Each player's device runs its own local process (or native iOS WKWebView + Network.framework app),
 * communicating peer-to-peer over TCP/UDP sockets (Same Wi-Fi, Radmin/ZeroTier/Tailscale VPN, or Port-Forward).
 */
export async function startDesktopAppInstance(opts = {}) {
  const profileId = opts.profileId || process.env.BB2_PROFILE || 'player1';
  const uiPort = Number(opts.uiPort || process.env.BB2_UI_PORT || 4101);
  const defaultP2pPort = Number(opts.p2pPort || process.env.BB2_P2P_PORT || DEFAULT_TCP_PORT);
  const autoOpenWindow = opts.openWindow ?? (process.argv.includes('--open'));

  const profileDir = path.join(RUNTIME_DIR, 'profiles', profileId);
  fs.mkdirSync(profileDir, { recursive: true });
  const ledger = new AtomicBattleLedger(path.join(profileDir, 'ledger'));

  const placeMap = (() => {
    try {
      const zones = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'artifacts', 'all-zones.json'), 'utf8'));
      return new Map(zones.map(z => [z.zoneId, z.placeName]));
    } catch {
      return new Map();
    }
  })();

  let hostInstance = null;
  let clientInstance = null;
  const sseClients = new Set();

  const discovery = startLanDiscoveryListener(undefined, (entry, allRooms) => {
    broadcastUiEvent('lan_rooms', { rooms: allRooms });
  });

  function broadcastUiEvent(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch {}
    }
  }

  function wireClientEvents(client) {
    const forward = (type) => (msg) => broadcastUiEvent('p2p_event', { p2pType: type, msg });
    client.on('welcome', forward('WELCOME'));
    client.on('rejected', forward('REJECT'));
    client.on('disconnected', () => broadcastUiEvent('p2p_event', { p2pType: 'DISCONNECTED', msg: {} }));
    client.on('message', (msg) => {
      broadcastUiEvent('p2p_event', { p2pType: msg.type, msg });
    });
  }

  async function readJsonBody(req) {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw ? JSON.parse(raw) : {};
  }

  function resolveSavePath() {
    const pSave = path.join(profileDir, 'BoundlessBlack2.dsv');
    if (!fs.existsSync(pSave)) {
      const seedFixture = path.join(ROOT_DIR, 'fixtures', 'saves', 'p1-solo-verified.dsv');
      if (opts.seedFromFixture && fs.existsSync(seedFixture)) {
        fs.copyFileSync(seedFixture, pSave);
      }
    }
    return pSave;
  }

  let cachedRomInfo = null;
  let cachedSpriteIdx = null;
  function readDesktopOverworldBtx(btxIndex) {
    if (!Number.isInteger(btxIndex) || btxIndex < 0 || btxIndex > 5000) return null;
    const rootFiles = fs.readdirSync(ROOT_DIR).filter(f => f.toLowerCase().endsWith('.nds')).sort().reverse();
    if (!rootFiles.length) return null;
    const srcRom = path.join(ROOT_DIR, rootFiles[0]);
    if (!cachedSpriteIdx || cachedSpriteIdx.romPath !== srcRom) {
      const fd = fs.openSync(srcRom, 'r');
      try {
        const hdr = Buffer.alloc(0x200);
        fs.readSync(fd, hdr, 0, 0x200, 0);
        const fntOff = hdr.readUInt32LE(0x40), fntSz = hdr.readUInt32LE(0x44);
        const fatOff = hdr.readUInt32LE(0x48), fatSz = hdr.readUInt32LE(0x4C);
        const fnt = Buffer.alloc(fntSz), fat = Buffer.alloc(fatSz);
        fs.readSync(fd, fnt, 0, fntSz, fntOff);
        fs.readSync(fd, fat, 0, fatSz, fatOff);
        // Resolve NitroFS a/0/4/8
        const totalDirs = fnt.readUInt16LE(6);
        const dirs = new Map();
        for (let i = 0; i < totalDirs; i++) {
          dirs.set(0xF000 + i, { subOff: fnt.readUInt32LE(i * 8), firstId: fnt.readUInt16LE(i * 8 + 4), name: '', children: [], files: [] });
        }
        for (const d of dirs.values()) {
          let p = d.subOff, fid = d.firstId;
          while (p < fnt.length) {
            const tl = fnt[p++]; if (tl === 0) break;
            const isDir = (tl & 0x80) !== 0, len = tl & 0x7F;
            const name = fnt.subarray(p, p + len).toString('ascii'); p += len;
            if (isDir) {
              const sid = fnt.readUInt16LE(p); p += 2;
              if (dirs.has(sid)) { dirs.get(sid).name = name; d.children.push(sid); }
            } else { d.files.push([name, fid++]); }
          }
        }
        let targetFid = -1;
        const walk = (id, pref) => {
          const d = dirs.get(id); if (!d) return;
          const cur = d.name ? (pref ? `${pref}/${d.name}` : d.name) : pref;
          for (const [fn, fid] of d.files) { if ((cur ? `${cur}/${fn}` : fn) === 'a/0/4/8') targetFid = fid; }
          for (const cid of d.children) walk(cid, cur);
        };
        walk(0xF000, '');
        if (targetFid < 0) return null;
        const narcStart = fat.readUInt32LE(targetFid * 8);
        const nh = Buffer.alloc(28);
        fs.readSync(fd, nh, 0, 28, narcStart);
        const btafSize = nh.readUInt32LE(0x14), count = nh.readUInt32LE(0x18);
        const btaf = Buffer.alloc(count * 8);
        fs.readSync(fd, btaf, 0, count * 8, narcStart + 0x1C);
        const btnfHdr = Buffer.alloc(8);
        const btnfOff = narcStart + 0x10 + btafSize;
        fs.readSync(fd, btnfHdr, 0, 8, btnfOff);
        const gmifDataBase = btnfOff + btnfHdr.readUInt32LE(4) + 8;
        cachedSpriteIdx = { romPath: srcRom, gmifDataBase, count, btaf };
      } finally {
        fs.closeSync(fd);
      }
    }
    if (btxIndex >= cachedSpriteIdx.count) return null;
    const s = cachedSpriteIdx.btaf.readUInt32LE(btxIndex * 8);
    const e = cachedSpriteIdx.btaf.readUInt32LE(btxIndex * 8 + 4);
    if (e <= s || (e - s) > 262144) return null;
    const out = Buffer.allocUnsafe(e - s);
    const fd = fs.openSync(cachedSpriteIdx.romPath, 'r');
    fs.readSync(fd, out, 0, e - s, cachedSpriteIdx.gmifDataBase + s);
    fs.closeSync(fd);
    return out;
  }
  function readDesktopRomVersionTag(romPath) {
    try {
      const fd = fs.openSync(romPath, 'r');
      const hdr = Buffer.alloc(0x160);
      fs.readSync(fd, hdr, 0, 0x160, 0);
      fs.closeSync(fd);
      const crc = hdr.readUInt16LE(0x15E);
      if (crc === 0x6A5B) return 'v108';
      if (crc === 0x5AB2) return 'v109';
      return 'crc' + crc.toString(16).padStart(4, '0');
    } catch {
      return 'unknown';
    }
  }
  function resolveDesktopRom(useRaw = false, useVi = true) {
    const rootFiles = fs.readdirSync(ROOT_DIR).filter(f => f.toLowerCase().endsWith('.nds')).sort().reverse();
    if (!rootFiles.length) return null;
    const srcRom = path.join(ROOT_DIR, rootFiles[0]);
    const st = fs.statSync(srcRom);
    const romVersion = readDesktopRomVersionTag(srcRom);
    const baseName = path.basename(rootFiles[0], path.extname(rootFiles[0]));
    const vpackPath = path.join(ROOT_DIR, 'patches', 'boundless-black-2-vi.vpack');
    const hasVpack = useVi && fs.existsSync(vpackPath);

    if (useRaw && !hasVpack) {
      return {
        sig: `${rootFiles[0]}|${romVersion}|raw|en`,
        targetPath: srcRom,
        name: `${baseName} (ROM gốc)`,
        fileSize: st.size,
        bootSize: st.size,
        mode: 'base-rom',
        romVersion
      };
    }

    const vpSize = hasVpack ? fs.statSync(vpackPath).size : 0;
    const variant = `${useRaw ? 'raw' : 'coop'}-${hasVpack ? 'vi' : 'en'}`;
    const sig = `${rootFiles[0]}|${st.size}|${Math.floor(st.mtimeMs)}|${romVersion}|${vpSize}|${variant}|v260`;
    if (cachedRomInfo && cachedRomInfo.sig === sig && fs.existsSync(cachedRomInfo.targetPath)) {
      return cachedRomInfo;
    }

    fs.mkdirSync(path.join(ROOT_DIR, 'artifacts'), { recursive: true });
    const cachedTarget = path.join(ROOT_DIR, 'artifacts', `${baseName}-${variant}.nds`);
    const metaFile = `${cachedTarget}.meta`;
    if (!fs.existsSync(cachedTarget) || !fs.existsSync(metaFile) || fs.readFileSync(metaFile, 'utf8') !== sig) {
      if (useRaw) {
        fs.copyFileSync(srcRom, cachedTarget);
      } else {
        applyDynamicBoundlessCoopPatchToFile(srcRom, cachedTarget);
      }
      if (hasVpack) {
        applyVietnameseVpackInPlace(cachedTarget, vpackPath);
      }
      fs.writeFileSync(metaFile, sig);
    }

    const targetPath = fs.existsSync(cachedTarget) ? cachedTarget : srcRom;
    const fileSize = fs.statSync(targetPath).size;
    const tag = [useRaw ? 'ROM gốc' : 'Co-op', hasVpack ? 'Tiếng Việt' : null].filter(Boolean).join(' · ');

    cachedRomInfo = {
      sig,
      targetPath,
      name: `${baseName} (${tag})`,
      fileSize,
      bootSize: fileSize,
      mode: variant,
      romVersion
    };
    return cachedRomInfo;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${uiPort}`);

    // SSE stream for real-time P2P socket events -> local UI
    if (url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });
      res.write(`event: init\ndata: ${JSON.stringify({
        profileId,
        defaultP2pPort,
        endpoints: listNetworkEndpoints(hostInstance?.port || defaultP2pPort),
        lanRooms: discovery.getRooms(),
        connected: !!clientInstance?.connected,
        hosting: !!hostInstance,
        roomState: clientInstance?.roomState || null
      })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (url.pathname === '/api/network-info' && req.method === 'GET') {
      const p = Number(url.searchParams.get('port') || hostInstance?.port || defaultP2pPort);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        profileId,
        hosting: !!hostInstance,
        hostPort: hostInstance?.port || null,
        endpoints: listNetworkEndpoints(p),
        lanRooms: discovery.getRooms(),
        zoneNames: Object.fromEntries(placeMap)
      }));
      return;
    }

    if (url.pathname === '/api/rom-meta' && req.method === 'GET') {
      const info = resolveDesktopRom(url.searchParams.get('raw') === '1', url.searchParams.get('lang') !== 'en');
      if (!info) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'LOCAL_ROM_NOT_FOUND' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name: info.name, fileSize: info.fileSize, bootSize: info.bootSize, mode: info.mode, romVersion: info.romVersion }));
      return;
    }

    if (url.pathname === '/api/rom-chunk' && req.method === 'GET') {
      const info = resolveDesktopRom(url.searchParams.get('raw') === '1', url.searchParams.get('lang') !== 'en');
      if (!info) {
        res.writeHead(404);
        res.end();
        return;
      }
      const offset = Number(url.searchParams.get('offset') || 0);
      const reqLen = Number(url.searchParams.get('length') || 16777216);
      const actualLen = Math.max(0, Math.min(reqLen, info.bootSize - offset));
      const buf = Buffer.allocUnsafe(actualLen);
      const fd = fs.openSync(info.targetPath, 'r');
      fs.readSync(fd, buf, 0, actualLen, offset);
      fs.closeSync(fd);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
      res.end(buf);
      return;
    }

    if (url.pathname === '/api/rom-sprite' && req.method === 'GET') {
      const btx = Number(url.searchParams.get('btx') ?? -1);
      const data = readDesktopOverworldBtx(btx);
      if (!data) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': data.length,
        'Cache-Control': 'public, max-age=86400'
      });
      res.end(data);
      return;
    }

    if (url.pathname === '/api/rom-battle-back' && req.method === 'GET') {
      const gender = url.searchParams.get('gender') === '1' ? 1 : 0;
      const rootFiles = fs.readdirSync(ROOT_DIR).filter(f => f.toLowerCase().endsWith('.nds')).sort().reverse();
      if (!rootFiles.length) { res.writeHead(404); res.end(); return; }
      try {
        const { openRom, parseNarc } = await import('../tools/narc.mjs');
        const rom = openRom(path.join(ROOT_DIR, rootFiles[0]));
        const a072 = parseNarc(rom.readFileByPath('a/0/7/2'));
        rom.close();
        const ncgr = a072[gender === 1 ? 9 : 1];
        const nclr = a072[gender === 1 ? 15 : 7];
        const hdr = Buffer.alloc(4);
        hdr.writeUInt32LE(ncgr.length, 0);
        const packed = Buffer.concat([hdr, ncgr, nclr]);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': packed.length, 'Cache-Control': 'public, max-age=86400' });
        res.end(packed);
      } catch {
        res.writeHead(404); res.end();
      }
      return;
    }

    // Stream workspace ROM copy (auto-applying Co-op .bps patch on copy if enabled, keeping original ROM untouched!)
    if (url.pathname === '/api/local-rom' && req.method === 'GET') {
      const usePatched = url.searchParams.get('patched') !== '0';
      const patchedCopy = path.join(ROOT_DIR, 'artifacts', 'Boundless Black 2 v1.0.8-coop.nds');
      const baseRom = path.join(ROOT_DIR, 'Boundless Black 2 v1.0.8.nds');
      const targetPath = (usePatched && fs.existsSync(patchedCopy)) ? patchedCopy : baseRom;
      if (!fs.existsSync(targetPath)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'LOCAL_ROM_NOT_FOUND' }));
        return;
      }
      const stat = fs.statSync(targetPath);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': stat.size,
        'X-Rom-Mode': targetPath === patchedCopy ? 'coop-patched-copy' : 'base-rom'
      });
      fs.createReadStream(targetPath).pipe(res);
      return;
    }

    // Load or save profile's independent .dsv / .sav
    if (url.pathname === '/api/save' && req.method === 'GET') {
      const fmt = url.searchParams.get('format') || 'dsv';
      const savePath = resolveSavePath();
      if (!fs.existsSync(savePath)) {
        res.writeHead(204);
        res.end();
        return;
      }
      const rawFile = fs.readFileSync(savePath);
      const outBuf = fmt === 'sav' ? dsvToSav(rawFile, true) : savToDsv(rawFile, 1048576);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${profileId}-BoundlessBlack2.${fmt === 'sav' ? 'sav' : 'dsv'}"`
      });
      res.end(outBuf);
      return;
    }

    if (url.pathname === '/api/save' && req.method === 'POST') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const bodyBuf = Buffer.concat(chunks);
      if (bodyBuf.length >= 524288) {
        const normalizedDsv = savToDsv(bodyBuf, 1048576);
        const savePath = resolveSavePath();
        const tmp = `${savePath}.tmp`;
        fs.writeFileSync(tmp, normalizedDsv);
        fs.renameSync(tmp, savePath);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sha256: saveRawSha256(normalizedDsv), bytes: normalizedDsv.length }));
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'INVALID_SAVE_SIZE', bytes: bodyBuf.length }));
      }
      return;
    }

    // Host a P2P Room directly on this device (0.0.0.0:<port>)
    if (url.pathname === '/api/room/host' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        if (clientInstance) { clientInstance.leave(); clientInstance = null; }
        if (hostInstance) { await hostInstance.stop(); hostInstance = null; }

        const listenPort = Number(body.port || defaultP2pPort);
        hostInstance = new CoopRoomHost({
          roomName: body.roomName || `Phòng của ${body.playerName || profileId}`,
          port: listenPort
        });
        const started = await hostInstance.start();

        clientInstance = new CoopRoomClient({
          name: body.playerName || profileId,
          backupPort: started.port
        });
        clientInstance.role = 'host';
        wireClientEvents(clientInstance);
        const welcome = await clientInstance.connect({ host: '127.0.0.1', port: started.port });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, host: started, welcome }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    // Join a P2P Room by Room Code or IP:Port (LAN / Wi-Fi / Radmin / ZeroTier / Tailscale / Port-Forward)
    if (url.pathname === '/api/room/join' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        if (clientInstance) { clientInstance.leave(); clientInstance = null; }
        if (hostInstance) { await hostInstance.stop(); hostInstance = null; }

        clientInstance = new CoopRoomClient({
          name: body.playerName || profileId
        });
        wireClientEvents(clientInstance);
        const welcome = await clientInstance.connect(body.codeOrEndpoint);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, welcome, target: `${clientInstance.targetHost}:${clientInstance.targetPort}` }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: err.code || 'CONNECT_FAILED', error: err.message }));
      }
      return;
    }

    if (url.pathname === '/api/room/leave' && req.method === 'POST') {
      if (clientInstance) { clientInstance.leave(); clientInstance = null; }
      if (hostInstance) { await hostInstance.stop(); hostInstance = null; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Forward Overworld / Battle Co-op messages over TCP P2P socket
    if (url.pathname === '/api/room/send' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const sent = clientInstance ? clientInstance.send(body) : false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: sent }));
      return;
    }

    // Two-phase Atomic Battle Result Ledger commit endpoint
    if (url.pathname === '/api/battle/commit-save' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const savePath = resolveSavePath();
        if (body.dsvBase64) {
          const dsvBuf = Buffer.from(body.dsvBase64, 'base64');
          ledger.recordResultReceived(profileId, fs.existsSync(savePath) ? savePath : (fs.writeFileSync(savePath, dsvBuf), savePath), body.battleId, body.receipt);
          const committed = ledger.commitAndVerifySave(profileId, body.battleId, () => savToDsv(dsvBuf, 1048576));
          clientInstance?.send({ type: 'BATTLE_SAVE_COMMITTED', battleId: body.battleId, sha256: committed.postApplySha256 });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...committed }));
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'MISSING_DSV_DATA' }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    // Serve bundled BPS1 Co-op patch from patches/
    if (url.pathname.startsWith('/patches/')) {
      const rel = url.pathname.slice('/patches/'.length);
      const patchesDir = path.join(ROOT_DIR, 'patches');
      const safePath = path.resolve(patchesDir, rel);
      if (safePath.startsWith(patchesDir) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        fs.createReadStream(safePath).pipe(res);
        return;
      }
    }

    // Serve GPL-2.0 DeSmuME WASM core files from src/core/desmume/
    if (url.pathname.startsWith('/core/')) {
      const rel = url.pathname.slice('/core/'.length);
      const safePath = path.resolve(CORE_DIR, rel);
      if (safePath.startsWith(CORE_DIR) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
        const ext = path.extname(safePath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        fs.createReadStream(safePath).pipe(res);
        return;
      }
    }

    // Serve sharedsrc modules needed in browser
    if (url.pathname.startsWith('/shared/')) {
      const rel = url.pathname.slice('/shared/'.length);
      const srcRoot = path.join(ROOT_DIR, 'src');
      const safePath = path.resolve(srcRoot, rel);
      if (safePath.startsWith(srcRoot) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
        const ext = path.extname(safePath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/javascript; charset=utf-8' });
        fs.createReadStream(safePath).pipe(res);
        return;
      }
    }

    // Serve static UI files from app/public/
    const relUrl = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const filePath = path.resolve(PUBLIC_DIR, relUrl);
    if (filePath.startsWith(PUBLIC_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(uiPort, '127.0.0.1', () => resolve());
  });

  const localAppUrl = `http://127.0.0.1:${uiPort}`;
  if (autoOpenWindow && process.platform === 'win32') {
    const edgePaths = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ];
    const exe = edgePaths.find(p => fs.existsSync(p));
    if (exe) {
      spawn(exe, [`--app=${localAppUrl}`, `--window-size=980,860`, `--user-data-dir=${path.join(profileDir, 'window-profile')}`], {
        detached: true,
        stdio: 'ignore'
      }).unref();
    }
  }

  return {
    profileId,
    uiPort,
    localAppUrl,
    async close() {
      discovery.close();
      if (clientInstance) clientInstance.leave();
      if (hostInstance) await hostInstance.stop();
      server.closeAllConnections?.();
      await new Promise(r => server.close(() => r()));
    }
  };
}

if (process.argv[1] && process.argv[1].endsWith('desktop-app.mjs')) {
  const args = process.argv.slice(2);
  const getArg = (flag, fallback) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const profileId = getArg('--profile', 'player1');
  const uiPort = Number(getArg('--port', '4101'));
  const p2pPort = Number(getArg('--p2p-port', String(DEFAULT_TCP_PORT)));

  startDesktopAppInstance({ profileId, uiPort, p2pPort }).then((inst) => {
    console.log(`[Boundless Co-op App] Profile="${inst.profileId}" ready at ${inst.localAppUrl} (Default P2P TCP Port: ${p2pPort})`);
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
