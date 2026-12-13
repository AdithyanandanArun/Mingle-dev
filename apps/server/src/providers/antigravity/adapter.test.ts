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
}

async function fakeRuntime(directory: string): Promise<string> {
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

function runtimeProtocol({ http = true, modes = LEGACY_MODES, permission = false }: Scenario): NonNullable<FakeChildOptions['onMessage']> {
  let configOptions: Record<string, unknown>[] = [
    { id: 'model', category: 'model', currentValue: 'gemini-3.8-flash', options: [{ value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] },
    { id: 'mode', category: 'mode', currentValue: 'default', options: modes.map((value) => ({ value })) },
  ];
  let promptId: number | string | undefined;
  return (message: Json, child: FakeChild) => {
    // Responses to server requests carry no method; the prompt completes only once the permission answer is written.
    if (message.method === undefined) {
      if (message.id === PERMISSION_ID && promptId !== undefined) child.send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
      return;
    }
    switch (message.method) {
      case 'initialize':
        child.send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentInfo: { name: 'antigravity-acp', version: '1.4.1' }, agentCapabilities: { mcpCapabilities: { http } } } });
        break;
      case 'session/new':
        child.send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'agy-session-1', configOptions } });
        break;
      case 'session/set_config_option':
        configOptions = configOptions.map((option) => option.id === message.params.configId ? { ...option, currentValue: message.params.value } : option);
        child.send({ jsonrpc: '2.0', id: message.id, result: { configOptions } });
        break;
      case 'session/prompt':
        promptId = message.id;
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
  const executable = await fakeRuntime(directory);
  const run = makeRun({ session: { provider: 'antigravity', model: 'default', effort: 'none', policy: scenario.policy ?? 'supervised' }, approve: () => scenario.approve ?? true });
  run.options.settings.antigravityExecutable = executable;
  run.options.progressMcp = { url: 'http://127.0.0.1:4310/api/progress/mcp', token: TOKEN };
  if (scenario.plan) run.options.intent = 'plan';
  const child = new FakeChild({ onMessage: runtimeProtocol(scenario) });
  const adapter = createAntigravityAdapter({
    env: { PATH: '/usr/bin', HOME: directory, XDG_CACHE_HOME: directory, MINGLE_DATA_DIR: directory },
    spawn: () => child,
    timeoutMs: 1_500,
  });
  return { child, run, adapter };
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
