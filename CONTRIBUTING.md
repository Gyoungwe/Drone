# Contributing

Thanks for your interest in contributing! This document covers the development workflow and the conventions that keep this project maintainable.

## Getting started

1. Fork the repository and clone your fork.
2. Install **Node.js >= 24.0**.
3. Install dependencies and stage bundled extensions:

```bash
npm ci
npm run stage:extension-packages
```

The native desktop frontend lives in [Gyoungwe/drone-nsh](https://github.com/Gyoungwe/drone-nsh); this repository owns the Node NSH host backend, shared contracts, compute runner, and `@gyoungwe/drone-harness`.

## Pull request workflow

1. Create a branch from `main` (`feat/...`, `fix/...`).
2. Make your changes.
3. Before opening the PR, make sure all of these pass locally:

```bash
npm run lint
npm run typecheck
npm run test
```

4. Open a PR against `main`. CI runs the same checks and must be green before merge.
5. PRs are merged with squash merge, so don't worry about a messy local history — but do write a clear PR title, since it becomes the commit message.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/): `feat: ...`, `fix: ...`, `refactor: ...`, `docs: ...`, `test: ...`, `chore: ...`.

## Project conventions

These are hard-won lessons — please follow them:

- **Formatting** is enforced by Biome: tabs, double quotes, line width 110. Run `npm run lint` instead of hand-formatting.
- **Shared contracts & domain types** live under `packages/shared/src/` and `packages/contracts/src/`; keep domain packages independent from host runtime code.
- **`packages/backend/src/session-engine/**` is the only runtime value import boundary** for the Pi SDK (`@earendil-works/*`, baseline 1.9.0); elsewhere only `import type` is allowed. SDK versions are pinned — don't upgrade casually.
- **Never commit API keys or secrets.** `models.json` uses environment variable references (`$AI_OPS_API_KEY`); keys live in your shell environment only.

## Architecture pointers

- Multi-session support: `SessionRegistry` (`packages/backend/src/session/registry.ts`) holds multiple `AgentSession` instances inside `SessionService` (`packages/backend/src/session-service.ts`), which `packages/backend/src/create-backend.ts` composes into `BackendServices.sessions` alongside the domain services under `packages/backend/src/services/`.
- Permission prompts are injected via `session.bindExtensions(...)` — only modify the `confirm` handler in `makeUiContext`, don't rewrite the whole UI context.
- NSH host entry and HTTP/SSE handlers live under `packages/backend/src/nsh-host/`.

## Releasing

Releases are built by GitHub Actions and published to GitHub Releases (macOS arm64 DMG + Homebrew Cask, Windows x64 portable zip, plus optional Ed25519-signed NSH hot-update bundles):

1. Bump `version` in `package.json` and commit.
2. `git tag vX.Y.Z && git push --tags`
3. The Release workflow builds both platforms and uploads the installers.

## Reporting bugs

Open an issue with the bug report template. Include your OS, app version, and steps to reproduce. Never paste API keys, session files, or `auth.json` contents into issues.
