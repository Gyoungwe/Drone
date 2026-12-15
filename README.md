<p align="center">
  <img src="assets/icons/512x512.png" alt="Drone logo" width="112">
</p>
<h1 align="center">Drone</h1>
<p align="center">
  An autonomous research workbench backend and harness built on <a href="https://www.npmjs.com/package/@earendil-works/pi-coding-agent">Pi 1.9.0</a>: shares <code>~/.pi/agent</code> natively with the Pi CLI, pairs with the native <a href="https://github.com/Gyoungwe/drone-nsh">Drone NSH</a> desktop UI, driven by pure Pi extensions with multi-bot orchestration and single-scope authorization.
</p>
<p align="center">
  <a href="https://github.com/Gyoungwe/Drone/releases"><img src="https://img.shields.io/github/v/release/Gyoungwe/Drone?style=flat-square&color=111111" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Gyoungwe/Drone?style=flat-square" alt="License MIT"></a>
  <a href="https://github.com/Gyoungwe/Drone/releases"><img src="https://img.shields.io/github/downloads/Gyoungwe/Drone/total?style=flat-square" alt="Downloads"></a>
  <a href="https://github.com/Gyoungwe/Drone/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Gyoungwe/Drone/ci.yml?style=flat-square" alt="CI"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.0-339933?logo=nodedotjs&style=flat-square" alt="Node >=24.0">
  <img src="https://img.shields.io/badge/platform-macOS%20arm64%20%2F%20Windows%20x64-0a66c2?style=flat-square" alt="macOS arm64 / Windows x64">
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

### 1. Native Pi 1.9.0 & Shared `~/.pi/agent`

Drone embeds the official `@earendil-works/pi-coding-agent` (`1.9.0`) and `@earendil-works/pi-ai` (`1.9.0`) runtime directly in the Node NSH host process without isolating it from the Pi CLI:

- **Shared runtime state** — sessions, OAuth/API credentials, model catalogs, and third-party TypeScript extensions under `~/.pi/agent` work identically across Drone and the Pi CLI. Drone-private files live strictly under `~/.pi/agent/drone/`.
- **Pi-native tooling & MCP** — enables native `tool_search` and native MCP server wiring (`MCP_RUNTIME_KIND = "pi-native"`), alongside two-phase project trust prompts before loading project-local resources.

### 2. Pure Pi Extensions + `@gyoungwe/drone-harness`

This repository ships the Drone NSH host backend (credential custody, permission gates, task authorization, compute runner, storage registry, bot sub-sessions, and HTTP/SSE gateway), shared contracts, and the built-in harness [`packages/harness/`](packages/harness/). The native desktop frontend lives in [Gyoungwe/drone-nsh](https://github.com/Gyoungwe/drone-nsh). All domain capabilities are pure Pi extensions published from [Gyoungwe/drone-pi-extensions](https://github.com/Gyoungwe/drone-pi-extensions) and can also be installed standalone in the standard Pi CLI.

Version-pinned extensions are bundled via [`extension-packages/extensions.lock.json`](extension-packages/extensions.lock.json):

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

## Installation & Upgrades

Download prebuilt Drone NSH releases from [GitHub Releases](https://github.com/Gyoungwe/Drone/releases):

| Platform | Installer / Archive |
| --- | --- |
| macOS (Apple Silicon) | `drone-mac-arm64.dmg` |
| Windows (x64) | `drone-windows-x64.zip` |

> **macOS Homebrew Cask**: Install or upgrade with `brew tap Gyoungwe/drone && brew trust Gyoungwe/drone && brew install --cask drone` (`brew upgrade --cask drone`; `brew trust` is only needed once on newer Homebrew).
> **macOS first launch**: Releases are currently ad-hoc signed (not notarized). If Gatekeeper blocks launch, run `xattr -cr /Applications/Drone.app` (or allow in **System Settings → Privacy & Security**). Signed Ed25519 hot-update bundles notify and update the NSH host runtime in place.
> **Mobile Companion**: Pair via **Settings → Mobile Link** to open the built-in mobile web app served by the NSH gateway over HTTPS (e.g. Tailscale `*.ts.net`).
> **Windows Code Signing**: Portable Windows archives are pre-wired for free open-source Authenticode signing via SignPath Foundation (see [`docs/code-signing-policy.md`](docs/code-signing-policy.md)).

---

## Architecture & Development

Drone pairs the native desktop frontend ([`Gyoungwe/drone-nsh`](https://github.com/Gyoungwe/drone-nsh)) with this 5-workspace npm monorepo (`packages/backend`, `packages/shared`, `packages/contracts`, `packages/compute`, `packages/harness`) and strict trust boundaries (see [`docs/PI-INJECTION.md`](docs/PI-INJECTION.md)).

```mermaid
flowchart LR
  NSH["Gyoungwe/drone-nsh\nNative Desktop UI"] --> Backend["packages/backend\nNSH Host + Pi 1.9.0 SDK + Services"]
  Backend --> Shared["packages/shared\nDomain Types & Transcript Reducer"]
  Backend --> Contracts["packages/contracts\n@gyoungwe/drone-contracts"]
  Backend --> Compute["packages/compute\nSSH / Slurm & Local Compute"]
  Backend --> Harness["packages/harness\n@gyoungwe/drone-harness"]
  Backend --> Ext["drone-pi-extensions\nPinned pure Pi extensions\n(extension-packages/extensions.lock.json)"]
```

- [`packages/shared/`](packages/shared/) — shared domain types, schemas, and transcript reducer
- [`packages/contracts/`](packages/contracts/) — `@gyoungwe/drone-contracts` public protocol and permission helpers
- [`packages/backend/`](packages/backend/) — pure Node NSH host services and the sole Pi 1.9.0 SDK runtime boundary
- [`packages/compute/`](packages/compute/) — compute job orchestration (local, Docker, SSH/Slurm)
- [`packages/harness/`](packages/harness/) — `@gyoungwe/drone-harness` built-in agents, playbooks, and delivery review gates
- [`extension-packages/`](extension-packages/) — commit- and SHA-256-pinned pure Pi extension lockfile (`extensions.lock.json`)

### Quick Start

Prerequisites: **Node.js >= 24.0**.

```bash
npm ci
npm run stage:extension-packages
npm run build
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
