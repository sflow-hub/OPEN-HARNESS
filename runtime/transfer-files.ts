import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { ComputerConfig } from '../lib/agent-profile';
import { atomicWorkspaceWrite, readWorkspaceFile, safeWorkspacePath } from './path-safety';
import { desktopResourcePaths, migrateBrowser, runningDesktopContainer, stopAgentComputer } from './computer-runtime';
import { runningAgentContainer } from './hermes';
import { listInside, mkdirInside, readInside, renameIntoInside, SafeFsError, statInside, unlinkInside } from './safe-fs';
import { assertSandboxedComputer } from './computer-validation';

type TransferFile = { path: string; data: string; checksum: string };
export type TransferBundle = { files: TransferFile[]; checksum: string; browser?: { version: 1; files: TransferFile[]; checksum: string } };
export const AGENT_TRANSFER_CLEAR_LIMIT = 80_000_000;
export const AGENT_TRANSFER_WIRE_LIMIT = 112 * 1024 * 1024;
const browserBytes = 50_000_000, maxEntries = 10000, legacyPrefix = 'private/.config/chromium/';
const volatileBrowser = new Set(['SingletonLock','SingletonSocket','SingletonCookie','DevToolsActivePort','Cache','Code Cache','GPUCache','DawnCache','GrShaderCache','ShaderCache','GraphiteDawnCache','BrowserMetrics','Crashpad','Crash Reports']);
const memoryFiles = ['profile/MEMORY.md', 'profile/USER.md', 'profile/memories/MEMORY.md', 'profile/memories/USER.md'];
const allowedRoots = ['private', ...memoryFiles, 'profile/skills'];
function digest(data: Buffer | string) { return createHash('sha256').update(data).digest('hex'); }
function manifest(files: TransferFile[]) { return [...files].sort((a,b) => a.path.localeCompare(b.path)).map(file => `${file.path}:${file.checksum}`).join('\n'); }
function bundleDigest(bundle: Pick<TransferBundle, 'files' | 'browser'>) { return digest(manifest(bundle.files) + (bundle.browser ? `\n@desktop-browser-v1:${bundle.browser.checksum}` : '')); }
function exportFiles(stateRoot: string, agentId: string, omitLegacy = false): TransferBundle {
  const agentRoot = safeWorkspacePath(stateRoot, `agents/${agentId}`), files: TransferBundle['files'] = []; let total = 0, entries = 0;
  const visit = (rel: string, depth: number) => {
    if (omitLegacy && rel === 'private/.config/chromium') return;
    try {
      const stat = statInside(agentRoot, rel); if (!stat || stat.isSymbolicLink) return;
      if (++entries > maxEntries) throw new Error('Managed agent data has too many entries to transfer.');
      if (stat.isDirectory) {
        if (depth > 32) throw new Error('Managed agent data exceeds the transfer depth limit of 32.');
        const children = listInside(agentRoot, rel, { max: maxEntries + 1 });
        if (children.length > maxEntries) throw new Error('Managed agent directory exceeds the transfer limit of 10000 entries.');
        for (const child of children) visit(`${rel}/${child.name}`, depth + 1);
        return;
      }
      if (!stat.isFile) return;
      safeWorkspacePath(stateRoot, `agents/${agentId}/${rel}`);
      const data = readInside(agentRoot, rel, { maxBytes: 20_000_000 - total }) as Buffer; total += data.length;
      files.push({ path: rel, data: data.toString('base64'), checksum: digest(data) });
    } catch (error) {
      if (error instanceof SafeFsError) {
        if (['not-found', 'not-regular'].includes(error.code)) return;
        if (error.code === 'symlink') error.message = 'Workspace paths cannot contain symbolic links.';
        if (error.code === 'too-large') throw new Error('Managed agent data exceeds the 20 MB transfer limit. Move large project files through an explicitly shared folder.');
      }
      throw error;
    }
  };
  for (const path of allowedRoots) visit(path, 0);
  files.sort((a,b) => a.path.localeCompare(b.path)); return { files, checksum: digest(manifest(files)) };
}
export function exportAgentFiles(stateRoot: string, agentId: string): TransferBundle { return exportFiles(stateRoot, agentId); }
function validateBundle(stateRoot: string, agentId: string, bundle: TransferBundle) {
  if (!bundle || !Array.isArray(bundle.files) || bundle.files.length > maxEntries || typeof bundle.checksum !== 'string') throw new Error('Invalid transfer bundle.');
  safeWorkspacePath(stateRoot, `agents/${agentId}`); let total = 0;
  const seen = new Set<string>();
  // Validate the entire bundle before replacing any destination files. In
  // particular, a bad final checksum must not leave a partly imported profile.
  const files = bundle.files.map(file => {
    if (!file || typeof file.path !== 'string' || file.path.length > 1024 || typeof file.data !== 'string' || typeof file.checksum !== 'string') throw new Error('Invalid transfer file.');
    const clean = file.path.replaceAll('\\', '/');
    if (!(clean.startsWith('private/') || memoryFiles.includes(clean) || clean.startsWith('profile/skills/'))) throw new Error('Transfer contains an invalid managed path.');
    const name = `agents/${agentId}/${clean}`, target = safeWorkspacePath(stateRoot, name);
    const key = process.platform === 'win32' ? target.toLowerCase() : target;
    if (seen.has(key)) throw new Error('Transfer contains duplicate managed paths.');
    seen.add(key);
    const data = Buffer.from(file.data, 'base64'); total += data.length;
    if (total > 100_000_000 || digest(data) !== file.checksum) throw new Error('Transfer checksum validation failed.');
    return { name, target, data };
  });
  let browser: Array<{ path: string; data: Buffer }> | undefined;
  if (bundle.browser) {
    if (bundle.browser.version !== 1 || !Array.isArray(bundle.browser.files) || bundle.browser.files.length + files.length > maxEntries || typeof bundle.browser.checksum !== 'string' || total > browserBytes) throw new Error('Invalid browser transfer bundle.');
    const names = new Set<string>();
    browser = bundle.browser.files.map(file => {
      if (!file || typeof file.path !== 'string' || file.path.length > 1024 || typeof file.data !== 'string' || typeof file.checksum !== 'string') throw new Error('Invalid browser transfer file.');
      const target = safeWorkspacePath(stateRoot, `browser-transfer-validation/${file.path}`), key = process.platform === 'win32' ? target.toLowerCase() : target;
      if (names.has(key) || file.path.includes('\\') || file.path.split('/').some(part => volatileBrowser.has(part))) throw new Error('Browser transfer contains duplicate or transient paths.'); names.add(key);
      const data = Buffer.from(file.data, 'base64'); total += data.length;
      if (total > browserBytes || digest(data) !== file.checksum) throw new Error('Browser transfer checksum or size validation failed.');
      return { path: file.path, data };
    });
    if (digest(manifest(bundle.browser.files)) !== bundle.browser.checksum) throw new Error('Browser transfer checksum validation failed.');
  }
  const checksum = bundleDigest(bundle);
  if (checksum !== bundle.checksum) throw new Error('Transfer bundle checksum validation failed.');
  return { files, browser, checksum };
}
function writeManagedFiles(stateRoot: string, files: ReturnType<typeof validateBundle>['files']) {
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(stateRoot, '.transfer-')); let committed = 0;
  try {
    for (const [index, file] of files.entries()) writeFileSync(join(staging, String(index)), file.data, { mode: 0o600, flag: 'wx' });
    for (const [index, file] of files.entries()) {
      const parts = file.name.split('/'); let parent = '';
      for (const part of parts.slice(0, -1)) {
        parent = parent ? `${parent}/${part}` : part;
        let stat = statInside(stateRoot, parent);
        if (!stat) {
          try { mkdirInside(stateRoot, parent); } catch (error) { if (!(error instanceof SafeFsError) || error.code !== 'conflict') throw error; }
          stat = statInside(stateRoot, parent);
        }
        if (stat?.isSymbolicLink) throw new SafeFsError('symlink', 'Transfer target contains a symbolic link.');
        if (!stat?.isDirectory) throw new SafeFsError('invalid-path', 'Transfer target contains a non-directory.');
      }
      const leaf = statInside(stateRoot, file.name);
      if (leaf?.isSymbolicLink) throw new SafeFsError('symlink', 'Transfer target contains a symbolic link.');
      if (leaf && !leaf.isFile) throw new SafeFsError('not-regular', 'Transfer target contains a non-regular file.');
      renameIntoInside(staging, String(index), stateRoot, file.name); committed++;
    }
  } catch (error) {
    if (error instanceof Error) error.message += ` (${committed} of ${files.length} files committed)`;
    throw error;
  } finally { rmSync(staging, { recursive: true, force: true }); }
}
// The destination files an import replaces, read before anything is written, so a failed
// write or a failed readiness check can put the destination back as it was.
type ManagedSnapshot = Array<ReturnType<typeof validateBundle>['files'][number] & { prior: Buffer | null }>;
const snapshotBytes = 100_000_000;
function snapshotManagedFiles(stateRoot: string, files: ReturnType<typeof validateBundle>['files']): ManagedSnapshot {
  let total = 0;
  return files.map(file => {
    try {
      const prior = readInside(stateRoot, file.name, { maxBytes: snapshotBytes - total }) as Buffer; total += prior.length;
      return { ...file, prior };
    } catch (error) {
      if (error instanceof SafeFsError && error.code === 'not-found') return { ...file, prior: null };
      if (error instanceof SafeFsError && error.code === 'too-large') throw new Error('The destination files this transfer would replace exceed 100 MB, so they could not be kept for rollback. Nothing was changed.');
      throw error;
    }
  });
}
// Best effort: each file is restored independently and failures are returned, not thrown,
// so one stuck file does not stop the rest from being put back.
function restoreManagedFiles(stateRoot: string, snapshot: ManagedSnapshot) {
  const failures: string[] = [];
  for (const file of snapshot) {
    try {
      if (file.prior) writeManagedFiles(stateRoot, [{ name: file.name, target: file.target, data: Buffer.from(file.prior) }]);
      else unlinkInside(stateRoot, file.name);
    } catch (error) { if (!(error instanceof SafeFsError && error.code === 'not-found')) failures.push(file.name); }
  }
  return failures;
}
function rollbackFailed(error: unknown, failures: string[]) {
  if (failures.length && error instanceof Error) error.message += ` Some destination data could not be restored (${failures.slice(0, 5).join(', ')}${failures.length > 5 ? ', ...' : ''}).`;
}
export function importAgentFiles(stateRoot: string, agentId: string, bundle: TransferBundle) {
  if (bundle?.browser) throw new Error('This transfer contains a private browser. Import it through the stopped computer transfer API.');
  const { files, checksum } = validateBundle(stateRoot, agentId, bundle); writeManagedFiles(stateRoot, files);
  return { checksum, files: bundle.files.length };
}

function transferComputer(computer: ComputerConfig): ComputerConfig {
  assertSandboxedComputer(computer);
  if (computer.browserSessionTeamId) throw new Error('Leave shared browser access before moving this agent. Team browser accounts are never copied into individual transfers.');
  // A disabled desktop can still have saved sessions from when it was enabled.
  return { ...computer, desktop: 'virtual' };
}
async function stopped(stateRoot: string, agentId: string, computer: ComputerConfig) {
  await stopAgentComputer(agentId, stateRoot, computer);
  if (process.env.OPEN_HARNESS_MOCK !== '1' && (await runningAgentContainer(agentId, stateRoot) || await runningDesktopContainer(agentId, stateRoot, computer))) throw new Error('The agent computer must be confirmed stopped before its browser can move.');
}
export async function exportAgentTransfer(stateRoot: string, agentId: string, computer: ComputerConfig): Promise<TransferBundle> {
  const target = transferComputer(computer); await stopped(stateRoot, agentId, target);
  const bundle = exportFiles(stateRoot, agentId, true), paths = desktopResourcePaths(agentId, stateRoot, target);
  const legacy = safeWorkspacePath(stateRoot, `agents/${agentId}/private/.config/chromium`), source = existsSync(paths.browser) ? paths.browser : existsSync(legacy) ? legacy : null;
  if (!source) return bundle;
  if (!lstatSync(source).isDirectory()) throw new Error('The saved browser profile is not a directory.');
  const files: TransferFile[] = []; let total = bundle.files.reduce((sum, file) => sum + Buffer.byteLength(file.data, 'base64'), 0);
  const visit = (path: string, depth: number) => {
    if (depth > 30) throw new Error('The saved browser contains too many nested directories.');
    const name = relative(source, path).replaceAll('\\', '/'); if (name.split('/').some(part => volatileBrowser.has(part))) return;
    safeWorkspacePath(stateRoot, relative(stateRoot, path)); const stat = lstatSync(path);
    if (stat.isDirectory()) { for (const entry of readdirSync(path)) visit(join(path, entry), depth + 1); return; }
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('The saved browser contains a link or special file. It has not been transferred.');
    if (stat.size + total > browserBytes || files.length + bundle.files.length >= maxEntries || name.length > 1024) throw new Error('Managed files and saved browser data exceed the 50 MB transfer limit. Source data was preserved.');
    const data = readWorkspaceFile(path), after = lstatSync(path); if (data.length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('The saved browser changed during transfer. Confirm it has stopped.');
    total += data.length; files.push({ path: name, data: data.toString('base64'), checksum: digest(data) });
  };
  visit(source, 0); files.sort((a,b) => a.path.localeCompare(b.path)); bundle.browser = { version: 1, files, checksum: digest(manifest(files)) }; bundle.checksum = bundleDigest(bundle);
  if (Buffer.byteLength(JSON.stringify(bundle)) > AGENT_TRANSFER_CLEAR_LIMIT) throw new Error('The saved browser transfer is too large. Source data was preserved.');
  return bundle;
}
// `ready` checks the destination once the data is in place (for example, that desktop control
// works). If it fails, the agent computer is stopped and every replaced file and the browser
// profile are restored, so a failed transfer leaves the destination as it was.
export async function importAgentTransfer(stateRoot: string, agentId: string, bundle: TransferBundle, computer: ComputerConfig, ready?: () => Promise<void>) {
  const target = transferComputer(computer), validated = validateBundle(stateRoot, agentId, bundle);
  let browser = validated.browser;
  if (!browser) {
    const legacy = bundle.files.filter(file => file.path.replaceAll('\\', '/').startsWith(legacyPrefix));
    if (legacy.length) browser = legacy.filter(file => !file.path.replaceAll('\\', '/').split('/').some(part => volatileBrowser.has(part))).map(file => ({ path: file.path.replaceAll('\\', '/').slice(legacyPrefix.length), data: Buffer.from(file.data, 'base64') }));
  }
  await stopped(stateRoot, agentId, target);
  const managed = browser ? validated.files.filter(file => !relative(safeWorkspacePath(stateRoot, `agents/${agentId}`), file.target).replaceAll('\\', '/').startsWith(legacyPrefix)) : validated.files;
  const snapshot = snapshotManagedFiles(stateRoot, managed);
  let checking = false;
  // After a failed readiness check the computer may be running on the imported data; it must
  // be confirmed stopped before anything under it is put back.
  const stopForRollback = async (error: unknown) => {
    if (!checking) return;
    try { await stopped(stateRoot, agentId, target); }
    catch { if (error instanceof Error) error.message += ' The destination computer could not be confirmed stopped, so the imported data was left in place.'; throw error; }
  };
  if (!browser) {
    try { writeManagedFiles(stateRoot, managed); checking = true; await ready?.(); }
    catch (error) { await stopForRollback(error); rollbackFailed(error, restoreManagedFiles(stateRoot, snapshot)); throw error; }
    return { checksum: validated.checksum, files: bundle.files.length };
  }
  const paths = desktopResourcePaths(agentId, stateRoot, target), temporary = safeWorkspacePath(stateRoot, `computers/${paths.key}/transfer-${randomUUID()}`), backup = safeWorkspacePath(stateRoot, `computers/${paths.key}/before-transfer-${randomUUID()}`);
  if (existsSync(paths.migration) || existsSync(safeWorkspacePath(stateRoot, `agents/${agentId}/private/.config/chromium`))) await migrateBrowser(agentId, stateRoot, target);
  const oldMigration = existsSync(paths.migration) ? readWorkspaceFile(paths.migration) : null;
  let replaced = false, preserved = false;
  try {
    mkdirSync(temporary, { recursive: true, mode: 0o700 });
    for (const file of browser) { const path = safeWorkspacePath(temporary, file.path); mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, file.data, { mode: 0o600, flag: 'wx' }); }
    writeManagedFiles(stateRoot, managed);
    safeWorkspacePath(stateRoot, relative(stateRoot, paths.browser)); mkdirSync(dirname(paths.browser), { recursive: true, mode: 0o700 });
    // A crash between directory renames must fail closed instead of migrating a stale legacy browser.
    atomicWorkspaceWrite(paths.migration, JSON.stringify({ version: 0, resourceKey: paths.key, source: 'agent-transfer-incomplete', backup: existsSync(paths.browser) ? relative(stateRoot, backup) : null, staged: relative(stateRoot, temporary), previousMigration: oldMigration ? JSON.parse(oldMigration.toString('utf8')) : null }));
    if (existsSync(paths.browser)) { if (!lstatSync(paths.browser).isDirectory()) throw new Error('The destination browser profile is not a directory.'); renameSync(paths.browser, backup); preserved = true; }
    renameSync(temporary, paths.browser); replaced = true;
    atomicWorkspaceWrite(paths.migration, JSON.stringify({ version: 2, resourceKey: paths.key, source: 'agent-transfer', archive: oldMigration ? JSON.parse(oldMigration.toString('utf8')).archive || null : null, backup: preserved ? relative(stateRoot, backup) : null, migratedAt: new Date().toISOString() }));
    checking = true; await ready?.();
  } catch (error) {
    await stopForRollback(error);
    const failures: string[] = [];
    try {
      if (replaced) rmSync(paths.browser, { recursive: true, force: true });
      if (preserved) renameSync(backup, paths.browser);
    } catch { failures.push('browser profile'); }
    try { if (oldMigration) atomicWorkspaceWrite(paths.migration, oldMigration); else rmSync(paths.migration, { force: true }); } catch { failures.push('browser migration record'); }
    rollbackFailed(error, [...failures, ...restoreManagedFiles(stateRoot, snapshot)]);
    throw error;
  } finally { rmSync(temporary, { recursive: true, force: true }); }
  return { checksum: validated.checksum, files: bundle.files.length, browserFiles: browser.length };
}
