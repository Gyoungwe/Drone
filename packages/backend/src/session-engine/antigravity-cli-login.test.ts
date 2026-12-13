import { EventEmitter } from "node:events";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildDroneAgyEnv,
	buildLoginSpawnSpec,
	clearDroneAgyLogin,
	DRONE_AGY_CLI_LOGIN_MARKER,
	droneAntigravityDirs,
	extractAntigravityLoginUrl,
	formatAntigravityCliLoginError,
	hasDroneAgyLogin,
	runAntigravityCliLogin,
	validateAntigravityCallbackInput,
} from "./antigravity-cli-login";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "drone-agy-cli-login-"));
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

describe("antigravity-cli-login validators", () => {
	it("extracts valid Google OAuth callback URLs and rejects unexpected URLs", () => {
		expect(extractAntigravityLoginUrl(`  ${VALID_URL}  `)).toBe(VALID_URL);
		expect(extractAntigravityLoginUrl("Open this link in a browser:")).toBeNull();
		expect(
			extractAntigravityLoginUrl(
				"https://evil.example/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
			),
		).toBeNull();
	});

	it("validates raw authorization codes and antigravity.google callback URLs", () => {
		expect(validateAntigravityCallbackInput("4/0A-valid-code")).toBe("4/0A-valid-code");
		expect(
			validateAntigravityCallbackInput("https://antigravity.google/oauth-callback?code=4/0A-url-code"),
		).toBe("https://antigravity.google/oauth-callback?code=4/0A-url-code");
		expect(validateAntigravityCallbackInput("https://evil.example/callback?code=123")).toBeNull();
		expect(
			validateAntigravityCallbackInput("https://user:pass@antigravity.google/oauth-callback?code=123"),
		).toBeNull();
		expect(validateAntigravityCallbackInput("4/0A-bad\x7fcode")).toBeNull();
		expect(validateAntigravityCallbackInput("   ")).toBeNull();
	});

	it("maps known onboarding and OAuth error outputs to clear Chinese diagnostics without leaking secrets", () => {
		expect(formatAntigravityCliLoginError("Onboarding failed: ineligible")).toContain("Onboarding");
		expect(formatAntigravityCliLoginError("SUBSCRIPTION_REQUIRED")).toContain("订阅");
		expect(formatAntigravityCliLoginError("invalid_grant")).toContain("授权码");
		const leakyOutput = "error: invalid_grant ya29.SECRET_ACCESS_TOKEN code=4/0A_SECRET_CODE";
		const formatted = formatAntigravityCliLoginError(leakyOutput);
		expect(formatted).not.toContain("SECRET_ACCESS_TOKEN");
		expect(formatted).not.toContain("4/0A_SECRET_CODE");
	});
});

it("spawns agy login --no-browser in isolated Drone dirs, relays URL + pasted code, and returns OAuth marker", async () => {
	const agentDir = await makeTempDir();
	const child = makeFakeChild();
	let stdinData = "";
	child.stdin.on("data", (chunk: Buffer) => {
		stdinData += chunk.toString("utf8");
		if (stdinData.includes("\n")) {
			writeFileSync(join(droneAntigravityDirs(agentDir).appDataDir, "antigravity-oauth-token"), "{}");
			child.emit("close", 0);
		}
	});
	const spawnFn = vi.fn(() => {
		queueMicrotask(() => child.stdout.write(`Open this link:\n\n  ${VALID_URL}\n`));
		return child as never;
	});
	const events: Array<{ type: string; url?: string }> = [];
	const cred = await runAntigravityCliLogin({
		agyBin: "/usr/local/bin/agy",
		agentDir,
		spawnFn: spawnFn as never,
		interaction: {
			notify: (ev) => events.push(ev),
			prompt: async () => "4/0A-test-code",
		},
	});

	expect(cred).toMatchObject({
		type: "oauth",
		access: DRONE_AGY_CLI_LOGIN_MARKER,
		refresh: DRONE_AGY_CLI_LOGIN_MARKER,
	});
	expect(events.some((e) => e.type === "auth_url" && e.url === VALID_URL)).toBe(true);
	expect(stdinData).toBe("4/0A-test-code\n");
	const [cmd, args, opts] = spawnFn.mock.calls[0] as unknown as [
		string,
		string[],
		{ env: NodeJS.ProcessEnv },
	];
	expect(cmd).toBe("/usr/local/bin/agy");
	expect(args).toEqual(["login", "--no-browser"]);
	expect(opts.env.HOME).toBe(droneAntigravityDirs(agentDir).root);
	if (process.platform !== "win32")
		expect(
			statSync(join(droneAntigravityDirs(agentDir).appDataDir, "antigravity-oauth-token")).mode & 0o777,
		).toBe(0o600);
	expect(opts.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
	expect(opts.env.ANTIGRAVITY_APP_DATA_DIR).toBe(droneAntigravityDirs(agentDir).appDataDir);
	expect(buildDroneAgyEnv({}, agentDir).GEMINI_HOME).toBe(droneAntigravityDirs(agentDir).geminiDir);
});

it("restores stashed Drone token file when login fails or is cancelled", async () => {
	const agentDir = await makeTempDir();
	const { appDataDir } = droneAntigravityDirs(agentDir);
	await mkdir(appDataDir, { recursive: true });
	const tokenPath = join(appDataDir, "antigravity-oauth-token");
	await writeFile(tokenPath, JSON.stringify({ refresh_token: "old-token" }), "utf8");
	expect(hasDroneAgyLogin(agentDir)).toBe(true);

	const child = makeFakeChild();
	const spawnFn = vi.fn(() => {
		queueMicrotask(() => {
			child.stderr.write("Onboarding failed: ineligible\n");
			child.emit("close", 1);
		});
		return child as never;
	});

	await expect(
		runAntigravityCliLogin({
			agyBin: "/usr/local/bin/agy",
			agentDir,
			spawnFn: spawnFn as never,
			interaction: { prompt: async () => "code" },
		}),
	).rejects.toThrow(/Onboarding/);
	expect(existsSync(tokenPath)).toBe(true);
	expect(await readFile(tokenPath, "utf8")).toContain("old-token");
});

describe("runAntigravityCliLogin stream isolation", () => {
	it("keeps stdout and stderr line buffers separate so interleaved stderr text does not corrupt OAuth URL", async () => {
		const agentDir = await makeTempDir();
		const child = makeFakeChild();
		child.stdin.on("data", () => {
			writeFileSync(join(droneAntigravityDirs(agentDir).appDataDir, "antigravity-oauth-token"), "{}");
			child.emit("close", 0);
		});
		const spawnFn = vi.fn(() => {
			queueMicrotask(() => {
				child.stderr.write("Opening browser...");
				child.stdout.write(`${VALID_URL}\n`);
			});
			return child as never;
		});
		const urls: string[] = [];
		const cred = await runAntigravityCliLogin({
			agyBin: "/usr/local/bin/agy",
			agentDir,
			spawnFn: spawnFn as never,
			interaction: {
				notify: (ev) => {
					if (ev.type === "auth_url") urls.push(ev.url);
				},
				prompt: async () => "4/0A-interleaved",
			},
		});
		expect(cred.access).toBe(DRONE_AGY_CLI_LOGIN_MARKER);
		expect(urls).toEqual([VALID_URL]);
	});
});

it.each([
	"antigravity-oauth-token",
	"antigravity-oauth-token-unified",
	"antigravity-oauth-token-unified-session",
])("clears %s on logout without deleting CLI conversations", async (name) => {
	const dir = await makeTempDir();
	const { appDataDir } = droneAntigravityDirs(dir);
	const conversations = join(appDataDir, "conversations");
	await mkdir(conversations, { recursive: true });
	const history = join(conversations, "example.pb");
	await writeFile(history, "fixture");
	const token = join(appDataDir, name);
	await writeFile(token, "{}");
	expect(hasDroneAgyLogin(dir)).toBe(true);
	await clearDroneAgyLogin(dir);
	expect(existsSync(token)).toBe(false);
	expect(hasDroneAgyLogin(dir)).toBe(false);
	expect(await readFile(history, "utf8")).toBe("fixture");
});

it("sets empty BROWSER env on win32 instead of /usr/bin/true", async () => {
	const agentDir = await makeTempDir();
	const child = makeFakeChild();
	child.stdin.on("data", () => {
		writeFileSync(join(droneAntigravityDirs(agentDir).appDataDir, "antigravity-oauth-token"), "{}");
		child.emit("close", 0);
	});
	const spawnFn = vi.fn(() => {
		queueMicrotask(() => child.stdout.write(`${VALID_URL}\n`));
		return child as never;
	});
	await runAntigravityCliLogin({
		agyBin: "C:\\Users\\demo\\.local\\bin\\agy.exe",
		agentDir,
		platform: "win32",
		spawnFn: spawnFn as never,
		interaction: { prompt: async () => "4/0A-win-code" },
	});
	const [, , opts] = spawnFn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
	expect(opts.env.BROWSER).toBe("");
});

it("wraps Windows .cmd wrappers via cmd.exe /d /s /c and rejects metacharacters", async () => {
	const agentDir = await makeTempDir();
	const child = makeFakeChild();
	child.stdin.on("data", () => {
		writeFileSync(join(droneAntigravityDirs(agentDir).appDataDir, "antigravity-oauth-token"), "{}");
		child.emit("close", 0);
	});
	const spawnFn = vi.fn(() => {
		queueMicrotask(() => child.stdout.write(`${VALID_URL}\n`));
		return child as never;
	});
	await runAntigravityCliLogin({
		agyBin: "C:\\Users\\demo\\AppData\\Roaming\\npm\\agy.cmd",
		agentDir,
		platform: "win32",
		spawnFn: spawnFn as never,
		interaction: { prompt: async () => "4/0A-win-code" },
	});
	const [cmd, args] = spawnFn.mock.calls[0] as unknown as [string, string[]];
	expect(cmd.toLowerCase()).toContain("cmd.exe");
	expect(args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
	expect(args[3]).toContain("agy.cmd");

	for (const unsafeBin of [
		"C:\\Users\\demo\\a&calc.cmd",
		"C:\\Users\\demo\\a|calc.cmd",
		"C:\\Users\\demo\\a<in.cmd",
		"C:\\Users\\demo\\a>out.cmd",
		"C:\\Users\\demo\\a^b.cmd",
		"C:\\Users\\demo\\%COMSPEC%.cmd",
		"C:\\Users\\demo\\!PATH!.cmd",
		"C:\\Users\\demo\\a;b.cmd",
		'C:\\Users\\demo\\a"b.cmd',
		"C:\\Users\\demo\\a'b.cmd",
		"C:\\Users\\demo\\a`b.cmd",
		"C:\\Users\\demo\\a\rb.cmd",
		"C:\\Users\\demo\\a\nb.cmd",
		"C:\\Users\\demo\\a\0b.cmd",
		"C:\\Users\\demo\\a\x7fb.cmd",
	]) {
		expect(() => buildLoginSpawnSpec(unsafeBin, "win32", {})).toThrow("Unsafe Windows command wrapper path");
	}

	// Legitimate Windows paths with spaces and parentheses remain allowed; untrusted ComSpec falls back
	const safeSpec = buildLoginSpawnSpec("C:\\Program Files (x86)\\Antigravity\\agy.cmd", "win32", {
		ComSpec: "C:\\evil\\pwn.exe",
	});
	expect(safeSpec.cmd).toBe("C:\\Windows\\System32\\cmd.exe");
	expect(safeSpec.args).toEqual([
		"/d",
		"/s",
		"/c",
		'"C:\\Program Files (x86)\\Antigravity\\agy.cmd" login --no-browser',
	]);
	expect(safeSpec.options.windowsHide).toBe(true);
	expect(safeSpec.options.windowsVerbatimArguments).toBe(true);
});
