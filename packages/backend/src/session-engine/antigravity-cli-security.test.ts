import { EventEmitter } from "node:events";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { buildAgySpawnSpec, killAgyProcessTree, safeUnlinkIsolatedFile } from "./antigravity-cli-helpers";
import {
	clearDroneAgyLogin,
	droneAntigravityDirs,
	extractAntigravityLoginUrl,
	runAntigravityCliLogin,
} from "./antigravity-cli-login";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "drone-agy-cli-sec-"));
	dirs.push(dir);
	return dir;
}

function makeFakeChild() {
	const child = new EventEmitter() as EventEmitter & {
		stdin: PassThrough;
		stdout: PassThrough;
		stderr: PassThrough;
		killed: boolean;
		kill: ReturnType<typeof vi.fn>;
	};
	child.stdin = new PassThrough();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.killed = false;
	child.kill = vi.fn(() => {
		child.killed = true;
		child.emit("close", 1);
		return true;
	});
	return child;
}

const VALID_URL =
	"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc123&prompt=consent";

it("rejects unsafe subArgs in buildAgySpawnSpec", () => {
	expect(() => buildAgySpawnSpec("C:\\agy\\agy.cmd", ["login&calc"], "win32", {})).toThrow(
		"Unsafe agy command argument",
	);
	expect(() => buildAgySpawnSpec("/usr/local/bin/agy", ["login\0bad"], "darwin", {})).toThrow(
		"Unsafe agy command argument",
	);
});

it("rejects non-https, control-char, whitespace/newline, credential, and forged URLs in extractAntigravityLoginUrl", () => {
	for (const bad of [
		VALID_URL.replace("https://", "http://"),
		"javascript:alert(1)",
		`${VALID_URL}\x00extra`,
		`${VALID_URL}&x=\x1b[31m`,
		`${VALID_URL}&x=\x7f`,
		`${VALID_URL}&x=\u2028bad`,
		`${VALID_URL} extra`,
		`${VALID_URL}#frag`,
		VALID_URL.replace("https://accounts.google.com", "https://user:pass@accounts.google.com"),
		VALID_URL.replace("antigravity.google%2Foauth-callback", "evil.example%2Foauth-callback"),
	]) {
		expect(extractAntigravityLoginUrl(bad)).toBeNull();
	}
});

it("aborts cleanly when pre-aborted or cancelled during pre-login logout without spawning agy login", async () => {
	const agentDir = await makeTempDir();
	const preAborted = new AbortController();
	preAborted.abort();
	const neverSpawn = vi.fn();
	await expect(
		runAntigravityCliLogin({
			agyBin: "/usr/local/bin/agy",
			agentDir,
			spawnFn: neverSpawn as never,
			interaction: { signal: preAborted.signal },
		}),
	).rejects.toThrow("Login cancelled");
	expect(neverSpawn).not.toHaveBeenCalled();

	const midLogoutAbort = new AbortController();
	const logoutChild = makeFakeChild();
	const spawnedArgs: string[][] = [];
	const spawnMidAbort = vi.fn((_cmd: string, args: string[]) => {
		spawnedArgs.push(args);
		queueMicrotask(() => midLogoutAbort.abort());
		return logoutChild as never;
	});
	await expect(
		runAntigravityCliLogin({
			agyBin: "/usr/local/bin/agy",
			agentDir,
			spawnFn: spawnMidAbort as never,
			interaction: { signal: midLogoutAbort.signal },
		}),
	).rejects.toThrow("Login cancelled");
	expect(spawnedArgs).toEqual([["logout"]]);
	expect(logoutChild.kill).toHaveBeenCalledWith("SIGTERM");
});

it("escalates SIGTERM to SIGKILL for stubborn children and skips already-exited children", async () => {
	const signals: string[] = [];
	const stubborn = new EventEmitter() as EventEmitter & {
		killed: boolean;
		exitCode: number | null;
		signalCode: NodeJS.Signals | null;
		kill: (sig: NodeJS.Signals) => boolean;
	};
	stubborn.killed = false;
	stubborn.exitCode = null;
	stubborn.signalCode = null;
	stubborn.kill = vi.fn((sig: NodeJS.Signals) => {
		signals.push(sig);
		stubborn.killed = true;
		if (sig === "SIGKILL") {
			stubborn.signalCode = "SIGKILL";
			stubborn.emit("exit", null, "SIGKILL");
			stubborn.emit("close", null, "SIGKILL");
		}
		return true;
	});
	killAgyProcessTree(stubborn as never, "darwin", 20);
	await vi.waitFor(() => expect(signals).toEqual(["SIGTERM", "SIGKILL"]));

	const exited = makeFakeChild() as ReturnType<typeof makeFakeChild> & {
		exitCode: number | null;
		pid: number;
	};
	exited.exitCode = 0;
	exited.pid = 999999;
	killAgyProcessTree(exited as never, "win32", 20);
	expect(exited.kill).not.toHaveBeenCalled();
});

it("refuses symlink traversal outside isolated directory and skips auth-named cache subdirectories", async () => {
	const outsideDir = await makeTempDir();
	const externalAccount = join(outsideDir, "google_accounts.json");
	const externalAuthCache = join(outsideDir, "auth-state.json");
	await writeFile(externalAccount, JSON.stringify({ active: "victim@example.com" }), "utf8");
	await writeFile(externalAuthCache, JSON.stringify({ secret: "keep" }), "utf8");

	const agentDir1 = await makeTempDir();
	const dirs1 = droneAntigravityDirs(agentDir1);
	await mkdir(dirs1.root, { recursive: true });
	await symlink(outsideDir, dirs1.geminiDir);
	await expect(clearDroneAgyLogin(agentDir1)).rejects.toThrow(/symlink/i);
	expect(existsSync(externalAccount)).toBe(true);

	const agentDir2 = await makeTempDir();
	const dirs2 = droneAntigravityDirs(agentDir2);
	await mkdir(dirs2.appDataDir, { recursive: true });
	await symlink(outsideDir, join(dirs2.appDataDir, "cache"));
	await expect(clearDroneAgyLogin(agentDir2)).rejects.toThrow(/symlink/i);
	expect(existsSync(externalAuthCache)).toBe(true);

	const agentDir3 = await makeTempDir();
	const dirs3 = droneAntigravityDirs(agentDir3);
	const cacheDir3 = join(dirs3.appDataDir, "cache");
	const authDirEntry = join(cacheDir3, "oauth-dir.json");
	await mkdir(authDirEntry, { recursive: true });
	const leafLink = join(dirs3.appDataDir, "antigravity-oauth-token");
	const regularToken = join(dirs3.appDataDir, "antigravity-oauth-token-unified");
	await symlink(externalAuthCache, leafLink);
	await writeFile(regularToken, JSON.stringify({ ok: true }), "utf8");

	await safeUnlinkIsolatedFile(dirs3.root, leafLink);
	await safeUnlinkIsolatedFile(dirs3.root, authDirEntry);
	expect(lstatSync(leafLink).isSymbolicLink()).toBe(true);
	expect(existsSync(externalAuthCache)).toBe(true);
	expect(existsSync(authDirEntry)).toBe(true);

	await clearDroneAgyLogin(agentDir3);
	expect(lstatSync(leafLink).isSymbolicLink()).toBe(true);
	expect(existsSync(externalAuthCache)).toBe(true);
	expect(existsSync(authDirEntry)).toBe(true);
	expect(existsSync(regularToken)).toBe(false);
});
