import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	windows: new Set<unknown>(),
}));

vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			mocks.handlers.set(channel, handler),
		removeHandler: (channel: string) => mocks.handlers.delete(channel),
	},
	BrowserWindow: {
		fromWebContents: (sender: unknown) => (mocks.windows.has(sender) ? {} : null),
	},
}));

import { channelOf, WORKSPACE_DIR_MAX_ENTRIES, WorkspaceFilesContract } from "@drone/shared";
import { assertMobileMethodAllowed, READONLY_ALLOWED_CHANNELS } from "../mobile-gateway/policy";
import { listWorkspaceDir, registerWorkspaceFilesIpc } from "./workspace-files";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	mocks.handlers.clear();
	mocks.windows.clear();
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

describe("listWorkspaceDir", () => {
	it("lists dirs before files in natural order and filters noisy/hidden entries by default", async () => {
		const root = await makeTempDir("drone-wft-");
		await mkdir(join(root, "results"));
		await mkdir(join(root, "analysis"));
		await mkdir(join(root, "node_modules"));
		await mkdir(join(root, ".git"));
		await mkdir(join(root, "__pycache__"));
		await writeFile(join(root, "file10.txt"), "10");
		await writeFile(join(root, "file2.txt"), "2");
		await writeFile(join(root, "plot.png"), "png");
		await writeFile(join(root, ".env"), "SECRET=1");
		await writeFile(join(root, ".DS_Store"), "ds");
		await writeFile(join(root, "results", "summary.md"), "# summary");

		const listing = await listWorkspaceDir({ cwd: root });
		expect(listing.truncated).toBe(false);
		expect(listing.totalCount).toBe(5);
		expect(listing.entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
			"dir:analysis",
			"dir:results",
			"file:file2.txt",
			"file:file10.txt",
			"file:plot.png",
		]);
		const plot = listing.entries.find((e) => e.name === "plot.png");
		expect(plot?.ext).toBe("PNG");
		expect(plot?.isImage).toBe(true);
		const file2 = listing.entries.find((e) => e.name === "file2.txt");
		expect(file2?.isImage).toBe(false);
		expect(file2?.size).toBe(1);

		const subListing = await listWorkspaceDir({ cwd: root, subPath: "results" });
		expect(subListing.entries).toHaveLength(1);
		expect(subListing.entries[0]?.relativePath).toBe("results/summary.md");

		const withHidden = await listWorkspaceDir({ cwd: root, showHidden: true });
		expect(withHidden.entries.some((e) => e.name === ".env")).toBe(true);
		expect(withHidden.entries.some((e) => e.name === ".DS_Store")).toBe(false);
	});
});

describe("listWorkspaceDir security & truncation", () => {
	it("blocks path traversal, absolute subPath, and escaping symlinks", async () => {
		const root = await makeTempDir("drone-wft-sec-");
		const outside = await makeTempDir("drone-wft-out-");
		await writeFile(join(outside, "secret.txt"), "top-secret");
		await mkdir(join(root, "inside"));
		await writeFile(join(root, "inside", "ok.txt"), "ok");
		await symlink(outside, join(root, "escape-dir"));
		await symlink(join(outside, "secret.txt"), join(root, "escape-file.txt"));
		await symlink(join(root, "inside", "ok.txt"), join(root, "safe-link.txt"));
		await symlink(join(root, "does-not-exist"), join(root, "broken-link"));
		await symlink(root, join(root, "self-loop"));
		await symlink("..", join(root, "inside", "parent-loop"));

		await expect(listWorkspaceDir({ cwd: root, subPath: "../etc" })).rejects.toThrow(/escapes/i);
		await expect(listWorkspaceDir({ cwd: root, subPath: "inside/../../outside" })).rejects.toThrow(
			/escapes/i,
		);
		await expect(listWorkspaceDir({ cwd: root, subPath: "/etc" })).rejects.toThrow(/relative path/i);
		await expect(listWorkspaceDir({ cwd: root, subPath: "C:\\Windows" })).rejects.toThrow(/relative path/i);
		await expect(listWorkspaceDir({ cwd: root, subPath: "\\\\server\\share" })).rejects.toThrow(
			/relative path/i,
		);
		await expect(listWorkspaceDir({ cwd: root, subPath: "inside\0evil" })).rejects.toThrow(/relative path/i);
		await expect(listWorkspaceDir({ cwd: `${root}\0evil` })).rejects.toThrow(/absolute path/i);
		await expect(listWorkspaceDir({ cwd: root, subPath: "escape-dir" })).rejects.toThrow(/outside/i);

		const listing = await listWorkspaceDir({ cwd: root });
		const names = listing.entries.map((e) => e.name);
		expect(names).toContain("inside");
		expect(names).toContain("safe-link.txt");
		expect(names).not.toContain("escape-dir");
		expect(names).not.toContain("escape-file.txt");
		expect(names).not.toContain("broken-link");
		expect(names).not.toContain("self-loop");

		const insideListing = await listWorkspaceDir({ cwd: root, subPath: "inside" });
		expect(insideListing.entries.map((e) => e.name)).toEqual(["ok.txt"]);
	});

	it("truncates directories exceeding the 200-entry cap and reports accurate totalCount", async () => {
		const root = await makeTempDir("drone-wft-cap-");
		const total = WORKSPACE_DIR_MAX_ENTRIES + 12;
		await Promise.all(
			Array.from({ length: total }, (_, idx) => writeFile(join(root, `sample-${idx}.csv`), "a,b\n")),
		);

		const listing = await listWorkspaceDir({ cwd: root });
		expect(listing.truncated).toBe(true);
		expect(listing.totalCount).toBe(total);
		expect(listing.entries).toHaveLength(WORKSPACE_DIR_MAX_ENTRIES);
	});
});

describe("registerWorkspaceFilesIpc and mobile policy", () => {
	it("enforces main-frame guard on desktop IPC and allows readonly mobile policy", async () => {
		const root = await makeTempDir("drone-wft-ipc-");
		await writeFile(join(root, "notes.md"), "hello");
		registerWorkspaceFilesIpc();

		const channel = channelOf(WorkspaceFilesContract, "listWorkspaceDir");
		const handler = mocks.handlers.get(channel);
		expect(handler).toBeTypeOf("function");

		const mainFrame = {};
		const sender = { mainFrame };
		mocks.windows.add(sender);

		await expect(handler?.({ sender, senderFrame: {} }, { cwd: root })).rejects.toThrow(/main frame/i);

		const res = (await handler?.({ sender, senderFrame: mainFrame }, { cwd: root })) as {
			entries: Array<{ name: string }>;
		};
		expect(res.entries.map((e) => e.name)).toEqual(["notes.md"]);

		expect(READONLY_ALLOWED_CHANNELS.has(channel)).toBe(true);
		expect(() => assertMobileMethodAllowed(channel, [{ cwd: root }], "readonly")).not.toThrow();
		expect(() => assertMobileMethodAllowed(channel, [{ cwd: root }], "collaborate")).not.toThrow();
	});
});
