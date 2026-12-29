import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const SERVICE_PREFIX = "/exa.language_server_pb.LanguageServerService/";
const STATIC_RPC: Readonly<Record<string, unknown>> = {
	GetAvailableModels: {
		response: {
			models: { "drone-active": { model: "DRONE_ACTIVE" }, DRONE_ACTIVE: { model: "DRONE_ACTIVE" } },
			tieredModelIds: { flashLite: ["DRONE_ACTIVE"], flash: ["DRONE_ACTIVE"], pro: ["DRONE_ACTIVE"] },
		},
	},
	GetCascadeTrajectoryGeneratorMetadata: {
		generatorMetadata: [
			{ model: "DRONE_ACTIVE", chatModel: { model: "MODEL_DRONE_ACTIVE", modelUid: "drone-active" } },
		],
	},
};

export type LsCompatCompleter = (
	prompt: string,
	options: { readonly model: string; readonly signal: AbortSignal },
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

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
	if (res.writableEnded || res.destroyed) return;
	const body = JSON.stringify(payload);
	res
		.writeHead(statusCode, {
			"content-type": "application/json; charset=utf-8",
			"content-length": Buffer.byteLength(body),
			"cache-control": "no-store",
		})
		.end(body);
}

function isValidToken(received: string | string[] | undefined, expected: Buffer): boolean {
	if (typeof received !== "string" || !received) return false;
	const got = Buffer.from(received, "utf8");
	return got.byteLength === expected.byteLength && timingSafeEqual(got, expected);
}

async function readJsonBody(
	req: IncomingMessage,
	maxBytes: number,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string }> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const raw of req) {
		const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
		total += chunk.byteLength;
		if (total > maxBytes) return { ok: false, status: 413, error: "Payload too large" };
		chunks.push(chunk);
	}
	try {
		const parsed: unknown = JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return { ok: false, status: 400, error: "Request body must be a JSON object" };
		return { ok: true, body: parsed as Record<string, unknown> };
	} catch {
		return { ok: false, status: 400, error: "Invalid JSON payload" };
	}
}

async function handleModelResponse(
	rt: ShimRuntime,
	req: IncomingMessage,
	res: ServerResponse,
	body: Record<string, unknown>,
): Promise<void> {
	if (typeof body.prompt !== "string") return sendJson(res, 400, { error: "Missing string prompt" });
	if (rt.inFlight >= rt.maxConcurrent) return sendJson(res, 429, { error: "Too many concurrent requests" });
	const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "DRONE_ACTIVE";
	const ctrl = new AbortController();
	const onShutdown = () => ctrl.abort(new Error("shim_closed"));
	const onClose = () => {
		if (!res.writableEnded) ctrl.abort(new Error("client_disconnected"));
	};
	const timer = setTimeout(() => ctrl.abort(new Error("timeout")), rt.timeoutMs);
	rt.shutdown.signal.addEventListener("abort", onShutdown, { once: true });
	req.once("close", onClose);
	rt.inFlight += 1;
	try {
		sendJson(res, 200, { response: await rt.completePrompt(body.prompt, { model, signal: ctrl.signal }) });
	} catch {
		const timedOut = (ctrl.signal.reason as Error | undefined)?.message === "timeout";
		sendJson(res, timedOut ? 504 : rt.closed ? 503 : 502, {
			error: timedOut ? "Model request timed out" : "Model request failed",
		});
	} finally {
		rt.inFlight -= 1;
		clearTimeout(timer);
		rt.shutdown.signal.removeEventListener("abort", onShutdown);
		req.removeListener("close", onClose);
	}
}

async function handleRequest(rt: ShimRuntime, req: IncomingMessage, res: ServerResponse): Promise<void> {
	if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed" });
	const csrf = req.headers["x-codeium-csrf-token"];
	if (req.headers.host !== `127.0.0.1:${rt.port}` || !isValidToken(csrf, rt.csrfBuf))
		return sendJson(res, 403, { error: "Forbidden" });
	const path = (req.url ?? "").split("?")[0] ?? "";
	const method = path.startsWith(SERVICE_PREFIX) ? path.slice(SERVICE_PREFIX.length) : "";
	if (method !== "GetModelResponse" && !Object.hasOwn(STATIC_RPC, method))
		return sendJson(res, 404, { error: "Unknown RPC method" });
	const parsed = await readJsonBody(req, rt.maxBodyBytes);
	if (!parsed.ok) return sendJson(res, parsed.status, { error: parsed.error });
	if (Object.hasOwn(STATIC_RPC, method)) return sendJson(res, 200, STATIC_RPC[method]);
	await handleModelResponse(rt, req, res, parsed.body);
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
		void handleRequest(rt, req, res);
	});
	await new Promise<void>((ok, fail) => {
		server.once("error", fail).listen(0, "127.0.0.1", () => {
			server.off("error", fail);
			ok();
		});
	});
	rt.port = (server.address() as AddressInfo).port;
	let closePromise: Promise<void> | undefined;
	return {
		address: `http://127.0.0.1:${rt.port}`,
		port: rt.port,
		csrfToken,
		get closed() {
			return rt.closed;
		},
		close: () => {
			if (!closePromise) {
				rt.closed = true;
				rt.shutdown.abort(new Error("shim_closed"));
				closePromise = new Promise<void>((done) => {
					server.close(() => done());
					server.closeAllConnections?.();
				});
			}
			return closePromise;
		},
	};
}
