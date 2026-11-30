import { EventEmitter } from "node:events";
import { watch } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Real macOS FSEvents can block FSWatcher.close() synchronously for seconds under load, so the native
// stream is replaced by a hint source the test drives; snapshots still scan the real filesystem.
const native = vi.hoisted(() => ({
	hint: (_name: string): void => undefined,
	closed: 0,
	pendingIo: new Set<Promise<unknown>>(),
}));
vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return {
		...fs,
		watch: vi.fn((root: string, _options: unknown, callback: (event: string, name: string) => void) => {
			if (!fs.existsSync(root)) throw Object.assign(new Error(`ENOENT: watch '${root}'`), { code: "ENOENT" });
			native.hint = (name) => callback("change", name);
			return Object.assign(new EventEmitter(), { close: () => native.closed++ });
		}),
	};
});
// Track snapshot IO so tests wait for the scans they triggered instead of sleeping.
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	const track =
		<A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
		(...args: A): Promise<R> => {
			const pending = fn(...args);
			native.pendingIo.add(pending);
			const forget = () => native.pendingIo.delete(pending);
			pending.then(forget, forget);
			return pending;
		};
	return { ...fs, readdir: track(fs.readdir), lstat: track(fs.lstat) };
});

import { ChannelWatcher, parseWatchFilename } from "../src/tools/channel-watch/watcher";

const roots: string[] = [];
const watchers: ChannelWatcher[] = [];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});

afterEach(async () => {
	for (const watcher of watchers.splice(0)) watcher.stop();
	vi.useRealTimers();
	await settleScans();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** Returns once no snapshot IO is in flight and every continuation it queued has run. */
async function settleScans(): Promise<void> {
	for (;;) {
		// setImmediate is real: it runs only after the microtask queue that may start the next IO has drained.
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (native.pendingIo.size === 0) return;
		await Promise.allSettled([...native.pendingIo]);
	}
}

async function startWatcher(options: { exists?: boolean; pollIntervalMs?: number } = {}) {
	const parent = await mkdtemp(join(tmpdir(), "cw-watcher-"));
	roots.push(parent);
	const root = join(parent, "channel");
	if (options.exists !== false) await mkdir(join(root, "t1"), { recursive: true });
	const events: string[] = [];
	const watcher = new ChannelWatcher({
		channelRoot: root,
		onEvent: (event) => events.push(event.relPath),
		debounceMs: 150,
		pollIntervalMs: options.pollIntervalMs ?? 60_000,
	});
	watchers.push(watcher);
	const mode = await watcher.start();
	const write = async (relPath: string, content: string, hint = true) => {
		await mkdir(join(root, relPath, ".."), { recursive: true });
		await writeFile(join(root, relPath), content);
		if (hint) native.hint(relPath);
		await settleScans();
	};
	return { root, events, watcher, mode, write };
}

describe("parseWatchFilename", () => {
	it("解析 topic + relPath；过滤噪音", () => {
		expect(parseWatchFilename("t1/IMPL-NOTES.md")).toEqual({
			topic: "t1",
			relPath: "t1/IMPL-NOTES.md",
		});
		expect(parseWatchFilename("t1/sub/dir/f.md")?.relPath).toBe("t1/sub/dir/f.md");
		expect(parseWatchFilename(null)).toBeNull();
		expect(parseWatchFilename("")).toBeNull();
		expect(parseWatchFilename(".DS_Store")).toBeNull(); // 隐藏 topic
		expect(parseWatchFilename("t1/.DS_Store")).toBeNull(); // 隐藏文件
		expect(parseWatchFilename("t1/.#tmp")).toBeNull();
	});
});

describe("ChannelWatcher（原生监听提示 + 快照对账）", () => {
	it("子树写入 → 防抖合并 → 单事件；.DS_Store 类噪音不触发", async () => {
		const { events, mode, write } = await startWatcher();
		expect(mode).toBe("watch");
		await write("t1/IMPL-NOTES.md", "v1\n");
		await vi.advanceTimersByTimeAsync(50);
		await write("t1/IMPL-NOTES.md", "v2-longer\n");
		await vi.advanceTimersByTimeAsync(50);
		await write("t1/IMPL-NOTES.md", "v3-longest\n");
		await write("t1/.DS_Store", "junk");
		await vi.advanceTimersByTimeAsync(149);
		expect(events).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(events).toEqual(["t1/IMPL-NOTES.md"]);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(events).toEqual(["t1/IMPL-NOTES.md"]);
	});

	it("两文件互不干扰防抖", async () => {
		const { events, write } = await startWatcher();
		await write("t1/A.md", "a");
		await vi.advanceTimersByTimeAsync(100);
		await write("t1/B.md", "b");
		await vi.advanceTimersByTimeAsync(50);
		expect(events).toEqual(["t1/A.md"]);
		await vi.advanceTimersByTimeAsync(100);
		expect(events).toEqual(["t1/A.md", "t1/B.md"]);
	});

	it("stop 后不再触发：待发防抖、在途扫描与迟到的原生提示都被丢弃", async () => {
		const { events, watcher, write } = await startWatcher({ pollIntervalMs: 120 });
		await write("t1/C.md", "pending debounce");
		const closedBefore = native.closed;
		watcher.stop();
		expect(native.closed).toBe(closedBefore + 1);
		await write("t1/D.md", "late native hint");
		await vi.advanceTimersByTimeAsync(1_000);
		await settleScans();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(events).toEqual([]);
	});

	it("stop 时在途的快照扫描完成后不投递", async () => {
		const { root, events, watcher } = await startWatcher();
		await writeFile(join(root, "t1/E.md"), "scan in flight");
		native.hint("t1/E.md");
		expect(native.pendingIo.size).toBeGreaterThan(0);
		watcher.stop();
		await settleScans();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(events).toEqual([]);
	});

	it("start 返回后立即写入、原生提示未到时，周期对账仍投递", async () => {
		const { events, write } = await startWatcher({ pollIntervalMs: 120 });
		await write("t1/F.md", "written before native stream attached", false);
		await vi.advanceTimersByTimeAsync(119);
		await settleScans();
		expect(events).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		await settleScans();
		await vi.advanceTimersByTimeAsync(150);
		expect(events).toEqual(["t1/F.md"]);
	});
});

describe("ChannelWatcher（降级轮询模式）", () => {
	it("root 缺失时降级轮询仍能发现后续变更", async () => {
		const { events, mode, write } = await startWatcher({ exists: false, pollIntervalMs: 120 });
		expect(mode).toBe("poll");
		await write("t3/F.md", "v1", false);
		await vi.advanceTimersByTimeAsync(120);
		await settleScans();
		await vi.advanceTimersByTimeAsync(150);
		expect(events).toEqual(["t3/F.md"]);
		// 内容变化（mtime/size）再触发
		await write("t3/F.md", "v2-longer", false);
		await vi.advanceTimersByTimeAsync(120);
		await settleScans();
		await vi.advanceTimersByTimeAsync(150);
		expect(events).toEqual(["t3/F.md", "t3/F.md"]);
	});

	it("原生监听报错后关闭它并转为轮询，后续变更仍被发现", async () => {
		const { events, watcher, write } = await startWatcher({ pollIntervalMs: 120 });
		const closedBefore = native.closed;
		vi.mocked(watch).mock.results.at(-1)?.value.emit("error", new Error("FSEvents dropped"));
		expect(watcher.mode).toBe("poll");
		expect(native.closed).toBe(closedBefore + 1);
		await write("t1/G.md", "after native error", false);
		await vi.advanceTimersByTimeAsync(120);
		await settleScans();
		await vi.advanceTimersByTimeAsync(150);
		expect(events).toEqual(["t1/G.md"]);
	});
});
