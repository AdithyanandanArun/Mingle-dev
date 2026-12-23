import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Policy } from '@mingle/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { createAntigravityAdapter } from './adapter.js';
import { FakeChild, type FakeChildOptions, type Json } from '../testing/fake-child.js';
import { makeRun } from '../testing/helpers.js';

const TOKEN = 'synthetic-progress-capability-token';
const PERMISSION_ID = 'permission-1';
const LEGACY_MODES = ['default', 'auto_edit', 'yolo'];
const AGY_1_5_MODES = ['default', 'accept-edits', 'auto', 'plan'];
const boxes: string[] = [];

interface Scenario {
  http?: boolean;
  modes?: string[];
  policy?: Policy;
  /** Plan intent is a read-only run that must never ask for permission. */
  plan?: boolean;
  /** Ask for a gated tool call while the prompt runs, as agy does for irreversible or edit actions. */
  permission?: boolean;
  /** Mingle's requestApproval decision for gated calls. */
  approve?: boolean;
  /** Run as the agy CLI, which carries no harness companion and supports steering. */
  cli?: boolean;
  /** Commands announced after a session resumes. */
  commands?: string[];
  /** Takes over prompt handling; index counts prompts from zero. */
  onPrompt?: (message: Json, child: FakeChild, index: number) => void;
}

async function fakeRuntime(directory: string, cli = false): Promise<string> {
  if (cli) {
    const path = join(directory, 'agy');
    await writeFile(path, `#!${process.execPath}\n`, { mode: 0o700 });
    await chmod(path, 0o700);
    return path;
  }
  const executable = join(directory, 'agy_acp_server.par');
  const companion = join(directory, 'localharness_external');
  const script = `#!${process.execPath}\n`;
  await writeFile(executable, script, { mode: 0o700 });
  await writeFile(companion, script, { mode: 0o700 });
  await chmod(executable, 0o700);
  await chmod(companion, 0o700);
  return executable;
}

const permissionRequest = {
  sessionId: 'agy-session-1',
  toolCall: { toolCallId: 'tool-1', title: 'Run rm -rf build', kind: 'execute', rawInput: { CommandLine: 'rm -rf build' }, status: 'pending' },
  options: [
    { optionId: 'allow-always', kind: 'allow_always', name: 'Always allow' },
    { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
  ],
};

function runtimeProtocol({ http = true, modes = LEGACY_MODES, permission = false, cli = false, commands = [], onPrompt }: Scenario): NonNullable<FakeChildOptions['onMessage']> {
  let configOptions: Record<string, unknown>[] = [
    { id: 'model', category: 'model', currentValue: 'gemini-3.8-flash', options: [{ value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] },
    { id: 'mode', category: 'mode', currentValue: 'default', options: modes.map((value) => ({ value })) },
  ];
  let promptId: number | string | undefined;
  let prompts = 0;
  return (message: Json, child: FakeChild) => {
    // Responses to server requests carry no method; the prompt completes only once the permission answer is written.
    if (message.method === undefined) {
      if (message.id === PERMISSION_ID && promptId !== undefined) child.send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
      return;
    }
    switch (message.method) {
      case 'initialize':
        child.send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentInfo: cli ? { name: 'Antigravity ACP Server', version: '1.6.3' } : { name: 'antigravity-acp', version: '1.4.1' }, agentCapabilities: { mcpCapabilities: { http }, sessionCapabilities: { resume: {} } } } });
        break;
      case 'session/new':
        child.send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'agy-session-1', configOptions } });
        break;
      case 'session/resume':
        child.send({ jsonrpc: '2.0', id: message.id, result: { configOptions } });
        child.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-session-1', update: { sessionUpdate: 'available_commands_update', availableCommands: commands.map((name) => ({ name, description: name })) } } });
        break;
      case 'session/set_config_option':
        configOptions = configOptions.map((option) => option.id === message.params.configId ? { ...option, currentValue: message.params.value } : option);
        child.send({ jsonrpc: '2.0', id: message.id, result: { configOptions } });
        break;
      case 'session/prompt':
        promptId = message.id;
        if (onPrompt) { onPrompt(message, child, prompts++); break; }
        if (permission) child.send({ jsonrpc: '2.0', id: PERMISSION_ID, method: 'session/request_permission', params: permissionRequest });
        else child.send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
        break;
      default:
        child.send({ jsonrpc: '2.0', id: message.id, result: {} });
    }
  };
}

async function antigravityHarness(scenario: Scenario = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'mingle-antigravity-adapter-test-'));
  boxes.push(directory);
  const executable = await fakeRuntime(directory, scenario.cli);
  const run = makeRun({ session: { provider: 'antigravity', model: 'default', effort: 'none', policy: scenario.policy ?? 'supervised' }, approve: () => scenario.approve ?? true });
  run.options.settings.antigravityExecutable = executable;
  run.options.progressMcp = { url: 'http://127.0.0.1:4310/api/progress/mcp', token: TOKEN };
  if (scenario.plan) run.options.intent = 'plan';
  const child = new FakeChild({ onMessage: runtimeProtocol(scenario) });
  let spawnEnv: NodeJS.ProcessEnv = {};
  const adapter = createAntigravityAdapter({
    env: { PATH: '/usr/bin', HOME: directory, XDG_CACHE_HOME: directory, MINGLE_DATA_DIR: directory },
    spawn: (_file, _args, options) => { spawnEnv = options.env ?? {}; return child; },
    timeoutMs: 1_500,
  });
  return { child, run, adapter, spawnEnv: () => spawnEnv };
}

async function runAntigravity(scenario: Scenario = {}) {
  const { child, run, adapter } = await antigravityHarness(scenario);
  await adapter.run(run.options);
  return { child, run };
}

/** Values the adapter asked the runtime to set for the native permission mode, in order. */
const modeValues = (child: FakeChild): unknown[] => child.requestsFor('session/set_config_option')
  .filter((message) => message.params.configId === 'mode').map((message) => message.params.value);
const permissionOutcome = (child: FakeChild): unknown => child.responseFor(PERMISSION_ID)?.result;

afterEach(async () => { for (const directory of boxes.splice(0)) await rm(directory, { recursive: true, force: true }); });

describe('Antigravity ACP adapter MCP setup', () => {
  it('uses HTTP MCP when the runtime advertises it', async () => {
    const { child } = await runAntigravity({ http: true });
    expect(child.requestsFor('session/new')[0]?.params.mcpServers).toEqual([{
      type: 'http', name: 'mingle_progress', url: 'http://127.0.0.1:4310/api/progress/mcp', headers: [{ name: 'Authorization', value: `Bearer ${TOKEN}` }],
    }]);
  });

  it('uses a stdio MCP bridge when the runtime does not advertise HTTP', async () => {
    const { child } = await runAntigravity({ http: false });
    const params = child.requestsFor('session/new')[0]?.params;
    expect(params.mcpServers).toMatchObject([{
      name: 'mingle_progress', command: process.execPath, args: [expect.stringContaining('mcp-stdio-')], env: [
        { name: 'MINGLE_MCP_URL', value: 'http://127.0.0.1:4310/api/progress/mcp' }, { name: 'MINGLE_MCP_TOKEN', value: TOKEN },
      ],
    }]);
    expect(params._meta.antigravity.eagerMcpServers).toEqual(['mingle_progress']);
  });
});

describe('Antigravity ACP adapter permission modes', () => {
  it('sets the legacy auto_edit and yolo modes on runtimes that advertise them', async () => {
    expect(modeValues((await runAntigravity({ modes: LEGACY_MODES, policy: 'balanced' })).child)).toEqual(['auto_edit']);
    expect(modeValues((await runAntigravity({ modes: LEGACY_MODES, policy: 'full-access' })).child)).toEqual(['yolo']);
  });

  it('sets accept-edits and auto on agy 1.5 runtimes that advertise them', async () => {
    expect(modeValues((await runAntigravity({ modes: AGY_1_5_MODES, policy: 'supervised' })).child)).toEqual(['default']);
    expect(modeValues((await runAntigravity({ modes: AGY_1_5_MODES, policy: 'balanced' })).child)).toEqual(['accept-edits']);
    expect(modeValues((await runAntigravity({ modes: AGY_1_5_MODES, policy: 'full-access' })).child)).toEqual(['auto']);
  });

  it('rejects full access without sending a prompt when the runtime advertises only default', async () => {
    const { child, run, adapter } = await antigravityHarness({ modes: ['default'], policy: 'full-access' });
    await expect(adapter.run(run.options)).rejects.toThrow('did not advertise the requested permission mode. No prompt was sent.');
    expect(child.requestsFor('session/prompt')).toEqual([]);
    expect(modeValues(child)).toEqual([]);
  });

  it('auto-allows a permission request once under full access in native auto mode, without asking Mingle', async () => {
    const { child, run } = await runAntigravity({ modes: AGY_1_5_MODES, policy: 'full-access', permission: true, approve: false });
    expect(run.approvals).toEqual([]);
    expect(permissionOutcome(child)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
  });

  it('keeps routing permission requests through requestApproval under legacy yolo', async () => {
    const { child, run } = await runAntigravity({ modes: LEGACY_MODES, policy: 'full-access', permission: true, approve: false });
    expect(run.approvals).toHaveLength(1);
    expect(permissionOutcome(child)).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
  });

  it('routes balanced permission requests under accept-edits through requestApproval', async () => {
    const approved = await runAntigravity({ modes: AGY_1_5_MODES, policy: 'balanced', permission: true, approve: true });
    expect(approved.run.approvals).toHaveLength(1);
    expect(approved.run.approvals[0]).toMatchObject({ tool: 'Run rm -rf build' });
    expect(permissionOutcome(approved.child)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });

    const denied = await runAntigravity({ modes: AGY_1_5_MODES, policy: 'balanced', permission: true, approve: false });
    expect(denied.run.approvals).toHaveLength(1);
    expect(permissionOutcome(denied.child)).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
  });

  it('cancels permission requests during plan intent without asking Mingle', async () => {
    const { child, run } = await runAntigravity({ modes: AGY_1_5_MODES, policy: 'full-access', plan: true, permission: true, approve: true });
    expect(modeValues(child)).toEqual(['plan']);
    expect(run.approvals).toEqual([]);
    expect(permissionOutcome(child)).toEqual({ outcome: { outcome: 'cancelled' } });
  });
});

const update = (child: FakeChild, value: Json): void => child.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-session-1', update: value } });
const say = (child: FakeChild, text: string): void => update(child, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const endTurn = (child: FakeChild, message: Json, result: Json = {}): void => child.send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn', ...result } });
const until = async (check: () => boolean): Promise<void> => { for (let i = 0; !check(); i++) { if (i > 400) throw new Error('Timed out waiting for the fake runtime.'); await new Promise((resolve) => setTimeout(resolve, 5)); } };

describe('Antigravity ACP adapter steering', () => {
  it('keeps the run open under the steering prompt after agy settles the superseded one', async () => {
    const prompts: Json[] = [];
    const { child, run, adapter } = await antigravityHarness({ cli: true, modes: AGY_1_5_MODES, onPrompt: (message, target) => {
      prompts.push(message);
      if (prompts.length === 2) endTurn(target, prompts[0]!);
    } });
    let finished = false;
    const running = adapter.run(run.options).then(() => { finished = true; });
    await until(() => prompts.length === 1);
    expect(adapter.isSteerable!()).toBe(true);
    await adapter.steer!('Focus on errors');
    expect(prompts[1]!.params.prompt).toEqual([{ type: 'text', text: 'Focus on errors' }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(finished).toBe(false);
    say(child, 'Steered reply');
    endTurn(child, prompts[1]!);
    await running;
    expect(run.events).toContainEqual({ type: 'text', text: 'Steered reply' });
    expect(adapter.isSteerable!()).toBe(false);
    await expect(adapter.steer!('late')).rejects.toThrow('no active turn');
  });

  it('keeps the original turn when agy rejects the steering prompt', async () => {
    const prompts: Json[] = [];
    const { child, run, adapter } = await antigravityHarness({ cli: true, modes: AGY_1_5_MODES, onPrompt: (message, target) => {
      prompts.push(message);
      if (prompts.length === 2) target.send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'busy' } });
    } });
    const running = adapter.run(run.options);
    await until(() => prompts.length === 1);
    await expect(adapter.steer!('Focus on errors')).rejects.toThrow('busy');
    expect(adapter.isSteerable!()).toBe(true);
    endTurn(child, prompts[0]!);
    await running;
  });

  it('does not steer the standalone runtime or a turn waiting on a permission decision', async () => {
    const prompts: Json[] = [];
    const legacy = await antigravityHarness({ onPrompt: (message) => { prompts.push(message); } });
    const legacyRun = legacy.adapter.run(legacy.run.options);
    await until(() => prompts.length === 1);
    expect(legacy.adapter.isSteerable!()).toBe(false);
    endTurn(legacy.child, prompts[0]!);
    await legacyRun;

    let decide!: (approved: boolean) => void;
    const waiting = await antigravityHarness({ cli: true, modes: AGY_1_5_MODES, permission: true });
    waiting.run.options.requestApproval = () => new Promise<boolean>((resolve) => { decide = resolve; });
    const waitingRun = waiting.adapter.run(waiting.run.options);
    await until(() => Boolean(decide));
    expect(waiting.adapter.isSteerable!()).toBe(false);
    decide(true);
    await waitingRun;
  });
});

describe('Antigravity ACP adapter executor errors', () => {
  const failure = '\n⚠ agent executor error: generating and executing: model unavailable\n';

  it('fails a turn that agy ends normally after an executor error', async () => {
    const { run, adapter } = await antigravityHarness({ cli: true, modes: AGY_1_5_MODES, onPrompt: (message, child) => { say(child, failure); endTurn(child, message); } });
    await expect(adapter.run(run.options)).rejects.toThrow('could not finish this turn: generating and executing: model unavailable');
  });

  it('keeps the run when the turn continues after the error', async () => {
    const { run, adapter } = await antigravityHarness({ cli: true, modes: AGY_1_5_MODES, onPrompt: (message, child) => { say(child, failure); say(child, 'Recovered'); endTurn(child, message); } });
    await adapter.run(run.options);
    expect(run.events).toContainEqual({ type: 'text', text: 'Recovered' });
    expect(run.events).toContainEqual({ type: 'info', content: expect.stringContaining('model unavailable') });
  });
});

describe('Antigravity ACP adapter compaction', () => {
  const usage = { inputTokens: 10, outputTokens: 5, cachedReadTokens: 100, cachedWriteTokens: 0 };
  async function compactWith(onPrompt: NonNullable<Scenario['onPrompt']>, commands = ['compact'], cli = true) {
    const harness = await antigravityHarness({ cli, modes: AGY_1_5_MODES, onPrompt, commands });
    const { session, settings, signal } = harness.run.options;
    session.providerSessionId = 'agy-session-1';
    return { ...harness, result: await harness.adapter.compact!({ session, settings, signal }) };
  }

  it('resumes the conversation and runs the advertised native command', async () => {
    const { child, result } = await compactWith((message, target) => endTurn(target, message, { usage }));
    expect(result).toMatchObject({ status: 'completed', provider: 'antigravity', error: null });
    expect(child.requestsFor('session/new')).toEqual([]);
    expect(child.requestsFor('session/resume')[0]!.params.sessionId).toBe('agy-session-1');
    expect(child.requestsFor('session/prompt').map((message) => message.params.prompt)).toEqual([[{ type: 'text', text: '/compact' }]]);
  });

  it('does not claim success when agy ends the turn without summarizing', async () => {
    const { result } = await compactWith((message, child) => { say(child, 'Nothing to compact.'); endTurn(child, message); });
    expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('Nothing to compact.') });
  });

  it('sends no prompt when the command is not advertised or the runtime is standalone', async () => {
    const missing = await compactWith(() => undefined, ['plan']);
    expect(missing.result.status).toBe('unsupported');
    expect(missing.child.requestsFor('session/prompt')).toEqual([]);
    const standalone = await compactWith(() => undefined, ['compact'], false);
    expect(standalone.result.status).toBe('unsupported');
    expect(standalone.child.received).toEqual([]);
  });

  it('passes the session threshold, or else the account one, to agy as a percentage', async () => {
    const override = async (session: number | null, account: number | null) => {
      const harness = await antigravityHarness({ cli: true, modes: AGY_1_5_MODES });
      harness.run.options.session.autoCompactionPercent = session;
      harness.run.options.settings.autoCompactPercent = account;
      await harness.adapter.run(harness.run.options);
      return harness.spawnEnv().AGY_CLI_AUTO_COMPACT_OVERRIDE;
    };
    expect(await override(60, 80)).toBe('60%');
    expect(await override(null, 80)).toBe('80%');
    expect(await override(null, null)).toBeUndefined();
  });

  it('keeps agy from updating itself behind a run', async () => {
    const cli = await antigravityHarness({ cli: true, modes: AGY_1_5_MODES });
    await cli.adapter.run(cli.run.options);
    expect(cli.spawnEnv().AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
  });

  it('sums the tokens of a steered run across its prompts', async () => {
    const prompts: Json[] = [];
    const { child, run, adapter } = await antigravityHarness({ cli: true, modes: AGY_1_5_MODES, onPrompt: (message, target) => {
      prompts.push(message);
      if (prompts.length === 2) endTurn(target, prompts[0]!, { usage });
    } });
    const running = adapter.run(run.options);
    await until(() => prompts.length === 1);
    await adapter.steer!('more');
    endTurn(child, prompts[1]!, { usage });
    await running;
    expect(run.events.filter((event) => event.type === 'usage').at(-1)).toEqual({ type: 'usage', inputTokens: 220, outputTokens: 10, costUsd: null });
  });
});
