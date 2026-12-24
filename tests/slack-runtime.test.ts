import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULT_BOARD, DEFAULT_COMPUTER, DEFAULT_MODEL, TASK_TOOL, runToolGrants, type AgentProfile, type ConnectorConfig } from '../lib/agent-profile';
import { SLACK_TOOLS, slackToolCatalog } from '../lib/slack';
import { validateProfile } from '../runtime/profiles';
import { prepareProfile } from '../runtime/profile-runtime';
import { callSlackTool, dispatchSlackMessage, SLACK_MCP_TOOLS } from '../runtime/hermes/slack.mjs';

const slack = (patch: Partial<ConnectorConfig> = {}): ConnectorConfig => ({ id: 'slack-work', name: 'slack_work', command: 'untrusted-executable', args: ['untrusted-argument'], kind: 'slack', secretRef: 'WORK_BOT', enabled: true, ...patch });
const profile = (connectors: ConnectorConfig[] = [slack()]): AgentProfile => ({ id: 'atlas', name: 'Atlas', revision: 1, harness: 'hermes', role: 'Assistant', description: '', tone: 1, prompt: { enabled: false, text: '' }, model: { ...DEFAULT_MODEL, inherit: false, credentialRef: '' }, allowedTools: [TASK_TOOL], board: { ...DEFAULT_BOARD }, computer: { ...DEFAULT_COMPUTER }, connectors });
const token = 'xoxb-test-token-never-returned';
const reply = (value: object, status = 200) => new Response(JSON.stringify(value), { status });

test('Slack connections use the managed command and require an explicit credential without granting tools', () => {
  const saved = validateProfile(profile());
  assert.deepEqual(saved.connectors[0], { ...slack(), command: 'node', args: ['/run/open-harness/slack.mjs'] });
  assert.deepEqual(saved.allowedTools, [TASK_TOOL]);
  assert.throws(() => validateProfile(profile([slack({ secretRef: '' })])), /Choose a saved Slack/);
  assert.doesNotThrow(() => validateProfile(profile([slack({ secretRef: '', enabled: false })])));
  assert.throws(() => validateProfile(profile([slack({ kind: 'unexpected' as 'slack' })])), /Unknown connection type/);
  const generic = { ...slack(), kind: undefined, command: 'my-mcp', args: ['--safe'] };
  assert.equal(validateProfile(profile([generic])).connectors[0].command, 'my-mcp');
  const selected = { ...saved, allowedTools: slackToolCatalog('slack_work').map(tool => tool.id), connectors: [slack({ enabled: false })] };
  assert.deepEqual(runToolGrants(selected), []);
});

test('each Slack child receives its own token alias, and disabled connections leave no credentials behind', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-slack-profile-'));
  try {
    const saved = validateProfile(profile([slack(), slack({ id: 'other', name: 'slack_other', secretRef: 'OTHER_BOT' }), slack({ id: 'off', name: 'slack_off', secretRef: 'DISABLED_BOT', enabled: false })]));
    const values = { WORK_BOT: token, OTHER_BOT: 'xoxb-other-workspace', DISABLED_BOT: 'xoxb-disabled', UNRELATED_KEY: 'never-selected' };
    prepareProfile(root, saved, saved.model, { environment: () => values }, '', 'test');
    const home = join(root, 'agents', 'atlas', 'profile'), configText = readFileSync(join(home, 'config.yaml'), 'utf8');
    const config = JSON.parse(configText), env = readFileSync(join(home, '.env'), 'utf8');
    assert.deepEqual(config.mcp_servers.slack_work, { command: 'node', args: ['/run/open-harness/slack.mjs'], env: { SLACK_BOT_TOKEN: '${WORK_BOT}' } });
    assert.equal(config.mcp_servers.slack_other.env.SLACK_BOT_TOKEN, '${OTHER_BOT}');
    assert.equal(config.mcp_servers.slack_off, undefined);
    assert.ok(!configText.includes(token) && !configText.includes(values.OTHER_BOT));
    assert.ok(env.includes(token) && env.includes(values.OTHER_BOT));
    assert.ok(!env.includes(values.DISABLED_BOT) && !env.includes(values.UNRELATED_KEY));
    assert.equal(statSync(join(home, '.env')).mode & 0o777, 0o600);
    assert.equal(statSync(join(root, 'agents', 'atlas', 'managed', 'slack.mjs')).mode & 0o777, 0o600);
    prepareProfile(root, { ...saved, connectors: saved.connectors.map(c => ({ ...c, enabled: false })) }, saved.model, { environment: () => values }, '', 'next');
    assert.ok(!readFileSync(join(home, '.env'), 'utf8').includes(token));
    assert.equal(JSON.parse(readFileSync(join(home, 'config.yaml'), 'utf8')).mcp_servers.slack_work, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('direct access runs the managed Slack helper from the local agent directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-slack-direct-'));
  try {
    const saved = validateProfile(profile()); saved.computer.access = 'direct';
    prepareProfile(root, saved, saved.model, { environment: () => ({ WORK_BOT: token }) }, '', 'test');
    const config = JSON.parse(readFileSync(join(root, 'agents', 'atlas', 'profile', 'config.yaml'), 'utf8'));
    assert.deepEqual(config.mcp_servers.slack_work.args, [join(root, 'agents', 'atlas', 'managed', 'slack.mjs')]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Slack reads use a fixed endpoint, authorization header and bounded requests, returning only selected data', async () => {
  let called = false;
  const fetcher: typeof fetch = async (url, init) => {
    called = true; assert.equal(url, 'https://slack.com/api/conversations.history');
    assert.equal(init?.method, 'POST'); assert.equal(init?.redirect, 'error'); assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${token}`);
    assert.deepEqual(JSON.parse(String(init?.body)), { channel: 'C0123456789', limit: 15, cursor: 'page-2' });
    return reply({ ok: true, messages: [{ user: 'U1', text: `Hello ${token}`, ts: '123.456', internal_secret: token }], response_metadata: { next_cursor: 'page-3' }, has_more: true, token });
  };
  const result = await callSlackTool('read_channel', { channel: 'C0123456789', cursor: 'page-2' }, { token, fetcher });
  assert.equal(called, true);
  assert.deepEqual(result, { messages: [{ user: 'U1', text: 'Hello [redacted]', ts: '123.456' }], next_cursor: 'page-3', has_more: true });
});

test('Slack lists respect visibility and paging, and sends preserve text and optional thread without unfurling', async () => {
  let calls = 0;
  const fetcher: typeof fetch = async (url, init) => {
    calls++; const body = JSON.parse(String(init?.body));
    if (calls === 1) { assert.equal(url, 'https://slack.com/api/conversations.list'); assert.deepEqual(body, { types: 'private_channel', exclude_archived: true, limit: 50, cursor: 'next' }); return reply({ ok: true, channels: [{ id: 'G123', name: 'team', is_member: true, is_private: true }], response_metadata: { next_cursor: 'last' } }); }
    assert.equal(url, 'https://slack.com/api/chat.postMessage');
    assert.deepEqual(body, { channel: 'C123', text: 'Requested message', thread_ts: '123.456', unfurl_links: false, unfurl_media: false });
    return reply({ ok: true, channel: 'C123', ts: '124.456', message: { text: token } });
  };
  assert.deepEqual(await callSlackTool('list_channels', { visibility: 'private', limit: 50, cursor: 'next' }, { token, fetcher }), { channels: [{ id: 'G123', name: 'team', is_member: true, is_private: true }], next_cursor: 'last' });
  assert.deepEqual(await callSlackTool('send_message', { channel: 'C123', text: 'Requested message', thread_ts: '123.456' }, { token: 'xoxe.xoxb-rotating-token', fetcher }), { channel: 'C123', ts: '124.456' });
  assert.equal(calls, 2);
});

test('Slack rejects invalid arguments before making a request', async () => {
  const fetcher: typeof fetch = async () => { assert.fail('Invalid arguments must not reach Slack.'); };
  for (const [name, args] of [['list_channels', { visibility: 'all' }], ['list_channels', { limit: 1000 }], ['read_channel', { channel: 'https://example.com' }], ['read_channel', { channel: 'C123', cursor: 'x'.repeat(2001) }], ['send_message', { channel: 'C123', text: ' ' }], ['send_message', { channel: 'C123', text: 'message', thread_ts: 'bad' }], ['send_message', { channel: 'C123', text: 'message', token: 'override' }], ['unknown', {}]] as const) {
    await assert.rejects(callSlackTool(name, args, { token, fetcher }), /Invalid Slack tool arguments|Unknown Slack tool/);
  }
  await assert.rejects(callSlackTool('list_channels', {}, { token: 'xapp-wrong-kind', fetcher }), /Choose a saved Slack bot token/);
});

test('Slack errors are sanitized and uncertain sends are not retried', async () => {
  let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; throw new Error(`Network failure containing ${token}`); };
  const result = await dispatchSlackMessage({ method: 'tools/call', params: { name: 'send_message', arguments: { channel: 'C123', text: 'requested' } } }, { token, fetcher });
  assert.equal(result?.isError, true); assert.match(JSON.stringify(result), /Check the channel before trying again/); assert.ok(!JSON.stringify(result).includes(token)); assert.equal(calls, 1);
  await assert.rejects(callSlackTool('list_channels', {}, { token, fetcher: async () => reply({ ok: false, error: token }) }), /Slack could not complete/);
  await assert.rejects(callSlackTool('list_channels', {}, { token, fetcher: async () => reply({ ok: false, error: 'missing_scope' }) }), /Bot Token Scopes/);
  await assert.rejects(callSlackTool('list_channels', {}, { token, fetcher: async () => reply({ error: token }, 429) }), /rate limiting/);
});

test('oversized Slack responses cancel the body without exposing it', async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(new Uint8Array(600_000)); }, cancel() { cancelled = true; } });
  await assert.rejects(callSlackTool('read_channel', { channel: 'C123' }, { token, fetcher: async () => new Response(stream) }), /Could not read Slack/);
  assert.equal(cancelled, true);
});

test('managed Slack helper speaks MCP over stdio and exposes the canonical catalog without credentials', () => {
  const messages = [{ jsonrpc: '2.0', id: 1, method: 'initialize' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { jsonrpc: '2.0', id: 3, method: 'ping' }];
  const result = spawnSync(process.execPath, ['runtime/hermes/slack.mjs'], { input: messages.map(item => JSON.stringify(item)).join('\n') + '\n', encoding: 'utf8', env: { ...process.env, SLACK_BOT_TOKEN: token } });
  assert.equal(result.status, 0, result.stderr);
  const rows = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 3); assert.equal(rows.find(item => item.id === 1).result.serverInfo.name, 'open-harness-slack');
  assert.deepEqual(rows.find(item => item.id === 2).result.tools, SLACK_MCP_TOOLS);
  assert.deepEqual(SLACK_TOOLS.map(item => item.name), SLACK_MCP_TOOLS.map(item => item.name));
  assert.deepEqual(slackToolCatalog('slack_work').map(item => item.id), SLACK_TOOLS.map(item => `mcp__slack_work__${item.name}`));
  assert.ok(!result.stdout.includes(token));
});
