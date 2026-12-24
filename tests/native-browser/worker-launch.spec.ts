import { test, expect } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

let coordinator: ChildProcess;
let root: string;
let base: string;

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "open-harness worker's test-"));
  const binary = process.env.OPEN_HARNESS_TEST_NATIVE_BINARY || resolve('target/debug/open-harness');
  coordinator = spawn(binary, ['serve', '--port', '0', '--bind', '127.0.0.1', '--state-dir', root], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, OPEN_HARNESS_MOCK: '1', OPEN_HARNESS_DISABLE_OS_VAULT: '1' },
  });
  base = await new Promise<string>((ok, fail) => {
    let output = '';
    coordinator.once('error', fail);
    coordinator.once('exit', code => fail(new Error('Coordinator exited with ' + code + '\n' + output)));
    coordinator.stderr!.on('data', chunk => { output += chunk; });
    coordinator.stdout!.on('data', chunk => {
      output += chunk;
      const match = output.match(/serving (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) ok(match[1]);
    });
  });
});

test.afterAll(async () => {
  if (coordinator?.pid && coordinator.exitCode === null && !coordinator.signalCode) {
    const closed = once(coordinator, 'exit');
    coordinator.kill('SIGTERM');
    await closed;
  }
  if (root) await rm(root, { recursive: true, force: true });
});

test('create a Codex agent with ChatGPT OAuth and complete worker setup from its profile', async ({ page }) => {
  await page.goto(base);
  await page.getByRole('link', { name: 'New agent' }).click();
  const create = page.locator('form[action="/ui/agents/create"]');
  await create.getByLabel('Name', { exact: true }).fill('Chat tester');
  await expect(create.getByLabel('Billing')).toBeHidden();
  await create.getByLabel('Harness').selectOption('codex');
  await create.getByText('Model connection', { exact: true }).click();
  await create.getByLabel('Credential ref').fill('OLD_KEY');
  await create.getByLabel('Base URL').fill('https://model.invalid');
  await create.getByLabel('Billing').selectOption({ label: 'ChatGPT plan (OAuth)' });
  await expect(create.getByLabel('Credential ref')).toBeHidden();
  await expect(create.getByLabel('Base URL')).toBeHidden();
  await create.getByRole('button', { name: 'Create agent' }).click();

  const profile = page.locator('form[action="/ui/profile/agent"]');
  const agent = await profile.locator('[name="agentId"]').inputValue();
  await expect(profile.getByLabel('Name', { exact: true })).toHaveValue('Chat tester');
  await expect(profile.getByLabel('Billing')).toHaveValue('chatgpt-plan');
  await expect(profile.getByLabel('Model', { exact: true })).toHaveValue(/.+/);
  await expect(profile.getByLabel('Provider')).toHaveValue('openai');
  await expect(profile.getByLabel('Credential ref')).toHaveValue('');
  await expect(profile.getByLabel('Base URL')).toHaveValue('');
  await expect(profile.getByLabel(/Allow launches from the assigned worker/)).not.toBeChecked();
  await profile.getByLabel(/Allow launches from the assigned worker/).check();
  await profile.getByRole('button', { name: 'Save profile' }).click();
  const commands = await profile.locator('pre.log').innerText();
  expect(commands).toContain('worker login --agent ' + agent);
  const statusCommand = commands.split('\n').find(line => line.endsWith('worker status --agent ' + agent))!;
  await expect.poll(() => {
    const result = execFileSync('/bin/sh', ['-c', statusCommand], { encoding: 'utf8' });
    return JSON.parse(result).signIn.state;
  }).toBe('signedOut');
});

test('Codex profile exposes ChatGPT plan billing, worker launch, and commands', async ({ page }) => {
  await page.goto(base);
  await page.getByRole('link', { name: 'New agent' }).click();
  const create = page.locator('form[action="/ui/agents/create"]');
  await create.getByLabel('Name', { exact: true }).fill('Planner');
  await create.getByLabel('ID', { exact: true }).fill('planner');
  await create.getByLabel('Harness').selectOption('codex');
  await create.getByRole('button', { name: 'Create agent' }).click();
  await expect(page.getByText('Planner', { exact: true }).first()).toBeVisible();

  await page.goto(base + '/ui/profile?agent=planner');
  const form = page.locator('form[action="/ui/profile/agent"]');
  await expect(form.getByLabel('Billing')).toBeVisible();
  await form.getByLabel('Billing').selectOption('chatgpt-plan');
  await form.getByLabel(/Allow launches from the assigned worker/).check();
  await form.getByRole('button', { name: 'Save profile' }).click();
  await expect(page.getByText('Profile saved.', { exact: true })).toBeVisible();

  await expect(form.getByLabel('Billing')).toHaveValue('chatgpt-plan');
  await expect(form.getByLabel('Provider')).toHaveValue('openai');
  await expect(form.getByLabel('Credential ref')).toHaveValue('');
  await expect(form.getByLabel('Base URL')).toHaveValue('');
  await expect(form.getByLabel('Inherit workspace model')).not.toBeChecked();
  await expect(page.getByText(/ChatGPT plan usage applies to this agent's manual runs, schedules, and handoffs/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Manage ChatGPT usage' })).toHaveAttribute(
    'href',
    'https://chatgpt.com/settings/usage',
  );
  await expect(page.getByText(/Assigned worker/)).toBeVisible();
  const commands = page.locator('pre.log');
  await expect(commands).toContainText('worker login --agent planner');
  await expect(commands).toContainText('worker status --agent planner');
  await expect(commands).toContainText('worker logout --agent planner');
  await expect(commands).toContainText('worker run --agent planner');
});

test('non-Codex profiles keep configured billing without a plan select', async ({ page }) => {
  await page.goto(base);
  await page.getByRole('link', { name: 'New agent' }).click();
  const create = page.locator('form[action="/ui/agents/create"]');
  await create.getByLabel('Name', { exact: true }).fill('Researcher');
  await create.getByLabel('ID', { exact: true }).fill('researcher');
  await create.getByLabel('Harness').selectOption('hermes');
  await create.getByRole('button', { name: 'Create agent' }).click();
  await expect(page.getByText('Researcher', { exact: true }).first()).toBeVisible();

  await page.goto(base + '/ui/profile?agent=researcher');
  const form = page.locator('form[action="/ui/profile/agent"]');
  await expect(form.getByLabel('Billing')).toBeHidden();
  await expect(form.getByLabel('Billing')).toHaveValue('configured');
  await form.getByLabel('Harness').selectOption('codex');
  await expect(form.getByLabel('Billing')).toBeVisible();
  await form.getByLabel('Harness').selectOption('hermes');
  await expect(form.getByLabel(/Allow launches from the assigned worker/)).toHaveCount(0);
  await expect(page.getByText(/ChatGPT plan usage applies/)).toHaveCount(0);
});

test('the agent profile saves and clears Keep ready between jobs', async ({ page }) => {
  await page.goto(base);
  await page.getByRole('link', { name: 'New agent' }).click();
  const create = page.locator('form[action="/ui/agents/create"]');
  await create.getByLabel('Name', { exact: true }).fill('Available agent');
  await create.getByLabel('ID', { exact: true }).fill('available-agent');
  await create.getByRole('button', { name: 'Create agent' }).click();

  await page.goto(base + '/ui/profile?agent=available-agent');
  const profile = page.locator('form[action="/ui/profile/agent"]');
  const keepReady = profile.getByLabel('Keep ready between jobs');
  await expect(keepReady).not.toBeChecked();
  for (const enabled of [true, false]) {
    await keepReady.setChecked(enabled);
    await profile.getByRole('button', { name: 'Save profile' }).click();
    await page.reload();
    await expect(keepReady).toBeChecked({ checked: enabled });
  }
});

test('Claude Code worker launch surfaces the terminal command', async ({ page }) => {
  await page.goto(base);
  await page.getByRole('link', { name: 'New agent' }).click();
  const create = page.locator('form[action="/ui/agents/create"]');
  await create.getByLabel('Name', { exact: true }).fill('Reviewer');
  await create.getByLabel('ID', { exact: true }).fill('reviewer');
  await create.getByLabel('Harness').selectOption('claude-code');
  await create.getByRole('button', { name: 'Create agent' }).click();
  await expect(page.getByText('Reviewer', { exact: true }).first()).toBeVisible();

  await page.goto(base + '/ui/profile?agent=reviewer');
  const form = page.locator('form[action="/ui/profile/agent"]');
  await expect(form.getByLabel('Billing')).toBeHidden();
  await form.getByLabel(/Allow launches from the assigned worker/).check();
  await form.getByRole('button', { name: 'Save profile' }).click();
  await expect(page.getByText('Profile saved.', { exact: true })).toBeVisible();
  const commands = page.locator('pre.log');
  await expect(commands).not.toContainText('worker login --agent reviewer');
  await expect(commands).toContainText('worker terminal --agent reviewer');
  await expect(commands).not.toContainText('worker run --agent reviewer');
});
