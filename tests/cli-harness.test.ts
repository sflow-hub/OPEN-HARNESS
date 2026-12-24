import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { draftProfile, type AgentProfile } from '../lib/agent-profile';
import { initialWorkspace } from '../lib/types';
import { CliGateway, CliOutput, cliArguments, cliDockerArguments } from '../runtime/cli-harness';

function profile(harness: 'claude-code' | 'codex' = 'codex'): AgentProfile {
  const result = draftProfile(initialWorkspace.agents[0]);
  return { ...result, harness, model: { inherit: false, provider: harness === 'codex' ? 'openai' : 'anthropic', model: harness === 'codex' ? 'gpt-5-codex' : 'sonnet', credentialRef: 'AGENT_KEY', baseUrl: '' } };
}

test('CLI adapters keep tool grants explicit and block unsupported configurations', () => {
  const claude = profile('claude-code'); claude.allowedTools = [];
  const noTools = cliArguments(claude, claude.model);
  assert.equal(noTools[noTools.indexOf('--tools') + 1], '');
  assert.equal(noTools[noTools.indexOf('--allowedTools') + 1], '');
  assert.ok(noTools.includes('--strict-mcp-config')); assert.ok(noTools.includes('--restricted')); assert.ok(noTools.includes('--safe-mode'));
  assert.equal(noTools[noTools.indexOf('--setting-sources') + 1], '');
  claude.allowedTools = ['read_file', 'patch'];
  assert.equal(cliArguments(claude, claude.model)[noTools.indexOf('--tools') + 1], 'Read,Edit');
  claude.connectors = [{ id: 'connector', name: 'extra', command: 'npx', args: [], secretRef: '', enabled: true }];
  assert.throws(() => cliArguments(claude, claude.model), /does not support MCP/);
  const codex = profile();
  const args = cliArguments(codex, { ...codex.model, baseUrl: 'https://example.test/v1' });
  assert.ok(args.includes('--ignore-user-config')); assert.ok(args.includes('--ignore-rules'));
  assert.ok(args.includes('projects."/workspace/shared".trust_level="untrusted"'));
  assert.ok(args.includes('features.multi_agent=false')); assert.ok(args.includes('features.hooks=false'));
  assert.ok(args.includes('agents.enabled=false')); assert.ok(args.includes('features.goals=false'));
  assert.ok(args.includes('openai_base_url="https://example.test/v1"'));
  codex.allowedTools = codex.allowedTools.filter(tool => tool !== 'web_search');
  assert.ok(cliArguments(codex, codex.model).includes('web_search="disabled"'));
  codex.allowedTools = codex.allowedTools.filter(tool => tool !== 'terminal');
  assert.throws(() => cliArguments(codex, codex.model), /Codex requires/);
  assert.throws(() => cliArguments({ ...profile(), computer: { ...profile().computer, access: 'direct' } }, profile().model), /isolated workspace/);
  assert.throws(() => cliArguments(profile(), { ...profile().model, provider: 'xai' }), /OpenAI model/);
});

test('CLI container config isolates per-harness state and keeps read-only folder grants', () => {
  const root = mkdtempSync(join(tmpdir(), 'harness-mounts-'));
  try {
    const folder = join(root, 'folder,with,commas'); mkdirSync(folder);
    const chosen = profile(); chosen.computer = { ...chosen.computer, access: 'folders', folders: [{ id: 'a', path: folder, mode: 'read' }] };
    const args = cliDockerArguments(root, chosen, join(root, 'secret.env'), chosen.model);
    assert.equal(args[0], 'create'); assert.ok(args.includes('--rm')); assert.ok(args.includes('--init'));
    assert.ok(args.includes('no-new-privileges')); assert.equal(args[args.indexOf('--cap-drop') + 1], 'ALL');
    assert.equal(args[args.indexOf('--add-host') + 1], 'host.docker.internal:host-gateway');
    const mounts = args.filter((_, index) => args[index - 1] === '--mount');
    assert.equal(mounts.length, 4);
    assert.ok(mounts.some(mount => mount.includes('/agents/atlas/harnesses/codex') && mount.includes('target=/home/agent')));
    assert.ok(mounts.some(mount => mount.includes(`"source=${folder}"`) && mount.endsWith(',readonly')));
    assert.ok(mounts.every(mount => !mount.includes('docker.sock') && !mount.includes('/agents/scout/')));
    assert.throws(() => cliDockerArguments(root, { ...chosen, id: '../other' }, 'secret.env', chosen.model), /Invalid agent ID/);
    const claude = { ...profile('claude-code'), computer: chosen.computer };
    const cli = cliArguments(claude, claude.model);
    assert.ok(cli.includes('/workspace/private')); assert.ok(cli.includes('/workspace/mounts/folder-1'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Codex and Claude protocol results require terminal success and a successful process', () => {
  const events: Array<{ type: string }> = [];
  const codex = new CliOutput('codex', event => events.push(event));
  codex.accept({ type: 'item.started', item: { id: 'a', type: 'command_execution', command: 'cat note.txt' } });
  codex.accept({ type: 'item.completed', item: { id: 'a', type: 'command_execution', status: 'completed' } });
  codex.accept({ type: 'item.completed', item: { id: 'b', type: 'agent_message', text: 'Done' } });
  assert.throws(() => codex.finish(0), /before confirming/);
  codex.accept({ type: 'turn.completed' }); assert.deepEqual(codex.finish(0), { text: 'Done' });
  codex.accept({ type: 'error', message: 'Reconnecting after a temporary network failure' });
  codex.accept({ type: 'turn.completed' }); assert.deepEqual(codex.finish(0), { text: 'Done' });
  assert.deepEqual(events.map(event => event.type), ['tool.start', 'tool.complete', 'message.delta']);
  assert.throws(() => codex.finish(1), /exited with code 1/);
  const failed = new CliOutput('codex', () => {});
  failed.accept({ type: 'turn.failed', error: { message: 'Provider refused' } }); assert.throws(() => failed.finish(0), /Provider refused/);
  const claude = new CliOutput('claude-code', () => {});
  claude.accept({ type: 'assistant', message: { content: [{ type: 'text', text: 'Draft' }] } });
  assert.throws(() => claude.finish(0), /before confirming/);
  claude.accept({ type: 'result', subtype: 'success', is_error: false, result: 'Saved' }); assert.deepEqual(claude.finish(0), { text: 'Saved' });
  const denied = new CliOutput('claude-code', () => {});
  denied.accept({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Bad credential'] }); assert.throws(() => denied.finish(0), /Bad credential/);
});

async function until(predicate: () => boolean) {
  const limit = Date.now() + 5000;
  while (!predicate()) { if (Date.now() > limit) throw new Error('Fake Docker did not reach the expected state.'); await new Promise(resolve => setTimeout(resolve, 10)); }
}

test('CLI process integration uses private credentials, confirms completion, and reaps interrupted containers', async t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-cli-')), bin = join(root, 'bin'); mkdirSync(bin);
  const prior = { PATH: process.env.PATH, OPEN_HARNESS_MOCK: process.env.OPEN_HARNESS_MOCK, TEST_CLI_ROOT: process.env.TEST_CLI_ROOT, TEST_CLI_MODE: process.env.TEST_CLI_MODE };
  const fake = join(bin, 'docker'), calls = join(root, 'calls.jsonl'), state = join(root, 'container');
  writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const root = process.env.TEST_CLI_ROOT, mode = process.env.TEST_CLI_MODE, args = process.argv.slice(2);
const state = path.join(root, 'container'), pid = path.join(root, 'worker.pid');
fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify(args) + '\\n');
if (args[0] === 'create') {
  setTimeout(() => { fs.writeFileSync(state, 'created'); console.log('container-id'); }, mode === 'slow-create' ? 120 : 0);
} else if (args[0] === 'rm') {
  if (fs.existsSync(pid)) { try { process.kill(Number(fs.readFileSync(pid, 'utf8')), 'SIGTERM'); } catch {} fs.unlinkSync(pid); }
  fs.rmSync(state, { force: true });
} else if (args[0] === 'start') {
  fs.writeFileSync(pid, String(process.pid));
  let prompt = ''; process.stdin.on('data', chunk => prompt += chunk);
  process.stdin.on('end', () => {
    fs.writeFileSync(path.join(root, 'prompt'), prompt);
    if (mode === 'slow-exec') { setInterval(() => {}, 1000); return; }
    if (mode === 'failure') { process.stderr.write('provider rejected selected-secret-value'); process.exitCode = 1; return; }
    if (mode === 'claude-echo') {
      console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: prompt } }] } }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Done' })); return;
    }
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: mode === 'echo' ? prompt : 'Saved file' } }));
    if (mode !== 'truncated') console.log(JSON.stringify({ type: 'turn.completed' }));
  });
}
`); chmodSync(fake, 0o755);
  process.env.PATH = `${bin}:${prior.PATH}`; process.env.OPEN_HARNESS_MOCK = '0'; process.env.TEST_CLI_ROOT = root;
  const selected = profile(), secrets = { environment: () => ({ AGENT_KEY: 'selected-secret-value', UNRELATED_KEY: 'never-forward-this' }) };
  const readCalls = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]) : [];
  try {
    await t.test('successful stream and selected secret stay on their intended channels', async () => {
      process.env.TEST_CLI_MODE = 'success';
      const gateway = new CliGateway(root, selected, selected.model, secrets);
      assert.deepEqual(await gateway.submitPrompt('s', 'Write a report'), { text: 'Saved file' });
      assert.equal(readFileSync(join(root, 'prompt'), 'utf8'), 'Write a report');
      const envFile = join(root, 'agents/atlas/managed/codex.env');
      assert.equal(readFileSync(envFile, 'utf8'), 'CODEX_API_KEY=selected-secret-value\n');
      assert.equal(statSync(envFile).mode & 0o777, 0o600);
      assert.ok(!readFileSync(calls, 'utf8').includes('selected-secret-value')); assert.ok(!existsSync(state));
      await assert.rejects(gateway.request('session.steer'), /does not support steering/);
      const another = new CliGateway(root, selected, selected.model, secrets);
      assert.notEqual(gateway.container, another.container);
    });
    await t.test('truncated streams and failed processes do not complete runs or leak credentials', async () => {
      process.env.TEST_CLI_MODE = 'truncated';
      await assert.rejects(new CliGateway(root, selected, selected.model, secrets).submitPrompt('s', 'work'), /before confirming/);
      assert.ok(!existsSync(state));
      process.env.TEST_CLI_MODE = 'failure';
      await assert.rejects(new CliGateway(root, selected, selected.model, secrets).submitPrompt('s', 'work'), error => error instanceof Error && error.message.includes('[redacted]') && !error.message.includes('selected-secret-value'));
      assert.ok(!existsSync(state));
    });
    await t.test('event redaction handles credentials containing JSON escapes', async () => {
      process.env.TEST_CLI_MODE = 'echo'; const secret = 'test-"quoted"-\\key';
      const gateway = new CliGateway(root, selected, selected.model, { environment: () => ({ AGENT_KEY: secret }) });
      const events: unknown[] = []; gateway.on('event', event => events.push(event));
      assert.deepEqual(await gateway.submitPrompt('s', `Observed ${secret}`), { text: 'Observed [redacted]' });
      assert.ok(JSON.stringify(events).includes('[redacted]')); assert.ok(!JSON.stringify(events).includes('quoted'));
      process.env.TEST_CLI_MODE = 'claude-echo'; const claude = profile('claude-code');
      const claudeGateway = new CliGateway(root, claude, claude.model, { environment: () => ({ AGENT_KEY: secret }) });
      const previews: unknown[] = []; claudeGateway.on('event', event => previews.push(event));
      assert.deepEqual(await claudeGateway.submitPrompt('s', `echo ${secret}`), { text: 'Done' });
      assert.ok(JSON.stringify(previews).includes('[redacted]')); assert.ok(!JSON.stringify(previews).includes('quoted'));
    });
    await t.test('stop during creation prevents the container from ever starting', async () => {
      process.env.TEST_CLI_MODE = 'slow-create'; writeFileSync(calls, '');
      const gateway = new CliGateway(root, selected, selected.model, secrets);
      const result = assert.rejects(gateway.submitPrompt('s', 'work'), { interrupted: true });
      await until(() => readCalls().some(args => args[0] === 'create'));
      await gateway.stop(); await result;
      assert.ok(!readCalls().some(args => args[0] === 'start')); assert.ok(readCalls().some(args => args[0] === 'rm')); assert.ok(!existsSync(state));
    });
    await t.test('stop and timeout remove active containers', async () => {
      process.env.TEST_CLI_MODE = 'slow-exec'; writeFileSync(calls, '');
      const gateway = new CliGateway(root, selected, selected.model, secrets);
      const result = assert.rejects(gateway.submitPrompt('s', 'work'), { interrupted: true });
      await until(() => existsSync(join(root, 'worker.pid'))); await gateway.stop(); await result;
      assert.ok(!existsSync(state));
      await assert.rejects(new CliGateway(root, selected, selected.model, secrets).submitPrompt('s', 'work', 50), { interrupted: true });
      assert.ok(!existsSync(state));
    });
  } finally {
    for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  }
});
