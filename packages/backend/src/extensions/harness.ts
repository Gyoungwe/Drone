import { SKILL_POLICY_CHANNEL } from "@gyoungwe/drone-harness/extension";
import type { DecisionPoint } from "../decisions/decision-point";
import { createLogger } from "../log";
import type { ExtensionAPI, ExtensionContext, InlineExtension, ToolDefinition } from "../session-engine/sdk";
import type { HostCredentialVault } from "./credential-vault";
import { attachHarnessDecisionBridge, type PendingMemoryProposal } from "./harness-decision-bridge";
import type { EventBus, HostEventHub } from "./host-events";
import { attachJevHostAwareness, type JevHostDecisionModel } from "./jev-host-awareness";
import type { KnowledgeReader } from "./knowledge-reader";
import { attachPdfRenderBridge, type PdfRenderBridgeOptions } from "./pdf-render-bridge";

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

export interface HarnessDeps {
	readonly credentials?: Pick<HostCredentialVault, "webdav" | "zotero">;
	readonly hostEvents: HostEventHub;
	/** pi-core memory change receipts (verified by the receiver against pi-core history). */
	readonly onMemoryChanged?: (sessionId: string, cwd: string, change: MemoryChange) => void;
	/** Host tools offered to extensions (`compute_rerun`, `compute_sandbox_run`); main sessions only. */
	readonly tools?: readonly ToolDefinition[];
	/** Read-only Jev settings & probe port plus optional corpus/outcome capture for main sessions. */
	readonly decisionModel?: JevHostDecisionModel &
		Partial<Pick<DecisionPoint, "recordExternalDecision" | "recordOutcome">>;
	/** Read-only Vault query port for bounded recall coarse candidate retrieval. */
	readonly knowledge?: Pick<KnowledgeReader, "query">;
	readonly projectAliases?: (cwd: string, projectTrusted: boolean) => Promise<readonly string[]>;
	readonly watchProposals?: (read: () => PendingMemoryProposal[]) => () => void;
	/** Optional host PDF page visual renderer (`pi-research:render-pdf-pages` v1). */
	readonly pdfRender?: PdfRenderBridgeOptions;
	/** Main bot skills removed by its runtime capability policy; queried by the router over pi.events. */
	readonly excludedSkillNames?: readonly string[];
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
			const reply = replyOf(raw);
			const endpoint = raw.endpoint;
			reply?.(
				vault
					.webdav(endpoint)
					.then((found) =>
						found
							? {
									[KNOWLEDGE_CREDENTIAL_BRAND]: true,
									v: 1,
									username: found.username,
									password: found.password,
								}
							: null,
					)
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

function proposals(ctx: ExtensionContext, pi: ExtensionAPI): PendingMemoryProposal[] {
	if (!ctx.isProjectTrusted()) return [];
	const items = new Map<string, PendingMemoryProposal>();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || !isPayload(entry.data)) continue;
		const { traceId, suggestedTitle, suggestedContent } = entry.data;
		if (typeof traceId !== "string" || !traceId.trim()) continue;
		if (entry.customType === "pi-core.memory-resolution.v1") items.delete(traceId);
		if (
			entry.customType !== "pi-core.memory-proposal.v1" ||
			typeof suggestedTitle !== "string" ||
			typeof suggestedContent !== "string" ||
			!suggestedTitle.trim() ||
			!suggestedContent.trim()
		)
			continue;
		items.set(traceId, {
			sessionId: ctx.sessionManager.getSessionId(),
			cwd: ctx.cwd,
			traceId,
			worthMemory: true,
			worthVault: false,
			createdAt: Date.parse(entry.timestamp),
			suggestedTitle,
			suggestedContent,
			resolve: () => pi.appendEntry("pi-core.memory-resolution.v1", { v: 1, traceId }),
		});
	}
	return [...items.values()];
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
				if (deps.decisionModel) attachJevHostAwareness(pi, deps.decisionModel);
			}
			let detach: (() => void)[] = [];
			let auditedEntries = 0;
			const stop = () => {
				for (const off of detach) off();
				detach = [];
			};
			pi.on("session_start", (_event, ctx: ExtensionContext) => {
				stop();
				const session: Session = {
					id: ctx.sessionManager.getSessionId(),
					cwd: ctx.cwd,
					kind,
					projectTrusted: ctx.isProjectTrusted?.() === true,
				};
				const bus = pi.events as EventBus;
				auditedEntries = ctx.sessionManager.getBranch().length;
				detach = [
					...credentialListeners(bus, deps),
					...skillPolicyListeners(bus, deps, session),
					...(kind === "main" && deps.watchProposals ? [deps.watchProposals(() => proposals(ctx, pi))] : []),
					...(deps.pdfRender ? [attachPdfRenderBridge(bus, session.cwd, deps.pdfRender)] : []),
					...(kind === "main"
						? [
								deps.hostEvents.attach(session.id, session.cwd, bus),
								attachHarnessDecisionBridge(bus, session.id, session.cwd, {
									decisionModel: deps.decisionModel,
									knowledge: deps.knowledge,
									projectTrusted: session.projectTrusted,
									projectAliases: deps.projectAliases,
								}),
							]
						: []),
				];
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
			pi.on("session_shutdown", stop);
		},
	};
}
