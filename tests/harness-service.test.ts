import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { draftProfile, type AgentProfile, type ProfileResponse } from '../lib/agent-profile';
import type { HarnessId } from '../lib/harness';

const port = 14387, base = `http://127.0.0.1:${port}`, root = mkdtempSync(join(tmpdir(), 'harness-selection-service-'));
let child: ChildProcess, token = '', output = '';
type Run = { id: string; state: string; result: string; error?: string };
type Events = { events: Array<{ type: string; payload: { harness?: string; approvalId?: string } }> };
async function start() {
  output = '';
  child = spawn(process.execPath, ['--import', 'tsx', 'runtime/service.ts'], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, OPEN_HARNESS_MOCK: '1', OPEN_HARNESS_DISABLE_OS_VAULT: '1', OPEN_HARNESS_PORT: String(port), OPEN_HARNESS_STATE_DIR: root }, stdio: 'pipe' });
  child.stdout?.on('data', data => { output = (output + data).slice(-8000); });
  child.stderr?.on('data', data => { output = (output + data).slice(-8000); });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Service exited during startup: ${output}`);
    try { const response = await fetch(base + '/v1/bootstrap'); if (response.ok) { token = (await response.json() as { token: string }).token; return; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error(`Service did not start: ${output}`);
}
async function stop() { if (child && child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await exited; } }
async function request<T>(path: string, method = 'GET', body?: unknown, headers?: Record<string, string>): Promise<T> {
  const response = await fetch(base + path, { method, headers: headers || { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(JSON.stringify(value)), { status: response.status });
  return value as T;
}
function fresh(id: string, harness: HarnessId = 'hermes', machineId = 'local'): AgentProfile {
  const value = draftProfile({ id, name: id, role: 'Harness tester', description: '', tone: 0, instructions: 'Keep the instructions.', memory: [] });
  return { ...value, harness, computer: { ...value.computer, machineId }, model: { inherit: false, provider: harness === 'claude-code' ? 'anthropic' : 'openai', model: harness === 'claude-code' ? 'sonnet' : 'gpt-5-codex', credentialRef: harness === 'claude-code' ? 'HARNESS_TEST_ANTHROPIC' : 'HARNESS_TEST_OPENAI', baseUrl: '' } };
}
const readProfile = (id: string) => request<ProfileResponse>(`/v1/agents/${id}/profile`);
const save = (profile: AgentProfile) => request<ProfileResponse>(`/v1/agents/${profile.id}/profile`, 'PUT', profile);
async function waitRun(id: string, states = ['completed', 'failed', 'cancelled']) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) { const run = await request<Run>(`/v1/runs/${id}`); if (states.includes(run.state)) return run; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error(`Run ${id} timed out. ${output}`);
}
async function ready(id: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) { const value = await readProfile(id); if (value.harnessInstallation?.state === 'ready') return value; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error(`Harness installation timed out for ${id}.`);
}
async function pair(name: string) {
  const pairing = await request<{ code: string }>('/v1/machines', 'POST', { name, platform: 'linux' });
  const paired = await request<{ machineId: string; token: string }>('/v1/runner/pair', 'POST', { code: pairing.code, name, platform: 'linux', arch: 'x64', capabilities: { container: true, direct: false, desktop: false, virtualDesktop: false } }, { 'Content-Type': 'application/json' });
  return { ...paired, headers: { Authorization: `Bearer ${paired.token}`, 'X-Open-Harness-Machine': paired.machineId, 'Content-Type': 'application/json' } };
}
type Commands = { commands: Array<{ id: string; kind: string; payload: Record<string, unknown> }> };

test.before(async () => {
  await start();
  for (const name of ['HARNESS_TEST_OPENAI', 'HARNESS_TEST_ANTHROPIC']) await request('/v1/secrets', 'POST', { name, value: 'mock-secret-do-not-send-to-installer' });
});
test.after(async () => { await stop(); rmSync(root, { recursive: true, force: true }); });

test('all harness choices install locally, use their adapter, and survive restart', async () => {
  const catalog = await request<{ harnesses: Array<{ id: string }> }>('/v1/harnesses');
  assert.deepEqual(catalog.harnesses.map(item => item.id), ['hermes', 'claude-code', 'codex']);
  const saved: AgentProfile[] = [];
  for (const harness of ['hermes', 'claude-code', 'codex'] as const) {
    const profile = fresh(`saved-${harness}`, harness);
    saved.push((await save(profile)).profile);
    assert.equal((await ready(profile.id)).harnessInstallation?.harness, harness);
    const run = await request<Run>('/v1/runs', 'POST', { agentId: profile.id, prompt: 'Verify the selected harness.' });
    const completed = await waitRun(run.id);
    assert.equal(completed.state, 'completed', completed.error);
    assert.equal(completed.result, `${harness === 'hermes' ? 'Hermes' : harness === 'codex' ? 'Codex' : 'Claude Code'} mock completed the task.`);
    const events = await request<Events>(`/v1/runs/${run.id}/events`);
    assert.equal(events.events.find(event => event.type === 'profile.applied')?.payload.harness, harness);
  }
  await stop(); await start();
  for (const profile of saved) { const restored = await readProfile(profile.id); assert.deepEqual(restored.profile, profile); assert.equal(restored.harnessInstallation?.state, 'ready'); }
  await request('/v1/agents/saved-codex/harness', 'POST', {});
  assert.equal((await ready('saved-codex')).harnessInstallation?.state, 'ready');
});

test('swapping harnesses preserves a running task and applies to the next queued task', async () => {
  const profile = (await save(fresh('swappable'))).profile;
  const first = await request<Run>('/v1/runs', 'POST', { agentId: profile.id, prompt: 'MOCK_APPROVAL hold the current harness' });
  await waitRun(first.id, ['waiting_approval']);
  const next = await request<Run>('/v1/runs', 'POST', { agentId: profile.id, prompt: 'Use the newly selected harness.' });
  assert.equal((await request<Run>(`/v1/runs/${next.id}`)).state, 'queued');
  const switched = await save({ ...fresh(profile.id, 'codex'), revision: profile.revision });
  assert.equal(switched.pending, true);
  assert.equal(switched.activeRevision, profile.revision);
  const events = await request<Events>(`/v1/runs/${first.id}/events`);
  assert.equal(events.events.find(event => event.type === 'profile.applied')?.payload.harness, 'hermes');
  const approvalId = events.events.find(event => event.type === 'approval.request')?.payload.approvalId;
  assert.ok(approvalId);
  await request(`/v1/runs/${first.id}/approval`, 'POST', { approvalId, decision: 'approve' });
  assert.equal((await waitRun(first.id)).result, 'Hermes mock completed the task.');
  assert.equal((await waitRun(next.id)).result, 'Codex mock completed the task.');
  const nextEvents = await request<Events>(`/v1/runs/${next.id}/events`);
  assert.equal(nextEvents.events.find(event => event.type === 'profile.applied')?.payload.harness, 'codex');
});

test('an invalid harness cannot change a saved profile revision', async () => {
  const before = await readProfile('saved-codex');
  await assert.rejects(save({ ...before.profile, harness: '../arbitrary-runtime' as HarnessId }), { status: 400 });
  assert.deepEqual((await readProfile('saved-codex')).profile, before.profile);
});

test('remote installs are queued once on the assigned machine and contain no credentials', async () => {
  const machine = await pair('Harness destination'), otherMachine = await pair('Other destination');
  const first = await save(fresh('remote-one', 'claude-code', machine.machineId));
  assert.equal(first.harnessInstallation?.state, 'queued');
  await save({ ...first.profile, description: 'Another save uses the same install.' });
  await save(fresh('remote-two', 'claude-code', machine.machineId));
  const commands = await request<Commands>('/v1/runner/commands', 'GET', undefined, machine.headers);
  assert.equal(commands.commands.length, 1);
  const installation = commands.commands[0];
  assert.equal(installation.kind, 'install-harness');
  assert.deepEqual(installation.payload, { harness: 'claude-code' });
  assert.equal((await readProfile('remote-two')).harnessInstallation?.state, 'installing');
  assert.equal((await request<Commands>('/v1/runner/commands', 'GET', undefined, otherMachine.headers)).commands.length, 0);
  await request(`/v1/runner/commands/${installation.id}/complete`, 'POST', { result: { harness: 'claude-code', state: 'ready' } }, machine.headers);
  assert.equal((await readProfile('remote-one')).harnessInstallation?.state, 'ready');
  assert.equal((await readProfile('remote-two')).harnessInstallation?.state, 'ready');
  await save({ ...(await readProfile('remote-one')).profile, description: 'Installed harness reused.' });
  assert.equal((await request<Commands>('/v1/runner/commands', 'GET', undefined, machine.headers)).commands.length, 0);
});

test('an offline machine keeps its installation queued until its runner reconnects', async () => {
  const machine = await pair('Offline destination');
  const db = new DatabaseSync(join(root, 'state.db'));
  try { db.prepare('UPDATE machines SET last_seen_at=? WHERE id=?').run(new Date(Date.now() - 120_000).toISOString(), machine.machineId); } finally { db.close(); }
  const saved = await save(fresh('offline-agent', 'codex', machine.machineId));
  assert.equal(saved.machine?.status, 'offline');
  assert.equal(saved.harnessInstallation?.state, 'queued');
  assert.match(saved.harnessInstallation?.detail || '', /runner connects/);
  await request('/v1/runner/heartbeat', 'POST', {}, machine.headers);
  const commands = await request<Commands>('/v1/runner/commands', 'GET', undefined, machine.headers);
  assert.equal(commands.commands.length, 1);
  assert.deepEqual(commands.commands[0].payload, { harness: 'codex' });
  await request(`/v1/runner/commands/${commands.commands[0].id}/complete`, 'POST', { error: 'Disk full on destination.' }, machine.headers);
  assert.equal((await readProfile('offline-agent')).harnessInstallation?.state, 'failed');
  const retried = await request<ProfileResponse>('/v1/agents/offline-agent/harness', 'POST', {});
  assert.equal(retried.harnessInstallation?.state, 'queued');
  const retry = await request<Commands>('/v1/runner/commands', 'GET', undefined, machine.headers);
  assert.equal(retry.commands.length, 1);
  assert.notEqual(retry.commands[0].id, commands.commands[0].id);
  assert.deepEqual(retry.commands[0].payload, { harness: 'codex' });
});
