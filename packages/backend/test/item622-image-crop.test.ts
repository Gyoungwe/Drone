import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { annotatePngOverview } from "../src/nsh-host/handlers/artifact-comment-image-annotate";
import {
	buildCommentVisualContext,
	CROP_MAX_EDGE_PIN,
	CROP_MAX_EDGE_REGION,
	CROP_MIN_EDGE_PIN,
	computeCropRect,
	detectSupportedRasterMagic,
	MAX_DERIVED_IMAGES_PER_TURN,
	OVERVIEW_MAX_EDGE,
	readSupportedRasterDimensions,
} from "../src/nsh-host/handlers/artifact-comment-image-crop";
import type { ArtifactCommentRef, NshHostContext } from "../src/nsh-host/types";

const tempDirs: string[] = [];

async function makeTempEnv() {
	const root = await mkdtemp(join(tmpdir(), "drone-i622-crop-"));
	tempDirs.push(root);
	const workspace = join(root, "project");
	const agentDir = join(root, "agent");
	const outside = join(root, "outside");
	await Promise.all([workspace, agentDir, outside].map((dir) => mkdir(dir, { recursive: true })));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: workspace,
		workspaceRoots: new Set([workspace]),
		emitEvent: () => undefined,
	};
	return { workspace, outside, ctx };
}

function makeSolidPng(width: number, height: number, r = 240, g = 245, b = 250): Buffer {
	const stride = width * 3;
	const raw = Buffer.alloc(height * (stride + 1));
	for (let y = 0; y < height; y += 1) {
		const row = y * (stride + 1);
		raw[row] = 0;
		for (let x = 0; x < width; x += 1) {
			raw[row + 1 + x * 3] = r;
			raw[row + 1 + x * 3 + 1] = g;
			raw[row + 1 + x * 3 + 2] = b;
		}
	}
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crcTable[n] = c >>> 0;
	}
	const crc = (buf: Buffer) => {
		let c = 0xffffffff;
		for (let i = 0; i < buf.length; i += 1) c = (crcTable[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (type: string, data: Buffer) => {
		const t = Buffer.from(type, "ascii");
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length, 0);
		const cb = Buffer.alloc(4);
		cb.writeUInt32BE(crc(Buffer.concat([t, data])), 0);
		return Buffer.concat([len, t, data, cb]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

it("I622-A: computes exact pixel crop boxes with 4% region padding and 28% pin viewport bounds", () => {
	const regionPlan = computeCropRect(
		{ kind: "image_region", x: 0.34, y: 0.36, width: 0.32, height: 0.29 },
		2344,
		2236,
	);
	expect(regionPlan?.maxEdge).toBe(CROP_MAX_EDGE_REGION);
	expect(regionPlan?.exactRegion).toEqual({ x: 797, y: 805, width: 750, height: 648 });
	expect(regionPlan?.crop.x).toBeLessThan(797);
	expect(regionPlan?.crop.width).toBeGreaterThan(750);

	const pinPlan = computeCropRect({ kind: "image_pin", x: 0.5, y: 0.5 }, 2344, 2236);
	expect(pinPlan?.maxEdge).toBe(CROP_MAX_EDGE_PIN);
	expect(pinPlan?.crop.width).toBeGreaterThanOrEqual(CROP_MIN_EDGE_PIN);
	expect(pinPlan?.crop.width).toBeLessThanOrEqual(CROP_MAX_EDGE_PIN);
});

it("I622-A: generates real OS cropped PNG/JPEG + annotated overview", async () => {
	const { workspace, ctx } = await makeTempEnv();
	if (process.platform === "darwin") {
		await writeFile(join(workspace, "panel.png"), makeSolidPng(1600, 1200, 230, 235, 240));
		execFileSync("/usr/bin/sips", [
			"-s",
			"format",
			"jpeg",
			join(workspace, "panel.png"),
			"--out",
			join(workspace, "panel.jpg"),
		]);
		const visual = await buildCommentVisualContext(ctx, workspace, [
			{
				id: "r1",
				relativePath: "panel.png",
				anchor: { kind: "image_region", x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
				body: "Check panel B",
			},
			{
				id: "p1",
				relativePath: "panel.png",
				anchor: { kind: "image_pin", x: 0.8, y: 0.2 },
				body: "Check legend",
			},
		]);
		expect(visual.images.length).toBe(3);
		const overviewDims = readSupportedRasterDimensions(
			Buffer.from(visual.images[0]?.data ?? "", "base64"),
			"image/png",
		);
		expect(Math.max(overviewDims?.width ?? 0, overviewDims?.height ?? 0)).toBeLessThanOrEqual(
			OVERVIEW_MAX_EDGE,
		);
		expect(visual.byRefId.get("r1")).toMatchObject({ index: 1, hasCrop: true, hasOverview: true });

		const jpgVis = await buildCommentVisualContext(ctx, workspace, [
			{ id: "j1", relativePath: "panel.jpg", anchor: { kind: "image_pin", x: 0.5, y: 0.5 }, body: "JPEG" },
		]);
		expect(jpgVis.images.length).toBe(2);
		expect(jpgVis.images[1]?.mimeType).toBe("image/jpeg");
		return;
	}
	if (process.platform === "win32") {
		await writeFile(join(workspace, "small.png"), makeSolidPng(640, 480, 230, 235, 240));
		const visual = await buildCommentVisualContext(ctx, workspace, [
			{
				id: "w1",
				relativePath: "small.png",
				anchor: { kind: "image_region", x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
				body: "Win crop",
			},
		]);
		expect(visual.images.length).toBe(2);
		expect(visual.byRefId.get("w1")).toMatchObject({ index: 1, hasCrop: true, hasOverview: true });
	}
}, 60_000);

it("I622-A: enforces 6-image budget and cleans isolated temp dirs on success and failure", async () => {
	const { workspace, ctx } = await makeTempEnv();
	await writeFile(join(workspace, "panel.png"), makeSolidPng(1600, 1200, 230, 235, 240));
	const tinyPng = makeSolidPng(64, 64, 180, 190, 200);
	const seenDirs = new Set<string>();
	const fastExec = vi.fn(
		async (_file: string, args: readonly string[], opts?: { readonly env?: NodeJS.ProcessEnv }) => {
			const outIdx = args.indexOf("--out");
			const outPath = outIdx >= 0 ? args[outIdx + 1] : opts?.env?.DRONE_CROP_OUT;
			if (!outPath) throw new Error("missing outPath");
			seenDirs.add(dirname(outPath));
			await writeFile(outPath, tinyPng);
		},
	);
	const manyRefs: ArtifactCommentRef[] = Array.from({ length: 10 }, (_, i) => ({
		id: `m-${i}`,
		relativePath: "panel.png",
		anchor: { kind: "image_pin", x: 0.1 + i * 0.08, y: 0.5 },
		body: `Pin ${i}`,
	}));
	const capped = await buildCommentVisualContext(ctx, workspace, manyRefs, {
		platform: "darwin",
		runExec: fastExec,
	});
	expect(capped.images.length).toBe(MAX_DERIVED_IMAGES_PER_TURN);
	expect(seenDirs.size).toBeGreaterThan(0);
	for (const d of seenDirs) expect(existsSync(d)).toBe(false);

	const failDirs = new Set<string>();
	const failExec = vi.fn(async (_file: string, args: readonly string[]) => {
		const outIdx = args.indexOf("--out");
		if (outIdx >= 0 && args[outIdx + 1]) failDirs.add(dirname(args[outIdx + 1] as string));
		throw new Error("boom");
	});
	const failed = await buildCommentVisualContext(ctx, workspace, [manyRefs[0] as ArtifactCommentRef], {
		platform: "darwin",
		runExec: failExec,
	});
	expect(failed.images).toEqual([]);
	expect(failDirs.size).toBeGreaterThan(0);
	for (const d of failDirs) expect(existsSync(d)).toBe(false);
});

it("I622-A: blocks symlinks, SVG, fake extensions, and degrades gracefully on tool failure", async () => {
	const { workspace, outside, ctx } = await makeTempEnv();
	await writeFile(join(outside, "secret.png"), makeSolidPng(400, 300));
	await writeFile(join(workspace, "vector.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
	await writeFile(join(workspace, "fake.png"), "not a real png");
	await writeFile(join(workspace, "large.png"), makeSolidPng(1200, 1000));
	const linked = await symlink(join(outside, "secret.png"), join(workspace, "escape.png")).then(
		() => true,
		() => false,
	);
	const badRefs: ArtifactCommentRef[] = [
		...(linked
			? [
					{
						id: "sym",
						relativePath: "escape.png",
						anchor: { kind: "image_pin" as const, x: 0.5, y: 0.5 },
						body: "sym",
					},
				]
			: []),
		{ id: "svg", relativePath: "vector.svg", anchor: { kind: "image_pin", x: 0.5, y: 0.5 }, body: "svg" },
		{ id: "fake", relativePath: "fake.png", anchor: { kind: "image_pin", x: 0.5, y: 0.5 }, body: "fake" },
		{
			id: "missing",
			relativePath: "deleted.png",
			anchor: { kind: "image_pin", x: 0.5, y: 0.5 },
			body: "gone",
		},
	];
	expect((await buildCommentVisualContext(ctx, workspace, badRefs)).images).toEqual([]);

	const failingExec = vi.fn().mockRejectedValue(new Error("sips unavailable"));
	const degraded = await buildCommentVisualContext(
		ctx,
		workspace,
		[{ id: "fail", relativePath: "large.png", anchor: { kind: "image_pin", x: 0.5, y: 0.5 }, body: "test" }],
		{ platform: "darwin", runExec: failingExec },
	);
	expect(failingExec).toHaveBeenCalled();
	expect(degraded.images).toEqual([]);
	expect(degraded.byRefId.get("fail")).toMatchObject({ index: 1, hasCrop: false, hasOverview: false });

	const smallPng = makeSolidPng(320, 240, 250, 250, 250);
	const annotated = annotatePngOverview(smallPng, [
		{ index: 1, kind: "image_region", x: 0.2, y: 0.2, width: 0.4, height: 0.4 },
		{ index: 2, kind: "image_pin", x: 0.75, y: 0.75 },
	]);
	expect(annotated).not.toBeNull();
	expect(annotated?.equals(smallPng)).toBe(false);
	expect(readSupportedRasterDimensions(annotated as Buffer, "image/png")).toEqual({
		width: 320,
		height: 240,
	});
});

it("I622-A security: rejects fake BMP text, oversized dimensions, PNG decompression bombs, and chunk floods", () => {
	const fakeBmpText = Buffer.from("BM: this plain text file should never pass BMP magic validation!");
	expect(detectSupportedRasterMagic(fakeBmpText)).toBeNull();
	expect(readSupportedRasterDimensions(fakeBmpText, "image/bmp")).toBeUndefined();

	const makeCustomPng = (w: number, h: number, idat: Buffer, extraChunks = 0) => {
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(w, 0);
		ihdr.writeUInt32BE(h, 4);
		ihdr[8] = 8;
		ihdr[9] = 2;
		const mk = (type: string, data: Buffer) => {
			const len = Buffer.alloc(4);
			len.writeUInt32BE(data.length, 0);
			return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
		};
		const chunks: Buffer[] = [
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			mk("IHDR", ihdr),
		];
		for (let i = 0; i < extraChunks; i += 1) chunks.push(mk("tEXt", Buffer.alloc(0)));
		chunks.push(mk("IDAT", idat), mk("IEND", Buffer.alloc(0)));
		return Buffer.concat(chunks);
	};

	const hugeHeaderPng = makeCustomPng(20_000, 20_000, deflateSync(Buffer.alloc(16)));
	expect(readSupportedRasterDimensions(hugeHeaderPng, "image/png")).toBeUndefined();

	const bombPng = makeCustomPng(10, 10, deflateSync(Buffer.alloc(512 * 1024, 0)));
	expect(annotatePngOverview(bombPng, [{ index: 1, kind: "image_pin", x: 0.5, y: 0.5 }])).toBeNull();

	const skinnyPng = makeCustomPng(1, 4_000_000, deflateSync(Buffer.alloc(16)));
	expect(annotatePngOverview(skinnyPng, [{ index: 1, kind: "image_pin", x: 0.5, y: 0.5 }])).toBeNull();

	const floodPng = makeCustomPng(4, 4, deflateSync(Buffer.alloc(4 * 13)), 4100);
	expect(annotatePngOverview(floodPng, [{ index: 1, kind: "image_pin", x: 0.5, y: 0.5 }])).toBeNull();
});

it("I622-A security: rejects intra-workspace symlink dirs, oversized PNG headers, and isolates win32 PowerShell env", async () => {
	const { workspace, ctx } = await makeTempEnv();
	await mkdir(join(workspace, "real-dir"), { recursive: true });
	await writeFile(join(workspace, "real-dir", "ok.png"), makeSolidPng(400, 300));
	await writeFile(join(workspace, "-leading-dash.png"), makeSolidPng(400, 300));
	const hugeIhdr = Buffer.alloc(13);
	hugeIhdr.writeUInt32BE(20_000, 0);
	hugeIhdr.writeUInt32BE(20_000, 4);
	hugeIhdr[8] = 8;
	hugeIhdr[9] = 2;
	const hugeHeaderPng = Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
		Buffer.from("IHDR", "ascii"),
		hugeIhdr,
		Buffer.alloc(4),
	]);
	await writeFile(join(workspace, "huge-header.png"), hugeHeaderPng);
	const dirLinked = await symlink(join(workspace, "real-dir"), join(workspace, "link-dir")).then(
		() => true,
		() => false,
	);
	if (dirLinked) {
		const symDirRes = await buildCommentVisualContext(ctx, workspace, [
			{ id: "sd", relativePath: "link-dir/ok.png", anchor: { kind: "image_pin", x: 0.5, y: 0.5 }, body: "x" },
		]);
		expect(symDirRes.images).toEqual([]);
	}
	const hugeRes = await buildCommentVisualContext(ctx, workspace, [
		{ id: "hg", relativePath: "huge-header.png", anchor: { kind: "image_pin", x: 0.5, y: 0.5 }, body: "x" },
	]);
	expect(hugeRes.images).toEqual([]);

	const prevSecret = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = "sk-secret-do-not-leak";
	try {
		const winExec = vi.fn().mockImplementation(async (_file, _args, opts) => {
			expect(opts?.env?.OPENAI_API_KEY).toBeUndefined();
			expect(opts?.env?.DRONE_CROP_IN).toMatch(/in\.png$/);
			expect(opts?.env?.DRONE_CROP_OUT).toMatch(/out\.png$/);
			await writeFile(String(opts?.env?.DRONE_CROP_OUT), makeSolidPng(200, 150));
		});
		const winRes = await buildCommentVisualContext(
			ctx,
			workspace,
			[
				{
					id: "w1",
					relativePath: "-leading-dash.png",
					anchor: { kind: "image_pin", x: 0.5, y: 0.5 },
					body: "dash file",
				},
			],
			{ platform: "win32", runExec: winExec },
		);
		expect(winExec).toHaveBeenCalledTimes(1);
		const scriptArg = String(winExec.mock.calls[0]?.[1]?.[3] ?? "");
		expect(scriptArg).toContain("$ErrorActionPreference='Stop';");
		expect(scriptArg).toContain("[System.Drawing.Bitmap]::new($ow, $oh)");
		expect(scriptArg).toContain("[System.Drawing.Rectangle]::new(0, 0, $ow, $oh)");
		expect(scriptArg).toContain("[System.Drawing.Rectangle]::new($x, $y, $w, $h)");
		expect(scriptArg).not.toContain("New-Object System.Drawing.");
		expect(scriptArg).not.toContain("-leading-dash.png");
		expect(winExec.mock.calls[0]?.[2]?.timeout).toBe(25_000);
		expect(winRes.images.length).toBe(2);
	} finally {
		if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = prevSecret;
	}
});
