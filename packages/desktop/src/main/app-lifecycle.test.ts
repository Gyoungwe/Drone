import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { closePluginRuntime, registerAppLifecycle, reportShutdownError } from "./app-lifecycle";
import { DesktopRuntimeBridge } from "./ui-plugins/runtime-bridge";

/**
 * Mirrors Electron's Browser::Quit: `is_quitting_` is stored only after the
 * before-quit dispatch returns, and an open window closes asynchronously before
 * Browser::OnWindowAllClosed picks will-quit or window-all-closed.
 */
class App extends EventEmitter {
	private quitting = false;
	quit = vi.fn(() => void this.browserQuit(false));
	/** SIGTERM / Cmd+Q: the native callback scope drains microtasks before the store. */
	nativeQuit(): Promise<void> {
		return this.browserQuit(true);
	}
	private async browserQuit(native: boolean): Promise<void> {
		if (this.quitting) return;
		let prevented = false;
		this.emit("before-quit", {
			preventDefault: () => {
				prevented = true;
			},
		});
		if (native) await setImmediate();
		this.quitting = !prevented;
		if (!this.quitting) return;
		globalThis.setImmediate(() => this.emit(this.quitting ? "will-quit" : "window-all-closed"));
	}
}

function deferred() {
	let resolve!: () => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<void>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

/** Resolves once the fake has closed its window and chosen its next event. */
function quitSettled(app: App): Promise<void> {
	return new Promise((resolve) => {
		app.once("will-quit", () => resolve());
		app.once("window-all-closed", () => resolve());
	});
}

function setup(cleanup: () => Promise<void>) {
	const app = new App();
	const log = { info: vi.fn() };
	const onShutdownError = vi.fn();
	const createWindow = vi.fn();
	const lifecycle = registerAppLifecycle(app, { cleanup, log, onShutdownError });
	lifecycle.onActivate(createWindow);
	return { app, log, onShutdownError, createWindow };
}

describe("Electron app lifecycle", () => {
	it("coalesces repeated quit requests and never recreates a window during or after cleanup", async () => {
		const pending = deferred();
		const cleanup = vi.fn(() => pending.promise);
		const { app, log, onShutdownError, createWindow } = setup(cleanup);
		const willQuit = vi.fn();
		app.on("will-quit", willQuit);
		app.emit("activate");
		expect(createWindow).toHaveBeenCalledTimes(1);
		app.quit();
		app.emit("activate");
		app.quit();
		await setImmediate();
		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(willQuit).not.toHaveBeenCalled();
		expect(createWindow).toHaveBeenCalledTimes(1);
		const settled = quitSettled(app);
		pending.resolve();
		await settled;
		expect(app.quit).toHaveBeenCalledTimes(3);
		expect(willQuit).toHaveBeenCalledTimes(1);
		app.emit("activate");
		expect(createWindow).toHaveBeenCalledTimes(1);
		expect(onShutdownError).not.toHaveBeenCalled();
		expect(log.info).toHaveBeenCalledWith("app will-quit", { state: "closed" });
	});

	it.each(["reject", "throw"])(
		"reports cleanup %s without declaring success, and allows a later explicit quit retry",
		async (failure) => {
			const error = new Error("resource has not drained");
			const next = deferred();
			const cleanup = vi
				.fn()
				.mockImplementationOnce(() => {
					if (failure === "throw") throw error;
					return Promise.reject(error);
				})
				.mockImplementation(() => next.promise);
			const { app, log, onShutdownError, createWindow } = setup(cleanup);
			const willQuit = vi.fn();
			app.on("will-quit", willQuit);
			app.quit();
			await setImmediate();
			expect(onShutdownError).toHaveBeenCalledWith(error);
			expect(willQuit).not.toHaveBeenCalled();
			expect(log.info).not.toHaveBeenCalledWith("app cleanup complete; requesting final quit");
			app.emit("activate");
			expect(createWindow).not.toHaveBeenCalled();
			app.quit();
			await setImmediate();
			expect(cleanup).toHaveBeenCalledTimes(2);
			expect(willQuit).not.toHaveBeenCalled();
			const settled = quitSettled(app);
			next.resolve();
			await settled;
			expect(willQuit).toHaveBeenCalledTimes(1);
			app.emit("activate");
			expect(createWindow).not.toHaveBeenCalled();
		},
	);
});

describe("Electron native quit", () => {
	it("reaches will-quit when a native quit's cleanup settles inside the before-quit dispatch", async () => {
		const cleanup = vi.fn(() => Promise.resolve());
		const { app, log } = setup(cleanup);
		const willQuit = vi.fn();
		const allClosed = vi.fn();
		app.on("will-quit", willQuit);
		app.on("window-all-closed", allClosed);
		const settled = quitSettled(app);
		await app.nativeQuit();
		await settled;
		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(allClosed).not.toHaveBeenCalled();
		expect(willQuit).toHaveBeenCalledTimes(1);
		expect(log.info).toHaveBeenCalledWith("app will-quit", { state: "closed" });
	});
});

/** The real backend coordinator behind the desktop cleanup, with one plugin whose dispose fails. */
async function pluginRuntime(failure: "before quit" | "during quit", afterPlugins = async () => undefined) {
	const dispose = vi.fn(async () => undefined);
	const bridge = new DesktopRuntimeBridge({
		source: () => ({ pluginId: "example", packageRoot: "/example", entrypoint: "/example/runtime.mjs" }),
		enabled: () => true,
		factory: () => async () => ({ operations: {}, dispose }),
		approve: async () => true,
		getSessionContext: () => undefined,
	});
	const window = { id: 7, isDestroyed: () => false };
	await bridge.bind("example", window);
	dispose.mockRejectedValueOnce(new Error("plugin dispose threw"));
	if (failure === "before quit")
		await expect(bridge.revoke("example")).rejects.toThrow("Plugin runtime disposal failed");
	const error = vi.fn();
	const lifecycle = setup(async () => {
		await closePluginRuntime(bridge, { error });
		await afterPlugins();
	});
	const willQuit = vi.fn();
	lifecycle.app.on("will-quit", willQuit);
	return { ...lifecycle, bridge, error, willQuit, window };
}

/** Errors go as top-level arguments: the main logger prints an Error's stack but JSON-encodes an object holding one as {}. */
function expectLoggedDisposalFailure(error: ReturnType<typeof vi.fn>) {
	expect(error).toHaveBeenCalledWith(
		expect.stringContaining("Plugin runtime disposal failed"),
		{ plugin: "example" },
		expect.any(AggregateError),
		expect.objectContaining({ message: "plugin dispose threw" }),
	);
}

describe("Electron quit after a plugin disposal failure", () => {
	it("reaches will-quit on one native quit and logs the already reported failure", async () => {
		const { app, bridge, error, onShutdownError, willQuit, window } = await pluginRuntime("before quit");
		await expect(bridge.bind("example", window)).rejects.toThrow("Plugin runtime disposal failed");
		await app.nativeQuit();
		await vi.waitFor(() => expect(willQuit).toHaveBeenCalledOnce());
		expect(onShutdownError).not.toHaveBeenCalled();
		expectLoggedDisposalFailure(error);
	});

	it("reaches will-quit on one native quit when a disposal first fails during cleanup, and logs it", async () => {
		const { app, error, onShutdownError, willQuit } = await pluginRuntime("during quit");
		await app.nativeQuit();
		await vi.waitFor(() => expect(willQuit).toHaveBeenCalledOnce());
		expect(onShutdownError).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledOnce();
		expectLoggedDisposalFailure(error);
	});

	it("still keeps the app alive when a later non-plugin cleanup step fails, and retries it", async () => {
		const backendFailure = new Error("backend services did not close");
		const backend = vi.fn(async () => undefined).mockRejectedValueOnce(backendFailure);
		const { app, error, onShutdownError, willQuit } = await pluginRuntime("during quit", backend);
		await app.nativeQuit();
		await vi.waitFor(() => expect(onShutdownError).toHaveBeenCalledWith(backendFailure));
		expect(error).toHaveBeenCalledOnce();
		expect(willQuit).not.toHaveBeenCalled();
		await app.nativeQuit();
		await vi.waitFor(() => expect(willQuit).toHaveBeenCalledOnce());
		expect(backend).toHaveBeenCalledTimes(2);
		expect(onShutdownError).toHaveBeenCalledOnce();
	});
});

describe("reportShutdownError", () => {
	it("always logs; the packaged app shows the error box and stays, the dev build exits", () => {
		const host = (isPackaged: boolean) => ({
			log: { error: vi.fn() },
			dialog: { showErrorBox: vi.fn() },
			app: { isPackaged, exit: vi.fn() },
		});
		const dev = host(false);
		reportShutdownError(new Error("Session shutdown failed"), dev);
		expect(dev.log.error).toHaveBeenCalledOnce();
		expect(dev.dialog.showErrorBox).not.toHaveBeenCalled();
		expect(dev.app.exit).toHaveBeenCalledWith(1);
		const packaged = host(true);
		reportShutdownError(new Error("Session shutdown failed"), packaged);
		expect(packaged.dialog.showErrorBox).toHaveBeenCalledWith(
			"Plugin runtime shutdown failed",
			"Session shutdown failed",
		);
		expect(packaged.app.exit).not.toHaveBeenCalled();
	});
});
