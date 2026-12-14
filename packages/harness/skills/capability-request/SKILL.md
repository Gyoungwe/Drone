---
name: capability-request
description: Discover, audit, and install missing Skills, MCP servers, or research connectors on demand with explicit user authorization.
metadata:
  domain: external-apps
---

# Capability Request (On-Demand Skill / MCP / Connector Acquisition)

Use this playbook only when current tools and skills cannot cleanly cover the user's request.

## Step 1 · Verify Local Gap First
1. Check existing tools and skills first via `tool_search` and `capability_load` (and local project/knowledge base when relevant).
2. Trigger external search only after confirming a concrete capability gap.

## Step 2 · Search Unified Skill & MCP Catalogs
1. Load `capability_acquire` via `tool_search` if deferred.
2. Expand Chinese or domain-specific requests into 2–3 concise English technical terms (e.g. `single-cell trajectory`, `molecular docking`, `ggplot2 volcano`) before searching.
3. Call `capability_acquire` with `action: "search"` (`kind: "all" | "skill" | "mcp"`, `query`, `limit`) to query in parallel:
   - **Skill catalogs**: ToolUniverse, K-Dense Scientific, DeepMind Science, Anthropic Knowledge Work (`bio-research/`), Posit, `AI-Research-SKILLs`, `huggingface/skills`, `ClawBio` (audit scripts carefully), and `skills.sh`.
   - **MCP & connector catalogs**: Curated research & built-in presets (including Open Targets, Hugging Face, Context7, DeepWiki, Synapse, Consensus, Linear, arXiv, bioRxiv/medRxiv, PDBe, GWAS Catalog, STRING, RDKit), BioContextAI (`biocontext.ai/registry.json`), GitHub MCP Registry (`api.mcp.github.com`), and Official MCP Registry (long-tail fallback).
4. Prefer already-installed items, then first-party curated sources; ignore proprietary/blocked vendors (`Augmented-Nature/*`).

## Step 3 · Explicit Authorization & Safe Install
1. **Never download, edit config, or install silently.**
2. Call `ask_user` (`kind: "authorization"`) presenting each recommended candidate clearly:
   - Name & kind (`Skill` / `MCP` / `Connector`)
   - Source repository or homepage URL
   - License (flag missing root `LICENSE` such as `openai/skills`)
   - Runtime dependency (`uvx` / `npx` / `Rscript` / zero-dependency Streamable HTTP) & security audit notes (executable scripts or `skills.sh` audit risk if any)
3. Only after explicit user approval, call `capability_acquire`:
   - Skill: `action: "install_skill"` (two-stage security scan + SHA-256 lock write to `~/.pi/agent/skills/`).
   - MCP / Connector: `action: "install_mcp"` (writes `~/.pi/agent/mcp.json` with `exposure: "deferred"`, or forced `"codemode"` for `tooluniverse`, then hot-reloads sessions).
4. If the installed connector requires OAuth (e.g. Benchling, BioRender, GitHub, Notion, Google Drive), remind the user to complete one-click OAuth authorization on the Settings → Connectors page.
