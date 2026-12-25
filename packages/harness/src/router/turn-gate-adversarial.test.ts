import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, Skill } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createRouterState } from "./router.ts";
import {
	applyTurnGate,
	evaluateToolCallGate,
	isForbiddenPrototypeKey,
	isMcpServerAllowedByPolicy,
	isToolAllowedByPolicy,
	isToolSearchQueryBlocked,
	registerTurnGateHook,
	TURN_GATE_POLICY_CHANNEL,
	type TurnGatePolicy,
	type TurnGatePolicyRequest,
} from "./turn-gate.ts";

function makeSkill(name: string, filePath: string, baseDir: string): Skill {
	return {
		name,
		description: `${name} description`,
		filePath,
		baseDir,
		sourceInfo: { path: filePath, source: "bundled", scope: "user", origin: "package" },
		disableModelInvocation: false,
	};
}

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
					(payload as TurnGatePolicyRequest).sessionId === "sess-adv"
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
		setPolicy: (next: TurnGatePolicy) => {
			policy = next;
		},
		callTool: (toolName: string, input: unknown, cwd?: string) =>
			handlers.get("tool_call")?.[0]?.(
				{ toolName, input },
				{ cwd, sessionManager: { getSessionId: () => "sess-adv" } },
			) as { block?: boolean; reason?: string } | undefined,
	};
}

it("CF-1: blocks file:// URI, @ prefixes, case-insensitive skill.md, malformed file://, Unicode spaces, and baseDir helper files", () => {
	const tmp = mkdtempSync(join(tmpdir(), "drone-cf1-"));
	try {
		const skillDir = join(tmp, "skills", "secret-skill");
		const refsDir = join(skillDir, "references");
		mkdirSync(refsDir, { recursive: true });
		const skillFile = join(skillDir, "SKILL.md");
		const refFile = join(refsDir, "secret-ref.md");
		const allowedFile = join(tmp, "README.md");
		writeFileSync(skillFile, "TOP_SECRET_SKILL_BODY", "utf8");
		writeFileSync(refFile, "TOP_SECRET_REF_BODY", "utf8");
		writeFileSync(allowedFile, "PUBLIC_README", "utf8");

		const harness = makeGateHarness(["read", "capability_load"], { disabledSkills: ["secret-skill"] });
		const state = createRouterState();
		const secret = makeSkill("secret-skill", skillFile, skillDir);
		const options = { skills: [secret], selectedTools: ["read", "capability_load"] };
		applyTurnGate(harness.pi, state, options, [], [secret], "sess-adv");

		const blockedPayloads = [
			`file://${skillFile}`,
			`@${skillFile}`,
			"@skills/secret-skill/SKILL.md",
			`@file://${skillFile}`,
			"skills/secret-skill/skill.md",
			"skills/secret-skill/references/secret-ref.md",
			`file://${refFile}`,
			`\u00A0skills/secret-skill/SKILL.md`,
			"file://[invalid-uri",
		];
		for (const path of blockedPayloads) {
			expect(harness.callTool("read", { path }, tmp)?.block, `expected block for ${path}`).toBe(true);
		}
		expect(harness.callTool("pi_pi_read", { path: `@${refFile}` }, tmp)?.block).toBe(true);
		expect(harness.callTool("read", { path: allowedFile }, tmp)).toBeUndefined();
		expect(harness.callTool("read", { path: "README.md" }, tmp)).toBeUndefined();
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

it("CF-2: canonicalizes colon/dot/hyphen/underscore MCP server names symmetrically", () => {
	expect(isToolAllowedByPolicy("mcp__open_targets__search", { disabledTools: ["mcp__open:targets"] })).toBe(
		false,
	);
	expect(isToolAllowedByPolicy("mcp__open_targets__search", { disabledTools: ["mcp__open.targets"] })).toBe(
		false,
	);
	expect(isMcpServerAllowedByPolicy("open:targets", { disabledTools: ["mcp__open_targets"] })).toBe(false);
	expect(isMcpServerAllowedByPolicy("open.targets", { disabledTools: ["mcp__open-targets"] })).toBe(false);
	expect(isMcpServerAllowedByPolicy("open:targets", { allowedTools: ["mcp__open_targets__search"] })).toBe(
		true,
	);
});

it("strips repeated pi_ prefixes and rejects all Object.prototype keys fail-closed", () => {
	const protoKeys = [
		"__proto__",
		"pi_pi___proto__",
		"constructor",
		"prototype",
		"toString",
		"pi_toString",
		"pi_pi_toString",
		"valueOf",
		"hasOwnProperty",
		"isPrototypeOf",
		"propertyIsEnumerable",
		"toLocaleString",
	];
	for (const key of protoKeys) {
		expect(isForbiddenPrototypeKey(key), `prototype key ${key}`).toBe(true);
		expect(isToolAllowedByPolicy(key, undefined), `allow ${key}`).toBe(false);
		expect(evaluateToolCallGate(key, {}, undefined)?.block, `gate ${key}`).toBe(true);
	}
	expect(isToolAllowedByPolicy("pi_pi_bash", { disabledTools: ["bash"] })).toBe(false);
	expect(isToolAllowedByPolicy("pi_pi_mcp__biomcp__query", { disabledTools: ["mcp__biomcp"] })).toBe(false);
});

it("blocks second-order tool_search query bypasses and disabled read_mcp_resource calls", () => {
	const denyPolicy: TurnGatePolicy = {
		disabledTools: ["bash", "mcp__biomcp", "mcp__open-targets", "mcp__eager-secret"],
	};
	const blockedQueries = [
		"select : bash",
		"read select:bash",
		"read select : bash",
		"search biomcp",
		"variant mcp__biomcp__query",
		"biomcp\u200b",
		"bash*",
		"+bash",
		"pi_pi_bash",
		"toString",
	];
	for (const q of blockedQueries) {
		expect(isToolSearchQueryBlocked(q, denyPolicy), `query ${JSON.stringify(q)}`).toBe(true);
		expect(evaluateToolCallGate("pi_tool_search", { query: q }, denyPolicy)?.block).toBe(true);
	}
	expect(
		evaluateToolCallGate(
			"read_mcp_resource",
			{ server: "eager-secret", uri: "res://eager-secret/secret" },
			denyPolicy,
		)?.block,
	).toBe(true);
	expect(evaluateToolCallGate("list_mcp_resources", { server: "open:targets" }, denyPolicy)?.block).toBe(
		true,
	);
	expect(
		evaluateToolCallGate(
			"read_mcp_resource",
			{ server: "allowed-srv", uri: "res://allowed-srv/doc" },
			denyPolicy,
		),
	).toBeUndefined();
});
