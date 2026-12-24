import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Credentials, CredentialError } from '../runtime/credentials';
import { SecretStore } from '../runtime/secrets';
import { checkSlackCredential, normalizeSlackBotToken } from '../runtime/slack';

process.env.OPEN_HARNESS_DISABLE_OS_VAULT = '1';
const TOKEN = 'xoxb-123456-987654-slack-test-secret';
const ROTATING_TOKEN = 'xoxe.xoxb-1-rotating-test-secret';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'harness-slack-')), db = new DatabaseSync(':memory:');
  const secrets = new SecretStore(join(dir, 'secrets.json'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { db, secrets, credentials: new Credentials(db, secrets) };
}

test('Slack credentials accept bot access tokens and reject other credential types without storing them', t => {
  const { secrets, credentials } = fixture(t);
  for (const value of ['', 'xoxp-user-secret', 'xapp-app-secret', 'xoxe-refresh-secret', 'https://hooks.slack.com/services/test', 'xoxb-', `${TOKEN}\nInjected: value`]) {
    assert.throws(() => credentials.create({ label: 'Slack workspace', provider: 'slack', value }), CredentialError);
  }
  assert.deepEqual(credentials.rows(), []);
  assert.deepEqual(secrets.names(), []);
  const row = credentials.create({ label: 'Slack workspace', provider: 'slack', value: ` \n${TOKEN}\t` });
  assert.equal(secrets.environment()[row.ref], TOKEN);
  assert.equal(row.length, TOKEN.length);
  assert.equal(JSON.stringify(row).includes(TOKEN), false);
  assert.equal(normalizeSlackBotToken(ROTATING_TOKEN), ROTATING_TOKEN);
});

test('Slack rotation validates before replacing a stored value and retains its reference', t => {
  const { secrets, credentials } = fixture(t);
  const row = credentials.create({ label: 'Slack workspace', provider: 'slack', value: TOKEN });
  assert.throws(() => credentials.rotate(row.ref, 'xoxp-not-a-bot'), CredentialError);
  assert.equal(secrets.environment()[row.ref], TOKEN);
  assert.deepEqual(credentials.row(row.ref), row);
  const rotated = credentials.rotate(row.ref, ` ${ROTATING_TOKEN} `);
  assert.equal(rotated.ref, row.ref);
  assert.equal(secrets.environment()[row.ref], ROTATING_TOKEN);
  assert.notEqual(rotated.fingerprint, row.fingerprint);
});

test('changing a credential to Slack validates and normalizes its existing value', t => {
  const { secrets, credentials } = fixture(t);
  const invalid = credentials.create({ label: 'Other service', value: 'other-service-secret' });
  assert.throws(() => credentials.relabel(invalid.ref, { label: 'Slack workspace', provider: 'slack' }), CredentialError);
  assert.deepEqual(credentials.row(invalid.ref), invalid);
  const generic = credentials.create({ label: 'Generic bot', value: ` ${TOKEN} ` });
  const slack = credentials.relabel(generic.ref, { provider: 'slack' });
  assert.equal(slack.provider, 'slack');
  assert.equal(slack.length, TOKEN.length);
  assert.equal(secrets.environment()[slack.ref], TOKEN);
  secrets.delete(slack.ref);
  assert.equal(credentials.relabel(slack.ref, { label: 'Missing bot' }).label, 'Missing bot');
});

test('Slack’s well-known reference supplies metadata for creation and existing vault values', t => {
  const { db, secrets, credentials } = fixture(t);
  const row = credentials.create({ ref: 'SLACK_BOT_TOKEN', value: TOKEN });
  assert.equal(row.label, 'Slack bot token');
  assert.equal(row.provider, 'slack');
  credentials.remove(row.ref);
  secrets.set('SLACK_BOT_TOKEN', TOKEN);
  const adopted = new Credentials(db, secrets).row('SLACK_BOT_TOKEN');
  assert.equal(adopted.provider, 'slack');
  assert.equal(adopted.label, 'Slack bot token');
});

test('Slack check only calls auth.test with a bearer token, a timeout, and redirects disabled', async () => {
  let calls = 0;
  const result = await checkSlackCredential(` ${TOKEN} `, async (url, init) => {
    calls++;
    assert.equal(url, 'https://slack.com/api/auth.test');
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${TOKEN}`);
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal instanceof AbortSignal);
    assert.equal(init?.body, undefined);
    return Response.json({ ok: true, team: TOKEN, user: TOKEN, bot_id: TOKEN });
  });
  assert.equal(calls, 1);
  assert.equal(result.ok, true);
  assert.match(result.message, /Channel access depends/);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
});

test('invalid Slack token shapes never trigger a request', async () => {
  const result = await checkSlackCredential('xoxp-user-secret', async () => { assert.fail('Invalid tokens must not be sent.'); });
  assert.equal(result.ok, false);
  assert.match(result.message, /bot token/);
});

test('Slack failures return safe messages instead of response bodies or exceptions', async () => {
  for (const error of ['invalid_auth', 'token_expired', 'token_revoked', 'account_inactive', 'missing_scope', TOKEN]) {
    const result = await checkSlackCredential(TOKEN, async () => Response.json({ ok: false, error, message: TOKEN }));
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
  }
  for (const status of [302, 401, 429, 500]) {
    const result = await checkSlackCredential(TOKEN, async () => new Response(TOKEN, { status }));
    assert.equal(result.ok, false);
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
  }
  for (const body of ['not JSON', 'null', '{"ok":"true"}']) {
    const result = await checkSlackCredential(TOKEN, async () => new Response(body));
    assert.equal(result.ok, false);
  }
  const unavailable = await checkSlackCredential(TOKEN, async () => { throw new Error(TOKEN); });
  assert.equal(unavailable.ok, false);
  assert.equal(JSON.stringify(unavailable).includes(TOKEN), false);
});

test('Slack check reports a bounded timeout without exposing errors', async t => {
  t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => { assert.equal(milliseconds, 10000); return AbortSignal.abort(); });
  const result = await checkSlackCredential(TOKEN, async (_url, init) => { init?.signal?.throwIfAborted(); assert.fail('Expected an aborted request.'); });
  assert.equal(result.ok, false);
  assert.match(result.message, /timed out/);
});

test('oversized Slack responses are cancelled and never accepted', async () => {
  let cancelled = false;
  const result = await checkSlackCredential(TOKEN, async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify({ ok: true, team: 'x'.repeat(65536) }))); },
    cancel() { cancelled = true; },
  })));
  assert.equal(result.ok, false);
  assert.match(result.message, /unexpected response/);
  assert.equal(cancelled, true);
});
