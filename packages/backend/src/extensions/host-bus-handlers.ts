import type {
	AskQuestion,
	AskRequest,
	AskResponse,
	PermissionMode,
	SessionRequestSource,
} from "@drone/shared";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { SshHostEntry } from "../compute/ssh-host-config";
import { MAX_SSH_COMMAND_BYTES } from "../compute/ssh-transfer-security";
import type { PermissionRequestMeta } from "../permissions/gate";
import { makeRemoteCommandPolicy } from "../permissions/remote-command-policy";
import { normalizeSshHostTarget } from "../permissions/ssh-host-scope";
import type { AskGate } from "../session/ask-gate";
import type { ChildPermissionContext } from "../tools/subagent/child-permission-context";
import { ASK_USER_ANSWERED_TOPIC, markAskUserAnsweredEvent } from "./ask-user-memory-proposal";
import { getChildEventCaller } from "./child-event-bus";

export { answerLiteratureLookupText, LITERATURE_LOOKUP_TEXT_TOPIC } from "./literature-lookup-bridge";
export {
	bridgeResearchLedgerUpdated,
	RESEARCH_LEDGER_UPDATED_TOPIC,
	subscribeResearchLedgerUpdated,
} from "./research-ledger-events";
export {
	type AnswerSlidesCommandOptions,
	answerSlidesCommand,
	registerActiveSlidesBridgeHost,
	SLIDES_COMMAND_TOPIC,
	type SlidesBridgeHost,
	type SlidesBridgeResponse,
} from "./slides-bridge";

export const PI_CORE_ASK_TOPIC = "pi-core:ask/v1";
export const LAB_TOOLS_SSH_HOSTS_TOPIC = "pi-lab-tools:ssh-hosts/v1";
export const LAB_TOOLS_REMOTE_POLICY_TOPIC = "pi-lab-tools:remote-policy/v1";

interface PiCoreAskPayload {
	v?: unknown;
	sessionId?: unknown;
	toolCallId?: unknown;
	title?: unknown;
	kind?: unknown;
	questions?: unknown;
	signal?: unknown;
	claim?: unknown;
	reply?: unknown;
}

interface LabToolsSshHostsPayload {
	v?: unknown;
	claim?: unknown;
	reply?: unknown;
}

interface LabToolsRemotePolicyPayload {
	v?: unknown;
	tool?: unknown;
	command?: unknown;
	host?: unknown;
	username?: unknown;
	port?: unknown;
	cwd?: unknown;
	sessionId?: unknown;
	claim?: unknown;
	reply?: unknown;
}

export interface AnswerPiCoreAskOptions {
	askGate: Pick<AskGate, "ask"> & { boundSessionId?: () => string };
	/** Optional prefix added to the ask dialog title (e.g. `[botName] ` for child sessions). */
	titlePrefix?: string;
	/** Skip sessionId matching when a child session shares the parent's AskGate. */
	allowChildSession?: boolean;
	childContext?: (sessionId: string | undefined) => ChildPermissionContext | undefined;
}

const ALLOWED_LAB_REMOTE_TOOLS = new Set(["ssh", "bio_environment", "bio_env_registry"]);

type ValidPiCoreAskPayload = PiCoreAskPayload & {
	toolCallId: string;
	questions: AskQuestion[];
	claim: () => boolean;
	reply: (response: AskResponse & { reason?: string }) => boolean;
};

function parsePiCoreAskPayload(raw: unknown): ValidPiCoreAskPayload | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const payload = raw as PiCoreAskPayload;
	if (
		payload.v !== 1 ||
		typeof payload.toolCallId !== "string" ||
		!Array.isArray(payload.questions) ||
		typeof payload.claim !== "function" ||
		typeof payload.reply !== "function"
	) {
		return undefined;
	}
	return payload as ValidPiCoreAskPayload;
}

function isAskSessionAllowed(payload: ValidPiCoreAskPayload, options: AnswerPiCoreAskOptions): boolean {
	const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : undefined;
	const bound = options.askGate.boundSessionId?.() || undefined;
	if (options.allowChildSession === true) {
		return Boolean(sessionId && (sessionId === bound || options.childContext?.(sessionId)));
	}
	if (!options.askGate.boundSessionId) return true;
	return Boolean(bound && sessionId === bound);
}

function createAskReply(payload: ValidPiCoreAskPayload) {
	if (!payload.claim()) return undefined;
	let replied = false;
	const reply = (response: AskResponse & { reason?: string }) => {
		if (replied) return false;
		replied = true;
		try {
			return payload.reply(response);
		} catch {
			return false;
		}
	};
	const signal = payload.signal instanceof AbortSignal ? payload.signal : undefined;
	if (signal?.aborted) {
		reply({ kind: "cancel", reason: "aborted" });
		return undefined;
	}
	return { reply, signal };
}

function buildAskRequest(
	payload: ValidPiCoreAskPayload,
	options: AnswerPiCoreAskOptions,
): Omit<AskRequest, "id" | "sessionId"> {
	const rawTitle =
		typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : undefined;
	const child = options.childContext?.(typeof payload.sessionId === "string" ? payload.sessionId : undefined);
	const source: SessionRequestSource | undefined = child
		? { botName: child.botName, ...(child.taskSummary ? { taskSummary: child.taskSummary } : {}) }
		: undefined;
	const prefix = options.titlePrefix ?? (child ? `[${child.botName}] ` : undefined);
	const title = prefix ? `${prefix}${rawTitle ?? "Questions"}` : rawTitle;
	const kind: AskRequest["kind"] | undefined =
		payload.kind === "clarification" || payload.kind === "authorization" ? payload.kind : undefined;
	return {
		toolCallId: payload.toolCallId,
		...(title ? { title } : {}),
		...(kind ? { kind } : {}),
		...(source ? { source } : {}),
		questions: payload.questions,
	};
}

function handlePiCoreAsk(bus: EventBus, raw: unknown, options: AnswerPiCoreAskOptions): void {
	const callerSessionId = getChildEventCaller(raw);
	const parsedPayload = parsePiCoreAskPayload(raw);
	if (!parsedPayload) return;
	if (callerSessionId && (options.allowChildSession !== true || !options.childContext?.(callerSessionId)))
		return;
	const payload = callerSessionId ? { ...parsedPayload, sessionId: callerSessionId } : parsedPayload;
	if (!payload || !isAskSessionAllowed(payload, options)) return;
	const responder = createAskReply(payload);
	if (!responder) return;
	const request = buildAskRequest(payload, options);
	let askPromise: Promise<AskResponse>;
	try {
		askPromise = options.askGate.ask(request, responder.signal);
	} catch {
		responder.reply({ kind: "cancel" });
		return;
	}
	void askPromise.then(
		(response) => {
			const sent = responder.reply(response);
			if (
				sent &&
				response.kind === "answer" &&
				!callerSessionId &&
				typeof payload.sessionId === "string" &&
				!options.childContext?.(payload.sessionId)
			) {
				bus.emit(
					ASK_USER_ANSWERED_TOPIC,
					markAskUserAnsweredEvent({
						v: 1,
						sessionId: payload.sessionId,
						request,
						response,
					}),
				);
			}
		},
		() => responder.reply({ kind: "cancel" }),
	);
}

/**
 * Bridge `@gyoungwe/pi-core`'s `pi-core:ask/v1` event bus request to Drone's `AskGate`.
 * Synchronously claims the request before awaiting user input, and cancels on abort or error.
 */
export function answerPiCoreAsk(bus: EventBus, options: AnswerPiCoreAskOptions): () => void {
	return bus.on(PI_CORE_ASK_TOPIC, (raw: unknown) => handlePiCoreAsk(bus, raw, options));
}

/**
 * Bridge `@gyoungwe/pi-lab-tools`'s `pi-lab-tools:ssh-hosts/v1` request to Drone's registered compute hosts.
 */
export function answerLabToolsSshHosts(
	bus: EventBus,
	listSshHosts: (cwd?: string) => Promise<SshHostEntry[]>,
	cwd?: string,
): () => void {
	return bus.on(LAB_TOOLS_SSH_HOSTS_TOPIC, (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as LabToolsSshHostsPayload;
		if (payload.v !== 1 || typeof payload.claim !== "function" || typeof payload.reply !== "function") return;
		const claim = payload.claim as () => void;
		const reply = payload.reply as (hosts: SshHostEntry[]) => void;
		claim();
		void listSshHosts(cwd).then(
			(hosts) => reply(hosts),
			() => reply([]),
		);
	});
}

export interface AnswerLabToolsRemotePolicyOptions {
	agentDir: string;
	mode: (sessionId: string | undefined) => PermissionMode;
	expectedSessionId?: () => string | undefined;
	/** Allow child bot sessions sharing the parent's EventBus to be gated by host remote policy. */
	allowChildSession?: boolean;
	confirm?: (title: string, message: string, meta?: PermissionRequestMeta) => Promise<boolean>;
	childContext?: (sessionId: string | undefined) => ChildPermissionContext | undefined;
}

type ValidRemotePolicyPayload = LabToolsRemotePolicyPayload & {
	tool: string;
	command: string;
	host: string;
	claim: () => void;
	reply: (verdict: { action: "allow" | "deny" | "ask"; title?: string; reason?: string }) => void;
};

function parseRemotePolicyPayload(raw: unknown): ValidRemotePolicyPayload | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const payload = raw as LabToolsRemotePolicyPayload;
	if (payload.v !== 1 || typeof payload.claim !== "function" || typeof payload.reply !== "function") {
		return undefined;
	}
	return payload as ValidRemotePolicyPayload;
}

function remotePolicySessionMatches(
	payload: ValidRemotePolicyPayload,
	options: AnswerLabToolsRemotePolicyOptions,
): boolean {
	const expected = options.expectedSessionId?.();
	const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : undefined;
	if (options.allowChildSession === true) {
		return Boolean(sessionId && (sessionId === expected || options.childContext?.(sessionId)));
	}
	return !expected || sessionId === expected;
}

function isValidRemotePolicyRequest(payload: ValidRemotePolicyPayload): boolean {
	return (
		typeof payload.tool === "string" &&
		ALLOWED_LAB_REMOTE_TOOLS.has(payload.tool) &&
		typeof payload.command === "string" &&
		Boolean(payload.command.trim()) &&
		Buffer.byteLength(payload.command, "utf8") <= MAX_SSH_COMMAND_BYTES &&
		(payload.host === undefined || typeof payload.host === "string") &&
		(payload.username === undefined || typeof payload.username === "string") &&
		(payload.port === undefined || typeof payload.port === "number")
	);
}

function remotePolicyContext(payload: ValidRemotePolicyPayload) {
	return {
		projectRoot: typeof payload.cwd === "string" ? payload.cwd : undefined,
		sessionId: typeof payload.sessionId === "string" ? payload.sessionId : undefined,
		host: payload.host,
		...(typeof payload.username === "string" ? { username: payload.username } : {}),
		...(typeof payload.port === "number" ? { port: payload.port } : {}),
	};
}

function remotePermissionMeta(
	verdict: Extract<ReturnType<ReturnType<typeof makeRemoteCommandPolicy>>, { action: "ask" }>,
	child: ChildPermissionContext | undefined,
): PermissionRequestMeta {
	const source: SessionRequestSource | undefined = child
		? { botName: child.botName, ...(child.taskSummary ? { taskSummary: child.taskSummary } : {}) }
		: undefined;
	return {
		kind: "command",
		...(verdict.sessionOnly ? { sessionOnly: true } : {}),
		...(verdict.explicit ? { explicit: true } : {}),
		...(verdict.sessionScope ? { sessionScope: verdict.sessionScope } : {}),
		...(source ? { source } : {}),
	};
}

function remotePermissionMessage(
	payload: ValidRemotePolicyPayload,
	verdict: Extract<ReturnType<ReturnType<typeof makeRemoteCommandPolicy>>, { action: "ask" }>,
): string {
	const target =
		typeof payload.host === "string" ? normalizeSshHostTarget(remotePolicyContext(payload)) : undefined;
	return [
		verdict.reason,
		`Host: ${target ?? "unresolved target (one-time approval only)"}`,
		`Tool: ${payload.tool}`,
		`Command: ${payload.command}`,
	]
		.filter(Boolean)
		.join("\n\n");
}

function requestRemotePermission(
	payload: ValidRemotePolicyPayload,
	options: AnswerLabToolsRemotePolicyOptions,
	verdict: Extract<ReturnType<ReturnType<typeof makeRemoteCommandPolicy>>, { action: "ask" }>,
): void {
	if (!options.confirm) {
		payload.reply({
			action: "deny",
			reason: "user approval required (no interactive confirmation available)",
		});
		return;
	}
	const child = options.childContext?.(typeof payload.sessionId === "string" ? payload.sessionId : undefined);
	void options
		.confirm(verdict.title, remotePermissionMessage(payload, verdict), remotePermissionMeta(verdict, child))
		.then((approved) =>
			payload.reply(approved ? { action: "allow" } : { action: "deny", reason: "user approval required" }),
		)
		.catch(() => payload.reply({ action: "deny", reason: "user approval required" }));
}

function handleRemotePolicyRequest(
	raw: unknown,
	options: AnswerLabToolsRemotePolicyOptions,
	evaluate: ReturnType<typeof makeRemoteCommandPolicy>,
): void {
	const callerSessionId = getChildEventCaller(raw);
	const parsedPayload = parseRemotePolicyPayload(raw);
	if (!parsedPayload) return;
	if (callerSessionId && (options.allowChildSession !== true || !options.childContext?.(callerSessionId)))
		return;
	const payload = callerSessionId ? { ...parsedPayload, sessionId: callerSessionId } : parsedPayload;
	if (!payload || !remotePolicySessionMatches(payload, options)) return;
	if (!isValidRemotePolicyRequest(payload)) {
		payload.claim();
		payload.reply({ action: "deny", reason: "invalid or undeclared remote policy request" });
		return;
	}
	payload.claim();
	const verdict = evaluate(payload.command, remotePolicyContext(payload));
	if (verdict.action === "ask") requestRemotePermission(payload, options, verdict);
	else payload.reply(verdict);
}

/**
 * Bridge `@gyoungwe/pi-lab-tools`'s `pi-lab-tools:remote-policy/v1` request to Drone's remote-command policy.
 * When the policy evaluates to `ask` and a host `confirm` callback is provided, asks with `kind: "command"`
 * and `sessionOnly` semantics identical to the retired host SSH/bio tools before replying allow/deny.
 * Fails closed (`deny`) on undeclared tools, missing/empty fields, or `ask` without interactive confirmation.
 */
export function answerLabToolsRemotePolicy(
	bus: EventBus,
	options: AnswerLabToolsRemotePolicyOptions,
): () => void {
	const evaluate = makeRemoteCommandPolicy({ agentDir: options.agentDir, mode: options.mode });
	return bus.on(LAB_TOOLS_REMOTE_POLICY_TOPIC, (raw: unknown) =>
		handleRemotePolicyRequest(raw, options, evaluate),
	);
}
