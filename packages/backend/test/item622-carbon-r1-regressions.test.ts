import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import {
	annotatePngOverview,
	validatePngContainer,
} from "../src/nsh-host/handlers/artifact-comment-image-annotate";
import {
	buildCommentVisualContext,
	computeCropRect,
	readSupportedRasterDimensions,
} from "../src/nsh-host/handlers/artifact-comment-image-crop";
import { createNshRouter } from "../src/nsh-host/router";
import type { NshHostContext } from "../src/nsh-host/types";

const tempDirs: string[] = [];
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i += 1) c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer, badCrc = false): Buffer {
	const t = Buffer.from(type, "ascii");
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const cb = Buffer.alloc(4);
	cb.writeUInt32BE(badCrc ? 0xdeadbeef : crc32(Buffer.concat([t, data])), 0);
	return Buffer.concat([len, t, data, cb]);
}

function makeQuadrantPng(size: number): Buffer {
	const half = size / 2;
	const stride = size * 3;
	const raw = Buffer.alloc(size * (stride + 1));
	for (let y = 0; y < size; y += 1) {
		const row = y * (stride + 1);
		raw[row] = 0;
		for (let x = 0; x < size; x += 1) {
			const off = row + 1 + x * 3;
			if (x < half && y < half) {
				raw[off] = 255;
			} else if (x >= half && y < half) {
				raw[off + 1] = 255;
			} else if (x < half && y >= half) {
				raw[off + 2] = 255;
			} else {
				raw[off] = 255;
				raw[off + 1] = 255;
			}
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	return Buffer.concat([
		PNG_SIG,
		makeChunk("IHDR", ihdr),
		makeChunk("IDAT", deflateSync(raw)),
		makeChunk("IEND", Buffer.alloc(0)),
	]);
}

async function makeTempEnv() {
	const root = await mkdtemp(join(tmpdir(), "drone-i622-r1-"));
	tempDirs.push(root);
	const workspace = join(root, "project");
	const agentDir = join(root, "agent");
	await Promise.all([workspace, agentDir].map((d) => mkdir(d, { recursive: true })));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: workspace,
		workspaceRoots: new Set([workspace]),
		emitEvent: () => undefined,
	};
	return { workspace, ctx };
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

it("Carbon R1 F1: blocks <=960px truncated PNG, decompression bomb, and chunk flood from leaking to sessions.send", async () => {
	const { workspace, ctx } = await makeTempEnv();
	const trunc24 = Buffer.from("89504e470d0a1a0affffffff494844520000001000000010", "hex");
	const ih10 = Buffer.alloc(13);
	ih10.writeUInt32BE(10, 0);
	ih10.writeUInt32BE(10, 4);
	ih10[8] = 8;
	ih10[9] = 2;
	const bomb = Buffer.concat([
		PNG_SIG,
		makeChunk("IHDR", ih10),
		makeChunk("IDAT", deflateSync(Buffer.alloc(2 * 1024 * 1024))),
		makeChunk("IEND", Buffer.alloc(0)),
	]);
	const floodChunks = Array.from({ length: 4_100 }, () => makeChunk("tEXt", Buffer.alloc(0)));
	const flood = Buffer.concat([
		PNG_SIG,
		makeChunk("IHDR", ih10),
		...floodChunks,
		makeChunk("IDAT", deflateSync(Buffer.alloc(310))),
		makeChunk("IEND", Buffer.alloc(0)),
	]);
	await Promise.all([
		writeFile(join(workspace, "trunc24.png"), trunc24),
		writeFile(join(workspace, "bomb.png"), bomb),
		writeFile(join(workspace, "flood.png"), flood),
	]);

	const vis = await buildCommentVisualContext(ctx, workspace, [
		{ id: "c1", relativePath: "trunc24.png", anchor: { kind: "image_pin", x: 0.5, y: 0.5 }, body: "x" },
		{ id: "c2", relativePath: "bomb.png", anchor: { kind: "image_pin", x: 0.5, y: 0.5 }, body: "x" },
		{ id: "c3", relativePath: "flood.png", anchor: { kind: "image_pin", x: 0.5, y: 0.5 }, body: "x" },
	]);
	expect(vis.images).toEqual([]);

	const promptMock = vi.fn().mockResolvedValue({ kind: "agent", assistantMessageId: "a-r1" });
	const meta = { sessionId: "s-r1", cwd: workspace, name: "T", createdAt: 1, active: true, readOnly: false };
	const router = createNshRouter({
		...ctx,
		backend: {
			sessions: {
				listAllSessions: vi.fn().mockResolvedValue([meta]),
				listActiveSessionRuntime: vi.fn().mockReturnValue([{ sessionId: "s-r1", streaming: false }]),
				listArchivedSessionIds: vi.fn().mockResolvedValue([]),
				prompt: promptMock,
				appendCustomEntry: vi.fn(),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
	});
	await router.invoke("sessions.send", [
		"s-r1",
		"check",
		undefined,
		{
			commentRefs: [
				{ id: "c1", relativePath: "trunc24.png", anchor: { kind: "image_pin", x: 0.5, y: 0.5 }, body: "x" },
			],
		},
	]);
	expect(promptMock.mock.calls[0]?.[2]).toBeUndefined();
});

it("Carbon R1 F2: PNG decoder rejects corrupted chunk CRC, missing IEND, and non-zero IEND", () => {
	const ih4 = Buffer.alloc(13);
	ih4.writeUInt32BE(4, 0);
	ih4.writeUInt32BE(4, 4);
	ih4[8] = 8;
	ih4[9] = 2;
	const idat = deflateSync(Buffer.alloc(4 * (4 * 3 + 1)));
	const badCrc = Buffer.concat([
		PNG_SIG,
		makeChunk("IHDR", ih4, true),
		makeChunk("IDAT", idat),
		makeChunk("IEND", Buffer.alloc(0)),
	]);
	const missingIend = Buffer.concat([PNG_SIG, makeChunk("IHDR", ih4), makeChunk("IDAT", idat)]);
	const nonZeroIend = Buffer.concat([
		PNG_SIG,
		makeChunk("IHDR", ih4),
		makeChunk("IDAT", idat),
		makeChunk("IEND", Buffer.from([1])),
	]);
	const marker = [{ index: 1, kind: "image_pin" as const, x: 0.5, y: 0.5 }];

	for (const bad of [badCrc, missingIend, nonZeroIend]) {
		expect(validatePngContainer(bad)).toBe(false);
		expect(annotatePngOverview(bad, marker)).toBeNull();
	}
});

function decodePngPixels(buf: Buffer): { width: number; height: number; bpp: number; raw: Uint8Array } {
	const width = buf.readUInt32BE(16);
	const height = buf.readUInt32BE(20);
	const bpp = buf[25] === 6 ? 4 : 3;
	const idats: Buffer[] = [];
	for (let off = 8; off + 12 <= buf.length; ) {
		const len = buf.readUInt32BE(off);
		if (buf.subarray(off + 4, off + 8).toString("ascii") === "IDAT")
			idats.push(buf.subarray(off + 8, off + 8 + len));
		off += 12 + len;
	}
	const stride = width * bpp;
	const inf = inflateSync(Buffer.concat(idats));
	const raw = new Uint8Array(height * stride);
	for (let y = 0; y < height; y += 1) {
		const f = inf[y * (stride + 1)] ?? 0;
		for (let x = 0; x < stride; x += 1) {
			const v = inf[y * (stride + 1) + 1 + x] ?? 0;
			const a = x >= bpp ? (raw[y * stride + x - bpp] ?? 0) : 0;
			const b = y > 0 ? (raw[(y - 1) * stride + x] ?? 0) : 0;
			raw[y * stride + x] = (f === 1 ? v + a : f === 2 ? v + b : f === 3 ? v + ((a + b) >>> 1) : v) & 0xff;
		}
	}
	return { width, height, bpp, raw };
}

it("Carbon R1/R2 F3: macOS sips crops all 4 corners accurately (top-left, top-right, bottom-left, bottom-right)", async () => {
	if (process.platform !== "darwin") return;
	const { workspace, ctx } = await makeTempEnv();
	await writeFile(join(workspace, "quad.png"), makeQuadrantPng(400));
	const corners: Array<{ id: string; x: number; y: number; rgb: readonly [number, number, number] }> = [
		{ id: "tl", x: 0, y: 0, rgb: [255, 0, 0] },
		{ id: "tr", x: 0.75, y: 0, rgb: [0, 255, 0] },
		{ id: "bl", x: 0, y: 0.75, rgb: [0, 0, 255] },
		{ id: "br", x: 0.75, y: 0.75, rgb: [255, 255, 0] },
	];
	const vis = await buildCommentVisualContext(
		ctx,
		workspace,
		corners.map((c) => ({
			id: c.id,
			relativePath: "quad.png",
			anchor: { kind: "image_region", x: c.x, y: c.y, width: 0.25, height: 0.25 },
			body: c.id,
		})),
	);
	expect(vis.images.length).toBe(5); // 1 overview + 4 corner crops
	for (let idx = 0; idx < corners.length; idx += 1) {
		const c = corners[idx];
		const cropBuf = Buffer.from(vis.images[idx + 1]?.data ?? "", "base64");
		const { width, height, bpp, raw } = decodePngPixels(cropBuf);
		expect({ id: c?.id, width, height }).toEqual({ id: c?.id, width: 104, height: 104 });
		let matched = 0;
		for (let i = 0; i < raw.length; i += bpp) {
			if (raw[i] === c?.rgb[0] && raw[i + 1] === c?.rgb[1] && raw[i + 2] === c?.rgb[2]) matched += 1;
		}
		expect(matched).toBe(104 * 104);
	}
});

it("Carbon R1 F4: computeCropRect rejects NaN/out-of-range and JPEG/PNG dimension parsers fail closed", () => {
	expect(computeCropRect({ kind: "image_pin", x: Number.NaN, y: 0.5 }, 1000, 1000)).toBeNull();
	expect(computeCropRect({ kind: "image_pin", x: 0.5, y: 0.5 }, Number.NaN, 1000)).toBeNull();
	expect(
		computeCropRect({ kind: "image_region", x: 0.1, y: 0.1, width: Number.NaN, height: 0.2 }, 1000, 1000),
	).toBeNull();
	expect(
		computeCropRect({ kind: "image_region", x: -0.1, y: 0.1, width: 0.2, height: 0.2 }, 1000, 1000),
	).toBeNull();

	const shortSofThenValid = Buffer.from("ffd8ffc000040000ffc000070800200030", "hex");
	const missingNfSof = Buffer.from("ffd8ffc000070800200030", "hex");
	const badPngIhdrLen = Buffer.from(
		"89504e470d0a1a0a0000000e494844520000001000000010080200000000000000",
		"hex",
	);
	expect(readSupportedRasterDimensions(shortSofThenValid, "image/jpeg")).toBeUndefined();
	expect(readSupportedRasterDimensions(missingNfSof, "image/jpeg")).toBeUndefined();
	expect(readSupportedRasterDimensions(badPngIhdrLen, "image/png")).toBeUndefined();
});
