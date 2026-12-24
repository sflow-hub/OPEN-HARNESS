import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HARNESS_CATALOG, isHarnessId, type HarnessId, type HarnessInstallation } from '../lib/harness';
import type { ToolCatalog } from '../lib/agent-profile';
import { HERMES_IMAGE, RUNTIME_CONTRACT, RUNTIME_LABEL } from './readiness';

// Exact package versions keep the adapter's command and permission contract stable.
export const CLI_HARNESS_VERSIONS = { 'claude-code': '2.1.322', codex: '0.167.1' } as const;
export function cliHarnessImage(harness: Exclude<HarnessId, 'hermes'>) { return `open-harness-${harness}:${CLI_HARNESS_VERSIONS[harness]}-1`; }
export function cliHarnessDockerfile(harness: Exclude<HarnessId, 'hermes'>) {
  const pkg = harness === 'codex' ? '@openai/codex' : '@anthropic-ai/claude-code';
  const binary = harness === 'codex' ? 'codex' : 'claude';
  return `FROM node:22-bookworm-slim\nRUN apt-get update && apt-get install -y --no-install-recommends git ripgrep ca-certificates && rm -rf /var/lib/apt/lists/*\nRUN npm install --global ${pkg}@${CLI_HARNESS_VERSIONS[harness]} && npm cache clean --force && ${binary} --version\nENV HOME=/home/agent\nWORKDIR /workspace/shared\n`;
}

export function cliHarnessTools(harness: Exclude<HarnessId, 'hermes'>): ToolCatalog {
  const tools = [
    { id: 'terminal', name: 'Terminal', group: 'terminal', description: 'Run commands inside the container. Commands can read files, change files, and access the network.' },
    { id: 'read_file', name: 'Read files', group: 'files', description: 'Read workspace files.' },
    { id: 'write_file', name: 'Write files', group: 'files', description: 'Create workspace files.' },
    { id: 'patch', name: 'Edit files', group: 'files', description: 'Change workspace files.' },
    { id: 'search_files', name: 'Search files', group: 'files', description: 'Find files and search their contents.' },
    { id: 'web_search', name: 'Web search', group: 'web', description: 'Search the web.' },
    ...(harness === 'claude-code' ? [{ id: 'web_extract', name: 'Read web pages', group: 'web', description: 'Retrieve a web page.' }] : []),
  ];
  return { source: 'runtime', tools: tools.map(tool => ({ ...tool, available: true })) };
}

type CommandResult = { code: number | null; stdout: string; stderr: string };
export type InstallCommand = (args: string[], options?: { input?: string; timeout?: number }) => Promise<CommandResult>;
const docker: InstallCommand = (args, options = {}) => new Promise((resolve, reject) => {
  let stdout = '', stderr = '';
  const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: options.timeout || 15_000, killSignal: 'SIGKILL' });
  child.stdout.on('data', chunk => { stdout = (stdout + String(chunk)).slice(-8_000); });
  child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-8_000); });
  child.once('error', reject);
  child.once('exit', code => resolve({ code, stdout, stderr }));
  child.stdin.on('error', () => {}); child.stdin.end(options.input);
});

export class HarnessInstaller {
  private active = new Map<HarnessId, Promise<HarnessInstallation>>();
  private directory: string;
  constructor(root: string, private command: InstallCommand = docker, private mock = process.env.OPEN_HARNESS_MOCK === '1') { this.directory = join(root, 'harness-installations'); mkdirSync(this.directory, { recursive: true }); }
  status(harness: HarnessId): HarnessInstallation {
    if (!isHarnessId(harness)) throw new Error('Choose a supported harness.');
    try {
      const value = JSON.parse(readFileSync(join(this.directory, `${harness}.json`), 'utf8')) as HarnessInstallation;
      if (value.harness !== harness) throw new Error('Invalid installation record.');
      if (value.state === 'installing' && !this.active.has(harness)) return { ...value, state: 'failed', detail: 'Installation was interrupted. Retry the download.' };
      return value;
    } catch { return { harness, state: 'not-installed', detail: 'The harness will download on this computer when selected.', updatedAt: '' }; }
  }
  private record(harness: HarnessId, state: HarnessInstallation['state'], detail: string) {
    const value = { harness, state, detail, updatedAt: new Date().toISOString() };
    const file = join(this.directory, `${harness}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 }); renameSync(`${file}.tmp`, file);
    return value;
  }
  ensure(harness: HarnessId): Promise<HarnessInstallation> {
    if (!isHarnessId(harness)) return Promise.reject(new Error('Choose a supported harness.'));
    const running = this.active.get(harness); if (running) return running;
    const name = HARNESS_CATALOG.find(item => item.id === harness)!.name;
    this.record(harness, 'installing', `Downloading and preparing ${name} on this computer. This can take several minutes.`);
    const promise = this.install(harness).then(() => this.record(harness, 'ready', `${name} is installed on this computer.`), error => {
      const detail = (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'Docker is not installed on this computer. Install and start Docker, then retry the harness download.' : error instanceof Error ? error.message : 'Download failed. Check Docker and the network, then retry.';
      this.record(harness, 'failed', detail); throw new Error(detail);
    }).finally(() => this.active.delete(harness));
    this.active.set(harness, promise); return promise;
  }
  private async install(harness: HarnessId) {
    if (this.mock) return;
    const image = harness === 'hermes' ? HERMES_IMAGE : cliHarnessImage(harness);
    const format = harness === 'hermes' ? `{{index .Config.Labels "${RUNTIME_LABEL}"}}` : '{{.Id}}';
    const inspect = await this.command(['image', 'inspect', '-f', format, image]);
    if (inspect.code === 0 && (harness !== 'hermes' || inspect.stdout.trim() === String(RUNTIME_CONTRACT))) return;
    const daemon = await this.command(['version', '--format', '{{.Server.Version}}']);
    if (daemon.code !== 0) throw new Error('Start Docker on this computer, then retry the harness download.');
    const built = harness === 'hermes'
      ? await this.command(['build', '-f', join(import.meta.dirname, 'hermes', 'Dockerfile'), '-t', image, join(import.meta.dirname, '..')], { timeout: 45 * 60_000 })
      : await this.command(['build', '-t', image, '-'], { input: cliHarnessDockerfile(harness), timeout: 45 * 60_000 });
    if (built.code !== 0) throw new Error(`Could not download and prepare ${HARNESS_CATALOG.find(item => item.id === harness)!.name}. Check this computer’s Docker service, network connection, and disk space, then retry.`);
  }
}
