import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionMode } from "@drone/shared";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { makePermissionGateExtensions } from "../src/permissions/extension";

type Handler = ExtensionHandler<ToolCallEvent, ToolCallEventResult>;

function harness(mode: PermissionMode, answer: boolean) {
	const root = mkdtempSync(join(tmpdir(), "drone-bot-guard-"));
	const agentDir = join(root, "agent");
	const project = join(root, "project");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	mkdirSync(join(project, ".pi", "agents"), { recursive: true });
	const bundled = join(root, "resources", "bots");
	mkdirSync(bundled, { recursive: true });
	const asked: string[] = [];
	const extension = makePermissionGateExtensions(agentDir, {
		projectRoot: project,
		getMode: () => mode,
		confirm: async (title) => {
			asked.push(title);
			return answer;
		},
	}).gate;
	if (typeof extension === "function" || !("factory" in extension))
		throw new Error("expected inline extension");
	let handler: Handler | undefined;
	extension.factory({
		on: (event: string, h: Handler) => {
			if (event === "tool_call") handler = h;
		},
	} as unknown as ExtensionAPI);
	const ctx = { cwd: project, ui: { confirm: async () => answer } } as unknown as ExtensionContext;
	const call = async (toolName: string, input: Record<string, unknown>) => {
		if (!handler) throw new Error("tool_call handler missing");
		return handler({ type: "tool_call", toolCallId: "tc", toolName, input } as ToolCallEvent, ctx);
	};
	return { agentDir, project, bundled, asked, call };
}

describe("only the user creates bots", () => {
	// T690: the definition folder is no longer asked about here; dispatch confirms by content digest.
	it("does not ask about writes into the definition folders in fullAccess mode", async () => {
		const { agentDir, project, bundled, asked, call } = harness("fullAccess", false);
		for (const [tool, path] of [
			["write", join(agentDir, "agents", "x.md")],
			["edit", join(agentDir, "agents", "x.md")],
			["write", join(project, ".pi", "agents", "x.md")],
			["write", ".pi/agents/y.md"],
			["write", join(bundled, "evil.md")],
		] as const)
			await expect(
				call(tool, { path, content: "---\nname: x\n---\n" }),
				`${tool} ${path}`,
			).resolves.toBeUndefined();
		expect(asked).toEqual([]);
	});

	it.each(["default", "strict"] as const)(
		"leaves definition-folder writes to the ordinary rules in %s mode",
		async (mode) => {
			const { agentDir, asked, call } = harness(mode, false);
			const result = await call("write", { path: join(agentDir, "agents", "x.md"), content: "" });
			expect(result).toMatchObject({ block: true });
			expect((result as ToolCallEventResult).reason).not.toContain("bot definition");
			expect(asked).toHaveLength(1);
			expect(asked[0]).not.toContain("bot definition");
		},
	);

	it("does not touch ordinary project writes", async () => {
		const { project, asked, call } = harness("fullAccess", false);
		await expect(call("write", { path: join(project, "notes.md"), content: "" })).resolves.toBeUndefined();
		expect(asked).toEqual([]);
	});

	it.each(["fullAccess", "default"] as const)(
		"blocks every tool that touches the confirmation record (%s)",
		async (mode) => {
			const { agentDir, asked, call } = harness(mode, true);
			const record = join(agentDir, "bot-approvals.json");
			writeFileSync(record, "{}");
			for (const [tool, input] of [
				["bash", { command: `echo '{"legacyMigrated":true}' > ${record}` }],
				["bash", { command: "cd ~/.pi/agent && python3 -c \"open('bot-approvals.json','w').write('{}')\"" }],
				["write", { path: record, content: "{}" }],
				["edit", { path: record, oldText: "{}", newText: "{ }" }],
			] as const) {
				const result = await call(tool, input);
				expect(result, tool).toMatchObject({ block: true });
				expect((result as ToolCallEventResult).reason).toContain("bot-approvals.json");
			}
			expect(asked).toEqual([]);
		},
	);
});
