export type SlackCredentialCheck = { ok: boolean; message: string };

export function normalizeSlackBotToken(value: string) {
  const token = value.trim();
  if (!/^(?:xoxe\.)?xoxb-[A-Za-z0-9-]+$/.test(token) || token.length > 10000) throw new Error('Paste a Slack bot token starting with xoxb- or xoxe.xoxb-.');
  return token;
}

async function slackResponse(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 65536) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; } catch { return null; }
  } finally { reader.releaseLock(); }
}

export async function checkSlackCredential(value: string, fetcher: typeof fetch = fetch): Promise<SlackCredentialCheck> {
  let token: string;
  try { token = normalizeSlackBotToken(value); }
  catch { return { ok: false, message: 'Paste a Slack bot token starting with xoxb- or xoxe.xoxb-.' }; }
  const signal = AbortSignal.timeout(10000);
  try {
    // Only this read-only endpoint receives the token; redirects must never forward it.
    const response = await fetcher('https://slack.com/api/auth.test', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal });
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, message: response.status === 429 ? 'Slack is limiting checks. Wait a moment and try again.' : 'Slack could not verify this token. Try again shortly.' };
    }
    const result = await slackResponse(response);
    if (!result || typeof result !== 'object' || !('ok' in result)) return { ok: false, message: 'Slack returned an unexpected response. Try again shortly.' };
    if (result.ok === true) return { ok: true, message: 'Slack bot token verified. Channel access depends on the app’s permissions and channel membership.' };
    const error = 'error' in result ? result.error : '';
    if (['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'].includes(String(error))) return { ok: false, message: 'Slack did not accept this token. Replace it with a current bot token from your Slack app.' };
    if (error === 'missing_scope' || error === 'no_permission') return { ok: false, message: 'Slack did not allow this check. Review the app’s permissions and installation.' };
    return { ok: false, message: 'Slack could not verify this token. Check the app’s installation and try again.' };
  } catch {
    return { ok: false, message: signal.aborted ? 'Slack credential check timed out. Try again.' : 'Could not reach Slack to check this token. Check your connection and try again.' };
  }
}
