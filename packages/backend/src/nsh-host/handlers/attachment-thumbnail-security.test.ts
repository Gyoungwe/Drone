import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMessage } from "@drone/shared";
import { afterEach, expect, it } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext, WorkspaceImageThumbnail } from "../types";
import { extractUserAttachmentPaths } from "./attachment-thumbnail-auth";
import { assertAllowedAttachmentLocation } from "./conversation-file-guards";
import { clearImageThumbnailCache } from "./workspace-image-thumbnail";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const TINY_PNG_ALT = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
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

async function makeFixture(sessionMessages?: Map<string, SessionMessage[]>, sessionFile?: string) {
	const root = await makeTempDir("drone-att-sec-");
	const [ws, outside, agentDir] = [join(root, "ws"), join(root, "outside"), join(root, "agent")];
	for (const d of [ws, outside, agentDir]) await mkdir(d, { recursive: true });
	const meta = (id: string) => ({
		sessionId: id,
		cwd: ws,
		name: "Security",
		createdAt: 1,
		modifiedAt: 1,
		...(sessionFile ? { sessionFile } : {}),
	});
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

it("supports bracketed filenames in Path C while blocking ancestor-symlink, relative-path, and encoded-traversal escapes", async () => {
	const dir = await makeTempDir("drone-att-pathc-");
	const [secretDir, linkDir] = [join(dir, "secret"), join(dir, "alias-dir")];
	await mkdir(secretDir, { recursive: true });
	const bracketImg = join(dir, "Fig #1 [final] 100%.png");
	const secretImg = join(secretDir, "leak.png");
	await Promise.all([writeFile(bracketImg, TINY_PNG), writeFile(secretImg, TINY_PNG)]);
	await symlink(secretDir, linkDir);

	const history = new Map<string, SessionMessage[]>([
		[
			"sess-sec-1",
			[
				{
					role: "user",
					text: `图\n\n[Attachments: ${bracketImg}, ${join(linkDir, "leak.png")}, relative.png]`,
					thinking: "",
					tools: [],
					images: [],
					timestamp: 1,
				},
			],
		],
	]);
	const { router } = await makeFixture(history);

	expect(extractUserAttachmentPaths(`[Attachments: ${bracketImg}, ${secretImg}]`)).toEqual([
		bracketImg,
		secretImg,
	]);
	// Linear-time guard against comma+spaces backtracking
	const hostileLine = `[Attachments: /tmp/a.png,${" ".repeat(20_000)}not-a-path]`;
	expect(extractUserAttachmentPaths(hostileLine)).toEqual([`/tmp/a.png,${" ".repeat(20_000)}not-a-path`]);

	const okBracket = (await router.invoke("workspace.readAttachmentThumbnail", [
		{ path: bracketImg, sessionId: "sess-sec-1" },
	])) as WorkspaceImageThumbnail;
	expect(okBracket.mimeType).toBe("image/png");

	// Ancestor symlink in historical message must NEVER authorize real target
	await expect(
		router.invoke("workspace.readAttachmentThumbnail", [{ path: secretImg, sessionId: "sess-sec-1" }]),
	).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });

	// Encoded dot-dot in file:// URI fails closed
	await expect(
		router.invoke("workspace.readAttachmentThumbnail", [
			{ path: `file://${dir}/%2e%2e/${secretImg.split("/").slice(-2).join("/")}` },
		]),
	).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
});

it("blocks spoofed cwd, relative Path B symlinks, symlinked cwd, and cross-ctx WeakMap leaks", async () => {
	const { ws, outside, router } = await makeFixture();
	const { router: otherRouter } = await makeFixture();
	const sub = join(ws, "sub");
	await mkdir(sub, { recursive: true });
	const [wsImg, outImg] = [join(sub, "real.png"), join(outside, "picked.png")];
	await Promise.all([writeFile(wsImg, TINY_PNG), writeFile(outImg, TINY_PNG)]);
	await symlink(wsImg, join(ws, "in-sym.png"));
	await symlink(sub, join(ws, "in-dir-sym"));

	for (const badReq of [
		{ path: outImg, cwd: outside },
		{ path: "picked.png", cwd: outside },
		{ path: "picked.png", cwd: "/" },
		{ path: "in-sym.png", cwd: ws },
		{ path: "in-dir-sym/real.png", cwd: ws },
		{ path: "real.png", cwd: join(ws, "in-dir-sym") },
	]) {
		await expect(router.invoke("workspace.readAttachmentThumbnail", [badReq])).rejects.toMatchObject({
			code: "ATTACHMENT_UNREADABLE",
		});
	}

	const okRel = (await router.invoke("workspace.readAttachmentThumbnail", [
		{ path: "sub/real.png", cwd: ws },
	])) as WorkspaceImageThumbnail;
	expect(okRel.mimeType).toBe("image/png");

	// Cross-ctx isolation: picking on router must never authorize otherRouter
	await router.invoke("workspace.pickAttachment", [outImg]);
	await expect(
		otherRouter.invoke("workspace.readAttachmentThumbnail", [{ path: outImg }]),
	).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
});

it("blocks consecutive-slash sensitive paths, sanitizes EACCES open errors, and invalidates cache on replacement", async () => {
	for (const [p, plat] of [
		["//etc/passwd", "darwin"],
		["///private/etc/hosts", "darwin"],
		["/Users/a/Library//Keychains/login.keychain-db", "darwin"],
		["C://Windows/System32/cmd.exe", "win32"],
	] as const) {
		expect(() => assertAllowedAttachmentLocation(p, plat, { SystemRoot: "C:\\Windows" })).toThrow();
	}

	const { ws, router } = await makeFixture();
	const imgPath = join(ws, "swap.png");
	await writeFile(imgPath, TINY_PNG);
	const first = (await router.invoke("workspace.readAttachmentThumbnail", [
		{ path: imgPath, cwd: ws, maxWidth: 160 },
	])) as WorkspaceImageThumbnail;
	await writeFile(imgPath, TINY_PNG_ALT);
	const second = (await router.invoke("workspace.readAttachmentThumbnail", [
		{ path: imgPath, cwd: ws, maxWidth: 160 },
	])) as WorkspaceImageThumbnail;
	expect(second.dataUrl).not.toBe(first.dataUrl);

	if (process.platform !== "win32" && process.getuid?.() !== 0) {
		const locked = join(ws, "locked.png");
		await writeFile(locked, TINY_PNG);
		await chmod(locked, 0o000);
		try {
			const err = (await router
				.invoke("workspace.readAttachmentThumbnail", [{ path: locked, cwd: ws }])
				.catch((e: unknown) => e)) as { code?: string; message?: string };
			expect(err.code).toBe("INVALID_FILE");
			expect(err.message ?? "").not.toContain(ws);
			expect(err.message ?? "").not.toMatch(/EACCES|ENOENT/i);
		} finally {
			await chmod(locked, 0o600);
		}
	}
});
