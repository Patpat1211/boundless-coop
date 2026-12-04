import fs from 'node:fs';
import path from 'node:path';
import { saveRawSha256, detectSaveFormat } from './save-converter.mjs';

/**
 * Write-Ahead Log (WAL) & Idempotent Commit Manager for Co-op Battle Results per independent Save.
 * Separates "RESULT_RECEIVED" (ack receipt) from "SAVE_COMMITTED_AND_VERIFIED" (durable disk write + readback check).
 */
export class AtomicBattleLedger {
  constructor(ledgerDir) {
    this.ledgerDir = ledgerDir;
    fs.mkdirSync(this.ledgerDir, { recursive: true });
  }

  _journalPath(profileId) {
    const safe = String(profileId).replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.ledgerDir, `${safe}.ledger.json`);
  }

  _backupPath(profileId, battleId) {
    const safeP = String(profileId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeB = String(battleId).replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.ledgerDir, `${safeP}.${safeB}.pre.bak`);
  }

  loadJournal(profileId) {
    const p = this._journalPath(profileId);
    if (!fs.existsSync(p)) {
      return { profileId, entries: {} };
    }
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  }

  _saveJournalAtomic(profileId, journal) {
    const p = this._journalPath(profileId);
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(journal, null, 2));
    fs.renameSync(tmp, p);
  }

  hasCommitted(profileId, battleId) {
    const j = this.loadJournal(profileId);
    return j.entries[battleId]?.status === 'COMMITTED_VERIFIED';
  }

  /**
   * Step 1: Record receipt of authoritative battle result BEFORE mutating save.
   * Idempotent if duplicate result packet arrives.
   */
  recordResultReceived(profileId, savePath, battleId, receipt) {
    const j = this.loadJournal(profileId);
    const existing = j.entries[battleId];
    if (existing?.status === 'COMMITTED_VERIFIED') {
      return { duplicate: true, status: 'COMMITTED_VERIFIED', entry: existing };
    }

    const currentSaveBuf = fs.readFileSync(savePath);
    const preSha = saveRawSha256(currentSaveBuf);
    const bakPath = this._backupPath(profileId, battleId);
    if (!fs.existsSync(bakPath)) {
      fs.writeFileSync(bakPath, currentSaveBuf);
    }

    const entry = {
      battleId,
      profileId,
      savePath,
      status: 'PENDING_APPLY',
      receivedAt: existing?.receivedAt || new Date().toISOString(),
      preApplySha256: existing?.preApplySha256 || preSha,
      postApplySha256: null,
      receipt
    };
    j.entries[battleId] = entry;
    this._saveJournalAtomic(profileId, j);
    return { duplicate: !!existing, status: 'RESULT_RECEIVED', entry };
  }

  /**
   * Step 2: Apply mutatorFn(rawSaveBuffer, receipt) -> newSaveBuffer once, write atomically,
   * re-read from disk to verify integrity & SHA-256, and mark COMMITTED_VERIFIED.
   */
  commitAndVerifySave(profileId, battleId, mutatorFn) {
    const j = this.loadJournal(profileId);
    const entry = j.entries[battleId];
    if (!entry) throw new Error(`No recorded receipt for battleId=${battleId}`);
    if (entry.status === 'COMMITTED_VERIFIED') {
      return { alreadyCommitted: true, postApplySha256: entry.postApplySha256, entry };
    }

    const bakPath = this._backupPath(profileId, battleId);
    const baseBuf = fs.existsSync(bakPath) ? fs.readFileSync(bakPath) : fs.readFileSync(entry.savePath);

    // Execute deterministic single-application mutator
    const updatedBuf = mutatorFn(Buffer.from(baseBuf), entry.receipt);
    if (!Buffer.isBuffer(updatedBuf) || updatedBuf.length < 524288) {
      throw new Error('Mutator produced invalid save buffer size');
    }

    const expectedSha = saveRawSha256(updatedBuf);
    const tmpSave = `${entry.savePath}.tmp`;
    fs.writeFileSync(tmpSave, updatedBuf);
    fs.renameSync(tmpSave, entry.savePath);

    // Re-read from disk to verify write persistence & format
    const reloaded = fs.readFileSync(entry.savePath);
    const verifiedFormat = detectSaveFormat(reloaded);
    const actualSha = saveRawSha256(reloaded);
    if (actualSha !== expectedSha || verifiedFormat.rawBytes < 524288) {
      throw new Error(`SAVE_VERIFICATION_FAILED: expected ${expectedSha}, got ${actualSha}`);
    }

    entry.status = 'COMMITTED_VERIFIED';
    entry.committedAt = new Date().toISOString();
    entry.postApplySha256 = actualSha;
    this._saveJournalAtomic(profileId, j);

    // Clean up pre-apply backup once verified
    if (fs.existsSync(bakPath)) {
      try { fs.unlinkSync(bakPath); } catch {}
    }

    return { alreadyCommitted: false, postApplySha256: actualSha, entry };
  }

  /**
   * Crash recovery on app launch: replays any PENDING_APPLY entry safely from its pre-apply backup.
   */
  recoverPendingCommits(profileId, mutatorFn) {
    const j = this.loadJournal(profileId);
    const recovered = [];
    for (const [battleId, entry] of Object.entries(j.entries)) {
      if (entry.status === 'PENDING_APPLY') {
        const res = this.commitAndVerifySave(profileId, battleId, mutatorFn);
        recovered.push({ battleId, postApplySha256: res.postApplySha256 });
      }
    }
    return recovered;
  }
}
