import { z } from 'zod';
import { GroupDefaultsSchema } from './groups';
import { AttachmentIdsSchema } from './attachments';
import { MessageContextRefsSchema } from './message-context';

import { ProviderSchema, PolicySchema, EffortSchema, ServiceTierSchema } from './provider-config';
import type { Provider, Policy, Effort } from './provider-config';
import type { ContextCompactionResult } from './resilience';
export * from './provider-config';
export * from './provider-updates';
export * from './app-update';
export * from './provider-account-usage';
export * from './session-workflow';
export * from './session-snapshot';
export * from './run-review';
export type SessionStatus = 'idle' | 'running' | 'waiting' | 'interrupted' | 'error';
export type TaskStatus = 'backlog' | 'ready' | 'running' | 'blocked' | 'review' | 'done';
export interface Project { id: string; name: string; path: string; createdAt: string; isExample: boolean }
export interface Session {
  /** Automatic titles may be assigned from a human request; manual names always win. */
  nameSource?: 'automatic' | 'manual';
  id: string; projectId: string; name: string; provider: Provider; model: string; effort: Effort;
  status: SessionStatus; policy: Policy; serviceTier?: string; isolated: boolean; worktreePath: string; branch: string | null;
  /** True while the active native provider turn accepts steering input. */
  steerable?: boolean;
  /** Set on a child session that runs a delegated subagent for another session. */
  parentSessionId?: string | null;
  providerSessionId: string | null; createdAt: string; updatedAt: string; error: string | null;
  handoffFromProvider?: Provider | null; handoffFromModel?: string | null; handoffPendingAt?: string | null;
  isolationNotice?: string;
  /** Latest native estimate of context occupancy for this provider conversation. */
  contextUsage?: SessionContextUsage;
  /** Pause this session to compact at this occupancy, or use provider defaults when unset. */
  autoCompactionPercent?: number | null;
  inputTokens: number; outputTokens: number; costUsd: number | null;
  pinned: boolean; unread: boolean;
}
export const SessionAutoCompactionSchema = z.object({ percent: z.number().int().min(1).max(100).nullable() }).strict();
export interface SessionContextUsage {
  usedTokens: number; contextWindow: number | null; estimated: boolean; source: string; updatedAt: string;
  provider: Provider; model: string; providerSessionId: string | null;
}
export type RunStatus = 'running' | 'completed' | 'failed' | 'interrupted';
export type ToolCategory = 'command' | 'browser' | 'search' | 'file' | 'agent' | 'other';
export type ToolStatus = 'running' | 'completed' | 'failed' | 'interrupted';
export interface SessionRun {
  id: string; sessionId: string; userMessageId: string; provider: Provider; model: string;
  status: RunStatus; startedAt: string; finishedAt: string | null; durationMs: number | null;
  /** When the user asked for this run to stop. Present once Stop is acknowledged, before the provider necessarily exits. */
  stopRequestedAt?: string;
  toolCount: number; toolCounts: Partial<Record<ToolCategory, number>>;
  changes?: RunChangesSummary | null;
}
export interface RunChangedFile {
  path: string; status: 'A' | 'M' | 'D' | 'T'; additions: number | null; deletions: number | null; binary: boolean;
}
/** Saved net workspace edits between this run's start and end; unknown historical runs have no summary. */
export interface RunChangesSummary {
  status: 'available' | 'unavailable'; capturedAt: string;
  fileCount: number; files: RunChangedFile[]; additions: number; deletions: number;
  truncated: boolean; notices: string[];
}
export interface RunChanges { summary: RunChangesSummary; diff: string; diffTruncated: boolean }
/** One provider tool invocation, updated throughout its lifecycle rather than duplicated for start/result. */
export interface ToolCall {
  id: string; runId: string; sessionId: string; providerId: string; parentProviderId: string | null;
  name: string; category: ToolCategory; status: ToolStatus; summary: string; command: string | null;
  /** In a bootstrap or session snapshot `input`/`output` may be a bounded preview; see `preview`. */
  input: string; output: string;
  /** True when capture itself kept only the end of what the tool produced (the stored record is already clipped). Independent of `preview`. */
  outputTruncated?: boolean; cwd: string | null; exitCode: number | null; processId: string | null;
  startedAt: string; finishedAt: string | null; durationMs: number | null;
  /** Rises with every stored change to this record (any field). Orders versions of one call; 0 for records stored before revisions. */
  revision?: number;
  /** The `revision` at which `input` or `output` last changed. A fetched full copy stays current while this value is unchanged. */
  contentRevision?: number;
  /** Present only when `input` (first characters) and `output` (last characters) were shortened for transport; gives the stored lengths. Absent means the copy is complete. */
  preview?: { inputChars: number; outputChars: number };
  /** Assistant text emitted by a provider-owned child agent; retained on its spawning call. */
  subagentMessages?: SubagentMessage[];
}
export interface SubagentMessage { id: string; content: string; createdAt: string }
/** Provider-supplied fields; host assigns durable IDs and timestamps. Missing fields retain their previous value. */
export interface ToolActivity {
  id: string; name: string; category: ToolCategory; status: ToolStatus;
  parentId?: string | null; summary?: string; command?: string | null; input?: string; output?: string;
  cwd?: string | null; exitCode?: number | null; processId?: string | null; durationMs?: number | null;
}
/**
 * Server-owned provenance for a delegated subagent's result handed back to its parent. Clients can never set it: client
 * message bodies are strict and have no `kind`. Chat and queue views hide these; the child session and the subagent
 * record remain the place to inspect the result.
 */
export const SUBAGENT_RESULT_KIND = 'subagent-result';
export interface Message { id: string; sessionId: string; role: 'user' | 'assistant' | 'system' | 'tool'; content: string; createdAt: string; /** Server-assigned provenance such as `subagent-result`; never copied from client input. */ kind?: string; runId?: string;
  /** The client request ID this stored user message was accepted under, so a replayed send resolves to it. */
  clientRequestId?: string; attachments?: import('./attachments').AttachmentRef[]; contextRefs?: import('./message-context').MessageContextRef[] }
export interface QueuedMessage {
  /** The client request ID this queued item was accepted under; a replay resolves to this item or to the message it started. */
  clientRequestId?: string;
  id: string; sessionId: string; content: string; intent: 'normal' | 'plan'; memory?: 'exclude'; skills: string[]; attachmentIds: string[]; contextRefs: import('./message-context').MessageContextRef[]; createdAt: string;
  /** Server-owned: `subagent-result` marks an internal delegated-subagent result that the queue view should hide. */
  kind?: 'subagent-result';
  /** Server-owned: the DelegatedSubagent whose result this internal queued item carries. */
  subagentId?: string;
  /**
   * Server-owned: the user asked for this item to be sent now and its replacement run is not durable yet. The item stays
   * queued (and is never lost) until the run's insertion consumes it; edit, delete and send-now reject it while set.
   */
  dispatching?: true;
}
export interface Task { id: string; projectId: string; title: string; description: string; acceptanceCriteria: string; sessionId: string | null; dependsOn: string[]; status: TaskStatus; createdAt: string; updatedAt: string; source?: import('./project-context').TaskSource }
export interface WorkspaceEvent { id: number; projectId: string | null; sessionId: string | null; type: string; summary: string; payload: Record<string, unknown>; createdAt: string }
export interface Approval { id: string; sessionId: string; tool: string; description: string; input: Record<string, unknown>; status: 'pending' | 'approved' | 'denied'; createdAt: string }
export interface ProviderModel {
  id: string; name: string;
  aliases?: string[];
  reasoningEfforts?: { id: string; label: string; description?: string }[];
  defaultReasoningEffort?: string;
  serviceTiers?: { id: string; name: string; description?: string }[];
  defaultServiceTier?: string;
  policies?: Policy[];
  /** Native input modalities when the provider reports them per model (for example `text`, `image`). Absent means unreported. */
  inputModalities?: string[];
}
export interface ProviderInfo {
  id: Provider; name: string; available: boolean; version: string | null; executable: string | null; reason: string | null; models: ProviderModel[]; policies?: Policy[];
  /** Whether model capabilities are a live native catalog or unavailable; absent on providers with other discovery flows. */
  modelDiscovery?: { status: 'reported' | 'unavailable'; source: 'native-sdk' | 'native-app-server'; reason?: string };
  /** Native input transport capabilities; ACP values are negotiated during discovery and SDK values describe its supported content API. A model modality, when reported, takes precedence. */
  promptCapabilities?: { image: boolean; embeddedContext: boolean };
}
/** Installation is explicit and separate from provider authentication and model execution. */
export interface AntigravityInstallState {
  supported: boolean; version: string;
  state: 'not-installed' | 'installing' | 'installed' | 'error';
  executable: string | null; error: string | null;
}
export interface AntigravityAuthState {
  state: 'idle' | 'authenticating' | 'authenticated' | 'error'; error: string | null;
  phase?: 'starting' | 'waiting-for-browser' | 'loading-models';
  /** Native Google login URL, held only in memory while browser authentication is pending. */
  authorizationUrl?: string;
  browserError?: string;
}
export interface ProviderCommand {
  id: string; name: string; description: string; argumentHint?: string;
  /** `relay` is retained only to read catalog provenance stored before the Mingle rename. */
  source: 'provider' | 'project' | 'user' | 'relay'; kind: 'prompt' | 'action';
}
export interface ProviderSkill {
  id: string; name: string; description: string; path?: string;
  source: 'provider' | 'project' | 'user'; enabled: boolean;
}
export interface ProviderCatalog { commands: ProviderCommand[]; skills: ProviderSkill[]; warnings: string[] }
export interface UsageWindow {
  id: string; label: string; scope?: string;
  usedPercent: number | null; remainingPercent: number | null;
  resetAt: string | null; windowMinutes: number | null;
}
export interface UsageCredits {
  balance: string | null; unit: string | null; unlimited: boolean | null; resetAt: string | null;
}
export interface UsageResetGrant {
  id: string; label: string; expiresAt: string | null; grantedAt: string | null;
}
export interface ProviderUsage {
  provider: Provider; fetchedAt: string; status: 'available' | 'partial' | 'unavailable'; plan: string | null;
  windows: UsageWindow[]; credits: UsageCredits | null;
  resets: { available: number | null; grants: UsageResetGrant[]; detailsKnown: boolean; replenishesAt: string | null } | null;
  notices: string[];
}
/** Account quota snapshots for the local device, independent of any conversation. */
export interface UsageOverviewRow {
  provider: Provider;
  usage: ProviderUsage | null;
  refreshing: boolean;
}
export interface SessionUsage extends ProviderUsage {
  session: { id: string; inputTokens: number; outputTokens: number; costUsd: number | null };
}
/** Local provider history metadata. Native IDs are resolved again before import. */
export interface ExternalConversation {
  provider: Provider; id: string; title: string; directory: string | null;
  updatedAt: string | null; createdAt: string | null; model: string | null;
  importedSessionId?: string; unavailableReason?: string;
}
export interface ExternalConversationList { conversations: ExternalConversation[]; nextCursor: string | null; notices: string[] }
export interface ExternalConversationMessage { role: Message['role']; content: string; createdAt: string | null }
export interface ExternalConversationDetails {
  conversation: ExternalConversation; messages: ExternalConversationMessage[]; truncated: boolean; notices: string[];
}
export interface ImportConversationResult { session: Session; project: Project; alreadyImported: boolean; notices: string[] }
export interface ConversationListOptions { directory?: string; cursor?: string }
export const ConversationIdSchema = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
export const ImportConversationSchema = z.object({ provider: ProviderSchema, conversationId: ConversationIdSchema }).strict();
export interface AppSettings {
  defaultProvider: Provider; defaultCodexModel: string; defaultClaudeModel: string; defaultEffort: Effort; defaultIsolated: boolean;
  defaultAntigravityModel?: string; defaultOpencodeModel?: string;
  defaultPolicy: Policy; defaultServiceTier?: string; theme: 'dark' | 'light'; fontSize?: number;
  claudeExecutable: string; codexExecutable: string;
  antigravityExecutable?: string; opencodeExecutable?: string;
  groupDefaults?: import('./groups').GroupDefaults;
  autoResumeOnRestart?: boolean;
  autoCompactPercent?: number | null;
  onboardingCompletedVersion?: number;
  browserAgentEnabled?: boolean; browserExecutable?: string;
  browserDefaultMode?: 'embedded' | 'managed' | 'existing'; browserExistingSourceId?: string; browserCdpEndpoint?: string;
}
export interface Bootstrap {
  /** Explicit, bounded autonomous goals for standalone root sessions. */
  workflows?: import('./session-workflow').SessionWorkflow[];
  /** Last project selected on this device, independent of the desktop's changing loopback origin. */
  lastProjectId?: string | null;
  projects: Project[]; sessions: Session[]; messages: Message[]; queuedMessages?: QueuedMessage[]; delegatedSubagents?: import('./delegated-subagents').DelegatedSubagent[]; tasks: Task[]; events: WorkspaceEvent[]; approvals: Approval[]; plans: import('./planning').SessionPlan[]; questions: import('./planning').UserQuestion[]; providers: ProviderInfo[]; settings: AppSettings; version: string; runs: SessionRun[]; toolCalls: ToolCall[]; groups?: import('./groups').GroupSnapshot[] }
export interface GitFile { path: string; status: string }
export interface GitStatus { branch: string; files: GitFile[]; diff: string; isRepo: boolean }
export interface FileEntry { path: string; name: string; type: 'file' | 'directory' }
export interface LocalDirectory { name: string; path: string; symlink: boolean }
export interface DirectoryListing {
  path: string; displayPath: string; parentPath: string | null; homePath: string;
  separator: string; platform: string; directories: LocalDirectory[];
  roots: { name: string; path: string }[]; canSelect: boolean; canCreateWithin?: boolean; truncated: boolean;
}
export const NewProjectSchema = z.object({
  name: z.string().trim().min(1).max(100), parentPath: z.string().min(1).max(4096),
}).strict();
export const CloneProjectSchema = z.object({
  url: z.string().trim().min(1).max(2048), name: z.string().trim().min(1).max(100), parentPath: z.string().min(1).max(4096),
}).strict();
export type ServerEvent =
  | { type: 'state.changed'; event?: WorkspaceEvent; scope?: import('./session-snapshot').StateChangeScope }
  | { type: 'browser.opened'; sessionId: string; tabId: string }
  | { type: 'browser.changed'; sessionId?: string }
  | { type: 'session.delta'; sessionId: string; messageId: string; delta: string; offset?: number }
  | { type: 'terminal.ready'; terminalId: string; requestId?: string }
  | { type: 'terminal.error'; message: string; requestId?: string }
  | { type: 'terminal.output'; terminalId: string; data: string }
  | { type: 'terminal.exit'; terminalId: string; exitCode: number };
export type ClientEvent =
  | { type: 'terminal.start'; projectId: string; sessionId?: string; cols: number; rows: number; requestId?: string }
  | { type: 'terminal.input'; terminalId: string; data: string }
  | { type: 'terminal.resize'; terminalId: string; cols: number; rows: number }
  | { type: 'terminal.stop'; terminalId: string };

export const CreateProjectSchema = z.object({ name: z.string().trim().min(1).max(100), path: z.string().min(1).max(4096) });
export const UpdateProjectSchema = z.object({ name: z.string().trim().min(1).max(100) }).strict();
export const CreateSessionSchema = z.object({
  projectId: z.string().min(1), name: z.string().trim().min(1).max(100).optional(), provider: ProviderSchema.optional(),
  model: z.string().trim().min(1).max(150).optional(), effort: EffortSchema.optional(),
  policy: PolicySchema.optional(), serviceTier: ServiceTierSchema.optional(), isolated: z.boolean().optional(),
});
export const UpdateSessionSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(), provider: ProviderSchema.optional(),
  model: z.string().trim().min(1).max(150).optional(), effort: EffortSchema.optional(), policy: PolicySchema.optional(), serviceTier: ServiceTierSchema.optional(),
  pinned: z.boolean().optional(), unread: z.boolean().optional(),
}).strict().refine((patch) => Object.keys(patch).length > 0, 'Supply a session setting to update');
/** Client-generated per-send identity. Retries reuse it; the server replays the original acknowledgment for an identical payload. */
export const ClientRequestIdSchema = z.string().min(8).max(100).regex(/^[A-Za-z0-9_-]+$/);
/** Strict on purpose: no `kind` field, so a client cannot forge server-owned provenance such as `SUBAGENT_RESULT_KIND`. */
export const SendMessageSchema = z.object({
  content: z.string().trim().max(100_000).default(''), intent: z.enum(['normal', 'plan']).default('normal'), memory: z.enum(['exclude']).optional(), skills: z.array(z.string().min(1).max(4096)).max(20).optional(),
  /** Persist for the next turn even if this provider currently accepts steering. */
  queueOnly: z.boolean().optional(),
  attachmentIds: AttachmentIdsSchema.optional(),
  contextRefs: MessageContextRefsSchema.optional(),
  clientRequestId: ClientRequestIdSchema.optional(),
}).strict().refine((body) => body.content.length > 0 || (body.attachmentIds?.length ?? 0) > 0, { message: 'Write a message or attach a file', path: ['content'] });
export const CreateTaskSchema = z.object({ projectId: z.string().min(1), title: z.string().trim().min(1).max(200), description: z.string().max(20_000).default(''), acceptanceCriteria: z.string().max(10_000).default(''), sessionId: z.string().nullable().default(null), dependsOn: z.array(z.string()).max(100).default([]) });
export const UpdateTaskSchema = z.object({ title: z.string().trim().min(1).max(200).optional(), description: z.string().max(20_000).optional(), acceptanceCriteria: z.string().max(10_000).optional(), sessionId: z.string().nullable().optional(), dependsOn: z.array(z.string()).max(100).optional(), status: z.enum(['backlog', 'ready', 'running', 'blocked', 'review', 'done']).optional() });
export const HandoffSchema = z.object({ fromSessionId: z.string().min(1), toSessionId: z.string().min(1), taskId: z.string().optional(), path: z.string().min(1).max(4096), revision: z.string().trim().min(1).max(100), note: z.string().max(10_000).default('') });
export const UpdateSettingsSchema = z.object({
  defaultProvider: ProviderSchema.optional(), defaultCodexModel: z.string().trim().min(1).max(150).optional(),
  defaultClaudeModel: z.string().trim().min(1).max(150).optional(), defaultEffort: EffortSchema.optional(),
  defaultAntigravityModel: z.string().trim().min(1).max(150).optional(), defaultOpencodeModel: z.string().trim().min(1).max(150).optional(),
  defaultIsolated: z.boolean().optional(),
  defaultPolicy: PolicySchema.optional(), defaultServiceTier: ServiceTierSchema.optional(), theme: z.enum(['dark', 'light']).optional(),
  fontSize: z.number().int().min(12).max(18).optional(),
  claudeExecutable: z.string().max(4096).optional(), codexExecutable: z.string().max(4096).optional(),
  antigravityExecutable: z.string().max(4096).optional(), opencodeExecutable: z.string().max(4096).optional(),
  groupDefaults: z.lazy(() => GroupDefaultsSchema).optional(),
  autoCompactPercent: z.number().int().min(1).max(95).nullable().optional(),
  autoResumeOnRestart: z.boolean().optional(),
  onboardingCompletedVersion: z.number().int().min(1).max(1).optional(),
  browserAgentEnabled: z.boolean().optional(), browserExecutable: z.string().max(4096).optional(),
  browserDefaultMode: z.enum(['embedded', 'managed', 'existing']).optional(), browserExistingSourceId: z.string().max(200).optional(),
  browserCdpEndpoint: z.string().max(2048).optional(),
});
export const ApprovalDecisionSchema = z.object({ decision: z.enum(['approved', 'denied']) });

// Provider boundary: implemented independently from persistence and transport.
export interface RunOptions {
  /** Attachments staged privately for this run only. Adapters send images natively and reference other files by path. */
  attachments?: import('./attachments').RunAttachment[];
  /**
   * An explicit native command or skill. `prompt` is then the exact provider-native user text (leading `/command` or `$skill`);
   * `context` carries team instructions that must travel through the provider's own context mechanism instead of the text.
   */
  invocation?: import('./attachments').NativeInvocation;
  context?: string;
  /** Native read-only planning intent; adapters must reject it unless the runtime provides a real plan mode. */
  intent?: 'normal' | 'plan';
  teamMcp?: import('./groups').TeamMcpConnection; progressMcp?: import('./progress').ProgressMcpConnection; subagentMcp?: import('./progress').ProgressMcpConnection; memoryMcp?: import('./project-memory').MemoryMcpConnection; providerTaskState?: import('./project-context').ProviderTaskPlan['steps']; session: Session; prompt: string; skills?: ProviderSkill[]; browserMcp?: import('./browser').BrowserMcpConnection; signal: AbortSignal; onEvent: (event: AdapterEvent) => void; requestApproval: (request: { tool: string; description: string; input: Record<string, unknown> }) => Promise<boolean>; requestUserInput?: (request: import('./planning').NativeUserInputRequest) => Promise<import('./planning').UserInputAnswers | null>; settings: AppSettings }
export type AdapterEvent =
  | ({ type: 'task.plan' } & import('./project-context').ProviderTaskPlan)
  | ({ type: 'session.plan' } & import('./planning').SessionPlanProposal)
  | { type: 'session'; providerSessionId: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; content: string }
  | { type: 'tool.activity'; activity: ToolActivity }
  | { type: 'tool.output'; id: string; delta: string }
  | { type: 'subagent.text'; parentId: string; messageId: string; text: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number; costUsd: number | null }
  | { type: 'context.usage'; usedTokens: number; contextWindow: number | null; estimated: boolean; source: string }
  | { type: 'context.reset' }
  | { type: 'info'; content: string };
export interface AgentAdapter {
  run(options: RunOptions): Promise<void>;
  /** Appends user text to the active native provider turn when supported. */
  steer?(text: string): Promise<void>;
  isSteerable?(): boolean;
  /** Explicit native context compaction, when supported; unsupported runtimes leave history untouched. */
  compact?(options: { session: Session; settings: AppSettings; signal: AbortSignal; onContextEvent?: (event: Extract<AdapterEvent, { type: "context.usage" | "context.reset" }>) => void }): Promise<ContextCompactionResult>;
}

/**
 * Merge a text chunk at its absolute offset. A bootstrap snapshot may already contain some or all of it.
 * null means the client has a gap and must fetch a current snapshot rather than invent missing text.
 */
export { mergeTextDelta } from './stream';
export * from './browser';
export * from './delegated-subagents';

export * from './repository';
export * from './project-context';

export * from './groups';
export * from './resilience';
export * from './attachments';
export * from './message-context';
export * from './native-actions';
export * from './account';
export * from './planning';
export * from './teams';
export * from './remote-execution';
export * from './remote-git';
export * from './devices';

export * from './project-collaboration';
export * from './team-chat';
export * from './team-orchestration';
export * from './progress';
export * from './progress-board';
export * from './project-memory';
export * from './remote-access';
