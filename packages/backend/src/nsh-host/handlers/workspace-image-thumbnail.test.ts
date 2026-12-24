import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { droneDir } from "../../storage/drone-dir";
import type { NshHostContext, WorkspaceImageThumbnail } from "../types";
import { createWorkspaceHandlers } from "./workspace";
import { clearImageThumbnailCache } from "./workspace-image-thumbnail";

// Minimal valid 1x1 PNG
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
// Minimal valid 1x1 GIF89a
const TINY_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

const tempDirs: string[] = [];
const DIR_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";
function trySymlinkFile(target: string, linkPath: string): boolean {
	try {
		symlinkSync(target, linkPath, "file");
		return true;
	} catch (error) {
		if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return false;
		throw error;
	}
}
function makeTmpDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "drone-thumb-test-")));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	clearImageThumbnailCache();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTestCtx(workspaceDir: string, agentDir: string): NshHostContext {
	return {
		backend: {},
		agentDir,
		defaultCwd: workspaceDir,
		workspaceRoots: new Set([workspaceDir]),
		emitEvent: () => undefined,
	};
}

async function callHandler(
	handlers: Record<string, (...args: unknown[]) => Promise<unknown> | unknown>,
	method: string,
	...args: unknown[]
): Promise<unknown> {
	const fn = handlers[method];
	if (!fn) throw new Error(`Missing handler ${method}`);
	return fn(...args);
}

it("reads valid PNG and GIF magic bytes with dimensions and caches repeat calls", async () => {
	const root = makeTmpDir();
	const ws = join(root, "ws");
	const agent = join(root, "agent");
	mkdirSync(ws, { recursive: true });
	mkdirSync(agent, { recursive: true });
	const pngPath = join(ws, "fig1.png");
	const gifPath = join(ws, "anim.gif");
	writeFileSync(pngPath, TINY_PNG);
	writeFileSync(gifPath, TINY_GIF);

	const handlers = createWorkspaceHandlers(createTestCtx(ws, agent));
	const res1 = (await callHandler(handlers, "workspace.readImageThumbnail", {
		path: "fig1.png",
		cwd: ws,
		maxWidth: 400,
	})) as WorkspaceImageThumbnail;
	expect(res1.mimeType).toBe("image/png");
	expect(res1.width).toBe(1);
	expect(res1.height).toBe(1);
	expect(res1.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
	expect(res1.isThumbnail).toBe(false);

	const res2 = (await callHandler(handlers, "workspace.readImageThumbnail", {
		path: pngPath,
		maxWidth: 400,
	})) as WorkspaceImageThumbnail;
	expect(res2).toBe(res1);

	const gifRes = (await callHandler(
		handlers,
		"workspace.readImageThumbnail",
		gifPath,
	)) as WorkspaceImageThumbnail;
	expect(gifRes.mimeType).toBe("image/gif");
	expect(gifRes.width).toBe(1);
	expect(gifRes.height).toBe(1);
});

it("rejects spoofed magic bytes, symlink escapes, private agent dir, and invalid maxWidth", async () => {
	const root = makeTmpDir();
	const ws = join(root, "ws");
	const outside = join(root, "outside");
	const agent = join(root, "agent");
	mkdirSync(ws, { recursive: true });
	mkdirSync(outside, { recursive: true });
	mkdirSync(agent, { recursive: true });

	const spoofed = join(ws, "fake.png");
	writeFileSync(spoofed, "not a png at all");
	const secretPng = join(outside, "secret.png");
	writeFileSync(secretPng, TINY_PNG);
	const escapedLink = join(ws, "escape.png");
	const hasFileLink = trySymlinkFile(secretPng, escapedLink);
	const escapedDir = join(ws, "escape-dir");
	symlinkSync(outside, escapedDir, DIR_LINK_TYPE);
	const agentPng = join(agent, "private.png");
	writeFileSync(agentPng, TINY_PNG);

	const handlers = createWorkspaceHandlers(createTestCtx(ws, agent));
	await expect(callHandler(handlers, "workspace.readImageThumbnail", spoofed)).rejects.toThrow(
		/magic bytes/i,
	);
	if (hasFileLink) {
		await expect(callHandler(handlers, "workspace.readImageThumbnail", escapedLink)).rejects.toThrow(
			/outside/i,
		);
	}
	await expect(
		callHandler(handlers, "workspace.readImageThumbnail", join(escapedDir, "secret.png")),
	).rejects.toThrow(/outside/i);
	await expect(
		callHandler(handlers, "workspace.readImageThumbnail", { path: agentPng, cwd: agent }),
	).rejects.toThrow(/outside|private/i);
	await expect(
		callHandler(handlers, "workspace.readImageThumbnail", { path: spoofed, maxWidth: -10 }),
	).rejects.toThrow(/maxWidth/i);
});

it("sanitizes SVG scripts and event handlers while rejecting non-SVG files with .svg extension", async () => {
	const root = makeTmpDir();
	const ws = join(root, "ws");
	const agent = join(root, "agent");
	mkdirSync(ws, { recursive: true });
	mkdirSync(agent, { recursive: true });

	const svgPath = join(ws, "plot.svg");
	writeFileSync(
		svgPath,
		`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>evil()</script><a href="javascript:alert(2)"><rect width="10" height="10"/></a></svg>`,
	);
	const fakeSvg = join(ws, "fake.svg");
	writeFileSync(fakeSvg, "<html><body>not svg</body></html>");

	const handlers = createWorkspaceHandlers(createTestCtx(ws, agent));
	const res = (await callHandler(
		handlers,
		"workspace.readImageThumbnail",
		svgPath,
	)) as WorkspaceImageThumbnail;
	expect(res.mimeType).toBe("image/svg+xml");
	const decoded = Buffer.from(res.dataUrl.replace("data:image/svg+xml;base64,", ""), "base64").toString(
		"utf8",
	);
	expect(decoded).not.toContain("<script");
	expect(decoded).not.toContain("onload=");
	expect(decoded).not.toContain("javascript:");
	expect(decoded).toContain("<rect");
	await expect(callHandler(handlers, "workspace.readImageThumbnail", fakeSvg)).rejects.toThrow(/valid SVG/i);
});

it("rejects SVG DOCTYPE internal subsets and sanitizes hostile SVG payloads", async () => {
	const root = makeTmpDir();
	const ws = join(root, "ws");
	const agent = join(root, "agent");
	mkdirSync(ws, { recursive: true });
	mkdirSync(agent, { recursive: true });
	const handlers = createWorkspaceHandlers(createTestCtx(ws, agent));

	const xxeSvg = join(ws, "xxe.svg");
	writeFileSync(xxeSvg, '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg/>');
	await expect(callHandler(handlers, "workspace.readImageThumbnail", xxeSvg)).rejects.toThrow(/DOCTYPE/i);

	const hostileSvg = join(ws, "hostile.svg");
	writeFileSync(
		hostileSvg,
		[
			`<!DOCTYPE svg>`,
			`<svg/onload=alert(1) xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">`,
			`<defs><linearGradient id="g1"/></defs>`,
			`<scr<script></script>ipt>alert(2)</script >`,
			`<foreignObject><body onload="alert(3)"/></foreignObject >`,
			`<animate attributeName="href" to="javascript:alert(4)"/>`,
			`<use xlink:href="data:image/svg+xml;base64,PHN2Zy8+"/>`,
			`<a href="&#106;avascript:alert(5)" style="background:url(https://evil.example/t.png)">`,
			`<rect fill="url(#g1)" width="8" height="8"/>`,
			`</a><a href=javascript:alert(6)><use href="#g1"/></a>`,
			`<style>@import url(https://evil.example/x.css); rect { fill: url(#g1); }</style>`,
			`</svg>`,
		].join(""),
	);
	const hostileRes = (await callHandler(
		handlers,
		"workspace.readImageThumbnail",
		hostileSvg,
	)) as WorkspaceImageThumbnail;
	const hostileDecoded = Buffer.from(
		hostileRes.dataUrl.replace("data:image/svg+xml;base64,", ""),
		"base64",
	).toString("utf8");
	expect(hostileDecoded).not.toMatch(/<!DOCTYPE|<!ENTITY|<script|<foreignObject|<animate/i);
	expect(hostileDecoded).not.toMatch(/onload|javascript:|data:image\/svg|evil\.example|@import/i);
	expect(hostileDecoded).toContain('href="#g1"');
	expect(hostileDecoded).toContain("url(#g1)");
});

it("allows read-only access to bound Knowledge Vault files but blocks writes", async () => {
	const root = makeTmpDir();
	const ws = join(root, "ws");
	const vault = join(root, "vault");
	const agent = join(root, "agent");
	mkdirSync(ws, { recursive: true });
	mkdirSync(vault, { recursive: true });
	mkdirSync(agent, { recursive: true });

	const nshDir = join(droneDir(agent), "nsh");
	mkdirSync(nshDir, { recursive: true });
	const vaultKey = `vaults-${createHash("sha256").update(ws).digest("hex")}.json`;
	writeFileSync(
		join(nshDir, vaultKey),
		JSON.stringify([{ id: "v1", name: "Vault", path: vault, active: true }]),
	);

	const notePath = join(vault, "recipe.md");
	const figPath = join(vault, "ref.png");
	writeFileSync(notePath, "# Aesthetic Recipe");
	writeFileSync(figPath, TINY_PNG);

	const handlers = createWorkspaceHandlers(createTestCtx(ws, agent));
	await expect(callHandler(handlers, "workspace.readFile", notePath)).resolves.toBe("# Aesthetic Recipe");
	const thumb = (await callHandler(
		handlers,
		"workspace.readImageThumbnail",
		figPath,
	)) as WorkspaceImageThumbnail;
	expect(thumb.mimeType).toBe("image/png");
	await expect(callHandler(handlers, "workspace.writeFile", notePath, "overwrite")).rejects.toThrow(
		/outside/i,
	);
});
