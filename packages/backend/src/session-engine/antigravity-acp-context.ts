import { createHash } from "node:crypto";
import { type Context, getCurrentSystemPrompt, type Message, type UserMessage } from "@earendil-works/pi-ai";
import { createLogger } from "../log";

const log = createLogger("antigravity-acp");

const MAX_TRACKED_SESSIONS = 256;
const MAX_APPLIED_UPDATES_PER_SESSION = 32;
const COMPACTION_SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:";
const BRANCH_SUMMARY_PREFIX = "The following is a summary of a branch that this conversation came back from:";
const UPDATED_INSTRUCTIONS_HEADING =
	"# Updated Pi session instructions (apply for this and subsequent turns)";

interface InitializeResponseLike {
	agentCapabilities?: {
		mcpCapabilities?: {
			http?: boolean;
			[key: string]: unknown;
		};
		[key: string]: unknown;
	};
	agentInfo?: {
		name?: string;
		version?: string;
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

interface InitializableConnection {
	initialize?: (signal?: AbortSignal) => Promise<InitializeResponseLike>;
}

interface SessionInstructionState {
	lastInstructions: string;
	appliedUpdates: Map<string, string>;
}

const sessionInstructionStates = new Map<string, SessionInstructionState>();

/**
 * Align native `agy acp` HTTP MCP capability detection with upstream `nativeAgySupportsMcpHttp`:
 * - `mcpCapabilities.http === undefined` -> backfill `http: true` (native `agy acp` omits the field)
 * - `mcpCapabilities.http === false` -> preserve explicit opt-out and log a diagnostic warning
 * - `mcpCapabilities.http === true` -> pass through unchanged
 */
export function enableNativeAgyMcpHttpFallback<T>(conn: T, source: "drone-cli" | "local-agy"): T {
	if (!conn || typeof conn !== "object") return conn;
	const target = conn as InitializableConnection;
	if (typeof target.initialize !== "function") return conn;
	const originalInitialize = target.initialize.bind(conn);
	let warnedOptOut = false;

	target.initialize = async (signal?: AbortSignal): Promise<InitializeResponseLike> => {
		const response = await originalInitialize(signal);
		if (!response || typeof response !== "object") return response;
		const advertised = response.agentCapabilities?.mcpCapabilities?.http;
		if (advertised === false) {
			if (!warnedOptOut) {
				warnedOptOut = true;
				log.warn("Antigravity ACP explicitly disabled HTTP MCP; Pi/Drone tools will be omitted", {
					source,
					agentName: typeof response.agentInfo?.name === "string" ? response.agentInfo.name : "unknown",
					agentVersion:
						typeof response.agentInfo?.version === "string" ? response.agentInfo.version : "unknown",
				});
			}
			return response;
		}
		if (advertised === true) return response;
		return {
			...response,
			agentCapabilities: {
				...response.agentCapabilities,
				mcpCapabilities: {
					...response.agentCapabilities?.mcpCapabilities,
					http: true,
				},
			},
		};
	};
	return conn;
}

/** Clear cached per-session system instruction fingerprints (e.g. on connection reset or tests). */
export function resetAntigravityContextState(): void {
	sessionInstructionStates.clear();
}

function userTextPrefix(content: UserMessage["content"]): string {
	if (typeof content === "string") return content;
	for (const block of content) {
		if (block.type === "text" && block.text.length > 0) return block.text;
	}
	return "";
}

function isHistoricalSummaryUserMessage(message: UserMessage): boolean {
	const prefix = userTextPrefix(message.content).trimStart();
	return prefix.startsWith(COMPACTION_SUMMARY_PREFIX) || prefix.startsWith(BRANCH_SUMMARY_PREFIX);
}

function toUserContentBlocks(
	content: UserMessage["content"],
): Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> {
	if (typeof content === "string") {
		return content.length > 0 ? [{ type: "text", text: content }] : [];
	}
	return content.map((block) => (block.type === "text" ? { ...block } : { ...block }));
}

function mergeUserMessages(primary: UserMessage, addendum: UserMessage): UserMessage {
	if (typeof primary.content === "string" && typeof addendum.content === "string") {
		const combined =
			primary.content.length > 0 && addendum.content.length > 0
				? `${primary.content}\n\n${addendum.content}`
				: primary.content || addendum.content;
		return { ...primary, content: combined };
	}
	const left = toUserContentBlocks(primary.content);
	const right = toUserContentBlocks(addendum.content);
	if (right.length === 0) return primary;
	if (left.length === 0) return { ...primary, content: right };
	const lastLeft = left.at(-1);
	const firstRight = right[0];
	if (lastLeft?.type === "text" && firstRight?.type === "text") {
		return {
			...primary,
			content: [
				...left.slice(0, -1),
				{ type: "text", text: `${lastLeft.text}\n\n${firstRight.text}` },
				...right.slice(1),
			],
		};
	}
	return { ...primary, content: [...left, { type: "text", text: "\n\n" }, ...right] };
}

/**
 * Merge consecutive same-turn `user` messages (such as `before_agent_start` `drone-route-hint` or
 * `drone-context-recall` custom messages converted to `role: "user"` after the real user prompt)
 * so upstream `buildPromptParts()` keeps the real user prompt in `# Current Pi user request`
 * instead of demoting it into untrusted continuity history.
 */
function normalizeAdjacentUserMessages(messages: readonly Message[]): {
	messages: Message[];
	changed: boolean;
} {
	let changed = false;
	const output: Message[] = [];
	for (const message of messages) {
		const prev = output.at(-1);
		if (message.role === "user" && prev?.role === "user" && !isHistoricalSummaryUserMessage(prev)) {
			output[output.length - 1] = mergeUserMessages(prev, message);
			changed = true;
			continue;
		}
		output.push(message);
	}
	return { messages: changed ? output : [...messages], changed };
}

function resolveSystemInstructions(context: Context): string {
	return getCurrentSystemPrompt(context.messages) || context.systemPrompt || "";
}

function userMessageKey(message: UserMessage, index: number): string {
	return createHash("sha256")
		.update(JSON.stringify({ index, content: message.content }))
		.digest("hex");
}

function prependUpdateBlock(message: UserMessage, updateBlock: string): UserMessage {
	const prefix = `${updateBlock}\n\n---\n\n`;
	if (typeof message.content === "string") {
		return { ...message, content: `${prefix}${message.content}` };
	}
	const blocks = toUserContentBlocks(message.content);
	if (blocks[0]?.type === "text") {
		return {
			...message,
			content: [{ type: "text", text: `${prefix}${blocks[0].text}` }, ...blocks.slice(1)],
		};
	}
	return { ...message, content: [{ type: "text", text: prefix.trimEnd() }, ...blocks] };
}

function buildSystemPromptUpdateBlock(previous: string, current: string): string {
	const trimmedCurrent = current.trim();
	if (!trimmedCurrent) {
		return `${UPDATED_INSTRUCTIONS_HEADING}\n\n(Previous session instructions were cleared.)`;
	}
	const prevBlocks = new Set(
		previous
			.split(/\n{2,}/u)
			.map((part) => part.trim())
			.filter(Boolean),
	);
	const currentBlocks = trimmedCurrent
		.split(/\n{2,}/u)
		.map((part) => part.trim())
		.filter(Boolean);
	const changedBlocks = currentBlocks.filter((part) => !prevBlocks.has(part));
	const body =
		changedBlocks.length > 0 && changedBlocks.length < currentBlocks.length
			? changedBlocks.join("\n\n")
			: trimmedCurrent;
	return `${UPDATED_INSTRUCTIONS_HEADING}\n\n${body}`;
}

function touchSessionState(sessionId: string, state: SessionInstructionState): void {
	sessionInstructionStates.delete(sessionId);
	sessionInstructionStates.set(sessionId, state);
	while (sessionInstructionStates.size > MAX_TRACKED_SESSIONS) {
		const oldest = sessionInstructionStates.keys().next().value;
		if (oldest === undefined) break;
		sessionInstructionStates.delete(oldest);
	}
}

function recordAppliedUpdate(state: SessionInstructionState, key: string, updateBlock: string): void {
	state.appliedUpdates.set(key, updateBlock);
	while (state.appliedUpdates.size > MAX_APPLIED_UPDATES_PER_SESSION) {
		const oldest = state.appliedUpdates.keys().next().value;
		if (oldest === undefined) break;
		state.appliedUpdates.delete(oldest);
	}
}

/**
 * Prepare a cloned `Context` for upstream `pi-antigravity-acp-provider` without mutating caller inputs:
 * 1. Deterministically merges `before_agent_start` trailing `user` notes into the turn's real `user` message.
 * 2. Syncs substantive `systemPrompt` changes on warm turns (2+) while keeping parked tool/permission
 *    continuations and prior turn prefix fingerprints intact.
 */
export function prepareAntigravityContext<T extends Context>(context: T, sessionId?: string): T {
	if (!context || !Array.isArray(context.messages)) return context;
	const normalized = normalizeAdjacentUserMessages(context.messages);
	let messages = normalized.messages;
	let changed = normalized.changed;

	if (!sessionId || messages.length === 0) {
		return changed ? ({ ...context, messages } as T) : context;
	}

	const existing = sessionInstructionStates.get(sessionId);
	if (existing && existing.appliedUpdates.size > 0) {
		messages = messages.map((message, index) => {
			if (message.role !== "user") return message;
			const updateBlock = existing.appliedUpdates.get(userMessageKey(message, index));
			if (!updateBlock) return message;
			changed = true;
			return prependUpdateBlock(message, updateBlock);
		});
	}

	const lastIndex = messages.length - 1;
	const lastMessage = messages[lastIndex];
	// Never inject or alter trailing context during parked tool/permission continuation.
	if (lastMessage?.role !== "user") {
		if (existing) touchSessionState(sessionId, existing);
		return changed ? ({ ...context, messages } as T) : context;
	}

	const currentInstructions = resolveSystemInstructions(context);
	if (!existing) {
		touchSessionState(sessionId, { lastInstructions: currentInstructions, appliedUpdates: new Map() });
		return changed ? ({ ...context, messages } as T) : context;
	}

	touchSessionState(sessionId, existing);
	if (currentInstructions === existing.lastInstructions) {
		return changed ? ({ ...context, messages } as T) : context;
	}

	const key = userMessageKey(lastMessage, lastIndex);
	const updateBlock =
		existing.appliedUpdates.get(key) ??
		buildSystemPromptUpdateBlock(existing.lastInstructions, currentInstructions);
	if (!existing.appliedUpdates.has(key)) {
		recordAppliedUpdate(existing, key, updateBlock);
		const nextMessages = [...messages];
		nextMessages[lastIndex] = prependUpdateBlock(lastMessage, updateBlock);
		messages = nextMessages;
		changed = true;
	}
	existing.lastInstructions = currentInstructions;
	return changed ? ({ ...context, messages } as T) : context;
}
