import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { droneDir } from "../../storage/drone-dir";
import { isAllowedMobileRpc } from "../mobile-gateway/policy";
import { type NshHostContext, NshHostError } from "../types";
import { resolveReadFilePath } from "./workspace";
import { createWorkspaceOsHandlers, type OsExecFn, type OsExecOptions } from "./workspace-os-actions";

const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const TINY_WEBP = Buffer.from([
	0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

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
	const dir = mkdtempSync(join(tmpdir(), "drone-os-actions-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createFixture() {
	const root = realpathSync.native(makeTmpDir());
	const ws = join(root, "ws");
	const vault = join(root, "vault");
	const outside = join(root, "outside");
	const agent = join(ws, ".pi");
	mkdirSync(ws, { recursive: true });
	mkdirSync(vault, { recursive: true });
	mkdirSync(outside, { recursive: true });
	mkdirSync(agent, { recursive: true });

	const nshDir = join(droneDir(agent), "nsh");
	mkdirSync(nshDir, { recursive: true });
	const vaultKey = `vaults-${createHash("sha256").update(ws).digest("hex")}.json`;
	writeFileSync(
		join(nshDir, vaultKey),
		JSON.stringify([{ id: "v1", name: "Vault", path: vault, active: true }]),
	);

	const ctx: NshHostContext = {
		backend: {},
		agentDir: agent,
		defaultCwd: ws,
		workspaceRoots: new Set([ws]),
		emitEvent: () => undefined,
	};
	return { root, ws, vault, outside, agent, ctx };
}

interface ExecCall {
	file: string;
	args: readonly string[];
	options?: OsExecOptions;
}

function makeExecSpy(impl?: OsExecFn) {
	const calls: ExecCall[] = [];
	const spy: OsExecFn = vi.fn(async (file, args, options) => {
		calls.push({ file, args, options });
		if (impl) await impl(file, args, options);
	});
	return { calls, spy };
}

async function invoke(
	handlers: Record<string, (...args: unknown[]) => Promise<unknown> | unknown>,
	method: string,
	...args: unknown[]
) {
	const fn = handlers[method];
	if (!fn) throw new Error(`Missing handler ${method}`);
	return fn(...args);
}

it("revealInFolder reveals workspace and bound Vault files on darwin with fixed argv", async () => {
	const { ws, vault, ctx } = createFixture();
	const wsFile = join(ws, "figure 1 $(id) `uname` 'q'.png");
	const vaultFile = join(vault, "ref.png");
	writeFileSync(wsFile, TINY_PNG);
	writeFileSync(vaultFile, TINY_PNG);

	const { calls, spy } = makeExecSpy();
	const handlers = createWorkspaceOsHandlers(ctx, resolveReadFilePath, {
		platform: "darwin",
		runExec: spy,
	});

	const res1 = await invoke(handlers, "workspace.revealInFolder", {
		path: "figure 1 $(id) `uname` 'q'.png",
		cwd: ws,
	});
	expect(res1).toEqual({ ok: true, path: wsFile });
	expect(calls[0]?.file).toBe("/usr/bin/open");
	expect(calls[0]?.args).toEqual(["-R", wsFile]);

	const res2 = await invoke(handlers, "workspace.revealInFolder", vaultFile);
	expect(res2).toEqual({ ok: true, path: vaultFile });
	expect(calls[1]?.args).toEqual(["-R", vaultFile]);
});

it("revealInFolder uses fixed argv on win32 and linux and rejects quotes on win32", async () => {
	const { ws, ctx } = createFixture();
	const subDir = join(ws, "plots");
	mkdirSync(subDir);
	const file = join(subDir, "chart $(whoami).png");
	const badWinFiles =
		process.platform === "win32" ? [join(ws, "a,b.png")] : [join(ws, 'bad"name.png'), join(ws, "a,b.png")];
	writeFileSync(file, TINY_PNG);
	for (const p of badWinFiles) writeFileSync(p, TINY_PNG);

	const winSpy = makeExecSpy();
	const winHandlers = createWorkspaceOsHandlers(ctx, resolveReadFilePath, {
		platform: "win32",
		runExec: winSpy.spy,
	});
	await expect(invoke(winHandlers, "workspace.revealInFolder", file)).resolves.toEqual({
		ok: true,
		path: file,
	});
	expect(winSpy.calls[0]?.file).toBe("explorer.exe");
	expect(winSpy.calls[0]?.args).toEqual([`/select,${file}`]);
	for (const p of badWinFiles)
		await expect(invoke(winHandlers, "workspace.revealInFolder", p)).rejects.toMatchObject({
			code: "INVALID_PATH",
		});

	const linuxSpy = makeExecSpy();
	const linuxHandlers = createWorkspaceOsHandlers(ctx, resolveReadFilePath, {
		platform: "linux",
		runExec: linuxSpy.spy,
	});
	await invoke(linuxHandlers, "workspace.revealInFolder", file);
	expect(linuxSpy.calls[0]?.file).toBe("xdg-open");
	expect(linuxSpy.calls[0]?.args).toEqual([subDir]);
	await invoke(linuxHandlers, "workspace.revealInFolder", subDir);
	expect(linuxSpy.calls[1]?.args).toEqual([subDir]);
});

it("revealInFolder rejects missing files, symlinks, .pi private paths, and outside paths", async () => {
	const { ws, outside, agent, ctx } = createFixture();
	const realFile = join(ws, "real.png");
	const insideLink = join(ws, "link.png");
	const outsideFile = join(outside, "secret.png");
	const escapingLink = join(ws, "escape.png");
	const escapingDir = join(ws, "escape-dir");
	const privateFile = join(agent, "auth.json");
	writeFileSync(realFile, TINY_PNG);
	writeFileSync(outsideFile, TINY_PNG);
	writeFileSync(privateFile, "{}");
	const hasInside = trySymlinkFile(realFile, insideLink);
	const hasEscape = trySymlinkFile(outsideFile, escapingLink);
	symlinkSync(outside, escapingDir, DIR_LINK_TYPE);

	const { calls, spy } = makeExecSpy();
	const handlers = createWorkspaceOsHandlers(ctx, resolveReadFilePath, { platform: "darwin", runExec: spy });

	const cases: Array<[string, string]> = [
		[join(ws, "missing.png"), "NOT_FOUND"],
		...(hasInside ? [[insideLink, "INVALID_PATH"] as [string, string]] : []),
		...(hasEscape ? [[escapingLink, "PATH_OUTSIDE_WORKSPACE"] as [string, string]] : []),
		[join(escapingDir, "secret.png"), "PATH_OUTSIDE_WORKSPACE"],
		[outsideFile, "PATH_OUTSIDE_WORKSPACE"],
		[privateFile, "PRIVATE_PATH"],
	];
	for (const [target, code] of cases) {
		await expect(invoke(handlers, "workspace.revealInFolder", target)).rejects.toMatchObject({ code });
	}
	expect(calls).toHaveLength(0);
});

it("copyImage copies PNG directly on darwin via osascript argv with special chars uninterpolated", async () => {
	const { ws, ctx } = createFixture();
	const pngPath = join(ws, process.platform === "win32" ? "fig '1' $(id).png" : 'fig "1" $(id) `ls`.png');
	writeFileSync(pngPath, TINY_PNG);

	const { calls, spy } = makeExecSpy();
	const handlers = createWorkspaceOsHandlers(ctx, resolveReadFilePath, {
		platform: "darwin",
		runExec: spy,
	});

	const res = await invoke(handlers, "workspace.copyImage", { path: pngPath });
	expect(res).toEqual({ ok: true, mimeType: "image/png" });
	expect(calls).toHaveLength(1);
	expect(calls[0]?.file).toBe("/usr/bin/osascript");
	expect(calls[0]?.args.slice(0, -1)).toEqual([
		"-e",
		"on run argv",
		"-e",
		"set the clipboard to (read (POSIX file (item 1 of argv)) as «class PNGf»)",
		"-e",
		"end run",
		"--",
	]);
	expect(calls[0]?.args.at(-1)).toBe(pngPath);
});

it("copyImage converts JPEG and WebP via sips in a 0o700 temp dir and cleans up even on error", async () => {
	const { ws, ctx } = createFixture();
	const jpgPath = join(ws, "photo.jpg");
	const webpPath = join(ws, "plot.webp");
	writeFileSync(jpgPath, TINY_JPEG);
	writeFileSync(webpPath, TINY_WEBP);

	let capturedTmpDir = "";
	let capturedMode = 0;
	const { calls, spy } = makeExecSpy(async (file, args) => {
		if (file === "/usr/bin/sips") {
			const outPath = args[args.indexOf("--out") + 1];
			if (outPath) {
				capturedTmpDir = dirname(outPath);
				capturedMode = statSync(capturedTmpDir).mode & 0o777;
			}
		}
	});
	const handlers = createWorkspaceOsHandlers(ctx, resolveReadFilePath, {
		platform: "darwin",
		runExec: spy,
	});

	await expect(invoke(handlers, "workspace.copyImage", jpgPath)).resolves.toEqual({
		ok: true,
		mimeType: "image/jpeg",
	});
	expect(calls[0]?.file).toBe("/usr/bin/sips");
	expect(calls[0]?.args.slice(0, 5)).toEqual(["-s", "format", "png", jpgPath, "--out"]);
	expect(calls[1]?.file).toBe("/usr/bin/osascript");
	expect(calls[1]?.args.at(-1)).toBe(calls[0]?.args[5]);
	if (process.platform !== "win32") expect(capturedMode).toBe(0o700);
	expect(existsSync(capturedTmpDir)).toBe(false);

	let failedTmpDir = "";
	const failingSpy = makeExecSpy(async (file, args) => {
		if (file === "/usr/bin/sips") {
			const outPath = args[5];
			if (outPath) failedTmpDir = dirname(outPath);
			throw new Error("sips failed");
		}
	});
	const failingHandlers = createWorkspaceOsHandlers(ctx, resolveReadFilePath, {
		platform: "darwin",
		runExec: failingSpy.spy,
	});
	await expect(invoke(failingHandlers, "workspace.copyImage", webpPath)).rejects.toThrow("sips failed");
	expect(failedTmpDir).not.toBe("");
	expect(existsSync(failedTmpDir)).toBe(false);
});

it("copyImage passes image path via env on win32 and uses wl-copy or xclip on linux", async () => {
	const { ws, ctx } = createFixture();
	const pngPath = join(ws, "fig $(evil).png");
	writeFileSync(pngPath, TINY_PNG);

	const winSpy = makeExecSpy();
	const winHandlers = createWorkspaceOsHandlers(ctx, resolveReadFilePath, {
		platform: "win32",
		runExec: winSpy.spy,
		env: { PATH: "C:\\Windows" },
	});
	await expect(invoke(winHandlers, "workspace.copyImage", pngPath)).resolves.toEqual({
		ok: true,
		mimeType: "image/png",
	});
	expect(winSpy.calls[0]?.file).toBe("powershell.exe");
	expect(winSpy.calls[0]?.args.join(" ")).not.toContain(pngPath);
	expect(winSpy.calls[0]?.options?.env?.DRONE_CLIPBOARD_IMAGE_PATH).toBe(pngPath);

	const waylandSpy = makeExecSpy();
	const waylandHandlers = createWorkspaceOsHandlers(ctx, resolveReadFilePath, {
		platform: "linux",
		runExec: waylandSpy.spy,
		env: { WAYLAND_DISPLAY: "wayland-0" },
	});
	await invoke(waylandHandlers, "workspace.copyImage", pngPath);
	expect(waylandSpy.calls[0]?.file).toBe("wl-copy");
	expect(waylandSpy.calls[0]?.args).toEqual(["--type", "image/png"]);
	expect(waylandSpy.calls[0]?.options?.input).toEqual(TINY_PNG);

	const x11Spy = makeExecSpy();
	const x11Handlers = createWorkspaceOsHandlers(ctx, resolveReadFilePath, {
		platform: "linux",
		runExec: x11Spy.spy,
		env: {},
	});
	await invoke(x11Handlers, "workspace.copyImage", pngPath);
	expect(x11Spy.calls[0]?.file).toBe("xclip");
	expect(x11Spy.calls[0]?.args).toEqual(["-selection", "clipboard", "-t", "image/png", "-i", pngPath]);
});

it("copyImage rejects fake images, SVGs, >20 MiB files, symlinks, TOCTOU, .pi, and outside paths", async () => {
	const { ws, outside, agent, ctx } = createFixture();
	const fakePng = join(ws, "fake.png");
	const svgFile = join(ws, "plot.svg");
	const hugePng = join(ws, "huge.png");
	const realPng = join(ws, "real.png");
	const symPng = join(ws, "sym.png");
	const outsidePng = join(outside, "out.png");
	const privatePng = join(agent, "secret.png");

	writeFileSync(fakePng, "not a real png");
	writeFileSync(svgFile, "<svg xmlns='http://www.w3.org/2000/svg'><rect width='1' height='1'/></svg>");
	writeFileSync(hugePng, TINY_PNG);
	truncateSync(hugePng, 20 * 1024 * 1024 + 1);
	writeFileSync(realPng, TINY_PNG);
	const hasSymPng = trySymlinkFile(realPng, symPng);
	writeFileSync(outsidePng, TINY_PNG);
	writeFileSync(privatePng, TINY_PNG);

	const { calls, spy } = makeExecSpy();
	const handlers = createWorkspaceOsHandlers(ctx, resolveReadFilePath, { platform: "darwin", runExec: spy });

	for (const badPath of [fakePng, svgFile, hugePng, ...(hasSymPng ? [symPng] : [])]) {
		await expect(invoke(handlers, "workspace.copyImage", badPath)).rejects.toMatchObject({
			code: "INVALID_FILE",
		});
	}
	await expect(invoke(handlers, "workspace.copyImage", outsidePng)).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	await expect(invoke(handlers, "workspace.copyImage", privatePng)).rejects.toMatchObject({
		code: "PRIVATE_PATH",
	});

	const toctouHandlers = createWorkspaceOsHandlers(ctx, resolveReadFilePath, {
		platform: "darwin",
		runExec: spy,
		openImage: async () => {
			throw new NshHostError("INVALID_FILE", "Target image changed or exceeds size limit");
		},
	});
	await expect(invoke(toctouHandlers, "workspace.copyImage", realPng)).rejects.toMatchObject({
		code: "INVALID_FILE",
	});
	expect(calls).toHaveLength(0);
});

it("blocks both OS action RPCs on mobile gateway in readonly and collaborate modes", () => {
	for (const method of ["workspace.revealInFolder", "workspace.copyImage"]) {
		expect(isAllowedMobileRpc("readonly", method)).toBe(false);
		expect(isAllowedMobileRpc("collaborate", method)).toBe(false);
	}
});

it("rejects intermediate symlink dirs and handles leading-dash and control-char paths", async () => {
	const { ws, ctx } = createFixture();
	const realDir = join(ws, "realdir");
	const symDir = join(ws, "symdir");
	const dashPng = join(ws, "-rf --out.png");
	mkdirSync(realDir, { recursive: true });
	writeFileSync(join(realDir, "fig.png"), TINY_PNG);
	symlinkSync(realDir, symDir, DIR_LINK_TYPE);
	writeFileSync(dashPng, TINY_PNG);
	const { calls, spy } = makeExecSpy();
	const h = createWorkspaceOsHandlers(ctx, resolveReadFilePath, { platform: "darwin", runExec: spy });

	for (const [m, p, code] of [
		["workspace.revealInFolder", join(symDir, "fig.png"), "INVALID_PATH"],
		["workspace.copyImage", join(symDir, "fig.png"), "INVALID_FILE"],
		["workspace.revealInFolder", join(ws, "bad\n$(id).png"), "INVALID_PATH"],
		["workspace.copyImage", join(ws, "bad\0.png"), "INVALID_PATH"],
	] as const) {
		await expect(invoke(h, m, p)).rejects.toMatchObject({ code });
	}
	expect(calls).toHaveLength(0);
	expect(await invoke(h, "workspace.revealInFolder", dashPng)).toEqual({ ok: true, path: dashPng });
	expect(calls[0]?.args).toEqual(["-R", dashPng]);
	expect(await invoke(h, "workspace.copyImage", dashPng)).toEqual({ ok: true, mimeType: "image/png" });
	expect(calls[1]?.args.at(-1)).toBe(dashPng);
});
