import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import {
	buildCommentVisualContext,
	readSupportedRasterDimensions,
} from "../src/nsh-host/handlers/artifact-comment-image-crop";
import { WIN32_IMAGE_SCRIPT } from "../src/nsh-host/handlers/artifact-comment-image-meta";
import { loadValidatedImageAttachments } from "../src/nsh-host/handlers/conversation-files";
import {
	exceedsImagePixelLimit,
	MAX_IMAGE_PIXELS,
	readJpegExifOrientation,
	resetJpegExifOrientation,
} from "../src/nsh-host/handlers/image-exif";
import {
	clearImageThumbnailCache,
	readWorkspaceImageThumbnail,
} from "../src/nsh-host/handlers/workspace-image-thumbnail";
import type { NshHostContext } from "../src/nsh-host/types";

const tempDirs: string[] = [];

afterEach(async () => {
	clearImageThumbnailCache();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

function buildExifApp1(orientation: number, endian: "II" | "MM"): Buffer {
	const le = endian === "II";
	const buf = Buffer.alloc(36);
	buf[0] = 0xff;
	buf[1] = 0xe1;
	buf.writeUInt16BE(34, 2);
	buf.write("Exif\0\0", 4, "ascii");
	buf.write(endian, 10, "ascii");
	const w16 = (v: number, o: number) => (le ? buf.writeUInt16LE(v, o) : buf.writeUInt16BE(v, o));
	const w32 = (v: number, o: number) => (le ? buf.writeUInt32LE(v, o) : buf.writeUInt32BE(v, o));
	w16(42, 12);
	w32(8, 14);
	w16(1, 18);
	w16(0x0112, 20);
	w16(3, 22);
	w32(1, 24);
	w16(orientation, 28);
	w32(0, 32);
	return buf;
}

function buildMinimalJpeg(width: number, height: number, app1?: Buffer): Buffer {
	const soi = Buffer.from([0xff, 0xd8]);
	const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
	sof0.writeUInt16BE(height, 5);
	sof0.writeUInt16BE(width, 7);
	const eoi = Buffer.from([0xff, 0xd9]);
	return app1 ? Buffer.concat([soi, app1, sof0, eoi]) : Buffer.concat([soi, sof0, eoi]);
}

function makePngHeaderOnly(width: number, height: number): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
		Buffer.from("IHDR", "ascii"),
		ihdr,
		Buffer.alloc(4),
	]);
}

function makeGridPng(
	width: number,
	height: number,
	colorAt: (col: number, row: number) => readonly [number, number, number],
): Buffer {
	const raw = Buffer.alloc(height * (width * 3 + 1));
	for (let y = 0; y < height; y += 1) {
		const gr = Math.min(2, Math.floor((y * 3) / height));
		for (let x = 0; x < width; x += 1) {
			const [r, g, b] = colorAt(Math.min(2, Math.floor((x * 3) / width)), gr);
			const off = y * (width * 3 + 1) + 1 + x * 3;
			raw[off] = r;
			raw[off + 1] = g;
			raw[off + 2] = b;
		}
	}
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crcTable[n] = c >>> 0;
	}
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
		let c = 0xffffffff;
		for (let i = 0; i < body.length; i += 1) c = (crcTable[(c ^ (body[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
		const hdr = Buffer.alloc(4);
		hdr.writeUInt32BE(data.length, 0);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
		return Buffer.concat([hdr, body, crc]);
	};
	const ihdr = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

function readBmpCenterRgb(bmp: Buffer): readonly [number, number, number] {
	const pixelOffset = bmp.readUInt32LE(10);
	const w = bmp.readInt32LE(18);
	const h = bmp.readInt32LE(22);
	const bpp = bmp.readUInt16LE(28) / 8;
	const absH = Math.abs(h);
	const stride = Math.ceil((w * bpp) / 4) * 4;
	const row = h > 0 ? absH - 1 - Math.floor(absH / 2) : Math.floor(absH / 2);
	const off = pixelOffset + row * stride + Math.floor(w / 2) * bpp;
	return [bmp[off + 2] ?? 0, bmp[off + 1] ?? 0, bmp[off] ?? 0];
}

async function makeTempEnv() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-i631-w2a-")));
	tempDirs.push(root);
	const workspace = resolve(join(root, "project"));
	const agentDir = resolve(join(root, "agent"));
	await Promise.all([mkdir(workspace, { recursive: true }), mkdir(agentDir, { recursive: true })]);
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: workspace,
		workspaceRoots: new Set([workspace]),
		emitEvent: () => undefined,
	};
	return { root, workspace, ctx };
}

async function writePortraitO6GridJpeg(root: string, destPath: string): Promise<void> {
	const rawPngPath = resolve(join(root, "grid-src.png"));
	const baseJpgPath = resolve(join(root, "grid-base.jpg"));
	await writeFile(
		rawPngPath,
		makeGridPng(360, 240, (col, row) => {
			if (col === 0 && row === 2) return [255, 0, 0];
			if (col === 2 && row === 0) return [0, 0, 255];
			if (col === 0 && row === 0) return [0, 255, 0];
			return [240, 240, 240];
		}),
	);
	execFileSync("/usr/bin/sips", ["-s", "format", "jpeg", rawPngPath, "--out", baseJpgPath]);
	const baseJpg = await readFile(baseJpgPath);
	await writeFile(
		destPath,
		Buffer.concat([baseJpg.subarray(0, 2), buildExifApp1(6, "II"), baseJpg.subarray(2)]),
	);
}

it("I631 W2-A: parses Orientation 1, 3, 6, 8 (II & MM) and swaps dims for 6/8", () => {
	for (const endian of ["II", "MM"] as const) {
		for (const orient of [1, 3, 6, 8] as const) {
			const jpg = buildMinimalJpeg(4032, 3024, buildExifApp1(orient, endian));
			expect(readJpegExifOrientation(jpg)).toBe(orient);
			const dims = readSupportedRasterDimensions(jpg, "image/jpeg");
			expect(dims).toEqual(
				orient === 6 || orient === 8
					? { width: 3024, height: 4032, orientation: orient }
					: { width: 4032, height: 3024, orientation: orient },
			);
			expect(readJpegExifOrientation(resetJpegExifOrientation(jpg))).toBe(1);
		}
	}
});

it("I631 W2-A: falls back to orientation 1 on malformed APP1 and skips non-Exif APP1", () => {
	const truncated = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x0a, 0x45, 0x78, 0x69, 0x66, 0, 0]);
	expect(readJpegExifOrientation(truncated)).toBe(1);
	const badMagic = buildExifApp1(6, "II");
	badMagic.writeUInt16LE(0x9999, 12);
	expect(readJpegExifOrientation(buildMinimalJpeg(800, 600, badMagic))).toBe(1);
	expect(readJpegExifOrientation(buildMinimalJpeg(800, 600, buildExifApp1(9, "MM")))).toBe(1);

	const xmpApp1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 0x10]), Buffer.from("http://xmp.tst")]);
	const combined = Buffer.concat([
		Buffer.from([0xff, 0xd8]),
		xmpApp1,
		buildExifApp1(6, "MM"),
		buildMinimalJpeg(400, 200).subarray(2),
	]);
	expect(readSupportedRasterDimensions(combined, "image/jpeg")).toEqual({
		width: 200,
		height: 400,
		orientation: 6,
	});
});

it("I631 W2-A: blocks >100MP PNG and JPEG headers before decoding across all handlers", async () => {
	const { workspace, ctx } = await makeTempEnv();
	expect(MAX_IMAGE_PIXELS).toBe(100_000_000);
	const hugePng = makePngHeaderOnly(12_000, 10_000);
	const hugeJpg = buildMinimalJpeg(12_000, 10_000, buildExifApp1(6, "II"));
	expect(exceedsImagePixelLimit(hugePng, "image/png")).toBe(true);
	expect(exceedsImagePixelLimit(hugeJpg, "image/jpeg")).toBe(true);
	expect(readSupportedRasterDimensions(hugePng, "image/png")).toBeUndefined();
	expect(readSupportedRasterDimensions(hugeJpg, "image/jpeg")).toBeUndefined();

	const pngPath = resolve(join(workspace, "bomb.png"));
	const jpgPath = resolve(join(workspace, "bomb.jpg"));
	await writeFile(pngPath, hugePng);
	await writeFile(jpgPath, hugeJpg);
	await expect(readWorkspaceImageThumbnail(ctx, { path: pngPath, maxWidth: 400 })).rejects.toMatchObject({
		code: "INVALID_FILE",
	});
	await expect(readWorkspaceImageThumbnail(ctx, { path: jpgPath, maxWidth: 400 })).rejects.toMatchObject({
		code: "INVALID_FILE",
	});
	await expect(loadValidatedImageAttachments(ctx, [pngPath])).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(loadValidatedImageAttachments(ctx, [jpgPath])).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
});

it("I631 W2-A macOS: crops Orientation=6 3x3-coded portrait JPEG with 0px offset error and upright output", async () => {
	if (process.platform !== "darwin") return;
	const { workspace, root, ctx } = await makeTempEnv();
	const portraitJpgPath = resolve(join(workspace, "portrait-o6.jpg"));
	await writePortraitO6GridJpeg(root, portraitJpgPath);

	const visual = await buildCommentVisualContext(ctx, workspace, [
		{
			id: "tl",
			relativePath: "portrait-o6.jpg",
			anchor: { kind: "image_region", x: 0, y: 0, width: 1 / 3, height: 1 / 3 },
			body: "Top-left visual cell",
		},
		{
			id: "br",
			relativePath: "portrait-o6.jpg",
			anchor: { kind: "image_region", x: 2 / 3, y: 2 / 3, width: 1 / 3, height: 1 / 3 },
			body: "Bottom-right visual cell",
		},
	]);
	expect(visual.images.length).toBe(3);
	expect(visual.byRefId.get("tl")).toMatchObject({
		hasCrop: true,
		hasOverview: true,
		imageWidth: 240,
		imageHeight: 360,
		regionPixels: { x: 0, y: 0, width: 80, height: 120 },
	});
	expect(visual.byRefId.get("br")).toMatchObject({
		hasCrop: true,
		imageWidth: 240,
		imageHeight: 360,
		regionPixels: { x: 160, y: 240, width: 80, height: 120 },
	});
	expect(
		readSupportedRasterDimensions(Buffer.from(visual.images[0]?.data ?? "", "base64"), "image/png"),
	).toEqual({ width: 240, height: 360 });

	const tlBuf = Buffer.from(visual.images[1]?.data ?? "", "base64");
	const brBuf = Buffer.from(visual.images[2]?.data ?? "", "base64");
	expect(readSupportedRasterDimensions(tlBuf, "image/jpeg")).toEqual({
		width: 83,
		height: 125,
		orientation: 1,
	});
	const tlOut = resolve(join(root, "tl.jpg"));
	const brOut = resolve(join(root, "br.jpg"));
	const tlBmp = resolve(join(root, "tl.bmp"));
	const brBmp = resolve(join(root, "br.bmp"));
	await Promise.all([writeFile(tlOut, tlBuf), writeFile(brOut, brBuf)]);
	execFileSync("/usr/bin/sips", ["-s", "format", "bmp", tlOut, "--out", tlBmp]);
	execFileSync("/usr/bin/sips", ["-s", "format", "bmp", brOut, "--out", brBmp]);
	const [tlR, tlG, tlB] = readBmpCenterRgb(await readFile(tlBmp));
	const [brR, brG, brB] = readBmpCenterRgb(await readFile(brBmp));
	expect(tlR).toBeGreaterThan(200);
	expect(Math.max(tlG, tlB)).toBeLessThan(40);
	expect(brB).toBeGreaterThan(200);
	expect(Math.max(brR, brG)).toBeLessThan(40);
}, 30_000);

it("I631 W2-A macOS: auto-orients Orientation=6 JPEG for thumbnail and vision attachment", async () => {
	if (process.platform !== "darwin") return;
	const { workspace, root, ctx } = await makeTempEnv();
	const portraitJpgPath = resolve(join(workspace, "portrait-o6.jpg"));
	await writePortraitO6GridJpeg(root, portraitJpgPath);

	const thumb = await readWorkspaceImageThumbnail(ctx, { path: portraitJpgPath, maxWidth: 180 });
	expect(thumb).toMatchObject({ isThumbnail: true, width: 120, height: 180 });

	const attached = await loadValidatedImageAttachments(ctx, [portraitJpgPath]);
	const attBuf = Buffer.from(attached.images[0]?.data ?? "", "base64");
	expect(readSupportedRasterDimensions(attBuf, "image/jpeg")).toEqual({
		width: 240,
		height: 360,
		orientation: 1,
	});
}, 30_000);

it("I631 W2-A win32: skips Orientation=1 and uses PowerShell 5.1 RotateFlip for Orientation=6 & thumbnails", async () => {
	const { workspace, ctx } = await makeTempEnv();
	const o1Path = resolve(join(workspace, "normal.jpg"));
	const o6Path = resolve(join(workspace, "rotated.jpg"));
	await writeFile(o1Path, buildMinimalJpeg(800, 600, buildExifApp1(1, "II")));
	await writeFile(o6Path, buildMinimalJpeg(800, 600, buildExifApp1(6, "MM")));

	const spy = vi.fn(
		async (_file: string, _args: readonly string[], opts?: { readonly env?: NodeJS.ProcessEnv }) => {
			const outPath = opts?.env?.DRONE_CROP_OUT;
			if (!outPath) throw new Error("missing DRONE_CROP_OUT");
			await writeFile(resolve(outPath), buildMinimalJpeg(300, 400));
		},
	);
	const res1 = await loadValidatedImageAttachments(ctx, [o1Path], { platform: "win32", runExec: spy });
	expect(res1.images).toHaveLength(1);
	expect(spy).not.toHaveBeenCalled();

	const res6 = await loadValidatedImageAttachments(ctx, [o6Path], { platform: "win32", runExec: spy });
	expect(res6.images).toHaveLength(1);
	expect(spy).toHaveBeenCalledTimes(1);
	const psScript = String(spy.mock.calls[0]?.[1]?.[3] ?? "");
	expect(psScript).toContain("RotateFlip");
	expect(psScript).toContain("RemovePropertyItem(0x0112)");
	expect(psScript).toContain("[System.Drawing.Bitmap]::new($ow, $oh)");
	expect(psScript).toContain("[System.Drawing.Rectangle]::new($x, $y, $w, $h)");
	expect(psScript).not.toContain("New-Object System.Drawing.");

	const thumb = await readWorkspaceImageThumbnail(ctx, { path: o6Path, maxWidth: 400 }, undefined, {
		platform: "win32",
		runExec: spy,
	});
	expect(spy).toHaveBeenCalledTimes(2);
	expect(thumb).toMatchObject({ isThumbnail: true, width: 300, height: 400 });
	expect(WIN32_IMAGE_SCRIPT).toContain("RotateFlip");
});
