import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { PermissionMode } from "@drone/shared";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePermissionGateExtensions } from "../src/permissions/host-gate";

// T661 acceptance 6 / T727: write/edit into any project's .pi/memory or the program-data memory folder is blocked
// without asking, in every permission mode (fullAccess and a disabled permission config included), whatever the
// path spelling; the reason points the model at the memory tools.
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

describe("direct writes to memory folders are blocked without asking", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.each(["fullAccess", "default", "disabled"] as const)(
		"blocks in %s mode for all path spellings and never asks",
		async (mode) => {
			const { root, agentDir, project, asked, call } = harness(mode);
			// Pi's file tools expand `~` from HOME/USERPROFILE, strip a leading `@` and accept file:// URLs (T727 review).
			vi.stubEnv("HOME", root);
			vi.stubEnv("USERPROFILE", root);
			const link = join(root, "link-to-memory");
			symlinkSync(join(project, ".pi", "memory"), link, "junction");
			const paths = [
				join(project, ".pi", "memory", "feedback_x.md"),
				".pi/memory/feedback_y.md",
				"sub/../.pi/memory/MEMORY.md",
				join(project, ".PI", "Memory", "feedback_z.md"),
				join(link, "feedback_link.md"),
				join(agentDir, "memory", "global", "feedback_g.md"),
				join(agentDir, "Memory", "Global", "feedback_case.md"),
				join(agentDir, "memory", "memory.db"),
				"@.pi/memory/feedback_at.md",
				"~/agent/memory/global/feedback_home.md",
				pathToFileURL(join(project, ".pi", "memory", "feedback_url.md")).href,
				// pi-core's own memory folders (T756): project and global layer.
				join(project, ".pi", "pi-core", "memory", "user_x.md"),
				".pi/pi-core/memory/MEMORY.md",
				join(agentDir, "pi-core", "memory", "user_g.md"),
				"~/agent/pi-core/memory/user_home.md",
			];
			for (const tool of ["write", "edit"] as const)
				for (const path of paths) {
					const result = await call(tool, { path, content: "x", oldText: "a", newText: "b" });
					expect(result, `${mode} ${tool} ${path}`).toMatchObject({ block: true });
					expect((result as ToolCallEventResult).reason).toContain("memory file");
					expect((result as ToolCallEventResult).reason).toContain("Use memory_save instead");
					// Review bots and scouts may have no memory_save: the hint must not send them looking.
					expect((result as ToolCallEventResult).reason).toContain("If you do not have that tool");
				}
			expect(asked).toEqual([]);
		},
	);

	it("leaves ordinary project files to the normal rules", async () => {
		const { project, asked, call } = harness("fullAccess");
		const result = await call("write", { path: join(project, "notes", "memory.md"), content: "x" });
		expect(result).toBeUndefined();
		expect(
			await call("write", { path: join(project, ".pi", "pi-core", "tasks.json"), content: "x" }),
		).toBeUndefined();
		expect(asked).toHaveLength(0);
	});
});
