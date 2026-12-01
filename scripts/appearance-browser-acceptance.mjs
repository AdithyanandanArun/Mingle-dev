#!/usr/bin/env node
// Real theme settings and original monochrome styling with Example-only HTTP responses.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const web = createRequire(join(root, 'apps/web/package.json'));
const { createServer } = await import(pathToFileURL(web.resolve('vite')).href);
const { chromium } = createRequire(join(root, 'apps/server/package.json'))('playwright');
const output = join(tmpdir(), `mingle-appearance-acceptance-${process.pid}`);
await mkdir(output, { recursive: true });
let server, browser;
try {
  server = await createServer({ configFile: join(root, 'apps/web/vite.config.ts'), root, appType: 'mpa',
    server: { host: '127.0.0.1', port: 0, hmr: false }, resolve: { alias: [
      { find: /^@mingle\/contracts$/, replacement: join(root, 'packages/contracts/src/index.ts') },
      { find: 'react', replacement: join(root, 'apps/web/node_modules/react') },
      { find: 'react-dom', replacement: join(root, 'apps/web/node_modules/react-dom') },
    ], dedupe: ['react', 'react-dom'] } });
  await server.listen();
  const url = `http://127.0.0.1:${server.httpServer.address().port}/scripts/appearance-browser-fixture.html`;
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(), headless: true });
  const page = await browser.newPage({ viewport: { width: 1100, height: 850 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(6000);
  const errors = [], unexpected = [], writes = [];
  page.on('pageerror', (error) => errors.push(error.message));
  let rejectSave = false;
  let settings = { defaultProvider: 'codex', defaultCodexModel: 'example-codex-model', defaultClaudeModel: 'example-claude-model',
    defaultEffort: 'medium', defaultIsolated: true, defaultPolicy: 'supervised', theme: 'dark', claudeExecutable: '', codexExecutable: '', colorStyle: 'subtle' /* legacy response must have no effect */ };
  const bootstrap = () => ({ projects: [], sessions: [], messages: [], queuedMessages: [], tasks: [], events: [], approvals: [], plans: [], questions: [],
    providers: [], settings, version: 'Example appearance fixture', runs: [], toolCalls: [], groups: [], workflows: [] });
  await page.route('**/api/**', (route) => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === '/api/bootstrap') return route.fulfill({ json: bootstrap() });
    if (path === '/api/settings' && request.method() === 'PATCH') {
      const patch = request.postDataJSON(); writes.push(patch);
      assert.ok(Object.keys(patch).every((key) => key === 'theme' || key === 'fontSize'));
      if (rejectSave) return route.fulfill({ status: 503, json: { error: 'Example appearance save failed.' } });
      settings = { ...settings, ...patch }; return route.fulfill({ json: settings });
    }
    unexpected.push(`${request.method()} ${path}`);
    return route.fulfill({ status: 404, json: { error: 'Example fixture route only' } });
  });
  const expectTheme = async (theme, accent) => {
    await page.waitForFunction(({ theme, accent }) => document.documentElement.dataset.theme === theme
      && getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === accent, { theme, accent });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.colorStyle), undefined);
    assert.equal(await page.getByRole('combobox', { name: 'Color style', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Restore monochrome', exact: true }).count(), 0);
    assert.equal(await page.getByText('Subtle color', { exact: true }).count(), 0);
  };
  const choose = async (option) => { await page.getByRole('combobox', { name: 'Theme', exact: true }).click(); await page.getByRole('option', { name: option, exact: true }).click(); };
  const surfaces = () => page.evaluate(() => Object.fromEntries([
    '--bg-app', '--bg-sidebar', '--bg-panel', '--bg-surface', '--bg-raised', '--bg-inset', '--bg-message', '--bg-active',
  ].map((key) => [key, getComputedStyle(document.documentElement).getPropertyValue(key).trim()])));
  const expectControl = (name, property, value) => page.waitForFunction(({ name, property, value }) => {
    const button = [...document.querySelectorAll('button')].find((element) => (element.getAttribute('aria-label') ?? element.textContent?.trim()) === name);
    return button && getComputedStyle(button)[property] === value;
  }, { name, property, value });
  await page.goto(url);
  await page.getByText('Example appearance workspace · no provider calls', { exact: true }).waitFor();
  assert.equal(await page.getByRole('combobox', { name: 'System title bar', exact: true }).count(), 0, 'browser clients have no desktop preference');
  await expectTheme('dark', '#f0f0f0');
  assert.deepEqual(await surfaces(), { '--bg-app': '#151515', '--bg-sidebar': '#101010', '--bg-panel': '#1e1e1e', '--bg-surface': '#242424',
    '--bg-raised': '#2b2b2b', '--bg-inset': '#151515', '--bg-message': '#232323', '--bg-active': 'rgba(255, 255, 255, 0.075)' });
  await expectControl('Example primary', 'backgroundColor', 'rgb(240, 240, 240)');
  await expectControl('Example send', 'backgroundColor', 'rgb(240, 240, 240)');
  await expectControl('Example secondary', 'color', 'rgb(240, 240, 240)');
  await expectControl('Example secondary', 'backgroundColor', 'rgb(36, 36, 36)');
  assert.equal(await page.getByRole('button', { name: 'Example disabled', exact: true }).isDisabled(), true);
  assert.equal(writes.length, 0, 'opening Appearance never writes a preference');
  await page.screenshot({ path: join(output, 'monochrome-dark.png'), fullPage: true });
  await choose('Light');
  await expectTheme('light', '#242424');
  assert.deepEqual(writes.at(-1), { theme: 'light' });
  await page.reload();
  await expectTheme('light', '#242424');
  assert.deepEqual(await surfaces(), { '--bg-app': '#fafafa', '--bg-sidebar': '#f2f2f2', '--bg-panel': '#ffffff', '--bg-surface': '#ffffff',
    '--bg-raised': '#ffffff', '--bg-inset': '#eeeeee', '--bg-message': '#eeeeee', '--bg-active': 'rgba(0, 0, 0, 0.07)' });
  await expectControl('Example primary', 'backgroundColor', 'rgb(36, 36, 36)');
  await expectControl('Example send', 'backgroundColor', 'rgb(36, 36, 36)');
  await expectControl('Example secondary', 'color', 'rgb(24, 24, 24)');
  await expectControl('Example secondary', 'backgroundColor', 'rgb(255, 255, 255)');
  await page.screenshot({ path: join(output, 'monochrome-light.png'), fullPage: true });
  // Keyboard-only theme selection and failed-save recovery retain the original palette.
  await page.getByRole('combobox', { name: 'Theme', exact: true }).focus();
  await page.keyboard.press('Enter'); await page.keyboard.press('Home'); await page.keyboard.press('Enter');
  await expectTheme('dark', '#f0f0f0');
  rejectSave = true;
  await choose('Light');
  await page.getByRole('alert').filter({ hasText: 'Example appearance save failed.' }).waitFor();
  await expectTheme('dark', '#f0f0f0');
  rejectSave = false;
  await choose('Light');
  await expectTheme('light', '#242424');

  // Font size stepper: 12-18 px, scales the workspace text live, saves every settled step, rolls back on failure.
  const stepper = (name) => page.getByRole('button', { name, exact: true });
  const fontValue = () => page.locator('#st-font-size').textContent();
  const fontScale = () => page.evaluate(() => document.documentElement.style.getPropertyValue('--font-scale').trim());
  // Chromium can report a custom-property-driven font size one frame late, so sample after two frames.
  const sampleTextPx = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(parseFloat(getComputedStyle(document.querySelector('.settings-row:has(#st-font-size) .settings-row__copy p')).fontSize))))));
  const clickSteps = (name, count) => page.evaluate(({ name, count }) => {
    const button = [...document.querySelectorAll('button')].find((element) => element.getAttribute('aria-label') === name);
    for (let i = 0; i < count; i += 1) button.click();
  }, { name, count });
  const settledSize = (px) => page.waitForFunction((px) => document.querySelector('#st-font-size')?.textContent === `${px} px`
    && document.documentElement.style.getPropertyValue('--font-scale').trim() === String(px / 14), px);
  // The last PATCH can still be in flight after the stepper settles, so poll for the expected write.
  const waitWrite = async (fontSize) => { for (let i = 0; i < 300 && writes.at(-1)?.fontSize !== fontSize; i += 1) await new Promise((resolve) => setTimeout(resolve, 20)); assert.deepEqual(writes.at(-1), { fontSize }); };
  assert.equal(await fontValue(), '14 px');
  assert.equal(await page.locator('#st-font-size').getAttribute('aria-live'), 'polite');
  assert.equal(await stepper('Reset').count(), 0, 'Reset is hidden at the default size');
  assert.equal(await fontScale(), '1');
  assert.ok(Math.abs(await sampleTextPx() - 12) < 0.01, 'the settings sample text follows the 12px base at 14 px');
  const writesBeforeFont = writes.length;
  await stepper('Increase font size').click();
  await settledSize(15);
  await waitWrite(15);
  assert.ok(Math.abs(await sampleTextPx() - 12 * 15 / 14) < 0.05, `increasing 14 to 15 px scales the text (got ${await sampleTextPx()})`);
  assert.equal(await stepper('Reset').isVisible(), true);
  // Three clicks in one frame must all count: the workspace settles on 18 px.
  await clickSteps('Increase font size', 3);
  await settledSize(18);
  await waitWrite(18);
  assert.equal(await stepper('Increase font size').getAttribute('aria-disabled'), 'true', 'increase is disabled at 18 px');
  const writesAtMax = writes.length;
  await stepper('Increase font size').click({ force: true }); // aria-disabled keeps the element clickable, so force the click to prove it is a no-op
  assert.equal(writes.length, writesAtMax, 'a disabled increase sends nothing');
  assert.equal(await fontValue(), '18 px');
  // Keyboard focus survives the disabled step.
  await stepper('Increase font size').focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Increase font size');
  // Reset returns to 14 px and focus stays on the stepper.
  await stepper('Reset').click();
  await settledSize(14);
  await waitWrite(14);
  assert.equal(await stepper('Reset').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Decrease font size');
  // Decrease to the 12 px floor.
  await clickSteps('Decrease font size', 2);
  await settledSize(12);
  assert.equal(await stepper('Decrease font size').getAttribute('aria-disabled'), 'true', 'decrease is disabled at 12 px');
  // The value survives a reload from the saved settings.
  await clickSteps('Increase font size', 2);
  await settledSize(14);
  await clickSteps('Increase font size', 2);
  await settledSize(16);
  await page.reload();
  await page.getByRole('combobox', { name: 'Theme', exact: true }).waitFor();
  await settledSize(16);
  assert.equal(await fontValue(), '16 px');
  // A failed save rolls back the store, the stepper and the workspace scale, and says so.
  rejectSave = true;
  await stepper('Increase font size').click();
  await page.getByRole('alert').filter({ hasText: 'Could not save text size. Reverted to 16 px.' }).waitFor();
  await settledSize(16);
  await waitWrite(17);
  rejectSave = false;
  await stepper('Reset').click();
  await settledSize(14);
  assert.equal(await page.getByRole('alert').filter({ hasText: 'Could not save text size' }).count(), 0, 'a later successful save clears the error');
  assert.ok(writes.length > writesBeforeFont);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: join(output, 'appearance-390.png'), fullPage: true });

  // Example desktop IPC stand-in: no Electron, native window, provider or account calls.
  await page.addInitScript(() => {
    const activeTitleBar = localStorage.getItem('example-title-bar') ?? 'system';
    const state = () => {
      const titleBar = localStorage.getItem('example-title-bar') ?? 'system';
      return { supported: localStorage.getItem('example-decoration-supported') !== 'false', titleBar, activeTitleBar, restartRequired: titleBar !== activeTitleBar };
    };
    window.mingleWindowDecoration = {
      getState: async () => {
        if (localStorage.getItem('example-decoration-load-error')) throw new Error('Example load failure');
        return state();
      },
      setTitleBar: async value => {
        if (localStorage.getItem('example-decoration-save-error')) throw new Error('Example save failure');
        localStorage.setItem('example-title-bar', value);
        return state();
      },
    };
  });
  const titleBar = () => page.getByRole('combobox', { name: 'System title bar', exact: true });
  const chooseTitleBar = async name => { await titleBar().click(); await page.getByRole('option', { name, exact: true }).click(); };
  const expectTitleBar = name => page.waitForFunction(name => {
    const control = document.querySelector('#st-title-bar');
    return control?.textContent?.includes(name) && control.getAttribute('aria-disabled') !== 'true';
  }, name);
  const writesBeforeDecoration = writes.length;
  await page.reload();
  await expectTitleBar('Show (default)');
  await chooseTitleBar('Hide');
  await expectTitleBar('Hide');
  await page.getByRole('status').filter({ hasText: 'Saved. Quit and reopen Mingle' }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: join(output, 'linux-title-bar-390.png'), fullPage: true });
  await page.reload(); // Simulates reopening with the saved native frame option.
  await expectTitleBar('Hide');
  await page.getByRole('status').filter({ hasText: 'Applies to this Linux device only.' }).waitFor();
  await page.evaluate(() => localStorage.setItem('example-decoration-save-error', 'true'));
  await chooseTitleBar('Show (default)');
  await page.getByRole('alert').filter({ hasText: 'Could not save the title bar choice.' }).waitFor();
  await expectTitleBar('Hide');
  await page.evaluate(() => localStorage.removeItem('example-decoration-save-error'));
  await chooseTitleBar('Show (default)');
  await expectTitleBar('Show (default)');
  await page.reload();
  await expectTitleBar('Show (default)');
  await page.evaluate(() => localStorage.setItem('example-decoration-load-error', 'true'));
  await page.reload();
  await page.getByRole('alert').filter({ hasText: 'Could not load the title bar choice.' }).waitFor();
  await page.evaluate(() => localStorage.removeItem('example-decoration-load-error'));
  await page.getByRole('button', { name: 'Retry title bar settings', exact: true }).click();
  await expectTitleBar('Show (default)');
  await page.evaluate(() => localStorage.setItem('example-decoration-supported', 'false'));
  await page.reload();
  await page.getByRole('combobox', { name: 'Theme', exact: true }).waitFor();
  assert.equal(await titleBar().count(), 0, 'non-Linux desktops keep their existing frame');
  assert.equal(writes.length, writesBeforeDecoration, 'device title bar preference never writes app or account settings');
  assert.deepEqual(unexpected, []); assert.deepEqual(errors, []);
  console.log(`Appearance browser acceptance passed: monochrome themes, legacy color ignored, keyboard, save recovery, narrow layout; Example Linux title bar default, persistence, restore, load/save failures and platform gating. Screenshots: ${output}`);
} finally { await browser?.close(); await server?.close(); }
