import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLI_HARNESS_VERSIONS, HarnessInstaller, cliHarnessDockerfile, cliHarnessImage, type InstallCommand } from '../runtime/harness-install';
import { HERMES_IMAGE, RUNTIME_CONTRACT } from '../runtime/readiness';
import type { HarnessId } from '../lib/harness';

const ok = { code: 0, stdout: 'installed-image', stderr: '' };
const missing = { code: 1, stdout: '', stderr: 'not found' };
function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'harness-install-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('concurrent selections share one download and persist its completed status', async t => {
  const root = fixture(t), calls: string[][] = [];
  let release!: (result: typeof missing) => void;
  const inspection = new Promise<typeof missing>(resolve => { release = resolve; });
  const command: InstallCommand = async args => { calls.push(args); return args[0] === 'image' ? inspection : ok; };
  const installer = new HarnessInstaller(root, command, false);
  const first = installer.ensure('codex'), second = installer.ensure('codex');
  assert.equal(first, second);
  assert.equal(installer.status('codex').state, 'installing');
  release(missing);
  assert.equal((await first).state, 'ready');
  assert.equal(calls.filter(args => args[0] === 'build').length, 1);
  const persisted = JSON.parse(readFileSync(join(root, 'harness-installations', 'codex.json'), 'utf8'));
  assert.equal(persisted.state, 'ready');
  assert.equal(persisted.harness, 'codex');
  assert.ok(persisted.updatedAt);
});

test('an existing pinned image is reused without downloading', async t => {
  const calls: string[][] = [];
  const installer = new HarnessInstaller(fixture(t), async args => { calls.push(args); return ok; }, false);
  assert.equal((await installer.ensure('claude-code')).state, 'ready');
  assert.deepEqual(calls, [['image', 'inspect', '-f', '{{.Id}}', cliHarnessImage('claude-code')]]);
});

test('Docker failure is visible and retry can install successfully', async t => {
  let available = false;
  const calls: string[][] = [];
  const command: InstallCommand = async args => {
    calls.push(args);
    return args[0] === 'image' || args[0] === 'version' && !available ? missing : ok;
  };
  const installer = new HarnessInstaller(fixture(t), command, false);
  await assert.rejects(installer.ensure('codex'), /Start Docker on this computer/);
  assert.equal(installer.status('codex').state, 'failed');
  assert.equal(calls.filter(args => args[0] === 'build').length, 0);
  available = true;
  assert.equal((await installer.ensure('codex')).state, 'ready');
  assert.equal(calls.filter(args => args[0] === 'build').length, 1);
});

test('a missing Docker executable gives an actionable persistent failure', async t => {
  const installer = new HarnessInstaller(fixture(t), async () => { throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }); }, false);
  await assert.rejects(installer.ensure('codex'), /Docker is not installed on this computer/);
  assert.equal(installer.status('codex').state, 'failed');
  assert.match(installer.status('codex').detail, /Install and start Docker/);
});

test('a restarted installer reports an interrupted download and recovers on retry', async t => {
  const root = fixture(t), directory = join(root, 'harness-installations');
  mkdirSync(directory);
  writeFileSync(join(directory, 'claude-code.json'), JSON.stringify({ harness: 'claude-code', state: 'installing', detail: 'Downloading', updatedAt: new Date().toISOString() }));
  const installer = new HarnessInstaller(root, async () => ok, false);
  assert.equal(installer.status('claude-code').state, 'failed');
  assert.match(installer.status('claude-code').detail, /interrupted/);
  assert.equal((await installer.ensure('claude-code')).state, 'ready');
  assert.equal(new HarnessInstaller(root, async () => ok, false).status('claude-code').state, 'ready');
});

test('invalid harnesses are rejected before invoking an installer command', async t => {
  let calls = 0;
  const installer = new HarnessInstaller(fixture(t), async () => { calls += 1; return ok; }, false);
  for (const value of ['../outside', 'codex; touch injected', 'unknown', '']) {
    await assert.rejects(installer.ensure(value as HarnessId), /supported harness/);
    assert.throws(() => installer.status(value as HarnessId), /supported harness/);
  }
  assert.equal(calls, 0);
});

test('CLI builds download only catalog packages at exact versions through Docker stdin', async t => {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const installer = new HarnessInstaller(fixture(t), async (args, options) => { calls.push({ args, input: options?.input }); return args[0] === 'image' ? missing : ok; }, false);
  for (const harness of ['claude-code', 'codex'] as const) {
    await installer.ensure(harness);
    const build = calls.find(call => call.args[0] === 'build' && call.args.includes(cliHarnessImage(harness)))!;
    assert.deepEqual(build.args, ['build', '-t', cliHarnessImage(harness), '-']);
    assert.equal(build.input, cliHarnessDockerfile(harness));
    const pkg = harness === 'codex' ? '@openai/codex' : '@anthropic-ai/claude-code';
    assert.match(CLI_HARNESS_VERSIONS[harness], /^\d+\.\d+\.\d+$/);
    assert.ok(build.input!.includes(`npm install --global ${pkg}@${CLI_HARNESS_VERSIONS[harness]}`));
    assert.ok(!build.input!.includes('@latest'));
    assert.ok(!build.input!.includes('curl |'));
  }
});

test('Hermes images must satisfy the pinned runtime contract before reuse', async t => {
  let current = false;
  const calls: string[][] = [];
  const installer = new HarnessInstaller(fixture(t), async args => {
    calls.push(args);
    return args[0] === 'image' ? { ...ok, stdout: current ? String(RUNTIME_CONTRACT) : 'old-contract' } : ok;
  }, false);
  await installer.ensure('hermes');
  const build = calls.find(args => args[0] === 'build')!;
  assert.ok(build.includes(HERMES_IMAGE));
  assert.ok(build.some(arg => arg.endsWith(join('hermes', 'Dockerfile'))));
  current = true; calls.length = 0;
  await installer.ensure('hermes');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'image');
});
