import type { DatabaseSync } from 'node:sqlite';
import { createHash, createPublicKey, randomBytes, timingSafeEqual } from 'node:crypto';
import { hostname, platform, arch } from 'node:os';
import { isSandboxedComputer, UNSANDBOXED_COMPUTER_MESSAGE, type AgentProfile, type MachineInfo } from '../lib/agent-profile';
import { assertSandboxedComputer } from './computer-validation';
import { dockerStatus } from './hermes';
import { addColumn } from './db';
import { hostFolderExports } from './host-folders';

type MachineRow = { id: string; name: string; platform: string; arch: string; status: string; last_seen_at: string | null; local: number; reserved_agent_id: string | null; capabilities_json: string; credential_hash: string | null; revoked_at: string | null; encryption_public_key: string | null };
type CommandRow = { id: string; machine_id: string; agent_id: string | null; kind: string; payload_json: string; state: string; created_at: string; leased_at: string | null; finished_at: string | null; result_json: string | null };
const now = () => new Date().toISOString();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const safeEqual = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class MachineError extends Error { constructor(message: string, readonly status = 400) { super(message); } }
export const COMPUTER_REVOKED = 'Computer was revoked.';

// An RSA JWK from a runner. Stored only when it parses, so a malformed value cannot make
// every later dispatch throw somewhere further away.
function publicKey(value: unknown) {
  if (value === undefined || value === '') return null;
  try {
    if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 16_000) throw new Error();
    const jwk = JSON.parse(value);
    if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk) || jwk.kty !== 'RSA' || ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth'].some(name => name in jwk) || (jwk.alg !== undefined && jwk.alg !== 'RSA-OAEP-256')) throw new Error();
    if (jwk.use !== undefined && jwk.use !== 'enc' || jwk.key_ops !== undefined && (!Array.isArray(jwk.key_ops) || !jwk.key_ops.includes('encrypt') || jwk.key_ops.some((operation: unknown) => operation !== 'encrypt' && operation !== 'wrapKey'))) throw new Error();
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    if ((key.asymmetricKeyDetails?.modulusLength || 0) < 2048) throw new Error();
    return value;
  } catch { throw new MachineError('The runner supplied an invalid encryption key.'); }
}

export class Machines {
  onCommand?: (machineId: string) => void;
  constructor(readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS machines (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, arch TEXT NOT NULL,
      status TEXT NOT NULL, last_seen_at TEXT, local INTEGER NOT NULL DEFAULT 0,
      reserved_agent_id TEXT, capabilities_json TEXT NOT NULL, credential_hash TEXT,
      revoked_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS machine_pairings (
      id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, platform TEXT NOT NULL,
      expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runner_commands (
      id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, agent_id TEXT, kind TEXT NOT NULL,
      payload_json TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL,
      leased_at TEXT, finished_at TEXT, result_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_runner_commands_machine_state ON runner_commands(machine_id,state,created_at);
    CREATE TABLE IF NOT EXISTS runner_event_receipts (
      command_id TEXT NOT NULL, event_id TEXT NOT NULL, received_at TEXT NOT NULL,
      PRIMARY KEY(command_id,event_id)
    );
    CREATE TABLE IF NOT EXISTS agent_transfers (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, source_machine_id TEXT NOT NULL,
      destination_machine_id TEXT NOT NULL, state TEXT NOT NULL, detail TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, pending_profile_json TEXT
    );`);
    addColumn(db, 'agent_transfers', 'pending_profile_json', 'TEXT');
    addColumn(db, 'machines', 'encryption_public_key', 'TEXT');
    const finished = db.prepare("SELECT id FROM runner_commands WHERE state IN ('completed','failed')").all() as Array<{ id: string }>;
    for (const command of finished) db.prepare('UPDATE runner_commands SET payload_json=? WHERE id=?').run(this.spentPayload(command.id), command.id);
    const interrupted = db.prepare("SELECT agent_id,destination_machine_id FROM agent_transfers WHERE state IN ('queued','exporting','importing','verifying')").all() as Array<{ agent_id: string; destination_machine_id: string }>;
    for (const transfer of interrupted) db.prepare('UPDATE machines SET reserved_agent_id=NULL,updated_at=? WHERE id=? AND reserved_agent_id=?').run(now(), transfer.destination_machine_id, transfer.agent_id);
    db.prepare("UPDATE agent_transfers SET state='failed',detail='The coordinator restarted during transfer. The source assignment and data were preserved.',updated_at=? WHERE state IN ('queued','exporting','importing','verifying')").run(now());
    const stamp = now();
    const mock = process.env.OPEN_HARNESS_MOCK === '1', container = mock || dockerStatus().available;
    const capabilities = { container, direct: false, desktop: false, virtualDesktop: process.platform === 'linux' && container, detail: container ? 'Private agent workspaces are ready. Desktop control uses an isolated agent desktop.' : 'Finish Docker setup from Workspace settings.' };
    db.prepare(`INSERT INTO machines(id,name,platform,arch,status,last_seen_at,local,reserved_agent_id,capabilities_json,credential_hash,revoked_at,created_at,updated_at)
      VALUES('local',?,?,?,?,?,1,NULL,?,NULL,NULL,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,platform=excluded.platform,arch=excluded.arch,status='online',last_seen_at=excluded.last_seen_at,capabilities_json=excluded.capabilities_json,updated_at=excluded.updated_at`)
      .run(hostname() || 'This computer', platform(), arch(), 'online', stamp, JSON.stringify(capabilities), stamp, stamp);
  }

  private row(id: string) { return this.db.prepare('SELECT * FROM machines WHERE id=?').get(id) as MachineRow | undefined; }
  exists(id: string) { const row = this.row(id); return Boolean(row && !row.revoked_at); }
  private assigned(machineId: string) {
    let count = 0;
    for (const row of this.db.prepare('SELECT json FROM agent_profiles').all() as Array<{ json: string }>) {
      try { if ((JSON.parse(row.json) as AgentProfile).computer?.machineId === machineId) count++; } catch {}
    }
    return count;
  }
  private info(row: MachineRow): MachineInfo {
    const fresh = row.local || (row.last_seen_at && Date.now() - Date.parse(row.last_seen_at) < 45_000);
    const status = row.revoked_at ? 'revoked' : fresh ? 'online' : row.status === 'pairing' ? 'pairing' : 'offline';
    return { id: row.id, name: row.name, platform: ['linux','darwin','win32'].includes(row.platform) ? row.platform as MachineInfo['platform'] : 'unknown', arch: row.arch, status, lastSeenAt: row.last_seen_at, local: Boolean(row.local), reservedAgentId: row.reserved_agent_id, assignedAgents: this.assigned(row.id), capabilities: { ...JSON.parse(row.capabilities_json), direct: false, desktop: false }, ...(row.local ? { folderExports: hostFolderExports() } : {}) };
  }
  get(id: string) { const row = this.row(id); if (!row) throw new MachineError('Computer not found.', 404); return this.info(row); }
  list() { return (this.db.prepare('SELECT * FROM machines WHERE revoked_at IS NULL ORDER BY local DESC,name').all() as MachineRow[]).map(row => this.info(row)); }

  createPairing(input: { name?: string; platform?: string }, coordinatorUrl: string) {
    const target = ['linux','darwin','win32'].includes(String(input.platform)) ? String(input.platform) : 'linux';
    const code = Buffer.from(randomBytes(18)).toString('base64url');
    const id = crypto.randomUUID(), created = now(), expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    this.db.prepare('INSERT INTO machine_pairings VALUES(?,?,?,?,?,?,?)').run(id, hash(code), String(input.name || 'New computer').trim().slice(0, 80) || 'New computer', target, expiresAt, null, created);
    const sh = (value: string) => `'${value.replaceAll("'", "'\\''")}'`, ps = (value: string) => value.replaceAll("'", "''");
    const commands = {
      linux: `curl -fsSL ${sh(`${coordinatorUrl}/v1/install/runner.sh`)} | sh -s -- --coordinator ${sh(coordinatorUrl)} --pairing-code ${sh(code)}`,
      darwin: `curl -fsSL ${sh(`${coordinatorUrl}/v1/install/runner.sh`)} | sh -s -- --coordinator ${sh(coordinatorUrl)} --pairing-code ${sh(code)}`,
      win32: `$env:OPEN_HARNESS_COORDINATOR='${ps(coordinatorUrl)}'; $env:OPEN_HARNESS_PAIRING_CODE='${ps(code)}'; irm '${ps(`${coordinatorUrl}/v1/install/runner.ps1`)}' | iex`,
    };
    return { id, code, expiresAt, platform: target, command: commands[target as keyof typeof commands] };
  }
  pair(input: Record<string, unknown>) {
    const code = String(input.code || '');
    const pairing = this.db.prepare('SELECT * FROM machine_pairings WHERE code_hash=?').get(hash(code)) as { id: string; name: string; platform: string; expires_at: string; used_at: string | null } | undefined;
    if (!pairing || pairing.used_at || Date.parse(pairing.expires_at) <= Date.now()) throw new MachineError('This pairing code is invalid, expired, or already used.', 410);
    const id = `machine-${crypto.randomUUID()}`, token = Buffer.from(randomBytes(32)).toString('base64url'), stamp = now();
    const capabilities = input.capabilities && typeof input.capabilities === 'object' ? input.capabilities : { container: false, direct: false, desktop: false, virtualDesktop: false };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE machine_pairings SET used_at=? WHERE id=? AND used_at IS NULL').run(stamp, pairing.id);
      this.db.prepare('INSERT INTO machines(id,name,platform,arch,status,last_seen_at,local,reserved_agent_id,capabilities_json,credential_hash,revoked_at,created_at,updated_at,encryption_public_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, String(input.name || pairing.name).slice(0, 80), String(input.platform || pairing.platform), String(input.arch || 'unknown').slice(0, 40), 'online', stamp, 0, null, JSON.stringify(capabilities), hash(token), null, stamp, stamp, publicKey(input.encryptionPublicKey));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return { machine: this.get(id), machineId: id, token };
  }
  authenticate(machineId: string, token: string) { const row = this.row(machineId); return Boolean(row?.credential_hash && !row.revoked_at && safeEqual(row.credential_hash, hash(token))); }
  heartbeat(machineId: string, input: Record<string, unknown>) {
    if (!this.exists(machineId)) throw new MachineError('Computer not found or revoked.', 404);
    const stamp = now();
    this.db.prepare('UPDATE machines SET status=?,last_seen_at=?,capabilities_json=COALESCE(?,capabilities_json),encryption_public_key=COALESCE(?,encryption_public_key),updated_at=? WHERE id=?').run('online', stamp, input.capabilities ? JSON.stringify(input.capabilities) : null, publicKey(input.encryptionPublicKey), stamp, machineId);
    return this.get(machineId);
  }
  reconcileLeases(machineId: string, activeCommandIds: string[]) {
    const active = new Set(activeCommandIds), cutoff = new Date(Date.now() - 45_000).toISOString(), rows = this.db.prepare("SELECT * FROM runner_commands WHERE machine_id=? AND state='leased' AND leased_at<?").all(machineId, cutoff) as CommandRow[], uncertain = rows.filter(row => !active.has(row.id));
    for (const row of uncertain) {
      const stamp = now(), error = 'The runner restarted after accepting this command. It was not replayed because its outcome is uncertain.';
      this.db.prepare("UPDATE runner_commands SET state='failed',finished_at=?,result_json=? WHERE id=? AND state='leased'").run(stamp, JSON.stringify({ error, interrupted: true }), row.id);
      if (row.kind === 'export-agent' || row.kind === 'import-agent') {
        const transferId = String((JSON.parse(row.payload_json) as { transferId?: string }).transferId || '');
        const transfer = transferId ? this.db.prepare("SELECT id,destination_machine_id,agent_id FROM agent_transfers WHERE id=? AND state IN ('exporting','importing','verifying')").get(transferId) as { id: string; destination_machine_id: string; agent_id: string } | undefined : undefined;
        if (transfer) {
          this.db.prepare("UPDATE agent_transfers SET state='failed',detail=?,updated_at=? WHERE id=?").run(`${error} Source assignment and data were preserved.`, stamp, transfer.id);
          this.db.prepare('UPDATE machines SET reserved_agent_id=NULL,updated_at=? WHERE id=? AND reserved_agent_id=?').run(stamp, transfer.destination_machine_id, transfer.agent_id);
        }
      }
    }
    return uncertain.map(row => ({ ...row, payload: JSON.parse(row.payload_json) }));
  }
  reserve(machineId: string, agentId: string, reserve: boolean) {
    const row = this.row(machineId); if (!row || (reserve && row.revoked_at)) throw new MachineError('Computer not found.', 404);
    if (reserve && row.reserved_agent_id && row.reserved_agent_id !== agentId) throw new MachineError('This computer is reserved for another agent.', 409);
    this.db.prepare('UPDATE machines SET reserved_agent_id=?,updated_at=? WHERE id=?').run(reserve ? agentId : row.reserved_agent_id === agentId ? null : row.reserved_agent_id, now(), machineId);
  }
  canAssign(machineId: string, agentId: string) { const machine = this.get(machineId); if (machine.status === 'revoked') throw new MachineError('This computer has been revoked.', 409); if (machine.reservedAgentId && machine.reservedAgentId !== agentId) throw new MachineError('This computer is reserved for another agent.', 409); return machine; }
  // Leased commands are failed too: the runner holding them can no longer report back, and
  // whatever waits on them (a run, a probe, a transfer) should end now rather than time out.
  revoke(machineId: string) {
    if (machineId === 'local') throw new MachineError('The computer hosting this coordinator cannot be revoked.', 409);
    const row = this.row(machineId); if (!row) throw new MachineError('Computer not found.', 404); if (row.revoked_at) throw new MachineError(`${row.name} has already been revoked.`, 409);
    const stamp = now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE machines SET status='revoked',revoked_at=?,credential_hash=NULL,updated_at=? WHERE id=?").run(stamp, stamp, machineId);
      const cancelled = this.db.prepare("UPDATE runner_commands SET state='failed',finished_at=?,result_json=? WHERE machine_id=? AND state IN ('queued','leased')").run(stamp, JSON.stringify({ error: COMPUTER_REVOKED, revoked: true }), machineId);
      this.db.exec('COMMIT');
      return { ok: true, cancelledCommands: Number(cancelled.changes) };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  reconnect(machineId: string) { const machine = this.get(machineId); return { ok: machine.status === 'online', message: machine.status === 'online' ? `${machine.name} is connected.` : `Waiting for ${machine.name} to reconnect. The runner only needs outbound HTTPS access.` }; }
  test(machineId: string, profile?: AgentProfile) {
    const machine = this.get(machineId), issues: string[] = [];
    if (machine.status !== 'online') issues.push('Runner is offline.');
    if (profile && profile.computer.access !== 'direct' && !machine.capabilities.container) issues.push('Container execution is unavailable.');
    if (profile && !isSandboxedComputer(profile.computer)) issues.push(UNSANDBOXED_COMPUTER_MESSAGE);
    if (profile?.computer.desktop === 'virtual' && !machine.capabilities.virtualDesktop) issues.push('Private virtual desktops are available on Linux runners only.');
    return { ok: !issues.length, message: issues.length ? issues.join(' ') : `${machine.name} is ready for this agent.`, machine };
  }
  // Callers validate the machine and then await (secret sealing), so a revoke can land in
  // between. Guarding inside the insert keeps a revoked machine from ever gaining a command
  // nobody will lease or fail.
  enqueue(machineId: string, agentId: string | null, kind: string, payload: unknown) { this.checkSandbox(payload); const command = { id: crypto.randomUUID(), machineId, agentId, kind, state: 'queued', createdAt: now() }; const inserted = this.db.prepare('INSERT INTO runner_commands SELECT ?,?,?,?,?,?,?,NULL,NULL,NULL FROM machines WHERE id=? AND revoked_at IS NULL').run(command.id, machineId, agentId, kind, JSON.stringify(payload), command.state, command.createdAt, machineId); if (!inserted.changes) throw new MachineError(COMPUTER_REVOKED, 409); this.onCommand?.(machineId); return command; }
  command(id: string) { const row = this.db.prepare('SELECT * FROM runner_commands WHERE id=?').get(id) as CommandRow | undefined; if (!row) return null; let runId = ''; try { runId = String((JSON.parse(row.payload_json) as { runId?: unknown })?.runId || ''); } catch { runId = ''; } return { id: row.id, machineId: row.machine_id, agentId: row.agent_id, kind: row.kind, state: row.state, runId, result: row.result_json ? JSON.parse(row.result_json) : null }; }
  // Ownership of the command is not enough: without pinning the run as well, any paired
  // runner could post approval or clarification events against an unrelated agent's run
  // and park it in waiting_approval indefinitely. A command carries exactly one run.
  receiveEvent(machineId: string, commandId: string, eventId: string, runId: string) { const command = this.command(commandId); if (!command || command.machineId !== machineId) throw new MachineError('Runner command not found.', 404); if (command.runId !== runId) throw new MachineError('This event does not belong to the run its command was issued for.', 403); const changed = this.db.prepare('INSERT OR IGNORE INTO runner_event_receipts VALUES(?,?,?)').run(commandId, eventId, now()); return Boolean(changed.changes); }
  private checkSandbox(payload: unknown) {
    const value = payload as { snapshot?: AgentProfile; profile?: AgentProfile } | null;
    assertSandboxedComputer(value?.snapshot?.computer); assertSandboxedComputer(value?.profile?.computer);
  }
  // Store's constructor marks runs that were active at shutdown as interrupted. Their queued
  // commands would otherwise still be leased later and start work the coordinator no longer
  // tracks or can stop. Stop commands are kept: a runner may still be executing the run.
  // Transfer steps whose transfer the constructor already failed are retired the same way, so
  // a late export or import cannot run after the transfer was reported failed.
  failOrphanedQueued(isActive: (runId: string) => boolean) {
    const rows = this.db.prepare("SELECT id, machine_id, kind, payload_json FROM runner_commands WHERE state='queued'").all() as Array<{ id: string; machine_id: string; kind: string; payload_json: string }>;
    let failed = 0;
    for (const row of rows) {
      const runId = row.kind === 'stop' ? '' : this.command(row.id)?.runId;
      let transferId = '';
      if (row.kind === 'export-agent' || row.kind === 'import-agent') { try { transferId = String((JSON.parse(row.payload_json) as { transferId?: unknown })?.transferId || ''); } catch { transferId = ''; } }
      const transferGone = transferId && !this.db.prepare("SELECT 1 FROM agent_transfers WHERE id=? AND state IN ('queued','exporting','importing','verifying')").get(transferId);
      if (transferGone) { this.finish(row.machine_id, row.id, { error: 'The coordinator restarted before a runner accepted this transfer step, and the transfer was failed.', interrupted: true }, true); failed++; }
      else if (runId && !isActive(runId)) { this.finish(row.machine_id, row.id, { error: 'The coordinator restarted before a runner accepted this command, and its run was interrupted.', interrupted: true }, true); failed++; }
    }
    return failed;
  }
  poll(machineId: string) {
    const rows = this.db.prepare("SELECT * FROM runner_commands WHERE machine_id=? AND state='queued' ORDER BY created_at LIMIT 10").all(machineId) as CommandRow[];
    const leased = now(), commands = [];
    for (const row of rows) {
      // A sealed transfer can fill the bounded response; deliver it without other durable commands.
      if(row.kind==='import-agent'&&commands.length)break;
      const payload = JSON.parse(row.payload_json);
      try { this.checkSandbox(payload); }
      catch (error) { this.finish(machineId, row.id, { error: error instanceof Error ? error.message : UNSANDBOXED_COMPUTER_MESSAGE }, true); continue; }
      this.db.prepare("UPDATE runner_commands SET state='leased',leased_at=? WHERE id=? AND state='queued'").run(leased, row.id);
      commands.push({ id: row.id, agentId: row.agent_id, kind: row.kind, payload, createdAt: row.created_at });
      if(row.kind==='import-agent')break;
    }
    return commands;
  }
  finish(machineId: string, commandId: string, result: unknown, failed = false) { const existing = this.command(commandId); if (!existing || existing.machineId !== machineId) throw new MachineError('Runner command not found.', 404); if (['completed','failed'].includes(existing.state)) return { ok: true, duplicate: true }; this.db.prepare("UPDATE runner_commands SET state=?,finished_at=?,result_json=?,payload_json=? WHERE id=? AND machine_id=? AND state IN ('queued','leased')").run(failed ? 'failed' : 'completed', now(), JSON.stringify(result), this.spentPayload(commandId), commandId, machineId); return { ok: true }; }
  // A finished command keeps only what a later lookup needs. Nothing rereads the credential
  // material it carried, and a queue table is a poor place to leave any copy of it.
  private spentPayload(commandId: string) {
    const row = this.db.prepare('SELECT payload_json FROM runner_commands WHERE id=?').get(commandId) as { payload_json: string } | undefined;
    try {
      const payload = JSON.parse(row?.payload_json || '{}') as Record<string, unknown>;
      delete payload.secrets; delete payload.encryptedSecrets; delete payload.bundle; delete payload.sealedTransfer; delete payload.encrypted; delete payload.input;
      return JSON.stringify(payload);
    } catch { return '{}'; }
  }
  encryptionKey(machineId: string) { return this.row(machineId)?.encryption_public_key || ''; }
  transfer(agentId: string, source: string, destination: string, pendingProfile?: AgentProfile) { assertSandboxedComputer(pendingProfile?.computer); if (this.transferring(agentId)) throw new MachineError('This agent is already transferring. Wait for it to finish before changing computers again.', 409); if (source === destination) throw new MachineError('This agent is already on that computer.', 409); this.canAssign(destination, agentId); const id = crypto.randomUUID(), stamp = now(); this.db.prepare('INSERT INTO agent_transfers(id,agent_id,source_machine_id,destination_machine_id,state,detail,created_at,updated_at,pending_profile_json) VALUES(?,?,?,?,?,?,?,?,?)').run(id, agentId, source, destination, 'queued', 'Waiting for active work to finish.', stamp, stamp, pendingProfile ? JSON.stringify(pendingProfile) : null); return { id, agentId, sourceMachineId: source, destinationMachineId: destination, state: 'queued', detail: 'Waiting for active work to finish.', pendingProfile }; }
  transferring(agentId: string) { return Boolean(this.db.prepare("SELECT 1 FROM agent_transfers WHERE agent_id=? AND state IN ('queued','exporting','importing','verifying') LIMIT 1").get(agentId)); }
  transferStatus(agentId: string) { const row = this.db.prepare('SELECT state,detail FROM agent_transfers WHERE agent_id=? ORDER BY created_at DESC LIMIT 1').get(agentId) as { state: string; detail: string } | undefined; return row || null; }
  setTransfer(id: string, state: string, detail: string) { this.db.prepare('UPDATE agent_transfers SET state=?,detail=?,updated_at=? WHERE id=?').run(state, detail, now(), id); }
}
