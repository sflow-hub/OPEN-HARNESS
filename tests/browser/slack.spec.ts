import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { initialWorkspace } from '../../lib/types';
import { draftProfile } from '../../lib/agent-profile';

const control = `http://127.0.0.1:${process.env.OPEN_HARNESS_TEST_PORT || 4317}`;
const TOKEN = 'xoxb-browser-slack-token', ROTATED = 'xoxb-browser-slack-rotated';
async function seed(request: APIRequestContext) {
  const { token } = await (await request.get(control + '/v1/bootstrap')).json();
  const headers = { Authorization: `Bearer ${token}` };
  await request.post(control + '/v1/agents/sync', { headers, data: { agents: initialWorkspace.agents } });
  for (const agent of initialWorkspace.agents) {
    const { profile } = await (await request.get(control + `/v1/agents/${agent.id}/profile`, { headers })).json();
    await request.put(control + `/v1/agents/${agent.id}/profile`, { headers, data: { ...draftProfile(agent), revision: profile.revision } });
  }
  const { credentials } = await (await request.get(control + '/v1/credentials', { headers })).json();
  for (const credential of credentials as Array<{ ref: string }>) await request.delete(control + `/v1/credentials/${credential.ref}?force=1`, { headers });
  return headers;
}
async function openManager(page: Page) {
  await page.getByRole('button', { name: /Settings/ }).first().click();
  await page.getByRole('button', { name: 'Saved credentials' }).click();
  return page.getByRole('dialog', { name: 'Saved credentials' });
}
async function closeManager(page: Page) {
  await page.getByRole('button', { name: 'Close saved credentials' }).click();
  await page.getByRole('button', { name: 'Close settings' }).click();
}
async function openTools(page: Page) {
  await page.getByRole('button', { name: 'Edit Atlas profile' }).click();
  const panel = page.getByRole('dialog', { name: 'Agent settings' });
  await expect(panel.getByText('Loading saved profile…')).toBeHidden();
  await panel.getByRole('tab', { name: 'Tools & connections' }).click();
  return panel;
}
test.beforeEach(async ({ request, page }) => {
  await seed(request);
  await page.addInitScript(() => localStorage.setItem('open-harness.onboarding.v1', 'done'));
  await page.goto(`/?controlPort=${process.env.OPEN_HARNESS_TEST_PORT || 4317}`);
  await expect(page.getByRole('button', { name: 'Edit Atlas profile' })).toBeVisible();
});

test('saves, checks and rotates a Slack token without showing its value', async ({ page, request }) => {
  const dialog = await openManager(page);
  await dialog.getByRole('button', { name: 'Add credential' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Work Slack');
  await dialog.getByRole('combobox', { name: 'Provider', exact: true }).selectOption('slack');
  await expect(dialog.getByText(/Use the Bot User OAuth Token/)).toBeVisible();
  await expect(dialog.getByLabel('Value', { exact: true })).toHaveAttribute('type', 'password');
  await dialog.getByLabel('Value', { exact: true }).fill('xapp-not-a-bot-token');
  await dialog.getByRole('button', { name: 'Save credential' }).click();
  await expect(dialog.getByRole('alert')).toContainText('bot token');
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Work Slack');
  await expect(dialog.getByLabel('Value', { exact: true })).toHaveValue('xapp-not-a-bot-token');
  await dialog.getByLabel('Value', { exact: true }).fill(TOKEN);
  await dialog.getByRole('button', { name: 'Save credential' }).click();
  await expect(dialog.getByText('Work Slack', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('Value', { exact: true })).toHaveCount(0);
  expect(await page.content()).not.toContain(TOKEN);
  await dialog.getByRole('button', { name: 'Test Slack credential' }).click();
  await expect(dialog.getByRole('status')).toContainText('Mock Slack credential check passed');
  await dialog.getByRole('button', { name: 'Replace', exact: true }).click();
  await dialog.getByLabel('Value', { exact: true }).fill(ROTATED);
  await dialog.getByRole('button', { name: 'Replace value' }).click();
  await expect(dialog.getByLabel('Value', { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('status')).toHaveCount(0);
  expect(await page.content()).not.toContain(ROTATED);

  const { token } = await (await request.get(control + '/v1/bootstrap')).json();
  for (const path of ['/v1/credentials', '/v1/credentials/WORK_SLACK', '/v1/support-bundle']) {
    const response = await request.get(control + path, { headers: { Authorization: `Bearer ${token}` } });
    const text = await response.text(); expect(text).not.toContain(TOKEN); expect(text).not.toContain(ROTATED);
  }
});

test('assigns Slack to an agent with tools off until selected and persists the choice', async ({ page, request }) => {
  const { token } = await (await request.get(control + '/v1/bootstrap')).json();
  const headers = { Authorization: `Bearer ${token}` };
  await request.post(control + '/v1/credentials', { headers, data: { label: 'Work Slack', provider: 'slack', value: TOKEN } });
  await request.post(control + '/v1/credentials', { headers, data: { label: 'Model key', provider: 'openai', value: 'model-only' } });
  const panel = await openTools(page);
  await panel.getByRole('button', { name: 'Add Slack connection' }).click();
  const slack = panel.getByRole('group', { name: 'Slack connection slack', exact: true });
  await expect(slack.getByLabel('Slack credential')).toHaveValue('WORK_SLACK');
  await expect(slack.getByLabel('Slack credential')).not.toContainText('Model key');
  for (const name of ['List Slack channels', 'Read Slack messages', 'Send Slack messages']) await expect(slack.getByRole('switch', { name, exact: true })).not.toBeChecked();
  await expect(panel.getByRole('switch', { name: 'Send Slack messages', exact: true })).toHaveCount(1);
  await expect(slack).toContainText('chat:write');
  await slack.getByRole('button', { name: 'Test Slack credential' }).click();
  await expect(slack.getByRole('status')).toContainText('Mock Slack credential check passed');
  await slack.getByRole('switch', { name: 'Read Slack messages', exact: true }).check();
  await panel.getByRole('button', { name: 'Save changes' }).click();
  await expect(panel.getByText('Saved. Ready for the next task.')).toBeVisible();
  const { profile } = await (await request.get(control + '/v1/agents/atlas/profile', { headers })).json();
  expect(profile.connectors[0]).toMatchObject({ kind: 'slack', secretRef: 'WORK_SLACK', enabled: true });
  expect(profile.allowedTools).toContain('mcp__slack__read_channel');
  expect(profile.allowedTools).not.toContain('mcp__slack__send_message');
  expect(JSON.stringify(profile)).not.toContain(TOKEN);
  await panel.getByRole('button', { name: 'Close agent settings' }).click();
  await page.reload();
  const reopened = await openTools(page);
  await expect(reopened.getByRole('switch', { name: 'Read Slack messages', exact: true })).toBeChecked();
  await expect(reopened.getByRole('switch', { name: 'Send Slack messages', exact: true })).not.toBeChecked();
  await reopened.getByRole('button', { name: 'Remove Slack connection' }).click();
  await reopened.getByRole('button', { name: 'Save changes' }).click();
  await expect(reopened.getByText('Saved. Ready for the next task.')).toBeVisible();
  const saved = await (await request.get(control + '/v1/agents/atlas/profile', { headers })).json();
  expect(saved.profile.connectors).toHaveLength(0);
  expect(saved.profile.allowedTools).not.toContain('mcp__slack__read_channel');
  await reopened.getByRole('button', { name: 'Close agent settings' }).click();
  const manager = await openManager(page);
  await expect(manager.getByText('Work Slack', { exact: true })).toBeVisible();
  await closeManager(page);
});

test('shows a failed Slack credential check and allows retry', async ({ page, request }) => {
  const { token } = await (await request.get(control + '/v1/bootstrap')).json();
  await request.post(control + '/v1/credentials', { headers: { Authorization: `Bearer ${token}` }, data: { label: 'Work Slack', provider: 'slack', value: TOKEN } });
  const dialog = await openManager(page);
  await page.route('**/v1/credentials/WORK_SLACK/check', route => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ ok: false, message: 'Slack did not accept this token. Replace it with a current bot token from your Slack app.' }) }));
  await dialog.getByRole('button', { name: 'Test Slack credential' }).click();
  await expect(dialog.getByRole('status')).toContainText('Slack did not accept this token');
  await expect(dialog.getByText('Work Slack', { exact: true })).toBeVisible();
  await page.unroute('**/v1/credentials/WORK_SLACK/check');
  await dialog.getByRole('button', { name: 'Test Slack credential' }).click();
  await expect(dialog.getByRole('status')).toContainText('Mock Slack credential check passed');
});

test('adding Slack clears orphan grants before offering its tools', async ({ page, request }) => {
  const { token } = await (await request.get(control + '/v1/bootstrap')).json();
  const headers = { Authorization: `Bearer ${token}` };
  await request.post(control + '/v1/credentials', { headers, data: { label: 'Work Slack', provider: 'slack', value: TOKEN } });
  const { profile } = await (await request.get(control + '/v1/agents/atlas/profile', { headers })).json();
  const saved = await request.put(control + '/v1/agents/atlas/profile', { headers, data: { ...profile, connectors: [], allowedTools: [...profile.allowedTools, 'mcp__slack__send_message', 'mcp_slack_read_channel'] } });
  expect(saved.ok()).toBe(true);
  const panel = await openTools(page);
  await panel.getByRole('button', { name: 'Add Slack connection' }).click();
  const slack = panel.getByRole('group', { name: 'Slack connection slack', exact: true });
  for (const name of ['List Slack channels', 'Read Slack messages', 'Send Slack messages']) await expect(slack.getByRole('switch', { name, exact: true })).not.toBeChecked();
  await panel.getByRole('button', { name: 'Save changes' }).click();
  await expect(panel.getByText('Saved. Ready for the next task.')).toBeVisible();
  const result = await (await request.get(control + '/v1/agents/atlas/profile', { headers })).json();
  expect(result.profile.allowedTools).not.toContain('mcp__slack__send_message');
  expect(result.profile.allowedTools).not.toContain('mcp__slack__read_channel');
  expect(result.profile.allowedTools).not.toContain('mcp_slack_read_channel');
});

test('moving a credential used by Slack offers only available Slack tokens', async ({ page, request }) => {
  const { token } = await (await request.get(control + '/v1/bootstrap')).json();
  const headers = { Authorization: `Bearer ${token}` };
  for (const data of [{ label: 'Work Slack', provider: 'slack', value: TOKEN }, { label: 'Spare Slack', provider: 'slack', value: ROTATED }, { label: 'Model key', provider: 'openai', value: 'model-only' }]) {
    const saved = await request.post(control + '/v1/credentials', { headers, data }); expect(saved.ok()).toBe(true);
  }
  const { profile } = await (await request.get(control + '/v1/agents/atlas/profile', { headers })).json();
  const saved = await request.put(control + '/v1/agents/atlas/profile', { headers, data: { ...profile, connectors: [{ id: 'slack', kind: 'slack', name: 'slack', command: 'node', args: [], secretRef: 'WORK_SLACK', enabled: true }] } });
  expect(saved.ok()).toBe(true);
  // Connector usage must still protect a token whose provider label changed later.
  const renamed = await request.put(control + '/v1/credentials/WORK_SLACK', { headers, data: { provider: '' } });
  expect(renamed.ok()).toBe(true);
  const manager = await openManager(page);
  await manager.getByRole('button', { name: 'Delete Work Slack', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Delete Work Slack' });
  const destination = confirm.getByRole('combobox', { name: 'Move them to' });
  await expect(destination).toContainText('Spare Slack');
  await expect(destination).not.toContainText('Model key');
  await destination.selectOption('SPARE_SLACK');
  await confirm.getByRole('button', { name: 'Move and delete' }).click();
  await expect(manager.getByText('Work Slack', { exact: true })).toHaveCount(0);
  const result = await (await request.get(control + '/v1/agents/atlas/profile', { headers })).json();
  expect(result.profile.connectors[0].secretRef).toBe('SPARE_SLACK');
});
