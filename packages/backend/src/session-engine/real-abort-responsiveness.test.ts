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

const noop = () => undefined;
const textDelta = (delta: string): SessionEvent =>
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
const killSilent = (pid: number) => {
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		/* already exited */
	}
};
const isPidAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

function makeControlHost(opts: {
	registry: SessionRegistry;
	approvals?: ApprovalService;
	abortSession: (session: { sessionId: string }) => Promise<void>;
}): SessionControlHost {
	return {
		sessionEngine: {
			abort: (s: unknown) => opts.abortSession(s as { sessionId: string }),
		} as unknown as SessionControlHost["sessionEngine"],
		recovery: {} as SessionControlHost["recovery"],
		modelWait: { cleanup: vi.fn() } as unknown as SessionControlHost["modelWait"],
		eventRates: {} as SessionControlHost["eventRates"],
		registry: opts.registry,
		approvals: opts.approvals,
		getModelRuntime: async () => {
			throw new Error("unused");
		},
		requireSession: (id) => {
			const entry = opts.registry.get(id);
			if (!entry) throw new Error(`missing ${id}`);
			return entry;
		},
		emitEvent: noop,
		log: { info: noop },
	};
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
		on: (ev: string, fn: (ev: unknown, ctx: ExtensionContext) => unknown) => {
			handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
		},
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
	createLazyMcpExtension({ transportPool: coldPool, loadConfig: () => ({ servers: [entry], errors: [] }) })(
		pi,
	);
	const ac = new AbortController();
	const ctx = {
		cwd: dir,
		mode: "rpc",
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "s-cold" },
		get signal() {
			return ac.signal;
		},
		ui: { notify: noop, setStatus: noop },
	} as unknown as ExtensionContext;
	try {
		for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
		const startAt = performance.now();
		setTimeout(() => ac.abort(new Error("user stopped")), 25);
		for (const h of handlers.get("tool_call") ?? []) {
			const r = (await h({ toolName: "mcp__stubborn__hang_forever", input: {} }, ctx)) as
				| { block?: boolean }
				| undefined;
			if (r?.block) return { elapsedMs: performance.now() - startAt, res: r };
		}
		return { elapsedMs: performance.now() - startAt, res: undefined };
	} finally {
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
				return () => {
					onSessionEv = undefined;
				};
			},
			onAskRequest: () => noop,
			onAskResolved: (fn: (r: { sessionId: string; requestId: string }) => void) => {
				onAskRes = fn;
				return () => {
					onAskRes = undefined;
				};
			},
		},
	} as unknown as Partial<BackendServices>;
	const abortGate = new EventsBridgeAbortGate();
	const detach = bridgeBackendEvents(
		backend,
		(ev) => emitted.push(ev),
		new Map(),
		undefined,
		undefined,
		abortGate,
	);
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
	const pidFile = join(dir, "pids.txt");
	const bash = createBashTool(dir);
	const ac = new AbortController();
	const registry = new SessionRegistry();
	let pids: number[] = [];
	try {
		const cmd = `echo $$ > "${pidFile}"; sleep 30 & echo $! >> "${pidFile}"; sleep 30 & echo $! >> "${pidFile}"; wait`;
		const runPromise = bash.execute("tc-sleep", { command: cmd }, ac.signal);
		await vi.waitFor(
			() => {
				pids = readFileSync(pidFile, "utf8")
					.trim()
					.split(/\r?\n/u)
					.map((l) => Number.parseInt(l.trim(), 10))
					.filter((n) => Number.isFinite(n) && n > 0);
				expect(pids.length).toBe(3);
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
				await runPromise.catch(noop);
			},
		});
		const startedAt = performance.now();
		expect(await abortRegisteredSession(host, new Map(), "s-bash")).toEqual({ ok: true });
		expect(performance.now() - startedAt).toBeLessThan(250);
		for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
	} finally {
		ac.abort();
		for (const pid of pids) killSilent(pid);
		rmSync(dir, { recursive: true, force: true });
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
		if (serverPid) killSilent(-serverPid);
		rmSync(dir, { recursive: true, force: true });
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
	registry.add({
		session: { sessionId: "s-parent" } as never,
		cwd: "/tmp",
		questionGate: parentAsk,
		unsubscribe: noop,
	});
	for (const [sessionId, parentSessionId, runId] of [
		["s-child", "s-parent", "r-c"],
		["s-grandchild", "s-child", "r-g"],
	] as const) {
		registry.add({
			session: { sessionId } as never,
			cwd: "/tmp",
			sessionKind: "subagent",
			parentSessionId,
			runId,
			unsubscribe: noop,
		});
	}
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
		const pendingAsk = parentAsk.ask({
			toolCallId: "ask-tc-1",
			title: "Continue?",
			questions: [
				{
					id: "q1",
					label: "Choice",
					prompt: "Choose",
					type: "single",
					required: true,
					options: [{ label: "Yes", value: "y" }],
				},
			],
		});
		const startedAt = performance.now();
		expect(await abortRegisteredSession(host, new Map(), "s-parent")).toEqual({ ok: true });
		expect(performance.now() - startedAt).toBeLessThan(100);
		expect(await pendingPerm).toBe(false);
		expect(await pendingAsk).toEqual({ kind: "cancel" });
		expect(abortedOrder).toEqual(expect.arrayContaining(["s-parent", "s-child", "s-grandchild"]));
		expect(bridge.emitted.some((e) => e.type === "permission_resolved" && e.decision === "deny")).toBe(true);
		expect(bridge.emitted.some((e) => e.type === "ask_resolved" && e.sessionId === "s-parent")).toBe(true);
		expect(
			bridge.emitted.some(
				(e) =>
					e.type === "stream_delta" &&
					e.sessionId === "s-parent" &&
					e.done === true &&
					(e as { aborted?: boolean }).aborted === true,
			),
		).toBe(true);
		const countAfterAbort = bridge.emitted.length;
		bridge.emit("s-parent", textDelta("stale"));
		bridge.emit("s-parent", modelWaitWaiting());
		bridge.emit("s-parent", {
			type: "tool_execution_start",
			toolCallId: "stale-tc",
			toolName: "bash",
			args: {},
		} as never);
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
		expect(await abortRegisteredSession(host, new Map(), "s-bound", { waitForIdleTimeoutMs: 60 })).toEqual({
			ok: true,
			forced: true,
		});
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
