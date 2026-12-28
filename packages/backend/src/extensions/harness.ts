import { isAbsolute } from "node:path";
import { SKILL_POLICY_CHANNEL } from "@gyoungwe/drone-contracts";
import type { MemoryProposalBasis } from "@gyoungwe/drone-contracts/nsh-protocol";
import { createLogger } from "../log";
import type { MemorySyncBus } from "../services/memory-sync-bus";
import type { ExtensionAPI, ExtensionContext, InlineExtension, ToolDefinition } from "../session-engine/sdk";
import {
	ASK_USER_ANSWERED_TOPIC,
	type AskUserAutoApplyDeps,
	buildAskUserMemoryProposal,
	buildProposalResolutionKey,
	consumeTrustedAskUserAnsweredEvent,
	normalizeHostAlias,
	routeAskUserMemoryProposal,
} from "./ask-user-memory-proposal";
import { attachCapabilityAcquireBridge, type CapabilityAcquireBridgeDeps } from "./capability-acquire-bridge";
import type { HostCredentialVault } from "./credential-vault";
import { applyRemoteWorkspaceSection, type ResolveRemoteWorkspaceFn } from "./harness-remote-workspace";
import type { EventBus, HostEventHub } from "./host-events";
import type { HostLocalEmbedBridge } from "./local-embed-host";
import { attachMemoryHostBridges, type MemoryVectorLookupFn } from "./memory-host-bridges";
import { attachPdfRenderBridge, type PdfRenderBridgeOptions } from "./pdf-render-bridge";
import { emitSessionCompacted } from "./pi-bots-budget";

const log = createLogger("harness");

/** Brands the extensions export; `Symbol.for` makes them the same symbol without importing the package. */
export const KNOWLEDGE_CREDENTIAL_BRAND = Symbol.for("@gyoungwe/pi-knowledge/credential@1");
export const RESEARCH_CREDENTIAL_BRAND = Symbol.for("@gyoungwe/pi-research/credential@1");

export interface MemoryChange {
	readonly action: string;
	readonly layer: string;
	readonly file: string;
	readonly revisionId: number;
	readonly hash: string | null;
	readonly sessionId: string;
	readonly projectPath?: string;
}

export type PendingMemoryProposal = import("@drone/shared").PendingMemoryProposal & {
	basis?: MemoryProposalBasis;
	userQuote?: string;
	sourceSessionId?: string;
	sourceProjectCwd?: string;
	legacyUnscoped?: boolean;
	resolutionKey?: string;
	host?: string;
	resolve?: (choice?: "project" | "global" | "discard") => void;
};
export interface HarnessDeps {
	readonly credentials?: Pick<HostCredentialVault, "webdav" | "zotero">;
	readonly hostEvents: HostEventHub;
	/** pi-core memory change receipts (verified by the receiver against pi-core history). */
	readonly onMemoryChanged?: (sessionId: string, cwd: string, change: MemoryChange) => void;
	/** Host tools offered to extensions (`compute_rerun`, `compute_sandbox_run`); main sessions only. */
	readonly tools?: readonly ToolDefinition[];
	readonly watchProposals?: (read: () => PendingMemoryProposal[]) => () => void;
	/** Optional host PDF page visual renderer (`pi-research:render-pdf-pages` v1). */
	readonly pdfRender?: PdfRenderBridgeOptions;
	/** Optional host capability acquire bridge (`drone:capability-acquire/v1`); main sessions only. */
	readonly capabilityAcquire?: CapabilityAcquireBridgeDeps;
	/** Main bot skills removed by its runtime capability policy; queried by the router over pi.events. */
	readonly excludedSkillNames?: readonly string[];
	/** Host singleton 384-dim local embedder bridge (`__local__`). */
	readonly localEmbed?: HostLocalEmbedBridge;
	/** Optional single-transaction access-frequency callback for recalled memory keys. */
	readonly recordMemoryAccess?: (
		keys: readonly string[],
		candidates?: readonly Record<string, unknown>[],
		sessionCwd?: string,
	) => Promise<void> | void;
	/** Optional auto-apply handler for confirmed `ask_user` preferences (L1/L2/L3 risk routing). */
	readonly askUserMemory?: AskUserAutoApplyDeps;
	/** Optional multi-window memory sync bus attached to active sessions. */
	readonly memorySyncBus?: MemorySyncBus;
	/** Host agent directory used for persisting `drone:memory-conflict/v1` events. */
	readonly agentDir?: string;
	/** Read-only `memory-vectors.sqlite` lookup injected into Layer 1 semantic recall. */
	readonly memoryVectorLookup?: MemoryVectorLookupFn;
	/** Optional resolver returning the project's bound remote compute host & directory. */
	readonly resolveRemoteWorkspace?: ResolveRemoteWorkspaceFn;
}

type Payload = Record<string, unknown>;
const isPayload = (value: unknown): value is Payload =>
	value !== null && typeof value === "object" && (value as Payload).v === 1;
const replyOf = (payload: Payload) =>
	typeof payload.reply === "function" ? (payload.reply as (value: unknown) => void) : undefined;

interface Session {
	readonly id: string;
	readonly cwd: string;
	readonly kind: "main" | "bot";
	readonly projectTrusted: boolean;
}

function credentialListeners(bus: EventBus, deps: HarnessDeps): (() => void)[] {
	const vault = deps.credentials;
	if (!vault) return [];
	return [
		bus.on("pi-knowledge:credential", (raw) => {
			if (!isPayload(raw) || raw.kind !== "webdav" || typeof raw.endpoint !== "string") return;
			replyOf(raw)?.(
				vault
					.webdav(raw.endpoint)
					.then((found) => (found ? { [KNOWLEDGE_CREDENTIAL_BRAND]: true, v: 1, ...found } : null))
					.catch(() => null),
			);
		}),
		bus.on("pi-research:credential", (raw) => {
			if (!isPayload(raw) || raw.service !== "zotero") return;
			replyOf(raw)?.(
				vault
					.zotero()
					.then((found) => (found ? { [RESEARCH_CREDENTIAL_BRAND]: true, v: 1, ...found } : null))
					.catch(() => null),
			);
		}),
	];
}

const VALID_PROPOSAL_TYPES = new Set(["user", "feedback", "project", "reference"]);
const MAX_USER_QUOTE_LEN = 500;

const parseSuggestedType = (v: unknown) =>
	typeof v === "string" && VALID_PROPOSAL_TYPES.has(v)
		? (v as "user" | "feedback" | "project" | "reference")
		: undefined;
const parseSuggestedLayer = (v: unknown) => (v === "project" || v === "global" ? v : undefined);
const parseBasis = (v: unknown): MemoryProposalBasis | undefined =>
	v === "user-stated" || v === "ask-user-confirmed" ? v : undefined;
const parseAbsolutePath = (v: unknown) =>
	typeof v === "string" && v.trim() && !v.includes("\0") && isAbsolute(v.trim()) ? v.trim() : undefined;
const normalizeProposalContent = (v: string) => v.replaceAll(/\s+/g, " ").trim();
const nonEmptyString = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function makeProposalResolver(
	pi: ExtensionAPI,
	meta: {
		readonly traceId: string;
		readonly suggestedTitle: string;
		readonly suggestedContent: string;
		readonly cleanGateTraceId?: string;
		readonly cleanResolutionKey?: string;
		readonly parsedType?: "user" | "feedback" | "project" | "reference";
		readonly parsedLayer?: "project" | "global";
	},
) {
	return (choice?: "project" | "global" | "discard") => {
		const resolutionKey =
			meta.cleanResolutionKey ??
			buildProposalResolutionKey({
				traceId: meta.traceId,
				name: meta.suggestedTitle,
				body: meta.suggestedContent,
				type: meta.parsedType,
				layer: choice === "project" || choice === "global" ? choice : meta.parsedLayer,
			});
		pi.appendEntry("pi-core.memory-resolution.v1", {
			v: 1,
			traceId: meta.traceId,
			resolutionKey,
			resolvedAt: new Date().toISOString(),
			...(choice ? { choice } : {}),
			...(meta.cleanGateTraceId ? { gateTraceId: meta.cleanGateTraceId } : {}),
		});
	};
}

function parseProposalEntry(
	data: Payload,
	timestamp: string,
	ctx: ExtensionContext,
	pi: ExtensionAPI,
): PendingMemoryProposal | null {
	const { traceId, suggestedTitle, suggestedContent } = data;
	if (
		typeof traceId !== "string" ||
		!traceId.trim() ||
		typeof suggestedTitle !== "string" ||
		typeof suggestedContent !== "string" ||
		!suggestedTitle.trim() ||
		!suggestedContent.trim()
	)
		return null;
	const cleanGateTraceId = nonEmptyString(data.gateTraceId);
	const parsedType = parseSuggestedType(data.suggestedType);
	const parsedLayer = parseSuggestedLayer(data.suggestedLayer);
	const parsedBasis = parseBasis(data.basis);
	const cleanQuote = nonEmptyString(data.userQuote)?.slice(0, MAX_USER_QUOTE_LEN);
	const cleanSourceSessionId = nonEmptyString(data.sourceSessionId);
	const cleanSourceProjectCwd = parseAbsolutePath(data.sourceProjectCwd);
	const cleanResolutionKey = nonEmptyString(data.resolutionKey);
	const cleanHost = parsedType === "reference" ? normalizeHostAlias(data.host) : undefined;
	return {
		sessionId: cleanSourceSessionId ?? "",
		cwd: cleanSourceProjectCwd ?? ctx.cwd,
		traceId,
		...(cleanGateTraceId ? { gateTraceId: cleanGateTraceId } : {}),
		worthMemory: true,
		worthVault: false,
		createdAt: Date.parse(timestamp),
		suggestedTitle,
		suggestedContent,
		...(parsedBasis ? { basis: parsedBasis } : {}),
		...(cleanQuote ? { userQuote: cleanQuote } : {}),
		...(cleanSourceSessionId ? { sourceSessionId: cleanSourceSessionId } : {}),
		...(cleanSourceProjectCwd ? { sourceProjectCwd: cleanSourceProjectCwd } : {}),
		...(cleanSourceSessionId === undefined ? { legacyUnscoped: true } : {}),
		...(cleanResolutionKey ? { resolutionKey: cleanResolutionKey } : {}),
		...(parsedType ? { suggestedType: parsedType } : {}),
		...(parsedLayer ? { suggestedLayer: parsedLayer } : {}),
		...(cleanHost ? { host: cleanHost } : {}),
		resolve: makeProposalResolver(pi, {
			traceId,
			suggestedTitle,
			suggestedContent,
			cleanGateTraceId,
			cleanResolutionKey,
			parsedType,
			parsedLayer,
		}),
	};
}

function proposals(ctx: ExtensionContext, pi: ExtensionAPI): PendingMemoryProposal[] {
	if (!ctx.isProjectTrusted()) return [];
	const items = new Map<string, PendingMemoryProposal>();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || !isPayload(entry.data)) continue;
		const traceId = entry.data.traceId;
		if (typeof traceId !== "string" || !traceId.trim()) continue;
		if (entry.customType === "pi-core.memory-resolution.v1") items.delete(traceId);
		if (entry.customType !== "pi-core.memory-proposal.v1") continue;
		const parsed = parseProposalEntry(entry.data, entry.timestamp, ctx, pi);
		if (parsed) items.set(parsed.traceId, parsed);
	}
	return [...items.values()];
}

function askUserProposalListeners(
	bus: EventBus,
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	deps: HarnessDeps,
	session: Session,
): (() => void)[] {
	if (session.kind !== "main") return [];
	return [
		bus.on(ASK_USER_ANSWERED_TOPIC, (raw) => {
			const trusted = consumeTrustedAskUserAnsweredEvent(raw, session.id);
			if (!trusted || !ctx.isProjectTrusted?.() || !Array.isArray(trusted.request?.questions)) return;
			const entry = buildAskUserMemoryProposal({
				sessionId: session.id,
				cwd: session.cwd,
				request: trusted.request,
				response: trusted.response,
			});
			if (!entry) return;
			const existing = proposals(ctx, pi);
			const norm = normalizeProposalContent(entry.suggestedContent);
			if (
				existing.some(
					(i) =>
						i.traceId === entry.traceId ||
						(i.resolutionKey && i.resolutionKey === entry.resolutionKey) ||
						normalizeProposalContent(i.suggestedContent ?? "") === norm,
				)
			)
				return;
			void routeAskUserMemoryProposal(entry, {
				autoApply: deps.askUserMemory,
				emitProposal: (e) => pi.appendEntry("pi-core.memory-proposal.v1", e),
			}).catch((err) => log.warn("ask_user memory route failed", { error: String(err) }));
		}),
	];
}

function skillPolicyListeners(bus: EventBus, deps: HarnessDeps, session: Session): (() => void)[] {
	const excluded = [...new Set(deps.excludedSkillNames ?? [])]
		.filter((name) => name.length > 0)
		.slice(0, 256);
	if (session.kind !== "main" || !excluded.length) return [];
	return [
		bus.on(SKILL_POLICY_CHANNEL, (raw) => {
			if (!isPayload(raw) || raw.sessionId !== session.id || !Array.isArray(raw.excludedSkills)) return;
			const target = raw.excludedSkills;
			if (
				Object.isFrozen(target) ||
				!Object.isExtensible(target) ||
				!target.every((name) => typeof name === "string")
			)
				return;
			for (const name of excluded) if (!target.includes(name)) target.push(name);
		}),
	];
}

function attachSessionBridges(
	bus: EventBus,
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	deps: HarnessDeps,
	session: Session,
): (() => void)[] {
	const rec = deps.recordMemoryAccess;
	const recordAccess = rec
		? (keys: readonly string[], cands?: readonly Record<string, unknown>[]) => rec(keys, cands, session.cwd)
		: undefined;
	const isMain = session.kind === "main";
	return [
		...credentialListeners(bus, deps),
		...skillPolicyListeners(bus, deps, session),
		...askUserProposalListeners(bus, ctx, pi, deps, session),
		...(deps.memorySyncBus
			? [deps.memorySyncBus.attachSession(session.id, session.projectTrusted ? session.cwd : undefined, bus)]
			: []),
		...(isMain && deps.watchProposals ? [deps.watchProposals(() => proposals(ctx, pi))] : []),
		...(deps.pdfRender ? [attachPdfRenderBridge(bus, session.cwd, deps.pdfRender)] : []),
		...(isMain && deps.capabilityAcquire
			? [attachCapabilityAcquireBridge(bus, session, deps.capabilityAcquire)]
			: []),
		...(deps.localEmbed ? [deps.localEmbed.attachToEventBus(bus, { recordAccess })] : []),
		...attachMemoryHostBridges(bus, ctx, deps, session),
		...(isMain ? [deps.hostEvents.attach(session.id, session.cwd, bus)] : []),
	];
}

/**
 * The harness side of the pure Pi extension contracts (HOST-CUTOVER-PLAN §1), one per session.
 * Identity, cwd and authorization come from the host's own session context, never from payloads;
 * requests for another session id are left unanswered.
 */
export function makeHarnessExtension(deps: HarnessDeps, kind: "main" | "bot"): InlineExtension {
	return {
		name: "drone-host",
		factory: (pi: ExtensionAPI) => {
			if (kind === "main") {
				for (const tool of deps.tools ?? []) pi.registerTool(tool);
			}
			let detach: (() => void)[] = [];
			let currentSession: Session | undefined;
			let auditedEntries = 0;
			const stop = () => {
				for (const off of detach) off();
				detach = [];
				currentSession = undefined;
			};
			pi.on("session_start", (_event, ctx: ExtensionContext) => {
				stop();
				const session: Session = {
					id: ctx.sessionManager.getSessionId(),
					cwd: ctx.cwd,
					kind,
					projectTrusted: ctx.isProjectTrusted?.() === true,
				};
				currentSession = session;
				auditedEntries = ctx.sessionManager.getBranch().length;
				detach = attachSessionBridges(pi.events as EventBus, ctx, pi, deps, session);
			});
			pi.on("before_agent_start", async (event) => {
				deps.memorySyncBus?.pollExternalChanges();
				if (currentSession)
					await applyRemoteWorkspaceSection(event, currentSession, deps.resolveRemoteWorkspace);
			});
			pi.on("agent_end", (_event, ctx: ExtensionContext) => {
				const branch = ctx.sessionManager.getBranch();
				const forged = deps.hostEvents.forgedIds(branch.slice(auditedEntries));
				auditedEntries = branch.length;
				if (forged.length) {
					log.warn("inquiry facts cite host events this host never published", { count: forged.length });
					if (ctx.hasUI)
						ctx.ui.notify(
							`Inquiry recorded ${forged.length} host event(s) Drone did not publish.`,
							"warning",
						);
				}
			});
			pi.on("tool_result", (event, ctx) => {
				if (event.toolName !== "memory_save" || event.isError || !isPayload(event.details)) return;
				const { action, layer, file, revisionId, hash } = event.details;
				if (
					typeof action !== "string" ||
					(layer !== "project" && layer !== "global") ||
					typeof file !== "string" ||
					typeof revisionId !== "number" ||
					(hash !== null && typeof hash !== "string")
				)
					return;
				const sessionId = ctx.sessionManager.getSessionId();
				deps.onMemoryChanged?.(sessionId, ctx.cwd, { action, layer, file, revisionId, hash, sessionId });
			});
			pi.on("session_compact", (event, ctx: ExtensionContext) => {
				if (kind === "main") emitSessionCompacted(pi.events as EventBus, event, ctx);
			});
			pi.on("session_shutdown", stop);
		},
	};
}
