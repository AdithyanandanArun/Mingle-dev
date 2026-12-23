import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AppSettings } from '@mingle/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveAntigravity } from './runtime.js';

const roots: string[] = [];
async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'mingle-antigravity-runtime-test-'));
  roots.push(path);
  return path;
}
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const cliName = process.platform === 'win32' ? 'agy.exe' : 'agy';
const acpName = process.platform === 'win32' ? 'agy_acp_server.exe' : 'agy_acp_server.par';
const harnessName = process.platform === 'win32' ? 'localharness_external.exe' : 'localharness_external';

async function executableFile(path: string): Promise<string> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, 'binary');
  await chmod(path, 0o700);
  return path;
}
async function cli(home: string): Promise<string> {
  return executableFile(join(home, '.local', 'bin', cliName));
}
async function acpPair(directory: string): Promise<string> {
  await executableFile(join(directory, acpName));
  await executableFile(join(directory, harnessName));
  return join(directory, acpName);
}

const settings = (antigravityExecutable: string): AppSettings => ({ antigravityExecutable } as AppSettings);
const env = { PATH: '' };

describe('Antigravity runtime resolution', () => {
  it('prefers the agy CLI over a managed 1.4.1 executable path written by Install runtime', async () => {
    const home = await root();
    const cliPath = await cli(home);
    const managed = await acpPair(join(await root(), 'providers', 'antigravity', '1.4.1'));
    const result = await resolveAntigravity(settings(managed), env, home);
    expect(result).toEqual({ ok: true, executable: { path: cliPath, companion: null } });
  });

  it('respects an explicit user-chosen executable even when the CLI is installed', async () => {
    const home = await root();
    await cli(home);
    const chosen = await acpPair(join(await root(), 'custom-antigravity'));
    const result = await resolveAntigravity(settings(chosen), env, home);
    expect(result).toEqual({ ok: true, executable: { path: chosen, companion: join(dirname(chosen), harnessName) } });

    const explicitCli = await executableFile(join(await root(), 'tools', cliName));
    expect(await resolveAntigravity(settings(explicitCli), env, home)).toEqual({ ok: true, executable: { path: explicitCli, companion: null } });
  });

  it('treats a managed agy install like any other managed runtime', async () => {
    const home = await root();
    const managed = await executableFile(join(await root(), 'providers', 'antigravity', '1.6.3', cliName));
    expect(await resolveAntigravity(settings(managed), env, home)).toEqual({ ok: true, executable: { path: managed, companion: null } });
    const cliPath = await cli(home);
    expect(await resolveAntigravity(settings(managed), env, home)).toEqual({ ok: true, executable: { path: cliPath, companion: null } });
  });

  it('falls back to the managed 1.4.1 runtime when the CLI is absent', async () => {
    const home = await root();
    const managed = await acpPair(join(await root(), 'providers', 'antigravity', '1.4.1'));
    const result = await resolveAntigravity(settings(managed), env, home);
    expect(result).toEqual({ ok: true, executable: { path: managed, companion: join(dirname(managed), harnessName) } });
  });

  it('auto-detects the CLI instead of a standalone ACP executable', async () => {
    const home = await root();
    const cliPath = await cli(home);
    const pathDirectory = await root();
    await acpPair(pathDirectory);
    const result = await resolveAntigravity({} as AppSettings, { PATH: pathDirectory }, home);
    expect(result).toEqual({ ok: true, executable: { path: cliPath, companion: null } });
  });

  it('auto-detects the standalone ACP pair when the CLI is absent', async () => {
    const home = await root();
    const pathDirectory = await root();
    const managed = await acpPair(pathDirectory);
    const result = await resolveAntigravity({} as AppSettings, { PATH: pathDirectory }, home);
    expect(result).toEqual({ ok: true, executable: { path: managed, companion: join(dirname(managed), harnessName) } });
  });
});
