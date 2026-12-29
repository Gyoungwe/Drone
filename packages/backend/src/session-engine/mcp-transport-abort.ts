import type { JsonRpcMessage, McpTransport } from "@earendil-works/pi-mcp";

interface StdioChild {
	readonly pid?: number;
	readonly exitCode?: number | null;
	readonly signalCode?: number | null;
	readonly stdout?: { destroy?: () => void };
	readonly stderr?: { destroy?: () => void };
}

export interface AbortableTrackedTransport {
	readonly transport: McpTransport;
	readonly inFlight: Map<string, string | number>;
	readonly drainWaiters: Set<() => void>;
	starting: boolean;
	closed: boolean;
	markClosed: () => void;
}

const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, Math.max(0, ms)).unref?.());

function killStdioTree(child: StdioChild, sig: NodeJS.Signals): void {
	const { pid, exitCode, signalCode } = child;
	if (typeof pid !== "number" || pid <= 0 || exitCode != null || signalCode != null) return;
	if (process.platform !== "win32") {
		try {
			return void process.kill(-pid, sig);
		} catch {
			/* fall back to direct pid */
		}
	}
	try {
		process.kill(pid, sig);
	} catch {
		/* already exited */
	}
}

/** Force-closes a transport; for stdio transports, kills the process group promptly instead of waiting 2.5s. */
export async function forceCloseTrackedTransport(rec: AbortableTrackedTransport): Promise<void> {
	rec.markClosed();
	let done = false;
	const closing = Promise.resolve()
		.then(() => rec.transport.close())
		.catch(() => undefined)
		.finally(() => {
			done = true;
		});
	const child = (rec.transport as { readonly child?: StdioChild }).child;
	if (!child) return void (await Promise.race([closing, sleep(60)]));
	killStdioTree(child, "SIGTERM");
	await Promise.race([closing, sleep(35)]);
	if (!done) {
		killStdioTree(child, "SIGKILL");
		child.stdout?.destroy?.();
		child.stderr?.destroy?.();
		await Promise.race([closing, sleep(40)]);
	}
}

/** Sends `notifications/cancelled`, waits up to `graceMs`, then force-kills any stubborn transport. */
export async function abortTrackedTransports(
	targets: readonly AbortableTrackedTransport[],
	graceMs: number,
): Promise<{ readonly cancelled: number; readonly killed: number }> {
	if (targets.length === 0) return { cancelled: 0, killed: 0 };
	let cancelled = 0;
	const drains = targets.map((rec) => {
		for (const requestId of rec.inFlight.values()) {
			cancelled += 1;
			const notice = {
				jsonrpc: "2.0",
				method: "notifications/cancelled",
				params: { requestId, reason: "Session aborted" },
			} as JsonRpcMessage;
			void Promise.resolve()
				.then(() => rec.transport.send(notice))
				.catch(() => undefined);
		}
		return new Promise<void>((res) =>
			rec.closed || (rec.inFlight.size === 0 && !rec.starting) ? res() : void rec.drainWaiters.add(res),
		);
	});
	if (graceMs > 0) await Promise.race([Promise.all(drains), sleep(graceMs)]);
	const stubborn = targets.filter((r) => !r.closed && (r.inFlight.size > 0 || r.starting));
	for (const r of targets) r.drainWaiters.clear();
	if (stubborn.length > 0) await Promise.allSettled(stubborn.map(forceCloseTrackedTransport));
	return { cancelled, killed: stubborn.length };
}
