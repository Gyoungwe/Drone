import { execFile } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { WorkspaceCopyImageResult, WorkspaceRevealResult } from "@gyoungwe/drone-contracts/nsh-protocol";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import { detectRasterMagic, MAX_RASTER_BYTES, openVerifiedRegularImage } from "./workspace-image-thumbnail";
import {
	hasUnsafeControlChars,
	matchesCanonicalOrDarwinAlias,
	normalizeWorkspacePathInput,
	parseWorkspaceReadArgs,
	pickUniqueActiveWorkspaceRoot,
} from "./workspace-path-resolve";

const OS_ACTION_TIMEOUT_MS = 10_000;
const DARWIN_CLIPBOARD_PNG_SCRIPT =
	"set the clipboard to (read (POSIX file (item 1 of argv)) as «class PNGf»)";
const WIN32_CLIPBOARD_IMAGE_SCRIPT =
	"Add-Type -AssemblyName System.Windows.Forms; $img = [System.Drawing.Image]::FromFile($env:DRONE_CLIPBOARD_IMAGE_PATH); try { [System.Windows.Forms.Clipboard]::SetImage($img) } finally { $img.Dispose() }";

export interface OsExecOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly input?: Buffer;
	readonly timeout?: number;
}

export type OsExecFn = (file: string, args: readonly string[], options?: OsExecOptions) => Promise<void>;

export type ResolveReadPathFn = (ctx: NshHostContext, rawPath: unknown, rawCwd?: unknown) => Promise<string>;

export interface WorkspaceOsActionOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly openImage?: typeof openVerifiedRegularImage;
	readonly platform?: NodeJS.Platform;
	readonly runExec?: OsExecFn;
}

function defaultRunExec(file: string, args: readonly string[], options?: OsExecOptions): Promise<void> {
	return new Promise((resolvePromise, reject) => {
		const child = execFile(
			file,
			[...args],
			{
				timeout: options?.timeout ?? OS_ACTION_TIMEOUT_MS,
				...(options?.env ? { env: options.env } : {}),
			},
			(err) => {
				if (err) reject(err);
				else resolvePromise();
			},
		);
		if (options?.input && child.stdin) {
			child.stdin.on("error", () => undefined);
			child.stdin.end(options.input);
		}
	});
}

function resolveUnresolvedLeafPath(
	ctx: NshHostContext,
	rawInput: unknown,
	rawCwd?: unknown,
): string | undefined {
	const parsed = parseWorkspaceReadArgs(rawInput, rawCwd);
	const candidate = normalizeWorkspacePathInput(parsed.path);
	if (isAbsolute(candidate)) return resolve(candidate);
	if (parsed.cwd !== undefined) {
		return resolve(normalizeWorkspacePathInput(parsed.cwd), candidate);
	}
	const uniqueRoot = pickUniqueActiveWorkspaceRoot(ctx.workspaceRoots);
	return uniqueRoot ? resolve(uniqueRoot, candidate) : undefined;
}

function assertNotUnresolvedSymlink(
	ctx: NshHostContext,
	rawInput: unknown,
	rawCwd: unknown,
	canonical: string,
	errorCode: "INVALID_PATH" | "INVALID_FILE",
): void {
	const unresolved = resolveUnresolvedLeafPath(ctx, rawInput, rawCwd);
	if (!unresolved) return;
	const rawInfo = lstatSync(unresolved, { throwIfNoEntry: false });
	if (rawInfo?.isSymbolicLink() || !matchesCanonicalOrDarwinAlias(unresolved, canonical, foldPath)) {
		throw new NshHostError(errorCode, "Symlink targets are not supported");
	}
}

async function revealOnPlatform(
	canonical: string,
	isDirectory: boolean,
	platform: NodeJS.Platform,
	runExec: OsExecFn,
): Promise<void> {
	if (platform === "darwin") {
		await runExec("/usr/bin/open", ["-R", canonical], { timeout: OS_ACTION_TIMEOUT_MS });
		return;
	}
	if (platform === "win32") {
		if (canonical.includes('"') || canonical.includes(",") || hasUnsafeControlChars(canonical)) {
			throw new NshHostError("INVALID_PATH", "Path contains unsupported characters for Explorer");
		}
		await runExec("explorer.exe", [`/select,${canonical}`], { timeout: OS_ACTION_TIMEOUT_MS });
		return;
	}
	if (platform === "linux") {
		const targetDir = isDirectory ? canonical : dirname(canonical);
		await runExec("xdg-open", [targetDir], { timeout: OS_ACTION_TIMEOUT_MS });
		return;
	}
	throw new NshHostError("UNSUPPORTED_PLATFORM", `revealInFolder is not supported on ${platform}`);
}

async function copyImageDarwin(canonical: string, isPng: boolean, runExec: OsExecFn): Promise<void> {
	const copyPng = (pngPath: string) =>
		runExec(
			"/usr/bin/osascript",
			["-e", "on run argv", "-e", DARWIN_CLIPBOARD_PNG_SCRIPT, "-e", "end run", "--", pngPath],
			{ timeout: OS_ACTION_TIMEOUT_MS },
		);
	if (isPng) {
		await copyPng(canonical);
		return;
	}
	const tmpDir = mkdtempSync(join(tmpdir(), "drone-copy-img-"));
	try {
		chmodSync(tmpDir, 0o700);
		const tmpPng = join(tmpDir, "clipboard.png");
		await runExec("/usr/bin/sips", ["-s", "format", "png", canonical, "--out", tmpPng], {
			timeout: OS_ACTION_TIMEOUT_MS,
		});
		await copyPng(tmpPng);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

async function copyImageOnPlatform(
	canonical: string,
	buf: Buffer,
	mime: string,
	platform: NodeJS.Platform,
	runExec: OsExecFn,
	env: NodeJS.ProcessEnv,
): Promise<void> {
	if (platform === "darwin") {
		await copyImageDarwin(canonical, mime === "image/png", runExec);
		return;
	}
	if (platform === "win32") {
		await runExec(
			"powershell.exe",
			["-NoProfile", "-NonInteractive", "-STA", "-Command", WIN32_CLIPBOARD_IMAGE_SCRIPT],
			{ env: { ...env, DRONE_CLIPBOARD_IMAGE_PATH: canonical }, timeout: OS_ACTION_TIMEOUT_MS },
		);
		return;
	}
	if (platform === "linux") {
		if (env.WAYLAND_DISPLAY) {
			await runExec("wl-copy", ["--type", mime], { input: buf, timeout: OS_ACTION_TIMEOUT_MS });
		} else {
			await runExec("xclip", ["-selection", "clipboard", "-t", mime, "-i", canonical], {
				timeout: OS_ACTION_TIMEOUT_MS,
			});
		}
		return;
	}
	throw new NshHostError("UNSUPPORTED_PLATFORM", `copyImage is not supported on ${platform}`);
}

export function createWorkspaceOsHandlers(
	ctx: NshHostContext,
	resolvePath: ResolveReadPathFn,
	options?: WorkspaceOsActionOptions,
): Record<string, RpcHandler> {
	const platform = options?.platform ?? process.platform;
	const runExec = options?.runExec ?? defaultRunExec;
	const openImage = options?.openImage ?? openVerifiedRegularImage;
	const env = options?.env ?? process.env;

	return {
		"workspace.revealInFolder": async (rawInput, rawCwd): Promise<WorkspaceRevealResult> => {
			const canonical = await resolvePath(ctx, rawInput, rawCwd);
			if (hasUnsafeControlChars(canonical)) {
				throw new NshHostError("INVALID_PATH", "Invalid workspace path");
			}
			assertNotUnresolvedSymlink(ctx, rawInput, rawCwd, canonical, "INVALID_PATH");
			const info = lstatSync(canonical, { throwIfNoEntry: false });
			if (!info) {
				throw new NshHostError("NOT_FOUND", "Target path does not exist");
			}
			if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
				throw new NshHostError("INVALID_PATH", "Target must be a regular file or directory");
			}
			await revealOnPlatform(canonical, info.isDirectory(), platform, runExec);
			return { ok: true, path: canonical };
		},

		"workspace.copyImage": async (rawInput, rawCwd): Promise<WorkspaceCopyImageResult> => {
			const canonical = await resolvePath(ctx, rawInput, rawCwd);
			if (hasUnsafeControlChars(canonical)) {
				throw new NshHostError("INVALID_PATH", "Invalid workspace path");
			}
			assertNotUnresolvedSymlink(ctx, rawInput, rawCwd, canonical, "INVALID_FILE");
			const { buf } = await openImage(canonical, MAX_RASTER_BYTES);
			const mime = detectRasterMagic(buf);
			if (!mime) {
				throw new NshHostError("INVALID_FILE", "Unsupported or invalid raster image");
			}
			await copyImageOnPlatform(canonical, buf, mime, platform, runExec, env);
			return { ok: true, mimeType: mime };
		},
	};
}
