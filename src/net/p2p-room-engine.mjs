import net from 'node:net';
import dgram from 'node:dgram';
import os from 'node:os';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export const PROTOCOL_VERSION = 'bb2-coop-p2p-v1';
export const EXPECTED_BASE_ROM_SHA256 = 'dccaf33cf2cc2585b2a0d097adc0a919725f3e3d8682f2622fe48d2c2b7ab711';
export const EXPECTED_BASE_ROM_SHA256_V109 = '842e8504399baa7b73114fe6d5653d5235f4564ff76d8c04ce0439b61767cc6b';
export const SUPPORTED_BASE_ROM_SHA256 = new Set([EXPECTED_BASE_ROM_SHA256, EXPECTED_BASE_ROM_SHA256_V109]);
export const DEFAULT_TCP_PORT = 7777;
export const DEFAULT_UDP_DISCOVERY_PORT = 7778;
export const MAX_ACTIVE_PLAYERS = 3;

/**
 * Enumerate all IPv4 LAN & VPN interfaces (Wi-Fi, Ethernet, Radmin VPN 26.x, Tailscale 100.x, ZeroTier, WireGuard).
 */
export function listNetworkEndpoints(port = DEFAULT_TCP_PORT) {
  const nets = os.networkInterfaces();
  const out = [];
  for (const [ifName, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const a of addrs) {
      if (a.family !== 'IPv4' || a.internal) continue;
      let kind = 'LAN / Wi-Fi';
      const nLow = ifName.toLowerCase();
      if (a.address.startsWith('26.') || nLow.includes('radmin')) {
        kind = 'Radmin VPN';
      } else if (a.address.startsWith('100.') || nLow.includes('tailscale')) {
        kind = 'Tailscale VPN';
      } else if (nLow.includes('zerotier') || nLow.includes('zt')) {
        kind = 'ZeroTier VPN';
      } else if (nLow.includes('wg') || nLow.includes('wireguard') || nLow.includes('tun') || nLow.includes('tap')) {
        kind = 'VPN Tunnel';
      }
      // Compute directed subnet broadcast
      const ipParts = a.address.split('.').map(Number);
      const maskParts = (a.netmask || '255.255.255.0').split('.').map(Number);
      const bcast = ipParts.map((oct, idx) => (oct | (~maskParts[idx] & 0xFF))).join('.');
      out.push({
        interface: ifName,
        kind,
        ip: a.address,
        port,
        endpoint: `${a.address}:${port}`,
        broadcast: bcast,
        roomCode: encodeRoomCode(a.address, port)
      });
    }
  }
  return out;
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function bytesToBase32(buf) {
  let bits = 0;
  let val = 0;
  let out = '';
  for (const b of buf) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += CROCKFORD[(val << (5 - bits)) & 31];
  return out;
}

function base32ToBytes(str) {
  const clean = str.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  let bits = 0;
  let val = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = CROCKFORD.indexOf(ch);
    if (idx < 0) throw new Error(`Invalid character in room code: ${ch}`);
    val = (val << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((val >>> (bits - 8)) & 0xFF);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/**
 * Compact 10-char Room Code encoding IPv4 (4B) + Port (2B) + Checksum (1B): e.g. "K9X4P-2M8Q17"
 */
export function encodeRoomCode(ip, port, pinByte = 0x5A) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) {
    throw new Error(`Invalid IPv4 address: ${ip}`);
  }
  const buf = Buffer.alloc(7);
  buf[0] = parts[0];
  buf[1] = parts[1];
  buf[2] = parts[2];
  buf[3] = parts[3];
  buf.writeUInt16BE(port, 4);
  buf[6] = (buf[0] ^ buf[1] ^ buf[2] ^ buf[3] ^ buf[4] ^ buf[5] ^ pinByte) & 0xFF;
  const b32 = bytesToBase32(buf);
  return `${b32.slice(0, 6)}-${b32.slice(6)}`;
}

/**
 * Parse either a Room Code ("XXXXXX-XXXXXX") OR direct "IP:Port" / "hostname:Port".
 */
export function parseConnectTarget(input, defaultPort = DEFAULT_TCP_PORT, expectedPinByte = 0x5A) {
  const trimmed = String(input || '').trim();
  if (!trimmed) throw new Error('EMPTY_CODE');

  // Direct IP:Port or Host:Port
  if (trimmed.includes('.') || trimmed.includes(':')) {
    const [hostPart, portPart] = trimmed.split(':');
    const port = portPart ? Number(portPart) : defaultPort;
    if (!hostPart || Number.isNaN(port) || port < 1 || port > 65535) {
      throw new Error('INVALID_ENDPOINT');
    }
    return { host: hostPart, port, via: 'endpoint' };
  }

  // Encoded Room Code
  let buf;
  try {
    buf = base32ToBytes(trimmed);
  } catch {
    throw new Error('INVALID_ROOM_CODE');
  }
  if (buf.length < 7) throw new Error('INVALID_ROOM_CODE');
  const chk = (buf[0] ^ buf[1] ^ buf[2] ^ buf[3] ^ buf[4] ^ buf[5] ^ expectedPinByte) & 0xFF;
  if (buf[6] !== chk) throw new Error('INVALID_ROOM_CODE_CHECKSUM');

  const host = `${buf[0]}.${buf[1]}.${buf[2]}.${buf[3]}`;
  const port = buf.readUInt16BE(4);
  if (port < 1 || port > 65535) throw new Error('INVALID_ROOM_CODE');
  return { host, port, via: 'room_code' };
}

/**
 * Line-delimited JSON framing over TCP socket.
 */
function attachJsonStream(socket, onMessage, onError) {
  let buf = '';
  socket.setNoDelay(true);
  socket.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        onMessage(JSON.parse(line));
      } catch (err) {
        onError?.(err);
      }
    }
  });
}

function sendJson(socket, payload) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  socket.write(JSON.stringify(payload) + '\n');
  return true;
}

/**
 * Authoritative P2P Room Host (runs right inside Player 1's phone/desktop app).
 */
export class CoopRoomHost extends EventEmitter {
  constructor(options = {}) {
    super();
    this.roomName = options.roomName || 'Boundless Co-op';
    this.port = options.port ?? DEFAULT_TCP_PORT;
    this.discoveryPort = options.discoveryPort ?? DEFAULT_UDP_DISCOVERY_PORT;
    this.enableDiscovery = options.enableDiscovery !== false;
    this.romSha256 = options.romSha256 || EXPECTED_BASE_ROM_SHA256;
    this.reconnectGraceMs = options.reconnectGraceMs ?? 45000;
    this.inviteTimeoutMs = options.inviteTimeoutMs ?? 20000;

    this.roomId = options.roomId || crypto.randomBytes(4).toString('hex').toUpperCase();
    this.epoch = options.epoch || 1;
    this.seq = 0;

    // Map<playerId, PlayerRecord>
    this.players = new Map();
    // Pending invites & active authoritative battle state
    this.pendingInvite = null;
    this.activeBattle = null;
    this.completedBattles = new Map(); // battleId -> final result receipt (idempotent replay)

    this.server = null;
    this.udpSocket = null;
    this.beaconTimer = null;
    this.cleanupTimer = null;
  }

  async start() {
    this.server = net.createServer((socket) => this._handleConnection(socket));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, '0.0.0.0', () => {
        this.port = this.server.address().port;
        resolve();
      });
    });

    if (this.enableDiscovery) {
      try {
        this.udpSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        this.udpSocket.on('error', () => {});
        this.udpSocket.bind(0, () => {
          this.udpSocket.setBroadcast(true);
        });
        this.beaconTimer = setInterval(() => this._broadcastDiscoveryBeacon(), 1500);
      } catch {
        // Non-fatal if UDP broadcast is restricted
      }
    }

    this.cleanupTimer = setInterval(() => this._tickMaintenance(), 1000);
    return {
      roomId: this.roomId,
      port: this.port,
      endpoints: listNetworkEndpoints(this.port)
    };
  }

  async stop() {
    if (this.beaconTimer) clearInterval(this.beaconTimer);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    if (this.udpSocket) {
      try { this.udpSocket.close(); } catch {}
    }
    for (const p of this.players.values()) {
      if (p.socket && !p.socket.destroyed) p.socket.destroy();
    }
    if (this.server) {
      await new Promise(r => this.server.close(() => r()));
    }
  }

  _broadcastDiscoveryBeacon() {
    if (!this.udpSocket) return;
    const endpoints = listNetworkEndpoints(this.port);
    const activeCount = [...this.players.values()].filter(p => p.role !== 'waiting').length;
    for (const ep of endpoints) {
      const msg = Buffer.from(JSON.stringify({
        type: 'BB2_COOP_BEACON',
        protocolVersion: PROTOCOL_VERSION,
        roomId: this.roomId,
        roomName: this.roomName,
        hostIp: ep.ip,
        port: this.port,
        roomCode: ep.roomCode,
        kind: ep.kind,
        activePlayers: activeCount,
        maxPlayers: MAX_ACTIVE_PLAYERS,
        inBattle: !!this.activeBattle
      }));
      this.udpSocket.send(msg, this.discoveryPort, ep.broadcast, () => {});
      this.udpSocket.send(msg, this.discoveryPort, '255.255.255.255', () => {});
    }
  }

  _nextFreeSlot() {
    const used = new Set();
    for (const p of this.players.values()) {
      if (p.slot !== null && p.role !== 'waiting') used.add(p.slot);
    }
    for (let s = 0; s < MAX_ACTIVE_PLAYERS; s++) {
      if (!used.has(s)) return s;
    }
    return null;
  }

  _serializeRoomState() {
    const members = [...this.players.values()].map(p => ({
      playerId: p.playerId,
      name: p.name,
      slot: p.slot,
      role: p.role, // 'host' | 'guest' | 'waiting'
      connected: p.connected,
      inBackground: p.inBackground,
      backupPort: p.backupPort || null,
      remoteIp: p.remoteIp || null,
      overworld: p.overworld,
      progression: p.progression,
      partySummary: p.partySummary
    }));
    return {
      roomId: this.roomId,
      roomName: this.roomName,
      epoch: this.epoch,
      seq: ++this.seq,
      inBattle: !!this.activeBattle,
      battleSummary: this.activeBattle ? {
        battleId: this.activeBattle.battleId,
        phase: this.activeBattle.phase,
        kind: this.activeBattle.kind,
        mode: this.activeBattle.mode,
        turn: this.activeBattle.turn,
        participants: this.activeBattle.participants
      } : null,
      members
    };
  }

  _broadcast(payload, excludePlayerId = null) {
    for (const p of this.players.values()) {
      if (p.playerId === excludePlayerId) continue;
      if (p.connected && p.socket) sendJson(p.socket, payload);
    }
  }

  _broadcastRoomSnapshot(reason = 'update') {
    const snapshot = this._serializeRoomState();
    this._broadcast({ type: 'ROOM_SNAPSHOT', reason, room: snapshot });
    this.emit('room_snapshot', snapshot, reason);
  }

  _handleConnection(socket) {
    let boundPlayerId = null;
    const remoteIp = (socket.remoteAddress || '').replace(/^::ffff:/, '');

    attachJsonStream(socket, (msg) => {
      if (msg.type === 'HELLO') {
        if (msg.protocolVersion !== PROTOCOL_VERSION) {
          sendJson(socket, { type: 'REJECT', code: 'VERSION_MISMATCH', message: `Khác phiên bản giao thức (${msg.protocolVersion} != ${PROTOCOL_VERSION})` });
          socket.end();
          return;
        }
        if (msg.romSha256 && msg.romSha256 !== this.romSha256 && !SUPPORTED_BASE_ROM_SHA256.has(msg.romSha256)) {
          sendJson(socket, { type: 'REJECT', code: 'ROM_HASH_MISMATCH', message: 'Khác phiên bản ROM Boundless Black 2 (chỉ hỗ trợ v1.0.8 / v1.0.9)' });
          socket.end();
          return;
        }

        // Check reconnect with existing playerId + playerToken
        if (msg.playerId && msg.playerToken && this.players.has(msg.playerId)) {
          const existing = this.players.get(msg.playerId);
          if (existing.playerToken === msg.playerToken) {
            if (existing.socket && !existing.socket.destroyed && existing.socket !== socket) {
              existing.socket.destroy();
            }
            existing.socket = socket;
            existing.connected = true;
            existing.inBackground = false;
            existing.disconnectedAt = null;
            existing.remoteIp = remoteIp;
            existing.backupPort = msg.backupPort || existing.backupPort;
            boundPlayerId = existing.playerId;

            sendJson(socket, {
              type: 'WELCOME',
              reconnected: true,
              playerId: existing.playerId,
              playerToken: existing.playerToken,
              slot: existing.slot,
              role: existing.role,
              room: this._serializeRoomState(),
              activeBattle: this.activeBattle ? this._sanitizeBattleForPlayer(existing.playerId) : null
            });
            this._broadcastRoomSnapshot('player_reconnected');
            return;
          }
        }

        // New joiner: prune disconnected non-host ghosts before enforcing capacity so force-quit guests can always rejoin!
        if (this.players.size >= MAX_ACTIVE_PLAYERS) {
          for (const [gid, gp] of [...this.players.entries()]) {
            if (!gp.connected && gp.role !== 'host') this.players.delete(gid);
          }
        }
        if (this.players.size >= MAX_ACTIVE_PLAYERS) {
          sendJson(socket, { type: 'REJECT', code: 'ROOM_FULL', message: 'Phòng đã đủ tối đa 3 người chơi.' });
          socket.end();
          return;
        }

        const playerId = msg.playerId || ('P-' + crypto.randomBytes(3).toString('hex').toUpperCase());
        const playerToken = crypto.randomBytes(12).toString('hex');
        const midBattle = !!this.activeBattle;
        const freeSlot = midBattle ? null : this._nextFreeSlot();
        if (!midBattle && freeSlot === null) {
          sendJson(socket, { type: 'REJECT', code: 'ROOM_FULL', message: 'Phòng đã đủ tối đa 3 người chơi.' });
          socket.end();
          return;
        }

        const isFirstHost = this.players.size === 0 && !!msg.isLocalHost;
        const role = midBattle ? 'waiting' : (isFirstHost ? 'host' : 'guest');

        const record = {
          playerId,
          playerToken,
          name: String(msg.name || `Trainer ${this.players.size + 1}`).slice(0, 16),
          slot: freeSlot,
          role,
          connected: true,
          inBackground: false,
          disconnectedAt: null,
          remoteIp,
          backupPort: msg.backupPort || null,
          socket,
          overworld: msg.overworld || {
            zoneId: -1,
            placeName: 'Loading',
            x: 0,
            y: 0,
            z: 0,
            dir: 1,
            moving: false,
            gender: 0,
            storyPhase: 0,
            inBattle: false
          },
          progression: msg.progression || { badges: 0, difficulty: 'Normal', eligibleZones: [] },
          partySummary: msg.partySummary || []
        };

        this.players.set(playerId, record);
        boundPlayerId = playerId;

        sendJson(socket, {
          type: 'WELCOME',
          reconnected: false,
          playerId,
          playerToken,
          slot: record.slot,
          role: record.role,
          room: this._serializeRoomState(),
          queuedUntilBattleEnds: midBattle
        });
        this._broadcastRoomSnapshot(midBattle ? 'player_joined_waiting' : 'player_joined');
        return;
      }

      if (!boundPlayerId || !this.players.has(boundPlayerId)) return;
      const sender = this.players.get(boundPlayerId);
      this._handlePlayerMessage(sender, msg);
    });

    socket.on('close', () => {
      if (!boundPlayerId || !this.players.has(boundPlayerId)) return;
      const p = this.players.get(boundPlayerId);
      if (p.socket !== socket) return;
      p.connected = false;
      p.disconnectedAt = Date.now();
      this._onPlayerTemporarilyDisconnected(p);
      this._broadcastRoomSnapshot('player_disconnected');
    });

    socket.on('error', () => {});
  }

  _handlePlayerMessage(sender, msg) {
    switch (msg.type) {
      case 'LEAVE_ROOM': {
        this._removePlayerPermanently(sender.playerId, 'left_voluntarily');
        break;
      }

      case 'APP_STATE': {
        sender.inBackground = !!msg.inBackground;
        this._broadcastRoomSnapshot('app_state');
        break;
      }

      case 'OVERWORLD_STATE': {
        if (sender.role === 'waiting') return;
        sender.overworld = {
          ...sender.overworld,
          ...msg.overworld,
          updatedAt: Date.now()
        };
        if (msg.progression) sender.progression = { ...sender.progression, ...msg.progression };
        if (msg.partySummary) sender.partySummary = msg.partySummary;
        // Fast-path relay of overworld sprite positions to peers
        this._broadcast({
          type: 'PEER_OVERWORLD',
          playerId: sender.playerId,
          slot: sender.slot,
          name: sender.name,
          overworld: sender.overworld
        }, sender.playerId);
        break;
      }

      case 'BATTLE_INVITE_REQUEST': {
        this._handleBattleInviteRequest(sender, msg);
        break;
      }

      case 'BATTLE_INVITE_RESPONSE': {
        this._handleBattleInviteResponse(sender, msg);
        break;
      }

      case 'BATTLE_TEAM_SELECT': {
        this._handleBattleTeamSelect(sender, msg);
        break;
      }

      case 'BATTLE_STAGE_LOADED': {
        this._handleBattleStageLoaded(sender, msg);
        break;
      }

      case 'BATTLE_TURN_COMMAND': {
        this._handleBattleTurnCommand(sender, msg);
        break;
      }

      case 'BATTLE_SAVE_COMMITTED': {
        this._handleBattleSaveCommitted(sender, msg);
        break;
      }

      case 'BATTLE_INVITE_CANCEL': {
        if (this.pendingInvite && this.pendingInvite.initiatorId === sender.playerId) {
          const inv = this.pendingInvite;
          this.pendingInvite = null;
          for (const tid of inv.eligibleIds) {
            const target = this.players.get(tid);
            if (target?.socket) {
              sendJson(target.socket, { type: 'BATTLE_INVITE_EXPIRED', inviteId: inv.inviteId });
            }
          }
        }
        break;
      }

      case 'BATTLE_SNAPSHOT_BEGIN':
      case 'BATTLE_SNAPSHOT_CHUNK':
      case 'BATTLE_SNAPSHOT_END':
      case 'BATTLE_INPUT_SLICE':
      case 'BATTLE_CLIENT_ACTION': {
        const b = this.activeBattle;
        if (!b || b.battleId !== msg.battleId || !b.participants.includes(sender.playerId)) break;
        const fwd = { ...msg, fromPlayerId: sender.playerId };
        for (const pid of b.participants) {
          if (pid === sender.playerId) continue;
          const p = this.players.get(pid);
          if (p?.connected && p.socket) sendJson(p.socket, fwd);
        }
        break;
      }

      case 'BATTLE_LOCKSTEP_READY': {
        const b = this.activeBattle;
        if (!b || b.battleId !== msg.battleId || !b.participants.includes(sender.playerId)) break;
        if (!b.lockstepReady) b.lockstepReady = new Set();
        b.lockstepReady.add(sender.playerId);
        if (b.participants.every(pid => b.lockstepReady.has(pid))) {
          for (const pid of b.participants) {
            const p = this.players.get(pid);
            if (p?.connected && p.socket) {
              sendJson(p.socket, {
                type: 'BATTLE_LOCKSTEP_GO',
                battleId: b.battleId,
                participants: b.participants
              });
            }
          }
        }
        break;
      }

      case 'BATTLE_LOCKSTEP_ABORT': {
        const b = this.activeBattle;
        if (!b || !b.participants.includes(sender.playerId)) break;
        this._abortActiveBattle('PEER_ENDED', `${sender.name} đã rời khỏi chế độ đồng bộ trận đấu.`);
        break;
      }

      case 'BATTLE_CLIENT_FINISH': {
        const b = this.activeBattle;
        if (!b || b.battleId !== msg.battleId || !b.participants.includes(sender.playerId)) break;
        const outcome = msg.outcome || 'WIN';
        const expGained = Number(msg.expGained || 0);
        const perPlayerReceipts = {};
        for (const pid of b.participants) {
          perPlayerReceipts[pid] = {
            battleId: b.battleId,
            playerId: pid,
            outcome,
            expGained,
            capturedPokemonForSave: pid === sender.playerId ? (msg.capturedPokemon || []) : []
          };
        }
        const finalPayload = { battleId: b.battleId, outcome, expGained, perPlayerReceipts };
        this.completedBattles.set(b.battleId, finalPayload);
        for (const pid of b.participants) {
          const p = this.players.get(pid);
          if (p) p.overworld.inBattle = false;
          if (p?.socket) sendJson(p.socket, { type: 'BATTLE_FINAL_RESULT', ...finalPayload });
        }
        this.activeBattle = null;
        this._broadcastRoomSnapshot('battle_finished');
        break;
      }

      case 'BATTLE_FETCH_RESULT': {
        if (msg.battleId && this.completedBattles.has(msg.battleId)) {
          sendJson(sender.socket, {
            type: 'BATTLE_FINAL_RESULT',
            ...this.completedBattles.get(msg.battleId)
          });
        }
        break;
      }
    }
  }

  _handleBattleInviteRequest(initiator, msg) {
    if (initiator.role === 'waiting') {
      sendJson(initiator.socket, { type: 'BATTLE_INVITE_REJECTED', reason: 'WAITING_QUEUE' });
      return;
    }
    if (this.activeBattle) {
      sendJson(initiator.socket, { type: 'BATTLE_INVITE_REJECTED', reason: 'BATTLE_ALREADY_ACTIVE' });
      return;
    }
    // Simultaneous / duplicate invite check
    if (this.pendingInvite) {
      if (this.pendingInvite.initiatorId === initiator.playerId) {
        sendJson(initiator.socket, { type: 'BATTLE_INVITE_REJECTED', reason: 'DUPLICATE_INVITE' });
      } else {
        sendJson(initiator.socket, { type: 'BATTLE_INVITE_REJECTED', reason: 'SIMULTANEOUS_INVITE_CONFLICT' });
      }
      return;
    }

    // Filter eligible ready peers on compatible map/story state
    const requestedTargets = msg.targetPlayerIds || [...this.players.keys()].filter(id => id !== initiator.playerId);
    const eligibleIds = [];
    const ineligibleReasons = {};

    for (const tid of requestedTargets) {
      const target = this.players.get(tid);
      if (!target || target.role === 'waiting' || !target.connected || target.inBackground) {
        ineligibleReasons[tid] = 'NOT_CONNECTED_OR_BACKGROUND';
        continue;
      }
      if (target.overworld.inBattle) {
        ineligibleReasons[tid] = 'ALREADY_BUSY';
        continue;
      }
      if (target.overworld.zoneId !== initiator.overworld.zoneId) {
        ineligibleReasons[tid] = 'DIFFERENT_MAP';
        continue;
      }
      const usableCount = (target.partySummary || []).filter(mon => mon.hp > 0 && !mon.isEgg).length;
      if (usableCount < 1) {
        ineligibleReasons[tid] = 'NO_USABLE_POKEMON';
        continue;
      }
      // Progression gate check for mandatory Badge / Gym / Story boss fights
      if (msg.encounter?.requiresEqualProgression) {
        if ((target.progression?.badges ?? 0) !== (initiator.progression?.badges ?? 0)) {
          if (!msg.allowSupportNoProgress) {
            ineligibleReasons[tid] = 'PROGRESSION_MISMATCH_BADGES';
            continue;
          }
        }
      }
      eligibleIds.push(tid);
    }

    if (eligibleIds.length === 0) {
      sendJson(initiator.socket, {
        type: 'BATTLE_INVITE_NONE_ELIGIBLE',
        ineligibleReasons,
        canFallbackSolo: true
      });
      return;
    }

    const inviteId = 'INV-' + crypto.randomBytes(4).toString('hex').toUpperCase();
    this.pendingInvite = {
      inviteId,
      initiatorId: initiator.playerId,
      encounter: msg.encounter, // { kind: 'trainer'|'wild', trainerId?, wildMonsters?, difficulty, supportOnlyNoBadge }
      difficulty: initiator.progression?.difficulty || msg.encounter?.difficulty || 'Normal',
      eligibleIds,
      responses: new Map([[initiator.playerId, 'accepted']]),
      createdAt: Date.now(),
      expiresAt: Date.now() + this.inviteTimeoutMs
    };

    sendJson(initiator.socket, {
      type: 'BATTLE_INVITE_SENT',
      inviteId,
      eligibleIds,
      ineligibleReasons,
      expiresAt: this.pendingInvite.expiresAt
    });

    for (const tid of eligibleIds) {
      const target = this.players.get(tid);
      sendJson(target.socket, {
        type: 'BATTLE_INVITE_INCOMING',
        inviteId,
        fromPlayerId: initiator.playerId,
        fromName: initiator.name,
        encounter: msg.encounter,
        difficulty: this.pendingInvite.difficulty,
        supportOnlyNoProgress: !!msg.allowSupportNoProgress,
        expiresAt: this.pendingInvite.expiresAt
      });
    }
  }

  _handleBattleInviteResponse(responder, msg) {
    if (!this.pendingInvite || this.pendingInvite.inviteId !== msg.inviteId) {
      sendJson(responder.socket, { type: 'BATTLE_INVITE_EXPIRED', inviteId: msg.inviteId });
      return;
    }
    const inv = this.pendingInvite;
    if (!inv.eligibleIds.includes(responder.playerId)) return;

    // Re-verify responder didn't change map or lose usable Pokemon
    const initiator = this.players.get(inv.initiatorId);
    if (!initiator || !initiator.connected || responder.overworld.zoneId !== initiator.overworld.zoneId) {
      inv.responses.set(responder.playerId, 'invalid_moved_map');
    } else {
      inv.responses.set(responder.playerId, msg.decision === 'accept' ? 'accepted' : 'declined');
    }

    // Check if all invited players responded
    if (inv.eligibleIds.every(id => inv.responses.has(id))) {
      this._finalizeInvitePhase();
    }
  }

  _finalizeInvitePhase() {
    const inv = this.pendingInvite;
    if (!inv) return;
    this.pendingInvite = null;

    const acceptedIds = [inv.initiatorId, ...inv.eligibleIds.filter(id => inv.responses.get(id) === 'accepted')];
    if (acceptedIds.length < 2) {
      const initiator = this.players.get(inv.initiatorId);
      if (initiator?.socket) {
        sendJson(initiator.socket, {
          type: 'BATTLE_INVITE_ALL_DECLINED',
          inviteId: inv.inviteId,
          responses: Object.fromEntries(inv.responses),
          canFallbackSolo: true
        });
      }
      return;
    }

    const playerCount = Math.min(acceptedIds.length, 3);
    const participants = acceptedIds.slice(0, playerCount);
    const mode = playerCount === 3 ? 'TRIPLE_3P' : 'DOUBLE_2P';
    const maxSlotsPerPlayer = playerCount === 3 ? 2 : 3;
    const battleId = 'BTL-' + crypto.randomBytes(5).toString('hex').toUpperCase();

    this.activeBattle = {
      battleId,
      initiatorId: inv.initiatorId,
      phase: 'TEAM_SELECT',
      kind: inv.encounter?.kind || 'trainer',
      encounter: inv.encounter,
      difficulty: inv.difficulty,
      mode,
      maxSlotsPerPlayer,
      participants,
      selections: new Map(), // playerId -> { partyIndices, ready, partyMonsters }
      stageLoaded: new Set(),
      turn: 1,
      turnCommands: new Map(), // turn -> Map<playerId, command>
      capturedWildSlots: new Set(),
      saveCommits: new Set(),
      rngSeed: crypto.randomBytes(4).readUInt32LE(0)
    };

    for (const pid of participants) {
      const p = this.players.get(pid);
      if (p) p.overworld.inBattle = true;
      if (p?.socket) {
        sendJson(p.socket, {
          type: 'BATTLE_PREPARE_TEAM',
          battleId,
          mode,
          maxSlotsPerPlayer,
          difficulty: inv.difficulty,
          encounter: inv.encounter,
          participants: participants.map((id, idx) => ({
            playerId: id,
            name: this.players.get(id)?.name,
            fieldPosition: idx // 0=Left, 1=Right (2P) or 0=Left, 1=Center, 2=Right (3P)
          }))
        });
      }
    }
    this._broadcastRoomSnapshot('battle_team_select');
  }

  _handleBattleTeamSelect(sender, msg) {
    const b = this.activeBattle;
    if (!b || b.battleId !== msg.battleId || b.phase !== 'TEAM_SELECT') return;
    if (!b.participants.includes(sender.playerId)) return;

    const chosen = Array.isArray(msg.selectedParty) ? msg.selectedParty : [];
    const usable = chosen.filter(m => m && m.hp > 0 && !m.isEgg);
    if (usable.length < 1 || usable.length > b.maxSlotsPerPlayer) {
      sendJson(sender.socket, {
        type: 'BATTLE_TEAM_INVALID',
        battleId: b.battleId,
        reason: `Cần chọn từ 1 đến ${b.maxSlotsPerPlayer} Pokémon còn khả năng chiến đấu.`
      });
      return;
    }

    // If a player modifies an already-confirmed team, reset everyone's ready flag for re-confirmation!
    const hadReady = [...b.selections.values()].some(s => s.ready && s.playerId !== sender.playerId);
    if (msg.modifiedAfterReady || (b.selections.has(sender.playerId) && !msg.ready && hadReady)) {
      for (const sel of b.selections.values()) sel.ready = false;
    }

    b.selections.set(sender.playerId, {
      playerId: sender.playerId,
      selectedParty: usable,
      ready: !!msg.ready
    });

    const teamStatus = b.participants.map(pid => {
      const s = b.selections.get(pid);
      return {
        playerId: pid,
        ready: !!s?.ready,
        count: s?.selectedParty?.length || 0,
        leadSpecies: s?.selectedParty?.[0]?.speciesName || null
      };
    });

    for (const pid of b.participants) {
      const p = this.players.get(pid);
      if (p?.socket) {
        sendJson(p.socket, { type: 'BATTLE_TEAM_STATUS', battleId: b.battleId, teamStatus });
      }
    }

    // Only advance to LOADING_STAGE when ALL participants confirmed Ready!
    if (b.participants.every(pid => b.selections.get(pid)?.ready)) {
      b.phase = 'LOADING_STAGE';
      const roster = Object.fromEntries(
        b.participants.map((pid, idx) => [pid, {
          fieldPosition: idx,
          name: this.players.get(pid)?.name || pid,
          gender: this.players.get(pid)?.overworld?.gender === 1 ? 1 : 0,
          party: b.selections.get(pid).selectedParty
        }])
      );
      for (const pid of b.participants) {
        const p = this.players.get(pid);
        if (p?.socket) {
          sendJson(p.socket, {
            type: 'BATTLE_LOAD_STAGE',
            battleId: b.battleId,
            initiatorId: b.initiatorId || b.participants[0],
            mode: b.mode,
            rngSeed: b.rngSeed,
            difficulty: b.difficulty,
            encounter: b.encounter,
            participants: b.participants.map((id, idx) => ({ playerId: id, name: this.players.get(id)?.name || id, fieldPosition: idx })),
            roster
          });
        }
      }
    }
  }

  _handleBattleStageLoaded(sender, msg) {
    const b = this.activeBattle;
    if (!b || b.battleId !== msg.battleId || b.phase !== 'LOADING_STAGE') return;
    if (msg.failed) {
      this._abortActiveBattle('STAGE_LOAD_FAILED', `Thiết bị của ${sender.name} tải sân thất bại.`);
      return;
    }
    b.stageLoaded.add(sender.playerId);
    if (b.participants.every(pid => b.stageLoaded.has(pid))) {
      b.phase = 'IN_TURN';
      b.turn = 1;
      const initId = b.initiatorId || b.participants[0];
      const initPlayer = this.players.get(initId);
      if (initPlayer?.socket) {
        sendJson(initPlayer.socket, {
          type: 'BATTLE_SNAPSHOT_START',
          battleId: b.battleId
        });
      }
      for (const pid of b.participants) {
        const p = this.players.get(pid);
        if (p?.socket) {
          sendJson(p.socket, {
            type: 'BATTLE_START_TURN',
            battleId: b.battleId,
            turn: 1,
            capturedWildSlots: [...b.capturedWildSlots]
          });
        }
      }
      this._broadcastRoomSnapshot('battle_started');
    }
  }

  _handleBattleTurnCommand(sender, msg) {
    const b = this.activeBattle;
    if (!b || b.battleId !== msg.battleId || b.phase !== 'IN_TURN') return;
    if (!b.participants.includes(sender.playerId)) return;

    // Strict turn-number & slot binding + duplicate/out-of-order protection
    if (msg.turn !== b.turn) {
      sendJson(sender.socket, {
        type: 'BATTLE_COMMAND_ACK',
        battleId: b.battleId,
        accepted: false,
        reason: msg.turn < b.turn ? 'DUPLICATE_PAST_TURN' : 'OUT_OF_ORDER_FUTURE_TURN',
        expectedTurn: b.turn,
        resolvedTurnLog: b.resolvedTurns?.get(msg.turn) || null
      });
      return;
    }

    if (!b.turnCommands.has(b.turn)) b.turnCommands.set(b.turn, new Map());
    const turnMap = b.turnCommands.get(b.turn);

    // Idempotent duplicate command protection
    if (turnMap.has(sender.playerId)) {
      sendJson(sender.socket, { type: 'BATTLE_COMMAND_ACK', battleId: b.battleId, accepted: true, duplicate: true, turn: b.turn });
      return;
    }

    // Validate action & wild target availability
    const cmd = msg.command;
    if (cmd.action === 'BALL') {
      if (b.kind !== 'wild') {
        sendJson(sender.socket, { type: 'BATTLE_COMMAND_REJECTED', battleId: b.battleId, reason: 'CANNOT_CATCH_TRAINER_MON' });
        return;
      }
      const targetSlot = cmd.targetWildSlot ?? 0;
      if (b.capturedWildSlots.has(targetSlot)) {
        sendJson(sender.socket, { type: 'BATTLE_COMMAND_REJECTED', battleId: b.battleId, reason: 'TARGET_ALREADY_CAPTURED' });
        return;
      }
      if (!cmd.ballItemId || cmd.ballCountAvailable < 1 || cmd.storageFull) {
        sendJson(sender.socket, {
          type: 'BATTLE_COMMAND_REJECTED',
          battleId: b.battleId,
          reason: cmd.storageFull ? 'PC_BOX_FULL' : 'NO_POKEBALL_AVAILABLE'
        });
        return;
      }
    }

    turnMap.set(sender.playerId, {
      playerId: sender.playerId,
      fieldPosition: b.participants.indexOf(sender.playerId),
      submittedAt: Date.now(),
      command: cmd
    });

    sendJson(sender.socket, { type: 'BATTLE_COMMAND_ACK', battleId: b.battleId, accepted: true, turn: b.turn });

    // Once all non-eliminated participants submit (or submit PASS if all their mons fainted), resolve deterministically!
    if (b.participants.every(pid => turnMap.has(pid))) {
      this._resolveAuthoritativeTurn();
    }
  }

  _resolveAuthoritativeTurn() {
    const b = this.activeBattle;
    const turn = b.turn;
    const turnMap = b.turnCommands.get(turn);
    const orderedCommands = [...turnMap.values()].sort((a, c) => a.fieldPosition - c.fieldPosition);

    // Enforce wild Poké Ball rule: at most ONE throw resolved per turn!
    // Tie-break rule when 2+ players select BALL in the same turn:
    // Priority goes to rotating turn-priority index `(turn - 1 + fieldPosition) % participants.length` so neither player is starved;
    // the other player's BALL action is cancelled cleanly with `ballConsumed: false`!
    const ballThrowers = orderedCommands.filter(c => c.command.action === 'BALL');
    let chosenBallThrowerId = null;
    if (ballThrowers.length === 1) {
      chosenBallThrowerId = ballThrowers[0].playerId;
    } else if (ballThrowers.length > 1) {
      const priorityOrder = [...ballThrowers].sort((a, c) => {
        const pa = (a.fieldPosition + turn - 1) % b.participants.length;
        const pc = (c.fieldPosition + turn - 1) % b.participants.length;
        return pa - pc;
      });
      chosenBallThrowerId = priorityOrder[0].playerId;
    }

    const actionsToExecute = orderedCommands.map(entry => {
      if (entry.command.action === 'BALL' && entry.playerId !== chosenBallThrowerId) {
        return {
          ...entry,
          cancelledReason: 'SECOND_BALL_IN_SAME_TURN',
          ballConsumed: false
        };
      }
      return { ...entry, ballConsumed: entry.command.action === 'BALL' };
    });

    // Deterministic catch / turn RNG step derived from (b.rngSeed, turn)
    const turnHash = crypto.createHash('sha256').update(`${b.rngSeed}:${turn}`).digest();
    const turnSeed = turnHash.readUInt32LE(0);

    let captureOutcome = null;
    if (chosenBallThrowerId) {
      const throwEntry = actionsToExecute.find(a => a.playerId === chosenBallThrowerId);
      const targetSlot = throwEntry.command.targetWildSlot ?? 0;
      if (throwEntry.command.targetFaintedBeforeThrow || b.capturedWildSlots.has(targetSlot)) {
        throwEntry.ballConsumed = false;
        throwEntry.cancelledReason = 'TARGET_INVALID_BEFORE_THROW';
      } else {
        // Authoritative catch check (Master Ball = 1, or catchThreshold passed from ROM formula)
        const threshold = throwEntry.command.catchThreshold ?? 0x8000; // 0..65535
        const roll = turnSeed & 0xFFFF;
        const caught = throwEntry.command.ballItemId === 1 || roll <= threshold;
        captureOutcome = {
          catcherPlayerId: chosenBallThrowerId,
          targetWildSlot: targetSlot,
          ballItemId: throwEntry.command.ballItemId,
          ballConsumed: true,
          caught,
          capturedSpecies: caught ? throwEntry.command.targetPokemonSnapshot : null
        };
        if (caught) {
          b.capturedWildSlots.add(targetSlot);
        }
      }
    }

    if (!b.resolvedTurns) b.resolvedTurns = new Map();
    const resolution = {
      battleId: b.battleId,
      turn,
      turnSeed,
      actions: actionsToExecute,
      captureOutcome,
      capturedWildSlots: [...b.capturedWildSlots]
    };
    b.resolvedTurns.set(turn, resolution);

    // Check if battle ended (all wilds caught/fainted or msg outcome reported)
    const totalWildCount = b.encounter?.wildCount ?? 1;
    const allWildsCaptured = b.kind === 'wild' && b.capturedWildSlots.size >= totalWildCount;
    const explicitEnd = orderedCommands.find(c => c.command.finishBattleOutcome)?.command.finishBattleOutcome;

    if (allWildsCaptured || explicitEnd) {
      this._finalizeBattleResult(explicitEnd || 'WIN_OR_CAPTURED', resolution);
      return;
    }

    b.turn += 1;
    for (const pid of b.participants) {
      const p = this.players.get(pid);
      if (p?.socket) {
        sendJson(p.socket, {
          type: 'BATTLE_TURN_RESOLVED',
          ...resolution,
          nextTurn: b.turn
        });
      }
    }
  }

  _finalizeBattleResult(outcome, lastTurnResolution) {
    const b = this.activeBattle;
    if (!b) return;
    b.phase = 'COMMITTING_SAVES';

    const perPlayerReceipts = {};
    for (const pid of b.participants) {
      const capturedMons = [];
      if (b.resolvedTurns) {
        for (const r of b.resolvedTurns.values()) {
          if (r.captureOutcome?.caught && r.captureOutcome.catcherPlayerId === pid) {
            capturedMons.push(r.captureOutcome.capturedSpecies);
          }
        }
      }
      perPlayerReceipts[pid] = {
        battleId: b.battleId,
        playerId: pid,
        outcome,
        grantStoryAndBadgeProgress: !b.encounter?.supportOnlyNoProgress && outcome === 'WIN' || outcome === 'WIN_OR_CAPTURED',
        capturedPokemonForSave: capturedMons
      };
    }

    const finalPayload = {
      battleId: b.battleId,
      outcome,
      lastTurnResolution,
      perPlayerReceipts
    };
    this.completedBattles.set(b.battleId, finalPayload);

    for (const pid of b.participants) {
      const p = this.players.get(pid);
      if (p?.socket) {
        sendJson(p.socket, {
          type: 'BATTLE_FINAL_RESULT',
          ...finalPayload
        });
      }
    }
  }

  _handleBattleSaveCommitted(sender, msg) {
    const b = this.activeBattle;
    if (b && b.battleId === msg.battleId) {
      b.saveCommits.add(sender.playerId);
      if (b.participants.every(pid => b.saveCommits.has(pid) || !this.players.get(pid)?.connected)) {
        this._closeActiveBattleAndPromoteWaiting();
      }
    }
  }

  _closeActiveBattleAndPromoteWaiting() {
    const b = this.activeBattle;
    this.activeBattle = null;
    if (b) {
      for (const pid of b.participants) {
        const p = this.players.get(pid);
        if (p) p.overworld.inBattle = false;
      }
    }
    // Promote any mid-battle waiting players into active slots!
    for (const p of this.players.values()) {
      if (p.role === 'waiting') {
        const slot = this._nextFreeSlot();
        if (slot !== null) {
          p.slot = slot;
          p.role = 'guest';
          if (p.socket) {
            sendJson(p.socket, { type: 'PROMOTED_FROM_WAITING', slot, role: 'guest' });
          }
        }
      }
    }
    this._broadcastRoomSnapshot('battle_ended');
  }

  _abortActiveBattle(code, message) {
    const b = this.activeBattle;
    if (!b) return;
    this.activeBattle = null;
    for (const pid of b.participants) {
      const p = this.players.get(pid);
      if (p) p.overworld.inBattle = false;
      if (p?.socket) {
        sendJson(p.socket, {
          type: 'BATTLE_SAFE_ABORT',
          battleId: b.battleId,
          code,
          message,
          consumeItemsOrFlags: false
        });
      }
    }
    this._closeActiveBattleAndPromoteWaiting();
  }

  _sanitizeBattleForPlayer(playerId) {
    const b = this.activeBattle;
    if (!b) return null;
    return {
      battleId: b.battleId,
      phase: b.phase,
      kind: b.kind,
      mode: b.mode,
      turn: b.turn,
      participants: b.participants,
      capturedWildSlots: [...b.capturedWildSlots],
      yourSubmittedCommand: b.turnCommands.get(b.turn)?.get(playerId) || null
    };
  }

  _onPlayerTemporarilyDisconnected(p) {
    // Cancel pending invite immediately if initiator or eligible peer disconnects
    if (this.pendingInvite && (this.pendingInvite.initiatorId === p.playerId || this.pendingInvite.eligibleIds.includes(p.playerId))) {
      const inv = this.pendingInvite;
      this.pendingInvite = null;
      for (const tid of inv.eligibleIds) {
        if (tid === p.playerId) continue;
        const t = this.players.get(tid);
        if (t?.connected) sendJson(t.socket, { type: 'BATTLE_INVITE_EXPIRED', inviteId: inv.inviteId });
      }
      if (inv.initiatorId !== p.playerId) {
        const initP = this.players.get(inv.initiatorId);
        if (initP?.connected) sendJson(initP.socket, { type: 'BATTLE_INVITE_ALL_DECLINED', canFallbackSolo: true });
      }
    }
    // Abort active battle cleanly so remaining player never hangs!
    if (this.activeBattle && this.activeBattle.participants.includes(p.playerId)) {
      this._abortActiveBattle('PEER_DISCONNECTED', `${p.name} bị mất kết nối giữa trận.`);
    }
  }

  _removePlayerPermanently(playerId, reason) {
    const p = this.players.get(playerId);
    if (!p) return;
    const wasHost = p.role === 'host';
    if (p.socket && !p.socket.destroyed) p.socket.end();
    this.players.delete(playerId);

    if (this.pendingInvite && (this.pendingInvite.initiatorId === playerId || this.pendingInvite.eligibleIds.includes(playerId))) {
      this._finalizeInvitePhase();
    }
    if (this.activeBattle && this.activeBattle.participants.includes(playerId)) {
      this._abortActiveBattle('PEER_LEFT_BATTLE', `${p.name} đã rời phòng; trận đấu kết thúc an toàn không mất vật phẩm.`);
    }

    // Host role handoff if host left outside battle
    if (wasHost && this.players.size > 0) {
      const nextHost = [...this.players.values()].find(m => m.connected && m.role !== 'waiting') || [...this.players.values()][0];
      if (nextHost) {
        nextHost.role = 'host';
        this.epoch += 1;
        this._broadcast({
          type: 'HOST_MIGRATED',
          newHostPlayerId: nextHost.playerId,
          newHostIp: nextHost.remoteIp,
          newHostPort: nextHost.backupPort || this.port,
          epoch: this.epoch
        });
      }
    }
    this._broadcastRoomSnapshot(reason);
  }

  _tickMaintenance() {
    const now = Date.now();
    if (this.pendingInvite && now >= this.pendingInvite.expiresAt) {
      for (const id of this.pendingInvite.eligibleIds) {
        if (!this.pendingInvite.responses.has(id)) {
          this.pendingInvite.responses.set(id, 'expired');
        }
      }
      this._finalizeInvitePhase();
    }
    for (const p of [...this.players.values()]) {
      if (!p.connected && p.disconnectedAt && (now - p.disconnectedAt > this.reconnectGraceMs)) {
        this._removePlayerPermanently(p.playerId, 'reconnect_timeout');
      }
    }
  }
}

/**
 * P2P Room Client + LAN/VPN UDP Auto-Discovery Listener (runs on every phone/desktop instance).
 */
export class CoopRoomClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.name = options.name || 'Trainer';
    this.romSha256 = options.romSha256 || EXPECTED_BASE_ROM_SHA256;
    this.playerId = options.playerId || ('P-' + crypto.randomBytes(3).toString('hex').toUpperCase());
    this.playerToken = options.playerToken || null;
    this.backupPort = options.backupPort || null;

    this.socket = null;
    this.connected = false;
    this.targetHost = null;
    this.targetPort = null;
    this.slot = null;
    this.role = null;
    this.roomState = null;
    this.peersOverworld = new Map();
    this.autoReconnect = options.autoReconnect !== false;
    this.reconnectTimer = null;
  }

  async connect(codeOrEndpoint) {
    const target = typeof codeOrEndpoint === 'string' ? parseConnectTarget(codeOrEndpoint) : codeOrEndpoint;
    this.targetHost = target.host;
    this.targetPort = target.port;
    return this._openSocket();
  }

  _openSocket() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const sock = net.createConnection({ host: this.targetHost, port: this.targetPort });
      this.socket = sock;

      attachJsonStream(sock, (msg) => {
        if (msg.type === 'WELCOME') {
          this.connected = true;
          this.playerId = msg.playerId;
          this.playerToken = msg.playerToken;
          this.slot = msg.slot;
          this.role = msg.role;
          this.roomState = msg.room;
          this._syncPeersFromRoom(msg.room);
          this.emit('welcome', msg);
          if (!settled) {
            settled = true;
            resolve(msg);
          }
          return;
        }
        if (msg.type === 'REJECT') {
          this.autoReconnect = false;
          const err = new Error(msg.message || msg.code);
          err.code = msg.code;
          this.emit('rejected', msg);
          if (!settled) {
            settled = true;
            reject(err);
          }
          return;
        }
        if (msg.type === 'ROOM_SNAPSHOT') {
          this.roomState = msg.room;
          const me = msg.room.members.find(m => m.playerId === this.playerId);
          if (me) {
            this.slot = me.slot;
            this.role = me.role;
          }
          this._syncPeersFromRoom(msg.room);
        }
        if (msg.type === 'PEER_OVERWORLD') {
          this.peersOverworld.set(msg.playerId, {
            playerId: msg.playerId,
            slot: msg.slot,
            name: msg.name,
            overworld: msg.overworld
          });
        }
        if (msg.type === 'HOST_MIGRATED' && msg.newHostIp && msg.newHostPort) {
          this.targetHost = msg.newHostIp === '127.0.0.1' || msg.newHostIp === '' ? this.targetHost : msg.newHostIp;
          this.targetPort = msg.newHostPort;
        }
        this.emit('message', msg);
        this.emit(msg.type, msg);
      });

      sock.once('connect', () => {
        sendJson(sock, {
          type: 'HELLO',
          protocolVersion: PROTOCOL_VERSION,
          romSha256: this.romSha256,
          playerId: this.playerId,
          playerToken: this.playerToken,
          name: this.name,
          backupPort: this.backupPort,
          isLocalHost: this.targetHost === '127.0.0.1' && this.role === 'host'
        });
      });

      sock.once('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      sock.once('close', () => {
        const wasConnected = this.connected;
        this.connected = false;
        this.emit('disconnected');
        if (wasConnected && this.autoReconnect) {
          this.reconnectTimer = setTimeout(() => {
            this._openSocket().catch(() => {});
          }, 1200);
        }
      });
    });
  }

  _syncPeersFromRoom(room) {
    const activeIds = new Set();
    for (const m of room.members) {
      if (m.playerId === this.playerId || m.role === 'waiting' || !m.connected) continue;
      activeIds.add(m.playerId);
      this.peersOverworld.set(m.playerId, {
        playerId: m.playerId,
        slot: m.slot,
        name: m.name,
        overworld: m.overworld
      });
    }
    for (const id of [...this.peersOverworld.keys()]) {
      if (!activeIds.has(id)) this.peersOverworld.delete(id);
    }
  }

  sendOverworldState(overworld, progression = null, partySummary = null) {
    return sendJson(this.socket, { type: 'OVERWORLD_STATE', overworld, progression, partySummary });
  }

  setAppBackground(inBackground) {
    return sendJson(this.socket, { type: 'APP_STATE', inBackground });
  }

  send(payload) {
    return sendJson(this.socket, payload);
  }

  leave() {
    this.autoReconnect = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    sendJson(this.socket, { type: 'LEAVE_ROOM' });
    if (this.socket && !this.socket.destroyed) this.socket.end();
  }

  disconnectRawForTest() {
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
  }
}

/**
 * Listen for LAN / Radmin / ZeroTier UDP room beacons on port 7778.
 */
export function startLanDiscoveryListener(port = DEFAULT_UDP_DISCOVERY_PORT, onRoomBeacon) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const seen = new Map();
  sock.on('message', (buf, rinfo) => {
    try {
      const data = JSON.parse(buf.toString('utf8'));
      if (data.type !== 'BB2_COOP_BEACON') return;
      const key = `${data.roomId}@${rinfo.address}:${data.port}`;
      const entry = {
        ...data,
        discoveredFromIp: rinfo.address,
        connectEndpoint: `${rinfo.address}:${data.port}`,
        lastSeenAt: Date.now()
      };
      seen.set(key, entry);
      onRoomBeacon?.(entry, [...seen.values()]);
    } catch {}
  });
  sock.on('error', () => {});
  sock.bind(port);
  return {
    close() {
      try { sock.close(); } catch {}
    },
    getRooms() {
      const now = Date.now();
      return [...seen.values()].filter(r => now - r.lastSeenAt < 6000);
    }
  };
}
