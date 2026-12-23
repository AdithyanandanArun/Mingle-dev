import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, chmod, lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createGunzip, createInflateRaw } from 'node:zlib';
import type { AntigravityInstallState } from '@mingle/contracts';
import { findAntigravityCli } from './providers/antigravity/runtime.ts';
import { errorMessage, redactSecrets, truncate } from './util.ts';

// Google's official agy CLI release, pinned locally rather than executing an install script. Unlike the older standalone
// ACP runtime (last pinned at 1.4.1), it advertises the full model catalog, steering, native compaction and quota.
// Archive digests are recorded from the GitHub release; they are Mingle pins, not Google signatures.
export const ANTIGRAVITY_MANAGED_VERSION = '1.6.3';
const VERSION = ANTIGRAVITY_MANAGED_VERSION;
const RELEASES: Record<string, { archive: string; sha256: string }> = {
  'linux-x64': { archive: 'agy_cli_linux_x64.tar.gz', sha256: '1896de6a1430d1d3d2441dacba76750fa1c525186acb7bdba4fd1a17d727417d' },
  'linux-arm64': { archive: 'agy_cli_linux_arm64.tar.gz', sha256: '5706f8bdf8214035790e93fd4c334a330c139fe1b1812ec56eb41c0d322e6fac' },
  'darwin-arm64': { archive: 'agy_cli_mac_arm64.tar.gz', sha256: 'fd90cfb16d0d9b8a5c30941f87bbcab8abe88435bc020593df910b56254d785e' },
  'darwin-x64': { archive: 'agy_cli_mac_x64.tar.gz', sha256: '15081ec762ded9a3557a212fe5940aed6ebe2324d3f1b3a8c4a1adcb5de00f64' },
  'win32-x64': { archive: 'agy_cli_windows_x64.zip', sha256: '787610eb8fa90c3ec56aa55d195431872d2152378c99fdbe8ff2e1e1e103c783' },
  'win32-arm64': { archive: 'agy_cli_windows_arm64.zip', sha256: '73d964511550319859c17a39c010739e93f5702d41f680615c169a6a67a673ee' },
};
const TAR_BLOCK = 512;
const MAX_ARCHIVE_BYTES = 400 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 1536 * 1024 * 1024;
interface InstallJob { running: boolean; error: string | null; controller: AbortController; settled?: Promise<void> }
const jobs = new Map<string, InstallJob>();
/** Reported instead of a pinned runtime version while an installed agy CLI supplies the full model catalog. */
export const ANTIGRAVITY_CLI_VERSION = 'agy CLI';
export interface AntigravityDetection { env?: NodeJS.ProcessEnv; home?: string }

function release() { return RELEASES[`${process.platform}-${process.arch}`]; }
export function antigravityRuntimeDirectory(dataDir: string): string { return join(dataDir, 'providers', 'antigravity', VERSION); }
export function antigravityRuntimeFilename(): string { return process.platform === 'win32' ? 'agy.exe' : 'agy'; }
function managedExecutable(dataDir: string): string { return join(antigravityRuntimeDirectory(dataDir), antigravityRuntimeFilename()); }

async function installed(dataDir: string): Promise<boolean> {
  try {
    const path = managedExecutable(dataDir);
    const info = await lstat(path);
    if (!info.isFile() || !info.size) throw new Error('Runtime is not a nonempty regular file.');
    await access(path, process.platform === 'win32' ? constants.R_OK : constants.X_OK);
    return true;
  }
  catch { return false; }
}

export async function antigravityInstallState(dataDir: string, detection: AntigravityDetection = {}): Promise<AntigravityInstallState> {
  const job = jobs.get(dataDir);
  // The user's own agy CLI is the preferred runtime, so a managed install must not replace or hide it.
  const cli = await findAntigravityCli(detection.env, detection.home);
  if (cli) return { supported: Boolean(release()), version: ANTIGRAVITY_CLI_VERSION,
    state: job?.running ? 'installing' : 'installed', executable: cli.path, error: null };
  const exists = await installed(dataDir);
  return { supported: Boolean(release()), version: VERSION,
    state: job?.running ? 'installing' : exists ? 'installed' : job?.error ? 'error' : 'not-installed',
    executable: exists ? managedExecutable(dataDir) : null,
    error: job?.error ?? (!release() ? 'Automatic installation is unavailable on this platform. Set the path to Google’s agy CLI in Settings.' : null) };
}

async function readAt(file: Awaited<ReturnType<typeof open>>, offset: number, length: number): Promise<Buffer> {
  const data = Buffer.alloc(length);
  let position = 0;
  while (position < length) {
    const { bytesRead } = await file.read(data, position, length - position, offset + position);
    if (!bytesRead) throw new Error('The Antigravity archive is truncated.');
    position += bytesRead;
  }
  return data;
}

/** Passes through the body of a tar holding exactly one regular file with the expected name; anything else is an error. */
function singleTarEntry(expectedName: string): Transform {
  let header: Buffer | null = Buffer.alloc(0);
  let remaining = 0;
  const field = (block: Buffer, start: number, length: number): string => block.toString('latin1', start, start + length).replace(/\0.*$/s, '').trim();
  return new Transform({
    transform(chunk: Buffer, _encoding, next) {
      let data = chunk;
      if (header) {
        header = Buffer.concat([header, data]);
        if (header.length < TAR_BLOCK) { next(); return; }
        const block = header.subarray(0, TAR_BLOCK);
        data = header.subarray(TAR_BLOCK);
        header = null;
        const size = field(block, 124, 12); const checksum = field(block, 148, 8);
        const sum = block.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
        if (!/^[0-7]+$/.test(checksum) || Number.parseInt(checksum, 8) !== sum) { next(new Error('Invalid Antigravity TAR header.')); return; }
        if (field(block, 0, 100) !== expectedName || field(block, 345, 155) || !['0', ''].includes(field(block, 156, 1))) { next(new Error('Unexpected Antigravity runtime entry.')); return; }
        remaining = /^[0-7]+$/.test(size) ? Number.parseInt(size, 8) : 0;
        if (!remaining || remaining > MAX_EXPANDED_BYTES) { next(new Error('Unexpected Antigravity runtime size.')); return; }
      }
      const body = data.subarray(0, remaining);
      remaining -= body.length;
      // Only zero padding may follow the single entry.
      if (data.subarray(body.length).some((byte) => byte !== 0)) { next(new Error('Unexpected Antigravity archive contents.')); return; }
      next(null, body);
    },
    flush(next) { next(header || remaining ? new Error('The Antigravity archive is truncated.') : null); },
  });
}

/** Extracts the one runtime executable to a path Mingle chooses. No archive path becomes a filesystem path. */
export async function unpackAntigravityArchive(archive: string, output: string, signal: AbortSignal): Promise<void> {
  if (archive.endsWith('.zip')) await unpackZip(archive, output, signal);
  else await pipeline(createReadStream(archive), createGunzip(), singleTarEntry('antigravity'), createWriteStream(output, { flags: 'wx', mode: 0o600 }), { signal });
  await chmod(output, 0o755);
}

async function unpackZip(archive: string, output: string, signal: AbortSignal): Promise<void> {
  const file = await open(archive, 'r');
  try {
    const size = (await file.stat()).size;
    const tailLength = Math.min(size, 65557);
    const tail = await readAt(file, size - tailLength, tailLength);
    let end = -1;
    for (let index = tail.length - 22; index >= 0; index--) {
      if (tail.readUInt32LE(index) === 0x06054b50 && index + 22 + tail.readUInt16LE(index + 20) === tail.length) { end = index; break; }
    }
    if (end < 0 || tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6)) throw new Error('Unsupported Antigravity ZIP structure.');
    const count = tail.readUInt16LE(end + 10);
    const centralSize = tail.readUInt32LE(end + 12);
    const centralOffset = tail.readUInt32LE(end + 16);
    if (count !== 1 || tail.readUInt16LE(end + 8) !== count || centralSize > 65536 || centralOffset + centralSize > size - tailLength + end) throw new Error('Unexpected Antigravity ZIP contents.');
    const central = await readAt(file, centralOffset, centralSize);
    const expected = new Set<string>(['antigravity.exe']);
    let offset = 0; let totalExpanded = 0;
    for (let index = 0; index < count; index++) {
      signal.throwIfAborted();
      if (offset + 46 > central.length || central.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid Antigravity ZIP directory.');
      const flags = central.readUInt16LE(offset + 8);
      const method = central.readUInt16LE(offset + 10);
      const checksum = central.readUInt32LE(offset + 16);
      const compressed = central.readUInt32LE(offset + 20);
      const expanded = central.readUInt32LE(offset + 24);
      const nameLength = central.readUInt16LE(offset + 28);
      const extraLength = central.readUInt16LE(offset + 30);
      const commentLength = central.readUInt16LE(offset + 32);
      const localOffset = central.readUInt32LE(offset + 42);
      if (offset + 46 + nameLength + extraLength + commentLength > central.length) throw new Error('Invalid Antigravity ZIP entry.');
      const name = central.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
      offset += 46 + nameLength + extraLength + commentLength;
      totalExpanded += expanded;
      if (!expected.delete(name) || flags & 1 || ![0, 8].includes(method) || !compressed || !expanded || totalExpanded > MAX_EXPANDED_BYTES) throw new Error('Unexpected Antigravity runtime entry.');
      const local = await readAt(file, localOffset, 30);
      if (local.readUInt32LE(0) !== 0x04034b50 || local.readUInt16LE(8) !== method || local.readUInt16LE(6) & 1) throw new Error('Invalid Antigravity ZIP local header.');
      const localNameLength = local.readUInt16LE(26);
      const localName = await readAt(file, localOffset + 30, localNameLength);
      if (localName.toString('utf8') !== name) throw new Error('Antigravity ZIP filenames disagree.');
      const start = localOffset + 30 + localNameLength + local.readUInt16LE(28);
      if (start + compressed > centralOffset) throw new Error('Invalid Antigravity ZIP file range.');
      let bytes = 0; let actualChecksum = 0;
      const verify = new Transform({ transform(chunk: Buffer, _encoding, next) {
        bytes += chunk.length;
        if (bytes > expanded) { next(new Error('Antigravity runtime expanded past its declared limit.')); return; }
        actualChecksum = crc32(chunk, actualChecksum); next(null, chunk);
      } });
      const source = createReadStream(archive, { start, end: start + compressed - 1 });
      const target = createWriteStream(output, { flags: 'wx', mode: 0o600 });
      if (method === 8) await pipeline(source, createInflateRaw(), verify, target, { signal });
      else await pipeline(source, verify, target, { signal });
      if (bytes !== expanded || actualChecksum !== checksum) throw new Error('Antigravity runtime failed ZIP integrity checks.');
    }
    if (expected.size || offset !== central.length) throw new Error('Antigravity archive is incomplete.');
  } finally { await file.close(); }
}

async function downloadAndInstall(dataDir: string, signal: AbortSignal): Promise<string> {
  const selected = release();
  if (!selected) throw new Error('This platform has no managed Antigravity runtime.');
  const parent = join(dataDir, 'providers', 'antigravity');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(parent, '.install-'));
  try {
    const archive = join(temporary, selected.archive);
    const url = `https://github.com/google-antigravity/antigravity-cli/releases/download/${VERSION}/${selected.archive}`;
    const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]) });
    // GitHub serves release assets from its own storage host. The digest below is what establishes the contents.
    const served = new URL(response.url || url);
    if (served.protocol !== 'https:' || !/^(?:github\.com|[a-z0-9-]+\.githubusercontent\.com)$/.test(served.hostname)) throw new Error('The Antigravity download was redirected to an unexpected host.');
    if (!response.ok || !response.body) throw new Error(`Google runtime download failed (${response.status}).`);
    if (Number(response.headers.get('content-length') ?? 0) > MAX_ARCHIVE_BYTES) throw new Error('Google runtime archive exceeds the download limit.');
    let bytes = 0; const hash = createHash('sha256');
    const limit = new Transform({ transform(chunk: Buffer, _encoding, next) {
      bytes += chunk.length;
      if (bytes > MAX_ARCHIVE_BYTES) { next(new Error('Google runtime download exceeded the size limit.')); return; }
      hash.update(chunk); next(null, chunk);
    } });
    await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal });
    if (hash.digest('hex') !== selected.sha256) throw new Error('Antigravity archive checksum mismatch. No runtime was installed.');
    await unpackAntigravityArchive(archive, join(temporary, antigravityRuntimeFilename()), signal);
    await rm(archive);
    await writeFile(join(temporary, 'release.json'), JSON.stringify({ version: VERSION, url, archiveSha256: selected.sha256 }) + '\n', { mode: 0o600 });
    // Atomic publish: an incomplete install never becomes the selected runtime.
    if (await installed(dataDir)) return managedExecutable(dataDir);
    signal.throwIfAborted();
    await rm(antigravityRuntimeDirectory(dataDir), { recursive: true, force: true });
    await rename(temporary, antigravityRuntimeDirectory(dataDir));
    return managedExecutable(dataDir);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

/** Explicit user action only. Returns immediately so Settings can poll bounded status requests. */
export async function startAntigravityInstall(dataDir: string, onInstalled: (executable: string) => void, detection: AntigravityDetection = {}): Promise<AntigravityInstallState> {
  // Never download over an agy CLI that already provides the full catalog. Report it as the active runtime.
  if (await findAntigravityCli(detection.env, detection.home) || jobs.get(dataDir)?.running || !release()) return antigravityInstallState(dataDir, detection);
  // Claim before the first await so simultaneous clicks cannot create competing installers.
  const job: InstallJob = { running: true, error: null, controller: new AbortController() };
  jobs.set(dataDir, job);
  job.settled = (async () => {
    const exists = await installed(dataDir);
    job.controller.signal.throwIfAborted();
    return exists ? managedExecutable(dataDir) : downloadAndInstall(dataDir, job.controller.signal);
  })().then((executable) => {
    if (!job.controller.signal.aborted) onInstalled(executable);
  }).catch((error) => {
    if (!job.controller.signal.aborted) job.error = truncate(redactSecrets(errorMessage(error)), 500);
  }).finally(() => { job.running = false; });
  return antigravityInstallState(dataDir, detection);
}

export async function closeAntigravityInstall(dataDir: string): Promise<void> {
  const job = jobs.get(dataDir);
  job?.controller.abort();
  await job?.settled;
}
