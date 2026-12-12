import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { toolTargetPath } from "@gyoungwe/drone-harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePermissionGateExtensions } from "../src/permissions/host-gate";

// T727 review: Pi's write/edit expand `~` (HOME), strip a leading `@` and accept file:// URLs before touching disk.
// The project boundary must judge where the write lands, not the literal spelling; otherwise `~/x` or `@../x`
// counted as "inside the project" and was auto-approved as a project edit without the outside-write question.

type Handler = ExtensionHandler<ToolCallEvent, ToolCallEventResult>;

function harness() {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "drone-tool-path-")));
	const root = join(dir, "proj");
	mkdirSync(root, { recursive: true });
	const asked: string[] = [];
	const details: string[] = [];
	const extension = makePermissionGateExtensions(dir, {
		projectRoot: root,
		confirm: async (title, detail) => {
			asked.push(title);
			details.push(detail);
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
	return { dir, root, asked, details, call };
}

describe("project boundary follows Pi's path resolution", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("asks for outside writes spelled with ~, a leading @ or a file:// URL", async () => {
		const { dir, asked, call } = harness();
		const fakeHome = join(dir, "home");
		vi.stubEnv("HOME", fakeHome);
		vi.stubEnv("USERPROFILE", fakeHome);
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

	it("collapses .. in absolute spellings before remembered directory keys match", async () => {
		const { dir, root, call } = harness();
		const notes = join(dir, "notes");
		mkdirSync(notes);
		const workspaces = {
			version: 1,
			projects: { [root]: { roots: [], allowed: [`write: ${notes}${sep}*`] } },
		};
		mkdirSync(join(dir, "drone"), { recursive: true });
		writeFileSync(join(dir, "drone", "workspaces.json"), JSON.stringify(workspaces));
		await expect(call(join(notes, "kept.md"))).resolves.toBeUndefined();
		// Pi writes these to <dir>/escape.ts, outside the remembered notes folder.
		for (const path of [`${notes}/../escape.ts`, `@${notes}/../escape.ts`])
			await expect(call(path), path).resolves.toMatchObject({ block: true });
	});

	it("shows the real target on the approval card, not the model's spelling", async () => {
		const { dir, root, details, call } = harness();
		const fakeHome = join(dir, "home");
		vi.stubEnv("HOME", fakeHome);
		vi.stubEnv("USERPROFILE", fakeHome);
		mkdirSync(join(dir, "outside"));
		symlinkSync(join(dir, "outside"), join(root, "link"), "junction");
		const real = realpathSync.native(dir);
		const encoded = `${pathToFileURL(root).href}/%2e%2e/escape.ts`;
		for (const path of ["~/escape.ts", "@../escape.ts", encoded, "link/x.ts"]) await call(path);
		expect(details).toEqual([
			join(real, "home", "escape.ts"),
			join(real, "escape.ts"),
			join(real, "escape.ts"),
			join(real, "outside", "x.ts"),
		]);
	});

	it("treats ~user as a folder name, as Pi does", async () => {
		const { root, asked, call } = harness();
		await expect(call("~root/a.ts")).resolves.toBeUndefined();
		expect(asked).toEqual([]);
		expect(toolTargetPath("~root/a.ts", root)).toBe(join(root, "~root", "a.ts"));
	});
});

describe("toolTargetPath on Windows", () => {
	const platform = process.platform;
	afterEach(() => {
		Object.defineProperty(process, "platform", { value: platform });
	});

	it("maps Git Bash, MSYS, Cygwin and WSL drive paths to the drive Pi writes to", () => {
		Object.defineProperty(process, "platform", { value: "win32" });
		expect(toolTargetPath("/c/Users/u/.pi/agent/memory/x.md", "D:\\proj")).toBe(
			"C:\\Users\\u\\.pi\\agent\\memory\\x.md",
		);
		expect(toolTargetPath("@/mnt/c/a/../b.md", "D:\\proj")).toBe("C:\\b.md");
		expect(toolTargetPath("/cygdrive/e/x", "D:\\proj")).toBe("E:\\x");
		expect(toolTargetPath("src/a.ts", "D:\\proj")).toBe("D:\\proj\\src\\a.ts");
	});
});
