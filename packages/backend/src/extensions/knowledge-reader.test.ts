import { describe, expect, it, vi } from "vitest";
import type { BundledExtensionPackage } from "./bundled";
import { KnowledgeReader } from "./knowledge-reader";

const PKG: BundledExtensionPackage = {
	name: "@gyoungwe/pi-knowledge",
	key: "pi-knowledge",
	version: "1.0.0",
	root: "/pkg",
	entries: ["/pkg/dist/index.mjs", "/pkg/dist/index.readonly.mjs"],
	skills: [],
};

function reader(answer: (payload: Record<string, unknown>) => unknown, bundled = [PKG]) {
	const request = vi.fn(async (_topic: string, payload: Readonly<Record<string, unknown>>) =>
		answer(payload),
	);
	const dispose = vi.fn(async () => undefined);
	const open = vi.fn(async () => ({ request, dispose }));
	const instance = new KnowledgeReader({ agentDir: () => "/agent", bundled: () => bundled, open });
	return { instance, open, request, dispose };
}

describe("KnowledgeReader", () => {
	it("loads only pi-knowledge's read-only entry, once, and returns the extension's result", async () => {
		const { instance, open, request } = reader((p) => ({ v: 1, query: p.query, result: { state: "bound" } }));
		expect(await instance.query("overview", undefined, "/work/p")).toEqual({ state: "bound" });
		await instance.query("graph", { revision: 3 });
		expect(open).toHaveBeenCalledTimes(1);
		expect(open).toHaveBeenCalledWith({
			agentDir: "/agent",
			cwd: "/agent",
			extensionPaths: ["/pkg/dist/index.readonly.mjs"],
		});
		expect(request.mock.calls[0]).toEqual([
			"pi-knowledge:read",
			{ v: 1, query: "overview", input: {}, cwd: "/work/p" },
		]);
		expect(request.mock.calls[1]?.[1]).toEqual({ v: 1, query: "graph", input: { revision: 3 } });
	});

	it("rejects relative project paths before reaching the extension", async () => {
		const { instance, open } = reader(() => ({ v: 1, result: null }));
		await expect(instance.query("overview", {}, "work")).rejects.toThrow(/absolute/);
		expect(open).not.toHaveBeenCalled();
	});

	it("fails closed when pi-knowledge is not bundled or answers another version", async () => {
		await expect(reader(() => null, []).instance.query("overview", {})).rejects.toThrow(/not installed/);
		await expect(reader(() => ({ v: 2, result: {} })).instance.query("overview", {})).rejects.toThrow(
			/unexpected answer/,
		);
	});

	it("disposes the hidden host", async () => {
		const { instance, dispose } = reader(() => ({ v: 1, result: {} }));
		await instance.query("binding", {});
		await instance.dispose();
		expect(dispose).toHaveBeenCalledTimes(1);
	});
});
