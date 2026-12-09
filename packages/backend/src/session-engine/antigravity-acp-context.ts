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
const REPLACED_INSTRUCTIONS_HEADING =
	"# Updated Pi session instructions (replace previous instructions for this and subsequent turns)";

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

interface AppliedInstructionUpdate {
	baseInstructions: string;
	updateBlock: string;
}

interface SessionInstructionState {
	lastInstructions: string;
	appliedUpdates: Map<string, AppliedInstructionUpdate>;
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
	const prevBlocks = previous
		.split(/\n{2,}/u)
		.map((part) => part.trim())
		.filter(Boolean);
	const currentBlocks = trimmedCurrent
		.split(/\n{2,}/u)
		.map((part) => part.trim())
		.filter(Boolean);
	const prevSet = new Set(prevBlocks);
	const currentSet = new Set(currentBlocks);
	const removedBlocks = prevBlocks.filter((part) => !currentSet.has(part));
	const addedBlocks = currentBlocks.filter((part) => !prevSet.has(part));
	if (removedBlocks.length === 0 && addedBlocks.length > 0 && addedBlocks.length < currentBlocks.length) {
		return `${UPDATED_INSTRUCTIONS_HEADING}\n\n${addedBlocks.join("\n\n")}`;
	}
	return `${REPLACED_INSTRUCTIONS_HEADING}\n\n${trimmedCurrent}`;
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

function recordAppliedUpdate(
	state: SessionInstructionState,
	key: string,
	entry: AppliedInstructionUpdate,
): void {
	state.appliedUpdates.delete(key);
	state.appliedUpdates.set(key, entry);
	while (state.appliedUpdates.size > MAX_APPLIED_UPDATES_PER_SESSION) {
		const oldest = state.appliedUpdates.keys().next().value;
		if (oldest === undefined) break;
		state.appliedUpdates.delete(oldest);
	}
}

function replayAppliedUpdates(
	messages: Message[],
	appliedUpdates: Map<string, AppliedInstructionUpdate>,
	limit: number,
): { messages: Message[]; changed: boolean } {
	let changed = false;
	const out = messages.map((message, index) => {
		if (index >= limit || message.role !== "user") return message;
		const entry = appliedUpdates.get(userMessageKey(message, index));
		if (!entry) return message;
		changed = true;
		return prependUpdateBlock(message, entry.updateBlock);
	});
	return { messages: changed ? out : messages, changed };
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
	if (!sessionId || messages.length === 0) return changed ? ({ ...context, messages } as T) : context;

	const existing = sessionInstructionStates.get(sessionId);
	const lastIndex = messages.length - 1;
	const rawLast = messages[lastIndex];
	// Never inject or alter trailing context during parked tool/permission continuation.
	if (rawLast?.role !== "user") {
		if (existing && existing.appliedUpdates.size > 0) {
			const replayed = replayAppliedUpdates(messages, existing.appliedUpdates, messages.length);
			messages = replayed.messages;
			changed = changed || replayed.changed;
		}
		if (existing) touchSessionState(sessionId, existing);
		return changed ? ({ ...context, messages } as T) : context;
	}

	if (existing && existing.appliedUpdates.size > 0) {
		const replayed = replayAppliedUpdates(messages, existing.appliedUpdates, lastIndex);
		messages = replayed.messages;
		changed = changed || replayed.changed;
	}

	const currentInstructions = resolveSystemInstructions(context);
	if (!existing) {
		touchSessionState(sessionId, { lastInstructions: currentInstructions, appliedUpdates: new Map() });
		return changed ? ({ ...context, messages } as T) : context;
	}

	touchSessionState(sessionId, existing);
	const rawKey = userMessageKey(rawLast, lastIndex);
	const priorApplied = existing.appliedUpdates.get(rawKey);
	if (currentInstructions === existing.lastInstructions) {
		if (!priorApplied) return changed ? ({ ...context, messages } as T) : context;
		const nextMessages = [...messages];
		nextMessages[lastIndex] = prependUpdateBlock(rawLast, priorApplied.updateBlock);
		return { ...context, messages: nextMessages } as T;
	}

	const base = priorApplied?.baseInstructions ?? existing.lastInstructions;
	if (currentInstructions === base) {
		existing.appliedUpdates.delete(rawKey);
	} else {
		const updateBlock = buildSystemPromptUpdateBlock(base, currentInstructions);
		recordAppliedUpdate(existing, rawKey, { baseInstructions: base, updateBlock });
		const nextMessages = [...messages];
		nextMessages[lastIndex] = prependUpdateBlock(rawLast, updateBlock);
		messages = nextMessages;
		changed = true;
	}
	existing.lastInstructions = currentInstructions;
	return changed ? ({ ...context, messages } as T) : context;
}
