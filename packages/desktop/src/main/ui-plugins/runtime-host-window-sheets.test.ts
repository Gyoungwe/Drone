// @vitest-environment node
// T707: with the research suite installed, the first session activated pi-knowledge while the
// install-time policy confirmation for pi-research was showing on the main window. The
// directory grant panel was begun while that sheet was attached; AppKit never presented it and
// session creation waited until the app quit. The fake dialog below models that behaviour.
// 授权确认现由宿主独立授权窗（openHostPrompt）显示；假实现同样在作答前占住窗口，
// 以验证同一窗口上的授权窗与目录面板仍按队列先后显示。
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PluginRuntimeSource, StorageRegistry } from "@drone/backend";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopRuntimeBridgeOptions } from "./runtime-bridge";

const appkit = vi.hoisted(() => {
	const state = {
		userData: "",
		picked: "",
		attached: false,
		destroyed: false,
		bridgeOptions: undefined as DesktopRuntimeBridgeOptions | undefined,
		answers: [] as ((approved: boolean) => void)[],
		rejects: [] as ((error: Error) => void)[],
		lostPanels: 0,
		panels: 0,
	};
	const window = { isDestroyed: () => state.destroyed };
	/** A host prompt is attached until the user answers; a later prompt waits behind it. */
	const openHostPrompt = vi.fn(
		(_parent: unknown, _request: unknown, _signal?: AbortSignal) =>
			new Promise<boolean>((resolve, reject) => {
				state.attached = true;
				state.answers.push((approved) => {
					state.attached = false;
					resolve(approved);
				});
				state.rejects.push((error) => {
					state.attached = false;
					reject(error);
				});
			}),
	);
	const dialog = {
		showMessageBox: vi.fn(),
		/** A panel begun while a sheet is attached is never presented (it completes on window close). */
		showOpenDialog: vi.fn((_parent: unknown, _options: unknown) => {
			if (state.attached) {
				state.lostPanels += 1;
				return new Promise<never>(() => undefined);
			}
			state.panels += 1;
			return Promise.resolve({ canceled: false, filePaths: [state.picked] });
		}),
	};
	return { window, state, dialog, openHostPrompt };
});
vi.mock("electron", () => ({
	app: { getPath: () => appkit.state.userData },
	BrowserWindow: { fromWebContents: () => appkit.window },
	dialog: appkit.dialog,
	webContents: { fromId: () => ({ isDestroyed: () => false, send: () => undefined }) },
}));
vi.mock("./host-prompt-window", () => ({ openHostPrompt: appkit.openHostPrompt }));
vi.mock("./runtime-bridge", () => ({
	DesktopRuntimeBridge: class {
		constructor(options: unknown) {
			appkit.state.bridgeOptions = options as DesktopRuntimeBridgeOptions;
		}
	},
}));

import type { BrowserWindow } from "electron";
import { PluginGrantStore } from "./plugin-grant-store";
import { requestPolicyApproval } from "./policy-approval";
import { approveDesktopRuntime, createDesktopRuntime, selectStagedOutputDirectory } from "./runtime-host";
import { showMessageBoxSheet, showOpenDialogSheet } from "./window-sheets";

const owner = { id: 1, isDestroyed: () => appkit.state.destroyed };
const root = () => appkit.state.userData;

beforeEach(async () => {
	appkit.state.userData = await realpath(await mkdtemp(join(tmpdir(), "drone-window-sheets-")));
	appkit.state.picked = join(root(), "state");
	await mkdir(appkit.state.picked);
	Object.assign(appkit.state, {
		attached: false,
		destroyed: false,
		answers: [],
		rejects: [],
		lostPanels: 0,
		panels: 0,
	});
	appkit.dialog.showMessageBox.mockClear();
	appkit.openHostPrompt.mockClear();
	appkit.dialog.showOpenDialog.mockClear();
});
afterEach(async () => {
	await rm(root(), { recursive: true, force: true });
});

/** The activation-scoped capabilities the composition root gives a plugin asking for a state directory. */
function activateStatePlugin(signal = new AbortController().signal) {
	const storage = new StorageRegistry();
	createDesktopRuntime(
		{ builtinPackages: new Map() } as never,
		root(),
		{
			getPluginCallerContext: () => undefined,
			getStorageRegistry: () => storage,
			getPluginSessionCapabilities: () => ({}),
			getPluginSourceCapabilities: () => ({}),
			getPluginHostEvents: () => undefined,
			getTaskGrants: () => ({ bindSourceValidator: vi.fn() }),
			getPluginWorkspaceCapabilities: () => ({}),
		} as never,
		() => ({ ownerId: owner.id, send: () => false, resolved: () => undefined }),
	);
	const knowledge: PluginRuntimeSource = {
		pluginId: "@gyoungwe/pi-knowledge",
		packageRoot: join(root(), "package"),
		entrypoint: join(root(), "package", "runtime.mjs"),
		contentHash: "content-1",
		requestsStateWrite: true,
	};
	const provider = appkit.state.bridgeOptions?.capabilities?.(knowledge, owner);
	if (typeof provider !== "function") throw new Error("Expected an activation-scoped capability provider");
	return provider({
		pluginId: knowledge.pluginId,
		applicationId: "app",
		signal,
		events: { changed: () => undefined },
	});
}

const settledWithin = <T>(promise: Promise<T>, ms: number) =>
	Promise.race([
		promise.then(() => "settled" as const),
		new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), ms)),
	]);
const flushIo = () => new Promise((resolve) => setImmediate(resolve));

describe("host sheets on the main window during the first suite session", () => {
	it("shows a plugin's directory grant after the policy confirmation instead of losing it", async () => {
		const recall = vi.spyOn(PluginGrantStore.prototype, "recall");
		const policy = requestPolicyApproval(
			{ pluginId: "@gyoungwe/pi-research", requestsModelSpend: true },
			appkit.window as BrowserWindow,
		);
		const activation = Promise.resolve(activateStatePlugin());
		await vi.waitFor(() => expect(appkit.state.answers).toHaveLength(1));
		// The activation found no remembered grant and asks for a directory while the policy sheet is up.
		await vi.waitFor(() => expect(recall).toHaveBeenCalled());
		await recall.mock.results[0]?.value;
		await flushIo();
		expect(appkit.dialog.showOpenDialog).not.toHaveBeenCalled();
		appkit.state.answers[0]?.(true);
		await expect(policy).resolves.toBe(true);

		expect(await settledWithin(activation, 2000)).toBe("settled");
		expect(appkit.state.lostPanels).toBe(0);
		expect(appkit.state.panels).toBe(1);
		const [promptOrder] = appkit.openHostPrompt.mock.invocationCallOrder;
		const [panelOrder] = appkit.dialog.showOpenDialog.mock.invocationCallOrder;
		expect(promptOrder).toBeLessThan(panelOrder ?? 0);
		const ports = await activation;
		expect(ports.resources.map(({ kind }) => kind)).toContain("state");
		await ports.dispose?.();
		recall.mockRestore();
	});

	it("does not show a startup confirmation whose activation ended while it waited", async () => {
		const runtimeSource: PluginRuntimeSource = {
			pluginId: "@gyoungwe/pi-core",
			packageRoot: join(root(), "core"),
			entrypoint: join(root(), "core", "runtime.mjs"),
		};
		const policy = requestPolicyApproval(
			{ pluginId: "@gyoungwe/pi-research" },
			appkit.window as BrowserWindow,
		);
		const ended = new AbortController();
		const startup = approveDesktopRuntime(owner, runtimeSource, undefined, undefined, ended.signal);
		await vi.waitFor(() => expect(appkit.state.answers).toHaveLength(1));
		ended.abort();
		appkit.state.answers[0]?.(true);
		await expect(policy).resolves.toBe(true);
		await expect(startup).resolves.toBe(false);
		expect(appkit.openHostPrompt).toHaveBeenCalledTimes(1);
	});
});

describe("window sheet queue safety and recovery", () => {
	it("settles an aborted queued confirmation immediately without waiting for an earlier sheet, and fails closed without cancelId", async () => {
		const aborted = new AbortController();
		aborted.abort();
		const noCancelId = await showMessageBoxSheet(appkit.window as BrowserWindow, {
			message: "Allow?",
			buttons: ["Allow", "Deny"],
			signal: aborted.signal,
		});
		expect(noCancelId.response).toBe(-1);

		const policy = requestPolicyApproval(
			{ pluginId: "@gyoungwe/pi-research" },
			appkit.window as BrowserWindow,
		);
		const ended = new AbortController();
		const startup = approveDesktopRuntime(
			owner,
			{
				pluginId: "@gyoungwe/pi-core",
				packageRoot: join(root(), "core"),
				entrypoint: join(root(), "core", "runtime.mjs"),
			},
			undefined,
			undefined,
			ended.signal,
		);
		await vi.waitFor(() => expect(appkit.state.answers).toHaveLength(1));
		ended.abort();
		expect(await settledWithin(startup, 200)).toBe("settled");
		await expect(startup).resolves.toBe(false);
		appkit.state.answers[0]?.(false);
		await expect(policy).resolves.toBe(false);
		expect(appkit.dialog.showMessageBox).not.toHaveBeenCalled();
		expect(appkit.openHostPrompt).toHaveBeenCalledTimes(1);
	});

	it("skips queued open panels when activation or staged-output signal aborts", async () => {
		const recall = vi.spyOn(PluginGrantStore.prototype, "recall");
		const policy = requestPolicyApproval(
			{ pluginId: "@gyoungwe/pi-research" },
			appkit.window as BrowserWindow,
		);
		const activationAbort = new AbortController();
		const stagedAbort = new AbortController();
		const activation = Promise.resolve(activateStatePlugin(activationAbort.signal));
		await vi.waitFor(() => expect(appkit.state.answers).toHaveLength(1));
		await vi.waitFor(() => expect(recall).toHaveBeenCalled());
		await recall.mock.results[0]?.value;
		await flushIo();
		const staged = selectStagedOutputDirectory(owner, "@gyoungwe/pi-knowledge", stagedAbort.signal);

		activationAbort.abort(new Error("activation ended"));
		stagedAbort.abort(new Error("staged ended"));
		await expect(activation).rejects.toThrow("activation ended");
		expect(
			await settledWithin(
				staged.catch(() => undefined),
				200,
			),
		).toBe("settled");
		await expect(staged).rejects.toThrow("staged ended");

		appkit.state.answers[0]?.(true);
		await expect(policy).resolves.toBe(true);
		await flushIo();
		expect(appkit.dialog.showOpenDialog).not.toHaveBeenCalled();
		expect(appkit.state.panels).toBe(0);
		recall.mockRestore();
	});
});

describe("window sheet recovery and destroyed windows", () => {
	it("fails closed without calling dialog on a destroyed window and recovers after a rejected sheet", async () => {
		const first = requestPolicyApproval({ pluginId: "@gyoungwe/pi-a" }, appkit.window as BrowserWindow);
		const second = requestPolicyApproval({ pluginId: "@gyoungwe/pi-b" }, appkit.window as BrowserWindow);
		const third = requestPolicyApproval({ pluginId: "@gyoungwe/pi-c" }, appkit.window as BrowserWindow);
		await vi.waitFor(() => expect(appkit.state.rejects).toHaveLength(1));
		appkit.state.rejects[0]?.(new Error("dialog boom"));
		await expect(first).rejects.toThrow("dialog boom");

		await vi.waitFor(() => expect(appkit.state.answers).toHaveLength(2));
		appkit.state.answers[1]?.(true);
		await expect(second).resolves.toBe(true);

		await vi.waitFor(() => expect(appkit.state.answers).toHaveLength(3));
		appkit.state.answers[2]?.(false);
		await expect(third).resolves.toBe(false);

		const fourth = requestPolicyApproval({ pluginId: "@gyoungwe/pi-d" }, appkit.window as BrowserWindow);
		const queuedPolicy = requestPolicyApproval(
			{ pluginId: "@gyoungwe/pi-e" },
			appkit.window as BrowserWindow,
		);
		const queuedOpen = showOpenDialogSheet(appkit.window as BrowserWindow, { properties: ["openDirectory"] });
		await vi.waitFor(() => expect(appkit.state.answers).toHaveLength(4));
		appkit.state.destroyed = true;
		appkit.state.answers[3]?.(true);
		await expect(fourth).resolves.toBe(false);
		await expect(queuedPolicy).resolves.toBe(false);
		await expect(queuedOpen).resolves.toEqual({ canceled: true, filePaths: [] });
		expect(appkit.openHostPrompt).toHaveBeenCalledTimes(4);
		expect(appkit.dialog.showOpenDialog).not.toHaveBeenCalled();
	});

	it("denies a dismissed or orphaned confirmation and keeps the queue moving after a dialog throws", async () => {
		const core = { pluginId: "@gyoungwe/pi-core", packageRoot: root(), entrypoint: join(root(), "r.mjs") };
		appkit.openHostPrompt.mockImplementationOnce(() => {
			throw new Error("sync boom");
		});
		await expect(
			requestPolicyApproval({ pluginId: "@gyoungwe/pi-a" }, appkit.window as BrowserWindow),
		).rejects.toThrow("sync boom");
		// 关闭窗口或按 Esc 时授权窗回答拒绝。
		const escStartup = approveDesktopRuntime(owner, core);
		const escPolicy = requestPolicyApproval({ pluginId: "@gyoungwe/pi-b" }, appkit.window as BrowserWindow);
		await vi.waitFor(() => expect(appkit.state.answers).toHaveLength(1));
		appkit.state.answers[0]?.(false);
		await expect(escStartup).resolves.toBe(false);
		await vi.waitFor(() => expect(appkit.state.answers).toHaveLength(2));
		appkit.state.answers[1]?.(false);
		await expect(escPolicy).resolves.toBe(false);
		// The window went away while the startup sheet showed; a late Allow grants nothing.
		const orphan = approveDesktopRuntime(owner, core);
		await vi.waitFor(() => expect(appkit.state.answers).toHaveLength(3));
		appkit.state.destroyed = true;
		appkit.state.answers[2]?.(true);
		await expect(orphan).resolves.toBe(false);
	});
});
