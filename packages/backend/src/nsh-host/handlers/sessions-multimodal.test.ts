import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ImageInput } from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { NshHostContext } from "../types";
import {
	assertAllowedAttachmentLocation,
	detectImageMime,
	loadValidatedImageAttachments,
	MAX_IMAGE_BYTES,
	MAX_TOTAL_IMAGE_BYTES,
} from "./conversation-files";
import { createSessionHandlers } from "./sessions";

const PNG_BYTES = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP_BYTES = Buffer.from([
	0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const GIF_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary");

const tempDirs: string[] = [];
afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

async function makeFixture(options?: { supportsVision?: boolean; modelId?: string }) {
	const rawRoot = await mkdtemp(join(tmpdir(), "drone-mm-"));
	tempDirs.push(rawRoot);
	const root = await realpath(rawRoot);
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });

	const modelId = options?.modelId ?? "gemini-2.5-pro";
	const supportsVision = options?.supportsVision ?? true;
	const promptSpy = vi.fn(
		async (_sid: string, _text: string, _images?: ImageInput[], ids?: { assistantMessageId: string }) => ({
			assistantMessageId: ids?.assistantMessageId ?? "msg-1",
		}),
	);
	const setModelSpy = vi.fn(async () => undefined);
	const setThinkingLevelSpy = vi.fn(async () => undefined);

	const sessions = {
		listAllSessions: async () => [
			{
				sessionId: "s1",
				cwd,
				name: "Research",
				botId: "main",
				createdAt: 1,
				modifiedAt: 1,
				active: true,
				readOnly: false,
				model: { provider: "antigravity", modelId },
			},
		],
		listActiveSessionRuntime: () => [{ sessionId: "s1", streaming: false }],
		listArchivedSessionIds: async () => [],
		prompt: promptSpy,
		setModel: setModelSpy,
		setThinkingLevel: setThinkingLevelSpy,
	} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>;

	const settings = {
		listProviders: async () => [
			{
				id: "antigravity",
				name: "Google Antigravity",
				oauth: true,
				configured: true,
				models: [
					{
						id: "gemini-2.5-pro",
						name: "Gemini 2.5 Pro",
						contextWindow: 1000000,
						imageInput: supportsVision,
					},
					{ id: "text-only-mini", name: "Text Only Mini", contextWindow: 128000, imageInput: false },
				],
			},
		],
	} as unknown as NonNullable<NshHostContext["backend"]["settings"]>;

	const models = {
		getPrefs: async () => ({
			hiddenProviders: ["antigravity"],
			hiddenModels: {},
			shownModels: ["antigravity/gemini-2.5-pro", "antigravity/text-only-mini"],
			subagentModels: {},
		}),
	} as unknown as NonNullable<NshHostContext["backend"]["models"]>;

	const ctx: NshHostContext = {
		backend: { sessions, settings, models },
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: () => undefined,
	};

	return { root, cwd, agentDir, ctx, promptSpy, setModelSpy, setThinkingLevelSpy };
}

it("detects PNG, JPEG, WebP, and GIF magic bytes accurately", () => {
	expect(detectImageMime(PNG_BYTES)).toBe("image/png");
	expect(detectImageMime(JPEG_BYTES)).toBe("image/jpeg");
	expect(detectImageMime(WEBP_BYTES)).toBe("image/webp");
	expect(detectImageMime(GIF_BYTES)).toBe("image/gif");
	expect(detectImageMime(Buffer.from("plain text file"))).toBeNull();
	// Truncated / malformed headers must be rejected
	expect(detectImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
	expect(detectImageMime(Buffer.from([0xff, 0xd8, 0xff]))).toBeNull();
	expect(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0x00]))).toBeNull();
	expect(detectImageMime(Buffer.from("GIF8"))).toBeNull();
	expect(detectImageMime(Buffer.from("RIFF1234"))).toBeNull();
});

it("picks PNG/JPEG/WebP attachments with kind='image' and forwards real ImageInput[] to sessions.prompt", async () => {
	const { root, ctx, promptSpy } = await makeFixture({ supportsVision: true });
	const desktopDir = join(root, "Desktop");
	await mkdir(desktopDir, { recursive: true });
	const pngPath = join(desktopDir, "scheme.png");
	const jpgPath = join(desktopDir, "gel.jpg");
	const webpPath = join(desktopDir, "plot.webp");
	await writeFile(pngPath, PNG_BYTES);
	await writeFile(jpgPath, JPEG_BYTES);
	await writeFile(webpPath, WEBP_BYTES);

	const queue = [pngPath, jpgPath, webpPath];
	const handlers = createSessionHandlers(ctx, async () => queue.shift() ?? null);
	const pickedPng = (await handlers["workspace.pickAttachment"]?.()) as { kind: string; path: string };
	const pickedJpg = (await handlers["workspace.pickAttachment"]?.()) as { kind: string; path: string };
	const pickedWebp = (await handlers["workspace.pickAttachment"]?.()) as { kind: string; path: string };
	expect(pickedPng.kind).toBe("image");
	expect(pickedJpg.kind).toBe("image");
	expect(pickedWebp.kind).toBe("image");

	await handlers["sessions.send"]?.("s1", "分析三张实验图", [
		pickedPng.path,
		pickedJpg.path,
		pickedWebp.path,
	]);
	expect(promptSpy).toHaveBeenCalledTimes(1);
	const [sid, text, images] = promptSpy.mock.calls[0] ?? [];
	expect(sid).toBe("s1");
	expect(text).toBe("分析三张实验图");
	expect(images).toEqual([
		{ data: PNG_BYTES.toString("base64"), mimeType: "image/png" },
		{ data: JPEG_BYTES.toString("base64"), mimeType: "image/jpeg" },
		{ data: WEBP_BYTES.toString("base64"), mimeType: "image/webp" },
	]);
});

it("auto-fills default Chinese prompt when sending image-only message without text", async () => {
	const { cwd, ctx, promptSpy } = await makeFixture({ supportsVision: true });
	const pngPath = join(cwd, "only-image.png");
	await writeFile(pngPath, PNG_BYTES);

	const handlers = createSessionHandlers(ctx, async () => pngPath);
	const picked = (await handlers["workspace.pickAttachment"]?.()) as { path: string };
	await handlers["sessions.send"]?.("s1", "   ", [picked.path]);

	expect(promptSpy).toHaveBeenCalledTimes(1);
	const [, text, images] = promptSpy.mock.calls[0] ?? [];
	expect(text).toBe("请分析所附图片。");
	expect(images).toEqual([{ data: PNG_BYTES.toString("base64"), mimeType: "image/png" }]);
});

it("blocks image sending on text-only models with VISION_UNSUPPORTED", async () => {
	const { cwd, ctx, promptSpy } = await makeFixture({
		supportsVision: false,
		modelId: "text-only-mini",
	});
	const pngPath = join(cwd, "chart.png");
	await writeFile(pngPath, PNG_BYTES);

	const handlers = createSessionHandlers(ctx, async () => pngPath);
	const picked = (await handlers["workspace.pickAttachment"]?.()) as { path: string };
	await expect(handlers["sessions.send"]?.("s1", "看看这张图", [picked.path])).rejects.toMatchObject({
		code: "VISION_UNSUPPORTED",
	});
	expect(promptSpy).not.toHaveBeenCalled();
});

it("blocks image sending when config.modelRef switches to a text-only model", async () => {
	const { cwd, ctx, promptSpy } = await makeFixture({ supportsVision: true });
	const pngPath = join(cwd, "chart.png");
	await writeFile(pngPath, PNG_BYTES);

	const handlers = createSessionHandlers(ctx, async () => pngPath);
	const picked = (await handlers["workspace.pickAttachment"]?.()) as { path: string };
	await expect(
		handlers["sessions.send"]?.("s1", "看看这张图", [picked.path], {
			modelRef: "antigravity/text-only-mini",
		}),
	).rejects.toMatchObject({ code: "VISION_UNSUPPORTED" });
	expect(promptSpy).not.toHaveBeenCalled();
});

async function tryFileSymlink(target: string, linkPath: string): Promise<boolean> {
	try {
		await symlink(target, linkPath);
		return true;
	} catch (err) {
		if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") return false;
		throw err;
	}
}

it("rejects spoofed image extension, symlinked image, ancestor junction/symlink, sensitive hidden dir, Windows SystemRoot, oversized images, and >8 images", async () => {
	const { root, cwd, ctx } = await makeFixture({ supportsVision: true });

	// 1. Spoofed .png with plain text content
	const spoofed = join(cwd, "fake.png");
	await writeFile(spoofed, "not a real png file");
	await expect(loadValidatedImageAttachments(ctx, [spoofed])).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});

	// 2a. Leaf symlink pointing to real PNG (Windows-EPERM safe)
	const realPng = join(cwd, "real.png");
	await writeFile(realPng, PNG_BYTES);
	const linkPng = join(cwd, "alias.png");
	if (await tryFileSymlink(realPng, linkPng)) {
		await expect(loadValidatedImageAttachments(ctx, [linkPng])).rejects.toMatchObject({
			code: "ATTACHMENT_UNREADABLE",
		});
	}

	// 2b. Ancestor directory symlink / Windows NTFS junction escape (always runs cross-platform)
	const outsideDir = join(root, "outside-dir");
	await mkdir(outsideDir, { recursive: true });
	await writeFile(join(outsideDir, "escaped.png"), PNG_BYTES);
	const ancestorLink = join(cwd, "linked-dir");
	await symlink(outsideDir, ancestorLink, process.platform === "win32" ? "junction" : undefined);
	await expect(loadValidatedImageAttachments(ctx, [join(ancestorLink, "escaped.png")])).rejects.toMatchObject(
		{
			code: "ATTACHMENT_UNREADABLE",
		},
	);

	// 3. Sensitive hidden directory (.ssh) & Windows SystemRoot / drive-case / trailing slash normalization
	const sshDir = join(root, ".ssh");
	await mkdir(sshDir, { recursive: true });
	const secretPng = join(sshDir, "key.png");
	await writeFile(secretPng, PNG_BYTES);
	await expect(loadValidatedImageAttachments(ctx, [secretPng])).rejects.toMatchObject({
		code: "ATTACHMENT_UNREADABLE",
	});
	expect(() =>
		assertAllowedAttachmentLocation("c:\\WINDOWS\\System32\\drivers\\etc\\hosts", "win32", {
			SystemRoot: "C:\\Windows\\",
		}),
	).toThrow();
	expect(() => assertAllowedAttachmentLocation("\\\\?\\C:\\Windows\\win.ini", "win32", {})).toThrow();
	expect(() =>
		assertAllowedAttachmentLocation("C:\\Users\\Alice\\.AWS\\credentials.png", "win32", {}),
	).toThrow();
	expect(() =>
		assertAllowedAttachmentLocation("C:\\Users\\Alice\\Desktop\\plot.png", "win32", {
			SystemRoot: "C:\\Windows\\",
		}),
	).not.toThrow();

	// 4. Single image > 10 MiB
	const hugePng = join(cwd, "huge.png");
	await writeFile(hugePng, Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES + 1)]));
	await expect(loadValidatedImageAttachments(ctx, [hugePng])).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});

	// 5. Total images > 12 MiB (two 7 MiB PNGs)
	const halfBig = Buffer.concat([PNG_BYTES, Buffer.alloc(Math.floor(MAX_TOTAL_IMAGE_BYTES / 2) + 1024)]);
	const big1 = join(cwd, "big1.png");
	const big2 = join(cwd, "big2.png");
	await writeFile(big1, halfBig);
	await writeFile(big2, halfBig);
	await expect(loadValidatedImageAttachments(ctx, [big1, big2])).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});

	// 6. More than 8 images
	const ninePaths: string[] = [];
	for (let i = 0; i < 9; i += 1) {
		const p = join(cwd, `img-${i}.png`);
		await writeFile(p, PNG_BYTES);
		ninePaths.push(p);
	}
	await expect(loadValidatedImageAttachments(ctx, ninePaths)).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
});

it("blocks Windows device paths, NT GLOBALROOT/Volume, UNC shares, WINDIR, DOS devices, and macOS Keychains", () => {
	for (const blockedWinPath of [
		"\\\\.\\PhysicalDrive0",
		"\\\\.\\pipe\\secret",
		"\\\\.\\C:\\Windows\\win.ini",
		"//./C:/Windows/win.ini",
		"\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\Windows\\win.ini",
		"\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\Windows\\win.ini",
		"\\\\evil-server\\share\\plot.png",
		"//evil-server/share/plot.png",
		"\\\\?\\UNC\\evil-server\\share\\plot.png",
		"C:\\Users\\Alice\\Desktop\\NUL.png",
		"C:\\Users\\Alice\\Desktop\\CON",
		"C:\\Users\\Alice\\Desktop\\COM1.jpg",
		"D:\\WinDir\\System32\\cmd.exe",
	]) {
		expect(() =>
			assertAllowedAttachmentLocation(blockedWinPath, "win32", { WINDIR: "D:\\WinDir\\" }),
		).toThrow();
	}
	expect(() =>
		assertAllowedAttachmentLocation("/Users/alice/Library/Keychains/login.keychain-db", "darwin", {}),
	).toThrow();
});

it("keeps non-image files out of ImageInput[] and appends their path to prompt text", async () => {
	const { cwd, ctx, promptSpy } = await makeFixture({ supportsVision: false, modelId: "text-only-mini" });
	const csvPath = join(cwd, "counts.csv");
	await writeFile(csvPath, "gene,count\nTP53,42\n");

	const handlers = createSessionHandlers(ctx, async () => csvPath);
	const picked = (await handlers["workspace.pickAttachment"]?.()) as { kind: string; path: string };
	expect(picked.kind).toBe("file");

	await handlers["sessions.send"]?.("s1", "分析表格", [picked.path]);
	expect(promptSpy).toHaveBeenCalledTimes(1);
	const [, text, images] = promptSpy.mock.calls[0] ?? [];
	expect(text).toContain(csvPath);
	expect(images).toBeUndefined();
});

it("accepts null attachments from NDJSON serialization alongside modelRef and thinkingLevel config", async () => {
	const { ctx, promptSpy, setModelSpy, setThinkingLevelSpy } = await makeFixture({ supportsVision: true });
	const handlers = createSessionHandlers(ctx, async () => null);

	await handlers["sessions.send"]?.("s1", "你好，请总结实验方案", null, {
		modelRef: "antigravity/gemini-2.5-pro",
		thinkingLevel: "high",
	});

	expect(setModelSpy).toHaveBeenCalledWith("s1", "antigravity", "gemini-2.5-pro");
	expect(setThinkingLevelSpy).toHaveBeenCalledWith("s1", "high");
	expect(promptSpy).toHaveBeenCalledTimes(1);
	const [sid, text, images] = promptSpy.mock.calls[0] ?? [];
	expect(sid).toBe("s1");
	expect(text).toBe("你好，请总结实验方案");
	expect(images).toBeUndefined();
});

it("supports preselected local and file:// paths without choose, allows WeChat temp paths, and rejects unsafe inputs", async () => {
	const { root, cwd, ctx, promptSpy } = await makeFixture({ supportsVision: true });
	const [dir, ssh] = [join(root, "微信 附件"), join(root, ".ssh")];
	await Promise.all([mkdir(dir, { recursive: true }), mkdir(ssh, { recursive: true })]);
	const [png, docx] = [join(dir, "实验 图.png"), join(dir, "报告.docx")];
	const [link, key] = [join(cwd, "l.png"), join(ssh, "id_rsa")];
	await Promise.all([writeFile(png, PNG_BYTES), writeFile(docx, "docx"), writeFile(key, "KEY")]);
	const hasLink = await tryFileSymlink(png, link);
	const choose = vi.fn(async () => null);
	const h = createSessionHandlers(ctx, choose);
	const pick = h["workspace.pickAttachment"];
	const docxUrl = pathToFileURL(docx).href;
	expect(await pick?.(png)).toMatchObject({ path: png, name: "实验 图.png", id: png, kind: "image" });
	expect(await pick?.(docxUrl)).toMatchObject({ path: docx, name: "报告.docx", id: docx, kind: "file" });
	await h["sessions.send"]?.("s1", "分析", [png, docx]);
	const [, text, images] = promptSpy.mock.calls[0] ?? [];
	expect(text).toContain(docx);
	expect(images).toEqual([{ data: PNG_BYTES.toString("base64"), mimeType: "image/png" }]);
	const wechat = "/Users/a/Library/Containers/com.tencent.xinWeChat/Data/RWTemp/p.png";
	expect(() => assertAllowedAttachmentLocation(wechat, "darwin", {})).not.toThrow();
	const bad = [
		...(hasLink ? [link] : []),
		join(cwd, "missing.png"),
		key,
		"~/.ssh/id_rsa",
		"file://evil.com/x",
		"file:///tmp/%ZZ.png",
		`${png}\n`,
		" ",
	];
	for (const x of bad) await expect(pick?.(x)).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
	expect(choose).not.toHaveBeenCalled();
	expect(await pick?.(null)).toBeNull();
	expect(choose).toHaveBeenCalledTimes(1);
});
