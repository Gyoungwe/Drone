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

async function raceWithTimeout(work: Promise<unknown>, ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<void>((res) => {
		timer = setTimeout(res, Math.max(0, ms));
		timer.unref?.();
	});
	try {
		await Promise.race([work, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function killStdioTree(child: StdioChild, sig: NodeJS.Signals): void {
	const { pid, exitCode, signalCode } = child;
	if (typeof pid !== "number" || pid <= 0) return;
	if (process.platform !== "win32") {
		try {
			// Signal the entire detached process group even if the leader wrapper already exited while grandchildren hold pipes.
			return void process.kill(-pid, sig);
		} catch {
			/* fall back to direct pid when leader is still alive */
		}
	}
	if (exitCode != null || signalCode != null) return;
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
	if (!child) return void (await raceWithTimeout(closing, 60));
	killStdioTree(child, "SIGTERM");
	await raceWithTimeout(closing, 35);
	if (!done) {
		killStdioTree(child, "SIGKILL");
		child.stdout?.destroy?.();
		child.stderr?.destroy?.();
		await raceWithTimeout(closing, 40);
	}
}

/** Sends `notifications/cancelled`, waits up to `graceMs`, then force-kills any stubborn transport. */
export async function abortTrackedTransports(
	targets: readonly AbortableTrackedTransport[],
	graceMs: number,
): Promise<{ readonly cancelled: number; readonly killed: number }> {
	if (targets.length === 0) return { cancelled: 0, killed: 0 };
	let cancelled = 0;
	const registeredWaiters: Array<{ readonly rec: AbortableTrackedTransport; readonly wake: () => void }> = [];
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
		return new Promise<void>((res) => {
			if (rec.closed || (rec.inFlight.size === 0 && !rec.starting)) return res();
			registeredWaiters.push({ rec, wake: res });
			rec.drainWaiters.add(res);
		});
	});
	try {
		if (graceMs > 0) await raceWithTimeout(Promise.all(drains), graceMs);
	} finally {
		for (const { rec, wake } of registeredWaiters) rec.drainWaiters.delete(wake);
	}
	const stubborn = targets.filter((r) => !r.closed && (r.inFlight.size > 0 || r.starting));
	if (stubborn.length > 0) await Promise.allSettled(stubborn.map(forceCloseTrackedTransport));
	return { cancelled, killed: stubborn.length };
}
