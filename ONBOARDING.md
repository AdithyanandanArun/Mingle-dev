# Mingle onboarding

Start here to use Mingle or set up a development checkout. For the project's current state and handoff notes, read [CONTEXT.md](CONTEXT.md). Repository contributors must also follow [AGENTS.md](AGENTS.md).

## Install the desktop app

Run the npm installer with Node.js 22 or later.

```sh
npx @mingledev/mingle install
```

It downloads and verifies the native desktop package for Windows x64, Debian/Ubuntu amd64, or Arch Linux x86-64. If you prefer to download the package directly, see [manual installation](README.md#manual-installation).

Launch **Mingle** from the application menu. Desktop packages include Electron, Node, the local server and the UI. Coding-provider tools and accounts are configured separately. Signing in to a Mingle account is optional for local development sessions.

Since version **0.0.5**, Mingle includes a welcome tour with optional Mingle sign-in and local provider guidance. It remembers completion on the device; replay it in **Settings → General → Replay welcome**. Invitation links take priority over the tour.

## Set up a source checkout

Requirements: Git, Node **24.13 or later**, and pnpm **11.26.0**, as declared in [package.json](package.json). Native `node-pty` compilation may require Python and a C++ build toolchain if no compatible prebuilt binary is available. Windows installer builds additionally need NSIS 3.11; Debian package builds run on Debian/Ubuntu.

```sh
git clone https://github.com/AdithyanandanArun/Mingle-dev.git
cd Mingle-dev
pnpm install --frozen-lockfile
pnpm dev
```

Open **http://127.0.0.1:5173**. Vite serves the UI and proxies the local API on **127.0.0.1:4310**. Stop development processes with Ctrl+C.

To start a separate workspace for a reproduction on Linux or macOS, give the development server a fresh data directory:

```sh
mingle_test_data="$(mktemp -d)"
MINGLE_DATA_DIR="$mingle_test_data" pnpm dev
```

Run one development server at a time on the default ports. Keep the temporary folder until you have saved any worktrees or logs you need.

To serve a built UI with the local API:

```sh
pnpm build
pnpm start
```

Open **http://127.0.0.1:4310**. To use the Electron development shell instead:

```sh
pnpm build
pnpm desktop
```

## Configure a provider and start a session

For a first look, open the **Example** workspace. It loads sample files and idle sessions without starting an agent. Sending a message there starts a real provider run and uses your configured account’s quota.

For your own project, follow these steps:

1. Open **Settings → Providers**. Install and authenticate the provider runtime on the same computer and as the same OS user that runs Mingle. Use **Re-check** to inspect actual availability and errors.
2. For Codex, use the separately installed CLI and `codex login`. For Claude Code, use `claude auth login`. For OpenCode, configure credentials and check models in your own OpenCode installation. See [OpenCode setup](docs/provider-opencode.md#settings) for how Mingle discovers that installation. Antigravity has an explicit runtime installer and Google sign-in under Providers. See the [provider guide](README.md#provider-setup) for supported modes and differences.
3. Add an existing Git project with at least one commit. Configure its Git user identity before asking an agent to commit.
4. Create a session and select its provider, model, reasoning effort and permissions. Start with **Supervised** to review tool requests. Sessions use isolated Git worktrees by default; those separate edits but are not OS sandboxes.
5. Send a task with a clear expected result. Review the agent’s proposed changes and checks before committing, pushing or merging.

If a provider is installed but still unavailable, check its status in **Settings → Providers**. Sign in with that provider’s own tool as the same OS user, then select **Re-check**. A Mingle account is only needed for account features such as collaboration.

Use **Add agent** for local Cowork or orchestrated groups. Review each member's provider, model, permissions and workspace before sending work. Creating a group alone starts no inference. See [group sessions](docs/group-sessions.md).

An explicit `ANTHROPIC_API_KEY` in the runtime environment takes precedence over Claude's saved login and uses API billing. Mingle does not automatically load `.env`; [the example configuration](.env.example) documents variables to export through your shell or launcher. Keep actual credentials outside source control.

## Linux window title bar

On Linux desktop, **Settings → Appearance → System title bar** controls the extra bar above Mingle. Keep **Show (default)** when you use its window controls. Choose **Hide** if your window manager already handles moving, resizing and closing windows, then quit and reopen Mingle. You can choose Show again to restore it. The choice applies only to this device and is absent in browser clients and on other platforms.

If hiding the bar leaves you without usable window controls, fully quit Mingle, then launch it from a terminal with `mingle --system-title-bar`. The flag temporarily restores the system title bar for that launch, even when Hide is saved. A second launch while Mingle is already running only focuses the existing process, so quit it first. Open **Settings → Appearance** and select **Show** to make the recovery permanent; the flag does not silently reset your saved preference.

## Accounts and team collaboration

Open **Settings → Account → Continue with Google** for a Mingle identity and explicit preference sync. This is separate from provider authentication. The configured Google app is In production with basic identity scopes; no tester allowlist is needed.

Settings → Account shows whether sign-in is saved securely. On Linux, Mingle selects a detected Secret Service/KWallet backend automatically. If the keyring is locked, unlock it and choose **Retry secure storage**; this saves the current login without restarting. A missing keyring or a Node/web-only runtime keeps sign-in in memory and explains the required setup. See [account storage](docs/accounts.md#desktop-credential-storage).

For the project-first collaboration flow, open a Git project and choose **Add teammates** beside **Add agent**. Enter the teammate's email and send the invitation. They open **Join project** from the email, open installed Mingle, sign in with the invited account, select/clone the project locally and choose their first provider/model. They can choose a provider-supported permission mode, then select which local agents to share and the maximum team permission they allow. The agents are created idle; joining and sharing do not start model runs.

Open the conversation you want to share before choosing **Add teammates**. Sending an invitation makes that current conversation the shared team session and uses its agent as orchestrator, with no separate session or lead selection. Existing groups retain their configured lead and later invites retain the existing shared conversation. Choose **Supervised** or **Full access** in Teammates; raising permission requires the relevant owners to re-consent.

Use **Add agents** to add a teammate's published agent alongside local providers. Teammates open the shared session from their sidebar and use its normal group conversation. An unaddressed message follows the group's coordination mode; an explicit @handle targets that agent. Advanced setup and diagnostics remain in **Settings → Team workspace** and **Team structure**.

Email delivery needs the reviewed collaboration migration, deployed delivery function, sender secrets and a published HTTPS join page. A missing setup is shown explicitly; the app does not claim an email was sent. See [project teammates and sender setup](docs/project-teammates.md). The reviewed setup is deployed. On 2026-10-24, live Gmail receipt, installed Linux invitation opening, exact-account join and leader visibility of the recipient’s idle agent were verified using two accounts on one computer; see the [dated acceptance record](docs/project-collaboration-acceptance.md).
Remote execution is reserved for exceptional recovery: qualifying local quota/provider failure with exhausted local alternatives, or an explicit human request to recover unpublished committed work. The destination owner must approve the exact request and provider use. Git transfer, merge, push and restricted remote commands have their own approvals. Uncommitted edits are not transferred by recovery. Follow the [two-device runbook](docs/distributed-workspaces.md); complete physical-device acceptance remains outstanding.

## Verify a change

From the repository root, after dependency installation:

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm smoke
```

These are the normal [Validate workflow](.github/workflows/ci.yml) checks. Automated checks do not run paid model tasks. The smoke harness uses disposable data and exercises real local HTTP/WebSocket, terminal, Git and restart behavior.

For a change limited to the server’s application-update check, you can iterate on its focused test before running the full suite:

```sh
pnpm --filter @mingle/server test src/app-update.test.ts
```

For distributed UI changes, also run:

```sh
node --test apps/web/src/components/distributed/*.test.mjs
node scripts/distributed-browser-acceptance.mjs
```

The browser harness needs an available Chromium executable and free ports 4310 and 4451. `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` selects an existing browser. Positive cloud scenarios use explicitly labeled fixtures; passing them does not prove live OAuth or cross-device delivery. See [acceptance evidence](docs/distributed-acceptance.md).

## Data and common setup problems

Source runs use ignored `.mingle/`, or reuse an existing `.relay/` store for continuity. Desktop runs use their selected Electron user-data directory. `MINGLE_DATA_DIR` overrides the workspace data path; legacy `RELAY_*` variables remain fallbacks. The SQLite file retains the historical name `relay.sqlite`. Do not delete application data as a cleanup step: it may contain worktrees with unmerged work.

| Symptom | First check |
| --- | --- |
| Provider unavailable or login failed | Settings → Providers; executable path and login under the same OS user. |
| New isolated session cannot start | The project is a Git repository with an initial commit. |
| Development UI/API cannot bind | Ports 5173 and 4310 are free; another Mingle instance may already use them. |
| Native terminal fails | Supported Node version and native build prerequisites; reinstall dependencies for the current platform if they were copied from another one. |
| Team creation/loading fails | Verified account, correct Supabase connection, applied migrations and the surfaced error; [deployment runbook](docs/distributed-workspaces.md). |
| Sign-in disappears on exit | Whether secure desktop storage/keyring is available; memory-only storage is displayed explicitly. |

For implementation work, read [the contracts](packages/contracts/src/index.ts) and [implementation contract](docs/implementation-contract.md) before editing. Use an isolated worktree, keep commits scoped, and get the owner's permission before pushing or publishing.
