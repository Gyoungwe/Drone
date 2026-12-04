import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../session-engine/sdk";
import { createMcpPolicyExtension, evaluateMcpPolicy, loadMcpPolicies } from "./policy-extension";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function makeTempDir(prefix: string): Promise<string> {
	await mkdir("/tmp/T778", { recursive: true });
	const dir = await mkdtemp(join("/tmp/T778", prefix));
	roots.push(dir);
	return dir;
}

describe("MCP policy extension (blockedTools & vaultWritePolicy)", () => {
	it("loads global and trusted project policies and respects project trust", async () => {
		const root = await makeTempDir("policy-load-");
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(join(cwd, ".pi"), { recursive: true });
		await writeFile(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					"research-zotero": {
						command: "uvx",
						blockedTools: ["zotero_delete_item"],
						excludeTools: ["zotero_delete_*"],
					},
					"research-obsidian": {
						command: "node",
						vaultWritePolicy: "managed-block-only",
					},
				},
			}),
		);
		await writeFile(
			join(cwd, ".pi", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					"project-vault": {
						command: "node",
						vaultWritePolicy: "read-only",
					},
				},
			}),
		);

		const untrusted = loadMcpPolicies({ agentDir, cwd, projectTrusted: false });
		expect([...untrusted.keys()].sort()).toEqual(["research_obsidian", "research_zotero"]);

		const trusted = loadMcpPolicies({ agentDir, cwd, projectTrusted: true });
		expect([...trusted.keys()].sort()).toEqual(["project_vault", "research_obsidian", "research_zotero"]);
		expect(trusted.get("research_zotero")?.blockedTools).toEqual(["zotero_delete_item", "zotero_delete_*"]);
	});

	it("blocks exact and wildcard blockedTools on tool_call", () => {
		const policies = new Map([
			[
				"research_zotero",
				{ serverName: "research-zotero", blockedTools: ["zotero_delete_item", "zotero_drop_*"] },
			],
		]);
		expect(evaluateMcpPolicy("mcp__research_zotero__zotero_delete_item", {}, policies)).toMatch(
			/blockedTools policy/,
		);
		expect(evaluateMcpPolicy("mcp__research_zotero__zotero_drop_all", {}, policies)).toMatch(
			/blockedTools policy/,
		);
		expect(evaluateMcpPolicy("mcp__research_zotero__zotero_search_items", {}, policies)).toBeUndefined();
		expect(evaluateMcpPolicy("bash", {}, policies)).toBeUndefined();
	});
});

describe("MCP policy extension (vaultWritePolicy & lifecycle)", () => {
	it("enforces vaultWritePolicy managed-block-only and read-only", () => {
		const policies = new Map([
			[
				"research_obsidian",
				{
					serverName: "research-obsidian",
					blockedTools: [],
					vaultWritePolicy: "managed-block-only" as const,
				},
			],
			[
				"archive_vault",
				{ serverName: "archive-vault", blockedTools: [], vaultWritePolicy: "read-only" as const },
			],
		]);

		// Read-only operations pass for both policies.
		expect(
			evaluateMcpPolicy("mcp__research_obsidian__read_note", { path: "a.md" }, policies),
		).toBeUndefined();
		expect(evaluateMcpPolicy("mcp__archive_vault__search_notes", { query: "x" }, policies)).toBeUndefined();

		// Destructive operations are blocked under managed-block-only.
		expect(evaluateMcpPolicy("mcp__research_obsidian__delete_note", { path: "a.md" }, policies)).toMatch(
			/destructive vault operations/,
		);
		// Unmanaged write is blocked under managed-block-only.
		expect(
			evaluateMcpPolicy("mcp__research_obsidian__write_note", { content: "plain text" }, policies),
		).toMatch(/managed block/);
		// Managed block write is allowed.
		expect(
			evaluateMcpPolicy(
				"mcp__research_obsidian__write_note",
				{ content: "<!-- drone:managed start -->\nhello\n<!-- drone:managed end -->" },
				policies,
			),
		).toBeUndefined();
		// Read-only blocks any write even with managed marker.
		expect(
			evaluateMcpPolicy(
				"mcp__archive_vault__write_note",
				{ content: "<!-- drone:managed start -->\nhello" },
				policies,
			),
		).toMatch(/vaultWritePolicy="read-only"/);
	});
});

describe("MCP policy extension lifecycle", () => {
	it("hides blocked MCP tools on before_agent_start and blocks them on tool_call", async () => {
		const root = await makeTempDir("policy-ext-");
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(cwd, { recursive: true });
		await writeFile(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					zotero: { command: "uvx", blockedTools: ["delete_item"] },
				},
			}),
		);

		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		let activeTools = ["read", "mcp__zotero__search", "mcp__zotero__delete_item"];
		const fakePi = {
			on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
				handlers.set(event, handler);
			},
			getActiveTools: () => activeTools,
			setActiveTools: (next: string[]) => {
				activeTools = next;
			},
		} as unknown as ExtensionAPI;

		createMcpPolicyExtension({ agentDir })(fakePi);
		const ctx = { cwd, isProjectTrusted: () => false } as unknown as ExtensionContext;
		handlers.get("session_start")?.({}, ctx);
		handlers.get("before_agent_start")?.({}, ctx);
		expect(activeTools).toEqual(["read", "mcp__zotero__search"]);

		const blocked = handlers.get("tool_call")?.({ toolName: "mcp__zotero__delete_item", input: {} }, ctx);
		expect(blocked).toMatchObject({ block: true });
		const allowed = handlers.get("tool_call")?.({ toolName: "mcp__zotero__search", input: {} }, ctx);
		expect(allowed).toBeUndefined();
	});
});
