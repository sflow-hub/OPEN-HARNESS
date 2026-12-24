import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { HANDOFF_TOOL, ROUTINE_TOOL, TASK_TOOL, type AgentProfile, type ModelChoice, type ToolCatalog, type ToolInfo } from '../lib/agent-profile';
import { dockerStatusCached, ensureContainer, HermesGateway } from './hermes';

export const COORDINATION_TOOLS: ToolInfo[] = [
  { id: TASK_TOOL, name: 'Task board', group: 'other', description: 'Read and update assigned board tasks.', available: true },
  { id: HANDOFF_TOOL, name: 'Hand off to another agent', group: 'delegation', description: 'Assign explicit task context to a named agent on a shared team.', available: true },
  { id: ROUTINE_TOOL, name: 'Create a routine', group: 'scheduling', description: 'Schedule work through Open Harness.', available: true },
];
const mockTools: ToolInfo[] = [
  ['terminal', 'terminal'], ['process', 'terminal'], ['execute_code', 'code'], ['read_file', 'files'], ['write_file', 'files'], ['search_files', 'files'],
  ['web_search', 'web'], ['web_extract', 'web'], ['browser_navigate', 'browser'], ['browser_screenshot', 'browser'], ['memory', 'memory'], ['skills_list', 'skills'], ['skill_manage', 'skills'], ['session_search', 'recall'], ['delegate_task', 'delegation'],
].map(([id, group]) => ({ id, group, name: id.replaceAll('_', ' '), description: 'Deterministic test runtime tool.', available: true }));
export function groupTool(tool: ToolInfo): ToolInfo {
  const group = ({ file: 'files', terminal: 'terminal', process: 'terminal', code_execution: 'code', execute_code: 'code', web: 'web', browser: 'browser', computer_use: 'desktop', memory: 'memory', skills: 'skills', session_search: 'recall', delegation: 'delegation', delegate: 'delegation', cronjob: 'scheduling' } as Record<string, string>)[tool.group] || (tool.id.startsWith('mcp_') ? 'mcp' : tool.group);
  return { ...tool, group };
}
export function runtimeProbe(container: string, input: object): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', '-i', container, 'python', '/opt/open-harness/inspect_runtime.py'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = ''; const timer = setTimeout(() => { child.kill(); reject(new Error('Runtime connection check timed out.')); }, 25000);
    child.stdout.on('data', part => { output += part; if (output.length > 5_000_000) child.kill(); }); child.stderr.resume();
    child.on('error', () => { clearTimeout(timer); reject(new Error('Docker could not start the runtime check.')); });
    child.on('close', code => { clearTimeout(timer); try { const value = JSON.parse(output.trim()); if (code || value.error) reject(new Error(value.error || 'Runtime check failed.')); else resolve(value); } catch { reject(new Error('Runtime check returned an invalid response. Rebuild the Hermes image.')); } });
    child.stdin.end(JSON.stringify(input) + '\n');
  });
}
export function nativeRuntimeProbe(profileHome: string, input: object): Record<string, unknown> {
  const executable = ([process.env.HERMES_PYTHON, process.platform === 'win32' ? 'python' : 'python3', 'python'].filter(Boolean) as string[]).find(name => spawnSync(name, ['-c', 'import hermes_cli, open_harness_policy'], { stdio: 'ignore', timeout: 8_000 }).status === 0);
  if (!executable) throw new Error('Direct access needs the Hermes host runtime. Finish the direct-access setup on this computer.');
  const result = spawnSync(executable, [join(import.meta.dirname, 'hermes', 'inspect_runtime.py')], { input: JSON.stringify(input) + '\n', encoding: 'utf8', env: { ...process.env, HERMES_HOME: profileHome }, maxBuffer: 5_000_000, timeout: 25_000 });
  if (result.status || !result.stdout) throw new Error(result.stderr || 'Direct computer access check failed.');
  const value = JSON.parse(result.stdout) as Record<string, unknown>; if (value.error) throw new Error(String(value.error)); return value;
}
export async function discoverTools(agentId: string, root: string, profile?: AgentProfile): Promise<ToolCatalog> {
  if (process.env.OPEN_HARNESS_MOCK === '1') return { source: 'mock', tools: [...mockTools, ...COORDINATION_TOOLS] };
  const status = await dockerStatusCached(); if (!status.available) return { source: 'unavailable', tools: [], error: status.message };
  try { const result = await runtimeProbe(ensureContainer(agentId, root, profile?.computer), { action: 'catalog' }); return { source: 'runtime', tools: [...(result.tools as ToolInfo[]).filter(t => t.group !== 'cronjob').map(groupTool), ...COORDINATION_TOOLS] }; }
  catch (error) { return { source: 'unavailable', tools: [], error: error instanceof Error ? error.message : 'Tool inventory is unavailable.' }; }
}
function atomic(path: string, data: string) { writeFileSync(`${path}.tmp`, data, { mode: 0o600 }); renameSync(`${path}.tmp`, path); chmodSync(path, 0o600); }
export type PrepareProfileOptions = { cwd?: string; coordinationCommand?: string; controlUrl?: string; controlSocket?: string };
export function prepareProfile(root: string, profile: AgentProfile, effective: ModelChoice, secrets: { environment(): Record<string,string> }, token: string, runId: string, options: PrepareProfileOptions = {}) {
  const dir = join(root, 'agents', profile.id), home = join(dir, 'profile'), managed = join(dir, 'managed');
  for (const path of [home, managed, join(dir, 'private')]) mkdirSync(path, { recursive: true });
  const mcp: Record<string, unknown> = {};
  // The agent image bakes its own copy of coordination.mjs, which goes stale the moment the
  // checkout adds a tool: the pinned image's copy predates the task tool, so task boards were
  // unreachable from inside a container no matter what the profile granted. The checkout's copy
  // is placed in the agent's managed directory, which the container already mounts read-only, so
  // the runtime always speaks the coordination protocol this build implements.
  const coordination = join(managed, 'coordination.mjs');
  copyFileSync(join(import.meta.dirname, 'hermes', 'coordination.mjs'), coordination);
  chmodSync(coordination, 0o600);
  if (profile.allowedTools.some(id => COORDINATION_TOOLS.some(t => t.id === id))) mcp.open_harness = { command: 'node', args: [options.coordinationCommand || '/run/open-harness/coordination.mjs'], env: { OPEN_HARNESS_AGENT_ID: profile.id, OPEN_HARNESS_AGENT_TOKEN: token, OPEN_HARNESS_RUN_ID: runId, ...(options.controlUrl ? { OPEN_HARNESS_CONTROL_URL: options.controlUrl } : {}), ...(options.controlSocket ? { OPEN_HARNESS_CONTROL_SOCKET: options.controlSocket } : {}) } };
  const env: Record<string, string> = {};
  const secretValues = secrets.environment();
  // A custom or local endpoint is any OpenAI-compatible server: Ollama, LM Studio, vLLM,
  // a gateway, or a hosted provider behind its own URL. Hermes deliberately refuses to send
  // OPENAI_API_KEY to a host that is not OpenAI's (GHSA-76xc-57q6-vm5m), so aliasing the
  // credential to that name silently sends "no-key-required" and the provider answers 401.
  // The supported route is a providers: entry naming the env var to read.
  // Any explicit endpoint is a custom endpoint, whichever provider the user picked: Hermes
  // ignores base_url on its native providers (a proxy for xAI still resolved to api.x.ai)
  // and only the custom path honours the URL and carries the key via key_env.
  const customEndpoint = Boolean(effective.baseUrl);
  // Hermes has no provider called "openai"; its API-key provider is "openai-api".
  const hermesProvider = customEndpoint ? 'custom' : ({ local: 'custom', openai: 'openai-api' } as Record<string, string>)[effective.provider] || effective.provider;
  // Hermes will not hand a native provider's variable (XAI_API_KEY, OPENAI_API_KEY, ...) to a
  // custom endpoint, so a credential saved under one of those names would reach a proxy as
  // "no-key-required". Custom endpoints read the key from a name only Open Harness uses.
  const customKeyEnv = 'OPEN_HARNESS_MODEL_API_KEY';
  const hasCredential = Boolean(effective.credentialRef && secretValues[effective.credentialRef]);
  if (hasCredential) {
    env[effective.credentialRef] = secretValues[effective.credentialRef];
    if (customEndpoint) env[customKeyEnv] = secretValues[effective.credentialRef];
    const providerEnv = ({ xai: 'XAI_API_KEY', openrouter: 'OPENROUTER_API_KEY', anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', 'openai-api': 'OPENAI_API_KEY' } as Record<string, string>)[effective.provider];
    if (providerEnv && !customEndpoint) env[providerEnv] = secretValues[effective.credentialRef];
  }
  // Only the env var NAME is written here; the value stays in the profile .env.
  const providers = customEndpoint
    ? { custom: { name: 'custom', base_url: effective.baseUrl, ...(hasCredential ? { key_env: customKeyEnv } : {}), ...(effective.model ? { default_model: effective.model } : {}) } }
    : undefined;
  for (const c of profile.connectors.filter(c => c.enabled)) {
    const connectorEnv = c.secretRef && secretValues[c.secretRef] ? { [c.secretRef]: secretValues[c.secretRef] } : {};
    Object.assign(env, connectorEnv);
    if (c.kind === 'slack') {
      const slack = join(managed, 'slack.mjs');
      copyFileSync(join(import.meta.dirname, 'hermes', 'slack.mjs'), slack); chmodSync(slack, 0o600);
      mcp[c.name] = { command: 'node', args: [profile.computer.access === 'direct' ? slack : '/run/open-harness/slack.mjs'], env: { SLACK_BOT_TOKEN: '${' + c.secretRef + '}' } };
    } else mcp[c.name] = { command: c.command, args: c.args, env: c.secretRef ? { [c.secretRef]: '${' + c.secretRef + '}' } : {} };
  }
  const config = { model: { default: effective.model, provider: hermesProvider, ...(effective.baseUrl ? { base_url: effective.baseUrl } : {}) }, terminal: { backend: 'local', cwd: options.cwd || '/workspace/shared', home_mode: 'profile' }, approvals: { mode: 'smart', unattended_mode: 'deny', cron_mode: 'deny' }, computer_use: { permission_mode: 'standard', no_overlay: profile.computer.desktop === 'virtual' }, cron: { enabled: false }, delegation: { inherit_mcp_toolsets: false }, tools: { tool_search: { enabled: 'off' } }, plugins: { enabled: ['open_harness_policy'] }, ...(providers ? { providers } : {}), mcp_servers: mcp };
  // Hermes's Tool Search defers every MCP tool out of the model-facing array and offers
  // tool_search/tool_describe/tool_call bridges instead. Those bridges are not tools an Open
  // Harness profile grants, so the policy extension strips them, and the deferred tools are
  // then reachable by neither route: the agent is simply told they do not exist. A profile's
  // grant is already a short explicit allow-list, so deferral saves no context here and only
  // removes the tools the operator deliberately switched on.
  // plugins.enabled is an allow-LIST of plugin keys, and Hermes treats a missing or
  // non-list value as "nothing enabled". Any other shape silently gates the managed
  // policy extension off, managed_entry.py then aborts, and every run dies at startup.
  // JSON is a YAML subset; serialization prevents YAML injection from prompts, names, and endpoints.
  atomic(join(home, 'config.yaml'), JSON.stringify(config, null, 2));
  atomic(join(home, 'SOUL.md'), profile.prompt.enabled ? profile.prompt.text : '');
  atomic(join(home, '.env'), Object.entries(env).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join('\n') + '\n');
  atomic(join(managed, 'policy.json'), JSON.stringify({ runId, revision: profile.revision, allowedTools: profile.allowedTools }));
}
export async function discoverModels(gateway: Pick<HermesGateway, 'request'>) {
  if (process.env.OPEN_HARNESS_MOCK === '1') return { models: [{ id: 'mock-atlas', provider: 'mock', label: 'Mock Atlas' }, { id: 'mock-scout', provider: 'mock', label: 'Mock Scout' }] };
  const result = await gateway.request('model.options', { refresh: true }, 30000);
  return normalizeModels(result);
}
export function normalizeModels(result: unknown) {
  const models: Array<{ id: string; provider: string; label: string }> = [];
  function walk(value: unknown, provider = '') {
    if (typeof value === 'string' && provider) { models.push({ id: value, provider, label: value }); return; }
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(item => walk(item, provider)); return; }
    const row = value as Record<string, unknown>;
    const p = String(row.slug || row.provider_id || row.provider || provider);
    const id = row.model_id || row.model || (p && !row.models ? row.id : '');
    if (typeof id === 'string' && id && p) models.push({ id, provider: p, label: String(row.name || row.label || id) });
    for (const key of ['providers', 'models', 'options', 'items']) if (row[key]) walk(row[key], key === 'models' ? String(row.slug || row.provider_id || row.provider || row.id || provider) : p);
  }
  walk(result);
  if (!models.length) return { models, error: 'The runtime returned no model choices. Refresh or enter a custom model ID.' };
  return { models: [...new Map(models.map(m => [`${m.provider}:${m.id}`, m])).values()] };
}
