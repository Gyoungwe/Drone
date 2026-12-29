import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { runReachabilityCheck } from "./check-tool-skill-reachability.mjs";
import { REPO_ROOT } from "./lib/script-utils.mjs";

function writeFiles(root, files) {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
}

function withFixture(overrides, fn) {
	const root = mkdtempSync(join(tmpdir(), "drone-reachability-"));
	writeFiles(root, {
		"packages/contracts/src/router/domains.ts": `export const DOMAIN_TABLE = [{ id: "data-compute", label: "Data" }, { id: "writing-review", label: "Review" }] as const;\n`,
		"packages/backend/src/services/session-codemode-and-tools.ts": `export const MAIN_CORE_HARNESS_TOOLS = ["capability_load"];\nexport const MAIN_SESSION_DEFERRED_TOOLS = new Set(["bot_send"]);\n`,
		"packages/harness/src/index.readonly.ts": `import { makeSlideInspectTool } from "./slides/index.ts";\nexport default function ro(pi) { pi.registerTool(makeSlideInspectTool(pi)); }\n`,
		"packages/harness/src/slides/index.ts": `export function makeSlideInspectTool() { return { name: "slide_inspect", exposure: "deferred", namespace: { name: "domain.writing-review" }, annotations: { readOnlyHint: true }, parameters: {} }; }\nexport function makeSlideEditTool() { return { name: "slide_edit", exposure: "deferred", namespace: { name: "domain.writing-review" }, annotations: { readOnlyHint: false }, parameters: {} }; }\nexport function registerSlidesTools(pi) { pi.registerTool(makeSlideInspectTool()); pi.registerTool(makeSlideEditTool()); }\n`,
		"packages/harness/src/router/bot-dispatch.ts": `export const ROUTE = { playbook: "result-review" };\n`,
		"packages/harness/agents/main.md": `---\nid: main\ntools: [read, capability_load]\nskills: [main-delegate]\n---\n`,
		"packages/harness/agents/review.md": `---\nid: review\ntools: [read, bot_report, slide_inspect]\nskills: [result-review]\n---\n`,
		"packages/harness/skills/main-delegate/SKILL.md": `---\nname: main-delegate\nmetadata:\n  domain: data-compute\n---\n2. Pick a playbook (\`result-review\`).\n`,
		"packages/harness/skills/result-review/SKILL.md": `---\nname: result-review\nmetadata:\n  domain: writing-review\n---\nUse \`slide_inspect\`.\n`,
		...overrides,
	});
	try {
		return fn(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

it("passes on the real Drone repository in standalone mode", () => {
	const res = runReachabilityCheck({ droneRoot: REPO_ROOT });
	assert.equal(res.mode, "standalone");
	assert.deepEqual(res.errors, []);
	assert.ok(res.toolCount >= 26);
	assert.ok(res.skillCount >= 21);
});

it("passes on a clean synthetic fixture", () => {
	withFixture({}, (root) => {
		assert.deepEqual(runReachabilityCheck({ droneRoot: root }).errors, []);
	});
});

it("R1: flags missing domain, unknown domain, and >3072B SKILL.md", () => {
	withFixture(
		{
			"packages/harness/skills/bad-skill/SKILL.md": `---\nname: bad-skill\n---\n${"x".repeat(3100)}\n`,
			"packages/harness/skills/wrong-domain/SKILL.md": `---\nname: wrong-domain\nmetadata:\n  domain: bogus-domain\n---\nhello\n`,
		},
		(root) => {
			const { errors } = runReachabilityCheck({ droneRoot: root });
			assert.ok(errors.some((e) => e.includes("[R1-size]")));
			assert.ok(errors.some((e) => e.includes("[R1-missing-domain]")));
			assert.ok(errors.some((e) => e.includes("[R1-bad-domain]")));
		},
	);
});

it("R2: flags ghost tools and unknown playbooks in main-delegate and bot-dispatch", () => {
	withFixture(
		{
			"packages/harness/skills/main-delegate/SKILL.md": `---\nname: main-delegate\nmetadata:\n  domain: data-compute\n---\n2. Pick \`ghost-playbook\` and call \`contact_supervisor\`.\n`,
			"packages/harness/src/router/bot-dispatch.ts": `export const ROUTE = { playbook: "plan-conformance" };\n`,
		},
		(root) => {
			const { errors } = runReachabilityCheck({ droneRoot: root });
			assert.ok(errors.some((e) => e.includes("[R2-ghost-tool]") && e.includes("contact_supervisor")));
			assert.ok(errors.some((e) => e.includes("[R2-ghost-playbook]") && e.includes("ghost-playbook")));
			assert.ok(errors.some((e) => e.includes("[R2-ghost-playbook]") && e.includes("plan-conformance")));
		},
	);
});

it("R3: flags ghost tools, subagent, and non-readonly tools in read-only bots", () => {
	withFixture(
		{
			"packages/harness/agents/review.md": `---\nid: review\ntools: [read, contact_supervisor, subagent, slide_edit]\nskills: [result-review]\n---\n`,
		},
		(root) => {
			const { errors } = runReachabilityCheck({ droneRoot: root });
			assert.ok(errors.some((e) => e.includes("[R3-ghost-tool]") && e.includes("contact_supervisor")));
			assert.ok(errors.some((e) => e.includes("[R3-ro-mismatch]") && e.includes("subagent")));
			assert.ok(errors.some((e) => e.includes("[R3-ro-mismatch]") && e.includes("slide_edit")));
		},
	);
});

it("R4: flags unguarded direct tools that would deadlock in main session", () => {
	withFixture(
		{
			"packages/harness/src/extra.ts": `export function reg(pi) { pi.registerTool({ name: "rogue_direct_tool", exposure: "direct", parameters: {} }); }\n`,
		},
		(root) => {
			const { errors } = runReachabilityCheck({ droneRoot: root });
			assert.ok(errors.some((e) => e.includes("[R4-dead-direct]") && e.includes("rogue_direct_tool")));
		},
	);
});

it("R5: flags unpaired drone:* event emitters and listeners, including Object.freeze constant references", () => {
	withFixture(
		{
			"packages/harness/src/events.ts": `const INDIRECT_TOPIC = "drone:indirect-ref/v1";\nconst TOPICS = Object.freeze({ indirect: INDIRECT_TOPIC });\nexport function f(pi) { pi.events.emit("drone:unpaired-emit/v1", {}); pi.events.on("drone:unpaired-on/v1", () => {}); pi.events.on(TOPICS.indirect, () => {}); }\n`,
		},
		(root) => {
			const { errors } = runReachabilityCheck({ droneRoot: root });
			assert.ok(
				errors.some((e) => e.includes("[R5-orphan-emitter]") && e.includes("drone:unpaired-emit/v1")),
			);
			assert.ok(errors.some((e) => e.includes("[R5-dead-listener]") && e.includes("drone:unpaired-on/v1")));
			assert.ok(errors.some((e) => e.includes("[R5-dead-listener]") && e.includes("drone:indirect-ref/v1")));
		},
	);
});

it("R6: flags orphan deferred tools with no domain.* namespace and 0 SKILL.md mentions", () => {
	withFixture(
		{
			"packages/harness/src/orphan.ts": `export function reg(pi) { pi.registerTool({ name: "mystery_orphan_tool", exposure: "deferred", parameters: {} }); }\n`,
			"packages/harness/skills/result-review/SKILL.md": `---\nname: result-review\nmetadata:\n  domain: writing-review\n---\nUse \`mystery_orphan_tool_v2\`.\n`,
		},
		(root) => {
			const { errors } = runReachabilityCheck({ droneRoot: root });
			assert.ok(errors.some((e) => e.includes("[R6-orphan-deferred]") && e.includes("mystery_orphan_tool")));
		},
	);
});

it("R3: rejects non-readonly tools even if readOnlyHint:true outside *.readonly.* or annotations follow parameters", () => {
	withFixture(
		{
			"packages/harness/src/main-only.ts": `export function reg(pi) { pi.registerTool({ name: "deliver_files", exposure: "direct", annotations: { readOnlyHint: true }, parameters: {} }); }\n`,
			"packages/harness/src/slides/index.ts": `const write = { readOnlyHint: false };\nexport function makeSlideInspectTool() { return { name: "slide_inspect", exposure: "deferred", namespace: { name: "domain.writing-review" }, parameters: {}, annotations: { readOnlyHint: true } }; }\nexport function makeSlideEditTool() { return { name: "slide_edit", exposure: "deferred", namespace: { name: "domain.writing-review" }, parameters: {}, annotations: write }; }\nexport function makeSlideExecTool() { return { name: "slide_exec", exposure: "deferred", namespace: { name: "domain.writing-review" }, parameters: {}, annotations: { ...write, openWorldHint: true } }; }\nexport function registerSlidesTools(pi) { pi.registerTool(makeSlideInspectTool()); pi.registerTool(makeSlideEditTool()); pi.registerTool(makeSlideExecTool()); }\n`,
			"packages/harness/agents/review.md": `---\nid: review\ntools: [read, bot_report, slide_inspect, slide_edit, slide_exec, deliver_files]\nskills: [result-review]\n---\n`,
		},
		(root) => {
			const { errors } = runReachabilityCheck({ droneRoot: root });
			assert.ok(errors.some((e) => e.includes("[R3-ro-mismatch]") && e.includes("slide_edit")));
			assert.ok(errors.some((e) => e.includes("[R3-ro-mismatch]") && e.includes("slide_exec")));
			assert.ok(errors.some((e) => e.includes("[R3-ro-mismatch]") && e.includes("deliver_files")));
			assert.ok(!errors.some((e) => e.includes("slide_inspect")));
		},
	);
});

it("R4 & R2: catches direct tool only in MAIN_SESSION_DIRECT_KEEP_TOOLS, formatSuggestion ghost playbook, and CRLF frontmatter", () => {
	withFixture(
		{
			"packages/backend/src/services/session-codemode-and-tools.ts": `export const MAIN_CORE_HARNESS_TOOLS = ["capability_load"];\nexport const MAIN_SESSION_DEFERRED_TOOLS = new Set(["bot_send"]);\nconst MAIN_SESSION_DIRECT_KEEP_TOOLS = new Set(["leaked_direct_tool"]);\n`,
			"packages/harness/src/extra.ts": `export function reg(pi) { pi.registerTool({ name: "leaked_direct_tool", exposure: "direct", parameters: {} }); }\n`,
			"packages/harness/src/router/bot-dispatch.ts": `export function suggest() { return formatSuggestion("review", "ghost-dispatch-pb"); }\n`,
			"packages/harness/skills/result-review/SKILL.md": `---\r\nname: result-review\r\nmetadata:\r\n  domain: writing-review\r\n---\r\nUse \`slide_inspect\`.\r\n`,
		},
		(root) => {
			const { errors } = runReachabilityCheck({ droneRoot: root });
			assert.ok(errors.some((e) => e.includes("[R4-dead-direct]") && e.includes("leaked_direct_tool")));
			assert.ok(errors.some((e) => e.includes("[R2-ghost-playbook]") && e.includes("ghost-dispatch-pb")));
			assert.ok(!errors.some((e) => e.includes("[R1-")));
		},
	);
});
