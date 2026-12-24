import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { draftProfile } from '../lib/agent-profile';

type Command = { id: string; agentId: string; kind: string; payload: Record<string, unknown> };
type Completion = { result?: Record<string, unknown>; error?: string };

async function runnerTest(commands: () => Command[], mock = true, configure?: (state: string) => Partial<NodeJS.ProcessEnv>) {
  const state = mkdtempSync(join(tmpdir(), 'open-harness-runner-harness-')), completions = new Map<string, Completion>();
  let pairedCapabilities: Record<string, unknown> = {};
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/v1/runner/pair') { pairedCapabilities = body.capabilities; response.end(JSON.stringify({ machineId: 'harness-machine', token: 'runner-token' })); return; }
    const completed = request.url?.match(/^\/v1\/runner\/commands\/([^/]+)\/complete$/);
    if (completed) completions.set(completed[1], body);
    response.end(JSON.stringify(request.url === '/v1/runner/commands' ? { commands: commands() } : { ok: true }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Test server did not bind.');
  const child = spawn(process.execPath, ['--import', 'tsx', 'runtime/runner.ts', '--coordinator', `http://127.0.0.1:${address.port}`, '--pairing-code', 'test'], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, ...configure?.(state), OPEN_HARNESS_DISABLE_OS_VAULT: '1', OPEN_HARNESS_MOCK: mock ? '1' : '0', OPEN_HARNESS_RUNNER_STATE_DIR: state }, stdio: 'pipe' });
  let stderr = ''; child.stdout.resume(); child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
  return {
    state,
    get capabilities() { return pairedCapabilities; },
    async completed(id: string) {
      const deadline = Date.now() + 30_000;
      while (!completions.has(id) && Date.now() < deadline && child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(completions.has(id), `Runner did not complete ${id}. ${stderr}`);
      return completions.get(id)!;
    },
    async close() { const exited = child.exitCode === null ? new Promise(resolve => child.once('exit', resolve)) : Promise.resolve(); child.kill('SIGTERM'); await exited; await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

function snapshot(harness: 'claude-code' | 'codex') {
  const profile = draftProfile({ id: 'atlas', name: 'Atlas', role: 'Assistant', description: '', tone: 0, instructions: '', memory: [] });
  const model = { provider: harness === 'claude-code' ? 'anthropic' : 'openai', model: 'mock-model', credentialRef: '', baseUrl: '' };
  return { ...profile, harness, model: { ...model, inherit: false }, effectiveModel: model };
}

test('a runner installs the selected harness locally and rejects unknown downloads', async () => {
  let delivered = false;
  const runner = await runnerTest(() => { if (delivered) return []; delivered = true; return [
    { id: 'install-claude', agentId: 'atlas', kind: 'install-harness', payload: { harness: 'claude-code' } },
    { id: 'invalid-install', agentId: 'atlas', kind: 'install-harness', payload: { harness: '../unknown' } },
  ]; });
  try {
    const installed = await runner.completed('install-claude');
    assert.equal(installed.result?.harness, 'claude-code'); assert.equal(installed.result?.state, 'ready');
    assert.match((await runner.completed('invalid-install')).error || '', /supported agent harness/);
    const saved = JSON.parse(readFileSync(join(runner.state, 'harness-installations', 'claude-code.json'), 'utf8'));
    assert.equal(saved.state, 'ready');
    assert.equal(existsSync(join(runner.state, 'harness-installations', 'codex.json')), false);
  } finally { await runner.close(); }
});

test('runner tasks install their snapshot harness and probes use its catalog', async () => {
  let delivered = false;
  const profile = snapshot('codex');
  const runner = await runnerTest(() => { if (delivered) return []; delivered = true; return [
    { id: 'run-codex', agentId: 'atlas', kind: 'run', payload: { runId: 'run-1', prompt: 'Complete this mock task.', snapshot: profile, coordinationToken: '' } },
    { id: 'tools-codex', agentId: 'atlas', kind: 'probe-tools', payload: { profile } },
    { id: 'models-codex', agentId: 'atlas', kind: 'probe-models', payload: { profile } },
    { id: 'connection-codex', agentId: 'atlas', kind: 'probe-runtime', payload: { profile, input: { action: 'connection' } } },
  ]; });
  try {
    const completed = await runner.completed('run-codex'); assert.equal(completed.error, undefined); assert.ok(completed.result);
    assert.equal(JSON.parse(readFileSync(join(runner.state, 'harness-installations', 'codex.json'), 'utf8')).state, 'ready');
    const tools = (await runner.completed('tools-codex')).result?.tools as Array<{ id: string }>;
    assert.ok(tools.some(tool => tool.id === 'terminal')); assert.equal(tools.some(tool => tool.id === 'computer_use'), false);
    assert.deepEqual((await runner.completed('models-codex')).result?.models, []);
    const connection = (await runner.completed('connection-codex')).result;
    assert.equal(connection?.ok, false); assert.match(String(connection?.message), /first task/);
  } finally { await runner.close(); }
});

test('transferring an agent installs its harness on the destination before confirming the import', async () => {
  const data = 'Keep my project context.', checksum = createHash('sha256').update(data).digest('hex');
  const bundle = { files: [{ path: 'profile/MEMORY.md', data: Buffer.from(data).toString('base64'), checksum }], checksum: createHash('sha256').update(`profile/MEMORY.md:${checksum}`).digest('hex') };
  let delivered = false;
  const runner = await runnerTest(() => { if (delivered) return []; delivered = true; return [{ id: 'import-claude', agentId: 'atlas', kind: 'import-agent', payload: { profile: snapshot('claude-code'), bundle, requiredSecrets: [] } }]; });
  try {
    const imported = await runner.completed('import-claude');
    assert.equal(imported.error, undefined); assert.equal(imported.result?.validated, true); assert.equal(imported.result?.checksum, bundle.checksum);
    assert.equal(JSON.parse(readFileSync(join(runner.state, 'harness-installations', 'claude-code.json'), 'utf8')).state, 'ready');
    assert.equal(readFileSync(join(runner.state, 'agents', 'atlas', 'profile', 'MEMORY.md'), 'utf8'), data);
  } finally { await runner.close(); }
});

test('stopping a runner task during download prevents its harness from starting', { skip: process.platform === 'win32' }, async () => {
  let poll = 0;
  const runner = await runnerTest(() => {
    poll++;
    if (poll === 1) return [{ id: 'run-download', agentId: 'atlas', kind: 'run', payload: { runId: 'run-download', prompt: 'Do not execute.', snapshot: snapshot('codex'), coordinationToken: '' } }];
    if (poll === 2) return [{ id: 'stop-download', agentId: 'atlas', kind: 'stop', payload: { runId: 'run-download', commandId: 'run-download' } }];
    return [];
  }, false, state => {
    const bin = join(state, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$OPEN_HARNESS_RUNNER_STATE_DIR/docker-calls"\ncase "$1" in\n  image) sleep 3; exit 1 ;;\n  info|version) echo 28.0.0 ;;\n  build) cat >/dev/null ;;\n  *) exit 0 ;;\nesac\n', { mode: 0o755 });
    return { PATH: `${bin}:${process.env.PATH || ''}` };
  });
  try {
    assert.equal((await runner.completed('stop-download')).result?.ok, true);
    assert.equal(runner.capabilities.container, true, 'a ready Docker daemon advertises capacity even before the selected harness image is installed');
    assert.match((await runner.completed('run-download')).error || '', /stopped before execution/);
    assert.equal(existsSync(join(runner.state, 'harness-installations', 'codex.json')), true);
    assert.equal(JSON.parse(readFileSync(join(runner.state, 'harness-installations', 'codex.json'), 'utf8')).state, 'installing', 'stopping the run releases its slot while the shared download continues');
    const deadline = Date.now() + 10_000;
    while (JSON.parse(readFileSync(join(runner.state, 'harness-installations', 'codex.json'), 'utf8')).state === 'installing' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    const calls = readFileSync(join(runner.state, 'docker-calls'), 'utf8');
    assert.match(calls, /build -t open-harness-codex/); assert.doesNotMatch(calls, /^(run|create|start) /m);
  } finally { await runner.close(); }
});
