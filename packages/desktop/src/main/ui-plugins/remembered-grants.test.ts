// @vitest-environment node
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { consentForSource, type PluginRuntimeSource, StorageRegistry } from "@drone/backend";
import type { PluginDirectoryGrantKind } from "@drone/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopRuntimeBridgeOptions } from "./runtime-bridge";

const desktop = vi.hoisted(() => ({
	showMessageBox: vi.fn(),
	bridgeOptions: undefined as DesktopRuntimeBridgeOptions | undefined,
	userData: "",
}));
vi.mock("electron", () => ({
	app: { getPath: () => desktop.userData },
	BrowserWindow: { fromWebContents: () => ({}) },
	dialog: { showMessageBox: desktop.showMessageBox },
	webContents: { fromId: () => ({ isDestroyed: () => false, send: () => undefined }) },
}));
vi.mock("./runtime-bridge", () => ({
	DesktopRuntimeBridge: class {
		constructor(options: unknown) {
			desktop.bridgeOptions = options as DesktopRuntimeBridgeOptions;
		}
	},
}));

import type { UiPluginManager } from "./manager";
import { PluginGrantStore } from "./plugin-grant-store";
import { createDesktopResourceCapabilities, createDesktopRuntime, desktopPluginGrants } from "./runtime-host";

const dirs = { root: "", profile: "", state: "", notes: "" };
const storage = new StorageRegistry();
const pluginId = "@example/knowledge";

beforeEach(async () => {
	dirs.root = await realpath(await mkdtemp(join(tmpdir(), "drone-remembered-grants-")));
	desktop.userData = dirs.root;
	dirs.profile = join(dirs.root, "profile");
	dirs.state = join(dirs.root, "state");
	dirs.notes = join(dirs.root, "notes");
	await Promise.all([dirs.profile, dirs.state, dirs.notes].map((path) => mkdir(path)));
	desktop.showMessageBox.mockReset();
});
afterEach(async () => {
	await rm(dirs.root, { recursive: true, force: true });
});

function source(overrides: Partial<PluginRuntimeSource> = {}): PluginRuntimeSource {
	return {
		pluginId,
		packageRoot: join(dirs.root, "package"),
		entrypoint: join(dirs.root, "package", "runtime.mjs"),
		contentHash: "content-1",
		requestsStateWrite: true,
		requestsFileWrite: true,
		...overrides,
	};
}

/** One activation with the picker the test controls; returns the kinds the user was asked for. */
async function activate(
	plugin: PluginRuntimeSource,
	pick: (kind: PluginDirectoryGrantKind) => string = (kind) =>
		kind.startsWith("state") ? dirs.state : dirs.notes,
	store = desktopPluginGrants(),
): Promise<{ asked: PluginDirectoryGrantKind[]; roots: { kind: string; access?: string }[] }> {
	const asked: PluginDirectoryGrantKind[] = [];
	const ports = await createDesktopResourceCapabilities(plugin, dirs.root, {
		profileDirectory: dirs.profile,
		storage,
		remembered: {
			recall: (kind) => store.recall(plugin.pluginId, kind, plugin.packageRoot),
			remember: (kind, paths) => store.remember(plugin.pluginId, kind, paths, plugin.packageRoot),
		},
		selectDirectories: async (kind) => {
			asked.push(kind);
			return [pick(kind)];
		},
	})({
		pluginId: plugin.pluginId,
		applicationId: "app",
		signal: new AbortController().signal,
		events: { changed: vi.fn() },
	});
	const roots = ports.resources.map(({ kind, access }) => ({ kind, access }));
	await ports.dispose?.();
	await ports.finalRelease?.();
	return { asked, roots };
}

describe("runtime startup approval", () => {
	const owner = { id: 1, isDestroyed: () => false };
	const approve = (plugin: PluginRuntimeSource) => desktop.bridgeOptions?.approve(owner, plugin);

	beforeEach(() => {
		const manager: Partial<UiPluginManager> = { builtinPackages: new Map() };
		const sessions: Partial<Parameters<typeof createDesktopRuntime>[2]> = {
			getTaskGrants: vi.fn(),
			getStorageRegistry: () => storage,
			getPluginCallerContext: () => undefined,
		};
		createDesktopRuntime(
			manager as UiPluginManager,
			dirs.root,
			sessions as Parameters<typeof createDesktopRuntime>[2],
			(current) => ({ ownerId: current.id, send: () => false, resolved: () => undefined }),
		);
	});

	it("does not ask again for the same content, and asks again when the content changed", async () => {
		desktop.showMessageBox.mockResolvedValue({ response: 1 });
		expect(await approve(source())).toBe(true);
		expect(await approve(source())).toBe(true);
		expect(desktop.showMessageBox).toHaveBeenCalledTimes(1);
		desktop.showMessageBox.mockResolvedValue({ response: 0 });
		expect(await approve(source({ contentHash: "content-2" }))).toBe(false);
		expect(desktop.showMessageBox).toHaveBeenCalledTimes(2);
	});

	it("treats a covering install-time policy approval as approval to start that content", async () => {
		const approved = source({ policyConsent: consentForSource({ ...source(), contentHash: "content-1" }) });
		expect(await approve(approved)).toBe(true);
		expect(desktop.showMessageBox).not.toHaveBeenCalled();
		desktop.showMessageBox.mockResolvedValue({ response: 0 });
		expect(await approve({ ...approved, contentHash: "content-2" })).toBe(false);
		expect(desktop.showMessageBox).toHaveBeenCalledTimes(1);
	});

	it("does not remember a refusal or a source without content identity", async () => {
		desktop.showMessageBox.mockResolvedValue({ response: 0 });
		expect(await approve(source())).toBe(false);
		desktop.showMessageBox.mockResolvedValue({ response: 1 });
		expect(await approve(source({ contentHash: undefined }))).toBe(true);
		expect(await approve(source({ contentHash: undefined }))).toBe(true);
		expect(desktop.showMessageBox).toHaveBeenCalledTimes(3);
	});

	it("forgets the startup approval when the plugin is uninstalled", async () => {
		desktop.showMessageBox.mockResolvedValue({ response: 1 });
		await approve(source());
		await desktopPluginGrants().forget(pluginId);
		await approve(source());
		expect(desktop.showMessageBox).toHaveBeenCalledTimes(2);
	});
});

describe("remembered directory grants", () => {
	it("asks once per category and not on the next activation", async () => {
		expect((await activate(source())).asked).toEqual(["state-write", "files-write"]);
		const second = await activate(source());
		expect(second.asked).toEqual([]);
		expect(second.roots).toEqual([
			{ kind: "state", access: "read-write" },
			{ kind: "files", access: "read-write" },
		]);
		expect(await desktopPluginGrants().list()).toEqual([
			expect.objectContaining({ pluginId, kind: "state-write", paths: [dirs.state] }),
			expect.objectContaining({ pluginId, kind: "files-write", paths: [dirs.notes] }),
		]);
	});

	it("asks again after the user revokes a grant, and only for that category", async () => {
		await activate(source());
		await desktopPluginGrants().revoke(pluginId, "files-write");
		expect((await activate(source())).asked).toEqual(["files-write"]);
	});

	it("forgets every directory when the plugin is uninstalled", async () => {
		await activate(source());
		await desktopPluginGrants().forget(pluginId);
		expect((await activate(source())).asked).toEqual(["state-write", "files-write"]);
	});
});

describe("remembered directory grant validity", () => {
	it("expires a grant whose directory was deleted or renamed", async () => {
		await activate(source());
		await rm(dirs.notes, { recursive: true });
		await rename(dirs.state, join(dirs.root, "state-moved"));
		await mkdir(join(dirs.root, "notes-new"));
		const replacement = join(dirs.root, "state-new");
		await mkdir(replacement);
		const again = await activate(source(), (kind) =>
			kind.startsWith("state") ? replacement : join(dirs.root, "notes-new"),
		);
		expect(again.asked).toEqual(["state-write", "files-write"]);
		expect(await desktopPluginGrants().recall(pluginId, "state-write", source().packageRoot)).toEqual([
			replacement,
		]);
	});

	it("does not accept a remembered path that is now a link resolving elsewhere", async () => {
		await activate(source());
		const outside = join(dirs.root, "outside");
		await mkdir(outside);
		await rm(dirs.notes, { recursive: true });
		await symlink(outside, dirs.notes);
		expect(await desktopPluginGrants().recall(pluginId, "files-write", source().packageRoot)).toBeUndefined();
		expect(
			(await activate(source(), (kind) => (kind.startsWith("state") ? dirs.state : outside))).asked,
		).toEqual(["files-write"]);
	});

	it("after an upgrade asks only for a newly declared category", async () => {
		await activate(source({ requestsFileWrite: undefined }));
		const upgraded = source({ contentHash: "content-2", requestsBinaryStateRead: true });
		expect(
			(
				await activate(upgraded, (kind) =>
					kind.startsWith("state") ? dirs.state : kind.startsWith("binary") ? dirs.profile : dirs.notes,
				)
			).asked,
		).toEqual(["binary-state", "files-write"]);
	});

	it("never widens access: a read grant does not satisfy a write request, a write grant serves a read", async () => {
		await activate(
			source({ requestsStateWrite: undefined, requestsStateRead: true, requestsFileWrite: undefined }),
		);
		expect((await activate(source({ requestsFileWrite: undefined }))).asked).toEqual(["state-write"]);
		const read = await activate(
			source({ requestsStateWrite: undefined, requestsStateRead: true, requestsFileWrite: undefined }),
		);
		expect(read.asked).toEqual([]);
		expect(read.roots).toEqual([{ kind: "state", access: "read" }]);
	});

	it("reads a corrupted grant file as no grant, asks, and recovers without crashing", async () => {
		const file = join(dirs.root, "plugin-grants.json");
		await writeFile(file, "{ not json");
		const store = new PluginGrantStore(file);
		expect(await store.list()).toEqual([]);
		expect((await activate(source(), undefined, store)).asked).toEqual(["state-write", "files-write"]);
		expect((await activate(source(), undefined, store)).asked).toEqual([]);
		await writeFile(
			file,
			JSON.stringify({
				version: 1,
				plugins: { [pluginId]: { directories: { "files-write": { paths: "x" } } } },
			}),
		);
		expect(await store.recall(pluginId, "files-write", source().packageRoot)).toBeUndefined();
		const saved = JSON.parse(await readFile(file, "utf8").catch(() => "{}"));
		expect(JSON.stringify(saved)).not.toMatch(/secret|token|password/i);
	});
});

describe("remembered directory grant tampering and source binding", () => {
	it("rejects tampered filesystem root, home directory, home parent, symlink loop and extra single-root paths", async () => {
		const file = join(dirs.root, "plugin-grants.json");
		const store = new PluginGrantStore(file);
		const home = await realpath(homedir());
		const homeParent = dirname(home);
		const fsRoot = parse(home).root;
		const loopA = join(dirs.root, "loop-a");
		const loopB = join(dirs.root, "loop-b");
		await symlink(loopB, loopA);
		await symlink(loopA, loopB);
		for (const badPath of [fsRoot, home, homeParent, loopA]) {
			await writeFile(
				file,
				JSON.stringify({
					version: 1,
					plugins: {
						[pluginId]: {
							sourceRoot: source().packageRoot,
							directories: { "files-write": { paths: [badPath], grantedAt: "2026-12-01T00:00:00Z" } },
						},
					},
				}),
			);
			expect(await store.recall(pluginId, "files-write", source().packageRoot)).toBeUndefined();
		}
		// Single-directory categories must reject tampered multi-path entries.
		await writeFile(
			file,
			JSON.stringify({
				version: 1,
				plugins: {
					[pluginId]: {
						sourceRoot: source().packageRoot,
						directories: {
							"state-write": { paths: [dirs.state, dirs.notes], grantedAt: "2026-12-01T00:00:00Z" },
						},
					},
				},
			}),
		);
		expect(await store.recall(pluginId, "state-write", source().packageRoot)).toBeUndefined();
		// Unknown category renders the grant file invalid (zero grants).
		await writeFile(
			file,
			JSON.stringify({
				version: 1,
				plugins: {
					[pluginId]: {
						sourceRoot: source().packageRoot,
						directories: {
							"files-write": { paths: [dirs.notes], grantedAt: "2026-12-01T00:00:00Z" },
							"bogus-kind": { paths: [dirs.state], grantedAt: "2026-12-01T00:00:00Z" },
						},
					},
				},
			}),
		);
		expect(await store.recall(pluginId, "files-write", source().packageRoot)).toBeUndefined();
	});

	it("binds startup and directory grants to plugin source root so a same-name plugin from another source cannot reuse them", async () => {
		const otherSource = source({ packageRoot: join(dirs.root, "other-package") });
		await activate(source());
		// Same pluginId from a different packageRoot must ask again and cannot borrow directory grants.
		expect(
			await desktopPluginGrants().recall(pluginId, "state-write", otherSource.packageRoot),
		).toBeUndefined();
		expect(
			await desktopPluginGrants().recall(pluginId, "files-write", otherSource.packageRoot),
		).toBeUndefined();
		// Startup approval is also bound to sourceRoot.
		await desktopPluginGrants().rememberStartup(pluginId, "content-1", source().packageRoot);
		expect(await desktopPluginGrants().startupApproved(pluginId, "content-1", source().packageRoot)).toBe(
			true,
		);
		expect(await desktopPluginGrants().startupApproved(pluginId, "content-1", otherSource.packageRoot)).toBe(
			false,
		);
	});
});
