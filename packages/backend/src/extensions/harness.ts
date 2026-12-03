import type { BotMemoryAccess } from "@drone/shared";
import { createLogger } from "../log";
import type { ExtensionAPI, ExtensionContext, InlineExtension, ToolDefinition } from "../session-engine/sdk";
import type { HostCredentialVault } from "./credential-vault";
import type { EventBus, HostEventHub } from "./host-events";
import type { TaskAuthorizations } from "./task-authorization";

const log = createLogger("harness");

/** Brands the extensions export; `Symbol.for` makes them the same symbol without importing the package. */
export const KNOWLEDGE_CREDENTIAL_BRAND = Symbol.for("@gyoungwe/pi-knowledge/credential@1");
export const RESEARCH_CREDENTIAL_BRAND = Symbol.for("@gyoungwe/pi-research/credential@1");
export const MEMORY_CONTEXT_BRAND = Symbol.for("@gyoungwe/pi-core/memory-context@1");

export interface BotIdentity {
	readonly botId: string;
	readonly defaultLayer?: "project" | "global";
	readonly access?: BotMemoryAccess;
}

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
	readonly authorizations: TaskAuthorizations;
	readonly hostEvents: HostEventHub;
	/** Bot identity of a child session the host itself started; undefined for everything else. */
	readonly botIdentity?: (sessionId: string) => BotIdentity | undefined;
	/** The main bot, re-read on every pi-core answer in main sessions (`memory_save` writes as `bot:main`). */
	readonly mainIdentity?: () => Promise<BotIdentity>;
	/** pi-core memory change receipts (verified by the receiver against pi-core history). */
	readonly onMemoryChanged?: (sessionId: string, cwd: string, change: MemoryChange) => void;
	readonly onDecision?: (sessionId: string, record: Record<string, unknown>) => void;
	/** Host tools offered to extensions (`compute_rerun`, `compute_sandbox_run`); main sessions only. */
	readonly tools?: readonly ToolDefinition[];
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

const memoryContext = (identity: BotIdentity) => ({
	[MEMORY_CONTEXT_BRAND]: true,
	v: 1,
	author: `bot:${identity.botId}`,
	...(identity.defaultLayer ? { defaultLayer: identity.defaultLayer } : {}),
	...(identity.access ? { access: identity.access } : {}),
});

function memoryListeners(bus: EventBus, deps: HarnessDeps, session: Session): (() => void)[] {
	return [
		bus.on("pi-core:memory.context", (raw) => {
			if (!isPayload(raw) || raw.sessionId !== session.id) return;
			const identity = session.kind === "bot" ? deps.botIdentity?.(session.id) : deps.mainIdentity?.();
			if (!identity) return;
			replyOf(raw)?.(Promise.resolve(identity).then(memoryContext));
		}),
		bus.on("pi-core:memory.changed", (raw) => {
			if (!isPayload(raw) || raw.sessionId !== session.id) return;
			const { action, layer, file, revisionId, hash } = raw;
			if ([action, layer, file].some((value) => typeof value !== "string") || typeof revisionId !== "number")
				return;
			if (hash !== null && typeof hash !== "string") return;
			deps.onMemoryChanged?.(session.id, session.cwd, raw as unknown as MemoryChange);
		}),
		bus.on("pi-core:task.decision", (raw) => {
			if (!isPayload(raw) || !raw.record || typeof raw.record !== "object") return;
			deps.onDecision?.(session.id, raw.record as Record<string, unknown>);
		}),
	];
}

function taskListeners(bus: EventBus, deps: HarnessDeps, session: Session): (() => void)[] {
	return [
		bus.on("pi-core:task.authorized", (raw) => {
			if (!isPayload(raw) || raw.sessionId !== session.id) return;
			const claim = raw.authorization as {
				taskId?: unknown;
				writeRoots?: unknown;
				contractHash?: unknown;
			} | null;
			if (claim === null) {
				deps.authorizations.apply(session.id, session.cwd, null);
				return;
			}
			if (
				typeof claim?.taskId !== "string" ||
				typeof claim.contractHash !== "string" ||
				!Array.isArray(claim.writeRoots) ||
				!claim.writeRoots.every((root) => typeof root === "string")
			)
				return;
			const roots = deps.authorizations.apply(session.id, session.cwd, {
				taskId: claim.taskId,
				contractHash: claim.contractHash,
				writeRoots: claim.writeRoots as string[],
			});
			log.info("task authorization", session.id, { taskId: claim.taskId, roots: roots.length });
		}),
		bus.on("pi-core:task.read-check", (raw) => {
			if (!isPayload(raw) || raw.sessionId !== session.id || typeof raw.path !== "string") return;
			replyOf(raw)?.(deps.authorizations.allowsRead(session.id, raw.path));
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
		name: "drone-harness",
		factory: (pi: ExtensionAPI) => {
			if (kind === "main") for (const tool of deps.tools ?? []) pi.registerTool(tool);
			let detach: (() => void)[] = [];
			let auditedEntries = 0;
			const stop = () => {
				for (const off of detach) off();
				detach = [];
			};
			pi.on("session_start", (_event, ctx: ExtensionContext) => {
				stop();
				const session: Session = { id: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, kind };
				const bus = pi.events as EventBus;
				auditedEntries = ctx.sessionManager.getBranch().length;
				detach = [
					...credentialListeners(bus, deps),
					...memoryListeners(bus, deps, session),
					...taskListeners(bus, deps, session),
					...(kind === "main" ? [deps.hostEvents.attach(session.id, session.cwd, bus)] : []),
					() => deps.authorizations.forget(session.id),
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
			pi.on("session_shutdown", stop);
		},
	};
}
