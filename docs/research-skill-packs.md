# Research skill packs: discovery is not activation

Drone 的科研技能锁表（`packages/shared/src/research-skill-sources.json`）登记 **5 个默认可分发上游公开仓库**与 **1 个可选非默认 ARS 源**，随发布包内置：

| Source | Repository | License | Indexed | Release profile |
| --- | --- | --- | ---: | --- |
| `nature` | [Yuan1z0825/nature-skills](https://github.com/Yuan1z0825/nature-skills) | Apache-2.0 | 25 | 默认可分发 |
| `scientific` | [K-Dense-AI/scientific-agent-skills](https://github.com/K-Dense-AI/scientific-agent-skills) | MIT（逐项过滤） | 162 | 默认可分发（过滤未决许可项） |
| `anthropic-office` | [anthropics/skills](https://github.com/anthropics/skills) | Apache-2.0 | 4 | 默认可分发 |
| `openai-bio` | [openai/plugins](https://github.com/openai/plugins) | MIT | 26 | 默认可分发 |
| `bioskills` | [GPTomics/bioSkills](https://github.com/GPTomics/bioSkills) | MIT | 41 | 默认可分发 |
| `academic`（ARS） | [Imbad0202/academic-research-skills](https://github.com/Imbad0202/academic-research-skills) | CC-BY-NC-4.0 | 4 | 可选非默认，不随默认包分发 |

客户端不会在启动或后台定时联网检查更新；仅当用户在「技能与连接」点击“检查更新”与“手动更新”时，才校验归档哈希、清单与路径并写入用户目录版本化 overlay，重启后生效。界面展示上游仓库 URL、分支/路径与最后检查时间，不暴露维护用锁定 commit；`local` / `auto` 等 Pi loader 标签仅用于无目录映射的本地技能。每周 GitHub Actions（或本地 `npm run skills:update`）检查上游 `main` 并提交审阅 PR，新增或删除技能会停在审阅门槛。

## Architecture

Keep the existing `CapabilityRuntime` / `CapabilityResourceLoader` boundary (not a second agent or mega-prompt):

1. **Installed source files**: immutable, commit-pinned upstream skill directories, references, manifests and scripts. Installing a skill never installs Python packages, enables services, runs scripts, or registers upstream Claude hooks/extensions.
2. **Host catalog**: all installed skills keep upstream SDK names, paths, and manual `/skill:name` invocation semantics; user skill precedence and collision diagnostics are unchanged.
3. **Capability routing**: tools continue to follow capability detection and permission gates.
4. **Task routing**: bilingual intent topics + exact-name matches expose at most **6 automatically discovered research skills** within a **6,000-byte metadata budget** (first-party skills are outside this budget). One execution workflow owns the current stage; specialists supplement it. Longest exact-name matching prevents shadowing (e.g. `academic-paper-reviewer` over `academic-paper`), replies/polishing take precedence over broad writing keywords, and explicit comparisons expose additional workflows as read-only references.
5. **Progressive reading**: read a selected `SKILL.md`, then only task-required references. `nature-shared` stays on disk as a dependency and is never auto-suggested standalone.

Direct `/skill:name` bypasses automatic discovery limits. An SDK-expanded skill body is reduced back to its invocation before routing so embedded text cannot hijack intent. Routing is context selection, **not a filesystem security boundary**.

## Ownership examples

| User task | Preferred supplemental skill |
| --- | --- |
| 论文写作 / draft manuscript | `nature-writing` (fallback `scientific-writing`) |
| 润色 / language-only editing | `nature-polishing` |
| 文献综述 / systematic review | `literature-review` |
| 引用核验 | `nature-ref-verifier` |
| 科研绘图 | `nature-figure` (fallback `scientific-visualization`) |
| 单细胞 / 差异表达 / 统计分析 | `scanpy` / `bulk-rnaseq` / `statistical-analysis` |
| Exact installed specialist name (e.g. `qiskit`) | that specialist first, then relevant task owners |
| End-to-end academic pipeline | `academic-pipeline` **only if independently opted in**; otherwise retain first-party research workflow |
| Greeting / code review / generic MCP | no imported research skills |

Escape hatch via existing `capability_load` (never downloads or installs):

```json
{"capabilities":["research"],"task":"scanpy single-cell analysis"}
```

New independent turns reset selected topics; `继续` / `continue` restores them. Checkpoints store only bounded topic IDs and recognized skill names. Read-only library limits, excluded tools, project trust, publication checks, and user confirmations always remain in force.

## License exclusions

- **Nature**: Apache-2.0 root (some headers MIT). `nature-proposal-writer` declares SDK name **`researchwrite`**; preserved verbatim.
- **Scientific**: MIT root with mixed per-skill headers. 18 entries are excluded from default redistribution pending separate license review: `biopython`, `bioservices`, `cobrapy`, `deepspot-m`, `docx`, `etetoolkit`, `glycoengineering`, `imaging-data-commons`, `matplotlib`, `pdf`, `phylogenetics`, `polars`, `pptx`, `primekg`, `rowan`, `sympy`, `what-if-oracle`, `xlsx`.
- **ARS (`academic`)**: CC-BY-NC-4.0; excluded from default builds and acquired only with an explicit license basis.
- Original license files and directory structure are preserved; existing independently installed user skills are untouched.

## Installation, validation and packaging

Requires Python 3.10+ for acquisition/verification only (runtime stays Node/Electron):

```sh
npm run skills:sync                 # default: nature + filtered scientific
npm run skills:check                # offline: validate every acquired file hash
python scripts/sync-research-skills.py --sources nature scientific --check --for-release
python scripts/sync-research-skills.py --sources nature scientific --cache-dir .local/research-skill-cache --offline
```

- Verified archives are cached in gitignored `.local/research-skill-cache/` keyed by source, integrity identity, and archive SHA-256. `--offline` restores only verified cache entries and fails closed on missing/corrupt data.
- Generated files live in gitignored `packages/desktop/resources/research-skills/`. Both `npm run dist -w packages/desktop` and electron-builder's `beforePack` hook enforce fail-closed verification; missing/stale packs warn at runtime while keeping first-party skills available.
- Scripts never execute upstream code or read credentials; bundled skill scripts stay inert until explicitly authorized.

## Update and rollback

- Maintenance updater checks upstream `main` and archive SHA-256, refuses inventory drift, and opens a review PR.
- Installed client checks only on user action, stages into a versioned overlay, atomically swaps its manifest, and activates on guarded restart. GitHub API rate limits (403/429) fall back to the public Atom commit feed; failures keep the current verified pack active.
- To disable acquired sources locally, move their directories out of `resources/research-skills` and restart (never touches global `.agents/skills`).

## ARS Pi bridge and conflict policy

`academic-pi-bridge.ts` wraps the commit/hash-pinned upstream [Pi wrapper](https://github.com/Imbad0202/academic-research-skills/blob/main/pi/README.md) via a narrow facade without reimplementing ARS content or adding a second agent framework:

- `ars-pi-state` is the authoritative session/branch mode record; host eligibility syncs on start, tree navigation, and start/stop (`/ars-pi-stop` retracts stale selections).
- `/ars-plan`, `/ars-full`, `/ars-reviewer` route on canonical target + original user arguments; expanded bodies are not re-interpreted as new prompts.
- Mode changes and ARS commands are refused during streaming; retry when idle.
- Shadowing a canonical ARS name with another user's skill path or running a standalone vanilla wrapper alongside the bridge fails closed.
- Upstream Claude hooks remain inactive; host permissions, read-only rules, and publication checks stay in force. Scientific `literature-review`'s mandatory AI-figure paragraph is overridden at the host compatibility layer.
- The 6 KB budget covers automatic **metadata discovery only**; explicit `/skill:*` expansion can load larger bodies (37–53 KB for ARS).
- Typical commands: `/ars-pi-doctor`, `/ars-plan <question>`, `/ars-reviewer`, `/ars-full`, `/ars-pi-start`, `/ars-pi-stop` (`doctor` only reports missing tools, never auto-installs).

### Validation

- `packages/backend/test/research-skill-router.test.ts` — boundaries, precedence, ownership, budgets, continuation.
- `packages/backend/test/academic-pi-bridge.test.ts` — pinned wrapper, SDK expansion, idle/streaming, shadowing isolation.
- `packages/backend/test/academic-pi-sdk.test.mjs` — offline faux model provider, real SessionService, duplicate wrapper rejection.
- `packages/desktop/src/main/research-skill-packs.test.ts` — fail-closed integrity/license/packaging checks.
- `python scripts/test-research-release.py` & `node scripts/check-research-packaging.cjs` — offline release-gate and electron-builder resource-copy verification.
