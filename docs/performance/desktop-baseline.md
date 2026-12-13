# Desktop footprint baseline (Phase 0 of issue #24)

This is a measurement, not an optimisation. It records what the Electron desktop costs today on one Linux machine, and the budgets derived from it. The budgets are provisional. See [budgets.json](budgets.json).

- Script: `scripts/measure-desktop-footprint.mjs` (commit `e7881bc`)
- Electron 44.9.0 from `apps/desktop/node_modules`, unpackaged (dev) app, backend run through `tsx` from `apps/server/src/index.ts`
- Web UI built from `apps/web` (`apps/web/dist`) before measuring
- Each run used a fresh, disposable `XDG_CONFIG_HOME` and `MINGLE_DATA_DIR`, so every run was a first-run profile with no sessions, projects or credentials.

## Machine

| Item | Value |
| --- | --- |
| CPU | 11th Gen Intel(R) Core(TM) i5-1135G7 @ 2.40GHz |
| Logical CPUs (`nproc`) | 8 |
| Memory (`free -m`) | 7564 MB total. At the start of the session about 5.0 GB was used and 2.2 GB of swap was in use. About 4.4 GB was used when the last run finished. |
| Kernel (`uname -r`) | 7.3.4-arch1-1 |
| Display | Wayland session (`WAYLAND_DISPLAY=wayland-1`), `DISPLAY=:1` set |
| Node (script and backend) | v26.8.2. On PATH, `node` resolves to the installed runtime `/opt/mingle/resources/runtime/bin/node`. |

This is a mid-range laptop, not a low-end device. Another session's `vitest` run was active during the measurements. It was not started by these runs and was not touched.

## Commands

Build the web UI (`pnpm` is not on PATH here, so the Vite binary is run directly):

```sh
cd apps/web && node node_modules/vite/bin/vite.js build
```

Measure (each run takes about 30 s closed and about 60 s with `--browser`):

```sh
node scripts/measure-desktop-footprint.mjs apps/desktop/node_modules/electron/dist/electron --json /tmp/mingle-footprint/closed-1.json --idle-seconds 15
node scripts/measure-desktop-footprint.mjs apps/desktop/node_modules/electron/dist/electron --browser --json /tmp/mingle-footprint/browser-1.json --idle-seconds 15
```

Runs `closed-2` and `browser-2` used the same commands with different output names. Raw JSON stayed in `/tmp` and is not committed.

## Method

- **Process accounting.** `/proc` is walked from the spawned Electron PID. Each descendant is classified by its Chromium `--type` switch, or by its command line for the backend (`apps/server/src/index.ts`) and for helpers. CPU is the tick delta over the idle window. RSS is read at the end of the window.
- **Cold start.** All times count from spawn. `workspacePageMs` is when the workspace page target first appears over CDP. `usableWorkspaceMs` is when the usable-workspace condition below first holds.
- **Usable-workspace condition** (checked with `Runtime.evaluate`):
  `document.readyState === 'complete'` and `.app` exists and `#main > header.header` exists and `.sidebar button[aria-label="Search sessions and commands"]` exists and `.startup` does not exist. The selectors come from `App.tsx`, `Header.tsx`, `Sidebar.tsx` and `Shell.tsx`.
- **Onboarding.** A first-run profile always shows onboarding. The harness clicks "Skip onboarding" (about 101 ms) before idle measurement. The usable time does not wait for it.
- **Idle.** A 15 s window with the browser closed, after a 1.5 s settle. Focus and lifecycle emulation keep timers at full rate.
- **Lag probe.** A 10 s `setTimeout` (50 ms) drift probe in the workspace renderer. It measures main-thread scheduling delay, not input latency.
- **Embedded browser (`--browser`).** The harness calls the Electron-owned host's authenticated HTTP endpoint and CDP-style WebSocket, the same contract the server uses. It does not drive the UI. It opens one `about:blank` tab, measures a 15 s window and a second lag probe, then opens four more tabs and measures the tree. It closes all tabs and measures again after 2 s.
- **Cleanup.** Electron gets `Browser.close` over CDP, then SIGTERM and SIGKILL to its process group after the timeouts. The script then sweeps the group and removes the scratch directory. This runs on success, failure, SIGINT, SIGTERM and SIGHUP. Each run records `cleanup.leftoverProcesses` in the JSON, and every run reported 0.

## Results

Idle, browser closed, 15 s window. RSS is in MB and CPU is in percent of one core. Each cell is `processes · CPU · RSS`.

| Process group | closed-1 | closed-2 | browser-1 (pre-open) | browser-2 (pre-open) |
| --- | --- | --- | --- | --- |
| Electron main | 1 · 0.13% · 210.3 | 1 · 0% · 210.5 | 1 · 0.07% · 210.1 | 1 · 0.07% · 213.2 |
| Renderer | 2 · 0.20% · 210.4 | 2 · 0.07% · 210.4 | 2 · 0.13% · 210.5 | 2 · 0.13% · 212.0 |
| GPU | 1 · 0.53% · 159.2 | 1 · 0.13% · 159.8 | 1 · 0.33% · 159.6 | 1 · 0.20% · 159.1 |
| Zygote | 3 · 0% · 128.9 | 3 · 0% · 128.4 | 3 · 0% · 128.4 | 3 · 0% · 130.0 |
| Utility | 1 · 0% · 86.0 | 1 · 0% · 85.4 | 1 · 0% · 85.9 | 1 · 0.07% · 84.9 |
| Backend Node | 1 · 0.07% · 212.3 | 1 · 0.13% · 208.9 | 1 · 0.07% · 188.0 | 1 · 0.13% · 188.4 |
| esbuild (tsx, transient) | 1 · 0.07% · 16.3 | 1 · 0.07% · 14.7 | absent | absent |
| image loader (glycin, transient) | 1 · 0% · 16.5 | 1 · 0% · 16.4 | 1 · 0% · 16.5 | 1 · 0% · 16.6 |
| sandbox helper (bwrap, transient) | 2 · 0% · 3.3 | 2 · 0% · 3.3 | 2 · 0% · 3.3 | 2 · 0% · 3.3 |
| **Total** | **13 · 1.0% · 1043.2** | **13 · 0.4% · 1037.8** | **12 · 0.6% · 1002.3** | **12 · 0.6% · 1007.5** |

The first browser-mode column is the idle window before the browser opens. The browser-mode runs take their idle total from this window.

Embedded browser, one `about:blank` tab, then five tabs, then after closing:

| Measure | browser-1 | browser-2 |
| --- | --- | --- |
| Tree RSS with browser open (single snapshot, 1.5 s after the tab) | 1087.6 MB | 1093.6 MB |
| **One-tab RSS delta vs closed idle** (`browserOpenRssDeltaMB`) | **+85.3 MB** | **+86.1 MB** |
| Browser-open window (15 s), total RSS / CPU | 1056.3 MB / 0.8% (10 processes) | 1060.6 MB / 1.06% (10 processes) |
| Group delta vs closed idle at window end | renderer +72.5 (+1 proc), main +0.5, utility +0.4, GPU +0.3, backend +0.1, image loader −16.5 and sandbox −3.3 (transient exits) | renderer +72.1 (+1 proc), main +0.5, utility +0.3, GPU +0.3, zygote −0.2, image loader −16.6 and sandbox −3.3 (transient exits) |
| Five tabs: tree RSS / growth from one tab | 1391.6 MB / +304.0 MB | 1396.0 MB / +302.4 MB |
| **Per-tab growth, tabs 2 to 5** (`perTabGrowthMB`) | **76.0 MB** (7 renderers, 14 processes) | **75.6 MB** (7 renderers, 14 processes) |
| After closing all tabs (2 s), vs closed idle | 973.1 MB (−29.2) | 977.3 MB (−30.2) |

Cold start and main-thread lag:

| Run | Mode | Spawn to workspace page (ms) | Spawn to usable workspace (ms) | Idle lag mean / p95 / max (ms, 10 s) | Lag with browser open (mean / p95 / max) |
| --- | --- | --- | --- | --- | --- |
| closed-1 | closed | 1460 | 2971 | 0.19 / 0.4 / 0.5 | n/a |
| closed-2 | closed | 1585 | 3244 | 0.28 / 0.4 / 0.5 | n/a |
| browser-1 | browser | 1163 | 2788 | 0.25 / 0.4 / 0.8 | 0.29 / 0.4 / 0.7 |
| browser-2 | browser | 1184 | 2613 | 0.27 / 0.4 / 0.5 | 0.21 / 0.4 / 0.5 |

Each run's `cleanup` field reported `leftoverProcesses: 0` and `scratchRemoved: true`. After each run I also checked `ps` for electron, mingle-desktop and the backend, and checked for leftover `/tmp/mingle-desktop-footprint-*` directories. Both were clean. The only stray process seen was an esbuild belonging to a `vitest` run started outside this task. I left it alone.

## What dominates

- **Memory at idle.** Chromium's fixed cost is about 76% of the closed-idle tree: Electron main (about 210 MB), the two renderers (about 210 MB), GPU (about 160 MB), three zygotes (about 128 MB) and utility (about 86 MB). The backend Node process is about 20% (188 to 212 MB). Transient helpers add 20 to 36 MB, and the dev `tsx`/esbuild service accounts for some of the rest. The embedded browser is not part of the idle footprint.
- **Per tab.** Each embedded tab costs about 76 MB, almost entirely one Chromium renderer. The first tab is +85 MB, of which about 72 MB is that renderer.
- **CPU.** Idle CPU is below 1.1%. The GPU process has the largest share at idle.
- **Responsiveness.** The main-thread drift probe stays below 1 ms mean and max in every run, with the browser closed or open. Responsiveness is not the problem at this measurement level.
- **Time to usable.** A little over 1.1 to 1.6 s reaches the workspace page, and 2.6 to 3.2 s reaches a usable shell. The script cannot split the rest into backend readiness and UI bootstrap, so the split is not measured.

Hypotheses for Phase 1, not yet tested: the backend's 190 to 210 MB, which is the largest Mingle-owned cost, and the per-tab renderer process. Measuring those requires changes, so they are not part of Phase 0.

## Budgets

Derived in [budgets.json](budgets.json). Each budget is the worst relevant run times 1.2, rounded up. All six budgets are measured, so none is null.

| Budget | Value | Worst measured run |
| --- | --- | --- |
| `coldStartMs` (spawn to workspace page) | 1902 ms | 1585 ms (closed-2) |
| `usableWorkspaceMs` | 3893 ms | 3244 ms (closed-2) |
| `idleTotalRssMB` (browser closed) | 1252 MB | 1043.2 MB (closed-1) |
| `idleCpuPercent` (browser closed) | 1.2% | 1.0% (closed-1) |
| `browserOpenRssDeltaMB` (one tab) | 104 MB | 86.1 MB (browser-2) |
| `perTabGrowthMB` | 92 MB | 76.0 MB (browser-1) |

These budgets are provisional for the reasons above and must be re-measured on a low-end machine before they gate regressions.

## Limitations

- **Hardware.** One mid-range laptop with 8 threads and 7.5 GB RAM, with 2.2 GB of swap in use when the runs started. Budgets must be re-measured on a low-end machine, and ideally on Windows and macOS.
- **Dev build only.** The backend ran unpackaged through `tsx`, and the esbuild service it starts appears in the numbers. A packaged build (`apps/server/dist`) was not built, so packaged cold start and RSS are not measured. Packaged numbers may be lower.
- **Fresh profile.** Every run was a first run with no sessions, projects or history. A returning user with real data was not measured, so idle RSS may understate real use.
- **Blank tabs.** The embedded browser opened `about:blank` tabs through the host contract, not through the UI. Real sites, the browser panel and tab presentation were not measured, so the per-tab figure is a lower bound.
- **Noise.** RSS is a snapshot. Transient helpers (glycin image loader, bwrap, esbuild) start and exit, which moves totals by about ±30 MB. The browser delta is a single snapshot 1.5 s after the tab opens. The window-end group deltas (+54 MB for one tab) are lower because the helpers exited, so the snapshot figure is the conservative one used for the budget.
- **Cold cache.** An exploratory run before the script fixes reached the workspace page in 4.4 s, which likely reflects a cold page cache. That run is not in the table. The reported runs used a warm cache.
- **Short responsiveness.** Lag was probed for 10 s per window, with no input events. Long-session behaviour (hours of use, memory growth, GC pauses under load) was not measured.
- **Not measured:** packaged builds; Windows and macOS; low-end hardware; real provider sessions or agents running; returning-user profiles; real websites in tabs; long sessions; per-page attribution of the two idle renderers.
- **Electron feature state.** GPU acceleration was left at Electron's default. No `--disable-gpu` flag was passed.
