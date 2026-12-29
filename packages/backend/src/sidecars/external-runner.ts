import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import type { PluginViewerKind } from "@gyoungwe/drone-contracts/nsh-protocol";
import * as sg from "../nsh-host/handlers/settings-guards";
import { NshHostError } from "../nsh-host/types";
import { buildSecurityHeaders } from "./asset-policy";
import { rewriteAndAssertExternalSidecarHtml } from "./html-rewriter";
import { timingSafeEqualUtf8 } from "./session-ticket";

const MAX_UP_BYTES = 10 * 1024 * 1024;
const SAFE_ENV = "PATH,HOME,TMPDIR,TEMP,TMP,NODE_ENV,LANG,LC_ALL".split(",");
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
	if (!pkgRoot?.trim() || !relEntry?.trim())
		throw new NshHostError("INVALID_PATH", "Root and entrypoint required");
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
	if (!sg.isWithinDirectory(cEntry, cRoot)) throw new NshHostError("FORBIDDEN", "Entrypoint escapes root");
	return cEntry;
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

export async function readAndValidateExternalServerInfo(
	infoPath: string,
	expectedToken: string,
): Promise<ExternalSidecarServerInfo> {
	await sg.assertNoSymlinkAncestors(infoPath);
	const raw: unknown = JSON.parse(await readFile(infoPath, "utf8"));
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
const trySig = (pid: number, sig: NodeJS.Signals) => {
	if (!Number.isInteger(pid) || pid === 0 || Math.abs(pid) === process.pid) return;
	try {
		process.kill(pid, sig);
	} catch {
		return;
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
		const entry = await validateExternalSidecarEntrypoint(this.reg.packageRoot, this.reg.entrypoint);
		const env = buildExternalSidecarEnv({ dataDir: this.dataDir, conversationId: this.cid });
		const child = spawn(this.reg.command?.trim() || process.execPath, [...(this.reg.args ?? []), entry], {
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
		const [child, repPid] = [this.child, this.info?.pid ?? 0];
		[this.info, this.child] = [null, null];
		if (!child) return;
		const pid = child.pid ?? 0;
		const killAll = (sig: NodeJS.Signals) => {
			if (process.platform !== "win32" && pid > 0) trySig(-pid, sig);
			trySig(pid, sig);
			if (repPid > 0 && repPid !== pid) trySig(repPid, sig);
		};
		if (!this.exited && child.exitCode === null) {
			killAll("SIGTERM");
			await new Promise<void>((done) => {
				const t = setTimeout(done, graceMs);
				child.once("exit", () => {
					clearTimeout(t);
					done();
				});
			});
			if (!this.exited && child.exitCode === null) killAll("SIGKILL");
		}
		child.stdout?.destroy();
		child.stderr?.destroy();
	}
}

export async function proxyExternalSidecarRequest(
	up: ExternalSidecarServerInfo,
	req: IncomingMessage,
	res: ServerResponse,
	opts: { readonly nonce: string; readonly csrfToken: string; readonly rawBody?: Buffer },
): Promise<void> {
	const headers: Record<string, string> = { "x-sidecar-token": up.token };
	for (const [k, v] of Object.entries(req.headers)) {
		const l = k.toLowerCase();
		if (!STRIP_HDRS.has(l) && !l.startsWith("x-forwarded-") && typeof v === "string") headers[l] = v;
	}
	const m = (req.method ?? "GET").toUpperCase();
	const bodyInit =
		opts.rawBody?.length && m !== "GET" && m !== "HEAD" ? new Uint8Array(opts.rawBody) : undefined;
	const url = `http://127.0.0.1:${up.port}${req.url ?? "/"}`;
	const upRes = await fetch(url, { method: m, headers, redirect: "manual", body: bodyInit });
	const body = Buffer.from(await upRes.arrayBuffer());
	if (body.length > MAX_UP_BYTES) throw new NshHostError("PAYLOAD_TOO_LARGE", "Upstream response >10 MiB");
	const ct = upRes.headers.get("content-type") ?? "application/octet-stream";
	const sec = buildSecurityHeaders({ nonce: opts.nonce });
	if (/^text\/html(?:\s*;|$)/iu.test(ct.trim())) {
		const rw = rewriteAndAssertExternalSidecarHtml(body.toString("utf8"), {
			nonce: opts.nonce,
			injectPreload: true,
		});
		const hdrs = { ...sec, "Content-Type": "text/html; charset=utf-8", "X-Drone-CSRF": opts.csrfToken };
		res.writeHead(upRes.status, hdrs);
		res.end(rw.html);
		return;
	}
	res.writeHead(upRes.status, { ...sec, "Content-Type": ct });
	res.end(body);
}
