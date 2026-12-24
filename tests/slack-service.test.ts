import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentProfile, ConnectorConfig, ModelChoice, ProfileResponse, ToolInfo } from '../lib/agent-profile';
import type { CredentialRecord, CredentialUsage } from '../lib/credentials';
import type { PersistentRun } from '../lib/control-client';
import { exportAgentFiles } from '../runtime/transfer-files';

const port = 14329, base = `http://127.0.0.1:${port}`, state = mkdtempSync(join(tmpdir(), 'harness-slack-service-'));
const TOKEN = 'xoxb-123456-slack-service-primary', OTHER_TOKEN = 'xoxb-654321-slack-service-other', ROTATED = 'xoxe.xoxb-1-slack-service-rotated';
const REF = 'SLACK_WORKSPACE', OTHER_REF = 'SLACK_OTHER', READ_TOOL = 'mcp__slack_work__read_channel';
const budget = 30_000;
let child: ChildProcess, token = '';

async function start() {
  child = spawn(process.execPath, ['--import', 'tsx', 'runtime/service.ts'], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, OPEN_HARNESS_MOCK: '1', OPEN_HARNESS_PORT: String(port), OPEN_HARNESS_STATE_DIR: state, OPEN_HARNESS_DISABLE_OS_VAULT: '1' }, stdio: 'pipe' });
  let startupError = ''; child.stdout?.resume(); child.stderr?.on('data', part => { startupError = (startupError + String(part)).slice(-4000); });
  const deadline = Date.now() + budget;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Slack test service exited before startup: ${startupError}`);
    try { const response = await fetch(`${base}/v1/bootstrap`); if (response.ok) { token = (await response.json() as { token: string }).token; return; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Slack test service did not start.');
}
async function stop() { if (child && child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await exited; } }
async function raw(path: string, method = 'GET', body?: unknown) {
  return fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await raw(path, method, body), value = await response.json();
  assert.ok(response.ok, `${method} ${path} failed with HTTP ${response.status}`); return value as T;
}
async function profile(id = 'atlas') { return (await request<ProfileResponse>(`/v1/agents/${id}/profile`)).profile; }
const save = (value: AgentProfile) => request<ProfileResponse>(`/v1/agents/${value.id}/profile`, 'PUT', value);
const connector = (secretRef = REF): ConnectorConfig => ({ id: 'slack-work', name: 'slack_work', kind: 'slack', command: 'node', args: [], secretRef, enabled: true });
const agentFile = (name: string, id = 'atlas') => readFileSync(join(state, 'agents', id, 'profile', name), 'utf8');
async function run(id = 'atlas') {
  const created = await request<PersistentRun>('/v1/runs', 'POST', { agentId: id, prompt: 'Prepare the selected Slack connection.' });
  const deadline = Date.now() + budget;
  while (Date.now() < deadline) {
    const current = await request<PersistentRun>(`/v1/runs/${created.id}`);
    if (['completed', 'failed', 'cancelled', 'interrupted'].includes(current.state)) { assert.equal(current.state, 'completed', current.error || 'Mock run failed.'); return current; }
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('Slack test run timed out.');
}
function assertNoSecrets(value: unknown) { const text = typeof value === 'string' ? value : JSON.stringify(value); for (const secret of [TOKEN, OTHER_TOKEN, ROTATED]) assert.equal(text.includes(secret), false, 'A credential value escaped its managed secret destination.'); }

test.before(async () => {
  await start();
  await request('/v1/agents/sync', 'POST', { agents: ['atlas', 'scout'].map(id => ({ id, name: id, role: 'Assistant', description: '', tone: 1, instructions: 'Keep context.', memory: [] })) });
  await request('/v1/credentials', 'POST', { ref: REF, label: 'Slack workspace', provider: 'slack', value: ` ${TOKEN} ` });
  await request('/v1/credentials', 'POST', { ref: OTHER_REF, label: 'Other Slack workspace', provider: 'slack', value: OTHER_TOKEN });
});
test.after(async () => { await stop(); rmSync(state, { recursive: true, force: true }); });

test('Slack credential checks require authorization and a present Slack credential', async () => {
  const unauthenticated = await fetch(`${base}/v1/credentials/${REF}/check`, { method: 'POST' });
  assert.equal(unauthenticated.status, 401);
  const result = await request<{ ok: boolean; message: string }>(`/v1/credentials/${REF}/check`, 'POST');
  assert.equal(result.ok, true); assert.match(result.message, /Mock Slack/); assert.match(result.message, /No request was sent/); assertNoSecrets(result);
  assert.equal((await raw(`/v1/credentials/${REF}/check`)).status, 405);
  assert.equal((await raw('/v1/credentials/UNKNOWN_SLACK/check', 'POST')).status, 404);
  const generic = await request<CredentialRecord>('/v1/credentials', 'POST', { label: 'Generic API key', value: 'generic-test-secret' });
  assert.equal((await raw(`/v1/credentials/${generic.ref}/check`, 'POST')).status, 400);
  assert.equal((await raw('/v1/credentials', 'POST', { label: 'Invalid Slack', provider: 'slack', value: 'xoxp-user-token' })).status, 400);
  await request('/v1/credentials', 'POST', { ref: 'MISSING_SLACK', label: 'Missing Slack', provider: 'slack', value: 'xoxb-missing-test-secret' });
  await stop();
  const stored = JSON.parse(readFileSync(join(state, 'secrets.json'), 'utf8')); delete stored.MISSING_SLACK;
  writeFileSync(join(state, 'secrets.json'), JSON.stringify(stored), { mode: 0o600 });
  await start();
  assert.equal((await raw('/v1/credentials/MISSING_SLACK/check', 'POST')).status, 409);
});

test('Slack connector checks expose canonical tools without granting them or claiming a runtime handshake', async () => {
  const before = await profile();
  const checked = await request<{ status: string; message: string; tools: ToolInfo[] }>('/v1/agents/atlas/connector-check', 'POST', { connector: connector() });
  assert.equal(checked.status, 'authenticated'); assert.match(checked.message, /Mock Slack/);
  assert.deepEqual(checked.tools.map(tool => tool.id), ['mcp__slack_work__list_channels', READ_TOOL, 'mcp__slack_work__send_message']);
  assertNoSecrets(checked);
  assert.deepEqual(await profile(), before, 'A check must not persist a draft or grant Slack tools.');
  const missing = await request<{ status: string; tools: ToolInfo[] }>('/v1/agents/atlas/connector-check', 'POST', { connector: connector('MISSING_SLACK') });
  assert.equal(missing.status, 'missing_credentials'); assert.deepEqual(missing.tools, []);
});

test('enabled Slack connections receive only their selected token and keep values out of configuration, APIs, and exports', async () => {
  for (const [id, ref] of [['atlas', REF], ['scout', OTHER_REF]]) {
    const current = await profile(id);
    await save({ ...current, model: { inherit: false, provider: 'mock', model: 'mock', credentialRef: '', baseUrl: '' }, connectors: [connector(ref)], allowedTools: [READ_TOOL] });
  }
  const current = await run(); await run('scout');
  const env = agentFile('.env'), scoutEnv = agentFile('.env', 'scout');
  assert.ok(env.includes(TOKEN)); assert.equal(env.includes(OTHER_TOKEN), false);
  assert.ok(scoutEnv.includes(OTHER_TOKEN)); assert.equal(scoutEnv.includes(TOKEN), false);
  assert.equal(statSync(join(state, 'agents/atlas/profile/.env')).mode & 0o777, 0o600);
  const config = JSON.parse(agentFile('config.yaml'));
  assert.deepEqual(config.mcp_servers.slack_work, { command: 'node', args: ['/run/open-harness/slack.mjs'], env: { SLACK_BOT_TOKEN: '${SLACK_WORKSPACE}' } });
  assertNoSecrets(config);
  for (const path of ['/v1/credentials', `/v1/credentials/${REF}`, '/v1/agents/atlas/profile', '/v1/agents', '/v1/health', '/v1/support-bundle', '/v1/machines/local/secrets', `/v1/runs/${current.id}`, `/v1/runs/${current.id}/events`]) assertNoSecrets(await request(path));
  const bundle = exportAgentFiles(state, 'atlas');
  assert.equal(bundle.files.some(file => file.path === 'profile/.env' || file.path === 'profile/config.yaml'), false);
  for (const file of bundle.files) assertNoSecrets(Buffer.from(file.data, 'base64').toString('utf8'));
  assert.ok((await request<CredentialRecord>(`/v1/credentials/${REF}`)).lastUsedAt);
});

test('Slack token rotation takes effect on the next run without changing its profile reference', async () => {
  const before = await profile();
  const replaced = await request<CredentialRecord>(`/v1/credentials/${REF}/value`, 'POST', { value: ` ${ROTATED} ` });
  assert.equal(replaced.ref, REF); assertNoSecrets(replaced);
  assert.deepEqual(await profile(), before);
  await run();
  assert.ok(agentFile('.env').includes(ROTATED)); assert.equal(agentFile('.env').includes(TOKEN), false);
  assert.equal((await raw(`/v1/credentials/${REF}/value`, 'POST', { value: 'xapp-invalid-replacement' })).status, 400);
  await run(); assert.ok(agentFile('.env').includes(ROTATED));
});

test('disabling Slack removes its secret, configuration, and tool grants from the next run', async () => {
  const current = await profile();
  await save({ ...current, connectors: current.connectors.map(item => ({ ...item, enabled: false })) });
  await run();
  assertNoSecrets(agentFile('.env'));
  assert.equal(JSON.parse(agentFile('config.yaml')).mcp_servers.slack_work, undefined);
  const policy = JSON.parse(readFileSync(join(state, 'agents/atlas/managed/policy.json'), 'utf8'));
  assert.equal(policy.allowedTools.includes(READ_TOOL), false);
  const record = await request<CredentialRecord>(`/v1/credentials/${REF}`);
  assert.ok(record.usage.uses.some(use => use.kind === 'agent-connector' && use.agentId === 'atlas' && !use.enabled));
});

test('incompatible Slack reassignment preserves the source token, profiles, and workspace defaults', async () => {
  const incompatible = await request<CredentialRecord>('/v1/credentials', 'POST', { label: 'Replacement model key', provider: 'openai', value: 'test-openai-model-key' });
  await request(`/v1/credentials/${REF}`, 'PUT', { provider: '' });
  const originalDefaults = await request<{ revision: number; model: ModelChoice }>('/v1/workspace/model');
  await request('/v1/workspace/model', 'PUT', { revision: originalDefaults.revision, model: { provider: 'mock', model: 'mock', credentialRef: REF, baseUrl: '' } });
  const before = await profile(), defaults = await request<{ revision: number; model: ModelChoice }>('/v1/workspace/model');
  const source = await request<CredentialRecord>(`/v1/credentials/${REF}`), stored = readFileSync(join(state, 'secrets.json'), 'utf8');
  assert.ok(source.usage.uses.some(use => use.kind === 'agent-connector' && use.connectorKind === 'slack' && !use.enabled), 'Slack usage survives a provider-label change and a disabled connection.');
  for (const target of [incompatible.ref, 'MISSING_SLACK']) {
    const response = await raw(`/v1/credentials/${REF}?reassignTo=${target}`, 'DELETE');
    assert.equal(response.status, 400);
    assert.match((await response.json() as { error: string }).error, /saved Slack bot token/);
    assert.deepEqual(await profile(), before);
    assert.deepEqual(await request('/v1/workspace/model'), defaults);
    assert.deepEqual(await request(`/v1/credentials/${REF}`), source);
    assert.equal(readFileSync(join(state, 'secrets.json'), 'utf8'), stored);
  }
  await request('/v1/workspace/model', 'PUT', { revision: defaults.revision, model: originalDefaults.model });
});

test('Slack usage protects deletion and reassignment updates the existing connector', async () => {
  const refused = await raw(`/v1/credentials/${REF}`, 'DELETE'); assert.equal(refused.status, 409);
  const usage = (await refused.json() as { usage: CredentialUsage }).usage;
  assert.ok(usage.uses.some(use => use.kind === 'agent-connector' && use.agentId === 'atlas' && use.connectorName === 'slack_work' && use.connectorKind === 'slack'));
  const before = await profile();
  const moved = await request<{ reassigned: string[] }>(`/v1/credentials/${REF}?reassignTo=${OTHER_REF}`, 'DELETE');
  assert.ok(moved.reassigned.includes('atlas'));
  const after = await profile();
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.connectors[0].secretRef, OTHER_REF); assert.equal(after.connectors[0].kind, 'slack');
  assert.equal((await raw(`/v1/credentials/${REF}`)).status, 404);
  assert.equal(readFileSync(join(state, 'secrets.json'), 'utf8').includes(ROTATED), false);
  await save({ ...after, connectors: after.connectors.map(item => ({ ...item, enabled: true })) });
  await run(); assert.ok(agentFile('.env').includes(OTHER_TOKEN));
});

test('the public runner installer serves the managed Slack asset without credentials', async () => {
  const response = await fetch(`${base}/v1/install/file?path=runtime%2Fhermes%2Fslack.mjs`);
  assert.equal(response.status, 200);
  const asset = await response.text();
  assert.equal(asset, readFileSync(join(import.meta.dirname, '../runtime/hermes/slack.mjs'), 'utf8'));
  assertNoSecrets(asset);
  assert.equal((await fetch(`${base}/v1/install/file?path=..%2Fsecrets.json`)).status, 404);
});
