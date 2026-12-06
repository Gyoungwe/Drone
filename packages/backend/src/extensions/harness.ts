import { createLogger } from "../log";
import type { ExtensionAPI, ExtensionContext, InlineExtension, ToolDefinition } from "../session-engine/sdk";
import type { HostCredentialVault } from "./credential-vault";
import type { EventBus, HostEventHub } from "./host-events";
import { attachJevHostAwareness, type JevHostDecisionModel } from "./jev-host-awareness";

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
	/** Read-only Jev settings & probe port for main-session host awareness. */
	readonly decisionModel?: JevHostDecisionModel;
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

function memoryListeners(bus: EventBus, deps: HarnessDeps, session: Session): (() => void)[] {
	return [
		bus.on("pi-core:memory.changed", (raw) => {
			if (!isPayload(raw) || raw.sessionId !== session.id) return;
			const { action, layer, file, revisionId, hash } = raw;
			if ([action, layer, file].some((value) => typeof value !== "string") || typeof revisionId !== "number")
				return;
			if (hash !== null && typeof hash !== "string") return;
			deps.onMemoryChanged?.(session.id, session.cwd, raw as unknown as MemoryChange);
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
				const session: Session = { id: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, kind };
				const bus = pi.events as EventBus;
				auditedEntries = ctx.sessionManager.getBranch().length;
				detach = [
					...credentialListeners(bus, deps),
					...memoryListeners(bus, deps, session),
					...(kind === "main" ? [deps.hostEvents.attach(session.id, session.cwd, bus)] : []),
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
