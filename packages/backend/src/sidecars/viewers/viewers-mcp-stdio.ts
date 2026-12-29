import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import { isLoopbackHttpUrl, sanitizeSecretText } from "../../nsh-host/handlers/settings-guards";
import type { SidecarSupervisor } from "../supervisor";
import { parseSafeJson } from "./citations-file-loader";
import * as mcp from "./viewer-mcp";

type Rec = Record<string, unknown>;
type Id = string | number | null;
type Err = { code: number; message: string };
type ProxyCfg = Record<"baseUrl" | "instanceId" | "csrfToken", string> & {
	bootstrapTicket?: string;
	cookie?: string;
};
export type StdioViewerKind = "citations" | "dataset";
export type JsonRpcRequest = { id?: Id; method: string; params?: Readonly<Rec> };
export type JsonRpcResponse = { jsonrpc: "2.0"; id: Id; result?: unknown; error?: Err };
export type ViewerBridgeInvoker = (tool: string, args: Readonly<Rec>) => Promise<mcp.ViewerMcpToolResult>;

const rpc = (id: Id, result?: unknown, error?: Err): JsonRpcResponse =>
	error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result };
const mkRes = (ok: boolean, data: unknown, error?: string): mcp.ViewerMcpToolResult => ({
	ok,
	...(ok ? {} : { isError: true, error }),
	structuredContent: data,
	content: [{ type: "text", text: JSON.stringify(data) }],
});
export function parseViewerCliArg(argv: readonly string[]): StdioViewerKind {
	const flagIdx = argv.indexOf("--viewer");
	const raw =
		argv.find((a) => a.startsWith("--viewer="))?.slice(9) ?? (flagIdx >= 0 ? argv[flagIdx + 1] : undefined);
	if (raw === "citations" || raw === "dataset") return raw;
	throw new Error(`Invalid or missing --viewer argument: ${raw ?? "(none)"}`);
}
export function createSupervisorBridgeInvoker(
	sup: SidecarSupervisor,
	opts: { viewer: StdioViewerKind; cwd?: string; sessionId?: string },
): ViewerBridgeInvoker {
	const pluginKey = opts.viewer === "citations" ? "builtin:literature" : "builtin:compute";
	return async (action, payload) => {
		const openArgs = { pluginKey, viewId: opts.viewer, cwd: opts.cwd, sessionId: opts.sessionId };
		const opened = await sup.open(openArgs);
		const expectedRevision =
			typeof payload.expectedRevision === "number"
				? payload.expectedRevision
				: typeof payload.revision === "number"
					? payload.revision
					: undefined;
		const r = await sup.action({ instanceId: opened.instanceId, action, payload, expectedRevision });
		const data =
			r.ok && r.data && typeof r.data === "object" && !Array.isArray(r.data)
				? {
						...(r.data as Rec),
						instanceId: opened.instanceId,
						panelKey: opened.panelKey,
						...(opened.url ? { url: opened.url } : {}),
					}
				: r.ok
					? r.data
					: { error: r.error ?? "Action failed" };
		return mkRes(r.ok, data, r.error);
	};
}
export function createLoopbackProxyInvoker(cfg: ProxyCfg): ViewerBridgeInvoker {
	const url = new URL(cfg.baseUrl);
	if (url.protocol !== "http:" || url.username || url.password || !isLoopbackHttpUrl(cfg.baseUrl, url)) {
		throw new Error("Sidecar bridge URL must be loopback http");
	}
	const badToken =
		!cfg.csrfToken?.trim() ||
		!cfg.instanceId?.trim() ||
		hasControlChar(cfg.csrfToken, { includeLineSeparators: true }) ||
		hasControlChar(cfg.instanceId, { includeLineSeparators: true });
	if (badToken) throw new Error("Invalid sidecar CSRF token or instanceId");
	const { origin } = url;
	const base = Object.assign(
		{ Origin: origin, "Sec-Fetch-Site": "same-origin" },
		{ "X-Drone-CSRF": cfg.csrfToken, "X-Drone-Instance": cfg.instanceId },
	);
	let cookie = cfg.cookie ?? "";
	const scrub = (msg: string) =>
		sanitizeSecretText(msg, "Sidecar bridge request failed", [
			cfg.csrfToken,
			cfg.bootstrapTicket ?? "",
			cookie,
		]);
	return async (tool, args) => {
		try {
			if (!cookie) {
				if (!cfg.bootstrapTicket) throw new Error("Missing bootstrap ticket or session cookie");
				const headers = { ...base, "Content-Type": "application/json" };
				const body = JSON.stringify({ ticket: cfg.bootstrapTicket, csrfToken: cfg.csrfToken });
				const s = await fetch(`${origin}/api/session`, { method: "POST", headers, body, redirect: "error" });
				cookie = s.ok ? ((s.headers.get("set-cookie") ?? "").split(";")[0] ?? "") : "";
				if (!cookie) throw new Error(`Sidecar session exchange failed (${s.status})`);
			}
			const rd = tool === "get_state" || tool === "get_progress";
			const headers = rd
				? { ...base, Cookie: cookie }
				: { ...base, Cookie: cookie, "Content-Type": "application/json" };
			const body = rd ? undefined : JSON.stringify({ action: tool, ...args });
			const init = { method: rd ? "GET" : "POST", headers, body, redirect: "error" as const };
			const r = await fetch(`${origin}${rd ? "/api/state" : "/api/mutate"}`, init);
			const j = (await r.json().catch(() => ({ error: `HTTP ${r.status}` }))) as Rec;
			const data = rd ? (tool === "get_progress" ? j.progress : j) : r.ok ? j.data : j;
			return mkRes(r.ok, data, r.ok ? undefined : scrub(String(j.error ?? `HTTP ${r.status}`)));
		} catch (err) {
			throw new Error(scrub(err instanceof Error ? err.message : String(err)));
		}
	};
}
export function createViewersMcpHandler(opts: { viewer: StdioViewerKind; invoke: ViewerBridgeInvoker }) {
	const isCit = opts.viewer === "citations";
	const name = isCit ? mcp.CITATIONS_MCP_SERVER_ID : mcp.DATASET_MCP_SERVER_ID;
	const specs = isCit ? mcp.CITATIONS_VIEWER_MCP_TOOLS : mcp.DATASET_VIEWER_MCP_TOOLS;
	const tools = specs.map((t) => ({
		name: t.name,
		description: t.description,
		inputSchema: t.inputSchema ?? { type: "object" },
	}));
	const serverInfo = { name, version: "1.0.0" };
	const init = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo };
	const statics: Rec = { initialize: init, ping: {}, "tools/list": { tools } };
	return async (req: JsonRpcRequest): Promise<JsonRpcResponse | null> => {
		const id = req.id ?? null;
		if (req.id === undefined && req.method.startsWith("notifications/")) return null;
		if (Object.hasOwn(statics, req.method)) return rpc(id, statics[req.method]);
		if (req.method !== "tools/call")
			return rpc(id, undefined, { code: -32601, message: `Method not found: ${req.method}` });
		const rawName = typeof req.params?.name === "string" ? req.params.name : "";
		const tool = isCit ? mcp.normalizeCitationsToolName(rawName) : mcp.normalizeDatasetToolName(rawName);
		if (!tool) return rpc(id, undefined, { code: -32602, message: `Unknown tool for ${name}: ${rawName}` });
		const a = req.params?.arguments;
		const args = a && typeof a === "object" && !Array.isArray(a) ? (a as Rec) : {};
		try {
			const r = await opts.invoke(tool, args);
			const res = {
				content: r.content,
				structuredContent: r.structuredContent,
				...(r.isError ? { isError: true } : {}),
			};
			return rpc(id, res);
		} catch (e) {
			const text = JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
			return rpc(id, { isError: true, content: [{ type: "text", text }] });
		}
	};
}
export function runViewersMcpStdio(opts: {
	viewer: StdioViewerKind;
	invoke: ViewerBridgeInvoker;
	input?: Readable;
	output?: Writable;
}): Promise<void> {
	const handle = createViewersMcpHandler(opts);
	const rl = createInterface({ input: opts.input ?? process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
	const out = opts.output ?? process.stdout;
	let chain = Promise.resolve();
	rl.on("line", (line) => {
		if (!line.trim()) return;
		chain = chain.then(async () => {
			let parsed: unknown;
			try {
				parsed = parseSafeJson(line, "jsonrpc");
			} catch {
				out.write(`${JSON.stringify(rpc(null, undefined, { code: -32700, message: "Parse error" }))}\n`);
				return;
			}
			if (
				!parsed ||
				typeof parsed !== "object" ||
				Array.isArray(parsed) ||
				typeof (parsed as Rec).method !== "string"
			) {
				out.write(`${JSON.stringify(rpc(null, undefined, { code: -32600, message: "Invalid Request" }))}\n`);
				return;
			}
			const res = await handle(parsed as JsonRpcRequest);
			if (res) out.write(`${JSON.stringify(res)}\n`);
		});
	});
	return new Promise<void>((resolve) => rl.once("close", () => void chain.finally(resolve)));
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
	const e = process.env;
	const a = { baseUrl: e.DRONE_SIDECAR_URL ?? "", instanceId: e.DRONE_SIDECAR_INSTANCE_ID ?? "" };
	const b = {
		csrfToken: e.DRONE_SIDECAR_CSRF ?? "",
		bootstrapTicket: e.DRONE_SIDECAR_TICKET,
		cookie: e.DRONE_SIDECAR_COOKIE,
	};
	void runViewersMcpStdio({
		viewer: parseViewerCliArg(process.argv.slice(2)),
		invoke: createLoopbackProxyInvoker({ ...a, ...b }),
	});
}
