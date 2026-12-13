import { execFile } from 'node:child_process';
import path from 'node:path';
import fsp from 'node:fs/promises';
import type { GitFile, GitStatus } from '@mingle/contracts';
import { SECRET_PATHSPEC_EXCLUDES, isDeniedName, resolveInside } from './paths.ts';
import { gitNullPath } from './git-null-path.ts';
import { HttpError } from './util.ts';

export interface GitResult { stdout: string; stderr: string; code: number }

export class GitError extends Error {
  constructor(message: string, readonly stderr: string, readonly code: number) {
    super(message);
    this.name = 'GitError';
  }
}

const MAX_BUFFER = 16 * 1024 * 1024;

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_')) continue; // never inherit GIT_DIR / GIT_INDEX_FILE etc. from the launching shell
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_PAGER = 'cat';
  env.LC_ALL = 'C';
  return env;
}

export interface GitOptions { timeoutMs?: number; allowFailure?: boolean; maxBuffer?: number; extraConfig?: string[]; stdin?: string | Buffer }

/** Runs git with an argv array (never through a shell) and repository-config command execution hooks disabled. */
export function git(cwd: string, args: string[], options: GitOptions = {}): Promise<GitResult> {
  const base = ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${gitNullPath()}`, ...(options.extraConfig ?? []).flatMap((c) => ['-c', c])];
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...base, ...args], { cwd, env: gitEnv(), timeout: options.timeoutMs ?? 20_000, maxBuffer: options.maxBuffer ?? MAX_BUFFER, encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => {
      if (!error) return resolve({ stdout, stderr, code: 0 });
      const code = typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((error as unknown as { code: number }).code) : -1;
      if (options.allowFailure && code >= 0) return resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code });
      const detail = String(stderr || error.message).trim().split('\n').slice(0, 4).join(' ');
      reject(new GitError(`git ${args[0] ?? ''} failed: ${detail}`, String(stderr ?? ''), code));
    });
    if (options.stdin !== undefined) child.stdin?.end(options.stdin);
  });
}

export interface RepoInfo { isRepo: boolean; topLevel: string | null; prefix: string; hasHead: boolean; head: string | null; branch: string | null }

export async function repoInfo(cwd: string): Promise<RepoInfo> {
  const inside = await git(cwd, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true }).catch(() => null);
  if (!inside || inside.code !== 0 || inside.stdout.trim() !== 'true') return { isRepo: false, topLevel: null, prefix: '', hasHead: false, head: null, branch: null };
  const [top, prefix, head, branch] = await Promise.all([
    git(cwd, ['rev-parse', '--show-toplevel']),
    git(cwd, ['rev-parse', '--show-prefix']),
    git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFailure: true }),
    git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFailure: true }),
  ]);
  const hasHead = head.code === 0;
  return {
    isRepo: true,
    topLevel: top.stdout.trim(),
    prefix: prefix.stdout.trim().replace(/\/$/, ''),
    hasHead,
    head: hasHead ? head.stdout.trim() : null,
    branch: branch.code === 0 ? branch.stdout.trim() : hasHead ? 'HEAD (detached)' : null,
  };
}

const IDENTITY_FREE: string[] = ['commit.gpgsign=false', 'tag.gpgsign=false'];

/** Creates an isolated worktree on a new branch below `worktreePath` and returns the commit the new branch starts from. */
export async function addWorktree(repoCwd: string, worktreePath: string, branch: string): Promise<string> {
  const exists = await git(repoCwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFailure: true });
  if (exists.code === 0) throw new HttpError(409, `Branch ${branch} already exists`);
  await fsp.mkdir(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
  await git(repoCwd, ['worktree', 'add', '-b', branch, '--', worktreePath, 'HEAD'], { timeoutMs: 60_000, extraConfig: IDENTITY_FREE });
  return (await git(repoCwd, ['rev-parse', '--verify', `refs/heads/${branch}`])).stdout.trim();
}

export interface WorktreeRemoval {
  /** Commit the branch was created from. The branch is deleted only while it still points here. */
  baseRevision: string;
  /** Directories outside this root are never deleted. */
  allowedRoot: string;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Resolves symlinks for an existing path so that containment is checked against the real location. */
async function assertInsideRoot(root: string, target: string): Promise<void> {
  const realRoot = await fsp.realpath(root).catch(() => root);
  const realTarget = await fsp.realpath(target).catch(() => target);
  if (!isInside(path.resolve(root), path.resolve(target)) || !isInside(realRoot, realTarget)) {
    throw new Error(`Refusing to remove ${target}: it is outside ${root}`);
  }
}

/**
 * Removes a worktree that Mingle created and then its branch. The directory is deleted only below `allowedRoot`.
 * The branch is removed with a compare-and-delete against `baseRevision`, so a branch that gained user commits survives.
 */
export async function removeWorktreeAndBranch(repoCwd: string, worktreePath: string, branch: string, removal: WorktreeRemoval): Promise<void> {
  const root = path.resolve(removal.allowedRoot);
  const target = path.resolve(worktreePath);
  const ref = `refs/heads/${branch}`;
  if (!isInside(root, target)) throw new Error(`Refusing to remove ${worktreePath}: it is outside ${root}`);
  const format = await git(repoCwd, ['check-ref-format', ref], { allowFailure: true });
  if (format.code !== 0) throw new Error(`Refusing to delete invalid branch name ${branch}`);

  const exists = async () => (await fsp.lstat(target).catch(() => null)) !== null;
  if (await exists()) await assertInsideRoot(root, target);
  await git(repoCwd, ['worktree', 'remove', '--force', '--', target], { allowFailure: true, timeoutMs: 60_000 });
  if (await exists()) {
    await assertInsideRoot(root, target);
    await fsp.rm(target, { recursive: true, force: true });
  }
  await git(repoCwd, ['worktree', 'prune']);
  const deleted = await git(repoCwd, ['update-ref', '-d', ref, removal.baseRevision], { allowFailure: true });
  if (deleted.code !== 0) {
    // Expected when the branch moved on (user commits): keep it. Any other failure while it still sits at the base is real.
    const current = await git(repoCwd, ['rev-parse', '--verify', '-q', ref], { allowFailure: true });
    if (current.code === 0 && current.stdout.trim() === removal.baseRevision) {
      throw new GitError(`git update-ref failed while deleting ${branch}`, deleted.stderr, deleted.code);
    }
  }
}

/** Git command boundary used by project initialization so callers never invoke a shell. */
export async function initializeRepository(cwd: string, identity: string[] = []): Promise<{ notices: string[] }> {
  await git(cwd, ['init', '-b', 'main']);
  const ignorePath = path.join(cwd, '.gitignore');
  const ignoreStat = await fsp.lstat(ignorePath).catch(() => null);
  if (!ignoreStat) await fsp.writeFile(ignorePath, 'node_modules/\n.env\n.env.*\n!.env.example\n!.env.sample\n!.env.template\ndist/\nbuild/\n.DS_Store\n', { flag: 'wx', mode: 0o600 });
  else if (!ignoreStat.isFile()) throw new HttpError(400, 'The existing .gitignore must be a regular file.');

  const notices: string[] = [];
  const ignore = await fsp.readFile(ignorePath, 'utf8').catch(() => '');
  const extraIgnore: string[] = [];
  const excluded: string[] = [];
  const status = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const paths = status.stdout.split('\0').filter(Boolean).map((row) => row.length >= 4 ? row.slice(3) : '').filter(Boolean);
  for (const rel of paths) {
    const parts = rel.split(/[\\/]/);
    const secret = parts.some((part, index) => isDeniedName(part) && !(index === parts.length - 1 && /\.pub$/i.test(part)));
    if (secret) excluded.push(rel);
    if (parts.some((part) => part === '.git')) continue;
    let stat;
    try { stat = await fsp.lstat(path.join(cwd, rel)); } catch { continue; }
    if (stat.isDirectory() || stat.isSymbolicLink()) continue;
    if (stat.size > 50 * 1024 * 1024) { excluded.push(rel); notices.push(`Skipped ${rel} because it is larger than 50 MB.`); continue; }
    const basename = path.basename(rel);
    // Templates such as .env.example are meant to be committed.
    const template = /^\.env\.(?:example|sample|template|dist)$/i.test(basename) || /\.pub$/i.test(basename);
    if (secret && !template && !isIgnored(ignore, rel)) {
      const pattern = rel.startsWith('.env') ? '.env*' : path.basename(rel);
      if (!extraIgnore.includes(pattern)) extraIgnore.push(pattern);
      notices.push(`Added ${rel} to .gitignore because it looks like a secret or private key.`);
    }
  }
  if (extraIgnore.length) await fsp.appendFile(ignorePath, `${ignore && !ignore.endsWith('\n') ? '\n' : ''}${extraIgnore.join('\n')}\n`);
  // Re-read after updating .gitignore and stage only explicitly approved files. Negations cannot re-include secrets.
  const visible = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).stdout.split('\0').filter(Boolean);
  const blocked = new Set(excluded);
  const inspected = new Set(paths);
  const safe = visible.filter(rel => inspected.has(rel) && !blocked.has(rel));
  if (safe.length) await git(cwd, ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], { stdin: safe.join('\0') + '\0' });
  const cached = await git(cwd, ['diff', '--cached', '--name-only', '-z']);
  const candidates = cached.stdout.split('\0').filter(Boolean);
  for (const rel of candidates) {
    try { if ((await fsp.lstat(path.join(cwd, rel))).size > 50 * 1024 * 1024) await git(cwd, ['reset', '-q', '--', rel]); } catch { /* deleted entries need no size check */ }
  }
  // --allow-empty: an empty folder still gets a first commit, so sessions can branch from it.
  await git(cwd, [...identity, 'commit', '--allow-empty', '-m', 'Initial commit'], { timeoutMs: 60_000, extraConfig: ['commit.gpgsign=false'] });
  return { notices };
}

function isIgnored(ignore: string, rel: string): boolean {
  const base = path.basename(rel);
  return ignore.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).some((pattern) => {
    const plain = pattern.replace(/^\//, '').replace(/\/$/, '');
    if (pattern.endsWith('/')) return rel.split(/[\\/]/).includes(plain);
    if (plain.endsWith('*')) return rel.startsWith(plain.slice(0, -1)) || base.startsWith(plain.slice(0, -1));
    return pattern.includes('/') ? rel === plain || rel.startsWith(`${plain}/`) : base === plain;
  });
}

export function parsePorcelain(output: string): GitFile[] {
  const files: GitFile[] = [];
  const records = output.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.length < 4) continue;
    const x = record[0]!;
    const y = record[1]!;
    const file = record.slice(3);
    if (x === 'R' || x === 'C') i++; // rename/copy records are followed by the original path
    let status: string;
    if (x === '?' && y === '?') status = '??';
    else if (x === '!' && y === '!') continue;
    else if (x !== ' ' && y !== ' ') status = x === y ? x : `${x}${y}`;
    else status = (x !== ' ' ? x : y);
    files.push({ path: file, status });
  }
  return files;
}

const MAX_DIFF_BYTES = 1_000_000;
const MAX_UNTRACKED_DIFFS = 20;
const MAX_UNTRACKED_BYTES = 100_000;

/** Read-only status and combined staged+unstaged diff, scoped to `cwd` (a project directory or a session worktree). */
export async function gitStatus(cwd: string): Promise<GitStatus> {
  const info = await repoInfo(cwd);
  if (!info.isRepo) return { branch: '', files: [], diff: '', isRepo: false };
  const status = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.']);
  const files = parsePorcelain(status.stdout);
  const diffArgs = ['--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short'];
  const scope = ['--', '.', ...SECRET_PATHSPEC_EXCLUDES];
  let diff: string;
  if (info.hasHead) diff = (await git(cwd, ['diff', 'HEAD', ...diffArgs, ...scope], { allowFailure: true })).stdout;
  else diff = (await git(cwd, ['diff', '--cached', ...diffArgs, ...scope], { allowFailure: true })).stdout;
  let untrackedShown = 0;
  for (const file of files) {
    if (file.status !== '??') continue;
    if (untrackedShown >= MAX_UNTRACKED_DIFFS) break;
    if (file.path.split('/').some(isDeniedName)) continue;
    try {
      const target = await resolveInside(cwd, relativeToCwd(info, file.path));
      const stat = await fsp.stat(target.real);
      if (!stat.isFile() || stat.size > MAX_UNTRACKED_BYTES) continue;
      const result = await git(cwd, ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--', gitNullPath(), target.rel], { allowFailure: true });
      if (result.code === 1) {
        diff += (diff && !diff.endsWith('\n') ? '\n' : '') + result.stdout;
        untrackedShown++;
      }
    } catch {
      // Unreadable or escaping untracked paths are simply left out of the diff text.
    }
  }
  if (Buffer.byteLength(diff) > MAX_DIFF_BYTES) diff = `${diff.slice(0, MAX_DIFF_BYTES)}\n… diff truncated at ${MAX_DIFF_BYTES} bytes\n`;
  return { branch: info.branch ?? '', files, diff, isRepo: true };
}

// `git status` reports paths relative to the repository root; convert to paths relative to cwd for scoped lookups.
function relativeToCwd(info: RepoInfo, repoRelative: string): string {
  if (!info.prefix) return repoRelative;
  return path.posix.relative(info.prefix, repoRelative);
}
