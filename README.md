<p align="center">
  <img src="packages/desktop/build/icons/512x512.png" alt="Drone logo" width="112">
</p>
<h1 align="center">Drone</h1>
<p align="center">
  An autonomous desktop research workbench built on <a href="https://www.npmjs.com/package/@earendil-works/pi-coding-agent">Pi 1.7.0</a>: shares <code>~/.pi/agent</code> natively with the Pi CLI, driven by pure Pi extensions, with multi-bot orchestration and single-scope authorization from planning to verified delivery.
</p>
<p align="center">
  <a href="docs/releases/v0.35.0.md"><img src="https://img.shields.io/badge/release-v0.35.0-111111?style=flat-square" alt="Release v0.35.0"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Gyoungwe/Drone?style=flat-square" alt="License MIT"></a>
  <a href="https://github.com/Gyoungwe/Drone/releases"><img src="https://img.shields.io/github/downloads/Gyoungwe/Drone/total?style=flat-square" alt="Downloads"></a>
  <a href="https://github.com/Gyoungwe/Drone/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Gyoungwe/Drone/ci.yml?style=flat-square" alt="CI"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.0-339933?logo=nodedotjs&style=flat-square" alt="Node >=24.0">
  <img src="https://img.shields.io/badge/platform-macOS%2013%2B%20(arm64%20%2F%20x64)-0a66c2?style=flat-square" alt="macOS 13+ (arm64 / x64)">
</p>
<p align="center">
  <a href="README.md">English</a> | <a href="README.zh.md">简体中文</a>
</p>

---

## Interface Overview (Workbench V2)

Drone `v0.35.0` ships **Quiet Monochrome Research Workbench v2** as its sole desktop interface — hairline layout, project-scoped sessions, bot capability assignment, and live execution inspection.

| **V2 Workbench — Project Sessions, Research Plan & Trace Inspector** |
| :---: |
| ![Drone V2 Workbench](.github/assets/v2-workbench.png) |

| **Skills, Connections & Bot Capability Matrix** | **Model Providers & Shared `~/.pi/agent` Settings** |
| :---: | :---: |
| ![Drone V2 Skills and Bot Assignment](.github/assets/v2-bots-extensions.png) | ![Drone V2 Settings and Model Providers](.github/assets/v2-settings.png) |

---

## Core Capabilities

### 1. Native Pi 1.7.0 & Shared `~/.pi/agent`

Drone embeds the official `@earendil-works/pi-coding-agent` (`1.7.0`) and `@earendil-works/pi-ai` (`1.7.0`) runtime directly in the Electron main process without isolating it from the Pi CLI:

- **Shared runtime state** — sessions, OAuth/API credentials, model catalogs, and third-party TypeScript extensions under `~/.pi/agent` work identically across Drone and the Pi CLI. Drone-private files live strictly under `~/.pi/agent/drone/`.
- **Pi-native tooling & MCP** — enables native `tool_search` and native MCP server wiring (`MCP_RUNTIME_KIND = "pi-native"`), alongside two-phase project trust prompts before loading project-local resources.

### 2. Pure Pi Extensions + `@gyoungwe/drone-harness`

This repository ships the desktop UI, host services (credential custody, permission gates, task authorization, compute runner, storage registry, bot sub-sessions), and the built-in harness [`packages/harness/`](packages/harness/). All domain capabilities are pure Pi extensions published from [Gyoungwe/drone-pi-extensions](https://github.com/Gyoungwe/drone-pi-extensions) and can also be installed standalone in the standard Pi CLI.

Nine version-pinned extensions are bundled via [`packages/desktop/extension-packages/extensions.lock.json`](packages/desktop/extension-packages/extensions.lock.json):

| Extension Package | Version | Domain Responsibility |
| --- | --- | --- |
| [`@gyoungwe/pi-core`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.1.1` | Shared task lifecycle, reply-language mirroring, and core host protocol helpers |
| [`@gyoungwe/pi-bots`](https://github.com/Gyoungwe/drone-pi-extensions) | `0.1.1` | Bot roster definitions, delegation contracts, and signed handoff records |
| [`@gyoungwe/pi-lab-tools`](https://github.com/Gyoungwe/drone-pi-extensions) | `0.1.1` | Scientific lab utilities and local tool orchestration |
| [`@gyoungwe/pi-knowledge`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.0.2` | Local knowledge vault indexing, notes, and WebDAV sync |
| [`@gyoungwe/pi-research`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.0.1` | Literature search, `pi-research.searchModel` routing, and institutional archival |
| [`@gyoungwe/pi-inquiry`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.0.1` | Structured research scoping, hypothesis formulation, and inquiry loops |
| [`@gyoungwe/pi-discovery`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.0.1` | Read-only literature & dataset discovery workflows |
| [`@gyoungwe/pi-analysis`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.0.1` | Reproducible data analysis execution and deliverable generation |
| [`@gyoungwe/pi-evidence`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.0.1` | Claim-to-evidence binding, verification cards, and audit trails |

### 3. Bot Orchestration & Single-Scope Authorization (B1–B4)

- **Bot roster & peer delegation** — manage built-in (`main`, `literature`, `knowledge`, `analysis`, `review`) and custom bots with loop/depth limits and keychain-backed approval persistence across restarts.
- **Isolated `review` bot & signed handoffs** — analysis deliverables pass through an isolated `review` bot and delivery review gate with signed handoff records before reaching the user.
- **Items, SyncPanel & provenance memory** — host-backed Items (`needs_you` decisions and armed `waits`), parent-child delegation tracking in SyncPanel, source provenance queries for memory entries, and inline bot proposal cards.
- **Approve once, run to delivery** — consent is bound to an immutable contract hash covering task goal, write directories, and acceptance criteria ([`docs/task-authorization.md`](docs/task-authorization.md)).

### 4. Research Workflows & Desktop Experience

- **Project Space & Context control** — project-level `AGENTS.md` support, live context breakdown panel, automatic context evaporation, and a harness-owned Research Skills updater.
- **Compliant institutional access** — one-time login via EZproxy / Shibboleth / CARSI / OpenAthens in an isolated session (`persist:drone-institutional`) with automatic URL template detection ([`docs/institutional-access.md`](docs/institutional-access.md)).
- **Remote compute & local knowledge** — SSH / Slurm remote compute execution ([`packages/compute/`](packages/compute/)) and local Zotero / knowledge base integration.

---

## Measured `v0.35.0` Performance & Security (macOS arm64)

Verified on the packaged `v0.35.0` macOS arm64 build ([`docs/releases/v0.35.0.md`](docs/releases/v0.35.0.md)):

| Metric | Verified Result |
| --- | --- |
| Cold start to V2 ready | **`1.58s`** |
| Node / plugin child processes | **`0`** (`4` Electron processes total) |
| Memory footprint (RSS) | **`626 MB`** idle / **`828 MB`** active |
| Clean shutdown | **`62ms`** |
| Automated test coverage | **`491`** test files across all workspaces & gates |
| Runtime hardening | Electron Fuses enabled; main-window navigation & external protocol allowlist (`http:` / `https:` / `mailto:`) |

---

## Installation & Upgrades (`v0.35.0`)

Download prebuilt macOS installers from [GitHub Releases](https://github.com/Gyoungwe/Drone/releases):

| Platform | Installer / Archive |
| --- | --- |
| macOS 13+ (Apple Silicon) | `drone-mac-arm64.dmg` / `drone-mac-arm64.zip` |
| macOS 13+ (Intel) | `drone-mac-x64.dmg` / `drone-mac-x64.zip` |

> **System requirements**: **macOS 13+** (Ventura or later; Electron 44+ drops macOS 12 support).
> **macOS Homebrew Cask**: Install or upgrade with `brew tap Gyoungwe/drone && brew trust Gyoungwe/drone && brew install --cask drone` (`brew upgrade --cask drone`; `brew trust` is only needed once on newer Homebrew).
> **macOS first launch**: Releases are currently ad-hoc signed (not notarized). If Gatekeeper blocks launch, run `xattr -cr /Applications/Drone.app` (or allow in **System Settings → Privacy & Security**). In-app update checks notify you of new releases.
> **Mobile Companion (iPhone PWA & Android APK)**: Pair via **Settings → Mobile Link**. On iPhone (iOS 16.4+), open over HTTPS (e.g. Tailscale `*.ts.net`) and tap **Share → Add to Home Screen** to enable native Web Push notifications. On Android, download `drone-android.apk` from [GitHub Releases](https://github.com/Gyoungwe/Drone/releases) (or track updates automatically with [Obtainium](https://obtainium.imranr.dev/)).
> **Windows & Code Signing**: Windows installers can be built locally from source and are pre-wired for free open-source Authenticode signing via SignPath Foundation (see [`docs/code-signing-policy.md`](docs/code-signing-policy.md)).

---

## Architecture & Development

Drone is a 5-workspace npm monorepo with strict trust boundaries (the renderer never imports Pi SDK and communicates solely through the sandboxed `window.pi` preload bridge; see [`docs/PI-INJECTION.md`](docs/PI-INJECTION.md)).

```mermaid
flowchart LR
  Desktop["packages/desktop\nElectron Main + Preload + V2 Renderer"] --> Shared["packages/shared\nhost-api contracts & transcript"]
  Desktop --> Backend["packages/backend\nPi 1.7.0 SDK + Pi-native MCP + Services"]
  Backend --> Compute["packages/compute\nSSH / Slurm & Local Compute"]
  Backend --> Harness["packages/harness\n@gyoungwe/drone-harness"]
  Backend --> Ext["drone-pi-extensions\n9 pinned pure Pi extensions\n(extensions.lock.json)"]
```

- [`packages/shared/`](packages/shared/) — typed IPC/host-api contracts and shared transcript reducer
- [`packages/backend/`](packages/backend/) — pure Node host services and the sole Pi 1.7.0 SDK runtime boundary
- [`packages/compute/`](packages/compute/) — compute job orchestration (local, Docker, SSH/Slurm)
- [`packages/harness/`](packages/harness/) — `@gyoungwe/drone-harness` built-in agents, playbooks, and delivery review gates
- [`packages/desktop/`](packages/desktop/) — Electron main process, CJS preload bridge, and React 19 V2 renderer

### Quick Start

Prerequisites: **Node.js >= 24.0**.

```bash
npm ci
npm run stage:extension-packages
npm run dev
```

Common verification commands:

```bash
npm run lint
npm run typecheck
npm run check:arch
npm test
```

For full source navigation, architectural red lines, and known pitfalls, see [`docs/INDEX.md`](docs/INDEX.md), [`docs/PI-INJECTION.md`](docs/PI-INJECTION.md), [`docs/PITFALLS.md`](docs/PITFALLS.md), and [`CONTRIBUTING.md`](CONTRIBUTING.md).

---

## Third-Party Skill Packs & License

Installers bundle three commit-pinned upstream skill packs unmodified with their original licenses: [Nature Skills](https://github.com/Yuan1z0825/nature-skills) (Apache-2.0), a curated subset of [Scientific Agent Skills](https://github.com/K-Dense-AI/scientific-agent-skills) (MIT), and [Academic Research Skills](https://github.com/Imbad0202/academic-research-skills) © Cheng-I Wu ([CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/), non-commercial only, outside Drone's MIT license). Details: [`docs/research-skill-packs.md`](docs/research-skill-packs.md).

Drone is a community project not affiliated with the Pi team (`earendil-works`), licensed under [MIT](LICENSE).
