import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { annotatePngOverview } from "../src/nsh-host/handlers/artifact-comment-image-annotate";
import {
	buildCommentVisualContext,
	CROP_MAX_EDGE_PIN,
	CROP_MAX_EDGE_REGION,
	CROP_MIN_EDGE_PIN,
	computeCropRect,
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

it("I622-A: generates real cropped PNG/JPEG + annotated overview, cleans temp dirs, and enforces 6-image budget", async () => {
	const { workspace, ctx } = await makeTempEnv();
	await writeFile(join(workspace, "panel.png"), makeSolidPng(1600, 1200, 230, 235, 240));
	if (process.platform === "darwin") {
		execFileSync("/usr/bin/sips", [
			"-s",
			"format",
			"jpeg",
			join(workspace, "panel.png"),
			"--out",
			join(workspace, "panel.jpg"),
		]);
	}
	const refs: ArtifactCommentRef[] = [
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
	];
	const beforeTmp = new Set((await readdir(tmpdir())).filter((n) => n.startsWith("drone-crop-")));
	const visual = await buildCommentVisualContext(ctx, workspace, refs);
	const afterTmp = (await readdir(tmpdir())).filter((n) => n.startsWith("drone-crop-") && !beforeTmp.has(n));
	expect(afterTmp).toEqual([]);
	if (process.platform !== "darwin") return;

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
		{ id: "j1", relativePath: "panel.jpg", anchor: { kind: "image_pin", x: 0.5, y: 0.5 }, body: "JPEG pin" },
	]);
	expect(jpgVis.images.length).toBe(2);
	expect(jpgVis.images[1]?.mimeType).toBe("image/jpeg");

	const manyRefs: ArtifactCommentRef[] = Array.from({ length: 10 }, (_, i) => ({
		id: `m-${i}`,
		relativePath: "panel.png",
		anchor: { kind: "image_pin", x: 0.1 + i * 0.08, y: 0.5 },
		body: `Pin ${i}`,
	}));
	const capped = await buildCommentVisualContext(ctx, workspace, manyRefs);
	expect(capped.images.length).toBe(MAX_DERIVED_IMAGES_PER_TURN);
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
