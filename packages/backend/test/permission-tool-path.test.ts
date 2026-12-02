import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePermissionGateExtensions } from "../src/permissions/extension";

// T727 review: Pi's write/edit expand `~` (HOME), strip a leading `@` and accept file:// URLs before touching disk.
// The project boundary must judge where the write lands, not the literal spelling; otherwise `~/x` or `@../x`
// counted as "inside the project" and was auto-approved as a project edit without the outside-write question.

type Handler = ExtensionHandler<ToolCallEvent, ToolCallEventResult>;

function harness() {
	const dir = mkdtempSync(join(tmpdir(), "drone-tool-path-"));
	const root = join(dir, "proj");
	mkdirSync(root, { recursive: true });
	const asked: string[] = [];
	const extension = makePermissionGateExtensions(dir, {
		projectRoot: root,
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
			if (event === "tool_call") handler ??= h;
		},
	} as unknown as ExtensionAPI);
	const ctx = { cwd: root, ui: { confirm: async () => false } } as unknown as ExtensionContext;
	const call = (path: string) => {
		if (!handler) throw new Error("tool_call handler missing");
		const input = { path, content: "x" };
		return handler({ type: "tool_call", toolCallId: "tc", toolName: "write", input } as ToolCallEvent, ctx);
	};
	return { dir, asked, call };
}

describe("project boundary follows Pi's path resolution", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("asks for outside writes spelled with ~, a leading @ or a file:// URL", async () => {
		const { dir, asked, call } = harness();
		vi.stubEnv("HOME", join(dir, "home"));
		for (const path of ["~/escape.ts", "@../escape.ts", pathToFileURL(join(dir, "escape.ts")).href])
			await expect(call(path), path).resolves.toMatchObject({ block: true });
		// Titles name where the write would land (home and its parent use the exact path).
		expect(asked).toEqual([
			`write: ${join(dir, "home", "escape.ts")}`,
			`write: ${join(dir, "escape.ts")}`,
			`write: ${join(dir, "escape.ts")}`,
		]);
	});

	it("still auto-approves an @-prefixed edit inside the project", async () => {
		const { asked, call } = harness();
		await expect(call("@src/a.ts")).resolves.toBeUndefined();
		expect(asked).toEqual([]);
	});
});
