import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";

const SERVICE_PREFIX = "/exa.language_server_pb.LanguageServerService/";
const JSON_CT_RE = /^application\/(?:connect\+)?json(?:\s*;|$)/iu;
const M = "DRONE_ACTIVE";
const STATIC_RPC: Readonly<Record<string, unknown>> = {
	GetAvailableModels: {
		response: {
			models: { "drone-active": { model: M }, [M]: { model: M } },
			tieredModelIds: { flashLite: [M], flash: [M], pro: [M] },
		},
	},
	GetCascadeTrajectoryGeneratorMetadata: {
		generatorMetadata: [{ model: M, chatModel: { model: "MODEL_DRONE_ACTIVE", modelUid: "drone-active" } }],
	},
};
export type LsCompatCompleter = (
	prompt: string,
	opts: { readonly model: string; readonly signal: AbortSignal; readonly sessionId?: string },
) => Promise<string>;
export interface LsCompatShimOptions {
	readonly completePrompt: LsCompatCompleter;
	readonly maxConcurrent?: number;
	readonly timeoutMs?: number;
	readonly maxBodyBytes?: number;
}
export interface LsCompatShimServer {
	readonly address: string;
	readonly port: number;
	readonly csrfToken: string;
	readonly closed: boolean;
	close(): Promise<void>;
}
interface ShimRuntime extends Required<LsCompatShimOptions> {
	readonly csrfBuf: Buffer;
	readonly shutdown: AbortController;
	port: number;
	closed: boolean;
	inFlight: number;
}

const sendJson = (res: ServerResponse, status: number, payload: unknown, close = false): void => {
	if (res.writableEnded || res.destroyed) return;
	const body = JSON.stringify(payload);
	res
		.writeHead(status, {
			"content-type": "application/json; charset=utf-8",
			"content-length": Buffer.byteLength(body),
			"cache-control": "no-store",
			...(close ? { connection: "close" } : {}),
		})
		.end(body);
};
const isValidToken = (r: string | string[] | undefined, e: Buffer): boolean =>
	typeof r === "string" && Buffer.byteLength(r) === e.byteLength && timingSafeEqual(Buffer.from(r), e);
const fail = (status: number, error: string) => ({ ok: false as const, status, error });
async function readJsonBody(req: IncomingMessage, maxBytes: number) {
	if (Number(req.headers["content-length"]) > maxBytes) return fail(413, "Payload too large");
	const chunks: Buffer[] = [];
	let total = 0;
	try {
		for await (const raw of req) {
			const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
			total += chunk.byteLength;
			if (total > maxBytes) return fail(413, "Payload too large");
			chunks.push(chunk);
		}
		const parsed: unknown = safeJsonParse(Buffer.concat(chunks, total).toString("utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? { ok: true as const, body: parsed as Record<string, unknown> }
			: fail(400, "Request body must be a JSON object");
	} catch {
		return fail(400, "Invalid JSON payload");
	}
}

async function handleModelResponse(rt: ShimRuntime, res: ServerResponse, body: Record<string, unknown>) {
	if (rt.closed || res.destroyed) return sendJson(res, 503, { error: "Shim closed" }, true);
	const prompt = Object.hasOwn(body, "prompt") && typeof body.prompt === "string" ? body.prompt : null;
	if (prompt === null) return sendJson(res, 400, { error: "Missing string prompt" });
	if (rt.inFlight >= rt.maxConcurrent) return sendJson(res, 429, { error: "Too many concurrent requests" });
	const model = (Object.hasOwn(body, "model") && typeof body.model === "string" && body.model.trim()) || M;
	const ctrl = new AbortController();
	const signal = AbortSignal.any([rt.shutdown.signal, ctrl.signal]);
	const onClose = () => !res.writableEnded && ctrl.abort(new Error("client_disconnected"));
	const timer = setTimeout(() => ctrl.abort(new Error("timeout")), rt.timeoutMs).unref();
	res.once("close", onClose);
	rt.inFlight += 1;
	let onAbort: (() => void) | undefined;
	try {
		const task = Promise.resolve().then(() => rt.completePrompt(prompt, { model, signal }));
		void task.catch(() => undefined);
		const aborted = new Promise<never>((_ok, rej) => {
			onAbort = () => rej(signal.reason ?? new Error("aborted"));
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		});
		sendJson(res, 200, { response: await Promise.race([task, aborted]) });
	} catch {
		const timedOut = (signal.reason as Error | undefined)?.message === "timeout";
		const error = timedOut ? "Model request timed out" : "Model request failed";
		sendJson(res, timedOut ? 504 : rt.closed ? 503 : 502, { error });
	} finally {
		rt.inFlight -= 1;
		clearTimeout(timer);
		if (onAbort) signal.removeEventListener("abort", onAbort);
		res.removeListener("close", onClose);
	}
}

async function handleRequest(rt: ShimRuntime, req: IncomingMessage, res: ServerResponse): Promise<void> {
	if (rt.closed) return sendJson(res, 503, { error: "Shim closed" }, true);
	if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
	const okHost = req.headers.host === `127.0.0.1:${rt.port}`;
	if (!okHost || !isValidToken(req.headers["x-codeium-csrf-token"], rt.csrfBuf))
		return sendJson(res, 403, { error: "Forbidden" });
	const ct = req.headers["content-type"];
	if (ct !== undefined && (typeof ct !== "string" || !JSON_CT_RE.test(ct.trim())))
		return sendJson(res, 415, { error: "Unsupported media type" });
	const path = (req.url ?? "").split("?")[0] ?? "";
	const method = path.startsWith(SERVICE_PREFIX) ? path.slice(SERVICE_PREFIX.length) : "";
	if (method !== "GetModelResponse" && !Object.hasOwn(STATIC_RPC, method))
		return sendJson(res, 404, { error: "Unknown RPC method" });
	if (method === "GetModelResponse" && rt.inFlight >= rt.maxConcurrent)
		return sendJson(res, 429, { error: "Too many concurrent requests" });
	const parsed = await readJsonBody(req, rt.maxBodyBytes);
	if (!parsed.ok) {
		if (parsed.status === 413) req.pause();
		if (parsed.status === 413) res.once("finish", () => req.destroy());
		return sendJson(res, parsed.status, { error: parsed.error }, parsed.status === 413);
	}
	if (Object.hasOwn(STATIC_RPC, method)) return sendJson(res, 200, STATIC_RPC[method]);
	await handleModelResponse(rt, res, parsed.body);
}

/** Local-only Connect-JSON LanguageServer shim on `127.0.0.1:0` for unmodified citation/paper skills. */
export async function startLsCompatShim(options: LsCompatShimOptions): Promise<LsCompatShimServer> {
	const csrfToken = randomBytes(32).toString("hex");
	const rt: ShimRuntime = {
		csrfBuf: Buffer.from(csrfToken, "utf8"),
		completePrompt: options.completePrompt,
		maxConcurrent: Math.max(1, options.maxConcurrent ?? 5),
		timeoutMs: Math.max(10, options.timeoutMs ?? 60_000),
		maxBodyBytes: Math.max(1024, options.maxBodyBytes ?? 2 * 1024 * 1024),
		shutdown: new AbortController(),
		port: 0,
		closed: false,
		inFlight: 0,
	};
	const server: Server = createServer((req, res) => {
		void handleRequest(rt, req, res).catch(() => sendJson(res, 500, { error: "Internal error" }, true));
	});
	await new Promise<void>((ok, rej) =>
		server.once("error", rej).listen(0, "127.0.0.1", () => ok(void server.off("error", rej))),
	);
	rt.port = (server.address() as AddressInfo).port;
	let closing: Promise<void> | undefined;
	return {
		address: `http://127.0.0.1:${rt.port}`,
		port: rt.port,
		csrfToken,
		get closed() {
			return rt.closed;
		},
		close: () => {
			if (!closing) {
				rt.closed = true;
				rt.shutdown.abort(new Error("shim_closed"));
				closing = new Promise<void>((done) => {
					server.close(() => done());
					server.closeAllConnections?.();
				});
			}
			return closing;
		},
	};
}
