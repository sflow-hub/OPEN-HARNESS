import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

let coordinator: ChildProcess;
let root: string;
let base: string;

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'open-harness-native-credentials-'));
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

async function openCredentials(page: Page) {
  await page.goto(base);
  await expect(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
  await page.goto(base + '/ui/credentials');
  await expect(page.getByRole('heading', { name: 'Credentials', exact: true })).toBeVisible();
}

async function choose(page: Page, type: string, { submit = true } = {}) {
  const picker = page.locator('form.credential-picker');
  await picker.getByLabel('What are you adding?').selectOption({ label: type });
  if (submit) await picker.getByRole('button', { name: 'Continue' }).click();
  const card = page.locator('form.credential-details');
  await expect(card.getByRole('heading', { name: type, exact: true })).toBeVisible();
  return card;
}

function saved(page: Page, reference: string) {
  return page.locator('.list li').filter({ hasText: reference });
}

test('walk through choosing a credential type, filling its card, and saving with JavaScript disabled', async ({ page }) => {
  await openCredentials(page);
  await expect(page.locator('form.credential-details')).toHaveCount(0);
  await expect(page.getByText('Step 1 of 2')).toBeVisible();

  const openai = await choose(page, 'OpenAI API key');
  await expect(page).toHaveURL(/type=openai/);
  await expect(openai.getByText('Step 2 of 2')).toBeVisible();
  await expect(openai.getByLabel('Name', { exact: true })).toHaveValue('OpenAI API key');
  await expect(openai.getByLabel('API key', { exact: true })).toHaveAttribute('type', 'password');
  await expect(openai.locator('.credential-target')).toContainText('Saved as OPENAI_API_KEY');
  await openai.getByLabel('API key', { exact: true }).fill('sk-walkthrough-secret');
  await openai.getByRole('button', { name: 'Save credential' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved OpenAI API key as OPENAI_API_KEY. Agents pick it up automatically.');
  await expect(page.locator('form.credential-details')).toHaveCount(0);
  await expect(saved(page, 'OPENAI_API_KEY')).toContainText('OpenAI API key');
  await expect(saved(page, 'OPENAI_API_KEY')).toContainText('present');
  expect(await page.content()).not.toContain('sk-walkthrough-secret');

  // A rejected value reopens the same card with the name kept and the secret cleared.
  const slack = await choose(page, 'Slack bot token');
  await expect(slack.getByLabel('Bot token', { exact: true })).toHaveAttribute('placeholder', 'xoxb-…');
  await slack.getByLabel('Name', { exact: true }).fill('Team Slack bot');
  await slack.getByLabel('Bot token', { exact: true }).fill('not-a-slack-token');
  await slack.getByRole('button', { name: 'Save credential' }).click();
  await expect(page.getByRole('status')).toHaveText('Paste a Slack bot token beginning with xoxb- or xoxe.xoxb-.');
  const retry = page.locator('form.credential-details');
  await expect(retry.getByRole('heading', { name: 'Slack bot token', exact: true })).toBeVisible();
  await expect(retry.getByLabel('Name', { exact: true })).toHaveValue('Team Slack bot');
  await expect(retry.getByLabel('Bot token', { exact: true })).toHaveValue('');
  await expect(page.locator('form.credential-picker select')).toHaveValue('slack');
  await retry.getByLabel('Bot token', { exact: true }).fill('xoxb-123-walkthrough');
  await retry.getByRole('button', { name: 'Save credential' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved Team Slack bot as SLACK_BOT_TOKEN. Agents pick it up automatically.');
  await expect(saved(page, 'SLACK_BOT_TOKEN')).toContainText('Team Slack bot');

  // A second key of a type whose default slot is taken gets its own reference instead of failing.
  const second = await choose(page, 'OpenAI API key');
  await expect(second.locator('.credential-target')).toContainText('OPENAI_API_KEY is already saved');
  await expect(second.getByLabel('Name', { exact: true })).toHaveValue('');
  await second.getByLabel('Name', { exact: true }).fill('Backup OpenAI key');
  await second.getByLabel('API key', { exact: true }).fill('sk-second');
  await second.getByRole('button', { name: 'Save credential' }).click();
  await expect(page.getByRole('status')).toHaveText("Saved Backup OpenAI key as BACKUP_OPENAI_KEY. Choose it under Credential ref in an agent's settings.");
  await expect(saved(page, 'BACKUP_OPENAI_KEY')).toContainText('OpenAI API key');

  // Cancel closes the card without saving.
  const other = await choose(page, 'Other secret');
  await other.getByRole('link', { name: 'Cancel' }).click();
  await expect(page.locator('form.credential-details')).toHaveCount(0);
  await expect(page.locator('.list li')).toHaveCount(3);
});

test.describe('with JavaScript enabled', () => {
  test.use({ javaScriptEnabled: true });

  test('open the details card as soon as a type is chosen', async ({ page }) => {
    await openCredentials(page);
    const card = await choose(page, 'xAI API key', { submit: false });
    await expect(page).toHaveURL(/type=xai/);
    await expect(card.getByLabel('API key', { exact: true })).toBeFocused();
  });
});
