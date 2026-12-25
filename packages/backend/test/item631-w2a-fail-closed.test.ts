import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { transformRasterBuffer } from "../src/nsh-host/handlers/artifact-comment-image-meta";
import { loadValidatedImageAttachments } from "../src/nsh-host/handlers/conversation-files";
import { exceedsImagePixelLimit, readRawRasterDimensions } from "../src/nsh-host/handlers/image-exif";
import {
	clearImageThumbnailCache,
	readWorkspaceImageThumbnail,
} from "../src/nsh-host/handlers/workspace-image-thumbnail";
import type { NshHostContext } from "../src/nsh-host/types";

const tempDirs: string[] = [];

afterEach(async () => {
	clearImageThumbnailCache();
	for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function buildMalformedExtraneousByteJpeg(): Buffer {
	// SOI + APP1(Orientation=6) + extraneous 0x00 byte before SOF0 (causes dimension parser to return undefined)
	const exif = Buffer.from([
		0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x12,
		0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
	]);
	const app1Len = Buffer.alloc(2);
	app1Len.writeUInt16BE(exif.length + 2, 0);
	const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x64, 0x00, 0x64, 0x01, 0x01, 0x11, 0x00]);
	return Buffer.concat([
		Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
		app1Len,
		exif,
		Buffer.from([0x00]),
		sof0,
		Buffer.from([0xff, 0xd9]),
	]);
}

it("I631 W2-A fail-closed: blocks unparseable JPEG headers from entering sips or GDI+ decoders", async () => {
	const rawRoot = await mkdtemp(join(tmpdir(), "drone-i631-fc-"));
	tempDirs.push(rawRoot);
	const root = await realpath(rawRoot);
	const workspace = resolve(join(root, "ws"));
	const agentDir = resolve(join(root, "agent"));
	await Promise.all([mkdir(workspace, { recursive: true }), mkdir(agentDir, { recursive: true })]);
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: workspace,
		workspaceRoots: new Set([workspace]),
		emitEvent: () => undefined,
	};

	const malformed = buildMalformedExtraneousByteJpeg();
	expect(readRawRasterDimensions(malformed, "image/jpeg")).toBeUndefined();
	expect(exceedsImagePixelLimit(malformed, "image/jpeg")).toBe(true);

	const runExec = vi.fn(async () => {
		throw new Error("decoder must not be invoked for unverified dimensions");
	});
	const jpgPath = resolve(join(workspace, "malformed.jpg"));
	await writeFile(jpgPath, malformed);

	await expect(
		readWorkspaceImageThumbnail(ctx, { path: jpgPath, maxWidth: 400 }, undefined, {
			platform: "darwin",
			runExec,
		}),
	).rejects.toMatchObject({ code: "INVALID_FILE" });
	expect(runExec).not.toHaveBeenCalled();

	const attached = await loadValidatedImageAttachments(ctx, [jpgPath], { platform: "darwin", runExec });
	expect(attached.images).toHaveLength(1);
	expect(runExec).not.toHaveBeenCalled();

	const transformed = await transformRasterBuffer({
		buf: malformed,
		mime: "image/jpeg",
		srcDims: { width: 0, height: 0, orientation: 6 },
		maxEdge: 400,
		outFmt: "jpeg",
		fullImage: true,
		maxOutputBytes: 1024 * 1024,
		platform: "darwin",
		runExec,
	});
	expect(transformed).toBeNull();
	expect(runExec).not.toHaveBeenCalled();
});
