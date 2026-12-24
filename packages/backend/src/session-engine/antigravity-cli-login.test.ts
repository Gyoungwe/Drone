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
	readAmbientAntigravityNoBrowser,
	runAntigravityCliLogin,
	runWithAntigravityLoginOptions,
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
	it("extracts valid Google OAuth callback URLs (manual and loopback) and rejects unexpected URLs", () => {
		const realAgyLoopback =
			"https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com&code_challenge=6M8cV6lD8vPKq4tQvTJKHxGqSY3gCDSeJE1Yr1wzEWQ&code_challenge_method=S256&prompt=consent&redirect_uri=http%3A%2F%2Flocalhost%3A54303%2Fauth%2Fcallback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fflexible-api&state=VITUONXZSesRDMuejROEjQ";
		const loopbackLocalhost =
			"https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A48123%2Foauth-callback&state=st-1";
		const loopbackIpv4 =
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2Fcallback&state=st-2";
		expect(extractAntigravityLoginUrl(`  ${VALID_URL}  `)).toBe(VALID_URL);
		expect(extractAntigravityLoginUrl(`  ${realAgyLoopback}  `)).toBe(realAgyLoopback);
		expect(extractAntigravityLoginUrl(loopbackLocalhost)).toBe(loopbackLocalhost);
		expect(extractAntigravityLoginUrl(loopbackIpv4)).toBe(loopbackIpv4);
		expect(extractAntigravityLoginUrl("Open this link in a browser:")).toBeNull();
		for (const bad of [
			"https://evil.example/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Fevil.example%3A8080%2Fcb&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost.evil.com%3A8080%2Fcb&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%40evil.com%3A8080%2Fcb&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Fuser%3Apass%40localhost%3A8080%2Fcb&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%2Fcb&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3Aabc%2Fcb&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A0%2Fcb&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A99999%2Fcb&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2F%5B%3A%3A1%5D%3A8080%2Fcb&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2F0.0.0.0%3A8080%2Fcb&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A8080%2F..%2Fadmin&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A45678%2F%2Fevil.com%2Fcb&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A45678%2Fauth%2F%2Fcallback&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A8080%2F%252e%252e%2Fadmin&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A8080%2Fcb%3Fextra%3D1&state=abc",
			"https://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A8080%2Fcb%23frag&state=abc",
			`${loopbackLocalhost}#frag`,
		]) {
			expect(extractAntigravityLoginUrl(bad)).toBeNull();
		}
	});

	it("propagates ambient manualCallback across EventEmitter and isolates nested/concurrent/error calls", async () => {
		expect(readAmbientAntigravityNoBrowser()).toBeUndefined();
		const bus = new EventEmitter();
		let seenInListener: boolean | undefined;
		bus.on("login", () => {
			seenInListener = readAmbientAntigravityNoBrowser();
		});
		const [outer, concurrent] = await Promise.all([
			runWithAntigravityLoginOptions({ manualCallback: true }, async () => {
				await Promise.resolve();
				bus.emit("login");
				const nestedUndefined = await runWithAntigravityLoginOptions(undefined, async () =>
					readAmbientAntigravityNoBrowser(),
				);
				expect(nestedUndefined).toBeUndefined();
				return readAmbientAntigravityNoBrowser();
			}),
			runWithAntigravityLoginOptions({ manualCallback: false }, async () => {
				await new Promise((r) => setTimeout(r, 5));
				return readAmbientAntigravityNoBrowser();
			}),
		]);
		expect(outer).toBe(true);
		expect(seenInListener).toBe(true);
		expect(concurrent).toBe(false);
		await expect(
			runWithAntigravityLoginOptions({ manualCallback: true }, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(readAmbientAntigravityNoBrowser()).toBeUndefined();
	});
});

describe("antigravity-cli-login callback & error formatters", () => {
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

	it("maps verification, eligibility, subscription, and OAuth errors without leaking secrets", () => {
		expect(formatAntigravityCliLoginError("403 Account verification is required")).toContain(
			"Account verification is required",
		);
		expect(formatAntigravityCliLoginError("Eligibility check failed for user")).toContain(
			"Eligibility check failed",
		);
		expect(formatAntigravityCliLoginError("Onboarding failed: ineligible")).toContain("Onboarding");
		expect(formatAntigravityCliLoginError("SUBSCRIPTION_REQUIRED")).toContain("订阅");
		expect(formatAntigravityCliLoginError("invalid_grant")).toContain("授权码");
		const leakyOutput = "error: invalid_grant ya29.SECRET_ACCESS_TOKEN code=4/0A_SECRET_CODE";
		const formatted = formatAntigravityCliLoginError(leakyOutput);
		expect(formatted).not.toContain("SECRET_ACCESS_TOKEN");
		expect(formatted).not.toContain("4/0A_SECRET_CODE");
	});
});

it("defaults to native browser loopback agy login (no --no-browser, no prompt blocking) and logs out old session first", async () => {
	const agentDir = await makeTempDir();
	const { geminiDir, appDataDir } = droneAntigravityDirs(agentDir);
	await mkdir(join(appDataDir, "cache"), { recursive: true });
	const oldToken = join(appDataDir, "antigravity-oauth-token");
	const oldAccount = join(geminiDir, "google_accounts.json");
	const oldAuthCache = join(appDataDir, "cache", "auth-state.json");
	await writeFile(oldToken, JSON.stringify({ refresh_token: "old" }), "utf8");
	await writeFile(oldAccount, JSON.stringify({ active: "old@example.com" }), "utf8");
	await writeFile(oldAuthCache, JSON.stringify({ state: "old" }), "utf8");

	const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
	const spawnFn = vi.fn((_cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
		calls.push({ args, env: opts.env });
		const child = makeFakeChild();
		if (args[0] === "logout") {
			queueMicrotask(() => child.emit("close", 0));
		} else {
			queueMicrotask(() => {
				expect(existsSync(oldToken)).toBe(false);
				expect(existsSync(oldAccount)).toBe(false);
				expect(existsSync(oldAuthCache)).toBe(false);
				child.stdout.write(`${VALID_URL}\n`);
				writeFileSync(oldToken, JSON.stringify({ refresh_token: "new" }));
				child.emit("close", 0);
			});
		}
		return child as never;
	});
	const prompt = vi.fn(async () => "should-not-be-called");
	const events: Array<{ type: string; url?: string; nativeBrowser?: boolean }> = [];
	const cred = await runAntigravityCliLogin({
		agyBin: "/usr/local/bin/agy",
		agentDir,
		spawnFn: spawnFn as never,
		baseEnv: { BROWSER: "custom-browser" },
		interaction: { notify: (ev) => events.push(ev), prompt },
	});
	expect(cred).toMatchObject({ type: "oauth", access: DRONE_AGY_CLI_LOGIN_MARKER });
	expect(calls.map((c) => c.args)).toEqual([["logout"], ["login"]]);
	expect(calls[1]?.env.BROWSER).toBe("custom-browser");
	expect(calls[1]?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
	expect(events.some((e) => e.type === "auth_url" && e.url === VALID_URL && e.nativeBrowser)).toBe(true);
	expect(prompt).not.toHaveBeenCalled();
	if (process.platform !== "win32") expect(statSync(oldToken).mode & 0o777).toBe(0o600);
	expect(buildDroneAgyEnv({}, agentDir).GEMINI_HOME).toBe(geminiDir);
});

it("does NOT restore old tokens when login fails or is cancelled", async () => {
	const agentDir = await makeTempDir();
	const { geminiDir, appDataDir } = droneAntigravityDirs(agentDir);
	await mkdir(appDataDir, { recursive: true });
	const tokenPath = join(appDataDir, "antigravity-oauth-token");
	const accountPath = join(geminiDir, "google_accounts.json");
	await writeFile(tokenPath, JSON.stringify({ refresh_token: "old-token" }), "utf8");
	await writeFile(accountPath, JSON.stringify({ active: "old@example.com" }), "utf8");
	expect(hasDroneAgyLogin(agentDir)).toBe(true);

	const spawnFn = vi.fn((_cmd: string, args: string[]) => {
		const child = makeFakeChild();
		queueMicrotask(() => {
			if (args[0] === "logout") {
				child.emit("close", 0);
			} else {
				child.stderr.write("Account verification is required\n");
				child.emit("close", 1);
			}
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
	).rejects.toThrow(/Account verification is required/);
	expect(existsSync(tokenPath)).toBe(false);
	expect(existsSync(accountPath)).toBe(false);
	expect(hasDroneAgyLogin(agentDir)).toBe(false);
});

it("falls back to --no-browser paste-code mode when DRONE_AGY_NO_BROWSER=1", async () => {
	const agentDir = await makeTempDir();
	const loginChild = makeFakeChild();
	let stdinData = "";
	loginChild.stdin.on("data", (chunk: Buffer) => {
		stdinData += chunk.toString("utf8");
		if (stdinData.includes("\n")) {
			writeFileSync(join(droneAntigravityDirs(agentDir).appDataDir, "antigravity-oauth-token"), "{}");
			loginChild.emit("close", 0);
		}
	});
	const spawnFn = vi.fn((_cmd: string, args: string[]) => {
		if (args[0] === "logout") {
			const c = makeFakeChild();
			queueMicrotask(() => c.emit("close", 0));
			return c as never;
		}
		queueMicrotask(() => {
			loginChild.stderr.write("Opening browser...");
			loginChild.stdout.write(`${VALID_URL}\n`);
		});
		return loginChild as never;
	});
	const cred = await runAntigravityCliLogin({
		agyBin: "/usr/local/bin/agy",
		agentDir,
		baseEnv: { DRONE_AGY_NO_BROWSER: "1" },
		spawnFn: spawnFn as never,
		interaction: { prompt: async () => "4/0A-test-code" },
	});
	expect(cred.access).toBe(DRONE_AGY_CLI_LOGIN_MARKER);
	expect(stdinData).toBe("4/0A-test-code\n");
	const loginCall = spawnFn.mock.calls[1] as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
	expect(loginCall[1]).toEqual(["login", "--no-browser"]);
});

it.each([
	"antigravity-oauth-token",
	"antigravity-oauth-token-unified",
	"antigravity-oauth-token-unified-session",
])("clears %s, google_accounts.json and auth cache without deleting CLI conversations", async (name) => {
	const dir = await makeTempDir();
	const { geminiDir, appDataDir } = droneAntigravityDirs(dir);
	const conversations = join(appDataDir, "conversations");
	const cache = join(appDataDir, "cache");
	await mkdir(conversations, { recursive: true });
	await mkdir(cache, { recursive: true });
	const history = join(conversations, "example.pb");
	const account = join(geminiDir, "google_accounts.json");
	const authCache = join(cache, "oauth-state.json");
	const otherCache = join(cache, "ui-prefs.json");
	await writeFile(history, "fixture");
	await writeFile(account, JSON.stringify({ active: "old@example.com" }));
	await writeFile(authCache, "{}");
	await writeFile(otherCache, "{}");
	const token = join(appDataDir, name);
	await writeFile(token, "{}");
	expect(hasDroneAgyLogin(dir)).toBe(true);
	await clearDroneAgyLogin(dir);
	expect(existsSync(token)).toBe(false);
	expect(existsSync(account)).toBe(false);
	expect(existsSync(authCache)).toBe(false);
	expect(hasDroneAgyLogin(dir)).toBe(false);
	expect(await readFile(history, "utf8")).toBe("fixture");
	expect(existsSync(otherCache)).toBe(true);
});

it("sets empty BROWSER env on win32 in noBrowser mode and validates Windows .cmd wrappers", async () => {
	const agentDir = await makeTempDir();
	const loginChild = makeFakeChild();
	loginChild.stdin.on("data", () => {
		writeFileSync(join(droneAntigravityDirs(agentDir).appDataDir, "antigravity-oauth-token"), "{}");
		loginChild.emit("close", 0);
	});
	const spawnFn = vi.fn((_cmd: string, args: string[]) => {
		if (args.some((a) => a.includes("logout"))) {
			const c = makeFakeChild();
			queueMicrotask(() => c.emit("close", 0));
			return c as never;
		}
		queueMicrotask(() => loginChild.stdout.write(`${VALID_URL}\n`));
		return loginChild as never;
	});
	await runAntigravityCliLogin({
		agyBin: "C:\\Users\\demo\\AppData\\Roaming\\npm\\agy.cmd",
		agentDir,
		platform: "win32",
		noBrowser: true,
		spawnFn: spawnFn as never,
		interaction: { prompt: async () => "4/0A-win-code" },
	});
	const [cmd, args, opts] = spawnFn.mock.calls[1] as unknown as [
		string,
		string[],
		{ env: NodeJS.ProcessEnv },
	];
	expect(cmd.toLowerCase()).toContain("cmd.exe");
	expect(args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
	expect(opts.env.BROWSER).toBe("");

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
	const defaultSpec = buildLoginSpawnSpec("C:\\Program Files (x86)\\Antigravity\\agy.cmd", "win32", {
		ComSpec: "C:\\evil\\pwn.exe",
	});
	expect(defaultSpec.cmd).toBe("C:\\Windows\\System32\\cmd.exe");
	expect(defaultSpec.args).toEqual([
		"/d",
		"/s",
		"/c",
		'"C:\\Program Files (x86)\\Antigravity\\agy.cmd" login',
	]);
	const noBrowserSpec = buildLoginSpawnSpec(
		"C:\\Program Files (x86)\\Antigravity\\agy.cmd",
		"win32",
		{ ComSpec: "C:\\evil\\pwn.exe" },
		{ noBrowser: true },
	);
	expect(noBrowserSpec.args[3]).toBe('"C:\\Program Files (x86)\\Antigravity\\agy.cmd" login --no-browser');
});
