import type { EventBus, ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import {
	buildInstallDetails,
	type CapabilityInstallStatus,
	isBlockedVendor,
	makeCancelledProposeDetails,
	resolveMcpServerName,
	standaloneFallback,
} from "./standalone.ts";

export type { CapabilityInstallStatus };
export const CAPABILITY_ACQUIRE_TOOL_NAME = "capability_acquire" as const;
export const CAPABILITY_ACQUIRE_CHANNEL = "drone:capability-acquire/v1" as const;
export type CapabilityAcquireAction =
	| "inspect_catalog"
	| "propose"
	| "search"
	| "preview_skill"
	| "install_skill"
	| "install_mcp";

export interface CapabilityAcquireHostResponse {
	readonly ok: boolean;
	readonly data?: Record<string, unknown>;
	readonly reloadDeferred?: boolean;
	readonly failureReason?: string;
	readonly error?: string;
}

export interface CapabilityAcquireHostRequest {
	readonly v: 1;
	readonly action: CapabilityAcquireAction;
	readonly cwd: string;
	readonly projectTrusted: boolean;
	readonly input: Record<string, unknown>;
	readonly signal?: AbortSignal;
	/** Claim handling synchronously during `emit`; returns a private single-use reply callback. */
	claim(): (response: CapabilityAcquireHostResponse) => void;
}

const PROPOSE_TYPES = Type.Union([
	Type.Literal("install_missing"),
	Type.Literal("enable_existing"),
	Type.Literal("update_upstream"),
	Type.Literal("dedup_archive"),
]);
const INSPECT_KINDS = Type.Array(
	Type.Union([
		Type.Literal("pack"),
		Type.Literal("skill"),
		Type.Literal("mcp"),
		Type.Literal("update"),
		Type.Literal("redundancy"),
	]),
	{ maxLength: 5 },
);
const parameters = Type.Object(
	{
		action: Type.Union([
			Type.Literal("inspect_catalog"),
			Type.Literal("propose"),
			Type.Literal("search"),
			Type.Literal("install_skill"),
			Type.Literal("install_mcp"),
		]),
		kind: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("skill"), Type.Literal("mcp")])),
		kinds: Type.Optional(INSPECT_KINDS),
		domain: Type.Optional(Type.String({ maxLength: 64 })),
		proposalType: Type.Optional(PROPOSE_TYPES),
		targetId: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
		reason: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
		query: Type.Optional(Type.String({ maxLength: 200 })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
		source: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
		slug: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		scope: Type.Optional(Type.Union([Type.Literal("global"), Type.Literal("project")])),
		overwrite: Type.Optional(Type.Boolean()),
		previewOnly: Type.Optional(Type.Boolean()),
		id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		name: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		transport: Type.Optional(Type.Union([Type.Literal("streamable-http"), Type.Literal("stdio")])),
		url: Type.Optional(Type.String({ maxLength: 1024 })),
		command: Type.Optional(Type.String({ maxLength: 256 })),
		args: Type.Optional(Type.Array(Type.String({ maxLength: 512 }), { maxLength: 32 })),
		env: Type.Optional(Type.Record(Type.String({ maxLength: 64 }), Type.String({ maxLength: 512 }))),
		exposure: Type.Optional(Type.Union([Type.Literal("deferred"), Type.Literal("codemode")])),
	},
	{ additionalProperties: false },
);

const PROPOSE_ALLOWED_KEYS = new Set(["action", "proposalType", "targetId", "reason"]);

type AcquireInput = Static<typeof parameters>;
type ConfirmFn = (title: string, message: string, opts?: { signal?: AbortSignal }) => Promise<boolean>;

interface HostContext {
	readonly events: Pick<EventBus, "emit"> | undefined;
	readonly cwd: string;
	readonly projectTrusted: boolean;
	readonly isBusy: boolean;
	readonly confirm: ConfirmFn | undefined;
	readonly signal: AbortSignal | undefined;
	readonly getRegisteredTools: (() => readonly string[]) | undefined;
}

async function requestHost(
	events: Pick<EventBus, "emit"> | undefined,
	payload: Omit<CapabilityAcquireHostRequest, "v" | "claim">,
): Promise<CapabilityAcquireHostResponse | null> {
	if (!events) return null;
	const cancelledRes = (): CapabilityAcquireHostResponse => ({
		ok: false,
		error: "Operation cancelled",
		data: { applied: false, cancelled: true, errorCode: "CANCELLED" },
	});
	if (payload.action === "propose" && payload.signal?.aborted) return cancelledRes();
	const claims: Promise<CapabilityAcquireHostResponse>[] = [];
	let closed = false;
	events.emit(CAPABILITY_ACQUIRE_CHANNEL, {
		v: 1,
		...payload,
		claim() {
			if (closed) return () => undefined;
			let settled = false;
			let resolveClaim!: (response: CapabilityAcquireHostResponse) => void;
			claims.push(new Promise<CapabilityAcquireHostResponse>((res) => (resolveClaim = res)));
			return (response) => {
				if (settled) return;
				settled = true;
				resolveClaim(response);
			};
		},
	} satisfies CapabilityAcquireHostRequest);
	closed = true;
	if (!claims.length) return null;
	const settledPromise = Promise.all(claims).then(
		(responses) => responses.find((r) => !r.ok) ?? responses[0] ?? null,
	);
	// For propose, wait for the host's authoritative terminal reply so post-commit aborts never contradict the card receipt.
	if (!payload.signal || payload.action === "propose") return settledPromise;
	if (payload.signal.aborted) return cancelledRes();
	return await new Promise<CapabilityAcquireHostResponse | null>((resolve, reject) => {
		const onAbort = () => resolve(cancelledRes());
		payload.signal?.addEventListener("abort", onAbort, { once: true });
		settledPromise.then(
			(val) => {
				payload.signal?.removeEventListener("abort", onAbort);
				resolve(val);
			},
			(err) => {
				payload.signal?.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

async function runInstallSkill(input: AcquireInput, hc: HostContext): Promise<Record<string, unknown>> {
	const source = input.source?.trim();
	if (!source) throw new Error("install_skill requires a non-empty source");
	if (isBlockedVendor([source, input.slug])) throw new Error("Blocked proprietary vendor (Augmented-Nature)");
	const scope = input.scope ?? "global";
	const common = {
		source,
		...(input.slug ? { slug: input.slug } : {}),
		scope,
		overwrite: Boolean(input.overwrite),
	};
	const previewRes = await requestHost(hc.events, {
		action: "preview_skill",
		cwd: hc.cwd,
		projectTrusted: hc.projectTrusted,
		input: common,
		signal: hc.signal,
	});
	if (!previewRes) return standaloneFallback("install_skill", { ...common, cwd: hc.cwd });
	if (!previewRes.ok) throw new Error(previewRes.error || "Skill preview failed");
	const p = previewRes.data ?? {};
	if (p.blocked || input.previewOnly) return p;
	if (!hc.confirm) throw new Error("Interactive confirmation is required to install external skills");
	const findings = Array.isArray(p.securityFindings)
		? (p.securityFindings as Array<{ message?: string }>).map((f) => f.message).filter(Boolean)
		: [];
	const msg = [
		`Skill: ${String(p.name ?? source)} (${String(p.slug ?? "")})`,
		`Source: ${String(p.sourceRepo ?? source)}`,
		`Commit SHA: ${String(p.commitSha ?? "HEAD")}`,
		`License: ${String(p.license ?? "unknown")}`,
		`Files: ${String(p.fileCount ?? 0)} (${p.hasScripts ? "contains executable scripts" : "no scripts"})`,
		...(findings.length ? [`Security notes: ${findings.join("; ")}`] : []),
	].join("\n");
	if (!(await hc.confirm("Install external Skill", msg, { signal: hc.signal }))) {
		throw new Error("The user declined installing the skill");
	}
	if (hc.signal?.aborted) throw new Error("Operation cancelled");
	const res = await requestHost(hc.events, {
		action: "install_skill",
		cwd: hc.cwd,
		projectTrusted: hc.projectTrusted,
		input: common,
		signal: hc.signal,
	});
	if (!res) return standaloneFallback("install_skill", { ...common, cwd: hc.cwd });
	if (!res.ok) throw new Error(res.error || "Skill installation failed");
	return buildInstallDetails(
		"install_skill",
		res.data ?? {},
		res.reloadDeferred ?? hc.isBusy,
		res.failureReason,
		hc.getRegisteredTools?.(),
	);
}

async function runInstallMcp(input: AcquireInput, hc: HostContext): Promise<Record<string, unknown>> {
	const [rawId, rawName, transport] = [input.id?.trim(), input.name?.trim(), input.transport];
	if ((!rawId && !rawName) || !transport) throw new Error("install_mcp requires transport and id or name");
	if (isBlockedVendor([rawId, rawName, input.url, input.command, ...(input.args ?? [])])) {
		throw new Error("Blocked proprietary MCP vendor (Augmented-Nature)");
	}
	const serverName = resolveMcpServerName(rawId, rawName);
	const catalogId = rawId || serverName;
	const exposure =
		catalogId.toLowerCase() === "tooluniverse" || serverName.toLowerCase() === "tooluniverse"
			? ("codemode" as const)
			: (input.exposure ?? ("deferred" as const));
	const mcpPayload = {
		serverName,
		transport,
		...(input.url !== undefined ? { url: input.url } : {}),
		...(input.command !== undefined ? { command: input.command } : {}),
		...(input.args !== undefined ? { args: input.args } : {}),
		...(input.env !== undefined ? { env: input.env } : {}),
		exposure,
	};
	if (!hc.confirm) return standaloneFallback("install_mcp", mcpPayload);
	const endpoint =
		transport === "streamable-http"
			? `URL: ${input.url ?? ""}`
			: `Command: ${input.command ?? ""} ${(input.args ?? []).join(" ")}`.trim();
	const msg = [
		`Server: ${rawName || serverName} (${serverName})`,
		`Transport: ${transport}`,
		endpoint,
		`Exposure: ${exposure}`,
	].join("\n");
	if (!(await hc.confirm("Install MCP / Connector", msg, { signal: hc.signal }))) {
		throw new Error("The user declined installing the MCP server");
	}
	if (hc.signal?.aborted) throw new Error("Operation cancelled");
	const res = await requestHost(hc.events, {
		action: "install_mcp",
		cwd: hc.cwd,
		projectTrusted: hc.projectTrusted,
		input: { id: catalogId, name: serverName, ...mcpPayload },
		signal: hc.signal,
	});
	if (!res) return standaloneFallback("install_mcp", mcpPayload);
	if (!res.ok) throw new Error(res.error || "MCP installation failed");
	return buildInstallDetails(
		"install_mcp",
		res.data ?? {},
		res.reloadDeferred ?? hc.isBusy,
		res.failureReason,
		hc.getRegisteredTools?.(),
	);
}

const callHost = (hc: HostContext, action: CapabilityAcquireAction, input: Record<string, unknown>) =>
	requestHost(hc.events, {
		action,
		cwd: hc.cwd,
		projectTrusted: hc.projectTrusted,
		input,
		signal: hc.signal,
	});

async function runInspectCatalog(input: AcquireInput, hc: HostContext): Promise<Record<string, unknown>> {
	const payload = {
		...(input.query !== undefined ? { query: input.query.trim() } : {}),
		...(input.domain !== undefined ? { domain: input.domain.trim() } : {}),
		...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
		limit: input.limit ?? 10,
	};
	const res = await callHost(hc, "inspect_catalog", payload);
	if (!res)
		return {
			...standaloneFallback("search", { query: input.query ?? "", kind: "all" }),
			action: "inspect_catalog",
		};
	if (!res.ok) throw new Error(res.error || "Catalog inspection failed");
	return res.data ?? { action: "inspect_catalog", candidates: [] };
}

async function runPropose(
	raw: Record<string, unknown>,
	input: AcquireInput,
	hc: HostContext,
): Promise<Record<string, unknown>> {
	const badKey = Object.keys(raw).find((k) => !PROPOSE_ALLOWED_KEYS.has(k) && raw[k] !== undefined);
	if (badKey)
		return {
			proposed: false,
			applied: false,
			error: "UNTRUSTED_PROPOSAL_TARGET",
			message: `Forbidden propose field "${badKey}"`,
		};
	const [proposalType, targetId, reason] = [
		input.proposalType,
		input.targetId?.trim() ?? "",
		input.reason?.trim() ?? "",
	];
	if (!proposalType || !targetId || !reason) {
		return {
			proposed: false,
			applied: false,
			error: "INVALID_ARGS",
			message: "propose requires proposalType, targetId, and reason",
		};
	}
	const res = await callHost(hc, "propose", { proposalType, targetId, reason });
	if (!res) {
		return {
			status: "standalone_manual",
			action: "propose",
			proposed: false,
			applied: false,
			advisoryOnly: true,
			proposalType,
			targetId,
			reason,
		};
	}
	if (!res.ok) {
		if (res.data?.applied === true) return res.data;
		if (hc.signal?.aborted || res.data?.cancelled === true || res.error === "Operation cancelled") {
			return makeCancelledProposeDetails(proposalType, targetId, res.error);
		}
		throw new Error(res.error || "Resource proposal failed");
	}
	return res.data ?? { proposed: false, applied: false };
}

export function makeCapabilityAcquireTool(
	events?: Pick<EventBus, "emit">,
	getRegisteredTools?: () => readonly string[],
): ToolDefinition<typeof parameters> {
	return {
		name: CAPABILITY_ACQUIRE_TOOL_NAME,
		label: "Capability · acquire",
		description:
			"Inspect local scientific pack/skill/MCP/update/redundancy catalogs (inspect_catalog), propose verified resource changes inline for user confirmation with same-turn hot reload (propose), or search/install catalogs.",
		exposure: "deferred",
		parameters,
		execute: async (_id, raw, signal, _update, ctx) => {
			const input = raw as AcquireInput;
			const ctxTrust = (ctx as { isProjectTrusted?: () => boolean }).isProjectTrusted;
			const hc: HostContext = {
				events,
				cwd: ctx.cwd || process.cwd(),
				projectTrusted: typeof ctxTrust === "function" ? ctxTrust.call(ctx) === true : false,
				isBusy: typeof ctx.isIdle === "function" ? !ctx.isIdle() : false,
				confirm: typeof ctx.ui?.confirm === "function" ? ctx.ui.confirm.bind(ctx.ui) : undefined,
				signal,
				getRegisteredTools,
			};
			let details: Record<string, unknown>;
			if (input.action === "inspect_catalog") {
				details = await runInspectCatalog(input, hc);
			} else if (input.action === "propose") {
				details = await runPropose(raw as Record<string, unknown>, input, hc);
			} else if (input.action === "search") {
				const query = (input.query ?? "").trim();
				if (!query) throw new Error("search requires a non-empty query");
				const [kind, limit] = [input.kind ?? ("all" as const), input.limit ?? 10];
				const res = await callHost(hc, "search", { query, kind, limit });
				if (!res) details = standaloneFallback("search", { query, kind });
				else if (!res.ok) throw new Error(res.error || "Capability search failed");
				else details = res.data ?? { action: "search", query, kind, skills: [], mcps: [] };
			} else {
				details =
					input.action === "install_skill"
						? await runInstallSkill(input, hc)
						: await runInstallMcp(input, hc);
			}
			return { content: [{ type: "text", text: JSON.stringify(details) }], details };
		},
	};
}

export function registerCapabilityAcquire(pi: ExtensionAPI): void {
	pi.registerTool(makeCapabilityAcquireTool(pi.events, () => pi.getAllTools().map((t) => t.name)));
}
