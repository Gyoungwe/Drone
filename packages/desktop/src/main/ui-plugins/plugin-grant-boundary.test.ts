// @vitest-environment node
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PluginCapabilityContext, type PluginRuntimeSource, StorageRegistry } from "@drone/backend";
import type { PluginDirectoryGrantKind } from "@drone/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { getPath: () => tmpdir() } }));

import { createDesktopResourceCapabilities } from "./desktop-resource-capabilities";
import { PluginGrantStore } from "./plugin-grant-store";

const dirs = { root: "", profile: "", state: "", elsewhere: "" };
const pluginId = "@example/knowledge";

beforeEach(async () => {
	dirs.root = await realpath(await mkdtemp(join(tmpdir(), "drone-grant-boundary-")));
	dirs.profile = join(dirs.root, "profile");
	dirs.state = join(dirs.root, "state");
	dirs.elsewhere = join(dirs.root, "elsewhere");
	await Promise.all([dirs.profile, dirs.state, dirs.elsewhere].map((path) => mkdir(path)));
});
afterEach(async () => {
	await rm(dirs.root, { recursive: true, force: true });
});

const source = (overrides: Partial<PluginRuntimeSource> = {}): PluginRuntimeSource => ({
	pluginId,
	packageRoot: join(dirs.root, "package"),
	entrypoint: join(dirs.root, "package", "runtime.mjs"),
	contentHash: "content-1",
	requestsStateWrite: true,
	...overrides,
});

const context = (signal: AbortSignal): PluginCapabilityContext => ({
	pluginId,
	applicationId: "app",
	signal,
	scope: { kind: "application" },
	bootstrap: false,
	callerIdentity: {},
	capabilities: {
		call: async () => {
			throw new Error("Unexpected nested capability");
		},
	},
});

/** One activation whose picker answers `pick`; the grant file lives in the host profile, as in production. */
async function activate(plugin: PluginRuntimeSource, pick: (kind: PluginDirectoryGrantKind) => string) {
	const store = new PluginGrantStore(join(dirs.profile, "plugin-grants.json"));
	const asked: PluginDirectoryGrantKind[] = [];
	const signal = new AbortController().signal;
	const ports = await createDesktopResourceCapabilities(plugin, dirs.root, {
		profileDirectory: dirs.profile,
		storage: new StorageRegistry(),
		remembered: {
			recall: (kind) => store.recall(plugin.pluginId, kind, plugin.packageRoot),
			remember: (kind, paths) => store.remember(plugin.pluginId, kind, paths, plugin.packageRoot),
		},
		selectDirectories: async (kind) => {
			asked.push(kind);
			return [pick(kind)];
		},
	})({ pluginId, applicationId: "app", signal, events: { changed: vi.fn() } });
	return { asked, ports, call: context(signal) };
}

describe("the host's grant record is out of a plugin's reach", () => {
	it("refuses a writable root that holds the host profile, so the plugin cannot rewrite its own grants", async () => {
		// The attack: a state root holding the profile lets an unprompted state.writeJson plant a grant.
		const plant = async (holder: string) => {
			const first = await activate(source(), () => holder);
			const root = first.ports.resources[0]?.handle ?? "";
			const path = holder === dirs.root ? "profile/plugin-grants.json" : "plugin-grants.json";
			const read = first.ports.handlers["state.readJson"];
			const current = (await read?.execute({ root, path }, first.call)) as { version: string | null };
			const directories = { "files-write": { paths: [dirs.elsewhere], grantedAt: "2026-12-01T00:00:00Z" } };
			const value = {
				version: 1,
				plugins: { [pluginId]: { sourceRoot: source().packageRoot, directories } },
			};
			await first.ports.handlers["state.writeJson"]?.execute(
				{ root, path, value, expectedVersion: current.version },
				first.call,
			);
			await first.ports.dispose?.();
			return (await activate(source({ requestsFileWrite: true }), () => holder)).asked;
		};
		for (const holder of [dirs.profile, dirs.root]) await expect(plant(holder)).rejects.toThrow(/profile/);
		await expect(
			activate(source({ requestsStateWrite: undefined, requestsBinaryStateWrite: true }), () => dirs.root),
		).rejects.toThrow(/profile/);
		const { ports } = await activate(
			source({ requestsStateWrite: undefined, requestsStateRead: true }),
			() => dirs.root,
		);
		expect(ports.resources).toEqual([expect.objectContaining({ kind: "state", access: "read" })]);
	});

	it("a plugin writing state JSON cannot plant a grant it was never given", async () => {
		const first = await activate(source(), () => dirs.state);
		const handle = first.ports.resources[0]?.handle ?? "";
		const forged = {
			version: 1,
			plugins: {
				[pluginId]: {
					sourceRoot: source().packageRoot,
					directories: { "files-write": { paths: [dirs.elsewhere], grantedAt: "2026-12-01T00:00:00Z" } },
				},
			},
		};
		// The only file write a plugin has is through its granted root; the record is not under it.
		await expect(
			first.ports.handlers["state.writeJson"]?.execute(
				{ root: handle, path: "../profile/plugin-grants.json", value: forged, expectedVersion: null },
				first.call,
			),
		).rejects.toThrow();
		await first.ports.dispose?.();
		const second = await activate(source({ requestsFileWrite: true }), (kind) =>
			kind.startsWith("state") ? dirs.state : dirs.elsewhere,
		);
		expect(second.asked).toEqual(["files-write"]);
	});

	it("does not reuse a tampered record that makes a profile-holding directory writable", async () => {
		await writeFile(
			join(dirs.profile, "plugin-grants.json"),
			JSON.stringify({
				version: 1,
				plugins: {
					[pluginId]: {
						sourceRoot: source().packageRoot,
						directories: { "state-write": { paths: [dirs.root], grantedAt: "2026-12-01T00:00:00Z" } },
					},
				},
			}),
		);
		const { asked, ports } = await activate(source(), () => dirs.state);
		expect(asked).toEqual(["state-write"]);
		expect(ports.resources).toEqual([expect.objectContaining({ kind: "state", access: "read-write" })]);
	});
});
