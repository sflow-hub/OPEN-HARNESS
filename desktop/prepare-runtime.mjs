import { chmod, copyFile, mkdir, rename } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { basename, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const { status, stdout } = spawnSync('rustc', ['-vV'], { encoding: 'utf8' });
const host = stdout?.split('\n').find(line => line.startsWith('host: '))?.slice(6).trim();
if (status !== 0 || !host) throw new Error('Install Rust 1.89+ to build the desktop runtime.');
const target = process.env.TAURI_ENV_TARGET_TRIPLE || process.env.TAURI_TARGET || process.argv[2] || process.env.CARGO_BUILD_TARGET || host;
if (!/^(aarch64|x86_64)-(apple-darwin|unknown-linux-(gnu|musl))$/.test(target)) throw new Error(`Open Harness desktop requires a Linux or macOS target. Received ${target}.`);
const args = ['build', '--locked', '-p', 'open-harness', '--bin', 'open-harness', '--message-format=json-render-diagnostics'];
if (process.env.OPEN_HARNESS_DESKTOP_RELEASE === '1') args.push('--release');
if (target !== host || process.env.CARGO_BUILD_TARGET) args.push('--target', target);
const built = spawnSync('cargo', args, { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','inherit'], maxBuffer: 32 * 1024 * 1024 });
if (built.error) throw built.error;
if (built.status !== 0) throw new Error(`Cargo build failed with status ${built.status}.`);

// The artifact message reflects the actual profile, target and Cargo target-directory overrides.
const product = built.stdout.trim().split('\n').map(line => JSON.parse(line))
  .find(message => message.reason === 'compiler-artifact' && message.target.name === 'open-harness' && message.executable);
if (!product) throw new Error('Cargo did not emit the open-harness executable.');
const directory = join(root, 'src-tauri', 'binaries');
await mkdir(directory, { recursive: true });
const destination = join(directory, `open-harness-${target}`);
const staging = `${destination}.${process.pid}.new`;
await copyFile(product.executable, staging);
await chmod(staging, 0o755);
await rename(staging, destination);
console.log(`Staged ${basename(destination)}`);
