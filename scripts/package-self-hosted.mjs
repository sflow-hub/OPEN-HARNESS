import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, renameSync, lstatSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '..');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const name = `open-harness-${version}`;
const output = resolve(process.argv[2] || join(root, 'release-assets'));
mkdirSync(output, { recursive: true });
const workspace = mkdtempSync(join(tmpdir(), 'open-harness-package-'));
const pending = mkdtempSync(join(output, '.pack-'));
const archive = `open-harness-self-hosted-${version}.tar.gz`;

// Stage the self-hosted product from this checkout. Local state, toolchain outputs,
// Git history and desktop sidecars are outside these source directories.
const files = [
  'LICENSE', 'README.md', 'SECURITY.md', 'docs/SELF_HOSTING.md', 'runtime/VERIFICATION.md', '.env.example',
  '.dockerignore', 'compose.yaml', 'Dockerfile.coordinator', 'Cargo.toml', 'Cargo.lock', 'Open Harness.command', 'Open Harness.desktop',
  'runtime/native/Cargo.toml', 'runtime/native/src', 'runtime/native/tests',
  'runtime/rust-runner/Cargo.toml', 'runtime/rust-runner/README.md', 'runtime/rust-runner/src', 'runtime/rust-runner/adapters', 'runtime/rust-runner/tests',
  'runtime/agent-tools/Cargo.toml', 'runtime/agent-tools/Cargo.lock', 'runtime/agent-tools/src', 'runtime/agent-tools/tests',
  'runtime/hermes/Dockerfile.headless', 'runtime/hermes/managed_entry.py', 'runtime/hermes/inspect_runtime.py',
  'runtime/hermes/NOTICE.md', 'runtime/hermes/extension/open_harness_policy.py', 'runtime/hermes/extension/pyproject.toml',
];
try {
  for (const relative of files) {
    const destination = join(workspace, name, relative);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(join(root, relative), destination, { recursive: true, filter: source => {
      if (lstatSync(source).isSymbolicLink()) throw new Error(`Expected a regular source file at ${source}`);
      return !['.DS_Store', '__pycache__', 'target'].includes(basename(source));
    } });
  }
  const mac = process.platform === 'darwin';
  const flags = mac ? ['--no-xattrs', '--no-mac-metadata'] : [];
  const pack = spawnSync(mac ? '/usr/bin/tar' : 'tar', [...flags, '-czf', join(pending, archive), '-C', workspace, name], { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } });
  if (pack.error) throw pack.error;
  if (pack.status !== 0) throw new Error('Could not create the self-hosted source archive.');
  renameSync(join(pending, archive), join(output, archive));
} finally {
  rmSync(workspace, { recursive: true, force: true });
  rmSync(pending, { recursive: true, force: true });
}
console.log(archive);
