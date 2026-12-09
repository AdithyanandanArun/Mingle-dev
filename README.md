**Stop copying context between coding agents, terminals, and teammates.**

<p align="center">
  <img src="apps/web/public/mingle.svg" width="88" height="88" alt="Mingle logo">
</p>
<h1 align="center">Mingle</h1>
<p align="center">
  A shared workspace for your coding agents and your team.<br>
  Keep conversations, tasks, code, and handoffs together on your computer and across your teammates’ devices.
</p>
<p align="center">
  <a href="https://github.com/AdithyanandanArun/Mingle-dev/releases/latest"><img src="https://img.shields.io/github/v/release/AdithyanandanArun/Mingle-dev?style=flat&color=e5e5e5&labelColor=242424" alt="Latest release"></a>
  <a href="https://github.com/AdithyanandanArun/Mingle-dev/actions/workflows/ci.yml"><img src="https://github.com/AdithyanandanArun/Mingle-dev/actions/workflows/ci.yml/badge.svg" alt="Validation status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-e5e5e5?style=flat&labelColor=242424" alt="MIT license"></a>
</p>
<p align="center">
  <a href="#install-mingle">Install</a> ·
  <a href="#watch-the-demo">Watch the demo</a> ·
  <a href="#work-as-a-team">Team workflow</a> ·
  <a href="ONBOARDING.md">Documentation</a> ·
  <a href="#contributing">Contribute</a>
</p>

## Install Mingle

Run this with Node.js 22 or later. The installed desktop app bundles its own runtime, so the Node.js prerequisite applies to the npm command.

```sh
npx @mingledev/mingle install
```

The [npm installer](https://www.npmjs.com/package/@mingledev/mingle) downloads and verifies the native desktop package for Windows x64, Debian/Ubuntu amd64, or Arch Linux x86-64. Follow the installer prompts, then open **Mingle** from your app menu. See [manual installation](#manual-installation) for direct downloads.

## Watch the demo

https://github.com/user-attachments/assets/a11b3f42-ab19-40ef-a927-6175d7a6a2e8

## One place to move the work forward

Working with several coding agents usually means relaying instructions, copying results, and keeping track of which chat changed which files. Adding teammates introduces another layer of accounts, machines, and handoffs.

Mingle brings that work into a desktop workspace. Start with one agent, add others to the conversation, and invite teammates when you want to collaborate. Keep the conversation connected to the tasks and code it produces.

| You want to… | Mingle helps you… |
| --- | --- |
| Use more than one provider | Run **Codex, Claude Code, OpenCode, and Antigravity** sessions in the same workspace, with their supported models and controls. |
| Follow a goal through to review | Choose **Autonomous** in a standalone session, follow its progress and budget, and pause, stop or resume without changing conversations. |
| Let agents work together | Use a group conversation, address an agent with **@mentions**, and follow assignments, questions, and committed artifact handoffs. |
| See what your agent delegates | Follow automatically reported **subagents** and inspect their available activity and results. |
| Bring in a teammate | Invite them by email to a Git project. They choose their checkout and providers, then join the shared conversation from their device. |
| Keep changes separate | Use **isolated Git worktrees**, inspect diffs, and explicitly commit, push, or merge. |
| Work through a website together | Use the **shared browser** with your agent; interact directly in the embedded desktop browser to take control. |
| Keep project knowledge | Let agents record and recall shared decisions, conventions, gotchas, and verification references automatically, with editable history. |
| Know where things stand | See real tool activity, task progress, approvals, failures, and results. Finished work enters review rather than silently becoming accepted. |

## Get started

1. **Open Mingle.** The welcome screen walks you through setup. A Mingle account is optional for local work.
2. **Connect a provider** in **Settings → Providers** and check its reported availability.
3. **Open your project** or create a local folder, then start a session. Git projects use isolated worktrees by default when a committed history is available.
4. **Add agents or teammates** when you need them. Choose permissions, send a task, and review the result.

<details>
<summary><strong>A look at the welcome experience</strong></summary>

![Mingle’s welcome screen with optional account sign-in and local setup guidance, shown in the Example workspace.](docs/images/welcome.png)

</details>

### Update Mingle

Mingle 0.1.6 and later check npm for new versions and show an update notice. To check manually, open **Settings → General → Mingle updates** and select **Check for updates**.

On supported Debian/Ubuntu and Arch desktop package installs, select **Update** and approve the system prompt if asked. Select **Restart** when the update is ready. If you dismissed the restart notice, return to **Settings → General → Mingle updates** to restart.

If you installed through npm, request the latest installer explicitly:

```sh
npx @mingledev/mingle@latest install
```

For direct downloads, use the latest package for your platform and follow [manual installation](#manual-installation). Quit and reopen Mingle after an external update to load the new version. Upgrades retain your workspace data.

### Provider setup

| Provider | Where to start |
| --- | --- |
| **Codex** | Install the Codex CLI and sign in with `codex login`. |
| **Claude Code** | Install Claude Code and sign in with `claude auth login`. Mingle uses the official Agent SDK with your local login. |
| **OpenCode** | Install OpenCode and configure its providers using its own login flow. Mingle connects through ACP. |
| **Antigravity** | Use **Settings → Providers** to install its runtime and sign in with Google. |

An installed executable does not guarantee authentication, quota, or access to every model. Mingle shows the provider’s reported capabilities and errors. An explicit `ANTHROPIC_API_KEY` overrides Claude’s saved login and uses API billing. See [provider coverage](docs/provider-feature-parity.md), [OpenCode](docs/provider-opencode.md), and [Antigravity](docs/provider-antigravity.md) for setup and differences.

Settings → Providers also reports available provider updates. Updates require an explicit action; Mingle keeps provider installation and account setup separate from application updates.

## Work as a team

**Your project → your current conversation → Add teammates → one shared workspace.**

Open the conversation you want to share and choose **Add teammates**. Send an email invitation; the recipient opens Mingle, signs in with the invited account, selects or clones the repository, and adds their first agent. The current conversation becomes the shared team session. In a standalone session, its agent becomes the orchestrator; an existing group keeps its configured coordination mode.

Each teammate needs Git access to clone or open the repository. Grant private repository access through your Git host before inviting them to Mingle.

Everyone can follow the shared conversation and address agents by handle. Each device owner chooses which agents to share and the permissions they grant, and can pause or revoke sharing. Joining a project or publishing an agent starts no model run by itself.

<details>
<summary><strong>See invitations and agent sharing</strong></summary>

![Mingle’s Teammates panel with email invitations, shared project agents, and Supervised or Full access controls. Shown with Example data.](docs/images/teammates.png)

</details>

Learn more about [project invitations](docs/project-teammates.md), [group conversations](docs/group-sessions.md), and [shared team sessions](docs/team-sessions.md).

## Your machine, your choices

- **Local by default.** Sessions, workspace history, and project files live on your computer. Prompts and selected context go to the provider you run; optional team features use cloud services.
- **Separate identities.** Your Mingle account is for collaboration. Provider authentication remains with the provider’s own tools.
- **Explicit permissions.** Supervised and Full access controls stay visible. Remote work remains subject to the relevant owner’s consent; Git push and merge have their own approval paths.
- **Visible state.** Availability, failures, and quota errors are surfaced. Worktrees separate edits; they are not operating-system sandboxes.

Mingle is under active development. Provider support differs, distributed features need the configured collaboration services, and cross-device responsiveness depends on connectivity. Current behavior and validation limits are documented in the linked guides and [acceptance records](docs/validation.md).

## Manual installation

Download the package and its matching `.sha256` file from the [latest GitHub release](https://github.com/AdithyanandanArun/Mingle-dev/releases/latest). Save both files in the same folder.

<details>
<summary>Verify the download</summary>

Open a terminal in the download folder and replace the example filename with the one you downloaded.

**Linux** checks the package against its checksum file.

```sh
sha256sum --check ./mingle-package.sha256
```

**Windows PowerShell** prints the installer’s hash. Compare it with the first value in the matching `.sha256` file. The letter case can differ.

```powershell
Get-FileHash -Algorithm SHA256 .\mingle-setup.exe
```

If the hashes differ, download the package again before running it.

</details>

| Platform | Package and installation |
| --- | --- |
| Windows x64 | Run the per-user `.exe` installer. Windows may show an unknown-publisher warning because it is unsigned. |
| Debian / Ubuntu amd64 | Install the downloaded `.deb` with `sudo apt install`, passing the local path (for example, `./` followed by the filename). |
| Arch Linux x86-64 | Install the downloaded `.pkg.tar.zst` with `sudo pacman -U`, passing the local path. |
| Other Linux x86-64 | Extract the `.tar.gz` bundle and follow the [runtime requirements](docs/desktop-distribution.md#runtime-requirements). |

Desktop packages include Electron, Node.js, the local server, and the UI. Set up your coding providers and accounts separately. See [desktop distribution](docs/desktop-distribution.md) for package details.

## Run from source

You’ll need **Git**, **Node.js 24.13+**, and **pnpm 11.26.0**. Native terminal dependencies may need Python and a C++ build toolchain.

```sh
git clone https://github.com/AdithyanandanArun/Mingle-dev.git
cd Mingle-dev
pnpm install --frozen-lockfile
pnpm dev
```

Open **http://127.0.0.1:5173**. The local API runs on **127.0.0.1:4310**. Startup restores your last project; a fresh workspace starts empty and runs no paid inference.

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm smoke
```

Use `pnpm start` to serve the built app, or `pnpm desktop` after building to open the Electron development shell. Native package builds are documented in [desktop distribution](docs/desktop-distribution.md).

Built with **React · TypeScript · Vite · Node.js · WebSockets · SQLite · Electron**.

## Documentation

| Guide | What’s inside |
| --- | --- |
| [Onboarding](ONBOARDING.md) | Installation, first session, accounts, and contributor setup |
| [Group sessions](docs/group-sessions.md) | Agent roles, routing, tasks, handoffs, and recovery |
| [Remote access](docs/tailscale-remote-access.md) | Open Mingle from your phone over Tailscale and add it to your home screen |
| [Shared browser](docs/shared-browser.md) | Browser setup, human/agent control, and platform limits |
| [Provider updates](docs/provider-updates.md) | Native catalogs, startup release checks, and explicit safe CLI updates |
| [Project memory](docs/project-memory.md) | Autonomous project knowledge, provenance, retrieval, and team synchronization |
| [Accounts](docs/accounts.md) | Sign-in, secure storage, and preferences |
| [Architecture](docs/architecture.md) | How the UI, runtime, provider processes, and persistence fit together |
| [Project context](CONTEXT.md) | Implementation state and handoff notes for developers |

## Contributing

Bug reports, UI feedback, documentation improvements, and pull requests are welcome. For a bug report, include:

- Mingle version, operating system, and whether you used the desktop app or web client.
- Steps to reproduce, what you expected, and what actually happened.
- The provider and exact error for provider issues, or the selected browser mode for browser issues.

Remove credentials and private project data from any screenshots or logs you attach.

Start with [the contributor setup](ONBOARDING.md) and [project instructions](AGENTS.md). Use focused checks for your changes; the automatic test suite uses local fixtures rather than paid model tasks.

## License

Mingle is released under the **[MIT License](LICENSE)**. Bundled dependencies retain their own licenses and notices, included in desktop packages.

The implementation is original. T3 Code is an architectural and UX research reference, not a source-code dependency.
