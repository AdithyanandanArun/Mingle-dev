import { describe, expect, it } from 'vitest';
import type { Approval, Session, SessionRun, Task, ToolCall, UserQuestion, WorkspaceEvent } from '@mingle/contracts';
import { deriveStatusBarState } from './deriveStatusBarState';

const session: Session = {
  id: 'session-1', projectId: 'project-1', name: 'Session', provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high',
  status: 'running', policy: 'supervised', isolated: false, worktreePath: '/tmp/work', branch: null, providerSessionId: null,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', error: null, inputTokens: 0, outputTokens: 0,
  costUsd: null, pinned: false, unread: false,
};
const run: SessionRun = { id: 'run-1', sessionId: session.id, userMessageId: 'message-1', provider: 'claude', model: session.model, status: 'running', startedAt: '2026-01-01T00:00:00Z', finishedAt: null, durationMs: null, toolCount: 0, toolCounts: {} };
const defaults = { session, runs: [run], toolCalls: [] as ToolCall[], tasks: [] as Task[], events: [] as WorkspaceEvent[], approvals: [] as Approval[], questions: [] as UserQuestion[] };

function event(id: number, type: string, payload: Record<string, unknown>, createdAt = `2026-01-01T00:00:0${id}Z`): WorkspaceEvent {
  return { id, projectId: session.projectId, sessionId: session.id, type, summary: 'Progress update', payload, createdAt };
}

describe('deriveStatusBarState', () => {
  it('shows thinking between operations and responding for live output', () => {
    expect(deriveStatusBarState(defaults)).toMatchObject({ primary: 'Thinking…', activity: 'thinking' });
    expect(deriveStatusBarState({ ...defaults, responding: true })).toMatchObject({ primary: 'Responding…', activity: 'response' });
  });

  it.each([
    ['mcp:mingle_browser/browser_open', 'browser', 'Using browser…', 'mingle-browser'],
    ['mcp__mingle_browser__browser_click', 'other', 'Using browser…', 'mingle-browser'],
    ['mingle_browser_browser_snapshot', 'browser', 'Using browser…', 'mingle-browser'],
    ['playwright_navigate', 'browser', 'Using browser…', 'browser'],
    ['shell', 'command', 'Running a command…', 'command'],
    ['web_search', 'search', 'Searching the web…', 'search'],
    ['Read', 'file', 'Reading files…', 'read'],
    ['Grep', 'file', 'Searching files…', 'search'],
    ['apply_patch', 'file', 'Editing files…', 'edit'],
    ['mcp:mingle_subagents/mingle_subagent_start', 'other', 'Starting a subagent…', 'subagent'],
    ['agent:spawn_agent', 'agent', 'Starting a subagent…', 'subagent'],
    ['agent:wait', 'other', 'Waiting for subagents…', 'subagent'],
    ['mcp:mingle_memory/mingle_memory_search', 'other', 'Using project memory…', 'memory'],
    ['mcp:mingle_team/team_send', 'agent', 'Coordinating with agents…', 'team'],
    ['mcp:example/tool', 'other', 'Using a tool…', 'tool'],
  ] as const)('labels %s from its active tool record', (name, category, primary, activity) => {
    expect(deriveStatusBarState({ ...defaults, toolCalls: [toolCall('tool', name, category)] })).toMatchObject({ primary, activity });
  });

  it('uses the latest live operation while retaining reported progress and ignoring stale or child activity', () => {
    const browser = { ...toolCall('browser', 'mcp:mingle_browser/browser_open', 'browser'), startedAt: '2026-01-01T00:00:02Z' };
    const command = { ...toolCall('command', 'shell', 'command'), startedAt: '2026-01-01T00:00:01Z' };
    const events = [event(3, 'session.progress.status', { runId: run.id, status: { step: 'Check the page', detail: 'Testing the Example workspace' } })];
    const toolCalls = [
      browser, command,
      { ...browser, id: 'old', runId: 'old-turn', startedAt: '2026-01-01T00:00:03Z' },
      { ...browser, id: 'child', parentProviderId: 'native-child', startedAt: '2026-01-01T00:00:04Z' },
      { ...toolCall('progress', 'mcp:mingle_progress/mingle_status_set', 'other'), startedAt: '2026-01-01T00:00:05Z' },
    ];
    expect(deriveStatusBarState({ ...defaults, events, toolCalls })).toMatchObject({
      primary: 'Check the page', secondary: 'Testing the Example workspace · Using browser…',
      live: { primary: 'Using browser…', activity: 'mingle-browser' },
    });
    expect(deriveStatusBarState({ ...defaults, events, toolCalls: [{ ...browser, status: 'completed' }] })).toMatchObject({
      primary: 'Check the page', activity: 'progress', live: { primary: 'Thinking…', activity: 'thinking' },
    });
  });

  it('uses a readable tool description when the agent has not posted a status', () => {
    const call = toolCall('shell', 'shell', 'command');
    expect(deriveStatusBarState({ ...defaults, toolCalls: [{ ...call, summary: 'Checking the TypeScript build' }] }))
      .toMatchObject({ primary: 'Checking the TypeScript build', live: { primary: 'Running a command…', activity: 'command' } });
    expect(deriveStatusBarState({ ...defaults, toolCalls: [{ ...call, summary: '$ pnpm typecheck' }] })?.primary).toBe('Running a command…');
  });

  it('shows "Waiting for subagent to finish" while an idle agent waits on its delegated subagents', () => {
    const subagent = { id: 'sub-1', parentSessionId: session.id, childSessionId: 'child-1', name: 'a11y-review', provider: 'codex' as const, model: 'gpt-6.1-sol', task: 'Review', status: 'running' as const, requestedBy: 'agent' as const, startedAt: '2026-01-01T00:00:00Z', endedAt: null, resultPreview: null, error: null, resultDelivered: false };
    expect(deriveStatusBarState({ ...defaults, session: { ...session, status: 'idle' }, runs: [{ ...run, status: 'completed' }], delegatedSubagents: [subagent] })).toMatchObject({ primary: 'Waiting for subagent to finish', secondary: '@a11y-review' });
    expect(deriveStatusBarState({ ...defaults, session: { ...session, status: 'idle' }, runs: [{ ...run, status: 'completed' }], delegatedSubagents: [subagent, { ...subagent, id: 'sub-2', name: 'store-tests' }] })).toMatchObject({ primary: 'Waiting for 2 subagents to finish' });
  });
  it('prioritizes the active run explicit status and its detail/progress', () => {
    const result = deriveStatusBarState({ ...defaults, events: [event(1, 'session.progress.status', { runId: run.id, status: { step: 'Inspecting routes', detail: 'Tracing request handling', progress: { current: 2, total: 5 } } })] });
    expect(result).toMatchObject({ primary: 'Inspecting routes', secondary: 'Step 2 of 5 · Tracing request handling', running: true, live: { primary: 'Thinking…', activity: 'thinking' } });
  });

  it('keeps an upcoming checklist task visible during a tool call without a title', () => {
    const toolCalls = [toolCall('tool', 'shell', 'command')];
    const events = [event(1, 'session.progress.plan', { steps: [{ title: 'Verify the patch', status: 'pending' }] })];
    expect(deriveStatusBarState({ ...defaults, events, toolCalls })).toMatchObject({
      primary: 'Verify the patch', activity: 'plan', live: { primary: 'Running a command…', activity: 'command' },
    });
  });

  it('shows a durable Mingle plan checklist and its active step after the run ends', () => {
    const result = deriveStatusBarState({ ...defaults, session: { ...session, status: 'idle' }, runs: [{ ...run, status: 'completed' }], events: [event(1, 'session.progress.plan', { planId: 'mingle-status:session-1', steps: [
      { id: 'one', title: 'Read the routes', status: 'done' }, { id: 'two', title: 'Add the event', status: 'in_progress' }, { id: 'three', title: 'Verify the UI', status: 'pending' },
    ] })] });
    expect(result).toMatchObject({ primary: 'Add the event', secondary: 'Step 2 of 3', running: false, steps: [{ status: 'done' }, { status: 'in_progress' }, { status: 'pending' }] });
  });

  it('falls back to the latest provider task plan when no Mingle plan is newer', () => {
    const task: Task = { id: 'task-1', projectId: session.projectId, title: 'Update native plan', description: '', acceptanceCriteria: '', sessionId: session.id,
      dependsOn: [], status: 'running', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:01Z', source: { kind: 'provider', key: 'provider:session:run:run-1:claude-todos:root:task-1', providerId: 'task-1', runId: run.id, reportedStatus: 'in_progress' } };
    expect(deriveStatusBarState({ ...defaults, tasks: [task] })).toMatchObject({ primary: 'Update native plan', secondary: 'Step 1 of 1' });
  });

  it('shows running subagent names and keeps completed team tools out of the list', () => {
    const calls = [
      { ...toolCall('task-1', 'Task', 'agent'), input: JSON.stringify({ description: 'Explore routes' }) },
      { ...toolCall('team-1', 'mcp:mingle_team/team_send', 'agent'), status: 'completed' as const },
    ];
    expect(deriveStatusBarState({ ...defaults, toolCalls: calls })).toMatchObject({ primary: 'Waiting for subagent to finish', secondary: 'Explore routes' });
  });

  it('does not count provider thinking activity as a native subagent', () => {
    const calls = [toolCall('think', 'think', 'agent')];
    expect(deriveStatusBarState({ ...defaults, runs: [{ ...run, provider: 'opencode' }], toolCalls: calls }))
      .toMatchObject({ primary: 'Thinking…', activity: 'thinking' });
  });

  it('uses waiting approval and question messages when no explicit plan activity is reported', () => {
    const waiting = { ...session, status: 'waiting' as const };
    expect(deriveStatusBarState({ ...defaults, session: waiting, approvals: [{ id: 'approval-1', sessionId: session.id, tool: 'edit', description: '', input: {}, status: 'pending', createdAt: '' }] })).toMatchObject({ primary: 'Waiting for approval' });
    expect(deriveStatusBarState({ ...defaults, session: waiting, questions: [{ id: 'question-1', sessionId: session.id, runId: run.id, provider: 'claude', tool: 'AskUserQuestion', status: 'pending', questions: [{ id: 'q', question: 'Which one?', options: [], multiSelect: false, allowOther: false, secret: false }], createdAt: '', resolvedAt: null }] as UserQuestion[] })).toMatchObject({ primary: 'Waiting for your answer' });
  });

  it('reports group agent waits and hides a completed idle plan', () => {
    expect(deriveStatusBarState({ ...defaults, session: { ...session, status: 'idle' }, runs: [], waitingAgents: [{ name: '@worker', running: true }] })).toMatchObject({ primary: 'Waiting on 1 agent', secondary: '@worker' });
    expect(deriveStatusBarState({ ...defaults, session: { ...session, status: 'idle' }, runs: [{ ...run, status: 'completed' }], events: [event(1, 'session.progress.plan', { steps: [{ title: 'Done', status: 'done' }] })] })).toBeNull();
  });

  it('keeps questions visible even while idle and prioritizes them over stale progress', () => {
    const question: UserQuestion = { id: 'question-1', sessionId: session.id, runId: run.id, provider: 'claude', tool: 'AskUserQuestion', status: 'pending', questions: [{ id: 'q', question: 'Which one?', options: [], multiSelect: false, allowOther: true, secret: false }], createdAt: '', resolvedAt: null };
    const events = [event(1, 'session.progress.status', { runId: run.id, status: { step: 'Inspecting routes' } }), event(2, 'session.progress.plan', { steps: [{ title: 'Inspect routes', status: 'in_progress' }] })];
    expect(deriveStatusBarState({ ...defaults, events, questions: [question] })?.primary).toBe('Waiting for your answer');
    expect(deriveStatusBarState({ ...defaults, session: { ...session, status: 'idle' }, runs: [], questions: [question] })?.primary).toBe('Waiting for your answer');
  });

  it('does not resurrect activity for delivered results or completed children', () => {
    const child = { id: 'sub-1', parentSessionId: session.id, childSessionId: 'child-1', name: 'review', provider: 'claude' as const, model: session.model, task: 'Review', status: 'completed' as const, requestedBy: 'agent' as const, startedAt: '', endedAt: '', resultPreview: 'Done', error: null, resultDelivered: true };
    expect(deriveStatusBarState({ ...defaults, session: { ...session, status: 'idle' }, runs: [], delegatedSubagents: [child] })).toBeNull();
    const events = [event(1, 'session.progress.plan', { steps: [{ title: 'Review current work', status: 'in_progress' }] })];
    expect(deriveStatusBarState({ ...defaults, session: { ...session, status: 'idle' }, runs: [], events, delegatedSubagents: [child] })?.primary).toBe('Review current work');
  });
});

function toolCall(id: string, name: string, category: ToolCall['category']): ToolCall {
  return { id, runId: run.id, sessionId: session.id, providerId: id, parentProviderId: null, name, category, status: 'running', summary: '', command: null,
    input: '{}', output: '', cwd: null, exitCode: null, processId: null, startedAt: '', finishedAt: null, durationMs: null };
}
