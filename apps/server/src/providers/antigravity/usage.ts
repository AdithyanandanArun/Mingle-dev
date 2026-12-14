import { tmpdir } from 'node:os';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppSettings, ProviderUsage, Session } from '@mingle/contracts';
import { isRecord, truncate } from '../common.js';
import { runProbe, type ProbeFn } from '../process.js';
import { antigravityChildEnv, closeAntigravity, resolveAntigravity, safeAntigravityError, safeAntigravityText, startAntigravity, type AntigravityRuntime } from './runtime.js';
import { object } from './metadata.js';

const AGY_USAGE_TIMEOUT_MS = 20_000;
/** `agy usage` is a native no-inference quota command; it must never receive a prompt. */
export const AGY_USAGE_ARGS: readonly string[] = ['usage', '--json'];
function unavailable(notice: string): ProviderUsage { return { provider: 'antigravity', fetchedAt: new Date().toISOString(), status: 'unavailable', plan: null, windows: [], credits: null, resets: null, notices: [truncate(safeAntigravityText(notice), 1500)] }; }
function resetTime(raw: string | undefined): string | null {
  if (!raw) return null;
  // The verified native formatter reports UTC to minute precision, or preserves an ISO timestamp it could not format.
  if (!/^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{2}, \d{4}, \d{2}:\d{2} UTC$/.test(raw)
    && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) return null;
  const stamp = Date.parse(raw);
  return Number.isFinite(stamp) ? new Date(stamp).toISOString() : null;
}
function percent(fraction: number): number { return Math.round(fraction * 1000) / 10; }
function windowMinutes(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (value === 'weekly') return 10_080;
  if (value === 'daily') return 1_440;
  if (value === 'monthly') return 43_200;
  const duration = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/.exec(value);
  if (!duration) return null;
  const multiplier = duration[2]!.startsWith('m') ? 1 : duration[2]!.startsWith('h') ? 60 : 1_440;
  const minutes = Number(duration[1]) * multiplier;
  return Number.isFinite(minutes) && minutes > 0 && minutes <= 525_600 ? Math.round(minutes) : null;
}
/**
 * Parse the verified `agy usage --json` report. The command reports account quota without
 * submitting a model turn, so any turn or token count means the output is not a quota read.
 */
export function parseAgyUsage(raw: string): ProviderUsage {
  let payload: unknown;
  try { payload = JSON.parse(raw); }
  catch { return unavailable('The agy usage command returned malformed JSON. No quota was read.'); }
  if (!isRecord(payload)) return unavailable('The agy usage command returned an invalid JSON document. No quota was read.');
  if (payload.status !== 'SUCCESS') {
    const status = typeof payload.status === 'string' ? truncate(safeAntigravityText(payload.status), 80) : 'an unknown status';
    return unavailable(`The agy usage command did not succeed (${status}). No quota was read.`);
  }
  if (payload.num_turns !== 0) return unavailable('The agy usage command did not report zero turns. Mingle refuses to treat a model turn as a quota read.');
  if (!isRecord(payload.usage) || payload.usage.total_tokens !== 0) return unavailable('The agy usage command reported token use. Mingle refuses to treat a model turn as a quota read.');
  if (!isRecord(payload.command) || !isRecord(payload.command.data) || !Array.isArray(payload.command.data.groups)) {
    return unavailable('The agy usage report did not include the expected quota groups. Unknown fields remain blank.');
  }
  const windows: ProviderUsage['windows'] = [];
  const issues: string[] = [];
  const seen = new Set<string>();
  const groups = payload.command.data.groups.slice(0, 20);
  for (const [groupIndex, rawGroup] of groups.entries()) {
    if (!isRecord(rawGroup) || typeof rawGroup.name !== 'string' || !rawGroup.name.trim()) {
      issues.push('The agy usage report contained a quota group without a name.');
      continue;
    }
    const group = truncate(rawGroup.name.trim(), 100);
    if (!Array.isArray(rawGroup.buckets)) {
      issues.push(`The agy usage report contained no buckets for ${group}.`);
      continue;
    }
    for (const [bucketIndex, rawBucket] of rawGroup.buckets.slice(0, 40).entries()) {
      if (!isRecord(rawBucket)) { issues.push(`The agy usage report contained an invalid bucket in ${group}.`); continue; }
      const fraction = rawBucket.remaining_fraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        issues.push(`The agy usage report contained an invalid remaining fraction in ${group}.`);
        continue;
      }
      const name = typeof rawBucket.name === 'string' && rawBucket.name.trim() ? rawBucket.name.trim()
        : typeof rawBucket.id === 'string' && rawBucket.id.trim() ? rawBucket.id.trim() : null;
      if (!name) { issues.push(`The agy usage report contained a bucket without a name in ${group}.`); continue; }
      const bucketId = typeof rawBucket.id === 'string' && rawBucket.id.trim() ? truncate(rawBucket.id.trim(), 100) : `${groupIndex + 1}-${bucketIndex + 1}`;
      const id = truncate(`antigravity:${bucketId}`, 200);
      if (seen.has(id)) { issues.push(`The agy usage report repeated the quota bucket ${bucketId}.`); continue; }
      seen.add(id);
      const reset = typeof rawBucket.reset_time === 'string' ? resetTime(rawBucket.reset_time) : null;
      if (rawBucket.reset_time !== undefined && rawBucket.reset_time !== null && reset === null) issues.push(`The agy usage report contained an invalid reset time for ${name}.`);
      windows.push({
        id, label: truncate(`${group}: ${name}`, 200), scope: group,
        usedPercent: percent(1 - fraction), remainingPercent: percent(fraction),
        resetAt: reset, windowMinutes: windowMinutes(rawBucket.window),
      });
    }
  }
  const status = windows.length === 0 ? 'unavailable' : issues.length ? 'partial' : 'available';
  return {
    provider: 'antigravity', fetchedAt: new Date().toISOString(), status, plan: null, windows, credits: null, resets: null,
    notices: [
      ...(windows.length ? ['Quota values were read from the agy CLI usage report without a model turn. Reset times retain the provider’s precision.']
        : ['The agy usage report did not include recognized quota buckets. Unknown fields remain blank.']),
      'Antigravity does not expose credit balances or reset grants through this report.',
      ...issues.slice(0, 20),
    ],
  };
}

export interface AgyUsageOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  probe?: ProbeFn;
  timeoutMs?: number;
}
/** Run the agy CLI's native quota command with argv only, a hard timeout and the provider's scrubbed environment. */
export async function readAgyUsage(executablePath: string, options: AgyUsageOptions = {}): Promise<ProviderUsage> {
  const timeoutMs = options.timeoutMs ?? AGY_USAGE_TIMEOUT_MS;
  let result: Awaited<ReturnType<ProbeFn>>;
  try {
    result = await (options.probe ?? runProbe)(executablePath, [...AGY_USAGE_ARGS], {
      timeoutMs, env: antigravityChildEnv(options.env ?? process.env, null),
    });
  } catch (error) {
    return unavailable(`The agy usage command could not be started: ${safeAntigravityError(error)}`);
  }
  if (result.timedOut) return unavailable(`The agy usage command timed out after ${Math.round(timeoutMs / 1000)} seconds. No quota was read.`);
  if (result.spawnError) return unavailable(`The agy usage command could not be started (${result.spawnError}).`);
  if (!result.ok) {
    const detail = (result.stderr || result.stdout).trim();
    return unavailable(`The agy usage command failed${result.signal ? ` (killed by ${result.signal})` : ` (exit code ${result.exitCode})`}${detail ? `: ${truncate(safeAntigravityText(detail), 500)}` : '.'}`);
  }
  return parseAgyUsage(result.stdout);
}

function parseReport(report: string, clipped: boolean): ProviderUsage {
  const windows: ProviderUsage['windows'] = [];
  let scope: string | undefined;
  for (const line of report.split(/\r?\n/)) {
    const heading = /^- \*\*([^*]+)\*\*\s*$/.exec(line);
    if (heading) { scope = heading[1]!.trim(); continue; }
    const bucket = /^\s+- \*\*([^*]+):\*\* (\d{1,3})% remaining(?: \(resets ([^)]+)\))?\s*$/.exec(line);
    if (!bucket || windows.length >= 40) continue;
    const remaining = Number(bucket[2]);
    if (remaining > 100) continue;
    windows.push({ id: `antigravity:${windows.length + 1}`, label: truncate(bucket[1]!.trim(), 200), ...(scope ? { scope: truncate(scope, 100) } : {}),
      remainingPercent: remaining, usedPercent: 100 - remaining, resetAt: resetTime(bucket[3]), windowMinutes: null });
  }
  return { provider: 'antigravity', fetchedAt: new Date().toISOString(), status: windows.length ? 'partial' : 'unavailable', plan: null, windows, credits: null, resets: null,
    notices: [windows.length ? 'These are values from Antigravity’s native quota report. Reset times retain the provider’s minute precision.' : 'Antigravity did not return recognized quota percentages. Unknown fields remain blank.',
      'Antigravity does not expose credit balances or reset grants through this report.', ...(clipped ? ['The native report exceeded Mingle’s display limit.'] : []), truncate(safeAntigravityText(report.trim()), 8000)] };
}
/** Literal /usage is intercepted before inference in the publicly inspected Google ACP 1.4.1 release. */
export async function getAntigravityUsage(session: Session, settings: AppSettings): Promise<ProviderUsage> {
  return session.provider === 'antigravity' ? getAntigravityAccountUsage(settings) : unavailable('This quota reader is only for Antigravity.');
}

export async function getAntigravityAccountUsage(settings: AppSettings, options: AgyUsageOptions = {}): Promise<ProviderUsage> {
  const found = await resolveAntigravity(settings, options.env, options.home);
  if (!found.ok) return unavailable(found.reason);
  // The agy CLI exposes a native usage subcommand; the standalone 1.4.1 ACP runtime does not.
  if (found.executable.companion === null) return readAgyUsage(found.executable.path, options);
  let runtime: AntigravityRuntime | undefined;
  let workspace: string | undefined;
  let sessionId: string | null = null;
  let commands: unknown[] = [];
  let report = '';
  let clipped = false;
  let collecting = false;
  let commandsArrived!: () => void;
  const commandsReady = new Promise<void>((resolve) => { commandsArrived = resolve; });
  let loginRequired = false;
  const authStop = new AbortController();
  const limit = AbortSignal.any([AbortSignal.timeout(60_000), authStop.signal]);
  try {
    workspace = await mkdtemp(join(tmpdir(), 'relay-antigravity-usage-'));
    if (process.platform !== 'win32') await chmod(workspace, 0o700);
    runtime = await startAntigravity(found.executable.path, found.executable.companion, { cwd: workspace, timeoutMs: 12_000, signal: limit,
      onAuthorizationUrl: () => { loginRequired = true; authStop.abort(); },
      notification: (method, params) => {
        const data = object(params); const update = object(data.update);
        if (method !== 'session/update' || sessionId && data.sessionId !== sessionId) return;
        if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) { commands = update.availableCommands.slice(0, 100); commandsArrived(); }
        if (collecting && update.sessionUpdate === 'agent_message_chunk' && object(update.content).type === 'text' && typeof object(update.content).text === 'string') {
          const delta = String(object(update.content).text);
          clipped ||= report.length + delta.length > 12_000;
          if (report.length < 12_000) report += delta.slice(0, 12_000 - report.length);
        }
      },
    });
    if (runtime.version !== '1.4.1') return unavailable(`ACP ${runtime.version} was not queried. Mingle has verified the no-inference /usage behavior only in Google’s 1.4.1 release.`);
    // A separate empty maintenance session avoids replaying or concurrently resuming the user's active conversation.
    const response: unknown = await runtime.conn.request('session/new', { cwd: workspace, mcpServers: [] }, 35_000);
    if (!isRecord(response) || typeof response.sessionId !== 'string' || !response.sessionId) return unavailable('Antigravity did not return a maintenance session.');
    sessionId = response.sessionId;
    await Promise.race([commandsReady, new Promise<void>((resolve) => { const timer = setTimeout(resolve, 1500); timer.unref(); })]);
    if (!commands.some((entry) => object(entry).name === 'usage')) return unavailable('Antigravity did not advertise its native /usage command. No prompt was sent.');
    collecting = true;
    const result: unknown = await runtime.conn.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '/usage' }] }, 20_000);
    collecting = false;
    if (object(result).stopReason !== 'end_turn' || !report.trim()) return unavailable('Antigravity did not complete its native quota report.');
    return parseReport(report, clipped);
  } catch (error) { return unavailable(loginRequired ? 'Sign in to Google Antigravity in Settings to read quota.' : `Antigravity quota could not be read: ${safeAntigravityError(error)}`); }
  finally {
    if (runtime) await closeAntigravity(runtime);
    if (workspace) await rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
}
