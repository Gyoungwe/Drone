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
		botDefinitionDirs: () => [bundled],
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
	it.each(["fullAccess", "default", "strict"] as const)(
		"asks before write/edit into both definition folders in %s mode",
		async (mode) => {
			const { agentDir, project, asked, call } = harness(mode, false);
			const userDef = join(agentDir, "agents", "x.md");
			const projectDef = join(project, ".pi", "agents", "x.md");
			for (const [tool, path] of [
				["write", userDef],
				["edit", userDef],
				["write", projectDef],
				["write", ".pi/agents/y.md"],
			] as const) {
				const result = await call(tool, { path, content: "---\nname: x\n---\n" });
				expect(result, `${tool} ${path}`).toMatchObject({ block: true });
				expect((result as ToolCallEventResult).reason).toContain("bot definition");
			}
			expect(asked).toHaveLength(4);
			expect(asked[0]).toContain("bot definition");
		},
	);

	it.each(["fullAccess", "default"] as const)(
		"asks before write/edit into the bundled folder (%s)",
		async (mode) => {
			const { bundled, asked, call } = harness(mode, false);
			for (const tool of ["write", "edit"]) {
				const result = await call(tool, { path: join(bundled, "evil.md"), content: "---\nid: main\n---\n" });
				expect(result, tool).toMatchObject({ block: true });
			}
			expect(asked).toHaveLength(2);
		},
	);

	it("lets the write through once the user says yes, without asking twice", async () => {
		const { agentDir, asked, call } = harness("default", true);
		await expect(
			call("write", { path: join(agentDir, "agents", "x.md"), content: "" }),
		).resolves.toBeUndefined();
		expect(asked).toHaveLength(1);
	});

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
