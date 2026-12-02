import type { EventEmitter } from "node:events";

type LifecycleApp = Pick<EventEmitter, "on"> & { quit(): void };
type LifecycleOptions = {
	cleanup(): Promise<void>;
	log: { info(message: string, details?: unknown): void };
	onShutdownError(error: unknown): void;
};

/** Coordinate Electron events with async cleanup before allowing its final quit. */
export function registerAppLifecycle(app: LifecycleApp, options: LifecycleOptions) {
	let state: "running" | "closing" | "failed" | "closed" = "running";
	app.on("before-quit", (event: { preventDefault(): void }) => {
		options.log.info("app before-quit", { state });
		if (state === "closed") return;
		event.preventDefault();
		if (state === "closing") return;
		state = "closing";
		void Promise.resolve()
			.then(() => options.cleanup())
			.then(
				() => {
					state = "closed";
					options.log.info("app cleanup complete; requesting final quit");
					// A native quit (SIGTERM, Cmd+Q) drains microtasks inside Electron's
					// before-quit dispatch. Quitting re-entrantly there is overwritten as
					// prevented, so the app idles after its window closes; use a new task.
					setImmediate(() => app.quit());
				},
				(error: unknown) => {
					// Cleanup may already have closed part of the host. Keep activation
					// disabled, but allow an explicit subsequent quit to retry cleanup.
					state = "failed";
					options.onShutdownError(error);
				},
			);
	});
	app.on("will-quit", () => options.log.info("app will-quit", { state }));
	return {
		/** Register only once initialization has made window creation safe. */
		onActivate(activate: () => void): void {
			app.on("activate", () => {
				if (state !== "running") {
					options.log.info("app activation ignored during shutdown", { state });
					return;
				}
				activate();
			});
		},
	};
}

/** The logger prints an Error's stack but JSON-encodes objects, and an AggregateError's stack omits its causes. */
const withCauses = (error: unknown): unknown[] =>
	error instanceof AggregateError ? [error, ...error.errors.flatMap(withCauses)] : [error];

/**
 * Plugin runtimes close first; their workers have all exited once this settles. A plugin
 * disposal failure resolves close: log each with its plugin and original errors, and keep
 * quitting. No dialog here, since a modal error box would hold the quit until dismissed.
 */
export async function closePluginRuntime(
	runtime: { close(): Promise<readonly { plugin: string; error: unknown }[] | undefined> } | undefined,
	log: { error(message: string, ...details: unknown[]): void },
): Promise<void> {
	for (const { plugin, error } of (await runtime?.close()) ?? [])
		log.error("Plugin runtime disposal failed; quitting anyway", { plugin }, ...withCauses(error));
}

/**
 * 退出清理失败：总写日志。安装包弹系统错误框并保持进程，用户再次退出时重试清理；
 * 开发版写完日志直接退出——重启时没人会再按一次退出，留下的隐形进程会占住调试端口，导致新旧实例并存。
 */
export function reportShutdownError(
	error: unknown,
	host: {
		log: { error(message: string, error: unknown): void };
		dialog: { showErrorBox(title: string, content: string): void };
		app: { readonly isPackaged: boolean; exit(code: number): void };
	},
): void {
	host.log.error("Plugin runtime shutdown failed", error);
	if (!host.app.isPackaged) {
		host.app.exit(1);
		return;
	}
	host.dialog.showErrorBox(
		"Plugin runtime shutdown failed",
		error instanceof Error ? error.message : String(error),
	);
}
