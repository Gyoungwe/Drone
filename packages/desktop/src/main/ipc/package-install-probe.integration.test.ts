// @vitest-environment node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createBackend, createProcessPluginRuntime } from "@drone/backend";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ userData: "", root: "" }));
vi.mock("electron", () => ({
	app: { isPackaged: false, getPath: () => electron.userData },
	ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
	shell: { openPath: vi.fn() },
}));
vi.mock("./index", () => ({ sendToRenderer: vi.fn() }));

import { UiPluginManager } from "../ui-plugins/manager";
import { PluginGrantStore, startupPreapproved } from "../ui-plugins/plugin-grant-store";
import { DesktopRuntimeBridge, type DesktopRuntimeSource } from "../ui-plugins/runtime-bridge";
import { packageMutationHost } from "./packages";

const runtimeDirectory = resolve(
	import.meta.dirname,
	"../../../plugin-runtime",
	`${process.platform}-${process.arch}`,
);
const hasRuntime = existsSync(join(runtimeDirectory, "runtime.json"));
const owner = { id: 649, isDestroyed: () => false };
const healthyRuntime = `export default async () => ({ operations: {
 receipt: {inputSchema:{type:"null"},resultSchema:{type:"object"},effect:"read",execute:async()=>({pid:process.pid})}
}, dispose: async () => {} });`;
/** Same contract as a published index resource: plugin-assembled parameters plus a Vault read before returning. */
const parameterizedResource = `export default async (context) => {
 const parameters = context.parameters;
 if (!parameters || typeof parameters !== "object" || typeof parameters.vaultRoot !== "string")
  throw new Error("Knowledge index requires an authorized Vault root handle");
 await context.capabilities.call("files.list", { root: parameters.vaultRoot, path: "" });
 return { invoke: async () => ({ ready: true }), dispose: async () => {} };
};`;

/** Declares a native tool through the worker's native adapter; the host probe replays it against the SDK scope. */
const nativeRuntime = `export default async () => ({ operations: {}, dispose: async () => {},
 createNativeSession: async () => ({ dispose: async () => {}, extension: async (pi) => {
  pi.registerTool({ name: "occupied_tool", label: "Occupied", description: "probe", parameters: { type: "object" },
   execute: async () => ({ content: [] }) });
 } }) });`;

interface InstallOptions {
	readonly resource?: string;
	readonly native?: boolean;
	readonly runtimeDirectory?: string;
	readonly occupiedTools?: readonly string[];
	readonly afterStart?: (source: DesktopRuntimeSource) => Promise<void>;
}

/** Live plugin-runtime children of this test process. */
function runtimeChildren(): string[] {
	return execFileSync("ps", ["-A", "-o", "ppid=,command="], { encoding: "utf8" })
		.split("\n")
		.filter((line) => line.trim().startsWith(`${process.pid} `) && line.includes("plugin-runtime"));
}

async function writeCandidate(target: string, runtime: string, { resource, native }: InstallOptions) {
	await mkdir(join(target, "ui"), { recursive: true });
	const files: Record<string, string> = {
		"package.json": JSON.stringify({ name: "@example/probe-candidate", version: "1.0.0", type: "module" }),
		"plugin.manifest.json": JSON.stringify({
			schemaVersion: 1,
			id: "probe-candidate",
			version: "1.0.0",
			hosts: ["drone-desktop"],
			entrypoints: {
				ui: "./ui/plugin.json",
				desktopRuntime: "./runtime.mjs",
				...(resource ? { resources: { index: "./resource.mjs" } } : {}),
				...(native ? { extension: "./native.mjs" } : {}),
			},
		}),
		"runtime.mjs": runtime,
		"ui/plugin.json": JSON.stringify({
			name: "probe-candidate-ui",
			droneUi: 2,
			main: "index.js",
			headless: true,
		}),
		"ui/index.js": "export function activate() {}\n",
		...(resource ? { "resource.mjs": resource } : {}),
		...(native ? { "native.mjs": "export default () => {};\n" } : {}),
	};
	await Promise.all(Object.entries(files).map(([name, bytes]) => writeFile(join(target, name), bytes)));
}

/** The user allows the candidate's startup when the install probe asks, recorded as the desktop host records it. */
function approvingGrants() {
	const grants = new PluginGrantStore(join(electron.userData, "plugin-grants.json"));
	const approve = async (_owner: unknown, source: DesktopRuntimeSource, operation?: string) => {
		if (operation === undefined && source.contentHash)
			await grants.rememberStartup(source.pluginId, source.contentHash, source.packageRoot);
		return true;
	};
	return { grants, approve };
}

/** Whether the published package starts without asking again. */
async function publishedStartupRemembered(manager: UiPluginManager, grants: PluginGrantStore) {
	await manager.scanAll();
	const installed = manager
		.runtimeSources()
		.find(({ source }) => source.pluginId === "@example/probe-candidate")?.source;
	return installed ? startupPreapproved(grants, installed) : false;
}

/** Installs the staged candidate through the real backend transaction and the real desktop probe. */
async function install(runtime: string, options: InstallOptions = {}) {
	const { root } = electron;
	const staged = join(root, "candidate");
	await writeCandidate(staged, runtime, options);
	const installer = join(root, "offline-install.mjs");
	await writeFile(
		installer,
		`import {cp,mkdir} from 'node:fs/promises';import {join,dirname} from 'node:path';
const target=join(process.argv[process.argv.indexOf('--prefix')+1],'node_modules','@example','probe-candidate');
await mkdir(dirname(target),{recursive:true});await cp(${JSON.stringify(staged)},target,{recursive:true});`,
	);
	const settings = join(root, "agent", "settings.json");
	await mkdir(dirname(settings), { recursive: true });
	await writeFile(settings, JSON.stringify({ packages: [], npmCommand: [process.execPath, installer] }));
	vi.stubEnv("PI_CODING_AGENT_DIR", dirname(settings));
	const manager = new UiPluginManager({ installedPackageRoot: join(root, "agent", "npm", "node_modules") });
	await manager.scanAll();
	const launch = vi.fn((source: DesktopRuntimeSource) => {
		const start = createProcessPluginRuntime({
			...source,
			runtimeDirectory: options.runtimeDirectory ?? runtimeDirectory,
		});
		return async (context: Parameters<typeof start>[0]) => {
			const instance = await start(context);
			await options.afterStart?.(source);
			return instance;
		};
	});
	const { grants, approve } = approvingGrants();
	const bridge = new DesktopRuntimeBridge({
		source: (name) => manager.runtimeSource(name),
		enabled: (name) => manager.isEnabled(name),
		factory: launch,
		approve,
		getSessionContext: () => undefined,
	});
	const backend = createBackend({ defaultCwd: root, userDataDir: electron.userData, dailyDiscovery: false });
	try {
		const host = packageMutationHost(manager, bridge, owner, grants);
		const occupied = options.occupiedTools;
		const receipt = await backend.packages.installPackage(
			"@example/probe-candidate",
			occupied
				? {
						...host,
						probe: (sources, dir, _live, quarantine) =>
							host.probe(sources, dir, new Set(occupied), quarantine),
					}
				: host,
		);
		await host.settle(receipt);
		const configured = JSON.parse(await readFile(settings, "utf8")) as { packages: unknown[] };
		const installed = existsSync(join(root, "agent", "npm", "node_modules", "@example", "probe-candidate"));
		return {
			receipt,
			configured,
			installed,
			children: runtimeChildren(),
			launches: launch.mock.calls.length,
			startupRemembered: await publishedStartupRemembered(manager, grants),
			grantRoots: await readGrantRoots(),
		};
	} finally {
		await bridge.revoke();
		await backend.dispose();
	}
}

async function readGrantRoots(): Promise<string[]> {
	const file = join(electron.userData, "plugin-grants.json");
	if (!existsSync(file)) return [];
	const { plugins } = JSON.parse(await readFile(file, "utf8")) as {
		plugins: Record<string, { sourceRoot: string }>;
	};
	return Object.values(plugins).map(({ sourceRoot }) => sourceRoot);
}

/** A fresh install root and host profile per test. */
function useInstallRoot() {
	beforeEach(async () => {
		electron.root = await realpath(await mkdtemp(join(tmpdir(), "drone-install-probe-")));
		electron.userData = join(electron.root, "profile");
		await mkdir(electron.userData, { recursive: true });
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(electron.root, { recursive: true, force: true });
	});
}

describe.skipIf(!hasRuntime)("package install readiness probe", () => {
	useInstallRoot();

	it("installs a candidate whose resource needs plugin-assembled parameters", async () => {
		const { receipt, configured, launches } = await install(healthyRuntime, {
			resource: parameterizedResource,
		});
		expect(receipt.error).toBeUndefined();
		expect(receipt).toMatchObject({ status: "succeeded", version: "1.0.0" });
		expect(receipt.events.map(({ type }) => type)).toEqual(["staged", "verified", "enabled"]);
		expect(configured.packages).toHaveLength(1);
		expect(launches).toBe(1);
	});

	it("installs a candidate whose native tools do not conflict", async () => {
		const { receipt, installed, children } = await install(nativeRuntime, { native: true });
		expect(receipt.error).toBeUndefined();
		expect(receipt.status).toBe("succeeded");
		expect(installed).toBe(true);
		expect(children).toEqual([]);
	});

	const tamper = async ({ packageRoot }: DesktopRuntimeSource) =>
		writeFile(join(packageRoot, "runtime.mjs"), "export default async () => ({});\n");
	it.each<[string, string, InstallOptions]>([
		["throws from its entrypoint", 'throw new Error("candidate-entry-sentinel");', {}],
		["exits before the handshake", "process.exit(3);", {}],
		[
			"cannot start its worker",
			healthyRuntime,
			{ runtimeDirectory: join(tmpdir(), "missing-plugin-runtime") },
		],
		[
			"fails the handshake",
			'export default async () => ({ operations: { bad: { inputSchema: {}, resultSchema: {}, effect: "delete", execute: async () => null } }, dispose: async () => {} });',
			{},
		],
		[
			"registers a native tool that conflicts",
			nativeRuntime,
			{ native: true, occupiedTools: ["occupied_tool"] },
		],
		["changes its source during the probe", healthyRuntime, { afterStart: tamper }],
	])("rolls back a candidate worker that %s", async (_case, runtime, options) => {
		const result = await install(runtime, { resource: parameterizedResource, ...options });
		expect(result.receipt).toMatchObject({
			status: "failed",
			error: { message: "Candidate worker readiness failed" },
		});
		expect(result.receipt.events.map(({ type }) => type)).toEqual([
			"staged",
			"verified",
			"failed",
			"rolled_back",
		]);
		expect(result.configured.packages).toEqual([]);
		expect(result.installed).toBe(false);
		expect(result.grantRoots).toEqual([]);
		expect(result.children).toEqual([]);
		expect(result.launches).toBe(1);
	});
});

describe.skipIf(!hasRuntime)("grants answered during the install probe", () => {
	useInstallRoot();

	it("carries the startup the user allowed during the install probe to the published package", async () => {
		const { receipt, startupRemembered, grantRoots } = await install(healthyRuntime);
		expect(receipt.status).toBe("succeeded");
		expect(startupRemembered).toBe(true);
		expect(grantRoots).toEqual([
			join(electron.root, "agent", "npm", "node_modules", "@example", "probe-candidate"),
		]);
	});
});
