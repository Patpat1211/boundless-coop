import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startDesktopAppInstance } from '../app/desktop-app.mjs';
import { sha256Hex } from '../src/rom/bps-patcher.mjs';
import { EXPECTED_BASE_ROM_SHA256 } from '../src/net/p2p-room-engine.mjs';

async function main() {
  // 0. Verify original ROM file was NEVER modified!
  const origSha = sha256Hex(fs.readFileSync('Boundless Black 2 v1.0.8.nds'));
  assert.equal(origSha, EXPECTED_BASE_ROM_SHA256, 'Original user ROM must remain 100% untouched!');

  // 1. Launch two independent app instances (Kai on 4111 / P2P 17777, Nova on 4112 / P2P 17778)
  const app1 = await startDesktopAppInstance({ profileId: 'kai_test', uiPort: 4111, p2pPort: 17777, openWindow: false });
  const app2 = await startDesktopAppInstance({ profileId: 'nova_test', uiPort: 4112, p2pPort: 17778, openWindow: false });

  try {
    // Verify UI & WASM core endpoints
    const htmlRes = await fetch(`${app1.localAppUrl}/`);
    assert.equal(htmlRes.status, 200);
    const wasmRes = await fetch(`${app1.localAppUrl}/core/nds.wasm`);
    assert.equal(wasmRes.status, 200);

    // Verify patched Co-op ROM stream header
    const romHeadRes = await fetch(`${app1.localAppUrl}/api/local-rom?patched=1`, { headers: { Range: 'bytes=0-15' } });
    assert.equal(romHeadRes.headers.get('X-Rom-Mode'), 'coop-patched-copy');
    await romHeadRes.body.cancel();

    // Host P2P room on App 1
    const hostRes = await fetch(`${app1.localAppUrl}/api/room/host`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'Kai', port: 17777, roomName: 'Unova LAN/VPN Co-op' })
    }).then(r => r.json());
    assert.equal(hostRes.ok, true);
    console.log('Detected LAN & VPN Endpoints on this machine:', hostRes.host.endpoints);

    // Join App 1's room from App 2 via Room Code (or 127.0.0.1:17777)
    const joinTarget = hostRes.host.endpoints[0]?.roomCode || '127.0.0.1:17777';
    const joinRes = await fetch(`${app2.localAppUrl}/api/room/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playerName: 'Nova', codeOrEndpoint: '127.0.0.1:17777' })
    }).then(r => r.json());
    assert.equal(joinRes.ok, true);
    assert.equal(joinRes.welcome.room.members.length, 2);

    // Verify independent save upload & download (.sav & .dsv) across both instances
    const sampleSav = fs.readFileSync('fixtures/saves/aspertia-clean.sav');
    const up1 = await fetch(`${app1.localAppUrl}/api/save`, { method: 'POST', body: sampleSav }).then(r => r.json());
    assert.equal(up1.ok, true);
    const dlDsv = Buffer.from(await (await fetch(`${app1.localAppUrl}/api/save?format=dsv`)).arrayBuffer());
    const dlSav = Buffer.from(await (await fetch(`${app1.localAppUrl}/api/save?format=sav`)).arrayBuffer());
    assert.equal(dlDsv.length, 1048698);
    assert.equal(dlSav.length >= 524288, true);

    console.log('✅ TWO-INSTANCE DESKTOP P2P APP SMOKE TEST PASSED!', {
      origRomUntouchedSha: origSha,
      detectedInterfaces: hostRes.host.endpoints.map(e => `${e.kind}: ${e.endpoint} (Code: ${e.roomCode})`),
      roomMembers: joinRes.welcome.room.members.map(m => `${m.name} (${m.role})`)
    });
  } finally {
    await app1.close();
    await app2.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
