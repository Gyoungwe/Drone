// @vitest-environment node
/**
 * The install-time policy approval on a really installed package.
 *
 * The package here is written into a managed built-in install root with its own
 * `plugin.manifest.json`, scanned by the real `UiPluginManager`, asked through
 * the real IPC layer, and persisted in the host configuration. Nothing about
 * the decision is simulated except the dialog itself.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({
	userData: "",
	handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));
vi.mock("electron", () => ({
	app: { isPackaged: false, getPath: () => transport.userData },
	ipcMain: {
		handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) =>
			transport.handlers.set(channel, handler),
		removeHandler: (channel: string) => transport.handlers.delete(channel),
	},
	ipcRenderer: {},
	contextBridge: {},
	shell: { openPath: vi.fn() },
	BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock("./index", () => ({ sendToRenderer: vi.fn() }));

import {
	consentForSource,
	type PluginCredentialSlot,
	PluginCredentialStore,
	type PluginRuntimeSource,
} from "@drone/backend";
import { channelOf, UiPluginsContract } from "@drone/shared";
import { UiPluginManager } from "../ui-plugins/manager";
import { DesktopRuntimeBridge } from "../ui-plugins/runtime-bridge";
import { sendToRenderer } from "./index";
import { registerUiPluginsIpc } from "./ui-plugins";

const SYNTHETIC_PLUGIN_ID = "@example/custody-policy-plugin";
const SYNTHETIC_UI_NAME = "synthetic-custody-ui";

async function writeCustodyPackage(installRoot: string): Promise<string> {
	const dir = join(installRoot, ...SYNTHETIC_PLUGIN_ID.split("/"));
	await mkdir(join(dir, "ui"), { recursive: true });
	await writeFile(join(dir, "package.json"), JSON.stringify({ name: SYNTHETIC_PLUGIN_ID, version: "1.0.0" }));
	await writeFile(join(dir, "runtime.mjs"), "export default () => ({});\n");
	await writeFile(join(dir, "native.mjs"), "export default () => {};\n");
	await writeFile(
		join(dir, "ui", "plugin.json"),
		JSON.stringify({ name: SYNTHETIC_UI_NAME, droneUi: 1, main: "index.js", headless: true }),
	);
	await writeFile(
		join(dir, "plugin.manifest.json"),
		JSON.stringify({
			hosts: ["drone-desktop"],
			entrypoints: { ui: "./ui/plugin.json", desktopRuntime: "./runtime.mjs", extension: "./native.mjs" },
			permissions: { filesystem: [], network: ["127.0.0.1:23119"], subprocess: [] },
			drone: {
				credentials: [
					{
						slot: "zotero-local",
						label: { zh: "Zotero 本机写入", en: "Zotero local writes" },
						hosts: ["127.0.0.1:23119"],
						header: "Zotero-API-Key",
						fields: ["serverId"],
						custody: "host-environment",
					},
				],
			},
		}),
	);
	return realpath(dir);
}

/** One holder for the per-test world; a module-level `let` would be a shared mutable. */
const world: {
	root?: string;
	manager?: UiPluginManager;
	bridge?: DesktopRuntimeBridge;
	ask?: ReturnType<typeof vi.fn<(request: unknown) => Promise<boolean>>>;
} = {};

beforeEach(async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-policy-acceptance-")));
	world.root = root;
	transport.userData = join(root, "profile");
	await mkdir(join(transport.userData, "ui-plugins"), { recursive: true });
	const installRoot = join(root, "builtin", "node_modules");
	await writeCustodyPackage(installRoot);
	const manager = new UiPluginManager({
		installedPackageRoot: join(root, "user", "node_modules"),
		builtinPackageRoot: installRoot,
	});
	await manager.scanAll();
	world.manager = manager;
	world.ask = vi.fn(async () => true);
	world.bridge = new DesktopRuntimeBridge({
		source: (name) => manager.runtimeSource(name),
		enabled: (name) => manager.isEnabled(name),
		factory: () => {
			throw new Error("The approval path must not launch a runtime");
		},
		approve: async () => true,
		getSessionContext: () => undefined,
	});
});

afterEach(async () => {
	await world.bridge?.revoke();
	transport.handlers.clear();
	if (world.root) await rm(world.root, { recursive: true, force: true });
});

it("a built-in package declaring host custody waits for the user's approval before it runs", async () => {
	const manager = world.manager as UiPluginManager;
	const ask = world.ask as NonNullable<typeof world.ask>;
	const source = manager.runtimeSources().find(({ source }) => source.pluginId === SYNTHETIC_PLUGIN_ID);
	if (!source) throw new Error("The synthetic custody package was not discovered");
	// The package asks for a host-kept secret, so it does not run half-granted.
	expect(manager.runtimeSource(source.name)).toBeUndefined();
	expect(manager.info(SYNTHETIC_UI_NAME)).toMatchObject({ enabled: false, builtin: true });

	const { reconcilePolicies } = registerUiPluginsIpc(
		manager,
		world.bridge as DesktopRuntimeBridge,
		ask as never,
	);
	await reconcilePolicies();

	expect(ask).toHaveBeenCalledTimes(1);
	const request = ask.mock.calls[0]?.[0] as { pluginId: string; credentials?: unknown[] };
	expect(request.pluginId).toBe(SYNTHETIC_PLUGIN_ID);
	// The dialog shows the shape of the grant, never the secret.
	expect(JSON.stringify(request)).not.toMatch(/ZOTERO_LOCAL_API_KEY|DRONE_WEBDAV_PASSWORD/);
	expect(manager.runtimeSource(source.name)?.policyConsent).toMatchObject({
		pluginId: SYNTHETIC_PLUGIN_ID,
		custodySlots: ["zotero-local"],
		runtimeEndpoint: false,
	});
	expect(manager.info(SYNTHETIC_UI_NAME)).toMatchObject({ enabled: true });
	const getConfig = transport.handlers.get(channelOf(UiPluginsContract, "getConfig"));
	const config = await getConfig?.({});
	expect(config).toMatchObject({ enabled: expect.any(Boolean), plugins: {}, assignments: {} });
	expect(config).not.toHaveProperty("policyConsents");
	expect(sendToRenderer).toHaveBeenCalledWith(channelOf(UiPluginsContract, "event"), { kind: "config" });
});

it("a refusal leaves the package off, and the host keeps its secret", async () => {
	const manager = world.manager as UiPluginManager;
	const ask = world.ask as NonNullable<typeof world.ask>;
	ask.mockResolvedValue(false);
	const { reconcilePolicies } = registerUiPluginsIpc(
		manager,
		world.bridge as DesktopRuntimeBridge,
		ask as never,
	);
	await reconcilePolicies();

	expect(ask).toHaveBeenCalledTimes(1);
	const sources = manager.runtimeSources().filter(({ source }) => source.pluginId === SYNTHETIC_PLUGIN_ID);
	expect(sources).toHaveLength(1);
	expect(manager.runtimeSource(sources[0]?.name as string)).toBeUndefined();
	expect(manager.info(SYNTHETIC_UI_NAME)).toMatchObject({ enabled: false });
	// Nothing was recorded, so the package may be asked again later.
	expect(manager.pendingPolicyApprovals()).toEqual([]);
});

it("the host hands over its secret only after the user allows the policy", async () => {
	const slot: PluginCredentialSlot = {
		slot: "zotero-local",
		label: { zh: "Zotero 本机写入", en: "Zotero local writes" },
		hosts: ["127.0.0.1:23119"],
		header: "Zotero-API-Key",
		fields: ["serverId"],
		custody: "host-environment",
	};
	const store = new PluginCredentialStore(join(world.root as string, "credentials.json"));
	const env = { ZOTERO_LOCAL_API_KEY: "the-host-key", ZOTERO_LOCAL_SERVER_ID: "TESTSERVER1" };
	const declared: PluginRuntimeSource & { contentHash: string } = {
		pluginId: SYNTHETIC_PLUGIN_ID,
		packageRoot: join(world.root as string, "package"),
		entrypoint: "./dist/index.mjs",
		contentHash: "content-hash-1",
		credentials: [slot],
	};

	// Without the user's approval the slot is an ordinary one: the host's own key stays put.
	expect((await store.resolve(SYNTHETIC_PLUGIN_ID, slot, env, declared)).credential).toBeUndefined();
	// The approval is what unlocks it, and nothing else.
	const approved = { ...declared, policyConsent: consentForSource(declared) };
	expect((await store.resolve(SYNTHETIC_PLUGIN_ID, slot, env, approved)).credential).toMatchObject({
		secret: "the-host-key",
		source: "env",
	});
});
