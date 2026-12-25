import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, Skill, ToolInfo } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { autoUnlockRoute } from "./auto-unlock.ts";
import type { IndexedEntry } from "./classify.ts";
import { createRouterState } from "./router.ts";
import {
	applyTurnGate,
	evaluateToolCallGate,
	gateChosenTools,
	gateSearchableCatalog,
	gateSkillTool,
	isForbiddenPrototypeKey,
	isMcpServerAllowedByPolicy,
	isToolAllowedByPolicy,
	registerTurnGateHook,
	TURN_GATE_POLICY_CHANNEL,
	type TurnGatePolicy,
	type TurnGatePolicyRequest,
	turnSkillAllow,
} from "./turn-gate.ts";

function makeSkill(name: string, filePath = `/skills/${name}/SKILL.md`): Skill {
	return {
		name,
		description: `${name} description`,
		filePath,
		baseDir: `/skills/${name}`,
		sourceInfo: { path: filePath, source: "bundled", scope: "user", origin: "package" },
		disableModelInvocation: false,
	};
}

function makeEntry(
	kind: IndexedEntry["kind"],
	name: string,
	tools: string[] = [],
	domain = "single-cell-omics",
): IndexedEntry {
	return {
		key: `${kind}:${name}`,
		kind,
		name,
		description: `${name} description`,
		brief: `${name} brief`,
		domain,
		domainSource: "declared",
		origin: "test",
		scope: "user",
		tools,
		fingerprint: `fp-${name}`,
	};
}

function makeToolInfo(name: string, exposure: ToolInfo["exposure"] = "deferred"): ToolInfo {
	return {
		name,
		description: `${name} tool`,
		parameters: { type: "object", properties: {} },
		exposure,
		sourceInfo: { path: "/ext", source: "ext", scope: "user", origin: "package" },
	};
}

describe("turn-gate: fail-closed tool & prototype-pollution defenses", () => {
	it("enforces allowedTools, disabledTools (deny-wins), case/whitespace normalization, and prototype-key rejection", () => {
		const policy: TurnGatePolicy = {
			allowedTools: [" Read ", "BASH", "tool_search", "mcp__biomcp__variant_query"],
			disabledTools: ["bash", "  __proto__  "],
		};
		const chosen = gateChosenTools(
			["read", "BASH", "edit", "tool_search", "__proto__", "constructor", "prototype", "  "],
			policy,
		);
		expect(chosen).toEqual(["read", "tool_search"]);
		expect(isToolAllowedByPolicy("READ", policy)).toBe(true);
		expect(isToolAllowedByPolicy("bash", policy)).toBe(false);
		expect(isToolAllowedByPolicy("__proto__", {})).toBe(false);
		expect(isToolAllowedByPolicy("constructor", undefined)).toBe(false);
		expect(isForbiddenPrototypeKey("Constructor")).toBe(true);
		expect(gateChosenTools(["read", "bash"], { allowedTools: [] })).toEqual([]);
	});

	it("removes disabled tools, MCP servers, and skills from searchable catalogs (tool_search & capability_load)", () => {
		const policy: TurnGatePolicy = {
			disabledTools: ["bash", "mcp__biomcp", "zotero_sync"],
			disabledSkills: ["scanpy-analysis"],
		};
		const entries: IndexedEntry[] = [
			makeEntry("tool", "bash", ["bash"]),
			makeEntry("tool", "read", ["read"]),
			makeEntry("mcp", "biomcp", ["mcp__biomcp__variant_query", "mcp__biomcp__gene_info"]),
			makeEntry("mcp", "zotero", ["zotero_sync", "zotero_search"]),
			makeEntry("skill", "scanpy-analysis"),
			makeEntry("skill", "deseq2-analysis"),
		];
		const filtered = gateSearchableCatalog(entries, policy);
		expect(filtered.map((e) => e.name)).toEqual(["read", "zotero", "deseq2-analysis"]);
		const zotero = filtered.find((e) => e.name === "zotero");
		expect(zotero?.tools).toEqual(["zotero_search"]);

		const toolInfos = gateSearchableCatalog(
			[
				makeToolInfo("bash", "direct"),
				makeToolInfo("mcp__biomcp__variant_query", "deferred"),
				makeToolInfo("mcp__open_targets__search", "deferred"),
			],
			policy,
		);
		expect(toolInfos.map((t) => t.name)).toEqual(["mcp__open_targets__search"]);
	});

	it("blocks direct tool_call and tool_search bypasses for disabled tools fail-closed", () => {
		const policy: TurnGatePolicy = { disabledTools: ["bash", "mcp__biomcp"] };
		expect(evaluateToolCallGate("bash", { command: "ls" }, policy)?.block).toBe(true);
		expect(evaluateToolCallGate("BASH", {}, policy)?.block).toBe(true);
		expect(evaluateToolCallGate("mcp__biomcp__variant_query", {}, policy)?.block).toBe(true);
		expect(evaluateToolCallGate("tool_search", { query: "bash" }, policy)?.block).toBe(true);
		expect(evaluateToolCallGate("tool_search", { query: "mcp__biomcp__variant_query" }, policy)?.block).toBe(
			true,
		);
		expect(evaluateToolCallGate("__proto__", {}, undefined)?.block).toBe(true);
		expect(evaluateToolCallGate("read", { path: "/tmp/a.txt" }, policy)).toBeUndefined();
	});
});

function makeGateHarness(initialTools: string[], initialPolicy: TurnGatePolicy) {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	let policy: TurnGatePolicy = initialPolicy;
	let activeTools = [...initialTools];
	const pi = {
		on: (event: string, fn: (e: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), fn]);
		},
		events: {
			emit: (channel: string, payload: unknown) => {
				if (
					channel === TURN_GATE_POLICY_CHANNEL &&
					(payload as TurnGatePolicyRequest).sessionId === "sess-gate"
				) {
					(payload as TurnGatePolicyRequest).policy = policy;
				}
			},
		},
		getActiveTools: () => activeTools,
		setActiveTools: vi.fn((next: string[]) => {
			activeTools = next;
		}),
	} as unknown as ExtensionAPI;
	registerTurnGateHook(pi);
	return {
		pi,
		getActive: () => activeTools,
		setPolicy: (next: TurnGatePolicy) => {
			policy = next;
		},
		callTool: (toolName: string, input: unknown, cwd?: string) =>
			handlers.get("tool_call")?.[0]?.(
				{ toolName, input },
				{ cwd, sessionManager: { getSessionId: () => "sess-gate" } },
			) as { block?: boolean } | undefined,
	};
}

describe("turn-gate: skill allowlist, zero-skill tool stripping, and path bypass prevention", () => {
	it("filters skills via turnSkillAllow and strips skill entry tools when 0 real skills remain", () => {
		const skills = [makeSkill("capability-directory"), makeSkill("scanpy-analysis"), makeSkill("deseq2")];
		const active = ["read", "tool_search", "capability_load", "pi_capability_load", "skill"];
		expect(turnSkillAllow(skills, { disabledSkills: ["SCANPY-ANALYSIS"] }).map((s) => s.name)).toEqual([
			"capability-directory",
			"deseq2",
		]);
		expect(turnSkillAllow(skills, { skillsEnabled: false })).toEqual([]);
		expect(gateSkillTool(active, skills, { allowedSkills: ["deseq2"] })).toContain("capability_load");
		expect(gateSkillTool(active, skills, { allowedSkills: [] })).toEqual(["read", "tool_search"]);
		expect(gateSkillTool(active, skills, { skillsEnabled: false })).toEqual(["read", "tool_search"]);
		expect(gateSkillTool(active, [makeSkill("capability-directory")], {})).toEqual(["read", "tool_search"]);
	});

	it("applies turn gate on before_agent_start and blocks direct read/load of disabled skills in tool_call", () => {
		const harness = makeGateHarness(["read", "bash", "tool_search", "capability_load"], {
			disabledTools: ["bash"],
			disabledSkills: ["secret-skill"],
		});
		const state = createRouterState();
		state.entries = [
			makeEntry("tool", "bash", ["bash"]),
			makeEntry("skill", "secret-skill"),
			makeEntry("skill", "public-skill"),
		];
		const publicSkill = makeSkill("public-skill", "/workspace/skills/public-skill/SKILL.md");
		const allSkills = [makeSkill("secret-skill", "/workspace/skills/secret-skill/SKILL.md"), publicSkill];
		const options = {
			skills: [...allSkills],
			selectedTools: ["read", "bash", "tool_search", "capability_load"],
		};

		applyTurnGate(harness.pi, state, options, [publicSkill], allSkills, "sess-gate");
		expect(harness.getActive()).toEqual(["read", "tool_search", "capability_load"]);
		expect(options.selectedTools).toEqual(["read", "tool_search", "capability_load"]);
		expect(state.entries.map((e) => e.name)).toEqual(["public-skill"]);
		expect(harness.callTool("bash", {})?.block).toBe(true);
		expect(
			harness.callTool("read", { path: resolve("/workspace/skills/secret-skill/SKILL.md") })?.block,
		).toBe(true);
		expect(harness.callTool("capability_load", { skills: ["secret-skill"] })?.block).toBe(true);
		expect(harness.callTool("read", { path: "/workspace/README.md" })).toBeUndefined();

		harness.setPolicy({ skillsEnabled: false });
		applyTurnGate(harness.pi, state, options, [], allSkills, "sess-gate");
		expect(harness.getActive()).toEqual(["read", "tool_search"]);
		expect(options.skills).toEqual([]);
		expect(harness.callTool("capability_load", { query: "any" })?.block).toBe(true);
	});
});

describe("turn-gate: adversarial alias & tool_search bypass defenses", () => {
	it("blocks ACP pi_ aliases, hyphen/underscore MCP aliases, select:/multi-word tool_search bypasses, and allows keyword search under allowedTools", () => {
		const denyPolicy: TurnGatePolicy = {
			disabledTools: ["bash", "mcp__open-targets", "mcp__biomcp"],
		};
		expect(isToolAllowedByPolicy("pi_bash", denyPolicy)).toBe(false);
		expect(isToolAllowedByPolicy("pi_mcp__biomcp__variant_query", denyPolicy)).toBe(false);
		expect(isToolAllowedByPolicy("pi___proto__", undefined)).toBe(false);
		expect(isToolAllowedByPolicy("mcp__open_targets", denyPolicy)).toBe(false);
		expect(isToolAllowedByPolicy("mcp__open_targets__search", denyPolicy)).toBe(false);
		expect(isMcpServerAllowedByPolicy("open_targets", denyPolicy)).toBe(false);

		for (const q of ["select:bash", "select:read,bash", "mcp__biomcp variant_query", "biomcp", "pi_bash"]) {
			expect(evaluateToolCallGate("tool_search", { query: q }, denyPolicy)?.block).toBe(true);
		}

		const allowPolicy: TurnGatePolicy = {
			allowedTools: ["read", "tool_search", "mcp__open_targets__search"],
		};
		expect(isMcpServerAllowedByPolicy("open_targets", allowPolicy)).toBe(true);
		expect(isMcpServerAllowedByPolicy("biomcp", allowPolicy)).toBe(false);
		expect(evaluateToolCallGate("tool_search", { query: "OpenTargets" }, allowPolicy)).toBeUndefined();
		expect(
			evaluateToolCallGate("tool_search", { query: "mcp__open_targets search" }, allowPolicy),
		).toBeUndefined();
		expect(evaluateToolCallGate("tool_search", { query: "mcp__biomcp search" }, allowPolicy)?.block).toBe(
			true,
		);
		expect(evaluateToolCallGate("tool_search", { query: "select:bash" }, allowPolicy)?.block).toBe(true);
		const gated = gateSearchableCatalog(
			[
				makeEntry("mcp", "open_targets", ["mcp__open_targets__search", "mcp__open_targets__drop"]),
				makeEntry("mcp", "biomcp", ["mcp__biomcp__variant_query"]),
			],
			allowPolicy,
		);
		expect(gated.map((e) => e.name)).toEqual(["open_targets"]);
		expect(gated[0]?.tools).toEqual(["mcp__open_targets__search"]);
	});
});

describe("turn-gate: adversarial path, /skill:, and <=15 autoUnlock bypass defenses", () => {
	it("blocks relative/tilde/symlink skill reads, /skill: prefix loads, disabledSkills-all options, and <=15 autoUnlock bypasses", () => {
		const dir = mkdtempSync(join(tmpdir(), "drone-turn-gate-"));
		try {
			const skillDir = join(dir, "skills", "secret-skill");
			mkdirSync(skillDir, { recursive: true });
			const skillFile = join(skillDir, "SKILL.md");
			writeFileSync(skillFile, "---\nname: secret-skill\n---\nsecret", "utf8");
			const linkFile = join(dir, "alias-skill.md");
			symlinkSync(skillFile, linkFile);

			const harness = makeGateHarness(["read", "capability_load"], { disabledSkills: ["secret-skill"] });
			const state = createRouterState();
			const secret = makeSkill("secret-skill", skillFile);
			const options = { skills: [secret], selectedTools: ["read", "capability_load"] };
			applyTurnGate(harness.pi, state, options, [], [secret], "sess-gate");

			expect(options.skills).toEqual([]);
			expect(harness.callTool("read", { path: "skills/secret-skill/SKILL.md" }, dir)?.block).toBe(true);
			expect(harness.callTool("read", { path: linkFile }, dir)?.block).toBe(true);
			expect(harness.callTool("capability_load", { skills: ["/skill:secret-skill"] }, dir)?.block).toBe(true);

			const homeSkillPath = join(homedir(), ".agents", "skills", "home-secret", "SKILL.md");
			const homeSecret = makeSkill("home-secret", homeSkillPath);
			harness.setPolicy({ disabledSkills: ["home-secret"] });
			applyTurnGate(
				harness.pi,
				state,
				options,
				[makeSkill("ok-skill")],
				[homeSecret, makeSkill("ok-skill")],
				"sess-gate",
			);
			expect(harness.callTool("read", { path: "~/.agents/skills/home-secret/SKILL.md" }, dir)?.block).toBe(
				true,
			);

			const appendEntry = vi.fn();
			const fakePi = { appendEntry } as unknown as ExtensionAPI;
			const fakeCtx = { ui: { setStatus: vi.fn() } } as unknown as Parameters<typeof autoUnlockRoute>[1];
			const entries = [makeEntry("skill", "secret-skill"), makeEntry("skill", "public-skill")];
			const hint: NonNullable<Parameters<typeof autoUnlockRoute>[4]> = {
				domains: ["single-cell-omics"],
				expanded: false,
				details: { confidence: 0.95, explicitSkills: ["secret-skill"] },
			};
			autoUnlockRoute(fakePi, fakeCtx, entries, [], hint, "secret-skill", {
				policy: { disabledSkills: ["secret-skill"] },
			});
			expect(hint.newlyUnlockedSkills ?? []).not.toContain("secret-skill");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
