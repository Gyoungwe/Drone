import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	detachString,
	forEachJsonlLine,
	forEachJsonlLineFromFdSync,
	MAX_JSONL_LINE_BYTES,
} from "./jsonl-stream";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("streams UTF-8 lines across tiny chunks, strips CRLF, and handles missing trailing newline", async () => {
	const dir = makeTempDir("drone-jsonl-utf8-");
	const file = resolve(dir, "sample.jsonl");
	const expected = [
		JSON.stringify({ id: 1, text: "生信分析🔬第一行" }),
		JSON.stringify({ id: 2, text: "第二行\tCRLF" }),
		JSON.stringify({ id: 3, text: "no-trailing-nl" }),
	];
	writeFileSync(file, `${expected[0]}\r\n${expected[1]}\n${expected[2]}`, "utf8");

	const asyncLines: string[] = [];
	const asyncStats = await forEachJsonlLine(
		file,
		(line) => {
			asyncLines.push(line);
		},
		{ chunkBytes: 7 },
	);
	expect(asyncLines).toEqual(expected);
	expect(asyncStats).toEqual({ linesRead: 3, skippedOversized: 0 });

	const syncLines: string[] = [];
	const fd = openSync(file, "r");
	try {
		const syncStats = forEachJsonlLineFromFdSync(fd, (line) => syncLines.push(line), { chunkBytes: 7 });
		expect(syncLines).toEqual(expected);
		expect(syncStats).toEqual({ linesRead: 3, skippedOversized: 0 });
	} finally {
		closeSync(fd);
	}
});

it("skips a >8 MiB poison line without OOM and continues reading subsequent records", async () => {
	const dir = makeTempDir("drone-jsonl-poison-");
	const file = resolve(dir, "poison.jsonl");
	const before = JSON.stringify({ type: "session", id: "s-poison" });
	const poisonPayload = "X".repeat(10 * 1024 * 1024);
	const poisonLine = `{"type":"message","message":{"role":"toolResult","content":[{"type":"text","text":"${poisonPayload}"}]}}`;
	const after = JSON.stringify({
		type: "model_change",
		provider: "antigravity",
		modelId: "gemini-4-neon-high",
	});
	expect(Buffer.byteLength(poisonLine, "utf8")).toBeGreaterThan(MAX_JSONL_LINE_BYTES);
	writeFileSync(file, `${before}\n${poisonLine}\n${after}\n`, "utf8");

	const asyncSeen: string[] = [];
	const droppedAsync: number[] = [];
	const asyncStats = await forEachJsonlLine(
		file,
		(line) => {
			asyncSeen.push(line);
		},
		{ onOversizedLine: (bytes) => droppedAsync.push(bytes) },
	);
	expect(asyncSeen).toEqual([before, after]);
	expect(asyncStats).toEqual({ linesRead: 2, skippedOversized: 1 });
	expect(droppedAsync).toEqual([Buffer.byteLength(poisonLine, "utf8")]);

	const syncSeen: string[] = [];
	const droppedSync: number[] = [];
	const fd = openSync(file, "r");
	try {
		const syncStats = forEachJsonlLineFromFdSync(fd, (line) => syncSeen.push(line), {
			onOversizedLine: (bytes) => droppedSync.push(bytes),
		});
		expect(syncSeen).toEqual([before, after]);
		expect(syncStats).toEqual({ linesRead: 2, skippedOversized: 1 });
		expect(droppedSync).toEqual([Buffer.byteLength(poisonLine, "utf8")]);
	} finally {
		closeSync(fd);
	}
});

it("detaches small strings cleanly", () => {
	const big = "A".repeat(1024 * 1024);
	const slice = big.slice(0, 16);
	expect(detachString(slice)).toBe("A".repeat(16));
	expect(detachString("")).toBe("");
});

it("falls back safely when chunkBytes or maxLineBytes is fractional (<1) or NaN", async () => {
	const dir = makeTempDir("drone-jsonl-frac-");
	const file = resolve(dir, "frac.jsonl");
	const lines = [JSON.stringify({ ok: 1 }), JSON.stringify({ ok: 2 })];
	writeFileSync(file, `${lines.join("\n")}\n`, "utf8");

	const asyncOut: string[] = [];
	const asyncStats = await forEachJsonlLine(
		file,
		(line) => {
			asyncOut.push(line);
		},
		{ chunkBytes: 0.5, maxLineBytes: 0.5 },
	);
	expect(asyncOut).toEqual(lines);
	expect(asyncStats).toEqual({ linesRead: 2, skippedOversized: 0 });

	const syncOut: string[] = [];
	const fd = openSync(file, "r");
	try {
		const syncStats = forEachJsonlLineFromFdSync(fd, (line) => syncOut.push(line), {
			chunkBytes: 0.5,
			maxLineBytes: Number.NaN,
		});
		expect(syncOut).toEqual(lines);
		expect(syncStats).toEqual({ linesRead: 2, skippedOversized: 0 });
	} finally {
		closeSync(fd);
	}
});
