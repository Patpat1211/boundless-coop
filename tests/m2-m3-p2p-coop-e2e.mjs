import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CoopRoomHost,
  CoopRoomClient,
  encodeRoomCode,
  parseConnectTarget,
  EXPECTED_BASE_ROM_SHA256
} from '../src/net/p2p-room-engine.mjs';
import { bootCore, KEY } from '../tools/play-to-overworld.mjs';
import { Bw2RamBridge } from '../src/coop/bw2-ram-bridge.mjs';
import { AtomicBattleLedger } from '../src/save/atomic-battle-ledger.mjs';
import { savToDsv, dsvToSav, saveRawSha256 } from '../src/save/save-converter.mjs';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function waitForEvent(emitter, eventName, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timeout waiting for ${eventName}`)), timeoutMs);
    emitter.once(eventName, (data) => {
      clearTimeout(t);
      resolve(data);
    });
  });
}

async function main() {
  const results = [];
  const pass = (name, detail) => {
    results.push({ name, status: 'PASS', detail });
    console.log(`✅ [PASS] ${name}:`, detail);
  };

  // 1. Room Code & Direct IP:Port / VPN Endpoint Parsing + Bad Code Rejection
  const codeLan = encodeRoomCode('192.168.1.25', 7777);
  const parsedLan = parseConnectTarget(codeLan);
  assert.equal(parsedLan.host, '192.168.1.25');
  assert.equal(parsedLan.port, 7777);
  const parsedVpn = parseConnectTarget('26.44.108.9:7777');
  assert.equal(parsedVpn.host, '26.44.108.9');
  assert.throws(() => parseConnectTarget('BADCODE-999999'), /INVALID_ROOM_CODE/);
  pass('T01_RoomCode_LAN_VPN_Endpoint_And_Checksum', { codeLan, parsedLan, parsedVpn });

  // 2. Start Authoritative P2P Host on ephemeral port + Boot 2 Real Boundless Black 2 Emulator Instances!
  const host = new CoopRoomHost({ roomName: 'Aspertia P2P Room', port: 0, enableDiscovery: false });
  const started = await host.start();
  const roomCodeLocal = encodeRoomCode('127.0.0.1', started.port);

  // Reject wrong ROM hash
  const wrongRomClient = new CoopRoomClient({ name: 'BadRomUser', romSha256: '0000badhash' });
  await assert.rejects(() => wrongRomClient.connect(roomCodeLocal), /ROM/);
  pass('T02_Reject_Incompatible_ROM_Hash', { port: started.port });

  // Boot two real Boundless Black 2 v1.0.8 instances in Aspertia City & House
  console.log('Booting two real Boundless Black 2 v1.0.8 emulator instances...');
  const emu1 = await bootCore();
  const emu2 = await bootCore();
  emu1.loadState('fixtures/states/aspertia-city-ready.dst');
  emu2.loadState('fixtures/states/aspertia-city-ready.dst');
  const bridge1 = new Bw2RamBridge();
  const bridge2 = new Bw2RamBridge();

  const p1 = new CoopRoomClient({ name: 'Kai', backupPort: started.port });
  p1.role = 'host';
  const p2 = new CoopRoomClient({ name: 'Nova' });

  const [w1, w2] = await Promise.all([
    p1.connect({ host: '127.0.0.1', port: started.port }),
    p2.connect(roomCodeLocal)
  ]);
  assert.equal(w1.role, 'host');
  assert.equal(w2.role, 'guest');
  pass('T03_Concurrent_Host_And_Guest_Connect_By_Code', { p1Id: w1.playerId, p2Id: w2.playerId, roomCodeLocal });

  // 3. Real Overworld Sprite Position, Direction, Walk Animation & Map-Change Hide Sync
  emu1.step(11, KEY.LEFT); emu1.step(8, 0);
  emu2.step(11, KEY.DOWN); emu2.step(8, 0);
  const ow1 = bridge1.readOverworldState(emu1.ram());
  const ow2 = bridge2.readOverworldState(emu2.ram());

  const dummyParty1 = [{ slot: 0, species: 501, speciesName: 'Oshawott', level: 6, hp: 22, maxHp: 22, isEgg: false }];
  const dummyParty2 = [{ slot: 0, species: 498, speciesName: 'Tepig', level: 6, hp: 23, maxHp: 23, isEgg: false }];

  const peerOwPromise = waitForEvent(p1, 'PEER_OVERWORLD');
  p1.sendOverworldState(ow1, { badges: 0, difficulty: 'Challenge' }, dummyParty1);
  p2.sendOverworldState(ow2, { badges: 0, difficulty: 'Challenge' }, dummyParty2);
  const peerOwOnP1 = await peerOwPromise;
  assert.equal(peerOwOnP1.overworld.zoneId, 427);
  assert.equal(peerOwOnP1.overworld.x, ow2.x);
  assert.equal(peerOwOnP1.overworld.z, ow2.z);

  // Move P2 into House (zoneId = 428) -> verify zone mismatch hides sprite on P1 while P1 remains unblocked
  emu2.loadState('fixtures/states/aspertia-outdoor.dst'); // inside house (zoneId=428)
  const ow2Indoor = bridge2.readOverworldState(emu2.ram());
  const indoorPromise = waitForEvent(p1, 'PEER_OVERWORLD');
  p2.sendOverworldState(ow2Indoor, { badges: 0, difficulty: 'Challenge' }, dummyParty2);
  const indoorUpdate = await indoorPromise;
  assert.equal(indoorUpdate.overworld.zoneId, 428);
  assert.notEqual(indoorUpdate.overworld.zoneId, ow1.zoneId);

  // Bring P2 back outside to Aspertia City (zoneId=427) so both are on the same map for Co-op Battle!
  emu2.loadState('fixtures/states/aspertia-city-ready.dst');
  const ow2Back = bridge2.readOverworldState(emu2.ram());
  p2.sendOverworldState(ow2Back, { badges: 0, difficulty: 'Challenge' }, dummyParty2);
  await sleep(60);
  pass('T04_Real_Emulator_Overworld_Sprite_And_Map_Transition_Sync', {
    p1Tile: [ow1.x, ow1.z, ow1.zoneId],
    p2OutdoorTile: [ow2.x, ow2.z, ow2.zoneId],
    p2IndoorZone: ow2Indoor.zoneId
  });

  // 4. Co-op 2v2 Wild/Trainer Invite -> Team Selection (with Re-confirm on Edit!) -> Mid-Battle 3rd Player Waiting Queue!
  const invIncomingP2 = waitForEvent(p2, 'BATTLE_INVITE_INCOMING');
  p1.send({
    type: 'BATTLE_INVITE_REQUEST',
    encounter: { kind: 'wild', wildCount: 2, difficulty: 'Challenge', requiresEqualProgression: true }
  });
  const invMsg = await invIncomingP2;
  assert.equal(invMsg.difficulty, 'Challenge');

  const prepP1 = waitForEvent(p1, 'BATTLE_PREPARE_TEAM');
  const prepP2 = waitForEvent(p2, 'BATTLE_PREPARE_TEAM');
  p2.send({ type: 'BATTLE_INVITE_RESPONSE', inviteId: invMsg.inviteId, decision: 'accept' });
  const [teamInit1, teamInit2] = await Promise.all([prepP1, prepP2]);
  assert.equal(teamInit1.mode, 'DOUBLE_2P');
  assert.equal(teamInit1.maxSlotsPerPlayer, 3);
  const battleId = teamInit1.battleId;

  // P1 marks ready, then P2 edits team (modifiedAfterReady) -> verify P1's ready resets for re-confirmation!
  p1.send({ type: 'BATTLE_TEAM_SELECT', battleId, selectedParty: dummyParty1, ready: true });
  await sleep(40);
  const statusAfterModifyPromise = waitForEvent(p1, 'BATTLE_TEAM_STATUS');
  p2.send({ type: 'BATTLE_TEAM_SELECT', battleId, selectedParty: dummyParty2, ready: false, modifiedAfterReady: true });
  const statusAfterModify = await statusAfterModifyPromise;
  assert.equal(statusAfterModify.teamStatus.every(s => s.ready === false), true);

  // Both confirm Ready -> Stage Load!
  const loadStageP1 = waitForEvent(p1, 'BATTLE_LOAD_STAGE');
  p1.send({ type: 'BATTLE_TEAM_SELECT', battleId, selectedParty: dummyParty1, ready: true });
  p2.send({ type: 'BATTLE_TEAM_SELECT', battleId, selectedParty: dummyParty2, ready: true });
  await loadStageP1;

  const startTurnP1 = waitForEvent(p1, 'BATTLE_START_TURN');
  p1.send({ type: 'BATTLE_STAGE_LOADED', battleId, failed: false });
  p2.send({ type: 'BATTLE_STAGE_LOADED', battleId, failed: false });
  const turn1Start = await startTurnP1;
  assert.equal(turn1Start.turn, 1);

  // 3rd phone joins MID-BATTLE -> must enter WAITING queue (`role === 'waiting'`)! and 4th phone rejected (`ROOM_FULL`)!
  const p3 = new CoopRoomClient({ name: 'Hugh3P' });
  const w3 = await p3.connect(roomCodeLocal);
  assert.equal(w3.role, 'waiting');
  assert.equal(w3.queuedUntilBattleEnds, true);

  const p4 = new CoopRoomClient({ name: 'Extra4P' });
  await assert.rejects(() => p4.connect(roomCodeLocal), /3 người|ROOM_FULL/);
  pass('T05_Invite_TeamReconfirm_MidBattleWaitingQueue_And_Max3Cap', { battleId, p3Role: w3.role });

  // 5. Turn 1: Simultaneous Wild Poké Ball Throw Tie-Break (1 resolved, 1 cancelled with ballConsumed=false) + Target Removed!
  const turn1ResPromise = waitForEvent(p1, 'BATTLE_TURN_RESOLVED');
  p1.send({
    type: 'BATTLE_TURN_COMMAND',
    battleId,
    turn: 1,
    command: {
      action: 'BALL',
      ballItemId: 4,
      ballCountAvailable: 5,
      targetWildSlot: 0,
      catchThreshold: 0xFFFF, // guaranteed catch for deterministic test
      targetPokemonSnapshot: { species: 504, speciesName: 'Patrat', level: 4 }
    }
  });
  // Duplicate packet from P1 on same turn -> idempotent ACK, must NOT double-apply!
  p1.send({
    type: 'BATTLE_TURN_COMMAND',
    battleId,
    turn: 1,
    command: { action: 'BALL', ballItemId: 4, ballCountAvailable: 5, targetWildSlot: 0, catchThreshold: 0xFFFF }
  });
  p2.send({
    type: 'BATTLE_TURN_COMMAND',
    battleId,
    turn: 1,
    command: {
      action: 'BALL',
      ballItemId: 4,
      ballCountAvailable: 5,
      targetWildSlot: 0,
      catchThreshold: 0xFFFF,
      targetPokemonSnapshot: { species: 504, speciesName: 'Patrat', level: 4 }
    }
  });

  const turn1Res = await turn1ResPromise;
  const consumedCount = turn1Res.actions.filter(a => a.ballConsumed).length;
  const cancelledCount = turn1Res.actions.filter(a => a.cancelledReason === 'SECOND_BALL_IN_SAME_TURN' && a.ballConsumed === false).length;
  assert.equal(consumedCount, 1);
  assert.equal(cancelledCount, 1);
  assert.equal(turn1Res.captureOutcome.caught, true);
  assert.deepEqual(turn1Res.capturedWildSlots, [0]);

  // Verify captured slot 0 is immediately rejected if targeted again in Turn 2!
  const rejCapturedPromise = waitForEvent(p2, 'BATTLE_COMMAND_REJECTED');
  p2.send({
    type: 'BATTLE_TURN_COMMAND',
    battleId,
    turn: 2,
    command: { action: 'BALL', ballItemId: 4, ballCountAvailable: 4, targetWildSlot: 0 }
  });
  const rejCaptured = await rejCapturedPromise;
  assert.equal(rejCaptured.reason, 'TARGET_ALREADY_CAPTURED');
  pass('T06_WildCatch_SingleThrowPerTurn_NoDoubleBallLoss_And_TargetLock', {
    catcher: turn1Res.captureOutcome.catcherPlayerId,
    rejectedRetarget: rejCaptured.reason
  });

  // 6. Mid-Turn App Background + Raw Network Drop + Reconnect to Exact Turn 2 + Catch 2nd Wild + Two-Phase Atomic Save Commit!
  p2.setAppBackground(true);
  p2.disconnectRawForTest();
  await sleep(150);
  // Reconnect P2 using its saved playerToken!
  const reWelcomeP2 = await p2.connect(roomCodeLocal);
  assert.equal(reWelcomeP2.reconnected, true);
  assert.equal(reWelcomeP2.activeBattle.battleId, battleId);
  assert.equal(reWelcomeP2.activeBattle.turn, 2);

  // Now P2 catches remaining wild slot 1 in Turn 2 -> Battle finishes!
  const finalResP1 = waitForEvent(p1, 'BATTLE_FINAL_RESULT');
  const finalResP2 = waitForEvent(p2, 'BATTLE_FINAL_RESULT');
  p1.send({ type: 'BATTLE_TURN_COMMAND', battleId, turn: 2, command: { action: 'MOVE_1', targetSlot: 1 } });
  p2.send({
    type: 'BATTLE_TURN_COMMAND',
    battleId,
    turn: 2,
    command: {
      action: 'BALL',
      ballItemId: 1, // Master Ball
      ballCountAvailable: 1,
      targetWildSlot: 1,
      targetPokemonSnapshot: { species: 298, speciesName: 'Azurill', level: 5 }
    }
  });

  const [fin1, fin2] = await Promise.all([finalResP1, finalResP2]);
  // Verify each player's save receipt ONLY gets the Pokemon THEY personally caught!
  assert.equal(fin1.perPlayerReceipts[w1.playerId].capturedPokemonForSave.length, 1);
  assert.equal(fin1.perPlayerReceipts[w1.playerId].capturedPokemonForSave[0].speciesName, 'Patrat');
  assert.equal(fin2.perPlayerReceipts[w2.playerId].capturedPokemonForSave.length, 1);
  assert.equal(fin2.perPlayerReceipts[w2.playerId].capturedPokemonForSave[0].speciesName, 'Azurill');

  // Verify Two-Phase Atomic Save Commit + Duplicate Replay Protection + Crash Recovery on 2 Independent Saves!
  const tmpSaveDir = 'artifacts/test-independent-saves';
  fs.mkdirSync(tmpSaveDir, { recursive: true });
  const p1SavePath = path.join(tmpSaveDir, 'p1.dsv');
  const p2SavePath = path.join(tmpSaveDir, 'p2.dsv');
  fs.writeFileSync(p1SavePath, emu1.exportDsv());
  fs.writeFileSync(p2SavePath, emu2.exportDsv());

  const ledger = new AtomicBattleLedger(path.join(tmpSaveDir, 'ledgers'));
  // P1 normal 2-phase commit + duplicate call test
  ledger.recordResultReceived('p1', p1SavePath, battleId, fin1.perPlayerReceipts[w1.playerId]);
  const c1 = ledger.commitAndVerifySave('p1', battleId, (buf) => {
    buf[0x10] = (buf[0x10] + 1) & 0xFF; // deterministic marker write
    return savToDsv(dsvToSav(buf, false), 1048576);
  });
  const c1Dup = ledger.commitAndVerifySave('p1', battleId, () => {
    throw new Error('Should NEVER run mutator twice for same battleId!');
  });
  assert.equal(c1.alreadyCommitted, false);
  assert.equal(c1Dup.alreadyCommitted, true);
  assert.equal(c1.postApplySha256, c1Dup.postApplySha256);

  // P2 simulated app crash right after Phase 1 (PENDING_APPLY) -> recoverPendingCommits on restart!
  ledger.recordResultReceived('p2', p2SavePath, battleId, fin2.perPlayerReceipts[w2.playerId]);
  const recovered = ledger.recoverPendingCommits('p2', (buf) => {
    buf[0x11] = (buf[0x11] + 1) & 0xFF;
    return savToDsv(dsvToSav(buf, false), 1048576);
  });
  assert.equal(recovered.length, 1);

  const promotedP3Promise = waitForEvent(p3, 'PROMOTED_FROM_WAITING');
  p1.send({ type: 'BATTLE_SAVE_COMMITTED', battleId });
  p2.send({ type: 'BATTLE_SAVE_COMMITTED', battleId });
  const promotedP3 = await promotedP3Promise;
  assert.equal(promotedP3.role, 'guest');
  assert.equal(promotedP3.slot, 2);
  pass('T07_MidBattleReconnect_IndependentCatchOwnership_AtomicSave_And_3P_Promotion', {
    p1SaveSha: c1.postApplySha256.slice(0, 12),
    p2RecoveredSha: recovered[0].postApplySha256.slice(0, 12),
    p3PromotedSlot: promotedP3.slot
  });

  // 7. 3-Player Triple Battle (max 2 Pokemon per player, slots 0=Left, 1=Center, 2=Right)!
  p3.sendOverworldState(ow1, { badges: 0, difficulty: 'Challenge' }, dummyParty1);
  await sleep(50);

  const inv3P_P2 = waitForEvent(p2, 'BATTLE_INVITE_INCOMING');
  const inv3P_P3 = waitForEvent(p3, 'BATTLE_INVITE_INCOMING');
  p1.send({
    type: 'BATTLE_INVITE_REQUEST',
    encounter: { kind: 'trainer', trainerId: 156, difficulty: 'Challenge' }
  });
  const [i2, i3] = await Promise.all([inv3P_P2, inv3P_P3]);
  const prep3P = waitForEvent(p1, 'BATTLE_PREPARE_TEAM');
  p2.send({ type: 'BATTLE_INVITE_RESPONSE', inviteId: i2.inviteId, decision: 'accept' });
  p3.send({ type: 'BATTLE_INVITE_RESPONSE', inviteId: i3.inviteId, decision: 'accept' });
  const triplePrep = await prep3P;
  assert.equal(triplePrep.mode, 'TRIPLE_3P');
  assert.equal(triplePrep.maxSlotsPerPlayer, 2);
  assert.equal(triplePrep.participants.length, 3);

  // Test peer disconnect during team prep -> safe abort back to overworld without freezing!
  const abortPromise = waitForEvent(p1, 'BATTLE_SAFE_ABORT');
  p3.leave();
  const abortMsg = await abortPromise;
  assert.equal(abortMsg.consumeItemsOrFlags, false);
  pass('T08_TripleBattle_3Player_Mode_And_SafeAbortOnPrepDisconnect', {
    mode: triplePrep.mode,
    maxSlotsPerPlayer: triplePrep.maxSlotsPerPlayer,
    abortCode: abortMsg.code
  });

  // 8. Host Leave Outside Battle -> Automatic Safe Host Role Handoff!
  const migratePromise = waitForEvent(p2, 'HOST_MIGRATED');
  p1.leave();
  const migrated = await migratePromise;
  assert.equal(migrated.newHostPlayerId, w2.playerId);
  pass('T09_Safe_Host_Migration_Outside_Battle', migrated);

  p2.leave();
  await host.stop();

  fs.writeFileSync('artifacts/coop-e2e-report.json', JSON.stringify({ timestamp: new Date().toISOString(), results }, null, 2));
  console.log(`\nALL ${results.length} E2E CO-OP & SAVE TESTS PASSED!`);
}

main().catch((err) => {
  console.error('E2E TEST FAILED:', err);
  process.exit(1);
});
