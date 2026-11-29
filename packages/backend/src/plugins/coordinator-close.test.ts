import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PluginRuntimeFactory } from "@gyoungwe/plugin-api/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginRuntimeBridge, type PluginRuntimeSource } from "./coordinator";
import type { PluginRuntimeBridgeOptions } from "./coordinator-options";
import { createProcessPluginRuntime } from "./process-runtime";

const owner = { id: 1, isDestroyed: () => false };
const source: PluginRuntimeSource = {
	pluginId: "example",
	packageRoot: "/packages/example",
	entrypoint: "/packages/example/runtime.mjs",
};

function options(
	source: PluginRuntimeBridgeOptions["source"],
	factory: PluginRuntimeBridgeOptions["factory"],
): PluginRuntimeBridgeOptions {
	return {
		source,
		factory,
		enabled: () => true,
		approve: async () => true,
		getSessionContext: () => undefined,
	};
}

function setup() {
	const dispose = vi.fn(async () => undefined);
	const factory = vi.fn<PluginRuntimeFactory>(async () => ({ operations: {}, dispose }));
	return {
		dispose,
		factory,
		bridge: new PluginRuntimeBridge(
			options(
				() => source,
				() => factory,
			),
		),
	};
}

describe("plugin runtime host close after a disposal failure", () => {
	it("lets a later close finish while it still reports the earlier disposal failure", async () => {
		const { bridge, dispose, factory } = setup();
		dispose.mockRejectedValueOnce(new Error("plugin dispose threw"));
		await bridge.bind("example", owner);
		await expect(bridge.revoke("example")).rejects.toThrow("Plugin runtime disposal failed");
		// The protection stays: this run refuses the same plugin without starting another worker.
		await expect(bridge.bind("example", owner)).rejects.toThrow("Plugin runtime disposal failed");
		expect(factory).toHaveBeenCalledOnce();
		const reported = await bridge.close();
		expect(reported).toEqual([{ plugin: "example", error: expect.any(AggregateError) }]);
		expect(reported?.[0]?.error).toMatchObject({ errors: [{ message: "plugin dispose threw" }] });
		await expect(bridge.bind("example", owner)).rejects.toThrow("unavailable");
		expect(factory).toHaveBeenCalledOnce();
	});

	it("returns a disposal failure first seen during close instead of rejecting", async () => {
		const { bridge, dispose } = setup();
		await bridge.bind("example", owner);
		dispose.mockRejectedValueOnce(new Error("cannot confirm cleanup"));
		const reported = await bridge.close();
		expect(reported).toEqual([{ plugin: "example", error: expect.any(AggregateError) }]);
		expect(reported?.[0]?.error).toMatchObject({ errors: [{ message: "cannot confirm cleanup" }] });
		expect(dispose).toHaveBeenCalledOnce();
	});

	it("still rejects close for a failure that is not a plugin disposal failure", async () => {
		const { bridge } = setup();
		let fail!: (error: Error) => void;
		const changing = bridge.withTransition(
			() =>
				new Promise<void>((_resolve, reject) => {
					fail = reject;
				}),
		);
		await vi.waitFor(() => expect(fail).toBeTypeOf("function"));
		const closing = bridge.close();
		fail(new Error("settings write failed"));
		await expect(changing).rejects.toThrow("settings write failed");
		await expect(closing).rejects.toThrow("Plugin runtime shutdown failed");
	});

	it("does not carry the protection into a new host process", async () => {
		const first = setup();
		first.dispose.mockRejectedValueOnce(new Error("plugin dispose threw"));
		await first.bridge.bind("example", owner);
		await expect(first.bridge.revoke("example")).rejects.toThrow("Plugin runtime disposal failed");
		await first.bridge.close();
		const next = setup();
		await expect(next.bridge.bind("example", owner)).resolves.toBeTypeOf("string");
		expect(next.factory).toHaveBeenCalledOnce();
		await expect(next.bridge.close()).resolves.toBeUndefined();
	});
});

const runtimeDirectory = resolve(
	import.meta.dirname,
	"../../../desktop/plugin-runtime",
	`${process.platform}-${process.arch}`,
);
const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function processSource(pluginId: string, dispose: string): Promise<PluginRuntimeSource> {
	const packageRoot = await mkdtemp(join(tmpdir(), "drone-close-worker-"));
	roots.push(packageRoot);
	const entrypoint = join(packageRoot, "runtime.mjs");
	await writeFile(
		entrypoint,
		`export default async()=>({operations:{pid:{inputSchema:{type:"null"},resultSchema:{type:"number"},effect:"read",execute:async()=>process.pid}},dispose:${dispose}});`,
	);
	return { pluginId, packageRoot, entrypoint };
}

const hasRuntime = existsSync(join(runtimeDirectory, "runtime.json"));

describe.skipIf(!hasRuntime)("actual worker processes at close", () => {
	it("one close finishes only after a live worker that hangs in dispose is force-killed", async () => {
		const sources = new Map([
			["thrower", await processSource("thrower", 'async()=>{throw new Error("dispose threw")}')],
			["hanger", await processSource("hanger", "()=>new Promise(()=>{})")],
		]);
		const bridge = new PluginRuntimeBridge(
			options(
				(name) => sources.get(name),
				(item) => createProcessPluginRuntime({ ...item, runtimeDirectory }),
			),
		);
		const selection = bridge.selectSession(owner, null);
		const pid = async (name: string) => {
			const token = await bridge.bind(name, owner);
			return Number(await bridge.invoke(owner, String(token), "pid", null, selection));
		};
		const thrower = await pid("thrower");
		const hanger = await pid("hanger");
		await expect(bridge.revoke("thrower")).rejects.toThrow("Plugin runtime disposal failed");
		expect(() => process.kill(thrower, 0)).toThrow();
		expect(() => process.kill(hanger, 0)).not.toThrow();
		let settled = false;
		const closing = bridge.close().finally(() => {
			settled = true;
		});
		await new Promise((done) => setTimeout(done, 200));
		expect(settled).toBe(false);
		expect(() => process.kill(hanger, 0)).not.toThrow();
		// One close: the hang is killed after the 500 ms budget, then close reports both plugins.
		const reported = await closing;
		expect(() => process.kill(hanger, 0)).toThrow();
		expect(reported?.map(({ plugin }) => plugin).sort()).toEqual(["hanger", "thrower"]);
	});
});
