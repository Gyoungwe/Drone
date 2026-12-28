import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { SessionMessage } from "@drone/shared";
import { afterEach, expect, it } from "vitest";
import {
	COLLABORATE_MOBILE_RPC_METHODS,
	isAllowedMobileRpc,
	READONLY_MOBILE_RPC_METHODS,
} from "../mobile-gateway/policy";
import { createNshRouter } from "../router";
import type { NshHostContext, WorkspaceImageThumbnail } from "../types";
import { clampAttachmentMaxWidth } from "./attachment-thumbnail-auth";
import { clearImageThumbnailCache, MAX_RASTER_BYTES } from "./workspace-image-thumbnail";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

const tempDirs: string[] = [];

afterEach(async () => {
	clearImageThumbnailCache();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const raw = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(raw);
	return realpath(raw);
}

function buildExifApp1(orientation: number): Buffer {
	const buf = Buffer.alloc(36);
	buf.set([0xff, 0xe1, 0, 34], 0);
	buf.write("Exif\0\0II", 4, "ascii");
	buf.writeUInt16LE(42, 12);
	buf.writeUInt32LE(8, 14);
	buf.writeUInt16LE(1, 18);
	buf.writeUInt16LE(0x0112, 20);
	buf.writeUInt16LE(3, 22);
	buf.writeUInt32LE(1, 24);
	buf.writeUInt16LE(orientation, 28);
	return buf;
}

function makeSolidPng(width: number, height: number): Buffer {
	const raw = Buffer.alloc(height * (width * 3 + 1));
	for (let y = 0; y < height; y += 1) {
		const row = y * (width * 3 + 1);
		for (let x = 0; x < width; x += 1) {
			raw[row + 1 + x * 3] = (x * 7) & 0xff;
			raw[row + 2 + x * 3] = (y * 11) & 0xff;
			raw[row + 3 + x * 3] = 180;
		}
	}
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n += 1) {
		let c = n;
		for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crcTable[n] = c >>> 0;
	}
	const chunk = (type: string, data: Buffer): Buffer => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length, 0);
		const t = Buffer.from(type, "ascii");
		let crc = 0xffffffff;
		for (const b of Buffer.concat([t, data])) crc = (crcTable[(crc ^ b) & 0xff] ?? 0) ^ (crc >>> 8);
		const out = Buffer.alloc(4);
		out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
		return Buffer.concat([len, t, data, out]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr.set([8, 2], 8);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

function makePngHeaderOnly(w: number, h: number): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr.set([8, 2], 8);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
		Buffer.from("IHDR", "ascii"),
		ihdr,
		Buffer.alloc(4),
	]);
}

async function createExifPortraitJpeg(dir: string, filename: string): Promise<string> {
	const outPath = join(dir, filename);
	if (process.platform === "darwin") {
		const [tmpPng, tmpJpg] = [join(dir, "_src.png"), join(dir, "_src.jpg")];
		await writeFile(tmpPng, makeSolidPng(400, 200));
		const args = ["-s", "format", "jpeg", "-s", "formatOptions", "95", tmpPng, "--out", tmpJpg];
		execFileSync("/usr/bin/sips", args);
		const rawJpg = await readFile(tmpJpg);
		await writeFile(outPath, Buffer.concat([rawJpg.subarray(0, 2), buildExifApp1(6), rawJpg.subarray(2)]));
		await Promise.all([rm(tmpPng, { force: true }), rm(tmpJpg, { force: true })]);
		return outPath;
	}
	const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
	sof0.writeUInt16BE(200, 5);
	sof0.writeUInt16BE(400, 7);
	const fallback = Buffer.concat([
		Buffer.from([0xff, 0xd8]),
		buildExifApp1(6),
		sof0,
		Buffer.from([0xff, 0xd9]),
	]);
	await writeFile(outPath, fallback);
	return outPath;
}

async function makeFixture(sessionMessages?: Map<string, SessionMessage[]>) {
	const root = await makeTempDir("drone-att-thumb-");
	const [ws, outside, agentDir] = [join(root, "ws"), join(root, "outside"), join(root, "agent")];
	for (const d of [ws, outside, agentDir]) await mkdir(d, { recursive: true });
	const meta = (id: string) => ({ sessionId: id, cwd: ws, name: "History", createdAt: 1, modifiedAt: 1 });
	const sessions = sessionMessages
		? ({
				findSessionMeta: async (id: string) => (sessionMessages.has(id) ? meta(id) : undefined),
				listAllSessions: async () => [...sessionMessages.keys()].map(meta),
				peekSessionMessages: async (id: string) => sessionMessages.get(id) ?? null,
				getSessionMessages: async (id: string) => sessionMessages.get(id) ?? [],
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>)
		: undefined;
	const ctx: NshHostContext = {
		backend: sessions ? { sessions } : {},
		agentDir,
		defaultCwd: ws,
		workspaceRoots: new Set([ws]),
		emitEvent: () => undefined,
	};
	return { root, ws, outside, agentDir, ctx, router: createNshRouter(ctx) };
}

it("returns exact sizeBytes from workspace.pickAttachment for Chinese image and PDF with spaces/parens", async () => {
	const { outside, router } = await makeFixture();
	const imgPath = join(outside, "微信图片_2026122720.jpg");
	const pdfPath = join(outside, "Cell (2026) Fig 1.pdf");
	const imgBuf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1234, 0x42)]);
	const pdfBuf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
	await writeFile(imgPath, imgBuf);
	await writeFile(pdfPath, pdfBuf);

	const pickedImg = (await router.invoke("workspace.pickAttachment", [imgPath])) as {
		path: string;
		name: string;
		kind: string;
		sizeBytes?: number;
	};
	expect(pickedImg.path).toBe(imgPath);
	expect(pickedImg.kind).toBe("image");
	expect(pickedImg.sizeBytes).toBe(imgBuf.byteLength);

	const pickedPdf = (await router.invoke("workspace.pickAttachment", [pdfPath])) as {
		path: string;
		name: string;
		kind: string;
		sizeBytes?: number;
	};
	expect(pickedPdf.path).toBe(pdfPath);
	expect(pickedPdf.kind).toBe("file");
	expect(pickedPdf.sizeBytes).toBe(pdfBuf.byteLength);
});

it("serves EXIF-oriented, bounded thumbnail for outside-workspace Chinese JPEG after pickAttachment", async () => {
	const { outside, router } = await makeFixture();
	const imgPath = await createExifPortraitJpeg(outside, "微信图片_2026122720.jpg");
	const origBytes = (await readFile(imgPath)).byteLength;

	await router.invoke("workspace.pickAttachment", [imgPath]);
	const thumb = (await router.invoke("workspace.readAttachmentThumbnail", [
		{ path: imgPath, maxWidth: 160 },
	])) as WorkspaceImageThumbnail;

	expect(thumb.mimeType).toBe("image/jpeg");
	expect(thumb.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
	expect(thumb.originalBytes).toBe(origBytes);
	if (process.platform === "darwin") {
		expect(thumb.isThumbnail).toBe(true);
		expect(Math.max(thumb.width ?? 0, thumb.height ?? 0)).toBeLessThanOrEqual(160);
		// Orientation 6 swaps 400x200 landscape raw pixels into portrait (height > width)
		expect((thumb.height ?? 0) > (thumb.width ?? 0)).toBe(true);
		const outBytes = Buffer.from(thumb.dataUrl.replace("data:image/jpeg;base64,", ""), "base64").byteLength;
		expect(outBytes).toBeLessThan(origBytes);
	}

	// workspace.readImageThumbnail must still strictly reject outside-workspace paths
	await expect(router.invoke("workspace.readImageThumbnail", [{ path: imgPath }])).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
});

it("clamps maxWidth safely to [32, 1600] without throwing for extreme or invalid numbers", async () => {
	expect(clampAttachmentMaxWidth(undefined)).toBe(160);
	expect(clampAttachmentMaxWidth(Number.NaN)).toBe(160);
	expect(clampAttachmentMaxWidth(Number.POSITIVE_INFINITY)).toBe(160);
	expect(clampAttachmentMaxWidth(99999)).toBe(1600);
	expect(clampAttachmentMaxWidth(0)).toBe(32);
	expect(clampAttachmentMaxWidth(-5)).toBe(32);

	const { ws, router } = await makeFixture();
	const wsPng = join(ws, "sample.png");
	await writeFile(wsPng, TINY_PNG);
	for (const maxWidth of [99999, 0, -5, Number.NaN]) {
		const res = (await router.invoke("workspace.readAttachmentThumbnail", [
			{ path: wsPng, cwd: ws, maxWidth },
		])) as WorkspaceImageThumbnail;
		expect(res.mimeType).toBe("image/png");
	}
});

it("authorizes persisted user-message attachments after restart while rejecting assistant-only and malicious sessionIds", async () => {
	const dir = await makeTempDir("drone-att-history-");
	const userImg = join(dir, "实验图 (1).png");
	const assistantImg = join(dir, "assistant-only.png");
	await writeFile(userImg, TINY_PNG);
	await writeFile(assistantImg, TINY_PNG);

	const history = new Map<string, SessionMessage[]>([
		[
			"sess-restart-1",
			[
				{
					role: "user",
					text: `请分析这张图\n\n[Attachments: ${userImg}]`,
					thinking: "",
					tools: [],
					images: [],
					timestamp: 1,
				},
				{
					role: "assistant",
					text: `我引用了 [Attachments: ${assistantImg}]`,
					thinking: "",
					tools: [],
					images: [],
					timestamp: 2,
				},
			],
		],
	]);

	// Fresh router simulates app restart (empty selected set)
	const { router } = await makeFixture(history);
	const ok = (await router.invoke("workspace.readAttachmentThumbnail", [
		{ path: userImg, sessionId: "sess-restart-1", maxWidth: 160 },
	])) as WorkspaceImageThumbnail;
	expect(ok.mimeType).toBe("image/png");

	// Assistant message text must NEVER grant authorization
	await expect(
		router.invoke("workspace.readAttachmentThumbnail", [{ path: assistantImg, sessionId: "sess-restart-1" }]),
	).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });

	// Malicious sessionId traversal attempts must fail closed
	for (const badId of ["../../etc/passwd", "../sess-restart-1", "sess-restart-1/extra"]) {
		await expect(
			router.invoke("workspace.readAttachmentThumbnail", [{ path: userImg, sessionId: badId }]),
		).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
	}
});

it("fails closed with zero-oracle errors on unauthorized, sensitive, symlink, traversal, spoofed, pixel-bomb, and oversized files", async () => {
	const { root, ws, outside, router } = await makeFixture();
	const unpicked = join(outside, "unpicked.png");
	const missing = join(outside, "does-not-exist.png");
	const sshDir = join(root, ".ssh");
	const sshPng = join(sshDir, "id_rsa.png");
	await mkdir(sshDir, { recursive: true });
	await writeFile(unpicked, TINY_PNG);
	await writeFile(sshPng, TINY_PNG);

	// 1. Zero-oracle: unpicked existing file vs missing file return identical code & message
	const errUnpicked = (await router
		.invoke("workspace.readAttachmentThumbnail", [{ path: unpicked }])
		.catch((e: unknown) => e)) as { code?: string; message?: string };
	const errMissing = (await router
		.invoke("workspace.readAttachmentThumbnail", [{ path: missing }])
		.catch((e: unknown) => e)) as { code?: string; message?: string };
	expect(errUnpicked).toMatchObject({ code: "ATTACHMENT_UNREADABLE", message: errMissing.message });
	expect(errUnpicked.message ?? "").not.toContain(outside);

	// 2. Sensitive hidden directory (.ssh)
	await expect(
		router.invoke("workspace.readAttachmentThumbnail", [{ path: sshPng, cwd: root }]),
	).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });

	// 3. Symlink file escape & symlink dir escape & .. traversal
	const symFile = join(ws, "escape.png");
	const symDir = join(ws, "escape-dir");
	await symlink(unpicked, symFile);
	await symlink(outside, symDir);
	await expect(
		router.invoke("workspace.readAttachmentThumbnail", [{ path: symFile, cwd: ws }]),
	).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
	await expect(
		router.invoke("workspace.readAttachmentThumbnail", [{ path: join(symDir, "unpicked.png"), cwd: ws }]),
	).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
	await expect(
		router.invoke("workspace.readAttachmentThumbnail", [{ path: `${ws}/../outside/unpicked.png`, cwd: ws }]),
	).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });

	// 4. Spoofed extension (text masquerading as .png)
	const spoofed = join(ws, "spoofed.png");
	await writeFile(spoofed, "plain text pretending to be png");
	await expect(
		router.invoke("workspace.readAttachmentThumbnail", [{ path: spoofed, cwd: ws }]),
	).rejects.toMatchObject({ code: "INVALID_FILE" });

	// 5. >100MP pixel bomb PNG header (12000 x 12000 = 144MP)
	const bomb = join(ws, "bomb.png");
	await writeFile(bomb, makePngHeaderOnly(12000, 12000));
	await expect(
		router.invoke("workspace.readAttachmentThumbnail", [{ path: bomb, cwd: ws }]),
	).rejects.toMatchObject({ code: "INVALID_FILE" });

	// 6. >20 MiB huge image
	const huge = join(ws, "huge.png");
	await writeFile(huge, Buffer.concat([TINY_PNG, Buffer.alloc(MAX_RASTER_BYTES + 1)]));
	await expect(
		router.invoke("workspace.readAttachmentThumbnail", [{ path: huge, cwd: ws }]),
	).rejects.toMatchObject({ code: "INVALID_FILE" });
});

it("never exposes workspace.readAttachmentThumbnail to mobile-gateway in readonly or collaborate mode", () => {
	expect(READONLY_MOBILE_RPC_METHODS.has("workspace.readAttachmentThumbnail")).toBe(false);
	expect(COLLABORATE_MOBILE_RPC_METHODS.has("workspace.readAttachmentThumbnail")).toBe(false);
	expect(isAllowedMobileRpc("readonly", "workspace.readAttachmentThumbnail")).toBe(false);
	expect(isAllowedMobileRpc("collaborate", "workspace.readAttachmentThumbnail")).toBe(false);
});
