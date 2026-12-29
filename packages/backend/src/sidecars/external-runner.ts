import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type { PluginViewerKind } from "@gyoungwe/drone-contracts/nsh-protocol";
import * as sg from "../nsh-host/handlers/settings-guards";
import { NshHostError } from "../nsh-host/types";
import { buildSecurityHeaders } from "./asset-policy";
import { rewriteAndAssertExternalSidecarHtml } from "./html-rewriter";
import { timingSafeEqualUtf8 } from "./session-ticket";
import { parseSafeJson } from "./viewers/citations-file-loader";

const [MAX_UP_BYTES, MAX_INFO_BYTES] = [10 * 1024 * 1024, 16 * 1024];
const SAFE_ENV = "PATH,HOME,TMPDIR,TEMP,TMP,NODE_ENV,LANG,LC_ALL".split(",");
const ALLOWED_CMDS = new Set(["node", "node.exe", "python", "python3", "python.exe", "uv", "uv.exe"]);
const SAFE_NODE_FLAGS = new Set(["--no-warnings"]);
const SAFE_PYTHON_FLAGS = new Set(["-u", "-B"]);
const TRUSTED_BIN_PREFIXES =
	process.platform === "win32"
		? ["C:\\Program Files", "C:\\Program Files (x86)", "C:\\Windows\\System32", dirname(process.execPath)]
		: ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/opt/local/bin", dirname(process.execPath)];
const STRIP_RAW =
	"host,cookie,authorization,forwarded,connection,keep-alive,transfer-encoding,content-length,x-drone-csrf,x-drone-instance,x-sidecar-token";
const STRIP_HDRS = new Set(STRIP_RAW.split(","));
export type ExternalSidecarServerInfo = {
	readonly host: "127.0.0.1";
	readonly port: number;
	readonly pid: number;
	readonly token: string;
};
type EnvK =
	| "PLUGIN_DATA"
	| "ANTIGRAVITY_SIDECAR_WEB_PORT"
	| "ANTIGRAVITY_SIDECAR_UI_TOKEN"
	| "ANTIGRAVITY_CONVERSATION_ID";
export type ExternalSidecarEnvSpec = Readonly<Record<EnvK, string>>;
export type ExternalSidecarRegistration = {
	readonly viewId: PluginViewerKind;
	readonly pluginKey: string;
	readonly name?: string;
	readonly packageRoot: string;
	readonly entrypoint: string;
	readonly command?: string;
	readonly args?: readonly string[];
	readonly startupTimeoutMs?: number;
};

export async function validateExternalSidecarEntrypoint(pkgRoot: string, relEntry: string): Promise<string> {
	const badChars = (s: string) => s.includes("\0") || hasControlChar(s, { includeLineSeparators: true });
	if (
		!pkgRoot?.trim() ||
		!relEntry?.trim() ||
		badChars(pkgRoot) ||
		badChars(relEntry) ||
		isAbsolute(relEntry)
	)
		throw new NshHostError("INVALID_PATH", "Root and relative entrypoint required");
	const rRoot = resolve(pkgRoot);
	await sg.assertNoSymlinkAncestors(rRoot);
	const cRoot = await realpath(rRoot);
	sg.assertNotProtectedDir(cRoot);
	const cand = resolve(cRoot, relEntry);
	await sg.assertNoSymlinkAncestors(cand);
	const st = await lstat(cand).catch(() => null);
	if (!st?.isFile() || st.isSymbolicLink())
		throw new NshHostError("INVALID_PATH", "Entrypoint must be a file");
	const cEntry = await realpath(cand);
	if (!sg.isWithinDirectory(cEntry, cRoot) || cEntry === cRoot)
		throw new NshHostError("FORBIDDEN", "Entrypoint escapes root");
	return cEntry;
}

function validateExternalArgs(base: string, rawArgs: readonly string[] | undefined): readonly string[] {
	const args = rawArgs ?? [];
	for (const a of args) {
		if (!a || a.includes("\0") || hasControlChar(a, { includeLineSeparators: true })) {
			throw new NshHostError("FORBIDDEN", `Disallowed external sidecar argument: ${a}`);
		}
	}
	if (base === "uv" || base === "uv.exe") {
		const validPrefix =
			args.length >= 3 &&
			args[0] === "run" &&
			args[1] === "--no-project" &&
			(args[2] === "python" || args[2] === "python3");
		if (!validPrefix || args.slice(3).some((a) => !SAFE_PYTHON_FLAGS.has(a))) {
			throw new NshHostError("FORBIDDEN", `Disallowed external sidecar argument: ${args.join(" ")}`);
		}
		return args;
	}
	const safeFlags =
		base === "python" || base === "python3" || base === "python.exe" ? SAFE_PYTHON_FLAGS : SAFE_NODE_FLAGS;
	for (const a of args) {
		if (!safeFlags.has(a)) {
			throw new NshHostError("FORBIDDEN", `Disallowed external sidecar argument: ${a}`);
		}
	}
	return args;
}

async function validateExternalCommand(
	rawCmd: string | undefined,
	rawArgs: readonly string[] | undefined,
): Promise<{ readonly cmd: string; readonly args: readonly string[] }> {
	const cmd = rawCmd?.trim() || process.execPath;
	if (cmd.includes("\0") || hasControlChar(cmd, { includeLineSeparators: true })) {
		throw new NshHostError("FORBIDDEN", "Invalid external sidecar command");
	}
	const base = basename(cmd).toLowerCase();
	if (cmd !== process.execPath) {
		if (!ALLOWED_CMDS.has(base)) {
			throw new NshHostError("FORBIDDEN", `Disallowed external sidecar command: ${base}`);
		}
		if (cmd.includes("/") || cmd.includes("\\")) {
			if (!isAbsolute(cmd)) {
				throw new NshHostError("FORBIDDEN", `Disallowed external sidecar command path: ${cmd}`);
			}
			await sg.assertNoSymlinkAncestors(cmd);
			const st = await lstat(cmd).catch(() => null);
			if (!st?.isFile() || st.isSymbolicLink())
				throw new NshHostError("FORBIDDEN", "External command must be a regular executable file");
			const realCmd = await realpath(cmd);
			const inTrusted = TRUSTED_BIN_PREFIXES.some((dir) => sg.isWithinDirectory(realCmd, resolve(dir)));
			if (!inTrusted) {
				throw new NshHostError("FORBIDDEN", `Disallowed external sidecar command path: ${cmd}`);
			}
		}
	}
	return { cmd, args: validateExternalArgs(base, rawArgs) };
}

export const buildExternalSidecarEnv = (o: {
	dataDir: string;
	conversationId: string;
	port?: number;
}): ExternalSidecarEnvSpec => ({
	PLUGIN_DATA: o.dataDir,
	ANTIGRAVITY_SIDECAR_WEB_PORT: String(o.port ?? 0),
	ANTIGRAVITY_SIDECAR_UI_TOKEN: randomBytes(32).toString("hex"),
	ANTIGRAVITY_CONVERSATION_ID: o.conversationId,
});

async function readSmallNoFollowUtf8(filePath: string, maxBytes: number): Promise<string> {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const fh = await open(filePath, flags);
	try {
		const st = await fh.stat();
		if (!st.isFile() || st.size > maxBytes)
			throw new NshHostError("SECURITY_ERROR", "External server_info invalid or too large");
		const buf = Buffer.allocUnsafe(Math.max(1, st.size + 1));
		let total = 0;
		while (total <= maxBytes) {
			const { bytesRead } = await fh.read(buf, total, buf.length - total, total);
			if (bytesRead === 0) return buf.subarray(0, total).toString("utf8");
			total += bytesRead;
		}
		throw new NshHostError("SECURITY_ERROR", "External server_info exceeds limit");
	} finally {
		await fh.close();
	}
}

export async function readAndValidateExternalServerInfo(
	infoPath: string,
	expectedToken: string,
): Promise<ExternalSidecarServerInfo> {
	await sg.assertNoSymlinkAncestors(infoPath);
	const raw: unknown = parseSafeJson(await readSmallNoFollowUtf8(infoPath, MAX_INFO_BYTES), "server_info");
	const p = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
	const [port, pid] = [typeof p?.port === "number" ? p.port : 0, typeof p?.pid === "number" ? p.pid : 0];
	const token = typeof p?.token === "string" ? p.token : "";
	const okPort = Number.isInteger(port) && port >= 1024 && port <= 65535;
	if (
		p?.host !== "127.0.0.1" ||
		!okPort ||
		!Number.isInteger(pid) ||
		pid <= 0 ||
		!timingSafeEqualUtf8(token, expectedToken)
	) {
		throw new NshHostError("SECURITY_ERROR", "External server_info invalid");
	}
	return { host: "127.0.0.1", port, pid, token };
}

const buildChildEnv = (spec: ExternalSidecarEnvSpec): NodeJS.ProcessEnv => ({
	...Object.fromEntries(SAFE_ENV.flatMap((k) => (process.env[k] !== undefined ? [[k, process.env[k]]] : []))),
	...spec,
});
const trySig = (pid: number, sig: NodeJS.Signals | 0): boolean => {
	if (!Number.isInteger(pid) || pid === 0 || Math.abs(pid) === process.pid) return false;
	try {
		process.kill(pid, sig);
		return true;
	} catch {
		return false;
	}
};

export class ExternalSidecarRunner {
	private readonly reg: ExternalSidecarRegistration;
	private readonly dataDir: string;
	private readonly cid: string;
	private child: ChildProcess | null = null;
	private info: ExternalSidecarServerInfo | null = null;
	private exited = false;
	constructor(o: { registration: ExternalSidecarRegistration; dataDir: string; conversationId: string }) {
		[this.reg, this.dataDir, this.cid] = [o.registration, o.dataDir, o.conversationId];
	}
	get serverInfo() {
		return this.info;
	}
	async start(): Promise<ExternalSidecarServerInfo> {
		if (this.info && !this.exited) return this.info;
		const [entry, { cmd, args }] = await Promise.all([
			validateExternalSidecarEntrypoint(this.reg.packageRoot, this.reg.entrypoint),
			validateExternalCommand(this.reg.command, this.reg.args),
		]);
		const env = buildExternalSidecarEnv({ dataDir: this.dataDir, conversationId: this.cid });
		const child = spawn(cmd, [...args, entry], {
			cwd: resolve(this.reg.packageRoot),
			env: buildChildEnv(env),
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		[this.child, this.exited] = [child, false];
		let err = "";
		child.stderr?.on("data", (c: Buffer) => {
			err = (err + c.toString("utf8")).slice(-1_024);
		});
		child.once("exit", () => {
			this.exited = true;
		});
		try {
			const [p, ms] = [join(this.dataDir, "server_info.json"), this.reg.startupTimeoutMs ?? 8_000];
			const info = await this.waitReady(p, env.ANTIGRAVITY_SIDECAR_UI_TOKEN, ms, () => err.trim());
			this.info = info;
			return info;
		} catch (e) {
			await this.stop(300);
			throw e;
		}
	}
	private async waitReady(infoPath: string, token: string, ms: number, getErr: () => string) {
		const end = Date.now() + ms;
		while (Date.now() < end) {
			if (this.exited) throw new NshHostError("SIDECAR_EXITED", `External sidecar exited: ${getErr()}`);
			if (await lstat(infoPath).catch(() => null)) {
				try {
					return await readAndValidateExternalServerInfo(infoPath, token);
				} catch (e) {
					if (!(e instanceof SyntaxError)) throw e;
				}
			}
			await new Promise<void>((r) => setTimeout(r, 40));
		}
		throw new NshHostError("TIMEOUT", `External sidecar timed out after ${ms}ms`);
	}
	async stop(graceMs = 1_500): Promise<void> {
		const child = this.child;
		[this.info, this.child] = [null, null];
		if (!child) return;
		const pid = child.pid ?? 0;
		const killChild = (sig: NodeJS.Signals) => {
			if (process.platform === "win32") {
				if (sig === "SIGKILL" && pid > 0) {
					const tk = spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
						stdio: "ignore",
						windowsHide: true,
					});
					tk.on("error", () => undefined);
				} else {
					try {
						child.kill(sig);
					} catch {
						// process already exited
					}
				}
				return;
			}
			if (pid > 0) trySig(-pid, sig);
		};
		const anyAlive = () =>
			(!this.exited && child.exitCode === null) ||
			(process.platform !== "win32" && pid > 0 && trySig(-pid, 0));
		if (anyAlive()) {
			killChild("SIGTERM");
			await new Promise<void>((done) => {
				const t = setTimeout(done, graceMs);
				if (!this.exited && child.exitCode === null) {
					child.once("exit", () => {
						clearTimeout(t);
						done();
					});
				}
			});
			if (anyAlive()) killChild("SIGKILL");
		}
		child.stdout?.destroy();
		child.stderr?.destroy();
	}
}

async function readBoundedResponse(upRes: Response, maxBytes: number): Promise<Buffer> {
	const cl = Number(upRes.headers.get("content-length"));
	if (Number.isFinite(cl) && cl > maxBytes)
		throw new NshHostError("PAYLOAD_TOO_LARGE", "Upstream response >10 MiB");
	if (!upRes.body) return Buffer.alloc(0);
	const reader = upRes.body.getReader();
	const chunks: Buffer[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return Buffer.concat(chunks, total);
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new NshHostError("PAYLOAD_TOO_LARGE", "Upstream response >10 MiB");
			}
			chunks.push(Buffer.from(value));
		}
	} finally {
		reader.releaseLock();
	}
}

export async function proxyExternalSidecarRequest(
	up: ExternalSidecarServerInfo,
	req: IncomingMessage,
	res: ServerResponse,
	opts: { readonly nonce: string; readonly csrfToken: string; readonly rawBody?: Buffer },
): Promise<void> {
	const reqPath = req.url ?? "/";
	if (
		!reqPath.startsWith("/") ||
		reqPath.startsWith("//") ||
		hasControlChar(reqPath, { includeLineSeparators: true })
	) {
		throw new NshHostError("INVALID_PATH", "Invalid upstream request path");
	}
	const targetUrl = new URL(reqPath, `http://127.0.0.1:${up.port}`);
	if (targetUrl.hostname !== "127.0.0.1" || targetUrl.port !== String(up.port)) {
		throw new NshHostError("FORBIDDEN", "Upstream request target escapes loopback sidecar");
	}
	const headers: Record<string, string> = { "x-sidecar-token": up.token };
	for (const [k, v] of Object.entries(req.headers)) {
		const l = k.toLowerCase();
		if (!STRIP_HDRS.has(l) && !l.startsWith("x-forwarded-") && typeof v === "string") headers[l] = v;
	}
	const m = (req.method ?? "GET").toUpperCase();
	const bodyInit =
		opts.rawBody?.length && m !== "GET" && m !== "HEAD" ? new Uint8Array(opts.rawBody) : undefined;
	const upRes = await fetch(targetUrl, { method: m, headers, redirect: "manual", body: bodyInit });
	const body = await readBoundedResponse(upRes, MAX_UP_BYTES);
	const rawCt = (upRes.headers.get("content-type") ?? "application/octet-stream").trim();
	const ct = hasControlChar(rawCt, { includeLineSeparators: true }) ? "application/octet-stream" : rawCt;
	const sec = buildSecurityHeaders({ nonce: opts.nonce });
	if (/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/iu.test(ct)) {
		const rw = rewriteAndAssertExternalSidecarHtml(body.toString("utf8"), {
			nonce: opts.nonce,
			injectPreload: true,
		});
		const hdrs = { ...sec, "Content-Type": "text/html; charset=utf-8", "X-Drone-CSRF": opts.csrfToken };
		res.writeHead(upRes.status, hdrs);
		res.end(rw.html);
		return;
	}
	const extra = /^image\/svg\+xml(?:\s*;|$)/iu.test(ct) ? { "Content-Disposition": "attachment" } : {};
	res.writeHead(upRes.status, { ...sec, "Content-Type": ct, ...extra });
	res.end(body);
}
