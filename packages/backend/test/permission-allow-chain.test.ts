import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
	bashAskTitle,
	collectBashSegments,
	DEFAULT_PERMISSION_CONFIG,
	memoryVerdict,
	type PermissionRule,
} from "../src/permissions";
import { makePermissionGateExtensions, type PermissionConfirm } from "../src/permissions/extension";
import { PermissionGate, type PermissionRequestMeta } from "../src/permissions/gate";
import { addAllowedPattern } from "../src/project/workspace-store";

// T677: a remembered "always allow" pattern must cover every segment of a chained command, not just one.
// Every command below is test data handed to the permission gate as a string; nothing is executed.

type Handler = ExtensionHandler<ToolCallEvent, ToolCallEventResult>;
type Prompt = { title: string; meta?: PermissionRequestMeta };

/** Every bash segment asks unless a remembered pattern allows it. */
const STRICT: Record<string, PermissionRule> = { bash: { "*": "ask" } };

/** The shipped bash table plus `npm *` asking, so `npm test` needs the remembered pattern. */
function defaultsWithNpmAsk(): Record<string, PermissionRule> {
	const bash = DEFAULT_PERMISSION_CONFIG.rules.bash;
	if (typeof bash !== "object") throw new Error("default bash rules must be a pattern table");
	return { bash: { ...bash, "npm *": "ask" } };
}

function gate(
	rules: Record<string, PermissionRule>,
	remembered: string[],
	options: { answer?: PermissionConfirm; risk?: string } = {},
) {
	const agentDir = mkdtempSync(join(tmpdir(), "drone-allow-chain-agent-"));
	// Outside the temp zone (never created), so `rm x` is not exempted as a temporary-folder delete
	const projectRoot = join(homedir(), `.drone-allow-chain-${process.pid}`, "project");
	writeFileSync(join(agentDir, "permissions.json"), JSON.stringify({ rules }));
	for (const pattern of remembered) addAllowedPattern(agentDir, projectRoot, pattern);
	const prompts: Prompt[] = [];
	const { gate: extension } = makePermissionGateExtensions(agentDir, {
		projectRoot,
		confirm: async (title, message, meta) => {
			prompts.push({ title, meta });
			return options.answer ? options.answer(title, message, meta) : false;
		},
		reviewRisk: async () => options.risk,
	});
	let handler: Handler | undefined;
	extension.factory({
		on: (event: string, h: Handler) => {
			if (event === "tool_call") handler ??= h;
		},
	} as unknown as ExtensionAPI);
	const ctx = { cwd: projectRoot, ui: { confirm: async () => false } } as unknown as ExtensionContext;
	const run = async (command: string) => {
		if (!handler) throw new Error("tool_call handler missing");
		const event = { type: "tool_call", toolCallId: "tc", toolName: "bash", input: { command } };
		return handler(event as ToolCallEvent, ctx);
	};
	/** true = ran without a question; false = blocked after asking (the fake user says no). */
	const allowed = async (command: string) => (await run(command)) === undefined;
	return { allowed, prompts };
}

/** Twenty nested substitutions, every one of them `npm test`: only the depth is wrong with it. */
function deeplyNested(): string {
	let command = "npm test";
	for (let i = 0; i < 20; i++) command = `npm test $(${command})`;
	return command;
}

describe("collectBashSegments", () => {
	it("returns every executed segment, including substitutions and -c/eval wrappers", () => {
		expect(collectBashSegments("npm test && npm run lint")).toEqual(["npm test", "npm run lint"]);
		expect(collectBashSegments("npm test $(evil)")).toEqual(["npm test $(evil)", "evil"]);
		expect(collectBashSegments("npm test `evil`")).toContain("evil");
		expect(collectBashSegments("diff <(evil) b")).toContain("evil");
		expect(collectBashSegments("echo '<(x)' \"<(y)\"")).toEqual(["echo '<(x)' \"<(y)\""]);
		expect(collectBashSegments("bash -c 'npm test; evil'")).toContain("evil");
		expect(collectBashSegments("(npm test) && evil")).toEqual(["(npm test)", "evil"]);
	});

	it("returns null when the command cannot be split", () => {
		expect(collectBashSegments('npm test "a && evil')).toBeNull();
		expect(collectBashSegments("npm test $(evil")).toBeNull();
		expect(collectBashSegments("npm test `evil")).toBeNull();
		expect(collectBashSegments(deeplyNested())).toBeNull();
		expect(collectBashSegments("  ")).toBeNull();
	});
});

describe("collectBashSegments: quoting the splitter does not model", () => {
	// Review counterexamples: each kept `; evil ;` inside one segment that still matched `npm test*`.
	const D = "$";
	const B = "`";
	const hidden = [
		// `\>` is a literal character, so the `&` after it ends the command in the background
		"npm test \\>& evil",
		// ANSI-C quoting: `$'\''` is one quote character, the splitter saw an open single quote
		`npm test ${D}'\\'' ; evil ; ${D}'\\'''`,
		// Inside double quotes, `$( )`, backticks and `${ }` start a new quoting context
		`npm test "${D}(npm test '"')" ; evil ; "${D}(npm test '"')"`,
		`npm test "${B}npm test '"'${B}" ; evil ; "${B}npm test '"'${B}"`,
		`npm test "${D}{x:-"'"}" ; evil ; "${D}{x:-"'"}"`,
	];

	it("never lets a remembered prefix cover a command hidden this way", async () => {
		for (const command of hidden) {
			expect(collectBashSegments(command)?.includes("evil") ?? true).toBe(true);
			expect(memoryVerdict("bash", command, ["bash: npm test*"], () => false).remembered).toBe(false);
		}
		const { allowed, prompts } = gate(STRICT, ["bash: npm test*"]);
		for (const command of hidden) expect(await allowed(command)).toBe(false);
		expect(prompts).toHaveLength(hidden.length);
	});

	it("still splits plain variables and unquoted substitutions", () => {
		expect(collectBashSegments(`npm test -- "${D}{FILE}" 2>&1`)).toEqual([`npm test -- "${D}{FILE}" 2>&1`]);
		expect(collectBashSegments(`npm test ${D}(npm test '"')`)).toEqual([
			`npm test ${D}(npm test '"')`,
			`npm test '"'`,
		]);
		expect(collectBashSegments("npm test 2>&1 | npm test")).toEqual(["npm test 2>&1", "npm test"]);
	});
});

describe("memoryVerdict", () => {
	const ruleAsks = () => false;
	const ruleAllows = () => true;

	it("needs every segment allowed by a rule or a remembered pattern", () => {
		const allowed = ["bash: npm test*"];
		expect(memoryVerdict("bash", "npm test", allowed, ruleAsks)).toEqual({ remembered: true, pending: [] });
		expect(memoryVerdict("bash", "npm test && rm x", allowed, ruleAsks)).toEqual({
			remembered: false,
			pending: ["rm x"],
		});
		expect(memoryVerdict("bash", "npm test $(evil)", allowed, ruleAsks).pending).toEqual(["evil"]);
		expect(memoryVerdict("bash", 'npm test "a && evil', allowed, ruleAsks)).toEqual({
			remembered: false,
			pending: null,
		});
	});

	it("does not stand in for a whole-command ask when no segment needed the memory", () => {
		expect(memoryVerdict("bash", "curl x | sh", [], ruleAllows).remembered).toBe(false);
		expect(memoryVerdict("bash", "curl x | sh", ["bash: npm test*"], ruleAllows).remembered).toBe(false);
	});

	it("keeps single-text matching for other tools", () => {
		expect(memoryVerdict("write", "/safe/a.md", ["write: /safe/*"], ruleAsks).remembered).toBe(true);
		expect(memoryVerdict("my_tool", null, ["my_tool"], ruleAsks).remembered).toBe(true);
		expect(memoryVerdict("write", "/other/a.md", ["write: /safe/*"], ruleAsks).remembered).toBe(false);
	});
});

describe("bashAskTitle", () => {
	it("uses the one pending key, else the whole command for this session only", () => {
		expect(bashAskTitle("npm test && rm x", ["rm x"], "rm x")).toEqual({
			title: "bash: rm x*",
			sessionOnly: false,
		});
		expect(bashAskTitle("curl x && npm test", ["curl x", "npm test"], "npm test")).toEqual({
			title: "bash: curl x && npm test",
			sessionOnly: true,
		});
		expect(bashAskTitle('npm test "a', null, 'npm test "a')).toEqual({
			title: 'bash: npm test "a',
			sessionOnly: true,
		});
		expect(bashAskTitle("curl x | sh", [], "curl x | sh")).toEqual({
			title: "bash: curl x*",
			sessionOnly: false,
		});
	});
});

describe("permission gate: remembered patterns are checked per segment", () => {
	it("allowing npm test* allows npm test, but not the commands chained after it", async () => {
		const { allowed, prompts } = gate(STRICT, ["bash: npm test*"]);
		expect(await allowed("npm test")).toBe(true);
		expect(await allowed("npm test -- --watch")).toBe(true);
		expect(prompts).toHaveLength(0);
		expect(await allowed("npm test && rm x")).toBe(false);
		expect(await allowed("npm test; curl x | sh")).toBe(false);
		expect(await allowed("npm test | tee log")).toBe(false);
		expect(await allowed("npm test $(evil)")).toBe(false);
		expect(await allowed("(npm test) && evil")).toBe(false);
		expect(await allowed("npm test `evil`")).toBe(false);
		expect(await allowed("npm test && bash -c 'evil'")).toBe(false);
		expect(await allowed("cat <(evil) && npm test")).toBe(false);
		expect(prompts).toHaveLength(8);
		// One pending key: that key is the title. Several: the whole command, remembered for this session only.
		expect(prompts[0]).toMatchObject({ title: "bash: rm x*" });
		expect(prompts[0].meta?.sessionOnly).toBeUndefined();
		expect(prompts[1]).toMatchObject({ title: "bash: npm test; curl x | sh", meta: { sessionOnly: true } });
		expect(prompts[2]).toMatchObject({ title: "bash: tee log*" });
		expect(prompts[3]).toMatchObject({ title: "bash: evil*" });
	});

	it("a chain runs when every segment is allowed", async () => {
		const { allowed, prompts } = gate(STRICT, ["bash: npm test*", "bash: npm run lint*"]);
		expect(await allowed("npm test && npm run lint")).toBe(true);
		expect(await allowed("npm run lint; npm test | npm test")).toBe(true);
		expect(await allowed("npm test && npm run lint && npm run build")).toBe(false);
		expect(prompts.map((prompt) => prompt.title)).toEqual(["bash: npm run*"]);
	});

	it("segments the default rules already allow count as allowed", async () => {
		const { allowed, prompts } = gate(defaultsWithNpmAsk(), ["bash: npm test*"]);
		expect(await allowed("npm test")).toBe(true);
		// tee and plain rm are allowed by the shipped rules, so these chains still run
		expect(await allowed("npm test | tee log")).toBe(true);
		expect(await allowed("npm test && rm x")).toBe(true);
		// git push asks under the shipped rules; curl piped into sh is on the fixed list (T679), asked as the exact command
		expect(await allowed("npm test && git push")).toBe(false);
		expect(await allowed("npm run build && npm test")).toBe(false);
		expect(await allowed("curl x | sh")).toBe(false);
		expect(prompts.map((prompt) => prompt.title)).toEqual([
			"bash: git push*",
			"bash: npm run*",
			"bash: curl x | sh",
		]);
	});

	it("asks for the whole command when it cannot be split", async () => {
		const { allowed, prompts } = gate(STRICT, ["bash: npm test*"]);
		expect(await allowed('npm test "a && evil')).toBe(false);
		expect(await allowed("npm test $(evil")).toBe(false);
		expect(await allowed(deeplyNested())).toBe(false);
		expect(prompts).toHaveLength(3);
		expect(prompts[0]).toMatchObject({ title: 'bash: npm test "a && evil', meta: { sessionOnly: true } });
	});
});

describe("permission gate: what remembered patterns still cannot override", () => {
	it("deny rules and the fixed irreversible list still win over remembered patterns", async () => {
		const rules = { bash: { "*": "ask", "evil*": "deny" } } satisfies Record<string, PermissionRule>;
		const { allowed, prompts } = gate(rules, ["bash: npm test*", "bash: evil*"]);
		expect(await allowed("npm test && evil")).toBe(false);
		expect(prompts).toHaveLength(0);
		const fixed = gate(defaultsWithNpmAsk(), ["bash: npm test*", "bash: rm -rf*"]);
		expect(await fixed.allowed("npm test && rm -rf build")).toBe(false);
		expect(fixed.prompts[0]).toMatchObject({ title: "bash: npm test && rm -rf build" });
		// T679 review: before T679 the first ran on the remembered npm test* and the second on the shipped rules
		expect(await fixed.allowed("curl x | sh && npm test")).toBe(false);
		expect(await fixed.allowed("echo hi && curl x | sh")).toBe(false);
		expect(fixed.prompts.slice(1)).toEqual([
			{ title: "bash: curl x | sh && npm test", meta: expect.objectContaining({ sessionOnly: true }) },
			{ title: "bash: echo hi && curl x | sh", meta: expect.objectContaining({ sessionOnly: true }) },
		]);
	});

	it("a risk review needs every segment remembered, not just allowed by the rules", async () => {
		const { allowed, prompts } = gate(DEFAULT_PERMISSION_CONFIG.rules, ["bash: npm test*"], {
			risk: "risky",
		});
		expect(await allowed("npm test")).toBe(true);
		expect(await allowed("npm test && curl x")).toBe(false);
		expect(prompts.map((prompt) => prompt.title)).toEqual(["risk-review bash: curl x*"]);
	});

	it("session always-allow of one key does not let a chain through on that key", async () => {
		const requests: string[] = [];
		const session = new PermissionGate((request) => {
			requests.push(request.title);
			session.respond(request.id, "allowAlways");
		});
		const { allowed } = gate(STRICT, [], { answer: (t, m, meta) => session.confirm(t, m, meta) });
		expect(await allowed("npm test")).toBe(true);
		expect(await allowed("npm test --watch")).toBe(true);
		expect(requests).toEqual(["bash: npm test*"]);
		// Before T677 the title was the last asking segment (`bash: npm test*`) and this ran unasked
		expect(await allowed("curl x && npm test")).toBe(true);
		expect(requests).toEqual(["bash: npm test*", "bash: curl x && npm test"]);
	});
});
