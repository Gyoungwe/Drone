import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@drone/shared";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import { McpClient, StdioTransport } from "@earendil-works/pi-mcp";
import { expect, it, vi } from "vitest";
import type { BackendServices } from "../create-backend";
import { bridgeBackendEvents, EventsBridgeAbortGate } from "../nsh-host/events-bridge";
import type { DroneEvent } from "../nsh-host/types";
import { ApprovalService } from "../services/approvals";
import type { SessionControlHost } from "../services/session-control";
import { abortRegisteredSession } from "../services/session-control-abort";
import { AskGate } from "../session/ask-gate";
import { SessionRegistry } from "../session/registry";
import { createLazyMcpExtension } from "./mcp-lazy-extension";
import { HostMcpTransportPool } from "./mcp-transport-pool";
import type { ExtensionAPI, ExtensionContext, McpServerEntry } from "./sdk";

const isWin = process.platform === "win32";
const noop = () => undefined;
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
function safeRun<T>(fn: () => T, fallback: T): T {
	try {
		return fn();
	} catch {
		return fallback;
	}
}
const textDelta = (delta: string) =>
	({
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta, contentIndex: 0 },
	}) as unknown as SessionEvent;
const modelWaitWaiting = (): SessionEvent => ({
	type: "model_wait",
	status: "waiting",
	lastActivityAt: Date.now(),
	timeoutMs: 60_000,
});
const killSilent = (pid: number) => safeRun(() => void process.kill(pid, "SIGKILL"), undefined);
const removeDirQuietly = (dir: string) =>
	safeRun(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }), undefined);
const readPidSafe = (path: string) =>
	safeRun(() => Number.parseInt(readFileSync(path, "utf8").trim(), 10), Number.NaN);
const isPidAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
};
function createBashTreeProbe(dir: string) {
	writeFileSync(
		join(dir, "sleep.mjs"),
		'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], String(process.pid));\nprocess.stdout.write("ready\\n");\nsetTimeout(() => undefined, 30_000);\n',
	);
	const nodeBin = shellQuote(process.execPath.replaceAll("\\", "/"));
	const pidFiles = (isWin ? ["pid-1.txt", "pid-2.txt"] : ["pid-0.txt", "pid-1.txt", "pid-2.txt"]).map((f) =>
		join(dir, f),
	);
	const children = `${nodeBin} sleep.mjs pid-1.txt & ${nodeBin} sleep.mjs pid-2.txt & wait`;
	return {
		cmd: isWin ? children : `echo $$ > pid-0.txt; ${children}`,
		expectedCount: pidFiles.length,
		readPids: () => pidFiles.map(readPidSafe).filter((n) => Number.isFinite(n) && n > 0),
	};
}

function makeControlHost(opts: {
	registry: SessionRegistry;
	approvals?: ApprovalService;
	abortSession: (session: { sessionId: string }) => Promise<void>;
}): SessionControlHost {
	return {
		sessionEngine: { abort: (s: unknown) => opts.abortSession(s as { sessionId: string }) },
		recovery: {},
		modelWait: { cleanup: vi.fn() },
		eventRates: {},
		registry: opts.registry,
		approvals: opts.approvals,
		getModelRuntime: async () => Promise.reject(new Error("unused")),
		requireSession: (id: string) => {
			const entry = opts.registry.get(id);
			if (!entry) throw new Error(`missing ${id}`);
			return entry;
		},
		emitEvent: noop,
		log: { info: noop },
	} as unknown as SessionControlHost;
}

function writeStubbornMcpServer(scriptPath: string, pidFile: string): void {
	writeFileSync(
		scriptPath,
		`import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
process.on("SIGTERM", () => undefined);
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "stubborn", version: "1.0.0" } } }) + "\\n");
  else if (msg.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "hang_forever", description: "hang", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
});
setInterval(() => undefined, 60_000);`,
	);
}

async function runColdStartAbortProbe(dir: string, entry: McpServerEntry) {
	const coldPool = new HostMcpTransportPool({
		idleTtlMs: 60_000,
		baseFactory: () => ({
			start: () => new Promise<void>(noop),
			send: async () => undefined,
			close: async () => undefined,
			onMessage: () => noop,
			onError: () => noop,
			onClose: () => noop,
		}),
	});
	const handlers = new Map<string, Array<(ev: unknown, ctx: ExtensionContext) => unknown>>();
	const pi = {
		on: (ev: string, fn: (ev: unknown, ctx: ExtensionContext) => unknown) =>
			handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
		registerTool: noop,
		registerToolRenderer: noop,
		registerCommand: noop,
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: noop,
		getMcpServers: () => [],
		registerPendingNamespace: noop,
		getPendingNamespaces: () => [],
	} as unknown as ExtensionAPI;
	const registerLazy = createLazyMcpExtension({
		transportPool: coldPool,
		loadConfig: () => ({ servers: [entry], errors: [] }),
	});
	registerLazy(pi);
	const ac = new AbortController();
	const ctx = {
		cwd: dir,
		mode: "rpc",
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "s-cold" },
		signal: ac.signal,
		ui: { notify: noop, setStatus: noop },
	} as unknown as ExtensionContext;
	let abortTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
		const startAt = performance.now();
		abortTimer = setTimeout(() => ac.abort(new Error("user stopped")), 25);
		for (const h of handlers.get("tool_call") ?? []) {
			const r = (await h({ toolName: "mcp__stubborn__hang_forever", input: {} }, ctx)) as
				| { block?: boolean }
				| undefined;
			if (r?.block) return { elapsedMs: performance.now() - startAt, res: r };
		}
		return { elapsedMs: performance.now() - startAt, res: undefined };
	} finally {
		if (abortTimer) clearTimeout(abortTimer);
		await coldPool.disposeAll();
	}
}

function setupBridge(approvals?: ApprovalService) {
	const emitted: DroneEvent[] = [];
	let onSessionEv: ((sid: string, ev: SessionEvent) => void) | undefined;
	let onAskRes: ((r: { sessionId: string; requestId: string }) => void) | undefined;
	const backend = {
		approvals,
		sessions: {
			onEvent: (fn: (sid: string, ev: SessionEvent) => void) => {
				onSessionEv = fn;
				return noop;
			},
			onAskRequest: () => noop,
			onAskResolved: (fn: (r: { sessionId: string; requestId: string }) => void) => {
				onAskRes = fn;
				return noop;
			},
		},
	} as unknown as Partial<BackendServices>;
	const abortGate = new EventsBridgeAbortGate();
	const push = (ev: DroneEvent) => emitted.push(ev);
	const detach = bridgeBackendEvents(backend, push, new Map(), undefined, undefined, abortGate);
	return {
		emitted,
		abortGate,
		emit: (sid: string, ev: SessionEvent) => onSessionEv?.(sid, ev),
		notifyAskResolved: (r: { sessionId: string; requestId: string }) => onAskRes?.(r),
		detach,
	};
}

it('case 1: aborts real `sh -c "sleep 30 & sleep 30; wait"` process tree in <250ms with 0 residual PIDs', async () => {
	const dir = mkdtempSync(join(tmpdir(), "real-abort-bash-"));
	const probe = createBashTreeProbe(dir);
	const bash = createBashTool(dir);
	const ac = new AbortController();
	const registry = new SessionRegistry();
	let pids: number[] = [];
	let runPromise: Promise<unknown> | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			runPromise = bash.execute("tc-sleep", { command: probe.cmd }, ac.signal, (update) => {
				const text = update.content.map((c) => (c.type === "text" ? c.text : "")).join("");
				if ((text.match(/ready/gu)?.length ?? 0) >= 2) resolve();
			});
			runPromise.then(
				() => reject(new Error("bash exited before children became ready")),
				(err: unknown) => {
					if (!ac.signal.aborted) reject(err);
				},
			);
		});
		await vi.waitFor(
			() => {
				pids = probe.readPids();
				expect(pids.length).toBe(probe.expectedCount);
				for (const pid of pids) expect(isPidAlive(pid)).toBe(true);
			},
			{ interval: 10 },
		);
		await new Promise((r) => setTimeout(r, 50));
		registry.add({ session: { sessionId: "s-bash" } as never, cwd: dir, unsubscribe: noop });
		const host = makeControlHost({
			registry,
			abortSession: async () => {
				ac.abort(new Error("Session aborted"));
				await runPromise?.catch(noop);
			},
		});
		const startedAt = performance.now();
		expect(await abortRegisteredSession(host, new Map(), "s-bash")).toEqual({ ok: true });
		expect(performance.now() - startedAt).toBeLessThan(isWin ? 1_500 : 250);
		const assertDead = () => {
			for (const pid of pids) expect(isPidAlive(pid)).toBe(false);
		};
		if (isWin) await vi.waitFor(assertDead, { interval: 10 });
		else assertDead();
	} finally {
		ac.abort();
		await runPromise?.catch(noop);
		for (const pid of pids) killSilent(pid);
		removeDirQuietly(dir);
	}
});

it("case 2: force-kills stubborn MCP stdio server ignoring notifications/cancelled & aborts lazy cold start in <300ms", async () => {
	const dir = mkdtempSync(join(tmpdir(), "real-abort-mcp-"));
	const serverScript = join(dir, "stubborn-mcp.mjs");
	const pidFile = join(dir, "mcp.pid");
	writeStubbornMcpServer(serverScript, pidFile);
	const pool = new HostMcpTransportPool({
		idleTtlMs: 60_000,
		baseFactory: (entry) => {
			const cfg = entry.config as { command?: string; args?: string[] };
			return new StdioTransport({ command: cfg.command ?? process.execPath, args: cfg.args ?? [], cwd: dir });
		},
	});
	const scopeId = "scope-stubborn-mcp";
	pool.bindSessionScope("s-mcp", scopeId);
	const entry: McpServerEntry = {
		name: "stubborn",
		scope: "global",
		source: "/tmp/mcp.json",
		config: { command: process.execPath, args: [serverScript], exposure: "deferred" },
	};
	let serverPid: number | undefined;
	try {
		const client = new McpClient({ name: "test", version: "1.0.0" });
		await client.connect(pool.factoryForScope(scopeId)(entry, dir, undefined));
		const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
		serverPid = pid;
		expect(isPidAlive(pid)).toBe(true);
		const callOutcome = client.callTool("hang_forever", {}).then(
			() => null,
			(err: unknown) => err,
		);
		await new Promise((r) => setTimeout(r, 30));
		const startedAt = performance.now();
		const result = await pool.abortScopeInFlight("s-mcp", 150);
		expect(await callOutcome).toBeInstanceOf(Error);
		expect(performance.now() - startedAt).toBeLessThan(300);
		expect(result.cancelled).toBeGreaterThanOrEqual(1);
		expect(result.killed).toBe(1);
		expect(pool.activeCount("s-mcp")).toBe(0);
		await vi.waitFor(() => expect(isPidAlive(pid)).toBe(false), { interval: 10 });
		const cold = await runColdStartAbortProbe(dir, entry);
		expect(cold.elapsedMs).toBeLessThan(200);
		expect(cold.res).toMatchObject({ block: true });
	} finally {
		await pool.disposeAll();
		if (serverPid) for (const p of isWin ? [serverPid] : [-serverPid, serverPid]) killSilent(p);
		removeDirQuietly(dir);
	}
});

function setupCascadeFixture() {
	const registry = new SessionRegistry();
	const approvals = new ApprovalService();
	const bridge = setupBridge(approvals);
	const parentGate = approvals.createGate();
	parentGate.bindSession("s-parent");
	approvals.register("s-parent", parentGate);
	const parentAsk = new AskGate(() => true, bridge.notifyAskResolved);
	parentAsk.bindSession("s-parent");
	const addReg = (sessionId: string, extra?: Record<string, unknown>) =>
		registry.add({ session: { sessionId } as never, cwd: "/tmp", unsubscribe: noop, ...extra });
	addReg("s-parent", { questionGate: parentAsk });
	addReg("s-child", { sessionKind: "subagent", parentSessionId: "s-parent", runId: "r-c" });
	addReg("s-grandchild", { sessionKind: "subagent", parentSessionId: "s-child", runId: "r-g" });
	const abortedOrder: string[] = [];
	const host = makeControlHost({
		registry,
		approvals,
		abortSession: async (s) => void abortedOrder.push(s.sessionId),
	});
	return { approvals, bridge, parentGate, parentAsk, abortedOrder, host };
}

it("case 3: cancels pending PermissionGate + AskGate, cascades child & grandchild bots, emits 0 dirty frames in <100ms", async () => {
	const { approvals, bridge, parentGate, parentAsk, abortedOrder, host } = setupCascadeFixture();
	try {
		bridge.emit("s-parent", { type: "agent_start" });
		const pendingPerm = parentGate.confirm("bash: rm -rf /tmp/x", "confirm", { kind: "command" });
		const q1 = {
			id: "q1",
			label: "Choice",
			prompt: "Choose",
			type: "single" as const,
			required: true,
			options: [{ label: "Yes", value: "y" }],
		};
		const pendingAsk = parentAsk.ask({ toolCallId: "ask-tc-1", title: "Continue?", questions: [q1] });
		const startedAt = performance.now();
		expect(await abortRegisteredSession(host, new Map(), "s-parent")).toEqual({ ok: true });
		expect(performance.now() - startedAt).toBeLessThan(100);
		expect(await pendingPerm).toBe(false);
		expect(await pendingAsk).toEqual({ kind: "cancel" });
		expect(abortedOrder).toEqual(expect.arrayContaining(["s-parent", "s-child", "s-grandchild"]));
		expect(bridge.emitted.some((e) => e.type === "permission_resolved" && e.decision === "deny")).toBe(true);
		expect(bridge.emitted.some((e) => e.type === "ask_resolved" && e.sessionId === "s-parent")).toBe(true);
		const isAborted = (e: DroneEvent) =>
			e.type === "stream_delta" &&
			e.sessionId === "s-parent" &&
			e.done &&
			(e as { aborted?: boolean }).aborted;
		expect(bridge.emitted.some(isAborted)).toBe(true);
		const countAfterAbort = bridge.emitted.length;
		bridge.emit("s-parent", textDelta("stale"));
		bridge.emit("s-parent", modelWaitWaiting());
		const staleTool = { type: "tool_execution_start", toolCallId: "stale-tc", toolName: "bash", args: {} };
		bridge.emit("s-parent", staleTool as never);
		expect(bridge.emitted.length).toBe(countAfterAbort);
	} finally {
		bridge.detach();
		approvals.dispose();
		parentAsk.dispose();
	}
});

it("case 4: events-bridge-abort-gate suppresses old turn heartbeats & deltas until next agent_start, and waitForIdle is bounded", async () => {
	const bridge = setupBridge();
	const registry = new SessionRegistry();
	registry.add({ session: { sessionId: "s-bound" } as never, cwd: "/tmp", unsubscribe: noop });
	const host = makeControlHost({ registry, abortSession: () => new Promise<void>(noop) });
	try {
		bridge.emit("s-bound", { type: "agent_start" });
		bridge.emit("s-bound", textDelta("turn-1"));
		const start = performance.now();
		const res = await abortRegisteredSession(host, new Map(), "s-bound", { waitForIdleTimeoutMs: 60 });
		expect(res).toEqual({ ok: true, forced: true });
		expect(performance.now() - start).toBeLessThan(200);
		expect(bridge.abortGate.isAborting("s-bound")).toBe(true);
		expect(bridge.abortGate.abortedEpoch("s-bound")).toBe(1);
		const beforeDirty = bridge.emitted.length;
		bridge.emit("s-bound", textDelta("dirty"));
		bridge.emit("s-bound", modelWaitWaiting());
		bridge.emit("s-bound", { type: "agent_end", messages: [] } as never);
		expect(bridge.emitted.length).toBe(beforeDirty);
		bridge.emit("s-bound", { type: "agent_start" });
		expect(bridge.abortGate.isAborting("s-bound")).toBe(false);
		bridge.emit("s-bound", textDelta("turn-2-fresh"));
		expect(bridge.emitted.some((e) => e.type === "stream_delta" && e.delta === "turn-2-fresh")).toBe(true);
	} finally {
		bridge.detach();
	}
});
