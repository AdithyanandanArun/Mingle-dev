import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppSettings, ProviderUsage } from '@mingle/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProbeResult } from '../process.js';
import { getAntigravityAccountUsage, parseAgyUsage, readAgyUsage } from './usage.js';

const roots: string[] = [];
async function root(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'mingle-agy-usage-test-'));
  roots.push(path);
  return path;
}
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const success = {
  status: 'SUCCESS',
  num_turns: 0,
  usage: { total_tokens: 0, input_tokens: 0, output_tokens: 0 },
  command: {
    name: 'usage',
    data: {
      description: 'Antigravity quotas',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', description: 'Resets weekly', window: 'weekly', remaining_fraction: 0.98, reset_time: '2026-12-20T07:52:55Z' },
            { id: 'gemini-5h', name: '5-Hour Limit Remaining', description: 'Rolling window', window: '5h', remaining_fraction: 0.5 },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude, GPT',
          buckets: [
            { id: 'claude-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.25, reset_time: '2026-12-21T00:00:00Z' },
            { id: 'claude-5h', name: '5-Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
};

function result(overrides: Partial<ProbeResult> = {}): ProbeResult {
  return { ok: true, exitCode: 0, signal: null, stdout: JSON.stringify(success), stderr: '', timedOut: false, spawnError: null, ...overrides };
}

function fakeProbe(value: ProbeResult) {
  const calls: { file: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const probe = async (file: string, args: string[], options: { timeoutMs: number; env?: NodeJS.ProcessEnv }) => {
    calls.push({ file, args: [...args], env: options.env });
    return value;
  };
  return { calls, probe };
}

function notice(usage: ProviderUsage): string { return usage.notices.join('\n'); }

describe('agy usage --json quota report', () => {
  it('maps both groups and keeps a missing reset_time empty', () => {
    const usage = parseAgyUsage(JSON.stringify(success));
    expect(usage).toMatchObject({ provider: 'antigravity', status: 'available', plan: null, credits: null, resets: null });
    expect(usage.windows).toHaveLength(4);
    expect(usage.windows[0]).toEqual({
      id: 'antigravity:gemini-weekly', label: 'Gemini Models: Weekly Limit Remaining', scope: 'Gemini Models',
      usedPercent: 2, remainingPercent: 98, resetAt: '2026-12-20T07:52:55.000Z', windowMinutes: 10_080,
    });
    expect(usage.windows[1]).toMatchObject({ label: 'Gemini Models: 5-Hour Limit Remaining', usedPercent: 50, remainingPercent: 50, resetAt: null, windowMinutes: 300 });
    expect(usage.windows[2]).toMatchObject({ scope: 'Claude and GPT models', label: 'Claude and GPT models: Weekly Limit Remaining', usedPercent: 75, resetAt: '2026-12-21T00:00:00.000Z' });
    expect(usage.windows[3]).toMatchObject({ usedPercent: 0, remainingPercent: 100, resetAt: null });
    expect(notice(usage)).toContain('without a model turn');
  });

  it('runs the CLI with exactly the usage JSON argv and the scrubbed environment', async () => {
    const { calls, probe } = fakeProbe(result());
    const usage = await readAgyUsage('/opt/agy', {
      probe,
      env: { PATH: '/usr/bin', KEEP: 'yes', ANTHROPIC_API_KEY: 'secret', MINGLE_BROWSER_MCP_TOKEN: 'token', GOOGLE_API_KEY: 'google' },
      timeoutMs: 20_000,
    });
    expect(usage.status).toBe('available');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe('/opt/agy');
    expect(calls[0]?.args).toEqual(['usage', '--json']);
    expect(calls[0]?.env).toMatchObject({ PATH: '/usr/bin', KEEP: 'yes' });
    expect(calls[0]?.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(calls[0]?.env).not.toHaveProperty('MINGLE_BROWSER_MCP_TOKEN');
  });

  it('refuses a non-SUCCESS status', () => {
    const usage = parseAgyUsage(JSON.stringify({ ...success, status: 'FAILED' }));
    expect(usage.status).toBe('unavailable');
    expect(usage.windows).toEqual([]);
    expect(notice(usage)).toContain('did not succeed');
  });

  it('refuses a report that used a model turn or tokens', () => {
    const turns = parseAgyUsage(JSON.stringify({ ...success, num_turns: 1 }));
    expect(turns.status).toBe('unavailable');
    expect(notice(turns)).toContain('zero turns');
    const tokens = parseAgyUsage(JSON.stringify({ ...success, usage: { total_tokens: 12 } }));
    expect(tokens.status).toBe('unavailable');
    expect(notice(tokens)).toContain('token use');
  });

  it('reports a timeout as unavailable', async () => {
    const { probe } = fakeProbe(result({ ok: false, exitCode: null, stdout: '', timedOut: true }));
    const usage = await readAgyUsage('/opt/agy', { probe, env: { PATH: '' } });
    expect(usage.status).toBe('unavailable');
    expect(notice(usage)).toContain('timed out after 20 seconds');
  });

  it('reports malformed JSON and a failed command as unavailable', async () => {
    const malformed = parseAgyUsage('{ not json');
    expect(malformed.status).toBe('unavailable');
    expect(notice(malformed)).toContain('malformed JSON');

    const failed = await readAgyUsage('/opt/agy', { probe: fakeProbe(result({ ok: true, stdout: 'nope' })).probe, env: {} });
    expect(failed.status).toBe('unavailable');
    expect(notice(failed)).toContain('malformed JSON');

    const exit = await readAgyUsage('/opt/agy', { probe: fakeProbe(result({ ok: false, exitCode: 2, stdout: '', stderr: 'not signed in' })).probe, env: {} });
    expect(exit.status).toBe('unavailable');
    expect(notice(exit)).toContain('exit code 2');
    expect(notice(exit)).toContain('not signed in');
  });

  it('uses the agy CLI path resolved from settings', async () => {
    const home = await root();
    const cli = join(home, 'agy');
    await writeFile(cli, '#!/bin/sh\n');
    await chmod(cli, 0o700);
    const { calls, probe } = fakeProbe(result());
    const usage = await getAntigravityAccountUsage({ antigravityExecutable: cli } as AppSettings, { home, env: { PATH: '' }, probe });
    expect(usage.status).toBe('available');
    expect(calls.map((call) => call.file)).toEqual([cli]);
  });
});
