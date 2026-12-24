import { test, expect, type APIRequestContext } from '@playwright/test';
import { initialWorkspace } from '../../lib/types';
import { draftProfile } from '../../lib/agent-profile';

const control = `http://127.0.0.1:${process.env.OPEN_HARNESS_TEST_PORT || 4317}`;
async function resetProfiles(request: APIRequestContext) {
  const { token } = await (await request.get(control + '/v1/bootstrap')).json();
  const headers = { Authorization: `Bearer ${token}` };
  await request.post(control + '/v1/agents/sync', { headers, data: { agents: initialWorkspace.agents } });
  for (const agent of initialWorkspace.agents) {
    const { profile } = await (await request.get(control + `/v1/agents/${agent.id}/profile`, { headers })).json();
    const saved = await request.put(control + `/v1/agents/${agent.id}/profile`, { headers, data: { ...draftProfile(agent), revision: profile.revision } });
    expect(saved.ok()).toBeTruthy();
  }
  return headers;
}

test.beforeEach(async ({ page, request }) => {
  const headers = await resetProfiles(request);
  for (const provider of ['openai', 'anthropic']) {
    const ref = `HARNESS_BROWSER_${provider.toUpperCase()}`;
    await request.delete(control + `/v1/credentials/${ref}?force=1`, { headers });
    const response = await request.post(control + '/v1/credentials', { headers, data: { ref, label: `Harness browser ${provider}`, provider, value: 'mock-harness-key' } });
    expect(response.ok()).toBeTruthy();
  }
  await page.addInitScript(() => {
    localStorage.setItem('open-harness.onboarding.v1', 'done');
    localStorage.setItem('open-harness.advanced.v1', 'on');
  });
  await page.goto(`/?controlPort=${process.env.OPEN_HARNESS_TEST_PORT || 4317}`);
  await page.getByRole('button', { name: 'Edit Atlas profile' }).click();
  await expect(page.getByText('Loading saved profile…')).toBeHidden();
  await page.getByRole('tab', { name: 'Model', exact: true }).click();
});

test.afterEach(async ({ request }) => { await resetProfiles(request); });

test('selects and swaps a saved harness while keeping the agent identity and permissions', async ({ page, request }, testInfo) => {
  const panel = page.getByRole('dialog', { name: 'Agent settings' });
  await expect(panel.getByLabel('Agent harness')).toHaveValue('hermes');
  const { token } = await (await request.get(control + '/v1/bootstrap')).json();
  const headers = { Authorization: `Bearer ${token}` };
  const { profile: original } = await (await request.get(control + '/v1/agents/atlas/profile', { headers })).json();
  for (const [harness, provider] of [['claude-code', 'anthropic'], ['codex', 'openai'], ['hermes', 'openai']]) {
    await panel.getByLabel('Agent harness').selectOption(harness);
    await expect(panel.getByText(/The next task uses this harness; current work keeps running/)).toBeVisible();
    await expect(panel.getByLabel('Provider', { exact: true })).toHaveValue(provider);
    if (harness !== 'hermes') await expect(panel.getByRole('switch', { name: 'Use workspace default' })).toBeDisabled();
    await panel.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(panel.getByText(/^Saved\./)).toBeVisible();
    await expect(panel.getByRole('status', { name: 'Harness installation' })).toContainText('Installed');
    const { profile } = await (await request.get(control + '/v1/agents/atlas/profile', { headers })).json();
    expect(profile.harness).toBe(harness);
    expect(profile.computer.machineId).toBe(original.computer.machineId);
    expect(profile.allowedTools).toEqual(original.allowedTools);
    expect(profile.prompt).toEqual(original.prompt);
    if (harness === 'codex') await panel.screenshot({ path: testInfo.outputPath('harness-model.png') });
  }
  await panel.getByRole('button', { name: 'Close agent settings' }).click();
  await page.reload();
  await page.getByRole('button', { name: 'Edit Atlas profile' }).click();
  await page.getByRole('tab', { name: 'Model', exact: true }).click();
  await expect(page.getByLabel('Agent harness')).toHaveValue('hermes');
});

test('a draft harness choice is discarded without saving or installing', async ({ page }) => {
  let writes = 0;
  await page.route('**/v1/agents/atlas/*', route => {
    if (['PUT', 'POST'].includes(route.request().method())) writes += 1;
    return route.continue();
  });
  const panel = page.getByRole('dialog', { name: 'Agent settings' });
  await panel.getByLabel('Agent harness').selectOption('codex');
  await expect(panel.getByText('Save changes to install this harness on the selected computer.')).toBeVisible();
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
  await panel.getByRole('button', { name: 'Discard changes', exact: true }).click();
  expect(writes).toBe(0);
  await page.getByRole('button', { name: 'Edit Atlas profile' }).click();
  await page.getByRole('tab', { name: 'Model', exact: true }).click();
  await expect(page.getByLabel('Agent harness')).toHaveValue('hermes');
});

test('a native harness can submit work when local Hermes needs setup', async ({ page }) => {
  const panel = page.getByRole('dialog', { name: 'Agent settings' });
  await panel.getByLabel('Agent harness').selectOption('codex');
  await panel.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(panel.getByText(/^Saved\./)).toBeVisible();
  await panel.getByRole('button', { name: 'Close agent settings' }).click();
  await page.route('**/v1/bootstrap', async route => {
    const response = await route.fetch();
    const status = await response.json();
    await route.fulfill({ response, json: { ...status, mode: 'live', runtime: { ...status.runtime, available: false, message: 'Local Hermes has not been installed.' } } });
  });
  let submitted = false;
  await page.route('**/v1/runs', async route => {
    if (route.request().method() === 'POST') { submitted = true; expect(route.request().postDataJSON().agentId).toBe('atlas'); }
    await route.continue();
  });
  await page.reload();
  await page.getByRole('button', { name: 'Meet Atlas' }).click();
  await expect(page.getByRole('button', { name: 'Codex', exact: true })).toBeVisible();
  await page.getByLabel('Message Atlas').fill('Run with the selected harness.');
  await page.getByLabel('Message Atlas').press('Enter');
  await expect(page.getByText('Codex mock completed the task.')).toBeVisible();
  expect(submitted).toBe(true);
});

test('an unchanged profile can install a harness with no installation record', async ({ page }) => {
  let installed = false, profileWrites = 0;
  await page.route('**/v1/agents/atlas/profile', async route => {
    if (route.request().method() === 'PUT') profileWrites += 1;
    const response = await route.fetch();
    const value = await response.json();
    await route.fulfill({ response, json: { ...value, harnessInstallation: { harness: 'hermes', state: installed ? 'ready' : 'not-installed', detail: installed ? 'Hermes is ready.' : 'No installation record yet.', updatedAt: '' } } });
  });
  await page.route('**/v1/agents/atlas/harness', async route => {
    expect(route.request().method()).toBe('POST');
    installed = true;
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.getByRole('button', { name: 'Close agent settings' }).click();
  await page.getByRole('button', { name: 'Edit Atlas profile' }).click();
  const panel = page.getByRole('dialog', { name: 'Agent settings' });
  await expect(panel.getByText('Loading saved profile…')).toBeHidden();
  await panel.getByRole('tab', { name: 'Model', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled();
  await panel.getByRole('button', { name: 'Install harness', exact: true }).click();
  await expect(panel.getByRole('status', { name: 'Harness installation' })).toContainText('Installed');
  expect(profileWrites).toBe(0);
});

test('focused settings expose only the controls needed to resolve a harness incompatibility', async ({ page, request }) => {
  const { token } = await (await request.get(control + '/v1/bootstrap')).json();
  const headers = { Authorization: `Bearer ${token}` };
  const { profile } = await (await request.get(control + '/v1/agents/atlas/profile', { headers })).json();
  const response = await request.put(control + '/v1/agents/atlas/profile', { headers, data: {
    ...profile,
    computer: { ...profile.computer, access: 'direct', desktop: 'existing' },
    connectors: [{ id: 'existing-connection', name: 'saved_connection', command: 'node', args: [], enabled: true, secretRef: '' }],
  } });
  expect(response.ok()).toBeTruthy();
  await page.addInitScript(() => localStorage.setItem('open-harness.advanced.v1', 'off'));
  await page.reload();
  await page.getByRole('button', { name: 'Edit Atlas profile' }).click();
  const panel = page.getByRole('dialog', { name: 'Agent settings' });
  await expect(panel.getByText('Loading saved profile…')).toBeHidden();
  await expect(panel.getByRole('tab', { name: 'Computer', exact: true })).toHaveCount(0);
  await panel.getByRole('tab', { name: 'Model', exact: true }).click();
  await panel.getByLabel('Agent harness').selectOption('claude-code');
  await panel.getByRole('tab', { name: 'Computer', exact: true }).click();
  await panel.getByRole('radio', { name: /Private workspace/ }).check();
  await expect(panel.getByLabel('Desktop access')).toHaveValue('none');
  await expect(panel.getByRole('tab', { name: 'Computer', exact: true })).toHaveAttribute('aria-selected', 'true');
  await panel.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('Disable MCP connections');
  await expect(panel.getByRole('heading', { name: 'Task board', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Add MCP connection' })).toHaveCount(0);
  await panel.getByRole('switch', { name: 'saved_connection', exact: true }).uncheck();
  await panel.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(panel.getByText(/^Saved\./)).toBeVisible();
});

test('installation polling and retry preserve an unsaved profile draft', async ({ page }) => {
  let retried = false, saved = false, polls = 0;
  await page.route('**/v1/agents/atlas/profile', async route => {
    const response = await route.fetch();
    const value = await response.json();
    if (route.request().method() === 'PUT') saved = true;
    if (!saved) return route.fulfill({ response, json: value });
    const state = retried ? 'ready' : polls++ > 0 ? 'failed' : 'installing';
    await route.fulfill({ response, json: { ...value, harnessInstallation: { harness: 'claude-code', state, detail: state === 'failed' ? 'Download interrupted. Try again.' : state === 'ready' ? 'Claude Code is ready on this computer.' : 'Downloading Claude Code.', updatedAt: new Date().toISOString() } } });
  });
  await page.route('**/v1/agents/atlas/harness', async route => {
    expect(route.request().method()).toBe('POST');
    retried = true;
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  const panel = page.getByRole('dialog', { name: 'Agent settings' });
  await panel.getByLabel('Agent harness').selectOption('claude-code');
  await panel.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(panel.getByText(/^Saved\./)).toBeVisible();
  await panel.getByRole('tab', { name: 'Profile', exact: true }).click();
  await panel.getByLabel('Role', { exact: true }).fill('Keep my draft while installing');
  await panel.getByRole('tab', { name: 'Model', exact: true }).click();
  await expect(panel.getByRole('status', { name: 'Harness installation' })).toContainText('Installation failed');
  await panel.getByRole('button', { name: 'Retry harness installation' }).click();
  await expect(panel.getByRole('status', { name: 'Harness installation' })).toContainText('Installed');
  await panel.getByRole('tab', { name: 'Profile', exact: true }).click();
  await expect(panel.getByLabel('Role', { exact: true })).toHaveValue('Keep my draft while installing');
  await expect(panel.getByText('Unsaved changes')).toBeVisible();
});
