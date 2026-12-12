#!/usr/bin/env node
// Composer activity browser acceptance. Mounts the real SessionPane (Chat, Composer, SubagentRail, UserQuestionCard)
// through an in-process Vite server; every /api request and store socket is answered locally from Example fixtures.
// No provider process, inference or cloud service is reached. Fixture records are labelled Example data.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createPortProbe } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const web = createRequire(join(root, 'apps/web/package.json'));
const serverRequire = createRequire(join(root, 'apps/server/package.json'));
const { createServer } = await import(pathToFileURL(web.resolve('vite')).href);
const { chromium } = serverRequire('playwright');
const output = process.env.COMPOSER_ACTIVITY_ACCEPTANCE_OUTPUT || join(tmpdir(), `mingle-composer-activity-acceptance-${process.pid}`);
await mkdir(output, { recursive: true });

const PAGE_PATH = '/composer-activity-acceptance.html';
const SESSION = 'example-session';
const PROJECT = 'example-project';
const RUN = 'example-native-run';
const QUESTION = 'example-question-1';
const SCOPE = 'example-question-scope';
const iso = (ms = Date.now()) => new Date(ms).toISOString();
// Requests the Example fixture deliberately does not answer; they are tolerated, every other unmocked path fails.
const unmockedAllowed = /\/api\/(projects\/[^/]+\/(repository|github|context|memory|files|git|tasks)|runs\/[^/]+\/(review|changes)|sessions\/[^/]+\/(memory-injections|workflow|snapshot|attachments)|tool-calls\/)/;

let server, browser, fixtureUrl, world;
const aggregate = { unmocked: [], external: [] };
let failureCount = 0;

// ——— Example world served by the mocked local API ———
const providers = [
  { id: 'claude', name: 'Claude', available: true, version: 'Example fixture', executable: null, reason: null, policies: ['supervised', 'balanced', 'full-access'], promptCapabilities: { image: true, embeddedContext: true },
    models: [{ id: 'claude-example', name: 'Example Claude', reasoningEfforts: [{ id: 'medium', label: 'Medium' }], defaultReasoningEffort: 'medium', policies: ['supervised', 'balanced', 'full-access'] }] },
];
const settings = { defaultProvider: 'claude', defaultCodexModel: 'codex-example', defaultClaudeModel: 'claude-example', defaultEffort: 'medium', defaultIsolated: true,
  defaultPolicy: 'supervised', defaultServiceTier: 'standard', theme: 'dark', claudeExecutable: '', codexExecutable: '', onboardingCompletedVersion: 1, autoResumeOnRestart: false };
const QUESTIONS = [
  { id: 'scope', header: 'Scope', question: 'Which Example area should change?', options: [{ label: 'Header' }, { label: 'Composer', description: 'Example composer shell' }], multiSelect: false, allowOther: false, secret: false },
  { id: 'checks', header: 'Checks', question: 'Which Example checks should run?', options: [{ label: 'Visual' }, { label: 'Keyboard' }], multiSelect: true, allowOther: false, secret: false },
];
function freshWorld() {
  return {
    sessionStatus: 'idle', questions: [], approvals: [], nativeChild: null, activeTool: null, delegated: [], steps: [], questionFailures: [], messages: [], queuedMessages: [],
    log: [], sockets: [],
  };
}
function questionRecord(overrides = {}) {
  return { id: QUESTION, sessionId: SESSION, runId: RUN, provider: 'claude', tool: 'AskUserQuestion', questions: QUESTIONS,
    status: 'pending', createdAt: iso(Date.now() - 30_000), resolvedAt: null, ...overrides };
}
function approvalRecord(overrides = {}) {
  return { id: 'example-approval-1', sessionId: SESSION, tool: 'Example read', description: 'Example approval action for the mobile sheet.',
    input: { path: 'example.txt' }, status: 'pending', createdAt: iso(Date.now() - 10_000), ...overrides };
}
function delegatedRecord(status = 'running') {
  return { id: 'example-model-delegation', parentSessionId: SESSION, childSessionId: 'example-child', name: 'example-reviewer', provider: 'claude', model: 'claude-example',
    task: 'Review Example source', status, requestedBy: 'agent', startedAt: iso(Date.now() - 90_000), endedAt: status === 'running' ? null : iso(), resultPreview: null, error: null, resultDelivered: false };
}
function bootstrapPayload() {
  const at = iso(Date.now() - 120_000);
  const native = world.nativeChild;
  const running = native === 'running' || Boolean(world.activeTool);
  const toolCalls = native ? [{ id: 'example-spawn', providerId: 'example-spawn-native', runId: RUN, sessionId: SESSION, parentProviderId: null, category: 'agent', name: 'Agent',
    status: native === 'running' ? 'running' : 'completed', summary: 'Example automatic review', command: null,
    input: JSON.stringify({ description: 'Example source review', prompt: 'Review the Example source', model: 'example-child-model' }),
    output: native === 'running' ? '' : 'Example review finished.', cwd: null, exitCode: null, processId: null, startedAt: at,
    finishedAt: native === 'running' ? null : iso(), durationMs: null,
    subagentMessages: native === 'running' ? [] : [{ id: 'example-child-reply', content: 'Example source is ready.', createdAt: iso() }] }] : [];
  if (world.activeTool) toolCalls.push({ id: 'example-operation', providerId: 'example-operation', runId: RUN,
    sessionId: SESSION, parentProviderId: null, status: 'running', summary: '', input: '{}', output: '',
    command: null, cwd: null, exitCode: null, processId: null, startedAt: iso(), finishedAt: null, durationMs: null,
    ...world.activeTool });
  const toolCounts = Object.groupBy(toolCalls, tool => tool.category);
  const runs = toolCalls.length ? [{ id: RUN, sessionId: SESSION, userMessageId: 'example-parent-request', provider: 'claude', model: 'claude-example', status: running ? 'running' : 'completed',
    startedAt: at, finishedAt: running ? null : iso(), durationMs: null, toolCount: toolCalls.length,
    toolCounts: Object.fromEntries(Object.entries(toolCounts).map(([category, calls]) => [category, calls.length])) }] : [];
  const events = world.steps.length ? [{ id: 1, projectId: PROJECT, sessionId: SESSION, type: 'session.progress.plan', summary: 'Example checklist', payload: { steps: world.steps }, createdAt: at }] : [];
  return {
    projects: [{ id: PROJECT, name: 'Example project', path: '/example/project', isExample: false, createdAt: '2026-11-03T00:00:00.000Z' }],
    sessions: [{ id: SESSION, projectId: PROJECT, name: 'Example session', provider: 'claude', model: 'claude-example', effort: 'medium', status: world.sessionStatus, policy: 'supervised',
      serviceTier: 'standard', isolated: true, worktreePath: '/example/project/worktree', branch: 'example/session', providerSessionId: null, createdAt: at, updatedAt: at,
      error: null, inputTokens: 0, outputTokens: 0, costUsd: null, pinned: false, unread: false }],
    messages: [{ id: 'example-parent-request', sessionId: SESSION, role: 'user', content: 'Example request for the composer activity fixture', createdAt: at }, ...world.messages],
    queuedMessages: world.queuedMessages, delegatedSubagents: world.delegated, tasks: [], events, approvals: world.approvals, plans: [], questions: world.questions, providers, settings,
    version: 'Example fixture', runs, toolCalls, groups: [], workflows: [], lastProjectId: PROJECT,
  };
}

// ——— Local API boundary ———
async function handle(route) {
  const request = route.request(), method = request.method(), url = new URL(request.url()), path = url.pathname;
  let body;
  if (['POST', 'PATCH', 'PUT'].includes(method)) { try { body = request.postDataJSON(); } catch { body = undefined; } }
  world.log.push({ method, path, body });
  const json = (payload, status = 200) => route.fulfill({ status, json: payload });
  const fail = (status, error) => json({ error }, status);
  let match;
  if (path === '/api/bootstrap') return json(bootstrapPayload());
  if (path === '/api/workspace/selection') return json({ projectId: PROJECT });
  if ((match = path.match(/^\/api\/sessions\/([^/]+)\/catalog$/))) return json({ commands: [], skills: [], warnings: [] });
  if ((match = path.match(/^\/api\/sessions\/([^/]+)\/recovery$/))) return json({ checkpoint: null, failure: null });
  if ((match = path.match(/^\/api\/sessions\/([^/]+)\/usage$/))) return json({ provider: 'claude', fetchedAt: iso(), status: 'available', plan: 'Example plan', windows: [], credits: null, resets: null, notices: [], session: { id: match[1], inputTokens: 0, outputTokens: 0, costUsd: null } });
  if ((match = path.match(/^\/api\/sessions\/([^/]+)\/attachments$/))) return method === 'GET' ? json([]) : fail(400, 'Attachments are not part of this Example fixture.');
  if ((match = path.match(/^\/api\/sessions\/([^/]+)\/workflow$/))) return json({ workflow: null });
  if ((match = path.match(/^\/api\/sessions\/([^/]+)\/memory-injections$/))) return json({ injections: [] });
  if ((match = path.match(/^\/api\/sessions\/([^/]+)\/snapshot$/))) return fail(409, 'Example fixture uses the full bootstrap.');
  if ((match = path.match(/^\/api\/sessions\/([^/]+)\/messages$/)) && method === 'POST') return json({ accepted: true });
  if ((match = path.match(/^\/api\/sessions\/([^/]+)$/)) && method === 'PATCH') {
    const target = bootstrapPayload().sessions.find((item) => item.id === match[1]);
    if (!target) return fail(404, 'Unknown Example session.');
    return json({ ...target, ...body });
  }
  if ((match = path.match(/^\/api\/runs\/([^/]+)\/tools$/))) return json(bootstrapPayload().toolCalls.filter((call) => call.runId === match[1]));
  if ((match = path.match(/^\/api\/questions\/([^/]+)\/(answer|cancel)$/)) && method === 'POST') {
    const question = world.questions.find((item) => item.id === match[1]);
    if (!question) return fail(404, 'Unknown Example question.');
    if (question.status !== 'pending') return fail(409, 'This Example question was already resolved.');
    if (match[2] === 'answer' && world.questionFailures.length) return fail(world.questionFailures.shift().status, 'This Example question was already resolved elsewhere.');
    const at = iso();
    Object.assign(question, match[2] === 'answer' ? { status: 'answered', answers: body, resolvedAt: at } : { status: 'cancelled', resolvedAt: at });
    return json(question);
  }
  if ((match = path.match(/^\/api\/approvals\/([^/]+)$/)) && method === 'POST') {
    const approval = world.approvals.find((item) => item.id === match[1]);
    if (!approval) return fail(404, 'Unknown Example approval.');
    if (approval.status !== 'pending') return fail(409, 'This Example approval was already resolved.');
    Object.assign(approval, { status: body?.decision === 'approved' ? 'approved' : 'denied' });
    return json(approval);
  }
  if (/^\/api\/sessions\/[^/]+\/interrupt$/.test(path)) return json({ ok: true });
  aggregate.unmocked.push(`${method} ${path}`);
  return fail(404, 'Not exposed by the Example composer activity fixture.');
}

// ——— Harness ———
let passed = 0;
const failures = [];
const screenshots = [];
const sameOrigin = (urlText) => new URL(urlText).hostname === '127.0.0.1';
async function withPage({ viewport = { width: 1000, height: 860 }, reducedMotion = 'reduce', setup }, run) {
  world = freshWorld();
  setup?.();
  const context = await browser.newContext({ viewport, reducedMotion });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) errors.push(message.text()); });
  page.on('request', (request) => { if (!sameOrigin(request.url())) aggregate.external.push(request.url()); });
  // The store opens its socket during bootstrap. Keep it inside Playwright so the real onopen path runs without a runtime.
  const socket = (ws) => world.sockets.push(ws.url());
  await context.routeWebSocket('**/ws', socket);
  await context.routeWebSocket('**/ws/**', socket);
  // Vite's injected dev client opens a separate socket even with HMR disabled; mock only its exact URL shape.
  await context.routeWebSocket(/^ws:\/\/127\.0\.0\.1:\d+\/\?token=/, () => {});
  await context.route('**/api/**', handle);
  await context.route(`**${PAGE_PATH}`, async (route) => {
    const html = await server.transformIndexHtml(PAGE_PATH, '<!doctype html><html lang="en" data-theme="dark"><head><meta charset="UTF-8" /><title>Composer activity acceptance (Example data)</title></head><body><div id="root"></div><script type="module" src="/scripts/composer-activity-browser-fixture.tsx"></script></body></html>');
    await route.fulfill({ status: 200, contentType: 'text/html', body: html });
  });
  const shot = async (name) => { const file = join(output, `${name}.png`); await page.screenshot({ path: file, fullPage: true }); screenshots.push(file); };
  try {
    await page.goto(new URL(PAGE_PATH, fixtureUrl).href, { waitUntil: 'domcontentloaded' });
    await page.locator('textarea.composer__input').first().waitFor();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await run({ page, shot, ui: ui(page) });
    assert.deepEqual(errors, [], 'page errors');
  } catch (error) {
    // Diagnostics for a failed check: the screenshot plus the class tree of the composer region.
    failureCount++;
    await page.screenshot({ path: join(output, `failure-${failureCount}.png`), fullPage: true }).catch(() => {});
    const tree = await page.evaluate(() => {
      const describe = (node, depth) => node.nodeType !== 1 || depth > 4 ? '' : `${'  '.repeat(depth)}<${node.tagName.toLowerCase()} class="${node.className?.baseVal ?? node.className}">${[...node.children].map((child) => describe(child, depth + 1)).join('')}\n`;
      const main = document.querySelector('.chat') ?? document.body;
      return describe(main, 0).slice(0, 6000);
    }).catch(() => '');
    await writeFile(join(output, `failure-${failureCount}.txt`), tree);
    throw error;
  } finally { await context.close(); }
}
function ui(page) {
  const input = page.locator('textarea.composer__input').first();
  const composer = page.locator('.composer').first();
  const strip = page.locator('.composer-surface .status-bar').first();
  const activity = page.locator('[role="log"] .chat-live-status');
  const rail = page.locator('.single-subagents').first();
  const toggle = rail.getByRole('button', { name: /^(Expand|Collapse) subagents$/ });
  const card = (id = QUESTION) => page.locator(`.mobile-needs-sheet[open] .question-card[data-question-id="${id}"], .composer-question-dock .question-card[data-question-id="${id}"]:visible`).first();
  const pendingCards = page.locator('.question-card[aria-label="Provider question, pending"]:visible');
  return {
    input, composer, strip, activity, rail, toggle, card, pendingCards,
    async boxOf(locator) { return locator.evaluate((node) => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; }); },
    // Pointer reachability: the element actually hit at the control's centre must belong to the control.
    async hitTestable(locator) {
      return locator.evaluate((node) => {
        const r = node.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { reachable: Boolean(hit && (node === hit || node.contains(hit))), hit: hit ? `${hit.tagName.toLowerCase()}.${String(hit.className?.baseVal ?? hit.className).split(' ').join('.')}` : 'nothing' };
      });
    },
    // Keyboard is the primary path for disclosure controls; pointer reachability is asserted separately.
    async expandRail() { if (await this.toggle.getAttribute('aria-expanded') === 'false') { await this.toggle.focus(); await page.keyboard.press('Enter'); } await page.getByRole('button', { name: 'Collapse subagents', exact: true }).waitFor(); },
    async noOverlap(a, b) {
      const [x, y] = [await this.boxOf(a), await this.boxOf(b)];
      const overlaps = x.left < y.right && x.right > y.left && x.top < y.bottom && x.bottom > y.top;
      assert.equal(overlaps, false, `boxes overlap: ${JSON.stringify({ x, y })}`);
    },
  };
}
async function test(name, run) {
  if (process.env.COMPOSER_ACTIVITY_ACCEPTANCE_FILTER && !new RegExp(process.env.COMPOSER_ACTIVITY_ACCEPTANCE_FILTER).test(name)) return;
  try { await run(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failures.push({ name, error }); console.log(`FAIL ${name}\n  ${error instanceof Error ? error.stack : error}`); }
}
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const posts = (suffix) => world.log.filter((item) => item.method === 'POST' && item.path.endsWith(suffix));
const nativeOpen = (page, state) => page.getByRole('button', { name: `Open @example-source-review subagent chat, ${state}`, exact: true });

try {
  const probe = createPortProbe();
  await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
  const fixturePort = probe.address().port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  server = await createServer({
    // HMR is disabled: its socket would target the base config port and is not part of the mocked store boundary.
    configFile: join(root, 'apps/web/vite.config.ts'), root, appType: 'custom', server: { host: '127.0.0.1', port: fixturePort, strictPort: true, hmr: false },
    optimizeDeps: { entries: [join(root, 'scripts/composer-activity-browser-fixture.tsx')] },
    resolve: { alias: [
      { find: /^@mingle\/contracts$/, replacement: join(root, 'packages/contracts/src/index.ts') },
      { find: /^@mingle\/contracts\/(.*)$/, replacement: `${root}/packages/contracts/src/$1` },
      { find: 'react', replacement: join(root, 'apps/web/node_modules/react') },
      { find: 'react-dom', replacement: join(root, 'apps/web/node_modules/react-dom') },
    ], dedupe: ['react', 'react-dom'] },
  });
  await server.listen();
  fixtureUrl = `http://127.0.0.1:${server.httpServer.address().port}/`;
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(), headless: true });

  await test('fixture is labelled Example and mounts the real composer and conversation pane', () => withPage({}, async ({ page, ui: u }) => {
    assert.equal(await page.getByText('Example workspace · fixture data only · no provider or cloud access', { exact: true }).count(), 1);
    assert.equal(await u.input.count(), 1, 'one real composer textarea');
    assert.equal(await page.locator('.chat').count(), 1, 'real SessionPane chat root');
  }));

  await test('live operations replace Thinking with a short label and matching icon', () => withPage({
    viewport: { width: 390, height: 844 }, setup: () => { world.sessionStatus = 'running'; },
  }, async ({ page, shot, ui: u }) => {
    const expectActivity = async (label, activity) => {
      await u.activity.getByText(label, { exact: true }).waitFor();
      assert.equal(await u.activity.locator(`.status-bar__primary[data-activity="${activity}"]`).textContent(), label);
      assert.equal(await u.activity.locator(`.status-bar__glyph[data-activity="${activity}"] svg`).isVisible(), true);
    };
    const refresh = () => page.evaluate(() => window.refreshExampleBootstrap());
    await expectActivity('Thinking', 'thinking');
    assert.equal(await u.strip.count(), 0, 'plain Thinking stays in the chat');
    world.activeTool = { name: 'mcp:mingle_browser/browser_open', category: 'browser' };
    await refresh();
    await expectActivity('Using browser', 'mingle-browser');
    await shot('mingle-browser-activity');
    world.activeTool = { name: 'shell', category: 'command', summary: 'Checking the example cache' };
    await refresh();
    await expectActivity('Running a command', 'command');
    await u.strip.getByText('Checking the example cache', { exact: true }).waitFor();
    assert.equal(await u.activity.getByText('Checking the example cache', { exact: true }).count(), 0);
    world.activeTool = { name: 'mcp:mingle_subagents/mingle_subagent_start', category: 'other' };
    await refresh();
    await expectActivity('Starting a subagent', 'subagent');
    world.activeTool = null;
    await refresh();
    await expectActivity('Thinking', 'thinking');
  }));

  await test('subagents sit at the right edge outside the composer', () => withPage({ setup: () => { world.nativeChild = 'running'; world.delegated = [delegatedRecord()]; } }, async ({ page, shot, ui: u }) => {
    await u.rail.waitFor();
    assert.equal(await u.rail.evaluate((node) => node.classList.contains('single-subagents--embedded')), false, 'rail is standalone');
    assert.equal(await u.rail.evaluate((node) => node.closest('.status-bar, [data-activity-strip], .session-progress') === null), true, 'rail is outside the strip');
    assert.equal(await u.toggle.getAttribute('aria-expanded'), 'false', 'in-flow subagents start collapsed');
    const [toggle, history, rail] = await Promise.all([
      u.boxOf(u.toggle), u.boxOf(page.locator('.chat__history')), u.boxOf(u.rail),
    ]);
    assert.equal(toggle.right, history.right - 16, 'the in-flow pill aligns with the right edge');
    assert.ok(rail.height <= 44, 'the collapsed row stays compact');
    await u.noOverlap(u.rail, u.input);
    await shot('compact-subagents-row');
  }));

  await test('message markers preview and focus loaded turns by pointer and keyboard', () => withPage({
    viewport: { width: 1440, height: 900 },
    setup: () => {
      world.messages = [
        { id: 'jump-first-user', sessionId: SESSION, role: 'user', content: 'Example opening request', createdAt: iso(Date.now() - 120_000) },
        { id: 'jump-first-reply', sessionId: SESSION, role: 'assistant', content: 'Example first response', createdAt: iso(Date.now() - 90_000) },
        { id: 'jump-second-user', sessionId: SESSION, role: 'user', content: 'Example follow-up', createdAt: iso(Date.now() - 60_000) },
        { id: 'jump-second-reply', sessionId: SESSION, role: 'assistant', content: 'Example second response', createdAt: iso(Date.now() - 30_000) },
      ];
    },
  }, async ({ page }) => {
    const rail = page.getByRole('navigation', { name: 'Jump to message' });
    const first = rail.getByRole('button', { name: /Example opening request/ });
    const second = rail.getByRole('button', { name: /Example follow-up/ });
    const card = rail.locator('.message-jump__card');
    const hint = card.locator('[data-hint="true"]');
    const [railBox, historyBox] = await Promise.all([rail.boundingBox(), page.locator('.chat__history').boundingBox()]);
    assert.ok(railBox && historyBox && railBox.x - historyBox.x === 14, 'the picker is pinned to the conversation’s left edge');
    await first.hover();
    await hint.filter({ hasText: 'Example opening request' }).waitFor();
    const cardBox = await card.boundingBox();
    assert.ok(cardBox && cardBox.x >= railBox.x + railBox.width, 'the preview opens toward the transcript');
    assert.equal(await first.locator('span').evaluate((el) => getComputedStyle(el).transform), 'matrix(2, 0, 0, 1, 0, 0)', 'hovered marker expands');
    assert.equal(await card.evaluate((el) => getComputedStyle(el).transitionProperty), 'none', 'reduced motion disables preview animation');
    await first.focus();
    await first.press('ArrowDown');
    assert.equal(await second.evaluate((el) => el === document.activeElement), true, 'arrow navigation moves focus');
    await hint.filter({ hasText: 'Example follow-up' }).waitFor();
    await second.press('Escape');
    await card.waitFor({ state: 'hidden' });
    await second.press('Enter');
    assert.equal(await page.locator('[data-message-id="jump-second-user"]').evaluate((node) => {
      const row = node.getBoundingClientRect();
      const scroll = node.closest('.chat__scroll').getBoundingClientRect();
      return node === document.activeElement && row.top < scroll.bottom && row.bottom > scroll.top;
    }), true, 'activation focuses and reveals the exact message');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.message-jump').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Find & bookmarks' }).click();
    await page.getByRole('searchbox', { name: 'Search loaded messages' }).waitFor();
  }));

  await test('rail toggle is pointer-reachable over the conversation controls', () => withPage({ setup: () => { world.nativeChild = 'running'; } }, async ({ shot, ui: u }) => {
    await u.rail.waitFor();
    const hit = await u.hitTestable(u.toggle);
    await shot('rail-toggle-hit-test');
    assert.equal(hit.reachable, true, `the rail toggle is covered by ${hit.hit}`);
  }));

  await test('rail expands, collapses and opens native and delegated children from the keyboard', () => withPage({ setup: () => { world.nativeChild = 'running'; world.delegated = [delegatedRecord()]; } }, async ({ page, ui: u }) => {
    await u.rail.waitFor();
    await u.expandRail();
    await nativeOpen(page, 'Running').waitFor();
    await page.getByRole('button', { name: 'Open @example-reviewer subagent session', exact: true }).waitFor();
    await u.toggle.focus();
    await page.keyboard.press('Enter');
    assert.equal(await u.toggle.getAttribute('aria-expanded'), 'false', 'keyboard Enter collapses');
    assert.equal(await nativeOpen(page, 'Running').count(), 0, 'collapsed rows are removed from the accessibility tree');
    await page.keyboard.press('Space');
    assert.equal(await u.toggle.getAttribute('aria-expanded'), 'true', 'keyboard Space expands');
    await u.input.fill('Keep my draft');
    await u.expandRail();
    await nativeOpen(page, 'Running').focus();
    await page.keyboard.press('Enter');
    await page.locator('.single-subagent-view').waitFor();
    await page.getByRole('button', { name: 'Back to conversation', exact: true }).click();
    assert.equal(await u.input.inputValue(), 'Keep my draft', 'draft survives opening a child');
  }));

  await test('strip summarizes waiting questions and working children', () => withPage({ setup: () => { world.sessionStatus = 'waiting'; world.nativeChild = 'running'; world.delegated = [delegatedRecord()]; world.questions = [questionRecord()]; } }, async ({ page, shot, ui: u }) => {
    await u.card().waitFor();
    await u.strip.waitFor();
    assert.match(await u.strip.innerText(), /Waiting for your answer/i, 'progress names the pending question');
    assert.equal(await u.strip.count(), 1, 'the progress strip is present while a question is pending, so the two running children are summarized there');
    const detail = await u.strip.locator('.status-bar__primary').getAttribute('title');
    assert.match(detail, /2 active helpers/, 'the helper count is available in status details');
    await shot('strip-summary-waiting-and-working');
  }));

  await test('internal helper handoffs stay out of chat, search and the editable queue while human text stays visible', () => withPage({ setup: () => {
    world.delegated = [{ ...delegatedRecord('completed'), resultPreview: 'Example inspectable helper result.', resultDelivered: true }];
    world.messages = [
      { id: 'example-internal-result', sessionId: SESSION, role: 'user', kind: 'subagent-result', content: 'Example private handoff payload', createdAt: iso() },
      { id: 'example-human-result-text', sessionId: SESSION, role: 'user', content: 'Subagent @example-reviewer finished. Human discussion.', createdAt: iso() },
    ];
    world.queuedMessages = [{ id: 'example-internal-queue', sessionId: SESSION, kind: 'subagent-result', subagentId: world.delegated[0].id, content: 'Example private queued handoff', intent: 'normal', skills: [], attachmentIds: [], contextRefs: [], createdAt: iso() }];
  } }, async ({ page, ui: u, shot }) => {
    await page.getByRole('log').getByText('Subagent @example-reviewer finished. Human discussion.', { exact: true }).waitFor();
    assert.equal(await page.getByText('Example private handoff payload', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Example private queued handoff', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('region', { name: 'Queued messages', exact: true }).count(), 0);
    await u.expandRail();
    await u.rail.locator('.single-subagents__history > summary').filter({ hasText: 'Finished' }).click();
    await u.rail.getByText('Example inspectable helper result.', { exact: true }).waitFor();
    await shot('finished-helper-history');
    await page.getByRole('button', { name: /Find.*bookmarks/i }).click();
    assert.equal(await u.toggle.getAttribute('aria-expanded'), 'false', 'opening find closes agent history');
    const search = page.getByRole('searchbox');
    await search.fill('Example private handoff payload');
    assert.equal(await page.getByRole('list', { name: 'Search results', exact: true }).locator('li').count(), 0);
    await shot('internal-helper-handoff-hidden');
  }));

  await test('strip hides when every task is done and no child is running', () => withPage({ setup: () => { world.nativeChild = 'completed'; world.steps = [{ id: 'example-step-1', title: 'Example checklist item', status: 'done' }]; } }, async ({ page, shot, ui: u }) => {
    await page.getByText('Example request for the composer activity fixture').waitFor();
    assert.equal(await u.strip.count(), 0, 'strip is hidden');
    await shot('strip-hidden-when-done');
  }));

  await test('strip stays visible while a child runs even after its tasks are done', () => withPage({ setup: () => { world.nativeChild = 'running'; world.steps = [{ id: 'example-step-1', title: 'Example checklist item', status: 'done' }]; } }, async ({ ui: u }) => {
    await u.strip.waitFor();
    assert.match(await u.strip.innerText(), /waiting|working|running|active/i);
  }));

  await test('the live line ends the transcript and the checklist stays with the prompt', () => withPage({ setup: () => { world.sessionStatus = 'running'; world.steps = [{ id: 'example-step-1', title: 'Example checklist item', status: 'in_progress' }]; } }, async ({ page, shot, ui: u }) => {
    await u.strip.waitFor();
    await u.activity.getByText('Thinking', { exact: true }).waitFor();
    await u.strip.getByRole('button', { name: /expand task checklist/i }).click();
    assert.match(await u.strip.getByRole('list', { name: 'Task checklist' }).innerText(), /Example checklist item/);
    const layout = await page.evaluate(() => {
      const composer = document.querySelector('.composer-surface');
      const status = document.querySelector('.chat-live-status');
      const activity = status.closest('.run-activity--live') ?? status;
      return {
        separate: !composer.contains(activity),
        last: activity === document.querySelector('.chat__inner--history').lastElementChild,
        aligned: Math.abs(activity.getBoundingClientRect().left - composer.getBoundingClientRect().left) <= 1,
      };
    });
    assert.deepEqual(layout, { separate: true, last: true, aligned: true });
    await shot('live-activity-in-chat');
  }));

  await test('pending question docks above the composer and animates in with motion enabled', () => withPage({ reducedMotion: 'no-preference', setup: () => { world.sessionStatus = 'waiting'; world.questions = [questionRecord()]; } }, async ({ shot, ui: u }) => {
    await u.card().waitFor();
    assert.equal(await u.card().evaluate((node) => node.closest('.chat__history, .chat__scroll') === null), true, 'question is in the dock, not the transcript');
    // Let the entrance settle before measuring, so a mid-flight transform cannot decide the position.
    await u.card().evaluate((node) => Promise.all(
      node.closest('.composer-question-dock__body').getAnimations().map((animation) => animation.finished.catch(() => {})),
    ));
    const above = await u.card().evaluate((node) => node.getBoundingClientRect().bottom <= document.querySelector('textarea.composer__input').getBoundingClientRect().top + 1);
    assert.equal(above, true, 'dock sits above the composer');
    const animated = await u.card().evaluate((node) => {
      const names = [];
      for (let el = node; el && !el.classList.contains('composer-surface'); el = el.parentElement) names.push(getComputedStyle(el).animationName);
      return names.some((name) => name && name !== 'none');
    });
    assert.equal(animated, true, 'an entrance animation is declared on the dock with motion enabled');
    await shot('question-dock-motion');
  }));

  await test('reduced motion removes the question entrance animation', () => withPage({ reducedMotion: 'reduce', setup: () => { world.sessionStatus = 'waiting'; world.questions = [questionRecord()]; } }, async ({ ui: u }) => {
    await u.card().waitFor();
    const animated = await u.card().evaluate((node) => {
      const names = [];
      for (let el = node; el && !el.classList.contains('composer-surface'); el = el.parentElement) {
        const style = getComputedStyle(el);
        names.push(style.animationName !== 'none' && parseFloat(style.animationDuration) > 0 ? style.animationName : 'none');
      }
      return names.some((name) => name !== 'none');
    });
    assert.equal(animated, false, 'no entrance animation under reduced motion');
  }));

  await test('answering a pending question submits through the real card', () => withPage({ setup: () => { world.sessionStatus = 'waiting'; world.questions = [questionRecord()]; } }, async ({ page, shot, ui: u }) => {
    await u.card().waitFor();
    await u.card().getByRole('radio', { name: /^Composer/ }).check();
    await u.card().getByRole('checkbox', { name: /^Visual/ }).check();
    await shot('question-ready-to-submit');
    await u.card().getByRole('button', { name: 'Submit answers', exact: true }).click();
    await u.pendingCards.waitFor({ state: 'detached' });
    assert.deepEqual(posts(`/api/questions/${QUESTION}/answer`).map((item) => item.body), [{ scope: ['Composer'], checks: ['Visual'] }]);
    assert.equal(await u.pendingCards.count(), 0, 'no pending question remains in the dock');
    await shot('question-answered');
  }));

  await test('cancelling a pending question calls the real cancel endpoint', () => withPage({ setup: () => { world.sessionStatus = 'waiting'; world.questions = [questionRecord()]; } }, async ({ ui: u }) => {
    await u.card().waitFor();
    await u.card().getByRole('button', { name: 'Cancel request', exact: true }).click();
    await u.pendingCards.waitFor({ state: 'detached' });
    assert.equal(posts(`/api/questions/${QUESTION}/cancel`).length, 1);
    assert.equal(posts(`/api/questions/${QUESTION}/answer`).length, 0);
  }));

  await test('a rejected answer shows a visible alert and the retry succeeds', () => withPage({ setup: () => { world.sessionStatus = 'waiting'; world.questions = [questionRecord()]; world.questionFailures = [{ status: 409 }]; } }, async ({ page, shot, ui: u }) => {
    await u.card().waitFor();
    await u.card().getByRole('radio', { name: /^Composer/ }).check();
    await u.card().getByRole('checkbox', { name: /^Visual/ }).check();
    await u.card().getByRole('button', { name: 'Submit answers', exact: true }).click();
    const alert = u.card().getByRole('alert');
    await alert.waitFor();
    assert.match(await alert.innerText(), /already resolved|rejected/i);
    assert.equal(await u.pendingCards.count(), 1, 'the question stays pending after a rejection');
    await shot('question-rejected');
    await u.card().getByRole('button', { name: 'Submit answers', exact: true }).click();
    await u.pendingCards.waitFor({ state: 'detached' });
    assert.equal(posts(`/api/questions/${QUESTION}/answer`).length, 2, 'the retry posts again');
  }));

  await test('keyboard alone selects options and submits the question', () => withPage({ setup: () => { world.sessionStatus = 'waiting'; world.questions = [questionRecord()]; } }, async ({ page, ui: u }) => {
    await u.card().waitFor();
    await u.card().getByRole('radio', { name: /^Composer/ }).focus();
    await page.keyboard.press('Space');
    await u.card().getByRole('checkbox', { name: /^Visual/ }).focus();
    await page.keyboard.press('Space');
    await u.card().getByRole('button', { name: 'Submit answers', exact: true }).focus();
    await page.keyboard.press('Enter');
    await u.pendingCards.waitFor({ state: 'detached' });
    assert.deepEqual(posts(`/api/questions/${QUESTION}/answer`).map((item) => item.body), [{ scope: ['Composer'], checks: ['Visual'] }]);
  }));

  await test('mobile Needs you sheet keeps real approval and question actions together', () => withPage({
    viewport: { width: 390, height: 844 }, setup: () => { world.approvals = [approvalRecord()]; world.questions = [questionRecord()]; },
  }, async ({ page }) => {
    await page.getByRole('button', { name: /Needs you/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Needs you' });
    await sheet.waitFor();
    assert.equal(await sheet.getByRole('region', { name: /Approval requested for Example read/ }).count(), 1);
    assert.equal(await sheet.getByRole('region', { name: 'Provider question, pending' }).count(), 1);
    assert.equal(await sheet.getByText('Example approval action for the mobile sheet.', { exact: true }).count(), 1);
    await sheet.getByRole('button', { name: 'Approve', exact: true }).click();
    await sheet.getByRole('region', { name: 'Approval requested for Example read' }).waitFor({ state: 'detached' });
    assert.deepEqual(posts('/api/approvals/example-approval-1').map((item) => item.body), [{ decision: 'approved' }]);
    assert.equal(await sheet.getByRole('region', { name: 'Provider question, pending' }).count(), 1);
  }));

  await test('narrow 390px layout keeps the dock, strip, rail and composer inside the viewport', () => withPage({ viewport: { width: 390, height: 844 }, setup: () => { world.sessionStatus = 'waiting'; world.nativeChild = 'running'; world.steps = [{ id: 'example-step-1', title: 'Example checklist item', status: 'in_progress' }]; world.questions = [questionRecord()]; } }, async ({ page, shot, ui: u }) => {
    await page.getByRole('button', { name: /Needs you/ }).click();
    await u.card().waitFor();
    assert.equal(await page.locator('.mobile-needs-sheet[open]').count(), 1, 'native modal sheet is open');
    await page.getByRole('button', { name: 'Close Needs you' }).click();
    assert.equal(await page.locator('.mobile-needs-sheet[open]').count(), 0, 'sheet closes from its labeled control');
    const mobileComposer = page.locator('.composer').first();
    assert.equal(await u.input.evaluate((input) => getComputedStyle(input).fontSize), '16px', 'mobile input avoids automatic zoom');
    const plus = page.getByRole('button', { name: 'More composer actions' });
    const plusBox = await u.boxOf(plus);
    assert.ok(plusBox.width >= 40 && plusBox.height >= 40, `plus actions control is touch-sized: ${JSON.stringify(plusBox)}`);
    await plus.click();
    await page.getByRole('button', { name: 'Add workspace file context' }).waitFor();
    await page.getByRole('button', { name: 'More composer actions' }).click();
    const composerBox = await u.boxOf(mobileComposer);
    assert.ok(composerBox.height < 130, `idle composer core remains compact: ${JSON.stringify(composerBox)}`);
    await page.getByRole('button', { name: /Needs you/ }).click();
    await u.card().waitFor();
    const questionBox = await u.boxOf(u.card());
    assert.ok(questionBox.left >= -0.5 && questionBox.right <= 390.5, `Needs you question is inside the viewport: ${JSON.stringify(questionBox)}`);
    await page.getByRole('button', { name: 'Close Needs you' }).click();
    assert.equal(await noOverflow(page), true, 'no horizontal page overflow');
    for (const locator of [u.activity, u.input]) {
      const box = await u.boxOf(locator);
      assert.ok(box.left >= -0.5 && box.right <= 390.5, `inside the 390px viewport: ${JSON.stringify(box)}`);
    }
    if (await u.rail.count()) {
      const rail = await u.boxOf(u.rail);
      assert.ok(rail.left >= -0.5 && rail.right <= 390.5, `rail inside the viewport: ${JSON.stringify(rail)}`);
      await u.noOverlap(u.rail, u.input);
    }
    await shot('narrow-390');
  }));

  await test('no stray external requests, unmocked endpoints, or socket targets', async () => {
    assert.deepEqual(aggregate.external, [], 'external requests');
    assert.deepEqual(aggregate.unmocked.filter((path) => !unmockedAllowed.test(path)), [], 'unmocked API paths');
  });

  console.log(`INFO Example-only fixtures; no provider inference or cloud writes. Screenshots: ${output}`);
  if (failures.length) throw new Error(`${failures.length} composer activity check(s) failed`);
  console.log(`PASS ${passed} composer activity browser acceptance checks`);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server) await server.close().catch(() => {});
}
