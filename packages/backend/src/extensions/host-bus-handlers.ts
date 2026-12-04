import type { AskQuestion, AskRequest, AskResponse, PermissionMode } from "@drone/shared";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { SshHostEntry } from "../compute/ssh-host-config";
import type { PermissionRequestMeta } from "../permissions/gate";
import { makeRemoteCommandPolicy } from "../permissions/remote-command-policy";
import type { AskGate } from "../session/ask-gate";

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
}

const ALLOWED_LAB_REMOTE_TOOLS = new Set(["ssh", "bio_environment", "bio_env_registry"]);

/**
 * Bridge `@gyoungwe/pi-core`'s `pi-core:ask/v1` event bus request to Drone's `AskGate`.
 * Synchronously claims the request before awaiting user input, and cancels on abort or error.
 */
export function answerPiCoreAsk(bus: EventBus, options: AnswerPiCoreAskOptions): () => void {
	return bus.on(PI_CORE_ASK_TOPIC, (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as PiCoreAskPayload;
		if (
			payload.v !== 1 ||
			typeof payload.toolCallId !== "string" ||
			!Array.isArray(payload.questions) ||
			typeof payload.claim !== "function" ||
			typeof payload.reply !== "function"
		) {
			return;
		}
		if (options.askGate.boundSessionId) {
			const bound = options.askGate.boundSessionId();
			if (!bound) return;
			if (
				!options.allowChildSession &&
				(typeof payload.sessionId !== "string" || payload.sessionId !== bound)
			) {
				return;
			}
		}
		const claim = payload.claim as () => boolean;
		const rawReply = payload.reply as (response: AskResponse & { reason?: string }) => boolean;
		if (!claim()) return;
		let replied = false;
		const reply = (response: AskResponse & { reason?: string }) => {
			if (replied) return false;
			replied = true;
			try {
				return rawReply(response);
			} catch {
				return false;
			}
		};
		const signal = payload.signal instanceof AbortSignal ? payload.signal : undefined;
		if (signal?.aborted) {
			reply({ kind: "cancel", reason: "aborted" });
			return;
		}
		const rawTitle =
			typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : undefined;
		const title = options.titlePrefix ? `${options.titlePrefix}${rawTitle ?? "Questions"}` : rawTitle;
		const kind: AskRequest["kind"] | undefined =
			payload.kind === "clarification" || payload.kind === "authorization" ? payload.kind : undefined;
		let askPromise: Promise<AskResponse>;
		try {
			askPromise = options.askGate.ask(
				{
					toolCallId: payload.toolCallId,
					...(title ? { title } : {}),
					...(kind ? { kind } : {}),
					questions: payload.questions as AskQuestion[],
				},
				signal,
			);
		} catch {
			reply({ kind: "cancel" });
			return;
		}
		void askPromise.then(
			(response) => {
				reply(response);
			},
			() => {
				reply({ kind: "cancel" });
			},
		);
	});
}

/**
 * Bridge `@gyoungwe/pi-lab-tools`'s `pi-lab-tools:ssh-hosts/v1` request to Drone's registered compute hosts.
 */
export function answerLabToolsSshHosts(
	bus: EventBus,
	listSshHosts: () => Promise<SshHostEntry[]>,
): () => void {
	return bus.on(LAB_TOOLS_SSH_HOSTS_TOPIC, (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as LabToolsSshHostsPayload;
		if (payload.v !== 1 || typeof payload.claim !== "function" || typeof payload.reply !== "function") return;
		const claim = payload.claim as () => void;
		const reply = payload.reply as (hosts: SshHostEntry[]) => void;
		claim();
		void listSshHosts().then(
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
	return bus.on(LAB_TOOLS_REMOTE_POLICY_TOPIC, (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as LabToolsRemotePolicyPayload;
		if (payload.v !== 1 || typeof payload.claim !== "function" || typeof payload.reply !== "function") {
			return;
		}
		const expected = options.expectedSessionId?.();
		if (
			!options.allowChildSession &&
			expected &&
			(typeof payload.sessionId !== "string" || payload.sessionId !== expected)
		) {
			return;
		}
		const claim = payload.claim as () => void;
		const reply = payload.reply as (verdict: {
			action: "allow" | "deny" | "ask";
			title?: string;
			reason?: string;
		}) => void;
		if (
			typeof payload.tool !== "string" ||
			!ALLOWED_LAB_REMOTE_TOOLS.has(payload.tool) ||
			typeof payload.command !== "string" ||
			!payload.command.trim() ||
			typeof payload.host !== "string" ||
			!payload.host.trim()
		) {
			claim();
			reply({ action: "deny", reason: "invalid or undeclared remote policy request" });
			return;
		}
		claim();
		const verdict = evaluate(payload.command, {
			projectRoot: typeof payload.cwd === "string" ? payload.cwd : undefined,
			sessionId: typeof payload.sessionId === "string" ? payload.sessionId : undefined,
		});
		if (verdict.action !== "ask") {
			reply(verdict);
			return;
		}
		if (!options.confirm) {
			reply({ action: "deny", reason: "user approval required (no interactive confirmation available)" });
			return;
		}
		const message = [
			verdict.reason,
			`Host: ${payload.host}`,
			`Tool: ${payload.tool}`,
			`Command: ${payload.command}`,
		]
			.filter(Boolean)
			.join("\n");
		const meta: PermissionRequestMeta = verdict.sessionOnly
			? { kind: "command", sessionOnly: true }
			: { kind: "command" };
		void options.confirm(verdict.title, message, meta).then(
			(approved) =>
				reply(approved ? { action: "allow" } : { action: "deny", reason: "user approval required" }),
			() => reply({ action: "deny", reason: "user approval required" }),
		);
	});
}
