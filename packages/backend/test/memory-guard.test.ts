import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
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

// T661 acceptance 6: write/edit into any project's .pi/memory or the program-data memory folder is asked
// in every permission mode (fullAccess and a disabled permission config included), whatever the path spelling.
// What it does NOT stop: bash/node writing the same paths, sqlite3 on memory.db — those are detected on read.

type Handler = ExtensionHandler<ToolCallEvent, ToolCallEventResult>;
type Mode = PermissionMode | "disabled";

function harness(mode: Mode) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-mem-guard-")));
	const agentDir = join(root, "agent");
	const project = join(root, "project");
	mkdirSync(join(agentDir, "memory", "global"), { recursive: true });
	mkdirSync(join(project, ".pi", "memory"), { recursive: true });
	if (mode === "disabled")
		writeFileSync(join(agentDir, "permissions.json"), JSON.stringify({ enabled: false }));
	const asked: string[] = [];
	const extension = makePermissionGateExtensions(agentDir, {
		projectRoot: project,
		getMode: () => (mode === "disabled" ? "fullAccess" : mode),
		confirm: async (title) => {
			asked.push(title);
			return false;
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
	const ctx = { cwd: project, ui: { confirm: async () => false } } as unknown as ExtensionContext;
	const call = async (toolName: string, input: Record<string, unknown>) => {
		if (!handler) throw new Error("tool_call handler missing");
		return handler({ type: "tool_call", toolCallId: "tc", toolName, input } as ToolCallEvent, ctx);
	};
	return { root, agentDir, project, asked, call };
}

describe("memory folders are asked before every direct write", () => {
	it.each(["fullAccess", "default", "strict", "disabled"] as const)(
		"asks in %s mode for all path spellings",
		async (mode) => {
			const { root, agentDir, project, asked, call } = harness(mode);
			const link = join(root, "link-to-memory");
			symlinkSync(join(project, ".pi", "memory"), link);
			const paths = [
				join(project, ".pi", "memory", "feedback_x.md"),
				".pi/memory/feedback_y.md",
				"sub/../.pi/memory/MEMORY.md",
				join(project, ".PI", "Memory", "feedback_z.md"),
				join(link, "feedback_link.md"),
				join(agentDir, "memory", "global", "feedback_g.md"),
				join(agentDir, "Memory", "Global", "feedback_case.md"),
				join(agentDir, "memory", "memory.db"),
			];
			for (const tool of ["write", "edit"] as const)
				for (const path of paths) {
					const result = await call(tool, { path, content: "x", oldText: "a", newText: "b" });
					expect(result, `${mode} ${tool} ${path}`).toMatchObject({ block: true });
					expect((result as ToolCallEventResult).reason).toContain("memory file");
				}
			expect(asked).toHaveLength(paths.length * 2);
			expect(asked[0]).toContain("a memory file");
		},
	);

	it("leaves ordinary project files to the normal rules", async () => {
		const { project, asked, call } = harness("fullAccess");
		const result = await call("write", { path: join(project, "notes", "memory.md"), content: "x" });
		expect(result).toBeUndefined();
		expect(asked).toHaveLength(0);
	});
});
