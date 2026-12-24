import type { JsonRpcMessage } from "@earendil-works/pi-mcp";
import { expect, it, vi } from "vitest";
import { HostMcpTransportPool } from "./mcp-transport-pool";
import type { McpServerEntry } from "./sdk";

function makeDeferredEntry(name: string): McpServerEntry {
	return {
		name,
		scope: "global",
		source: "/tmp/mcp.json",
		config: { command: "npx", args: [], exposure: "deferred" },
	};
}

it("normalizes integer/string JSON-RPC ids, tracks batch arrays, handles inbound cancel & start failure (F3)", async () => {
	let emitMsg!: (msg: JsonRpcMessage) => void;
	let closedA = false;
	const poolA = new HostMcpTransportPool({
		idleTtlMs: 30,
		baseFactory: () => ({
			start: async () => undefined,
			send: async () => undefined,
			close: async () => {
				closedA = true;
			},
			onMessage(fn) {
				emitMsg = fn;
				return () => undefined;
			},
			onError: () => () => undefined,
			onClose: () => () => undefined,
		}),
	});
	const tA = poolA.factoryForScope("f3-a")(makeDeferredEntry("srv-a"), "/tmp", undefined);
	await tA.start();
	await tA.send({ jsonrpc: "2.0", id: 1, method: "tools/call" });
	emitMsg({ jsonrpc: "2.0", id: "1", result: {} } as JsonRpcMessage);
	await vi.waitFor(() => expect(closedA).toBe(true));
	expect(poolA.activeCount("f3-a")).toBe(0);

	let emitBatch!: (msg: JsonRpcMessage) => void;
	let closedB = false;
	const poolB = new HostMcpTransportPool({
		idleTtlMs: 30,
		baseFactory: () => ({
			start: async () => undefined,
			send: async () => undefined,
			close: async () => {
				closedB = true;
			},
			onMessage(fn) {
				emitBatch = fn;
				return () => undefined;
			},
			onError: () => () => undefined,
			onClose: () => () => undefined,
		}),
	});
	const tB = poolB.factoryForScope("f3-b")(makeDeferredEntry("srv-b"), "/tmp", undefined);
	await tB.start();
	await tB.send([{ jsonrpc: "2.0", id: 0, method: "tools/call" }] as unknown as JsonRpcMessage);
	await new Promise((r) => setTimeout(r, 60));
	expect(closedB).toBe(false);
	emitBatch([{ jsonrpc: "2.0", id: "0", result: {} }] as unknown as JsonRpcMessage);
	await vi.waitFor(() => expect(closedB).toBe(true));

	const poolC = new HostMcpTransportPool({
		idleTtlMs: 30,
		baseFactory: () => ({
			start: async () => {
				throw new Error("spawn ENOENT");
			},
			send: async () => undefined,
			close: async () => undefined,
			onMessage: () => () => undefined,
			onError: () => () => undefined,
			onClose: () => () => undefined,
		}),
	});
	const tC = poolC.factoryForScope("f3-c")(makeDeferredEntry("srv-c"), "/tmp", undefined);
	await expect(tC.start()).rejects.toThrow("spawn ENOENT");
	expect(poolC.activeCount("f3-c")).toBe(0);
});
