/* eslint-disable @typescript-eslint/no-explicit-any */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import type { AgentProfile, ModelChoice } from '../lib/agent-profile';
import { cliHarnessImage } from './harness-install';

export interface RuntimeGateway extends EventEmitter {
  start(): Promise<void>;
  request(method: string, params?: Record<string, unknown>, timeout?: number): Promise<any>;
  submitPrompt(sessionId: string, text: string, timeout?: number): Promise<any>;
  stop(): Promise<void>;
}
type CliHarness = 'claude-code' | 'codex';
type Secrets = { environment(): Record<string, string> };
type RuntimeEvent = { type: string; session_id?: string; payload: Record<string, unknown> };
const CORE_CODEX_TOOLS = ['terminal', 'read_file', 'write_file', 'patch', 'search_files'];
const CLAUDE_TOOLS: Record<string, string[]> = { terminal: ['Bash'], read_file: ['Read'], write_file: ['Write'], patch: ['Edit'], search_files: ['Glob', 'Grep'], web_search: ['WebSearch'], web_extract: ['WebFetch'] };
const nameOf = (harness: CliHarness) => harness === 'codex' ? 'Codex' : 'Claude Code';
const interrupted = () => Object.assign(new Error('Agent runtime stopped.'), { interrupted: true });
const bindMount = (source: string, target: string, readonly = false) => ['type=bind', `"source=${source.replaceAll('"', '""')}"`, `"target=${target}"`, ...(readonly ? ['readonly'] : [])].join(',');

export function cliArguments(profile: AgentProfile, model: ModelChoice): string[] {
  const harness = profile.harness;
  if (harness !== 'claude-code' && harness !== 'codex') throw new Error('Choose a supported CLI harness.');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(profile.id)) throw new Error('Invalid agent ID.');
  if (profile.computer.access === 'direct' || profile.computer.desktop !== 'none') throw new Error(`${nameOf(harness)} requires an isolated workspace without desktop access.`);
  if (profile.connectors.some(connector => connector.enabled)) throw new Error(`${nameOf(harness)} does not support MCP connections in Open Harness yet. Disable them or choose Hermes.`);
  const provider = harness === 'codex' ? 'openai' : 'anthropic';
  if (model.provider !== provider) throw new Error(`${nameOf(harness)} requires an ${provider === 'openai' ? 'OpenAI' : 'Anthropic'} model and saved credential.`);
  const instructions = profile.prompt.enabled ? profile.prompt.text : '';
  if (harness === 'claude-code') {
    const tools = [...new Set(profile.allowedTools.flatMap(tool => CLAUDE_TOOLS[tool] || []))].join(',');
    return ['claude', '--print', '--output-format', 'stream-json', '--verbose', '--model', model.model,
      '--restricted', '--safe-mode', '--setting-sources', '', '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
      '--add-dir', '/workspace/private', ...(profile.computer.access === 'folders' ? profile.computer.folders.map((_, index) => `/workspace/mounts/folder-${index + 1}`) : []),
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disallowedTools', 'mcp__*',
      '--tools', tools, '--allowedTools', tools, ...(instructions ? ['--append-system-prompt', instructions] : [])];
  }
  if (CORE_CODEX_TOOLS.some(tool => !profile.allowedTools.includes(tool))) throw new Error('Codex requires Terminal, Read files, Write files, Edit files, and Search files together. Enable these tools or choose another harness.');
  // Untrusted project layers and disabled integrations prevent a shared workspace from
  // installing its own tools, hooks, or connections outside the saved agent profile.
  const config = [
    'approval_policy="never"', 'projects."/workspace/shared".trust_level="untrusted"',
    'mcp_servers={}', 'features.apps=false', 'features.plugins=false', 'features.remote_plugin=false',
    'features.hooks=false', 'features.multi_agent=false', 'agents.enabled=false', 'features.computer_use=false', 'features.browser_use=false',
    'features.image_generation=false', 'features.skill_mcp_dependency_install=false', 'features.tool_suggest=false', 'features.goals=false',
    'skills.bundled.enabled=false', 'skills.include_instructions=false',
    `web_search="${profile.allowedTools.includes('web_search') ? 'live' : 'disabled'}"`,
    ...(model.baseUrl ? [`openai_base_url=${JSON.stringify(model.baseUrl)}`] : []),
    ...(instructions ? [`developer_instructions=${JSON.stringify(instructions)}`] : []),
  ];
  return ['codex', 'exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
    '--sandbox', 'danger-full-access', '--model', model.model, ...config.flatMap(value => ['-c', value]), '-'];
}

// Completion is confirmed by both the CLI protocol and the process exit. A truncated
// stream or a successful process with no result must never complete the coordinator run.
export class CliOutput {
  text = '';
  completed = false;
  failure = '';
  private transientError = '';
  constructor(readonly harness: CliHarness, readonly emit: (event: RuntimeEvent) => void) {}
  accept(value: any) {
    if (!value || typeof value !== 'object') return;
    if (this.harness === 'codex') {
      if (value.type === 'turn.completed') this.completed = true;
      if (value.type === 'turn.failed') this.failure = String(value.error?.message || value.message || 'Codex could not complete this task.');
      if (value.type === 'error') this.transientError = String(value.message || 'Codex could not complete this task.');
      const item = value.item;
      if (!item) return;
      if (value.type === 'item.completed' && item.type === 'agent_message' && typeof item.text === 'string') {
        this.text = item.text; this.emit({ type: 'message.delta', payload: { text: item.text } });
      } else if (['command_execution', 'file_change', 'web_search'].includes(item.type)) {
        const type = value.type === 'item.started' ? 'tool.start' : value.type === 'item.completed' ? 'tool.complete' : null;
        if (type) this.emit({ type, payload: { id: item.id, name: item.type, preview: item.command || item.query || '', result: item.aggregated_output || item.status || '' } });
      }
      return;
    }
    if (value.type === 'assistant' && !value.parent_tool_use_id) for (const block of value.message?.content || []) {
      if (block.type === 'text' && typeof block.text === 'string') { this.text = block.text; this.emit({ type: 'message.delta', payload: { text: block.text } }); }
      if (block.type === 'tool_use') this.emit({ type: 'tool.start', payload: { id: block.id, name: block.name, preview: JSON.stringify(block.input || {}).slice(0, 1000) } });
    }
    if (value.type === 'user') for (const block of value.message?.content || []) {
      if (block.type === 'tool_result') this.emit({ type: 'tool.complete', payload: { id: block.tool_use_id, name: 'tool', result: typeof block.content === 'string' ? block.content.slice(0, 4000) : '', error: Boolean(block.is_error) } });
    }
    if (value.type === 'result') {
      if (value.is_error || value.subtype !== 'success') this.failure = String(value.errors?.join?.(' ') || value.result || 'Claude Code could not complete this task.');
      else { this.completed = true; if (typeof value.result === 'string') this.text = value.result; }
    }
  }
  finish(code: number | null) {
    if (this.failure) throw new Error(this.failure);
    if (code !== 0) throw new Error(`${nameOf(this.harness)} exited with code ${code ?? 'unknown'}.`);
    if (!this.completed) throw Object.assign(new Error(this.transientError || `${nameOf(this.harness)} ended before confirming completion. Inspect its saved work before retrying.`), { interrupted: true });
    return { text: this.text };
  }
}

export function cliDockerArguments(root: string, profile: AgentProfile, environmentFile: string, model: ModelChoice, container = `open-harness-cli-${profile.id}-${randomUUID()}`) {
  const harness = profile.harness as CliHarness, stateRoot = resolve(root);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(profile.id)) throw new Error('Invalid agent ID.');
  const agentRoot = join(stateRoot, 'agents', profile.id), home = join(agentRoot, 'harnesses', harness);
  const mounts = profile.computer.access === 'folders' ? profile.computer.folders.flatMap((folder, index) => {
    const source = resolve(folder.path);
    if (!existsSync(source)) throw new Error(`Shared folder does not exist on this computer: ${folder.path}`);
    return ['--mount', bindMount(source, `/workspace/mounts/folder-${index + 1}`, folder.mode === 'read')];
  }) : [];
  return ['create', '--rm', '--init', '-i', '--pull', 'never', '--log-driver', 'none', '--name', container, '--label', 'open-harness.managed=1', '--label', `open-harness.agent=${profile.id}`,
    '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL', '--pids-limit', '512',
    '--add-host', 'host.docker.internal:host-gateway',
    '--memory', `${Math.round(profile.computer.resources.memoryMb)}m`, '--cpus', String(profile.computer.resources.cpu),
    '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`, '--env-file', environmentFile,
    '-e', 'HOME=/home/agent', '-e', 'CODEX_HOME=/home/agent/.codex', '-e', 'CLAUDE_CONFIG_DIR=/home/agent/.claude',
    '--mount', bindMount(home, '/home/agent'),
    '--mount', bindMount(join(agentRoot, 'private'), '/workspace/private'),
    '--mount', bindMount(join(stateRoot, 'shared'), '/workspace/shared'),
    ...mounts, '--workdir', '/workspace/shared', cliHarnessImage(harness), ...cliArguments(profile, model)];
}

function dockerControl(args: string[], timeout = 30_000): Promise<{ code: number | null; output: string }> {
  return new Promise((resolveResult, reject) => {
    let output = '';
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL' });
    const collect = (chunk: Buffer) => { output = (output + String(chunk)).slice(-4000); };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    child.once('error', reject); child.once('close', code => resolveResult({ code, output }));
  });
}

export class CliGateway extends EventEmitter implements RuntimeGateway {
  private child: ChildProcessWithoutNullStreams | null = null;
  private stopped = false;
  private prepared = false;
  private pendingReject: ((error: Error) => void) | null = null;
  private stopping: Promise<void> | null = null;
  private creating: Promise<void> | null = null;
  private removing: Promise<void> | null = null;
  private ownsContainer = false;
  private secret = '';
  private args: string[] = [];
  readonly container: string;
  constructor(readonly root: string, readonly profile: AgentProfile, readonly model: ModelChoice, readonly secrets: Secrets) { super(); this.container = `open-harness-cli-${profile.id}-${randomUUID()}`; }
  private redact(message: string) {
    if (!this.secret) return message;
    return message.split(this.secret).join('[redacted]').split(JSON.stringify(this.secret).slice(1, -1)).join('[redacted]');
  }
  private redactEvent(value: any): any {
    if (typeof value === 'string') return this.redact(value);
    if (Array.isArray(value)) return value.map(item => this.redactEvent(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.redact(key), this.redactEvent(item)]));
    return value;
  }
  async start() {
    if (this.stopped) throw interrupted();
    if (this.prepared) return;
    cliArguments(this.profile, this.model);
    if (process.env.OPEN_HARNESS_MOCK !== '1') {
      const harness = this.profile.harness as CliHarness;
      this.secret = this.secrets.environment()[this.model.credentialRef] || '';
      if (!this.secret) throw new Error(`Save a ${harness === 'codex' ? 'OpenAI' : 'Anthropic'} credential for this agent before starting a task.`);
      if (/[\r\n\0]/.test(this.secret) || /[\r\n\0]/.test(this.model.baseUrl)) throw new Error('The selected credential or endpoint contains an unsupported line break.');
      const agentRoot = join(resolve(this.root), 'agents', this.profile.id), home = join(agentRoot, 'harnesses', harness);
      for (const folder of [home, join(agentRoot, 'private'), join(agentRoot, 'managed'), join(resolve(this.root), 'shared')]) mkdirSync(folder, { recursive: true });
      const environmentFile = join(agentRoot, 'managed', `${harness}.env`);
      const environment = harness === 'codex'
        ? { CODEX_API_KEY: this.secret }
        : { ANTHROPIC_API_KEY: this.secret, DISABLE_AUTOUPDATER: '1', ...(this.model.baseUrl ? { ANTHROPIC_BASE_URL: this.model.baseUrl } : {}) };
      writeFileSync(environmentFile, Object.entries(environment).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 }); chmodSync(environmentFile, 0o600);
      this.args = cliDockerArguments(this.root, this.profile, environmentFile, this.model, this.container);
    }
    this.prepared = true;
    this.emit('event', { type: 'gateway.ready', payload: { harness: this.profile.harness, mock: process.env.OPEN_HARNESS_MOCK === '1' } });
  }
  async request(method: string): Promise<any> {
    if (method === 'session.create') return { session_id: randomUUID() };
    if (method === 'session.interrupt' || method === 'process.stop') { await this.stop(); return { ok: true }; }
    throw new Error(`${nameOf(this.profile.harness as CliHarness)} does not support ${method === 'session.steer' ? 'steering an active task' : 'this runtime operation'} in Open Harness. Stop the task and submit a new message.`);
  }
  async submitPrompt(sessionId: string, text: string, timeout = 24 * 60 * 60_000): Promise<{ text: string }> {
    await this.start();
    if (this.stopped) throw interrupted();
    if (this.child || this.pendingReject || this.creating) throw new Error('This agent already has an active task.');
    if (process.env.OPEN_HARNESS_MOCK === '1') return new Promise((resolveResult, reject) => {
      this.pendingReject = reject;
      const timer = setTimeout(() => {
        this.pendingReject = null;
        if (this.stopped) { reject(interrupted()); return; }
        const result = `${nameOf(this.profile.harness as CliHarness)} mock completed the task.`;
        this.emit('event', { type: 'message.delta', session_id: sessionId, payload: { text: result } }); resolveResult({ text: result });
      }, text.includes('MOCK_SLOW') ? 800 : 0);
      this.pendingReject = error => { clearTimeout(timer); this.pendingReject = null; reject(error); };
    });
    // Create and attach separately: a stop received during creation waits for its ID
    // before removing it, so killing a Docker client cannot leave a late-starting worker.
    this.creating = dockerControl(this.args).then(result => {
      if (result.code !== 0) throw new Error(this.redact(result.output.trim()) || 'Docker could not create the agent workspace.');
      this.ownsContainer = true;
    });
    try { await this.creating; } finally { this.creating = null; }
    if (this.stopped) { await this.stop(); throw interrupted(); }
    try { return await new Promise<{ text: string }>((resolveResult, reject) => {
      let stderr = '', settled = false;
      const output = new CliOutput(this.profile.harness as CliHarness, event => this.emit('event', this.redactEvent({ ...event, session_id: sessionId })));
      const settle = (error?: Error, result?: { text: string }) => {
        if (settled) return; settled = true; clearTimeout(timer); this.pendingReject = null;
        if (error) { error.message = this.redact(error.message); reject(error); } else resolveResult({ text: this.redact(result!.text) });
      };
      const timer = setTimeout(() => { void this.stop().then(() => settle(Object.assign(new Error(`${nameOf(this.profile.harness as CliHarness)} timed out and was stopped.`), { interrupted: true })), settle); }, timeout);
      this.pendingReject = error => settle(error);
      const child = spawn('docker', ['start', '--attach', '-i', this.container], { stdio: ['pipe', 'pipe', 'pipe'] }); this.child = child;
      const lines = createInterface({ input: child.stdout });
      lines.on('line', line => {
        try { output.accept(JSON.parse(line)); } catch { /* Non-protocol output cannot confirm completion. */ }
      });
      child.stderr.on('data', chunk => { stderr = (stderr + this.redact(String(chunk))).slice(-4000); });
      child.stdin.on('error', () => {});
      child.once('error', error => { this.child = null; settle(new Error(`Could not start ${nameOf(this.profile.harness as CliHarness)}. ${error.message}`)); });
      child.once('close', code => {
        this.child = null; lines.close();
        if (this.stopped) { settle(interrupted()); return; }
        try { settle(undefined, output.finish(code)); }
        catch (error) { const failure = error as Error; if (stderr.trim()) failure.message += ` ${stderr.trim().slice(-1000)}`; settle(failure); }
      });
      child.stdin.end(text);
    }); } finally { await this.removeContainer(); }
  }
  private async removeContainer() {
    if (this.removing) return this.removing;
    if (!this.ownsContainer) return;
    this.removing = (async () => {
      const result = await dockerControl(['rm', '-f', this.container], 20_000);
      if (result.code !== 0 && !result.output.includes('No such container')) throw new Error('Docker could not confirm this agent stopped. Check the container engine.');
      this.ownsContainer = false;
    })().finally(() => { this.removing = null; });
    return this.removing;
  }
  async stop() {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    this.stopping = (async () => {
      await this.creating?.catch(() => {});
      await this.removeContainer();
      this.child?.kill('SIGTERM');
      this.pendingReject?.(interrupted()); this.pendingReject = null;
      this.emit('exit', interrupted());
    })().finally(() => { this.stopping = null; });
    return this.stopping;
  }
}
export function createCliGateway(root: string, profile: AgentProfile, model: ModelChoice, secrets: Secrets): RuntimeGateway { return new CliGateway(root, profile, model, secrets); }
