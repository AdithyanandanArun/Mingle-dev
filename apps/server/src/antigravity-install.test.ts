import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ANTIGRAVITY_CLI_VERSION, ANTIGRAVITY_MANAGED_VERSION, antigravityInstallState, antigravityRuntimeDirectory, antigravityRuntimeFilename, startAntigravityInstall, unpackAntigravityArchive } from './antigravity-install.ts';

const roots: string[] = [];
async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'mingle-antigravity-install-test-'));
  roots.push(path);
  return path;
}
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const noCli = (home: string) => ({ env: { PATH: '' }, home });

describe('managed Antigravity install state', () => {
  it('reports installed only when the runtime is a nonempty executable', async () => {
    const data = await root();
    const executable = join(antigravityRuntimeDirectory(data), antigravityRuntimeFilename());
    await mkdir(antigravityRuntimeDirectory(data), { recursive: true });
    await writeFile(executable, '');
    await chmod(executable, 0o700);
    expect(await antigravityInstallState(data, noCli(data))).toMatchObject({ state: 'not-installed', executable: null });
    await writeFile(executable, 'runtime');
    expect(await antigravityInstallState(data, noCli(data))).toMatchObject({ state: 'installed', version: ANTIGRAVITY_MANAGED_VERSION, executable });
    await chmod(executable, 0o600);
    expect(await antigravityInstallState(data, noCli(data))).toMatchObject({ state: 'not-installed', executable: null });
  });

  it('offers the current runtime when only an older managed version exists', async () => {
    const data = await root();
    const old = join(data, 'providers', 'antigravity', '1.4.1');
    await mkdir(old, { recursive: true });
    for (const name of ['agy_acp_server.par', 'localharness_external']) { await writeFile(join(old, name), 'runtime'); await chmod(join(old, name), 0o700); }
    expect(await antigravityInstallState(data, noCli(data))).toMatchObject({ state: 'not-installed', version: ANTIGRAVITY_MANAGED_VERSION, executable: null });
  });

  it('reports a detected agy CLI as the active runtime without installing anything', async () => {
    const home = await root();
    const data = await root();
    const cli = join(home, '.local', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
    await mkdir(join(home, '.local', 'bin'), { recursive: true });
    await writeFile(cli, 'binary');
    await chmod(cli, 0o700);
    expect(await antigravityInstallState(data, noCli(home))).toMatchObject({
      state: 'installed', version: ANTIGRAVITY_CLI_VERSION, executable: cli, error: null,
    });
    let installedCallback = 0;
    expect(await startAntigravityInstall(data, () => { installedCallback++; }, noCli(home))).toMatchObject({
      state: 'installed', version: ANTIGRAVITY_CLI_VERSION, executable: cli, error: null,
    });
    expect(installedCallback).toBe(0);
    await expect(access(join(data, 'providers'))).rejects.toThrow();
  });
});

function tarEntry(name: string, body: Buffer, type = '0'): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0); header.write('0000755\0', 100); header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('        ', 148); header.write(type, 156); header.write('ustar\0', 257);
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)]);
}
function zipOf(name: string, body: Buffer): Buffer {
  const data = deflateRawSync(body); const file = Buffer.from(name);
  const shared = Buffer.alloc(26);
  shared.writeUInt16LE(20, 0); shared.writeUInt16LE(8, 4); shared.writeUInt32LE(crc32(body), 10); shared.writeUInt32LE(data.length, 14);
  shared.writeUInt32LE(body.length, 18); shared.writeUInt16LE(file.length, 22);
  const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), shared, file, data]);
  const central = Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), shared, Buffer.alloc(14), file]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, end]);
}

describe('Antigravity archive extraction', () => {
  const body = Buffer.from('native runtime '.repeat(200));
  const padding = Buffer.alloc(1024);
  async function unpack(name: string, archive: Buffer): Promise<string> {
    const directory = await root();
    await writeFile(join(directory, name), archive);
    await unpackAntigravityArchive(join(directory, name), join(directory, 'agy'), new AbortController().signal);
    return join(directory, 'agy');
  }

  it('extracts the single executable from tar.gz and zip releases', async () => {
    for (const output of [await unpack('a.tar.gz', gzipSync(Buffer.concat([tarEntry('antigravity', body), padding]))), await unpack('a.zip', zipOf('antigravity.exe', body))]) {
      expect(await readFile(output)).toEqual(body);
      if (process.platform !== 'win32') expect((await stat(output)).mode & 0o777).toBe(0o755);
    }
  });

  it('rejects other names, links, extra entries, damage and truncation', async () => {
    const good = tarEntry('antigravity', body);
    const damaged = Buffer.from(good); damaged[130] = damaged[130]! ^ 1;
    const cases: [string, Buffer][] = [
      ['a.tar.gz', gzipSync(tarEntry('../antigravity', body))],
      ['a.tar.gz', gzipSync(tarEntry('antigravity', body, '2'))],
      ['a.tar.gz', gzipSync(Buffer.concat([good, tarEntry('extra', body)]))],
      ['a.tar.gz', gzipSync(damaged)],
      ['a.tar.gz', gzipSync(good.subarray(0, 900))],
      ['a.zip', zipOf('../antigravity.exe', body)],
    ];
    for (const [name, archive] of cases) await expect(unpack(name, archive)).rejects.toThrow(/Antigravity/);
  });
});
