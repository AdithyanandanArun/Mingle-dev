import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { MinglePlanUpdateSchema, MingleRequestUserInputSchema, MingleStatusSetSchema, WorkflowFinishSchema } from '@mingle/contracts';
import type { MinglePlanUpdate, MingleStatusSet, NativeUserInputRequest, ProgressMcpConnection, Session, UserInputAnswers, WorkflowFinish } from '@mingle/contracts';
import type { Store } from './store.ts';
import { errorMessage, redactSecrets, truncate } from './util.ts';

interface Binding {
  runId: string;
  session: Session;
  signal: AbortSignal;
  isLive: () => boolean;
  setStatus: (status: MingleStatusSet) => void;
  updatePlan: (plan: MinglePlanUpdate) => void;
  /** Present only for a run bound to an active workflow; its absence hides the finish tool entirely. */
  finishWorkflow?: (report: WorkflowFinish) => void;
  requestUserInput?: (request: NativeUserInputRequest) => Promise<UserInputAnswers | null>;
  readOnly?: boolean;
  revoked: boolean;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const STATUS_INSTRUCTIONS = 'mingle_status_set updates the live status line at the bottom of the chat. During multi-step work, set a short, specific phrase describing your current work and update it when the work changes.';
const FINISH_INSTRUCTIONS = 'mingle_workflow_finish records your own report for this bounded goal (complete, blocked or needs_human). It is your claim, not a verification; Mingle applies it only after this turn ends normally.';
const PLAN_INSTRUCTIONS = 'mingle_plan_update replaces the checklist in the chat’s live status. Keep steps concise and update their statuses as work changes.';

/** Run-scoped local MCP tools for durable, user-visible progress. */
export class ProgressMcpBridge {
  private readonly bindings = new Map<string, Binding>();

  constructor(private readonly store: Store, private readonly getPort: () => number, private readonly getHost: () => string = () => '127.0.0.1') {}

  create(input: {
    runId: string; session: Session; signal: AbortSignal; isLive: () => boolean;
    setStatus: (status: MingleStatusSet) => void; updatePlan: (plan: MinglePlanUpdate) => void;
    finishWorkflow?: (report: WorkflowFinish) => void;
    requestUserInput?: (request: NativeUserInputRequest) => Promise<UserInputAnswers | null>;
    readOnly?: boolean;
  }): ProgressMcpConnection {
    if (this.bindings.size >= 256) throw new Error('Too many active progress tool connections');
    const token = randomBytes(32).toString('base64url');
    this.bindings.set(hash(token), { ...input, revoked: false });
    const configuredHost = this.getHost();
    const host = ['localhost', '127.0.0.1', '::1'].includes(configuredHost) ? configuredHost : '127.0.0.1';
    return { url: `http://${host === '::1' ? `[${host}]` : host}:${this.getPort()}/api/progress/mcp`, token };
  }

  revoke(runId: string): void {
    for (const [key, binding] of this.bindings) if (binding.runId === runId) {
      binding.revoked = true;
      this.bindings.delete(key);
    }
  }

  close(): void {
    for (const binding of this.bindings.values()) binding.revoked = true;
    this.bindings.clear();
  }

  private ensure(binding: Binding, requestSignal: AbortSignal): void {
    if (binding.revoked || binding.signal.aborted || requestSignal.aborted || !binding.isLive() || !this.store.getSession(binding.session.id)) {
      throw new Error('This progress tool connection has expired');
    }
  }

  private tools(binding: Binding, requestSignal: AbortSignal): McpServer {
    const server = new McpServer({ name: 'mingle-progress', version: '0.0.1' }, {
      instructions: `${binding.readOnly ? '' : `${STATUS_INSTRUCTIONS} ${PLAN_INSTRUCTIONS}${binding.finishWorkflow ? ` ${FINISH_INSTRUCTIONS}` : ''}`} ${binding.requestUserInput ? 'Ask clarifying questions through mingle_request_user_input whenever needed.' : ''}`,
    });
    const result = (text: string) => ({ content: [{ type: 'text' as const, text }] });
    if (!binding.readOnly) server.registerTool('mingle_status_set', {
      description: 'Set the current short status and optional detail shown at the bottom of the chat.',
      inputSchema: MingleStatusSetSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    }, async (args) => {
      try {
        this.ensure(binding, requestSignal);
        binding.setStatus(MingleStatusSetSchema.parse(args));
        this.ensure(binding, requestSignal);
        return result('Mingle progress status updated.');
      } catch (error) {
        return { ...result(truncate(redactSecrets(errorMessage(error)), 500)), isError: true };
      }
    });
    if (!binding.readOnly) server.registerTool('mingle_plan_update', {
      description: 'Replace the current Mingle plan checklist in the chat’s live status.',
      inputSchema: MinglePlanUpdateSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    }, async (args) => {
      try {
        this.ensure(binding, requestSignal);
        binding.updatePlan(MinglePlanUpdateSchema.parse(args));
        this.ensure(binding, requestSignal);
        return result('Mingle progress checklist replaced.');
      } catch (error) {
        return { ...result(truncate(redactSecrets(errorMessage(error)), 500)), isError: true };
      }
    });
    if (binding.finishWorkflow && !binding.readOnly) {
      server.registerTool('mingle_workflow_finish', {
        description: 'Report that the current Mingle goal is complete, blocked, or needs a person. Call at most once, when you stop working on it.',
        inputSchema: WorkflowFinishSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      }, async (args) => {
        try {
          this.ensure(binding, requestSignal);
          binding.finishWorkflow!(WorkflowFinishSchema.parse(args));
          this.ensure(binding, requestSignal);
          return result('Mingle recorded your report. It takes effect when this turn ends normally.');
        } catch (error) {
          return { ...result(truncate(redactSecrets(errorMessage(error)), 500)), isError: true };
        }
      });
    }
    if (binding.requestUserInput) server.registerTool('mingle_request_user_input', {
      description: 'Ask the user focused clarifying questions and wait for their answers.',
      inputSchema: MingleRequestUserInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    }, async (args) => {
      try {
        this.ensure(binding, requestSignal);
        const request: NativeUserInputRequest = { nativeRequestId: randomUUID(), tool: 'mingle_request_user_input', questions: MingleRequestUserInputSchema.parse(args).questions };
        const answers = await binding.requestUserInput!(request);
        this.ensure(binding, requestSignal);
        return result(answers === null ? JSON.stringify({ cancelled: true }) : JSON.stringify(answers));
      } catch (error) {
        return { ...result(truncate(redactSecrets(errorMessage(error)), 500)), isError: true };
      }
    });
    return server;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    const binding = token ? this.bindings.get(hash(token)) : undefined;
    res.setHeader('Cache-Control', 'no-store');
    if (!binding || binding.revoked || binding.signal.aborted || !binding.isLive() || !this.store.getSession(binding.session.id)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Progress tool connection is unavailable or expired' }));
      return;
    }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return; }
    const requestController = new AbortController();
    const server = this.tools(binding, requestController.signal);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => { if (!res.writableFinished) requestController.abort(); void transport.close(); void server.close(); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Progress tool request failed' })); }
      else res.destroy();
      await transport.close();
      await server.close();
    }
  }
}
